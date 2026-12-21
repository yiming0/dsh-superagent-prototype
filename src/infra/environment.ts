/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import type { LocalGitDeployment } from '../repository.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'
import { spawnInvocation, WINDOWS } from './platform.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => WINDOWS ? join(stateDir, 'worker-gitconfig').replaceAll('\\', '/') : join(stateDir, 'worker-gitconfig')
/** Windows batch wrappers delegate to this managed Node helper; POSIX uses `#!/bin/sh` shims directly. */
export const workerShim = (stateDir: string): string => join(stateDir, 'worker-shim.cjs')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => `!${shellQuote(cli.replaceAll('\\', '/'))} auth git-credential`
/** The shim's filename for a worker command: `.cmd` wrappers on Windows, extensionless scripts elsewhere. */
export const shimName = (name: string): string => WINDOWS ? `${name}.cmd` : name
const LARK_UNAVAILABLE = 'lark-cli is unavailable: this installation has no Feishu bot.'
const GH_LOCALGIT_UNAVAILABLE = 'gh is unavailable in the local Git profile; use git only.'
/** Blocked commands fail with a provider-neutral reason; the message names neither gh nor a GitHub account. */
const blockedMessage = (name: string): string => `${name} is blocked in this installation.`

/**
 * Node source written to `worker-shim.cjs` on Windows. It removes the worker shim directory from PATH, runs the real CLI
 * (through cmd.exe when that CLI is itself a `.cmd`/`.bat` wrapper), inherits stdio and returns the exit code.
 */
const SHIM_HELPER = String.raw`/*
__MARKER__
*/
'use strict'
const { spawn } = require('node:child_process')
const { realpathSync } = require('node:fs')
const { delimiter, join, resolve } = require('node:path')
function canonical(value) {
  try { return realpathSync.native(value).toLowerCase() } catch { return resolve(value).toLowerCase() }
}
function quote(value) {
  if (value === '') return '""'
  if (!/[\s"]/.test(value)) return value
  let result = '"'
  let backslashes = 0
  for (const char of value) {
    if (char === '\\') { backslashes++; continue }
    if (char === '"') { result += '\\'.repeat(backslashes * 2 + 1) + '"'; backslashes = 0; continue }
    if (backslashes) { result += '\\'.repeat(backslashes); backslashes = 0 }
    result += char
  }
  if (backslashes) result += '\\'.repeat(backslashes * 2)
  return result + '"'
}
const rest = process.argv.slice(2)
const mode = rest.shift()
if (mode === 'fail') {
  process.stderr.write((rest[0] || 'Command unavailable') + '\n')
  process.exit(1)
}
const target = rest.shift()
const ownBin = canonical(join(__dirname, 'worker-bin'))
const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH'
process.env[pathKey] = (process.env[pathKey] || '').split(delimiter).filter(entry => !entry || canonical(entry) !== ownBin).join(delimiter)
let command = target
let args = rest
if (/\.(cmd|bat)$/i.test(target)) {
  command = process.env.ComSpec || 'cmd.exe'
  args = ['/d', '/s', '/c', [target, ...rest].map(quote).join(' ')]
}
const child = spawn(command, args, { stdio: 'inherit', windowsHide: true })
child.on('error', error => { process.stderr.write(error.message + '\n'); process.exit(1) })
child.on('exit', (code, signal) => {
  if (code !== null) process.exit(code)
  if (signal) process.kill(process.pid, signal)
  process.exit(1)
})
`
const batchRun = (helper: string, target: string): string => `"${process.execPath}" "${helper}" run "${target}" %*`
const batchFail = (helper: string, message: string): string => `"${process.execPath}" "${helper}" fail "${message}"`

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return real(a) === real(b)
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; prompts specify commit identity and operator env vars would override what a worker sets.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/** True when a regular file starts with the dsh-superagent marker in its first two lines; a symbolic link, directory, or other non-regular file never counts as written by dsh-superagent. */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const head = (await readFile(file, 'utf8')).split('\n', 2).map(line => line.replace(/\r$/, ''))
  return [MARKER, ...LEGACY_MARKERS, `rem ${MARKER}`, ...LEGACY_MARKERS.map(marker => `rem ${marker}`)].some(marker => head.includes(marker))
}
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before exec so wrapper scripts resolving `gh` or `lark-cli` by name reach the real binary.
 */
export async function writeEnvironment(deployment: Deployment, blockedCommands: readonly string[]): Promise<void> {
  const { stateDir, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const shim = async (name: string, body: string): Promise<void> => {
    const file = shimName(name)
    const temporary = join(dir, `.${file}.${process.pid}.tmp`)
    if (WINDOWS) await writeFile(temporary, `@echo off\r\nrem ${MARKER}\r\n${body}\r\n`, { mode: 0o644 })
    else await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, file))
    kept.add(file)
  }
  const withoutShims = [
    `self=${shellQuote(dir)}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do [ "$entry" = "$self" ] || rest="${rest:+$rest:}$entry"; done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  if (WINDOWS) {
    const helper = workerShim(stateDir)
    await own(helper, SHIM_HELPER.replace('__MARKER__', MARKER), 0o644)
    if (deployment.kind === 'github') await shim('gh', batchRun(helper, deployment.github.cli))
    else await shim('gh', batchFail(helper, GH_LOCALGIT_UNAVAILABLE))
    await shim('lark-cli', feishu ? batchRun(helper, feishu.cli) : batchFail(helper, LARK_UNAVAILABLE))
    for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
      await shim(name, batchFail(helper, blockedMessage(name)))
    }
  } else {
    if (deployment.kind === 'github') await shim('gh', run(deployment.github.cli))
    else await shim('gh', fail(GH_LOCALGIT_UNAVAILABLE))
    await shim('lark-cli', feishu ? run(feishu.cli) : fail(LARK_UNAVAILABLE))
    for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
      await shim(name, fail(blockedMessage(name)))
    }
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
  const lfs = ['[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true']
  await own(workerGitConfig(stateDir), (deployment.kind === 'github'
    ? [
      MARKER,
      // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
      '[user]', '\tuseConfigOnly = true',
      '[credential]', '\thelper =',
      '[credential "https://github.com"]', `\thelper = ${gitQuote(credentialHelper(deployment.github.cli))}`,
      '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/',
      ...lfs,
    ]
    : [
      MARKER,
      // The localgit worker commits with the deployment's explicit identity; no GitHub helper or insteadOf rules are written.
      '[user]', '\tuseConfigOnly = true',
      `\tname = ${gitQuote(deployment.localGit.authorName)}`,
      `\temail = ${gitQuote(deployment.localGit.authorEmail)}`,
      ...lfs,
    ]).join('\n') + '\n')
}

/** Applies environment overrides and prepends worker shims to `process.env.PATH`, returning a restore callback. */
export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, env?: Record<string, string>): Promise<string> {
  const invocation = spawnInvocation(argv[0]!, argv.slice(1))
  const handle = subprocess.spawn({ argv: [invocation.program, ...invocation.args], cwd, graceMs: 2000, signal, ...env ? { env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const { exitCode } = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (exitCode === 0) return read(handle.collected.stdout)
  const ended = exitCode === null ? 'was stopped before it finished' : `exited with ${exitCode}`
  throw new CliError(read(handle.collected.stderr).trim() || `${argv.join(' ')} ${ended}`, undefined, exitCode ?? undefined)
}

/**
 * Verifies the worker git environment: the GitHub provider resolves its credential helper, while the localgit provider
 * reads the configured user name and email from the isolated worker gitconfig and has no GitHub credential helper.
 */
export async function verifyEnvironment(deployment: Deployment, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  if (deployment.kind === 'localgit') return verifyLocalGitEnvironment(deployment, subprocess, signal)
  const { github, stateDir } = deployment
  // `-z` separates fields with NUL and never quotes paths.
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', 'credential.https://github.com.helper'], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
  if (helpers.join('\0') !== [`file:${workerGitConfig(stateDir)}`, credentialHelper(github.cli), ''].join('\0')) throw new SetupError('gitTooOld')
}

async function verifyLocalGitEnvironment(deployment: LocalGitDeployment, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const { stateDir, localGit } = deployment
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  const fail = (output: string): never => { throw new SetupError('localGitEnvironmentFailed', { output }) }
  let name: string
  let email: string
  try {
    name = (await runAsWorker(subprocess, ['git', 'config', '--get', 'user.name'], stateDir, deadline)).trim()
    email = (await runAsWorker(subprocess, ['git', 'config', '--get', 'user.email'], stateDir, deadline)).trim()
  } catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
  if (name !== localGit.authorName || email !== localGit.authorEmail) {
    return fail(`git config reports user.name "${name}" and user.email "${email}"; the worker gitconfig should name "${localGit.authorName}" <${localGit.authorEmail}>`)
  }
  let helper: string
  try {
    helper = await runAsWorker(subprocess, ['git', 'config', '--get-all', 'credential.https://github.com.helper'], stateDir, deadline)
  } catch (error) {
    // git config --get-all exits with status 1 when no such key is configured, which is the expected localgit state.
    if (error instanceof CliError && error.exitCode === 1) helper = ''
    else return fail(error instanceof Error ? error.message : String(error))
  }
  if (helper.trim()) fail(`the worker gitconfig configures a GitHub credential helper (${helper.trim()}); the localgit provider must not`)
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const keys = ['git', 'config', '-z', '--show-scope', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  const scoped = output.split('\0')
  const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.join(', ')}, which the agent's git would also read; remove them.`)
}
