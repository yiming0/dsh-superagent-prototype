/** Local Session Bus Source: maps human Bus commands into Triggers, sends replies back by message id, and follows Bus wakes with REST catch-up. */
import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { isoTime, key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { isAbsolutePath } from '../infra/platform.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks, ContextMessage, SourceKind, ThreadContext } from './kind.ts'
import { pause } from './poll.ts'

/** The Source kind's stable ID, used by the Bus, the Trigger/Channel contract and the KV cursor. */
export const SOURCE = 'localsession'
/** Messages read per REST page; the Bus clamps limits above 200. */
export const PAGE_LIMIT = 100
/** Largest number of messages one thread-context read returns; bounded like the other Sources' readers. */
export const CONTEXT_PAGE_LIMIT = 50
/** Overall deadline of one thread-context read, so a multi-page parent lookup cannot run for one request timeout per page. */
export const CONTEXT_READ_TIMEOUT_MS = 30_000
/** Conversation or thread pages one context read may scan when it has to filter locally or locate the parent. */
const CONTEXT_SCAN_PAGES = 10
/** Page and write requests give up after this long so a stalled Bus is retried through the normal failure path. */
const REQUEST_TIMEOUT_MS = 15_000
/** WS wakes within this window coalesce into one catch-up; the REST read is always the source of truth. */
const WAKE_DEBOUNCE_MS = 20
/** A disabled or not yet configured Source is re-read this often so saving settings starts it without a restart. */
const IDLE_WAIT_MS = 500
/** Smallest poll delay, so a tiny test pollSeconds cannot spin the loop. */
const MIN_WAIT_MS = 10
const WS_BACKOFF_MIN_MS = 500
const WS_BACKOFF_MAX_MS = 30_000
const BUS_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const BUS_PRINCIPAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/
/**
 * Returns the normalized `http://host:port` origin when `value` is a loopback Bus URL (`127.0.0.1` or `localhost`),
 * or undefined for any other scheme, host, credentials, path, query, fragment or missing/out-of-range port.
 */
export function loopbackBusOrigin(value: string): string | undefined {
  const match = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(value)
  if (!match) return undefined
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return `http://${match[1]}:${port}`
}
export const LocalSessionConfigSchema = z.object({
  // Empty means "not configured yet": the default instance must stay valid while the plugin is installed but idle.
  busUrl: z.string().default('')
    .refine(value => value === '' || loopbackBusOrigin(value) !== undefined, 'Must be http://127.0.0.1:<port> or http://localhost:<port>'),
  tokenFile: z.string().default('').refine(value => value === '' || isAbsolutePath(value), 'Must be an absolute path'),
  // Human principal token used only by the Conversation panel tab to send commands and decide approvals; reading uses tokenFile.
  operatorTokenFile: z.string().default('').refine(value => value === '' || isAbsolutePath(value), 'Must be an absolute path'),
  conversations: z.array(z.object({ id: z.string().regex(BUS_ID), listen: z.enum(['mentions', 'all']) }).strict())
    .refine(conversations => new Set(conversations.map(conversation => conversation.id)).size === conversations.length, 'Duplicate conversation IDs')
    .default([]),
  initialCursor: z.enum(['latest', 'all']).default('latest'),
  pollSeconds: z.number().min(0.05).max(3600).default(30),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  /**
   * Host-enforced approval mode for Workers whose ticket came from the Local Session Bus: `off` (default) keeps only the
   * cooperative approval tools; `ask` makes every non-`orchestrator_*` Worker tool call require a human decision on the
   * Bus approval queue before DSH dispatches it (fail closed; requires the DSH approval seam).
   */
  approvalMode: z.enum(['off', 'ask']).default('off'),
}).strict()
export type LocalSessionConfig = z.infer<typeof LocalSessionConfigSchema>
/** A message envelope as the Bus returns it from POST and GET. */
export const BusMessageSchema = z.object({
  id: z.string().min(1),
  conversation: z.string().min(1),
  thread: z.string().min(1),
  seq: z.number().int().nonnegative(),
  from: z.object({ type: z.enum(['human', 'agent']), id: z.string().min(1) }),
  kind: z.enum(['command', 'status', 'result']),
  payload: z.object({ text: z.string() }),
  correlation_id: z.string().nullable().optional(),
  created_at: z.string(),
})
export type BusMessage = z.infer<typeof BusMessageSchema>
/**
 * One page of `GET /v1/conversations/{id}/messages`: `next_seq` is the next `after_seq`, not a high-water mark.
 * Bus v2 adds `head_seq`, the conversation's current highest seq (0 when empty), which the first-run baseline uses.
 */
export const BusPageSchema = z.object({ items: z.array(BusMessageSchema), next_seq: z.number().int().nonnegative(),
  head_seq: z.number().int().nonnegative().optional() })
export type BusPage = z.infer<typeof BusPageSchema>
/** The Bus message id a channel reply is written under (the Outbox message id makes retries idempotent). */
const REPLY_KINDS = { acknowledgement: 'status', reply: 'result', notice: 'status' } as const
/**
 * Maps one Bus command envelope into a Trigger. Only human commands are handed here by the watcher; `human` still
 * follows the envelope so an agent message can never become a human Trigger even if mapped directly.
 */
export function localsessionTrigger(message: BusMessage): Trigger {
  const thread = `${message.conversation}/${message.thread}`
  return {
    id: key(SOURCE, message.conversation, message.id),
    source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: message.from.id },
    human: message.from.type === 'human',
    addressed: 'direct',
    at: isoTime(message.created_at),
    text: message.payload.text,
    channel: { source: SOURCE, thread, address: { conversation: message.conversation, thread: message.thread, message_id: message.id } },
    meta: { schema: 1, conversation: message.conversation, thread: message.thread, messageId: message.id, kind: message.kind,
      correlationId: message.correlation_id ?? null, seq: message.seq, fromType: message.from.type },
  }
}
export const localsessionLink = (_address: Record<string, string>, _links: ChannelLinks): ChannelLink =>
  ({ url: '', label: { zh: '本地会话', en: 'Local Session' } })
/**
 * Reads the agent token from its file. The token is never logged, put in a URL, or included in an error; a missing
 * or empty file is an ordinary failure that the watch loop counts toward its health threshold.
 */
async function readToken(tokenFile: string): Promise<string> {
  if (!tokenFile || !isAbsolutePath(tokenFile)) throw new Error('The Local Session Bus tokenFile is not an absolute path')
  let raw: string
  try { raw = await readFile(tokenFile, 'utf8') } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : 'unknown'
    throw new Error(`The Local Session Bus token file could not be read (${code})`)
  }
  const token = raw.trim()
  if (!token) throw new Error('The Local Session Bus token file is empty')
  return token
}
/** Describes a transport failure by kind only, so no request data or header can leak into health details. */
function transportFailure(error: unknown): string {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name?: unknown }).name) : ''
  if (name === 'TimeoutError') return 'timed out'
  if (name === 'AbortError') return 'aborted'
  return 'network error'
}
async function busRequest(url: string, token: string, init: { method: 'GET' | 'POST'; body?: string }, signal: AbortSignal, action: string): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  try {
    return await fetch(url, { method: init.method, headers, ...init.body === undefined ? {} : { body: init.body },
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) })
  } catch (error) {
    if (signal.aborted) {
      // Caller cancellation or a request deadline: surface a safe error and never the raw fetch failure.
      const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name?: unknown }).name) : ''
      throw new Error(`Local Session Bus ${action} ${name === 'TimeoutError' ? 'timed out' : 'aborted'}`)
    }
    throw new Error(`Local Session Bus ${action} failed: ${transportFailure(error)}`)
  }
}
/**
 * Throws a safe error when a read's combined caller/deadline signal has aborted, so pagination stops before the next request.
 */
function assertActive(signal: AbortSignal): void {
  if (!signal.aborted) return
  const reason: unknown = signal.reason
  const name = typeof reason === 'object' && reason !== null && 'name' in reason ? String((reason as { name?: unknown }).name) : ''
  throw new Error(`Local Session Bus context read ${name === 'TimeoutError' ? 'timed out' : 'aborted'}`)
}
/**
 * The AbortSignal a Commands instance carries. `Commands.withSignal` combines the caller's deadline/cancellation into
 * the new instance's private `signal`, which every CLI call already uses; Bus REST reads bypass the CLI, so the same
 * signal is read structurally here to abort fetches and stop pagination with the caller's deadline (assessment passes
 * `commands.withSignal(AbortSignal.any([...timeout]))`). Undefined for a stand-in object that carries no signal.
 */
function commandSignal(commands: unknown): AbortSignal | undefined {
  const signal = typeof commands === 'object' && commands !== null ? (commands as { signal?: unknown }).signal : undefined
  return signal instanceof AbortSignal ? signal : undefined
}
/** Builds an error from a Bus error response using only its HTTP status and static error code, never its message or body. */
async function busFailure(response: Response, action: string): Promise<Error> {
  let code = ''
  try {
    const body = await response.json() as { error?: { code?: unknown } }
    if (typeof body?.error?.code === 'string' && /^[a-z_]{1,64}$/.test(body.error.code)) code = body.error.code
  } catch { /* A non-JSON error body contributes only its status. */ }
  return new Error(`Local Session Bus ${action} failed with HTTP ${response.status}${code ? ` (${code})` : ''}`)
}
/** Builds the paginated messages URL; `thread` is the optional Bus v2 server-side thread filter. */
const messagesUrl = (origin: string, conversation: string, afterSeq: number, limit: number, thread?: string): string =>
  `${origin}/v1/conversations/${encodeURIComponent(conversation)}/messages?after_seq=${afterSeq}&limit=${limit}${thread ? `&thread=${encodeURIComponent(thread)}` : ''}`
/** Reads and validates one messages page, throwing a safe error (status and static Bus code only) on failure. */
async function fetchBusPage(url: string, token: string, signal: AbortSignal, action: string): Promise<BusPage> {
  const response = await busRequest(url, token, { method: 'GET' }, signal, action)
  if (!response.ok) throw await busFailure(response, action)
  let raw: unknown
  try { raw = await response.json() } catch { throw new Error(`Local Session Bus ${action} returned a non-JSON response`) }
  const parsed = BusPageSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`Local Session Bus ${action} returned an unexpected response`)
  return parsed.data
}
/** Encodes the opaque `next` cursor of a thread-context page; the value is the seq after which the next page starts. */
const encodeThreadCursor = (after: number): string => `seq:${after}`
function decodeThreadCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  const match = /^seq:(0|[1-9]\d*)$/.exec(cursor)
  const value = match ? Number(match[1]) : NaN
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Unknown Local Session Bus thread cursor')
  return value
}
/** A bounded slice of one Bus thread; `more` is true only when another `after_seq` page may hold further messages. */
interface ThreadSlice { messages: BusMessage[]; next?: string; more: boolean; source: 'thread' | 'conversation' }
/**
 * Legacy Bus (v1) filter: the conversation page was read without a `thread` query, so its messages are filtered to the
 * thread here. Consecutive conversation pages are scanned, up to `CONTEXT_SCAN_PAGES`, until `max` thread messages are
 * collected, the conversation ends, or a Bus v2 `head_seq` shows the scanned seq reached the conversation head.
 */
async function readConversationSlice(origin: string, token: string, conversation: string, thread: string, afterSeq: number,
  max: number, signal: AbortSignal): Promise<ThreadSlice> {
  const collected: BusMessage[] = []
  let cursor = afterSeq
  let lastScanned = afterSeq
  let head: number | undefined
  let exhausted = false
  let pages = 0
  while (collected.length < max && pages < CONTEXT_SCAN_PAGES) {
    assertActive(signal)
    pages += 1
    const page = await fetchBusPage(messagesUrl(origin, conversation, cursor, PAGE_LIMIT), token, signal, 'context read')
    assertActive(signal)
    head = page.head_seq ?? head
    if (page.items.length === 0) { exhausted = true; break }
    for (const message of page.items) {
      if (message.conversation !== conversation) throw new Error('Local Session Bus returned a message from another conversation')
      lastScanned = message.seq
      if (message.thread === thread) {
        collected.push(message)
        if (collected.length >= max) break
      }
    }
    if (collected.length >= max) break
    if (page.items.length < PAGE_LIMIT) { exhausted = true; break }
    if (head !== undefined && lastScanned >= head) { exhausted = true; break }
    cursor = lastScanned
  }
  const more = !exhausted && (head === undefined || lastScanned < head)
  return { messages: collected, more, ...more ? { next: encodeThreadCursor(lastScanned) } : {}, source: 'conversation' }
}
/**
 * Reads up to `max` messages of one thread after `afterSeq`, always only messages whose `thread` is the trigger's
 * thread. Bus v2 filters with `thread=`; Bus v1 rejects that query with 400 (unknown query parameter), in which case the
 * same cursor is read without the filter and filtered locally with bounded conversation-page scanning.
 */
async function readThreadSlice(origin: string, token: string, conversation: string, thread: string, afterSeq: number,
  max: number, signal: AbortSignal): Promise<ThreadSlice> {
  assertActive(signal)
  const response = await busRequest(messagesUrl(origin, conversation, afterSeq, max, thread), token, { method: 'GET' }, signal, 'context read')
  assertActive(signal)
  if (response.status === 400) {
    // A v1 Bus answers 400 invalid_query for the thread parameter; discard that body and filter the conversation page locally.
    try { await response.text() } catch { /* The rejected body is irrelevant. */ }
    assertActive(signal)
    return readConversationSlice(origin, token, conversation, thread, afterSeq, max, signal)
  }
  if (!response.ok) throw await busFailure(response, 'context read')
  let raw: unknown
  try { raw = await response.json() } catch { throw new Error('Local Session Bus context read returned a non-JSON response') }
  const parsed = BusPageSchema.safeParse(raw)
  if (!parsed.success) throw new Error('Local Session Bus context read returned an unexpected response')
  const page = parsed.data
  const messages = page.items.filter(message => message.conversation === conversation && message.thread === thread)
  const last = messages.at(-1)
  const more = messages.length >= max && last !== undefined && (page.head_seq === undefined || last.seq < page.head_seq)
  return { messages, more, ...more && last ? { next: encodeThreadCursor(last.seq) } : {}, source: 'thread' }
}
/** The Trigger's Bus conversation, thread and message IDs, preferring the channel address and falling back to meta. */
function contextRef(trigger: Trigger): { conversation: string; thread: string; messageId: string } {
  const conversation = trigger.channel?.address.conversation ?? (typeof trigger.meta.conversation === 'string' ? trigger.meta.conversation : '')
  const thread = trigger.channel?.address.thread ?? (typeof trigger.meta.thread === 'string' ? trigger.meta.thread : '')
  const messageId = trigger.channel?.address.message_id ?? (typeof trigger.meta.messageId === 'string' ? trigger.meta.messageId : '')
  if (!conversation || !thread || !messageId) throw new Error('A Local Session Bus trigger is required')
  return { conversation, thread, messageId }
}
/** Maps a Bus envelope to the normalized context view; agent messages are marked `bot` and can never be human. */
const contextMessage = (message: BusMessage): ContextMessage => ({
  id: message.id, from: message.from.id, at: isoTime(message.created_at), text: message.payload.text,
  ...message.from.type === 'agent' ? { bot: true as const } : {},
})
/**
 * Reads bounded context around a Local Session Bus trigger over REST:
 * - `thread`: pages of the trigger's own Bus thread in seq order (`next` continues from the last returned seq);
 * - `root`: the first message of that thread;
 * - `parent`: the message immediately before the trigger in the thread, by message id or its recorded seq
 *   (`no_parent` when the trigger is the thread's first message, `not_found`/`truncated` when it cannot be located).
 * Only messages of the trigger's thread are returned, and a message the Bus no longer has is never invented.
 */
export const localsessionThreadContext: ThreadContext<LocalSessionConfig> = {
  messageId: trigger => trigger.channel?.address.message_id ?? (typeof trigger.meta.messageId === 'string' ? trigger.meta.messageId : ''),
  async read(commands, trigger, part, cursor, config) {
    const { conversation, thread, messageId } = contextRef(trigger)
    const origin = loopbackBusOrigin(config.busUrl)
    if (!origin) throw new Error('The Local Session Bus URL is not a loopback http URL')
    // Honor the caller's deadline/cancellation (assessment wraps commands.withSignal(AbortSignal.any([...timeout]))),
    // and bound the whole read too, so a multi-page parent lookup never waits one request timeout per page.
    const caller = commandSignal(commands)
    const signal = caller ? AbortSignal.any([caller, AbortSignal.timeout(CONTEXT_READ_TIMEOUT_MS)]) : AbortSignal.timeout(CONTEXT_READ_TIMEOUT_MS)
    assertActive(signal)
    const token = await readToken(config.tokenFile)
    assertActive(signal)
    const body = (status: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
      ({ status, conversation, thread, message_id: messageId, part, ...extra })
    if (part === 'thread') {
      const after = decodeThreadCursor(cursor)
      const slice = await readThreadSlice(origin, token, conversation, thread, after, CONTEXT_PAGE_LIMIT, signal)
      const messages = slice.messages.map(contextMessage)
      const status = messages.length ? 'available' : 'empty'
      return { messages, ...slice.next ? { next: slice.next } : {}, status,
        body: body(status, { filter: slice.source, returned: messages.length, ...slice.next ? { next_seq: decodeThreadCursor(slice.next) } : {} }) }
    }
    if (part === 'root') {
      const slice = await readThreadSlice(origin, token, conversation, thread, 0, 1, signal)
      const root = slice.messages[0]
      if (!root) {
        // A legacy Bus scan that used up its page budget may still hide the root further on: that is truncation, not absence.
        const status = slice.more ? 'truncated' : 'not_found'
        return { messages: [], body: body(status, { filter: slice.source }), status }
      }
      return { messages: [contextMessage(root)], body: body('available', { filter: slice.source, root_id: root.id }), status: 'available' }
    }
    // `parent`: walk the thread from its first message until the trigger (by id) or its recorded seq is reached.
    const triggerSeq = typeof trigger.meta.seq === 'number' && Number.isSafeInteger(trigger.meta.seq) && trigger.meta.seq >= 0 ? trigger.meta.seq : undefined
    let after = 0
    let previous: BusMessage | undefined
    let located = false
    let truncated = false
    let filter: ThreadSlice['source'] = 'thread'
    for (let page = 0; page < CONTEXT_SCAN_PAGES; page++) {
      assertActive(signal)
      const slice = await readThreadSlice(origin, token, conversation, thread, after, CONTEXT_PAGE_LIMIT, signal)
      filter = slice.source
      for (const message of slice.messages) {
        if (message.id === messageId) { located = true; break }
        if (triggerSeq !== undefined && message.seq >= triggerSeq) { located = true; break }
        previous = message
      }
      if (located) break
      if (!slice.more) break
      const last = slice.messages.at(-1)
      if (!last) { truncated = true; break }
      // Continue after the slice's own cursor (the last scanned conversation seq on a legacy Bus), not just the last thread seq.
      after = decodeThreadCursor(slice.next ?? encodeThreadCursor(last.seq))
      if (page === CONTEXT_SCAN_PAGES - 1) truncated = true
    }
    if (!located) {
      if (truncated) return { messages: [], body: body('truncated', { filter }), status: 'truncated' }
      // No message of this thread was seen before the trigger: an empty or unknown (ghost) thread has no parent at all.
      if (!previous) return { messages: [], body: body('not_found', { filter }), status: 'not_found' }
      // A trigger with no recorded seq that was never found is not a safe basis for guessing its predecessor.
      if (triggerSeq === undefined) return { messages: [], body: body('not_found', { filter }), status: 'not_found' }
    }
    if (!previous) return { messages: [], body: body('no_parent', { filter }), status: 'no_parent' }
    return { messages: [contextMessage(previous)], body: body('available', { filter, parent_id: previous.id }), status: 'available' }
  },
}
/**
 * Writes one Outbox message to the Bus under the message's own id. The Bus derives `from` from the Bearer token in
 * `tokenFile`; an identical replay returns the original message and is still `'sent'`. Only HTTP 404/410 mean `'gone'`;
 * every other failure (network, timeout, 401/403, 409, 5xx, an inconsistent 200) throws for the Outbox to retry.
 */
export async function sendLocalsession(host: Pick<SourceContext, 'commands'> & { config: LocalSessionConfig }, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { busUrl, tokenFile } = host.config
  const origin = loopbackBusOrigin(busUrl)
  if (!origin) throw new Error('The Local Session Bus URL is not a loopback http URL')
  const conversation = message.channel.address.conversation ?? ''
  const thread = message.channel.address.thread ?? ''
  if (!conversation || !thread) throw new Error('The Local Session Bus reply target has no conversation or thread')
  const kind = REPLY_KINDS[message.kind]
  if (!kind) throw new Error('Unknown outbound message kind')
  const token = await readToken(tokenFile)
  const body = JSON.stringify({ id: message.id, conversation, thread, kind, payload: { text: message.text },
    ...message.ticketId ? { correlation_id: message.ticketId } : {} })
  const response = await busRequest(`${origin}/v1/messages`, token, { method: 'POST', body }, new AbortController().signal, 'message write')
  if (response.status === 404 || response.status === 410) return 'gone'
  if (response.status !== 200) throw await busFailure(response, 'message write')
  let raw: unknown
  try { raw = await response.json() } catch { throw new Error('Local Session Bus message write returned a non-JSON response') }
  const parsed = z.object({ id: z.string(), seq: z.number().int().nonnegative() }).safeParse(raw)
  if (!parsed.success || parsed.data.id !== message.id) throw new Error('Local Session Bus message write returned an unexpected message')
  return 'sent'
}
export const localsessionKind: SourceKind<LocalSessionConfig> = {
  kind: SOURCE,
  title: { zh: '本地会话', en: 'Local Session' },
  description: { zh: '本机 Local Session Bus 上发给智能体的人类 command；同一来源把智能体的状态与结果写回 Bus。', en: 'Human commands sent to the agent on the local loopback Session Bus; this Source also writes the agent\'s status and results back to the Bus.' },
  schema: LocalSessionConfigSchema,
  fields: [
    { key: 'busUrl', type: 'text', label: { zh: 'Bus 地址', en: 'Bus URL' },
      hint: { zh: '仅 http://127.0.0.1:<端口> 或 http://localhost:<端口>；不保存 token。', en: 'Only http://127.0.0.1:<port> or http://localhost:<port>; no token is stored here.' } },
    { key: 'tokenFile', type: 'text', label: { zh: 'Token 文件', en: 'Token file' },
      hint: { zh: '绝对路径；文件内容是 Bus 的 agent token 纯文本，不写入设置或数据库。', en: 'An absolute path; the file holds the Bus agent token as plain text and is never stored in settings or the database.' } },
    { key: 'operatorTokenFile', type: 'text', label: { zh: '操作者 Token 文件', en: 'Operator token file' },
      hint: { zh: '绝对路径，或留空；文件内容是 Bus 的 human principal token 纯文本，仅用于在「会话」页发送 command 和审批；读取消息仍用上面的 Token 文件。token 内容不返回浏览器，也不写入设置或日志。', en: 'An absolute path, or empty; the file holds the Bus human principal token as plain text, used only by the Conversation tab to send commands and decide approvals. Messages are still read with the Token file above. The token is never returned to the browser or written to settings or logs.' } },
    { key: 'conversations', type: 'rows', label: { zh: '监听的会话', en: 'Conversations' },
      hint: { zh: '仅接收配置会话里人类经 Bus 发来的 command；智能体自己的 status/result 被忽略。', en: 'Receives only human commands sent over the Bus in configured conversations; the agent\'s own status/result are ignored.' },
      columns: [
        { key: 'id', type: 'text', label: { zh: '会话 ID', en: 'Conversation ID' }, pattern: '[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}' },
        { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [{ value: 'mentions', label: { zh: '仅 command', en: 'Commands only' } }, { value: 'all', label: { zh: '全部和推断', en: 'All messages' } }] },
      ] },
    { key: 'initialCursor', type: 'select', label: { zh: '首次读取位置', en: 'First-run read position' },
      hint: { zh: '“只看新消息”在首次读取时把游标定位到 Bus 当前最新位置，不重放历史；“重放全部历史”从 after_seq=0 开始读取。已有游标时总是从游标补齐。', en: '"Only new messages" positions a fresh cursor at the Bus\'s current head without replaying history; "Replay all history" reads from after_seq=0. An existing cursor always catches up from where it stopped.' },
      options: [{ value: 'latest', label: { zh: '只看新消息', en: 'Only new messages' } }, { value: 'all', label: { zh: '重放全部历史', en: 'Replay all history' } }] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 0.05, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' },
      hint: { zh: 'WS 断开或丢 wake 时的兜底轮询间隔。', en: 'Fallback poll interval when the WebSocket is disconnected or a wake is missed.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: { zh: '单次读取失败会在下一次轮询时自动重试，不必报告。', en: 'A single failed read is retried on the next poll and need not be reported.' } },
    { key: 'approvalMode', type: 'select', label: { zh: '硬审批模式', en: 'Hard approval mode' },
      hint: { zh: '仅 localgit 且启用 Local Session Bus 时生效：ask 时 Worker（含其子代理）的非 orchestrator_* 工具调用须经 Bus 审批队列人工批准后才执行（fail closed，需 DSH 提供 approval seam）；off 仅保留协作式审批工具。运行中即时生效（Settings 保存后 refresh）；需 localgit + localsession 且 DSH approval seam 可用。', en: 'Only under localgit with the Local Session Bus enabled: ask makes each Worker (and its subagents) non-orchestrator_* tool call require a human approval on the Bus approval queue before it runs (fail closed; needs the DSH approval seam); off keeps only the cooperative approval tools. A saved Settings change takes effect at runtime (refresh); localgit, localsession and the DSH approval seam are required.' },
      options: [{ value: 'off', label: { zh: '关闭（仅协作式审批工具）', en: 'Off (cooperative tools only)' } }, { value: 'ask', label: { zh: '要求人工批准（宿主强制）', en: 'Ask (host-enforced)' } }] },
  ],
  health: [SOURCE],
  scope({ meta }, config) {
    const conversation = config.conversations.find(item => item.id === meta.conversation)
    if (!conversation) return { listened: false, reason: 'conversation_not_allowed' }
    return { listened: true, observed: conversation.listen === 'all', row: conversation.id }
  },
  // A reply goes only to a conversation the Source still receives.
  channel: {
    allowed: (address, config) => config.conversations.some(conversation => conversation.id === address.conversation),
    send: sendLocalsession,
    link: localsessionLink,
  },
  threadContext: localsessionThreadContext,
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(BUS_PRINCIPAL_ID), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate Bus principal ids').default([]),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Bus 主体', en: 'Bus principals who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '主体 ID', en: 'Principal ID' }, pattern: '[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '名单内的人经 Local Session Bus 发来 command，总是明确的请求。', en: 'Someone on the list sends a command over the Local Session Bus; that is always an explicit request.' },
    rows(stored) {
      const config = LocalSessionConfigSchema.partial().parse(stored)
      return (config.conversations ?? []).map(conversation => ({
        id: conversation.id, label: conversation.id,
        note: conversation.listen === 'all' ? { zh: '全部和推断', en: 'All messages' } : { zh: '仅 command', en: 'Commands only' },
        cells: { listedUnaddressed: conversation.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: conversation.listen === 'all' },
      }))
    },
  },
}
/**
 * Coalesces WebSocket wake hints and timer expiries for the watch loop. A wake arriving while a catch-up runs stays
 * requested until the next wait, so no hint is lost; wakes within the debounce window trigger one catch-up.
 */
class Waker {
  private requested = false
  private disposed = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly waiters = new Set<() => void>()
  constructor(private readonly debounceMs: number) {}
  /** Requests a catch-up; `immediate` skips the debounce (a fresh WebSocket connection must catch up at once). */
  notify(immediate = false): void {
    if (this.disposed) return
    this.requested = true
    if (this.timer !== undefined) { if (!immediate) return; clearTimeout(this.timer); this.timer = undefined }
    if (immediate) { this.release(); return }
    this.timer = setTimeout(() => { this.timer = undefined; this.release() }, this.debounceMs)
  }
  private release(): void {
    if (!this.requested) return
    for (const wake of [...this.waiters]) wake()
  }
  /** Waits for a wake or `ms`, whichever comes first; an already requested wake returns at once. */
  wait(ms: number, signal: AbortSignal): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (signal.aborted || this.requested) {
      this.requested = false
      if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
      return Promise.resolve()
    }
    return new Promise(resolve => {
      const wake = (): void => { cleanup(); this.requested = false; resolve() }
      const timer = setTimeout(() => { cleanup(); resolve() }, ms)
      const onAbort = (): void => { cleanup(); resolve() }
      const cleanup = (): void => { this.waiters.delete(wake); clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
      this.waiters.add(wake)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  /** Ends timers and waiters; late socket events become no-ops. */
  dispose(): void {
    this.disposed = true
    this.requested = false
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    for (const wake of [...this.waiters]) wake()
  }
}
/** A WebSocket constructor that accepts the Authorization header as undici's Node WebSocket does in Node 26. */
type HeaderWebSocket = new (url: string, options: { headers: Record<string, string> }) => WebSocket
/**
 * Opens one authenticated `/v1/ws` connection and resolves when it closes, errors, or `signal` aborts. Opening and each
 * `wake` frame only notify the Waker; no message content is read from the socket. Returns whether the socket opened.
 */
function connectSocket(url: string, token: string, signal: AbortSignal, waker: Waker): Promise<boolean> {
  return new Promise(resolve => {
    let opened = false
    let finished = false
    let socket: WebSocket
    const finish = (): void => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', onAbort)
      resolve(opened)
    }
    const onAbort = (): void => { try { socket.close() } catch { /* The socket is already closed. */ } finish() }
    try {
      const Socket = WebSocket as unknown as HeaderWebSocket
      socket = new Socket(url, { headers: { Authorization: `Bearer ${token}` } })
    } catch { resolve(false); return }
    socket.addEventListener('open', () => { opened = true; waker.notify(true) })
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return
      try {
        const frame: unknown = JSON.parse(event.data)
        if (typeof frame === 'object' && frame !== null && (frame as { type?: unknown }).type === 'wake') waker.notify()
      } catch { /* A malformed wake frame is ignored; the REST read is the source of truth. */ }
    })
    socket.addEventListener('close', finish)
    socket.addEventListener('error', () => { try { socket.close() } catch { /* The socket is already closed. */ } finish() })
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true })
  })
}
/** Keeps a `/v1/ws` connection open, reconnecting with exponential backoff; it only ever wakes the REST catch-up. */
async function wakeSocket(origin: string, tokenFile: string, signal: AbortSignal, waker: Waker): Promise<void> {
  const url = `${origin.replace(/^http:\/\//, 'ws://')}/v1/ws`
  let backoff = WS_BACKOFF_MIN_MS
  while (!signal.aborted) {
    let token: string
    try { token = await readToken(tokenFile) } catch {
      await pause(backoff, signal)
      backoff = Math.min(backoff * 2, WS_BACKOFF_MAX_MS)
      continue
    }
    const opened = await connectSocket(url, token, signal, waker)
    if (signal.aborted) break
    backoff = opened ? WS_BACKOFF_MIN_MS : Math.min(backoff * 2, WS_BACKOFF_MAX_MS)
    await pause(backoff, signal)
  }
}
const isCursor = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
/**
 * Reads one conversation from its stored KV cursor until the Bus has no more messages. Every human `command` is handed
 * to `receive` before its seq is persisted; agent `status`/`result` and other kinds are skipped but still advance the
 * cursor. A failed read or a failing `receive` stops the conversation with the cursor at the last successful message.
 *
 * A conversation with no stored cursor starts according to `initialCursor`: `'all'` keeps the S1 replay from
 * `after_seq=0`; `'latest'` first reads the conversation's `head_seq` (a one-message page whose items are never
 * handed to `receive`), stores that baseline as the KV cursor, and only then reads messages after it. A Bus that does
 * not report `head_seq` (v1) falls back to `after_seq=0` and records that on the Source's ready detail rather than
 * silently replaying or dropping history.
 */
async function catchUp(ctx: SourceContext, origin: string, token: string, conversation: string, initialCursor: 'latest' | 'all',
  signal: AbortSignal, notes: string[]): Promise<void> {
  const name = KV.localsession.cursor(conversation)
  const stored = ctx.state.get(name)
  let cursor: number
  if (isCursor(stored)) {
    cursor = stored
  } else if (initialCursor === 'latest') {
    const page = await fetchBusPage(messagesUrl(origin, conversation, 0, 1), token, signal, 'message read')
    if (page.head_seq === undefined) {
      // Bus v1 has no head_seq: keep the S1 after_seq=0 behavior and say so, instead of guessing a head from a full read.
      notes.push(`${conversation}: Bus has no head_seq, initialCursor latest replayed from after_seq=0`)
      cursor = 0
    } else {
      cursor = page.head_seq
      ctx.state.set(name, cursor)
    }
  } else {
    cursor = 0
  }
  for (;;) {
    if (signal.aborted) return
    const page = await fetchBusPage(messagesUrl(origin, conversation, cursor, PAGE_LIMIT), token, signal, 'message read')
    if (page.items.length === 0) return
    for (const message of page.items) {
      if (signal.aborted) return
      if (message.conversation !== conversation) throw new Error('Local Session Bus returned a message from another conversation')
      if (message.seq <= cursor) throw new Error('Local Session Bus returned a message whose sequence does not advance the read cursor')
      if (message.from.type === 'human' && message.kind === 'command') await ctx.receive(localsessionTrigger(message))
      cursor = message.seq
      ctx.state.set(name, cursor)
    }
    if (page.next_seq < cursor) throw new Error('Local Session Bus returned a page cursor behind its messages')
    if (page.items.length < PAGE_LIMIT) return
  }
}
/**
 * The Source's top-level watch loop: wait for setup, read the current configuration each round, read the token file,
 * catch up every configured conversation through REST, and wait for a Bus wake or `pollSeconds`. Consecutive failures
 * (unreadable token, HTTP or receive errors) report the Source's single `localsession` health error only after the
 * configured threshold; a success resets the count. Aborting the signal closes the socket, cancels in-flight requests
 * and timers, and resolves once the loop has stopped.
 */
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  if (signal.aborted) return
  const waker = new Waker(WAKE_DEBOUNCE_MS)
  let socketAbort: AbortController | undefined
  let socketTask: Promise<void> = Promise.resolve()
  let socketKey = ''
  const syncSocket = (config: LocalSessionConfig | undefined): void => {
    const origin = config ? loopbackBusOrigin(config.busUrl) : undefined
    const key = config && origin && config.tokenFile ? `${origin}\n${config.tokenFile}` : ''
    if (key === socketKey) return
    socketAbort?.abort()
    socketAbort = undefined
    socketKey = key
    if (!key || !origin || !config) return
    const controller = new AbortController()
    socketAbort = controller
    const stopped = AbortSignal.any([signal, controller.signal])
    // Never let a stale task overlap a newer socket, and keep an unexpected failure on the Source's health entry.
    socketTask = socketTask.catch(() => undefined).then(async () => {
      if (stopped.aborted) return
      try { await wakeSocket(origin, config.tokenFile, stopped, waker) }
      catch (error) { if (!stopped.aborted) ctx.report(SOURCE, health('error', 'pollFailures', { count: 'WS', error: String(error) })) }
    })
  }
  let failures = 0
  try {
    while (!signal.aborted) {
      const config = ctx.config<LocalSessionConfig>(SOURCE)
      if (!config || config.busUrl === '' || config.tokenFile === '') {
        syncSocket(undefined)
        failures = 0
        ctx.report(SOURCE, health('paused', 'sourceOff'))
        await waker.wait(IDLE_WAIT_MS, signal)
        continue
      }
      syncSocket(config)
      const started = new Date().toISOString()
      try {
        const origin = loopbackBusOrigin(config.busUrl)
        if (!origin) throw new Error('The Local Session Bus URL is not a loopback http URL')
        const token = await readToken(config.tokenFile)
        const notes: string[] = []
        for (const conversation of config.conversations) {
          if (signal.aborted) break
          await catchUp(ctx, origin, token, conversation.id, config.initialCursor, signal, notes)
        }
        if (signal.aborted) break
        failures = 0
        ctx.report(SOURCE, { state: 'ready', detail: `${config.conversations.length} conversation(s); next poll ≤ ${config.pollSeconds}s${notes.length ? `; ${notes.join('; ')}` : ''}`, at: started })
      } catch (error) {
        if (signal.aborted) break
        failures += 1
        if (failures >= config.failuresBeforeError) ctx.report(SOURCE, health('error', 'pollFailures', { count: String(failures), error: String(error) }))
      }
      if (signal.aborted) break
      // Re-read the configuration here: a Source disabled while the round ran waits for a settings recheck, not the old poll interval.
      const current = ctx.config<LocalSessionConfig>(SOURCE)
      const pollMs = current ? Math.max(MIN_WAIT_MS, current.pollSeconds * 1000) : IDLE_WAIT_MS
      await waker.wait(pollMs, signal)
    }
  } finally {
    waker.dispose()
    socketAbort?.abort()
    socketAbort = undefined
    await socketTask.catch(() => undefined)
  }
}
export const name = 'dsh-superagent-localsession'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(localsessionKind), 'localsession: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, localsessionKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the watch loop is reported as source health.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report(SOURCE, health('error', 'pollFailures', { count: 'watch', error: String(error) })) })
    return async () => { controller.abort(); await running }
  })
}
