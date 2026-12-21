/** CLI parsing, principal loading, and shared identifier limits. */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

/** Allowed id shape for conversation, thread and message ids. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
/** Allowed principal id shape. */
export const PRINCIPAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/

export const USAGE = [
  'Usage: node bin/bus.mjs --db <bus.sqlite> --principals <principals.json> [options]',
  '',
  'Options:',
  '  --host 127.0.0.1               Bind host. Only 127.0.0.1 is accepted (default: 127.0.0.1).',
  '  --port <port>                  TCP port, 0 picks an ephemeral port (default: 0).',
  '  --db <bus.sqlite>              SQLite database path (required; WAL is enabled).',
  '  --principals <principals.json> Principal file: [{id, kind: human|agent, token}] (required).',
  '  --port-file <path>             After listening, atomically write {host,port,url,pid} JSON here.',
  '  --ws-ping-interval-ms <ms>     WebSocket heartbeat interval (default: 15000).',
  '  --worker-event-ttl-ms <ms>     Worker-event retention/TTL (default: 3600000).',
  '  --sse-heartbeat-ms <ms>        SSE comment heartbeat interval (default: 15000).',
  '  --sse-max-connections <n>      Maximum concurrent SSE streams (default: 64).',
  '  --approval-default-ttl-ms <ms> Default approval TTL when ttl_seconds is omitted (default: 86400000, minimum 100).',
  '  --approval-max-ttl-ms <ms>     Maximum approval TTL accepted from ttl_seconds (default: 604800000; >= default).',
  '  --approval-sweep-ms <ms>       Background approval-expiry sweep interval (default: 1000; 0 disables).',
  '  --help                         Show this help.',
  '',
  'On success stdout prints exactly one machine-readable line:',
  '  LOCAL_SESSION_BUS_LISTENING {"host":"127.0.0.1","port":<port>,"url":"http://127.0.0.1:<port>","pid":<pid>}',
  'Logs go to stderr as JSON lines and never contain message bodies or tokens.',
].join('\n')

export class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
    this.code = 'usage_error'
  }
}

export class ConfigError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ConfigError'
    this.code = code
  }
}

const OPTION_KEYS = Object.freeze({
  '--host': 'host',
  '--port': 'port',
  '--db': 'db',
  '--principals': 'principals',
  '--port-file': 'portFile',
  '--ws-ping-interval-ms': 'wsPingIntervalMs',
  '--worker-event-ttl-ms': 'workerEventTtlMs',
  '--sse-heartbeat-ms': 'sseHeartbeatMs',
  '--sse-max-connections': 'sseMaxConnections',
  '--approval-default-ttl-ms': 'approvalDefaultTtlMs',
  '--approval-max-ttl-ms': 'approvalMaxTtlMs',
  '--approval-sweep-ms': 'approvalSweepMs',
})

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  wsPingIntervalMs: 15000,
  workerEventTtlMs: 3600000,
  sseHeartbeatMs: 15000,
  sseMaxConnections: 64,
  approvalDefaultTtlMs: 86400000,
  approvalMaxTtlMs: 604800000,
  approvalSweepMs: 1000,
})

/**
 * Parse CLI arguments. Throws UsageError with a static, value-free message on
 * malformed input (never echo a path or token-like value from an error).
 */
export function parseArgs(argv) {
  const raw = { ...DEFAULTS, help: false }
  const seen = new Set()
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      raw.help = true
      continue
    }
    if (typeof arg !== 'string' || !arg.startsWith('--')) {
      throw new UsageError(`Unexpected positional argument at index ${index + 1}.`)
    }
    let name = arg
    let value
    const equals = arg.indexOf('=')
    if (equals !== -1) {
      name = arg.slice(0, equals)
      value = arg.slice(equals + 1)
    }
    const key = OPTION_KEYS[name]
    if (!key) throw new UsageError(`Unknown option: ${name}.`)
    if (seen.has(name)) throw new UsageError(`Option ${name} was given more than once.`)
    seen.add(name)
    if (value === undefined) {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new UsageError(`Option ${name} requires a value.`)
      value = next
      index += 1
    }
    raw[key] = value
  }

  if (raw.help) return { help: true }

  if (raw.host !== '127.0.0.1') {
    throw new UsageError('Unsupported --host value: only the loopback address 127.0.0.1 may be bound.')
  }
  if (typeof raw.port !== 'number') {
    if (!/^\d+$/.test(raw.port) || Number(raw.port) > 65535) throw new UsageError('--port must be an integer from 0 through 65535.')
    raw.port = Number(raw.port)
  }
  if (typeof raw.wsPingIntervalMs !== 'number') {
    if (!/^\d+$/.test(raw.wsPingIntervalMs) || Number(raw.wsPingIntervalMs) < 10 || Number(raw.wsPingIntervalMs) > 3_600_000) {
      throw new UsageError('--ws-ping-interval-ms must be an integer from 10 through 3600000.')
    }
    raw.wsPingIntervalMs = Number(raw.wsPingIntervalMs)
  }
  if (typeof raw.workerEventTtlMs !== 'number') {
    if (!/^\d+$/.test(raw.workerEventTtlMs) || Number(raw.workerEventTtlMs) < 1 || Number(raw.workerEventTtlMs) > 2_592_000_000) {
      throw new UsageError('--worker-event-ttl-ms must be an integer from 1 through 2592000000.')
    }
    raw.workerEventTtlMs = Number(raw.workerEventTtlMs)
  }
  if (typeof raw.sseHeartbeatMs !== 'number') {
    if (!/^\d+$/.test(raw.sseHeartbeatMs) || Number(raw.sseHeartbeatMs) < 10 || Number(raw.sseHeartbeatMs) > 3_600_000) {
      throw new UsageError('--sse-heartbeat-ms must be an integer from 10 through 3600000.')
    }
    raw.sseHeartbeatMs = Number(raw.sseHeartbeatMs)
  }
  if (typeof raw.sseMaxConnections !== 'number') {
    if (!/^\d+$/.test(raw.sseMaxConnections) || Number(raw.sseMaxConnections) < 1 || Number(raw.sseMaxConnections) > 10_000) {
      throw new UsageError('--sse-max-connections must be an integer from 1 through 10000.')
    }
    raw.sseMaxConnections = Number(raw.sseMaxConnections)
  }
  if (typeof raw.approvalDefaultTtlMs !== 'number') {
    const value = /^\d+$/.test(raw.approvalDefaultTtlMs) ? Number(raw.approvalDefaultTtlMs) : NaN
    if (!Number.isSafeInteger(value) || value < 100) throw new UsageError('--approval-default-ttl-ms must be an integer >= 100.')
    raw.approvalDefaultTtlMs = value
  }
  if (typeof raw.approvalMaxTtlMs !== 'number') {
    const value = /^\d+$/.test(raw.approvalMaxTtlMs) ? Number(raw.approvalMaxTtlMs) : NaN
    if (!Number.isSafeInteger(value) || value < 100) throw new UsageError('--approval-max-ttl-ms must be an integer >= 100.')
    raw.approvalMaxTtlMs = value
  }
  if (typeof raw.approvalSweepMs !== 'number') {
    const value = /^\d+$/.test(raw.approvalSweepMs) ? Number(raw.approvalSweepMs) : NaN
    if (!Number.isSafeInteger(value) || value > 86_400_000) throw new UsageError('--approval-sweep-ms must be an integer from 0 through 86400000.')
    raw.approvalSweepMs = value
  }
  if (raw.approvalDefaultTtlMs > raw.approvalMaxTtlMs) {
    throw new UsageError('--approval-default-ttl-ms must not exceed --approval-max-ttl-ms.')
  }
  if (typeof raw.db !== 'string' || raw.db.length === 0) throw new UsageError('--db is required.')
  if (typeof raw.principals !== 'string' || raw.principals.length === 0) throw new UsageError('--principals is required.')
  if (raw.portFile !== undefined && (typeof raw.portFile !== 'string' || raw.portFile.length === 0)) {
    throw new UsageError('--port-file must not be empty.')
  }

  return {
    help: false,
    host: raw.host,
    port: raw.port,
    dbPath: resolve(process.cwd(), raw.db),
    principalsPath: resolve(process.cwd(), raw.principals),
    portFilePath: raw.portFile === undefined ? undefined : resolve(process.cwd(), raw.portFile),
    wsPingIntervalMs: raw.wsPingIntervalMs,
    workerEventTtlMs: raw.workerEventTtlMs,
    sseHeartbeatMs: raw.sseHeartbeatMs,
    sseMaxConnections: raw.sseMaxConnections,
    approvalDefaultTtlMs: raw.approvalDefaultTtlMs,
    approvalMaxTtlMs: raw.approvalMaxTtlMs,
    approvalSweepMs: raw.approvalSweepMs,
  }
}

const hashToken = (token) => createHash('sha256').update(token, 'utf8').digest('hex')

/**
 * Load and validate the principals file. Raw tokens are hashed immediately and
 * are never retained, logged, or included in error messages.
 *
 * @param {string} filePath
 * @returns {{ authenticate(token: string): {id: string, kind: 'human'|'agent'}|undefined, count: number, warnings: string[] }}
 */
export function loadPrincipals(filePath) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch {
    throw new ConfigError('principals_unreadable', 'Cannot read the principals file.')
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new ConfigError('principals_invalid', 'The principals file is not valid JSON.')
  }
  if (!Array.isArray(data) || data.length === 0) {
    throw new ConfigError('principals_invalid', 'The principals file must contain a non-empty JSON array.')
  }

  const seenIds = new Set()
  const seenTokenHashes = new Set()
  const byTokenHash = new Map()
  for (let index = 0; index < data.length; index++) {
    const entry = data[index]
    const invalid = () => new ConfigError('principals_invalid', `Invalid principal entry at index ${index}.`)
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw invalid()
    const keys = Object.keys(entry)
    if (keys.length !== 3 || !keys.includes('id') || !keys.includes('kind') || !keys.includes('token')) throw invalid()
    const { id, kind, token } = entry
    if (typeof id !== 'string' || !PRINCIPAL_ID_PATTERN.test(id)) throw invalid()
    if (kind !== 'human' && kind !== 'agent') throw invalid()
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(token)) throw invalid()
    if (seenIds.has(id)) throw new ConfigError('principals_invalid', 'Duplicate principal id.')
    const tokenHash = hashToken(token)
    if (seenTokenHashes.has(tokenHash)) throw new ConfigError('principals_invalid', 'Duplicate principal token.')
    seenIds.add(id)
    seenTokenHashes.add(tokenHash)
    byTokenHash.set(tokenHash, Object.freeze({ id, kind }))
  }

  const warnings = []
  if (process.platform !== 'win32') {
    try {
      const mode = statSync(filePath).mode
      if ((mode & 0o077) !== 0) warnings.push('principals_file_permissions_loose')
    } catch {
      // The file was readable a moment ago; skip the advisory check on race.
    }
  }

  return {
    count: data.length,
    warnings,
    authenticate(token) {
      if (typeof token !== 'string' || token.length === 0) return undefined
      return byTokenHash.get(hashToken(token))
    },
  }
}
