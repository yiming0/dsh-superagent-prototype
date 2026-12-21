import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { WebSocket } from 'ws'
import {
  PACKAGE_ROOT,
  agent,
  cancelApproval,
  decideApproval,
  getApproval,
  getApprovals,
  getMessages,
  human,
  postApproval,
  postMessage,
  sleep,
  startBus,
} from './helpers.mjs'

const agent2 = Object.freeze({ id: 'worker-two', kind: 'agent', token: 'bus-test-worker-two-token-0123456789' })
const human2 = Object.freeze({ id: 'bob', kind: 'human', token: 'bus-test-human-two-token-0123456789' })
const ALL_PRINCIPALS = [human, agent, agent2, human2]
const CANARY = 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00'
const BUSCTL_BIN = resolve(PACKAGE_ROOT, 'bin', 'busctl.mjs')
const APPROVAL_FRAME_KEYS = ['approval_id', 'approval_no', 'conversation', 'event', 'status', 'thread', 'type', 'updated_at', 'version']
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

function frameFor(approval) {
  return {
    type: 'approval',
    event: approval.status === 'pending' ? 'requested' : approval.status,
    approval_id: approval.id,
    approval_no: approval.approval_no,
    status: approval.status,
    conversation: approval.conversation,
    thread: approval.thread,
    version: approval.version,
    updated_at: approval.updated_at,
  }
}

/** Predicate-inbox WS client (full received history + consume-by-predicate waitFor). */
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
      for (const entry of closeWaiters.splice(0)) { clearTimeout(entry.timer); entry.resolve(closeInfo) }
    })
    ws.on('error', () => {})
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
        unmatched,
        send(value) { ws.send(typeof value === 'string' ? value : JSON.stringify(value)) },
        waitFor(predicate, timeoutMs = 6000) {
          const index = unmatched.findIndex(predicate)
          if (index !== -1) return Promise.resolve(unmatched.splice(index, 1)[0])
          if (closeInfo) return Promise.reject(new Error(`WS already closed: ${JSON.stringify(closeInfo)} received=${JSON.stringify(received)}`))
          return new Promise((resolveFrame, rejectFrame) => {
            const entry = { predicate, resolve: resolveFrame, reject: rejectFrame }
            entry.timer = setTimeout(() => {
              const at = waiters.indexOf(entry)
              if (at !== -1) waiters.splice(at, 1)
              rejectFrame(new Error(`Timed out waiting for WS frame; received=${JSON.stringify(received)}`))
            }, timeoutMs)
            waiters.push(entry)
          })
        },
        waitResponse(requestId, timeoutMs = 6000) {
          return client.waitFor((frame) => frame.type === 'response' && (requestId === undefined || frame.request_id === requestId), timeoutMs)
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

/** Consume one approval frame for (id,event) from a client's unmatched inbox and check its exact shape. */
async function takeApprovalFrame(client, approvalId, event, timeoutMs = 6000) {
  const frame = await client.waitFor((item) => item.type === 'approval' && item.approval_id === approvalId && (event === undefined || item.event === event), timeoutMs)
  assert.deepEqual(Object.keys(frame).sort(), APPROVAL_FRAME_KEYS)
  return frame
}

/** Consume the oldest unmatched approval frame (used when one transaction emits several, in order). */
async function nextApprovalFrame(client, timeoutMs = 6000) {
  const frame = await client.waitFor((item) => item.type === 'approval', timeoutMs)
  assert.deepEqual(Object.keys(frame).sort(), APPROVAL_FRAME_KEYS)
  return frame
}

function approvalAuditCount(bus, approvalId, action) {
  const db = new DatabaseSync(bus.dbPath, { readOnly: true })
  try {
    return Number(db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE message_id = ? AND action = ?').get(approvalId, action).count)
  } finally {
    db.close()
  }
}

function parseJsonLine(line) {
  try { return JSON.parse(line) } catch { return null }
}

/* ── busctl watch test helpers ───────────────────────────────────────────── */

function busctlArgs(bus, tokenFile, args) {
  return ['--url', bus.url, '--token-file', tokenFile, ...args]
}

function spawnBusctl(bus, tokenFile, args, { timeoutMs = 30_000 } = {}) {
  const child = spawn(process.execPath, [BUSCTL_BIN, ...busctlArgs(bus, tokenFile, args)], {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  let buffer = ''
  const lines = []
  const lineWaiters = []
  const exitWaiters = []
  let exitInfo = null
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    buffer += chunk
    let boundary = buffer.indexOf('\n')
    while (boundary !== -1) {
      const line = buffer.slice(0, boundary).replace(/\r$/, '')
      buffer = buffer.slice(boundary + 1)
      if (line.length > 0) {
        lines.push(line)
        const index = lineWaiters.findIndex((entry) => entry.predicate(line))
        if (index !== -1) {
          const [entry] = lineWaiters.splice(index, 1)
          clearTimeout(entry.timer)
          entry.resolve(line)
        }
      }
      boundary = buffer.indexOf('\n')
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.once('error', (error) => {
    if (!exitInfo) exitInfo = { code: null, signal: null, error: String(error?.message ?? error) }
    for (const entry of lineWaiters.splice(0)) { clearTimeout(entry.timer); entry.reject(new Error(`busctl spawn error: ${exitInfo.error}`)) }
    for (const entry of exitWaiters.splice(0)) { clearTimeout(entry.timer); entry.resolve(exitInfo) }
  })
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal }
    for (const entry of exitWaiters.splice(0)) { clearTimeout(entry.timer); entry.resolve(exitInfo) }
    for (const entry of lineWaiters.splice(0)) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`busctl exited before the expected line: code=${code} signal=${signal} stdout=${stdout} stderr=${stderr}`))
    }
  })
  const killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, timeoutMs)
  if (typeof killTimer.unref === 'function') killTimer.unref()

  const handle = {
    child,
    lines,
    stdout: () => stdout,
    stderr: () => stderr,
    exitInfo: () => exitInfo,
    waitForLine(predicate, waitMs = 6000) {
      const found = lines.find(predicate)
      if (found !== undefined) return Promise.resolve(found)
      if (exitInfo) return Promise.reject(new Error(`busctl already exited: ${JSON.stringify(exitInfo)} stdout=${stdout} stderr=${stderr}`))
      return new Promise((resolveLine, rejectLine) => {
        const entry = { predicate, resolve: resolveLine, reject: rejectLine }
        entry.timer = setTimeout(() => {
          const at = lineWaiters.indexOf(entry)
          if (at !== -1) lineWaiters.splice(at, 1)
          rejectLine(new Error(`Timed out waiting for busctl stdout line; stdout=${stdout} stderr=${stderr}`))
        }, waitMs)
        lineWaiters.push(entry)
      })
    },
    waitForExit(waitMs = 8000) {
      if (exitInfo) return Promise.resolve(exitInfo)
      return new Promise((resolveExit, rejectExit) => {
        const entry = { resolve: resolveExit }
        entry.timer = setTimeout(() => {
          const at = exitWaiters.indexOf(entry)
          if (at !== -1) exitWaiters.splice(at, 1)
          rejectExit(new Error(`Timed out waiting for busctl to exit; stdout=${stdout} stderr=${stderr}`))
        }, waitMs)
        exitWaiters.push(entry)
      })
    },
    async stop() {
      if (exitInfo) return
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      await Promise.race([handle.waitForExit(1500).catch(() => null), sleep(1600)])
      if (!exitInfo) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    },
  }
  return handle
}

async function runBusctl(bus, tokenFile, args, options = {}) {
  const handle = spawnBusctl(bus, tokenFile, args, options)
  const exit = await handle.waitForExit(options.waitMs ?? 15_000)
  return { ...exit, stdout: handle.stdout(), stderr: handle.stderr(), lines: handle.lines }
}

describe('S7 approval notifications: WS approval frames + busctl approvals watch', () => {
  test('approval lifecycle broadcasts exactly one metadata-only approval frame per committed transition to every WS client; replays/conflicts/forbidden emit none', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'notif-conv'
      assert.equal((await postMessage(bus, human.token, { id: 'notif-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)

      const alice = await connectWs(bus, human.token)
      const bob = await connectWs(bus, human2.token)
      const orch = await connectWs(bus, agent.token)
      const clients = [alice, bob, orch]
      try {
        const summaryMarker = 'S7_SUMMARY_MARKER_11a'
        const actionMarker = 'S7_ACTION_MARKER_22b'
        const noteMarker = 'S7_NOTE_MARKER_33c'
        const reasonMarker = 'S7_REASON_MARKER_44d'
        const correlationMarker = 's7-correlation-marker'
        const expectedSequence = []

        const makeApproval = async (id, index, overrides = {}) => {
          const response = await postApproval(bus, agent.token, {
            id, conversation, thread: 'notif-root', summary: `Deploy ${summaryMarker} ${id}`, action: { note: actionMarker, index }, correlation_id: `${correlationMarker}-${index}`, ttl_seconds: 3600, ...overrides,
          })
          assert.equal(response.status, 200, response.text)
          const expected = frameFor(response.json)
          for (const client of clients) assert.deepEqual(await takeApprovalFrame(client, id, 'requested'), expected)
          expectedSequence.push(['requested', id, 'pending', 0])
          return response.json
        }

        // requested: all three connections (including observers) receive the exact metadata frame.
        const ap1 = await makeApproval('notif-ap-1', 1)
        assert.deepEqual(ap1.action, { note: actionMarker, index: 1 })
        for (const client of clients) {
          assert.ok(client.received.every((frame) => frame.type === 'approval'))
          const frame = client.received.find((item) => item.type === 'approval')
          for (const forbidden of ['summary', 'action', 'arguments_preview', 'note', 'reason', 'requester', 'correlation_id', 'schema_version', 'token']) assert.equal(forbidden in frame, false, forbidden)
          const serialized = JSON.stringify(frame)
          for (const secret of [summaryMarker, actionMarker, noteMarker, reasonMarker, correlationMarker, CANARY, human.token, agent.token]) assert.ok(!serialized.includes(secret), secret)
        }
        assert.equal(ap1.approval_no, 1)

        // Idempotent replay, TTL difference and canonical action key order: 200 same object, NO broadcast.
        const countsAfterCreate = clients.map((client) => client.received.length)
        const exactReplay = await postApproval(bus, agent.token, { id: 'notif-ap-1', conversation, thread: 'notif-root', summary: `Deploy ${summaryMarker} notif-ap-1`, action: { note: actionMarker, index: 1 }, correlation_id: `${correlationMarker}-1`, ttl_seconds: 3600 })
        assert.equal(exactReplay.status, 200)
        assert.deepEqual(exactReplay.json, ap1)
        const ttlReplay = await postApproval(bus, agent.token, { id: 'notif-ap-1', conversation, thread: 'notif-root', summary: `Deploy ${summaryMarker} notif-ap-1`, action: { index: 1, note: actionMarker }, correlation_id: `${correlationMarker}-1`, ttl_seconds: 7200 })
        assert.equal(ttlReplay.status, 200)
        assert.deepEqual(ttlReplay.json, ap1)

        // Conflicts, DLP rejection, validation and role errors: no broadcast.
        const conflict = await postApproval(bus, agent.token, { id: 'notif-ap-1', conversation, thread: 'notif-root', summary: 'different summary', action: { note: actionMarker, index: 1 }, correlation_id: `${correlationMarker}-1`, ttl_seconds: 3600 })
        assert.equal(conflict.status, 409)
        assert.equal(conflict.json.error.code, 'approval_id_conflict')
        const otherAgentConflict = await postApproval(bus, agent2.token, { id: 'notif-ap-1', conversation, thread: 'notif-root', summary: `Deploy ${summaryMarker} notif-ap-1`, action: { note: actionMarker, index: 1 }, correlation_id: `${correlationMarker}-1`, ttl_seconds: 3600 })
        assert.equal(otherAgentConflict.status, 409)
        const humanCreate = await postApproval(bus, human.token, { id: 'notif-ap-human', conversation, thread: 'notif-root', summary: 'human cannot request' })
        assert.equal(humanCreate.status, 403)
        assert.equal(humanCreate.json.error.code, 'forbidden_role')
        const dlpCreate = await postApproval(bus, agent.token, { id: 'notif-ap-dlp', conversation, thread: 'notif-root', summary: `leak ${CANARY}` })
        assert.equal(dlpCreate.status, 422)
        const invalidCreate = await postApproval(bus, agent.token, { id: 'notif-ap-invalid', conversation, thread: 'notif-root', summary: '' })
        assert.equal(invalidCreate.status, 400)
        await sleep(140)
        assert.deepEqual(clients.map((client) => client.received.length), countsAfterCreate, 'idempotent/conflict/forbidden/DLP/validation attempts must not broadcast')

        // approved: human decision broadcasts once to every connection; no body/note leaks.
        const approved = await decideApproval(bus, human.token, 'notif-ap-1', { decision: 'approved', note: `ship it ${noteMarker}` })
        assert.equal(approved.status, 200)
        assert.equal(approved.json.status, 'approved')
        assert.equal(approved.json.version, 1)
        for (const client of clients) {
          const frame = await takeApprovalFrame(client, 'notif-ap-1', 'approved')
          assert.deepEqual(frame, frameFor(approved.json))
          assert.ok(!JSON.stringify(frame).includes(noteMarker) && !JSON.stringify(frame).includes(summaryMarker) && !JSON.stringify(frame).includes(actionMarker))
        }
        expectedSequence.push(['approved', 'notif-ap-1', 'approved', 1])
        const countsAfterApprove = clients.map((client) => client.received.length)

        // Idempotent decision repeat, conflicting decisions and an agent attempt: no broadcast.
        const approvedRepeat = await decideApproval(bus, human.token, 'notif-ap-1', { decision: 'approved', note: `ship it ${noteMarker}` })
        assert.equal(approvedRepeat.status, 200)
        assert.deepEqual(approvedRepeat.json, approved.json)
        for (const [token, body] of [
          [human2.token, { decision: 'approved', note: `ship it ${noteMarker}` }],
          [human.token, { decision: 'approved', note: 'a different note' }],
          [human.token, { decision: 'rejected', note: `ship it ${noteMarker}` }],
          [human.token, { decision: 'rejected' }],
        ]) {
          const conflictDecision = await decideApproval(bus, token, 'notif-ap-1', body)
          assert.equal(conflictDecision.status, 409)
          assert.equal(conflictDecision.json.error.code, 'approval_not_pending')
        }
        const agentDecide = await decideApproval(bus, agent.token, 'notif-ap-1', { decision: 'approved', note: `ship it ${noteMarker}` })
        assert.equal(agentDecide.status, 403)
        assert.equal(agentDecide.json.error.code, 'forbidden_role')
        const dlpDecide = await decideApproval(bus, human.token, 'notif-ap-1', { decision: 'rejected', note: `leak ${CANARY}` })
        assert.equal(dlpDecide.status, 422)
        await sleep(130)
        assert.deepEqual(clients.map((client) => client.received.length), countsAfterApprove, 'replays/conflicts/403/DLP must not broadcast')

        // Second approval: rejected by another human.
        const ap2 = await makeApproval('notif-ap-2', 2)
        const rejected = await decideApproval(bus, human2.token, 'notif-ap-2', { decision: 'rejected', note: `rejected ${noteMarker}` })
        assert.equal(rejected.status, 200)
        assert.equal(rejected.json.status, 'rejected')
        for (const client of clients) assert.deepEqual(await takeApprovalFrame(client, 'notif-ap-2', 'rejected'), frameFor(rejected.json))
        expectedSequence.push(['rejected', 'notif-ap-2', 'rejected', 1])
        const rejectedRepeat = await decideApproval(bus, human2.token, 'notif-ap-2', { decision: 'rejected', note: `rejected ${noteMarker}` })
        assert.equal(rejectedRepeat.status, 200)
        assert.deepEqual(rejectedRepeat.json, rejected.json)
        await sleep(100)
        assert.equal(alice.received.length, 4, 'duplicate/idempotent replies add no notification')

        // Third approval: cancelled by the requesting agent; repeat and conflict emit nothing.
        const ap3 = await makeApproval('notif-ap-3', 3)
        const cancelledByAgent = await cancelApproval(bus, agent.token, 'notif-ap-3', { reason: `no longer needed ${reasonMarker}` })
        assert.equal(cancelledByAgent.status, 200)
        assert.equal(cancelledByAgent.json.status, 'cancelled')
        for (const client of clients) assert.deepEqual(await takeApprovalFrame(client, 'notif-ap-3', 'cancelled'), frameFor(cancelledByAgent.json))
        expectedSequence.push(['cancelled', 'notif-ap-3', 'cancelled', 1])
        const countsAfterCancel = clients.map((client) => client.received.length)
        const cancelRepeat = await cancelApproval(bus, agent.token, 'notif-ap-3', { reason: 'ignored on repeat' })
        assert.equal(cancelRepeat.status, 200)
        assert.deepEqual(cancelRepeat.json, cancelledByAgent.json)
        for (const [token, body] of [[human.token, { reason: 'conflict' }], [human2.token, {}], [agent2.token, { reason: 'other agent' }]]) {
          const conflictCancel = await cancelApproval(bus, token, 'notif-ap-3', body)
          assert.ok([409, 403].includes(conflictCancel.status))
        }
        await sleep(120)
        assert.deepEqual(clients.map((client) => client.received.length), countsAfterCancel, 'cancel repeats/conflicts/forbidden attempts must not broadcast')

        // Fourth approval: cancelled by a human without a reason.
        const ap4 = await makeApproval('notif-ap-4', 4)
        const cancelledByHuman = await cancelApproval(bus, human.token, 'notif-ap-4')
        assert.equal(cancelledByHuman.status, 200)
        for (const client of clients) assert.deepEqual(await takeApprovalFrame(client, 'notif-ap-4', 'cancelled'), frameFor(cancelledByHuman.json))
        expectedSequence.push(['cancelled', 'notif-ap-4', 'cancelled', 1])

        // Same complete ordered sequence on every connection; no wake/response anywhere; no duplicate frames.
        for (const client of clients) {
          const approvalFrames = client.received.filter((frame) => frame.type === 'approval')
          assert.deepEqual(approvalFrames.map((frame) => [frame.event, frame.approval_id, frame.status, frame.version]), expectedSequence)
          assert.equal(client.received.length, expectedSequence.length)
          assert.ok(client.received.every((frame) => frame.type === 'approval'), 'approval traffic must not emit wakes or responses')
          assert.deepEqual(client.received.filter((frame) => frame.type === 'approval').map((frame) => frame.approval_no), [1, 1, 2, 2, 3, 3, 4, 4])
          assert.equal(client.unmatched?.length ?? 0, 0)
        }
        assert.equal(expectedSequence.length, 8)

        // Approval traffic does not touch the message log or consume message seqs.
        const history = await getMessages(bus, agent.token, conversation)
        assert.deepEqual(history.json.items.map((item) => [item.id, item.seq]), [['notif-root', 1]])
        assert.equal(history.json.head_seq, 1)

        // No summary/action/note/reason/correlation/token canaries in any WS frame.
        for (const client of clients) {
          const bytes = JSON.stringify(client.received)
          for (const secret of [summaryMarker, actionMarker, noteMarker, reasonMarker, correlationMarker, CANARY, 'ghp_', human.token, human2.token, agent.token, agent2.token]) {
            assert.ok(!bytes.includes(secret), `approval frames leaked ${secret}`)
          }
        }

        // Logs: one metadata-only approval_event per committed transition; no bodies or tokens.
        const logs = bus.stderr()
        for (const secret of [summaryMarker, actionMarker, noteMarker, reasonMarker, correlationMarker, CANARY, 'ghp_', human.token, human2.token, agent.token, agent2.token, 'ship it', 'no longer needed']) {
          assert.ok(!logs.includes(secret), `approval logs leaked ${secret}`)
        }
        const approvalLogs = logs.split(/\r?\n/).filter((line) => line.includes('"event":"approval_event"')).map((line) => JSON.parse(line))
        assert.equal(approvalLogs.length, expectedSequence.length, 'exactly one approval_event per committed transition')
        assert.deepEqual(approvalLogs.map((entry) => [entry.approval_event, entry.approval_id, entry.approval_status, entry.version]), expectedSequence)
        assert.deepEqual(approvalLogs.map((entry) => entry.approval_no), [1, 1, 2, 2, 3, 3, 4, 4])
        for (const entry of approvalLogs) {
          assert.equal(typeof entry.ts, 'string')
          for (const forbidden of ['summary', 'action', 'note', 'reason', 'requester', 'token', 'request_id']) assert.equal(forbidden in entry, false, forbidden)
          assert.ok(!JSON.stringify(entry).includes('MARKER'))
        }
      } finally {
        await alice.close()
        await bob.close()
        await orch.close()
      }
    })
  })

  test('lazy expiry emitted by every API path broadcasts one expired frame per transition, including expired-before-decision order in one transaction', async () => {
    await withBus({ extraArgs: ['--approval-default-ttl-ms', '120', '--approval-max-ttl-ms', '60000', '--approval-sweep-ms', '0'] }, async (bus) => {
      const conversation = 'notif-lazy'
      assert.equal((await postMessage(bus, human.token, { id: 'lazy-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      const alice = await connectWs(bus, human.token)
      const orch = await connectWs(bus, agent.token)
      const clients = [alice, orch]
      try {
        const marker = 'S7_LAZY_MARKER_9e'
        const expectedSequence = []
        const consumeRequested = async (approval) => {
          for (const client of clients) assert.deepEqual(await takeApprovalFrame(client, approval.id, 'requested'), frameFor(approval))
          expectedSequence.push(['requested', approval.id, 'pending', 0])
        }
        const takeExpired = async (approvalId, expectedObject, clientsToCheck = clients) => {
          for (const client of clientsToCheck) assert.deepEqual(await takeApprovalFrame(client, approvalId, 'expired'), frameFor(expectedObject))
        }

        // A) GET single approval lazily expires it; repeating the GET adds nothing.
        const a = (await postApproval(bus, agent.token, { id: 'lz-a', conversation, thread: 'lazy-root', summary: 'lazy a', action: { a: 1 } })).json
        await consumeRequested(a)
        await sleep(200)
        const gotA = await getApproval(bus, human.token, 'lz-a')
        assert.equal(gotA.status, 200)
        assert.equal(gotA.json.status, 'expired')
        assert.equal(gotA.json.version, 1)
        await takeExpired('lz-a', gotA.json)
        expectedSequence.push(['expired', 'lz-a', 'expired', 1])
        await getApproval(bus, human.token, 'lz-a')
        await getApproval(bus, agent.token, 'lz-a')
        await sleep(70)

        // B) decide on a due approval: expiry is committed and broadcast, then the caller gets 409 approval_expired.
        const b = (await postApproval(bus, agent.token, { id: 'lz-b', conversation, thread: 'lazy-root', summary: 'lazy b', action: { b: 1 } })).json
        await consumeRequested(b)
        await sleep(200)
        const decideB = await decideApproval(bus, human.token, 'lz-b', { decision: 'approved', note: `too late ${marker}` })
        assert.equal(decideB.status, 409)
        assert.equal(decideB.json.error.code, 'approval_expired')
        const expiredB = (await getApproval(bus, human.token, 'lz-b')).json
        assert.equal(expiredB.status, 'expired')
        assert.equal(expiredB.version, 1)
        assert.equal(expiredB.decided_by, null)
        await takeExpired('lz-b', expiredB)
        expectedSequence.push(['expired', 'lz-b', 'expired', 1])
        // repeated decide (still due/expired) is 409 approval_expired and broadcasts nothing new
        const decideB2 = await decideApproval(bus, human.token, 'lz-b', { decision: 'approved' })
        assert.equal(decideB2.status, 409)
        assert.equal(decideB2.json.error.code, 'approval_expired')
        assert.equal(approvalAuditCount(bus, 'lz-b', 'approval.expired'), 1)
        assert.equal(approvalAuditCount(bus, 'lz-b', 'approval.decided'), 0)
        await sleep(70)

        // C) cancel on a due approval: lazily expires (broadcast) then 409 approval_not_pending; no cancelled frame.
        const c = (await postApproval(bus, agent.token, { id: 'lz-c', conversation, thread: 'lazy-root', summary: 'lazy c', action: { c: 1 } })).json
        await consumeRequested(c)
        await sleep(200)
        const cancelC = await cancelApproval(bus, human.token, 'lz-c')
        assert.equal(cancelC.status, 409)
        assert.equal(cancelC.json.error.code, 'approval_not_pending')
        const expiredC = (await getApproval(bus, human.token, 'lz-c')).json
        assert.equal(expiredC.status, 'expired')
        assert.equal(expiredC.version, 1)
        assert.equal(expiredC.cancelled_by, null)
        await takeExpired('lz-c', expiredC)
        expectedSequence.push(['expired', 'lz-c', 'expired', 1])
        assert.equal(approvalAuditCount(bus, 'lz-c', 'approval.expired'), 1)
        assert.equal(approvalAuditCount(bus, 'lz-c', 'approval.cancelled'), 0)
        await sleep(70)

        // D) list lazily expires lz-d; repeating the list adds nothing.
        const d = (await postApproval(bus, agent.token, { id: 'lz-d', conversation, thread: 'lazy-root', summary: 'lazy d', action: { d: 1 } })).json
        await consumeRequested(d)
        await sleep(200)
        const listedD = await getApprovals(bus, human.token, '?status=expired')
        assert.equal(listedD.status, 200)
        assert.ok(listedD.json.items.some((item) => item.id === 'lz-d' && item.status === 'expired' && item.version === 1))
        const expiredD = listedD.json.items.find((item) => item.id === 'lz-d')
        await takeExpired('lz-d', expiredD)
        expectedSequence.push(['expired', 'lz-d', 'expired', 1])
        await getApprovals(bus, human.token)
        await sleep(70)

        // E) POST idempotent replay lazily expires the existing approval: one expired frame and NO requested frame.
        const eBody = { id: 'lz-e', conversation, thread: 'lazy-root', summary: 'lazy e', action: { e: 1 } }
        const e = (await postApproval(bus, agent.token, eBody)).json
        await consumeRequested(e)
        await sleep(200)
        const replayE = await postApproval(bus, agent.token, eBody)
        assert.equal(replayE.status, 200)
        assert.equal(replayE.json.status, 'expired')
        assert.equal(replayE.json.version, 1)
        await takeExpired('lz-e', replayE.json)
        expectedSequence.push(['expired', 'lz-e', 'expired', 1])
        const replayE2 = await postApproval(bus, agent.token, eBody)
        assert.equal(replayE2.status, 200)
        assert.deepEqual(replayE2.json, replayE.json)
        await sleep(70)

        // F) Creating a new approval lazily expires an older due one first: frames are expired lz-f, then requested lz-g.
        const f = (await postApproval(bus, agent.token, { id: 'lz-f', conversation, thread: 'lazy-root', summary: 'lazy f', action: { f: 1 } })).json
        await consumeRequested(f)
        await sleep(200)
        const gResponse = await postApproval(bus, agent.token, { id: 'lz-g', conversation, thread: 'lazy-root', summary: 'lazy g', action: { g: 1 }, ttl_seconds: 60 })
        assert.equal(gResponse.status, 200)
        const expiredF = (await getApproval(bus, human.token, 'lz-f')).json
        assert.equal(expiredF.status, 'expired')
        assert.equal(expiredF.version, 1)
        for (const client of clients) {
          assert.deepEqual(await takeApprovalFrame(client, 'lz-f', 'expired'), frameFor(expiredF))
          assert.deepEqual(await takeApprovalFrame(client, 'lz-g', 'requested'), frameFor(gResponse.json))
        }
        expectedSequence.push(['expired', 'lz-f', 'expired', 1], ['requested', 'lz-g', 'pending', 0])

        // G) decide on a live approval while another is due: one transaction emits expired lz-h, then approved lz-i (in order).
        const h = (await postApproval(bus, agent.token, { id: 'lz-h', conversation, thread: 'lazy-root', summary: 'lazy h', action: { h: 1 } })).json
        await consumeRequested(h)
        const iResponse = await postApproval(bus, agent.token, { id: 'lz-i', conversation, thread: 'lazy-root', summary: 'lazy i', action: { i: 1 }, ttl_seconds: 60 })
        await consumeRequested(iResponse.json)
        await sleep(200)
        const decidedI = await decideApproval(bus, human.token, 'lz-i', { decision: 'approved', note: `in time ${marker}` })
        assert.equal(decidedI.status, 200)
        assert.equal(decidedI.json.status, 'approved')
        assert.equal(decidedI.json.version, 1)
        const expiredH = (await getApproval(bus, human.token, 'lz-h')).json
        assert.equal(expiredH.status, 'expired')
        assert.equal(expiredH.version, 1)
        for (const client of clients) {
          assert.deepEqual(await takeApprovalFrame(client, 'lz-h', 'expired'), frameFor(expiredH))
          assert.deepEqual(await takeApprovalFrame(client, 'lz-i', 'approved'), frameFor(decidedI.json))
        }
        expectedSequence.push(['expired', 'lz-h', 'expired', 1], ['approved', 'lz-i', 'approved', 1])

        // Complete sequence on both connections, no stray/duplicate frames, and each expiry was audited exactly once.
        await sleep(120)
        for (const client of clients) {
          assert.deepEqual(client.received.filter((frame) => frame.type === 'approval').map((frame) => [frame.event, frame.approval_id, frame.status, frame.version]), expectedSequence)
          assert.equal(client.received.length, expectedSequence.length)
          assert.ok(client.received.every((frame) => frame.type === 'approval'))
          assert.equal(client.unmatched?.length ?? 0, 0)
          assert.ok(!JSON.stringify(client.received).includes(marker))
        }
        for (const id of ['lz-a', 'lz-b', 'lz-c', 'lz-d', 'lz-e', 'lz-f', 'lz-h']) {
          assert.equal(approvalAuditCount(bus, id, 'approval.expired'), 1, `${id} expiry audit count`)
        }
        assert.equal(approvalAuditCount(bus, 'lz-i', 'approval.decided'), 1)
        assert.equal(approvalAuditCount(bus, 'lz-g', 'approval.expired'), 0)
        assert.equal(expectedSequence.length, 17)
      } finally {
        await alice.close()
        await orch.close()
      }
    })
  })

  test('background sweep broadcasts one expired approval frame per due approval; repeated sweeps and later lazy reads never duplicate it', async () => {
    await withBus({ extraArgs: ['--approval-default-ttl-ms', '150', '--approval-max-ttl-ms', '60000', '--approval-sweep-ms', '50'] }, async (bus) => {
      const conversation = 'notif-sweep'
      assert.equal((await postMessage(bus, human.token, { id: 'sweep-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      const alice = await connectWs(bus, human.token)
      const orch = await connectWs(bus, agent.token)
      const clients = [alice, orch]
      try {
        const marker = 'S7_SWEEP_MARKER_7d'
        const s1 = (await postApproval(bus, agent.token, { id: 'sw-s1', conversation, thread: 'sweep-root', summary: `sweep one ${marker}`, action: { n: 1 } })).json
        const s2 = (await postApproval(bus, agent.token, { id: 'sw-s2', conversation, thread: 'sweep-root', summary: `sweep two ${marker}`, action: { n: 2 } })).json
        const s3 = (await postApproval(bus, agent.token, { id: 'sw-s3', conversation, thread: 'sweep-root', summary: 'sweep long', action: { n: 3 }, ttl_seconds: 60 })).json
        for (const approval of [s1, s2, s3]) {
          for (const client of clients) assert.deepEqual(await takeApprovalFrame(client, approval.id, 'requested'), frameFor(approval))
        }

        // No API call is made: only the background sweep can expire and announce s1/s2.
        const expiredFrames = new Map()
        for (const client of [alice, orch]) {
          const firstExpired = await takeApprovalFrame(client, 'sw-s1', 'expired', 5000)
          const secondExpired = await takeApprovalFrame(client, 'sw-s2', 'expired', 5000)
          assert.ok(firstExpired.updated_at >= s1.created_at && secondExpired.updated_at >= s2.created_at)
          assert.equal(firstExpired.version, 1)
          assert.equal(secondExpired.version, 1)
          expiredFrames.set(client, [firstExpired, secondExpired])
          const seen = client.received.filter((frame) => frame.type === 'approval' && frame.event === 'expired')
          assert.deepEqual(seen.map((frame) => frame.approval_id).sort(), ['sw-s1', 'sw-s2'])
          assert.ok(seen.every((frame) => frame.status === 'expired' && frame.version === 1 && frame.approval_no > 0))
        }
        const sw1 = (await getApproval(bus, human.token, 'sw-s1')).json
        const sw2 = (await getApproval(bus, human.token, 'sw-s2')).json
        const sw3 = (await getApproval(bus, human.token, 'sw-s3')).json
        assert.equal(sw1.status, 'expired')
        assert.equal(sw1.version, 1)
        assert.equal(sw2.status, 'expired')
        assert.equal(sw2.version, 1)
        assert.equal(sw3.status, 'pending')
        assert.equal(sw3.version, 0)
        for (const client of clients) {
          assert.deepEqual(expiredFrames.get(client)[0], frameFor(sw1))
          assert.deepEqual(expiredFrames.get(client)[1], frameFor(sw2))
        }

        // Several more sweeps plus lazy-expiring reads: no duplicate expired frames and no events for the long-TTL approval.
        await sleep(350)
        await getApprovals(bus, human.token)
        const againS1 = await decideApproval(bus, human.token, 'sw-s1', { decision: 'approved' })
        assert.equal(againS1.status, 409)
        assert.equal(againS1.json.error.code, 'approval_expired')
        const againS2 = await cancelApproval(bus, human.token, 'sw-s2')
        assert.equal(againS2.status, 409)
        assert.equal(againS2.json.error.code, 'approval_not_pending')
        await sleep(150)

        const expectedSequence = [
          ['requested', 'sw-s1', 'pending', 0],
          ['requested', 'sw-s2', 'pending', 0],
          ['requested', 'sw-s3', 'pending', 0],
          ['expired', 'sw-s1', 'expired', 1],
          ['expired', 'sw-s2', 'expired', 1],
        ]
        for (const client of clients) {
          const approvalFrames = client.received.filter((frame) => frame.type === 'approval')
          // Requested frames always come first (created before the TTL elapsed); expired frames keep approval_no order.
          assert.deepEqual(approvalFrames.slice(0, 3).map((frame) => [frame.event, frame.approval_id, frame.status, frame.version]), expectedSequence.slice(0, 3))
          assert.deepEqual(approvalFrames.slice(3).map((frame) => [frame.event, frame.approval_id, frame.status, frame.version]), expectedSequence.slice(3))
          assert.equal(approvalFrames.length, 5, 'exactly one expired frame per swept approval, ever')
          assert.equal(client.received.length, 5)
          assert.ok(client.received.every((frame) => frame.type === 'approval'))
        }
        assert.equal(approvalAuditCount(bus, 'sw-s1', 'approval.expired'), 1)
        assert.equal(approvalAuditCount(bus, 'sw-s2', 'approval.expired'), 1)
        assert.equal(approvalAuditCount(bus, 'sw-s3', 'approval.expired'), 0)
        assert.equal(approvalAuditCount(bus, 'sw-s1', 'approval.decided'), 0)
        assert.equal(approvalAuditCount(bus, 'sw-s2', 'approval.cancelled'), 0)
        assert.equal((await getApproval(bus, human.token, 'sw-s3')).json.status, 'pending')
        assert.ok(!JSON.stringify(clients.map((client) => client.received)).includes(marker))
      } finally {
        await alice.close()
        await orch.close()
      }
    })
  })

  test('WS approval_response and cancel_approval transitions broadcast the same approval frames to requester and observers, while the control response stays private', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'notif-ws-control'
      assert.equal((await postMessage(bus, human.token, { id: 'wsn-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)
      const alice = await connectWs(bus, human.token)
      const bob = await connectWs(bus, human2.token)
      const orch = await connectWs(bus, agent.token)
      try {
        const marker = 'S7_WSCTL_MARKER_6b'
        const first = (await postApproval(bus, agent.token, { id: 'wsn-ap-1', conversation, thread: 'wsn-root', summary: `ws control ${marker}`, action: { n: 1 }, ttl_seconds: 3600 })).json
        for (const client of [alice, bob, orch]) assert.deepEqual(await takeApprovalFrame(client, 'wsn-ap-1', 'requested'), frameFor(first))

        // Human decides over WS: approval frame(s) are broadcast, the response goes only to alice.
        alice.send({ type: 'approval_response', request_id: 'wsn-req-1', approval_id: 'wsn-ap-1', decision: 'approved', note: `via ws ${marker}` })
        const response1 = await alice.waitResponse('wsn-req-1')
        assert.equal(response1.ok, true)
        assert.equal(response1.result.status, 'approved')
        assert.equal(response1.result.version, 1)
        assert.deepEqual(response1.result, await getApproval(bus, human.token, 'wsn-ap-1').then((result) => result.json))
        for (const client of [alice, bob, orch]) assert.deepEqual(await takeApprovalFrame(client, 'wsn-ap-1', 'approved'), frameFor(response1.result))
        // The approval frame is emitted after COMMIT and before the requester's response; observers see no response.
        const aliceApprovedIndex = alice.received.findIndex((frame) => frame.type === 'approval' && frame.approval_id === 'wsn-ap-1' && frame.event === 'approved')
        const aliceResponseIndex = alice.received.findIndex((frame) => frame.type === 'response' && frame.request_id === 'wsn-req-1')
        assert.ok(aliceApprovedIndex !== -1 && aliceResponseIndex !== -1 && aliceApprovedIndex < aliceResponseIndex)
        assert.ok(bob.received.every((frame) => frame.type === 'approval'))
        assert.ok(orch.received.every((frame) => frame.type === 'approval'))

        // Requester agent cancels a second approval over WS: cancelled frame to all, response only to orch.
        const second = (await postApproval(bus, agent.token, { id: 'wsn-ap-2', conversation, thread: 'wsn-root', summary: `ws cancel ${marker}`, action: { n: 2 }, ttl_seconds: 3600 })).json
        for (const client of [alice, bob, orch]) assert.deepEqual(await takeApprovalFrame(client, 'wsn-ap-2', 'requested'), frameFor(second))
        orch.send({ type: 'cancel_approval', request_id: 'wsn-req-2', approval_id: 'wsn-ap-2', reason: `via ws ${marker}` })
        const response2 = await orch.waitResponse('wsn-req-2')
        assert.equal(response2.ok, true)
        assert.equal(response2.result.status, 'cancelled')
        assert.equal(response2.result.version, 1)
        for (const client of [alice, bob, orch]) assert.deepEqual(await takeApprovalFrame(client, 'wsn-ap-2', 'cancelled'), frameFor(response2.result))
        assert.ok(bob.received.every((frame) => frame.type === 'approval'), 'observer never receives control responses')
        assert.deepEqual(alice.received.filter((frame) => frame.type === 'response').map((frame) => frame.request_id), ['wsn-req-1'])
        assert.ok(alice.received.every((frame) => frame.type === 'approval' || frame.type === 'response'))
        assert.deepEqual(orch.received.filter((frame) => frame.type === 'response').map((frame) => frame.request_id), ['wsn-req-2'])
        const broadcastApprovalFrames = [alice, bob, orch].flatMap((client) => client.received.filter((frame) => frame.type === 'approval'))
        assert.equal(broadcastApprovalFrames.length, 12)
        assert.ok(!JSON.stringify(broadcastApprovalFrames).includes(marker), 'approval frames never carry summaries, notes or reasons (only the private control response carries the full approval object)')
      } finally {
        await alice.close()
        await bob.close()
        await orch.close()
      }
    })
  })

  test('busctl approvals watch: --once snapshot, live new/status-changed JSON lines, --status pending resolution, --count exit and usage errors', async () => {
    await withBus({}, async (bus) => {
      const conversation = 'notif-watch'
      const tokenFile = join(bus.dir, 'busctl-watch-human.token')
      writeFileSync(tokenFile, human.token, { mode: 0o600 })
      assert.equal((await postMessage(bus, human.token, { id: 'watch-root', conversation, kind: 'command', payload: { text: 'root' } })).status, 200)

      const seedPending = (await postApproval(bus, agent.token, { id: 'watch-seed-pending', conversation, thread: 'watch-root', summary: 'seed pending', action: { n: 1 }, ttl_seconds: 3600 })).json
      const seedApproved = (await postApproval(bus, agent.token, { id: 'watch-seed-approved', conversation, thread: 'watch-root', summary: 'seed approved', action: { n: 2 }, ttl_seconds: 3600 })).json
      assert.equal((await decideApproval(bus, human.token, 'watch-seed-approved', { decision: 'approved', note: 'already handled' })).status, 200)

      // --once: startup snapshot only (pending by default); exits 0. Approved history is not part of the pending snapshot.
      const once = await runBusctl(bus, tokenFile, ['approvals', 'watch', '--once'])
      assert.equal(once.code, 0, once.stderr)
      assert.equal(once.stderr, '')
      assert.equal(once.lines.length, 1)
      const onceItem = parseJsonLine(once.lines[0])
      assert.equal(onceItem.id, 'watch-seed-pending')
      assert.equal(onceItem.status, 'pending')
      assert.deepEqual(Object.keys(onceItem).sort(), APPROVAL_KEYS)
      assert.ok(!once.lines.join('\n').includes('watch-seed-approved'), 'default snapshot only lists pending approvals')

      // --once --status approved: startup snapshot of current approved approvals.
      const onceApproved = await runBusctl(bus, tokenFile, ['approvals', 'watch', '--once', '--status', 'approved'])
      assert.equal(onceApproved.code, 0, onceApproved.stderr)
      assert.deepEqual(onceApproved.lines.map((line) => [parseJsonLine(line).id, parseJsonLine(line).status]), [['watch-seed-approved', 'approved']])

      // Usage errors exit 2 with a stderr message and no watcher output.
      for (const args of [['approvals', 'watch', '--interval', '0'], ['approvals', 'watch', '--count', '0'], ['approvals', 'watch', '--status', 'bogus'], ['approvals', 'watch', 'positional']]) {
        const bad = await runBusctl(bus, tokenFile, args)
        assert.equal(bad.code, 2, `${args.join(' ')}: ${bad.stderr}`)
        assert.equal(bad.stdout, '')
        assert.match(bad.stderr, /busctl:/)
      }

      // Live watch, default status: initial snapshot (seedPending) prints but does NOT count toward --count.
      // Three post-startup changes follow: new pending, its approved change, seedPending cancelled → exit 0.
      const watcher = spawnBusctl(bus, tokenFile, ['approvals', 'watch', '--interval', '40', '--count', '3'])
      try {
        await watcher.waitForLine((line) => parseJsonLine(line)?.id === 'watch-seed-pending')
        assert.equal(watcher.exitInfo(), null, 'initial snapshot lines must not satisfy --count')
        const new1 = (await postApproval(bus, agent.token, { id: 'watch-new-1', conversation, thread: 'watch-root', summary: 'new pending', action: { n: 3 }, ttl_seconds: 3600 })).json
        const lineNew = await watcher.waitForLine((line) => {
          const item = parseJsonLine(line)
          return item?.id === 'watch-new-1' && item.status === 'pending'
        })
        assert.equal(parseJsonLine(lineNew).version, new1.version)
        const decidedNew = (await decideApproval(bus, human.token, 'watch-new-1', { decision: 'approved', note: 'watched decision' })).json
        const lineApproved = await watcher.waitForLine((line) => {
          const item = parseJsonLine(line)
          return item?.id === 'watch-new-1' && item.status === 'approved'
        })
        assert.equal(parseJsonLine(lineApproved).version, decidedNew.version)
        assert.equal(watcher.exitInfo(), null)
        const cancelledSeed = (await cancelApproval(bus, human.token, 'watch-seed-pending', { reason: 'watcher test cancel' })).json
        const exitInfo = await watcher.waitForExit(6000)
        assert.equal(exitInfo.code, 0, watcher.stderr())
        const liveItems = watcher.lines.map(parseJsonLine)
        assert.deepEqual(liveItems.map((item) => [item.id, item.status, item.version]), [
          ['watch-seed-pending', 'pending', 0],
          ['watch-new-1', 'pending', 0],
          ['watch-new-1', 'approved', 1],
          ['watch-seed-pending', 'cancelled', 1],
        ])
        for (const item of liveItems) assert.deepEqual(Object.keys(item).sort(), APPROVAL_KEYS)
        assert.deepEqual(liveItems[3], cancelledSeed)
        assert.equal(watcher.stderr(), '')
      } finally {
        await watcher.stop()
      }

      // --status pending: initial pending snapshot, then a new pending approval and its resolution are reported
      // (a transition out of the watched status is exactly what a waiter needs to see).
      const seedPending2 = (await postApproval(bus, agent.token, { id: 'watch-seed-pending-2', conversation, thread: 'watch-root', summary: 'seed pending two', action: { n: 4 }, ttl_seconds: 3600 })).json
      const pendingWatcher = spawnBusctl(bus, tokenFile, ['approvals', 'watch', '--interval', '40', '--count', '2', '--status', 'pending'])
      try {
        await pendingWatcher.waitForLine((line) => parseJsonLine(line)?.id === 'watch-seed-pending-2')
        assert.equal(pendingWatcher.exitInfo(), null)
        const new2 = (await postApproval(bus, agent.token, { id: 'watch-new-2', conversation, thread: 'watch-root', summary: 'new pending two', action: { n: 5 }, ttl_seconds: 3600 })).json
        const pendingLine = await pendingWatcher.waitForLine((line) => {
          const item = parseJsonLine(line)
          return item?.id === 'watch-new-2' && item.status === 'pending'
        })
        assert.equal(parseJsonLine(pendingLine).version, 0)
        assert.equal(pendingWatcher.exitInfo(), null)
        const decidedNew2 = (await decideApproval(bus, human.token, 'watch-new-2', { decision: 'rejected', note: 'watched reject' })).json
        const pendingExit = await pendingWatcher.waitForExit(6000)
        assert.equal(pendingExit.code, 0, pendingWatcher.stderr())
        const pendingItems = pendingWatcher.lines.map(parseJsonLine)
        assert.deepEqual(pendingItems.map((item) => [item.id, item.status, item.version]), [
          ['watch-seed-pending-2', 'pending', 0],
          ['watch-new-2', 'pending', 0],
          ['watch-new-2', 'rejected', 1],
        ])
        assert.deepEqual(pendingItems[2], decidedNew2)
        assert.equal(pendingItems[0].id, seedPending2.id)
        assert.equal(pendingWatcher.stderr(), '')
      } finally {
        await pendingWatcher.stop()
      }

      // Cancelled/approved historical objects are never replayed by default; the watch saw each change exactly once.
      assert.equal((await getApprovals(bus, human.token, '?limit=200')).json.items.length, 5)
    })
  })
})
