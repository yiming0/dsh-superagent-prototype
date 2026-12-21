/**
 * Independent SQLite storage for the Local Session Bus (S2 / schema v2).
 *
 * Uses Node's built-in `node:sqlite` (DatabaseSync). The bus owns the database
 * exclusively: WAL journaling, a single synchronous writer (Node's event loop
 * plus BEGIN IMMEDIATE transactions), and a process-level SQLite advisory lock
 * managed by the CLI. All sequence allocation and message insertion happen in one
 * transaction.
 *
 * Schema history is applied in order by `migrate()`:
 *   v1 (S1): conversations, messages, audit_log
 *   v2 (S2): messages.schema_version, audit_log.payload_hash, worker_events, dead_letters
 *   v3 (S3): approvals (persistent human approval queue with CAS state transitions)
 * `PRAGMA user_version` is the fast gate; `schema_migrations` is the audit ledger.
 * A v1 database is migrated in place without dropping or rewriting user data.
 */
import { DatabaseSync } from 'node:sqlite'

export const SCHEMA_VERSION = 3
/** Version carried by S2 message envelopes and worker events. */
export const ENVELOPE_SCHEMA_VERSION = 1

const SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL,
  description TEXT NOT NULL
);
`

/** v1 DDL exactly as shipped by the S1 bus (old databases have user_version = 1 and no ledger). */
const MIGRATION_1_SQL = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  from_type TEXT NOT NULL CHECK (from_type IN ('human', 'agent')),
  from_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('command', 'status', 'result')),
  payload_json TEXT NOT NULL,
  correlation_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, id),
  UNIQUE (conversation_id, seq),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id)
);

CREATE INDEX IF NOT EXISTS messages_thread
  ON messages (conversation_id, thread_id, seq);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  conversation_id TEXT,
  message_id TEXT,
  kind TEXT,
  timestamp TEXT NOT NULL
);
`

/** v2 additions. Additive only: no table is dropped and no stored row is rewritten. */
const MIGRATION_2_SQL = `
ALTER TABLE messages ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE audit_log ADD COLUMN payload_hash TEXT;

CREATE TABLE IF NOT EXISTS worker_events (
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  correlation_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (conversation_id, id)
);

CREATE INDEX IF NOT EXISTS worker_events_conversation
  ON worker_events (conversation_id, event_seq);
CREATE INDEX IF NOT EXISTS worker_events_thread
  ON worker_events (conversation_id, thread_id, event_seq);

CREATE TABLE IF NOT EXISTS dead_letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT,
  conversation_id TEXT,
  thread_id TEXT,
  from_type TEXT,
  from_id TEXT,
  kind TEXT,
  payload_json TEXT,
  correlation_id TEXT,
  reason TEXT,
  created_at TEXT,
  replayed_at TEXT,
  UNIQUE (conversation_id, message_id)
);
`

/** v3 additions: the persistent approval queue and its lookup indexes. Additive only. */
const MIGRATION_3_SQL = `
CREATE TABLE IF NOT EXISTS approvals (
  approval_no INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  action_json TEXT,
  correlation_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  version INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  decision_note TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT,
  cancel_reason TEXT
);

CREATE INDEX IF NOT EXISTS approvals_status
  ON approvals (status, approval_no);
CREATE INDEX IF NOT EXISTS approvals_conversation
  ON approvals (conversation_id, approval_no);
CREATE INDEX IF NOT EXISTS approvals_thread
  ON approvals (conversation_id, thread_id, approval_no);
CREATE INDEX IF NOT EXISTS approvals_expiry
  ON approvals (status, expires_at);
`

export const MIGRATIONS = Object.freeze([
  {
    version: 1,
    description: 'S1 baseline: conversations, messages, audit_log',
    sql: MIGRATION_1_SQL,
  },
  {
    version: 2,
    description: 'S2: messages.schema_version, audit_log.payload_hash, worker_events, dead_letters',
    sql: MIGRATION_2_SQL,
  },
  {
    version: 3,
    description: 'S3: approvals (persistent approval queue with CAS state transitions)',
    sql: MIGRATION_3_SQL,
  },
])

export class StoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'StoreError'
    this.code = code
  }
}

/** Convert a stored message row into the public envelope. */
export function toEnvelope(row) {
  return {
    schema_version: ENVELOPE_SCHEMA_VERSION,
    id: row.id,
    conversation: row.conversation_id,
    thread: row.thread_id,
    seq: Number(row.seq),
    from: { type: row.from_type, id: row.from_id },
    kind: row.kind,
    payload: JSON.parse(row.payload_json),
    correlation_id: row.correlation_id ?? null,
    created_at: row.created_at,
  }
}

/** Convert a stored worker-event row into the public event object (`seq` is the global event_seq). */
export function toWorkerEvent(row) {
  return {
    schema_version: ENVELOPE_SCHEMA_VERSION,
    seq: Number(row.event_seq),
    id: row.id,
    conversation: row.conversation_id,
    thread: row.thread_id,
    from: { type: 'agent', id: row.from_id },
    type: row.type,
    payload: JSON.parse(row.payload_json),
    correlation_id: row.correlation_id ?? null,
    created_at: row.created_at,
  }
}

/** Convert a stored dead-letter row into the public list item. */
export function toDeadLetterItem(row) {
  return {
    dead_letter_id: Number(row.id),
    id: row.message_id,
    conversation: row.conversation_id,
    thread: row.thread_id ?? null,
    from: { type: row.from_type, id: row.from_id },
    kind: row.kind,
    payload: row.payload_json === null ? null : JSON.parse(row.payload_json),
    correlation_id: row.correlation_id ?? null,
    reason: row.reason,
    created_at: row.created_at,
    replayed_at: row.replayed_at ?? null,
  }
}

/** Convert a stored approval row into the public approval object. */
export function toApproval(row) {
  return {
    schema_version: ENVELOPE_SCHEMA_VERSION,
    id: row.id,
    approval_no: Number(row.approval_no),
    conversation: row.conversation_id,
    thread: row.thread_id,
    status: row.status,
    summary: row.summary,
    action: row.action_json === null || row.action_json === undefined ? null : JSON.parse(row.action_json),
    correlation_id: row.correlation_id ?? null,
    requester: { type: 'agent', id: row.requester_id },
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    decided_at: row.decided_at ?? null,
    decided_by: row.decided_by ?? null,
    decision_note: row.decision_note ?? null,
    cancelled_at: row.cancelled_at ?? null,
    cancelled_by: row.cancelled_by ?? null,
    cancel_reason: row.cancel_reason ?? null,
    version: Number(row.version),
  }
}

export class BusStore {
  /** @param {string} filename Path to bus.sqlite (or ':memory:' for throwaway use). */
  constructor(filename) {
    this.db = new DatabaseSync(filename)
    try {
      this.db.exec('PRAGMA busy_timeout = 5000')
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = FULL')
      this.db.exec('PRAGMA foreign_keys = ON')

      const versionRow = this.db.prepare('PRAGMA user_version').get()
      const version = Number(versionRow?.user_version ?? 0)
      if (version > SCHEMA_VERSION) {
        throw new StoreError('unsupported_schema_version', 'The database schema version is newer than this bus supports.')
      }
      this.db.exec(SCHEMA_MIGRATIONS_SQL)
      this.migrate(version)

      this.stmt = {
        getMessage: this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? AND id = ?'),
        threadExists: this.db.prepare('SELECT 1 AS found FROM messages WHERE conversation_id = ? AND thread_id = ? LIMIT 1'),
        conversationExists: this.db.prepare('SELECT 1 AS found FROM conversations WHERE id = ?'),
        ensureConversation: this.db.prepare('INSERT OR IGNORE INTO conversations (id, created_at) VALUES (?, ?)'),
        nextSeq: this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE conversation_id = ?'),
        headSeq: this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS head FROM messages WHERE conversation_id = ?'),
        insertMessage: this.db.prepare(`INSERT INTO messages
          (id, conversation_id, thread_id, seq, from_type, from_id, kind, payload_json, correlation_id, created_at, schema_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        insertAudit: this.db.prepare(`INSERT INTO audit_log
          (actor_type, actor_id, action, conversation_id, message_id, kind, timestamp, payload_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
        listMessages: this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'),
        listMessagesByThread: this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? AND thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'),

        getWorkerEvent: this.db.prepare('SELECT * FROM worker_events WHERE conversation_id = ? AND id = ?'),
        insertWorkerEvent: this.db.prepare(`INSERT INTO worker_events
          (id, conversation_id, thread_id, from_id, type, payload_json, correlation_id, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        listWorkerEvents: this.db.prepare('SELECT * FROM worker_events WHERE conversation_id = ? AND event_seq > ? ORDER BY event_seq ASC LIMIT ?'),
        listWorkerEventsByThread: this.db.prepare('SELECT * FROM worker_events WHERE conversation_id = ? AND thread_id = ? AND event_seq > ? ORDER BY event_seq ASC LIMIT ?'),
        listWorkerEventsForReplay: this.db.prepare('SELECT * FROM worker_events WHERE conversation_id = ? AND event_seq > ? ORDER BY event_seq ASC'),
        listWorkerEventsForReplayByThread: this.db.prepare('SELECT * FROM worker_events WHERE conversation_id = ? AND thread_id = ? AND event_seq > ? ORDER BY event_seq ASC'),
        pruneExpiredEvents: this.db.prepare('DELETE FROM worker_events WHERE expires_at <= ?'),
        oldestEventSeq: this.db.prepare('SELECT MIN(event_seq) AS oldest FROM worker_events'),
        nextRetainedEventSeq: this.db.prepare('SELECT MIN(event_seq) AS next FROM worker_events WHERE event_seq > ?'),
        lastEventSeq: this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'worker_events'"),

        getDeadLetterByMessage: this.db.prepare('SELECT * FROM dead_letters WHERE conversation_id = ? AND message_id = ?'),
        getDeadLetterById: this.db.prepare('SELECT * FROM dead_letters WHERE id = ?'),
        insertDeadLetter: this.db.prepare(`INSERT INTO dead_letters
          (message_id, conversation_id, thread_id, from_type, from_id, kind, payload_json, correlation_id, reason, created_at, replayed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        markDeadLetterReplayed: this.db.prepare('UPDATE dead_letters SET replayed_at = ? WHERE id = ? AND replayed_at IS NULL'),
        listDeadLetters: this.db.prepare('SELECT * FROM dead_letters WHERE id > ? ORDER BY id ASC LIMIT ?'),

        listConversations: this.db.prepare("SELECT c.id, c.created_at, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count, (SELECT MAX(m2.seq) FROM messages m2 WHERE m2.conversation_id = c.id) AS last_seq, (SELECT MAX(m3.created_at) FROM messages m3 WHERE m3.conversation_id = c.id) AS last_message_at FROM conversations c WHERE c.id < ? ORDER BY c.id DESC LIMIT ?"),
        listConversationsFirstPage: this.db.prepare("SELECT c.id, c.created_at, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count, (SELECT MAX(m2.seq) FROM messages m2 WHERE m2.conversation_id = c.id) AS last_seq, (SELECT MAX(m3.created_at) FROM messages m3 WHERE m3.conversation_id = c.id) AS last_message_at FROM conversations c ORDER BY c.id DESC LIMIT ?"),

        getApprovalById: this.db.prepare('SELECT * FROM approvals WHERE id = ?'),
        insertApproval: this.db.prepare(`INSERT INTO approvals
          (id, conversation_id, thread_id, requester_id, summary, action_json, correlation_id, status, version, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`),
        listDueApprovals: this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= ? ORDER BY approval_no ASC"),
        expireApproval: this.db.prepare("UPDATE approvals SET status = 'expired', updated_at = ?, version = version + 1 WHERE id = ? AND status = 'pending' AND version = ?"),
        decideApproval: this.db.prepare(`UPDATE approvals
          SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?, updated_at = ?, version = version + 1
          WHERE id = ? AND status = 'pending' AND version = ?`),
        cancelApproval: this.db.prepare(`UPDATE approvals
          SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, updated_at = ?, version = version + 1
          WHERE id = ? AND status = 'pending' AND version = ?`),
      }
    } catch (error) {
      try { this.db.close() } catch { /* ignore */ }
      throw error
    }
  }

  /**
   * Bring the database from `fromVersion` up to SCHEMA_VERSION. Each pending
   * migration runs in its own `BEGIN IMMEDIATE` transaction and records a
   * `schema_migrations` row; `PRAGMA user_version` is bumped in the same
   * transaction. Versions that predate the ledger (a real S1 database) are
   * backfilled with a timestamped row and are not re-applied.
   */
  migrate(fromVersion) {
    for (const migration of MIGRATIONS) {
      const now = new Date().toISOString()
      if (migration.version <= fromVersion) {
        this.db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)')
          .run(migration.version, now, `${migration.description} (backfilled)`)
        continue
      }
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.exec(migration.sql)
        this.db.prepare('INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)')
          .run(migration.version, now, migration.description)
        this.db.exec(`PRAGMA user_version = ${migration.version}`)
        this.db.exec('COMMIT')
      } catch (error) {
        try { this.db.exec('ROLLBACK') } catch { /* transaction may already be closed */ }
        throw error
      }
    }
  }

  /**
   * Run a synchronous unit of work inside one `BEGIN IMMEDIATE` transaction.
   * There are no awaits inside: the single Node process is the only writer.
   */
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* transaction may already be closed */ }
      throw error
    }
  }

  getMessage(conversationId, id) {
    return this.stmt.getMessage.get(conversationId, id)
  }

  threadExists(conversationId, threadId) {
    return this.stmt.threadExists.get(conversationId, threadId) !== undefined
  }

  conversationExists(conversationId) {
    return this.stmt.conversationExists.get(conversationId) !== undefined
  }

  ensureConversation(conversationId, createdAt) {
    this.stmt.ensureConversation.run(conversationId, createdAt)
  }

  nextSeq(conversationId) {
    return Number(this.stmt.nextSeq.get(conversationId).next)
  }

  headSeq(conversationId) {
    return Number(this.stmt.headSeq.get(conversationId).head)
  }

  insertMessage({ id, conversationId, threadId, seq, fromType, fromId, kind, payloadJson, correlationId, createdAt }) {
    this.stmt.insertMessage.run(id, conversationId, threadId, seq, fromType, fromId, kind, payloadJson, correlationId, createdAt, ENVELOPE_SCHEMA_VERSION)
  }

  insertAudit({ actorType, actorId, action, conversationId, messageId, kind, timestamp, payloadHash = null }) {
    this.stmt.insertAudit.run(actorType, actorId, action, conversationId, messageId, kind, timestamp, payloadHash)
  }

  listMessages(conversationId, afterSeq, limit) {
    return this.stmt.listMessages.all(conversationId, afterSeq, limit)
  }

  listMessagesByThread(conversationId, threadId, afterSeq, limit) {
    return this.stmt.listMessagesByThread.all(conversationId, threadId, afterSeq, limit)
  }

  getWorkerEvent(conversationId, id) {
    return this.stmt.getWorkerEvent.get(conversationId, id)
  }

  insertWorkerEvent({ id, conversationId, threadId, fromId, type, payloadJson, correlationId, createdAt, expiresAt }) {
    this.stmt.insertWorkerEvent.run(id, conversationId, threadId, fromId, type, payloadJson, correlationId, createdAt, expiresAt)
  }

  listWorkerEvents(conversationId, afterEvent, limit) {
    return this.stmt.listWorkerEvents.all(conversationId, afterEvent, limit)
  }

  listWorkerEventsByThread(conversationId, threadId, afterEvent, limit) {
    return this.stmt.listWorkerEventsByThread.all(conversationId, threadId, afterEvent, limit)
  }

  replayWorkerEvents(conversationId, afterEvent, threadId = null) {
    return threadId === null
      ? this.stmt.listWorkerEventsForReplay.all(conversationId, afterEvent)
      : this.stmt.listWorkerEventsForReplayByThread.all(conversationId, threadId, afterEvent)
  }

  /** Delete every worker event whose expires_at <= nowIso. Returns the number deleted. */
  pruneExpiredEvents(nowIso) {
    return Number(this.stmt.pruneExpiredEvents.run(nowIso).changes)
  }

  oldestEventSeq() {
    const row = this.stmt.oldestEventSeq.get()
    return row && row.oldest !== null && row.oldest !== undefined ? Number(row.oldest) : null
  }

  /** Smallest retained event_seq strictly greater than `cursor`, or null when none is retained. */
  nextRetainedEventSeq(cursor) {
    const row = this.stmt.nextRetainedEventSeq.get(cursor)
    return row && row.next !== null && row.next !== undefined ? Number(row.next) : null
  }

  /** Highest event_seq ever assigned (AUTOINCREMENT high-water mark; survives pruning). */
  lastEventSeq() {
    const row = this.stmt.lastEventSeq.get()
    return row && row.seq !== undefined && row.seq !== null ? Number(row.seq) : 0
  }

  getDeadLetterByMessage(conversationId, messageId) {
    return this.stmt.getDeadLetterByMessage.get(conversationId, messageId)
  }

  getDeadLetterById(id) {
    return this.stmt.getDeadLetterById.get(id)
  }

  insertDeadLetter({ messageId, conversationId, threadId, fromType, fromId, kind, payloadJson, correlationId, reason, createdAt, replayedAt = null }) {
    const result = this.stmt.insertDeadLetter.run(messageId, conversationId, threadId, fromType, fromId, kind, payloadJson, correlationId, reason, createdAt, replayedAt)
    return Number(result.lastInsertRowid)
  }

  markDeadLetterReplayed(id, replayedAt) {
    return Number(this.stmt.markDeadLetterReplayed.run(replayedAt, id).changes)
  }

  listDeadLetters(afterId, limit) {
    return this.stmt.listDeadLetters.all(afterId, limit)
  }

  listConversations(afterId, limit) {
    if (afterId !== null && afterId !== undefined && typeof afterId === 'string' && afterId.length > 0) {
      return this.stmt.listConversations.all(afterId, limit)
    }
    return this.stmt.listConversationsFirstPage.all(limit)
  }

  getApprovalById(id) {
    return this.stmt.getApprovalById.get(id)
  }

  insertApproval({ id, conversationId, threadId, requesterId, summary, actionJson, correlationId, expiresAt, createdAt, updatedAt }) {
    this.stmt.insertApproval.run(id, conversationId, threadId, requesterId, summary, actionJson, correlationId, expiresAt, createdAt, updatedAt)
  }

  /** Filtered, approval_no-ordered page of approvals. Callers pass only validated filter values. */
  listApprovals({ status = null, conversationId = null, threadId = null, afterApprovalNo = 0, limit = 50 } = {}) {
    const where = ['approval_no > ?']
    const params = [afterApprovalNo]
    if (status !== null) { where.push('status = ?'); params.push(status) }
    if (conversationId !== null) { where.push('conversation_id = ?'); params.push(conversationId) }
    if (threadId !== null) { where.push('thread_id = ?'); params.push(threadId) }
    const sql = `SELECT * FROM approvals WHERE ${where.join(' AND ')} ORDER BY approval_no ASC LIMIT ?`
    return this.db.prepare(sql).all(...params, limit)
  }

  /**
   * Lazy/background expiry: transition every due pending approval to `expired`
   * with a version CAS and one `approval.expired` audit row (system/bus).
   * MUST be called inside a transaction. Re-running it never re-audits or bumps
   * the version of an already-expired row. Returns the array of newly expired
   * approval rows (full DB rows, approval_no order) so callers can broadcast
   * approval notifications AFTER the transaction commits. An empty array means
   * no transition happened (and no audit row was written).
   */
  expireDueApprovals(nowIso) {
    const due = this.stmt.listDueApprovals.all(nowIso)
    const transitioned = []
    for (const row of due) {
      const changes = Number(this.stmt.expireApproval.run(nowIso, row.id, row.version).changes)
      if (changes !== 1) continue
      this.insertAudit({
        actorType: 'system',
        actorId: 'bus',
        action: 'approval.expired',
        conversationId: row.conversation_id,
        messageId: row.id,
        kind: 'expired',
        timestamp: nowIso,
        payloadHash: null,
      })
      const updated = this.stmt.getApprovalById.get(row.id)
      if (updated) transitioned.push(updated)
    }
    return transitioned
  }

  /** CAS pending→approved/rejected on the expected version. Returns the number of rows changed (0/1). */
  decideApproval({ id, expectedVersion, status, decidedAt, decidedBy, note, updatedAt }) {
    return Number(this.stmt.decideApproval.run(status, decidedAt, decidedBy, note, updatedAt, id, expectedVersion).changes)
  }

  /** CAS pending→cancelled on the expected version. Returns the number of rows changed (0/1). */
  cancelApproval({ id, expectedVersion, cancelledAt, cancelledBy, reason, updatedAt }) {
    return Number(this.stmt.cancelApproval.run(cancelledAt, cancelledBy, reason, updatedAt, id, expectedVersion).changes)
  }

  /* ---------------------------------------------- S5 read-only metric aggregates */

  /** Message counts grouped by the two bounded label dimensions (kind, from_type). */
  messageCountsByKindAndFrom() {
    return this.db.prepare('SELECT kind, from_type, COUNT(*) AS count FROM messages GROUP BY kind, from_type').all()
  }

  workerEventCount() {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM worker_events').get().count)
  }

  deadLetterCount() {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM dead_letters').get().count)
  }

  approvalCountsByStatus() {
    return this.db.prepare('SELECT status, COUNT(*) AS count FROM approvals GROUP BY status').all()
  }

  /** PRAGMA page_count * page_size, in bytes. */
  dbSizeBytes() {
    const pageCount = Number(this.db.prepare('PRAGMA page_count').get().page_count)
    const pageSize = Number(this.db.prepare('PRAGMA page_size').get().page_size)
    return pageCount * pageSize
  }

  close() {
    this.db.close()
  }
}
