/**
 * Gmail triggers: a flow run for each new email in a mailbox.
 *
 * Each mailbox with a Gmail trigger on gets a gmail_mailbox row. Brainspace
 * keeps its own place in Gmail's history of the mailbox (historyId) and, on a
 * check, reads what was added since, starts a run per new email for every
 * trigger it matches, and moves the place on.
 *
 * Checks happen two ways:
 * - Push. With a Pub/Sub topic on the Gmail connection, each mailbox has a
 *   Gmail watch on that topic, and a push subscription posts to
 *   /api/gmail/push/<signed connection id> within seconds of a change. The push
 *   only says "this mailbox changed", so a forged one can't make anything up.
 * - The cron tick, every minute without a topic, and every 10 minutes with one
 *   in case a push went missing. The tick also renews watches once a day, as
 *   Google asks (a watch lasts seven days).
 *
 * A run's id comes from the trigger and the message, so a message starts at
 * most one run per trigger, however often it is seen.
 */
import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { connection, flowRun, flowTrigger, getDb, gmailMailbox, type GmailTriggerOn, type Json } from '../db'
import { newId } from '../crypto'
import { AppError } from '../errors'
import { gmailAccess } from './connections'
import { GmailApiError, gmailChanges, gmailMessageForTrigger, gmailProfile, gmailRunId, gmailStopWatch, gmailWatch, startsTrigger } from './gmail'

export { gmailRunId, startsTrigger }

type MailboxRow = typeof gmailMailbox.$inferSelect
type TriggerRow = typeof flowTrigger.$inferSelect

/** No push topic: how often a mailbox is checked. */
const POLL_MS = 60_000
/** With a push topic: the safety-net check, for a push that went missing. */
const SAFETY_MS = 10 * 60_000
/** Google asks for a watch to be renewed once a day. */
const RENEW_MS = 24 * 3600_000
/** After an error that needs someone to act (a revoked sign-in), wait this long before trying again. */
const BROKEN_MS = 15 * 60_000
/** A check holds the mailbox this long at most, so a check that died frees it. */
const LEASE_MS = 120_000
/** Runs of one Gmail trigger going at once. More new mail waits for the next check. */
const MAX_RUNS_PER_TRIGGER = 3
/** Runs one check starts at most. The rest wait for the next check, which comes at once. */
const MAX_STARTS_PER_CHECK = 15

/** The labels a mailbox's watch covers: every label its triggers listen on. */
function watchLabels(triggers: TriggerRow[]) {
  return [...new Set(triggers.map((t) => t.gmail?.label || 'INBOX'))].sort()
}

const sameLabels = (a: string[] | null | undefined, b: string[]) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify(b)

/** The sign-in is gone or refused: nothing changes until someone signs in again. */
function signedOut(err: unknown) {
  return (err instanceof GmailApiError && err.status === 401) || (err instanceof AppError && err.code === 'unauthorized')
}

function describe(err: unknown) {
  const e = err as Error
  if (err instanceof GmailApiError && err.status === 401) return 'Google rejected the Gmail sign-in. Sign in again on the Connections page.'
  return String(e?.message ?? err).slice(0, 300)
}

/** The Gmail triggers that are on for a mailbox. */
async function triggersFor(connectionId: string, key: string) {
  const rows = await getDb()
    .select()
    .from(flowTrigger)
    .where(and(eq(flowTrigger.kind, 'gmail'), eq(flowTrigger.enabled, true), sql`json_extract(${flowTrigger.gmail}, '$.connectionId') = ${connectionId}`))
  // A team mailbox (one shared sign-in) is everyone's who can use the connection. A personal one is only its owner's.
  return rows.filter((t) => key === '' || t.runAsUserId === key)
}

/** Whether a mailbox key fits the connection's credential mode: a person's id for personal sign-ins, "" for a team one. */
const keyFits = (mode: 'shared' | 'per_user', key: string) => (mode === 'per_user') === (key !== '')

/**
 * Make a mailbox match its triggers: a row and a watch while any trigger is on,
 * nothing once none is. Safe to call any time; it only talks to Gmail when the
 * row is new or the watch has to change or be renewed.
 */
export async function syncMailbox(connectionId: string, key: string, now = new Date()) {
  const db = getDb()
  let [row] = await db.select().from(gmailMailbox).where(and(eq(gmailMailbox.connectionId, connectionId), eq(gmailMailbox.credentialKey, key)))
  const access = await gmailAccess(connectionId, key)
  // Gone, or left over from before the connection switched between team and personal sign-ins.
  const triggers = access && keyFits(access.conn.credentialMode, key) ? await triggersFor(connectionId, key) : []
  if (!triggers.length) {
    if (!row) return null
    if (row.topic && access?.deps) await gmailStopWatch(access.deps).catch(() => {})
    await db.delete(gmailMailbox).where(eq(gmailMailbox.id, row.id))
    return null
  }
  if (!row) {
    ;[row] = await db
      .insert(gmailMailbox)
      .values({ id: newId('gmb'), workspaceId: access!.conn.workspaceId, connectionId, credentialKey: key, email: access!.email ?? '', nextCheckAt: now })
      .onConflictDoNothing()
      .returning()
    if (!row) [row] = await db.select().from(gmailMailbox).where(and(eq(gmailMailbox.connectionId, connectionId), eq(gmailMailbox.credentialKey, key)))
    if (!row) return null
  }
  if (!access!.deps) {
    await db.update(gmailMailbox).set({ error: 'Nobody is signed in to this mailbox anymore. Sign in to Gmail on the Connections page.', updatedAt: now }).where(eq(gmailMailbox.id, row.id))
    return row
  }
  const deps = access!.deps
  const topic = access!.conn.pushTopic
  const labels = watchLabels(triggers)
  const set: Partial<typeof gmailMailbox.$inferInsert> = {}
  let switched = false
  if (access!.email && access!.email !== row.email) {
    // Signed in to another Google account since: a different mailbox, so a new place in its history and a new watch.
    Object.assign(set, { email: access!.email, ...(row.email ? { historyId: null, topic: null, labelIds: null, watchedAt: null, watchExpiresAt: null } : {}) })
    if (row.email) {
      switched = true
      row = { ...row, historyId: null, topic: null, labelIds: null, watchedAt: null, watchExpiresAt: null }
    }
  }
  if (topic) {
    const stale = row.topic !== topic || !sameLabels(row.labelIds, labels) || !row.watchedAt || now.getTime() - row.watchedAt.getTime() > RENEW_MS
    if (stale) {
      try {
        const w = await gmailWatch(deps, topic, labels)
        Object.assign(set, { topic, labelIds: labels, watchedAt: now, watchExpiresAt: new Date(w.expiresAt), error: null })
        if (!row.historyId && w.historyId) set.historyId = w.historyId
      } catch (err) {
        // Without a watch the mailbox is still checked every minute.
        Object.assign(set, { topic: null, labelIds: null, watchedAt: null, watchExpiresAt: null, error: `Couldn't start Gmail push (${describe(err)}). Checking every minute instead.` })
      }
    }
  } else if (row.topic) {
    await gmailStopWatch(deps).catch(() => {})
    Object.assign(set, { topic: null, labelIds: null, watchedAt: null, watchExpiresAt: null })
  }
  // Where the mailbox is now is where its triggers start: mail from before they were on doesn't count, and mail from here on does.
  if (!row.historyId && !set.historyId) {
    try {
      set.historyId = (await gmailProfile(deps)).historyId
    } catch (err) {
      set.error = describe(err)
    }
  }
  if (Object.keys(set).length) {
    ;[row] = await db
      .update(gmailMailbox)
      .set({ ...set, historyId: undefined, updatedAt: now })
      .where(eq(gmailMailbox.id, row.id))
      .returning()
    if (set.historyId !== undefined) {
      // A starting place only where none is set: a check or another start that got there first keeps theirs.
      const cond = switched ? eq(gmailMailbox.id, row!.id) : and(eq(gmailMailbox.id, row!.id), isNull(gmailMailbox.historyId))
      const [r] = await db.update(gmailMailbox).set({ historyId: set.historyId }).where(cond).returning()
      if (r) row = r
    }
  }
  return row ?? null
}

/** When the next routine check is due. */
function nextCheck(row: Pick<MailboxRow, 'topic' | 'watchExpiresAt'>, now: number) {
  const pushed = !!row.topic && !!row.watchExpiresAt && row.watchExpiresAt.getTime() > now
  return new Date(now + (pushed ? SAFETY_MS : POLL_MS))
}

/** Take the mailbox for one check. The lease's expiry doubles as its owner's token. */
async function claim(id: string, t0: number) {
  const lease = new Date(t0 + LEASE_MS)
  const [row] = await getDb()
    .update(gmailMailbox)
    .set({ leaseUntil: lease, again: false })
    .where(and(eq(gmailMailbox.id, id), or(isNull(gmailMailbox.leaseUntil), lt(gmailMailbox.leaseUntil, new Date(t0)))))
    .returning()
  return row
}

/**
 * Check a mailbox for new mail and start runs. One check at a time per
 * mailbox: a check asked for while one is going makes that one go round again.
 */
export async function checkMailbox(id: string, now = () => Date.now()) {
  const db = getDb()
  let row = await claim(id, now())
  if (!row) {
    // Busy: ask the check that's going to go round again. It may have finished in between, so try once more to take it.
    await db.update(gmailMailbox).set({ again: true }).where(eq(gmailMailbox.id, id))
    row = await claim(id, now())
    if (!row) return
  }
  for (let round = 0; ; round++) {
    const lease = row.leaseUntil!
    let next: Date
    let error: string | null = null
    let historyId = row.historyId
    let more = false
    try {
      const r = await checkOnce(row, lease.getTime() - 15_000)
      historyId = r.historyId
      error = r.error ?? null
      // More new mail than one check starts: go round again now. Held back by a limit: try again in a minute.
      more = !!r.backlog
      next = r.soon ? new Date(now() + POLL_MS) : nextCheck(row, now())
    } catch (err) {
      error = describe(err)
      next = new Date(now() + (signedOut(err) ? BROKEN_MS : POLL_MS))
    }
    const last = round >= 2
    // Only while this check still holds the mailbox: one that ran past its lease leaves the place to whoever took it over.
    const [after] = await db
      .update(gmailMailbox)
      .set({ leaseUntil: null, historyId, lastCheckAt: new Date(now()), nextCheckAt: last && more ? new Date(now()) : next, error, updatedAt: new Date() })
      .where(and(eq(gmailMailbox.id, id), eq(gmailMailbox.leaseUntil, lease)))
      .returning({ again: gmailMailbox.again })
    if (!after || !(after.again || more)) return
    if (last) {
      // Still more to do after three rounds: the next cron tick picks it up.
      await db.update(gmailMailbox).set({ nextCheckAt: new Date(now()) }).where(eq(gmailMailbox.id, id))
      return
    }
    row = await claim(id, now())
    if (!row) return
  }
}

type CheckResult = { historyId: string | null; error?: string; soon?: boolean; backlog?: boolean }

/** Runs started by a Gmail trigger, by id, out of these: an email that already started a trigger doesn't again. */
async function existingRuns(ids: string[]) {
  const out = new Map<string, { status: string; error: string | null }>()
  for (let i = 0; i < ids.length; i += 90) {
    const rows = await getDb()
      .select({ id: flowRun.id, status: flowRun.status, error: flowRun.error })
      .from(flowRun)
      .where(inArray(flowRun.id, ids.slice(i, i + 90)))
    for (const r of rows) out.set(r.id, r)
  }
  return out
}

/** A run whose Workflow never started: the email gets another try, under the same id. */
const neverStarted = (r: { status: string; error: string | null }) => r.status === 'failed' && !!r.error?.startsWith("Couldn't start")

/** Errors that are about the trigger or its flow, not the moment: the email moves on, and the trigger shows why. */
function permanent(err: unknown) {
  return err instanceof AppError && (err.code === 'invalid' || err.code === 'forbidden' || err.code === 'not_found')
}

async function checkOnce(row: MailboxRow, deadline: number): Promise<CheckResult> {
  const db = getDb()
  const access = await gmailAccess(row.connectionId, row.credentialKey)
  if (!access?.deps) throw new AppError('unauthorized', 'Nobody is signed in to this mailbox anymore. Sign in to Gmail on the Connections page.')
  const deps = access.deps
  const { mayStillUse } = await import('./connections')
  const { startGmailTrigger, pauseGmailTrigger } = await import('./flows')
  const triggers: TriggerRow[] = []
  for (const t of await triggersFor(row.connectionId, row.credentialKey)) {
    // Someone taken off the connection stops getting its mail.
    if (await mayStillUse(row.connectionId, t.runAsUserId)) triggers.push(t)
    else await pauseGmailTrigger(t, `${access.conn.name} isn't available to the person this trigger runs as anymore, so it stopped reading that mailbox.`)
  }
  if (!triggers.length) return { historyId: row.historyId }
  if (!row.historyId) return { historyId: (await gmailProfile(deps)).historyId }
  const changes = await gmailChanges(deps, row.historyId)
  if ('expired' in changes) {
    // Gmail keeps about a week of history. Nothing checked this mailbox for that long, so start again from now.
    return { historyId: (await gmailProfile(deps)).historyId, error: "Gmail's history had moved on, so mail from before this check may have been missed." }
  }
  const messages = new Map<string, Record<string, Json> | null>()
  const email = async (id: string) => {
    if (!messages.has(id)) {
      try {
        messages.set(id, (await gmailMessageForTrigger(deps, id)) as unknown as Record<string, Json>)
      } catch (err) {
        // Deleted since it came in: nothing to start on.
        if (err instanceof GmailApiError && err.status === 404) messages.set(id, null)
        else throw err
      }
    }
    return messages.get(id)!
  }
  const labelsOf = async (e: (typeof changes.events)[number]) => {
    // History sometimes names a message without its labels. Then they come from the message itself.
    if (e.labelIds.length) return e.labelIds
    const m = await email(e.messageId)
    return m && Array.isArray(m.labels) ? (m.labels as string[]) : []
  }
  const seen = await existingRuns([...new Set(changes.events.flatMap((e) => triggers.map((t) => gmailRunId(t.id, e.messageId))))])
  const going = new Map<string, number>()
  let starts = 0
  let stop: { blocked?: string; backlog?: boolean } | null = null
  // The last history record every event of which is dealt with. Stopping early keeps the place there, not at the start.
  let doneThrough: string | null = null
  for (let i = 0; i < changes.events.length && !stop; i++) {
    const e = changes.events[i]!
    const prev = changes.events[i - 1]
    if (prev && prev.historyId !== e.historyId) doneThrough = prev.historyId
    const labels = await labelsOf(e)
    for (const t of triggers) {
      if (!t.gmail || !startsTrigger(t.gmail, { ...e, labelIds: labels })) continue
      const runId = gmailRunId(t.id, e.messageId)
      const had = seen.get(runId)
      if (had && !neverStarted(had)) continue
      // Out of starts for this check, or close to losing the mailbox to the next one: leave the rest for it.
      if (starts >= MAX_STARTS_PER_CHECK || Date.now() > deadline) {
        stop = { backlog: true }
        break
      }
      const n = going.get(t.id) ?? (await activeRuns(t))
      going.set(t.id, n)
      if (n >= MAX_RUNS_PER_TRIGGER) {
        stop = { blocked: `${t.name} already has ${MAX_RUNS_PER_TRIGGER} runs going, so newer mail waits for them.` }
        break
      }
      const m = await email(e.messageId)
      if (!m) continue
      // The email as it is now: spam, trash or a draft by the time it's read still doesn't start anything.
      if (!startsTrigger(t.gmail, { ...e, labelIds: Array.isArray(m.labels) ? (m.labels as string[]) : labels })) continue
      // Mail from before the trigger was made doesn't count, even when the mailbox's place is further back for other triggers.
      // A label put on an older email does count: that's the point of a label trigger.
      if (!e.addedLabel && typeof m.date === 'string' && Date.parse(m.date) < t.createdAt.getTime() - 60_000) continue
      if (had) await db.delete(flowRun).where(and(eq(flowRun.id, runId), eq(flowRun.status, 'failed')))
      try {
        const r = await startGmailTrigger(t.id, m, runId, { connectionId: row.connectionId, runAsUserId: t.runAsUserId })
        if (r) {
          starts++
          going.set(t.id, n + 1)
        }
      } catch (err) {
        if (isDuplicate(err)) continue
        if (!permanent(err)) {
          // The workspace's run limits, a Workflow that didn't start, a database hiccup: try this email again on the next check.
          stop = { blocked: String((err as Error).message).slice(0, 300) }
          break
        }
        await db
          .update(flowTrigger)
          .set({ lastStatus: `error: ${String((err as Error).message).slice(0, 200)}`, lastRunAt: new Date() })
          .where(eq(flowTrigger.id, t.id))
      }
    }
  }
  if (stop) return { historyId: doneThrough ?? row.historyId, error: stop.blocked, soon: true, backlog: !!stop.backlog }
  if (!changes.complete) return { historyId: changes.historyId, soon: true, backlog: true }
  return { historyId: changes.historyId }
}

async function activeRuns(t: TriggerRow) {
  const [r] = await getDb()
    .select({ n: sql<number>`count(*)` })
    .from(flowRun)
    .where(and(eq(flowRun.workspaceId, t.workspaceId), inArray(flowRun.status, ['queued', 'running']), eq(flowRun.triggerId, t.id)))
  return r?.n ?? 0
}

function isDuplicate(err: unknown) {
  return /UNIQUE constraint failed: flow_run\.id/i.test(String((err as Error)?.message ?? err))
}

// ------------------------------------------------------------------ entry points

/** POST /api/gmail/push/<signed connection id>: Gmail says a mailbox changed. */
export async function handleGmailPush(connectionId: string, body: unknown) {
  const data = (body as { message?: { data?: unknown } } | null)?.message?.data
  if (typeof data !== 'string') return
  let email = ''
  try {
    const decoded = JSON.parse(atob(data.replace(/-/g, '+').replace(/_/g, '/'))) as { emailAddress?: unknown }
    email = String(decoded.emailAddress ?? '').toLowerCase()
  } catch {
    return
  }
  if (!email) return
  const rows = await getDb()
    .select()
    .from(gmailMailbox)
    .where(and(eq(gmailMailbox.connectionId, connectionId), eq(gmailMailbox.email, email)))
  for (const r of rows) {
    await getDb().update(gmailMailbox).set({ lastPushAt: new Date() }).where(eq(gmailMailbox.id, r.id))
    await checkMailbox(r.id)
  }
  return rows.length
}

/** A trigger was added, changed, paused or removed: bring its mailbox in line, and check it soon. */
export async function triggerChanged(gmail: GmailTriggerOn | null | undefined, runAsUserId: string) {
  if (!gmail?.connectionId) return null
  const [c] = await getDb().select({ mode: connection.credentialMode }).from(connection).where(eq(connection.id, gmail.connectionId))
  return syncMailbox(gmail.connectionId, c?.mode === 'shared' ? '' : runAsUserId)
}

/** The push topic changed: give every mailbox on the connection a new watch (or none) on the next tick. */
export async function rewatchConnection(connectionId: string) {
  await getDb().update(gmailMailbox).set({ watchedAt: null, nextCheckAt: new Date() }).where(eq(gmailMailbox.connectionId, connectionId))
}

/** How a Gmail trigger's mailbox is doing, for showing on the trigger. */
export async function mailboxStatus(t: Pick<TriggerRow, 'gmail' | 'runAsUserId'>) {
  if (!t.gmail?.connectionId) return null
  const rows = await getDb()
    .select()
    .from(gmailMailbox)
    .where(and(eq(gmailMailbox.connectionId, t.gmail.connectionId), inArray(gmailMailbox.credentialKey, [t.runAsUserId, ''])))
  const row = rows[0]
  if (!row) return null
  const pushed = !!row.topic && !!row.watchExpiresAt && row.watchExpiresAt.getTime() > Date.now()
  return {
    mailbox: row.email || null,
    hears: pushed ? 'within seconds' : 'within a minute',
    lastCheckAt: row.lastCheckAt?.getTime() ?? null,
    error: row.error,
  }
}

/**
 * Cron tick: start mailboxes for triggers that don't have one yet, renew
 * watches, drop mailboxes nothing listens to, and check the ones that are due.
 */
export async function runDueMailboxes(now = new Date()) {
  const db = getDb()
  const triggers = await db.select({ gmail: flowTrigger.gmail, runAsUserId: flowTrigger.runAsUserId }).from(flowTrigger).where(and(eq(flowTrigger.kind, 'gmail'), eq(flowTrigger.enabled, true)))
  const rows = await db.select().from(gmailMailbox).orderBy(asc(gmailMailbox.nextCheckAt))
  const connIds = [...new Set(triggers.map((t) => t.gmail?.connectionId).filter((x): x is string => !!x))]
  const modes = new Map(
    connIds.length ? (await db.select({ id: connection.id, mode: connection.credentialMode }).from(connection).where(inArray(connection.id, connIds))).map((c) => [c.id, c.mode]) : [],
  )
  const have = new Set(rows.map((r) => `${r.connectionId}|${r.credentialKey}`))
  for (const t of triggers) {
    const mode = t.gmail?.connectionId ? modes.get(t.gmail.connectionId) : undefined
    if (!mode) continue
    const key = mode === 'per_user' ? t.runAsUserId : ''
    if (have.has(`${t.gmail!.connectionId}|${key}`)) continue
    have.add(`${t.gmail!.connectionId}|${key}`)
    await syncMailbox(t.gmail!.connectionId, key, now).catch((err) => console.error('[gmail] could not start a mailbox', err))
  }
  // Longest-waiting first, so a busy tick can't leave the same mailboxes behind every time.
  const due = rows.filter((r) => r.nextCheckAt.getTime() <= now.getTime()).slice(0, 25)
  for (const r of due) {
    try {
      const row = await syncMailbox(r.connectionId, r.credentialKey, now)
      if (row) await checkMailbox(row.id)
    } catch (err) {
      console.error('[gmail] check failed', r.id, err)
      await db.update(gmailMailbox).set({ error: describe(err), nextCheckAt: new Date(now.getTime() + POLL_MS) }).where(eq(gmailMailbox.id, r.id))
    }
  }
  return due.length
}
