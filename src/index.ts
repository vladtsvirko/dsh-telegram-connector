/**
 * dsh-telegram-connector — a Telegram control plane for DeepSeek Harness.
 *
 * The mapping follows DSH's own containment hierarchy:
 *
 *   private chat with the bot     the control plane (workspaces, plugins, components)
 *   group                         one or more workspaces
 *   topic inside that group       one session, owned by one workspace
 *   General topic                 the group dashboard
 *
 * A group with more than one workspace prefixes every session topic with
 * `[Workspace]`; the prefix is what routes an empty topic to its workspace.
 *
 * @module dsh-telegram-connector
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { cp, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'

import { TelegramClient, TelegramApiError, isRichRejected, type TgCallbackQuery, type TgInlineKeyboard, type TgMessage, type TgWidgetQuery } from './telegram.js'
import { splitForHtml, splitMessage, toPlainText, toRichMarkdown, toTelegramHtml } from './render.js'
import { PANEL_MAX_WORKSPACES, panelCaption, panelComponents, panelDevtools, panelError, panelOk, panelPlugins, panelSpaces, panelStatus, panelWeb, renderPanelHtml, workspaceLink, type PanelDevtools, type PanelPlugin, type PanelState, type PanelTrial } from './panel.js'
import { renderCard, renderRichCard, type CardLine, type CardView } from './cards.js'
import { installTelegramPrompt, registerTelegramSkills } from './telegram-prompt.js'
import {
  attachmentPlaceholder,
  formatBytes,
  isImageMediaType,
  MAX_TELEGRAM_DOWNLOAD,
  mediaDescriptor,
  stagedKey,
  type MediaDescriptor,
} from './media.js'
import {
  formatForwardedReference,
  forwardedReference,
  mediaReplyPrompt,
  referenceOf,
  referencePrompt,
  type ForwardedReference,
  type ReplyReference,
} from './reference.js'
import {
  allowedReactionsText,
  describeReactions,
  parseReactionValue,
  resolveReactions,
  type ReactionSettings,
} from './reactions.js'
import { createTopicWorkspace } from './sessions.js'
import {
  describeBundle,
  describeBundleList,
  describeChange,
  describeInspection,
  localized,
  type BundleInfo,
  type ChangeResult,
  type Inspection,
  type PluginManagerService,
} from './plugins.js'
import { SupervisorClient, deadlineText, parseTrialCallback, trialCallbackData, type SupervisorStatus } from './supervisor.js'
import { compareVersions, parseUpdateArgs, resolveRelease } from './updates.js'
import { COMMANDS, commandMenu, hasHelpFlag, indexText, lookupText, manualText, stripHelpFlag, unknownHelp, type Surface } from './help.js'
import { componentDetail, componentsList, controlHome, devtoolAuthHelp, devtoolConfirm, devtoolDetail, devtoolProgress, devtoolsScreen, helpDoc, helpGroup, helpRoot, noticeScreen, pluginDetail, pluginsList, pluginUpdates, promptScreen, settings as settingsScreen, updatePreview, updates as updatesScreen, webScreen, type ComponentSummary, type HelpEntry, type HomeAlerts, type PluginSummary, type UpdateSlot, type UpdateSnapshot } from './control.js'
import { jobActive, readDevtoolsStatus, type DevtoolsJob, type DevtoolsStatus } from './devtools.js'
import { resolveTimeZone, validTimeZone } from './time.js'
import { connectorVersion, runtimeVersion, supportedRange } from './about.js'
import { BotPool, type BotHandle } from './bots.js'
import { Outbox, type ItemPriority, type OutboxItem } from './outbox.js'
import { isFreshInput, SessionBridge, type TurnRecord } from './bridge.js'
import { claimsTopic, isForeignPrompt, messageText, promptText } from './mirror.js'
import { HELD_BY_OTHER_RUNTIME, heldByAnotherTopic, isOwnershipError, OWNERSHIP_HINT, SessionHeldError } from './errors.js'
import {
  commandLabel,
  formatLiveProcess,
  formatProcessSummary,
  formatProcessSummaryText,
  redactPreview,
  redactSecrets,
  skillLabel,
  toolLabel,
  type ProcessItem,
} from './process.js'
import {
  allowedDuringUpdate,
  isReservedConnectorCommand,
  normalizeSlashInput,
  parseSlash,
  unescapeLeadingSlash,
} from './slash.js'
import {
  bindingsPath,
  findWorkspace,
  loadBindings,
  removeSession,
  saveBindings,
  sessionFor,
  sessionKey,
  sessionsOfChat,
  sessionsOfWorkspace,
  setSession,
  workspacesOfChat,
  type Bindings,
  type ModelChoice,
  type SessionBinding,
  type WorkspaceBinding,
} from './bindings.js'

export const name = 'dsh-telegram-connector'
export const inject = ['agents', 'sessions']

export interface ConnectorConfigInput {
  botToken?: string
  allowedUserIds?: number[]
  adminUserId?: number
  workspaceRoot?: string
  provider?: string
  model?: string
  editIntervalMs?: number
  pollTimeoutSeconds?: number
  requestTimeoutSeconds?: number
  downloadTimeoutSeconds?: number
  reconcileIntervalSeconds?: number
  processMode?: 'off' | 'summary' | 'live'
  agentPreset?: string
  reactionsEnabled?: boolean
  readReaction?: string
  streamingReaction?: string
  stagedReaction?: string
}

export const Config: Schema<ConnectorConfigInput, ConnectorConfig> = Schema.object({
  botToken: Schema.string().default('').volatile(),
  allowedUserIds: Schema.array(Schema.number()).default([]).volatile(),
  adminUserId: Schema.number().volatile(),
  workspaceRoot: Schema.string().default(''),
  provider: Schema.string(),
  model: Schema.string(),
  editIntervalMs: Schema.number().default(1200),
  pollTimeoutSeconds: Schema.number().default(25),
  /** Deadline for one Bot API call; a hung call must not freeze a topic. */
  requestTimeoutSeconds: Schema.number().default(60),
  downloadTimeoutSeconds: Schema.number().default(120),
  reconcileIntervalSeconds: Schema.number().default(60),
  processMode: Schema.union(['off', 'summary', 'live']).default('live'),
  agentPreset: Schema.string(),
  reactionsEnabled: Schema.boolean().default(true),
  readReaction: Schema.string().default('👀'),
  streamingReaction: Schema.string().default('✍'),
  stagedReaction: Schema.string().default('🙉'),
})

export interface ConnectorConfig {
  botToken: Volatile<string>
  allowedUserIds: Volatile<number[]>
  /** The one account that may run update/restart/rollback/plugins commands. */
  adminUserId: Volatile<number | undefined>
  workspaceRoot?: string
  provider?: string
  model?: string
  editIntervalMs?: number
  pollTimeoutSeconds?: number
  /** Deadline for one Bot API call, in seconds. */
  requestTimeoutSeconds?: number
  /** Deadline for a Telegram file download, in seconds. */
  downloadTimeoutSeconds?: number
  reconcileIntervalSeconds?: number
  /**
   * `off` hides process rows; `summary` sends one collapsed summary per turn;
   * `live` edits a process card during the turn and finalises it collapsed.
   */
  processMode?: 'off' | 'summary' | 'live'
  agentPreset?: string
  reactionsEnabled?: boolean
  readReaction?: string
  streamingReaction?: string
  stagedReaction?: string
}

/** The narrow surface of DSH's agentPresets service used by this plugin. */
interface AgentPresetService {
  readonly defaultId: string
  resolve(id?: string): Promise<{ id: string; broken?: unknown }>
  mount(ctx: Context, id: string): Promise<unknown>
}

/** The subset of dsh-commands used by the Telegram slash bridge. */
interface HostCommandDescriptor {
  name: string
  description?: string
  input?: { hint?: string }
}

interface HostCommandService {
  list(agent: Agent): readonly HostCommandDescriptor[]
  execute(
    agent: Agent,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<{ result: { kind: 'success' | 'error'; text?: string } } | undefined>
}

/** The subset of dsh-skill's registry used to list user-invocable skills. */
interface SkillSummaryView {
  name: string
  description?: string
  invocation?: { userInvocable?: boolean }
}

interface SkillListService {
  list(options: { cwd?: string }): Promise<readonly SkillSummaryView[]>
}

interface WorkspaceView {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]
}

interface WorkspaceController {
  create(request: { path: string }): Promise<{ workspace: WorkspaceView; created: boolean }>
  rename(request: { workspaceId: string; title: string }): Promise<unknown>
  delete(request: { workspaceId: string }): Promise<unknown>
  /** Adopt a session into a workspace's navigation list (and optional order). */
  insertSessionBefore(request: {
    workspaceId: string
    sessionId: string
    beforeSessionId?: string
  }): Promise<unknown>
}

interface RegistryEntry {
  id: string
  path: string
  title: string
  sessionIds?: string[]
}

interface RegistryWorkspace {
  id: string
  path: string
  sessionIds: string[]
  /** Adopt a session: validates its stored cwd against this workspace's path. */
  attachSession(sessionId: string): Promise<void>
}

interface WorkspaceRegistry {
  list(): RegistryEntry[]
  get(workspaceId: string): RegistryWorkspace | undefined
  /** Existing registration owning this canonical directory, if any. */
  resolveByPath(path: string): Promise<RegistryWorkspace | undefined>
  /** Register a directory (idempotent for the same canonical path). */
  create(path: string, title?: string): Promise<RegistryWorkspace>
  readonly archivedSessionIds: string[]
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
}

/** One live-preferred record from `sessionQuery.listSessions()`. */
interface SessionListRecord {
  header?: {
    id?: unknown
    cwd?: unknown
    origin?: unknown
    delegationDepth?: unknown
  }
  live?: unknown
  persisted?: unknown
}

/**
 * The part of `sessionQuery` that `/sync` needs for discovery. The workspace
 * registry is the authoritative ownership list, but its in-memory projection
 * can lag behind the session corpus for sessions created outside the Web UI's
 * attach path; `/sync` checks the corpus so a user session never stays
 * invisible to Telegram just because it is missing from that projection.
 */
interface SessionQueryService {
  listSessions?: (signal?: AbortSignal) => Promise<unknown[]>
  readSession?: (id: string) => unknown
  readTitle?: (id: string) => unknown
}

/** Host-confirmed reading state for one Session (DSH 0.3 session-status plugin). */
interface SessionReadState {
  readonly sessionId: string
  readonly completedTurn: number
  readonly failed: boolean
  readonly readTurn: number
  readonly manualUnread: boolean
}

type SessionReadAction =
  | { readonly type: 'unread' }
  | { readonly type: 'read' | 'acknowledge'; readonly throughTurn: number }

interface SessionStatusService {
  mark(sessionId: string, action: SessionReadAction): Promise<void>
  follow(signal: AbortSignal): AsyncIterable<
    | { readonly type: 'baseline'; readonly items: readonly SessionReadState[] }
    | { readonly type: 'changed'; readonly state: SessionReadState }
  >
}

/** One short-lived browser login link (DSH 0.3 remote-connection plugin). */
interface RemoteLoginTicket {
  readonly id: string
  readonly url: string
  readonly lifetimeMs: number
}

interface PairingRequestView {
  readonly id: string
  readonly code: string
  readonly sourceIp: string | null
  readonly expiresInMs: number
}

interface PairingRequestsValue {
  readonly requests: readonly PairingRequestView[]
  readonly pollIntervalMs: number
}

/** In-process owner call into a Host Remote namespace. */
interface RemoteGatewayService {
  invoke(request: {
    readonly namespace: string
    readonly method: string
    readonly args: Readonly<Record<string, unknown>>
    readonly peer: unknown
  }): Promise<unknown>
}

interface ConnectionHandleView {
  readonly browserPeer?: unknown
  authenticatedUrl?(base: string): string
}

/**
 * Optional host services.
 *
 * Cordis installs an access guard on the context proxy: reading
 * `ctx.workspaceRegistry` throws unless the service is in `inject`, even when it
 * is simply absent from this composition. `ctx.get()` is the unguarded accessor
 * and returns `undefined` instead, which is what an optional dependency needs.
 */
function serviceOf<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx as unknown as { get(name: string): unknown }).get(name) as T | undefined
  } catch {
    return undefined
  }
}

function controllerOf(ctx: Context): WorkspaceController | undefined {
  return serviceOf<WorkspaceController>(ctx, 'workspaceController')
}

function registryOf(ctx: Context): WorkspaceRegistry | undefined {
  return serviceOf<WorkspaceRegistry>(ctx, 'workspaceRegistry')
}

function sessionStatusOf(ctx: Context): SessionStatusService | undefined {
  return serviceOf<SessionStatusService>(ctx, 'sessionStatus')
}

/**
 * Invoke a Host Remote method as the trusted browser/owner Peer.
 *
 * Some 0.3 services (notably `remoteConnection`) gate their methods on the
 * caller's Remote principal and are therefore not callable as plain host
 * services. The API gateway dispatches an in-process call with an explicit
 * owner Peer, which is exactly the authority the Telegram admin has.
 */
async function invokeOwnerRemote<T>(
  ctx: Context,
  namespace: string,
  method: string,
  args: Readonly<Record<string, unknown>> = {},
): Promise<T> {
  const gateway = serviceOf<RemoteGatewayService>(ctx, 'typertGateway')
  const connection = serviceOf<ConnectionHandleView>(ctx, 'connection')
  const peer = connection?.browserPeer
  if (gateway === undefined || peer === undefined) {
    throw new Error('the Host API gateway is unavailable')
  }
  return await gateway.invoke({ namespace, method, args, peer }) as T
}

/**
 * Whether Telegram said the topic itself is gone.
 *
 * Only this may drop a session binding. A 429, a 5xx or a transport failure must
 * not: `/sync` would orphan a healthy topic and mint a duplicate next to it.
 */
function isTopicGone(error: unknown): boolean {
  if (!(error instanceof TelegramApiError)) return false
  if (error.errorCode !== 400 && error.errorCode !== 404) return false
  return /message thread not found|topic[_ ]?(deleted|closed)|thread.*(not found|deleted)/i.test(error.description)
}

interface TopicRuntime {
  chatId: number
  threadId: number
  workspace: WorkspaceBinding
  session: SessionBinding
  agent?: Agent
  /**
   * Set when another client (a web UI tab) takes the session's write handle.
   * Until the next prompt this plugin lands, the topic mirrors that client
   * instead of streaming into a handle it no longer owns.
   */
  foreign?: boolean
  /**
   * A sink for a session driven elsewhere (the web UI). It streams into the
   * topic exactly like a Telegram turn, but it does not echo the prompt it did
   * not send and shows no process card — the user watches that in the web UI.
   */
  mirror?: boolean
  dispose?: () => Promise<void>
  buffer: string
  parts: number[]
  /** Parallel to `parts`: whether that message was sent as a rich message. */
  partRich: boolean[]
  /** Sticky transport choice for this stream; once rich fails, stay on HTML. */
  richMode?: 'rich' | 'html'
  /** Messages carrying the streaming reaction; cleared when the turn settles. */
  reactionParts: Map<number, { bot: BotHandle; pending: Promise<void> }>
  /** Serializes flushes so a timer and a turn end cannot send the same chunk twice. */
  flushChain?: Promise<void>
  /** Last buffer that was delivered completely; avoids a redundant final edit. */
  lastFlushed?: string
  /** Delivery of a mirrored prompt; the answer waits for it before sending. */
  gate?: Promise<void>
  /** When a lost chunk was last reported in this topic; keeps the notice rare. */
  lastLossNotice?: number
  flushTimer?: NodeJS.Timeout
  /** Whether the session has been attached to its workspace. */
  attached?: boolean
  /** Bot that sent this turn's message; edits must come from the same bot. */
  bot?: BotHandle
  /** Prompt that started this turn, kept for the bridge journal. */
  lastPrompt?: string
  /** When that prompt was sent; a refusal only re-journals a recent one. */
  lastPromptAt?: number
  /** Prompt already re-journaled after a refusal, so a repeat error is quiet. */
  lastPromptJournaled?: string
  /** Journaled turn waiting for its first message to be acknowledged. */
  pendingTurnId?: string
  /** Safe tool/command/skill rows for the current turn; summarized at turn end. */
  process: ProcessItem[]
  /** True between turn/start and turn/end; stray events outside a turn are ignored. */
  processActive?: boolean
  /** Editable live card for this turn; absent in `summary`/`off` mode. */
  processCard?: ProcessCardState
}

/** One editable process message, shared by Telegram turns and Web mirrors. */
interface ProcessCardState {
  chatId: number
  threadId: number
  sessionId: string
  messageId?: number
  rich: boolean
  timer?: NodeJS.Timeout
  chain: Promise<void>
  lastTouched: number
}

/** One media message waiting for a caption or a following text prompt. */
interface StagedMedia extends MediaDescriptor {
  chatId: number
  threadId: number
  userId: number
  messageId: number
  createdAt: number
}

interface PendingGroupItem {
  message: TgMessage
  media: MediaDescriptor
}

interface PendingMediaGroup {
  key: string
  chatId: number
  threadId: number
  userId: number
  groupId: string
  items: PendingGroupItem[]
  timer?: NodeJS.Timeout
}

/** The narrow surface of DSH's attachment service used for Telegram media. */
interface AttachmentStoreLike {
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<unknown>
  saveFile(input: { data: Uint8Array; name?: string }): Promise<unknown>
}

const STARTGROUP_PREFIX = 'workspace_'

function truncate(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`
}

export function apply(ctx: Context, config: ConnectorConfig): void {
  // The three editable fields are volatile: the Plugins page writes them and
  // this row reads them through get(). Everything else stays ordinary config.
  const botToken = (): string => config.botToken.get()
  const allowedUserIds = (): readonly number[] => config.allowedUserIds.get()
  const adminUserId = (): number | undefined => config.adminUserId.get()

  if (botToken().trim().length === 0) {
    ctx.logger.warn('dsh-telegram-connector: botToken is empty; configure it on the Plugins page')
  }

  const agentPresetService = (): AgentPresetService | undefined => {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    return typeof get === 'function' ? (get.call(ctx, 'agentPresets') as AgentPresetService | undefined) : undefined
  }

  const requestTimeoutMs = Math.max(5, config.requestTimeoutSeconds ?? 60) * 1000
  const pollTimeoutMs = Math.max(5, config.pollTimeoutSeconds ?? 25) * 1000 + 30_000
  const downloadTimeoutMs = Math.max(10, config.downloadTimeoutSeconds ?? 120) * 1000
  const client = new TelegramClient(botToken(), { requestTimeoutMs, pollTimeoutMs, downloadTimeoutMs })
  const agents = ctx.agents

  // Publisher bots are send-only; the main bot stays the only poller. Tokens come
  // from the environment so they never land in the profile patch.
  const publisherTokens = (process.env.DSH_TELEGRAM_PUBLISHER_TOKENS ?? '')
    .split(/[,\s]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && token !== botToken())
  const botHandles: BotHandle[] = [
    { label: 'main', client, main: true },
    ...publisherTokens.map((token, index) => ({
      label: `publisher ${index + 1}`,
      client: new TelegramClient(token, { requestTimeoutMs, downloadTimeoutMs }),
      main: false,
    })),
  ]
  const botPool = new BotPool(botHandles)
  const supervisorUrl = process.env.DSH_SUPERVISOR_URL ?? ''
  const supervisorToken = process.env.DSH_SUPERVISOR_TOKEN ?? ''
  // Both come from the entrypoint; without them this runtime cannot
  // restart itself, and the commands say so instead of failing obscurely.
  const supervisor = supervisorUrl.length > 0 && supervisorToken.length > 0
    ? new SupervisorClient(supervisorUrl, supervisorToken)
    : undefined
  const logger = ctx.logger
  const editIntervalMs = config.editIntervalMs ?? 1200
  const pollTimeoutSeconds = config.pollTimeoutSeconds ?? 25
  const reconcileIntervalMs = (config.reconcileIntervalSeconds ?? 60) * 1000
  const dshHome = process.env.DSH_HOME ?? process.env.HOME ?? process.cwd()
  // DSH_WORKSPACE is the directory the runtime itself works in (set by the unit);
  // falling back to $DSH_HOME/workspace puts user files in the state volume
  const workspaceRoot = config.workspaceRoot !== undefined && config.workspaceRoot.length > 0
    ? config.workspaceRoot
    : (process.env.DSH_WORKSPACE ?? join(dshHome, 'workspace'))
  const file = bindingsPath(dshHome)

  const runtimes = new Map<string, TopicRuntime>()
  /** Topic names seen at creation/edit, keyed `${chatId}:${threadId}`. */
  const topicTitles = new Map<string, string>()
  /** Prompts injected from Telegram, so their user/message event is not mirrored back. */
  const injected = new Map<string, number>()
  let bindings: Bindings = { version: 2, workspaces: {}, sessions: {} }
  /** Owner reading records mirrored from the optional sessionStatus stream. */
  const readStates = new Map<string, SessionReadState>()
  const readStateOf = (sessionId: string): SessionReadState | undefined => readStates.get(sessionId)
  const sessionIsUnread = (state: SessionReadState | undefined): boolean =>
    state !== undefined && (state.manualUnread || state.completedTurn > state.readTurn)
  let offset = 0
  let stopped = false
  /** True after start() finished its one-time setup. */
  let started = false
  /** True while pollLoop owns getUpdates; a token saved later starts it once. */
  let polling = false
  let lastErrorAt = 0
  let reconcileTimer: NodeJS.Timeout | undefined
  let reconciling = false
  let botUsername: string | undefined
  const reminded = new Set<string>()
  let staleUpdateBatch = false
  const staleUpdateNotified = new Set<number>()
  let drainState: { mode: 'compatible' | 'available'; startedAt: number; blockers: string[] } | undefined
  /** chatId → start time of a running /sync; also refuses a concurrent sync. */
  const syncingChats = new Map<number, number>()
  const blockedNotified = new Map<number, number>()
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const updaterToken = process.env.DSH_UPDATER_TOKEN ?? ''
  const updaterUrl = (process.env.DSH_UPDATER_URL ?? 'http://updater:8787').replace(/\/+$/, '')

  if (allowedUserIds().length === 0) {
    logger.warn('dsh-telegram-connector: allowedUserIds is empty; every message will be refused')
  }

  /** Last error an agent reported, shown by `/system status`. */
  let lastAgentError: string | undefined

  const isAllowed = (userId: number | undefined): boolean =>
    userId !== undefined && allowedUserIds().includes(userId)

  /**
   * Who may run profile-global commands (update, restart, rollback, plugins).
   *
   * Access and administration are different questions: every allowed user can
   * talk to the agent and use every session, but one account — the declared
   * admin — owns the commands that change the deployment for everyone.
   */
  const isAdmin = (userId: number | undefined): boolean => {
    if (userId === undefined) return false
    if (adminUserId() !== undefined) return userId === adminUserId()
    // No admin configured (an upgraded deployment, or one set up by hand): the
    // owner of the control chat is the admin, so an upgrade cannot lock anyone
    // out. In a private chat the chat id *is* the user id.
    if (bindings.controlChatId !== undefined) return bindings.controlChatId === userId
    // Nobody has used the bot chat yet, so the owner is not known — and refusing
    // everything would brick the first-run group link. An allowed user may
    // administer until the chat is claimed; the installer sets an admin anyway.
    return isAllowed(userId)
  }

  /** True when the sender may run a mutating command; replies when not. */
  const requireAdmin = (message: TgMessage): boolean => {
    const sender = message.from?.id
    if (isAdmin(sender)) return true
    const who = adminUserId() === undefined
      ? 'the owner of this chat (`DSH_ADMIN_USER_ID` is not set)'
      : `admin ${String(adminUserId())}`
    void reply(message, `only ${who} can do that — it changes the deployment for everyone.`)
    return false
  }

  /** Diagnostics go to stderr: the harness logger is not visible in the service log. */
  const stderr = (line: string): void => {
    process.stderr.write(`[dsh-telegram-connector] ${line}\n`)
  }

  // Global runtime skills; the per-agent prompt section is installed in
  // ensureAgent's setup callback.
  if (!registerTelegramSkills(ctx)) {
    stderr('telegram skills: not registered (skills service unavailable or skill file missing)')
  }

  // Serialize bindings writes: saves are snapshots taken when the write runs,
  // so overlapping renames must not let an older snapshot win.
  let persistChain: Promise<void> = Promise.resolve()
  const persist = (): Promise<void> => {
    persistChain = persistChain.then(async () => {
      try {
        await saveBindings(file, bindings)
      } catch (error) {
        logger.warn(`dsh-telegram-connector: cannot persist bindings: ${String(error)}`)
      }
    })
    return persistChain
  }

  const topicKey = (chatId: number, threadId: number): string => `${chatId}:${threadId}`

  /** The last topic name we wrote or observed, including any workspace prefix. */
  const topicTitleOf = (chatId: number, threadId: number): string | undefined =>
    topicTitles.get(topicKey(chatId, threadId)) ?? bindings.topicTitles?.[topicKey(chatId, threadId)]

  /** Remember a topic name; persisted because a bot cannot list topics later. */
  const rememberTopicTitle = async (chatId: number, threadId: number, title: string): Promise<void> => {
    const key = topicKey(chatId, threadId)
    if (bindings.topicTitles?.[key] === title && topicTitles.get(key) === title) return
    topicTitles.set(key, title)
    bindings.topicTitles = { ...(bindings.topicTitles ?? {}), [key]: title }
    await persist()
  }

  const forgetTopicTitle = (chatId: number, threadId: number): void => {
    const key = topicKey(chatId, threadId)
    topicTitles.delete(key)
    if (bindings.topicTitles !== undefined) delete bindings.topicTitles[key]
  }

  // --- reactions -----------------------------------------------------------

  /** Durable `/reactions` overrides win over the plugin row. */
  const reactionSettings = (): ReactionSettings => resolveReactions(bindings.reactions, {
    enabled: config.reactionsEnabled,
    read: config.readReaction,
    streaming: config.streamingReaction,
    staged: config.stagedReaction,
  })

  const reactionWarned = new Set<string>()
  const react = async (
    bot: BotHandle,
    chatId: number,
    messageId: number,
    emoji: string,
  ): Promise<void> => {
    try {
      await bot.client.setMessageReaction(chatId, messageId, emoji.length === 0 ? [] : [emoji])
    } catch (error) {
      // Cosmetic: a group where the bot cannot react must not break delivery.
      const key = `${chatId}:${bot.label}`
      if (reactionWarned.has(key)) return
      reactionWarned.add(key)
      logger.warn(`dsh-telegram-connector: cannot set reactions in chat ${chatId} (${bot.label}): ${String(error)}`)
    }
  }

  /** Telegram redelivers unconfirmed updates; react to a prompt at most once. */
  const reactedMessages = new Set<string>()
  const markPromptRead = async (message: TgMessage): Promise<void> => {
    const settings = reactionSettings()
    if (!settings.enabled || settings.read.length === 0) return
    const key = `${message.chat.id}:${message.message_id}`
    if (reactedMessages.has(key)) return
    reactedMessages.add(key)
    if (reactedMessages.size > 2000) reactedMessages.clear()
    await react(botPool.main, message.chat.id, message.message_id, settings.read)
  }

  /** The message will be edited as the turn streams; mark it until it settles. */
  const markStreamingReaction = (runtime: TopicRuntime, bot: BotHandle, messageId: number): void => {
    const settings = reactionSettings()
    if (!settings.enabled || settings.streaming.length === 0) return
    if (runtime.reactionParts.has(messageId)) return
    // Keep the in-flight set call: a very short turn can finish before it lands,
    // and the clear must run after it or the reaction would be left behind.
    runtime.reactionParts.set(messageId, {
      bot,
      pending: react(bot, runtime.chatId, messageId, settings.streaming),
    })
  }

  const clearStreamReactions = async (runtime: TopicRuntime): Promise<void> => {
    if (runtime.reactionParts.size === 0) return
    const entries = [...runtime.reactionParts.entries()]
    runtime.reactionParts.clear()
    await Promise.all(entries.map(async ([messageId, entry]) => {
      await entry.pending
      await react(entry.bot, runtime.chatId, messageId, '')
    }))
  }

  // --- staged media --------------------------------------------------------

  /** Media that arrived without a caption, keyed by chat:topic:user. */
  const stagedMedia = new Map<string, StagedMedia[]>()
  /** Albums are several updates; collect them before deciding stage vs prompt. */
  const pendingGroups = new Map<string, PendingMediaGroup>()
  const STAGED_TTL_MS = 15 * 60 * 1000
  const PROCESS_CARD_TTL_MS = 30 * 60 * 1000
  const MEDIA_GROUP_WINDOW_MS = 1000
  let stagedSweep: NodeJS.Timeout | undefined

  const toStaged = (message: TgMessage, media: MediaDescriptor): StagedMedia => ({
    ...media,
    chatId: message.chat.id,
    threadId: message.message_thread_id ?? 0,
    userId: message.from?.id ?? 0,
    messageId: message.message_id,
    createdAt: Date.now(),
  })

  const markStaged = (items: readonly StagedMedia[]): void => {
    const settings = reactionSettings()
    if (!settings.enabled || settings.staged.length === 0) return
    for (const item of items) void react(botPool.main, item.chatId, item.messageId, settings.staged)
  }

  const unmarkStaged = (items: readonly StagedMedia[]): void => {
    for (const item of items) void react(botPool.main, item.chatId, item.messageId, '')
  }

  const addStaged = (items: readonly StagedMedia[]): void => {
    if (items.length === 0) return
    const first = items[0]
    if (first === undefined) return
    const key = stagedKey(first.chatId, first.threadId, first.userId)
    const list = stagedMedia.get(key) ?? []
    list.push(...items)
    stagedMedia.set(key, list)
    markStaged(items)
  }

  const takeStaged = (key: string): StagedMedia[] => {
    const items = stagedMedia.get(key) ?? []
    stagedMedia.delete(key)
    unmarkStaged(items)
    return items
  }

  const clearPendingGroupsForTopic = (chatId: number, threadId: number): void => {
    for (const [key, group] of pendingGroups) {
      if (group.chatId !== chatId || group.threadId !== threadId) continue
      if (group.timer !== undefined) clearTimeout(group.timer)
      pendingGroups.delete(key)
    }
  }

  const clearPendingGroupsForChat = (chatId: number): void => {
    for (const [key, group] of pendingGroups) {
      if (group.chatId !== chatId) continue
      if (group.timer !== undefined) clearTimeout(group.timer)
      pendingGroups.delete(key)
    }
  }

  const clearStagedForTopic = (chatId: number, threadId: number): void => {
    clearPendingGroupsForTopic(chatId, threadId)
    for (const [key, items] of stagedMedia) {
      const first = items[0]
      if (first === undefined || first.chatId !== chatId || first.threadId !== threadId) continue
      stagedMedia.delete(key)
      unmarkStaged(items)
    }
  }

  const clearStagedForChat = (chatId: number): void => {
    clearPendingGroupsForChat(chatId)
    for (const [key, items] of stagedMedia) {
      const first = items[0]
      if (first === undefined || first.chatId !== chatId) continue
      stagedMedia.delete(key)
      unmarkStaged(items)
    }
  }

  const sweepStaged = (): void => {
    const now = Date.now()
    for (const [key, items] of stagedMedia) {
      const expired = items.filter((item) => now - item.createdAt >= STAGED_TTL_MS)
      if (expired.length === 0) continue
      unmarkStaged(expired)
      const fresh = items.filter((item) => now - item.createdAt < STAGED_TTL_MS)
      if (fresh.length === 0) stagedMedia.delete(key)
      else stagedMedia.set(key, fresh)
    }
  }

  const startStagedSweep = (): void => {
    if (stagedSweep !== undefined) return
    stagedSweep = setInterval(sweepStaged, 60_000)
  }

  const stopStagedSweep = (): void => {
    if (stagedSweep !== undefined) clearInterval(stagedSweep)
    stagedSweep = undefined
  }

  let processCardSweep: NodeJS.Timeout | undefined
  /** Assigned once mirror state is declared, so one sweep covers both surfaces. */

  const sweepProcessCards = (): void => {
    const now = Date.now()
    for (const runtime of runtimes.values()) {
      if (runtime.processActive !== true) continue
      const card = runtime.processCard
      if (card === undefined) continue
      if (now - card.lastTouched < PROCESS_CARD_TTL_MS) continue
      runtime.processActive = false
      runtime.process = runtime.process.map((item) => item.status === 'running'
        ? { ...item, status: 'error' as const, detail: 'timed out' }
        : item)
      const items = runtime.process
      runtime.process = []
      runtime.processCard = undefined
      if (card !== undefined) {
        if (items.length > 0) void finalizeProcessCard(card, items, 'Process interrupted')
        else forgetProcessCard(card.sessionId)
      }
    }
  }

  const startProcessCardSweep = (): void => {
    if (processCardSweep !== undefined) return
    processCardSweep = setInterval(sweepProcessCards, 60_000)
  }

  const stopProcessCardSweep = (): void => {
    if (processCardSweep !== undefined) clearInterval(processCardSweep)
    processCardSweep = undefined
  }

  // --- outbox, queue status and saturation stats ---------------------------

  const outboxDir = join(dshHome, 'telegram-connector', 'outbox')
  const statsFile = join(dshHome, 'telegram-connector', 'rate-stats.json')

  interface RateStatsDay { saturated: number; lost: number; maxQueue: number }
  interface RateStats { days: Record<string, RateStatsDay>; lastReportAt?: number }
  let rateStats: RateStats = { days: {} }
  const dayKey = (): string => new Date().toISOString().slice(0, 10)

  const loadRateStats = async (): Promise<void> => {
    try {
      const parsed = JSON.parse(await readFile(statsFile, 'utf8')) as RateStats
      if (parsed !== null && typeof parsed === 'object' && parsed.days !== null && typeof parsed.days === 'object') {
        rateStats = { days: parsed.days, lastReportAt: parsed.lastReportAt }
      }
    } catch {
      // first boot, or a hand-edited file
    }
  }

  let statsChain: Promise<void> = Promise.resolve()
  const saveRateStats = (): Promise<void> => {
    statsChain = statsChain.then(async () => {
      try {
        await mkdir(join(dshHome, 'telegram-connector'), { recursive: true })
        const temporary = `${statsFile}.${randomUUID().slice(0, 8)}.tmp`
        const handle = await open(temporary, 'w', 0o600)
        try {
          await handle.writeFile(JSON.stringify(rateStats, null, 2))
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(temporary, statsFile)
      } catch (error) {
        logger.warn(`dsh-telegram-connector: cannot persist rate stats: ${String(error)}`)
      }
    })
    return statsChain
  }

  const pruneStats = (): void => {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    for (const day of Object.keys(rateStats.days)) {
      if (day < cutoff) delete rateStats.days[day]
    }
  }

  const lastLostNotice = new Map<number, number>()
  const suppressedLost = new Map<number, number>()

  const noteLost = async (item: OutboxItem, reason: string): Promise<void> => {
    stderr(`outbox lost a message for chat ${item.chatId}: ${reason}`)
    const day = rateStats.days[dayKey()] ?? { saturated: 0, lost: 0, maxQueue: 0 }
    day.lost += 1
    rateStats.days[dayKey()] = day
    await saveRateStats()

    if (bindings.controlChatId === undefined) return
    // One notice per group per minute; anything else is counted for the next one.
    const now = Date.now()
    const previous = lastLostNotice.get(item.chatId) ?? 0
    if (now - previous < 60_000) {
      suppressedLost.set(item.chatId, (suppressedLost.get(item.chatId) ?? 0) + 1)
      return
    }
    lastLostNotice.set(item.chatId, now)
    const suppressed = suppressedLost.get(item.chatId) ?? 0
    suppressedLost.set(item.chatId, 0)

    const session = item.threadId === 0 ? undefined : sessionFor(bindings, item.chatId, item.threadId)
    const workspace = (session === undefined ? undefined : bindings.workspaces[session.workspaceId])
      ?? Object.values(bindings.workspaces).find((candidate) => candidate.chatId === item.chatId)
    const where = workspace === undefined
      ? `chat \`${item.chatId}\``
      : `**${workspace.title}**${session?.title === undefined ? '' : ` · topic “${session.title}”`}`
    const unconfirmed = reason.includes('outcome unknown') || reason.includes('process stopped')
    const kind = unconfirmed
      ? 'could not be confirmed'
      : reason.includes('queue full')
        ? 'was dropped because the queue was full'
        : reason.includes('no bot')
          ? 'had no available bot in that group'
          : 'was not delivered'
    const clean = item.text.replace(/\s+/g, ' ').trim()
    const snippet = clean.slice(0, 160)
    const lines = [
      `**a message ${kind}** in ${where}`,
      snippet.length > 0 ? `> ${snippet}${clean.length > 160 ? '…' : ''}` : '',
      suppressed > 0 ? `_and ${suppressed} earlier item(s) in this group since the last notice_` : '',
      unconfirmed
        ? 'Telegram did not acknowledge it before dsh stopped (usually a restart or update). It may or may not have arrived — check the chat before resending; the full text is in the session transcript.'
        : '_the full text is in the session transcript — resend it there if it matters._',
    ]
    await sendTo(bindings.controlChatId, 0, lines.filter((line) => line.length > 0).join('\n'), 'control')
  }

  const reportRateLimit = async (): Promise<void> => {
    if (bindings.controlChatId === undefined) return
    const days = Object.values(rateStats.days)
    const saturated = days.reduce((sum, day) => sum + day.saturated, 0)
    const lost = days.reduce((sum, day) => sum + day.lost, 0)
    const maxQueue = days.reduce((max, day) => Math.max(max, day.maxQueue), 0)
    const publishers = botPool.bots.filter((bot) => !bot.main).length
    const lines = [
      '**rate limit report** · last 7 days',
      `saturated ${saturated} time(s) · max queue ${maxQueue} · lost ${lost}`,
      `bots: main + ${publishers} publisher(s)`,
      'consider adding a publisher bot to raise the group ceiling (20 messages/min per bot).',
    ]
    await sendTo(bindings.controlChatId, 0, lines.join('\n'), 'control')
  }

  let lastSaturationAt = 0
  const noteSaturated = async (waitMs: number, depth: number): Promise<void> => {
    if (Date.now() - lastSaturationAt < 60_000) return
    lastSaturationAt = Date.now()
    const day = rateStats.days[dayKey()] ?? { saturated: 0, lost: 0, maxQueue: 0 }
    day.saturated += 1
    day.maxQueue = Math.max(day.maxQueue, depth)
    rateStats.days[dayKey()] = day
    pruneStats()
    await saveRateStats()
    const last = rateStats.lastReportAt ?? 0
    if (Date.now() - last < 6 * 60 * 60 * 1000) return
    rateStats.lastReportAt = Date.now()
    await saveRateStats()
    logger.warn(`dsh-telegram-connector: rate limit saturated for ~${Math.round(waitMs / 1000)}s with ${depth} queued`)
    await reportRateLimit()
  }

  const queueStatusMessages = new Map<number, number>()
  const queueStatusDepth = new Map<number, number>()
  const queueStatusTimers = new Map<number, NodeJS.Timeout>()

  const updateQueueStatus = async (chatId: number, depth: number): Promise<void> => {
    const entries = workspacesOfChat(bindings, chatId)
    if (entries.length === 0) return
    const threadId = entries.length > 1 ? 0 : (entries[0]![1].systemThreadId ?? 0)
    const existing = queueStatusMessages.get(chatId)
    if (depth === 0) {
      if (existing === undefined) return
      queueStatusMessages.delete(chatId)
      await botPool.waitEdit(botPool.main, chatId).catch(() => undefined)
      await client.editMessageText(chatId, existing, 'queue clear — every reply was delivered.').catch(() => undefined)
      return
    }
    const text = `⏳ Telegram rate limit — ${depth} message(s) queued; delivery is automatic.`
    if (existing === undefined) {
      await botPool.takeMain(chatId)
      try {
        const sent = await client.sendMessage(chatId, text, { threadId })
        queueStatusMessages.set(chatId, sent.message_id)
      } catch (error) {
        logger.warn(`dsh-telegram-connector: cannot post queue status: ${String(error)}`)
      }
      return
    }
    await botPool.waitEdit(botPool.main, chatId)
    await client.editMessageText(chatId, existing, text).catch(() => undefined)
  }

  const queueDepthChanged = (chatId: number, depth: number): void => {
    if (chatId > 0) return
    queueStatusDepth.set(chatId, depth)
    if (queueStatusTimers.has(chatId)) return
    const delay = depth === 0 ? 0 : 2000
    queueStatusTimers.set(chatId, setTimeout(() => {
      queueStatusTimers.delete(chatId)
      const latest = queueStatusDepth.get(chatId) ?? 0
      void updateQueueStatus(chatId, latest).catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: queue status failed: ${String(error)}`)
      })
    }, delay))
  }

  const bridge = new SessionBridge(join(dshHome, 'telegram-connector', 'bridge'))

  const outbox = new Outbox({
    dir: outboxDir,
    pool: botPool,
    onDepth: queueDepthChanged,
    onSaturation: (_chatId, waitMs, depth) => {
      void noteSaturated(waitMs, depth).catch((error: unknown) => stderr(`stats: ${String(error)}`))
    },
    onLost: (item, reason) => {
      void noteLost(item, reason).catch((error: unknown) => stderr(`lost note: ${String(error)}`))
    },
    logger: (line) => stderr(line),
  })

  /**
   * Persist the update offset before an action that kills this process.
   * Telegram redelivers unconfirmed updates, so a restart command that is not
   * recorded first runs a second time after the restart.
   */
  const flushOffset = async (): Promise<void> => {
    if (bindings.lastUpdateId === offset) return
    bindings.lastUpdateId = offset
    await persist()
  }

  // --- sending -------------------------------------------------------------

  const sendChunkVia = async (
    bot: BotHandle,
    chatId: number,
    threadId: number,
    markdown: string,
  ): Promise<TgMessage> => {
    const html = toTelegramHtml(markdown)
    try {
      return await bot.client.sendMessage(chatId, html, { threadId, parseMode: 'HTML' })
    } catch (error) {
      if (error instanceof TelegramApiError && error.errorCode === 400) {
        // Never resend Markdown source: a table would arrive as raw pipes.
        return bot.client.sendMessage(chatId, toPlainText(markdown), { threadId })
      }
      throw error
    }
  }

  /**
   * Like `sendTo`, but resolves when Telegram acknowledged the message (or the
   * wait gave up). A mirrored prompt uses it so the answer, which is streamed
   * through the sink, cannot overtake the prompt when the two race for a bot.
   */
  const sendToConfirmed = async (chatId: number, threadId: number, markdown: string): Promise<void> => {
    for (const chunk of splitForHtml(markdown)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 15_000)
        const settle = (): void => {
          clearTimeout(timer)
          resolve()
        }
        void outbox.enqueue({
          id: randomUUID(),
          chatId,
          threadId,
          text: chunk,
          priority: 'normal',
          createdAt: Date.now(),
          onSent: settle,
        }).catch((error: unknown) => {
          logger.warn(`dsh-telegram-connector: cannot queue message: ${String(error)}`)
          settle()
        })
      })
    }
  }

  /** Everything that can wait goes through the outbox and its bot pool. */
  const sendTo = async (
    chatId: number,
    threadId: number,
    markdown: string,
    priority: ItemPriority = 'normal',
  ): Promise<void> => {
    // Split against the HTML the outbox will send: a chunk that fits in markdown
    // can exceed 4096 once escaped, and Telegram then refuses it.
    for (const chunk of splitForHtml(markdown)) {
      await outbox.enqueue({
        id: randomUUID(),
        chatId,
        threadId,
        text: chunk,
        priority,
        createdAt: Date.now(),
      }).catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: cannot queue message: ${String(error)}`)
      })
    }
  }

  /** Send immediately from the main bot; used just before a restart, where the
   * reply must not sit in a queue that outlives this process. */
  const replyNow = async (message: TgMessage, markdown: string): Promise<void> => {
    for (const chunk of splitForHtml(markdown)) {
      await botPool.takeMain(message.chat.id)
      await sendChunkVia(botPool.main, message.chat.id, message.message_thread_id ?? 0, chunk)
        .catch((error: unknown) => logger.warn(`dsh-telegram-connector: immediate send failed: ${String(error)}`))
    }
  }

  const deleteMessage = (chatId: number, messageId: number): Promise<boolean> =>
    client.call<boolean>('deleteMessage', { chat_id: chatId, message_id: messageId })

  const reply = (message: TgMessage, markdown: string): Promise<void> =>
    sendTo(message.chat.id, message.message_thread_id ?? 0, markdown)

  const replyInControl = async (markdown: string): Promise<void> => {
    if (bindings.controlChatId === undefined) return
    await sendTo(bindings.controlChatId, 0, markdown)
  }

  // --- supervised restarts -------------------------------------------------

  const supervisorStatus = async (): Promise<SupervisorStatus | undefined> => {
    if (supervisor === undefined) return undefined
    try {
      return await supervisor.status()
    } catch (error) {
      stderr(`supervisor status failed: ${String(error)}`)
      return undefined
    }
  }

  const supervisorLine = async (): Promise<string> => {
    if (supervisor === undefined) return 'supervisor: none — restarts need the host'
    const status = await supervisorStatus()
    if (status === undefined) return 'supervisor: unreachable'
    if (status.trial === null) return `supervisor: runtime ${status.child} · no trial`
    const deadline = status.trial.deadline === null
      ? 'not armed yet'
      : `rollback ${deadlineText(status.trial.deadline)}`
    return `supervisor: trial open, ${deadline}`
  }

  const restartRuntime = async (message: TgMessage, argument: string): Promise<void> => {
    if (supervisor === undefined) {
      return reply(
        message,
        'this runtime is not running under the supervisor, so it cannot restart itself — restart it from the host.',
      )
    }
    // Trial is the default: a restart that cannot be undone by the bot itself is
    // exactly the situation this surface exists to avoid.
    const mode = argument.trim().toLowerCase()
    const trial = mode !== 'now' && mode !== 'plain'
    try {
      await flushOffset()
      await replyNow(
        message,
        trial
          ? 'restarting into a **trial** — once the bot is back you get a rollback window.'
          : 'restarting now — the bot will be away for a few seconds, and this state becomes the rollback point.',
      )
      await supervisor.restart(trial)
    } catch (error) {
      return reply(message, `error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const updaterFetch = async (path: string, body?: unknown): Promise<Response> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      return await fetch(`${updaterUrl}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${updaterToken}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  /** Turn the updater's JSON error into one sentence a person can act on. */
  const updaterFailure = async (response: Response): Promise<string> => {
    const raw = await response.text().catch(() => '')
    let detail = raw.trim()
    try {
      const parsed = JSON.parse(raw) as { error?: unknown }
      if (typeof parsed.error === 'string') detail = parsed.error
    } catch {
      // not JSON: keep the body, but never dump a page into the chat
    }
    if (detail.length > 300) detail = `${detail.slice(0, 299)}…`
    const known: Record<number, string> = {
      401: 'the updater rejected the token — check `DSH_UPDATER_TOKEN` in the deployment .env',
      404: 'the updater has no devtools endpoint — update the setup to 0.18.0 first',
      409: 'another update, component or toolchain job is already running — wait for it or cancel it',
      422: detail,
      503: 'the updater is disabled or cannot read release tags — check `systemctl status dsh-updater.service`',
    }
    return known[response.status] ?? (detail.length > 0 ? detail : `the updater answered HTTP ${String(response.status)}`)
  }

  const describeBlockingAgent = (agent: Agent): string => {
    const sessionId = agent.session.header.id
    const found = bindingForSession(String(sessionId))
    if (found === undefined) return String(sessionId)
    const workspace = bindings.workspaces[found.bound.workspaceId]
    const topic = found.bound.title ?? `topic ${String(found.threadId)}`
    return workspace === undefined ? topic : `${workspace.title} / ${topic}`
  }

  const updateKeyboard = (
    id: string,
    phase: 'pending' | 'cross' | 'draining' | 'accepted',
    crosses = false,
  ) => {
    if (phase === 'pending') {
      return {
        inline_keyboard: [[
          { text: crosses ? 'Review crossing' : 'Update now', callback_data: `upd:start:${id}` },
          { text: 'Cancel', callback_data: `upd:cancel:${id}` },
        ]],
      }
    }
    if (phase === 'cross') {
      return {
        inline_keyboard: [[
          { text: 'Cross anyway', callback_data: `upd:cross:${id}` },
          { text: 'Cancel', callback_data: `upd:cancel:${id}` },
        ]],
      }
    }
    if (phase === 'draining') {
      return { inline_keyboard: [[{ text: 'Cancel update', callback_data: `upd:cancel:${id}` }]] }
    }
    return { inline_keyboard: [] }
  }

  const updateStatusText = (update: NonNullable<typeof bindings.update>): string => {
    const blockers = drainState?.blockers ?? []
    const lines = [`**setup update** \`${update.from} → ${update.target}\``]
    const dshLine = update.dshFrom === undefined
      ? ''
      : `dsh: \`${update.dshFrom} → ${update.dshTo ?? '?'}\``
    const notes = update.commits === undefined || update.commits.length === 0
      ? []
      : ['', 'changes:', ...update.commits.slice(0, 6).map((line) => `· ${line}`), ...(update.commits.length > 6 ? [`· … and ${String(update.commits.length - 6)} more`] : [])]
    const rollback = 'rollback: automatic if the health gate fails; `data/home` is restored, `data/workspace` is not.'
    if (update.phase === 'cross') {
      lines.push(
        '**incompatible jump** — this crosses a DSH line or a product major; the connector API may change.',
        ...(dshLine.length > 0 ? [dshLine] : []),
        ...notes,
        '',
        rollback,
        '',
        'Nothing has started. **Cross anyway** confirms it; **Cancel** leaves the deployment untouched.',
      )
      return lines.join('\n')
    }
    if (update.phase === 'pending') {
      const running = agents.list().filter((agent) => agent.status === 'running').length
      lines.push(
        ...(dshLine.length > 0 ? [dshLine] : []),
        ...notes,
        '',
        running === 0
          ? `ready — no sessions are running. ${update.crosses === true ? '**Review crossing**' : '**Update now**'} hands over to the updater; dsh restarts when it applies.`
          : `ready — ${String(running)} session(s) are running. ${update.crosses === true ? '**Review crossing**' : '**Update now**'} drains them first; dsh restarts when it applies.`,
        '',
        rollback,
        update.crosses === true
          ? 'this target crosses a DSH line or a product major — you will confirm it separately.'
          : 'Nothing happens until you press **Update now**.',
      )
      return lines.join('\n')
    }
    if (update.phase === 'accepted') {
      lines.push('updater accepted — the runtime restarts now; the updater reports the result.', 'The cancel button is gone; `/system cancel` still stops the updater job.')
      return lines.join('\n')
    }
    lines.push(
      blockers.length === 0
        ? 'draining: waiting for the last turns to finish'
        : `draining: ${String(blockers.length)} session(s) still working`,
    )
    for (const blocker of blockers.slice(0, 8)) lines.push(`· ${blocker}`)
    if (blockers.length > 8) lines.push(`· … and ${String(blockers.length - 8)} more`)
    lines.push('_Cancel is available until the updater takes over._')
    return lines.join('\n')
  }

  const editUpdateStatus = async (keyboard: boolean): Promise<void> => {
    const update = bindings.update
    if (update === undefined || update.messageId === undefined) return
    await botPool.waitEdit(botPool.main, update.chatId)
    await client.editMessageText(update.chatId, update.messageId, toTelegramHtml(updateStatusText(update)), {
      parseMode: 'HTML',
      replyMarkup: keyboard ? updateKeyboard(update.id, update.phase, update.crosses === true) : { inline_keyboard: [] },
    })
  }

  const clearUpdate = async (): Promise<void> => {
    delete bindings.update
    drainState = undefined
    blockedNotified.clear()
    await persist()
  }

  /** Fallback report/card close if the updater could not reach Telegram itself. */
  const reportStoredUpdate = async (pending: NonNullable<typeof bindings.update>): Promise<void> => {
    const file = resolve(dshHome, '..', 'update', 'result.json')
    for (let attempt = 0; attempt < 18; attempt += 1) {
      await pause(attempt === 0 ? 5000 : 3000)
      let result: {
        state?: string; from?: string; target?: string; logTail?: string
        reporting?: boolean; reported?: boolean
      }
      try {
        result = JSON.parse(await readFile(file, 'utf8'))
      } catch {
        return // no persisted result; the updater reported directly
      }
      if (result.from !== pending.from || result.target !== pending.target) continue
      if (result.state !== 'done' && result.state !== 'rolled-back' && result.state !== 'failed') continue
      if (result.reporting === true && attempt < 17) continue

      const from = result.from ?? 'previous'
      const target = result.target ?? 'new setup'
      const dsh = target.includes('-') ? target.slice(1, target.lastIndexOf('-')) : 'unknown'
      const clean = (result.logTail ?? '').split('\n').slice(-20).join('\n')
      const report = result.state === 'done'
        ? `setup update finished: ${from} → ${target} (DSH ${dsh}).`
        : result.state === 'rolled-back'
          ? `setup update failed and rolled back to ${from}.\n\n${clean}`
          : `setup update failed (${result.state}).\n\n${clean}`
      const card = result.state === 'done'
        ? `setup update finished: ${from} → ${target}.`
        : result.state === 'rolled-back'
          ? `setup update failed and rolled back to ${from}.`
          : 'setup update failed.'

      if (bindings.controlChatId !== undefined && result.reported !== true) {
        await sendTo(bindings.controlChatId, 0, report, 'control')
      }
      if (pending.messageId !== undefined) {
        await client.editMessageText(pending.chatId, pending.messageId, card, {
          replyMarkup: { inline_keyboard: [] },
        }).catch((error: unknown) => logger.warn(`dsh-telegram-connector: cannot close update card: ${String(error)}`))
      }
      await unlink(file).catch(() => undefined)
      return
    }
  }

  const finishUpdateStatus = async (text: string): Promise<void> => {
    const update = bindings.update
    if (update !== undefined && update.messageId !== undefined) {
      await client.editMessageText(update.chatId, update.messageId, text, { replyMarkup: { inline_keyboard: [] } })
        .catch((error: unknown) => logger.warn(`dsh-telegram-connector: cannot edit update status: ${String(error)}`))
    }
    await clearUpdate()
  }

  const beginDrain = async (
    update: NonNullable<typeof bindings.update>,
    query: TgCallbackQuery,
    toast: string,
  ): Promise<void> => {
    update.phase = 'draining'
    drainState = { mode: update.mode, startedAt: update.startedAt, blockers: [] }
    await persist()
    await editUpdateStatus(true).catch((error: unknown) => {
      logger.warn(`dsh-telegram-connector: cannot edit drain status: ${String(error)}`)
    })
    await client.answerCallbackQuery(query.id, toast).catch(() => undefined)
    void runSetupUpdate(update.mode)
  }

  const startUpdate = async (query: TgCallbackQuery): Promise<void> => {
    if (!isAdmin(query.from?.id)) {
      await client.answerCallbackQuery(query.id, 'only the admin can do that').catch(() => undefined)
      return
    }
    const id = query.data?.split(':')[2]
    const update = bindings.update
    if (update === undefined || id === undefined || update.id !== id || update.phase !== 'pending') {
      await client.answerCallbackQuery(query.id, 'this update already started or expired').catch(() => undefined)
      return
    }
    if (update.crosses === true && update.crossConfirmed !== true) {
      // A cross-line jump gets its own decision screen: the flag selects the
      // intent, the card is where the consequence is accepted.
      update.phase = 'cross'
      await persist()
      await editUpdateStatus(true).catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: cannot edit cross status: ${String(error)}`)
      })
      await client.answerCallbackQuery(query.id, 'confirm the incompatible jump').catch(() => undefined)
      return
    }
    await beginDrain(update, query, 'draining…')
  }

  const crossUpdate = async (query: TgCallbackQuery): Promise<void> => {
    if (!isAdmin(query.from?.id)) {
      await client.answerCallbackQuery(query.id, 'only the admin can do that').catch(() => undefined)
      return
    }
    const id = query.data?.split(':')[2]
    const update = bindings.update
    if (update === undefined || id === undefined || update.id !== id || update.phase !== 'cross') {
      await client.answerCallbackQuery(query.id, 'this confirmation already started or expired').catch(() => undefined)
      return
    }
    update.crossConfirmed = true
    await beginDrain(update, query, 'crossing — draining…')
  }

  const cancelUpdate = async (query: TgCallbackQuery): Promise<void> => {
    // The card's Cancel button changes the deployment for everyone, exactly like
    // `/system cancel`; the allowlist alone is not enough.
    if (!isAdmin(query.from?.id)) {
      await client.answerCallbackQuery(query.id, 'only the admin can do that').catch(() => undefined)
      return
    }
    const id = query.data?.split(':')[2]
    const update = bindings.update
    if (update === undefined || id === undefined || update.id !== id || update.phase === 'accepted') {
      await client.answerCallbackQuery(query.id, 'update already started or finished').catch(() => undefined)
      if (query.message !== undefined) {
        await client.editMessageText(
          query.message.chat.id,
          query.message.message_id,
          'this update is no longer cancellable.',
          { replyMarkup: { inline_keyboard: [] } },
        ).catch(() => undefined)
      }
      return
    }
    const chatId = update.chatId
    const messageId = update.messageId
    await clearUpdate()
    if (messageId !== undefined) {
      await client.editMessageText(chatId, messageId, 'setup update cancelled.', { replyMarkup: { inline_keyboard: [] } })
        .catch((error: unknown) => logger.warn(`dsh-telegram-connector: cannot edit cancelled status: ${String(error)}`))
    }
    await client.answerCallbackQuery(query.id, 'setup update cancelled').catch(() => undefined)
  }

  const waitForDrain = async (): Promise<void> => {
    let signature = ''
    for (;;) {
      if (bindings.update === undefined) return
      const running = agents.list().filter((agent) => agent.status === 'running')
      const blockers = running.map(describeBlockingAgent)
      if (drainState !== undefined) drainState.blockers = blockers
      const next = blockers.join('\n')
      if (next !== signature) {
        signature = next
        await editUpdateStatus(true).catch((error: unknown) => {
          logger.warn(`dsh-telegram-connector: cannot update drain status: ${String(error)}`)
        })
      }
      if (running.length === 0) {
        const update = bindings.update
        if (update !== undefined && update.messageId !== undefined) {
          await botPool.waitEdit(botPool.main, update.chatId)
          await client.editMessageText(
            update.chatId,
            update.messageId,
            toTelegramHtml(`**setup update** \`${update.from} → ${update.target}\`\n\nno active sessions — handing over to the updater; cancel is no longer available.`),
            { parseMode: 'HTML', replyMarkup: { inline_keyboard: [] } },
          ).catch((error: unknown) => {
            logger.warn(`dsh-telegram-connector: cannot update idle drain status: ${String(error)}`)
          })
        }
        return
      }
      await pause(2000)
    }
  }

  const watchUpdate = async (jobId: string): Promise<void> => {
    for (;;) {
      await pause(2000)
      if (bindings.update === undefined) return
      try {
        const response = await updaterFetch('/status')
        if (!response.ok) continue
        const status = await response.json() as { job?: { id?: string; state?: string } | null }
        const job = status.job
        if (job === null || job === undefined || job.id !== jobId) continue
        if (job.state === 'done' || job.state === 'failed' || job.state === 'rolled-back') {
          // The updater is the reporter; this only retires the editable card if
          // the connector survived a pre-stop failure.
          await finishUpdateStatus('setup update ended — see the updater report.')
          return
        }
      } catch {
        // updater temporarily unavailable; keep waiting
      }
    }
  }

  const runSetupUpdate = async (mode: 'compatible' | 'available'): Promise<void> => {
    try {
      await waitForDrain()
      if (bindings.update === undefined) return
      // The updater refuses a target that crosses a DSH line or a product major
      // unless the caller says so: "available" is a mode, not a permission, so
      // the flag has to travel with the request.
      const response = await updaterFetch('/update', { mode, incompatible: mode === 'available' })
      if (response.status !== 202) {
        await finishUpdateStatus(`setup update was not accepted: ${await updaterFailure(response)}`)
        return
      }
      const accepted = await response.json() as { job?: string; from?: string; target?: string }
      if (accepted.from !== undefined) bindings.update.from = accepted.from
      if (accepted.target !== undefined) bindings.update.target = accepted.target
      bindings.update.phase = 'accepted'
      await persist()
      await editUpdateStatus(false).catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: cannot edit accepted status: ${String(error)}`)
      })
      if (accepted.job !== undefined) void watchUpdate(accepted.job)
    } catch (error) {
      await finishUpdateStatus(`setup update failed: ${String(error)}`)
    }
  }

  const updateAll = async (message: TgMessage, mode: 'compatible' | 'available'): Promise<void> => {
    if (updaterToken.length === 0) {
      return reply(
        message,
        [
          '**setup updates are not wired here** — `DSH_UPDATER_TOKEN` is empty.',
          '',
          'on the host:',
          '`./update.sh --check` — latest compatible setup tag',
          '`./update.sh --apply` — apply it (health gate and rollback)',
        ].join('\n'),
      )
    }
    if (bindings.update !== undefined) {
      return reply(message, 'a setup update is already in progress — `/system status` shows what it is waiting for.')
    }
    let health: { canApply?: boolean; tag?: string | null } | undefined
    let resolved: {
      from?: string
      target?: string
      crosses?: boolean
      dshFrom?: string
      dshTo?: string
      commits?: string[]
    } | undefined
    try {
      const response = await updaterFetch('/health')
      if (!response.ok) throw new Error(`updater answered ${String(response.status)}`)
      health = await response.json() as { canApply?: boolean; tag?: string | null }
      if (health.canApply !== true) {
        return reply(message, 'the updater is running but cannot apply yet — check `journalctl -u dsh-updater.service`.')
      }
      const target = await updaterFetch('/target', { mode })
      if (target.status === 404) {
        // Older updater without /target: /update still resolves the target.
        resolved = { from: health.tag ?? 'current', target: 'next compatible' }
      } else if (!target.ok) {
        return reply(message, `no setup update target: ${await updaterFailure(target)}`)
      } else {
        resolved = await target.json() as {
          from?: string
          target?: string
          crosses?: boolean
          dshFrom?: string
          dshTo?: string
          commits?: string[]
        }
      }
    } catch (error) {
      return reply(message, `updater is not reachable: ${String(error)}`)
    }
    if (resolved?.from === undefined || resolved.target === undefined) {
      return reply(message, 'the updater returned no target.')
    }

    const id = randomUUID().slice(0, 8)
    bindings.update = {
      id,
      startedAt: Date.now(),
      mode,
      phase: 'pending',
      from: resolved.from,
      target: resolved.target,
      crosses: resolved.crosses === true,
      dshFrom: resolved.dshFrom,
      dshTo: resolved.dshTo,
      commits: resolved.commits,
      chatId: message.chat.id,
    }
    drainState = undefined
    await persist()
    try {
      await botPool.takeMain(message.chat.id)
      const sent = await client.sendMessage(message.chat.id, toTelegramHtml(updateStatusText(bindings.update)), {
        parseMode: 'HTML',
        replyMarkup: updateKeyboard(id, 'pending', resolved.crosses === true),
      })
      bindings.update.messageId = sent.message_id
      await persist()
    } catch (error) {
      await clearUpdate()
      return reply(message, `cannot post the update status: ${String(error)}`)
    }
    void runSetupUpdate(mode)
  }

  // --- optional components -------------------------------------------------
  interface ComponentInfo {
    name: string
    label: string
    description: string
    enabled: boolean
    port?: number
  }

  const fetchComponents = async (): Promise<ComponentInfo[]> => {
    const response = await updaterFetch('/components')
    if (!response.ok) throw new Error(`updater answered ${String(response.status)}`)
    const body = await response.json() as { components?: ComponentInfo[] }
    return body.components ?? []
  }

  const componentsText = (components: readonly ComponentInfo[]): string => {
    const lines = ['**components**']
    if (components.length === 0) lines.push('nothing registered')
    for (const component of components) {
      const state = component.enabled ? '**on**' : 'off'
      const port = component.port === undefined ? '' : ` · port ${String(component.port)}`
      lines.push(`• ${component.label} — ${state}${port}`)
    }
    lines.push('', 'enable/disable starts or stops the stack; the Penpot tools load on the next runtime start.')
    return lines.join('\n')
  }

  const componentsKeyboard = (components: readonly ComponentInfo[]) => ({
    inline_keyboard: components.map((component) => ([
      {
        text: component.enabled ? 'Disable' : 'Enable',
        callback_data: `cmp:${component.enabled ? 'disable' : 'enable'}:${component.name}`,
      },
      {
        text: component.port === undefined ? 'Port' : `Port ${String(component.port)}`,
        callback_data: `cmp:port:${component.name}`,
      },
    ])),
  })

  const postComponent = async (name: string, action: 'enable' | 'disable' | 'configure', port?: number): Promise<string> => {
    const response = await updaterFetch('/components', { name, action, ...(port === undefined ? {} : { port }) })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return `updater refused (${String(response.status)})${detail.length > 0 ? `: ${detail.slice(0, 200)}` : ''}`
    }
    return `⏳ ${name}: ${action}${port === undefined ? '' : ` ${String(port)}`} accepted — the updater reports when it is done. Send \`/components\` for the card again.`
  }

  const showComponents = async (message: TgMessage): Promise<void> => {
    if (updaterToken.length === 0) {
      return reply(message, '**components** — set `DSH_UPDATER_TOKEN` to manage them from here.')
    }
    let components: ComponentInfo[]
    try {
      components = await fetchComponents()
    } catch (error) {
      return reply(message, `cannot reach the updater: ${error instanceof Error ? error.message : String(error)}`)
    }
    await client.sendMessage(message.chat.id, toTelegramHtml(componentsText(components)), {
      parseMode: 'HTML',
      replyMarkup: componentsKeyboard(components),
    })
  }

  const manageComponents = async (message: TgMessage, args: readonly string[]): Promise<void> => {
    if (args.length === 0) return showComponents(message)
    const [name, action, value] = args
    if (name === undefined || action === undefined) {
      return reply(message, 'usage: `/components [<component> <enable|disable|port> [<port>]]`')
    }
    if (action === 'enable' || action === 'disable') {
      return reply(message, await postComponent(name, action))
    }
    if (action === 'port') {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return reply(message, 'usage: `/components <component> port <1024-65535>`')
      }
      return reply(message, await postComponent(name, 'configure', port))
    }
    return reply(message, 'usage: `/components [<component> <enable|disable|port> [<port>]]`')
  }

  /**
   * Take a session back from another client. The runtime offers no way to drop a
   * foreign write handle, so the only lever is a restart: every handle is
   * released, and the journaled prompt is replayed on boot.
   */
  const handleTakeOver = async (query: TgCallbackQuery): Promise<void> => {
    const action = query.data ?? 'own:take'
    if (action === 'own:take:cancel') {
      await client.answerCallbackQuery(query.id, 'cancelled').catch(() => undefined)
      return
    }
    if (action !== 'own:take:confirm') {
      const card = query.message
      if (card === undefined) {
        await client.answerCallbackQuery(query.id, 'this card has no message').catch(() => undefined)
        return
      }
      await client.answerCallbackQuery(query.id, 'confirmation required').catch(() => undefined)
      await client.sendMessage(
        card.chat.id,
        toTelegramHtml([
          '**take over this session?**',
          '',
          'A web UI tab owns the session write handle. The only way to release it is to **restart dsh** — that interrupts **every** running session and tool call, not only this one.',
          '',
          'The queued prompt is delivered after the restart. If you only need this session, close the web tab instead and send the prompt again.',
        ].join('\n')),
        {
          parseMode: 'HTML',
          ...(card.message_thread_id === undefined ? {} : { threadId: card.message_thread_id }),
          replyMarkup: {
            inline_keyboard: [[
              { text: 'Restart dsh and take over', callback_data: 'own:take:confirm' },
              { text: 'Cancel', callback_data: 'own:take:cancel' },
            ]],
          },
        },
      ).catch((error: unknown) => stderr(`cannot post the take-over confirmation: ${String(error)}`))
      return
    }
    if (supervisor === undefined) {
      await client.answerCallbackQuery(query.id, 'no supervisor here — restart the runtime from the host').catch(() => undefined)
      return
    }
    await client.answerCallbackQuery(query.id, 'restarting…').catch(() => undefined)
    try {
      await supervisor.restart(false)
    } catch (error) {
      await client.answerCallbackQuery(query.id, 'restart failed').catch(() => undefined)
      stderr(`take-over restart failed: ${String(error)}`)
    }
  }

  /** Dashboard buttons run the same commands the user could type. */
  const handleDashboardButton = async (query: TgCallbackQuery): Promise<void> => {
    const action = (query.data ?? '').slice('dash:'.length)
    const card = query.message
    if (card === undefined) {
      await client.answerCallbackQuery(query.id, 'this card has no message').catch(() => undefined)
      return
    }
    // Update, restart, plugins and components change the deployment; the
    // typed commands are admin-only, so the buttons are too.
    const adminOnly = action === 'update' || action === 'restart' || action === 'plugins' || action === 'components'
    if (adminOnly && !isAdmin(query.from?.id)) {
      await client.answerCallbackQuery(query.id, 'only the admin can do that').catch(() => undefined)
      return
    }
    if (action === 'restart') {
      await client.answerCallbackQuery(query.id, 'confirm first').catch(() => undefined)
      return askConfirm(
        { ...card, from: query.from },
        [
          '**restart dsh?**',
          '',
          'Every running turn stops. The restart opens a trial: **Commit** keeps the new state, **Roll back** returns to the committed one.',
          'The typed form is `/system restart`; `/system restart now` skips the trial and makes this state the rollback point.',
        ].join('\n'),
        'Restart dsh',
        async () => {
          if (supervisor === undefined) {
            throw new Error('this runtime has no supervisor — restart it from the host.')
          }
          await flushOffset()
          await supervisor.restart(true)
          return 'restarting into a **trial** — the bot will be back in a moment. Commit or roll back from the trial card.'
        },
      )
    }
    const command = {
      new: '/new',
      sync: '/sync',
      panel: '/start',
      // A group's dashboard has the workspace status; the bot chat has the
      // deployment status.
      status: card.chat.type === 'private' ? '/system status' : '/status',
      sessions: '/sessions',
      web: '/web',
      help: '/help',
      workspaces: '/workspaces',
      menu: '/start',
      update: '/system update setup',
      plugins: '/plugins',
      components: '/components',
    }[action]
    if (command === undefined) {
      await client.answerCallbackQuery(query.id, 'unknown action').catch(() => undefined)
      return
    }
    await client.answerCallbackQuery(query.id, '…').catch(() => undefined)
    await handleMessage({ ...card, from: query.from, text: command })
  }

  const handleComponentButton = async (query: TgCallbackQuery): Promise<void> => {
    const [, action, name, value] = (query.data ?? '').split(':')
    const card = query.message
    if (name === undefined || card === undefined) {
      await client.answerCallbackQuery(query.id, 'unknown action').catch(() => undefined)
      return
    }
    if (action === 'port') {
      await client.answerCallbackQuery(query.id, 'choose a port').catch(() => undefined)
      let component: ComponentInfo | undefined
      try {
        component = (await fetchComponents()).find((entry) => entry.name === name)
      } catch {
        // the updater may be unreachable; the text form still works
      }
      const current = component?.port
      const base = current ?? 8090
      const options = [...new Set([base, base + 1, base + 2])]
        .filter((port) => port >= 1024 && port <= 65535)
        .slice(0, 3)
      await client.editMessageText(card.chat.id, card.message_id, toTelegramHtml([
        `**${component?.label ?? name}** — port`,
        '',
        current === undefined ? 'current: not set' : `current: \`${String(current)}\``,
        '',
        'pick one, use Back, or send `/components ' + name + ' port <n>` for another.',
      ].join('\n')), {
        parseMode: 'HTML',
        replyMarkup: {
          inline_keyboard: [[
            ...options.map((port) => ({ text: String(port), callback_data: `cmp:set:${name}:${port}` })),
            { text: 'Back', callback_data: `cmp:portback:${name}` },
          ]],
        },
      }).catch(() => undefined)
      void value
      return
    }
    if (action === 'portback') {
      await client.answerCallbackQuery(query.id, 'components').catch(() => undefined)
      try {
        const components = await fetchComponents()
        await client.editMessageText(card.chat.id, card.message_id, toTelegramHtml(componentsText(components)), {
          parseMode: 'HTML',
          replyMarkup: componentsKeyboard(components),
        })
      } catch (error) {
        await client.answerCallbackQuery(query.id, `cannot reload components: ${String(error)}`).catch(() => undefined)
      }
      return
    }
    if (action === 'set') {
      const port = Number(value)
      await client.answerCallbackQuery(query.id, 'applying…').catch(() => undefined)
      await client.editMessageText(card.chat.id, card.message_id, toTelegramHtml(await postComponent(name, 'configure', port)), { parseMode: 'HTML' }).catch(() => undefined)
      return
    }
    if (action === 'enable' || action === 'disable') {
      await client.answerCallbackQuery(query.id, 'applying…').catch(() => undefined)
      await client.editMessageText(card.chat.id, card.message_id, toTelegramHtml(await postComponent(name, action)), { parseMode: 'HTML' }).catch(() => undefined)
      return
    }
    await client.answerCallbackQuery(query.id, 'unknown action').catch(() => undefined)
  }

  /**
   * Firewall, from Telegram.
   *
   * A native install's web UI is only as reachable as ufw allows, and the fix
   * used to need SSH. The updater owns the privileged call (`/firewall`); this
   * only renders its answer and, for the admin, asks it to allow one port —
   * always a port the deployment already serves, never an arbitrary command.
   */
  const handleFirewall = async (message: TgMessage, args: readonly string[]): Promise<void> => {
    const [sub, portArg] = args
    if (sub === 'allow') {
      if (!requireAdmin(message)) return
      const port = Number(portArg)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return reply(message, 'usage: `/firewall allow <port>`')
      }
      try {
        const response = await updaterFetch('/firewall', { port })
        const body = await response.json().catch(() => ({})) as {
          error?: string
          network?: string
          already?: boolean
        }
        if (!response.ok) {
          return reply(message, `could not allow ${String(port)}: ${body.error ?? `HTTP ${String(response.status)}`}`)
        }
        return reply(message, body.already === true
          ? `${String(port)}/tcp is already allowed from ${body.network ?? 'the LAN'}.`
          : `allowed ${String(port)}/tcp from ${body.network ?? 'the LAN'} — the web UI is reachable from the LAN now.`)
      } catch (error) {
        return reply(message, `the updater is not reachable: ${String(error)}`)
      }
    }
    if (sub !== undefined && sub !== '') {
      return reply(message, 'usage: `/firewall` or `/firewall allow <port>`')
    }
    try {
      const response = await updaterFetch('/firewall')
      const body = await response.json() as {
        applicable?: boolean
        reason?: string
        ports?: Array<{ port: number; network: string; allowed: boolean }>
      }
      if (!response.ok) return reply(message, `the updater answered ${String(response.status)}`)
      if (body.applicable !== true) {
        return reply(message, `firewall: nothing to do — ${body.reason ?? 'not applicable'}`)
      }
      const lines = ['**firewall**']
      for (const entry of body.ports ?? []) {
        lines.push(entry.allowed
          ? `${String(entry.port)}/tcp from ${entry.network} — allowed`
          : `${String(entry.port)}/tcp from ${entry.network} — blocked; fix: \`/firewall allow ${String(entry.port)}\``)
      }
      return reply(message, lines.join('\n'))
    } catch (error) {
      return reply(message, `the updater is not reachable: ${String(error)}`)
    }
  }

  const handleSystem = async (message: TgMessage, args: readonly string[]): Promise<void> => {
    const [sub, ...tail] = args
    const mode = tail.join(' ').trim()
    // Everything except a status read changes the deployment for every user.
    const mutating = sub !== undefined && sub !== 'status' && sub !== 'help'
    if (mutating && !requireAdmin(message)) return
    if (sub === undefined || sub === 'status') {
      const lines = [`**system**`, await aboutText(), adminLine(), ...await statusProbes()]
      if (bindings.update !== undefined && drainState !== undefined) {
        lines.push('', `updating: ${drainState.mode} · waiting for ${String(drainState.blockers.length)} session(s)`)
        for (const blocker of drainState.blockers.slice(0, 10)) lines.push(`· ${blocker}`)
        if (drainState.blockers.length > 10) lines.push(`· … and ${String(drainState.blockers.length - 10)} more`)
      }
      return reply(message, lines.join('\n'))
    }
    if (sub === 'takechat') {
      // Moving the control chat is deliberate: it decides where every notice and
      // every failure report goes.
      if (bindings.controlChatId === message.chat.id) return reply(message, 'this is already the control chat.')
      bindings.controlChatId = message.chat.id
      await persist()
      return reply(message, 'this chat is now the control chat — notices and update reports come here.')
    }
    if (sub === 'components') return reply(message, '`/system components` is now `/components` — for example `/components design enable` or `/components design port 8091`.')
    if (sub === 'cancel') {
      // The card's Cancel button was the only way out of a pending update; a card
      // deleted from the chat left the bot refusing every message.
      if (bindings.update === undefined) return reply(message, 'no update is pending.')
      // The updater service is the side that is actually running update.sh: a local card
      // reset alone leaves a build running and the updater's only job slot busy.
      const stopped = await cancelUpdaterJob()
      await finishUpdateStatus(stopped
        ? 'setup update cancelled; the updater stopped the job.'
        : 'setup update cancelled (the updater had no running job).')
      return
    }
    if (sub === 'restart') return restartRuntime(message, mode)
    if (sub === 'confirm') return confirmTrial(message)
    if (sub === 'rollback') return rollbackTrial(message)
    if (sub === 'update') {
      const [target, ...extra] = tail
      if (target === 'setup') {
        const incompatible = extra.length === 1 && extra[0] === '--i-know-versions-are-incompatible'
        if (extra.length > 0 && !incompatible) {
          return reply(message, 'usage: `/system update setup [--i-know-versions-are-incompatible]`')
        }
        return updateAll(message, incompatible ? 'available' : 'compatible')
      }
      const parsed = parseUpdateArgs(extra, { name: target === 'plugin' })
      if (parsed === undefined) {
        const hint = target === 'plugin'
          ? '`/system update plugin <name> [to <version>] [now]`'
          : '`/system update <connector|penpot|setup|plugin …> [to <version>] [now]`'
        return reply(message, `usage: ${hint}`)
      }
      if (target === 'connector') return updateConnector(message, parsed.now, parsed.version)
      if (target === 'penpot') return updateManagedPlugin(message, 'dsh-penpot-plugin', parsed.now, parsed.version)
      if (target === 'plugin') {
        if (parsed.name === undefined) {
          return reply(message, 'usage: `/system update plugin <name> [to <version>] [now]`')
        }
        return updateManagedPlugin(message, parsed.name, parsed.now, parsed.version)
      }
      return reply(message, 'usage: `/system update <connector|penpot|setup|plugin …> [to <version>] [now]`')
    }
    return reply(message, 'usage: `/system <status|restart|update|confirm|rollback|cancel|components|takechat>`')
  }

  /** Ask the updater service to stop its running job; true when it had one. */
  const cancelUpdaterJob = async (): Promise<boolean> => {
    if (updaterToken.length === 0) return false
    try {
      const response = await updaterFetch('/cancel', {})
      if (response.status === 202) return true
      if (response.status === 409) return false
      logger.warn(`dsh-telegram-connector: updater cancel answered ${String(response.status)}`)
      return false
    } catch (error) {
      logger.warn(`dsh-telegram-connector: cannot reach the updater to cancel: ${String(error)}`)
      return false
    }
  }

  const updaterLine = async (): Promise<string> => {
    if (updaterToken.length === 0) return 'disabled (DSH_UPDATER_TOKEN empty)'
    try {
      const response = await updaterFetch('/health')
      if (!response.ok) return `error ${String(response.status)}`
      const health = await response.json() as { canApply?: boolean; tag?: string | null }
      if (health.canApply !== true) return 'reachable · apply unavailable'
      return `ready · ${health.tag ?? 'unknown tag'}`
    } catch {
      return 'unreachable'
    }
  }

  /** Where the browser can reach this instance, read from the setup's env. */
  /** The Web GUI's advertised root and a signed link into it, when mounted. */
  const webLink = (): { root: string; signed?: string; reason?: string } => {
    const webApp = serviceOf<{ getAdvertisedUrl(): string }>(ctx, 'webApp')
    if (webApp === undefined) {
      return { root: '', reason: 'this runtime serves no web UI (the web profile is not mounted)' }
    }
    let root = ''
    try {
      root = webApp.getAdvertisedUrl()
    } catch (error) {
      return { root: '', reason: `the web server did not report a URL: ${String(error)}` }
    }
    const connection = serviceOf<{ authenticatedUrl(base: string): string }>(ctx, 'connection')
    if (connection === undefined) return { root }
    try {
      return { root, signed: connection.authenticatedUrl(root) }
    } catch {
      return { root }
    }
  }

  type WebInvitation = { url: string; root: string; oneUse: boolean; lifetimeMs?: number; reason?: string }

  /**
   * A browser sign-in URL for Telegram. Prefer the DSH 0.3 remote-connection
   * invitation (one use, short lived); fall back to the launch-token link when
   * remote pairing is unavailable (untrusted host, older runtime, no gateway).
   * The invitation methods are owner-gated Remote methods, so they are called
   * through the gateway as the trusted browser Peer.
   */
  const webInvitation = async (): Promise<WebInvitation | undefined> => {
    const link = webLink()
    if (link.root.length === 0) return undefined
    try {
      const ticket = await invokeOwnerRemote<RemoteLoginTicket>(ctx, 'remoteConnection', 'create')
      if (ticket.url.length > 0) {
        return { url: ticket.url, root: link.root, oneUse: true, lifetimeMs: ticket.lifetimeMs }
      }
    } catch {
      // Remote pairing may be unavailable or the runtime older; use the token link.
    }
    if (link.signed !== undefined) return { url: link.signed, root: link.root, oneUse: false }
    return { url: link.root, root: link.root, oneUse: false }
  }

  const readPairingRequests = async (): Promise<PairingRequestsValue> =>
    await invokeOwnerRemote<PairingRequestsValue>(ctx, 'remoteConnection', 'pairingRequests')

  const decidePairingRequest = async (id: string, decision: 'allow' | 'deny'): Promise<string> =>
    await invokeOwnerRemote<string>(ctx, 'remoteConnection', 'decidePairing', { id, decision })

  /**
   * The connector boots before the runtime finishes loading its web surface.
   * The trial card must not offer Commit until the runtime actually answers:
   * an early press commits a half-started state and looks like a dead button.
   */
  const waitForWebReady = async (timeoutMs: number): Promise<boolean> => {
    const port = (process.env.DSH_PORT ?? '4310').trim() || '4310'
    const link = webLink()
    if (link.root.length === 0 && link.reason?.includes('no web UI') === true) return true
    const urls: string[] = []
    if (link.root.length > 0) {
      try {
        const origin = new URL(link.root).origin
        if (origin.length > 0) urls.push(`${origin}/`)
      } catch {
        // An unparseable advertised URL falls back to loopback.
      }
    }
    const loopback = `http://127.0.0.1:${port}/`
    if (!urls.includes(loopback)) urls.push(loopback)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      for (const url of urls) {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(2000) })
          if (response.status === 200 || response.status === 401 || response.status === 403) return true
        } catch {
          // Not up at this address yet; try the next one.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    return false
  }

  /** `/web`: the second surface, reachable from the device the user actually has. */
  /** `/web` and the panel's Web row: a signed link, sent as its own message. */
  const sendWebLink = async (chatId: number): Promise<boolean> => {
    const invitation = await webInvitation()
    if (invitation === undefined) {
      await sendTo(chatId, 0, `no web UI: ${webLink().reason ?? 'unknown'}`)
      return false
    }
    if (invitation.url === invitation.root) {
      await sendTo(chatId, 0, `web UI: ${invitation.root}\n\nopen it from a browser that can reach this host.`)
      return false
    }
    const intro = invitation.oneUse
      ? `single-use sign-in link — it expires in about ${String(Math.max(1, Math.round((invitation.lifetimeMs ?? 0) / 60000)))} min.`
      : 'this link signs you in, so treat it like a password.'
    await sendTo(chatId, 0, [
      `**web UI** — ${intro}`,
      invitation.url,
      '',
      'The topics there are the same sessions as here: driving one in the browser hands the session over, and `/system restart now` returns it to Telegram.',
      '',
      'A browser asking to pair? Send `/pairing` to review its code.',
    ].join('\n'))
    return true
  }

  const showWebLink = async (message: TgMessage): Promise<void> => {
    await sendWebLink(message.chat.id)
  }

  /** List or decide DSH 0.3 browser pairing requests from the admin's Telegram chat. */
  const handlePairingCommand = async (message: TgMessage, rest: readonly string[]): Promise<void> => {
    if (message.chat.type !== 'private') {
      return reply(message, 'use `/pairing` in the bot chat, never in a group.')
    }
    if (!isAdmin(message.from?.id)) {
      return reply(message, 'only the admin can approve browser pairing requests.')
    }
    let pending: PairingRequestsValue
    try {
      pending = await readPairingRequests()
    } catch (error) {
      return reply(
        message,
        `cannot read browser pairing requests: ${error instanceof Error ? error.message : String(error)}\n\nRemote pairing needs the DSH 0.3 Web surface with a reachable, trusted advertised URL.`,
      )
    }
    const [action, ...tail] = rest
    if (action === 'allow' || action === 'deny') {
      const needle = tail.join(' ').trim().toLowerCase()
      if (needle.length === 0) return reply(message, `usage: \`/pairing ${action} <code>\``)
      const request = pending.requests.find((candidate) =>
        candidate.id.toLowerCase() === needle || candidate.code.toLowerCase() === needle)
      if (request === undefined) {
        return reply(message, `no pending browser pairing request matches \`${needle}\` — send \`/pairing\` to list them.`)
      }
      try {
        const result = await decidePairingRequest(request.id, action)
        const verdict = result === 'approved'
          ? `approved pairing request \`${request.code}\``
          : result === 'denied'
            ? `denied pairing request \`${request.code}\``
            : `pairing request \`${request.code}\` is no longer pending.`
        return reply(message, verdict)
      } catch (error) {
        return reply(message, `cannot ${action} pairing request: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (pending.requests.length === 0) return reply(message, 'No pending browser pairing requests.')
    const lines = ['**browser pairing requests** — compare the code with the requesting browser before approving.', '']
    for (const request of pending.requests) {
      const minutes = Math.max(1, Math.round(request.expiresInMs / 60000))
      lines.push(`· code \`${request.code}\` · from ${request.sourceIp ?? 'unknown'} · expires in ${String(minutes)} min`)
    }
    lines.push('', 'approve with `/pairing allow <code>` · deny with `/pairing deny <code>`')
    return reply(message, lines.join('\n'))
  }

  /** Who may run profile-global commands, and how that was decided. */
  const adminLine = (): string => adminUserId() === undefined
    ? bindings.controlChatId === undefined
      ? 'admin: any allowed user until the bot chat is used (set `DSH_ADMIN_USER_ID` to name one)'
      : 'admin: the owner of this chat (set `DSH_ADMIN_USER_ID` to name one explicitly)'
    : `admin: ${String(adminUserId())}`

  /** The provider key this deployment is supposed to have. */
  const providerKeyNames = (): string[] => {
    const declared = (process.env.DSH_PROVIDER_API_KEY_ENV ?? '').trim()
    const provider = config.provider ?? (process.env.DSH_PROVIDER ?? 'opencode-go').trim()
    const fallback = provider === 'deepseek-official' ? 'DEEPSEEK_API_KEY' : 'OPENCODE_GO_API_KEY'
    return [...new Set([declared, fallback].filter((name) => name.length > 0))]
  }

  /**
   * The two questions a status report has to answer: is the web UI serving, and
   * can the agent actually answer? Both are cheap, local, and were missing.
   */
  const statusProbes = async (): Promise<string[]> => {
    const port = (process.env.DSH_PORT ?? '4310').trim() || '4310'
    // Probe what the runtime advertises, not just loopback: a deployment may
    // bind only the LAN address (the setup does), which makes 127.0.0.1 look
    // down while the Web UI is answering on the host's LAN address.
    const probes: Array<{ label: string; url: string }> = []
    const link = webLink()
    if (link.root.length > 0) {
      try {
        const advertised = new URL(link.root)
        if (advertised.host.length > 0) {
          probes.push({ label: advertised.host, url: `${advertised.origin}/` })
        }
      } catch {
        // An unparseable advertised URL falls back to loopback below.
      }
    }
    const loopback = { label: `127.0.0.1:${port}`, url: `http://127.0.0.1:${port}/` }
    if (!probes.some((probe) => probe.url === loopback.url)) probes.push(loopback)
    let web = 'unreachable'
    let where = probes[0]?.label ?? loopback.label
    for (const probe of probes) {
      try {
        const response = await fetch(probe.url, { signal: AbortSignal.timeout(2000) })
        web = String(response.status)
        where = probe.label
        break
      } catch {
        // Try the next address; loopback is the last fallback.
      }
    }
    const names = providerKeyNames()
    const missing = names.filter((name) => (process.env[name] ?? '').trim().length === 0)
    const key = missing.length === 0 ? `set (${names[0] ?? 'unknown'})` : `missing (${missing.join(', ')})`
    const last = lastAgentError === undefined ? 'none' : lastAgentError
    const registry = registryOf(ctx)
    let registryLine: string
    if (registry === undefined) {
      registryLine = 'unavailable (the workspace plugin did not mount)'
    } else {
      const listed = registry.list().length
      const bound = Object.keys(bindings.workspaces).length
      const missing = Object.keys(bindings.workspaces).filter((id) => registry.get(id) === undefined).length
      registryLine = `${String(listed)} workspace(s) in the runtime · ${String(bound)} bound to Telegram`
      if (missing > 0) registryLine += ` · ${String(missing)} missing — run /sync to restore`
    }
    return [
      `web: ${where} answered ${web}`,
      `key: ${key}`,
      `registry: ${registryLine}`,
      `data: ${dataDirectoryLine()}`,
      `last agent error: ${last}`,
    ]
  }

  /** The data root and the entrypoint's instance marker, when readable. */
  const instanceInfo = (): { root: string; id?: string; mode?: string; pid?: number; startedAt?: string } => {
    const home = process.env.DSH_HOME ?? process.env.HOME ?? process.cwd()
    const root = process.env.DSH_DATA_ROOT && process.env.DSH_DATA_ROOT.length > 0
      ? resolve(process.env.DSH_DATA_ROOT)
      : resolve(home, '..')
    try {
      const marker = JSON.parse(readFileSync(join(root, '.runtime.json'), 'utf8')) as {
        id?: string
        mode?: string
        pid?: number
        startedAt?: string
      }
      // A malformed marker must degrade to "unknown", never to a crash or a
      // phantom holder: the pid is only trustworthy as a positive integer.
      const pid = typeof marker.pid === 'number' && Number.isInteger(marker.pid) && marker.pid > 0 ? marker.pid : undefined
      return { root, id: marker.id, mode: marker.mode, pid, startedAt: marker.startedAt }
    } catch {
      return { root }
    }
  }

  /**
   * Whether this plugin process belongs to the runtime that wrote the marker.
   *
   * The pid cannot answer that: the entrypoint execs into the supervisor, and
   * the supervisor spawns dsh as a child, so the plugin always has a different
   * pid from the one in the marker. The entrypoint exports an instance id that
   * survives both the exec and the spawn; that is the comparison.
   */
  const ownInstance = (info: { id?: string; pid?: number }): boolean => {
    const mine = (process.env.DSH_INSTANCE_ID ?? '').trim()
    if (info.id !== undefined && info.id.length > 0) return mine.length > 0 && info.id === mine
    // Markers from before the id existed: the entrypoint pid is the best guess,
    // and a false "another runtime" is worse than a missed one.
    return info.pid === process.pid || mine.length > 0
  }

  /** The holder when it is a live *other* process over this data directory. */
  const anotherRuntime = (): { mode?: string; pid: number; startedAt?: string } | undefined => {
    const info = instanceInfo()
    if (info.pid === undefined) return undefined
    if (ownInstance(info)) return undefined
    try {
      process.kill(info.pid, 0)
    } catch {
      return undefined
    }
    return { mode: info.mode, pid: info.pid, startedAt: info.startedAt }
  }

  /**
   * Who owns this runtime's data directory, read from the instance marker the
   * entrypoint writes. A second runtime there is the one failure a restart
   * cannot clear, so it belongs in /system status rather than in a log file.
   */
  const dataDirectoryLine = (): string => {
    const info = instanceInfo()
    if (info.pid === undefined) return `${info.root} (no instance marker)`
    if (ownInstance(info)) return `${info.root} · this runtime (${info.mode ?? '?'})`
    const other = anotherRuntime()
    if (other === undefined) return `${info.root} · stale marker from pid ${String(info.pid)}`
    return `${info.root} · warning: another ${other.mode ?? '?'} runtime holds it (pid ${String(other.pid)}, since ${other.startedAt ?? '?'}) — stop it, a restart cannot clear its session locks`
  }

  /** A line for `/system status`; never the signing token. */
  const webLine = (): string => {
    const link = webLink()
    if (link.root.length === 0) return `web: none — ${link.reason ?? 'not mounted'}`
    return link.signed === undefined
      ? `web: ${link.root}`
      : `web: ${link.root} · \`/web\` for a signed link`
  }

  const aboutText = async (): Promise<string> => {
    const runtime = runtimeVersion()
    const status = await supervisorStatus()
    const trialMinutes = status?.trialSeconds === undefined ? undefined : Math.round(status.trialSeconds / 60)
    return [
      `**dsh-telegram-connector** ${connectorVersion()}`,
      `dsh runtime: ${runtime === undefined ? 'unknown' : `\`${runtime}\``}`,
      `connector supports DSH: ${supportedRange() === undefined ? 'unknown' : `\`${supportedRange()}\``}`,
      webLine(),
      adminLine(),
      `updater: ${await updaterLine()}`,
      `supervisor: ${status === undefined ? 'none' : `present · trial ${String(trialMinutes ?? 0)} min`}`,
      `plugin manager: ${pluginManager() === undefined ? 'none' : 'present'}`,
      `bots: main + ${botPool.bots.filter((bot) => !bot.main).length} publisher(s)`,
    ].join('\n')
  }

  const timeZone = (): string => resolveTimeZone(bindings.timezone, process.env.DSH_TIMEZONE)

  const setTimeZone = async (message: TgMessage, argument: string): Promise<void> => {
    if (argument.length === 0) {
      return reply(
        message,
        [
          `timezone: \`${timeZone()}\``,
          '',
          'used to read times you type. Reminders and deadlines are rendered by Telegram in your own zone.',
          'change it with `/timezone Europe/Minsk`.',
        ].join('\n'),
      )
    }
    const zone = validTimeZone(argument)
    if (zone === undefined) {
      return reply(message, `\`${argument}\` is not an IANA time zone — try \`Europe/Minsk\`.`)
    }
    bindings.timezone = zone
    await persist()
    return reply(message, `timezone set to \`${zone}\`.`)
  }

  /** `/reactions`: live overrides for the prompt and streaming reactions. */
  const handleReactions = async (message: TgMessage, rest: string[]): Promise<void> => {
    const [rawSlot, ...tail] = rest
    const slot = rawSlot?.toLowerCase()
    const argument = tail.join(' ').trim()

    if (slot === undefined) return reply(message, describeReactions(reactionSettings()))
    if (slot === 'allowed') return reply(message, allowedReactionsText())
    if (slot === 'on' || slot === 'off') {
      bindings.reactions = { ...bindings.reactions, enabled: slot === 'on' }
      await persist()
      if (slot === 'off') {
        // retire spinners already on screen; the next turn will not set new ones
        for (const runtime of runtimes.values()) void clearStreamReactions(runtime)
      }
      return reply(message, `reactions ${slot}.`)
    }
    if (slot === 'reset') {
      delete bindings.reactions
      await persist()
      return reply(message, `reactions reset to defaults.\n\n${describeReactions(reactionSettings())}`)
    }
    if (slot === 'read' || slot === 'streaming' || slot === 'staged') {
      if (argument.length === 0) {
        return reply(message, `usage: \`/reactions ${slot} <emoji>\` — or \`/reactions ${slot} off\``)
      }
      const parsed = parseReactionValue(argument)
      if ('error' in parsed) return reply(message, `${parsed.error}`)
      bindings.reactions = { ...bindings.reactions, [slot]: parsed.value }
      await persist()
      return reply(message, `${slot} reaction set to ${parsed.value.length === 0 ? '_off_' : parsed.value}.`)
    }
    return reply(message, 'usage: `/reactions [read|streaming|staged|on|off|reset|allowed] [emoji]`')
  }

  const confirmTrial = async (message: TgMessage): Promise<void> => {
    if (supervisor === undefined) return reply(message, 'no supervisor is configured.')
    try {
      await supervisor.commit()
    } catch (error) {
      return reply(message, `error: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!await retireStoredTrialMessage('committed — this state is the rollback point.')) {
      return reply(message, 'committed — this state is now the rollback point.')
    }
  }

  const rollbackTrial = async (message: TgMessage): Promise<void> => {
    if (supervisor === undefined) return reply(message, 'no supervisor is configured.')
    try {
      await flushOffset()
      // Check first: the supervisor refuses a rollback while another operation
      // runs, and a promise the runtime cannot keep is worse than a refusal.
      const status = await supervisor.status().catch(() => undefined)
      if (status !== undefined && status.busy === true) {
        return reply(message, 'the supervisor is busy with another operation — try again when it finishes; `/system status` shows it.')
      }
      const retired = await retireStoredTrialMessage('rolling back to the last committed state…')
      if (!retired) await replyNow(message, 'rolling back to the last committed state — the bot will be back in a moment.')
      await supervisor.rollback('rollback requested from Telegram')
    } catch (error) {
      return reply(message, `error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Update the connector itself. The version comes from the registry's newest
   * release (or the repository's newest tag for a git install), not from the
   * setup release: the setup pin is only the install floor, so the two products
   * can move independently.
   */
  /**
   * Reload the connector through the plugin manager's HMR path: remove the
   * bundle, reinstall the target, and let the new connector adopt the trial.
   * The old code is disposed mid-flight, but the manager calls are host-side
   * and their continuation survives; the test VM showed the new plugin loaded
   * in about three seconds with the DSH pid unchanged.
   *
   * Returns false when the live path cannot be used, so the caller can fall
   * back to the supervisor restart.
   */
  const startLiveConnectorUpdate = async (
    chatId: number | undefined,
    spec: string,
    version: string,
  ): Promise<boolean> => {
    const manager = pluginManager()
    if (manager === undefined || supervisor === undefined) return false
    if (serviceOf<unknown>(ctx, 'hmr') === undefined) return false
    // openTrial arms the window; the reloaded connector adopts it and posts
    // the Commit card. A trial is mandatory: the live path has no snapshot.
    await supervisor.openTrial()
    if (chatId !== undefined) {
      await sendTo(
        chatId,
        0,
        `reloading the connector ${connectorVersion()} → ${version} live — no restart. The bot is back in a few seconds; the commit card follows.`,
      ).catch(() => undefined)
    }
    // HMR tolerates one module change per process; the second update is refused
    // as restart-required. Fall back to the supervisor restart so the update
    // still lands, just with the old downtime.
    const restartInstead = async (reason: string): Promise<void> => {
      await supervisor.abandonTrial().catch(() => undefined)
      if (chatId !== undefined) {
        await sendTo(chatId, 0, `${reason} — restarting dsh to apply the update instead.`).catch(() => undefined)
      }
      try {
        await supervisor.update(true, spec)
      } catch (error) {
        stderr(`restart after refused live update failed: ${String(error)}`)
      }
    }

    void (async () => {
      let removed = false
      try {
        const result = await manager.removeBundle(SELF_BUNDLE)
        if (result.application !== 'applied') {
          await restartInstead(`the live reload was refused (${result.application})`)
          return
        }
        removed = true
        // Give HMR a beat to publish the removal before the install event.
        await new Promise((resolve) => setTimeout(resolve, 1000))
        const installed = await manager.installBundle(spec, { enabled: true, saveExact: true })
        if (installed.application !== 'applied') {
          await restartInstead(`the connector needs a restart to load (${installed.application})`)
        }
      } catch (error) {
        stderr(`live connector update failed: ${String(error)}`)
        try {
          if (removed) await supervisor.rollback(`live connector update failed: ${String(error)}`)
          else await supervisor.abandonTrial()
        } catch {
          // The trial deadline is the last resort.
        }
      }
    })()
    return true
  }

  const updateConnector = async (
    message: TgMessage,
    noTrial: boolean,
    explicit?: string,
  ): Promise<void> => {
    if (supervisor === undefined) {
      return reply(
        message,
        'this runtime has no supervisor — update the connector from the host (`dsh plugin --profile web remove dsh-telegram-connector`, then add the new version).',
      )
    }
    // Prefer the spec the profile records so a fork/alternate source updates
    // itself, not this project's repository.
    let source = 'github:vladtsvirko/dsh-telegram-connector'
    try {
      const self = (await pluginBundles())?.find((bundle) => bundle.name === SELF_BUNDLE)
      if (self?.source !== undefined && self.source.length > 0) source = self.source
    } catch {
      // The supervisor path works without the plugin manager; keep the fallback.
    }
    const lookup = await resolveRelease(source, explicit === undefined ? {} : { explicit })
    if (lookup.release === undefined) {
      return reply(message, `**cannot update the connector** — ${lookup.problem ?? 'no release found.'}`)
    }
    const release = lookup.release
    const current = connectorVersion()
    const order = compareVersions(release.version, current)
    if (order < 0) {
      return reply(
        message,
        `the connector is ${current}; ${release.tag} is older — rollback is a host operation, not an update.`,
      )
    }
    if (order === 0 && explicit === undefined) {
      return reply(message, `the connector is current (${current}); ${release.tag} is the newest version.`)
    }
    if (!noTrial) {
      await flushOffset()
      const updater = await ensurePluginUpdater()
      if (updater !== undefined && updater.update({
        name: SELF_BUNDLE,
        spec: release.spec,
        chatId: message.chat.id,
        label: `the connector ${current} → ${release.version}`,
        announce: false,
        previous: source,
      })) return
    }
    try {
      await flushOffset()
      await replyNow(
        message,
        noTrial
          ? `updating the connector ${current} → ${release.version} — no trial; this restarted state becomes the rollback point.`
          : `updating the connector ${current} → ${release.version} — dsh is restarting now.\n\nThe commit card appears when the new version is healthy (usually under a minute); if it does not come up, the supervisor restores the previous state.`,
      )
      await supervisor.update(!noTrial, release.spec)
    } catch (error) {
      return reply(message, `error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const trialKeyboard = (trialId: string) => ({
    inline_keyboard: [[
      { text: 'Commit', callback_data: trialCallbackData('commit', trialId) },
      { text: 'Roll back', callback_data: trialCallbackData('rollback', trialId) },
    ]],
  })

  /** A trial message with the two buttons; falls back to plain text if Telegram rejects them. */
  const sendTrialMessage = async (chatId: number, markdown: string, trialId: string): Promise<void> => {
    const stale = bindings.trialMessage
    if (stale !== undefined && stale.trialId !== trialId) {
      await retireStoredTrialMessage('⌛ this trial ended.')
    }
    try {
      const markup = trialKeyboard(trialId)
      const stored = bindings.trialMessage
      if (stored !== undefined && stored.trialId === trialId) {
        // A resumed trial rewrites its original message instead of leaving a
        // second set of buttons behind.
        await botPool.waitEdit(botPool.main, chatId)
        await client.editMessageText(stored.chatId, stored.messageId, toTelegramHtml(markdown), {
          parseMode: 'HTML',
          replyMarkup: markup,
        })
        return
      }
      // Buttons belong to the bot that sent them; only the main bot polls.
      await botPool.takeMain(chatId)
      const sent = await client.sendMessage(chatId, toTelegramHtml(markdown), {
        parseMode: 'HTML',
        replyMarkup: markup,
      })
      bindings.trialMessage = { chatId, messageId: sent.message_id, trialId }
      await persist()
    } catch (error) {
      logger.warn(`dsh-telegram-connector: cannot send trial buttons: ${String(error)}`)
      await sendTo(chatId, 0, markdown)
    }
  }

  /** Bound a Telegram edit so a lossy link cannot stall the whole handler. */
  const editWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise.then(() => true, () => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), ms)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** Replace the stored trial message and drop its keyboard. */
  const retireStoredTrialMessage = async (text: string): Promise<boolean> => {
    const stored = bindings.trialMessage
    if (stored === undefined) return false
    bindings.trialMessage = undefined
    await persist()
    return editWithin(
      client.editMessageText(stored.chatId, stored.messageId, text, {
        replyMarkup: { inline_keyboard: [] },
      }),
      8000,
    )
  }

  /**
   * Replace the trial message a button belongs to, and forget it. The card is
   * the feedback: if Telegram refuses or stalls the edit, send the outcome as
   * a separate message rather than leaving the button looking dead.
   */
  const retireCallbackMessage = async (query: TgCallbackQuery, text: string): Promise<void> => {
    const message = query.message
    if (message === undefined) return
    const edited = await editWithin(
      client.editMessageText(message.chat.id, message.message_id, text, {
        replyMarkup: { inline_keyboard: [] },
      }),
      8000,
    )
    bindings.trialMessage = undefined
    await persist()
    if (!edited) await sendTo(message.chat.id, 0, text)
  }

  // --- consequential-action confirmation --------------------------------
  // One component for every action that deletes something or changes the
  // deployment: a consequence line, Confirm / Cancel, a toast on each press,
  // and the card edited to the outcome. Typed confirmations remain as the
  // scriptable fallback.

  interface PendingConfirm {
    id: string
    userId: number | undefined
    chatId: number
    messageId: number
    createdAt: number
    adminOnly: boolean
    run: () => Promise<string>
  }

  const CONFIRM_TTL_MS = 10 * 60_000
  const pendingConfirms = new Map<string, PendingConfirm>()

  const editCard = async (chatId: number, messageId: number, text: string): Promise<void> => {
    await client.editMessageText(chatId, messageId, toTelegramHtml(text), {
      parseMode: 'HTML',
      replyMarkup: { inline_keyboard: [] },
    }).catch(async () => {
      await client.editMessageText(chatId, messageId, text, {
        replyMarkup: { inline_keyboard: [] },
      }).catch(() => undefined)
    })
  }

  /** Post a card and remember what its Confirm button will do. */
  const askConfirm = async (
    message: TgMessage,
    markdown: string,
    confirmLabel: string,
    run: () => Promise<string>,
    options: { adminOnly?: boolean } = {},
  ): Promise<void> => {
    const now = Date.now()
    for (const [key, entry] of pendingConfirms) {
      if (now - entry.createdAt > CONFIRM_TTL_MS) pendingConfirms.delete(key)
    }
    const id = randomUUID().slice(0, 8)
    await botPool.takeMain(message.chat.id)
    let sent: TgMessage
    try {
      sent = await client.sendMessage(message.chat.id, toTelegramHtml(markdown), {
        parseMode: 'HTML',
        ...(message.message_thread_id === undefined ? {} : { threadId: message.message_thread_id }),
        replyMarkup: {
          inline_keyboard: [[
            { text: confirmLabel, callback_data: `cfm:${id}` },
            { text: 'Cancel', callback_data: `cxl:${id}` },
          ]],
        },
      })
    } catch (error) {
      await reply(message, `${markdown}\n\ncannot post the confirmation buttons: ${String(error)}`)
      return
    }
    pendingConfirms.set(id, {
      id,
      userId: message.from?.id,
      chatId: message.chat.id,
      messageId: sent.message_id,
      createdAt: now,
      adminOnly: options.adminOnly ?? true,
      run,
    })
  }

  const handleConfirmCallback = async (
    query: TgCallbackQuery,
    action: 'confirm' | 'cancel',
  ): Promise<void> => {
    const id = query.data?.split(':')[1]
    const pending = id === undefined ? undefined : pendingConfirms.get(id)
    if (pending === undefined || id === undefined) {
      await client.answerCallbackQuery(query.id, 'this confirmation expired — run the command again').catch(() => undefined)
      const message = query.message
      if (message !== undefined) {
        await editCard(message.chat.id, message.message_id, '⌛ this confirmation expired — run the command again.')
      }
      return
    }
    if (pending.userId !== undefined && query.from?.id !== pending.userId) {
      await client.answerCallbackQuery(query.id, 'that confirmation belongs to someone else').catch(() => undefined)
      return
    }
    if (pending.adminOnly && !isAdmin(query.from?.id)) {
      await client.answerCallbackQuery(query.id, 'only the admin can do that').catch(() => undefined)
      return
    }
    if (Date.now() - pending.createdAt > CONFIRM_TTL_MS) {
      pendingConfirms.delete(id)
      await client.answerCallbackQuery(query.id, 'this confirmation expired').catch(() => undefined)
      await editCard(pending.chatId, pending.messageId, '⌛ this confirmation expired — run the command again.')
      return
    }
    if (action === 'cancel') {
      pendingConfirms.delete(id)
      await client.answerCallbackQuery(query.id, 'cancelled').catch(() => undefined)
      await editCard(pending.chatId, pending.messageId, 'cancelled — nothing changed.')
      return
    }
    pendingConfirms.delete(id)
    await client.answerCallbackQuery(query.id, 'working…').catch(() => undefined)
    try {
      const result = await pending.run()
      await editCard(pending.chatId, pending.messageId, result)
    } catch (error) {
      await editCard(
        pending.chatId,
        pending.messageId,
        `error: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const handleTrialButton = async (query: TgCallbackQuery): Promise<void> => {
    const parsed = parseTrialCallback(query.data)
    if (parsed === undefined) {
      await client.answerCallbackQuery(query.id, 'unknown action').catch(() => undefined)
      return
    }
    if (supervisor === undefined) {
      await client.answerCallbackQuery(query.id, 'no supervisor is configured').catch(() => undefined)
      await retireCallbackMessage(query, 'no supervisor is configured.')
      return
    }
    const status = await supervisorStatus()
    if (status === undefined || status.trial === null || status.trial.id !== parsed.trialId) {
      await client.answerCallbackQuery(query.id, 'this trial is no longer active').catch(() => undefined)
      await retireCallbackMessage(query, '⌛ this trial is no longer active.')
      return
    }
    if (status.trial.armed !== true) {
      // The connector is up but the runtime has not answered yet. The card is
      // not supposed to exist this early; refuse out loud instead of committing
      // a half-started state.
      await client.answerCallbackQuery(query.id, 'the new version is still starting — wait for the commit card').catch(() => undefined)
      return
    }

    if (parsed.action === 'commit') {
      // The toast and the card edit are Telegram calls: on a lossy link one of
      // them can stall for the client's whole 60 s timeout. The commit itself is
      // local and must not wait for either, or the trial can roll back under a
      // button that looks merely slow.
      void client.answerCallbackQuery(query.id, 'committing…').catch(() => undefined)
      try {
        await supervisor.commit()
      } catch (error) {
        await retireCallbackMessage(query, `commit failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      await retireCallbackMessage(query, '✅ committed — this state is the rollback point.')
      return
    }

    void client.answerCallbackQuery(query.id, 'rolling back…').catch(() => undefined)
    // edit first: the supervisor stops the runtime as soon as rollback starts
    await retireCallbackMessage(query, 'rolling back to the last committed state…')
    try {
      await supervisor.rollback('rollback from the trial message')
    } catch (error) {
      await retireCallbackMessage(query, `rollback failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Arm a restart the supervisor already started, announce it once, and confirm
   * a plain restart. Arming is also the health signal: if this never runs, the
   * supervisor rolls back after its boot grace instead of leaving a half-broken
   * runtime in place.
   */
  const announceTrial = async (): Promise<void> => {
    if (supervisor === undefined || bindings.controlChatId === undefined) return
    try {
      const status = await supervisor.status()
      const stored = bindings.trialMessage
      if (stored !== undefined && (status.trial === null || status.trial.id !== stored.trialId)) {
        await retireStoredTrialMessage('⌛ this trial ended.')
      }
      if (status.trial === null) {
        const event = status.lastEvent
        if (event?.kind === 'restart' && Date.now() - event.at < 5 * 60_000) {
          await sendTo(
            bindings.controlChatId,
            0,
            'back up after a plain restart — the current state is the rollback point.',
          )
        }
        return
      }
      if (status.trial.armed === true) {
        // A service restart inside the window: remind once, without pretending
        // a new trial just started.
        const armed = await supervisor.arm()
        if (typeof armed.deadline === 'number') {
          const label = status.lastEvent?.kind === 'update' ? '**update trial**' : 'trial'
          await sendTrialMessage(
            bindings.controlChatId,
            `${label} still open — rollback ${deadlineText(armed.deadline)}. Commit or roll back below.`,
            status.trial.id,
          )
        }
        return
      }
      // The connector starts before the runtime finishes loading. Arming is the
      // health signal, and the commit card is the user's cue that the new state
      // is actually ready; both wait for the web to answer.
      const ready = await waitForWebReady(90_000)
      if (!ready) {
        stderr('the web did not answer within 90s — leaving the trial to the supervisor')
        return
      }
      const armed = await supervisor.arm()
      if (armed.firstArm !== true) {
        if (typeof armed.deadline === 'number') {
          const label = status.lastEvent?.kind === 'update' ? '**update trial**' : 'trial'
          await sendTrialMessage(
            bindings.controlChatId,
            `${label} still open — rollback ${deadlineText(armed.deadline)}. Commit or roll back below.`,
            status.trial.id,
          )
        }
        return
      }
      const lines = [
        status.lastEvent?.kind === 'update'
          ? `**update trial** — connector ${connectorVersion()} is up and the web answers.`
          : `**trial running** — ${connectorVersion()} is up and the web answers.`,
        'commit it with the buttons below (or `/system confirm`), or put the previous state back with `/system rollback`.',
      ]
      if (typeof armed.deadline === 'number') {
        lines.push(`without confirmation it rolls back ${deadlineText(armed.deadline)}.`)
      }
      await sendTrialMessage(bindings.controlChatId, lines.join('\n'), status.trial.id)
    } catch (error) {
      stderr(`supervisor arm failed: ${String(error)}`)
    }
  }

  // --- plugin surface (profile-global, so it lives in the control chat) -----

  /** The bundle serving this chat: disabling or removing it here would cut the line. */
  const SELF_BUNDLE = 'dsh-telegram-connector'
  const PLUGIN_CONFIRM_TTL_MS = 10 * 60 * 1000

  interface PendingPluginAction {
    userId: number | undefined
    at: number
    action:
      | { kind: 'install'; spec: string; approvedBuilds?: string[] }
      | { kind: 'remove'; name: string }
      | { kind: 'bundle'; name: string; enabled: boolean }
  }

  let pendingPlugin: PendingPluginAction | undefined

  const PLUGIN_USAGE = [
    '**plugins** — the bundles of this profile',
    '',
    '`/plugins` — list them',
    '`/plugins info <name>` — details',
    '`/plugins add <spec>` — inspect, then confirm',
    '`/plugins enable <name>` · `/plugins disable <name>`',
    '`/plugins remove <name>` — uninstall (confirm)',
    '`/plugins confirm` · `/plugins cancel` · `/plugins approve`',
  ].join('\n')

  const pluginManager = (): PluginManagerService | undefined =>
    serviceOf<PluginManagerService>(ctx, 'pluginManager')

  interface PluginUpdaterService {
    version?: string
    update(request: { name: string; spec: string; chatId?: number; label?: string; announce?: boolean; previous?: string }): boolean
    busy(): boolean
  }

  /**
   * The stable updater is a separate bundle shipped inside this package. Install
   * it once into the profile (a path outside node_modules and outside this
   * package) so updating the connector never unloads the updater.
   */
  let updaterUpgrade: Promise<void> | undefined

  const ensurePluginUpdater = async (): Promise<PluginUpdaterService | undefined> => {
    const manager = pluginManager()
    if (manager === undefined) return undefined
    // The updater needs the supervisor; leave test/standalone contexts alone.
    if ((process.env.DSH_SUPERVISOR_URL ?? '').trim().length === 0
      || (process.env.DSH_SUPERVISOR_TOKEN ?? '').trim().length === 0) return undefined
    const home = (process.env.DSH_HOME ?? '').trim()
    if (home.length === 0) return undefined
    if (updaterUpgrade !== undefined) await updaterUpgrade.catch(() => undefined)
    const existing = serviceOf<PluginUpdaterService>(ctx, 'pluginUpdater')
    // Never upgrade the updater inside an update command: that is a second
    // HMR transaction while the first one may still be settling. The boot
    // upgrade below runs separately; an existing version is used as-is.
    if (existing !== undefined) return existing
    const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'updater')
    const target = join(home, 'plugins', 'dsh-plugin-updater')
    try {
      await cp(source, target, { recursive: true, force: true })
      const result = await manager.installBundle(target, { enabled: true, saveExact: true })
      if (result.application === 'failed' || result.application === 'cancelled') {
        stderr(`plugin updater install: ${result.application}`)
        return undefined
      }
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const service = serviceOf<PluginUpdaterService>(ctx, 'pluginUpdater')
        if (service !== undefined) return service
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      stderr('plugin updater did not register its service')
      return undefined
    } catch (error) {
      stderr(`cannot install the plugin updater: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Upgrade the installed updater outside any update command. This runs once
   * shortly after activation, when no HMR transaction is in flight; if HMR
   * refuses (a live connector reload used the single change), the old updater
   * stays and the connector's card fallback covers it until the next start.
   */
  const upgradePluginUpdater = async (): Promise<void> => {
    const manager = pluginManager()
    if (manager === undefined) return
    const home = (process.env.DSH_HOME ?? '').trim()
    if (home.length === 0) return
    const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'updater')
    const target = join(home, 'plugins', 'dsh-plugin-updater')
    let bundled = ''
    try {
      bundled = (JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as { version?: string }).version ?? ''
    } catch {
      return
    }
    const existing = serviceOf<PluginUpdaterService>(ctx, 'pluginUpdater')
    if (existing === undefined || existing.version === bundled) return
    await cp(source, target, { recursive: true, force: true })
    const removed = await manager.removeBundle('dsh-plugin-updater')
    if (removed.application === 'failed' || removed.application === 'cancelled') return
    await manager.installBundle(target, { enabled: true, saveExact: true })
  }

  const scheduleUpdaterUpgrade = (): void => {
    if (updaterUpgrade !== undefined) return
    if ((process.env.DSH_SUPERVISOR_URL ?? '').trim().length === 0
      || (process.env.DSH_SUPERVISOR_TOKEN ?? '').trim().length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 3000)
    })
    // A live connector replacement must not leave this timer behind to open an
    // HMR transaction inside the replacement.
    ctx.effect(() => () => {
      if (timer !== undefined) clearTimeout(timer)
    })
    updaterUpgrade = wait.then(() => upgradePluginUpdater())
    void updaterUpgrade.catch((error: unknown) => {
      stderr(`plugin updater upgrade skipped: ${String(error)}`)
    }).finally(() => {
      updaterUpgrade = undefined
    })
  }
  scheduleUpdaterUpgrade()


  const pluginBundles = async (): Promise<BundleInfo[] | undefined> => {
    const manager = pluginManager()
    if (manager === undefined) return undefined
    try {
      return await manager.listBundles()
    } catch (error) {
      stderr(`plugin manager list failed: ${String(error)}`)
      return undefined
    }
  }

  const noPluginManager = (message: TgMessage): Promise<void> =>
    reply(
      message,
      'this runtime exposes no **plugin manager** — the profile is not base-backed, or the manager is not mounted.',
    )

  const pluginList = async (message: TgMessage): Promise<void> => {
    const bundles = await pluginBundles()
    if (bundles === undefined) return noPluginManager(message)
    return reply(message, describeBundleList(bundles))
  }

  const findBundle = async (needle: string): Promise<BundleInfo | undefined> => {
    const query = needle.trim().toLowerCase()
    if (query.length === 0) return undefined
    const bundles = (await pluginBundles()) ?? []
    return (
      bundles.find((bundle) => bundle.name.toLowerCase() === query) ??
      bundles.find((bundle) => bundle.name.toLowerCase().endsWith(`/${query}`)) ??
      bundles.find((bundle) => (localized(bundle.meta?.title) ?? '').toLowerCase() === query) ??
      bundles.find((bundle) => bundle.name.toLowerCase().includes(query))
    )
  }

  const pluginInfo = async (message: TgMessage, name: string): Promise<void> => {
    const bundle = await findBundle(name)
    if (bundle === undefined) return reply(message, `no bundle matching \`${name}\` — \`/plugins\` lists them.`)
    return reply(message, describeBundle(bundle))
  }

  const pluginFooter = (): string => 'press **Confirm** below, or send `/plugins confirm` · `/plugins cancel` to drop it.'

  /** The plugin preview uses the same card component as every other action. */
  const confirmPlugin = (message: TgMessage, text: string, label: string): Promise<void> =>
    askConfirm(message, `${text}\n\n${pluginFooter()}`, label, async () => {
      if (pendingPlugin === undefined) return 'nothing is waiting — start again.'
      await runPendingPlugin(message)
      return 'plugin confirmation submitted — the result follows.'
    })

  /**
   * What a confirmation will cost. Without HMR a bundle change only lands on a
   * restart, so saying that before the button is pressed is the difference
   * between a surprise and a plan.
   */
  const restartPreview = async (): Promise<string> => {
    if (supervisor === undefined) {
      return 'this changes the profile on disk; a restart from the host is needed to load it.'
    }
    const status = await supervisorStatus()
    const minutes = Math.round((status?.trialSeconds ?? 300) / 60)
    if (serviceOf<unknown>(ctx, 'hmr') !== undefined) {
      return `HMR applies this live, and the change opens a trial: you then have ${minutes} minutes to \`/system confirm\` it, or it rolls back automatically.`
    }
    return `this runtime has no HMR: confirming **restarts** it into a trial. You then have ${minutes} minutes to \`/system confirm\` the new state, or it rolls back automatically.`
  }

  /**
   * Report a bundle mutation and settle its rollback window. A live change
   * keeps the trial opened before the operation; one that needs a restart drops
   * that trial and opens a fresh one around the restart.
   */
  const finishPluginChange = async (
    message: TgMessage,
    result: ChangeResult,
    pastTense: string,
    liveTrial?: { id: string; deadline: number | null },
    trial = true,
  ): Promise<void> => {
    const text = describeChange(result, pastTense)
    const restartBound = result.application === 'restart-required' && supervisor !== undefined
    if (restartBound) await replyNow(message, text)
    else await reply(message, text)

    const kept = liveTrial !== undefined && supervisor !== undefined
      && (result.application === 'applied' || result.application === 'overridden')
    if (kept && liveTrial !== undefined && bindings.controlChatId !== undefined) {
      const lines = [
        '**trial running** — the change is live.',
        'commit it with the buttons below (or `/system confirm`), or put the previous state back with `/system rollback`.',
      ]
      if (typeof liveTrial.deadline === 'number') {
        lines.push(`without confirmation it rolls back ${deadlineText(liveTrial.deadline)}.`)
      }
      await sendTrialMessage(bindings.controlChatId, lines.join('\n'), liveTrial.id)
      return
    }

    if (liveTrial !== undefined && supervisor !== undefined) {
      await supervisor.abandonTrial().catch((error: unknown) => {
        stderr(`abandon trial failed: ${String(error)}`)
      })
    }

    if (result.application !== 'restart-required') return
    if (supervisor === undefined) {
      await reply(message, 'restart the runtime from the host to load the change — this runtime has no supervisor.')
      return
    }
    try {
      await replyNow(
        message,
        trial
          ? 'restarting into a **trial** — the bot will be right back, then `/system confirm` or `/system rollback`.'
          : 'restarting — no trial; the new state becomes the rollback point.',
      )
      await flushOffset()
      await supervisor.restart(trial)
    } catch (error) {
      await reply(
        message,
        `the change is saved, but the restart did not start: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * Move an installed bundle to a newer tag through the host's plugin manager.
   *
   * The manager cannot install a git package over an already-installed one, so
   * an update is remove-then-install. A trial opened before the removal covers
   * both steps; when the install fails, the previous spec is put back at once
   * rather than leaving the profile without the plugin until the deadline.
   */
  const waitForTrial = async (timeoutMs: number): Promise<{ id: string; deadline: number | null } | undefined> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const status = await supervisor?.status().catch(() => undefined)
      if (status?.trial !== undefined && status.trial !== null) {
        return { id: status.trial.id, deadline: status.trial.deadline }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return undefined
  }

  /**
   * Move an installed bundle to a newer tag.
   *
   * One path: the stable updater performs remove + install under its HMR
   * trial. If it is unavailable, restart through the supervisor instead of
   * running a second in-process HMR transaction. The connector itself is just
   * another target, announced by its reloaded instance.
   */
  const updateManagedPlugin = async (
    message: TgMessage,
    name: string,
    noTrial: boolean,
    explicit?: string,
  ): Promise<void> => {
    const manager = pluginManager()
    if (manager === undefined) return noPluginManager(message)
    const bundle = await findBundle(name)
    if (bundle === undefined) {
      return reply(message, `no bundle matching \`${name}\` — \`/plugins\` lists them.`)
    }
    if (bundle.name === SELF_BUNDLE) return updateConnector(message, noTrial, explicit)
    if (bundle.source === undefined || bundle.source.length === 0) {
      return reply(
        message,
        `\`${bundle.name}\` has no recorded source — it came from the installation or a linked path. Update it from the host.`,
      )
    }
    if (bundle.update === 'git') {
      return reply(
        message,
        `\`${bundle.name}\` is installed from a pinned Git source. Move it to another commit from the Plugins page, or remove it and \`/plugins add <new-git-spec>\`. Automatic npm version lookup does not apply.`,
      )
    }
    const lookup = await resolveRelease(bundle.source, explicit === undefined ? {} : { explicit })
    if (lookup.release === undefined) {
      return reply(message, `**cannot update \`${bundle.name}\`** — ${lookup.problem ?? 'no release found.'}`)
    }
    const release = lookup.release
    const current = bundle.version
    if (current !== undefined) {
      const order = compareVersions(release.version, current)
      if (order < 0) {
        return reply(
          message,
          `\`${bundle.name}\` is ${current}; ${release.tag} is older — rollback is a separate operation.`,
        )
      }
      if (order === 0) {
        return reply(message, `\`${bundle.name}\` is current (${current}); ${release.tag} is the newest version.`)
      }
    }

    if (!noTrial) {
      const updater = await ensurePluginUpdater()
      if (updater !== undefined && bundle.name !== SELF_BUNDLE
        && compareVersions(updater.version ?? '0.0.0', '0.2.1') < 0) {
        return reply(
          message,
          'the plugin updater is still the older build — restart dsh once so it can finish upgrading, then retry this update.',
        )
      }
      if (updater !== undefined && updater.update({
        name: bundle.name,
        spec: release.spec,
        chatId: message.chat.id,
        label: `${bundle.name} ${current ?? ''} → ${release.version}`,
        announce: true,
        previous: bundle.source,
      })) {
        // An older updater (0.1.x) cannot post the non-connector card. The
        // connector is still up for this target, so it announces the trial
        // itself; 0.2.x posts and the connector stays quiet.
        if (updater.version === undefined) {
          const trial = await waitForTrial(3000)
          if (trial !== undefined) {
            await sendTrialMessage(
              message.chat.id,
              `**updated** \`${bundle.name}\` ${current ?? ''} → ${release.version}.\n\ncommit it with the buttons below (or \`/system confirm\`), or put the previous state back with \`/system rollback\`.`,
              trial.id,
            )
          }
        }
        return
      }
    }
    if (supervisor === undefined) {
      // Standalone/test contexts have no supervisor and therefore no trial:
      // fall back to the plugin manager's own remove + install.
      try {
        await reply(message, `updating \`${bundle.name}\` ${current ?? ''} → ${release.version}…`)
        const removed = await manager.removeBundle(bundle.name)
        if (removed.application === 'failed' || removed.application === 'cancelled') {
          return reply(message, describeChange(removed, 'remove'))
        }
        const installed = await manager.installBundle(release.spec, { enabled: bundle.enabled })
        if (installed.application === 'failed' || installed.application === 'cancelled') {
          await manager.installBundle(bundle.source, { enabled: bundle.enabled }).catch(() => undefined)
          return reply(message, describeChange(installed, 'update'))
        }
        return reply(message, `updated \`${bundle.name}\` to ${release.version}.`)
      } catch (error) {
        return reply(message, `error: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return reply(
      message,
      'the plugin updater is unavailable — update this plugin from the Web UI (Plugins) or the host.',
    )
  }

  const beginPluginInstall = async (message: TgMessage, spec: string): Promise<void> => {
    const manager = pluginManager()
    if (manager === undefined) return noPluginManager(message)
    if (spec.length === 0) return reply(message, 'usage: `/plugins add <name|git-url|github:owner/repo|path|tarball>`')
    void client.setTyping(message.chat.id)
    let inspection: Inspection
    try {
      inspection = await manager.inspect(spec)
    } catch (error) {
      return reply(message, `error: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (inspection.status === 'refused') return reply(message, describeInspection(inspection))
    if (inspection.bundle === false) {
      return reply(
        message,
        `\`${inspection.name ?? spec}\` declares no DSH bundle patch — installing it would not add a plugin.`,
      )
    }
    pendingPlugin = { userId: message.from?.id, at: Date.now(), action: { kind: 'install', spec } }
    return confirmPlugin(
      message,
      [
        describeInspection(inspection),
        '',
        'a plugin runs with this runtime\'s permissions: its install scripts and its code execute on the host.',
        '',
        await restartPreview(),
      ].join('\n'),
      'Install plugin',
    )
  }

  const beginPluginRemove = async (message: TgMessage, name: string): Promise<void> => {
    const bundle = await findBundle(name)
    if (bundle === undefined) return reply(message, `no bundle matching \`${name}\` — \`/plugins\` lists them.`)
    if (bundle.name === SELF_BUNDLE) {
      return reply(
        message,
        'that is the connector serving this chat — removing it here would cut the line. Do it from the host.',
      )
    }
    if (bundle.removable === false) {
      const reason = bundle.readOnlyReason === undefined ? '' : ` (${bundle.readOnlyReason})`
      return reply(message, `\`${bundle.name}\` cannot be removed from here${reason}.`)
    }
    pendingPlugin = { userId: message.from?.id, at: Date.now(), action: { kind: 'remove', name: bundle.name } }
    return confirmPlugin(
      message,
      [
        `**remove** \`${bundle.name}\`${bundle.version === undefined ? '' : ` ${bundle.version}`}`,
        '',
        'the package leaves this profile and its rows stop running. Files and configuration it wrote stay.',
        '',
        await restartPreview(),
      ].join('\n'),
      'Remove plugin',
    )
  }

  const runPendingPlugin = async (message: TgMessage): Promise<void> => {
    const pending = pendingPlugin
    if (pending === undefined) return reply(message, 'nothing is waiting for confirmation.')
    if (pending.userId !== undefined && message.from?.id !== pending.userId) {
      return reply(message, 'that confirmation belongs to someone else — ask them, or start again.')
    }
    pendingPlugin = undefined
    if (Date.now() - pending.at > PLUGIN_CONFIRM_TTL_MS) {
      return reply(message, 'that confirmation expired — start again.')
    }
    const manager = pluginManager()
    if (manager === undefined) return noPluginManager(message)

    // Open the window before the change, not after: a live reload that crashes
    // the process must already be covered by a trial.
    let liveTrial: { id: string; deadline: number | null } | undefined
    if (supervisor !== undefined) {
      try {
        const opened = await supervisor.openTrial()
        if (opened.trial === undefined) throw new Error('the supervisor returned no trial')
        liveTrial = { id: opened.trial.id, deadline: opened.trial.deadline }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return reply(message, `cannot open a rollback window (${detail}) — nothing was changed.`)
      }
    }

    const action = pending.action
    try {
      if (action.kind === 'install') {
        void client.setTyping(message.chat.id)
        await reply(message, `installing \`${action.spec}\` — pnpm may take a minute.`)
        const options = action.approvedBuilds === undefined
          ? undefined
          : { approvedBuilds: action.approvedBuilds }
        const result = await manager.installBundle(action.spec, options)
        await finishPluginChange(message, result, 'installed', liveTrial)

        // pnpm 11 blocks dependency scripts until someone names them; keep the
        // request alive so `/plugins approve` can retry this exact spec
        if (
          result.application === 'failed' &&
          action.approvedBuilds === undefined &&
          result.pendingBuilds !== undefined &&
          result.pendingBuilds.length > 0
        ) {
          pendingPlugin = {
            userId: pending.userId,
            at: Date.now(),
            action: { kind: 'install', spec: action.spec, approvedBuilds: result.pendingBuilds },
          }
          await reply(
            message,
            [
              'these dependencies want to run install scripts:',
              result.pendingBuilds.map((name) => `· \`${name}\``).join('\n'),
              '',
              'they run with the host user\'s permissions. `/plugins approve` allows exactly these and retries; `/plugins cancel` drops it.',
            ].join('\n'),
          )
        }
        return
      }

      if (action.kind === 'bundle') {
        const result = await manager.setBundleEnabled(action.name, action.enabled)
        await finishPluginChange(message, result, action.enabled ? 'enabled' : 'disabled', liveTrial)
        return
      }

      const result = await manager.removeBundle(action.name)
      await finishPluginChange(message, result, 'removed', liveTrial)
    } catch (error) {
      if (liveTrial !== undefined) {
        await supervisor?.abandonTrial().catch((abandonError: unknown) => {
          stderr(`abandon trial failed: ${String(abandonError)}`)
        })
      }
      await reply(message, `error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const beginPluginBundle = async (message: TgMessage, name: string, enabled: boolean): Promise<void> => {
    const manager = pluginManager()
    if (manager === undefined) return noPluginManager(message)
    const bundle = await findBundle(name)
    if (bundle === undefined) return reply(message, `no bundle matching \`${name}\` — \`/plugins\` lists them.`)
    if (!enabled && bundle.name === SELF_BUNDLE) {
      return reply(
        message,
        'that is the connector serving this chat — disabling it here would cut the line. Do it from the host.',
      )
    }
    if (bundle.enabled === enabled) {
      return reply(message, `\`${bundle.name}\` is already ${enabled ? 'enabled' : 'disabled'}.`)
    }
    pendingPlugin = {
      userId: message.from?.id,
      at: Date.now(),
      action: { kind: 'bundle', name: bundle.name, enabled },
    }
    return confirmPlugin(
      message,
      [
        `**${enabled ? 'enable' : 'disable'}** \`${bundle.name}\`${bundle.version === undefined ? '' : ` ${bundle.version}`}`,
        '',
        enabled
          ? 'the bundle\'s rows are added to the runtime.'
          : 'the bundle\'s rows stop running; the package stays installed.',
        '',
        await restartPreview(),
      ].join('\n'),
      enabled ? 'Enable plugin' : 'Disable plugin',
    )
  }

  const handlePlugin = async (message: TgMessage, rest: readonly string[]): Promise<void> => {
    const [sub = '', ...tail] = rest
    const argument = tail.join(' ').trim()
    // Listing and inspecting are read-only; add/remove/enable/disable/confirm
    // change what every session can do.
    if (!['list', 'info', ''].includes(sub) && !requireAdmin(message)) return
    switch (sub) {
      case 'list':
        return pluginList(message)
      case 'info':
        return argument.length === 0 ? reply(message, 'usage: `/plugins info <name>`') : pluginInfo(message, argument)
      case 'add':
      case 'install':
        return beginPluginInstall(message, argument)
      case 'remove':
      case 'rm':
      case 'del':
        return argument.length === 0 ? reply(message, 'usage: `/plugins remove <name>`') : beginPluginRemove(message, argument)
      case 'enable':
        return argument.length === 0 ? reply(message, 'usage: `/plugins enable <name>`') : beginPluginBundle(message, argument, true)
      case 'disable':
        return argument.length === 0 ? reply(message, 'usage: `/plugins disable <name>`') : beginPluginBundle(message, argument, false)
      case 'confirm':
        return runPendingPlugin(message)
      case 'cancel':
        pendingPlugin = undefined
        return reply(message, 'dropped — nothing changed.')
      case 'approve':
        if (
          pendingPlugin === undefined ||
          pendingPlugin.action.kind !== 'install' ||
          pendingPlugin.action.approvedBuilds === undefined
        ) {
          return reply(message, 'no blocked build scripts are waiting — start with `/plugins add <spec>`.')
        }
        return runPendingPlugin(message)
      case '':
        return pluginList(message)
      default:
        return reply(message, PLUGIN_USAGE)
    }
  }

  // --- topic helpers -------------------------------------------------------

  interface TopicCreation {
    threadId?: number
    error?: string
  }

  /** Telegram's own explanation, not a generic guess: the bot may have to show it. */
  const topicFailureText = (error: unknown): string => {
    if (error instanceof TelegramApiError) {
      return error.description.length === 0 ? `Telegram error ${String(error.errorCode ?? '')}` : error.description
    }
    return error instanceof Error ? error.message : String(error)
  }

  const noteTopicFailure = (error: unknown, action: string): void => {
    logger.warn(`dsh-telegram-connector: cannot ${action}: ${topicFailureText(error)}`)
  }

  const createTopic = async (
    chatId: number,
    title: string,
    rethrowRateLimit = false,
  ): Promise<TopicCreation> => {
    try {
      const topic = await client.createForumTopic(chatId, truncate(title, 128))
      return { threadId: topic.message_thread_id }
    } catch (error) {
      // /sync retries 429s itself; every other caller degrades as before.
      if (rethrowRateLimit && error instanceof TelegramApiError && error.errorCode === 429) throw error
      noteTopicFailure(error, 'create a topic')
      return { error: topicFailureText(error) }
    }
  }

  const renameTopic = async (chatId: number, threadId: number, title: string): Promise<void> => {
    try {
      await client.editForumTopic(chatId, threadId, truncate(title, 128))
    } catch (error) {
      noteTopicFailure(error, 'rename a topic')
    }
  }

  const deleteTopic = async (chatId: number, threadId: number): Promise<void> => {
    try {
      await client.deleteForumTopic(chatId, threadId)
    } catch (error) {
      noteTopicFailure(error, 'delete a topic')
    }
  }

  const closeTopic = async (chatId: number, threadId: number): Promise<void> => {
    try {
      await client.closeForumTopic(chatId, threadId)
    } catch (error) {
      noteTopicFailure(error, 'close a topic')
    }
  }

  const groupTitle = async (chatId: number, title: string): Promise<void> => {
    try {
      await client.setChatTitle(chatId, title)
    } catch (error) {
      // a group where the bot cannot change info is not fatal
      logger.warn(`dsh-telegram-connector: setChatTitle failed: ${String(error)}`)
    }
  }

  // --- streaming -----------------------------------------------------------

  const runtimeKey = (chatId: number, threadId: number): string => `${chatId}:${threadId}`

  /** The sink for a bound topic, created on demand for a session driven elsewhere. */
  /** Hand a topic back to the mirror: drop the agent whose handle is gone. */
  const releaseAgent = (runtime: TopicRuntime): void => {
    const dispose = runtime.dispose
    runtime.agent = undefined
    runtime.dispose = undefined
    runtime.foreign = true
    if (dispose !== undefined) void dispose().catch((error: unknown) => stderr(`release agent failed: ${String(error)}`))
  }

  const sinkForBinding = (chatId: number, threadId: number, workspace: WorkspaceBinding, session: SessionBinding): TopicRuntime => {
    const key = runtimeKey(chatId, threadId)
    const existing = runtimes.get(key)
    if (existing !== undefined) return existing
    const created: TopicRuntime = {
      chatId,
      threadId,
      workspace,
      session,
      mirror: true,
      buffer: '',
      parts: [],
      partRich: [],
      reactionParts: new Map(),
      process: [],
    }
    runtimes.set(key, created)
    return created
  }

  const runtimeFor = (message: TgMessage, workspace: WorkspaceBinding, session: SessionBinding): TopicRuntime => {
    const threadId = message.message_thread_id ?? 0
    const key = runtimeKey(message.chat.id, threadId)
    const existing = runtimes.get(key)
    if (existing !== undefined) return existing
    const created: TopicRuntime = {
      chatId: message.chat.id,
      threadId,
      workspace,
      session,
      buffer: '',
      parts: [],
      partRich: [],
      reactionParts: new Map(),
      process: [],
    }
    runtimes.set(key, created)
    return created
  }

  /**
   * Who holds a session's write handle, as far as this process can tell.
   *
   * Three answers, because they need different advice:
   *
   *   topic   — another topic of this bot resumed it; no restart helps, the
   *             user should send there (or /forget this binding).
   *   client  — a live agent in this runtime that no topic claims: a web UI
   *             tab, or a handle an earlier failure leaked. A restart clears it.
   *   process — nothing in this runtime holds it, so a second runtime over the
   *             same data directory does (a second checkout). A
   *             restart of this one changes nothing.
   */
  const holderOf = (sessionId: string, ownThreadId: number): { kind: 'topic' | 'client' | 'process'; threadId?: number } => {
    const live = agents.get(SessionId(sessionId))
    // Nothing live in this process. That is either a web UI handle this accessor
    // cannot see or a second runtime over the same data directory; the instance
    // marker is the only thing that can tell them apart.
    if (live === undefined) return anotherRuntime() === undefined ? { kind: 'client' } : { kind: 'process' }
    for (const candidate of runtimes.values()) {
      if (candidate.agent !== live) continue
      if (candidate.session.sessionId !== sessionId) continue
      // This topic's own runtime: the handle is live but not usable here, which
      // is the same situation as a web tab (only a restart releases it).
      if (candidate.threadId === ownThreadId) return { kind: 'client' }
      return { kind: 'topic', threadId: candidate.threadId }
    }
    return { kind: 'client' }
  }

  /** The sentence to show, whether "Take over" can deliver, and why. */
  const ownershipDiagnosis = (
    sessionId: string,
    ownThreadId: number,
  ): { kind: 'topic' | 'client' | 'process'; message: string; takeover: boolean } => {
    const holder = holderOf(sessionId, ownThreadId)
    if (holder.kind === 'topic' && holder.threadId !== undefined) {
      return { kind: 'topic', message: heldByAnotherTopic(holder.threadId), takeover: false }
    }
    if (holder.kind === 'process') return { kind: 'process', message: HELD_BY_OTHER_RUNTIME, takeover: false }
    return { kind: 'client', message: OWNERSHIP_HINT, takeover: true }
  }

  /** Send one streamed chunk, preferring Telegram's native rich Markdown. */
  const sendStreamChunk = async (
    bot: BotHandle,
    runtime: TopicRuntime,
    chunk: string,
    index: number,
  ): Promise<TgMessage> => {
    if (runtime.richMode !== 'html') {
      try {
        const sent = await bot.client.sendRichMessage(runtime.chatId, toRichMarkdown(chunk), {
          threadId: runtime.threadId,
        })
        runtime.richMode = 'rich'
        runtime.partRich[index] = true
        return sent
      } catch (error) {
        if (!isRichRejected(error)) throw error
        runtime.richMode = 'html'
        logger.warn(`dsh-telegram-connector: rich messages rejected; using HTML: ${String(error)}`)
      }
    }
    const sent = await sendChunkVia(bot, runtime.chatId, runtime.threadId, chunk)
    runtime.partRich[index] = false
    return sent
  }

  /** Edit a streamed chunk in the mode it was sent in, with a plain-text last resort. */
  const editStreamChunk = async (
    bot: BotHandle,
    runtime: TopicRuntime,
    messageId: number,
    chunk: string,
    index: number,
  ): Promise<void> => {
    if (runtime.richMode !== 'html' && runtime.partRich[index] !== false) {
      try {
        await botPool.waitEdit(bot, runtime.chatId)
        await bot.client.editRichMessageText(runtime.chatId, messageId, toRichMarkdown(chunk))
        runtime.partRich[index] = true
        return
      } catch (error) {
        if (!isRichRejected(error)) throw error
        runtime.richMode = 'html'
        runtime.partRich[index] = false
        logger.warn(`dsh-telegram-connector: rich edit rejected; using HTML: ${String(error)}`)
      }
    }

    await botPool.waitEdit(bot, runtime.chatId)
    try {
      await bot.client.editMessageText(runtime.chatId, messageId, toTelegramHtml(chunk), { parseMode: 'HTML' })
    } catch (error) {
      if (error instanceof TelegramApiError && error.errorCode === 400) {
        await bot.client.editMessageText(runtime.chatId, messageId, toPlainText(chunk))
        return
      }
      throw error
    }
  }

  const isNotModified = (error: unknown): boolean =>
    error instanceof TelegramApiError && /message is not modified/i.test(error.description)

  /** One line that says what Telegram refused, for the log and the user. */
  const describeSendError = (error: unknown): string =>
    error instanceof TelegramApiError ? `${String(error.errorCode)} ${error.description}` : String(error)

  const flushNow = async (runtime: TopicRuntime): Promise<void> => {
    const text = runtime.buffer
    if (text.trim().length === 0) return
    if (runtime.lastFlushed === text) return
    if (runtime.gate !== undefined) {
      // A mirrored prompt is still on its way: deliver it first.
      const gate = runtime.gate
      runtime.gate = undefined
      await gate
    }
    if (runtime.bot === undefined) {
      const bot = await botPool.reserve(runtime.chatId)
      if (bot === undefined) {
        logger.warn('dsh-telegram-connector: no bot is available to send this reply')
        return
      }
      runtime.bot = bot
    }
    const bot = runtime.bot
    const chunks = splitMessage(text)
    let failed = false
    for (const [index, chunk] of chunks.entries()) {
      const existing = runtime.parts[index]
      try {
        if (existing === undefined) {
          const sent = await sendStreamChunk(bot, runtime, chunk, index)
          runtime.parts[index] = sent.message_id
          markStreamingReaction(runtime, bot, sent.message_id)
          if (index === 0 && runtime.pendingTurnId !== undefined) {
            const id = runtime.pendingTurnId
            runtime.pendingTurnId = undefined
            void bridge.completeTurn(id)
          }
        } else {
          await editStreamChunk(bot, runtime, existing, chunk, index)
        }
      } catch (error) {
        // A reply is never dropped silently. Rich/HTML parsing is the usual
        // reason Telegram refuses text a user can read, so retry the chunk as
        // plain text before giving up, and say so if even that fails.
        if (isNotModified(error)) continue
        logger.warn(`dsh-telegram-connector: reply chunk ${String(index + 1)}/${String(chunks.length)} failed: ${describeSendError(error)}`)
        try {
          if (existing === undefined) {
            const sent = await sendChunkVia(bot, runtime.chatId, runtime.threadId, chunk)
            runtime.parts[index] = sent.message_id
            runtime.partRich[index] = false
          } else {
            await bot.client.editMessageText(runtime.chatId, existing, toPlainText(chunk))
            runtime.partRich[index] = false
          }
        } catch (retryError) {
          logger.warn(`dsh-telegram-connector: reply chunk ${String(index + 1)}/${String(chunks.length)} lost: ${describeSendError(retryError)}`)
          failed = true
        }
      }
    }
    if (!failed) {
      runtime.lastFlushed = text
      return
    }
    // Say it where the user is looking, at most once per ten minutes per topic.
    if (Date.now() - (runtime.lastLossNotice ?? 0) > 600_000) {
      runtime.lastLossNotice = Date.now()
      void sendTo(
        runtime.chatId,
        runtime.threadId,
        'Part of this reply could not be delivered — Telegram refused it. The full text is in the session.',
      )
    }
  }

  /** A timer and a turn end must never send the same chunk twice. */
  const flush = (runtime: TopicRuntime): Promise<void> => {
    runtime.flushChain = (runtime.flushChain ?? Promise.resolve())
      .then(() => flushNow(runtime))
      .catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: flush failed: ${String(error)}`)
      })
    return runtime.flushChain
  }

  const scheduleFlush = (runtime: TopicRuntime): void => {
    if (runtime.flushTimer !== undefined) return
    runtime.flushTimer = setTimeout(() => {
      runtime.flushTimer = undefined
      void flush(runtime)
    }, editIntervalMs)
  }

  /** Flush the tail of a turn and retire the streaming reaction. */
  const finishStream = async (runtime: TopicRuntime): Promise<void> => {
    if (runtime.flushTimer !== undefined) {
      clearTimeout(runtime.flushTimer)
      runtime.flushTimer = undefined
    }
    await flush(runtime)
    await clearStreamReactions(runtime)
  }

  const processMode = (): 'off' | 'summary' | 'live' => config.processMode ?? 'live'

  const sendProcessSummary = async (
    chatId: number,
    threadId: number,
    items: readonly ProcessItem[],
    heading?: string,
  ): Promise<void> => {
    if (items.length === 0) return
    const options = heading === undefined ? {} : { heading }
    try {
      if (botPool.isBlocked(botPool.main, chatId)) {
        await sendTo(chatId, threadId, formatProcessSummaryText(items, options))
        return
      }
      await botPool.takeMain(chatId)
      await botPool.main.client.sendRichMessage(chatId, formatProcessSummary(items, options), { threadId })
    } catch (error) {
      if (!isRichRejected(error)) logger.warn(`dsh-telegram-connector: process summary failed: ${String(error)}`)
      await sendTo(chatId, threadId, formatProcessSummaryText(items, options))
    }
  }

  const rememberProcessCard = (state: ProcessCardState): void => {
    if (state.messageId === undefined) return
    bindings.processCards = {
      ...(bindings.processCards ?? {}),
      [state.sessionId]: {
        chatId: state.chatId,
        threadId: state.threadId,
        messageId: state.messageId,
        rich: state.rich,
      },
    }
    void persist()
  }

  const forgetProcessCard = (sessionId: string): void => {
    if (bindings.processCards?.[sessionId] === undefined) return
    delete bindings.processCards[sessionId]
    void persist()
  }

  const sendProcessCardNow = async (
    state: ProcessCardState,
    markdown: string,
    plain: string,
  ): Promise<void> => {
    if (botPool.isBlocked(botPool.main, state.chatId)) {
      throw new Error('the main bot is rate-limited in this chat')
    }
    await botPool.takeMain(state.chatId)
    try {
      const sent = await botPool.main.client.sendRichMessage(state.chatId, markdown, { threadId: state.threadId })
      state.messageId = sent.message_id
      state.rich = true
    } catch (error) {
      if (!isRichRejected(error)) throw error
      const sent = await botPool.main.client.sendMessage(state.chatId, toTelegramHtml(plain), {
        threadId: state.threadId,
        parseMode: 'HTML',
      })
      state.messageId = sent.message_id
      state.rich = false
    }
    rememberProcessCard(state)
  }

  const editProcessCardNow = async (
    state: ProcessCardState,
    markdown: string,
    plain: string,
  ): Promise<void> => {
    if (state.messageId === undefined) {
      await sendProcessCardNow(state, markdown, plain)
      return
    }
    await botPool.waitEdit(botPool.main, state.chatId)
    if (state.rich) {
      try {
        await botPool.main.client.editRichMessageText(state.chatId, state.messageId, markdown)
        return
      } catch (error) {
        if (error instanceof TelegramApiError && isNotModified(error)) return
        if (!isRichRejected(error)) throw error
        state.rich = false
      }
    }
    try {
      await botPool.main.client.editMessageText(state.chatId, state.messageId, toTelegramHtml(plain), {
        parseMode: 'HTML',
      })
    } catch (error) {
      if (error instanceof TelegramApiError && isNotModified(error)) return
      if (error instanceof TelegramApiError && error.errorCode === 400) {
        await botPool.main.client.editMessageText(state.chatId, state.messageId, plain)
        return
      }
      throw error
    }
  }

  const updateProcessCard = (
    state: ProcessCardState,
    items: readonly ProcessItem[],
    final: boolean,
    heading?: string,
  ): Promise<void> => {
    if (items.length === 0) return Promise.resolve()
    state.lastTouched = Date.now()
    const options = heading === undefined ? {} : { heading }
    const markdown = final ? formatProcessSummary(items, options) : formatLiveProcess(items)
    const plain = final ? formatProcessSummaryText(items, options) : formatLiveProcess(items)
    state.chain = state.chain
      .then(async () => {
        state.lastTouched = Date.now()
        await editProcessCardNow(state, markdown, plain)
      })
      .catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: process card failed: ${String(error)}`)
      })
    return state.chain
  }

  const scheduleProcessCard = (state: ProcessCardState, items: readonly ProcessItem[]): void => {
    if (state.timer !== undefined || items.length === 0) return
    state.timer = setTimeout(() => {
      state.timer = undefined
      void updateProcessCard(state, items, false)
    }, editIntervalMs)
  }

  const finalizeProcessCard = async (
    state: ProcessCardState,
    items: readonly ProcessItem[],
    heading?: string,
  ): Promise<void> => {
    if (state.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    await updateProcessCard(state, items, true, heading)
    forgetProcessCard(state.sessionId)
  }

  /** Close every live card left in bindings, e.g. after a restart or on stop. */
  const closeAllProcessCards = async (text: string): Promise<void> => {
    const entries = Object.entries(bindings.processCards ?? {})
    if (entries.length === 0) return
    for (const [sessionId, ref] of entries) {
      let closed = false
      try {
        if (botPool.isBlocked(botPool.main, ref.chatId)) {
          logger.warn(`dsh-telegram-connector: process card ${sessionId} left open; the main bot is rate-limited in that chat`)
          continue
        }
        await botPool.takeMain(ref.chatId)
        await botPool.waitEdit(botPool.main, ref.chatId)
        if (ref.rich) {
          try {
            await botPool.main.client.editRichMessageText(ref.chatId, ref.messageId, text)
            closed = true
          } catch (error) {
            if (!isRichRejected(error) && !(error instanceof TelegramApiError && error.errorCode === 400)) throw error
          }
        }
        if (!closed) {
          await botPool.main.client.editMessageText(ref.chatId, ref.messageId, text)
          closed = true
        }
      } catch (error) {
        if (!(error instanceof TelegramApiError && error.errorCode === 400)) {
          logger.warn(`dsh-telegram-connector: cannot close process card ${sessionId}: ${String(error)}`)
        } else {
          closed = true
        }
      }
      if (closed) delete bindings.processCards?.[sessionId]
    }
    await persist()
  }

  const processCardFor = (runtime: TopicRuntime): ProcessCardState => {
    const existing = runtime.processCard
    if (existing !== undefined) return existing
    const created: ProcessCardState = {
      chatId: runtime.chatId,
      threadId: runtime.threadId,
      sessionId: runtime.session.sessionId,
      rich: true,
      chain: Promise.resolve(),
      lastTouched: Date.now(),
    }
    runtime.processCard = created
    return created
  }

  const beginProcessTurn = (runtime: TopicRuntime): void => {
    const previous = runtime.processCard
    const previousItems = runtime.process
    if (previous !== undefined) {
      if (previous.timer !== undefined) clearTimeout(previous.timer)
      if (previousItems.length > 0) {
        void finalizeProcessCard(previous, previousItems, 'Process interrupted')
      } else {
        forgetProcessCard(previous.sessionId)
      }
    }
    runtime.process = []
    runtime.processActive = true
    runtime.processCard = undefined
  }

  const recordProcessItem = (runtime: TopicRuntime, item: ProcessItem): void => {
    if (runtime.processActive !== true) return
    const index = runtime.process.findIndex((candidate) => candidate.id === item.id)
    if (index === -1) runtime.process.push(item)
    else runtime.process[index] = item
    if (processMode() === 'live') scheduleProcessCard(processCardFor(runtime), runtime.process)
  }

  const completeProcessItem = (
    runtime: TopicRuntime,
    id: string,
    status: 'done' | 'error',
    detail?: string,
  ): void => {
    if (runtime.processActive !== true) return
    const index = runtime.process.findIndex((candidate) => candidate.id === id)
    if (index === -1) return
    const current = runtime.process[index]
    if (current === undefined) return
    runtime.process[index] = { ...current, status, ...(detail === undefined ? {} : { detail }) }
    if (processMode() === 'live') scheduleProcessCard(processCardFor(runtime), runtime.process)
  }

  const finishProcessTurn = async (
    runtime: TopicRuntime,
    heading?: string,
  ): Promise<void> => {
    const active = runtime.processActive === true
    runtime.processActive = false
    const items = runtime.process
    const card = runtime.processCard
    runtime.process = []
    runtime.processCard = undefined
    if (!active || items.length === 0 || processMode() === 'off') return
    if (processMode() === 'live' && card !== undefined) {
      await finalizeProcessCard(card, items, heading ?? 'Process')
      return
    }
    await sendProcessSummary(runtime.chatId, runtime.threadId, items, heading)
  }

  const resetStream = (runtime: TopicRuntime): void => {
    void clearStreamReactions(runtime)
    const previousCard = runtime.processCard
    const previousItems = runtime.process
    if (previousCard !== undefined) {
      if (previousCard.timer !== undefined) clearTimeout(previousCard.timer)
      if (previousItems.length > 0) {
        void finalizeProcessCard(previousCard, previousItems, 'Process interrupted')
      } else if (previousCard.messageId !== undefined) {
        void updateProcessCard(
          previousCard,
          [{ id: 'reset', kind: 'tool', label: 'process view closed', status: 'error' }],
          true,
          'Process interrupted',
        )
        forgetProcessCard(previousCard.sessionId)
      }
    }
    runtime.processCard = undefined
    runtime.buffer = ''
    runtime.parts = []
    runtime.partRich = []
    runtime.bot = undefined
    runtime.richMode = undefined
    runtime.lastFlushed = undefined
    runtime.process = []
    runtime.processActive = false
    if (runtime.flushTimer !== undefined) {
      clearTimeout(runtime.flushTimer)
      runtime.flushTimer = undefined
    }
  }

  /** Rename the DSH session behind a live agent (the service needs the session object). */
  const renameSession = (runtime: TopicRuntime, title: string): void => {
    const titles = serviceOf<{ rename(session: unknown, title: string): unknown }>(ctx, 'sessionTitle')
    if (titles === undefined || runtime.agent === undefined) return
    try {
      titles.rename(runtime.agent.session, title.slice(0, 128))
    } catch (error) {
      stderr(`session rename failed: ${String(error)}`)
    }
  }

  const ensureAgent = async (runtime: TopicRuntime): Promise<Agent> => {
    if (runtime.agent !== undefined) return runtime.agent

    const model = runtime.session.model
    const agentOptions: Record<string, string> = {}
    const provider = model?.provider ?? config.provider
    const chosen = model?.model ?? config.model
    if (provider !== undefined) agentOptions.provider = provider
    if (chosen !== undefined) agentOptions.model = chosen

    // A restart re-enters with a session id that is already persisted, and
    // create() refuses those ("session … already exists"). Resume is the
    // counterpart: it loads the stored log and continues the conversation.
    const sessionId = SessionId(runtime.session.sessionId)
    const presets = agentPresetService()
    const preset = presets === undefined ? undefined : await presets.resolve(config.agentPreset)
    stderr(preset === undefined
      ? 'agent preset: unavailable (agentPresets service not visible; session has base tools only)'
      : `agent preset: ${preset.id}${config.agentPreset === undefined ? ' (default)' : ''}`)
    let handle: Awaited<ReturnType<typeof agents.create>>
    try {
      handle = await agents.create({
        sessionId,
        meta: {
          cwd: runtime.workspace.path,
          ...(preset === undefined ? {} : { agentPreset: preset.id }),
        },
        agentOptions,
        setup: async (agentCtx: Context) => {
          installTelegramPrompt(agentCtx)
          if (presets !== undefined && preset !== undefined) await presets.mount(agentCtx, preset.id)
        },
      })
    } catch (error) {
      if (isOwnershipError(error)) {
        throw new SessionHeldError(ownershipDiagnosis(runtime.session.sessionId, runtime.threadId).message)
      }
      if (!/already exists/i.test(String(error))) throw error
      stderr(`resuming persisted session ${runtime.session.sessionId}`)
      try {
      handle = await agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        setup: async (agentCtx: Context, agent: Agent) => {
          installTelegramPrompt(agentCtx)
          if (presets === undefined) return
          // a resumed session keeps the preset it was created with
          const recorded = agent.session.header.agentPreset ?? config.agentPreset
          let resolved
          try {
            resolved = await presets.resolve(recorded)
          } catch (error) {
            stderr(`preset "${recorded}" is unavailable; falling back to the default: ${String(error)}`)
            resolved = await presets.resolve(config.agentPreset)
          }
          stderr(`agent preset: resumed with ${resolved.id}`)
          await presets.mount(agentCtx, resolved.id)
        },
      })
      } catch (error) {
        // resume takes the write handle too, and a closed tab may still hold it
        if (isOwnershipError(error)) {
          throw new SessionHeldError(ownershipDiagnosis(runtime.session.sessionId, runtime.threadId).message)
        }
        throw error
      }
    }
    runtime.agent = handle.agent
    runtime.dispose = () => handle.dispose()
    await syncAgentModel(runtime)

    // the topic has a name; the fresh session has only a generated one
    const cached = topicTitleOf(runtime.chatId, runtime.threadId)
    const wanted = runtime.session.title
      ?? (cached === undefined ? undefined : bareTopicTitle(runtime.chatId, runtime.session.workspaceId, cached))
    if (wanted !== undefined && wanted.trim().length > 0) {
      runtime.session.title = wanted.trim()
      renameSession(runtime, wanted.trim())
    }
    runtime.session.sessionId = String(handle.agent.session.id)
    setSession(bindings, runtime.chatId, runtime.threadId, runtime.session)
    await persist()

    // agents.create only mints the session; workspace membership is a separate
    // mutation (the web UI's session controller calls attachSession too). Without
    // it the session exists with the right cwd but the UI files it under
    // "Ungrouped". insertSessionBefore is not a substitute: it reorders only
    // already-accounted sessions.
    const registry = registryOf(ctx)
    const workspace = registry?.get?.(runtime.session.workspaceId)
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(runtime.session.sessionId)
        runtime.attached = true
      } catch (error) {
        logger.warn(`dsh-telegram-connector: cannot attach session: ${String(error)}`)
        stderr(`attach session failed: ${String(error)}`)
      }
    }
    logger.info(`dsh-telegram-connector: topic ${runtimeKey(runtime.chatId, runtime.threadId)} → session ${runtime.session.sessionId}`)
    return handle.agent
  }

  const disposeRuntime = async (runtime: TopicRuntime): Promise<void> => {
    if (runtime.flushTimer !== undefined) clearTimeout(runtime.flushTimer)
    if (runtime.processCard?.timer !== undefined) clearTimeout(runtime.processCard.timer)
    runtime.processCard = undefined
    await flush(runtime)
    await clearStreamReactions(runtime)
    await runtime.dispose?.()
    runtime.agent = undefined
    runtime.dispose = undefined
    resetStream(runtime)
  }

  // --- workspace binding ---------------------------------------------------

  const linkFor = (workspaceId: string): string =>
    botUsername === undefined
      ? '(bot username unknown)'
      : `https://t.me/${botUsername}?startgroup=${STARTGROUP_PREFIX}${workspaceId}`

  /** Every workspace attached to this group, in title order. */
  const groupWorkspaceEntries = (chatId: number): Array<[string, WorkspaceBinding]> =>
    workspacesOfChat(bindings, chatId)

  /** A group with one workspace keeps bare topic names; two or more get prefixes. */
  const groupIsMulti = (chatId: number): boolean => groupWorkspaceEntries(chatId).length > 1

  /**
   * The `[Workspace]` prefix. The label is clipped so the prefix cannot eat the
   * whole 128-character Telegram limit; routing uses the same label, so a long
   * workspace title still resolves deterministically.
   */
  const topicPrefixLabel = (workspace: WorkspaceBinding): string =>
    truncate(workspace.title, 72).replace(/[[\]]/g, ' ').trim() || workspace.title.slice(0, 8)
  const topicPrefixOf = (workspace: WorkspaceBinding): string => `[${topicPrefixLabel(workspace)}]`

  /** Split `[Workspace] title` against the workspaces actually attached here. */
  const splitWorkspaceTopic = (
    chatId: number,
    rawTitle: string,
  ): { workspaceId: string; workspace: WorkspaceBinding; title: string } | undefined => {
    const text = rawTitle.trimStart()
    const entries = [...groupWorkspaceEntries(chatId)]
      .sort((left, right) => topicPrefixOf(right[1]).length - topicPrefixOf(left[1]).length)
    for (const [workspaceId, workspace] of entries) {
      const prefix = topicPrefixOf(workspace)
      if (text.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue
      return {
        workspaceId,
        workspace,
        title: text.slice(prefix.length).replace(/^\s+/, ''),
      }
    }
    return undefined
  }

  /** The full topic name for a session title; prefixes only in a shared group. */
  const formatTopicTitle = (chatId: number, workspace: WorkspaceBinding, title: string): string => {
    const bare = truncate(title, 120) || 'session'
    if (!groupIsMulti(chatId)) return bare
    const prefix = `${topicPrefixOf(workspace)} `
    const room = Math.max(8, 128 - prefix.length)
    const body = bare.length <= room ? bare : `${bare.slice(0, room - 1)}…`
    return `${prefix}${body}`
  }

  /** Strip any known workspace prefix from a title the user typed. */
  const bareTopicTitle = (chatId: number, _workspaceId: string, rawTitle: string): string => {
    const split = splitWorkspaceTopic(chatId, rawTitle)
    return split === undefined ? rawTitle.trim() : split.title.trim()
  }

  const expectedTopicTitle = (chatId: number, bound: SessionBinding): string | undefined => {
    const workspace = bindings.workspaces[bound.workspaceId]
    if (workspace === undefined) return undefined
    const bare = bound.title ?? `session ${bound.sessionId.slice(-6)}`
    return formatTopicTitle(chatId, workspace, bare)
  }

  /** A topic name that does not collide with another session in this group. */
  const uniqueTopicTitle = (
    chatId: number,
    workspaceId: string,
    workspace: WorkspaceBinding,
    rawTitle: string,
    exceptThreadId?: number,
  ): string => {
    const bare = bareTopicTitle(chatId, workspaceId, rawTitle) || 'session'
    const taken = new Set(sessionsOfChat(bindings, chatId)
      .filter(([threadId]) => threadId !== exceptThreadId)
      .map(([, bound]) => {
        const candidate = bindings.workspaces[bound.workspaceId]
        const value = bound.topicTitle
          ?? (candidate === undefined ? (bound.title ?? '') : formatTopicTitle(chatId, candidate, bound.title ?? ''))
        return value.toLowerCase()
      }))
    for (let n = 1; n < 100; n += 1) {
      const candidate = formatTopicTitle(chatId, workspace, n === 1 ? bare : `${bare} (${n})`)
      if (!taken.has(candidate.toLowerCase())) return candidate
    }
    return formatTopicTitle(chatId, workspace, bare)
  }

  /** The workspace a topic belongs to: its binding first, then its name prefix. */
  const resolveTopicWorkspace = (
    chatId: number,
    threadId: number,
  ): [string, WorkspaceBinding] | undefined => {
    const bound = sessionFor(bindings, chatId, threadId)
    if (bound !== undefined) {
      const workspace = bindings.workspaces[bound.workspaceId]
      if (workspace !== undefined && workspace.chatId === chatId) return [bound.workspaceId, workspace]
      return undefined
    }
    const entries = groupWorkspaceEntries(chatId)
    if (entries.length === 1) return entries[0]
    if (entries.length === 0) return undefined
    const title = topicTitleOf(chatId, threadId)
    if (title === undefined) return undefined
    const split = splitWorkspaceTopic(chatId, title)
    return split === undefined ? undefined : [split.workspaceId, split.workspace]
  }

  /** General in a multi-workspace group, the workspace's own dashboard otherwise. */
  const groupDashboardThread = (chatId: number): number => {
    const entries = groupWorkspaceEntries(chatId)
    if (entries.length > 1) return 0
    return entries[0]?.[1].systemThreadId ?? 0
  }

  /**
   * Rename every bound topic to the shape its group currently requires. Called
   * when the workspace count crosses one, so a second workspace adds prefixes
   * to existing topics and removing it takes them away again.
   */
  const retitleGroupTopics = async (chatId: number): Promise<void> => {
    const entries = groupWorkspaceEntries(chatId)
    const multi = entries.length > 1
    let changed = false
    let first = true
    for (const [threadId, bound] of sessionsOfChat(bindings, chatId)) {
      const workspace = bindings.workspaces[bound.workspaceId]
      if (workspace === undefined || workspace.chatId !== chatId) continue
      const bare = bareTopicTitle(chatId, bound.workspaceId, bound.title ?? `session ${bound.sessionId.slice(-6)}`)
      const expected = formatTopicTitle(chatId, workspace, bare)
      const already = multi
        ? bound.topicTitle === expected
        : (bound.topicTitle === bare || (bound.topicTitle === undefined && bound.title === bare))
      if (already) continue
      if (!first) await pause(1100)
      first = false
      await botPool.takeMain(chatId)
      await renameTopic(chatId, threadId, expected)
      bound.title = bare
      bound.topicTitle = expected
      setSession(bindings, chatId, threadId, bound)
      topicTitles.set(topicKey(chatId, threadId), expected)
      bindings.topicTitles = { ...(bindings.topicTitles ?? {}), [topicKey(chatId, threadId)]: expected }
      changed = true
    }
    if (changed) await persist()
  }

  /**
   * Drop session bindings in a group. The runtime goes first: disposing it
   * flushes a half-finished answer, and flushing into a topic that was just
   * deleted loses it.
   *
   * `workspaceId` narrows the operation to one workspace's topics; without it
   * every workspace in the group is detached.
   */
  const clearChatSessions = async (
    chatId: number,
    options: { deleteTopics?: boolean; workspaceId?: string } = {},
  ): Promise<void> => {
    const rows = options.workspaceId === undefined
      ? sessionsOfChat(bindings, chatId)
      : sessionsOfWorkspace(bindings, chatId, options.workspaceId)
    if (options.workspaceId === undefined) clearStagedForChat(chatId)
    for (const [threadId, bound] of rows) {
      if (options.workspaceId !== undefined) clearStagedForTopic(chatId, threadId)
      const runtime = runtimes.get(runtimeKey(chatId, threadId))
      if (runtime !== undefined) {
        await disposeRuntime(runtime)
        runtimes.delete(runtimeKey(chatId, threadId))
      }
      if (options.deleteTopics !== false) await deleteTopic(chatId, threadId)
      forgetProcessCard(bound.sessionId)
      removeSession(bindings, chatId, threadId)
      forgetTopicTitle(chatId, threadId)
    }
  }

  /**
   * Attach a workspace to a group. A group may host several workspaces; each
   * topic then carries its workspace's prefix. Idempotent: tapping the link
   * twice must not touch topics.
   */
  const bindGroup = async (message: TgMessage, workspaceId: string): Promise<void> => {
    // Attaching a workspace decides what everything in the group can reach, and
    // a group message can come from any member. Same rule as the other
    // deployment-wide commands.
    if (!requireAdmin(message)) return
    const workspace = bindings.workspaces[workspaceId]
    if (workspace === undefined) {
      return reply(message, `unknown workspace \`${workspaceId}\` — see /workspaces in the bot chat`)
    }
    const chatId = message.chat.id
    const attached = groupWorkspaceEntries(chatId)
    if (workspace.chatId === chatId && attached.some(([id]) => id === workspaceId)) {
      return postDashboardCard(
        chatId,
        0,
        'group',
        attached.length > 1 ? groupDashboardText(chatId) : dashboardText(workspaceId, workspace),
      )
    }
    const collision = attached.find(([id, candidate]) =>
      id !== workspaceId && candidate.title.toLowerCase() === workspace.title.toLowerCase())
    if (collision !== undefined) {
      return reply(
        message,
        `this group already hosts **${collision[1].title}**; workspace names must differ to make the topic prefix unambiguous.`,
      )
    }

    // A workspace still lives in exactly one group; attaching it elsewhere
    // moves it and leaves the other workspaces in its old group alone.
    const previousChat = workspace.chatId
    if (previousChat !== 0 && previousChat !== chatId) {
      await clearChatSessions(previousChat, { deleteTopics: false, workspaceId })
      await sendTo(previousChat, 0, `this group no longer hosts **${workspace.title}** — the workspace moved.`)
      logger.info(`dsh-telegram-connector: workspace ${workspaceId} moved group ${previousChat} → ${chatId}`)
    }

    // Drop only this workspace's leftovers in the new group; other workspaces'
    // topics are not ours to delete.
    await clearChatSessions(chatId, { workspaceId })
    workspace.chatId = chatId
    bindings.workspaces[workspaceId] = workspace
    // The first workspace names the group; with several, the group keeps the
    // name the humans gave it (renaming it to one workspace would be wrong).
    if (attached.length === 0) await groupTitle(chatId, workspace.title)
    await persist()
    if (attached.length === 1) await retitleGroupTopics(chatId)
    await postDashboardCard(
      chatId,
      0,
      'group',
      groupWorkspaceEntries(chatId).length > 1 ? groupDashboardText(chatId) : dashboardText(workspaceId, workspace),
    )
  }

  /** Detach one workspace from a group without touching its siblings. */
  const unbindWorkspace = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
  ): Promise<string> => {
    const topics = sessionsOfWorkspace(bindings, message.chat.id, workspaceId).length
    await clearChatSessions(message.chat.id, { workspaceId })
    delete bindings.workspaces[workspaceId]
    await persist()
    if (groupWorkspaceEntries(message.chat.id).length === 1) await retitleGroupTopics(message.chat.id)
    const remaining = groupWorkspaceEntries(message.chat.id).length
    return [
      `detached **${workspace.title}** — ${String(topics)} topic(s) deleted with its bindings.`,
      remaining === 0
        ? 'this group is no longer attached to a workspace; the workspace and its sessions stay in DSH.'
        : `this group still hosts ${String(remaining)} other workspace(s).`,
    ].join('\n')
  }

  const dashboardText = (workspaceId: string, workspace: WorkspaceBinding): string => {
    const sessions = sessionsOfWorkspace(bindings, workspace.chatId, workspaceId)
    const rows = sessions.length === 0
      ? '_no sessions yet_'
      : sessions
        .map(([threadId, session]) => `· \`${session.sessionId.slice(0, 18)}…\` — topic ${threadId}`)
        .join('\n')
    // This list comes from the connector's bindings; the web UI reads the
    // runtime's registry. Say when they disagree, otherwise the dashboard is
    // the last place still "having" a workspace the UI already lost.
    const registry = registryOf(ctx)
    const known = registry === undefined
      ? 'unknown (no workspace registry)'
      : (registry.get(workspaceId) === undefined ? 'no — the web UI cannot list it' : 'yes')
    const advice = known.startsWith('no') ? '\n`/sync` restores it in the runtime registry.' : ''
    return [
      `**${workspace.title}**`,
      `path: \`${workspace.path}\``,
      `workspace: \`${workspaceId}\``,
      `in the runtime: ${known}${advice}`,
      '',
      rows,
      '',
      groupIsMulti(workspace.chatId)
        ? `_several workspaces share this group: name topics \`${topicPrefixOf(workspace)} title\`._`
        : '',
      '`/new [title]` start a session · `/sessions` refresh · `/status` · `/unbind`\nUse the buttons below for the common actions.',
    ].filter((line) => line.length > 0).join('\n')
  }

  /** General's card when the group hosts more than one workspace. */
  const groupDashboardText = (chatId: number): string => {
    const entries = groupWorkspaceEntries(chatId)
    const rows = entries.map(([workspaceId, workspace]) => {
      const sessions = sessionsOfWorkspace(bindings, chatId, workspaceId)
      const live = sessions.filter(([threadId]) => runtimes.get(runtimeKey(chatId, threadId))?.agent !== undefined).length
      return `· **${workspace.title}** — \`${workspaceId.slice(0, 8)}…\` · ${String(sessions.length)} session(s) · ${String(live)} live`
    })
    return [
      `**group dashboard** — ${String(entries.length)} workspaces`,
      '',
      ...rows,
      '',
      'Each session topic is named `[Workspace] title`.',
      `\`/new ${entries[0]?.[1].title ?? 'workspace'} [title]\` start a session in one workspace`,
      '`/sync [workspace]` adopt every session · `/workspaces` list · `/unbind <workspace>` detach',
      '`/archived` · `/help` · use the buttons below.',
    ].join('\n')
  }

  /** The dashboard's Status button: workspace and runtime state, not the
   * session list (that is `/sessions`, and it would otherwise be the same
   * text twice). */
  const workspaceStatusText = (workspaceId: string, workspace: WorkspaceBinding): string => {
    const rows = sessionsOfWorkspace(bindings, workspace.chatId, workspaceId)
    const live = rows.filter(([threadId]) => runtimes.get(runtimeKey(workspace.chatId, threadId))?.agent !== undefined).length
    return [
      `**${workspace.title}** — status`,
      `workspace: \`${workspaceId}\``,
      `sessions: ${rows.length} (${live} live)`,
      `model route: \`${config.provider ?? 'default'}/${config.model ?? 'default'}\``,
      `Telegram polling: ${stopped ? 'stopped' : 'running'}`,
      `timezone: \`${timeZone()}\``,
    ].join('\n')
  }

  const groupStatusText = (chatId: number): string => {
    const entries = groupWorkspaceEntries(chatId)
    const lines = entries.map(([workspaceId, workspace]) => {
      const rows = sessionsOfWorkspace(bindings, chatId, workspaceId)
      const live = rows.filter(([threadId]) => runtimes.get(runtimeKey(chatId, threadId))?.agent !== undefined).length
      return `· **${workspace.title}** — ${String(rows.length)} session(s), ${String(live)} live · \`${workspaceId.slice(0, 8)}…\``
    })
    const total = entries.reduce((sum, [workspaceId]) => sum + sessionsOfWorkspace(bindings, chatId, workspaceId).length, 0)
    return [
      '**group** — status',
      `workspaces: ${String(entries.length)} · sessions: ${String(total)}`,
      ...lines,
      `model route: \`${config.provider ?? 'default'}/${config.model ?? 'default'}\``,
      `Telegram polling: ${stopped ? 'stopped' : 'running'}`,
      `timezone: \`${timeZone()}\``,
    ].join('\n')
  }

  /** The buttons under a dashboard card. The group card is workspace-scoped;
   * the control card is deployment-scoped and never leaks the web token into a
   * group. */
  const dashboardKeyboard = (surface: 'control' | 'group'): TgInlineKeyboard => ({
    inline_keyboard: surface === 'control'
      ? [
          [{ text: 'Live panel', callback_data: 'dash:panel' }],
          [{ text: 'Status', callback_data: 'dash:status' }, { text: 'Workspaces', callback_data: 'dash:workspaces' }],
          [{ text: 'Web link', callback_data: 'dash:web' }, { text: 'Help', callback_data: 'dash:help' }],
          [{ text: 'Update setup', callback_data: 'dash:update' }, { text: 'Restart', callback_data: 'dash:restart' }],
          [{ text: 'Plugins', callback_data: 'dash:plugins' }, { text: 'Components', callback_data: 'dash:components' }],
        ]
      : [
          [{ text: 'New session', callback_data: 'dash:new' }, { text: 'Sync', callback_data: 'dash:sync' }],
          [{ text: 'Status', callback_data: 'dash:status' }, { text: 'Sessions', callback_data: 'dash:sessions' }],
        ],
  })

  const postDashboardCard = async (
    chatId: number,
    threadId: number,
    surface: 'control' | 'group',
    markdown: string,
  ): Promise<void> => {
    await client.sendMessage(chatId, toTelegramHtml(markdown), {
      parseMode: 'HTML',
      ...(threadId === 0 ? {} : { threadId }),
      replyMarkup: dashboardKeyboard(surface),
    }).catch((error: unknown) => {
      logger.warn(`dsh-telegram-connector: cannot post the dashboard card: ${String(error)}`)
    })
  }

  /** A snapshot for the live panel: what the bot chat shows, counted once. */
  const panelState = (): PanelState => {
    const entries = Object.entries(bindings.workspaces)
      .sort((left, right) => left[1].title.localeCompare(right[1].title, undefined, { sensitivity: 'base' }))
    const count = (workspaceId: string, workspace: { chatId: number }): { sessions: number; live: number } => {
      if (workspace.chatId === 0) return { sessions: 0, live: 0 }
      const sessions = sessionsOfWorkspace(bindings, workspace.chatId, workspaceId)
      const live = sessions.filter(([threadId]) => runtimes.get(runtimeKey(workspace.chatId, threadId))?.agent !== undefined).length
      return { sessions: sessions.length, live }
    }
    const workspaces = entries.slice(0, PANEL_MAX_WORKSPACES).map(([workspaceId, workspace]) => {
      const totals = count(workspaceId, workspace)
      return {
        id: workspaceId.slice(0, 8),
        title: workspace.title,
        sessions: totals.sessions,
        live: totals.live,
        url: workspaceLink(workspace.chatId),
      }
    })
    let sessions = 0
    let live = 0
    for (const [workspaceId, workspace] of entries) {
      const totals = count(workspaceId, workspace)
      sessions += totals.sessions
      live += totals.live
    }
    return {
      version: connectorVersion(),
      runtime: runtimeVersion(),
      uptimeSeconds: process.uptime(),
      polling: !stopped,
      workspaces,
      totalWorkspaces: entries.length,
      sessions,
      live,
      lastError: lastAgentError,
      updatePending: bindings.update !== undefined,
      at: Math.floor(Date.now() / 1000),
    }
  }

  /**
   * Post the live panel into the control chat.
   *
   * A widget is a new message kind: an old client or a server that has not
   * enabled widgets yet refuses it. The fallback is the text card, so an old
   * panel opener never leaves the chat without an answer.
   */
  /**
   * Telegram temporarily disabled HTML widgets on 2026-11-13 after security
   * reports. When a send is refused, do not keep retrying on every command and
   * do not blame the client: use the text menu for a while, then probe again.
   */
  let widgetsBlockedUntil = 0
  const widgetsBlocked = (): boolean => widgetsBlockedUntil > Date.now()
  const isWidgetUnavailable = (error: unknown): boolean =>
    error instanceof TelegramApiError && /widget.*not allowed|WIDGET_NOT_ALLOWED/i.test(error.description)

  const postPanel = async (chatId: number): Promise<void> => {
    if (widgetsBlocked()) {
      await postDashboardCard(chatId, 0, 'control', controlCardText())
      return
    }
    const state = panelState()
    try {
      await botPool.takeMain(chatId)
      // A widget is fixed HTML: an old control center would keep its old views
      // and commands forever. `/start` replaces the previous one instead.
      const previous = bindings.panelMessage
      if (previous !== undefined && previous.chatId === chatId) {
        bindings.panelMessage = undefined
        await persist()
        await deleteMessage(previous.chatId, previous.messageId).catch(() => undefined)
      }
      const sent = await client.sendWidget(chatId, renderPanelHtml(state), {
        caption: panelCaption(state),
        allowQueries: true,
      })
      bindings.panelMessage = { chatId, messageId: sent.message_id, kind: 'panel' }
      await persist()
    } catch (error) {
      if (isWidgetUnavailable(error)) {
        widgetsBlockedUntil = Date.now() + 10 * 60_000
        logger.warn('dsh-telegram-connector: widgets are disabled by Telegram; using the text menu')
        await postDashboardCard(chatId, 0, 'control', controlCardText())
        return
      }
      logger.warn(`dsh-telegram-connector: cannot post the live panel: ${String(error)}`)
      await client.sendMessage(chatId, 'the live panel needs a Telegram client that can show widgets — the menu card is below.').catch(() => undefined)
      await postDashboardCard(chatId, 0, 'control', controlCardText())
    }
  }

  /** `3h 12m`, for the card headers. */
  const upText = (seconds: number): string => {
    const minutes = Math.floor(Math.max(0, seconds) / 60)
    const hours = Math.floor(minutes / 60)
    return hours > 0 ? `${String(hours)}h ${String(minutes % 60)}m` : `${String(minutes)}m`
  }

  /** The public link to one topic, when the group is a supergroup. */
  const topicLink = (chatId: number, threadId: number): string | undefined => {
    const base = workspaceLink(chatId)
    if (base === undefined) return undefined
    return threadId === 0 ? base : `${base}/${String(threadId)}`
  }

  interface AgentModelApi {
    current(): Readonly<{ provider?: string; model?: string }> | undefined
    select(selection: Readonly<{ provider: string; model: string }>): void
  }

  /** DSH 0.2.2 exposes the durable model selection on the live agent. */
  const agentModelOf = (agent: Agent | undefined): AgentModelApi | undefined => {
    if (agent === undefined) return undefined
    const candidate = (agent as unknown as { model?: Partial<AgentModelApi> }).model
    return typeof candidate?.current === 'function' && typeof candidate?.select === 'function'
      ? candidate as AgentModelApi
      : undefined
  }

  const liveModel = (runtime: TopicRuntime | undefined): { provider?: string; model?: string } | undefined =>
    agentModelOf(runtime?.agent)?.current()

  const modelRouteOf = (bound: { model?: ModelChoice }, runtime?: TopicRuntime): string => {
    const live = liveModel(runtime)
    const provider = live?.provider ?? bound.model?.provider ?? config.provider
    const model = live?.model ?? bound.model?.model ?? config.model
    return provider === undefined || model === undefined ? 'default' : `${provider}/${model}`
  }

  /**
   * Record an explicit model choice. A live agent selects through the runtime's
   * model API (the durable projection the Web UI reads); an idle session keeps
   * the choice pending until the agent is created. On a runtime without that
   * API (DSH 0.2.1) the agent is recreated with `agentOptions`, as before.
   */
  const chooseModel = async (
    bound: SessionBinding,
    choice: { provider: string; model: string },
  ): Promise<'live' | 'restart' | 'pending'> => {
    bound.model = { provider: choice.provider, model: choice.model }
    const runtime = [...runtimes.values()].find((candidate) => candidate.session.sessionId === bound.sessionId)
    const api = agentModelOf(runtime?.agent)
    if (runtime?.agent !== undefined && api !== undefined) {
      api.select({ provider: choice.provider, model: choice.model })
      delete bound.pendingModel
      await persist()
      return 'live'
    }
    bound.pendingModel = { provider: choice.provider, model: choice.model }
    await persist()
    if (runtime?.agent !== undefined) {
      await disposeRuntime(runtime)
      return 'restart'
    }
    return 'pending'
  }

  /**
   * After an agent exists, apply a Telegram choice that was made while it was
   * idle, or adopt a selection recorded by the Web UI. This keeps one durable
   * route instead of two.
   */
  const syncAgentModel = async (runtime: TopicRuntime): Promise<void> => {
    const api = agentModelOf(runtime.agent)
    if (api === undefined) return
    const pending = runtime.session.pendingModel
    if (pending?.provider !== undefined && pending.model !== undefined) {
      api.select({ provider: pending.provider, model: pending.model })
      runtime.session.model = { provider: pending.provider, model: pending.model }
      delete runtime.session.pendingModel
      await persist()
      return
    }
    const current = api.current()
    if (current?.provider === undefined || current.model === undefined) return
    if (runtime.session.model?.provider === current.provider && runtime.session.model?.model === current.model) return
    runtime.session.model = { provider: current.provider, model: current.model }
    await persist()
  }

  const sortedWorkspaces = (): Array<[string, WorkspaceBinding]> => Object.entries(bindings.workspaces)
    .sort((left, right) => left[1].title.localeCompare(right[1].title, undefined, { sensitivity: 'base' }))

  const sortedSessions = (workspaceId: string): Array<[number, SessionBinding]> => {
    const workspace = bindings.workspaces[workspaceId]
    if (workspace === undefined || workspace.chatId === 0) return []
    return sessionsOfWorkspace(bindings, workspace.chatId, workspaceId)
      .sort((left, right) => (left[1].title ?? '').localeCompare(right[1].title ?? ''))
  }

  /** The session the current card is about, from its server-side target. */
  const sessionContext = (): { workspaceId: string; sessionId: string } | undefined => {
    const screen = bindings.panelMessage?.screen
    if (screen === undefined) return undefined
    const [kind, workspaceId, sessionId] = screen.split(':')
    if (kind !== 'session' || workspaceId === undefined || sessionId === undefined) return undefined
    return { workspaceId, sessionId }
  }

  /** Resolve a short card target against the current screen. */
  const resolveCardTarget = (target: string): string | undefined => {
    if (target === 'home' || target === 'system' || target === 'sessions' || target === 'plugins'
      || target === 'components' || target === 'updates' || target === 'settings' || target === 'help' || target === 'web' || target === 'devtools') return target
    if (target === 'devtool:ios' || target === 'devtool:android') return target
    if (target.startsWith('plugin:')) {
      const key = target.slice('plugin:'.length)
      if (/^\d+$/.test(key)) {
        const name = pluginOrder[Number(key)]
        return name === undefined ? 'plugins' : `plugin:${name}`
      }
      return `plugin:${key}`
    }
    if (target.startsWith('component:')) {
      const key = target.slice('component:'.length)
      const name = componentOrder[Number(key)] ?? key
      return componentCache?.some((component) => component.name === name) === true ? `component:${name}` : 'components'
    }
    if (target === 'update:connector' || target === 'update:penpot' || target === 'update:setup' || target === 'update:plugins') {
      return target
    }
    if (target === 'update:start' || target === 'update:back') return 'updates'
    if (target.startsWith('helpgroup:')) return CONTROL_GROUPS[target.slice('helpgroup:'.length)] === undefined ? 'help' : target
    if (target.startsWith('helpdoc:')) {
      const index = Number(target.slice('helpdoc:'.length))
      return controlDocs[index] === undefined ? 'help' : target
    }
    if (target === 'workspace') {
      const screen = bindings.panelMessage?.screen
      if (screen?.startsWith('session:')) {
        const [, workspaceId] = screen.split(':')
        return workspaceId === undefined ? 'sessions' : `workspace:${workspaceId}`
      }
      return screen?.startsWith('workspace:') ? screen : 'sessions'
    }
    if (target === 'session') {
      const context = sessionContext()
      return context === undefined ? 'sessions' : `session:${context.workspaceId}:${context.sessionId}`
    }
    if (target.startsWith('workspace:')) {
      const entry = sortedWorkspaces()[Number(target.slice('workspace:'.length))]
      return entry === undefined ? 'sessions' : `workspace:${entry[0]}`
    }
    if (target.startsWith('session:')) {
      const screen = bindings.panelMessage?.screen
      const workspaceId = screen?.startsWith('workspace:') ? screen.slice('workspace:'.length) : undefined
      const found = workspaceId === undefined ? undefined : sortedSessions(workspaceId)[Number(target.slice('session:'.length))]
      return found === undefined || workspaceId === undefined ? 'sessions' : `session:${workspaceId}:${found[1].sessionId}`
    }
    return undefined
  }

  // --- control-plane data -------------------------------------------------
  let pluginCache: PluginSummary[] | undefined
  let pluginOrder: string[] = []
  let componentCache: ComponentSummary[] | undefined
  let componentOrder: string[] = []
  let updateSnapshot: UpdateSnapshot | undefined
  let updateChecking: Promise<UpdateSnapshot> | undefined
  let devtoolsCache: DevtoolsStatus | undefined
  let devtoolsCacheAt = 0
  let devtoolsWatch: ReturnType<typeof setTimeout> | undefined

  const devtoolsJob = async (): Promise<DevtoolsJob | undefined> => {
    if (updaterToken.length === 0) return undefined
    try {
      const response = await updaterFetch('/status')
      if (!response.ok) return undefined
      const body = await response.json() as { job?: DevtoolsJob }
      return body.job?.kind === 'devtools' ? body.job : undefined
    } catch {
      return undefined
    }
  }

  const loadDevtoolsStatus = async (force = false): Promise<DevtoolsStatus> => {
    if (!force && devtoolsCache !== undefined && Date.now() - devtoolsCacheAt < 15_000) return devtoolsCache
    const job = await devtoolsJob()
    devtoolsCache = await readDevtoolsStatus({
      requested: process.env.DSH_DEVTOOLS,
      ...(job === undefined ? {} : { job }),
    })
    devtoolsCacheAt = Date.now()
    return devtoolsCache
  }

  const devtoolsSummary = (status: DevtoolsStatus): string => status.tools
    .map((tool) => `${tool.id} ${tool.installed ? '✓' : '○'}`)
    .join(' · ')

  type CardPromptKind = 'workspace-new' | 'session-new' | 'session-rename' | 'plugin-add' | 'component-port' | 'timezone' | 'firewall-port' | 'devtool-sdk'
  interface CardPrompt {
    chatId: number
    userId: number | undefined
    kind: CardPromptKind
    context?: string
    returnTarget: string
    messageId: number
    at: number
  }
  let cardPrompt: CardPrompt | undefined

  const bundleSummary = (bundle: BundleInfo): PluginSummary => ({
    name: bundle.name,
    version: bundle.version,
    enabled: bundle.enabled,
    installed: bundle.installed,
    removable: bundle.removable,
    source: bundle.source,
    update: bundle.update,
    description: localized(bundle.meta?.description) ?? bundle.description,
    error: bundle.error === undefined ? undefined : (bundle.error.diagnostic ?? bundle.error.code),
    rows: bundle.rows?.map((row) => row.entryId ?? row.moduleName),
  })

  const loadPlugins = async (): Promise<PluginSummary[]> => {
    const bundles = (await pluginBundles()) ?? []
    pluginOrder = bundles.map((bundle) => bundle.name)
    pluginCache = bundles.map(bundleSummary)
    return pluginCache
  }

  const loadComponents = async (): Promise<ComponentSummary[] | undefined> => {
    try {
      const list = await fetchComponents()
      componentOrder = list.map((component) => component.name)
      componentCache = list.map((component) => ({
        name: component.name,
        label: component.label,
        description: component.description,
        enabled: component.enabled,
        port: component.port,
      }))
      return componentCache
    } catch {
      return undefined
    }
  }

  const CONTROL_GROUPS: Record<string, string> = {
    start: 'Start',
    workspace: 'Workspaces',
    sessions: 'Sessions',
    plugins: 'Plugins',
    system: 'System',
    runtime: 'Runtime',
    time: 'Time',
  }
  const controlDocs = COMMANDS.filter((command) => command.surfaces.includes('control')) as HelpEntry[]
  const helpGroupRows = (): Array<{ key: string; label: string; count: number }> => {
    const groups: Array<{ key: string; label: string; count: number }> = []
    for (const [key, label] of Object.entries(CONTROL_GROUPS)) {
      const count = controlDocs.filter((command) => command.group === key).length
      if (count > 0) groups.push({ key, label, count })
    }
    return groups
  }
  const helpDocsFor = (group: string): HelpEntry[] => controlDocs.filter((command) => command.group === group)
  const helpDocStart = (group: string): number => {
    const first = controlDocs.find((command) => command.group === group)
    return first === undefined ? 0 : controlDocs.indexOf(first)
  }

  const settingsReactions = (): string => {
    const current = resolveReactions(bindings.reactions, undefined)
    return `${current.enabled ? 'on' : 'off'} · ${current.read} ${current.streaming} ${current.staged}`
  }

  const resolveUpdateSlot = async (source: string | undefined, current: string | undefined): Promise<UpdateSlot> => {
    if (source === undefined || source.startsWith('link:')) return { current, source }
    try {
      const lookup = await resolveRelease(source)
      if (lookup.release === undefined) return { current, source, problem: lookup.problem ?? 'no release found' }
      const available = current === undefined || compareVersions(lookup.release.version, current) > 0
        ? lookup.release.version
        : current
      return { current, available, source }
    } catch (error) {
      return { current, source, problem: error instanceof Error ? error.message : String(error) }
    }
  }

  const refreshUpdates = async (): Promise<UpdateSnapshot> => {
    if (updateChecking !== undefined) return updateChecking
    updateChecking = (async () => {
      const bundles = (await pluginBundles()) ?? []
      const find = (name: string): BundleInfo | undefined => bundles.find((bundle) => bundle.name === name)
      const connector = find('dsh-telegram-connector')
      const penpot = find('dsh-penpot-plugin')
      const connectorSlot = await resolveUpdateSlot(
        connector?.source ?? 'github:vladtsvirko/dsh-telegram-connector',
        connector?.version ?? connectorVersion(),
      )
      const penpotSlot = await resolveUpdateSlot(
        penpot?.source ?? 'github:vladtsvirko/dsh-penpot-plugin',
        penpot?.version,
      )
      const plugins: UpdateSnapshot['plugins'] = []
      for (const bundle of bundles) {
        if (bundle.name === 'dsh-telegram-connector' || bundle.name === 'dsh-penpot-plugin') continue
        if (bundle.source === undefined || bundle.source.startsWith('link:')) continue
        if (plugins.length >= 5) break
        const slot = await resolveUpdateSlot(bundle.source, bundle.version)
        if (slot.available !== undefined && slot.available !== slot.current) {
          plugins.push({ name: bundle.name, current: slot.current, available: slot.available, spec: slot.source })
        }
      }
      return {
        at: Date.now(),
        connector: connectorSlot,
        penpot: penpotSlot,
        plugins,
        setup: { current: process.env.DSH_SETUP_VERSION ?? 'unknown' },
      }
    })()
    try {
      updateSnapshot = await updateChecking
      return updateSnapshot
    } finally {
      updateChecking = undefined
    }
  }

  const pluginSummary = async (name: string): Promise<PluginSummary | undefined> => {
    if (pluginCache === undefined) await loadPlugins()
    return pluginCache?.find((plugin) => plugin.name === name)
  }

  const homeCard = async (): Promise<CardView> => {
    if (pluginCache === undefined) {
      try {
        await loadPlugins()
      } catch {
        // Home must render even when the plugin manager is unavailable.
      }
    }
    const state = panelState()
    const alerts: HomeAlerts = {}
    if (bindings.trialMessage !== undefined) alerts.trial = true
    const pluginErrors = pluginCache?.filter((plugin) => plugin.error !== undefined).length ?? 0
    if (pluginErrors > 0) alerts.pluginErrors = pluginErrors
    if (updateSnapshot !== undefined) {
      const count = (updateSnapshot.connector.available !== undefined && updateSnapshot.connector.available !== updateSnapshot.connector.current ? 1 : 0)
        + (updateSnapshot.penpot.available !== undefined && updateSnapshot.penpot.available !== updateSnapshot.penpot.current ? 1 : 0)
        + updateSnapshot.plugins.length
      if (count > 0) alerts.updates = count
    }
    if (pluginCache !== undefined) alerts.bundles = pluginCache.length
    return controlHome(
      connectorVersion(),
      {
        workspaces: state.totalWorkspaces,
        sessions: state.sessions,
        live: state.live,
        polling: state.polling,
        uptime: upText(state.uptimeSeconds),
      },
      alerts,
    )
  }

  const systemCard = async (): Promise<CardView> => {
    const state = panelState()
    const probes = await statusProbes()
    const supervisor = await supervisorStatus()
    const lines: CardLine[] = [
      { k: 'version', v: `${connectorVersion()}${runtimeVersion() === undefined ? '' : ` · DSH ${String(runtimeVersion())}`}` },
      { k: 'uptime', v: upText(state.uptimeSeconds) },
      { k: 'polling', v: state.polling ? 'running' : 'stopped' },
      { k: 'workspaces', v: `${String(state.totalWorkspaces)} · ${String(state.sessions)} sessions · ${String(state.live)} live` },
    ]
    for (const probe of probes) {
      const at = probe.indexOf(': ')
      if (at < 0) lines.push({ k: probe, v: '' })
      else lines.push({ k: probe.slice(0, at), v: probe.slice(at + 2) })
    }
    lines.push({
      k: 'supervisor',
      v: supervisor === undefined ? 'unavailable' : supervisor.trial === null ? `${supervisor.child} · no trial` : 'trial open',
    })
    if (bindings.update !== undefined) {
      lines.push({ k: 'update', v: `${bindings.update.phase} → ${bindings.update.target}` })
    }
    const devtools = await loadDevtoolsStatus()
    return {
      screen: 'system',
      title: 'System',
      version: connectorVersion(),
      back: 'home',
      lines,
      rows: [{ title: 'Mobile toolchains', meta: devtoolsSummary(devtools), go: 'devtools' }],
      actions: [
        { label: 'Updates', act: 'system:updates' },
        { label: 'Take control chat', act: 'system:takechat' },
        ...(bindings.update === undefined ? [] : [{ label: 'Cancel update', act: 'system:cancel' }]),
        { label: 'Restart', act: 'restart', tone: 'bad' },
        { label: 'Restart now', act: 'system:restartnow', tone: 'bad' },
      ],
      caption: `control · system · ${connectorVersion()}`,
    }
  }

  const sessionsCard = (): CardView => {
    const entries = sortedWorkspaces()
    const rows = entries.map(([workspaceId, workspace], index) => {
      const sessions = workspace.chatId === 0 ? [] : sessionsOfWorkspace(bindings, workspace.chatId, workspaceId)
      const live = sessions.filter(([threadId]) => runtimes.get(runtimeKey(workspace.chatId, threadId))?.agent !== undefined).length
      const unread = sessions.filter(([, bound]) => sessionIsUnread(readStateOf(bound.sessionId))).length
      return {
        title: workspace.title,
        meta: workspace.chatId === 0
          ? 'no group'
          : `${String(sessions.length)} sessions · ${String(live)} live${unread > 0 ? ` · ${String(unread)} unread` : ''}`,
        go: `workspace:${String(index)}`,
      }
    })
    return {
      screen: 'sessions',
      title: 'Workspaces',
      version: connectorVersion(),
      back: 'home',
      rows,
      ...(rows.length === 0 ? { note: 'No workspaces yet.' } : {}),
      actions: [{ label: 'New workspace', act: 'workspace:new' }],
      caption: `control · ${String(rows.length)} workspace${rows.length === 1 ? '' : 's'}`,
    }
  }

  const workspaceCard = (workspaceId: string): CardView | undefined => {
    const workspace = bindings.workspaces[workspaceId]
    if (workspace === undefined) return undefined
    const sessions = sortedSessions(workspaceId)
    const rows = sessions
      .map(([threadId, bound], index) => {
        const runtime = runtimes.get(runtimeKey(workspace.chatId, threadId))
        const live = runtime?.agent !== undefined
        const unread = sessionIsUnread(readStateOf(bound.sessionId))
        return {
          title: bound.title ?? `topic ${String(threadId)}`,
          meta: `${live ? 'live' : 'idle'}${unread ? ' · unread' : ''} · ${modelRouteOf(bound, runtime)}`,
          go: `session:${String(index)}`,
        }
      })
    const link = workspace.chatId === 0 ? undefined : workspaceLink(workspace.chatId)
    return {
      screen: 'workspace',
      title: workspace.title,
      version: connectorVersion(),
      back: 'sessions',
      rows,
      ...(rows.length === 0 ? { note: 'No sessions yet — open the group to create one.' } : {}),
      actions: [
        ...(link === undefined ? [] : [{ label: 'Open group', href: link }]),
        { label: 'New session', act: 'workspace:session' },
        { label: 'Link', act: 'workspace:link' },
        { label: 'Archive all', act: 'workspace:archive', tone: 'bad' as const },
        { label: 'Remove', act: 'workspace:remove', tone: 'bad' as const },
      ],
      caption: `control · ${workspace.title}`,
    }
  }

  const sessionCard = async (workspaceId: string, sessionId: string): Promise<CardView | undefined> => {
    const workspace = bindings.workspaces[workspaceId]
    if (workspace === undefined || workspace.chatId === 0) return undefined
    const found = sessionsOfWorkspace(bindings, workspace.chatId, workspaceId).find(([, bound]) => bound.sessionId === sessionId)
    if (found === undefined) return undefined
    const [threadId, bound] = found
    const runtime = runtimes.get(runtimeKey(workspace.chatId, threadId))
    const live = runtime?.agent !== undefined
    const current = modelRouteOf(bound, runtime)
    const readState = readStateOf(sessionId)
    const unread = sessionIsUnread(readState)
    const catalog = await modelCatalog()
    const chips = catalog.slice(0, 8).map((entry) => ({
      label: entry.name.length > 0 ? entry.name : entry.model,
      value: `${entry.provider}/${entry.model}`,
      on: `${entry.provider}/${entry.model}` === current,
    }))
    const topic = topicLink(workspace.chatId, threadId)
    return {
      screen: 'session',
      title: bound.title ?? `topic ${String(threadId)}`,
      version: connectorVersion(),
      back: 'workspace',
      lines: [
        { k: 'workspace', v: workspace.title },
        { k: 'session', v: sessionId.slice(-8) },
        { k: 'model', v: current },
        { k: 'status', v: live ? 'live' : 'idle' },
        ...(readState === undefined ? [] : [{ k: 'read', v: unread ? 'unread' : 'read' }]),
        { k: 'topic', v: threadId === 0 ? 'General' : `#${String(threadId)}` },
      ],
      ...(chips.length === 0
        ? { note: 'no model catalog — use /model' }
        : { chips: { label: 'model', items: chips, apply: 'model' } }),
      actions: [
        ...(topic === undefined ? [] : [{ label: 'Open topic', href: topic }]),
        { label: 'Panel', act: 'session:panel' },
        { label: unread ? 'Mark read' : 'Mark unread', act: unread ? 'session:read' : 'session:unread' },
        { label: 'Manage', act: 'session:manage' },
      ],
      caption: `control · ${workspace.title}`,
    }
  }

  const pluginsScreen = async (): Promise<CardView> => {
    const plugins = await loadPlugins()
    return pluginsList(plugins, updateSnapshot?.plugins.length ?? 0)
  }

  const pluginScreen = async (name: string): Promise<CardView | undefined> => {
    const plugin = await pluginSummary(name)
    if (plugin === undefined) return undefined
    return pluginDetail(plugin, webLink().signed)
  }

  const componentsScreen = async (): Promise<CardView> => {
    const components = await loadComponents()
    if (components === undefined) {
      return noticeScreen('Components', 'the updater is unavailable — components cannot be read from here.', 'home')
    }
    return componentsList(components)
  }

  const componentScreen = async (name: string): Promise<CardView | undefined> => {
    if (componentCache === undefined) await loadComponents()
    const component = componentCache?.find((entry) => entry.name === name)
    if (component === undefined) return undefined
    return componentDetail(component, webLink().signed)
  }

  const updateScreen = async (target: string): Promise<CardView | undefined> => {
    if (target === 'plugins') {
      if (updateSnapshot === undefined) {
        return noticeScreen('Plugin updates', 'tap Check for updates on the Updates screen first.', 'updates')
      }
      return pluginUpdates(updateSnapshot.plugins)
    }
    if (target === 'connector') {
      const slot: UpdateSlot = updateSnapshot === undefined
        ? { current: connectorVersion() }
        : updateSnapshot.connector
      return updatePreview('connector', slot, 'reloads only the Telegram connector; the bot reconnects in a few seconds. commit or roll back after it is back.')
    }
    if (target === 'penpot') {
      const slot: UpdateSlot = updateSnapshot === undefined
        ? { current: (await pluginSummary('dsh-penpot-plugin'))?.version }
        : updateSnapshot.penpot
      return updatePreview('penpot', slot, 'reloads the plugin; running agent turns keep going.')
    }
    if (target === 'setup') {
      const slot: UpdateSlot = { current: updateSnapshot?.setup.current ?? process.env.DSH_SETUP_VERSION ?? 'unknown' }
      return updatePreview('setup', slot, 'drains sessions and restarts dsh; the updater reports the result.')
    }
    return undefined
  }

  const settingsCard = (): CardView => settingsScreen(timeZone(), settingsReactions())

  const helpScreen = (): CardView => helpRoot(helpGroupRows())

  const helpGroupScreen = (group: string): CardView | undefined => {
    const label = CONTROL_GROUPS[group]
    if (label === undefined) return undefined
    return { ...helpGroup(label, helpDocsFor(group), helpDocStart(group)), back: 'help' }
  }

  const helpDocScreen = (index: number): CardView | undefined => {
    const doc = controlDocs[index]
    if (doc === undefined) return undefined
    const view = helpDoc(doc)
    return { ...view, back: `helpgroup:${doc.group}` }
  }

  const webCard = (): CardView => {
    const link = webLink()
    return webScreen(link.root, link.signed)
  }

  const cardView = async (target: string): Promise<CardView | undefined> => {
    if (target === 'home') return await homeCard()
    if (target === 'system') return systemCard()
    if (target === 'devtools') return devtoolsScreen(await loadDevtoolsStatus(), await devtoolsJob())
    if (target === 'devtool:ios' || target === 'devtool:android') {
      const status = await loadDevtoolsStatus()
      const tool = status.tools.find((entry) => `devtool:${entry.id}` === target)
      if (tool === undefined) return devtoolsScreen(status, await devtoolsJob())
      return devtoolDetail(tool, status, await devtoolsJob())
    }
    if (target === 'sessions') return sessionsCard()
    if (target === 'plugins') return pluginsScreen()
    if (target === 'components') return componentsScreen()
    if (target === 'updates') return updatesScreen(updateSnapshot)
    if (target === 'settings') return settingsCard()
    if (target === 'help') return helpScreen()
    if (target === 'web') return webCard()
    if (target.startsWith('plugin:')) return pluginScreen(target.slice('plugin:'.length))
    if (target.startsWith('component:')) return componentScreen(target.slice('component:'.length))
    if (target.startsWith('update:')) return updateScreen(target.slice('update:'.length))
    if (target.startsWith('helpgroup:')) return helpGroupScreen(target.slice('helpgroup:'.length))
    if (target.startsWith('helpdoc:')) return helpDocScreen(Number(target.slice('helpdoc:'.length)))
    if (target.startsWith('workspace:')) return workspaceCard(target.slice('workspace:'.length))
    if (target.startsWith('session:')) {
      const [, workspaceId, sessionId] = target.split(':')
      if (workspaceId !== undefined && sessionId !== undefined) return sessionCard(workspaceId, sessionId)
    }
    return undefined
  }

  /**
   * Post one card and delete the previous one. A widget is fixed HTML, so
   * navigation is delete + send: the chat always holds one current screen.
   */
  const postCard = async (chatId: number, target: string): Promise<boolean> => {
    // The control app is rich-message first: Telegram has HTML widgets
    // disabled, and the full screen set must stay usable on that carrier.
    return postRichCard(chatId, target)
  }

  /**
   * Post the same card as a rich message. This is the carrier used while
   * Telegram has HTML widgets disabled: content is rich HTML, the buttons are
   * an inline keyboard, and navigation edits the message in place.
   */
  const postRichCard = async (chatId: number, target: string): Promise<boolean> => {
    const view = await cardView(target)
    if (view === undefined) return false
    const rich = renderRichCard(view)
    try {
      await botPool.takeMain(chatId)
      const previous = bindings.panelMessage
      if (previous !== undefined && previous.chatId === chatId) {
        bindings.panelMessage = undefined
        await persist()
        await deleteMessage(previous.chatId, previous.messageId).catch(() => undefined)
      }
      const sent = await client.sendRichHtml(chatId, rich.html, { replyMarkup: rich.keyboard })
      bindings.panelMessage = { chatId, messageId: sent.message_id, screen: target, kind: 'rich' }
      await persist()
      return true
    } catch (error) {
      logger.warn(`dsh-telegram-connector: cannot post the ${target} rich card: ${String(error)}`)
      await postDashboardCard(chatId, 0, 'control', controlCardText())
      return false
    }
  }

  /**
   * Post the private-chat Home menu, preferring the HTML widget.
   *
   * Telegram currently refuses `sendWidget` globally (not just outside private
   * chats), so a refusal is cached for ten minutes and the rich card is posted
   * instead. Only Home tries the widget: detail screens keep using rich cards,
   * where every action and inline keyboard already works.
   */
  const postHomeMenu = async (chatId: number): Promise<void> => {
    if (!widgetsBlocked()) {
      const view = await cardView('home')
      if (view !== undefined) {
        try {
          await botPool.takeMain(chatId)
          const sent = await client.sendWidget(chatId, renderCard(view), {
            caption: view.caption,
            allowQueries: true,
          })
          const previous = bindings.panelMessage
          if (previous !== undefined && previous.chatId === chatId) {
            await deleteMessage(previous.chatId, previous.messageId).catch(() => undefined)
          }
          bindings.panelMessage = { chatId, messageId: sent.message_id, screen: 'home', kind: 'card' }
          await persist()
          return
        } catch (error) {
          if (isWidgetUnavailable(error)) {
            widgetsBlockedUntil = Date.now() + 10 * 60_000
            logger.warn('dsh-telegram-connector: widgets are disabled by Telegram; posting the rich Home card')
          } else {
            logger.warn(`dsh-telegram-connector: cannot post the widget Home: ${String(error)}`)
          }
        }
      }
    }
    await postRichCard(chatId, 'home')
  }

  /** Replace a rich card's content without changing the screen context. */
  const editRichView = async (chatId: number, messageId: number, view: CardView): Promise<boolean> => {
    const rich = renderRichCard(view)
    try {
      await client.editRichHtml(chatId, messageId, rich.html, { replyMarkup: rich.keyboard })
      return true
    } catch (error) {
      logger.warn(`dsh-telegram-connector: cannot edit the rich card: ${String(error)}`)
      return false
    }
  }

  /** Edit a rich card to another screen and remember it. */
  const editRichCard = async (chatId: number, messageId: number, target: string): Promise<boolean> => {
    const view = await cardView(target)
    if (view === undefined) return false
    const edited = await editRichView(chatId, messageId, view)
    if (edited && bindings.panelMessage?.messageId === messageId) {
      bindings.panelMessage.screen = target
      bindings.panelMessage.kind = 'rich'
      await persist()
    }
    return edited
  }

  const richNotice = (title: string, note: string, back: string): CardView => ({
    screen: 'system',
    title,
    version: connectorVersion(),
    back,
    note,
    caption: 'control',
  })

  /** Callback handler for the rich cards (`rc:` data). */
  const currentPlugin = async (): Promise<PluginSummary | undefined> => {
    const screen = bindings.panelMessage?.screen
    if (screen === undefined || !screen.startsWith('plugin:')) return undefined
    return pluginSummary(screen.slice('plugin:'.length))
  }

  const currentComponent = (): ComponentSummary | undefined => {
    const screen = bindings.panelMessage?.screen
    if (screen === undefined || !screen.startsWith('component:')) return undefined
    return componentCache?.find((component) => component.name === screen.slice('component:'.length))
  }

  const watchDevtools = (chatId: number, messageId: number): void => {
    if (devtoolsWatch !== undefined) clearTimeout(devtoolsWatch)
    const started = Date.now()
    const tick = async (): Promise<void> => {
      if (Date.now() - started > 3_600_000) return
      if (bindings.panelMessage?.messageId !== messageId) return
      const activeScreen = bindings.panelMessage?.screen
      if (activeScreen === undefined || (activeScreen !== 'devtools' && !activeScreen.startsWith('devtool:'))) return
      const job = await devtoolsJob()
      if (job !== undefined && jobActive(job)) {
        const shown = await editRichView(chatId, messageId, devtoolProgress(job))
        if (!shown) return
        devtoolsWatch = setTimeout(() => { void tick() }, 4000)
        return
      }
      devtoolsCache = undefined
      await editRichCard(chatId, messageId, 'devtools')
    }
    devtoolsWatch = setTimeout(() => { void tick() }, 1000)
  }

  const startDevtoolsJob = async (
    chatId: number,
    messageId: number,
    body: Record<string, unknown>,
    title: string,
  ): Promise<void> => {
    if (updaterToken.length === 0) {
      await editRichView(chatId, messageId, noticeScreen(title, 'the updater is not configured (`DSH_UPDATER_TOKEN` is empty).', currentDevtool() === undefined ? 'devtools' : `devtool:${currentDevtool() ?? 'ios'}`))
      return
    }
    try {
      const response = await updaterFetch('/devtools', body)
      if (!response.ok) {
        await editRichView(chatId, messageId, noticeScreen(title, `the updater refused it: ${await updaterFailure(response)}`, currentDevtool() === undefined ? 'devtools' : `devtool:${currentDevtool() ?? 'ios'}`))
        return
      }
      const payload = await response.json() as { job?: DevtoolsJob }
      const job = payload.job ?? { action: String(body.action ?? 'job'), state: 'accepted' }
      await editRichView(chatId, messageId, devtoolProgress(job))
      watchDevtools(chatId, messageId)
    } catch (error) {
      await editRichView(chatId, messageId, noticeScreen(title, `cannot reach the updater: ${String(error)}`, currentDevtool() === undefined ? 'devtools' : `devtool:${currentDevtool() ?? 'ios'}`))
    }
  }

  const currentDevtool = (): 'ios' | 'android' | undefined => {
    const screen = bindings.panelMessage?.screen
    if (screen === 'devtool:ios') return 'ios'
    if (screen === 'devtool:android') return 'android'
    return undefined
  }

  const startCardPrompt = async (
    chatId: number,
    messageId: number,
    userId: number | undefined,
    kind: CardPromptKind,
    context: string | undefined,
    title: string,
    note: string,
  ): Promise<void> => {
    const screen = bindings.panelMessage?.screen
    const returnTarget = screen === undefined || screen === 'prompt' ? 'home' : screen
    cardPrompt = { chatId, userId, kind, context, returnTarget, messageId, at: Date.now() }
    await editRichView(chatId, messageId, promptScreen(title, note, returnTarget))
  }

  const runDelegatedCommand = async (
    message: TgMessage,
    query: TgCallbackQuery,
    command: string,
    title: string,
    returnTarget: string,
  ): Promise<void> => {
    await editRichView(message.chat.id, message.message_id, noticeScreen(title, `sent: ${command}`, returnTarget))
    void handleControl({ ...message, from: query.from, text: command }, command).catch((error: unknown) => {
      logger.warn(`dsh-telegram-connector: card command ${command} failed: ${String(error)}`)
    })
  }

  const runGroupCommand = async (chatId: number, threadId: number, text: string, userId: number | undefined): Promise<void> => {
    const synthetic = {
      message_id: 0,
      chat: { id: chatId, type: 'supergroup' },
      from: { id: userId ?? 0, is_bot: false, first_name: 'Admin' },
      is_topic_message: threadId !== 0,
      ...(threadId === 0 ? {} : { message_thread_id: threadId }),
      text,
    } as TgMessage
    await handleMessage(synthetic)
  }

  const richSession = (): { workspaceId: string; sessionId: string; threadId: number } | undefined => {
    const context = sessionContext()
    if (context === undefined) return undefined
    const workspace = bindings.workspaces[context.workspaceId]
    if (workspace === undefined || workspace.chatId === 0) return undefined
    const found = sessionsOfWorkspace(bindings, workspace.chatId, context.workspaceId).find(([, bound]) => bound.sessionId === context.sessionId)
    if (found === undefined) return undefined
    return { ...context, threadId: found[0] }
  }

  /** Mark one session read/unread through the 0.3 session-status service. */
  const markSessionReadState = async (sessionId: string, unread: boolean): Promise<{ ok: boolean; message: string }> => {
    const service = sessionStatusOf(ctx)
    if (service === undefined) {
      return { ok: false, message: 'this runtime has no session read-state service (it needs the DSH 0.3 Web surface).' }
    }
    try {
      await service.mark(sessionId, unread ? { type: 'unread' } : { type: 'read', throughTurn: 2_147_483_647 })
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    const current = readStates.get(sessionId)
    if (unread) {
      readStates.set(sessionId, {
        sessionId,
        completedTurn: current?.completedTurn ?? 0,
        failed: current?.failed ?? false,
        readTurn: current?.readTurn ?? 0,
        manualUnread: true,
      })
    } else if (current !== undefined) {
      readStates.set(sessionId, {
        ...current,
        manualUnread: false,
        readTurn: Math.max(current.readTurn, current.completedTurn),
      })
    }
    return { ok: true, message: unread ? 'marked unread' : 'marked read' }
  }

  /** The Telegram-side Session panel: environment and read state, with the Web panel link. */
  const sessionPanelView = (
    current: { workspaceId: string; sessionId: string; threadId: number },
  ): CardView | undefined => {
    const workspace = bindings.workspaces[current.workspaceId]
    if (workspace === undefined || workspace.chatId === 0) return undefined
    const found = sessionsOfWorkspace(bindings, workspace.chatId, current.workspaceId)
      .find(([, bound]) => bound.sessionId === current.sessionId)
    if (found === undefined) return undefined
    const runtime = runtimes.get(runtimeKey(workspace.chatId, current.threadId))
    const state = readStateOf(current.sessionId)
    const link = webLink()
    return {
      screen: 'session:panel',
      title: 'Session panel',
      version: connectorVersion(),
      back: 'session',
      lines: [
        { k: 'workspace', v: workspace.title },
        ...(workspace.path.length === 0 ? [] : [{ k: 'path', v: workspace.path }]),
        { k: 'session', v: current.sessionId.slice(-8) },
        { k: 'topic', v: current.threadId === 0 ? 'General' : `#${String(current.threadId)}` },
        { k: 'model', v: modelRouteOf(found[1], runtime) },
        { k: 'status', v: runtime?.agent !== undefined ? 'live' : 'idle' },
        ...(state === undefined ? [] : [{ k: 'read', v: sessionIsUnread(state) ? 'unread' : 'read' }]),
      ],
      note: 'The full Session panel in the Web UI also carries subagents, background jobs, side conversations and change requests; this card shows the environment and read state available to Telegram.',
      actions: [
        ...(link.signed === undefined ? [] : [{ label: 'Open Web UI', href: link.signed }]),
        { label: 'Manage', act: 'session:manage' },
      ],
      caption: `control · session panel · ${workspace.title}`,
    }
  }

  const consumeCardPrompt = async (message: TgMessage, text: string): Promise<boolean> => {
    const prompt = cardPrompt
    if (prompt === undefined || prompt.chatId !== message.chat.id) return false
    if (prompt.userId !== undefined && message.from?.id !== prompt.userId) return false
    if (Date.now() - prompt.at > 5 * 60_000) {
      cardPrompt = undefined
      return false
    }
    // The SDK prompt asks for an absolute host path, so a leading slash must
    // be accepted there; it still cancels the prompt for every other kind.
    if (text.trim().startsWith('/') && prompt.kind !== 'devtool-sdk') {
      cardPrompt = undefined
      return false
    }
    const value = text.trim()
    if (value.length === 0) return false
    cardPrompt = undefined
    const finish = async (target: string): Promise<void> => {
      if (!await editRichCard(prompt.chatId, prompt.messageId, target)) {
        await postRichCard(prompt.chatId, target)
      }
    }
    if (prompt.kind === 'plugin-add') {
      await editRichView(
        prompt.chatId,
        prompt.messageId,
        noticeScreen('Plugins', 'inspecting the package; the confirmation card follows.', 'plugins'),
      )
      void beginPluginInstall(message, value)
      return true
    }
    if (prompt.kind === 'workspace-new') {
      await handleControl({ ...message, text: `/workspace new ${value}` }, `/workspace new ${value}`)
      await finish('sessions')
      return true
    }
    if (prompt.kind === 'session-new') {
      const workspaceId = prompt.context
      const workspace = workspaceId === undefined ? undefined : bindings.workspaces[workspaceId]
      if (workspace !== undefined && workspace.chatId !== 0) {
        const shared = groupWorkspaceEntries(workspace.chatId).length > 1
        await runGroupCommand(
          workspace.chatId,
          0,
          shared ? `/new ${workspaceId} ${value}` : `/new ${value}`,
          prompt.userId,
        )
        await finish(`workspace:${workspaceId}`)
      } else {
        await editRichView(prompt.chatId, prompt.messageId, noticeScreen('New session', 'this workspace has no group yet — link one first.', 'sessions'))
      }
      return true
    }
    if (prompt.kind === 'session-rename') {
      const [workspaceId, sessionId] = (prompt.context ?? '').split(':')
      const workspace = workspaceId === undefined ? undefined : bindings.workspaces[workspaceId]
      const found = workspace === undefined || workspaceId === undefined || sessionId === undefined || workspace.chatId === 0
        ? undefined
        : sessionsOfWorkspace(bindings, workspace.chatId, workspaceId).find(([, bound]) => bound.sessionId === sessionId)
      if (workspace !== undefined && workspace.chatId !== 0 && sessionId !== undefined && found !== undefined) {
        await runGroupCommand(workspace.chatId, found[0], `/rename ${sessionId} ${value}`, prompt.userId)
        await finish(`session:${workspaceId}:${sessionId}`)
      } else {
        await editRichView(prompt.chatId, prompt.messageId, noticeScreen('Rename session', 'the session is no longer available.', 'sessions'))
      }
      return true
    }
    if (prompt.kind === 'component-port') {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        await editRichView(prompt.chatId, prompt.messageId, noticeScreen('Port', 'send a port between 1024 and 65535.', prompt.returnTarget))
        return true
      }
      const name = prompt.context
      if (name === undefined) return true
      const result = await postComponent(name, 'configure', port)
      await editRichView(prompt.chatId, prompt.messageId, noticeScreen('Components', result, `component:${name}`))
      return true
    }
    if (prompt.kind === 'devtool-sdk') {
      if (!value.startsWith('/')) {
        await editRichView(prompt.chatId, prompt.messageId, noticeScreen('iOS SDK', 'send an absolute path to Xcode.xip, Xcode.app or darwin.xtoolsdk.', 'devtool:ios'))
        return true
      }
      await editRichView(prompt.chatId, prompt.messageId, noticeScreen('iOS SDK', 'validating the file and handing the job to the updater…', 'devtool:ios'))
      await startDevtoolsJob(prompt.chatId, prompt.messageId, { action: 'sdk', path: value }, 'Install Darwin SDK')
      return true
    }

    if (prompt.kind === 'timezone') {
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: value })
      } catch {
        await editRichView(prompt.chatId, prompt.messageId, noticeScreen('Timezone', 'that is not a known IANA time zone.', 'settings'))
        return true
      }
      await handleControl({ ...message, text: `/timezone ${value}` }, `/timezone ${value}`)
      await finish('settings')
      return true
    }
    if (prompt.kind === 'firewall-port') {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        await editRichView(prompt.chatId, prompt.messageId, noticeScreen('Firewall', 'send a port between 1 and 65535.', 'settings'))
        return true
      }
      await handleControl({ ...message, text: `/firewall allow ${String(port)}` }, '/firewall allow')
      await finish('settings')
      return true
    }
    return true
  }

  const handleRichCallback = async (query: TgCallbackQuery): Promise<void> => {
    const message = query.message
    if (message === undefined) {
      await client.answerCallbackQuery(query.id, 'this card is too old').catch(() => undefined)
      return
    }
    const chatId = message.chat.id
    const messageId = message.message_id
    const answer = (text: string): Promise<void> => client.answerCallbackQuery(query.id, text).then(() => undefined, () => undefined)
    if (!isAllowed(query.from?.id)) {
      await answer('not authorized')
      return
    }
    const data = (query.data ?? '').slice('rc:'.length)
    const screen = bindings.panelMessage?.messageId === messageId ? bindings.panelMessage.screen : undefined
    const back = screen === 'home' || screen === 'system' || screen === 'sessions' ? screen : 'home'

    if (data.startsWith('n:')) {
      cardPrompt = undefined
      const target = data.slice(2)
      await answer('…')
      if (target === 'panel') {
        await postPanel(chatId)
        return
      }
      const resolved = resolveCardTarget(target) ?? 'home'
      if (!await editRichCard(chatId, messageId, resolved)) {
        await postRichCard(chatId, resolved)
      }
      return
    }

    if (!data.startsWith('a:')) {
      await answer('unknown action')
      return
    }
    const action = data.slice(2)

    if (action === 'back') {
      await answer('…')
      await editRichCard(chatId, messageId, screen ?? 'home')
      return
    }

    if (action === 'web') {
      await answer('…')
      const invitation = await webInvitation()
      if (invitation === undefined || invitation.url === invitation.root) {
        await editRichView(chatId, messageId, richNotice('Web UI', 'no signed web link on this runtime — use /web', back))
        return
      }
      await editRichView(chatId, messageId, {
        screen: 'system',
        title: 'Web UI',
        version: connectorVersion(),
        back,
        note: invitation.oneUse
          ? 'single-use sign-in link — it expires shortly; treat it like a password.'
          : 'this link signs you in — treat it like a password.',
        actions: [{ label: 'Open web UI', href: invitation.url }],
        caption: 'control · web ui',
      })
      return
    }

    if (action === 'restart' || action === 'restart!') {
      if (!isAdmin(query.from?.id)) {
        await answer('only the admin can restart')
        await editRichView(chatId, messageId, richNotice('Restart', 'only the admin can restart', back))
        return
      }
      if (supervisor === undefined) {
        await answer('no supervisor')
        await editRichView(chatId, messageId, richNotice('Restart', 'this runtime has no supervisor — restart it from the host', back))
        return
      }
      if (action === 'restart') {
        await answer('…')
        await editRichView(chatId, messageId, {
          screen: 'system',
          title: 'Restart dsh?',
          version: connectorVersion(),
          back,
          lines: [
            { k: 'effect', v: 'every running turn stops' },
            { k: 'after', v: 'a trial opens; commit or roll back' },
          ],
          actions: [
            { label: 'Restart', act: 'restart!', tone: 'bad' },
            { label: 'Cancel', act: 'back' },
          ],
          caption: 'control · restart',
        })
        return
      }
      await answer('restarting…')
      await editRichView(chatId, messageId, richNotice('Restarting', 'the bot reconnects in a moment — /start when it is back', 'home'))
      try {
        await flushOffset()
        await supervisor.restart(true)
      } catch (error) {
        logger.warn(`dsh-telegram-connector: rich restart failed: ${String(error)}`)
      }
      return
    }

    if (action.startsWith('model:')) {
      if (!isAdmin(query.from?.id)) {
        await answer('only the admin can change models')
        return
      }
      const route = action.slice('model:'.length)
      const [provider, model] = route.split('/')
      const context = sessionContext()
      if (provider === undefined || model === undefined || context === undefined) {
        await answer('unknown model')
        return
      }
      const workspace = bindings.workspaces[context.workspaceId]
      if (workspace === undefined || workspace.chatId === 0) {
        await answer('unknown workspace')
        return
      }
      const found = sessionsOfWorkspace(bindings, workspace.chatId, context.workspaceId).find(([, bound]) => bound.sessionId === context.sessionId)
      if (found === undefined) {
        await answer('unknown session')
        return
      }
      const catalog = await modelCatalog()
      if (catalog.length > 0 && !catalog.some((entry) => entry.provider === provider && entry.model === model)) {
        await answer('not in the catalog')
        return
      }
      await chooseModel(found[1], { provider, model })
      await answer('model set')
      await editRichCard(chatId, messageId, `session:${context.workspaceId}:${context.sessionId}`)
      return
    }

    if (action === 'forget' || action === 'forget!') {
      if (!isAdmin(query.from?.id)) {
        await answer('only the admin can forget sessions')
        return
      }
      const context = sessionContext()
      if (context === undefined) {
        await answer('stale card')
        return
      }
      if (action === 'forget') {
        await answer('…')
        await editRichView(chatId, messageId, {
          screen: 'session',
          title: 'Forget this session?',
          version: connectorVersion(),
          back,
          note: 'the message becomes untraceable here; the topic and the session stay.',
          actions: [
            { label: 'Forget', act: 'forget!', tone: 'bad' },
            { label: 'Cancel', act: 'back' },
          ],
          caption: 'control · forget',
        })
        return
      }
      const workspace = bindings.workspaces[context.workspaceId]
      if (workspace === undefined || workspace.chatId === 0) {
        await answer('unknown workspace')
        return
      }
      const found = sessionsOfWorkspace(bindings, workspace.chatId, context.workspaceId).find(([, bound]) => bound.sessionId === context.sessionId)
      if (found === undefined) {
        await answer('unknown session')
        return
      }
      removeSession(bindings, workspace.chatId, found[0])
      await persist()
      await answer('forgotten')
      await editRichCard(chatId, messageId, `workspace:${context.workspaceId}`)
      return
    }

    if (action === 'prompt:cancel') {
      const target = cardPrompt?.returnTarget ?? screen ?? 'home'
      cardPrompt = undefined
      await answer('cancelled')
      await editRichCard(chatId, messageId, target)
      return
    }

    if (action === 'plugins:refresh') {
      await answer('…')
      await editRichCard(chatId, messageId, 'plugins')
      return
    }

    if (action === 'plugin:add') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can install plugins')
      await answer('…')
      await startCardPrompt(
        chatId, messageId, query.from?.id, 'plugin-add', undefined,
        'Add plugin',
        'Send a package spec in this chat: an npm name, GitHub URL, tarball, or path.',
      )
      return
    }

    if (action === 'plugin:toggle') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change plugins')
      const plugin = await currentPlugin()
      if (plugin === undefined) return answer('stale card — open Plugins again')
      if (plugin.name === SELF_BUNDLE) return answer('that bundle serves this chat — change it from the host')
      await runDelegatedCommand(
        message, query,
        `/plugins ${plugin.enabled ? 'disable' : 'enable'} ${plugin.name}`,
        'Plugins',
        `plugin:${plugin.name}`,
      )
      return
    }

    if (action === 'plugin:update') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can update plugins')
      const plugin = await currentPlugin()
      if (plugin === undefined) return answer('stale card — open Plugins again')
      await runDelegatedCommand(
        message, query,
        `/system update plugin ${plugin.name}`,
        'Plugins',
        `plugin:${plugin.name}`,
      )
      return
    }

    if (action === 'plugin:remove') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can remove plugins')
      const plugin = await currentPlugin()
      if (plugin === undefined) return answer('stale card — open Plugins again')
      if (plugin.name === SELF_BUNDLE) return answer('that bundle serves this chat — remove it from the host')
      await answer('…')
      await editRichView(chatId, messageId, {
        screen: 'plugin:remove',
        title: 'Remove plugin?',
        version: '',
        back: `plugin:${plugin.name}`,
        note: `${plugin.name} leaves the profile. Its rows stop; files and configuration it wrote stay.`,
        actions: [
          { label: 'Remove', act: 'plugin:remove!', tone: 'bad' },
          { label: 'Cancel', act: 'back' },
        ],
        caption: 'control · plugins',
      })
      return
    }

    if (action === 'plugin:remove!') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can remove plugins')
      const plugin = await currentPlugin()
      if (plugin === undefined) return answer('stale card — open Plugins again')
      await runDelegatedCommand(
        message, query,
        `/plugins remove ${plugin.name}`,
        'Plugins',
        `plugin:${plugin.name}`,
      )
      return
    }

    if (action === 'plugin:approve') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can approve build scripts')
      await runDelegatedCommand(message, query, '/plugins approve', 'Plugins', 'plugins')
      return
    }

    if (action === 'component:toggle' || action === 'component:refresh' || action === 'component:port') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change components')
      const component = currentComponent()
      if (component === undefined) return answer('stale card — open Components again')
      if (action === 'component:port') {
        await answer('…')
        await startCardPrompt(
          chatId, messageId, query.from?.id, 'component-port', component.name,
          'Change port',
          'Send a port between 1024 and 65535 in this chat.',
        )
        return
      }
      if (action === 'component:refresh') {
        await answer('…')
        await editRichCard(chatId, messageId, `component:${component.name}`)
        return
      }
      await answer('…')
      const result = await postComponent(component.name, component.enabled ? 'disable' : 'enable')
      await editRichView(chatId, messageId, noticeScreen('Components', result, `component:${component.name}`))
      return
    }

    if (action === 'updates' || action === 'update:connector' || action === 'update:penpot'
      || action === 'update:setup' || action === 'update:plugins') {
      await answer('…')
      const target = action === 'updates' ? 'updates' : action
      if (!await editRichCard(chatId, messageId, target)) {
        await postRichCard(chatId, target)
      }
      return
    }

    if (action === 'updates:check') {
      await answer('checking…')
      await editRichView(chatId, messageId, noticeScreen('Updates', 'checking the newest releases — this can take a minute on a slow link.', 'updates'))
      try {
        const snapshot = await refreshUpdates()
        await editRichView(chatId, messageId, updatesScreen(snapshot))
      } catch (error) {
        await editRichView(chatId, messageId, noticeScreen('Updates', `check failed: ${String(error)}`, 'updates'))
      }
      return
    }

    if (action === 'update:start') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can update')
      const current = screen?.startsWith('update:') ? screen.slice('update:'.length) : undefined
      if (current === undefined) return answer('stale card — open Updates again')
      const command = current === 'connector'
        ? '/system update connector'
        : current === 'penpot'
          ? '/system update penpot'
          : current === 'setup'
            ? '/system update setup'
            : undefined
      if (command === undefined) return answer('unknown update target')
      await runDelegatedCommand(message, query, command, 'Updates', 'updates')
      return
    }

    if (action === 'devtools:refresh') {
      await answer('…')
      devtoolsCache = undefined
      const target = screen === 'devtool:ios' || screen === 'devtool:android' ? screen : 'devtools'
      await editRichCard(chatId, messageId, target)
      return
    }

    if (action === 'devtools:cancel') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can cancel a toolchain job')
      await answer('…')
      try {
        const response = await updaterFetch('/cancel', {})
        await editRichView(chatId, messageId, noticeScreen('Mobile toolchains', response.status === 202 ? 'cancel requested; the updater will stop the process group.' : `the updater answered ${String(response.status)}.`, 'devtools'))
      } catch (error) {
        await editRichView(chatId, messageId, noticeScreen('Mobile toolchains', `cannot reach the updater: ${String(error)}`, 'devtools'))
      }
      return
    }

    if (action === 'devtool:install' || action === 'devtool:remove') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change toolchains')
      const toolId = currentDevtool()
      if (toolId === undefined) return answer('stale card — open Mobile toolchains again')
      const status = await loadDevtoolsStatus()
      const tool = status.tools.find((entry) => entry.id === toolId)
      if (tool === undefined) return answer('stale card — open Mobile toolchains again')
      await answer('…')
      await editRichView(chatId, messageId, devtoolConfirm(tool, action === 'devtool:install' ? 'install' : 'remove'))
      return
    }

    if (action === 'devtool:install!' || action === 'devtool:remove!') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change toolchains')
      const toolId = currentDevtool()
      if (toolId === undefined) return answer('stale card — open Mobile toolchains again')
      await answer('…')
      await startDevtoolsJob(chatId, messageId, {
        action: action === 'devtool:install!' ? 'install' : 'remove',
        tools: toolId,
      }, action === 'devtool:install!' ? 'Install toolchain' : 'Remove toolchain')
      return
    }

    if (action === 'devtool:sdk') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can install the iOS SDK')
      await answer('…')
      await startCardPrompt(
        chatId, messageId, query.from?.id, 'devtool-sdk', undefined,
        'Install Darwin SDK',
        'Send the absolute path to Xcode.xip (or Xcode.app / darwin.xtoolsdk) on this host. Apple login is not required.',
      )
      return
    }

    if (action === 'devtool:auth-help') {
      await answer('…')
      await editRichView(chatId, messageId, devtoolAuthHelp())
      return
    }

    if (action === 'devtool:logout') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can log out Apple')
      await answer('…')
      await editRichView(chatId, messageId, {
        screen: 'devtool:ios',
        title: 'Log out of Apple?',
        version: '',
        back: 'devtool:ios',
        note: 'This removes the token from dsh home. Builds continue; device deploy needs a new login.',
        actions: [
          { label: 'Logout', act: 'devtool:logout!', tone: 'bad' },
          { label: 'Cancel', act: 'back' },
        ],
        caption: 'control · mobile toolchains · logout',
      })
      return
    }

    if (action === 'devtool:logout!') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can log out Apple')
      await answer('…')
      await startDevtoolsJob(chatId, messageId, { action: 'logout' }, 'Apple logout')
      return
    }

    if (action === 'system:updates') {
      await answer('…')
      await editRichCard(chatId, messageId, 'updates')
      return
    }

    if (action === 'system:restartnow') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can restart')
      if (supervisor === undefined) return answer('no supervisor')
      await answer('…')
      await editRichView(chatId, messageId, {
        screen: 'system',
        title: 'Restart now?',
        version: connectorVersion(),
        back: 'system',
        note: 'no trial: the current state becomes the rollback point and every running turn stops.',
        actions: [
          { label: 'Restart now', act: 'system:restartnow!', tone: 'bad' },
          { label: 'Cancel', act: 'back' },
        ],
        caption: 'control · restart',
      })
      return
    }

    if (action === 'system:restartnow!') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can restart')
      if (supervisor === undefined) return answer('no supervisor')
      await answer('restarting…')
      await editRichView(chatId, messageId, noticeScreen('Restarting', 'the bot reconnects in a moment.', 'home'))
      try {
        await flushOffset()
        await supervisor.restart(false)
      } catch (error) {
        logger.warn(`dsh-telegram-connector: card restart now failed: ${String(error)}`)
      }
      return
    }

    if (action === 'system:cancel') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can cancel an update')
      await answer('…')
      try {
        const response = await updaterFetch('/cancel', {})
        await editRichView(
          chatId, messageId,
          noticeScreen('Update', response.status === 202 ? 'cancel requested; the updater reports the result.' : `the updater answered ${String(response.status)}.`, 'system'),
        )
      } catch (error) {
        await editRichView(chatId, messageId, noticeScreen('Update', `cannot reach the updater: ${String(error)}`, 'system'))
      }
      return
    }

    if (action === 'system:takechat') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can move the control chat')
      await runDelegatedCommand(message, query, '/system takechat', 'System', 'system')
      return
    }

    if (action === 'setting:timezone') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change the timezone')
      await answer('…')
      await startCardPrompt(
        chatId, messageId, query.from?.id, 'timezone', undefined,
        'Timezone',
        'Send an IANA time zone in this chat, for example Europe/Minsk.',
      )
      return
    }

    if (action === 'setting:reactions') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change reactions')
      await runDelegatedCommand(message, query, '/reactions', 'Settings', 'settings')
      return
    }

    if (action === 'setting:firewallport') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change the firewall')
      await answer('…')
      await startCardPrompt(
        chatId, messageId, query.from?.id, 'firewall-port', undefined,
        'Allow web port',
        'Send the port to allow through ufw in this chat.',
      )
      return
    }

    if (action === 'setting:firewall') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change the firewall')
      await runDelegatedCommand(message, query, '/firewall', 'Settings', 'settings')
      return
    }

    if (action === 'setting:takechat') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can move the control chat')
      await runDelegatedCommand(message, query, '/system takechat', 'Settings', 'settings')
      return
    }

    if (action === 'workspace:new') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can create workspaces')
      await answer('…')
      await startCardPrompt(
        chatId, messageId, query.from?.id, 'workspace-new', undefined,
        'New workspace',
        'Send the workspace name in this chat, for example design-system.',
      )
      return
    }

    if (action === 'workspace:session') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can create sessions')
      const workspaceId = screen?.startsWith('workspace:') ? screen.slice('workspace:'.length) : undefined
      if (workspaceId === undefined || bindings.workspaces[workspaceId] === undefined) return answer('stale card — open Sessions again')
      await answer('…')
      await startCardPrompt(
        chatId, messageId, query.from?.id, 'session-new', workspaceId,
        'New session',
        'Send the session title in this chat; the topic is created in the workspace group.',
      )
      return
    }

    if (action === 'session:panel') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can manage sessions')
      const current = richSession()
      if (current === undefined) return answer('stale card — open Sessions again')
      const view = sessionPanelView(current)
      if (view === undefined) return answer('stale card — open Sessions again')
      await answer('…')
      await editRichView(chatId, messageId, view)
      return
    }

    if (action === 'session:read' || action === 'session:unread') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change the read state')
      const current = richSession()
      if (current === undefined) return answer('stale card — open Sessions again')
      await answer('…')
      const result = await markSessionReadState(current.sessionId, action === 'session:unread')
      if (!result.ok) {
        await editRichView(chatId, messageId, richNotice('Session read state', result.message, 'session'))
        return
      }
      await editRichCard(chatId, messageId, `session:${current.workspaceId}:${current.sessionId}`)
      return
    }

    if (action === 'session:manage' || action === 'session:rename' || action === 'session:close' || action === 'session:close!') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can manage sessions')
      const current = richSession()
      if (current === undefined) return answer('stale card — open Sessions again')
      if (action === 'session:manage') {
        await answer('…')
        await editRichView(chatId, messageId, {
          screen: 'session:manage',
          title: 'Manage session',
          version: '',
          back: 'session',
          lines: [
            { k: 'workspace', v: bindings.workspaces[current.workspaceId]?.title ?? current.workspaceId },
            { k: 'topic', v: current.threadId === 0 ? 'General' : `#${String(current.threadId)}` },
          ],
          actions: [
            { label: 'Rename', act: 'session:rename' },
            { label: 'Close', act: 'session:close', tone: 'bad' },
            { label: 'Forget', act: 'forget', tone: 'bad' },
          ],
          caption: 'control · session',
        })
        return
      }
      if (action === 'session:rename') {
        await answer('…')
        await startCardPrompt(
          chatId, messageId, query.from?.id, 'session-rename',
          `${current.workspaceId}:${current.sessionId}`,
          'Rename session',
          'Send the new title in this chat; the topic name follows.',
        )
        return
      }
      if (action === 'session:close') {
        await answer('…')
        await editRichView(chatId, messageId, {
          screen: 'session:close',
          title: 'Close session?',
          version: '',
          back: 'session',
          note: 'the session is archived and its topic is closed. Reopen from the topic or the group.',
          actions: [
            { label: 'Close session', act: 'session:close!', tone: 'bad' },
            { label: 'Cancel', act: 'back' },
          ],
          caption: 'control · session',
        })
        return
      }
      const workspace = bindings.workspaces[current.workspaceId]
      if (workspace === undefined || workspace.chatId === 0) return answer('no group for this workspace')
      await answer('closing…')
      await runGroupCommand(workspace.chatId, current.threadId, `/close ${current.sessionId}`, query.from?.id)
      await editRichCard(chatId, messageId, `workspace:${current.workspaceId}`)
      return
    }

    if (action === 'workspace:link' || action === 'workspace:remove' || action === 'workspace:remove!' || action === 'workspace:archive' || action === 'workspace:archive!') {
      if (!isAdmin(query.from?.id)) return answer('only the admin can change workspaces')
      const workspaceId = screen?.startsWith('workspace:') ? screen.slice('workspace:'.length) : undefined
      const workspace = workspaceId === undefined ? undefined : bindings.workspaces[workspaceId]
      if (workspaceId === undefined || workspace === undefined) return answer('stale card — open Sessions again')
      if (action === 'workspace:link') {
        await runDelegatedCommand(message, query, `/workspace link ${workspace.title}`, 'Workspaces', `workspace:${workspaceId}`)
        return
      }
      if (action === 'workspace:archive') {
        await answer('…')
        const sessions = sortedSessions(workspaceId)
        await editRichView(chatId, messageId, {
          screen: 'workspace:archive',
          title: 'Archive all sessions?',
          version: '',
          back: `workspace:${workspaceId}`,
          note: `All sessions in ${workspace.title} are archived and their topics close. Reopen from a topic or the group.`,
          actions: [
            { label: `Archive ${String(sessions.length)} sessions`, act: 'workspace:archive!', tone: 'bad' },
            { label: 'Cancel', act: 'back' },
          ],
          caption: 'control · workspaces',
        })
        return
      }
      if (action === 'workspace:archive!') {
        await answer('archiving…')
        const registry = registryOf(ctx)
        if (registry === undefined) {
          await editRichView(chatId, messageId, richNotice('Archive all', 'this runtime has no workspace registry — nothing was archived.', `workspace:${workspaceId}`))
          return
        }
        const boundSessions = sortedSessions(workspaceId)
        const unbound = (registry.get(workspaceId)?.sessionIds ?? [])
          .filter((id) => !boundSessions.some(([, bound]) => bound.sessionId === id))
        let archived = 0
        let failed = 0
        for (const [threadId, bound] of boundSessions) {
          try {
            await registry.archiveSession(bound.sessionId, { stopActivity: true })
            await closeTopic(workspace.chatId, threadId)
            clearStagedForTopic(workspace.chatId, threadId)
            archived += 1
          } catch {
            failed += 1
          }
        }
        for (const sessionId of unbound) {
          try {
            await registry.archiveSession(sessionId, { stopActivity: true })
            archived += 1
          } catch {
            failed += 1
          }
        }
        if (failed > 0) {
          await editRichView(chatId, messageId, richNotice(
            'Archive all',
            `archived ${String(archived)} session${archived === 1 ? '' : 's'} · ${String(failed)} failed`,
            `workspace:${workspaceId}`,
          ))
        } else {
          await editRichCard(chatId, messageId, `workspace:${workspaceId}`)
        }
        return
      }
      if (action === 'workspace:remove') {
        await answer('…')
        await editRichView(chatId, messageId, {
          screen: 'workspace:remove',
          title: 'Remove workspace?',
          version: '',
          back: `workspace:${workspaceId}`,
          note: `${workspace.title} is unregistered and its session topics are deleted. Other workspaces in the group stay.`,
          actions: [
            { label: 'Remove', act: 'workspace:remove!', tone: 'bad' },
            { label: 'Cancel', act: 'back' },
          ],
          caption: 'control · workspaces',
        })
        return
      }
      await runDelegatedCommand(message, query, `/workspace remove ${workspace.title}`, 'Workspaces', 'sessions')
      return
    }

    if (action === 'web:send') {
      await answer('…')
      const sent = await sendWebLink(chatId)
      await editRichView(
        chatId, messageId,
        noticeScreen('Web UI', sent ? 'the signed link was sent below.' : 'no signed link is available on this runtime.', 'web'),
      )
      return
    }

    await answer('unknown action')
  }

  /**
   * Answer a request from the panel. A widget may ask for a fresh snapshot in
   * the background once every five seconds, and the answer must fit 1024 bytes;
   * `panelSpaces` drops rows rather than fail.
   */
  /** A synthetic control-chat message so widget rows reuse the command handlers. */
  const widgetMessage = (query: TgWidgetQuery): TgMessage | undefined => {
    const chat = query.chat
    if (chat === undefined) return undefined
    return {
      message_id: query.message_id ?? 0,
      chat,
      from: query.from,
      is_topic_message: false,
    }
  }

  /**
   * Answer a request from the control center.
   *
   * Every answer is a compact JSON object (`k` is the kind) capped at 1024
   * bytes. Irreversible actions are not performed here without their existing
   * confirmation: restart is safe because the supervisor announces the trial,
   * while update and plugin management delegate to the chat cards that carry
   * the confirmation and the rollback window.
   */
  const panelDevtoolsPayload = (status: DevtoolsStatus): string => {
    const toolMetaText = (tool: DevtoolsStatus['tools'][number]): string => {
      if (!tool.installed) return tool.missing ?? 'not installed'
      return [
        ...tool.versions,
        ...(tool.sdk === undefined ? [] : [`SDK ${tool.sdk}`]),
        ...(tool.auth === undefined ? [] : [tool.auth]),
      ].join(' · ')
    }
    const data: PanelDevtools = {
      requested: status.requested,
      tools: status.tools.map((tool) => ({
        id: tool.id,
        label: tool.label,
        installed: tool.installed,
        meta: toolMetaText(tool),
      })),
      ...(status.job === undefined ? {} : { job: {
        ...(status.job.action === undefined ? {} : { action: status.job.action }),
        ...(status.job.state === undefined ? {} : { state: status.job.state }),
        ...(status.job.stage === undefined ? {} : { stage: status.job.stage }),
      } }),
    }
    return panelDevtools(data)
  }

  const handleWidgetQuery = async (query: TgWidgetQuery): Promise<void> => {
    const answer = async (data: string): Promise<void> => {
      await client.answerWidgetQuery(query.id, data).catch((error: unknown) => {
        // Telegram refuses a query older than 15 seconds; the widget has already
        // shown its timeout, so this is not worth a warning on every refresh.
        if (error instanceof TelegramApiError && /too old/i.test(error.description)) return
        logger.warn(`dsh-telegram-connector: cannot answer a widget query: ${String(error)}`)
      })
    }
    if (!isAllowed(query.from?.id)) {
      await answer(panelError('not authorized'))
      return
    }
    if (bindings.update !== undefined) {
      await answer(panelError('system update pending'))
      return
    }
    const data = query.data ?? ''
    if (data.startsWith('a:')) logger.info(`dsh-telegram-connector: widget action ${data}`)

    if (data === 'd') {
      const status = await loadDevtoolsStatus(true)
      return answer(panelDevtoolsPayload(status))
    }

    if (data === 'a:d:card') {
      const chatId = query.chat?.id ?? bindings.controlChatId
      if (chatId === undefined) return answer(panelError('no chat'))
      await answer(panelOk('opening the chat card'))
      await postCard(chatId, 'devtools')
      return
    }

    if (data.startsWith('a:d:install:')) {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can install toolchains'))
      const tool = data.slice('a:d:install:'.length)
      if (tool !== 'ios' && tool !== 'android') return answer(panelError('unknown toolchain'))
      try {
        const response = await updaterFetch('/devtools', { action: 'install', tools: tool })
        if (!response.ok) return answer(panelError(await updaterFailure(response)))
        return answer(panelOk('install started'))
      } catch (error) {
        return answer(panelError(`cannot reach the updater: ${String(error)}`))
      }
    }

    if (data.startsWith('n:')) {
      const target = data.slice(2)
      const chatId = query.chat?.id ?? bindings.controlChatId
      if (chatId === undefined) return answer(panelError('no chat'))
      await answer(panelOk('opening…'))
      if (target === 'panel') {
        await postPanel(chatId)
        return
      }
      const resolved = resolveCardTarget(target) ?? 'home'
      if (!await postCard(chatId, resolved)) logger.warn(`dsh-telegram-connector: no card for ${resolved}`)
      return
    }

    if (data === 'a:restart') {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can restart'))
      if (supervisor === undefined) return answer(panelError('this runtime has no supervisor'))
      return answer(JSON.stringify({
        k: 'q',
        m: 'Restart dsh? Every running turn stops; a trial opens.',
        a: 'restart!',
        l: 'Restart',
      }))
    }

    if (data === 'a:restart!') {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can restart'))
      if (supervisor === undefined) return answer(panelError('this runtime has no supervisor'))
      await answer(panelOk('restarting — the bot reconnects in a moment'))
      try {
        await flushOffset()
        await supervisor.restart(true)
      } catch (error) {
        logger.warn(`dsh-telegram-connector: card restart failed: ${String(error)}`)
      }
      return
    }

    if (data.startsWith('a:model:')) {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can change models'))
      const route = data.slice('a:model:'.length)
      const [provider, model] = route.split('/')
      if (provider === undefined || model === undefined) return answer(panelError('bad model route'))
      const context = sessionContext()
      if (context === undefined) return answer(panelError('open a session card first'))
      const workspace = bindings.workspaces[context.workspaceId]
      if (workspace === undefined || workspace.chatId === 0) return answer(panelError('no such workspace'))
      const found = sessionsOfWorkspace(bindings, workspace.chatId, context.workspaceId).find(([, bound]) => bound.sessionId === context.sessionId)
      if (found === undefined) return answer(panelError('no such session'))
      const catalog = await modelCatalog()
      if (catalog.length > 0 && !catalog.some((entry) => entry.provider === provider && entry.model === model)) {
        return answer(panelError('that model is not in the catalog'))
      }
      const [, bound] = found
      await chooseModel(bound, { provider, model })
      return answer(JSON.stringify({ k: 'n', t: 'session' }))
    }

    if (data === 'a:forget' || data === 'a:forget!') {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can forget sessions'))
      const context = sessionContext()
      if (context === undefined) return answer(panelError('open a session card first'))
      if (data === 'a:forget') {
        return answer(JSON.stringify({
          k: 'q',
          m: 'Forget this session? The topic and the session stay.',
          a: 'forget!',
          l: 'Forget',
        }))
      }
      const workspace = bindings.workspaces[context.workspaceId]
      if (workspace === undefined || workspace.chatId === 0) return answer(panelError('no such workspace'))
      const found = sessionsOfWorkspace(bindings, workspace.chatId, context.workspaceId).find(([, bound]) => bound.sessionId === context.sessionId)
      if (found === undefined) return answer(panelError('no such session'))
      removeSession(bindings, workspace.chatId, found[0])
      await persist()
      return answer(JSON.stringify({ k: 'n', t: 'workspace' }))
    }

    if (data === 's') return answer(panelStatus(panelState()))
    if (data === 'w') return answer(panelSpaces(panelState()))

    if (data === 'c') {
      try {
        return answer(panelComponents(await fetchComponents()))
      } catch (error) {
        logger.warn(`dsh-telegram-connector: components unavailable in the panel: ${String(error)}`)
        return answer(panelError('the updater did not answer'))
      }
    }

    const panelPluginsNow = async (): Promise<PanelPlugin[] | undefined> => {
      const bundles = await pluginBundles()
      if (bundles === undefined) return undefined
      return bundles
        .filter((bundle) => bundle.installed !== false)
        .map((bundle) => ({ name: bundle.name, version: bundle.version, enabled: bundle.enabled }))
    }

    const openTrial = async (): Promise<PanelTrial | undefined> => {
      if (supervisor === undefined) return undefined
      try {
        const status = await supervisor.status()
        if (status.trial === null) return undefined
        return { id: status.trial.id, deadline: status.trial.deadline }
      } catch {
        return undefined
      }
    }

    if (data === 'l') {
      const plugins = await panelPluginsNow()
      if (plugins === undefined) return answer(panelError('this runtime has no plugin manager'))
      return answer(panelPlugins(plugins, await openTrial()))
    }

    if (data === 'a:web') {
      const link = webLink()
      if (link.signed === undefined) {
        return answer(panelError(link.root.length === 0 ? 'no web UI' : 'no signed link — open it from the host'))
      }
      if (Buffer.byteLength(link.signed, 'utf8') > 1000) {
        return answer(panelError('the signed link is too long for the panel — use /web'))
      }
      return answer(panelWeb(link.signed))
    }

    if (data.startsWith('a:l:')) {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can change plugins'))
      const manager = pluginManager()
      if (manager === undefined) return answer(panelError('this runtime has no plugin manager'))
      const [, , name, action] = data.split(':')
      if (name === undefined || (action !== 'on' && action !== 'off')) {
        return answer(panelError('unknown plugin action'))
      }
      const bundle = await findBundle(name)
      if (bundle === undefined) return answer(panelError('no bundle matching that name'))
      const enabled = action === 'on'
      if (!enabled && bundle.name === SELF_BUNDLE) {
        return answer(panelError('that bundle serves this chat — disable it from the host'))
      }
      if (bundle.enabled === enabled) {
        const plugins = await panelPluginsNow()
        return answer(panelPlugins(plugins ?? [], await openTrial()))
      }
      // A live reload that crashes the process must already be covered by a
      // trial; without a trial the change is refused, exactly like /plugins.
      let live: PanelTrial | undefined
      if (supervisor !== undefined) {
        try {
          const opened = await supervisor.openTrial()
          if (opened.trial === undefined) throw new Error('the supervisor returned no trial')
          live = { id: opened.trial.id, deadline: opened.trial.deadline }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          return answer(panelError(`cannot open a rollback window (${detail})`))
        }
      }
      let result: ChangeResult
      try {
        result = await manager.setBundleEnabled(bundle.name, enabled)
      } catch (error) {
        if (live !== undefined) await supervisor?.abandonTrial().catch(() => undefined)
        return answer(panelError(error instanceof Error ? error.message : String(error)))
      }
      if (live !== undefined && (result.application === 'applied' || result.application === 'overridden')) {
        const plugins = await panelPluginsNow()
        return answer(panelPlugins(plugins ?? [], live))
      }
      if (live !== undefined) await supervisor?.abandonTrial().catch(() => undefined)
      const plugins = await panelPluginsNow()
      if (result.application === 'restart-required') {
        return answer(JSON.stringify({ k: 'l', l: plugins ?? [], r: 1 }))
      }
      return answer(panelError(describeChange(result, enabled ? 'enabled' : 'disabled')))
    }

    if (data === 'a:tr:c' || data === 'a:tr:r') {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can settle a trial'))
      if (supervisor === undefined) return answer(panelError('this runtime has no supervisor'))
      if (data === 'a:tr:c') {
        try {
          await supervisor.commit()
          return answer(panelOk('committed — this state is the rollback point'))
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          // A retried commit after the first one landed finds no trial; that is
          // success, not an error the user should see.
          if (/no trial/i.test(detail)) return answer(panelOk('committed — the trial already ended'))
          logger.warn(`dsh-telegram-connector: widget commit failed: ${detail}`)
          return answer(panelError(detail))
        }
      }
      // Rollback stops the runtime; answer before it goes away.
      await answer(panelOk('rolling back — the bot reconnects'))
      await supervisor.rollback('rollback from the control center').catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: panel rollback failed: ${String(error)}`)
      })
      return
    }

    if (data === 'a:rst') {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can restart'))
      if (supervisor === undefined) return answer(panelError('this runtime has no supervisor'))
      // Answer before the runtime goes away; the supervisor announces the trial
      // in the control chat on the way back up.
      await answer(panelOk('restarting — the bot reconnects in a moment'))
      try {
        await flushOffset()
        await supervisor.restart(true)
      } catch (error) {
        logger.warn(`dsh-telegram-connector: widget restart failed: ${String(error)}`)
      }
      return
    }

    // Rows that need a typed argument or a rollback window hand off to the
    // chat command that already owns the confirmation.
    const delegated: Record<string, string> = {
      'a:upd': '/system update setup',
      'a:plugins': '/plugins',
      'a:help': '/help',
    }
    const command = delegated[data]
    if (command !== undefined) {
      if (data === 'a:upd' && !isAdmin(query.from?.id)) {
        return answer(panelError('only the admin can update setup'))
      }
      const message = widgetMessage(query)
      if (message === undefined) return answer(panelError('no chat'))
      void handleControl({ ...message, text: command }, command).catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: widget ${command} failed: ${String(error)}`)
      })
      return answer(panelOk(data === 'a:upd' ? 'confirmation sent below' : 'sent below'))
    }

    if (data.startsWith('a:c:')) {
      if (!isAdmin(query.from?.id)) return answer(panelError('only the admin can change components'))
      const [, , name, action] = data.split(':')
      if (name === undefined || action === undefined) return answer(panelError('unknown component'))
      const run = action === 'on' ? 'enable' : action === 'off' ? 'disable' : action.startsWith('p') ? 'configure' : undefined
      if (run === undefined) return answer(panelError('unknown component action'))
      const port = action.startsWith('p') ? Number(action.slice(1)) : undefined
      if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
        return answer(panelError('bad port'))
      }
      const result = await postComponent(name, run, port)
      if (!result.startsWith('⏳')) return answer(panelError(result))
      try {
        return answer(panelComponents(await fetchComponents()))
      } catch {
        return answer(panelOk('accepted — tap Refresh'))
      }
    }

    return answer(panelError('unknown request'))
  }

  const controlCardText = (): string => [
    '**menu**',
    '`/system status` deployment state · `/web` signed browser link',
    '`/plugins` bundles · `/components` design stack · `/help` command manual',
  ].join('\n')

  // --- control plane (private chat) ---------------------------------------

  /** One help implementation for every surface; the registry lives in help.ts. */
  const showHelp = async (
    message: TgMessage,
    command: string,
    args: readonly string[],
    surface: Surface,
  ): Promise<void> => {
    const target = stripHelpFlag(args).join(' ').trim()
    return reply(message, target.length === 0 ? indexText(surface) : (lookupText(target, surface) ?? unknownHelp(target)))
  }

  const handleControl = async (message: TgMessage, text: string): Promise<void> => {
    // The control chat is where notices, failures and takeover cards land. It
    // used to follow whichever DM was last written to, so an allowed colleague
    // could redirect another user's notices (and their content) by messaging the
    // bot once. It is set on the first private chat and only the admin may move
    // it, with `/system takechat`.
    if (bindings.controlChatId === undefined) {
      bindings.controlChatId = message.chat.id
      await persist()
    }
    const [command, ...rest] = text.trim().split(/\s+/)
    const argument = rest.join(' ').trim()

    if (command === '/start') return postHomeMenu(message.chat.id)
    // Retired aliases stay as silent redirects so an old keyboard or muscle
    // memory still reaches the one menu; /start is the only advertised entry.
    if (command === '/menu' || command === '/panel' || command === '/dashboard') {
      return postHomeMenu(message.chat.id)
    }
    if (command === '/help') {
      return showHelp(message, command, rest, 'control')
    }
    if (hasHelpFlag(rest)) {
      return reply(message, lookupText([command ?? '', ...stripHelpFlag(rest)].join(' '), 'control') ?? indexText('control'))
    }

    if (command === '/web') return showWebLink(message)
    if (command === '/pairing') return handlePairingCommand(message, rest)
    if (command === '/workspaces') {
      await discoverRegistryWorkspaces()
      const entries = Object.entries(bindings.workspaces)
      if (entries.length === 0) {
        return reply(message, 'no workspaces yet — `/workspace new <title>`')
      }
      const registry = registryOf(ctx)
      const rows = entries.map(([id, workspace]) => {
        const shared = workspace.chatId === 0 ? 0 : groupWorkspaceEntries(workspace.chatId).length
        const sessions = registry?.get(id)?.sessionIds.length ?? 0
        const group = workspace.chatId === 0
          ? `no group — ${linkFor(id)}`
          : `group \`${workspace.chatId}\`${shared > 1 ? ` · ${String(shared)} workspaces share it` : ''}`
        return `· **${workspace.title}** — \`${id.slice(0, 8)}…\` · ${String(sessions)} session(s)\n   ${group}`
      })
      return reply(message, `**workspaces**\n${rows.join('\n')}`)
    }

    if (command === '/workspace') {
      const [sub, ...tail] = rest
      const target = tail.join(' ').trim()

      if (sub === 'new' || sub === 'link' || sub === 'rm' || sub === 'remove') {
        // Creating, adopting or forgetting a workspace changes what every user
        // in every group can reach.
        if (!requireAdmin(message)) return
      }
      if (sub === 'link' || sub === 'rm' || sub === 'remove') {
        await discoverRegistryWorkspaces()
      }

      if (sub === 'new') {
        if (target.length === 0) return reply(message, 'usage: `/workspace new <title>`')
        const path = await createTopicWorkspace(workspaceRoot, target, 0)
        let workspaceId: string | undefined
        const controller = controllerOf(ctx)
        if (controller !== undefined) {
          try {
            workspaceId = (await controller.create({ path })).workspace.workspaceId
          } catch (error) {
            logger.warn(`dsh-telegram-connector: workspace registration failed: ${String(error)}`)
          }
        }
        const id = workspaceId ?? `local-${randomUUID().slice(0, 8)}`
        bindings.workspaces[id] = { chatId: 0, path, title: target }
        // the reply below carries the link, so the reconciler must not repeat it
        reminded.add(id)
        await persist()
        return reply(
          message,
          [
            `created **${target}**`,
            `path: \`${path}\``,
            `workspace: \`${id}\``,
            '',
            'add the bot to its group:',
            linkFor(id),
            '',
            'the group must have **Topics** enabled and the bot needs admin with *Manage Topics*.',
          ].join('\n'),
        )
      }

      if (sub === 'link') {
        const found = findWorkspace(bindings, target)
        if (found === undefined) return reply(message, `no workspace matching \`${target}\``)
        reminded.add(found[0])
        return reply(message, `**${found[1].title}**\n${linkFor(found[0])}`)
      }

      if (sub === 'rm' || sub === 'remove') {
        const words = target.split(/\s+/).filter((word) => word.length > 0)
        const confirmed = words.length > 1 && words[words.length - 1] === 'confirm'
        const name = confirmed ? words.slice(0, -1).join(' ') : target
        const found = findWorkspace(bindings, name)
        if (found === undefined) return reply(message, `no workspace matching \`${name}\``)
        const [workspaceId, workspace] = found
        const rows = workspace.chatId === 0 ? [] : sessionsOfWorkspace(bindings, workspace.chatId, workspaceId)
        const preview = rows
          .slice(0, 8)
          .map(([threadId, bound]) => `· ${bound.title ?? `topic ${String(threadId)}`}`)
          .join('\n')
        const execute = async (): Promise<string> => {
          const current = bindings.workspaces[workspaceId]
          if (current === undefined) return 'already removed — nothing to do.'
          const controller = controllerOf(ctx)
          if (controller !== undefined) {
            await controller.delete({ workspaceId }).catch((error: unknown) => {
              logger.warn(`dsh-telegram-connector: workspace delete failed: ${String(error)}`)
            })
          }
          const topics = current.chatId === 0 ? 0 : sessionsOfWorkspace(bindings, current.chatId, workspaceId).length
          if (current.chatId !== 0) await clearChatSessions(current.chatId, { workspaceId })
          delete bindings.workspaces[workspaceId]
          await persist()
          if (current.chatId !== 0 && groupWorkspaceEntries(current.chatId).length === 1) {
            await retitleGroupTopics(current.chatId)
          }
          return topics === 0
            ? 'removed from DSH. The directory, its sessions and the group are untouched.'
            : `removed from DSH, and ${String(topics)} topic(s) in its group were deleted. The directory, its sessions and the group are untouched.`
        }
        if (confirmed) return reply(message, await execute())
        return askConfirm(
          message,
          [
            `**remove ${workspace.title}?**`,
            '',
            `workspace: \`${workspaceId}\``,
            rows.length === 0
              ? 'no session topics are attached.'
              : `${String(rows.length)} session topic(s) and their history will be deleted.`,
            'the directory, the DSH sessions and the group itself stay.',
            ...(preview.length === 0
              ? []
              : ['', preview, ...(rows.length > 8 ? [`· … and ${String(rows.length - 8)} more`] : [])]),
          ].join('\n'),
          rows.length === 0 ? 'Remove workspace' : `Delete ${String(rows.length)} topic(s)`,
          execute,
        )
      }

      return reply(message, 'usage: `/workspace new|link|remove …`')
    }

    if (command === '/plugins') {
      return rest.length === 0 ? pluginList(message) : handlePlugin(message, rest)
    }
    if (command === '/plugin') {
      return reply(message, '`/plugin` is now `/plugins` — for example `/plugins add <spec>` or `/plugins info <name>`.')
    }
    if (command === '/components') return manageComponents(message, rest)
    if (command === '/system') return handleSystem(message, rest)
    if (command === '/firewall') return handleFirewall(message, rest)
    if (command === '/timezone') return setTimeZone(message, argument)
    if (command === '/reactions') return handleReactions(message, rest)

    if (command === '/status') {
      return reply(message, '`/status` moved: use `/system status` for the deployment, or `/start` for the card.')
    }

    return reply(message, `unknown command \`${command ?? ''}\` — /help`)
  }

  // --- group surfaces ------------------------------------------------------

  /** Resolve a session in this group by id prefix or topic title. */
  const findSessionOf = (chatId: number, needle: string): [number, SessionBinding] | undefined => {
    const query = needle.trim().toLowerCase()
    if (query.length === 0) return undefined
    const rows = sessionsOfChat(bindings, chatId)
    const hit =
      rows.find(([, bound]) => boundedPrefix(bound.sessionId, query)) ??
      rows.find(([, bound]) => (bound.title ?? '').toLowerCase() === query) ??
      rows.find(([, bound]) => (bound.title ?? '').toLowerCase().includes(query))
    return hit
  }

  const boundedPrefix = (id: string, prefix: string): boolean => id === prefix || id.startsWith(prefix)

  /** The same lookup, restricted to one workspace's topics. */
  const findSessionInWorkspace = (
    chatId: number,
    workspaceId: string,
    needle: string,
  ): [number, SessionBinding] | undefined => {
    const query = needle.trim().toLowerCase()
    if (query.length === 0) return undefined
    const rows = sessionsOfWorkspace(bindings, chatId, workspaceId)
    return rows.find(([, bound]) => boundedPrefix(bound.sessionId, query))
      ?? rows.find(([, bound]) => (bound.title ?? '').toLowerCase() === query)
      ?? rows.find(([, bound]) => (bound.title ?? '').toLowerCase().includes(query))
  }

  /** `/dangerous cleanup [confirm]`: drop known topics that are not sessions. */
  const runCleanup = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    rest: string[],
  ): Promise<void> => {
    if (rest[0] !== 'cleanup') {
      return reply(message, '`/dangerous cleanup` — delete every known topic in this group that is not a session')
    }
    const seen = [...new Set(groupWorkspaceEntries(message.chat.id)
      .flatMap(([, candidate]) => candidate.seenThreads ?? []))]
    const unbound = seen.filter(
      (id) => id !== 0 && id !== threadId && sessionFor(bindings, message.chat.id, id) === undefined,
    )
    if (unbound.length === 0) {
      return reply(message, 'nothing to clean: every topic this group has shown me is a session')
    }
    const execute = async (): Promise<string> => {
      let deleted = 0
      for (const id of unbound) {
        await deleteTopic(message.chat.id, id)
        removeSession(bindings, message.chat.id, id)
        forgetTopicTitle(message.chat.id, id)
        runtimes.delete(runtimeKey(message.chat.id, id))
        deleted += 1
      }
      for (const [id, candidate] of groupWorkspaceEntries(message.chat.id)) {
        candidate.seenThreads = (candidate.seenThreads ?? []).filter((thread) => !unbound.includes(thread))
        bindings.workspaces[id] = candidate
      }
      await persist()
      return `deleted ${String(deleted)} unbound topic(s)`
    }
    if (rest[1] === 'confirm') {
      // Typed fallback kept for scripts; the card is the normal path.
      return reply(message, await execute())
    }
    return askConfirm(
      message,
      [
        `**delete ${String(unbound.length)} topic(s)?**`,
        '',
        `would delete: ${unbound.map((id) => `\`${id}\``).join(', ')}`,
        '',
        'their history goes with them. This cannot be undone.',
        '_Telegram does not let a bot list topics, so this covers only topics this group has shown since the bot joined. Anything older has to go by hand._',
      ].join('\n'),
      `Delete ${String(unbound.length)} topic(s)`,
      execute,
    )
  }

  /**
   * Replay the last few turns of an adopted session into its new topic. Live
   * events never re-fire, so without this a synced topic starts empty.
   */
  const backfill = async (
    chatId: number,
    threadId: number,
    sessionId: string,
    send: (chatId: number, threadId: number, markdown: string) => Promise<void> = sendTo,
  ): Promise<number> => {
    // readSession returns the complete replay-validated log; listEvents returns
    // body-free records, which is why parsing those found no text at all
    const query = serviceOf<{ readSession?: (id: string) => unknown }>(ctx, 'sessionQuery')
    if (query?.readSession === undefined) {
      stderr('backfill: no sessionQuery.readSession available')
      return 0
    }

    let events: unknown[] = []
    try {
      const read = query.readSession(sessionId)
      const log = read instanceof Promise ? await read : read
      if (Array.isArray(log)) events = log
      else if (log !== null && typeof log === 'object' && Array.isArray((log as { events?: unknown[] }).events)) {
        events = (log as { events: unknown[] }).events
      }
      stderr(`backfill: ${events.length} event(s) read for ${sessionId}`)
    } catch (error) {
      stderr(`backfill read failed: ${String(error)}`)
      return 0
    }

    type Block = { type: string; text?: string }
    type Ev = {
      type?: string
      data?: {
        message?: { content?: readonly Block[] }
        content?: readonly Block[]
        source?: { kind?: string }
      }
    }
    const quote = (text: string): string => text.split('\n').map((line) => `> ${line}`).join('\n')
    const lines: string[] = []
    for (const raw of events) {
      const ev = raw as Ev
      if (ev.type === 'user/message') {
        const text = promptText(ev.data)?.trim()
        if (text === undefined || text.length === 0) continue
        lines.push(`**you (web)**\n\n${quote(text)}`)
      } else if (ev.type === 'assistant/message') {
        const text = messageText(ev.data?.message).trim()
        if (text.length === 0) continue
        // quote both sides: a transcript where only one speaker is indented reads
        // like two different kinds of content
        lines.push(`**assistant**\n\n${quote(text)}`)
      }
    }
    const tail = lines.slice(-20)
    if (tail.length === 0) return 0
    // one message, not twenty: Telegram caps ~20 messages per minute per group and
    // a per-session replay used to trip it, which silently ate the /sync reply too
    const body = [`**history** · last ${tail.length} message(s)`, '', ...tail].join('\n\n')
    await send(chatId, threadId, body)
    return tail.length
  }

  interface LlmCatalogService {
    listProviders(): Array<{ id: string; name: string }>
    listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>>
  }

  /** The same catalog the web model picker uses, if this composition mounts it. */
  const modelCatalog = async (): Promise<Array<{ provider: string; model: string; name: string }>> => {
    const llm = serviceOf<LlmCatalogService>(ctx, 'llm')
    if (llm === undefined) return []
    const routes: Array<{ provider: string; model: string; name: string }> = []
    for (const provider of llm.listProviders()) {
      try {
        for (const model of await llm.listModels(provider.id)) {
          routes.push({ provider: provider.id, model: model.id, name: model.name })
        }
      } catch (error) {
        stderr(`model catalog: ${provider.id} unavailable: ${String(error)}`)
      }
    }
    return routes
  }

  const handleDashboard = async (message: TgMessage, workspaceId: string, workspace: WorkspaceBinding): Promise<void> => {
    const [command, ...rest] = (message.text ?? '').trim().split(/\s+/)
    const argument = rest.join(' ').trim()

    if (command === '/help' || command === '/start') {
      return showHelp(message, command, rest, 'dashboard')
    }
    if (hasHelpFlag(rest)) {
      return reply(message, lookupText([command ?? '', ...stripHelpFlag(rest)].join(' '), 'dashboard') ?? indexText('dashboard'))
    }

    if (command === '/status' && argument.length > 0) {
      const found = findSessionInWorkspace(message.chat.id, workspaceId, argument)
      if (found === undefined) {
        return reply(message, `no session matching \`${argument}\` — \`/sessions\` lists them.`)
      }
      const [threadId, bound] = found
      const runtime = runtimes.get(runtimeKey(message.chat.id, threadId))
      return reply(
        message,
        [
          `session: \`${bound.sessionId}\``,
          `title: ${bound.title ?? '—'}`,
          `topic: ${threadId}`,
          `workspace: \`${workspaceId}\``,
          `path: \`${workspace.path}\``,
          `model: \`${modelRouteOf(bound, runtime)}\``,
          `agent: ${runtime?.agent === undefined ? 'idle' : 'live'}`,
        ].join('\n'),
      )
    }

    if (command === '/sessions') {
      return reply(message, dashboardText(workspaceId, workspace))
    }

    if (command === '/workspaces') {
      const rows = groupWorkspaceEntries(message.chat.id).map(([id, candidate]) => {
        const sessions = sessionsOfWorkspace(bindings, message.chat.id, id)
        return `· **${candidate.title}** — \`${id.slice(0, 8)}…\` · ${String(sessions.length)} session(s) · prefix \`${topicPrefixOf(candidate)}\``
      })
      return reply(message, `**workspaces in this group**\n${rows.join('\n')}`)
    }

    if (command === '/status') {
      return reply(message, workspaceStatusText(workspaceId, workspace))
    }

    if (command === '/dashboard') {
      if (!requireAdmin(message)) return
      if (groupWorkspaceEntries(message.chat.id).length > 1) {
        return reply(message, 'with several workspaces in this group the dashboard is General; workspace topics are for sessions only.')
      }
      const thread = message.message_thread_id ?? 0
      if (sessionFor(bindings, message.chat.id, thread) !== undefined) {
        return reply(message, 'this topic is a session — pick a topic without a conversation to be the dashboard')
      }
      workspace.systemThreadId = thread
      bindings.workspaces[workspaceId] = workspace
      await persist()
      return postDashboardCard(message.chat.id, thread, 'group', dashboardText(workspaceId, workspace))
    }

    if (command === '/archived') {
      const archived = (registryOf(ctx)?.archivedSessionIds ?? []).map(String)
      if (archived.length === 0) return reply(message, 'nothing archived')
      const shown = sessionsOfChat(bindings, message.chat.id).map(([, session]) => session.sessionId)
      const rows = archived.map((id) => `\`${id}\`${shown.includes(id) ? ' (has topic)' : ''}`)
      const hint = groupWorkspaceEntries(message.chat.id).length > 1 ? '/unarchive <workspace> <id>' : '/unarchive <id>'
      return reply(message, `**archived sessions**\n${rows.join('\n')}\n\n\`${hint}\` restores one and gives it a topic`)
    }

    if (command === '/unarchive') {
      const needle = (rest[0] ?? '').trim()
      const registry = registryOf(ctx)
      if (registry === undefined) return reply(message, 'this composition exposes no workspace registry')

      if (needle === 'all') {
        if (groupWorkspaceEntries(message.chat.id).length > 1) {
          return reply(message, 'with several workspaces, restore one at a time: `/unarchive <workspace> <id>`. The runtime does not record which workspace an archived session belonged to.')
        }
        const ids = (registry.archivedSessionIds ?? []).map(String)
        if (ids.length === 0) return reply(message, 'nothing is archived')
        const known = new Set(sessionsOfChat(bindings, message.chat.id).map(([, bound]) => bound.sessionId))
        let restored = 0
        for (const id of ids) {
          try {
            await registry.unarchiveSession(id)
          } catch (error) {
            stderr(`unarchive ${id} failed: ${String(error)}`)
            continue
          }
          if (known.has(id)) continue
          const bare = truncate((await sessionTitleOf(id)) ?? `session ${id.slice(-6)}`, 120)
          const title = uniqueTopicTitle(message.chat.id, workspaceId, workspace, bare)
          const topic = await createTopic(message.chat.id, title)
          if (topic.threadId === undefined) break
          const threadId = topic.threadId
          setSession(bindings, message.chat.id, threadId, { workspaceId, sessionId: id, title: bare, topicTitle: title })
          topicTitles.set(topicKey(message.chat.id, threadId), title)
          bindings.topicTitles = { ...(bindings.topicTitles ?? {}), [topicKey(message.chat.id, threadId)]: title }
          await persist()
          await backfill(message.chat.id, threadId, id)
          restored += 1
        }
        return reply(message, `restored ${ids.length} archived session(s), ${restored} new topic(s) created`)
      }
      const archived = (registry.archivedSessionIds ?? []).map(String)
      const match = needle.length === 0 ? undefined : archived.find((id) => id === needle || id.startsWith(needle))
      if (match === undefined) return reply(message, 'usage: `/unarchive <id from /archived>`')
      try {
        await registry.unarchiveSession(match)
      } catch (error) {
        return reply(message, `cannot unarchive: ${String(error)}`)
      }
      // `/close` archives a session but keeps its topic, so a session usually
      // still has one. Reusing it is the only way the mirror and `/sync` keep
      // pointing at the place the user is actually looking.
      const already = sessionsOfChat(bindings, message.chat.id).find(([, bound]) => bound.sessionId === match)
      if (already !== undefined) {
        const [threadId] = already
        await client.reopenForumTopic(message.chat.id, threadId).catch(() => undefined)
        await backfill(message.chat.id, threadId, match)
        return reply(message, `restored \`${match}\` in its existing topic ${threadId}`)
      }
      const bare = `session ${match.slice(-6)}`
      const title = uniqueTopicTitle(message.chat.id, workspaceId, workspace, bare)
      const topic = await createTopic(message.chat.id, title)
      if (topic.threadId === undefined) {
        return reply(message, `restored, but the topic could not be created: ${topic.error ?? 'unknown error'}`)
      }
      const threadId = topic.threadId
      setSession(bindings, message.chat.id, threadId, { workspaceId, sessionId: match, title: bare, topicTitle: title })
      topicTitles.set(topicKey(message.chat.id, threadId), title)
      bindings.topicTitles = { ...(bindings.topicTitles ?? {}), [topicKey(message.chat.id, threadId)]: title }
      await persist()
      await backfill(message.chat.id, threadId, match)
      return reply(message, `restored \`${match}\` as topic ${threadId} — name it from this topic with \`/rename ${match} <title>\``)
    }

    if (command === '/rename' || command === '/forget' || command === '/model' || command === '/close' || command === '/reopen') {
      const [needle, ...tail] = rest
      const found = needle === undefined ? undefined : findSessionInWorkspace(message.chat.id, workspaceId, needle)
      if (found === undefined) {
        return reply(message, `no session matching \`${needle ?? ''}\` — \`/sync\` lists what exists, or use an id prefix / topic title`)
      }
      const [threadId, bound] = found
      const runtime = runtimes.get(runtimeKey(message.chat.id, threadId))

      if (command === '/rename') {
        const title = tail.join(' ').trim()
        if (title.length === 0) return reply(message, 'usage: `/rename <session> <new title>`')
        const bare = bareTopicTitle(message.chat.id, bound.workspaceId, title)
        const next = uniqueTopicTitle(message.chat.id, workspaceId, workspace, bare, threadId)
        bound.title = bare
        bound.topicTitle = next
        setSession(bindings, message.chat.id, threadId, bound)
        await persist()
        if (runtime !== undefined) renameSession(runtime, bare)
        await renameTopic(message.chat.id, threadId, next)
        await rememberTopicTitle(message.chat.id, threadId, next)
        return reply(message, `renamed to **${bare}**`)
      }

      if (command === '/forget') {
        if (runtime !== undefined) await disposeRuntime(runtime)
        clearStagedForTopic(message.chat.id, threadId)
        runtimes.delete(runtimeKey(message.chat.id, threadId))
        removeSession(bindings, message.chat.id, threadId)
        await persist()
        return reply(message, 'forgotten — the topic stays, the DSH session is untouched. `/dangerous cleanup` can delete it.')
      }

      if (command === '/model') {
        const current = modelRouteOf(bound, runtime)
        const catalog = await modelCatalog()
        if (tail.length === 0) {
          const lines = [`model for \`${bound.sessionId.slice(-8)}\` — current \`${current}\``]
          if (catalog.length === 0) {
            lines.push('', 'this runtime advertises no model catalog — set one explicitly with `/model <session> <provider>/<model>`.')
          } else {
            lines.push('', 'available:')
            for (const entry of catalog) {
              const route = `${entry.provider}/${entry.model}`
              lines.push(`· \`${route}\`${entry.name === entry.model ? '' : ` — ${entry.name}`}${route === current ? ' (current)' : ''}`)
            }
            lines.push('', `choose one with \`/model ${bound.sessionId.slice(-8)} <provider>/<model>\`.`)
          }
          return reply(message, lines.join('\n'))
        }
        const [provider, model] = tail.join(' ').split('/')
        if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
          return reply(message, `usage: \`/model <session> <provider>/<model>\`\ncurrent: \`${current}\``)
        }
        if (catalog.length > 0 && !catalog.some((entry) => entry.provider === provider && entry.model === model)) {
          return reply(message, `\`${provider}/${model}\` is not in this runtime's catalog — send \`/model ${bound.sessionId.slice(-8)}\` to list what is.`)
        }
        await chooseModel(bound, { provider, model })
        return reply(message, `model for \`${bound.sessionId.slice(-8)}\` set to \`${provider}/${model}\` — effective next turn.`)
      }

      const registry = registryOf(ctx)
      try {
        if (command === '/close') {
          await registry?.archiveSession(bound.sessionId, { stopActivity: true })
          await closeTopic(message.chat.id, threadId)
          clearStagedForTopic(message.chat.id, threadId)
        } else {
          await registry?.unarchiveSession(bound.sessionId)
          await client.reopenForumTopic(message.chat.id, threadId).catch(() => undefined)
        }
      } catch (error) {
        return reply(message, `cannot ${command === '/close' ? 'archive' : 'unarchive'}: ${String(error)}`)
      }
      return reply(message, `${command === '/close' ? 'archived' : 'restored'} \`${bound.sessionId.slice(-8)}\``)
    }

    if (command === '/sync') {
      return syncTopics(message, [[workspaceId, workspace]])
    }

    if (command === '/dangerous') {
      if (!requireAdmin(message)) return
      return runCleanup(message, workspaceId, workspace, 0, rest)
    }

    if (command === '/new') {
      const entries = groupWorkspaceEntries(message.chat.id)
      const parsed = entries.length > 1 ? workspaceFromArgument(message.chat.id, argument) : undefined
      return startSessionInWorkspace(
        message,
        parsed?.workspaceId ?? workspaceId,
        parsed?.workspace ?? workspace,
        parsed?.rest ?? argument,
      )
    }

    if (command === '/unbind') {
      // A workspace-scoped dashboard usually means "this workspace"; General in
      // a shared group has no single one and gets the normal listing.
      const scoped = rest.length === 0 || (rest.length === 1 && rest[0] === 'confirm')
      return unbindCommand(message, workspaceId, workspace, scoped ? [workspaceId, ...rest] : rest)
    }

    if (command === '/plugins' || command === '/plugin') {
      return reply(message, 'plugins are profile-global — manage them in the private chat with the bot (`/plugins`).')
    }
    if (command === '/system') {
      return reply(message, 'system commands are profile-global — use the private chat with the bot (`/system status`).')
    }

    return reply(message, 'this is the workspace dashboard — `/new` to start a session, or open one of the topics.')
  }

  /**
   * Adopt every session in the requested workspaces as a topic. `targets`
   * defaults to every workspace attached to the group; the dashboard passes
   * one workspace when it is workspace-scoped.
   */
  const syncTopics = async (
    message: TgMessage,
    requested?: Array<[string, WorkspaceBinding]>,
  ): Promise<void> => {
    const chatId = message.chat.id
    const now = Date.now()
    for (const [runningChat, startedAt] of syncingChats) {
      if (now - startedAt > 10 * 60_000) syncingChats.delete(runningChat)
    }
    if (syncingChats.has(chatId)) {
      return reply(message, 'a sync is already running in this group — wait for its status card.')
    }
    syncingChats.set(chatId, now)
    const registry = registryOf(ctx)
    if (registry === undefined) {
      syncingChats.delete(chatId)
      return reply(message, 'this composition exposes no workspace registry')
    }

    const initial = requested ?? groupWorkspaceEntries(chatId)
    if (initial.length === 0) {
      syncingChats.delete(chatId)
      return reply(message, 'this group is not attached to a workspace.\n`/bind <workspace id or title>` first.')
    }
    let entries = initial
    const missing = entries.filter(([workspaceId]) => registry.get(workspaceId) === undefined)
    let healNote = ''
    if (missing.length > 0) {
      // The bindings survived but the runtime's registry did not. Recreate it
      // from the bound path instead of refusing: that disagreement is exactly
      // what makes the web UI list no workspace while Telegram lists topics.
      const healed = await healRegistry()
      const byPath = new Map(groupWorkspaceEntries(chatId).map(([workspaceId, workspace]) => [workspace.path, [workspaceId, workspace] as [string, WorkspaceBinding]]))
      entries = entries.map(([workspaceId, workspace]) => byPath.get(workspace.path) ?? [workspaceId, workspace])
      if (healed.rebinds > 0) healNote = 'registration restored under a new id; run `/sync` again if a workspace is still missing.'
    }
    const targets = entries
      .map(([workspaceId, workspace]) => ({ workspaceId, workspace, target: registry.get(workspaceId) }))
      .filter((entry): entry is { workspaceId: string; workspace: WorkspaceBinding; target: NonNullable<ReturnType<WorkspaceRegistry['get']>> } => entry.target !== undefined)
    if (targets.length === 0) {
      syncingChats.delete(chatId)
      return reply(message, [
        `the runtime does not know ${entries.map(([, workspace]) => `\`${workspace.title}\``).join(', ')}.`,
        healNote,
        'Check that the paths exist and are directories, then run `/sync` again.',
      ].filter((line) => line.length > 0).join('\n'))
    }

    const archived = new Set((registry.archivedSessionIds ?? []).map(String))
    const targetWorkspaceIds = new Set(targets.map(({ workspaceId }) => workspaceId))

    // The workspace registry is the normal source of truth, but a session
    // created in the Web UI can be absent from its cached ownership list while
    // already existing in the session corpus. A topic for such a session would
    // otherwise never be created by `/sync`. Read the corpus once and attach
    // ordinary top-level sessions whose canonical cwd is this workspace;
    // subagent/side children are deliberately not user topics.
    const sessionQuery = serviceOf<SessionQueryService>(ctx, 'sessionQuery')
    let corpus: SessionListRecord[] | undefined
    if (sessionQuery?.listSessions !== undefined) {
      try {
        corpus = (await sessionQuery.listSessions()) as SessionListRecord[]
      } catch (error) {
        stderr(`sync: cannot list sessions for discovery: ${String(error)}`)
      }
    }
    const sessionsByWorkspace = new Map<string, string[]>()
    for (const { workspaceId, workspace, target } of targets) {
      const ids = target.sessionIds.map(String)
      const known = new Set(ids)
      const wanted = resolve(workspace.path)
      for (const record of corpus ?? []) {
        const header = record.header
        if (header === undefined || header === null || typeof header !== 'object') continue
        if (header.origin === 'subagent' || header.origin === 'side') continue
        if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) continue
        if (typeof header.id !== 'string' || typeof header.cwd !== 'string') continue
        const sessionId = header.id
        if (known.has(sessionId) || archived.has(sessionId)) continue
        let cwd = ''
        try {
          cwd = resolve(header.cwd)
        } catch {
          continue
        }
        if (cwd !== wanted) continue
        try {
          await target.attachSession(sessionId)
          known.add(sessionId)
          ids.push(sessionId)
        } catch (error) {
          stderr(`sync: cannot attach ${sessionId} to ${workspace.path}: ${String(error)}`)
        }
      }
      sessionsByWorkspace.set(workspaceId, ids)
    }
    const total = [...sessionsByWorkspace.values()].reduce((sum, ids) => sum + ids.length, 0)
    let card: TgMessage | undefined
    let lastEdit = 0
    let lastText = ''
    const renderSync = async (text: string, force = false): Promise<void> => {
      if (card === undefined) return
      if (!force && (text === lastText || Date.now() - lastEdit < 1200)) return
      lastText = text
      lastEdit = Date.now()
      await botPool.waitEdit(botPool.main, chatId)
      await client.editMessageText(chatId, card.message_id, toTelegramHtml(text), {
        parseMode: 'HTML',
      }).catch(() => undefined)
    }
    const finishSync = async (text: string): Promise<void> => {
      syncingChats.delete(chatId)
      if (card === undefined) {
        await reply(message, text)
        return
      }
      await renderSync(text, true)
    }
    try {
      await botPool.takeMain(chatId)
      card = await client.sendMessage(
        chatId,
        toTelegramHtml(`**sync** — checking ${String(total)} session(s) in ${String(targets.length)} workspace(s)…`),
        {
          parseMode: 'HTML',
          ...(message.message_thread_id === undefined ? {} : { threadId: message.message_thread_id }),
        },
      )
    } catch (error) {
      logger.warn(`dsh-telegram-connector: cannot post the sync card: ${String(error)}`)
    }
    let created = 0
    let archivedDeleted = 0
    let archivedDeleteFailed = 0
    let archivedDeleteProblem = ''
    let createFailed = 0
    let createProblem = ''
    let purged = 0
    let kept = 0
    let live = 0
    let retitled = 0
    /** Sessions that still need a topic, in workspace manual order. */
    const pending: Array<{ workspaceId: string; workspace: WorkspaceBinding; sessionId: string }> = []

    // One notice per sync, in the dashboard chat, the first time the pacing is
    // long enough to explain (or Telegram answers 429).
    let noticeSent = false
    const rateLimitNotice = async (): Promise<void> => {
      if (noticeSent) return
      noticeSent = true
      await renderSync('⏳ **sync** — waiting for Telegram\'s rate limit; it continues automatically.', true)
    }

    // Probes and topic creation must come from the main bot; they share its
    // general send budget through the pool.
    const paced = async <T>(call: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (botPool.mainWait(chatId) >= 1500) await rateLimitNotice()
        await botPool.takeMain(chatId)
        try {
          return await call()
        } catch (error) {
          if (error instanceof TelegramApiError && error.errorCode === 429) {
            await rateLimitNotice()
            botPool.block(botPool.main, chatId, Math.max(1, error.retryAfter ?? 5) * 1000)
            continue
          }
          throw error
        }
      }
      throw new Error('Telegram did not lift the rate limit')
    }

    // Decide per session, not from a pre-computed "already known" set: a binding
    // is only worth keeping if its thread still answers, and that has to be
    // checked in the same pass that would otherwise skip the session.
    let checked = 0
    const checkedSessions = new Set<string>()

    // An archived session keeps its ownership slot in DSH, so `/sync` must
    // reconcile its topic explicitly: a session archived from the Web UI has no
    // local `/close` call to close its topic, and skipping it used to leave the
    // topic (and its binding) behind forever.
    const archivedBindings = sessionsOfChat(bindings, chatId)
      .filter(([, bound]) => targetWorkspaceIds.has(bound.workspaceId) && archived.has(bound.sessionId))
    for (const [threadId, bound] of archivedBindings) {
      await renderSync(`**sync** — deleting topics for archived sessions (${String(archivedDeleted)} done)`)
      try {
        await paced(() => client.deleteForumTopic(chatId, threadId))
      } catch (error) {
        // A topic deleted by hand is already in the desired state; only a real
        // failure keeps the binding so a later sync can try again.
        if (!isTopicGone(error)) {
          archivedDeleteFailed += 1
          if (archivedDeleteProblem.length === 0) archivedDeleteProblem = topicFailureText(error)
          continue
        }
      }
      const runtime = runtimes.get(runtimeKey(chatId, threadId))
      if (runtime !== undefined) {
        await disposeRuntime(runtime)
        runtimes.delete(runtimeKey(chatId, threadId))
      }
      clearStagedForTopic(chatId, threadId)
      forgetProcessCard(bound.sessionId)
      removeSession(bindings, chatId, threadId)
      forgetTopicTitle(chatId, threadId)
      await persist()
      archivedDeleted += 1
    }

    for (const { workspaceId, workspace, target } of targets) {
      for (const raw of sessionsByWorkspace.get(workspaceId) ?? target.sessionIds.map(String)) {
        const sessionId = String(raw)
        if (checkedSessions.has(sessionId)) continue
        checkedSessions.add(sessionId)
        checked += 1
        if (archived.has(sessionId)) {
          await renderSync(`**sync** · ${String(checked)}/${String(total)} checked · adopted ${String(created)} · archived ${String(archivedDeleted)} deleted`)
          continue
        }

        const existing = sessionsOfWorkspace(bindings, chatId, workspaceId).find(([, bound]) => bound.sessionId === sessionId)
        if (existing !== undefined) {
          const [threadId, bound] = existing
          let alive = true
          let gone = false
          try {
            const probe = await paced(() => client.sendMessage(chatId, '.', { threadId }))
            await deleteMessage(chatId, probe.message_id).catch(() => undefined)
          } catch (error) {
            alive = false
            // Only a definite "this thread does not exist" is allowed to drop a
            // binding. A rate limit, a 5xx or a network blip would otherwise
            // unbind a healthy topic and mint a duplicate one next to it.
            gone = isTopicGone(error)
          }
          if (alive) {
            const expected = uniqueTopicTitle(chatId, workspaceId, workspace, bound.title ?? `session ${sessionId.slice(-6)}`, threadId)
            if (bound.topicTitle !== expected) {
              await paced(() => client.editForumTopic(chatId, threadId, truncate(expected, 128)))
              bound.topicTitle = expected
              setSession(bindings, chatId, threadId, bound)
              topicTitles.set(topicKey(chatId, threadId), expected)
              bindings.topicTitles = { ...(bindings.topicTitles ?? {}), [topicKey(chatId, threadId)]: expected }
              await persist()
              retitled += 1
            }
            if (agents.get(SessionId(sessionId)) !== undefined) live += 1
            await renderSync(`**sync** · ${String(checked)}/${String(total)} checked · adopted ${String(created)} · kept ${String(kept)}`)
            continue
          }
          if (!gone) {
            kept += 1
            continue
          }
          const runtime = runtimes.get(runtimeKey(chatId, threadId))
          if (runtime !== undefined) {
            await disposeRuntime(runtime)
            runtimes.delete(runtimeKey(chatId, threadId))
          }
          removeSession(bindings, chatId, threadId)
          forgetTopicTitle(chatId, threadId)
          purged += 1
          await persist()
        }

        pending.push({ workspaceId, workspace, sessionId })
      }
    }

    // Telegram lists topics newest first, so creating them in workspace order
    // would leave the group reading backwards. Create the last session first:
    // after the last backfill the group reads top-to-bottom like the UI, whose
    // sessionIds are in manual order. (Telegram orders the list by recency, so
    // this is a snapshot, not a setting.)
    let provisional = 0
    for (const { workspaceId, workspace, sessionId } of pending.reverse()) {
      await renderSync(`**sync** — creating topics for ${String(pending.length)} session(s) · adopted ${String(created)}`)
      const stored = await sessionTitleOf(sessionId)
      if (stored === undefined) provisional += 1
      const bare = truncate(stored ?? `session ${sessionId.slice(-6)}`, 120)
      const title = uniqueTopicTitle(chatId, workspaceId, workspace, bare)
      let topic: TopicCreation | undefined
      try {
        topic = await paced(() => createTopic(chatId, title, true))
      } catch (error) {
        createFailed += 1
        if (createProblem.length === 0) createProblem = error instanceof Error ? error.message : String(error)
        break
      }
      if (topic?.threadId === undefined) {
        createFailed += 1
        if (createProblem.length === 0) createProblem = topic?.error ?? 'unknown error'
        continue
      }
      const threadId = topic.threadId
      setSession(bindings, chatId, threadId, { workspaceId, sessionId, title: bare, topicTitle: title })
      topicTitles.set(topicKey(chatId, threadId), title)
      bindings.topicTitles = { ...(bindings.topicTitles ?? {}), [topicKey(chatId, threadId)]: title }
      await persist()
      await backfill(chatId, threadId, sessionId)
      created += 1
      if (agents.get(SessionId(sessionId)) !== undefined) live += 1
    }

    return finishSync(
      [
        `**sync** — adopted ${String(created)} across ${String(targets.length)} workspace(s); ${String(archivedDeleted)} archived topic(s) deleted; ${String(purged)} dead binding(s) replaced.`,
        archivedDeleteFailed > 0
          ? `${String(archivedDeleteFailed)} archived topic(s) could not be deleted${archivedDeleteProblem.length > 0 ? ` — ${truncate(archivedDeleteProblem, 180)}` : ''}.`
          : '',
        createFailed > 0
          ? `${String(createFailed)} session topic(s) could not be created${createProblem.length > 0 ? ` — ${truncate(createProblem, 180)}` : ''}.`
          : '',
        entries.length > targets.length
          ? `${String(entries.length - targets.length)} attached workspace(s) are missing from the runtime; their sessions were not synced.`
          : '',
        retitled > 0 ? `${String(retitled)} topic(s) renamed to the workspace prefix.` : '',
        kept > 0 ? `${String(kept)} topic(s) could not be probed (rate limit or network) — kept as they are.` : '',
        live > 0 ? `${String(live)} are open in a web UI: their topics mirror that tab, and Telegram prompts are refused until it closes.` : '',
        provisional > 0 ? `${String(provisional)} had no title: name them with \`/rename <session> <title>\`.` : '',
        healNote,
      ]
        .filter((line) => line.length > 0)
        .join('\n'),
    )
  }

  /** General's command surface when a group hosts more than one workspace. */
  const handleGroupDashboard = async (message: TgMessage): Promise<void> => {
    const chatId = message.chat.id
    const entries = groupWorkspaceEntries(chatId)
    const [command, ...rest] = (message.text ?? '').trim().split(/\s+/)
    const argument = rest.join(' ').trim()

    if (command === '/help' || command === '/start') {
      return showHelp(message, command, rest, 'dashboard')
    }
    if (hasHelpFlag(rest)) {
      return reply(message, lookupText([command ?? '', ...stripHelpFlag(rest)].join(' '), 'dashboard') ?? indexText('dashboard'))
    }

    if (command === '/workspaces') {
      const rows = entries.map(([workspaceId, workspace]) => {
        const sessions = sessionsOfWorkspace(bindings, chatId, workspaceId)
        return `· **${workspace.title}** — \`${workspaceId.slice(0, 8)}…\` · ${String(sessions.length)} session(s)\n   prefix: \`${topicPrefixOf(workspace)}\``
      })
      return reply(message, `**workspaces in this group**\n${rows.join('\n')}\n\n\`/unbind <workspace>\` detaches one; \`/bind <workspace>\` adds another.`)
    }

    if (command === '/sessions') {
      return reply(message, groupDashboardText(chatId))
    }

    if (command === '/status' && argument.length === 0) {
      return reply(message, groupStatusText(chatId))
    }

    if (command === '/status') {
      const found = findSessionOf(chatId, rest[0] ?? '')
      const workspace = found === undefined ? undefined : bindings.workspaces[found[1].workspaceId]
      if (found !== undefined && workspace !== undefined) {
        return handleDashboard(message, found[1].workspaceId, workspace)
      }
      return reply(message, `no session matching \`${rest[0] ?? ''}\` — \`/sessions\` lists them.`)
    }

    if (command === '/dashboard') {
      if (!requireAdmin(message)) return
      if ((message.message_thread_id ?? 0) !== 0) {
        return reply(message, 'with several workspaces in this group the dashboard is General.')
      }
      return postDashboardCard(chatId, 0, 'group', groupDashboardText(chatId))
    }

    if (command === '/archived') {
      const archived = (registryOf(ctx)?.archivedSessionIds ?? []).map(String)
      if (archived.length === 0) return reply(message, 'nothing archived')
      const shown = sessionsOfChat(bindings, chatId).map(([, session]) => session.sessionId)
      const rows = archived.map((id) => `\`${id}\`${shown.includes(id) ? ' (has topic)' : ''}`)
      const hint = groupWorkspaceEntries(message.chat.id).length > 1 ? '/unarchive <workspace> <id>' : '/unarchive <id>'
      return reply(message, `**archived sessions**\n${rows.join('\n')}\n\n\`${hint}\` restores one and gives it a topic`)
    }

    if (command === '/unarchive') {
      const words = rest.filter((word) => word.length > 0)
      const first = words[0] ?? ''
      if (first === 'all') {
        if (entries.length === 1) return handleDashboard(message, entries[0]![0], entries[0]![1])
        return reply(message, 'with several workspaces, restore one at a time: `/unarchive <workspace> <id>`. The runtime does not record which workspace an archived session belonged to.')
      }
      const existing = sessionsOfChat(bindings, chatId).find(([, bound]) => bound.sessionId === first || (first.length > 0 && bound.sessionId.startsWith(first)))
      if (existing !== undefined) {
        const workspace = bindings.workspaces[existing[1].workspaceId]
        if (workspace !== undefined) return handleDashboard(message, existing[1].workspaceId, workspace)
      }
      if (entries.length === 1) return handleDashboard(message, entries[0]![0], entries[0]![1])
      const parsed = workspaceFromArgument(chatId, words.join(' '))
      const sessionId = parsed?.rest.split(/\s+/)[0]
      if (parsed !== undefined && sessionId !== undefined && sessionId.length > 0) {
        return handleDashboard({ ...message, text: `/unarchive ${sessionId}` }, parsed.workspaceId, parsed.workspace)
      }
      return reply(message, 'with several workspaces, name one: `/unarchive <workspace> <id>`.')
    }

    if (command === '/rename' || command === '/forget' || command === '/model' || command === '/close' || command === '/reopen') {
      const found = findSessionOf(chatId, rest[0] ?? '')
      const workspace = found === undefined ? undefined : bindings.workspaces[found[1].workspaceId]
      if (found !== undefined && workspace !== undefined) {
        return handleDashboard(message, found[1].workspaceId, workspace)
      }
      return reply(message, `no session matching \`${rest[0] ?? ''}\` — \`/sync\` lists what exists, or use an id prefix / topic title`)
    }

    if (command === '/sync') {
      if (argument.length === 0) return syncTopics(message)
      const workspace = findGroupWorkspace(chatId, argument)
      if (workspace === undefined) return reply(message, `no workspace matching \`${argument}\` in this group.`)
      return syncTopics(message, [workspace])
    }

    if (command === '/new') {
      if (entries.length === 1) return startSessionInWorkspace(message, entries[0]![0], entries[0]![1], argument)
      const parsed = workspaceFromArgument(chatId, argument)
      if (parsed === undefined) {
        return reply(message, [
          'which workspace?',
          ...entries.map(([, workspace]) => `· **${workspace.title}** — \`/new ${workspace.title} <title>\``),
        ].join('\n'))
      }
      return startSessionInWorkspace(message, parsed.workspaceId, parsed.workspace, parsed.rest)
    }

    if (command === '/bind') {
      if (argument.length === 0) return reply(message, 'usage: `/bind <workspace id or title>`')
      await discoverRegistryWorkspaces()
      const found = findWorkspace(bindings, argument)
      if (found === undefined) return reply(message, `no workspace matching \`${argument}\` — check /workspaces in the bot chat`)
      return bindGroup(message, found[0])
    }

    if (command === '/unbind') {
      const first = entries[0]
      if (first === undefined) return reply(message, 'this group is not attached to a workspace.')
      return unbindCommand(message, first[0], first[1], rest)
    }

    if (command === '/dangerous') {
      if (!requireAdmin(message)) return
      const first = entries[0]
      if (first === undefined) return reply(message, 'this group is not attached to a workspace.')
      return runCleanup(message, first[0], first[1], 0, rest)
    }

    if (command === '/plugins' || command === '/plugin') {
      return reply(message, 'plugins are profile-global — manage them in the private chat with the bot (`/plugins`).')
    }
    if (command === '/system') {
      return reply(message, 'system commands are profile-global — use the private chat with the bot (`/system status`).')
    }

    return reply(message, groupDashboardText(chatId))
  }

  /** Find one attached workspace by id, id prefix or title. */
  const findGroupWorkspace = (
    chatId: number,
    needle: string,
  ): [string, WorkspaceBinding] | undefined => {
    const query = needle.trim().toLowerCase()
    if (query.length === 0) return undefined
    const entries = groupWorkspaceEntries(chatId)
    return entries.find(([id, workspace]) =>
      id.toLowerCase() === query
      || (query.length >= 6 && id.toLowerCase().startsWith(query))
      || workspace.title.toLowerCase() === query)
  }

  /**
   * Parse `[workspace] [title]` for `/new` and `/unarchive`. A leading exact
   * title or id is consumed; everything else is the title. This lets a title
   * repeat a workspace name without being eaten.
   */
  const workspaceFromArgument = (
    chatId: number,
    argument: string,
  ): { workspaceId: string; workspace: WorkspaceBinding; rest: string } | undefined => {
    const text = argument.trim()
    const entries = [...groupWorkspaceEntries(chatId)]
      .sort((left, right) => right[1].title.length - left[1].title.length)
    for (const [workspaceId, workspace] of entries) {
      const title = workspace.title.toLowerCase()
      if (text.toLowerCase() === title) return { workspaceId, workspace, rest: '' }
      if (text.toLowerCase().startsWith(`${title} `)) {
        return { workspaceId, workspace, rest: text.slice(workspace.title.length).trim() }
      }
    }
    const [first, ...tail] = text.split(/\s+/)
    if (first !== undefined) {
      const found = findGroupWorkspace(chatId, first)
      if (found !== undefined) return { workspaceId: found[0], workspace: found[1], rest: tail.join(' ').trim() }
    }
    return undefined
  }

  /** Create a session topic in one workspace; titles carry the group prefix. */
  const startSessionInWorkspace = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    rawTitle: string,
  ): Promise<void> => {
    const raw = rawTitle.trim()
    const sessionId = String(SessionId(randomUUID()))
    const bare = truncate(raw.length > 0 ? raw : `session ${sessionId.slice(-6)}`, 120)
    const title = uniqueTopicTitle(message.chat.id, workspaceId, workspace, bare)
    const topic = await createTopic(message.chat.id, title)
    if (topic.threadId === undefined) {
      return reply(
        message,
        [
          'could not create the session topic.',
          topic.error === undefined ? '' : `Telegram: ${topic.error}`,
          'Check that the bot is an admin with `can_manage_topics` in this group, then try `/new` again.',
        ].filter((line) => line.length > 0).join('\n\n'),
      )
    }
    const threadId = topic.threadId
    setSession(bindings, message.chat.id, threadId, {
      workspaceId,
      sessionId,
      title: bare,
      topicTitle: title,
    })
    topicTitles.set(topicKey(message.chat.id, threadId), title)
    bindings.topicTitles = { ...(bindings.topicTitles ?? {}), [topicKey(message.chat.id, threadId)]: title }
    await persist()
    await sendTo(message.chat.id, threadId, `session \`${sessionId}\` ready — send a message to begin.`)
    return reply(message, `started **${bare}** in **${workspace.title}** (topic ${threadId})`)
  }

  /** Shared `/unbind` grammar: no argument in a single-workspace group, otherwise a name or `all`. */
  const unbindCommand = async (
    message: TgMessage,
    defaultWorkspaceId: string,
    defaultWorkspace: WorkspaceBinding,
    rest: readonly string[],
  ): Promise<void> => {
    if (!requireAdmin(message)) return
    const entries = groupWorkspaceEntries(message.chat.id)
    const words = rest.map((word) => word.trim()).filter((word) => word.length > 0)
    const confirmed = words[words.length - 1] === 'confirm'
    const target = (confirmed ? words.slice(0, -1) : words).join(' ').trim()
    const detach = async (workspaceId: string, workspace: WorkspaceBinding, confirmed: boolean): Promise<void> => {
      const rows = sessionsOfWorkspace(bindings, message.chat.id, workspaceId)
      if (confirmed) return reply(message, await unbindWorkspace(message, workspaceId, workspace))
      return askConfirm(
        message,
        [
          `**detach ${workspace.title} from this group?**`,
          '',
          rows.length === 0
            ? 'no session topics are attached.'
            : `${String(rows.length)} session topic(s) and their history will be deleted with its bindings.`,
          'the workspace and its sessions stay in DSH; the group stays yours.',
        ].join('\n'),
        rows.length === 0 ? 'Detach workspace' : `Detach and delete ${String(rows.length)} topic(s)`,
        async () => unbindWorkspace(message, workspaceId, workspace),
      )
    }
    const usage = [
      'this group hosts several workspaces.',
      `· ${entries.map(([, workspace]) => workspace.title).join(' · ')}`,
      'use `/unbind <workspace>` or `/unbind all`.',
    ].join('\n')

    if (target.length === 0) {
      if (entries.length > 1) return reply(message, usage)
      return detach(defaultWorkspaceId, defaultWorkspace, confirmed)
    }
    if (target.toLowerCase() === 'all') {
      const rows = sessionsOfChat(bindings, message.chat.id)
      const run = async (): Promise<string> => {
        const topics = rows.length
        await clearChatSessions(message.chat.id)
        const names = entries.map(([, workspace]) => workspace.title)
        for (const [workspaceId] of entries) delete bindings.workspaces[workspaceId]
        await persist()
        return `detached ${names.map((name) => `**${name}**`).join(', ')} — ${String(topics)} topic(s) deleted with their bindings. The workspaces stay in DSH.`
      }
      if (confirmed) return reply(message, await run())
      return askConfirm(
        message,
        [
          `**detach all ${String(entries.length)} workspaces from this group?**`,
          '',
          rows.length === 0
            ? 'no session topics are attached.'
            : `${String(rows.length)} session topic(s) and their history will be deleted with their bindings.`,
          'the workspaces and their sessions stay in DSH; the group stays yours.',
        ].join('\n'),
        rows.length === 0 ? 'Detach all' : `Detach and delete ${String(rows.length)} topic(s)`,
        run,
      )
    }
    const found = findGroupWorkspace(message.chat.id, target)
    if (found === undefined) return reply(message, `no workspace matching \`${target}\` in this group.\n\n${usage}`)
    return detach(found[0], found[1], confirmed)
  }

  /** The session's own title, when the query service can read one. */
  const sessionTitleOf = async (sessionId: string): Promise<string | undefined> => {
    const query = serviceOf<{ readTitle?: (id: string) => unknown }>(ctx, 'sessionQuery')
    if (query?.readTitle === undefined) return undefined
    try {
      const read = query.readTitle(sessionId)
      const value = read instanceof Promise ? await read : read
      if (typeof value === 'string') return value
      const title = (value as { title?: unknown } | null)?.title
      return typeof title === 'string' && title.trim().length > 0 ? title.trim() : undefined
    } catch {
      return undefined
    }
  }

  /** Telegram gives a bot no way to list topics, so we keep our own inventory. */
  const rememberThread = async (workspaceId: string, workspace: WorkspaceBinding, threadId: number): Promise<void> => {
    const seen = workspace.seenThreads ?? []
    if (seen.includes(threadId)) return
    workspace.seenThreads = [...seen, threadId]
    bindings.workspaces[workspaceId] = workspace
    await persist()
  }

  const handleSession = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    text: string,
    content?: readonly unknown[],
  ): Promise<void> => {
    // any topic without a session becomes one, so creating topics by hand works
    const existing = sessionFor(bindings, message.chat.id, threadId)
    const topicName = topicTitleOf(message.chat.id, threadId)
    const split = topicName === undefined ? undefined : splitWorkspaceTopic(message.chat.id, topicName)
    const session: SessionBinding = existing ?? {
      workspaceId,
      sessionId: String(SessionId(randomUUID())),
      ...(topicName === undefined || topicName.trim().length === 0
        ? {}
        : { title: (split?.title ?? topicName).trim(), topicTitle: topicName }),
    }
    if (existing === undefined) {
      setSession(bindings, message.chat.id, threadId, session)
      await persist()
    }

    const stale = runtimes.get(runtimeKey(message.chat.id, threadId))
    if (stale !== undefined && stale.session.sessionId !== session.sessionId) {
      // The topic was re-bound (a dead binding was replaced, or the session was
      // forgotten and a new one minted). Reusing the old runtime would resume
      // the previous session, whose handle this or another topic may hold.
      await disposeRuntime(stale)
      runtimes.delete(runtimeKey(message.chat.id, threadId))
    }
    const runtime = runtimeFor(message, workspace, session)

    try {
      const agent = await ensureAgent(runtime)
      await finishStream(runtime)
      resetStream(runtime)
      runtime.lastPrompt = text
      runtime.lastPromptAt = Date.now()
      runtime.lastPromptJournaled = undefined
      // Optimistic: this turn should be ours. If the runtime refuses it
      // because a web tab holds the handle, agent/error marks it foreign again.
      runtime.foreign = false
      void client.setTyping(message.chat.id, threadId)
      injected.set(runtime.session.sessionId, Date.now())
      const input = await bridge.recordInput(runtime.session.sessionId, text).catch((error: unknown) => {
        stderr(`bridge: cannot journal prompt: ${String(error)}`)
        return undefined
      })
      const blocks = content ?? [{ type: 'text', text }]
      // The model sees the channel, so it can answer with Telegram steps instead
      // of host commands. The marker is part of the prompt, not the Telegram UI.
      const marked = [{ type: 'text', text: '[via Telegram]' }, ...blocks]
      agent.followup(createUserMessage({ content: marked as never, source: { kind: 'user' } }))
      if (input !== undefined) await bridge.completeInput(input.id)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      // A runtime with no agent is a failed attempt, not a claimed topic: drop it
      // so the mirror can still reach this topic.
      if (runtime.agent === undefined) runtimes.delete(runtimeKey(runtime.chatId, runtime.threadId))
      if (error instanceof SessionHeldError) {
        const diagnosis = ownershipDiagnosis(runtime.session.sessionId, threadId)
        // A queued prompt is only ever delivered to *this* topic, so queue it
        // only when this topic has a path to the handle:
        //   client/process — the user clears the holder, a restart replays it.
        //   topic         — another topic owns the session; a restart would hand
        //                   the prompt to whichever topic resumed first, which
        //                   is exactly the surprise to avoid.
        let queued = false
        if (diagnosis.kind !== 'topic') {
          queued = await bridge.recordInput(runtime.session.sessionId, text).then(
            () => true,
            (journalError: unknown) => {
              stderr(`cannot journal a held prompt: ${String(journalError)}`)
              return false
            },
          )
        }
        // The take-over button restarts *this* runtime, which is only the lever
        // when this runtime can own the session again. Another process keeps
        // the lock through any restart, so there the message alone is right —
        // the prompt still waits in the journal.
        const queuedLine = !queued
          ? ''
          : diagnosis.takeover
            ? '\n\nYour message is queued: take over and it is delivered after the restart.'
            : '\n\nYour message is queued and is delivered once this runtime owns the session again.'
        await client.sendMessage(
          message.chat.id,
          toTelegramHtml(`${diagnosis.message}${queuedLine}`),
          {
            parseMode: 'HTML',
            ...(message.message_thread_id === undefined ? {} : { threadId: message.message_thread_id }),
            ...(queued && diagnosis.takeover
              ? { replyMarkup: { inline_keyboard: [[{ text: 'Take over (restarts dsh)', callback_data: 'own:take' }]] } }
              : {}),
          },
        ).catch((sendError: unknown) => stderr(`cannot post the take-over card: ${String(sendError)}`))
        return
      }
      await reply(message, `${detail}`)
    }
  }

  // --- runtime registry repair ---------------------------------------------

  /**
   * The runtime's workspace registry is what the web UI lists; the connector's
   * bindings are what Telegram lists. They can disagree — after a crash during a
   * registry write, after an upgrade that reset the storage domain, or after a
   * boot under a different DSH_HOME. The user then sees the worst combination:
   * Telegram reports the workspace and its topics, the web UI shows nothing, and
   * the next prompt has nowhere to land because the session is not accounted.
   *
   * Recreate a registration whose directory still exists, and re-attach a bound
   * session the workspace lost. Both calls validate the stored cwd, so a moved or
   * deleted directory is reported instead of guessed at. Idempotent: a healthy
   * deployment reaches the end having written nothing.
   */
  const healRegistry = async (): Promise<{ restored: number; attached: number; rebinds: number }> => {
    const registry = registryOf(ctx)
    if (registry === undefined) return { restored: 0, attached: 0, rebinds: 0 }
    let restored = 0
    let attached = 0
    let rebinds = 0
    for (const [workspaceId, workspace] of Object.entries(bindings.workspaces)) {
      let entry = registry.get(workspaceId)
      // Only a workspace with topics can be missing from something the user
      // sees. A bare binding is a group that was linked before any session
      // existed: recreating it would invent a workspace the user never had.
      const bound = workspace.chatId === 0 ? [] : sessionsOfWorkspace(bindings, workspace.chatId, workspaceId)
      if (entry === undefined && bound.length === 0) continue
      if (entry === undefined) {
        try {
          entry = await registry.resolveByPath(workspace.path)
        } catch (error) {
          stderr(`registry: workspace "${workspace.title}" path ${workspace.path} does not resolve: ${String(error)}`)
          continue
        }
        if (entry === undefined) {
          try {
            entry = await registry.create(workspace.path, workspace.title)
          } catch (error) {
            stderr(`registry: cannot restore workspace "${workspace.title}": ${String(error)}`)
            continue
          }
        }
        restored += 1
        if (entry.id !== workspaceId) {
          // The registry issued a new id: move the binding and every session that
          // points at it, so /sync and the mirror keep finding the same workspace.
          // A different binding already owning that id wins — merging two chats
          // onto one registration would make one of them a silent duplicate.
          if (bindings.workspaces[entry.id] === undefined) bindings.workspaces[entry.id] = workspace
          delete bindings.workspaces[workspaceId]
          for (const [, session] of Object.entries(bindings.sessions)) {
            if (session.workspaceId === workspaceId) session.workspaceId = entry.id
          }
          rebinds += 1
          stderr(`registry: restored workspace "${workspace.title}" as ${entry.id} (was ${workspaceId})`)
        }
      }
      const known = new Set((entry.sessionIds ?? []).map(String))
      for (const [, session] of bound) {
        if (known.has(session.sessionId)) continue
        try {
          await entry.attachSession(session.sessionId)
          known.add(session.sessionId)
          attached += 1
        } catch (error) {
          stderr(`registry: cannot attach ${session.sessionId} to ${workspace.path}: ${String(error)}`)
        }
      }
    }
    if (restored > 0 || attached > 0) await persist()
    return { restored, attached, rebinds }
  }

  // --- session slash bridge ------------------------------------------------

  const hostCommandService = (): HostCommandService | undefined => serviceOf<HostCommandService>(ctx, 'commands')
  const skillListService = (): SkillListService | undefined => serviceOf<SkillListService>(ctx, 'skills')

  const topicRuntimeFor = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
  ): Promise<TopicRuntime> => {
    const existing = sessionFor(bindings, message.chat.id, threadId)
    const session: SessionBinding = existing ?? {
      workspaceId,
      sessionId: String(SessionId(randomUUID())),
    }
    if (existing === undefined) {
      setSession(bindings, message.chat.id, threadId, session)
      await persist()
    }
    const stale = runtimes.get(runtimeKey(message.chat.id, threadId))
    if (stale !== undefined && stale.session.sessionId !== session.sessionId) {
      await disposeRuntime(stale)
      runtimes.delete(runtimeKey(message.chat.id, threadId))
    }
    return runtimeFor(message, workspace, session)
  }

  const listUserSkills = async (workspace: WorkspaceBinding): Promise<readonly SkillSummaryView[] | undefined> => {
    const service = skillListService()
    if (service === undefined) return undefined
    try {
      const skills = await service.list({ cwd: workspace.path })
      return skills.filter((skill) => skill.invocation?.userInvocable === true)
    } catch (error) {
      logger.warn(`dsh-telegram-connector: cannot list skills: ${String(error)}`)
      return undefined
    }
  }

  const skillsText = async (workspace: WorkspaceBinding): Promise<string> => {
    const skills = await listUserSkills(workspace)
    if (skills === undefined) return 'the skills service is not available in this runtime.'
    if (skills.length === 0) return 'no user-invocable skills are installed for this workspace.'
    const lines = ['**skills**', '']
    for (const skill of [...skills].sort((left, right) => left.name.localeCompare(right.name))) {
      const description = skill.description === undefined ? '' : ` — ${truncate(skill.description, 160)}`
      lines.push(`• \`/${skill.name}\`${description}`)
    }
    lines.push('', 'Run `/<name>` to load one into the next turn. `/skill <name>` forces it when a host command owns the name.')
    return lines.join('\n')
  }

  const commandsText = async (runtime: TopicRuntime): Promise<string> => {
    const service = hostCommandService()
    if (service === undefined) return 'the commands service is not available in this runtime.'
    try {
      const agent = await ensureAgent(runtime)
      const commands = service.list(agent)
      if (commands.length === 0) return 'no host commands are registered for this session.'
      const lines = ['**commands**', '']
      for (const command of [...commands].sort((left, right) => left.name.localeCompare(right.name))) {
        const description = command.description === undefined ? '' : ` — ${truncate(command.description, 160)}`
        const hint = command.input?.hint === undefined ? '' : ` \`${command.input.hint}\``
        lines.push(`• \`/${command.name}\`${hint}${description}`)
      }
      lines.push('', 'Run `/name` in this topic; output stays out of the model history. `/run <name>` forces a host command when a connector command owns the name.')
      return lines.join('\n')
    } catch (error) {
      return `cannot list commands: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  // --- inbound media -------------------------------------------------------

  const attachmentStore = (): AttachmentStoreLike | undefined =>
    serviceOf<AttachmentStoreLike>(ctx, 'attachments')

  const dedupeMedia = (items: readonly StagedMedia[]): StagedMedia[] => {
    const seen = new Set<string>()
    return items.filter((item) => {
      if (seen.has(item.fileId)) return false
      seen.add(item.fileId)
      return true
    })
  }

  const referenceStaged = (message: TgMessage, media: MediaDescriptor): StagedMedia => ({
    ...media,
    chatId: message.chat.id,
    threadId: message.message_thread_id ?? 0,
    userId: message.from?.id ?? 0,
    messageId: 0,
    createdAt: Date.now(),
  })

  const downloadAttachments = async (
    items: readonly StagedMedia[],
    label: 'new' | 'referenced' | 'attached' | 'forwarded',
  ): Promise<{ blocks: unknown[]; errors: string[] }> => {
    const attachments = attachmentStore()
    if (attachments === undefined) return { blocks: [], errors: ['attachments are not available in this runtime'] }
    const blocks: unknown[] = []
    const errors: string[] = []
    const prefix = label === 'new'
      ? 'New media'
      : label === 'referenced'
        ? 'Referenced media'
        : label === 'forwarded'
          ? 'Forwarded media'
          : 'Attached media'
    for (const item of items) {
      if (item.size !== undefined && item.size > MAX_TELEGRAM_DOWNLOAD) {
        errors.push(`${item.name} (${formatBytes(item.size)}) is larger than the 20 MB Bot API limit`)
        continue
      }
      try {
        const data = await client.downloadFile(item.fileId)
        blocks.push({ type: 'text', text: `${prefix}: ${item.name}` })
        if (item.kind === 'image' && isImageMediaType(item.mediaType)) {
          const ref = await attachments.saveImage({ data, mediaType: item.mediaType, name: item.name })
          blocks.push({ type: 'image', attachment: ref })
        } else {
          const ref = await attachments.saveFile({ data, name: item.name })
          blocks.push({ type: 'file', attachment: ref })
        }
      } catch (error) {
        errors.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { blocks, errors }
  }

  /** Download every item and hand the agent one message with text + DSH blocks. */
  const processMediaPrompt = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    items: readonly StagedMedia[],
    text: string,
  ): Promise<void> => {
    void markPromptRead(message)
    if (attachmentStore() === undefined) {
      await reply(message, 'image/file attachments are not available in this runtime')
      return
    }
    const prompt = text.trim().length > 0 ? text.trim() : attachmentPlaceholder(items)
    const downloaded = await downloadAttachments(items, 'attached')
    if (downloaded.errors.length > 0) {
      // The agent is told in the prompt, but the user is the one who has to send
      // the file again — and used to be told nothing.
      await reply(message, `some attachments could not be read:\n${downloaded.errors.map((line) => `· ${line}`).join('\n')}`)
    }
    const fullPrompt = downloaded.errors.length > 0
      ? `${prompt}\n\n[Attachment errors: ${downloaded.errors.join('; ')}]`
      : prompt
    await handleSession(message, workspaceId, workspace, threadId, fullPrompt, [
      { type: 'text', text: fullPrompt },
      ...downloaded.blocks,
    ])
  }

  /** A reply turn: the user's text or new media, plus the referenced message. */
  const handleReferenceTurn = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    userText: string,
    reference: ReplyReference,
    newItems: readonly StagedMedia[],
    currentMedia: boolean,
  ): Promise<void> => {
    void markPromptRead(message)
    const fresh = dedupeMedia(newItems)
    const referenced = dedupeMedia(reference.media.map((media) => referenceStaged(message, media)))
      .filter((item) => !fresh.some((candidate) => candidate.fileId === item.fileId))
    const needsAttachments = fresh.length > 0 || referenced.length > 0
    if (needsAttachments && attachmentStore() === undefined) {
      await reply(message, 'image/file attachments are not available in this runtime')
      return
    }

    const newDownload = needsAttachments
      ? await downloadAttachments(fresh, currentMedia ? 'new' : 'attached')
      : { blocks: [] as unknown[], errors: [] as string[] }
    const refDownload = needsAttachments
      ? await downloadAttachments(referenced, 'referenced')
      : { blocks: [] as unknown[], errors: [] as string[] }
    const prompt = currentMedia
      ? mediaReplyPrompt(userText, reference, refDownload.errors)
      : referencePrompt(userText, reference, refDownload.errors)
    const newErrors = newDownload.errors.map((error) => `New media could not be attached: ${error}.`)
    const fullPrompt = [prompt, ...newErrors].join('\n\n').trim()
    await handleSession(message, workspaceId, workspace, threadId, fullPrompt, [
      { type: 'text', text: fullPrompt },
      ...newDownload.blocks,
      ...refDownload.blocks,
    ])
  }

  /** A forwarded message is its own context turn; its media is re-downloaded. */
  const handleForwardedTurn = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    forward: ForwardedReference,
  ): Promise<void> => {
    void markPromptRead(message)
    const items = forward.media.map((media) => referenceStaged(message, media))
    if (items.length > 0 && attachmentStore() === undefined) {
      await reply(message, 'image/file attachments are not available in this runtime')
      return
    }
    const downloaded = items.length > 0
      ? await downloadAttachments(items, 'forwarded')
      : { blocks: [] as unknown[], errors: [] as string[] }
    const prompt = formatForwardedReference(forward, downloaded.errors)
    await handleSession(message, workspaceId, workspace, threadId, prompt, [
      { type: 'text', text: prompt },
      ...downloaded.blocks,
    ])
  }

  const takePendingGroupsFor = (chatId: number, threadId: number, userId: number): StagedMedia[] => {
    const items: StagedMedia[] = []
    for (const [key, group] of pendingGroups) {
      if (group.chatId !== chatId || group.threadId !== threadId || group.userId !== userId) continue
      if (group.timer !== undefined) clearTimeout(group.timer)
      pendingGroups.delete(key)
      items.push(...group.items.map(({ message, media }) => toStaged(message, media)))
    }
    return items
  }

  const flushMediaGroup = async (key: string): Promise<void> => {
    const group = pendingGroups.get(key)
    if (group === undefined) return
    pendingGroups.delete(key)
    if (group.timer !== undefined) clearTimeout(group.timer)

    const first = group.items[0]?.message
    if (first === undefined) return
    const resolved = resolveTopicWorkspace(group.chatId, group.threadId)
    if (resolved === undefined) {
      await reply(
        first,
        'this topic is not assigned to a workspace.\nIn a shared group, rename it `[Workspace] title`; in General use `/new <workspace> <title>`.',
      )
      return
    }
    const [workspaceId, workspace] = resolved
    const dashboardThread = groupWorkspaceEntries(group.chatId).length > 1
      ? 0
      : (workspace.systemThreadId ?? 0)
    if (group.threadId === dashboardThread) {
      await reply(first, 'attachments belong in a session topic — open one and send them there.')
      return
    }

    const captionItem = group.items.find((entry) => entry.media.caption.trim().length > 0)
    if (captionItem !== undefined) {
      const staged = takeStaged(stagedKey(group.chatId, group.threadId, group.userId))
      const items = [
        ...staged,
        ...group.items.map(({ message, media }) => toStaged(message, media)),
      ]
      const unescaped = unescapeLeadingSlash(captionItem.media.caption.trimStart())
      if (!unescaped.escaped && unescaped.text.startsWith('/')) {
        return handleSessionSlash(
          captionItem.message,
          workspaceId,
          workspace,
          group.threadId,
          unescaped.text,
          undefined,
          referenceOf(captionItem.message),
          items,
        )
      }
      await processMediaPrompt(
        captionItem.message,
        workspaceId,
        workspace,
        group.threadId,
        items,
        unescaped.text,
      )
      return
    }

    addStaged(group.items.map(({ message, media }) => toStaged(message, media)))
  }

  const queueMediaGroup = (message: TgMessage, media: MediaDescriptor): void => {
    const groupId = media.groupId
    if (groupId === undefined) return
    const userId = message.from?.id ?? 0
    const chatId = message.chat.id
    const threadId = message.message_thread_id ?? 0
    const key = `${chatId}:${threadId}:${userId}:${groupId}`
    let group = pendingGroups.get(key)
    if (group === undefined) {
      group = { key, chatId, threadId, userId, groupId, items: [] }
    }
    if (group.timer !== undefined) clearTimeout(group.timer)
    group.items.push({ message, media })
    group.timer = setTimeout(() => { void flushMediaGroup(key) }, MEDIA_GROUP_WINDOW_MS)
    pendingGroups.set(key, group)
  }

  const handleMediaMessage = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    media: MediaDescriptor,
  ): Promise<void> => {
    const userId = message.from?.id ?? 0
    if (media.groupId !== undefined) {
      queueMediaGroup(message, media)
      return
    }
    if (media.caption.trim().length > 0) {
      const pending = takePendingGroupsFor(message.chat.id, threadId, userId)
      const staged = takeStaged(stagedKey(message.chat.id, threadId, userId))
      await processMediaPrompt(
        message,
        workspaceId,
        workspace,
        threadId,
        [...staged, ...pending, toStaged(message, media)],
        media.caption,
      )
      return
    }
    addStaged([toStaged(message, media)])
  }

  // --- session slash bridge -----------------------------------------------

  const MEDIA_STAGED_NOTICE = 'media staged for the next prompt (commands don\'t take attachments).'

  /** Items a slash gesture owns: already staged + this album/message. */
  const takeSlashItems = (
    message: TgMessage,
    threadId: number,
    media: MediaDescriptor | undefined,
    groupItems: readonly StagedMedia[] | undefined,
    consumeStaged: boolean,
  ): StagedMedia[] => {
    const userId = message.from?.id ?? 0
    const key = stagedKey(message.chat.id, threadId, userId)
    const pending = groupItems === undefined ? takePendingGroupsFor(message.chat.id, threadId, userId) : []
    const staged = consumeStaged ? takeStaged(key) : []
    const current = media === undefined ? [] : [toStaged(message, media)]
    return [...staged, ...pending, ...(groupItems ?? []), ...current]
  }

  /** Commands cannot take attachments; keep the media for the next prompt. */
  const stageSlashMedia = async (
    message: TgMessage,
    threadId: number,
    media: MediaDescriptor | undefined,
    groupItems: readonly StagedMedia[] | undefined,
  ): Promise<void> => {
    const fresh = takeSlashItems(message, threadId, media, groupItems, false)
    if (fresh.length === 0) return
    addStaged(fresh)
    await reply(message, MEDIA_STAGED_NOTICE)
  }

  const handleSkillSlash = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    text: string,
    media: MediaDescriptor | undefined,
    reference: ReplyReference | undefined,
    groupItems: readonly StagedMedia[] | undefined,
  ): Promise<void> => {
    const items = takeSlashItems(message, threadId, media, groupItems, true)
    if (reference !== undefined) {
      return handleReferenceTurn(
        message,
        workspaceId,
        workspace,
        threadId,
        text,
        reference,
        items,
        items.length > 0,
      )
    }
    if (items.length > 0) {
      return processMediaPrompt(message, workspaceId, workspace, threadId, items, text)
    }
    return handleSession(message, workspaceId, workspace, threadId, text)
  }

  const skillByName = async (
    name: string,
    workspace: WorkspaceBinding,
  ): Promise<SkillSummaryView | undefined> => {
    const skills = await listUserSkills(workspace)
    return skills?.find((candidate) => candidate.name === name)
  }

  const hasHostCommand = async (runtime: TopicRuntime, name: string): Promise<boolean> => {
    const service = hostCommandService()
    if (service === undefined) return false
    try {
      const agent = await ensureAgent(runtime)
      return service.list(agent).some((command) => command.name === name)
    } catch (error) {
      logger.warn(`dsh-telegram-connector: cannot list commands: ${String(error)}`)
      return false
    }
  }

  const executeHostCommand = async (
    message: TgMessage,
    runtime: TopicRuntime,
    name: string,
    args: string,
    label: string,
    required: boolean,
  ): Promise<boolean> => {
    const service = hostCommandService()
    if (service === undefined) {
      if (required) await reply(message, 'the host command service is not available in this runtime.')
      return false
    }
    try {
      const agent = await ensureAgent(runtime)
      await finishStream(runtime)
      const line = `/${name}${args.length > 0 ? ` ${args}` : ''}`
      const execution = await service.execute(agent, line, [], AbortSignal.timeout(300_000))
      if (execution === undefined) {
        if (required) await reply(message, `no host command \`/${name}\`. See \`/commands\`.`)
        return required
      }
      const result = execution.result
      const body = result.text?.trim() ?? (result.kind === 'success' ? 'done' : 'command failed')
      const safeBody = result.kind === 'success' ? body : redactSecrets(body)
      await reply(message, `\`${label}\`\n\n${result.kind === 'success' ? 'done' : 'warning'} ${safeBody}`)
      return true
    } catch (error) {
      const detail = redactPreview(error instanceof Error ? error.message : String(error))
      await reply(message, `\`${label}\` failed: ${detail}`)
      return true
    }
  }

  const handleSessionSlash = async (
    message: TgMessage,
    workspaceId: string,
    workspace: WorkspaceBinding,
    threadId: number,
    text: string,
    media?: MediaDescriptor,
    reference?: ReplyReference,
    groupItems?: readonly StagedMedia[],
  ): Promise<void> => {
    void markPromptRead(message)
    const parsed = parseSlash(text)
    if (parsed === undefined) {
      await stageSlashMedia(message, threadId, media, groupItems)
      await reply(
        message,
        'that doesn\'t look like a command. Use `//text` to send a message starting with `/`, or `/help` for the session commands.',
      )
      return
    }
    const name = parsed.name

    if (name === 'help' || name === 'start') {
      await stageSlashMedia(message, threadId, media, groupItems)
      const words = text.trim().split(/\s+/)
      await showHelp(message, `/${name}`, words.slice(1), 'session')
      return
    }
    // `/help` promises `<command> --help` on every surface; honour it here too,
    // before the connector-command refusal below turns the flag into an argument.
    if (hasHelpFlag(text.trim().split(/\s+/).slice(1))) {
      await stageSlashMedia(message, threadId, media, groupItems)
      const words = text.trim().split(/\s+/).slice(1)
      await reply(
        message,
        lookupText([name, ...stripHelpFlag(words)].join(' '), 'session') ?? unknownHelp(name),
      )
      return
    }
    if (name === 'commands') {
      await stageSlashMedia(message, threadId, media, groupItems)
      const runtime = await topicRuntimeFor(message, workspaceId, workspace, threadId)
      await reply(message, await commandsText(runtime))
      return
    }
    if (name === 'skills') {
      await stageSlashMedia(message, threadId, media, groupItems)
      await reply(message, await skillsText(workspace))
      return
    }
    if (name === 'run') {
      const [command, ...tail] = parsed.args.split(/\s+/).filter((part) => part.length > 0)
      if (command === undefined) {
        await stageSlashMedia(message, threadId, media, groupItems)
        await reply(message, 'usage: `/run <command> [args]` — see `/commands`.')
        return
      }
      await stageSlashMedia(message, threadId, media, groupItems)
      const runtime = await topicRuntimeFor(message, workspaceId, workspace, threadId)
      await executeHostCommand(message, runtime, command, tail.join(' '), `/run ${command}`, true)
      return
    }
    if (name === 'skill') {
      const [skillName, ...tail] = parsed.args.split(/\s+/).filter((part) => part.length > 0)
      if (skillName === undefined) {
        await stageSlashMedia(message, threadId, media, groupItems)
        await reply(message, 'usage: `/skill <name> [args]` — see `/skills`.')
        return
      }
      if (await skillByName(skillName, workspace) === undefined) {
        await stageSlashMedia(message, threadId, media, groupItems)
        await reply(message, `no user-invocable skill \`${skillName}\`. See \`/skills\`.`)
        return
      }
      const line = `/${skillName}${tail.length > 0 ? ` ${tail.join(' ')}` : ''}`
      await handleSkillSlash(message, workspaceId, workspace, threadId, line, media, reference, groupItems)
      return
    }
    if (isReservedConnectorCommand(name)) {
      await stageSlashMedia(message, threadId, media, groupItems)
      if (name === 'restart' || name === 'confirm' || name === 'rollback' || name === 'update' || name === 'plugin' || name === 'plugins') {
        await reply(message, `\`/${name}\` is a bot-chat command — send it in the private chat with the bot.`)
        return
      }
      // Reserved means the connector's own command wins, not that a host command
      // with the same name disappears: `/bind`, `/cleanup` and `/archived` exist
      // on both sides, and the session topic used to refuse them outright.
      const runtime = await topicRuntimeFor(message, workspaceId, workspace, threadId)
      if (await executeHostCommand(message, runtime, name, parsed.args.trim(), `/${name}`, false)) return
      await reply(
        message,
        `\`/${name}\` is a dashboard command — use General, or the topic you claimed with \`/dashboard\`. Try \`/commands\` or \`/skills\` here.`,
      )
      return
    }

    // A bare name prefers a host command; `/skill` above forces the skill.
    const runtime = await topicRuntimeFor(message, workspaceId, workspace, threadId)
    if (await hasHostCommand(runtime, name)) {
      await stageSlashMedia(message, threadId, media, groupItems)
      await executeHostCommand(message, runtime, name, parsed.args, `/${name}`, false)
      return
    }

    if (await skillByName(name, workspace) !== undefined) {
      // dsh-tool-skill recognizes the `/name` gesture on the resulting user
      // message and injects the skill instructions into that step.
      await handleSkillSlash(message, workspaceId, workspace, threadId, text, media, reference, groupItems)
      return
    }

    await stageSlashMedia(message, threadId, media, groupItems)
    await reply(
      message,
      `unknown command or skill \`/${name}\`. Try \`/commands\` for host commands, \`/skills\` for skills, or \`//text\` for a literal slash.`,
    )
  }

  // --- routing -------------------------------------------------------------

  const handleMessage = async (message: TgMessage): Promise<void> => {
    // Publisher bots post, they do not talk; ignore any bot-originated message.
    if (message.from?.is_bot === true) return
    const media = mediaDescriptor(message)
    const reference = referenceOf(message)
    const forwarded = forwardedReference(message)
    const rawText = message.text ?? media?.caption
    const normalized = forwarded !== undefined || rawText === undefined
      ? undefined
      : normalizeSlashInput(rawText, botUsername)
    if (normalized?.directedElsewhere === true) return
    let text = normalized?.text ?? message.text
    if (text !== undefined && message.text !== undefined) message.text = text
    if (media !== undefined && normalized !== undefined) media.caption = normalized.text

    if (bindings.update !== undefined) {
      const command = (text ?? media?.caption ?? '').trim()
      // Recovery commands stay reachable while a drain is pending; the list and
      // the reason live next to the slash parser, where it is tested.
      if (!allowedDuringUpdate(command)) {
        const now = Date.now()
        const last = blockedNotified.get(message.chat.id) ?? 0
        if (now - last > 60_000) {
          blockedNotified.set(message.chat.id, now)
          await reply(message, '⏳ system update pending — new requests are blocked; send this again after the update finishes.')
        }
        return
      }
    }

    // A prompt is "read" as soon as it passes authorization and the update gate.
    // The reaction is cosmetic and never blocks routing.
    if (text !== undefined) void markPromptRead(message)

    if (message.chat.type === 'private') {
      if (forwarded !== undefined) {
        return reply(message, 'forwarded messages are supported in session topics, not in this control chat.')
      }
      if (media !== undefined) {
        return reply(message, 'attachments are supported in session topics, not in this control chat.')
      }
      if (text === undefined) return
      if (!text.trim().startsWith('/') && await consumeCardPrompt(message, text)) return
      if (text.trim().startsWith('/') && cardPrompt !== undefined) cardPrompt = undefined
      return handleControl(message, text)
    }

    const threadId = message.message_thread_id ?? 0
    const groupEntries = groupWorkspaceEntries(message.chat.id)

    // closing a topic retires the session in DSH; reopening brings it back
    if (message.forum_topic_closed !== undefined || message.forum_topic_reopened !== undefined) {
      const bound = sessionFor(bindings, message.chat.id, threadId)
      const registry = registryOf(ctx)
      if (bound !== undefined && registry !== undefined) {
        try {
          if (message.forum_topic_closed !== undefined) {
            await registry.archiveSession(bound.sessionId, { stopActivity: true })
            clearStagedForTopic(message.chat.id, threadId)
          } else {
            await registry.unarchiveSession(bound.sessionId)
          }
        } catch (error) {
          stderr(`archive toggle failed: ${String(error)}`)
        }
      }
      return
    }

    if (message.forum_topic_created !== undefined && threadId !== 0) {
      const name = message.forum_topic_created.name
      await rememberTopicTitle(message.chat.id, threadId, name)
      const split = splitWorkspaceTopic(message.chat.id, name)
      if (split !== undefined) {
        await rememberThread(split.workspaceId, split.workspace, threadId)
      } else if (groupEntries.length === 1) {
        const [onlyId, only] = groupEntries[0]!
        await rememberThread(onlyId, only, threadId)
      } else if (groupEntries.length > 1) {
        await sendTo(
          message.chat.id,
          threadId,
          `this group hosts ${String(groupEntries.length)} workspaces: rename this topic to \`[Workspace] title\` before the first message, or use General and \`/new <workspace> <title>\`.`,
        ).catch(() => undefined)
      }
    }

    // the startgroup link delivers /start workspace_<id> inside the new group
    if (text !== undefined && text.startsWith('/start')) {
      const payload = text.split(/\s+/)[1]
      if (payload !== undefined && payload.startsWith(STARTGROUP_PREFIX)) {
        return bindGroup(message, payload.slice(STARTGROUP_PREFIX.length))
      }
      if (groupEntries.length === 0) {
        return reply(
          message,
          'this group is not attached to a workspace.\n`/bind <workspace id or title>` — or create one from the bot chat.',
        )
      }
    }

    // A group title can name one workspace; with several it is the humans' name,
    // so it must not rename one of them.
    if (message.new_chat_title !== undefined) {
      if (groupEntries.length === 1) {
        const [workspaceId, workspace] = groupEntries[0]!
        if (workspace.title !== message.new_chat_title) {
          workspace.title = message.new_chat_title.slice(0, 128)
          bindings.workspaces[workspaceId] = workspace
          const controller = controllerOf(ctx)
          if (controller !== undefined) {
            await controller.rename({ workspaceId, title: workspace.title }).catch((error: unknown) => {
              logger.warn(`dsh-telegram-connector: group rename failed: ${String(error)}`)
            })
          }
          await persist()
        }
      } else if (groupEntries.length > 1) {
        logger.info(`dsh-telegram-connector: group ${message.chat.id} renamed to "${message.new_chat_title}" (shared; workspace titles unchanged)`)
      }
      return
    }

    // A topic renamed by hand updates the session title. In a shared group the
    // name must keep its workspace prefix; the prefix is routing, not decoration.
    const editedName = message.forum_topic_edited?.name
    if (editedName !== undefined) {
      const bound = sessionFor(bindings, message.chat.id, threadId)
      const workspace = bound === undefined ? undefined : bindings.workspaces[bound.workspaceId]
      if (bound !== undefined && workspace !== undefined) {
        if (groupEntries.length > 1) {
          const split = splitWorkspaceTopic(message.chat.id, editedName)
          if (split !== undefined && split.workspaceId === bound.workspaceId) {
            const bare = split.title.trim().length > 0
              ? split.title.trim()
              : (bound.title ?? `session ${bound.sessionId.slice(-6)}`)
            const expected = formatTopicTitle(message.chat.id, workspace, bare)
            if (bound.title !== bare || bound.topicTitle !== expected) {
              bound.title = bare
              bound.topicTitle = expected
              setSession(bindings, message.chat.id, threadId, bound)
              const live = runtimes.get(runtimeKey(message.chat.id, threadId))
              if (live !== undefined) renameSession(live, bare)
              await persist()
            }
            if (editedName !== expected) await renameTopic(message.chat.id, threadId, expected)
            await rememberTopicTitle(message.chat.id, threadId, expected)
          } else {
            const expected = expectedTopicTitle(message.chat.id, bound)
              ?? formatTopicTitle(message.chat.id, workspace, bound.title ?? `session ${bound.sessionId.slice(-6)}`)
            await renameTopic(message.chat.id, threadId, expected)
            await rememberTopicTitle(message.chat.id, threadId, expected)
            await sendTo(
              message.chat.id,
              threadId,
              `this topic belongs to **${workspace.title}**; its name must start with \`${topicPrefixOf(workspace)}\`.`,
            )
          }
        } else {
          const bare = editedName.trim()
          if (bare.length > 0 && (bound.title !== bare || bound.topicTitle !== bare)) {
            bound.title = bare
            bound.topicTitle = bare
            setSession(bindings, message.chat.id, threadId, bound)
            const live = runtimes.get(runtimeKey(message.chat.id, threadId))
            if (live !== undefined) renameSession(live, bare)
            await persist()
          }
          await rememberTopicTitle(message.chat.id, threadId, editedName.trim())
        }
      } else {
        await rememberTopicTitle(message.chat.id, threadId, editedName.trim())
        if (groupEntries.length > 1 && splitWorkspaceTopic(message.chat.id, editedName) === undefined) {
          await sendTo(
            message.chat.id,
            threadId,
            `this group hosts ${String(groupEntries.length)} workspaces: name this topic \`[Workspace] title\` so the first message can be routed.`,
          )
        }
      }
      return
    }

    if (text === undefined && media === undefined && forwarded === undefined) return

    // `/bind` is always group administration, not a session prompt.
    if (text !== undefined && text.startsWith('/bind')) {
      const argument = text.trim().split(/\s+/).slice(1).join(' ').trim()
      await discoverRegistryWorkspaces()
      const found = findWorkspace(bindings, argument)
      if (found === undefined) {
        return reply(message, `no workspace matching \`${argument}\` — check /workspaces in the bot chat`)
      }
      return bindGroup(message, found[0])
    }

    if (groupEntries.length === 0) {
      return reply(
        message,
        'this group is not attached to a workspace.\n`/bind <workspace id or title>` — or `/workspace new <title>` in the bot chat.',
      )
    }

    // A multi-workspace group's General is the group dashboard. It has no
    // workspace, which is exactly why routing checks it before resolving one.
    if (threadId === 0 && groupEntries.length > 1) {
      return handleGroupDashboard(message)
    }

    const resolved = resolveTopicWorkspace(message.chat.id, threadId)
    if (resolved === undefined) {
      return reply(
        message,
        [
          'this topic is not assigned to a workspace.',
          `rename it with one of ${groupEntries.map(([, workspace]) => `\`${topicPrefixOf(workspace)}\``).join(', ')} followed by the session title,`,
          'or use General and `/new <workspace> <title>`.',
        ].join('\n'),
      )
    }
    const [workspaceId, workspace] = resolved
    const bound = sessionFor(bindings, message.chat.id, threadId)
    const systemThread = groupEntries.length > 1 ? 0 : (workspace.systemThreadId ?? 0)
    if (bound === undefined && threadId === systemThread) {
      if (forwarded !== undefined) {
        return reply(message, 'forwarded messages belong in a session topic — open one and send them there.')
      }
      if (media !== undefined) {
        return reply(message, 'attachments belong in a session topic — open one and send them there.')
      }
      return groupEntries.length > 1
        ? handleGroupDashboard(message)
        : handleDashboard(message, workspaceId, workspace)
    }

    if (threadId !== 0) await rememberThread(workspaceId, workspace, threadId)

    if (forwarded !== undefined) {
      return handleForwardedTurn(message, workspaceId, workspace, threadId, forwarded)
    }

    // Albums are several updates; let the group debounce decide, then flush.
    if (media?.groupId !== undefined) {
      return handleMediaMessage(message, workspaceId, workspace, threadId, media)
    }

    const rawSession = text ?? media?.caption ?? ''
    const unescaped = unescapeLeadingSlash(rawSession)
    const sessionText = unescaped.text
    if (text !== undefined) text = sessionText
    if (media !== undefined) media.caption = sessionText

    if (!unescaped.escaped && sessionText.startsWith('/')) {
      // bootstrap: a topic that holds no conversation may claim itself as the
      // dashboard topic, otherwise there is no way to create one off General
      if (/^\/dashboard\b/.test(sessionText) && sessionFor(bindings, message.chat.id, threadId) === undefined) {
        return handleDashboard(message, workspaceId, workspace)
      }
      return handleSessionSlash(
        message,
        workspaceId,
        workspace,
        threadId,
        sessionText,
        media,
        reference,
      )
    }
    if (media !== undefined) {
      if (reference !== undefined) {
        const userId = message.from?.id ?? 0
        const pending = takePendingGroupsFor(message.chat.id, threadId, userId)
        const staged = takeStaged(stagedKey(message.chat.id, threadId, userId))
        return handleReferenceTurn(
          message,
          workspaceId,
          workspace,
          threadId,
          media.caption,
          reference,
          [...staged, ...pending, toStaged(message, media)],
          true,
        )
      }
      return handleMediaMessage(message, workspaceId, workspace, threadId, media)
    }
    if (text === undefined) return

    const userId = message.from?.id ?? 0
    const pending = takePendingGroupsFor(message.chat.id, threadId, userId)
    const staged = takeStaged(stagedKey(message.chat.id, threadId, userId))
    if (reference !== undefined) {
      return handleReferenceTurn(
        message,
        workspaceId,
        workspace,
        threadId,
        text,
        reference,
        [...staged, ...pending],
        false,
      )
    }
    const attachments = [...staged, ...pending]
    if (attachments.length > 0) {
      return processMediaPrompt(message, workspaceId, workspace, threadId, attachments, text)
    }
    return handleSession(message, workspaceId, workspace, threadId, text)
  }

  // --- reconciler ----------------------------------------------------------

  /**
   * Adopt workspaces the runtime already has but Telegram has never seen.
   *
   * `/workspace new` writes a binding, but a workspace created in the Web UI
   * has only the runtime registration. Without this pass `/workspaces` lists
   * just the Telegram-created subset, and `/bind` cannot name the rest.
   * Imported entries start unbound (`chatId: 0`) and are persisted like any
   * other group-less workspace, so `/workspace link` and the startgroup link
   * work immediately.
   */
  const discoverRegistryWorkspaces = async (
    options: { markReminded?: boolean } = {},
  ): Promise<number> => {
    const registry = registryOf(ctx)
    if (registry === undefined) return 0
    let added = 0
    let changed = false
    for (const entry of registry.list()) {
      const id = String(entry.id)
      if (id.length === 0) continue
      const existing = bindings.workspaces[id]
      if (existing === undefined) {
        bindings.workspaces[id] = {
          chatId: 0,
          path: entry.path,
          title: entry.title.length > 0 ? entry.title : entry.path.split('/').pop() ?? id.slice(0, 8),
        }
        added += 1
        changed = true
        if (options.markReminded === true) reminded.add(id)
        continue
      }
      if (existing.chatId === 0
        && (existing.title !== entry.title || existing.path !== entry.path)) {
        existing.title = entry.title.length > 0 ? entry.title : existing.title
        existing.path = entry.path
        changed = true
      }
    }
    if (changed) await persist()
    return added
  }

  const reconcileOnce = async (): Promise<void> => {
    if (reconciling || stopped) return
    reconciling = true
    try {
      const registry = registryOf(ctx)
      if (registry === undefined) return
      const discovered = await discoverRegistryWorkspaces()
      if (discovered > 0) {
        stderr(`registry: adopted ${String(discovered)} workspace(s) the Web UI already had`)
      }
      const entries = new Map(registry.list().map((entry) => [String(entry.id), entry]))

      for (const [id, workspace] of Object.entries(bindings.workspaces)) {
        const entry = entries.get(id)
        if (entry === undefined) {
          if (!reminded.has(id) && bindings.controlChatId !== undefined) {
            reminded.add(id)
            await replyInControl(`workspace \`${id.slice(0, 8)}…\` (${workspace.title}) is gone from DSH — \`/workspace rm\` to forget it`)
          }
          continue
        }
        if (workspace.chatId !== 0 && entry.title !== workspace.title) {
          workspace.title = entry.title
          bindings.workspaces[id] = workspace
          const shared = groupWorkspaceEntries(workspace.chatId).length > 1
          if (!shared) await groupTitle(workspace.chatId, workspace.title)
          await persist()
          if (shared) await retitleGroupTopics(workspace.chatId)
        }
        if (workspace.chatId === 0 && bindings.controlChatId !== undefined && !reminded.has(id)) {
          reminded.add(id)
          await replyInControl(`workspace **${workspace.title}** has no group yet:\n${linkFor(id)}`)
        }
      }
    } catch (error) {
      logger.warn(`dsh-telegram-connector: reconcile failed: ${String(error)}`)
    } finally {
      reconciling = false
    }
  }

  // --- lifecycle -----------------------------------------------------------

  const pollLoop = async (): Promise<void> => {
    while (!stopped) {
      try {
        const updates = await client.getUpdates(offset, pollTimeoutSeconds)
        for (const update of updates) {
          if (update.update_id >= offset) offset = update.update_id + 1
          if (update.widget_query !== undefined) {
            await handleWidgetQuery(update.widget_query)
            continue
          }
          const message = update.message
          if (message === undefined) {
            const query = update.callback_query
            if (query === undefined) continue
            if (query.data?.startsWith('rc:')) {
              await handleRichCallback(query)
              continue
            }
            if (query.data?.startsWith('upd:start:')) {
              await startUpdate(query)
              continue
            }
            if (query.data?.startsWith('upd:cancel:')) {
              await cancelUpdate(query)
              continue
            }
            if (query.data?.startsWith('upd:cross:')) {
              await crossUpdate(query)
              continue
            }
            if (staleUpdateBatch) {
              await client.answerCallbackQuery(query.id, 'update finished — send your request again').catch(() => undefined)
              continue
            }
            if (bindings.update !== undefined) {
              await client.answerCallbackQuery(query.id, 'system update pending').catch(() => undefined)
              continue
            }
            if (!isAllowed(query.from?.id)) {
              await client.answerCallbackQuery(query.id, 'not authorized').catch(() => undefined)
              continue
            }
            // Confirm/Cancel cards carry their own author and admin checks.
            if (query.data?.startsWith('cfm:') || query.data?.startsWith('cxl:')) {
              await handleConfirmCallback(query, query.data.startsWith('cfm:') ? 'confirm' : 'cancel')
              continue
            }
            // Dashboard buttons decide their own permissions: workspace actions
            // are allowlist-only, deployment actions are admin-only.
            if (query.data?.startsWith('dash:')) {
              await handleDashboardButton(query)
              continue
            }
            // Trial Commit/Roll back, component Enable/Disable/Port, update
            // cancel and Take over all change the deployment for every user;
            // the typed equivalents require admin, so the buttons must too.
            if (!isAdmin(query.from?.id)) {
              await client.answerCallbackQuery(query.id, 'only the admin can do that').catch(() => undefined)
              continue
            }
            if (query.data?.startsWith('cmp:')) {
              await handleComponentButton(query)
              continue
            }
            if (query.data?.startsWith('own:take')) {
              await handleTakeOver(query)
              continue
            }
            await handleTrialButton(query)
            continue
          }
          if (
            message.text === undefined &&
            mediaDescriptor(message) === undefined &&
            message.rich_message === undefined &&
            message.forward_origin === undefined &&
            message.forward_from === undefined &&
            message.forward_from_chat === undefined &&
            message.forum_topic_edited === undefined &&
            message.new_chat_title === undefined &&
            message.forum_topic_created === undefined &&
            message.forum_topic_closed === undefined &&
            message.forum_topic_reopened === undefined
          ) {
            continue
          }
          if (!isAllowed(message.from?.id)) {
            stderr(`refused update from id=${String(message.from?.id)} chat=${message.chat.id} text=${JSON.stringify((message.text ?? '').slice(0, 40))}`)
            if (message.text !== undefined) {
              await reply(
                message,
                `You are not authorized to use this bot.\n\nyour id: \`${String(message.from?.id)}\`\n\nAsk whoever installed the bot to add this id to \`ALLOWED_USER_IDS\` in the deployment \`.env\`, then restart dsh.`,
              ).catch(() => undefined)
            }
            continue
          }
          if (staleUpdateBatch) {
            // A queued command refers to a deployment state the update just
            // replaced (`/system cancel`, a retried update, a trial confirm), so
            // refuse those. A plain prompt or attachment is safe: the session
            // survived the restart, and the user expects it to be delivered.
            if (!(message.text ?? '').trimStart().startsWith('/')) {
              await handleMessage(message)
              continue
            }
            if (!staleUpdateNotified.has(message.chat.id)) {
              staleUpdateNotified.add(message.chat.id)
              await reply(message, 'the update finished — commands sent while it restarted are not executed; send it again.').catch(() => undefined)
            }
            continue
          }
          await handleMessage(message)
        }
        if (staleUpdateBatch) {
          staleUpdateBatch = false
          staleUpdateNotified.clear()
        }
        if (offset !== bindings.lastUpdateId) {
          bindings.lastUpdateId = offset
          void persist()
        }
        lastErrorAt = 0
      } catch (error) {
        const now = Date.now()
        if (now - lastErrorAt > 30_000) {
          logger.warn(`dsh-telegram-connector: poll error: ${String(error)}`)
          lastErrorAt = now
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000))
      }
    }
  }

  /** Deliver turns that were journaled but never acknowledged (crash, outage). */
  const flushBridgeTurns = async (): Promise<void> => {
    const bySession = new Map<string, TurnRecord[]>()
    for (const turn of bridge.pendingTurns()) {
      const list = bySession.get(turn.sessionId) ?? []
      list.push(turn)
      bySession.set(turn.sessionId, list)
    }
    for (const [sessionId, turns] of bySession) {
      const found = bindingForSession(sessionId)
      if (found === undefined) {
        stderr(`bridge: ${turns.length} undelivered turn(s) for unbound session ${sessionId}`)
        continue
      }
      const shown = turns.slice(-10)
      const lines = [`**while the connector was away** · ${turns.length} turn(s)`]
      if (turns.length > shown.length) lines.push(`_(${turns.length - shown.length} earlier turn(s) omitted)_`)
      for (const turn of shown) {
        if (turn.user !== undefined) lines.push(`> **you**: ${turn.user.replace(/\s+/g, ' ').slice(0, 300)}`)
        lines.push(`> **assistant**: ${turn.assistant.replace(/\s+/g, ' ').slice(0, 700)}`)
      }
      // Enqueue first, then retire the journal: the digest is durable in the
      // outbox, so a crash cannot duplicate the catch-up on the next boot.
      let queued = true
      for (const chunk of splitMessage(lines.join('\n\n'))) {
        try {
          await outbox.enqueue({
            id: randomUUID(),
            chatId: found.chatId,
            threadId: found.threadId,
            text: chunk,
            priority: 'normal',
            createdAt: Date.now(),
          })
        } catch (error) {
          queued = false
          stderr(`bridge: cannot queue catch-up: ${String(error)}`)
          break
        }
      }
      if (queued) {
        for (const turn of turns) await bridge.completeTurn(turn.id)
      }
    }
  }

  /** Re-inject prompts that were journaled but never acknowledged. */
  const replayBridgeInputs = async (): Promise<void> => {
    for (const input of bridge.pendingInputs()) {
      // A refused prompt waits for a take-over restart, not for weeks.
      if (!isFreshInput(input.at)) {
        await bridge.completeInput(input.id).catch(() => undefined)
        stderr(`bridge: dropping a stale queued prompt (${input.id})`)
        continue
      }
      const found = bindingForSession(input.sessionId)
      if (found === undefined) continue
      const workspace = bindings.workspaces[found.bound.workspaceId]
      if (workspace === undefined) continue
      const pseudo = {
        chat: { id: found.chatId, type: 'supergroup' },
        message_thread_id: found.threadId,
        message_id: 0,
      } as TgMessage
      const runtime = runtimeFor(pseudo, workspace, found.bound)
      try {
        const agent = await ensureAgent(runtime)
        await finishStream(runtime)
        resetStream(runtime)
        runtime.lastPrompt = input.text
        injected.set(input.sessionId, Date.now())
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: '[via Telegram]' }, { type: 'text', text: input.text }],
          source: { kind: 'user' },
        }))
        await bridge.completeInput(input.id)
      } catch (error) {
        stderr(`bridge: cannot replay prompt ${input.id}: ${String(error)}`)
      }
    }
  }

  let publisherTimer: NodeJS.Timeout | undefined
  const reportedMissing = new Set<string>()
  const reportedInvalid = new Set<string>()

  /** Resolve publisher identities and check they are members of every bound group. */
  const validatePublishers = async (): Promise<void> => {
    for (const bot of botPool.bots) {
      if (bot.main || bot.disabled === true) continue
      if (bot.id !== undefined) continue
      try {
        const me = await bot.client.getMe()
        bot.id = me.id
        bot.username = me.username
        // stderr, not the harness logger: this is what `journalctl -u dsh.service` shows
        stderr(`${bot.label} connected as @${me.username ?? me.id}`)
      } catch (error) {
        bot.disabled = true
        const reason = error instanceof TelegramApiError
          ? `Telegram rejected it (${String(error.errorCode ?? 'error')}: ${error.description})`
          : `Telegram could not be reached (${error instanceof Error ? error.message : String(error)})`
        stderr(`${bot.label} token is unusable: ${reason}`)
        if (bindings.controlChatId !== undefined && !reportedInvalid.has(bot.label)) {
          reportedInvalid.add(bot.label)
          await sendTo(
            bindings.controlChatId,
            0,
            [
              `**${bot.label}** token is unusable: ${reason}.`,
              '',
              'That bot is ignored until dsh restarts, so messages are paced on the main bot only.',
              'Check the token with @BotFather (it must be the bot HTTP API token, not a chat id),',
              'replace it in `DSH_TELEGRAM_PUBLISHER_TOKENS`, then restart dsh.',
            ].join('\n'),
            'control',
          )
        }
      }
    }

    const membership = new Map<string, { present: number; missing: number }>()
    const groupChats = new Set<number>()
    for (const workspace of Object.values(bindings.workspaces)) {
      if (workspace.chatId !== 0) groupChats.add(workspace.chatId)
    }
    for (const chatId of groupChats) {
      const threadId = groupDashboardThread(chatId)
      for (const bot of botPool.bots) {
        if (bot.main || bot.disabled === true || bot.id === undefined) continue
        try {
          const member = await client.getChatMember(chatId, bot.id)
          const present = member.status === 'member'
            || member.status === 'administrator'
            || member.status === 'creator'
          botPool.markMissing(bot, chatId, !present)
          const stats = membership.get(bot.label) ?? { present: 0, missing: 0 }
          if (present) stats.present += 1
          else stats.missing += 1
          membership.set(bot.label, stats)
          const key = `${chatId}:${bot.label}`
          if (present) {
            reportedMissing.delete(key)
            continue
          }
          if (reportedMissing.has(key)) continue
          reportedMissing.add(key)
          const who = bot.username === undefined ? bot.label : `@${bot.username}`
          await sendTo(
            chatId,
            threadId,
            `${who} (${bot.label}) is not in this group — add it as a member to raise the rate limit (20 messages/min per bot).`,
            'control',
          )
        } catch (error) {
          stderr(`membership check failed for ${bot.label}: ${String(error)}`)
        }
      }
    }

    for (const bot of botPool.bots) {
      if (bot.main || bot.disabled === true) continue
      const stats = membership.get(bot.label)
      if (stats === undefined) continue
      const total = stats.present + stats.missing
      if (total === 0) stderr(`${bot.label}: no bound groups yet`)
      else stderr(`${bot.label}: member of ${stats.present}/${total} bound group(s)`)
    }
  }

  const ensurePolling = (): void => {
    if (!started || polling || stopped || botToken().trim().length === 0) return
    polling = true
    void pollLoop().finally(() => {
      polling = false
    })
  }

  const start = async (): Promise<void> => {
    // A file that could not be read is set aside by the loader; say so in the
    // chat, once, instead of letting the bot answer "not attached" forever.
    let loadWarning = ''
    bindings = await loadBindings(file, (line) => { loadWarning = line })
    topicTitles.clear()
    for (const [key, title] of Object.entries(bindings.topicTitles ?? {})) topicTitles.set(key, title)
    if (loadWarning.length > 0) {
      void (async () => {
        const chat = bindings.controlChatId
        if (chat === undefined) return
        await sendTo(
          chat,
          0,
          `**bindings.json could not be used** — ${loadWarning}.\n\nEvery topic binding is gone; run \`/sync\` in each group to rebuild them.`,
          'control',
        )
      })()
    }
    startStagedSweep()
    startProcessCardSweep()
    await closeAllProcessCards('Connector restarted — process view closed.')
      .catch((error: unknown) => stderr(`cannot close stale process cards: ${String(error)}`))
    offset = bindings.lastUpdateId ?? 0
    if (bindings.update !== undefined && bindings.update.phase === 'pending') {
      // A confirmation card from before a restart: no job was started, so it
      // must not be mistaken for a completed update.
      const expired = bindings.update
      delete bindings.update
      drainState = undefined
      await persist()
      if (expired.messageId !== undefined) {
        void botPool.waitEdit(botPool.main, expired.chatId)
          .then(() => client.editMessageText(
            expired.chatId,
            expired.messageId as number,
            '⌛ this update request expired (dsh restarted). Send `/system update setup` again.',
            { replyMarkup: { inline_keyboard: [] } },
          ))
          .catch(() => undefined)
      }
    } else if (bindings.update !== undefined) {
      // The runtime was restarted by the updater. The first poll batch is what
      // arrived while dsh was down: answer it once, do not execute it.
      const pending = bindings.update
      staleUpdateBatch = true
      delete bindings.update
      drainState = undefined
      await persist()
      stderr('setup update completed; the first queued batch will be rejected')
      // The updater normally reports directly; if its Bot API call failed, it
      // leaves result.json behind for this boot to report.
      setTimeout(() => { void reportStoredUpdate(pending) }, 5000)
      const pendingMessageId = pending.messageId
      if (pendingMessageId !== undefined) {
        void botPool.waitEdit(botPool.main, pending.chatId)
          .then(() => client.editMessageText(
            pending.chatId,
            pendingMessageId,
            'setup update restarted — waiting for the updater result.',
            { replyMarkup: { inline_keyboard: [] } },
          ))
          .catch(() => undefined)
      }
    }
    await loadRateStats()
    await bridge.start().catch((error: unknown) => stderr(`bridge recovery failed: ${String(error)}`))
    await outbox.start().catch((error: unknown) => stderr(`outbox recovery failed: ${String(error)}`))
    // start listening first: getMe only feeds the startgroup link, and waiting on
    // it (slow network at boot) used to leave the bot deaf for a minute
    stderr(
      botPool.bots.length > 1
        ? `bots: main + ${botPool.bots.length - 1} publisher(s)`
        : 'bots: main only (set DSH_TELEGRAM_PUBLISHER_TOKENS to add senders)',
    )
    await discoverRegistryWorkspaces({ markReminded: true })
      .then((added) => {
        if (added > 0) stderr(`registry: adopted ${String(added)} workspace(s) the Web UI already had`)
      })
      .catch((error: unknown) => stderr(`registry discovery failed: ${String(error)}`))
    void healRegistry()
      .then(async (healed) => {
        if (healed.restored === 0 && healed.attached === 0) return
        stderr(`registry: restored ${String(healed.restored)} workspace(s), re-attached ${String(healed.attached)} session(s)`)
        const chat = bindings.controlChatId
        if (chat === undefined) return
        await sendTo(
          chat,
          0,
          `the runtime's workspace registry did not list ${String(healed.restored)} workspace(s) / ${String(healed.attached)} session(s) that Telegram still had — they are back, and the web UI lists them again.`,
          'control',
        )
      })
      .catch((error: unknown) => stderr(`registry repair failed: ${String(error)}`))
    started = true
    if (botToken().trim().length === 0) {
      stderr('not configured: set the bot token on the Plugins page; polling starts when it is saved')
    } else {
      ensurePolling()
    }
    void announceTrial()
    void flushBridgeTurns().catch((error: unknown) => stderr(`bridge flush failed: ${String(error)}`))
    void replayBridgeInputs().catch((error: unknown) => stderr(`bridge replay failed: ${String(error)}`))
    void validatePublishers().catch((error: unknown) => stderr(`publisher validation failed: ${String(error)}`))
    if (botPool.bots.length > 1) {
      publisherTimer = setInterval(() => {
        void validatePublishers().catch((error: unknown) => stderr(`publisher validation failed: ${String(error)}`))
      }, 6 * 60 * 60 * 1000)
    }
    void client
      .getMe()
      .then(async (me) => {
        botUsername = me.username
        logger.info(`dsh-telegram-connector: @${me.username ?? me.id} connected`)
        stderr(`connected as @${me.username ?? me.id}`)
        // The command menu: Telegram shows it above the input box, and an empty
        // one is the first thing a new user notices. Two scopes, because the
        // private chat and the groups accept different commands.
        const privateMenu = commandMenu('private')
        await client.setMyCommands(privateMenu).catch((error: unknown) => {
          stderr(`cannot set the private command menu: ${String(error)}`)
        })
        await client
          .setMyCommands(commandMenu('group'), { scope: { type: 'all_group_chats' } })
          .catch((error: unknown) => stderr(`cannot set the group command menu: ${String(error)}`))
      })
      .catch((error: unknown) => {
        logger.warn(`dsh-telegram-connector: cannot reach Telegram: ${String(error)}`)
        stderr(`getMe failed: ${String(error)}`)
      })
    if (reconcileIntervalMs > 0) {
      // never let a background tick become an unhandled rejection: cordis treats
      // that as a fatal load failure and takes the whole runtime down
      reconcileTimer = setInterval(() => {
        void reconcileOnce().catch((error: unknown) => {
          logger.warn(`dsh-telegram-connector: reconcile tick failed: ${String(error)}`)
        })
      }, reconcileIntervalMs)
    }
  }

  const stop = async (): Promise<void> => {
    stopped = true
    stopStagedSweep()
    stopProcessCardSweep()
    for (const runtime of runtimes.values()) {
      if (runtime.processCard?.timer !== undefined) clearTimeout(runtime.processCard.timer)
      runtime.processActive = false
      runtime.process = []
      runtime.processCard = undefined
    }
    await closeAllProcessCards('Connector stopped — process view closed.')
      .catch((error: unknown) => stderr(`cannot close process cards: ${String(error)}`))
    for (const group of pendingGroups.values()) {
      if (group.timer !== undefined) clearTimeout(group.timer)
    }
    pendingGroups.clear()
    for (const items of stagedMedia.values()) unmarkStaged(items)
    stagedMedia.clear()
    if (reconcileTimer !== undefined) clearInterval(reconcileTimer)
    if (publisherTimer !== undefined) clearInterval(publisherTimer)
    for (const timer of queueStatusTimers.values()) clearTimeout(timer)
    queueStatusTimers.clear()
    await Promise.all([...runtimes.values()].map((runtime) => disposeRuntime(runtime)))
    runtimes.clear()
    await Promise.race([
      outbox.stop(),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ])
    await persist()
  }

  /** sessionId → topic, for sessions this connector did not create (web UI ones). */
  const bindingForSession = (sessionId: string): { chatId: number; threadId: number; bound: SessionBinding } | undefined => {
    for (const [key, bound] of Object.entries(bindings.sessions)) {
      if (bound.sessionId !== sessionId) continue
      const [chat, thread] = key.split(':')
      return { chatId: Number(chat), threadId: Number(thread), bound }
    }
    return undefined
  }

  /** Where a session bound to a topic would be mirrored to. */
  const mirrorTarget = (
    sessionId: string,
  ): { chatId: number; threadId: number; workspace: WorkspaceBinding; bound: SessionBinding } | undefined => {
    const found = bindingForSession(sessionId)
    if (found === undefined) return undefined
    const workspace = bindings.workspaces[found.bound.workspaceId]
    if (workspace === undefined) return undefined
    return { chatId: found.chatId, threadId: found.threadId, workspace, bound: found.bound }
  }

  /** Announce a DSH 0.3 auto-resumed Session in its bound topic. */
  const announceAutoResume = (sessionId: string): void => {
    const target = mirrorTarget(sessionId)
    if (target === undefined) return
    void sendTo(
      target.chatId,
      target.threadId,
      '↻ **Resumed automatically** after a Host restart — the turn below continues the interrupted work.',
    ).catch(() => undefined)
  }

  /**
   * Mirror a conversation driven elsewhere into its topic.
   *
   * Same sink as a Telegram turn — buffer, flush, edits — so both surfaces look
   * alike. The prompt is echoed because Telegram never saw it, and the answer
   * follows in a message of its own: a mirrored turn ends with a fresh sink
   * (see `turn/start` below), never with the previous turn's message list.
   */
  const mirror = (sessionId: string, text: string, fromUser: boolean): void => {
    const target = mirrorTarget(sessionId)
    if (target === undefined) return
    // A Telegram turn that actually holds this topic is already posting; a
    // runtime without an agent is a failed attempt, not a claim.
    const claimed = claimsTopic(
      [...runtimes.values()].map((candidate) => ({
        chatId: candidate.chatId,
        threadId: candidate.threadId,
        hasAgent: candidate.agent !== undefined,
        foreign: candidate.foreign === true,
      })),
      target.chatId,
      target.threadId,
    )
    if (claimed) return
    const sink = sinkForBinding(target.chatId, target.threadId, target.workspace, target.bound)
    const name = target.workspace.title ?? 'workspace'
    if (fromUser) {
      // A mirrored prompt is its own message, and it opens a new turn: releasing
      // the agent leaves the old sink in place, so without this reset the answer
      // would be edited into the previous Telegram turn's reply.
      if (sink.parts.length > 0 || sink.buffer.length > 0) resetStream(sink)
      sink.mirror = true
      sink.lastPrompt = text
      sink.lastPromptAt = Date.now()
      sink.gate = sendToConfirmed(target.chatId, target.threadId, `**you (web)** · ${name}\n${text}`)
      return
    }
    // The answer streams through the sink, so the topic shows it the way a
    // Telegram turn looks: one message, edited as the text arrives.
    sink.buffer = sink.buffer.length === 0 ? text : `${sink.buffer}\n\n${text}`
    scheduleFlush(sink)
  }

  /** Largest document the public Bot API accepts. */
  const MAX_DELIVERABLE_BYTES = 50 * 1024 * 1024
  /** sessionId:turn:path → already handled, so nested present calls do not repeat. */
  const deliveredFiles = new Map<string, number>()

  const markDelivered = (key: string): boolean => {
    if (deliveredFiles.has(key)) return false
    if (deliveredFiles.size >= 1000) {
      const oldest = deliveredFiles.keys().next().value
      if (oldest !== undefined) deliveredFiles.delete(oldest)
    }
    deliveredFiles.set(key, Date.now())
    return true
  }

  /**
   * Send files the agent explicitly declared with `present`.
   *
   * A bound session delivers into its topic. A session with no Telegram binding
   * goes to its workspace's group dashboard, or to the control chat when the
   * workspace has no group — otherwise a Web-UI-built APK would stay invisible
   * to Telegram. Files must resolve inside the workspace, so a declaration
   * cannot copy arbitrary host files into a group.
   */
  const deliverPresented = async (
    session: { id?: unknown; header?: { cwd?: unknown } },
    data: unknown,
  ): Promise<void> => {
    if (typeof data !== 'object' || data === null) return
    const value = data as { turn?: unknown; files?: unknown }
    if (!Array.isArray(value.files)) return
    const sessionId = String(session.id ?? '')
    if (sessionId.length === 0) return
    const turn = typeof value.turn === 'number' && Number.isSafeInteger(value.turn) ? value.turn : 0
    const target = mirrorTarget(sessionId)
    const cwd = typeof session.header?.cwd === 'string' && session.header.cwd.length > 0
      ? resolve(session.header.cwd)
      : undefined
    const workspace = target?.workspace
      ?? (cwd === undefined ? undefined : Object.values(bindings.workspaces).find((candidate) => resolve(candidate.path) === cwd))
      ?? (cwd === undefined ? undefined : { chatId: 0, path: cwd, title: basename(cwd) })
    if (workspace === undefined) return
    const chatId = target?.chatId ?? (workspace.chatId !== 0 ? workspace.chatId : bindings.controlChatId)
    if (chatId === undefined) return
    const threadId = target?.threadId ?? (workspace.chatId !== 0 ? (workspace.systemThreadId ?? 0) : 0)
    const title = (await sessionTitleOf(sessionId).catch(() => undefined)) ?? `session ${sessionId.slice(-8)}`
    const context = `${workspace.title} / ${title}`

    for (const raw of value.files) {
      if (typeof raw !== 'object' || raw === null) continue
      const file = raw as { path?: unknown; description?: unknown }
      if (typeof file.path !== 'string' || file.path.trim().length === 0) continue
      const key = `${sessionId}:${String(turn)}:${file.path}`
      if (!markDelivered(key)) continue
      const declared = isAbsolute(file.path) ? resolve(file.path) : resolve(workspace.path, file.path)
      let actual: string
      let root: string
      try {
        [actual, root] = await Promise.all([realpath(declared), realpath(workspace.path)])
      } catch (error) {
        stderr(`deliverable: cannot resolve ${declared}: ${String(error)}`)
        continue
      }
      if (actual !== root && !actual.startsWith(`${root}${sep}`)) {
        await sendTo(chatId, threadId, `deliverable not sent: \`${basename(actual)}\` is outside workspace **${workspace.title}**.`).catch(() => undefined)
        continue
      }
      const info = await stat(actual).catch(() => undefined)
      if (info === undefined || !info.isFile()) continue
      if (info.size > MAX_DELIVERABLE_BYTES) {
        await sendTo(
          chatId,
          threadId,
          `deliverable not sent: \`${basename(actual)}\` is ${formatBytes(info.size)}; Telegram accepts documents up to 50 MB. Open it in the Web UI.`,
        ).catch(() => undefined)
        continue
      }
      const description = typeof file.description === 'string' ? file.description.trim() : ''
      const caption = truncate(
        target === undefined || target.chatId === 0
          ? `${context}${description.length === 0 ? '' : ` — ${description}`}`
          : (description.length > 0 ? description : `Delivered from ${title}`),
        1024,
      )
      try {
        await botPool.takeMain(chatId)
        await client.sendDocument(chatId, await readFile(actual), basename(actual), {
          ...(threadId === 0 ? {} : { threadId }),
          ...(caption.length === 0 ? {} : { caption }),
        })
      } catch (error) {
        logger.warn(`dsh-telegram-connector: cannot send deliverable ${actual}: ${String(error)}`)
        await sendTo(chatId, threadId, `could not send deliverable \`${basename(actual)}\` to Telegram: ${error instanceof Error ? error.message : String(error)}`).catch(() => undefined)
      }
    }
  }

  ctx.on('session/event', (session, event: SessionEvent) => {
    // `deliverables/presented` is declared by the present tool, not by the
    // session type this plugin imports; keep the boundary explicitly unknown.
    const custom = event as { type: string; data?: unknown }
    if (custom.type !== 'deliverables/presented') return
    void deliverPresented(session, custom.data).catch((error: unknown) => {
      stderr(`deliverable forwarding failed: ${String(error)}`)
    })
  })

  /**
   * One sink per topic, whichever surface drives it. A Telegram turn streams and
   * shows a process card; a mirrored web turn streams the same way but echoes the
   * prompt instead (Telegram never saw it) and shows no card — the user is
   * watching the process in the web UI.
   */
  ctx.on('session/event', (session, event: SessionEvent) => {
    if ((event as { type: string }).type === 'user/message') {
      const source = (event.data as { source?: { kind?: string } }).source
      if (source?.kind === 'session-auto-resume') {
        const resumedId = String((session as { id?: unknown }).id ?? '')
        if (resumedId.length > 0) announceAutoResume(resumedId)
      }
    }
    const owner = [...runtimes.values()].find((candidate) => candidate.agent?.session === session)
    if (owner !== undefined && owner.foreign !== true) {
      const sessionId = String((session as { id?: unknown }).id ?? '')
      if (event.type === 'user/message' && sessionId.length > 0) {
        const pending = injected.get(sessionId)
        if (pending !== undefined) injected.delete(sessionId)
        const source = (event.data as { source?: { kind?: string } }).source
        if (isForeignPrompt(pending !== undefined, source?.kind)) {
          releaseAgent(owner)
          stderr(`session ${sessionId} is driven elsewhere; mirroring it instead of streaming`)
        }
      }
    }
    if (owner === undefined || owner.foreign === true) {
      const sessionId = String((session as { id?: unknown }).id ?? '')
      if (sessionId.length === 0) return
      const eventType = (event as { type: string }).type
      const target = (): TopicRuntime | undefined => {
        const found = mirrorTarget(sessionId)
        if (found === undefined) return undefined
        return sinkForBinding(found.chatId, found.threadId, found.workspace, found.bound)
      }
      if (eventType === 'turn/start') {
        const sink = target()
        if (sink === undefined) return
        sink.mirror = true
        sink.foreign = true
        // A turn that starts with nothing buffered (a scheduler or goal turn
        // has no prompt to mirror) gets a fresh message instead of editing the
        // previous answer. Anything still buffered is left alone: it belongs to
        // the turn that is only now finishing.
        if (sink.buffer.trim() === (sink.lastFlushed ?? '').trim()) resetStream(sink)
        return
      }
      if (eventType === 'turn/end') {
        const sink = [...runtimes.values()].find((candidate) => {
          const found = mirrorTarget(sessionId)
          return found !== undefined && candidate.chatId === found.chatId && candidate.threadId === found.threadId
        })
        if (sink === undefined) return
        // Journal the turn like a Telegram one: without it a restart inside the
        // flush window loses the answer, and the catch-up digest never sees it.
        const text = sink.buffer.trim()
        if (text.length > 0) {
          void bridge.recordTurn(sink.session.sessionId, text, sink.lastPrompt)
            .then((turn) => {
              if (sink.parts.length > 0) {
                void bridge.completeTurn(turn.id)
                return
              }
              sink.pendingTurnId = turn.id
            })
            .catch((error: unknown) => stderr(`bridge: cannot record mirrored turn: ${String(error)}`))
        }
        void finishStream(sink)
        return
      }
      if (event.type === 'user/message') {
        const pending = injected.get(sessionId)
        if (pending !== undefined) {
          injected.delete(sessionId)
          return
        }
        // Only a human prompt is mirrored; DSH records injected model context
        // (time readings, skill content, notices) as user/message too.
        const text = promptText(event.data)
        if (text !== undefined) mirror(sessionId, text, true)
        return
      }
      if (event.type === 'assistant/message') {
        const text = messageText(event.data.message)
        if (text.length > 0) mirror(sessionId, text, false)
      }
      return
    }

    // attach may fail right after create if the session header is not persisted
    // yet; by the end of the first turn it certainly is
    if (event.type !== 'assistant/message') {
      const eventType = (event as { type: string }).type
      if (eventType === 'turn/start') {
        beginProcessTurn(owner)
        return
      }
      if (event.type === 'tool/call') {
        recordProcessItem(owner, {
          id: `tool:${String(event.data.callId)}`,
          kind: 'tool',
          label: toolLabel(event.data.name, event.data.arguments),
          status: 'running',
        })
        return
      }
      if (event.type === 'tool/result') {
        const callId = String(event.data.message.toolCallId)
        const reason = event.data.error?.reason
        completeProcessItem(
          owner,
          `tool:${callId}`,
          event.data.message.isError === true ? 'error' : 'done',
          reason === undefined ? undefined : redactPreview(reason),
        )
        return
      }
      if (eventType === 'command/run') {
        const data = (event as unknown as { data: { commandId?: unknown; name?: unknown; args?: unknown } }).data
        if (typeof data.name === 'string') {
          recordProcessItem(owner, {
            id: `command:${String(data.commandId)}`,
            kind: 'command',
            label: commandLabel(data.name, typeof data.args === 'string' ? data.args : undefined),
            status: 'running',
          })
        }
        return
      }
      if (eventType === 'command/done') {
        const data = (event as unknown as { data: { commandId?: unknown; kind?: string; text?: unknown } }).data
        completeProcessItem(
          owner,
          `command:${String(data.commandId)}`,
          data.kind === 'success' ? 'done' : 'error',
          data.kind === 'success' ? undefined : redactPreview(typeof data.text === 'string' ? data.text : 'command failed'),
        )
        return
      }
      if (event.type === 'user/message') {
        const source = (event.data as { source?: { kind?: string; name?: string } }).source
        if (source?.kind === 'skill-invocation' && typeof source.name === 'string') {
          recordProcessItem(owner, {
            id: `skill:${source.name}:${String((event as { seq?: unknown }).seq ?? Date.now())}`,
            kind: 'skill',
            label: skillLabel(source.name),
            status: 'done',
          })
        }
        return
      }
      if ((event as { type: string }).type === 'turn/end') {
        const text = owner.buffer.trim()
        if (text.length > 0) {
          // Journal the turn; if the live message was sent, it is already delivered.
          void bridge.recordTurn(owner.session.sessionId, text, owner.lastPrompt)
            .then((turn) => {
              if (owner.parts.length > 0) {
                // the live message already exists; the turn is delivered
                void bridge.completeTurn(turn.id)
                return
              }
              owner.pendingTurnId = turn.id
            })
            .catch((error: unknown) => stderr(`bridge: cannot record turn: ${String(error)}`))
        }
        // The final assistant chunk may still be waiting for the edit timer.
        // Flush it and only then retire the streaming reaction and summarize.
        void (async () => {
          await finishStream(owner)
          await finishProcessTurn(owner)
        })()
      }
      if ((event as { type: string }).type !== 'turn/end' || owner.attached === true) return
      const registry = registryOf(ctx)
      void registry
        ?.get?.(owner.session.workspaceId)
        ?.attachSession(owner.session.sessionId)
        .then(() => {
          owner.attached = true
        })
        .catch((error: unknown) => stderr(`attach retry failed: ${String(error)}`))
      return
    }
    const runtime = owner
    const text = event.data.message.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .filter((part) => part.length > 0)
      .join('\n')
    if (text.length === 0) return
    runtime.buffer = runtime.buffer.length === 0 ? text : `${runtime.buffer}\n\n${text}`
    scheduleFlush(runtime)
  })

  ctx.on('agent/error', (payload: { agent: Agent; error: unknown }) => {
    const message = payload.error instanceof Error ? payload.error.message : String(payload.error)
    lastAgentError = `${new Date().toISOString().slice(11, 19)} ${redactPreview(message)}`
    const runtime = [...runtimes.values()].find((candidate) => candidate.agent === payload.agent)
    if (runtime !== undefined) {
      if (/active write handle|already owned/i.test(message)) {
        // Another client holds the session. Mirror it, and say so instead of
        // rendering this as a mysterious interrupted turn.
        releaseAgent(runtime)
        const diagnosis = ownershipDiagnosis(runtime.session.sessionId, runtime.threadId)
        void (async () => {
          await finishStream(runtime)
          await finishProcessTurn(runtime, diagnosis.kind === 'topic' ? 'Session moved to another topic' : 'Session taken over by another client')
        })()
        // The prompt that provoked this never reached the agent, and the normal
        // path already marked it delivered — journal it again so the Take over
        // button really delivers it.
        const prompt = runtime.lastPrompt
        const recent = runtime.lastPromptAt !== undefined && Date.now() - runtime.lastPromptAt < 5 * 60 * 1000
        const queued = prompt !== undefined
          && prompt.length > 0
          && recent
          && runtime.lastPromptJournaled !== prompt
        if (queued) {
          runtime.lastPromptJournaled = prompt
          void bridge.recordInput(runtime.session.sessionId, prompt).catch((error: unknown) => {
            stderr(`cannot journal a held prompt: ${String(error)}`)
          })
        }
        void client.sendMessage(
          runtime.chatId,
          toTelegramHtml(queued && diagnosis.takeover
            ? `${diagnosis.message}\n\nYour message is queued: take over and it is delivered after the restart.`
            : diagnosis.message),
          {
            parseMode: 'HTML',
            ...(runtime.threadId === 0 ? {} : { threadId: runtime.threadId }),
            ...(queued && diagnosis.takeover
              ? { replyMarkup: { inline_keyboard: [[{ text: 'Take over (restarts dsh)', callback_data: 'own:take' }]] } }
              : {}),
          },
        ).catch((error: unknown) => stderr(`cannot post the take-over card: ${String(error)}`))
        return
      }
      if (runtime.processActive === true) {
        runtime.process = runtime.process.map((item) => item.status === 'running'
          ? { ...item, status: 'error' as const, detail: redactPreview(message) }
          : item)
      }
      void (async () => {
        await finishStream(runtime)
        await finishProcessTurn(runtime, 'Process interrupted')
      })()
      // The error text can quote a provider response, which occasionally echoes
      // the key it rejected: redact before it reaches a group.
      void sendTo(runtime.chatId, runtime.threadId, `Agent error: ${redactPreview(message)}`)
      return
    }


  })

  // A volatile-only config commit updates the running fiber in place; it does
  // not reload this plugin. Follow the values that affect the long-lived bot:
  // a new token changes the client and starts polling if it was idle.
  ctx.on('loader/volatile-update' as any, (paths: string[][]) => {
    const touched = (field: string): boolean => paths.some((path) => path[path.length - 1] === field)
    if (touched('botToken')) {
      const next = botToken().trim()
      client.setToken(next)
      stderr(next.length > 0 ? 'bot token updated; polling with the new token' : 'bot token cleared; polling will fail until one is set')
      ensurePolling()
    }
    if (touched('allowedUserIds')) stderr(`allowed users updated (${String(allowedUserIds().length)})`)
    if (touched('adminUserId')) stderr(`admin updated (${adminUserId() === undefined ? 'first allowed user' : String(adminUserId())})`)
  })

  ctx.effect(() => {
    // Owner reading records (DSH 0.3 ui-session-status). The service is
    // optional: an older runtime or a profile without the Web surface simply
    // leaves the map empty, and the card falls back to an unknown read state.
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = (ms: number): Promise<void> => new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', wake)
        resolve()
      }
      if (controller.signal.aborted) {
        resolve()
        return
      }
      timer = setTimeout(wake, ms)
      controller.signal.addEventListener('abort', wake, { once: true })
    })
    const follow = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        const service = sessionStatusOf(ctx)
        if (service === undefined) {
          await wait(5000)
          continue
        }
        try {
          for await (const frame of service.follow(controller.signal)) {
            if (frame.type === 'baseline') {
              readStates.clear()
              for (const state of frame.items) readStates.set(state.sessionId, state)
            } else {
              readStates.set(frame.state.sessionId, frame.state)
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            stderr(`session read-state stream ended: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        await wait(5000)
      }
    }
    void follow()
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  })

  ctx.effect(() => {
    void start()
    return () => {
      void stop()
    }
  })
}
