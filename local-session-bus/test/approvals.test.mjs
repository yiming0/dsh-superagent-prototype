import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  agent,
  cancelApproval,
  decideApproval,
  getApproval,
  getApprovals,
  getDeadLetters,
  getMessages,
  getWorkerEvents,
  httpRequest,
  human,
  makeTempDir,
  postApproval,
  postMessage,
  readAll,
  sleep,
  startBus,
  writePrincipals,
  wsConnect,
} from './helpers.mjs'

const agent2 = Object.freeze({ id: 'worker-two', kind: 'agent', token: 'bus-test-worker-two-token-0123456789' })
const human2 = Object.freeze({ id: 'bob', kind: 'human', token: 'bus-test-human-two-token-0123456789' })
const ALL_PRINCIPALS = [human, agent, agent2, human2]
const CANARY = 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00'

const APPROVAL_KEYS = [
  'schema_version', 'id', 'approval_no', 'conversation', 'thread', 'status', 'summary', 'action', 'correlation_id', 'requester',
  'expires_at', 'created_at', 'updated_at', 'decided_at', 'decided_by', 'decision_note', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'version',
].sort()

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

async function withBus(options, fn) {
  const bus = await startBus({ entries: ALL_PRINCIPALS, ...options })
  try {
    return await fn(bus)
  } finally {
    await bus.stop()
    bus.cleanup()
  }
}

async function seedRoot(bus, conversation, threadId, text = 'root for approvals') {
  const response = await postMessage(bus, human.token, { id: threadId, conversation, kind: 'command', payload: { text } })
  assert.equal(response.status, 200, response.text)
  return response.json
}

function queryDb(bus, fn) {
  const db = new DatabaseSync(bus.dbPath)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

const approvalAudit = (bus) => queryDb(bus, (db) => db.prepare("SELECT * FROM audit_log WHERE action LIKE 'approval.%' ORDER BY id").all())
const approvalAuditFor = (bus, id, action) => approvalAudit(bus).filter((row) => row.message_id === id && row.action === action)
const rawApproval = (bus, id) => queryDb(bus, (db) => db.prepare('SELECT * FROM approvals WHERE id = ?').get(id))

function expectError(response, status, code, label = '') {
  assert.equal(response.status, status, `${label} expected ${status}, got ${response.status}: ${response.text}`)
  assert.ok(response.json && typeof response.json === 'object', `${label} error response must be JSON`)
  assert.equal(typeof response.json.error.code, 'string', label)
  assert.equal(response.json.error.code, code, `${label}: ${response.text}`)
  return response.json.error
}

const approval = (conversation, thread, id, extra = {}) => ({
  ...(id === undefined ? {} : { id }),
  conversation,
  thread,
  summary: `Approve ${id ?? 'generated'}`,
  action: { op: 'deploy', env: 'staging' },
  ...extra,
})

describe('approval queue REST API', () => {
  test('POST /v1/approvals: pending approval object, default id/TTL, idempotency (ttl ignored), conflicts, validation, DLP, no seq/wake', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-ap'
      await seedRoot(bus, conversation, 'ap-root')
      await seedRoot(bus, conversation, 'ap-root-2')
      await seedRoot(bus, 'conv-other', 'other-root')
      const ws = await wsConnect(bus, { token: human.token })
      assert.equal(ws.opened, true)
      try {
        // Human cannot request an approval; missing auth is 401.
        expectError(await postApproval(bus, human.token, approval(conversation, 'ap-root', 'ap-human')), 403, 'forbidden_role')
        expectError(await httpRequest(bus, { method: 'POST', path: '/v1/approvals', body: approval(conversation, 'ap-root', 'ap-noauth') }), 401, 'unauthorized')
        expectError(await postApproval(bus, 'wrong-token', approval(conversation, 'ap-root', 'ap-wrong')), 401, 'unauthorized')

        const action = { env: 'prod', steps: [{ name: 'migrate', safe: false }], retries: 3 }
        const created = await postApproval(bus, agent.token, {
          id: 'ap-1', conversation, thread: 'ap-root', summary: 'Deploy to production', action, correlation_id: 'ticket-9', ttl_seconds: 60,
        })
        assert.equal(created.status, 200, created.text)
        const obj = created.json
        assert.deepEqual(Object.keys(obj).sort(), APPROVAL_KEYS)
        assert.equal(obj.schema_version, 1)
        assert.equal(obj.id, 'ap-1')
        assert.equal(obj.approval_no, 1)
        assert.equal(obj.conversation, conversation)
        assert.equal(obj.thread, 'ap-root')
        assert.equal(obj.status, 'pending')
        assert.equal(obj.summary, 'Deploy to production')
        assert.deepEqual(obj.action, action)
        assert.equal(obj.correlation_id, 'ticket-9')
        assert.deepEqual(obj.requester, { type: 'agent', id: 'orchestrator' })
        assert.equal(Date.parse(obj.expires_at) - Date.parse(obj.created_at), 60_000)
        assert.equal(new Date(obj.created_at).toISOString(), obj.created_at)
        assert.equal(new Date(obj.expires_at).toISOString(), obj.expires_at)
        assert.equal(obj.updated_at, obj.created_at)
        assert.equal(obj.version, 0)
        for (const field of ['decided_at', 'decided_by', 'decision_note', 'cancelled_at', 'cancelled_by', 'cancel_reason']) assert.equal(obj[field], null, field)

        // Minimal body: generated ap_<uuid> id, default TTL, null action/correlation.
        const minimal = await postApproval(bus, agent.token, { conversation, thread: 'ap-root-2', summary: 'Minimal approval' })
        assert.equal(minimal.status, 200, minimal.text)
        assert.match(minimal.json.id, /^ap_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
        assert.equal(minimal.json.approval_no, 2)
        assert.equal(minimal.json.status, 'pending')
        assert.equal(minimal.json.action, null)
        assert.equal(minimal.json.correlation_id, null)
        assert.equal(Date.parse(minimal.json.expires_at) - Date.parse(minimal.json.created_at), 86_400_000)
        assert.equal(minimal.json.version, 0)

        // Idempotent create: same requester + id + conversation/thread/summary/canonical action/correlation.
        const exact = await postApproval(bus, agent.token, {
          id: 'ap-1', conversation, thread: 'ap-root', summary: 'Deploy to production', action, correlation_id: 'ticket-9', ttl_seconds: 60,
        })
        assert.equal(exact.status, 200)
        assert.deepEqual(exact.json, obj)
        // ttl_seconds is ignored on replay; reordered action keys are the same canonical content;
        // an explicit schema_version: 1 is accepted and ignored.
        const replay = await postApproval(bus, agent.token, {
          schema_version: 1,
          id: 'ap-1',
          conversation,
          thread: 'ap-root',
          summary: 'Deploy to production',
          action: { retries: 3, steps: [{ safe: false, name: 'migrate' }], env: 'prod' },
          correlation_id: 'ticket-9',
          ttl_seconds: 604_800,
        })
        assert.equal(replay.status, 200, replay.text)
        assert.deepEqual(replay.json, obj, 'ttl differences and key order do not change the original approval or its expiry')
        assert.equal(approvalAudit(bus).filter((row) => row.action === 'approval.requested' && row.message_id === 'ap-1').length, 1)

        // Conflicting content or a different requester on the same id -> 409 approval_id_conflict.
        for (const variant of [
          { ...approval(conversation, 'ap-root', 'ap-1'), summary: 'Different summary', action, correlation_id: 'ticket-9' },
          { ...approval(conversation, 'ap-root', 'ap-1'), summary: 'Deploy to production', action: { env: 'dev' }, correlation_id: 'ticket-9' },
          { ...approval(conversation, 'ap-root', 'ap-1'), summary: 'Deploy to production', action, correlation_id: 'other-corr' },
          { ...approval(conversation, 'ap-root-2', 'ap-1'), summary: 'Deploy to production', action, correlation_id: 'ticket-9' },
          { ...approval('conv-other', 'other-root', 'ap-1'), summary: 'Deploy to production', action, correlation_id: 'ticket-9' },
        ]) {
          expectError(await postApproval(bus, agent.token, variant), 409, 'approval_id_conflict')
        }
        expectError(await postApproval(bus, agent2.token, {
          id: 'ap-1', conversation, thread: 'ap-root', summary: 'Deploy to production', action, correlation_id: 'ticket-9', ttl_seconds: 60,
        }), 409, 'approval_id_conflict')

        // Validation failures never create an approval.
        const base = (overrides = {}) => ({ id: 'ap-bad', conversation, thread: 'ap-root', summary: 'ok', ...overrides })
        const without = (key) => { const body = base(); delete body[key]; return body }
        const cases = [
          [without('summary'), 400, 'invalid_summary'],
          [base({ summary: '' }), 400, 'invalid_summary'],
          [base({ summary: 's'.repeat(1001) }), 400, 'invalid_summary'],
          [base({ action: [] }), 400, 'invalid_action'],
          [base({ action: 'x' }), 400, 'invalid_action'],
          [base({ action: 7 }), 400, 'invalid_action'],
          [base({ ttl_seconds: 0 }), 400, 'invalid_ttl'],
          [base({ ttl_seconds: -1 }), 400, 'invalid_ttl'],
          [base({ ttl_seconds: 1.5 }), 400, 'invalid_ttl'],
          [base({ ttl_seconds: '60' }), 400, 'invalid_ttl'],
          [base({ ttl_seconds: null }), 400, 'invalid_ttl'],
          [base({ ttl_seconds: 604_801 }), 400, 'invalid_ttl'],
          [base({ thread: 'does-not-exist' }), 404, 'thread_not_found'],
          [base({ conversation: 'conv-ap-missing' }), 404, 'conversation_not_found'],
          [without('thread'), 400, 'invalid_thread'],
          [base({ thread: 'bad thread' }), 400, 'invalid_thread'],
          [without('conversation'), 400, 'invalid_conversation'],
          [base({ conversation: 'bad conv' }), 400, 'invalid_conversation'],
          [base({ id: 'bad id' }), 400, 'invalid_approval_id'],
          [base({ correlation_id: 42 }), 400, 'invalid_correlation_id'],
          [base({ correlation_id: 'c'.repeat(129) }), 400, 'invalid_correlation_id'],
          [base({ extra: true }), 400, 'unknown_field'],
          [base({ from: { type: 'agent', id: 'orchestrator' } }), 400, 'forbidden_field'],
          [base({ schema_version: 2 }), 400, 'unsupported_schema_version'],
          [base({ schema_version: '1' }), 400, 'unsupported_schema_version'],
          [base({ action: { note: 'a'.repeat(16_374) } }), 413, 'approval_payload_too_large'],
        ]
        for (const [body, status, code] of cases) {
          const response = await postApproval(bus, agent.token, body)
          expectError(response, status, code, `${code}:${JSON.stringify(Object.keys(body))}`)
          assert.ok(!response.text.includes('a'.repeat(100)), 'error must not echo payload content')
        }

        // DLP scans summary, action, ids and correlation_id; rejected requests store nothing and echo nothing.
        for (const body of [
          base({ id: 'ap-dlp-1', summary: `use ${CANARY}` }),
          base({ id: 'ap-dlp-2', action: { nested: { deeper: [CANARY] } } }),
          base({ id: 'ap-dlp-3', correlation_id: `c-${CANARY}` }),
          base({ id: CANARY }),
        ]) {
          const response = await postApproval(bus, agent.token, body)
          expectError(response, 422, 'dlp_rejected')
          assert.ok(!response.text.includes('ghp_'))
          assert.ok(!response.text.includes('Aa11Bb22'))
        }
        for (const id of ['ap-dlp-1', 'ap-dlp-2', 'ap-dlp-3']) expectError(await getApproval(bus, human.token, id), 404, 'approval_not_found')

        // Boundary successes: 1000-char summary, action exactly 16384 canonical bytes, null action, max ttl_seconds.
        const summaryMax = await postApproval(bus, agent.token, base({ id: 'ap-summary-max', summary: 's'.repeat(1000) }))
        assert.equal(summaryMax.status, 200)
        assert.equal(summaryMax.json.summary.length, 1000)
        const actionMax = await postApproval(bus, agent.token, base({ id: 'ap-action-max', action: { note: 'a'.repeat(16_373) } }))
        assert.equal(actionMax.status, 200, actionMax.text)
        assert.equal(canonicalJson(actionMax.json.action).length, 16_384)
        const actionNull = await postApproval(bus, agent.token, base({ id: 'ap-action-null', action: null }))
        assert.equal(actionNull.status, 200)
        assert.equal(actionNull.json.action, null)
        const ttlMax = await postApproval(bus, agent.token, base({ id: 'ap-ttl-max', ttl_seconds: 604_800 }))
        assert.equal(ttlMax.status, 200)
        assert.equal(Date.parse(ttlMax.json.expires_at) - Date.parse(ttlMax.json.created_at), 604_800_000)

        // S7: the six successful creations above each broadcast exactly one metadata-only approval
        // notification to the connected WS client (idempotent replays, conflicts, validation and DLP
        // rejections emit none). They are not wakes and do not consume a message seq.
        const createdApprovalIds = ['ap-1', minimal.json.id, 'ap-summary-max', 'ap-action-max', 'ap-action-null', 'ap-ttl-max']
        for (let index = 0; index < createdApprovalIds.length; index++) {
          const notification = await ws.nextMessage()
          assert.deepEqual(Object.keys(notification).sort(), ['approval_id', 'approval_no', 'conversation', 'event', 'status', 'thread', 'type', 'updated_at', 'version'])
          assert.equal(notification.type, 'approval')
          assert.equal(notification.event, 'requested')
          assert.equal(notification.approval_id, createdApprovalIds[index])
          assert.equal(notification.approval_no, index + 1)
          assert.equal(notification.status, 'pending')
          assert.equal(notification.conversation, conversation)
          assert.equal(notification.version, 0)
        }

        // Approvals never consume a message seq, never appear in messages, and never emit a WS wake.
        await ws.expectNoMessage(350)
        const history = await getMessages(bus, agent.token, conversation)
        assert.deepEqual(history.json.items.map((item) => item.id), ['ap-root', 'ap-root-2'])
        assert.equal(history.json.head_seq, 2)
        const events = await getWorkerEvents(bus, human.token, conversation)
        assert.deepEqual(events.json, { items: [], next_event: 0, oldest_event: null, last_event: 0, resync_required: false })
        const follow = await postMessage(bus, human.token, { id: 'ap-follow', conversation, thread: 'ap-root', kind: 'command', payload: { text: 'still a normal message' } })
        assert.equal(follow.json.seq, 3)
        assert.deepEqual(await ws.nextMessage(), { type: 'wake', conversation_id: conversation, seq: 3, message_id: 'ap-follow' })
      } finally {
        await ws.close()
      }
    })
  })

  test('GET /v1/approvals list/filter/pagination and GET /v1/approvals/{id} with lazy expiry', async () => {
    await withBus({ extraArgs: ['--approval-sweep-ms', '0'] }, async (bus) => {
      const convA = 'conv-ap-list-a'
      const convB = 'conv-ap-list-b'
      await seedRoot(bus, convA, 'list-root-a1')
      await seedRoot(bus, convA, 'list-root-a2')
      await seedRoot(bus, convB, 'list-root-b1')
      const specs = [
        { id: 'a1', conversation: convA, thread: 'list-root-a1', summary: 'A1 pending', action: { n: 1 } },
        { id: 'a2', conversation: convA, thread: 'list-root-a1', summary: 'A2 approve', action: { n: 2 } },
        { id: 'a3', conversation: convA, thread: 'list-root-a2', summary: 'A3 reject', action: { n: 3 } },
        { id: 'a4', conversation: convB, thread: 'list-root-b1', summary: 'A4 cancel', action: { n: 4 } },
        { id: 'a5', conversation: convB, thread: 'list-root-b1', summary: 'A5 expire', action: { n: 5 }, ttl_seconds: 1 },
        { id: 'a6', conversation: convA, thread: 'list-root-a2', summary: 'A6 pending', action: { n: 6 } },
      ]
      const created = {}
      for (const spec of specs) {
        const response = await postApproval(bus, agent.token, spec)
        assert.equal(response.status, 200, response.text)
        created[spec.id] = response.json
      }
      assert.deepEqual(Object.values(created).map((item) => item.approval_no), [1, 2, 3, 4, 5, 6])

      const decidedA2 = await decideApproval(bus, human.token, 'a2', { decision: 'approved', note: 'looks good' })
      assert.equal(decidedA2.status, 200)
      const decidedA3 = await decideApproval(bus, human2.token, 'a3', { decision: 'rejected', note: 'not safe' })
      assert.equal(decidedA3.status, 200)
      const cancelledA4 = await cancelApproval(bus, human.token, 'a4', { reason: 'no longer needed' })
      assert.equal(cancelledA4.status, 200)

      await sleep(1100) // a5 (ttl_seconds=1) is now due; the next list call lazily expires it.
      const list = await getApprovals(bus, human.token)
      assert.equal(list.status, 200)
      assert.deepEqual(Object.keys(list.json).sort(), ['items', 'next'])
      assert.deepEqual(list.json.items.map((item) => item.id), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'])
      assert.deepEqual(list.json.items.map((item) => item.approval_no), [1, 2, 3, 4, 5, 6])
      assert.deepEqual(list.json.items.map((item) => item.status), ['pending', 'approved', 'rejected', 'cancelled', 'expired', 'pending'])
      assert.equal(list.json.next, 6)
      for (const item of list.json.items) assert.deepEqual(Object.keys(item).sort(), APPROVAL_KEYS)

      const a5 = list.json.items[4]
      assert.equal(a5.version, 1)
      assert.equal(a5.status, 'expired')
      assert.ok(a5.updated_at > a5.created_at)
      assert.equal(a5.decided_at, null)
      assert.equal(a5.cancelled_at, null)
      assert.equal(a5.expires_at, created.a5.expires_at)
      assert.equal(approvalAuditFor(bus, 'a5', 'approval.expired').length, 1)
      const expiredRow = approvalAuditFor(bus, 'a5', 'approval.expired')[0]
      assert.equal(expiredRow.actor_type, 'system')
      assert.equal(expiredRow.actor_id, 'bus')
      assert.equal(expiredRow.kind, 'expired')
      assert.equal(expiredRow.payload_hash, null)
      assert.equal(expiredRow.timestamp, a5.updated_at)

      // Any authenticated principal may list/read; agent sees the same state.
      const asAgent = await getApprovals(bus, agent.token)
      assert.equal(asAgent.status, 200)
      assert.deepEqual(asAgent.json, list.json)

      const idsBy = async (query) => {
        const response = await getApprovals(bus, human.token, query)
        assert.equal(response.status, 200, `${query}: ${response.text}`)
        return response.json.items.map((item) => item.id)
      }
      assert.deepEqual(await idsBy('?status=pending'), ['a1', 'a6'])
      assert.deepEqual(await idsBy('?status=approved'), ['a2'])
      assert.deepEqual(await idsBy('?status=rejected'), ['a3'])
      assert.deepEqual(await idsBy('?status=cancelled'), ['a4'])
      assert.deepEqual(await idsBy('?status=expired'), ['a5'])
      assert.deepEqual(await idsBy(`?conversation=${convA}`), ['a1', 'a2', 'a3', 'a6'])
      assert.deepEqual(await idsBy(`?conversation=${convB}`), ['a4', 'a5'])
      assert.deepEqual(await idsBy('?thread=list-root-a1'), ['a1', 'a2'])
      assert.deepEqual(await idsBy('?thread=list-root-a2'), ['a3', 'a6'])
      assert.deepEqual(await idsBy(`?conversation=${convA}&thread=list-root-a2&status=pending`), ['a6'])
      assert.deepEqual(await idsBy(`?status=approved&conversation=${convA}`), ['a2'])
      assert.deepEqual(await idsBy('?conversation=conv-does-not-exist'), [])
      assert.deepEqual(await idsBy('?thread=thread-does-not-exist'), [])

      // after is an approval_no cursor; next = last approval_no or after on an empty page.
      const page1 = await getApprovals(bus, human.token, '?limit=2')
      assert.deepEqual(page1.json.items.map((item) => item.id), ['a1', 'a2'])
      assert.equal(page1.json.next, 2)
      const page2 = await getApprovals(bus, human.token, '?after=2&limit=2')
      assert.deepEqual(page2.json.items.map((item) => item.id), ['a3', 'a4'])
      assert.equal(page2.json.next, 4)
      const page3 = await getApprovals(bus, human.token, '?after=4&limit=2')
      assert.deepEqual(page3.json.items.map((item) => item.id), ['a5', 'a6'])
      assert.equal(page3.json.next, 6)
      const page4 = await getApprovals(bus, human.token, '?after=6&limit=2')
      assert.deepEqual(page4.json, { items: [], next: 6 })
      const beyond = await getApprovals(bus, human.token, '?after=100&limit=2')
      assert.deepEqual(beyond.json, { items: [], next: 100 })
      const filteredPage1 = await getApprovals(bus, human.token, `?conversation=${convA}&limit=2`)
      assert.deepEqual(filteredPage1.json.items.map((item) => item.id), ['a1', 'a2'])
      assert.equal(filteredPage1.json.next, 2)
      const filteredPage2 = await getApprovals(bus, human.token, `?conversation=${convA}&after=2&limit=2`)
      assert.deepEqual(filteredPage2.json.items.map((item) => item.id), ['a3', 'a6'])
      assert.equal(filteredPage2.json.next, 6)
      const filteredDone = await getApprovals(bus, human.token, `?conversation=${convA}&after=6&limit=2`)
      assert.deepEqual(filteredDone.json, { items: [], next: 6 })

      for (const [query, code] of [
        ['?status=unknown', 'invalid_status'],
        ['?status=', 'invalid_status'],
        ['?status=pending&status=approved', 'invalid_query'],
        ['?conversation=bad%20id', 'invalid_conversation'],
        ['?thread=bad%20id', 'invalid_thread'],
        ['?after=-1', 'invalid_after'],
        ['?after=abc', 'invalid_after'],
        ['?after=1.5', 'invalid_after'],
        ['?after=01', 'invalid_after'],
        ['?limit=0', 'invalid_limit'],
        ['?limit=abc', 'invalid_limit'],
        ['?foo=1', 'invalid_query'],
        ['?limit=1&limit=2', 'invalid_query'],
      ]) {
        const response = await getApprovals(bus, human.token, query)
        expectError(response, 400, code, query)
      }

      // GET single returns the same object as the list item (after lazy expiry).
      for (const [token, id] of [[human.token, 'a1'], [agent.token, 'a2'], [agent2.token, 'a3'], [human2.token, 'a4'], [human.token, 'a5'], [agent.token, 'a6']]) {
        const single = await getApproval(bus, token, id)
        assert.equal(single.status, 200)
        assert.deepEqual(single.json, list.json.items.find((item) => item.id === id))
      }
      const a5Again = await getApproval(bus, human.token, 'a5')
      assert.deepEqual(a5Again.json, a5, 'repeated reads do not bump version or re-audit')
      assert.equal(approvalAuditFor(bus, 'a5', 'approval.expired').length, 1)

      expectError(await getApproval(bus, human.token, 'does-not-exist'), 404, 'approval_not_found')
      expectError(await getApproval(bus, human.token, 'bad id'), 400, 'invalid_approval_id')
      expectError(await httpRequest(bus, { path: '/v1/approvals/%ZZ', token: human.token }), 400, 'invalid_approval_id')
      expectError(await httpRequest(bus, { path: '/v1/approvals/x%2Fy', token: human.token }), 400, 'invalid_approval_id')
      expectError(await getApprovals(bus, undefined), 401, 'unauthorized')
      expectError(await getApproval(bus, undefined, 'a1'), 401, 'unauthorized')
    })
  })

  test('POST decide: human-only, state machine, version CAS, idempotent repeats, conflicts, validation, DLP', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-ap-decide'
      await seedRoot(bus, conversation, 'dec-root')
      for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) {
        const created = await postApproval(bus, agent.token, approval(conversation, 'dec-root', id, { summary: `Decision ${id}`, action: { id } }))
        assert.equal(created.status, 200)
      }

      // Agents cannot decide.
      expectError(await decideApproval(bus, agent.token, 'p1', { decision: 'approved' }), 403, 'forbidden_role')
      expectError(await decideApproval(bus, agent2.token, 'p1', { decision: 'approved' }), 403, 'forbidden_role')
      assert.equal((await getApproval(bus, human.token, 'p1')).json.status, 'pending')
      assert.equal(approvalAuditFor(bus, 'p1', 'approval.decided').length, 0)

      const originalP1 = (await getApproval(bus, human.token, 'p1')).json
      const approved = await decideApproval(bus, human.token, 'p1', { decision: 'approved', note: 'ship it' })
      assert.equal(approved.status, 200, approved.text)
      const p1 = approved.json
      assert.deepEqual(Object.keys(p1).sort(), APPROVAL_KEYS)
      assert.equal(p1.status, 'approved')
      assert.equal(p1.version, 1)
      assert.equal(p1.decided_by, 'alice')
      assert.equal(p1.decision_note, 'ship it')
      assert.equal(p1.updated_at, p1.decided_at)
      assert.equal(new Date(p1.decided_at).toISOString(), p1.decided_at)
      assert.ok(p1.decided_at >= originalP1.created_at)
      assert.equal(p1.created_at, originalP1.created_at)
      assert.equal(p1.expires_at, originalP1.expires_at)
      assert.equal(p1.summary, originalP1.summary)
      assert.deepEqual(p1.action, originalP1.action)
      assert.equal(p1.requester.id, 'orchestrator')
      assert.equal(p1.cancelled_at, null)
      assert.equal(p1.cancel_reason, null)

      const decidedAudit = approvalAuditFor(bus, 'p1', 'approval.decided')
      assert.equal(decidedAudit.length, 1)
      assert.equal(decidedAudit[0].actor_type, 'human')
      assert.equal(decidedAudit[0].actor_id, 'alice')
      assert.equal(decidedAudit[0].conversation_id, conversation)
      assert.equal(decidedAudit[0].kind, 'approved')
      assert.equal(decidedAudit[0].timestamp, p1.decided_at)
      assert.equal(decidedAudit[0].payload_hash, sha256(canonicalJson({ decision: 'approved', note: 'ship it' })))

      // Idempotent repeat: same human + same decision + same note -> 200 same stored object, no version/audit change.
      const repeat = await decideApproval(bus, human.token, 'p1', { decision: 'approved', note: 'ship it' })
      assert.equal(repeat.status, 200)
      assert.deepEqual(repeat.json, p1)
      assert.equal((await getApproval(bus, human.token, 'p1')).json.version, 1)
      assert.equal(approvalAuditFor(bus, 'p1', 'approval.decided').length, 1)

      // Anything else is 409 approval_not_pending and leaves the terminal object untouched.
      for (const [token, body] of [
        [human.token, { decision: 'approved' }], // note differs (null vs 'ship it')
        [human.token, { decision: 'approved', note: 'different note' }],
        [human.token, { decision: 'rejected', note: 'ship it' }],
        [human2.token, { decision: 'approved', note: 'ship it' }],
        [human2.token, { decision: 'rejected', note: 'ship it' }],
      ]) {
        expectError(await decideApproval(bus, token, 'p1', body), 409, 'approval_not_pending')
      }
      assert.deepEqual((await getApproval(bus, human.token, 'p1')).json, p1)
      assert.equal(approvalAuditFor(bus, 'p1', 'approval.decided').length, 1)

      // Idempotent create after a transition returns the existing approval in its current state (not reset to pending).
      const createAgain = await postApproval(bus, agent.token, approval(conversation, 'dec-root', 'p1', { summary: 'Decision p1', action: { id: 'p1' } }))
      assert.equal(createAgain.status, 200)
      assert.deepEqual(createAgain.json, p1)
      assert.equal(approvalAudit(bus).filter((row) => row.action === 'approval.requested' && row.message_id === 'p1').length, 1)

      // Rejected without a note: decision_note is null; repeat is idempotent; no revival or flip afterwards.
      const rejected = await decideApproval(bus, human.token, 'p2', { decision: 'rejected' })
      assert.equal(rejected.status, 200, rejected.text)
      assert.equal(rejected.json.status, 'rejected')
      assert.equal(rejected.json.decided_by, 'alice')
      assert.equal(rejected.json.decision_note, null)
      assert.equal(rejected.json.version, 1)
      assert.equal(rejected.json.decided_at, rejected.json.updated_at)
      const rejectedRepeat = await decideApproval(bus, human.token, 'p2', { decision: 'rejected', note: null })
      assert.equal(rejectedRepeat.status, 200)
      assert.deepEqual(rejectedRepeat.json, rejected.json)
      const rejectedAudit = approvalAuditFor(bus, 'p2', 'approval.decided')
      assert.equal(rejectedAudit.length, 1)
      assert.equal(rejectedAudit[0].kind, 'rejected')
      assert.equal(rejectedAudit[0].payload_hash, sha256(canonicalJson({ decision: 'rejected', note: null })))
      expectError(await decideApproval(bus, human.token, 'p2', { decision: 'approved' }), 409, 'approval_not_pending')
      expectError(await decideApproval(bus, human2.token, 'p2', { decision: 'rejected' }), 409, 'approval_not_pending')

      // A different human decides p3; the first human cannot override, while the decider's repeat stays idempotent.
      const bobRejected = await decideApproval(bus, human2.token, 'p3', { decision: 'rejected', note: 'nope' })
      assert.equal(bobRejected.status, 200)
      assert.equal(bobRejected.json.decided_by, 'bob')
      assert.equal(bobRejected.json.schema_version, 1)
      expectError(await decideApproval(bus, human.token, 'p3', { decision: 'approved' }), 409, 'approval_not_pending')
      expectError(await decideApproval(bus, human2.token, 'p3', { decision: 'approved', note: 'nope' }), 409, 'approval_not_pending')
      const bobRepeat = await decideApproval(bus, human2.token, 'p3', { decision: 'rejected', note: 'nope' })
      assert.equal(bobRepeat.status, 200)
      assert.deepEqual(bobRepeat.json, bobRejected.json)

      // A 1000-character note is accepted and hashed canonically.
      const longNote = 'n'.repeat(1000)
      const longDecided = await decideApproval(bus, human.token, 'p4', { decision: 'approved', note: longNote })
      assert.equal(longDecided.status, 200, longDecided.text)
      assert.equal(longDecided.json.decision_note.length, 1000)
      assert.equal(approvalAuditFor(bus, 'p4', 'approval.decided')[0].payload_hash, sha256(canonicalJson({ decision: 'approved', note: longNote })))

      // Validation errors never transition p5.
      const rawRequest = (path, body, headers = {}) => httpRequest(bus, { method: 'POST', path, token: human.token, body, ...(Object.keys(headers).length ? { headers } : {}) })
      expectError(await decideApproval(bus, human.token, 'p5', {}), 400, 'invalid_decision')
      for (const decision of ['maybe', 'pending', 'expired', 'cancelled', 'Approved', 7, null, undefined]) {
        expectError(await decideApproval(bus, human.token, 'p5', { decision }), 400, 'invalid_decision', JSON.stringify(decision))
      }
      expectError(await decideApproval(bus, human.token, 'p5', { decision: 'approved', note: 'n'.repeat(1001) }), 400, 'invalid_note')
      expectError(await decideApproval(bus, human.token, 'p5', { decision: 'approved', note: 7 }), 400, 'invalid_note')
      expectError(await decideApproval(bus, human.token, 'p5', { decision: 'approved', extra: true }), 400, 'unknown_field')
      expectError(await decideApproval(bus, human.token, 'p5', { decision: 'approved', from: { type: 'human', id: 'alice' } }), 400, 'forbidden_field')
      expectError(await decideApproval(bus, human.token, 'p5', { decision: 'approved', schema_version: 1 }), 400, 'unknown_field')
      expectError(await decideApproval(bus, human.token, 'p5', null), 400, 'invalid_request')
      expectError(await decideApproval(bus, human.token, 'p5', 'not-json'), 400, 'invalid_json')
      expectError(await decideApproval(bus, human.token, 'p5', JSON.stringify({ decision: 'approved' }), { headers: { 'Content-Type': 'text/plain' } }), 415, 'unsupported_media_type')
      expectError(await rawRequest('/v1/approvals/p5/decide', '{'), 400, 'invalid_json')
      // DLP scans the note before any transition.
      const canaryAttempt = await decideApproval(bus, human.token, 'p5', { decision: 'approved', note: `use ${CANARY}` })
      expectError(canaryAttempt, 422, 'dlp_rejected')
      assert.ok(!canaryAttempt.text.includes('ghp_'))
      let p5 = (await getApproval(bus, agent.token, 'p5')).json
      assert.equal(p5.status, 'pending')
      assert.equal(p5.version, 0)
      assert.equal(p5.decided_by, null)
      assert.equal(approvalAuditFor(bus, 'p5', 'approval.decided').length, 0)

      // Missing/bad ids and auth/method handling.
      expectError(await decideApproval(bus, human.token, 'no-such-approval', { decision: 'approved' }), 404, 'approval_not_found')
      expectError(await decideApproval(bus, human.token, 'bad id', { decision: 'approved' }), 400, 'invalid_approval_id')
      expectError(await httpRequest(bus, { method: 'POST', path: '/v1/approvals/p5/decide', body: { decision: 'approved' } }), 401, 'unauthorized')
      expectError(await httpRequest(bus, { method: 'GET', path: '/v1/approvals/p5/decide', token: human.token }), 405, 'method_not_allowed')
      expectError(await httpRequest(bus, { method: 'GET', path: '/v1/approvals/p5/cancel', token: human.token }), 405, 'method_not_allowed')
      expectError(await httpRequest(bus, { method: 'POST', path: '/v1/approvals/p5', token: human.token, body: {} }), 405, 'method_not_allowed')
      expectError(await httpRequest(bus, { method: 'PUT', path: '/v1/approvals', token: human.token, body: {} }), 405, 'method_not_allowed')

      p5 = (await getApproval(bus, agent.token, 'p5')).json
      assert.equal(p5.status, 'pending')
      assert.equal(p5.version, 0)
    })
  })

  test('POST cancel: human or requester agent only, idempotent same-actor repeat, conflicts, validation, DLP', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-ap-cancel'
      await seedRoot(bus, conversation, 'can-root')
      for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']) {
        const created = await postApproval(bus, agent.token, approval(conversation, 'can-root', id, { summary: `Cancel ${id}`, action: { id } }))
        assert.equal(created.status, 200)
      }

      // Another agent (not the requester) may not cancel.
      expectError(await cancelApproval(bus, agent2.token, 'c1', { reason: 'not mine' }), 403, 'forbidden_role')
      let c1 = (await getApproval(bus, human.token, 'c1')).json
      assert.equal(c1.status, 'pending')
      assert.equal(c1.version, 0)

      // The requester agent may cancel with a reason.
      const cancelledByAgent = await cancelApproval(bus, agent.token, 'c1', { reason: 'no longer needed' })
      assert.equal(cancelledByAgent.status, 200, cancelledByAgent.text)
      c1 = cancelledByAgent.json
      assert.deepEqual(Object.keys(c1).sort(), APPROVAL_KEYS)
      assert.equal(c1.status, 'cancelled')
      assert.equal(c1.version, 1)
      assert.equal(c1.cancelled_by, 'orchestrator')
      assert.equal(c1.cancel_reason, 'no longer needed')
      assert.equal(c1.cancelled_at, c1.updated_at)
      assert.equal(new Date(c1.cancelled_at).toISOString(), c1.cancelled_at)
      assert.equal(c1.decided_at, null)
      assert.equal(c1.decided_by, null)
      assert.equal(c1.decision_note, null)
      const cancelledAudit = approvalAuditFor(bus, 'c1', 'approval.cancelled')
      assert.equal(cancelledAudit.length, 1)
      assert.equal(cancelledAudit[0].actor_type, 'agent')
      assert.equal(cancelledAudit[0].actor_id, 'orchestrator')
      assert.equal(cancelledAudit[0].kind, 'cancelled')
      assert.equal(cancelledAudit[0].timestamp, c1.cancelled_at)
      assert.equal(cancelledAudit[0].payload_hash, sha256(canonicalJson({ reason: 'no longer needed' })))

      // Same actor repeating cancel is idempotent: original object, reason, version, audit all unchanged.
      const repeatAgent = await cancelApproval(bus, agent.token, 'c1', { reason: 'a different reason is ignored' })
      assert.equal(repeatAgent.status, 200)
      assert.deepEqual(repeatAgent.json, c1)
      const repeatNoBody = await cancelApproval(bus, agent.token, 'c1')
      assert.equal(repeatNoBody.status, 200)
      assert.deepEqual(repeatNoBody.json, c1)
      assert.equal((await getApproval(bus, human.token, 'c1')).json.version, 1)
      assert.equal(approvalAuditFor(bus, 'c1', 'approval.cancelled').length, 1)

      // Other humans/agents cannot cancel/recancel a different actor's cancellation.
      expectError(await cancelApproval(bus, human2.token, 'c1'), 409, 'approval_not_pending')
      expectError(await cancelApproval(bus, agent2.token, 'c1'), 403, 'forbidden_role')
      expectError(await cancelApproval(bus, human.token, 'c1'), 409, 'approval_not_pending')

      // Any human may cancel; body may be omitted entirely (no content-type); same-actor repeat with a reason is idempotent.
      const noBodyResponse = await cancelApproval(bus, human.token, 'c2')
      assert.equal(noBodyResponse.status, 200, noBodyResponse.text)
      const c2 = noBodyResponse.json
      assert.equal(c2.status, 'cancelled')
      assert.equal(c2.version, 1)
      assert.equal(c2.cancelled_by, 'alice')
      assert.equal(c2.cancel_reason, null)
      assert.equal(c2.cancelled_at, c2.updated_at)
      assert.equal(approvalAuditFor(bus, 'c2', 'approval.cancelled')[0].payload_hash, sha256(canonicalJson({ reason: null })))
      const repeatHuman = await cancelApproval(bus, human.token, 'c2', { reason: 'ignored on repeat' })
      assert.equal(repeatHuman.status, 200)
      assert.deepEqual(repeatHuman.json, c2)
      assert.equal(approvalAuditFor(bus, 'c2', 'approval.cancelled').length, 1)
      expectError(await cancelApproval(bus, human2.token, 'c2'), 409, 'approval_not_pending')
      expectError(await cancelApproval(bus, agent.token, 'c2'), 409, 'approval_not_pending')

      // 1000-character reason boundary and canonical hash.
      const longReason = 'r'.repeat(1000)
      const longCancel = await cancelApproval(bus, agent.token, 'c3', { reason: longReason })
      assert.equal(longCancel.status, 200, longCancel.text)
      assert.equal(longCancel.json.cancel_reason.length, 1000)
      assert.equal(approvalAuditFor(bus, 'c3', 'approval.cancelled')[0].payload_hash, sha256(canonicalJson({ reason: longReason })))
      expectError(await cancelApproval(bus, human2.token, 'c3'), 409, 'approval_not_pending')

      // Validation errors never cancel c4.
      expectError(await cancelApproval(bus, human.token, 'c4', { reason: 'r'.repeat(1001) }), 400, 'invalid_reason')
      expectError(await cancelApproval(bus, human.token, 'c4', { reason: 7 }), 400, 'invalid_reason')
      expectError(await cancelApproval(bus, human.token, 'c4', { reason: 'ok', extra: true }), 400, 'unknown_field')
      expectError(await cancelApproval(bus, human.token, 'c4', { reason: 'ok', from: { type: 'human', id: 'alice' } }), 400, 'forbidden_field')
      expectError(await cancelApproval(bus, human.token, 'c4', 'not-json'), 400, 'invalid_json')
      expectError(await cancelApproval(bus, human.token, 'c4', 'reason text', { headers: { 'Content-Type': 'text/plain' } }), 415, 'unsupported_media_type')
      let c4 = (await getApproval(bus, agent.token, 'c4')).json
      assert.equal(c4.status, 'pending')
      assert.equal(c4.version, 0)
      assert.equal(approvalAuditFor(bus, 'c4', 'approval.cancelled').length, 0)
      // `{reason: null}` is accepted; null reason is stored/hash as null.
      const c4Cancel = await cancelApproval(bus, human.token, 'c4', { reason: null })
      assert.equal(c4Cancel.status, 200)
      assert.equal(c4Cancel.json.cancel_reason, null)
      assert.equal(approvalAuditFor(bus, 'c4', 'approval.cancelled')[0].payload_hash, sha256(canonicalJson({ reason: null })))

      // DLP scans the cancel reason; a rejected cancel leaves the approval pending and unaudited.
      const canaryCancel = await cancelApproval(bus, human.token, 'c6', { reason: `secret ${CANARY}` })
      expectError(canaryCancel, 422, 'dlp_rejected')
      assert.ok(!canaryCancel.text.includes('ghp_'))
      let c6 = (await getApproval(bus, agent.token, 'c6')).json
      assert.equal(c6.status, 'pending')
      assert.equal(c6.version, 0)
      assert.equal(approvalAuditFor(bus, 'c6', 'approval.cancelled').length, 0)
      const c6Cancel = await cancelApproval(bus, human2.token, 'c6', { reason: 'clean reason' })
      assert.equal(c6Cancel.status, 200)
      assert.equal(c6Cancel.json.status, 'cancelled')

      // Accepted / rejected / expired approvals cannot be cancelled; cancel is terminal and cannot be revived.
      assert.equal((await decideApproval(bus, human.token, 'c7', { decision: 'approved', note: 'ok' })).status, 200)
      expectError(await cancelApproval(bus, human.token, 'c7'), 409, 'approval_not_pending')
      expectError(await cancelApproval(bus, agent.token, 'c7'), 409, 'approval_not_pending')
      assert.equal((await getApproval(bus, human.token, 'c7')).json.status, 'approved')
      assert.equal((await decideApproval(bus, human2.token, 'c8', { decision: 'rejected' })).status, 200)
      expectError(await cancelApproval(bus, agent.token, 'c8'), 409, 'approval_not_pending')
      assert.equal((await cancelApproval(bus, human.token, 'c9')).status, 200)
      expectError(await decideApproval(bus, human.token, 'c9', { decision: 'approved' }), 409, 'approval_not_pending')
      assert.equal((await getApproval(bus, human.token, 'c9')).json.status, 'cancelled')

      // Missing/bad ids, auth.
      expectError(await cancelApproval(bus, human.token, 'no-such-approval'), 404, 'approval_not_found')
      expectError(await cancelApproval(bus, agent2.token, 'no-such-approval'), 404, 'approval_not_found')
      expectError(await cancelApproval(bus, human.token, 'bad id'), 400, 'invalid_approval_id')
      expectError(await httpRequest(bus, { method: 'POST', path: '/v1/approvals/c4/cancel' }), 401, 'unauthorized')

      // Every cancelled approval has exactly one approval.cancelled audit row.
      const cancelledRows = approvalAudit(bus).filter((row) => row.action === 'approval.cancelled')
      const counts = new Map()
      for (const row of cancelledRows) counts.set(row.message_id, (counts.get(row.message_id) ?? 0) + 1)
      assert.deepEqual([...counts.keys()].sort(), ['c1', 'c2', 'c3', 'c4', 'c6', 'c9'])
      for (const count of counts.values()) assert.equal(count, 1)
    })
  })

  test('lazy expiry (sweep disabled): reads/decide/cancel/list expire due pending rows once; decide returns 409 approval_expired', async () => {
    await withBus({ extraArgs: ['--approval-default-ttl-ms', '120', '--approval-max-ttl-ms', '5000', '--approval-sweep-ms', '0'] }, async (bus) => {
      const conversation = 'conv-ap-lazy'
      await seedRoot(bus, conversation, 'lazy-root')
      const ids = ['e1', 'e2', 'e3', 'e4']
      for (const id of ids) {
        const created = await postApproval(bus, agent.token, approval(conversation, 'lazy-root', id, { summary: `Expire ${id}` }))
        assert.equal(created.status, 200)
        assert.equal(Date.parse(created.json.expires_at) - Date.parse(created.json.created_at), 120)
      }
      // ttl_seconds above the configured max is rejected (max 5000ms => 5s).
      expectError(await postApproval(bus, agent.token, approval(conversation, 'lazy-root', 'e-too-long', { ttl_seconds: 6 })), 400, 'invalid_ttl')

      await sleep(250)
      // With the background sweep disabled, a due approval stays pending in the DB until an API touch lazily expires it.
      assert.equal(rawApproval(bus, 'e1').status, 'pending')
      assert.equal(rawApproval(bus, 'e1').version, 0)
      assert.equal(approvalAuditFor(bus, 'e1', 'approval.expired').length, 0)

      // 1) GET single lazily expires e1.
      const got = await getApproval(bus, human.token, 'e1')
      assert.equal(got.status, 200)
      assert.equal(got.json.status, 'expired')
      assert.equal(got.json.version, 1)
      assert.ok(got.json.updated_at > got.json.created_at)
      assert.equal(got.json.decided_at, null)
      assert.equal(got.json.decided_by, null)
      assert.equal(got.json.cancelled_at, null)
      const e1Expired = approvalAuditFor(bus, 'e1', 'approval.expired')
      assert.equal(e1Expired.length, 1)
      assert.equal(e1Expired[0].actor_type, 'system')
      assert.equal(e1Expired[0].actor_id, 'bus')
      assert.equal(e1Expired[0].kind, 'expired')
      assert.equal(e1Expired[0].payload_hash, null)
      assert.equal(e1Expired[0].timestamp, got.json.updated_at)
      assert.deepEqual((await getApproval(bus, agent.token, 'e1')).json, got.json, 'repeated reads are stable')
      assert.equal(approvalAuditFor(bus, 'e1', 'approval.expired').length, 1)

      // 2) decide on a due approval commits the expiry then returns 409 approval_expired.
      const decideExpired = await decideApproval(bus, human.token, 'e2', { decision: 'approved', note: 'too late' })
      expectError(decideExpired, 409, 'approval_expired')
      const e2 = (await getApproval(bus, human.token, 'e2')).json
      assert.equal(e2.status, 'expired')
      assert.equal(e2.version, 1)
      assert.equal(e2.decided_by, null)
      assert.equal(e2.decision_note, null)
      assert.equal(approvalAuditFor(bus, 'e2', 'approval.expired').length, 1)
      assert.equal(approvalAuditFor(bus, 'e2', 'approval.decided').length, 0)
      // Still expired on a later decide and on cancel; no revival, no extra version/audit.
      expectError(await decideApproval(bus, human.token, 'e2', { decision: 'approved' }), 409, 'approval_expired')
      expectError(await cancelApproval(bus, human.token, 'e2'), 409, 'approval_not_pending')
      expectError(await cancelApproval(bus, agent.token, 'e2'), 409, 'approval_not_pending')
      assert.equal((await getApproval(bus, human.token, 'e2')).json.version, 1)
      assert.equal(approvalAuditFor(bus, 'e2', 'approval.expired').length, 1)

      // 3) cancel on a due approval lazily expires it and returns 409 approval_not_pending.
      expectError(await cancelApproval(bus, human.token, 'e3'), 409, 'approval_not_pending')
      const e3 = (await getApproval(bus, human.token, 'e3')).json
      assert.equal(e3.status, 'expired')
      assert.equal(e3.version, 1)
      assert.equal(e3.cancelled_by, null)
      assert.equal(e3.cancel_reason, null)
      assert.equal(approvalAuditFor(bus, 'e3', 'approval.expired').length, 1)
      assert.equal(approvalAuditFor(bus, 'e3', 'approval.cancelled').length, 0)

      // 4) list calls lazily expire e4: it disappears from pending and appears as expired.
      const pending = await getApprovals(bus, human.token, '?status=pending')
      assert.deepEqual(pending.json, { items: [], next: 0 })
      const expired = await getApprovals(bus, human.token, '?status=expired')
      assert.deepEqual(expired.json.items.map((item) => item.id), ['e1', 'e2', 'e3', 'e4'])
      assert.ok(expired.json.items.every((item) => item.version === 1))
      const e4Audit = approvalAuditFor(bus, 'e4', 'approval.expired')
      assert.equal(e4Audit.length, 1)
      assert.equal(e4Audit[0].timestamp, expired.json.items.find((item) => item.id === 'e4').updated_at)
      // Repeated list/read does not re-audit or bump version again.
      await getApprovals(bus, human.token)
      await getApprovals(bus, human.token, '?status=expired')
      assert.deepEqual(approvalAudit(bus).filter((row) => row.action === 'approval.expired').map((row) => row.message_id), ['e1', 'e2', 'e3', 'e4'])

      // Explicit ttl_seconds with a longer lifetime: expires at created + ttl_seconds, then decide returns approval_expired.
      const e5 = await postApproval(bus, agent.token, approval(conversation, 'lazy-root', 'e5', { ttl_seconds: 1 }))
      assert.equal(e5.status, 200)
      assert.equal(Date.parse(e5.json.expires_at) - Date.parse(e5.json.created_at), 1000)
      await sleep(1150)
      expectError(await decideApproval(bus, human.token, 'e5', { decision: 'rejected' }), 409, 'approval_expired')
      const e5After = (await getApproval(bus, human.token, 'e5')).json
      assert.equal(e5After.status, 'expired')
      assert.equal(e5After.version, 1)
      assert.equal(approvalAuditFor(bus, 'e5', 'approval.expired').length, 1)
      assert.equal(approvalAudit(bus).filter((row) => row.action === 'approval.expired').length, 5)
    })
  })

  test('idempotent POST /v1/approvals replay lazily expires a due approval and returns its current expired state', async () => {
    await withBus({ extraArgs: ['--approval-default-ttl-ms', '100', '--approval-max-ttl-ms', '5000', '--approval-sweep-ms', '0'] }, async (bus) => {
      const conversation = 'conv-ap-replay-expire'
      await seedRoot(bus, conversation, 'replay-exp-root')
      const body = { id: 'replay-exp-1', conversation, thread: 'replay-exp-root', summary: 'Expire before replay', action: { op: 'deploy', env: 'staging' } }
      const created = await postApproval(bus, agent.token, body)
      assert.equal(created.status, 200, created.text)
      assert.equal(created.json.status, 'pending')
      assert.equal(created.json.version, 0)
      assert.equal(Date.parse(created.json.expires_at) - Date.parse(created.json.created_at), 100)

      await sleep(180) // default TTL 100ms, sweep disabled: only a lazy touch can expire it
      // No API call/sweep has touched it yet, so the row is still pending in the DB.
      assert.equal(rawApproval(bus, 'replay-exp-1').status, 'pending')
      assert.equal(rawApproval(bus, 'replay-exp-1').version, 0)
      assert.equal(approvalAuditFor(bus, 'replay-exp-1', 'approval.expired').length, 0)

      // Replaying the identical create body now lazily expires the approval first and returns its CURRENT state.
      const replayed = await postApproval(bus, agent.token, body)
      assert.equal(replayed.status, 200, replayed.text)
      assert.deepEqual(Object.keys(replayed.json).sort(), APPROVAL_KEYS)
      assert.equal(replayed.json.id, 'replay-exp-1')
      assert.equal(replayed.json.approval_no, created.json.approval_no)
      assert.equal(replayed.json.status, 'expired')
      assert.equal(replayed.json.version, 1)
      assert.equal(replayed.json.created_at, created.json.created_at)
      assert.equal(replayed.json.expires_at, created.json.expires_at)
      assert.equal(new Date(replayed.json.updated_at).toISOString(), replayed.json.updated_at)
      assert.ok(replayed.json.updated_at > created.json.updated_at)
      for (const field of ['decided_at', 'decided_by', 'decision_note', 'cancelled_at', 'cancelled_by', 'cancel_reason']) assert.equal(replayed.json[field], null, field)
      // The expired state really was committed.
      const stored = rawApproval(bus, 'replay-exp-1')
      assert.equal(stored.status, 'expired')
      assert.equal(stored.version, 1)
      assert.equal(stored.updated_at, replayed.json.updated_at)
      assert.deepEqual((await getApproval(bus, human.token, 'replay-exp-1')).json, replayed.json)

      // Exactly one approval row and one requested audit; the lazy expiry wrote one system/bus audit and no new requested row.
      assert.equal(queryDb(bus, (db) => db.prepare('SELECT COUNT(*) AS count FROM approvals').get().count), 1)
      const audits = approvalAudit(bus)
      assert.deepEqual(audits.map((row) => row.action), ['approval.requested', 'approval.expired'])
      assert.equal(audits[0].message_id, 'replay-exp-1')
      assert.equal(audits[0].timestamp, created.json.created_at)
      assert.equal(audits[1].message_id, 'replay-exp-1')
      assert.equal(audits[1].actor_type, 'system')
      assert.equal(audits[1].actor_id, 'bus')
      assert.equal(audits[1].kind, 'expired')
      assert.equal(audits[1].payload_hash, null)
      assert.equal(audits[1].timestamp, replayed.json.updated_at)
      assert.equal(approvalAuditFor(bus, 'replay-exp-1', 'approval.requested').length, 1)
      assert.equal(approvalAuditFor(bus, 'replay-exp-1', 'approval.expired').length, 1)

      // Repeating the replay again stays idempotent: same expired object, no new version, no new audit row.
      await sleep(60)
      const replayedAgain = await postApproval(bus, agent.token, body)
      assert.equal(replayedAgain.status, 200)
      assert.deepEqual(replayedAgain.json, replayed.json)
      assert.deepEqual((await getApproval(bus, human.token, 'replay-exp-1')).json, replayed.json)
      assert.equal(rawApproval(bus, 'replay-exp-1').version, 1)
      assert.equal(approvalAudit(bus).length, 2)
      assert.equal(approvalAuditFor(bus, 'replay-exp-1', 'approval.expired').length, 1)

      // The lazily expired approval is terminal: decide → approval_expired, cancel → approval_not_pending, no extra state/audit.
      expectError(await decideApproval(bus, human.token, 'replay-exp-1', { decision: 'approved' }), 409, 'approval_expired')
      expectError(await cancelApproval(bus, human.token, 'replay-exp-1'), 409, 'approval_not_pending')
      assert.equal(rawApproval(bus, 'replay-exp-1').version, 1)
      assert.equal(rawApproval(bus, 'replay-exp-1').status, 'expired')
      assert.equal(approvalAudit(bus).length, 2)
    })
  })

  test('background sweep expires due pending approvals once (system/bus audit), leaves others pending, and stops on close', async () => {
    await withBus({ extraArgs: ['--approval-default-ttl-ms', '150', '--approval-max-ttl-ms', '5000', '--approval-sweep-ms', '50'] }, async (bus) => {
      const conversation = 'conv-ap-sweep'
      await seedRoot(bus, conversation, 'sweep-root')
      const s1 = await postApproval(bus, agent.token, approval(conversation, 'sweep-root', 's1', { summary: 'Sweep me' }))
      assert.equal(s1.status, 200)
      assert.equal(rawApproval(bus, 's1').status, 'pending')

      await sleep(450) // multiple 50ms sweeps; TTL is 150ms
      // Inspect the DB directly (no API call) so only the background sweep can have expired s1.
      let row = rawApproval(bus, 's1')
      assert.equal(row.status, 'expired')
      assert.equal(row.version, 1)
      assert.equal(row.decided_at, null)
      assert.equal(row.cancelled_at, null)
      assert.equal(row.updated_at, row.updated_at)
      assert.ok(row.updated_at > row.created_at)
      let expiredRows = approvalAuditFor(bus, 's1', 'approval.expired')
      assert.equal(expiredRows.length, 1)
      assert.equal(expiredRows[0].actor_type, 'system')
      assert.equal(expiredRows[0].actor_id, 'bus')
      assert.equal(expiredRows[0].kind, 'expired')
      assert.equal(expiredRows[0].timestamp, row.updated_at)
      assert.equal(expiredRows[0].payload_hash, null)

      // More sweeps do not re-audit or bump the version again.
      await sleep(300)
      row = rawApproval(bus, 's1')
      assert.equal(row.status, 'expired')
      assert.equal(row.version, 1)
      assert.equal(approvalAuditFor(bus, 's1', 'approval.expired').length, 1)

      // API reads agree and do not duplicate the expiry audit; decide/cancel cannot revive it.
      const s1View = (await getApproval(bus, human.token, 's1')).json
      assert.equal(s1View.status, 'expired')
      assert.equal(s1View.version, 1)
      assert.equal(approvalAuditFor(bus, 's1', 'approval.expired').length, 1)
      expectError(await decideApproval(bus, human.token, 's1', { decision: 'approved' }), 409, 'approval_expired')
      expectError(await cancelApproval(bus, human.token, 's1'), 409, 'approval_not_pending')
      assert.equal(rawApproval(bus, 's1').version, 1)
      assert.equal(approvalAuditFor(bus, 's1', 'approval.expired').length, 1)

      // A later due approval is also swept; a long-TTL approval stays pending and can still be decided.
      const s3 = await postApproval(bus, agent.token, approval(conversation, 'sweep-root', 's3', { ttl_seconds: 4 }))
      assert.equal(s3.status, 200)
      const s2 = await postApproval(bus, agent.token, approval(conversation, 'sweep-root', 's2', { summary: 'Sweep me too' }))
      assert.equal(s2.status, 200)
      await sleep(450)
      assert.equal(rawApproval(bus, 's2').status, 'expired')
      assert.equal(rawApproval(bus, 's2').version, 1)
      assert.equal(approvalAuditFor(bus, 's2', 'approval.expired').length, 1)
      assert.equal(rawApproval(bus, 's3').status, 'pending')
      assert.equal(rawApproval(bus, 's3').version, 0)
      assert.equal(approvalAuditFor(bus, 's3', 'approval.expired').length, 0)
      const s3Decided = await decideApproval(bus, human.token, 's3', { decision: 'approved', note: 'in time' })
      assert.equal(s3Decided.status, 200)
      assert.equal(s3Decided.json.status, 'approved')
      assert.equal(s3Decided.json.version, 1)
    })
  })

  test('concurrent creates/decisions/cancels: one transition wins, conflicts and duplicate requests stay stable', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'conv-ap-conc'
      await seedRoot(bus, conversation, 'conc-root')
      const bodyFor = (id, extra = {}) => approval(conversation, 'conc-root', id, { summary: `Concurrent ${id}`, action: { id }, ...extra })

      // Concurrent identical creates: all 200 with the same object; one row and one requested audit.
      const identical = await Promise.all(Array.from({ length: 5 }, () => postApproval(bus, agent.token, bodyFor('conc-a'))))
      for (const response of identical) assert.equal(response.status, 200, response.text)
      for (const response of identical) assert.deepEqual(response.json, identical[0].json)
      assert.equal(queryDb(bus, (db) => db.prepare('SELECT COUNT(*) AS count FROM approvals WHERE id = ?').get('conc-a').count), 1)
      assert.equal(approvalAudit(bus).filter((row) => row.action === 'approval.requested' && row.message_id === 'conc-a').length, 1)

      // Concurrent conflicting creates: exactly one wins, the rest are 409 approval_id_conflict.
      const conflicting = await Promise.all(['one', 'two', 'three', 'four'].map((suffix) => postApproval(bus, agent.token, bodyFor('conc-b', { summary: `Concurrent conc-b ${suffix}` }))))
      assert.equal(conflicting.filter((response) => response.status === 200).length, 1)
      assert.equal(conflicting.filter((response) => response.status === 409).length, 3)
      for (const response of conflicting.filter((item) => item.status === 409)) assert.equal(response.json.error.code, 'approval_id_conflict')
      const winnerB = conflicting.find((response) => response.status === 200).json
      assert.equal(rawApproval(bus, 'conc-b').summary, winnerB.summary)
      assert.equal(approvalAudit(bus).filter((row) => row.action === 'approval.requested' && row.message_id === 'conc-b').length, 1)

      // Concurrent identical decisions: all 200 with the same approved object; version 1 and one audit row.
      assert.equal((await postApproval(bus, agent.token, bodyFor('conc-d'))).status, 200)
      const decisions = await Promise.all(Array.from({ length: 5 }, () => decideApproval(bus, human.token, 'conc-d', { decision: 'approved', note: 'go' })))
      for (const response of decisions) assert.equal(response.status, 200, response.text)
      for (const response of decisions) assert.deepEqual(response.json, decisions[0].json)
      assert.equal(decisions[0].json.status, 'approved')
      assert.equal(decisions[0].json.version, 1)
      assert.equal(approvalAuditFor(bus, 'conc-d', 'approval.decided').length, 1)

      // Concurrent conflicting decisions (different notes): exactly one 200, the other 409, single audit/version.
      assert.equal((await postApproval(bus, agent.token, bodyFor('conc-e'))).status, 200)
      const conflictDecisions = await Promise.all([
        decideApproval(bus, human.token, 'conc-e', { decision: 'approved', note: 'note one' }),
        decideApproval(bus, human.token, 'conc-e', { decision: 'approved', note: 'note two' }),
      ])
      assert.deepEqual(conflictDecisions.map((response) => response.status).sort((a, b) => a - b), [200, 409])
      const winnerE = conflictDecisions.find((response) => response.status === 200).json
      assert.equal(winnerE.version, 1)
      assert.equal(winnerE.status, 'approved')
      assert.equal(winnerE.decision_note, rawApproval(bus, 'conc-e').decision_note)
      assert.equal(approvalAuditFor(bus, 'conc-e', 'approval.decided').length, 1)

      // Concurrent decide vs cancel on a pending approval: one terminal transition wins, the other is 409.
      assert.equal((await postApproval(bus, agent.token, bodyFor('conc-f'))).status, 200)
      const [decideF, cancelF] = await Promise.all([
        decideApproval(bus, human.token, 'conc-f', { decision: 'rejected', note: 'no' }),
        cancelApproval(bus, agent.token, 'conc-f', { reason: 'withdrawn' }),
      ])
      assert.deepEqual([decideF.status, cancelF.status].sort((a, b) => a - b), [200, 409])
      const loserF = decideF.status === 409 ? decideF : cancelF
      assert.equal(loserF.json.error.code, 'approval_not_pending')
      const storedF = rawApproval(bus, 'conc-f')
      assert.equal(storedF.version, 1)
      assert.ok(storedF.status === 'rejected' || storedF.status === 'cancelled')
      assert.equal(approvalAudit(bus).filter((row) => row.message_id === 'conc-f' && (row.action === 'approval.decided' || row.action === 'approval.cancelled')).length, 1)
      // The winning terminal state is stable and cannot be changed afterwards.
      expectError(await decideApproval(bus, human2.token, 'conc-f', { decision: 'approved' }), 409, 'approval_not_pending')
      expectError(await cancelApproval(bus, human2.token, 'conc-f'), 409, 'approval_not_pending')
      assert.equal(rawApproval(bus, 'conc-f').version, 1)
    })
  })

  test('pending approvals persist across a restart (and expire lazily/decide afterwards); approval_no continues', async () => {
    const dir = makeTempDir()
    const principals = writePrincipals(dir, ALL_PRINCIPALS)
    const dbPath = join(dir, 'bus.sqlite')
    let bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'ap-restart-1.json'), extraArgs: ['--approval-sweep-ms', '0'] })
    try {
      const conversation = 'conv-ap-restart'
      await seedRoot(bus, conversation, 'restart-root')
      // keep: long TTL pending; expire: 1s TTL pending; done: approved before restart.
      assert.equal((await postApproval(bus, agent.token, approval(conversation, 'restart-root', 'restart-keep', { summary: 'Keep across restart', ttl_seconds: 60 }))).status, 200)
      assert.equal((await postApproval(bus, agent.token, approval(conversation, 'restart-root', 'restart-expire', { summary: 'Expire across restart', ttl_seconds: 1 }))).status, 200)
      assert.equal((await postApproval(bus, agent.token, approval(conversation, 'restart-root', 'restart-done', { summary: 'Decided before restart', ttl_seconds: 60 }))).status, 200)
      const approved = await decideApproval(bus, human.token, 'restart-done', { decision: 'approved', note: 'before restart' })
      assert.equal(approved.status, 200)
      await bus.stop()

      await sleep(1150) // restart-expire expires while the bus is down (no sweep timer running)
      bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'ap-restart-2.json'), extraArgs: ['--approval-sweep-ms', '0'] })
      const list = await getApprovals(bus, human.token)
      assert.equal(list.status, 200)
      const byId = Object.fromEntries(list.json.items.map((item) => [item.id, item]))
      assert.deepEqual(Object.keys(byId).sort(), ['restart-done', 'restart-expire', 'restart-keep'])
      assert.equal(byId['restart-keep'].status, 'pending')
      assert.equal(byId['restart-keep'].version, 0)
      assert.equal(byId['restart-keep'].approval_no, 1)
      assert.equal(byId['restart-expire'].status, 'expired')
      assert.equal(byId['restart-expire'].version, 1)
      assert.equal(byId['restart-expire'].approval_no, 2)
      assert.equal(byId['restart-done'].status, 'approved')
      assert.equal(byId['restart-done'].version, 1)
      assert.equal(byId['restart-done'].decided_by, 'alice')
      assert.equal(byId['restart-done'].decision_note, 'before restart')
      assert.deepEqual(byId['restart-done'], approved.json)
      assert.equal(approvalAuditFor(bus, 'restart-expire', 'approval.expired').length, 1)
      assert.equal(approvalAuditFor(bus, 'restart-done', 'approval.decided').length, 1)

      // Pending approval is still decidable after restart; the expired one is not.
      const decidedKeep = await decideApproval(bus, human.token, 'restart-keep', { decision: 'approved', note: 'after restart' })
      assert.equal(decidedKeep.status, 200)
      assert.equal(decidedKeep.json.status, 'approved')
      assert.equal(decidedKeep.json.version, 1)
      assert.equal(decidedKeep.json.decided_by, 'alice')
      expectError(await decideApproval(bus, human.token, 'restart-expire', { decision: 'approved' }), 409, 'approval_expired')

      // approval_no AUTOINCREMENT continues after restart; the new approval is pending.
      const fourth = await postApproval(bus, agent.token, approval(conversation, 'restart-root', 'restart-new', { summary: 'New after restart', ttl_seconds: 60 }))
      assert.equal(fourth.status, 200)
      assert.equal(fourth.json.approval_no, 4)
      assert.equal(fourth.json.status, 'pending')

      await bus.stop()
      const db = new DatabaseSync(dbPath)
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
        const rows = db.prepare('SELECT id, status, version, decided_by, decision_note, cancelled_by FROM approvals ORDER BY approval_no').all()
        assert.deepEqual(rows.map((row) => [row.id, row.status, row.version]), [
          ['restart-keep', 'approved', 1], ['restart-expire', 'expired', 1], ['restart-done', 'approved', 1], ['restart-new', 'pending', 0],
        ])
        assert.equal(rows[0].decided_by, 'alice')
        assert.equal(rows[0].decision_note, 'after restart')
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })

  test('audit rows, payload hashes, DLP and logs stay body-free for the whole approval lifecycle', async () => {
    const dir = makeTempDir()
    const bus = await startBus({ dir, extraArgs: ['--approval-default-ttl-ms', '300', '--approval-max-ttl-ms', '60000', '--approval-sweep-ms', '0'] })
    try {
      const conversation = 'conv-ap-audit'
      await seedRoot(bus, conversation, 'audit-root', 'root body stays harmless')
      const summaryMarker = 'approval-summary-marker-31'
      const actionMarker = 'approval-action-marker-47'
      const noteMarker = 'approval-note-marker-59'
      const reasonMarker = 'approval-reason-marker-71'
      const correlationMarker = 'corr-approval-marker-83'
      const actionObject = { note: actionMarker, nested: { value: 7, flag: true } }

      const a1 = await postApproval(bus, agent.token, { id: 'a1', conversation, thread: 'audit-root', summary: `Please approve ${summaryMarker}`, action: actionObject, correlation_id: correlationMarker, ttl_seconds: 60 })
      assert.equal(a1.status, 200)
      const a1Decided = await decideApproval(bus, human.token, 'a1', { decision: 'approved', note: noteMarker })
      assert.equal(a1Decided.status, 200)
      const a2 = await postApproval(bus, agent.token, { id: 'a2', conversation, thread: 'audit-root', summary: 'Second approval' })
      assert.equal(a2.status, 200)
      assert.equal((await cancelApproval(bus, human.token, 'a2', { reason: reasonMarker })).status, 200)
      const a3 = await postApproval(bus, agent.token, { id: 'a3', conversation, thread: 'audit-root', summary: 'Third approval to expire' })
      assert.equal(a3.status, 200)
      await sleep(450)
      assert.equal((await getApproval(bus, human.token, 'a3')).json.status, 'expired')

      // DLP rejections on create/decide/cancel leave no approval state or audit changes and echo nothing.
      const c1 = await postApproval(bus, agent.token, { id: 'ap-canary-1', conversation, thread: 'audit-root', summary: `secret ${CANARY}` })
      expectError(c1, 422, 'dlp_rejected')
      const c2 = await postApproval(bus, agent.token, { id: 'ap-canary-2', conversation, thread: 'audit-root', summary: 'ok', action: { token: CANARY } })
      expectError(c2, 422, 'dlp_rejected')
      for (const response of [c1, c2]) {
        assert.ok(!response.text.includes('ghp_'))
        assert.ok(!response.text.includes('Aa11Bb22'))
      }
      const a4 = await postApproval(bus, agent.token, { id: 'a4', conversation, thread: 'audit-root', summary: 'Fourth approval stays pending', ttl_seconds: 60 })
      assert.equal(a4.status, 200)
      const c3 = await decideApproval(bus, human.token, 'a4', { decision: 'approved', note: `leak ${CANARY}` })
      expectError(c3, 422, 'dlp_rejected')
      const c4 = await cancelApproval(bus, human.token, 'a4', { reason: `leak ${CANARY}` })
      expectError(c4, 422, 'dlp_rejected')
      const a4Still = (await getApproval(bus, human.token, 'a4')).json
      assert.equal(a4Still.status, 'pending')
      assert.equal(a4Still.version, 0)

      const logs = bus.stdout() + bus.stderr()
      for (const secret of [summaryMarker, actionMarker, noteMarker, reasonMarker, correlationMarker, CANARY, 'Aa11Bb22', 'ghp_', 'Please approve', 'Fourth approval']) {
        assert.ok(!logs.includes(secret), `logs leaked: ${secret}`)
      }
      assert.ok(logs.includes('/v1/approvals'))
      assert.ok(logs.includes('approval_id'))
      const stdoutLines = bus.stdout().split(/\r?\n/).filter((line) => line.length > 0)
      assert.equal(stdoutLines.length, 1)
      assert.ok(stdoutLines[0].startsWith('LOCAL_SESSION_BUS_LISTENING '))
      for (const line of bus.stderr().split(/\r?\n/).filter((entry) => entry.trim().startsWith('{'))) JSON.parse(line)
      const requestLogs = bus.stderr().split(/\r?\n/).filter((line) => line.includes('"event":"request"')).map((line) => JSON.parse(line))
      const decideLog = requestLogs.find((entry) => entry.route === '/v1/approvals/:id/decide' && entry.code === 'ok')
      assert.equal(decideLog.status, 200, 'approval info must not overwrite the numeric HTTP status in request logs')
      assert.equal(decideLog.approval_status, 'approved')

      await bus.stop()
      for (const suffix of ['', '-wal', '-shm']) {
        let bytes
        try { bytes = readFileSync(`${bus.dbPath}${suffix}`) } catch { bytes = Buffer.alloc(0) }
        for (const secret of [CANARY, 'Aa11Bb22', 'ghp_']) {
          assert.equal(bytes.includes(Buffer.from(secret, 'utf8')), false, `${suffix || 'main'} leaked ${secret}`)
        }
      }

      const db = new DatabaseSync(bus.dbPath)
      try {
        const rows = db.prepare("SELECT * FROM audit_log WHERE action LIKE 'approval.%' ORDER BY id").all()
        assert.deepEqual(rows.map((row) => `${row.action}:${row.message_id}`), [
          'approval.requested:a1', 'approval.decided:a1', 'approval.requested:a2', 'approval.cancelled:a2',
          'approval.requested:a3', 'approval.expired:a3', 'approval.requested:a4',
        ])
        for (const row of rows) {
          assert.equal(row.conversation_id, conversation)
          assert.equal(new Date(row.timestamp).toISOString(), row.timestamp)
          const serialized = JSON.stringify(row)
          for (const secret of [summaryMarker, actionMarker, noteMarker, reasonMarker, correlationMarker, CANARY]) {
            assert.ok(!serialized.includes(secret), `audit_log leaked: ${secret}`)
          }
        }
        // approval.requested: hash over canonical {action, summary}; actor = requesting agent; kind pending.
        assert.equal(rows[0].actor_type, 'agent')
        assert.equal(rows[0].actor_id, 'orchestrator')
        assert.equal(rows[0].kind, 'pending')
        assert.equal(rows[0].payload_hash, sha256(canonicalJson({ action: actionObject, summary: `Please approve ${summaryMarker}` })))
        assert.equal(rows[0].timestamp, a1.json.created_at)
        // approval.decided: hash over canonical {decision, note}; actor = deciding human; kind = decision.
        assert.equal(rows[1].actor_type, 'human')
        assert.equal(rows[1].actor_id, 'alice')
        assert.equal(rows[1].kind, 'approved')
        assert.equal(rows[1].payload_hash, sha256(canonicalJson({ decision: 'approved', note: noteMarker })))
        assert.equal(rows[1].timestamp, a1Decided.json.decided_at)
        // action null is hashed as canonical {"action":null,"summary":...}.
        assert.equal(rows[2].payload_hash, sha256(canonicalJson({ action: null, summary: 'Second approval' })))
        // approval.cancelled: hash over canonical {reason}; actor = cancelling principal.
        assert.equal(rows[3].actor_type, 'human')
        assert.equal(rows[3].actor_id, 'alice')
        assert.equal(rows[3].kind, 'cancelled')
        assert.equal(rows[3].payload_hash, sha256(canonicalJson({ reason: reasonMarker })))
        assert.equal(rows[4].payload_hash, sha256(canonicalJson({ action: null, summary: 'Third approval to expire' })))
        // approval.expired: system/bus audit with no payload hash.
        assert.equal(rows[5].actor_type, 'system')
        assert.equal(rows[5].actor_id, 'bus')
        assert.equal(rows[5].kind, 'expired')
        assert.equal(rows[5].payload_hash, null)
        assert.equal(rows[5].timestamp, rawApproval(bus, 'a3').updated_at)
        assert.equal(rows[6].payload_hash, sha256(canonicalJson({ action: null, summary: 'Fourth approval stays pending' })))
        assert.equal(rows.length, 7, 'idempotent/DLP/conflict attempts must not write approval audit rows')

        // Stored approval state is consistent with the response snapshots.
        const rawA1 = db.prepare('SELECT * FROM approvals WHERE id = ?').get('a1')
        assert.equal(rawA1.status, 'approved')
        assert.equal(rawA1.version, 1)
        assert.equal(rawA1.decided_by, 'alice')
        assert.equal(rawA1.decision_note, noteMarker)
        assert.equal(rawA1.action_json, canonicalJson(actionObject))
        assert.equal(rawA1.summary, `Please approve ${summaryMarker}`)
        assert.equal(rawA1.correlation_id, correlationMarker)
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })
})

describe('schema v3 migrations for approvals', () => {
  const V1_SCHEMA = `
CREATE TABLE conversations (id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE messages (
  id TEXT NOT NULL, conversation_id TEXT NOT NULL, thread_id TEXT NOT NULL, seq INTEGER NOT NULL,
  from_type TEXT NOT NULL CHECK (from_type IN ('human', 'agent')), from_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('command', 'status', 'result')), payload_json TEXT NOT NULL,
  correlation_id TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, id), UNIQUE (conversation_id, seq), FOREIGN KEY (conversation_id) REFERENCES conversations(id)
);
CREATE INDEX messages_thread ON messages (conversation_id, thread_id, seq);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL,
  conversation_id TEXT, message_id TEXT, kind TEXT, timestamp TEXT NOT NULL
);
`
  const V2_EXTRA = `
ALTER TABLE messages ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE audit_log ADD COLUMN payload_hash TEXT;
CREATE TABLE worker_events (
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, conversation_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  from_id TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, correlation_id TEXT, created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, UNIQUE (conversation_id, id)
);
CREATE INDEX worker_events_conversation ON worker_events (conversation_id, event_seq);
CREATE INDEX worker_events_thread ON worker_events (conversation_id, thread_id, event_seq);
CREATE TABLE dead_letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT, conversation_id TEXT, thread_id TEXT, from_type TEXT,
  from_id TEXT, kind TEXT, payload_json TEXT, correlation_id TEXT, reason TEXT, created_at TEXT, replayed_at TEXT,
  UNIQUE (conversation_id, message_id)
);
`

  test('a genuine v2 database migrates in place to v3: existing messages/events/dead letters/audit survive and approvals start working', async () => {
    const dir = makeTempDir()
    const principals = writePrincipals(dir, ALL_PRINCIPALS)
    const dbPath = join(dir, 'bus.sqlite')
    const t0 = '2026-12-10T00:00:00.000Z'
    const v2 = new DatabaseSync(dbPath)
    try {
      v2.exec(V1_SCHEMA)
      v2.exec(V2_EXTRA)
      v2.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, description TEXT NOT NULL)`)
      v2.prepare('INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)').run(1, t0, 'S1 baseline: conversations, messages, audit_log')
      v2.prepare('INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)').run(2, t0, 'S2: messages.schema_version, audit_log.payload_hash, worker_events, dead_letters')
      v2.exec('PRAGMA user_version = 2')
      v2.prepare('INSERT INTO conversations (id, created_at) VALUES (?, ?)').run('mig3', t0)
      const insertMessage = v2.prepare(`INSERT INTO messages (id, conversation_id, thread_id, seq, from_type, from_id, kind, payload_json, correlation_id, created_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      insertMessage.run('mig3-root', 'mig3', 'mig3-root', 1, 'human', 'alice', 'command', '{"text":"v2 command"}', null, t0)
      insertMessage.run('mig3-status', 'mig3', 'mig3-root', 2, 'agent', 'orchestrator', 'status', '{"text":"v2 status"}', 'v2-corr', t0)
      const insertAudit = v2.prepare('INSERT INTO audit_log (actor_type, actor_id, action, conversation_id, message_id, kind, timestamp, payload_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      insertAudit.run('human', 'alice', 'message.created', 'mig3', 'mig3-root', 'command', t0, sha256('{"text":"v2 command"}'))
      insertAudit.run('agent', 'orchestrator', 'message.created', 'mig3', 'mig3-status', 'status', t0, sha256('{"text":"v2 status"}'))
      v2.prepare(`INSERT INTO worker_events (id, conversation_id, thread_id, from_id, type, payload_json, correlation_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('mig3-ev', 'mig3', 'mig3-root', 'orchestrator', 'status', '{"text":"v2 event"}', null, t0, '2099-01-01T00:00:00.000Z')
      v2.prepare(`INSERT INTO dead_letters (message_id, conversation_id, thread_id, from_type, from_id, kind, payload_json, correlation_id, reason, created_at, replayed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
        .run('mig3-dead', 'mig3', null, 'human', 'alice', 'future_kind', '{"text":"v2 dead"}', null, 'unknown_kind', t0)
      const tables = v2.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
      assert.deepEqual(tables, ['audit_log', 'conversations', 'dead_letters', 'messages', 'schema_migrations', 'sqlite_sequence', 'worker_events'], 'fixture must be a genuine v2 database without approvals')
      assert.equal(v2.prepare('PRAGMA user_version').get().user_version, 2)
    } finally {
      v2.close()
    }

    const bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'mig3-port.json') })
    try {
      // Existing data is intact through the API.
      const history = await getMessages(bus, agent.token, 'mig3')
      assert.deepEqual(history.json.items.map((item) => [item.id, item.seq, item.schema_version]), [['mig3-root', 1, 1], ['mig3-status', 2, 1]])
      assert.equal(history.json.head_seq, 2)
      const messageReplay = await postMessage(bus, human.token, { id: 'mig3-root', conversation: 'mig3', kind: 'command', payload: { text: 'v2 command' } })
      assert.equal(messageReplay.status, 200)
      assert.deepEqual(messageReplay.json, history.json.items[0])
      const events = await getWorkerEvents(bus, human.token, 'mig3')
      assert.deepEqual(events.json.items.map((item) => item.id), ['mig3-ev'])
      const dead = await getDeadLetters(bus, human.token)
      assert.deepEqual(dead.json.items.map((item) => item.id), ['mig3-dead'])

      // The new approvals queue works on the migrated database using the existing migrated thread.
      const created = await postApproval(bus, agent.token, approval('mig3', 'mig3-root', 'mig3-ap', { summary: 'Approve after v2→v3 migration', ttl_seconds: 60 }))
      assert.equal(created.status, 200, created.text)
      assert.equal(created.json.approval_no, 1)
      assert.equal(created.json.status, 'pending')
      const decided = await decideApproval(bus, human.token, 'mig3-ap', { decision: 'approved', note: 'migrated ok' })
      assert.equal(decided.status, 200)
      assert.equal(decided.json.status, 'approved')
      assert.equal(decided.json.version, 1)
      await bus.stop()

      const db = new DatabaseSync(dbPath)
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        const ledger = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
        assert.deepEqual(ledger.map((row) => row.version), [1, 2, 3])
        assert.equal(ledger[0].description, 'S1 baseline: conversations, messages, audit_log')
        assert.equal(ledger[1].description, 'S2: messages.schema_version, audit_log.payload_hash, worker_events, dead_letters')
        assert.match(ledger[2].description, /S3/)
        assert.ok(!ledger[0].description.includes('backfilled'))
        assert.ok(!ledger[1].description.includes('backfilled'))
        assert.deepEqual(db.prepare('SELECT id, seq, payload_json, schema_version FROM messages ORDER BY seq').all().map((row) => [row.id, row.seq, row.payload_json, row.schema_version]), [
          ['mig3-root', 1, '{"text":"v2 command"}', 1], ['mig3-status', 2, '{"text":"v2 status"}', 1],
        ])
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM worker_events').get().count, 1)
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM dead_letters').get().count, 1)
        const approvalRow = db.prepare('SELECT * FROM approvals WHERE id = ?').get('mig3-ap')
        assert.equal(approvalRow.status, 'approved')
        assert.equal(approvalRow.version, 1)
        assert.equal(approvalRow.decided_by, 'alice')
        const auditRows = db.prepare('SELECT * FROM audit_log ORDER BY id').all()
        assert.deepEqual(auditRows.map((row) => row.action), ['message.created', 'message.created', 'approval.requested', 'approval.decided'])
        assert.equal(auditRows[0].payload_hash, sha256('{"text":"v2 command"}'))
        assert.equal(auditRows[2].payload_hash, sha256(canonicalJson({ action: { op: 'deploy', env: 'staging' }, summary: 'Approve after v2→v3 migration' })))
        assert.equal(auditRows[3].payload_hash, sha256(canonicalJson({ decision: 'approved', note: 'migrated ok' })))
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })
})
