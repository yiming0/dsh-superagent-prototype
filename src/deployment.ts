/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { ABSOLUTE_PATH, isAbsolutePath, WINDOWS } from './infra/platform.ts'
import type { FeishuBot, GithubDeployment, RepositoryConfig } from './repository.ts'
import { SetupError } from './setup.ts'

export type { Deployment, DeploymentBase, FeishuBot, GithubDeployment, LocalGitConfig, LocalGitDeployment, ProviderCapabilities,
  RepositoryConfig, RepositoryKind } from './repository.ts'
export { capabilitiesOf } from './repository.ts'
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(ABSOLUTE_PATH).description(`${description} Absolute path.`)
const RepositoryProviderSchema = s.object({
  kind: s.union([s.const('github'), s.const('localgit')]).default('github'),
  path: s.string().default('').description('For localgit: absolute path of an existing ordinary (non-bare) local Git repository root without remotes.'),
  baseBranch: s.string().default('').description('For localgit: existing local branch that ticket worktrees start from.'),
  authorName: s.string().default('').description('For localgit: commit author name for workers.'),
  authorEmail: s.string().default('').description('For localgit: commit author email for workers.'),
}).default({ kind: 'github' }).description('Repository provider: github (default) or localgit (an ordinary local Git repository with no remote).')
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  // Not volatile: changing the provider or its repository remounts the plugin and requires a fresh stateDir.
  repositoryProvider: RepositoryProviderSchema,
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  repositoryProvider: RepositoryConfig
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, repositoryProvider } = config
  // Keep the GitHub provider's machine value minimal; localgit keeps its repository root, base branch, and commit identity.
  const provider: RepositoryConfig = repositoryProvider.kind === 'github' ? { kind: 'github' }
    : { kind: 'localgit', path: repositoryProvider.path, baseBranch: repositoryProvider.baseBranch, authorName: repositoryProvider.authorName, authorEmail: repositoryProvider.authorEmail }
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, repositoryProvider: provider }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape) }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (/[\\/]/.test(name) && !isAbsolutePath(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const extensions = WINDOWS && !extname(name) ? [...new Set((process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(extension => extension.toLowerCase()))] : ['']
  const directories = isAbsolutePath(name) ? [''] : path.split(delimiter).map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(dir => isAbsolutePath(dir) && !(exclude && sameDirectory(dir, exclude)))
  for (const dir of directories) {
    for (const extension of extensions) {
      const candidate = dir ? join(dir, `${name}${extension}`) : `${name}${extension}`
      try {
        if (!statSync(candidate).isFile()) continue
        if (!WINDOWS) accessSync(candidate, constants.X_OK)
        return candidate
      } catch { /* Not an executable file here; try the next candidate. */ }
    }
  }
  throw new Error(`${name} is not an executable file${isAbsolutePath(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[], env?: Record<string, string>) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return (argv, env = {}) => runAsWorker(subprocess, argv, cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), { PATH: path, ...env })
}

/**
 * Environment overrides for a read-only localgit validation probe. Every ambient GIT_* variable is tombstoned:
 * DSH's subprocess layer merges explicit entries over its scrubbed parent environment, and an explicit `undefined`
 * removes the inherited entry (`SubprocessSpawnSpec.env`; the local provider's `childEnv` does this case-insensitively
 * on Windows). A host started from a git hook or `git rebase --exec` therefore cannot make the probe validate another
 * repository, work tree, index, object store, or configuration. Git also gets an empty global configuration and no
 * system configuration, so a polluted GIT_CONFIG_GLOBAL/GIT_CONFIG_COUNT or operator config cannot add remotes or
 * change repository format checks. This uses no shell and works on Windows and POSIX alike.
 */
export function gitProbeEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const overrides: Record<string, string | undefined> = {}
  for (const name of new Set([...GIT_LOCATION, 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
    'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
    ...Object.keys(env).filter(name => /^GIT_/i.test(name))])) overrides[name] = undefined
  return { ...overrides, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: WINDOWS ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '',
    GIT_OPTIONAL_LOCKS: '0' }
}

/**
 * Startup probe for the localgit repository provider: like `workerProbe`, but every invocation runs git with
 * {@link gitProbeEnvironment}, so inherited GIT_* variables of the host process never steer validation.
 */
export function localGitProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  const isolated = gitProbeEnvironment()
  // The runtime object carries `undefined` tombstones (SubprocessSpawnSpec.env accepts NodeJS.ProcessEnv); runAsWorker's
  // env parameter is typed as strings only because its GitHub and Feishu callers pass strings.
  return argv => runAsWorker(subprocess, argv, cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    { ...isolated, PATH: path } as Record<string, string>)
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<GithubDeployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { stateDir: machine.stateDir, promptMaxChars: machine.promptMaxChars, admissionContextMaxPages: machine.admissionContextMaxPages,
    admissionContextTimeoutMs: machine.admissionContextTimeoutMs, kind: 'github', repository,
    github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe([cli, ...args], { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' }).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
