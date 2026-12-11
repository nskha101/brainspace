import { and, eq, gt, gte, inArray, sql } from 'drizzle-orm'
import type { Actor } from '../actor'
import { requireRole } from '../actor'
import { bot, botRun, flow, flowRun, getDb, user } from '../db'
import { aiSettings } from './ai'
import { visibleBots } from './bots'
import { visibleFlows } from './flows'
import { humanize } from '../../lib/icons'

const DAY_MS = 86_400_000

type Sum = { runs: number; unpricedRuns: number; cost: number; tokens: number; inputTokens: number; outputTokens: number }
const zero = (): Sum => ({ runs: 0, unpricedRuns: 0, cost: 0, tokens: 0, inputTokens: 0, outputTokens: 0 })
const add = (to: Sum, r: Sum) => {
  to.runs += r.runs
  to.unpricedRuns += r.unpricedRuns
  to.cost += r.cost
  to.tokens += r.tokens
  to.inputTokens += r.inputTokens
  to.outputTokens += r.outputTokens
}
const byCost = <T extends Sum>(list: T[]) => list.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)

/**
 * Everything the workspace's AI Gateway key was used for over the last `days` days: bot runs and
 * the ai.* calls of flow runs, in all, by bot, by flow, by person and by day (UTC). For admins.
 *
 * Costs are AI Gateway's list price for the model at the time of each call, so they estimate the
 * bill. A run is put down to whoever started it, or, when nobody did (a schedule, a webhook, a
 * message), to the person it ran as. A bot a flow started counts as a bot run, not in the flow's own cost.
 */
export async function aiSpend(actor: Actor, opts: { days?: number } = {}) {
  requireRole(actor, 'admin', 'see what the workspace spends on AI')
  const days = Math.min(Math.max(Math.round(opts.days ?? 30), 1), 90)
  // Whole UTC days, today included.
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS
  const since = today - (days - 1) * DAY_MS
  const db = getDb()
  const botDay = sql<string>`date(${botRun.createdAt} / 1000, 'unixepoch')`
  const flowDay = sql<string>`date(${flowRun.createdAt} / 1000, 'unixepoch')`
  const [botRows, flowRows, seenBots, seenFlows, settings] = await Promise.all([
    db
      .select({
        id: botRun.botId,
        startedBy: botRun.startedBy,
        day: botDay,
        runs: sql<number>`count(*)`,
        unpricedRuns: sql<number>`sum(case when ${botRun.cost} is null and ${botRun.tokens} > 0 then 1 else 0 end)`,
        cost: sql<number>`coalesce(sum(${botRun.cost}), 0)`,
        tokens: sql<number>`sum(${botRun.tokens})`,
        inputTokens: sql<number>`sum(${botRun.inputTokens})`,
        outputTokens: sql<number>`sum(${botRun.outputTokens})`,
      })
      .from(botRun)
      .where(and(eq(botRun.workspaceId, actor.workspaceId), gte(botRun.createdAt, new Date(since))))
      .groupBy(botRun.botId, botRun.startedBy, botDay),
    db
      .select({
        id: flowRun.flowId,
        startedBy: flowRun.startedBy,
        runAs: flowRun.runAsUserId,
        day: flowDay,
        runs: sql<number>`count(*)`,
        unpricedRuns: sql<number>`sum(case when ${flowRun.aiCost} is null and ${flowRun.aiTokens} > 0 then 1 else 0 end)`,
        cost: sql<number>`coalesce(sum(${flowRun.aiCost}), 0)`,
        tokens: sql<number>`sum(${flowRun.aiTokens})`,
        inputTokens: sql<number>`sum(${flowRun.aiInputTokens})`,
        outputTokens: sql<number>`sum(${flowRun.aiOutputTokens})`,
      })
      .from(flowRun)
      // Only the runs that called a model. Most flow runs never do.
      .where(and(eq(flowRun.workspaceId, actor.workspaceId), gte(flowRun.createdAt, new Date(since)), gt(flowRun.aiCalls, 0)))
      .groupBy(flowRun.flowId, flowRun.startedBy, flowRun.runAsUserId, flowDay),
    visibleBots(actor),
    visibleFlows(actor),
    aiSettings(actor.workspaceId),
  ])

  const botIds = [...new Set(botRows.map((r) => r.id))]
  const flowIds = [...new Set(flowRows.map((r) => r.id))]
  const [botInfo, flowInfo] = await Promise.all([
    botIds.length ? db.select({ id: bot.id, name: bot.name, icon: bot.icon, kind: bot.kind, ownerId: bot.ownerId }).from(bot).where(inArray(bot.id, botIds)) : [],
    flowIds.length ? db.select({ id: flow.id, name: flow.name, manifest: flow.manifest, spaceId: flow.spaceId, status: flow.status }).from(flow).where(inArray(flow.id, flowIds)) : [],
  ])
  const bots = new Map(botInfo.map((b) => [b.id, b]))
  const flows = new Map(flowInfo.map((f) => [f.id, f]))
  const canSeeBot = new Set(seenBots.map((b) => b.id))
  const canSeeFlow = new Set(seenFlows.map((f) => f.id))

  const ids = new Set<string>()
  for (const r of botRows) ids.add(r.startedBy ?? '').add(bots.get(r.id)?.ownerId ?? '')
  for (const r of flowRows) ids.add(r.startedBy).add(r.runAs)
  // A flow in someone's own space is theirs. The team space is nobody's.
  for (const f of flowInfo) ids.add(f.spaceId)
  ids.delete('')
  const people = new Map((ids.size ? await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, [...ids])) : []).map((u) => [u.id, u.name]))
  /** The first of these that is a person. A flow run's startedBy can be "schedule", and the workspace bot's owner is nobody. */
  const person = (...candidates: (string | null | undefined)[]) => candidates.find((c): c is string => !!c && people.has(c)) ?? null

  const total = zero()
  const source = { bots: zero(), flows: zero() }
  const byBot = new Map<string, Sum>()
  const byFlow = new Map<string, Sum>()
  const byPerson = new Map<string, Sum & { bots: number; flows: number }>()
  const byDay = new Map<string, Sum & { bots: number; flows: number }>()
  for (let t = since; t <= today; t += DAY_MS) byDay.set(new Date(t).toISOString().slice(0, 10), { ...zero(), bots: 0, flows: 0 })
  const into = <T extends Sum>(m: Map<string, T>, key: string, r: Sum, make: () => T) => {
    let s = m.get(key)
    if (!s) m.set(key, (s = make()))
    add(s, r)
    return s
  }
  const split = () => ({ ...zero(), bots: 0, flows: 0 })
  const count = (kind: 'bots' | 'flows', r: Sum & { id: string; day: string }, who: string | null) => {
    add(total, r)
    add(source[kind], r)
    into(kind === 'bots' ? byBot : byFlow, r.id, r, zero)
    into(byDay, r.day, r, split)[kind] += r.cost
    // Runs nobody can be named for (the person left the workspace) still count, under no one.
    into(byPerson, who ?? '', r, split)[kind] += r.cost
  }
  for (const r of botRows) count('bots', r, person(r.startedBy, bots.get(r.id)?.ownerId))
  for (const r of flowRows) count('flows', r, person(r.startedBy, r.runAs))

  return {
    days,
    since,
    currency: 'USD' as const,
    /** Whether the workspace calls models with its own key, or with the one Brainspace provides. */
    ownKey: settings.hasOwnKey,
    ...total,
    sources: source,
    // A private bot or a flow in someone's own space keeps its name from an admin who can't open it. So does a flow whose folder is gone.
    bots: byCost(
      [...byBot].map(([id, s]) => {
        const b = bots.get(id)
        const open = canSeeBot.has(id)
        return { id: open ? id : null, name: open ? (b?.name ?? null) : null, icon: open ? (b?.icon ?? null) : null, owner: b ? (people.get(b.ownerId) ?? null) : null, deleted: false, ...s }
      }),
    ),
    flows: byCost(
      [...byFlow].map(([id, s]) => {
        const f = flows.get(id)
        const open = canSeeFlow.has(id)
        return { id: open ? id : null, name: open && f ? (f.manifest?.title ?? humanize(f.name)) : null, icon: open ? (f?.manifest?.icon ?? null) : null, owner: f ? (people.get(f.spaceId) ?? null) : null, deleted: f?.status === 'missing', ...s }
      }),
    ),
    people: byCost([...byPerson].map(([id, s]) => ({ id: id || null, name: id ? (people.get(id) ?? null) : null, ...s }))),
    byDay: [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([date, s]) => ({ date, ...s })),
  }
}
