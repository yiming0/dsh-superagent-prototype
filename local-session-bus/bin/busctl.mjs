#!/usr/bin/env node
/**
 * busctl — CLI for the Local Session Bus.
 *
 * Usage:
 *   node bin/busctl.mjs --url <http://127.0.0.1:port> [--token-file <path> | --token <t>] <command> [args...]
 *
 * Environment:
 *   LOCAL_SESSION_BUS_URL        default for --url
 *   LOCAL_SESSION_BUS_TOKEN_FILE default for --token-file
 *   LOCAL_SESSION_BUS_TOKEN      default for --token
 *
 * Exit codes: 0 success, 1 HTTP/network/business error, 2 usage error.
 */
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'

// ── helpers ────────────────────────────────────────────────────────────────

function usage() {
  process.stderr.write(`Usage: node bin/busctl.mjs [--url <url>] [--token-file <file> | --token <t>] <command> [args...]

Environment:
  LOCAL_SESSION_BUS_URL         default for --url
  LOCAL_SESSION_BUS_TOKEN_FILE  default for --token-file
  LOCAL_SESSION_BUS_TOKEN       default for --token  (prefer --token-file)

Commands:
  status                         GET /healthz → JSON
  send          --conversation C [--thread T] [--kind K] [--id ID] [--correlation ID] --text TEXT|-
  tail          --conversation C [--thread T] [--after-seq N] [--follow] [--interval MS]
  events        --conversation C [--thread T] [--after-event N] [--follow]
  conversations                   List conversations
  approvals list  [--status S] [--conversation C]
  approvals show  ID
  approvals decide ID approved|rejected [--note TEXT]
  approvals cancel ID [--reason TEXT]
  approvals watch [--status S] [--conversation C] [--interval MS] [--count N] [--once]
                  Poll GET /v1/approvals (default every 1000 ms) and print one JSON approval object per line.
                  Startup snapshot: current pending approvals (or current --status S approvals). Afterwards
                  prints newly appearing approvals and status/version changes; with --status S only approvals
                  known or currently in S are reported (so a pending approval's resolution is still shown).
                  --count N exits 0 after N post-startup changes (initial snapshot lines do not count);
                  --once prints the startup snapshot and exits 0; Ctrl-C exits 0.
  dead-letters list
  dead-letters replay ID

Global options:
  --url <http://127.0.0.1:port>   Bus base URL
  --token-file <path>              File containing a bearer token (single line)
  --token <token>                  Bearer token inline (prefer --token-file/env)
  --help, -h                       Show this help

Exit codes: 0 success, 1 HTTP/network/business error, 2 usage error.
`)
}

function fail(code, message) {
  process.stderr.write(`busctl: ${message}\n`)
  process.exit(code)
}

function exitOnError(err) {
  if (!err) return
  const msg = err.message ?? String(err)
  process.stderr.write(`busctl: ${msg}\n`)
  process.exit(1)
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => { data += chunk })
    process.stdin.on('end', () => resolve(data.trimEnd()))
    process.stdin.on('error', reject)
  })
}

// ── global arg parsing ─────────────────────────────────────────────────────

function parseGlobalArgs(argv) {
  let url = null
  let token = null
  let tokenFile = null
  let help = false
  const rest = []
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { help = true; i++; continue }
    if (arg === '--url' && i + 1 < argv.length) { url = argv[i + 1]; i += 2; continue }
    if (arg.startsWith('--url=')) { url = arg.slice(6); i++; continue }
    if (arg === '--token' && i + 1 < argv.length) { token = argv[i + 1]; i += 2; continue }
    if (arg.startsWith('--token=')) { token = arg.slice(8); i++; continue }
    if (arg === '--token-file' && i + 1 < argv.length) { tokenFile = argv[i + 1]; i += 2; continue }
    if (arg.startsWith('--token-file=')) { tokenFile = arg.slice(13); i++; continue }
    rest.push(arg)
    i++
  }

  if (help) { usage(); process.exit(0) }

  url = url ?? process.env.LOCAL_SESSION_BUS_URL
  if (!url) fail(2, '--url or LOCAL_SESSION_BUS_URL is required (e.g. http://127.0.0.1:51234)')

  token = token ?? process.env.LOCAL_SESSION_BUS_TOKEN
  tokenFile = tokenFile ?? process.env.LOCAL_SESSION_BUS_TOKEN_FILE

  if (token && !tokenFile) {
    process.stderr.write('busctl: warning: token provided via --token or env; prefer --token-file for safety.\n')
  }

  if (tokenFile) {
    try { token = readFileSync(tokenFile, 'utf8').trim() } catch { fail(1, `cannot read token file: ${tokenFile}`) }
  }

  return { url: url.replace(/\/+$/, ''), token: token ?? null, positionals: rest }
}

// ── subcommand parsers ─────────────────────────────────────────────────────

function parseStatus(args) {
  if (args.length > 0) fail(2, 'status takes no arguments')
}

function parseSend(args) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      conversation: { type: 'string' },
      thread:       { type: 'string' },
      kind:         { type: 'string', default: 'command' },
      id:           { type: 'string' },
      correlation:  { type: 'string' },
      text:         { type: 'string' },
    },
    allowPositionals: true,
    strict: false,
  })
  if (positionals.length > 0) fail(2, 'send takes no positional arguments')
  if (!values.conversation) fail(2, 'send requires --conversation')
  if (!values.text && values.text !== '') fail(2, 'send requires --text TEXT or --text - (to read stdin)')
  return values
}

function parseTail(args) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      conversation: { type: 'string' },
      thread:       { type: 'string' },
      'after-seq':    { type: 'string' },
      follow:       { type: 'boolean', default: false },
      interval:     { type: 'string', default: '1000' },
    },
    allowPositionals: true,
    strict: false,
  })
  if (positionals.length > 0) fail(2, 'tail takes no positional arguments')
  if (!values.conversation) fail(2, 'tail requires --conversation')
  let afterSeq = 0
  const rawSeq = values['after-seq']
  if (rawSeq !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(rawSeq)) fail(2, '--after-seq must be a non-negative integer')
    const n = Number(rawSeq)
    if (!Number.isSafeInteger(n)) fail(2, '--after-seq must be a safe non-negative integer')
    afterSeq = n
  }
  const intervalRaw = values.interval
  const interval = Math.max(100, Number(intervalRaw) || 1000)
  return {
    conversation: values.conversation,
    thread: values.thread ?? null,
    afterSeq,
    follow: values.follow,
    interval,
  }
}

function parseEvents(args) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      conversation: { type: 'string' },
      thread:       { type: 'string' },
      'after-event':  { type: 'string' },
      follow:       { type: 'boolean', default: false },
    },
    allowPositionals: true,
    strict: false,
  })
  if (positionals.length > 0) fail(2, 'events takes no positional arguments')
  if (!values.conversation) fail(2, 'events requires --conversation')
  let afterEvent = undefined // undefined = no cursor (SSE live-only); 0 = explicit cursor
  const rawEvent = values['after-event']
  if (rawEvent !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(rawEvent)) fail(2, '--after-event must be a non-negative integer')
    const n = Number(rawEvent)
    if (!Number.isSafeInteger(n)) fail(2, '--after-event must be a safe non-negative integer')
    afterEvent = n
  }
  return {
    conversation: values.conversation,
    thread: values.thread ?? null,
    afterEvent,
    follow: values.follow,
  }
}

function parseConversations(args) {
  if (args.length > 0) fail(2, 'conversations takes no arguments')
}

function parseApprovals(args) {
  if (args.length === 0) fail(2, 'approvals requires a subcommand: list | show | decide | cancel | watch')
  const sub = args[0]
  const rest = args.slice(1)

  if (sub === 'list') {
    const { values } = parseArgs({
      args: rest,
      options: {
        status:       { type: 'string' },
        conversation: { type: 'string' },
      },
      allowPositionals: true,
      strict: false,
    })
    return { sub: 'list', status: values.status ?? null, conversation: values.conversation ?? null }
  }

  if (sub === 'show') {
    if (rest.length !== 1) fail(2, 'approvals show requires an approval ID')
    return { sub: 'show', id: rest[0] }
  }

  if (sub === 'decide') {
    if (rest.length < 2) fail(2, 'approvals decide requires ID and decision (approved|rejected)')
    const { values } = parseArgs({
      args: rest.slice(2),
      options: { note: { type: 'string' } },
      allowPositionals: true,
      strict: false,
    })
    return { sub: 'decide', id: rest[0], decision: rest[1], note: values.note ?? null }
  }

  if (sub === 'cancel') {
    if (rest.length < 1) fail(2, 'approvals cancel requires an approval ID')
    const { values } = parseArgs({
      args: rest.slice(1),
      options: { reason: { type: 'string' } },
      allowPositionals: true,
      strict: false,
    })
    return { sub: 'cancel', id: rest[0], reason: values.reason ?? null }
  }

  if (sub === 'watch') {
    const { values, positionals } = parseArgs({
      args: rest,
      options: {
        status:       { type: 'string' },
        conversation: { type: 'string' },
        interval:     { type: 'string', default: '1000' },
        count:        { type: 'string' },
        once:         { type: 'boolean', default: false },
      },
      allowPositionals: true,
      strict: false,
    })
    if (positionals.length > 0) fail(2, 'approvals watch takes no positional arguments')
    const status = values.status ?? null
    if (status !== null && !['pending', 'approved', 'rejected', 'expired', 'cancelled'].includes(status)) {
      fail(2, '--status must be one of: pending, approved, rejected, expired, cancelled')
    }
    if (values.interval === undefined || !/^\d+$/.test(values.interval)) fail(2, '--interval must be a positive integer (milliseconds)')
    const intervalMs = Number(values.interval)
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 3_600_000) fail(2, '--interval must be an integer from 1 through 3600000')
    let count = null
    if (values.count !== undefined) {
      if (!/^[1-9]\d*$/.test(values.count)) fail(2, '--count must be a positive integer')
      count = Number(values.count)
      if (!Number.isSafeInteger(count)) fail(2, '--count must be a safe positive integer')
    }
    return {
      sub: 'watch',
      status,
      conversation: values.conversation ?? null,
      intervalMs,
      count,
      once: values.once === true,
    }
  }

  fail(2, `unknown approvals subcommand: ${sub} (expected: list | show | decide | cancel | watch)`)
}

function parseDeadLetters(args) {
  if (args.length === 0) fail(2, 'dead-letters requires a subcommand: list | replay')
  const sub = args[0]
  const rest = args.slice(1)

  if (sub === 'list') {
    if (rest.length > 0) fail(2, 'dead-letters list takes no arguments')
    return { sub: 'list' }
  }
  if (sub === 'replay') {
    if (rest.length !== 1) fail(2, 'dead-letters replay requires a dead letter ID')
    return { sub: 'replay', id: rest[0] }
  }
  fail(2, `unknown dead-letters subcommand: ${sub} (expected: list | replay)`)
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

function authHeader(token) {
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function fetchJson(url, token, opts = {}) {
  let res
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: { ...authHeader(token), ...(opts.headers ?? {}) },
      body: opts.body ?? undefined,
    })
  } catch (err) {
    fail(1, `request failed: ${err.message ?? String(err)}`)
  }
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { /* not JSON */ }

  if (!res.ok) {
    const code = json?.error?.code ?? `HTTP ${res.status}`
    const message = json?.error?.message ?? text
    fail(1, `${code}: ${message}`)
  }
  return json
}

// ── commands ────────────────────────────────────────────────────────────────

async function cmdStatus(globalOpts) {
  const json = await fetchJson(`${globalOpts.url}/healthz`, null)
  process.stdout.write(JSON.stringify(json) + '\n')
}

async function cmdSend(globalOpts, opts) {
  let text = opts.text
  if (text === '-') text = await readStdin()
  const body = {
    conversation: opts.conversation,
    kind: opts.kind,
    payload: { text },
  }
  if (opts.id) body.id = opts.id
  if (opts.thread) body.thread = opts.thread
  if (opts.correlation) body.correlation_id = opts.correlation

  const json = await fetchJson(`${globalOpts.url}/v1/messages`, globalOpts.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  process.stdout.write(JSON.stringify(json) + '\n')
}

async function cmdTail(globalOpts, opts) {
  const conv = encodeURIComponent(opts.conversation)
  let after = opts.afterSeq

  const fetchPage = async () => {
    let path = `/v1/conversations/${conv}/messages?after_seq=${after}&limit=200`
    if (opts.thread) path += `&thread=${encodeURIComponent(opts.thread)}`
    const json = await fetchJson(`${globalOpts.url}${path}`, globalOpts.token)
    for (const item of json.items) {
      process.stdout.write(JSON.stringify(item) + '\n')
    }
    after = json.next_seq
    return json
  }

  let page = await fetchPage()
  // Continue paginating if there are more items
  while (page.items.length === 200) {
    page = await fetchPage()
  }

  if (opts.follow) {
    // Polling loop
    const interval = opts.interval
    const runPoll = async () => {
      try {
        let path = `/v1/conversations/${conv}/messages?after_seq=${after}&limit=200`
        if (opts.thread) path += `&thread=${encodeURIComponent(opts.thread)}`
        const json = await fetchJson(`${globalOpts.url}${path}`, globalOpts.token)
        for (const item of json.items) {
          process.stdout.write(JSON.stringify(item) + '\n')
        }
        after = json.next_seq
      } catch { /* ignore poll errors */ }
    }
    setInterval(runPoll, interval)
    // Keep process alive
    await new Promise(() => {})
  }
}

async function cmdEvents(globalOpts, opts) {
  const conv = encodeURIComponent(opts.conversation)

  if (opts.follow) {
    // SSE mode
    let path = `/v1/events?conversation_id=${conv}`
    if (opts.thread) path += `&thread_id=${encodeURIComponent(opts.thread)}`
    if (opts.afterEvent !== undefined) path += `&after_event=${opts.afterEvent}`

    let res
    try {
      res = await fetch(`${globalOpts.url}${path}`, {
        headers: { ...authHeader(globalOpts.token), Accept: 'text/event-stream' },
      })
    } catch (err) {
      fail(1, `SSE request failed: ${err.message ?? String(err)}`)
    }
    if (!res.ok) {
      const text = await res.text()
      let json
      try { json = JSON.parse(text) } catch { /* not JSON */ }
      const code = json?.error?.code ?? `HTTP ${res.status}`
      const message = json?.error?.message ?? text
      fail(1, `${code}: ${message}`)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf8')
    let buffer = ''

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf('\n\n')
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          if (block.length > 0) {
            // Parse SSE frame
            let eventType = 'message'
            let eventData = ''
            let eventId = null
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) continue
              const colon = line.indexOf(':')
              if (colon === -1) continue
              const field = line.slice(0, colon)
              let value = line.slice(colon + 1)
              if (value.startsWith(' ')) value = value.slice(1)
              if (field === 'event') eventType = value
              else if (field === 'data') eventData += (eventData ? '\n' : '') + value
              else if (field === 'id') eventId = value
            }
            if (eventType === 'worker_event') {
              process.stdout.write(eventData + '\n')
            } else if (eventType === 'resync_required') {
              let resyncInfo
              try { resyncInfo = JSON.parse(eventData) } catch { resyncInfo = {} }
              process.stderr.write(`busctl: warning: event retention gap; resync_required (oldest_event=${resyncInfo.oldest_event ?? 'null'})\n`)
            }
          }
          boundary = buffer.indexOf('\n\n')
        }
      }
    } catch {
      // stream ended
    }
    return
  }

  // Polling mode
  let after = opts.afterEvent !== undefined ? opts.afterEvent : 0
  const fetchPage = async () => {
    let path = `/v1/conversations/${conv}/events?after_event=${after}&limit=200`
    if (opts.thread) path += `&thread_id=${encodeURIComponent(opts.thread)}`
    const json = await fetchJson(`${globalOpts.url}${path}`, globalOpts.token)
    // Check resync_required and warn to stderr
    if (json.resync_required) {
      process.stderr.write(`busctl: warning: event retention gap; resync_required (oldest_event=${json.oldest_event ?? 'null'}, last_event=${json.last_event ?? 'null'})\n`)
    }
    for (const item of json.items) {
      process.stdout.write(JSON.stringify(item) + '\n')
    }
    after = json.next_event
    return json
  }

  let page = await fetchPage()
  while (page.items.length === 200) {
    page = await fetchPage()
  }
}

async function cmdConversations(globalOpts) {
  const json = await fetchJson(`${globalOpts.url}/v1/conversations?limit=200`, globalOpts.token)
  process.stdout.write(JSON.stringify(json) + '\n')
}

async function cmdApprovalsList(globalOpts, opts) {
  const params = new URLSearchParams()
  if (opts.status) params.set('status', opts.status)
  if (opts.conversation) params.set('conversation', opts.conversation)
  params.set('limit', '200')
  const qs = params.toString()
  const json = await fetchJson(`${globalOpts.url}/v1/approvals?${qs}`, globalOpts.token)
  process.stdout.write(JSON.stringify(json) + '\n')
}

async function cmdApprovalsShow(globalOpts, opts) {
  const json = await fetchJson(`${globalOpts.url}/v1/approvals/${encodeURIComponent(opts.id)}`, globalOpts.token)
  process.stdout.write(JSON.stringify(json) + '\n')
}

async function cmdApprovalsDecide(globalOpts, opts) {
  const body = { decision: opts.decision }
  if (opts.note !== null) body.note = opts.note
  const json = await fetchJson(`${globalOpts.url}/v1/approvals/${encodeURIComponent(opts.id)}/decide`, globalOpts.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  process.stdout.write(JSON.stringify(json) + '\n')
}

async function cmdApprovalsCancel(globalOpts, opts) {
  const body = {}
  if (opts.reason !== null) body.reason = opts.reason
  const json = await fetchJson(`${globalOpts.url}/v1/approvals/${encodeURIComponent(opts.id)}/cancel`, globalOpts.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  process.stdout.write(JSON.stringify(json) + '\n')
}

/**
 * Poll all approvals for `--conversation` (all statuses, so transitions out of a
 * filtered state remain visible), compare with the previous snapshot, and print one
 * JSON approval object per line for the initial snapshot and for each new/status-
 * changed approval. `--count` counts post-startup changes only; `--once` stops after
 * the initial snapshot. A partial state observed at startup is the baseline: it is
 * printed but never counted or repeated as a change.
 */
async function cmdApprovalsWatch(globalOpts, opts) {
  const stopCleanly = () => process.exit(0)
  process.once('SIGINT', stopCleanly)
  process.once('SIGTERM', stopCleanly)

  const baseParams = new URLSearchParams()
  if (opts.conversation) baseParams.set('conversation', opts.conversation)

  // All pages, all statuses. The server list is approval_no ascending; the default
  // status filter is intentionally not sent so a pending→approved transition is visible.
  const fetchAllApprovals = async () => {
    const items = []
    let after = 0
    for (let page = 0; page < 10_000; page++) {
      const params = new URLSearchParams(baseParams)
      params.set('after', String(after))
      params.set('limit', '200')
      const json = await fetchJson(`${globalOpts.url}/v1/approvals?${params.toString()}`, globalOpts.token)
      items.push(...json.items)
      if (json.items.length < 200) break
      if (typeof json.next !== 'number' || json.next <= after) break
      after = json.next
    }
    return items
  }

  const printApproval = (approval) => {
    process.stdout.write(JSON.stringify(approval) + '\n')
  }

  const known = new Map()
  const initial = await fetchAllApprovals()
  for (const approval of initial) {
    known.set(approval.id, { status: approval.status, version: approval.version })
    // Startup snapshot: pending by default; with --status S, current approvals in S.
    const report = opts.status === null ? approval.status === 'pending' : approval.status === opts.status
    if (report) printApproval(approval)
  }
  if (opts.once) return

  let changes = 0
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs))
    const current = await fetchAllApprovals()
    for (const approval of current) {
      const previous = known.get(approval.id)
      let report = false
      if (!previous) {
        // A newly appearing approval: report it when unfiltered or when currently in S.
        report = opts.status === null || approval.status === opts.status
      } else if (previous.status !== approval.status || previous.version !== approval.version) {
        // With --status S report a transition when the approval was OR is now in S, so
        // `--status pending` also shows that a watched pending approval was resolved.
        report = opts.status === null || previous.status === opts.status || approval.status === opts.status
      }
      known.set(approval.id, { status: approval.status, version: approval.version })
      if (!report) continue
      printApproval(approval)
      changes += 1
      if (opts.count !== null && changes >= opts.count) return
    }
  }
}

async function cmdDeadLettersList(globalOpts) {
  const json = await fetchJson(`${globalOpts.url}/v1/dead-letters?limit=200`, globalOpts.token)
  process.stdout.write(JSON.stringify(json) + '\n')
}

async function cmdDeadLettersReplay(globalOpts, opts) {
  const json = await fetchJson(`${globalOpts.url}/v1/dead-letters/${encodeURIComponent(opts.id)}/replay`, globalOpts.token, {
    method: 'POST',
  })
  process.stdout.write(JSON.stringify(json) + '\n')
}

// ── main ────────────────────────────────────────────────────────────────────

async function main() {
  const rawArgs = process.argv.slice(2)
  const globalOpts = parseGlobalArgs(rawArgs)
  const pos = globalOpts.positionals

  if (pos.length === 0) fail(2, 'no command given (expected: status | send | tail | events | conversations | approvals | dead-letters)')

  const cmd = pos[0]
  const rest = pos.slice(1)

  switch (cmd) {
    case 'status':
      parseStatus(rest)
      await cmdStatus(globalOpts)
      break

    case 'send': {
      const opts = parseSend(rest)
      if (!globalOpts.token) fail(2, 'send requires authentication (--token, --token-file, or env)')
      await cmdSend(globalOpts, opts)
      break
    }

    case 'tail': {
      const opts = parseTail(rest)
      if (!globalOpts.token) fail(2, 'tail requires authentication')
      await cmdTail(globalOpts, opts)
      break
    }

    case 'events': {
      const opts = parseEvents(rest)
      if (!globalOpts.token) fail(2, 'events requires authentication')
      await cmdEvents(globalOpts, opts)
      break
    }

    case 'conversations':
      parseConversations(rest)
      if (!globalOpts.token) fail(2, 'conversations requires authentication')
      await cmdConversations(globalOpts)
      break

    case 'approvals': {
      if (!globalOpts.token) fail(2, 'approvals requires authentication')
      const opts = parseApprovals(rest)
      if (opts.sub === 'list') await cmdApprovalsList(globalOpts, opts)
      else if (opts.sub === 'show') await cmdApprovalsShow(globalOpts, opts)
      else if (opts.sub === 'decide') await cmdApprovalsDecide(globalOpts, opts)
      else if (opts.sub === 'cancel') await cmdApprovalsCancel(globalOpts, opts)
      else if (opts.sub === 'watch') await cmdApprovalsWatch(globalOpts, opts)
      break
    }

    case 'dead-letters': {
      if (!globalOpts.token) fail(2, 'dead-letters requires authentication')
      const opts = parseDeadLetters(rest)
      if (opts.sub === 'list') await cmdDeadLettersList(globalOpts)
      else if (opts.sub === 'replay') await cmdDeadLettersReplay(globalOpts, opts)
      break
    }

    case '--help':
    case '-h':
      usage()
      process.exit(0)
      break

    default:
      fail(2, `unknown command: ${cmd} (expected: status | send | tail | events | conversations | approvals | dead-letters)`)
  }
}

main().catch((err) => exitOnError(err))
