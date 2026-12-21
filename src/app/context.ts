/** Built-in prompt sections, role policies, and transcript projections for orchestrator and worker Sessions. */
import { bundledSkills, promptFile } from './skill-files.ts'
import type { RepositoryKind } from '../repository.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
export { textPage } from './cards.ts'

/** The prompt package a deployment reads: one per repository provider; `github` keeps the historical files and keys. */
export type PromptProfile = RepositoryKind
/** Built-in host-delivery and tool-usage rules shared by all Sessions; a team may override them (`builtInParts`). */
export const sharedPrompt = promptFile('shared')
export const masterPrompt = promptFile('orchestrator')
export const workerPrompt = promptFile('worker')
/** Built-in policy sections referenced by role prompts; a team may override them. */
export const guides: Readonly<Record<string, string>> = Object.fromEntries(['subscriptions', 'replies', 'dispatch', 'work']
  .map(name => [name, promptFile(name)]))
/** Bundled Source skills registered by dsh-superagent; a team may override their text. */
export const sourceSkills: Readonly<Record<'feishu' | 'github', string>> = { feishu: bundledSkills.feishu.content, github: bundledSkills.github.content }
export const cliNotes = promptFile('cli')
/** Default text for the team-editable prompt sections (communication, ticket scope, and PR delivery). */
export const teamDefaults = {
  communication: promptFile('team/communication'), scope: promptFile('team/scope'), delivery: promptFile('team/delivery'),
}

export const mainAdmissionPolicy = promptFile('admission')

const handoff = { shared: promptFile('handoff'), orchestrator: promptFile('handoff-orchestrator'), worker: promptFile('handoff-worker') }
export const handoffPolicy = (role: 'orchestrator' | 'worker'): string => `${handoff.shared}\n${handoff[role]}`

export const autoMergeThreshold = (lines: number): string => `it changes fewer than ${lines} lines (additions plus deletions);`

/** A built-in prompt file of `profile`: the localgit package lives under `prompts/localgit/`, GitHub keeps the shared root files. */
export const profilePrompt = (profile: PromptProfile, name: string): string => promptFile(profile === 'localgit' ? `localgit/${name}` : name)
/** Default text for the team-editable sections of `profile`; the GitHub defaults stay the original three files. */
export const profileTeamDefaults = (profile: PromptProfile): { communication: string; scope: string; delivery: string } => profile === 'github'
  ? teamDefaults
  : { communication: promptFile('localgit/team/communication'), scope: promptFile('localgit/team/scope'), delivery: promptFile('localgit/team/delivery') }
/** CLI notes of the localgit package: local Git instructions and the Feishu lark-cli notes, with no GitHub `gh` instructions. */
export const localGitCliNotes = promptFile('localgit/cli')
/**
 * The bundled Feishu skill text for the localgit profile: the shared skill body with its one GitHub issue/PR sentence
 * neutralized, so a localgit worker is not told to open an Issue or PR. The GitHub profile keeps the bundled text as is.
 */
export const localGitFeishuSkill = sourceSkills.feishu.replace('when creating a related issue or PR', 'when referring to it in a reply or report')

/** Retains message content while omitting streamed chunks, usage accounting, and reasoning blocks. */
export function transcriptEntry(event: SessionEvent) {
  if (event.type !== 'user/message' && event.type !== 'tool/result' && event.type !== 'assistant/message') return undefined
  const message = event.type === 'user/message' ? event.data : event.data.message
  return { type: event.type, message: { role: message.role, content: message.content.filter(block => block.type !== 'reasoning') } }
}
