// @vitest-environment jsdom
// The Conversation tab: configured conversations, messages, automatic refresh, command sending and approvals.
import { act } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { zh, en } from '../src/client/locales.ts'
import type { ConversationApproval, ConversationMessage } from '../src/client/api.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, at } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

function message(sequence: number, kind: ConversationMessage['kind'], from: ConversationMessage['from'], body: string,
  conversation = 'local-demo'): ConversationMessage {
  return { id: `${conversation}-m${sequence}`, conversation, thread: 'cmd-1', seq: sequence, from, kind, payload: { text: body },
    correlation_id: null, created_at: `2026-12-21T14:${String(30 + sequence).padStart(2, '0')}:00.000Z` }
}
const human = { type: 'human' as const, id: 'alice' }
const agent = { type: 'agent' as const, id: 'orchestrator' }
function approval(id: string, fields: Partial<ConversationApproval> = {}): ConversationApproval {
  return { schema_version: 1, id, approval_no: 1, conversation: 'local-demo', thread: 'cmd-1', status: 'pending',
    summary: 'Run the build?', action: { tool: 'pwsh', command: 'pnpm build' }, correlation_id: 't1',
    requester: { type: 'agent', id: 'orchestrator' }, expires_at: '2026-12-22T14:38:00.000Z',
    created_at: '2026-12-21T14:38:00.000Z', updated_at: '2026-12-21T14:38:00.000Z', version: 1, ...fields }
}
const configure = (operatorTokenFile = '/srv/dsh-superagent/alice.token', conversations = ['local-demo', 'local-dev']) => {
  server.localsession = { conversations, operatorTokenFile }
}
const messages = () => all('.dt-conversation-message')
const approvalCards = () => all('.dt-conversation-approval')
const buttonIn = (scope: Element, name: string) => [...scope.querySelectorAll<HTMLButtonElement>('button')]
  .find(button => button.textContent?.trim() === name || button.getAttribute('aria-label') === name)!

it('shows a Conversation tab that lists the configured conversations and the selected conversation\'s messages by seq', async () => {
  configure()
  server.conversation.messages['local-demo'] = [message(2, 'status', agent, 'Looking at the failing test'),
    message(1, 'command', human, 'Please fix the login page'), message(3, 'result', agent, 'Fixed and verified')]
  server.conversation.messages['local-dev'] = [message(1, 'command', { type: 'human', id: 'bob' }, 'Only in local-dev', 'local-dev')]
  await mount()
  expect(all('[role="tab"]').map(item => item.textContent)).toContain(zh['tab.conversation'])
  await click(zh['tab.conversation'])
  expect(all('.dt-conversation-pick').map(pick => pick.textContent)).toEqual(['local-demo', 'local-dev'])
  expect(document.querySelector('.dt-conversation-pick[aria-current="true"]')?.textContent).toBe('local-demo')
  // Messages are displayed in ascending seq order even if the response arrived unsorted, with sender, kind, body and time.
  expect(messages().map(row => row.getAttribute('data-kind'))).toEqual(['command', 'status', 'result'])
  const rows = messages()
  expect(rows[0]!.textContent).toContain('alice')
  expect(rows[0]!.textContent).toContain(zh.conversationSenderHuman)
  expect(rows[0]!.textContent).toContain('command')
  expect(rows[0]!.textContent).toContain('#1')
  expect(rows[0]!.textContent).toContain('Please fix the login page')
  expect(rows[0]!.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-21T14:31:00.000Z')
  expect(rows[1]!.textContent).toContain('orchestrator')
  expect(rows[1]!.textContent).toContain('status')
  expect(rows[1]!.textContent).toContain('Looking at the failing test')
  expect(rows[2]!.textContent).toContain('result')
  expect(rows[2]!.textContent).toContain('Fixed and verified')
  // Choosing another configured conversation swaps the messages shown on the right.
  const dev = all('.dt-conversation-pick').find(pick => pick.textContent === 'local-dev')!
  await click(dev)
  expect(document.querySelector('.dt-conversation-pick[aria-current="true"]')?.textContent).toBe('local-dev')
  expect(messages().map(row => row.textContent)).toEqual([expect.stringContaining('Only in local-dev')])
  expect(server.requests.some(request => request.path.includes('conversation=local-dev'))).toBe(true)
  // Nothing is pending for these seeded states: both quiet empty hints show.
  expect(text()).toContain(zh.conversationApprovalsEmpty)
})

it('shows configured conversations in English and explains how to configure one when none exist', async () => {
  server.localsession = { conversations: [], operatorTokenFile: '' }
  await mount(en)
  await click(en['tab.conversation'])
  expect(text()).toContain(en.conversationNone)
  await click(en.conversationOpenSettings)
  expect(tab(en['tab.settings']).getAttribute('aria-selected')).toBe('true')
})

it('shows an empty hint for a conversation without messages and a readable error when reading fails', async () => {
  configure('/srv/dsh-superagent/alice.token', ['local-demo'])
  await mount()
  await click(zh['tab.conversation'])
  expect(messages()).toHaveLength(0)
  expect(text()).toContain(zh.conversationMessagesEmpty)
  server.conversation.messagesError = { status: 503, error: 'Local Session Bus message read failed: network error', code: 'bus_unreachable' }
  await click(find(zh.conversationRefresh, 'button'))
  expect(document.querySelector('.dt-section [role="alert"]')?.textContent).toBe(zh.conversationMessagesError.replace('{error}', 'Local Session Bus message read failed: network error'))
})

it('sends a trimmed command, clears the composer on success, and keeps a failed draft with its readable error', async () => {
  configure('/srv/dsh-superagent/alice.token', ['local-demo'])
  server.conversation.messages['local-demo'] = []
  await mount()
  await click(zh['tab.conversation'])
  const composer = () => field<HTMLTextAreaElement>(zh.conversationComposerLabel)
  // Whitespace-only input is refused locally without posting.
  await type(composer(), '   ')
  await click(zh.conversationSend)
  expect(document.querySelector('.dt-conversation-composer .dt-error')?.textContent).toBe(zh.conversationCommandRequired)
  expect(server.requests.some(request => request.method === 'POST')).toBe(false)
  await type(composer(), '  Please run the build  ')
  await click(zh.conversationSend)
  expect(server.requests.find(request => request.method === 'POST' && request.path === 'localsession/messages')?.body)
    .toEqual({ conversation: 'local-demo', text: 'Please run the build' })
  expect(composer().value).toBe('')
  expect(messages().map(row => row.textContent)).toEqual([expect.stringContaining('Please run the build')])
  expect(messages()[0]!.textContent).toContain('alice')
  expect(messages()[0]!.textContent).toContain('command')
  // A failed send shows the readable reason and leaves the person's draft in place.
  server.conversation.sendError = { status: 422, error: 'The Local Session Bus rejected the request because it appears to contain credentials', code: 'dlp_rejected' }
  await type(composer(), 'secret token text')
  await click(zh.conversationSend)
  expect(document.querySelector('.dt-conversation-composer .dt-error')?.textContent)
    .toBe('The Local Session Bus rejected the request because it appears to contain credentials')
  expect(composer().value).toBe('secret token text')
  server.conversation.sendError = { status: 400, error: 'Operator token file is not configured', code: 'operator_token_unset' }
  await click(zh.conversationSend)
  expect(document.querySelector('.dt-conversation-composer .dt-error')?.textContent).toBe(zh.conversationOperatorTokenMissing)
  expect(composer().value).toBe('secret token text')
  delete server.conversation.sendError
  await click(zh.conversationSend)
  expect(composer().value).toBe('')
  expect(messages().at(-1)!.textContent).toContain('secret token text')
})

it('keeps messages readable when operatorTokenFile is empty and explains what is missing for sending and approvals', async () => {
  server.localsession = { conversations: ['local-demo'], operatorTokenFile: '' }
  server.conversation.messages['local-demo'] = [message(1, 'command', human, 'Still visible without an operator token')]
  server.conversation.approvals = [approval('ap-1')]
  await mount()
  await click(zh['tab.conversation'])
  expect(messages().map(row => row.textContent)).toEqual([expect.stringContaining('Still visible without an operator token')])
  // Approvals are not requested while the operator token file is unset; the page says which setting to fill.
  expect(server.requests.some(request => request.path.startsWith('localsession/approvals'))).toBe(false)
  expect(approvalCards()).toHaveLength(0)
  expect(text()).toContain(zh.conversationOperatorTokenMissing)
  await type(field<HTMLTextAreaElement>(zh.conversationComposerLabel), 'hello')
  await click(zh.conversationSend)
  expect(document.querySelector('.dt-conversation-composer .dt-error')?.textContent).toBe(zh.conversationOperatorTokenMissing)
  expect(server.requests.some(request => request.method === 'POST' && request.path === 'localsession/messages')).toBe(false)
  expect(field<HTMLTextAreaElement>(zh.conversationComposerLabel).value).toBe('hello')
  await click(buttonIn(document.querySelector('.dt-banner')!, zh.conversationOpenSettings))
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
})

it('shows pending approvals and approves or rejects with an optional note, refreshing the queue afterwards', async () => {
  configure('/srv/dsh-superagent/alice.token', ['local-demo'])
  server.conversation.messages['local-demo'] = [message(1, 'command', human, 'Please build')]
  server.conversation.approvals = [approval('ap-approve', { summary: 'Run the build?', approval_no: 1 }),
    approval('ap-reject', { summary: 'Delete the worktree?', approval_no: 2 })]
  await mount()
  await click(zh['tab.conversation'])
  let cards = approvalCards()
  expect(cards).toHaveLength(2)
  expect(cards[0]!.textContent).toContain('Run the build?')
  expect(cards[0]!.textContent).toContain('orchestrator')
  expect(cards[0]!.textContent).toContain('local-demo')
  expect(cards[0]!.querySelector('details')?.textContent).toContain('pnpm build')
  const notes = all('.dt-conversation-approval input')
  expect(notes.map(note => note.getAttribute('aria-label'))).toEqual([zh.conversationNoteLabel, zh.conversationNoteLabel])
  await type(notes[0] as HTMLInputElement, '  Looks good  ')
  await click(buttonIn(cards[0]!, zh.conversationApprove))
  expect(server.requests.find(request => request.path === 'localsession/approvals/ap-approve/decide')?.body)
    .toEqual({ decision: 'approved', note: 'Looks good' })
  expect(server.conversation.approvals.find(item => item.id === 'ap-approve')).toMatchObject({ status: 'approved', decision_note: 'Looks good', decided_by: 'alice' })
  // The decided approval leaves the pending list after the refresh.
  cards = approvalCards()
  expect(cards).toHaveLength(1)
  expect(cards[0]!.textContent).toContain('Delete the worktree?')
  await click(buttonIn(cards[0]!, zh.conversationReject))
  expect(server.requests.find(request => request.path === 'localsession/approvals/ap-reject/decide')?.body).toEqual({ decision: 'rejected' })
  expect(approvalCards()).toHaveLength(0)
  expect(text()).toContain(zh.conversationApprovalsEmpty)
})

it('words a stale approval decision as a readable error and keeps the approval visible until the next poll', async () => {
  configure('/srv/dsh-superagent/alice.token', ['local-demo'])
  server.conversation.messages['local-demo'] = [message(1, 'command', human, 'hello')]
  server.conversation.approvals = [approval('ap-1')]
  server.conversation.decideError = { status: 409, error: 'Approval is no longer pending', code: 'approval_not_pending' }
  await mount()
  await click(zh['tab.conversation'])
  await click(buttonIn(approvalCards()[0]!, zh.conversationApprove))
  expect(approvalCards()[0]!.querySelector('[role="alert"]')?.textContent).toBe(zh.conversationApprovalNotPending)
  expect(server.requests.find(request => request.path === 'localsession/approvals/ap-1/decide')?.body).toEqual({ decision: 'approved' })
})

it('refreshes messages automatically while the Conversation tab stays open', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  configure('/srv/dsh-superagent/alice.token', ['local-demo'])
  server.conversation.messages['local-demo'] = [message(1, 'command', human, 'First message')]
  await mount()
  await click(zh['tab.conversation'])
  expect(messages().map(row => row.textContent)).toEqual([expect.stringContaining('First message')])
  server.conversation.messages['local-demo']!.push(message(2, 'result', agent, 'Arrived by polling'))
  // The messages are polled every five seconds, like the other live pages.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) }); await settle()
  expect(messages().map(row => row.textContent)).toEqual([expect.stringContaining('First message'), expect.stringContaining('Arrived by polling')])
})

it('lets a person edit and save the Operator token file field on the Local Session Source card', async () => {
  server.localsession = { conversations: ['local-demo'], operatorTokenFile: '' }
  at({ page: 'settings', query: { group: 'source', source: 'localsession' } })
  await mount()
  const label = '操作者 Token 文件'
  const input = field<HTMLInputElement>(label)
  expect(input.value).toBe('')
  const head = input.closest('.dt-field')!.querySelector('.dt-field-head')!
  expect(head.querySelector('button')?.getAttribute('aria-label')).toMatch(/human principal/)
  await type(input, '/srv/dsh-superagent/alice.token')
  expect(all('.dt-savebar')).toHaveLength(1)
  await click(zh.save)
  expect(server.localsession?.operatorTokenFile).toBe('/srv/dsh-superagent/alice.token')
  const put = server.requests.filter(request => request.method === 'PUT')
  expect(put.map(request => request.path)).toEqual(['settings/source:localsession'])
  expect((put[0]!.body as { value: { config: { operatorTokenFile: string } } }).value.config.operatorTokenFile).toBe('/srv/dsh-superagent/alice.token')
  expect(JSON.stringify(put[0]!.body)).not.toContain('token-value')
  // The same field is labelled in English too.
  await remount(en)
  expect(field<HTMLInputElement>('Operator token file').value).toBe('/srv/dsh-superagent/alice.token')
})
