/**
 * Cooperative human approvals for localgit workers through the Local Session Bus S3 approval queue.
 * This is an explicit human-confirmation channel, not a hard approval boundary: the host never blocks tool calls that
 * did not ask for approval, and only a host-configured localgit + localsession deployment registers these tools.
 */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'
import { isAbsolutePath } from '../infra/platform.ts'
import { SOURCE, loopbackBusOrigin, type LocalSessionConfig } from '../sources/localsession.ts'
import type { Store } from './store.ts'

/** Maximum UTF-8 bytes of an approval action's canonical JSON (the Bus accepts up to 16384). */
export const MAX_APPROVAL_ACTION_BYTES = 8192
/** Short poll interval while waiting for a pending approval. */
export const APPROVAL_POLL_INTERVAL_MS = 500
/** Maximum wait_seconds an approval check may poll. */
export const MAX_APPROVAL_WAIT_SECONDS = 30
/** Time limit of one approval HTTP request. */
const APPROVAL_REQUEST_TIMEOUT_MS = 10_000
const TOKEN_FAILURE_CODE = /^[A-Za-z0-9_]+$/

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'
/**
 * Arguments of an approval request. `id` is optional: cooperative tools omit it and get the content-derived stable id;
 * hard approvals pass a fresh random id per `approval/request` event so a terminal approval is never reused as a grant.
 */
export interface ApprovalRequestInput { summary: string; action?: Record<string, unknown>; ttl_seconds?: number; id?: string }
export interface ApprovalRequestResult {
  approval_id: string
  status: ApprovalStatus
  expires_at: string
  decided_by?: string
  decision_note?: string
  reason?: string
}
export interface ApprovalCheckResult {
  approval_id: string
  status: ApprovalStatus
  expires_at: string
  decided_by?: string
  decision_note?: string
  reason?: string
}
/** The worker-facing approval client injected by Runtime into the Executor tools; absent when approvals are unavailable. */
export interface ApprovalClient {
  request(ticket: Ticket, input: ApprovalRequestInput, signal: AbortSignal): Promise<ApprovalRequestResult>
  check(ticket: Ticket, approvalId: string, waitSeconds: number, signal: AbortSignal): Promise<ApprovalCheckResult>
}
/** Host dependencies of `Approvals`. */
export interface ApprovalsHost {
  readonly store: Pick<Store, 'settings'>
  /** Only the localgit repository provider may use the Bus approval queue; GitHub and Feishu providers get none. */
  readonly localGit: boolean
  /** Aborted when the Runtime stops; in-flight requests and polls stop with it. */
  readonly lifetime?: AbortSignal
}

/** Sorts object keys recursively so the canonical byte count matches the Bus's canonical JSON. */
function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, sortedJson((value as Record<string, unknown>)[key])]))
  }
  return value
}
/** Canonical JSON of `value`: object keys sorted recursively, matching the Bus's canonical action representation. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortedJson(value)) ?? 'null'
}
/** UTF-8 bytes of `value`'s canonical JSON (keys sorted recursively); the bound uses the same measure as the Bus. */
export function canonicalJsonBytes(value: unknown): number {
  return Buffer.byteLength(canonicalJson(value), 'utf8')
}
/**
 * Stable client approval id for one logical request: a hash of the ticket, the summary and the action's canonical JSON
 * (key order does not matter). Retrying the same request after a timeout or crash sends the same id, so the Bus returns
 * the existing approval instead of creating another pending one; a different summary or action derives a different id.
 * The result matches the Bus ID pattern (`ar_` + 64 lowercase hex characters).
 */
export function derivedApprovalId(ticketId: string, summary: string, action?: Record<string, unknown>): string {
  const material = `${ticketId}\n${summary}\n${action === undefined ? 'null' : canonicalJson(action)}`
  return `ar_${createHash('sha256').update(material, 'utf8').digest('hex')}`
}

const ApprovalObjectSchema = z.looseObject({
  id: z.string().min(1),
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'cancelled']),
  expires_at: z.string(),
  correlation_id: z.string().nullable().optional(),
  decided_by: z.string().nullable().optional(),
  decision_note: z.string().nullable().optional(),
  cancel_reason: z.string().nullable().optional(),
})
type BusApproval = z.infer<typeof ApprovalObjectSchema>

/** Reads the agent token without ever putting the token or token file contents into an error. */
async function readToken(tokenFile: string): Promise<string> {
  let raw: string
  try { raw = await readFile(tokenFile, 'utf8') } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : 'unknown'
    throw new Error(`The Local Session Bus token file could not be read (${TOKEN_FAILURE_CODE.test(code) ? code : 'unknown'})`)
  }
  const token = raw.trim()
  if (!token) throw new Error('The Local Session Bus token file is empty')
  return token
}

/** Builds an error from a Bus error response using only its HTTP status and static error code, never its message or token. */
async function busFailure(response: Response, action: string): Promise<Error> {
  let code = ''
  try {
    const body = await response.json() as { error?: { code?: unknown } }
    if (typeof body?.error?.code === 'string' && /^[a-z_]{1,64}$/.test(body.error.code)) code = body.error.code
  } catch { /* A non-JSON body contributes only its HTTP status. */ }
  return new Error(`Local Session Bus ${action} failed with HTTP ${response.status}${code ? ` (${code})` : ''}`)
}

/** One Bus approval HTTP request: Bearer token, JSON only, a per-request timeout, and errors that never echo the token. */
async function busJson(origin: string, path: string, token: string, init: { method: 'GET' | 'POST'; body?: string },
  signal: AbortSignal, action: string): Promise<unknown> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  let response: Response
  try {
    response = await fetch(`${origin}${path}`, { method: init.method, headers, ...init.body === undefined ? {} : { body: init.body },
      signal: AbortSignal.any([signal, AbortSignal.timeout(APPROVAL_REQUEST_TIMEOUT_MS)]) })
  } catch (error) {
    if (signal.aborted) throw new Error(`Local Session Bus ${action} aborted`)
    const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name?: unknown }).name) : ''
    throw new Error(`Local Session Bus ${action} failed: ${name === 'TimeoutError' ? 'timed out' : 'network error'}`)
  }
  if (!response.ok) throw await busFailure(response, action)
  try { return await response.json() } catch { throw new Error(`Local Session Bus ${action} returned a non-JSON response`) }
}

function parseApproval(raw: unknown, action: string): BusApproval {
  const parsed = ApprovalObjectSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`Local Session Bus ${action} returned an unexpected approval object`)
  return parsed.data
}
/** The worker-facing result of an approval object: decided fields when present, a reason for expired/cancelled. */
function approvalResult(approval: BusApproval): ApprovalCheckResult {
  const reason = approval.status === 'expired' ? 'expired'
    : approval.status === 'cancelled' ? approval.cancel_reason ?? 'cancelled' : undefined
  return { approval_id: approval.id, status: approval.status, expires_at: approval.expires_at,
    ...approval.decided_by ? { decided_by: approval.decided_by } : {},
    ...approval.decision_note !== null && approval.decision_note !== undefined ? { decision_note: approval.decision_note } : {},
    ...reason !== undefined ? { reason } : {} }
}

/** Resolves after `ms`, or rejects with a safe error when the effective signal aborts first. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('Local Session Bus approval check aborted')); return }
    const onAbort = () => { clearTimeout(timer); reject(new Error('Local Session Bus approval check aborted')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * The Local Session Bus approval client. It is enabled only under the localgit provider when the `localsession` Source
 * is enabled with a usable loopback `busUrl` and absolute `tokenFile`; otherwise `available()` is false and no tool or
 * network call exists. Requests address the ticket's own localsession channel (`conversation`/`thread`) with
 * `correlation_id = ticket.id`, and checks only accept approvals correlated with that same ticket.
 */
export class Approvals implements ApprovalClient {
  private readonly stopped = new AbortController()
  constructor(private readonly host: ApprovalsHost) {}
  /** Whether the localgit deployment currently has an enabled, usable `localsession` Source configuration. */
  available(): boolean { return this.configuration() !== undefined }
  /** Stops in-flight polls and requests when the Runtime shuts down. */
  dispose(): void { this.stopped.abort() }
  private effective(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([signal, this.stopped.signal, ...this.host.lifetime ? [this.host.lifetime] : []])
  }
  private configuration(): { origin: string; tokenFile: string; approvalMode: 'off' | 'ask' } | undefined {
    if (!this.host.localGit) return undefined
    const entry = (this.host.store.settings().sources as Record<string, { enabled?: boolean; config?: Partial<LocalSessionConfig> } | undefined>)[SOURCE]
    if (!entry?.enabled) return undefined
    const busUrl = typeof entry.config?.busUrl === 'string' ? entry.config.busUrl : ''
    const tokenFile = typeof entry.config?.tokenFile === 'string' ? entry.config.tokenFile : ''
    if (!busUrl || !tokenFile) return undefined
    const origin = loopbackBusOrigin(busUrl)
    if (!origin || !isAbsolutePath(tokenFile)) return undefined
    return { origin, tokenFile, approvalMode: entry.config?.approvalMode === 'ask' ? 'ask' : 'off' }
  }
  /** The configured approval mode when this localgit + localsession deployment is usable; `off` otherwise. */
  approvalMode(): 'off' | 'ask' { return this.configuration()?.approvalMode ?? 'off' }
  private requireConfiguration(): { origin: string; tokenFile: string; approvalMode: 'off' | 'ask' } {
    const config = this.configuration()
    if (!config) throw new Error('Local Session Bus approvals are not configured: localgit + an enabled localsession Source with busUrl and tokenFile are required')
    return config
  }
  /** The ticket's Local Session Bus channel address, as its origin trigger recorded it. */
  private target(ticket: Ticket): { conversation: string; thread: string } {
    const channel = ticket.channels.find(item => item.source === SOURCE)
    const conversation = channel?.address?.conversation
    const thread = channel?.address?.thread
    if (!channel || !conversation || !thread) throw new Error('This ticket has no Local Session Bus channel, so it cannot request or check an approval')
    return { conversation, thread }
  }
  /**
   * Creates (or idempotently re-fetches) an approval on the Bus for the ticket's conversation/thread. The request carries
   * a client id: `input.id` overrides it when provided (hard approvals pass a fresh `hr_<uuid>` per approval request so a
   * terminal approval is never reused as a grant); without it the cooperative path derives a stable id from the ticket,
   * summary and canonical action, so repeating the same logical request after a timeout or lost response returns that
   * same approval (in its current state) instead of creating a duplicate pending one, while changing the summary or
   * action yields a different id. Nothing is cached or persisted locally.
   */
  async request(ticket: Ticket, input: ApprovalRequestInput, signal: AbortSignal): Promise<ApprovalRequestResult> {
    const target = this.target(ticket)
    const config = this.requireConfiguration()
    const token = await readToken(config.tokenFile)
    const id = input.id ?? derivedApprovalId(ticket.id, input.summary, input.action)
    const body = JSON.stringify({ id, conversation: target.conversation, thread: target.thread, summary: input.summary,
      ...input.action !== undefined ? { action: input.action } : {},
      ...input.ttl_seconds !== undefined ? { ttl_seconds: input.ttl_seconds } : {},
      correlation_id: ticket.id })
    const raw = await busJson(config.origin, '/v1/approvals', token, { method: 'POST', body }, this.effective(signal), 'approval request')
    const approval = parseApproval(raw, 'approval request')
    // On an idempotent replay the Bus returns the existing approval in its current state (pending or already decided/expired).
    return approvalResult(approval)
  }
  /**
   * Reads the current state of `approvalId` (only an approval correlated with this ticket); while it is pending and
   * `waitSeconds` is positive, polls every `APPROVAL_POLL_INTERVAL_MS` until it reaches a terminal state or the wait
   * elapses, honouring the caller signal and Runtime lifetime. Returns the status without treating a rejection/expiry
   * as a transport error.
   */
  async check(ticket: Ticket, approvalId: string, waitSeconds: number, signal: AbortSignal): Promise<ApprovalCheckResult> {
    // The ticket's channel is required so only tickets on the Local Session Bus can use the approval queue.
    this.target(ticket)
    const config = this.requireConfiguration()
    const effective = this.effective(signal)
    const token = await readToken(config.tokenFile)
    const get = () => this.read(ticket, config, token, approvalId, effective)
    let approval = await get()
    const seconds = Number.isFinite(waitSeconds) ? Math.min(MAX_APPROVAL_WAIT_SECONDS, Math.max(0, Math.trunc(waitSeconds))) : 0
    const deadline = Date.now() + seconds * 1000
    while (approval.status === 'pending' && seconds > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await wait(Math.min(APPROVAL_POLL_INTERVAL_MS, remaining), effective)
      approval = await get()
    }
    return approvalResult(approval)
  }
  /**
   * Reads one approval correlated with `ticket` from the Bus; safe errors on transport, HTTP status or a foreign approval.
   * Shared by `check` and `awaitDecision`.
   */
  private async read(ticket: Ticket, config: { origin: string; tokenFile: string }, token: string, approvalId: string, signal: AbortSignal): Promise<BusApproval> {
    const raw = await busJson(config.origin, `/v1/approvals/${encodeURIComponent(approvalId)}`, token, { method: 'GET' }, signal, 'approval check')
    const approval = parseApproval(raw, 'approval check')
    if (approval.correlation_id !== ticket.id) throw new Error(`Approval ${approvalId} does not belong to this ticket`)
    return approval
  }
  /**
   * Waits for an approval correlated with `ticket` to reach a terminal state, polling GET every
   * `APPROVAL_POLL_INTERVAL_MS` until then. Unlike `check` there is no fixed 30-second cap: the DSH hard-approval seam
   * holds a tool call until a human decides or the request signal aborts. Rejects with a safe error on abort, Bus error,
   * HTTP error, timeout or a foreign approval; callers fail closed. Timers are cleared on settlement/abort.
   */
  async awaitDecision(ticket: Ticket, approvalId: string, signal: AbortSignal): Promise<ApprovalCheckResult> {
    this.target(ticket)
    const config = this.requireConfiguration()
    const effective = this.effective(signal)
    const token = await readToken(config.tokenFile)
    let approval = await this.read(ticket, config, token, approvalId, effective)
    while (approval.status === 'pending') {
      await wait(APPROVAL_POLL_INTERVAL_MS, effective)
      approval = await this.read(ticket, config, token, approvalId, effective)
    }
    return approvalResult(approval)
  }
  /**
   * Best-effort cancellation of a pending approval by the requesting agent. The Bus allows the requester agent to cancel
   * its own pending approval; a terminal/cancelled-by-someone-else approval answers 409 and is ignored by callers.
   * Unlike the other methods this does not merge the Runtime lifetime/stop signal: it is meant to be called during abort
   * or shutdown with a fresh short timeout signal so the cancellation can still reach the Bus.
   */
  async cancel(ticket: Ticket, approvalId: string, reason?: string, signal?: AbortSignal): Promise<ApprovalCheckResult> {
    this.target(ticket)
    const config = this.requireConfiguration()
    const token = await readToken(config.tokenFile)
    const body = JSON.stringify(reason !== undefined ? { reason } : {})
    const raw = await busJson(config.origin, `/v1/approvals/${encodeURIComponent(approvalId)}/cancel`, token,
      { method: 'POST', body }, signal ?? AbortSignal.timeout(3000), 'approval cancel')
    return approvalResult(parseApproval(raw, 'approval cancel'))
  }
}
