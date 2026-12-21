/**
 * Conversation panel proxy: reads the localsession Source settings and forwards message and approval calls to the
 * loopback Local Session Bus. Messages are read with the Source's agent token; commands and approvals use the human
 * operator token. Tokens never leave the host: responses and error messages contain only Bus status codes and static text.
 */
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { isAbsolutePath } from '../infra/platform.ts'
import type { Settings } from '../policy.ts'
import { BusMessageSchema, BusPageSchema, LocalSessionConfigSchema, SOURCE, loopbackBusOrigin } from '../sources/localsession.ts'
import type { BusMessage, LocalSessionConfig } from '../sources/localsession.ts'

/** Default number of messages returned when a query names no limit. */
export const CONVERSATION_DEFAULT_LIMIT = 100
/** Largest page the Bus accepts, and the limit of each proxy page. */
export const CONVERSATION_MAX_LIMIT = 200
/** Longest command text the Bus accepts. */
export const CONVERSATION_COMMAND_MAX_CHARS = 16 * 1024
/** Longest approval decision note the Bus accepts. */
export const CONVERSATION_APPROVAL_NOTE_MAX_CHARS = 1000
/** Time limit of one proxy request to the loopback Bus. */
export const CONVERSATION_REQUEST_TIMEOUT_MS = 15_000
/** Bus id pattern for conversations, messages, threads and approvals. */
export const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const MAX_APPROVAL_PAGES = 10
const SAFE_ERROR_CODE = /^[A-Za-z0-9_]{1,64}$/

/**
 * Indicates a failed Conversation proxy call: invalid input or configuration (4xx), or a failed Bus request (502/503/504).
 * The management HTTP routes serialize its status, static message and code; the panel words known codes locally.
 */
export class ConversationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'ConversationError'
  }
}

/** Public shape of a Bus approval object as returned by `GET /v1/approvals` and `POST /v1/approvals/{id}/decide`. */
export const BusApprovalSchema = z.looseObject({
  schema_version: z.number().int().optional(),
  id: z.string().min(1),
  approval_no: z.number().int().nonnegative(),
  conversation: z.string().min(1),
  thread: z.string().min(1),
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'cancelled']),
  summary: z.string(),
  action: z.unknown().optional(),
  correlation_id: z.string().nullable().optional(),
  requester: z.object({ type: z.string().min(1), id: z.string().min(1) }),
  expires_at: z.string(),
  created_at: z.string(),
  updated_at: z.string().optional(),
  decided_at: z.string().nullable().optional(),
  decided_by: z.string().nullable().optional(),
  decision_note: z.string().nullable().optional(),
  cancelled_at: z.string().nullable().optional(),
  cancelled_by: z.string().nullable().optional(),
  cancel_reason: z.string().nullable().optional(),
  version: z.number().int().nonnegative().optional(),
})
export type ConversationApproval = z.infer<typeof BusApprovalSchema>
/** One page of conversation messages in ascending `seq` order. */
export interface ConversationMessagePage { items: BusMessage[]; next_seq: number; head_seq?: number }
/** The Bus's pending approvals. */
export interface ConversationApprovalList { items: ConversationApproval[] }
/** Command text the panel asks the host to send as a human principal. */
export interface ConversationCommandInput { conversation: string; text: string }
/** Approval decision the panel asks the host to submit as a human principal. */
export interface ConversationDecisionInput { decision: 'approved' | 'rejected'; note?: string }

/** Reads and validates the localsession Source configuration from stored settings. */
function sourceConfig(settings: Pick<Settings, 'sources'>): LocalSessionConfig {
  const parsed = LocalSessionConfigSchema.safeParse(settings.sources[SOURCE]?.config ?? {})
  if (!parsed.success) throw new ConversationError(400, 'localsession_invalid', 'The localsession Source settings are invalid')
  if (!parsed.data.busUrl) throw new ConversationError(400, 'localsession_not_configured', 'The Local Session Bus URL is not configured')
  return parsed.data
}

/** Returns the normalized loopback Bus origin, refusing any other scheme or host. */
function busOrigin(config: LocalSessionConfig): string {
  const origin = loopbackBusOrigin(config.busUrl)
  if (!origin) throw new ConversationError(400, 'invalid_bus_url', 'The Local Session Bus URL must be a loopback http://127.0.0.1:<port> or http://localhost:<port> URL')
  return origin
}

/** Refuses a conversation that is not listed in the localsession Source settings. */
function requireConversation(config: LocalSessionConfig, conversation: string): void {
  if (!config.conversations.some(item => item.id === conversation)) {
    throw new ConversationError(404, 'conversation_not_configured', `Conversation is not configured: ${conversation}`)
  }
}

/** Reads the bearer token from its absolute file; errors name only the role and filesystem code, never the content. */
async function readBearer(config: LocalSessionConfig, role: 'agent' | 'operator'): Promise<string> {
  const file = role === 'operator' ? config.operatorTokenFile : config.tokenFile
  if (!file || !isAbsolutePath(file)) {
    throw role === 'operator'
      ? new ConversationError(400, 'operator_token_unset', 'Operator token file is not configured')
      : new ConversationError(400, 'agent_token_unset', 'Agent token file is not configured')
  }
  let raw: string
  try { raw = await readFile(file, 'utf8') } catch (error) {
    const rawCode = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : 'unknown'
    const code = SAFE_ERROR_CODE.test(rawCode) ? rawCode : 'unknown'
    throw new ConversationError(400, `${role}_token_unreadable`, `The Local Session Bus ${role} token file could not be read (${code})`)
  }
  const token = raw.trim()
  if (!token) throw new ConversationError(400, `${role}_token_unreadable`, `The Local Session Bus ${role} token file is empty`)
  return token
}

/** Maps a Bus error response to a safe status and static message using only the HTTP status and static error code. */
async function busFailure(response: Response, action: string): Promise<ConversationError> {
  let code = ''
  try {
    const body: unknown = await response.json()
    const parsed = z.object({ error: z.object({ code: z.string().regex(/^[a-z_]{1,64}$/) }) }).safeParse(body)
    if (parsed.success) code = parsed.data.error.code
  } catch { /* A non-JSON error body contributes only its HTTP status. */ }
  const status = response.status
  const suffix = `HTTP ${status}${code ? ` ${code}` : ''}`
  if (status === 401 || status === 403) {
    return new ConversationError(502, 'bus_auth_failed', `The Local Session Bus rejected the configured token (${suffix})`)
  }
  if (status === 404) {
    return new ConversationError(404, code || 'not_found', code === 'approval_not_found' ? 'Approval not found'
      : `Local Session Bus ${action}: not found (${suffix})`)
  }
  if (status === 409) {
    if (code === 'approval_not_pending') return new ConversationError(409, code, 'Approval is no longer pending')
    if (code === 'approval_expired') return new ConversationError(409, code, 'Approval has expired')
    if (code === 'id_conflict') return new ConversationError(409, code, 'A message with this id already exists with different content')
    return new ConversationError(409, code || 'conflict', `Local Session Bus ${action} conflicted (${suffix})`)
  }
  if (status === 413) return new ConversationError(413, code || 'too_large', 'The request is too large for the Local Session Bus')
  if (status === 422) {
    return new ConversationError(422, code || 'rejected', code === 'dlp_rejected'
      ? 'The Local Session Bus rejected the request because it appears to contain credentials'
      : `Local Session Bus ${action} rejected the request (${suffix})`)
  }
  if (status === 400) return new ConversationError(400, code || 'bad_request', `Local Session Bus ${action} rejected the request (${suffix})`)
  return new ConversationError(502, 'bus_failure', `Local Session Bus ${action} failed with ${suffix}`)
}

/**
 * Performs one authenticated Bus request with a timeout and returns its parsed JSON body. Transport failures become
 * safe gateway errors, and non-2xx Bus responses are mapped by status and static code; the bearer token stays in headers.
 */
async function busRequest(origin: string, path: string, token: string, init: { method: 'GET' | 'POST'; body?: string }, action: string): Promise<unknown> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  let response: Response
  try {
    response = await fetch(`${origin}${path}`, { method: init.method, headers, ...init.body !== undefined ? { body: init.body } : {},
      signal: AbortSignal.timeout(CONVERSATION_REQUEST_TIMEOUT_MS) })
  } catch (error) {
    const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name?: unknown }).name) : ''
    if (name === 'TimeoutError') throw new ConversationError(504, 'bus_timeout', `Local Session Bus ${action} timed out`)
    throw new ConversationError(503, 'bus_unreachable', `Local Session Bus ${action} failed: network error`)
  }
  if (!response.ok) throw await busFailure(response, action)
  try { return await response.json() } catch {
    throw new ConversationError(502, 'bus_invalid_response', `Local Session Bus ${action} returned a non-JSON response`)
  }
}

const messagesPath = (conversation: string, afterSeq: number, limit: number): string =>
  `/v1/conversations/${encodeURIComponent(conversation)}/messages?after_seq=${afterSeq}&limit=${limit}`

function parseMessages(raw: unknown, conversation: string, action: string): ConversationMessagePage {
  const parsed = BusPageSchema.safeParse(raw)
  if (!parsed.success) throw new ConversationError(502, 'bus_invalid_response', `Local Session Bus ${action} returned an unexpected response`)
  if (parsed.data.items.some(message => message.conversation !== conversation)) {
    throw new ConversationError(502, 'bus_invalid_response', `Local Session Bus ${action} returned a message from another conversation`)
  }
  return parsed.data
}

/**
 * Reads a page of one configured conversation's messages ordered by `seq`, using the agent token. With `after_seq` it
 * returns the Bus page strictly after that cursor; without it, it returns the newest `limit` messages (falling back to
 * the first page on a legacy Bus that reports no `head_seq`).
 */
export async function readConversationMessages(settings: Pick<Settings, 'sources'>,
  query: { conversation: string; after_seq?: number; limit?: number }): Promise<ConversationMessagePage> {
  const config = sourceConfig(settings)
  const origin = busOrigin(config)
  requireConversation(config, query.conversation)
  const limit = Math.min(CONVERSATION_MAX_LIMIT, query.limit ?? CONVERSATION_DEFAULT_LIMIT)
  const token = await readBearer(config, 'agent')
  const read = async (afterSeq: number): Promise<ConversationMessagePage> => {
    const raw = await busRequest(origin, messagesPath(query.conversation, afterSeq, limit), token, { method: 'GET' }, 'message read')
    return parseMessages(raw, query.conversation, 'message read')
  }
  if (query.after_seq !== undefined) return await read(query.after_seq)
  const first = await read(0)
  const head = first.head_seq
  if (first.items.length < limit || head === undefined || head <= limit) return first
  return await read(Math.max(0, head - limit))
}

/** Sends one human command to a configured conversation with the operator token and returns the stored Bus envelope. */
export async function sendConversationCommand(settings: Pick<Settings, 'sources'>, input: ConversationCommandInput): Promise<BusMessage> {
  const config = sourceConfig(settings)
  const origin = busOrigin(config)
  requireConversation(config, input.conversation)
  const token = await readBearer(config, 'operator')
  const body = JSON.stringify({ conversation: input.conversation, kind: 'command', payload: { text: input.text } })
  const raw = await busRequest(origin, '/v1/messages', token, { method: 'POST', body }, 'message write')
  const parsed = BusMessageSchema.safeParse(raw)
  if (!parsed.success) throw new ConversationError(502, 'bus_invalid_response', 'Local Session Bus message write returned an unexpected response')
  const message = parsed.data
  if (message.conversation !== input.conversation || message.kind !== 'command' || message.payload.text !== input.text) {
    throw new ConversationError(502, 'bus_invalid_response', 'Local Session Bus message write returned an unexpected message')
  }
  return message
}

/** Lists every pending approval on the Bus using the operator token, following the Bus page cursor. */
export async function listConversationApprovals(settings: Pick<Settings, 'sources'>): Promise<ConversationApprovalList> {
  const config = sourceConfig(settings)
  const origin = busOrigin(config)
  const token = await readBearer(config, 'operator')
  const items: ConversationApproval[] = []
  let after = 0
  for (let page = 0; page < MAX_APPROVAL_PAGES; page++) {
    const raw = await busRequest(origin, `/v1/approvals?status=pending&after=${after}&limit=${CONVERSATION_MAX_LIMIT}`, token,
      { method: 'GET' }, 'approval list')
    const parsed = z.object({ items: z.array(BusApprovalSchema), next: z.number().int().nonnegative().optional() }).safeParse(raw)
    if (!parsed.success) throw new ConversationError(502, 'bus_invalid_response', 'Local Session Bus approval list returned an unexpected response')
    items.push(...parsed.data.items.filter(item => item.status === 'pending'))
    if (parsed.data.items.length < CONVERSATION_MAX_LIMIT) break
    const next = parsed.data.next ?? parsed.data.items.at(-1)?.approval_no ?? after
    if (next <= after) break
    after = next
  }
  return { items }
}

/**
 * Submits one human approval decision with the operator token, and returns the updated Bus approval. The optional note
 * is omitted when absent or empty, matching the Bus's `{decision, note?}` request body.
 */
export async function decideConversationApproval(settings: Pick<Settings, 'sources'>, id: string,
  input: ConversationDecisionInput): Promise<ConversationApproval> {
  if (!CONVERSATION_ID.test(id)) throw new ConversationError(400, 'invalid_approval_id', 'Invalid approval id')
  const config = sourceConfig(settings)
  const origin = busOrigin(config)
  const token = await readBearer(config, 'operator')
  const body = JSON.stringify({ decision: input.decision, ...input.note !== undefined && input.note !== '' ? { note: input.note } : {} })
  const raw = await busRequest(origin, `/v1/approvals/${encodeURIComponent(id)}/decide`, token, { method: 'POST', body }, 'approval decide')
  const parsed = BusApprovalSchema.safeParse(raw)
  if (!parsed.success) throw new ConversationError(502, 'bus_invalid_response', 'Local Session Bus approval decide returned an unexpected response')
  return parsed.data
}
