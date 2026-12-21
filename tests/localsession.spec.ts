/** The Local Session Bus Source against a real Bus process: schema, mapping, scope/policy, watch and cursor, health, replies, and packaging wiring. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { Engine, key, type Assessor, type Candidate, type Executor, type OutboundMessage, type ReceiveResult, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { KV } from '../src/kv.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { apply as applyLocalsession, BusMessageSchema, CONTEXT_PAGE_LIMIT, localsessionKind, localsessionLink, localsessionTrigger, LocalSessionConfigSchema,
  loopbackBusOrigin, sendLocalsession, type BusMessage, type LocalSessionConfig } from '../src/sources/localsession.ts'

const ROOT = resolve(import.meta.dirname, '..')
const BUS_ENTRY = join(ROOT, 'local-session-bus', 'bin', 'bus.mjs')
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* Best-effort teardown of an already failed test. */ }
  }
})
const tempDirectory = (prefix: string): string => {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}
const waitFor = async (check: () => void, timeout = 8000): Promise<void> => {
  await vi.waitFor(check, { timeout, interval: 25 })
}

// ---------------------------------------------------------------------------
// A real Local Session Bus child process, started on an ephemeral loopback port.
// ---------------------------------------------------------------------------

interface Bus {
  url: string
  tokenFile: string
  tokens: { human: string; agent: string }
  directory: string
  post(token: string, body: unknown): Promise<{ status: number; body: unknown }>
  get(token: string, conversation: string, afterSeq?: number, limit?: number): Promise<{ status: number; body: { items: BusMessage[]; next_seq: number } & Record<string, unknown> }>
}
const parseJson = (text: string): unknown => { try { return JSON.parse(text) } catch { return text } }
async function startBus(): Promise<Bus> {
  const directory = tempDirectory('localsession-bus-')
  const tokens = { human: `human-${randomBytes(16).toString('hex')}`, agent: `agent-${randomBytes(24).toString('hex')}` }
  const principals = join(directory, 'principals.json')
  writeFileSync(principals, JSON.stringify([{ id: 'alice', kind: 'human', token: tokens.human }, { id: 'orchestrator', kind: 'agent', token: tokens.agent }]))
  const tokenFile = join(directory, 'agent.token')
  // A trailing newline must be trimmed before the token becomes a Bearer header.
  writeFileSync(tokenFile, `${tokens.agent}\n`)
  const db = join(directory, 'bus.sqlite')
  const portFile = join(directory, 'bus.port.json')
  const child: ChildProcess = spawn(process.execPath, [BUS_ENTRY, '--host', '127.0.0.1', '--port', '0', '--db', db, '--principals', principals,
    '--port-file', portFile], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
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
  // Stop the child before removing its directory (cleanups run in reverse registration order).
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
  const request = async (method: 'GET' | 'POST', path: string, token: string, body?: unknown): Promise<{ status: number; body: unknown; text: string }> => {
    const response = await fetch(`${info.url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
      ...body === undefined ? {} : { 'Content-Type': 'application/json' } }, ...body === undefined ? {} : { body: JSON.stringify(body) } })
    const text = await response.text()
    return { status: response.status, body: parseJson(text), text }
  }
  return {
    url: info.url, tokenFile, tokens, directory,
    async post(token, body) { const result = await request('POST', '/v1/messages', token, body); return { status: result.status, body: result.body } },
    async get(token, conversation, afterSeq = 0, limit = 100) {
      const result = await request('GET', `/v1/conversations/${encodeURIComponent(conversation)}/messages?after_seq=${afterSeq}&limit=${limit}`, token)
      return { status: result.status, body: result.body as { items: BusMessage[]; next_seq: number } & Record<string, unknown> }
    },
  }
}
const message = (overrides: Partial<BusMessage> = {}): BusMessage => BusMessageSchema.parse({
  id: 'cmd-1', conversation: 'local', thread: 'cmd-1', seq: 1, from: { type: 'human', id: 'alice' }, kind: 'command',
  payload: { text: 'please fix the login page' }, correlation_id: null, created_at: '2026-12-17T16:20:14.200Z', ...overrides,
})

// ---------------------------------------------------------------------------
// A real Store/Engine/Registry host, like the runtime's SourceContext wiring.
// ---------------------------------------------------------------------------

interface HostOptions {
  config?: Partial<LocalSessionConfig>
  enabled?: boolean
  configured?: boolean
  policy?: { allowed?: { id: string; name?: string }[] }
  evalMode?: 'off' | 'observe' | 'auto'
  registered?: boolean
  receive?: (trigger: Trigger) => Promise<ReceiveResult>
}
function makeHost(options: HostOptions = {}) {
  const directory = tempDirectory('localsession-host-')
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  cleanups.push(() => { store.close() })
  const config = LocalSessionConfigSchema.parse(options.config ?? {})
  store.saveSettings(SettingsSchema.parse({
    eval: { mode: options.evalMode ?? 'auto' },
    sources: { localsession: { enabled: options.enabled ?? true, config } },
    policy: { sources: { localsession: { allowed: options.policy?.allowed ?? [] } } },
  }))
  const board = new HealthBoard()
  const registry = new SourceRegistry(() => store.settings(), board)
  if (options.registered ?? true) registry.register(localsessionKind)
  const candidates: Candidate[] = []
  const assessor: Assessor = { request: vi.fn((candidate: Candidate) => { candidates.push(candidate) }) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: registry, policy: () => settingsPolicy(store.settings(), registry), assessor, executor, outbox })
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const received: Trigger[] = []
  const receive = vi.fn(async (trigger: Trigger): Promise<ReceiveResult> => {
    const result = options.receive ? await options.receive(trigger) : engine.receive(trigger)
    received.push(trigger)
    return result
  })
  const parts: SourceContextDeps = { store, engine, outbox, commands, sources: registry, deployment: testDeployment(),
    ready: Promise.resolve(), configured: () => options.configured ?? true, receive }
  const host = { ...parts, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) }
  const setConfig = (next: Partial<LocalSessionConfig> | undefined, enabled = true): void => {
    const settings = store.settings()
    store.saveSettings({ ...settings, sources: { ...settings.sources, localsession: { enabled, config: LocalSessionConfigSchema.parse(next ?? {}) } } })
  }
  return { directory, store, board, registry, engine, commands, host, context: sourceContextOf(parts, localsessionKind), received, candidates, receive, setConfig }
}
type Host = ReturnType<typeof makeHost>
/** Runs the plugin entry with a stand-in Cordis context that collects its two effects, and returns an idempotent disposer. */
function startPlugin(host: Host): () => Promise<void> {
  const disposers: (() => unknown)[] = []
  applyLocalsession({ orchestrator: host.host, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    for (const dispose of disposers.reverse()) await dispose()
  }
  cleanups.push(stop)
  return stop
}

// ---------------------------------------------------------------------------
// A minimal loopback HTTP stub for response paths the real S1 Bus never produces (410, 5xx, ...).
// ---------------------------------------------------------------------------

interface StubRequest { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string }
function startStub(respond: (request: StubRequest) => { status: number; body?: unknown; raw?: string },
  delayMs: number | ((request: StubRequest) => number) = 0): Promise<{ origin: string; requests: StubRequest[] }> {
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
        const write = (): void => {
          if (res.destroyed || res.writableEnded) return
          res.writeHead(reply.status, { 'Content-Type': 'application/json' })
          res.end(reply.raw ?? JSON.stringify(reply.body ?? {}))
        }
        const delay = typeof delayMs === 'function' ? delayMs(request) : delayMs
        if (delay > 0) setTimeout(write, delay)
        else write()
      })
    })
    server.on('error', reject)
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
    })
    server.listen(0, '127.0.0.1', () => { const address = server.address() as AddressInfo; resolvePromise({ origin: `http://127.0.0.1:${address.port}`, requests }) })
  })
}
/** A loopback server that accepts requests and never answers, so only caller cancellation or a timeout can end a read. */
function startHangingStub(): Promise<{ origin: string; requests: StubRequest[] }> {
  return new Promise((resolvePromise, reject) => {
    const requests: StubRequest[] = []
    const server = createServer((req, res) => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: '' })
      req.resume()
      // A request is accepted and left unanswered on purpose.
      res.on('error', () => { /* The client aborts the connection. */ })
    })
    server.on('error', reject)
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
    })
    server.listen(0, '127.0.0.1', () => { const address = server.address() as AddressInfo; resolvePromise({ origin: `http://127.0.0.1:${address.port}`, requests }) })
  })
}
const outbound = (overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({
  id: 'ack-1', channel: { source: 'localsession', thread: 'local/cmd-1', address: { conversation: 'local', thread: 'cmd-1', message_id: 'cmd-1' } },
  text: 'On it', kind: 'acknowledgement', ...overrides,
})
const configFor = (bus: Bus, overrides: Partial<LocalSessionConfig> = {}): LocalSessionConfig => LocalSessionConfigSchema.parse({
  busUrl: bus.url, tokenFile: bus.tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3, ...overrides,
})
/** Posts one message the Bus accepts and returns the Trigger the Source would map from its stored envelope. */
async function postOk(bus: Bus, token: string, body: unknown): Promise<Trigger> {
  const response = await bus.post(token, body)
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  return localsessionTrigger(BusMessageSchema.parse(response.body))
}

// ---------------------------------------------------------------------------
// Schema, mapping, scope, policy and channel contract (no Bus process needed).
// ---------------------------------------------------------------------------

describe('localsession configuration and mapping', () => {
  it('accepts only loopback HTTP Bus URLs, an absolute token file, and strict conversations/polling tunables', () => {
    expect(LocalSessionConfigSchema.parse({})).toEqual({ busUrl: '', tokenFile: '', operatorTokenFile: '', conversations: [], initialCursor: 'latest', pollSeconds: 30, failuresBeforeError: 3, approvalMode: 'off' })
    expect(loopbackBusOrigin('http://127.0.0.1:51234')).toBe('http://127.0.0.1:51234')
    expect(loopbackBusOrigin('http://localhost:51234/')).toBe('http://localhost:51234')
    for (const bad of ['https://127.0.0.1:1234', 'http://example.com:1234', 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:70000',
      'http://127.0.0.1:1234/v1', 'http://127.0.0.1:1234?x=1', 'http://user:pw@127.0.0.1:1234', 'http://127.0.0.2:1234',
      'http://[::1]:1234', 'ws://127.0.0.1:1234', 'http://127.0.0.1:1234#x', 'http://127.0.0.1:12ab', '127.0.0.1:1234']) {
      expect(loopbackBusOrigin(bad), bad).toBeUndefined()
      expect(LocalSessionConfigSchema.safeParse({ busUrl: bad }).success, bad).toBe(false)
    }
    const good = { busUrl: 'http://127.0.0.1:51234', tokenFile: join(tmpdir(), 'agent.token'), operatorTokenFile: join(tmpdir(), 'alice.token'),
      conversations: [{ id: 'local', listen: 'all' as const }], initialCursor: 'latest' as const,
      pollSeconds: 0.5, failuresBeforeError: 2, approvalMode: 'off' as const }
    expect(LocalSessionConfigSchema.parse(good)).toEqual(good)
    // The operator token file is optional, but when set it must be absolute like the agent token file.
    expect(LocalSessionConfigSchema.parse({ ...good, operatorTokenFile: '' }).operatorTokenFile).toBe('')
    expect(LocalSessionConfigSchema.parse({ busUrl: good.busUrl, tokenFile: good.tokenFile }).operatorTokenFile).toBe('')
    expect(LocalSessionConfigSchema.safeParse({ ...good, operatorTokenFile: 'relative/alice.token' }).success).toBe(false)
    expect(LocalSessionConfigSchema.parse({ ...good, initialCursor: 'all' }).initialCursor).toBe('all')
    expect(LocalSessionConfigSchema.parse({ ...good, approvalMode: 'ask' }).approvalMode).toBe('ask')
    expect(LocalSessionConfigSchema.parse({ ...good, approvalMode: undefined }).approvalMode).toBe('off')
    expect(LocalSessionConfigSchema.safeParse({ ...good, approvalMode: 'always' }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, initialCursor: 'newest' }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, tokenFile: 'relative/agent.token' }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, conversations: [{ id: 'local with space', listen: 'all' }] }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, conversations: [{ id: 'local', listen: 'sometimes' }] }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, conversations: [{ id: 'local', listen: 'all' }, { id: 'local', listen: 'mentions' }] }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, extra: 1 }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, pollSeconds: 0 }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, failuresBeforeError: 0 }).success).toBe(false)
    expect(LocalSessionConfigSchema.safeParse({ ...good, failuresBeforeError: 1.5 }).success).toBe(false)
  })

  it('maps an envelope to a stable Trigger with a composite thread and the Outbox ordering group', () => {
    const trigger = localsessionTrigger(message({ id: 'reply-2', thread: 'root-7', seq: 4, correlation_id: 'corr-1', payload: { text: 'more detail' } }))
    expect(trigger).toEqual({
      id: key('localsession', 'local', 'reply-2'),
      source: 'localsession',
      threads: [{ source: 'localsession', id: 'local/root-7' }],
      actor: { source: 'localsession', id: 'alice' },
      human: true,
      addressed: 'direct',
      at: '2026-12-17T16:20:14.200Z',
      text: 'more detail',
      channel: { source: 'localsession', thread: 'local/root-7', address: { conversation: 'local', thread: 'root-7', message_id: 'reply-2' } },
      meta: { schema: 1, conversation: 'local', thread: 'root-7', messageId: 'reply-2', kind: 'command', correlationId: 'corr-1', seq: 4, fromType: 'human' },
    })
    // An agent envelope mapped directly can never be human, and non-ISO timestamps normalize through isoTime.
    expect(localsessionTrigger(message({ from: { type: 'agent', id: 'orchestrator' }, kind: 'result', created_at: '2026-12-17T16:20:14Z' })))
      .toMatchObject({ human: false, at: '2026-12-17T16:20:14.000Z' })
    expect(localsessionLink({ conversation: 'local' }, {})).toEqual({ url: '', label: { zh: '本地会话', en: 'Local Session' } })
  })
})

describe('localsession scope, policy and channel configuration', () => {
  const config: LocalSessionConfig = LocalSessionConfigSchema.parse({
    busUrl: 'http://127.0.0.1:18080', tokenFile: join(tmpdir(), 'agent.token'),
    conversations: [{ id: 'local', listen: 'all' }, { id: 'quiet', listen: 'mentions' }], pollSeconds: 1, failuresBeforeError: 2,
  })

  it('listens only to configured conversations and marks observation by listen mode, with Policy rows for each', () => {
    const h = makeHost({ config, policy: { allowed: [{ id: 'alice', name: 'Alice' }] } })
    expect(h.registry.scope({ source: 'localsession', meta: { conversation: 'local' } })).toEqual({ listened: true, observed: true, row: 'local' })
    expect(h.registry.scope({ source: 'localsession', meta: { conversation: 'quiet' } })).toEqual({ listened: true, observed: false, row: 'quiet' })
    expect(h.registry.scope({ source: 'localsession', meta: { conversation: 'other' } })).toEqual({ listened: false, reason: 'conversation_not_allowed' })
    expect(h.registry.scope({ source: 'localsession', meta: {} })).toEqual({ listened: false, reason: 'conversation_not_allowed' })
    const rows = localsessionKind.policy!.rows!(config as unknown as Record<string, unknown>)
    expect(rows.map(row => [row.id, row.note, row.cells])).toEqual([
      ['local', { zh: '全部和推断', en: 'All messages' }, { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true }],
      ['quiet', { zh: '仅 command', en: 'Commands only' }, { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false }],
    ])
    // The Policy part validates Bus principal ids, keeps only `allowed`, and defaults to no allowed humans.
    expect(h.registry.policyPart('localsession')).toEqual({ allowed: [{ id: 'alice', name: 'Alice' }], admission: {} })
    expect(localsessionKind.policy!.schema.parse({})).toEqual({ allowed: [] })
    expect(() => h.registry.validatePolicy({ localsession: { allowed: [{ id: 'not a principal' }] } })).toThrow()
    expect(() => h.registry.validatePolicy({ localsession: { allowed: [{ id: 'alice' }, { id: 'alice' }] } })).toThrow()
    expect(h.registry.validatePolicy({ localsession: { allowed: [{ id: 'orchestrator' }] } }))
      .toEqual({ localsession: { allowed: [{ id: 'orchestrator' }], admission: {} } })
    expect(h.registry.channelAllowed({ source: 'localsession', address: { conversation: 'local', thread: 'cmd-1', message_id: 'cmd-1' } })).toBe(true)
    expect(h.registry.channelAllowed({ source: 'localsession', address: { conversation: 'quiet' } })).toBe(true)
    expect(h.registry.channelAllowed({ source: 'localsession', address: { conversation: 'other' } })).toBe(false)
    expect(h.registry.channelAllowed({ source: 'localsession', address: {} })).toBe(false)
    // A disabled Source listens to nothing and its replies are not allowed.
    const disabled = makeHost({ config, enabled: false })
    expect(disabled.registry.scope({ source: 'localsession', meta: { conversation: 'local' } })).toEqual({ listened: false, reason: 'source_disabled' })
    expect(localsessionKind.fields.map(field => `${field.key}:${field.type}`)).toEqual(['busUrl:text', 'tokenFile:text', 'operatorTokenFile:text', 'conversations:rows', 'initialCursor:select', 'pollSeconds:number', 'failuresBeforeError:number', 'approvalMode:select'])
    const operatorToken = localsessionKind.fields.find(field => field.key === 'operatorTokenFile')!
    expect(operatorToken).toMatchObject({ type: 'text', label: { zh: '操作者 Token 文件', en: 'Operator token file' } })
    expect(operatorToken.type === 'text' && operatorToken.readonly).not.toBe(true)
    expect(operatorToken.hint?.zh).toMatch(/human principal/)
    expect(operatorToken.hint?.zh).toMatch(/发送 command 和审批/)
    expect(operatorToken.hint?.en).toMatch(/human principal/)
    expect(operatorToken.hint?.en).toMatch(/commands and decide approvals/)
    expect(JSON.stringify(operatorToken)).not.toMatch(/operatorTokenFile\s*=\s*['"]\//)
    const approvalMode = localsessionKind.fields.find(field => field.key === 'approvalMode')!
    expect(approvalMode.type === 'select' ? approvalMode.options.map(option => option.value) : []).toEqual(['off', 'ask'])
    // The mode takes effect at runtime through a Settings refresh; the hint must not tell operators to restart.
    const approvalHint = JSON.stringify((approvalMode as { hint?: unknown }).hint)
    expect(approvalHint).toMatch(/refresh/)
    expect(approvalHint).toMatch(/approval seam/)
    expect(approvalHint).not.toMatch(/重启|restart/i)
    const initialCursor = localsessionKind.fields.find(field => field.key === 'initialCursor')!
    expect(initialCursor.type === 'select' ? initialCursor.options.map(option => option.value) : []).toEqual(['latest', 'all'])
    expect(localsessionKind.health).toEqual(['localsession'])
    expect(localsessionKind.threadContext).toBeDefined()
    expect(typeof localsessionKind.threadContext!.messageId).toBe('function')
    expect(typeof localsessionKind.threadContext!.read).toBe('function')
    expect(localsessionKind.threadContext!.images).toBeUndefined()
    expect(localsessionKind.environment).toBeUndefined()
  })

  it('admits a listed human command as an explicit candidate, ignores an unlisted sender, and filters an unlisted conversation', () => {
    const h = makeHost({ config, policy: { allowed: [{ id: 'alice' }] }, evalMode: 'observe' })
    const alice = localsessionTrigger(message({ id: 'cmd-1' }))
    expect(h.engine.receive(alice)).toBe('stored')
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(1)
    expect(h.candidates[0]).toMatchObject({ strength: 'explicit' })
    expect(h.candidates[0]!.triggers[0]!.actor).toEqual({ source: 'localsession', id: 'alice' })
    expect(h.candidates[0]!.triggers.map(trigger => trigger.id)).toEqual([alice.id])
    expect(h.candidates[0]!.thread.key).toBe('localsession:local/cmd-1')
    // An unlisted human still enters the Engine's history but the gate admits it as no candidate.
    const bob = localsessionTrigger(message({ id: 'cmd-bob', from: { type: 'human', id: 'bob' } }))
    expect(h.engine.receive(bob)).toBe('stored')
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(1)
    // A command in a conversation the Source is not configured for is filtered before any admission.
    const unlisted = localsessionTrigger(message({ id: 'cmd-other', conversation: 'other' }))
    expect(h.engine.receive(unlisted)).toBe('filtered')
    expect(h.store.triggers.get(unlisted.id)).toBeDefined()
    expect(h.engine.receive(alice)).toBe('duplicate')
  })

  it('passes the Source\'s resolved current configuration to SourceChannel.send, even when nothing is stored yet', async () => {
    const settings = SettingsSchema.parse({ sources: { probe: { enabled: true, config: { value: 'current' } } } })
    const registry = new SourceRegistry(() => settings)
    const seen: unknown[] = []
    registry.register({ kind: 'probe', title: { zh: '', en: '' }, description: { zh: '', en: '' }, health: [],
      schema: z.object({ value: z.string().default('default') }).strict(), fields: [],
      channel: { send: async (host, _message) => { seen.push(host.config); return 'sent' }, link: () => ({ url: '', label: { zh: '', en: '' } }) } })
    expect(await registry.send({ id: 'm1', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'hi', kind: 'reply' }, {} as Commands)).toBe('sent')
    expect(seen).toEqual([{ value: 'current' }])
    const defaults = makeHost({})
    // With no stored instance the schema defaults are the resolved config and the Bus URL is empty, so a send fails loudly.
    await expect(defaults.registry.send(outbound(), defaults.commands)).rejects.toThrow('not a loopback http URL')
  })
})

describe('localsession channel replies on a real Bus', () => {
  it('writes by Outbox message id idempotently, maps kinds, ties correlation to the ticket, and never stores the token', async () => {
    const bus = await startBus()
    const h = makeHost({ config: configFor(bus) })
    expect((await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'hello' } })).status).toBe(200)
    expect(await h.registry.send(outbound(), h.commands)).toBe('sent')
    let page = await bus.get(bus.tokens.agent, 'local')
    expect(page.body.items).toHaveLength(2)
    expect(page.body.items[1]).toMatchObject({ id: 'ack-1', conversation: 'local', thread: 'cmd-1', kind: 'status',
      from: { type: 'agent', id: 'orchestrator' }, payload: { text: 'On it' }, correlation_id: null })
    // Replaying the same Outbox message returns the original envelope and is still 'sent'; no second message appears.
    expect(await h.registry.send(outbound(), h.commands)).toBe('sent')
    page = await bus.get(bus.tokens.agent, 'local')
    expect(page.body.items).toHaveLength(2)
    expect(await h.registry.send(outbound({ id: 'reply-1', kind: 'reply', text: 'Fixed', ticketId: 'ticket-7' }), h.commands)).toBe('sent')
    expect(await h.registry.send(outbound({ id: 'notice-1', kind: 'notice', text: 'FYI' }), h.commands)).toBe('sent')
    page = await bus.get(bus.tokens.agent, 'local')
    expect(page.body.items.map(item => [item.id, item.kind, item.payload.text, item.correlation_id])).toEqual([
      ['cmd-1', 'command', 'hello', null], ['ack-1', 'status', 'On it', null], ['reply-1', 'result', 'Fixed', 'ticket-7'], ['notice-1', 'status', 'FYI', null],
    ])
    // The token lives only in tokenFile: it is not in the stored settings and not in any reply/error.
    expect(JSON.stringify(h.store.settings())).not.toContain(bus.tokens.agent)
    expect(JSON.stringify(h.store.settings())).toContain('agent.token')
    expect(JSON.stringify(page.body.items)).not.toContain(bus.tokens.agent)
    expect(await h.registry.send(outbound({ id: 'gone-thread', channel: { source: 'localsession', thread: 'local/missing',
      address: { conversation: 'local', thread: 'missing', message_id: 'cmd-1' } } }), h.commands)).toBe('gone')
    expect(await h.registry.send(outbound({ id: 'gone-conversation', channel: { source: 'localsession', thread: 'other/cmd-1',
      address: { conversation: 'other', thread: 'cmd-1', message_id: 'cmd-1' } } }), h.commands)).toBe('gone')
  }, 20_000)

  it('returns gone for 404/410, throws for auth, conflict, server and transport failures, and verifies the echoed id', async () => {
    const h = makeHost({ config: { busUrl: 'http://127.0.0.1:9', tokenFile: join(tmpdir(), 'unused.token') } })
    writeFileSync(h.directory + '/stub.token', 'stub-agent-token\n')
    let reply: { status: number; body?: unknown; raw?: string } = { status: 200, body: { id: 'ack-1', seq: 3 } }
    const stub = await startStub(() => reply)
    const config: LocalSessionConfig = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile: join(h.directory, 'stub.token'), conversations: [{ id: 'local', listen: 'all' }] })
    const send = (overrides: Partial<OutboundMessage> = {}) => sendLocalsession({ commands: h.commands, config }, outbound(overrides))
    expect(await send()).toBe('sent')
    const request = stub.requests[0]!
    expect(request.method).toBe('POST')
    expect(request.url).toBe('/v1/messages')
    expect(request.headers.authorization).toBe('Bearer stub-agent-token')
    expect(String(request.headers['content-type'])).toMatch(/^application\/json/)
    const sent = JSON.parse(request.body) as Record<string, unknown>
    expect(sent).toEqual({ id: 'ack-1', conversation: 'local', thread: 'cmd-1', kind: 'status', payload: { text: 'On it' } })
    expect(sent).not.toHaveProperty('from')
    expect(sent).not.toHaveProperty('correlation_id')
    reply = { status: 200, body: { id: 'reply-1', seq: 4 } }
    await send({ id: 'reply-1', kind: 'reply', text: 'Done', ticketId: 'ticket-9' })
    expect(JSON.parse(stub.requests[1]!.body)).toMatchObject({ id: 'reply-1', kind: 'result', payload: { text: 'Done' }, correlation_id: 'ticket-9' })
    reply = { status: 200, body: { id: 'notice-1', seq: 5 } }
    await send({ id: 'notice-1', kind: 'notice', text: 'Heads up' })
    expect(JSON.parse(stub.requests[2]!.body)).toMatchObject({ id: 'notice-1', kind: 'status' })
    for (const [status, code] of [[500, 'internal_error'], [503, 'unavailable'], [401, 'unauthorized'], [403, 'forbidden_kind'], [409, 'id_conflict'], [400, 'invalid_payload'], [422, 'dlp_rejected']] as const) {
      reply = { status, body: { error: { code, message: 'static text that must not be echoed' } } }
      await expect(send({ id: `fail-${status}` }), `HTTP ${status}`).rejects.toThrow(`Local Session Bus message write failed with HTTP ${status} (${code})`)
    }
    // Any 2xx other than the Bus's documented 200 is not accepted as sent.
    reply = { status: 201, body: { id: 'ack-1', seq: 1 } }
    await expect(send({ id: 'created-1' })).rejects.toThrow('HTTP 201')
    for (const status of [404, 410] as const) {
      reply = { status, body: { error: { code: status === 404 ? 'thread_not_found' : 'gone', message: 'static' } } }
      expect(await send({ id: `gone-${status}` }), `HTTP ${status}`).toBe('gone')
    }
    // A 200 must echo this message's id and carry an integer seq; anything else is a failed send the Outbox retries.
    reply = { status: 200, body: { id: 'some-other-message', seq: 1 } }
    await expect(send({ id: 'wrong-id' })).rejects.toThrow('unexpected message')
    reply = { status: 200, body: { id: 'missing-seq' } }
    await expect(send({ id: 'missing-seq' })).rejects.toThrow('unexpected message')
    reply = { status: 200, body: { id: 'bad-seq', seq: '7' } }
    await expect(send({ id: 'bad-seq' })).rejects.toThrow('unexpected message')
    reply = { status: 200, raw: 'not json' }
    await expect(send({ id: 'bad-json' })).rejects.toThrow('non-JSON')
    // Timeout and network failures are throws, never a silent 'sent' or 'gone'.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
    reply = { status: 200, body: { id: 'ack-1', seq: 1 } }
    await expect(send({ id: 'times-out' })).rejects.toThrow('timed out')
    fetchSpy.mockRestore()
  }, 20_000)

  it('throws a transport failure when the Bus cannot be reached', async () => {
    const h = makeHost({ config: { busUrl: 'http://127.0.0.1:9', tokenFile: join(tmpdir(), 'unused.token') } })
    writeFileSync(h.directory + '/missing-bus.token', 'stub-agent-token\n')
    // Bind an ephemeral loopback port and close it again, so a real connection attempt is refused.
    const closed = createServer()
    await new Promise<void>(resolvePromise => closed.listen(0, '127.0.0.1', resolvePromise))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>(resolvePromise => closed.close(() => resolvePromise()))
    const config: LocalSessionConfig = LocalSessionConfigSchema.parse({ busUrl: `http://127.0.0.1:${port}`,
      tokenFile: join(h.directory, 'missing-bus.token'), conversations: [{ id: 'local', listen: 'all' }] })
    const failed = await sendLocalsession({ commands: h.commands, config }, outbound()).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(Error)
    expect(String(failed)).toContain('network error')
    expect(String(failed)).not.toContain('stub-agent-token')
  })
})

// ---------------------------------------------------------------------------
// Thread context over the real Bus REST API.
// ---------------------------------------------------------------------------

describe('localsession thread context', () => {
  it('returns thread, root and parent pages normalized from the Bus, marks agent messages as bot, and excludes other threads', async () => {
    const bus = await startBus()
    const config = configFor(bus, { initialCursor: 'all' })
    const h = makeHost({ config, policy: { allowed: [{ id: 'alice' }] } })
    const context = localsessionKind.threadContext!
    const root = await postOk(bus, bus.tokens.human, { id: 'root-1', conversation: 'local', kind: 'command', payload: { text: 'root command' } })
    const status = await postOk(bus, bus.tokens.agent, { id: 'status-1', conversation: 'local', thread: 'root-1', kind: 'status', payload: { text: 'working' } })
    const follow = await postOk(bus, bus.tokens.human, { id: 'follow-1', conversation: 'local', thread: 'root-1', kind: 'command', payload: { text: 'follow up' } })
    const result = await postOk(bus, bus.tokens.agent, { id: 'result-1', conversation: 'local', thread: 'root-1', kind: 'result', payload: { text: 'done' } })
    await postOk(bus, bus.tokens.human, { id: 'other-root', conversation: 'local', kind: 'command', payload: { text: 'other thread' } })
    await postOk(bus, bus.tokens.agent, { id: 'other-result', conversation: 'local', thread: 'other-root', kind: 'result', payload: { text: 'other done' } })
    // messageId prefers the channel address and falls back to meta.messageId when a Trigger has no channel.
    expect(context.messageId(follow)).toBe('follow-1')
    expect(context.messageId({ ...follow, channel: undefined })).toBe('follow-1')
    // `thread` pages the trigger's own Bus thread in seq order, whatever other threads are interleaved in the conversation.
    const thread = await context.read(h.commands, follow, 'thread', undefined, config)
    expect(thread.status).toBe('available')
    expect(thread.next).toBeUndefined()
    expect(thread.messages).toEqual([
      { id: 'root-1', from: 'alice', at: root.at, text: 'root command' },
      { id: 'status-1', from: 'orchestrator', at: status.at, text: 'working', bot: true },
      { id: 'follow-1', from: 'alice', at: follow.at, text: 'follow up' },
      { id: 'result-1', from: 'orchestrator', at: result.at, text: 'done', bot: true },
    ])
    expect(thread.messages.some(item => item.id === 'other-root' || item.id === 'other-result')).toBe(false)
    expect(thread.body).toMatchObject({ status: 'available', conversation: 'local', thread: 'root-1', message_id: 'follow-1', part: 'thread', returned: 4 })
    // `root` is the thread's first message (the root command), not another thread's.
    const rootPart = await context.read(h.commands, follow, 'root', undefined, config)
    expect(rootPart.status).toBe('available')
    expect(rootPart.next).toBeUndefined()
    expect(rootPart.messages).toEqual([{ id: 'root-1', from: 'alice', at: root.at, text: 'root command' }])
    expect(rootPart.body).toMatchObject({ status: 'available', conversation: 'local', thread: 'root-1', message_id: 'follow-1', part: 'root', root_id: 'root-1' })
    // `parent` is the message immediately before the trigger in the same thread.
    const parent = await context.read(h.commands, follow, 'parent', undefined, config)
    expect(parent.status).toBe('available')
    expect(parent.next).toBeUndefined()
    expect(parent.messages).toEqual([{ id: 'status-1', from: 'orchestrator', at: status.at, text: 'working', bot: true }])
    expect(parent.body).toMatchObject({ status: 'available', conversation: 'local', thread: 'root-1', message_id: 'follow-1', part: 'parent', parent_id: 'status-1' })
    expect((await context.read(h.commands, result, 'parent', undefined, config)).messages.map(item => item.id)).toEqual(['follow-1'])
    // The root command has no predecessor in its thread; an unknown thread has no root.
    const noParent = await context.read(h.commands, root, 'parent', undefined, config)
    expect(noParent.status).toBe('no_parent')
    expect(noParent.messages).toEqual([])
    // Without the transport seq in meta, parent is still located by message id inside the thread.
    const withoutSeq = { ...follow, meta: { ...follow.meta, seq: undefined } }
    expect((await context.read(h.commands, withoutSeq, 'parent', undefined, config)).messages.map(item => item.id)).toEqual(['status-1'])
    const ghost: Trigger = { ...follow, channel: { ...follow.channel!, address: { ...follow.channel!.address, thread: 'ghost-thread' } }, meta: { ...follow.meta, thread: 'ghost-thread' } }
    const ghostRoot = await context.read(h.commands, ghost, 'root', undefined, config)
    expect(ghostRoot.status).toBe('not_found')
    expect(ghostRoot.messages).toEqual([])
    // A ghost thread with a recorded trigger seq has no predecessor to report as a parent either.
    const ghostParent = await context.read(h.commands, ghost, 'parent', undefined, config)
    expect(ghostParent.status).toBe('not_found')
    expect(ghostParent.messages).toEqual([])
  }, 20_000)

  it('pages a long thread with an opaque seq cursor and never returns another thread\'s messages', async () => {
    const bus = await startBus()
    const config = configFor(bus, { initialCursor: 'all' })
    const h = makeHost({ config, policy: { allowed: [{ id: 'alice' }] } })
    const context = localsessionKind.threadContext!
    const root = await postOk(bus, bus.tokens.human, { id: 'bulk-root', conversation: 'local', kind: 'command', payload: { text: 'bulk 0' } })
    for (let i = 1; i < 55; i++) {
      if (i % 2 === 1) await postOk(bus, bus.tokens.agent, { id: `bulk-${i}`, conversation: 'local', thread: 'bulk-root', kind: i % 4 === 1 ? 'status' : 'result', payload: { text: `bulk ${i}` } })
      else await postOk(bus, bus.tokens.human, { id: `bulk-${i}`, conversation: 'local', thread: 'bulk-root', kind: 'command', payload: { text: `bulk ${i}` } })
      if (i === 10 || i === 30) await postOk(bus, bus.tokens.human, { id: `other-${i}`, conversation: 'local', kind: 'command', payload: { text: 'other thread' } })
    }
    const first = await context.read(h.commands, root, 'thread', undefined, config)
    expect(first.messages).toHaveLength(CONTEXT_PAGE_LIMIT)
    expect(first.messages.map(item => item.id)).toEqual(['bulk-root', ...Array.from({ length: CONTEXT_PAGE_LIMIT - 1 }, (_, index) => `bulk-${index + 1}`)])
    expect(first.next).toMatch(/^seq:\d+$/)
    expect(first.status).toBe('available')
    expect(first.body).toMatchObject({ status: 'available', conversation: 'local', thread: 'bulk-root', message_id: 'bulk-root', part: 'thread', returned: CONTEXT_PAGE_LIMIT })
    const second = await context.read(h.commands, root, 'thread', first.next, config)
    expect(second.messages.map(item => item.id)).toEqual(Array.from({ length: 5 }, (_, index) => `bulk-${index + CONTEXT_PAGE_LIMIT}`))
    expect(second.next).toBeUndefined()
    const all = [...first.messages, ...second.messages]
    expect(all).toHaveLength(55)
    expect(new Set(all.map(item => item.id)).size).toBe(55)
    expect(all.some(item => item.id.startsWith('other-'))).toBe(false)
    expect(all.find(item => item.id === 'bulk-1')?.bot).toBe(true)
    expect(all.find(item => item.id === 'bulk-2')?.bot).toBeUndefined()
    await expect(context.read(h.commands, root, 'thread', 'page-2', config)).rejects.toThrow('Unknown Local Session Bus thread cursor')
    await expect(context.read(h.commands, root, 'thread', 'seq:01', config)).rejects.toThrow('Unknown Local Session Bus thread cursor')
  }, 20_000)

  it('rejects with safe errors when the Bus is unauthorized or unavailable and never echoes the token', async () => {
    const bus = await startBus()
    const config = configFor(bus, { initialCursor: 'all' })
    const h = makeHost({ config, policy: { allowed: [{ id: 'alice' }] } })
    const context = localsessionKind.threadContext!
    const trigger = await postOk(bus, bus.tokens.human, { id: 'root-1', conversation: 'local', kind: 'command', payload: { text: 'root command' } })
    const wrongTokenFile = join(bus.directory, 'wrong.token')
    writeFileSync(wrongTokenFile, 'wrong-token-value\n')
    const denied = await context.read(h.commands, trigger, 'thread', undefined,
      LocalSessionConfigSchema.parse({ ...config, tokenFile: wrongTokenFile })).catch((error: unknown) => error)
    expect(denied).toBeInstanceOf(Error)
    expect(String(denied)).toContain('Local Session Bus context read failed with HTTP 401 (unauthorized)')
    expect(String(denied)).not.toContain('wrong-token-value')
    expect(String(denied)).not.toContain(bus.tokens.agent)
    // A refused loopback connection is a plain rejection too, with no token in the message.
    const closed = createServer()
    await new Promise<void>(resolvePromise => closed.listen(0, '127.0.0.1', resolvePromise))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>(resolvePromise => closed.close(() => resolvePromise()))
    const down = await context.read(h.commands, trigger, 'root', undefined,
      LocalSessionConfigSchema.parse({ ...config, busUrl: `http://127.0.0.1:${port}` })).catch((error: unknown) => error)
    expect(down).toBeInstanceOf(Error)
    expect(String(down)).toContain('Local Session Bus context read failed: network error')
    expect(String(down)).not.toContain(bus.tokens.agent)
    await expect(context.read(h.commands, { ...trigger, channel: undefined, meta: {} }, 'thread', undefined, config))
      .rejects.toThrow('A Local Session Bus trigger is required')
    await expect(context.read(h.commands, trigger, 'thread', 'nonsense', config)).rejects.toThrow('Unknown Local Session Bus thread cursor')
    await expect(context.read(h.commands, trigger, 'thread', undefined, LocalSessionConfigSchema.parse({ ...config, busUrl: '' })))
      .rejects.toThrow('not a loopback http URL')
  }, 20_000)

  it('honors the caller\'s AbortSignal through commands.withSignal and rejects promptly when aborted in flight', async () => {
    const hanging = await startHangingStub()
    const tokenFile = join(tempDirectory('localsession-token-'), 'agent.token')
    writeFileSync(tokenFile, 'hanging-stub-agent-token\n')
    const config = LocalSessionConfigSchema.parse({ busUrl: hanging.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3 })
    const trigger = localsessionTrigger(message())
    const controller = new AbortController()
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal).withSignal(controller.signal)
    const result = localsessionKind.threadContext!.read(commands, trigger, 'thread', undefined, config).catch((error: unknown) => error)
    await waitFor(() => expect(hanging.requests.length).toBeGreaterThan(0))
    const started = Date.now()
    controller.abort()
    const error = await result
    // The read ends on the caller's abort, not on the 15 s request timeout.
    expect(Date.now() - started).toBeLessThan(2000)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain('Local Session Bus context read aborted')
    expect(String(error)).not.toContain('hanging-stub-agent-token')
  }, 20_000)

  it('stops a multi-page parent lookup within the caller\'s deadline instead of one timeout per page', async () => {
    // 500 thread messages need ten 50-message pages to reach the trigger at the end; each stub page takes 40 ms.
    const slow = Array.from({ length: 500 }, (_, index) => message({ id: `slow-${index + 1}`, thread: 'slow-root', seq: index + 1,
      payload: { text: `slow ${index + 1}` } }))
    const stub = await startStub(request => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/v1/conversations/local/messages') {
        const after = Number(url.searchParams.get('after_seq') ?? '0')
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const thread = url.searchParams.get('thread')
        const matching = slow.filter(item => item.seq > after && (thread === null || item.thread === thread)).slice(0, limit)
        return { status: 200, body: { items: matching, next_seq: matching.at(-1)?.seq ?? after, head_seq: slow.length } }
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } }
    }, 40)
    const tokenFile = join(tempDirectory('localsession-token-'), 'agent.token')
    writeFileSync(tokenFile, 'slow-stub-agent-token\n')
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3 })
    const trigger = localsessionTrigger(slow.at(-1)!)
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal).withSignal(AbortSignal.timeout(90))
    const started = Date.now()
    const error = await localsessionKind.threadContext!.read(commands, trigger, 'parent', undefined, config).catch((problem: unknown) => problem)
    const elapsed = Date.now() - started
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toMatch(/timed out|aborted/)
    expect(elapsed).toBeLessThan(1500)
    // Far fewer than the ten pages the lookup would need: the caller's deadline cancelled it mid-pagination.
    expect(stub.requests.length).toBeLessThan(10)
    expect(String(error)).not.toContain('slow-stub-agent-token')
  }, 20_000)

  it('keeps the ordinary request timeout working without a caller signal and reports a safe timeout error', async () => {
    const hanging = await startHangingStub()
    const tokenFile = join(tempDirectory('localsession-token-'), 'agent.token')
    writeFileSync(tokenFile, 'timeout-stub-agent-token\n')
    const config = LocalSessionConfigSchema.parse({ busUrl: hanging.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3 })
    const trigger = localsessionTrigger(message())
    const original = AbortSignal.timeout.bind(AbortSignal)
    // Shrink only the per-request timeout (15 s) to keep this test fast; the read-level deadline stays well beyond it.
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => original(ms >= 20_000 ? 5_000 : Math.min(ms, 60)))
    try {
      const started = Date.now()
      const error = await localsessionKind.threadContext!.read(new Commands(() => testDeployment(), {}, new AbortController().signal), trigger, 'thread', undefined, config)
        .catch((problem: unknown) => problem)
      expect(Date.now() - started).toBeLessThan(2000)
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toContain('timed out')
      expect(String(error)).not.toContain('timeout-stub-agent-token')
    } finally { spy.mockRestore() }
  }, 20_000)

  it('reports truncated, not not_found, when a legacy Bus scan budget ends before the root is found', async () => {
    const total = 1150
    const stub = await startStub(request => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/v1/conversations/local/messages') {
        // A v1 Bus rejects the thread filter and has no head_seq; every page is another thread's messages.
        if (url.searchParams.has('thread')) return { status: 400, body: { error: { code: 'invalid_query', message: 'Unsupported query parameter.' } } }
        const after = Number(url.searchParams.get('after_seq') ?? '0')
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const items = Array.from({ length: Math.max(0, Math.min(limit, total - after)) }, (_, index) =>
          message({ id: `other-${after + index + 1}`, thread: 'other-thread', seq: after + index + 1, payload: { text: 'other' } }))
        return { status: 200, body: { items, next_seq: items.at(-1)?.seq ?? after } }
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } }
    })
    const tokenFile = join(tempDirectory('localsession-token-'), 'agent.token')
    writeFileSync(tokenFile, 'v1-budget-agent-token\n')
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3 })
    // The target root exists far beyond the legacy 10×100-message scan budget.
    const trigger = localsessionTrigger(message({ id: 'far-root', thread: 'far-root', seq: total - 10 }))
    const context = localsessionKind.threadContext!
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
    const root = await context.read(commands, trigger, 'root', undefined, config)
    expect(root.status).toBe('truncated')
    expect(root.messages).toEqual([])
    expect(root.body).toMatchObject({ status: 'truncated', conversation: 'local', thread: 'far-root', message_id: 'far-root', part: 'root', filter: 'conversation' })
  }, 20_000)

  it('reports not_found, not no_parent, for a ghost-thread parent that has a recorded seq', async () => {
    const other = [1, 2, 3].map(seq => message({ id: `other-${seq}`, thread: 'other-thread', seq, payload: { text: 'other' } }))
    const stub = await startStub(request => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/v1/conversations/local/messages') {
        if (url.searchParams.has('thread')) return { status: 400, body: { error: { code: 'invalid_query', message: 'Unsupported query parameter.' } } }
        const after = Number(url.searchParams.get('after_seq') ?? '0')
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const items = other.filter(item => item.seq > after).slice(0, limit)
        return { status: 200, body: { items, next_seq: items.at(-1)?.seq ?? after } }
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } }
    })
    const tokenFile = join(tempDirectory('localsession-token-'), 'agent.token')
    writeFileSync(tokenFile, 'v1-ghost-agent-token\n')
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3 })
    const ghost = localsessionTrigger(message({ id: 'ghost-msg', thread: 'ghost-thread', seq: 4 }))
    const context = localsessionKind.threadContext!
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
    const parent = await context.read(commands, ghost, 'parent', undefined, config)
    expect(parent.status).toBe('not_found')
    expect(parent.messages).toEqual([])
    expect(parent.body).toMatchObject({ status: 'not_found', conversation: 'local', thread: 'ghost-thread', message_id: 'ghost-msg', part: 'parent' })
    expect((await context.read(commands, ghost, 'root', undefined, config)).status).toBe('not_found')
  }, 20_000)
})

// ---------------------------------------------------------------------------
// First-run cursor: `latest` (default) positions a fresh cursor at the Bus head; `all` replays history.
// ---------------------------------------------------------------------------

describe('localsession first-run cursor', () => {
  it('latest skips pre-existing history on a Bus with head_seq, all replays it, and an existing cursor still catches up', async () => {
    const bus = await startBus()
    await postOk(bus, bus.tokens.human, { id: 'hist-1', conversation: 'local', kind: 'command', payload: { text: 'history one' } })
    await postOk(bus, bus.tokens.agent, { id: 'hist-status', conversation: 'local', thread: 'hist-1', kind: 'status', payload: { text: 'working' } })
    await postOk(bus, bus.tokens.human, { id: 'hist-2', conversation: 'local', thread: 'hist-1', kind: 'command', payload: { text: 'history two' } })
    const probe = await bus.get(bus.tokens.agent, 'local', 0, 1)
    const reportsHead = typeof probe.body.head_seq === 'number'
    // Explicit `all` keeps the S1 replay-from-zero behavior: both historical commands reach the Engine.
    const replay = makeHost({ config: configFor(bus, { initialCursor: 'all' }), policy: { allowed: [{ id: 'alice' }] }, registered: false })
    const stopReplay = startPlugin(replay)
    await waitFor(() => expect(replay.received).toHaveLength(2), 5000)
    expect(replay.received.map(trigger => trigger.text)).toEqual(['history one', 'history two'])
    await waitFor(() => expect(replay.store.get(KV.localsession.cursor('local'))).toBe(3))
    await stopReplay()
    // Default `latest` on a fresh state: a Bus v2 head_seq positions the KV cursor without receiving the history.
    const fresh = makeHost({ config: configFor(bus), policy: { allowed: [{ id: 'alice' }] }, registered: false })
    expect(fresh.store.settings().sources.localsession!.config.initialCursor).toBe('latest')
    const stopFresh = startPlugin(fresh)
    if (reportsHead) {
      await waitFor(() => expect(fresh.store.get(KV.localsession.cursor('local'))).toBe(3))
      await waitFor(() => expect(fresh.board.all.localsession).toMatchObject({ state: 'ready' }))
      await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
      expect(fresh.received).toHaveLength(0)
    } else {
      // Bus v1 has no head_seq: latest falls back to after_seq=0 and records that on the ready detail instead of breaking.
      await waitFor(() => expect(fresh.received).toHaveLength(2))
      await waitFor(() => expect(fresh.board.all.localsession).toMatchObject({ state: 'ready' }))
      expect(fresh.board.all.localsession!.detail).toContain('head_seq')
      expect(fresh.board.all.localsession!.detail).toContain('replayed from after_seq=0')
      await waitFor(() => expect(fresh.store.get(KV.localsession.cursor('local'))).toBe(3))
    }
    const baseline = fresh.received.length
    expect((await bus.post(bus.tokens.human, { id: 'new-1', conversation: 'local', thread: 'hist-1', kind: 'command', payload: { text: 'after baseline' } })).status).toBe(200)
    await waitFor(() => expect(fresh.received.length).toBe(baseline + 1))
    expect(fresh.received.at(-1)!.text).toBe('after baseline')
    await waitFor(() => expect(fresh.store.get(KV.localsession.cursor('local'))).toBe(4))
    // An existing KV cursor is always caught up from: a command written while the plugin is off is delivered on restart.
    await stopFresh()
    expect((await bus.post(bus.tokens.human, { id: 'offline-1', conversation: 'local', thread: 'hist-1', kind: 'command', payload: { text: 'written while off' } })).status).toBe(200)
    startPlugin(fresh)
    await waitFor(() => expect(fresh.received.length).toBe(baseline + 2))
    expect(fresh.received.at(-1)!.text).toBe('written while off')
    await waitFor(() => expect(fresh.store.get(KV.localsession.cursor('local'))).toBe(5))
  }, 20_000)

  it('uses head_seq for the latest baseline and the thread query for context on a Bus v2-style endpoint', async () => {
    const stubMessages: BusMessage[] = [
      message({ id: 'v2-root', thread: 'v2-root', seq: 1, payload: { text: 'v2 root' } }),
      message({ id: 'v2-status', thread: 'v2-root', seq: 2, from: { type: 'agent', id: 'orchestrator' }, kind: 'status', payload: { text: 'v2 working' } }),
      message({ id: 'v2-follow', thread: 'v2-root', seq: 3, payload: { text: 'v2 follow' } }),
    ]
    const stub = await startStub(request => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/v1/conversations/local/messages') {
        const after = Number(url.searchParams.get('after_seq') ?? '0')
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const thread = url.searchParams.get('thread')
        const head = stubMessages.at(-1)?.seq ?? 0
        const items = stubMessages.filter(item => item.seq > after && (thread === null || item.thread === thread)).slice(0, limit)
        return { status: 200, body: { items, next_seq: items.at(-1)?.seq ?? after, head_seq: head } }
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } }
    })
    const tokenFile = join(tempDirectory('localsession-token-'), 'agent.token')
    writeFileSync(tokenFile, 'stub-v2-agent-token\n')
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3 })
    expect(config.initialCursor).toBe('latest')
    const h = makeHost({ config, policy: { allowed: [{ id: 'alice' }] }, registered: false })
    const stop = startPlugin(h)
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(3))
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150))
    expect(h.received).toHaveLength(0)
    expect(stub.requests.some(request => request.method === 'GET' && (request.url ?? '').includes('after_seq=0&limit=1'))).toBe(true)
    const next = message({ id: 'v2-new', thread: 'v2-root', seq: 4, payload: { text: 'v2 new' } })
    stubMessages.push(next)
    await waitFor(() => expect(h.received).toHaveLength(1))
    expect(h.received[0]!.id).toBe(key('localsession', 'local', 'v2-new'))
    expect(h.received[0]!.text).toBe('v2 new')
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(4))
    const part = await localsessionKind.threadContext!.read(h.commands, localsessionTrigger(next), 'thread', undefined, config)
    expect(part.messages.map(item => item.id)).toEqual(['v2-root', 'v2-status', 'v2-follow', 'v2-new'])
    expect(part.next).toBeUndefined()
    expect(part.messages.find(item => item.id === 'v2-status')?.bot).toBe(true)
    expect(part.messages.find(item => item.id === 'v2-root')?.bot).toBeUndefined()
    expect(stub.requests.some(request => (request.url ?? '').includes('thread=v2-root'))).toBe(true)
    await stop()
  }, 20_000)

  it('keeps Bus v1 compatibility: no head_seq replays from after_seq=0 with a recorded note and thread context filters locally', async () => {
    const v1Messages: BusMessage[] = [
      message({ id: 'v1-root', thread: 'v1-root', seq: 1, payload: { text: 'v1 root' } }),
      message({ id: 'v1-status', thread: 'v1-root', seq: 2, from: { type: 'agent', id: 'orchestrator' }, kind: 'status', payload: { text: 'v1 working' } }),
      message({ id: 'v1-follow', thread: 'v1-root', seq: 3, payload: { text: 'v1 follow' } }),
    ]
    const stub = await startStub(request => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/v1/conversations/local/messages') {
        // A v1 Bus rejects the v2 thread filter and never reports head_seq.
        if (url.searchParams.has('thread')) return { status: 400, body: { error: { code: 'invalid_query', message: 'Unsupported query parameter.' } } }
        const after = Number(url.searchParams.get('after_seq') ?? '0')
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const items = v1Messages.filter(item => item.seq > after).slice(0, limit)
        return { status: 200, body: { items, next_seq: items.at(-1)?.seq ?? after } }
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } }
    })
    const tokenFile = join(tempDirectory('localsession-token-'), 'agent.token')
    writeFileSync(tokenFile, 'stub-v1-agent-token\n')
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 0.05, failuresBeforeError: 3 })
    const h = makeHost({ config, policy: { allowed: [{ id: 'alice' }] }, registered: false })
    const stop = startPlugin(h)
    await waitFor(() => expect(h.received).toHaveLength(2))
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    expect(h.received.map(trigger => trigger.text)).toEqual(['v1 root', 'v1 follow'])
    expect(h.board.all.localsession!.detail).toContain('head_seq')
    expect(h.board.all.localsession!.detail).toContain('replayed from after_seq=0')
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(3))
    const follow = localsessionTrigger(v1Messages[2]!)
    const context = localsessionKind.threadContext!
    const part = await context.read(h.commands, follow, 'thread', undefined, config)
    expect(part.messages.map(item => item.id)).toEqual(['v1-root', 'v1-status', 'v1-follow'])
    expect(part.next).toBeUndefined()
    expect(part.messages.find(item => item.id === 'v1-status')?.bot).toBe(true)
    expect(stub.requests.some(request => (request.url ?? '').includes('thread=v1-root'))).toBe(true)
    expect((await context.read(h.commands, follow, 'parent', undefined, config)).messages.map(item => item.id)).toEqual(['v1-status'])
    expect((await context.read(h.commands, follow, 'root', undefined, config)).messages.map(item => item.id)).toEqual(['v1-root'])
    await stop()
  }, 20_000)
})

// ---------------------------------------------------------------------------
// The plugin's watch loop against real Bus processes.
// ---------------------------------------------------------------------------

describe('localsession watch loop', () => {
  it('receives only human commands through the real plugin, ignores the agent\'s own status/result, and resumes from the KV cursor after a restart', async () => {
    const bus = await startBus()
    const h = makeHost({ config: configFor(bus, { conversations: [{ id: 'local', listen: 'mentions' }], pollSeconds: 30 }), policy: { allowed: [{ id: 'alice' }] },
      registered: false, evalMode: 'observe' })
    const stop = startPlugin(h)
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    // The first round read from after_seq=0 and found nothing; start the Bus conversation with a human command.
    const posted = await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'please fix the login page' } })
    expect(posted.status).toBe(200)
    // pollSeconds is 30 s, so only the WebSocket wake (or its connect catch-up) can deliver this promptly.
    await waitFor(() => expect(h.received).toHaveLength(1), 5000)
    const first = h.received[0]!
    expect(first).toEqual(localsessionTrigger(message({ payload: { text: 'please fix the login page' }, created_at: (posted.body as { created_at: string }).created_at })))
    expect(first.id).toBe(key('localsession', 'local', 'cmd-1'))
    expect(first.threads).toEqual([{ source: 'localsession', id: 'local/cmd-1' }])
    expect(first.channel).toEqual({ source: 'localsession', thread: 'local/cmd-1', address: { conversation: 'local', thread: 'cmd-1', message_id: 'cmd-1' } })
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(1))
    expect(h.store.triggers.get(first.id)).toBeDefined()
    expect(h.store.threads.get('localsession:local/cmd-1')?.ref).toEqual({ source: 'localsession', id: 'local/cmd-1' })
    // The agent's own status and result are valid Bus messages, but never Triggers and never fed back to the Engine.
    expect((await bus.post(bus.tokens.agent, { id: 'working-1', conversation: 'local', thread: 'cmd-1', kind: 'status', payload: { text: 'working' } })).status).toBe(200)
    expect((await bus.post(bus.tokens.agent, { id: 'done-1', conversation: 'local', thread: 'cmd-1', kind: 'result', payload: { text: 'done' } })).status).toBe(200)
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(3))
    expect(h.received).toHaveLength(1)
    expect(h.store.triggers.get(key('localsession', 'local', 'working-1'))).toBeUndefined()
    expect(h.store.triggers.get(key('localsession', 'local', 'done-1'))).toBeUndefined()
    // A later human follow-up in the existing Bus thread maps to the same composite thread but a fresh Trigger id.
    expect((await bus.post(bus.tokens.human, { id: 'cmd-2', conversation: 'local', thread: 'cmd-1', kind: 'command', payload: { text: 'also the header' } })).status).toBe(200)
    await waitFor(() => expect(h.received).toHaveLength(2))
    const second = h.received[1]!
    expect(second.id).toBe(key('localsession', 'local', 'cmd-2'))
    expect(second.threads).toEqual([{ source: 'localsession', id: 'local/cmd-1' }])
    expect(second.channel).toEqual({ source: 'localsession', thread: 'local/cmd-1', address: { conversation: 'local', thread: 'cmd-1', message_id: 'cmd-2' } })
    expect(second.human).toBe(true)
    expect(second.addressed).toBe('direct')
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(4))
    // A Bus idempotent replay of cmd-2 does not create another Trigger, and the Engine itself deduplicates the same Trigger id.
    expect((await bus.post(bus.tokens.human, { id: 'cmd-2', conversation: 'local', thread: 'cmd-1', kind: 'command', payload: { text: 'also the header' } })).status).toBe(200)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120))
    expect(h.received).toHaveLength(2)
    expect(h.engine.receive(second)).toBe('duplicate')
    // Stop the plugin, write while it is off, and start it again on the same Store: it catches up from the persisted cursor only.
    const healthBefore = { ...h.board.all }
    expect(healthBefore.localsession).toMatchObject({ state: 'ready' })
    await stop()
    expect((await bus.post(bus.tokens.human, { id: 'cmd-offline', conversation: 'local', thread: 'cmd-1', kind: 'command', payload: { text: 'written while off' } })).status).toBe(200)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120))
    expect(h.received).toHaveLength(2)
    expect(h.store.get(KV.localsession.cursor('local'))).toBe(4)
    startPlugin(h)
    await waitFor(() => expect(h.received).toHaveLength(3))
    expect(h.received[2]!.text).toBe('written while off')
    expect(h.received[2]!.id).toBe(key('localsession', 'local', 'cmd-offline'))
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(5))
    expect(h.received.map(trigger => trigger.id)).toEqual([first.id, second.id, key('localsession', 'local', 'cmd-offline')])
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
  }, 20_000)

  it('advances only after a successful receive: an interrupted message keeps the cursor, retries, and raises health at the failure threshold', async () => {
    const bus = await startBus()
    let failing = true
    const ref: { engine?: Engine } = {}
    const h = makeHost({ config: configFor(bus, { pollSeconds: 0.05, failuresBeforeError: 2, initialCursor: 'all' }), policy: { allowed: [{ id: 'alice' }] }, registered: false,
      receive: async (trigger: Trigger) => {
        if (failing && trigger.text === 'second') throw new Error('simulated receive failure')
        return ref.engine!.receive(trigger)
      } })
    ref.engine = h.engine
    expect((await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'first' } })).status).toBe(200)
    expect((await bus.post(bus.tokens.human, { id: 'cmd-2', conversation: 'local', kind: 'command', payload: { text: 'second' } })).status).toBe(200)
    startPlugin(h)
    await waitFor(() => expect(h.received).toHaveLength(1))
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(1))
    // The second command throws inside receive: nothing is stored, and repeated polls keep failing at the same cursor.
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'error', code: 'pollFailures' }))
    expect(Number(h.board.all.localsession!.values?.count)).toBeGreaterThanOrEqual(2)
    expect(h.board.all.localsession!.detail).toContain('simulated receive failure')
    expect(h.store.get(KV.localsession.cursor('local'))).toBe(1)
    expect(h.received).toHaveLength(1)
    expect(h.store.triggers.get(key('localsession', 'local', 'cmd-2'))).toBeUndefined()
    // Once the failure clears, the next poll reads from the persisted cursor, receives cmd-2 exactly once, and recovers health.
    failing = false
    await waitFor(() => expect(h.received).toHaveLength(2))
    expect(h.received.map(trigger => trigger.text)).toEqual(['first', 'second'])
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(2))
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    expect(h.store.triggers.get(key('localsession', 'local', 'cmd-2'))).toBeDefined()
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120))
    expect(h.received).toHaveLength(2)
  }, 20_000)

  it('counts a successful filtered or duplicate receive as handled and moves the cursor past it', async () => {
    const bus = await startBus()
    const h = makeHost({ config: configFor(bus, { pollSeconds: 0.05, initialCursor: 'all' }), policy: { allowed: [{ id: 'alice' }] }, registered: false,
      receive: async () => 'filtered' })
    expect((await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'filtered for now' } })).status).toBe(200)
    startPlugin(h)
    await waitFor(() => expect(h.received).toHaveLength(1))
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(1))
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    expect(h.received[0]!.id).toBe(key('localsession', 'local', 'cmd-1'))
  }, 20_000)

  it('counts an unreadable token file toward health, recovers when it appears, and never leaks the token', async () => {
    const bus = await startBus()
    const missingToken = join(bus.directory, 'not-written-yet.token')
    const h = makeHost({ config: configFor(bus, { tokenFile: missingToken, pollSeconds: 0.05, failuresBeforeError: 2 }), policy: { allowed: [{ id: 'alice' }] }, registered: false })
    startPlugin(h)
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'error', code: 'pollFailures' }))
    expect(h.board.all.localsession!.detail).toContain('could not be read')
    expect(h.board.all.localsession!.detail).not.toContain(bus.tokens.agent)
    // Writing the token file lets the next poll read and use it; the empty conversation is a successful round.
    writeFileSync(missingToken, bus.tokens.agent)
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    expect((await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'token recovered' } })).status).toBe(200)
    await waitFor(() => expect(h.received).toHaveLength(1))
    expect(h.received[0]!.text).toBe('token recovered')
    expect(JSON.stringify(h.board.all.localsession)).not.toContain(bus.tokens.agent)
  }, 20_000)

  it('falls back to polling when the WebSocket cannot connect, and stops timers and socket on disposal', async () => {
    vi.stubGlobal('WebSocket', class { constructor() { throw new Error('WebSocket is unavailable in this test') } })
    const bus = await startBus()
    const h = makeHost({ config: configFor(bus, { pollSeconds: 0.05, failuresBeforeError: 2 }), policy: { allowed: [{ id: 'alice' }] }, registered: false })
    const stop = startPlugin(h)
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    expect((await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'poll me' } })).status).toBe(200)
    await waitFor(() => expect(h.received).toHaveLength(1), 5000)
    expect(h.received[0]!.text).toBe('poll me')
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(1))
    await stop()
    vi.unstubAllGlobals()
    const before = h.store.get(KV.localsession.cursor('local'))
    expect((await bus.post(bus.tokens.human, { id: 'cmd-2', conversation: 'local', kind: 'command', payload: { text: 'after stop' } })).status).toBe(200)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 180))
    expect(h.store.get(KV.localsession.cursor('local'))).toBe(before)
    expect(h.received).toHaveLength(1)
  }, 20_000)

  it('waits for setup, pauses when off or unconfigured, and starts reading when settings enable it', async () => {
    // setup not configured: paused with the shared setupPending health code and no Bus activity.
    const pending = makeHost({ config: { busUrl: 'http://127.0.0.1:9', tokenFile: join(tmpdir(), 'never-read.token') }, configured: false, registered: false })
    const stopPending = startPlugin(pending)
    await waitFor(() => expect(pending.board.all.localsession).toMatchObject({ state: 'paused', code: 'setupPending' }))
    expect(pending.received).toHaveLength(0)
    await stopPending()
    // disabled Source: paused as sourceOff until a settings save enables it with a real Bus configuration.
    const bus = await startBus()
    const h = makeHost({ enabled: false, registered: false })
    const stop = startPlugin(h)
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'paused', code: 'sourceOff' }))
    h.setConfig(configFor(bus, { pollSeconds: 0.05 }), true)
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'ready' }))
    // The Source only reads messages after it is enabled and has positioned its first-run cursor.
    expect((await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'enable then read' } })).status).toBe(200)
    await waitFor(() => expect(h.received).toHaveLength(1))
    expect(h.received[0]!.id).toBe(key('localsession', 'local', 'cmd-1'))
    await waitFor(() => expect(h.store.get(KV.localsession.cursor('local'))).toBe(1))
    h.setConfig(undefined, false)
    await waitFor(() => expect(h.board.all.localsession).toMatchObject({ state: 'paused', code: 'sourceOff' }))
    await stop()
  }, 20_000)
})

// ---------------------------------------------------------------------------
// Packaging wiring.
// ---------------------------------------------------------------------------

describe('localsession packaging', () => {
  it('exports the built plugin, builds the localsession-watch entry, and enables it only in the localgit profile example', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { exports: Record<string, unknown> }
    expect(pkg.exports['./localsession-watch']).toBe('./lib/localsession-watch.js')
    expect(readFileSync(join(ROOT, 'tsdown.config.ts'), 'utf8')).toContain("'localsession-watch': 'src/sources/localsession.ts'")
    const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
    expect(patch).toMatch(/- id: dsh-superagent-localsession\s*\n\s+name: dsh-superagent\/localsession-watch\s*\n\s+disabled: true/)
    expect(patch).toMatch(/- id: dsh-superagent-github\s*\n\s+name: dsh-superagent\/github-watch/)
    const profile = readFileSync(join(ROOT, 'examples', 'profile.localgit.cordis.patch.yml'), 'utf8')
    expect(profile).toMatch(/repositoryProvider:\s*\n\s+kind: localgit\s*\n\s+path: .+/)
    expect(profile).toMatch(/baseBranch: .+/)
    expect(profile).toMatch(/authorName: .+/)
    expect(profile).toMatch(/authorEmail: .+/)
    expect(profile).toMatch(/^- id: dsh-superagent-github\s*\n\s+disabled: true\s*$/m)
    expect(profile).toMatch(/^- id: dsh-superagent-localsession\s*\n\s+disabled: false\s*$/m)
    // The profile carries no token value; the Bus token stays in its separately configured tokenFile.
    expect(profile).not.toMatch(/token:\s*\S/)
  })
})
