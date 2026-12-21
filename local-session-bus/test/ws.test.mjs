import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import {
  agent,
  getMessages,
  human,
  postMessage,
  postWorkerEvent,
  readAll,
  sleep,
  startBus,
  wsConnect,
} from './helpers.mjs'

const WELCOME = { type: 'wake', conversation_id: 'conv-ws', seq: 1, message_id: 'w1' }

async function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

describe('WebSocket /v1/ws against a real bus process', () => {
  let bus

  before(async () => {
    bus = await startBus({ extraArgs: ['--ws-ping-interval-ms', '200'] })
  })

  after(async () => {
    if (bus) {
      await bus.stop()
      bus.cleanup()
    }
  })

  test('WS upgrade requires a valid Bearer header and a valid Host/Origin; query tokens are not accepted', async () => {
    const port = bus.port

    const noAuth = await wsConnect(bus, {})
    assert.equal(noAuth.opened, false)
    assert.equal(noAuth.status, 401)
    assert.match(noAuth.headers['www-authenticate'], /^Bearer/)
    const noAuthBody = JSON.parse(noAuth.body)
    assert.equal(noAuthBody.error.code, 'unauthorized')
    assert.ok(!noAuth.body.includes(human.token))

    const wrongToken = await wsConnect(bus, { token: 'wrong-ws-token' })
    assert.equal(wrongToken.opened, false)
    assert.equal(wrongToken.status, 401)

    const queryOnly = await wsConnect(bus, { path: `/v1/ws?token=${encodeURIComponent(human.token)}` })
    assert.equal(queryOnly.opened, false)
    assert.equal(queryOnly.status, 401)

    const badOrigin = await wsConnect(bus, { token: human.token, origin: 'http://evil.example' })
    assert.equal(badOrigin.opened, false)
    assert.equal(badOrigin.status, 403)
    assert.equal(JSON.parse(badOrigin.body).error.code, 'forbidden_origin')

    const nullOrigin = await wsConnect(bus, { token: human.token, origin: 'null' })
    assert.equal(nullOrigin.opened, false)
    assert.equal(nullOrigin.status, 403)

    // Origin must match Host: localhost origin on a 127.0.0.1 Host is cross-origin.
    const localhostOrigin = await wsConnect(bus, { token: human.token, origin: `http://localhost:${port}` })
    assert.equal(localhostOrigin.opened, false)
    assert.equal(localhostOrigin.status, 403)

    const badHost = await wsConnect(bus, { token: human.token, host: `evil.example:${port}` })
    assert.equal(badHost.opened, false)
    assert.equal(badHost.status, 403)
    assert.equal(JSON.parse(badHost.body).error.code, 'forbidden_host')

    const wrongPath = await wsConnect(bus, { token: human.token, path: '/v1/not-ws' })
    assert.equal(wrongPath.opened, false)
    assert.equal(wrongPath.status, 404)

    // Positive controls: same-origin 127.0.0.1 and same-origin localhost both upgrade.
    const direct = await wsConnect(bus, { token: human.token })
    assert.equal(direct.opened, true)
    await direct.close()

    const sameOrigin = await wsConnect(bus, { token: human.token, origin: `http://127.0.0.1:${port}` })
    assert.equal(sameOrigin.opened, true)
    await sameOrigin.close()

    const localhost = await wsConnect(bus, {
      token: agent.token, host: `localhost:${port}`, origin: `http://localhost:${port}`,
    })
    assert.equal(localhost.opened, true)
    await localhost.close()

    // The plain HTTP endpoint must not accept an upgrade-style request as a normal GET.
    const plain = await wsConnect(bus, { token: human.token, path: '/v1/messages' })
    assert.equal(plain.opened, false)
    assert.equal(plain.status, 404)

    const logs = bus.stdout() + bus.stderr()
    assert.ok(!logs.includes(human.token))
    assert.ok(!logs.includes('wrong-ws-token'))
  })

  test('messages broadcast ID-only wake frames to every connected client after commit', async () => {
    const alice = await wsConnect(bus, { token: human.token })
    const orchestrator = await wsConnect(bus, { token: agent.token })
    assert.equal(alice.opened, true)
    assert.equal(orchestrator.opened, true)
    try {
      const secretText = 'body-only-text-that-must-not-be-pushed-91c7'
      const created = await postMessage(bus, human.token, {
        id: 'w1', conversation: 'conv-ws', kind: 'command', payload: { text: secretText }, correlation_id: 'corr-ws-1',
      })
      assert.equal(created.status, 200)
      assert.equal(created.json.seq, 1)

      const firstA = await alice.nextMessage()
      const firstB = await orchestrator.nextMessage()
      assert.deepEqual(firstA, WELCOME)
      assert.deepEqual(firstB, WELCOME)
      assert.deepEqual(Object.keys(firstA).sort(), ['conversation_id', 'message_id', 'seq', 'type'])
      for (const wake of [firstA, firstB]) {
        const serialized = JSON.stringify(wake)
        assert.ok(!serialized.includes(secretText))
        assert.ok(!serialized.includes('command'))
        assert.ok(!serialized.includes('alice'))
        assert.ok(!serialized.includes('corr-ws-1'))
        assert.ok(!serialized.includes('payload'))
      }

      // Agent replies wake all clients too.
      const reply = await postMessage(bus, agent.token, {
        id: 'w2', conversation: 'conv-ws', thread: 'w1', kind: 'status', payload: { text: 'agent status text' },
      })
      assert.equal(reply.status, 200)
      assert.equal(reply.json.seq, 2)
      for (const client of [alice, orchestrator]) {
        const wake = await client.nextMessage()
        assert.deepEqual(wake, { type: 'wake', conversation_id: 'conv-ws', seq: 2, message_id: 'w2' })
        assert.deepEqual(Object.keys(wake).sort(), ['conversation_id', 'message_id', 'seq', 'type'])
      }

      const result = await postMessage(bus, agent.token, {
        id: 'w3', conversation: 'conv-ws', thread: 'w1', kind: 'result', payload: { text: 'agent result text' },
      })
      assert.equal(result.status, 200)
      for (const client of [alice, orchestrator]) {
        assert.deepEqual(await client.nextMessage(), { type: 'wake', conversation_id: 'conv-ws', seq: 3, message_id: 'w3' })
      }

      // Idempotent replay: no new wake, no new seq.
      const replay = await postMessage(bus, human.token, {
        id: 'w1', conversation: 'conv-ws', kind: 'command', payload: { text: secretText }, correlation_id: 'corr-ws-1',
      })
      assert.equal(replay.status, 200)
      assert.equal(replay.json.seq, 1)
      await alice.expectNoMessage(350)
      await orchestrator.expectNoMessage(100)

      // Rejected writes and dead-letter captures never wake: conflict, role violation, unknown kind (202 dead letter),
      // malformed kind, missing thread, DLP.
      const rejects = [
        await postMessage(bus, human.token, { id: 'w1', conversation: 'conv-ws', kind: 'command', payload: { text: 'different' } }),
        await postMessage(bus, agent.token, { id: 'w-bad-1', conversation: 'conv-ws', thread: 'w1', kind: 'command', payload: { text: 'agent command' } }),
        await postMessage(bus, human.token, { id: 'w-bad-2', conversation: 'conv-ws', kind: 'bogus', payload: { text: 'unknown' } }),
        await postMessage(bus, human.token, { id: 'w-bad-2b', conversation: 'conv-ws', kind: 'bad kind', payload: { text: 'unknown' } }),
        await postMessage(bus, agent.token, { id: 'w-bad-3', conversation: 'conv-ws', thread: 'missing-thread', kind: 'status', payload: { text: 'missing' } }),
        await postMessage(bus, human.token, { id: 'w-bad-4', conversation: 'conv-ws', kind: 'command', payload: { text: 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00' } }),
      ]
      assert.deepEqual(rejects.map((response) => response.status), [409, 403, 202, 400, 404, 422])
      assert.equal(rejects[2].json.dead_letter.reason, 'unknown_kind')
      await alice.expectNoMessage(350)
      await orchestrator.expectNoMessage(100)

      // S4: malformed/legacy inbound frames get an error response (never a silent echo or a
      // closed connection); the socket remains usable for subsequent control requests/wakes.
      alice.ws.send('hello from client')
      alice.ws.send(JSON.stringify({ type: 'send_message', text: 'not supported' }))
      orchestrator.ws.send(JSON.stringify({ type: 'subscribe', conversation_id: 'conv-ws' }))
      assert.deepEqual(await alice.nextMessage(), {
        type: 'response',
        ok: false,
        error: { code: 'invalid_json', message: 'WS message is not valid JSON.' },
      })
      const missingRequestId = await alice.nextMessage()
      assert.equal(missingRequestId.type, 'response')
      assert.equal(missingRequestId.ok, false)
      assert.equal(missingRequestId.error.code, 'invalid_ws_request')
      assert.equal('request_id' in missingRequestId, false)
      const unknownLegacyType = await orchestrator.nextMessage()
      assert.equal(unknownLegacyType.type, 'response')
      assert.equal(unknownLegacyType.ok, false)
      assert.equal(unknownLegacyType.error.code, 'invalid_ws_request')
      await alice.expectNoMessage(100)
      await orchestrator.expectNoMessage(100)

      const afterGarbage = await postMessage(bus, human.token, { id: 'w4', conversation: 'conv-ws', thread: 'w1', kind: 'command', payload: { text: 'still works' } })
      assert.equal(afterGarbage.status, 200)
      assert.equal(afterGarbage.json.seq, 4)
      assert.deepEqual(await alice.nextMessage(), { type: 'wake', conversation_id: 'conv-ws', seq: 4, message_id: 'w4' })
      // Orchestrator's inbox may still be empty because both messages above were already consumed as wakes.
      const orchWake = await orchestrator.nextMessage()
      assert.equal(orchWake.seq, 4)

      const all = await readAll(bus, human.token, 'conv-ws')
      assert.deepEqual(all.items.map((item) => item.seq), [1, 2, 3, 4])
      const logs = bus.stdout() + bus.stderr()
      assert.ok(!logs.includes(secretText))
      assert.ok(!logs.includes('agent status text'))
      assert.ok(!logs.includes('agent result text'))
    } finally {
      await alice.close()
      await orchestrator.close()
    }
  })

  test('disconnects lose nothing: wakes are hints only and REST after_seq catches up after reconnect', async () => {
    const conversation = 'conv-reconnect'
    const first = await wsConnect(bus, { token: agent.token })
    assert.equal(first.opened, true)
    const root = await postMessage(bus, human.token, { id: 'r1', conversation, kind: 'command', payload: { text: 'one' } })
    assert.equal(root.json.seq, 1)
    assert.deepEqual(await first.nextMessage(), { type: 'wake', conversation_id: conversation, seq: 1, message_id: 'r1' })
    let cursor = 1

    // Disconnect, then write while nobody is listening.
    await first.close()
    const missed = []
    for (const index of [2, 3, 4]) {
      const posted = await postMessage(bus, human.token, { id: `r${index}`, conversation, thread: 'r1', kind: 'command', payload: { text: `missed ${index}` } })
      assert.equal(posted.status, 200)
      assert.equal(posted.json.seq, index)
      missed.push(posted.json)
    }

    // Reconnect and catch up via REST using the persisted cursor.
    const second = await wsConnect(bus, { token: agent.token })
    assert.equal(second.opened, true)
    try {
      const caughtUp = await getMessages(bus, agent.token, conversation, `?after_seq=${cursor}&limit=50`)
      assert.equal(caughtUp.status, 200)
      assert.deepEqual(caughtUp.json.items, missed)
      assert.equal(caughtUp.json.next_seq, 4)
      cursor = caughtUp.json.next_seq

      // Reconnect does not replay old wakes; only new commits push a wake.
      await second.expectNoMessage(250)
      const next = await postMessage(bus, agent.token, { id: 'r5', conversation, thread: 'r1', kind: 'result', payload: { text: 'final' } })
      assert.equal(next.json.seq, 5)
      assert.deepEqual(await second.nextMessage(), { type: 'wake', conversation_id: conversation, seq: 5, message_id: 'r5' })
      cursor = 5

      const rest = await getMessages(bus, human.token, conversation, `?after_seq=${cursor}`)
      assert.deepEqual(rest.json, { items: [], next_seq: 5, head_seq: 5 })
    } finally {
      await second.close()
    }

    // Abrupt socket termination of a client never breaks commits for others.
    const survivor = await wsConnect(bus, { token: human.token })
    const doomed = await wsConnect(bus, { token: agent.token })
    assert.equal(survivor.opened && doomed.opened, true)
    try {
      doomed.ws.terminate()
      for (let index = 0; index < 5; index++) {
        const posted = await postMessage(bus, human.token, { id: `abrupt-${index}`, conversation, thread: 'r1', kind: 'command', payload: { text: `after terminate ${index}` } })
        assert.equal(posted.status, 200)
        assert.equal(posted.json.seq, 6 + index)
      }
      for (let index = 0; index < 5; index++) {
        const wake = await survivor.nextMessage()
        assert.equal(wake.seq, 6 + index)
        assert.deepEqual(Object.keys(wake).sort(), ['conversation_id', 'message_id', 'seq', 'type'])
      }
    } finally {
      await survivor.close()
    }

    // With no clients connected at all, writes still complete and are readable later.
    const after = await postMessage(bus, human.token, { id: 'no-clients', conversation, thread: 'r1', kind: 'command', payload: { text: 'nobody is listening' } })
    assert.equal(after.status, 200)
    assert.equal(after.json.seq, 11)
    const late = await readAll(bus, agent.token, conversation)
    assert.deepEqual(late.items.map((item) => item.seq), Array.from({ length: 11 }, (_, index) => index + 1))
  })

  test('worker events and dead-letter captures never produce WS wakes; real messages still do', async () => {
    const conversation = 'conv-ws-nowake'
    const client = await wsConnect(bus, { token: human.token })
    assert.equal(client.opened, true)
    try {
      const root = await postMessage(bus, human.token, { id: 'nowake-root', conversation, kind: 'command', payload: { text: 'root' } })
      assert.equal(root.status, 200)
      assert.deepEqual(await client.nextMessage(), { type: 'wake', conversation_id: conversation, seq: 1, message_id: 'nowake-root' })

      const event = await postWorkerEvent(bus, agent.token, {
        id: 'nowake-ev-1', conversation, thread: 'nowake-root', type: 'status', payload: { text: 'progress' },
      })
      assert.equal(event.status, 200)
      const event2 = await postWorkerEvent(bus, agent.token, {
        id: 'nowake-ev-2', conversation, thread: 'nowake-root', type: 'done', payload: {},
      })
      assert.equal(event2.status, 200)
      const dead = await postMessage(bus, human.token, { id: 'nowake-dead', conversation, kind: 'future_kind', payload: { text: 'unknown' } })
      assert.equal(dead.status, 202)
      await client.expectNoMessage(350)

      const follow = await postMessage(bus, human.token, { id: 'nowake-follow', conversation, thread: 'nowake-root', kind: 'command', payload: { text: 'follow up' } })
      assert.equal(follow.status, 200)
      assert.equal(follow.json.seq, 2, 'worker events and dead letters never consume message seq')
      assert.deepEqual(await client.nextMessage(), { type: 'wake', conversation_id: conversation, seq: 2, message_id: 'nowake-follow' })

      const history = await getMessages(bus, agent.token, conversation)
      assert.equal(history.json.head_seq, 2)
      assert.deepEqual(history.json.items.map((item) => item.seq), [1, 2])
    } finally {
      await client.close()
    }
  })

  test('server ping heartbeat keeps the connection alive and the client can still receive wakes', async () => {
    const client = await wsConnect(bus, { token: human.token })
    assert.equal(client.opened, true)
    try {
      await waitFor(() => client.pings.length >= 1, 2500, 'server WebSocket ping')
      await waitFor(() => client.pings.length >= 2, 2500, 'second server WebSocket ping')
      assert.equal(client.ws.readyState, WebSocket.OPEN)
      const posted = await postMessage(bus, human.token, { id: 'ping-1', conversation: 'conv-ping', kind: 'command', payload: { text: 'after pings' } })
      assert.equal(posted.status, 200)
      assert.deepEqual(await client.nextMessage(), { type: 'wake', conversation_id: 'conv-ping', seq: 1, message_id: 'ping-1' })
    } finally {
      await client.close()
    }
  })
})
