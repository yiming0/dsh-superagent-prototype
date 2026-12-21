/**
 * bus-inbox tests: real Local Session Bus child process (real HTTP) + real filesystem
 * (temp spool root under the OS temp dir), spawning the real `bin/bus-inbox.mjs` CLI.
 *
 * Everything here the adapter does is observed through files written/read/moved on disk
 * and through the Bus REST API; nothing imports adapter internals.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import http from 'node:http'
import net from 'node:net'
import {
  PACKAGE_ROOT,
  agent,
  getDeadLetters,
  human,
  makeTempDir,
  postMessage,
  readAll,
  sleep,
  startBus,
} from './helpers.mjs'

const INBOX_BIN = resolve(PACKAGE_ROOT, 'bin', 'bus-inbox.mjs')
const DERIVED_ID_PATTERN = /^inbox-[0-9a-f]{40}$/

// ── process / fixture helpers ──────────────────────────────────────────────

/** Spawn bin/bus-inbox.mjs and wait for exit; returns captured stdio + parsed stdout summary. */
function runInbox(args, { timeoutMs = 30_000, env } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [INBOX_BIN, ...args], {
      cwd: PACKAGE_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        LOCAL_SESSION_BUS_URL: '',
        LOCAL_SESSION_BUS_TOKEN_FILE: '',
        LOCAL_SESSION_BUS_INBOX_ROOT: '',
        ...(env ?? {}),
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      rejectRun(new Error(`bus-inbox did not exit within ${timeoutMs}ms; stdout=${stdout} stderr=${stderr}`))
    }, timeoutMs)
    child.once('error', (error) => { clearTimeout(timer); rejectRun(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0)
      let summary
      if (lines.length > 0) {
        try { summary = JSON.parse(lines[lines.length - 1]) } catch { summary = undefined }
      }
      resolveRun({ code, signal, stdout, stderr, lines, summary })
    })
  })
}

/** Spawn bus-inbox in daemon (polling) mode without waiting for it. */
function spawnInbox(args, { env } = {}) {
  const child = spawn(process.execPath, [INBOX_BIN, ...args], {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      LOCAL_SESSION_BUS_URL: '',
      LOCAL_SESSION_BUS_TOKEN_FILE: '',
      LOCAL_SESSION_BUS_INBOX_ROOT: '',
      ...(env ?? {}),
    },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  let exitInfo = null
  const exited = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolveExit(exitInfo) })
  })
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    get exitInfo() { return exitInfo },
    exited,
    async stop() {
      if (!exitInfo) {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        const outcome = await Promise.race([exited, sleep(5000).then(() => 'timeout')])
        if (outcome === 'timeout' && !exitInfo) {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          await Promise.race([exited, sleep(3000)])
        }
      }
      return exitInfo
    },
  }
}

async function withBus(fn) {
  const bus = await startBus({ entries: [human, agent] })
  try {
    return await fn(bus)
  } finally {
    await bus.stop()
    bus.cleanup()
  }
}

/** Per-Bus spool fixture: root dir plus token files (newline/BOM/CRLF around the token). */
function makeSpool(bus) {
  const root = join(bus.dir, 'spool')
  const tokens = join(bus.dir, 'tokens')
  mkdirSync(tokens, { recursive: true })
  const humanTokenFile = join(tokens, 'human.token')
  const agentTokenFile = join(tokens, 'agent.token')
  writeFileSync(humanTokenFile, `${human.token}\n`)
  writeFileSync(agentTokenFile, `\uFEFF${agent.token}\r\n`)
  const args = (extra = [], tokenFile = humanTokenFile, url = bus.url) => [
    '--root', root,
    '--url', url,
    '--token-file', tokenFile,
    ...extra,
  ]
  return { root, tokens, humanTokenFile, agentTokenFile, args }
}

const convPath = (root, conv, ...parts) => join(root, conv, ...parts)

function writeInbound(root, conv, name, content) {
  const dir = convPath(root, conv, 'in')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  if (typeof content === 'string' || Buffer.isBuffer(content)) writeFileSync(path, content)
  else writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`)
  return path
}

function listNames(dir) {
  try { return readdirSync(dir).sort() } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

const jsonFiles = (dir) => listNames(dir).filter((name) => !name.startsWith('.') && name.endsWith('.json'))
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const readState = (root, conv) => readJson(convPath(root, conv, 'state.json'))

function outMessages(root, conv) {
  return jsonFiles(convPath(root, conv, 'out')).map((name) => ({ name, message: readJson(convPath(root, conv, 'out', name)) }))
}

async function waitFor(label, predicate, { timeoutMs = 15_000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

async function closedPort() {
  const server = net.createServer()
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  await new Promise((resolveClose) => server.close(resolveClose))
  return port
}

/** Tiny HTTP server that always answers 503 with a Bus-style error body (transient failure). */
async function startUnavailableStub() {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    req.resume()
    req.on('end', () => {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'service_unavailable', message: 'try again later' } }))
    })
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  }
}

// ── CLI contract ───────────────────────────────────────────────────────────

describe('bus-inbox CLI', () => {
  test('--help prints usage (flags, layout, exit codes) to stdout and exits 0', async () => {
    const result = await runInbox(['--help'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    for (const needle of ['--root', '--url', '--token-file', '--conversation', '--interval', '--once', '--principal-kind', 'in/*.json', 'done/', 'failed/', 'out/', 'state.json', 'Exit codes']) {
      assert.ok(result.stdout.includes(needle), `usage should mention ${needle}`)
    }
  })

  test('usage errors exit 2 with safe stderr, no stdout and no filesystem changes', async () => {
    const dir = makeTempDir('lsb-inbox-cli-')
    try {
      const root = join(dir, 'spool')
      const tokenFile = join(dir, 'token.txt')
      writeFileSync(tokenFile, `${human.token}\n`)
      const base = ['--root', root, '--url', 'http://127.0.0.1:1', '--token-file', tokenFile]
      const cases = [
        { name: 'missing all flags', args: [], mention: '--root' },
        { name: 'missing url', args: ['--root', root, '--token-file', tokenFile], mention: '--url' },
        { name: 'missing token file flag', args: ['--root', root, '--url', 'http://127.0.0.1:1'], mention: '--token-file' },
        { name: 'unknown flag', args: [...base, '--bogus'], mention: 'Unknown option' },
        { name: 'positional argument', args: [...base, 'extra'], mention: 'positional' },
        { name: '--once with a value', args: [...base, '--once=true'], mention: '--once' },
        { name: 'duplicate flag', args: [...base, '--url', 'http://127.0.0.1:2'], mention: 'more than once' },
        { name: 'non-numeric interval', args: [...base, '--interval', 'abc'], mention: '--interval' },
        { name: 'interval too small', args: [...base, '--interval', '10'], mention: '--interval' },
        { name: 'interval too large', args: [...base, '--interval', '99999999'], mention: '--interval' },
        { name: 'bad principal kind', args: [...base, '--principal-kind', 'root'], mention: '--principal-kind' },
        { name: 'bad conversation id', args: [...base, '--conversation', 'bad name'], mention: '--conversation' },
        { name: 'path-like conversation id', args: [...base, '--conversation', '../escape'], mention: '--conversation' },
        { name: 'bad url', args: ['--root', root, '--url', 'not a url', '--token-file', tokenFile], mention: '--url' },
        { name: 'non-http url', args: ['--root', root, '--url', 'ftp://127.0.0.1/x', '--token-file', tokenFile], mention: '--url' },
        { name: 'missing flag value', args: ['--root', root, '--url'], mention: 'requires a value' },
      ]
      for (const c of cases) {
        const result = await runInbox(c.args)
        assert.equal(result.code, 2, `${c.name}: expected exit 2, got ${result.code}; stderr=${result.stderr}`)
        assert.equal(result.stdout, '', `${c.name}: usage errors must not write stdout`)
        assert.ok(result.stderr.includes(c.mention), `${c.name}: stderr should mention ${c.mention}: ${result.stderr}`)
        assert.ok(!result.stderr.includes(human.token), `${c.name}: stderr must not leak the token`)
      }
      assert.equal(existsSync(root), false, 'usage errors must not create the spool root')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  test('token file problems are fatal (exit 1) and never echo token content', async () => {
    const dir = makeTempDir('lsb-inbox-token-')
    try {
      const root = join(dir, 'spool')
      const missing = await runInbox(['--root', root, '--url', 'http://127.0.0.1:1', '--token-file', join(dir, 'nope.token')])
      assert.equal(missing.code, 1)
      assert.equal(missing.stdout, '')
      assert.ok(missing.stderr.includes('token file'))

      const emptyFile = join(dir, 'empty.token')
      writeFileSync(emptyFile, ' \r\n')
      const empty = await runInbox(['--root', root, '--url', 'http://127.0.0.1:1', '--token-file', emptyFile])
      assert.equal(empty.code, 1)
      assert.ok(empty.stderr.includes('token file'))
      assert.equal(empty.stdout, '')

      const spacedFile = join(dir, 'spaced.token')
      writeFileSync(spacedFile, 'token-with space-SECRET-XYZ\n')
      const spaced = await runInbox(['--root', root, '--url', 'http://127.0.0.1:1', '--token-file', spacedFile])
      assert.equal(spaced.code, 1)
      assert.equal(spaced.stdout, '')
      assert.ok(!spaced.stderr.includes('SECRET-XYZ'))
      assert.ok(!spaced.stdout.includes('SECRET-XYZ'))
      assert.equal(existsSync(root), false, 'token failures happen before any spool directory is created')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})

// ── inbound ────────────────────────────────────────────────────────────────

describe('bus-inbox inbound (in -> POST /v1/messages -> done/failed)', () => {
  test('delivers commands with multi-byte/space names, moves to done/, writes receipts and state', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      // Lexicographic processing order: '04-...' < 'hello world.json' < 'zz-...' < CJK name.
      writeInbound(spool.root, 'local', '04-with-conv.json', {
        conversation: 'local',
        payload: { text: 'with conversation field' },
      })
      writeInbound(spool.root, 'local', 'hello world.json', {
        id: 'cmd-explicit',
        payload: { text: 'explicit id' },
      })
      writeInbound(spool.root, 'local', 'zz-follow-up.json', {
        id: 'cmd-follow',
        thread: 'cmd-explicit',
        payload: { text: 'follow-up in the same thread' },
      })
      // UTF-8 BOM + non-ASCII name and body + correlation/schema_version fields.
      writeInbound(spool.root, 'local', '命令 一.json', `\uFEFF${JSON.stringify({
        schema_version: 1,
        correlation_id: 'corr-1',
        payload: { text: '你好，bus 👋' },
      }, null, 2)}\n`)

      const result = await runInbox(spool.args(['--once']))
      assert.equal(result.code, 0, `stderr=${result.stderr} stdout=${result.stdout}`)
      assert.equal(result.stderr, '')
      assert.equal(result.lines.length, 1, 'exactly one machine-readable summary line on stdout')
      const summary = result.summary
      assert.equal(summary.ok, true)
      assert.equal(summary.event, 'round')
      assert.equal(summary.round, 1)
      assert.equal(summary.principal_kind, 'human')
      assert.equal(summary.done, 4)
      assert.equal(summary.failed, 0)
      assert.equal(summary.deferred, 0)
      assert.equal(summary.outWritten, 0)
      assert.deepEqual(summary.errors, [])
      assert.equal(summary.conversations.length, 1)
      assert.equal(summary.conversations[0].conversation, 'local')
      assert.equal(summary.conversations[0].outCursor, 4)
      assert.ok(!result.stdout.includes('你好'), 'summary must not include message bodies')
      assert.ok(!result.stdout.includes(human.token), 'summary must not include tokens')

      // Bus side: four stored messages in processing order.
      const items = (await readAll(bus, human.token, 'local')).items
      assert.equal(items.length, 4)
      assert.deepEqual(items.map((m) => m.seq), [1, 2, 3, 4])
      for (const message of items) {
        assert.equal(message.schema_version, 1)
        assert.equal(message.conversation, 'local')
        assert.deepEqual(message.from, { type: 'human', id: 'alice' })
        assert.equal(message.kind, 'command')
      }
      const [withConv, explicit, followUp, unicode] = items
      assert.match(withConv.id, DERIVED_ID_PATTERN)
      assert.equal(withConv.thread, withConv.id)
      assert.deepEqual(withConv.payload, { text: 'with conversation field' })
      assert.equal(withConv.correlation_id, null)

      assert.equal(explicit.id, 'cmd-explicit')
      assert.equal(explicit.thread, 'cmd-explicit')
      assert.deepEqual(explicit.payload, { text: 'explicit id' })

      assert.equal(followUp.id, 'cmd-follow')
      assert.equal(followUp.thread, 'cmd-explicit')
      assert.deepEqual(followUp.payload, { text: 'follow-up in the same thread' })

      assert.match(unicode.id, DERIVED_ID_PATTERN)
      assert.deepEqual(unicode.payload, { text: '你好，bus 👋' })
      assert.equal(unicode.correlation_id, 'corr-1')

      // Filesystem side: in/ drained, done/ keeps original names + receipts.
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'in')), [])
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'failed')), [])
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'out')), [])
      const doneNames = listNames(convPath(spool.root, 'local', 'done'))
      assert.deepEqual(doneNames, [
        '04-with-conv.json',
        '04-with-conv.json.receipt.json',
        'hello world.json',
        'hello world.json.receipt.json',
        'zz-follow-up.json',
        'zz-follow-up.json.receipt.json',
        '命令 一.json',
        '命令 一.json.receipt.json',
      ].sort())

      const readReceipt = (name) => readJson(convPath(spool.root, 'local', 'done', `${name}.receipt.json`))
      const r1 = readReceipt('04-with-conv.json')
      assert.equal(r1.ok, true)
      assert.equal(r1.status, 'stored')
      assert.equal(r1.httpStatus, 200)
      assert.equal(r1.id, withConv.id)
      assert.equal(r1.seq, 1)
      assert.equal(r1.thread, withConv.id)
      assert.equal(r1.kind, 'command')
      assert.equal(r1.conversation, 'local')
      assert.equal(r1.file, '04-with-conv.json')
      assert.equal(r1.derived_id, true)
      const r2 = readReceipt('hello world.json')
      assert.equal(r2.id, 'cmd-explicit')
      assert.equal(r2.seq, 2)
      assert.equal(r2.derived_id, false)
      const r3 = readReceipt('zz-follow-up.json')
      assert.equal(r3.id, 'cmd-follow')
      assert.equal(r3.seq, 3)
      assert.equal(r3.thread, 'cmd-explicit')
      const r4 = readReceipt('命令 一.json')
      assert.equal(r4.id, unicode.id)
      assert.equal(r4.seq, 4)
      assert.equal(r4.derived_id, true)

      // Receipts are metadata only: no token, no body text. (The moved original input files
      // naturally still contain what was dropped in in/; only companion files are checked.)
      for (const name of doneNames.filter((n) => n.endsWith('.receipt.json'))) {
        const raw = readFileSync(convPath(spool.root, 'local', 'done', name), 'utf8')
        assert.ok(!raw.includes(human.token) && !raw.includes(agent.token), `${name} must not contain tokens`)
        for (const secret of ['你好', 'explicit id', 'follow-up in the same thread', 'with conversation field']) {
          assert.ok(!raw.includes(secret), `${name} must not contain message bodies`)
        }
      }

      // Outbound cursor persisted in state.json; human messages are not exported.
      const state = readState(spool.root, 'local')
      assert.equal(state.schema_version, 1)
      assert.equal(state.conversation, 'local')
      assert.equal(state.out_cursor, 4)
      assert.equal(typeof state.updated_at, 'string')
      assert.deepEqual(outMessages(spool.root, 'local'), [])

      // A second run does nothing: no new messages, no new files, same cursor.
      const again = await runInbox(spool.args(['--once']))
      assert.equal(again.code, 0, again.stderr)
      assert.equal(again.summary.done, 0)
      assert.equal(again.summary.failed, 0)
      assert.equal(again.summary.deferred, 0)
      assert.equal(again.summary.outWritten, 0)
      assert.equal((await readAll(bus, human.token, 'local')).items.length, 4)
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), doneNames)
      assert.equal(readState(spool.root, 'local').out_cursor, 4)
    })
  })

  test('missing id -> stable derived id; replays are idempotent; new content/filename gets a new id', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      const payload = { payload: { text: 'retry me safely' } }
      writeInbound(spool.root, 'local', 'cmd.json', payload)

      const first = await runInbox(spool.args(['--once']))
      assert.equal(first.code, 0, first.stderr)
      assert.equal(first.summary.done, 1)
      const firstMessages = (await readAll(bus, human.token, 'local')).items
      assert.equal(firstMessages.length, 1)
      const derivedId = firstMessages[0].id
      assert.match(derivedId, DERIVED_ID_PATTERN)
      assert.equal(firstMessages[0].seq, 1)
      let receipt = readJson(convPath(spool.root, 'local', 'done', 'cmd.json.receipt.json'))
      assert.equal(receipt.id, derivedId)
      assert.equal(receipt.seq, 1)
      assert.equal(receipt.derived_id, true)

      // Simulate "POST committed, process crashed before moving the file": put the exact
      // same bytes back into in/ and run again. Same derived id -> idempotent 200, no new seq.
      copyFileSync(convPath(spool.root, 'local', 'done', 'cmd.json'), convPath(spool.root, 'local', 'in', 'cmd.json'))
      const replay = await runInbox(spool.args(['--once']))
      assert.equal(replay.code, 0, replay.stderr)
      assert.equal(replay.summary.done, 1)
      assert.equal(replay.summary.failed, 0)
      const afterReplay = (await readAll(bus, human.token, 'local')).items
      assert.equal(afterReplay.length, 1, 'idempotent replay must not create a second message')
      assert.equal(afterReplay[0].id, derivedId)
      assert.equal(afterReplay[0].seq, 1)
      // Name collision in done/: numeric suffix before .json, paired receipt with the same id/seq.
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), [
        'cmd.1.json',
        'cmd.1.json.receipt.json',
        'cmd.json',
        'cmd.json.receipt.json',
      ])
      const replayReceipt = readJson(convPath(spool.root, 'local', 'done', 'cmd.1.json.receipt.json'))
      assert.equal(replayReceipt.ok, true)
      assert.equal(replayReceipt.id, derivedId)
      assert.equal(replayReceipt.seq, 1)
      assert.equal(replayReceipt.file, 'cmd.json')

      // Same file name, different bytes -> different derived id, no id_conflict.
      writeInbound(spool.root, 'local', 'cmd.json', { payload: { text: 'new content, same name' } })
      const changed = await runInbox(spool.args(['--once']))
      assert.equal(changed.code, 0, changed.stderr)
      assert.equal(changed.summary.done, 1)
      const afterChanged = (await readAll(bus, human.token, 'local')).items
      assert.equal(afterChanged.length, 2)
      assert.notEqual(afterChanged[1].id, derivedId)
      assert.match(afterChanged[1].id, DERIVED_ID_PATTERN)
      assert.equal(afterChanged[1].seq, 2)
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), [
        'cmd.1.json',
        'cmd.1.json.receipt.json',
        'cmd.2.json',
        'cmd.2.json.receipt.json',
        'cmd.json',
        'cmd.json.receipt.json',
      ])

      // Same content under another file name -> different derived id (filename is part of it).
      writeInbound(spool.root, 'local', 'cmd-copy.json', { payload: { text: 'new content, same name' } })
      const copied = await runInbox(spool.args(['--once']))
      assert.equal(copied.code, 0, copied.stderr)
      const afterCopied = (await readAll(bus, human.token, 'local')).items
      assert.equal(afterCopied.length, 3)
      assert.equal(afterCopied[2].seq, 3)
      assert.notEqual(afterCopied[2].id, afterChanged[1].id)

      // Explicit id replay: same content -> idempotent; same id + different content -> 409 id_conflict -> failed/.
      writeInbound(spool.root, 'local', 'explicit.json', { id: 'explicit-1', payload: { text: 'once only' } })
      const explicitFirst = await runInbox(spool.args(['--once']))
      assert.equal(explicitFirst.code, 0, explicitFirst.stderr)
      copyFileSync(convPath(spool.root, 'local', 'done', 'explicit.json'), convPath(spool.root, 'local', 'in', 'explicit.json'))
      const explicitReplay = await runInbox(spool.args(['--once']))
      assert.equal(explicitReplay.code, 0, explicitReplay.stderr)
      const afterExplicit = (await readAll(bus, human.token, 'local')).items
      assert.equal(afterExplicit.length, 4)
      assert.equal(afterExplicit.filter((m) => m.id === 'explicit-1').length, 1)
      assert.equal(afterExplicit[3].seq, 4)
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')).filter((n) => n.startsWith('explicit')), [
        'explicit.1.json',
        'explicit.1.json.receipt.json',
        'explicit.json',
        'explicit.json.receipt.json',
      ])

      writeInbound(spool.root, 'local', 'conflict.json', { id: 'explicit-1', payload: { text: 'UNIQUE-CONFLICT-BODY-123' } })
      const conflict = await runInbox(spool.args(['--once']))
      assert.equal(conflict.code, 1)
      assert.equal(conflict.summary.failed, 1)
      assert.equal(conflict.summary.errors[0].code, 'id_conflict')
      assert.equal(conflict.summary.errors[0].httpStatus, 409)
      const conflictError = readJson(convPath(spool.root, 'local', 'failed', 'conflict.json.error.json'))
      assert.equal(conflictError.ok, false)
      assert.equal(conflictError.status, 'failed')
      assert.equal(conflictError.httpStatus, 409)
      assert.equal(conflictError.error.code, 'id_conflict')
      assert.ok(!JSON.stringify(conflictError).includes('UNIQUE-CONFLICT-BODY-123'))
      assert.equal((await readAll(bus, human.token, 'local')).items.length, 4, 'conflict must not create or consume a seq')
    })
  })

  test('ignores temp/part/hidden files and directories; empty or missing root is a clean no-op', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      // No root at all yet: --once creates nothing? It creates the root directory only, a clean round.
      const empty = await runInbox(spool.args(['--once']))
      assert.equal(empty.code, 0, empty.stderr)
      assert.equal(empty.summary.ok, true)
      assert.deepEqual(empty.summary.conversations, [])
      assert.equal(empty.summary.done, 0)
      assert.equal(existsSync(spool.root), true)

      const inDir = convPath(spool.root, 'local', 'in')
      mkdirSync(inDir, { recursive: true })
      writeFileSync(join(inDir, '.hidden.json'), JSON.stringify({ payload: { text: 'hidden' } }))
      writeFileSync(join(inDir, 'upload.json.tmp'), JSON.stringify({ payload: { text: 'tmp' } }))
      writeFileSync(join(inDir, 'upload.json.part'), JSON.stringify({ payload: { text: 'part' } }))
      writeFileSync(join(inDir, 'notes.txt'), 'not a message')
      mkdirSync(join(inDir, 'directory.json'), { recursive: true })
      const ignoredBefore = listNames(inDir)

      const result = await runInbox(spool.args(['--once']))
      assert.equal(result.code, 0, result.stderr)
      assert.equal(result.summary.ok, true)
      assert.equal(result.summary.done, 0)
      assert.equal(result.summary.failed, 0)
      assert.equal(result.summary.deferred, 0)
      assert.deepEqual(result.summary.conversations.map((c) => c.conversation), ['local'])
      assert.deepEqual(listNames(inDir), ignoredBefore, 'ignored names must stay untouched')
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), [])
      assert.deepEqual((await readAll(bus, human.token, 'local')).items, [])
      // Outbound GET ran: an empty conversation yields an empty page and no cursor_ahead error.
      assert.equal(result.summary.conversations[0].outCursor, 0)
      assert.equal(existsSync(convPath(spool.root, 'local', 'state.json')), false, 'nothing to persist at cursor 0')
    })
  })

  test('202 dead-letter captures are marked failed/dead_letter (no payload), not retried', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      writeInbound(spool.root, 'local', 'future.json', {
        id: 'future-1',
        kind: 'future_kind',
        payload: { text: 'SECRET-FUTURE-BODY-42' },
      })
      const result = await runInbox(spool.args(['--once']))
      assert.equal(result.code, 1, 'a dead letter is a failed input for --once')
      assert.equal(result.summary.ok, false)
      assert.equal(result.summary.failed, 1)
      assert.equal(result.summary.done, 0)
      assert.equal(result.summary.deferred, 0)
      assert.deepEqual(result.summary.errors, [
        { conversation: 'local', scope: 'in', file: 'future.json', code: 'dead_letter', httpStatus: 202 },
      ])

      assert.deepEqual(listNames(convPath(spool.root, 'local', 'in')), [])
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), [])
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'failed')), ['future.json', 'future.json.error.json'])
      const raw = readFileSync(convPath(spool.root, 'local', 'failed', 'future.json.error.json'), 'utf8')
      const summary = JSON.parse(raw)
      assert.equal(summary.ok, false)
      assert.equal(summary.status, 'dead_letter')
      assert.equal(summary.httpStatus, 202)
      assert.equal(summary.error.code, 'dead_letter')
      assert.equal(typeof summary.error.message, 'string')
      assert.equal(summary.dead_letter_id, 1)
      assert.equal(summary.reason, 'unknown_kind')
      assert.equal(summary.id, 'future-1')
      assert.equal(summary.conversation, 'local')
      assert.equal(summary.file, 'future.json')
      assert.equal(summary.derived_id, false)
      assert.ok(!raw.includes('SECRET-FUTURE-BODY-42'), 'error summary must not contain the message body')
      assert.ok(!raw.includes(human.token) && !raw.includes(agent.token), 'error summary must not contain tokens')

      // Debris: the dead letter is in the Bus dead-letter queue (for a human), not in messages.
      assert.deepEqual((await readAll(bus, human.token, 'local')).items, [])
      const letters = await getDeadLetters(bus, human.token)
      assert.equal(letters.status, 200)
      assert.equal(letters.json.items.length, 1)
      assert.equal(letters.json.items[0].kind, 'future_kind')
      assert.equal(letters.json.items[0].id, 'future-1')
      assert.deepEqual(letters.json.items[0].payload, { text: 'SECRET-FUTURE-BODY-42' })

      // Dead-letter files are terminal: no re-POST, no duplicate dead letters, clean exit.
      const again = await runInbox(spool.args(['--once']))
      assert.equal(again.code, 0, again.stderr)
      assert.equal(again.summary.done, 0)
      assert.equal(again.summary.failed, 0)
      assert.equal(again.summary.deferred, 0)
      assert.equal((await getDeadLetters(bus, human.token)).json.items.length, 1)
      assert.ok(!again.stdout.includes('SECRET-FUTURE-BODY-42'))
    })
  })

  test('bad JSON and rejected files land in failed/ with safe summaries while good files still deliver', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      const local = convPath(spool.root, 'local')
      const secretStatus = 'SECRET-STATUS-BODY-77'
      const secretDlp = 'SECRET-DLP-BODY-88'
      const secretMismatch = 'SECRET-MISMATCH-BODY-99'
      writeInbound(spool.root, 'local', '01-bad-json.json', '{ this is not json')
      writeInbound(spool.root, 'local', '02-not-object.json', '[]')
      writeInbound(spool.root, 'local', '03-forbidden-kind.json', { id: 'st-1', kind: 'status', payload: { text: secretStatus } })
      writeInbound(spool.root, 'local', '04-dlp.json', { payload: { text: `use ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 now ${secretDlp}` } })
      writeInbound(spool.root, 'local', '05-conversation-mismatch.json', { conversation: 'other', payload: { text: secretMismatch } })
      writeInbound(spool.root, 'local', '06-unknown-field.json', { payload: { text: 'x' }, extra: 'nope' })
      writeInbound(spool.root, 'local', '07-from.json', { from: { type: 'human', id: 'mallory' }, payload: { text: 'x' } })
      writeInbound(spool.root, 'local', '08-schema.json', { payload: { text: 'x' }, schema_version: 2 })
      writeInbound(spool.root, 'local', '09-bad-id.json', { id: 'bad id!', payload: { text: 'x' } })
      writeInbound(spool.root, 'local', '10-empty-text.json', { payload: { text: '' } })
      writeInbound(spool.root, 'local', '11-big.json', `{"payload":{"text":"${'a'.repeat(1_100_000)}"}}`)
      writeInbound(spool.root, 'local', '12-empty-file.json', '')
      writeInbound(spool.root, 'local', '13-invalid-utf8.json', Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]))
      writeInbound(spool.root, 'local', '90-good.json', { payload: { text: 'good one' } })

      const result = await runInbox(spool.args(['--once']))
      assert.equal(result.code, 1, 'a round with permanently failed inputs exits 1')
      assert.equal(result.summary.ok, false)
      assert.equal(result.summary.done, 1)
      assert.equal(result.summary.failed, 13)
      assert.equal(result.summary.deferred, 0)
      assert.equal(result.summary.outWritten, 0)
      assert.equal(result.summary.errors.length, 13)

      const expected = {
        '01-bad-json.json': { code: 'invalid_json', httpStatus: undefined },
        '02-not-object.json': { code: 'invalid_request', httpStatus: undefined },
        '03-forbidden-kind.json': { code: 'forbidden_kind', httpStatus: 403 },
        '04-dlp.json': { code: 'dlp_rejected', httpStatus: 422 },
        '05-conversation-mismatch.json': { code: 'conversation_mismatch', httpStatus: undefined },
        '06-unknown-field.json': { code: 'unknown_field', httpStatus: 400 },
        '07-from.json': { code: 'forbidden_field', httpStatus: 400 },
        '08-schema.json': { code: 'unsupported_schema_version', httpStatus: 400 },
        '09-bad-id.json': { code: 'invalid_message_id', httpStatus: 400 },
        '10-empty-text.json': { code: 'invalid_payload', httpStatus: 400 },
        '11-big.json': { code: 'file_too_large', httpStatus: undefined },
        '12-empty-file.json': { code: 'invalid_json', httpStatus: undefined },
        '13-invalid-utf8.json': { code: 'invalid_json', httpStatus: undefined },
      }
      const errorsByFile = Object.fromEntries(result.summary.errors.map((entry) => [entry.file, entry]))
      assert.deepEqual(Object.keys(errorsByFile).sort(), Object.keys(expected).sort())
      for (const [file, want] of Object.entries(expected)) {
        const entry = errorsByFile[file]
        assert.equal(entry.conversation, 'local')
        assert.equal(entry.scope, 'in')
        assert.equal(entry.code, want.code, `${file}: summary code`)
        if (want.httpStatus === undefined) assert.equal(Object.hasOwn(entry, 'httpStatus'), false, `${file}: local failures have no httpStatus`)
        else assert.equal(entry.httpStatus, want.httpStatus, `${file}: httpStatus`)
      }

      // in/ drained; good file done; every failed file has its error companion.
      assert.deepEqual(listNames(join(local, 'in')), [])
      assert.deepEqual(listNames(join(local, 'done')), ['90-good.json', '90-good.json.receipt.json'])
      const failedNames = listNames(join(local, 'failed'))
      for (const file of Object.keys(expected)) {
        assert.ok(failedNames.includes(file), `${file} should be kept in failed/`)
        assert.ok(failedNames.includes(`${file}.error.json`), `${file}.error.json should exist`)
      }
      assert.equal(failedNames.length, 26)

      const goodReceipt = readJson(join(local, 'done', '90-good.json.receipt.json'))
      assert.equal(goodReceipt.ok, true)
      assert.equal(goodReceipt.seq, 1)
      assert.match(goodReceipt.id, DERIVED_ID_PATTERN)
      assert.equal(goodReceipt.thread, goodReceipt.id)
      assert.equal(goodReceipt.derived_id, true)

      const forbiddenRaw = readFileSync(join(local, 'failed', '03-forbidden-kind.json.error.json'), 'utf8')
      const forbidden = JSON.parse(forbiddenRaw)
      assert.equal(forbidden.ok, false)
      assert.equal(forbidden.status, 'failed')
      assert.equal(forbidden.httpStatus, 403)
      assert.deepEqual(forbidden.error, { code: 'forbidden_kind', message: 'This principal may not send this kind of message.' })
      assert.equal(forbidden.id, 'st-1')
      assert.equal(forbidden.derived_id, false)
      assert.equal(forbidden.conversation, 'local')
      assert.equal(forbidden.file, '03-forbidden-kind.json')

      const badId = readJson(join(local, 'failed', '09-bad-id.json.error.json'))
      assert.equal(badId.error.code, 'invalid_message_id')
      assert.equal(badId.derived_id, false)
      assert.equal(Object.hasOwn(badId, 'id'), false, 'invalid ids are not echoed into summaries')

      const mismatch = readJson(join(local, 'failed', '05-conversation-mismatch.json.error.json'))
      assert.equal(mismatch.error.code, 'conversation_mismatch')
      assert.equal(mismatch.derived_id, true)
      assert.equal(typeof mismatch.id, 'string')
      assert.match(mismatch.id, DERIVED_ID_PATTERN)
      assert.equal(mismatch.httpStatus, undefined)

      // Safe summaries: no token, no message body / credential material in any failed or done file.
      const forbiddenSubstrings = [
        human.token, agent.token, secretStatus, secretDlp, secretMismatch,
        'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'good one', 'mallory',
      ]
      for (const [dirName, suffix] of [['done', '.receipt.json'], ['failed', '.error.json']]) {
        for (const name of listNames(join(local, dirName)).filter((n) => n.endsWith(suffix))) {
          const raw = readFileSync(join(local, dirName, name), 'utf8')
          for (const needle of forbiddenSubstrings) {
            assert.ok(!raw.includes(needle), `${dirName}/${name} must not contain ${needle === human.token || needle === agent.token ? '<token>' : needle}`)
          }
        }
      }
      assert.ok(!result.stdout.includes(secretDlp) && !result.stdout.includes(secretStatus))
      assert.ok(!result.stderr.includes(human.token))

      // Bus stored only the good message; rejected bodies never reached the store.
      const items = (await readAll(bus, human.token, 'local')).items
      assert.equal(items.length, 1)
      assert.deepEqual(items[0].payload, { text: 'good one' })
      assert.equal(items[0].seq, 1)

      // State persisted at the cursor of the only stored message.
      assert.equal(readState(spool.root, 'local').out_cursor, 1)

      // Failed files are terminal: a second run is a clean no-op and does not re-POST them.
      const again = await runInbox(spool.args(['--once']))
      assert.equal(again.code, 0, again.stderr)
      assert.equal(again.summary.ok, true)
      assert.equal(again.summary.done, 0)
      assert.equal(again.summary.failed, 0)
      assert.equal(again.summary.deferred, 0)
      assert.equal(again.summary.conversations[0].outCursor, 1)
      assert.equal(listNames(join(local, 'failed')).length, 26)
      assert.equal((await readAll(bus, human.token, 'local')).items.length, 1)

      // Another bad file with a name already present in failed/ gets a numeric suffix + paired error.
      writeInbound(spool.root, 'local', '01-bad-json.json', 'still { not json')
      const collide = await runInbox(spool.args(['--once']))
      assert.equal(collide.code, 1)
      assert.equal(collide.summary.failed, 1)
      const afterCollision = listNames(join(local, 'failed'))
      assert.ok(afterCollision.includes('01-bad-json.1.json'))
      assert.ok(afterCollision.includes('01-bad-json.1.json.error.json'))
      const collided = readJson(join(local, 'failed', '01-bad-json.1.json.error.json'))
      assert.equal(collided.error.code, 'invalid_json')
      assert.equal(collided.file, '01-bad-json.json')
      assert.equal(collided.id, undefined, 'local parse failures have no message id')
    })
  })

  test('wrong token: 401 moves the input to failed/ as unauthorized, outbound reports unauthorized, no secrets leak', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      const wrongToken = 'not-a-real-token-SECRET-XYZ-123'
      const badTokenFile = join(spool.tokens, 'bad.token')
      writeFileSync(badTokenFile, `${wrongToken}\n`)
      writeInbound(spool.root, 'local', 'cmd.json', { payload: { text: 'BODY-WITH-SECRET-marker-55' } })

      const result = await runInbox(spool.args(['--once'], badTokenFile))
      assert.equal(result.code, 1)
      assert.equal(result.summary.ok, false)
      assert.equal(result.summary.failed, 1)
      assert.equal(result.summary.deferred, 0)
      assert.equal(result.summary.done, 0)
      const errorsByScope = Object.fromEntries(result.summary.errors.map((entry) => [entry.scope, entry]))
      assert.equal(errorsByScope.in.code, 'unauthorized')
      assert.equal(errorsByScope.in.httpStatus, 401)
      assert.equal(errorsByScope.out.code, 'unauthorized')
      assert.equal(errorsByScope.out.httpStatus, 401)

      const raw = readFileSync(convPath(spool.root, 'local', 'failed', 'cmd.json.error.json'), 'utf8')
      const summary = JSON.parse(raw)
      assert.equal(summary.ok, false)
      assert.equal(summary.status, 'failed')
      assert.equal(summary.httpStatus, 401)
      assert.equal(summary.error.code, 'unauthorized')
      assert.equal(typeof summary.error.message, 'string')
      for (const secret of [wrongToken, human.token, agent.token, 'BODY-WITH-SECRET-marker-55']) {
        assert.ok(!raw.includes(secret), 'error summary must not leak tokens or bodies')
        assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret), 'stdio must not leak tokens or bodies')
      }
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), [])
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'out')), [])
      assert.deepEqual((await readAll(bus, human.token, 'local')).items, [])
    })
  })
})

// ── retries / transient failures ───────────────────────────────────────────

describe('bus-inbox transient failures (input stays in in/ and is retried)', () => {
  test('network error, 503 and stopped Bus keep the input in in/; the same file then delivers exactly once', async () => {
    const bus = await startBus({ entries: [human, agent] })
    let stub
    try {
      const spool = makeSpool(bus)
      writeInbound(spool.root, 'local', 'cmd.json', { payload: { text: 'retry after outage' } })
      const inFile = convPath(spool.root, 'local', 'in', 'cmd.json')
      const before = readFileSync(inFile, 'utf8')

      // 1) Wrong URL (closed loopback port): network error, nothing moved, nothing stored.
      const deadPort = await closedPort()
      const refused = await runInbox(spool.args(['--once'], spool.humanTokenFile, `http://127.0.0.1:${deadPort}`))
      assert.equal(refused.code, 1, refused.stderr)
      assert.equal(refused.summary.ok, false)
      assert.equal(refused.summary.done, 0)
      assert.equal(refused.summary.failed, 0)
      assert.equal(refused.summary.deferred, 1)
      const refusedIn = refused.summary.errors.find((entry) => entry.scope === 'in')
      const refusedOut = refused.summary.errors.find((entry) => entry.scope === 'out')
      assert.deepEqual(refusedIn, { conversation: 'local', scope: 'in', file: 'cmd.json', code: 'network_error' })
      assert.equal(refusedOut.code, 'network_error')
      assert.equal(readFileSync(inFile, 'utf8'), before, 'input must remain byte-identical in in/')
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), [])
      assert.deepEqual((await readAll(bus, human.token, 'local')).items, [])

      // 2) HTTP 503 stub: transient too (not a business 4xx), input still in in/.
      stub = await startUnavailableStub()
      const unavailable = await runInbox(spool.args(['--once'], spool.humanTokenFile, stub.url))
      assert.equal(unavailable.code, 1, unavailable.stderr)
      assert.equal(unavailable.summary.deferred, 1)
      assert.equal(unavailable.summary.failed, 0)
      assert.deepEqual(unavailable.summary.errors.find((entry) => entry.scope === 'in'), {
        conversation: 'local', scope: 'in', file: 'cmd.json', code: 'http_503', httpStatus: 503,
      })
      assert.ok(stub.requests.some((line) => line === 'POST /v1/messages'), 'the stub should have received the POST attempt')
      assert.equal(readFileSync(inFile, 'utf8'), before)
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), [])
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'failed')), [])

      // 3) The real Bus is back: the retained file is delivered once with a derived id.
      const recovered = await runInbox(spool.args(['--once']))
      assert.equal(recovered.code, 0, recovered.stderr)
      assert.equal(recovered.summary.done, 1)
      assert.equal(recovered.summary.deferred, 0)
      assert.equal(recovered.summary.failed, 0)
      let items = (await readAll(bus, human.token, 'local')).items
      assert.equal(items.length, 1)
      assert.match(items[0].id, DERIVED_ID_PATTERN)
      assert.equal(items[0].seq, 1)
      assert.deepEqual(items[0].payload, { text: 'retry after outage' })
      const receipt = readJson(convPath(spool.root, 'local', 'done', 'cmd.json.receipt.json'))
      assert.equal(receipt.ok, true)
      assert.equal(receipt.id, items[0].id)
      assert.equal(receipt.seq, 1)
      assert.equal(receipt.httpStatus, 200)
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'in')), [])
      assert.equal(readState(spool.root, 'local').out_cursor, 1)

      // 4) Bus stopped: a new input stays in in/ (and outbound fails transiently); restart on the same DB.
      await bus.stop()
      writeInbound(spool.root, 'local', 'cmd2.json', { payload: { text: 'after restart' } })
      const down = await runInbox(spool.args(['--once']))
      assert.equal(down.code, 1, down.stderr)
      assert.equal(down.summary.done, 0)
      assert.equal(down.summary.deferred, 1)
      assert.equal(down.summary.failed, 0)
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'in')), ['cmd2.json'])
      const downIn = down.summary.errors.find((entry) => entry.scope === 'in')
      assert.equal(downIn.code, 'network_error')
      assert.equal(downIn.file, 'cmd2.json')

      const restarted = await startBus({ dir: bus.dir, dbPath: bus.dbPath, principalsPath: bus.principalsPath })
      try {
        const up = await runInbox(spool.args(['--once'], spool.humanTokenFile, restarted.url))
        assert.equal(up.code, 0, up.stderr)
        assert.equal(up.summary.done, 1)
        assert.equal(up.summary.deferred, 0)
        items = (await readAll(restarted, human.token, 'local')).items
        assert.equal(items.length, 2)
        assert.equal(items[0].id, receipt.id, 'message stored before the restart is still the same row')
        assert.equal(items[0].seq, 1)
        assert.deepEqual(items[1].payload, { text: 'after restart' })
        assert.equal(items[1].seq, 2)
        assert.match(items[1].id, DERIVED_ID_PATTERN)
        assert.notEqual(items[1].id, items[0].id)
        assert.deepEqual(listNames(convPath(spool.root, 'local', 'in')), [])
        assert.equal(readState(spool.root, 'local').out_cursor, 2)
      } finally {
        await restarted.stop()
      }
    } finally {
      if (stub) await stub.close()
      await bus.stop()
      bus.cleanup()
    }
  })
})

// ── principal role ─────────────────────────────────────────────────────────

describe('bus-inbox principal role (the token decides; --principal-kind is informational)', () => {
  test('agent token posts status to an existing thread and the reply is exported to out/; human token cannot send status', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      // Human opens a thread through the Bus directly.
      const root = await postMessage(bus, human.token, { id: 'root-1', conversation: 'local', kind: 'command', payload: { text: 'start' } })
      assert.equal(root.status, 200, root.text)
      assert.equal(root.json.seq, 1)

      writeInbound(spool.root, 'local', 'agent-status.json', {
        id: 'agent-status',
        kind: 'status',
        thread: 'root-1',
        correlation_id: 'corr-9',
        payload: { text: 'working on it' },
      })
      // Deliberately mismatched informational flag: the agent token is what grants the role.
      const asAgent = await runInbox(spool.args(['--once', '--principal-kind', 'human'], spool.agentTokenFile))
      assert.equal(asAgent.code, 0, asAgent.stderr)
      assert.equal(asAgent.summary.ok, true)
      assert.equal(asAgent.summary.principal_kind, 'human')
      assert.equal(asAgent.summary.done, 1)
      assert.equal(asAgent.summary.outWritten, 1)
      assert.equal(asAgent.summary.conversations[0].outCursor, 2)

      const items = (await readAll(bus, human.token, 'local')).items
      assert.equal(items.length, 2)
      const status = items[1]
      assert.equal(status.seq, 2)
      assert.equal(status.id, 'agent-status')
      assert.deepEqual(status.from, { type: 'agent', id: 'orchestrator' })
      assert.equal(status.kind, 'status')
      assert.equal(status.thread, 'root-1')
      assert.equal(status.correlation_id, 'corr-9')
      assert.deepEqual(status.payload, { text: 'working on it' })

      const doneReceipt = readJson(convPath(spool.root, 'local', 'done', 'agent-status.json.receipt.json'))
      assert.equal(doneReceipt.ok, true)
      assert.equal(doneReceipt.id, 'agent-status')
      assert.equal(doneReceipt.seq, 2)
      assert.equal(doneReceipt.kind, 'status')
      assert.equal(doneReceipt.thread, 'root-1')
      assert.equal(doneReceipt.derived_id, false)

      // The agent's own status message is exported to out/ in the same round.
      const out = outMessages(spool.root, 'local')
      assert.deepEqual(out.map((entry) => entry.name), ['2-agent-status.json'])
      assert.deepEqual(out[0].message, status)

      // Human token + --principal-kind agent: still a human principal; sending status is 403.
      writeInbound(spool.root, 'local', 'claim-agent.json', {
        kind: 'status', thread: 'root-1', payload: { text: 'I claim to be an agent' },
      })
      const asHuman = await runInbox(spool.args(['--once', '--principal-kind', 'agent'], spool.humanTokenFile))
      assert.equal(asHuman.code, 1, asHuman.stderr)
      assert.equal(asHuman.summary.principal_kind, 'agent')
      assert.equal(asHuman.summary.failed, 1)
      assert.equal(asHuman.summary.done, 0)
      const entry = asHuman.summary.errors.find((e) => e.scope === 'in')
      assert.equal(entry.file, 'claim-agent.json')
      assert.equal(entry.code, 'forbidden_kind')
      assert.equal(entry.httpStatus, 403)
      const failure = readJson(convPath(spool.root, 'local', 'failed', 'claim-agent.json.error.json'))
      assert.equal(failure.error.code, 'forbidden_kind')
      assert.equal(failure.httpStatus, 403)
      assert.ok(!JSON.stringify(failure).includes('I claim to be an agent'))
      assert.equal((await readAll(bus, human.token, 'local')).items.length, 2, 'forbidden input must not be stored')
    })
  })
})

// ── outbound ───────────────────────────────────────────────────────────────

describe('bus-inbox outbound (agent messages -> out/<seq>-<safe id>.json)', () => {
  test('exports only agent messages, persists the cursor, does not rewrite or duplicate, and catches up after downtime', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)

      // 1) Deliver a human command through the inbox before any agent replies exist.
      writeInbound(spool.root, 'local', '01-first.json', { id: 'root-1', payload: { text: 'do the thing' } })
      const first = await runInbox(spool.args(['--once']))
      assert.equal(first.code, 0, first.stderr)
      assert.equal(first.summary.done, 1)
      assert.equal(first.summary.outWritten, 0)
      assert.equal(first.summary.conversations[0].outCursor, 1)
      assert.deepEqual(outMessages(spool.root, 'local'), [])
      assert.equal(readState(spool.root, 'local').out_cursor, 1)

      // 2) Agent writes status + result (and a human writes another command) while the adapter is not running.
      const statusRes = await postMessage(bus, agent.token, {
        id: 'status-1', conversation: 'local', thread: 'root-1', kind: 'status',
        payload: { text: 'working on it' }, correlation_id: 'corr-s',
      })
      assert.equal(statusRes.status, 200, statusRes.text)
      const resultRes = await postMessage(bus, agent.token, {
        id: 'res:1@node', conversation: 'local', thread: 'root-1', kind: 'result',
        payload: { text: '完成了 ✅' },
      })
      assert.equal(resultRes.status, 200, resultRes.text)
      const humanNote = await postMessage(bus, human.token, {
        id: 'note-1', conversation: 'local', thread: 'root-1', kind: 'command', payload: { text: 'human note, not a reply' },
      })
      assert.equal(humanNote.status, 200, humanNote.text)
      assert.deepEqual([statusRes.json.seq, resultRes.json.seq, humanNote.json.seq], [2, 3, 4])

      // 3) One run exports both agent messages, skips human ones, advances past all of them.
      const exported = await runInbox(spool.args(['--once']))
      assert.equal(exported.code, 0, exported.stderr)
      assert.equal(exported.summary.done, 0)
      assert.equal(exported.summary.outWritten, 2)
      assert.equal(exported.summary.conversations[0].outCursor, 4)
      const outDir = convPath(spool.root, 'local', 'out')
      const outNames = jsonFiles(outDir)
      const unsafeName = outNames.find((name) => name.startsWith('3-res_1_node-'))
      assert.ok(unsafeName, `expected sanitized file name for id "res:1@node", got ${JSON.stringify(outNames)}`)
      assert.match(unsafeName, /^3-res_1_node-[0-9a-f]{8}\.json$/)
      assert.deepEqual(outNames, ['2-status-1.json', unsafeName].sort())

      // Only agent messages; full envelopes identical to the Bus REST objects.
      const busItems = (await readAll(bus, human.token, 'local')).items
      assert.equal(busItems.length, 4)
      const statusOut = readJson(join(outDir, '2-status-1.json'))
      const resultOut = readJson(join(outDir, unsafeName))
      assert.deepEqual(statusOut, busItems[1])
      assert.deepEqual(resultOut, busItems[2])
      assert.equal(statusOut.from.type, 'agent')
      assert.equal(resultOut.from.type, 'agent')
      assert.equal(resultOut.id, 'res:1@node', 'the file keeps the original message id inside')
      assert.deepEqual(resultOut.payload, { text: '完成了 ✅' })
      assert.equal(statusOut.seq, 2)
      assert.equal(resultOut.seq, 3)
      for (const name of outNames) {
        assert.equal(name.includes(':'), false, 'Windows-safe file name must not contain a colon')
        assert.equal(name.includes('@'), false, 'Windows-safe file name must not contain @')
      }
      assert.equal(readState(spool.root, 'local').out_cursor, 4)
      // No temporary files are left behind in out/.
      assert.deepEqual(outNames.filter((name) => name.startsWith('.') || !name.endsWith('.json')), [])

      // 4) Running again writes nothing and leaves out/ files byte- and mtime-identical.
      const mtimesBefore = Object.fromEntries(outNames.map((name) => [name, statSync(join(outDir, name)).mtimeMs]))
      const again = await runInbox(spool.args(['--once']))
      assert.equal(again.code, 0, again.stderr)
      assert.equal(again.summary.outWritten, 0)
      assert.equal(again.summary.conversations[0].outCursor, 4)
      assert.deepEqual(jsonFiles(outDir), outNames)
      for (const name of outNames) {
        assert.equal(statSync(join(outDir, name)).mtimeMs, mtimesBefore[name], `${name} should not be rewritten when the cursor already covers it`)
      }
      assert.equal(readState(spool.root, 'local').out_cursor, 4)

      // 5) A new agent result after the cursor is exported alone; older files stay untouched.
      const later = await postMessage(bus, agent.token, {
        id: 'result-2', conversation: 'local', thread: 'root-1', kind: 'result', payload: { text: 'more' },
      })
      assert.equal(later.status, 200, later.text)
      assert.equal(later.json.seq, 5)
      const incremental = await runInbox(spool.args(['--once']))
      assert.equal(incremental.code, 0, incremental.stderr)
      assert.equal(incremental.summary.outWritten, 1)
      assert.equal(incremental.summary.conversations[0].outCursor, 5)
      const afterNames = jsonFiles(outDir)
      assert.deepEqual(afterNames, ['2-status-1.json', unsafeName, '5-result-2.json'].sort())
      assert.deepEqual(readJson(join(outDir, '5-result-2.json')), later.json)
      for (const name of outNames) {
        assert.equal(statSync(join(outDir, name)).mtimeMs, mtimesBefore[name], `${name} must not be rewritten on incremental catch-up`)
      }
      assert.equal(readState(spool.root, 'local').out_cursor, 5)

      // 6) A human message beyond the cursor advances the cursor without producing an out file.
      const humanTwo = await postMessage(bus, human.token, {
        id: 'note-2', conversation: 'local', thread: 'root-1', kind: 'command', payload: { text: 'another human note' },
      })
      assert.equal(humanTwo.status, 200, humanTwo.text)
      assert.equal(humanTwo.json.seq, 6)
      const humanOnly = await runInbox(spool.args(['--once']))
      assert.equal(humanOnly.code, 0, humanOnly.stderr)
      assert.equal(humanOnly.summary.outWritten, 0)
      assert.equal(humanOnly.summary.conversations[0].outCursor, 6)
      assert.deepEqual(jsonFiles(outDir), afterNames)
      assert.equal(readState(spool.root, 'local').out_cursor, 6)
    })
  })

  test('sanitizes reserved/unsafe ids: runs via an agent inbox and writes a Windows-safe out file name', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      const rootRes = await postMessage(bus, human.token, { id: 'root-x', conversation: 'local', kind: 'command', payload: { text: 'go' } })
      assert.equal(rootRes.status, 200, rootRes.text)
      // Agent inbox input: kind status, thread root-x, explicit id "CON" (reserved device name on Windows).
      writeInbound(spool.root, 'local', 'status.json', { id: 'CON', kind: 'status', thread: 'root-x', payload: { text: 'reserved id' } })
      const run = await runInbox(spool.args(['--once'], spool.agentTokenFile))
      assert.equal(run.code, 0, run.stderr)
      assert.equal(run.summary.outWritten, 1)
      const outNames = jsonFiles(convPath(spool.root, 'local', 'out'))
      assert.equal(outNames.length, 1)
      assert.match(outNames[0], /^2-CON-[0-9a-f]{8}\.json$/)
      const exported = readJson(convPath(spool.root, 'local', 'out', outNames[0]))
      assert.equal(exported.id, 'CON')
      assert.equal(exported.seq, 2)
      assert.equal(exported.kind, 'status')
      assert.deepEqual(exported.from, { type: 'agent', id: 'orchestrator' })
      assert.deepEqual(exported.payload, { text: 'reserved id' })
    })
  })

  test('state handling: corrupt state is reported without blocking inbound; reset rebuilds out/; ahead cursor is flagged', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      const rootRes = await postMessage(bus, human.token, { id: 'root-s', conversation: 'local', kind: 'command', payload: { text: 'state test root' } })
      assert.equal(rootRes.status, 200, rootRes.text)
      const statusRes = await postMessage(bus, agent.token, { id: 'status-s', conversation: 'local', thread: 'root-s', kind: 'status', payload: { text: 'one' } })
      assert.equal(statusRes.status, 200, statusRes.text)
      const resultRes = await postMessage(bus, agent.token, { id: 'result-s', conversation: 'local', thread: 'root-s', kind: 'result', payload: { text: 'two' } })
      assert.equal(resultRes.status, 200, resultRes.text)

      const statePath = convPath(spool.root, 'local', 'state.json')
      mkdirSync(convPath(spool.root, 'local', 'in'), { recursive: true })
      writeFileSync(statePath, '{ definitely not valid state')
      writeInbound(spool.root, 'local', 'cmd.json', { id: 'cmd-after-state', payload: { text: 'inbound still works' } })

      // Corrupt state: inbound is still delivered; outbound reports state_invalid; nothing written to out/.
      const corrupt = await runInbox(spool.args(['--once']))
      assert.equal(corrupt.code, 1, corrupt.stderr)
      assert.equal(corrupt.summary.done, 1)
      assert.equal(corrupt.summary.outWritten, 0)
      assert.deepEqual(corrupt.summary.errors, [{ conversation: 'local', scope: 'out', code: 'state_invalid' }])
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'out')), [])
      assert.equal(readFileSync(statePath, 'utf8'), '{ definitely not valid state', 'a corrupt state file is left for the operator')
      assert.equal((await readAll(bus, human.token, 'local')).items.length, 4)
      assert.deepEqual(listNames(convPath(spool.root, 'local', 'done')), ['cmd.json', 'cmd.json.receipt.json'])

      // Operator resets the cursor to 0: retained agent history (seq 2 and 3) is rebuilt into out/.
      writeFileSync(statePath, JSON.stringify({ schema_version: 1, conversation: 'local', out_cursor: 0 }))
      const rebuilt = await runInbox(spool.args(['--once']))
      assert.equal(rebuilt.code, 0, rebuilt.stderr)
      assert.equal(rebuilt.summary.done, 0)
      assert.equal(rebuilt.summary.outWritten, 2)
      assert.equal(rebuilt.summary.conversations[0].outCursor, 4)
      let outNames = jsonFiles(convPath(spool.root, 'local', 'out'))
      assert.deepEqual(outNames, ['2-status-s.json', '3-result-s.json'])
      assert.deepEqual(outMessages(spool.root, 'local').map((entry) => entry.message.seq), [2, 3])
      assert.equal(readState(spool.root, 'local').out_cursor, 4)

      // Cursor ahead of the Bus head_seq (e.g. state copied from another DB / DB restored to an older snapshot):
      // flagged as cursor_ahead instead of silently skipping future replies.
      writeFileSync(statePath, JSON.stringify({ schema_version: 1, conversation: 'local', out_cursor: 999, updated_at: '2026-01-01T00:00:00.000Z' }))
      const ahead = await runInbox(spool.args(['--once']))
      assert.equal(ahead.code, 1, ahead.stderr)
      assert.equal(ahead.summary.ok, false)
      assert.equal(ahead.summary.outWritten, 0)
      assert.deepEqual(ahead.summary.errors, [{ conversation: 'local', scope: 'out', code: 'cursor_ahead' }])
      assert.equal(ahead.summary.conversations[0].outCursor, 999)
      assert.deepEqual(jsonFiles(convPath(spool.root, 'local', 'out')), outNames)
      assert.equal(readState(spool.root, 'local').out_cursor, 999)

      // State with the wrong conversation / schema version is rejected as state_invalid too.
      writeFileSync(statePath, JSON.stringify({ schema_version: 2, conversation: 'local', out_cursor: 1 }))
      const wrongSchema = await runInbox(spool.args(['--once']))
      assert.equal(wrongSchema.code, 1)
      assert.deepEqual(wrongSchema.summary.errors, [{ conversation: 'local', scope: 'out', code: 'state_invalid' }])
      writeFileSync(statePath, JSON.stringify({ schema_version: 1, conversation: 'other', out_cursor: 1 }))
      const wrongConv = await runInbox(spool.args(['--once']))
      assert.equal(wrongConv.code, 1)
      assert.deepEqual(wrongConv.summary.errors, [{ conversation: 'local', scope: 'out', code: 'state_invalid' }])

      // Deleting state.json is the documented rebuild path: cursor restarts at 0, same-named files are rewritten atomically.
      unlinkSync(statePath)
      const rebuildAgain = await runInbox(spool.args(['--once']))
      assert.equal(rebuildAgain.code, 0, rebuildAgain.stderr)
      assert.equal(rebuildAgain.summary.outWritten, 2)
      assert.equal(rebuildAgain.summary.conversations[0].outCursor, 4)
      assert.deepEqual(jsonFiles(convPath(spool.root, 'local', 'out')), outNames)
      assert.equal(readState(spool.root, 'local').out_cursor, 4)
    })
  })

  test('paginates beyond 200 messages without duplicates or gaps', { timeout: 120_000 }, async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      const rootRes = await postMessage(bus, human.token, { id: 'page-root', conversation: 'local', kind: 'command', payload: { text: 'page root' } })
      assert.equal(rootRes.status, 200, rootRes.text)
      const TOTAL_AGENT = 204 // plus the human root => 205 messages, two pages (200 + 5)
      for (let i = 0; i < TOTAL_AGENT; i++) {
        const id = `a-${String(i).padStart(3, '0')}`
        const res = await postMessage(bus, agent.token, { id, conversation: 'local', thread: 'page-root', kind: 'status', payload: { text: `update ${i}` } })
        assert.equal(res.status, 200, `post ${id}: ${res.status} ${res.text}`)
        assert.equal(res.json.seq, i + 2)
      }
      mkdirSync(convPath(spool.root, 'local', 'in'), { recursive: true })

      const first = await runInbox(spool.args(['--once']))
      assert.equal(first.code, 0, first.stderr)
      assert.equal(first.summary.done, 0)
      assert.equal(first.summary.outWritten, TOTAL_AGENT)
      assert.equal(first.summary.conversations[0].outCursor, 205)
      const outDir = convPath(spool.root, 'local', 'out')
      let names = jsonFiles(outDir)
      assert.equal(names.length, TOTAL_AGENT)
      assert.ok(names.includes('2-a-000.json'))
      assert.ok(names.includes('205-a-203.json'))
      assert.equal(names.includes('1-page-root.json'), false, 'the human root is never exported')
      assert.deepEqual(readJson(join(outDir, '2-a-000.json')).payload, { text: 'update 0' })
      assert.deepEqual(readJson(join(outDir, '205-a-203.json')).payload, { text: 'update 203' })
      assert.equal(readState(spool.root, 'local').out_cursor, 205)
      const mtimeFirst = statSync(join(outDir, '2-a-000.json')).mtimeMs

      // One more agent message lands on the next page: only the new file is written.
      const next = await postMessage(bus, agent.token, { id: 'a-204', conversation: 'local', thread: 'page-root', kind: 'result', payload: { text: 'last one' } })
      assert.equal(next.status, 200, next.text)
      assert.equal(next.json.seq, 206)
      const second = await runInbox(spool.args(['--once']))
      assert.equal(second.code, 0, second.stderr)
      assert.equal(second.summary.outWritten, 1)
      assert.equal(second.summary.conversations[0].outCursor, 206)
      names = jsonFiles(outDir)
      assert.equal(names.length, TOTAL_AGENT + 1)
      assert.ok(names.includes('206-a-204.json'))
      assert.equal(statSync(join(outDir, '2-a-000.json')).mtimeMs, mtimeFirst, 'earlier pages must not be rewritten')
      assert.equal(readState(spool.root, 'local').out_cursor, 206)
    })
  })
})

// ── conversations ──────────────────────────────────────────────────────────

describe('bus-inbox conversations (--conversation filter and <root> discovery)', () => {
  test('--conversation restricts inbound and outbound; default discovers every <root>/<id>/ with in/', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      writeInbound(spool.root, 'alpha', '01-alpha.json', { id: 'alpha-root', payload: { text: 'alpha command' } })
      writeInbound(spool.root, 'beta', '01-beta.json', { payload: { text: 'beta command' } })
      // Directories that must not be treated as conversations.
      mkdirSync(convPath(spool.root, 'notes'), { recursive: true })
      writeFileSync(convPath(spool.root, 'notes', 'readme.txt'), 'not a conversation')
      writeInbound(spool.root, '.hidden', 'x.json', { payload: { text: 'hidden dir' } })
      writeInbound(spool.root, 'bad name', 'x.json', { payload: { text: 'invalid conversation id' } })

      // 1) --conversation alpha: only alpha is touched; beta's input and dirs are untouched.
      const alphaOnly = await runInbox(spool.args(['--once', '--conversation', 'alpha']))
      assert.equal(alphaOnly.code, 0, alphaOnly.stderr)
      assert.deepEqual(alphaOnly.summary.conversations.map((c) => c.conversation), ['alpha'])
      assert.equal(alphaOnly.summary.done, 1)
      assert.equal(alphaOnly.summary.outWritten, 0)
      assert.equal(alphaOnly.summary.conversations[0].outCursor, 1)
      assert.deepEqual(listNames(convPath(spool.root, 'alpha', 'in')), [])
      assert.deepEqual(listNames(convPath(spool.root, 'beta', 'in')), ['01-beta.json'])
      assert.equal(existsSync(convPath(spool.root, 'beta', 'done')), false, 'unselected conversations are not even prepared')
      assert.equal(existsSync(convPath(spool.root, 'beta', 'out')), false)
      assert.equal((await readAll(bus, human.token, 'beta')).items.length, 0)
      const alphaMessages = (await readAll(bus, human.token, 'alpha')).items
      assert.equal(alphaMessages.length, 1)
      assert.equal(alphaMessages[0].id, 'alpha-root')

      // 2) Agent reply in alpha arrives; another --conversation alpha run exports it but still leaves beta alone.
      const alphaStatus = await postMessage(bus, agent.token, { id: 'alpha-status', conversation: 'alpha', thread: 'alpha-root', kind: 'status', payload: { text: 'alpha progress' } })
      assert.equal(alphaStatus.status, 200, alphaStatus.text)
      assert.equal(alphaStatus.json.seq, 2)
      const alphaAgain = await runInbox(spool.args(['--once', '--conversation', 'alpha']))
      assert.equal(alphaAgain.code, 0, alphaAgain.stderr)
      assert.equal(alphaAgain.summary.outWritten, 1)
      assert.equal(alphaAgain.summary.done, 0)
      assert.deepEqual(jsonFiles(convPath(spool.root, 'alpha', 'out')), ['2-alpha-status.json'])
      assert.deepEqual(listNames(convPath(spool.root, 'beta', 'in')), ['01-beta.json'])

      // 3) Default discovery: alpha and beta (sorted), skipping notes/, .hidden/ and 'bad name/'.
      const all = await runInbox(spool.args(['--once']))
      assert.equal(all.code, 0, all.stderr)
      assert.deepEqual(all.summary.conversations.map((c) => c.conversation), ['alpha', 'beta'])
      assert.equal(all.summary.done, 1)
      assert.equal(all.summary.outWritten, 0)
      const alphaSummary = all.summary.conversations.find((c) => c.conversation === 'alpha')
      const betaSummary = all.summary.conversations.find((c) => c.conversation === 'beta')
      assert.equal(alphaSummary.done, 0)
      assert.equal(alphaSummary.outWritten, 0)
      assert.equal(alphaSummary.outCursor, 2)
      assert.equal(betaSummary.done, 1)
      assert.equal(betaSummary.outCursor, 1)
      assert.deepEqual(jsonFiles(convPath(spool.root, 'alpha', 'out')), ['2-alpha-status.json'], 'alpha out/ must not be rewritten')
      assert.deepEqual(listNames(convPath(spool.root, 'beta', 'in')), [])
      const betaMessages = (await readAll(bus, human.token, 'beta')).items
      assert.equal(betaMessages.length, 1)
      assert.match(betaMessages[0].id, DERIVED_ID_PATTERN)
      assert.deepEqual(betaMessages[0].payload, { text: 'beta command' })
      assert.equal(readState(spool.root, 'beta').out_cursor, 1)

      // 4) Beta's agent reply is exported on the next default run; alpha stays at its cursor.
      const betaStatus = await postMessage(bus, agent.token, {
        id: 'beta-status', conversation: 'beta', thread: betaMessages[0].id, kind: 'result', payload: { text: 'beta done' },
      })
      assert.equal(betaStatus.status, 200, betaStatus.text)
      const allAgain = await runInbox(spool.args(['--once']))
      assert.equal(allAgain.code, 0, allAgain.stderr)
      assert.deepEqual(allAgain.summary.conversations.map((c) => c.conversation), ['alpha', 'beta'])
      assert.equal(allAgain.summary.outWritten, 1)
      assert.deepEqual(jsonFiles(convPath(spool.root, 'beta', 'out')), ['2-beta-status.json'])
      assert.equal(readState(spool.root, 'beta').out_cursor, 2)
      assert.equal(readState(spool.root, 'alpha').out_cursor, 2)

      // 5) Ignored directories were never modified.
      assert.deepEqual(listNames(convPath(spool.root, 'notes')), ['readme.txt'])
      assert.deepEqual(listNames(convPath(spool.root, '.hidden', 'in')), ['x.json'])
      assert.deepEqual(listNames(convPath(spool.root, 'bad name', 'in')), ['x.json'])
      assert.equal(existsSync(convPath(spool.root, '.hidden', 'done')), false)
      assert.equal(existsSync(convPath(spool.root, 'bad name', 'done')), false)
      assert.ok(!allAgain.stdout.includes('hidden dir') && !allAgain.stdout.includes('invalid conversation id'))

      // 6) Explicit --conversation for a brand-new conversation prepares its directories and is a clean no-op.
      const brandNew = await runInbox(spool.args(['--once', '--conversation', 'gamma']))
      assert.equal(brandNew.code, 0, brandNew.stderr)
      assert.deepEqual(brandNew.summary.conversations.map((c) => c.conversation), ['gamma'])
      assert.equal(brandNew.summary.ok, true)
      assert.equal(brandNew.summary.conversations[0].outCursor, 0)
      for (const sub of ['in', 'done', 'failed', 'out']) {
        assert.equal(existsSync(convPath(spool.root, 'gamma', sub)), true, `gamma/${sub} should be created`)
      }
      assert.equal(existsSync(convPath(spool.root, 'gamma', 'state.json')), false)
    })
  })
})

// ── daemon mode ────────────────────────────────────────────────────────────

describe('bus-inbox daemon mode (no --once: poll every --interval)', () => {
  test('polls repeatedly without restart, handles new inputs and agent replies, and can be stopped', { timeout: 60_000 }, async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      const daemon = spawnInbox(spool.args(['--interval', '80']))
      try {
        // Round 1 happens immediately; then new inputs are picked up by later polls.
        writeInbound(spool.root, 'local', '01-poll.json', { id: 'poll-root', payload: { text: 'polled command' } })
        await waitFor('inbound file delivered in daemon mode', () => {
          const done = convPath(spool.root, 'local', 'done', '01-poll.json')
          const receipt = convPath(spool.root, 'local', 'done', '01-poll.json.receipt.json')
          return existsSync(done) && existsSync(receipt) && readJson(receipt).seq === 1
        })
        const firstMessages = (await readAll(bus, human.token, 'local')).items
        assert.equal(firstMessages.length, 1)
        assert.equal(firstMessages[0].id, 'poll-root')

        // Agent reply written while the daemon keeps polling -> exported without a restart.
        const statusRes = await postMessage(bus, agent.token, {
          id: 'poll-status', conversation: 'local', thread: 'poll-root', kind: 'status', payload: { text: 'daemon progress' },
        })
        assert.equal(statusRes.status, 200, statusRes.text)
        await waitFor('agent status exported in daemon mode', () => {
          const path = convPath(spool.root, 'local', 'out', '2-poll-status.json')
          return existsSync(path) && readJson(path).payload.text === 'daemon progress'
        })
        assert.equal(readState(spool.root, 'local').out_cursor, 2)

        // A second input is delivered by a later poll; the first is not re-sent.
        writeInbound(spool.root, 'local', '02-poll.json', { payload: { text: 'second polled command' } })
        await waitFor('second inbound file delivered', () => {
          const receipt = convPath(spool.root, 'local', 'done', '02-poll.json.receipt.json')
          return existsSync(receipt) && readJson(receipt).seq === 3
        })
        // The receipt is written during inbound; the outbound cursor is persisted later in the same round.
        await waitFor('out cursor advanced to 3', () => {
          try { return readState(spool.root, 'local').out_cursor === 3 } catch { return false }
        })
        const messages = (await readAll(bus, human.token, 'local')).items
        assert.deepEqual(messages.map((m) => m.seq), [1, 2, 3])
        assert.equal(messages[0].id, 'poll-root')
        assert.equal(messages[1].id, 'poll-status')
        assert.match(messages[2].id, DERIVED_ID_PATTERN)
        assert.equal(readState(spool.root, 'local').out_cursor, 3)
        assert.deepEqual(jsonFiles(convPath(spool.root, 'local', 'out')), ['2-poll-status.json'])
        assert.equal(daemon.exitInfo, null, 'the daemon must still be running')

        // Let at least one idle poll complete, then stop it.
        await sleep(200)
        assert.equal(daemon.exitInfo, null)
      } finally {
        await daemon.stop()
      }
      const lines = daemon.stdout().split(/\r?\n/).filter((line) => line.length > 0)
      assert.ok(lines.length >= 3, `expected repeated round summaries, got ${lines.length}: ${daemon.stdout()}`)
      const summaries = lines.map((line) => JSON.parse(line))
      for (const summary of summaries) {
        assert.equal(summary.event, 'round')
        assert.equal(summary.ok, true, `every round should be clean: ${JSON.stringify(summary.errors)}`)
      }
      assert.deepEqual(summaries.map((s) => s.round).slice(0, 4), [1, 2, 3, 4].slice(0, Math.min(4, summaries.length)))
      assert.equal(summaries.reduce((total, s) => total + s.done, 0), 2, 'each input is delivered exactly once across all rounds')
      assert.equal(summaries.reduce((total, s) => total + s.outWritten, 0), 1, 'each agent reply is exported exactly once across all rounds')
      assert.equal(daemon.stderr(), '')
    })
  })

  test('exits nonzero on fatal configuration errors even in daemon mode (unreadable root)', async () => {
    const dir = makeTempDir('lsb-inbox-fatal-')
    try {
      const notADirectory = join(dir, 'file-not-dir')
      writeFileSync(notADirectory, 'x')
      const tokenFile = join(dir, 'token.txt')
      writeFileSync(tokenFile, `${human.token}\n`)
      const result = await runInbox(['--root', notADirectory, '--url', 'http://127.0.0.1:1', '--token-file', tokenFile, '--interval', '100'])
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.ok(result.stderr.includes('--root'))
      assert.ok(!result.stderr.includes(human.token))
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})

// ── environment defaults ───────────────────────────────────────────────────

describe('bus-inbox environment defaults', () => {
  test('LOCAL_SESSION_BUS_URL / LOCAL_SESSION_BUS_TOKEN_FILE / LOCAL_SESSION_BUS_INBOX_ROOT stand in for flags', async () => {
    await withBus(async (bus) => {
      const spool = makeSpool(bus)
      writeInbound(spool.root, 'env', '01-env.json', { id: 'env-root', payload: { text: 'from env defaults' } })
      const result = await runInbox(['--once'], {
        env: {
          LOCAL_SESSION_BUS_URL: `${bus.url}/`,
          LOCAL_SESSION_BUS_TOKEN_FILE: spool.humanTokenFile,
          LOCAL_SESSION_BUS_INBOX_ROOT: spool.root,
        },
      })
      assert.equal(result.code, 0, result.stderr)
      assert.equal(result.summary.done, 1)
      assert.equal(result.summary.conversations[0].conversation, 'env')
      const items = (await readAll(bus, human.token, 'env')).items
      assert.equal(items.length, 1)
      assert.equal(items[0].id, 'env-root')
      assert.equal(readJson(convPath(spool.root, 'env', 'done', '01-env.json.receipt.json')).seq, 1)

      // An explicit flag wins over the environment.
      writeInbound(spool.root, 'local', '02-local.json', { id: 'local-root', payload: { text: 'flag wins' } })
      const flagged = await runInbox(['--once', '--root', spool.root, '--url', bus.url, '--token-file', spool.humanTokenFile, '--conversation', 'local'], {
        env: { LOCAL_SESSION_BUS_URL: 'http://127.0.0.1:1', LOCAL_SESSION_BUS_TOKEN_FILE: join(spool.tokens, 'missing.token'), LOCAL_SESSION_BUS_INBOX_ROOT: join(bus.dir, 'nowhere') },
      })
      assert.equal(flagged.code, 0, flagged.stderr)
      assert.deepEqual(flagged.summary.conversations.map((c) => c.conversation), ['local'])
      const localItems = (await readAll(bus, human.token, 'local')).items
      assert.equal(localItems.length, 1)
      assert.equal(localItems[0].id, 'local-root')
    })
  })
})
