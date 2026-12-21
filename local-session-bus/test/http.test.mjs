import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  agent,
  getMessages,
  httpRequest,
  human,
  makeTempDir,
  postMessage,
  readAll,
  sleep,
  startBus,
} from './helpers.mjs'

const ENVELOPE_KEYS = ['schema_version', 'id', 'conversation', 'thread', 'seq', 'from', 'kind', 'payload', 'correlation_id', 'created_at'].sort()

function expectError(response, status, code, label = '') {
  assert.equal(response.status, status, `${label} expected ${status}, got ${response.status}: ${response.text}`)
  assert.ok(response.json && typeof response.json === 'object', `${label} error response must be JSON`)
  assert.deepEqual(Object.keys(response.json), ['error'], label)
  assert.equal(response.json.error.code, code, label)
  assert.equal(typeof response.json.error.message, 'string', label)
  assert.ok(response.json.error.message.length > 0, label)
  return response.json.error
}

const command = (conversation, id, text, extra = {}) => ({
  ...(id === undefined ? {} : { id }),
  conversation,
  kind: 'command',
  payload: { text },
  ...extra,
})

describe('HTTP API against a real bus process', () => {
  let bus

  before(async () => {
    bus = await startBus()
  })

  after(async () => {
    if (bus) {
      await bus.stop()
      bus.cleanup()
    }
  })

  test('GET /healthz is unauthenticated liveness only and carries no CORS headers', async () => {
    const response = await httpRequest(bus, { path: '/healthz' })
    assert.equal(response.status, 200)
    assert.deepEqual(response.json, { ok: true })
    assert.match(response.headers['content-type'], /^application\/json; charset=utf-8$/)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
    assert.equal(response.headers['access-control-allow-origin'], undefined)

    // A bad Authorization header must not turn liveness into an auth failure.
    const withBogusAuth = await httpRequest(bus, { path: '/healthz', token: 'not-a-real-token' })
    assert.equal(withBogusAuth.status, 200)
    assert.deepEqual(withBogusAuth.json, { ok: true })
  })

  test('Host must be the configured loopback host:port; evil and wrong-port hosts get 403', async () => {
    const wrongPort = bus.port === 65535 ? 1 : bus.port + 1
    for (const host of [
      `evil.example:${bus.port}`,
      `127.0.0.1:${wrongPort}`,
      '127.0.0.1',
      `127.0.0.1:${bus.port}.evil.test`,
      `localhost.evil.test:${bus.port}`,
    ]) {
      const response = await httpRequest(bus, { path: '/healthz', host })
      expectError(response, 403, 'forbidden_host', `host=${host}`)
    }

    const localhost = await httpRequest(bus, { path: '/healthz', host: `localhost:${bus.port}` })
    assert.equal(localhost.status, 200)
    const uppercase = await httpRequest(bus, { path: '/healthz', host: `LOCALHOST:${bus.port}` })
    assert.equal(uppercase.status, 200)

    const rejectedPost = await postMessage(bus, human.token, command('conv-host', 'host-1', 'should not be stored'), {
      host: `evil.example:${bus.port}`,
    })
    expectError(rejectedPost, 403, 'forbidden_host')
    const history = await getMessages(bus, agent.token, 'conv-host')
    assert.deepEqual(history.json, { items: [], next_seq: 0, head_seq: 0 })
  })

  test('Origin, when present, must exactly match the request Host origin; null and cross-origin are rejected', async () => {
    const port = bus.port
    const origin = `http://127.0.0.1:${port}`
    const conversation = 'conv-origin'

    const sameOrigin = await postMessage(bus, human.token, command(conversation, 'origin-ok', 'same origin'), { origin })
    assert.equal(sameOrigin.status, 200)

    const badOrigins = [
      'null',
      `http://localhost:${port}`,
      `https://127.0.0.1:${port}`,
      `http://127.0.0.1:${port}/`,
      `http://127.0.0.1:${port + 1}`,
      'http://evil.example',
      `http://127.0.0.1:${port}.evil.test`,
      'file://',
    ]
    for (const bad of badOrigins) {
      const response = await postMessage(bus, human.token, command(conversation, `origin-bad-${bad.length}`, 'cross origin'), { origin: bad })
      expectError(response, 403, 'forbidden_origin', `origin=${bad}`)
    }
    expectError(await httpRequest(bus, { path: '/healthz', origin: 'null' }), 403, 'forbidden_origin')
    expectError(await getMessages(bus, human.token, conversation, '', { origin: `http://localhost:${port}` }), 403, 'forbidden_origin')

    const localhostHost = `localhost:${port}`
    const localhostOrigin = await postMessage(bus, human.token, command(conversation, 'origin-localhost-ok', 'localhost same origin'), {
      host: localhostHost,
      origin: `http://localhost:${port}`,
    })
    assert.equal(localhostOrigin.status, 200)

    expectError(
      await httpRequest(bus, { method: 'OPTIONS', path: '/v1/messages', origin: 'http://evil.example' }),
      403,
      'forbidden_origin',
    )
    const preflight = await httpRequest(bus, { method: 'OPTIONS', path: '/v1/messages', origin })
    expectError(preflight, 405, 'method_not_allowed')
    assert.equal(preflight.headers['access-control-allow-origin'], undefined)
    assert.equal(preflight.headers.allow, 'POST')

    const history = await readAll(bus, agent.token, conversation)
    assert.deepEqual(history.items.map((item) => item.id), ['origin-ok', 'origin-localhost-ok'])
  })

  test('Bearer authentication: missing, malformed and unknown tokens are 401; query tokens are not accepted', async () => {
    const conversation = 'conv-auth'
    const body = command(conversation, 'auth-1', 'hello')
    const missing = await postMessage(bus, undefined, body)
    const missingError = expectError(missing, 401, 'unauthorized')
    assert.equal(missing.headers['www-authenticate'], 'Bearer')
    assert.ok(!/token/i.test(missingError.message.replace('Authentication', '')))

    for (const token of ['not-a-real-token', `${human.token}x`, `x${human.token}`]) {
      expectError(await postMessage(bus, token, body), 401, 'unauthorized')
    }
    expectError(await postMessage(bus, undefined, body, { headers: { Authorization: `Basic ${human.token}` } }), 401, 'unauthorized')
    expectError(await postMessage(bus, undefined, body, { headers: { Authorization: 'Bearer' } }), 401, 'unauthorized')
    expectError(await postMessage(bus, undefined, body, { path: `/v1/messages?token=${encodeURIComponent(human.token)}` }), 401, 'unauthorized')

    expectError(await getMessages(bus, undefined, conversation), 401, 'unauthorized')
    expectError(await getMessages(bus, 'wrong-token', conversation), 401, 'unauthorized')

    const history = await getMessages(bus, human.token, conversation)
    assert.deepEqual(history.json, { items: [], next_seq: 0, head_seq: 0 })
    assert.ok(!bus.stderr().includes('not-a-real-token'), 'unknown tokens must not be logged')
    assert.ok(!bus.stderr().includes(human.token), 'valid tokens must not be logged')
  })

  test('human command: server-derived from, envelope shape, implicit thread root, optional client id, GET history', async () => {
    const conversation = 'conv-life'
    const created = await postMessage(bus, human.token, {
      id: 'cmd-1',
      conversation,
      kind: 'command',
      payload: { text: 'hello world' },
      correlation_id: 'corr-1',
    })
    assert.equal(created.status, 200)
    assert.deepEqual(Object.keys(created.json).sort(), ENVELOPE_KEYS)
    assert.equal(created.json.id, 'cmd-1')
    assert.equal(created.json.conversation, conversation)
    assert.equal(created.json.thread, 'cmd-1', 'a command without thread opens a new thread rooted at its own id')
    assert.equal(created.json.seq, 1)
    assert.deepEqual(created.json.from, { type: 'human', id: 'alice' })
    assert.equal(created.json.kind, 'command')
    assert.deepEqual(created.json.payload, { text: 'hello world' })
    assert.equal(created.json.correlation_id, 'corr-1')
    assert.equal(new Date(created.json.created_at).toISOString(), created.json.created_at)

    // Any configured principal may read an existing conversation.
    const asAgent = await getMessages(bus, agent.token, conversation)
    assert.equal(asAgent.status, 200)
    assert.deepEqual(asAgent.json, { items: [created.json], next_seq: 1, head_seq: 1 })
    const asHuman = await getMessages(bus, human.token, conversation, '?after_seq=0')
    assert.deepEqual(asHuman.json, { items: [created.json], next_seq: 1, head_seq: 1 })
    const afterOne = await getMessages(bus, human.token, conversation, '?after_seq=1')
    assert.deepEqual(afterOne.json, { items: [], next_seq: 1, head_seq: 1 })

    const generated = await postMessage(bus, human.token, command(conversation, undefined, 'second message'))
    assert.equal(generated.status, 200)
    assert.match(generated.json.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(generated.json.thread, generated.json.id, 'server-generated id also roots the thread')
    assert.equal(generated.json.seq, 2)
    assert.equal(generated.json.correlation_id, null)
    assert.deepEqual(generated.json.from, { type: 'human', id: 'alice' })

    const all = await readAll(bus, agent.token, conversation, 50)
    assert.deepEqual(all.items.map((item) => item.seq), [1, 2])
    assert.deepEqual(all.items[0], created.json)
    assert.deepEqual(all.items[1], generated.json)
    assert.equal(all.nextSeq, 2)

    // Id-like characters such as ':' are accepted and URL-encoded conversation ids resolve.
    const colon = await postMessage(bus, human.token, command('conv:encoded', 'colon-1', 'encoded conversation'))
    assert.equal(colon.status, 200)
    const colonHistory = await getMessages(bus, agent.token, 'conv:encoded')
    assert.equal(colonHistory.status, 200)
    assert.equal(colonHistory.json.items.length, 1)
    assert.equal(colonHistory.json.items[0].conversation, 'conv:encoded')
  })

  test('kind authorization: humans only command, agents only status/result; from and unknown fields are rejected', async () => {
    const conversation = 'conv-kind'
    const root = await postMessage(bus, human.token, command(conversation, 'root-kind', 'please do the task'))
    assert.equal(root.status, 200)

    const status = await postMessage(bus, agent.token, {
      id: 'st-1', conversation, thread: 'root-kind', kind: 'status', payload: { text: 'working on it' }, correlation_id: 'ticket-1',
    })
    assert.equal(status.status, 200)
    assert.equal(status.json.seq, 2)
    assert.equal(status.json.thread, 'root-kind')
    assert.deepEqual(status.json.from, { type: 'agent', id: 'orchestrator' })

    const result = await postMessage(bus, agent.token, {
      id: 'res-1', conversation, thread: 'root-kind', kind: 'result', payload: { text: 'done' },
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.seq, 3)

    // Role matrix: known but disallowed kinds are 403; unknown kinds are 400.
    expectError(await postMessage(bus, agent.token, command(conversation, 'agent-command-1', 'agent tries to command')), 403, 'forbidden_kind')
    expectError(await postMessage(bus, agent.token, command(conversation, 'agent-command-2', 'agent tries again', { thread: 'root-kind' })), 403, 'forbidden_kind')
    expectError(await postMessage(bus, human.token, { id: 'human-status', conversation, thread: 'root-kind', kind: 'status', payload: { text: 'x' } }), 403, 'forbidden_kind')
    expectError(await postMessage(bus, human.token, { id: 'human-result', conversation, thread: 'root-kind', kind: 'result', payload: { text: 'x' } }), 403, 'forbidden_kind')
    // Unknown but ID-shaped kinds are captured as dead letters (202); they never become messages or consume a seq.
    const humanApproval = await postMessage(bus, human.token, { id: 'human-approval', conversation, kind: 'approval_request', payload: { text: 'x' } })
    assert.equal(humanApproval.status, 202)
    assert.equal(humanApproval.json.dead_letter.id, 'human-approval')
    assert.equal(humanApproval.json.dead_letter.reason, 'unknown_kind')
    const agentApproval = await postMessage(bus, agent.token, { id: 'agent-approval', conversation, thread: 'root-kind', kind: 'approval_response', payload: { text: 'x' } })
    assert.equal(agentApproval.status, 202)
    assert.equal(agentApproval.json.dead_letter.id, 'agent-approval')
    assert.equal(agentApproval.json.dead_letter.thread, 'root-kind')
    expectError(await postMessage(bus, human.token, { id: 'missing-kind', conversation, payload: { text: 'x' } }), 400, 'invalid_kind')
    expectError(await postMessage(bus, human.token, { id: 'numeric-kind', conversation, kind: 7, payload: { text: 'x' } }), 400, 'invalid_kind')
    expectError(await postMessage(bus, human.token, { id: 'bad-shaped-kind', conversation, kind: 'not a kind', payload: { text: 'x' } }), 400, 'invalid_kind')
    expectError(await postMessage(bus, human.token, { id: 'empty-kind', conversation, kind: '', payload: { text: 'x' } }), 400, 'invalid_kind')

    // from is always server-derived: any client-supplied from is rejected without echoing it.
    const spoof = { type: 'human', id: 'alice' }
    const humanSpoof = await postMessage(bus, human.token, { ...command(conversation, 'spoof-1', 'pretend'), from: spoof })
    expectError(humanSpoof, 400, 'forbidden_field')
    assert.ok(!humanSpoof.text.includes('"spoof-1"'))
    expectError(await postMessage(bus, agent.token, {
      id: 'spoof-2', conversation, thread: 'root-kind', kind: 'status', payload: { text: 'impersonate human' }, from: { type: 'human', id: 'alice' },
    }), 400, 'forbidden_field')

    // Unknown top-level and payload fields are rejected.
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'unknown-field', 'x'), extra: true }), 400, 'unknown_field')
    expectError(await postMessage(bus, human.token, { id: 'payload-extra', conversation, kind: 'command', payload: { text: 'x', file: 'y' } }), 400, 'invalid_payload')
    expectError(await postMessage(bus, human.token, { id: 'payload-string', conversation, kind: 'command', payload: 'x' }), 400, 'invalid_payload')
    expectError(await postMessage(bus, human.token, { id: 'payload-empty', conversation, kind: 'command', payload: { text: '' } }), 400, 'invalid_payload')
    expectError(await postMessage(bus, human.token, { id: 'payload-num', conversation, kind: 'command', payload: { text: 5 } }), 400, 'invalid_payload')
    expectError(await postMessage(bus, human.token, { id: 'payload-missing', conversation, kind: 'command' }), 400, 'invalid_payload')
    expectError(await postMessage(bus, human.token, { id: 'payload-null', conversation, kind: 'command', payload: null }), 400, 'invalid_payload')

    // Identifier validation.
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad id', 'x') }), 400, 'invalid_message_id')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'x', 'y'), id: 5 }), 400, 'invalid_message_id')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'x', 'y'), id: null }), 400, 'invalid_message_id')
    expectError(await postMessage(bus, human.token, { ...command('bad/conversation', 'x', 'y') }), 400, 'invalid_conversation')
    expectError(await postMessage(bus, human.token, { id: 'no-conv', kind: 'command', payload: { text: 'x' } }), 400, 'invalid_conversation')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad-thread', 'x'), thread: 'bad thread' }), 400, 'invalid_thread')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad-thread2', 'x'), thread: 5 }), 400, 'invalid_thread')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad-thread3', 'x'), thread: null }), 400, 'invalid_thread')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad-corr', 'x'), correlation_id: 42 }), 400, 'invalid_correlation_id')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad-corr2', 'x'), correlation_id: '' }), 400, 'invalid_correlation_id')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad-corr3', 'x'), correlation_id: 'c'.repeat(129) }), 400, 'invalid_correlation_id')
    expectError(await postMessage(bus, human.token, { ...command(conversation, 'bad-corr4', 'x'), correlation_id: 'line\nbreak' }), 400, 'invalid_correlation_id')

    const all = await readAll(bus, human.token, conversation)
    assert.deepEqual(all.items.map((item) => item.id), ['root-kind', 'st-1', 'res-1'])
    assert.deepEqual(all.items.map((item) => item.seq), [1, 2, 3])
    assert.equal(all.items[0].correlation_id, null)
    assert.equal(all.items[1].correlation_id, 'ticket-1')
  })

  test('idempotency: identical replay returns the original; changed content or principal is 409 and never advances seq', async () => {
    const conversation = 'conv-idem'
    const payload = { id: 'dup-1', conversation, kind: 'command', payload: { text: 'same text' }, correlation_id: 'c1' }
    const first = await postMessage(bus, human.token, payload)
    assert.equal(first.status, 200)
    assert.equal(first.json.seq, 1)

    const replay = await postMessage(bus, human.token, payload)
    assert.equal(replay.status, 200)
    assert.deepEqual(replay.json, first.json)

    // Reordered JSON keys and whitespace normalize to the same content.
    const reordered = JSON.stringify({ correlation_id: 'c1', payload: { text: 'same text' }, kind: 'command', conversation, id: 'dup-1' }, null, 2)
    const normalized = await httpRequest(bus, { method: 'POST', path: '/v1/messages', token: human.token, body: reordered })
    assert.equal(normalized.status, 200)
    assert.deepEqual(normalized.json, first.json)

    // correlation_id omitted and explicit null normalize identically.
    const nullA = await postMessage(bus, human.token, command(conversation, 'dup-null', 'null correlation'))
    const nullB = await postMessage(bus, human.token, { ...command(conversation, 'dup-null', 'null correlation'), correlation_id: null })
    assert.equal(nullA.status, 200)
    assert.equal(nullB.status, 200)
    assert.deepEqual(nullB.json, nullA.json)

    // Root command with implicit thread, then a root of the same conversation.
    const root = await postMessage(bus, human.token, command(conversation, 'root-idem', 'root text'))
    assert.equal(root.json.seq, 3)
    const explicitSameThread = await postMessage(bus, human.token, command(conversation, 'root-idem', 'root text', { thread: 'root-idem' }))
    assert.equal(explicitSameThread.status, 200)
    assert.deepEqual(explicitSameThread.json, root.json)
    const implicitAgain = await postMessage(bus, human.token, command(conversation, 'root-idem', 'root text'))
    assert.deepEqual(implicitAgain.json, root.json)

    const agentMessage = await postMessage(bus, agent.token, {
      id: 'agent-1', conversation, thread: 'root-idem', kind: 'status', payload: { text: 'agent update' },
    })
    assert.equal(agentMessage.status, 200)
    assert.equal(agentMessage.json.seq, 4)
    const agentReplay = await postMessage(bus, agent.token, {
      id: 'agent-1', conversation, thread: 'root-idem', kind: 'status', payload: { text: 'agent update' },
    })
    assert.equal(agentReplay.status, 200)
    assert.deepEqual(agentReplay.json, agentMessage.json)

    // Different payload -> 409.
    expectError(await postMessage(bus, human.token, { ...payload, payload: { text: 'different text' } }), 409, 'id_conflict')
    // Different correlation_id -> 409.
    expectError(await postMessage(bus, human.token, { ...payload, correlation_id: 'c2' }), 409, 'id_conflict')
    // Different principal (human tries to reuse the agent's id) -> 409.
    expectError(await postMessage(bus, human.token, {
      id: 'agent-1', conversation, thread: 'root-idem', kind: 'command', payload: { text: 'agent update' },
    }), 409, 'id_conflict')
    // Different principal and kind (agent tries to reuse the human id) -> 409.
    expectError(await postMessage(bus, agent.token, {
      id: 'dup-1', conversation, thread: 'root-idem', kind: 'status', payload: { text: 'same text' }, correlation_id: 'c1',
    }), 409, 'id_conflict')
    // Agent payload change -> 409.
    expectError(await postMessage(bus, agent.token, {
      id: 'agent-1', conversation, thread: 'root-idem', kind: 'status', payload: { text: 'changed' },
    }), 409, 'id_conflict')
    // Different thread for an existing id -> 409.
    expectError(await postMessage(bus, human.token, command(conversation, 'root-idem', 'root text', { thread: 'dup-1' })), 409, 'id_conflict')

    const afterConflicts = await readAll(bus, agent.token, conversation)
    assert.deepEqual(afterConflicts.items.map((item) => item.seq), [1, 2, 3, 4])
    assert.deepEqual(afterConflicts.items.map((item) => item.id), ['dup-1', 'dup-null', 'root-idem', 'agent-1'])

    // A conflict does not consume a seq: the next new message is 5.
    const next = await postMessage(bus, human.token, command(conversation, 'after-conflicts', 'next', { thread: 'root-idem' }))
    assert.equal(next.status, 200)
    assert.equal(next.json.seq, 5)

    // Idempotency is scoped to (conversation, id): the same id may exist independently in another conversation.
    const other = await postMessage(bus, human.token, { ...payload, conversation: 'conv-idem-other' })
    assert.equal(other.status, 200)
    assert.equal(other.json.seq, 1)
    assert.equal(other.json.id, 'dup-1')
    assert.equal((await readAll(bus, human.token, conversation)).items.length, 5)
    assert.equal((await readAll(bus, human.token, 'conv-idem-other')).items.length, 1)
  })

  test('thread rules: only a threadless command opens a root; every other message needs an existing thread in the same conversation', async () => {
    const conversation = 'conv-thread'
    expectError(await postMessage(bus, agent.token, {
      id: 'ghost-1', conversation: 'conv-thread-missing', thread: 'whatever', kind: 'status', payload: { text: 'x' },
    }), 404, 'conversation_not_found')
    expectError(await postMessage(bus, human.token, {
      id: 'ghost-2', conversation: 'conv-thread-missing', thread: 'whatever', kind: 'command', payload: { text: 'x' },
    }), 404, 'conversation_not_found')

    const root = await postMessage(bus, human.token, command(conversation, 't-root', 'open a thread'))
    assert.equal(root.status, 200)
    assert.equal(root.json.thread, 't-root')
    assert.equal(root.json.seq, 1)

    const follow = await postMessage(bus, human.token, command(conversation, 't-follow', 'follow up', { thread: 't-root' }))
    assert.equal(follow.status, 200)
    assert.equal(follow.json.thread, 't-root')
    assert.equal(follow.json.seq, 2)

    // Naming a non-existent thread explicitly is NOT a way to open a new root.
    expectError(await postMessage(bus, human.token, command(conversation, 't-new', 'cannot open this way', { thread: 't-new' })), 404, 'thread_not_found')

    // Agent messages must name an existing thread.
    expectError(await postMessage(bus, agent.token, { id: 'no-thread-status', conversation, kind: 'status', payload: { text: 'x' } }), 400, 'thread_required')
    expectError(await postMessage(bus, agent.token, { id: 'no-thread-result', conversation, kind: 'result', payload: { text: 'x' } }), 400, 'thread_required')
    expectError(await postMessage(bus, agent.token, { id: 'missing-thread', conversation, thread: 'nope', kind: 'status', payload: { text: 'x' } }), 404, 'thread_not_found')

    const status = await postMessage(bus, agent.token, { id: 't-status', conversation, thread: 't-root', kind: 'status', payload: { text: 'status update' } })
    assert.equal(status.status, 200)
    assert.equal(status.json.seq, 3)

    // Threads are scoped to one conversation.
    const other = await postMessage(bus, human.token, command('conv-thread-other', 'other-root', 'other conversation'))
    assert.equal(other.json.seq, 1)
    expectError(await postMessage(bus, agent.token, { id: 'cross-thread', conversation, thread: 'other-root', kind: 'status', payload: { text: 'x' } }), 404, 'thread_not_found')
    expectError(await postMessage(bus, human.token, command(conversation, 'cross-thread-2', 'x', { thread: 'other-root' })), 404, 'thread_not_found')

    const history = await readAll(bus, agent.token, conversation)
    assert.deepEqual(history.items.map((item) => item.id), ['t-root', 't-follow', 't-status'])
    assert.deepEqual(history.items.map((item) => item.thread), ['t-root', 't-root', 't-root'])
    const otherHistory = await readAll(bus, agent.token, 'conv-thread-other')
    assert.deepEqual(otherHistory.items.map((item) => item.id), ['other-root'])
  })

  test('pagination: seq > after_seq ascending, limit, and next_seq cursor semantics', async () => {
    const conversation = 'conv-page'
    const root = await postMessage(bus, human.token, command(conversation, 'p-1', 'm-1'))
    assert.equal(root.status, 200)
    for (let index = 2; index <= 12; index++) {
      const posted = await postMessage(bus, human.token, command(conversation, `p-${index}`, `m-${index}`, { thread: 'p-1' }))
      assert.equal(posted.status, 200, `post ${index}`)
      assert.equal(posted.json.seq, index)
    }

    const page1 = await getMessages(bus, agent.token, conversation, '?after_seq=0&limit=5')
    assert.equal(page1.status, 200)
    assert.deepEqual(page1.json.items.map((item) => item.seq), [1, 2, 3, 4, 5])
    assert.equal(page1.json.next_seq, 5)
    const page2 = await getMessages(bus, agent.token, conversation, '?after_seq=5&limit=5')
    assert.deepEqual(page2.json.items.map((item) => item.seq), [6, 7, 8, 9, 10])
    assert.equal(page2.json.next_seq, 10)
    const page3 = await getMessages(bus, agent.token, conversation, '?after_seq=10&limit=5')
    assert.deepEqual(page3.json.items.map((item) => item.seq), [11, 12])
    assert.equal(page3.json.next_seq, 12)
    const page4 = await getMessages(bus, agent.token, conversation, '?after_seq=12&limit=5')
    assert.deepEqual(page4.json, { items: [], next_seq: 12, head_seq: 12 })

    // after_seq in the middle returns strictly greater seqs.
    const middle = await getMessages(bus, agent.token, conversation, '?after_seq=4&limit=3')
    assert.deepEqual(middle.json.items.map((item) => item.seq), [5, 6, 7])
    assert.equal(middle.json.next_seq, 7)

    // Default page limit includes everything here.
    const defaults = await getMessages(bus, agent.token, conversation)
    assert.equal(defaults.json.items.length, 12)
    assert.equal(defaults.json.next_seq, 12)
    assert.deepEqual(defaults.json.items.map((item) => item.id), Array.from({ length: 12 }, (_, index) => `p-${index + 1}`))

    // Limit is clamped to the documented maximum.
    const hugeLimit = await getMessages(bus, agent.token, conversation, '?limit=10000')
    assert.equal(hugeLimit.status, 200)
    assert.equal(hugeLimit.json.items.length, 12)
    assert.equal(hugeLimit.json.next_seq, 12)

    // Reading every page with a tiny limit is gap-free and duplicate-free.
    const all = await readAll(bus, agent.token, conversation, 3)
    assert.deepEqual(all.items.map((item) => item.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    assert.equal(all.nextSeq, 12)

    // A conversation that has never received a message reads as an empty page and is not created.
    const empty = await getMessages(bus, agent.token, 'conv-page-none')
    assert.deepEqual(empty.json, { items: [], next_seq: 0, head_seq: 0 })
    const emptyCursor = await getMessages(bus, agent.token, 'conv-page-none', '?after_seq=7')
    assert.deepEqual(emptyCursor.json, { items: [], next_seq: 7, head_seq: 0 })
  })

  test('GET query validation rejects malformed cursors and unknown or duplicate parameters with 400', async () => {
    const conversation = 'conv-query'
    assert.equal((await postMessage(bus, human.token, command(conversation, 'q-root', 'query root'))).status, 200)
    const cases = [
      ['?limit=0', 'invalid_limit'],
      ['?limit=-1', 'invalid_limit'],
      ['?limit=abc', 'invalid_limit'],
      ['?limit=1.5', 'invalid_limit'],
      ['?limit=', 'invalid_limit'],
      ['?after_seq=-1', 'invalid_after_seq'],
      ['?after_seq=abc', 'invalid_after_seq'],
      ['?after_seq=1.5', 'invalid_after_seq'],
      ['?after_seq=', 'invalid_after_seq'],
      ['?after_seq=01', 'invalid_after_seq'],
      ['?after_seq=9007199254740992', 'invalid_after_seq'],
      ['?foo=1', 'invalid_query'],
      ['?after_seq=0&after_seq=1', 'invalid_query'],
      ['?limit=1&limit=2', 'invalid_query'],
      ['?after_seq=0&limit=10&extra=', 'invalid_query'],
    ]
    for (const [query, code] of cases) {
      const response = await getMessages(bus, agent.token, conversation, query)
      expectError(response, 400, code, query)
    }
    const valid = await getMessages(bus, agent.token, conversation, '?after_seq=0&limit=10')
    assert.equal(valid.status, 200)
    assert.equal(valid.json.items.length, 1)
    assert.equal(valid.json.next_seq, 1)
  })

  test('seq is monotonic and unique per conversation under concurrent and duplicate submissions', async () => {
    const conversation = 'conv-conc'
    const root = await postMessage(bus, human.token, command(conversation, 'conc-root', 'root'))
    assert.equal(root.json.seq, 1)

    const unique = await Promise.all(Array.from({ length: 29 }, (_, index) => postMessage(
      bus, human.token, command(conversation, `conc-u-${index}`, `unique ${index}`, { thread: 'conc-root' }),
    )))
    for (const response of unique) assert.equal(response.status, 200, response.text)
    const seqs = unique.map((response) => response.json.seq).sort((a, b) => a - b)
    assert.deepEqual(seqs, Array.from({ length: 29 }, (_, index) => index + 2))

    const duplicateBody = command(conversation, 'conc-same', 'parallel duplicate', { thread: 'conc-root' })
    const duplicates = await Promise.all(Array.from({ length: 22 }, () => postMessage(bus, human.token, duplicateBody)))
    for (const response of duplicates) assert.equal(response.status, 200, response.text)
    const duplicateSeqs = new Set(duplicates.map((response) => response.json.seq))
    assert.deepEqual([...duplicateSeqs], [31], 'all concurrent identical submissions share one seq')
    for (const response of duplicates) assert.deepEqual(response.json, duplicates[0].json)

    const last = await postMessage(bus, human.token, command(conversation, 'conc-last', 'last', { thread: 'conc-root' }))
    assert.equal(last.json.seq, 32)

    const all = await readAll(bus, agent.token, conversation, 50)
    const allSeqs = all.items.map((item) => item.seq)
    assert.deepEqual(allSeqs, Array.from({ length: 32 }, (_, index) => index + 1), 'seqs are contiguous 1..32 with no gaps or duplicates')
    assert.equal(new Set(all.items.map((item) => item.id)).size, 32)

    // A second conversation has its own independent seq stream.
    const otherRoot = await postMessage(bus, human.token, command('conv-conc-b', 'b-root', 'other root'))
    assert.equal(otherRoot.json.seq, 1)
    const otherReplies = await Promise.all(Array.from({ length: 10 }, (_, index) => postMessage(
      bus, human.token, command('conv-conc-b', `b-${index}`, `other ${index}`, { thread: 'b-root' }),
    )))
    assert.deepEqual(otherReplies.map((response) => response.json.seq).sort((a, b) => a - b), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    assert.equal((await readAll(bus, agent.token, conversation, 50)).items.length, 32)
  })

  test('page limit is clamped to 200 even when more messages exist', async () => {
    const conversation = 'conv-clamp'
    const root = await postMessage(bus, human.token, command(conversation, 'clamp-root', 'root'))
    assert.equal(root.json.seq, 1)
    const replies = await Promise.all(Array.from({ length: 204 }, (_, index) => postMessage(
      bus, human.token, command(conversation, `clamp-${index}`, `clamped ${index}`, { thread: 'clamp-root' }),
    )))
    for (const response of replies) assert.equal(response.status, 200, response.text)

    const first = await getMessages(bus, agent.token, conversation, '?after_seq=0&limit=10000')
    assert.equal(first.status, 200)
    assert.equal(first.json.items.length, 200)
    assert.equal(first.json.items[0].seq, 1)
    assert.equal(first.json.items[199].seq, 200)
    assert.equal(first.json.next_seq, 200)
    const second = await getMessages(bus, agent.token, conversation, '?after_seq=200&limit=10000')
    assert.equal(second.json.items.length, 5)
    assert.deepEqual(second.json.items.map((item) => item.seq), [201, 202, 203, 204, 205])
    assert.equal(second.json.next_seq, 205)
    const exhausted = await getMessages(bus, agent.token, conversation, '?after_seq=205&limit=10000')
    assert.deepEqual(exhausted.json, { items: [], next_seq: 205, head_seq: 205 })
  })

  test('HTTP/JSON edge cases: malformed input, media types, body limits, unknown routes and methods', async () => {
    const conversation = 'conv-http'
    const post = (body, options = {}) => postMessage(bus, human.token, body, options)

    expectError(await httpRequest(bus, { method: 'POST', path: '/v1/messages', token: human.token, body: '{' }), 400, 'invalid_json')
    expectError(await httpRequest(bus, { method: 'POST', path: '/v1/messages', token: human.token, body: '' }), 400, 'invalid_json')
    expectError(await httpRequest(bus, {
      method: 'POST', path: '/v1/messages', token: human.token,
      headers: { 'Content-Type': 'application/json', 'Content-Length': '2' }, rawBody: Buffer.from([0xff, 0xfe]),
    }), 400, 'invalid_json')
    for (const body of ['[]', '"a string"', 'null', '42']) {
      expectError(await httpRequest(bus, { method: 'POST', path: '/v1/messages', token: human.token, body }), 400, 'invalid_request', body)
    }

    const validBody = command(conversation, 'ctype-ok', 'valid json')
    expectError(await post(validBody, { headers: { 'Content-Type': 'text/plain' } }), 415, 'unsupported_media_type')
    const rawPayload = JSON.stringify(validBody)
    expectError(await httpRequest(bus, {
      method: 'POST', path: '/v1/messages', token: human.token,
      headers: { 'Content-Length': String(Buffer.byteLength(rawPayload)) }, rawBody: rawPayload,
    }), 415, 'unsupported_media_type')
    // A charset parameter on application/json is accepted.
    const withCharset = await httpRequest(bus, {
      method: 'POST', path: '/v1/messages', token: human.token,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: command('conv-http-charset', 'charset-ok', 'valid json with charset'),
    })
    assert.equal(withCharset.status, 200, withCharset.text)
    assert.equal(withCharset.json.id, 'charset-ok')

    // Oversized bodies: Content-Length path and chunked path both 413, nothing stored.
    const oversized = JSON.stringify({ conversation, kind: 'command', id: 'too-big', payload: { text: 'a'.repeat(70_000) } })
    assert.ok(Buffer.byteLength(oversized) > 65_536)
    expectError(await httpRequest(bus, { method: 'POST', path: '/v1/messages', token: human.token, body: oversized }), 413, 'body_too_large')
    const chunks = []
    for (let offset = 0; offset < oversized.length; offset += 8000) chunks.push(oversized.slice(offset, offset + 8000))
    expectError(await httpRequest(bus, { method: 'POST', path: '/v1/messages', token: human.token, chunks }), 413, 'body_too_large')

    // Field limits.
    expectError(await post(command(conversation, 'text-too-long', 'b'.repeat(16_385))), 413, 'text_too_large')

    // Unknown routes and wrong methods.
    expectError(await httpRequest(bus, { path: '/', token: human.token }), 404, 'not_found')
    expectError(await httpRequest(bus, { path: '/v1/nope', token: human.token }), 404, 'not_found')
    expectError(await httpRequest(bus, { method: 'POST', path: '/v1/messages/', token: human.token, body: validBody }), 404, 'not_found')
    expectError(await httpRequest(bus, { method: 'POST', path: '/v1/conversations/conv-http/messages/extra', token: human.token, body: validBody }), 404, 'not_found')

    const getOnPost = await httpRequest(bus, { path: '/v1/messages', token: human.token })
    expectError(getOnPost, 405, 'method_not_allowed')
    assert.equal(getOnPost.headers.allow, 'POST')
    const postOnGet = await httpRequest(bus, { method: 'POST', path: `/v1/conversations/${conversation}/messages`, token: human.token, body: validBody })
    expectError(postOnGet, 405, 'method_not_allowed')
    assert.equal(postOnGet.headers.allow, 'GET')
    const postHealth = await httpRequest(bus, { method: 'POST', path: '/healthz', token: human.token, body: validBody })
    expectError(postHealth, 405, 'method_not_allowed')
    assert.equal(postHealth.headers.allow, 'GET')
    const deleteHealth = await httpRequest(bus, { method: 'DELETE', path: '/healthz' })
    expectError(deleteHealth, 405, 'method_not_allowed')

    // URL path edge cases.
    expectError(await httpRequest(bus, { path: '/v1/conversations/%2F/messages', token: human.token }), 400, 'invalid_conversation')
    expectError(await httpRequest(bus, { path: '/v1/conversations/%ZZ/messages', token: human.token }), 400, 'invalid_conversation')
    expectError(await httpRequest(bus, { path: '/v1/conversations/bad%20id/messages', token: human.token }), 400, 'invalid_conversation')

    // Nothing from any rejected request was stored.
    assert.deepEqual((await readAll(bus, human.token, conversation)).items, [])

    // Boundary: maximum text length (16 KiB chars) is accepted and round-trips.
    const text = 'x'.repeat(16_384)
    const max = await postMessage(bus, human.token, { id: 'max-text', conversation: 'conv-maxtxt', kind: 'command', payload: { text } })
    assert.equal(max.status, 200)
    const stored = await getMessages(bus, human.token, 'conv-maxtxt', '?after_seq=0&limit=200')
    assert.equal(stored.json.items[0].payload.text.length, 16_384)
    assert.equal(stored.json.items[0].payload.text, text)
  })
})

describe('DLP, body-free logs and audit metadata, persistence', () => {
  test('high-confidence credentials are rejected before any write and never reach responses, logs, DB bytes or audit', async () => {
    const dir = makeTempDir()
    let bus = await startBus({ dir })
    try {
      const conversation = 'conv-sec'
      const rootText = 'safe root request text'
      const root = await postMessage(bus, human.token, { id: 'sec-root', conversation, kind: 'command', payload: { text: rootText } })
      assert.equal(root.status, 200)
      assert.equal(root.json.seq, 1)

      const canaries = [
        'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00',
        'github_pat_11AA22BB33CC44DD55EE66FF77GG88HH99II00JJ',
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEcanaryCanary1234567890\n-----END RSA PRIVATE KEY-----',
        'sk-proj-canaryCanary1234567890abcdef',
      ]
      const fragments = ['Aa11Bb22', '11AA22BB33', 'canaryCanary', 'BEGIN RSA PRIVATE KEY', 'ghp_', 'github_pat_', 'sk-proj-']
      for (let index = 0; index < canaries.length; index++) {
        const canary = canaries[index]
        const response = await postMessage(bus, human.token, {
          id: `sec-bad-${index}`, conversation, kind: 'command', payload: { text: `please handle this: ${canary}` },
        })
        const error = expectError(response, 422, 'dlp_rejected', `canary ${index}`)
        for (const fragment of [...fragments, canary]) {
          assert.ok(!response.text.includes(fragment), `response leaked ${fragment}`)
          assert.ok(!error.message.includes(fragment), `error message leaked ${fragment}`)
        }
      }

      // The guard applies to agent messages too.
      const agentBad = await postMessage(bus, agent.token, {
        id: 'sec-agent-bad', conversation, thread: 'sec-root', kind: 'status', payload: { text: `status ${canaries[0]}` },
      })
      expectError(agentBad, 422, 'dlp_rejected')
      assert.ok(!agentBad.text.includes('ghp_'))

      // Credentials in metadata fields (correlation_id, message id) are also rejected before any write.
      expectError(await postMessage(bus, human.token, {
        id: 'sec-corr-bad', conversation, thread: 'sec-root', kind: 'command', payload: { text: 'benign' }, correlation_id: `corr-${canaries[3]}`,
      }), 422, 'dlp_rejected')
      expectError(await postMessage(bus, human.token, {
        id: 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00', conversation, thread: 'sec-root', kind: 'command', payload: { text: 'benign' },
      }), 422, 'dlp_rejected')

      // Benign lookalikes are not blocked.
      const benign = await postMessage(bus, human.token, {
        id: 'sec-benign', conversation, thread: 'sec-root', kind: 'command', payload: { text: 'task-1234567890 and sk-short are ordinary words' },
      })
      assert.equal(benign.status, 200)
      assert.equal(benign.json.seq, 2)

      const marker = 'unique-body-marker-5b8c1e'
      const marked = await postMessage(bus, human.token, {
        id: 'sec-marked', conversation, thread: 'sec-root', kind: 'command', payload: { text: `valid text ${marker}` },
      })
      assert.equal(marked.status, 200)
      assert.equal(marked.json.seq, 3)

      const history = await readAll(bus, agent.token, conversation)
      assert.deepEqual(history.items.map((item) => item.id), ['sec-root', 'sec-benign', 'sec-marked'])
      assert.deepEqual(history.items.map((item) => item.seq), [1, 2, 3])

      // Bus logs never contain bodies, canaries, correlation ids or tokens.
      const logs = bus.stdout() + bus.stderr()
      for (const secret of [...canaries, ...fragments, marker, rootText, human.token, agent.token, 'valid text']) {
        assert.ok(!logs.includes(secret), `logs leaked: ${secret}`)
      }
      assert.ok(logs.includes('dlp_rejected'), 'request log records only the error code')
      assert.ok(!bus.stdout().includes('dlp_rejected'), 'stdout is reserved for the listening line')
      const stdoutLines = bus.stdout().split(/\r?\n/).filter((line) => line.length > 0)
      assert.equal(stdoutLines.length, 1)
      assert.ok(stdoutLines[0].startsWith('LOCAL_SESSION_BUS_LISTENING '))
      for (const line of bus.stderr().split(/\r?\n/).filter((entry) => entry.trim().startsWith('{'))) {
        JSON.parse(line) // every structured log line is valid JSON
      }

      await bus.stop()

      // Raw database, WAL and SHM bytes contain no canary fragments.
      for (const suffix of ['', '-wal', '-shm']) {
        let bytes
        try { bytes = readFileSync(`${bus.dbPath}${suffix}`) } catch { bytes = Buffer.alloc(0) }
        for (const secret of [...canaries, ...fragments]) {
          assert.equal(bytes.includes(Buffer.from(secret, 'utf8')), false, `${suffix || 'main'} database bytes leaked: ${secret}`)
        }
      }

      const db = new DatabaseSync(bus.dbPath)
      try {
        const journal = db.prepare('PRAGMA journal_mode').get()
        assert.equal(String(journal.journal_mode).toLowerCase(), 'wal')

        const messageRows = db.prepare('SELECT * FROM messages ORDER BY conversation_id, seq').all()
        assert.deepEqual(messageRows.map((row) => row.id), ['sec-root', 'sec-benign', 'sec-marked'])
        for (const row of messageRows) {
          const serialized = JSON.stringify(row)
          for (const secret of [...canaries, ...fragments]) assert.ok(!serialized.includes(secret), `messages leaked: ${secret}`)
        }

        const conversationRows = db.prepare('SELECT id FROM conversations ORDER BY id').all()
        assert.deepEqual(conversationRows.map((row) => row.id), [conversation], 'rejected requests do not create conversations')

        // audit_log has exactly the documented metadata columns and one row per stored message.
        const auditColumns = db.prepare('PRAGMA table_info(audit_log)').all().map((column) => column.name)
        assert.deepEqual(auditColumns, ['id', 'actor_type', 'actor_id', 'action', 'conversation_id', 'message_id', 'kind', 'timestamp', 'payload_hash'])
        const auditRows = db.prepare('SELECT * FROM audit_log ORDER BY id').all()
        assert.equal(auditRows.length, 3)
        const payloadById = new Map(messageRows.map((row) => [row.id, row.payload_json]))
        for (const row of auditRows) {
          assert.equal(row.action, 'message.created')
          assert.equal(row.actor_type, 'human')
          assert.equal(row.actor_id, 'alice')
          assert.equal(row.conversation_id, conversation)
          assert.equal(row.kind, 'command')
          assert.equal(new Date(row.timestamp).toISOString(), row.timestamp)
          // payload_hash = SHA-256 hex of the canonical stored payload_json; the body itself is never audited.
          assert.equal(row.payload_hash, createHash('sha256').update(payloadById.get(row.message_id), 'utf8').digest('hex'))
          assert.match(row.payload_hash, /^[0-9a-f]{64}$/)
          const serialized = JSON.stringify(row)
          for (const secret of [...canaries, ...fragments, marker, rootText, 'valid text', 'safe root']) {
            assert.ok(!serialized.includes(secret), `audit_log leaked: ${secret}`)
          }
        }
        assert.deepEqual(auditRows.map((row) => row.message_id), ['sec-root', 'sec-benign', 'sec-marked'])

        // Current schema tables (plus SQLite's internal sequence table for AUTOINCREMENT).
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
        assert.deepEqual(tables, ['approvals', 'audit_log', 'conversations', 'dead_letters', 'messages', 'schema_migrations', 'sqlite_sequence', 'worker_events'])
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
        assert.deepEqual(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version), [1, 2, 3])
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      bus.cleanup()
    }
  })

  test('messages, seqs and audit survive a bus restart; the idempotency map survives too', async () => {
    const dir = makeTempDir()
    const portFile = join(dir, 'port.json')
    let bus = await startBus({ dir, portFile })
    let firstRoot
    let firstStatus
    try {
      const conversation = 'conv-persist'
      firstRoot = await postMessage(bus, human.token, { id: 'p-root', conversation, kind: 'command', payload: { text: 'persist me' } })
      assert.equal(firstRoot.status, 200)
      assert.equal(firstRoot.json.seq, 1)
      firstStatus = await postMessage(bus, agent.token, { id: 'p-reply', conversation, thread: 'p-root', kind: 'status', payload: { text: 'persisted status' } })
      assert.equal(firstStatus.status, 200)
      assert.equal(firstStatus.json.seq, 2)

      // Hard stop (SIGTERM / TerminateProcess) — WAL must keep committed messages.
      await bus.stop()

      bus = await startBus({ dir, portFile, principalsPath: join(dir, 'principals.json') })
      const health = await httpRequest(bus, { path: '/healthz' })
      assert.equal(health.status, 200)

      const history = await readAll(bus, human.token, conversation)
      assert.deepEqual(history.items.map((item) => item.id), ['p-root', 'p-reply'])
      assert.deepEqual(history.items.map((item) => item.seq), [1, 2])
      assert.deepEqual(history.items[0], firstRoot.json)
      assert.deepEqual(history.items[1], firstStatus.json)

      // Idempotent replay after restart returns the original without a new seq.
      const replay = await postMessage(bus, human.token, { id: 'p-root', conversation, kind: 'command', payload: { text: 'persist me' } })
      assert.equal(replay.status, 200)
      assert.deepEqual(replay.json, firstRoot.json)
      const replayStatus = await postMessage(bus, agent.token, { id: 'p-reply', conversation, thread: 'p-root', kind: 'status', payload: { text: 'persisted status' } })
      assert.deepEqual(replayStatus.json, firstStatus.json)
      // Conflicts after restart are still detected.
      expectError(await postMessage(bus, human.token, { id: 'p-root', conversation, kind: 'command', payload: { text: 'changed after restart' } }), 409, 'id_conflict')

      // seq continues from the persisted high-water mark.
      const next = await postMessage(bus, human.token, { id: 'p-next', conversation, thread: 'p-root', kind: 'command', payload: { text: 'after restart' } })
      assert.equal(next.status, 200)
      assert.equal(next.json.seq, 3)
      const result = await postMessage(bus, agent.token, { id: 'p-result', conversation, thread: 'p-root', kind: 'result', payload: { text: 'done after restart' } })
      assert.equal(result.status, 200)
      assert.equal(result.json.seq, 4)

      await bus.stop()

      const db = new DatabaseSync(bus.dbPath)
      try {
        assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal')
        assert.deepEqual(db.prepare('SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq').all(conversation).map((row) => row.seq), [1, 2, 3, 4])
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count, 4)
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM conversations').get().count, 1)
      } finally {
        db.close()
      }
    } finally {
      await bus.stop()
      bus.cleanup()
    }
  })
})
