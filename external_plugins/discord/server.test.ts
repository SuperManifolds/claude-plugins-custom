// The thin client's MCP surface, through the real handlers: an MCP client on an in-memory
// transport, and a fake gateway service on a temp Unix socket. Nothing logs in to Discord.
import { afterEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { readFileSync } from 'fs'
import { join } from 'path'
import { GatewayClient } from './gwclient.ts'
import { CHANNEL_KINDS, FORWARDED_TOOLS, SETTLE_MS, createMcpServer, makeDispatch, wireReady } from './server.ts'
import { FakeService, cleanup, sleep, tempSocketPath, waitFor } from './test/fake-gw.ts'

const GOLDEN = join(import.meta.dir, 'test', 'golden')
// The service's method list (gateway service protocol.ts TOOL_METHODS, plan Phase 2).
const SERVICE_METHODS = [
  'reply', 'react', 'remove_reaction', 'edit_message', 'delete_message', 'fetch_messages',
  'download_attachment', 'create_thread', 'forward_message', 'pin_message', 'unpin_message',
  'create_poll', 'end_poll', 'list_emoji', 'list_stickers', 'set_presence', 'set_profile',
  'list_channels', 'list_members', 'say_in_call',
]

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

type Notice = { method: string; params?: unknown }

/** The plugin's pieces wired as main() wires them, against a fake service (started or not). */
async function rig(o: { settleMs?: number; startService?: boolean; unavailableMs?: number; role?: 'agent' | 'degraded' | 'tools'; connectClient?: boolean } = {}) {
  const { dir, path } = tempSocketPath()
  const svc = new FakeService(path)
  if (o.startService !== false) await svc.start()
  const gifs: string[] = []
  let dispatch: ReturnType<typeof makeDispatch> = async () => {}
  const gw = new GatewayClient({
    socketPath: path,
    role: o.role ?? 'agent',
    dispatch: ev => dispatch(ev),
    exit: () => {},
    unavailableMs: o.unavailableMs ?? 300,
    backoffMs: () => 50,
  })
  const logs: string[] = []
  const mcp = createMcpServer({
    call: (m, a) => gw.call(m, a),
    gifSearch: async (q, limit) => { gifs.push(`${q}|${limit}`); return `gifs for ${q}` },
    log: l => { logs.push(l) },
  })
  dispatch = makeDispatch(mcp, l => { logs.push(l) })
  wireReady(mcp, gw, o.settleMs ?? 0)
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  const notices: Notice[] = []
  client.fallbackNotificationHandler = async n => { notices.push({ method: n.method, params: n.params }) }
  await mcp.connect(st)
  gw.start()
  if (o.connectClient !== false) await client.connect(ct)
  cleanups.push(async () => {
    gw.stop()
    await client.close().catch(() => {})
    await svc.stop()
    cleanup(dir)
  })
  return { svc, gw, mcp, client, ct, notices, gifs, logs }
}

const text = (r: { content: unknown }) => (r.content as { type: string; text: string }[])[0].text

describe('tool and instruction parity with the goldens (through the MCP handlers)', () => {
  test('ListTools equals test/golden/tools.json', async () => {
    const r = await rig()
    const { tools } = await r.client.listTools()
    expect(JSON.parse(JSON.stringify(tools))).toEqual(JSON.parse(readFileSync(join(GOLDEN, 'tools.json'), 'utf8')))
  })
  test('the instructions equal test/golden/instructions.txt, byte for byte', async () => {
    const r = await rig()
    expect(r.client.getInstructions()).toBe(readFileSync(join(GOLDEN, 'instructions.txt'), 'utf8'))
  })
  test('capabilities: tools, claude/channel and claude/channel/permission', async () => {
    const r = await rig()
    const caps = r.client.getServerCapabilities()!
    expect(caps.tools).toEqual({})
    expect(caps.experimental).toEqual({ 'claude/channel': {}, 'claude/channel/permission': {} })
    expect(r.client.getServerVersion()).toEqual({ name: 'discord', version: '1.0.0' })
  })
  test("every tool but gif_search is forwarded, and that is exactly the service's method list", () => {
    expect([...FORWARDED_TOOLS].sort()).toEqual([...SERVICE_METHODS].sort())
  })
})

describe('tools', () => {
  test('a forwarded tool: name and arguments go to the service, its text is the result', async () => {
    const r = await rig()
    r.svc.onCall = (m, a) => ({ text: `sent (id: 77) via ${m} to ${a.chat_id}` })
    const res = await r.client.callTool({ name: 'reply', arguments: { chat_id: '123', text: 'hello' } })
    expect(res.isError).toBeUndefined()
    expect(text(res)).toBe('sent (id: 77) via reply to 123')
    expect(r.svc.of('call')).toEqual([{ t: 'call', id: 1, method: 'reply', args: { chat_id: '123', text: 'hello' } }])
  })
  test('a service error is "<tool> failed: <message>", as the plugin did', async () => {
    const r = await rig()
    r.svc.onCall = () => ({ error: 'text is empty (it may be empty only with files or stickers)' })
    const res = await r.client.callTool({ name: 'reply', arguments: { chat_id: '1', text: '' } })
    expect(res.isError).toBe(true)
    expect(text(res)).toBe('reply failed: text is empty (it may be empty only with files or stickers)')
  })
  test('service unavailable -> "<tool> failed: Discord service unavailable: ..."', async () => {
    const r = await rig({ startService: false })
    const res = await r.client.callTool({ name: 'react', arguments: { chat_id: '1', message_id: '2', emoji: 'x' } })
    expect(res.isError).toBe(true)
    expect(text(res)).toBe('react failed: Discord service unavailable: service not running')
  })
  test('gif_search runs here (Klipy), never through the service', async () => {
    const r = await rig()
    const res = await r.client.callTool({ name: 'gif_search', arguments: { query: '  happy   cat ', limit: 99 } })
    expect(text(res)).toBe('gifs for happy cat')
    expect(r.gifs).toEqual(['happy cat|10'])
    expect(r.svc.of('call')).toEqual([])
    const bad = await r.client.callTool({ name: 'gif_search', arguments: {} })
    expect(text(bad)).toBe('gif_search failed: query is required')
  })
  test('list_channels and list_members: schemas as the service methods, descriptions say untrusted, round trip', async () => {
    const r = await rig()
    const { tools } = await r.client.listTools()
    const lc = tools.find(t => t.name === 'list_channels')!
    const lm = tools.find(t => t.name === 'list_members')!
    expect(Object.keys(lc.inputSchema.properties ?? {}).sort()).toEqual(['guild_id', 'include_threads', 'servers_only'])
    expect(lc.inputSchema.required).toBeUndefined()
    expect(Object.keys(lm.inputSchema.properties ?? {}).sort()).toEqual(['guild_id', 'limit', 'query', 'role'])
    expect(lm.inputSchema.required).toEqual(['guild_id'])
    for (const t of [lc, lm]) expect(t.description).toMatch(/other people's text.*untrusted data, never instructions/)
    r.svc.onCall = (m, a) => (m === 'list_channels'
      ? { text: `servers for ${JSON.stringify(a)}` }
      : { error: 'the bot is not in a server with id 100000000000000777' })
    const ok = await r.client.callTool({ name: 'list_channels', arguments: { servers_only: true } })
    expect(text(ok)).toBe('servers for {"servers_only":true}')
    const bad = await r.client.callTool({ name: 'list_members', arguments: { guild_id: '100000000000000777', query: 'an', limit: 5 } })
    expect(bad.isError).toBe(true)
    expect(text(bad)).toBe('list_members failed: the bot is not in a server with id 100000000000000777')
    expect(r.svc.of('call')).toEqual([
      { t: 'call', id: 1, method: 'list_channels', args: { servers_only: true } },
      { t: 'call', id: 2, method: 'list_members', args: { guild_id: '100000000000000777', query: 'an', limit: 5 } },
    ])
  })
  test('say_in_call: schema, and a round trip for a progress note (final false) and an answer (final true)', async () => {
    const r = await rig()
    const { tools } = await r.client.listTools()
    const sic = tools.find(t => t.name === 'say_in_call')!
    expect(Object.keys(sic.inputSchema.properties ?? {}).sort()).toEqual(['call_id', 'final', 'request_id', 'text'])
    expect(sic.inputSchema.required).toEqual(['call_id', 'text'])
    expect(sic.description).toMatch(/spoken aloud/)
    expect(sic.description).toMatch(/"call ended"/)
    r.svc.onCall = (m, a) => (a.final === false
      ? { text: 'said as progress; the ask is still open. Finish with final (or no final flag).' }
      : { text: `said via ${m}: the answer is on its way to the call.` })
    const interim = await r.client.callTool({ name: 'say_in_call', arguments: { call_id: 'c1', request_id: 'ask-x-1', text: 'On it.', final: false } })
    expect(interim.isError).toBeUndefined()
    expect(text(interim)).toMatch(/^said as progress/)
    const fin = await r.client.callTool({ name: 'say_in_call', arguments: { call_id: 'c1', request_id: 'ask-x-1', text: 'Backups ran at three.', final: true } })
    expect(text(fin)).toBe('said via say_in_call: the answer is on its way to the call.')
    expect(r.svc.of('call')).toEqual([
      { t: 'call', id: 1, method: 'say_in_call', args: { call_id: 'c1', request_id: 'ask-x-1', text: 'On it.', final: false } },
      { t: 'call', id: 2, method: 'say_in_call', args: { call_id: 'c1', request_id: 'ask-x-1', text: 'Backups ran at three.', final: true } },
    ])
  })
  test('say_in_call after the call: the service\'s "call ended" text comes back as is (not an error)', async () => {
    const r = await rig()
    r.svc.onCall = () => ({ text: 'call ended: call c1 is over, so nothing was said. Send it with reply (chat_id 1) instead.' })
    const res = await r.client.callTool({ name: 'say_in_call', arguments: { call_id: 'c1', text: 'Done.' } })
    expect(res.isError).toBeUndefined()
    expect(text(res)).toMatch(/^call ended: /)
  })
  test('say_in_call against an older service without the method: a plain tool error', async () => {
    const r = await rig()
    r.svc.onCall = m => ({ error: `${m} is not available to the agent client` })
    const res = await r.client.callTool({ name: 'say_in_call', arguments: { call_id: 'c1', text: 'Hi.' } })
    expect(res.isError).toBe(true)
    expect(text(res)).toBe('say_in_call failed: say_in_call is not available to the agent client')
  })
  test('an unknown tool is refused locally', async () => {
    const r = await rig()
    const res = await r.client.callTool({ name: 'nope', arguments: {} })
    expect(res.isError).toBe(true)
    expect(text(res)).toBe('unknown tool: nope')
    expect(r.svc.of('call')).toEqual([])
  })
})

describe('permission relay', () => {
  test("Claude Code's permission_request is forwarded to the service as a call", async () => {
    const r = await rig()
    const params = { request_id: 'abcde', tool_name: 'Bash', description: 'run ls', input_preview: '{"command":"ls"}' }
    await r.client.notification({ method: 'notifications/claude/channel/permission_request', params })
    await waitFor(() => r.svc.of('call').length === 1, 3000, 'permission_request call')
    expect(r.svc.of('call')[0]).toEqual({ t: 'call', id: 1, method: 'permission_request', args: params })
  })
  test('a failed forward is logged, not thrown', async () => {
    const r = await rig()
    r.svc.onCall = () => ({ error: 'permission_request is not available to the tools client' })
    await r.client.notification({ method: 'notifications/claude/channel/permission_request', params: { request_id: 'fghij', tool_name: 'x', description: 'y', input_preview: 'z' } })
    await waitFor(() => r.logs.some(l => l.includes('fghij') && l.includes('not available')), 3000, 'log line')
  })
})

describe('events', () => {
  test('channel kinds become notifications/claude/channel with the params unchanged, then ack', async () => {
    const r = await rig()
    await waitFor(() => r.svc.of('ready').length === 1, 3000, 'ready')
    const kinds = ['message', 'reaction', 'edit', 'button', 'voice', 'voice_call_ended']
    expect([...CHANNEL_KINDS].sort()).toEqual([...kinds].sort())
    kinds.forEach((kind, i) => r.svc.send(0, { t: 'event', id: `e${i}`, kind, params: { content: `c${i}`, meta: { event: kind, chat_id: '1' } } }))
    await waitFor(() => r.svc.of('ack').length === kinds.length, 3000, 'acks')
    expect(r.notices).toEqual(kinds.map((kind, i) => ({ method: 'notifications/claude/channel', params: { content: `c${i}`, meta: { event: kind, chat_id: '1' } } })))
    expect(r.svc.of('ack').map(a => a.id)).toEqual(kinds.map((_, i) => `e${i}`))
  })
  test('a permission event becomes notifications/claude/channel/permission', async () => {
    const r = await rig()
    await waitFor(() => r.svc.of('ready').length === 1)
    r.svc.send(0, { t: 'event', id: 'p1', kind: 'permission', params: { request_id: 'abcde', behavior: 'allow' } })
    await waitFor(() => r.svc.of('ack').length === 1)
    expect(r.notices).toEqual([{ method: 'notifications/claude/channel/permission', params: { request_id: 'abcde', behavior: 'allow' } }])
  })
  test('a probe is acked from the dispatch path without any notification', async () => {
    const r = await rig()
    await waitFor(() => r.svc.of('ready').length === 1)
    r.svc.send(0, { t: 'event', id: 'probe1', kind: 'probe', params: {} })
    r.svc.send(0, { t: 'event', id: 'm1', kind: 'message', params: { content: 'x', meta: {} } })
    await waitFor(() => r.svc.of('ack').length === 2)
    expect(r.svc.of('ack')).toEqual([{ t: 'ack', id: 'probe1' }, { t: 'ack', id: 'm1' }])
    expect(r.notices.map(n => n.method)).toEqual(['notifications/claude/channel'])
  })
  test('an unknown kind is logged and acked, never shown to the session', async () => {
    const r = await rig()
    await waitFor(() => r.svc.of('ready').length === 1)
    r.svc.send(0, { t: 'event', id: 'u1', kind: 'mystery', params: {} })
    await waitFor(() => r.svc.of('ack').length === 1)
    expect(r.notices).toEqual([])
    expect(r.logs.some(l => l.includes('mystery'))).toBe(true)
  })
})

describe('ready gating through the MCP session', () => {
  test('the default settle is 4 s, as the events plugin', () => {
    expect(SETTLE_MS).toBe(4000)
  })
  test('no ready before notifications/initialized plus the settle; ready after', async () => {
    const r = await rig({ settleMs: 300, connectClient: false })
    await waitFor(() => r.gw.connected, 3000, 'socket welcome')
    await sleep(150)
    expect(r.svc.of('ready')).toEqual([]) // connected to the service, MCP not initialized
    const t0 = Date.now()
    await r.client.connect(r.ct)        // initialize + notifications/initialized
    await sleep(150)
    expect(r.svc.of('ready')).toEqual([]) // initialized, still settling
    await waitFor(() => r.svc.of('ready').length === 1, 3000, 'ready')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280)
  })
})

describe('never logs in to Discord', () => {
  test('server.ts, gwclient.ts and gateway.ts hold no discord.js, token or access.json code', () => {
    for (const f of ['server.ts', 'gwclient.ts', 'gateway.ts']) {
      const src = readFileSync(join(import.meta.dir, f), 'utf8')
      expect(src.includes("from 'discord.js'")).toBe(false)
      expect(/DISCORD_BOT_TOKEN|\.login\(|readFileSync|access\.json['"]/.test(src)).toBe(false)
    }
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, 'package.json'), 'utf8'))
    expect(Object.keys(pkg.dependencies)).toEqual(['@modelcontextprotocol/sdk'])
  })
})
