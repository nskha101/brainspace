/**
 * Gmail: a built-in connection whose tools run here against the Gmail REST
 * API, with a Google OAuth client the workspace brings (the same kind Google
 * Drive uses). Each person connects their own mailbox, so calls run as them.
 *
 * It reads mail and writes or rewrites drafts. It never sends: the person sends
 * a draft from Gmail themselves.
 *
 * Kept free of D1 and Worker imports so it can be exercised with a stub fetch.
 */
import { AppError, invalid } from '../errors'
import type { CachedTool, Json } from '../db/app-schema'

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me'

/** Read everything, and write drafts. gmail.compose could also send, but no tool here does. */
export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose']

/** Office and PDF attachments the parser turns into markdown, by file extension. */
const PARSE_EXT = new Set(['pdf', 'docx', 'doc', 'rtf', 'odt', 'pptx', 'ppt', 'odp', 'xlsx', 'xls', 'ods', 'epub'])
const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|sql|x-sh|csv|x-ndjson|ics)\b)/
const ATTACHMENT_LIMIT = 25 * 1024 * 1024
const BODY_CHARS = 30_000
const ATTACHMENT_CHARS = 200_000

type Fetch = typeof fetch
type Obj = Record<string, any>

// ---------------------------------------------------------------------------
// Errors

export class GmailApiError extends Error {
  constructor(
    public status: number,
    public reason: string,
    message: string,
  ) {
    super(message)
  }
}

async function apiError(res: Response) {
  const j = (await res.json().catch(() => null)) as Obj | null
  const e = j?.error ?? {}
  const reason = String(e.errors?.[0]?.reason ?? e.details?.find?.((d: Obj) => d.reason)?.reason ?? e.status ?? `http_${res.status}`)
  return new GmailApiError(res.status, reason, String(e.message ?? `HTTP ${res.status}`))
}

/** Turn a Gmail error into something an agent (or the person reading a run) can act on. */
export function gmailFailure(err: unknown, reconnectHint: string): Error {
  if (!(err instanceof GmailApiError)) return err as Error
  if (err.status === 401) {
    return new AppError('unauthorized', 'Google rejected the Gmail sign-in. It may have been revoked or expired.', { hint: reconnectHint })
  }
  if (err.reason === 'accessNotConfigured' || err.reason === 'SERVICE_DISABLED') {
    return new AppError('upstream', "The Gmail API isn't turned on in the Google Cloud project behind this connection.", {
      hint: 'In Google Cloud, open APIs & Services → Library, enable the Gmail API in the project that owns the OAuth client, then try again.',
    })
  }
  if (err.reason === 'insufficientPermissions' || err.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' || err.reason === 'insufficientScopes') {
    return new AppError('forbidden', "The Gmail sign-in doesn't include the permission this needs.", {
      hint: `${reconnectHint} Leave every Gmail permission ticked on Google's consent screen.`,
    })
  }
  if (err.status === 404 || err.reason === 'notFound') {
    return new AppError('not_found', "Gmail couldn't find that thread, message or attachment in this mailbox.", {
      hint: 'Get ids from search_threads and read_thread. Each person sees only their own mailbox.',
    })
  }
  if (err.status === 429 || err.reason === 'userRateLimitExceeded' || err.reason === 'rateLimitExceeded') {
    return new AppError('upstream', 'Gmail is rate limiting this account right now.', { hint: 'Wait a minute and try again.' })
  }
  if (err.status === 403) return new AppError('forbidden', `Gmail refused: ${err.message}`)
  if (err.status === 400) return invalid(`Gmail rejected the request: ${err.message}`)
  return new AppError('upstream', `Gmail failed (${err.status} ${err.reason}): ${err.message}`)
}

/** Whose mailbox a token opens. */
export async function gmailAccount(accessToken: string, f: Fetch = fetch): Promise<{ email?: string }> {
  const res = await f(`${GMAIL_API}/profile`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw await apiError(res)
  const j = (await res.json()) as Obj
  return { email: j.emailAddress }
}

// ---------------------------------------------------------------------------
// Tool definitions

const TOOLS: Omit<CachedTool, 'exposedName'>[] = [
  {
    name: 'search_threads',
    title: 'Search email',
    description:
      "Find email threads in this person's Gmail with Gmail's own search syntax, newest first. Returns each thread's subject, who it's from, the date of its last message and a snippet. Pass a threadId to read_thread for the full text.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'A Gmail search, e.g. "from:jane@acme.com newer_than:7d", "is:unread in:inbox", "subject:invoice has:attachment", "after:2026/01/31 contract". Leave out for the most recent threads.',
        },
        label: { type: 'string', description: 'Only threads with this label: a label ID from list_labels, or INBOX, SENT, DRAFT, STARRED, IMPORTANT, UNREAD.' },
        includeSpamTrash: { type: 'boolean', description: 'Also search Spam and Trash. Default false.' },
        limit: { type: 'number', description: 'Most threads to return (default 15, max 30).' },
        pageToken: { type: 'string', description: 'nextPageToken from the previous call, for more results.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'read_thread',
    title: 'Read a thread',
    description:
      'Read an email thread: every message with who sent it, who it went to, when, its text and its attachments. HTML mail comes back as plain text. A reply\'s quote of the earlier emails is left off, since those are in the thread as messages of their own (quoteRemoved: true). On a long thread the older messages are cut short (truncated: true) so the result stays readable; pass last for fewer, fuller messages. Read an attachment with read_attachment.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'The thread ID, from search_threads.' },
        last: { type: 'number', description: 'Only the last N messages of a long thread. Default: all of them, up to 30.' },
      },
      required: ['threadId'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'read_attachment',
    title: 'Read an attachment',
    description:
      'Read an email attachment as text. Text files come back as they are. PDFs and Office files are converted to Markdown when the workspace can parse files. Images and other binary files return only their details.',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'The message the attachment is on, from read_thread.' },
        filename: { type: 'string', description: "The attachment's file name, from read_thread." },
        partId: { type: 'string', description: 'The attachment partId from read_thread. Use it when two attachments share a name.' },
      },
      required: ['messageId'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'list_labels',
    title: 'List labels',
    description: "List this mailbox's labels with their IDs, for the label filter of search_threads.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'create_draft',
    title: 'Create a draft',
    description:
      "Save a draft in this person's Gmail for them to review and send. Nothing is sent. Pass replyTo to draft a reply in a thread: the subject and recipient are filled in from that message. The person's Gmail signature is added.",
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string' }, description: 'Recipient addresses. Optional with replyTo, which answers the sender.' },
        cc: { type: 'array', items: { type: 'string' } },
        bcc: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string', description: 'Optional with replyTo, which keeps the thread subject.' },
        body: { type: 'string', description: 'The message as plain text. Leave the signature out.' },
        replyTo: { type: 'string', description: 'A message ID from read_thread to reply to.' },
        replyAll: { type: 'boolean', description: 'With replyTo: also include everyone else on the message. Default false.' },
        signature: { type: 'boolean', description: "Add the person's Gmail signature. Default true." },
      },
      required: ['body'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'update_draft',
    title: 'Rewrite a draft',
    description:
      "Replace the text of a draft that is already in this person's Gmail, for example one their email app wrote for them, keeping its thread, recipients and subject unless you pass new ones. Nothing is sent. Use it to fix a draft in place instead of saving a second one next to it.",
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string', description: 'The draftId from read_thread (on messages marked draft), or from create_draft.' },
        messageId: { type: 'string', description: "The draft's message ID from read_thread, when you don't have its draftId." },
        body: { type: 'string', description: 'The new message as plain text. It replaces the whole draft body. Leave the signature out.' },
        to: { type: 'array', items: { type: 'string' }, description: 'New recipients. Leave out to keep the ones on the draft.' },
        cc: { type: 'array', items: { type: 'string' }, description: 'New Cc. Leave out to keep the ones on the draft.' },
        bcc: { type: 'array', items: { type: 'string' }, description: 'New Bcc. Leave out to keep the ones on the draft.' },
        subject: { type: 'string', description: 'New subject. Leave out to keep the one on the draft.' },
        signature: { type: 'boolean', description: "Add the person's Gmail signature. Default: only when the draft being replaced already ended with it." },
      },
      required: ['body'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
]

export function gmailToolDefs(): Omit<CachedTool, 'exposedName'>[] {
  return TOOLS.map((t) => ({ ...t, inputSchema: t.inputSchema as Record<string, Json> }))
}

// ---------------------------------------------------------------------------
// Running tools

export type GmailDeps = {
  /** A current access token. `fresh` asks for a new one after Google answered 401. */
  token: (fresh?: boolean) => Promise<string>
  /** What to tell an agent when the sign-in is gone. */
  reconnectHint: string
  /** The mailbox's address, when known. Puts links on the right Google account. */
  email?: string
  /** Turn a PDF or Office file into Markdown. Returns null when the workspace has no parser. */
  parse?: (bytes: ArrayBuffer, ext: string, mime: string) => Promise<string | null>
  fetch?: Fetch
}

type Ctx = GmailDeps & { f: Fetch }

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function requiredId(a: Obj, key: string) {
  const v = str(a[key])
  if (!v) throw invalid(`Pass ${key}.`)
  if (!/^[A-Za-z0-9_-]{6,}$/.test(v)) throw invalid(`"${v}" isn't a Gmail ${key}.`, 'Get ids from search_threads and read_thread.')
  return v
}

/** Call Gmail, getting a new token and trying once more if Google says the token is stale. */
async function call(c: Ctx, url: string, init: RequestInit = {}, timeout = 60_000): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const token = await c.token(attempt > 0)
    const res = await c.f(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeout),
    })
    if (res.status === 401 && attempt === 0) continue
    if (!res.ok) throw await apiError(res)
    return res
  }
}

type Params = Record<string, string | number | boolean | string[] | undefined>

async function getJson(c: Ctx, path: string, params: Params = {}) {
  const u = new URL(`${GMAIL_API}${path}`)
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue
    if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, x)
    else u.searchParams.set(k, String(v))
  }
  return (await (await call(c, u.toString())).json()) as Obj
}

// ---------------------------------------------------------------------------
// Reading messages

export function bytesFromBase64Url(data: string) {
  const bin = atob(data.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function base64(bytes: Uint8Array) {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

function header(payload: Obj | undefined, name: string): string | undefined {
  const h = (payload?.headers as Obj[] | undefined)?.find((x) => String(x.name).toLowerCase() === name.toLowerCase())
  return h?.value ? String(h.value) : undefined
}

function decodeText(part: Obj) {
  const data = part.body?.data as string | undefined
  if (!data) return ''
  const bytes = bytesFromBase64Url(data)
  const charset = /charset="?([^";\s]+)/i.exec(header(part, 'Content-Type') ?? '')?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", zwnj: '', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…' }

/** HTML mail as readable plain text. Links keep their address. */
export function htmlToText(html: string) {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, '').trim()
      return !label || label === href || /^(mailto:|#)/i.test(href) ? label || href : `${label} (${href})`
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|table)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) => {
      const k = e.toLowerCase()
      if (k in ENTITIES) return ENTITIES[k]!
      const code = k.startsWith('#x') ? parseInt(k.slice(2), 16) : k.startsWith('#') ? parseInt(k.slice(1), 10) : NaN
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m
    })
    .replace(/[ \t ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

type Attachment = { partId: string; filename: string; mimeType: string; size: number; attachmentId?: string }

/** Walk a message's MIME tree: the text to show, and the files attached. */
export function messageContent(payload: Obj | undefined) {
  let plain = ''
  let html = ''
  const attachments: Attachment[] = []
  const walk = (p: Obj | undefined) => {
    if (!p) return
    const mime = String(p.mimeType ?? '')
    if (p.filename) {
      attachments.push({ partId: String(p.partId ?? ''), filename: String(p.filename), mimeType: mime, size: Number(p.body?.size ?? 0), attachmentId: p.body?.attachmentId })
      return
    }
    if (mime === 'text/plain') plain += decodeText(p)
    else if (mime === 'text/html') html += decodeText(p)
    for (const child of (p.parts as Obj[] | undefined) ?? []) walk(child)
  }
  walk(payload)
  const text = plain.trim() ? plain.replace(/\r\n/g, '\n').trim() : htmlToText(html)
  return { text, attachments }
}

function cap(text: string, max: number) {
  return text.length > max ? { text: text.slice(0, max), truncated: true, totalChars: text.length } : { text }
}

function threadLink(c: Ctx, threadId: string) {
  return `https://mail.google.com/mail/${c.email ? `?authuser=${encodeURIComponent(c.email)}` : ''}#all/${threadId}`
}

function messageSummary(m: Obj) {
  const { text, attachments } = messageContent(m.payload)
  const labels = (m.labelIds as string[] | undefined) ?? []
  return {
    id: m.id,
    from: header(m.payload, 'From'),
    to: header(m.payload, 'To'),
    cc: header(m.payload, 'Cc'),
    date: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : header(m.payload, 'Date'),
    subject: header(m.payload, 'Subject'),
    unread: labels.includes('UNREAD') || undefined,
    draft: labels.includes('DRAFT') || undefined,
    labels,
    ...cap(text, BODY_CHARS),
    attachments: attachments.length ? attachments.map(({ attachmentId: _a, ...rest }) => rest) : undefined,
  }
}

async function searchThreads(c: Ctx, a: Obj) {
  const limit = Math.min(Math.max(Math.floor(Number(a.limit) || 15), 1), 30)
  const list = await getJson(c, '/threads', {
    q: str(a.query),
    labelIds: str(a.label) ? [str(a.label)!] : undefined,
    includeSpamTrash: a.includeSpamTrash === true ? true : undefined,
    maxResults: limit,
    pageToken: str(a.pageToken),
  })
  const ids = ((list.threads as Obj[] | undefined) ?? []).map((t) => String(t.id))
  const threads = await Promise.all(
    ids.map(async (id) => {
      const t = await getJson(c, `/threads/${id}`, { format: 'metadata', metadataHeaders: ['From', 'To', 'Subject', 'Date'] })
      const messages = (t.messages as Obj[] | undefined) ?? []
      const first = messages[0]
      const last = messages[messages.length - 1]
      const labels = new Set(messages.flatMap((m) => (m.labelIds as string[] | undefined) ?? []))
      return {
        threadId: id,
        subject: header(first?.payload, 'Subject'),
        from: header(last?.payload, 'From'),
        to: header(last?.payload, 'To'),
        date: last?.internalDate ? new Date(Number(last.internalDate)).toISOString() : undefined,
        messages: messages.length,
        unread: labels.has('UNREAD') || undefined,
        snippet: last?.snippet ? htmlToText(String(last.snippet)) : undefined,
        labels: [...labels],
        link: threadLink(c, id),
      }
    }),
  )
  return { threads, nextPageToken: list.nextPageToken as string | undefined }
}

/**
 * Where a reply starts quoting the emails before it: "On … wrote:", an "Original
 * Message" line, or Outlook's "From: … Sent: …" block. A forwarded message is
 * new content, not a quote, so "Forwarded message" doesn't count.
 */
const QUOTE_STARTS = [
  /^[ \t]*On [^\n]{4,240}?(?:\n[^\n]{0,240}?){0,2}wrote:[ \t]*$/m,
  /^[ \t]*-{2,}[ \t]*Original Message[ \t]*-{2,}/im,
  /^[ \t]*(?:_{10,}[ \t]*\n)?[ \t]*From:[^\n]+\n[ \t]*(?:Sent|Date):[^\n]+/im,
]

/** A reply's own words, without the earlier emails it quotes below them. Returns the text unchanged when there is no quote, or nothing would be left. */
export function withoutQuote(text: string): { text: string; quoted: boolean } {
  let cut = text.length
  for (const re of QUOTE_STARTS) {
    const m = re.exec(text)
    if (!m || m.index >= cut) continue
    // The header block of a forwarded email looks the same, and that is content the person sent on.
    const before = text.slice(Math.max(0, m.index - 200), m.index)
    const block = text.slice(m.index, m.index + 600)
    if (/(Forwarded message|Begin forwarded message)/i.test(before) || /^[ \t]*Subject:[ \t]*(FW|Fwd)\b/im.test(block)) continue
    cut = m.index
  }
  let own = text.slice(0, cut)
  // Then any block of "> " lines left at the end.
  const lines = own.replace(/\s+$/, '').split('\n')
  let end = lines.length
  while (end > 0 && /^\s*>/.test(lines[end - 1]!)) end--
  if (end < lines.length && lines.length - end >= 2) own = lines.slice(0, end).join('\n')
  own = own.replace(/\s+$/, '')
  if (own.length === text.replace(/\s+$/, '').length || !own.trim()) return { text, quoted: false }
  return { text: own, quoted: true }
}

/** A thread's result stays under this, safely inside the 40,000 characters a tool result can carry. */
const THREAD_RESULT_CHARS = 36_000
/** What an older message keeps when a long thread has to be cut down. */
const OLDER_MESSAGE_CHARS = 600

type ThreadMessage = Omit<ReturnType<typeof messageSummary>, 'text' | 'truncated' | 'totalChars'> & {
  text: string
  truncated?: boolean
  totalChars?: number
  draftId?: string
  quoteRemoved?: boolean
}

/** Cut a long thread down to size: older messages first, the newest last. */
export function fitThread<T extends { messages: ThreadMessage[] }>(result: T, max = THREAD_RESULT_CHARS): T & { note?: string } {
  const size = () => JSON.stringify(result).length
  if (size() <= max) return result
  // Room for the truncated markers and the note added after the cutting.
  const limit = max - 600
  const msgs = result.messages
  const shorten = (m: ThreadMessage, keep: number) => {
    const text = String(m.text ?? '')
    if (text.length <= keep) return
    m.totalChars = m.totalChars ?? text.length
    m.text = text.slice(0, keep)
    m.truncated = true
  }
  // Older messages down to a short excerpt, oldest first, until it fits.
  for (let i = 0; i < msgs.length - 1 && size() > limit; i++) shorten(msgs[i]!, OLDER_MESSAGE_CHARS)
  // Then the newest, to whatever room is left.
  const newest = msgs[msgs.length - 1]
  if (newest && size() > limit) shorten(newest, Math.max(String(newest.text ?? '').length - (size() - limit) - 100, OLDER_MESSAGE_CHARS))
  // Still too big (dozens of messages): leave the oldest out.
  let dropped = 0
  while (msgs.length > 1 && size() > limit) {
    msgs.shift()
    dropped++
  }
  const parts = [
    (result as { note?: string }).note,
    'This is a long thread, so older messages are cut short (truncated: true). Call read_thread with last set to a small number for fewer, fuller messages.',
    dropped ? `The ${dropped} oldest shown ${dropped === 1 ? 'message was' : 'messages were'} left out to fit.` : undefined,
  ].filter(Boolean)
  return Object.assign(result, { note: parts.join(' ') })
}

async function readThread(c: Ctx, a: Obj) {
  const id = requiredId(a, 'threadId')
  const t = await getJson(c, `/threads/${id}`, { format: 'full' })
  const all = (t.messages as Obj[] | undefined) ?? []
  const last = Math.min(Math.max(Math.floor(Number(a.last) || 30), 1), 30)
  const shown = all.slice(-last)
  // A draft is rewritten by its draft id, which a thread doesn't carry, so look those up.
  const drafts = shown.some((m) => ((m.labelIds as string[] | undefined) ?? []).includes('DRAFT')) ? await draftIds(c) : new Map<string, string>()
  const first = String(all[0]?.id ?? '')
  const messages = shown.map((m): ThreadMessage => {
    const s: ThreadMessage = { ...messageSummary(m), ...(drafts.has(String(m.id)) ? { draftId: drafts.get(String(m.id)) } : {}) }
    // Every reply quotes the emails before it, which are in the thread already. The first message
    // keeps its quote: that can be the only copy of a conversation that started somewhere else.
    if (String(m.id) !== first && typeof s.text === 'string') {
      const own = withoutQuote(s.text)
      if (own.quoted) Object.assign(s, { text: own.text, quoteRemoved: true })
    }
    return s
  })
  return fitThread({
    threadId: id,
    subject: header(all[0]?.payload, 'Subject'),
    link: threadLink(c, id),
    totalMessages: all.length,
    ...(shown.length < all.length ? { note: `Showing the last ${shown.length} of ${all.length} messages.` } : {}),
    messages,
  })
}

/** Message id to draft id, for the mailbox's most recent drafts. */
async function draftIds(c: Ctx) {
  const map = new Map<string, string>()
  let pageToken: string | undefined
  for (let page = 0; page < 3; page++) {
    const j = await getJson(c, '/drafts', { maxResults: 100, pageToken })
    for (const d of (j.drafts as Obj[] | undefined) ?? []) if (d.message?.id) map.set(String(d.message.id), String(d.id))
    pageToken = j.nextPageToken as string | undefined
    if (!pageToken) break
  }
  return map
}

async function readAttachment(c: Ctx, a: Obj) {
  const messageId = requiredId(a, 'messageId')
  const m = await getJson(c, `/messages/${messageId}`, { format: 'full' })
  const { attachments } = messageContent(m.payload)
  const partId = str(a.partId)
  const filename = str(a.filename)
  if (!partId && !filename) throw invalid('Pass filename or partId.', 'read_thread lists the attachments on each message.')
  const matches = attachments.filter((x) => (partId ? x.partId === partId : x.filename.toLowerCase() === filename!.toLowerCase()))
  if (!matches.length) {
    throw new AppError('not_found', `That message has no attachment ${partId ? `with partId ${partId}` : `named "${filename}"`}.`, {
      hint: attachments.length ? `It has: ${attachments.map((x) => `${x.filename} (partId ${x.partId})`).join(', ')}.` : 'The message has no attachments.',
    })
  }
  if (matches.length > 1) throw invalid(`That message has ${matches.length} attachments named "${filename}".`, `Pass partId: ${matches.map((x) => x.partId).join(', ')}.`)
  const att = matches[0]!
  const info = { messageId, partId: att.partId, filename: att.filename, mimeType: att.mimeType, size: att.size }
  if (att.size > ATTACHMENT_LIMIT) {
    throw new AppError('too_large', `${att.filename} is ${Math.round(att.size / 1024 / 1024)} MB, over the 25 MB this can read.`, { hint: 'Open it in Gmail instead.' })
  }
  const ext = att.filename.includes('.') ? att.filename.split('.').pop()!.toLowerCase() : ''
  const isText = TEXT_MIME.test(att.mimeType) || ['txt', 'md', 'csv', 'json', 'xml', 'log', 'ics', 'yaml', 'yml', 'html', 'htm'].includes(ext)
  if (!isText && !PARSE_EXT.has(ext)) return { ...info, note: "This kind of file can't be read as text. Open it in Gmail." }

  // Inline parts carry their bytes; the rest are fetched by attachment id.
  const part = findPart(m.payload, att.partId)
  const data: string | undefined = part?.body?.data ?? (att.attachmentId ? (await getJson(c, `/messages/${messageId}/attachments/${att.attachmentId}`)).data : undefined)
  if (!data) return { ...info, note: 'Gmail returned no content for this attachment.' }
  const bytes = bytesFromBase64Url(data)
  if (isText) {
    const raw = new TextDecoder().decode(bytes)
    return { ...info, ...cap(ext === 'html' || ext === 'htm' || att.mimeType === 'text/html' ? htmlToText(raw) : raw, ATTACHMENT_CHARS) }
  }
  const markdown = c.parse ? await c.parse(bytes.buffer as ArrayBuffer, ext, att.mimeType) : null
  if (markdown === null) {
    return { ...info, note: "This workspace can't parse PDFs and Office files yet. Connecting Context.dev turns that on." }
  }
  return { ...info, ...cap(markdown, ATTACHMENT_CHARS) }
}

function findPart(p: Obj | undefined, partId: string): Obj | undefined {
  if (!p) return undefined
  if (String(p.partId ?? '') === partId && p.filename) return p
  for (const child of (p.parts as Obj[] | undefined) ?? []) {
    const hit = findPart(child, partId)
    if (hit) return hit
  }
  return undefined
}

async function listLabels(c: Ctx) {
  const j = await getJson(c, '/labels')
  const labels = ((j.labels as Obj[] | undefined) ?? [])
    .map((l) => ({ id: String(l.id), name: String(l.name), type: l.type === 'system' ? 'system' : 'user' }))
    .sort((x, y) => (x.type === y.type ? x.name.localeCompare(y.name) : x.type === 'user' ? -1 : 1))
  return { labels }
}

// ---------------------------------------------------------------------------
// Writing drafts

const ADDRESS = /^[^\s<>@,;"]+@[^\s<>@,;"]+\.[^\s<>@,;"]+$/

/** "Jane Doe <jane@acme.com>, bob@x.com" → the bare addresses. */
export function addressesIn(headerValue: string | undefined) {
  if (!headerValue) return []
  // Commas inside a quoted display name don't split addresses.
  const parts = headerValue.match(/(?:"[^"]*"|[^,])+/g) ?? []
  return parts.map((p) => (/<([^<>]+)>/.exec(p)?.[1] ?? p).trim().toLowerCase()).filter((x) => ADDRESS.test(x))
}

function addressList(v: unknown, key: string) {
  if (v === undefined || v === null || v === '') return []
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : null
  if (!list) throw invalid(`${key} must be a list of email addresses.`)
  return list.map((raw) => {
    const s = String(raw).trim()
    const addr = (/<([^<>]+)>/.exec(s)?.[1] ?? s).trim()
    // No line breaks or separators, so an address can't add headers of its own.
    if (!ADDRESS.test(addr)) throw invalid(`"${s.slice(0, 80)}" in ${key} isn't an email address.`)
    return addr
  })
}

/** A header value that is safe to put on one line: RFC 2047 when it isn't plain ASCII. */
function headerText(s: string) {
  const one = s.replace(/[\r\n]+/g, ' ').trim()
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(one)) return one
  const bytes = new TextEncoder().encode(one)
  const words: string[] = []
  // 39 bytes is 52 base64 characters: an encoded word of 64, which fits a 76-character line after "Subject: ".
  for (let i = 0; i < bytes.length; ) {
    let end = Math.min(i + 39, bytes.length)
    // Don't split a UTF-8 character across two words.
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
    words.push(`=?UTF-8?B?${base64(bytes.subarray(i, end))}?=`)
    i = end
  }
  return words.join('\r\n ')
}

function base64Body(text: string) {
  return (base64(new TextEncoder().encode(text.replace(/\r?\n/g, '\r\n'))).match(/.{1,76}/g) ?? []).join('\r\n')
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** An RFC 822 message, plain text, or with an HTML twin when there is an HTML signature to carry. */
export function buildMime(m: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; signatureHtml?: string; inReplyTo?: string; references?: string }) {
  const headers = [
    m.to.length ? `To: ${m.to.join(', ')}` : '',
    m.cc.length ? `Cc: ${m.cc.join(', ')}` : '',
    m.bcc.length ? `Bcc: ${m.bcc.join(', ')}` : '',
    `Subject: ${headerText(m.subject)}`,
    m.inReplyTo ? `In-Reply-To: ${m.inReplyTo.replace(/[\r\n]+/g, ' ')}` : '',
    m.references ? `References: ${m.references.replace(/[\r\n]+/g, ' ')}` : '',
    'MIME-Version: 1.0',
  ].filter(Boolean)
  const body = m.body.replace(/\r\n/g, '\n').trimEnd()
  if (!m.signatureHtml) {
    return [...headers, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', base64Body(body)].join('\r\n')
  }
  const boundary = `bs_${crypto.randomUUID().replace(/-/g, '')}`
  const plain = `${body}\n\n${htmlToText(m.signatureHtml)}`
  const html = `<div dir="ltr">${escapeHtml(body).replace(/\n/g, '<br>')}</div><br><div class="gmail_signature">${m.signatureHtml}</div>`
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Body(plain),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Body(html),
    `--${boundary}--`,
  ].join('\r\n')
}

/** The signature Gmail would add to mail from the primary address. Empty when there is none. */
async function primarySignature(c: Ctx) {
  const j = await getJson(c, '/settings/sendAs').catch(() => null)
  const list = (j?.sendAs as Obj[] | undefined) ?? []
  const main = list.find((s) => s.isDefault) ?? list.find((s) => s.isPrimary)
  return str(main?.signature)
}

async function createDraft(c: Ctx, a: Obj) {
  const body = typeof a.body === 'string' ? a.body : ''
  if (!body.trim()) throw invalid('Pass body: the text of the email.')
  let to = addressList(a.to, 'to')
  let cc = addressList(a.cc, 'cc')
  const bcc = addressList(a.bcc, 'bcc')
  let subject = str(a.subject)
  let threadId: string | undefined
  let inReplyTo: string | undefined
  let references: string | undefined

  if (str(a.replyTo)) {
    const replyTo = requiredId(a, 'replyTo')
    const m = await getJson(c, `/messages/${replyTo}`, {
      format: 'metadata',
      metadataHeaders: ['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Message-ID', 'References'],
    })
    threadId = m.threadId ? String(m.threadId) : undefined
    inReplyTo = header(m.payload, 'Message-ID')
    references = [header(m.payload, 'References'), inReplyTo].filter(Boolean).join(' ') || undefined
    const original = header(m.payload, 'Subject') ?? ''
    subject ??= /^re:/i.test(original) ? original : `Re: ${original}`
    const me = (c.email ?? (await getJson(c, '/profile')).emailAddress ?? '').toLowerCase()
    const sender = addressesIn(header(m.payload, 'Reply-To') ?? header(m.payload, 'From'))
    // Replying to your own message answers the people it went to.
    const fromMe = sender.length > 0 && sender.every((x) => x === me)
    if (!to.length) to = fromMe ? addressesIn(header(m.payload, 'To')) : sender
    if (a.replyAll === true) {
      const taken = new Set([me, ...to.map((x) => x.toLowerCase()), ...cc.map((x) => x.toLowerCase())])
      const others = [...(fromMe ? [] : addressesIn(header(m.payload, 'To'))), ...addressesIn(header(m.payload, 'Cc'))]
      for (const x of others) {
        if (taken.has(x)) continue
        taken.add(x)
        cc.push(x)
      }
    }
  }
  if (!subject) throw invalid('Pass subject, or replyTo to keep a thread subject.')
  to = [...new Set(to)]
  cc = [...new Set(cc)]

  const signatureHtml = a.signature === false ? undefined : await primarySignature(c)
  const raw = base64(new TextEncoder().encode(buildMime({ to, cc, bcc, subject, body, signatureHtml, inReplyTo, references })))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const res = await call(c, `${GMAIL_API}/drafts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { raw, ...(threadId ? { threadId } : {}) } }),
  })
  const draft = (await res.json()) as Obj
  const draftThread = String(draft.message?.threadId ?? threadId ?? '')
  return {
    ok: true,
    draftId: draft.id,
    messageId: draft.message?.id,
    threadId: draftThread || undefined,
    to,
    cc: cc.length ? cc : undefined,
    bcc: bcc.length ? bcc : undefined,
    subject,
    signature: !!signatureHtml,
    sent: false,
    link: draftThread ? threadLink(c, draftThread) : undefined,
    note: 'Saved as a draft. Nothing was sent: the person sends it from Gmail.',
  }
}

async function updateDraft(c: Ctx, a: Obj) {
  const body = typeof a.body === 'string' ? a.body : ''
  if (!body.trim()) throw invalid('Pass body: the new text of the draft.')
  let draftId = str(a.draftId) ? requiredId(a, 'draftId') : undefined
  if (!draftId) {
    if (!str(a.messageId)) throw invalid('Pass draftId or messageId.', 'read_thread gives a draftId on each message marked draft.')
    const messageId = requiredId(a, 'messageId')
    draftId = (await draftIds(c)).get(messageId)
    if (!draftId) {
      throw new AppError('not_found', "That message isn't one of this mailbox's recent drafts.", {
        hint: 'Read the thread again: a draft gets a new id each time it is saved. If it was sent or deleted, save a new one with create_draft.',
      })
    }
  }
  const old = await getJson(c, `/drafts/${draftId}`, { format: 'full' })
  const p = old.message?.payload as Obj | undefined
  const labels = (old.message?.labelIds as string[] | undefined) ?? []
  if (!labels.includes('DRAFT')) throw invalid('That is not a draft any more.', 'It may have been sent. Read the thread again.')

  const keep = (key: string, hdr: string) => (a[key] === undefined || a[key] === null ? addressesIn(header(p, hdr)) : addressList(a[key], key))
  const to = keep('to', 'To')
  const cc = keep('cc', 'Cc')
  const bcc = keep('bcc', 'Bcc')
  const subject = str(a.subject) ?? header(p, 'Subject') ?? ''
  if (!subject) throw invalid('The draft has no subject. Pass subject.')

  // Keep the signature the draft had: add it back when the old text ended with it, unless told otherwise.
  const sig = a.signature === false ? undefined : await primarySignature(c)
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()
  const had = !!sig && flat(messageContent(p).text).includes(flat(htmlToText(sig)).slice(0, 80))
  const signatureHtml = sig && (a.signature === true || had) ? sig : undefined

  const raw = base64(new TextEncoder().encode(buildMime({ to, cc, bcc, subject, body, signatureHtml, inReplyTo: header(p, 'In-Reply-To'), references: header(p, 'References') })))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const threadId = old.message?.threadId ? String(old.message.threadId) : undefined
  const res = await call(c, `${GMAIL_API}/drafts/${draftId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { raw, ...(threadId ? { threadId } : {}) } }),
  })
  const draft = (await res.json()) as Obj
  const draftThread = String(draft.message?.threadId ?? threadId ?? '')
  return {
    ok: true,
    draftId: draft.id ?? draftId,
    messageId: draft.message?.id,
    threadId: draftThread || undefined,
    to,
    cc: cc.length ? cc : undefined,
    bcc: bcc.length ? bcc : undefined,
    subject,
    signature: !!signatureHtml,
    sent: false,
    link: draftThread ? threadLink(c, draftThread) : undefined,
    note: 'The draft was rewritten in place. Nothing was sent: the person sends it from Gmail.',
  }
}

// ---------------------------------------------------------------------------
// New mail, for Gmail triggers (gmail-trigger.ts)

function ctxFor(deps: GmailDeps): Ctx {
  return { ...deps, f: deps.fetch ?? ((input, init) => fetch(input, init)) }
}

/** The mailbox's address and where its history is now. */
export async function gmailProfile(deps: GmailDeps): Promise<{ email: string; historyId: string }> {
  const j = await getJson(ctxFor(deps), '/profile')
  return { email: String(j.emailAddress ?? ''), historyId: String(j.historyId ?? '') }
}

/**
 * Ask Gmail to announce changes to these labels on a Pub/Sub topic. A watch
 * lasts seven days; Google asks for it to be renewed once a day.
 */
export async function gmailWatch(deps: GmailDeps, topic: string, labelIds: string[]): Promise<{ historyId: string; expiresAt: number }> {
  const c = ctxFor(deps)
  const body = labelIds.length ? { topicName: topic, labelIds, labelFilterBehavior: 'INCLUDE' } : { topicName: topic }
  const res = await call(c, `${GMAIL_API}/watch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const j = (await res.json()) as Obj
  return { historyId: String(j.historyId ?? ''), expiresAt: Number(j.expiration ?? Date.now() + 7 * 86_400_000) }
}

export async function gmailStopWatch(deps: GmailDeps) {
  await call(ctxFor(deps), `${GMAIL_API}/stop`, { method: 'POST' })
}

/** A message that came into the mailbox, or a label someone added to one, in history order. */
export type MailEvent = { messageId: string; threadId: string; labelIds: string[]; addedLabel?: string; historyId: string }

/**
 * What happened in the mailbox since `startHistoryId`: new messages and added
 * labels. `expired` means Gmail no longer has history that far back (about a
 * week), so the caller starts again from now.
 */
export async function gmailChanges(
  deps: GmailDeps,
  startHistoryId: string,
  maxPages = 10,
): Promise<{ events: MailEvent[]; historyId: string; complete: boolean } | { expired: true }> {
  const c = ctxFor(deps)
  const events: MailEvent[] = []
  let pageToken: string | undefined
  let latest = startHistoryId
  for (let page = 0; page < maxPages; page++) {
    let j: Obj
    try {
      j = await getJson(c, '/history', { startHistoryId, historyTypes: ['messageAdded', 'labelAdded'], maxResults: 500, pageToken })
    } catch (err) {
      if (err instanceof GmailApiError && err.status === 404) return { expired: true }
      throw err
    }
    for (const h of (j.history as Obj[] | undefined) ?? []) {
      const hid = String(h.id ?? '')
      for (const a of (h.messagesAdded as Obj[] | undefined) ?? []) {
        const m = a.message as Obj | undefined
        if (m?.id) events.push({ messageId: String(m.id), threadId: String(m.threadId ?? ''), labelIds: (m.labelIds as string[] | undefined) ?? [], historyId: hid })
      }
      for (const a of (h.labelsAdded as Obj[] | undefined) ?? []) {
        const m = a.message as Obj | undefined
        if (!m?.id) continue
        for (const label of (a.labelIds as string[] | undefined) ?? []) {
          events.push({ messageId: String(m.id), threadId: String(m.threadId ?? ''), labelIds: (m.labelIds as string[] | undefined) ?? [], addedLabel: label, historyId: hid })
        }
      }
    }
    if (j.historyId) latest = String(j.historyId)
    pageToken = j.nextPageToken ? String(j.nextPageToken) : undefined
    if (!pageToken) return { events, historyId: latest, complete: true }
  }
  // More than maxPages of history: hand back what was read. The caller saves the last history id it got through.
  return { events, historyId: events.at(-1)?.historyId ?? startHistoryId, complete: false }
}

/** The mailbox's labels, system and the person's own. */
export async function gmailLabels(deps: GmailDeps) {
  return (await listLabels(ctxFor(deps))).labels
}

/** The newest email with this label, for running a Gmail trigger by hand. */
export async function gmailLatestMessageId(deps: GmailDeps, label: string) {
  const j = await getJson(ctxFor(deps), '/messages', { labelIds: [label], maxResults: 10 })
  const ids = ((j.messages as Obj[] | undefined) ?? []).map((m) => String(m.id))
  return ids[0] ?? null
}

/** Emails a Gmail trigger never starts on: its own sent mail, drafts, spam and trash. */
const NEVER = new Set(['SENT', 'DRAFT', 'SPAM', 'TRASH'])
const BULK = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL'])

/** Whether this change in the mailbox starts this trigger. */
export function startsTrigger(on: { label: string; promotions?: boolean }, e: MailEvent) {
  const label = on.label || 'INBOX'
  if (e.addedLabel) {
    // A label put on an older email counts for a trigger on that label. Moving mail back to the inbox doesn't count as new mail.
    if (label === 'INBOX' || e.addedLabel !== label) return false
  } else if (!e.labelIds.includes(label)) {
    return false
  }
  if (e.labelIds.some((l) => NEVER.has(l))) return false
  if (!on.promotions && e.labelIds.some((l) => BULK.has(l))) return false
  return true
}

/** The run a message starts for a trigger. The same message never starts the same trigger twice. */
export function gmailRunId(triggerId: string, messageId: string) {
  return `run_gm_${triggerId.replace(/^ftr_/, '')}_${messageId}`.slice(0, 100)
}

/** One email as a Gmail trigger hands it to a flow: who, what, the text and a link. */
export async function gmailMessageForTrigger(deps: GmailDeps, messageId: string) {
  const c = ctxFor(deps)
  const m = await getJson(c, `/messages/${encodeURIComponent(messageId)}`, { format: 'full' })
  const s = messageSummary(m)
  return {
    ...s,
    threadId: String(m.threadId ?? ''),
    replyToAddress: header(m.payload, 'Reply-To'),
    messageIdHeader: header(m.payload, 'Message-ID') ?? header(m.payload, 'Message-Id'),
    snippet: typeof m.snippet === 'string' ? m.snippet : undefined,
    link: threadLink(c, String(m.threadId ?? messageId)),
    automated: isAutomated(m.payload),
  }
}

/** Mailing lists, bulk mail and auto-replies, by the headers they carry. */
export function isAutomated(payload: Obj | undefined) {
  const auto = (header(payload, 'Auto-Submitted') ?? '').toLowerCase()
  return !!header(payload, 'List-Unsubscribe') || !!header(payload, 'List-Id') || /bulk|list|junk/i.test(header(payload, 'Precedence') ?? '') || (!!auto && auto !== 'no')
}

// A Map, so a tool name like "constructor" can't reach Object.prototype.
const RUNNERS = new Map<string, (c: Ctx, a: Obj) => Promise<unknown>>([
  ['search_threads', searchThreads],
  ['read_thread', readThread],
  ['read_attachment', readAttachment],
  ['list_labels', listLabels],
  ['create_draft', createDraft],
  ['update_draft', updateDraft],
])

export async function runGmailTool(deps: GmailDeps, tool: string, args: Obj) {
  // Workers' fetch throws "Illegal invocation" when called as a method of another object.
  const c: Ctx = { ...deps, f: deps.fetch ?? ((input, init) => fetch(input, init)) }
  const run = RUNNERS.get(tool)
  if (!run) throw invalid(`Gmail has no tool "${tool}".`, `Use one of: ${TOOLS.map((t) => t.name).join(', ')}.`)
  try {
    return await run(c, args ?? {})
  } catch (err) {
    throw gmailFailure(err, deps.reconnectHint)
  }
}
