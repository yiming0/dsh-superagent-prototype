#!/usr/bin/env node
/**
 * bus-inbox — file inbox/outbox adapter for the Local Session Bus (schema v3).
 *
 * Polls a local spool directory:
 *   <root>/<conversation>/in/*.json      commands/scripts drop message JSON here
 *   <root>/<conversation>/done/          delivered inputs (original name) + <name>.receipt.json
 *   <root>/<conversation>/failed/        rejected inputs (original name) + <name>.error.json
 *   <root>/<conversation>/out/           agent status/result replies: <seq>-<safe id>.json
 *   <root>/<conversation>/state.json     adapter-owned outbound cursor (atomic writes)
 *
 * Pure Node ESM, no dependencies beyond Node built-ins (`fetch` is Node's global).
 * The Bus REST API is the only source of truth; the adapter keeps no database.
 *
 * Exit codes: 0 success (--help, clean --once round, graceful daemon stop),
 *             1 runtime failure (--once round had failed and/or deferred items,
 *               fatal config/IO error), 2 usage error.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// ── constants ──────────────────────────────────────────────────────────────

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const CTRL_PATTERN = /[\u0000-\u001f\u007f]/
const DERIVED_ID_PREFIX = 'inbox-'
const DEFAULT_INTERVAL_MS = 1000
const MIN_INTERVAL_MS = 50
const MAX_INTERVAL_MS = 3_600_000
const REQUEST_TIMEOUT_MS = 15_000
const PAGE_LIMIT = 200
/** Files larger than this are rejected locally (failed/file_too_large) without being read. */
const MAX_INBOUND_FILE_BYTES = 1024 * 1024
const STATE_SCHEMA_VERSION = 1
const RECEIPT_SUFFIX = '.receipt.json'
const ERROR_SUFFIX = '.error.json'
const TMP_PREFIX = '.bus-inbox-'
const TMP_SUFFIX = '.tmp'

const USAGE = `Usage: node bin/bus-inbox.mjs --root <dir> --url <url> --token-file <path> [options]

File inbox/outbox adapter for the Local Session Bus (pure Node ESM, no extra dependencies).

Options:
  --root <dir>                     Spool root directory (required; created if missing).
  --url <http://127.0.0.1:port>    Bus base URL (required; or env LOCAL_SESSION_BUS_URL).
  --token-file <path>              File containing the bearer token, one line (required;
                                   or env LOCAL_SESSION_BUS_TOKEN_FILE). The token is
                                   never logged, never written to receipts/errors.
  --conversation <id>              Only process this conversation (default: every
                                   <root>/<id>/ directory that has an in/ directory).
  --interval <ms>                  Poll interval for daemon mode (default ${DEFAULT_INTERVAL_MS};
                                   integer ${MIN_INTERVAL_MS}..${MAX_INTERVAL_MS}). Ignored with --once.
  --once                           Run one round and exit. Exit 0 when every item of the
                                   round succeeded (or there was nothing to do); exit 1
                                   when any input failed permanently, any item was kept in
                                   in/ for retry (network/timeout/5xx/408/429), or an
                                   outbound/state error occurred. Other items are still processed.
  --principal-kind human|agent     Informational only (default human): the actual role is
                                   always derived from the token by the Bus. Logged nowhere secret.
  --help, -h                       Print this help to stdout and exit 0.

Directory layout (per conversation, conversation id = directory name):
  in/*.json        Message files to deliver. Ignored: names starting with '.', names not
                   ending in .json (tmp/part files), subdirectories and symlinks.
  done/            Delivered inputs, original name kept; on collision a numeric suffix is
                   inserted before .json (cmd.json -> cmd.1.json). Companion receipt:
                   done/<final name>.receipt.json = {ok,status:"stored",id,seq,thread,kind,httpStatus,...}.
  failed/          Permanently rejected inputs (same naming rules) + <final name>.error.json
                   = {ok:false,status:"failed"|"dead_letter",error:{code,message},httpStatus?,...}.
                   The error summary never contains the token or the message body.
  out/             Agent (from.type === "agent") status/result replies exported as
                   <seq>-<safe id>.json (the full Bus envelope, pretty-printed). Only written
                   for messages with seq > the persisted out cursor; never for human messages.
  state.json       Adapter-owned outbound cursor: {schema_version:1,conversation,out_cursor,updated_at}.
                   Atomic writes; do not hand-edit. A missing state.json starts at cursor 0
                   (replays retained agent history). A corrupt or ahead cursor is reported.

Inbound file JSON:
  { "id"?, "thread"?, "kind"? (default "command"), "payload": { "text": "..." },
    "correlation_id"?, "schema_version"?: 1, "conversation"? }
  - conversation is the directory name. A file "conversation" field is allowed only when it
    equals the directory name (else the file fails with code conversation_mismatch).
  - Missing id: a stable id is derived from (conversation, file name, exact file bytes):
    "inbox-" + first 40 hex chars of sha256. Retrying the same unchanged file after a
    crash/timeout is therefore idempotent on the Bus. Editing a pending file changes its
    derived id; do not edit files that may already have been accepted.
  - Other fields (id shape, kind, payload, correlation_id, schema_version, thread, unknown
    fields, from, DLP, role) are validated by the Bus itself via POST /v1/messages.

Delivery rules (POST /v1/messages with Authorization: Bearer <token>):
  200 -> input moved to done/ and a receipt is written (atomic temp file + rename).
  202 -> unknown kind captured as a dead letter: input moved to failed/ with an error summary
         whose code is "dead_letter" (httpStatus 202, dead_letter_id, reason; no payload).
  4xx -> moved to failed/ with a safe static error code/message (never the token or body).
         Exception: 408 and 429 are treated as transient and stay in in/ for retry.
  network error / timeout / 5xx / unexpected 2xx / unreadable success -> the input stays in
         in/ untouched and is retried next round (nothing is lost). A 200 whose envelope id
         or seq cannot be verified is treated as transient (retrying is idempotent).
  A single bad or locked file never aborts the round; it is moved to failed/ or stays in in/.

Outbound: GET /v1/conversations/<id>/messages?after_seq=<cursor>&limit=200, paginated; every
message with from.type === "agent" is written atomically to out/<seq>-<safe id>.json. The
cursor is persisted only after all agent files of a page were written; human messages are
skipped but still advance the cursor. Files are deterministic per (seq, id), so a crash
between writing files and persisting the cursor only rewrites identical files. Reset the
cursor to 0 (or delete state.json) to rebuild out/ from retained Bus history; deleting out/
files while the cursor has advanced does not regenerate them.

Exit codes: 0 --help or a clean round/daemon stop; 1 runtime failure (see --once above);
            2 usage error (bad/missing flags; no Bus request and no file change is made).
`

// Static, value-free messages for every Bus error code the adapter may write to failed/.
// Only these codes are ever copied from a Bus error response; anything else becomes
// http_<status> with a generic message, so a misbehaving server cannot inject bodies or
// tokens into error summaries.
const SAFE_ERROR_MESSAGES = Object.freeze({
  invalid_json: 'Request body is not valid JSON.',
  invalid_request: 'Request body must be a JSON object.',
  forbidden_field: 'The from field is derived by the server and must not be sent.',
  unknown_field: 'Request contains an unsupported field.',
  unsupported_schema_version: 'Unsupported schema_version; this bus accepts 1.',
  invalid_message_id: 'Invalid message id.',
  invalid_conversation: 'Invalid conversation id.',
  invalid_thread: 'Invalid thread id.',
  invalid_kind: 'Kind must be a non-empty identifier string.',
  invalid_payload: 'payload must be an object with only a text field.',
  invalid_correlation_id: 'Invalid correlation_id.',
  text_too_large: 'Message text is too long.',
  body_too_large: 'Request body is too large.',
  forbidden_kind: 'This principal may not send this kind of message.',
  forbidden_role: 'This principal is not allowed to perform this action.',
  unauthorized: 'Authentication is required or the bearer token is not valid.',
  forbidden_host: 'The Host header is not allowed.',
  forbidden_origin: 'The Origin header is not allowed.',
  conversation_not_found: 'Conversation does not exist.',
  thread_not_found: 'Thread does not exist.',
  thread_required: 'Agent messages require an existing thread.',
  not_found: 'Endpoint not found.',
  method_not_allowed: 'Method not allowed.',
  unsupported_media_type: 'Content-Type must be application/json.',
  id_conflict: 'Message id already exists with different content or sender.',
  dlp_rejected: 'Message rejected by content policy.',
  internal_error: 'Internal server error.',
})

// Adapter-local (non-Bus) static error codes/messages used in failed/ summaries.
const LOCAL_ERROR_MESSAGES = Object.freeze({
  invalid_json: 'File does not contain valid UTF-8 JSON.',
  invalid_request: 'Inbox file must contain a JSON object.',
  conversation_mismatch: 'The conversation field does not match the inbox directory.',
  file_too_large: 'Inbox file is too large to process.',
})

const DEAD_LETTER_MESSAGE = 'Message kind is unknown; captured in the dead-letter queue for human review.'

// ── small utilities ────────────────────────────────────────────────────────

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDirectory(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function toJsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function errorCodeOf(error) {
  return typeof error?.code === 'string' ? error.code : (typeof error?.name === 'string' ? error.name : 'error')
}

function isRetryableFsCode(code) {
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'EEXIST' || code === 'ENOTEMPTY'
}

// ── CLI parsing ────────────────────────────────────────────────────────────

class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

const VALUE_FLAGS = Object.freeze({
  '--root': 'root',
  '--url': 'url',
  '--token-file': 'tokenFile',
  '--conversation': 'conversation',
  '--interval': 'interval',
  '--principal-kind': 'principalKind',
})

function parseCli(argv, env = process.env) {
  const raw = { once: false, help: false }
  const seen = new Set()
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (typeof arg !== 'string') throw new UsageError('Invalid argument.')
    if (arg === '--help' || arg === '-h') { raw.help = true; continue }
    if (arg === '--once') {
      if (seen.has('--once')) throw new UsageError('Option --once was given more than once.')
      seen.add('--once')
      raw.once = true
      continue
    }
    if (!arg.startsWith('--')) throw new UsageError('Unexpected positional argument.')
    let name = arg
    let value
    const equals = arg.indexOf('=')
    if (equals !== -1) {
      name = arg.slice(0, equals)
      value = arg.slice(equals + 1)
    }
    const key = VALUE_FLAGS[name]
    if (!key) {
      if (name === '--once') throw new UsageError('Option --once does not take a value.')
      throw new UsageError(`Unknown option: ${name}.`)
    }
    if (seen.has(name)) throw new UsageError(`Option ${name} was given more than once.`)
    seen.add(name)
    if (value === undefined) {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new UsageError(`Option ${name} requires a value.`)
      value = next
      index += 1
    }
    if (value === '') throw new UsageError(`Option ${name} requires a non-empty value.`)
    raw[key] = value
  }

  if (raw.help) return { help: true }

  const rootRaw = raw.root ?? env.LOCAL_SESSION_BUS_INBOX_ROOT
  if (!rootRaw) throw new UsageError('--root is required.')
  const urlRaw = raw.url ?? env.LOCAL_SESSION_BUS_URL
  if (!urlRaw) throw new UsageError('--url (or LOCAL_SESSION_BUS_URL) is required, e.g. http://127.0.0.1:51234.')
  const tokenFile = raw.tokenFile ?? env.LOCAL_SESSION_BUS_TOKEN_FILE
  if (!tokenFile) throw new UsageError('--token-file (or LOCAL_SESSION_BUS_TOKEN_FILE) is required.')

  let parsedUrl
  try { parsedUrl = new URL(urlRaw) } catch { throw new UsageError('--url must be a valid URL (e.g. http://127.0.0.1:51234).') }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new UsageError('--url must use http:// or https://.')
  }

  const conversation = raw.conversation
  if (conversation !== undefined && !ID_PATTERN.test(conversation)) {
    throw new UsageError('--conversation must match the Bus conversation id pattern (^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$).')
  }

  let intervalMs = DEFAULT_INTERVAL_MS
  if (raw.interval !== undefined) {
    if (!/^\d+$/.test(raw.interval)) throw new UsageError(`--interval must be an integer from ${MIN_INTERVAL_MS} through ${MAX_INTERVAL_MS}.`)
    intervalMs = Number(raw.interval)
    if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
      throw new UsageError(`--interval must be an integer from ${MIN_INTERVAL_MS} through ${MAX_INTERVAL_MS}.`)
    }
  }

  const principalKind = raw.principalKind ?? 'human'
  if (principalKind !== 'human' && principalKind !== 'agent') {
    throw new UsageError('--principal-kind must be human or agent.')
  }

  return {
    help: false,
    root: resolve(rootRaw),
    url: urlRaw.replace(/\/+$/, ''),
    tokenFile: resolve(tokenFile),
    conversation: conversation ?? null,
    intervalMs,
    once: raw.once,
    principalKind,
  }
}

// ── token / root ───────────────────────────────────────────────────────────

function loadToken(tokenFile) {
  let raw
  try { raw = readFileSync(tokenFile, 'utf8') } catch { throw new Error('cannot read token file.') }
  const token = stripBom(raw).trim()
  if (token.length === 0) throw new Error('token file is empty.')
  if (/\s/.test(token)) throw new Error('token file must contain a single bearer token without whitespace.')
  return token
}

function ensureRoot(root) {
  try {
    mkdirSync(root, { recursive: true })
    if (!statSync(root).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new Error('cannot create or read the --root directory.')
  }
}

// ── atomic filesystem helpers ──────────────────────────────────────────────

let tempCounter = 0

/** Rename with a few short retries for transient Windows sharing violations. */
function renameWithRetry(from, to) {
  let lastError
  for (let attempt = 0; attempt < 6; attempt++) {
    try { renameSync(from, to); return } catch (error) {
      lastError = error
      if (!isRetryableFsCode(error?.code)) break
      sleepSync(15 * (attempt + 1))
    }
  }
  throw lastError
}

/** Atomic write: same-directory temp file (open wx, fsync) then rename onto target. */
function atomicWriteFile(targetPath, bytes) {
  const dir = dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `${TMP_PREFIX}${process.pid}-${++tempCounter}-${randomBytes(4).toString('hex')}${TMP_SUFFIX}`)
  let fd
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeSync(fd, bytes)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameWithRetry(tmp, targetPath)
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
}

/** Insert a numeric suffix before the final extension: a.json -> a.1.json, a.b.json -> a.b.1.json. */
function addNumericSuffix(fileName, n) {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0) return `${fileName}.${n}`
  return `${fileName.slice(0, dot)}.${n}${fileName.slice(dot)}`
}

/** Find a destination name for which neither the file nor its companion exists yet. */
function pickFreeDestination(destDir, fileName, companionSuffix) {
  for (let n = 0; n < 100000; n++) {
    const name = n === 0 ? fileName : addNumericSuffix(fileName, n)
    const path = join(destDir, name)
    const companionPath = join(destDir, name + companionSuffix)
    if (!existsSync(path) && !existsSync(companionPath)) return { name, path, companionPath }
  }
  throw Object.assign(new Error('no free destination name'), { code: 'ENOSPC' })
}

/**
 * Terminal move for one input file: write the companion JSON (receipt or error summary)
 * atomically first, then rename the source file next to it (same volume). If the rename
 * fails, the companion is removed again and the source stays in in/ for a later retry.
 * On a destination naming race the next numeric suffix is tried.
 */
function moveWithCompanion(srcPath, destDir, fileName, companionSuffix, companionBytes) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const target = pickFreeDestination(destDir, fileName, companionSuffix)
    atomicWriteFile(target.companionPath, companionBytes)
    try {
      renameWithRetry(srcPath, target.path)
      return target.name
    } catch (error) {
      try { unlinkSync(target.companionPath) } catch { /* ignore */ }
      if (existsSync(target.path) && existsSync(srcPath)) continue // lost a naming race: pick the next suffix
      throw error
    }
  }
  throw Object.assign(new Error('could not move input to a free destination name'), { code: 'EEXIST' })
}

// ── state file ─────────────────────────────────────────────────────────────

function statePathOf(convDir) {
  return join(convDir, 'state.json')
}

function readState(convDir, conversation) {
  const statePath = statePathOf(convDir)
  if (!existsSync(statePath)) return { exists: false, cursor: 0 }
  let parsed
  try {
    parsed = JSON.parse(stripBom(readFileSync(statePath, 'utf8')))
  } catch {
    parsed = undefined
  }
  const valid = isPlainObject(parsed) &&
    parsed.schema_version === STATE_SCHEMA_VERSION &&
    parsed.conversation === conversation &&
    Number.isSafeInteger(parsed.out_cursor) &&
    parsed.out_cursor >= 0
  if (!valid) {
    throw Object.assign(new Error('state.json is invalid'), { code: 'state_invalid' })
  }
  return { exists: true, cursor: parsed.out_cursor }
}

function writeState(convDir, conversation, cursor) {
  const state = {
    schema_version: STATE_SCHEMA_VERSION,
    conversation,
    out_cursor: cursor,
    updated_at: new Date().toISOString(),
  }
  atomicWriteFile(statePathOf(convDir), toJsonBytes(state))
}

// ── identifiers / names ────────────────────────────────────────────────────

/**
 * Stable id for an input file without an explicit id: derived from the conversation,
 * the source file name and the exact file bytes. Same unchanged file => same id, so a
 * retry after a crash/timeout is an idempotent replay on the Bus.
 */
function deriveMessageId(conversation, fileName, bytes) {
  const digest = createHash('sha256')
    .update('bus-inbox/v1\0')
    .update(conversation, 'utf8')
    .update('\0')
    .update(fileName, 'utf8')
    .update('\0')
    .update(bytes)
    .digest('hex')
  return `${DERIVED_ID_PREFIX}${digest.slice(0, 40)}`
}

/** A valid Bus id that is safe to echo into a local summary (never arbitrary file content). */
function safeIdForSummary(id) {
  return typeof id === 'string' && ID_PATTERN.test(id) ? id : undefined
}

/** Sanitize a Bus message id into one Windows/POSIX-safe path segment. */
function safeIdForFilename(id) {
  let safe = id.replace(/[^A-Za-z0-9._-]/g, '_')
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(safe)
  if (safe !== id || safe.length > 64 || reserved || /[. ]$/.test(safe) || safe.length === 0) {
    const base = safe.slice(0, 64).replace(/[. ]+$/, '') || 'id'
    safe = `${base}-${sha256Hex(Buffer.from(id, 'utf8')).slice(0, 8)}`
  }
  return safe
}

function outboxFileName(item) {
  return `${item.seq}-${safeIdForFilename(item.id)}.json`
}

// ── HTTP ───────────────────────────────────────────────────────────────────

class HttpTransportError extends Error {
  constructor(code) {
    super(code)
    this.name = 'HttpTransportError'
    this.code = code
  }
}

/** Perform a Bus REST request. Never throws for HTTP statuses; throws HttpTransportError for network/timeout. */
async function requestJson(url, { method = 'GET', token, body } = {}) {
  const headers = { Authorization: `Bearer ${token}` }
  let payload
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  let response
  try {
    response = await fetch(url, {
      method,
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    const name = error?.name
    throw new HttpTransportError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error')
  }
  let text
  try { text = await response.text() } catch (error) {
    const name = error?.name
    throw new HttpTransportError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error')
  }
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, json }
}

/** Whitelisted Bus error -> static safe code/message. Anything else is null. */
function safeBusError(json) {
  const code = isPlainObject(json) && isPlainObject(json.error) ? json.error.code : undefined
  if (typeof code === 'string' && Object.hasOwn(SAFE_ERROR_MESSAGES, code)) {
    return { code, message: SAFE_ERROR_MESSAGES[code] }
  }
  return null
}

function fallbackHttpError(status) {
  return { code: `http_${status}`, message: `The bus rejected the request with HTTP ${status}.` }
}

function transientErrorCode(status) {
  return `http_${status}`
}

// ── inbound ────────────────────────────────────────────────────────────────

function localFailure(conversation, fileName, id, code, message, derived) {
  const error = { code, message }
  const summary = {
    ok: false,
    status: 'failed',
    error,
    conversation,
    file: fileName,
    processed_at: new Date().toISOString(),
  }
  const safeId = safeIdForSummary(id)
  if (safeId !== undefined) summary.id = safeId
  if (derived !== undefined) summary.derived_id = derived
  return { state: 'failed', error, summary }
}

/**
 * Process one input file. Returns:
 *   { state: 'done', finalName }             delivered; moved to done/ + receipt
 *   { state: 'failed', error, summary, finalName }  permanent rejection; moved to failed/ + error
 *   { state: 'deferred', error: {code,httpStatus?} } transient; file left in in/
 *   { state: 'skipped' }                     file vanished before we could read it
 */
async function handleInboundFile(ctx, conversation, dirs, fileName) {
  const srcPath = join(dirs.in, fileName)

  let stat
  try { stat = statSync(srcPath) } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'skipped' }
    return { state: 'deferred', error: { code: 'file_unreadable' } }
  }
  if (!stat.isFile()) return { state: 'skipped' }

  const rejectLocal = (code, message, id, derived) => {
    const failure = localFailure(conversation, fileName, id, code, message, derived)
    failure.finalName = moveWithCompanion(srcPath, dirs.failed, fileName, ERROR_SUFFIX, toJsonBytes(failure.summary))
    return failure
  }

  if (stat.size > MAX_INBOUND_FILE_BYTES) {
    return rejectLocal('file_too_large', LOCAL_ERROR_MESSAGES.file_too_large)
  }

  let bytes
  try { bytes = readFileSync(srcPath) } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'skipped' }
    return { state: 'deferred', error: { code: 'file_unreadable' } }
  }

  // Parse strictly as UTF-8 JSON; tolerate a UTF-8 BOM (common on Windows).
  let obj
  try {
    const text = stripBom(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    obj = JSON.parse(text)
  } catch {
    return rejectLocal('invalid_json', LOCAL_ERROR_MESSAGES.invalid_json)
  }
  if (!isPlainObject(obj)) {
    return rejectLocal('invalid_request', LOCAL_ERROR_MESSAGES.invalid_request)
  }
  // The derived id is known as soon as we have the parsed object, so even files rejected
  // locally (conversation mismatch) get a consistent id / derived_id in their summary.
  const derived = !Object.hasOwn(obj, 'id')
  const derivedId = derived ? deriveMessageId(conversation, fileName, bytes) : undefined
  const knownId = derived ? derivedId : safeIdForSummary(obj.id)
  if (Object.hasOwn(obj, 'conversation') && obj.conversation !== conversation) {
    return rejectLocal('conversation_mismatch', LOCAL_ERROR_MESSAGES.conversation_mismatch, knownId, derived)
  }

  // Build the POST body: the directory name is authoritative for conversation; kind
  // defaults to "command" for a human inbox; everything else is validated by the Bus.
  const body = { ...obj, conversation }
  if (derived) body.id = derivedId
  if (!Object.hasOwn(obj, 'kind')) body.kind = 'command'
  const summaryId = safeIdForSummary(body.id)

  let response
  try {
    response = await requestJson(`${ctx.url}/v1/messages`, { method: 'POST', token: ctx.token, body })
  } catch (error) {
    const code = error instanceof HttpTransportError ? error.code : 'network_error'
    return { state: 'deferred', error: { code } }
  }
  const { status, json } = response

  if (status === 200) {
    // Verify the returned envelope before acknowledging anything.
    const envelope = json
    const validEnvelope = isPlainObject(envelope) &&
      typeof envelope.id === 'string' && envelope.id === body.id &&
      Number.isSafeInteger(envelope.seq) && envelope.seq > 0 &&
      envelope.conversation === conversation
    if (!validEnvelope) return { state: 'deferred', error: { code: 'protocol_error', httpStatus: 200 } }
    const receipt = {
      ok: true,
      status: 'stored',
      id: envelope.id,
      seq: envelope.seq,
      thread: typeof envelope.thread === 'string' ? envelope.thread : null,
      kind: typeof envelope.kind === 'string' ? envelope.kind : (typeof body.kind === 'string' ? body.kind : null),
      httpStatus: 200,
      conversation,
      file: fileName,
      derived_id: derived,
      processed_at: new Date().toISOString(),
    }
    try {
      const finalName = moveWithCompanion(srcPath, dirs.done, fileName, RECEIPT_SUFFIX, toJsonBytes(receipt))
      return { state: 'done', finalName }
    } catch {
      // The message is already stored; leaving the file in in/ means the next round
      // replays the same id idempotently and tries the move again.
      return { state: 'deferred', error: { code: 'move_failed', httpStatus: 200 } }
    }
  }

  if (status === 202) {
    const item = isPlainObject(json) && isPlainObject(json.dead_letter) ? json.dead_letter : null
    if (!item || !Number.isSafeInteger(item.dead_letter_id)) {
      return { state: 'deferred', error: { code: 'protocol_error', httpStatus: 202 } }
    }
    const error = { code: 'dead_letter', message: DEAD_LETTER_MESSAGE }
    const summary = {
      ok: false,
      status: 'dead_letter',
      httpStatus: 202,
      error,
      dead_letter_id: item.dead_letter_id,
      reason: typeof item.reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(item.reason) ? item.reason : 'unknown_kind',
      conversation,
      file: fileName,
      derived_id: derived,
      processed_at: new Date().toISOString(),
    }
    const deadId = safeIdForSummary(item.id) ?? summaryId
    if (deadId !== undefined) summary.id = deadId
    try {
      const finalName = moveWithCompanion(srcPath, dirs.failed, fileName, ERROR_SUFFIX, toJsonBytes(summary))
      return { state: 'failed', error: { code: error.code, httpStatus: 202 }, summary, finalName }
    } catch {
      return { state: 'deferred', error: { code: 'move_failed', httpStatus: 202 } }
    }
  }

  if (status >= 400 && status <= 499 && status !== 408 && status !== 429) {
    const error = safeBusError(json) ?? fallbackHttpError(status)
    const summary = {
      ok: false,
      status: 'failed',
      httpStatus: status,
      error,
      conversation,
      file: fileName,
      derived_id: derived,
      processed_at: new Date().toISOString(),
    }
    if (summaryId !== undefined) summary.id = summaryId
    try {
      const finalName = moveWithCompanion(srcPath, dirs.failed, fileName, ERROR_SUFFIX, toJsonBytes(summary))
      return { state: 'failed', error: { code: error.code, httpStatus: status }, summary, finalName }
    } catch {
      return { state: 'deferred', error: { code: 'move_failed', httpStatus: status } }
    }
  }

  // 408, 429, 5xx, redirects (fetch rejects them) and anything unexpected: keep in in/.
  return { state: 'deferred', error: { code: transientErrorCode(status), httpStatus: status } }
}

// ── outbound ───────────────────────────────────────────────────────────────

/**
 * Export agent messages newer than the persisted cursor into out/. The cursor is only
 * advanced (and persisted) after every agent file of a fetched page was written.
 */
async function processOutbound(ctx, conversation, dirs, result) {
  let state
  try {
    state = readState(dirs.conv, conversation)
  } catch {
    result.errors.push({ conversation, scope: 'out', code: 'state_invalid' })
    return
  }
  let cursor = state.cursor
  result.outCursor = cursor

  for (let pages = 0; pages < 1_000_000; pages++) {
    const path = `/v1/conversations/${encodeURIComponent(conversation)}/messages?after_seq=${cursor}&limit=${PAGE_LIMIT}`
    let response
    try {
      response = await requestJson(`${ctx.url}${path}`, { token: ctx.token })
    } catch (error) {
      const code = error instanceof HttpTransportError ? error.code : 'network_error'
      result.errors.push({ conversation, scope: 'out', code })
      return
    }
    const { status, json } = response
    if (status !== 200) {
      const safe = safeBusError(json)
      const entry = { conversation, scope: 'out', code: safe?.code ?? `http_${status}` }
      if (safe) entry.httpStatus = status
      result.errors.push(entry)
      return
    }
    const headSeq = isPlainObject(json) && Number.isSafeInteger(json.head_seq) ? json.head_seq : null
    if (!isPlainObject(json) || !Array.isArray(json.items)) {
      result.errors.push({ conversation, scope: 'out', code: 'protocol_error', httpStatus: 200 })
      return
    }
    const items = json.items

    if (items.length === 0) {
      // A cursor beyond everything the Bus ever stored means state and DB disagree
      // (edited state, or the DB was restored to an older snapshot). Flag it instead
      // of silently skipping future replies; the operator resets state.json to 0.
      if (headSeq !== null && cursor > headSeq) {
        result.errors.push({ conversation, scope: 'out', code: 'cursor_ahead' })
      }
      result.outCursor = cursor
      return
    }

    let pageCursor = cursor
    for (const item of items) {
      if (!isPlainObject(item) || typeof item.id !== 'string' || !ID_PATTERN.test(item.id) ||
          !Number.isSafeInteger(item.seq) || item.seq <= pageCursor || item.conversation !== conversation) {
        result.errors.push({ conversation, scope: 'out', code: 'protocol_error', httpStatus: 200 })
        return
      }
      if (isPlainObject(item.from) && item.from.type === 'agent') {
        const fileName = outboxFileName(item)
        try {
          atomicWriteFile(join(dirs.out, fileName), toJsonBytes(item))
        } catch {
          // Do not advance past a message whose file could not be written.
          result.errors.push({ conversation, scope: 'out', code: 'out_write_failed', seq: item.seq })
          return
        }
        result.outWritten += 1
      }
      pageCursor = item.seq
    }

    if (pageCursor > cursor) {
      cursor = pageCursor
      try {
        writeState(dirs.conv, conversation, cursor)
      } catch {
        result.errors.push({ conversation, scope: 'out', code: 'state_write_failed' })
        return
      }
      result.outCursor = cursor
    }
    if (items.length < PAGE_LIMIT) return
  }
  result.errors.push({ conversation, scope: 'out', code: 'protocol_error' })
}

// ── round / conversation orchestration ─────────────────────────────────────

function conversationDirs(root, conversation) {
  const conv = join(root, conversation)
  return {
    conv,
    in: join(conv, 'in'),
    done: join(conv, 'done'),
    failed: join(conv, 'failed'),
    out: join(conv, 'out'),
  }
}

function discoverConversations(ctx) {
  if (ctx.conversation !== null) return [ctx.conversation]
  let entries
  try { entries = readdirSync(ctx.root, { withFileTypes: true }) } catch {
    throw new Error('cannot read the --root directory.')
  }
  const conversations = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue
    if (!isDirectory(join(ctx.root, entry.name, 'in'))) continue
    conversations.push(entry.name)
  }
  return conversations.sort()
}

async function processConversation(ctx, conversation) {
  const dirs = conversationDirs(ctx.root, conversation)
  const result = {
    conversation,
    ok: true,
    done: 0,
    failed: 0,
    deferred: 0,
    outWritten: 0,
    outCursor: null,
    errors: [],
  }
  try {
    for (const dir of [dirs.in, dirs.done, dirs.failed, dirs.out]) mkdirSync(dir, { recursive: true })
  } catch {
    result.errors.push({ conversation, scope: 'conversation', code: 'mkdir_failed' })
    return result
  }

  // ── inbound ──
  let entries = null
  try { entries = readdirSync(dirs.in, { withFileTypes: true }) } catch {
    result.errors.push({ conversation, scope: 'in', code: 'in_read_failed' })
  }
  if (entries !== null) {
    const names = entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && /\.json$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort()
    for (const fileName of names) {
      let outcome
      try {
        outcome = await handleInboundFile(ctx, conversation, dirs, fileName)
      } catch (error) {
        // Unexpected failure (for example a locked file that could not be moved):
        // keep the input for a later round and never abort the remaining files.
        outcome = { state: 'deferred', error: { code: 'internal_error', detail: errorCodeOf(error) } }
      }
      if (outcome.state === 'done') {
        result.done += 1
      } else if (outcome.state === 'failed') {
        result.failed += 1
        const entry = { conversation, scope: 'in', file: fileName, code: outcome.error.code }
        if (outcome.error.httpStatus !== undefined) entry.httpStatus = outcome.error.httpStatus
        result.errors.push(entry)
      } else if (outcome.state === 'deferred') {
        result.deferred += 1
        const entry = { conversation, scope: 'in', file: fileName, code: outcome.error.code }
        if (outcome.error.httpStatus !== undefined) entry.httpStatus = outcome.error.httpStatus
        result.errors.push(entry)
      }
      // 'skipped': the file vanished or is not a regular file; nothing to report.
    }
  }

  // ── outbound ──
  try {
    await processOutbound(ctx, conversation, dirs, result)
  } catch {
    result.errors.push({ conversation, scope: 'out', code: 'internal_error' })
  }

  return result
}

async function runRound(ctx, roundNumber) {
  const startedAt = new Date().toISOString()
  const conversations = discoverConversations(ctx)
  const perConversation = []
  for (const conversation of conversations) {
    const result = await processConversation(ctx, conversation)
    result.ok = result.failed === 0 && result.deferred === 0 && result.errors.length === 0
    perConversation.push(result)
  }
  const sum = (key) => perConversation.reduce((total, item) => total + item[key], 0)
  const summary = {
    ok: perConversation.every((item) => item.ok),
    event: 'round',
    round: roundNumber,
    principal_kind: ctx.principalKind,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    conversations: perConversation,
    done: sum('done'),
    failed: sum('failed'),
    deferred: sum('deferred'),
    outWritten: sum('outWritten'),
    errors: perConversation.flatMap((item) => item.errors),
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`)
  return summary
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  let options
  try {
    options = parseCli(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`bus-inbox: ${error.message}\n`)
      return 2
    }
    throw error
  }
  if (options.help) {
    process.stdout.write(USAGE)
    return 0
  }

  let token
  try {
    token = loadToken(options.tokenFile)
  } catch (error) {
    process.stderr.write(`bus-inbox: ${error.message}\n`)
    return 1
  }
  try {
    ensureRoot(options.root)
  } catch (error) {
    process.stderr.write(`bus-inbox: ${error.message}\n`)
    return 1
  }

  const ctx = { ...options, token }

  if (options.once) {
    const summary = await runRound(ctx, 1)
    return summary.ok ? 0 : 1
  }

  // Daemon mode: run a round, wait --interval, repeat. SIGINT/SIGTERM finish the current
  // round and exit 0 (on Windows, Stop-Process/taskkill is a hard kill; every step is
  // crash-safe: atomic writes/moves and idempotent inbound ids).
  let stopping = false
  let wakeSleep = null
  const onSignal = () => {
    stopping = true
    const wake = wakeSleep
    wakeSleep = null
    if (wake) wake()
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  const interruptibleSleep = (ms) => new Promise((resolveSleep) => {
    if (stopping) { resolveSleep(); return }
    const timer = setTimeout(() => { wakeSleep = null; resolveSleep() }, ms)
    wakeSleep = () => { clearTimeout(timer); resolveSleep() }
  })

  let round = 0
  while (!stopping) {
    round += 1
    await runRound(ctx, round)
    if (stopping) break
    await interruptibleSleep(options.intervalMs)
  }
  return 0
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  process.stderr.write(`bus-inbox: fatal error (${errorCodeOf(error)}).\n`)
  process.exitCode = 1
})
