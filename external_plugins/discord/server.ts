#!/usr/bin/env bun
/**
 * Discord channel for Claude Code.
 *
 * Self-contained MCP server with full access control: pairing, allowlists,
 * guild-channel support with mention-triggering. State lives in
 * ~/.claude/channels/discord/access.json — managed by the /discord:access skill.
 *
 * Discord's search API isn't exposed to bots — fetch_messages is the only
 * lookback, and the instructions tell the model this.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  MessageFlags,
  type Message,
  type PartialMessage,
  type MessageReaction,
  type PartialMessageReaction,
  type User,
  type PartialUser,
  type Attachment,
  type Interaction,
  type ButtonInteraction,
} from 'discord.js'
import { randomBytes } from 'crypto'
import { execFile } from 'child_process'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync, renameSync, realpathSync, chmodSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, sep } from 'path'
import { ancestorArgs, channelMode, gatewayLive } from './gateway.ts'
import {
  type APIRowJSON, type ButtonClickInput, type EmbedView, type EmojiView, type GateInput, type HistoryMsg,
  type InboundInput, type MentionInput, type PollView, type PresenceSpec, type SnapshotView, type StickerView,
  FORWARD_REF, GIF_LIMIT_MAX, INSTRUCTIONS, REACTION_MAX_AGE_MS, SNOWFLAKE_RE, TOOLS, Trickle, WindowLimiter,
  buildButtonEvent, buildButtons, buildInboundMeta, buildPoll, buildPresence, buttonIdOf, checkNonce,
  checkStickers, clampLimit, decideEdit, decideReaction, disableRows, emojiListText, emojiMatches,
  feedbackClass, gateDecision, gateSender, gifListText, historyText, klipyErrorText, klipyResults,
  klipySearchUrl, mentionDecision, oneLine, profileErrorText, profileImage, routeButton, safeAttName,
  showEmoji, snippet, stickerListText,
} from './lib.ts'

const STATE_DIR = process.env.DISCORD_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'discord')
const ACCESS_FILE = join(STATE_DIR, 'access.json')
const APPROVED_DIR = join(STATE_DIR, 'approved')
const ENV_FILE = join(STATE_DIR, '.env')

// Load ~/.claude/channels/discord/.env into process.env. Real env wins.
// Plugin-spawned servers don't get an env block — this is where the token lives.
try {
  // Token is a credential — lock to owner. No-op on Windows (would need ACLs).
  chmodSync(ENV_FILE, 0o600)
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
} catch {}

const TOKEN = process.env.DISCORD_BOT_TOKEN
const STATIC = process.env.DISCORD_ACCESS_MODE === 'static'

if (!TOKEN) {
  process.stderr.write(
    `discord channel: DISCORD_BOT_TOKEN required\n` +
    `  set in ${ENV_FILE}\n` +
    `  format: DISCORD_BOT_TOKEN=MTIz...\n`,
  )
  process.exit(1)
}
const INBOX_DIR = join(STATE_DIR, 'inbox')

// Gateway liveness stamp for the agent's health-check: epoch seconds, written on gateway
// activity (ready, shard ready/resume, each inbound message) and every 60 s while every shard is
// Ready with a recent heartbeat ack (gateway.ts: client.isReady() never turns false again in
// discord.js 14.28.1). A stale stamp with a live process means the bot lost its gateway.
// Written only when this process runs as a session's Discord channel (a `claude --channels
// plugin:discord@...` ancestor), so another claude started in ~/agent can't keep it fresh. Set
// DISCORD_GATEWAY_STAMP to an empty string to turn it off.
const GATEWAY_STAMP = process.env.DISCORD_GATEWAY_STAMP ?? join(homedir(), '.claude', 'state', 'agent', 'discord-gateway.ts')
const STAMP_ON = !!GATEWAY_STAMP && channelMode(ancestorArgs())
if (GATEWAY_STAMP && !STAMP_ON) {
  process.stderr.write('discord channel: not running as a --channels session; gateway stamp off\n')
}
function stampGateway(): void {
  if (!STAMP_ON) return
  try {
    mkdirSync(dirname(GATEWAY_STAMP), { recursive: true })
    const tmp = `${GATEWAY_STAMP}.${process.pid}.tmp`
    writeFileSync(tmp, `${Math.floor(Date.now() / 1000)}\n`)
    renameSync(tmp, GATEWAY_STAMP)
  } catch {}
}

// Last-resort safety net — without these the process dies silently on any
// unhandled promise rejection. With them it logs and keeps serving tools.
process.on('unhandledRejection', err => {
  process.stderr.write(`discord channel: unhandled rejection: ${err}\n`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`discord channel: uncaught exception: ${err}\n`)
})

// Permission-reply spec from anthropics/claude-cli-internal
// src/services/mcp/channelPermissions.ts — inlined (no CC repo dep).
// 5 lowercase letters a-z minus 'l'. Case-insensitive for phone autocorrect.
// Strict: no bare yes/no (conversational), no prefix/suffix chatter.
const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

const client = new Client({
  intents: [
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.DirectMessageReactions,
  ],
  // DMs arrive as partial channels — messageCreate never fires without this.
  // Message/Reaction/User: reactions and edits on messages that aren't cached (older than this
  // process, or claude-notify DMs sent over REST) still emit, as partials (discord.js 14.28.1
  // actions/MessageReactionAdd.js drops them otherwise; MessageUpdate needs Partials.Message).
  partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  // Profile edits (PATCH /users/@me) throw on a 429 instead of waiting it out, so set_profile
  // returns the rate limit to the model rather than hanging the tool call.
  rest: { rejectOnRateLimit: data => data.route === '/users/@me' },
})

type PendingEntry = {
  senderId: string
  chatId: string // DM channel ID — where to send the approval confirm
  createdAt: number
  expiresAt: number
  replies: number
}

type GroupPolicy = {
  requireMention: boolean
  allowFrom: string[]
}

type Access = {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled'
  allowFrom: string[]
  /** Keyed on channel ID (snowflake), not guild ID. One entry per guild channel. */
  groups: Record<string, GroupPolicy>
  pending: Record<string, PendingEntry>
  mentionPatterns?: string[]
  // delivery/UX config — optional, defaults live in the reply handler
  /** Emoji to react with on receipt. Empty string disables. Unicode char or custom emoji ID. */
  ackReaction?: string
  /** Which chunks get Discord's reply reference when reply_to is passed. Default: 'first'. 'off' = never thread. */
  replyToMode?: 'off' | 'first' | 'all'
  /** Max chars per outbound message before splitting. Default: 2000 (Discord's hard cap). */
  textChunkLimit?: number
  /** Split on paragraph boundaries instead of hard char count. */
  chunkMode?: 'length' | 'newline'
}

function defaultAccess(): Access {
  return {
    dmPolicy: 'pairing',
    allowFrom: [],
    groups: {},
    pending: {},
  }
}

const MAX_CHUNK_LIMIT = 2000
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

// reply's files param takes any path. .env is ~60 bytes and ships as an
// upload. Claude can already Read+paste file contents, so this isn't a new
// exfil channel for arbitrary paths — but the server's own state is the one
// thing Claude has no reason to ever send.
function assertSendable(f: string): void {
  let real, stateReal: string
  try {
    real = realpathSync(f)
    stateReal = realpathSync(STATE_DIR)
  } catch { return } // statSync will fail properly; or STATE_DIR absent → nothing to leak
  const inbox = join(stateReal, 'inbox')
  if (real.startsWith(stateReal + sep) && !real.startsWith(inbox + sep)) {
    throw new Error(`refusing to send channel state: ${f}`)
  }
}

function readAccessFile(): Access {
  try {
    const raw = readFileSync(ACCESS_FILE, 'utf8')
    const parsed = JSON.parse(raw) as Partial<Access>
    return {
      dmPolicy: parsed.dmPolicy ?? 'pairing',
      allowFrom: parsed.allowFrom ?? [],
      groups: parsed.groups ?? {},
      pending: parsed.pending ?? {},
      mentionPatterns: parsed.mentionPatterns,
      ackReaction: parsed.ackReaction,
      replyToMode: parsed.replyToMode,
      textChunkLimit: parsed.textChunkLimit,
      chunkMode: parsed.chunkMode,
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultAccess()
    try { renameSync(ACCESS_FILE, `${ACCESS_FILE}.corrupt-${Date.now()}`) } catch {}
    process.stderr.write(`discord: access.json is corrupt, moved aside. Starting fresh.\n`)
    return defaultAccess()
  }
}

// In static mode, access is snapshotted at boot and never re-read or written.
// Pairing requires runtime mutation, so it's downgraded to allowlist with a
// startup warning — handing out codes that never get approved would be worse.
const BOOT_ACCESS: Access | null = STATIC
  ? (() => {
      const a = readAccessFile()
      if (a.dmPolicy === 'pairing') {
        process.stderr.write(
          'discord channel: static mode — dmPolicy "pairing" downgraded to "allowlist"\n',
        )
        a.dmPolicy = 'allowlist'
      }
      a.pending = {}
      return a
    })()
  : null

function loadAccess(): Access {
  return BOOT_ACCESS ?? readAccessFile()
}

function saveAccess(a: Access): void {
  if (STATIC) return
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = ACCESS_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, ACCESS_FILE)
}

function pruneExpired(a: Access): boolean {
  const now = Date.now()
  let changed = false
  for (const [code, p] of Object.entries(a.pending)) {
    if (p.expiresAt < now) {
      delete a.pending[code]
      changed = true
    }
  }
  return changed
}

type GateResult =
  | { action: 'deliver'; access: Access }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

// Track message IDs we recently sent, so reply-to-bot in guild channels
// counts as a mention without needing fetchReference().
const recentSentIds = new Set<string>()
const RECENT_SENT_CAP = 200

function noteSent(id: string): void {
  recentSentIds.add(id)
  if (recentSentIds.size > RECENT_SENT_CAP) {
    // Sets iterate in insertion order — this drops the oldest.
    const first = recentSentIds.values().next().value
    if (first) recentSentIds.delete(first)
  }
}

// The decision is lib.gateDecision (pure); this loads and saves access.json, fetches the
// referenced message when the mention check needs it, and writes the pairing entry.
async function gate(msg: Message): Promise<GateResult> {
  const access = loadAccess()
  const pruned = pruneExpired(access)
  if (pruned) saveAccess(access)

  const input = gateInput(msg)
  let d = gateDecision(input, access, recentSentIds)
  if (d.needReference) {
    input.refAuthorId = await referenceAuthorId(msg)
    d = gateDecision(input, access, recentSentIds)
  }
  const pairing = d.pairing
  if (pairing) {
    let code: string
    if (pairing.isResend) {
      code = pairing.code
      access.pending[code]!.replies = pairing.replies
    } else {
      code = randomBytes(3).toString('hex') // 6 hex chars
      access.pending[code] = pairing.entry
    }
    saveAccess(access)
    return { action: 'pair', code, isResend: pairing.isResend }
  }
  return d.deliver ? { action: 'deliver', access } : { action: 'drop' }
}

// What lib.mentionDecision / lib.gateDecision read from a message.
function mentionInput(msg: Message): MentionInput {
  return {
    mentionsBot: !!client.user && msg.mentions.has(client.user),
    refId: msg.reference?.messageId ?? null,
    botId: client.user?.id ?? null,
    content: msg.content,
  }
}
function gateInput(msg: Message): GateInput {
  const isThread = msg.channel.isThread()
  return {
    ...mentionInput(msg),
    senderId: msg.author.id,
    isDM: msg.channel.type === ChannelType.DM,
    channelId: msg.channelId,
    isThread,
    parentId: isThread ? msg.channel.parentId : null,
    now: Date.now(),
  }
}

// The referenced message's author, for the mention check's fallback. null when the fetch fails
// (the message was deleted, or we lack history perms).
async function referenceAuthorId(msg: Message): Promise<string | null> {
  try {
    const ref = await msg.fetchReference()
    return ref.author.id
  } catch {
    return null
  }
}

async function isMentioned(msg: Message, extraPatterns?: string[]): Promise<boolean> {
  const m = mentionInput(msg)
  const first = mentionDecision(m, extraPatterns, recentSentIds)
  if (first !== null) return first
  m.refAuthorId = await referenceAuthorId(msg)
  return mentionDecision(m, extraPatterns, recentSentIds) === true
}

// The /discord:access skill drops a file at approved/<senderId> when it pairs
// someone. Poll for it, send confirmation, clean up. Discord DMs have a
// distinct channel ID ≠ user ID, so we need the chatId stashed in the
// pending entry — but by the time we see the approval file, pending has
// already been cleared. Instead: the approval file's *contents* carry
// the DM channel ID. (The skill writes it.)

function checkApprovals(): void {
  let files: string[]
  try {
    files = readdirSync(APPROVED_DIR)
  } catch {
    return
  }
  if (files.length === 0) return

  for (const senderId of files) {
    const file = join(APPROVED_DIR, senderId)
    let dmChannelId: string
    try {
      dmChannelId = readFileSync(file, 'utf8').trim()
    } catch {
      rmSync(file, { force: true })
      continue
    }
    if (!dmChannelId) {
      // No channel ID — can't send. Drop the marker.
      rmSync(file, { force: true })
      continue
    }

    void (async () => {
      try {
        const ch = await fetchTextChannel(dmChannelId)
        if ('send' in ch) {
          await ch.send("Paired! Say hi to Claude.")
        }
        rmSync(file, { force: true })
      } catch (err) {
        process.stderr.write(`discord channel: failed to send approval confirm: ${err}\n`)
        // Remove anyway — don't loop on a broken send.
        rmSync(file, { force: true })
      }
    })()
  }
}

if (!STATIC) setInterval(checkApprovals, 5000).unref()

// Discord caps messages at 2000 chars (hard limit — larger sends reject).
// Split long replies, preferring paragraph boundaries when chunkMode is
// 'newline'.

function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      // Prefer the last double-newline (paragraph), then single newline,
      // then space. Fall back to hard cut.
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

async function fetchTextChannel(id: string) {
  const ch = await client.channels.fetch(id)
  if (!ch || !ch.isTextBased()) {
    throw new Error(`channel ${id} not found or not text-based`)
  }
  return ch
}

// Outbound gate — tools can only target chats the inbound gate would deliver
// from. DM channel ID ≠ user ID, so we inspect the fetched channel's type.
// Thread → parent lookup mirrors the inbound gate.
async function fetchAllowedChannel(id: string) {
  const ch = await fetchTextChannel(id)
  const access = loadAccess()
  if (ch.type === ChannelType.DM) {
    if (access.allowFrom.includes(ch.recipientId)) return ch
  } else {
    const key = ch.isThread() ? ch.parentId ?? ch.id : ch.id
    if (key in access.groups) return ch
  }
  throw new Error(`channel ${id} is not allowlisted — add via /discord:access`)
}

async function downloadAttachment(att: Attachment): Promise<string> {
  if (att.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`)
  }
  const res = await fetch(att.url)
  const buf = Buffer.from(await res.arrayBuffer())
  const name = att.name ?? `${att.id}`
  const rawExt = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : 'bin'
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  const path = join(INBOX_DIR, `${Date.now()}-${att.id}.${ext}`)
  mkdirSync(INBOX_DIR, { recursive: true })
  writeFileSync(path, buf)
  return path
}

// Embed and forwarded-message (messageSnapshots) views for lib's formatters. Both are
// untrusted: link previews come from web pages, forwards from other people.
function embedViews(m: { embeds?: readonly { title: string | null; description: string | null; url: string | null }[] | null }): EmbedView[] {
  return (m.embeds ?? []).map(e => ({ title: e.title, description: e.description, url: e.url }))
}
function extrasOf(m: Message | PartialMessage): { embeds: EmbedView[]; forwards: SnapshotView[]; stickers: string[]; poll: PollView | null } {
  const forwards: SnapshotView[] = [...(m.messageSnapshots?.values() ?? [])].map(s => ({
    content: s.content,
    embeds: embedViews(s),
    attachments: s.attachments?.size ?? 0,
  }))
  return { embeds: embedViews(m), forwards, stickers: [...(m.stickers?.values() ?? [])].map(s => s.name), poll: pollView(m) }
}
// A message's poll (question, answers with vote counts, expiry). Untrusted: other people's polls.
function pollView(m: Message | PartialMessage): PollView | null {
  const p = m.poll
  if (!p) return null
  return {
    question: p.question?.text ?? null,
    answers: [...p.answers.values()].map(a => ({ text: a.text ?? null, votes: 'voteCount' in a ? a.voteCount : 0 })),
    expiresAt: p.expiresTimestamp ?? null,
    finalized: !!p.resultsFinalized,
    multiselect: !!p.allowMultiselect,
  }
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

// The guild a chat belongs to (a thread's parent guild too), or null for a DM.
function guildOf(ch: { guild?: { id: string } | null } | null | undefined) {
  const id = ch?.guild?.id
  return id ? client.guilds.cache.get(id) ?? null : null
}

// Presence: discord.js re-identifies with the presence given at construction after a full
// reconnect, so the last set_presence is re-applied on every shardReady, and kept in
// presence.json so it survives a restart.
const PRESENCE_FILE = join(STATE_DIR, 'presence.json')
type PresenceArgs = { status?: string; activity?: string; activity_type?: string }
let presenceArgs: PresenceArgs | null = null
const presenceLimiter = new WindowLimiter(5, 60_000)

function applyPresence(spec: PresenceSpec): void {
  if (!client.user) throw new Error('not connected to Discord yet')
  client.user.setPresence(spec as Parameters<typeof client.user.setPresence>[0])
}
function setPresenceFromArgs(args: Record<string, unknown>): void {
  buildPresence(args) // validate the call on its own
  const merged: PresenceArgs = { ...(presenceArgs ?? {}) }
  if (args.status !== undefined) merged.status = args.status as string
  if (args.activity !== undefined) {
    merged.activity = args.activity as string
    merged.activity_type = (args.activity_type as string | undefined) ?? 'custom'
  }
  applyPresence(buildPresence(merged))
  presenceArgs = merged
  if (STATIC) return
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
    const tmp = PRESENCE_FILE + '.tmp'
    writeFileSync(tmp, JSON.stringify(merged) + '\n', { mode: 0o600 })
    renameSync(tmp, PRESENCE_FILE)
  } catch {}
}
function restorePresence(): void {
  if (!presenceArgs) {
    try {
      const raw = JSON.parse(readFileSync(PRESENCE_FILE, 'utf8')) as PresenceArgs
      buildPresence(raw)
      presenceArgs = raw
    } catch {
      return
    }
  }
  try {
    applyPresence(buildPresence(presenceArgs))
  } catch (e) {
    process.stderr.write(`discord channel: could not restore presence: ${e}\n`)
  }
}

const mcp = new Server(
  { name: 'discord', version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      experimental: {
        'claude/channel': {},
        // Permission-relay opt-in (anthropics/claude-cli-internal#23061).
        // Declaring this asserts we authenticate the replier — which we do:
        // gate()/access.allowFrom already drops non-allowlisted senders before
        // handleInbound runs. A server that can't authenticate the replier
        // should NOT declare this.
        'claude/channel/permission': {},
      },
    },
    instructions: INSTRUCTIONS,
  },
)

// Stores full permission details for "See more" expansion keyed by request_id.
const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()

// Receive permission_request from CC → format → send to all allowlisted DMs.
// Groups are intentionally excluded — the security thread resolution was
// "single-user mode for official plugins." Anyone in access.allowFrom
// already passed explicit pairing; group members haven't.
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
    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    const access = loadAccess()
    const text = `🔐 Permission: ${tool_name}`
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`perm:more:${request_id}`)
        .setLabel('See more')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`perm:allow:${request_id}`)
        .setLabel('Allow')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`perm:deny:${request_id}`)
        .setLabel('Deny')
        .setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
    )
    for (const userId of access.allowFrom) {
      void (async () => {
        try {
          const user = await client.users.fetch(userId)
          await user.send({ content: text, components: [row] })
        } catch (e) {
          process.stderr.write(`permission_request send to ${userId} failed: ${e}\n`)
        }
      })()
    }
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  try {
    switch (req.params.name) {
      case 'reply': {
        const chat_id = args.chat_id as string
        const text = typeof args.text === 'string' ? args.text : ''
        const reply_to = args.reply_to as string | undefined
        const files = (args.files as string[] | undefined) ?? []
        const stickers = args.stickers === undefined ? [] : checkStickers(args.stickers)
        const rows: APIRowJSON[] = args.buttons === undefined ? [] : buildButtons(args.buttons)
        const nonce = args.nonce === undefined ? undefined : checkNonce(args.nonce)
        const silent = args.silent === true
        if (!text.trim() && files.length === 0 && stickers.length === 0) throw new Error('text is empty (it may be empty only with files or stickers)')

        const ch = await fetchAllowedChannel(chat_id)
        if (!('send' in ch)) throw new Error('channel is not sendable')

        for (const f of files) {
          assertSendable(f)
          const st = statSync(f)
          if (st.size > MAX_ATTACHMENT_BYTES) {
            throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`)
          }
        }
        if (files.length > 10) throw new Error('Discord allows max 10 attachments per message')

        const access = loadAccess()
        const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
        const mode = access.chunkMode ?? 'length'
        const replyMode = access.replyToMode ?? 'first'
        const chunks = chunk(text, limit, mode)
        const sentIds: string[] = []

        try {
          for (let i = 0; i < chunks.length; i++) {
            const shouldReplyTo =
              reply_to != null &&
              replyMode !== 'off' &&
              (replyMode === 'all' || i === 0)
            const last = i === chunks.length - 1
            const sent = await ch.send({
              content: chunks[i],
              ...(i === 0 && files.length > 0 ? { files } : {}),
              ...(i === 0 && stickers.length > 0 ? { stickers } : {}),
              ...(i === 0 && nonce ? { nonce, enforceNonce: true } : {}),
              ...(last && rows.length > 0 ? { components: rows } : {}),
              ...(silent ? { flags: MessageFlags.SuppressNotifications } : {}),
              ...(shouldReplyTo
                ? { reply: { messageReference: reply_to, failIfNotExists: false } }
                : {}),
            } as Parameters<typeof ch.send>[0])
            noteSent(sent.id)
            sentIds.push(sent.id)
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          throw new Error(`reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${msg}`)
        }

        const result =
          sentIds.length === 1
            ? `sent (id: ${sentIds[0]})`
            : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`
        return { content: [{ type: 'text', text: result }] }
      }
      case 'fetch_messages': {
        const ch = await fetchAllowedChannel(args.channel as string)
        const limit = clampLimit(args.limit)
        const before = args.before as string | undefined
        if (before !== undefined && !SNOWFLAKE_RE.test(before)) throw new Error('before must be a message id')
        const msgs = await ch.messages.fetch({ limit, ...(before ? { before } : {}) })
        const me = client.user?.id
        // Tool result is newline-joined; lib.historyRow keeps every field on one line and puts
        // the metadata before the text. History includes ungated senders (no-@mention messages
        // in an opted-in channel never hit the gate but still live in channel history).
        const rows: HistoryMsg[] = [...msgs.values()].reverse().map(m => ({
          ts: m.createdAt.toISOString(),
          who: m.author.username,
          isMe: m.author.id === me,
          id: m.id,
          text: m.content,
          replyTo: m.reference && m.reference.type !== FORWARD_REF ? m.reference.messageId ?? null : null,
          attachments: m.attachments.size,
          reactions: [...m.reactions.cache.values()].map(r => ({ emoji: { id: r.emoji.id, name: r.emoji.name }, count: r.count })),
          ...extrasOf(m),
        }))
        return { content: [{ type: 'text', text: historyText(rows, limit) }] }
      }
      case 'remove_reaction': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        const want = String(args.emoji ?? '')
        const r = [...msg.reactions.cache.values()].find(x => emojiMatches(want, { id: x.emoji.id, name: x.emoji.name }))
        if (!r || !r.me) throw new Error(`no ${oneLine(want, 40)} reaction from the bot on that message`)
        await r.users.remove(client.user!.id)
        return { content: [{ type: 'text', text: 'reaction removed' }] }
      }
      case 'delete_message': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        if (!client.user || msg.author.id !== client.user.id) throw new Error("not the bot's message; only its own messages can be deleted")
        await msg.delete()
        return { content: [{ type: 'text', text: `deleted (id: ${msg.id})` }] }
      }
      case 'create_thread': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) {
          throw new Error('threads can only be created in a server text or announcement channel (not a DM or a thread)')
        }
        const name = oneLine(args.name as string, 100)
        if (!name) throw new Error('name is required')
        const auto = args.auto_archive_minutes ?? 1440
        if (![60, 1440, 4320, 10080].includes(auto as number)) throw new Error('auto_archive_minutes must be 60, 1440, 4320 or 10080')
        const opts = { name, autoArchiveDuration: auto as 60 | 1440 | 4320 | 10080 }
        const mid = args.message_id as string | undefined
        const thread = mid
          ? await (await ch.messages.fetch(mid)).startThread(opts)
          : await ch.threads.create(opts)
        return { content: [{ type: 'text', text: `thread created (id: ${thread.id})` }] }
      }
      case 'set_presence': {
        buildPresence(args)
        if (!presenceLimiter.allow(Date.now())) throw new Error('presence changed 5 times in the last minute; try again later')
        setPresenceFromArgs(args)
        return { content: [{ type: 'text', text: 'presence set' }] }
      }
      case 'set_profile': {
        if (!client.user) throw new Error('not connected to Discord yet')
        const edit: { avatar?: string; banner?: string } = {}
        for (const k of ['avatar', 'banner'] as const) {
          const v = args[k]
          if (v === undefined) continue
          assertSendable(v as string)
          edit[k] = profileImage(v as string, STATE_DIR).dataUri
        }
        if (!edit.avatar && !edit.banner) throw new Error('pass avatar and/or banner (absolute image paths)')
        try {
          await client.user.edit(edit)
        } catch (e) {
          throw new Error(profileErrorText(e))
        }
        return { content: [{ type: 'text', text: `profile updated (${Object.keys(edit).join(', ')})` }] }
      }
      case 'gif_search': {
        const query = typeof args.query === 'string' ? args.query.replace(/\s+/g, ' ').trim() : ''
        if (!query) throw new Error('query is required')
        if (query.length > 100) throw new Error('query is longer than 100 characters')
        const n = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 5
        const limit = Math.max(1, Math.min(n, GIF_LIMIT_MAX))
        return { content: [{ type: 'text', text: await gifSearch(query, limit) }] }
      }
      case 'list_emoji': {
        const groups: { label: string; emojis: EmojiView[] }[] = []
        try {
          const app = await client.application!.emojis.fetch()
          groups.push({ label: 'application (usable anywhere)', emojis: [...app.values()].map(e => ({ id: e.id, name: e.name, animated: e.animated })) })
        } catch {}
        // A DM (or no chat_id) lists every server's emoji: the bot can use them all in DMs.
        const only = args.chat_id ? guildOf(await fetchAllowedChannel(args.chat_id as string) as { guild?: { id: string } | null }) : null
        const guilds = only ? [only] : [...client.guilds.cache.values()]
        for (const g of guilds) {
          const emojis = await g.emojis.fetch().catch(() => g.emojis.cache)
          groups.push({ label: `server ${g.id} ${oneLine(g.name, 60)}`, emojis: [...emojis.values()].map(e => ({ id: e.id, name: e.name, animated: e.animated, available: e.available })) })
        }
        return { content: [{ type: 'text', text: emojiListText(groups) }] }
      }
      case 'list_stickers': {
        const only = args.chat_id ? guildOf(await fetchAllowedChannel(args.chat_id as string) as { guild?: { id: string } | null }) : null
        const guilds = only ? [only] : [...client.guilds.cache.values()]
        const groups: { label: string; stickers: StickerView[] }[] = []
        for (const g of guilds) {
          const st = await g.stickers.fetch().catch(() => g.stickers.cache)
          groups.push({ label: `server ${g.id} ${oneLine(g.name, 60)}`, stickers: [...st.values()].map(s => ({ id: s.id, name: s.name, description: s.description, tags: s.tags, available: s.available })) })
        }
        return { content: [{ type: 'text', text: stickerListText(groups) }] }
      }
      case 'forward_message': {
        const from = await fetchAllowedChannel(args.chat_id as string)
        const to = await fetchAllowedChannel(args.to_chat_id as string)
        const msg = await from.messages.fetch(args.message_id as string)
        const sent = await msg.forward(to as Parameters<typeof msg.forward>[0])
        noteSent(sent.id)
        return { content: [{ type: 'text', text: `forwarded (id: ${sent.id})` }] }
      }
      case 'pin_message':
      case 'unpin_message': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        if (req.params.name === 'pin_message') await msg.pin()
        else await msg.unpin()
        return { content: [{ type: 'text', text: `${req.params.name === 'pin_message' ? 'pinned' : 'unpinned'} (id: ${msg.id})` }] }
      }
      case 'create_poll': {
        const poll = buildPoll(args)
        const ch = await fetchAllowedChannel(args.chat_id as string)
        if (!('send' in ch)) throw new Error('channel is not sendable')
        const sent = await ch.send({
          poll,
          ...(args.silent === true ? { flags: MessageFlags.SuppressNotifications } : {}),
        } as Parameters<typeof ch.send>[0])
        noteSent(sent.id)
        return { content: [{ type: 'text', text: `poll posted (id: ${sent.id})` }] }
      }
      case 'end_poll': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        if (!client.user || msg.author.id !== client.user.id) throw new Error("not the bot's poll; only its own polls can be ended")
        if (!msg.poll) throw new Error('that message has no poll')
        await msg.poll.end()
        return { content: [{ type: 'text', text: `poll ended (id: ${msg.id})` }] }
      }
      case 'react': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        await msg.react(args.emoji as string)
        return { content: [{ type: 'text', text: 'reacted' }] }
      }
      case 'edit_message': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        let components: APIRowJSON[] | undefined
        if (args.buttons !== undefined) components = buildButtons(args.buttons)
        if (args.disable_buttons === true) {
          const current = components ?? (msg.components.map(c => c.toJSON()) as unknown as APIRowJSON[])
          components = disableRows(current.filter(r => r && r.type === 1 && Array.isArray(r.components)))
        }
        const edited = await msg.edit({
          content: args.text as string,
          ...(components !== undefined ? { components } : {}),
        } as Parameters<typeof msg.edit>[0])
        return { content: [{ type: 'text', text: `edited (id: ${edited.id})` }] }
      }
      case 'download_attachment': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        if (msg.attachments.size === 0) {
          return { content: [{ type: 'text', text: 'message has no attachments' }] }
        }
        const lines: string[] = []
        for (const att of msg.attachments.values()) {
          const path = await downloadAttachment(att)
          const kb = (att.size / 1024).toFixed(0)
          lines.push(`  ${path}  (${safeAttName(att)}, ${att.contentType ?? 'unknown'}, ${kb}KB)`)
        }
        return {
          content: [{ type: 'text', text: `downloaded ${lines.length} attachment(s):\n${lines.join('\n')}` }],
        }
      }
      default:
        return {
          content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }],
          isError: true,
        }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }],
      isError: true,
    }
  }
})

await mcp.connect(new StdioServerTransport())

// When Claude Code closes the MCP connection, stdin gets EOF. Without this
// the gateway stays connected as a zombie holding resources.
let shuttingDown = false
function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write('discord channel: shutting down\n')
  setTimeout(() => process.exit(0), 2000)
  void Promise.resolve(client.destroy()).finally(() => process.exit(0))
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

client.on('error', err => {
  process.stderr.write(`discord channel: client error: ${err}\n`)
})

// Button-click handler for permission requests. customId is
// `perm:allow:<id>`, `perm:deny:<id>`, or `perm:more:<id>`.
// Security mirrors the text-reply path: allowFrom must contain the sender.
client.on('interactionCreate', async (interaction: Interaction) => {
  if (!interaction.isButton()) return
  const route = routeButton(interaction.customId)
  if (route?.kind === 'mb') {
    await handleButton(interaction).catch(e => process.stderr.write(`discord: handleButton failed: ${e}\n`))
    return
  }
  if (!route) return
  const access = loadAccess()
  if (!access.allowFrom.includes(interaction.user.id)) {
    await interaction.reply({ content: 'Not authorized.', ephemeral: true }).catch(() => {})
    return
  }
  const { behavior, requestId: request_id } = route

  if (behavior === 'more') {
    const details = pendingPermissions.get(request_id)
    if (!details) {
      await interaction.reply({ content: 'Details no longer available.', ephemeral: true }).catch(() => {})
      return
    }
    const { tool_name, description, input_preview } = details
    let prettyInput: string
    try {
      prettyInput = JSON.stringify(JSON.parse(input_preview), null, 2)
    } catch {
      prettyInput = input_preview
    }
    const expanded =
      `🔐 Permission: ${tool_name}\n\n` +
      `tool_name: ${tool_name}\n` +
      `description: ${description}\n` +
      `input_preview:\n${prettyInput}`
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`perm:allow:${request_id}`)
        .setLabel('Allow')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`perm:deny:${request_id}`)
        .setLabel('Deny')
        .setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
    )
    await interaction.update({ content: expanded, components: [row] }).catch(() => {})
    return
  }

  void mcp.notification({
    method: 'notifications/claude/channel/permission',
    params: { request_id, behavior },
  })
  pendingPermissions.delete(request_id)
  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'
  // Replace buttons with the outcome so the same request can't be answered
  // twice and the chat history shows what was chosen.
  await interaction
    .update({ content: `${interaction.message.content}\n\n${label}`, components: [] })
    .catch(() => {})
})

// Buttons the bot put on its own messages (reply/edit_message `buttons`): a click becomes
// event="button". Same sender gate as reactions and edits: allowlisted users always, anyone else in
// an opted-in channel through a trickle limiter. The click is acknowledged at once (no visible
// change); the model answers with reply or edit_message if it wants to.
const buttonTrickle = new Trickle(20, 10_000)

async function handleButton(i: ButtonInteraction): Promise<void> {
  const button_id = buttonIdOf(i.customId)!
  const me = client.user?.id
  const msg = i.message
  if (!me || msg.author.id !== me) {
    await i.deferUpdate().catch(() => {})
    return
  }
  const ch = i.channel
  const access = loadAccess()
  const allowlisted = access.allowFrom.includes(i.user.id)
  const g = gateSender(access, {
    isDM: !i.inGuild(),
    channelId: i.channelId ?? msg.channelId,
    parentId: ch && 'isThread' in ch && ch.isThread() ? ch.parentId : null,
    userId: i.user.id,
    isBot: !!i.user.bot,
    botId: me,
  })
  if (!g.ok) {
    await i.reply({ content: 'Not authorized.', flags: MessageFlags.Ephemeral }).catch(() => {})
    return
  }
  if (!allowlisted && !buttonTrickle.allow(`${msg.id}:${i.user.id}:${button_id}`, Date.now())) {
    await i.deferUpdate().catch(() => {})
    return
  }
  await i.deferUpdate().catch(() => {})
  const click: ButtonClickInput = {
    customId: i.customId,
    buttonId: button_id,
    chatId: msg.channelId,
    messageId: msg.id,
    messageContent: msg.content,
    rows: msg.components as unknown as ButtonClickInput['rows'],
    ...extrasOf(msg),
    username: i.user.username,
    userId: i.user.id,
    now: Date.now(),
  }
  mcp.notification({
    method: 'notifications/claude/channel',
    params: buildButtonEvent(click),
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver button click to Claude: ${err}\n`)
  })
}

client.on('messageCreate', msg => {
  stampGateway()
  if (msg.author.bot) return
  handleInbound(msg).catch(e => process.stderr.write(`discord: handleInbound failed: ${e}\n`))
})

async function handleInbound(msg: Message): Promise<void> {
  const result = await gate(msg)

  if (result.action === 'drop') return

  if (result.action === 'pair') {
    const lead = result.isResend ? 'Still pending' : 'Pairing required'
    try {
      await msg.reply(
        `${lead} — run in Claude Code:\n\n/discord:access pair ${result.code}`,
      )
    } catch (err) {
      process.stderr.write(`discord channel: failed to send pairing code: ${err}\n`)
    }
    return
  }

  // Permission-reply intercept: if this looks like "yes xxxxx" for a
  // pending permission request, emit the structured event instead of
  // relaying as chat. The sender is already gate()-approved at this point
  // (non-allowlisted senders were dropped above), so we trust the reply.
  const permMatch = PERMISSION_REPLY_RE.exec(msg.content)
  if (permMatch) {
    void mcp.notification({
      method: 'notifications/claude/channel/permission',
      params: {
        request_id: permMatch[2]!.toLowerCase(),
        behavior: permMatch[1]!.toLowerCase().startsWith('y') ? 'allow' : 'deny',
      },
    })
    const emoji = permMatch[1]!.toLowerCase().startsWith('y') ? '✅' : '❌'
    void msg.react(emoji).catch(() => {})
    return
  }

  // Typing indicator — signals "processing" until we reply (or ~10s elapses).
  if ('sendTyping' in msg.channel) {
    void msg.channel.sendTyping().catch(() => {})
  }

  // Ack reaction — lets the user know we're processing. Fire-and-forget.
  const access = result.access
  if (access.ackReaction) {
    void msg.react(access.ackReaction).catch(() => {})
  }

  // Content and meta are lib.buildInboundMeta (pure). The message's fields are read here, before
  // the reference fetch; the referenced message (a reply's context) is fetched here too.
  const input: InboundInput = {
    chatId: msg.channelId,
    messageId: msg.id,
    content: msg.content,
    username: msg.author.username,
    userId: msg.author.id,
    createdTimestamp: msg.createdTimestamp,
    attachments: [...msg.attachments.values()].map(a => ({ id: a.id, name: a.name, size: a.size, contentType: a.contentType })),
    ...extrasOf(msg),
  }

  // If this is a reply, include the referenced message for context.
  if (msg.reference?.messageId && msg.reference.type !== FORWARD_REF) {
    try {
      const ref = await msg.fetchReference()
      input.replyTo = { id: ref.id, username: ref.author.username, content: ref.content, ...extrasOf(ref) }
    } catch {}
  }

  mcp.notification({
    method: 'notifications/claude/channel',
    params: buildInboundMeta(input),
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver inbound to Claude: ${err}\n`)
  })
}

// Reactions (lib.decideReaction): an allowlisted user's reaction on one of the bot's messages
// is feedback and always delivered; anyone else's, in an opted-in channel, only on the bot's
// messages from the last 24 h and through a trickle limiter. Reactions on other messages and
// all removals are dropped (no messageReactionRemove handler: feedback.jsonl is append-only and
// a removed 👍 carries no new rating). Gating runs on ids first, so dropped events cost no REST.
const reactionTrickle = new Trickle()

client.on('messageReactionAdd', (reaction, user) => {
  handleReaction(reaction, user).catch(e => process.stderr.write(`discord: handleReaction failed: ${e}\n`))
})

async function handleReaction(reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser): Promise<void> {
  const me = client.user?.id
  if (!me || user.id === me) return
  let msg = reaction.message
  const ch = msg.channel
  if (!ch) return
  const access = loadAccess()
  const allowlisted = access.allowFrom.includes(user.id)
  const ctx = {
    isDM: ch.type === ChannelType.DM,
    channelId: msg.channelId,
    parentId: ch.isThread() ? ch.parentId : null,
    userId: user.id,
    // A partial user only comes from a DM payload; non-allowlisted DM senders drop anyway.
    isBot: user.partial ? !allowlisted : !!user.bot,
    botId: me,
  }
  const g = gateSender(access, ctx)
  if (!g.ok) return
  if (!g.allowlisted && Date.now() - msg.createdTimestamp > REACTION_MAX_AGE_MS) return
  if (msg.partial) {
    try { msg = await msg.fetch() } catch { return }
  }
  const d = decideReaction(access, {
    ...ctx,
    targetId: msg.id,
    targetAuthorId: msg.author?.id ?? null,
    targetCreatedAt: msg.createdTimestamp,
    now: Date.now(),
  }, reactionTrickle)
  if (!d.deliver) return
  const emoji = showEmoji({ id: reaction.emoji.id, name: reaction.emoji.name })
  const cls = d.kind === 'feedback' && !reaction.emoji.id ? feedbackClass(reaction.emoji.name ?? '') : null
  let username = user.username
  if (!username) {
    try { username = (await user.fetch()).username } catch {}
  }
  mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: `(reaction ${emoji} on your message ${msg.id})`,
      meta: {
        event: 'reaction',
        chat_id: msg.channelId,
        target_message_id: msg.id,
        target_is_me: 'true',
        target_snippet: snippet({ content: msg.content, ...extrasOf(msg) }),
        emoji,
        user: oneLine(username ?? user.id, 64),
        user_id: user.id,
        ts: new Date().toISOString(),
        ...(cls ? { feedback_class: cls } : {}),
      },
    },
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver reaction to Claude: ${err}\n`)
  })
}

// Edits (lib.decideEdit): content changes only (edited_timestamp set, text differs), on
// messages under 24 h old, from senders the message gate would deliver (no pairing; in a
// requireMention channel the edited text must address the bot), never bots or the bot itself.
client.on('messageUpdate', (oldMsg, newMsg) => {
  handleEdit(oldMsg, newMsg).catch(e => process.stderr.write(`discord: handleEdit failed: ${e}\n`))
})

async function handleEdit(oldMsg: Message | PartialMessage, newMsg: Message | PartialMessage): Promise<void> {
  const me = client.user?.id
  if (!me) return
  const oldContent = oldMsg.partial ? null : oldMsg.content
  const decide = (m: Message | PartialMessage) => decideEdit({
    oldContent,
    newContent: m.content ?? '',
    editedAt: m.editedTimestamp,
    createdAt: m.createdTimestamp,
    now: Date.now(),
  })
  if (!decide(newMsg).deliver) return
  let m = newMsg
  if (m.partial) {
    try { m = await m.fetch() } catch { return }
    if (!decide(m).deliver) return
  }
  const author = m.author
  if (!author || author.bot || author.id === me) return
  const ch = m.channel
  const access = loadAccess()
  const g = gateSender(access, {
    isDM: ch.type === ChannelType.DM,
    channelId: m.channelId,
    parentId: ch.isThread() ? ch.parentId : null,
    userId: author.id,
    isBot: !!author.bot,
    botId: me,
  })
  if (!g.ok) return
  if (g.requireMention && !(await isMentioned(m as Message, access.mentionPatterns))) return
  mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: m.content || '(empty)',
      meta: {
        event: 'edit',
        chat_id: m.channelId,
        message_id: m.id,
        user: author.username,
        user_id: author.id,
        ts: new Date(m.editedTimestamp ?? Date.now()).toISOString(),
        created_ts: m.createdAt.toISOString(),
        ...(oldContent !== null ? { old_content: oneLine(oldContent, 500) } : {}),
      },
    },
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver edit to Claude: ${err}\n`)
  })
}

client.once('ready', c => {
  process.stderr.write(`discord channel: gateway connected as ${c.user.tag}\n`)
  stampGateway()
  // Reaction events in a DM whose channel isn't cached are dropped inside discord.js (the
  // payload has no channel type). Open (fetch) the allowlisted users' DM channels once so their
  // reactions on claude-notify DMs arrive before they've written anything.
  for (const id of loadAccess().allowFrom) {
    void client.users.createDM(id).catch(err => process.stderr.write(`discord channel: could not open DM ${id}: ${err}\n`))
  }
  restorePresence()
})
client.on('shardReady', () => {
  stampGateway()
  if (client.user) restorePresence()
})
client.on('shardResume', () => stampGateway())
setInterval(() => {
  if (gatewayLive(client.ws.shards.values(), Date.now())) stampGateway()
}, 60_000).unref()

client.login(TOKEN).catch(err => {
  process.stderr.write(`discord channel: login failed: ${err}\n`)
  process.exit(1)
})
