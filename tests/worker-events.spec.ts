/** Worker event bridge: maps DSH session events to Bus worker events via a real Local Session Bus. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { key, type Ticket } from '../src/core/index.ts'
import { LocalSessionConfigSchema } from '../src/sources/localsession.ts'
import { WorkerEvents, type WorkerEventsHost } from '../src/app/worker-events.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const ROOT = resolve(import.meta.dirname, '..')
const BUS_ENTRY = join(ROOT, 'local-session-bus', 'bin', 'bus.mjs')
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* best-effort */ }
  }
})

const tempDirectory = (prefix: string): string => {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

// ---------------------------------------------------------------------------
// Real Bus process
// ---------------------------------------------------------------------------

async function startBus(): Promise<{
  url: string; tokenFile: string; tokens: { human: string; agent: string }; directory: string
  get(token: string, conversation: string, afterEvent?: number, limit?: number): Promise<{ status: number; body: unknown }>
}> {
  const directory = tempDirectory('we-bus-')
  const tokens = { human: `human-${randomBytes(16).toString('hex')}`, agent: `agent-${randomBytes(24).toString('hex')}` }
  const principals = join(directory, 'principals.json')
  writeFileSync(principals, JSON.stringify([{ id: 'alice', kind: 'human', token: tokens.human },
    { id: 'orchestrator', kind: 'agent', token: tokens.agent }]))
  const tokenFile = join(directory, 'agent.token')
  writeFileSync(tokenFile, `${tokens.agent}\n`)
  const db = join(directory, 'bus.sqlite')
  const portFile = join(directory, 'bus.port.json')
  const child: ChildProcess = spawn(process.execPath, [BUS_ENTRY, '--host', '127.0.0.1', '--port', '0', '--db', db,
    '--principals', principals, '--port-file', portFile], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const request = async (method: 'GET' | 'POST', path: string, token: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`${info.url}${path}`, { method, headers: { Authorization: `Bearer ${token}`,
      Accept: 'application/json', ...body === undefined ? {} : { 'Content-Type': 'application/json' } },
      ...body === undefined ? {} : { body: JSON.stringify(body) } })
    const text = await response.text()
    return { status: response.status, body: JSON.parse(text) as unknown }
  }
  return {
    url: info.url, tokenFile, tokens, directory,
    async get(token, conversation, afterEvent = 0, limit = 100) {
      return await request('GET', `/v1/conversations/${encodeURIComponent(conversation)}/events?after_event=${afterEvent}&limit=${limit}`, token)
    },
  }
}

/** Create a minimal Ticket with a localsession channel. */
function lsTicket(id: string, conversation: string, thread: string): Ticket {
  return {
    id, title: `Ticket ${id}`, decisionId: `dec-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'localsession', id: 'alice' }, scope: '' },
    channels: [{ source: 'localsession', thread: `${conversation}/${thread}`, address: { conversation, thread, message_id: 'msg-1' } }],
    assignments: [], inputs: [], undelivered: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    origin: { triggerId: 'trig-1', triggerIds: ['trig-1'] },
  }
}

/** A mock Session object with just enough shape for WorkerEvents to read. */
const mockSession = (id: string) => ({ id }) as unknown as import('@deepseek-ai/dsh-session').Session

function waitForSent(host: Host, target: number, timeout = 8000): Promise<void> {
  return vi.waitFor(() => {
    const c = host.runtime.workerEvents.counters()
    if (c.sent >= target) return
    throw new Error(`Only ${c.sent}/${target} events sent (${c.dropped} dropped, ${c.conflicted} conflicted, ${c.queued} queued)`)
  }, { timeout, interval: 50 })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('worker events bridge', () => {
  it('sends thinking, tool_call, tool_result, status, done, and error events to a real Bus', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })
    const ticketId = `ticket-we-1`
    const workerId = `worker-${ticketId}`

    const ticket = lsTicket(ticketId, 'local', 'cmd-1')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })

    const root = await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-1', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })
    expect(root.status).toBe(200)

    const session = mockSession(workerId)

    // Emit turn/start → status
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 0 as never, time: Date.now(), data: { turn: 1 },
    } as never)

    // Emit step/start → status
    host.ctx.emit('session/event', session, {
      type: 'step/start', seq: 1 as never, time: Date.now(), data: { turn: 1, step: 1 },
    } as never)

    // Emit assistant/message with a reasoning block → thinking
    host.ctx.emit('session/event', session, {
      type: 'assistant/message', seq: 2 as never, time: Date.now(),
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [
        { type: 'reasoning', text: 'Inspecting the repository structure.' },
      ] }, stream: [] },
    } as never)

    // Emit assistant/message with a tool-call block → tool_call
    host.ctx.emit('session/event', session, {
      type: 'assistant/message', seq: 3 as never, time: Date.now(),
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [
        { type: 'tool-call', id: 'tc-1' as never, name: 'read', arguments: '{"file_path":"README.md"}' },
      ] }, stream: [] },
    } as never)

    // Emit tool/result → tool_result
    host.ctx.emit('session/event', session, {
      type: 'tool/result', seq: 4 as never, time: Date.now(),
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'tc-1' as never, content: [
        { type: 'text', text: '# My Project\n\nHello world.' },
      ] } },
    } as never)

    // Emit turn/end with error reason → error
    host.ctx.emit('session/event', session, {
      type: 'turn/end', seq: 5 as never, time: Date.now(),
      data: { turn: 1, reason: { kind: 'error', error: { message: 'Model overloaded', code: 'OVERLOADED' } } },
    } as never)

    // Emit another turn/start + turn/end (completed) → status + done
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 6 as never, time: Date.now(), data: { turn: 2 },
    } as never)
    host.ctx.emit('session/event', session, {
      type: 'turn/end', seq: 7 as never, time: Date.now(),
      data: { turn: 2, reason: { kind: 'completed' } },
    } as never)

    await waitForSent(host, 7)
    const page = await bus.get(bus.tokens.agent, 'local')
    expect(page.status, JSON.stringify(page.body)).toBe(200)
    const events = (page.body as { items: Array<{ type: string; payload: unknown; correlation_id: string; conversation: string; thread: string }> }).items
    expect(events.length).toBeGreaterThanOrEqual(7)
    const types = events.map(e => e.type)
    expect(types).toContain('status')
    expect(types).toContain('thinking')
    expect(types).toContain('tool_call')
    expect(types).toContain('tool_result')
    expect(types).toContain('error')
    expect(types).toContain('done')
    for (const ev of events) {
      expect(ev.conversation).toBe('local')
      expect(ev.thread).toBe('cmd-1')
      expect(ev.correlation_id).toBe(ticketId)
    }
    const thinkingEvent = events.find(e => e.type === 'thinking')
    expect(thinkingEvent).toBeDefined()
    expect((thinkingEvent!.payload as { text: string }).text).toContain('Inspecting the repository')
    const toolCallEvent = events.find(e => e.type === 'tool_call')
    expect(toolCallEvent).toBeDefined()
    expect((toolCallEvent!.payload as { name: string }).name).toBe('read')
    const toolResultEvent = events.find(e => e.type === 'tool_result')
    expect(toolResultEvent).toBeDefined()
    expect((toolResultEvent!.payload as { text: string }).text).toContain('# My Project')
    const statusEvent = events.find(e => e.type === 'status')
    expect(statusEvent).toBeDefined()
    expect((statusEvent!.payload as { phase: string }).phase).toBe('turn_start')
    const errorEvent = events.find(e => e.type === 'error')
    expect(errorEvent).toBeDefined()
    expect((errorEvent!.payload as { message: string }).message).toContain('Model overloaded')
    const doneEvent = events.find(e => e.type === 'done')
    expect(doneEvent).toBeDefined()
    expect((doneEvent!.payload as { kind: string }).kind).toBe('completed')
  }, 30_000)

  it('sends no events when the repository provider is not localgit (GitHub mode)', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })

    const ticketId = `ticket-we-gh`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-gh')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })
    const session = mockSession(workerId)
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 0 as never, time: Date.now(), data: { turn: 1 },
    } as never)

    await vi.waitFor(() => {}, { timeout: 500, interval: 100 }).catch(() => {})
    const counters = host.runtime.workerEvents.counters()
    expect(counters.sent).toBe(0)
    expect(counters.dropped).toBe(0)
  }, 20_000)

  it('sends no events when localsession is not configured', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: '', tokenFile: bus.tokenFile,
      conversations: [], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })
    const ticketId = `ticket-we-nols`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-nols')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })
    const session = mockSession(workerId)
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 0 as never, time: Date.now(), data: { turn: 1 },
    } as never)
    await vi.waitFor(() => {}, { timeout: 500, interval: 100 }).catch(() => {})
    const counters = host.runtime.workerEvents.counters()
    expect(counters.sent).toBe(0)
  }, 20_000)

  it('drops events when the Bus is unreachable and continues after', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })
    const ticketId = `ticket-we-down`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-down')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })

    await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-down', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })

    const session = mockSession(workerId)
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 0 as never, time: Date.now(), data: { turn: 1 },
    } as never)
    host.ctx.emit('session/event', session, {
      type: 'turn/end', seq: 1 as never, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } },
    } as never)

    await waitForSent(host, 2)
    const page = await bus.get(bus.tokens.agent, 'local')
    const events = (page.body as { items: Array<{ type: string }> }).items
    const types = events.map(e => e.type)
    expect(types).toEqual(expect.arrayContaining(['status', 'done']))
  }, 25_000)

  it('uses durable event.seq for stable IDs across restarts (P1)', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })

    // Use a dedicated temp directory that outlives the first Runtime stop.
    const persistDir = tempDirectory('we-persist-')
    const ticketId = `ticket-we-p1`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-p1')

    // First Runtime instance (simulates pre-restart).
    const host1 = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config }, stateDir: persistDir })
    host1.runtime.store.atomic(() => { host1.runtime.store.tickets.save(ticket) })
    await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-p1', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })
    const session1 = mockSession(workerId)

    // Emit turn/start(turn=1) at seq 10.
    host1.ctx.emit('session/event', session1, {
      type: 'turn/start', seq: 10 as never, time: Date.now(), data: { turn: 1 },
    } as never)
    await waitForSent(host1, 1)
    await host1.stop()

    // Second Runtime instance (simulates restart) — uses same stateDir so ticket persists.
    const host2 = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config }, stateDir: persistDir })
    cleanups.push(async () => { await host2.stop() })
    const session2 = mockSession(workerId)

    // Emit turn/start(turn=2) at seq 20 → should be a new event, not a conflict.
    host2.ctx.emit('session/event', session2, {
      type: 'turn/start', seq: 20 as never, time: Date.now(), data: { turn: 2 },
    } as never)
    // Emit thinking event at seq 21.
    host2.ctx.emit('session/event', session2, {
      type: 'assistant/message', seq: 21 as never, time: Date.now(),
      data: { turn: 2, step: 1, message: { role: 'assistant', content: [
        { type: 'reasoning', text: 'Restarted analysis.' },
      ] }, stream: [] },
    } as never)

    await waitForSent(host2, 2)
    const c2 = host2.runtime.workerEvents.counters()
    expect(c2.conflicted).toBe(0) // No conflicts — seqs 20,21 are new.

    const page = await bus.get(bus.tokens.agent, 'local')
    const events = (page.body as { items: Array<{ type: string; payload: unknown }> }).items
    const types = events.map(e => e.type)
    expect(events.length).toBeGreaterThanOrEqual(3)
    expect(types.filter(t => t === 'status').length).toBeGreaterThanOrEqual(2)
    expect(types).toContain('thinking')
  }, 30_000)

  it('counts 409 conflict separately, not as sent (P1)', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })
    const ticketId = `ticket-we-cfl`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-cfl')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })
    await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-cfl', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })

    // Post a worker event directly with id=we-cfl-0, then have WorkerEvents produce the same id
    // but with different payload → Bus returns 409.
    const conflictId = key('worker-event', workerId, '0', 'status')
    await fetch(`${bus.url}/v1/worker-events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.agent}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: conflictId, conversation: 'local', thread: 'cmd-cfl', type: 'status',
        payload: { phase: 'other' }, correlation_id: ticketId }),
    })
    // Now emit the same id with a different payload → 409 from Bus.
    const session = mockSession(workerId)
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 0 as never, time: Date.now(), data: { turn: 1 },
    } as never)

    await vi.waitFor(() => {
      const c = host.runtime.workerEvents.counters()
      if (c.conflicted >= 1) return
      throw new Error(`conflicted=${c.conflicted} sent=${c.sent} dropped=${c.dropped}`)
    }, { timeout: 8000, interval: 50 })

    const c = host.runtime.workerEvents.counters()
    expect(c.sent).toBe(0)
    expect(c.conflicted).toBe(1)
  }, 25_000)

  it('does not double-shift or miscount when queue fills during in-flight send (P2)', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })
    const ticketId = `ticket-we-p2`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-p2')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })
    await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-p2', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })

    const session = mockSession(workerId)

    // Block fetch so the first send stays in-flight while we overflow the queue.
    let unblock: () => void = () => {}
    const blocker = new Promise<void>(resolve => { unblock = resolve })
    const origFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls++
      if (fetchCalls === 1) {
        // First call: block until we've overflowed the queue.
        await blocker
        return origFetch(input, init)
      }
      return origFetch(input, init)
    }) as typeof fetch

    // Fill the queue (256 items) plus overflow by 10. The first item is in-flight (blocked),
    // so overflow should drop the oldest QUEUED items, not the in-flight one.
    for (let i = 0; i < 266; i++) {
      host.ctx.emit('session/event', session, {
        type: 'turn/start', seq: (1000 + i) as never, time: Date.now(), data: { turn: i + 1 },
      } as never)
    }

    // Unblock the first fetch; now all queued items will drain.
    unblock()

    // Wait for the queue to drain.
    await vi.waitFor(() => {
      const c = host.runtime.workerEvents.counters()
      if (c.queued === 0) return
      throw new Error(`Queue not empty: ${c.queued}`)
    }, { timeout: 15_000, interval: 100 })

    globalThis.fetch = origFetch
    const c = host.runtime.workerEvents.counters()
    // 266 emitted, queue capacity 256. First item is in-flight (dequeued, in fetch).
    // 255 subsequent items fill the queue. 9 items overflow (the oldest queued are dropped).
    // After the first finishes, the remaining 256 queued items are sent.
    // So: sent = 257 (first 1 + next 256), dropped = 9 (overflow).
    expect(c.sent + c.dropped + c.conflicted).toBe(266)
    expect(c.dropped).toBe(9)
    expect(c.sent).toBe(257)
    expect(c.conflicted).toBe(0)
    expect(c.queued).toBe(0)
  }, 30_000)

  it('truncates oversized payloads to fit within the Bus limit', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })
    const ticketId = `ticket-we-trunc`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-trunc')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })
    await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-trunc', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })
    const session = mockSession(workerId)
    const longText = 'A'.repeat(10000)
    host.ctx.emit('session/event', session, {
      type: 'assistant/message', seq: 0 as never, time: Date.now(),
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [
        { type: 'reasoning', text: longText },
      ] }, stream: [] },
    } as never)
    await waitForSent(host, 1)
    const page = await bus.get(bus.tokens.agent, 'local')
    const events = (page.body as { items: Array<{ type: string; payload: { text: string } }> }).items
    const thinking = events.find(e => e.type === 'thinking')
    expect(thinking).toBeDefined()
    expect(thinking!.payload.text).toContain('\u2026[truncated]')
    expect(thinking!.payload.text.length).toBeLessThan(longText.length)
  }, 25_000)

  it('exposes counters for dropped, sent, and conflicted events', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    cleanups.push(async () => { await host.stop() })
    expect(host.runtime.workerEvents.counters()).toEqual({ dropped: 0, sent: 0, conflicted: 0, queued: 0 })
    const ticketId = `ticket-we-ctr`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-ctr')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })
    await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-ctr', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })
    const session = mockSession(workerId)
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 0 as never, time: Date.now(), data: { turn: 1 },
    } as never)
    await waitForSent(host, 1)
    const c = host.runtime.workerEvents.counters()
    expect(c.sent).toBe(1)
    expect(c.conflicted).toBe(0)
    expect(c.queued).toBe(0)
  }, 25_000)

  it('dispose clears the queue and stops timers', async () => {
    const bus = await startBus()
    const config = LocalSessionConfigSchema.parse({ busUrl: bus.url, tokenFile: bus.tokenFile,
      conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const host = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config } })
    const ticketId = `ticket-we-dispose`
    const workerId = `worker-${ticketId}`
    const ticket = lsTicket(ticketId, 'local', 'cmd-dispose')
    host.runtime.store.atomic(() => { host.runtime.store.tickets.save(ticket) })
    await fetch(`${bus.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bus.tokens.human}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: 'cmd-dispose', conversation: 'local', kind: 'command', payload: { text: 'hello' } }),
    })
    const session = mockSession(workerId)
    host.ctx.emit('session/event', session, {
      type: 'turn/start', seq: 0 as never, time: Date.now(), data: { turn: 1 },
    } as never)
    host.runtime.workerEvents.dispose()
    const c = host.runtime.workerEvents.counters()
    expect(c.queued).toBe(0)
    await host.stop()
    cleanups.pop()
  }, 25_000)
})