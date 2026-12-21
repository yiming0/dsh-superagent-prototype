import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  agent,
  getDeadLetters,
  getMessages,
  getWorkerEvents,
  httpRequest,
  human,
  makeTempDir,
  postMessage,
  postWorkerEvent,
  readAll,
  replayDeadLetter,
  runCli,
  sleep,
  startBus,
  writePrincipals,
  wsConnect,
} from './helpers.mjs'

const agent2 = Object.freeze({ id: 'worker-two', kind: 'agent', token: 'bus-test-worker-two-token-0123456789' })

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

const MESSAGE_KEYS = ['schema_version', 'id', 'conversation', 'thread', 'seq', 'from', 'kind', 'payload', 'correlation_id', 'created_at'].sort()
const EVENT_KEYS = ['schema_version', 'seq', 'id', 'conversation', 'thread', 'from', 'type', 'payload', 'correlation_id', 'created_at'].sort()
const DEAD_LETTER_KEYS = ['dead_letter_id', 'id', 'conversation', 'thread', 'from', 'kind', 'payload', 'correlation_id', 'reason', 'created_at', 'replayed_at'].sort()

/** The exact DDL shipped by the S1 bus (schema v1). Used to build real pre-upgrade fixtures. */
const V1_SCHEMA = `
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
CREATE TABLE messages (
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
CREATE INDEX messages_thread ON messages (conversation_id, thread_id, seq);
CREATE TABLE audit_log (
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

async function withBus(options, fn) {
  const bus = await startBus(options)
  try {
    return await fn(bus)
  } finally {
    await bus.stop()
    bus.cleanup()
  }
}

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* ignore */ }
}

describe('schema migrations (current version v3)', () => {
  test('a fresh database is created at v3 with the migration ledger and all tables/columns', async () => {
    const dir = makeTempDir()
    const bus = await startBus({ dir })
    try {
      assert.equal((await httpRequest(bus, { path: '/healthz' })).status, 200)
      await bus.stop()
      const db = new DatabaseSync(bus.dbPath)
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
        assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal')
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
        assert.deepEqual(tables, ['approvals', 'audit_log', 'conversations', 'dead_letters', 'messages', 'schema_migrations', 'sqlite_sequence', 'worker_events'])

        const ledger = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
        assert.deepEqual(ledger.map((row) => row.version), [1, 2, 3])
        for (const row of ledger) {
          assert.equal(new Date(row.applied_at).toISOString(), row.applied_at)
          assert.equal(typeof row.description, 'string')
          assert.ok(row.description.length > 0)
        }
        assert.match(ledger[0].description, /S1 baseline/)
        assert.match(ledger[1].description, /S2/)
        assert.match(ledger[2].description, /S3/)

        const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name)
        assert.deepEqual(columns('messages'), ['id', 'conversation_id', 'thread_id', 'seq', 'from_type', 'from_id', 'kind', 'payload_json', 'correlation_id', 'created_at', 'schema_version'])
        assert.deepEqual(columns('audit_log'), ['id', 'actor_type', 'actor_id', 'action', 'conversation_id', 'message_id', 'kind', 'timestamp', 'payload_hash'])
        assert.deepEqual(columns('worker_events'), ['event_seq', 'id', 'conversation_id', 'thread_id', 'from_id', 'type', 'payload_json', 'correlation_id', 'created_at', 'expires_at'])
        assert.deepEqual(columns('dead_letters'), ['id', 'message_id', 'conversation_id', 'thread_id', 'from_type', 'from_id', 'kind', 'payload_json', 'correlation_id', 'reason', 'created_at', 'replayed_at'])
        assert.deepEqual(columns('schema_migrations'), ['version', 'applied_at', 'description'])
        assert.deepEqual(columns('approvals'), ['approval_no', 'id', 'conversation_id', 'thread_id', 'requester_id', 'summary', 'action_json', 'correlation_id', 'status', 'version', 'expires_at', 'created_at', 'updated_at', 'decided_at', 'decided_by', 'decision_note', 'cancelled_at', 'cancelled_by', 'cancel_reason'])
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      cleanupDir(dir)
    }
  })

  test('a real v1 database is migrated in place: data, seq, idempotency and audit survive; S2 features work on it', async () => {
    const dir = makeTempDir()
    const principals = writePrincipals(dir)
    const dbPath = join(dir, 'bus.sqlite')
    const t0 = '2026-12-01T00:00:00.000Z'
    const fixture = new DatabaseSync(dbPath)
    try {
      fixture.exec(V1_SCHEMA)
      fixture.exec('PRAGMA user_version = 1')
      fixture.prepare('INSERT INTO conversations (id, created_at) VALUES (?, ?)').run('legacy', t0)
      const insertMessage = fixture.prepare(`INSERT INTO messages (id, conversation_id, thread_id, seq, from_type, from_id, kind, payload_json, correlation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      insertMessage.run('old-root', 'legacy', 'old-root', 1, 'human', 'alice', 'command', '{"text":"legacy command"}', null, t0)
      insertMessage.run('old-reply', 'legacy', 'old-root', 2, 'agent', 'orchestrator', 'status', '{"text":"legacy status"}', 'legacy-corr', t0)
      const insertAudit = fixture.prepare('INSERT INTO audit_log (actor_type, actor_id, action, conversation_id, message_id, kind, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)')
      insertAudit.run('human', 'alice', 'message.created', 'legacy', 'old-root', 'command', t0)
      insertAudit.run('agent', 'orchestrator', 'message.created', 'legacy', 'old-reply', 'status', t0)
      const v1Tables = fixture.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
      assert.deepEqual(v1Tables, ['audit_log', 'conversations', 'messages', 'sqlite_sequence'], 'fixture must be a genuine v1 database')
    } finally {
      fixture.close()
    }

    let bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'v1-port.json') })
    try {
      const migrated = await getMessages(bus, agent.token, 'legacy')
      assert.equal(migrated.status, 200)
      assert.deepEqual(migrated.json.items.map((item) => item.id), ['old-root', 'old-reply'])
      assert.deepEqual(migrated.json.items.map((item) => item.seq), [1, 2])
      assert.deepEqual(migrated.json.items.map((item) => item.schema_version), [1, 1])
      assert.deepEqual(migrated.json.items[0], {
        schema_version: 1,
        id: 'old-root',
        conversation: 'legacy',
        thread: 'old-root',
        seq: 1,
        from: { type: 'human', id: 'alice' },
        kind: 'command',
        payload: { text: 'legacy command' },
        correlation_id: null,
        created_at: t0,
      })
      assert.equal(migrated.json.items[1].correlation_id, 'legacy-corr')
      assert.equal(migrated.json.next_seq, 2)
      assert.equal(migrated.json.head_seq, 2)

      // Idempotency over migrated rows: identical replay returns the original row and seq; changed content conflicts.
      const replay = await postMessage(bus, human.token, { id: 'old-root', conversation: 'legacy', kind: 'command', payload: { text: 'legacy command' } })
      assert.equal(replay.status, 200)
      assert.deepEqual(replay.json, migrated.json.items[0])
      assert.equal((await postMessage(bus, human.token, { id: 'old-root', conversation: 'legacy', kind: 'command', payload: { text: 'tampered' } })).status, 409)

      // New writes continue the existing per-conversation seq and get S2 fields.
      const follow = await postMessage(bus, human.token, { id: 'new-follow', conversation: 'legacy', thread: 'old-root', kind: 'command', payload: { text: 'after migration' } })
      assert.equal(follow.status, 200)
      assert.equal(follow.json.seq, 3)
      assert.equal(follow.json.schema_version, 1)
      const status = await postMessage(bus, agent.token, { id: 'new-status', conversation: 'legacy', thread: 'old-root', kind: 'status', payload: { text: 'after migration status' } })
      assert.equal(status.status, 200)
      assert.equal(status.json.seq, 4)

      // S2 worker events and dead letters work on the migrated database without disturbing message seq.
      const event = await postWorkerEvent(bus, agent.token, { id: 'mig-ev', conversation: 'legacy', thread: 'old-root', type: 'status', payload: { text: 'migrated event' } })
      assert.equal(event.status, 200)
      assert.equal(event.json.seq, 1)
      assert.equal(event.json.schema_version, 1)
      assert.equal(event.json.from.id, 'orchestrator')
      const dead = await postMessage(bus, human.token, { id: 'mig-dead', conversation: 'legacy', kind: 'future_kind', payload: { text: 'migrated dead letter' } })
      assert.equal(dead.status, 202)
      assert.equal(dead.json.dead_letter.reason, 'unknown_kind')

      const all = await readAll(bus, agent.token, 'legacy')
      assert.deepEqual(all.items.map((item) => item.seq), [1, 2, 3, 4])
      assert.equal(all.headSeq, 4)
      await bus.stop()

      const db = new DatabaseSync(dbPath)
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
        const ledger = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
        assert.deepEqual(ledger.map((row) => row.version), [1, 2, 3])
        assert.match(ledger[0].description, /S1 baseline/)
        assert.match(ledger[0].description, /backfilled/)
        assert.match(ledger[1].description, /S2/)
        assert.ok(!ledger[1].description.includes('backfilled'))
        assert.match(ledger[2].description, /S3/)
        assert.ok(!ledger[2].description.includes('backfilled'))
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM approvals').get().count, 0)

        const messageRows = db.prepare('SELECT * FROM messages ORDER BY conversation_id, seq').all()
        assert.deepEqual(messageRows.map((row) => row.id), ['old-root', 'old-reply', 'new-follow', 'new-status'])
        assert.deepEqual(messageRows.map((row) => row.seq), [1, 2, 3, 4])
        assert.deepEqual(messageRows.map((row) => row.payload_json), [
          '{"text":"legacy command"}', '{"text":"legacy status"}', '{"text":"after migration"}', '{"text":"after migration status"}',
        ])
        assert.deepEqual(messageRows.map((row) => row.schema_version), [1, 1, 1, 1])

        const auditRows = db.prepare('SELECT * FROM audit_log ORDER BY id').all()
        assert.deepEqual(auditRows.map((row) => row.action), [
          'message.created', 'message.created', 'message.created', 'message.created', 'worker_event.created', 'dead_letter.received',
        ])
        // Old S1 audit rows keep a NULL hash; new S2 rows carry SHA-256 over their canonical payload_json.
        assert.equal(auditRows[0].payload_hash, null)
        assert.equal(auditRows[1].payload_hash, null)
        for (const row of auditRows.slice(2)) assert.match(row.payload_hash, /^[0-9a-f]{64}$/)
        const messagePayload = new Map(messageRows.map((row) => [row.id, row.payload_json]))
        assert.equal(auditRows[2].payload_hash, sha256(messagePayload.get('new-follow')))
        assert.equal(auditRows[3].payload_hash, sha256(messagePayload.get('new-status')))
        const eventRow = db.prepare('SELECT * FROM worker_events').get()
        assert.equal(eventRow.id, 'mig-ev')
        assert.equal(auditRows[4].payload_hash, sha256(eventRow.payload_json))
        const deadRow = db.prepare('SELECT * FROM dead_letters').get()
        assert.equal(deadRow.message_id, 'mig-dead')
        assert.equal(auditRows[5].payload_hash, sha256(deadRow.payload_json))
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      cleanupDir(dir)
    }
  })

  test('user_version greater than 3 is still refused as unsupported_schema_version', async () => {
    const dir = makeTempDir()
    try {
      const principals = writePrincipals(dir)
      const dbPath = join(dir, 'bus.sqlite')
      const db = new DatabaseSync(dbPath)
      db.exec('PRAGMA user_version = 4')
      db.close()
      const result = await runCli(['--port', '0', '--db', dbPath, '--principals', principals, '--port-file', join(dir, 'port.json')])
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /unsupported_schema_version/)
      const check = new DatabaseSync(dbPath)
      try { assert.equal(check.prepare('PRAGMA user_version').get().user_version, 4, 'a newer database is left untouched') } finally { check.close() }
    } finally {
      cleanupDir(dir)
    }
  })
})

describe('message v2: schema_version, thread filters and head_seq', () => {
  test('schema_version is always 1 in envelopes; requests accept only optional numeric 1', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-sv'
      const defaulted = await postMessage(bus, human.token, { id: 'sv-default', conversation, kind: 'command', payload: { text: 'default version' } })
      assert.equal(defaulted.status, 200)
      assert.equal(defaulted.json.schema_version, 1)
      assert.deepEqual(Object.keys(defaulted.json).sort(), MESSAGE_KEYS)

      const explicit = await postMessage(bus, human.token, { id: 'sv-one', conversation, kind: 'command', payload: { text: 'explicit version' }, schema_version: 1 })
      assert.equal(explicit.status, 200)
      assert.equal(explicit.json.schema_version, 1)
      assert.equal(explicit.json.seq, 2)

      const bad = 'conv-sv-bad'
      for (const schemaVersion of [2, 0, -1, 1.5, '1', null, true, [1]]) {
        const response = await postMessage(bus, human.token, { id: 'sv-bad', conversation: bad, kind: 'command', payload: { text: 'nope' }, schema_version: schemaVersion })
        assert.equal(response.status, 400, `schema_version=${JSON.stringify(schemaVersion)}`)
        assert.equal(response.json.error.code, 'unsupported_schema_version')
        assert.equal(response.json.error.message.includes('nope'), false)
      }
      // Unknown fields/from remain rejected with the existing codes.
      const unknown = await postMessage(bus, human.token, { id: 'sv-unknown', conversation: bad, kind: 'command', payload: { text: 'x' }, extra: 1 })
      assert.equal(unknown.status, 400)
      assert.equal(unknown.json.error.code, 'unknown_field')
      const from = await postMessage(bus, human.token, { id: 'sv-from', conversation: bad, kind: 'command', payload: { text: 'x' }, from: { type: 'human', id: 'alice' } })
      assert.equal(from.status, 400)
      assert.equal(from.json.error.code, 'forbidden_field')
      // An unsupported schema_version wins over dead-letter capture for an unknown kind.
      const unknownKind = await postMessage(bus, human.token, { id: 'sv-dl', conversation: bad, kind: 'future_kind', payload: { text: 'x' }, schema_version: 2 })
      assert.equal(unknownKind.status, 400)
      assert.equal(unknownKind.json.error.code, 'unsupported_schema_version')
      // An unknown kind with schema_version 1 is a valid dead letter.
      const goodDead = await postMessage(bus, human.token, { id: 'sv-dl-ok', conversation: bad, kind: 'future_kind', payload: { text: 'x' }, schema_version: 1 })
      assert.equal(goodDead.status, 202)

      const badHistory = await getMessages(bus, human.token, bad)
      assert.deepEqual(badHistory.json, { items: [], next_seq: 0, head_seq: 0 })
      const history = await getMessages(bus, agent.token, conversation)
      assert.deepEqual(history.json.items.map((item) => item.schema_version), [1, 1])
    })
  })

  test('thread= filters messages while keeping seq order/after_seq; head_seq is the conversation-wide high-water mark', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-head'
      const specs = [
        { id: 'root-a', kind: 'command', thread: undefined, text: 'root a', actor: human },
        { id: 'st-a', kind: 'status', thread: 'root-a', text: 'status a', actor: agent },
        { id: 'root-b', kind: 'command', thread: undefined, text: 'root b', actor: human },
        { id: 'follow-a', kind: 'command', thread: 'root-a', text: 'follow a', actor: human },
        { id: 'res-b', kind: 'result', thread: 'root-b', text: 'result b', actor: agent },
        { id: 'follow-a-2', kind: 'command', thread: 'root-a', text: 'follow a 2', actor: human },
      ]
      const created = []
      for (const spec of specs) {
        const body = { id: spec.id, conversation, kind: spec.kind, payload: { text: spec.text } }
        if (spec.thread !== undefined) body.thread = spec.thread
        const response = await postMessage(bus, spec.actor.token, body)
        assert.equal(response.status, 200, response.text)
        created.push(response.json)
      }
      assert.deepEqual(created.map((item) => item.seq), [1, 2, 3, 4, 5, 6])
      assert.deepEqual(created.map((item) => item.thread), ['root-a', 'root-a', 'root-b', 'root-a', 'root-b', 'root-a'])

      const all = await getMessages(bus, agent.token, conversation)
      assert.deepEqual(all.json.items.map((item) => item.seq), [1, 2, 3, 4, 5, 6])
      assert.equal(all.json.next_seq, 6)
      assert.equal(all.json.head_seq, 6)

      const threadA = await getMessages(bus, agent.token, conversation, '?thread=root-a')
      assert.deepEqual(threadA.json.items.map((item) => item.seq), [1, 2, 4, 6])
      assert.ok(threadA.json.items.every((item) => item.thread === 'root-a'))
      assert.equal(threadA.json.next_seq, 6)
      assert.equal(threadA.json.head_seq, 6)
      assert.deepEqual(threadA.json.items, [created[0], created[1], created[3], created[5]])

      const pageA = await getMessages(bus, agent.token, conversation, '?thread=root-a&after_seq=2&limit=2')
      assert.deepEqual(pageA.json.items.map((item) => item.seq), [4, 6])
      assert.equal(pageA.json.next_seq, 6)
      assert.equal(pageA.json.head_seq, 6)

      // Tiny pages over the thread never leak other threads, never duplicate and never skip.
      const pages = []
      let cursor = 0
      for (let guard = 0; guard < 10; guard++) {
        const page = await getMessages(bus, agent.token, conversation, `?thread=root-a&after_seq=${cursor}&limit=2`)
        pages.push(...page.json.items.map((item) => item.seq))
        assert.equal(page.json.head_seq, 6)
        if (page.json.items.length === 0) break
        cursor = page.json.next_seq
      }
      assert.deepEqual(pages, [1, 2, 4, 6])

      const exhaustedA = await getMessages(bus, agent.token, conversation, '?thread=root-a&after_seq=6')
      assert.deepEqual(exhaustedA.json, { items: [], next_seq: 6, head_seq: 6 })
      // head_seq is still the conversation high-water mark even when after_seq is beyond it (or thread filters nothing).
      const beyondA = await getMessages(bus, agent.token, conversation, '?thread=root-a&after_seq=100')
      assert.deepEqual(beyondA.json, { items: [], next_seq: 100, head_seq: 6 })
      const beyondAll = await getMessages(bus, agent.token, conversation, '?after_seq=100')
      assert.deepEqual(beyondAll.json, { items: [], next_seq: 100, head_seq: 6 })

      const threadB1 = await getMessages(bus, agent.token, conversation, '?thread=root-b&limit=1')
      assert.deepEqual(threadB1.json.items.map((item) => item.seq), [3])
      assert.equal(threadB1.json.next_seq, 3)
      assert.equal(threadB1.json.head_seq, 6)
      const threadB2 = await getMessages(bus, agent.token, conversation, '?thread=root-b&after_seq=3&limit=1')
      assert.deepEqual(threadB2.json.items.map((item) => item.seq), [5])
      assert.equal(threadB2.json.next_seq, 5)
      assert.equal(threadB2.json.head_seq, 6)
      const threadB3 = await getMessages(bus, agent.token, conversation, '?thread=root-b&after_seq=5&limit=1')
      assert.deepEqual(threadB3.json, { items: [], next_seq: 5, head_seq: 6 })

      const missingThread = await getMessages(bus, agent.token, conversation, '?thread=does-not-exist')
      assert.deepEqual(missingThread.json, { items: [], next_seq: 0, head_seq: 6 })
      const missingConversation = await getMessages(bus, agent.token, 'conv-head-missing', '?thread=root-a&after_seq=9')
      assert.deepEqual(missingConversation.json, { items: [], next_seq: 9, head_seq: 0 })

      for (const [query, code] of [
        ['?thread=bad%20thread', 'invalid_thread'],
        ['?thread=', 'invalid_thread'],
        ['?thread=root-a&thread=root-b', 'invalid_query'],
        ['?thread=root-a&foo=1', 'invalid_query'],
        ['?thread=root-a&after_seq=-1', 'invalid_after_seq'],
        ['?thread=root-a&limit=0', 'invalid_limit'],
      ]) {
        const response = await getMessages(bus, agent.token, conversation, query)
        assert.equal(response.status, 400, query)
        assert.equal(response.json.error.code, code, query)
      }

      // Worker events never change message seq or head_seq.
      const event = await postWorkerEvent(bus, agent.token, { id: 'head-ev', conversation, thread: 'root-a', type: 'status', payload: { text: 'no message seq' } })
      assert.equal(event.status, 200)
      const afterEvent = await getMessages(bus, agent.token, conversation, '?thread=root-a')
      assert.equal(afterEvent.json.head_seq, 6)
      assert.equal(afterEvent.json.items.length, 4)
    })
  })
})

describe('worker events: REST, idempotency, TTL and audit', () => {
  test('POST /v1/worker-events is agent-only, strictly validated, DLP-guarded and returns the complete event object', async () => {
    await withBus({ entries: [human, agent, agent2] }, async (bus) => {
      const conversation = 'conv-evval'
      const root = await postMessage(bus, human.token, { id: 'evv-root', conversation, kind: 'command', payload: { text: 'root for events' } })
      assert.equal(root.status, 200)
      const validEvent = { id: 'ev-1', conversation, thread: 'evv-root', type: 'thinking', payload: { text: 'hmm', nested: { b: 2, a: [1, 2] }, flag: true }, correlation_id: 'ticket-1' }

      // Role and authentication.
      const humanAttempt = await postWorkerEvent(bus, human.token, validEvent)
      assert.equal(humanAttempt.status, 403)
      assert.equal(humanAttempt.json.error.code, 'forbidden_role')
      const noAuth = await httpRequest(bus, { method: 'POST', path: '/v1/worker-events', body: validEvent })
      assert.equal(noAuth.status, 401)
      assert.equal(noAuth.json.error.code, 'unauthorized')
      assert.equal((await httpRequest(bus, { method: 'POST', path: '/v1/worker-events', token: 'wrong', body: validEvent })).status, 401)
      assert.equal((await getWorkerEvents(bus, undefined, conversation)).status, 401)
      assert.equal((await getWorkerEvents(bus, 'wrong', conversation)).status, 401)

      // Strict body validation.
      const cases = [
        [{ ...validEvent, id: 'evv-1', thread: undefined }, 400, 'invalid_thread'],
        [{ ...validEvent, id: 'evv-2', thread: 'missing-thread' }, 404, 'thread_not_found'],
        [{ ...validEvent, id: 'evv-3', conversation: 'conv-evval-missing' }, 404, 'conversation_not_found'],
        [{ ...validEvent, id: 'evv-4', type: undefined }, 400, 'invalid_event_type'],
        [{ ...validEvent, id: 'evv-5', type: 'command' }, 400, 'invalid_event_type'],
        [{ ...validEvent, id: 'evv-6', type: 7 }, 400, 'invalid_event_type'],
        [{ ...validEvent, id: 'evv-7', payload: undefined }, 400, 'invalid_event_payload'],
        [{ ...validEvent, id: 'evv-8', payload: [] }, 400, 'invalid_event_payload'],
        [{ ...validEvent, id: 'evv-9', payload: 'text' }, 400, 'invalid_event_payload'],
        [{ ...validEvent, id: 'evv-10', payload: null }, 400, 'invalid_event_payload'],
        [{ ...validEvent, id: 'bad id' }, 400, 'invalid_event_id'],
        [{ ...validEvent, id: 'evv-11', conversation: 'bad conv' }, 400, 'invalid_conversation'],
        [{ ...validEvent, id: 'evv-12', correlation_id: 42 }, 400, 'invalid_correlation_id'],
        [{ ...validEvent, id: 'evv-13', correlation_id: 'line\nbreak' }, 400, 'invalid_correlation_id'],
        [{ ...validEvent, id: 'evv-14', extra: true }, 400, 'unknown_field'],
        [{ ...validEvent, id: 'evv-15', from: { type: 'agent', id: 'orchestrator' } }, 400, 'forbidden_field'],
        [{ ...validEvent, id: 'evv-16', schema_version: 2 }, 400, 'unsupported_schema_version'],
        [{ ...validEvent, id: 'evv-17', type: 'thinking', payload: { text: 'x'.repeat(17_000) } }, 413, 'event_payload_too_large'],
      ]
      for (const [body, status, code] of cases) {
        const response = await postWorkerEvent(bus, agent.token, body)
        assert.equal(response.status, status, `${code}: ${response.text}`)
        assert.equal(response.json.error.code, code, `${code}: ${response.text}`)
      }

      // DLP over serialized payload and ids: rejected before any SQL write.
      const canary = 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00'
      const dlpCases = [
        { ...validEvent, id: 'evv-dlp-1', payload: { text: canary } },
        { ...validEvent, id: 'evv-dlp-2', payload: { nested: { deeper: [canary] } } },
        { ...validEvent, id: 'evv-dlp-3', correlation_id: `c-${canary}` },
        { ...validEvent, id: canary, type: 'status' },
      ]
      for (const body of dlpCases) {
        const response = await postWorkerEvent(bus, agent.token, body)
        assert.equal(response.status, 422, response.text)
        assert.equal(response.json.error.code, 'dlp_rejected')
        assert.ok(!response.text.includes('ghp_'))
        assert.ok(!response.text.includes('Aa11Bb22'))
      }

      const empty = await getWorkerEvents(bus, human.token, conversation)
      assert.deepEqual(empty.json, { items: [], next_event: 0, oldest_event: null, last_event: 0, resync_required: false }, 'no rejected attempt may store an event')

      // Successful write: complete event object, schema_version 1, global seq 1, from derived from the token.
      const created = await postWorkerEvent(bus, agent.token, validEvent)
      assert.equal(created.status, 200)
      assert.deepEqual(Object.keys(created.json).sort(), EVENT_KEYS)
      assert.equal(created.json.schema_version, 1)
      assert.equal(created.json.seq, 1)
      assert.equal(created.json.id, 'ev-1')
      assert.equal(created.json.conversation, conversation)
      assert.equal(created.json.thread, 'evv-root')
      assert.deepEqual(created.json.from, { type: 'agent', id: 'orchestrator' })
      assert.equal(created.json.type, 'thinking')
      assert.deepEqual(created.json.payload, validEvent.payload)
      assert.equal(created.json.correlation_id, 'ticket-1')
      assert.equal(new Date(created.json.created_at).toISOString(), created.json.created_at)

      const explicitSchema = await postWorkerEvent(bus, agent.token, { id: 'ev-2', conversation, thread: 'evv-root', type: 'done', payload: {}, schema_version: 1 })
      assert.equal(explicitSchema.status, 200)
      assert.equal(explicitSchema.json.seq, 2)
      assert.deepEqual(explicitSchema.json.payload, {})
      assert.equal(explicitSchema.json.correlation_id, null)
      assert.deepEqual(explicitSchema.json.from, { type: 'agent', id: 'orchestrator' })

      const listed = await getWorkerEvents(bus, human.token, conversation)
      assert.equal(listed.status, 200)
      assert.deepEqual(Object.keys(listed.json).sort(), ['items', 'last_event', 'next_event', 'oldest_event', 'resync_required'])
      assert.deepEqual(listed.json.items, [created.json, explicitSchema.json])
      assert.equal(listed.json.next_event, 2)
      assert.equal(listed.json.oldest_event, 1)
      assert.equal(listed.json.last_event, 2)
      assert.equal(listed.json.resync_required, false)

      // Worker events do not consume message seq or change message head_seq.
      const messages = await getMessages(bus, human.token, conversation)
      assert.deepEqual(messages.json, { items: [root.json], next_seq: 1, head_seq: 1 })
      const follow = await postMessage(bus, human.token, { id: 'evv-follow', conversation, thread: 'evv-root', kind: 'command', payload: { text: 'follow-up' } })
      assert.equal(follow.status, 200)
      assert.equal(follow.json.seq, 2)
      const eventsAfterMessage = await getWorkerEvents(bus, human.token, conversation)
      assert.deepEqual(eventsAfterMessage.json.items.map((item) => item.seq), [1, 2])
    })
  })

  test('event_seq is global and monotonic; pagination, thread filtering, idempotency and conflicts', async () => {
    await withBus({ entries: [human, agent, agent2] }, async (bus) => {
      const convA = 'conv-evmain'
      const convB = 'conv-evother'
      assert.equal((await postMessage(bus, human.token, { id: 'evmain-root-a', conversation: convA, kind: 'command', payload: { text: 'a' } })).status, 200)
      assert.equal((await postMessage(bus, human.token, { id: 'evmain-root-b', conversation: convA, kind: 'command', payload: { text: 'b' } })).status, 200)
      assert.equal((await postMessage(bus, human.token, { id: 'evother-root', conversation: convB, kind: 'command', payload: { text: 'other' } })).status, 200)

      const order = [
        { id: 'a-1', conversation: convA, thread: 'evmain-root-a', type: 'thinking', payload: { n: 1, nested: { b: 2, a: 1 } } },
        { id: 'a-2', conversation: convA, thread: 'evmain-root-a', type: 'status', payload: { n: 2 } },
        { id: 'b-1', conversation: convB, thread: 'evother-root', type: 'tool_call', payload: { n: 3 } },
        { id: 'a-3', conversation: convA, thread: 'evmain-root-b', type: 'tool_result', payload: { n: 4 } },
        { id: 'a-4', conversation: convA, thread: 'evmain-root-a', type: 'done', payload: { n: 5 } },
        { id: 'b-2', conversation: convB, thread: 'evother-root', type: 'error', payload: { n: 6 } },
      ]
      const posted = []
      for (const body of order) {
        const response = await postWorkerEvent(bus, agent.token, body)
        assert.equal(response.status, 200, response.text)
        posted.push(response.json)
      }
      // event_seq is global (not per conversation): 1..6 in commit order, across both conversations.
      assert.deepEqual(posted.map((event) => event.seq), [1, 2, 3, 4, 5, 6])
      assert.deepEqual(posted.map((event) => event.id), order.map((body) => body.id))

      // Conversation-scoped listing, ascending by global seq.
      const allA = await getWorkerEvents(bus, human.token, convA, '?after_event=0&limit=100')
      assert.deepEqual(allA.json.items.map((event) => event.seq), [1, 2, 4, 5])
      assert.deepEqual(allA.json.items.map((event) => event.id), ['a-1', 'a-2', 'a-3', 'a-4'])
      assert.equal(allA.json.next_event, 5)
      assert.equal(allA.json.oldest_event, 1)

      const page1 = await getWorkerEvents(bus, human.token, convA, '?after_event=0&limit=2')
      assert.deepEqual(page1.json.items.map((event) => event.seq), [1, 2])
      assert.equal(page1.json.next_event, 2)
      assert.equal(page1.json.oldest_event, 1)
      const page2 = await getWorkerEvents(bus, human.token, convA, `?after_event=${page1.json.next_event}&limit=2`)
      assert.deepEqual(page2.json.items.map((event) => event.seq), [4, 5])
      assert.equal(page2.json.next_event, 5)
      const page3 = await getWorkerEvents(bus, human.token, convA, '?after_event=5&limit=2')
      assert.deepEqual(page3.json, { items: [], next_event: 5, oldest_event: 1, last_event: 6, resync_required: false })

      // after_event in the middle (global seq cursor) returns strictly greater seqs.
      const middle = await getWorkerEvents(bus, human.token, convA, '?after_event=2&limit=1')
      assert.deepEqual(middle.json.items.map((event) => event.seq), [4])
      assert.equal(middle.json.next_event, 4)

      // Thread filter within conversation A.
      const threadB = await getWorkerEvents(bus, human.token, convA, '?thread_id=evmain-root-b')
      assert.deepEqual(threadB.json.items.map((event) => event.id), ['a-3'])
      assert.deepEqual(threadB.json.items.map((event) => event.seq), [4])
      assert.equal(threadB.json.oldest_event, 1, 'oldest_event is the global retained minimum')
      const threadFilteredPage = await getWorkerEvents(bus, human.token, convA, '?thread_id=evmain-root-a&after_event=2&limit=2')
      assert.deepEqual(threadFilteredPage.json.items.map((event) => event.seq), [5])
      assert.equal(threadFilteredPage.json.next_event, 5)
      const missingThread = await getWorkerEvents(bus, human.token, convA, '?thread_id=no-such-thread&after_event=3')
      assert.deepEqual(missingThread.json, { items: [], next_event: 3, oldest_event: 1, last_event: 6, resync_required: false })
      const missingConversation = await getWorkerEvents(bus, human.token, 'conv-evmain-missing')
      assert.deepEqual(missingConversation.json, { items: [], next_event: 0, oldest_event: 1, last_event: 6, resync_required: false })

      // Query validation.
      for (const [query, code] of [
        ['?after_event=-1', 'invalid_after_event'],
        ['?after_event=abc', 'invalid_after_event'],
        ['?after_event=1.5', 'invalid_after_event'],
        ['?after_event=01', 'invalid_after_event'],
        ['?after_event=9007199254740992', 'invalid_after_event'],
        ['?limit=0', 'invalid_limit'],
        ['?limit=abc', 'invalid_limit'],
        ['?thread_id=bad%20thread', 'invalid_thread'],
        ['?foo=1', 'invalid_query'],
        ['?after_event=0&after_event=1', 'invalid_query'],
        ['?limit=1&limit=2', 'invalid_query'],
      ]) {
        const response = await getWorkerEvents(bus, human.token, convA, query)
        assert.equal(response.status, 400, query)
        assert.equal(response.json.error.code, code, query)
      }
      const hugeLimit = await getWorkerEvents(bus, human.token, convA, '?limit=10000')
      assert.equal(hugeLimit.status, 200)
      assert.deepEqual(hugeLimit.json.items.map((event) => event.seq), [1, 2, 4, 5])

      // Idempotent replay: same conversation, id, sender, type, thread, canonical payload and correlation -> original.
      const original = posted[0]
      const replay = await postWorkerEvent(bus, agent.token, { ...order[0] })
      assert.equal(replay.status, 200)
      assert.deepEqual(replay.json, original)
      // Canonical payload comparison: reordered nested keys are the same content.
      const reordered = await postWorkerEvent(bus, agent.token, { id: 'a-1', conversation: convA, thread: 'evmain-root-a', type: 'thinking', payload: { nested: { a: 1, b: 2 }, n: 1 } })
      assert.deepEqual(reordered.json, original)

      // Any difference on the same (conversation, id) is 409 event_id_conflict.
      const conflicts = [
        { ...order[0], payload: { n: 999 } },
        { ...order[0], type: 'status' },
        { ...order[0], thread: 'evmain-root-b' },
        { ...order[0], correlation_id: 'different' },
      ]
      for (const body of conflicts) {
        const response = await postWorkerEvent(bus, agent.token, body)
        assert.equal(response.status, 409, JSON.stringify(body))
        assert.equal(response.json.error.code, 'event_id_conflict')
      }
      // Same id + same fields from a different agent principal is also a conflict.
      const otherAgent = await postWorkerEvent(bus, agent2.token, { ...order[0] })
      assert.equal(otherAgent.status, 409)
      assert.equal(otherAgent.json.error.code, 'event_id_conflict')
      // A different agent can create its own new event, with from.id reflecting its token.
      const agent2Event = await postWorkerEvent(bus, agent2.token, { id: 'a-5', conversation: convA, thread: 'evmain-root-a', type: 'status', payload: { n: 7 } })
      assert.equal(agent2Event.status, 200)
      assert.equal(agent2Event.json.seq, 7)
      assert.deepEqual(agent2Event.json.from, { type: 'agent', id: 'worker-two' })

      // Idempotency is scoped per conversation: the same event id may exist independently in conversation B.
      const sameIdElsewhere = await postWorkerEvent(bus, agent.token, { ...order[0], conversation: convB, thread: 'evother-root' })
      assert.equal(sameIdElsewhere.status, 200)
      assert.equal(sameIdElsewhere.json.seq, 8)
      assert.equal(sameIdElsewhere.json.id, 'a-1')

      // Nothing above consumed a message seq or added message rows.
      assert.deepEqual((await getMessages(bus, human.token, convA)).json.head_seq, 2)
      assert.deepEqual((await getWorkerEvents(bus, human.token, convA, '?limit=100')).json.items.map((event) => event.seq), [1, 2, 4, 5, 7])
    })
  })

  test('TTL: expires_at = created_at + ttl; expired events are pruned on writes/reads, hidden, and AUTOINCREMENT keeps seq monotonic', async () => {
    await withBus({ extraArgs: ['--worker-event-ttl-ms', '600'] }, async (bus) => {
      const conversation = 'conv-ttl'
      assert.equal((await postMessage(bus, human.token, { id: 'ttl-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)

      const first = await postWorkerEvent(bus, agent.token, { id: 'ttl-1', conversation, thread: 'ttl-root', type: 'thinking', payload: { text: 'one' } })
      assert.equal(first.status, 200)
      assert.equal(first.json.seq, 1)

      // While the bus is running, a second SQLite reader can inspect the persisted expiry (WAL).
      const db = new DatabaseSync(bus.dbPath)
      try {
        const row = db.prepare('SELECT created_at, expires_at FROM worker_events WHERE id = ?').get('ttl-1')
        assert.equal(row.created_at, first.json.created_at)
        assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), 600)
      } finally {
        db.close()
      }

      const visible = await getWorkerEvents(bus, human.token, conversation)
      assert.deepEqual(visible.json.items.map((event) => event.id), ['ttl-1'])
      assert.equal(visible.json.oldest_event, 1)

      await sleep(800)
      // A read prunes expired rows and never returns them.
      const expired = await getWorkerEvents(bus, human.token, conversation)
      assert.deepEqual(expired.json, { items: [], next_event: 0, oldest_event: null, last_event: 1, resync_required: false })
      const check = new DatabaseSync(bus.dbPath)
      try { assert.equal(check.prepare('SELECT COUNT(*) AS count FROM worker_events').get().count, 0) } finally { check.close() }

      // AUTOINCREMENT does not reuse seqs after pruning.
      const second = await postWorkerEvent(bus, agent.token, { id: 'ttl-2', conversation, thread: 'ttl-root', type: 'status', payload: { text: 'two' } })
      assert.equal(second.status, 200)
      assert.equal(second.json.seq, 2)
      const third = await postWorkerEvent(bus, agent.token, { id: 'ttl-3', conversation, thread: 'ttl-root', type: 'done', payload: { text: 'three' } })
      assert.equal(third.status, 200)
      assert.equal(third.json.seq, 3)

      await sleep(800)
      // A write prunes expired rows before inserting (no intervening read needed).
      const fourth = await postWorkerEvent(bus, agent.token, { id: 'ttl-4', conversation, thread: 'ttl-root', type: 'done', payload: { text: 'four' } })
      assert.equal(fourth.status, 200)
      assert.equal(fourth.json.seq, 4)
      const afterWritePrune = await getWorkerEvents(bus, human.token, conversation)
      assert.deepEqual(afterWritePrune.json.items.map((event) => event.id), ['ttl-4'])
      assert.equal(afterWritePrune.json.oldest_event, 4)

      // Once the original row has expired it is no longer an idempotency record: the same POST creates a new event with a new seq.
      await sleep(800)
      const afterExpiryReplay = await postWorkerEvent(bus, agent.token, { id: 'ttl-4', conversation, thread: 'ttl-root', type: 'done', payload: { text: 'four' } })
      assert.equal(afterExpiryReplay.status, 200)
      assert.equal(afterExpiryReplay.json.seq, 5)
      assert.equal(afterExpiryReplay.json.id, 'ttl-4')
    })
  })

  test('REST polling exposes last_event and resync_required using the same cursor-continuity rule as SSE', async () => {
    await withBus({ extraArgs: ['--worker-event-ttl-ms', '900'] }, async (bus) => {
      const conversation = 'conv-gap'
      assert.equal((await postMessage(bus, human.token, { id: 'gap-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      for (const id of ['gap-1', 'gap-2', 'gap-3']) {
        const created = await postWorkerEvent(bus, agent.token, { id, conversation, thread: 'gap-root', type: 'thinking', payload: {} })
        assert.equal(created.status, 200)
      }

      // Contiguous retained window: every cursor that has its next event present needs no resync.
      const fromStart = await getWorkerEvents(bus, human.token, conversation, '?after_event=0')
      assert.deepEqual(fromStart.json.items.map((event) => event.seq), [1, 2, 3])
      assert.equal(fromStart.json.next_event, 3)
      assert.equal(fromStart.json.oldest_event, 1)
      assert.equal(fromStart.json.last_event, 3)
      assert.equal(fromStart.json.resync_required, false, 'explicit after_event=0 never asks for resync')

      const fromOne = await getWorkerEvents(bus, human.token, conversation, '?after_event=1')
      assert.deepEqual(fromOne.json.items.map((event) => event.seq), [2, 3])
      assert.equal(fromOne.json.next_event, 3)
      assert.equal(fromOne.json.last_event, 3)
      assert.equal(fromOne.json.resync_required, false)

      const atLast = await getWorkerEvents(bus, human.token, conversation, '?after_event=3')
      assert.deepEqual(atLast.json, { items: [], next_event: 3, oldest_event: 1, last_event: 3, resync_required: false })

      const aheadWhileRetained = await getWorkerEvents(bus, human.token, conversation, '?after_event=4')
      assert.deepEqual(aheadWhileRetained.json, { items: [], next_event: 4, oldest_event: 1, last_event: 3, resync_required: true })

      // Whole window expires (TTL 900ms): after the next poll prunes everything, an old cursor is a gap, not "no news".
      await sleep(1200)
      const stale = await getWorkerEvents(bus, human.token, conversation, '?after_event=1')
      assert.deepEqual(stale.json, { items: [], next_event: 1, oldest_event: null, last_event: 3, resync_required: true })
      const staleAhead = await getWorkerEvents(bus, human.token, conversation, '?after_event=9')
      assert.deepEqual(staleAhead.json, { items: [], next_event: 9, oldest_event: null, last_event: 3, resync_required: true })
      // cursor === last assigned: nothing newer was ever assigned, so the client is current even with an empty table.
      const current = await getWorkerEvents(bus, human.token, conversation, '?after_event=3')
      assert.deepEqual(current.json, { items: [], next_event: 3, oldest_event: null, last_event: 3, resync_required: false })
      // Explicit cursor 0 never asks for resync, even with nothing retained.
      const zero = await getWorkerEvents(bus, human.token, conversation, '?after_event=0')
      assert.deepEqual(zero.json, { items: [], next_event: 0, oldest_event: null, last_event: 3, resync_required: false })

      // A new event (seq 4, AUTOINCREMENT does not reuse pruned seqs): cursor 3 becomes contiguous again; cursor 1 still has a hole.
      const fourth = await postWorkerEvent(bus, agent.token, { id: 'gap-4', conversation, thread: 'gap-root', type: 'done', payload: {} })
      assert.equal(fourth.status, 200)
      assert.equal(fourth.json.seq, 4)
      const contiguous = await getWorkerEvents(bus, human.token, conversation, '?after_event=3')
      assert.deepEqual(contiguous.json.items.map((event) => event.seq), [4])
      assert.equal(contiguous.json.resync_required, false)
      assert.equal(contiguous.json.last_event, 4)
      assert.equal(contiguous.json.oldest_event, 4)
      const gapped = await getWorkerEvents(bus, human.token, conversation, '?after_event=1')
      assert.deepEqual(gapped.json.items.map((event) => event.seq), [4])
      assert.equal(gapped.json.resync_required, true, 'event 2 was pruned, so cursor 1 cannot continue contiguously')
      assert.equal(gapped.json.last_event, 4)

      // Thread/conversation filters do not change the continuity decision (it is a property of the global cursor).
      const filteredContiguous = await getWorkerEvents(bus, human.token, conversation, '?after_event=3&thread_id=gap-root')
      assert.equal(filteredContiguous.json.resync_required, false)
      assert.deepEqual(filteredContiguous.json.items.map((event) => event.seq), [4])
      const filteredGap = await getWorkerEvents(bus, human.token, conversation, '?after_event=1&thread_id=does-not-exist')
      assert.equal(filteredGap.json.resync_required, true)
      assert.deepEqual(filteredGap.json.items, [])
    })
  })

  test('audit payload_hash, body-free logs and DB bytes for messages, worker events and dead letters', async () => {
    const dir = makeTempDir()
    const bus = await startBus({ dir })
    try {
      const conversation = 'conv-audit2'
      const messageMarker = 'msg-body-marker-audit-77'
      const eventMarker = 'event-body-marker-audit-88'
      const deadMarker = 'dead-body-marker-audit-99'
      const canary = 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00'

      const message = await postMessage(bus, human.token, { id: 'aud-root', conversation, kind: 'command', payload: { text: messageMarker } })
      assert.equal(message.status, 200)
      const event = await postWorkerEvent(bus, agent.token, { id: 'aud-ev', conversation, thread: 'aud-root', type: 'tool_call', payload: { text: eventMarker, nested: { value: 42 } }, correlation_id: 'aud-corr' })
      assert.equal(event.status, 200)
      const dead = await postMessage(bus, human.token, { id: 'aud-dead', conversation, kind: 'future_audit', payload: { text: deadMarker } })
      assert.equal(dead.status, 202)

      // DLP canaries in worker events and dead-letter candidates are rejected and never stored.
      const badEvent = await postWorkerEvent(bus, agent.token, { id: 'aud-ev-bad', conversation, thread: 'aud-root', type: 'error', payload: { text: `token ${canary}` } })
      assert.equal(badEvent.status, 422)
      assert.equal(badEvent.json.error.code, 'dlp_rejected')
      assert.ok(!badEvent.text.includes('ghp_'))
      const badDead = await postMessage(bus, human.token, { id: 'aud-dead-bad', conversation, kind: 'future_audit', payload: { text: `token ${canary}` } })
      assert.equal(badDead.status, 422)
      assert.ok(!badDead.text.includes('ghp_'))
      const deadLetters = await getDeadLetters(bus, agent.token)
      assert.deepEqual(deadLetters.json.items.map((item) => item.id), ['aud-dead'])

      const logs = bus.stdout() + bus.stderr()
      for (const marker of [messageMarker, eventMarker, deadMarker, canary, 'Aa11Bb22', 'nested', 'aud-corr']) {
        assert.ok(!logs.includes(marker), `logs leaked: ${marker}`)
      }
      assert.ok(logs.includes('/v1/worker-events'))
      assert.ok(logs.includes('dead_letter'))
      const stdoutLines = bus.stdout().split(/\r?\n/).filter((line) => line.length > 0)
      assert.equal(stdoutLines.length, 1)
      assert.ok(stdoutLines[0].startsWith('LOCAL_SESSION_BUS_LISTENING '))
      for (const line of bus.stderr().split(/\r?\n/).filter((entry) => entry.trim().startsWith('{'))) JSON.parse(line)

      await bus.stop()
      for (const suffix of ['', '-wal', '-shm']) {
        let bytes
        try { bytes = readFileSync(`${bus.dbPath}${suffix}`) } catch { bytes = Buffer.alloc(0) }
        for (const secret of [canary, 'Aa11Bb22', 'ghp_']) {
          assert.equal(bytes.includes(Buffer.from(secret, 'utf8')), false, `${suffix || 'main'} leaked ${secret}`)
        }
      }

      const db = new DatabaseSync(bus.dbPath)
      try {
        const auditRows = db.prepare('SELECT * FROM audit_log ORDER BY id').all()
        assert.deepEqual(auditRows.map((row) => row.action), ['message.created', 'worker_event.created', 'dead_letter.received'])
        const messageRow = db.prepare('SELECT * FROM messages WHERE id = ?').get('aud-root')
        assert.equal(auditRows[0].actor_type, 'human')
        assert.equal(auditRows[0].actor_id, 'alice')
        assert.equal(auditRows[0].payload_hash, sha256(messageRow.payload_json))
        assert.equal(auditRows[0].payload_hash, sha256(JSON.stringify({ text: messageMarker })))

        const eventRow = db.prepare('SELECT * FROM worker_events WHERE id = ?').get('aud-ev')
        assert.equal(eventRow.payload_json, '{"nested":{"value":42},"text":"event-body-marker-audit-88"}', 'payload is stored canonically with sorted keys')
        assert.equal(auditRows[1].actor_type, 'agent')
        assert.equal(auditRows[1].actor_id, 'orchestrator')
        assert.equal(auditRows[1].kind, 'tool_call')
        assert.equal(auditRows[1].message_id, 'aud-ev')
        assert.equal(auditRows[1].payload_hash, sha256(eventRow.payload_json))
        assert.equal(auditRows[1].payload_hash.length, 64)

        const deadRow = db.prepare('SELECT * FROM dead_letters WHERE message_id = ?').get('aud-dead')
        assert.equal(auditRows[2].actor_type, 'human')
        assert.equal(auditRows[2].actor_id, 'alice')
        assert.equal(auditRows[2].kind, 'future_audit')
        assert.equal(auditRows[2].payload_hash, sha256(deadRow.payload_json))

        // Audit rows contain metadata and hashes only; never body markers or correlation ids.
        for (const row of auditRows) {
          const serialized = JSON.stringify(row)
          for (const secret of [messageMarker, eventMarker, deadMarker, canary, 'aud-corr', 'nested']) {
            assert.ok(!serialized.includes(secret), `audit_log leaked: ${secret}`)
          }
        }
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      cleanupDir(dir)
    }
  })
})

describe('dead-letter queue', () => {
  test('unknown kinds from humans and agents become 202 dead letters; known kinds keep their 400/403 rules; idempotency/conflict/pagination/DLP', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-dl'
      const root = await postMessage(bus, human.token, { id: 'dl-root', conversation, kind: 'command', payload: { text: 'hello root' } })
      assert.equal(root.status, 200)
      const reply = await postMessage(bus, agent.token, { id: 'dl-reply', conversation, thread: 'dl-root', kind: 'status', payload: { text: 'hello reply' } })
      assert.equal(reply.status, 200)

      // Human unknown kind: 202 dead letter, no message seq, no message row.
      const humanBody = { id: 'dl-human', conversation, kind: 'future_approval', payload: { text: 'please approve' } }
      const humanDead = await postMessage(bus, human.token, humanBody)
      assert.equal(humanDead.status, 202)
      assert.deepEqual(Object.keys(humanDead.json), ['dead_letter'])
      const humanLetter = humanDead.json.dead_letter
      assert.equal(humanLetter.id, 'dl-human')
      assert.equal(humanLetter.reason, 'unknown_kind')
      assert.equal(humanLetter.replayed_at, null)
      assert.equal(humanLetter.conversation, conversation)
      assert.equal(humanLetter.thread, null)
      assert.deepEqual(humanLetter.from, { type: 'human', id: 'alice' })
      assert.equal(humanLetter.kind, 'future_approval')
      assert.deepEqual(humanLetter.payload, { text: 'please approve' })
      assert.equal(humanLetter.correlation_id, null)
      assert.equal(new Date(humanLetter.received_at).toISOString(), humanLetter.received_at)
      assert.equal(humanLetter.received_at, humanLetter.created_at)
      assert.ok(Number.isInteger(humanLetter.dead_letter_id))

      // Agent unknown kind with a thread: still just a dead letter (not an authorization bypass).
      const agentDead = await postMessage(bus, agent.token, { id: 'dl-agent', conversation, thread: 'dl-root', kind: 'control', payload: { text: 'do x' }, correlation_id: 'c-1' })
      assert.equal(agentDead.status, 202)
      assert.equal(agentDead.json.dead_letter.thread, 'dl-root')
      assert.deepEqual(agentDead.json.dead_letter.from, { type: 'agent', id: 'orchestrator' })
      assert.equal(agentDead.json.dead_letter.correlation_id, 'c-1')

      // Unknown kind with a dangling thread and without a client id are accepted as dead letters (shape-only validation).
      const dangling = await postMessage(bus, human.token, { id: 'dl-dangling', conversation, thread: 'ghost-thread', kind: 'some_future_kind', payload: { text: 'dangling thread' } })
      assert.equal(dangling.status, 202)
      assert.equal(dangling.json.dead_letter.thread, 'ghost-thread')
      const generated = await postMessage(bus, human.token, { conversation, kind: 'another_future_kind', payload: { text: 'no client id' } })
      assert.equal(generated.status, 202)
      assert.match(generated.json.dead_letter.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

      // Message seq/history untouched by dead letters.
      const history = await getMessages(bus, agent.token, conversation)
      assert.deepEqual(history.json.items.map((item) => item.id), ['dl-root', 'dl-reply'])
      assert.deepEqual(history.json.items.map((item) => item.seq), [1, 2])
      assert.equal(history.json.head_seq, 2)

      // Known kinds keep the existing role rules and never enter the dead-letter queue.
      const knownBadHuman = await postMessage(bus, human.token, { id: 'dl-known-bad-1', conversation, thread: 'dl-root', kind: 'status', payload: { text: 'x' } })
      assert.equal(knownBadHuman.status, 403)
      assert.equal(knownBadHuman.json.error.code, 'forbidden_kind')
      const knownBadAgent = await postMessage(bus, agent.token, { id: 'dl-known-bad-2', conversation, kind: 'command', payload: { text: 'x' } })
      assert.equal(knownBadAgent.status, 403)
      assert.equal(knownBadAgent.json.error.code, 'forbidden_kind')

      // Malformed / non-string kinds are still plain 400s (not dead letters).
      for (const [id, kind] of [[undefined, undefined], ['dl-bad-1', ''], ['dl-bad-2', 7], ['dl-bad-3', 'bad kind'], ['dl-bad-4', 'x'.repeat(129)]]) {
        const body = { conversation, payload: { text: 'x' } }
        if (id !== undefined) body.id = id
        if (kind !== undefined) body.kind = kind
        const response = await postMessage(bus, human.token, body)
        assert.equal(response.status, 400, JSON.stringify(kind))
        assert.equal(response.json.error.code, 'invalid_kind')
      }
      const badSchema = await postMessage(bus, human.token, { id: 'dl-bad-schema', conversation, kind: 'future_kind', payload: { text: 'x' }, schema_version: 2 })
      assert.equal(badSchema.status, 400)
      assert.equal(badSchema.json.error.code, 'unsupported_schema_version')

      // DLP is still enforced for dead letters (payload and ids) and nothing is stored.
      const canary = 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00'
      for (const body of [
        { id: 'dl-dlp-1', conversation, kind: 'future_kind', payload: { text: `secret ${canary}` } },
        { id: 'dl-dlp-2', conversation, kind: 'future_kind', payload: { text: 'x' }, correlation_id: canary },
        { id: canary, conversation, kind: 'future_kind', payload: { text: 'x' } },
      ]) {
        const response = await postMessage(bus, human.token, body)
        assert.equal(response.status, 422, response.text)
        assert.equal(response.json.error.code, 'dlp_rejected')
        assert.ok(!response.text.includes('ghp_'))
      }

      // Idempotent replay of an unknown-kind POST returns the original 202 record; any difference conflicts.
      const replay = await postMessage(bus, human.token, humanBody)
      assert.equal(replay.status, 202)
      assert.deepEqual(replay.json, humanDead.json)
      expectConflict(await postMessage(bus, human.token, { ...humanBody, payload: { text: 'changed' } }))
      expectConflict(await postMessage(bus, human.token, { ...humanBody, kind: 'other_future_kind' }))
      expectConflict(await postMessage(bus, human.token, { ...humanBody, correlation_id: 'c-9' }))
      expectConflict(await postMessage(bus, agent.token, { ...humanBody }))
      expectConflict(await postMessage(bus, agent.token, { id: 'dl-agent', conversation, thread: 'dl-root', kind: 'control', payload: { text: 'changed' }, correlation_id: 'c-1' }))
      // A dead letter may not shadow an existing stored message id in the same conversation.
      expectConflict(await postMessage(bus, human.token, { id: 'dl-root', conversation, kind: 'future_kind', payload: { text: 'hello root' } }))

      // Listing: ordered by dead_letter_id ascending, with the documented item shape.
      const full = await getDeadLetters(bus, agent.token, '?limit=10000')
      assert.equal(full.status, 200)
      assert.deepEqual(Object.keys(full.json).sort(), ['items', 'next'])
      const ids = full.json.items.map((item) => item.id)
      assert.deepEqual(ids.slice(0, 4), ['dl-human', 'dl-agent', 'dl-dangling', generated.json.dead_letter.id])
      assert.equal(new Set(ids).size, ids.length)
      assert.ok(!ids.includes('dl-dlp-1') && !ids.includes('dl-dlp-2') && !ids.includes(canary))
      for (const item of full.json.items) {
        assert.deepEqual(Object.keys(item).sort(), DEAD_LETTER_KEYS)
        assert.equal(item.reason, 'unknown_kind')
        assert.equal(item.replayed_at, null)
      }
      const idsAscending = full.json.items.map((item) => item.dead_letter_id)
      assert.deepEqual(idsAscending, [...idsAscending].sort((a, b) => a - b))
      assert.equal(full.json.next, idsAscending[idsAscending.length - 1])

      // Pagination by dead_letter_id via after + limit.
      const seen = []
      let after = 0
      for (let guard = 0; guard < 20; guard++) {
        const page = await getDeadLetters(bus, human.token, `?after=${after}&limit=2`)
        assert.equal(page.status, 200)
        seen.push(...page.json.items)
        if (page.json.items.length === 0) break
        assert.equal(page.json.next, page.json.items[page.json.items.length - 1].dead_letter_id)
        after = page.json.next
      }
      assert.deepEqual(seen.map((item) => item.dead_letter_id), idsAscending)
      assert.deepEqual(seen.map((item) => item.id), ids)
      const exhausted = await getDeadLetters(bus, human.token, `?after=${after}`)
      assert.deepEqual(exhausted.json, { items: [], next: after })

      for (const [query, code] of [
        ['?after=-1', 'invalid_after'],
        ['?after=abc', 'invalid_after'],
        ['?after=1.5', 'invalid_after'],
        ['?after=01', 'invalid_after'],
        ['?limit=0', 'invalid_limit'],
        ['?limit=abc', 'invalid_limit'],
        ['?foo=1', 'invalid_query'],
        ['?after=0&after=1', 'invalid_query'],
        ['?limit=1&limit=2', 'invalid_query'],
      ]) {
        const response = await getDeadLetters(bus, human.token, query)
        assert.equal(response.status, 400, query)
        assert.equal(response.json.error.code, code, query)
      }
      assert.equal((await getDeadLetters(bus, undefined)).status, 401)

      // Replaying an unknown kind is refused; replay is human-only; missing/malformed ids are refused.
      const deadLetterId = humanLetter.dead_letter_id
      const notReplayable = await replayDeadLetter(bus, human.token, deadLetterId)
      assert.equal(notReplayable.status, 409)
      assert.equal(notReplayable.json.error.code, 'kind_not_replayable')
      const agentReplay = await replayDeadLetter(bus, agent.token, deadLetterId)
      assert.equal(agentReplay.status, 403)
      assert.equal(agentReplay.json.error.code, 'forbidden_role')
      const missing = await replayDeadLetter(bus, human.token, 999999)
      assert.equal(missing.status, 404)
      assert.equal(missing.json.error.code, 'dead_letter_not_found')
      for (const bad of ['abc', '0', '-1', '1.5']) {
        const response = await replayDeadLetter(bus, human.token, bad)
        assert.equal(response.status, 400, bad)
        assert.equal(response.json.error.code, 'invalid_dead_letter_id')
      }
      assert.equal((await replayDeadLetter(bus, undefined, deadLetterId)).status, 401)
      const unchanged = await getDeadLetters(bus, human.token)
      assert.equal(unchanged.json.items.find((item) => item.dead_letter_id === deadLetterId).replayed_at, null)
      assert.equal((await getMessages(bus, human.token, conversation)).json.head_seq, 2)
    })
  })

  test('dead letters and messages share a bidirectional (conversation, id) namespace; replay is the only exemption', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-ns'

      // Dead letter first: known-kind writes with the same id must now conflict.
      const deadBody = { id: 'ns-1', conversation, kind: 'future_kind', payload: { text: 'first as dead' } }
      const dead = await postMessage(bus, human.token, deadBody)
      assert.equal(dead.status, 202)
      for (const body of [
        { id: 'ns-1', conversation, kind: 'command', payload: { text: 'then as known message' } },
        { id: 'ns-1', conversation, kind: 'command', payload: { text: 'first as dead' } },
      ]) {
        const conflict = await postMessage(bus, human.token, body)
        assert.equal(conflict.status, 409, conflict.text)
        assert.equal(conflict.json.error.code, 'id_conflict')
      }
      // Concurrent known-kind attempts for the reserved id all conflict too.
      const knownConcurrent = await Promise.all(Array.from({ length: 4 }, () => postMessage(bus, human.token, {
        id: 'ns-1', conversation, kind: 'command', payload: { text: 'race known' },
      })))
      for (const response of knownConcurrent) {
        assert.equal(response.status, 409)
        assert.equal(response.json.error.code, 'id_conflict')
      }
      // Idempotent unknown-kind repeats still return the original 202 record (even concurrently).
      const deadRepeats = await Promise.all(Array.from({ length: 4 }, () => postMessage(bus, human.token, deadBody)))
      for (const response of deadRepeats) {
        assert.equal(response.status, 202)
        assert.deepEqual(response.json, dead.json)
      }
      // The dead letter also blocks an *agent* known-kind message with that id.
      assert.equal((await postMessage(bus, human.token, { id: 'ns-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      const agentBlocked = await postMessage(bus, agent.token, { id: 'ns-1', conversation, thread: 'ns-root', kind: 'status', payload: { text: 'agent status' } })
      assert.equal(agentBlocked.status, 409)
      assert.equal(agentBlocked.json.error.code, 'id_conflict')
      let history = await getMessages(bus, agent.token, conversation)
      assert.deepEqual(history.json.items.map((item) => item.id), ['ns-root'])
      assert.equal(history.json.head_seq, 1)
      let letters = await getDeadLetters(bus, human.token, '?limit=1000')
      assert.deepEqual(letters.json.items.map((item) => item.id), ['ns-1'])
      assert.equal(letters.json.items[0].replayed_at, null)

      // Reverse direction (message first → dead-letter capture with the same id conflicts) and normal idempotency.
      const knownBody = { id: 'ns-2', conversation, kind: 'command', payload: { text: 'known first' } }
      const known = await postMessage(bus, human.token, knownBody)
      assert.equal(known.status, 200)
      assert.equal(known.json.seq, 2)
      const deadConflict = await postMessage(bus, human.token, { id: 'ns-2', conversation, kind: 'future_kind', payload: { text: 'known first' } })
      assert.equal(deadConflict.status, 409)
      assert.equal(deadConflict.json.error.code, 'id_conflict')
      const knownAgain = await postMessage(bus, human.token, knownBody)
      assert.equal(knownAgain.status, 200)
      assert.deepEqual(knownAgain.json, known.json)

      // Concurrent race between a known message and an unknown-kind dead letter for the same fresh id:
      // exactly one side wins, the other gets 409 id_conflict, and retrying either request is stable.
      const winners = []
      for (let index = 0; index < 6; index++) {
        const id = `ns-race-${index}`
        const knownAttempt = { id, conversation, kind: 'command', payload: { text: 'race known' } }
        const deadAttempt = { id, conversation, thread: 'ns-root', kind: 'future_race', payload: { text: 'race dead' } }
        const [knownResponse, deadResponse] = await Promise.all([
          postMessage(bus, human.token, knownAttempt),
          postMessage(bus, agent.token, deadAttempt),
        ])
        const statuses = [knownResponse.status, deadResponse.status].sort((left, right) => left - right)
        const validRace = (statuses[0] === 200 && statuses[1] === 409) || (statuses[0] === 202 && statuses[1] === 409)
        assert.ok(validRace, `race ${id}: unexpected ${statuses.join(',')} (${knownResponse.text} | ${deadResponse.text})`)
        const knownWon = knownResponse.status === 200
        const winner = knownWon ? knownResponse : deadResponse
        const winnerBody = knownWon ? knownAttempt : deadAttempt
        const loser = knownWon ? deadResponse : knownResponse
        const loserBody = knownWon ? deadAttempt : knownAttempt
        assert.equal(loser.status, 409)
        assert.equal(loser.json.error.code, 'id_conflict')
        // Repeating the losing request still conflicts; repeating the winning request is idempotent.
        const loserAgain = await postMessage(bus, knownWon ? agent.token : human.token, loserBody)
        assert.equal(loserAgain.status, 409)
        assert.equal(loserAgain.json.error.code, 'id_conflict')
        const winnerAgain = await postMessage(bus, knownWon ? human.token : agent.token, winnerBody)
        assert.equal(winnerAgain.status, winner.status)
        assert.deepEqual(winnerAgain.json, winner.json)
        winners.push({ id, knownWon })
      }

      // Every id lives in exactly one namespace: never in both messages and dead letters.
      const allMessages = await readAll(bus, agent.token, conversation, 100)
      const allLetters = await getDeadLetters(bus, human.token, '?limit=1000')
      const messageIds = new Set(allMessages.items.map((item) => item.id))
      const deadIds = new Set(allLetters.json.items.map((item) => item.id))
      for (const { id, knownWon } of winners) {
        assert.equal(messageIds.has(id), knownWon, `message namespace for ${id}`)
        assert.equal(deadIds.has(id), !knownWon, `dead-letter namespace for ${id}`)
      }
      assert.equal(messageIds.has('ns-1'), false)
      assert.equal(deadIds.has('ns-1'), true)
      assert.equal(messageIds.has('ns-2'), true)
      assert.equal(deadIds.has('ns-2'), false)
      assert.equal(messageIds.has('ns-root'), true)
      assert.equal(deadIds.has('ns-root'), false)
      // Message seqs stay contiguous: dead letters never consume one.
      assert.deepEqual(allMessages.items.map((item) => item.seq), Array.from({ length: allMessages.items.length }, (_, index) => index + 1))
      assert.equal(allMessages.headSeq, allMessages.items.length)
    })
  })

  test('replay of known-kind dead letters preserves the original sender, goes through normal message rules/wake/audit, and is idempotent', async () => {
    const dir = makeTempDir()
    const principals = writePrincipals(dir)
    const dbPath = join(dir, 'bus.sqlite')
    let bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'replay-port.json') })
    let ws
    try {
      const conversation = 'conv-replay'
      const seed = await postMessage(bus, human.token, { id: 'fixture-root', conversation, kind: 'command', payload: { text: 'root exists' } })
      assert.equal(seed.status, 200)
      await bus.stop()

      const createdAt = '2026-12-01T00:00:00.000Z'
      const fixture = new DatabaseSync(dbPath)
      let idA, idB, idC, idD, idE, idF, idG
      try {
        const insert = fixture.prepare(`INSERT INTO dead_letters
          (message_id, conversation_id, thread_id, from_type, from_id, kind, payload_json, correlation_id, reason, created_at, replayed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown_kind', ?, NULL)`)
        // Seeded rows simulate dead letters captured when these kinds were unknown; a later bus version now knows them.
        idA = Number(insert.run('replay-cmd', conversation, null, 'human', 'alice', 'command', '{"text":"replayed known command"}', null, createdAt).lastInsertRowid)
        idB = Number(insert.run('replay-status', conversation, 'fixture-root', 'agent', 'orchestrator', 'status', '{"text":"replayed status"}', 'corr-r', createdAt).lastInsertRowid)
        idC = Number(insert.run('replay-human-status', conversation, 'fixture-root', 'human', 'alice', 'status', '{"text":"not allowed"}', null, createdAt).lastInsertRowid)
        idD = Number(insert.run('replay-agent-cmd', conversation, null, 'agent', 'orchestrator', 'command', '{"text":"not allowed"}', null, createdAt).lastInsertRowid)
        idE = Number(insert.run('replay-status-null-thread', conversation, null, 'agent', 'orchestrator', 'status', '{"text":"no thread"}', null, createdAt).lastInsertRowid)
        idF = Number(insert.run('fixture-root', conversation, null, 'human', 'alice', 'command', '{"text":"conflicting payload"}', null, createdAt).lastInsertRowid)
        idG = Number(insert.run('replay-unknown', conversation, null, 'human', 'alice', 'future_kind', '{"text":"still unknown"}', null, createdAt).lastInsertRowid)
      } finally {
        fixture.close()
      }

      bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'replay-port-2.json') })
      ws = await wsConnect(bus, { token: human.token })
      assert.equal(ws.opened, true)

      // Replay a human command dead letter: new message seq 2, threadless command opens thread = id, wake + audit.
      // Two concurrent replay requests for the same dead letter: both return the same message,
      // only one message/seq/audit set is created, and only one wake is emitted.
      const replayAConcurrent = await Promise.all([replayDeadLetter(bus, human.token, idA), replayDeadLetter(bus, human.token, idA)])
      for (const response of replayAConcurrent) assert.equal(response.status, 200, response.text)
      assert.deepEqual(replayAConcurrent[1].json, replayAConcurrent[0].json)
      const replayA = replayAConcurrent[0]
      assert.equal(replayA.status, 200)
      assert.deepEqual(Object.keys(replayA.json).sort(), MESSAGE_KEYS)
      assert.equal(replayA.json.schema_version, 1)
      assert.equal(replayA.json.id, 'replay-cmd')
      assert.equal(replayA.json.conversation, conversation)
      assert.equal(replayA.json.thread, 'replay-cmd')
      assert.equal(replayA.json.seq, 2)
      assert.deepEqual(replayA.json.from, { type: 'human', id: 'alice' })
      assert.equal(replayA.json.kind, 'command')
      assert.deepEqual(replayA.json.payload, { text: 'replayed known command' })
      assert.equal(replayA.json.correlation_id, null)
      assert.equal(new Date(replayA.json.created_at).toISOString(), replayA.json.created_at)
      assert.deepEqual(await ws.nextMessage(), { type: 'wake', conversation_id: conversation, seq: 2, message_id: 'replay-cmd' })

      let letters = await getDeadLetters(bus, human.token, '?limit=1000')
      const itemA = () => letters.json.items.find((item) => item.dead_letter_id === idA)
      assert.equal(itemA().replayed_at, replayA.json.created_at)

      // Repeating the replay returns the same message, does not consume a seq, and emits no second wake.
      const replayAAgain = await replayDeadLetter(bus, human.token, idA)
      assert.equal(replayAAgain.status, 200)
      assert.deepEqual(replayAAgain.json, replayA.json)
      await ws.expectNoMessage(250)

      // The dead letter keeps reserving its id: a normal known-kind POST with that id is a 409,
      // not an idempotent 200. Only the replay endpoint (which exempts its own dead letter) may realize it.
      const normalAfterReplay = await postMessage(bus, human.token, { id: 'replay-cmd', conversation, kind: 'command', payload: { text: 'replayed known command' } })
      assert.equal(normalAfterReplay.status, 409)
      assert.equal(normalAfterReplay.json.error.code, 'id_conflict')
      const normalAfterReplayDiff = await postMessage(bus, human.token, { id: 'replay-cmd', conversation, kind: 'command', payload: { text: 'something else' } })
      assert.equal(normalAfterReplayDiff.status, 409)
      assert.equal(normalAfterReplayDiff.json.error.code, 'id_conflict')

      // Replay an agent status dead letter: the operator is human, but the resulting message preserves the original agent sender.
      const replayB = await replayDeadLetter(bus, human.token, idB)
      assert.equal(replayB.status, 200)
      assert.equal(replayB.json.id, 'replay-status')
      assert.equal(replayB.json.seq, 3)
      assert.equal(replayB.json.thread, 'fixture-root')
      assert.deepEqual(replayB.json.from, { type: 'agent', id: 'orchestrator' })
      assert.equal(replayB.json.kind, 'status')
      assert.deepEqual(replayB.json.payload, { text: 'replayed status' })
      assert.equal(replayB.json.correlation_id, 'corr-r')
      assert.deepEqual(await ws.nextMessage(), { type: 'wake', conversation_id: conversation, seq: 3, message_id: 'replay-status' })
      letters = await getDeadLetters(bus, human.token, '?limit=1000')
      const itemB = () => letters.json.items.find((item) => item.dead_letter_id === idB)
      assert.equal(itemB().replayed_at, replayB.json.created_at)
      const replayedAtB = itemB().replayed_at

      const replayBAgain = await replayDeadLetter(bus, human.token, idB)
      assert.equal(replayBAgain.status, 200)
      assert.deepEqual(replayBAgain.json, replayB.json)
      await ws.expectNoMessage(250)
      letters = await getDeadLetters(bus, human.token);
      assert.equal(letters.json.items.find((item) => item.dead_letter_id === idB).replayed_at, replayedAtB)

      // Known-kind dead letters still follow normal kind authorization, payload and thread rules.
      const forbiddenC = await replayDeadLetter(bus, human.token, idC)
      assert.equal(forbiddenC.status, 403)
      assert.equal(forbiddenC.json.error.code, 'forbidden_kind')
      const forbiddenD = await replayDeadLetter(bus, human.token, idD)
      assert.equal(forbiddenD.status, 403)
      assert.equal(forbiddenD.json.error.code, 'forbidden_kind')
      const noThread = await replayDeadLetter(bus, human.token, idE)
      assert.equal(noThread.status, 400)
      assert.equal(noThread.json.error.code, 'thread_required')
      const idConflict = await replayDeadLetter(bus, human.token, idF)
      assert.equal(idConflict.status, 409)
      assert.equal(idConflict.json.error.code, 'id_conflict')
      const stillUnknown = await replayDeadLetter(bus, human.token, idG)
      assert.equal(stillUnknown.status, 409)
      assert.equal(stillUnknown.json.error.code, 'kind_not_replayable')

      // None of the failed replays marked the dead letter or wrote a message/wake/audit.
      letters = await getDeadLetters(bus, human.token, '?limit=1000')
      for (const id of [idC, idD, idE, idF, idG]) {
        assert.equal(letters.json.items.find((item) => item.dead_letter_id === id).replayed_at, null, `dead letter ${id}`)
      }
      await ws.expectNoMessage(200)

      const history = await readAll(bus, agent.token, conversation)
      assert.deepEqual(history.items.map((item) => item.id), ['fixture-root', 'replay-cmd', 'replay-status'])
      assert.deepEqual(history.items.map((item) => item.seq), [1, 2, 3])
      assert.equal(history.headSeq, 3)

      await ws.close()
      ws = null
      await bus.stop()

      const db = new DatabaseSync(dbPath)
      try {
        const rows = db.prepare('SELECT * FROM dead_letters ORDER BY id').all()
        for (const row of rows) {
          if (row.id === idA) assert.equal(row.replayed_at, replayA.json.created_at)
          else if (row.id === idB) assert.equal(row.replayed_at, replayedAtB)
          else assert.equal(row.replayed_at, null, `row ${row.id}`)
        }
        const auditRows = db.prepare('SELECT * FROM audit_log ORDER BY id').all()
        assert.deepEqual(auditRows.map((row) => row.action), [
          'message.created', 'message.created', 'dead_letter.replayed', 'message.created', 'dead_letter.replayed',
        ])
        assert.deepEqual(auditRows.map((row) => row.message_id), ['fixture-root', 'replay-cmd', 'replay-cmd', 'replay-status', 'replay-status'])
        assert.equal(auditRows[1].actor_type, 'human')
        assert.equal(auditRows[1].payload_hash, sha256('{"text":"replayed known command"}'))
        assert.equal(auditRows[2].actor_type, 'human')
        assert.equal(auditRows[2].actor_id, 'alice')
        assert.equal(auditRows[2].payload_hash, sha256('{"text":"replayed known command"}'))
        assert.equal(auditRows[3].actor_type, 'agent')
        assert.equal(auditRows[3].actor_id, 'orchestrator')
        assert.equal(auditRows[3].payload_hash, sha256('{"text":"replayed status"}'))
        assert.equal(auditRows[4].actor_type, 'human')
        assert.equal(auditRows[4].actor_id, 'alice')
        assert.equal(auditRows[4].payload_hash, sha256('{"text":"replayed status"}'))
        // Duplicate replays produced no extra audit rows (exactly five rows above).
      } finally {
        db.close()
      }
    } finally {
      if (ws) await ws.close()
      await bus.stop()
      cleanupDir(dir)
    }
  })
})

function expectConflict(response) {
  assert.equal(response.status, 409, response.text)
  assert.equal(response.json.error.code, 'id_conflict')
}
