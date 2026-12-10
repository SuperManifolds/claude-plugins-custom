#!/usr/bin/env bun
/**
 * Discord channel for Claude Code: a thin client of the Discord gateway service.
 *
 * The service (a launchd job outside this repo) owns ClaudeBot's only gateway connection, the
 * access control (access.json, pairing, allowlists, mention gating) and every Discord REST call.
 * This process is the MCP server the session talks to: the same capabilities, instructions and
 * tools as before, with the Discord work forwarded over a Unix socket
 * (~/.claude/state/discord-gateway/gw.sock, override DISCORD_GATEWAY_SOCKET):
 *
 * - tools: `call` to the service, whose answer (or error) becomes the tool result; gif_search
 *   alone runs here (Klipy, not Discord);
 * - events: the service sends inbound messages, reactions, edits, button clicks, voice-call events
 *   (requests, transcript batches, a finished call) and permission replies; each goes to
 *   mcp.notification and is acked after. Events flow only after the MCP session is initialized
 *   plus a settle delay (earlier notifications are lost);
 * - Claude Code's permission_request is forwarded to the service, which DMs the allowlist.
 *
 * It never logs in to Discord and never reads the bot token or access.json. The role it claims
 * (agent, degraded or tools) is in gateway.ts.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { execFile } from 'child_process'
import { homedir } from 'os'
import { join } from 'path'
import { ancestorChain, resolveRole } from './gateway.ts'
import { GatewayClient, type GatewayEvent } from './gwclient.ts'
import {
  GIF_LIMIT_MAX, INSTRUCTIONS, TOOLS, gifListText, klipyErrorText, klipyResults, klipySearchUrl,
} from './lib.ts'

export const SOCKET_PATH = process.env.DISCORD_GATEWAY_SOCKET ?? join(homedir(), '.claude', 'state', 'discord-gateway', 'gw.sock')
// After the client's notifications/initialized, wait this long before the first event (as the
// events plugin does): notifications sent before the session is ready are dropped.
export const SETTLE_MS = Number(process.env.DISCORD_SETTLE_MS ?? 4000)

/** Every tool but gif_search runs in the service, under the same name. */
export const FORWARDED_TOOLS: ReadonlySet<string> = new Set(TOOLS.map(t => t.name).filter(n => n !== 'gif_search'))

/**
 * Event kinds that become notifications/claude/channel (params are already the channel params).
 * `voice` carries event="voice" (a request in a call) and event="voice_transcript";
 * `voice_call_ended` a finished call. The service sends voice kinds only to the agent role.
 */
export const CHANNEL_KINDS: ReadonlySet<string> = new Set(['message', 'reaction', 'edit', 'button', 'voice', 'voice_call_ended'])

function log(line: string): void {
  process.stderr.write(`discord channel: ${line}\n`)
}

// GIF search through Klipy. The API key comes from 1Password (`op-get 'Klipy'`) on first use and
// lives only in this process's memory: never written to disk, logged or returned (the key is in
// the request URL, so errors go through klipyErrorText and the URL itself is never shown).
const OP_GET = process.env.DISCORD_OP_GET ?? '/opt/homebrew/bin/op-get'
let klipyKey: string | null = null
function klipyApiKey(): Promise<string> {
  if (klipyKey) return Promise.resolve(klipyKey)
  return new Promise((resolve, reject) => {
    execFile(OP_GET, ['Klipy'], { timeout: 40_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      const key = String(stdout ?? '').trim()
      if (err || !key || /\s/.test(key)) {
        reject(new Error("could not read the Klipy API key from 1Password (op-get 'Klipy')"))
        return
      }
      klipyKey = key
      resolve(key)
    })
  })
}
async function gifSearch(query: string, limit: number): Promise<string> {
  const key = await klipyApiKey()
  let res: Response
  try {
    res = await fetch(klipySearchUrl(key, query, Math.max(8, limit)), {
      headers: { 'User-Agent': 'claude-channel-discord' },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (e) {
    throw new Error(`Klipy request failed: ${klipyErrorText(e, key)}`)
  }
  if (res.status === 401 || res.status === 403) {
    klipyKey = null
    throw new Error(`Klipy refused the API key (HTTP ${res.status})`)
  }
  if (!res.ok) throw new Error(`Klipy returned HTTP ${res.status}`)
  let json: unknown
  try {
    json = await res.json()
  } catch {
    throw new Error('Klipy returned something that is not JSON')
  }
  return gifListText(query, klipyResults(json, limit))
}

export interface ServerDeps {
  /** One service method (a Discord tool, or permission_request): its result text. */
  call(method: string, args: Record<string, unknown>): Promise<string>
  gifSearch(query: string, limit: number): Promise<string>
  log?(line: string): void
}

/** The MCP server: capabilities, instructions, tools and the permission relay. */
export function createMcpServer(deps: ServerDeps): Server {
  const say = deps.log ?? log
  const mcp = new Server(
    { name: 'discord', version: '1.0.0' },
    {
      capabilities: {
        tools: {},
        experimental: {
          'claude/channel': {},
          // Permission-relay opt-in (anthropics/claude-cli-internal#23061).
          // Declaring this asserts we authenticate the replier — which we do:
          // the service's gate (access.allowFrom) drops non-allowlisted senders
          // before any reply reaches this session. A server that can't
          // authenticate the replier should NOT declare this.
          'claude/channel/permission': {},
        },
      },
      instructions: INSTRUCTIONS,
    },
  )

  // Receive permission_request from CC → the service formats it and sends it to all allowlisted
  // DMs (groups are intentionally excluded: "single-user mode for official plugins"), keeping the
  // details for the "See more" button.
  mcp.setNotificationHandler(
    z.object({
      method: z.literal('notifications/claude/channel/permission_request'),
      params: z.object({
        request_id: z.string(),
        tool_name: z.string(),
        description: z.string(),
        input_preview: z.string(),
      }),
    }),
    async ({ params }) => {
      const { request_id, tool_name, description, input_preview } = params
      void deps.call('permission_request', { request_id, tool_name, description, input_preview })
        .catch(e => say(`permission_request ${request_id} not sent: ${e instanceof Error ? e.message : e}`))
    },
  )

  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

  mcp.setRequestHandler(CallToolRequestSchema, async req => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    try {
      if (req.params.name === 'gif_search') {
        const query = typeof args.query === 'string' ? args.query.replace(/\s+/g, ' ').trim() : ''
        if (!query) throw new Error('query is required')
        if (query.length > 100) throw new Error('query is longer than 100 characters')
        const n = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 5
        const limit = Math.max(1, Math.min(n, GIF_LIMIT_MAX))
        return { content: [{ type: 'text', text: await deps.gifSearch(query, limit) }] }
      }
      if (FORWARDED_TOOLS.has(req.params.name)) {
        return { content: [{ type: 'text', text: await deps.call(req.params.name, args) }] }
      }
      return {
        content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }],
        isError: true,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }],
        isError: true,
      }
    }
  })

  return mcp
}

/**
 * Hand one service event to the session. Resolves once the notification is written; the caller
 * acks then. A probe (the service's check that this path works, OC#27) is acked from here too, but
 * without a notification: the session never sees it.
 */
export function makeDispatch(mcp: Server, say: (line: string) => void = log): (ev: GatewayEvent) => Promise<void> {
  return async ev => {
    if (ev.kind === 'probe') return
    if (ev.kind === 'permission') {
      await mcp.notification({
        method: 'notifications/claude/channel/permission',
        params: ev.params as { request_id: string; behavior: string },
      })
      return
    }
    if (CHANNEL_KINDS.has(ev.kind)) {
      await mcp.notification({
        method: 'notifications/claude/channel',
        params: ev.params as { content: string; meta: Record<string, string> },
      })
      return
    }
    say(`event kind ${ev.kind} is unknown to this client; dropped`)
  }
}

/** Events may flow SETTLE_MS after the client's notifications/initialized. */
export function wireReady(mcp: Server, gw: { setMcpReady(): void }, settleMs: number = SETTLE_MS): void {
  mcp.oninitialized = () => {
    setTimeout(() => gw.setMcpReady(), settleMs)
  }
}

async function main(): Promise<void> {
  // Last-resort safety net — without these the process dies silently on any
  // unhandled promise rejection. With them it logs and keeps serving tools.
  process.on('unhandledRejection', err => log(`unhandled rejection: ${err}`))
  process.on('uncaughtException', err => log(`uncaught exception: ${err}`))

  const role = resolveRole(process.env, ancestorChain())
  let dispatch: (ev: GatewayEvent) => Promise<void> = async () => { throw new Error('not wired yet') }
  const gw = new GatewayClient({
    socketPath: SOCKET_PATH,
    role,
    dispatch: ev => dispatch(ev),
    exit: () => process.exit(0),
    log,
  })
  const mcp = createMcpServer({ call: (m, a) => gw.call(m, a), gifSearch, log })
  dispatch = makeDispatch(mcp)
  wireReady(mcp, gw)
  log(`role ${role}; Discord through ${SOCKET_PATH}`)

  await mcp.connect(new StdioServerTransport())
  gw.start()

  // When Claude Code closes the MCP connection, stdin gets EOF: drop the socket and exit.
  let shuttingDown = false
  const shutdown = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    log('shutting down')
    gw.stop()
    process.exit(0)
  }
  process.stdin.on('end', shutdown)
  process.stdin.on('close', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

if (import.meta.main) await main()
