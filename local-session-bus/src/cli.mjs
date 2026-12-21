/** Entry point for the standalone Local Session Bus process. */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ConfigError, USAGE, UsageError, loadPrincipals, parseArgs } from './config.mjs'
import { BusStore } from './store.mjs'
import { createBusServer } from './server.mjs'

const iso = () => new Date().toISOString()
const codeOf = (error) => {
  if (error && typeof error === 'object' && typeof error.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(error.code)) return error.code
  if (error && typeof error === 'object' && typeof error.name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(error.name)) return error.name
  return 'Error'
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error && error.code === 'EPERM'
  }
}

const BUSY_MESSAGE = 'Another bus process is already using this database.'
/** How long an unreadable/corrupt legacy lock file is left alone before it is treated as abandoned. */
const LEGACY_LOCK_GRACE_MS = 2000

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function isBusyError(error) {
  if (!error || typeof error !== 'object') return false
  // SQLITE_BUSY (5) / SQLITE_LOCKED (6): another connection holds the write lock.
  if (error.errcode === 5 || error.errcode === 6) return true
  return /database (table )?is locked/i.test(String(error.message ?? ''))
}

function isNotADatabaseError(error) {
  return Boolean(error && typeof error === 'object' && (error.errcode === 26 || /file is not a database/i.test(String(error.message ?? ''))))
}

/**
 * Classify a pre-fix JSON lock file. Older bus versions wrote
 * `{pid, started_at}` after creating `<db>.lock`; this path only exists so a
 * live old-version bus is still honored and a dead one can be migrated.
 */
function classifyLegacyLock(lockPath) {
  let raw
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : 'unknown'
  }
  try {
    const info = JSON.parse(raw)
    if (info && Number.isInteger(info.pid) && info.pid > 0) {
      return info.pid === process.pid || isProcessAlive(info.pid) ? 'live' : 'remove'
    }
  } catch {
    // Not JSON at all: the pre-fix writer may have been interrupted between
    // creating the file and writing its pid. Do not judge it stale immediately.
  }
  try {
    if (Date.now() - statSync(lockPath).mtimeMs < LEGACY_LOCK_GRACE_MS) return 'wait'
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : 'unknown'
  }
  return 'remove'
}

/**
 * Single-writer guard.
 *
 * The authority is an OS advisory write lock held by a dedicated SQLite
 * connection on `<db>.lock` (`BEGIN IMMEDIATE` kept open for the lifetime of
 * the process). SQLite acquires that lock atomically inside the OS, so there is
 * no "file exists before its pid is written" window, no stale-pid guesswork,
 * and no unlinking of lock files at all: a crashed/killed process loses its
 * kernel lock automatically and the next start can acquire it immediately.
 *
 * `release()` only rolls back and closes this process's own connection, so it
 * can never delete a lock another process has since acquired.
 */
export function acquireDbLock(lockPath) {
  const deadline = Date.now() + 5000
  for (let attempt = 0; attempt < 8; attempt++) {
    let db
    try {
      db = new DatabaseSync(lockPath)
      db.exec('PRAGMA busy_timeout = 0')
      db.exec('BEGIN IMMEDIATE')
    } catch (error) {
      if (db) {
        try { db.close() } catch { /* ignore */ }
      }
      if (isBusyError(error)) throw new ConfigError('bus_already_running', BUSY_MESSAGE)
      if (!isNotADatabaseError(error)) throw error

      // Not a SQLite database: migrate a lock file left by the previous
      // JSON-lock implementation (only when its owner is provably gone).
      const legacy = classifyLegacyLock(lockPath)
      if (legacy === 'live') throw new ConfigError('bus_already_running', BUSY_MESSAGE)
      if (legacy === 'unknown') throw new ConfigError('lock_unreadable', 'The database lock file is unreadable.')
      if (legacy === 'wait') {
        if (Date.now() >= deadline) throw new ConfigError('bus_already_running', BUSY_MESSAGE)
        sleepSync(50)
        continue
      }
      if (legacy === 'remove') {
        try {
          unlinkSync(lockPath)
        } catch (unlinkError) {
          if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError
        }
      }
      continue
    }
    let released = false
    return {
      release() {
        if (released) return
        released = true
        try { db.exec('ROLLBACK') } catch { /* connection already closed */ }
        try { db.close() } catch { /* ignore */ }
      },
    }
  }
  throw new ConfigError('bus_already_running', BUSY_MESSAGE)
}

function writePortFile(portFilePath, info) {
  const temporary = `${portFilePath}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(info)}\n`, { mode: 0o600 })
  renameSync(temporary, portFilePath)
}

/**
 * Run the bus CLI. Returns the process exit code so tests can invoke it
 * in-process; `bin/bus.mjs` assigns it to process.exitCode.
 */
export async function run(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`local-session-bus: ${error.message}\n\n${USAGE}\n`)
      return 2
    }
    throw error
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const log = (entry) => {
    try { process.stderr.write(`${JSON.stringify(entry)}\n`) } catch { /* stderr closed */ }
  }

  let principals
  try {
    principals = loadPrincipals(options.principalsPath)
  } catch (error) {
    log({ ts: iso(), event: 'startup_error', code: codeOf(error) })
    process.stderr.write(`local-session-bus: failed to start (${codeOf(error)}).\n`)
    return 1
  }
  for (const code of principals.warnings) log({ ts: iso(), event: 'warning', code })

  let lock
  let store
  let bus
  try {
    mkdirSync(dirname(options.dbPath), { recursive: true })
    if (options.portFilePath) mkdirSync(dirname(options.portFilePath), { recursive: true })
    lock = acquireDbLock(`${options.dbPath}.lock`)
    store = new BusStore(options.dbPath)
    bus = createBusServer({
      store,
      principals,
      host: options.host,
      port: options.port,
      wsPingIntervalMs: options.wsPingIntervalMs,
      workerEventTtlMs: options.workerEventTtlMs,
      sseHeartbeatMs: options.sseHeartbeatMs,
      sseMaxConnections: options.sseMaxConnections,
      approvalDefaultTtlMs: options.approvalDefaultTtlMs,
      approvalMaxTtlMs: options.approvalMaxTtlMs,
      approvalSweepMs: options.approvalSweepMs,
      log,
    })
  } catch (error) {
    try { store?.close() } catch { /* ignore */ }
    try { lock?.release() } catch { /* ignore */ }
    log({ ts: iso(), event: 'startup_error', code: codeOf(error) })
    process.stderr.write(`local-session-bus: failed to start (${codeOf(error)}).\n`)
    return 1
  }

  let listening
  try {
    listening = await bus.start()
  } catch (error) {
    try { await bus.close() } catch { /* ignore */ }
    try { store.close() } catch { /* ignore */ }
    try { lock.release() } catch { /* ignore */ }
    log({ ts: iso(), event: 'startup_error', code: codeOf(error) })
    process.stderr.write(`local-session-bus: failed to start (${codeOf(error)}).\n`)
    return 1
  }

  const info = { host: listening.host, port: listening.port, url: listening.url, pid: process.pid }
  if (options.portFilePath) {
    try {
      writePortFile(options.portFilePath, info)
    } catch (error) {
      try { await bus.close() } catch { /* ignore */ }
      try { store.close() } catch { /* ignore */ }
      try { lock.release() } catch { /* ignore */ }
      log({ ts: iso(), event: 'startup_error', code: codeOf(error) })
      process.stderr.write(`local-session-bus: failed to start (${codeOf(error)}).\n`)
      return 1
    }
  }

  log({ ts: iso(), event: 'started', host: info.host, port: info.port, url: info.url, principals: principals.count })
  // The single machine-readable stdout line, written last so its arrival means startup fully completed. Logs and bodies go to stderr only.
  process.stdout.write(`LOCAL_SESSION_BUS_LISTENING ${JSON.stringify(info)}\n`)

  let shuttingDown = false
  const shutdown = async (reason) => {
    if (shuttingDown) return
    shuttingDown = true
    log({ ts: iso(), event: 'shutdown', reason })
    try { await bus.close() } catch { /* ignore */ }
    try { store.close() } catch { /* ignore */ }
    try { lock.release() } catch { /* ignore */ }
    if (options.portFilePath) {
      try { unlinkSync(options.portFilePath) } catch { /* already gone */ }
    }
    log({ ts: iso(), event: 'stopped' })
    // Do not call process.exit(): once the server and sockets are closed the
    // event loop drains naturally. This timer only guards against stragglers.
    const guard = setTimeout(() => process.exit(0), 1000)
    if (typeof guard.unref === 'function') guard.unref()
  }
  process.once('SIGINT', () => { void shutdown('SIGINT') })
  process.once('SIGTERM', () => { void shutdown('SIGTERM') })

  // Keep the process alive until a signal arrives; the HTTP server already does.
  return undefined
}
