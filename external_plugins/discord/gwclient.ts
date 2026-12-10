/**
 * The plugin's side of gw.sock: newline-delimited JSON to the Discord gateway service, which owns
 * ClaudeBot's only gateway connection. This process never logs in to Discord.
 *
 * Client -> service: hello{role, v:1} first; ready once the MCP session is initialized and settled
 * (notifications sent earlier are lost); ack{id} after an event was handed to MCP; call{id, method,
 * args} for every Discord tool but gif_search (and for Claude Code's permission_request).
 * Service -> client: welcome, refused{reason} (not terminal: retry), bye{reason} (terminal: exit),
 * event{id, kind, params}, result{id, text|error}, error{error}.
 *
 * With the socket missing or the hello refused, the client retries with back-off; a tool call
 * waits up to 10 s for a connection and then fails with "Discord service unavailable".
 */
import { createConnection, type Socket } from 'net'
import { StringDecoder } from 'string_decoder'
import type { Role } from './gateway.ts'

export const PROTOCOL_VERSION = 1
export const UNAVAILABLE_MS = 10_000
export const CALL_TIMEOUT_MS = 180_000
export const MAX_LINE_BYTES = 1024 * 1024

export interface GatewayEvent {
  id: string
  kind: string
  params: unknown
}

export interface GatewayClientOptions {
  socketPath: string
  role: Role
  /** Hand one event to MCP. Resolves once it is delivered; only then is it acked. */
  dispatch(ev: GatewayEvent): Promise<void>
  /** The service sent bye: this process must end (no retry). */
  exit(reason: string): void
  log?(line: string): void
  /** How long a call waits for a connection before "Discord service unavailable". */
  unavailableMs?: number
  /** How long a call waits for its result. */
  callTimeoutMs?: number
  /** Reconnect delay after the n-th failure in a row (n from 0). */
  backoffMs?(n: number): number
}

export function defaultBackoffMs(n: number): number {
  return Math.min(500 * 2 ** n, 10_000)
}

type Pending = { resolve(text: string): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }

export class GatewayClient {
  private readonly o: GatewayClientOptions
  private readonly log: (line: string) => void
  private sock: Socket | null = null
  private welcomed = false
  private readySent = false
  private mcpReady = false
  private stopped = false
  private failures = 0
  private lastReason: string | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private nextId = 0
  private pending = new Map<number, Pending>()
  private waiters = new Set<() => void>()
  private chain: Promise<void> = Promise.resolve()

  constructor(o: GatewayClientOptions) {
    this.o = o
    this.log = o.log ?? (() => {})
  }

  get connected(): boolean {
    return this.welcomed
  }

  start(): void {
    if (this.stopped || this.sock || this.retryTimer) return
    this.connect()
  }

  /** The MCP session is initialized and settled: events may flow (now or after the next welcome). */
  setMcpReady(): void {
    this.mcpReady = true
    this.maybeReady()
  }

  /** Close for good (stdin closed, bye, shutdown). Pending calls fail. */
  stop(): void {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    const s = this.sock
    this.sock = null
    this.welcomed = false
    if (s) s.destroy()
    this.failPending('Discord service unavailable: client stopped')
    for (const w of this.waiters) w()
  }

  /** Run one service method; resolves its text, rejects with the service's (or our) message. */
  async call(method: string, args: Record<string, unknown>): Promise<string> {
    if (!this.welcomed) await this.waitWelcome(this.o.unavailableMs ?? UNAVAILABLE_MS)
    const s = this.sock
    if (!this.welcomed || !s) throw new Error(`Discord service unavailable: ${this.lastReason ?? 'not connected'}`)
    const id = ++this.nextId
    return new Promise<string>((resolve, reject) => {
      const ms = this.o.callTimeoutMs ?? CALL_TIMEOUT_MS
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`no answer from the Discord service after ${Math.round(ms / 1000)} s`))
      }, ms)
      this.pending.set(id, { resolve, reject, timer })
      this.send({ t: 'call', id, method, args })
    })
  }

  // ---------- internals ----------

  private waitWelcome(ms: number): Promise<void> {
    if (this.welcomed || this.stopped) return Promise.resolve()
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(t)
        this.waiters.delete(done)
        resolve()
      }
      const t = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }

  private send(msg: unknown): void {
    const s = this.sock
    if (s && !s.destroyed && s.writable) s.write(JSON.stringify(msg) + '\n')
  }

  private connect(): void {
    this.retryTimer = null
    if (this.stopped) return
    const s = createConnection(this.o.socketPath)
    this.sock = s
    const dec = new StringDecoder('utf8')
    let buf = ''
    s.on('connect', () => {
      this.send({ t: 'hello', role: this.o.role, v: PROTOCOL_VERSION })
    })
    s.on('data', chunk => {
      buf += dec.write(chunk)
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(line)
        } catch {
          this.log('bad frame from the Discord service (not JSON); dropped')
          continue
        }
        if (this.sock === s) this.receive(msg)
      }
      if (buf.length > MAX_LINE_BYTES) {
        this.log('frame from the Discord service too long; reconnecting')
        s.destroy()
      }
    })
    s.on('error', err => {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') this.log(`gw.sock error: ${err.message}`)
      if (!this.welcomed) this.lastReason = code === 'ENOENT' || code === 'ECONNREFUSED' ? 'service not running' : err.message
    })
    s.on('close', () => this.closed(s))
  }

  private closed(s: Socket): void {
    if (this.sock !== s) return
    this.sock = null
    if (this.welcomed) this.log('connection to the Discord service lost; reconnecting')
    this.welcomed = false
    this.readySent = false
    this.failPending('Discord service unavailable: connection lost')
    if (this.stopped) return
    const ms = (this.o.backoffMs ?? defaultBackoffMs)(this.failures++)
    this.retryTimer = setTimeout(() => this.connect(), ms)
    this.retryTimer.unref?.()
  }

  private failPending(why: string): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(why))
      this.pending.delete(id)
    }
  }

  private maybeReady(): void {
    if (this.welcomed && this.mcpReady && !this.readySent && this.o.role !== 'tools') {
      this.readySent = true
      this.send({ t: 'ready' })
    }
  }

  private receive(msg: Record<string, unknown>): void {
    switch (msg.t) {
      case 'welcome':
        this.welcomed = true
        this.failures = 0
        this.lastReason = null
        this.log(`connected to the Discord service as ${String(msg.role)}`)
        for (const w of [...this.waiters]) w()
        this.maybeReady()
        return
      case 'refused':
        this.lastReason = `refused (${String(msg.reason)})`
        this.log(`Discord service refused this client: ${String(msg.reason)}; retrying`)
        return
      case 'bye': {
        const reason = String(msg.reason)
        this.log(`Discord service said bye: ${reason}; exiting`)
        this.stop()
        this.o.exit(reason)
        return
      }
      case 'event': {
        const ev: GatewayEvent = { id: String(msg.id), kind: String(msg.kind), params: msg.params }
        const s = this.sock
        // In order: each event is handed to MCP after the previous one, then acked.
        this.chain = this.chain.then(async () => {
          try {
            await this.o.dispatch(ev)
          } catch (e) {
            this.log(`event ${ev.kind} ${ev.id} not delivered (left unacked): ${e}`)
            return
          }
          if (this.sock === s) this.send({ t: 'ack', id: ev.id })
        })
        return
      }
      case 'result': {
        const p = this.pending.get(Number(msg.id))
        if (!p) return
        this.pending.delete(Number(msg.id))
        clearTimeout(p.timer)
        if (typeof msg.error === 'string') p.reject(new Error(msg.error))
        else p.resolve(typeof msg.text === 'string' ? msg.text : '')
        return
      }
      case 'error':
        this.log(`Discord service protocol error: ${String(msg.error)}`)
        return
      default:
        this.log(`unknown frame from the Discord service: ${String(msg.t).slice(0, 40)}`)
    }
  }
}
