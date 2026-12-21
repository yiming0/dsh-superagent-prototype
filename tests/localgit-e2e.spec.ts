/**
 * S1 end-to-end: a real Local Session Bus process, a real ordinary local Git repository (no remote), a real Runtime with
 * the localsession Source and Outbox, and the controllable DSH host with a scripted Worker committing in the ticket worktree.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ticketCard } from '../src/app/cards.ts'
import { key, latestAssignment, liveTicket } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { shimName, workerGitConfig } from '../src/infra/environment.ts'
import { SHELL, WINDOWS } from '../src/infra/platform.ts'
import { KV } from '../src/kv.ts'
import { apply as applyLocalsession, BusMessageSchema, localsessionTrigger, LocalSessionConfigSchema, type BusMessage, type LocalSessionConfig }
  from '../src/sources/localsession.ts'
import { gitEnv } from './fixtures/git.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { program, runProgram } from './fixtures/program.ts'

vi.setConfig({ testTimeout: 240_000, hookTimeout: 120_000 })
const ROOT = resolve(import.meta.dirname, '..')
const BUS_ENTRY = join(ROOT, 'local-session-bus', 'bin', 'bus.mjs')
const CONVERSATION = 'local'
const exec = promisify(execFile)
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* Best-effort teardown of an already failed test. */ }
  }
})
const sleep = (ms: number): Promise<void> => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const waitFor = async (check: () => void, timeout = 15_000): Promise<void> => { await vi.waitFor(check, { timeout, interval: 25 }) }

// ---------------------------------------------------------------------------
// Real git commands from the test process (the Worker and the Worker's prepare use their own subprocess path below).
// ---------------------------------------------------------------------------

interface GitOptions { env?: Record<string, string>; identity?: boolean }
/** Runs one real git command in `cwd`, returning its trimmed stdout; rejects with git's diagnostics otherwise. */
async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const argv = ['-C', cwd, ...options.identity ? ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com'] : [], ...args]
  try {
    const { stdout } = await exec('git', argv, { cwd, env: gitEnv(options.env), windowsHide: true, timeout: 60_000, maxBuffer: 4_000_000 })
    return stdout.replace(/\r\n/g, '\n').trim()
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: unknown }
    throw new Error(`git ${argv.join(' ')} failed (${String(failure.code)}): ${(failure.stderr ?? '').trim() || (failure.stdout ?? '').trim()}`)
  }
}

/** The prepare command the ADR documents: `git worktree add` on the ordinary local repository, then the ticket identity. */
const PREPARE = WINDOWS
  ? [
      "$ErrorActionPreference = 'Stop'",
      '$PSNativeCommandUseErrorActionPreference = $true',
      'git -C $env:DSH_SUPERAGENT_LOCALGIT_REPO worktree add --no-track -b "agent/$env:DSH_SUPERAGENT_NAME" $env:DSH_SUPERAGENT_DIR "refs/heads/$env:DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH"',
      'git -C $env:DSH_SUPERAGENT_DIR config user.name $env:DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME',
      'git -C $env:DSH_SUPERAGENT_DIR config user.email $env:DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL',
    ].join('\n')
  : [
      'set -eu',
      'git -C "$DSH_SUPERAGENT_LOCALGIT_REPO" worktree add --no-track -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/heads/$DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH"',
      'git -C "$DSH_SUPERAGENT_DIR" config user.name "$DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME"',
      'git -C "$DSH_SUPERAGENT_DIR" config user.email "$DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL"',
    ].join('\n')

// ---------------------------------------------------------------------------
// A real Local Session Bus child process on an explicit loopback port, discovered through its port file (and stdout).
// ---------------------------------------------------------------------------

type Envelope = BusMessage & { error?: { code?: string; message?: string } }
interface BusPageResult { status: number; body: { items: BusMessage[]; next_seq: number; error?: { code?: string } }; text: string }
interface BusWorld {
  readonly tokens: { human: string; agent: string }
  readonly tokenFile: string
  readonly db: string
  readonly portFile: string
  readonly url: string
  readonly port: number
  start(port?: number): Promise<string>
  stop(): Promise<void>
  post(token: string, body: unknown): Promise<{ status: number; body: Envelope; text: string }>
  get(token: string, conversation: string, afterSeq?: number, limit?: number): Promise<BusPageResult>
  stderr(): string
}

/** Binds an ephemeral loopback port, closes it again, and returns the number so a Bus can be restarted on the same URL. */
function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(error => { if (error) reject(error); else resolvePromise(port) })
    })
  })
}

function createBus(directory: string): BusWorld {
  mkdirSync(directory, { recursive: true })
  const tokens = { human: `human-${randomBytes(16).toString('hex')}`, agent: `agent-${randomBytes(24).toString('hex')}` }
  const principals = join(directory, 'principals.json')
  writeFileSync(principals, JSON.stringify([{ id: 'alice', kind: 'human', token: tokens.human }, { id: 'orchestrator', kind: 'agent', token: tokens.agent }]))
  const tokenFile = join(directory, 'agent.token')
  writeFileSync(tokenFile, `${tokens.agent}\n`)
  const db = join(directory, 'bus.sqlite')
  const portFile = join(directory, 'bus.port.json')
  let child: ChildProcess | undefined
  let stderr = ''
  let url = ''
  let port = 0

  const stop = async (): Promise<void> => {
    const current = child
    child = undefined
    if (!current || current.exitCode !== null || current.signalCode !== null) return
    await new Promise<void>(done => {
      const timer = setTimeout(() => { try { current.kill('SIGKILL') } catch { /* already gone */ } done() }, 6000)
      current.once('exit', () => { clearTimeout(timer); done() })
      try { current.kill() } catch { clearTimeout(timer); done() }
    })
    // A hard-killed Bus can leave its port file behind; the next start removes it before spawning.
  }

  const start = async (atPort?: number): Promise<string> => {
    if (child && child.exitCode === null) throw new Error('The Bus is already running')
    const chosen = atPort ?? await freePort()
    rmSync(portFile, { force: true })
    const current: ChildProcess = spawn(process.execPath, [BUS_ENTRY, '--host', '127.0.0.1', '--port', String(chosen), '--db', db, '--principals', principals,
      '--port-file', portFile], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    child = current
    stderr = ''
    let stdout = ''
    current.stderr!.setEncoding('utf8')
    current.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16_000) })
    current.stdout!.setEncoding('utf8')
    current.stdout!.on('data', (chunk: string) => { stdout += chunk })
    let exited: string | undefined
    current.once('exit', (code, signal) => { exited = `The Bus exited early (code ${String(code)}, signal ${String(signal)}): ${stderr}` })
    const deadline = Date.now() + 30_000
    let info: { url: string; port: number; pid: number } | undefined
    let announced = false
    while (Date.now() < deadline) {
      if (exited) throw new Error(exited)
      if (!info && existsSync(portFile)) {
        try {
          const parsed = JSON.parse(readFileSync(portFile, 'utf8')) as { url?: unknown; port?: unknown; pid?: unknown }
          // A port file left by a hard-killed Bus is stale: only one naming this child counts.
          const { url: reportedUrl, port: reportedPort, pid: reportedPid } = parsed
          if (typeof reportedUrl === 'string' && typeof reportedPort === 'number' && typeof reportedPid === 'number' && reportedPid === current.pid) {
            info = { url: reportedUrl, port: reportedPort, pid: reportedPid }
          }
        } catch { /* The port file is written atomically; retry a torn read. */ }
      }
      const line = stdout.split('\n').find(item => item.startsWith('LOCAL_SESSION_BUS_LISTENING '))
      if (line) {
        const parsed = JSON.parse(line.slice('LOCAL_SESSION_BUS_LISTENING '.length)) as { url?: unknown; pid?: unknown }
        if (!info || parsed.url !== info.url || parsed.pid !== current.pid) throw new Error('The Bus stdout announcement does not match its port file')
        announced = true
      }
      if (info && announced) break
      await sleep(25)
    }
    if (!info || !announced) throw new Error(`The Bus did not report its port through the port file and stdout: ${stderr}`)
    url = info.url
    port = info.port
    return url
  }

  const request = async (method: 'GET' | 'POST', path: string, token: string, body?: unknown): Promise<{ status: number; body: unknown; text: string }> => {
    const response = await fetch(`${url}${path}`, { method, headers: { Accept: 'application/json', Authorization: `Bearer ${token}`,
      ...body === undefined ? {} : { 'Content-Type': 'application/json' } }, ...body === undefined ? {} : { body: JSON.stringify(body) } })
    const text = await response.text()
    let parsed: unknown = text
    try { parsed = JSON.parse(text) } catch { /* An error body is typed as text; only its status matters. */ }
    return { status: response.status, body: parsed, text }
  }

  return {
    tokens, tokenFile, db, portFile,
    get url() { return url }, get port() { return port },
    start, stop,
    async post(token, body) {
      const result = await request('POST', '/v1/messages', token, body)
      return { status: result.status, body: result.body as Envelope, text: result.text }
    },
    async get(token, conversation, afterSeq = 0, limit = 100) {
      const result = await request('GET', `/v1/conversations/${encodeURIComponent(conversation)}/messages?after_seq=${afterSeq}&limit=${limit}`, token)
      return { status: result.status, body: result.body as BusPageResult['body'], text: result.text }
    },
    stderr: () => stderr,
  }
}

// ---------------------------------------------------------------------------
// The E2E world: temporary repo + state directory + Bus + real Runtime host with the localsession plugin.
// ---------------------------------------------------------------------------

interface WorldOptions {
  /** Source poll interval; a large value proves the WS wake path and a tiny one exercises REST catch-up. */
  pollSeconds?: number
  /** Leave the Node WebSocket global working (default true); false makes the Source fall back to REST polling. */
  ws?: boolean
}

interface World {
  readonly root: string
  readonly repo: string
  readonly stateDir: string
  /** The seed commit on `main`, which no test step may move. */
  readonly baseSha: string
  readonly bus: BusWorld
  readonly config: LocalSessionConfig
  readonly ghMarker: string
  readonly ghProbe: string
  /** Environment of a Worker git process: the isolated worker gitconfig and no system config. */
  readonly workerEnv: Record<string, string>
  /** The current Runtime host; replaced by a full restart on the same state directory. */
  h: Host
  startHost(): Promise<Host>
  stopHost(): Promise<void>
  startPlugin(): Promise<void>
  stopPlugin(): Promise<void>
  /** Reload the localsession Source plugin on the current Runtime (a Source restart after a settings/socket change). */
  restartPlugin(): Promise<void>
  dispose(): Promise<void>
}

function createWorld(options: WorldOptions = {}): Promise<World> {
  return (async () => {
    const root = mkdtempSync(join(tmpdir(), 'localgit-e2e-'))
    const repo = join(root, 'repo')
    const stateDir = join(root, 'state')
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const ghMarker = join(root, 'gh-was-called.txt')
    // A failing `gh` on PATH records any direct invocation; the worker-bin gh shim written by Setup precedes it.
    const ghProbe = program(join(bin, 'gh'), [
      "'use strict'",
      "const { appendFileSync } = require('node:fs')",
      `appendFileSync(${JSON.stringify(ghMarker)}, 'gh was invoked\\n')`,
      "process.stderr.write('gh is unavailable in this localgit E2E\\n')",
      'process.exit(1)',
    ].join('\n'))
    const previousPath = process.env.PATH
    process.env.PATH = `${dirname(ghProbe)}${delimiter}${previousPath ?? ''}`
    const seedEnv = { GIT_CONFIG_GLOBAL: join(root, 'empty-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }

    // An ordinary non-bare local repository with one seed commit on main and no remotes.
    mkdirSync(repo)
    await git(repo, ['init', '-q', '-b', 'main'], { env: seedEnv })
    writeFileSync(join(repo, 'README.md'), 'seed\n')
    await git(repo, ['add', 'README.md'], { env: seedEnv })
    await git(repo, ['commit', '-q', '-m', 'seed commit'], { env: seedEnv, identity: true })
    const baseSha = await git(repo, ['rev-parse', 'HEAD'], { env: seedEnv })
    expect(await git(repo, ['remote'], { env: seedEnv })).toBe('')

    const bus = createBus(join(root, 'bus'))
    const busUrl = await bus.start()
    const config = LocalSessionConfigSchema.parse({ busUrl, tokenFile: bus.tokenFile, conversations: [{ id: CONVERSATION, listen: 'all' }],
      pollSeconds: options.pollSeconds ?? 30, failuresBeforeError: 3 })
    if (options.ws === false) vi.stubGlobal('WebSocket', class { constructor() { throw new Error('WebSocket is unavailable in this E2E test') } })

    let host: Host | undefined
    let stopRunningPlugin: () => Promise<void> = async () => {}
    let pluginRunning = false

    const startHost = async (): Promise<Host> => {
      if (host) throw new Error('The E2E host is already running')
      const lastError = (): never => { throw new Error('gh must not be called in the localgit E2E') }
      const started = await startRuntime(undefined, { stateDir, repoPath: repo, localsession: { config, allowed: [{ id: 'alice', name: 'Alice' }] },
        feishu: false, prepare: PREPARE })
      host = started
      // Any accidental GitHub path throws and stays visible in the call count.
      vi.mocked(Commands.prototype.gh).mockImplementation(lastError)
      vi.spyOn(Commands.prototype, 'api').mockImplementation(lastError)
      return started
    }
    const stopPlugin = async (): Promise<void> => {
      if (!pluginRunning) return
      pluginRunning = false
      const stop = stopRunningPlugin
      stopRunningPlugin = async () => {}
      await stop()
    }
    const startPlugin = async (): Promise<void> => {
      if (!host) throw new Error('The E2E host is not running')
      if (pluginRunning) throw new Error('The localsession plugin is already running')
      const disposers: (() => unknown)[] = []
      applyLocalsession({ orchestrator: host.runtime, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
      stopRunningPlugin = async () => { for (const dispose of disposers.reverse()) await dispose() }
      pluginRunning = true
      // The first catch-up round completes before the health entry reads ready.
      await waitFor(() => expect(host!.runtime.health.localsession).toMatchObject({ state: 'ready' }), 30_000)
    }
    const stopHost = async (): Promise<void> => {
      await stopPlugin()
      const current = host
      host = undefined
      if (current) await current.stop()
    }

    let disposed = false
    const world: World = {
      root, repo, stateDir, baseSha, bus, config, ghMarker, ghProbe,
      workerEnv: { GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1' },
      get h() { if (!host) throw new Error('The E2E host is not running'); return host },
      set h(value: Host) { host = value },
      startHost, stopHost, startPlugin, stopPlugin,
      async restartPlugin() { await stopPlugin(); await startPlugin() },
      async dispose() {
        if (disposed) return
        disposed = true
        try { await stopHost() } catch { /* Best-effort teardown of an already failed test. */ }
        try { await bus.stop() } catch { /* The Bus may already be gone. */ }
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
        vi.unstubAllGlobals()
        rmSync(root, { recursive: true, force: true })
      },
    }
    cleanups.push(() => world.dispose())
    await startHost()
    await startPlugin()
    return world
  })()
}

/** Recursively normalizes a path for a comparison between git's forward-slash spelling and Node's native spelling. */
const normalize = (path: string): string => resolve(path).replaceAll('\\', '/').toLowerCase()

describe('S1 localgit + Local Session Bus end to end', () => {
  it('takes a human Bus command through the real Source, Router, worktree and host git verifier, then writes the local-branch result back', async () => {
    const world = await createWorld({ pollSeconds: 30 })
    const { h, bus, repo, baseSha } = world
    // This host's subprocess seam runs real Node child processes (git and the prepare shell), not the canned DSH answers.
    expect(h.realGit).toBe(true)
    expect(h.runtime.repositoryKind).toBe('localgit')
    expect(h.runtime.setup.configured()).toBe(true)
    expect(h.runtime.health.runtime).toMatchObject({ state: 'ready' })
    expect(h.runtime.deployment).toMatchObject({ kind: 'localgit', localGit: { canonicalPath: realpathSync.native(repo), baseBranch: 'main',
      authorName: 'Alice', authorEmail: 'alice@example.com' } })
    expect(h.runtime.deployment).not.toHaveProperty('repository')
    // The worker environment carries the local identity and a failing gh shim instead of a GitHub credential helper.
    const ghShim = join(world.stateDir, 'worker-bin', shimName('gh'))
    expect(existsSync(ghShim)).toBe(true)
    const shimFailure = await runProgram(ghShim, []).then(() => undefined, (error: unknown) => error)
    expect(shimFailure).toBeInstanceOf(Error)
    expect(String((shimFailure as { stderr?: string }).stderr)).toContain('gh is unavailable in the local Git profile')
    const ghCalls = vi.mocked(Commands.prototype.gh)
    const apiCalls = vi.mocked(Commands.prototype.api)
    expect(ghCalls).not.toHaveBeenCalled()
    expect(apiCalls).not.toHaveBeenCalled()

    const received = vi.spyOn(h.runtime.passes, 'receive')
    // 1. A person posts a command through the real Bus HTTP API. pollSeconds is 30 s, so only the WS wake/catch-up can deliver it promptly.
    const posted = await bus.post(bus.tokens.human, { id: 'cmd-1', conversation: CONVERSATION, kind: 'command', payload: { text: 'please add fix.txt in a local ticket branch' } })
    expect(posted.status).toBe(200)
    expect(posted.body).toMatchObject({ id: 'cmd-1', thread: 'cmd-1', seq: 1, from: { type: 'human', id: 'alice' }, kind: 'command' })
    const triggerId = key('localsession', CONVERSATION, 'cmd-1')
    // 2. The real localsession Source receives the command over the Bus, maps it to a Trigger, and the Engine records and assesses it as explicit.
    await waitFor(() => expect(h.runtime.store.triggers.get(triggerId)).toBeDefined(), 20_000)
    const trigger = h.runtime.store.triggers.get(triggerId)!
    expect(trigger).toEqual(localsessionTrigger(BusMessageSchema.parse(posted.body)))
    expect(trigger).toMatchObject({ source: 'localsession', human: true, addressed: 'direct', actor: { source: 'localsession', id: 'alice' },
      threads: [{ source: 'localsession', id: `${CONVERSATION}/cmd-1` }] })
    await waitFor(() => expect(h.candidates()).toContain(triggerId), 20_000)
    expect(received.mock.calls.filter(([item]) => item.id === triggerId)).toHaveLength(1)
    await waitFor(() => expect(h.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(1))

    // 3. The main Session accepts the explicit candidate through orchestrator_route; the acknowledgement goes out through the Outbox to the Bus.
    const { ticket, sessionId } = await h.acceptedTicket(trigger)
    expect(ticket.mandate.strength).toBe('explicit')
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
    expect(ticket.execution?.name).toEqual(expect.stringMatching(/^fix-regression-/))
    const name = ticket.execution!.name
    const branch = `agent/${name}`
    const worktree = ticket.execution!.directory
    await waitFor(() => expect(h.tools.get(sessionId)?.has('orchestrator_report')).toBe(true), 20_000)
    const ackId = key('ack', triggerId)
    await waitFor(async () => {
      const page = await bus.get(bus.tokens.agent, CONVERSATION)
      expect(page.body.items.map(item => [item.id, item.kind])).toEqual([['cmd-1', 'command'], [ackId, 'status']])
    }, 10_000)
    expect((await bus.get(bus.tokens.agent, CONVERSATION)).body.items[1]).toMatchObject({ id: ackId, thread: 'cmd-1', seq: 2,
      from: { type: 'agent', id: 'orchestrator' }, kind: 'status', payload: { text: '收到，修复回归。' }, correlation_id: ticket.id })

    // 4. The real executor.prepare ran `git worktree add` in the ordinary repository: a ticket worktree and agent/<name> branch exist at the base commit.
    expect(existsSync(worktree)).toBe(true)
    expect(await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(branch)
    expect(normalize(await git(worktree, ['rev-parse', '--show-toplevel']))).toBe(normalize(worktree))
    expect(await git(repo, ['rev-parse', 'refs/heads/' + branch])).toBe(baseSha)
    const worktreeList = await git(repo, ['worktree', 'list', '--porcelain'])
    expect(worktreeList.split('\n').filter(line => line.startsWith('worktree ')).map(line => normalize(line.slice('worktree '.length)))).toContain(normalize(worktree))
    expect(await git(repo, ['rev-parse', 'refs/heads/main'])).toBe(baseSha)
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')
    // The real executor.prepare shell ran through the subprocess seam and invoked git worktree add for this ticket.
    const prepareCalls = h.subprocess.spawn.mock.calls.map(([spec]) => spec.argv as readonly string[]).filter(argv => argv[0] === SHELL)
    expect(prepareCalls.some(argv => argv.some(part => part.includes('worktree add')))).toBe(true)

    // 5. The scripted Worker edits the ticket worktree and commits with the real git on agent/<name>; nothing is pushed (there is no remote).
    writeFileSync(join(worktree, 'fix.txt'), 'fixed by the local worker\n')
    await git(worktree, ['add', 'fix.txt'], { env: world.workerEnv })
    await git(worktree, ['commit', '-q', '-m', 'Fix the reported issue on the local ticket branch'], { env: world.workerEnv })
    const commit = await git(worktree, ['rev-parse', 'HEAD'], { env: world.workerEnv })
    const short = commit.slice(0, 7)
    expect(commit).not.toBe(baseSha)
    expect(await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(branch)
    expect(await git(repo, ['rev-parse', `refs/heads/${branch}`])).toBe(commit)
    expect(await git(worktree, ['log', '-1', '--format=%an <%ae>'])).toBe('Alice <alice@example.com>')
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')
    expect(await git(repo, ['ls-tree', '-r', '--name-only', commit])).toContain('fix.txt')
    expect(await git(repo, ['ls-tree', '-r', '--name-only', 'refs/heads/main'])).not.toContain('fix.txt')
    expect(await git(repo, ['rev-parse', 'refs/heads/main'])).toBe(baseSha)
    await expect(git(repo, ['merge-base', '--is-ancestor', commit, 'refs/heads/main'])).rejects.toThrow()
    expect(await git(repo, ['remote'])).toBe('')
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes'])).toBe('')
    expect(latestAssignment(h.runtime.store.tickets.get(ticket.id)!)?.report).toBeUndefined()

    // 6. The Worker reports ready with the structured delivery; the host verifies the real branch ref, worktree HEAD, clean status and base ancestry.
    const reported = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Added fix.txt and committed it on the local ticket branch.',
      delivery: { branch, commit, base_branch: 'main', base_commit: baseSha } })
    expect(reported).toMatchObject({ reported: true })
    const completed = h.runtime.store.tickets.get(ticket.id)!
    expect(liveTicket(completed)).toBe(false)
    expect(completed.ended).toMatchObject({ outcome: 'completed', by: 'executor' })
    expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('completed')
    expect(ticketCard(completed)).toMatchObject({ ticket_id: ticket.id, state: 'completed', ended: { by: 'executor', reason: 'completed' } })
    // The host-verified delivery is persisted on the ready Assignment report in normalized form.
    const recordedDelivery = completed.assignments.at(-1)!.report!.delivery
    expect(recordedDelivery).toEqual({ branch, commit, base_branch: 'main', base_commit: baseSha })
    const deliveryResource = JSON.parse((await h.runTool(h.runtime.masterId, 'orchestrator_read',
      { resource: `ticket/${ticket.id}/result`, limit: 8000 }) as { text: string }).text) as Record<string, unknown>
    expect(deliveryResource).toMatchObject({ ticket_id: ticket.id, state: 'ready', delivery: { branch, commit, short_commit: short,
      base_branch: 'main', base_commit: baseSha, verified: true } })
    // The host delivery verifier really read the repository and worktree through git subprocesses.
    const verification = h.subprocess.spawn.mock.calls.map(([spec]) => (spec.argv as readonly string[]).join(' '))
    expect(verification.some(argv => argv.includes(`refs/heads/${branch}^{commit}`))).toBe(true)
    expect(verification.some(argv => argv.includes('status --porcelain'))).toBe(true)

    // 7. The main Session answers with a result that names none of the delivery facts; the host appends its deterministic
    // footer (branch, short SHA, not yet merged into the base), and orchestrator_reply sends that final text through the
    // Outbox and the localsession Channel to the Bus. The idempotent reply id is derived from the same final text.
    const resultText = '完成：已在本地仓库修好，请人工审查后合并。'
    const footer = `Local delivery: branch ${branch}, commit ${short} (not yet merged into main).`
    const finalText = `${resultText}\n\n${footer}`
    const replied = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: resultText })
    expect(replied).toMatchObject({ status: 'sent' })
    const replyId = key('reply', ticket.id, finalText)
    const history = (await bus.get(bus.tokens.agent, CONVERSATION)).body
    expect(history.items.map(item => [item.id, item.seq, item.kind, item.from.type, item.from.id])).toEqual([
      ['cmd-1', 1, 'command', 'human', 'alice'],
      [ackId, 2, 'status', 'agent', 'orchestrator'],
      [replyId, 3, 'result', 'agent', 'orchestrator'],
    ])
    const result = history.items[2]!
    expect(result).toMatchObject({ conversation: CONVERSATION, thread: 'cmd-1', payload: { text: finalText }, correlation_id: ticket.id })
    expect(result.payload.text).toContain(branch)
    expect(result.payload.text).toContain(short)
    expect(result.payload.text).toContain('not yet merged into main')
    expect(result.payload.text.endsWith(footer)).toBe(true)
    expect(result.payload.text).not.toMatch(/已合并|github\.com|gh pr|pull request|\bPR\b/i)
    expect(history.next_seq).toBe(3)

    // 8. Replaying the same Outbox message id is idempotent at both the Source and the Bus: no second result is stored.
    const receipt = h.runtime.store.receipts.get(replyId)!
    expect(receipt.status).toBe('sent')
    expect(await h.runtime.sources.send(receipt, h.runtime.commands)).toBe('sent')
    const replay = await bus.post(bus.tokens.agent, { id: replyId, conversation: CONVERSATION, thread: 'cmd-1', kind: 'result', payload: { text: finalText }, correlation_id: ticket.id })
    expect(replay.status).toBe(200)
    expect(replay.body).toMatchObject({ id: replyId, seq: 3, created_at: result.created_at, payload: { text: finalText } })
    const afterReplay = (await bus.get(bus.tokens.agent, CONVERSATION)).body
    expect(afterReplay.items.map(item => item.id)).toEqual(['cmd-1', ackId, replyId])
    expect(afterReplay.next_seq).toBe(3)

    // 9. The base branch never moved; the delivered commit stays on the ticket branch in the shared local repository; its worktree is clean.
    expect(await git(repo, ['rev-parse', 'refs/heads/main'])).toBe(baseSha)
    expect(await git(repo, ['rev-parse', `refs/heads/${branch}`])).toBe(commit)
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(commit)
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')
    expect(await git(repo, ['status', '--porcelain'])).toBe('')
    expect((await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').sort()).toEqual(['refs/heads/main', `refs/heads/${branch}`].sort())
    // No real gh or GitHub API call happened anywhere in the run; the failing shim was never reached either.
    expect(ghCalls).not.toHaveBeenCalled()
    expect(apiCalls).not.toHaveBeenCalled()
    expect(existsSync(world.ghMarker)).toBe(false)

    // 10. A full Runtime restart on the same state directory reads the persisted verified delivery back, from the store
    // and through the ticket result resource.
    await world.stopHost()
    const restarted = await world.startHost()
    const persistedTicket = restarted.runtime.store.tickets.get(ticket.id)!
    expect(persistedTicket.assignments.at(-1)!.report!.delivery).toEqual({ branch, commit, base_branch: 'main', base_commit: baseSha })
    const reread = JSON.parse((await restarted.runTool(restarted.runtime.masterId, 'orchestrator_read',
      { resource: `ticket/${ticket.id}/result`, limit: 8000 }) as { text: string }).text) as Record<string, unknown>
    expect(reread).toMatchObject({ ticket_id: ticket.id, state: 'ready', delivery: { branch, commit, short_commit: short,
      base_branch: 'main', base_commit: baseSha, verified: true } })
  })

  it('falls back to REST polling, retries an interrupted receive without advancing the cursor, ignores a duplicate command, and resumes from the KV cursor after the Source restarts', async () => {
    const world = await createWorld({ pollSeconds: 0.05, ws: false })
    const { h, bus } = world
    const triggerId = key('localsession', CONVERSATION, 'cmd-rest')
    const offlineId = key('localsession', CONVERSATION, 'cmd-offline')
    const original = h.runtime.passes.receive.bind(h.runtime.passes)
    const received = vi.spyOn(h.runtime.passes, 'receive')
    let interruptions = 1
    received.mockImplementation(trigger => {
      // The first delivery of the command fails inside receive, as an aborted database transaction would: nothing is stored.
      if (interruptions > 0) { interruptions--; throw new Error('simulated interruption while receiving') }
      return original(trigger)
    })
    const posted = await bus.post(bus.tokens.human, { id: 'cmd-rest', conversation: CONVERSATION, kind: 'command', payload: { text: 'please apply the local patch' } })
    expect(posted.status).toBe(200)
    // With no WebSocket, only the 50 ms REST poll can deliver the command; it is retried from the unchanged cursor after the failure.
    await waitFor(() => expect(h.runtime.store.triggers.get(triggerId)).toBeDefined(), 12_000)
    expect(received.mock.calls.filter(([trigger]) => trigger.id === triggerId)).toHaveLength(2)
    await waitFor(() => expect(h.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(1))
    await waitFor(() => expect(h.runtime.health.localsession).toMatchObject({ state: 'ready' }))
    await waitFor(() => expect(h.candidates()).toContain(triggerId), 12_000)
    const trigger = h.runtime.store.triggers.get(triggerId)!
    expect(trigger).toMatchObject({ human: true, addressed: 'direct', actor: { source: 'localsession', id: 'alice' } })
    expect(received.mock.calls.filter(([item]) => item.id === triggerId)).toHaveLength(2)

    // A repeated human POST returns the original envelope and wakes nobody; the Engine also deduplicates the same Trigger id itself.
    received.mockClear()
    const replay = await bus.post(bus.tokens.human, { id: 'cmd-rest', conversation: CONVERSATION, kind: 'command', payload: { text: 'please apply the local patch' } })
    expect(replay.status).toBe(200)
    expect(replay.body).toMatchObject({ id: 'cmd-rest', seq: 1, created_at: posted.body.created_at })
    await sleep(300)
    expect(received).not.toHaveBeenCalled()
    expect(h.runtime.receive(trigger)).toBe('duplicate')
    expect(received.mock.calls.map(([item]) => item.id)).toEqual([triggerId])
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
    // A conflicting payload under the same message id is refused by the Bus and creates nothing.
    const conflict = await bus.post(bus.tokens.human, { id: 'cmd-rest', conversation: CONVERSATION, kind: 'command', payload: { text: 'different text' } })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error?.code).toBe('id_conflict')
    expect((await bus.get(bus.tokens.agent, CONVERSATION)).body.items.map(item => item.id)).toEqual(['cmd-rest'])

    // Accepting the candidate creates one Ticket; repeating the same accept does not create a second one.
    const { ticket } = await h.acceptedTicket(trigger)
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
    const again = await h.route({ kind: 'accept', trigger_id: triggerId, title: 'Again', worktree_name: 'fix-regression', acknowledgement: 'Again.' })
    expect(again).toMatchObject({ decision: 'accept', ticket: { ticket_id: ticket.id } })
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
    // The accept acknowledgement is written back to the Bus as an agent status; the Source reads past it (seq 2) without making a Trigger of it.
    await waitFor(() => expect(h.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(2), 10_000)
    expect((await bus.get(bus.tokens.agent, CONVERSATION)).body.items.map(item => [item.seq, item.kind, item.from.type])).toEqual([
      [1, 'command', 'human'], [2, 'status', 'agent'],
    ])
    expect(received.mock.calls.every(([item]) => item.id === triggerId)).toBe(true)

    // Stop the Source plugin, so a follow-up command is written to the Bus while nothing reads it; the persisted KV cursor stays at 2.
    await world.stopPlugin()
    received.mockClear()
    const followup = await bus.post(bus.tokens.human, { id: 'cmd-offline', conversation: CONVERSATION, thread: 'cmd-rest', kind: 'command', payload: { text: 'also cover the edge case' } })
    expect(followup.status).toBe(200)
    expect(followup.body).toMatchObject({ id: 'cmd-offline', thread: 'cmd-rest', seq: 3 })
    await sleep(300)
    expect(received).not.toHaveBeenCalled()
    expect(h.runtime.store.triggers.get(offlineId)).toBeUndefined()
    expect(h.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(2)

    // Restarting the Source reads only the missed follow-up from the persisted cursor: the already handled command is not received again.
    await world.startPlugin()
    await waitFor(() => expect(h.runtime.store.triggers.get(offlineId)).toBeDefined(), 12_000)
    expect(received.mock.calls.map(([item]) => item.id)).toEqual([offlineId])
    await waitFor(() => expect(h.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(3))
    expect(h.runtime.store.triggers.get(triggerId)).toBeDefined()
    expect(h.runtime.store.triggers.get(offlineId)).toMatchObject({ human: true, threads: [{ source: 'localsession', id: `${CONVERSATION}/cmd-rest` }],
      channel: { source: 'localsession', thread: `${CONVERSATION}/cmd-rest`, address: { conversation: CONVERSATION, thread: 'cmd-rest', message_id: 'cmd-offline' } } })
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
  })

  it('keeps Bus history across a Bus restart and catches up from the persisted KV cursor after a full Runtime restart', async () => {
    const world = await createWorld({ pollSeconds: 30 })
    const { h, bus } = world
    const firstId = key('localsession', CONVERSATION, 'cmd-before-restart')
    const secondId = key('localsession', CONVERSATION, 'cmd-after-bus')
    const thirdId = key('localsession', CONVERSATION, 'cmd-after-runtime')
    const received = vi.spyOn(h.runtime.passes, 'receive')

    // One handled command gives the Bus history and the Source a persisted cursor at seq 1.
    expect((await bus.post(bus.tokens.human, { id: 'cmd-before-restart', conversation: CONVERSATION, kind: 'command', payload: { text: 'first command' } })).status).toBe(200)
    await waitFor(() => expect(h.runtime.store.triggers.get(firstId)).toBeDefined(), 12_000)
    await waitFor(() => expect(h.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(1))
    await waitFor(() => expect(h.candidates()).toContain(firstId), 12_000)
    const historyBefore = (await bus.get(bus.tokens.agent, CONVERSATION)).body
    expect(historyBefore.items.map(item => [item.id, item.seq, item.payload.text])).toEqual([['cmd-before-restart', 1, 'first command']])

    // Restart the real Bus process on the same database and loopback port: its history survives and the configured Bus URL stays valid.
    const urlBefore = bus.url
    const portBefore = bus.port
    await bus.stop()
    const urlAfter = await bus.start(portBefore)
    expect(urlAfter).toBe(urlBefore)
    expect(bus.url).toBe(urlBefore)
    const historyAfter = (await bus.get(bus.tokens.agent, CONVERSATION)).body
    expect(historyAfter).toEqual(historyBefore)

    // After the Bus restart the Source reconnects (WS wake, or the poll if the socket is slower): the next command is delivered, the old one is not.
    received.mockClear()
    expect((await bus.post(bus.tokens.human, { id: 'cmd-after-bus', conversation: CONVERSATION, thread: 'cmd-before-restart', kind: 'command', payload: { text: 'after the bus restart' } })).status).toBe(200)
    await waitFor(() => expect(h.runtime.store.triggers.get(secondId)).toBeDefined(), 20_000)
    expect(received.mock.calls.map(([item]) => item.id)).toEqual([secondId])
    await waitFor(() => expect(h.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(2))
    expect(h.runtime.store.triggers.get(firstId)).toBeDefined()
    expect((await bus.get(bus.tokens.agent, CONVERSATION)).body.items.map(item => item.id)).toEqual(['cmd-before-restart', 'cmd-after-bus'])

    // Now stop the whole Runtime (plugin first), write a third command while it is down, and start a new Runtime on the same stateDir.
    await world.stopHost()
    expect((await bus.post(bus.tokens.human, { id: 'cmd-after-runtime', conversation: CONVERSATION, kind: 'command', payload: { text: 'written while the runtime was down' } })).status).toBe(200)
    const restarted = await world.startHost()
    // The new Runtime reads the persisted trigger, Ticket list and KV cursor before the Source plugin runs again.
    expect(restarted.runtime.repositoryKind).toBe('localgit')
    expect(restarted.runtime.store.triggers.get(firstId)).toBeDefined()
    expect(restarted.runtime.store.triggers.get(secondId)).toBeDefined()
    expect(restarted.runtime.store.triggers.get(thirdId)).toBeUndefined()
    expect(restarted.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(2)
    expect(restarted.runtime.store.tickets.list()).toHaveLength(0)
    const receivedByRestart = vi.spyOn(restarted.runtime.passes, 'receive')
    await world.startPlugin()
    await waitFor(() => expect(restarted.runtime.store.triggers.get(thirdId)).toBeDefined(), 15_000)
    expect(receivedByRestart.mock.calls.map(([item]) => item.id)).toEqual([thirdId])
    await waitFor(() => expect(restarted.runtime.store.get(KV.localsession.cursor(CONVERSATION))).toBe(3))
    await waitFor(() => expect(restarted.runtime.health.localsession).toMatchObject({ state: 'ready' }))
    expect(restarted.runtime.store.triggers.get(firstId)).toBeDefined()
    expect(restarted.runtime.store.triggers.get(secondId)).toBeDefined()
    // No GitHub CLI/API path was ever reached; the only source of the commands was the real Bus.
    expect(vi.mocked(Commands.prototype.gh)).not.toHaveBeenCalled()
    expect(vi.mocked(Commands.prototype.api)).not.toHaveBeenCalled()
    expect(existsSync(world.ghMarker)).toBe(false)
  })

  it('refuses ready without a valid local delivery (missing, wrong branch, wrong commit on another branch, dirty worktree, wrong base) and completes only after the real branch and worktree verify', async () => {
    const world = await createWorld({ pollSeconds: 30 })
    const { h, bus, repo } = world
    const triggerId = key('localsession', CONVERSATION, 'cmd-negative')
    expect((await bus.post(bus.tokens.human, { id: 'cmd-negative', conversation: CONVERSATION, kind: 'command', payload: { text: 'fix the bug on a local branch' } })).status).toBe(200)
    await waitFor(() => expect(h.runtime.store.triggers.get(triggerId)).toBeDefined(), 20_000)
    await waitFor(() => expect(h.candidates()).toContain(triggerId), 20_000)
    const trigger = h.runtime.store.triggers.get(triggerId)!
    const { ticket, sessionId } = await h.acceptedTicket(trigger)
    await waitFor(() => expect(h.tools.get(sessionId)?.has('orchestrator_report')).toBe(true), 20_000)
    const name = ticket.execution!.name
    const branch = `agent/${name}`
    const worktree = ticket.execution!.directory
    const ended = () => h.runtime.store.tickets.get(ticket.id)?.ended
    const current = () => h.runtime.store.tickets.get(ticket.id)!

    // The Worker commits the fix on the real ticket branch created by the real prepare worktree.
    writeFileSync(join(worktree, 'negative.txt'), 'fixed in the ticket worktree\n')
    await git(worktree, ['add', 'negative.txt'], { env: world.workerEnv })
    await git(worktree, ['commit', '-q', '-m', 'Fix the bug on the ticket branch'], { env: world.workerEnv })
    const commit = await git(worktree, ['rev-parse', 'HEAD'])
    const valid = { branch, commit, base_branch: 'main', base_commit: world.baseSha }
    expect(commit).not.toBe(world.baseSha)
    expect(await git(repo, ['rev-parse', `refs/heads/${branch}`])).toBe(commit)
    expect(await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(branch)
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')

    // Progress needs no delivery and must not end the ticket.
    expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Committed on the local ticket branch; checking the delivery.' }))
      .toMatchObject({ reported: true })
    expect(ended()).toBeUndefined()
    expect(latestAssignment(current())?.report?.state).toBe('progress')

    /** Asserts one ready report is refused with `pattern` and records nothing: the ticket stays live, its last report is not ready. */
    const refused = async (args: Record<string, unknown>, pattern: RegExp): Promise<void> => {
      await expect(h.runTool(sessionId, 'orchestrator_report', args), JSON.stringify(args.delivery ?? null)).rejects.toThrow(pattern)
      expect(ended()).toBeUndefined()
      expect(liveTicket(current())).toBe(true)
      expect(latestAssignment(current())?.report?.state).not.toBe('ready')
    }

    // 1. ready without a delivery is refused by the tool's own schema and verifier requirement.
    await refused({ state: 'ready', summary: 'done' }, /ready requires delivery/)
    // 2. a branch that is not the ticket branch is refused before touching anything.
    await refused({ state: 'ready', summary: 'done', delivery: { ...valid, branch: 'agent/someone-else' } }, /must be the ticket branch|agent\/someone-else/)
    // 3. a real commit that exists only on another branch is refused: neither the ticket ref nor the ticket worktree HEAD is that commit.
    const otherWorktree = join(world.root, 'other-worktree')
    await git(repo, ['worktree', 'add', '-q', '--no-track', '-b', 'other-work', otherWorktree, 'refs/heads/main'], { env: world.workerEnv })
    writeFileSync(join(otherWorktree, 'other.txt'), 'only on another branch\n')
    await git(otherWorktree, ['add', 'other.txt'], { env: world.workerEnv })
    await git(otherWorktree, ['commit', '-q', '-m', 'Commit on another branch'], { env: world.workerEnv })
    const otherCommit = await git(otherWorktree, ['rev-parse', 'HEAD'])
    expect(otherCommit).not.toBe(commit)
    expect(await git(repo, ['rev-parse', 'refs/heads/agent/' + name])).toBe(commit)
    await refused({ state: 'ready', summary: 'done', delivery: { ...valid, commit: otherCommit } }, /resolves to|worktree HEAD/)
    // 4. the right commit with a dirty worktree (an untracked file) is refused.
    writeFileSync(join(worktree, 'untracked.txt'), 'not committed\n')
    await refused({ state: 'ready', summary: 'done', delivery: valid }, /uncommitted or untracked/)
    rmSync(join(worktree, 'untracked.txt'))
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')
    // 5. a base branch other than the configured one is refused.
    await refused({ state: 'ready', summary: 'done', delivery: { ...valid, base_branch: 'trunk' } }, /base_branch/)
    // 6. a real base commit from the other branch is not an ancestor of either the delivery or the base branch.
    await refused({ state: 'ready', summary: 'done', delivery: { ...valid, base_commit: otherCommit } }, /not an ancestor/)
    // 7. a base commit that is not a commit in the repository is refused.
    await refused({ state: 'ready', summary: 'done', delivery: { ...valid, base_commit: 'e'.repeat(40) } }, /not a commit/)
    // 8. Zero delivery: the ticket branch and worktree are still at the base commit (commit = base SHA), so there is no
    // new commit over the merge-base with the configured base branch.
    await git(worktree, ['reset', '-q', '--hard', world.baseSha], { env: world.workerEnv })
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(world.baseSha)
    expect(await git(repo, ['rev-parse', `refs/heads/${branch}`])).toBe(world.baseSha)
    await refused({ state: 'ready', summary: 'done', delivery: { ...valid, commit: world.baseSha } }, /merge-base|no new commit|no net changes/)
    // 9. A branch whose only new commit is an empty commit has no net change over the base and is refused too.
    await git(worktree, ['commit', '-q', '--allow-empty', '-m', 'Empty commit with no change'], { env: world.workerEnv })
    const emptyCommit = await git(worktree, ['rev-parse', 'HEAD'])
    expect(emptyCommit).not.toBe(world.baseSha)
    expect(await git(repo, ['rev-parse', `refs/heads/${branch}`])).toBe(emptyCommit)
    await refused({ state: 'ready', summary: 'done', delivery: { ...valid, commit: emptyCommit } }, /no net changes/)
    // Restore the real delivered commit on the ticket branch and worktree before the positive report.
    await git(worktree, ['reset', '-q', '--hard', commit], { env: world.workerEnv })
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(commit)
    expect(await git(repo, ['rev-parse', `refs/heads/${branch}`])).toBe(commit)
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')
    // None of the refused reports sent anything to the Bus: its history still holds only the human command and the accept acknowledgement.
    expect((await bus.get(bus.tokens.agent, CONVERSATION)).body.items.map(item => item.kind)).toEqual(['command', 'status'])
    expect(h.runtime.store.receipts.waiting()).toEqual([])
    expect(ended()).toBeUndefined()
    expect(await git(repo, ['rev-parse', 'refs/heads/main'])).toBe(world.baseSha)
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')

    // 10. The same real branch, worktree and base verify once the worktree is clean: the ready is recorded and the ticket completes.
    const reported = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Fixed and committed negative.txt on the local ticket branch.', delivery: valid })
    expect(reported).toMatchObject({ reported: true })
    const completed = current()
    expect(liveTicket(completed)).toBe(false)
    expect(completed.ended).toMatchObject({ outcome: 'completed', by: 'executor' })
    expect(ticketCard(completed)).toMatchObject({ ticket_id: ticket.id, state: 'completed' })
    expect(await git(repo, ['rev-parse', 'refs/heads/main'])).toBe(world.baseSha)
    expect(await git(repo, ['rev-parse', `refs/heads/${branch}`])).toBe(commit)
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(commit)
    expect(await git(worktree, ['status', '--porcelain'])).toBe('')
    expect(await git(repo, ['rev-parse', 'refs/heads/other-work'])).toBe(otherCommit)
    expect(vi.mocked(Commands.prototype.gh)).not.toHaveBeenCalled()
    expect(vi.mocked(Commands.prototype.api)).not.toHaveBeenCalled()
    expect(existsSync(world.ghMarker)).toBe(false)
  })
})
