# events

A channel that hands scheduled work to a long-running Claude Code session. A launchd job
(`agent-trigger` in Alex's dotfiles) writes a small task file into an inbox; this server
delivers it to the session as a channel message; the session claims it, handles it itself or
briefs a background worker (the task file's `Handler:` line), reviews the result and finishes it. If the claim or the finish does not arrive in time, the
trigger runs its own fallback.

## Files

All under `~/.claude/state/agent/` (`EVENTS_STATE_DIR`):

| Path | Written by | Meaning |
|---|---|---|
| `inbox/<task_id>.json` | agent-trigger (tmp + rename) | waiting for a claim |
| `claimed/<task_id>.json` | `claim` (rename) | claimed, worker running |
| `done/<task_id>.json` | `finish`, or the trigger's deadline reaper | outcome |
| `expired/`, `rejected/` | trigger / this server | withdrawn or refused files |
| `artifacts/<task_id>.md` | the worker | the task's output |
| `events.jsonl` | both | `ts task_id kind status [reason]` per claim/finish, rotated at 5 MB |
| `channel-inbound.ts` | this server | epoch seconds of the latest delivery |

A task file holds exactly `task_id`, `kind`, `deadline` (UTC `YYYY-MM-DDTHH:MM:SSZ`), an
optional `prompt_ref` (a path inside the state dir), an optional `model_hint` (`sonnet` or
`haiku`) and an optional `sent_by` (`[a-z0-9-]{1,40}`: what queued the task, shown in
the tag and the notice). Anything else, a file over 64 KB, a file
not owned by the user, a symlink or invalid JSON is moved to `rejected/`. No free text crosses
the channel in either direction: `finish` takes a status (`ok|failed|blocked`), an artifact
path and a reason code, nothing else.

## Reasons

`finish` records why a task ended `failed` or `blocked` as one code (`REASONS` in `lib.ts`):
`deadline`, `tool-error`, `auth`, `permission`, `quota`, `needs-alex`, `selfedit-refused`,
`test-fail`, `input-missing`, `superseded`, `worker-lost`, `other`. Any other value is refused,
and so is a reason with `ok`. From 0.2.1 a `failed` or `blocked` finish needs one (0.2.0 recorded
`other` when it was left out). The code goes into `done/<task_id>.json` (`reason`, `null` for `ok`) and the event
line. Records written by 0.1.x have `reason: null`; readers treat a missing reason as unknown.
`agent-trigger` keeps the same list: it puts the reason into its log end line
(`end error class=failed reason=auth …`) and logs anything outside the list as `reason=invalid`.

## The trigger (`agent-trigger`)

The sender side lives in the dotfiles (`claude/.claude/bin/agent-trigger`; `--help` prints the
usage). `agent-trigger <kind>` needs a task file `~/agent/tasks/<kind>.md`, writes the inbox file
and waits for the claim (`--deadline-claim`, default 120 s) and the finish (`--deadline-finish`,
default 900 s). A missed claim withdraws the file and runs `--fallback <script>`.

| Flag | Effect |
|---|---|
| `--fallback-on-miss` | also run the fallback on a missed finish, and when critical quota mode would skip the kind |
| `--critical-ok` | the kind still runs in critical quota mode |
| `--must-deliver` | `--critical-ok` plus `--fallback-on-miss`, and the fallback also runs on a `failed` or `blocked` finish |
| `--return-on-claim` | exit 0 once claimed; a detached child waits for the finish and logs, alerts and falls back as the trigger would |
| `--detach` | check the arguments, print the task id, run the trigger in the background and exit 0 |
| `--prompt-ref <file>` | an input file inside the state dir, passed as `prompt_ref` |
| `--sent-by <name>` | what queued it, passed as `sent_by` (default: the calling script's name, once the running plugin accepts the key) |
| `--log-name <name>`, `--quiet` | the task-log name; log only, no alerts |

The fallback gets `AGENT_TRIGGER_MISS` (`claim`, `finish` or `critical`), `AGENT_TRIGGER_CLASS`,
`AGENT_TRIGGER_PROMPT_REF`, `AGENT_TRIGGER_TASK_ID`, `AGENT_TRIGGER_KIND` and, for `failed` or
`blocked`, `AGENT_TRIGGER_REASON`. `agent-trigger reap` marks claimed tasks past their deadline
`failed` with reason `deadline`.

Alerts follow the one-voice rule: only the session's own sends reach Alex unmarked. A missed
claim or finish raises one alert, sent through `claude-notify` with the first line
`🛠 system alarm, not Minerva`; a `failed` or `blocked` finish is the session's own decision and
only logs. Triggers include launchd jobs (heartbeat, free time, briefing, digest, routed job
failures) and `bskyd`, the daemon that holds Minerva's Bluesky session, which turns new mentions,
replies and quotes into `agent-trigger bsky-reply` with a text-free input file.

## Artifact front matter

Workers start `artifacts/<task_id>.md` with a front matter block that scripts read instead of
the body (the plugin itself never opens it):

```
---
task_id: <task_id>
kind: <kind>
status: running            # ok | failed | blocked | running
reason: tool-error         # a reason code, with failed or blocked
project: <slug>            # optional
untrusted_sources: [web, email]   # subset of web rss bluesky email slack discord github linear imessage calendar
---
checkpoint: <one line per step, as the worker goes>
```

## Delivery

- Messages arrive as `<channel source="plugin:events:events" task_id kind deadline attempt>`.
- Nothing is sent until the client's `notifications/initialized` plus `EVENTS_SETTLE_MS`
  (default 4000): notifications sent right after connect are dropped by the client.
- Unclaimed tasks are re-sent every `EVENTS_REEMIT_MS` (60 s), at most `EVENTS_REEMIT_MAX` (5)
  times; files still in the inbox are delivered again after a restart.
- Tasks past their deadline are not delivered and cannot be claimed.

## Tools

- `claim(task_id)`: inbox -> claimed. Fails if taken, withdrawn or expired.
- `finish(task_id, status, artifact_path?, reason?)`: writes `done/<task_id>.json`; `reason` is
  required with `failed` and `blocked`.
- `list()`: inbox and claimed tasks (fields only).

## Use

```
/plugin install events@supermanifolds-plugins
```

The channel must be admitted by `allowedChannelPlugins` in managed settings (or loaded with
`--dangerously-load-development-channels` for local work), then:

```sh
claude --channels plugin:events@supermanifolds-plugins
```

Tests: `bun test`.
