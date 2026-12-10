/**
 * A fake Discord gateway service for the client tests: a Unix socket in a temp dir that speaks the
 * gw.sock protocol (newline-delimited JSON), records every frame and answers as each test says.
 */
import { mkdtempSync, rmSync } from 'fs'
import { createServer, type Server, type Socket } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

export type Frame = Record<string, unknown> & { t: string }
export type HelloReply = { t: 'welcome' } | { t: 'refused'; reason: string } | { t: 'bye'; reason: string }

export function tempSocketPath(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gwc-'))
  return { dir, path: join(dir, 'gw.sock') }
}

export class FakeService {
  readonly path: string
  readonly frames: { conn: number; msg: Frame }[] = []
  readonly conns: Socket[] = []
  /** What to answer each hello with (by connection index); default welcome. */
  hello: (conn: number, msg: Frame) => HelloReply = () => ({ t: 'welcome' })
  /** What to answer a call with; default an echo of the method. */
  onCall: (method: string, args: Record<string, unknown>) => { text: string } | { error: string } | null =
    method => ({ text: `ok ${method}` })
  private server: Server | null = null

  constructor(path: string) {
    this.path = path
  }

  async start(): Promise<this> {
    this.server = createServer(sock => {
      const n = this.conns.length
      this.conns.push(sock)
      let buf = ''
      sock.setEncoding('utf8')
      sock.on('data', (chunk: string) => {
        buf += chunk
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, nl)) as Frame
          buf = buf.slice(nl + 1)
          this.frames.push({ conn: n, msg })
          this.handle(n, sock, msg)
        }
      })
      sock.on('error', () => {})
    })
    await new Promise<void>(resolve => this.server!.listen(this.path, resolve))
    return this
  }

  private handle(n: number, sock: Socket, msg: Frame): void {
    if (msg.t === 'hello') {
      const r = this.hello(n, msg)
      if (r.t === 'welcome') this.send(n, { t: 'welcome', role: msg.role, v: 1 })
      else {
        this.send(n, r)
        sock.end()
      }
    } else if (msg.t === 'call') {
      const r = this.onCall(String(msg.method), (msg.args ?? {}) as Record<string, unknown>)
      if (r) this.send(n, { t: 'result', id: msg.id, ...r })
    }
  }

  send(conn: number, msg: unknown): void {
    this.conns[conn]?.write(JSON.stringify(msg) + '\n')
  }

  /** Frames of one type (optionally from one connection). */
  of(t: string, conn?: number): Frame[] {
    return this.frames.filter(f => f.msg.t === t && (conn === undefined || f.conn === conn)).map(f => f.msg)
  }

  /** Drop every client connection (the service went away) but keep listening. */
  dropClients(): void {
    for (const c of this.conns) c.destroy()
  }

  async stop(): Promise<void> {
    for (const c of this.conns) c.destroy()
    await new Promise<void>(resolve => (this.server ? this.server.close(() => resolve()) : resolve()))
    this.server = null
  }
}

export async function waitFor(pred: () => boolean, ms = 3000, what = 'condition'): Promise<void> {
  const until = Date.now() + ms
  while (!pred()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}
