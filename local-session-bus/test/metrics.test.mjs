import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  agent,
  cancelApproval,
  decideApproval,
  getApproval,
  getApprovals,
  httpRequest,
  human,
  openSse,
  postApproval,
  postMessage,
  postWorkerEvent,
  sleep,
  startBus,
  wsConnect,
} from './helpers.mjs'

const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

async function withBus(options, fn) {
  const bus = await startBus({ entries: [human, agent], ...options })
  try {
    return await fn(bus)
  } finally {
    await bus.stop()
    bus.cleanup()
  }
}

/** Strict-enough Prometheus text 0.0.4 parser for this bus' fixed, escape-free label values. */
function parseMetrics(text) {
  assert.equal(typeof text, 'string')
  assert.ok(text.endsWith('\n'), 'metrics text must end with a newline')
  const samples = []
  const types = new Map()
  const helps = new Map()
  const lines = text.split('\n')
  assert.equal(lines[lines.length - 1], '')
  for (const line of lines.slice(0, -1)) {
    if (line === '') continue
    let match
    if ((match = /^# HELP ([a-zA-Z_:][a-zA-Z0-9_:]*) (.+)$/.exec(line))) {
      assert.ok(!helps.has(match[1]), `duplicate HELP for ${match[1]}`)
      helps.set(match[1], match[2])
      continue
    }
    if ((match = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram|summary|untyped)$/.exec(line))) {
      assert.ok(!types.has(match[1]), `duplicate TYPE for ${match[1]}`)
      types.set(match[1], match[2])
      continue
    }
    assert.ok(!line.startsWith('#'), `unexpected comment line: ${line}`)
    match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})? ([^\s]+)$/.exec(line)
    assert.ok(match, `malformed sample line: ${line}`)
    const labels = {}
    if (match[2] !== undefined) {
      for (const part of match[2].split(',')) {
        const label = /^([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"$/.exec(part)
        assert.ok(label, `malformed label: ${part}`)
        labels[label[1]] = label[2]
      }
    }
    const value = Number(match[3])
    assert.ok(Number.isFinite(value), `sample value must be a finite number: ${line}`)
    samples.push({ name: match[1], labels, value, raw: line })
  }
  for (const sample of samples) {
    assert.ok(types.has(sample.name), `TYPE missing for ${sample.name}`)
    assert.ok(helps.has(sample.name), `HELP missing for ${sample.name}`)
  }
  return { samples, types, helps, text }
}

function findSample(parsed, name, labels = {}) {
  return parsed.samples.find((sample) => sample.name === name && Object.entries(labels).every(([key, value]) => sample.labels[key] === value))
}

function valueOf(parsed, name, labels = {}) {
  const sample = findSample(parsed, name, labels)
  assert.ok(sample, `missing metric ${name} with ${JSON.stringify(labels)}`)
  return sample.value
}

function labelsOf(parsed, name) {
  return parsed.samples.filter((sample) => sample.name === name).map((sample) => sample.labels)
}

const BASE_METRICS = [
  ['local_session_bus_uptime_seconds', 'gauge'],
  ['local_session_bus_db_size_bytes', 'gauge'],
  ['local_session_bus_ws_connections', 'gauge'],
  ['local_session_bus_sse_connections', 'gauge'],
  ['local_session_bus_messages_total', 'counter'],
  ['local_session_bus_worker_events_retained', 'gauge'],
  ['local_session_bus_dead_letters_total', 'counter'],
  ['local_session_bus_approvals', 'gauge'],
  ['local_session_bus_http_requests_total', 'counter'],
]

describe('GET /metrics — observability (S5)', () => {
  test('requires Bearer, keeps Host/Origin checks, serves Prometheus text and baseline metrics without high-cardinality labels', async () => {
    await withBus({}, async (bus) => {
      // No/invalid Authorization → 401 JSON error, never metrics text.
      let response = await httpRequest(bus, { path: '/metrics' })
      assert.equal(response.status, 401)
      assert.equal(response.json.error.code, 'unauthorized')
      assert.ok(!response.text.includes('local_session_bus_'))
      assert.match(String(response.headers['www-authenticate'] ?? ''), /^Bearer/i)
      response = await httpRequest(bus, { path: '/metrics', token: 'wrong-metrics-token-0123456789' })
      assert.equal(response.status, 401)
      assert.equal(response.json.error.code, 'unauthorized')

      // Host and Origin checks still run before routing/auth.
      response = await httpRequest(bus, { path: '/metrics', token: human.token, host: 'evil.example:80' })
      assert.equal(response.status, 403)
      assert.equal(response.json.error.code, 'forbidden_host')
      response = await httpRequest(bus, { path: '/metrics', token: human.token, origin: 'http://evil.example' })
      assert.equal(response.status, 403)
      assert.equal(response.json.error.code, 'forbidden_origin')

      // GET only; method check precedes auth like every other route.
      response = await httpRequest(bus, { method: 'POST', path: '/metrics', token: human.token, body: {} })
      assert.equal(response.status, 405)
      assert.equal(response.json.error.code, 'method_not_allowed')
      assert.equal(response.headers.allow, 'GET')

      // Both principal kinds may scrape. Content-Type is exactly the Prometheus text 0.0.4 type.
      const first = await httpRequest(bus, { path: '/metrics', token: human.token })
      assert.equal(first.status, 200)
      assert.equal(first.headers['content-type'], METRICS_CONTENT_TYPE)
      assert.equal(first.headers['cache-control'], 'no-store')
      assert.equal(first.headers['x-content-type-options'], 'nosniff')
      assert.equal(first.json, undefined, 'metrics must not be JSON')
      assert.equal(Number(first.headers['content-length']), Buffer.byteLength(first.text))
      const parsed = parseMetrics(first.text)

      for (const [name, type] of BASE_METRICS) assert.equal(parsed.types.get(name), type, name)

      // Baseline: DB-derived counts are zero and every finite label combination is present.
      assert.equal(labelsOf(parsed, 'local_session_bus_messages_total').length, 6)
      for (const kind of ['command', 'status', 'result']) {
        for (const fromType of ['human', 'agent']) {
          assert.equal(valueOf(parsed, 'local_session_bus_messages_total', { kind, from_type: fromType }), 0)
        }
      }
      assert.equal(labelsOf(parsed, 'local_session_bus_approvals').length, 5)
      for (const status of ['pending', 'approved', 'rejected', 'expired', 'cancelled']) {
        assert.equal(valueOf(parsed, 'local_session_bus_approvals', { status }), 0)
      }
      assert.equal(valueOf(parsed, 'local_session_bus_worker_events_retained'), 0)
      assert.equal(valueOf(parsed, 'local_session_bus_dead_letters_total'), 0)
      assert.equal(valueOf(parsed, 'local_session_bus_ws_connections'), 0)
      assert.equal(valueOf(parsed, 'local_session_bus_sse_connections'), 0)
      assert.ok(valueOf(parsed, 'local_session_bus_db_size_bytes') > 0)
      const firstUptime = valueOf(parsed, 'local_session_bus_uptime_seconds')
      assert.ok(firstUptime >= 0 && firstUptime < 60)

      // Request counter: finite route/method/status labels; this scrape is counted only after it is rendered.
      assert.deepEqual(labelsOf(parsed, 'local_session_bus_http_requests_total').map((labels) => Object.keys(labels).sort()), Array(labelsOf(parsed, 'local_session_bus_http_requests_total').length).fill(['method', 'route', 'status']))
      assert.equal(valueOf(parsed, 'local_session_bus_http_requests_total', { method: 'GET', route: '/metrics', status: '4xx' }), 2)
      assert.equal(valueOf(parsed, 'local_session_bus_http_requests_total', { method: 'POST', route: '/metrics', status: '4xx' }), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_http_requests_total', { method: 'GET', route: 'other', status: '4xx' }), 2, 'Host/Origin rejections have the finite route label other')
      assert.equal(findSample(parsed, 'local_session_bus_http_requests_total', { method: 'GET', route: '/metrics', status: '2xx' }), undefined)
      for (const sample of parsed.samples.filter((item) => item.name === 'local_session_bus_http_requests_total')) {
        assert.match(sample.labels.status, /^[1-5]xx$/)
        assert.ok(sample.labels.route === 'other' || sample.labels.route.startsWith('/'))
      }

      // Agent scrape: previous successful scrape is now counted.
      const second = await httpRequest(bus, { path: '/metrics', token: agent.token })
      assert.equal(second.status, 200)
      assert.equal(second.headers['content-type'], METRICS_CONTENT_TYPE)
      const parsedSecond = parseMetrics(second.text)
      assert.equal(valueOf(parsedSecond, 'local_session_bus_http_requests_total', { method: 'GET', route: '/metrics', status: '2xx' }), 1)
      assert.equal(valueOf(parsedSecond, 'local_session_bus_http_requests_total', { method: 'GET', route: '/metrics', status: '4xx' }), 2)

      // Uptime advances and the next scrape sees two completed /metrics 2xx requests.
      await sleep(120)
      const third = await httpRequest(bus, { path: '/metrics', token: human.token })
      assert.equal(third.status, 200)
      const parsedThird = parseMetrics(third.text)
      assert.ok(valueOf(parsedThird, 'local_session_bus_uptime_seconds') > firstUptime + 0.05)
      assert.equal(valueOf(parsedThird, 'local_session_bus_http_requests_total', { method: 'GET', route: '/metrics', status: '2xx' }), 2)

      // No secrets or principal ids ever appear in metrics text.
      for (const text of [first.text, second.text, third.text]) {
        for (const secret of [human.token, agent.token, human.id, agent.id, 'Bearer']) assert.ok(!text.includes(secret), `metrics leaked ${secret}`)
      }
      // Bounded series count (no per-request/per-actor/per-id labels).
      assert.ok(parsed.samples.length < 80, `unexpected series growth: ${parsed.samples.length}`)
    })
  })

  test('DB aggregates, WS/SSE gauges and request counters track operations; bodies, ids, tokens and canaries never become labels', async () => {
    await withBus({ extraArgs: ['--approval-default-ttl-ms', '3600000', '--approval-max-ttl-ms', '3600000', '--approval-sweep-ms', '0'] }, async (bus) => {
      const conversation = 'conv-metrics-7f3a'
      const deadConversation = 'conv-metrics-dead-7f3a'
      const marker = 'METRICS_BODY_CANARY_7f3a'
      const canary = 'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00'

      // Messages: human command ×2, agent status ×1, agent result ×1. All bodies contain a canary marker.
      const root1 = await postMessage(bus, human.token, { id: 'mm-root-1', conversation, kind: 'command', payload: { text: `root body ${marker}` } })
      assert.equal(root1.status, 200)
      assert.equal((await postMessage(bus, human.token, { id: 'mm-root-2', conversation, kind: 'command', payload: { text: `second root ${marker}` } })).status, 200)
      assert.equal((await postMessage(bus, agent.token, { id: 'mm-status-1', conversation, thread: 'mm-root-1', kind: 'status', payload: { text: `status ${marker}` } })).status, 200)
      assert.equal((await postMessage(bus, agent.token, { id: 'mm-result-1', conversation, thread: 'mm-root-1', kind: 'result', payload: { text: `result ${marker}` } })).status, 200)

      // Worker events retained ×2.
      assert.equal((await postWorkerEvent(bus, agent.token, { id: 'ev-m-1', conversation, thread: 'mm-root-1', type: 'status', payload: { text: `event one ${marker}` } })).status, 200)
      assert.equal((await postWorkerEvent(bus, agent.token, { id: 'ev-m-2', conversation, thread: 'mm-root-1', type: 'done', payload: { text: `event two ${marker}` } })).status, 200)

      // Unknown kind → one dead letter (202, still a 2xx POST /v1/messages).
      const dead = await postMessage(bus, human.token, { id: 'mm-dl-1', conversation: deadConversation, kind: 'future-kind-metrics', payload: { text: `dead ${marker}` } })
      assert.equal(dead.status, 202)

      // Approvals: 1 pending, 1 approved, 1 rejected, 1 cancelled, 0 expired.
      for (const id of ['ap-m-1', 'ap-m-2', 'ap-m-3', 'ap-m-4']) {
        const created = await postApproval(bus, agent.token, { id, conversation, thread: 'mm-root-1', summary: `Deploy ${marker}`, action: { note: marker, number: 7 } })
        assert.equal(created.status, 200, created.text)
      }
      // Four DLP-rejected approval requests (credential-shaped action value): 422, nothing stored, counted as same-route 4xx.
      for (let index = 0; index < 4; index++) {
        const rejectedDlp = await postApproval(bus, agent.token, { id: `ap-m-dlp-${index}`, conversation, thread: 'mm-root-1', summary: `Deploy ${marker}`, action: { tokenish: canary } })
        assert.equal(rejectedDlp.status, 422)
        assert.equal(rejectedDlp.json.error.code, 'dlp_rejected')
      }
      const approved = await decideApproval(bus, human.token, 'ap-m-1', { decision: 'approved', note: `approved ${marker}` })
      assert.equal(approved.status, 200)
      const rejected = await decideApproval(bus, human.token, 'ap-m-2', { decision: 'rejected', note: `rejected ${marker}` })
      assert.equal(rejected.status, 200)
      const cancelled = await cancelApproval(bus, agent.token, 'ap-m-3', { reason: `cancelled ${marker}` })
      assert.equal(cancelled.status, 200)

      // Live WS and SSE connections are reflected in the gauges.
      const ws = await wsConnect(bus, { token: human.token })
      assert.equal(ws.opened, true)
      const sse = await openSse(bus, { token: human.token, query: `?conversation_id=${conversation}&after_event=0` })
      assert.equal(sse.opened, true)

      // First scrape: prior 4 DLP-rejected approval posts are counted as 4xx on the same finite route.
      const first = await httpRequest(bus, { path: '/metrics', token: agent.token })
      assert.equal(first.status, 200)
      const parsed = parseMetrics(first.text)
      assert.equal(valueOf(parsed, 'local_session_bus_ws_connections'), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_sse_connections'), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_messages_total', { kind: 'command', from_type: 'human' }), 2)
      assert.equal(valueOf(parsed, 'local_session_bus_messages_total', { kind: 'command', from_type: 'agent' }), 0)
      assert.equal(valueOf(parsed, 'local_session_bus_messages_total', { kind: 'status', from_type: 'agent' }), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_messages_total', { kind: 'status', from_type: 'human' }), 0)
      assert.equal(valueOf(parsed, 'local_session_bus_messages_total', { kind: 'result', from_type: 'agent' }), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_messages_total', { kind: 'result', from_type: 'human' }), 0)
      assert.equal(valueOf(parsed, 'local_session_bus_worker_events_retained'), 2)
      assert.equal(valueOf(parsed, 'local_session_bus_dead_letters_total'), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_approvals', { status: 'pending' }), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_approvals', { status: 'approved' }), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_approvals', { status: 'rejected' }), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_approvals', { status: 'cancelled' }), 1)
      assert.equal(valueOf(parsed, 'local_session_bus_approvals', { status: 'expired' }), 0)
      assert.ok(valueOf(parsed, 'local_session_bus_db_size_bytes') > 0)

      const req = (method, route, status) => valueOf(parsed, 'local_session_bus_http_requests_total', { method, route, status })
      assert.equal(req('POST', '/v1/messages', '2xx'), 5, '4 messages + 1 dead-letter capture (both POST /v1/messages 2xx)')
      assert.equal(req('POST', '/v1/worker-events', '2xx'), 2)
      assert.equal(req('POST', '/v1/approvals', '2xx'), 4)
      assert.equal(req('POST', '/v1/approvals', '4xx'), 4, 'four DLP-rejected approval requests')
      assert.equal(req('POST', '/v1/approvals/:id/decide', '2xx'), 2)
      assert.equal(req('POST', '/v1/approvals/:id/cancel', '2xx'), 1)
      assert.equal(req('GET', '/v1/events', '2xx'), 1, 'SSE handshake counts once; closing does not add a request')
      assert.equal(findSample(parsed, 'local_session_bus_http_requests_total', { method: 'GET', route: '/metrics', status: '2xx' }), undefined)

      // Drive more error/success classes through finite route methods; unknown methods fold to OTHER.
      const forbidden = await postApproval(bus, human.token, { id: 'ap-m-human', conversation, thread: 'mm-root-1', summary: 'humans cannot request' })
      assert.equal(forbidden.status, 403)
      assert.equal((await getApproval(bus, human.token, 'ap-m-missing')).status, 404)
      assert.equal((await getApprovals(bus, human.token, '?status=bogus')).status, 400)
      // A known-but-wrong HTTP method on a known route is counted under that method and route.
      const wrongMethod = await httpRequest(bus, { method: 'PATCH', path: '/healthz' })
      assert.equal(wrongMethod.status, 405)

      const second = await httpRequest(bus, { path: '/metrics', token: human.token })
      assert.equal(second.status, 200)
      const parsedSecond = parseMetrics(second.text)
      const req2 = (method, route, status) => valueOf(parsedSecond, 'local_session_bus_http_requests_total', { method, route, status })
      assert.equal(req2('GET', '/metrics', '2xx'), 1)
      assert.equal(req2('POST', '/v1/approvals', '4xx'), 5)
      assert.equal(req2('GET', '/v1/approvals/:id', '4xx'), 1)
      assert.equal(req2('GET', '/v1/approvals', '4xx'), 1)
      assert.equal(req2('PATCH', '/healthz', '4xx'), 1)
      assert.equal(valueOf(parsedSecond, 'local_session_bus_ws_connections'), 1)
      assert.equal(valueOf(parsedSecond, 'local_session_bus_sse_connections'), 1)

      // Close both live connections: gauges fall back to 0; a new message bumps both DB and request counters.
      await ws.close()
      await sse.close()
      await sleep(120)
      assert.equal((await postMessage(bus, human.token, { id: 'mm-root-3', conversation, kind: 'command', payload: { text: `after close ${marker}` } })).status, 200)
      const third = await httpRequest(bus, { path: '/metrics', token: agent.token })
      assert.equal(third.status, 200)
      const parsedThird = parseMetrics(third.text)
      assert.equal(valueOf(parsedThird, 'local_session_bus_ws_connections'), 0)
      assert.equal(valueOf(parsedThird, 'local_session_bus_sse_connections'), 0)
      assert.equal(valueOf(parsedThird, 'local_session_bus_messages_total', { kind: 'command', from_type: 'human' }), 3)
      assert.equal(valueOf(parsedThird, 'local_session_bus_http_requests_total', { method: 'POST', route: '/v1/messages', status: '2xx' }), 6)
      assert.equal(valueOf(parsedThird, 'local_session_bus_http_requests_total', { method: 'GET', route: '/metrics', status: '2xx' }), 2)

      // Label cardinality is bounded to fixed routes, enum values, methods and status classes.
      const expectedRoutes = ['/healthz', '/metrics', '/v1/approvals', '/v1/approvals/:id', '/v1/approvals/:id/cancel', '/v1/approvals/:id/decide', '/v1/events', '/v1/messages', '/v1/worker-events']
      for (const current of [parsed, parsedSecond, parsedThird]) {
        const requests = current.samples.filter((sample) => sample.name === 'local_session_bus_http_requests_total')
        for (const sample of requests) {
          assert.deepEqual(Object.keys(sample.labels).sort(), ['method', 'route', 'status'])
          assert.match(sample.labels.status, /^[1-5]xx$/)
          assert.ok(expectedRoutes.includes(sample.labels.route), `unexpected route label ${sample.labels.route}`)
          assert.ok(['GET', 'POST', 'PATCH', 'OTHER'].includes(sample.labels.method), `unexpected method label ${sample.labels.method}`)
        }
        for (const sample of current.samples.filter((item) => item.name === 'local_session_bus_messages_total')) {
          assert.deepEqual(Object.keys(sample.labels).sort(), ['from_type', 'kind'])
        }
        for (const sample of current.samples.filter((item) => item.name === 'local_session_bus_approvals')) {
          assert.deepEqual(Object.keys(sample.labels), ['status'])
        }
      }

      // No bodies, secret canary, tokens, principal ids, conversation/thread/message/approval/event ids in metrics text.
      const allText = `${first.text}\n${second.text}\n${third.text}`
      for (const secret of [marker, canary, 'ghp_', human.token, agent.token, human.id, agent.id, conversation, deadConversation, 'mm-root-1', 'mm-status-1', 'mm-dl-1', 'ev-m-1', 'ap-m-1', 'future-kind-metrics']) {
        assert.ok(!allText.includes(secret), `metrics leaked ${secret}`)
      }
      assert.ok(parsedThird.samples.length < 100, `unexpected series growth: ${parsedThird.samples.length}`)
    })
  })
})
