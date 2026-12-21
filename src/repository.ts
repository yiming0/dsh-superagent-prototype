/**
 * Repository provider contracts shared by the deployment configuration, Setup, the worker environment, and the Runtime.
 * A deployment runs either the GitHub provider (the default) or the localgit provider, an ordinary local Git
 * repository with a work tree and no remotes.
 */
import type { Volatile } from '@deepseek-ai/cordis'

/** The Git delivery backends a deployment may choose; a message Source named `localsession` is not a provider. */
export type RepositoryKind = 'github' | 'localgit'
/** Configuration of the localgit provider: an existing ordinary (non-bare) local Git repository root, with an explicit base branch and commit identity. */
export interface LocalGitConfig {
  /** An existing ordinary (non-bare) local Git repository root as an absolute local path; never a URL or a bare repository. */
  readonly path: string
  /** An existing local branch of that repository that ticket worktrees start from; never inferred from `main` or `master`. */
  readonly baseBranch: string
  /** The commit author name workers use; required, without control characters. */
  readonly authorName: string
  /** The commit author email workers use; required, without control characters. */
  readonly authorEmail: string
}
/** The deployment-level choice of repository provider; `github` is the default and keeps the previous behavior. */
export type RepositoryConfig =
  | { readonly kind: 'github' }
  | ({ readonly kind: 'localgit' } & LocalGitConfig)
/** What the active repository provider enables; the localgit provider supports none of the GitHub-only surfaces. */
export interface ProviderCapabilities {
  /** `orchestrator_report.pr_number` and pull request binding. */
  readonly pullRequests: boolean
  /** `orchestrator_read github/...` and the GitHub skill. */
  readonly githubResources: boolean
  /** Repository file and directory reads of `orchestrator_eval_read`. */
  readonly evalRepositoryReads: boolean
  /** The worker `gh` shim and the GitHub credential helper. */
  readonly githubShims: boolean
}
/** The capabilities of a repository provider kind; GitHub keeps every capability, localgit none. */
export const capabilitiesOf = (kind: RepositoryKind): ProviderCapabilities =>
  kind === 'github'
    ? { pullRequests: true, githubResources: true, evalRepositoryReads: true, githubShims: true }
    : { pullRequests: false, githubResources: false, evalRepositoryReads: false, githubShims: false }
/** A Feishu bot resolved by Setup; independent of the repository provider. */
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }
/** The machine limits and Feishu bot every resolved deployment carries. */
export interface DeploymentBase {
  readonly stateDir: string
  readonly promptMaxChars: Volatile<number>
  readonly admissionContextMaxPages: Volatile<number>
  readonly admissionContextTimeoutMs: Volatile<number>
  readonly feishu?: FeishuBot
}
/** A deployment resolved by the GitHub provider; only this variant has a repository and a GitHub account. */
export interface GithubDeployment extends DeploymentBase {
  readonly kind: 'github'
  /** The configured repository as canonical `owner/name`. */
  readonly repository: string
  readonly github: { cli: string; login: string; noreply: string }
}
/** A deployment resolved by the localgit provider; it deliberately has no `repository` or `github` fields. */
export interface LocalGitDeployment extends DeploymentBase {
  readonly kind: 'localgit'
  readonly localGit: LocalGitConfig & { readonly canonicalPath: string }
}
/** The resolved deployment, discriminated by the active repository provider kind. */
export type Deployment = GithubDeployment | LocalGitDeployment
