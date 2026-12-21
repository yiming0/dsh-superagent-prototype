/**
 * Host-enforced (hard) approvals for localgit Workers on the Local Session Bus.
 *
 * When the localsession Source is enabled with `approvalMode: 'ask'` under the localgit provider, this module gates the
 * DSH tool pipeline at runtime. For every Worker — or subagent whose `parentSession` chain leads to a Worker — whose
 * ticket has a localsession channel it (a) switches the DSH approval policy to `ask` (in addition to the permission
 * preset, and again on demand before an ask), (b) answers DSH `tools/pre-execute` with `ask` for every
 * non-`orchestrator_*` tool so DSH only dispatches after the approval seam grants `allowed-once`, and (c) answers DSH
 * `approval/request` by creating a fresh Bus approval on every request, polling until a human decides, the request is
 * aborted, or the Bus is unavailable (fail closed: only `allowed-once` lets the tool run).
 *
 * Under the localgit provider the listeners are attached from startup, but with `approvalMode: 'off'` (the default) every
 * handler is a pure pass-through: no policy is set and no network call is made. This lets an operator enable
 * `approvalMode: 'ask'` (or complete the localsession configuration) at runtime through Settings without a restart:
 * Settings calls `refresh()`, which applies `ask` to live qualifying agents, and `pre-execute` also ensures `ask` before
 * asking. This is a hard gate in DSH's tool pipeline, unlike the cooperative `orchestrator_request_approval` tools.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { Ticket } from '../core/index.ts'
import { ticketOfSession } from '../executor/dsh.ts'
import { SOURCE } from '../sources/localsession.ts'
import type { ApprovalCheckResult, ApprovalRequestInput, ApprovalRequestResult, Approvals } from './approvals.ts'
import type { Store } from './store.ts'

/** DSH approval outcomes; only `allowed-once` grants the call. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
/** DSH approval policy; the hard-approval module only ever sets `ask`. */
export type ApprovalPolicy = 'ask' | 'never'
/** The optional DSH approval service as consumed structurally (the plugin does not add a runtime dependency on it). */
export interface DshApprovalService {
  setPolicy(agent: Agent, policy: ApprovalPolicy): void
  request(req: { agent: Agent; toolName: string; callId?: string; reason?: string; signal?: AbortSignal }): Promise<ApprovalOutcome>
  overrideOf(session: Agent['session']): ApprovalPolicy | undefined
}
/** The DSH `approval/request` waterfall payload as seen by a root (unscoped) listener. */
export interface ApprovalRequestEvent {
  readonly agent: Agent
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}
/** The parts of the Bus approval client that hard approvals use (Approvals in production; a fake in tests). */
export type HardApprovalBus = Pick<Approvals, 'approvalMode' | 'request' | 'awaitDecision' | 'cancel'>
/** Host dependencies of `HardApprovals`. */
export interface HardApprovalsHost {
  readonly context: Context
  readonly store: Pick<Store, 'settings' | 'tickets'>
  readonly approvals: HardApprovalBus
  /** Only the localgit repository provider may hard-gate tools; GitHub and Feishu deployments never attach this. */
  readonly localGit: boolean
  /** Aborted when the Runtime stops; in-flight waits settle as cancelled, best-effort Bus cancels go out. */
  readonly lifetime?: AbortSignal
}
type EventListener = (...args: never[]) => unknown
interface EventHost { on(name: string, listener: EventListener, options?: { prepend?: boolean }): () => boolean }

/** Maximum characters kept from a tool name, call id and reason in the Bus approval summary/action. */
const TOOL_MAX = 200, CALL_MAX = 200, REASON_MAX = 500, SUMMARY_MAX = 1000
/** Maximum characters of the bounded argument preview shown to a human approver, before/after clipping. */
const PREVIEW_MAX = 1500, PREVIEW_FIELD_MAX = 400, PREVIEW_STRING_MAX = 400
/** Bounded in-memory bridge between a tool call's pre-execute and its approval request. */
const PREVIEW_TTL_MS = 5 * 60_000, MAX_PREVIEWS = 256
/** Parent session hops followed to find a subagent's Worker ticket; also bounds cycles. */
const MAX_PARENT_DEPTH = 8, MAX_OBJECT_KEYS = 24, MAX_ARRAY_ITEMS = 12, MAX_VALUE_DEPTH = 4
const TRUNCATED = '…[truncated]'
const CANCEL_REASON = 'dsh-superagent hard approval cancelled: the tool request ended before a decision'
const clip = (text: string, max: number): string => text.length > max ? text.slice(0, max) : text
/** Clips to at most `max` characters, ending in the visible truncation marker when anything was removed. */
const clipMarked = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, Math.max(0, max - TRUNCATED.length))}${TRUNCATED}`
/** Object keys whose values are never shown to an approver. */
const SENSITIVE_KEY = /(token|secret|password|passwd|authorization|cookie|credential|api[_-]?key|private[_-]?key)/i
/** High-confidence credential shapes are redacted even when they appear inside an otherwise ordinary argument. */
const SECRET_TEXT = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g
const BEARER_TEXT = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const redactText = (text: string): string => text.replace(SECRET_TEXT, '[redacted]').replace(BEARER_TEXT, '$1[redacted]')

/** Recursively bounds and redacts one tool argument value for a human-readable preview. */
function safePreviewValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return clipMarked(redactText(value), PREVIEW_STRING_MAX)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return clipMarked(String(value), PREVIEW_FIELD_MAX)
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return null
  if (typeof value !== 'object') return clipMarked(String(value), PREVIEW_FIELD_MAX)
  if (seen.has(value)) return '[circular]'
  if (depth >= MAX_VALUE_DEPTH) return TRUNCATED
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY_ITEMS).map(item => safePreviewValue(item, depth + 1, seen))
      if (value.length > MAX_ARRAY_ITEMS) items.push(TRUNCATED)
      return items
    }
    const entries = Object.entries(value as Record<string, unknown>)
    const result: Record<string, unknown> = {}
    for (const [key, item] of entries.slice(0, MAX_OBJECT_KEYS)) {
      result[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : safePreviewValue(item, depth + 1, seen)
    }
    if (entries.length > MAX_OBJECT_KEYS) result['…'] = TRUNCATED
    return result
  } finally { seen.delete(value) }
}

/**
 * A bounded, redacted, human-readable preview of a tool call's parsed arguments for the Bus approval summary/action:
 * canonical-ish JSON with sensitive keys and credential-shaped strings replaced by `[redacted]`, long strings/objects
 * clipped with `…[truncated]`, and the whole preview at most `PREVIEW_MAX` characters. Returns null when there is nothing
 * to preview (no arguments, or an empty object/array), in which case the approval summary falls back to the reason.
 */
export function argumentsPreview(argumentsValue: unknown): string | null {
  if (argumentsValue === null || argumentsValue === undefined) return null
  const safe = safePreviewValue(argumentsValue, 0, new WeakSet())
  if (safe === null || safe === undefined) return null
  let json: string | undefined
  try { json = JSON.stringify(safe) } catch { return null }
  if (json === undefined || json === '' || json === 'null' || json === '{}' || json === '[]') return null
  return clipMarked(json, PREVIEW_MAX)
}

/**
 * Installs the DSH hard-approval gate for localgit Workers (and their subagents) with a localsession channel.
 * Runtime owns one instance and calls `install()` after setup succeeds and `dispose()` on shutdown.
 *
 * `install()` attaches the two DSH listeners only for the localgit provider, regardless of the current approval mode,
 * so enabling `approvalMode: 'ask'` or completing the localsession configuration at runtime takes effect without a
 * restart. Every handler checks `enabled()` at call time; with `approvalMode: 'off'` (the default) they are pass-through
 * and nothing sets a policy or touches the network. Non-localgit deployments never attach any listener.
 */
export class HardApprovals {
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private installed = false
  /**
   * Arguments previews produced by `tools/pre-execute`, keyed by agent id + tool name + call id, bounded by count and TTL.
   * The tool name in the key (and the stored name checked again on consume) keeps two different tools that reuse the same
   * call id from overwriting or reading each other's preview. Re-running pre-execute for the same agent/tool/call id
   * overwrites the earlier preview (accepted: one call id for one tool identifies the latest call).
   */
  private readonly previews = new Map<string, { preview: string; toolName: string; expiresAt: number }>()
  /** Bus approvals created by this instance that are still being awaited, for best-effort cancel on abort/dispose. */
  private readonly pending = new Map<string, { ticket: Ticket; approvalId: string }>()
  constructor(private readonly host: HardApprovalsHost) {}
  /** Whether hard approvals are active right now: localgit + enabled configured localsession + approvalMode ask. */
  enabled(): boolean { return this.host.localGit && this.host.approvals.approvalMode() === 'ask' }
  /** Whether the listeners are currently attached. */
  isInstalled(): boolean { return this.installed }
  /**
   * Attaches the `tools/pre-execute` and `approval/request` listeners under the localgit provider. Idempotent. The
   * approval mode is checked at runtime by every handler, so attaching while `off`/unconfigured performs no policy or
   * network action and still lets a later Settings change enable the gate. After attaching, live qualifying agents are
   * re-applied `ask` if the gate is enabled right now (same-process Runtime restart / install refresh).
   */
  install(): void {
    if (this.installed || !this.host.localGit) return
    const events = this.host.context as unknown as EventHost
    // Cordis invokes listeners with its own `this` (a Scoped target), so wrap the methods in arrows that keep our instance.
    const onPreExecute = (exec: ToolExecution, next: () => Promise<PreToolDecision>) => this.preExecute(exec, next)
    const onApprovalRequest = (req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => this.answerRequest(req, next)
    this.disposers.push(events.on('tools/pre-execute', onPreExecute as unknown as EventListener))
    // DSH 0.3 forwards `approval/request` to the browser UI as a remote waterfall answerer; that answerer is composed
    // before plugin listeners and would hold the request open waiting for a browser that this headless Bus flow never
    // opens. Claim our own Worker tickets first (prepend), delegating every other request with next(). On a DSH without
    // such an answerer, prepend is merely a harmless ordering.
    this.disposers.push(events.on('approval/request', onApprovalRequest as unknown as EventListener, { prepend: true }))
    this.installed = true
    if (this.enabled()) this.applyLive()
  }
  /**
   * Re-evaluates the gate after a settings save (or any explicit refresh): attaches the listeners if not yet attached,
   * and when enabled re-applies `setPolicy('ask')` to every live qualifying Worker agent and subagent. When disabled it
   * does nothing (no policy change, no network).
   */
  refresh(): void {
    if (!this.host.localGit || this.stopped.signal.aborted) return
    if (!this.installed) this.install()
    else if (this.enabled()) this.applyLive()
  }
  /** Removes both listeners, best-effort cancels in-flight Bus approvals, aborts polls/requests and clears preview/timers. */
  dispose(): void {
    this.stopped.abort()
    for (const id of [...this.pending.keys()]) this.cancelPending(id)
    this.previews.clear()
    for (const dispose of this.disposers.splice(0).reverse()) {
      try { dispose() } catch { /* Listener removal is best effort during shutdown. */ }
    }
    this.installed = false
  }
  private approvalService(): DshApprovalService | undefined {
    const get = (this.host.context as unknown as { get(name: string): unknown }).get.bind(this.host.context)
    const service = get('approval')
    if (!service || typeof service !== 'object') return undefined
    const candidate = service as Partial<DshApprovalService>
    return typeof candidate.setPolicy === 'function' && typeof candidate.request === 'function' ? candidate as DshApprovalService : undefined
  }
  /** Live agents from the DSH registry: AgentRegistry.list() in production, or a Map's values() in the fake host. */
  private liveAgents(): Agent[] {
    const registry = (this.host.context as unknown as { agents?: { list?(): Agent[]; values?(): Iterable<Agent> } }).agents
    if (!registry) return []
    if (typeof registry.list === 'function') return registry.list()
    if (typeof registry.values === 'function') return [...registry.values()]
    return []
  }
  private applyLive(): void {
    for (const agent of this.liveAgents()) this.applyPolicy(agent)
  }
  private agentById(id: string): Agent | undefined {
    const registry = (this.host.context as unknown as { agents?: { get?(id: string): Agent | undefined } }).agents
    return registry?.get?.(id)
  }
  /** Sets a qualifying agent's DSH approval policy to `ask` (idempotent in the real DSH approval service). */
  private ensurePolicy(agent: Agent): void {
    const service = this.approvalService()
    if (!service) return
    try { service.setPolicy(agent, 'ask') }
    catch (error) { this.host.context.logger.warn('dsh-superagent could not set the worker approval policy: %s', error instanceof Error ? error.message : String(error)) }
  }
  /**
   * Switches one live Worker or subagent agent's DSH approval policy to `ask`, after DSH's permission preset has been
   * applied. Applies only while the gate is installed, enabled and not shutting down, and only when the agent belongs to
   * a Worker ticket with a localsession channel. No-op without the DSH approval service.
   */
  applyPolicy(agent: Agent): void {
    if (!this.installed || !this.enabled() || this.stopped.signal.aborted || (this.host.lifetime?.aborted ?? false)) return
    if (!this.ticketFor(agent)) return
    this.ensurePolicy(agent)
  }
  /**
   * The Worker ticket of `agent` when it has a localsession channel. A direct `worker-<ticket>` id resolves to its
   * ticket. Any other agent (a subagent of a Worker, or of a nested subagent) walks `session.header.parentSession`
   * through live agents up to `MAX_PARENT_DEPTH` hops with a visited set, so cycles or unrelated agents resolve to
   * undefined. Orchestrator and non-localsession tickets never qualify.
   */
  private ticketFor(agent: Agent | undefined): Ticket | undefined {
    if (!agent) return undefined
    const qualifying = (sessionId: string): Ticket | undefined => {
      const ticketId = ticketOfSession(sessionId)
      if (ticketId === undefined) return undefined
      const ticket = this.host.store.tickets.get(ticketId)
      return ticket?.channels.some(channel => channel.source === SOURCE) ? ticket : undefined
    }
    const direct = qualifying(agent.id)
    if (direct) return direct
    // A worker Session whose ticket is missing or has no localsession channel never climbs to a parent.
    if (ticketOfSession(agent.id) !== undefined) return undefined
    const seen = new Set<string>([agent.id])
    let parent: string | undefined = agent.session?.header?.parentSession
    for (let depth = 0; parent !== undefined && depth < MAX_PARENT_DEPTH && !seen.has(parent); depth++) {
      seen.add(parent)
      const found = qualifying(parent)
      if (found) return found
      if (ticketOfSession(parent) !== undefined) return undefined
      parent = this.agentById(parent)?.session?.header?.parentSession
    }
    return undefined
  }
  private shuttingDown(): boolean { return this.stopped.signal.aborted || (this.host.lifetime?.aborted ?? false) }
  private combined(signal?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.stopped.signal, ...this.host.lifetime ? [this.host.lifetime] : [], ...signal ? [signal] : []])
  }
  /** A concise ask reason: tool name only, never arguments or secrets. */
  private askReason(exec: ToolExecution): string {
    return `Worker tool "${exec.name}" requires human approval before it runs (Local Session Bus hard-approval mode).`
  }
  // --- bounded argument previews bridged from tools/pre-execute to approval/request ---
  private previewKey(agentId: string, toolName: string, callId: string): string { return `${agentId}\u0000${toolName}\u0000${callId}` }
  private prunePreviews(now = Date.now()): void {
    for (const [key, entry] of this.previews) if (entry.expiresAt <= now) this.previews.delete(key)
  }
  private rememberPreview(agentId: string, toolName: string, callId: string, preview: string | null): void {
    if (preview === null) return
    const now = Date.now()
    this.prunePreviews(now)
    if (this.previews.size >= MAX_PREVIEWS) {
      const oldest = this.previews.keys().next().value
      if (oldest !== undefined) this.previews.delete(oldest)
    }
    this.previews.set(this.previewKey(agentId, toolName, callId), { preview, toolName, expiresAt: now + PREVIEW_TTL_MS })
  }
  private consumePreview(agentId: string, toolName: string, callId: string | undefined): string | null {
    if (callId === undefined) return null
    this.prunePreviews()
    const key = this.previewKey(agentId, toolName, callId)
    const found = this.previews.get(key)
    if (!found) return null
    // The stored tool name must match the approval request's tool; a different tool leaves its own entry untouched.
    if (found.toolName !== toolName) return null
    this.previews.delete(key)
    return found.preview
  }
  /** Best-effort Bus cancel of one known approval id, swallowing 404/409/network errors; never awaited or thrown. */
  private cancelId(ticket: Ticket, approvalId: string): void {
    void this.host.approvals.cancel(ticket, approvalId, CANCEL_REASON, AbortSignal.timeout(3000)).catch(() => { /* best effort */ })
  }
  /** Best-effort Bus cancellation of a pending hard approval; never awaited by callers and never throws. */
  private cancelPending(approvalId: string): void {
    const found = this.pending.get(approvalId)
    if (!found) return
    this.pending.delete(approvalId)
    this.cancelId(found.ticket, found.approvalId)
  }
  /**
   * `tools/pre-execute` waterfall. Pass-through unless the gate is installed and enabled. For a qualifying Worker or
   * subagent agent (ticket has a localsession channel) and a non-`orchestrator_*` tool: during shutdown/cancellation it
   * returns `{kind:'cancel'}` (never allow), otherwise it remembers a bounded argument preview for the matching approval
   * request, ensures the agent's DSH policy is `ask` (also covers subagents and workers created before enabling) and
   * returns `{kind:'ask'}`. All `orchestrator_*` tools (including the cooperative approval tools) and every non-target
   * agent call `next()`.
   */
  private async preExecute(exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> {
    if (!this.installed || !this.enabled()) return next()
    const agent = exec.agent
    if (!agent) return next()
    if (!this.ticketFor(agent)) return next()
    if (exec.name.startsWith('orchestrator_')) return next()
    // Shutdown/cancellation window for a qualifying Worker: never fail open.
    if (this.shuttingDown() || exec.signal.aborted) return { kind: 'cancel' }
    this.rememberPreview(agent.id, exec.name, String(exec.callId), argumentsPreview(exec.arguments))
    this.ensurePolicy(agent)
    const reason = this.askReason(exec)
    return { kind: 'ask', reason, displayReason: { en: `Approve worker tool "${exec.name}"?`, zh: `批准 Worker 工具“${exec.name}”执行？` } }
  }
  /**
   * The Bus summary/action for one hard approval request. `arguments_preview` is the bounded, redacted preview captured
   * from the matching pre-execute (or null when none is available); the summary starts with the tool name and shows the
   * preview (clipped) when present, else the reason. The summary is at most 1000 chars and the action fits the Bus bound.
   */
  private approvalInput(req: ApprovalRequestEvent, preview: string | null): { summary: string; action: Record<string, unknown> } {
    const tool = clip(req.toolName, TOOL_MAX)
    const callId = req.callId !== undefined ? clip(String(req.callId), CALL_MAX) : null
    const reason = req.reason !== undefined ? clip(req.reason, REASON_MAX) : null
    const detail = preview !== null ? clipMarked(preview, 500) : reason ?? ''
    const extra = preview !== null && reason ? ` (${clip(reason, 160)})` : ''
    return { summary: clipMarked(`Worker tool approval: ${tool}${detail ? ` — ${detail}${extra}` : ''}`, SUMMARY_MAX),
      action: { tool, call_id: callId, reason, arguments_preview: preview } }
  }
  private log(toolName: string, approvalId: string | undefined, outcome: ApprovalOutcome): void {
    // Only the tool name, Bus approval id and outcome are logged; never tokens, arguments, summaries, previews or reasons.
    this.host.context.logger.info('dsh-superagent hard approval: tool=%s approval=%s outcome=%s', clip(toolName, TOOL_MAX), approvalId ?? 'none', outcome)
  }
  /**
   * `approval/request` waterfall answerer. Pass-through unless installed and enabled. Claims only requests from this
   * Runtime's Worker ticket with a localsession channel — directly or through a subagent's `parentSession` chain; every
   * other request delegates with `next()`.
   *
   * Every call creates a NEW Bus approval with a fresh random id (`hr_<uuid>`): a previously approved/rejected/expired
   * approval is never reused as a one-time grant, even for the same tool/callId or a missing callId. The approval carries
   * a bounded redacted argument preview when the matching pre-execute saw one. It waits by polling GET every 500ms until
   * a terminal state: approved → `allowed-once`; rejected → `rejected`; expired/cancelled → `cancelled`; abort/dispose →
   * `cancelled` with a best-effort Bus cancel of the pending approval; Bus/config/timeout errors → `unavailable` (fail
   * closed; any still-pending approval is best-effort cancelled). Ticket state is never changed.
   */
  private async answerRequest(req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    if (!this.installed || !this.enabled()) return next()
    const ticket = this.ticketFor(req.agent)
    if (!ticket) return next()
    // Qualifying Worker in the shutdown window or an already-aborted request: withdraw without creating a new approval.
    if (this.shuttingDown() || (req.signal?.aborted ?? false)) return 'cancelled'
    const signal = this.combined(req.signal)
    let candidateId: string | undefined
    let approvalId: string | undefined
    try {
      const preview = this.consumePreview(req.agent.id, req.toolName, req.callId)
      // The candidate id is chosen before the POST: if the Bus commits the approval but the response is lost or times
      // out, the catch can still best-effort cancel the orphaned approval by this id (404/409/network errors swallowed).
      candidateId = `hr_${randomUUID()}`
      const input: ApprovalRequestInput = { id: candidateId, ...this.approvalInput(req, preview) }
      const created: ApprovalRequestResult = await this.host.approvals.request(ticket, input, signal)
      approvalId = created.approval_id
      this.pending.set(approvalId, { ticket, approvalId })
      let result: ApprovalRequestResult | ApprovalCheckResult = created
      if (result.status === 'pending') result = await this.host.approvals.awaitDecision(ticket, approvalId, signal)
      const outcome: ApprovalOutcome = result.status === 'approved' ? 'allowed-once'
        : result.status === 'rejected' ? 'rejected'
        : result.status === 'expired' || result.status === 'cancelled' ? 'cancelled'
        : 'unavailable'
      this.pending.delete(approvalId)
      this.log(req.toolName, approvalId, outcome)
      return outcome
    } catch {
      // Never rethrow into DSH's answerer chain: fail closed with a closed outcome. An abort/dispose is a cancellation;
      // every other failure (network, HTTP, timeout, token/config) leaves the answerer unavailable. Any approval already
      // created is best-effort cancelled so a human does not keep seeing a pending prompt that can no longer be used.
      if (approvalId !== undefined) this.cancelPending(approvalId)
      else if (candidateId !== undefined) this.cancelId(ticket, candidateId)
      const cancelled = signal.aborted || this.shuttingDown() || (req.signal?.aborted ?? false)
      const outcome: ApprovalOutcome = cancelled ? 'cancelled' : 'unavailable'
      this.log(req.toolName, approvalId ?? candidateId, outcome)
      return outcome
    }
  }
}
