import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  agent,
  getWorkerEvents,
  httpRequest,
  human,
  makeTempDir,
  openSse,
  postMessage,
  postWorkerEvent,
  sleep,
  startBus,
  writePrincipals,
} from './helpers.mjs'

async function withBus(options, fn) {
  const bus = await startBus(options)
  try {
    return await fn(bus)
  } finally {
    await bus.stop()
    bus.cleanup()
  }
}

const event = (conversation, thread, id, type = 'thinking', payload = { n: 1 }) => ({ id, conversation, thread, type, payload })

async function seedThreads(bus, conversation, threads) {
  for (const thread of threads) {
    const response = await postMessage(bus, human.token, { id: thread, conversation, kind: 'command', payload: { text: `root ${thread}` } })
    assert.equal(response.status, 200, response.text)
  }
}

describe('SSE /v1/events', () => {
  test('SSE handshake: Bearer header only, Host/Origin checks, strict query and Last-Event-ID validation', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'sse-validate'
      await seedThreads(bus, conversation, ['sse-validate-root'])

      // Authentication: only the Authorization header is accepted, and auth is checked before query parsing.
      const noAuth = await openSse(bus, { query: `?conversation_id=${conversation}` })
      assert.equal(noAuth.opened, false)
      assert.equal(noAuth.status, 401)
      assert.equal(noAuth.json.error.code, 'unauthorized')
      assert.match(noAuth.headers['content-type'], /application\/json/)
      assert.equal((await openSse(bus, { token: 'wrong-token', query: `?conversation_id=${conversation}` })).status, 401)
      const queryTokenOnly = await openSse(bus, { query: `?conversation_id=${conversation}&token=${encodeURIComponent(human.token)}` })
      assert.equal(queryTokenOnly.status, 401)

      // Host/Origin validation is identical to REST and happens before SSE headers are written.
      const badOrigin = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, origin: 'http://evil.example' })
      assert.equal(badOrigin.opened, false)
      assert.equal(badOrigin.status, 403)
      assert.equal(badOrigin.json.error.code, 'forbidden_origin')
      assert.equal((await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, origin: 'null' })).status, 403)
      const badHost = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, host: `evil.example:${bus.port}` })
      assert.equal(badHost.opened, false)
      assert.equal(badHost.status, 403)
      assert.equal(badHost.json.error.code, 'forbidden_host')

      // Query validation.
      const invalidQueries = [
        ['', 400, 'invalid_conversation'],
        ['?thread_id=sse-validate-root', 400, 'invalid_conversation'],
        ['?conversation_id=bad%20id', 400, 'invalid_conversation'],
        ['?conversation_id=conv%2Fbad', 400, 'invalid_conversation'],
        [`?conversation_id=${conversation}&thread_id=bad%20id`, 400, 'invalid_thread'],
        [`?conversation_id=${conversation}&after_event=-1`, 400, 'invalid_after_event'],
        [`?conversation_id=${conversation}&after_event=abc`, 400, 'invalid_after_event'],
        [`?conversation_id=${conversation}&after_event=1.5`, 400, 'invalid_after_event'],
        [`?conversation_id=${conversation}&after_event=9007199254740992`, 400, 'invalid_after_event'],
        [`?conversation_id=${conversation}&foo=1`, 400, 'invalid_query'],
        [`?conversation_id=${conversation}&conversation_id=${conversation}`, 400, 'invalid_query'],
        [`?conversation_id=${conversation}&limit=1`, 400, 'invalid_query'],
      ]
      for (const [query, status, code] of invalidQueries) {
        const response = await openSse(bus, { token: human.token, query })
        assert.equal(response.opened, false, query)
        assert.equal(response.status, status, query)
        assert.equal(response.json.error.code, code, query)
      }

      // Last-Event-ID header validation (it takes precedence over after_event when well-formed).
      for (const bad of ['abc', '-1', '1.5', '01', '99999999999999999999']) {
        const response = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': bad } })
        assert.equal(response.opened, false, bad)
        assert.equal(response.status, 400, bad)
        assert.equal(response.json.error.code, 'invalid_last_event_id', bad)
      }

      // Wrong method on the SSE route is a normal JSON 405.
      const wrongMethod = await httpRequest(bus, { method: 'POST', path: '/v1/events?conversation_id=' + conversation, token: human.token, body: {} })
      assert.equal(wrongMethod.status, 405)
      assert.equal(wrongMethod.json.error.code, 'method_not_allowed')
      assert.equal(wrongMethod.headers.allow, 'GET')

      // Positive control: an authenticated human may read the stream (with no events retained yet).
      const ok = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}` })
      assert.equal(ok.opened, true)
      assert.equal(ok.status, 200)
      assert.equal(ok.headers['content-type'], 'text/event-stream; charset=utf-8')
      assert.equal(ok.headers['cache-control'], 'no-store')
      assert.equal(ok.headers['x-accel-buffering'], 'no')
      assert.equal(ok.headers['access-control-allow-origin'], undefined)
      await ok.close()
    })
  })

  test('explicit cursor replays retained events in order, then delivers only matching live events; heartbeat comments repeat', async () => {
    await withBus({ extraArgs: ['--sse-heartbeat-ms', '120'] }, async (bus) => {
      const conversation = 'sse-main'
      const other = 'sse-other'
      await seedThreads(bus, conversation, ['sse-root-a', 'sse-root-b'])
      await seedThreads(bus, other, ['sse-other-root'])

      const e1 = (await postWorkerEvent(bus, agent.token, event(conversation, 'sse-root-a', 'e1', 'thinking', { n: 1 }))).json
      const e2 = (await postWorkerEvent(bus, agent.token, event(conversation, 'sse-root-b', 'e2', 'status', { n: 2 }))).json
      const e3 = (await postWorkerEvent(bus, agent.token, event(other, 'sse-other-root', 'e3', 'tool_call', { n: 3 }))).json
      const e4 = (await postWorkerEvent(bus, agent.token, event(conversation, 'sse-root-a', 'e4', 'done', { n: 4 }))).json
      assert.deepEqual([e1.seq, e2.seq, e3.seq, e4.seq], [1, 2, 3, 4], 'event_seq is global across conversations')

      const conn = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0` })
      assert.equal(conn.opened, true)
      try {
        const frames = [await conn.nextWorkerEvent(), await conn.nextWorkerEvent(), await conn.nextWorkerEvent()]
        assert.deepEqual(frames.map((frame) => frame.event), ['worker_event', 'worker_event', 'worker_event'])
        assert.deepEqual(frames.map((frame) => frame.id), ['1', '2', '4'])
        assert.deepEqual(frames.map((frame) => frame.parsed), [e1, e2, e4], 'replay excludes the other conversation and preserves global seq order')
        for (const frame of frames) {
          assert.equal(frame.kind, 'event')
          // Frames are separated by a blank line on the wire; the parser strips the trailing "\n\n" from raw.
          assert.equal(frame.raw, `id: ${frame.parsed.seq}\nevent: worker_event\ndata: ${JSON.stringify(frame.parsed)}`)
          assert.equal(JSON.parse(frame.data).schema_version, 1)
        }

        // Comment heartbeat: `: heartbeat\n\n` at the configured interval.
        const heartbeat = await conn.nextComment(1500)
        assert.equal(heartbeat.kind, 'comment')
        assert.ok(heartbeat.comments.includes('heartbeat'))
        assert.equal(heartbeat.raw, ': heartbeat')
        const secondHeartbeat = await conn.nextComment(1500)
        assert.ok(secondHeartbeat.comments.includes('heartbeat'))

        // Live events are pushed after commit; other conversations never leak into this stream.
        const e5 = (await postWorkerEvent(bus, agent.token, event(conversation, 'sse-root-b', 'e5', 'status', { n: 5 }))).json
        const live1 = await conn.nextWorkerEvent()
        assert.equal(live1.id, '5')
        assert.deepEqual(live1.parsed, e5)

        const e6 = (await postWorkerEvent(bus, agent.token, event(other, 'sse-other-root', 'e6', 'done', { n: 6 }))).json
        assert.equal(e6.seq, 6)
        const e7 = (await postWorkerEvent(bus, agent.token, event(conversation, 'sse-root-a', 'e7', 'error', { n: 7 }))).json
        const live2 = await conn.nextWorkerEvent()
        assert.equal(live2.id, '7', 'the other conversation event (seq 6) must not be delivered on this stream')
        assert.deepEqual(live2.parsed, e7)
      } finally {
        await conn.close()
      }
    })
  })

  test('thread_id filters replay and live events; no cursor is live-only; Last-Event-ID wins over after_event; Last-Event-ID 0 replays all', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'sse-filter'
      await seedThreads(bus, conversation, ['f-root-a', 'f-root-b'])
      const a1 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-a', 'a1', 'thinking'))).json
      const b1 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-b', 'b1', 'status'))).json
      const a2 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-a', 'a2', 'done'))).json
      assert.deepEqual([a1.seq, b1.seq, a2.seq], [1, 2, 3])

      // Thread-filtered replay + live.
      const filtered = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&thread_id=f-root-a&after_event=0` })
      assert.equal(filtered.opened, true)
      try {
        const first = await filtered.nextWorkerEvent()
        const second = await filtered.nextWorkerEvent()
        assert.deepEqual([first.parsed.id, second.parsed.id], ['a1', 'a2'])
        assert.deepEqual([first.id, second.id], ['1', '3'])
        await filtered.expectNoFrame((frame) => frame.kind === 'event', 200)

        const b2 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-b', 'b2', 'status'))).json
        assert.equal(b2.seq, 4)
        const a3 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-a', 'a3', 'done'))).json
        assert.equal(a3.seq, 5)
        const live = await filtered.nextWorkerEvent()
        assert.equal(live.id, '5', 'thread b events are not delivered to a thread-a stream')
        assert.deepEqual(live.parsed, a3)

        const b3 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-b', 'b3', 'status'))).json
        assert.equal(b3.seq, 6)
        await filtered.expectNoFrame((frame) => frame.event === 'worker_event', 250)
      } finally {
        await filtered.close()
      }

      // No cursor at all: live-only, no history replay.
      const liveOnly = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}` })
      assert.equal(liveOnly.opened, true)
      try {
        await liveOnly.expectNoFrame((frame) => frame.kind === 'event', 300)
        const a4 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-a', 'a4', 'done'))).json
        assert.equal(a4.seq, 7)
        const live = await liveOnly.nextWorkerEvent()
        assert.equal(live.id, '7')
        assert.deepEqual(live.parsed, a4)
      } finally {
        await liveOnly.close()
      }

      // Last-Event-ID has priority over ?after_event= (here after_event=0 would replay everything).
      const expectedAfterFive = await getWorkerEvents(bus, human.token, conversation, '?after_event=5&limit=100')
      assert.deepEqual(expectedAfterFive.json.items.map((item) => item.seq), [6, 7])
      const resumed = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0`, headers: { 'Last-Event-ID': '5' } })
      assert.equal(resumed.opened, true)
      try {
        const replayed = [await resumed.nextWorkerEvent(), await resumed.nextWorkerEvent()]
        assert.deepEqual(replayed.map((frame) => frame.parsed), expectedAfterFive.json.items)
        assert.deepEqual(replayed.map((frame) => frame.id), ['6', '7'])
        const a5 = (await postWorkerEvent(bus, agent.token, event(conversation, 'f-root-a', 'a5', 'done'))).json
        assert.equal(a5.seq, 8)
        assert.equal((await resumed.nextWorkerEvent()).id, '8')
      } finally {
        await resumed.close()
      }

      // Last-Event-ID: 0 behaves like explicit after_event=0: replay all retained events, no resync.
      const allRetained = await getWorkerEvents(bus, human.token, conversation, '?after_event=0&limit=100')
      assert.deepEqual(allRetained.json.items.map((item) => item.seq), [1, 2, 3, 4, 5, 6, 7, 8])
      const fromZero = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': '0' } })
      assert.equal(fromZero.opened, true)
      try {
        for (let index = 0; index < allRetained.json.items.length; index++) {
          const frame = await fromZero.nextFrame((candidate) => candidate.kind === 'event')
          assert.equal(frame.event, 'worker_event')
          assert.deepEqual(frame.parsed, allRetained.json.items[index])
        }
        await fromZero.expectNoFrame((candidate) => candidate.kind === 'event', 200)
      } finally {
        await fromZero.close()
      }
    })
  })

  test('Last-Event-ID reconnect catches up events written while disconnected without duplicates, then continues live', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'sse-resume'
      await seedThreads(bus, conversation, ['res-root'])
      const e1 = (await postWorkerEvent(bus, agent.token, event(conversation, 'res-root', 'r1', 'thinking'))).json
      const e2 = (await postWorkerEvent(bus, agent.token, event(conversation, 'res-root', 'r2', 'status'))).json
      const e3 = (await postWorkerEvent(bus, agent.token, event(conversation, 'res-root', 'r3', 'tool_call'))).json
      assert.deepEqual([e1.seq, e2.seq, e3.seq], [1, 2, 3])

      const first = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0` })
      assert.equal(first.opened, true)
      const seen = []
      for (let index = 0; index < 3; index++) seen.push((await first.nextWorkerEvent()).parsed)
      assert.deepEqual(seen, [e1, e2, e3])
      await first.close()

      // Events committed while the client is offline.
      const e4 = (await postWorkerEvent(bus, agent.token, event(conversation, 'res-root', 'r4', 'tool_result'))).json
      const e5 = (await postWorkerEvent(bus, agent.token, event(conversation, 'res-root', 'r5', 'done'))).json
      assert.deepEqual([e4.seq, e5.seq], [4, 5])

      const second = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': '3' } })
      assert.equal(second.opened, true)
      try {
        const missed = [await second.nextWorkerEvent(), await second.nextWorkerEvent()]
        assert.deepEqual(missed.map((frame) => frame.parsed), [e4, e5], 'only events after the client cursor are replayed')
        assert.deepEqual(missed.map((frame) => frame.id), ['4', '5'])
        const e6 = (await postWorkerEvent(bus, agent.token, event(conversation, 'res-root', 'r6', 'done'))).json
        assert.equal(e6.seq, 6)
        const live = await second.nextWorkerEvent()
        assert.deepEqual(live.parsed, e6)
        assert.equal(live.id, '6')
      } finally {
        await second.close()
      }

      // Query cursor equivalent: after_event=4 replays events 5 and 6, nothing older.
      const third = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=4` })
      assert.equal(third.opened, true)
      try {
        const replayed = [await third.nextWorkerEvent(), await third.nextWorkerEvent()]
        assert.deepEqual(replayed.map((frame) => frame.parsed.id), ['r5', 'r6'])
        await third.expectNoFrame((frame) => frame.kind === 'event', 200)
      } finally {
        await third.close()
      }
    })
  })

  test('SSE connection cap returns 503 with a JSON error, normal REST keeps working, and slots are freed on disconnect', async () => {
    await withBus({ extraArgs: ['--sse-max-connections', '2'] }, async (bus) => {
      const conversation = 'sse-cap'
      await seedThreads(bus, conversation, ['cap-root'])

      const c1 = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}` })
      const c2 = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}` })
      assert.equal(c1.opened, true)
      assert.equal(c2.opened, true)
      try {
        const third = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}` })
        assert.equal(third.opened, false)
        assert.equal(third.status, 503)
        assert.equal(third.json.error.code, 'too_many_sse_connections')
        assert.equal(third.headers['retry-after'], '1')
        assert.match(third.headers['content-type'], /application\/json/)

        // Auth is still evaluated first, and REST is unaffected while the SSE cap is reached.
        assert.equal((await openSse(bus, { query: `?conversation_id=${conversation}` })).status, 401)
        assert.equal((await httpRequest(bus, { path: '/healthz' })).status, 200)
        const posted = await postMessage(bus, human.token, { id: 'cap-msg', conversation, thread: 'cap-root', kind: 'command', payload: { text: 'REST still works' } })
        assert.equal(posted.status, 200)
        assert.equal(posted.json.seq, 2)

        // Closing one client frees a slot (the server cleans up on socket close).
        await c1.close()
        let replacement
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          const attempt = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}` })
          if (attempt.opened) { replacement = attempt; break }
          assert.equal(attempt.status, 503)
          await sleep(25)
        }
        assert.ok(replacement, 'a closed SSE connection must release its slot')
        await replacement.close()
        await c2.close()

        // Once all are closed, a fresh connection is accepted again.
        let reopened
        const deadline2 = Date.now() + 3000
        while (Date.now() < deadline2) {
          const attempt = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0` })
          if (attempt.opened) { reopened = attempt; break }
          await sleep(25)
        }
        assert.ok(reopened, 'capacity must recover after disconnects')
        await reopened.close()
      } finally {
        await c1.close()
        await c2.close()
      }
    })
  })

  test('TTL resync: stale cursors get resync_required then live-only; oldest_event-1 boundary and explicit cursor 0 replay retained events', async () => {
    await withBus({ extraArgs: ['--worker-event-ttl-ms', '3000'] }, async (bus) => {
      const conversation = 'sse-ttl'
      await seedThreads(bus, conversation, ['ttl-root'])
      for (const id of ['ttl-a', 'ttl-b', 'ttl-c']) {
        const created = await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-root', id, 'thinking'))
        assert.equal(created.status, 200)
      }
      await sleep(3300)

      // A write prunes the expired prefix; the new event is seq 4 while 1..3 are gone.
      const d = (await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-root', 'ttl-d', 'status'))).json
      assert.equal(d.seq, 4)
      const listed = await getWorkerEvents(bus, human.token, conversation)
      assert.deepEqual(listed.json.items.map((item) => item.id), ['ttl-d'])
      assert.equal(listed.json.oldest_event, 4)

      // Cursor 2 is before oldest_event-1 (3): resync_required first, no replay of retained events, then live.
      const stale = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=2` })
      assert.equal(stale.opened, true)
      try {
        const resync = await stale.nextResync()
        assert.equal(resync.kind, 'event')
        assert.equal(resync.event, 'resync_required')
        assert.equal(resync.id, undefined)
        assert.deepEqual(resync.parsed, { oldest_event: 4 })
        assert.equal(resync.raw, 'event: resync_required\ndata: {"oldest_event":4}')
        await stale.expectNoFrame((frame) => frame.kind === 'event', 300)
        const e = (await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-root', 'ttl-e', 'done'))).json
        assert.equal(e.seq, 5)
        const live = await stale.nextWorkerEvent()
        assert.equal(live.id, '5')
        assert.deepEqual(live.parsed, e)
        const f = (await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-root', 'ttl-f', 'done'))).json
        assert.equal(f.seq, 6)
        assert.deepEqual((await stale.nextWorkerEvent()).parsed, f)
      } finally {
        await stale.close()
      }

      // Boundary: cursor == oldest_event - 1 (3) is contiguous, so no resync; retained events replay from seq 4.
      const boundary = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=3` })
      assert.equal(boundary.opened, true)
      try {
        const first = await boundary.nextFrame((frame) => frame.kind === 'event')
        assert.equal(first.event, 'worker_event', 'boundary cursor must replay, not resync')
        assert.equal(first.id, '4')
        assert.equal(first.parsed.id, 'ttl-d')
        assert.equal((await boundary.nextWorkerEvent()).id, '5')
        assert.equal((await boundary.nextWorkerEvent()).id, '6')
        const g = (await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-root', 'ttl-g', 'done'))).json
        assert.equal(g.seq, 7)
        assert.equal((await boundary.nextWorkerEvent()).id, '7')
      } finally {
        await boundary.close()
      }

      // Explicit cursor 0 replays all retained events and never sends resync_required.
      const fromStart = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0` })
      assert.equal(fromStart.opened, true)
      try {
        for (const seq of [4, 5, 6, 7]) {
          const frame = await fromStart.nextFrame((candidate) => candidate.kind === 'event')
          assert.equal(frame.event, 'worker_event')
          assert.equal(frame.id, String(seq))
        }
        await fromStart.expectNoFrame((frame) => frame.kind === 'event', 250)
      } finally {
        await fromStart.close()
      }

      // Cursor ahead of the high-water mark cannot be validated: resync is sent, then live events are still pushed.
      const beforeAhead = await getWorkerEvents(bus, human.token, conversation)
      assert.equal(typeof beforeAhead.json.oldest_event, 'number')
      const ahead = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': '999' } })
      assert.equal(ahead.opened, true)
      try {
        assert.deepEqual((await ahead.nextResync()).parsed, { oldest_event: beforeAhead.json.oldest_event })
        const h = (await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-root', 'ttl-h', 'done'))).json
        assert.equal(h.seq, 8)
        const live = await ahead.nextWorkerEvent()
        assert.equal(live.id, '8')
        assert.deepEqual(live.parsed, h)
      } finally {
        await ahead.close()
      }
    })
  })

  test('starting a stream prunes expired events; an empty retention window resyncs with oldest_event null; cursor 0 is exempt', async () => {
    await withBus({ extraArgs: ['--worker-event-ttl-ms', '400'] }, async (bus) => {
      const conversation = 'sse-ttl-null'
      await seedThreads(bus, conversation, ['ttl-null-root'])
      for (const id of ['null-a', 'null-b', 'null-c']) {
        assert.equal((await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-null-root', id, 'thinking'))).status, 200)
      }
      await sleep(650)

      // No read/write happened yet: opening the stream itself prunes 1..3. Cursor 1 is stale -> resync with null oldest.
      const stale = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': '1' } })
      assert.equal(stale.opened, true)
      try {
        const resync = await stale.nextResync()
        assert.deepEqual(resync.parsed, { oldest_event: null })
        assert.equal(resync.id, undefined)
        await stale.expectNoFrame((frame) => frame.kind === 'event', 250)
        const d = (await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-null-root', 'null-d', 'status'))).json
        assert.equal(d.seq, 4, 'AUTOINCREMENT keeps the global seq monotonic after the table became empty')
        const live = await stale.nextWorkerEvent()
        assert.equal(live.id, '4')
        assert.deepEqual(live.parsed, d)
      } finally {
        await stale.close()
      }

      // Let the only retained event expire too. Explicit cursor 0 is the "replay whatever is retained" special case:
      // it must not send resync_required, replays nothing, and still receives live events.
      await sleep(600)
      const fromZero = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0` })
      assert.equal(fromZero.opened, true)
      try {
        await fromZero.expectNoFrame((frame) => frame.kind === 'event', 300)
        const e = (await postWorkerEvent(bus, agent.token, event(conversation, 'ttl-null-root', 'null-e', 'done'))).json
        assert.equal(e.seq, 5)
        const live = await fromZero.nextWorkerEvent()
        assert.equal(live.id, '5')
        assert.deepEqual(live.parsed, e)
      } finally {
        await fromZero.close()
      }
    })
  })

  test('middle holes from changing TTL across restarts: continuity is checked by the next retained seq, for SSE and REST alike', async () => {
    const dir = makeTempDir()
    const principals = writePrincipals(dir)
    const dbPath = join(dir, 'bus.sqlite')
    let bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'hole-port-1.json'), extraArgs: ['--worker-event-ttl-ms', '60000'] })
    let conn
    try {
      const conversation = 'sse-hole'
      assert.equal((await postMessage(bus, human.token, { id: 'hole-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      // First run: long TTL (60s) writes e1..e3.
      for (const id of ['hole-1', 'hole-2', 'hole-3']) {
        const created = await postWorkerEvent(bus, agent.token, event(conversation, 'hole-root', id, 'thinking'))
        assert.equal(created.status, 200)
        assert.equal(created.json.seq, Number(id.slice(-1)))
      }
      await bus.stop()

      // Restart the same DB with a much shorter TTL (500ms) and append e4..e6.
      // e1..e3 keep their long expires_at while e4..e6 expire quickly, leaving a hole in the middle:
      // retained = {1,2,3}, last assigned = 6.
      bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'hole-port-2.json'), extraArgs: ['--worker-event-ttl-ms', '500'] })
      for (const id of ['hole-4', 'hole-5', 'hole-6']) {
        const created = await postWorkerEvent(bus, agent.token, event(conversation, 'hole-root', id, 'status'))
        assert.equal(created.status, 200)
        assert.equal(created.json.seq, Number(id.slice(-1)))
      }
      await sleep(800)

      // REST polling, cursor 3: event 4 (the next one after the cursor) is gone -> gap, even though oldest_event is 1.
      const stale = await getWorkerEvents(bus, human.token, conversation, '?after_event=3')
      assert.deepEqual(stale.json, { items: [], next_event: 3, oldest_event: 1, last_event: 6, resync_required: true })
      // Cursor 2 is still contiguous: event 3 is retained, so only 3 is replayed and no resync is required.
      const contiguous = await getWorkerEvents(bus, human.token, conversation, '?after_event=2')
      assert.deepEqual(contiguous.json.items.map((item) => item.seq), [3])
      assert.equal(contiguous.json.oldest_event, 1)
      assert.equal(contiguous.json.last_event, 6)
      assert.equal(contiguous.json.resync_required, false)
      // Cursor 1: next retained is 2 == cursor+1 -> contiguous (items 2,3).
      const contiguousOne = await getWorkerEvents(bus, human.token, conversation, '?after_event=1')
      assert.deepEqual(contiguousOne.json.items.map((item) => item.seq), [2, 3])
      assert.equal(contiguousOne.json.resync_required, false)
      // Explicit cursor 0 replays all retained events without resync and reports the hole through last_event.
      const all = await getWorkerEvents(bus, human.token, conversation, '?after_event=0')
      assert.deepEqual(all.json.items.map((item) => item.seq), [1, 2, 3])
      assert.equal(all.json.resync_required, false)
      assert.equal(all.json.last_event, 6)
      assert.equal(all.json.oldest_event, 1)
      // Ahead cursor is a gap too.
      const ahead = await getWorkerEvents(bus, human.token, conversation, '?after_event=7')
      assert.equal(ahead.json.resync_required, true)
      assert.equal(ahead.json.last_event, 6)

      // SSE, Last-Event-ID 3: the old oldest_event-based rule would have replayed nothing and gone live;
      // the cursor-based rule detects that 4 is missing and sends resync_required instead.
      const sseStale = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': '3' } })
      assert.equal(sseStale.opened, true)
      try {
        const resync = await sseStale.nextResync()
        assert.deepEqual(resync.parsed, { oldest_event: 1 })
        await sseStale.expectNoFrame((frame) => frame.kind === 'event', 300)
      } finally {
        await sseStale.close()
      }

      // SSE, Last-Event-ID 2: contiguous; event 3 replays, no resync and no other retained replay.
      conn = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': '2' } })
      assert.equal(conn.opened, true)
      const replay = await conn.nextFrame((frame) => frame.kind === 'event')
      assert.equal(replay.event, 'worker_event')
      assert.equal(replay.id, '3')
      assert.equal(replay.parsed.id, 'hole-3')
      await conn.expectNoFrame((frame) => frame.kind === 'event', 300)
      await conn.close()
      conn = null

      // SSE, explicit cursor 0: replays all retained events [1,2,3], never resyncs.
      const fromZero = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0` })
      assert.equal(fromZero.opened, true)
      try {
        for (const seq of [1, 2, 3]) {
          const frame = await fromZero.nextFrame((candidate) => candidate.kind === 'event')
          assert.equal(frame.event, 'worker_event')
          assert.equal(frame.id, String(seq))
        }
        await fromZero.expectNoFrame((frame) => frame.kind === 'event', 300)
      } finally {
        await fromZero.close()
      }

      // SSE, ahead cursor 8: resync_required, then a new live event (seq 7, still below 8) is delivered.
      const aheadSse = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}`, headers: { 'Last-Event-ID': '8' } })
      assert.equal(aheadSse.opened, true)
      try {
        assert.deepEqual((await aheadSse.nextResync()).parsed, { oldest_event: 1 })
        await aheadSse.expectNoFrame((frame) => frame.kind === 'event', 250)
        const live = (await postWorkerEvent(bus, agent.token, event(conversation, 'hole-root', 'hole-7', 'done'))).json
        assert.equal(live.seq, 7)
        const frame = await aheadSse.nextWorkerEvent()
        assert.equal(frame.id, '7')
        assert.deepEqual(frame.parsed, live)
      } finally {
        await aheadSse.close()
      }
    } finally {
      if (conn) await conn.close()
      await bus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })

  test('stopping the bus closes open SSE streams cleanly', async () => {
    const dir = makeTempDir()
    const bus = await startBus({ dir })
    let conn
    try {
      await seedThreads(bus, 'sse-shutdown', ['shutdown-root'])
      conn = await openSse(bus, { token: human.token, query: '?conversation_id=sse-shutdown&after_event=0' })
      assert.equal(conn.opened, true)
      const outcome = await Promise.race([bus.stop().then(() => 'stopped'), sleep(4000).then(() => 'timeout')])
      assert.equal(outcome, 'stopped', 'bus shutdown must not hang on open SSE connections')
      await conn.close()
    } finally {
      if (conn) await conn.close()
      await bus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })
})
