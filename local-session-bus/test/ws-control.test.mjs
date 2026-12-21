import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { WebSocket } from 'ws'
import {
  agent,
  getApproval,
  getApprovals,
  getDeadLetters,
  getMessages,
  human,
  postApproval,
  postMessage,
  sleep,
  startBus,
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

async function withBus(options, fn) {
  const bus = await startBus({ entries: ALL_PRINCIPALS, ...options })
  try {
    return await fn(bus)
  } finally {
    await bus.stop()
    bus.cleanup()
  }
}

/**
 * Test WS client with a predicate inbox. `received` keeps the full history (including
 * consumed frames, for assertions) while `waitFor` consumes matching frames in order.
 */
function connectWs(bus, token) {
  return new Promise((resolveConnect, rejectConnect) => {
    const ws = new WebSocket(`ws://127.0.0.1:${bus.port}/v1/ws`, {
      headers: { Authorization: `Bearer ${token}` },
      perMessageDeflate: false,
      handshakeTimeout: 5000,
    })
    const received = []
    const unmatched = []
    const waiters = []
    const closeWaiters = []
    let closeInfo = null
    let upgraded = false

    ws.on('message', (data) => {
      let frame
      try { frame = JSON.parse(data.toString('utf8')) } catch { frame = { raw: data.toString('utf8') } }
      received.push(frame)
      const index = waiters.findIndex((entry) => entry.predicate(frame))
      if (index !== -1) {
        const [entry] = waiters.splice(index, 1)
        clearTimeout(entry.timer)
        entry.resolve(frame)
        return
      }
      unmatched.push(frame)
    })
    ws.on('close', (code, reason) => {
      closeInfo = { code, reason: String(reason ?? '') }
      for (const entry of waiters.splice(0)) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`WS closed before a matching frame arrived: close=${JSON.stringify(closeInfo)} received=${JSON.stringify(received)}`))
      }
      for (const entry of closeWaiters.splice(0)) {
        clearTimeout(entry.timer)
        entry.resolve(closeInfo)
      }
    })
    ws.on('error', () => { /* close follows; handshake errors are surfaced by unexpected-response */ })
    ws.once('unexpected-response', (request, response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => rejectConnect(new Error(`WS upgrade failed: HTTP ${response.statusCode} ${body}`)))
    })
    ws.once('open', () => {
      upgraded = true
      const client = {
        ws,
        received,
        get closeInfo() { return closeInfo },
        send(value) {
          ws.send(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
        },
        waitFor(predicate, timeoutMs = 6000) {
          const index = unmatched.findIndex(predicate)
          if (index !== -1) return Promise.resolve(unmatched.splice(index, 1)[0])
          if (closeInfo) return Promise.reject(new Error(`WS already closed: ${JSON.stringify(closeInfo)}; received=${JSON.stringify(received)}`))
          return new Promise((resolveFrame, rejectFrame) => {
            const entry = { predicate, resolve: resolveFrame, reject: rejectFrame }
            entry.timer = setTimeout(() => {
              const at = waiters.indexOf(entry)
              if (at !== -1) waiters.splice(at, 1)
              rejectFrame(new Error(`Timed out waiting for a WS frame; received=${JSON.stringify(received)}`))
            }, timeoutMs)
            waiters.push(entry)
          })
        },
        waitResponse(requestId, timeoutMs = 6000) {
          return client.waitFor((frame) => frame.type === 'response' && (requestId === undefined || frame.request_id === requestId), timeoutMs)
        },
        sendRequest(request, timeoutMs = 6000) {
          client.send(request)
          return client.waitResponse(request.request_id, timeoutMs)
        },
        waitClose(timeoutMs = 4000) {
          if (closeInfo) return Promise.resolve(closeInfo)
          return new Promise((resolveWait, rejectWait) => {
            const entry = { resolve: resolveWait }
            entry.timer = setTimeout(() => {
              const at = closeWaiters.indexOf(entry)
              if (at !== -1) closeWaiters.splice(at, 1)
              rejectWait(new Error(`Timed out waiting for WS close; received=${JSON.stringify(received)}`))
            }, timeoutMs)
            closeWaiters.push(entry)
          })
        },
        async close() {
          if (ws.readyState === WebSocket.CLOSED) return
          await new Promise((resolveDone) => {
            const timer = setTimeout(() => { try { ws.terminate() } catch { /* ignore */ } resolveDone() }, 1000)
            ws.once('close', () => { clearTimeout(timer); resolveDone() })
            try { ws.close() } catch { clearTimeout(timer); resolveDone() }
          })
        },
      }
      resolveConnect(client)
    })
    ws.once('error', (error) => { if (!upgraded) rejectConnect(error) })
  })
}

async function expectErrorResponse(client, request, code, { requestId = request.request_id, label = code } = {}) {
  const response = await client.sendRequest(request)
  assert.equal(response.type, 'response', label)
  assert.equal(response.ok, false, label)
  assert.equal(typeof response.error?.message, 'string', label)
  assert.ok(response.error.message.length > 0, label)
  assert.equal(response.error.code, code, `${label}: ${JSON.stringify(response)}`)
  if (requestId === undefined) assert.equal('request_id' in response, false, label)
  else assert.equal(response.request_id, requestId, label)
  return response
}

function approvalAuditCount(bus, approvalId, action) {
  const db = new DatabaseSync(bus.dbPath, { readOnly: true })
  try {
    return Number(db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE message_id = ? AND action = ?').get(approvalId, action).count)
  } finally {
    db.close()
  }
}

describe('WebSocket control requests (S4)', () => {
  test('send_message: a human command returns the REST envelope to the requester, wakes every connection (requester after its response), and only the requester sees a response', async () => {
    await withBus({}, async (bus) => {
      // Upgrade authentication is unchanged.
      const noAuth = await wsConnect(bus, {})
      assert.equal(noAuth.opened, false)
      assert.equal(noAuth.status, 401)

      const alice = await connectWs(bus, human.token)
      const bob = await connectWs(bus, human2.token)
      const orch = await connectWs(bus, agent.token)
      try {
        const conversation = 'ws-control-send'
        const marker = 'WS_BODY_MARKER_5c11'
        const request = {
          type: 'send_message',
          request_id: 'req-1',
          message: { id: 'ws-root-1', conversation, kind: 'command', payload: { text: `human via ws ${marker}` }, correlation_id: 'ws-corr-1' },
        }
        alice.send(request)
        const response = await alice.waitResponse('req-1')
        assert.deepEqual(Object.keys(response).sort(), ['ok', 'request_id', 'result', 'type'])
        assert.equal(response.type, 'response')
        assert.equal(response.ok, true)
        assert.equal(response.request_id, 'req-1')
        const envelope = response.result
        assert.deepEqual(Object.keys(envelope).sort(), ['schema_version', 'id', 'conversation', 'thread', 'seq', 'from', 'kind', 'payload', 'correlation_id', 'created_at'].sort())
        assert.equal(envelope.schema_version, 1)
        assert.equal(envelope.id, 'ws-root-1')
        assert.equal(envelope.conversation, conversation)
        assert.equal(envelope.thread, 'ws-root-1')
        assert.equal(envelope.seq, 1)
        assert.deepEqual(envelope.from, { type: 'human', id: 'alice' })
        assert.equal(envelope.kind, 'command')
        assert.deepEqual(envelope.payload, { text: `human via ws ${marker}` })
        assert.equal(envelope.correlation_id, 'ws-corr-1')
        assert.equal(new Date(envelope.created_at).toISOString(), envelope.created_at)

        // The requester sees response first, then its own wake; other connections see only the wake.
        const wake = { type: 'wake', conversation_id: conversation, seq: 1, message_id: 'ws-root-1' }
        assert.deepEqual(await alice.waitFor((frame) => frame.type === 'wake'), wake)
        assert.deepEqual(await bob.waitFor((frame) => frame.type === 'wake'), wake)
        assert.deepEqual(await orch.waitFor((frame) => frame.type === 'wake'), wake)
        const aliceTypes = alice.received.map((frame) => frame.type)
        assert.deepEqual(aliceTypes, ['response', 'wake'], 'requester response must be queued before the broadcast wake')
        assert.ok(bob.received.every((frame) => frame.type === 'wake'), 'an observer must never receive another connection\'s response')
        assert.ok(orch.received.every((frame) => frame.type === 'wake'))

        // The message is visible through REST with exactly the returned envelope.
        const history = await getMessages(bus, agent.token, conversation)
        assert.equal(history.status, 200)
        assert.deepEqual(history.json, { items: [envelope], next_seq: 1, head_seq: 1 })

        // Replaying the same request (even reusing request_id) is message-idempotent: same envelope, no new wake.
        const beforeReplay = [alice.received.length, bob.received.length, orch.received.length]
        const replay = await alice.sendRequest(request)
        assert.equal(replay.ok, true)
        assert.deepEqual(replay.result, envelope)
        assert.equal(replay.request_id, 'req-1')
        await sleep(140)
        assert.equal(alice.received.length, beforeReplay[0] + 1, 'replay yields only the response, no wake')
        assert.equal(bob.received.length, beforeReplay[1])
        assert.equal(orch.received.length, beforeReplay[2])

        // Different content under the same message id is a REST-style id_conflict error; the connection stays open.
        await expectErrorResponse(alice, {
          type: 'send_message',
          request_id: 'req-conflict',
          message: { ...request.message, payload: { text: 'different body' } },
        }, 'id_conflict')
        assert.equal(alice.ws.readyState, WebSocket.OPEN)
        await sleep(100)
        assert.equal(bob.received.length, beforeReplay[1], 'a conflict writes nothing and wakes nobody')

        // An agent may send a status message through the same path.
        orch.send({
          type: 'send_message',
          request_id: 'orch-1',
          message: { id: 'ws-status-1', conversation, thread: 'ws-root-1', kind: 'status', payload: { text: `agent via ws ${marker}` } },
        })
        const agentResponse = await orch.waitResponse('orch-1')
        assert.equal(agentResponse.ok, true)
        assert.equal(agentResponse.result.seq, 2)
        assert.equal(agentResponse.result.thread, 'ws-root-1')
        assert.deepEqual(agentResponse.result.from, { type: 'agent', id: 'orchestrator' })
        assert.equal(agentResponse.result.kind, 'status')
        const wake2 = { type: 'wake', conversation_id: conversation, seq: 2, message_id: 'ws-status-1' }
        assert.deepEqual(await orch.waitFor((frame) => frame.type === 'wake'), wake2)
        assert.deepEqual(await alice.waitFor((frame) => frame.type === 'wake'), wake2)
        assert.deepEqual(await bob.waitFor((frame) => frame.type === 'wake'), wake2)
        assert.equal(alice.received.some((frame) => frame.type === 'response' && frame.request_id === 'orch-1'), false)

        // Agent sending a command is forbidden_kind, exactly as over REST; nothing is stored and the socket remains usable.
        await expectErrorResponse(orch, {
          type: 'send_message',
          request_id: 'orch-forbidden',
          message: { id: 'ws-bad-agent-command', conversation, kind: 'command', payload: { text: 'agent command' } },
        }, 'forbidden_kind')
        const finalHistory = await getMessages(bus, agent.token, conversation)
        assert.deepEqual(finalHistory.json.items.map((item) => item.id), ['ws-root-1', 'ws-status-1'])
        assert.deepEqual(finalHistory.json.items.map((item) => item.seq), [1, 2])
        assert.equal(orch.ws.readyState, WebSocket.OPEN)
        assert.ok(bob.received.every((frame) => frame.type === 'wake'))

        // Metadata-only WS logs: request type/ok/code + actor, never bodies, request_id or tokens.
        const logs = bus.stderr()
        for (const secret of [marker, 'human via ws', 'agent via ws', human.token, human2.token, agent.token, 'req-1', 'req-conflict', 'orch-1']) {
          assert.ok(!logs.includes(secret), `WS logs leaked ${secret}`)
        }
        const wsLogs = logs.split(/\r?\n/).filter((line) => line.includes('"event":"ws_request"')).map((line) => JSON.parse(line))
        assert.ok(wsLogs.some((entry) => entry.type === 'send_message' && entry.ok === true && entry.code === 'ok' && entry.actor === 'human:alice'))
        assert.ok(wsLogs.some((entry) => entry.type === 'send_message' && entry.ok === false && entry.code === 'forbidden_kind' && entry.actor === 'agent:orchestrator'))
        assert.ok(wsLogs.every((entry) => !('request_id' in entry) && !('text' in entry) && !('message' in entry)))
      } finally {
        await alice.close()
        await bob.close()
        await orch.close()
      }
    })
  })

  test('send_message mirrors REST validation and dead-letter handling; malformed frames and structural WS errors return errors without closing the connection', async () => {
    await withBus({}, async (bus) => {
      const alice = await connectWs(bus, human.token)
      const orch = await connectWs(bus, agent.token)
      try {
        const conversation = 'ws-control-errors'
        const deadConversation = 'ws-control-dead'
        const marker = 'WS_ERROR_BODY_3a7c'
        const baseMessage = { id: 'err-root-1', conversation, kind: 'command', payload: { text: `valid command ${marker}` } }
        const without = (object, key) => { const copy = { ...object }; delete copy[key]; return copy }

        // Message-body validation uses the exact REST error codes.
        const invalidMessages = [
          [without(baseMessage, 'kind'), 'invalid_kind'],
          [without(baseMessage, 'payload'), 'invalid_payload'],
          [{ ...baseMessage, payload: { text: '' } }, 'invalid_payload'],
          [{ ...baseMessage, payload: { text: 'x'.repeat(16_385) } }, 'text_too_large'],
          [{ ...baseMessage, payload: { text: 'ok', extra: true } }, 'invalid_payload'],
          [{ ...baseMessage, from: { type: 'human', id: 'alice' } }, 'forbidden_field'],
          [{ ...baseMessage, unknown_field: true }, 'unknown_field'],
          [{ ...baseMessage, schema_version: 2 }, 'unsupported_schema_version'],
          [{ ...baseMessage, id: 'bad id' }, 'invalid_message_id'],
          [{ ...baseMessage, kind: 'status' }, 'forbidden_kind'],
          [{ ...baseMessage, id: 'err-canary', payload: { text: `leak ${CANARY}` } }, 'dlp_rejected'],
        ]
        let index = 0
        for (const [message, code] of invalidMessages) {
          const response = await expectErrorResponse(alice, { type: 'send_message', request_id: `err-${index}`, message }, code, { label: `${code} #${index}`, requestId: `err-${index}` })
          assert.ok(!response.error.message.includes('ghp_'))
          assert.equal(JSON.stringify(response).includes(CANARY), false)
          assert.equal(alice.ws.readyState, WebSocket.OPEN)
          index++
        }
        assert.equal(orch.received.length, 0, 'invalid frames never wake observers')
        assert.equal((await getMessages(bus, agent.token, conversation)).json.items.length, 0)

        // Valid human command after all errors.
        const valid = await alice.sendRequest({ type: 'send_message', request_id: 'valid-1', message: baseMessage })
        assert.equal(valid.ok, true)
        assert.equal(valid.result.id, 'err-root-1')
        assert.equal(valid.result.seq, 1)
        assert.equal(valid.result.thread, 'err-root-1')
        const wake1 = { type: 'wake', conversation_id: conversation, seq: 1, message_id: 'err-root-1' }
        assert.deepEqual(await alice.waitFor((frame) => frame.type === 'wake'), wake1)
        assert.deepEqual(await orch.waitFor((frame) => frame.type === 'wake'), wake1)

        // Valid agent status reply (thread must already exist).
        const status = await orch.sendRequest({ type: 'send_message', request_id: 'valid-agent-1', message: { id: 'err-status-1', conversation, thread: 'err-root-1', kind: 'status', payload: { text: 'agent status via WS' } } })
        assert.equal(status.ok, true)
        assert.equal(status.result.seq, 2)
        assert.equal(status.result.thread, 'err-root-1')
        const wake2 = { type: 'wake', conversation_id: conversation, seq: 2, message_id: 'err-status-1' }
        assert.deepEqual(await orch.waitFor((frame) => frame.type === 'wake'), wake2)
        assert.deepEqual(await alice.waitFor((frame) => frame.type === 'wake'), wake2)

        // Unknown kind from a human is captured as a dead letter (REST 202 body) and does not wake anyone.
        const deadResponse = await alice.sendRequest({
          type: 'send_message',
          request_id: 'dead-1',
          message: { id: 'ws-dead-1', conversation: deadConversation, kind: 'future-kind-ws', payload: { text: `dead body ${marker}` }, correlation_id: 'dead-corr' },
        })
        assert.equal(deadResponse.ok, true)
        assert.equal(deadResponse.request_id, 'dead-1')
        assert.deepEqual(Object.keys(deadResponse.result), ['dead_letter'])
        const letter = deadResponse.result.dead_letter
        assert.equal(letter.id, 'ws-dead-1')
        assert.equal(letter.conversation, deadConversation)
        assert.equal(letter.kind, 'future-kind-ws')
        assert.equal(letter.reason, 'unknown_kind')
        assert.equal(letter.payload.text, `dead body ${marker}`)
        assert.equal(letter.correlation_id, 'dead-corr')
        assert.equal(letter.replayed_at, null)
        assert.equal(letter.received_at, letter.created_at)
        const restDead = await getDeadLetters(bus, human.token)
        assert.ok(restDead.json.items.some((item) => item.id === 'ws-dead-1'))
        const beforeSilence = [alice.received.length, orch.received.length]
        await sleep(120)
        assert.equal(alice.received.length, beforeSilence[0], 'dead-letter capture must not broadcast a wake')
        assert.equal(orch.received.length, beforeSilence[1])

        // --- Frame-level / WS-structure errors ---
        alice.send('not json at all')
        const badJson = await alice.waitFor((frame) => frame.type === 'response' && frame.ok === false && frame.error?.code === 'invalid_json')
        assert.equal('request_id' in badJson, false)

        alice.send('[]')
        const notObject = await alice.waitFor((frame) => frame.type === 'response' && frame.ok === false && frame.error?.code === 'invalid_ws_request')
        assert.equal('request_id' in notObject, false)

        // Missing request_id: error has no request_id to echo.
        alice.send({ type: 'send_message', message: baseMessage })
        const missingId = await alice.waitFor((frame) => frame.type === 'response' && frame.ok === false && !('request_id' in frame))
        assert.equal(missingId.error.code, 'invalid_ws_request')

        // Invalid request_id values (empty, too long, control char, non-printable) are all invalid_ws_request without echo.
        for (const badId of ['', 'r'.repeat(65), 'bad\nid', 'non-ascii-é']) {
          alice.send({ type: 'send_message', request_id: badId, message: baseMessage })
          const response = await alice.waitFor((frame) => frame.type === 'response' && frame.ok === false && !('request_id' in frame) && frame.error?.code === 'invalid_ws_request')
          assert.equal(response.error.code, 'invalid_ws_request')
        }

        // Missing type echoes a valid request_id.
        alice.send({ request_id: 'no-type-1', message: baseMessage })
        const missingType = await alice.waitFor((frame) => frame.type === 'response' && frame.request_id === 'no-type-1')
        assert.equal(missingType.ok, false)
        assert.equal(missingType.error.code, 'invalid_ws_request')

        // Unknown type echoes request_id; the raw type string is not logged.
        const weirdType = 'bogus-type-xyz'
        alice.send({ type: weirdType, request_id: 'unknown-type-1' })
        const unknownType = await alice.waitFor((frame) => frame.type === 'response' && frame.request_id === 'unknown-type-1')
        assert.equal(unknownType.ok, false)
        assert.equal(unknownType.error.code, 'unknown_ws_type')

        // cancel_task is recognized but unsupported (regardless of extra task fields), echoed, connection stays open.
        const cancelTask = await expectErrorResponse(alice, { type: 'cancel_task', request_id: 'cancel-task-1', task_id: 'task-7' }, 'unsupported_operation')

        // Extra top-level field / non-object message are invalid_ws_request, not REST body errors.
        await expectErrorResponse(alice, { type: 'send_message', request_id: 'extra-field-1', message: baseMessage, extra: true }, 'invalid_ws_request')
        await expectErrorResponse(alice, { type: 'send_message', request_id: 'message-array-1', message: [] }, 'invalid_ws_request')
        await expectErrorResponse(alice, { type: 'send_message', request_id: 'message-null-1', message: null }, 'invalid_ws_request')

        // A 64-character printable request_id (with spaces/punctuation) is accepted and echoed verbatim by unknown-type errors.
        const maxRequestId = `${'req id '.repeat(9)}abcd`.slice(0, 64)
        assert.equal(maxRequestId.length, 64)
        alice.send({ type: 'no-such-type', request_id: maxRequestId })
        const echoed = await alice.waitFor((frame) => frame.type === 'response' && frame.request_id === maxRequestId)
        assert.equal(echoed.ok, false)
        assert.equal(echoed.error.code, 'unknown_ws_type')

        // Everything above left both connections open; a final valid request still succeeds.
        const afterAllErrors = await alice.sendRequest({ type: 'send_message', request_id: 'valid-2', message: { id: 'err-root-2', conversation, kind: 'command', payload: { text: `survived errors ${marker}` } } })
        assert.equal(afterAllErrors.ok, true)
        assert.equal(afterAllErrors.result.seq, 3)
        assert.equal(alice.ws.readyState, WebSocket.OPEN)
        assert.equal(orch.ws.readyState, WebSocket.OPEN)
        await alice.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'err-root-2')
        await orch.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'err-root-2')

        // Metadata-only logs: no bodies, canary, tokens, request ids, or raw unknown type strings.
        const logs = bus.stderr()
        for (const secret of [marker, CANARY, 'ghp_', human.token, agent.token, CANARY, 'valid-1', 'dead-1', 'err-0', 'cancel-task-1', maxRequestId, weirdType]) {
          assert.ok(!logs.includes(secret), `WS logs leaked ${secret}`)
        }
        const wsLogs = logs.split(/\r?\n/).filter((line) => line.includes('"event":"ws_request"')).map((line) => JSON.parse(line))
        for (const code of ['invalid_json', 'invalid_ws_request', 'unknown_ws_type', 'unsupported_operation', 'dlp_rejected', 'text_too_large']) {
          assert.ok(wsLogs.some((entry) => entry.ok === false && entry.code === code), `missing ws_request log for ${code}`)
        }
        assert.ok(wsLogs.every((entry) => ['send_message', 'approval_response', 'cancel_approval', 'cancel_task', 'other'].includes(entry.type)))
        assert.ok(wsLogs.every((entry) => !('request_id' in entry) && !('message' in entry) && !('text' in entry)))
      } finally {
        await alice.close()
        await orch.close()
      }
    })
  })

  test('approval_response: human-only decide with REST idempotency/conflicts/DLP/expiry; result is the approval object', async () => {
    await withBus({ extraArgs: ['--approval-default-ttl-ms', '200', '--approval-max-ttl-ms', '60000', '--approval-sweep-ms', '0'] }, async (bus) => {
      const conversation = 'ws-control-approvals'
      const marker = 'WS_APPROVAL_MARKER_a41f'
      assert.equal((await postMessage(bus, human.token, { id: 'ws-ap-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      for (const id of ['ws-ap-1', 'ws-ap-2', 'ws-ap-3']) {
        assert.equal((await postApproval(bus, agent.token, { id, conversation, thread: 'ws-ap-root', summary: `Summary ${marker} ${id}`, action: { id }, ttl_seconds: 60 })).status, 200)
      }
      // No ttl_seconds: uses the 200ms default, so this approval is due shortly.
      assert.equal((await postApproval(bus, agent.token, { id: 'ws-ap-exp', conversation, thread: 'ws-ap-root', summary: `Expire ${marker}`, action: { exp: true } })).status, 200)

      const alice = await connectWs(bus, human.token)
      const bob = await connectWs(bus, human2.token)
      const orch = await connectWs(bus, agent.token)
      try {
        // Agents may never decide, even with an otherwise valid request.
        await expectErrorResponse(orch, { type: 'approval_response', request_id: 'ap-agent-1', approval_id: 'ws-ap-1', decision: 'approved', note: 'agent tries' }, 'forbidden_role')
        assert.equal((await getApproval(bus, human.token, 'ws-ap-1')).json.status, 'pending')
        assert.equal((await getApproval(bus, human.token, 'ws-ap-1')).json.version, 0)

        await sleep(280) // ws-ap-exp is now past expires_at; sweep is disabled.

        // Bob approves ws-ap-1 via WS; the result is the full REST approval object.
        const approved = await bob.sendRequest({ type: 'approval_response', request_id: 'ap-bob-1', approval_id: 'ws-ap-1', decision: 'approved', note: `looks good ${marker}` })
        assert.equal(approved.ok, true)
        assert.equal(approved.request_id, 'ap-bob-1')
        assert.deepEqual(Object.keys(approved.result).sort(), APPROVAL_KEYS)
        const firstApproval = approved.result
        assert.equal(firstApproval.id, 'ws-ap-1')
        assert.equal(firstApproval.status, 'approved')
        assert.equal(firstApproval.version, 1)
        assert.equal(firstApproval.decided_by, 'bob')
        assert.equal(firstApproval.decision_note, `looks good ${marker}`)
        assert.equal(firstApproval.decided_at, firstApproval.updated_at)
        assert.equal(firstApproval.cancelled_at, null)
        assert.deepEqual((await getApproval(bus, human.token, 'ws-ap-1')).json, firstApproval, 'GET sees the same decided approval state')
        assert.equal(approvalAuditCount(bus, 'ws-ap-1', 'approval.decided'), 1)

        // Idempotent repeat: same human, same decision, same note returns the original object, no extra audit/version.
        const repeat = await bob.sendRequest({ type: 'approval_response', request_id: 'ap-bob-2', approval_id: 'ws-ap-1', decision: 'approved', note: `looks good ${marker}` })
        assert.equal(repeat.ok, true)
        assert.deepEqual(repeat.result, firstApproval)
        assert.equal(repeat.request_id, 'ap-bob-2')
        assert.equal(approvalAuditCount(bus, 'ws-ap-1', 'approval.decided'), 1)
        assert.equal((await getApproval(bus, human.token, 'ws-ap-1')).json.version, 1)

        // Different human / different note / different decision are all approval_not_pending; nothing changes.
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-conflict-1', approval_id: 'ws-ap-1', decision: 'approved', note: `looks good ${marker}` }, 'approval_not_pending')
        await expectErrorResponse(bob, { type: 'approval_response', request_id: 'ap-conflict-2', approval_id: 'ws-ap-1', decision: 'approved', note: 'a different note' }, 'approval_not_pending')
        await expectErrorResponse(bob, { type: 'approval_response', request_id: 'ap-conflict-3', approval_id: 'ws-ap-1', decision: 'rejected', note: `looks good ${marker}` }, 'approval_not_pending')
        assert.deepEqual((await getApproval(bus, human.token, 'ws-ap-1')).json, firstApproval)
        assert.equal(approvalAuditCount(bus, 'ws-ap-1', 'approval.decided'), 1)

        // ws-ap-2: REST-style field errors first, then a valid rejected decision, repeat, then conflicting decision.
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-1', approval_id: 'ws-ap-2', decision: 'maybe' }, 'invalid_decision')
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-2', approval_id: 'ws-ap-2' }, 'invalid_ws_request')
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-3', approval_id: 'ws-ap-2', decision: 'approved', note: 'n'.repeat(1001) }, 'invalid_note')
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-4', approval_id: 'ws-ap-2', decision: 'approved', note: 7 }, 'invalid_note')
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-5', approval_id: 'ws-ap-2', decision: 'approved', extra: true }, 'invalid_ws_request')
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-6', approval_id: 'bad id', decision: 'approved' }, 'invalid_approval_id')
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-7', decision: 'approved' }, 'invalid_ws_request')
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-bad-8', approval_id: 'ws-ap-missing', decision: 'approved' }, 'approval_not_found')
        const dlpRejected = await alice.sendRequest({ type: 'approval_response', request_id: 'ap-dlp-1', approval_id: 'ws-ap-2', decision: 'approved', note: `use ${CANARY}` })
        assert.equal(dlpRejected.ok, false)
        assert.equal(dlpRejected.error.code, 'dlp_rejected')
        assert.equal(JSON.stringify(dlpRejected).includes('ghp_'), false)
        assert.equal((await getApproval(bus, human.token, 'ws-ap-2')).json.status, 'pending')
        assert.equal((await getApproval(bus, human.token, 'ws-ap-2')).json.version, 0)
        assert.equal(approvalAuditCount(bus, 'ws-ap-2', 'approval.decided'), 0)

        const rejected = await alice.sendRequest({ type: 'approval_response', request_id: 'ap-alice-1', approval_id: 'ws-ap-2', decision: 'rejected', note: 'no' })
        assert.equal(rejected.ok, true)
        assert.equal(rejected.result.status, 'rejected')
        assert.equal(rejected.result.version, 1)
        assert.equal(rejected.result.decided_by, 'alice')
        assert.equal(rejected.result.decision_note, 'no')
        const rejectedRepeat = await alice.sendRequest({ type: 'approval_response', request_id: 'ap-alice-2', approval_id: 'ws-ap-2', decision: 'rejected', note: 'no' })
        assert.equal(rejectedRepeat.ok, true)
        assert.deepEqual(rejectedRepeat.result, rejected.result)
        await expectErrorResponse(alice, { type: 'approval_response', request_id: 'ap-alice-3', approval_id: 'ws-ap-2', decision: 'approved', note: 'no' }, 'approval_not_pending')
        await expectErrorResponse(bob, { type: 'approval_response', request_id: 'ap-bob-3', approval_id: 'ws-ap-2', decision: 'rejected', note: 'no' }, 'approval_not_pending')
        assert.equal(approvalAuditCount(bus, 'ws-ap-2', 'approval.decided'), 1)

        // ws-ap-3: optional note (omitted -> null) and a valid approval by a different human.
        const noNote = await alice.sendRequest({ type: 'approval_response', request_id: 'ap-alice-4', approval_id: 'ws-ap-3', decision: 'approved' })
        assert.equal(noNote.ok, true)
        assert.equal(noNote.result.status, 'approved')
        assert.equal(noNote.result.decision_note, null)
        assert.equal(noNote.result.decided_by, 'alice')
        assert.equal(noNote.result.version, 1)

        // Expiry follows REST rules: the decide transaction lazily expires the due approval, commits, then errors.
        const expired = await bob.sendRequest({ type: 'approval_response', request_id: 'ap-exp-1', approval_id: 'ws-ap-exp', decision: 'approved', note: 'too late' })
        assert.equal(expired.ok, false)
        assert.equal(expired.error.code, 'approval_expired')
        const expiredObject = (await getApproval(bus, human.token, 'ws-ap-exp')).json
        assert.equal(expiredObject.status, 'expired')
        assert.equal(expiredObject.version, 1)
        assert.equal(expiredObject.decided_by, null)
        assert.equal(approvalAuditCount(bus, 'ws-ap-exp', 'approval.expired'), 1)
        assert.equal(approvalAuditCount(bus, 'ws-ap-exp', 'approval.decided'), 0)
        const expiredAgain = await bob.sendRequest({ type: 'approval_response', request_id: 'ap-exp-2', approval_id: 'ws-ap-exp', decision: 'approved' })
        assert.equal(expiredAgain.ok, false)
        assert.equal(expiredAgain.error.code, 'approval_expired')
        assert.equal(approvalAuditCount(bus, 'ws-ap-exp', 'approval.expired'), 1)
        assert.equal((await getApproval(bus, human.token, 'ws-ap-exp')).json.version, 1)

        // S7: approval operations broadcast metadata-only approval frames, never wakes or responses to
        // other clients. Every connection sees the same transition order (expiry before the decision
        // that lazily triggered it); idempotent/conflict/error attempts add no extra approval frames.
        for (const client of [alice, bob, orch]) {
          assert.ok(client.received.every((frame) => frame.type === 'response' || frame.type === 'approval'))
          const approvalFrames = client.received.filter((frame) => frame.type === 'approval')
          assert.deepEqual(approvalFrames.map((frame) => [frame.event, frame.approval_id, frame.status, frame.version]), [
            ['expired', 'ws-ap-exp', 'expired', 1],
            ['approved', 'ws-ap-1', 'approved', 1],
            ['rejected', 'ws-ap-2', 'rejected', 1],
            ['approved', 'ws-ap-3', 'approved', 1],
          ])
          for (const frame of approvalFrames) {
            assert.deepEqual(Object.keys(frame).sort(), ['approval_id', 'approval_no', 'conversation', 'event', 'status', 'thread', 'type', 'updated_at', 'version'])
            assert.equal(frame.conversation, conversation)
            assert.equal(frame.thread, 'ws-ap-root')
            assert.equal(new Date(frame.updated_at).toISOString(), frame.updated_at)
            assert.ok(!JSON.stringify(frame).includes(marker))
          }
        }
        assert.equal(alice.ws.readyState, WebSocket.OPEN)
        assert.equal(bob.ws.readyState, WebSocket.OPEN)
        assert.equal(orch.ws.readyState, WebSocket.OPEN)
        const statuses = (await getApprovals(bus, human.token, '?limit=200')).json.items.map((item) => [item.id, item.status])
        assert.deepEqual(statuses, [['ws-ap-1', 'approved'], ['ws-ap-2', 'rejected'], ['ws-ap-3', 'approved'], ['ws-ap-exp', 'expired']])

        // Metadata-only logs: summary/note bodies, canary, tokens and request ids never appear.
        const logs = bus.stderr()
        for (const secret of [marker, CANARY, 'looks good', 'too late', 'agent tries', human.token, human2.token, agent.token, 'ap-bob-1', 'ap-agent-1', 'ap-exp-1']) {
          assert.ok(!logs.includes(secret), `WS approval logs leaked ${secret}`)
        }
        const wsLogs = logs.split(/\r?\n/).filter((line) => line.includes('"event":"ws_request"')).map((line) => JSON.parse(line))
        assert.ok(wsLogs.some((entry) => entry.type === 'approval_response' && entry.ok === false && entry.code === 'forbidden_role'))
        assert.ok(wsLogs.some((entry) => entry.type === 'approval_response' && entry.ok === true && entry.code === 'ok'))
        assert.ok(wsLogs.some((entry) => entry.type === 'approval_response' && entry.ok === false && entry.code === 'approval_expired'))
      } finally {
        await alice.close()
        await bob.close()
        await orch.close()
      }
    })
  })

  test('cancel_approval: human or requester agent only, REST-identical idempotency/conflicts/validation/DLP; result is the approval object', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'ws-control-cancel'
      const marker = 'WS_CANCEL_MARKER_c92e'
      assert.equal((await postMessage(bus, human.token, { id: 'ws-can-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      for (const id of ['ws-can-1', 'ws-can-2', 'ws-can-3', 'ws-can-4', 'ws-can-5', 'ws-can-6']) {
        assert.equal((await postApproval(bus, agent.token, { id, conversation, thread: 'ws-can-root', summary: `Cancel ${marker} ${id}`, action: { id }, ttl_seconds: 3600 })).status, 200)
      }

      const alice = await connectWs(bus, human.token)
      const bob = await connectWs(bus, human2.token)
      const orch = await connectWs(bus, agent.token)
      const otherAgent = await connectWs(bus, agent2.token)
      try {
        // Another agent (not the requester) may not cancel.
        await expectErrorResponse(otherAgent, { type: 'cancel_approval', request_id: 'can-other-1', approval_id: 'ws-can-1', reason: 'not mine' }, 'forbidden_role')
        assert.equal((await getApproval(bus, human.token, 'ws-can-1')).json.status, 'pending')
        assert.equal((await getApproval(bus, human.token, 'ws-can-1')).json.version, 0)

        // The requesting agent may cancel with a reason.
        const cancelledByAgent = await orch.sendRequest({ type: 'cancel_approval', request_id: 'can-orch-1', approval_id: 'ws-can-1', reason: `no longer needed ${marker}` })
        assert.equal(cancelledByAgent.ok, true)
        assert.deepEqual(Object.keys(cancelledByAgent.result).sort(), APPROVAL_KEYS)
        const c1 = cancelledByAgent.result
        assert.equal(c1.id, 'ws-can-1')
        assert.equal(c1.status, 'cancelled')
        assert.equal(c1.version, 1)
        assert.equal(c1.cancelled_by, 'orchestrator')
        assert.equal(c1.cancel_reason, `no longer needed ${marker}`)
        assert.equal(c1.cancelled_at, c1.updated_at)
        assert.equal(c1.decided_at, null)
        assert.equal(c1.decided_by, null)
        assert.deepEqual((await getApproval(bus, human.token, 'ws-can-1')).json, c1)
        assert.equal(approvalAuditCount(bus, 'ws-can-1', 'approval.cancelled'), 1)

        // Same-actor repeat is idempotent: original reason/version/timestamp, new reason ignored, no extra audit.
        const repeatAgent = await orch.sendRequest({ type: 'cancel_approval', request_id: 'can-orch-2', approval_id: 'ws-can-1', reason: 'a different reason is ignored' })
        assert.equal(repeatAgent.ok, true)
        assert.deepEqual(repeatAgent.result, c1)
        const repeatAgentNoReason = await orch.sendRequest({ type: 'cancel_approval', request_id: 'can-orch-3', approval_id: 'ws-can-1' })
        assert.equal(repeatAgentNoReason.ok, true)
        assert.deepEqual(repeatAgentNoReason.result, c1)
        assert.equal(approvalAuditCount(bus, 'ws-can-1', 'approval.cancelled'), 1)

        // Other humans/agents cannot recancel someone else's cancellation.
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-other-2', approval_id: 'ws-can-1' }, 'approval_not_pending')
        await expectErrorResponse(bob, { type: 'cancel_approval', request_id: 'can-other-3', approval_id: 'ws-can-1' }, 'approval_not_pending')
        await expectErrorResponse(otherAgent, { type: 'cancel_approval', request_id: 'can-other-4', approval_id: 'ws-can-1' }, 'forbidden_role')

        // Any human may cancel; omitted reason -> null; same human repeating with a reason is idempotent.
        const cancelledByBob = await bob.sendRequest({ type: 'cancel_approval', request_id: 'can-bob-1', approval_id: 'ws-can-2' })
        assert.equal(cancelledByBob.ok, true)
        const c2 = cancelledByBob.result
        assert.equal(c2.status, 'cancelled')
        assert.equal(c2.version, 1)
        assert.equal(c2.cancelled_by, 'bob')
        assert.equal(c2.cancel_reason, null)
        assert.equal(c2.cancelled_at, c2.updated_at)
        assert.equal(approvalAuditCount(bus, 'ws-can-2', 'approval.cancelled'), 1)
        const repeatBob = await bob.sendRequest({ type: 'cancel_approval', request_id: 'can-bob-2', approval_id: 'ws-can-2', reason: 'ignored on repeat' })
        assert.equal(repeatBob.ok, true)
        assert.deepEqual(repeatBob.result, c2)
        assert.equal(approvalAuditCount(bus, 'ws-can-2', 'approval.cancelled'), 1)
        await expectErrorResponse(orch, { type: 'cancel_approval', request_id: 'can-orch-4', approval_id: 'ws-can-2' }, 'approval_not_pending')
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-alice-1', approval_id: 'ws-can-2' }, 'approval_not_pending')

        // 1000-character reason boundary.
        const longReason = 'r'.repeat(1000)
        const longCancel = await alice.sendRequest({ type: 'cancel_approval', request_id: 'can-alice-2', approval_id: 'ws-can-3', reason: longReason })
        assert.equal(longCancel.ok, true)
        assert.equal(longCancel.result.cancel_reason.length, 1000)
        assert.equal(longCancel.result.cancelled_by, 'alice')

        // Validation errors never transition ws-can-4.
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-bad-1', approval_id: 'ws-can-4', reason: 'r'.repeat(1001) }, 'invalid_reason')
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-bad-2', approval_id: 'ws-can-4', reason: 7 }, 'invalid_reason')
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-bad-3', approval_id: 'ws-can-4', reason: 'ok', extra: true }, 'invalid_ws_request')
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-bad-4', reason: 'ok' }, 'invalid_ws_request')
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-bad-5', approval_id: 'bad id', reason: 'ok' }, 'invalid_approval_id')
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-bad-6', approval_id: 'ws-can-missing' }, 'approval_not_found')
        const dlpCancel = await alice.sendRequest({ type: 'cancel_approval', request_id: 'can-dlp-1', approval_id: 'ws-can-4', reason: `secret ${CANARY}` })
        assert.equal(dlpCancel.ok, false)
        assert.equal(dlpCancel.error.code, 'dlp_rejected')
        assert.equal(JSON.stringify(dlpCancel).includes('ghp_'), false)
        assert.equal((await getApproval(bus, human.token, 'ws-can-4')).json.status, 'pending')
        assert.equal((await getApproval(bus, human.token, 'ws-can-4')).json.version, 0)
        assert.equal(approvalAuditCount(bus, 'ws-can-4', 'approval.cancelled'), 0)
        // `reason: null` is accepted and stored as null.
        const nullReason = await bob.sendRequest({ type: 'cancel_approval', request_id: 'can-bob-3', approval_id: 'ws-can-4', reason: null })
        assert.equal(nullReason.ok, true)
        assert.equal(nullReason.result.status, 'cancelled')
        assert.equal(nullReason.result.cancel_reason, null)
        assert.equal(nullReason.result.cancelled_by, 'bob')

        // Decided approvals cannot be cancelled; cancelled approvals cannot be decided (both via the same WS cores).
        const decided5 = await bob.sendRequest({ type: 'approval_response', request_id: 'can-decide-5', approval_id: 'ws-can-5', decision: 'approved', note: 'ok' })
        assert.equal(decided5.ok, true)
        assert.equal(decided5.result.status, 'approved')
        await expectErrorResponse(orch, { type: 'cancel_approval', request_id: 'can-orch-5', approval_id: 'ws-can-5' }, 'approval_not_pending')
        await expectErrorResponse(alice, { type: 'cancel_approval', request_id: 'can-alice-5', approval_id: 'ws-can-5' }, 'approval_not_pending')
        assert.equal((await getApproval(bus, human.token, 'ws-can-5')).json.status, 'approved')

        const cancelled6 = await alice.sendRequest({ type: 'cancel_approval', request_id: 'can-alice-6', approval_id: 'ws-can-6', reason: 'done' })
        assert.equal(cancelled6.ok, true)
        await expectErrorResponse(bob, { type: 'approval_response', request_id: 'can-decide-6', approval_id: 'ws-can-6', decision: 'approved' }, 'approval_not_pending')
        assert.equal((await getApproval(bus, human.token, 'ws-can-6')).json.status, 'cancelled')
        assert.equal(approvalAuditCount(bus, 'ws-can-6', 'approval.cancelled'), 1)
        assert.equal(approvalAuditCount(bus, 'ws-can-5', 'approval.cancelled'), 0)

        // S7: every socket sees the same six committed cancel/approve transition frames; no wakes or
        // responses leak to other clients, and idempotent/conflict/error attempts add no approval frame.
        for (const client of [alice, bob, orch, otherAgent]) {
          assert.ok(client.received.every((frame) => frame.type === 'response' || frame.type === 'approval'))
          const approvalFrames = client.received.filter((frame) => frame.type === 'approval')
          assert.deepEqual(approvalFrames.map((frame) => [frame.event, frame.approval_id, frame.status, frame.version]), [
            ['cancelled', 'ws-can-1', 'cancelled', 1],
            ['cancelled', 'ws-can-2', 'cancelled', 1],
            ['cancelled', 'ws-can-3', 'cancelled', 1],
            ['cancelled', 'ws-can-4', 'cancelled', 1],
            ['approved', 'ws-can-5', 'approved', 1],
            ['cancelled', 'ws-can-6', 'cancelled', 1],
          ])
          for (const frame of approvalFrames) {
            assert.deepEqual(Object.keys(frame).sort(), ['approval_id', 'approval_no', 'conversation', 'event', 'status', 'thread', 'type', 'updated_at', 'version'])
            assert.equal(frame.conversation, conversation)
            assert.equal(frame.thread, 'ws-can-root')
            assert.equal(new Date(frame.updated_at).toISOString(), frame.updated_at)
            assert.ok(!JSON.stringify(frame).includes(marker))
          }
        }
        for (const client of [alice, bob, orch, otherAgent]) assert.equal(client.ws.readyState, WebSocket.OPEN)

        const logs = bus.stderr()
        for (const secret of [marker, CANARY, 'no longer needed', 'ignored on repeat', 'secret ', human.token, human2.token, agent.token, agent2.token, 'can-orch-1', 'can-bob-1']) {
          assert.ok(!logs.includes(secret), `WS cancel logs leaked ${secret}`)
        }
        const wsLogs = logs.split(/\r?\n/).filter((line) => line.includes('"event":"ws_request"')).map((line) => JSON.parse(line))
        assert.ok(wsLogs.some((entry) => entry.type === 'cancel_approval' && entry.ok === true && entry.code === 'ok'))
        assert.ok(wsLogs.some((entry) => entry.type === 'cancel_approval' && entry.ok === false && entry.code === 'forbidden_role'))
        assert.ok(wsLogs.some((entry) => entry.type === 'cancel_approval' && entry.ok === false && entry.code === 'dlp_rejected'))
      } finally {
        await alice.close()
        await bob.close()
        await orch.close()
        await otherAgent.close()
      }
    })
  })

  test('connection limits: in-flight cap yields too_many_requests without closing, oversized frames error then close 1009, binary/malformed frames are safe and other connections keep working', async () => {
    await withBus({}, async (bus) => {
      const alice = await connectWs(bus, human.token)
      const bob = await connectWs(bus, human2.token)
      try {
        const conversation = 'ws-control-limits'
        const marker = 'WS_LIMIT_BODY_77d2'
        const total = 24
        // Burst more requests than the per-connection in-flight cap (8) without waiting for responses.
        for (let index = 0; index < total; index++) {
          alice.send({
            type: 'send_message',
            request_id: `burst-${index}`,
            message: { id: `burst-msg-${index}`, conversation, kind: 'command', payload: { text: `burst ${index} ${marker}` } },
          })
        }
        const responses = []
        for (let index = 0; index < total; index++) {
          responses.push(await alice.waitFor((frame) => frame.type === 'response' && typeof frame.request_id === 'string' && frame.request_id.startsWith('burst-'), 10_000))
        }
        assert.deepEqual(responses.map((response) => response.request_id).sort(), Array.from({ length: total }, (_, index) => `burst-${index}`).sort(), 'each request gets exactly one response')
        const accepted = responses.filter((response) => response.ok === true)
        const limited = responses.filter((response) => response.ok === false && response.error.code === 'too_many_requests')
        assert.equal(accepted.length + limited.length, total)
        assert.ok(accepted.length >= 1 && accepted.length <= 8, `in-flight cap: accepted=${accepted.length}, expected 1..8`)
        assert.ok(limited.length >= 1, 'a burst larger than the in-flight cap must yield too_many_requests')
        // Accepted requests are the FIFO prefix; their envelopes/sequences are in order.
        const acceptedIds = accepted.map((response) => Number(response.request_id.split('-')[1])).sort((a, b) => a - b)
        for (let index = 0; index < accepted.length; index++) {
          assert.equal(acceptedIds[index], index)
          const response = accepted.find((item) => item.request_id === `burst-${index}`)
          assert.equal(response.result.seq, index + 1)
          assert.equal(response.result.id, `burst-msg-${index}`)
        }
        const limitedIds = limited.map((response) => Number(response.request_id.split('-')[1])).sort((a, b) => a - b)
        for (let index = 0; index < limitedIds.length; index++) assert.equal(limitedIds[index], accepted.length + index)
        for (const response of limited) {
          assert.equal(typeof response.error.message, 'string')
          assert.ok(response.error.message.length > 0)
        }
        assert.equal(new Set(responses.map((response) => response.request_id)).size, total)
        assert.equal(alice.ws.readyState, WebSocket.OPEN, 'too_many_requests must not close the connection')

        // Requester receives one wake per created message (after its response); observer gets the same wakes, never a response.
        for (let index = 0; index < accepted.length; index++) {
          const wake = { type: 'wake', conversation_id: conversation, seq: index + 1, message_id: `burst-msg-${index}` }
          assert.deepEqual(await alice.waitFor((frame) => frame.type === 'wake' && frame.message_id === `burst-msg-${index}`), wake)
          assert.deepEqual(await bob.waitFor((frame) => frame.type === 'wake' && frame.message_id === `burst-msg-${index}`), wake)
        }
        await sleep(180)
        assert.equal(alice.received.filter((frame) => frame.type === 'wake').length, accepted.length)
        assert.equal(bob.received.filter((frame) => frame.type === 'wake').length, accepted.length)
        assert.ok(bob.received.every((frame) => frame.type === 'wake'))
        const history = await getMessages(bus, agent.token, conversation, '?limit=100')
        assert.deepEqual(history.json.items.map((item) => item.id), Array.from({ length: accepted.length }, (_, index) => `burst-msg-${index}`))
        assert.equal(history.json.head_seq, accepted.length)

        // The in-flight counter is released after responses: a new request succeeds.
        const afterBurst = await alice.sendRequest({ type: 'send_message', request_id: 'after-burst', message: { id: 'after-burst-msg', conversation, kind: 'command', payload: { text: `after burst ${marker}` } } })
        assert.equal(afterBurst.ok, true)
        assert.equal(afterBurst.result.seq, accepted.length + 1)
        assert.deepEqual(await alice.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'after-burst-msg'), { type: 'wake', conversation_id: conversation, seq: accepted.length + 1, message_id: 'after-burst-msg' })
        await bob.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'after-burst-msg')

        // Binary frame: safe error without request_id, connection stays open and usable.
        alice.send(Buffer.from([0, 1, 2, 3, 250]))
        const binaryError = await alice.waitFor((frame) => frame.type === 'response' && frame.ok === false && frame.error?.code === 'invalid_ws_request')
        assert.equal('request_id' in binaryError, false)
        assert.equal(alice.ws.readyState, WebSocket.OPEN)
        const afterBinary = await alice.sendRequest({ type: 'send_message', request_id: 'after-binary', message: { id: 'after-binary-msg', conversation, kind: 'command', payload: { text: `after binary ${marker}` } } })
        assert.equal(afterBinary.ok, true)
        assert.equal(afterBinary.result.seq, accepted.length + 2)
        await alice.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'after-binary-msg')
        await bob.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'after-binary-msg')

        // Oversized (>64 KiB but below the ws hard cap): a final JSON error, then close code 1009. No DB write.
        alice.send(JSON.stringify({ type: 'send_message', request_id: 'huge', message: { id: 'huge-msg', conversation, kind: 'command', payload: { text: 'x'.repeat(70 * 1024) } } }))
        const tooLarge = await alice.waitFor((frame) => frame.type === 'response' && frame.ok === false && !('request_id' in frame) && frame.error?.code === 'message_too_large')
        assert.equal(tooLarge.error.code, 'message_too_large')
        const aliceClose = await alice.waitClose(6000)
        assert.equal(aliceClose.code, 1009)
        assert.equal(alice.ws.readyState, WebSocket.CLOSED)

        // Bob's connection is unaffected and still fully usable.
        assert.equal(bob.ws.readyState, WebSocket.OPEN)
        const bobResponse = await bob.sendRequest({ type: 'send_message', request_id: 'bob-after-close', message: { id: 'bob-after-close-msg', conversation, kind: 'command', payload: { text: `bob still works ${marker}` } } })
        assert.equal(bobResponse.ok, true)
        assert.equal(bobResponse.result.seq, accepted.length + 3)
        await bob.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'bob-after-close-msg')

        // A frame far beyond the ws hard cap is closed by ws itself with 1009; the server survives.
        const carol = await connectWs(bus, human.token)
        try {
          carol.send('z'.repeat(300 * 1024))
          const carolClose = await carol.waitClose(6000)
          assert.equal(carolClose.code, 1009)
        } finally {
          await carol.close()
        }
        assert.equal(bob.ws.readyState, WebSocket.OPEN)

        // Fresh connection after the oversized frames still works; no oversized message was stored.
        const dave = await connectWs(bus, agent.token)
        try {
          const fresh = await dave.sendRequest({ type: 'send_message', request_id: 'fresh-after', message: { id: 'fresh-after-msg', conversation, thread: 'after-burst-msg', kind: 'status', payload: { text: 'fresh still works' } } })
          assert.equal(fresh.ok, true)
          assert.equal(fresh.result.kind, 'status')
          await dave.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'fresh-after-msg')
          await bob.waitFor((frame) => frame.type === 'wake' && frame.message_id === 'fresh-after-msg')
        } finally {
          await dave.close()
        }
        const finalHistory = await getMessages(bus, agent.token, conversation, '?limit=100')
        assert.ok(!finalHistory.json.items.some((item) => item.id === 'huge-msg'), 'an oversized frame must not write a message')
        assert.ok(finalHistory.json.items.some((item) => item.id === 'fresh-after-msg'))
        assert.equal(finalHistory.json.items.length, accepted.length + 4)
        assert.equal(alice.received.filter((frame) => frame.type === 'response' && frame.ok === false && frame.error?.code === 'too_many_requests').length, limited.length)

        // Logs stay metadata-only and expose the finite error codes for the limit cases.
        const logs = bus.stderr()
        for (const secret of [marker, 'x'.repeat(100), 'z'.repeat(100), human.token, human2.token, agent.token, 'burst-0', 'after-burst', 'huge-msg']) {
          assert.ok(!logs.includes(secret), `WS limit logs leaked ${secret}`)
        }
        const wsLogs = logs.split(/\r?\n/).filter((line) => line.includes('"event":"ws_request"')).map((line) => JSON.parse(line))
        assert.ok(wsLogs.some((entry) => entry.ok === false && entry.code === 'too_many_requests' && entry.type === 'send_message'))
        assert.ok(wsLogs.some((entry) => entry.ok === false && entry.code === 'message_too_large'))
        assert.ok(wsLogs.some((entry) => entry.ok === false && entry.code === 'invalid_ws_request'))
        assert.ok(wsLogs.every((entry) => ['send_message', 'approval_response', 'cancel_approval', 'cancel_task', 'other'].includes(entry.type)))
        assert.ok(wsLogs.every((entry) => !('request_id' in entry) && !('message' in entry) && !('text' in entry)))
        assert.ok(!logs.includes('"event":"internal_error"'))
      } finally {
        await alice.close()
        await bob.close()
      }
    })
  })
})
