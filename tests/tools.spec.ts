/** Session tool registration, role-scoped resource reads, and routing/settings tool contracts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { TICKET_STATES } from '../src/app/cards.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { UserError, key, type Ticket } from '../src/core/index.ts'
import { verifyLocalGitDelivery } from '../src/app/tools/executor.ts'
import { KV } from '../src/kv.ts'
import { readResource, RESOURCES, type ResourceHost } from '../src/app/resources.ts'
import { Store } from '../src/app/store.ts'
import { capabilitiesOf } from '../src/repository.ts'
import { deliveryFooter, deliveryView } from '../src/app/notices.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { IM_WORDS, NOTE_WORDS, wordCount } from '../src/infra/text.ts'
import { resultReplyText } from '../src/app/tools/main.ts'
import { LocalSessionConfigSchema, localsessionTrigger, type BusMessage } from '../src/sources/localsession.ts'
import { derivedApprovalId } from '../src/app/approvals.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { gitEnv } from './fixtures/git.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ')
const read = (resource: string, page: { offset?: number; limit?: number } = {}) =>
  h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, ...page })

it('reads the lists, a ticket, a decision, the settings, the prompts and the models as resources', async () => {
  const { ticket, trigger } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.acceptedTicket(feishu('2', '@bot 再修一个'))
  const tickets = await read('tickets', { limit: 1 })
  expect(tickets).toEqual({ items: [expect.objectContaining({ ticket_id: expect.any(String), state: 'working' })], next_offset: 1 })
  expect(await read('tickets', { offset: 1 })).toMatchObject({ items: [expect.objectContaining({ ticket_id: ticket.id })], next_offset: null })
  const triggers = await read('triggers') as { items: { trigger_id: string }[] }
  expect(triggers.items.map(item => item.trigger_id)).toEqual([expect.any(String), trigger.id])
  expect(await read('threads')).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ tickets: [ticket.id] })]) })
  const decisions = await read('decisions') as { items: { decision_id: string; read: string }[] }
  const accepted = expect.objectContaining({ kind: 'accept', ticket_id: ticket.id, trigger_ids: [trigger.id], read: expect.stringMatching(/^decision\//) })
  expect(decisions.items).toContainEqual(accepted)
  expect(await read(decisions.items.at(-1)!.read)).toMatchObject({ kind: 'accept', ticket_id: ticket.id, mandate: { strength: 'explicit' } })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, state: 'working', directory: ticket.execution!.directory,
    trigger_id: trigger.id, assignments: { items: [expect.objectContaining({ state: 'running' })] }, assignment: `ticket/${ticket.id}/assignment` })
  // The settings name each block's revision and hold the small blocks; a block reads whole by the name a save takes.
  const settings = await read('settings')
  expect(settings).toMatchObject({ eval: { value: { mode: 'auto' } }, policy: { revision: expect.any(Number), allowed: { feishu: 1, github: 1 }, read: 'settings/policy' },
    pause: { value: { paused: false } }, sources: expect.arrayContaining([expect.objectContaining({ id: 'github', read: 'settings/source:github' })]) })
  expect(JSON.stringify(settings)).not.toContain('ou_alice')
  for (const block of ['policy', 'eval', 'executor', 'pause', 'source:github']) {
    const page = await read(`settings/${block}`) as { text: string }
    expect(JSON.parse(page.text)).toEqual({ block, revision: h.runtime.store.blockRevision(block as 'policy'), value: h.runtime.settings.block(block).value })
  }
  expect(JSON.parse((await read('settings/policy') as { text: string }).text).value.sources.feishu.allowed).toEqual([{ id: 'ou_alice', name: 'Alice' }])
  await expect(read('settings/source:retired')).rejects.toThrow('Unknown settings block')
  const skills = { built_in: ['dsh-superagent-feishu', 'dsh-superagent-github'], team: [] }
  expect(await read('prompts')).toMatchObject({ revision: 0, read: 'prompts/0', skills, items: [expect.objectContaining({ revision: 0 })], next_offset: null })
  const models = [{ id: 'm1', name: 'One' }, { id: 'm2', name: 'Two' }]
  const catalog = { default: { provider: 'p', model: 'm1' }, groups: [{ id: 'p', name: 'Provider', models }], failures: [] }
  Object.assign(h.controller, { modelCatalog: vi.fn(async () => catalog) })
  expect(await read('models')).toMatchObject({ providers: [{ id: 'p', count: 2, read: 'models/p' }], roles: expect.any(Object) })
  expect(await read('models/p', { limit: 1 })).toEqual({ items: [models[0]], next_offset: 1 })
  await expect(read('ticket')).rejects.toThrow('Unknown context resource')
  // A list page holds at most 50 items, the prompt history too.
  const config = h.runtime.prompts.current().config
  for (let revision = 0; revision < 51; revision++) h.runtime.prompts.save({ ...config, scope: `Scope ${revision}.` }, revision, 'panel')
  expect(await read('prompts', { limit: 8000 })).toMatchObject({ items: expect.objectContaining({ length: 50 }), next_offset: 50 })
})

it('lists in prompts the built-in parts whose text changed since the team overrode them, and the built-in parts in prompts/defaults', async () => {
  const read = (resource: string, offset = 0) => h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, offset, limit: 8000 })
  expect(await read('prompts')).not.toHaveProperty('default_changed')
  // An override edited from the built-in text of an earlier version.
  h.runtime.prompts.save({ ...defaultPrompts(), overrides: { 'runtime/dispatch': { text: '## dispatch\nOurs.', base: 'earlier' } } }, 0, 'panel')
  expect(await read('prompts')).toMatchObject({ default_changed: ['runtime/dispatch'] })
  // A text page at a time, which the whole text joins.
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read('prompts/defaults', offset) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  const defaults = JSON.parse(text) as { parts: Record<string, string> }
  expect(defaults.parts).toEqual(Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text])))
})

it('saves with the prompt save tool an override without its base, refuses a part no version has, and drops a removed one read back', async () => {
  const save = (overrides: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save',
    { config: { ...defaultPrompts(), overrides }, baseRevision: h.runtime.prompts.current().revision })
  await expect(save({ constructor: { text: 'x' } })).rejects.toThrow(new UserError('unknownPromptPart', { part: 'constructor' }))
  await save({ 'runtime/dispatch': { text: '## dispatch\nOurs.' } })
  const dispatch = { text: '## dispatch\nOurs.', base: builtInBase(builtInParts()['runtime/dispatch'].text) }
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The saved version overrides a part this version no longer has: saving back the configuration as read drops it.
  const { revision } = h.runtime.prompts.current(), read = { ...defaultPrompts(), overrides: { 'runtime/dispatch': dispatch,
    'runtime/retired': { text: 'Old.', base: 'b' } } }
  h.runtime.store.set(KV.prompts.version(revision + 1), { revision: revision + 1, previousRevision: revision, savedAt: '', source: 'panel', config: read })
  h.runtime.store.set(KV.prompts.revision, revision + 1)
  await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config: read, baseRevision: revision + 1 })
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The tool describes the overrides once, in its schema.
  const tool = h.tools.get(h.runtime.masterId)!.get('orchestrator_prompts_save') as unknown as { description: string }
  expect(tool.description).not.toContain('overrides')
})

it('keeps the main Session\'s resources from an Executor Session, which lists only its own', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  for (const resource of ['tickets', 'triggers', 'threads', 'decisions', 'settings', 'prompts', 'models']) {
    await expect(h.runTool(sessionId, 'orchestrator_read', { resource })).rejects.toThrow('belongs to the main Session')
  }
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}` })).toMatchObject({ ticket_id: ticket.id })
  type Registered = { description: string; parameters: { properties: { resource: { description: string } } } }
  const registered = h.tools.get(sessionId)!.get('orchestrator_read') as unknown as Registered
  const offered = registered.description + registered.parameters.properties.resource.description
  for (const { name, executor } of RESOURCES) expect(offered.includes(`${name}:`), name).toBe(!!executor)
  expect(offered).not.toMatch(/preview/i)
})

it('answers every routing tool in one shape: the decision it recorded, why, and the ticket card', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const card = expect.objectContaining({ ticket_id: ticket.id })
  const run = (name: string, args: unknown) => h.runTool(h.runtime.masterId, name, args)
  const route = async (item: Record<string, unknown>) => ((await run('orchestrator_route', { decisions: [item] })).results as unknown[])[0]
  const other = feishu('3', '@bot 顺便看看这个')
  h.runtime.receive(other); await h.runtime.idle()
  expect(await route({ kind: 'attach', ticket_id: ticket.id, trigger_id: other.id })).toEqual({ trigger_id: other.id, kind: 'attach',
    reason: expect.any(String), ticket: card })
  const status = await run('orchestrator_ticket_request_status', { ticket_id: ticket.id })
  expect(status).toEqual({ reason: 'The worker is not waiting; nothing was sent', ticket: card })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'The build broke.' })
  expect(await run('orchestrator_ticket_retry', { ticket_id: ticket.id })).toEqual({ reason: 'Started a new assignment', ticket: card })
  const chatter = feishu('4', '@bot 谢谢')
  h.runtime.receive(chatter); await h.runtime.idle()
  expect(await route({ kind: 'ignore', trigger_id: chatter.id, reason: 'thanks' })).toEqual({ trigger_id: chatter.id, kind: 'ignore', decision: 'ignore',
    reason: 'thanks' })
  // A stop needs the person's stop message, which the gate judges; the ticket keeps the reason given.
  await expect(run('orchestrator_route', { decisions: [{ kind: 'stop', ticket_id: ticket.id, reason: 'Not needed after all' }] })).rejects.toThrow()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  const request = feishu('5', '@bot 不用修了')
  h.runtime.receive(request); await h.runtime.idle()
  const stopped = await route({ kind: 'stop', ticket_id: ticket.id, trigger_id: request.id, reason: 'Not needed after all' }) as { ticket: { state: string } }
  const ended = expect.objectContaining({ by: 'human', reason: 'Not needed after all' })
  expect(stopped).toEqual({ trigger_id: request.id, kind: 'stop', decision: 'stop', reason: 'Not needed after all',
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'stopped', ended }) })
  expect(TICKET_STATES).toContain(stopped.ticket.state)
})

it('routes several triggers in one call, in order, and answers a refused or failed item without undoing the others', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('2', '@bot 谢谢'), request = feishu('3', '@bot 另一个问题'), other = feishu('4', '@bot 顺便看看这个'), more = feishu('6', '@bot 还有这个')
  for (const trigger of [thanks, request, other, more]) h.runtime.receive(trigger)
  await h.runtime.idle()
  // One attach fails unexpectedly, as a busy database would.
  const attach = h.runtime.engine.attach.bind(h.runtime.engine)
  vi.spyOn(h.runtime.engine, 'attach').mockImplementation((ticketId, triggerId, note) => {
    if (triggerId === more.id) throw new Error('database is locked')
    return attach(ticketId, triggerId, note)
  })
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    // A stop without its ticket is refused, alone.
    { kind: 'stop', trigger_id: request.id },
    { kind: 'accept', trigger_id: request.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' },
    { kind: 'attach', trigger_id: other.id, ticket_id: 'no-such-ticket' },
    { kind: 'attach', trigger_id: more.id, ticket_id: ticket.id },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: request.id, kind: 'stop', refused: 'stop needs ticket_id' },
    expect.objectContaining({ trigger_id: request.id, kind: 'accept', decision: 'accept', ticket: expect.objectContaining({ title: 'Other' }) }),
    { trigger_id: other.id, kind: 'attach', refused: 'Unknown ticket' },
    // An unexpected failure recorded nothing, which the item may be sent again for.
    { trigger_id: more.id, kind: 'attach', refused: 'Not recorded: database is locked; retry this item' },
  ])
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
})

it('refuses alone an item that lacks a field its kind needs or breaks a field\'s limit, naming the field, and ignores unused fields', async () => {
  const triggers = ['2', '3', '4', '5', '6'].map(id => feishu(id, `@bot 请求 ${id}`))
  for (const trigger of triggers) h.runtime.receive(trigger)
  await h.runtime.idle()
  const [a, b, c, d, e] = triggers.map(trigger => trigger.id) as [string, string, string, string, string]
  const accept = { kind: 'accept', title: 'Fix', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: a },
    { ...accept, trigger_id: b, worktree_name: 'one-two-three-four-five' },
    { ...accept, trigger_id: c, worktree_name: 'fix-c', note: words(NOTE_WORDS + 1) },
    { ...accept, trigger_id: d, worktree_name: 'fix-d', title: '' },
    // Fields of another kind, null or not, are left unread.
    { kind: 'ignore', trigger_id: e, reason: 'chat', ticket_id: null, title: null, note: null },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: a, kind: 'accept', refused: 'accept needs worktree_name' },
    { trigger_id: b, kind: 'accept', refused: expect.stringMatching(/^worktree_name: /) },
    { trigger_id: c, kind: 'accept', refused: expect.stringMatching(new RegExp(`^note: .*${NOTE_WORDS} words`)) },
    { trigger_id: d, kind: 'accept', refused: 'accept needs title' },
    { trigger_id: e, kind: 'ignore', decision: 'ignore', reason: 'chat' },
  ])
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('decides a candidate\'s batch with its card\'s trigger: a second accept keeps the first, and no other decision contradicts it', async () => {
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  h.runtime.receive(first); h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accept = { kind: 'accept', worktree_name: 'retitle', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: first.id, title: 'Retitle' },
    { ...accept, trigger_id: second.id, title: 'Another title' },
    { kind: 'ignore', trigger_id: second.id, reason: 'chat' },
  ] }) as { results: { ticket?: { ticket_id: string } }[] }
  const ticketId = results[0]!.ticket!.ticket_id
  expect(results).toEqual([
    expect.objectContaining({ trigger_id: first.id, decision: 'accept' }),
    expect.objectContaining({ trigger_id: second.id, decision: 'accept', reason: `Already accepted as ${ticketId}; title and acknowledgement unchanged` }),
    { trigger_id: second.id, kind: 'ignore', refused: `Decided in this call with ${first.id}, whose Decision took its batch` },
  ])
  expect(h.runtime.store.tickets.get(ticketId)!.title).toBe('Retitle')
})

it('states each routing field\'s limit in its description, which the schema leaves to the item\'s check', () => {
  type Schema = { parameters: { properties: { decisions: { items: { properties: Record<string, { description?: string }> } } } } }
  const fields = (h.tools.get(h.runtime.masterId)!.get('orchestrator_route') as unknown as Schema).parameters.properties.decisions.items.properties
  const limits: Record<string, string[]> = { title: ['200 characters'], worktree_name: ['kebab-case', '32 characters'],
    acknowledgement: [`${IM_WORDS} words`], note: [`${NOTE_WORDS} words`, 'Never add implementation instructions'], reason: ['500 characters'] }
  for (const [field, phrases] of Object.entries(limits)) for (const phrase of phrases) expect(fields[field]!.description, field).toContain(phrase)
})

it('stops one follow-up for each ticket it reached, in one call', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('3', '@bot 另一件事'))
  // The second ticket follows the first's thread too, so a person's stop there reaches both.
  h.runtime.engine.bindThread(two.ticket.id, { source: 'feishu', id: `${CHAT}:om_1` }, false)
  const stop = feishu('7', '都先停一下', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(stop); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'stop', trigger_id: stop.id, ticket_id: one.ticket.id }, { kind: 'stop', trigger_id: stop.id, ticket_id: two.ticket.id }] }) as
    { results: Record<string, unknown>[] }
  expect(results.map(result => result.decision)).toEqual(['stop', 'stop'])
  expect([one, two].map(item => h.runtime.store.tickets.get(item.ticket.id)!.ended?.outcome)).toEqual(['stopped', 'stopped'])
})

it('ignores a proactive candidate from its card beside other decisions, marked so, and leaves accepting one to an assessment', async () => {
  const chat = feishu('2', '中午吃什么', { mentions: [] }), thanks = feishu('3', '@bot 谢谢'), proposal = feishu('4', '把标题改短一点', { mentions: [] })
  for (const trigger of [chat, thanks, proposal]) h.runtime.receive(trigger)
  await h.runtime.pump(); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: chat.id, reason: 'Lunch chat.' },
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    { kind: 'accept', trigger_id: proposal.id, title: 'Shorter title', worktree_name: 'short-title', acknowledgement: '收到。' },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: chat.id, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; Lunch chat.' },
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: proposal.id, kind: 'accept', refused: expect.stringContaining('assess proactive candidates with orchestrator_eval') },
  ])
})

it('returns where a reply stands: sent, or dropped when its conversation can no longer receive it', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  const reply = (text: string) => h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text })
  expect(await reply('修好了。')).toEqual({ status: 'sent' })
  vi.mocked(Commands.prototype.lark).mockRejectedValue(new CliError('the message was withdrawn', 230011))
  expect(await reply('修好了，请看 PR。')).toEqual({ status: 'dropped' })
})

it('checks an acknowledgement against the IM word limit, not a character count', async () => {
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accept = (acknowledgement: string) => h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-regression', acknowledgement })
  await expect(accept(words(IM_WORDS + 1))).rejects.toThrow(`at most ${IM_WORDS} words`)
  expect(await accept(words(IM_WORDS))).toMatchObject({ decision: 'accept', ticket: { title: 'Fix' } })
})

it('saves a settings block by name, a Source\'s block with the Source\'s id', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const github = { config: h.runtime.store.settings().sources.github!.config, revision: h.runtime.store.blockRevision('source:github') }
  const off = { enabled: false, config: github.config }
  await expect(save({ block: 'source', value: off, revision: github.revision })).rejects.toThrow('source names the Source')
  await expect(save({ block: 'source:github', value: off, revision: github.revision })).rejects.toThrow()
  expect(await save({ block: 'source', source: 'github', value: off, revision: github.revision })).toMatchObject({ saved: true })
  expect(h.runtime.store.settings().sources.github?.enabled).toBe(false)
  expect(await save({ block: 'pause', value: { paused: true }, revision: 0 })).toEqual({ paused: true })
})

it('previews a prompt configuration without saving it, and saves one only against the revision it edits', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', args)
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  const preview = await save({ config, preview: true }) as { previews: { role: string; read: string }[] }
  expect(preview.previews.map(item => item.role)).toEqual(['orchestrator', 'worker'])
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read(preview.previews[1]!.read, { offset, limit: 8000 }) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  expect(text).toContain('## Ticket scope\nFinish what was asked.')
  expect(h.runtime.prompts.current().revision).toBe(0)
  await expect(save({ config })).rejects.toThrow('baseRevision')
  expect(await save({ config, baseRevision: 0 })).toMatchObject({ revision: 1 })
})

it('releases the tools it registered for a Session once its agent is disposed, and leaves the other Sessions\' tools', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const worker = `worker-${ticket.id}`
  expect(h.tools.get(worker)!.size).toBeGreaterThan(0)
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect([h.tools.get(worker)!.size, h.tools.get(h.runtime.masterId)!.size > 0]).toEqual([0, true])
  // Releasing again, as at shutdown, finds nothing left of it.
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect(h.tools.get(worker)!.size).toBe(0)
})

it('reads a thread by the key cards show: its label, tickets, latest decisions and triggers, newest first, also for its own worker', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const key = `feishu:${CHAT}:om_1`
  const threads = await read('threads') as { items: { thread: string; label: string; read: string }[] }
  expect(threads.items[0]).toMatchObject({ thread: key, label: '@bot 修一下回归', read: `thread/${key}` })
  const thread = await read(`thread/${key}`)
  expect(thread).toMatchObject({ thread: key, label: '@bot 修一下回归', tickets: [expect.objectContaining({ ticket_id: ticket.id })],
    decisions: [expect.objectContaining({ kind: 'accept', ticket_id: ticket.id })], items: [expect.objectContaining({ trigger_id: trigger.id, read: `trigger/${trigger.id}` })],
    next_offset: null })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `thread/${key}` })).toMatchObject({ thread: key })
  const elsewhere = feishu('5', '@bot 别的事', { chat_id: 'oc_other' })
  h.runtime.store.triggers.save(elsewhere)
  h.runtime.store.threads.save({ key: `feishu:oc_other:om_5`, ref: { source: 'feishu', id: 'oc_other:om_5' }, createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} })
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: 'thread/feishu:oc_other:om_5' })).rejects.toThrow('Unknown or inaccessible thread')
})

it('reads a ticket with the ids it is tied to, its reports by assignment, and its assignments and inputs a page at a time, each by the name its line gives or by its id', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const stored = h.runtime.store.tickets.get(ticket.id)!
  const at = (n: number) => `2026-10-05T00:${String(n).padStart(2, '0')}:00.000Z`
  const report = (n: number) => ({ state: 'progress' as const, summary: `Report ${n}: ${'checked the config and the build. '.repeat(46)}`.slice(0, 1500), at: at(n) })
  const assignments = [1, 2, 3, 4, 5, 6, 7].map(n => ({ ...stored.assignments[0]!, id: `a${n}`, state: n < 7 ? 'ended' as const : 'running' as const, report: report(n), createdAt: at(n) }))
  const inputs = Array.from({ length: 24 }, (_, n) => n === 23 ? { id: 'text:long', kind: 'text' as const, text: `Note: ${'check the margin on mobile as well. '.repeat(4)}`, at: at(n) }
    : n % 2 ? { id: `text:${n}`, kind: 'text' as const, text: `Note ${n}: check the margin.`, at: at(n) }
    : { id: `trigger:${n}`, kind: 'trigger' as const, triggerId: `trigger-${n}`, at: at(n) })
  h.runtime.store.tickets.save({ ...stored, assignments, inputs: [...stored.inputs, ...inputs] })
  type Page = { items: { read?: string; report: { read: string } }[]; next_resource?: string; next_offset?: number }
  const details = await read(`ticket/${ticket.id}`) as { inputs: Page; assignments: Page }
  expect(details).toMatchObject({ trigger_id: ticket.origin.triggerId, decision_id: ticket.decisionId, threads: [{ thread: `feishu:${CHAT}:om_1` }],
    inputs: { next_resource: `ticket/${ticket.id}/inputs`, next_offset: 10 }, assignments: { next_resource: `ticket/${ticket.id}/assignments`, next_offset: 3 } })
  expect([details.inputs.items.length, details.assignments.items.length]).toEqual([10, 3])
  // The earlier assignments read on, so a worker reaches every report it continues from.
  const earlier = await read(details.assignments.next_resource!, { offset: details.assignments.next_offset! }) as Page
  expect([earlier.items.map(item => (item as { id?: string }).id), earlier.next_offset]).toEqual([['a4', 'a3', 'a2'], 6])
  expect(await read(details.assignments.next_resource!, { offset: 6 })).toEqual({ next_offset: null,
    items: [expect.objectContaining({ id: 'a1', report: expect.objectContaining({ read: `ticket/${ticket.id}/report/a1` }) })] })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}/report/a1` })).toMatchObject({ text: report(1).summary })
  expect(JSON.stringify(details).length).toBeLessThan(3000)
  const page = await read(details.inputs.items[0]!.read!) as { text: string }
  expect(page.text).toContain('check the margin on mobile as well.')
  // An Input also reads by the id it has on the ticket.
  expect(await read(`ticket/${ticket.id}/input/text:long`)).toMatchObject({ text: page.text })
  expect(await read(`ticket/${ticket.id}/inputs`, { offset: 20 })).toMatchObject({ items: expect.objectContaining({ length: 4 }), next_offset: null })
  expect(await read(details.assignments.items[0]!.report.read)).toMatchObject({ text: report(7).summary.slice(0, 4000) })
  vi.mocked(h.controller.inspect).mockResolvedValueOnce({ events: [{ type: 'assistant/message', data: { message: { role: 'assistant',
    content: [{ type: 'text', text: `I fixed the margin. ${'Details. '.repeat(20)}` }] } } }] } as never)
  const transcript = JSON.parse((await read(`ticket/${ticket.id}/transcript`) as { text: string }).text) as { preview: string; read: string }
  expect(transcript).toMatchObject({ preview: expect.stringMatching(/^I fixed the margin\./), read: `ticket/${ticket.id}/message/0` })
  expect(transcript.preview.length).toBeLessThanOrEqual(80)
})

it('reads a trigger once with the message it replies to and the messages around it on its thread, without the CI runs', async () => {
  const at = (minute: number) => `2026-10-06T00:0${minute}:00.000Z`
  const message = (id: string, minute: number, overrides: Record<string, unknown> = {}) => ({ ...feishu(id, `message ${id}`, { root_id: 'om_root', ...overrides }), at: at(minute) })
  const ci = (id: string, minute: number) => ({ ...message(id, minute), source: 'github', human: false, text: '{"check":"build"}', meta: { ci: true } })
  const asked = message('asked', 1), replying = message('reply', 3, { parent_id: 'om_asked' })
  for (const item of [message('root', 0, { root_id: undefined }), asked, ci('ci-1', 2), replying, ci('ci-2', 4), message('later', 5)]) h.runtime.store.triggers.save(item)
  const page = await read(`trigger/${replying.id}`)
  expect(page).toMatchObject({ trigger_id: replying.id, replied_to: { trigger_id: asked.id, read: `trigger/${asked.id}` },
    around: { before: { trigger_id: asked.id }, after: { trigger_id: feishu('later', '').id } }, text: 'message reply' })
  // The page holds the text once, and no pointer to itself.
  expect(page).not.toHaveProperty('preview')
  expect(page).not.toHaveProperty('read')
})

const relaysOf = (kind: string) => h.relays(h.runtime.masterId).filter(item => item.kind === kind)
const notices = () => h.agents.get(h.runtime.masterId)!.inject.mock.calls
  .map(([message]) => JSON.parse(message.content.map(block => block.type === 'text' ? block.text : '').join('')) as Record<string, unknown>)

it('shows a candidate with its thread\'s tickets open first, the tickets it reached, those its text names, and a short next step', async () => {
  const first = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const a = first.ticket
  // Requests on its thread reach its worker, which hands back what is not its own; the main Session then routes them.
  const handBack = async (id: string) => {
    await h.runTool(first.sessionId, 'orchestrator_trigger_handback', { trigger_id: id, reason: 'Another change.' })
    await h.runtime.pump(); await h.runtime.idle()
  }
  const second = feishu('2', '@bot 另一个问题', { root_id: 'om_1' })
  h.runtime.receive(second); await h.runtime.idle()
  await handBack(second.id)
  const b = (await h.route({ kind: 'accept', trigger_id: second.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' })).ticket as
    { ticket_id: string }
  h.runtime.engine.stopTicket(b.ticket_id)
  // A follow-up reaches the live ticket without an Eval; handed back, its candidate shows where it went.
  const more = feishu('3', '@bot 还有按钮', { root_id: 'om_1' })
  h.runtime.receive(more); await h.runtime.idle()
  await handBack(more.id)
  const followup = relaysOf('candidate').at(-1)!
  expect((followup.related_tickets as { ticket_id: string }[]).map(card => card.ticket_id)).toEqual([a.id, b.ticket_id])
  expect(followup).toMatchObject({ tickets_total: 2, delivered_to: [a.id], thread: `feishu:${CHAT}:om_1` })
  expect(String(followup.next_action).length).toBeLessThanOrEqual(100)
  // A message elsewhere that names a pull request reads the tickets that follow it.
  const thread = { key: 'github:123', ref: { source: 'github', id: '123' }, createdAt: '', subscriptions: [a.id], correlated: [], pending: [], meta: {} }
  h.runtime.store.threads.save(thread)
  h.runtime.receive(feishu('4', '@bot 看看 #123 的进展')); await h.runtime.idle()
  expect(relaysOf('candidate').at(-1)).toMatchObject({ related_tickets: [], tickets_total: 0, referenced_tickets: [{ ticket_id: a.id }] })
})

it('relays a worker\'s report with its ticket card and the start of its summary, and a question with the card alone', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Needs a decision.', human_action: 'Desktop too?' })
  await h.runtime.idle()
  expect(relaysOf('worker_attention').at(-1)).toEqual({ kind: 'worker_attention', state: 'progress', read: `ticket/${ticket.id}/result`,
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'person/answer', attention: expect.objectContaining({ question: 'Desktop too?' }) }) })
  const summary = 'Done. ' + 'Evidence. '.repeat(100)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary, human_action: null })
  await h.runtime.idle()
  const report = relaysOf('worker_report').at(-1)!
  expect(report).toMatchObject({ ticket: { ticket_id: ticket.id, title: ticket.title }, trigger_id: trigger.id, state: 'ready', chars: summary.length,
    read: `ticket/${ticket.id}/result` })
  expect(String(report.summary)).toBe(summary.slice(0, 600))
  expect(report.ticket).not.toHaveProperty('preview')
  // The end of the ticket, which the ready report brought, comes with its card.
  expect(notices().at(-1)).toMatchObject({ ticket_ended: { ticket_id: ticket.id, state: 'completed' } })
})

it('tells the main Session of the settings, prompts, requeues and unsubscriptions others made, never of its own', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const evaluation = h.runtime.store.settings().eval
  await h.runtime.settings.save('eval', { ...evaluation, mode: 'observe' }, h.runtime.store.blockRevision('eval'), 'panel')
  await h.runtime.idle()
  expect(notices().at(-1)).toEqual({ settings_saved: 'eval', changed: ['eval.mode'], read: 'settings/eval' })
  const before = notices().length
  expect(await save({ block: 'eval', value: { ...evaluation, mode: 'auto' }, revision: h.runtime.store.blockRevision('eval') })).not.toHaveProperty('context_delivery')
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config, baseRevision: 0 })).not.toHaveProperty('context_delivery')
  await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('5', '@bot 谢谢')
  h.runtime.receive(thanks); await h.runtime.idle()
  await h.route({ kind: 'ignore', trigger_id: thanks.id, reason: 'thanks' })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_trigger_requeue', { trigger_id: thanks.id })).toEqual({ queued: true })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_thread_unsubscribe', { thread: `feishu:${CHAT}:om_1` })).toEqual({ removed: true, thread: `feishu:${CHAT}:om_1` })
  await h.runtime.idle()
  expect(notices().slice(before).filter(notice => !('ticket_ended' in notice))).toEqual([])
})

it('answers a policy sync with the counts and what changed, not the whole list', async () => {
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_bob', name: 'Bob' }], has_more: false })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_policy_sync', { source: 'feishu' })).toEqual({ source: 'feishu', allowed: 2, added: ['Bob'], removed: [] })
})

it('shows an Executor Session no id it cannot read: no Decision, no other ticket, no Trigger its ticket did not reach', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const another = feishu('2', '@bot 再修一个', { root_id: 'om_1' })
  h.runtime.receive(another); await h.runtime.idle()
  await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: another.id, reason: 'Another fix.' })
  const other = await h.acceptedTicket(another)
  const worker = (resource: string) => h.runTool(sessionId, 'orchestrator_read', { resource })
  const thread = await worker(`thread/feishu:${CHAT}:om_1`)
  expect(thread).not.toHaveProperty('tickets')
  expect(thread).not.toHaveProperty('decisions')
  for (const page of [thread, await worker(`ticket/${ticket.id}`), await worker(`trigger/${trigger.id}`)]) {
    const shown = JSON.stringify(page)
    expect(shown).not.toContain(ticket.decisionId)
    expect(shown).not.toContain(other.ticket.id)
  }
  expect(await read(`thread/feishu:${CHAT}:om_1`)).toMatchObject({ tickets: expect.arrayContaining([expect.objectContaining({ ticket_id: other.ticket.id })]),
    decisions: expect.arrayContaining([expect.objectContaining({ decision_id: ticket.decisionId })]) })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ decision_id: ticket.decisionId })
})

it('marks the threads a worker follows for context apart from those a Source bound its ticket to', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '12' }, true)
  await h.runTool(sessionId, 'orchestrator_thread_follow', { thread: 'github:9', reason: 'The Issue it fixes.' })
  const { threads } = await read(`ticket/${ticket.id}`) as { threads: { thread: string }[] }
  expect(threads).toEqual(expect.arrayContaining([{ thread: `feishu:${CHAT}:om_1` }, { thread: 'github:12', bound: true }, { thread: 'github:9', context: true }]))
  expect(threads).toHaveLength(3)
})

it('gives a worker the other messages of the request its ticket was accepted from, in its first message and on its ticket', async () => {
  // Pause while receiving two messages so they are evaluated as a single batch.
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  await h.runtime.receive(first); await h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: second.id, title: 'Retitle', worktree_name: 'retitle', acknowledgement: '收到。' })
  await h.runtime.idle()
  const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
  const other = ticket.origin.triggerIds.find(id => id !== ticket.origin.triggerId)!
  expect(ticket.origin.triggerIds).toHaveLength(2)
  const message = h.relays(`worker-${ticket.id}`)[0]!
  expect(message.batch).toEqual([expect.objectContaining({ trigger_id: other, preview: expect.any(String), read: `trigger/${other}` })])
  const page = await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `ticket/${ticket.id}` })
  expect(page).toMatchObject({ batch: [{ trigger_id: other, read: `trigger/${other}` }] })
  expect(await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `trigger/${other}` })).toMatchObject({ trigger_id: other })
})

describe('localgit profile', () => {
  it('narrows prompts, resources, eval reads, environment and HTTP views to localgit without touching the GitHub API', async () => {
    const h = await startRuntime(undefined, { localGit: true })
    try {
      expect(h.runtime.repositoryKind).toBe('localgit')
      expect(h.runtime.prompts.profile).toBe('localgit')
      // HTTP state: a provider-discriminated accounts view, with the legacy GitHub fields null rather than a bogus @agent.
      const state = await h.api('GET', 'state') as { body: Record<string, unknown> }
      expect(state.body).toMatchObject({ setup: { accounts: { repository: null, agent: null, provider: { kind: 'localgit', baseBranch: 'main',
        author: { name: 'Alice', email: 'alice@example.com' } } } } })
      expect((state.body.setup as { accounts: { provider: { path: string } } }).accounts.provider.path).toEqual(expect.any(String))
      // HTTP prompts: the localgit defaults, parts and built-in skills.
      const prompts = (await h.api('GET', 'prompts') as { body: Record<string, unknown> }).body
      expect(prompts.defaults).toEqual(defaultPrompts('localgit'))
      expect(prompts.current).toMatchObject({ profile: 'localgit', config: defaultPrompts('localgit') })
      expect(prompts.builtin).toEqual(['feishu'])
      expect((prompts.parts as { key: string }[]).map(part => part.key)).not.toContain('skill/github')
      expect((prompts.parts as { key: string }[]).map(part => part.key)).toContain('runtime/worker')
      // Settings environment: the four localgit variables under their provider, and no GitHub variables.
      const settings = (await h.api('GET', 'settings') as unknown as { body: { environment: { variables: { owner: string; variables: { key: string }[] }[] } } }).body
      const declarations = settings.environment.variables.flatMap(group => group.variables.map(variable => [variable.key, group.owner] as const))
      const env = Object.fromEntries(declarations) as Record<string, string>
      expect(env.DSH_SUPERAGENT_LOCALGIT_REPO).toBe('localgit')
      expect(env.DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH).toBe('localgit')
      expect(env.DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME).toBe('localgit')
      expect(env.DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL).toBe('localgit')
      expect(Object.keys(env).filter(key => key.startsWith('DSH_SUPERAGENT_GITHUB'))).toEqual([])
      // Prompts and skills: the localgit package, Feishu with lark-cli notes only, no GitHub skill or wording.
      const preview = h.runtime.prompts.preview(h.runtime.prompts.current().config)
      expect(Object.keys(preview.skills)).toEqual(['feishu'])
      expect(preview.skills.feishu).toContain('lark-cli')
      expect(preview.skills.feishu).not.toMatch(/\bgh\b|pull request|issue or PR/i)
      expect(preview.worker).toContain('DSH_SUPERAGENT_LOCALGIT_REPO = ')
      expect(preview.worker).not.toMatch(/DSH_SUPERAGENT_GITHUB/i)
      expect(preview.orchestrator).not.toMatch(/github|\bgh\b|\bPR\b|pull request/i)
      // Main tools: no GitHub originals, no repository eval reads, no policy sync without a syncable Source.
      const master = h.tools.get(h.runtime.masterId)!
      expect(master.has('orchestrator_policy_sync')).toBe(false)
      expect(JSON.stringify(master.get('orchestrator_read')!.parameters)).not.toContain('github/')
      const evalRead = master.get('orchestrator_eval_read')!.parameters as { properties: { resource: { enum: string[] }; path?: unknown } }
      expect(evalRead.properties.resource.enum).toEqual(['message', 'root', 'parent', 'thread', 'image'])
      expect(evalRead.properties.path).toBeUndefined()
      const api = vi.spyOn(Commands.prototype, 'api')
      await expect(h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'github/issues/1' })).rejects.toThrow(/localgit|GitHub/)
      await expect(h.runTool(h.runtime.masterId, 'orchestrator_eval_read', { trigger_id: 't', resource: 'file', path: 'src/a.ts' })).rejects.toThrow()
      expect(api).not.toHaveBeenCalled()
      api.mockRestore()
      // Prompt resources: localgit defaults/parts and only the Feishu built-in skill.
      let defaultsText = '', defaultsOffset: number | null = 0
      while (defaultsOffset !== null) {
        const page = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'prompts/defaults', offset: defaultsOffset, limit: 8000 }) as { text: string; next_offset: number | null }
        defaultsText += page.text; defaultsOffset = page.next_offset
      }
      const defaults = JSON.parse(defaultsText) as { config: unknown; parts: Record<string, string> }
      expect(defaultsText).not.toMatch(/github|\bgh\b/i)
      expect(defaults.config).toEqual(defaultPrompts('localgit'))
      expect(Object.keys(defaults.parts)).not.toContain('skill/github')
      expect((await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'prompts' })).skills)
        .toEqual({ built_in: ['dsh-superagent-feishu'], team: [] })
    } finally { await h.stop() }
  })

  it('reports localgit delivery through the host read-only Git verifier, refusing a ready that fails it', async () => {
    const h = await startRuntime(undefined, { localGit: true })
    try {
      const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
      const ticketEnvironment = h.runtime.ticketEnvironment(ticket)
      expect(Object.fromEntries(ticketEnvironment.map(variable => [variable.key, variable.value]))).toMatchObject({
        DSH_SUPERAGENT_LOCALGIT_REPO: expect.any(String), DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH: 'main',
        DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME: 'Alice', DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL: 'alice@example.com',
        DSH_SUPERAGENT_DIR: ticket.execution!.directory })
      expect(ticketEnvironment.some(variable => variable.key.startsWith('DSH_SUPERAGENT_GITHUB'))).toBe(false)
      const worker = h.tools.get(sessionId)!
      // Without an enabled, configured localsession Source there is no approval client and neither approval tool exists.
      expect(worker.has('orchestrator_request_approval')).toBe(false)
      expect(worker.has('orchestrator_check_approval')).toBe(false)
      const reportSchema = JSON.stringify(worker.get('orchestrator_report')!.parameters)
      expect(reportSchema).not.toContain('pr_number')
      expect(reportSchema).toContain('delivery')
      const ended = () => h.runtime.store.tickets.get(ticket.id)!.ended
      // pr_number is not part of the localgit schema: strict parsing refuses it.
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'x', pr_number: 42 })).rejects.toThrow()
      // ready without a delivery, or with a branch that is not the ticket branch, is refused and records nothing.
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done' })).rejects.toThrow(/ready requires delivery/)
      expect(ended()).toBeUndefined()
      const commit = 'a'.repeat(40), base = 'b'.repeat(40)
      const repo = h.runtime.deployment.kind === 'localgit' ? h.runtime.deployment.localGit.canonicalPath : ''
      const worktree = ticket.execution!.directory, branch = `agent/${ticket.execution!.name}`
      const delivery = { branch, commit, base_branch: 'main', base_commit: base }
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery: { ...delivery, branch: 'agent/other' } }))
        .rejects.toThrow(/agent\/other|agent\//)
      expect(ended()).toBeUndefined()
      // Simulate the delivered local branch, worktree HEAD, clean status and base ancestry.
      h.answers[`git -C ${repo} rev-parse --verify --quiet refs/heads/${branch}^{commit}`] = `${commit}\n`
      h.answers[`git -C ${worktree} rev-parse --verify --quiet HEAD^{commit}`] = `${commit}\n`
      h.answers[`git -C ${worktree} status --porcelain`] = ''
      h.answers[`git -C ${repo} rev-parse --verify --quiet ${base}^{commit}`] = `${base}\n`
      h.answers[`git -C ${repo} merge-base --is-ancestor ${base} ${commit}`] = ''
      h.answers[`git -C ${repo} merge-base --is-ancestor ${base} refs/heads/main`] = ''
      // The configured base branch shares `base` as merge-base with the delivery, and the trees differ (git diff --quiet exits 1).
      h.answers[`git -C ${repo} merge-base refs/heads/main ${commit}`] = `${base}\n`
      h.answers[`git -C ${repo} diff --quiet ${base} ${commit}`] = new Error('exit 1')
      // An explicit base_branch that is not the configured base fails verification.
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery: { ...delivery, base_branch: 'trunk' } }))
        .rejects.toThrow(/base_branch/)
      expect(ended()).toBeUndefined()
      // A base_commit that does not resolve to a commit in the repository fails verification.
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery: { ...delivery, base_commit: 'e'.repeat(40) } }))
        .rejects.toThrow(/not a commit/)
      expect(ended()).toBeUndefined()
      // A dirty worktree fails verification.
      h.answers[`git -C ${worktree} status --porcelain`] = ' M src/a.ts\n'
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery })).rejects.toThrow(/uncommitted|untracked/)
      expect(ended()).toBeUndefined()
      h.answers[`git -C ${worktree} status --porcelain`] = ''
      // A base_commit that is not an ancestor of the delivery fails verification.
      h.answers[`git -C ${repo} merge-base --is-ancestor ${base} ${commit}`] = new Error('exit 1')
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery })).rejects.toThrow(/not an ancestor/)
      expect(ended()).toBeUndefined()
      h.answers[`git -C ${repo} merge-base --is-ancestor ${base} ${commit}`] = ''
      // Zero delivery: the reported commit is itself the merge-base with the configured base branch.
      h.answers[`git -C ${repo} merge-base refs/heads/main ${commit}`] = `${commit}\n`
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery })).rejects.toThrow(/merge-base|no new commit/)
      expect(ended()).toBeUndefined()
      h.answers[`git -C ${repo} merge-base refs/heads/main ${commit}`] = `${base}\n`
      // Empty commit or changes reverted back: git diff --quiet exits 0, which means no net changes and is refused.
      h.answers[`git -C ${repo} diff --quiet ${base} ${commit}`] = ''
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery })).rejects.toThrow(/no net changes/)
      expect(ended()).toBeUndefined()
      h.answers[`git -C ${repo} diff --quiet ${base} ${commit}`] = new Error('exit 1')
      // A worktree HEAD that differs from the reported commit fails verification.
      h.answers[`git -C ${worktree} rev-parse --verify --quiet HEAD^{commit}`] = `${'c'.repeat(40)}\n`
      await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', delivery })).rejects.toThrow(/worktree HEAD/)
      expect(ended()).toBeUndefined()
      h.answers[`git -C ${worktree} rev-parse --verify --quiet HEAD^{commit}`] = `${commit}\n`
      // Once every read-only Git check passes, the ready report is recorded and the ticket completes, even when the
      // delivery omits base_branch and base_commit: the configured base branch is always used for the lineage and net-change checks.
      const reported = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Committed on the local ticket branch.', delivery: { branch, commit } })
      expect(reported).toMatchObject({ reported: true })
      expect(ended()).toMatchObject({ outcome: 'completed' })
      await h.runtime.idle()
      // The verified delivery is persisted on the Assignment report in normalized form: full lower-case SHA, and the
      // configured base branch filled in even though the worker omitted base_branch/base_commit.
      const assignment = h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!
      const report = assignment.report!
      expect(report).toMatchObject({ state: 'ready', summary: 'Committed on the local ticket branch.' })
      expect(report.delivery).toEqual({ branch, commit, base_branch: 'main' })
      const deliveryInfo = deliveryView({ branch, commit, base_branch: 'main' })
      // The ready relay to the main Session carries the same structured delivery view.
      const readyRelay = h.relays(h.runtime.masterId).find(item => item.kind === 'worker_report' && item.state === 'ready')!
      expect(readyRelay.delivery).toEqual(deliveryInfo)
      // Resources expose the stored verified delivery: the result, the ticket detail, its assignments and the report page.
      const page = async (resource: string) => JSON.parse((await h.runTool(h.runtime.masterId, 'orchestrator_read',
        { resource, limit: 8000 }) as { text: string }).text) as Record<string, unknown>
      expect(await page(`ticket/${ticket.id}/result`)).toMatchObject({ ticket_id: ticket.id, state: 'ready',
        summary: 'Committed on the local ticket branch.', delivery: deliveryInfo })
      expect(await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}`, limit: 8000 }))
        .toMatchObject({ ticket_id: ticket.id, delivery: deliveryInfo })
      expect(await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}/assignments`, limit: 8000 }))
        .toMatchObject({ items: [expect.objectContaining({ id: assignment.id, delivery: deliveryInfo })] })
      expect(await page(`ticket/${ticket.id}/report/${assignment.id}`))
        .toMatchObject({ assignment_id: assignment.id, state: 'ready', summary: 'Committed on the local ticket branch.', delivery: deliveryInfo })
      // A Feishu result reply is never extended by the host: the 100-word IM limit must not turn a legal result invalid.
      const replyInput = '已在本地仓库完成修复并提交，请人工审查后合并。'
      const footer = `Local delivery: branch ${branch}, commit ${commit.slice(0, 7)} (not yet merged into main).`
      expect(deliveryFooter(report.delivery!)).toBe(footer)
      const reply = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: replyInput })
      expect(reply).toEqual({ status: 'sent' })
      const receipt = h.runtime.store.receipts.get(key('reply', ticket.id, replyInput))!
      expect(receipt).toMatchObject({ kind: 'reply', status: 'sent', ticketId: ticket.id, text: replyInput })
      expect(receipt.text).not.toContain('Local delivery:')
      // An 88-word result is legal under the 100-word IM limit; with the footer it would exceed the limit (101+ words), so
      // the Feishu path must send and record it unchanged.
      const eightyEight = words(88)
      expect(wordCount(eightyEight)).toBe(88)
      expect(wordCount(`${eightyEight}\n\n${footer}`)).toBeGreaterThan(IM_WORDS)
      expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: eightyEight }))
        .toEqual({ status: 'sent' })
      expect(h.runtime.store.receipts.get(key('reply', ticket.id, eightyEight))?.text).toBe(eightyEight)
      // The host footer still applies to a localgit result on every non-Feishu channel (such as the local Session Bus);
      // purpose/answer and GitHub replies are never extended, and a ticket without a verified delivery gets no footer.
      const storedTicket = h.runtime.store.tickets.get(ticket.id)!
      expect(resultReplyText({ capabilities: capabilitiesOf('localgit') }, storedTicket, 'result', 'Done.', 'localsession'))
        .toBe(`Done.\n\n${footer}`)
      expect(resultReplyText({ capabilities: capabilitiesOf('localgit') }, storedTicket, 'result', 'Done.', 'feishu')).toBe('Done.')
      expect(resultReplyText({ capabilities: capabilitiesOf('localgit') }, storedTicket, 'answer', 'Done.', 'localsession')).toBe('Done.')
      expect(resultReplyText({ capabilities: capabilitiesOf('github') }, storedTicket, 'result', 'Done.', 'localsession')).toBe('Done.')
      // Progress and blocked reports need no delivery.
      const other = await h.acceptedTicket(feishu('2', '@bot 再修一个'))
      // A progress report may carry a delivery in the schema, but it is never recorded as a verified delivery.
      expect(await h.runTool(other.sessionId, 'orchestrator_report', { state: 'progress', summary: 'Working locally.',
        delivery: { branch: `agent/${other.ticket.execution!.name}`, commit: 'f'.repeat(40) } })).toMatchObject({ reported: true })
      expect(h.runtime.store.tickets.get(other.ticket.id)!.assignments.at(-1)!.report).not.toHaveProperty('delivery')
      expect(await h.runTool(other.sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to change.' })).toMatchObject({ reported: true })
      expect(h.runtime.store.tickets.get(other.ticket.id)!.assignments.at(-1)!.report).not.toHaveProperty('delivery')
      // A result reply for a localgit ticket without a verified delivery keeps the main Session's text unchanged.
      const plain = 'Nothing to change.'
      expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: other.ticket.id, purpose: 'result', text: plain }))
        .toEqual({ status: 'sent' })
      expect(h.runtime.store.receipts.get(key('reply', other.ticket.id, plain))?.text).toBe(plain)
      expect(resultReplyText({ capabilities: capabilitiesOf('localgit') }, h.runtime.store.tickets.get(other.ticket.id), 'result', plain, 'localsession'))
        .toBe(plain)
      // Stop the Runtime and reopen the same state directory: the verified delivery is persisted on the ticket report and
      // still readable through the resources, and the deterministic footer can be derived from the stored value.
      await h.runtime.stop()
      const reopened = new Store(join(h.directory, 'orchestrator.sqlite'))
      try {
        const persisted = reopened.tickets.get(ticket.id)!
        const persistedReport = persisted.assignments.at(-1)!.report!
        expect(persistedReport.delivery).toEqual({ branch, commit, base_branch: 'main' })
        expect(deliveryFooter(persistedReport.delivery!)).toBe(footer)
        const resourceHost = { store: reopened, capabilities: capabilitiesOf('localgit'), masterId: 'master' } as unknown as ResourceHost
        const result = await readResource(resourceHost, `ticket/${ticket.id}/result`, 0, 8000) as { text: string }
        expect(JSON.parse(result.text)).toMatchObject({ ticket_id: ticket.id, state: 'ready', delivery: deliveryInfo })
        const details = await readResource(resourceHost, `ticket/${ticket.id}`, 0, 8000) as { delivery?: unknown }
        expect(details.delivery).toEqual(deliveryInfo)
        const plainResult = await readResource(resourceHost, `ticket/${other.ticket.id}/result`, 0, 8000) as { text: string }
        expect(plainResult.text).toBe('Nothing to change.')
      } finally { reopened.close() }
    } finally { await h.stop() }
  })

  it('ties ticket/<id>/result to the latest report after a resume, retaining the earlier verified delivery only with its assignment attribution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'localgit-resume-'))
    const start = () => startRuntime(undefined, { localGit: true, stateDir: dir })
    let h = await start()
    try {
      const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
      const commit = 'a'.repeat(40), base = 'b'.repeat(40)
      const repo = h.runtime.deployment.kind === 'localgit' ? h.runtime.deployment.localGit.canonicalPath : ''
      const worktree = ticket.execution!.directory, branch = `agent/${ticket.execution!.name}`
      // Simulate the delivered local branch, worktree HEAD, clean status, base ancestry and non-empty net change.
      h.answers[`git -C ${repo} rev-parse --verify --quiet refs/heads/${branch}^{commit}`] = `${commit}\n`
      h.answers[`git -C ${worktree} rev-parse --verify --quiet HEAD^{commit}`] = `${commit}\n`
      h.answers[`git -C ${worktree} status --porcelain`] = ''
      h.answers[`git -C ${repo} rev-parse --verify --quiet ${base}^{commit}`] = `${base}\n`
      h.answers[`git -C ${repo} merge-base --is-ancestor ${base} ${commit}`] = ''
      h.answers[`git -C ${repo} merge-base --is-ancestor ${base} refs/heads/main`] = ''
      h.answers[`git -C ${repo} merge-base refs/heads/main ${commit}`] = `${base}\n`
      h.answers[`git -C ${repo} diff --quiet ${base} ${commit}`] = new Error('exit 1')
      await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'First delivery ready.',
        delivery: { branch, commit, base_branch: 'main', base_commit: base } })
      expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
      const first = h.runtime.store.tickets.get(ticket.id)!.assignments[0]!
      const expected = deliveryView({ branch, commit, base_branch: 'main', base_commit: base })
      const masterRead = async (resource: string) => await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, limit: 8000 })
      // Positive: the latest report itself carries the verified delivery, and result/ticket attribution agree.
      expect(JSON.parse((await masterRead(`ticket/${ticket.id}/result`) as { text: string }).text))
        .toMatchObject({ ticket_id: ticket.id, assignment_id: first.id, state: 'ready', summary: 'First delivery ready.', delivery: expected })
      expect(await masterRead(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, delivery: expected, delivery_assignment_id: first.id })
      // A person's follow-up on the ticket thread resumes the completed ticket under a new assignment.
      h.runtime.receive(feishu('2', '再加一点', { mentions: [], root_id: 'om_1' }))
      await h.runtime.idle(); await h.runtime.pump(); await h.runtime.idle()
      const resumed = h.runtime.store.tickets.get(ticket.id)!
      expect(resumed.ended).toBeUndefined()
      expect(resumed.assignments).toHaveLength(2)
      const latest = resumed.assignments.at(-1)!
      expect(latest.id).not.toBe(first.id)
      // The new assignment reports blocked without a delivery: the result resource is the latest report's plain summary,
      // never the older verified delivery stitched onto the blocked state.
      await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Need a decision on the next step.' })
      const blockedResult = await masterRead(`ticket/${ticket.id}/result`) as { text: string }
      expect(blockedResult.text).toBe('Need a decision on the next step.')
      expect(blockedResult.text).not.toContain('delivery')
      // The ticket level keeps the last verified delivery, clearly attributed to the assignment whose report recorded it.
      expect(await masterRead(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, delivery: expected, delivery_assignment_id: first.id })
      const assignments = await masterRead(`ticket/${ticket.id}/assignments`) as { items: Record<string, unknown>[] }
      expect(assignments.items[0]).toMatchObject({ id: latest.id })
      expect(assignments.items[0]).not.toHaveProperty('delivery')
      expect(assignments.items.find(item => item.id === first.id)).toMatchObject({ delivery: expected })
      // The report page is structured only for the assignment whose own report was a verified delivery.
      expect((await masterRead(`ticket/${ticket.id}/report/${latest.id}`) as { text: string }).text).toBe('Need a decision on the next step.')
      expect(JSON.parse((await masterRead(`ticket/${ticket.id}/report/${first.id}`) as { text: string }).text))
        .toMatchObject({ assignment_id: first.id, state: 'ready', delivery: expected })
      // A dropped report on the same resumed assignment ends the ticket; the result stays that dropped report's plain summary.
      await h.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing further to change.' })
      expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'dropped' })
      expect((await masterRead(`ticket/${ticket.id}/result`) as { text: string }).text).toBe('Nothing further to change.')
      expect(await masterRead(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, delivery: expected, delivery_assignment_id: first.id })
      // Restart a real Runtime on the same state directory: the latest result stays plain and the historical delivery stays attributed.
      await h.stop()
      h = await start()
      const restarted = h.runtime.store.tickets.get(ticket.id)!
      expect(restarted.assignments[0]!.report!.delivery).toEqual({ branch, commit, base_branch: 'main', base_commit: base })
      expect(restarted.assignments.at(-1)!.report).toMatchObject({ state: 'dropped', summary: 'Nothing further to change.' })
      expect(restarted.assignments.at(-1)!.report).not.toHaveProperty('delivery')
      expect((await masterRead(`ticket/${ticket.id}/result`) as { text: string }).text).toBe('Nothing further to change.')
      expect(await masterRead(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, delivery: expected, delivery_assignment_id: first.id })
      expect((await masterRead(`ticket/${ticket.id}/report/${latest.id}`) as { text: string }).text).toBe('Nothing further to change.')
    } finally {
      await h.stop().catch(() => { /* cleanup */ })
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('verifyLocalGitDelivery against a real local Git repository', () => {
  it('accepts a real net delivery and refuses zero delivery, an empty-only commit, reverted changes, a wrong branch/commit, a dirty worktree and a bad base lineage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'localgit-delivery-'))
    try {
      const exec = promisify(execFile)
      const repo = join(dir, 'repo'), worktree = join(dir, 'worktree'), name = 'fix-1', branch = `agent/${name}`
      const git = async (cwd: string, args: string[], identity = false) => (await exec('git', ['-C', cwd, ...identity ? ['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com'] : [], ...args],
        { env: gitEnv(), windowsHide: true })).stdout
      mkdirSync(repo)
      writeFileSync(join(repo, 'a.txt'), 'one\n')
      await git(repo, ['init', '-q', '-b', 'main'])
      await git(repo, ['add', 'a.txt'])
      await git(repo, ['commit', '-q', '-m', 'base'], true)
      const base = (await git(repo, ['rev-parse', 'HEAD'])).trim()
      await git(repo, ['worktree', 'add', '-q', '--no-track', '-b', branch, worktree, 'refs/heads/main'])
      writeFileSync(join(worktree, 'a.txt'), 'two\n')
      await git(worktree, ['add', 'a.txt'])
      await git(worktree, ['commit', '-q', '-m', 'change'], true)
      const commit = (await git(worktree, ['rev-parse', 'HEAD'])).trim()
      expect(commit).not.toBe(base)
      const ticket = { id: 't', execution: { name, directory: worktree, assignment: '' } } as unknown as Ticket
      const run = async (argv: string[], signal: AbortSignal) => (await exec(argv[0]!, argv.slice(1), { env: gitEnv(), signal, windowsHide: true })).stdout
      const check = (delivery: Parameters<typeof verifyLocalGitDelivery>[0]['delivery']) =>
        verifyLocalGitDelivery({ ticket, delivery, repoPath: repo, baseBranch: 'main', run }, new AbortController().signal)
      // A clean worktree on the ticket branch with a real net change passes, with or without explicit base information.
      expect(await check({ branch, commit, base_branch: 'main', base_commit: base })).toEqual([])
      expect(await check({ branch, commit })).toEqual([])
      // A commit that neither the branch ref nor the worktree HEAD resolves to.
      expect(await check({ branch, commit: 'd'.repeat(40) })).toEqual(expect.arrayContaining([
        expect.stringContaining('resolves to'), expect.stringContaining('worktree HEAD is')]))
      // A dirty worktree fails even though the commit is right.
      writeFileSync(join(worktree, 'untracked.txt'), 'x')
      expect(await check({ branch, commit })).toEqual([expect.stringContaining('uncommitted or untracked')])
      rmSync(join(worktree, 'untracked.txt'))
      // Zero delivery: the ticket branch and worktree are still at the base commit (commit = base SHA).
      await git(worktree, ['reset', '-q', '--hard', base])
      expect((await git(worktree, ['rev-parse', 'HEAD'])).trim()).toBe(base)
      expect((await git(repo, ['rev-parse', `refs/heads/${branch}`])).trim()).toBe(base)
      expect(await check({ branch, commit: base })).toEqual([expect.stringContaining('no new commit')])
      // An empty commit on top of the base is not a delivery either: no new commit's worth of net change (diff exit 0).
      await git(worktree, ['commit', '-q', '--allow-empty', '-m', 'empty commit, no change'], true)
      const emptyCommit = (await git(worktree, ['rev-parse', 'HEAD'])).trim()
      expect(emptyCommit).not.toBe(base)
      expect(await check({ branch, commit: emptyCommit })).toEqual([expect.stringContaining('no net changes')])
      // Changes committed and then reverted back to the base tree have no net change and are refused as well.
      await git(worktree, ['reset', '-q', '--hard', commit])
      await git(worktree, ['revert', '--no-edit', commit], true)
      const revertedCommit = (await git(worktree, ['rev-parse', 'HEAD'])).trim()
      expect(revertedCommit).not.toBe(commit)
      expect((await git(repo, ['rev-parse', `refs/heads/${branch}`])).trim()).toBe(revertedCommit)
      expect(await check({ branch, commit: revertedCommit })).toEqual([expect.stringContaining('no net changes')])
      // Restore the real delivery on the ticket branch and worktree.
      await git(worktree, ['reset', '-q', '--hard', commit])
      expect((await git(worktree, ['rev-parse', 'HEAD'])).trim()).toBe(commit)
      expect((await git(repo, ['rev-parse', `refs/heads/${branch}`])).trim()).toBe(commit)
      // A real commit that is not an ancestor of the delivery (it only lives on the advanced base branch).
      await git(repo, ['commit', '-q', '--allow-empty', '-m', 'main moves'], true)
      const advanced = (await git(repo, ['rev-parse', 'HEAD'])).trim()
      expect(await check({ branch, commit, base_commit: advanced })).toEqual([expect.stringContaining('not an ancestor of the reported commit')])
      // The original base commit is still an ancestor of both the delivery and the advanced base branch.
      expect(await check({ branch, commit, base_commit: base })).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, 240_000)
})

interface StubApproval {
  id: string; approval_no: number; conversation: string; thread: string; status: string; summary: string; action: unknown
  correlation_id: string | null; requester: { type: 'agent'; id: string }; expires_at: string; created_at: string; updated_at: string
  decided_at: string | null; decided_by: string | null; decision_note: string | null
  cancelled_at: string | null; cancelled_by: string | null; cancel_reason: string | null; version: number
}
/**
 * A minimal in-process Local Session Bus approval-queue stub: POST /v1/approvals (agent token, DLP marker), GET
 * /v1/approvals/{id} (lazy expiry, a forbidden id), and POST /v1/approvals/{id}/decide (human token), enough to exercise
 * the real approval client and worker tools without a Bus child process.
 */
async function startApprovalStub() {
  const approvals = new Map<string, StubApproval>()
  const requests: { method: string; url: string; authorization?: string; body?: Record<string, unknown> }[] = []
  const agentToken = 'agent-approval-test-token', humanToken = 'human-approval-test-token'
  /** Test control: commit the next new approval, then drop the connection before responding (lost response). */
  const control = { failNextCreateAfterCommit: false }
  let next = 0
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, sorted((value as Record<string, unknown>)[key])]))
      : value
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> | undefined
      try { body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined } catch { body = undefined }
      const url = req.url ?? '/', method = req.method ?? 'GET', auth = req.headers.authorization
      requests.push({ method, url, ...auth ? { authorization: auth } : {}, ...body ? { body } : {} })
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      const now = new Date().toISOString()
      if (method === 'POST' && url === '/v1/approvals') {
        if (auth !== `Bearer ${agentToken}`) return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        const summary = typeof body?.summary === 'string' ? body.summary : ''
        if (summary.includes('ghp_')) return send(422, { error: { code: 'dlp_rejected', message: 'Rejected by credential guard' } })
        if (typeof body?.conversation !== 'string' || typeof body?.thread !== 'string' || typeof body?.correlation_id !== 'string' || body.summary === undefined)
          return send(400, { error: { code: 'invalid_request', message: 'Bad request' } })
        if (body.action !== undefined && (body.action === null || typeof body.action !== 'object' || Array.isArray(body.action)))
          return send(400, { error: { code: 'invalid_action', message: 'Bad action' } })
        const requestedId = typeof body.id === 'string' ? body.id : `ap_${next + 1}`
        if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(requestedId)) return send(400, { error: { code: 'invalid_approval_id', message: 'Bad id' } })
        const existing = approvals.get(requestedId)
        if (existing) {
          const same = existing.conversation === body.conversation && existing.thread === body.thread && existing.summary === summary
            && existing.correlation_id === body.correlation_id && JSON.stringify(sorted(existing.action)) === JSON.stringify(sorted(body.action ?? null))
          return same ? send(200, existing) : send(409, { error: { code: 'approval_id_conflict', message: 'Conflict' } })
        }
        const ttlMs = typeof body.ttl_seconds === 'number' ? body.ttl_seconds * 1000 : 86_400_000
        next++
        const approval: StubApproval = { id: requestedId, approval_no: next, conversation: body.conversation, thread: body.thread,
          status: 'pending', summary, action: body.action ?? null, correlation_id: body.correlation_id, requester: { type: 'agent', id: 'orchestrator' },
          expires_at: new Date(Date.now() + ttlMs).toISOString(), created_at: now, updated_at: now, decided_at: null, decided_by: null,
          decision_note: null, cancelled_at: null, cancelled_by: null, cancel_reason: null, version: 0 }
        approvals.set(approval.id, approval)
        if (control.failNextCreateAfterCommit) {
          // Committed above, but the client loses the connection and cannot know that the request succeeded.
          control.failNextCreateAfterCommit = false
          req.socket.destroy()
          return
        }
        return send(200, approval)
      }
      const decide = /^\/v1\/approvals\/([^/]+)\/decide$/.exec(url)
      if (method === 'POST' && decide) {
        if (auth !== `Bearer ${humanToken}`) return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        const approval = approvals.get(decodeURIComponent(decide[1]!))
        if (!approval) return send(404, { error: { code: 'approval_not_found', message: 'Not found' } })
        if (approval.status !== 'pending') return send(409, { error: { code: 'approval_not_pending', message: 'Not pending' } })
        if (body?.decision !== 'approved' && body?.decision !== 'rejected') return send(400, { error: { code: 'invalid_decision', message: 'Bad decision' } })
        approval.status = body.decision
        approval.decided_by = 'alice'; approval.decision_note = typeof body.note === 'string' ? body.note : null
        approval.decided_at = now; approval.updated_at = now; approval.version++
        return send(200, approval)
      }
      const get = /^\/v1\/approvals\/([^/]+)$/.exec(url)
      if (method === 'GET' && get) {
        if (auth !== `Bearer ${agentToken}` && auth !== `Bearer ${humanToken}`) return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        const id = decodeURIComponent(get[1]!)
        if (id === 'ap_forbidden') return send(403, { error: { code: 'forbidden_role', message: 'Forbidden' } })
        const approval = approvals.get(id)
        if (!approval) return send(404, { error: { code: 'approval_not_found', message: 'Not found' } })
        if (approval.status === 'pending' && Date.parse(approval.expires_at) <= Date.now()) {
          approval.status = 'expired'; approval.version++; approval.updated_at = now
        }
        return send(200, approval)
      }
      return send(404, { error: { code: 'not_found', message: 'Not found' } })
    })()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  let closed = false
  const close = async () => { if (closed) return; closed = true; await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  const post = async (path: string, token: string, body: Record<string, unknown>) => {
    const response = await fetch(`${origin}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  return { origin, approvals, requests, agentToken, humanToken, control, close,
    decide: async (id: string, decision: 'approved' | 'rejected', note?: string) => {
      const response = await post(`/v1/approvals/${encodeURIComponent(id)}/decide`, humanToken, { decision, ...note !== undefined ? { note } : {} })
      expect(response.status).toBe(200)
      return response.body as unknown as StubApproval
    },
    createForeign: async (correlationId: string) => (await post('/v1/approvals', agentToken,
      { conversation: 'local', thread: 'cmd-approval', summary: 'Another ticket action', correlation_id: correlationId })).body as unknown as StubApproval,
    expire: (id: string) => { approvals.get(id)!.expires_at = new Date(Date.now() - 1000).toISOString() } }
}

describe('localgit cooperative approval tools', () => {
  it('requests and checks approvals on a localsession ticket, polls briefly, reports terminal states and never completes the ticket', async () => {
    const stub = await startApprovalStub()
    const tokenDirectory = mkdtempSync(join(tmpdir(), 'approval-token-'))
    const tokenFile = join(tokenDirectory, 'agent.token')
    writeFileSync(tokenFile, `${stub.agentToken}\n`, { mode: 0o600 })
    const config = LocalSessionConfigSchema.parse({ busUrl: stub.origin, tokenFile, conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 })
    const h = await startRuntime(undefined, { localGit: true, feishu: false, localsession: { config, allowed: [{ id: 'alice', name: 'Alice' }] } })
    try {
      const message: BusMessage = { id: 'cmd-approval', conversation: 'local', thread: 'cmd-approval', seq: 1, from: { type: 'human', id: 'alice' },
        kind: 'command', payload: { text: 'Deploy the release' }, correlation_id: null, created_at: new Date().toISOString() }
      const { ticket, sessionId } = await h.acceptedTicket(localsessionTrigger(message))
      const worker = h.tools.get(sessionId)!
      expect(worker.has('orchestrator_request_approval')).toBe(true)
      expect(worker.has('orchestrator_check_approval')).toBe(true)
      // Approval tools are Worker-only: the main Session never gets them.
      expect(h.tools.get(h.runtime.masterId)!.has('orchestrator_request_approval')).toBe(false)
      expect(h.tools.get(h.runtime.masterId)!.has('orchestrator_check_approval')).toBe(false)
      const request = (args: Record<string, unknown>) => h.runTool(sessionId, 'orchestrator_request_approval', args)
      const check = (args: Record<string, unknown>) => h.runTool(sessionId, 'orchestrator_check_approval', args)
      const ended = () => h.runtime.store.tickets.get(ticket.id)!.ended

      // 1. Request: POST /v1/approvals carries the ticket's localsession conversation/thread, action, TTL and correlation.
      const summary = 'Deploy release 1.2 to production'
      const action = { op: 'deploy', env: 'prod', flags: { dry_run: false } }
      const requested = await request({ summary, action, ttl_seconds: 600 })
      expect(requested).toMatchObject({ approval_id: expect.stringMatching(/^ar_[0-9a-f]{64}$/), status: 'pending', expires_at: expect.any(String) })
      const approvalId = String(requested.approval_id)
      expect(approvalId).toBe(derivedApprovalId(ticket.id, summary, action))
      const posts = stub.requests.filter(item => item.method === 'POST' && item.url === '/v1/approvals')
      expect(posts).toHaveLength(1)
      expect(posts[0]!.authorization).toBe(`Bearer ${stub.agentToken}`)
      expect(posts[0]!.body).toEqual({ id: approvalId, conversation: 'local', thread: 'cmd-approval', summary, action, ttl_seconds: 600, correlation_id: ticket.id })
      expect(stub.approvals.get(approvalId)).toMatchObject({ status: 'pending', conversation: 'local', thread: 'cmd-approval',
        correlation_id: ticket.id, summary, action })
      // Tool results and Bus errors never contain the agent or human token.
      expect(JSON.stringify(requested)).not.toContain(stub.agentToken)
      expect(JSON.stringify(requested)).not.toContain(stub.humanToken)
      expect(ended()).toBeUndefined()
      // Repeating the same logical request (same summary and action, even with keys in another order or a different TTL)
      // derives the same stable id: the Bus returns the same pending approval and creates no second one.
      const approvalsBeforeRepeat = stub.approvals.size
      const repeated = await request({ summary, action: { flags: { dry_run: false }, env: 'prod', op: 'deploy' }, ttl_seconds: 120 })
      expect(repeated).toEqual(requested)
      expect(stub.approvals.size).toBe(approvalsBeforeRepeat)
      // A different action (or summary) derives a different id and creates a separate pending approval.
      const otherAction = await request({ summary, action: { op: 'deploy', env: 'staging' } })
      expect(otherAction).toMatchObject({ status: 'pending' })
      expect(otherAction.approval_id).not.toBe(approvalId)
      expect(otherAction.approval_id).toBe(derivedApprovalId(ticket.id, summary, { op: 'deploy', env: 'staging' }))
      const otherSummary = await request({ summary: `${summary} `, action })
      expect(otherSummary.approval_id).not.toBe(approvalId)
      // 2. A pending check returns pending without blocking.
      expect(await check({ approval_id: approvalId })).toEqual({ approval_id: approvalId, status: 'pending', expires_at: expect.any(String) })
      // 3. A human decides through the Bus API; the worker check sees approved + note, and the ticket is still not ended.
      await stub.decide(approvalId, 'approved', 'ship it')
      const approved = await check({ approval_id: approvalId })
      expect(approved).toMatchObject({ approval_id: approvalId, status: 'approved', decided_by: 'alice', decision_note: 'ship it', expires_at: expect.any(String) })
      expect(approved).not.toHaveProperty('reason')
      expect(ended()).toBeUndefined()
      expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toBeUndefined()
      // Repeating a request whose approval already exists returns that same approval in its current (decided) state.
      const repeatedAfterDecision = await request({ summary, action })
      expect(repeatedAfterDecision).toEqual({ approval_id: approvalId, status: 'approved', decided_by: 'alice', decision_note: 'ship it', expires_at: expect.any(String) })
      // 4. Rejected with a note is reported as rejected, never as approved.
      const rejectedRequest = await request({ summary: 'Delete production data', action: { op: 'delete' } })
      const rejectedId = String(rejectedRequest.approval_id)
      await stub.decide(rejectedId, 'rejected', 'not now')
      expect(await check({ approval_id: rejectedId })).toMatchObject({ approval_id: rejectedId, status: 'rejected', decided_by: 'alice', decision_note: 'not now' })
      // 5. Expired: the Bus lazily expires the due approval on the next GET; the worker sees expired with a reason.
      const expiring = await request({ summary: 'A change with a short shelf life', ttl_seconds: 600 })
      const expiringId = String(expiring.approval_id)
      stub.expire(expiringId)
      expect(await check({ approval_id: expiringId })).toMatchObject({ approval_id: expiringId, status: 'expired', reason: 'expired', expires_at: expect.any(String) })
      // 6. wait_seconds polls while pending and returns the terminal decision once the human decides.
      const polling = await request({ summary: 'Deploy after a quick human confirmation' })
      const pollingId = String(polling.approval_id)
      const getsBefore = stub.requests.filter(item => item.method === 'GET' && item.url === `/v1/approvals/${pollingId}`).length
      const deciding = new Promise<void>(resolve => setTimeout(() => {
        void stub.decide(pollingId, 'approved', 'confirmed after a moment').then(() => resolve(), () => resolve())
      }, 150))
      const polled = await check({ approval_id: pollingId, wait_seconds: 2 })
      await deciding
      expect(polled).toMatchObject({ approval_id: pollingId, status: 'approved', decided_by: 'alice', decision_note: 'confirmed after a moment' })
      expect(stub.requests.filter(item => item.method === 'GET' && item.url === `/v1/approvals/${pollingId}`).length).toBeGreaterThan(getsBefore)
      // 6b. Lost response after commit: the Bus already stored the approval, the client saw a network error, and the retry
      // with the same stable id returns that same pending approval instead of creating a second one.
      const retrySummary = 'Publish the release after a lost response'
      const retryAction = { op: 'publish', channel: 'stable' }
      const retryId = derivedApprovalId(ticket.id, retrySummary, retryAction)
      const beforeLost = stub.approvals.size
      stub.control.failNextCreateAfterCommit = true
      await expect(request({ summary: retrySummary, action: retryAction })).rejects.toThrow(/Local Session Bus approval request failed: network error/)
      const pendingForRetry = () => [...stub.approvals.values()].filter(approval => approval.summary === retrySummary)
      expect(pendingForRetry()).toHaveLength(1)
      expect(stub.approvals.get(retryId)).toMatchObject({ id: retryId, status: 'pending', correlation_id: ticket.id })
      expect(stub.approvals.size).toBe(beforeLost + 1)
      const retried = await request({ summary: retrySummary, action: retryAction })
      expect(retried).toMatchObject({ approval_id: retryId, status: 'pending', expires_at: stub.approvals.get(retryId)!.expires_at })
      expect(pendingForRetry()).toHaveLength(1)
      expect(stub.approvals.size).toBe(beforeLost + 1)
      // 7. wait_seconds with no decision times out as pending after the short wait rather than hanging.
      const waiting = await request({ summary: 'No human answers during the wait' })
      const waitingId = String(waiting.approval_id)
      const started = Date.now()
      expect(await check({ approval_id: waitingId, wait_seconds: 1 })).toMatchObject({ approval_id: waitingId, status: 'pending' })
      expect(Date.now() - started).toBeGreaterThanOrEqual(800)
      expect(ended()).toBeUndefined()
      // 8. Errors are clear and safe: DLP rejection, unknown id (404), forbidden (403), another ticket's approval.
      const dlpSummary = 'Deploy with ghp_abcdefghijklmnopqrstuvwxyz0123456789 as the credential'
      const approvalsBeforeDlp = stub.approvals.size
      const dlpError = await (async () => { try { await request({ summary: dlpSummary }); return '' } catch (error) { return error instanceof Error ? error.message : String(error) } })()
      expect(dlpError).toMatch(/HTTP 422 \(dlp_rejected\)/)
      expect(dlpError).not.toContain('ghp_')
      expect(dlpError).not.toContain(stub.agentToken)
      // The DLP-rejected request stored nothing: no new approval was created.
      expect(stub.approvals.size).toBe(approvalsBeforeDlp)
      await expect(check({ approval_id: 'ap_missing' })).rejects.toThrow(/HTTP 404 \(approval_not_found\)/)
      await expect(check({ approval_id: 'ap_forbidden' })).rejects.toThrow(/HTTP 403 \(forbidden_role\)/)
      const foreign = await stub.createForeign('ticket-someone-else')
      await expect(check({ approval_id: foreign.id })).rejects.toThrow(/does not belong to this ticket/)
      // 9. Schema bounds reject bad input before any request: summary length, action type/size, wait_seconds range.
      const postsBefore = stub.requests.filter(item => item.method === 'POST').length
      await expect(request({ summary: '', action: [] })).rejects.toThrow()
      await expect(request({ summary: 'Too big', action: { blob: 'x'.repeat(9000) } })).rejects.toThrow(/at most 8192 UTF-8 bytes/)
      await expect(request({ summary: 'x'.repeat(1001) })).rejects.toThrow()
      await expect(request({ summary: 'Unknown field', pr_number: 1 })).rejects.toThrow()
      await expect(check({ approval_id: approvalId, wait_seconds: 31 })).rejects.toThrow()
      await expect(check({ approval_id: approvalId, wait_seconds: 1.5 })).rejects.toThrow()
      expect(stub.requests.filter(item => item.method === 'POST').length).toBe(postsBefore)
      // 10. Bus unavailable: a clear tool error, no crash, and the ticket is still untouched.
      await stub.close()
      await expect(request({ summary: 'After the Bus stopped' })).rejects.toThrow(/Local Session Bus approval request failed: network error/)
      await expect(check({ approval_id: approvalId })).rejects.toThrow(/Local Session Bus approval check failed: network error/)
      expect(ended()).toBeUndefined()
      expect(h.runtime.health.runtime).toMatchObject({ state: 'ready' })
    } finally {
      await h.stop()
      await stub.close().catch(() => { /* already closed */ })
      rmSync(tokenDirectory, { recursive: true, force: true })
    }
  })

  it('registers no approval tools or network client for GitHub, or for localgit without an enabled configured localsession Source', async () => {
    // GitHub (the default fixture) never registers the approval tools, even when a localsession Source is stored.
    const github = await startRuntime()
    try {
      const accepted = await github.acceptedTicket(feishu('1', '@bot 修一下回归'))
      expect(github.tools.get(accepted.sessionId)!.has('orchestrator_request_approval')).toBe(false)
      expect(github.tools.get(accepted.sessionId)!.has('orchestrator_check_approval')).toBe(false)
      expect(github.runtime.approvals.available()).toBe(false)
    } finally { await github.stop() }
    // localgit + enabled localsession Source: only tickets that themselves have a localsession channel get the tools;
    // a Feishu ticket on the same Runtime has no approval tools (it would only ever fail).
    const mixed = await startRuntime(undefined, { localGit: true, localsession: {
      config: LocalSessionConfigSchema.parse({ busUrl: 'http://127.0.0.1:9', tokenFile: join(tmpdir(), 'approval-unused.token'),
        conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 }), allowed: [{ id: 'alice' }, { id: 'ou_alice' }] } })
    try {
      expect(mixed.runtime.approvals.available()).toBe(true)
      const feishuTicket = await mixed.acceptedTicket(feishu('1', '@bot 修一下回归'))
      expect(mixed.tools.get(feishuTicket.sessionId)!.has('orchestrator_request_approval')).toBe(false)
      expect(mixed.tools.get(feishuTicket.sessionId)!.has('orchestrator_check_approval')).toBe(false)
      const localsessionTicket = await mixed.acceptedTicket(localsessionTrigger({ id: 'cmd-mixed', conversation: 'local', thread: 'cmd-mixed', seq: 1,
        from: { type: 'human', id: 'alice' }, kind: 'command', payload: { text: 'Deploy from the Bus' }, correlation_id: null, created_at: new Date().toISOString() }))
      expect(mixed.tools.get(localsessionTicket.sessionId)!.has('orchestrator_request_approval')).toBe(true)
      expect(mixed.tools.get(localsessionTicket.sessionId)!.has('orchestrator_check_approval')).toBe(true)
      expect(mixed.tools.get(mixed.runtime.masterId)!.has('orchestrator_request_approval')).toBe(false)
    } finally { await mixed.stop() }
    // localgit with the localsession Source stored but disabled: client unavailable, tools absent.
    const disabled = await startRuntime(undefined, { localGit: true, feishu: false, localsession: {
      enabled: false, config: LocalSessionConfigSchema.parse({ busUrl: 'http://127.0.0.1:9', tokenFile: join(tmpdir(), 'approval-unused.token'),
        conversations: [{ id: 'local', listen: 'all' }], pollSeconds: 30, failuresBeforeError: 3 }), allowed: [{ id: 'alice' }] } })
    try {
      const trigger = localsessionTrigger({ id: 'cmd-disabled', conversation: 'local', thread: 'cmd-disabled', seq: 1, from: { type: 'human', id: 'alice' },
        kind: 'command', payload: { text: 'Deploy without approvals' }, correlation_id: null, created_at: new Date().toISOString() })
      const accepted = await disabled.acceptedTicket(trigger)
      expect(disabled.runtime.approvals.available()).toBe(false)
      expect(disabled.tools.get(accepted.sessionId)!.has('orchestrator_request_approval')).toBe(false)
      expect(disabled.tools.get(accepted.sessionId)!.has('orchestrator_check_approval')).toBe(false)
    } finally { await disabled.stop() }
  })
})
