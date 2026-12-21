/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type DeliveryReport, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull, type Pull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import type { ProviderCapabilities } from '../../repository.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { canonicalJsonBytes, MAX_APPROVAL_ACTION_BYTES, type ApprovalClient } from '../approvals.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

/** The structured localgit delivery a worker reports; the host verifies it against the local repository before recording `ready`. */
export type { DeliveryReport } from '../../core/index.ts'
/**
 * Host-side verification of a localgit `ready` delivery. Returns the concrete problems (empty when verified); it reads the
 * local repository and the ticket worktree only and never records or changes anything.
 */
export type DeliveryVerifier = (ticket: Ticket, delivery: DeliveryReport, signal: AbortSignal) => Promise<readonly string[]>
/** Inputs of the read-only local Git delivery check: an argv-style runner (no shell), the repository root, its base branch, and the ticket. */
export interface LocalGitDeliveryCheck {
  ticket: Ticket
  delivery: DeliveryReport
  /** Absolute path of the ordinary local Git repository root. */
  repoPath: string
  /** The configured base branch the ticket worktrees start from. */
  baseBranch: string
  /** Runs one read-only git command without a shell, resolving with stdout; rejects with the command's diagnostics on failure. */
  run(argv: string[], signal: AbortSignal): Promise<string>
}
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** The process exit code a failed runner attached, whether as `CliError.exitCode` or an `execFile` error's numeric `code`. */
const exitCodeOf = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined
  for (const name of ['exitCode', 'code'] as const) {
    const value = (error as Record<string, unknown>)[name]
    if (typeof value === 'number') return value
  }
  return undefined
}
/**
 * Read-only verification of a localgit `ready` report: the reported branch is the ticket branch `agent/<execution.name>`, the
 * repository's `refs/heads/<branch>` resolves to the reported commit, the ticket worktree's HEAD is that commit with a clean
 * `git status --porcelain`, an explicit `base_branch` is the configured base branch, and an explicit `base_commit` is a
 * commit that is an ancestor of both the reported commit and the base branch. Independently of whether the delivery names
 * them, the reported commit is also compared with the configured base branch: it must have a merge-base with it, must not be
 * that merge-base (at least one new commit on the ticket branch), and its tree must differ from the merge-base tree
 * (`git diff --quiet` exits 1), so an empty commit or changes reverted back are not a delivery. Returns every problem found,
 * in a stable order; an empty array means the delivery is verified.
 */
export async function verifyLocalGitDelivery({ ticket, delivery, repoPath, baseBranch, run }: LocalGitDeliveryCheck, signal: AbortSignal): Promise<string[]> {
  const problems: string[] = []
  const git = async (cwd: string, args: string[]): Promise<string> => (await run(['git', '-C', cwd, ...args], signal)).trim()
  const name = ticket.execution?.name
  if (!name) problems.push('the ticket has no execution name, so it has no agent/<name> branch to verify')
  else if (delivery.branch !== `agent/${name}`) problems.push(`delivery.branch ${JSON.stringify(delivery.branch)} must be the ticket branch agent/${name}`)
  const commit = delivery.commit.toLowerCase()
  let actual: string | undefined
  try { actual = (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${delivery.branch}^{commit}`])).toLowerCase() }
  catch { problems.push(`the local repository ${repoPath} has no branch refs/heads/${delivery.branch}`) }
  if (actual !== undefined && actual !== commit) problems.push(`the local repository branch ${delivery.branch} resolves to ${actual}, not the reported commit ${commit}`)
  const worktree = ticket.execution?.directory
  if (!worktree) problems.push('the ticket has no worktree directory to verify')
  else {
    let head: string | undefined
    try { head = (await git(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).toLowerCase() }
    catch { problems.push(`the ticket worktree ${worktree} has no readable HEAD commit`) }
    if (head !== undefined && head !== commit) problems.push(`the ticket worktree HEAD is ${head}, not the reported commit ${commit}`)
    try {
      const status = await git(worktree, ['status', '--porcelain'])
      if (status) problems.push(`the ticket worktree has uncommitted or untracked changes: ${status.split('\n').slice(0, 5).join('; ')}`)
    } catch (error) { problems.push(`the ticket worktree status could not be read: ${reason(error)}`) }
  }
  if (delivery.base_branch !== undefined && delivery.base_branch !== baseBranch) {
    problems.push(`delivery.base_branch ${JSON.stringify(delivery.base_branch)} must be the configured base branch ${baseBranch}`)
  }
  if (delivery.base_commit !== undefined) {
    const baseCommit = delivery.base_commit.toLowerCase()
    let exists = false
    try { exists = (await git(repoPath, ['rev-parse', '--verify', '--quiet', `${baseCommit}^{commit}`])).toLowerCase() === baseCommit } catch { /* reported below */ }
    if (!exists) problems.push(`delivery.base_commit ${baseCommit} is not a commit in the local repository`)
    else {
      for (const [descendant, label] of [[commit, `the reported commit ${commit}`], [`refs/heads/${baseBranch}`, `the base branch ${baseBranch}`]] as const) {
        try { await git(repoPath, ['merge-base', '--is-ancestor', baseCommit, descendant]) }
        catch { problems.push(`delivery.base_commit ${baseCommit} is not an ancestor of ${label}`) }
      }
    }
  }
  // Net delivery against the configured base branch, also when the delivery omits base_branch and base_commit: the
  // ticket branch must be ahead of the merge-base with the base branch, and its tree must differ from that merge-base.
  const baseRef = `refs/heads/${baseBranch}`
  let mergeBase: string | undefined
  try { mergeBase = (await git(repoPath, ['merge-base', baseRef, commit])).toLowerCase() }
  catch (error) { problems.push(`the reported commit ${commit} has no merge-base with the configured base branch ${baseBranch}: ${reason(error)}`) }
  if (mergeBase !== undefined) {
    if (!mergeBase) problems.push(`could not determine the merge-base of the reported commit ${commit} and base branch ${baseBranch}`)
    else if (commit === mergeBase) {
      problems.push(`the reported commit ${commit} is the merge-base with base branch ${baseBranch}: the ticket branch has no new commit, so there is no delivery`)
    } else {
      try {
        // 0 means identical trees (an empty commit or changes reverted back), which is not a net delivery.
        await git(repoPath, ['diff', '--quiet', mergeBase, commit])
        problems.push(`the reported commit ${commit} has no net changes against base branch ${baseBranch} (merge-base ${mergeBase}); an empty commit or changes reverted back are not a delivery`)
      } catch (error) {
        // git diff --quiet exits 1 when the trees differ; any other non-zero code is a command error to report.
        const code = exitCodeOf(error)
        if (code !== 1) problems.push(`could not compare reported commit ${commit} with base branch ${baseBranch} (git diff --quiet exit code ${code === undefined ? 'unknown' : String(code)}): ${reason(error)}`)
      }
    }
  }
  return problems
}
export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** What the active repository provider enables: localgit drops pr_number/pull-claiming, keeps delivery verification. */
  readonly capabilities: ProviderCapabilities
  /** GitHub Source context whose pull-request rules govern claiming a reported PR; present only for the GitHub provider. */
  readonly github?: SourceContext
  /** Read-only host verification of a localgit `ready` delivery; required to record a localgit ready report. */
  readonly deliveryVerifier?: DeliveryVerifier
  /**
   * Turns a verified localgit delivery into the normalized value persisted on the ready report: lower-case full SHAs,
   * and provider facts the worker omitted (the configured base branch). Only called after verification passed.
   */
  readonly normalizeDelivery?: (delivery: DeliveryReport) => DeliveryReport
  /** Cooperative Local Session Bus approval client; present only for localgit + an enabled, configured localsession Source. */
  readonly approvals?: ApprovalClient
  sendReplies(): Promise<void>
}
/** Report fields shared by both provider schemas, in their historical order for GitHub. */
const REPORT_TAIL = {
  human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
  question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
  reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
}
const DeliverySchema = z.object({
  branch: z.string().min(1).describe('The ticket branch, exactly agent/<ticket execution name>.'),
  commit: z.string().regex(/^[0-9a-f]{40,64}$/i, 'commit must be a full 40-64 character hexadecimal commit SHA').describe('The full commit SHA of the delivered local branch head.'),
  base_branch: z.string().min(1).optional().describe('The configured base branch the ticket started from; the host verifies it when given.'),
  base_commit: z.string().regex(/^[0-9a-f]{40,64}$/i, 'base_commit must be a full 40-64 character hexadecimal commit SHA').optional().describe('The base commit the ticket started from; the host verifies it is an ancestor of the delivery and the base branch when given.'),
}).strict()
export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const capabilities = host.capabilities
  // Never read the GitHub context while constructing tools for the localgit profile: there is none to read.
  let login = 'the configured GitHub account'
  const github = capabilities.pullRequests ? host.github : undefined
  if (github?.deployment.kind === 'github') login = github.deployment.github.login
  const endMessage = capabilities.pullRequests ? 'Ticket ended (PR was closed or work finished); do not resume it' : 'Ticket ended (work finished); do not resume it'
  /** Records a validated report and queues its relay atomically; the caller verified any localgit delivery before reaching here. */
  const record = (args: { state: 'progress' | 'ready' | 'blocked' | 'failed' | 'dropped'; summary: string; human_action?: string | null | undefined
    question_for_trigger_id?: string | undefined; reply_to_trigger_id?: string | undefined; delivery?: DeliveryReport | undefined }, pull?: Pull) => host.store.atomic(() => {
    if (pull && github) {
      const refused = claimPull(github, ticketId, pull)
      if (refused) throw new Error(refused)
    }
    // Only a verified ready report carries a persisted delivery; a delivery sent with progress/blocked/etc. is ignored.
    const delivery = args.state === 'ready' ? args.delivery : undefined
    const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
      ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
      ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}), ...(delivery ? { delivery } : {}) }
    const updated = host.engine.report(ticketId, report)
    const relay = reportRelay(updated, report)
    if (relay) host.sessions.relay(relay.id, relay.text)
    const notification = relay ? 'orchestrator' : 'internal_only'
    return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
  })
  const reportTool = (): Tool => capabilities.pullRequests ? tool({
    name: 'orchestrator_report',
    description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
    schema: z.object({
      state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
      summary: z.string().min(1),
      human_action: REPORT_TAIL.human_action,
      question_for_trigger_id: REPORT_TAIL.question_for_trigger_id,
      pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
      reply_to_trigger_id: REPORT_TAIL.reply_to_trigger_id,
    }).strict(),
    execute: async (args, signal) => {
      const current = host.store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) throw new Error(endMessage)
      const pull = args.pr_number != null ? await readPull(github!, args.pr_number, signal) : undefined
      // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
      return record(args, pull)
    },
  }) : tool({
    name: 'orchestrator_report',
    description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say. A ready report must include delivery: the ticket branch, its full commit SHA, and optionally the base branch and base commit; the host verifies them in the local repository before a ready is recorded.',
    schema: z.object({
      state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
      summary: z.string().min(1),
      human_action: REPORT_TAIL.human_action,
      question_for_trigger_id: REPORT_TAIL.question_for_trigger_id,
      reply_to_trigger_id: REPORT_TAIL.reply_to_trigger_id,
      delivery: DeliverySchema.optional().describe('Required with state=ready: the local ticket branch, its full commit SHA, and optionally the base branch and base commit the host verifies.'),
    }).strict().refine(args => args.state !== 'ready' || args.delivery !== undefined,
      { message: 'ready requires delivery: the ticket branch, the full commit SHA, and optionally base_branch and base_commit', path: ['delivery'] }),
    execute: async (args, signal) => {
      const current = host.store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) throw new Error(endMessage)
      let verified: DeliveryReport | undefined
      if (args.state === 'ready') {
        const delivery = args.delivery as DeliveryReport | undefined
        if (!delivery) throw new Error('ready requires delivery: the ticket branch, the full commit SHA, and optionally base_branch and base_commit')
        if (!host.deliveryVerifier) throw new Error('ready needs the host local Git delivery verifier, which is not configured')
        // Verify before recording anything: a refused ready leaves the ticket as it was and never marks it completed.
        const problems = await host.deliveryVerifier(current, delivery, signal)
        if (problems.length) throw new Error(`Delivery not verified; ready was not recorded: ${problems.join('; ')}`)
        // Persist the verified delivery in normalized form: lower-case full SHAs and the configured base branch filled in.
        verified = host.normalizeDelivery ? host.normalizeDelivery(delivery) : {
          branch: delivery.branch, commit: delivery.commit.toLowerCase(),
          ...(delivery.base_branch !== undefined ? { base_branch: delivery.base_branch } : {}),
          ...(delivery.base_commit !== undefined ? { base_commit: delivery.base_commit.toLowerCase() } : {}),
        }
      }
      return record({ ...args, ...(verified ? { delivery: verified } : {}) })
    },
  })
  // Cooperative human approvals exist only when Runtime injects a client (localgit + enabled, configured localsession)
  // AND this ticket itself has a Local Session Bus channel; a Feishu/other-source ticket on the same Runtime gets none.
  const approvalTools: Tool[] = host.approvals && ticket.channels.some(channel => channel.source === 'localsession') ? [
    tool({
      name: 'orchestrator_request_approval',
      description: 'Request a cooperative human approval for one summarized action through this ticket\'s Local Session Bus approval queue, as the work section says. Use it for an irreversible or externally visible side-effect action that the ticket\'s Policy and authorization do not already cover. The host sends a stable approval id derived from this ticket, the summary and the canonical action, so repeating the same summary and action is idempotent (a retry after a timeout returns the same approval, or its current state once decided, instead of creating another pending one); changing the summary or action creates a different approval. Approval means a person agreed to that summarized action only; it is not a hard approval boundary: the host does not block tool calls that did not request approval, approval does not widen the ticket\'s scope or complete the ticket, and a rejected or expired approval must make you stop that action and report blocked (or dropped when nothing remains). While pending, continue other safe work instead of waiting; later call orchestrator_check_approval.',
      schema: z.object({
        summary: z.string().min(1).max(1000).describe('One concrete summary of the action a person is asked to approve; never include secrets or unrelated private content.'),
        action: z.record(z.string(), z.unknown()).optional().describe(`Optional bounded JSON object describing the action; its canonical JSON must be at most ${MAX_APPROVAL_ACTION_BYTES} UTF-8 bytes.`),
        ttl_seconds: z.number().int().positive().optional().describe('Optional approval lifetime in seconds; the Bus may cap it (default 24 hours, maximum 7 days).'),
      }).strict().superRefine((value, ctx) => {
        if (value.action !== undefined && canonicalJsonBytes(value.action) > MAX_APPROVAL_ACTION_BYTES) {
          ctx.addIssue({ code: 'custom', path: ['action'], message: `action must be at most ${MAX_APPROVAL_ACTION_BYTES} UTF-8 bytes as canonical JSON` })
        }
      }),
      execute: async (args, signal) => {
        if (!host.approvals) throw new Error('Local Session Bus approvals are unavailable for this ticket')
        return await host.approvals.request(ticket, { summary: args.summary, ...(args.action !== undefined ? { action: args.action } : {}),
          ...(args.ttl_seconds !== undefined ? { ttl_seconds: args.ttl_seconds } : {}) }, signal)
      },
    }),
    tool({
      name: 'orchestrator_check_approval',
      description: 'Check an approval requested with orchestrator_request_approval, by its approval_id. With wait_seconds above 0 it briefly polls while the approval is pending (about every 0.5 s, at most 30 seconds) and returns the current state when decided, expired/cancelled, or when the wait ends. approved means a person agreed to that summarized action only; rejected, expired or cancelled means stop that action and report blocked (or dropped when nothing remains), never treat it as approved. This is cooperative confirmation, not a hard approval boundary: the host does not block tool calls that did not request approval, and an approval never completes the ticket.',
      schema: z.object({
        approval_id: z.string().min(1).max(200).describe('The approval_id returned by orchestrator_request_approval.'),
        wait_seconds: z.number().int().min(0).max(30).optional().describe('Optional short poll in seconds (0-30, default 0): while pending, check about every 0.5 s until a terminal state or this many seconds pass.'),
      }).strict(),
      execute: async (args, signal) => {
        if (!host.approvals) throw new Error('Local Session Bus approvals are unavailable for this ticket')
        return await host.approvals.check(ticket, args.approval_id, args.wait_seconds ?? 0, signal)
      },
    }),
  ] : []
  return [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal), capabilities),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as <source>:<id>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as another issue or discussion, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as <source>:<id>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    reportTool(),
    ...approvalTools,
  ]
}
