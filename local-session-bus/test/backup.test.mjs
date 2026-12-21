import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  PACKAGE_ROOT,
  agent,
  cancelApproval,
  decideApproval,
  getApprovals,
  getDeadLetters,
  getMessages,
  getWorkerEvents,
  httpRequest,
  human,
  makeTempDir,
  postApproval,
  postMessage,
  postWorkerEvent,
  readAll,
  startBus,
  writePrincipals,
} from './helpers.mjs'

const BACKUP_BIN = resolve(PACKAGE_ROOT, 'bin', 'bus-backup.mjs')

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

function parseToolResult(result) {
  const stdoutLines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0)
  let json
  if (stdoutLines.length === 1) {
    try { json = JSON.parse(stdoutLines[0]) } catch { json = undefined }
  }
  let errorJson
  const stderrLines = result.stderr.split(/\r?\n/).filter((line) => line.length > 0)
  if (stderrLines.length > 0) {
    try { errorJson = JSON.parse(stderrLines[0]) } catch { errorJson = undefined }
  }
  return { ...result, stdoutLines, json, errorJson }
}

/** Spawn bin/bus-backup.mjs without blocking the event loop (so Bus writes can run concurrently). */
function spawnBackup(args, timeoutMs = 30_000) {
  const child = spawn(process.execPath, [BACKUP_BIN, ...args], {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const done = new Promise((resolveDone) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveDone(parseToolResult(result))
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish({ code: null, signal: 'TIMEOUT', stdout, stderr })
    }, timeoutMs)
    child.once('error', (error) => finish({ code: null, signal: null, stdout, stderr: `${stderr}${String(error?.message ?? error)}` }))
    child.once('close', (code, signal) => finish({ code, signal, stdout, stderr }))
  })
  return { child, done }
}

async function runBackup(args) {
  return spawnBackup(args).done
}

function expectToolError(result, code, label = '') {
  assert.equal(result.code, 1, `${label} expected exit 1, got ${result.code}; stdout=${result.stdout} stderr=${result.stderr}`)
  assert.equal(result.stdout, '', `${label} failure must not print a success summary on stdout`)
  assert.equal(result.stdoutLines.length, 0)
  assert.ok(result.errorJson, `${label} stderr must be one JSON error line: ${result.stderr}`)
  assert.equal(result.errorJson.ok, false)
  assert.equal(result.errorJson.error.code, code, `${label}: ${result.stderr}`)
  assert.equal(typeof result.errorJson.error.message, 'string')
  assert.ok(result.errorJson.error.message.length > 0)
}

function copyDb(source, target) {
  writeFileSync(target, readFileSync(source))
  return target
}

function auditStats(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT action, COUNT(*) AS count FROM audit_log GROUP BY action').all()
    const byAction = Object.fromEntries(rows.map((row) => [row.action, Number(row.count)]))
    return { total: Object.values(byAction).reduce((sum, value) => sum + value, 0), byAction }
  } finally {
    db.close()
  }
}

function tempEntries(dir) {
  return readdirSync(dir)
}

async function withBus(options, fn) {
  const bus = await startBus({ entries: [human, agent], ...options })
  try {
    return await fn(bus)
  } finally {
    await bus.stop()
    bus.cleanup()
  }
}

describe('bus-backup: online backup → verify → restore → Bus on the restored database (S5 ops)', () => {
  test('a running Bus keeps serving writes during an online backup; verify and restore preserve messages, approvals, worker events, dead letters and audit', async () => {
    const dir = makeTempDir('lsb-backup-online-')
    const principals = writePrincipals(dir, [human, agent])
    const sourceBus = await startBus({
      dir,
      principalsPath: principals,
      extraArgs: ['--approval-default-ttl-ms', '3600000', '--approval-max-ttl-ms', '3600000', '--approval-sweep-ms', '0'],
    })
    let restoredBus
    try {
      const conv = 'ops-backup'
      const marker = 'BACKUP_BODY_CANARY_84c1'

      // --- Seed all four data domains + audit history ---
      assert.equal((await postMessage(sourceBus, human.token, { id: 'bk-root', conversation: conv, kind: 'command', payload: { text: `root ${marker}` } })).status, 200)
      assert.equal((await postMessage(sourceBus, agent.token, { id: 'bk-status', conversation: conv, thread: 'bk-root', kind: 'status', payload: { text: `status ${marker}` } })).status, 200)
      assert.equal((await postMessage(sourceBus, agent.token, { id: 'bk-result', conversation: conv, thread: 'bk-root', kind: 'result', payload: { text: `result ${marker}` } })).status, 200)
      const dead = await postMessage(sourceBus, human.token, { id: 'bk-dead', conversation: 'ops-backup-dead', kind: 'future-kind-backup', payload: { text: `dead ${marker}` } })
      assert.equal(dead.status, 202)
      assert.equal((await postWorkerEvent(sourceBus, agent.token, { id: 'bk-ev-1', conversation: conv, thread: 'bk-root', type: 'status', payload: { text: `event one ${marker}` } })).status, 200)
      assert.equal((await postWorkerEvent(sourceBus, agent.token, { id: 'bk-ev-2', conversation: conv, thread: 'bk-root', type: 'done', payload: { text: `event two ${marker}` } })).status, 200)

      for (const id of ['bk-ap-pending', 'bk-ap-approved', 'bk-ap-rejected', 'bk-ap-cancelled']) {
        const created = await postApproval(sourceBus, agent.token, { id, conversation: conv, thread: 'bk-root', summary: `Approval ${marker}`, action: { id, marker }, ttl_seconds: 3600 })
        assert.equal(created.status, 200, created.text)
      }
      assert.equal((await decideApproval(sourceBus, human.token, 'bk-ap-approved', { decision: 'approved', note: `note ${marker}` })).status, 200)
      assert.equal((await decideApproval(sourceBus, human.token, 'bk-ap-rejected', { decision: 'rejected', note: 'no' })).status, 200)
      assert.equal((await cancelApproval(sourceBus, agent.token, 'bk-ap-cancelled', { reason: `reason ${marker}` })).status, 200)

      // Make the database nontrivial so VACUUM INTO takes long enough for concurrent writes to overlap.
      for (let index = 0; index < 120; index++) {
        const filler = await postMessage(sourceBus, agent.token, { id: `bk-fill-${index}`, conversation: conv, thread: 'bk-root', kind: 'status', payload: { text: `filler ${index} ${'x'.repeat(120)}` } })
        assert.equal(filler.status, 200)
      }

      const beforeMessages = await readAll(sourceBus, agent.token, conv)
      assert.equal(beforeMessages.items.length, 123)
      assert.equal(beforeMessages.headSeq, 123)
      const beforeApprovals = await getApprovals(sourceBus, human.token, '?limit=200')
      assert.deepEqual(beforeApprovals.json.items.map((item) => item.status), ['pending', 'approved', 'rejected', 'cancelled'])
      const beforeEvents = await getWorkerEvents(sourceBus, agent.token, conv)
      assert.deepEqual(beforeEvents.json.items.map((item) => item.id), ['bk-ev-1', 'bk-ev-2'])
      const beforeDead = await getDeadLetters(sourceBus, human.token)
      assert.deepEqual(beforeDead.json.items.map((item) => item.id), ['bk-dead'])
      const beforeAudit = auditStats(sourceBus.dbPath)

      // --- Online backup while simultaneously writing through the running Bus ---
      const backupPath = join(dir, 'backups', 'online', 'backup.sqlite') // nested output directory is created
      const backupRun = spawnBackup(['backup', '--db', sourceBus.dbPath, '--out', backupPath])
      let backupFinished = false
      const duringIds = []
      let writerError
      const writer = (async () => {
        try {
          for (let index = 0; index < 60; index++) {
            if (backupFinished) break
            const written = await postMessage(sourceBus, agent.token, { id: `bk-during-${index}`, conversation: conv, thread: 'bk-root', kind: 'status', payload: { text: `during backup ${index} ${marker}` } })
            assert.equal(written.status, 200, written.text)
            duringIds.push(`bk-during-${index}`)
          }
        } catch (error) {
          writerError = error
        }
      })()
      const backupResult = await backupRun.done
      backupFinished = true
      await writer
      if (writerError) throw writerError
      assert.equal(backupResult.code, 0, `backup failed: ${backupResult.stderr}`)
      assert.equal(backupResult.stdoutLines.length, 1)
      assert.equal(backupResult.errorJson, undefined, 'successful backup should not print an error JSON')
      assert.ok(duringIds.length >= 1, 'at least one Bus write must have been attempted while the backup process was alive')
      for (const id of duringIds) assert.ok(id.startsWith('bk-during-'))

      const summary = backupResult.json
      assert.equal(summary.ok, true)
      assert.equal(summary.command, 'backup')
      assert.equal(summary.out, resolve(backupPath))
      assert.equal(summary.bytes, statSync(backupPath).size)
      assert.ok(summary.bytes > 0)
      assert.equal(summary.userVersion, 3)
      assert.deepEqual(summary.schemaVersions, [1, 2, 3])
      assert.ok(summary.counts)
      for (const table of ['conversations', 'messages', 'audit_log', 'worker_events', 'dead_letters', 'approvals']) {
        assert.equal(typeof summary.counts[table], 'number', table)
        assert.ok(summary.counts[table] >= 0, table)
      }
      assert.equal(summary.counts.approvals, 4)
      assert.equal(summary.counts.worker_events, 2)
      assert.equal(summary.counts.dead_letters, 1)
      const snapshotDuringCount = summary.counts.messages - beforeMessages.items.length
      assert.ok(snapshotDuringCount >= 0 && snapshotDuringCount <= duringIds.length, `snapshot messages=${summary.counts.messages}, before=${beforeMessages.items.length}, during=${duringIds.length}`)
      // Every during write added exactly one message.created audit; the snapshot is transactionally consistent across tables.
      assert.equal(summary.counts.audit_log, beforeAudit.total + snapshotDuringCount, 'audit count matches the message snapshot point')

      // The stdout summary is metadata-only: no bodies, markers, tokens or ids.
      for (const secret of [marker, 'BACKUP_BODY_CANARY', human.token, agent.token, 'bk-root', 'bk-ap-approved', 'bk-dead']) {
        assert.ok(!backupResult.stdout.includes(secret), `backup summary leaked ${secret}`)
      }

      // Writes during and after the backup all succeeded on the source; the Bus remains healthy.
      assert.equal((await httpRequest(sourceBus, { path: '/healthz' })).status, 200)
      const afterWrite = await postMessage(sourceBus, human.token, { id: 'bk-after', conversation: conv, kind: 'command', payload: { text: 'written after backup completed' } })
      assert.equal(afterWrite.status, 200)
      const afterMessages = await readAll(sourceBus, agent.token, conv)
      assert.equal(afterMessages.items.length, beforeMessages.items.length + duringIds.length + 1)
      for (const message of beforeMessages.items) {
        assert.deepEqual(afterMessages.items.find((item) => item.id === message.id), message)
      }
      assert.equal((await getApprovals(sourceBus, human.token, '?limit=200')).json.items.length, 4)

      // The backup is a point-in-time snapshot: writes after the child exited cannot be in it.
      const backupHash = sha256File(backupPath)

      // --- verify: read-only, same counts, backup file bytes untouched ---
      const verified = await runBackup(['verify', '--file', backupPath])
      assert.equal(verified.code, 0, verified.stderr)
      assert.equal(verified.stdoutLines.length, 1)
      assert.equal(verified.json.ok, true)
      assert.equal(verified.json.command, 'verify')
      assert.equal(verified.json.file, resolve(backupPath))
      assert.equal(verified.json.bytes, summary.bytes)
      assert.equal(verified.json.userVersion, 3)
      assert.deepEqual(verified.json.schemaVersions, [1, 2, 3])
      assert.deepEqual(verified.json.counts, summary.counts)
      assert.equal(sha256File(backupPath), backupHash, 'verify must open the file read-only and not modify it')

      // --- restore to a brand-new nested path (no --force needed) ---
      const restoreDir = join(dir, 'restored', 'data')
      const restorePath = join(restoreDir, 'restored-bus.sqlite')
      const restored = await runBackup(['restore', '--backup', backupPath, '--db', restorePath])
      assert.equal(restored.code, 0, restored.stderr)
      assert.equal(restored.stdoutLines.length, 1)
      assert.equal(restored.json.ok, true)
      assert.equal(restored.json.command, 'restore')
      assert.equal(restored.json.backup, resolve(backupPath))
      assert.equal(restored.json.db, resolve(restorePath))
      assert.equal(restored.json.replaced, false)
      assert.match(restored.json.warning, /stop the bus/i)
      assert.deepEqual(restored.json.counts, summary.counts)
      assert.equal(restored.json.bytes, summary.bytes)
      assert.ok(existsSync(restorePath))
      assert.equal(sha256File(restorePath), backupHash, 'restore copies the verified backup byte-for-byte')
      assert.equal(sha256File(backupPath), backupHash, 'restore must not modify the backup file')
      assert.deepEqual(tempEntries(restoreDir).filter((name) => /\.(restore|tmp|old)-/.test(name) || name.includes('.restore-') || name.includes('.tmp-') || name.includes('.old-')), [], 'atomic restore leaves no temporary files behind')

      // Restore without --force must refuse an existing target and leave it byte-identical.
      const refuseOverwrite = await runBackup(['restore', '--backup', backupPath, '--db', restorePath])
      expectToolError(refuseOverwrite, 'target_exists', 'restore existing without --force')
      assert.equal(sha256File(restorePath), backupHash, 'refused restore must not touch the target')
      assert.equal(sha256File(backupPath), backupHash)

      // verify accepts the restored database too.
      const verifyRestored = await runBackup(['verify', '--file', restorePath])
      assert.equal(verifyRestored.code, 0, verifyRestored.stderr)
      assert.deepEqual(verifyRestored.json.counts, summary.counts)
      assert.equal(verifyRestored.json.userVersion, 3)

      // --- Boot a real Bus on the restored database and verify the data through the API ---
      restoredBus = await startBus({
        dir: join(dir, 'restored'),
        dbPath: restorePath,
        principalsPath: principals,
        portFile: join(dir, 'restored', 'restored-port.json'),
      })
      assert.equal((await httpRequest(restoredBus, { path: '/healthz' })).status, 200)

      const restoredMessages = await readAll(restoredBus, agent.token, conv)
      assert.equal(restoredMessages.items.length, summary.counts.messages)
      assert.equal(restoredMessages.headSeq, summary.counts.messages)
      // Every pre-backup message is byte-identical (id, seq, payload, metadata).
      assert.deepEqual(restoredMessages.items.slice(0, beforeMessages.items.length), beforeMessages.items)
      // Snapshot-time concurrent writes, if captured, are a prefix of the sequential during-writes; writes after exit are absent.
      const restoredDuring = restoredMessages.items.slice(beforeMessages.items.length).map((item) => item.id)
      assert.deepEqual(restoredDuring, duringIds.slice(0, restoredDuring.length))
      assert.ok(!restoredMessages.items.some((item) => item.id === 'bk-after'), 'a write committed after the backup exited must not be in the snapshot')
      assert.equal(restoredDuring.length, snapshotDuringCount)

      const restoredApprovals = await getApprovals(restoredBus, human.token, '?limit=200')
      assert.equal(restoredApprovals.status, 200)
      assert.deepEqual(restoredApprovals.json.items.map((item) => [item.id, item.status]), [
        ['bk-ap-pending', 'pending'], ['bk-ap-approved', 'approved'], ['bk-ap-rejected', 'rejected'], ['bk-ap-cancelled', 'cancelled'],
      ])
      const byApprovalId = Object.fromEntries(restoredApprovals.json.items.map((item) => [item.id, item]))
      assert.equal(byApprovalId['bk-ap-pending'].version, 0)
      assert.equal(byApprovalId['bk-ap-pending'].requester.id, 'orchestrator')
      assert.equal(byApprovalId['bk-ap-approved'].decided_by, 'alice')
      assert.equal(byApprovalId['bk-ap-approved'].decision_note, `note ${marker}`)
      assert.equal(byApprovalId['bk-ap-rejected'].decided_by, 'alice')
      assert.equal(byApprovalId['bk-ap-rejected'].decision_note, 'no')
      assert.equal(byApprovalId['bk-ap-cancelled'].cancelled_by, 'orchestrator')
      assert.equal(byApprovalId['bk-ap-cancelled'].cancel_reason, `reason ${marker}`)
      assert.equal(byApprovalId['bk-ap-approved'].summary, `Approval ${marker}`)

      const restoredEvents = await getWorkerEvents(restoredBus, agent.token, conv)
      assert.deepEqual(restoredEvents.json.items.map((item) => item.id), ['bk-ev-1', 'bk-ev-2'])
      assert.equal(restoredEvents.json.items[0].payload.text, `event one ${marker}`)
      const restoredDead = await getDeadLetters(restoredBus, human.token)
      assert.ok(restoredDead.json.items.some((item) => item.id === 'bk-dead'))
      assert.equal(restoredDead.json.items.find((item) => item.id === 'bk-dead').payload.text, `dead ${marker}`)

      // The restored Bus is writable and the pending approval is still decidable on it.
      const decided = await decideApproval(restoredBus, human.token, 'bk-ap-pending', { decision: 'approved', note: 'after restore' })
      assert.equal(decided.status, 200, decided.text)
      assert.equal(decided.json.status, 'approved')
      assert.equal(decided.json.version, 1)
      assert.equal(decided.json.decided_by, 'alice')
      assert.equal(decided.json.decision_note, 'after restore')
      const newApproval = await postApproval(restoredBus, agent.token, { id: 'bk-ap-new', conversation: conv, thread: 'bk-root', summary: 'New after restore', action: { ok: true }, ttl_seconds: 3600 })
      assert.equal(newApproval.status, 200, newApproval.text)
      assert.equal(newApproval.json.approval_no, 5)
      assert.equal(newApproval.json.status, 'pending')
      const newMessage = await postMessage(restoredBus, human.token, { id: 'bk-new-after-restore', conversation: conv, kind: 'command', payload: { text: 'new on restored bus' } })
      assert.equal(newMessage.status, 200)
      assert.equal(newMessage.json.seq, summary.counts.messages + 1)
      assert.equal((await postWorkerEvent(restoredBus, agent.token, { id: 'bk-ev-new', conversation: conv, thread: 'bk-root', type: 'status', payload: { text: 'new event on restored bus' } })).status, 200)

      await restoredBus.stop()
      restoredBus = undefined

      const restoredDb = new DatabaseSync(restorePath, { readOnly: true })
      try {
        assert.equal(restoredDb.prepare('PRAGMA user_version').get().user_version, 3)
        assert.equal(restoredDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        const actions = Object.fromEntries(restoredDb.prepare('SELECT action, COUNT(*) AS count FROM audit_log GROUP BY action').all().map((row) => [row.action, Number(row.count)]))
        assert.ok(actions['message.created'] >= summary.counts.messages + 1)
        assert.ok(actions['worker_event.created'] >= 3)
        assert.ok(actions['dead_letter.received'] >= 1)
        assert.ok(actions['approval.requested'] >= 5)
        assert.ok(actions['approval.decided'] >= 3)
        assert.ok(actions['approval.cancelled'] >= 1)
        const pendingAudit = restoredDb.prepare("SELECT action, actor_type, actor_id FROM audit_log WHERE message_id = 'bk-ap-pending' ORDER BY id").all()
        assert.deepEqual(pendingAudit.map((row) => row.action), ['approval.requested', 'approval.decided'])
        assert.equal(pendingAudit[1].actor_type, 'human')
        assert.equal(pendingAudit[1].actor_id, 'alice')
        const restoredRow = restoredDb.prepare('SELECT status, version, decided_by, decision_note FROM approvals WHERE id = ?').get('bk-ap-pending')
        assert.deepEqual({ ...restoredRow }, { status: 'approved', version: 1, decided_by: 'alice', decision_note: 'after restore' })
      } finally {
        restoredDb.close()
      }

      // The original source database is untouched by backup/verify/restore workloads: still valid and serving.
      assert.equal((await httpRequest(sourceBus, { path: '/healthz' })).status, 200)
      const verifySource = await runBackup(['verify', '--file', sourceBus.dbPath])
      assert.equal(verifySource.code, 0, verifySource.stderr)
      assert.equal(verifySource.json.userVersion, 3)
      assert.ok(verifySource.json.counts.messages > summary.counts.messages, 'the source kept accepting writes after the snapshot')
      assert.equal(sha256File(backupPath), backupHash, 'the backup file is immutable throughout verify/restore/use')

      await sourceBus.stop()
      assert.deepEqual(tempEntries(restoreDir).filter((name) => name.includes('.restore-') || name.includes('.tmp-') || name.includes('.old-')), [])
    } finally {
      if (restoredBus) await restoredBus.stop()
      await sourceBus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* best effort */ }
    }
  })

  test('verify rejects missing, garbage, corrupted, wrong-version and incomplete files, never modifies a valid backup, and refuses a corrupt restore', async () => {
    const dir = makeTempDir('lsb-backup-verify-')
    const bus = await startBus({ dir, entries: [human, agent] })
    let valid
    try {
      assert.equal((await postMessage(bus, human.token, { id: 'verify-root', conversation: 'verify-conv', kind: 'command', payload: { text: 'verify seed' } })).status, 200)
      assert.equal((await postApproval(bus, agent.token, { id: 'verify-ap', conversation: 'verify-conv', thread: 'verify-root', summary: 'verify approval', action: { ok: true } })).status, 200)
      assert.equal((await postWorkerEvent(bus, agent.token, { id: 'verify-ev', conversation: 'verify-conv', thread: 'verify-root', type: 'status', payload: { text: 'verify event' } })).status, 200)
    } finally {
      await bus.stop()
    }
    try {
      valid = join(dir, 'valid.sqlite')
      const made = await runBackup(['backup', '--db', bus.dbPath, '--out', valid])
      assert.equal(made.code, 0, made.stderr)
      const validHash = sha256File(valid)
      const validSize = statSync(valid).size

      const good = await runBackup(['verify', '--file', valid])
      assert.equal(good.code, 0, good.stderr)
      assert.equal(good.json.ok, true)
      assert.equal(good.json.command, 'verify')
      assert.equal(good.json.userVersion, 3)
      assert.deepEqual(good.json.schemaVersions, [1, 2, 3])
      assert.deepEqual(good.json.counts, made.json.counts)
      assert.equal(sha256File(valid), validHash, 'verify is read-only')
      assert.equal(statSync(valid).size, validSize)

      // Missing file.
      expectToolError(await runBackup(['verify', '--file', join(dir, 'does-not-exist.sqlite')]), 'file_not_found', 'verify missing file')

      // Not a SQLite database at all.
      const garbage = join(dir, 'garbage.sqlite')
      writeFileSync(garbage, 'this is not a sqlite database; it must never verify successfully\n')
      const garbageResult = await runBackup(['verify', '--file', garbage])
      expectToolError(garbageResult, garbageResult.errorJson?.error?.code, 'verify garbage')
      assert.ok(['not_a_database', 'integrity_check_failed'].includes(garbageResult.errorJson.error.code))
      assert.equal(sha256File(garbage), createHash('sha256').update('this is not a sqlite database; it must never verify successfully\n').digest('hex'), 'verify does not repair or rewrite the bad file')

      // Bit-flipped copy: integrity_check must fail (bytes of the valid backup are never touched).
      const corrupted = copyDb(valid, join(dir, 'corrupted.sqlite'))
      const bytes = readFileSync(corrupted)
      for (let index = 4096; index < Math.min(bytes.length, 4096 + 512); index++) bytes[index] ^= 0xA5
      writeFileSync(corrupted, bytes)
      const corruptResult = await runBackup(['verify', '--file', corrupted])
      expectToolError(corruptResult, corruptResult.errorJson?.error?.code, 'verify corrupted copy')
      assert.ok(['integrity_check_failed', 'not_a_database', 'schema_invalid'].includes(corruptResult.errorJson.error.code), corruptResult.stderr)
      assert.equal(sha256File(valid), validHash)

      // Structurally valid SQLite but wrong schema version.
      const wrongVersion = copyDb(valid, join(dir, 'wrong-version.sqlite'))
      {
        const db = new DatabaseSync(wrongVersion)
        try { db.exec('PRAGMA user_version = 2') } finally { db.close() }
      }
      expectToolError(await runBackup(['verify', '--file', wrongVersion]), 'unsupported_schema_version', 'verify wrong user_version')
      const wrongVersionHash = sha256File(wrongVersion)
      await runBackup(['verify', '--file', wrongVersion])
      assert.equal(sha256File(wrongVersion), wrongVersionHash, 'failed verify must not modify the file')

      // Missing schema_migrations row.
      const missingLedger = copyDb(valid, join(dir, 'missing-ledger.sqlite'))
      {
        const db = new DatabaseSync(missingLedger)
        try { db.exec('DELETE FROM schema_migrations WHERE version = 3') } finally { db.close() }
      }
      expectToolError(await runBackup(['verify', '--file', missingLedger]), 'schema_ledger_invalid', 'verify missing ledger row')

      // Ledger present but a required table dropped.
      const missingTable = copyDb(valid, join(dir, 'missing-table.sqlite'))
      {
        const db = new DatabaseSync(missingTable)
        try { db.exec('DROP TABLE approvals') } finally { db.close() }
      }
      expectToolError(await runBackup(['verify', '--file', missingTable]), 'missing_table', 'verify missing approvals table')

      // Restore refuses a corrupt backup and does not create the target.
      const target = join(dir, 'restore-from-corrupt.sqlite')
      const corruptRestore = await runBackup(['restore', '--backup', corrupted, '--db', target])
      expectToolError(corruptRestore, corruptRestore.errorJson?.error?.code, 'restore corrupt backup')
      assert.ok(['integrity_check_failed', 'not_a_database', 'schema_invalid'].includes(corruptRestore.errorJson.error.code))
      assert.equal(existsSync(target), false, 'a rejected restore must not create or modify the target')
      assert.equal(existsSync(`${target}.lock`), false)

      // The valid backup itself was never changed by any of the failing commands.
      assert.equal(sha256File(valid), validHash)
      assert.equal((await runBackup(['verify', '--file', valid])).code, 0)
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* best effort */ }
    }
  })

  test('backup --force overwrite semantics, output guards, CLI usage errors and source health', async () => {
    const dir = makeTempDir('lsb-backup-force-')
    const bus = await startBus({ dir, entries: [human, agent] })
    try {
      assert.equal((await postMessage(bus, human.token, { id: 'guard-root', conversation: 'guard-conv', kind: 'command', payload: { text: 'guard body' } })).status, 200)

      // --help is successful and mentions all commands.
      const help = await runBackup(['--help'])
      assert.equal(help.code, 0, help.stderr)
      assert.equal(help.json, undefined)
      for (const word of ['Usage:', 'backup', 'verify', 'restore', '--force']) assert.ok(help.stdout.includes(word), word)

      const outDir = join(dir, 'out')
      const outPath = join(outDir, 'first.sqlite')
      const first = await runBackup(['backup', '--db', bus.dbPath, '--out', outPath])
      assert.equal(first.code, 0, first.stderr)
      assert.equal(first.json.ok, true)
      assert.equal(first.json.command, 'backup')
      const firstHash = sha256File(outPath)

      // Existing --out without --force is refused and left byte-identical.
      const noForce = await runBackup(['backup', '--db', bus.dbPath, '--out', outPath])
      expectToolError(noForce, 'output_exists', 'backup existing output without --force')
      assert.equal(sha256File(outPath), firstHash)

      // --force replaces it with a fresh, valid snapshot.
      const forced = await runBackup(['backup', '--db', bus.dbPath, '--out', outPath, '--force'])
      assert.equal(forced.code, 0, forced.stderr)
      assert.equal(forced.json.ok, true)
      assert.equal(forced.json.out, resolve(outPath))
      assert.equal((await runBackup(['verify', '--file', outPath])).code, 0)
      assert.deepEqual(readdirSync(outDir).filter((name) => name.includes('.tmp-') || name.includes('.old-')), [], 'no temp files remain after backup --force')

      // Existing non-database output: refused without --force, atomically replaced with --force.
      const occupied = join(dir, 'occupied.sqlite')
      writeFileSync(occupied, 'sentinel-not-a-database')
      expectToolError(await runBackup(['backup', '--db', bus.dbPath, '--out', occupied]), 'output_exists', 'backup onto occupied path without --force')
      assert.equal(readFileSync(occupied, 'utf8'), 'sentinel-not-a-database')
      const replaced = await runBackup(['backup', '--db', bus.dbPath, '--out', occupied, '--force'])
      assert.equal(replaced.code, 0, replaced.stderr)
      assert.equal((await runBackup(['verify', '--file', occupied])).code, 0)

      // Never overwrite the source database, its sidecars or its lock file.
      for (const badOut of [bus.dbPath, `${bus.dbPath}-wal`, `${bus.dbPath}-shm`, `${bus.dbPath}-journal`, `${bus.dbPath}.lock`]) {
        const result = await runBackup(['backup', '--db', bus.dbPath, '--out', badOut, '--force'])
        expectToolError(result, 'invalid_output', `backup out=${badOut}`)
      }
      assert.equal((await httpRequest(bus, { path: '/healthz' })).status, 200)
      assert.equal((await postMessage(bus, human.token, { id: 'guard-root-2', conversation: 'guard-conv', kind: 'command', payload: { text: 'still works after rejected guards' } })).status, 200)

      // Missing source fails without creating the output.
      const missingOut = join(dir, 'missing-out.sqlite')
      expectToolError(await runBackup(['backup', '--db', join(dir, 'missing.sqlite'), '--out', missingOut]), 'source_not_found', 'backup missing source')
      assert.equal(existsSync(missingOut), false)

      // Missing source that is actually a directory.
      const dirAsSource = join(dir, 'source-is-dir')
      mkdirSync(dirAsSource)
      expectToolError(await runBackup(['backup', '--db', dirAsSource, '--out', join(dir, 'dir-source-out.sqlite')]), 'source_not_file', 'backup directory source')

      // CLI usage errors: exit 1, one JSON error on stderr, no stdout.
      expectToolError(await runBackup([]), 'missing_command')
      expectToolError(await runBackup(['unknown']), 'unknown_command')
      expectToolError(await runBackup(['backup', '--db', bus.dbPath]), 'missing_option')
      expectToolError(await runBackup(['verify']), 'missing_option')
      expectToolError(await runBackup(['restore', '--backup', outPath]), 'missing_option')
      expectToolError(await runBackup(['backup', '--db', bus.dbPath, '--out', join(dir, 'x.sqlite'), '--bogus', '1']), 'unknown_option')
      expectToolError(await runBackup(['verify', '--file', outPath, '--force']), 'unknown_option')
      expectToolError(await runBackup(['verify', '--file']), 'missing_value')
      expectToolError(await runBackup(['backup', '--db', bus.dbPath, '--db', bus.dbPath, '--out', join(dir, 'dup.sqlite')]), 'duplicate_option')
      expectToolError(await runBackup(['verify', '--file', outPath, 'extra']), 'unexpected_argument')

      // Backup did not disturb the live Bus or its data.
      assert.equal((await postMessage(bus, agent.token, { id: 'guard-status', conversation: 'guard-conv', thread: 'guard-root', kind: 'status', payload: { text: 'still serving' } })).status, 200)
      const sourceMessages = await getMessages(bus, agent.token, 'guard-conv')
      assert.deepEqual(sourceMessages.json.items.map((item) => item.id), ['guard-root', 'guard-root-2', 'guard-status'])
      await bus.stop()
      // After a clean stop the source database still verifies as schema v3.
      const verifySource = await runBackup(['verify', '--file', bus.dbPath])
      assert.equal(verifySource.code, 0, verifySource.stderr)
      assert.equal(verifySource.json.userVersion, 3)
      assert.equal(verifySource.json.counts.messages, 3)
    } finally {
      await bus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* best effort */ }
    }
  })

  test('restore refuses existing targets without --force, replaces atomically with --force (removing stale sidecars), and refuses while a Bus still holds the target lock', async () => {
    const dir = makeTempDir('lsb-backup-restore-')
    const principals = writePrincipals(dir, [human, agent])
    let sourceBus = await startBus({ dir, principalsPath: principals })
    let targetBus
    try {
      assert.equal((await postMessage(sourceBus, human.token, { id: 'restore-root', conversation: 'restore-conv', kind: 'command', payload: { text: 'original data' } })).status, 200)
      const backupPath = join(dir, 'backup.sqlite')
      const made = await runBackup(['backup', '--db', sourceBus.dbPath, '--out', backupPath])
      assert.equal(made.code, 0, made.stderr)
      const backupHash = sha256File(backupPath)
      await sourceBus.stop()

      const targetDir = join(dir, 'target')
      mkdirSync(targetDir, { recursive: true })
      const targetPath = join(targetDir, 'bus.sqlite')
      const sentinel = 'OLD-DATA-NOT-A-DATABASE'
      writeFileSync(targetPath, sentinel)
      for (const suffix of ['-wal', '-shm', '-journal']) writeFileSync(`${targetPath}${suffix}`, `stale-${suffix}`)

      // Refused without --force: target and all stale sidecars remain exactly as they were.
      expectToolError(await runBackup(['restore', '--backup', backupPath, '--db', targetPath]), 'target_exists', 'restore existing target without --force')
      assert.equal(readFileSync(targetPath, 'utf8'), sentinel)
      for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(readFileSync(`${targetPath}${suffix}`, 'utf8'), `stale-${suffix}`)
      assert.equal(sha256File(backupPath), backupHash)

      // With --force the non-database target is replaced, stale sidecars are removed, no temp files remain.
      const restored = await runBackup(['restore', '--backup', backupPath, '--db', targetPath, '--force'])
      assert.equal(restored.code, 0, restored.stderr)
      assert.equal(restored.json.ok, true)
      assert.equal(restored.json.command, 'restore')
      assert.equal(restored.json.replaced, true)
      assert.equal(restored.json.db, resolve(targetPath))
      assert.equal(restored.json.bytes, made.json.bytes)
      assert.deepEqual(restored.json.counts, made.json.counts)
      assert.match(restored.json.warning, /stop the bus/i)
      assert.equal(sha256File(targetPath), backupHash, 'atomic restore replaces the target with the verified bytes')
      for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(existsSync(`${targetPath}${suffix}`), false, `stale ${suffix} must be removed`)
      const replacedVerify = await runBackup(['verify', '--file', targetPath])
      assert.equal(replacedVerify.code, 0, replacedVerify.stderr)
      assert.deepEqual(replacedVerify.json.counts, made.json.counts)
      assert.deepEqual(readdirSync(targetDir).filter((name) => name.includes('.restore-') || name.includes('.tmp-') || name.includes('.old-')), [], 'no temp/old files remain after force restore')

      // Target identical to the backup is refused and the backup stays intact.
      expectToolError(await runBackup(['restore', '--backup', backupPath, '--db', backupPath, '--force']), 'invalid_target', 'restore over the backup itself')
      assert.equal(sha256File(backupPath), backupHash)

      // Start a real Bus on the restored target.
      targetBus = await startBus({ dir: targetDir, dbPath: targetPath, principalsPath: principals, portFile: join(targetDir, 'target-port.json') })
      assert.equal((await httpRequest(targetBus, { path: '/healthz' })).status, 200)
      const initial = await readAll(targetBus, agent.token, 'restore-conv')
      assert.deepEqual(initial.items.map((item) => item.id), ['restore-root'])
      assert.equal(initial.items[0].payload.text, 'original data')

      // A running Bus holds <db>.lock: --force must be refused rather than replacing a live writer's database.
      const runningRefusal = await runBackup(['restore', '--backup', backupPath, '--db', targetPath, '--force'])
      expectToolError(runningRefusal, 'bus_running', 'restore over a running Bus')
      assert.equal(sha256File(backupPath), backupHash)
      assert.deepEqual(readdirSync(targetDir).filter((name) => name.includes('.restore-') || name.includes('.tmp-') || name.includes('.old-')), [], 'refused restore leaves no temp files')
      // The live Bus is unaffected and still writable; the locked target was not replaced.
      assert.equal((await httpRequest(targetBus, { path: '/healthz' })).status, 200)
      const liveWrite = await postMessage(targetBus, human.token, { id: 'restore-root-2', conversation: 'restore-conv', kind: 'command', payload: { text: 'written while restore was refused' } })
      assert.equal(liveWrite.status, 200)
      assert.deepEqual((await readAll(targetBus, agent.token, 'restore-conv')).items.map((item) => item.id), ['restore-root', 'restore-root-2'])
      for (const suffix of ['-wal', '-shm']) assert.ok(existsSync(`${targetPath}${suffix}`), `live Bus sidecar ${suffix} must not be removed by the refused restore`)

      await targetBus.stop()
      targetBus = undefined
      assert.ok(existsSync(`${targetPath}.lock`), 'the Bus advisory lock file remains after a clean stop')

      // After stopping the Bus the advisory lock is free: --force now succeeds atomically and replaces the target with the snapshot.
      const afterStop = await runBackup(['restore', '--backup', backupPath, '--db', targetPath, '--force'])
      assert.equal(afterStop.code, 0, afterStop.stderr)
      assert.equal(afterStop.json.ok, true)
      assert.equal(afterStop.json.replaced, true)
      assert.equal(sha256File(targetPath), backupHash)
      assert.deepEqual((await runBackup(['verify', '--file', targetPath])).json.counts, made.json.counts)
      assert.deepEqual(readdirSync(targetDir).filter((name) => name.includes('.restore-') || name.includes('.tmp-') || name.includes('.old-')), [])

      // And the replaced target boots as a Bus with the snapshot's original single message (the post-restore live write is gone).
      targetBus = await startBus({ dir: targetDir, dbPath: targetPath, principalsPath: principals, portFile: join(targetDir, 'target-port-2.json') })
      assert.deepEqual((await readAll(targetBus, agent.token, 'restore-conv')).items.map((item) => item.id), ['restore-root'])
      await targetBus.stop()
      targetBus = undefined
    } finally {
      if (targetBus) await targetBus.stop()
      await sourceBus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* best effort */ }
    }
  })
})
