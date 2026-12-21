#!/usr/bin/env node
/**
 * Local Session Bus benchmark: starts a real bus on a temporary database and measures
 * localhost message write latency, REST -> WebSocket wake latency, concurrent writes
 * and worker-event ingestion. It is a local measurement tool, not a test.
 *
 *   node scripts/bench-local-session-bus.mjs [--messages 200] [--concurrency 8] [--per-worker 20] [--json-out report.json]
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const busBin = join(repo, 'local-session-bus', 'bin', 'bus.mjs')
const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  if (i === -1) return fallback
  const v = args[i + 1]
  return v === undefined ? fallback : v
}
const MESSAGES = Number(opt('messages', '200'))
const CONCURRENCY = Number(opt('concurrency', '8'))
const PER_WORKER = Number(opt('per-worker', '20'))
const EVENTS = Number(opt('events', '100'))
const JSON_OUT = opt('json-out', '')
if (![MESSAGES, CONCURRENCY, PER_WORKER, EVENTS].every((n) => Number.isSafeInteger(n) && n >= 0)) {
  console.error('bench: counts must be non-negative integers')
  process.exit(2)
}

const dir = mkdtempSync(join(tmpdir(), 'lsb-bench-'))
const human = { id: 'bench-human', kind: 'human', token: `bench-h-${randomBytes(12).toString('hex')}` }
const agent = { id: 'bench-agent', kind: 'agent', token: `bench-a-${randomBytes(12).toString('hex')}` }
const dbPath = join(dir, 'bus.sqlite')
const principalsPath = join(dir, 'principals.json')
const portFile = join(dir, 'port.json')
writeFileSync(principalsPath, JSON.stringify([human, agent], null, 2))
const child = spawn(process.execPath, [busBin, '--host', '127.0.0.1', '--port', '0', '--db', dbPath, '--principals', principalsPath, '--port-file', portFile], {
  cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let stdout = ''
let stderr = ''
child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
child.stdout.on('data', (d) => { stdout += d })
child.stderr.on('data', (d) => { stderr += d })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForUrl() {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`bus exited ${child.exitCode}: ${stderr}`)
    if (existsSync(portFile)) {
      try { const info = JSON.parse(readFileSync(portFile, 'utf8')); if (info.url) return info.url } catch { /* retry */ }
    }
    await sleep(25)
  }
  throw new Error(`bus did not become ready: ${stderr}`)
}
function percentiles(values) {
  if (values.length === 0) return { n: 0, mean_ms: null, p50_ms: null, p95_ms: null, p99_ms: null, max_ms: null }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
  const round = (x) => Math.round(x * 1000) / 1000
  return {
    n: sorted.length,
    mean_ms: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    p50_ms: round(at(0.5)), p95_ms: round(at(0.95)), p99_ms: round(at(0.99)), max_ms: round(sorted[sorted.length - 1]),
  }
}
async function http(method, path, token, body) {
  const started = performance.now()
  const res = await fetch(url + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: res.status, json, elapsed: performance.now() - started }
}

let url
let ws
const wakeTimes = new Map()
const pendingWakes = new Map()
function waitWake(messageId, since) {
  return new Promise((resolve, reject) => {
    const existing = wakeTimes.get(messageId)
    if (existing !== undefined) { wakeTimes.delete(messageId); resolve(existing - since); return }
    const timer = setTimeout(() => { pendingWakes.delete(messageId); reject(new Error(`no wake for ${messageId}`)) }, 5000)
    pendingWakes.set(messageId, { since, resolve: (ms) => { clearTimeout(timer); resolve(ms) } })
  })
}
try {
  const t0 = performance.now()
  url = await waitForUrl()
  const startupMs = performance.now() - t0
  const health = await http('GET', '/healthz', null)
  if (health.status !== 200) throw new Error(`healthz ${health.status}`)

  ws = new WebSocket(url.replace('http://', 'ws://') + '/v1/ws', { headers: { Authorization: `Bearer ${agent.token}` } })
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws open timeout')), 5000)
    ws.addEventListener('open', () => { clearTimeout(t); resolve() })
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws error')) })
  })
  ws.addEventListener('message', (event) => {
    let frame
    try { frame = JSON.parse(String(event.data)) } catch { return }
    if (frame.type !== 'wake') return
    const now = performance.now()
    const pending = pendingWakes.get(frame.message_id)
    if (pending) { pendingWakes.delete(frame.message_id); pending.resolve(now - pending.since) } else { wakeTimes.set(frame.message_id, now) }
  })

  // Warm-up.
  for (let i = 0; i < 10; i++) {
    await http('POST', '/v1/messages', human.token, { conversation: 'warmup', kind: 'command', payload: { text: `warmup ${i}` } })
  }
  await sleep(100)

  // 1. Sequential POST /v1/messages -> WS wake (same message).
  const httpLatencies = []
  const wakeLatencies = []
  for (let i = 0; i < MESSAGES; i++) {
    const id = `bench-${i}`
    const started = performance.now()
    const res = await http('POST', '/v1/messages', human.token, { id, conversation: 'bench', kind: 'command', payload: { text: `benchmark message ${i} ${'x'.repeat(48)}` } })
    httpLatencies.push(performance.now() - started)
    if (res.status === 200) {
      wakeLatencies.push(await waitWake(id, started))
    } else {
      throw new Error(`message write failed: ${res.status} ${JSON.stringify(res.json)}`)
    }
  }

  // 2. Concurrent writers, one conversation per worker (so seq allocation is not one global hot spot).
  const concStarted = performance.now()
  let concOk = 0
  let concFailed = 0
  const concHttp = []
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, w) => (async () => {
    for (let i = 0; i < PER_WORKER; i++) {
      const res = await http('POST', '/v1/messages', human.token, { conversation: `bench-c-${w}`, kind: 'command', payload: { text: `concurrent ${w}/${i}` } })
      concHttp.push(res.elapsed)
      if (res.status === 200) concOk += 1; else concFailed += 1
    }
  })()))
  const concElapsed = performance.now() - concStarted
  await sleep(100)

  // 3. Worker-event ingestion (agent): POST /v1/worker-events, plus wake must NOT be emitted for them.
  const eventLatencies = []
  let eventOk = 0
  for (let i = 0; i < EVENTS; i++) {
    const res = await http('POST', '/v1/worker-events', agent.token, {
      id: `bench-ev-${i}`, conversation: 'bench', thread: 'bench-0', type: 'status', payload: { phase: 'bench', i },
    })
    eventLatencies.push(res.elapsed)
    if (res.status === 200) eventOk += 1
  }
  // 4. REST polling round-trip: read one page of history.
  const page = await http('GET', '/v1/conversations/bench/messages?after_seq=0&limit=200', human.token)
  const total = MESSAGES + CONCURRENCY * PER_WORKER + 10

  const report = {
    generated_at: new Date().toISOString(),
    platform: process.platform, node: process.version, arch: process.arch,
    config: { messages: MESSAGES, concurrency: CONCURRENCY, per_worker: PER_WORKER, events: EVENTS },
    startup_to_healthz_ms: Math.round(startupMs * 1000) / 1000,
    message_post_http_ms: percentiles(httpLatencies),
    message_post_to_ws_wake_ms: percentiles(wakeLatencies),
    concurrent_writes: { writers: CONCURRENCY, per_worker: PER_WORKER, ok: concOk, failed: concFailed, elapsed_ms: Math.round(concElapsed * 1000) / 1000, throughput_per_s: Math.round((concOk / concElapsed) * 1000000) / 1000, http_ms: percentiles(concHttp) },
    worker_event_post_ms: percentiles(eventLatencies),
    worker_events_ok: eventOk,
    history_page: { status: page.status, items: page.json?.items?.length ?? null, elapsed_ms: Math.round(page.elapsed * 1000) / 1000 },
    total_messages_written: total,
  }
  console.log(JSON.stringify(report, null, 2))
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(report, null, 2) + '\n')
  process.exitCode = concFailed > 0 || eventOk !== EVENTS ? 1 : 0
} catch (error) {
  console.error(`bench failed: ${error instanceof Error ? error.message : String(error)}`)
  console.error(stderr.slice(-2000))
  process.exitCode = 1
} finally {
  try { ws?.close() } catch { /* ignore */ }
  try { child.kill() } catch { /* ignore */ }
  await sleep(250)
  try { child.kill() } catch { /* ignore */ }
  await sleep(100)
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}
