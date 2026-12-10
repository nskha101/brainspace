import { APIError } from 'better-auth/api'
import { and, count, eq } from 'drizzle-orm'
import { hmacSign, hmacVerify, newId } from './crypto'
import { getDb, signupRequest, user, type SignupStatus } from './db'
import { appUrl, background, getEnv } from './env'

export const DOMAIN_NOT_ALLOWED = 'EMAIL_DOMAIN_NOT_ALLOWED'

export const NEEDS_APPROVAL = 'SIGNUP_NEEDS_APPROVAL'
export const SIGNUP_DENIED = 'SIGNUP_DENIED'

export type SignupVia = 'Google' | 'email link'

/** Email domains that may sign in. Empty means anyone can. */
export function allowedDomains(): string[] {
  return (getEnv().ALLOWED_EMAIL_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
}

export function isAllowedEmail(email: string): boolean {
  const domains = allowedDomains()
  if (!domains.length) return true
  const domain = email.trim().toLowerCase().split('@').pop() ?? ''
  return domains.includes(domain)
}

/**
 * Stops sign-ins from outside the allowed domains and tells the team in Slack.
 * Better Auth turns the thrown error into the login form's error message, or
 * into `?error=EMAIL_DOMAIN_NOT_ALLOWED` on the Google callback redirect.
 */
export function assertAllowedEmail(email: string, via: SignupVia, name?: string) {
  if (isAllowedEmail(email)) return
  const domains = allowedDomains()
  background(postAlert(`Blocked a Brainspace sign-in from ${who(email, name)} via ${via}. Only ${domains.join(', ')} accounts can sign in.`))
  throw new APIError('FORBIDDEN', {
    code: DOMAIN_NOT_ALLOWED,
    message: `Brainspace is only open to ${domains.map((d) => `@${d}`).join(', ')} accounts right now.`,
  })
}

/**
 * Stops one person or one address from being sent a flood of sign-in emails.
 * Both limiters are Cloudflare rate-limit bindings (per minute, per location).
 */
export async function assertMagicLinkAllowed(email: string, ip: string | null) {
  const env = getEnv()
  const checks = [env.MAGIC_LINK_EMAIL_LIMIT.limit({ key: email.trim().toLowerCase() })]
  if (ip) checks.push(env.MAGIC_LINK_IP_LIMIT.limit({ key: ip }))
  const results = await Promise.all(checks)
  if (results.every((r) => r.success)) return
  throw new APIError('TOO_MANY_REQUESTS', {
    message: 'Too many sign-in links were requested. Wait a minute and try again.',
  })
}

/** Which sign-in created the account, from the auth endpoint that ran. */
export function signupVia(path: string | undefined): SignupVia | undefined {
  if (!path) return undefined
  if (path.includes('magic-link')) return 'email link'
  if (path.startsWith('/callback') || path.startsWith('/sign-in/social')) return 'Google'
  return undefined
}

/** Tells the team in Slack that someone new signed up. */
export function notifySignup(u: { email: string; name?: string | null }, via?: SignupVia) {
  background(
    (async () => {
      const [row] = await getDb().select({ n: count() }).from(user)
      const n = row?.n ?? 0
      const total = n ? ` That's ${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'} so far.` : ''
      await postAlert(`New Brainspace sign-up: ${who(u.email, u.name)}${via ? ` via ${via}` : ''}.${total}`)
    })(),
  )
}

const slackEsc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)

function who(email: string, name?: string | null) {
  return name?.trim() ? `${slackEsc(name.trim())} (${slackEsc(email)})` : slackEsc(email)
}

type SlackReply = { ok?: boolean; error?: string; ts?: string; channel?: string }

async function slack(method: 'chat.postMessage' | 'chat.update', body: Record<string, unknown>): Promise<SlackReply | null> {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getEnv().SLACK_BOT_TOKEN}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ unfurl_links: false, ...body }),
  })
  const reply = (await res.json().catch(() => null)) as SlackReply | null
  if (!reply?.ok) console.error('[signups] slack failed', method, res.status, reply?.error, body.text)
  return reply?.ok ? reply : null
}

async function postAlert(text: string, blocks?: unknown[]) {
  const env = getEnv()
  if (!env.SLACK_BOT_TOKEN || !env.SLACK_ALERT_CHANNEL) {
    console.log(`[signups] Slack not configured. ${text}`)
    return null
  }
  return slack('chat.postMessage', { channel: env.SLACK_ALERT_CHANNEL, text, ...(blocks ? { blocks } : {}) })
}

// ------------------------------------------------------------------ approval

const list = (s: string | undefined) =>
  (s ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)

const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } })

async function decisionUrl(id: string, action: 'approve' | 'deny') {
  const sig = await hmacSign(`signup:${id}:${action}`)
  return `${appUrl()}/api/signups/decide?id=${encodeURIComponent(id)}&do=${action}&sig=${encodeURIComponent(sig)}`
}

/**
 * Lets a new person in only when their email is on an open domain or an approver has said
 * yes. The first try files a request and posts a card in Slack with Approve and Deny.
 * People who already have an account are never asked: this runs before an account is made.
 */
export async function assertApproved(email: string, via: SignupVia, name?: string | null) {
  const open = list(getEnv().SIGNUP_OPEN_DOMAINS)
  if (!open.length) return
  const address = email.trim().toLowerCase()
  if (open.includes(address.split('@').pop() ?? '')) return
  const db = getDb()
  // An email link is asked for by people who have an account too.
  if (via === 'email link') {
    const [has] = await db.select({ id: user.id }).from(user).where(eq(user.email, address))
    if (has) return
  }
  const [made] = await db
    .insert(signupRequest)
    .values({ id: newId('sr'), email: address, name: name?.trim() || null, via })
    .onConflictDoNothing()
    .returning()
  const [req] = made ? [made] : await db.select().from(signupRequest).where(eq(signupRequest.email, address))
  if (req?.status === 'approved') return
  if (made) {
    // Awaited, so the card is in Slack before the person is told to wait.
    const text = `${who(address, name)} wants to sign up for Brainspace via ${via}.`
    const posted = await postAlert(text, [
      section(text),
      {
        type: 'actions',
        elements: [
          { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, url: await decisionUrl(made.id, 'approve') },
          { type: 'button', style: 'danger', text: { type: 'plain_text', text: 'Deny' }, url: await decisionUrl(made.id, 'deny') },
        ],
      },
    ]).catch((err) => (console.error('[signups] could not post the request', err), null))
    if (posted?.ts) await db.update(signupRequest).set({ slackChannel: posted.channel ?? null, slackTs: posted.ts }).where(eq(signupRequest.id, made.id))
  }
  if (req?.status === 'denied') throw new APIError('FORBIDDEN', { code: SIGNUP_DENIED, message: "Your request to join Brainspace wasn't approved." })
  throw new APIError('FORBIDDEN', {
    code: NEEDS_APPROVAL,
    message: "Your request to join Brainspace is waiting for approval. We'll email you when you're in.",
  })
}

const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
      `<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1a1a1a"><h1 style="font-size:1.25rem">${title}</h1><p>${body}</p></body>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )

/**
 * GET /api/signups/decide: where the card's Approve and Deny buttons lead. The link is
 * signed, and it only works for an approver who is signed in to Brainspace, so a link that
 * leaks from Slack, or that Slack fetches for a preview, decides nothing.
 */
export async function handleDecision(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const id = url.searchParams.get('id') ?? ''
  const action = url.searchParams.get('do')
  const sig = url.searchParams.get('sig') ?? ''
  if ((action !== 'approve' && action !== 'deny') || !id || !(await hmacVerify(`signup:${id}:${action}`, sig))) {
    return page("That link isn't valid", 'Use the buttons on the request in Slack.', 400)
  }
  const { sessionUser } = await import('./web-actor')
  const me = await sessionUser(req.headers).catch(() => null)
  if (!me) {
    return page('Sign in first', `<a href="${appUrl()}/login">Sign in to Brainspace</a>, then press the button in Slack again.`, 401)
  }
  if (!list(getEnv().SIGNUP_APPROVERS).includes(me.email.toLowerCase())) {
    return page("You can't decide this", `${slackEsc(me.email)} isn't one of the people who approve sign-ups.`, 403)
  }
  const db = getDb()
  const status: SignupStatus = action === 'approve' ? 'approved' : 'denied'
  const [req0] = await db.select().from(signupRequest).where(eq(signupRequest.id, id))
  if (!req0) return page('That request is gone', 'Nothing was changed.', 404)
  const email = slackEsc(req0.email)
  if (req0.status === status) return page(`Already ${status}`, `${email} was ${status} by ${slackEsc(req0.decidedBy ?? 'someone')}.`)
  // The status is in the condition, so two clicks at once make one change and send one email.
  const [changed] = await db
    .update(signupRequest)
    .set({ status, decidedBy: me.email, decidedAt: new Date() })
    .where(and(eq(signupRequest.id, id), eq(signupRequest.status, req0.status)))
    .returning()
  if (!changed) return page('Someone else just decided this', 'Open the request in Slack to see where it stands.', 409)

  if (changed.slackChannel && changed.slackTs) {
    const text = `${who(changed.email, changed.name)} asked to sign up for Brainspace via ${changed.via ?? 'the login page'}. ${status === 'approved' ? 'Approved' : 'Denied'} by ${slackEsc(me.name || me.email)}.`
    const other = status === 'approved' ? 'deny' : 'approve'
    background(
      (async () => {
        await slack('chat.update', {
          channel: changed.slackChannel,
          ts: changed.slackTs,
          text,
          blocks: [
            section(text),
            { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: status === 'approved' ? 'Deny instead' : 'Approve instead' }, url: await decisionUrl(id, other) }] },
          ],
        })
      })().catch((err) => console.error('[signups] could not update the request', err)),
    )
  }
  if (status === 'approved') {
    const { sendEmail, signupApprovedEmail } = await import('./email')
    background(sendEmail({ to: changed.email, ...signupApprovedEmail(`${appUrl()}/login`) }).catch((err) => console.error('[signups] could not email', changed.email, err)))
    return page('Approved', `${email} can sign in now, and has been emailed to say so.`)
  }
  return page('Denied', `${email} can't sign up. People who already have an account aren't affected.`)
}
