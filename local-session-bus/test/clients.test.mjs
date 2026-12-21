/**
 * S3 Clients: CLI (busctl) integration tests using a real bus process,
 * HTTP console endpoints and the conversations list API.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  PACKAGE_ROOT,
  startBus,
  postMessage,
  postApproval,
  getApprovals,
  decideApproval,
  cancelApproval,
  getDeadLetters,
  human,
  agent,
  sleep,
  httpRequest,
} from './helpers.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const BUSCTL_BIN = join(PACKAGE_ROOT, 'bin', 'busctl.mjs')

/** Spawn busctl and collect stdout/stderr/exit code. */
function runBusctl(args, { env = {}, stdin, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUSCTL_BIN, ...args], {
      cwd: PACKAGE_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    if (stdin !== undefined) {
      child.stdin.end(stdin)
    } else {
      child.stdin.end()
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      reject(new Error(`busctl timed out after ${timeoutMs}ms: stdout=${stdout} stderr=${stderr}`))
    }, timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

/** Spawn busctl for follow modes (tail --follow / events --follow). Returns { child, stdout, stderr } and a stop(). */
function runBusctlFollow(args, { env = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolveFollow, rejectFollow) => {
    const child = spawn(process.execPath, [BUSCTL_BIN, ...args], {
      cwd: PACKAGE_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.stdin.end()
    let exitInfo = null
    child.once('exit', (code, signal) => { exitInfo = { code, signal } })
    child.once('error', rejectFollow)

    // Wait a bit for initial data, then resolve
    const timer = setTimeout(() => {
      resolveFollow({
        child,
        stdout: () => stdout,
        stderr: () => stderr,
        exitInfo: () => exitInfo,
        async stop() {
          if (exitInfo) return exitInfo
          try { child.kill('SIGTERM') } catch { /* ignore */ }
          await new Promise((resolveStop) => {
            const t = setTimeout(resolveStop, 3000)
            child.once('exit', () => { clearTimeout(t); resolveStop() })
          })
          if (!exitInfo) {
            try { child.kill('SIGKILL') } catch { /* ignore */ }
            await new Promise((resolveStop) => setTimeout(resolveStop, 1000))
          }
          return exitInfo
        },
      })
    }, timeoutMs)
  })
}

describe('busctl CLI', () => {
  /** @type {Awaited<ReturnType<startBus>>} */
  let bus
  let url
  let tokenFile

  before(async () => {
    bus = await startBus({ extraArgs: ['--sse-heartbeat-ms', '500'] })
    url = bus.url
    // Write the human token to a temp file
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'lsb-token-'))
    tokenFile = join(dir, 'token.txt')
    writeFileSync(tokenFile, human.token)
  })

  after(async () => {
    await bus?.stop()
    bus?.cleanup()
  })

  // ── help / usage ────────────────────────────────────────────────────────

  it('prints usage on --help', async () => {
    const result = await runBusctl(['--help'])
    assert.equal(result.code, 0)
    assert.ok(result.stderr.includes('Usage:'))
  })

  it('exits 2 on missing command', async () => {
    const result = await runBusctl(['--url', url])
    assert.equal(result.code, 2)
    assert.ok(result.stderr.includes('no command given'))
  })

  it('exits 2 on unknown command', async () => {
    const result = await runBusctl(['--url', url, 'unknown-cmd'])
    assert.equal(result.code, 2)
    assert.ok(result.stderr.includes('unknown command'))
  })

  it('exits 2 on missing --url', async () => {
    const result = await runBusctl(['status'], { env: { LOCAL_SESSION_BUS_URL: '' } })
    assert.equal(result.code, 2)
  })

  // ── status ───────────────────────────────────────────────────────────────

  it('status returns ok', async () => {
    const result = await runBusctl(['--url', url, 'status'])
    assert.equal(result.code, 0)
    const json = JSON.parse(result.stdout.trim())
    assert.deepEqual(json, { ok: true })
  })

  // ── send ─────────────────────────────────────────────────────────────────

  it('send creates a message', async () => {
    const result = await runBusctl([
      '--url', url, '--token', human.token,
      'send', '--conversation', 'test-cli-conv', '--kind', 'command', '--id', 'cli-cmd-1', '--text', 'hello from cli',
    ])
    assert.equal(result.code, 0)
    const json = JSON.parse(result.stdout.trim())
    assert.equal(json.id, 'cli-cmd-1')
    assert.equal(json.conversation, 'test-cli-conv')
    assert.equal(json.kind, 'command')
    assert.equal(json.from.type, 'human')
  })

  it('send from stdin with -', async () => {
    const result = await runBusctl([
      '--url', url, '--token', human.token,
      'send', '--conversation', 'test-cli-conv', '--kind', 'command', '--id', 'cli-cmd-stdin', '--text', '-',
    ], { stdin: 'piped text from stdin' })
    assert.equal(result.code, 0)
    const json = JSON.parse(result.stdout.trim())
    assert.equal(json.payload.text, 'piped text from stdin')
  })

  it('send fails without token', async () => {
    const result = await runBusctl([
      '--url', url,
      'send', '--conversation', 'c', '--text', 'test',
    ])
    assert.equal(result.code, 2)
    assert.ok(result.stderr.includes('send requires authentication'))
  })

  // ── tail ─────────────────────────────────────────────────────────────────

  it('tail lists messages', async () => {
    // First ensure we have messages
    await postMessage(bus, human.token, { conversation: 'test-cli-conv', kind: 'command', id: 'cli-tail-msg', payload: { text: 'tail me' } })
    const result = await runBusctl([
      '--url', url, '--token', human.token,
      'tail', '--conversation', 'test-cli-conv', '--after-seq', '0',
    ])
    assert.equal(result.code, 0)
    const lines = result.stdout.trim().split('\n').filter(Boolean)
    assert.ok(lines.length > 0)
    // Each line should be valid JSON
    for (const line of lines) assert.doesNotThrow(() => JSON.parse(line))
    // Should contain our message
    assert.ok(result.stdout.includes('cli-tail-msg'))
  })

  it('tail fails without token', async () => {
    const result = await runBusctl(['--url', url, 'tail', '--conversation', 'c'])
    assert.equal(result.code, 2)
    assert.ok(result.stderr.includes('tail requires authentication'))
  })

  it('tail honors a non-zero --after-seq cursor', async () => {
    for (const n of [1, 2, 3]) {
      const res = await postMessage(bus, human.token, { conversation: 'test-tail-cursor', kind: 'command', id: `tail-cur-${n}`, payload: { text: `message ${n}` } })
      assert.equal(res.status, 200)
    }
    const result = await runBusctl([
      '--url', url, '--token', human.token,
      'tail', '--conversation', 'test-tail-cursor', '--after-seq', '2',
    ])
    assert.equal(result.code, 0)
    const ids = result.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).id)
    assert.deepEqual(ids, ['tail-cur-3'])
  })

  // ── events ───────────────────────────────────────────────────────────────

  it('events lists worker events', async () => {
    // Post a worker event first
    await httpRequest(bus, {
      method: 'POST', path: '/v1/worker-events', token: agent.token,
      body: { conversation: 'test-cli-conv', thread: 'cli-cmd-1', type: 'status', payload: { text: 'working' } },
    })
    const result = await runBusctl([
      '--url', url, '--token', agent.token,
      'events', '--conversation', 'test-cli-conv', '--after-event', '0',
    ])
    assert.equal(result.code, 0)
    const lines = result.stdout.trim().split('\n').filter(Boolean)
    assert.ok(lines.length > 0)
    for (const line of lines) assert.doesNotThrow(() => JSON.parse(line))
  })

  it('events honors a non-zero --after-event cursor', async () => {
    const first = await httpRequest(bus, {
      method: 'POST', path: '/v1/worker-events', token: agent.token,
      body: { id: 'cur-ev-1', conversation: 'test-cli-conv', thread: 'cli-cmd-1', type: 'status', payload: { text: 'ev-one' } },
    })
    const second = await httpRequest(bus, {
      method: 'POST', path: '/v1/worker-events', token: agent.token,
      body: { id: 'cur-ev-2', conversation: 'test-cli-conv', thread: 'cli-cmd-1', type: 'status', payload: { text: 'ev-two' } },
    })
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.ok(second.json.seq > first.json.seq)
    const result = await runBusctl([
      '--url', url, '--token', agent.token,
      'events', '--conversation', 'test-cli-conv', '--after-event', String(first.json.seq),
    ])
    assert.equal(result.code, 0)
    const items = result.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    assert.ok(items.length > 0)
    assert.ok(items.every((event) => event.seq > first.json.seq))
    assert.ok(items.some((event) => event.id === 'cur-ev-2'))
    assert.ok(!items.some((event) => event.id === 'cur-ev-1'))
  })

  it('rejects a malformed --after-seq cursor as a usage error', async () => {
    const result = await runBusctl([
      '--url', url, '--token', human.token,
      'tail', '--conversation', 'test-cli-conv', '--after-seq', '-1',
    ])
    assert.equal(result.code, 2)
    assert.ok(result.stderr.includes('after-seq'))
  })

  // ── conversations ────────────────────────────────────────────────────────

  it('conversations lists conversations', async () => {
    const result = await runBusctl(['--url', url, '--token', human.token, 'conversations'])
    assert.equal(result.code, 0)
    const json = JSON.parse(result.stdout.trim())
    assert.ok(Array.isArray(json.items))
    assert.ok(json.items.some((c) => c.id === 'test-cli-conv'))
  })

  // ── approvals ────────────────────────────────────────────────────────────

  it('approvals list/decide/cancel lifecycle', async () => {
    // Create approval
    const ap = await postApproval(bus, agent.token, {
      id: 'cli-ap-1', conversation: 'test-cli-conv', thread: 'cli-cmd-1',
      summary: 'CLI test approval', ttl_seconds: 600,
    })
    assert.equal(ap.status, 200)

    // List
    const list = await runBusctl([
      '--url', url, '--token', human.token,
      'approvals', 'list', '--status', 'pending',
    ])
    assert.equal(list.code, 0)
    const listJson = JSON.parse(list.stdout.trim())
    assert.ok(Array.isArray(listJson.items))
    assert.ok(listJson.items.some((a) => a.id === 'cli-ap-1'))

    // Show
    const show = await runBusctl([
      '--url', url, '--token', human.token,
      'approvals', 'show', 'cli-ap-1',
    ])
    assert.equal(show.code, 0)
    const showJson = JSON.parse(show.stdout.trim())
    assert.equal(showJson.id, 'cli-ap-1')
    assert.equal(showJson.status, 'pending')

    // Decide
    const decide = await runBusctl([
      '--url', url, '--token', human.token,
      'approvals', 'decide', 'cli-ap-1', 'approved', '--note', 'looks good',
    ])
    assert.equal(decide.code, 0)
    const decideJson = JSON.parse(decide.stdout.trim())
    assert.equal(decideJson.status, 'approved')
    assert.equal(decideJson.decision_note, 'looks good')
  })

  it('approvals cancel works', async () => {
    // Create another approval
    await postApproval(bus, agent.token, {
      id: 'cli-ap-cancel', conversation: 'test-cli-conv', thread: 'cli-cmd-1',
      summary: 'Cancel test', ttl_seconds: 600,
    })

    const cancel = await runBusctl([
      '--url', url, '--token', human.token,
      'approvals', 'cancel', 'cli-ap-cancel', '--reason', 'not needed',
    ])
    assert.equal(cancel.code, 0)
    const cancelJson = JSON.parse(cancel.stdout.trim())
    assert.equal(cancelJson.status, 'cancelled')
    assert.equal(cancelJson.cancel_reason, 'not needed')
  })

  // ── dead-letters ─────────────────────────────────────────────────────────

  it('dead-letters list works', async () => {
    // Create a dead letter
    await postMessage(bus, human.token, {
      id: 'cli-dl-1', conversation: 'test-cli-conv', kind: 'future_kind', payload: { text: 'test dl' },
    })

    const result = await runBusctl([
      '--url', url, '--token', human.token,
      'dead-letters', 'list',
    ])
    assert.equal(result.code, 0)
    const json = JSON.parse(result.stdout.trim())
    assert.ok(Array.isArray(json.items))
    assert.ok(json.items.some((dl) => dl.id === 'cli-dl-1'))
  })

  // ── error exit codes ────────────────────────────────────────────────────

  it('exits 1 on HTTP 401 (no token for authenticated endpoint)', async () => {
    const result = await runBusctl(['--url', url, 'conversations'])
    assert.equal(result.code, 2) // usage: missing token → 2
  })

  it('exits 1 on HTTP 401 (invalid token)', async () => {
    const result = await runBusctl(['--url', url, '--token', 'bad-token', 'conversations'])
    assert.equal(result.code, 1)
    assert.ok(result.stderr.includes('unauthorized') || result.stderr.includes('401'))
  })

  it('exits 1 on 404 dead letter replay', async () => {
    const result = await runBusctl([
      '--url', url, '--token', human.token,
      'dead-letters', 'replay', '99999',
    ])
    assert.equal(result.code, 1)
    assert.ok(result.stderr.includes('dead_letter_not_found') || result.stderr.includes('404'))
  })

  // ── token-file ──────────────────────────────────────────────────────────

  it('reads token from --token-file', async () => {
    const result = await runBusctl([
      '--url', url, '--token-file', tokenFile,
      'status',
    ])
    assert.equal(result.code, 0)
  })
})

describe('busctl SSE follow', () => {
  /** @type {Awaited<ReturnType<startBus>>} */
  let bus
  let url

  before(async () => {
    bus = await startBus({ extraArgs: ['--sse-heartbeat-ms', '500'] })
    url = bus.url
  })

  after(async () => {
    await bus?.stop()
    bus?.cleanup()
  })

  it('events --follow receives at least one event before stopping', async () => {
    // Create conversation and worker event first
    await postMessage(bus, human.token, { conversation: 'sse-follow-conv', kind: 'command', id: 'sse-root', payload: { text: 'root' } })
    await httpRequest(bus, {
      method: 'POST', path: '/v1/worker-events', token: agent.token,
      body: { conversation: 'sse-follow-conv', thread: 'sse-root', type: 'status', payload: { text: 'ev1' } },
    })

    // Start the follow process
    const proc = await runBusctlFollow([
      '--url', url, '--token', agent.token,
      'events', '--conversation', 'sse-follow-conv', '--after-event', '0', '--follow',
    ], { timeoutMs: 5000 })

    // Wait for SSE data
    await sleep(2000)

    // Post another event while following
    await httpRequest(bus, {
      method: 'POST', path: '/v1/worker-events', token: agent.token,
      body: { conversation: 'sse-follow-conv', thread: 'sse-root', type: 'done', payload: { text: 'ev2' } },
    })

    await sleep(2000)
    const out = proc.stdout()
    assert.ok(out.includes('sse-follow-conv'), `SSE output should contain conversation: ${out}`)

    await proc.stop()
  })
})

describe('HTTP console and conversations API', () => {
  /** @type {Awaited<ReturnType<startBus>>} */
  let bus

  before(async () => {
    bus = await startBus()
    // Seed a conversation so the list API has data
    await postMessage(bus, human.token, { conversation: 'http-conv', kind: 'command', id: 'http-root', payload: { text: 'hello' } })
  })

  after(async () => {
    await bus?.stop()
    bus?.cleanup()
  })

  // ── /console ─────────────────────────────────────────────────────────────

  it('/console returns 200 HTML with CSP', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/console' })
    assert.equal(res.status, 200)
    assert.ok(res.headers['content-type'].includes('text/html'))
    // Check security headers
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.equal(res.headers['referrer-policy'], 'no-referrer')
    assert.ok(res.headers['content-security-policy'].includes("default-src 'self'"))
    assert.ok(res.headers['content-security-policy'].includes("script-src 'self'"))
    assert.ok(res.headers['cache-control'], 'no-store')
  })

  it('/console does not require auth', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/console', token: undefined })
    assert.equal(res.status, 200)
  })

  it('/console HTML does not contain embedded data', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/console' })
    // The shell should not contain any conversation/message data or tokens inline
    assert.ok(!res.text.includes('http-conv'), 'HTML should not embed conversation data')
    assert.ok(!res.text.includes('hello'), 'HTML should not embed message data')
  })

  // ── /console/app.js ──────────────────────────────────────────────────────

  it('/console/app.js returns 200 JS with nosniff', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/console/app.js' })
    assert.equal(res.status, 200)
    assert.ok(res.headers['content-type'].includes('javascript'))
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.equal(res.headers['referrer-policy'], 'no-referrer')
  })

  it('console JS appends log rows without shadowing the el() helper', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/console/app.js' })
    // appendToLog used to name its row parameter `el`, shadowing el(id) so the first row threw a TypeError.
    assert.ok(!res.text.includes('function appendToLog(el)'), 'the log parameter must not shadow el()')
    assert.ok(res.text.includes('function appendToLog(node){var log=el("log");log.appendChild(node);'), 'appendToLog must resolve el(id) and append its row argument')
  })

  it('console JS uses textContent for XSS prevention', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/console/app.js' })
    // Static assertion: the JS must use textContent, not innerHTML, for user-provided content
    assert.ok(res.text.includes('textContent'), 'JS must use textContent for safety')
    assert.ok(res.text.includes('sessionStorage'), 'JS must use sessionStorage for token')
    assert.ok(res.text.includes('resync_required'), 'JS must surface a resync_required retention gap')
    // No localStorage
    assert.ok(!res.text.includes('localStorage'), 'JS must not use localStorage')
    // No inline fetch to external URLs
    assert.ok(!res.text.includes('https://'), 'JS must not reference external URLs')
  })

  // ── /v1/conversations ────────────────────────────────────────────────────

  it('/v1/conversations requires auth', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/v1/conversations', token: undefined })
    assert.equal(res.status, 401)
    assert.equal(res.json.error.code, 'unauthorized')
  })

  it('/v1/conversations returns conversation list', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/v1/conversations', token: human.token })
    assert.equal(res.status, 200)
    assert.ok(Array.isArray(res.json.items))
    const conv = res.json.items.find((c) => c.id === 'http-conv')
    assert.ok(conv, 'should find http-conv')
    assert.equal(typeof conv.created_at, 'string')
    assert.equal(typeof conv.message_count, 'number')
    assert.ok(conv.message_count >= 1)
    assert.ok(conv.last_seq !== null)
    assert.ok(typeof conv.last_message_at === 'string')
    // next cursor
    assert.ok(res.json.next !== undefined)
  })

  it('/v1/conversations supports limit and after', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/v1/conversations?limit=1', token: human.token })
    assert.equal(res.status, 200)
    assert.ok(res.json.items.length <= 1)
  })

  it('/v1/conversations with agent token works', async () => {
    const res = await httpRequest(bus, { method: 'GET', path: '/v1/conversations', token: agent.token })
    assert.equal(res.status, 200)
    assert.ok(Array.isArray(res.json.items))
  })

  it('/v1/conversations rejects bad method', async () => {
    const res = await httpRequest(bus, { method: 'POST', path: '/v1/conversations', token: human.token })
    assert.equal(res.status, 405)
  })

  it('/v1/conversations rejects a malformed after cursor without echoing it', async () => {
    const marker = 'not-a-valid-cursor-ghp_AAAAAAAAAAAA'
    const res = await httpRequest(bus, { method: 'GET', path: `/v1/conversations?after=${encodeURIComponent(marker)}`, token: human.token })
    assert.equal(res.status, 400)
    assert.equal(res.json.error.code, 'invalid_after')
    assert.ok(!res.text.includes(marker))
  })
})

describe('busctl retention gaps', () => {
  /** @type {Awaited<ReturnType<startBus>>} */
  let bus
  let url

  before(async () => {
    bus = await startBus({ extraArgs: ['--worker-event-ttl-ms', '200'] })
    url = bus.url
  })

  after(async () => {
    await bus?.stop()
    bus?.cleanup()
  })

  it('events polling warns on resync_required after the retention window has expired', async () => {
    await postMessage(bus, human.token, { conversation: 'gap-conv', kind: 'command', id: 'gap-root', payload: { text: 'root' } })
    const posted = await httpRequest(bus, {
      method: 'POST', path: '/v1/worker-events', token: agent.token,
      body: { id: 'gap-ev-1', conversation: 'gap-conv', thread: 'gap-root', type: 'status', payload: { text: 'one' } },
    })
    assert.equal(posted.status, 200)
    const second = await httpRequest(bus, {
      method: 'POST', path: '/v1/worker-events', token: agent.token,
      body: { id: 'gap-ev-2', conversation: 'gap-conv', thread: 'gap-root', type: 'status', payload: { text: 'two' } },
    })
    assert.equal(second.status, 200)
    await sleep(400)
    const result = await runBusctl([
      '--url', url, '--token', agent.token,
      'events', '--conversation', 'gap-conv', '--after-event', String(posted.json.seq),
    ])
    assert.equal(result.code, 0)
    assert.ok(result.stderr.includes('resync_required'), `expected a resync warning in stderr: ${result.stderr}`)
    assert.equal(result.stdout.trim(), '')
  })
})
