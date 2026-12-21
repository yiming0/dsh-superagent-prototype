/**
 * HTTP + WebSocket + SSE transport for the Local Session Bus (S2 / schema v2).
 *
 * Security posture:
 *  - The server only listens on 127.0.0.1 (enforced by the CLI).
 *  - Every request must carry an allowed Host header: 127.0.0.1:<port> or
 *    localhost:<port> for the actual listening port.
 *  - An Origin header, when present, must be the exact same origin as Host.
 *  - Business endpoints, the WS upgrade and SSE require `Authorization: Bearer`.
 *  - No CORS headers are ever emitted and tokens are never accepted in URLs.
 *  - Bodies over 64 KiB are rejected; a minimal credential guard runs before
 *    any write. Logs and audit rows contain metadata only, never bodies.
 */
import http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { hasHighConfidenceCredential } from './dlp.mjs'
import { ID_PATTERN } from './config.mjs'
import { toApproval, toDeadLetterItem, toEnvelope, toWorkerEvent } from './store.mjs'

/** Plan limits, mirrored in README.md. */
export const LIMITS = Object.freeze({
  bodyBytes: 64 * 1024,
  textChars: 16 * 1024,
  defaultPageLimit: 50,
  maxPageLimit: 200,
  correlationIdChars: 128,
  wsBufferedBytes: 64 * 1024,
  wsControlMaxBytes: 64 * 1024,
  wsControlMaxInFlight: 8,
  wsRequestIdChars: 64,
  eventPayloadBytes: 16 * 1024,
  sseBufferBytes: 1024 * 1024,
  summaryChars: 1000,
  approvalNoteChars: 1000,
  approvalActionBytes: 16 * 1024,
})

/** Bodies up to this size are drained before replying 413 so clients can read the response cleanly. */
const MAX_DRAIN_BYTES = 4 * 1024 * 1024

/** Known message kinds; every other ID-shaped kind is captured as a dead letter. */
const KINDS = new Set(['command', 'status', 'result'])
const ALLOWED_KINDS = Object.freeze({
  human: new Set(['command']),
  agent: new Set(['status', 'result']),
})
const POST_FIELDS = new Set(['id', 'conversation', 'thread', 'kind', 'payload', 'correlation_id', 'schema_version'])
const WORKER_EVENT_TYPES = new Set(['thinking', 'tool_call', 'tool_result', 'status', 'done', 'error'])
const WORKER_EVENT_FIELDS = new Set(['id', 'conversation', 'thread', 'type', 'payload', 'correlation_id', 'schema_version'])
const DEAD_LETTER_REASON = 'unknown_kind'
const APPROVAL_STATUSES = new Set(['pending', 'approved', 'rejected', 'expired', 'cancelled'])
const APPROVAL_DECISIONS = new Set(['approved', 'rejected'])
const APPROVAL_POST_FIELDS = new Set(['id', 'conversation', 'thread', 'summary', 'action', 'correlation_id', 'ttl_seconds', 'schema_version'])
const APPROVAL_DECIDE_FIELDS = new Set(['decision', 'note'])
const APPROVAL_CANCEL_FIELDS = new Set(['reason'])
const WS_CONTROL_TYPES = new Set(['send_message', 'approval_response', 'cancel_approval'])
const WS_KNOWN_REQUEST_TYPES = new Set([...WS_CONTROL_TYPES, 'cancel_task'])
const WS_CONTROL_FIELDS = Object.freeze({
  send_message: new Set(['type', 'request_id', 'message']),
  approval_response: new Set(['type', 'request_id', 'approval_id', 'decision', 'note']),
  cancel_approval: new Set(['type', 'request_id', 'approval_id', 'reason']),
})
const WS_REQUEST_ID_PATTERN = /^[\x20-\x7e]+$/
const STATUS_TEXT = Object.freeze({
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
})

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.headers = headers
  }
}

const fail = (status, code, message, headers) => new HttpError(status, code, message, headers)

function safeErrorCode(caught) {
  if (caught && typeof caught === 'object') {
    if (typeof caught.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(caught.code)) return caught.code
    if (typeof caught.name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(caught.name)) return caught.name
  }
  return 'Error'
}

/** SHA-256 hex (lowercase) over the UTF-8 bytes of the canonical payload JSON; never over the raw request. */
function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Deterministic JSON serialization: object keys sorted recursively, arrays keep their order. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  res.end(text)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* ------------------------------------------------ Prometheus metrics (S5 ops) */

const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'
const METRIC_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const METRIC_MESSAGE_KINDS = Object.freeze(['command', 'status', 'result'])
const METRIC_FROM_TYPES = Object.freeze(['human', 'agent'])
const METRIC_APPROVAL_STATUSES = Object.freeze(['pending', 'approved', 'rejected', 'expired', 'cancelled'])

/** Escape a Prometheus label value (backslash, double quote, newline). Labels are fixed enum/route values. */
function metricLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

/** Only a small fixed method vocabulary is exposed as a label; anything else folds into OTHER. */
function metricMethod(method) {
  return typeof method === 'string' && METRIC_METHODS.has(method) ? method : 'OTHER'
}

function metricStatusClass(status) {
  return `${Math.floor(status / 100)}xx`
}

/**
 * Render Prometheus text exposition 0.0.4 from DB aggregates plus bounded in-process
 * counters. Label values are fixed route templates, fixed enum values, normalized
 * methods and status classes only: no ids, actor names, tokens, raw paths, bodies,
 * approval summaries/actions/notes or correlation ids ever become labels or samples.
 */
function renderPrometheusMetrics({ store, startedAtMs, nowMs, wsConnections, sseConnections, requestCounters }) {
  const lines = []
  const metric = (name, type, help, samples) => {
    lines.push(`# HELP ${name} ${help}`)
    lines.push(`# TYPE ${name} ${type}`)
    for (const [labels, value] of samples) lines.push(`${name}${labels ? `{${labels}}` : ''} ${value}`)
  }

  const uptimeSeconds = startedAtMs === null ? 0 : Math.max(0, (nowMs - startedAtMs) / 1000)
  metric('local_session_bus_uptime_seconds', 'gauge', 'Seconds since the HTTP server started listening.', [['', uptimeSeconds.toFixed(3)]])
  metric('local_session_bus_db_size_bytes', 'gauge', 'SQLite database size in bytes (PRAGMA page_count * page_size).', [['', store.dbSizeBytes()]])
  metric('local_session_bus_ws_connections', 'gauge', 'Current authenticated WebSocket connections.', [['', wsConnections]])
  metric('local_session_bus_sse_connections', 'gauge', 'Current open SSE streams.', [['', sseConnections]])

  const messageCounts = new Map(store.messageCountsByKindAndFrom().map((row) => [`${row.kind}\u0000${row.from_type}`, Number(row.count)]))
  const messageSamples = []
  for (const kind of METRIC_MESSAGE_KINDS) {
    for (const fromType of METRIC_FROM_TYPES) {
      messageSamples.push([`kind="${metricLabel(kind)}",from_type="${metricLabel(fromType)}"`, messageCounts.get(`${kind}\u0000${fromType}`) ?? 0])
    }
  }
  metric('local_session_bus_messages_total', 'counter', 'Stored messages grouped by bounded kind and sender type.', messageSamples)
  metric('local_session_bus_worker_events_retained', 'gauge', 'Worker-event rows currently retained in the database.', [['', store.workerEventCount()]])
  metric('local_session_bus_dead_letters_total', 'counter', 'Dead-letter rows captured.', [['', store.deadLetterCount()]])

  const approvalCounts = new Map(store.approvalCountsByStatus().map((row) => [row.status, Number(row.count)]))
  metric('local_session_bus_approvals', 'gauge', 'Approvals grouped by current status.', METRIC_APPROVAL_STATUSES.map((status) => [`status="${metricLabel(status)}"`, approvalCounts.get(status) ?? 0]))

  const requestSamples = [...requestCounters.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, count]) => {
      const [route, method, statusClass] = key.split('\u0000')
      return [`method="${metricLabel(method)}",route="${metricLabel(route)}",status="${metricLabel(statusClass)}"`, count]
    })
  metric('local_session_bus_http_requests_total', 'counter', 'HTTP requests handled since server start, by normalized method, finite route template and response status class.', requestSamples)

  return `${lines.join('\n')}\n`
}

function normalizeCorrelationId(value) {
  if (value === undefined || value === null) return null
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > LIMITS.correlationIdChars ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw fail(400, 'invalid_correlation_id', 'Invalid correlation_id.')
  }
  return value
}

function requireSchemaVersion(value) {
  if (value !== undefined && value !== 1) throw fail(400, 'unsupported_schema_version', 'Unsupported schema_version; this bus accepts 1.')
  return 1
}

/** Validate and normalize a POST /v1/messages body. Every error message is static. */
function normalizePost(body) {
  if (!isPlainObject(body)) throw fail(400, 'invalid_request', 'Request body must be a JSON object.')
  for (const key of Object.keys(body)) {
    if (key === 'from') throw fail(400, 'forbidden_field', 'The from field is derived by the server and must not be sent.')
    if (!POST_FIELDS.has(key)) throw fail(400, 'unknown_field', 'Request contains an unsupported field.')
  }
  requireSchemaVersion(body.schema_version)
  const { id, conversation, thread, kind, payload } = body

  if (id !== undefined && (typeof id !== 'string' || !ID_PATTERN.test(id))) {
    throw fail(400, 'invalid_message_id', 'Invalid message id.')
  }
  if (typeof conversation !== 'string' || !ID_PATTERN.test(conversation)) {
    throw fail(400, 'invalid_conversation', 'Invalid conversation id.')
  }
  if (thread !== undefined && (typeof thread !== 'string' || !ID_PATTERN.test(thread))) {
    throw fail(400, 'invalid_thread', 'Invalid thread id.')
  }
  // Kind is shape-checked here; known vs unknown (dead letter) is decided after authentication and DLP.
  if (typeof kind !== 'string' || !ID_PATTERN.test(kind)) throw fail(400, 'invalid_kind', 'Kind must be a non-empty identifier string.')
  if (!isPlainObject(payload)) throw fail(400, 'invalid_payload', 'payload must be an object with only a text field.')
  for (const key of Object.keys(payload)) {
    if (key !== 'text') throw fail(400, 'invalid_payload', 'payload must contain only a text field.')
  }
  const text = payload.text
  if (typeof text !== 'string' || text.length === 0) throw fail(400, 'invalid_payload', 'payload.text must be a non-empty string.')
  if (text.length > LIMITS.textChars) throw fail(413, 'text_too_large', 'Message text is too long.')

  return {
    id: id ?? null,
    conversation,
    thread: thread ?? null,
    kind,
    text,
    correlationId: normalizeCorrelationId(body.correlation_id),
  }
}

/** Validate and normalize a POST /v1/worker-events body. */
function normalizeWorkerEvent(body) {
  if (!isPlainObject(body)) throw fail(400, 'invalid_request', 'Request body must be a JSON object.')
  for (const key of Object.keys(body)) {
    if (key === 'from') throw fail(400, 'forbidden_field', 'The from field is derived by the server and must not be sent.')
    if (!WORKER_EVENT_FIELDS.has(key)) throw fail(400, 'unknown_field', 'Request contains an unsupported field.')
  }
  requireSchemaVersion(body.schema_version)
  const { id, conversation, thread, type, payload } = body

  if (id !== undefined && (typeof id !== 'string' || !ID_PATTERN.test(id))) {
    throw fail(400, 'invalid_event_id', 'Invalid event id.')
  }
  if (typeof conversation !== 'string' || !ID_PATTERN.test(conversation)) {
    throw fail(400, 'invalid_conversation', 'Invalid conversation id.')
  }
  if (typeof thread !== 'string' || !ID_PATTERN.test(thread)) {
    throw fail(400, 'invalid_thread', 'Invalid thread id.')
  }
  if (typeof type !== 'string' || !WORKER_EVENT_TYPES.has(type)) {
    throw fail(400, 'invalid_event_type', 'Unsupported worker event type.')
  }
  if (!isPlainObject(payload)) throw fail(400, 'invalid_event_payload', 'payload must be a JSON object.')
  const payloadJson = canonicalJson(payload)
  if (Buffer.byteLength(payloadJson, 'utf8') > LIMITS.eventPayloadBytes) {
    throw fail(413, 'event_payload_too_large', 'Worker event payload is too large.')
  }
  return {
    id: id ?? null,
    conversation,
    thread,
    type,
    payloadJson,
    correlationId: normalizeCorrelationId(body.correlation_id),
  }
}

/** Read the request body, enforcing the 64 KiB limit without losing the response on large-but-bounded bodies. */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length']
    if (declared !== undefined && !/^\d+$/.test(String(declared))) {
      reject(fail(400, 'invalid_request', 'Invalid Content-Length.'))
      return
    }
    if (declared !== undefined && Number(declared) > MAX_DRAIN_BYTES) {
      reject(fail(413, 'body_too_large', 'Request body is too large.', { Connection: 'close' }))
      return
    }
    const chunks = []
    let total = 0
    let tooLarge = false
    let settled = false
    const failWith = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.length
      if (total > MAX_DRAIN_BYTES) {
        failWith(fail(413, 'body_too_large', 'Request body is too large.', { Connection: 'close' }))
        return
      }
      if (total > maxBytes) tooLarge = true
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      if (tooLarge) {
        failWith(fail(413, 'body_too_large', 'Request body is too large.'))
        return
      }
      settled = true
      resolve(Buffer.concat(chunks, total))
    })
    req.on('aborted', () => failWith(fail(400, 'invalid_request', 'Request was aborted.')))
    req.on('error', () => failWith(fail(400, 'invalid_request', 'Could not read request body.')))
  })
}

function parseJsonText(raw) {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    throw fail(400, 'invalid_json', 'Request body must be UTF-8 JSON.')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw fail(400, 'invalid_json', 'Request body is not valid JSON.')
  }
}

function requestContentType(req) {
  return String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
}

async function readJsonRequest(req) {
  if (requestContentType(req) !== 'application/json') {
    throw fail(415, 'unsupported_media_type', 'Content-Type must be application/json.')
  }
  return parseJsonText(await readBody(req, LIMITS.bodyBytes))
}

/**
 * Read an optional JSON body: no body at all → undefined (content-type is not
 * required in that case); a non-empty body must be application/json.
 */
async function readOptionalJsonRequest(req) {
  const raw = await readBody(req, LIMITS.bodyBytes)
  if (raw.length === 0) return undefined
  if (requestContentType(req) !== 'application/json') {
    throw fail(415, 'unsupported_media_type', 'Content-Type must be application/json.')
  }
  return parseJsonText(raw)
}

function singleParam(params, name) {
  const all = params.getAll(name)
  if (all.length > 1) throw fail(400, 'invalid_query', 'Duplicate query parameter.')
  return all.length === 1 ? all[0] : undefined
}

function allowedQuery(params, names) {
  for (const key of params.keys()) {
    if (!names.has(key)) throw fail(400, 'invalid_query', 'Unsupported query parameter.')
  }
}

function nonNegativeInteger(raw, code, name) {
  if (!/^(0|[1-9]\d*)$/.test(raw)) throw fail(400, code, `${name} must be a non-negative integer.`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw fail(400, code, `${name} must be a safe non-negative integer.`)
  return value
}

function pageLimit(raw) {
  const valueRaw = raw ?? String(LIMITS.defaultPageLimit)
  if (!/^[1-9]\d*$/.test(valueRaw)) throw fail(400, 'invalid_limit', 'limit must be a positive integer.')
  const value = Number(valueRaw)
  return !Number.isSafeInteger(value) || value > LIMITS.maxPageLimit ? LIMITS.maxPageLimit : value
}

function decodeConversation(encodedId) {
  let conversation
  try {
    conversation = decodeURIComponent(encodedId)
  } catch {
    throw fail(400, 'invalid_conversation', 'Invalid conversation id.')
  }
  if (!ID_PATTERN.test(conversation) || hasHighConfidenceCredential(conversation)) {
    throw fail(400, 'invalid_conversation', 'Invalid conversation id.')
  }
  return conversation
}

function normalizeThreadFilter(raw) {
  if (raw === undefined) return undefined
  if (!ID_PATTERN.test(raw) || hasHighConfidenceCredential(raw)) throw fail(400, 'invalid_thread', 'Invalid thread id.')
  return raw
}

/** Validate an approval id supplied as a plain value (WS body field). */
function validateApprovalId(value) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value) || hasHighConfidenceCredential(value)) {
    throw fail(400, 'invalid_approval_id', 'Invalid approval id.')
  }
  return value
}

function decodeApprovalId(encodedId) {
  let id
  try {
    id = decodeURIComponent(encodedId)
  } catch {
    throw fail(400, 'invalid_approval_id', 'Invalid approval id.')
  }
  return validateApprovalId(id)
}

/** Validate a POST /v1/approvals body. Every error message is static and never echoes input. */
function normalizeApprovalRequest(body, { defaultTtlMs, maxTtlMs }) {
  if (!isPlainObject(body)) throw fail(400, 'invalid_request', 'Request body must be a JSON object.')
  for (const key of Object.keys(body)) {
    if (key === 'from') throw fail(400, 'forbidden_field', 'The from field is derived by the server and must not be sent.')
    if (!APPROVAL_POST_FIELDS.has(key)) throw fail(400, 'unknown_field', 'Request contains an unsupported field.')
  }
  requireSchemaVersion(body.schema_version)
  const { id, conversation, thread, summary, action } = body
  if (id !== undefined && (typeof id !== 'string' || !ID_PATTERN.test(id))) throw fail(400, 'invalid_approval_id', 'Invalid approval id.')
  if (typeof conversation !== 'string' || !ID_PATTERN.test(conversation)) throw fail(400, 'invalid_conversation', 'Invalid conversation id.')
  if (typeof thread !== 'string' || !ID_PATTERN.test(thread)) throw fail(400, 'invalid_thread', 'Invalid thread id.')
  if (typeof summary !== 'string' || summary.length === 0 || summary.length > LIMITS.summaryChars) {
    throw fail(400, 'invalid_summary', 'summary must be a non-empty string of at most 1000 characters.')
  }
  let actionJson = null
  if (action !== undefined && action !== null) {
    if (!isPlainObject(action)) throw fail(400, 'invalid_action', 'action must be a JSON object when provided.')
    actionJson = canonicalJson(action)
    if (Buffer.byteLength(actionJson, 'utf8') > LIMITS.approvalActionBytes) {
      throw fail(413, 'approval_payload_too_large', 'Approval action is too large.')
    }
  }
  let ttlMs = defaultTtlMs
  const ttlSeconds = body.ttl_seconds
  if (ttlSeconds !== undefined) {
    if (typeof ttlSeconds !== 'number' || !Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
      throw fail(400, 'invalid_ttl', 'ttl_seconds must be a positive integer.')
    }
    ttlMs = ttlSeconds * 1000
    if (!Number.isSafeInteger(ttlMs) || ttlMs > maxTtlMs) {
      throw fail(400, 'invalid_ttl', 'ttl_seconds exceeds the configured maximum approval TTL.')
    }
  }
  return {
    id: id ?? null,
    conversation,
    thread,
    summary,
    actionJson,
    correlationId: normalizeCorrelationId(body.correlation_id),
    ttlMs,
  }
}

/** Validate a POST /v1/approvals/{id}/decide body (strict: decision, optional note). */
function normalizeDecisionRequest(body) {
  if (!isPlainObject(body)) throw fail(400, 'invalid_request', 'Request body must be a JSON object.')
  for (const key of Object.keys(body)) {
    if (key === 'from') throw fail(400, 'forbidden_field', 'The from field is derived by the server and must not be sent.')
    if (!APPROVAL_DECIDE_FIELDS.has(key)) throw fail(400, 'unknown_field', 'Request contains an unsupported field.')
  }
  const { decision, note } = body
  if (typeof decision !== 'string' || !APPROVAL_DECISIONS.has(decision)) {
    throw fail(400, 'invalid_decision', 'decision must be approved or rejected.')
  }
  let normalizedNote = null
  if (note !== undefined && note !== null) {
    if (typeof note !== 'string' || note.length > LIMITS.approvalNoteChars) {
      throw fail(400, 'invalid_note', 'note must be a string of at most 1000 characters.')
    }
    normalizedNote = note
  }
  return { decision, note: normalizedNote }
}

/** Validate an optional POST /v1/approvals/{id}/cancel body (omitted body or `{reason?}`). */
function normalizeCancelRequest(body) {
  if (body === undefined) return { reason: null }
  if (!isPlainObject(body)) throw fail(400, 'invalid_request', 'Request body must be a JSON object.')
  for (const key of Object.keys(body)) {
    if (key === 'from') throw fail(400, 'forbidden_field', 'The from field is derived by the server and must not be sent.')
    if (!APPROVAL_CANCEL_FIELDS.has(key)) throw fail(400, 'unknown_field', 'Request contains an unsupported field.')
  }
  const { reason } = body
  if (reason === undefined || reason === null) return { reason: null }
  if (typeof reason !== 'string' || reason.length > LIMITS.approvalNoteChars) {
    throw fail(400, 'invalid_reason', 'reason must be a string of at most 1000 characters.')
  }
  return { reason }
}

/** SSE frame for a worker event: `id: <seq>`, `event: worker_event`, single-line JSON `data`. */
function sseWorkerFrame(event) {
  return `id: ${event.seq}\nevent: worker_event\ndata: ${JSON.stringify(event)}\n\n`
}

/** Control frame (no id line): e.g. resync_required. */
function sseControlFrame(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * Cursor-based continuity rule shared by REST polling (`resync_required`) and SSE.
 *
 * A client at `cursor` can be continued gap-free only when either it is already at
 * the highest assigned event_seq, or the oldest retained event after its cursor is
 * exactly cursor + 1. `cursor === 0` is the explicit "replay whatever is retained"
 * request and never requires a resync. `cursor > lastEvent` (ahead of anything ever
 * assigned) is never contiguous.
 *
 * @param {number} cursor requested cursor (after_event / Last-Event-ID)
 * @param {number} lastEvent highest event_seq ever assigned (0 when none)
 * @param {number|null} nextRetained MIN(event_seq) over retained rows with event_seq > cursor
 */
function eventStreamNeedsResync(cursor, lastEvent, nextRetained) {
  if (cursor === 0) return false
  if (cursor > lastEvent) return true
  if (cursor === lastEvent) return false
  return nextRetained === null || nextRetained !== cursor + 1
}

/**
 * Create the bus server (not yet listening).
 *
 * @param {object} options
 * @param {import('./store.mjs').BusStore} options.store
 * @param {{authenticate(token: string): {id: string, kind: 'human'|'agent'}|undefined}} options.principals
 * @param {number} [options.port]
 * @param {string} [options.host]
 * @param {number} [options.wsPingIntervalMs]
 * @param {number} [options.workerEventTtlMs]
 * @param {number} [options.sseHeartbeatMs]
 * @param {number} [options.sseMaxConnections]
 * @param {number} [options.approvalDefaultTtlMs]
 * @param {number} [options.approvalMaxTtlMs]
 * @param {number} [options.approvalSweepMs]
 * @param {(entry: object) => void} [options.log]
 */
export function createBusServer(options) {
  const {
    store,
    principals,
    host = '127.0.0.1',
    port = 0,
    wsPingIntervalMs = 15000,
    workerEventTtlMs = 3600000,
    sseHeartbeatMs = 15000,
    sseMaxConnections = 64,
    approvalDefaultTtlMs = 86400000,
    approvalMaxTtlMs = 604800000,
    approvalSweepMs = 1000,
    log = () => {},
  } = options

  const state = { port: 0, allowedHosts: new Set(), closing: false, startedAtMs: null }
  const connections = new Set()
  const alive = new WeakMap()
  const dropCounts = new WeakMap()
  const sseSubscribers = new Set()
  // Bounded request counter map: key = route template \0 normalized method \0 status class.
  const requestCounters = new Map()

  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    // Allow oversized control frames to reach our handler so we can send a JSON
    // `message_too_large` error and then close with 1009. Frames beyond this hard
    // ws-level cap are closed by ws itself with 1009 without reaching JS.
    maxPayload: LIMITS.wsControlMaxBytes * 2 + 1024,
  })
  wss.on('error', () => { /* server-level WS errors must never crash the bus */ })

  const writeLog = (entry) => {
    try { log(entry) } catch { /* logging must never break request handling */ }
  }

  function handleMetrics(res) {
    const text = renderPrometheusMetrics({
      store,
      startedAtMs: state.startedAtMs,
      nowMs: Date.now(),
      wsConnections: connections.size,
      sseConnections: sseSubscribers.size,
      requestCounters,
    })
    res.writeHead(200, {
      'Content-Type': PROMETHEUS_CONTENT_TYPE,
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(text)
    return { status: 200, code: 'ok' }
  }

  function checkHost(value) {
    if (typeof value !== 'string') throw fail(403, 'forbidden_host', 'Host is not allowed.')
    const normalized = value.toLowerCase()
    if (!state.allowedHosts.has(normalized)) throw fail(403, 'forbidden_host', 'Host is not allowed.')
    return normalized
  }

  function checkOrigin(origin, hostHeader) {
    if (origin === undefined) return
    if (typeof origin !== 'string' || origin.toLowerCase() !== `http://${hostHeader}`) {
      throw fail(403, 'forbidden_origin', 'Origin is not allowed.')
    }
  }

  function authenticate(req) {
    const header = req.headers.authorization
    const challenge = { 'WWW-Authenticate': 'Bearer' }
    if (typeof header !== 'string') throw fail(401, 'unauthorized', 'Authentication required.', challenge)
    const match = /^Bearer[ \t]+([\x21-\x7e]+)[ \t]*$/i.exec(header)
    if (!match) throw fail(401, 'unauthorized', 'Authentication required.', challenge)
    const actor = principals.authenticate(match[1])
    if (!actor) throw fail(401, 'unauthorized', 'Authentication required.', challenge)
    return actor
  }

  function broadcastWake(wake) {
    const payload = JSON.stringify(wake)
    for (const client of connections) {
      if (client.readyState !== WebSocket.OPEN) continue
      try {
        // Bounded drop: never queue unbounded data for a slow consumer; it catches up over REST.
        if (client.bufferedAmount > LIMITS.wsBufferedBytes) {
          dropCounts.set(client, (dropCounts.get(client) ?? 0) + 1)
          continue
        }
        client.send(payload)
      } catch {
        dropCounts.set(client, (dropCounts.get(client) ?? 0) + 1)
      }
    }
  }

  /* -------------------------------------------------- S7 approval notifications */

  /**
   * Build the public server→client approval frame. Metadata only: never the
   * summary, action/arguments, decision note or cancel reason. `pending` maps to
   * event `requested`; all other statuses map to an event of the same name.
   */
  function approvalFrame(row) {
    return {
      type: 'approval',
      event: row.status === 'pending' ? 'requested' : row.status,
      approval_id: row.id,
      approval_no: Number(row.approval_no),
      status: row.status,
      conversation: row.conversation_id,
      thread: row.thread_id,
      version: Number(row.version),
      updated_at: row.updated_at,
    }
  }

  /**
   * Broadcast ONE committed approval transition. MUST only be called after the
   * transaction that produced `row` has committed (never inside store.transaction).
   * Uses the same bounded-drop transport as wakes; approval frames carry no bodies.
   */
  function broadcastApprovalRow(row) {
    const frame = approvalFrame(row)
    writeLog({
      ts: new Date().toISOString(),
      event: 'approval_event',
      approval_id: frame.approval_id,
      approval_no: frame.approval_no,
      approval_event: frame.event,
      approval_status: frame.status,
      version: frame.version,
    })
    broadcastWake(frame)
  }

  /** Broadcast the rows returned by store.expireDueApprovals, in their transition order. */
  function broadcastApprovalRows(rows) {
    for (const row of rows ?? []) broadcastApprovalRow(row)
  }

  /* ------------------------------------------------------------------ SSE */

  function writeToSubscriber(sub, frame) {
    if (sub.closed) return
    const res = sub.res
    if (res.destroyed || res.writableEnded) {
      sub.cleanup()
      return
    }
    try {
      // Bounded memory: a consumer that cannot keep up is disconnected and must
      // reconnect with Last-Event-ID (or resync via REST). Writes never block.
      if (res.writableLength > LIMITS.sseBufferBytes) {
        sub.cleanup()
        try { res.destroy() } catch { /* ignore */ }
        return
      }
      res.write(frame)
      if (res.writableLength > LIMITS.sseBufferBytes) {
        sub.cleanup()
        try { res.destroy() } catch { /* ignore */ }
      }
    } catch {
      sub.cleanup()
      try { res.destroy() } catch { /* ignore */ }
    }
  }

  /** Push a committed worker event to matching SSE subscribers (called only after COMMIT). */
  function broadcastWorkerEvent(event) {
    if (sseSubscribers.size === 0) return
    const frame = sseWorkerFrame(event)
    for (const sub of [...sseSubscribers]) {
      if (sub.conversation !== event.conversation) continue
      if (sub.threadId !== null && sub.threadId !== event.thread) continue
      writeToSubscriber(sub, frame)
    }
  }

  function handleSse(req, res, url, actor, info) {
    const params = url.searchParams
    allowedQuery(params, new Set(['conversation_id', 'thread_id', 'after_event']))
    const conversation = singleParam(params, 'conversation_id')
    if (typeof conversation !== 'string' || !ID_PATTERN.test(conversation) || hasHighConfidenceCredential(conversation)) {
      throw fail(400, 'invalid_conversation', 'Invalid conversation id.')
    }
    const threadId = normalizeThreadFilter(singleParam(params, 'thread_id'))

    // Cursor precedence: Last-Event-ID header > ?after_event= > none (live only).
    let headerCursor
    const headerValue = req.headers['last-event-id']
    if (typeof headerValue === 'string' && headerValue.trim().length > 0) {
      headerCursor = nonNegativeInteger(headerValue.trim(), 'invalid_last_event_id', 'Last-Event-ID')
    }
    const afterRaw = singleParam(params, 'after_event')
    const queryCursor = afterRaw === undefined ? undefined : nonNegativeInteger(afterRaw, 'invalid_after_event', 'after_event')
    const cursor = headerCursor !== undefined ? headerCursor : queryCursor

    if (sseSubscribers.size >= sseMaxConnections) {
      throw fail(503, 'too_many_sse_connections', 'Too many concurrent SSE connections.', { 'Retry-After': '1' })
    }

    // Snapshot + subscription registration are synchronous: no commit can happen
    // between reading the replay window and adding the subscriber, so nothing is
    // lost and nothing is delivered out of order.
    const nowIso = new Date().toISOString()
    const snapshot = store.transaction(() => {
      store.pruneExpiredEvents(nowIso)
      const oldest = store.oldestEventSeq()
      const last = store.lastEventSeq()
      let resync = null
      let rows = []
      if (cursor === undefined) {
        // No cursor: live-only. Do not replay history.
      } else {
        // Cursor-based continuity: only event cursor+1 must be retained (or cursor === last).
        // This stays correct when TTL changes / restarts leave holes in the middle of the
        // retained set; a global oldest_event/last comparison would silently skip them.
        const nextRetained = cursor === 0 || cursor >= last ? null : store.nextRetainedEventSeq(cursor)
        if (eventStreamNeedsResync(cursor, last, nextRetained)) {
          resync = { oldest_event: oldest }
        } else {
          rows = store.replayWorkerEvents(conversation, cursor, threadId ?? null)
        }
      }
      return { rows, resync }
    })

    const sub = {
      res,
      conversation,
      threadId: threadId ?? null,
      closed: false,
      cleanup: null,
    }
    let cleaned = false
    sub.cleanup = () => {
      if (cleaned) return
      cleaned = true
      sub.closed = true
      sseSubscribers.delete(sub)
    }
    res.on('close', sub.cleanup)
    res.on('error', sub.cleanup)
    req.on('error', sub.cleanup)
    sseSubscribers.add(sub)

    info.extra = {
      conversation,
      sse_clients: sseSubscribers.size,
      ...(threadId !== undefined ? { thread: threadId } : {}),
      ...(cursor !== undefined ? { cursor } : { live_only: true }),
      ...(snapshot.resync ? { resync: true } : {}),
    }

    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      })
      res.flushHeaders?.()
      if (cursor !== undefined) {
        if (snapshot.resync) {
          // Gap detected: tell the client to resync via REST and continue with live events only.
          writeToSubscriber(sub, sseControlFrame('resync_required', snapshot.resync))
        } else {
          for (const row of snapshot.rows) writeToSubscriber(sub, sseWorkerFrame(toWorkerEvent(row)))
        }
      }
      if (res.destroyed) sub.cleanup()
    } catch {
      sub.cleanup()
      try { res.destroy() } catch { /* ignore */ }
    }
    return { status: 200, code: 'ok' }
  }

  /* --------------------------------------------------------------- messages */

  /**
   * Insert (or idempotently re-return) a known-kind message. MUST be called
   * inside store.transaction(). Shared by POST /v1/messages and dead-letter replay.
   */
  function writeMessageInTx(actor, input, nowIso, options = {}) {
    const id = input.id ?? randomUUID()
    const payloadJson = canonicalJson({ text: input.text })
    // Messages and dead letters share one (conversation, id) namespace in BOTH directions:
    // an existing dead letter reserves its message id against normal message writes. The
    // only exemption is the replay of that very dead letter (which turns it into the message).
    const deadLetter = store.getDeadLetterByMessage(input.conversation, id)
    if (deadLetter && deadLetter.id !== (options.replayDeadLetterId ?? null)) {
      throw fail(409, 'id_conflict', 'Message id already exists with different content or sender.')
    }
    const existing = store.getMessage(input.conversation, id)
    const requestedThread = input.thread
    const resolvedThread = requestedThread ?? (input.kind === 'command' ? id : null)

    if (existing) {
      const same = existing.from_type === actor.kind &&
        existing.from_id === actor.id &&
        existing.kind === input.kind &&
        existing.thread_id === resolvedThread &&
        existing.payload_json === payloadJson &&
        existing.correlation_id === input.correlationId
      if (!same) throw fail(409, 'id_conflict', 'Message id already exists with different content or sender.')
      // Idempotent replay: return the original message and seq, without a new audit row or wake.
      return { row: existing, id, created: false }
    }

    if (resolvedThread === null) throw fail(400, 'thread_required', 'Agent messages require an existing thread.')
    if (requestedThread !== null && !store.threadExists(input.conversation, requestedThread)) {
      if (!store.conversationExists(input.conversation)) throw fail(404, 'conversation_not_found', 'Conversation does not exist.')
      throw fail(404, 'thread_not_found', 'Thread does not exist.')
    }

    store.ensureConversation(input.conversation, nowIso)
    const seq = store.nextSeq(input.conversation)
    store.insertMessage({
      id,
      conversationId: input.conversation,
      threadId: resolvedThread,
      seq,
      fromType: actor.kind,
      fromId: actor.id,
      kind: input.kind,
      payloadJson,
      correlationId: input.correlationId,
      createdAt: nowIso,
    })
    store.insertAudit({
      actorType: actor.kind,
      actorId: actor.id,
      action: 'message.created',
      conversationId: input.conversation,
      messageId: id,
      kind: input.kind,
      timestamp: nowIso,
      payloadHash: sha256Hex(payloadJson),
    })
    return { row: store.getMessage(input.conversation, id), id, created: true }
  }

  function writeUnknownKindDeadLetter(actor, input, nowIso) {
    const id = input.id ?? randomUUID()
    const payloadJson = canonicalJson({ text: input.text })
    const outcome = store.transaction(() => {
      const existing = store.getDeadLetterByMessage(input.conversation, id)
      if (existing) {
        const same = existing.from_type === actor.kind &&
          existing.from_id === actor.id &&
          existing.kind === input.kind &&
          existing.thread_id === input.thread &&
          existing.payload_json === payloadJson &&
          existing.correlation_id === input.correlationId
        if (!same) throw fail(409, 'id_conflict', 'Message id already exists with different content or sender.')
        return { row: existing, created: false, id }
      }
      // The id namespace is shared with stored messages: an unknown kind may not shadow a known message.
      if (store.getMessage(input.conversation, id)) {
        throw fail(409, 'id_conflict', 'Message id already exists with different content or sender.')
      }
      const deadLetterId = store.insertDeadLetter({
        messageId: id,
        conversationId: input.conversation,
        threadId: input.thread,
        fromType: actor.kind,
        fromId: actor.id,
        kind: input.kind,
        payloadJson,
        correlationId: input.correlationId,
        reason: DEAD_LETTER_REASON,
        createdAt: nowIso,
        replayedAt: null,
      })
      store.insertAudit({
        actorType: actor.kind,
        actorId: actor.id,
        action: 'dead_letter.received',
        conversationId: input.conversation,
        messageId: id,
        kind: input.kind,
        timestamp: nowIso,
        payloadHash: sha256Hex(payloadJson),
      })
      return { row: store.getDeadLetterById(deadLetterId), created: true, id }
    })
    const item = toDeadLetterItem(outcome.row)
    return { outcome, item }
  }

  function messageWake(input, envelope) {
    return { type: 'wake', conversation_id: input.conversation, seq: envelope.seq, message_id: envelope.id }
  }

  /**
   * Shared write semantics for REST POST /v1/messages and WS send_message.
   * Throws HttpError with exactly the REST codes; returns either a stored message
   * envelope (status 200) or a dead-letter capture (status 202). It does NOT broadcast
   * a wake: callers do that after COMMIT (REST after the info block; WS after queueing
   * the response frame to the requester, then broadcasting to every connection).
   */
  function processMessageRequest(actor, body) {
    const input = normalizePost(body)
    const knownKind = KINDS.has(input.kind)
    if (knownKind) {
      const allowed = ALLOWED_KINDS[actor.kind]
      if (!allowed || !allowed.has(input.kind)) {
        throw fail(403, 'forbidden_kind', 'This principal may not send this kind of message.')
      }
    }
    // Write-time guard: check every client-controlled string before anything touches SQLite.
    if (hasHighConfidenceCredential(input.text, input.correlationId, input.id, input.conversation, input.thread, input.kind)) {
      throw fail(422, 'dlp_rejected', 'Message rejected by content policy.')
    }

    const nowIso = new Date().toISOString()
    if (!knownKind) {
      // Unknown kinds are captured for human replay regardless of the sender's role (never an authorization bypass).
      const { outcome, item } = writeUnknownKindDeadLetter(actor, input, nowIso)
      return {
        kind: 'dead_letter',
        status: 202,
        input,
        outcome,
        deadLetter: { ...item, received_at: item.created_at },
      }
    }

    const outcome = store.transaction(() => writeMessageInTx(actor, input, nowIso))
    return { kind: 'message', status: 200, input, outcome, envelope: toEnvelope(outcome.row) }
  }

  async function handlePostMessage(req, res, actor, info) {
    const body = await readJsonRequest(req)
    const result = processMessageRequest(actor, body)
    if (result.kind === 'dead_letter') {
      info.extra = {
        conversation: result.input.conversation,
        message_id: result.outcome.id,
        kind: result.input.kind,
        dead_letter: true,
        created: result.outcome.created,
      }
      sendJson(res, 202, { dead_letter: result.deadLetter })
      return { status: 202, code: 'ok' }
    }
    info.extra = {
      conversation: result.input.conversation,
      message_id: result.envelope.id,
      seq: result.envelope.seq,
      kind: result.input.kind,
      created: result.outcome.created,
    }
    // Broadcast only after COMMIT, and only for a newly created message.
    if (result.outcome.created) broadcastWake(messageWake(result.input, result.envelope))
    sendJson(res, 200, result.envelope)
    return { status: 200, code: 'ok' }
  }

  function handleGetMessages(url, encodedId, res, info) {
    const conversation = decodeConversation(encodedId)
    const params = url.searchParams
    allowedQuery(params, new Set(['after_seq', 'limit', 'thread']))
    const thread = normalizeThreadFilter(singleParam(params, 'thread'))
    const afterSeq = nonNegativeInteger(singleParam(params, 'after_seq') ?? '0', 'invalid_after_seq', 'after_seq')
    const limit = pageLimit(singleParam(params, 'limit'))

    const rows = thread === undefined
      ? store.listMessages(conversation, afterSeq, limit)
      : store.listMessagesByThread(conversation, thread, afterSeq, limit)
    const items = rows.map(toEnvelope)
    // next_seq is the cursor to pass as after_seq next time: the last returned seq,
    // or after_seq itself when the page is empty.
    const nextSeq = items.length > 0 ? items[items.length - 1].seq : afterSeq
    // head_seq is the conversation-wide high-water mark, independent of thread/after_seq filters.
    const headSeq = store.headSeq(conversation)
    info.extra = { conversation, after_seq: afterSeq, returned: items.length, next_seq: nextSeq, head_seq: headSeq, ...(thread !== undefined ? { thread } : {}) }
    sendJson(res, 200, { items, next_seq: nextSeq, head_seq: headSeq })
    return { status: 200, code: 'ok' }
  }

  /* ------------------------------------------------------------ worker events */

  async function handlePostWorkerEvent(req, res, actor, info) {
    const body = await readJsonRequest(req)
    const input = normalizeWorkerEvent(body)
    if (hasHighConfidenceCredential(input.payloadJson, input.correlationId, input.id, input.conversation, input.thread, input.type)) {
      throw fail(422, 'dlp_rejected', 'Event rejected by content policy.')
    }
    const nowMs = Date.now()
    const createdAt = new Date(nowMs).toISOString()
    const expiresAt = new Date(nowMs + workerEventTtlMs).toISOString()

    const outcome = store.transaction(() => {
      store.pruneExpiredEvents(createdAt)
      const id = input.id ?? randomUUID()
      const existing = store.getWorkerEvent(input.conversation, id)
      if (existing) {
        const same = existing.from_id === actor.id &&
          existing.type === input.type &&
          existing.thread_id === input.thread &&
          existing.payload_json === input.payloadJson &&
          existing.correlation_id === input.correlationId
        if (!same) throw fail(409, 'event_id_conflict', 'Event id already exists with different content or sender.')
        return { row: existing, created: false }
      }
      if (!store.threadExists(input.conversation, input.thread)) {
        if (!store.conversationExists(input.conversation)) throw fail(404, 'conversation_not_found', 'Conversation does not exist.')
        throw fail(404, 'thread_not_found', 'Thread does not exist.')
      }
      store.insertWorkerEvent({
        id,
        conversationId: input.conversation,
        threadId: input.thread,
        fromId: actor.id,
        type: input.type,
        payloadJson: input.payloadJson,
        correlationId: input.correlationId,
        createdAt,
        expiresAt,
      })
      const row = store.getWorkerEvent(input.conversation, id)
      store.insertAudit({
        actorType: 'agent',
        actorId: actor.id,
        action: 'worker_event.created',
        conversationId: input.conversation,
        messageId: id,
        kind: input.type,
        timestamp: createdAt,
        payloadHash: sha256Hex(input.payloadJson),
      })
      return { row, created: true }
    })

    const event = toWorkerEvent(outcome.row)
    info.extra = { conversation: input.conversation, event_id: event.id, seq: event.seq, type: input.type, created: outcome.created }
    // Worker events never occupy message seq, never wake WebSocket clients, and are pushed only after COMMIT.
    if (outcome.created) broadcastWorkerEvent(event)
    sendJson(res, 200, event)
    return { status: 200, code: 'ok' }
  }

  function handleGetWorkerEvents(url, encodedId, res, info) {
    const conversation = decodeConversation(encodedId)
    const params = url.searchParams
    allowedQuery(params, new Set(['after_event', 'limit', 'thread_id']))
    const threadId = normalizeThreadFilter(singleParam(params, 'thread_id'))
    const afterEvent = nonNegativeInteger(singleParam(params, 'after_event') ?? '0', 'invalid_after_event', 'after_event')
    const limit = pageLimit(singleParam(params, 'limit'))

    const nowIso = new Date().toISOString()
    const snapshot = store.transaction(() => {
      store.pruneExpiredEvents(nowIso)
      const rows = threadId === undefined
        ? store.listWorkerEvents(conversation, afterEvent, limit)
        : store.listWorkerEventsByThread(conversation, threadId, afterEvent, limit)
      const oldest = store.oldestEventSeq()
      const last = store.lastEventSeq()
      // Same cursor-based continuity rule as SSE; a gap is decided by whether event
      // afterEvent+1 is retained, not by the global oldest_event window alone.
      const nextRetained = afterEvent === 0 || afterEvent >= last ? null : store.nextRetainedEventSeq(afterEvent)
      const resyncRequired = eventStreamNeedsResync(afterEvent, last, nextRetained)
      return { rows, oldest, last, resyncRequired }
    })
    const items = snapshot.rows.map(toWorkerEvent)
    const nextEvent = items.length > 0 ? items[items.length - 1].seq : afterEvent
    info.extra = {
      conversation,
      after_event: afterEvent,
      returned: items.length,
      next_event: nextEvent,
      oldest_event: snapshot.oldest,
      last_event: snapshot.last,
      resync_required: snapshot.resyncRequired,
      ...(threadId !== undefined ? { thread: threadId } : {}),
    }
    sendJson(res, 200, {
      items,
      next_event: nextEvent,
      oldest_event: snapshot.oldest,
      last_event: snapshot.last,
      resync_required: snapshot.resyncRequired,
    })
    return { status: 200, code: 'ok' }
  }

  /* ----------------------------------------------------------- conversations */

  function handleListConversations(url, res, info) {
    const params = url.searchParams
    allowedQuery(params, new Set(['after', 'limit']))
    const afterRaw = singleParam(params, 'after')
    let after = ''
    if (afterRaw !== undefined) {
      // Validate: must match ID_PATTERN and pass DLP
      if (!ID_PATTERN.test(afterRaw) || hasHighConfidenceCredential(afterRaw)) {
        throw fail(400, 'invalid_after', 'Invalid after cursor.')
      }
      after = afterRaw
    }
    const limit = pageLimit(singleParam(params, 'limit'))
    const rows = store.listConversations(after, limit)
    const items = rows.map((row) => ({
      id: row.id,
      created_at: row.created_at,
      message_count: Number(row.message_count ?? 0),
      last_seq: row.last_seq !== null && row.last_seq !== undefined ? Number(row.last_seq) : null,
      last_message_at: row.last_message_at ?? null,
    }))
    const next = items.length > 0 ? items[items.length - 1].id : (after || null)
    info.extra = { after_validated: true, returned: items.length, next }
    sendJson(res, 200, { items, next })
    return { status: 200, code: 'ok' }
  }

  /* ------------------------------------------------------- static web console */

  const CONSOLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bus Console</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,sans-serif;background:#1a1a2e;color:#e0e0e0;display:flex;flex-direction:column;height:100vh}
header{background:#16213e;padding:8px 12px;display:flex;align-items:center;gap:8px;border-bottom:1px solid #0f3460;flex-shrink:0}
header label{font-size:13px;color:#a0a0c0;white-space:nowrap}
header input{border:1px solid #0f3460;background:#1a1a2e;color:#e0e0e0;padding:4px 8px;font-size:13px;width:320px}
header button{border:1px solid #0f3460;background:#0f3460;color:#e0e0e0;padding:4px 12px;font-size:13px;cursor:pointer}
header button:hover{background:#1a5276}
header .status{font-size:12px;color:#66bb6a;margin-left:auto}
main{flex:1;display:flex;overflow:hidden}
.panel{border-right:1px solid #0f3460;overflow-y:auto;padding:8px;flex-shrink:0}
.panel h3{font-size:13px;color:#a0a0c0;margin-bottom:6px;padding-bottom:4px;border-bottom:1px solid #0f3460}
.panel a{display:block;padding:4px 8px;font-size:12px;cursor:pointer;color:#82b1ff;text-decoration:none;border-radius:2px}
.panel a:hover,.panel a.active{background:#0f3460}
.panel .meta{font-size:11px;color:#888}
.content{flex:1;display:flex;flex-direction:column;overflow:hidden}
.toolbar{display:flex;gap:4px;padding:8px;border-bottom:1px solid #0f3460;flex-shrink:0;flex-wrap:wrap}
.toolbar button,.toolbar input,.toolbar select{border:1px solid #0f3460;background:#1a1a2e;color:#e0e0e0;padding:4px 8px;font-size:12px}
.toolbar button:hover{background:#0f3460}
.log{flex:1;overflow-y:auto;padding:8px;font-family:"Cascadia Code",Consolas,monospace;font-size:12px;white-space:pre-wrap;word-break:break-all}
.log .item{border-bottom:1px solid #222;padding:4px 0}
.log .from{color:#82b1ff}
.log .kind{color:#ffab40}
.log .meta{color:#888;font-size:11px}
.log .err{color:#ef5350}
.send-form{display:flex;gap:4px;padding:8px;border-top:1px solid #0f3460;flex-shrink:0}
.send-form input,.send-form textarea{border:1px solid #0f3460;background:#1a1a2e;color:#e0e0e0;padding:4px 8px;font-size:12px}
.send-form textarea{flex:1;resize:none;height:40px}
</style>
</head>
<body>
<header>
<label>Token:</label>
<input id=token type=password placeholder="sk-..." autocomplete=off>
<button id=btn-connect>Connect</button>
<span id=status></span>
</header>
<main>
<div class=panel id=conv-panel style=width:200px>
<h3>Conversations</h3>
<div id=conv-list></div>
</div>
<div class=content id=main-content>
<div class=toolbar id=toolbar style=display:none>
<select id=view-select>
<option value=messages>Messages</option>
<option value=events>Worker Events</option>
<option value=approvals>Approvals</option>
<option value=dead-letters>Dead Letters</option>
</select>
<button id=btn-refresh>Refresh</button>
<button id=btn-load-more>Load More</button>
<span id=cursor-info style="font-size:12px;color:#888;padding:4px"></span>
</div>
<div class=log id=log></div>
<div class=send-form id=send-form style=display:none>
<select id=send-kind><option value=command>command</option><option value=status>status</option><option value=result>result</option></select>
<textarea id=send-text placeholder="message text..."></textarea>
<button id=btn-send>Send</button>
</div>
<div class=send-form id=approval-decide-form style=display:none>
<select id=approval-action><option value=approved>Approve</option><option value=rejected>Reject</option></select>
<input id=approval-note placeholder="note (optional)" style="width:200px">
<button id=btn-approval-decide>Submit</button>
</div>
</div>
</main>
<script src="/console/app.js"></script>
</body>
</html>`

  const CONSOLE_APP_JS = `(function(){
"use strict";
var token="";
var baseUrl="";
var activeConv=null;
var cursor={messages:0,events:0,approvals:0,deadLetters:0};
var currentView="messages";
var selectedApprovalId=null;

function el(id){return document.getElementById(id);}
function show(id,v){el(id).style.display=v?"":"none";}
function txt(id,v){var e=el(id);if(e)e.textContent=v;}
function val(id,v){var e=el(id);if(arguments.length>1)e.value=v;else return e?e.value:"";}

function api(path,opts){
  opts=opts||{};
  var h={"Authorization":"Bearer "+token};
  if(opts.body){h["Content-Type"]="application/json";}
  return fetch(baseUrl+path,{method:opts.method||"GET",headers:h,body:opts.body||undefined});
}

function setStatus(msg,isErr){
  var s=el("status");
  s.textContent=msg;
  s.style.color=isErr?"#ef5350":"#66bb6a";
}

function esc(s){
  if(typeof s!=="string")return String(s??"");
  return s;
}

function renderError(err){
  var d=document.createElement("div");
  d.className="item err";
  d.textContent="Error: "+(err.message||err.code||String(err));
  return d;
}

function renderMsg(m){
  var d=document.createElement("div");
  d.className="item";
  var s="["+m.seq+"] ";
  if(m.from){s+=m.from.type+":"+m.from.id+" ";}
  s+=m.kind;
  if(m.thread!==m.id){s+=" (thread:"+m.thread+")";}
  var h=document.createElement("span");
  h.className="from";
  h.textContent=s;
  d.appendChild(h);
  d.appendChild(document.createTextNode(" "));
  var p=document.createElement("span");
  p.className="text";
  p.textContent=(m.payload&&m.payload.text)?m.payload.text:JSON.stringify(m.payload);
  d.appendChild(p);
  var meta=document.createElement("span");
  meta.className="meta";
  meta.textContent=" "+m.id.substring(0,8)+" "+m.created_at;
  d.appendChild(meta);
  return d;
}

function renderEvent(ev){
  var d=document.createElement("div");
  d.className="item";
  var s="["+ev.seq+"] "+ev.type+" by agent:"+ev.from.id;
  var h=document.createElement("span");
  h.className="from";
  h.textContent=s;
  d.appendChild(h);
  d.appendChild(document.createTextNode(" "));
  var p=document.createElement("span");
  p.textContent=JSON.stringify(ev.payload);
  d.appendChild(p);
  var meta=document.createElement("span");
  meta.className="meta";
  meta.textContent=" "+ev.id.substring(0,8)+" "+ev.created_at;
  d.appendChild(meta);
  return d;
}

function renderApproval(a){
  var d=document.createElement("div");
  d.className="item";
  var h=document.createElement("span");
  h.className="from";
  h.textContent="#"+a.approval_no+" ["+a.status+"] "+a.summary;
  d.appendChild(h);
  if(a.action){
    var act=document.createElement("pre");
    act.className="meta";
    var at="";
    try{at=JSON.stringify(a.action,null,2);}catch(e){at=String(a.action);}
    if(at.length>4000)at=at.slice(0,4000)+"…[truncated]";
    act.textContent=at;
    act.style.whiteSpace="pre-wrap";
    d.appendChild(act);
  }
  var meta=document.createElement("span");
  meta.className="meta";
  meta.textContent=" id:"+a.id.substring(0,12)+" by:"+a.requester.id+" ver:"+a.version;
  d.appendChild(meta);
  if(a.status==="pending"){
    var btns=document.createElement("span");
    var appr=document.createElement("button");
    appr.textContent="Approve";
    appr.onclick=function(){decideApproval(a.id,"approved");};
    btns.appendChild(appr);
    var rej=document.createElement("button");
    rej.textContent="Reject";
    rej.onclick=function(){decideApproval(a.id,"rejected");};
    btns.appendChild(rej);
    var can=document.createElement("button");
    can.textContent="Cancel";
    can.onclick=function(){cancelApproval(a.id);};
    btns.appendChild(can);
    d.appendChild(btns);
  }
  return d;
}

function renderDeadLetter(dl){
  var d=document.createElement("div");
  d.className="item";
  var h=document.createElement("span");
  h.className="kind";
  h.textContent="DL#"+dl.dead_letter_id+" ["+dl.kind+"] "+dl.reason;
  d.appendChild(h);
  d.appendChild(document.createTextNode(" "));
  var p=document.createElement("span");
  p.textContent=(dl.payload&&dl.payload.text)?dl.payload.text:JSON.stringify(dl.payload);
  d.appendChild(p);
  var meta=document.createElement("span");
  meta.className="meta";
  meta.textContent=" conv:"+dl.conversation+" "+(dl.replayed_at?"replayed":"unreplayed")+" "+dl.created_at;
  d.appendChild(meta);
  if(!dl.replayed_at){
    var rep=document.createElement("button");
    rep.textContent="Replay";
    rep.onclick=function(){replayDeadLetter(dl.dead_letter_id);};
    d.appendChild(rep);
  }
  return d;
}

function clearLog(){el("log").innerHTML="";}
function appendToLog(node){var log=el("log");log.appendChild(node);log.scrollTop=log.scrollHeight;}

async function loadConversations(){
  try{
    var r=await api("/v1/conversations?limit=200");
    if(!r.ok){throw new Error("HTTP "+r.status);}
    var data=await r.json();
    var list=el("conv-list");
    list.innerHTML="";
    for(var i=0;i<data.items.length;i++){
      var c=data.items[i];
      var a=document.createElement("a");
      a.textContent=c.id;
      a.title="#msg:"+c.message_count+" last_seq:"+(c.last_seq??"none");
      a.onclick=(function(cid){return function(){selectConversation(cid);};})(c.id);
      if(c.id===activeConv)a.className="active";
      list.appendChild(a);
    }
  }catch(e){setStatus("Failed to load conversations: "+e.message,true);}
}

async function selectConversation(cid){
  activeConv=cid;
  cursor={messages:0,events:0,approvals:0,deadLetters:0};
  loadConversations();
  show("toolbar",true);
  show("send-form",currentView==="messages");
  clearLog();
  loadView();
}

async function loadView(){
  var v=val("view-select");
  currentView=v;
  show("send-form",v==="messages"&&!!activeConv);
  show("approval-decide-form",false);
  clearLog();
  if(v==="messages")await loadMessages();
  else if(v==="events")await loadEvents();
  else if(v==="approvals")await loadApprovals();
  else if(v==="dead-letters")await loadDeadLetters();
}

async function loadMessages(loadMore){
  if(!activeConv)return;
  try{
    var after=loadMore?cursor.messages:0;
    var r=await api("/v1/conversations/"+encodeURIComponent(activeConv)+"/messages?after_seq="+after+"&limit=50");
    if(!r.ok){throw new Error("HTTP "+r.status);}
    var data=await r.json();
    for(var i=0;i<data.items.length;i++){appendToLog(renderMsg(data.items[i]));}
    cursor.messages=data.next_seq;
    txt("cursor-info","head_seq:"+data.head_seq+" cursor:"+data.next_seq);
  }catch(e){appendToLog(renderError(e));}
}

async function loadEvents(loadMore){
  if(!activeConv)return;
  try{
    var after=loadMore?cursor.events:0;
    var r=await api("/v1/conversations/"+encodeURIComponent(activeConv)+"/events?after_event="+after+"&limit=50");
    if(!r.ok){throw new Error("HTTP "+r.status);}
    var data=await r.json();
    for(var i=0;i<data.items.length;i++){appendToLog(renderEvent(data.items[i]));}
    if(data.resync_required){
      appendToLog(renderError(new Error("Event retention gap: resync_required (oldest_event="+(data.oldest_event==null?"null":data.oldest_event)+", last_event="+data.last_event+"). Some events are no longer retained; the cursor jumps to last_event.")));
      cursor.events=(data.last_event==null?0:data.last_event);
      txt("cursor-info","RESYNC_REQUIRED last_event:"+data.last_event+" cursor:"+cursor.events);
    }else{
      cursor.events=data.next_event;
      txt("cursor-info","last_event:"+data.last_event+" cursor:"+data.next_event);
    }
  }catch(e){appendToLog(renderError(e));}
}

async function loadApprovals(loadMore){
  if(!activeConv)return;
  try{
    var after=loadMore?cursor.approvals:0;
    var r=await api("/v1/approvals?conversation="+encodeURIComponent(activeConv)+"&after="+after+"&limit=50");
    if(!r.ok){throw new Error("HTTP "+r.status);}
    var data=await r.json();
    for(var i=0;i<data.items.length;i++){appendToLog(renderApproval(data.items[i]));}
    cursor.approvals=data.next;
    txt("cursor-info","next:"+data.next);
  }catch(e){appendToLog(renderError(e));}
}

async function loadDeadLetters(loadMore){
  try{
    var after=loadMore?cursor.deadLetters:0;
    var r=await api("/v1/dead-letters?after="+after+"&limit=50");
    if(!r.ok){throw new Error("HTTP "+r.status);}
    var data=await r.json();
    for(var i=0;i<data.items.length;i++){appendToLog(renderDeadLetter(data.items[i]));}
    cursor.deadLetters=data.next;
    txt("cursor-info","next:"+data.next);
  }catch(e){appendToLog(renderError(e));}
}

async function sendMessage(){
  var text=val("send-text").trim();
  if(!text||!activeConv)return;
  try{
    var body={conversation:activeConv,kind:val("send-kind"),payload:{text:text}};
    var r=await api("/v1/messages",{method:"POST",body:JSON.stringify(body)});
    if(!r.ok){
      var err=await r.json().catch(function(){return{};});
      throw new Error((err.error&&err.error.message)||"HTTP "+r.status);
    }
    val("send-text","");
    await loadMessages();
  }catch(e){appendToLog(renderError(e));}
}

async function decideApproval(id,decision){
  var note=val("approval-note").trim()||null;
  try{
    var body={decision:decision};
    if(note)body.note=note;
    var r=await api("/v1/approvals/"+encodeURIComponent(id)+"/decide",{method:"POST",body:JSON.stringify(body)});
    if(!r.ok){
      var err=await r.json().catch(function(){return{};});
      throw new Error((err.error&&err.error.message)||"HTTP "+r.status);
    }
    await loadApprovals();
  }catch(e){appendToLog(renderError(e));}
}

async function cancelApproval(id){
  try{
    var r=await api("/v1/approvals/"+encodeURIComponent(id)+"/cancel",{method:"POST"});
    if(!r.ok){
      var err=await r.json().catch(function(){return{};});
      throw new Error((err.error&&err.error.message)||"HTTP "+r.status);
    }
    await loadApprovals();
  }catch(e){appendToLog(renderError(e));}
}

async function replayDeadLetter(id){
  try{
    var r=await api("/v1/dead-letters/"+id+"/replay",{method:"POST"});
    if(!r.ok){
      var err=await r.json().catch(function(){return{};});
      throw new Error((err.error&&err.error.message)||"HTTP "+r.status);
    }
    await loadDeadLetters();
  }catch(e){appendToLog(renderError(e));}
}

function connect(){
  token=val("token").trim();
  if(!token){setStatus("Enter a token",true);return;}
  try{sessionStorage.setItem("lsb_token",token);}catch(e){}
  baseUrl=window.location.origin;
  setStatus("Connected",false);
  loadConversations();
}

function init(){
  try{
    var stored=sessionStorage.getItem("lsb_token");
    if(stored){val("token",stored);token=stored;baseUrl=window.location.origin;setStatus("Restored",false);loadConversations();}
  }catch(e){}
  el("btn-connect").onclick=connect;
  el("view-select").onchange=loadView;
  el("btn-refresh").onclick=function(){cursor={messages:0,events:0,approvals:0,deadLetters:0};clearLog();loadView();};
  el("btn-load-more").onclick=function(){loadViewLoadMore();};
  el("btn-send").onclick=sendMessage;
}

function loadViewLoadMore(){
  var v=currentView;
  if(v==="messages")loadMessages(true);
  else if(v==="events")loadEvents(true);
  else if(v==="approvals")loadApprovals(true);
  else if(v==="dead-letters")loadDeadLetters(true);
}

if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",init);}else{init();}
})();`

  function readConsoleAppJs() {
    return CONSOLE_APP_JS
  }

  function serveConsoleHtml(req, res) {
    const body = CONSOLE_HTML
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    })
    res.end(body)
  }

  /* -------------------------------------------------------------- dead letters */

  function handleListDeadLetters(url, res, info) {
    const params = url.searchParams
    allowedQuery(params, new Set(['after', 'limit']))
    const afterId = nonNegativeInteger(singleParam(params, 'after') ?? '0', 'invalid_after', 'after')
    const limit = pageLimit(singleParam(params, 'limit'))
    const items = store.listDeadLetters(afterId, limit).map(toDeadLetterItem)
    const next = items.length > 0 ? items[items.length - 1].dead_letter_id : afterId
    info.extra = { after: afterId, returned: items.length, next }
    sendJson(res, 200, { items, next })
    return { status: 200, code: 'ok' }
  }

  function handleReplayDeadLetter(req, res, actor, encodedId, info) {
    // No request body is defined for replay; drain any bytes so keep-alive connections stay reusable.
    req.resume()
    if (actor.kind !== 'human') throw fail(403, 'forbidden_role', 'Only a human principal may replay dead letters.')
    if (!/^[1-9]\d*$/.test(encodedId)) throw fail(400, 'invalid_dead_letter_id', 'Invalid dead letter id.')
    const deadLetterId = Number(encodedId)
    if (!Number.isSafeInteger(deadLetterId)) throw fail(400, 'invalid_dead_letter_id', 'Invalid dead letter id.')
    const nowIso = new Date().toISOString()

    const outcome = store.transaction(() => {
      const letter = store.getDeadLetterById(deadLetterId)
      if (!letter) throw fail(404, 'dead_letter_not_found', 'Dead letter does not exist.')
      if (!KINDS.has(letter.kind)) {
        throw fail(409, 'kind_not_replayable', 'This dead letter kind is still unknown and cannot be replayed.')
      }
      // Replay preserves the original sender; normal kind authorization applies to that sender.
      if (!ALLOWED_KINDS[letter.from_type] || !ALLOWED_KINDS[letter.from_type].has(letter.kind)) {
        throw fail(403, 'forbidden_kind', 'The original sender may not send this kind of message.')
      }
      const payload = letter.payload_json === null ? null : JSON.parse(letter.payload_json)
      const text = payload && typeof payload.text === 'string' ? payload.text : ''
      if (text.length === 0) throw fail(400, 'invalid_payload', 'The dead letter payload is not replayable.')
      if (hasHighConfidenceCredential(text, letter.correlation_id, letter.message_id, letter.conversation_id, letter.thread_id, letter.kind)) {
        throw fail(422, 'dlp_rejected', 'Message rejected by content policy.')
      }
      const input = {
        id: letter.message_id,
        conversation: letter.conversation_id,
        thread: letter.thread_id ?? null,
        kind: letter.kind,
        text,
        correlationId: letter.correlation_id ?? null,
      }
      const written = writeMessageInTx({ kind: letter.from_type, id: letter.from_id }, input, nowIso, { replayDeadLetterId: letter.id })
      if (!letter.replayed_at) {
        store.markDeadLetterReplayed(letter.id, nowIso)
        store.insertAudit({
          actorType: 'human',
          actorId: actor.id,
          action: 'dead_letter.replayed',
          conversationId: letter.conversation_id,
          messageId: letter.message_id,
          kind: letter.kind,
          timestamp: nowIso,
          payloadHash: letter.payload_json === null ? null : sha256Hex(letter.payload_json),
        })
      }
      return { row: written.row, created: written.created }
    })

    const envelope = toEnvelope(outcome.row)
    info.extra = {
      conversation: envelope.conversation,
      message_id: envelope.id,
      seq: envelope.seq,
      kind: envelope.kind,
      created: outcome.created,
      replay: true,
    }
    if (outcome.created) {
      broadcastWake({ type: 'wake', conversation_id: envelope.conversation, seq: envelope.seq, message_id: envelope.id })
    }
    sendJson(res, 200, envelope)
    return { status: 200, code: 'ok' }
  }

  /* -------------------------------------------------------------- approvals */

  function handleListApprovals(url, res, info) {
    const params = url.searchParams
    allowedQuery(params, new Set(['status', 'conversation', 'thread', 'after', 'limit']))
    const status = singleParam(params, 'status')
    if (status !== undefined && !APPROVAL_STATUSES.has(status)) throw fail(400, 'invalid_status', 'Unsupported approval status.')
    const conversationRaw = singleParam(params, 'conversation')
    let conversationId = null
    if (conversationRaw !== undefined) {
      if (!ID_PATTERN.test(conversationRaw) || hasHighConfidenceCredential(conversationRaw)) {
        throw fail(400, 'invalid_conversation', 'Invalid conversation id.')
      }
      conversationId = conversationRaw
    }
    const threadId = normalizeThreadFilter(singleParam(params, 'thread')) ?? null
    const afterApprovalNo = nonNegativeInteger(singleParam(params, 'after') ?? '0', 'invalid_after', 'after')
    const limit = pageLimit(singleParam(params, 'limit'))
    const nowIso = new Date().toISOString()
    // Lazy expiry runs in the same transaction as the read (CAS + system audit, never duplicated).
    let expiredRows = []
    const rows = store.transaction(() => {
      expiredRows = store.expireDueApprovals(nowIso)
      return store.listApprovals({ status: status ?? null, conversationId, threadId, afterApprovalNo, limit })
    })
    // Broadcast only after COMMIT. Rows are exactly the pending→expired CAS winners of this transaction.
    broadcastApprovalRows(expiredRows)
    const items = rows.map(toApproval)
    const next = items.length > 0 ? items[items.length - 1].approval_no : afterApprovalNo
    info.extra = {
      after: afterApprovalNo,
      returned: items.length,
      next,
      ...(status !== undefined ? { approval_status: status } : {}),
      ...(conversationId !== null ? { conversation: conversationId } : {}),
      ...(threadId !== null ? { thread: threadId } : {}),
    }
    sendJson(res, 200, { items, next })
    return { status: 200, code: 'ok' }
  }

  async function handlePostApproval(req, res, actor, info) {
    const body = await readJsonRequest(req)
    const input = normalizeApprovalRequest(body, { defaultTtlMs: approvalDefaultTtlMs, maxTtlMs: approvalMaxTtlMs })
    if (hasHighConfidenceCredential(input.summary, input.actionJson, input.correlationId, input.id, input.conversation, input.thread)) {
      throw fail(422, 'dlp_rejected', 'Request rejected by content policy.')
    }
    const id = input.id ?? `ap_${randomUUID()}`
    const nowMs = Date.now()
    const createdAt = new Date(nowMs).toISOString()
    const expiresAt = new Date(nowMs + input.ttlMs).toISOString()

    const outcome = store.transaction(() => {
      // Lazy expiry runs before the idempotency lookup too: a repeat of an expired
      // approval must observe (and commit) its current `expired` state, exactly like
      // list/get/decide/cancel do.
      const expiredRows = store.expireDueApprovals(createdAt)
      const existing = store.getApprovalById(id)
      if (existing) {
        const same = existing.requester_id === actor.id &&
          existing.conversation_id === input.conversation &&
          existing.thread_id === input.thread &&
          existing.summary === input.summary &&
          (existing.action_json ?? null) === input.actionJson &&
          (existing.correlation_id ?? null) === input.correlationId
        // ttl_seconds is intentionally NOT part of the idempotency comparison: the original
        // approval and its original expiry stand. Returns the existing approval in its current state.
        if (!same) throw fail(409, 'approval_id_conflict', 'Approval id already exists with different content or requester.')
        return { row: existing, created: false, expiredRows }
      }
      if (!store.threadExists(input.conversation, input.thread)) {
        if (!store.conversationExists(input.conversation)) throw fail(404, 'conversation_not_found', 'Conversation does not exist.')
        throw fail(404, 'thread_not_found', 'Thread does not exist.')
      }
      store.insertApproval({
        id,
        conversationId: input.conversation,
        threadId: input.thread,
        requesterId: actor.id,
        summary: input.summary,
        actionJson: input.actionJson,
        correlationId: input.correlationId,
        expiresAt,
        createdAt,
        updatedAt: createdAt,
      })
      const actionObject = input.actionJson === null ? null : JSON.parse(input.actionJson)
      store.insertAudit({
        actorType: 'agent',
        actorId: actor.id,
        action: 'approval.requested',
        conversationId: input.conversation,
        messageId: id,
        kind: 'pending',
        timestamp: createdAt,
        payloadHash: sha256Hex(canonicalJson({ action: actionObject, summary: input.summary })),
      })
      return { row: store.getApprovalById(id), created: true, expiredRows }
    })

    const approval = toApproval(outcome.row)
    info.extra = {
      conversation: approval.conversation,
      approval_id: approval.id,
      approval_no: approval.approval_no,
      approval_status: approval.status,
      version: approval.version,
      created: outcome.created,
    }
    // S7: broadcasts happen only after COMMIT, in transition order: lazy-expiry winners from
    // this transaction first, then `requested` for a newly created approval. An idempotent
    // replay broadcasts only expiries that this transaction actually committed, never requested.
    broadcastApprovalRows(outcome.expiredRows)
    if (outcome.created) broadcastApprovalRow(outcome.row)
    sendJson(res, 200, approval)
    return { status: 200, code: 'ok' }
  }

  function handleGetApproval(res, approvalId, info) {
    const nowIso = new Date().toISOString()
    let expiredRows = []
    const row = store.transaction(() => {
      expiredRows = store.expireDueApprovals(nowIso)
      return store.getApprovalById(approvalId)
    })
    // Committed expiries are broadcast even when the requested id itself is absent (404 below).
    broadcastApprovalRows(expiredRows)
    if (!row) throw fail(404, 'approval_not_found', 'Approval does not exist.')
    const approval = toApproval(row)
    info.extra = { approval_id: approval.id, approval_no: approval.approval_no, approval_status: approval.status, version: approval.version }
    sendJson(res, 200, approval)
    return { status: 200, code: 'ok' }
  }

  /**
   * Shared approval-decision semantics for REST POST …/decide and WS approval_response.
   * Throws HttpError with exactly the REST codes; returns the updated/idempotent approval.
   */
  function decideApprovalRequest(actor, approvalId, rawBody) {
    // Defense in depth for WS (REST dispatch also rejects non-humans before reading the body).
    if (actor.kind !== 'human') throw fail(403, 'forbidden_role', 'Only a human principal may decide approvals.')
    const input = normalizeDecisionRequest(rawBody)
    if (hasHighConfidenceCredential(input.note)) throw fail(422, 'dlp_rejected', 'Request rejected by content policy.')
    const nowIso = new Date().toISOString()
    let expiredRows = []
    const outcome = store.transaction(() => {
      expiredRows = store.expireDueApprovals(nowIso)
      const row = store.getApprovalById(approvalId)
      if (!row) return { kind: 'not_found' }
      if (row.status === 'expired') return { kind: 'expired', row }
      if (row.status === 'pending') {
        const changes = store.decideApproval({
          id: approvalId,
          expectedVersion: Number(row.version),
          status: input.decision,
          decidedAt: nowIso,
          decidedBy: actor.id,
          note: input.note,
          updatedAt: nowIso,
        })
        if (changes !== 1) return { kind: 'not_pending', row: store.getApprovalById(approvalId) }
        store.insertAudit({
          actorType: 'human',
          actorId: actor.id,
          action: 'approval.decided',
          conversationId: row.conversation_id,
          messageId: row.id,
          kind: input.decision,
          timestamp: nowIso,
          payloadHash: sha256Hex(canonicalJson({ decision: input.decision, note: input.note })),
        })
        return { kind: 'decided', row: store.getApprovalById(approvalId) }
      }
      // Idempotent repeat: the same human, same decision and same note returns the stored object.
      if ((row.status === 'approved' || row.status === 'rejected') &&
        row.status === input.decision &&
        row.decided_by === actor.id &&
        (row.decision_note ?? null) === input.note) {
        return { kind: 'idempotent', row }
      }
      return { kind: 'not_pending', row }
    })
    // Broadcast only after COMMIT: lazy-expiry CAS winners first (approval_no order), then the
    // approved/rejected transition if this request won the pending CAS. This happens before
    // throwing post-commit errors (approval_expired / approval_not_pending / approval_not_found)
    // so observers still receive expiries that were committed by this transaction. Idempotent
    // repeats, conflicts and not-found outcomes never announce the target itself.
    broadcastApprovalRows(expiredRows)
    if (outcome.kind === 'decided') broadcastApprovalRow(outcome.row)
    if (outcome.kind === 'not_found') throw fail(404, 'approval_not_found', 'Approval does not exist.')
    if (outcome.kind === 'expired') throw fail(409, 'approval_expired', 'Approval has expired.')
    if (outcome.kind === 'not_pending') throw fail(409, 'approval_not_pending', 'Approval is not pending.')
    const approval = toApproval(outcome.row)
    return { approval, input, transitioned: outcome.kind === 'decided' }
  }

  async function handleDecideApproval(req, res, actor, approvalId, info) {
    const body = await readJsonRequest(req)
    const result = decideApprovalRequest(actor, approvalId, body)
    const approval = result.approval
    info.extra = {
      approval_id: approval.id,
      approval_no: approval.approval_no,
      approval_status: approval.status,
      version: approval.version,
      decision: result.input.decision,
      transitioned: result.transitioned,
    }
    sendJson(res, 200, approval)
    return { status: 200, code: 'ok' }
  }

  /**
   * Shared cancel semantics for REST POST …/cancel and WS cancel_approval.
   * Throws HttpError with exactly the REST codes; returns the cancelled/idempotent approval.
   */
  function cancelApprovalRequest(actor, approvalId, rawBody) {
    const input = normalizeCancelRequest(rawBody)
    if (hasHighConfidenceCredential(input.reason)) throw fail(422, 'dlp_rejected', 'Request rejected by content policy.')
    const nowIso = new Date().toISOString()
    let expiredRows = []
    const outcome = store.transaction(() => {
      expiredRows = store.expireDueApprovals(nowIso)
      const row = store.getApprovalById(approvalId)
      if (!row) return { kind: 'not_found' }
      const authorized = actor.kind === 'human' || row.requester_id === actor.id
      if (!authorized) return { kind: 'forbidden' }
      if (row.status === 'cancelled') {
        return row.cancelled_by === actor.id ? { kind: 'idempotent', row } : { kind: 'not_pending', row }
      }
      if (row.status !== 'pending') return { kind: 'not_pending', row }
      const changes = store.cancelApproval({
        id: approvalId,
        expectedVersion: Number(row.version),
        cancelledAt: nowIso,
        cancelledBy: actor.id,
        reason: input.reason,
        updatedAt: nowIso,
      })
      if (changes !== 1) return { kind: 'not_pending', row: store.getApprovalById(approvalId) }
      store.insertAudit({
        actorType: actor.kind,
        actorId: actor.id,
        action: 'approval.cancelled',
        conversationId: row.conversation_id,
        messageId: row.id,
        kind: 'cancelled',
        timestamp: nowIso,
        payloadHash: sha256Hex(canonicalJson({ reason: input.reason })),
      })
      return { kind: 'cancelled', row: store.getApprovalById(approvalId) }
    })
    // Broadcast only after COMMIT: lazy-expiry CAS winners first, then the cancelled
    // transition if this request actually changed the target. Runs before post-commit error
    // outcomes (not_found / forbidden / not_pending) so committed expiries are never lost.
    broadcastApprovalRows(expiredRows)
    if (outcome.kind === 'cancelled') broadcastApprovalRow(outcome.row)
    if (outcome.kind === 'not_found') throw fail(404, 'approval_not_found', 'Approval does not exist.')
    if (outcome.kind === 'forbidden') throw fail(403, 'forbidden_role', 'Only a human or the requesting agent may cancel this approval.')
    if (outcome.kind === 'not_pending') throw fail(409, 'approval_not_pending', 'Approval is not pending.')
    const approval = toApproval(outcome.row)
    return { approval, input, transitioned: outcome.kind === 'cancelled' }
  }

  async function handleCancelApproval(req, res, actor, approvalId, info) {
    const body = await readOptionalJsonRequest(req)
    const result = cancelApprovalRequest(actor, approvalId, body)
    const approval = result.approval
    info.extra = {
      approval_id: approval.id,
      approval_no: approval.approval_no,
      approval_status: approval.status,
      version: approval.version,
      transitioned: result.transitioned,
    }
    sendJson(res, 200, approval)
    return { status: 200, code: 'ok' }
  }

  /* ---------------------------------------------------------------- dispatch */

  async function dispatch(req, res, info) {
    const hostHeader = checkHost(req.headers.host)
    checkOrigin(req.headers.origin, hostHeader)
    let url
    try {
      url = new URL(typeof req.url === 'string' ? req.url : '/', `http://${hostHeader}`)
    } catch {
      throw fail(400, 'invalid_request', 'Malformed request target.')
    }
    const pathname = url.pathname

    if (pathname === '/healthz') {
      info.route = '/healthz'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      sendJson(res, 200, { ok: true })
      return { status: 200, code: 'ok' }
    }

    if (pathname === '/metrics') {
      info.route = '/metrics'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return handleMetrics(res)
    }

    if (pathname === '/v1/messages') {
      info.route = '/v1/messages'
      if (req.method !== 'POST') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'POST' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return await handlePostMessage(req, res, actor, info)
    }

    if (pathname === '/v1/worker-events') {
      info.route = '/v1/worker-events'
      if (req.method !== 'POST') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'POST' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      if (actor.kind !== 'agent') throw fail(403, 'forbidden_role', 'Only an agent principal may write worker events.')
      return await handlePostWorkerEvent(req, res, actor, info)
    }

    if (pathname === '/v1/events') {
      info.route = '/v1/events'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return handleSse(req, res, url, actor, info)
    }

    if (pathname === '/v1/dead-letters') {
      info.route = '/v1/dead-letters'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return handleListDeadLetters(url, res, info)
    }

    let matched = /^\/v1\/dead-letters\/([^/]+)\/replay$/.exec(pathname)
    if (matched) {
      info.route = '/v1/dead-letters/:id/replay'
      if (req.method !== 'POST') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'POST' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return handleReplayDeadLetter(req, res, actor, matched[1], info)
    }

    if (pathname === '/v1/approvals') {
      info.route = '/v1/approvals'
      if (req.method === 'GET') {
        const actor = authenticate(req)
        info.actor = `${actor.kind}:${actor.id}`
        return handleListApprovals(url, res, info)
      }
      if (req.method === 'POST') {
        const actor = authenticate(req)
        info.actor = `${actor.kind}:${actor.id}`
        if (actor.kind !== 'agent') throw fail(403, 'forbidden_role', 'Only an agent principal may request approvals.')
        return await handlePostApproval(req, res, actor, info)
      }
      throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET, POST' })
    }

    matched = /^\/v1\/approvals\/([^/]+)\/decide$/.exec(pathname)
    if (matched) {
      info.route = '/v1/approvals/:id/decide'
      if (req.method !== 'POST') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'POST' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      if (actor.kind !== 'human') throw fail(403, 'forbidden_role', 'Only a human principal may decide approvals.')
      const approvalId = decodeApprovalId(matched[1])
      return await handleDecideApproval(req, res, actor, approvalId, info)
    }

    matched = /^\/v1\/approvals\/([^/]+)\/cancel$/.exec(pathname)
    if (matched) {
      info.route = '/v1/approvals/:id/cancel'
      if (req.method !== 'POST') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'POST' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      const approvalId = decodeApprovalId(matched[1])
      return await handleCancelApproval(req, res, actor, approvalId, info)
    }

    matched = /^\/v1\/approvals\/([^/]+)$/.exec(pathname)
    if (matched) {
      info.route = '/v1/approvals/:id'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      const approvalId = decodeApprovalId(matched[1])
      return handleGetApproval(res, approvalId, info)
    }

    if (pathname === '/v1/conversations') {
      info.route = '/v1/conversations'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return handleListConversations(url, res, info)
    }

    matched = /^\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname)
    if (matched) {
      info.route = '/v1/conversations/:id/messages'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return handleGetMessages(url, matched[1], res, info)
    }

    matched = /^\/v1\/conversations\/([^/]+)\/events$/.exec(pathname)
    if (matched) {
      info.route = '/v1/conversations/:id/events'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const actor = authenticate(req)
      info.actor = `${actor.kind}:${actor.id}`
      return handleGetWorkerEvents(url, matched[1], res, info)
    }

    if (pathname === '/console') {
      info.route = '/console'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      serveConsoleHtml(req, res)
      return { status: 200, code: 'ok' }
    }
    if (pathname === '/console/app.js') {
      info.route = '/console/app.js'
      if (req.method !== 'GET') throw fail(405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET' })
      const body = readConsoleAppJs()
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      })
      res.end(body)
      return { status: 200, code: 'ok' }
    }

    throw fail(404, 'not_found', 'Not found.')
  }

  async function handle(req, res) {
    const startedAt = process.hrtime.bigint()
    const info = { route: 'other' }
    let status = 500
    let code = 'internal_error'
    try {
      const result = await dispatch(req, res, info)
      status = result.status
      code = result.code
    } catch (caught) {
      const known = caught instanceof HttpError
      const failure = known ? caught : fail(500, 'internal_error', 'Internal server error.')
      status = failure.status
      code = failure.code
      if (!known) writeLog({ ts: new Date().toISOString(), event: 'internal_error', error_code: safeErrorCode(caught) })
      if (!res.headersSent && !res.writableEnded) {
        try { sendJson(res, failure.status, { error: { code: failure.code, message: failure.message } }, failure.headers) } catch { try { res.destroy() } catch { /* ignore */ } }
      } else {
        try { res.destroy() } catch { /* ignore */ }
      }
    } finally {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6
      // Metrics: bounded cardinality only — route templates come from the finite set assigned
      // by dispatch, methods are folded into a small vocabulary, status becomes a class (2xx…).
      const metricRoute = typeof info.route === 'string' ? info.route : 'other'
      const metricKey = `${metricRoute}\u0000${metricMethod(req.method)}\u0000${metricStatusClass(status)}`
      requestCounters.set(metricKey, (requestCounters.get(metricKey) ?? 0) + 1)
      writeLog({
        ts: new Date().toISOString(),
        event: 'request',
        method: typeof req.method === 'string' ? req.method : 'OTHER',
        route: info.route,
        status,
        code,
        duration_ms: Math.round(durationMs * 1000) / 1000,
        ...(info.actor ? { actor: info.actor } : {}),
        ...(info.extra ?? {}),
      })
    }
  }

  const server = http.createServer((req, res) => {
    // Client aborts/resets must never crash the process; readBody attaches its own handlers as well.
    req.on('error', () => {})
    res.on('error', () => {})
    void handle(req, res)
  })

  server.on('clientError', (_error, socket) => {
    // Never log raw parser errors: malformed requests may contain arbitrary bytes.
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      else socket.destroy()
    } catch { /* ignore */ }
  })

  function rejectUpgrade(socket, error) {
    if (socket.destroyed) return
    try {
      const body = JSON.stringify({ error: { code: error.code, message: error.message } })
      const reason = STATUS_TEXT[error.status] ?? 'Error'
      const extra = Object.entries(error.headers ?? {}).map(([key, value]) => `${key}: ${value}\r\n`).join('')
      socket.end(
        `HTTP/1.1 ${error.status} ${reason}\r\n` +
        'Connection: close\r\n' +
        'Content-Type: application/json; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Cache-Control: no-store\r\n' +
        'X-Content-Type-Options: nosniff\r\n' +
        extra + '\r\n' + body,
      )
    } catch {
      try { socket.destroy() } catch { /* ignore */ }
    }
  }

  /* ------------------------------------------------- WS control requests (S4) */

  function wsSendJson(ws, payload) {
    if (ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  /** Build an error response frame. request_id is echoed only when it was a valid id. */
  function wsErrorFrame(requestId, code, message) {
    return requestId === undefined
      ? { type: 'response', ok: false, error: { code, message } }
      : { type: 'response', request_id: requestId, ok: false, error: { code, message } }
  }

  function wsSuccessFrame(requestId, result) {
    return { type: 'response', request_id: requestId, ok: true, result }
  }

  /** Map any client-supplied type to a finite log vocabulary; raw unknown strings are never logged. */
  function wsLogType(type) {
    return typeof type === 'string' && (WS_CONTROL_TYPES.has(type) || type === 'cancel_task') ? type : 'other'
  }

  /** Metadata-only WS request log: no request_id, frame text, tokens, bodies, notes or summaries. */
  function wsLogRequest(actor, type, ok, code) {
    writeLog({ ts: new Date().toISOString(), event: 'ws_request', actor: `${actor.kind}:${actor.id}`, type: wsLogType(type), ok, code })
  }

  function wsByteLength(data) {
    if (typeof data === 'string') return Buffer.byteLength(data, 'utf8')
    if (Buffer.isBuffer(data)) return data.length
    if (Array.isArray(data)) return data.reduce((total, chunk) => total + (Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))), 0)
    if (data instanceof ArrayBuffer) return data.byteLength
    if (ArrayBuffer.isView(data)) return data.byteLength
    return Buffer.byteLength(String(data ?? ''), 'utf8')
  }

  function wsDecodeText(data) {
    if (typeof data === 'string') return data
    if (Buffer.isBuffer(data)) return data.toString('utf8')
    if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
    return String(data)
  }

  /**
   * Execute one well-formed WS control request. All business work is synchronous and
   * reuses the REST core functions, so roles, validation, idempotency, conflicts, DLP,
   * dead letters, audit and state transitions are identical to the HTTP API. Thrown
   * HttpErrors become `{type:"response", request_id, ok:false, error:{code,message}}`
   * without closing the connection. Only metadata is logged.
   */
  function processWsRequest(ws, actor, item) {
    const { request, requestId, type } = item
    const failRequest = (code, message) => {
      wsSendJson(ws, wsErrorFrame(requestId, code, message))
      wsLogRequest(actor, type, false, code)
    }
    try {
      if (type === 'cancel_task') {
        failRequest('unsupported_operation', 'Unsupported WS operation: cancel_task is not implemented.')
        return
      }
      // Match REST dispatch precedence for decide: role is checked before field/body validation.
      if (type === 'approval_response' && actor.kind !== 'human') {
        failRequest('forbidden_role', 'Only a human principal may decide approvals.')
        return
      }
      const allowedFields = WS_CONTROL_FIELDS[type]
      for (const key of Object.keys(request)) {
        if (!allowedFields.has(key)) {
          failRequest('invalid_ws_request', 'Request contains an unsupported field.')
          return
        }
      }
      if (type === 'send_message') {
        if (!isPlainObject(request.message)) {
          failRequest('invalid_ws_request', 'message is required and must be a JSON object.')
          return
        }
        const result = processMessageRequest(actor, request.message)
        if (result.kind === 'dead_letter') {
          // REST-aligned 202 body as result: there is no message envelope for an unknown kind.
          wsSendJson(ws, wsSuccessFrame(requestId, { dead_letter: result.deadLetter }))
          wsLogRequest(actor, type, true, 'ok')
          return
        }
        // Queue the requester's response BEFORE broadcasting the wake: the requester sees
        // response then wake; the wake still reaches every connection, including it.
        wsSendJson(ws, wsSuccessFrame(requestId, result.envelope))
        wsLogRequest(actor, type, true, 'ok')
        if (result.outcome.created) broadcastWake(messageWake(result.input, result.envelope))
        return
      }
      // approval_response / cancel_approval: structural checks, then the shared REST cores.
      if (type === 'approval_response' && request.decision === undefined) {
        failRequest('invalid_ws_request', 'decision is required.')
        return
      }
      if (typeof request.approval_id !== 'string' || request.approval_id.length === 0) {
        failRequest('invalid_ws_request', 'approval_id is required and must be a string.')
        return
      }
      const approvalId = validateApprovalId(request.approval_id)
      if (type === 'approval_response') {
        const result = decideApprovalRequest(actor, approvalId, { decision: request.decision, note: request.note })
        wsSendJson(ws, wsSuccessFrame(requestId, result.approval))
      } else {
        const result = cancelApprovalRequest(actor, approvalId, request.reason === undefined ? undefined : { reason: request.reason })
        wsSendJson(ws, wsSuccessFrame(requestId, result.approval))
      }
      wsLogRequest(actor, type, true, 'ok')
    } catch (caught) {
      const known = caught instanceof HttpError
      const failure = known ? caught : fail(500, 'internal_error', 'Internal server error.')
      if (!known) writeLog({ ts: new Date().toISOString(), event: 'internal_error', error_code: safeErrorCode(caught) })
      wsSendJson(ws, wsErrorFrame(requestId, failure.code, failure.message))
      wsLogRequest(actor, type, false, failure.code)
    }
  }

  /**
   * Per-connection FIFO drain. One request executes at a time (strict ordering and
   * idempotency safety); between queued requests we yield one event-loop turn so a
   * burst can accumulate against the in-flight bound while writes stay serialized.
   */
  async function drainWsQueue(ws, actor, conn) {
    while (true) {
      if (conn.closed || conn.closing || ws.readyState !== WebSocket.OPEN) {
        conn.queue.length = 0
        conn.inFlight = 0
        conn.draining = false
        return
      }
      const item = conn.queue.shift()
      if (!item) {
        conn.draining = false
        return
      }
      try {
        processWsRequest(ws, actor, item)
      } catch (caught) {
        // processWsRequest catches everything itself; this is a last-resort guard so one
        // bad frame can never wedge the queue or crash the process.
        writeLog({ ts: new Date().toISOString(), event: 'internal_error', error_code: safeErrorCode(caught) })
      }
      conn.inFlight = Math.max(0, conn.inFlight - 1)
      if (conn.queue.length === 0) {
        conn.draining = false
        return
      }
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  /** Handle one inbound WS frame. Never throws to the caller (ws message handler is guarded too). */
  function handleWsFrame(ws, actor, conn, data, isBinary) {
    if (conn.closed || conn.closing) return
    const failFrame = (code, message, requestId) => {
      wsSendJson(ws, wsErrorFrame(requestId, code, message))
      wsLogRequest(actor, 'other', false, code)
    }
    if (wsByteLength(data) > LIMITS.wsControlMaxBytes) {
      // Oversized inbound message: send a final JSON error, then close this connection with 1009.
      conn.closing = true
      conn.queue.length = 0
      conn.inFlight = 0
      wsSendJson(ws, wsErrorFrame(undefined, 'message_too_large', 'WS message exceeds the 64 KiB inbound limit.'))
      wsLogRequest(actor, 'other', false, 'message_too_large')
      try {
        ws.close(1009, 'message too large')
      } catch {
        try { ws.terminate() } catch { /* ignore */ }
      }
      // If the peer never completes the close handshake, force the socket down later.
      const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) {
          try { ws.terminate() } catch { /* ignore */ }
        }
      }, 2000)
      if (typeof timer.unref === 'function') timer.unref()
      return
    }
    if (isBinary) {
      failFrame('invalid_ws_request', 'Binary WebSocket frames are not supported; send UTF-8 JSON text.')
      return
    }
    let text
    try {
      text = wsDecodeText(data)
    } catch {
      failFrame('invalid_json', 'WS message must be UTF-8 JSON text.')
      return
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      failFrame('invalid_json', 'WS message is not valid JSON.')
      return
    }
    if (!isPlainObject(parsed)) {
      failFrame('invalid_ws_request', 'WS request must be a JSON object.')
      return
    }
    const requestId = parsed.request_id
    if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > LIMITS.wsRequestIdChars || !WS_REQUEST_ID_PATTERN.test(requestId)) {
      failFrame('invalid_ws_request', 'request_id is required: a printable ASCII string of 1..64 characters.')
      return
    }
    if (typeof parsed.type !== 'string' || parsed.type.length === 0) {
      failFrame('invalid_ws_request', 'type is required.', requestId)
      return
    }
    if (!WS_KNOWN_REQUEST_TYPES.has(parsed.type)) {
      failFrame('unknown_ws_type', 'Unknown WS request type.', requestId)
      return
    }
    // In-flight = queued + currently executing requests on this connection.
    if (conn.inFlight >= LIMITS.wsControlMaxInFlight) {
      wsSendJson(ws, wsErrorFrame(requestId, 'too_many_requests', 'Too many WS requests in flight on this connection; wait for a response before sending more.'))
      wsLogRequest(actor, parsed.type, false, 'too_many_requests')
      return
    }
    conn.inFlight += 1
    conn.queue.push({ request: parsed, requestId, type: parsed.type })
    if (!conn.draining) {
      conn.draining = true
      setImmediate(() => { void drainWsQueue(ws, actor, conn) })
    }
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { /* client errors on upgraded or rejected sockets are ignored */ })
    try {
      const hostHeader = checkHost(req.headers.host)
      checkOrigin(req.headers.origin, hostHeader)
      let url
      try {
        url = new URL(typeof req.url === 'string' ? req.url : '/', `http://${hostHeader}`)
      } catch {
        throw fail(400, 'invalid_request', 'Malformed request target.')
      }
      if (url.pathname !== '/v1/ws') throw fail(404, 'not_found', 'Not found.')
      // Tokens are only accepted from the Authorization header, never from the query string.
      const actor = authenticate(req)
      writeLog({ ts: new Date().toISOString(), event: 'ws_upgrade', status: 101, code: 'ok', actor: `${actor.kind}:${actor.id}` })
      wss.handleUpgrade(req, socket, head, (ws) => {
        connections.add(ws)
        alive.set(ws, true)
        const conn = { queue: [], inFlight: 0, draining: false, closed: false, closing: false }
        ws.on('pong', () => alive.set(ws, true))
        ws.on('error', () => { /* a broken client must never crash the bus */ })
        ws.on('close', () => {
          conn.closed = true
          conn.queue.length = 0
          conn.inFlight = 0
          connections.delete(ws)
        })
        // S4: authenticated client→server control requests over the same authenticated
        // socket. Server→client wake broadcasts keep their existing ID-only shape.
        ws.on('message', (data, isBinary) => {
          try {
            handleWsFrame(ws, actor, conn, data, isBinary === true)
          } catch (caught) {
            writeLog({ ts: new Date().toISOString(), event: 'internal_error', error_code: safeErrorCode(caught) })
          }
        })
      })
    } catch (caught) {
      const failure = caught instanceof HttpError ? caught : fail(500, 'internal_error', 'Internal server error.')
      writeLog({ ts: new Date().toISOString(), event: 'ws_upgrade', status: failure.status, code: failure.code })
      rejectUpgrade(socket, failure)
    }
  })

  let heartbeat
  let sseHeartbeatTimer
  let approvalSweepTimer
  let closePromise
  let started = false

  async function start() {
    if (started) throw new Error('Server already started.')
    started = true
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Unexpected server address.')
    state.port = address.port
    state.startedAtMs = Date.now()
    state.allowedHosts = new Set([`127.0.0.1:${address.port}`, `localhost:${address.port}`])
    if (address.port === 80) {
      state.allowedHosts.add('127.0.0.1')
      state.allowedHosts.add('localhost')
    }
    server.on('error', (caught) => {
      writeLog({ ts: new Date().toISOString(), event: 'server_error', error_code: safeErrorCode(caught) })
    })

    heartbeat = setInterval(() => {
      for (const ws of connections) {
        if (alive.get(ws) === false) {
          try { ws.terminate() } catch { /* ignore */ }
          continue
        }
        alive.set(ws, false)
        try { ws.ping() } catch { try { ws.terminate() } catch { /* ignore */ } }
      }
    }, wsPingIntervalMs)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()

    sseHeartbeatTimer = setInterval(() => {
      for (const sub of [...sseSubscribers]) writeToSubscriber(sub, ': heartbeat\n\n')
    }, sseHeartbeatMs)
    if (typeof sseHeartbeatTimer.unref === 'function') sseHeartbeatTimer.unref()

    // Background approval expiry sweep. Lazy expiry on every approval read/decide/cancel
    // covers API traffic; this timer expires approvals while nobody is calling the API.
    // `--approval-sweep-ms 0` disables it. Each sweep is one transaction using the same
    // version-CAS as lazy expiry, so an approval is audited/versioned at most once.
    if (approvalSweepMs > 0) {
      approvalSweepTimer = setInterval(() => {
        try {
          const nowIso = new Date().toISOString()
          let expiredRows = []
          store.transaction(() => { expiredRows = store.expireDueApprovals(nowIso) })
          // S7: announce each committed pending→expired CAS winner once, after COMMIT.
          broadcastApprovalRows(expiredRows)
        } catch (caught) {
          writeLog({ ts: new Date().toISOString(), event: 'approval_sweep_error', error_code: safeErrorCode(caught) })
        }
      }, approvalSweepMs)
      if (typeof approvalSweepTimer.unref === 'function') approvalSweepTimer.unref()
    }

    return { host: '127.0.0.1', port: address.port, url: `http://127.0.0.1:${address.port}` }
  }

  async function close() {
    if (closePromise) return closePromise
    closePromise = (async () => {
      state.closing = true
      if (heartbeat) clearInterval(heartbeat)
      if (sseHeartbeatTimer) clearInterval(sseHeartbeatTimer)
      if (approvalSweepTimer) clearInterval(approvalSweepTimer)
      for (const sub of [...sseSubscribers]) {
        sub.cleanup()
        try { sub.res.end() } catch { /* ignore */ }
      }
      sseSubscribers.clear()
      for (const ws of connections) {
        alive.set(ws, false)
        try { ws.terminate() } catch { /* ignore */ }
      }
      connections.clear()
      try { wss.close() } catch { /* ignore */ }
      await new Promise((resolve) => {
        let settled = false
        const done = () => { if (!settled) { settled = true; resolve() } }
        try {
          server.close(() => done())
          server.closeIdleConnections?.()
          server.closeAllConnections?.()
        } catch { done() }
        const timer = setTimeout(done, 500)
        if (typeof timer.unref === 'function') timer.unref()
      })
    })()
    return closePromise
  }

  return {
    start,
    close,
    get port() { return state.port },
    get connectionCount() { return connections.size },
    get sseConnectionCount() { return sseSubscribers.size },
    broadcastWake,
  }
}
