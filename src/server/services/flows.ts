import { and, desc, eq, inArray, isNull, like, lte, sql } from 'drizzle-orm'
import { Cron } from 'croner'
import { wrapWorkflowBinding } from '@cloudflare/dynamic-workflows'
import type { Actor } from '../actor'
import { TEAM, atLeast, canWriteSpace, requireRole } from '../actor'
import { hmacSign, hmacVerify, newId, randomToken, sha256Hex } from '../crypto'
import {
  flow,
  flowRun,
  flowRunLog,
  flowRunStep,
  flowTrigger,
  getDb,
  member,
  node,
  nodeVersion,
  user,
  type FlowDestination,
  type FlowDiagramNode,
  type FlowRunStatus,
  type FlowScope,
  type Json,
  type GmailTriggerOn,
  type SlackTriggerOn,
} from '../db'
import { appLink, appUrl, background, getEnv } from '../env'
import { AppError, forbidden, invalid, notFound } from '../errors'
import { compileFlow } from '../flows/compile'
import { DEFAULT_MODEL, describeScope, parseFlowDoc, scopeAdded, scopeHash, scopeMissing, scopeWidened, validateInputs } from '../flows/manifest'
import { publishSystemChange } from '../live'
import { displayPath, inSubtree, parsePath } from '../paths'
import { logActivity } from './activity'
import { aiSettings } from './ai'
import { accessInfo, accessView, admitsStamp, canSee as canSeePath, canSeeTrashed, effectiveAudience, narrowAudience, under } from './access'
import { actorFor, isUnlimited } from './workspaces'
import { listConnections } from './connections'
import { TEMPLATES } from '../flows/templates'
import { decryptRunSecrets, encryptRunSecrets, resolveSecrets, secretStatus } from './secrets'
import { describeVerify, parseVerify, verifyWebhook } from '../flows/webhook-verify'
import type { WebhookVerify } from '../flows/webhook-verify'
import type { AccessView } from './access'
import { cleanIcon, cleanTitle, humanize } from '../../lib/icons'

export type FlowRow = typeof flow.$inferSelect
export type TriggerRow = typeof flowTrigger.$inferSelect
export type RunRow = typeof flowRun.$inferSelect

const MAX_ACTIVE_RUNS = 10
const MAX_RUNS_PER_MONTH = 50_000
const MIN_SCHEDULE_MINUTES = 15
const CODE_FILES = ['flow.ts', 'flow.js']
/** A flow can run a flow that runs a flow, and no deeper. */
const MAX_FLOW_DEPTH = 3
/** Subflow outputs travel back through a Workflow step, which holds at most 1 MiB. */
const MAX_SUBFLOW_OUTPUT = 900_000
const ACTIVE_STATUSES: FlowRunStatus[] = ['queued', 'running', 'waiting']

// ------------------------------------------------------------------ discovery

/** Flows are folders at /flows/<name> in a space with a FLOW.md inside. */
export async function flowFolders(workspaceId: string, spaceIds: string[]) {
  const rows = await getDb()
    .select()
    .from(node)
    .where(and(eq(node.workspaceId, workspaceId), inArray(node.spaceId, spaceIds), isNull(node.deletedAt), like(node.path, '/flows/%')))
  const folders = rows.filter((r) => r.kind === 'folder' && /^\/flows\/[^/]+$/.test(r.path))
  return folders
    .map((f) => {
      const inside = rows.filter((r) => r.spaceId === f.spaceId && r.parentId === f.id)
      const manifest = inside.find((r) => r.kind === 'doc' && r.name.toLowerCase() === 'flow.md')
      const code = CODE_FILES.map((n) => inside.find((r) => r.kind === 'doc' && r.name.toLowerCase() === n)).find(Boolean)
      return { folder: f, manifest, code }
    })
    .filter((f) => f.manifest)
}

type Folder = Awaited<ReturnType<typeof flowFolders>>[number]

/** Bring the flow index up to date with the space. Cheap when nothing changed. */
async function syncFolder(workspaceId: string, f: Folder, existing?: FlowRow): Promise<FlowRow> {
  const db = getDb()
  const unchanged =
    existing &&
    existing.status !== 'missing' &&
    // A flow shared from /me/flows lands at the same path in the team space.
    existing.spaceId === f.folder.spaceId &&
    existing.folderPath === f.folder.path &&
    existing.manifestNodeId === f.manifest!.id &&
    existing.manifestVersion === f.manifest!.version &&
    (existing.codeNodeId ?? null) === (f.code?.id ?? null) &&
    (existing.codeVersion ?? null) === (f.code?.version ?? null)
  if (unchanged) return existing

  const base = {
    workspaceId,
    spaceId: f.folder.spaceId,
    folderNodeId: f.folder.id,
    folderPath: f.folder.path,
    manifestNodeId: f.manifest!.id,
    manifestVersion: f.manifest!.version,
    codeNodeId: f.code?.id ?? null,
    codeVersion: f.code?.version ?? null,
    updatedAt: new Date(),
  }
  let fields: Partial<FlowRow>
  try {
    const { manifest } = parseFlowDoc(f.manifest!.content ?? '')
    checkScopePaths(f.folder.spaceId, manifest.uses)
    if (!f.code) throw new Error('Add flow.ts next to FLOW.md.')
    const compiled = compileFlow(f.code.content ?? '', f.code.name)
    checkFlowCalls(manifest.name, manifest.uses, compiled.calls)
    checkBotCalls(manifest.uses, compiled.botCalls)
    const codeHash = await sha256Hex(compiled.js)
    const key = `flows/compiled/${codeHash}.js`
    if (!(await getEnv().FILES.head(key))) {
      await getEnv().FILES.put(key, compiled.js, { httpMetadata: { contentType: 'text/javascript' } })
    }
    fields = {
      name: manifest.name,
      description: manifest.description,
      manifest,
      codeHash,
      diagram: compiled.diagram,
      scopeHash: await scopeHash(manifest.uses),
      status: 'ok',
      error: null,
    }
  } catch (err) {
    fields = {
      name: existing?.name ?? f.folder.name,
      description: existing?.description ?? '',
      status: 'invalid',
      error: String((err as Error).message ?? err).slice(0, 2000),
    }
  }
  if (existing) {
    const [row] = await db
      .update(flow)
      .set({ ...base, ...fields })
      .where(eq(flow.id, existing.id))
      .returning()
    if (row!.spaceId === TEAM && existing.status !== 'missing') background(emailFlowEdit(existing, row!, f))
    return row!
  }
  const [row] = await db
    .insert(flow)
    .values({ id: newId('fl'), ...base, name: fields.name ?? f.folder.name, status: fields.status ?? 'invalid', ...fields })
    .onConflictDoUpdate({ target: flow.folderNodeId, set: { ...base, ...fields } })
    .returning()
  return row!
}

/** Every flow the code runs by name must be listed under uses.flows. */
function checkFlowCalls(name: string, uses: FlowScope, calls: string[]) {
  const declared = uses.flows ?? []
  if (declared.includes(name)) throw new Error(`uses.flows lists ${name} itself. A flow can't run itself.`)
  const missing = calls.filter((c) => !declared.includes(c))
  if (missing.length) {
    throw new Error(`flow.ts runs ${missing.join(', ')} with flows.run(). Add ${missing.length > 1 ? 'them' : 'it'} under uses.flows in FLOW.md.`)
  }
}

/** Every bot the code runs by name must be listed under uses.bots. */
function checkBotCalls(uses: FlowScope, calls: string[]) {
  const declared = (uses.bots ?? []).map((b) => b.toLowerCase())
  const missing = calls.filter((c) => !declared.includes(c.toLowerCase()))
  if (missing.length) {
    throw new Error(`flow.ts runs ${missing.map((m) => `"${m}"`).join(', ')} with bots.run(). Add ${missing.length > 1 ? 'them' : 'it'} under uses.bots in FLOW.md.`)
  }
}

/** Team flows may only touch /team; private flows may touch their owner's /me and /team. */
function checkScopePaths(spaceId: string, uses: FlowScope) {
  for (const p of [...uses.read, ...uses.write]) {
    if (!/^\/(team|me)(\/|$)/.test(p)) throw new Error(`uses path "${p}" must start with /team or /me.`)
    if (spaceId === TEAM && p.startsWith('/me')) {
      throw new Error(`Team flows can't use personal spaces, but uses lists "${p}". Use a /team path, or keep the flow in /me/flows.`)
    }
  }
}

/** Every flow the actor can see, synced with the spaces. */
export async function syncFlows(actor: Pick<Actor, 'workspaceId' | 'userId'>) {
  const spaces = [TEAM, actor.userId]
  const [folders, rows] = await Promise.all([
    flowFolders(actor.workspaceId, spaces),
    getDb().select().from(flow).where(and(eq(flow.workspaceId, actor.workspaceId), inArray(flow.spaceId, spaces))),
  ])
  const byFolder = new Map(rows.map((r) => [r.folderNodeId, r]))
  const out: FlowRow[] = []
  for (const f of folders) out.push(await syncFolder(actor.workspaceId, f, byFolder.get(f.folder.id)))
  const live = new Set(folders.map((f) => f.folder.id))
  for (const r of rows) {
    if (!live.has(r.folderNodeId) && r.status !== 'missing') await markMissing(r)
  }
  return out
}

async function markMissing(r: FlowRow) {
  await getDb().update(flow).set({ status: 'missing', error: 'The flow folder was deleted or its FLOW.md is gone.' }).where(eq(flow.id, r.id))
  await getDb()
    .update(flowTrigger)
    .set({ enabled: false, pausedReason: 'The flow was deleted.' })
    .where(eq(flowTrigger.flowId, r.id))
}

/** Re-read one flow's files. Used before every run so a run always uses the latest saved code. */
export async function refreshFlow(r: FlowRow): Promise<FlowRow> {
  const folders = await flowFolders(r.workspaceId, [r.spaceId])
  const f = folders.find((x) => x.folder.id === r.folderNodeId)
  if (!f) {
    if (r.status !== 'missing') await markMissing(r)
    return { ...r, status: 'missing' }
  }
  return syncFolder(r.workspaceId, f, r)
}

type FolderNode = Pick<typeof node.$inferSelect, 'spaceId' | 'path' | 'deletedAt' | 'trashAccess'> & {
  /** For a trashed folder: the stamps of everything trashed with it. */
  innerStamps: (string[] | null)[]
}

/** Where each flow's folder is now: live, in the trash (with what went with it), or gone. */
async function folderNodes(flows: Pick<FlowRow, 'folderNodeId'>[]) {
  const ids = [...new Set(flows.map((f) => f.folderNodeId))]
  const out = new Map<string, FolderNode>()
  for (let i = 0; i < ids.length; i += 90) {
    const rows = await getDb()
      .select({ id: node.id, workspaceId: node.workspaceId, spaceId: node.spaceId, path: node.path, deletedAt: node.deletedAt, trashAccess: node.trashAccess })
      .from(node)
      .where(inArray(node.id, ids.slice(i, i + 90)))
    for (const r of rows) {
      const inner = r.deletedAt
        ? await getDb()
            .select({ trashAccess: node.trashAccess })
            .from(node)
            .where(
              and(
                eq(node.workspaceId, r.workspaceId),
                eq(node.spaceId, r.spaceId),
                eq(node.deletedAt, r.deletedAt),
                inSubtree(node.path, r.path),
              ),
            )
        : []
      out.set(r.id, { ...r, innerStamps: inner.map((x) => x.trashAccess) })
    }
  }
  return out
}

/**
 * Which of these flows the actor may see: their own and team flows whose folder,
 * wherever it is now (moved, trashed), they can see, along with every file in it.
 * A restricted flow.ts or FLOW.md hides the whole flow.
 */
async function visibleIds(actor: Actor, flows: FlowRow[]) {
  const view = await accessView(actor)
  const nodes = await folderNodes(flows)
  const out = new Set<string>()
  for (const f of flows) {
    // A folder that's gone for good takes its flow, runs included, with it.
    const n = nodes.get(f.folderNodeId)
    if (!n) continue
    if (n.spaceId !== TEAM && n.spaceId !== actor.userId) continue
    if (n.deletedAt) {
      if (!canSeeTrashed(view, n) || !n.innerStamps.every((st) => admitsStamp(view, st))) continue
    } else if (!canSeePath(view, n.spaceId, n.path) || (n.spaceId === TEAM && view.blocked.some((r) => under(r.path, n.path)))) {
      continue
    }
    out.add(f.id)
  }
  return out
}

async function canSee(actor: Actor, f: FlowRow) {
  return (await visibleIds(actor, [f])).has(f.id)
}

export async function visibleFlows(actor: Actor) {
  const flows = await syncFlows(actor)
  const ok = await visibleIds(actor, flows)
  return flows.filter((f) => ok.has(f.id))
}

/** The flows, among those the person can see, that run this bot as a step (it is listed under their uses.bots). */
export async function flowsRunningBot(actor: Actor, b: { id: string; name: string }, flows?: FlowRow[]) {
  const refs = [b.id.toLowerCase(), b.name.toLowerCase()]
  return (flows ?? (await visibleFlows(actor)))
    .filter((f) => f.status !== 'missing' && (f.manifest?.uses.bots ?? []).some((x) => refs.includes(x.toLowerCase())))
    .map((f) => ({ id: f.id, name: f.name, description: f.description, space: (f.spaceId === TEAM ? 'team' : 'me') as 'team' | 'me' }))
    .sort((a, z) => a.name.localeCompare(z.name))
}

/**
 * Who may see activity a flow causes: everyone who can see its folder and every
 * restricted file in it. Null means the activity's path decides on its own.
 */
export async function flowAudience(actor: Actor, f: Pick<FlowRow, 'folderNodeId' | 'spaceId' | 'folderPath'>) {
  const n = (await folderNodes([f])).get(f.folderNodeId)
  const spaceId = n?.spaceId ?? f.spaceId
  const path = n?.path ?? f.folderPath
  if (spaceId !== TEAM) return [spaceId]
  const view = await accessView(actor)
  let aud = effectiveAudience(view, path)
  if (n?.deletedAt) for (const st of [n.trashAccess, ...n.innerStamps]) aud = narrowAudience(aud, st)
  for (const r of view.all.filter((x) => under(x.path, path))) aud = narrowAudience(aud, effectiveAudience(view, r.path))
  return aud
}

/** Find a flow by id, name or path (/team/flows/x). Private flows win over team flows with the same name. */
export async function findFlow(actor: Actor, ref: string): Promise<FlowRow> {
  const flows = await visibleFlows(actor)
  const key = ref.trim()
  let hit: FlowRow | undefined
  if (key.startsWith('fl_')) hit = flows.find((f) => f.id === key)
  else if (key.startsWith('/')) {
    const p = parsePath(actor, key.replace(/\/(FLOW\.md|flow\.[tj]s)$/i, ''))
    hit = flows.find((f) => f.spaceId === p.spaceId && f.folderPath.toLowerCase() === p.path.toLowerCase())
  } else {
    const k = key.toLowerCase()
    hit =
      flows.find((f) => f.spaceId !== TEAM && f.name.toLowerCase() === k) ??
      flows.find((f) => f.name.toLowerCase() === k) ??
      flows.find((f) => f.folderPath.toLowerCase() === `/flows/${k}`)
  }
  if (!hit || !(await canSee(actor, hit))) throw notFound(`Flow "${ref}"`, 'Use flows_list to see the flows you can run.')
  return hit
}

function flowPath(actor: Actor, r: FlowRow) {
  return displayPath(actor, r.spaceId, r.folderPath)
}

// ------------------------------------------------------------------ read APIs

export async function listFlows(actor: Actor) {
  const flows = (await visibleFlows(actor)).filter((f) => f.status !== 'missing')
  if (!flows.length) return []
  const ids = flows.map((f) => f.id)
  const db = getDb()
  const [triggers, lastRuns, waiting, makers] = await Promise.all([
    db.select().from(flowTrigger).where(inArray(flowTrigger.flowId, ids)),
    db
      .select({ flowId: flowRun.flowId, id: flowRun.id, status: flowRun.status, createdAt: flowRun.createdAt, mode: flowRun.mode })
      .from(flowRun)
      .where(and(inArray(flowRun.flowId, ids), sql`${flowRun.createdAt} = (select max(r2.created_at) from flow_run r2 where r2.flow_id = ${flowRun.flowId})`)),
    db.select({ flowId: flowRun.flowId, id: flowRun.id }).from(flowRun).where(and(inArray(flowRun.flowId, ids), eq(flowRun.status, 'waiting'))),
    creators(flows),
  ])
  const view = await accessView(actor)
  return flows
    .map((f) => {
      const ts = triggers.filter((t) => t.flowId === f.id)
      const next = ts.filter((t) => t.enabled && t.nextRunAt).map((t) => t.nextRunAt!.getTime())
      const last = lastRuns.find((r) => r.flowId === f.id)
      return {
        id: f.id,
        name: f.name,
        ...looks(f),
        createdBy: makers.get(f.id) ?? null,
        description: f.description,
        path: flowPath(actor, f),
        space: (f.spaceId === TEAM ? 'team' : 'me') as 'team' | 'me',
        /** Only certain people can see it. */
        restricted: f.spaceId === TEAM && effectiveAudience(view, f.folderPath) !== null,
        status: f.status,
        error: f.error,
        inputs: f.manifest?.inputs ?? {},
        triggers: ts.length,
        schedules: ts.filter((t) => t.kind === 'schedule' && t.enabled).length,
        nextRunAt: next.length ? Math.min(...next) : null,
        lastRun: last ? { id: last.id, status: last.status, at: last.createdAt.getTime(), test: last.mode === 'test' } : null,
        waitingApprovals: waiting.filter((w) => w.flowId === f.id).length,
        updatedAt: f.updatedAt.getTime(),
      }
    })
    .sort((a, b) => a.space.localeCompare(b.space) || a.title.localeCompare(b.title))
}

/** The title and icon from FLOW.md, with a title made from the name when it has none. */
/**
 * Where each secret name is used, among the flows this person can see: flows
 * whose code sends it, and webhooks that check their sender's signature with it.
 */
export async function secretUses(actor: Actor) {
  const flows = (await visibleFlows(actor)).filter((f) => f.status !== 'missing')
  const out: Record<string, { flowId: string; title: string; icon: string | null; how: 'sends' | 'checks' }[]> = {}
  if (!flows.length) return out
  const hooks = await getDb()
    .select({ flowId: flowTrigger.flowId, verify: flowTrigger.verify })
    .from(flowTrigger)
    .where(and(inArray(flowTrigger.flowId, flows.map((f) => f.id)), eq(flowTrigger.kind, 'webhook')))
  for (const f of flows) {
    const add = (name: string, how: 'sends' | 'checks') => {
      const list = (out[name] ??= [])
      if (!list.some((u) => u.flowId === f.id && u.how === how)) list.push({ flowId: f.id, ...looks(f), how })
    }
    for (const name of f.manifest?.uses.secrets ?? []) add(name, 'sends')
    for (const h of hooks) if (h.flowId === f.id && h.verify) add(h.verify.secret, 'checks')
  }
  return out
}

function looks(f: Pick<FlowRow, 'name' | 'manifest'>) {
  return { title: f.manifest?.title ?? humanize(f.name), icon: f.manifest?.icon ?? null }
}

/** Who made each flow: whoever first saved its FLOW.md. */
async function creators(flows: Pick<FlowRow, 'id' | 'manifestNodeId'>[]) {
  const ids = flows.map((f) => f.manifestNodeId).filter((x): x is string => !!x)
  if (!ids.length) return new Map<string, string>()
  const rows = await getDb()
    .select({ id: node.id, name: user.name })
    .from(node)
    .innerJoin(user, eq(user.id, node.createdBy))
    .where(inArray(node.id, ids))
  const byNode = new Map(rows.map((r) => [r.id, r.name]))
  return new Map(flows.flatMap((f) => (f.manifestNodeId && byNode.has(f.manifestNodeId) ? [[f.id, byNode.get(f.manifestNodeId)!] as const] : [])))
}

export async function getFlow(actor: Actor, ref: string) {
  const f = await findFlow(actor, ref)
  const db = getDb()
  const [manifestDoc, codeDoc, triggers, runs] = await Promise.all([
    f.manifestNodeId ? db.select({ content: node.content }).from(node).where(eq(node.id, f.manifestNodeId)) : [],
    f.codeNodeId ? db.select({ content: node.content, name: node.name }).from(node).where(eq(node.id, f.codeNodeId)) : [],
    db.select().from(flowTrigger).where(eq(flowTrigger.flowId, f.id)).orderBy(flowTrigger.createdAt),
    db.select().from(flowRun).where(eq(flowRun.flowId, f.id)).orderBy(desc(flowRun.createdAt)).limit(20),
  ])
  let body = ''
  try {
    body = parseFlowDoc(manifestDoc[0]?.content ?? '').body
  } catch {
    body = manifestDoc[0]?.content ?? ''
  }
  const [people, parents, makers] = await Promise.all([
    names([...triggers.map((t) => t.runAsUserId), ...runs.map((r) => r.startedBy)]),
    parentFlows(runs),
    creators([f]),
  ])
  const ai = f.manifest?.uses.ai ? await aiSettings(actor.workspaceId) : null
  const secrets = await secretStatus(actor.workspaceId, actor.userId, f.manifest?.uses.secrets ?? [])
  return {
    id: f.id,
    name: f.name,
    ...looks(f),
    createdBy: makers.get(f.id) ?? null,
    description: f.description,
    path: flowPath(actor, f),
    space: (f.spaceId === TEAM ? 'team' : 'me') as 'team' | 'me',
    status: f.status,
    error: f.error,
    manifest: f.manifest,
    scope: f.manifest ? describeScope(f.manifest.uses) : [],
    model: f.manifest?.uses.ai ? (f.manifest.model ?? ai?.model ?? DEFAULT_MODEL) : null,
    aiReady: ai ? !!ai.key : null,
    secrets,
    body,
    code: codeDoc[0]?.content ?? null,
    codeFile: codeDoc[0]?.name ?? null,
    codeVersion: f.codeVersion,
    manifestVersion: f.manifestVersion,
    diagram: await describeCalls(actor, f, f.diagram ?? []),
    triggers: await withMailboxes(triggers.map((t) => triggerInfo(actor, f, t, people)), triggers),
    runs: runs.map((r) => runSummary(r, people, parents)),
    canRun: actor.role !== 'viewer' && f.status === 'ok',
    canEdit: actor.role !== 'viewer',
    viewerId: actor.userId,
    /** Who can see a team flow's folder, when that isn't everyone. */
    access: await accessInfo(actor, f.spaceId, f.folderPath),
  }
}

async function names(ids: string[]) {
  const uniq = [...new Set(ids.filter(Boolean))]
  if (!uniq.length) return new Map<string, string>()
  const rows = await getDb().select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, uniq))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** A Gmail trigger as shown: its settings, then (from withMailboxes) how its mailbox is doing. */
type GmailInfo = {
  label: string
  promotions: boolean
  connection?: string | null
  mailbox?: string | null
  hears?: string
  lastCheckAt?: number | null
  error?: string | null
}

function triggerInfo(actor: Actor, f: FlowRow, t: TriggerRow, people: Map<string, string>) {
  // Paused by triggerActor because an edit reached past what its author could use.
  const needsConsent = !!f.manifest && !t.enabled && !!t.pausedReason && scopeWidened(t.approvedScope, f.manifest.uses)
  return {
    id: t.id,
    kind: t.kind,
    name: t.name,
    cron: t.cron,
    timezone: t.timezone,
    schedule: t.cron ? describeCron(t.cron, t.timezone ?? 'UTC') : null,
    nextRunAt: t.enabled ? (t.nextRunAt?.getTime() ?? null) : null,
    inputs: t.inputs,
    deliver: t.deliver,
    runAs: { id: t.runAsUserId, name: people.get(t.runAsUserId) ?? 'Unknown' },
    enabled: t.enabled,
    pausedReason: t.pausedReason,
    needsConsent,
    webhookUrl: t.kind === 'webhook' ? `${appUrl()}/api/flows/hook/…` : null,
    /** Webhooks: the signature check, with the name of the secret it uses. Null means anyone with the URL can start a run. */
    verify: t.kind === 'webhook' ? t.verify : null,
    /** Slack triggers: new messages the run-as person can see, and clicks on these buttons. */
    slack: t.kind === 'slack' ? t.slack : null,
    /** Gmail triggers: the label new email has to carry, and whether Promotions and Social count. */
    gmail: t.kind === 'gmail' && t.gmail ? ({ label: t.gmail.labelName ?? t.gmail.label, promotions: !!t.gmail.promotions } as GmailInfo) : null,
    /** Webhooks: requests while a run is going wait and start one more run after it. */
    oneAtATime: t.kind === 'webhook' ? t.oneAtATime : false,
    /** A request is waiting for the current run to end. */
    held: !!t.held,
    lastRunId: t.lastRunId,
    lastStatus: t.lastStatus,
    lastRunAt: t.lastRunAt?.getTime() ?? null,
    mine: t.runAsUserId === actor.userId,
  }
}

/** Gmail triggers: which mailbox, how soon it hears about new mail, and any problem. The address only for its owner. */
async function withMailboxes<T extends ReturnType<typeof triggerInfo>>(infos: T[], rows: TriggerRow[]) {
  if (!rows.some((t) => t.kind === 'gmail')) return infos
  const { mailboxStatus } = await import('./gmail-trigger')
  const { connectionLabel } = await import('./connections')
  return Promise.all(
    infos.map(async (info, i) => {
      const t = rows[i]!
      if (t.kind !== 'gmail' || !info.gmail || !t.gmail) return info
      const [status, conn] = await Promise.all([mailboxStatus(t), connectionLabel(t.gmail.connectionId)])
      return {
        ...info,
        gmail: { ...info.gmail, connection: conn?.slug ?? null, ...(status ? { ...status, mailbox: info.mine ? status.mailbox : undefined } : { hears: 'starting' }) },
      }
    }),
  )
}

/** Runs started by another run show the calling flow's name as who started them. */
async function parentFlows(rows: Pick<RunRow, 'parentRunId'>[]) {
  const ids = [...new Set(rows.map((r) => r.parentRunId).filter((x): x is string => !!x))]
  if (!ids.length) return new Map<string, string>()
  const parents = await getDb().select({ id: flowRun.id, flowName: flowRun.flowName }).from(flowRun).where(inArray(flowRun.id, ids.slice(0, 90)))
  return new Map(parents.map((p) => [p.id, p.flowName]))
}

function startedByName(r: RunRow, people: Map<string, string>, parents?: Map<string, string>) {
  if (r.parentRunId) return parents?.get(r.parentRunId) ?? 'Another flow'
  return people.get(r.startedBy) ?? (r.startedBy === 'schedule' ? 'Schedule' : r.startedBy === 'webhook' ? 'Webhook' : r.startedBy === 'slack' ? 'Slack' : r.startedBy === 'gmail' ? 'Gmail' : 'Unknown')
}

function runSummary(r: RunRow, people: Map<string, string>, parents?: Map<string, string>) {
  return {
    id: r.id,
    flow: r.flowName,
    flowId: r.flowId,
    status: r.status,
    test: r.mode === 'test',
    triggerId: r.triggerId,
    parentRunId: r.parentRunId,
    startedBy: { id: r.startedBy, name: startedByName(r, people, parents) },
    runAs: { id: r.runAsUserId, name: people.get(r.runAsUserId) ?? 'Unknown' },
    createdAt: r.createdAt.getTime(),
    finishedAt: r.finishedAt?.getTime() ?? null,
    error: r.error,
    waitingFor: r.pendingApproval?.title ?? null,
  }
}

export async function listRuns(actor: Actor, opts: { flow?: string; status?: FlowRunStatus; limit?: number } = {}) {
  const visible = (await visibleFlows(actor)).map((f) => f.id)
  if (!visible.length) return []
  const ids = opts.flow ? [(await findFlow(actor, opts.flow)).id] : visible
  const conds = [eq(flowRun.workspaceId, actor.workspaceId), inArray(flowRun.flowId, ids)]
  if (opts.status) conds.push(eq(flowRun.status, opts.status))
  const rows = await getDb()
    .select()
    .from(flowRun)
    .where(and(...conds))
    .orderBy(desc(flowRun.createdAt))
    .limit(Math.min(opts.limit ?? 30, 200))
  const people = await names(rows.flatMap((r) => [r.startedBy, r.runAsUserId]))
  const parents = await parentFlows(rows)
  return rows.map((r) => runSummary(r, people, parents))
}

async function requireRun(actor: Actor, runId: string) {
  const [r] = await getDb()
    .select()
    .from(flowRun)
    .where(and(eq(flowRun.id, runId), eq(flowRun.workspaceId, actor.workspaceId)))
  if (!r) throw notFound(`Run "${runId}"`, 'Use flow_runs to list recent runs.')
  const [f] = await getDb().select().from(flow).where(eq(flow.id, r.flowId))
  if (!f || !(await canSee(actor, f))) throw notFound(`Run "${runId}"`)
  return { run: r, flow: f }
}

export async function getRun(actor: Actor, runId: string) {
  const { run: r, flow: f } = await requireRun(actor, runId)
  const db = getDb()
  const [steps, logs, kids, parentRows] = await Promise.all([
    db.select().from(flowRunStep).where(eq(flowRunStep.runId, r.id)).orderBy(flowRunStep.seq),
    db.select().from(flowRunLog).where(eq(flowRunLog.runId, r.id)).orderBy(flowRunLog.at).limit(500),
    db.select().from(flowRun).where(eq(flowRun.parentRunId, r.id)).orderBy(flowRun.createdAt).limit(100),
    r.parentRunId ? db.select().from(flowRun).where(eq(flowRun.id, r.parentRunId)) : Promise.resolve([] as RunRow[]),
  ])
  // Only show the runs around this one that the viewer could open.
  const related = [...kids, ...parentRows]
  const relatedFlows = related.length ? await db.select().from(flow).where(inArray(flow.id, [...new Set(related.map((x) => x.flowId))])) : []
  const seen = await visibleIds(actor, relatedFlows)
  const parentRun = parentRows.find((p) => seen.has(p.flowId))
  let outputs = r.outputs
  if (r.outputsKey) {
    const obj = await getEnv().FILES.get(r.outputsKey)
    if (obj) outputs = (await obj.json()) as Record<string, Json>
  }
  const people = await names([r.startedBy, r.runAsUserId])
  return {
    ...runSummary(r, people, new Map(parentRows.map((p) => [p.id, p.flowName]))),
    path: flowPath(actor, f),
    ...looks(f),
    parent: parentRun ? { id: parentRun.id, flow: parentRun.flowName, status: parentRun.status } : null,
    subflows: kids
      .filter((k) => seen.has(k.flowId))
      .map((k) => ({ id: k.id, flow: k.flowName, status: k.status, error: k.error, createdAt: k.createdAt.getTime(), finishedAt: k.finishedAt?.getTime() ?? null })),
    inputs: r.inputs,
    deliver: r.deliver,
    outputs,
    deliveries: r.deliveries ?? [],
    captured: r.captured ?? [],
    pendingApproval: r.pendingApproval,
    codeVersion: r.codeVersion,
    model: r.model,
    ai: { calls: r.aiCalls, tokens: r.aiTokens, inputTokens: r.aiInputTokens, outputTokens: r.aiOutputTokens, cost: r.aiCost },
    diagram: await describeCalls(actor, f, f.codeHash === r.codeHash ? (f.diagram ?? []) : await diagramFor(r)),
    steps: steps.map((s) => ({
      name: s.name,
      kind: s.kind,
      status: s.status,
      attempt: s.attempt,
      startedAt: s.startedAt.getTime(),
      finishedAt: s.finishedAt?.getTime() ?? null,
      until: s.until?.getTime() ?? null,
      error: s.error,
      preview: s.preview,
    })),
    logs: logs.map((l) => ({ at: l.at.getTime(), level: l.level, message: l.message, data: l.data })),
    url: appLink(`/app/flows/runs/${r.id}`, r.workspaceId),
  }
}

/**
 * Give the diagram's flows.run() and bots.run() boxes the title and description of what they
 * run, so a box says what the called flow does and not only its name. It picks the flow or bot
 * a run would, from what the viewer can see, and leaves a box alone when it finds none.
 */
async function describeCalls(actor: Actor, f: Pick<FlowRow, 'spaceId'>, diagram: FlowDiagramNode[]): Promise<FlowDiagramNode[]> {
  const kinds = new Set<string>()
  const scan = (nodes: FlowDiagramNode[]) => {
    for (const n of nodes) {
      if (n.kind === 'flow' || n.kind === 'bot') kinds.add(n.kind)
      else if (n.kind === 'loop' || n.kind === 'parallel') scan(n.body)
      else if (n.kind === 'branch') scan([...n.then, ...n.else])
    }
  }
  scan(diagram)
  if (!kinds.size) return diagram
  const team = f.spaceId === TEAM
  const [flows, bots] = await Promise.all([
    kinds.has('flow') ? visibleFlows(actor) : [],
    // Imported here because the bots service imports this one.
    kinds.has('bot') ? import('./bots').then((m) => m.visibleBots(actor)) : [],
  ])
  const flowFor = (name: string) => {
    const hits = flows.filter((x) => x.name.toLowerCase() === name.toLowerCase() && x.status !== 'missing')
    return team ? hits.find((x) => x.spaceId === TEAM) : (hits.find((x) => x.spaceId !== TEAM) ?? hits[0])
  }
  const botFor = (name: string) => {
    const hits = bots.filter((b) => b.name.toLowerCase() === name.toLowerCase())
    return team ? hits.find((b) => b.visibility === 'team') : (hits.find((b) => b.ownerId === actor.userId) ?? hits[0])
  }
  const fill = (nodes: FlowDiagramNode[]): FlowDiagramNode[] =>
    nodes.map((n) => {
      if (n.kind === 'loop' || n.kind === 'parallel') return { ...n, body: fill(n.body) }
      if (n.kind === 'branch') return { ...n, then: fill(n.then), else: fill(n.else) }
      if (n.kind === 'flow') {
        const hit = flowFor(n.label)
        return hit ? { ...n, title: looks(hit).title, description: hit.description || undefined } : n
      }
      if (n.kind === 'bot') {
        const hit = botFor(n.label)
        return hit ? { ...n, title: hit.name, description: hit.description || undefined } : n
      }
      return n
    })
  return fill(diagram)
}

/** The diagram of the code version a run used, which may be older than the flow's current code. */
async function diagramFor(r: RunRow) {
  const obj = await getEnv().FILES.get(`flows/compiled/${r.codeHash}.js`)
  if (!obj) return []
  try {
    return compileFlow(await obj.text(), 'flow.js').diagram
  } catch {
    return []
  }
}

// ------------------------------------------------------------------ create

export async function createFlow(actor: Actor, opts: { name: string; template?: string; description?: string; title?: string; icon?: string; space?: 'me' | 'team' }) {
  requireRole(actor, 'member', 'create flows')
  const name = opts.name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '')
  if (!name) throw invalid('Give the flow a name, like "competitor-digest".')
  const tpl = opts.template ? TEMPLATES.find((t) => t.id === opts.template) : TEMPLATES.find((t) => t.id === 'blank')
  if (!tpl) throw notFound(`Template "${opts.template}"`, `Templates: ${TEMPLATES.map((t) => t.id).join(', ')}`)
  const space = opts.space ?? 'me'
  const folder = `/${space}/flows/${name}`
  const files = await import('./files')
  let manifest = tpl.manifest.replace(/^name: .*$/m, `name: ${name}`)
  if (opts.description) manifest = manifest.replace(/^description: .*$/m, `description: ${JSON.stringify(opts.description)}`)
  // Templates carry a title and icon. Swap in the caller's, or add them after the description.
  const setField = (key: 'title' | 'icon', value: string) => {
    const line = `${key}: ${JSON.stringify(value)}`
    const re = new RegExp(`^${key}: .*$`, 'm')
    manifest = re.test(manifest) ? manifest.replace(re, line) : manifest.replace(/^(description: .*)$/m, `$1\n${line}`)
  }
  const title = cleanTitle(opts.title)
  if (title) setField('title', title)
  if (opts.icon !== undefined) {
    const icon = cleanIcon(opts.icon)
    if (!icon) throw invalid(`"${opts.icon}" isn't a single emoji.`, 'Pass one emoji as the icon, like 📈.')
    setField('icon', icon)
  }
  await files.write(actor, `${folder}/FLOW.md`, manifest, { createOnly: true, message: `Create flow ${name}` })
  await files.write(actor, `${folder}/flow.ts`, tpl.code, { createOnly: true, message: `Create flow ${name}` })
  const f = await findFlow(actor, folder)
  return { flow: f.name, path: folder, status: f.status, error: f.error, files: [`${folder}/FLOW.md`, `${folder}/flow.ts`] }
}

export function listTemplates() {
  return TEMPLATES.filter((t) => t.id !== 'blank').map((t) => ({ id: t.id, title: t.title, description: t.description, needs: t.needs }))
}

/** After an agent writes a flow file, tell it whether the flow is valid. */
export async function flowStatusForPath(actor: Actor, fullPath: string) {
  const m = fullPath.match(/^(\/(?:team|me)\/flows\/[^/]+)\/(FLOW\.md|flow\.ts|flow\.js)$/i)
  if (!m) return undefined
  try {
    const f = await findFlow(actor, m[1]!)
    return { flow: f.name, status: f.status, error: f.error ?? undefined }
  } catch {
    return { status: 'incomplete', note: 'A flow needs both FLOW.md and flow.ts in its folder.' }
  }
}

// ------------------------------------------------------------------ runs

type StartOpts = {
  inputs?: Record<string, unknown>
  /** Secret values for this run only. */
  secrets?: Record<string, string>
  deliver?: FlowDestination[]
  test?: boolean
  trigger?: TriggerRow
  runId?: string
  startedBy: string
  /** The run that started this one with flows.run(). */
  parentRunId?: string
}

/** Start a run as `runAs`. Callers check who may start it. */
async function startRun(runAs: Actor, f: FlowRow, opts: StartOpts) {
  f = await refreshFlow(f)
  if (f.status !== 'ok' || !f.manifest || !f.codeHash) {
    throw new AppError('invalid', `Flow "${f.name}" can't run: ${f.error ?? f.status}`, { hint: 'Fix FLOW.md or flow.ts, then run it again.' })
  }
  if (runAs.role === 'viewer') throw forbidden('Read-only members can see flows but not run them.')
  if (f.spaceId !== TEAM && f.spaceId !== runAs.userId) throw forbidden('Private flows only run for their owner.')
  const { inputs, problems } = validateInputs(f.manifest, opts.inputs ?? {})
  if (problems.length) throw invalid(`Inputs: ${problems.join('; ')}.`, `This flow takes: ${Object.keys(f.manifest.inputs).join(', ') || 'no inputs'}.`)
  const deliver = opts.deliver ?? []
  await checkDestinations(runAs, f, deliver)
  const runSecrets = await checkSecrets(runAs, f, opts.secrets)

  const db = getDb()
  const unlimited = await isUnlimited(runAs.workspaceId)
  const [active] = await db
    .select({ n: sql<number>`count(*)` })
    .from(flowRun)
    .where(and(eq(flowRun.workspaceId, runAs.workspaceId), inArray(flowRun.status, ['queued', 'running'])))
  if (!unlimited && (active?.n ?? 0) >= MAX_ACTIVE_RUNS) {
    throw new AppError('conflict', `This workspace already has ${MAX_ACTIVE_RUNS} flow runs going.`, { hint: 'Wait for some to finish, or cancel stuck ones with flow_run_cancel.' })
  }
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1))
  const [month] = await db
    .select({ n: sql<number>`count(*)` })
    .from(flowRun)
    .where(and(eq(flowRun.workspaceId, runAs.workspaceId), sql`${flowRun.createdAt} >= ${monthStart.getTime()}`))
  if (!unlimited && (month?.n ?? 0) >= MAX_RUNS_PER_MONTH) {
    throw new AppError('conflict', `This workspace reached its ${MAX_RUNS_PER_MONTH} flow runs for the month.`)
  }

  const ai = f.manifest.uses.ai ? await aiSettings(runAs.workspaceId) : null
  const id = opts.runId ?? `run_${newId()}`
  const scope = f.manifest.uses
  await db.insert(flowRun).values({
    id,
    workspaceId: runAs.workspaceId,
    flowId: f.id,
    triggerId: opts.trigger?.id ?? null,
    parentRunId: opts.parentRunId ?? null,
    mode: opts.test ? 'test' : 'live',
    flowName: f.name,
    codeHash: f.codeHash,
    codeVersion: f.codeVersion,
    manifestVersion: f.manifestVersion,
    scope,
    model: ai ? (f.manifest.model ?? ai.model) : null,
    runAsUserId: runAs.userId,
    startedBy: opts.startedBy,
    inputs: inputs as Record<string, Json>,
    deliver: deliver as unknown as FlowDestination[],
    status: 'queued',
    runSecrets,
  })
  const token = `${id}.${await hmacSign(`flowrun:${id}`)}`
  const binding = wrapWorkflowBinding(
    { workspaceId: runAs.workspaceId, flowId: f.id, runId: id },
    { bindingName: 'FLOWS' },
  )
  try {
    // Before the run can start, so a quick run's end (finishRun) finds itself as the trigger's latest.
    if (opts.trigger) {
      await db.update(flowTrigger).set({ lastRunId: id, lastStatus: 'queued', lastRunAt: new Date() }).where(eq(flowTrigger.id, opts.trigger.id))
    }
    await binding.create({
      id,
      params: {
        inputs,
        token,
        test: !!opts.test,
        flow: f.name,
        trigger: opts.trigger ? { id: opts.trigger.id, name: opts.trigger.name, kind: opts.trigger.kind } : null,
        startedAt: Date.now(),
      },
    })
  } catch (err) {
    await db.update(flowRun).set({ status: 'failed', error: `Couldn't start: ${(err as Error).message}`, finishedAt: new Date() }).where(eq(flowRun.id, id))
    if (opts.trigger) await db.update(flowTrigger).set({ lastStatus: 'failed' }).where(and(eq(flowTrigger.id, opts.trigger.id), eq(flowTrigger.lastRunId, id)))
    throw new AppError('upstream', `Couldn't start the run: ${(err as Error).message}`)
  }
  // A webhook can fire for every message in a busy channel, and a Gmail trigger for every email. Those runs are on the flow's page, not in the activity log.
  if (!opts.test && opts.trigger?.kind !== 'webhook' && opts.trigger?.kind !== 'slack' && opts.trigger?.kind !== 'gmail') {
    await logActivity(runAs, 'flow_run', {
      spaceId: f.spaceId,
      path: f.folderPath,
      details: { flow: f.name, run: id, trigger: opts.trigger?.name ?? null, ...(opts.parentRunId ? { parentRun: opts.parentRunId } : {}) },
      audience: await flowAudience(runAs, f),
    })
  }
  notify(f, 'flow_run_started')
  return { runId: id, status: 'queued' as const, url: appLink(`/app/flows/runs/${id}`, f.workspaceId) }
}

function notify(f: Pick<FlowRow, 'workspaceId' | 'spaceId' | 'folderPath'>, action: string) {
  publishSystemChange(f.workspaceId, { spaceId: f.spaceId, path: f.folderPath, action, scope: 'flows' })
}

/** Every secret the flow declares must be saved (team or personal) or passed for this run. */
async function checkSecrets(runAs: Actor, f: FlowRow, provided: Record<string, string> | undefined) {
  const names = f.manifest?.uses.secrets ?? []
  const extra = Object.keys(provided ?? {}).filter((k) => !names.includes(k))
  if (extra.length) throw invalid(`${f.name} doesn't use ${extra.join(', ')}.`, `It declares: ${names.join(', ') || 'no secrets'}.`)
  const status = await secretStatus(runAs.workspaceId, runAs.userId, names)
  const restricted = status.filter((s) => s.restrictedTo && !s.mine && provided?.[s.name] === undefined)
  if (restricted.length) {
    const r = restricted[0]!
    throw new AppError('forbidden', `${f.name} uses the team secret ${r.name}, and only ${r.restrictedTo} can use it.`, {
      hint: `Ask one of them to run it, or save your own ${r.name} with scope "me" so your runs use yours.`,
      data: { restrictedSecrets: restricted.map((s) => s.name) },
    })
  }
  const missing = status.filter((s) => !s.team && !s.mine && provided?.[s.name] === undefined).map((s) => s.name)
  if (missing.length) {
    throw new AppError('invalid', `${f.name} needs ${missing.join(', ')}, and ${missing.length > 1 ? "they aren't" : "it isn't"} saved.`, {
      hint: `Save ${missing.length > 1 ? 'them' : 'it'} on the Secrets page (${appUrl()}/app/secrets) or with secret_set, or pass ${missing.length > 1 ? 'them' : 'it'} for this run with secrets: { ${missing.map((m) => `${m}: "..."`).join(', ')} }.`,
      data: { missingSecrets: missing },
    })
  }
  const clean = Object.fromEntries(Object.entries(provided ?? {}).filter(([, v]) => typeof v === 'string' && v.length > 0))
  return encryptRunSecrets(clean)
}

export async function runFlow(
  actor: Actor,
  ref: string,
  opts: { inputs?: Record<string, unknown>; deliver?: FlowDestination[]; test?: boolean; secrets?: Record<string, string> } = {},
) {
  requireRole(actor, 'member', 'run flows')
  const f = await findFlow(actor, ref)
  return startRun(actor, f, { ...opts, startedBy: actor.userId })
}

export async function cancelRun(actor: Actor, runId: string) {
  requireRole(actor, 'member', 'cancel flow runs')
  const { run: r, flow: f } = await requireRun(actor, runId)
  if (['succeeded', 'failed', 'cancelled'].includes(r.status)) return { runId, status: r.status }
  try {
    const inst = await getEnv().FLOWS.get(r.id)
    await inst.terminate()
  } catch {
    // Already gone; record the cancel anyway.
  }
  await finishRun(r.id, 'cancelled', `Cancelled by ${actor.userName}`)
  notify(f, 'flow_run_cancelled')
  return { runId, status: 'cancelled' as const }
}

export async function approveRun(actor: Actor, runId: string, opts: { approved: boolean; note?: string }) {
  requireRole(actor, 'member', 'approve flow runs')
  const { run: r, flow: f } = await requireRun(actor, runId)
  if (r.status !== 'waiting' || !r.pendingApproval) throw invalid('That run is not waiting for an approval.')
  const inst = await getEnv().FLOWS.get(r.id)
  await inst.sendEvent({
    type: `approval-${r.pendingApproval.key}`,
    payload: { approved: opts.approved, by: actor.userName, note: opts.note ?? null },
  })
  await getDb().update(flowRun).set({ status: 'running', pendingApproval: null }).where(eq(flowRun.id, r.id))
  await getDb()
    .insert(flowRunLog)
    .values({
      id: newId('flg'),
      runId: r.id,
      at: new Date(),
      level: 'info',
      message: `${opts.approved ? 'Approved' : 'Rejected'} by ${actor.userName}: ${r.pendingApproval.title}${opts.note ? ` (“${opts.note}”)` : ''}`,
      data: null,
      hash: newId('h'),
    })
  await logActivity(actor, opts.approved ? 'flow_approve' : 'flow_reject', {
    spaceId: f.spaceId,
    path: f.folderPath,
    details: { flow: f.name, run: r.id, title: r.pendingApproval.title, note: opts.note ?? null },
    audience: await flowAudience(actor, f),
  })
  notify(f, 'flow_run_approved')
  return { runId, approved: opts.approved }
}

export async function finishRun(runId: string, status: FlowRunStatus, error?: string | null) {
  const db = getDb()
  const [r] = await db
    .update(flowRun)
    .set({ status, error: error ?? null, finishedAt: new Date(), pendingApproval: null, runSecrets: null })
    .where(eq(flowRun.id, runId))
    .returning()
  await db
    .update(flowRunStep)
    .set({ status: status === 'succeeded' ? 'done' : 'failed', finishedAt: new Date() })
    .where(and(eq(flowRunStep.runId, runId), inArray(flowRunStep.status, ['sleeping', 'running'])))
  // Only the trigger's latest run sets its status: an older one ending late mustn't mark a newer one as done.
  if (r?.triggerId) await db.update(flowTrigger).set({ lastStatus: status }).where(and(eq(flowTrigger.id, r.triggerId), eq(flowTrigger.lastRunId, r.id)))
  if (r?.triggerId && !['queued', 'running', 'waiting'].includes(status)) {
    try {
      await releaseHeld(r.triggerId)
    } catch (err) {
      console.error('[flows] held run failed to start', r.triggerId, err)
    }
  }
  if (r) {
    await cancelChildren(r.id, status === 'cancelled' ? 'The flow that started it was cancelled.' : 'The flow that started it finished first.')
    // Loaded here because the bots service imports this file.
    await (await import('./bots')).cancelFlowBotRuns(r.id, status === 'cancelled' ? 'The flow that started it was cancelled.' : 'The flow that started it finished first.')
    if (r.parentRunId) await tellParent(r)
    const [f] = await db.select().from(flow).where(eq(flow.id, r.flowId))
    if (f) notify(f, `flow_run_${status}`)
    if (status === 'failed' && r.mode === 'live' && r.triggerId && !r.parentRunId) background(emailFailure(r))
  }
  return r
}

/** Subflows still going when their caller ends have no one to report to. */
async function cancelChildren(runId: string, reason: string) {
  const kids = await getDb()
    .select({ id: flowRun.id })
    .from(flowRun)
    .where(and(eq(flowRun.parentRunId, runId), inArray(flowRun.status, ACTIVE_STATUSES)))
  for (const k of kids) {
    try {
      await (await getEnv().FLOWS.get(k.id)).terminate()
    } catch {
      // Already gone.
    }
    await finishRun(k.id, 'cancelled', reason)
  }
}

/** Wake the run waiting in flows.run(). It reads the result itself, so the event only says "done". */
async function tellParent(r: RunRow) {
  try {
    const inst = await getEnv().FLOWS.get(r.parentRunId!)
    await inst.sendEvent({ type: subflowEvent(r.id), payload: { status: r.status } })
  } catch (err) {
    // The parent finished or was cancelled; it has nothing left to wake.
    console.warn('[flows] could not wake parent run', r.parentRunId, (err as Error)?.message)
  }
}

export function subflowEvent(childRunId: string) {
  return `subflow-${childRunId}`.slice(0, 100)
}

// ------------------------------------------------------------------ subflows

/**
 * flows.run(): start `ref` as a child of `parent`, as the same person, in the
 * same mode. The child may only touch what the parent's scope allows, so a
 * subflow never widens what the trigger owner approved. Idempotent per `key`:
 * a retried step gets the run it already started.
 */
export async function startChildRun(runAs: Actor, parent: RunRow, ref: string, rawInputs: Record<string, unknown>, key: string) {
  const id = `run_${(await sha256Hex(`subflow:${parent.id}:${key}`)).slice(0, 24)}`
  const [existing] = await getDb().select().from(flowRun).where(eq(flowRun.id, id))
  if (existing) {
    if (existing.parentRunId !== parent.id) throw forbidden('That run belongs to another flow.')
    return { runId: id, flow: existing.flowName, finished: !ACTIVE_STATUSES.includes(existing.status) }
  }

  const name = String(ref ?? '').trim().toLowerCase()
  const declared = (parent.scope.flows ?? []).map((x) => x.toLowerCase())
  if (!name) throw invalid('flows.run needs a flow name, like flows.run("competitor-digest", { ... }).')
  if (!declared.includes(name)) {
    throw forbidden(`${parent.flowName} isn't allowed to run ${name}.`, `Add "${name}" under uses.flows in FLOW.md.`)
  }
  const [parentFlow] = await getDb().select().from(flow).where(eq(flow.id, parent.flowId))
  const teamParent = parentFlow?.spaceId === TEAM
  const candidates = (await visibleFlows(runAs)).filter((f) => f.name.toLowerCase() === name && f.status !== 'missing')
  // Team flows only run team flows. A private flow prefers its owner's own copy, like findFlow.
  const child = teamParent ? candidates.find((f) => f.spaceId === TEAM) : (candidates.find((f) => f.spaceId !== TEAM) ?? candidates[0])
  if (!child) {
    throw notFound(
      `Flow "${name}"`,
      teamParent && candidates.length ? 'Team flows can only run other team flows. Promote it to /team/flows first.' : `${runAs.userName} can't see a flow with that name.`,
    )
  }

  // Walk up the chain: no loops, and not too deep.
  const chain = [parent.flowId]
  let up = parent.parentRunId
  while (up && chain.length <= MAX_FLOW_DEPTH) {
    const [p] = await getDb().select({ flowId: flowRun.flowId, parentRunId: flowRun.parentRunId }).from(flowRun).where(eq(flowRun.id, up))
    if (!p) break
    chain.push(p.flowId)
    up = p.parentRunId
  }
  if (chain.includes(child.id)) throw invalid(`${name} is already running further up this chain, so running it again would loop.`)
  if (chain.length >= MAX_FLOW_DEPTH) throw invalid(`Flows can only nest ${MAX_FLOW_DEPTH} deep. ${parent.flowName} is already ${chain.length} levels down.`)

  const fresh = await refreshFlow(child)
  if (fresh.status !== 'ok' || !fresh.manifest) throw invalid(`Flow "${name}" can't run: ${fresh.error ?? fresh.status}`)
  const missing = scopeMissing(parent.scope, fresh.manifest.uses)
  if (missing.length) {
    throw forbidden(`${name} needs access that ${parent.flowName} doesn't have: ${missing.join('; ')}.`, `Add the same entries under uses in ${parent.flowName}'s FLOW.md, so whoever runs it approves them.`)
  }

  // Values passed for the parent's run only carry over for secrets the child declares.
  const passed = (await decryptRunSecrets(parent.runSecrets)) ?? {}
  const childSecrets = Object.fromEntries(Object.entries(passed).filter(([k]) => (fresh.manifest!.uses.secrets ?? []).includes(k)))

  const r = await startRun(runAs, fresh, {
    inputs: rawInputs && typeof rawInputs === 'object' ? rawInputs : {},
    secrets: childSecrets,
    test: parent.mode === 'test',
    runId: id,
    startedBy: 'flow',
    parentRunId: parent.id,
  })
  return { runId: r.runId, flow: fresh.name, finished: false }
}

/** What a child run ended with, for the parent waiting in flows.run(). */
export async function childResult(parent: RunRow, childRunId: string) {
  const [r] = await getDb().select().from(flowRun).where(eq(flowRun.id, String(childRunId ?? '')))
  if (!r || r.parentRunId !== parent.id) throw forbidden('That run was not started by this one.')
  if (ACTIVE_STATUSES.includes(r.status)) return { done: false as const, status: r.status }
  let outputs = r.outputs ?? {}
  if (r.status === 'succeeded' && r.outputsKey) {
    const obj = await getEnv().FILES.get(r.outputsKey)
    if (obj) outputs = (await obj.json()) as Record<string, Json>
  }
  if (r.status === 'succeeded' && JSON.stringify(outputs).length > MAX_SUBFLOW_OUTPUT) {
    return {
      done: true as const,
      status: 'failed' as const,
      error: `${r.flowName} returned more than ${Math.round(MAX_SUBFLOW_OUTPUT / 1000)} KB of outputs, too much to pass back. Have it write the result to a doc and return the path.`,
      runId: r.id,
    }
  }
  return { done: true as const, status: r.status, error: r.error, outputs: r.status === 'succeeded' ? outputs : null, runId: r.id }
}

async function emailFailure(r: RunRow) {
  const [u] = await getDb().select().from(user).where(eq(user.id, r.runAsUserId))
  if (!u) return
  const { flowFailedEmail, sendEmail } = await import('../email')
  const url = appLink(`/app/flows/runs/${r.id}`, r.workspaceId)
  await sendEmail({ to: u.email, ...flowFailedEmail({ flowName: r.flowName, error: r.error, url }) })
}

// ------------------------------------------------------------------ triggers

const CRON_LABELS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^(\d+) (\d+) \* \* \*$/, (m) => `Every day at ${hm(m[2]!, m[1]!)}`],
  [/^(\d+) (\d+) \* \* 1-5$/, (m) => `Weekdays at ${hm(m[2]!, m[1]!)}`],
  [/^(\d+) (\d+) \* \* (\d)$/, (m) => `Every ${DAYS[Number(m[3]) % 7]} at ${hm(m[2]!, m[1]!)}`],
  [/^(\d+) (\d+) (\d+) \* \*$/, (m) => `Monthly on day ${m[3]} at ${hm(m[2]!, m[1]!)}`],
  [/^(\d+) \* \* \* \*$/, (m) => `Every hour at :${m[1]!.padStart(2, '0')}`],
  [/^\*\/(\d+) \* \* \* \*$/, (m) => `Every ${m[1]} minutes`],
  [/^(\d+) \*\/(\d+) \* \* \*$/, (m) => `Every ${m[2]} hours`],
]
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const hm = (h: string, m: string) => `${h.padStart(2, '0')}:${m.padStart(2, '0')}`

export function describeCron(cron: string, tz: string) {
  for (const [re, fn] of CRON_LABELS) {
    const m = cron.trim().match(re)
    if (m) return `${fn(m)} (${tz})`
  }
  return `${cron} (${tz})`
}

export function nextRun(cron: string, tz: string, from = new Date()) {
  const c = new Cron(cron, { timezone: tz, paused: true })
  return c.nextRun(from)
}

/** anyInterval drops the least time between runs, for a workspace with no caps (workspace.unlimited). */
export function checkCron(cron: string, tz: string, opts: { anyInterval?: boolean } = {}) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    throw invalid(`Unknown timezone "${tz}".`, 'Use an IANA name like America/New_York or Europe/London.')
  }
  let runs: Date[]
  try {
    runs = new Cron(cron, { timezone: tz, paused: true }).nextRuns(3)
  } catch (err) {
    throw invalid(`"${cron}" is not a valid cron expression: ${(err as Error).message}`, 'Five fields: minute hour day-of-month month day-of-week, like "0 9 * * 1-5" for weekdays at 9:00.')
  }
  if (runs.length < 2) throw invalid(`"${cron}" never runs again.`)
  if (opts.anyInterval) return
  for (let i = 1; i < runs.length; i++) {
    if (runs[i]!.getTime() - runs[i - 1]!.getTime() < MIN_SCHEDULE_MINUTES * 60_000) {
      throw invalid(`Schedules can run at most every ${MIN_SCHEDULE_MINUTES} minutes.`)
    }
  }
}

async function checkDestinations(runAs: Actor, f: FlowRow, deliver: FlowDestination[]) {
  if (deliver.length > 10) throw invalid('Up to 10 destinations per run.')
  const outputs = Object.keys(f.manifest?.outputs ?? {})
  let conns: Awaited<ReturnType<typeof listConnections>> | undefined
  for (const d of deliver) {
    if ('output' in d && d.output && outputs.length && !outputs.includes(d.output)) {
      throw invalid(`Destination uses output "${d.output}", but ${f.name} only has ${outputs.join(', ')}.`)
    }
    if (d.to === 'space') {
      const target = renderTemplate(d.path, sampleVars())
      const p = parsePath(runAs, target)
      if (p.path === '/') throw invalid('A space destination needs a file path, like /team/reports/{date}.md.')
      if (!canWriteSpace(runAs, p.spaceId)) throw forbidden(`${runAs.userName} can't write to ${d.path}.`)
    } else if (d.to === 'connection') {
      conns ??= await listConnections(runAs, { usableOnly: true })
      const c = conns.find((x) => x.slug === d.connection || x.id === d.connection || x.name.toLowerCase() === d.connection.toLowerCase())
      if (!c) throw invalid(`No usable connection "${d.connection}".`, 'Use connections_list to see what is connected.')
      if (!d.tool) throw invalid('A connection destination needs a tool name.')
    } else if (d.to === 'email') {
      if (!d.members?.length) throw invalid('An email destination needs members: "me", "owner", or member emails.')
    } else if (d.to === 'webhook') {
      let u: URL
      try {
        u = new URL(d.url)
      } catch {
        throw invalid(`"${d.url}" is not a URL.`)
      }
      if (u.protocol !== 'https:') throw invalid('Webhook destinations must use https.')
    } else {
      throw invalid(`Unknown destination type "${(d as { to: string }).to}". Use space, connection, email or webhook.`)
    }
  }
}

export async function listTriggers(actor: Actor, ref: string) {
  const f = await findFlow(actor, ref)
  const rows = await getDb().select().from(flowTrigger).where(eq(flowTrigger.flowId, f.id)).orderBy(flowTrigger.createdAt)
  const people = await names(rows.map((t) => t.runAsUserId))
  return withMailboxes(rows.map((t) => triggerInfo(actor, f, t, people)), rows)
}

export type TriggerInput = {
  flow: string
  id?: string
  kind?: 'manual' | 'schedule' | 'webhook' | 'slack' | 'gmail'
  name?: string
  cron?: string
  timezone?: string
  inputs?: Record<string, unknown>
  deliver?: FlowDestination[]
  enabled?: boolean
  /** Webhooks: check each request's signature with a saved secret. Null turns the check off. */
  verify?: WebhookVerify | null
  /** Slack triggers: what in the run-as person's Slack starts a run. */
  slack?: SlackTriggerOn
  /** Webhooks: one run at a time. Requests while a run is going start one more run after it, with the latest body. */
  oneAtATime?: boolean
  /** Gmail triggers: which Gmail connection (when there are several), the label new mail has to carry, and whether Promotions and Social count. */
  gmail?: { connection?: string; label?: string; promotions?: boolean }
  /** Editing someone else's trigger: run it as you from now on. Without it, it keeps running as them. */
  runAsMe?: boolean
}

/** Labels Gmail keeps for everyone that a trigger can listen on, by the names people use. */
const GMAIL_SYSTEM_LABELS: Record<string, string> = { inbox: 'INBOX', starred: 'STARRED', important: 'IMPORTANT' }

/** Check a Gmail trigger's settings and settle which mailbox and label it listens on. */
async function gmailTriggerOn(actor: Actor, runAs: Actor, f: FlowRow, raw: NonNullable<TriggerInput['gmail']>, existing: TriggerRow | undefined): Promise<GmailTriggerOn> {
  const prev = existing?.kind === 'gmail' ? existing.gmail : null
  // Whoever can see the flow reads the email in its runs, so only the person whose mailbox it is turns that on or points it at another one.
  if (runAs.userId !== actor.userId && (!prev || raw.connection !== undefined)) {
    throw forbidden(`This trigger runs as ${runAs.userName}, and only they can have it start on their email.`, 'Or pass runAsMe: true to run it on your own mailbox.')
  }
  const spec = f.manifest!.inputs.email
  if (!spec || spec.type !== 'json') {
    throw invalid(`${f.name} needs a json input named email for the email to arrive in.`, 'Add it to the inputs in FLOW.md, e.g. `email: { type: json, description: The new email }`, then save the trigger again.')
  }
  if (f.spaceId === TEAM && !(await flowAudience(actor, f))) {
    throw invalid(
      `A Gmail trigger can't be on a flow everyone can see.`,
      `Every run keeps the email that started it, and everyone in the workspace can read the runs of ${f.name}. Share it with only certain people (access_set on ${displayPath(actor, f.spaceId, f.folderPath)}), or keep it in /me/flows.`,
    )
  }
  const { gmailMailboxFor, gmailAccess } = await import('./connections')
  const box = await gmailMailboxFor(runAs, raw.connection ?? prev?.connectionId)
  let label = (raw.label ?? prev?.label ?? 'INBOX').trim() || 'INBOX'
  let labelName: string | undefined
  if (GMAIL_SYSTEM_LABELS[label.toLowerCase()]) {
    label = GMAIL_SYSTEM_LABELS[label.toLowerCase()]!
  } else if (label === prev?.label) {
    labelName = prev.labelName
  } else {
    // One of the person's own labels, by name or id.
    const access = await gmailAccess(box.conn.id, box.credentialKey)
    if (!access?.deps) throw invalid(`${box.conn.name} isn't signed in to Gmail.`, `Sign in on the Connections page (${appUrl()}/app/connections).`)
    const { gmailLabels, gmailFailure } = await import('./gmail')
    const labels = await gmailLabels(access.deps).catch((err) => {
      throw gmailFailure(err, `Sign in again on the Connections page (${appUrl()}/app/connections).`)
    })
    const found = labels.find((l) => l.type === 'user' && (l.id === label || l.name.toLowerCase() === label.toLowerCase()))
    if (!found) {
      const own = labels.filter((l) => l.type === 'user').map((l) => l.name)
      throw invalid(`There is no Gmail label "${label}" in this mailbox.`, `Use INBOX, STARRED, IMPORTANT${own.length ? ` or one of: ${own.slice(0, 30).join(', ')}` : ''}.`)
    }
    label = found.id
    labelName = found.name
  }
  return { connectionId: box.conn.id, label, ...(labelName ? { labelName } : {}), promotions: raw.promotions ?? prev?.promotions ?? false }
}

/**
 * Create or update a trigger. A new one runs as whoever creates it, with the
 * flow's current scope. Anyone who can edit the flow can change a trigger on
 * it, and it keeps running as the person it already runs as: the change is
 * logged under the editor's name, and nothing is approved on the owner's
 * behalf. runAsMe hands it to the editor instead.
 */
export async function setTrigger(actor: Actor, input: TriggerInput) {
  requireRole(actor, 'member', 'set up flow triggers')
  let f = await findFlow(actor, input.flow)
  f = await refreshFlow(f)
  if (f.status !== 'ok' || !f.manifest) throw invalid(`Flow "${f.name}" has problems: ${f.error}`, 'Fix it before scheduling it.')
  const db = getDb()
  let existing: TriggerRow | undefined
  if (input.id) {
    ;[existing] = await db.select().from(flowTrigger).where(and(eq(flowTrigger.id, input.id), eq(flowTrigger.flowId, f.id)))
    if (!existing) throw notFound(`Trigger "${input.id}"`)
  }
  // Whose access the runs use. Everything a run needs is checked as this person.
  let runAs = actor
  if (existing && existing.runAsUserId !== actor.userId && !input.runAsMe) {
    const [u] = await db.select().from(user).where(eq(user.id, existing.runAsUserId))
    const owner = u ? await actorFor(u, actor.workspaceId, 'flow', f.name).catch(() => null) : null
    if (!owner) throw invalid(`The person this trigger runs as is no longer in this workspace.`, 'Pass runAsMe: true to run it as you from now on.')
    runAs = owner
  }
  const theirs = runAs.userId !== actor.userId
  if (theirs && existing!.pausedReason && input.enabled) {
    throw forbidden(`This trigger is paused (${existing!.pausedReason}) and runs as ${runAs.userName}. Only they can turn it back on.`, 'Or pass runAsMe: true to run it as you.')
  }
  const kind = input.kind ?? existing?.kind ?? 'manual'
  const tz = input.timezone ?? existing?.timezone ?? 'UTC'
  const cron = kind === 'schedule' ? (input.cron ?? existing?.cron) : null
  if (kind === 'schedule') {
    if (!cron) throw invalid('A schedule needs cron, like "0 9 * * 1-5".')
    checkCron(cron, tz, { anyInterval: await isUnlimited(actor.workspaceId) })
  }
  const inputs = input.inputs ?? existing?.inputs ?? {}
  const { inputs: clean, problems } = validateInputs(f.manifest, inputs)
  if (kind === 'schedule' && problems.length) throw invalid(`Inputs: ${problems.join('; ')}.`)
  const deliver = input.deliver ?? existing?.deliver ?? []
  await checkDestinations(runAs, f, deliver)
  // An editor can't point someone else's runs at a place the editor couldn't send to themselves.
  if (theirs && input.deliver) await checkDestinations(actor, f, deliver)
  if (kind !== 'manual') await checkSecrets(runAs, f, undefined)
  if (input.verify && kind !== 'webhook') throw invalid('Only a webhook can check signatures.', 'Leave verify out for a schedule or a saved run.')
  const verify = kind !== 'webhook' ? null : input.verify === undefined ? (existing?.verify ?? null) : input.verify === null ? null : parseVerify(input.verify)
  if (verify) {
    // The secret is looked up as whoever the trigger runs as.
    const [s] = await secretStatus(runAs.workspaceId, runAs.userId, [verify.secret])
    if (!s?.mine && !s?.team) {
      const none = theirs ? `${runAs.userName}, who this trigger runs as, has no saved secret named ${verify.secret}.` : `There is no saved secret named ${verify.secret}.`
      throw new AppError('invalid', s?.restrictedTo ? `Only ${s.restrictedTo} can use the team secret ${verify.secret}.` : none, {
        hint: `Save the signing secret on the Secrets page (${appUrl()}/app/secrets) with no hosts, or with secret_set and hosts: []${theirs ? ', as a team secret so their runs can read it' : ''}, then save this trigger again.`,
        data: { missingSecrets: [verify.secret] },
      })
    }
  }
  if (input.oneAtATime && kind !== 'webhook') throw invalid('Only a webhook runs one at a time.', 'Leave oneAtATime out for a schedule, a Slack trigger or a saved run.')
  const oneAtATime = kind === 'webhook' && (input.oneAtATime ?? existing?.oneAtATime ?? false)
  if (input.slack && kind !== 'slack') throw invalid('Only a Slack trigger takes slack.', 'Pass kind: "slack", or leave slack out.')
  let slackOn: SlackTriggerOn | null = null
  if (kind === 'slack') {
    const raw = input.slack ?? existing?.slack ?? { messages: true }
    const actions = [...new Set((raw.actions ?? []).map((a) => String(a).trim()).filter(Boolean))]
    if (actions.some((a) => a.length > 255)) throw invalid('A Slack action_id is at most 255 characters.')
    slackOn = { ...(raw.messages ? { messages: true } : {}), ...(actions.length ? { actions } : {}) }
    if (!slackOn.messages && !slackOn.actions) throw invalid('A Slack trigger needs something to listen for.', 'Pass slack: { messages: true } for new messages, slack: { actions: ["send_draft"] } for button clicks, or both.')
    // A run keeps the payload it started on, and a message may be a DM. So the flow has to be private or shared with named people.
    if (slackOn.messages && f.spaceId === TEAM && !(await flowAudience(actor, f))) {
      throw invalid(`A trigger on Slack messages can't be on a flow everyone can see.`, `Every run keeps the message that started it, and everyone in the workspace can read the runs of ${f.name}. Share it with only certain people (access_set on ${displayPath(actor, f.spaceId, f.folderPath)}), keep it in /me/flows, or listen only for button clicks (slack: { actions: [...] }).`)
    }
    // Whoever can see the flow reads those messages in its runs, so only the person whose Slack it is turns that on.
    if (slackOn.messages && theirs && !existing?.slack?.messages) {
      throw forbidden(`This trigger runs as ${runAs.userName}, and only they can have it start on their Slack messages.`, 'Or pass runAsMe: true to run it on your own Slack account.')
    }
    const { hasAccount } = await import('./slack-account')
    if (!(await hasAccount(runAs.workspaceId, runAs.userId))) {
      throw invalid(`${theirs ? `${runAs.userName} hasn't` : "You haven't"} connected a Slack account.`, `A Slack trigger runs on the Slack messages and clicks of the person it runs as. ${theirs ? 'They connect' : 'Connect'} it on the Connections page (${appUrl()}/app/connections), or with the slack_account tool.`)
    }
  }
  if (input.gmail && kind !== 'gmail') throw invalid('Only a Gmail trigger takes gmail.', 'Pass kind: "gmail", or leave gmail out.')
  let gmailOn: GmailTriggerOn | null = null
  if (kind === 'gmail') {
    // Pausing doesn't need the mailbox to work, so a revoked sign-in can't stop someone turning it off.
    const pausing = (input.enabled ?? existing?.enabled ?? true) === false
    gmailOn = pausing && existing?.kind === 'gmail' && existing.gmail && !input.gmail ? existing.gmail : await gmailTriggerOn(actor, runAs, f, input.gmail ?? {}, existing)
  }
  const enabled = input.enabled ?? existing?.enabled ?? true
  const fields = {
    kind,
    name: input.name?.trim() || existing?.name || (kind === 'schedule' ? describeCron(cron!, tz) : kind === 'webhook' ? 'Webhook' : kind === 'slack' ? 'Slack' : kind === 'gmail' ? 'New email' : 'Saved run'),
    cron,
    timezone: kind === 'schedule' ? tz : null,
    nextRunAt: kind === 'schedule' && enabled ? nextRun(cron!, tz) : null,
    inputs: (problems.length ? inputs : clean) as Record<string, Json>,
    deliver,
    verify,
    slack: slackOn,
    gmail: gmailOn,
    oneAtATime,
    // A request held for after the current run is dropped when the trigger stops holding them.
    ...(oneAtATime ? {} : { held: null }),
    runAsUserId: runAs.userId,
    // Saving your own trigger approves the flow's current scope. Saving someone else's approves nothing for them.
    approvedScope: theirs ? existing!.approvedScope : f.manifest.uses,
    approvedScopeHash: theirs ? existing!.approvedScopeHash : f.scopeHash!,
    enabled,
    pausedReason: theirs ? existing!.pausedReason : null,
    updatedAt: new Date(),
  }
  const differs = (a: unknown, b: unknown) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)
  const changed = !existing
    ? []
    : [
        existing.kind !== kind && 'kind',
        existing.name !== fields.name && 'name',
        (existing.cron !== cron || existing.timezone !== fields.timezone) && 'schedule',
        differs(existing.inputs, fields.inputs) && 'inputs',
        differs(existing.deliver, deliver) && 'destinations',
        differs(existing.verify, verify) && 'signature check',
        (differs(existing.slack, slackOn) || differs(existing.gmail, gmailOn)) && 'what it listens for',
        existing.oneAtATime !== oneAtATime && (oneAtATime ? 'one run at a time' : 'a run for every request'),
        existing.enabled !== enabled && (enabled ? 'resumed' : 'paused'),
        existing.runAsUserId !== runAs.userId && `now runs as ${runAs.userName}`,
      ].filter((x): x is string => !!x)
  let webhookToken: string | undefined
  let row: TriggerRow
  if (existing) {
    ;[row] = (await db.update(flowTrigger).set(fields).where(eq(flowTrigger.id, existing.id)).returning()) as [TriggerRow]
    if (kind === 'webhook' && !existing.webhookTokenHash) {
      webhookToken = `bsh_${randomToken(24)}`
      await db.update(flowTrigger).set({ webhookTokenHash: await sha256Hex(webhookToken) }).where(eq(flowTrigger.id, existing.id))
    }
  } else {
    if (kind === 'webhook') webhookToken = `bsh_${randomToken(24)}`
    ;[row] = (await db
      .insert(flowTrigger)
      .values({
        id: newId('ftr'),
        workspaceId: actor.workspaceId,
        flowId: f.id,
        createdBy: actor.userId,
        webhookTokenHash: webhookToken ? await sha256Hex(webhookToken) : null,
        ...fields,
      })
      .returning()) as [TriggerRow]
  }
  await logActivity(actor, existing ? 'flow_trigger_update' : 'flow_trigger_add', {
    spaceId: f.spaceId,
    path: f.folderPath,
    details: { flow: f.name, trigger: row.name, kind, ...(changed.length ? { changed } : {}), ...(theirs ? { runAs: runAs.userName } : {}) },
    audience: await flowAudience(actor, f),
  })
  notify(f, 'flow_trigger')
  // Start listening to the mailbox now, and stop on the old one if the trigger moved off it.
  let gmailNote: string | undefined
  if (existing?.gmail && (existing.gmail.connectionId !== gmailOn?.connectionId || existing.runAsUserId !== row.runAsUserId)) {
    const { triggerChanged } = await import('./gmail-trigger')
    await triggerChanged(existing.gmail, existing.runAsUserId).catch((err) => console.error('[flows] gmail mailbox', err))
  }
  if (gmailOn) {
    const { triggerChanged, mailboxStatus } = await import('./gmail-trigger')
    await triggerChanged(gmailOn, row.runAsUserId).catch((err) => console.error('[flows] gmail mailbox', err))
    const st = await mailboxStatus(row)
    gmailNote = !row.enabled
      ? undefined
      : st?.error
        ? `Listening, with a problem: ${st.error}`
        : `It starts a run for each new email${gmailOn.label === 'INBOX' ? ' in the inbox' : ` labelled ${gmailOn.labelName ?? gmailOn.label}`}, ${st?.hears ?? 'within a minute'}. Mail from before now doesn't count. The email is the flow's email input.`
  }
  const people = await names([row.runAsUserId])
  const [info] = await withMailboxes([triggerInfo(actor, f, row, people)], [row])
  return {
    ...info!,
    gmailNote,
    webhookUrl: webhookToken ? `${appUrl()}/api/flows/hook/${webhookToken}` : triggerInfo(actor, f, row, people).webhookUrl,
    webhookNote: webhookToken ? 'This URL is shown once. POST JSON inputs to it to start a run.' : undefined,
    runAsNote: theirs ? `It still runs as ${runAs.userName}, with their access. Your change is in the activity log.` : undefined,
    verifyNote:
      kind !== 'webhook'
        ? undefined
        : verify
          ? `${describeVerify(verify)}. A request that fails the check gets a 401 and starts nothing.`
          : 'Anyone who has this URL can start a run with any body. If the sender signs its requests (Slack, GitHub, Stripe and most others do), set verify so only real ones get through.',
    oneAtATimeNote:
      kind === 'webhook' && oneAtATime
        ? "One run at a time: a request that comes while this trigger's run is going gets a 202 with status \"held\" and starts one more run when that run ends, with the latest request's body. Others in that time fold into it."
        : undefined,
  }
}

export async function removeTrigger(actor: Actor, triggerId: string) {
  requireRole(actor, 'member', 'remove flow triggers')
  const [t] = await getDb().select().from(flowTrigger).where(and(eq(flowTrigger.id, triggerId), eq(flowTrigger.workspaceId, actor.workspaceId)))
  if (!t) throw notFound(`Trigger "${triggerId}"`)
  const [f] = await getDb().select().from(flow).where(eq(flow.id, t.flowId))
  if (!f || !(await canSee(actor, f))) throw notFound(`Trigger "${triggerId}"`)
  if (t.runAsUserId !== actor.userId && !atLeast(actor, 'admin')) throw forbidden('Only the person a trigger runs as, or an admin, can remove it.')
  await getDb().delete(flowTrigger).where(eq(flowTrigger.id, t.id))
  if (t.kind === 'gmail') {
    const { triggerChanged } = await import('./gmail-trigger')
    await triggerChanged(t.gmail, t.runAsUserId).catch((err) => console.error('[flows] gmail mailbox', err))
  }
  await logActivity(actor, 'flow_trigger_remove', {
    spaceId: f.spaceId,
    path: f.folderPath,
    details: { flow: f.name, trigger: t.name },
    audience: await flowAudience(actor, f),
  })
  notify(f, 'flow_trigger')
  return { removed: t.name }
}

/** Run a saved trigger now (manual presets, or a schedule on demand). */
export async function runTrigger(actor: Actor, triggerId: string) {
  requireRole(actor, 'member', 'run flows')
  const [t] = await getDb().select().from(flowTrigger).where(and(eq(flowTrigger.id, triggerId), eq(flowTrigger.workspaceId, actor.workspaceId)))
  if (!t) throw notFound(`Trigger "${triggerId}"`)
  const f = await findFlow(actor, t.flowId)
  if (t.kind === 'gmail') return runGmailNow(actor, t, f)
  // The person clicking runs it as themselves, with the trigger's inputs and destinations.
  if (!(t.kind === 'webhook' && t.oneAtATime)) return startRun(actor, f, { inputs: t.inputs, deliver: t.deliver, trigger: t, startedBy: actor.userId })
  // A trigger that runs one at a time does so for a click too.
  const runId = `run_${newId()}`
  if (!(await claimTrigger(t.id, runId))) {
    throw new AppError('conflict', 'This trigger runs one at a time, and its run is still going.', { hint: 'Wait for it to finish, or cancel it with flow_run_cancel.' })
  }
  const r = await startClaimed(t, { who: actor, f, inputs: t.inputs, runId, startedBy: actor.userId, onFail: 'drain' })
  return { ...r, url: appLink(`/app/flows/runs/${r.runId}`, f.workspaceId) }
}

/**
 * What a teammate's edit added that they couldn't use themselves but the
 * run-as person can: a secret or connection kept to certain people, or a
 * folder the editor can't see. Running that without asking would lend the
 * editor someone else's access.
 */
async function beyondEditor(runAs: Actor, editor: Actor, prev: FlowScope, next: FlowScope) {
  const added = scopeAdded(prev, next)
  const out: string[] = []
  if (added.connections.length) {
    const usable = async (a: Actor) => (await listConnections(a, { usableOnly: true })).map((c) => c.slug.toLowerCase())
    const [theirs, mine] = await Promise.all([usable(editor), usable(runAs)])
    out.push(...added.connections.filter((c) => mine.includes(c.toLowerCase()) && !theirs.includes(c.toLowerCase())))
  }
  const paths = [...new Set([...added.read, ...added.write])]
  if (paths.length) {
    const sees = (view: AccessView, p: string) => {
      const { spaceId, path } = parsePath(view.actor, p)
      return spaceId === TEAM && canSeePath(view, spaceId, path) && !view.blocked.some((r) => under(r.path, path))
    }
    const [theirs, mine] = await Promise.all([accessView(editor), accessView(runAs)])
    out.push(...paths.filter((p) => sees(mine, p) && !sees(theirs, p)))
  }
  if (added.bots?.length) {
    // A flow hands a bot its input, which only the bot's owner may do. Someone else adding the bot needs the owner's say.
    const { ownsBot } = await import('./bots')
    for (const b of added.bots) if (!(await ownsBot(editor, b))) out.push(`the ${b} bot`)
  }
  if (added.secrets.length) {
    const [theirs, mine] = await Promise.all([
      secretStatus(runAs.workspaceId, editor.userId, added.secrets),
      secretStatus(runAs.workspaceId, runAs.userId, added.secrets),
    ])
    // The run-as person's own secret wins over the team's, so that one is never the editor's to use.
    out.push(...added.secrets.filter((_, i) => mine[i]!.mine || (mine[i]!.team && !theirs[i]!.team)))
  }
  return out
}

/**
 * Load the trigger's run-as person and take on the flow's current scope.
 * Team flows don't wait for approval when a teammate edits them (the people
 * involved get an email, see emailFlowEdit), unless the edit reaches for
 * something its author couldn't use themselves.
 */
async function triggerActor(t: TriggerRow, f: FlowRow): Promise<Actor | { paused: string }> {
  const [u] = await getDb().select().from(user).where(eq(user.id, t.runAsUserId))
  if (!u) return { paused: 'The person this trigger runs as no longer exists.' }
  let actor: Actor
  try {
    actor = await actorFor(u, t.workspaceId, 'flow', f.name)
  } catch {
    return { paused: `${u.name} is no longer in this workspace.` }
  }
  if (actor.role === 'viewer') return { paused: `${u.name} is read-only now and can't run flows.` }
  if (!(await canSee(actor, f))) return { paused: `${u.name} can't see ${f.name} anymore, so it can't run as them.` }
  if (f.manifest && scopeWidened(t.approvedScope, f.manifest.uses)) {
    const [last] = await getDb()
      .select({ authorId: nodeVersion.authorId })
      .from(nodeVersion)
      .where(and(eq(nodeVersion.nodeId, f.manifestNodeId!), eq(nodeVersion.version, f.manifestVersion!)))
    // The run-as person's own edit needs nobody's approval.
    if (last?.authorId !== t.runAsUserId) {
      const asksAgain = `${f.name} now asks for more access (${describeScope(f.manifest.uses).join('; ')}). ${u.name} has to approve it again.`
      const [e] = last && f.spaceId === TEAM ? await getDb().select().from(user).where(eq(user.id, last.authorId)) : []
      if (!e) return { paused: asksAgain }
      let editor: Actor
      try {
        editor = await actorFor(e, t.workspaceId, 'flow', f.name)
      } catch {
        return { paused: asksAgain }
      }
      const beyond = await beyondEditor(actor, editor, t.approvedScope, f.manifest.uses)
      if (beyond.length) {
        return {
          paused: `${e.name} changed ${f.name} to use ${beyond.join(', ')}, which ${e.name} doesn't have access to. It runs with ${u.name}'s access, so ${u.name} has to approve it first.`,
        }
      }
    }
  }
  if (f.manifest && t.approvedScopeHash !== f.scopeHash) {
    await getDb().update(flowTrigger).set({ approvedScope: f.manifest.uses, approvedScopeHash: f.scopeHash! }).where(eq(flowTrigger.id, t.id))
  }
  return { ...actor, via: 'flow', clientName: f.name }
}

/** Approve a flow's new scope for a paused trigger and turn it back on. */
export async function approveTriggerScope(actor: Actor, triggerId: string) {
  const [t] = await getDb().select().from(flowTrigger).where(and(eq(flowTrigger.id, triggerId), eq(flowTrigger.workspaceId, actor.workspaceId)))
  if (!t) throw notFound(`Trigger "${triggerId}"`)
  if (t.runAsUserId !== actor.userId) throw forbidden('Only the person a trigger runs as can approve its access.')
  const f = await refreshFlow((await getDb().select().from(flow).where(eq(flow.id, t.flowId)))[0]!)
  if (!(await canSee(actor, f))) throw notFound(`Trigger "${triggerId}"`)
  if (f.status !== 'ok' || !f.manifest) throw invalid(`Flow "${f.name}" has problems: ${f.error}`)
  await getDb()
    .update(flowTrigger)
    .set({
      approvedScope: f.manifest.uses,
      approvedScopeHash: f.scopeHash!,
      enabled: true,
      pausedReason: null,
      nextRunAt: t.kind === 'schedule' && t.cron ? nextRun(t.cron, t.timezone ?? 'UTC') : null,
    })
    .where(eq(flowTrigger.id, t.id))
  notify(f, 'flow_trigger')
  return { approved: describeScope(f.manifest.uses) }
}

/** Edits by one person less than this far apart count as one sitting and send one email. */
const EDIT_NOTICE_QUIET_MS = 30 * 60_000

/**
 * A team flow takes a teammate's edit without anyone approving it. The people
 * it belongs to hear about it instead: whoever created it and everyone with a
 * trigger on it.
 */
async function emailFlowEdit(before: FlowRow, after: FlowRow, f: Folder) {
  const db = getDb()
  const changed = [
    before.manifestNodeId !== f.manifest!.id || before.manifestVersion !== f.manifest!.version ? f.manifest! : null,
    f.code && (before.codeNodeId !== f.code.id || before.codeVersion !== f.code.version) ? f.code : null,
  ].filter((n): n is NonNullable<typeof n> => !!n)
  if (!changed.length) return
  const latest = changed.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]!
  const editorId = latest.updatedBy

  const added = after.status === 'ok' && before.manifest && after.manifest ? scopeAdded(before.manifest.uses, after.manifest.uses) : null
  const newAccess = added && scopeWidened(before.manifest!.uses, after.manifest!.uses) ? describeScope(added) : []
  if (!newAccess.length) {
    // Skip follow-up saves in the same sitting. New access always goes out.
    const was = [
      [before.manifestNodeId, before.manifestVersion],
      [before.codeNodeId, before.codeVersion],
    ].filter((x): x is [string, number] => !!x[0] && x[1] != null)
    const prev = (
      await Promise.all(
        was.map(([id, v]) =>
          db
            .select({ authorId: nodeVersion.authorId, createdAt: nodeVersion.createdAt })
            .from(nodeVersion)
            .where(and(eq(nodeVersion.nodeId, id), eq(nodeVersion.version, v))),
        ),
      )
    )
      .flat()
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]
    if (prev?.authorId === editorId && latest.updatedAt.getTime() - prev.createdAt.getTime() < EDIT_NOTICE_QUIET_MS) return
  }

  const triggers = await db.select().from(flowTrigger).where(eq(flowTrigger.flowId, after.id))
  const ids = [...new Set([f.manifest!.createdBy, ...triggers.map((t) => t.runAsUserId), editorId])]
  const people = await db.select().from(user).where(inArray(user.id, ids))
  const url = appLink(`/app/flows/${after.id}`, after.workspaceId)
  const { flowChangedEmail, sendEmail } = await import('../email')
  const editorRow = people.find((p) => p.id === editorId)
  const editor = editorRow?.name ?? 'Someone'
  const editorActor = editorRow ? await actorFor(editorRow, after.workspaceId, 'flow', after.name).catch(() => null) : null
  for (const u of people) {
    if (u.id === editorId) continue
    const actor = await actorFor(u, after.workspaceId, 'flow', after.name).catch(() => null)
    if (!actor || !(await canSee(actor, after))) continue
    const mine = triggers.filter((t) => t.runAsUserId === u.id && t.enabled && t.kind !== 'manual').map((t) => `"${t.name}"`)
    // Access the editor doesn't have themselves is the one thing that still waits (see triggerActor).
    const beyond = mine.length && newAccess.length && editorActor ? await beyondEditor(actor, editorActor, before.manifest!.uses, after.manifest!.uses) : []
    const runs = `${mine.join(' and ')} ${mine.length > 1 ? 'run' : 'runs'} as you`
    const runsNote =
      mine.length && after.status === 'ok'
        ? beyond.length
          ? `${runs}, and ${editor} doesn't have access to ${beyond.join(', ')}. So the next run will wait for you to approve it.`
          : `${runs}. The next run uses the new version.`
        : undefined
    await sendEmail({
      to: u.email,
      ...flowChangedEmail({
        editor,
        flowName: after.name,
        newAccess,
        problem: after.status === 'invalid' ? (after.error ?? '') : null,
        runsNote,
        url,
      }),
    })
  }
}

async function pauseTrigger(t: TriggerRow, reason: string) {
  await getDb().update(flowTrigger).set({ enabled: false, pausedReason: reason, lastStatus: 'paused' }).where(eq(flowTrigger.id, t.id))
  const [u] = await getDb().select().from(user).where(eq(user.id, t.runAsUserId))
  if (u) {
    const { flowPausedEmail, sendEmail } = await import('../email')
    const url = appLink(`/app/flows/${t.flowId}`, t.workspaceId)
    background(sendEmail({ to: u.email, ...flowPausedEmail({ triggerName: t.name, reason, url }) }))
  }
}

/** Cron tick: start every schedule that is due. */
export async function runDueSchedules(now = new Date()) {
  const db = getDb()
  const due = await db
    .select()
    .from(flowTrigger)
    .where(and(eq(flowTrigger.enabled, true), eq(flowTrigger.kind, 'schedule'), lte(flowTrigger.nextRunAt, now)))
    .limit(50)
  for (const t of due) {
    const slot = t.nextRunAt!.getTime()
    // Claim the slot first so overlapping ticks can't both fire it. After downtime, catch up once.
    const next = nextRun(t.cron!, t.timezone ?? 'UTC', now)
    const claimed = await db
      .update(flowTrigger)
      .set({ nextRunAt: next })
      .where(and(eq(flowTrigger.id, t.id), eq(flowTrigger.nextRunAt, t.nextRunAt!)))
      .returning({ id: flowTrigger.id })
    if (!claimed.length) continue
    try {
      const [f0] = await db.select().from(flow).where(eq(flow.id, t.flowId))
      if (!f0) continue
      const f = await refreshFlow(f0)
      if (f.status !== 'ok') {
        await db.update(flowTrigger).set({ lastStatus: 'skipped', lastRunAt: now }).where(eq(flowTrigger.id, t.id))
        continue
      }
      const who = await triggerActor(t, f)
      if ('paused' in who) {
        await pauseTrigger(t, who.paused)
        continue
      }
      await startRun(who, f, { inputs: t.inputs, deliver: t.deliver, trigger: t, runId: `run_${t.id.slice(4)}_${slot.toString(36)}`, startedBy: 'schedule' })
    } catch (err) {
      console.error('[flows] schedule failed', t.id, err)
      await db.update(flowTrigger).set({ lastStatus: `error: ${String((err as Error).message).slice(0, 200)}`, lastRunAt: now }).where(eq(flowTrigger.id, t.id))
    }
  }
  return due.length
}

/** POST /api/flows/hook/<token> */
export async function handleWebhook(
  token: string,
  body: unknown,
  req: { raw: string; headers: Headers },
): Promise<{ runId: string; status: string } | { challenge: string }> {
  const hash = await sha256Hex(token)
  const [t] = await getDb().select().from(flowTrigger).where(eq(flowTrigger.webhookTokenHash, hash))
  if (!t || t.kind !== 'webhook') throw notFound('Webhook')
  // Before anything else, Slack's URL check included: Slack signs that request too.
  if (t.verify) {
    const secret = (await resolveSecrets(t.workspaceId, t.runAsUserId, [t.verify.secret], undefined, [])).get(t.verify.secret)
    const problem = secret ? await verifyWebhook(t.verify, secret.value, req.raw, req.headers) : `the secret ${t.verify.secret} isn't saved any more`
    if (problem) {
      // Shown on the trigger, so whoever set it up can see why nothing ran. Not over a run that is going: one at a time reads that status.
      await getDb()
        .update(flowTrigger)
        .set({ lastStatus: `refused: ${problem}`, lastRunAt: new Date() })
        .where(and(eq(flowTrigger.id, t.id), t.oneAtATime ? notBusy() : undefined))
      throw new AppError('unauthorized', `This webhook checks its requests, and this one didn't pass: ${problem}.`)
    }
  }
  // Slack checks a new events URL by asking for this value back, before it sends anything real.
  const probe = body as { type?: unknown; challenge?: unknown } | null
  if (probe && probe.type === 'url_verification' && typeof probe.challenge === 'string') return { challenge: probe.challenge }
  if (!t.enabled) throw new AppError('conflict', `This webhook is paused${t.pausedReason ? `: ${t.pausedReason}` : '.'}`)
  const [f0] = await getDb().select().from(flow).where(eq(flow.id, t.flowId))
  if (!f0) throw notFound('Flow')
  const f = await refreshFlow(f0)
  const who = await triggerActor(t, f)
  if ('paused' in who) {
    await pauseTrigger(t, who.paused)
    throw new AppError('conflict', who.paused)
  }
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  // A service that posts its own shape of JSON (Slack, Stripe, GitHub) can't match a flow's inputs
  // key for key. A flow that declares a json input named `body` gets the whole thing there.
  const declared = f.manifest?.inputs ?? {}
  const whole = declared.body?.type === 'json' && !('inputs' in b) && Object.keys(b).some((k) => !(k in declared))
  const inputs = whole ? { ...t.inputs, body: b } : { ...t.inputs, ...((b.inputs as Record<string, unknown>) ?? b) }
  if (!t.oneAtATime) {
    const r = await startRun(who, f, { inputs, deliver: t.deliver, trigger: t, startedBy: 'webhook' })
    return { runId: r.runId, status: r.status }
  }
  // Checked before it can take the place of a request already waiting.
  if (f.status !== 'ok' || !f.manifest) throw new AppError('invalid', `Flow "${f.name}" can't run: ${f.error ?? f.status}`)
  const { inputs: clean, problems } = validateInputs(f.manifest, inputs)
  if (problems.length) throw invalid(`Inputs: ${problems.join('; ')}.`, `This flow takes: ${Object.keys(f.manifest.inputs).join(', ') || 'no inputs'}.`)
  const held = clean as Record<string, Json>
  const runId = `run_${newId()}`
  if (await claimTrigger(t.id, runId)) return startClaimed(t, { who, f, inputs: held, runId, startedBy: 'webhook', onFail: 'drain' })
  // A run is going. Keep this request for the run after it; a later one replaces it.
  const [now] = await getDb().update(flowTrigger).set({ held }).where(eq(flowTrigger.id, t.id)).returning({ runId: flowTrigger.lastRunId })
  // That run may have ended between the claim and the hold, with nothing left to start this one.
  const started = await releaseHeld(t.id)
  return started ?? { runId: now?.runId ?? '', status: 'held' }
}

// ------------------------------------------------------------------ one run at a time

/** A run that hasn't finished in this long no longer holds its trigger, so a stuck run can't hold it forever. */
const BUSY_MINUTES = 30

/** The trigger's own run is still queued or going: startRun sets 'queued' and finishRun replaces it. */
const notBusy = () =>
  sql`(${flowTrigger.lastStatus} is null or ${flowTrigger.lastStatus} != 'queued' or ${flowTrigger.lastRunAt} is null or ${flowTrigger.lastRunAt} < ${Date.now() - BUSY_MINUTES * 60_000})`

/**
 * Takes the trigger for a new run when none of its runs is going. One statement,
 * so two requests at the same moment can't both start one. A request still held
 * is dropped: the run starting now sees everything it would have.
 */
async function claimTrigger(triggerId: string, runId: string) {
  const rows = await getDb()
    .update(flowTrigger)
    .set({ lastRunId: runId, lastStatus: 'queued', lastRunAt: new Date(), held: null })
    .where(and(eq(flowTrigger.id, triggerId), notBusy()))
    .returning({ id: flowTrigger.id })
  return rows.length > 0
}

type Claimed = {
  who: Actor
  f: FlowRow
  inputs: Record<string, Json>
  runId: string
  startedBy: string
  /**
   * When the run can't start. drain: a request was answered for this run, so start whatever was held
   * while it was starting. restore: this run was the held request, so put it back for the next request or run.
   */
  onFail: 'drain' | 'restore'
}

async function startClaimed(t: TriggerRow, c: Claimed) {
  try {
    const r = await startRun(c.who, c.f, { inputs: c.inputs, deliver: t.deliver, trigger: t, startedBy: c.startedBy, runId: c.runId })
    return { runId: r.runId, status: r.status as string }
  } catch (err) {
    await claimFailed(t.id, c, err)
    throw err
  }
}

/** A claimed run that never began lets go of the trigger, so it doesn't wait out BUSY_MINUTES behind nothing. */
async function claimFailed(triggerId: string, c: Pick<Claimed, 'runId' | 'inputs' | 'onFail'>, err: unknown) {
  const db = getDb()
  await db
    .update(flowTrigger)
    .set({ lastStatus: `error: ${String((err as Error)?.message ?? err).slice(0, 200)}` })
    .where(and(eq(flowTrigger.id, triggerId), eq(flowTrigger.lastRunId, c.runId), eq(flowTrigger.lastStatus, 'queued')))
  if (c.onFail === 'restore') {
    await db.update(flowTrigger).set({ held: c.inputs }).where(and(eq(flowTrigger.id, triggerId), isNull(flowTrigger.held)))
    return
  }
  try {
    await releaseHeld(triggerId)
  } catch (e) {
    console.error('[flows] held run failed to start', triggerId, e)
  }
}

/**
 * Starts the run a one-at-a-time trigger is holding, once none of its runs is
 * going. Called when a run ends, and by a request that held while one was ending.
 */
async function releaseHeld(triggerId: string): Promise<{ runId: string; status: string } | null> {
  const db = getDb()
  const [t] = await db.select().from(flowTrigger).where(eq(flowTrigger.id, triggerId))
  if (!t?.held) return null
  if (!t.enabled || t.kind !== 'webhook' || !t.oneAtATime) {
    await db.update(flowTrigger).set({ held: null }).where(eq(flowTrigger.id, t.id))
    return null
  }
  const runId = `run_${newId()}`
  // Only the caller whose update still finds this held request, with no run going, starts it.
  const won = await db
    .update(flowTrigger)
    .set({ lastRunId: runId, lastStatus: 'queued', lastRunAt: new Date(), held: null })
    .where(and(eq(flowTrigger.id, t.id), sql`${flowTrigger.held} = ${JSON.stringify(t.held)}`, notBusy()))
    .returning({ id: flowTrigger.id })
  if (!won.length) return null
  const claim = { runId, inputs: t.held, onFail: 'restore' as const }
  let f: FlowRow
  let who: Awaited<ReturnType<typeof triggerActor>>
  try {
    const [f0] = await db.select().from(flow).where(eq(flow.id, t.flowId))
    if (!f0) throw notFound('Flow')
    f = await refreshFlow(f0)
    who = await triggerActor(t, f)
  } catch (err) {
    await claimFailed(t.id, claim, err)
    throw err
  }
  if ('paused' in who) {
    await pauseTrigger(t, who.paused)
    return null
  }
  return startClaimed(t, { ...claim, who, f, startedBy: 'webhook' })
}

/**
 * Start a Slack trigger with an event or a click from the run-as person's Slack
 * (slack-account.ts decides whose triggers a payload is for). A flow that declares
 * a json input named `body` gets the payload there, the same way a Slack app
 * posting to a webhook delivers it.
 */
export async function startSlackTrigger(t: TriggerRow, body: Record<string, unknown>) {
  if (t.kind !== 'slack' || !t.enabled) return null
  const [f0] = await getDb().select().from(flow).where(eq(flow.id, t.flowId))
  if (!f0) return null
  const f = await refreshFlow(f0)
  const who = await triggerActor(t, f)
  if ('paused' in who) {
    await pauseTrigger(t, who.paused)
    return null
  }
  // A flow that was opened to everyone since: anyone could read the message in its runs, so it no longer gets them.
  if (f.spaceId === TEAM && body.type !== 'block_actions' && !(await flowAudience(who, f))) {
    const reason = `${f.name} is shared with everyone now, and every run keeps the Slack message that started it, so it stopped starting on your messages. Share it with only certain people or move it back to your private space, then turn this trigger on again.`
    // One that also takes button clicks keeps doing that.
    const refused = 'refused: the flow is shared with everyone, so it no longer starts on Slack messages'
    if (!t.slack?.actions?.length) await pauseTrigger(t, reason)
    else if (t.lastStatus !== refused) await getDb().update(flowTrigger).set({ lastStatus: refused }).where(eq(flowTrigger.id, t.id))
    return null
  }
  const inputs = f.manifest?.inputs?.body?.type === 'json' ? { ...t.inputs, body } : { ...t.inputs }
  const r = await startRun(who, f, { inputs, deliver: t.deliver, trigger: t, startedBy: 'slack' })
  return { runId: r.runId, status: r.status }
}

/**
 * Start a Gmail trigger on one email (gmail-trigger.ts decides which emails
 * reach which triggers). The email arrives as the flow's json input `email`.
 * `runId` comes from the trigger and the message, so an email starts a trigger once.
 */
export async function startGmailTrigger(triggerId: string, email: Record<string, Json>, runId: string, from: { connectionId: string; runAsUserId: string }) {
  // As it is now, not as it was when the check began: paused, removed, or pointed at another mailbox since means no run.
  const [t] = await getDb().select().from(flowTrigger).where(eq(flowTrigger.id, triggerId))
  if (!t || t.kind !== 'gmail' || !t.enabled || t.gmail?.connectionId !== from.connectionId || t.runAsUserId !== from.runAsUserId) return null
  const [f0] = await getDb().select().from(flow).where(eq(flow.id, t.flowId))
  if (!f0) return null
  const f = await refreshFlow(f0)
  const who = await triggerActor(t, f)
  if ('paused' in who) {
    await pauseTrigger(t, who.paused)
    return null
  }
  // A flow that was opened to everyone since: anyone could read the email in its runs.
  if (f.spaceId === TEAM && !(await flowAudience(who, f))) {
    await pauseTrigger(t, `${f.name} is shared with everyone now, and every run keeps the email that started it, so it stopped starting on your email. Share it with only certain people or move it back to your private space, then turn this trigger on again.`)
    return null
  }
  const r = await startRun(who, f, { inputs: { ...t.inputs, email }, deliver: t.deliver, trigger: t, runId, startedBy: 'gmail' })
  return { runId: r.runId, status: r.status }
}

/** Turn off a Gmail trigger that can't read its mailbox anymore, and tell the person it runs as. */
export async function pauseGmailTrigger(t: TriggerRow, reason: string) {
  // Only if it is still the trigger that was checked: not one handed to someone else since.
  const [now] = await getDb().select().from(flowTrigger).where(eq(flowTrigger.id, t.id))
  if (now?.kind === 'gmail' && now.enabled && now.runAsUserId === t.runAsUserId && now.gmail?.connectionId === t.gmail?.connectionId) await pauseTrigger(now, reason)
}

/** "Run now" on a Gmail trigger: run it on the newest email it would listen to, as a try. */
async function runGmailNow(actor: Actor, t: TriggerRow, f: FlowRow) {
  if (!t.gmail) throw invalid('This Gmail trigger has no mailbox.', 'Save it again with flow_trigger_set.')
  if (t.runAsUserId !== actor.userId) throw forbidden(`This trigger reads ${(await names([t.runAsUserId])).get(t.runAsUserId) ?? 'someone else'}'s email, so only they can run it by hand.`)
  const { gmailAccess, mayStillUse } = await import('./connections')
  if (!(await mayStillUse(t.gmail.connectionId, actor.userId))) throw forbidden("You can't use this trigger's Gmail connection anymore.")
  // A personal mailbox is under the person's id, a team one under "".
  let access = await gmailAccess(t.gmail.connectionId, t.runAsUserId)
  if (access?.conn.credentialMode === 'shared') access = await gmailAccess(t.gmail.connectionId, '')
  if (!access?.deps) throw invalid("This trigger's Gmail isn't signed in.", `Sign in on the Connections page (${appUrl()}/app/connections).`)
  const { gmailLatestMessageId, gmailMessageForTrigger, gmailFailure } = await import('./gmail')
  const hint = `Sign in again on the Connections page (${appUrl()}/app/connections).`
  const id = await gmailLatestMessageId(access.deps, t.gmail.label).catch((err) => {
    throw gmailFailure(err, hint)
  })
  if (!id) throw invalid(`There is no email labelled ${t.gmail.label} to run it on.`)
  const email = (await gmailMessageForTrigger(access.deps, id).catch((err) => {
    throw gmailFailure(err, hint)
  })) as unknown as Record<string, Json>
  if (f.spaceId === TEAM && !(await flowAudience(actor, f))) throw invalid(`${f.name} is shared with everyone, so it can't run on an email.`)
  return startRun(actor, f, { inputs: { ...t.inputs, email }, deliver: t.deliver, trigger: t, startedBy: actor.userId })
}

// ------------------------------------------------------------------ run tokens

export async function verifyRunToken(token: string) {
  const dot = token.lastIndexOf('.')
  if (dot < 0) return null
  const runId = token.slice(0, dot)
  return (await hmacVerify(`flowrun:${runId}`, token.slice(dot + 1))) ? runId : null
}

// ------------------------------------------------------------------ delivery

export function sampleVars() {
  return { date: '2026-01-01', time: '09-00', run: 'run_x', flow: 'flow', trigger: 'manual', inputs: {}, outputs: {}, links: {} }
}

type Vars = Record<string, unknown>

/** Fill {date}, {inputs.x}, {outputs.x}, {links.run}... Unknown keys stay as written. */
export function renderTemplate(tpl: string, vars: Vars): string {
  return tpl.replace(/\{([a-zA-Z_][\w.]*)\}/g, (whole, key: string) => {
    let v: unknown = vars
    for (const part of key.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined
    if (v === undefined || v === null) return whole
    return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v)
  })
}

export function renderDeep(value: Json, vars: Vars): Json {
  if (typeof value === 'string') {
    // A value that is exactly one placeholder keeps its type (objects, numbers).
    const only = value.match(/^\{([a-zA-Z_][\w.]*)\}$/)
    if (only) {
      let v: unknown = vars
      for (const part of only[1]!.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined
      if (v !== undefined) return v as Json
    }
    return renderTemplate(value, vars)
  }
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, vars))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderDeep(v, vars)]))
  return value
}

export function deliveryLabel(d: FlowDestination) {
  switch (d.to) {
    case 'space':
      return `${d.mode === 'version' ? 'update' : d.mode === 'append' ? 'append to' : 'save'} ${d.path}`
    case 'connection':
      return `${d.connection} · ${d.tool}`
    case 'email':
      return `email ${d.members.join(', ')}`
    case 'webhook':
      return `POST ${new URL(d.url).host}`
  }
}

export function datedVars(tz: string | null | undefined) {
  const now = new Date()
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  )
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}-${parts.minute}`, datetime: now.toISOString() }
}

export function outputText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  return '```json\n' + JSON.stringify(value, null, 2) + '\n```'
}

export async function membersForEmail(runAs: Actor, list: string[]) {
  const rows = await getDb()
    .select({ id: user.id, email: user.email, name: user.name })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.workspaceId, runAs.workspaceId))
  const out = new Set<string>()
  for (const raw of list) {
    const k = raw.trim().toLowerCase()
    if (k === 'me' || k === 'owner' || k === 'runner') out.add(runAs.email)
    else if (k === 'team' || k === 'everyone') rows.forEach((r) => out.add(r.email))
    else {
      const m = rows.find((r) => r.email.toLowerCase() === k || r.id === raw || r.name.toLowerCase() === k)
      if (m) out.add(m.email)
    }
  }
  return [...out].slice(0, 50)
}

