#!/usr/bin/env node
/**
 * Local Session Bus — online backup / verify / restore (S5 operations).
 *
 * Pure Node ESM, no dependencies beyond built-ins. Commands:
 *
 *   backup  --db <bus.sqlite> --out <backup.sqlite> [--force]
 *   verify  --file <backup.sqlite>
 *   restore --backup <backup.sqlite> --db <bus.sqlite> [--force]
 *
 * Safety model:
 *  - backup opens the source read-only and uses SQLite `VACUUM INTO` on a private
 *    temporary file, then fsyncs, verifies that copy, and atomically renames it to
 *    --out. It never writes to the source database or its lock file and never
 *    removes a Bus lock. A running Bus (WAL mode) can keep serving writes; the
 *    backup is a transactionally consistent snapshot of committed state.
 *  - verify opens the file read-only and checks integrity_check, user_version == 3,
 *    the schema_migrations ledger rows (1,2,3), required tables and row counts. It
 *    never modifies the file.
 *  - restore first verifies the backup, checks that the target is not held by a
 *    running Bus (probes <db>.lock without deleting it), copies to a same-directory
 *    temporary file, fsyncs, removes stale SQLite sidecars of the OLD target, and
 *    atomically renames the copy into place. Without --force an existing target is
 *    refused before anything is written. Stop the Bus before restoring.
 *
 * stdout on success is exactly one JSON line. On failure stderr is one JSON line
 * `{"ok":false,"error":{"code","message"}}` and the exit code is 1.
 */
import { DatabaseSync } from 'node:sqlite'
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const EXPECTED_SCHEMA_VERSION = 3
const EXPECTED_LEDGER_VERSIONS = Object.freeze([1, 2, 3])
const REQUIRED_TABLES = Object.freeze(['schema_migrations', 'conversations', 'messages', 'audit_log', 'worker_events', 'dead_letters', 'approvals'])
const COUNT_TABLES = Object.freeze(['conversations', 'messages', 'audit_log', 'worker_events', 'dead_letters', 'approvals'])
const RESTORE_WARNING = 'Stop the Bus before restoring: restore replaces the database file and removes stale SQLite sidecars of the old target. Never restore under a running writer.'
const SQLITE_SIDECARS = Object.freeze(['-wal', '-shm', '-journal'])

export const USAGE = [
  'Usage: node bin/bus-backup.mjs <command> [options]',
  '',
  'Commands:',
  '  backup  --db <bus.sqlite> --out <backup.sqlite> [--force]',
  '          Online, transactionally consistent backup of a (possibly running) WAL database.',
  '          Refuses to overwrite an existing --out unless --force is given.',
  '',
  '  verify  --file <backup.sqlite>',
  '          Read-only checks: PRAGMA integrity_check, user_version == 3, schema_migrations rows',
  '          1,2,3, required tables, and row counts. Non-zero exit on any failure.',
  '',
  '  restore --backup <backup.sqlite> --db <bus.sqlite> [--force]',
  '          Verify the backup, then atomically copy it to --db (temp file + fsync + rename).',
  '          Refuses to replace an existing --db unless --force is given.',
  '          STOP THE BUS before restoring; the command probes <db>.lock and refuses while',
  '          a Bus still holds its writer lock. Stale -wal/-shm/-journal sidecars of the old',
  '          target are removed only after the temporary copy is ready.',
  '',
  'All successful commands print exactly one JSON object to stdout.',
  'Errors print one JSON object to stderr and exit with code 1.',
].join('\n')

export class BackupError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BackupError'
    this.code = code
  }
}

function isBusyMessage(message) {
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(String(message ?? ''))
}

function isNotADatabaseMessage(message) {
  return /file is not a database|SQLITE_NOTADB|malformed/i.test(String(message ?? ''))
}

/** Convert low-level SQLite/fs errors into a safe static error (never include file contents). */
function mapError(error, fallbackCode = 'operation_failed', fallbackMessage = 'The backup operation failed.') {
  if (error instanceof BackupError) return error
  const message = String(error?.message ?? '')
  if (isBusyMessage(message)) return new BackupError('database_busy', 'The database is busy; retry after the current writer finishes.')
  if (isNotADatabaseMessage(message)) return new BackupError('not_a_database', 'The file is not a valid SQLite database.')
  return new BackupError(fallbackCode, fallbackMessage)
}

function samePath(a, b) {
  const left = resolve(a)
  const right = resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function tempSuffix() {
  return `${process.pid}-${randomBytes(6).toString('hex')}`
}

/** Remove a temp file plus any SQLite sidecars it may have produced. Never touches the target. */
function cleanupTemp(tempPath) {
  for (const suffix of ['', ...SQLITE_SIDECARS]) {
    try { rmSync(`${tempPath}${suffix}`, { force: true }) } catch { /* best effort */ }
  }
}

function fsyncFile(filePath) {
  let fd
  try {
    fd = openSync(filePath, 'r+')
    fsyncSync(fd)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * Atomically publish tempPath at targetPath. `existed` must be true when the target
 * already existed (only allowed with --force); on Windows a plain rename may fail
 * to replace a file in some environments, so fall back to move-old-aside + rename.
 */
function publishTemp(tempPath, targetPath, existed) {
  try {
    renameSync(tempPath, targetPath)
    return
  } catch (error) {
    if (!existed) throw mapError(error, 'publish_failed', 'Could not publish the output file atomically.')
  }
  const oldPath = `${targetPath}.old-${tempSuffix()}`
  renameSync(targetPath, oldPath)
  try {
    renameSync(tempPath, targetPath)
  } catch (error) {
    try { renameSync(oldPath, targetPath) } catch { /* original target restored if possible */ }
    throw mapError(error, 'publish_failed', 'Could not publish the output file atomically.')
  }
  try { rmSync(oldPath, { force: true }) } catch { /* old copy left behind if it cannot be removed */ }
}

/**
 * Read-only inspection used by verify and before publishing/restoring a copy.
 * Returns {file, bytes, userVersion, schemaVersions, counts} or throws BackupError.
 */
function inspectDatabase(filePath) {
  const file = resolve(filePath)
  let st
  try {
    st = statSync(file)
  } catch {
    throw new BackupError('file_not_found', 'The file does not exist or is not readable.')
  }
  if (!st.isFile()) throw new BackupError('file_not_found', 'The path is not a regular file.')

  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
  } catch (error) {
    throw mapError(error, 'not_a_database', 'The file could not be opened as a read-only SQLite database.')
  }
  try {
    try { db.exec('PRAGMA busy_timeout = 5000') } catch { /* pragma is advisory */ }

    let integrity
    try {
      integrity = db.prepare('PRAGMA integrity_check').all()
    } catch (error) {
      throw mapError(error, 'not_a_database', 'The file is not a valid SQLite database.')
    }
    if (!Array.isArray(integrity) || integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
      throw new BackupError('integrity_check_failed', 'SQLite integrity_check did not report ok.')
    }

    let userVersion
    let tableRows
    try {
      userVersion = Number(db.prepare('PRAGMA user_version').get().user_version)
      tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    } catch (error) {
      throw mapError(error, 'verify_failed', 'Could not read SQLite metadata.')
    }
    if (userVersion !== EXPECTED_SCHEMA_VERSION) {
      throw new BackupError('unsupported_schema_version', `Expected schema version ${EXPECTED_SCHEMA_VERSION} (PRAGMA user_version), found ${userVersion}.`)
    }

    const tables = new Set(tableRows.map((row) => row.name))
    for (const table of REQUIRED_TABLES) {
      if (!tables.has(table)) throw new BackupError('missing_table', `Required table is missing: ${table}.`)
    }

    let ledger
    try {
      ledger = db.prepare('SELECT version, applied_at, description FROM schema_migrations ORDER BY version').all()
    } catch {
      throw new BackupError('schema_ledger_invalid', 'The schema_migrations ledger could not be read.')
    }
    const versions = ledger.map((row) => Number(row.version))
    if (versions.length !== EXPECTED_LEDGER_VERSIONS.length || versions.some((version, index) => version !== EXPECTED_LEDGER_VERSIONS[index])) {
      throw new BackupError('schema_ledger_invalid', 'The schema_migrations ledger does not contain the expected versions 1, 2 and 3.')
    }
    for (const row of ledger) {
      if (typeof row.description !== 'string' || row.description.length === 0 || typeof row.applied_at !== 'string' || Number.isNaN(Date.parse(row.applied_at))) {
        throw new BackupError('schema_ledger_invalid', 'The schema_migrations ledger has an invalid applied_at or description.')
      }
    }

    const counts = {}
    for (const table of COUNT_TABLES) {
      try {
        counts[table] = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)
      } catch {
        throw new BackupError('schema_invalid', `Could not count required table: ${table}.`)
      }
    }
    return { file, bytes: st.size, userVersion, schemaVersions: versions, counts }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/**
 * Best-effort proof that no Bus currently holds the target's writer lock. The Bus
 * holds BEGIN IMMEDIATE on <db>.lock for its lifetime; probe with a separate
 * connection and busy_timeout=0. Never deletes or rewrites the lock file.
 */
function assertBusStopped(dbPath) {
  const lockPath = `${dbPath}.lock`
  if (!existsSync(lockPath)) return
  let lock
  try {
    lock = new DatabaseSync(lockPath)
    lock.exec('PRAGMA busy_timeout = 0')
    lock.exec('BEGIN IMMEDIATE')
  } catch (error) {
    if (lock) { try { lock.close() } catch { /* ignore */ } }
    const message = String(error?.message ?? '')
    if (isBusyMessage(message)) {
      throw new BackupError('bus_running', 'The Bus still holds the database writer lock. Stop it before restoring.')
    }
    if (isNotADatabaseMessage(message)) {
      throw new BackupError('target_in_use', 'The target lock file could not be inspected (legacy or unreadable lock); make sure the Bus is stopped.')
    }
    throw mapError(error, 'lock_check_failed', 'Could not check whether the Bus is stopped.')
  }
  try { lock.exec('ROLLBACK') } catch { /* ignore */ }
  try { lock.close() } catch { /* ignore */ }
}

function parseCli(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true }
  if (argv.length === 0) throw new BackupError('missing_command', 'A command is required: backup, verify or restore.')
  const [command, ...rest] = argv
  const allowed = {
    backup: new Set(['db', 'out', 'force']),
    verify: new Set(['file']),
    restore: new Set(['backup', 'db', 'force']),
  }[command]
  if (!allowed) throw new BackupError('unknown_command', 'Unknown command; expected backup, verify or restore.')

  const flags = {}
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]
    if (typeof token !== 'string' || !token.startsWith('--') || token === '--') {
      throw new BackupError('unexpected_argument', 'Unexpected positional argument.')
    }
    const equals = token.indexOf('=')
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals)
    let value = equals === -1 ? undefined : token.slice(equals + 1)
    if (!allowed.has(name)) throw new BackupError('unknown_option', `Unsupported option for ${command}.`)
    if (name === 'force') {
      if (value !== undefined) throw new BackupError('unexpected_argument', '--force does not take a value.')
      if (flags.force) throw new BackupError('duplicate_option', 'Option --force was given more than once.')
      flags.force = true
      continue
    }
    if (value === undefined) {
      if (index + 1 >= rest.length) throw new BackupError('missing_value', `Option --${name} requires a value.`)
      value = rest[++index]
      if (typeof value !== 'string' || value.startsWith('--')) throw new BackupError('missing_value', `Option --${name} requires a value.`)
    }
    if (value.length === 0) throw new BackupError('missing_value', `Option --${name} requires a non-empty value.`)
    if (flags[name] !== undefined) throw new BackupError('duplicate_option', `Option --${name} was given more than once.`)
    flags[name] = value
  }
  const required = command === 'backup' ? ['db', 'out'] : command === 'verify' ? ['file'] : ['backup', 'db']
  for (const name of required) {
    if (flags[name] === undefined) throw new BackupError('missing_option', `Option --${name} is required for ${command}.`)
  }
  return { help: false, command, ...flags, force: flags.force === true }
}

function runBackup(flags) {
  const dbPath = resolve(process.cwd(), flags.db)
  const outPath = resolve(process.cwd(), flags.out)

  let sourceStat
  try { sourceStat = statSync(dbPath) } catch { throw new BackupError('source_not_found', 'The source database does not exist or is not readable.') }
  if (!sourceStat.isFile()) throw new BackupError('source_not_file', 'The source database path is not a regular file.')
  if (
    samePath(dbPath, outPath) ||
    ['.lock', ...SQLITE_SIDECARS].some((suffix) => samePath(`${dbPath}${suffix}`, outPath))
  ) {
    throw new BackupError('invalid_output', 'The backup output must not be the source database or one of its sidecar/lock files.')
  }
  const outExisted = existsSync(outPath)
  if (outExisted) {
    if (!flags.force) throw new BackupError('output_exists', 'The backup output already exists; pass --force to replace it.')
    let outStat
    try { outStat = statSync(outPath) } catch { throw new BackupError('output_exists', 'The backup output already exists and cannot be inspected.') }
    if (!outStat.isFile()) throw new BackupError('output_not_file', 'The backup output path exists and is not a regular file.')
  }
  mkdirSync(dirname(outPath), { recursive: true })
  const tempPath = `${outPath}.tmp-${tempSuffix()}`

  try {
    let source
    let attemptError
    // Prefer a read-only source connection. A read-only open can fail on a crashed WAL
    // database that still needs recovery; only then retry with a normal connection.
    // Busy/not-a-database errors are never retried read-write.
    for (const options of [{ readOnly: true }, {}]) {
      try {
        source = new DatabaseSync(dbPath, options)
        source.exec('PRAGMA busy_timeout = 5000')
        source.prepare('VACUUM INTO ?').run(tempPath)
        source.close()
        source = undefined
        attemptError = undefined
        break
      } catch (error) {
        if (source) { try { source.close() } catch { /* ignore */ } source = undefined }
        cleanupTemp(tempPath)
        attemptError = error
        const message = String(error?.message ?? '')
        if (options.readOnly !== true) break
        if (isBusyMessage(message) || isNotADatabaseMessage(message)) break
      }
    }
    if (attemptError) throw mapError(attemptError, 'backup_failed', 'Could not create the online backup snapshot.')
    if (!existsSync(tempPath)) throw new BackupError('backup_failed', 'VACUUM INTO did not produce an output file.')

    fsyncFile(tempPath)
    // Inspect the private copy before it becomes visible at --out.
    const info = inspectDatabase(tempPath)
    // Re-check just before publishing: a concurrent writer must not be overwritten without --force.
    if (!flags.force && existsSync(outPath)) throw new BackupError('output_exists', 'The backup output already exists; pass --force to replace it.')
    publishTemp(tempPath, outPath, outExisted)
    return {
      ok: true,
      command: 'backup',
      out: outPath,
      bytes: statSync(outPath).size,
      userVersion: info.userVersion,
      schemaVersions: info.schemaVersions,
      counts: info.counts,
    }
  } catch (error) {
    throw mapError(error, 'backup_failed', 'The backup operation failed.')
  } finally {
    cleanupTemp(tempPath)
  }
}

function runVerify(flags) {
  const filePath = resolve(process.cwd(), flags.file)
  const info = inspectDatabase(filePath)
  return {
    ok: true,
    command: 'verify',
    file: info.file,
    bytes: info.bytes,
    userVersion: info.userVersion,
    schemaVersions: info.schemaVersions,
    counts: info.counts,
  }
}

function runRestore(flags) {
  const backupPath = resolve(process.cwd(), flags.backup)
  const dbPath = resolve(process.cwd(), flags.db)

  // Inspecting the backup also rejects missing/corrupt files before the target is touched.
  const info = inspectDatabase(backupPath)

  if (
    samePath(backupPath, dbPath) ||
    ['-wal', '-shm', '-journal'].some((suffix) => samePath(backupPath, `${dbPath}${suffix}`))
  ) {
    throw new BackupError('invalid_target', 'The restore target must not be the backup file or one of its sidecars.')
  }
  const existed = existsSync(dbPath)
  if (existed) {
    let targetStat
    try { targetStat = statSync(dbPath) } catch { throw new BackupError('target_exists', 'The restore target already exists and cannot be inspected.') }
    if (!targetStat.isFile()) throw new BackupError('target_not_file', 'The restore target exists and is not a regular file.')
    if (!flags.force) throw new BackupError('target_exists', 'The target database already exists; stop the Bus and pass --force to replace it.')
  }

  // Refuse to overwrite a database that a running Bus still holds through <db>.lock.
  assertBusStopped(dbPath)
  mkdirSync(dirname(dbPath), { recursive: true })
  const tempPath = `${dbPath}.restore-${tempSuffix()}`

  try {
    copyFileSync(backupPath, tempPath)
    fsyncFile(tempPath)
    // Re-verify the copy that will actually become the target.
    const copied = inspectDatabase(tempPath)

    // The old target's SQLite sidecars must never be applied to the new database.
    // Remove them only after the temporary copy is complete and verified.
    for (const suffix of SQLITE_SIDECARS) {
      try {
        rmSync(`${dbPath}${suffix}`, { force: true })
      } catch {
        throw new BackupError('sidecar_remove_failed', 'Could not remove old SQLite sidecar files before restoring; make sure the Bus is stopped.')
      }
    }
    publishTemp(tempPath, dbPath, existed)
    return {
      ok: true,
      command: 'restore',
      backup: backupPath,
      db: dbPath,
      bytes: statSync(dbPath).size,
      userVersion: copied.userVersion,
      schemaVersions: copied.schemaVersions,
      counts: copied.counts,
      replaced: existed,
      warning: RESTORE_WARNING,
    }
  } catch (error) {
    throw mapError(error, 'restore_failed', 'The restore operation failed.')
  } finally {
    cleanupTemp(tempPath)
  }
}

/** Entry point used by the bin wrapper and unit tests: returns the process exit code. */
export function runBackupCli(argv) {
  try {
    const parsed = parseCli(argv)
    if (parsed.help) {
      process.stdout.write(`${USAGE}\n`)
      return 0
    }
    const result = parsed.command === 'backup' ? runBackup(parsed) : parsed.command === 'verify' ? runVerify(parsed) : runRestore(parsed)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return 0
  } catch (error) {
    const known = error instanceof BackupError ? error : new BackupError('internal_error', 'The backup operation failed.')
    process.stderr.write(`${JSON.stringify({ ok: false, error: { code: known.code, message: known.message } })}\n`)
    return 1
  }
}

const invokedPath = process.argv[1] === undefined ? null : pathToFileURL(resolve(process.argv[1])).href
if (invokedPath !== null && import.meta.url === invokedPath) {
  process.exitCode = runBackupCli(process.argv.slice(2))
}
