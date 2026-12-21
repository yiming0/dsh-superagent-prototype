/** Bridges DSH worker Session events to a Local Session Bus `POST /v1/worker-events` as fire-and-forget telemetry. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { readFile } from 'node:fs/promises'
import { key } from '../core/index.ts'
import { ticketOfSession } from '../executor/dsh.ts'
import { loopbackBusOrigin, type LocalSessionConfig } from '../sources/localsession.ts'
import type { Store } from './store.ts'

/** Host dependencies used by `WorkerEvents`. */
export interface WorkerEventsHost {
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings'>
  /** Only the localgit repository provider may send worker events; GitHub and Feishu send none. */
  readonly localGit: boolean
}

/** The six Bus worker-event types; see `local-session-bus/README.md` § Worker events. */
type BusEventType = 'thinking' | 'tool_call' | 'tool_result' | 'status' | 'done' | 'error'

interface QueuedItem { url: string; tokenFile: string; body: string; token?: string }

/** Maximum UTF-8 bytes of the canonical payload JSON before it is truncated. */
const MAX_PAYLOAD_BYTES = 4096
/** The queue holds at most this many pending events; the oldest is dropped when full. */
const MAX_QUEUE = 256
/** Fetch timeout for each worker-event POST. */
const SEND_TIMEOUT_MS = 5000
const TRUNCATED = '\u2026[truncated]'

/** Returns the number of UTF-8 bytes of `value` serialized with sorted keys. */
function payloadBytes(value: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(value, Object.keys(value).sort()), 'utf8')
}

/**
 * Truncate `payload` to fit within `maxBytes` UTF-8 bytes.
 * Shortens the `text` field first via binary search; drops non-string fields when they overflow.
 */
function truncatePayload(payload: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  if (payloadBytes(payload) <= maxBytes) return payload
  const result: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(payload).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof v === 'string') {
      result[k] = v
      const size = payloadBytes(result)
      if (size <= maxBytes) continue
      let low = 0, high = v.length
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        result[k] = `${v.slice(0, mid)}${TRUNCATED}`
        if (payloadBytes(result) <= maxBytes) low = mid
        else high = mid - 1
      }
      if (low > 0) { result[k] = `${v.slice(0, low)}${TRUNCATED}` }
      else { result[k] = TRUNCATED }
      if (payloadBytes(result) > maxBytes) delete result[k]
      break
    }
    result[k] = v
    if (payloadBytes(result) > maxBytes) { delete result[k]; break }
  }
  return Object.keys(result).length ? result : { text: TRUNCATED }
}

/**
 * Bridges DSH worker Session events to the Local Session Bus as worker-event telemetry.
 * Installed by Runtime only when the repository provider is localgit and a localsession Source
 * with a valid `busUrl` and `tokenFile` is configured; otherwise it makes no network calls.
 *
 * Event IDs are derived from each Session event's own durable `seq` (`SessionSeq`), so they are
 * stable across Runtime restarts and idempotent within the Bus retention window. A 409 conflict
 * (same id, different payload) is counted separately and not treated as success.
 *
 * Events are sent asynchronously in a bounded fire-and-forget queue: each item is dequeued
 * before sending so queue-length accurately reflects pending work; a full queue drops the
 * oldest queued (not in-flight) item. HTTP failures, timeouts, 422 DLP and 409 conflicts
 * discard the event without retry. Runtime dispose clears pending work.
 */
export class WorkerEvents {
  private readonly queue: QueuedItem[] = []
  private processing = false
  private timer?: ReturnType<typeof setTimeout>
  private disposed = false
  private tokenCache?: { file: string; token: string }
  /** Counters for tests and health. */
  private dropped = 0
  private sent = 0
  private conflicted = 0

  constructor(private readonly host: WorkerEventsHost) {}

  /** Subscribes to `session/event` for worker sessions with a localsession channel. */
  install(): void {
    this.host.context.on('session/event', (session, event) => {
      void this.onEvent(session, event)
    })
  }

  /** Stops the flush timer and drops pending work; no network calls remain. */
  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    this.queue.length = 0
    this.processing = false
  }

  /** Observable counters for tests and health. */
  counters(): { dropped: number; sent: number; conflicted: number; queued: number } {
    return { dropped: this.dropped, sent: this.sent, conflicted: this.conflicted, queued: this.queue.length }
  }

  private async onEvent(session: Session, event: SessionEvent): Promise<void> {
    if (!this.host.localGit) return
    const ticketId = ticketOfSession(session.id)
    if (!ticketId) return
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return
    // Only workers whose origin channel is localsession.
    const lsChannel = ticket.channels.find(c => c.source === 'localsession')
    if (!lsChannel) return
    const conversation = lsChannel.address.conversation
    const thread = lsChannel.address.thread
    if (!conversation || !thread) return
    // Read the localsession config.
    const settings = this.host.store.settings()
    const lsSource = (settings.sources as Record<string, { enabled?: boolean; config?: LocalSessionConfig }> | undefined)?.['localsession']
    if (!lsSource?.enabled) return
    const config = lsSource.config
    if (!config?.busUrl || !config?.tokenFile) return
    const origin = loopbackBusOrigin(config.busUrl)
    if (!origin) return
    const url = `${origin}/v1/worker-events`
    // Map the DSH event to zero or more worker-event payloads.
    // IDs use the event's own durable `seq` (stable across restarts) plus a sub-index for multi-block events.
    const mapped = mapEvent(event, session.id)
    if (!mapped.length) return
    for (const item of mapped) {
      const payload = truncatePayload(item.payload, MAX_PAYLOAD_BYTES)
      const body = JSON.stringify({ id: item.id, conversation, thread, type: item.type, payload, correlation_id: ticketId })
      this.enqueue(url, config.tokenFile, body)
    }
  }

  private enqueue(url: string, tokenFile: string, body: string): void {
    if (this.queue.length >= MAX_QUEUE) { this.queue.shift(); this.dropped++ }
    this.queue.push({ url, tokenFile, body })
    void this.flush()
  }

  private async flush(): Promise<void> {
    if (this.processing || this.disposed) return
    this.processing = true
    try {
      while (!this.disposed) {
        if (this.queue.length === 0) break
        // Dequeue the next item before sending so the queue accurately reflects pending work.
        const item = this.queue.shift()!
        // Resolve token lazily on first use or after a 401 cleared the cache.
        if (!item.token) {
          if (this.tokenCache?.file === item.tokenFile) {
            item.token = this.tokenCache.token
          } else {
            try {
              const raw = await readFile(item.tokenFile, 'utf8')
              const token = raw.trim()
              if (!token) { this.dropped++; continue }
              item.token = token
              this.tokenCache = { file: item.tokenFile, token }
            } catch { this.dropped++; continue }
          }
        }
        let outcome: 'sent' | 'conflict' | 'dropped' = 'dropped'
        try {
          const response = await fetch(item.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${item.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: item.body,
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          })
          if (response.status === 401) {
            // Token expired or rotated; clear cache and retry once with a fresh read.
            this.tokenCache = undefined
            try {
              const raw = await readFile(item.tokenFile, 'utf8')
              item.token = raw.trim()
              if (!item.token) { this.dropped++; continue }
              this.tokenCache = { file: item.tokenFile, token: item.token }
              const retry = await fetch(item.url, {
                method: 'POST',
                headers: { Authorization: `Bearer ${item.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: item.body,
                signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
              })
              if (retry.status === 200) outcome = 'sent'
              else if (retry.status === 409) outcome = 'conflict'
            } catch { /* fall through to dropped */ }
          } else if (response.status === 200) {
            outcome = 'sent'
          } else if (response.status === 409) {
            outcome = 'conflict'
          }
          // 422 DLP, 404, 400, 413, 5xx → dropped (no retry).
        } catch { /* network error or timeout → dropped */ }
        if (outcome === 'sent') this.sent++
        else if (outcome === 'conflict') this.conflicted++
        else this.dropped++
      }
    } finally {
      this.processing = false
      if (this.queue.length > 0 && !this.disposed) {
        this.timer = setTimeout(() => { this.timer = undefined; void this.flush() }, 0)
      }
    }
  }
}

/** One mapped worker event ready to enqueue. */
interface MappedEvent { id: string; type: BusEventType; payload: Record<string, unknown> }

/**
 * Maps one DSH session event to zero or more Bus worker-event payloads.
 * IDs use `event.seq` (the durable SessionSeq) for stability across restarts;
 * when a single event produces multiple mappings (e.g. assistant/message with several blocks),
 * a sub-index is appended to disambiguate.
 */
function mapEvent(event: SessionEvent, sessionId: string): MappedEvent[] {
  const baseSeq = Number(event.seq)
  let extra = 0
  const ev = (type: BusEventType, payload: Record<string, unknown>): MappedEvent => {
    const seqPart = extra > 0 ? `${baseSeq}:${extra}` : String(baseSeq)
    extra++
    return { id: key('worker-event', sessionId, seqPart, type), type, payload }
  }

  if (event.type === 'assistant/message') {
    const results: MappedEvent[] = []
    for (const block of event.data.message.content) {
      if (block.type === 'reasoning') {
        results.push(ev('thinking', { text: block.text }))
      } else if (block.type === 'tool-call') {
        results.push(ev('tool_call', { name: block.name, id: block.id, input: block.arguments }))
      }
    }
    return results
  }

  if (event.type === 'tool/result') {
    const msg = event.data.message
    const text = msg.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    return [ev('tool_result', { name: msg.toolCallId, text })]
  }

  if (event.type === 'turn/start') {
    return [ev('status', { phase: 'turn_start', turn: event.data.turn })]
  }

  if (event.type === 'step/start') {
    return [ev('status', { phase: 'step_start', turn: event.data.turn, step: event.data.step })]
  }

  if (event.type === 'turn/end') {
    const reason = event.data.reason
    if (reason.kind === 'error') {
      const errMsg = typeof reason.error === 'object' && reason.error !== null
        ? (reason.error as { message?: string }).message ?? 'Unknown error' : 'Unknown error'
      return [ev('error', { message: String(errMsg).slice(0, 1024), turn: event.data.turn })]
    }
    return [ev('done', { turn: event.data.turn, kind: reason.kind })]
  }

  return []
}