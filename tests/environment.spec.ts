import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, agentVariables, credentialHelper, runAsWorker, shimName, verifyDirectory, verifyEnvironment, withoutDirectory, workerBin, workerGitConfig, writeEnvironment }
  from '../src/infra/environment.ts'
import { CliError } from '../src/infra/commands.ts'
import { executable } from '../src/deployment.ts'
import { WINDOWS } from '../src/infra/platform.ts'
import type { LocalGitDeployment } from '../src/repository.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'
import { program, runProgram } from './fixtures/program.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
/** A localgit deployment whose repository lives in the test directory. */
const localGit = (overrides: Partial<LocalGitDeployment> = {}): LocalGitDeployment => {
  const machine = testMachine()
  return { stateDir: machine.stateDir, promptMaxChars: machine.promptMaxChars, admissionContextMaxPages: machine.admissionContextMaxPages,
    admissionContextTimeoutMs: machine.admissionContextTimeoutMs, kind: 'localgit',
    localGit: { path: dir, canonicalPath: dir, baseBranch: 'main', authorName: 'Agent Bot', authorEmail: 'agent@example.com' }, ...overrides }
}
const cleanEnv = (values: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined))
/** Worker shell environment after DSH strips credential-shaped variables. */
const workerEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !SENSITIVE_ENV_PATTERN.test(entry[0])))
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'environment-')); mkdirSync(join(dir, 'real')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** A fake `gh` whose wrapper calls the next `gh` on PATH, so the test proves the shim is removed from PATH for the callee. */
function ghWrapper(wrapperPath: string): string {
  return program(wrapperPath, `
const { spawnSync } = require('node:child_process')
const env = { ...process.env, GH_CONFIG_DIR: ${JSON.stringify(`${dir}/agent-config`)} }
const args = process.argv.slice(2)
const result = process.platform === 'win32'
  ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'gh ' + args.map(arg => '"' + arg.replaceAll('"', '\\\\"') + '"').join(' ')], { env, encoding: 'utf8' })
  : spawnSync('gh', args, { env, encoding: 'utf8' })
process.stdout.write(result.stdout || '')
process.stderr.write(result.stderr || '')
process.exit(result.status === null ? 1 : result.status)
`)
}

describe('worker shims', () => {
  it('run a wrapper that calls `gh` by name without reaching the shim again, and keep the caller\'s other PATH entries', async () => {
    program(join(dir, 'real', 'gh'), "console.log(JSON.stringify({ login: 'agent-bot', config: process.env.GH_CONFIG_DIR, path: process.env.PATH }))")
    const wrapper = ghWrapper(join(dir, 'gh-agent'))
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: wrapper }, feishu: undefined }), [])
    const bin = workerBin(dir)
    const extra = WINDOWS ? [] : ['/usr/bin', '/bin']
    const path = [bin, join(dir, 'venv'), join(dir, 'real'), ...extra].join(delimiter)
    const gh = executable('gh', path)
    const { stdout } = await runProgram(gh, ['api', 'user'], { env: { ...process.env, PATH: path }, timeout: 10_000 })
    expect(JSON.parse(stdout)).toEqual({ login: 'agent-bot', config: `${dir}/agent-config`, path: [join(dir, 'venv'), join(dir, 'real'), ...extra].join(delimiter) })
  })
  it('make `lark-cli` fail without a Feishu bot and each blocked command fail with a provider-neutral reason', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['personal-gh'])
    const bin = workerBin(dir)
    await expect(runProgram(join(bin, shimName('lark-cli')), ['im', '+chat-list'])).rejects.toMatchObject({ code: 1, stderr: 'lark-cli is unavailable: this installation has no Feishu bot.\n' })
    await expect(runProgram(join(bin, shimName('personal-gh')), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-gh is blocked in this installation.\n' })
  })
  it('write a localgit worker gitconfig with the commit identity and no GitHub helper, and make `gh` fail', async () => {
    await writeEnvironment(localGit({ stateDir: dir }), ['personal-gh'])
    const config = readFileSync(workerGitConfig(dir), 'utf8')
    expect(config).toContain('[user]')
    expect(config).toContain('useConfigOnly = true')
    expect(config).toContain('name = "Agent Bot"')
    expect(config).toContain('email = "agent@example.com"')
    expect(config).toContain('[filter "lfs"]')
    expect(config).not.toContain('credential')
    expect(config).not.toContain('github')
    expect(config).not.toContain('insteadOf')
    const bin = workerBin(dir)
    await expect(runProgram(join(bin, shimName('gh')), ['api', 'user'])).rejects.toMatchObject({ code: 1, stderr: 'gh is unavailable in the local Git profile; use git only.\n' })
    await expect(runProgram(join(bin, shimName('lark-cli')), ['im', '+chat-list'])).rejects.toMatchObject({ code: 1, stderr: 'lark-cli is unavailable: this installation has no Feishu bot.\n' })
    await expect(runProgram(join(bin, shimName('personal-gh')), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-gh is blocked in this installation.\n' })
    // lark-cli still reaches the Feishu bot CLI when one is configured.
    const lark = program(join(dir, 'lark-bot'), "console.log('lark ' + process.argv.slice(2).join(' '))")
    await writeEnvironment(localGit({ stateDir: dir, feishu: { ...testDeployment().feishu!, cli: lark } }), [])
    expect((await runProgram(join(bin, shimName('lark-cli')), ['im'])).stdout).toBe('lark im\n')
  })
  it('keep `gh` and `lark-cli` working, and shim no `git`, when the blocked commands name the commands workers need', async () => {
    const gh = program(join(dir, 'gh-agent'), "console.log('gh ' + process.argv.slice(2).join(' '))")
    const lark = program(join(dir, 'lark-bot'), "console.log('lark ' + process.argv.slice(2).join(' '))")
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...base.github, cli: gh }, feishu: { ...base.feishu!, cli: lark } }), ['gh', 'git', 'lark-cli'])
    const bin = workerBin(dir)
    expect([(await runProgram(join(bin, shimName('gh')), ['api', 'user'])).stdout, (await runProgram(join(bin, shimName('lark-cli')), ['im'])).stdout]).toEqual(['gh api user\n', 'lark im\n'])
    expect(readdirSync(bin)).not.toContain(shimName('git'))
  })
  it('replace only what dsh-superagent wrote and refuse anything else in its places', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'])
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual([shimName('gh'), shimName('lark-cli')].sort())
    // A file that merely contains the marker on a later line, a symlink to a shim, and a foreign gitconfig are all rejected.
    const ghShim = join(workerBin(dir), shimName('gh'))
    writeFileSync(join(workerBin(dir), 'notes'), `notes\nmore\n${readFileSync(ghShim, 'utf8').split(/\r?\n/)[1]}\n`)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${join(workerBin(dir), 'notes')} was not written by dsh-superagent`)
    rmSync(join(workerBin(dir), 'notes'))
    symlinkSync(ghShim, join(workerBin(dir), 'link'))
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow('link was not written by dsh-superagent')
    rmSync(join(workerBin(dir), 'link'))
    writeFileSync(workerGitConfig(dir), '[user]\n\tname = someone\n')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${workerGitConfig(dir)} was not written by dsh-superagent`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toBe('[user]\n\tname = someone\n')
  })
  it('replaces the files it wrote under the project\'s earlier names', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli', 'older-cli'])
    const legacy = (file: string, name: string) => writeFileSync(file, readFileSync(file, 'utf8').replace('Written by dsh-superagent', `Written by ${name}`))
    legacy(join(workerBin(dir), shimName('old-cli')), 'dsh-tag'); legacy(join(workerBin(dir), shimName('older-cli')), 'dsh-freelancer'); legacy(workerGitConfig(dir), 'dsh-go')
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual([shimName('gh'), shimName('lark-cli')].sort())
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('Written by dsh-superagent')
  })
})

describe('agent git configuration', () => {
  it('ignores the operator\'s global and system git configuration, also after DSH drops credential-shaped variables', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    // Operator configuration that rewrites HTTPS to SSH, enables commit signing, and sets a credential helper.
    writeFileSync(join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: '/opt/agent tools/gh' } })
    await writeEnvironment(deployment, [])
    // Operator identity variables and git's fallback from the OS username must not apply to worker commits.
    const env = workerEnv({ ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12', GIT_AUTHOR_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.com', ...agentVariables(dir) })
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await exec('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir, env })
    expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://github.com/acme/widgets.git')
    expect(await git('config', '--show-origin', '--get-all', 'credential.https://github.com.helper')).toBe(`file:${workerGitConfig(dir)}\t${credentialHelper('/opt/agent tools/gh')}`)
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    await expect(git('config', 'commit.gpgsign')).rejects.toThrow()
    await expect(git('config', 'core.abbrev')).rejects.toThrow()
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME')
    expect(env).not.toHaveProperty('GIT_COMMITTER_EMAIL')
    await expect(git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'without identity')).rejects.toMatchObject({ stderr: expect.stringContaining('no email was given') })
    await git('-C', 'repo', '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '--allow-empty', '-q', '-m', 'with identity')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <alice@example.com> / Alice <alice@example.com>')
  })
})

/** Minimal SubprocessRuntime backed by child_process.spawn; merges the applied worker variables with any explicit ones. */
function gitSubprocess(): SubprocessRuntime {
  return {
    spawn: (spec: { argv: readonly string[]; cwd: string; env?: Record<string, string> }) => {
      const env = cleanEnv({ ...process.env, ...agentVariables(dir), ...(spec.env ?? {}) })
      const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env, windowsHide: true })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      const reader = (text: () => string) => ({ readFrom: (offset = 0) => { const value = text(); return { text: value.slice(offset), nextOffset: value.length, lossy: false } } })
      const done = new Promise(resolve => child.on('close', (exitCode: number | null, signal: string | null) => resolve({ exitCode, signal })))
      return { done, collected: { stdout: reader(() => stdout), stderr: reader(() => stderr) } }
    },
  } as unknown as SubprocessRuntime
}

describe('localgit worker identity', () => {
  it('commits as the configured localgit identity without reading the operator\'s git configuration', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Operator\n\temail = operator@example.com\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    await writeEnvironment(localGit({ stateDir: dir }), [])
    const env = workerEnv({ ...process.env, HOME: home, USERPROFILE: home, ...agentVariables(dir) })
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'by localgit worker')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Agent Bot <agent@example.com> / Agent Bot <agent@example.com>')
    await expect(git('-C', 'repo', 'config', '--get-all', 'credential.https://github.com.helper')).rejects.toThrow()
  })
  it('verifies the identity from the isolated worker gitconfig and refuses a mismatch or a GitHub credential helper', async () => {
    const deployment = localGit({ stateDir: dir })
    await writeEnvironment(deployment, [])
    const signal = new AbortController().signal
    await expect(verifyEnvironment(deployment, gitSubprocess(), signal)).resolves.toBeUndefined()
    await expect(verifyEnvironment(localGit({ stateDir: dir, localGit: { ...deployment.localGit, authorName: 'Mallory' } }), gitSubprocess(), signal))
      .rejects.toMatchObject({ code: 'localGitEnvironmentFailed', place: 'localgit', values: { output: expect.stringContaining('git config reports user.name') } })
    writeFileSync(workerGitConfig(dir), readFileSync(workerGitConfig(dir), 'utf8')
      .replace('[filter "lfs"]', '[credential "https://github.com"]\n\thelper = !gh auth git-credential\n[filter "lfs"]'))
    await expect(verifyEnvironment(deployment, gitSubprocess(), signal))
      .rejects.toMatchObject({ code: 'localGitEnvironmentFailed', place: 'localgit', values: { output: expect.stringContaining('credential helper') } })
  })
})

it.skipIf(WINDOWS)('fails instead of asking the operator\'s askpass helpers when the agent\'s credential helper has no answer', async () => {
  const log = join(dir, 'asked')
  const askpass = program(join(dir, 'askpass'), `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'asked'); console.log('operator-secret')`)
  const agent = program(join(dir, 'real', 'gh'), 'process.exit(0)')
  const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: agent } })
  await writeEnvironment(deployment, [])
  const env = workerEnv({ ...process.env, HOME: dir, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, ...agentVariables(dir) })
  await exec('git', ['init', '-q', 'repo'], { cwd: dir, env })
  await exec('git', ['-C', 'repo', 'config', 'core.askPass', askpass], { cwd: dir, env })
  const fill = exec('git', ['-C', 'repo', 'credential', 'fill'], { cwd: dir, env, timeout: 10_000 })
  fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
  await expect(fill).rejects.toMatchObject({ stderr: expect.stringContaining('terminal prompts disabled') })
  expect(() => readFileSync(log, 'utf8')).toThrow()
})

it('removes every spelling of a directory from PATH and keeps the other entries', () => {
  mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  symlinkSync(join(dir, 'state'), join(dir, 'link'))
  const bin = join(dir, 'state', 'worker-bin')
  const extra = WINDOWS ? ['C:\\Windows', 'node_modules\\.bin'] : ['/usr/bin', 'node_modules/.bin']
  expect(withoutDirectory([`${bin}${WINDOWS ? '\\' : '/'}`, join(dir, 'link', 'worker-bin'), ...extra].join(delimiter), bin)).toBe(extra.join(delimiter))
})

/** Minimal SubprocessRuntime backed by child_process.spawn with an isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string; env?: Record<string, string> }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }), windowsHide: true })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
describe('ticket directory check', () => {
  const signal = new AbortController().signal
  const env = () => gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env: env() })
  const check = (directory: string) => verifyDirectory(join(dir, directory), subprocess(join(dir, 'global')), signal)
  beforeEach(() => { writeFileSync(join(dir, 'global'), '[credential]\n\thelper = global-helper\n') })
  it('passes a directory whose repository adds no credentials, and one outside any repository', async () => {
    await git('init', '-q', 'repo')
    await expect(check('repo')).resolves.toBeUndefined()
    // When no config key matches at all, git config --get-regexp exits with status 1.
    writeFileSync(join(dir, 'global'), '')
    await expect(check('real')).resolves.toBeUndefined()
  })
  it('names the credential settings of the repository\'s own configuration', async () => {
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
    await expect(check('repo')).rejects.toThrow('sets http.https://github.com/.extraheader')
  })
  it('fails when git cannot read the repository\'s configuration, instead of passing it', async () => {
    await git('init', '-q', 'repo')
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core\n')
    await expect(check('repo')).rejects.toThrow(/bad config/)
  })
  it('reports a failed command\'s exit status', async () => {
    const failing = [process.execPath, '-e', "process.stderr.write('nope\\n'); process.exit(3)"]
    const error = await runAsWorker(subprocess(join(dir, 'global')), failing, dir, signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'nope', exitCode: 3 })
  })
})

describe('the repository the host\'s environment names', () => {
  it('is left alone by the tests\' git and named in no worker\'s environment, as when they run inside `git rebase --exec`', async () => {
    // A scratch repository stands for the one under test, which `git rebase --exec` names in GIT_DIR and GIT_WORK_TREE.
    await exec('git', ['init', '-q', 'scratch'], { cwd: dir, env: gitEnv() })
    const config = () => readFileSync(join(dir, 'scratch', '.git', 'config'), 'utf8')
    const before = config()
    vi.stubEnv('GIT_DIR', join(dir, 'scratch', '.git')); vi.stubEnv('GIT_WORK_TREE', join(dir, 'scratch'))
    // The operator's limit on git's search for a repository names none, and stays.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir)
    try {
      // What the tests do: a repository of their own, checked as a ticket directory.
      await exec('git', ['init', '-q', 'repo'], { cwd: dir, env: gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' }) })
      writeFileSync(join(dir, 'global'), '')
      await expect(verifyDirectory(join(dir, 'repo'), subprocess(join(dir, 'global')), new AbortController().signal)).resolves.toBeUndefined()
      expect(readdirSync(join(dir, 'repo'))).toContain('.git')
      expect(config()).toBe(before)
      // The worker environment, which workers' shells and the host's own commands get, names no repository.
      const env = workerEnv({ ...process.env, ...agentVariables(dir) })
      for (const name of GIT_LOCATION) expect(env, name).not.toHaveProperty(name)
      expect(env.GIT_CEILING_DIRECTORIES).toBe(dir)
    } finally { vi.unstubAllEnvs() }
  })
})
