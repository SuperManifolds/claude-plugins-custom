import { afterEach, describe, expect, test } from 'bun:test'
import { CALL_TIMEOUT_MS, GatewayClient, UNAVAILABLE_MS, defaultBackoffMs, type GatewayClientOptions, type GatewayEvent } from './gwclient.ts'
import { FakeService, cleanup, sleep, tempSocketPath, waitFor } from './test/fake-gw.ts'

const live: { gw?: GatewayClient; svc?: FakeService; dir?: string }[] = []
afterEach(async () => {
  for (const x of live.splice(0)) {
    x.gw?.stop()
    await x.svc?.stop()
    if (x.dir) cleanup(x.dir)
  }
})

async function setup(opts: Partial<GatewayClientOptions> = {}, startService = true) {
  const { dir, path } = tempSocketPath()
  const svc = new FakeService(path)
  if (startService) await svc.start()
  const dispatched: GatewayEvent[] = []
  const exits: string[] = []
  const logs: string[] = []
  const gw = new GatewayClient({
    socketPath: path,
    role: 'agent',
    dispatch: async ev => { dispatched.push(ev) },
    exit: reason => { exits.push(reason) },
    log: line => { logs.push(line) },
    backoffMs: () => 50,
    ...opts,
  })
  live.push({ gw, svc, dir })
  return { dir, path, svc, gw, dispatched, exits, logs }
}

describe('handshake and roles', () => {
  test('hello carries the role and protocol version 1', async () => {
    for (const role of ['agent', 'degraded', 'tools'] as const) {
      const s = await setup({ role })
      s.gw.start()
      await waitFor(() => s.gw.connected, 3000, 'welcome')
      expect(s.svc.of('hello')).toEqual([{ t: 'hello', role, v: 1 }])
    }
  })
})

describe('ready gating', () => {
  test('no ready until the MCP session is ready; then exactly one', async () => {
    const s = await setup()
    s.gw.start()
    await waitFor(() => s.gw.connected)
    await sleep(100)
    expect(s.svc.of('ready')).toEqual([])
    s.gw.setMcpReady()
    await waitFor(() => s.svc.of('ready').length === 1, 3000, 'ready')
    s.gw.setMcpReady()
    await sleep(50)
    expect(s.svc.of('ready').length).toBe(1)
  })
  test('MCP ready before the connection: ready follows the welcome', async () => {
    const s = await setup()
    s.gw.setMcpReady()
    s.gw.start()
    await waitFor(() => s.svc.of('ready').length === 1, 3000, 'ready')
    const order = s.svc.frames.map(f => f.msg.t)
    expect(order.indexOf('hello')).toBeLessThan(order.indexOf('ready'))
  })
  test('a reconnect sends hello and ready again', async () => {
    const s = await setup()
    s.gw.setMcpReady()
    s.gw.start()
    await waitFor(() => s.svc.of('ready').length === 1)
    s.svc.dropClients()
    await waitFor(() => s.svc.of('ready', 1).length === 1, 3000, 'second ready')
    expect(s.svc.of('hello', 1).length).toBe(1)
  })
  test('a tools client never sends ready (it gets no events)', async () => {
    const s = await setup({ role: 'tools' })
    s.gw.setMcpReady()
    s.gw.start()
    await waitFor(() => s.gw.connected)
    await sleep(100)
    expect(s.svc.of('ready')).toEqual([])
  })
})

describe('events and acks', () => {
  test('each event is dispatched, then acked, in order', async () => {
    const order: string[] = []
    const s = await setup({
      dispatch: async ev => {
        await sleep(ev.id === 'e1' ? 60 : 0) // the first takes longer: the second still waits for it
        order.push(`dispatch ${ev.id}`)
      },
    })
    s.gw.setMcpReady()
    s.gw.start()
    await waitFor(() => s.svc.of('ready').length === 1)
    s.svc.send(0, { t: 'event', id: 'e1', kind: 'message', params: { content: 'a', meta: {} } })
    s.svc.send(0, { t: 'event', id: 'e2', kind: 'message', params: { content: 'b', meta: {} } })
    await waitFor(() => s.svc.of('ack').length === 2, 3000, 'acks')
    expect(order).toEqual(['dispatch e1', 'dispatch e2'])
    expect(s.svc.of('ack')).toEqual([{ t: 'ack', id: 'e1' }, { t: 'ack', id: 'e2' }])
  })
  test('an event whose dispatch fails is not acked (the service redelivers it)', async () => {
    const s = await setup({ dispatch: async ev => { if (ev.id === 'bad') throw new Error('transport closed') } })
    s.gw.setMcpReady()
    s.gw.start()
    await waitFor(() => s.svc.of('ready').length === 1)
    s.svc.send(0, { t: 'event', id: 'bad', kind: 'message', params: {} })
    s.svc.send(0, { t: 'event', id: 'good', kind: 'message', params: {} })
    await waitFor(() => s.svc.of('ack').length === 1)
    await sleep(50)
    expect(s.svc.of('ack')).toEqual([{ t: 'ack', id: 'good' }])
    expect(s.logs.some(l => l.includes('bad') && l.includes('unacked'))).toBe(true)
  })
})

describe('bye and refused', () => {
  test('bye -> exit once, no reconnect', async () => {
    const s = await setup({ role: 'degraded' })
    s.svc.hello = () => ({ t: 'welcome' })
    s.gw.start()
    await waitFor(() => s.gw.connected)
    s.svc.send(0, { t: 'bye', reason: 'displaced by the agent client' })
    await waitFor(() => s.exits.length === 1, 3000, 'exit')
    expect(s.exits).toEqual(['displaced by the agent client'])
    await sleep(300)
    expect(s.svc.of('hello').length).toBe(1)
  })
  test('bye at hello (wrong protocol version) -> exit, no retry', async () => {
    const s = await setup()
    s.svc.hello = () => ({ t: 'bye', reason: 'protocol version 1 not supported' })
    s.gw.start()
    await waitFor(() => s.exits.length === 1)
    await sleep(300)
    expect(s.svc.of('hello').length).toBe(1)
  })
  test('refused -> not terminal: retried with back-off until welcomed', async () => {
    const delays: number[] = []
    const s = await setup({ backoffMs: n => { delays.push(n); return 40 } })
    s.svc.hello = conn => (conn < 2 ? { t: 'refused', reason: 'another agent client is connected' } : { t: 'welcome' })
    s.gw.setMcpReady()
    s.gw.start()
    await waitFor(() => s.gw.connected, 3000, 'welcome after refusals')
    expect(s.exits).toEqual([])
    expect(s.svc.of('hello').length).toBe(3)
    expect(delays).toEqual([0, 1])
    await waitFor(() => s.svc.of('ready', 2).length === 1)
  })
  test('refused for longer than the wait -> calls fail with the refusal in the message', async () => {
    const s = await setup({ unavailableMs: 200 })
    s.svc.hello = () => ({ t: 'refused', reason: 'another agent client is connected' })
    s.gw.start()
    await expect(s.gw.call('reply', {})).rejects.toThrow('Discord service unavailable: refused (another agent client is connected)')
    expect(s.exits).toEqual([])
  })
})

describe('service unavailable', () => {
  test('the default wait is 10 s; back-off grows to 10 s; calls time out after 180 s', () => {
    expect(UNAVAILABLE_MS).toBe(10_000)
    expect(CALL_TIMEOUT_MS).toBe(180_000)
    expect([0, 1, 2, 3, 4, 5, 9].map(defaultBackoffMs)).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000])
  })
  test('no socket: a call fails with "Discord service unavailable" after the 10 s wait', async () => {
    const s = await setup({}, false)
    s.gw.start()
    const t0 = Date.now()
    await expect(s.gw.call('reply', { chat_id: '1', text: 'hi' })).rejects.toThrow('Discord service unavailable: service not running')
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(9_900)
    expect(took).toBeLessThan(12_000)
  }, 15_000)
  test('the service comes up while a call waits -> the call goes through', async () => {
    const s = await setup({}, false)
    s.gw.start()
    const p = s.gw.call('react', { chat_id: '1', message_id: '2', emoji: '👍' })
    await sleep(150)
    await s.svc.start()
    expect(await p).toBe('ok react')
  })
})

describe('calls', () => {
  test('round trip: method and args go out, the text comes back', async () => {
    const s = await setup()
    s.svc.onCall = (method, args) => ({ text: `sent (id: 9) ${method} ${JSON.stringify(args)}` })
    s.gw.start()
    expect(await s.gw.call('reply', { chat_id: '1', text: 'hi' })).toBe('sent (id: 9) reply {"chat_id":"1","text":"hi"}')
    expect(s.svc.of('call')).toEqual([{ t: 'call', id: 1, method: 'reply', args: { chat_id: '1', text: 'hi' } }])
  })
  test('an error result rejects with the service message', async () => {
    const s = await setup()
    s.svc.onCall = () => ({ error: 'channel 1 is not allowlisted — add via /discord:access' })
    s.gw.start()
    await expect(s.gw.call('reply', {})).rejects.toThrow('channel 1 is not allowlisted')
  })
  test('the connection drops mid-call -> the call fails as unavailable', async () => {
    const s = await setup()
    s.svc.onCall = () => null // never answers
    s.gw.start()
    await waitFor(() => s.gw.connected)
    const p = s.gw.call('fetch_messages', { channel: '1' })
    await waitFor(() => s.svc.of('call').length === 1)
    s.svc.dropClients()
    await expect(p).rejects.toThrow('Discord service unavailable: connection lost')
  })
  test('no answer within the call timeout -> a clear error', async () => {
    const s = await setup({ callTimeoutMs: 100 })
    s.svc.onCall = () => null
    s.gw.start()
    await expect(s.gw.call('reply', {})).rejects.toThrow('no answer from the Discord service after 0 s')
  })
  test('stop() fails pending calls and stops reconnecting', async () => {
    const s = await setup()
    s.svc.onCall = () => null
    s.gw.start()
    await waitFor(() => s.gw.connected)
    const p = s.gw.call('reply', {})
    await waitFor(() => s.svc.of('call').length === 1)
    s.gw.stop()
    await expect(p).rejects.toThrow('client stopped')
    await sleep(200)
    expect(s.svc.of('hello').length).toBe(1)
  })
})
