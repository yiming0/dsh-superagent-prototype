/** Execution environment variables exposed to prepare commands and documented in worker Session instructions; never contains credentials. */
import { join } from 'node:path'
import type { Ticket, Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { localGitVariables } from '../localgit.ts'
import type { Settings } from '../policy.ts'
import type { Localized, VariableSpec } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'

/** Variables registered by the Executor; `ticket` entries are populated only when a ticket is present. */
export const EXECUTOR_VARIABLES: readonly (VariableSpec & { ticket?: true })[] = [
  { key: 'DSH_SUPERAGENT_DIR', ticket: true, description: { zh: '这个工单的执行目录；执行器 Session 在其中工作', en: 'This ticket\'s directory; the executor Session works in it' } },
  { key: 'DSH_SUPERAGENT_NAME', ticket: true, description: { zh: '工单的短名，也是执行目录的名字', en: 'The ticket\'s short name, also its directory\'s name' } },
  { key: 'DSH_SUPERAGENT_TICKET', ticket: true, description: { zh: '工单 id', en: 'The ticket id' } },
  { key: 'DSH_SUPERAGENT_BLOCKED_COMMANDS', description: { zh: '这个执行环境禁止调用的命令，以空格分隔；不要运行它们', en: 'Commands blocked in this execution environment, separated by spaces; never run them' } },
]
/** Variables registered by the localgit repository provider; GitHub deployments declare none of them. */
export const LOCALGIT_VARIABLES: readonly VariableSpec[] = [
  { key: 'DSH_SUPERAGENT_LOCALGIT_REPO', description: { zh: 'localgit 仓库根的绝对路径；工单 worktree 从这个本地仓库的 base 分支创建', en: 'Absolute path of the local Git repository root; ticket worktrees are created from its base branch' } },
  { key: 'DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH', description: { zh: 'localgit 配置的基础分支；工单 worktree 从它开始，由人来合并，不由智能体更新', en: 'The configured base branch of the local Git repository; ticket worktrees start from it, and a person merges into it, never an agent' } },
  { key: 'DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME', description: { zh: '工单提交使用的作者名', en: 'Author name ticket commits use' } },
  { key: 'DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL', description: { zh: '工单提交使用的作者邮箱', en: 'Author email ticket commits use' } },
]
export interface Variable { key: string; value: string; description: Localized; owner: string }

export const executionRoot = (settings: Settings, stateDir: string): string => settings.executor.directory || join(stateDir, 'work')

/**
 * Lists all declared variables grouped by owner; `enabled` is false for Sources that are currently switched off.
 * The localgit provider declares its four variables; a GitHub deployment declares none of them.
 */
export function declaredVariables(sources: SourceRegistry, deployment?: Deployment, settings?: Settings): { owner: string; enabled: boolean; variables: readonly VariableSpec[] }[] {
  const on = new Set(sources.environments(settings).map(item => item.kind.kind))
  return [{ owner: 'executor', enabled: true, variables: EXECUTOR_VARIABLES },
    ...deployment?.kind === 'localgit' ? [{ owner: 'localgit', enabled: true, variables: LOCALGIT_VARIABLES }] : [],
    ...sources.declarations().map(({ kind, variables }) => ({ owner: kind, enabled: on.has(kind), variables }))]
}

export function environmentOf(input: { deployment: Deployment; sources: SourceRegistry; settings: Settings; ticket?: { id: string; name: string; directory: string }; trigger?: Trigger }): Variable[] {
  const { deployment, sources, settings, ticket, trigger } = input
  const executor: Record<string, string> = { DSH_SUPERAGENT_BLOCKED_COMMANDS: settings.executor.blockedCommands.join(' '), ...ticket ? { DSH_SUPERAGENT_DIR: ticket.directory, DSH_SUPERAGENT_NAME: ticket.name, DSH_SUPERAGENT_TICKET: ticket.id } : {} }
  const result: Variable[] = EXECUTOR_VARIABLES.filter(spec => !spec.ticket || ticket).map(spec => ({ key: spec.key, value: executor[spec.key] ?? '', description: spec.description, owner: 'executor' }))
  if (deployment.kind === 'localgit') {
    const values = localGitVariables(deployment.localGit)
    for (const spec of LOCALGIT_VARIABLES) result.push({ key: spec.key, value: values[spec.key] ?? '', description: spec.description, owner: 'localgit' })
  }
  for (const { kind, environment, config } of sources.environments(settings)) {
    const values = environment.values({ deployment, config, ...trigger ? { trigger } : {} })
    for (const spec of environment.variables) result.push({ key: spec.key, value: values[spec.key] ?? '', description: spec.description, owner: kind.kind })
  }
  return result
}

/** Combines a ticket's fixed directory, name, and origin trigger with the deployment's current settings. */
export function ticketEnvironment(input: { deployment: Deployment; sources: SourceRegistry; settings: Settings; ticket: Ticket; trigger?: Trigger }) {
  const { ticket, trigger, ...rest } = input
  const values = { id: ticket.id, name: ticket.execution?.name ?? '', directory: ticket.execution?.directory ?? '' }
  return environmentOf({ ...rest, ticket: values, ...trigger ? { trigger } : {} })
}
export function environmentLines(variables: Variable[]): string {
  return variables.map(variable => `- ${variable.key} = ${JSON.stringify(variable.value)}: ${variable.description.en}.`).join('\n')
}
