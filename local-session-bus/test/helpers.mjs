/** Test helpers: spawn a real bus process and talk to it over real HTTP/WebSocket. */
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import WebSocket from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = resolve(here, '..')
export const BUS_BIN = join(PACKAGE_ROOT, 'bin', 'bus.mjs')

export const human = Object.freeze({ id: 'alice', kind: 'human', token: 'bus-test-human-token-0123456789' })
export const agent = Object.freeze({ id: 'orchestrator', kind: 'agent', token: 'bus-test-agent-token-0123456789' })

export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

export function makeTempDir(prefix = 'lsb-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function writePrincipals(dir, entries = [human, agent], name = 'principals.json') {
  const file = join(dir, name)
  writeFileSync(file, JSON.stringify(entries, null, 2))
  try { chmodSync(file, 0o600) } catch { /* advisory on Windows */ }
  return file
}

/**
 * Start the real bus binary as a child process, wait for its port-file (matching
 * the child pid so a stale file from a previous run is ignored), and return
 * handles for requests, captured output and shutdown.
 */
export async function startBus({
  dir = makeTempDir(),
  entries = [human, agent],
  principalsPath,
  dbPath,
  portFile,
  extraArgs = [],
  env,
} = {}) {
  if (principalsPath === undefined) principalsPath = writePrincipals(dir, entries)
  if (dbPath === undefined) dbPath = join(dir, 'bus.sqlite')
  if (portFile === undefined) portFile = join(dir, `port-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  const args = [
    BUS_BIN,
    '--host', '127.0.0.1',
    '--port', '0',
    '--db', dbPath,
    '--principals', principalsPath,
    '--port-file', portFile,
    ...extraArgs,
  ]
  const child = spawn(process.execPath, args, {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, ...env },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (data) => { stdout += data })
  child.stderr.on('data', (data) => { stderr += data })
  let exitInfo = null
  const exited = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal }
      resolveExit(exitInfo)
    })
  })
  const deadline = Date.now() + 15000
  let info = null
  while (Date.now() < deadline) {
    if (exitInfo) throw new Error(`Bus exited before listening: ${JSON.stringify(exitInfo)}; stderr=${stderr}`)
    try {
      const parsed = JSON.parse(readFileSync(portFile, 'utf8'))
      if (parsed && parsed.pid === child.pid && Number.isInteger(parsed.port) && parsed.port > 0) {
        info = parsed
        break
      }
    } catch { /* not written yet */ }
    await sleep(15)
  }
  if (!info) {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
    throw new Error(`Bus did not report a port in time; stderr=${stderr}`)
  }
  while (Date.now() < deadline && !stdout.includes('LOCAL_SESSION_BUS_LISTENING ')) await sleep(10)

  return {
    child,
    dir,
    dbPath,
    principalsPath,
    portFile,
    info,
    port: info.port,
    url: info.url,
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    get exitInfo() { return exitInfo },
    async stop() {
      if (!exitInfo) {
        try { child.kill('SIGTERM') } catch { /* already exited */ }
        const outcome = await Promise.race([exited, sleep(5000).then(() => 'timeout')])
        if (outcome === 'timeout' && !exitInfo) {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          await Promise.race([exited, sleep(3000)])
        }
      }
      return exitInfo
    },
    cleanup() {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* best effort */ }
    },
  }
}

/**
 * Spawn a bus process without waiting for it to be ready. Used to race several
 * cold starts against one database: each candidate either prints the listening
 * line on stdout (winner) or exits (loser). Callers must stop candidates.
 */
export function spawnBusCandidate({ principalsPath, dbPath, portFile, extraArgs = [] }) {
  const child = spawn(process.execPath, [
    BUS_BIN,
    '--host', '127.0.0.1',
    '--port', '0',
    '--db', dbPath,
    '--principals', principalsPath,
    '--port-file', portFile,
    ...extraArgs,
  ], {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (data) => { stdout += data })
  child.stderr.on('data', (data) => { stderr += data })
  let exitInfo = null
  const exited = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal }
      resolveExit(exitInfo)
    })
  })
  const closed = new Promise((resolveClose) => {
    child.once('close', (code, signal) => resolveClose({ code, signal }))
  })
  return {
    child,
    portFile,
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    closed,
    get exitInfo() { return exitInfo },
    async stop() {
      if (!exitInfo) {
        try { child.kill('SIGTERM') } catch { /* already exited */ }
        const outcome = await Promise.race([exited, sleep(5000).then(() => 'timeout')])
        if (outcome === 'timeout' && !exitInfo) {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          await Promise.race([exited, sleep(3000)])
        }
      }
      await Promise.race([closed, sleep(1000)])
      return exitInfo
    },
  }
}

/** Run the CLI once and wait for exit; returns captured stdio and exit code. */
export function runCli(args, { cwd = PACKAGE_ROOT, timeoutMs = 15000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [BUS_BIN, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      rejectRun(new Error(`CLI did not exit within ${timeoutMs}ms; stderr=${stderr}`))
    }, timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolveRun({ code, signal, stdout, stderr })
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      rejectRun(error)
    })
  })
}

/**
 * Minimal HTTP client with full control over Host/Origin/Content-Type and raw
 * or chunked bodies (global fetch forbids controlling Host).
 */
export function httpRequest(bus, { method = 'GET', path = '/', headers = {}, body, rawBody, chunks, host, token, origin } = {}) {
  return new Promise((resolveRequest, rejectRequest) => {
    const outgoing = {}
    for (const [key, value] of Object.entries(headers)) outgoing[key] = value
    const hasHeader = (name) => Object.keys(outgoing).some((key) => key.toLowerCase() === name)
    if (host === undefined) outgoing.Host = `127.0.0.1:${bus.port}`
    else if (host !== null) outgoing.Host = host
    if (token !== undefined) outgoing.Authorization = `Bearer ${token}`
    if (origin !== undefined) outgoing.Origin = origin

    let payload
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      if (!hasHeader('content-type')) outgoing['Content-Type'] = 'application/json'
      if (!hasHeader('content-length') && !hasHeader('transfer-encoding')) {
        outgoing['Content-Length'] = Buffer.byteLength(payload)
      }
    }
    if (chunks !== undefined) {
      if (!hasHeader('content-type')) outgoing['Content-Type'] = 'application/json'
      outgoing['Transfer-Encoding'] = 'chunked'
    }

    const request = http.request(
      { host: '127.0.0.1', port: bus.port, method, path, headers: outgoing, setHost: false },
      (response) => {
        const buffers = []
        response.on('data', (chunk) => buffers.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(buffers).toString('utf8')
          let json
          try { json = JSON.parse(text) } catch { json = undefined }
          resolveRequest({ status: response.statusCode, headers: response.headers, text, json })
        })
        response.on('error', rejectRequest)
      },
    )
    request.on('error', rejectRequest)
    if (chunks !== undefined) {
      for (const chunk of chunks) request.write(chunk)
      request.end()
    } else if (rawBody !== undefined) {
      request.end(rawBody)
    } else if (payload !== undefined) {
      request.end(payload)
    } else {
      request.end()
    }
  })
}

export function postMessage(bus, token, body, options = {}) {
  return httpRequest(bus, { method: 'POST', path: '/v1/messages', token, body, ...options })
}

export function getMessages(bus, token, conversation, query = '', options = {}) {
  return httpRequest(bus, {
    method: 'GET',
    path: `/v1/conversations/${encodeURIComponent(conversation)}/messages${query}`,
    token,
    ...options,
  })
}

export function postWorkerEvent(bus, token, body, options = {}) {
  return httpRequest(bus, { method: 'POST', path: '/v1/worker-events', token, body, ...options })
}

export function getWorkerEvents(bus, token, conversation, query = '', options = {}) {
  return httpRequest(bus, {
    method: 'GET',
    path: `/v1/conversations/${encodeURIComponent(conversation)}/events${query}`,
    token,
    ...options,
  })
}

export function getDeadLetters(bus, token, query = '', options = {}) {
  return httpRequest(bus, { method: 'GET', path: `/v1/dead-letters${query}`, token, ...options })
}

export function replayDeadLetter(bus, token, deadLetterId, options = {}) {
  return httpRequest(bus, { method: 'POST', path: `/v1/dead-letters/${deadLetterId}/replay`, token, ...options })
}

export function postApproval(bus, token, body, options = {}) {
  return httpRequest(bus, { method: 'POST', path: '/v1/approvals', token, body, ...options })
}

export function getApprovals(bus, token, query = '', options = {}) {
  return httpRequest(bus, { method: 'GET', path: `/v1/approvals${query}`, token, ...options })
}

export function getApproval(bus, token, approvalId, options = {}) {
  return httpRequest(bus, { method: 'GET', path: `/v1/approvals/${encodeURIComponent(approvalId)}`, token, ...options })
}

export function decideApproval(bus, token, approvalId, body, options = {}) {
  return httpRequest(bus, { method: 'POST', path: `/v1/approvals/${encodeURIComponent(approvalId)}/decide`, token, body, ...options })
}

export function cancelApproval(bus, token, approvalId, body, options = {}) {
  const request = { method: 'POST', path: `/v1/approvals/${encodeURIComponent(approvalId)}/cancel`, token, ...options }
  if (body !== undefined) request.body = body
  return httpRequest(bus, request)
}

/** GET all pages with a small limit; returns the concatenated items and the last next_seq. */
export async function readAll(bus, token, conversation, limit = 50) {
  const items = []
  let after = 0
  let lastNext = 0
  let headSeq = 0
  for (let guard = 0; guard < 1000; guard++) {
    const response = await getMessages(bus, token, conversation, `?after_seq=${after}&limit=${limit}`)
    if (response.status !== 200) throw new Error(`GET messages failed: ${response.status} ${response.text}`)
    const page = response.json
    items.push(...page.items)
    lastNext = page.next_seq
    if (typeof page.head_seq === 'number') headSeq = page.head_seq
    if (page.items.length === 0 || page.items.length < limit) break
    if (page.next_seq <= after) throw new Error('next_seq did not advance on a full page')
    after = page.next_seq
  }
  return { items, nextSeq: lastNext, headSeq }
}

/**
 * Open a real SSE stream (`GET /v1/events`) and parse its frames incrementally.
 * Resolves to `{ opened: false, status, headers, text, json }` for any non-200
 * response, or to a live connection with frame helpers. Comments (heartbeats)
 * are returned as `{ kind: 'comment', comments: ['heartbeat'], raw }`.
 */
export function openSse(bus, { token, query = '', headers = {}, host, origin } = {}) {
  return new Promise((resolveConnect, rejectConnect) => {
    const outgoing = { Accept: 'text/event-stream', ...headers }
    const hasHeader = (name) => Object.keys(outgoing).some((key) => key.toLowerCase() === name)
    if (!hasHeader('host')) {
      if (host === undefined) outgoing.Host = `127.0.0.1:${bus.port}`
      else if (host !== null) outgoing.Host = host
    }
    if (token !== undefined && !hasHeader('authorization')) outgoing.Authorization = `Bearer ${token}`
    if (origin !== undefined) outgoing.Origin = origin

    const request = http.request(
      { host: '127.0.0.1', port: bus.port, method: 'GET', path: `/v1/events${query}`, headers: outgoing, setHost: false },
      (response) => {
        const status = response.statusCode
        if (status !== 200) {
          const buffers = []
          response.on('data', (chunk) => buffers.push(chunk))
          response.on('end', () => {
            const text = Buffer.concat(buffers).toString('utf8')
            let json
            try { json = JSON.parse(text) } catch { json = undefined }
            resolveConnect({ opened: false, status, headers: response.headers, text, json })
          })
          response.on('error', () => resolveConnect({ opened: false, status, headers: response.headers, text: '', json: undefined }))
          return
        }

        const inbox = []
        const waiters = []
        const frames = []
        let buffer = ''
        let ended = false
        let resolveClosed
        const closedPromise = new Promise((resolve) => { resolveClosed = resolve })

        const dispatch = () => {
          for (let index = 0; index < waiters.length; index++) {
            const waiter = waiters[index]
            const found = inbox.findIndex(waiter.predicate)
            if (found !== -1) {
              const [frame] = inbox.splice(found, 1)
              waiters.splice(index, 1)
              index -= 1
              clearTimeout(waiter.timer)
              waiter.resolve(frame)
            }
          }
        }
        const deliver = (frame) => {
          frames.push(frame)
          inbox.push(frame)
          dispatch()
        }
        const shutdown = () => {
          if (ended) return
          ended = true
          for (const waiter of waiters.splice(0)) {
            clearTimeout(waiter.timer)
            if (waiter.ended) waiter.ended()
          }
          resolveClosed()
        }
        const parseBlock = (block) => {
          const frame = { raw: block, kind: 'comment', id: undefined, event: 'message', data: undefined, parsed: undefined, comments: [] }
          const dataLines = []
          let hasField = false
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) { frame.comments.push(line.slice(1).trim()); continue }
            if (line.length === 0) continue
            const colon = line.indexOf(':')
            const field = colon === -1 ? line : line.slice(0, colon)
            let value = colon === -1 ? '' : line.slice(colon + 1)
            if (value.startsWith(' ')) value = value.slice(1)
            if (field === 'id') { frame.id = value; hasField = true }
            else if (field === 'event') { frame.event = value; hasField = true }
            else if (field === 'data') { dataLines.push(value); hasField = true }
          }
          if (hasField) {
            frame.kind = 'event'
            frame.data = dataLines.join('\n')
            try { frame.parsed = JSON.parse(frame.data) } catch { frame.parsed = undefined }
          }
          return frame
        }

        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          buffer += chunk.replaceAll('\r\n', '\n')
          let boundary = buffer.indexOf('\n\n')
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            if (block.length > 0) deliver(parseBlock(block))
            boundary = buffer.indexOf('\n\n')
          }
        })
        response.on('end', shutdown)
        response.on('close', shutdown)
        response.on('error', () => { /* stream ended; shutdown runs on close */ })

        const connection = {
          opened: true,
          status,
          headers: response.headers,
          frames,
          nextFrame(predicate = () => true, timeoutMs = 5000) {
            return new Promise((resolveFrame, rejectFrame) => {
              const index = inbox.findIndex(predicate)
              if (index !== -1) {
                resolveFrame(inbox.splice(index, 1)[0])
                return
              }
              if (ended) {
                rejectFrame(new Error('SSE stream is already closed'))
                return
              }
              const waiter = {
                predicate,
                resolve: resolveFrame,
                ended: () => rejectFrame(new Error('SSE stream closed before the expected frame arrived')),
              }
              waiter.timer = setTimeout(() => {
                const at = waiters.indexOf(waiter)
                if (at >= 0) waiters.splice(at, 1)
                rejectFrame(new Error(`Timed out after ${timeoutMs}ms waiting for an SSE frame; seen=${JSON.stringify(frames.map((frame) => frame.raw))}`))
              }, timeoutMs)
              waiters.push(waiter)
            })
          },
          nextEvent(timeoutMs = 5000) {
            return connection.nextFrame((frame) => frame.kind === 'event', timeoutMs)
          },
          nextWorkerEvent(timeoutMs = 5000) {
            return connection.nextFrame((frame) => frame.event === 'worker_event', timeoutMs)
          },
          nextResync(timeoutMs = 5000) {
            return connection.nextFrame((frame) => frame.event === 'resync_required', timeoutMs)
          },
          nextComment(timeoutMs = 5000) {
            return connection.nextFrame((frame) => frame.kind === 'comment', timeoutMs)
          },
          expectNoFrame(predicate = () => true, ms = 300) {
            return new Promise((resolveEmpty, rejectUnexpected) => {
              const existing = inbox.find(predicate)
              if (existing) {
                rejectUnexpected(new Error(`Unexpected SSE frame: ${JSON.stringify(existing.raw)}`))
                return
              }
              if (ended) {
                resolveEmpty()
                return
              }
              const waiter = {
                predicate,
                resolve: (frame) => {
                  clearTimeout(waiter.timer)
                  rejectUnexpected(new Error(`Unexpected SSE frame: ${JSON.stringify(frame.raw)}`))
                },
                ended: () => resolveEmpty(),
              }
              waiter.timer = setTimeout(() => {
                const at = waiters.indexOf(waiter)
                if (at >= 0) waiters.splice(at, 1)
                resolveEmpty()
              }, ms)
              waiters.push(waiter)
            })
          },
          async close() {
            if (ended) return
            try { request.destroy() } catch { /* ignore */ }
            await Promise.race([closedPromise, sleep(1000)])
            shutdown()
          },
        }
        resolveConnect(connection)
      },
    )
    request.on('error', (error) => {
      // Errors after the response has started are handled by the response's close handler.
      if (!request.res) rejectConnect(error)
    })
    request.end()
  })
}

/**
 * Connect a WebSocket client with optional Authorization / Origin / Host.
 * Resolves to { opened: true, ... } on open or { opened: false, status, body }
 * when the upgrade is rejected.
 */
export function wsConnect(bus, { token, path = '/v1/ws', origin, host, headers = {} } = {}) {
  return new Promise((resolveConnect) => {
    const outgoing = { ...headers }
    if (token !== undefined) outgoing.Authorization = `Bearer ${token}`
    if (origin !== undefined) outgoing.Origin = origin
    if (host !== undefined) outgoing.Host = host
    const ws = new WebSocket(`ws://127.0.0.1:${bus.port}${path}`, {
      headers: outgoing,
      perMessageDeflate: false,
      handshakeTimeout: 5000,
    })
    const inbox = []
    const waiters = []
    const pings = []
    const messages = []
    let opened = false
    let settled = false

    const finish = (value) => {
      if (settled) return
      settled = true
      resolveConnect(value)
    }

    ws.on('ping', () => { pings.push(Date.now()) })
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8'))
      messages.push(parsed)
      const waiter = waiters.shift()
      if (waiter) waiter.resolve(parsed)
      else inbox.push(parsed)
    })
    ws.on('error', (error) => {
      if (!opened) finish({ opened: false, error, ws })
    })
    ws.once('unexpected-response', (request, response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => {
        finish({ opened: false, status: response.statusCode, headers: response.headers, body, ws, pings })
      })
      response.on('error', () => {
        finish({ opened: false, status: response.statusCode, headers: response.headers, body, ws, pings })
      })
    })
    ws.once('open', () => {
      opened = true
      finish({
        opened: true,
        ws,
        pings,
        messages,
        nextMessage(timeoutMs = 10000) {
          if (inbox.length > 0) return Promise.resolve(inbox.shift())
          return new Promise((resolveMessage, rejectMessage) => {
            const entry = {
              resolve: (message) => { clearTimeout(timer); resolveMessage(message) },
            }
            const timer = setTimeout(() => {
              const index = waiters.indexOf(entry)
              if (index >= 0) waiters.splice(index, 1)
              rejectMessage(new Error('Timed out waiting for a WebSocket message'))
            }, timeoutMs)
            waiters.push(entry)
          })
        },
        expectNoMessage(ms = 300) {
          return new Promise((resolveEmpty, rejectEmpty) => {
            if (inbox.length > 0) {
              rejectEmpty(new Error(`Unexpected WebSocket message: ${JSON.stringify(inbox[0])}`))
              return
            }
            let done = false
            const entry = {
              resolve: (message) => {
                if (done) return
                done = true
                clearTimeout(timer)
                rejectEmpty(new Error(`Unexpected WebSocket message: ${JSON.stringify(message)}`))
              },
            }
            const timer = setTimeout(() => {
              if (done) return
              done = true
              const index = waiters.indexOf(entry)
              if (index >= 0) waiters.splice(index, 1)
              resolveEmpty()
            }, ms)
            waiters.push(entry)
          })
        },
        async close() {
          if (ws.readyState === WebSocket.CLOSED) return
          await new Promise((resolveClose) => {
            const timer = setTimeout(() => { try { ws.terminate() } catch { /* ignore */ } resolveClose() }, 1000)
            ws.once('close', () => { clearTimeout(timer); resolveClose() })
            try { ws.close() } catch { clearTimeout(timer); resolveClose() }
          })
        },
      })
    })
  })
}

export { existsSync }
