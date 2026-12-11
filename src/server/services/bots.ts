import { and, desc, eq, gte, inArray, or, sql } from 'drizzle-orm'
import type { Actor } from '../actor'
import { TEAM, requireRole } from '../actor'
import type { BrainBot } from '../bots/agent'
import { OPEN_BOT, toolNamesFor, type BotScope, type SlackBlock } from '../bots/tools'
import { newId, randomToken, sha256Hex } from '../crypto'
import { WORKSPACE_BOT_OWNER, bot, botRun, botRunEvent, flow, flowRun, getDb, user, type BotPaths, type BotRunStatus } from '../db'
import { patiently } from '../db/retry'
import { appUrl, getEnv } from '../env'
import { AppError, forbidden, invalid, notFound } from '../errors'
import { publishSystemChange } from '../live'
import { displayPath, parsePath } from '../paths'
import { logActivity } from './activity'
import { aiSettings } from './ai'
import { resolvePeople, withinAudience } from './access'
import { listConnections } from './connections'
import { checkCron, describeCron, flowAudience, nextRun } from './flows'
import { actorFor, isUnlimited } from './workspaces'
import { cleanIcon } from '../../lib/icons'
import { slugify } from '../templates-text'
import { disableSlack, enableSlack, joinSlack, renameSlackGroup, slackStatus, watchChannel, type SlackAsk, type SlackWatchInput, type SlackWatched } from './slack-bots'

/**
 * Bots: agents that run on a schedule. A person's agent sets one up (what to
 * do, how often, which model, what it may touch) and Brainspace runs it from
 * then on. Each bot is a Durable Object built on the Cloudflare Agents SDK
 * (src/server/bots/agent.ts). This file is everything around it: the rows the
 * app and agents list, who may see and change a bot, and the run history.
 */

export type BotRow = typeof bot.$inferSelect
export type BotRunRow = typeof botRun.$inferSelect

const MAX_BOTS = 50
/** A run that has been going this long is treated as lost, so the bot isn't stuck behind it. */
export const STALE_RUN_MS = 20 * 60_000
const MAX_EVENT_TEXT = 6000
/** The most a webhook or a flow can hand a run. */
export const MAX_INPUT_BYTES = 100_000
const MAX_WEBHOOK_RUNS_PER_HOUR = 120
/** The most requests a bot answers at the same time. More than this wait their turn. */
export const MAX_REQUESTS_AT_ONCE = 10
const WEBHOOK_PREFIX = 'bbh_'
/** The most bots one bot may be allowed to message. */
const MAX_CAN_MESSAGE = 20
/** The longest message one bot sends another. */
const MAX_MESSAGE_CHARS = 20_000
/** The most messages a bot sends in one run. */
const MAX_MESSAGES_PER_RUN = 10
/**
 * How far a chain of messages goes: a run woken by a message may message on, and the run
 * that wakes may too, this many times in all. It is what stops two bots that may message
 * each other from going round for ever.
 */
const MAX_MESSAGE_HOPS = 4
/** The most runs other bots' messages start for one bot in an hour. */
const MAX_MESSAGE_RUNS_PER_HOUR = 60

// ------------------------------------------------------------------ the workspace bot

/**
 * Every workspace has one bot of its own, asked as @Brainspace in Slack or from
 * its page. Nobody owns it: each run acts as the person who asked, in the team
 * space, so what it makes (flows, bots, artifacts) belongs to them. Any member
 * can change its name, instructions and model, by asking it or on its page.
 */
export const isWorkspaceBot = (b: Pick<BotRow, 'kind'>) => b.kind === 'workspace'

const workspaceBotId = (workspaceId: string) => `bot_${workspaceId}`

const WORKSPACE_BOT_INSTRUCTIONS =
  'Help the team with whatever they ask. Answer questions from what is in the team space, keep docs and databases up to date, and build flows, bots and artifacts when someone asks for one.'

/** The workspace's own bot, made the first time anyone looks for it. */
export async function ensureWorkspaceBot(workspaceId: string): Promise<BotRow> {
  const id = workspaceBotId(workspaceId)
  let b = await loadBot(id)
  if (!b) {
    await getDb()
      .insert(bot)
      .values({
        id,
        workspaceId,
        kind: 'workspace',
        name: 'Brainspace',
        description: 'The workspace\'s own bot. Ask it anything about the team space, or to build a flow, a bot or an artifact.',
        instructions: WORKSPACE_BOT_INSTRUCTIONS,
        visibility: 'team',
        ownerId: WORKSPACE_BOT_OWNER,
        connections: [],
        paths: defaultPaths('team'),
        shell: true,
      })
      .onConflictDoNothing()
    b = (await loadBot(id))!
  }
  // It answers in Slack from the start. A team id means that was set up already, or turned off since.
  if (!b.slackTeamId) {
    const set = await joinSlack(b).catch(() => null)
    if (set) {
      await getDb().update(bot).set(set).where(eq(bot.id, id))
      b = { ...b, ...set }
    }
  }
  return b
}

// ------------------------------------------------------------------ access

type Shared = Pick<BotRow, 'visibility' | 'ownerId' | 'accessUsers'>

/**
 * Who sees a bot and its runs: its owner, and for a team bot either everyone or
 * the people it is shared with. Admins are not exempt, the same as with a
 * restricted folder.
 */
const canSee = (actor: Actor, b: BotRow) =>
  b.workspaceId === actor.workspaceId && (b.ownerId === actor.userId || (b.visibility === 'team' && (!b.accessUsers || b.accessUsers.includes(actor.userId))))

/** The same as a list of people. Null means everyone. */
const audienceOf = (b: Shared) => (b.visibility !== 'team' ? [b.ownerId] : b.accessUsers ? [b.ownerId, ...b.accessUsers.filter((id) => id !== b.ownerId)] : null)

function notify(b: Shared & Pick<BotRow, 'workspaceId'>, action: string) {
  const team = b.visibility === 'team'
  publishSystemChange(b.workspaceId, { spaceId: team ? TEAM : b.ownerId, path: null, action, scope: 'bots', audience: team ? audienceOf(b) : undefined })
}

export async function visibleBots(actor: Actor) {
  await ensureWorkspaceBot(actor.workspaceId)
  const rows = await getDb()
    .select()
    .from(bot)
    .where(and(eq(bot.workspaceId, actor.workspaceId), or(eq(bot.visibility, 'team'), eq(bot.ownerId, actor.userId))))
    .orderBy(bot.name)
  return rows.filter((b) => canSee(actor, b))
}

export async function findBot(actor: Actor, ref: string): Promise<BotRow> {
  const key = String(ref ?? '').trim()
  const all = await visibleBots(actor)
  const k = key.toLowerCase()
  const hit =
    all.find((b) => b.id === key) ??
    // Your own bot wins over a teammate's with the same name.
    all.find((b) => b.ownerId === actor.userId && b.name.toLowerCase() === k) ??
    all.find((b) => b.name.toLowerCase() === k)
  if (!hit) throw notFound(`Bot "${ref}"`, 'Use bots_list to see the bots you can use.')
  return hit
}

function requireOwner(actor: Actor, b: BotRow, doing: string) {
  if (b.ownerId !== actor.userId) {
    throw forbidden(`Only the person a bot runs as can ${doing}.`, 'This bot acts with its owner\'s access, so its owner decides what it does. Admins can pause or delete it.')
  }
}

// ------------------------------------------------------------------ the agent behind a bot

/** The Durable Object for a bot. Its name is the bot's id. */
async function agent(botId: string): Promise<DurableObjectStub<BrainBot>> {
  // Loaded here, not at the top, so tools that only describe bots don't pull in the Agents SDK.
  const { getAgentByName } = await import('agents')
  return getAgentByName(getEnv().BOTS as unknown as DurableObjectNamespace<BrainBot>, botId)
}

/**
 * The actor a run acts as, marked as the bot: its owner, or for the workspace
 * bot the person who asked (`askerId`, the run's startedBy).
 */
export async function botActor(b: BotRow, askerId?: string | null): Promise<Actor> {
  const general = isWorkspaceBot(b)
  if (general && !askerId) throw forbidden(`${b.name} acts as whoever asks it, and nobody asked for this run.`)
  const [u] = await getDb().select().from(user).where(eq(user.id, general ? askerId! : b.ownerId))
  if (!u) throw forbidden(general ? 'The person who asked no longer exists.' : 'The person this bot runs as no longer exists.')
  let a: Actor
  try {
    a = await actorFor(u, b.workspaceId, 'bot', b.name)
  } catch {
    throw forbidden(`${u.name} is no longer in this workspace, so this bot can't run as them.`)
  }
  if (a.role === 'viewer') throw forbidden(`${u.name} is read-only now, so this bot can't run as them.`)
  return a
}

export function scopeOf(b: BotRow): BotScope {
  // A bot with a shell can always change its own working folder, whatever else it was limited to.
  const paths = b.shell && b.workDir ? { read: b.paths.read, write: [...new Set([...b.paths.write, b.workDir])] } : b.paths
  return {
    team: b.visibility === 'team',
    paths,
    tools: b.tools,
    connections: b.connections ?? [],
    builder: isWorkspaceBot(b),
    botId: b.id,
    shell: b.shell,
    shellInternet: b.shellInternet,
    messages: !isWorkspaceBot(b) && !!b.canMessage?.length,
  }
}

/**
 * A bot's working folder: the place in the brain where it keeps what it wants on a
 * later run, since its sandbox is thrown away each time. /team/bots/<name> for a team
 * bot, /me/bots/<name> for a private one, picked and made the first time a run with a
 * shell starts, and kept when the bot is renamed.
 */
export async function ensureWorkDir(actor: Actor, b: BotRow): Promise<BotRow> {
  if (!b.shell) return b
  const files = await import('./files')
  let dir = b.workDir
  if (!dir) {
    const base = `/${b.visibility === 'team' ? 'team' : 'me'}/bots/${slugify(b.name) || b.id}`
    // Another bot of this person's, or of the team's, may have the same name in another case or with other punctuation.
    const taken = new Set(
      (await getDb().select({ workDir: bot.workDir, ownerId: bot.ownerId, visibility: bot.visibility }).from(bot).where(and(eq(bot.workspaceId, b.workspaceId), sql`${bot.workDir} is not null`)))
        .filter((o) => o.visibility === 'team' || o.ownerId === b.ownerId)
        .map((o) => o.workDir),
    )
    dir = base
    for (let n = 2; taken.has(dir); n++) dir = `${base}-${n}`
    await getDb().update(bot).set({ workDir: dir }).where(eq(bot.id, b.id))
  }
  await files.mkdir(actor, dir, { notes: `The working folder of the bot "${b.name}". It keeps scripts, data and notes here between runs, because its sandbox starts empty every time. Change things here only if you mean to change what the bot works from.` })
  return { ...b, workDir: dir }
}

/**
 * Why a run of this bot can't read Slack as its owner, or null when it can.
 * What it reads lands in the run, so the owner has to have chosen everyone who
 * can open that run: a private bot, or a team bot shared with named people. Even
 * then it only reads for its owner, and not for a flow more people can see.
 */
export async function slackBlockFor(actor: Actor, b: BotRow, run: { guest: boolean; flowRunId: string | null }): Promise<SlackBlock | null> {
  if (b.visibility !== 'team') return null
  if (!b.accessUsers) return OPEN_BOT
  if (run.guest) {
    return {
      message: `${b.name} reads Slack as its owner, so it only does that in runs its owner started: their schedule, their flows or their own request.`,
      hint: 'Tell the person that only the bot\'s owner can ask for this.',
    }
  }
  if (!run.flowRunId) return null
  const [f] = await getDb().select({ flow }).from(flowRun).innerJoin(flow, eq(flow.id, flowRun.flowId)).where(eq(flowRun.id, run.flowRunId))
  if (!f) return null
  if (withinAudience(await flowAudience(actor, f.flow), audienceOf(b))) return null
  return {
    message: `${f.flow.name} is shared with people ${b.name} isn't, and they can read what it returns to that flow, so it can't read Slack as its owner in this run.`,
    hint: `Its owner can share ${f.flow.name} with the same people as the bot (access_set on the flow's folder), or keep the flow private.`,
  }
}

export async function loadBot(id: string) {
  const [b] = await getDb().select().from(bot).where(eq(bot.id, id))
  return b
}

// ------------------------------------------------------------------ validation

export type BotInput = {
  name?: string
  description?: string | null
  /** One emoji, or null to remove it. */
  icon?: string | null
  instructions?: string
  visibility?: 'private' | 'team'
  /**
   * For a team bot: the people it is shared with (ids, emails or names), besides
   * its owner. Null shares it with everyone.
   */
  people?: string[] | null
  model?: string | null
  cron?: string | null
  timezone?: string
  tools?: string[] | null
  connections?: string[] | null
  paths?: { read?: string[]; write?: string[] } | null
  /** Whether its runs get a Linux sandbox to run commands in. A new bot has one unless this is false. */
  shell?: boolean
  /** Whether that sandbox can reach the internet. It can unless this is false. */
  shellInternet?: boolean
  enabled?: boolean
  /** true makes a new webhook URL (replacing any old one), false removes it. */
  webhook?: boolean
  /** true lets people ask the bot things in Slack, false stops it. */
  slack?: boolean
  /** The bot's Slack handle (its user group), without the @. Defaults to one made from its name. */
  slackHandle?: string | null
  /** A Slack channel to watch: a new message there with every phrase in `contains` starts a run. Null stops watching. */
  slackWatch?: SlackWatchInput | null
  /** The bots it may send messages to, by name or id. They have to be the owner's own. Replaces the list; null or empty means none. */
  canMessage?: string[] | null
}

function defaultPaths(visibility: 'private' | 'team'): BotPaths {
  const all = visibility === 'team' ? ['/team'] : ['/team', '/me']
  return { read: all, write: all }
}

function cleanPaths(actor: Actor, visibility: 'private' | 'team', input: BotInput['paths']): BotPaths {
  if (!input) return defaultPaths(visibility)
  const norm = (list: string[] | undefined, fallback: string[]) =>
    list === undefined
      ? fallback
      : [...new Set(list.map((raw) => {
          const p = parsePath(actor, raw)
          const shown = displayPath(actor, p.spaceId, p.path)
          if (visibility === 'team' && p.spaceId !== TEAM) {
            throw invalid(`A team bot can't use ${shown}.`, 'Team bots work in /team only. Make the bot private to let it use your /me space.')
          }
          return shown
        }))]
  const d = defaultPaths(visibility)
  return { read: norm(input.read, d.read), write: norm(input.write, d.write) }
}

/** The people a team bot is shared with, as user ids without its owner. Null means everyone. */
async function cleanPeople(actor: Actor, ownerId: string, visibility: 'private' | 'team', people: string[] | null | undefined) {
  if (people == null) return null
  if (visibility !== 'team') throw invalid('Only a team bot can be shared with certain people.', 'Pass visibility "team" along with people.')
  const { ids } = await resolvePeople(actor, people)
  const others = ids.filter((id) => id !== ownerId)
  if (!others.length) throw invalid('Pick at least one other person to share the bot with.', 'To keep it to yourself, make it private. To share it with everyone, pass people: null.')
  return others
}

function cleanTools(tools: string[] | null | undefined, builder = false) {
  if (tools == null) return null
  const all = toolNamesFor({ builder })
  const unknown = tools.filter((t) => !all.includes(t))
  if (unknown.length) throw invalid(`${builder ? 'This bot has' : 'Bots have'} no ${unknown.map((t) => `"${t}"`).join(', ')} tool.`, `Choose from: ${all.join(', ')}.`)
  return [...new Set(tools)]
}

/**
 * A bot has only the connections it was given, so nothing means none. `kept` are ones it has
 * already: the workspace's own bot is changed by people who can't all use the same ones.
 */
async function cleanConnections(actor: Actor, slugs: string[] | null | undefined, kept: string[] = []) {
  if (!slugs?.length) return []
  const usable = (await listConnections(actor, { usableOnly: true })).map((c) => c.slug)
  const out = [...new Set(slugs.map((s) => s.trim().toLowerCase()))]
  const missing = out.filter((s) => !usable.includes(s) && !kept.includes(s))
  if (missing.length) throw invalid(`You can't use ${missing.join(', ')}.`, usable.length ? `Connections you can use: ${usable.join(', ')}.` : 'There are no connections you can use yet.')
  return out
}

/**
 * A team bot calls a connection where each person signs in with their own account using its
 * owner's login, and the people it is shared with can read its runs. That's allowed, but the
 * owner should know. So should the owner of a bot that stops reading their Slack.
 */
async function ownLoginNote(actor: Actor, b: Pick<BotRow, 'connections' | 'accessUsers'>, was?: BotRow) {
  const slugs = b.connections ?? []
  if (!slugs.length) return undefined
  const usable = (await listConnections(actor, { usableOnly: true })).filter((c) => slugs.includes(c.slug))
  const readers = b.accessUsers ? 'the people it is shared with' : 'everyone in the workspace'
  const notes: string[] = []
  const personal = usable.filter((c) => c.credentialMode === 'per_user')
  if (personal.length) {
    notes.push(
      `Each person signs in to ${personal.map((c) => c.name).join(', ')} with their own account, so this team bot uses yours there, and ${readers} can read its runs, including anything it reads from your account. To keep that private, make the bot private or set its connections without ${personal.map((c) => c.slug).join(', ')}.`,
    )
  }
  if (usable.some((c) => c.type === 'slack')) {
    if (b.accessUsers) notes.push('It can still read Slack as you (read_messages, search_messages, view_file) in runs you or your flows start, and the people it is shared with can read what it found in those runs.')
    else if (was && (was.visibility !== 'team' || was.accessUsers)) notes.push('Shared with everyone, it can no longer read Slack as you (read_messages, search_messages, view_file). Share it with only certain people (people) to keep that.')
  }
  return notes.length ? notes.join(' ') : undefined
}

/** The owner's other bots: the only ones a bot may be allowed to message. */
async function siblings(b: Pick<BotRow, 'id' | 'workspaceId' | 'ownerId'>) {
  const rows = await getDb().select().from(bot).where(and(eq(bot.workspaceId, b.workspaceId), eq(bot.ownerId, b.ownerId), eq(bot.kind, 'bot')))
  return rows.filter((o) => o.id !== b.id)
}

/**
 * The bots a bot may message, as ids. A message is something a run acts on, and a bot acts
 * with its owner's access, so a bot only messages bots of the same owner: nobody gets to
 * put words in front of a teammate's bot by listing it here.
 */
async function cleanCanMessage(b: Pick<BotRow, 'id' | 'workspaceId' | 'ownerId'>, refs: string[] | null | undefined) {
  if (!refs?.length) return null
  const mine = await siblings(b)
  const ids = refs.map((raw) => {
    const key = String(raw ?? '').trim()
    const hit = mine.find((o) => o.id === key) ?? mine.find((o) => o.name.toLowerCase() === key.toLowerCase())
    if (hit) return hit.id
    if (key === b.id) throw invalid("A bot can't message itself.")
    throw invalid(
      `"${key}" isn't another bot of the same owner.`,
      mine.length ? `A bot can message its owner's other bots: ${mine.map((o) => o.name).join(', ')}.` : 'A bot can message its owner\'s other bots, and there are none yet.',
    )
  })
  const out = [...new Set(ids)]
  if (out.length > MAX_CAN_MESSAGE) throw invalid(`A bot can message at most ${MAX_CAN_MESSAGE} bots.`)
  return out
}

/** The bots a bot may message right now: the ones on its list that still exist and still have its owner. */
export async function messageTargets(b: Pick<BotRow, 'id' | 'workspaceId' | 'ownerId' | 'canMessage'>, among?: BotRow[]) {
  const ids = b.canMessage ?? []
  if (!ids.length) return []
  return (among ?? (await siblings(b))).filter((o) => ids.includes(o.id))
}

/**
 * Said when a message crosses from a private bot to a shared one or back, since the two
 * are read by different people.
 */
function messageNote(b: Pick<BotRow, 'name' | 'visibility'>, targets: BotRow[]) {
  const notes: string[] = []
  const names = (list: BotRow[]) => list.map((o) => o.name).join(', ')
  const shared = targets.filter((o) => o.visibility === 'team')
  const own = targets.filter((o) => o.visibility !== 'team')
  if (b.visibility !== 'team' && shared.length) notes.push(`${names(shared)} ${shared.length === 1 ? 'is' : 'are'} shared, so whatever ${b.name} sends ${shared.length === 1 ? 'it' : 'them'} shows in runs other people can read. Keep what is only yours out of those messages, in its instructions.`)
  if (b.visibility === 'team' && own.length) notes.push(`${names(own)} ${own.length === 1 ? 'is' : 'are'} private and can use your /me space, and ${b.name} takes requests from the people it is shared with, so what they ask can end up in a message to ${own.length === 1 ? 'it' : 'them'}.`)
  return notes.length ? notes.join(' ') : undefined
}

function cleanModel(model: string | null | undefined) {
  const m = model?.trim()
  if (!m) return null
  if (!/^[a-z0-9-]+\/[A-Za-z0-9._:-]+$/.test(m)) throw invalid(`"${m}" doesn't look like an AI Gateway model id.`, 'Use provider/model, like anthropic/claude-sonnet-5.5. workspace_ai with listModels shows them all.')
  return m
}

function cleanName(name: string | undefined) {
  const n = (name ?? '').trim().replace(/\s+/g, ' ')
  if (!n || n.length > 60) throw invalid('Give the bot a name of 60 characters or fewer.', 'Something a person would recognize in a list, like "Monday competitor digest".')
  return n
}

function botIcon(raw: string | null | undefined) {
  if (raw == null || !raw.trim()) return null
  const icon = cleanIcon(raw)
  if (!icon) throw invalid(`"${raw}" isn't a single emoji.`, 'Give the bot one emoji as its icon, like 🔭, or null for none.')
  return icon
}

function cleanInstructions(text: string | undefined) {
  const t = (text ?? '').trim()
  if (t.length < 10) throw invalid('Say what the bot should do on each run.', 'Write instructions the way you would brief a colleague: what to check, where to write, when to stay quiet.')
  if (t.length > 12_000) throw invalid('Keep the instructions under 12,000 characters.', 'Put long reference material in a doc and tell the bot to read it.')
  return t
}

async function schedule(workspaceId: string, cron: string | null | undefined, timezone: string) {
  const c = cron?.trim() || null
  if (c) checkCron(c, timezone, { anyInterval: await isUnlimited(workspaceId) })
  return c
}

// ------------------------------------------------------------------ read APIs

async function names(ids: string[]) {
  const uniq = [...new Set(ids.filter(Boolean))]
  if (!uniq.length) return new Map<string, string>()
  const rows = await getDb().select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, uniq))
  return new Map(rows.map((r) => [r.id, r.name]))
}

function botInfo(actor: Actor, b: BotRow, people: Map<string, string>) {
  return {
    id: b.id,
    name: b.name,
    /** workspace: the workspace's own bot, which runs as whoever asks it. */
    kind: b.kind,
    icon: b.icon,
    description: b.description,
    visibility: b.visibility,
    /** The people a team bot is shared with, besides its owner. Null means everyone. */
    sharedWith: b.visibility === 'team' && b.accessUsers ? b.accessUsers.map((id) => ({ userId: id, name: people.get(id) ?? 'Someone who left' })) : null,
    ownerId: b.ownerId,
    owner: isWorkspaceBot(b) ? 'whoever asks' : (people.get(b.ownerId) ?? 'Someone'),
    mine: b.ownerId === actor.userId,
    schedule: b.cron ? describeCron(b.cron, b.timezone) : null,
    cron: b.cron,
    timezone: b.timezone,
    model: b.model,
    enabled: b.enabled,
    pausedReason: b.pausedReason,
    webhook: !!b.webhookTokenHash,
    /** Its runs have a Linux sandbox to run commands in. */
    shell: b.shell,
    /** That sandbox can reach the internet. False: commands work only with what is installed and the files the bot copies in. */
    shellInternet: b.shellInternet,
    slack: b.slackEnabled ? { handle: b.slackHandle } : null,
    /** The Slack channel it watches, and the phrases a message there needs to wake it. */
    slackWatch: b.slackWatch ? { channel: b.slackWatch.channel, name: b.slackWatch.name, private: b.slackWatch.private, contains: b.slackWatch.contains } : null,
    nextRunAt: b.enabled && b.nextRunAt ? b.nextRunAt.getTime() : null,
    lastRun: b.lastRunId ? { id: b.lastRunId, status: b.lastStatus, at: b.lastRunAt?.getTime() ?? null } : null,
  }
}

export async function listBots(actor: Actor) {
  const rows = await visibleBots(actor)
  const people = await names(rows.flatMap((b) => [b.ownerId, ...(b.accessUsers ?? [])]))
  // Which flows run each bot as a step, so the list can say what wakes a bot that has no schedule of its own.
  const f = rows.length ? await import('./flows') : null
  const flows = f ? await f.visibleFlows(actor).catch(() => []) : []
  return Promise.all(rows.map(async (b) => ({ ...botInfo(actor, b, people), flows: f ? (await f.flowsRunningBot(actor, b, flows)).map((x) => x.name) : [] })))
}

/**
 * Whether the actor may read what a run was asked, read and said. A private run is for
 * the person who started it, in the app or their own agent. A bot acting as them doesn't
 * get it either, since what a bot reads lands in its own run, which others can open.
 */
const canOpenRun = (actor: Actor, r: Pick<BotRunRow, 'private' | 'startedBy'>) => !r.private || (r.startedBy === actor.userId && actor.via !== 'bot')

function runInfo(actor: Actor, r: BotRunRow, people: Map<string, string>) {
  const open = canOpenRun(actor, r)
  return {
    id: r.id,
    status: r.status,
    trigger: r.trigger,
    startedBy: r.startedBy ? (people.get(r.startedBy) ?? 'Someone') : null,
    /** Only the person who started it can open it. */
    private: r.private,
    /** Whether whoever is looking is that person. When false, the fields that hold what was said are null. */
    canOpen: open,
    prompt: open ? r.prompt : null,
    input: open ? r.input : null,
    flowRunId: r.flowRunId,
    model: r.model,
    summary: open ? r.summary : null,
    error: open ? r.error : null,
    steps: r.steps,
    tokens: r.tokens,
    /** Of those, input the provider read from its prompt cache, at a fraction of the price. */
    cachedTokens: r.cachedTokens,
    /** Sent to the model and written back by it. Both zero on runs from before they were counted. */
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    /** US dollars at AI Gateway's list price for the model. Null when the run couldn't be priced. */
    cost: r.cost,
    createdAt: r.createdAt.getTime(),
    startedAt: r.startedAt?.getTime() ?? null,
    finishedAt: r.finishedAt?.getTime() ?? null,
  }
}

/**
 * The connections a bot can reach, worked out as its owner, since that's who its runs act as.
 * Null when the owner can't run it any more (left the workspace, or read-only now).
 */
async function botConnections(b: BotRow, viewer: Actor) {
  // The workspace bot uses the asker's connections, so each person is shown their own.
  const owner = await botActor(b, viewer.userId).catch(() => null)
  if (!owner) return null
  const usable = await listConnections(owner, { usableOnly: true })
  const given = b.connections ?? []
  const picked = usable.filter((c) => given.includes(c.slug))
  return {
    connections: picked.map((c) => ({
      slug: c.slug,
      name: c.name,
      presetId: c.presetId,
      url: c.url,
      iconUrl: c.iconUrl,
      type: c.type,
      toolCount: c.toolCount,
      /** For a per-user connection, whether the owner has signed in. */
      status: c.status,
      /** Each person signs in with their own account, so the bot calls it with its owner's login. */
      ownLogin: c.credentialMode === 'per_user',
    })),
    /** Slugs the bot lists that its owner can't use now. Calls to them fail. */
    // The workspace's own bot lists ones only some people can use, which is no fault to report to the rest.
    unavailable: isWorkspaceBot(b) ? [] : given.filter((s) => !usable.some((c) => c.slug === s)),
  }
}

export async function getBot(actor: Actor, ref: string) {
  const b = await findBot(actor, ref)
  const general = isWorkspaceBot(b)
  await failStale(b.id)
  const runs = await getDb().select().from(botRun).where(eq(botRun.botId, b.id)).orderBy(desc(botRun.createdAt)).limit(30)
  const [people, ai, memory, flows, slack, reach, mine] = await Promise.all([
    names([b.ownerId, ...(b.accessUsers ?? []), ...runs.map((r) => r.startedBy ?? '')]),
    aiSettings(b.workspaceId),
    // The bot's own notes live with its agent. Only its owner reads them.
    b.ownerId === actor.userId || general ? agent(b.id).then((a) => a.memory()).catch(() => '') : Promise.resolve(undefined),
    import('./flows').then((f) => f.flowsRunningBot(actor, b)).catch(() => []),
    slackStatus(b),
    botConnections(b, actor),
    general ? Promise.resolve([] as BotRow[]) : siblings(b),
  ])
  const brief = (o: BotRow) => ({ id: o.id, name: o.name, icon: o.icon, description: o.description, enabled: o.enabled })
  return {
    ...botInfo(actor, b, people),
    /** The bots it may send messages to with message_bot. All are its owner's. */
    // Its owner's private bots stay out of what a teammate is shown.
    canMessage: (await messageTargets(b, mine)).filter((o) => canSee(actor, o)).map(brief),
    /** The bots that may send it messages, which wake it. */
    messagedBy: mine.filter((o) => o.canMessage?.includes(b.id) && canSee(actor, o)).map(brief),
    instructions: b.instructions,
    tools: b.tools,
    allTools: toolNamesFor(scopeOf(b)),
    connections: b.connections ?? [],
    /** What those connections come to for its owner, and whose login each one uses. */
    reach,
    paths: b.paths,
    /** Where it keeps files between runs, once a run with the shell has made it. It can always change this folder. */
    workDir: b.shell ? b.workDir : null,
    effectiveModel: b.model ?? ai.model,
    aiConfigured: !!ai.key,
    memory,
    /** Flows that run this bot as one of their steps. */
    flows,
    /** Whether, and how, people ask it things in Slack. */
    slackInfo: slack,
    /** Who is looking, so the page can say "you" for them in a list of people. */
    viewerId: actor.userId,
    canEdit: (b.ownerId === actor.userId || general) && actor.role !== 'viewer',
    canRun: actor.role !== 'viewer',
    /** It has no room for a run started from its page right now. */
    busy: !hasRoom(b, 'manual', runs.filter((r) => r.status === 'queued' || r.status === 'running')),
    canManage: (b.ownerId === actor.userId || general || actor.role === 'admin') && actor.role !== 'viewer',
    runs: runs.map((r) => runInfo(actor, r, people)),
    /** What its runs cost over the last 30 days. */
    spend: await botSpend(actor, { bot: b.id }).then(({ bots: _bots, ...s }) => s),
  }
}

export async function listRuns(actor: Actor, opts: { bot?: string; status?: BotRunStatus; limit?: number } = {}) {
  const bots = opts.bot ? [await findBot(actor, opts.bot)] : await visibleBots(actor)
  if (!bots.length) return []
  const rows = await getDb()
    .select()
    .from(botRun)
    .where(and(inArray(botRun.botId, bots.map((b) => b.id)), ...(opts.status ? [eq(botRun.status, opts.status)] : [])))
    .orderBy(desc(botRun.createdAt))
    .limit(Math.min(opts.limit ?? 30, 200))
  const people = await names(rows.map((r) => r.startedBy ?? ''))
  const byId = new Map(bots.map((b) => [b.id, b.name]))
  return rows.map((r) => ({ bot: byId.get(r.botId) ?? '', botId: r.botId, ...runInfo(actor, r, people) }))
}

const DAY_MS = 86_400_000

/**
 * What the bots the actor can see spent on model turns over the last `days` days: in all, by
 * bot, by model and by day (UTC). Costs are AI Gateway's list price for the model at the time
 * of each turn. Runs that couldn't be priced count in `unpricedRuns` and add nothing to cost.
 */
export async function botSpend(actor: Actor, opts: { bot?: string; days?: number } = {}) {
  const days = Math.min(Math.max(Math.round(opts.days ?? 30), 1), 90)
  const bots = opts.bot ? [await findBot(actor, opts.bot)] : await visibleBots(actor)
  // Whole UTC days, today included.
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS
  const since = today - (days - 1) * DAY_MS
  const day = sql<string>`date(${botRun.createdAt} / 1000, 'unixepoch')`
  const rows = bots.length
    ? await getDb()
        .select({
          botId: botRun.botId,
          model: botRun.model,
          day,
          runs: sql<number>`count(*)`,
          unpriced: sql<number>`sum(case when ${botRun.cost} is null and ${botRun.tokens} > 0 then 1 else 0 end)`,
          cost: sql<number>`coalesce(sum(${botRun.cost}), 0)`,
          tokens: sql<number>`sum(${botRun.tokens})`,
          inputTokens: sql<number>`sum(${botRun.inputTokens})`,
          outputTokens: sql<number>`sum(${botRun.outputTokens})`,
          // Only where the input was counted too, so the cached share of input never mixes in older runs.
          cachedTokens: sql<number>`sum(case when ${botRun.inputTokens} > 0 then ${botRun.cachedTokens} else 0 end)`,
        })
        .from(botRun)
        .where(and(eq(botRun.workspaceId, actor.workspaceId), inArray(botRun.botId, bots.map((b) => b.id)), gte(botRun.createdAt, new Date(since))))
        .groupBy(botRun.botId, botRun.model, day)
    : []
  type Sum = { runs: number; unpricedRuns: number; cost: number; tokens: number; inputTokens: number; outputTokens: number; cachedTokens: number }
  const zero = (): Sum => ({ runs: 0, unpricedRuns: 0, cost: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 })
  const add = (to: Sum, r: (typeof rows)[number]) => {
    to.runs += r.runs
    to.unpricedRuns += r.unpriced
    to.cost += r.cost
    to.tokens += r.tokens
    to.inputTokens += r.inputTokens
    to.outputTokens += r.outputTokens
    to.cachedTokens += r.cachedTokens
  }
  const total = zero()
  const byBot = new Map<string, Sum>()
  const byModel = new Map<string, Sum>()
  const byDay = new Map<string, Sum>()
  for (let t = since; t <= today; t += DAY_MS) byDay.set(new Date(t).toISOString().slice(0, 10), zero())
  const into = (m: Map<string, Sum>, key: string, r: (typeof rows)[number]) => {
    let s = m.get(key)
    if (!s) m.set(key, (s = zero()))
    add(s, r)
  }
  for (const r of rows) {
    add(total, r)
    into(byBot, r.botId, r)
    // A run that never reached a model turn has no model.
    if (r.model) into(byModel, r.model, r)
    into(byDay, r.day, r)
  }
  const byCost = <T extends Sum>(list: T[]) => list.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
  return {
    days,
    since,
    currency: 'USD' as const,
    ...total,
    bots: byCost(bots.filter((b) => byBot.has(b.id)).map((b) => ({ id: b.id, name: b.name, icon: b.icon, kind: b.kind, ...byBot.get(b.id)! }))),
    models: byCost([...byModel].map(([model, s]) => ({ model, ...s }))),
    byDay: [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([date, s]) => ({ date, ...s })),
  }
}

async function requireRun(actor: Actor, runId: string) {
  const [r] = await getDb().select().from(botRun).where(and(eq(botRun.id, runId), eq(botRun.workspaceId, actor.workspaceId)))
  const b = r ? await loadBot(r.botId) : undefined
  if (!r || !b || !canSee(actor, b)) throw notFound(`Run "${runId}"`, 'Use bot_runs to list recent runs.')
  return { run: r, bot: b }
}

export async function getRun(actor: Actor, runId: string) {
  const { run: r, bot: b } = await requireRun(actor, runId)
  if (!canOpenRun(actor, r)) {
    const who = r.startedBy === actor.userId ? 'you' : ((await names([r.startedBy ?? ''])).get(r.startedBy ?? '') ?? 'the person who asked')
    throw forbidden(
      `Only ${who} can open this run.`,
      r.startedBy === actor.userId
        ? 'It was handed messages from a Slack channel not everyone is in, so a bot can\'t read it for you. Open it in the app or from your own agent.'
        : 'It was handed messages from a Slack channel not everyone is in. The answer is in that Slack thread.',
    )
  }
  const [events, people] = await Promise.all([
    getDb().select().from(botRunEvent).where(eq(botRunEvent.runId, r.id)).orderBy(botRunEvent.id).limit(1000),
    names([r.startedBy ?? '', b.ownerId]),
  ])
  return {
    bot: b.name,
    botId: b.id,
    runsAs: people.get(isWorkspaceBot(b) ? (r.startedBy ?? '') : b.ownerId) ?? 'Someone',
    ...runInfo(actor, r, people),
    canCancel: actor.role !== 'viewer' && (b.ownerId === actor.userId || actor.role === 'admin' || r.startedBy === actor.userId),
    events: events.map((e) => ({ id: e.id, at: e.at.getTime(), kind: e.kind, agent: e.agent, name: e.name, input: e.input, output: e.output, ok: e.ok })),
  }
}

// ------------------------------------------------------------------ changes

export async function createBot(actor: Actor, input: BotInput) {
  requireRole(actor, 'member', 'create bots')
  const db = getDb()
  // Naming people to share it with makes it a team bot.
  const visibility = (input.visibility ?? (input.people?.length ? 'team' : 'private')) === 'team' ? 'team' : 'private'
  const name = cleanName(input.name)
  const timezone = input.timezone?.trim() || 'UTC'
  const values = {
    id: newId('bot'),
    workspaceId: actor.workspaceId,
    name,
    description: input.description?.trim().slice(0, 300) || null,
    icon: botIcon(input.icon),
    instructions: cleanInstructions(input.instructions),
    visibility,
    accessUsers: await cleanPeople(actor, actor.userId, visibility, input.people),
    ownerId: actor.userId,
    model: cleanModel(input.model),
    cron: await schedule(actor.workspaceId, input.cron, timezone),
    timezone,
    tools: cleanTools(input.tools),
    connections: await cleanConnections(actor, input.connections),
    paths: cleanPaths(actor, visibility, input.paths),
    // On unless the person making it says no.
    shell: input.shell !== false,
    shellInternet: input.shellInternet !== false,
    enabled: input.enabled !== false,
  } satisfies typeof bot.$inferInsert
  const canMessage = await cleanCanMessage(values, input.canMessage)

  const [count] = await db.select({ n: sql<number>`count(*)` }).from(bot).where(and(eq(bot.workspaceId, actor.workspaceId), eq(bot.kind, 'bot')))
  if ((count?.n ?? 0) >= MAX_BOTS && !(await isUnlimited(actor.workspaceId))) throw new AppError('conflict', `This workspace already has ${MAX_BOTS} bots.`, { hint: 'Delete ones nobody uses with bot_delete.' })
  const [taken] = await db.select({ id: bot.id }).from(bot).where(and(eq(bot.workspaceId, actor.workspaceId), eq(bot.ownerId, actor.userId), sql`lower(${bot.name}) = ${name.toLowerCase()}`))
  if (taken) throw new AppError('conflict', `You already have a bot called "${name}".`, { hint: 'Change that one with bot_update, or pick another name.' })

  // Its Slack handle first, so a handle that's taken stops the bot being made.
  const slack = input.slack ? await enableSlack(actor, { ...values, slackEnabled: false, slackConnectionId: null, slackTeamId: null, slackGroupId: null, slackHandle: null } as BotRow, { handle: input.slackHandle }) : undefined
  // The same for the channel it watches: one the app or its owner isn't in stops it too.
  const watching = input.slackWatch ? await watchChannel(actor, { workspaceId: actor.workspaceId, slackConnectionId: slack?.set.slackConnectionId ?? null }, input.slackWatch) : undefined
  await db.insert(bot).values({ ...values, canMessage, ...slack?.set, ...watching })
  const hook = input.webhook ? await newWebhook(values.id) : undefined
  await (await agent(values.id)).sync()
  await logActivity(actor, 'bot_create', { details: { bot: name, botId: values.id, schedule: values.cron ? describeCron(values.cron, timezone) : 'on demand' }, audience: audienceOf(values) })
  notify(values, 'bot_create')
  const ai = await aiSettings(actor.workspaceId)
  return {
    ...(await getBot(actor, values.id)),
    runs: undefined,
    ...hook,
    note: ai.key ? undefined : 'AI is not set up for this workspace yet, so runs will fail until an admin adds a Vercel AI Gateway key in Settings → AI.',
    slackNote: slack?.note,
    loginNote: visibility === 'team' ? await ownLoginNote(actor, values) : undefined,
    messageNote: canMessage ? messageNote(values, await messageTargets({ ...values, canMessage })) : undefined,
  }
}

export async function updateBot(actor: Actor, ref: string, input: BotInput) {
  const b = await findBot(actor, ref)
  requireRole(actor, 'member', 'change bots')
  const onlyPausing = Object.keys(input).every((k) => k === 'enabled' || (input as Record<string, unknown>)[k] === undefined)
  const general = isWorkspaceBot(b)
  if (general) {
    // The workspace's own bot is everyone's to shape, but not to hide, schedule or point elsewhere.
    const fixed = (['visibility', 'people', 'cron', 'webhook', 'slackWatch', 'paths', 'canMessage'] as const).filter((k) => input[k] !== undefined)
    if (fixed.length) {
      throw invalid(
        `${b.name} is the workspace's own bot, so its ${fixed.join(', ')} can't change.`,
        'It is shared with everyone, works in /team and runs when someone asks it. For a schedule, a webhook, other access or messages to other bots, make a separate bot with bot_create.',
      )
    }
  }
  // Admins can stop a team bot, but what it does is up to the person it runs as.
  else if (!(onlyPausing && input.enabled === false && actor.role === 'admin')) requireOwner(actor, b, 'change it')

  const visibility = input.visibility ?? (input.people?.length ? 'team' : b.visibility)
  const timezone = input.timezone?.trim() || b.timezone
  const set: Partial<typeof bot.$inferInsert> = { updatedAt: new Date() }
  if (input.name !== undefined) set.name = cleanName(input.name)
  if (input.description !== undefined) set.description = input.description?.trim().slice(0, 300) || null
  if (input.icon !== undefined) set.icon = botIcon(input.icon)
  if (input.instructions !== undefined) set.instructions = cleanInstructions(input.instructions)
  if (input.model !== undefined) set.model = cleanModel(input.model)
  if (input.tools !== undefined) set.tools = cleanTools(input.tools, general)
  if (input.connections !== undefined) set.connections = await cleanConnections(actor, input.connections, general ? (b.connections ?? []) : [])
  if (input.cron !== undefined || input.timezone !== undefined) {
    set.cron = await schedule(b.workspaceId, input.cron !== undefined ? input.cron : b.cron, timezone)
    set.timezone = timezone
  }
  if (input.shell !== undefined) set.shell = input.shell
  if (input.shellInternet !== undefined) set.shellInternet = input.shellInternet
  if (input.canMessage !== undefined) set.canMessage = await cleanCanMessage(b, input.canMessage)
  if (visibility !== b.visibility) {
    set.visibility = visibility
    // Its working folder is in the space it works in, so it gets a new one there on its next run.
    set.workDir = null
  }
  // A private bot has no list. Sharing one with the team starts from everyone unless people are named.
  if (input.people !== undefined || visibility !== b.visibility) set.accessUsers = await cleanPeople(actor, b.ownerId, visibility, input.people)
  if (input.paths !== undefined) set.paths = cleanPaths(actor, visibility, input.paths)
  else if (visibility === 'team' && b.visibility !== 'team') {
    // Sharing a bot takes it out of its owner's personal space.
    const keep = (list: string[]) => list.filter((p) => p.startsWith('/team'))
    const paths = { read: keep(b.paths.read), write: keep(b.paths.write) }
    set.paths = paths.read.length || paths.write.length ? paths : defaultPaths('team')
  }
  if (input.enabled !== undefined) {
    set.enabled = input.enabled
    set.pausedReason = null
  }
  if (input.webhook === false) set.webhookTokenHash = null
  if (input.slackWatch === null) Object.assign(set, { slackWatch: null, slackWatchTeamId: null })
  else if (input.slackWatch) Object.assign(set, await watchChannel(actor, b, input.slackWatch))
  if (set.name && set.name.toLowerCase() !== b.name.toLowerCase()) {
    const [taken] = await getDb().select({ id: bot.id }).from(bot).where(and(eq(bot.workspaceId, b.workspaceId), eq(bot.ownerId, b.ownerId), sql`lower(${bot.name}) = ${set.name.toLowerCase()}`))
    if (taken) throw new AppError('conflict', `You already have a bot called "${set.name}".`)
  }
  let slackNote: string | undefined
  if (input.slack === false) Object.assign(set, await disableSlack(b))
  else if (input.slack === true || (input.slackHandle !== undefined && b.slackEnabled)) {
    const r = await enableSlack(actor, b, { handle: input.slackHandle, name: set.name ?? b.name })
    Object.assign(set, r.set)
    slackNote = r.note
  } else if (set.name && set.name !== b.name) await renameSlackGroup(b, set.name)
  await getDb().update(bot).set(set).where(eq(bot.id, b.id))
  const hook = input.webhook ? await newWebhook(b.id) : undefined
  await (await agent(b.id)).sync()
  const after = { ...b, ...set } as BotRow
  const action = onlyPausing && input.enabled !== undefined ? (input.enabled ? 'bot_resume' : 'bot_pause') : 'bot_update'
  // Someone a bot was just hidden from should still see that it changed.
  await logActivity(actor, action, { details: { bot: after.name, botId: b.id, changed: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined) }, audience: audienceOf(after) })
  // Whoever could see it before hears about the change, as well as whoever can now.
  notify(b, action)
  if (after.visibility !== b.visibility || JSON.stringify(after.accessUsers ?? null) !== JSON.stringify(b.accessUsers ?? null)) notify(after, action)
  // Said when who can read a team bot's runs changes or its connections do, not on every edit.
  const reshared = after.visibility !== b.visibility || JSON.stringify(after.accessUsers ?? null) !== JSON.stringify(b.accessUsers ?? null)
  const loginNote = !general && after.visibility === 'team' && (reshared || input.connections !== undefined) ? await ownLoginNote(actor, after, b) : undefined
  // Said when the list changes, or when sharing changes who reads the runs at either end.
  const messageNoteText = !general && after.canMessage?.length && (input.canMessage !== undefined || after.visibility !== b.visibility) ? messageNote(after, await messageTargets(after)) : undefined
  return { ...(await getBot(actor, b.id)), runs: undefined, ...hook, slackNote, loginNote, messageNote: messageNoteText }
}

export async function deleteBot(actor: Actor, ref: string) {
  const b = await findBot(actor, ref)
  requireRole(actor, 'member', 'delete bots')
  if (isWorkspaceBot(b)) throw forbidden(`${b.name} is the workspace's own bot and can't be deleted.`, 'Pause it with bot_update({ enabled: false }) to stop it answering.')
  if (b.ownerId !== actor.userId && actor.role !== 'admin') throw forbidden('Only the bot\'s owner or an admin can delete it.')
  // Stop the agent first: once the row is gone nothing would ever cancel its schedule.
  await (await agent(b.id)).remove().catch((err) => console.error('[bots] remove agent failed', b.id, err))
  if (b.slackEnabled) await disableSlack(b).catch(() => {})
  await getDb().delete(bot).where(eq(bot.id, b.id))
  await logActivity(actor, 'bot_delete', { details: { bot: b.name, botId: b.id }, audience: audienceOf(b) })
  notify(b, 'bot_delete')
  return { deleted: b.name }
}

// ------------------------------------------------------------------ runs

/**
 * Mark runs that never finished (the agent was evicted mid-run and couldn't pick them up) so they
 * don't block the next one. A run counts as lost when it is old and has done nothing for as long:
 * one that was picked up again after a restart can be older and still working.
 */
async function failStale(botId: string) {
  const cutoff = Date.now() - STALE_RUN_MS
  const lost = await getDb()
    .update(botRun)
    .set({ status: 'failed', error: 'The run stopped before it finished.', finishedAt: new Date() })
    .where(
      and(
        eq(botRun.botId, botId),
        inArray(botRun.status, ['queued', 'running']),
        sql`${botRun.createdAt} < ${cutoff}`,
        // Plain names: drizzle drops table names from columns in an update, which would make bot_run.id ambiguous here.
        sql`not exists (select 1 from bot_run_event e where e.run_id = bot_run.id and e.at >= ${cutoff})`,
      ),
    )
    .returning({ id: botRun.id, flowRunId: botRun.flowRunId })
  if (lost.length) await getDb().update(bot).set({ lastStatus: 'failed' }).where(and(eq(bot.id, botId), inArray(bot.lastRunId, lost.map((r) => r.id))))
  for (const r of lost) await tellFlow(r, 'failed')
}

/**
 * A request is someone asking and waiting on the answer: an ask in Slack, or the
 * workspace's own bot asked from its page. Every other run is a job, the bot's
 * own work: a scheduled run, a webhook batch, messages from a channel it watches or from other bots, a flow step, Run now.
 */
const isRequest = (b: BotRow, trigger: BotRunRow['trigger']) => trigger === 'slack' || (trigger === 'manual' && isWorkspaceBot(b))

/**
 * Whether the bot can take one more run of this kind. It does one job at a time,
 * so a slow scheduled run doesn't pile up on itself and a burst of webhook events
 * becomes one run. It answers a few requests at once, since they come from
 * different people about different things, and none of them wait behind a job.
 */
function hasRoom(b: BotRow, trigger: BotRunRow['trigger'], active: { trigger: BotRunRow['trigger'] }[]) {
  const request = isRequest(b, trigger)
  return active.filter((r) => isRequest(b, r.trigger) === request).length < (request ? MAX_REQUESTS_AT_ONCE : 1)
}

/**
 * Record a new run, or return null when the bot has no room for it (see hasRoom).
 * Called by the agent for scheduled, webhook and Slack runs, and by runBot for manual ones.
 */
export async function beginRun(
  b: BotRow,
  opts: { trigger: BotRunRow['trigger']; startedBy?: string | null; prompt?: string | null; input?: string | null; flowRunId?: string | null; id?: string; private?: boolean },
) {
  await failStale(b.id)
  const db = getDb()
  const active = await db.select({ trigger: botRun.trigger }).from(botRun).where(and(eq(botRun.botId, b.id), inArray(botRun.status, ['queued', 'running'])))
  if (!hasRoom(b, opts.trigger, active)) return null
  const id = opts.id ?? newId('brun')
  await db.insert(botRun).values({
    id,
    botId: b.id,
    workspaceId: b.workspaceId,
    status: 'queued',
    trigger: opts.trigger,
    startedBy: opts.startedBy ?? null,
    prompt: opts.prompt ?? null,
    input: opts.input ?? null,
    flowRunId: opts.flowRunId ?? null,
    private: !!opts.private,
  })
  await db.update(bot).set({ lastRunId: id, lastRunAt: new Date(), lastStatus: 'queued' }).where(eq(bot.id, b.id))
  notify(b, 'bot_run')
  return id
}

export async function runBot(actor: Actor, ref: string, opts: { prompt?: string } = {}) {
  const b = await findBot(actor, ref)
  requireRole(actor, 'member', 'run bots')
  const prompt = opts.prompt?.trim() || null
  const general = isWorkspaceBot(b)
  if (general && !prompt) throw invalid(`Say what you want ${b.name} to do.`, 'Pass the request as prompt. The run acts as you, in the team space.')
  if (general && !b.enabled) throw invalid(`${b.name} is paused.`, 'Resume it with bot_update({ enabled: true }).')
  // A run acts with the owner's access, so only the owner gets to steer it. The workspace bot acts as whoever asks.
  if (prompt && !general && b.ownerId !== actor.userId) throw forbidden('Only the bot\'s owner can add a request to a run.', 'Run it without one, or ask the owner.')
  if (prompt && prompt.length > 4000) throw invalid('Keep the request under 4,000 characters.')
  await botActor(b, actor.userId)
  const runId = await beginRun(b, { trigger: 'manual', startedBy: actor.userId, prompt })
  if (!runId) {
    throw general
      ? new AppError('conflict', `${b.name} is already answering ${MAX_REQUESTS_AT_ONCE} requests.`, { hint: 'Ask again when one of them finishes (bot_runs).' })
      : new AppError('conflict', `${b.name} is already running.`, { hint: 'Wait for it to finish (bot_runs), or cancel it with bot_run_cancel.' })
  }
  await (await agent(b.id)).start(runId)
  return { runId, bot: b.name, status: 'queued' as const, next: 'Runs take a minute or more. Check on it with bot_run_get.' }
}

export async function cancelRun(actor: Actor, runId: string) {
  const { run: r, bot: b } = await requireRun(actor, runId)
  requireRole(actor, 'member', 'cancel runs')
  if (b.ownerId !== actor.userId && actor.role !== 'admin' && r.startedBy !== actor.userId) throw forbidden('Only the bot\'s owner, an admin or whoever started the run can cancel it.')
  if (r.status !== 'queued' && r.status !== 'running') return { runId, status: r.status }
  await finishRun(b, runId, { status: 'cancelled', error: `Cancelled by ${actor.userName}.` })
  await (await agent(b.id)).cancel(runId).catch(() => {})
  return { runId, status: 'cancelled' as const }
}

// ------------------------------------------------------------------ what the agent writes

export async function markRunning(b: BotRow, runId: string, model: string) {
  const claimed = await getDb()
    .update(botRun)
    .set({ status: 'running', startedAt: new Date(), model })
    .where(and(eq(botRun.id, runId), eq(botRun.status, 'queued')))
    .returning({ id: botRun.id })
  if (claimed.length) {
    await getDb().update(bot).set({ lastStatus: 'running' }).where(and(eq(bot.id, b.id), eq(bot.lastRunId, runId)))
    notify(b, 'bot_run_running')
  }
  return claimed.length > 0
}

const clip = (s: string | null | undefined) => (s == null ? null : s.length > MAX_EVENT_TEXT ? `${s.slice(0, MAX_EVENT_TEXT)}… (${s.length.toLocaleString()} characters)` : s)

export async function addEvent(
  b: Pick<BotRow, 'workspaceId' | 'visibility' | 'ownerId' | 'accessUsers'>,
  runId: string,
  e: { kind: 'say' | 'think' | 'tool' | 'subagent' | 'note'; agent?: string | null; name?: string | null; input?: string | null; output?: string | null; ok?: boolean },
) {
  const row = { runId, kind: e.kind, agent: e.agent ?? null, name: e.name ?? null, input: clip(e.input), output: clip(e.output), ok: e.ok !== false }
  // A step is the run's log, not its work. The database can refuse writes for seconds at a time under
  // load, and a run shouldn't fail over one lost line: wait it out, then go on without it. If a try
  // landed before its error came back the line shows twice, which is the smaller harm.
  try {
    await patiently('run event', () => getDb().insert(botRunEvent).values(row))
  } catch (err) {
    console.error('[bots] run event not saved', runId, e.kind, (err as Error).message)
    return
  }
  notify(b, 'bot_run_event')
}

export async function addUsage(runId: string, turn: { tokens: number; cachedTokens: number; inputTokens: number; outputTokens: number; cost: number | null }) {
  // The count is bookkeeping, like a step: a run (or one of its subagents) shouldn't die over a missed one.
  try {
    await patiently('run usage', () =>
      getDb()
        .update(botRun)
        .set({
          steps: sql`${botRun.steps} + 1`,
          tokens: sql`${botRun.tokens} + ${turn.tokens}`,
          cachedTokens: sql`${botRun.cachedTokens} + ${turn.cachedTokens}`,
          inputTokens: sql`${botRun.inputTokens} + ${turn.inputTokens}`,
          outputTokens: sql`${botRun.outputTokens} + ${turn.outputTokens}`,
          // A turn that couldn't be priced leaves the cost as it was, so a run with none stays null.
          ...(turn.cost === null ? {} : { cost: sql`coalesce(${botRun.cost}, 0) + ${turn.cost}` }),
        })
        .where(eq(botRun.id, runId)),
    )
  } catch (err) {
    console.error('[bots] run usage not saved', runId, (err as Error).message)
  }
}

/** The run's status, waiting out a database that is refusing work for a moment. */
export async function runStatus(runId: string) {
  const [r] = await patiently('run status', () => getDb().select({ status: botRun.status }).from(botRun).where(eq(botRun.id, runId)))
  return r?.status
}

/**
 * Close a run. A run that was already closed (cancelled, say) keeps its first ending.
 *
 * A run that isn't closed stays "running" until the stale sweep fails it, whatever it did, so
 * this waits out a database that is refusing writes instead of giving up on the first error.
 */
export async function finishRun(b: BotRow, runId: string, end: { status: 'succeeded' | 'failed' | 'cancelled'; summary?: string | null; error?: string | null }) {
  const summary = end.summary ?? null
  const error = end.error ?? null
  const closed = await patiently('close run', async (attempt) => {
    const rows = await getDb()
      .update(botRun)
      .set({ status: end.status, summary, error, finishedAt: new Date() })
      .where(and(eq(botRun.id, runId), inArray(botRun.status, ['queued', 'running'])))
      .returning({ id: botRun.id, flowRunId: botRun.flowRunId })
    if (rows.length || !attempt) return rows
    // An earlier try may have landed before its error came back. If the run now ends the way this
    // call was ending it, that was this call, and the rest of closing it is still owed.
    const [now] = await getDb().select({ id: botRun.id, flowRunId: botRun.flowRunId, status: botRun.status, summary: botRun.summary, error: botRun.error }).from(botRun).where(eq(botRun.id, runId))
    return now && now.status === end.status && now.summary === summary && now.error === error ? [{ id: now.id, flowRunId: now.flowRunId }] : []
  })
  if (!closed.length) return false
  // The run is closed. What follows tells others about it, and none of it should undo that.
  await patiently('bot status', () => getDb().update(bot).set({ lastStatus: end.status }).where(and(eq(bot.id, b.id), eq(bot.lastRunId, runId)))).catch((err) =>
    console.error('[bots] bot status not saved', b.id, runId, (err as Error).message),
  )
  notify(b, `bot_run_${end.status}`)
  await tellFlow(closed[0]!, end.status)
  return true
}

// ------------------------------------------------------------------ webhooks

/** Give a bot a fresh webhook URL. The token is only ever shown here. */
async function newWebhook(botId: string) {
  const token = `${WEBHOOK_PREFIX}${randomToken(24)}`
  await getDb().update(bot).set({ webhookTokenHash: await sha256Hex(token) }).where(eq(bot.id, botId))
  return {
    webhookUrl: `${appUrl()}/api/bots/hook/${token}`,
    webhookNote: 'POST to this URL to wake the bot. The body (JSON or text) reaches the run as data. This is the only time the URL is shown, so save it where the sender needs it. Anyone with the URL can start runs.',
  }
}

/** POST /api/bots/hook/<token>: hand the event to the bot's agent, which runs now or right after its current run. */
export async function handleWebhook(token: string, body: string) {
  const [b] = await getDb().select().from(bot).where(eq(bot.webhookTokenHash, await sha256Hex(token)))
  if (!b) throw notFound('Webhook')
  if (!b.enabled) throw new AppError('conflict', `${b.name} is paused.`, { hint: b.pausedReason ?? 'Resume the bot to start taking events again.' })
  if (new TextEncoder().encode(body).length > MAX_INPUT_BYTES) throw new AppError('too_large', `Send at most ${MAX_INPUT_BYTES / 1000} KB.`, { hint: 'Send a link or an id and let the bot fetch the rest.' })
  const [recent] = await getDb()
    .select({ n: sql<number>`count(*)` })
    .from(botRun)
    .where(and(eq(botRun.botId, b.id), eq(botRun.trigger, 'webhook'), sql`${botRun.createdAt} > ${Date.now() - 3600_000}`))
  if ((recent?.n ?? 0) >= MAX_WEBHOOK_RUNS_PER_HOUR && !(await isUnlimited(b.workspaceId))) {
    throw new AppError('conflict', `${b.name} already ran ${MAX_WEBHOOK_RUNS_PER_HOUR} times from its webhook in the last hour.`, { hint: 'Send events less often, or batch them.' })
  }
  const r = await (await agent(b.id)).wake(body)
  return { ok: true, bot: b.name, ...r }
}

/** Someone asked the bot something in Slack. Its agent answers in the thread, now or once it has room. */
export async function askFromSlack(b: BotRow, ask: SlackAsk) {
  return (await agent(b.id)).askSlack(ask)
}

/** A message landed in the Slack channel the bot watches. Its agent runs now, or right after its current job. */
export async function watchFromSlack(b: BotRow, message: SlackWatched) {
  return (await agent(b.id)).watchSlack(message)
}

// ------------------------------------------------------------------ messages between bots

/**
 * One bot's message to another, as it waits in the other's inbox. `startedBy` and `private`
 * are the sending run's: the run it wakes is the same person's doing, and no more open.
 */
export type BotMessage = { key: string; from: string; fromId: string; runId: string; text: string; hops: number; startedBy: string | null; private: boolean }

/** What a run woken by messages holds as its input. */
export type BotMessages = { hops: number; messages: { from: string; fromId: string; runId: string; text: string }[] }

export function readMessages(input: string | null): BotMessages {
  try {
    const v = JSON.parse(input ?? '') as BotMessages
    if (v && Array.isArray(v.messages)) return { hops: Number(v.hops) || 1, messages: v.messages }
  } catch {}
  return { hops: 1, messages: [] }
}

/**
 * message_bot: hand a message from the bot running `runId` to one of the bots it may
 * message. The other bot wakes with it, now or after the job it is on, and works on its
 * own. Nothing comes back unless it messages back, which takes its own allowlist.
 */
export async function sendBotMessage(from: BotRow, runId: string, to: unknown, message: unknown) {
  const text = String(message ?? '').trim()
  const ref = String(to ?? '').trim()
  const targets = isWorkspaceBot(from) ? [] : await messageTargets(from)
  if (!targets.length) throw forbidden("This bot isn't allowed to message any bots.", 'Its owner can list some on it (canMessage).')
  const target = targets.find((o) => o.id === ref) ?? targets.find((o) => o.name.toLowerCase() === ref.toLowerCase())
  if (!target) throw forbidden(`This bot isn't allowed to message "${ref}".`, `It may message: ${targets.map((o) => o.name).join(', ')}.`)
  if (!text) throw invalid('Say what you are telling it.', 'The other bot sees only this message, so write it to stand on its own.')
  if (text.length > MAX_MESSAGE_CHARS) throw new AppError('too_large', `Keep a message under ${MAX_MESSAGE_CHARS.toLocaleString()} characters.`, { hint: 'Write the long part to a doc both of you can read and send its path.' })
  if (!target.enabled) throw new AppError('conflict', `${target.name} is paused, so it won't get this.`, { hint: target.pausedReason ?? 'Its owner can resume it.' })

  const db = getDb()
  const [run] = await db.select({ trigger: botRun.trigger, input: botRun.input, startedBy: botRun.startedBy, private: botRun.private }).from(botRun).where(and(eq(botRun.id, runId), eq(botRun.botId, from.id)))
  if (!run) throw notFound('This run')
  const hops = (run.trigger === 'bot' ? readMessages(run.input).hops : 0) + 1
  if (hops > MAX_MESSAGE_HOPS) {
    throw new AppError('conflict', `This run is already ${MAX_MESSAGE_HOPS} messages down a chain of bots messaging each other, so it can't send another.`, { hint: 'Finish the work here, and say in your reply what is left for the other bot.' })
  }
  const [sent] = await db.select({ n: sql<number>`count(*)` }).from(botRunEvent).where(and(eq(botRunEvent.runId, runId), eq(botRunEvent.name, 'message_bot'), eq(botRunEvent.ok, true)))
  if ((sent?.n ?? 0) >= MAX_MESSAGES_PER_RUN) throw new AppError('conflict', `A run sends at most ${MAX_MESSAGES_PER_RUN} messages.`, { hint: 'Put what is left in one doc and say where it is in your reply.' })
  const [recent] = await db
    .select({ n: sql<number>`count(*)` })
    .from(botRun)
    .where(and(eq(botRun.botId, target.id), eq(botRun.trigger, 'bot'), sql`${botRun.createdAt} > ${Date.now() - 3600_000}`))
  if ((recent?.n ?? 0) >= MAX_MESSAGE_RUNS_PER_HOUR && !(await isUnlimited(target.workspaceId))) {
    throw new AppError('conflict', `${target.name} already ran ${MAX_MESSAGE_RUNS_PER_HOUR} times from other bots' messages in the last hour.`, { hint: 'Leave it for now and say so in your reply.' })
  }

  const msg: BotMessage = { key: newId('bmsg'), from: from.name, fromId: from.id, runId, text, hops, startedBy: run.startedBy, private: run.private }
  const r = await (await agent(target.id)).receive(msg)
  if (r.status === 'full') throw new AppError('conflict', `${target.name} has too many messages waiting already.`, { hint: 'Leave it for now and say so in your reply.' })
  const back = target.canMessage?.includes(from.id)
  return [
    r.status === 'started' ? `Sent. ${target.name} started a run with your message.` : `Sent. ${target.name} is busy, so it takes your message on its next run.`,
    `It works on its own and sees nothing of this run but the message. ${back ? 'If it messages you back, that starts a new run of you later: nothing more arrives in this one, so do not wait.' : "It can't message you back, so nothing comes back here. Do not wait for it."}`,
  ].join(' ')
}

// ------------------------------------------------------------------ bots as flow steps

/** Wake the flow run waiting in bots.run(). It reads the result itself. */
async function tellFlow(r: { id: string; flowRunId: string | null }, status: string) {
  if (!r.flowRunId) return
  try {
    const inst = await getEnv().FLOWS.get(r.flowRunId)
    await inst.sendEvent({ type: `bot-${r.id}`.slice(0, 100), payload: { status } })
  } catch (err) {
    // The flow finished or was cancelled; it has nothing left to wake.
    console.warn('[bots] could not wake flow run', r.flowRunId, (err as Error)?.message)
  }
}

/** Whether the actor owns a bot with this name. A flow may hand a bot input only as its owner. */
export async function ownsBot(actor: Pick<Actor, 'workspaceId' | 'userId'>, name: string) {
  const [b] = await getDb()
    .select({ id: bot.id })
    .from(bot)
    .where(and(eq(bot.workspaceId, actor.workspaceId), eq(bot.ownerId, actor.userId), sql`lower(${bot.name}) = ${name.toLowerCase()}`))
  return !!b
}

/**
 * bots.run() in a flow: start the named bot for the flow run `parent`, which
 * acts as `runAs`. Idempotent per `key`, so a retried step finds the run it
 * already started. A busy bot throws a conflict, which the step retries.
 */
export async function startFlowRun(runAs: Actor, parent: { id: string; flowName: string; team: boolean }, name: string, input: unknown, key: string) {
  const id = `brun_${(await sha256Hex(`flowbot:${parent.id}:${key}`)).slice(0, 24)}`
  const [existing] = await getDb().select().from(botRun).where(eq(botRun.id, id))
  if (existing) {
    if (existing.flowRunId !== parent.id) throw forbidden('That run belongs to another flow.')
    return { runId: id, finished: existing.status !== 'queued' && existing.status !== 'running' }
  }
  if (runAs.role === 'viewer') throw forbidden('Read-only members can\'t run bots.')
  const k = name.trim().toLowerCase()
  const named = (await visibleBots(runAs)).filter((x) => x.name.toLowerCase() === k)
  // Team flows only run team bots. A private flow prefers its owner's own bot.
  const b = parent.team ? named.find((x) => x.visibility === 'team') : (named.find((x) => x.ownerId === runAs.userId) ?? named[0])
  if (!b) {
    throw notFound(`Bot "${name}"`, parent.team && named.length ? 'Team flows can only run team bots. Share the bot with the team first.' : `${runAs.userName} can't see a bot with that name.`)
  }
  if (!b.enabled) throw invalid(`${b.name} is paused.`, b.pausedReason ?? 'Resume it with bot_update before a flow can run it.')
  const text = input == null ? null : typeof input === 'string' ? input : JSON.stringify(input, null, 2)
  // The bot acts with its owner's access, so only the owner's runs get to hand it anything.
  if (text && !isWorkspaceBot(b) && b.ownerId !== runAs.userId) {
    throw forbidden(`${parent.flowName} runs as ${runAs.userName}, and only the owner of ${b.name} can pass it input.`, 'Call bots.run without input, or have the bot\'s owner run or schedule this flow.')
  }
  if (text && new TextEncoder().encode(text).length > MAX_INPUT_BYTES) {
    throw new AppError('too_large', `bots.run input is over ${MAX_INPUT_BYTES / 1000} KB.`, { hint: 'Write it to a doc and pass the path.' })
  }
  await botActor(b, runAs.userId)
  const runId = await beginRun(b, { trigger: 'flow', startedBy: runAs.userId, input: text, flowRunId: parent.id, id })
  if (!runId) throw new AppError('conflict', `${b.name} is already running.`, { hint: 'It does one job at a time. This step will try again.' })
  await (await agent(b.id)).start(runId)
  return { runId, finished: false }
}

/** How a bot run started by a flow ended, for the flow waiting on it. */
export async function flowRunResult(flowRunId: string, runId: string) {
  const [r] = await getDb().select().from(botRun).where(eq(botRun.id, runId))
  if (!r || r.flowRunId !== flowRunId) throw forbidden('That run was not started by this one.')
  await failStale(r.botId)
  const [now] = await getDb().select().from(botRun).where(eq(botRun.id, runId))
  if (!now || now.status === 'queued' || now.status === 'running') return { done: false as const, status: now?.status ?? 'running' }
  return { done: true as const, status: now.status, error: now.error, summary: now.summary, runId }
}

/** Bot runs still going when the flow that started them ends have no one to report to. */
export async function cancelFlowBotRuns(flowRunId: string, reason: string) {
  const rows = await getDb().select().from(botRun).where(and(eq(botRun.flowRunId, flowRunId), inArray(botRun.status, ['queued', 'running'])))
  for (const r of rows) {
    const b = await loadBot(r.botId)
    if (!b) continue
    // Clear the link first, so closing the run doesn't try to wake the flow that just ended.
    await getDb().update(botRun).set({ flowRunId: null }).where(eq(botRun.id, r.id))
    await finishRun(b, r.id, { status: 'cancelled', error: reason })
    await getDb().update(botRun).set({ flowRunId }).where(eq(botRun.id, r.id))
    await (await agent(b.id)).cancel(r.id).catch(() => {})
  }
}

/** Turn a bot off because it can't run any more (its owner left, say), and say why. */
export async function pauseBot(b: BotRow, reason: string) {
  await getDb().update(bot).set({ enabled: false, pausedReason: reason, nextRunAt: null }).where(eq(bot.id, b.id))
  notify(b, 'bot_pause')
}

export async function setNextRun(b: BotRow, at: Date | null) {
  await getDb().update(bot).set({ nextRunAt: at }).where(eq(bot.id, b.id))
}

/** When a bot is next due, from its schedule. Null for on-demand and paused bots. */
export function nextRunFor(b: Pick<BotRow, 'cron' | 'timezone' | 'enabled'>, from = new Date()) {
  return b.enabled && b.cron ? nextRun(b.cron, b.timezone, from) : null
}

export { audienceOf as botAudience }
