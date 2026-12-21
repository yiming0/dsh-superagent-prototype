import { execFile, spawn } from 'node:child_process'
import { accessSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { Runtime } from '../src/app/runtime.ts'
import { Setup } from '../src/app/setup.ts'
import { Store } from '../src/app/store.ts'
import { gitProbeEnvironment, localGitProbe, type Machine } from '../src/deployment.ts'
import { CliError } from '../src/infra/commands.ts'
import { workerGitConfig } from '../src/infra/environment.ts'
import { KV } from '../src/kv.ts'
import { claimRepositoryKind, localGitIdentity, localGitVariables, resolveLocalGit, type LocalGitProbe } from '../src/localgit.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { LocalGitConfig } from '../src/repository.ts'
import { SetupError } from '../src/setup.ts'
import { testMachine } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

// Only `accessSync` is wrapped so one test can simulate a read-only repository on every platform; all other fs calls are real.
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, accessSync: vi.fn(actual.accessSync) }
})

const exec = promisify(execFile)
let dir: string
let stateDir: string
const testGitEnv = (extra: Record<string, string> = {}): Record<string, string | undefined> =>
  gitEnv({ HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: '1', ...extra })
const git = async (args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env: testGitEnv(), windowsHide: true })).stdout.trim()

async function initRepo(name = 'repo'): Promise<string> {
  const repo = join(dir, name)
  await git(['init', '-q', '-b', 'main', repo])
  writeFileSync(join(repo, 'README.md'), 'seed\n')
  await git(['-C', repo, 'add', 'README.md'])
  await git(['-C', repo, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'seed'])
  return repo
}

/** Runs argv as the real git without a shell, reporting failures like runAsWorker does. */
const probe: LocalGitProbe = {
  run: async argv => {
    try {
      return (await exec(argv[0]!, argv.slice(1), { cwd: dir, env: testGitEnv(), windowsHide: true, timeout: 60_000 })).stdout
    } catch (error) {
      const failure = error as { stderr?: string; code?: number | string }
      const exitCode = typeof failure.code === 'number' ? failure.code : undefined
      throw new CliError((failure.stderr ?? '').trim() || `${argv.join(' ')} exited with ${exitCode ?? String(failure.code)}`, undefined, exitCode)
    }
  },
}

const valid = (path = join(dir, 'repo')): LocalGitConfig => ({ path, baseBranch: 'main', authorName: 'Alice', authorEmail: 'alice@example.com' })
const machineFor = (config: LocalGitConfig): Machine => testMachine({ stateDir, repositoryProvider: { kind: 'localgit', ...config } })

/** Resolves the localgit provider expecting a SetupError with `code` at place `localgit`. */
async function rejectsWith(config: LocalGitConfig, code: string, runner: LocalGitProbe = probe): Promise<SetupError> {
  const error = await resolveLocalGit(machineFor(config), config, runner).catch((failure: unknown) => failure)
  expect(error).toBeInstanceOf(SetupError)
  expect(error).toMatchObject({ code, place: 'localgit' })
  return error as SetupError
}

/**
 * Mirrors DSH subprocess-local's `childEnv`: the scrubbed parent environment with explicit entries layered on top,
 * where an explicit `undefined` tombstone removes the ambient entry (case-insensitively on Windows). Node's spawn
 * omits undefined values, so tombstones do not reach the child.
 */
function childEnv(extra: Record<string, string | undefined> | undefined, parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const base: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith('DSH_')) base[key] = value
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (process.platform === 'win32') for (const inherited of Object.keys(base)) if (inherited.toUpperCase() === key.toUpperCase()) delete base[inherited]
    base[key] = value
  }
  return Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

/** Minimal DSH subprocess runtime that runs real git commands; `calls` records every argv started. */
function setupSubprocess(calls: string[][]): SubprocessRuntime {
  return {
    spawn: (spec: { argv: readonly string[]; cwd: string; env?: Record<string, string> }) => {
      calls.push([...spec.argv])
      const env = childEnv(spec.env)
      const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env, windowsHide: true })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      const reader = (text: () => string) => ({ readFrom: (offset = 0) => { const value = text(); return { text: value.slice(offset), nextOffset: value.length, lossy: false } } })
      const done = new Promise(resolve => {
        child.on('error', error => { stderr += error.message; resolve({ exitCode: null, signal: null }) })
        child.on('close', (exitCode: number | null, signal: string | null) => resolve({ exitCode, signal }))
      })
      return { done, collected: { stdout: reader(() => stdout), stderr: reader(() => stderr) } }
    },
  } as unknown as SubprocessRuntime
}

/**
 * Points the host environment at a decoy repository that has a remote and a poisoned global/config override,
 * as a DSH host launched from a git hook or `git rebase --exec` would inherit. Restore with `vi.unstubAllEnvs()`.
 */
async function polluteGitEnvironment(): Promise<{ decoy: string; poison: string }> {
  const decoy = await initRepo('decoy')
  await git(['-C', decoy, 'remote', 'add', 'origin', 'https://example.com/decoy.git'])
  const poison = join(dir, 'poison.gitconfig')
  writeFileSync(poison, '[remote "origin"]\n\turl = https://example.com/poison.git\n[core]\n\tbare = true\n')
  vi.stubEnv('GIT_DIR', join(decoy, '.git'))
  vi.stubEnv('GIT_WORK_TREE', decoy)
  vi.stubEnv('GIT_INDEX_FILE', join(decoy, '.git', 'poisoned-index'))
  vi.stubEnv('GIT_COMMON_DIR', join(decoy, '.git'))
  vi.stubEnv('GIT_CONFIG_GLOBAL', poison)
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', 'remote.injected.url')
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://example.com/injected.git')
  vi.stubEnv('GIT_AUTHOR_NAME', 'Poisoned Author')
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'poisoned@example.com')
  return { decoy, poison }
}

const setupHost = (machine: Machine, subprocess: SubprocessRuntime) => ({
  context: { subprocess, logger: { warn: vi.fn() } } as unknown as Context,
  machine, lifetime: new AbortController().signal, restart: vi.fn(),
})
const settingsWithGithub = () => SettingsSchema.parse({ sources: { github: { enabled: true, config: { repository: 'acme/widgets', cli: 'gh' } } } })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'localgit-'))
  stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  await initRepo('repo')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
// Each resolveLocalGit case starts several real git processes; on a loaded Windows machine they can add up.
vi.setConfig({ testTimeout: 90_000 })

describe('resolveLocalGit', () => {
  it('accepts an ordinary non-bare local repository root without remotes and returns its canonical deployment', async () => {
    const repo = join(dir, 'repo')
    const before = { refs: await git(['-C', repo, 'show-ref']), status: await git(['-C', repo, 'status', '--porcelain']),
      worktrees: await git(['-C', repo, 'worktree', 'list', '--porcelain']) }
    const config = { ...valid(), authorName: '  Alice  ', authorEmail: ' alice@example.com ' }
    const deployment = await resolveLocalGit(machineFor(config), config, probe)
    const canonical = realpathSync.native(repo)
    expect(deployment.kind).toBe('localgit')
    expect(deployment.stateDir).toBe(stateDir)
    expect(deployment.localGit).toEqual({ path: canonical, canonicalPath: canonical, baseBranch: 'main', authorName: 'Alice', authorEmail: 'alice@example.com' })
    expect(deployment).not.toHaveProperty('repository')
    expect(deployment).not.toHaveProperty('github')
    // The validation is read-only: no refs, worktree state, or branches changed.
    expect({ refs: await git(['-C', repo, 'show-ref']), status: await git(['-C', repo, 'status', '--porcelain']),
      worktrees: await git(['-C', repo, 'worktree', 'list', '--porcelain']) }).toEqual(before)
    expect(localGitVariables(deployment.localGit)).toEqual({
      DSH_SUPERAGENT_LOCALGIT_REPO: canonical, DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH: 'main',
      DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME: 'Alice', DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL: 'alice@example.com',
    })
  })
  it('ignores inherited GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_COMMON_DIR, GIT_CONFIG_GLOBAL and GIT_CONFIG_COUNT', async () => {
    const { decoy } = await polluteGitEnvironment()
    try {
      const isolated = localGitProbe(setupSubprocess([]), stateDir, stateDir, new AbortController().signal)
      // The ambient environment names a remote-configured decoy repository and a poisoned global configuration;
      // the real repository is still the one validated (and no ambient remote is reported).
      const config = valid()
      const deployment = await resolveLocalGit(machineFor(config), config, { run: argv => isolated(argv) })
      const canonical = realpathSync.native(join(dir, 'repo'))
      expect(canonical).not.toBe(realpathSync.native(decoy))
      expect(deployment.localGit).toEqual({ path: canonical, canonicalPath: canonical, baseBranch: 'main', authorName: 'Alice', authorEmail: 'alice@example.com' })
      expect(gitProbeEnvironment()).toMatchObject({ GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
      expect(gitProbeEnvironment().GIT_DIR).toBeUndefined()
      expect(gitProbeEnvironment().GIT_CONFIG_GLOBAL).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null')
      // Error semantics stay honest under the same pollution: a plain directory is not rescued by the decoy GIT_DIR.
      const plain = join(dir, 'plain')
      mkdirSync(plain)
      const bad = { ...valid(), path: plain }
      await expect(resolveLocalGit(machineFor(bad), bad, { run: argv => isolated(argv) }))
        .rejects.toMatchObject({ code: 'localGitRepositoryUnreadable', place: 'localgit' })
    } finally { vi.unstubAllEnvs() }
  })
  it('requires a non-empty absolute path', async () => {
    expect((await rejectsWith({ ...valid(), path: '' }, 'localGitPathUnset')).values).toEqual({})
    await rejectsWith({ ...valid(), path: '   ' }, 'localGitPathUnset')
    expect((await rejectsWith({ ...valid(), path: 'repo' }, 'localGitPathInvalid')).values).toEqual({ path: 'repo' })
  })
  it('reports a missing path or a non-directory as localGitPathMissing', async () => {
    const missing = join(dir, 'missing')
    expect((await rejectsWith({ ...valid(), path: missing }, 'localGitPathMissing')).values).toEqual({ path: missing })
    const file = join(dir, 'file.txt')
    writeFileSync(file, 'not a repository\n')
    await rejectsWith({ ...valid(), path: file }, 'localGitPathMissing')
  })
  it('reports git being unavailable as localGitMissing with its output', async () => {
    const noGit: LocalGitProbe = { run: argv => argv[0] === 'git' && argv[1] === '--version'
      ? Promise.reject(new CliError('git: command not found', undefined, undefined)) : probe.run(argv) }
    const error = await rejectsWith(valid(), 'localGitMissing', noGit)
    expect(error.values.output).toContain('git: command not found')
  })
  it('reports a non-Git directory, a parent directory, and a corrupt repository as localGitRepositoryUnreadable with git output', async () => {
    const plain = join(dir, 'plain')
    mkdirSync(plain)
    const plainError = await rejectsWith({ ...valid(), path: plain }, 'localGitRepositoryUnreadable')
    expect(plainError.values.output).toMatch(/not a git repository/i)
    await rejectsWith({ ...valid(), path: dir }, 'localGitRepositoryUnreadable')
    const broken = await initRepo('broken')
    writeFileSync(join(broken, '.git', 'config'), '[core\n')
    const brokenError = await rejectsWith({ ...valid(), path: broken }, 'localGitRepositoryUnreadable')
    expect(brokenError.values.output).not.toBe('')
  })
  it('keeps the stderr summary of a dubious ownership refusal', async () => {
    const dubious: LocalGitProbe = { run: argv => argv.includes('--is-inside-work-tree')
      ? Promise.reject(new CliError('fatal: detected dubious ownership in repository at \'x\'\nTo add an exception for this directory, call git config --global --add safe.directory x', undefined, 128))
      : probe.run(argv) }
    const error = await rejectsWith(valid(), 'localGitRepositoryUnreadable', dubious)
    expect(error.values.output).toContain('dubious ownership')
    expect(error.message).toContain('dubious ownership')
  })
  it('refuses a bare repository', async () => {
    const bare = join(dir, 'bare')
    await git(['init', '-q', '--bare', bare])
    await rejectsWith({ ...valid(), path: bare }, 'localGitBareUnsupported', probe)
  })
  it('refuses a .git directory as not a work tree', async () => {
    await rejectsWith({ ...valid(), path: join(dir, 'repo', '.git') }, 'localGitNotWorkTree')
  })
  it('refuses a subdirectory of a repository instead of discovering its root', async () => {
    const sub = join(dir, 'repo', 'src')
    mkdirSync(sub)
    await rejectsWith({ ...valid(), path: sub }, 'localGitNotRepositoryRoot')
  })
  it('refuses a repository that configures any remote url or pushurl', async () => {
    const repo = join(dir, 'repo')
    await git(['-C', repo, 'remote', 'add', 'origin', 'https://example.com/acme/widgets.git'])
    await rejectsWith(valid(), 'localGitRemoteConfigured')
    const pushOnly = await initRepo('pushonly')
    await git(['-C', pushOnly, 'config', 'remote.origin.pushurl', 'https://example.com/push.git'])
    await rejectsWith({ ...valid(), path: pushOnly }, 'localGitRemoteConfigured')
  })
  it('refuses an invalid or empty base branch name', async () => {
    expect((await rejectsWith({ ...valid(), baseBranch: 'bad..name' }, 'localGitBaseBranchInvalid')).values).toEqual({ branch: 'bad..name' })
    await rejectsWith({ ...valid(), baseBranch: '' }, 'localGitBaseBranchInvalid')
    await rejectsWith({ ...valid(), baseBranch: 'has space' }, 'localGitBaseBranchInvalid')
  })
  it('refuses a base branch that does not exist, including in an empty repository', async () => {
    expect((await rejectsWith({ ...valid(), baseBranch: 'trunk' }, 'localGitBaseBranchMissing')).values)
      .toEqual({ branch: 'trunk', path: realpathSync.native(join(dir, 'repo')) })
    const empty = join(dir, 'empty')
    await git(['init', '-q', '-b', 'main', empty])
    await rejectsWith({ ...valid(), path: empty }, 'localGitBaseBranchMissing')
  })
  it('refuses a repository the current user cannot write as localGitReadOnly', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    let deny = true
    const mocked = vi.mocked(accessSync)
    mocked.mockImplementation((path, mode) => {
      if (deny) { const error = new Error(`EACCES: permission denied, access '${String(path)}'`) as NodeJS.ErrnoException; error.code = 'EACCES'; throw error }
      return actual.accessSync(path, mode)
    })
    try { await rejectsWith(valid(), 'localGitReadOnly') } finally {
      deny = false
      mocked.mockReset()
      mocked.mockImplementation(actual.accessSync)
    }
  })
  it('requires a non-empty, control-character-free author name and a basic email shape', async () => {
    for (const bad of [{ authorName: '   ' }, { authorEmail: 'not-an-email' }, { authorName: 'Alice\nBob' }, { authorEmail: 'alice@example.com\r' }, { authorEmail: 'a@b' }]) {
      await rejectsWith({ ...valid(), ...bad }, 'localGitAuthorInvalid')
    }
    expect(localGitIdentity({ authorName: ' Alice ', authorEmail: ' alice@example.com ' })).toEqual({ authorName: 'Alice', authorEmail: 'alice@example.com' })
  })
})

describe('Setup with the localgit provider', () => {
  it('resolves a localgit deployment without probing GitHub and verifies the local worker environment', async () => {
    const calls: string[][] = []
    const setup = new Setup(setupHost(machineFor(valid()), setupSubprocess(calls)))
    try {
      expect(await setup.run(settingsWithGithub())).toBe(true)
      expect(setup.problem).toBeUndefined()
      expect(setup.configured()).toBe(true)
      const canonical = realpathSync.native(join(dir, 'repo'))
      expect(setup.deployment).toMatchObject({ kind: 'localgit', stateDir,
        localGit: { path: canonical, canonicalPath: canonical, baseBranch: 'main', authorName: 'Alice', authorEmail: 'alice@example.com' } })
      expect(setup.deployment).not.toHaveProperty('repository')
      // Every probe was git; the hidden GitHub Source settings (gh CLI) were never consulted.
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.every(argv => argv[0] === 'git')).toBe(true)
      expect(calls.some(argv => argv.some(part => /(?:^|[\\/])gh(?:\.cmd|\.exe)?$/i.test(part)))).toBe(false)
      expect(readFileSync(workerGitConfig(stateDir), 'utf8')).toContain('name = "Alice"')
      const ghShim = readFileSync(join(stateDir, 'worker-bin', process.platform === 'win32' ? 'gh.cmd' : 'gh'), 'utf8')
      expect(ghShim).toContain('gh is unavailable in the local Git profile')
    } finally { setup.restore() }
  })
  it('validates localgit Setup under inherited GIT_* pollution without misjudging the repository', async () => {
    const { decoy } = await polluteGitEnvironment()
    try {
      const calls: string[][] = []
      const setup = new Setup(setupHost(machineFor(valid()), setupSubprocess(calls)))
      try {
        expect(await setup.run(settingsWithGithub())).toBe(true)
        expect(setup.problem).toBeUndefined()
        expect(setup.configured()).toBe(true)
        const canonical = realpathSync.native(join(dir, 'repo'))
        expect(canonical).not.toBe(realpathSync.native(decoy))
        expect(setup.deployment).toMatchObject({ kind: 'localgit', stateDir,
          localGit: { path: canonical, canonicalPath: canonical, baseBranch: 'main', authorName: 'Alice', authorEmail: 'alice@example.com' } })
        expect(calls.length).toBeGreaterThan(0)
        expect(calls.every(argv => argv[0] === 'git')).toBe(true)
      } finally { setup.restore() }
    } finally { vi.unstubAllEnvs() }
  })
  it('keeps Feishu optional while resolving localgit', async () => {
    const calls: string[][] = []
    const settings = SettingsSchema.parse({ sources: { feishu: { enabled: true, config: { cli: join(dir, 'missing-lark') } } } })
    const setup = new Setup(setupHost(machineFor(valid()), setupSubprocess(calls)))
    try {
      expect(await setup.run(settings)).toBe(true)
      expect(setup.configured()).toBe(true)
      expect(setup.feishuProblem).toMatchObject({ place: 'feishu', code: 'feishuCliFailed' })
      expect(calls.every(argv => argv[0] === 'git')).toBe(true)
    } finally { setup.restore() }
  })
  it('records a localgit validation failure without writing the worker environment or probing GitHub', async () => {
    const plain = join(dir, 'plain')
    mkdirSync(plain)
    const calls: string[][] = []
    const setup = new Setup(setupHost(machineFor({ ...valid(), path: plain }), setupSubprocess(calls)))
    expect(await setup.run(settingsWithGithub())).toBe(false)
    expect(setup.configured()).toBe(false)
    expect(setup.problem).toMatchObject({ place: 'localgit', code: 'localGitRepositoryUnreadable' })
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every(argv => argv[0] === 'git')).toBe(true)
    expect(existsSync(workerGitConfig(stateDir))).toBe(false)
  })
  it('never checks GitHub accounts under localgit, while Feishu accounts are still checked', async () => {
    const never = { spawn: () => { throw new Error('setup must not probe') } } as unknown as SubprocessRuntime
    const setup = new Setup(setupHost(machineFor(valid()), never))
    await expect(setup.checkAccounts('source:github', settingsWithGithub())).resolves.toBeUndefined()
    const feishu = SettingsSchema.parse({ sources: { feishu: { enabled: true, config: { cli: join(dir, 'missing-lark') } } } })
    await expect(setup.checkAccounts('source:feishu', feishu)).rejects.toMatchObject({ place: 'feishu', code: 'feishuCliFailed' })
  })
})

describe('state directory provider marker', () => {
  const freshStore = (path: string): Store => new Store(path)

  it('records localgit on a fresh database before any main Session exists and keeps it across restarts', () => {
    const path = join(dir, 'fresh-localgit.sqlite')
    const store = freshStore(path)
    try {
      expect(store.get(KV.runtime.masterId)).toBeUndefined()
      expect(store.get(KV.runtime.repositoryKind)).toBeUndefined()
      claimRepositoryKind(store, 'localgit')
      expect(store.get(KV.runtime.repositoryKind)).toBe('localgit')
      store.set(KV.runtime.masterId, 'orchestrator-local')
    } finally { store.close() }
    const reopened = freshStore(path)
    try {
      expect(reopened.get(KV.runtime.repositoryKind)).toBe('localgit')
      claimRepositoryKind(reopened, 'localgit')
      expect(reopened.get(KV.runtime.repositoryKind)).toBe('localgit')
    } finally { reopened.close() }
  })
  it('records github on a fresh database', () => {
    const store = freshStore(join(dir, 'fresh-github.sqlite'))
    try {
      claimRepositoryKind(store, 'github')
      expect(store.get(KV.runtime.repositoryKind)).toBe('github')
    } finally { store.close() }
  })
  it('rejects taking over an old GitHub database (main Session, no marker) with localgit without changing it', () => {
    const path = join(dir, 'old-github.sqlite')
    const store = freshStore(path)
    try {
      store.set(KV.runtime.masterId, 'orchestrator-old')
      expect(() => claimRepositoryKind(store, 'localgit')).toThrowError(SetupError)
      let error: unknown
      try { claimRepositoryKind(store, 'localgit') } catch (failure) { error = failure }
      expect(error).toMatchObject({ code: 'repositoryChanged', place: 'deployment', values: { stored: 'github', current: 'localgit' } })
      expect(store.get(KV.runtime.repositoryKind)).toBeUndefined()
      expect(store.get(KV.runtime.masterId)).toBe('orchestrator-old')
      // The same old database still runs as GitHub and then carries the marker.
      claimRepositoryKind(store, 'github')
      expect(store.get(KV.runtime.repositoryKind)).toBe('github')
    } finally { store.close() }
  })
  it('rejects switching a localgit database to github and leaves its marker unchanged', () => {
    const path = join(dir, 'localgit.sqlite')
    const store = freshStore(path)
    try {
      claimRepositoryKind(store, 'localgit')
      store.set(KV.runtime.masterId, 'orchestrator-local')
      expect(() => claimRepositoryKind(store, 'github')).toThrowError(SetupError)
      expect(store.get(KV.runtime.repositoryKind)).toBe('localgit')
    } finally { store.close() }
  })
  it('makes the Runtime constructor refuse an old GitHub state directory configured with localgit, before writing a main Session or marker', () => {
    const oldState = join(dir, 'old-state')
    mkdirSync(oldState, { recursive: true })
    const seeded = new Store(join(oldState, 'orchestrator.sqlite'))
    seeded.set(KV.runtime.masterId, 'orchestrator-old')
    seeded.close()
    let error: unknown
    try { new Runtime(new Context(), testMachine({ stateDir: oldState, repositoryProvider: { kind: 'localgit', ...valid() } }), vi.fn()) }
    catch (failure) { error = failure }
    expect(error).toBeInstanceOf(SetupError)
    expect(error).toMatchObject({ code: 'repositoryChanged', place: 'deployment', values: { stored: 'github', current: 'localgit' } })
    const reopened = new Store(join(oldState, 'orchestrator.sqlite'))
    try {
      expect(reopened.get(KV.runtime.repositoryKind)).toBeUndefined()
      expect(reopened.get(KV.runtime.masterId)).toBe('orchestrator-old')
    } finally { reopened.close() }
  })
})
