/**
 * Which role this plugin process claims from the Discord gateway service (gw.sock).
 *
 * The service owns ClaudeBot's only gateway connection; this plugin is a thin client of it. The
 * service applies precedence by role (agent displaces degraded; a second agent is refused; tools
 * gets methods only and no events), so a stray session must never claim `agent`:
 *
 * - DISCORD_CLIENT_ROLE=agent|degraded|tools, set by the launcher (agent-launch.sh, the degraded
 *   bridge's launcher). When DISCORD_CLIENT_ROLE_PID is set too (the launcher's own pid, which
 *   execs claude), the role counts only in a process that pid is an ancestor of: a `claude -p`
 *   started from inside that session inherits the variable but not the ancestry.
 * - Otherwise a `claude` ancestor started with `--channels ... plugin:discord@<marketplace>`
 *   (this plugin is that session's channel) claims `agent`, or `degraded` when the marketplace is
 *   the pinned degraded copy's (DEGRADED_MARKETPLACE).
 * - Anything else (another claude that merely loads the plugin, e.g. `/discord:access`) is `tools`.
 *
 * Kept apart from server.ts so it can be tested without a socket or an MCP session.
 */
import { execFileSync } from 'child_process'

export type Role = 'agent' | 'degraded' | 'tools'

/** The directory marketplace the degraded bridge loads its pinned copy of this plugin from. */
export const DEGRADED_MARKETPLACE = 'discord-degraded'

// One ancestor's argv (as `ps -o args=` prints it): the marketplaces of the discord plugins named
// among the values of --channels ([] when none).
export function discordChannelMarketplaces(args: string): string[] {
  const tok = args.trim().split(/\s+/)
  const out: string[] = []
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i]
    const vals: string[] = []
    if (t.startsWith('--channels=')) vals.push(...t.slice('--channels='.length).split(','))
    else if (t === '--channels') {
      for (let j = i + 1; j < tok.length && !tok[j].startsWith('-'); j++) vals.push(tok[j])
    } else continue
    for (const v of vals) if (v.startsWith('plugin:discord@')) out.push(v.slice('plugin:discord@'.length))
  }
  return out
}

export interface Ancestor {
  pid: number
  args: string
}

// pid and argv of up to `max` ancestors, starting at the parent. Best effort: [] if ps fails.
export function ancestorChain(startPid: number = process.ppid, max = 6): Ancestor[] {
  const out: Ancestor[] = []
  let pid = startPid
  for (let i = 0; i < max && pid > 1; i++) {
    let line: string
    try {
      line = execFileSync('/bin/ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    } catch {
      break
    }
    const m = line.match(/^(\d+)\s+(.*)$/)
    if (!m) break
    out.push({ pid, args: m[2] })
    pid = Number(m[1])
  }
  return out
}

/** The role to claim in `hello`, from the launcher's env and this process's ancestors. */
export function resolveRole(env: Record<string, string | undefined>, ancestors: Ancestor[]): Role {
  const want = env.DISCORD_CLIENT_ROLE
  if (want === 'agent' || want === 'degraded' || want === 'tools') {
    const pin = env.DISCORD_CLIENT_ROLE_PID
    if (!pin || ancestors.some(a => String(a.pid) === pin)) return want
  }
  for (const a of ancestors) {
    const mps = discordChannelMarketplaces(a.args)
    if (mps.length === 0) continue
    return mps.includes(DEGRADED_MARKETPLACE) ? 'degraded' : 'agent'
  }
  return 'tools'
}
