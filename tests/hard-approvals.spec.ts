/** Host-enforced approvals: DSH tools/pre-execute ask gate, approval/request answerer, subagents, previews, cancel and the Bus approval queue client. */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { HardApprovals, type ApprovalOutcome, type ApprovalRequestEvent, type HardApprovalBus } from '../src/app/hard-approvals.ts'
import { Approvals, canonicalJsonBytes, derivedApprovalId, type ApprovalCheckResult, type ApprovalRequestResult } from '../src/app/approvals.ts'
import type { Ticket } from '../src/core/index.ts'
import { LocalSessionConfigSchema, localsessionKind, localsessionTrigger, type BusMessage } from '../src/sources/localsession.ts'
import { startRuntime } from './fixtures/host.ts'

// ---------------------------------------------------------------------------
// Helpers: tickets, agents (with real parentSession headers), a fake DSH event/approval seam, and a Bus approval stub.
// ---------------------------------------------------------------------------

const ticket = (id: string, channels: Ticket['channels']): Ticket => ({ id, channels } as unknown as Ticket)
const lsChannel = { source: 'localsession' as const, thread: 'local/root', address: { conversation: 'local', thread: 'root', message_id: 'root' } }
const feishuChannel = { source: 'feishu' as const, thread: 'feishu:oc_team:om_1', address: { chatId: 'oc_team', messageId: 'om_1' } }
/** A fake agent; a subagent carries the same `session.header.parentSession` shape as a real DSH Agent. */
const agent = (id: string, parentSession?: string): Agent => ({ id, ...parentSession !== undefined ? { session: { header: { parentSession } } } : {} } as unknown as Agent)
const signal = (): AbortSignal => new AbortController().signal
type Listener = (req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>

function fakeEvents(options: { service?: unknown; agents?: Map<string, Agent> } = {}) {
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const ctx = {
    on: vi.fn((name: string, listener: (...args: unknown[]) => unknown, onOptions?: { prepend?: boolean }) => {
      const list = listeners.get(name) ?? []
      // Model Cordis: prepend puts the listener before those already registered (e.g. DSH 0.3 web's remote UI answerer).
      if (onOptions?.prepend) list.unshift(listener)
      else list.push(listener)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
        return true
      }
    }),
    get: vi.fn((name: string) => name === 'approval' ? options.service : undefined),
    agents: options.agents ?? new Map<string, Agent>(),
    logger: { info: vi.fn(), warn: vi.fn() },
  }
  const listener = <T>(name: string): T => {
    const found = listeners.get(name)?.[0]
    if (!found) throw new Error(`no ${name} listener`)
    return found as unknown as T
  }
  /** Runs the waterfall listeners in registration order (prepend first), ending with `terminal`; args precede each next. */
  const invoke = async <T>(name: string, args: unknown[], terminal: T): Promise<unknown> => {
    const list = [...listeners.get(name) ?? []]
    const call = (index: number): Promise<unknown> => index >= list.length ? Promise.resolve(terminal)
      : Promise.resolve(list[index]!(...args, () => call(index + 1)))
    return await call(0)
  }
  return { ctx, listeners, listener, invoke }
}
function fakeBus(mode: 'off' | 'ask' = 'ask') {
  let current = mode
  const request = vi.fn(async (_ticket: Ticket, _input: { summary: string; action?: Record<string, unknown>; id?: string }, _signal: AbortSignal): Promise<ApprovalRequestResult> =>
    ({ approval_id: 'ar_fake_approval', status: 'pending', expires_at: '2026-12-20T00:00:00.000Z' }))
  const awaitDecision = vi.fn(async (_ticket: Ticket, _approvalId: string, _signal: AbortSignal): Promise<ApprovalCheckResult> =>
    ({ approval_id: 'ar_fake_approval', status: 'approved', expires_at: '2026-12-20T00:00:00.000Z', decided_by: 'alice' }))
  const cancel = vi.fn(async (_ticket: Ticket, approvalId: string, _reason?: string, _signal?: AbortSignal): Promise<ApprovalCheckResult> =>
    ({ approval_id: approvalId, status: 'cancelled', expires_at: '2026-12-20T00:00:00.000Z', reason: 'cancelled' }))
  const bus = {
    approvalMode: () => current, request, awaitDecision, cancel, setMode: (next: 'off' | 'ask') => { current = next },
  } satisfies HardApprovalBus & { setMode(next: 'off' | 'ask'): void }
  return bus
}
const execOf = (name: string, who: Agent, callId = 'call-1', args: unknown = {}): ToolExecution =>
  ({ name, agent: who, callId, arguments: args, signal: signal() } as unknown as ToolExecution)
const allowNext = async (): Promise<PreToolDecision> => ({ kind: 'allow' })
const unavailableNext = async (): Promise<ApprovalOutcome> => 'unavailable'

// ---------------------------------------------------------------------------
// Unit: registration, gating scope (including subagents), policy application, disposal, previews, outcome mapping.
// ---------------------------------------------------------------------------

describe('HardApprovals gating and lifecycle', () => {
  it('attaches under localgit, asks Worker and subagent tools only, applies ask to live qualifying agents and cleans up', async () => {
    const tickets = new Map<string, Ticket>([['t-ls', ticket('t-ls', [lsChannel])], ['t-fe', ticket('t-fe', [feishuChannel])]])
    const service = { setPolicy: vi.fn(), request: vi.fn(async () => 'unavailable' as const), overrideOf: vi.fn(() => undefined) }
    const worker = agent('worker-t-ls'), sub = agent('sub-1', 'worker-t-ls'), nested = agent('sub-2', 'sub-1')
    const feishuWorker = agent('worker-t-fe'), feishuSub = agent('sub-fe', 'worker-t-fe'), orchestrator = agent('orchestrator-abc')
    const cycleA = agent('cycle-a', 'cycle-b'), cycleB = agent('cycle-b', 'cycle-a'), missingSub = agent('sub-missing', 'worker-missing')
    const agents = new Map<string, Agent>([[worker.id, worker], [sub.id, sub], [nested.id, nested], [feishuWorker.id, feishuWorker],
      [feishuSub.id, feishuSub], [orchestrator.id, orchestrator], [cycleA.id, cycleA], [cycleB.id, cycleB], [missingSub.id, missingSub]])
    const events = fakeEvents({ service, agents })
    const bus = fakeBus('ask')
    const hard = new HardApprovals({ context: events.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: bus, localGit: true })
    expect(hard.enabled()).toBe(true)
    expect(hard.isInstalled()).toBe(false)
    hard.install()
    expect(hard.isInstalled()).toBe(true)
    expect(events.ctx.on.mock.calls.map(([name]) => name)).toEqual(['tools/pre-execute', 'approval/request'])
    // The approval answerer is prepended so it claims this fork's Worker tickets before DSH's remote UI answerer;
    // the pre-execute gate keeps its normal registration order.
    expect(events.ctx.on.mock.calls.find(([name]) => name === 'approval/request')![2]).toEqual({ prepend: true })
    expect(events.ctx.on.mock.calls.find(([name]) => name === 'tools/pre-execute')![2]).toBeUndefined()
    // install() re-applies ask to live qualifying workers and subagents (parentSession chain), never orchestrator/other-source.
    const installedPolicies = service.setPolicy.mock.calls.map(([who, policy]) => [(who as Agent).id, policy])
    expect(installedPolicies).toEqual(expect.arrayContaining([['worker-t-ls', 'ask'], ['sub-1', 'ask'], ['sub-2', 'ask']]))
    expect(installedPolicies).toHaveLength(3)
    service.setPolicy.mockClear()
    const pre = events.listener<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>>('tools/pre-execute')
    // Ordinary tools of the Worker and of its subagents (direct and nested) are asked, naming the tool.
    for (const who of [worker, sub, nested]) {
      const asked = await pre(execOf('bash', who), allowNext)
      expect(asked).toMatchObject({ kind: 'ask', reason: expect.stringContaining('bash'), displayReason: { en: expect.stringContaining('bash'), zh: expect.stringContaining('bash') } })
    }
    // Fork tools (including cooperative approval tools) are never asked.
    for (const name of ['orchestrator_report', 'orchestrator_read', 'orchestrator_request_approval', 'orchestrator_check_approval', 'orchestrator_trigger_handback']) {
      for (const who of [worker, sub]) {
        const next = vi.fn(allowNext)
        expect(await pre(execOf(name, who), next)).toEqual({ kind: 'allow' })
        expect(next).toHaveBeenCalledTimes(1)
      }
    }
    // Orchestrator, non-localsession ticket workers and their subagents, unknown workers, missing parents and cycles delegate.
    for (const who of [orchestrator, feishuWorker, feishuSub, missingSub, cycleA, agent('worker-unknown'), agent('sub-unknown')]) {
      const next = vi.fn(allowNext)
      expect(await pre(execOf('bash', who), next)).toEqual({ kind: 'allow' })
      expect(next).toHaveBeenCalledTimes(1)
    }
    // pre-execute ensures the DSH policy is ask for the qualifying agent (including a subagent) before DSH resolves its ask.
    service.setPolicy.mockClear()
    await pre(execOf('bash', sub), allowNext)
    await pre(execOf('bash', nested), allowNext)
    expect(service.setPolicy.mock.calls.map(([who, policy]) => [(who as Agent).id, policy])).toEqual([['sub-1', 'ask'], ['sub-2', 'ask']])
    // applyPolicy targets only qualifying Worker/subagent agents; refresh applies to newly live subagents.
    service.setPolicy.mockClear()
    hard.applyPolicy(worker); hard.applyPolicy(sub); hard.applyPolicy(orchestrator); hard.applyPolicy(feishuWorker); hard.applyPolicy(feishuSub)
    expect(service.setPolicy.mock.calls.map(([who]) => (who as Agent).id)).toEqual(['worker-t-ls', 'sub-1'])
    service.setPolicy.mockClear()
    const lateSub = agent('sub-late', 'sub-1'); agents.set(lateSub.id, lateSub)
    hard.refresh()
    expect(service.setPolicy.mock.calls.map(([who]) => (who as Agent).id)).toEqual(expect.arrayContaining(['worker-t-ls', 'sub-1', 'sub-2', 'sub-late']))
    // A missing DSH approval service is tolerated: policy is not set and no error is thrown.
    const noService = fakeEvents({ agents: new Map([[worker.id, worker]]) })
    const withoutService = new HardApprovals({ context: noService.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: bus, localGit: true })
    withoutService.install()
    expect(() => withoutService.applyPolicy(worker)).not.toThrow()
    // Disposal removes both listeners; a later applyPolicy does nothing.
    service.setPolicy.mockClear()
    hard.dispose()
    expect(hard.isInstalled()).toBe(false)
    expect(events.ctx.on.mock.calls).toHaveLength(2)
    expect([...events.listeners.values()].every(list => list.length === 0)).toBe(true)
    hard.applyPolicy(worker)
    expect(service.setPolicy).not.toHaveBeenCalled()
  })

  it('claims qualifying Worker approval requests before an already-registered remote UI answerer, delegating foreign requests back to it', async () => {
    const tickets = new Map<string, Ticket>([['t-ls', ticket('t-ls', [lsChannel])], ['t-fe', ticket('t-fe', [feishuChannel])]])
    const worker = agent('worker-t-ls'), feishuWorker = agent('worker-t-fe')
    const service = { setPolicy: vi.fn(), request: vi.fn(), overrideOf: vi.fn() }
    const events = fakeEvents({ service, agents: new Map([[worker.id, worker], [feishuWorker.id, feishuWorker]]) })
    // A remote UI answerer registered before this plugin installs, like DSH 0.3 web: if it ran first it would claim (and
    // possibly hang) every approval request, so our answerer must be prepended ahead of it.
    const remote = vi.fn(async (_req: ApprovalRequestEvent, _next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> => 'unavailable')
    events.ctx.on('approval/request', remote as unknown as (...args: unknown[]) => unknown)
    const bus = fakeBus('ask')
    const hard = new HardApprovals({ context: events.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: bus, localGit: true })
    hard.install()
    service.setPolicy.mockClear()
    const request: ApprovalRequestEvent = { agent: worker, toolName: 'bash', callId: 'call-order', reason: 'run in order', signal: signal() }
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar_fake_approval', status: 'approved', expires_at: 'x' })
    // Waterfall order: our prepended answerer runs first, creates the Bus approval and returns allowed-once; remote is not called.
    expect(await events.invoke('approval/request', [request], 'unavailable')).toBe('allowed-once')
    expect(remote).not.toHaveBeenCalled()
    expect(bus.request).toHaveBeenCalledTimes(1)
    expect((bus.request.mock.calls[0]![1] as { id?: string }).id).toMatch(/^hr_/)
    // A foreign request (Feishu ticket Worker) delegates to next(), reaches the earlier remote answerer and never touches the Bus.
    bus.request.mockClear()
    remote.mockResolvedValueOnce('rejected')
    expect(await events.invoke('approval/request', [{ ...request, agent: feishuWorker }], 'unavailable')).toBe('rejected')
    expect(remote).toHaveBeenCalledTimes(1)
    expect(bus.request).not.toHaveBeenCalled()
    // Orchestrator/main-Session requests also fall through to the earlier answerer, ending at the terminal fallback if it declines.
    remote.mockResolvedValueOnce('unavailable')
    expect(await events.invoke('approval/request', [{ ...request, agent: agent('orchestrator-abc') }], 'unavailable')).toBe('unavailable')
    expect(remote).toHaveBeenCalledTimes(2)
    expect(bus.request).not.toHaveBeenCalled()
    hard.dispose()
  })

  it('passes through with zero policy/network side effects when approvalMode is off, and attaches no listener outside localgit', async () => {
    const tickets = new Map<string, Ticket>([['t-ls', ticket('t-ls', [lsChannel])]])
    const worker = agent('worker-t-ls')
    // Non-localgit: not even listeners are attached.
    const nonLocal = fakeEvents({ service: { setPolicy: vi.fn(), request: vi.fn(), overrideOf: vi.fn() } })
    const github = new HardApprovals({ context: nonLocal.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: fakeBus('ask'), localGit: false })
    github.install()
    expect(github.enabled()).toBe(false)
    expect(github.isInstalled()).toBe(false)
    expect(nonLocal.ctx.on).not.toHaveBeenCalled()
    // localgit + approvalMode off: listeners are attached from startup (so a later enable works), but gate is pure pass-through.
    const service = { setPolicy: vi.fn(), request: vi.fn(), overrideOf: vi.fn() }
    const events = fakeEvents({ service })
    const bus = fakeBus('off')
    const hard = new HardApprovals({ context: events.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: bus, localGit: true })
    expect(hard.enabled()).toBe(false)
    hard.install()
    expect(hard.isInstalled()).toBe(true)
    expect(events.ctx.on.mock.calls.map(([name]) => name)).toEqual(['tools/pre-execute', 'approval/request'])
    const pre = events.listener<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>>('tools/pre-execute')
    const answer = events.listener<Listener>('approval/request')
    expect(await pre(execOf('bash', worker), allowNext)).toEqual({ kind: 'allow' })
    const next = vi.fn(unavailableNext)
    expect(await answer({ agent: worker, toolName: 'bash', callId: 'c', reason: 'r', signal: signal() }, next)).toBe('unavailable')
    expect(next).toHaveBeenCalledTimes(1)
    hard.applyPolicy(worker)
    hard.refresh()
    expect(service.setPolicy).not.toHaveBeenCalled()
    expect(bus.request).not.toHaveBeenCalled()
    expect(events.ctx.logger.info).not.toHaveBeenCalled()
    hard.dispose()
  })

  it('maps decisions, treats every request as fresh, cancels on abort/error and delegates foreign or disabled requests', async () => {
    const tickets = new Map<string, Ticket>([['t-ls', ticket('t-ls', [lsChannel])], ['t-fe', ticket('t-fe', [feishuChannel])]])
    const service = { setPolicy: vi.fn(), request: vi.fn(), overrideOf: vi.fn() }
    const worker = agent('worker-t-ls')
    const events = fakeEvents({ service, agents: new Map([[worker.id, worker]]) })
    const bus = fakeBus('ask')
    const hard = new HardApprovals({ context: events.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: bus, localGit: true })
    hard.install()
    service.setPolicy.mockClear()
    const answer = events.listener<Listener>('approval/request')
    const request = (overrides: Partial<ApprovalRequestEvent> = {}): ApprovalRequestEvent =>
      ({ agent: worker, toolName: 'bash', callId: 'call-1', reason: 'run tests', signal: signal(), ...overrides })
    // Every request gets a fresh hr_ id; the summary/action carry tool, call id and reason (no preview without pre-execute).
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar_fake_approval', status: 'approved', expires_at: 'x', decided_by: 'alice' })
    expect(await answer(request(), unavailableNext)).toBe('allowed-once')
    const firstInput = bus.request.mock.calls.at(-1)![1] as { id?: string; summary: string; action?: Record<string, unknown> }
    expect(firstInput.id).toMatch(/^hr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(firstInput).toMatchObject({ summary: 'Worker tool approval: bash — run tests',
      action: { tool: 'bash', call_id: 'call-1', reason: 'run tests', arguments_preview: null } })
    expect(bus.request.mock.calls.at(-1)![0]).toBe(tickets.get('t-ls'))
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar_fake_approval', status: 'approved', expires_at: 'x' })
    await answer(request(), unavailableNext)
    expect((bus.request.mock.calls.at(-1)![1] as { id?: string }).id).not.toBe(firstInput.id)
    // Logging: only tool name, approval id, outcome; never tokens/reasons.
    const logged = events.ctx.logger.info.mock.calls.flat().join(' ')
    expect(logged).toContain('bash'); expect(logged).toContain('ar_fake_approval'); expect(logged).toContain('allowed-once')
    expect(logged).not.toContain('run tests')
    // rejected -> rejected; expired and cancelled both map to cancelled.
    for (const [status, outcome] of [['rejected', 'rejected'], ['expired', 'cancelled'], ['cancelled', 'cancelled']] as const) {
      bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar_fake_approval', status, expires_at: 'x' })
      expect(await answer(request(), unavailableNext)).toBe(outcome)
    }
    // A request result that is already terminal is mapped without polling again.
    bus.awaitDecision.mockClear()
    bus.request.mockResolvedValueOnce({ approval_id: 'ar_terminal', status: 'approved', expires_at: 'x', decided_by: 'alice' })
    expect(await answer(request(), unavailableNext)).toBe('allowed-once')
    expect(bus.awaitDecision).not.toHaveBeenCalled()
    // A pre-aborted request is cancelled immediately with no Bus call.
    bus.request.mockClear(); bus.cancel.mockClear()
    const aborted = new AbortController(); aborted.abort()
    expect(await answer(request({ signal: aborted.signal }), unavailableNext)).toBe('cancelled')
    expect(bus.request).not.toHaveBeenCalled()
    // An abort during the wait resolves cancelled promptly, cancels the pending Bus approval best-effort and aborts the wait signal.
    bus.request.mockClear(); bus.cancel.mockClear()
    let observed: AbortSignal | undefined
    bus.request.mockResolvedValueOnce({ approval_id: 'ar_wait', status: 'pending', expires_at: 'x' })
    bus.awaitDecision.mockImplementationOnce((_ticket: Ticket, _id: string, waitSignal: AbortSignal): Promise<ApprovalCheckResult> => new Promise<ApprovalCheckResult>((_resolve, reject) => {
      observed = waitSignal
      waitSignal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    const controller = new AbortController()
    const waiting = answer(request({ callId: 'call-wait', signal: controller.signal }), unavailableNext)
    await vi.waitFor(() => expect(observed).toBeDefined())
    controller.abort()
    expect(await waiting).toBe('cancelled')
    expect(observed!.aborted).toBe(true)
    expect(bus.cancel).toHaveBeenCalledWith(tickets.get('t-ls'), 'ar_wait', expect.any(String), expect.any(AbortSignal))
    // Bus creation failure fails closed as unavailable; because the candidate id was chosen before the POST, the catch
    // best-effort cancels that candidate id (swallowing any 404/409/network error from cancel). A read failure after a
    // returned approval also cancels that approval best-effort.
    bus.cancel.mockClear()
    bus.request.mockRejectedValueOnce(new Error('Local Session Bus approval request failed: network error'))
    expect(await answer(request({ callId: 'call-fail' }), unavailableNext)).toBe('unavailable')
    expect(bus.cancel).toHaveBeenCalledWith(tickets.get('t-ls'), expect.stringMatching(/^hr_[0-9a-f-]{36}$/), expect.any(String), expect.any(AbortSignal))
    expect((bus.request.mock.calls.at(-1)![1] as { id?: string }).id).toBe(bus.cancel.mock.calls.at(-1)![1])
    bus.request.mockResolvedValueOnce({ approval_id: 'ar_read_fail', status: 'pending', expires_at: 'x' })
    bus.awaitDecision.mockRejectedValueOnce(new Error('Local Session Bus approval check failed with HTTP 500'))
    expect(await answer(request({ callId: 'call-read-fail' }), unavailableNext)).toBe('unavailable')
    expect(bus.cancel).toHaveBeenCalledWith(tickets.get('t-ls'), 'ar_read_fail', expect.any(String), expect.any(AbortSignal))
    // Foreign requests delegate to next() without touching the Bus.
    bus.request.mockClear()
    for (const foreign of [agent('orchestrator-abc'), agent('worker-t-fe'), agent('sub-foreign', 'worker-t-fe'), agent('subagent-1')]) {
      const next = vi.fn(unavailableNext)
      expect(await answer(request({ agent: foreign }), next)).toBe('unavailable')
      expect(next).toHaveBeenCalledTimes(1)
    }
    expect(bus.request).not.toHaveBeenCalled()
    // Turning the mode off while listeners are installed makes both gates delegate.
    bus.setMode('off')
    const next = vi.fn(unavailableNext)
    expect(await answer(request({ callId: 'call-off' }), next)).toBe('unavailable')
    expect(next).toHaveBeenCalledTimes(1)
    expect(bus.request).not.toHaveBeenCalled()
    const pre = events.listener<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>>('tools/pre-execute')
    expect(await pre(execOf('bash', worker), allowNext)).toEqual({ kind: 'allow' })
    hard.dispose()
  })

  it('fails closed during the shutdown window: qualifying Worker calls are cancelled, never passed to next()', async () => {
    const tickets = new Map<string, Ticket>([['t-ls', ticket('t-ls', [lsChannel])], ['t-fe', ticket('t-fe', [feishuChannel])]])
    const lifetime = new AbortController()
    const service = { setPolicy: vi.fn(), request: vi.fn(), overrideOf: vi.fn() }
    const events = fakeEvents({ service })
    const bus = fakeBus('ask')
    const hard = new HardApprovals({ context: events.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: bus, localGit: true, lifetime: lifetime.signal })
    hard.install()
    service.setPolicy.mockClear()
    const pre = events.listener<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>>('tools/pre-execute')
    const answer = events.listener<Listener>('approval/request')
    const worker = agent('worker-t-ls')
    expect(await pre(execOf('bash', worker), allowNext)).toMatchObject({ kind: 'ask' })
    // Runtime lifetime aborts (stop begins) before dispose removes the listeners: a qualifying Worker tool is cancelled.
    lifetime.abort()
    const next = vi.fn(allowNext)
    expect(await pre(execOf('bash', worker), next)).toEqual({ kind: 'cancel' })
    expect(next).not.toHaveBeenCalled()
    // Orchestrator tools, foreign tickets and non-qualifying agents still delegate.
    for (const [name, who] of [['orchestrator_report', worker], ['bash', agent('orchestrator-abc')], ['bash', agent('worker-t-fe')]] as const) {
      expect(await pre(execOf(name, who), allowNext)).toEqual({ kind: 'allow' })
    }
    // New approval requests for a qualifying Worker are cancelled (not delegated) and create no Bus approval.
    bus.request.mockClear()
    expect(await answer({ agent: worker, toolName: 'bash', callId: 'call-x', signal: signal() }, unavailableNext)).toBe('cancelled')
    expect(bus.request).not.toHaveBeenCalled()
    hard.dispose()
  })

  it('carries bounded, redacted tool-argument previews into the summary/action and consumes them once', async () => {
    const tickets = new Map<string, Ticket>([['t-ls', ticket('t-ls', [lsChannel])]])
    const worker = agent('worker-t-ls')
    const service = { setPolicy: vi.fn(), request: vi.fn(), overrideOf: vi.fn() }
    const events = fakeEvents({ service, agents: new Map([[worker.id, worker]]) })
    const bus = fakeBus('ask')
    const hard = new HardApprovals({ context: events.ctx as unknown as Context,
      store: { settings: () => ({}), tickets: { get: (id: string) => tickets.get(id) } } as never, approvals: bus, localGit: true })
    hard.install()
    const pre = events.listener<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>>('tools/pre-execute')
    const answer = events.listener<Listener>('approval/request')
    const ask = (callId: string, args: unknown, toolName = 'bash') => pre(execOf(toolName, worker, callId, args), allowNext)
    const reply = (callId: string, reason = 'run it') => answer({ agent: worker, toolName: 'bash', callId, reason, signal: signal() }, unavailableNext)
    const lastInput = () => bus.request.mock.calls.at(-1)![1] as { id?: string; summary: string; action?: Record<string, unknown> }
    const approve = () => bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar', status: 'approved', expires_at: 'x' })
    // A normal argument object is previewed; secrets are redacted in the preview and absent from summary/action.
    await ask('call-preview', { command: 'echo hello world', token: 'supersecret-token', note: 'Bearer abcdefghijklmnop', path: '/tmp/x' })
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar', status: 'approved', expires_at: 'x' })
    expect(await reply('call-preview')).toBe('allowed-once')
    const shown = lastInput()
    expect(shown.id).toMatch(/^hr_/)
    expect(shown.summary).toContain('Worker tool approval: bash')
    expect(shown.summary).toContain('echo hello world')
    expect(shown.summary).not.toContain('supersecret-token')
    expect(shown.summary).not.toContain('Bearer abcdef')
    expect(shown.action).toMatchObject({ tool: 'bash', call_id: 'call-preview', reason: 'run it' })
    const preview = shown.action!.arguments_preview as string
    expect(preview).toContain('"command":"echo hello world"')
    expect(preview).toContain('[redacted]')
    expect(preview).not.toContain('supersecret-token')
    expect(preview).not.toContain('Bearer abcdef')
    expect(preview.length).toBeLessThanOrEqual(1500)
    expect(canonicalJsonBytes(shown.action)).toBeLessThanOrEqual(8192)
    // The preview is consumed: a second approval request for the same call id without a new pre-execute has no preview.
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar', status: 'approved', expires_at: 'x' })
    await reply('call-preview')
    expect(lastInput().action?.arguments_preview).toBeNull()
    // Huge arguments are clipped with a visible truncation marker in the preview and summary; action stays within the Bus limit.
    await ask('call-long', { command: 'x'.repeat(5000), items: Array.from({ length: 40 }, (_, index) => `item-${index}`) })
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar', status: 'approved', expires_at: 'x' })
    await reply('call-long')
    const long = lastInput()
    const longPreview = long.action!.arguments_preview as string
    expect(longPreview.length).toBeLessThanOrEqual(1500)
    expect(longPreview).toContain('…[truncated]')
    expect(long.summary.length).toBeLessThanOrEqual(1000)
    expect(long.summary).toContain('…[truncated]')
    expect(canonicalJsonBytes(long.action)).toBeLessThanOrEqual(8192)
    // No arguments (empty object) -> no preview; the summary falls back to the reason and action.arguments_preview is null.
    await ask('call-empty', {})
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar', status: 'approved', expires_at: 'x' })
    await reply('call-empty', 'empty args')
    const empty = lastInput()
    expect(empty.summary).toBe('Worker tool approval: bash — empty args')
    expect(empty.action?.arguments_preview).toBeNull()
    // A non-empty non-object argument is still previewed as bounded text.
    await ask('call-text', 'just-a-string')
    bus.awaitDecision.mockResolvedValueOnce({ approval_id: 'ar', status: 'approved', expires_at: 'x' })
    await reply('call-text')
    expect(lastInput().action?.arguments_preview).toBe('"just-a-string"')
    // Two different tools may reuse the same call id concurrently: previews are keyed by tool name and never cross.
    await ask('shared-call', { command: 'echo from bash' }, 'bash')
    await ask('shared-call', { path: '/tmp/from-write', content: 'payload' }, 'write')
    approve()
    expect(await answer({ agent: worker, toolName: 'write', callId: 'shared-call', reason: 'write it', signal: signal() }, unavailableNext)).toBe('allowed-once')
    const writeShown = lastInput()
    expect(writeShown.summary).toContain('/tmp/from-write')
    expect(writeShown.summary).not.toContain('echo from bash')
    expect(writeShown.action?.arguments_preview).toContain('/tmp/from-write')
    approve()
    expect(await answer({ agent: worker, toolName: 'bash', callId: 'shared-call', reason: 'run bash', signal: signal() }, unavailableNext)).toBe('allowed-once')
    const bashShown = lastInput()
    expect(bashShown.summary).toContain('echo from bash')
    expect(bashShown.summary).not.toContain('/tmp/from-write')
    expect(bashShown.action?.arguments_preview).toContain('echo from bash')
    // A request for a tool that did not store the preview gets null and leaves the real tool's preview entry untouched.
    await ask('mismatch-call', { command: 'echo true owner' }, 'bash')
    approve()
    expect(await answer({ agent: worker, toolName: 'read', callId: 'mismatch-call', reason: 'wrong tool', signal: signal() }, unavailableNext)).toBe('allowed-once')
    expect(lastInput().action?.arguments_preview).toBeNull()
    approve()
    expect(await answer({ agent: worker, toolName: 'bash', callId: 'mismatch-call', reason: 'right tool', signal: signal() }, unavailableNext)).toBe('allowed-once')
    expect(lastInput().action?.arguments_preview).toContain('echo true owner')
    // Repeated pre-execute for the same agent/tool/call id overwrites with the latest preview (accepted: the latest call wins).
    await ask('overwrite-call', { command: 'echo first' }, 'bash')
    await ask('overwrite-call', { command: 'echo second' }, 'bash')
    approve()
    await reply('overwrite-call', 'latest preview')
    expect(lastInput().action?.arguments_preview).toContain('echo second')
    expect(lastInput().action?.arguments_preview).not.toContain('echo first')
    hard.dispose()
  })
})

// ---------------------------------------------------------------------------
// Real Approvals client against an in-process Bus approval-queue stub.
// ---------------------------------------------------------------------------

interface StubApproval {
  id: string; approval_no: number; conversation: string; thread: string; status: string; summary: string; action: unknown
  correlation_id: string | null; requester: { type: 'agent'; id: string }; expires_at: string; created_at: string; updated_at: string
  decided_at: string | null; decided_by: string | null; decision_note: string | null
  cancelled_at: string | null; cancelled_by: string | null; cancel_reason: string | null; version: number
}
async function startApprovalStub() {
  const approvals = new Map<string, StubApproval>()
  const requests: { method: string; url: string; body?: Record<string, unknown> }[] = []
  const agentToken = 'hard-agent-token', humanToken = 'hard-human-token'
  /** Test controls: fail the next create with a status, or commit it and then destroy the connection (lost response). */
  const control: { failNextCreateStatus: number | null; dropNextCreateResponse: boolean } = { failNextCreateStatus: null, dropNextCreateResponse: false }
  let next = 0
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, sorted((value as Record<string, unknown>)[key])]))
      : value
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> | undefined
      try { body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined } catch { body = undefined }
      const url = req.url ?? '/', method = req.method ?? 'GET', auth = req.headers.authorization
      requests.push({ method, url, ...body ? { body } : {} })
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      const now = new Date().toISOString()
      if (method === 'POST' && url === '/v1/approvals') {
        if (auth !== `Bearer ${agentToken}`) return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        if (control.failNextCreateStatus !== null) { const status = control.failNextCreateStatus; control.failNextCreateStatus = null; return send(status, { error: { code: 'bus_error', message: 'Unavailable' } }) }
        if (typeof body?.conversation !== 'string' || typeof body?.thread !== 'string' || typeof body?.correlation_id !== 'string' || typeof body?.summary !== 'string')
          return send(400, { error: { code: 'invalid_request', message: 'Bad request' } })
        if (typeof body.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(body.id)) return send(400, { error: { code: 'invalid_approval_id', message: 'Bad id' } })
        const existing = approvals.get(body.id)
        if (existing) {
          const same = existing.conversation === body.conversation && existing.thread === body.thread && existing.summary === body.summary
            && existing.correlation_id === body.correlation_id && JSON.stringify(sorted(existing.action)) === JSON.stringify(sorted(body.action ?? null))
          return same ? send(200, existing) : send(409, { error: { code: 'approval_id_conflict', message: 'Conflict' } })
        }
        next++
        const approval: StubApproval = { id: body.id, approval_no: next, conversation: body.conversation, thread: body.thread,
          status: 'pending', summary: body.summary, action: body.action ?? null, correlation_id: body.correlation_id,
          requester: { type: 'agent', id: 'orchestrator' }, expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          created_at: now, updated_at: now, decided_at: null, decided_by: null, decision_note: null, cancelled_at: null, cancelled_by: null, cancel_reason: null, version: 0 }
        approvals.set(approval.id, approval)
        if (control.dropNextCreateResponse) {
          // Committed above, but the client never receives the response: the handler still holds only its candidate id.
          control.dropNextCreateResponse = false
          req.socket.destroy()
          return
        }
        return send(200, approval)
      }
      const decide = /^\/v1\/approvals\/([^/]+)\/decide$/.exec(url)
      if (method === 'POST' && decide) {
        if (auth !== `Bearer ${humanToken}`) return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        const approval = approvals.get(decodeURIComponent(decide[1]!))
        if (!approval) return send(404, { error: { code: 'approval_not_found', message: 'Not found' } })
        if (approval.status !== 'pending') return send(409, { error: { code: 'approval_not_pending', message: 'Not pending' } })
        if (body?.decision !== 'approved' && body?.decision !== 'rejected') return send(400, { error: { code: 'invalid_decision', message: 'Bad decision' } })
        approval.status = body.decision; approval.decided_by = 'alice'; approval.decision_note = typeof body.note === 'string' ? body.note : null
        approval.decided_at = now; approval.updated_at = now; approval.version++
        return send(200, approval)
      }
      const cancel = /^\/v1\/approvals\/([^/]+)\/cancel$/.exec(url)
      if (method === 'POST' && cancel) {
        if (auth !== `Bearer ${agentToken}` && auth !== `Bearer ${humanToken}`) return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        const approval = approvals.get(decodeURIComponent(cancel[1]!))
        if (!approval) return send(404, { error: { code: 'approval_not_found', message: 'Not found' } })
        if (approval.status === 'cancelled') return send(200, approval)
        if (approval.status !== 'pending') return send(409, { error: { code: 'approval_not_pending', message: 'Not pending' } })
        approval.status = 'cancelled'; approval.cancelled_at = now; approval.cancelled_by = 'orchestrator'
        approval.cancel_reason = typeof body?.reason === 'string' ? body.reason : null; approval.updated_at = now; approval.version++
        return send(200, approval)
      }
      const get = /^\/v1\/approvals\/([^/]+)$/.exec(url)
      if (method === 'GET' && get) {
        if (auth !== `Bearer ${agentToken}` && auth !== `Bearer ${humanToken}`) return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        const approval = approvals.get(decodeURIComponent(get[1]!))
        if (!approval) return send(404, { error: { code: 'approval_not_found', message: 'Not found' } })
        if (approval.status === 'pending' && Date.parse(approval.expires_at) <= Date.now()) { approval.status = 'expired'; approval.version++; approval.updated_at = now }
        return send(200, approval)
      }
      return send(404, { error: { code: 'not_found', message: 'Not found' } })
    })()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  let closed = false
  const close = async () => { if (closed) return; closed = true; await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  const human = async (path: string, body: unknown) => {
    const response = await fetch(`${origin}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return response.status
  }
  return { origin, approvals, requests, agentToken, humanToken, control, close,
    decide: (id: string, decision: 'approved' | 'rejected', note?: string) => human(`/v1/approvals/${encodeURIComponent(id)}/decide`, { decision, ...note !== undefined ? { note } : {} }),
    expire: (id: string) => { approvals.get(id)!.expires_at = new Date(Date.now() - 1000).toISOString() } }
}

describe('HardApprovals against the Bus approval queue', () => {
  it('uses a fresh Bus approval id per request, maps decisions, polls, cancels on abort/dispose and fails closed', async () => {
    const stub = await startApprovalStub()
    const dir = mkdtempSync(join(tmpdir(), 'hard-approval-token-'))
    const tokenFile = join(dir, 'agent.token')
    writeFileSync(tokenFile, `${stub.agentToken}\n`, { mode: 0o600 })
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], approvalMode: 'ask' })
    const tickets = new Map<string, Ticket>([['t-ls', ticket('t-ls', [lsChannel])]])
    const settings = { sources: { localsession: { enabled: true, config } } }
    const approvals = new Approvals({ store: { settings: () => settings } as never, localGit: true })
    expect(approvals.approvalMode()).toBe('ask')
    const service = { setPolicy: vi.fn(), request: vi.fn(), overrideOf: vi.fn() }
    const events = fakeEvents({ service })
    const hard = new HardApprovals({ context: events.ctx as unknown as Context,
      store: { settings: () => settings, tickets: { get: (id: string) => tickets.get(id) } } as never, approvals, localGit: true })
    hard.install()
    const answer = events.listener<Listener>('approval/request')
    const worker = agent('worker-t-ls')
    let callNumber = 0
    const request = (overrides: Partial<ApprovalRequestEvent> = {}): ApprovalRequestEvent =>
      ({ agent: worker, toolName: 'bash', callId: `call-${++callNumber}`, reason: 'run the tests', signal: signal(), ...overrides })
    let firstId = ''
    try {
      // 1. A request creates a new hr_ Bus approval with the exact fields; human approval resolves allowed-once.
      const first = request({ callId: 'call-approve', reason: 'run the tests' })
      const firstResult = answer(first, unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(1))
      const created = [...stub.approvals.values()][0]!
      firstId = created.id
      expect(created.id).toMatch(/^hr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(created.id).not.toBe(derivedApprovalId('t-ls', created.summary, created.action as Record<string, unknown>))
      expect(created).toMatchObject({ conversation: 'local', thread: 'root', summary: 'Worker tool approval: bash — run the tests',
        action: { tool: 'bash', call_id: 'call-approve', reason: 'run the tests', arguments_preview: null }, correlation_id: 't-ls', status: 'pending' })
      expect(stub.requests.find(item => item.method === 'POST' && item.url === '/v1/approvals')!.body)
        .toMatchObject({ id: created.id, conversation: 'local', thread: 'root', correlation_id: 't-ls' })
      expect(await stub.decide(created.id, 'approved', 'approved for tests')).toBe(200)
      expect(await firstResult).toBe('allowed-once')
      // 2. One-time grant: the same (tool, callId, reason) in a new approval/request creates a SECOND approval that is still
      // pending and needs its own human decision; the old approved approval is never reused.
      const secondPromise = answer(request({ callId: 'call-approve', reason: 'run the tests' }), unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(2))
      const secondApproval = [...stub.approvals.values()][1]!
      expect(secondApproval.id).not.toBe(firstId)
      expect(secondApproval.correlation_id).toBe('t-ls')
      let secondSettled = false
      void secondPromise.then(() => { secondSettled = true })
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(secondSettled).toBe(false)
      expect(secondApproval.status).toBe('pending')
      expect(await stub.decide(secondApproval.id, 'approved', 'second approval')).toBe(200)
      expect(await secondPromise).toBe('allowed-once')
      // 3. Rejected maps to rejected.
      const thirdPromise = answer(request({ callId: 'call-reject', toolName: 'write', reason: 'edit a file' }), unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(3))
      const thirdApproval = [...stub.approvals.values()][2]!
      expect(await stub.decide(thirdApproval.id, 'rejected', 'not now')).toBe(200)
      expect(await thirdPromise).toBe('rejected')
      // 4. Expired maps to cancelled through the lazy-expired GET poll.
      const fourthPromise = answer(request({ callId: 'call-expire', toolName: 'bash', reason: 'expire me' }), unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(4))
      const fourthApproval = [...stub.approvals.values()][3]!
      stub.expire(fourthApproval.id)
      expect(await fourthPromise).toBe('cancelled')
      // 5. Concurrent different calls create two different approvals; one approved, one rejected.
      const fifthPromise = answer(request({ callId: 'call-concurrent-a', reason: 'first concurrent' }), unavailableNext)
      const sixthPromise = answer(request({ callId: 'call-concurrent-b', reason: 'second concurrent' }), unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(6))
      const concurrent = [...stub.approvals.values()].slice(-2)
      expect(concurrent[0]!.id).not.toBe(concurrent[1]!.id)
      const firstConcurrent = concurrent.find(item => (item.action as { reason?: string }).reason === 'first concurrent')!
      const secondConcurrent = concurrent.find(item => (item.action as { reason?: string }).reason === 'second concurrent')!
      expect(await stub.decide(firstConcurrent.id, 'approved')).toBe(200)
      expect(await stub.decide(secondConcurrent.id, 'rejected')).toBe(200)
      expect(await fifthPromise).toBe('allowed-once')
      expect(await sixthPromise).toBe('rejected')
      // 6. Calls without callId are NOT shared either: two fresh approvals, each needing its own decision.
      const noCallA = answer(request({ callId: undefined, toolName: 'web_search', reason: 'look something up' }), unavailableNext)
      const noCallB = answer(request({ callId: undefined, toolName: 'web_search', reason: 'look something up' }), unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(8))
      const noCallApprovals = [...stub.approvals.values()].slice(-2)
      expect(noCallApprovals[0]!.id).not.toBe(noCallApprovals[1]!.id)
      expect(await stub.decide(noCallApprovals[0]!.id, 'approved')).toBe(200)
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(noCallApprovals[1]!.status).toBe('pending')
      expect(await stub.decide(noCallApprovals[1]!.id, 'approved')).toBe(200)
      expect(await noCallA).toBe('allowed-once')
      expect(await noCallB).toBe('allowed-once')
      // 7. Aborting req.signal cancels promptly, stops polling and best-effort cancels the pending Bus approval.
      const controller = new AbortController()
      const abortPromise = answer(request({ callId: 'call-abort', signal: controller.signal }), unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(9))
      const abortApproval = [...stub.approvals.values()][8]!
      controller.abort()
      expect(await abortPromise).toBe('cancelled')
      await vi.waitFor(() => expect(stub.approvals.get(abortApproval.id)!.status).toBe('cancelled'))
      expect(stub.approvals.get(abortApproval.id)!.cancel_reason).toContain('hard approval cancelled')
      expect(stub.requests.some(item => item.method === 'POST' && item.url === `/v1/approvals/${abortApproval.id}/cancel`)).toBe(true)
      const getsAfterAbort = stub.requests.filter(item => item.method === 'GET' && item.url === `/v1/approvals/${abortApproval.id}`).length
      await new Promise(resolve => setTimeout(resolve, 650))
      expect(stub.requests.filter(item => item.method === 'GET' && item.url === `/v1/approvals/${abortApproval.id}`).length).toBe(getsAfterAbort)
      // 8. Bus creation failure fails closed as unavailable and creates nothing.
      const beforeFailure = stub.approvals.size
      stub.control.failNextCreateStatus = 503
      expect(await answer(request({ callId: 'call-bus-error', toolName: 'bash', reason: 'offline secret reason' }), unavailableNext)).toBe('unavailable')
      expect(stub.approvals.size).toBe(beforeFailure)
      // 8b. Lost response after the Bus committed: the handler only has its candidate id and best-effort cancels that
      // orphaned pending approval, so a human is not left with an approval whose tool call already failed closed.
      const beforeOrphan = stub.approvals.size
      stub.control.dropNextCreateResponse = true
      expect(await answer(request({ callId: 'call-orphan', toolName: 'bash', reason: 'lost response after commit' }), unavailableNext)).toBe('unavailable')
      expect(stub.approvals.size).toBe(beforeOrphan + 1)
      const orphan = [...stub.approvals.values()].at(-1)!
      expect(orphan.action).toMatchObject({ reason: 'lost response after commit' })
      expect(orphan.id).toMatch(/^hr_/)
      await vi.waitFor(() => expect(stub.approvals.get(orphan.id)!.status).toBe('cancelled'))
      expect(stub.requests.some(item => item.method === 'POST' && item.url === `/v1/approvals/${orphan.id}/cancel`)).toBe(true)
      // 9. Runtime dispose while a request is pending: handler settles cancelled and the Bus approval is cancelled best-effort.
      const beforeDispose = stub.approvals.size
      const disposePromise = answer(request({ callId: 'call-dispose', toolName: 'bash', reason: 'dispose while pending' }), unavailableNext)
      await vi.waitFor(() => expect(stub.approvals.size).toBe(beforeDispose + 1))
      const disposeApproval = [...stub.approvals.values()].at(-1)!
      expect(disposeApproval.status).toBe('pending')
      hard.dispose()
      expect(await disposePromise).toBe('cancelled')
      await vi.waitFor(() => expect(stub.approvals.get(disposeApproval.id)!.status).toBe('cancelled'))
      expect(stub.requests.some(item => item.method === 'POST' && item.url === `/v1/approvals/${disposeApproval.id}/cancel`)).toBe(true)
      // Logs carry only the tool name, Bus approval id and outcome: no tokens and no reasons/previews.
      const logged = events.ctx.logger.info.mock.calls.flat().join(' ')
      expect(logged).toContain('bash')
      expect(logged).toContain('allowed-once')
      expect(logged).toContain('unavailable')
      expect(logged).not.toContain(stub.agentToken)
      expect(logged).not.toContain(stub.humanToken)
      expect(logged).not.toContain('run the tests')
      expect(logged).not.toContain('offline secret reason')
      expect(JSON.stringify(await firstResult)).not.toContain(stub.agentToken)
    } finally {
      await stub.close().catch(() => { /* already closed */ })
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// Runtime integration: the fake DSH host exposes ctx.approval and real Cordis event waterfalls.
// ---------------------------------------------------------------------------

describe('HardApprovals in the Runtime', () => {
  it('sets the worker policy after the permission preset, gates Worker and subagent tools, and answers with an argument preview through the Bus', async () => {
    const stub = await startApprovalStub()
    const dir = mkdtempSync(join(tmpdir(), 'hard-runtime-token-'))
    const tokenFile = join(dir, 'agent.token')
    writeFileSync(tokenFile, `${stub.agentToken}\n`, { mode: 0o600 })
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], approvalMode: 'ask', pollSeconds: 30 })
    const h = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config, allowed: [{ id: 'alice', name: 'Alice' }] } })
    try {
      expect(h.runtime.hardApprovals.enabled()).toBe(true)
      expect(h.runtime.hardApprovals.isInstalled()).toBe(true)
      const message: BusMessage = { id: 'cmd-hard', conversation: 'local', thread: 'cmd-hard', seq: 1, from: { type: 'human', id: 'alice' },
        kind: 'command', payload: { text: 'Deploy the release' }, correlation_id: null, created_at: new Date().toISOString() }
      const { ticket, sessionId } = await h.acceptedTicket(localsessionTrigger(message))
      const worker = h.agents.get(sessionId)!
      // Sessions.ensure applied danger-full-access, then our hook set the qualifying worker's policy to ask (not the orchestrator).
      expect(h.approval.setPolicy).toHaveBeenCalledTimes(1)
      expect(h.approval.setPolicy).toHaveBeenCalledWith(worker, 'ask')
      const waterfall = h.ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<unknown> }
      const signalForCall = new AbortController().signal
      const exec = { name: 'bash', agent: worker, callId: 'call-runtime', arguments: { command: 'echo hi' }, signal: signalForCall } as unknown as ToolExecution
      // tools/pre-execute: worker bash asks; worker fork tool and orchestrator bash are allowed.
      expect(await waterfall.waterfall('tools/pre-execute', exec, allowNext)).toMatchObject({ kind: 'ask', reason: expect.stringContaining('bash') })
      expect(await waterfall.waterfall('tools/pre-execute', { ...exec, name: 'orchestrator_report' }, allowNext)).toEqual({ kind: 'allow' })
      const master = h.agents.get(h.runtime.masterId)!
      expect(await waterfall.waterfall('tools/pre-execute', { ...exec, agent: master }, allowNext)).toEqual({ kind: 'allow' })
      // A subagent with a real parentSession header is resolved to the worker's ticket and gated; its DSH policy is set to ask too.
      const subagent = { id: 'sub-runtime-probe', session: { header: { parentSession: sessionId } } } as unknown as Agent
      h.agents.set(subagent.id, subagent as never)
      const subExec = { ...exec, agent: subagent, callId: 'call-sub' }
      expect(await waterfall.waterfall('tools/pre-execute', subExec, allowNext)).toMatchObject({ kind: 'ask', reason: expect.stringContaining('bash') })
      expect(h.approval.setPolicy).toHaveBeenCalledWith(subagent, 'ask')
      // approval/request: the real Cordis waterfall reaches our answerer; the Bus approval carries the bounded preview of
      // the pre-execute arguments and backs only this one tool call.
      const approvalRequest = { agent: worker, toolName: 'bash', callId: 'call-runtime', reason: 'tool "bash" requires approval', signal: signalForCall }
      const answerPromise = waterfall.waterfall('approval/request', approvalRequest, async () => 'unavailable')
      await vi.waitFor(() => expect(stub.approvals.size).toBe(1))
      const created = [...stub.approvals.values()][0]!
      expect(created).toMatchObject({ conversation: 'local', thread: 'cmd-hard', correlation_id: ticket.id, status: 'pending' })
      expect(created.id).toMatch(/^hr_/)
      expect(created.summary).toContain('Worker tool approval: bash')
      expect(created.summary).toContain('echo hi')
      expect(created.action).toEqual({ tool: 'bash', call_id: 'call-runtime', reason: 'tool "bash" requires approval', arguments_preview: '{"command":"echo hi"}' })
      const next = vi.fn(async () => 'unavailable' as const)
      // A foreign (main Session) request delegates to next() with no Bus approval.
      expect(await waterfall.waterfall('approval/request', { ...approvalRequest, agent: master }, next)).toBe('unavailable')
      expect(next).toHaveBeenCalledTimes(1)
      expect(stub.approvals.size).toBe(1)
      expect(await stub.decide(created.id, 'approved', 'go ahead')).toBe(200)
      expect(await answerPromise).toBe('allowed-once')
      // The approval never changes the ticket state.
      expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
      expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toBeUndefined()
    } finally {
      await h.stop()
      await stub.close().catch(() => { /* already closed */ })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('starts pass-through when localsession is disabled, then enabling it at runtime through Settings gates the existing Worker without a restart', async () => {
    const stub = await startApprovalStub()
    const dir = mkdtempSync(join(tmpdir(), 'hard-enable-token-'))
    const tokenFile = join(dir, 'agent.token')
    writeFileSync(tokenFile, `${stub.agentToken}\n`, { mode: 0o600 })
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], approvalMode: 'ask', pollSeconds: 30 })
    // localsession Source stored but disabled at startup: the gate is attached under localgit but must be pass-through.
    const h = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { enabled: false, config, allowed: [{ id: 'alice', name: 'Alice' }] } })
    try {
      expect(h.runtime.hardApprovals.enabled()).toBe(false)
      expect(h.runtime.hardApprovals.isInstalled()).toBe(true)
      const first: BusMessage = { id: 'cmd-enable', conversation: 'local', thread: 'cmd-enable', seq: 1, from: { type: 'human', id: 'alice' },
        kind: 'command', payload: { text: 'Deploy the release' }, correlation_id: null, created_at: new Date().toISOString() }
      const existing = await h.acceptedTicket(localsessionTrigger(first))
      const worker = h.agents.get(existing.sessionId) as unknown as Agent
      const waterfall = h.ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<unknown> }
      const exec = (who: Agent, callId: string) => ({ name: 'bash', agent: who, callId, arguments: { command: 'echo hi' }, signal: signal() }) as unknown as ToolExecution
      const before = await waterfall.waterfall('tools/pre-execute', exec(worker, 'before-enable'), allowNext)
      expect(before).toEqual({ kind: 'allow' })
      expect(h.approval.setPolicy).not.toHaveBeenCalled()
      expect(stub.approvals.size).toBe(0)
      // Enable the localsession Source with a valid busUrl/tokenFile and approvalMode ask through the real Settings save path.
      h.runtime.sources.register(localsessionKind)
      const block = h.runtime.settings.block('source:localsession')
      await h.runtime.settings.save('source:localsession', { enabled: true, config }, block.revision, 'panel')
      // refresh() applied ask to the already-live Worker; no Bus approval was created just by enabling.
      expect(h.runtime.hardApprovals.enabled()).toBe(true)
      expect(h.approval.setPolicy).toHaveBeenCalledWith(worker, 'ask')
      expect(stub.approvals.size).toBe(0)
      // The existing Worker's next tool is now really gated (ask), and DSH policy was ensured ask before asking.
      h.approval.setPolicy.mockClear()
      expect(await waterfall.waterfall('tools/pre-execute', exec(worker, 'after-enable'), allowNext)).toMatchObject({ kind: 'ask', reason: expect.stringContaining('bash') })
      expect(h.approval.setPolicy).toHaveBeenCalledWith(worker, 'ask')
      // A new Worker created after enabling gets ask at ensure time too.
      const second: BusMessage = { id: 'cmd-enable2', conversation: 'local', thread: 'cmd-enable2', seq: 2, from: { type: 'human', id: 'alice' },
        kind: 'command', payload: { text: 'Deploy again' }, correlation_id: null, created_at: new Date().toISOString() }
      const fresh = await h.acceptedTicket(localsessionTrigger(second))
      expect(h.approval.setPolicy).toHaveBeenCalledWith(h.agents.get(fresh.sessionId) as unknown as Agent, 'ask')
    } finally {
      await h.stop()
      await stub.close().catch(() => { /* already closed */ })
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
