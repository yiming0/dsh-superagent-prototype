/** Conversation tab: configured Local Session Bus conversations, their messages, pending approvals, and a command composer. */
import { useRef, useState, type FormEvent } from 'react'
import { ApiError, usePoll, type ConversationApproval, type ConversationMessage } from './api.ts'
import { Button, Icon, Input, Tag, type TagTone } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { errorText, type T } from './text.ts'
import { Hint, Section, When } from './widgets.tsx'

/** Number of newest messages one poll asks for (the Bus clamps larger limits to 200). */
const MESSAGE_LIMIT = 200

/** Reads configured conversation ids from the localsession Source's stored config shape defensively. */
function conversationIds(config: Record<string, unknown>): string[] {
  if (!Array.isArray(config.conversations)) return []
  const seen = new Set<string>()
  for (const row of config.conversations) {
    if (typeof row !== 'object' || row === null) continue
    const id = (row as { id?: unknown }).id
    if (typeof id === 'string' && id) seen.add(id)
  }
  return [...seen]
}

const kindTone = (kind: string): TagTone => kind === 'command' ? 'info' : kind === 'result' ? 'success' : 'neutral'

/** Words known Conversation proxy error codes in the interface language, otherwise shows the host message. */
function failureText(t: T, failure: unknown): string {
  const code = failure instanceof ApiError ? failure.details.reason : undefined
  if (code === 'operator_token_unset') return t('conversationOperatorTokenMissing')
  if (code === 'operator_token_unreadable') return t('conversationOperatorTokenUnreadable')
  if (code === 'agent_token_unset' || code === 'agent_token_unreadable') return t('conversationAgentTokenUnreadable')
  if (code === 'approval_not_pending') return t('conversationApprovalNotPending')
  if (code === 'approval_expired') return t('conversationApprovalExpired')
  if (code === 'approval_not_found') return t('conversationApprovalNotFound')
  return errorText(failure)
}

function ApprovalItem({ approval, reload }: { approval: ConversationApproval; reload: () => Promise<void> }) {
  const { t, call } = usePanel()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<'approved' | 'rejected'>()
  const [error, setError] = useState<string>()
  const running = useRef(false)
  const decide = async (decision: 'approved' | 'rejected') => {
    if (running.current) return
    running.current = true
    setBusy(decision)
    setError(undefined)
    try {
      const trimmed = note.trim()
      await call('POST localsession/approvals/:id/decide', { id: approval.id, body: { decision, ...trimmed ? { note: trimmed } : {} } })
      await reload()
    } catch (failure) { setError(failureText(t, failure)) }
    finally { running.current = false; setBusy(undefined) }
  }
  return <li className="dt-card dt-conversation-approval" data-approval={approval.id} aria-busy={busy !== undefined || undefined}>
    <div className="dt-row-title dt-conversation-approval-summary">{approval.summary}</div>
    <div className="dt-row-meta">
      <Tag tone="warning">{t('conversationApprovalPending')}</Tag>
      <span>{t('conversationApprovalConversation', { conversation: approval.conversation })}</span>
      <span>{t('conversationApprovalThread', { thread: approval.thread })}</span>
      <span>{t('conversationApprovalRequester', { requester: approval.requester.id })}</span>
      <span>{t('conversationApprovalExpires')} <When at={approval.expires_at} /></span>
    </div>
    {approval.action !== undefined && approval.action !== null && <details className="dt-details dt-conversation-action">
      <summary>{t('conversationApprovalDetails')}</summary>
      <pre className="dt-pre">{JSON.stringify(approval.action, null, 2)}</pre>
    </details>}
    <Input className="dt-conversation-note" value={note} maxLength={1000} disabled={busy !== undefined}
      aria-label={t('conversationNoteLabel')} placeholder={t('conversationNotePlaceholder')}
      onChange={event => setNote(event.target.value)} />
    {error && <p className="dt-error" role="alert">{error}</p>}
    <div className="dt-actions">
      <Button variant="primary" size="sm" disabled={busy !== undefined} onClick={() => { void decide('approved') }}>
        {busy === 'approved' ? t('conversationDeciding') : t('conversationApprove')}
      </Button>
      <Button variant="outline" size="sm" disabled={busy !== undefined} onClick={() => { void decide('rejected') }}>
        {busy === 'rejected' ? t('conversationDeciding') : t('conversationReject')}
      </Button>
    </div>
  </li>
}

function Approvals({ operatorConfigured, items, error, reload, onOpenSettings }: {
  operatorConfigured: boolean; items: ConversationApproval[] | undefined; error: Error | undefined
  reload: () => Promise<void>; onOpenSettings: () => void
}) {
  const { t } = usePanel()
  if (!operatorConfigured) return <Section title={t('conversationApprovalsTitle')}>
    <p className="dt-banner">{t('conversationOperatorTokenMissing')}{' '}
      <button type="button" className="dt-textlink" onClick={onOpenSettings}>{t('conversationOpenSettings')}</button></p>
  </Section>
  return <Section title={t('conversationApprovalsTitle')} count={items?.length}>
    {error && <p className="dt-error" role="alert">{t('conversationApprovalsError', { error: failureText(t, error) })}</p>}
    {!items && !error && <Hint>{t('loading')}</Hint>}
    {items && (items.length ? <ul className="dt-conversation-approvals">
      {items.map(approval => <ApprovalItem key={approval.id} approval={approval} reload={reload} />)}
    </ul> : !error && <Hint>{t('conversationApprovalsEmpty')}</Hint>)}
  </Section>
}

function MessageRow({ message }: { message: ConversationMessage }) {
  const { t } = usePanel()
  return <li className="dt-event dt-conversation-message" data-kind={message.kind}>
    <div className="dt-event-foot">
      <span className="dt-event-actor">{message.from.id}</span>
      <span>{message.from.type === 'human' ? t('conversationSenderHuman') : t('conversationSenderAgent')}</span>
      <Tag tone={kindTone(message.kind)}>{message.kind}</Tag>
      <span className="dt-conversation-seq">#{message.seq}</span>
      <span className="dt-conversation-time"><When at={message.created_at} /></span>
    </div>
    <p className="dt-event-text">{message.payload.text}</p>
  </li>
}

function ConversationThread({ conversation, operatorConfigured }: { conversation: string; operatorConfigured: boolean }) {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET localsession/messages', { query: { conversation, limit: MESSAGE_LIMIT } }),
    [call, conversation])
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string>()
  const running = useRef(false)
  // The Bus returns ascending seq pages; sort again so every page shape (and a cached legacy response) displays in seq order.
  const messages = data ? [...data.items].sort((a, b) => a.seq - b.seq) : undefined
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (running.current) return
    const text = draft.trim()
    if (!text) { setSendError(t('conversationCommandRequired')); return }
    if (!operatorConfigured) { setSendError(t('conversationOperatorTokenMissing')); return }
    running.current = true
    setSending(true)
    setSendError(undefined)
    try {
      await call('POST localsession/messages', { body: { conversation, text } })
      setDraft('')
      await reload()
    } catch (failure) { setSendError(failureText(t, failure)) }
    finally { running.current = false; setSending(false) }
  }
  return <>
    <div className="dt-conversation-head">
      <h2 className="dt-conversation-title">{conversation}</h2>
      <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} aria-label={t('conversationRefresh')}
        title={t('conversationRefresh')} onClick={() => { void reload() }} />
    </div>
    <section className="dt-section">
      {error && <p className="dt-error" role="alert">{t('conversationMessagesError', { error: failureText(t, error) })}</p>}
      {!messages ? !error && <Hint>{t('loading')}</Hint>
        : messages.length ? <ol className="dt-conversation-messages" aria-label={t('conversationMessagesLabel')}>
          {messages.map(message => <MessageRow key={message.id} message={message} />)}
        </ol> : <Hint>{t('conversationMessagesEmpty')}</Hint>}
    </section>
    <form className="dt-card dt-conversation-composer" onSubmit={submit}>
      <textarea className="dt-textarea" rows={2} maxLength={16384} value={draft} disabled={sending}
        aria-label={t('conversationComposerLabel')} placeholder={t('conversationComposerPlaceholder')}
        onChange={event => { setDraft(event.target.value); if (sendError) setSendError(undefined) }} />
      {sendError && <p className="dt-error" role="alert">{sendError}</p>}
      <div className="dt-actions">
        <Button type="submit" variant="primary" size="sm" icon={<Icon name="message" size={14} />} disabled={sending}>
          {sending ? t('conversationSending') : t('conversationSend')}
        </Button>
      </div>
    </form>
  </>
}

/** The Conversation tab: configured conversations on the left, pending approvals, messages and the command composer on the right. */
export function ConversationPage() {
  const { t, call, navigate } = usePanel()
  const { data: settings, error: settingsError } = usePoll(() => call('GET settings'), [call])
  const [selected, setSelected] = useState<string>()
  const origin = settings?.sources.find(source => source.id === 'localsession' || source.kind === 'localsession')
  const config = origin?.value.config ?? {}
  const conversations = conversationIds(config)
  const operatorConfigured = typeof config.operatorTokenFile === 'string' && config.operatorTokenFile.trim() !== ''
  // Reading approvals uses the operator token (any approval call is a human action); skip the request while it is unset.
  const approvals = usePoll(() => operatorConfigured && conversations.length > 0 ? call('GET localsession/approvals') : Promise.resolve({ items: [] }),
    [operatorConfigured, conversations.length])
  const active = selected && conversations.includes(selected) ? selected : conversations[0]
  const openSettings = () => navigate(settingsRoute('source', { source: 'localsession' }))
  if (!settings && !settingsError) return <Hint>{t('loading')}</Hint>
  if (!settings) return <p className="dt-error" role="alert">{failureText(t, settingsError)}</p>
  return <>
    {settingsError && <p className="dt-error" role="alert">{failureText(t, settingsError)}</p>}
    {conversations.length === 0 ? <div className="dt-card dt-conversation-empty">
      <Hint>{t('conversationNone')}</Hint>
      <div className="dt-actions"><Button variant="outline" size="sm" icon={<Icon name="settings" size={14} />}
        onClick={openSettings}>{t('conversationOpenSettings')}</Button></div>
    </div> : <div className="dt-conversation">
      <aside className="dt-conversation-list">
        <h3 className="dt-conversation-list-title">{t('conversationListTitle')}</h3>
        <ul aria-label={t('conversationListLabel')}>
          {conversations.map(id => <li key={id}>
            <button type="button" className="dt-conversation-pick" aria-current={id === active ? 'true' : undefined}
              onClick={() => setSelected(id)}>{id}</button>
          </li>)}
        </ul>
      </aside>
      <div className="dt-conversation-main">
        <Approvals operatorConfigured={operatorConfigured} items={approvals.data?.items} error={approvals.error}
          reload={approvals.reload} onOpenSettings={openSettings} />
        {active && <ConversationThread key={active} conversation={active} operatorConfigured={operatorConfigured} />}
      </div>
    </div>}
  </>
}
