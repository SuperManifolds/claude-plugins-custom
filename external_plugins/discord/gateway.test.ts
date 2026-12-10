import { describe, expect, test } from 'bun:test'
import { DEGRADED_MARKETPLACE, ancestorChain, discordChannelMarketplaces, resolveRole, type Ancestor } from './gateway.ts'

const agent = '/home/u/.claude/pinned/claude-2.1.326 --dangerously-skip-permissions --remote-control agent --channels plugin:discord@supermanifolds-plugins plugin:events@supermanifolds-plugins'
const degraded = `/home/u/.local/bin/claude --dangerously-skip-permissions --channels plugin:discord@${DEGRADED_MARKETPLACE}`
const chain = (...args: string[]): Ancestor[] => args.map((a, i) => ({ pid: 1000 + i, args: a }))

describe('discordChannelMarketplaces', () => {
  test('discord among the --channels values -> its marketplace', () => {
    expect(discordChannelMarketplaces(agent)).toEqual(['supermanifolds-plugins'])
    expect(discordChannelMarketplaces('claude --channels=plugin:events@m,plugin:discord@m')).toEqual(['m'])
    expect(discordChannelMarketplaces(degraded)).toEqual([DEGRADED_MARKETPLACE])
  })
  test('no --channels, or discord not a channel -> none', () => {
    expect(discordChannelMarketplaces('claude')).toEqual([])
    expect(discordChannelMarketplaces('claude --channels plugin:events@supermanifolds-plugins --resume plugin:discord@x')).toEqual([])
    expect(discordChannelMarketplaces('claude -p "mention plugin:discord@supermanifolds-plugins"')).toEqual([])
  })
})

describe('resolveRole', () => {
  const plugin = ['bun server.ts', 'bun run --cwd /x --shell=bun --silent start']
  test("the agent's claude (discord among its --channels) -> agent", () => {
    expect(resolveRole({}, chain(...plugin, agent, 'tmux -L briefing new-session'))).toBe('agent')
  })
  test('the degraded bridge (the pinned marketplace) -> degraded, never agent', () => {
    expect(resolveRole({}, chain(...plugin, degraded))).toBe('degraded')
  })
  test('another claude that loads the plugin (no --channels discord) -> tools', () => {
    expect(resolveRole({}, chain(...plugin, 'claude', '-fish'))).toBe('tools')
    expect(resolveRole({}, chain(...plugin, 'claude -p "mention plugin:discord@x"'))).toBe('tools')
    expect(resolveRole({}, [])).toBe('tools')
  })
  test('DISCORD_CLIENT_ROLE from the launcher wins over the ancestors', () => {
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'agent' }, [])).toBe('agent')
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'degraded' }, chain(...plugin, agent))).toBe('degraded')
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'tools' }, chain(...plugin, agent))).toBe('tools')
  })
  test('an unknown DISCORD_CLIENT_ROLE is ignored (ancestors decide)', () => {
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'boss' }, chain('claude'))).toBe('tools')
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'boss' }, chain(agent))).toBe('agent')
  })
  test('DISCORD_CLIENT_ROLE_PID: the role counts only under that pid (a nested claude -p inherits the env, not the role)', () => {
    const c = chain(...plugin, agent)
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'agent', DISCORD_CLIENT_ROLE_PID: '1002' }, c)).toBe('agent')
    const nested = chain(...plugin, 'claude -p "do a thing"', 'bash -c x', 'node worker')
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'agent', DISCORD_CLIENT_ROLE_PID: '4242' }, nested)).toBe('tools')
    expect(resolveRole({ DISCORD_CLIENT_ROLE: 'degraded', DISCORD_CLIENT_ROLE_PID: '4242' }, nested)).toBe('tools')
  })
})

describe('ancestorChain', () => {
  test('starts at the given pid and reads real pids and argv', () => {
    const c = ancestorChain(process.pid, 2)
    expect(c.length).toBeGreaterThan(0)
    expect(c[0].pid).toBe(process.pid)
    expect(c[0].args).toContain('bun')
  })
})
