/** Structured startup and configuration errors with the settings location where the operator can fix them. */
import { fill } from './infra/text.ts'

export type SetupPlace = 'deployment' | 'github' | 'feishu' | 'localgit'
export const SETUP_PROBLEMS = {
  foreignFile: ['deployment', '{file} was not written by dsh-superagent; move it, or choose another state directory.'],
  gitTooOld: ['deployment', 'git does not read the github.com credential configuration dsh-superagent writes; dsh-superagent needs git 2.32 or later.'],
  environmentFailed: ['deployment', 'Preparing the agent environment failed.'],
  repositoryChanged: ['deployment', 'This state directory belongs to the {stored} repository provider, not {current}; use a new state directory when changing repositoryProvider, or switch back.'],
  localGitMissing: ['localgit', 'git does not run; the localgit repository provider needs git on PATH.'],
  localGitPathUnset: ['localgit', 'The localgit repository provider names no repository path.'],
  localGitPathInvalid: ['localgit', '{path} is not an absolute path; the localgit repository provider accepts only an absolute path to an existing local Git repository root.'],
  localGitPathMissing: ['localgit', '{path} does not exist or is not a directory.'],
  localGitRepositoryUnreadable: ['localgit', 'dsh-superagent cannot read the Git repository at {path}; check its ownership and ACL (dubious ownership) and its integrity.'],
  localGitNotWorkTree: ['localgit', '{path} is not the work tree of a normal Git repository; point path at the root of an ordinary non-bare local Git repository.'],
  localGitBareUnsupported: ['localgit', '{path} is a bare Git repository; the localgit repository provider supports only an ordinary non-bare local Git repository with a work tree.'],
  localGitNotRepositoryRoot: ['localgit', '{path} is not the root of its Git repository; point path at the repository root, not a subdirectory.'],
  localGitRemoteConfigured: ['localgit', '{path} has a configured git remote; the localgit repository provider runs without remotes. Remove the remote or use a dedicated local Git repository with no remotes.'],
  localGitBaseBranchInvalid: ['localgit', '{branch} is not a valid Git branch name.'],
  localGitBaseBranchMissing: ['localgit', 'The base branch {branch} does not exist in {path}; make its first commit or set baseBranch to an existing local branch.'],
  localGitReadOnly: ['localgit', 'The local Git repository at {path} is not writable by the current user.'],
  localGitAuthorInvalid: ['localgit', 'The localgit repository provider needs a non-empty commit author name and email without control characters.'],
  localGitEnvironmentFailed: ['localgit', 'Verifying the local Git worker environment failed; check the repository ownership and ACL if git reports dubious ownership.'],
  repositoryUnset: ['github', 'The GitHub Source names no repository.'],
  agentCliUnset: ['github', 'The agent GitHub CLI is not set.'],
  agentCliMissing: ['github', 'The agent GitHub CLI was not found.'],
  agentCliSignedOut: ['github', 'The agent GitHub CLI cannot read its account.'],
  agentCliNoAccount: ['github', 'The agent GitHub CLI did not report a GitHub account.'],
  repositoryUnreadable: ['github', '@{account} cannot read {repository}.'],
  repositoryUnreported: ['github', 'The agent GitHub CLI did not return {repository}.'],
  repositoryReadOnly: ['github', '@{account} cannot push to {repository}.'],
  feishuCliFailed: ['feishu', 'The bot lark-cli does not work.'],
  feishuNoApp: ['feishu', 'auth status of the bot lark-cli did not report the app.'],
  feishuBotNotReady: ['feishu', 'The bot identity of app {app} is {status}; configure the app secret with lark-cli.'],
  feishuUserIdentity: ['feishu', 'The bot lark-cli allows user identities (strict mode {mode}); give the bot its own lark-cli configuration in strict mode bot, as docs/006-deployment.md describes.'],
  feishuNoBot: ['feishu', 'The Feishu bot API did not return the bot\'s open_id.'],
} as const satisfies Record<string, readonly [SetupPlace, string]>
export type SetupCode = keyof typeof SETUP_PROBLEMS
export interface SetupProblem { place: SetupPlace; code: SetupCode; values: Record<string, string>; detail: string }

/**
 * Thrown by deployment and account verification checks when a required CLI, account, or repository check fails.
 * `Setup` records it for the management overview, and the HTTP layer returns `problem` so the panel can localize it.
 */
export class SetupError extends Error {
  readonly place: SetupPlace
  constructor(readonly code: SetupCode, readonly values: Record<string, string> = {}) {
    const [place, text] = SETUP_PROBLEMS[code]
    const sentence = fill(text, values)
    super(values.output ? `${sentence}\n${values.output}` : sentence)
    this.place = place
  }
  get problem(): SetupProblem { return { place: this.place, code: this.code, values: this.values, detail: this.message } }
}
