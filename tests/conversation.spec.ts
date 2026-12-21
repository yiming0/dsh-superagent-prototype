/** The Conversation management proxy against a real Local Session Bus: message pages, command sending, approvals, error mapping and token safety. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import type { ConversationApprovalList, ConversationMessagePage } from '../src/app/conversation.ts'
import { SettingsSchema } from '../src/policy.ts'

const ROOT = resolve(import.meta.dirname, '..')
const BUS_ENTRY = join(ROOT, 'local-session-bus', 'bin', 'bus.mjs')
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* Best-effort teardown of an already failed test. */ }
  }
})
const tempDirectory = (prefix: string): string => {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}
const parseJson = (text: string): unknown => { try { return JSON.parse(text) } catch { return text } }

interface Bus {
  url: string
  directory: string
  tokens: { human: string; agent: string }
  agentTokenFile: string
  humanTokenFile: string
  request(token: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: unknown; text: string }>
  message(token: string, body: unknown): Promise<{ status: number; body: unknown }>
}
/** Starts a real Local Session Bus child process on an ephemeral loopback port with fresh human/agent token files. */
async function startBus(): Promise<Bus> {
  const directory = tempDirectory('conversation-bus-')
  const tokens = { human: `human-${randomBytes(16).toString('hex')}`, agent: `agent-${randomBytes(24).toString('hex')}` }
  const principals = join(directory, 'principals.json')
  writeFileSync(principals, JSON.stringify([{ id: 'alice', kind: 'human', token: tokens.human }, { id: 'orchestrator', kind: 'agent', token: tokens.agent }]))
  const agentTokenFile = join(directory, 'orchestrator.token')
  const humanTokenFile = join(directory, 'alice.token')
  // A trailing newline must be trimmed before the token becomes a Bearer header.
  writeFileSync(agentTokenFile, `${tokens.agent}\n`)
  writeFileSync(humanTokenFile, `${tokens.human}\n`)
  const child: ChildProcess = spawn(process.execPath, [BUS_ENTRY, '--host', '127.0.0.1', '--port', '0', '--db', join(directory, 'bus.sqlite'),
    '--principals', principals, '--port-file', join(directory, 'bus.port.json')], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr!.setEncoding('utf8')
  child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000) })
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>(done => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } done() }, 4000)
      child.once('exit', () => { clearTimeout(timer); done() })
      child.kill()
    })
  }
  cleanups.push(stop)
  const info = await new Promise<{ url: string }>((resolvePromise, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error(`Bus did not report its port: ${stderr}`)), 20_000)
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      out += chunk
      const line = out.split('\n').find(item => item.startsWith('LOCAL_SESSION_BUS_LISTENING '))
      if (!line) return
      clearTimeout(timer)
      try { resolvePromise(JSON.parse(line.slice('LOCAL_SESSION_BUS_LISTENING '.length)) as { url: string }) }
      catch (error) { reject(error) }
    })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Bus exited with ${String(code)}: ${stderr}`)) })
  })
  const request: Bus['request'] = async (token, method, path, body) => {
    const response = await fetch(`${info.url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
      ...body === undefined ? {} : { 'Content-Type': 'application/json' } }, ...body === undefined ? {} : { body: JSON.stringify(body) } })
    const text = await response.text()
    return { status: response.status, body: parseJson(text), text }
  }
  return { url: info.url, directory, tokens, agentTokenFile, humanTokenFile, request,
    async message(token, body) { const result = await request(token, 'POST', '/v1/messages', body); return { status: result.status, body: result.body } } }
}

/** Stored settings with a localsession Source pointing at the test Bus; pass `operatorTokenFile: ''` to leave it unset. */
function settingsWith(bus: Bus, overrides: { operatorTokenFile?: string; tokenFile?: string; busUrl?: string;
  conversations?: { id: string; listen: 'mentions' | 'all' }[] } = {}) {
  return SettingsSchema.parse({ sources: { localsession: { enabled: true, config: {
    busUrl: overrides.busUrl ?? bus.url, tokenFile: overrides.tokenFile ?? bus.agentTokenFile,
    operatorTokenFile: overrides.operatorTokenFile ?? bus.humanTokenFile,
    conversations: overrides.conversations ?? [{ id: 'local-demo', listen: 'mentions' }], pollSeconds: 2,
  } } } })
}
type Settings = ReturnType<typeof settingsWith>

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mounts the management routes on a fake loopback web server; `settings` may be a getter so tests can change stored values. */
function serve(settings: Settings | (() => Settings)) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  const store = { settings: () => typeof settings === 'function' ? settings() : settings }
  registerHttp(ctx as never, { ready: Promise.resolve(), store } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0
    let text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> & { items?: unknown[] }, text }
  }
}

/** Seeds a human command, an agent status and an agent result in the real Bus. */
async function seedMessages(bus: Bus): Promise<void> {
  expect((await bus.message(bus.tokens.human, { id: 'cmd-1', conversation: 'local-demo', kind: 'command', payload: { text: 'Please fix the login page' } })).status).toBe(200)
  expect((await bus.message(bus.tokens.agent, { id: 'st-1', conversation: 'local-demo', thread: 'cmd-1', kind: 'status', payload: { text: 'Looking at the failing test' } })).status).toBe(200)
  expect((await bus.message(bus.tokens.agent, { id: 'res-1', conversation: 'local-demo', thread: 'cmd-1', kind: 'result', payload: { text: 'Fixed and verified' } })).status).toBe(200)
}
async function seedApproval(bus: Bus, id: string, summary: string, action: Record<string, unknown> = { tool: 'pwsh', command: 'pnpm test' }): Promise<void> {
  const posted = await bus.request(bus.tokens.agent, 'POST', '/v1/approvals', { id, conversation: 'local-demo', thread: 'cmd-1', summary,
    action, correlation_id: 't1' })
  expect(posted.status, posted.text).toBe(200)
}

interface StubRequest { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string }
function startStub(respond: (request: StubRequest) => { status: number; body?: unknown }): Promise<{ origin: string; requests: StubRequest[] }> {
  return new Promise((resolvePromise, reject) => {
    const requests: StubRequest[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => { body += chunk })
      req.on('end', () => {
        const request = { method: req.method, url: req.url, headers: req.headers, body }
        requests.push(request)
        const reply = respond(request)
        res.writeHead(reply.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(reply.body ?? {}))
      })
    })
    server.on('error', reject)
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
    })
    server.listen(0, '127.0.0.1', () => { const address = server.address() as AddressInfo
      resolvePromise({ origin: `http://127.0.0.1:${address.port}`, requests }) })
  })
}

describe('conversation management API', () => {
  it('lists configured conversation messages in seq order with the agent token, newest window and cursor pages', async () => {
    const bus = await startBus()
    await seedMessages(bus)
    const call = serve(settingsWith(bus))
    const page = await call('GET', 'localsession/messages?conversation=local-demo')
    expect(page.status).toBe(200)
    const body = page.body as unknown as ConversationMessagePage
    expect(body.items.map(message => [message.seq, message.from, message.kind, message.payload.text])).toEqual([
      [1, { type: 'human', id: 'alice' }, 'command', 'Please fix the login page'],
      [2, { type: 'agent', id: 'orchestrator' }, 'status', 'Looking at the failing test'],
      [3, { type: 'agent', id: 'orchestrator' }, 'result', 'Fixed and verified'],
    ])
    expect(body.items[0]!.created_at).toEqual(expect.any(String))
    expect(body).toMatchObject({ next_seq: 3, head_seq: 3 })
    for (const token of [bus.tokens.human, bus.tokens.agent]) expect(page.text).not.toContain(token)

    // Without a cursor the newest window is returned, still in ascending seq order.
    const tail = await call('GET', 'localsession/messages?conversation=local-demo&limit=2')
    expect(tail.status).toBe(200)
    expect((tail.body.items as { seq: number }[]).map(message => message.seq)).toEqual([2, 3])
    // With a cursor it returns the page strictly after it.
    const after = await call('GET', 'localsession/messages?conversation=local-demo&after_seq=1&limit=1')
    expect(after.body).toMatchObject({ items: [{ seq: 2 }], next_seq: 2, head_seq: 3 })
    const empty = await call('GET', 'localsession/messages?conversation=local-demo&after_seq=3')
    expect(empty.body).toMatchObject({ items: [], next_seq: 3, head_seq: 3 })

    // Same-origin protection covers the new routes, and every parameter is zod-validated.
    expect(await call('GET', 'localsession/messages?conversation=local-demo', undefined, { 'x-orchestrator-request': undefined }))
      .toMatchObject({ status: 403 })
    expect(await call('GET', 'localsession/messages')).toMatchObject({ status: 400, body: { error: expect.stringContaining('conversation') } })
    for (const query of ['conversation=local%20demo', 'conversation=local-demo&limit=0', 'conversation=local-demo&limit=201',
      'conversation=local-demo&after_seq=-1', 'conversation=local-demo&after_seq=1.5', 'conversation=local-demo&extra=1']) {
      expect((await call('GET', `localsession/messages?${query}`)).status, query).toBe(400)
    }
    expect(await call('GET', 'localsession/messages?conversation=other'))
      .toMatchObject({ status: 404, body: { error: 'Conversation is not configured: other' } })
  })

  it('sends a human command with the operator token, returns the stored envelope, and validates the command body', async () => {
    const bus = await startBus()
    const call = serve(settingsWith(bus))
    const sent = await call('POST', 'localsession/messages', { conversation: 'local-demo', text: '  Please run the build  ' })
    expect(sent.status).toBe(200)
    expect(sent.body).toMatchObject({ conversation: 'local-demo', kind: 'command', payload: { text: 'Please run the build' },
      from: { type: 'human', id: 'alice' }, seq: 1 })
    for (const token of [bus.tokens.human, bus.tokens.agent]) expect(sent.text).not.toContain(token)
    // The command is persisted in the real Bus and appears in the agent-token message read.
    const page = await call('GET', 'localsession/messages?conversation=local-demo')
    expect((page.body.items as { payload: { text: string }, seq: number }[])).toMatchObject([
      { seq: 1, payload: { text: 'Please run the build' } },
    ])
    for (const bad of [{ conversation: 'local-demo', text: '   ' }, { conversation: 'local-demo', text: 'x'.repeat(16 * 1024 + 1) },
      { conversation: 'local-demo', text: 'ok', from: { type: 'human', id: 'mallory' } }, { conversation: 'local demo', text: 'ok' },
      { conversation: 'local-demo' }]) {
      expect(await call('POST', 'localsession/messages', bad), JSON.stringify(bad).slice(0, 80)).toMatchObject({ status: 400 })
    }
    expect(await call('POST', 'localsession/messages', { conversation: 'other', text: 'ok' })).toMatchObject({ status: 404 })
  })

  it('keeps message reading working when operatorTokenFile is empty or unreadable, while send and approvals explain the missing operator token', async () => {
    const bus = await startBus()
    await seedMessages(bus)
    let settings = settingsWith(bus, { operatorTokenFile: '' })
    const call = serve(() => settings)
    expect((await call('GET', 'localsession/messages?conversation=local-demo')).status).toBe(200)
    for (const [method, path, body] of [
      ['POST', 'localsession/messages', { conversation: 'local-demo', text: 'hello' }],
      ['GET', 'localsession/approvals', undefined],
      ['POST', 'localsession/approvals/ap-1/decide', { decision: 'approved' }],
    ] as const) {
      const refused = await call(method, path, body)
      expect(refused.status, path).toBe(400)
      expect(refused.body).toMatchObject({ code: 'operator_token_unset', error: 'Operator token file is not configured' })
    }
    // An unreadable or empty operator token file is a readable configuration error, while message reading still works.
    const missing = join(bus.directory, 'missing-alice.token')
    for (const file of [missing, join(bus.directory, 'empty-alice.token')]) {
      if (file.endsWith('empty-alice.token')) writeFileSync(file, '\n')
      settings = settingsWith(bus, { operatorTokenFile: file })
      expect((await call('GET', 'localsession/messages?conversation=local-demo')).status).toBe(200)
      const refused = await call('POST', 'localsession/messages', { conversation: 'local-demo', text: 'hello' })
      expect(refused.status).toBe(400)
      expect(refused.body).toMatchObject({ code: 'operator_token_unreadable', error: expect.stringMatching(/operator token file (could not be read|is empty)/) })
      expect(refused.text).not.toContain(bus.tokens.agent)
      expect(refused.text).not.toContain(bus.tokens.human)
    }
    // Configuring the operator token file takes effect on the next request without restarting anything.
    settings = settingsWith(bus)
    expect((await call('POST', 'localsession/messages', { conversation: 'local-demo', text: 'hello again' })).status).toBe(200)
  })

  it('lists pending approvals and approves or rejects them with an optional note using the operator token', async () => {
    const bus = await startBus()
    await seedMessages(bus)
    await seedApproval(bus, 'ap-approve', 'Run the build?', { tool: 'pwsh', command: 'pnpm build' })
    await seedApproval(bus, 'ap-reject', 'Delete the worktree?', { tool: 'pwsh', command: 'Remove-Item work' })
    const call = serve(settingsWith(bus))
    const list = await call('GET', 'localsession/approvals')
    expect(list.status).toBe(200)
    const items = (list.body as unknown as ConversationApprovalList).items
    expect(items.map(item => item.id)).toEqual(['ap-approve', 'ap-reject'])
    expect(items[0]).toMatchObject({ status: 'pending', conversation: 'local-demo', thread: 'cmd-1', summary: 'Run the build?',
      action: { tool: 'pwsh', command: 'pnpm build' }, requester: { type: 'agent', id: 'orchestrator' } })
    for (const token of [bus.tokens.human, bus.tokens.agent]) expect(list.text).not.toContain(token)

    for (const bad of [{ decision: 'maybe' }, { decision: 'approved', note: 'x'.repeat(1001) }, { decision: 'approved', extra: 1 }]) {
      expect(await call('POST', 'localsession/approvals/ap-approve/decide', bad), JSON.stringify(bad).slice(0, 80)).toMatchObject({ status: 400 })
    }
    expect(await call('POST', 'localsession/approvals/missing-approval/decide', { decision: 'approved' }))
      .toMatchObject({ status: 404, body: { error: 'Approval not found', code: 'approval_not_found' } })

    const approved = await call('POST', 'localsession/approvals/ap-approve/decide', { decision: 'approved', note: 'Looks good' })
    expect(approved.status).toBe(200)
    expect(approved.body).toMatchObject({ id: 'ap-approve', status: 'approved', decision_note: 'Looks good', decided_by: 'alice' })
    expect(approved.text).not.toContain(bus.tokens.human)
    const rejected = await call('POST', 'localsession/approvals/ap-reject/decide', { decision: 'rejected' })
    expect(rejected.status).toBe(200)
    expect(rejected.body).toMatchObject({ id: 'ap-reject', status: 'rejected', decision_note: null, decided_by: 'alice' })
    // The real Bus recorded both transitions and its pending queue is empty.
    expect(await call('GET', 'localsession/approvals')).toMatchObject({ status: 200, body: { items: [] } })
    // A terminal approval cannot be flipped: the Bus 409 maps to a readable conflict.
    expect(await call('POST', 'localsession/approvals/ap-approve/decide', { decision: 'rejected' }))
      .toMatchObject({ status: 409, body: { error: 'Approval is no longer pending', code: 'approval_not_pending' } })
  })

  it('maps Bus failures to readable gateway statuses without echoing the token or the Bus error body', async () => {
    const canary = `secret-${randomBytes(12).toString('hex')}`
    const stub = await startStub(request => {
      if (request.method === 'GET') return { status: 503, body: { error: { code: 'internal_error', message: `echo ${canary}` } } }
      return { status: 401, body: { error: { code: 'unauthorized', message: `token ${canary}` } } }
    })
    const directory = tempDirectory('conversation-stub-tokens-')
    const tokenFile = join(directory, 'agent.token')
    const operatorTokenFile = join(directory, 'alice.token')
    writeFileSync(tokenFile, `${canary}\n`)
    writeFileSync(operatorTokenFile, `${canary}\n`)
    let settings = SettingsSchema.parse({ sources: { localsession: { enabled: true, config: {
      busUrl: stub.origin, tokenFile, operatorTokenFile, conversations: [{ id: 'local-demo', listen: 'mentions' }],
    } } } })
    const call = serve(() => settings)
    const listed = await call('GET', 'localsession/messages?conversation=local-demo')
    expect(listed.status).toBe(502)
    expect(listed.body).toMatchObject({ code: 'bus_failure', error: 'Local Session Bus message read failed with HTTP 503 internal_error' })
    expect(listed.text).not.toContain(canary)
    expect(listed.text).not.toContain('echo')
    const sent = await call('POST', 'localsession/messages', { conversation: 'local-demo', text: 'hello' })
    expect(sent.status).toBe(502)
    expect(sent.body).toMatchObject({ code: 'bus_auth_failed', error: 'The Local Session Bus rejected the configured token (HTTP 401 unauthorized)' })
    expect(sent.text).not.toContain(canary)
    // The bearer token is sent only in the Authorization header, never in the URL.
    expect(stub.requests.length).toBe(2)
    for (const request of stub.requests) {
      expect(request.url).not.toContain(canary)
      expect(request.headers.authorization).toBe(`Bearer ${canary}`)
    }

    // A non-loopback Bus URL is refused before any fetch.
    const config = (busUrl: string) => SettingsSchema.parse({ sources: { localsession: { enabled: true, config: {
      busUrl, tokenFile, operatorTokenFile, conversations: [{ id: 'local-demo', listen: 'mentions' }],
    } } } })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    settings = config('http://example.com:4412')
    const external = await call('GET', 'localsession/messages?conversation=local-demo')
    expect(external.status).toBe(400)
    expect(external.text).not.toContain(canary)
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()

    // An unreachable loopback Bus maps to 503 network error rather than an internal 500.
    const probe = createServer()
    const port = await new Promise<number>(done => { probe.listen(0, '127.0.0.1', () => done((probe.address() as AddressInfo).port)) })
    await new Promise<void>(done => probe.close(() => done()))
    settings = config(`http://127.0.0.1:${port}`)
    const unreachable = await call('GET', 'localsession/messages?conversation=local-demo')
    expect(unreachable.status).toBe(503)
    expect(unreachable.body).toMatchObject({ code: 'bus_unreachable', error: 'Local Session Bus message read failed: network error' })
    expect(unreachable.text).not.toContain(canary)
  })
})
