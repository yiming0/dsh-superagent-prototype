/**
 * The localgit repository provider: read-only validation of an ordinary local Git repository root,
 * the provider's execution variables, and the state directory's repository-kind marker.
 * Nothing here clones, creates worktrees, or changes the repository; ticket preparation does that later.
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Store } from './app/store.ts'
import type { Machine } from './deployment.ts'
import { isAbsolutePath } from './infra/platform.ts'
import { KV } from './kv.ts'
import type { LocalGitConfig, LocalGitDeployment, RepositoryKind } from './repository.ts'
import { SetupError } from './setup.ts'

/** Runs argv without a shell; a failing command rejects with its stderr summary (and, for git, an exit code). */
export interface LocalGitProbe {
  run(argv: string[], options?: { signal?: AbortSignal }): Promise<string>
}

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** The exit status a probe attaches to a failed command, when it has one. */
const exitCodeOf = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object' || !('exitCode' in error)) return undefined
  const code = (error as { exitCode?: unknown }).exitCode
  return typeof code === 'number' ? code : undefined
}
/** Canonical absolute spelling of a path, falling back to `resolve` when realpath cannot read it. */
const canonicalPath = (path: string): string => { try { return realpathSync.native(path) } catch { return resolve(path) } }

/** Validates the configured commit identity: both values are trimmed, non-empty, free of control characters, and the email has a basic shape. */
export function localGitIdentity(config: Pick<LocalGitConfig, 'authorName' | 'authorEmail'>): { authorName: string; authorEmail: string } {
  // Reject control characters before trimming so a trailing newline or NUL can never reach the git configuration.
  if (/[\u0000-\u001f\u007f]/.test(config.authorName) || /[\u0000-\u001f\u007f]/.test(config.authorEmail)) throw new SetupError('localGitAuthorInvalid')
  const authorName = config.authorName.trim()
  const authorEmail = config.authorEmail.trim()
  const valid = authorName.length > 0 && authorEmail.length > 0
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authorEmail)
  if (!valid) throw new SetupError('localGitAuthorInvalid')
  return { authorName, authorEmail }
}

/** The four localgit execution variables; the values are local repository facts, never secrets. */
export function localGitVariables(localGit: LocalGitConfig & { readonly canonicalPath?: string }): Record<string, string> {
  return {
    DSH_SUPERAGENT_LOCALGIT_REPO: localGit.canonicalPath ?? localGit.path,
    DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH: localGit.baseBranch,
    DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME: localGit.authorName,
    DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL: localGit.authorEmail,
  }
}

/**
 * Read-only validation of the localgit provider: the path must be an existing ordinary (non-bare) local Git repository root
 * with no remotes, an existing base branch, a writable work tree and git directory, and an explicit commit identity.
 * Fails with a `localGit*` SetupError naming the first check that did not pass; never changes the repository or the working tree.
 */
export async function resolveLocalGit(machine: Machine, config: LocalGitConfig, probe: LocalGitProbe): Promise<LocalGitDeployment> {
  if (!config.path.trim()) throw new SetupError('localGitPathUnset')
  if (!isAbsolutePath(config.path)) throw new SetupError('localGitPathInvalid', { path: config.path })
  let canonical: string
  try {
    canonical = realpathSync.native(config.path)
    if (!statSync(canonical).isDirectory()) throw new Error('not a directory')
  } catch { throw new SetupError('localGitPathMissing', { path: config.path }) }
  try { await probe.run(['git', '--version']) }
  catch (error) { throw new SetupError('localGitMissing', { output: reason(error) }) }
  const git = (args: string[]): Promise<string> => probe.run(['git', '-C', canonical, ...args])
  const unreadable = (error: unknown): never => { throw new SetupError('localGitRepositoryUnreadable', { path: canonical, output: reason(error) }) }
  // A bare repository reports `false` for --is-inside-work-tree, so distinguish it from a non-work-tree location before refusing.
  let inside: string
  try { inside = (await git(['rev-parse', '--is-inside-work-tree'])).trim() }
  catch (error) { return unreadable(error) }
  let bare: string
  try { bare = (await git(['rev-parse', '--is-bare-repository'])).trim() }
  catch (error) { return unreadable(error) }
  if (bare === 'true') throw new SetupError('localGitBareUnsupported', { path: canonical })
  if (inside !== 'true') throw new SetupError('localGitNotWorkTree', { path: canonical })
  let top: string
  try { top = (await git(['rev-parse', '--show-toplevel'])).trim() }
  catch (error) { return unreadable(error) }
  if (canonicalPath(top) !== canonical) throw new SetupError('localGitNotRepositoryRoot', { path: canonical })
  try {
    // --local reads the repository's own configuration only: remote.* entries in the operator's global config or in inherited -c overrides are not this repository's remotes.
    const remotes = await git(['config', '--local', '--get-regexp', '^remote\\..*\\.(url|pushurl)$'])
    if (remotes.trim()) throw new SetupError('localGitRemoteConfigured', { path: canonical })
  } catch (error) {
    if (error instanceof SetupError) throw error
    // git config --get-regexp exits with status 1 when no key matches: that is the expected result.
    if (exitCodeOf(error) !== 1) return unreadable(error)
  }
  try { await git(['check-ref-format', '--branch', config.baseBranch]) }
  catch { throw new SetupError('localGitBaseBranchInvalid', { branch: config.baseBranch }) }
  try { await git(['rev-parse', '--verify', '--quiet', `refs/heads/${config.baseBranch}^{commit}`]) }
  catch { throw new SetupError('localGitBaseBranchMissing', { branch: config.baseBranch, path: canonical }) }
  let gitDir: string
  try { gitDir = canonicalPath((await git(['rev-parse', '--absolute-git-dir'])).trim()) }
  catch (error) { return unreadable(error) }
  try {
    accessSync(canonical, constants.R_OK | constants.W_OK | constants.X_OK)
    accessSync(gitDir, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch { throw new SetupError('localGitReadOnly', { path: canonical }) }
  const { authorName, authorEmail } = localGitIdentity(config)
  return { stateDir: machine.stateDir, promptMaxChars: machine.promptMaxChars, admissionContextMaxPages: machine.admissionContextMaxPages,
    admissionContextTimeoutMs: machine.admissionContextTimeoutMs, kind: 'localgit',
    localGit: { path: canonical, canonicalPath: canonical, baseBranch: config.baseBranch, authorName, authorEmail } }
}

/**
 * Runtime startup: decides whether this state directory may run `kind` and records the provider marker before the main
 * Session id is written. A database created before the marker existed belongs to GitHub when it has a main Session;
 * a fresh database (no marker and no main Session) accepts the configured kind.
 * @throws SetupError('repositoryChanged') when the state directory belongs to another repository provider.
 */
export function claimRepositoryKind(store: Pick<Store, 'get' | 'set'>, kind: RepositoryKind): void {
  const stored = store.get(KV.runtime.repositoryKind)
  const hadMaster = store.get(KV.runtime.masterId) !== undefined
  if (stored !== undefined) {
    if (stored !== kind) throw new SetupError('repositoryChanged', { stored, current: kind })
    return
  }
  if (hadMaster && kind !== 'github') throw new SetupError('repositoryChanged', { stored: 'github', current: kind })
  store.set(KV.runtime.repositoryKind, kind)
}
