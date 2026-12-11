import { WorkerEntrypoint, WorkflowEntrypoint, exports as workerExports, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers'
import { dispatchWorkflow } from '@cloudflare/dynamic-workflows'
import { and, eq, sql } from 'drizzle-orm'
import type { Actor } from '../actor'
import { TEAM } from '../actor'
import { newId, sha256Hex } from '../crypto'
import { flow, flowRun, flowRunLog, flowRunStep, flowTrigger, getDb, user, type FlowDelivery, type FlowDestination, type Json } from '../db'
import { appLink, getEnv } from '../env'
import { AppError } from '../errors'
import { parsePath, displayPath } from '../paths'
import * as files from '../services/files'
import * as dbs from '../services/databases'
import { search } from '../services/search'
import { getSkill, listSkills } from '../services/skills'
import { callConnectionTool, connectionToolInfo, searchTools } from '../services/connections'
import { chat, decide, strictSchema, type AiSpend } from '../services/ai'
import { renderPdf } from '../services/pdf'
import { decryptRunSecrets, hostAllowed, resolveSecrets, touchSecret } from '../services/secrets'
import { actorFor } from '../services/workspaces'
import { flowRunResult, startFlowRun } from '../services/bots'
import { logActivity } from '../services/activity'
import { forgetAccess } from '../services/access'
import { publishSystemChange } from '../live'
import {
  childResult,
  datedVars,
  deliveryLabel,
  finishRun,
  flowAudience,
  membersForEmail,
  outputText,
  renderDeep,
  renderTemplate,
  startChildRun,
  verifyRunToken,
  type RunRow,
} from '../services/flows'
import mainSource from './sandbox/main.js?raw'
import sdkSource from './sandbox/sdk.js?raw'

const COMPAT_DATE = '2026-10-01'
const FATAL = 'BRAINSPACE_FATAL: '
const MAX_OUTPUT_D1 = 200_000
const MAX_LOGS = 500

type Exports = {
  FlowBrain: (opts: { props: BrainProps }) => Fetcher
  FlowOutbound: (opts: { props: OutboundProps }) => Fetcher
}
type BrainProps = { workspaceId: string; flowId: string }
type OutboundProps = { workspaceId: string; flowId: string; runId: string; network: string[] }

async function loadRun(runId: string) {
  const [r] = await getDb().select().from(flowRun).where(eq(flowRun.id, runId))
  return r
}

/** The Dynamic Worker for one run: the code version it started with, and the scope it was granted. */
async function loadSandbox(env: Env, r: RunRow) {
  const key = `flows/compiled/${r.codeHash}.js`
  // One isolate per run: module-level state in flow code can never leak between
  // runs (which may act as different people), and outbound logs know their run.
  const id = `run:${r.id}:${r.codeHash.slice(0, 16)}`
  const ex = workerExports as unknown as Exports
  return env.LOADER.get(id, async () => {
    const obj = await env.FILES.get(key)
    if (!obj) throw new Error(`Compiled code for this run is missing (${key}).`)
    return {
      compatibilityDate: COMPAT_DATE,
      mainModule: 'main.js',
      modules: { 'main.js': mainSource, 'sdk.js': sdkSource, 'flow.js': await obj.text() },
      env: { BRAIN: ex.FlowBrain({ props: { workspaceId: r.workspaceId, flowId: r.flowId } }) },
      globalOutbound: ex.FlowOutbound({ props: { workspaceId: r.workspaceId, flowId: r.flowId, runId: r.id, network: r.scope.network } }),
      limits: { cpuMs: 30_000 },
    }
  })
}

/**
 * The one Workflow class behind every flow. Each run's steps execute in the
 * flow's own Dynamic Worker; this class adds the parts users never write:
 * status, outputs, and delivery to the trigger's destinations.
 */
export class FlowWorkflow extends WorkflowEntrypoint<Env> {
  async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const runId = event.instanceId
    const r = await loadRun(runId)
    if (!r) throw new Error(`Run ${runId} has no record.`)
    if (r.status === 'queued') {
      await getDb().update(flowRun).set({ status: 'running' }).where(eq(flowRun.id, runId))
      notifyRun(r, 'flow_run_running')
    }

    let raw: unknown
    try {
      raw = await dispatchWorkflow({ env: this.env, ctx: this.ctx }, event as never, step as never, async ({ env }) => {
        const stub = await loadSandbox(env as Env, r)
        return stub.getEntrypoint('FlowRunner') as never
      })
    } catch (err) {
      const message = String((err as Error)?.message ?? err).replace(/^(Error|NonRetryableError): /, '')
      await step.do('record failure', async () => {
        await finishRun(runId, 'failed', message.slice(0, 4000))
        return null
      })
      throw err
    }

    const outputs = normalizeOutputs(raw)
    await step.do('save outputs', async () => {
      await saveOutputs(runId, outputs)
      return null
    })

    const deliveries: FlowDelivery[] = []
    for (const [i, dest] of r.deliver.entries()) {
      const label = `deliver ${i + 1}: ${deliveryLabel(dest)}`.slice(0, 200)
      let result: FlowDelivery
      try {
        result = (await step.do(label, { retries: { limit: 3, delay: '20 seconds', backoff: 'exponential' }, timeout: '5 minutes' }, async () =>
          deliver(runId, dest, outputs, deliveries),
        )) as FlowDelivery
      } catch (err) {
        result = { to: dest.to, target: deliveryLabel(dest), ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }
      }
      deliveries.push(result)
    }

    const failed = deliveries.filter((d) => !d.ok)
    await step.do('finish', async () => {
      await getDb().update(flowRun).set({ deliveries }).where(eq(flowRun.id, runId))
      await finishRun(
        runId,
        failed.length ? 'failed' : 'succeeded',
        failed.length ? `${failed.length} of ${deliveries.length} deliveries failed: ${failed.map((d) => `${d.target}: ${d.error}`).join('; ')}` : null,
      )
      return null
    })
    return { outputs: Object.keys(outputs), deliveries: deliveries.length, failed: failed.length }
  }
}

function normalizeOutputs(raw: unknown): Record<string, Json> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw === 'object' && !Array.isArray(raw)) return JSON.parse(JSON.stringify(raw)) as Record<string, Json>
  return { result: JSON.parse(JSON.stringify(raw)) as Json }
}

async function saveOutputs(runId: string, outputs: Record<string, Json>) {
  const text = JSON.stringify(outputs)
  if (text.length > MAX_OUTPUT_D1) {
    const key = `flows/outputs/${runId}.json`
    await getEnv().FILES.put(key, text, { httpMetadata: { contentType: 'application/json' } })
    const preview: Record<string, Json> = {}
    for (const [k, v] of Object.entries(outputs)) {
      const s = typeof v === 'string' ? v : JSON.stringify(v)
      preview[k] = s.length > 2000 ? s.slice(0, 2000) + '…' : v
    }
    await getDb().update(flowRun).set({ outputs: preview, outputsKey: key }).where(eq(flowRun.id, runId))
  } else {
    await getDb().update(flowRun).set({ outputs }).where(eq(flowRun.id, runId))
  }
}

function notifyRun(r: Pick<RunRow, 'workspaceId' | 'flowId'>, action: string) {
  void getDb()
    .select({ spaceId: flow.spaceId, path: flow.folderPath })
    .from(flow)
    .where(eq(flow.id, r.flowId))
    .then(([f]) => f && publishSystemChange(r.workspaceId, { spaceId: f.spaceId, path: f.path, action, scope: 'flows' }))
}

async function runActor(r: RunRow): Promise<Actor> {
  const [u] = await getDb().select().from(user).where(eq(user.id, r.runAsUserId))
  if (!u) throw new AppError('forbidden', 'The person this run acts as no longer exists.')
  const a = await actorFor(u, r.workspaceId, 'flow', r.flowName)
  if (a.role === 'viewer') throw new AppError('forbidden', `${u.name} is read-only now, so this flow can't change anything as them.`)
  // Activity the run causes (approvals, deliveries, connection calls) is only for people who can see the flow.
  const [f] = await getDb().select().from(flow).where(eq(flow.id, r.flowId))
  return { ...a, activityAudience: f ? await flowAudience(a, f) : [a.userId] }
}

/** Webhook destination headers may use {secrets.NAME}, resolved for the person the run acts as. */
async function webhookHeaders(r: RunRow, dest: { url: string; headers?: Record<string, string> }) {
  const headers = dest.headers ?? {}
  const names = [...new Set(Object.values(headers).flatMap((v) => [...v.matchAll(/\{secrets\.([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]!)))]
  if (!names.length) return headers
  const host = new URL(dest.url).hostname
  const resolved = await resolveSecrets(r.workspaceId, r.runAsUserId, names, await decryptRunSecrets(r.runSecrets), [])
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    out[k] = v.replace(/\{secrets\.([A-Z][A-Z0-9_]*)\}/g, (_w, n: string) => {
      const s = resolved.get(n)
      if (!s) throw new Error(`Secret ${n} isn't saved.`)
      if (!hostAllowed(s.hosts, host)) throw new Error(`Secret ${n} may only be sent to ${s.hosts.join(', ')}.`)
      return s.value
    })
  }
  for (const s of resolved.values()) if (s.id) await touchSecret(s.id)
  return out
}

async function deliver(runId: string, dest: FlowDestination, outputs: Record<string, Json>, earlier: FlowDelivery[]): Promise<FlowDelivery> {
  // Runs started before the drive -> space rename may still say to: "drive".
  if ((dest.to as string) === 'drive') dest = { ...(dest as object), to: 'space' } as FlowDestination
  const r = (await loadRun(runId))!
  const actor = await runActor(r)
  const [trig] = r.triggerId
    ? await getDb().select({ tz: flowTrigger.timezone, name: flowTrigger.name }).from(flowTrigger).where(eq(flowTrigger.id, r.triggerId))
    : []
  const links: Record<string, string> = { run: appLink(`/app/flows/runs/${r.id}`, r.workspaceId) }
  const lastDoc = [...earlier].reverse().find((d) => (d.to === 'space' || d.to === 'drive') && d.ok && d.link)
  if (lastDoc?.link) links.doc = lastDoc.link
  const vars = { ...datedVars(trig?.tz), run: r.id, flow: r.flowName, trigger: trig?.name ?? 'manual', inputs: r.inputs, outputs, links }
  const outKey = 'output' in dest && dest.output ? dest.output : Object.keys(outputs)[0]
  const value = outKey ? outputs[outKey] : undefined
  const target = deliveryLabel(dest)

  if (r.mode === 'test') {
    const preview = dest.to === 'connection' ? JSON.stringify(renderDeep(dest.args as Json, vars)) : outputText(value)
    return { to: dest.to, target: dest.to === 'space' ? renderTemplate(dest.path, vars) : target, ok: true, preview: `[test run, not delivered] ${preview.slice(0, 1500)}` }
  }

  switch (dest.to) {
    case 'space': {
      const path = renderTemplate(dest.path, vars)
      const content = outputText(value)
      const message = `${r.flowName}: run ${r.id}`
      let res
      if (dest.mode === 'append') res = await files.append(actor, path, `\n\n${content}`, { message })
      else if (dest.mode === 'version') res = await files.write(actor, path, content, { message })
      else {
        try {
          res = await files.write(actor, path, content, { message, createOnly: true })
        } catch (err) {
          if ((err as AppError).code !== 'conflict') throw err
          const alt = path.replace(/(\.[a-z0-9]+)?$/i, (ext) => `-${r.id.slice(-6)}${ext}`)
          res = await files.write(actor, alt, content, { message, createOnly: true })
        }
      }
      const shown = res.node.path
      return { to: 'space', target: shown, ok: true, link: appLink(`/app/space${shown}`, r.workspaceId) }
    }
    case 'connection': {
      const args = renderDeep(dest.args as Json, vars) as Record<string, unknown>
      const result = (await callConnectionTool(actor, dest.connection, dest.tool, args)) as { isError?: boolean; content?: { type: string; text?: string }[] }
      const text = (result.content ?? []).map((c) => c.text ?? '').join('\n')
      if (result.isError) throw new Error(text.slice(0, 800) || 'The tool returned an error.')
      return { to: 'connection', target, ok: true, preview: text.slice(0, 500) }
    }
    case 'email': {
      const to = await membersForEmail(actor, dest.members)
      if (!to.length) throw new Error('None of the email recipients are workspace members.')
      const { flowOutputEmail, sendEmail } = await import('../email')
      const message = flowOutputEmail({
        subject: renderTemplate(dest.subject ?? `${r.flowName} ({date})`, vars),
        flowName: r.flowName,
        body: outputText(value),
        runUrl: links.run!,
      })
      for (const addr of to) await sendEmail({ to: addr, ...message })
      return { to: 'email', target: to.join(', '), ok: true }
    }
    case 'webhook': {
      const payload = JSON.stringify({ run: r.id, flow: r.flowName, inputs: r.inputs, outputs, url: links.run, at: Date.now() })
      const { hmacSign } = await import('../crypto')
      const extra = await webhookHeaders(r, dest)
      const res = await fetch(dest.url, {
        method: 'POST',
        redirect: 'manual',
        headers: { ...extra, 'Content-Type': 'application/json', 'X-Brainspace-Signature': await hmacSign(`webhook:${payload}`), 'User-Agent': 'Brainspace-Flows/1' },
        body: payload,
        signal: AbortSignal.timeout(30_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return { to: 'webhook', target, ok: true }
    }
  }
}

// ------------------------------------------------------------------ sandbox bindings

type RunCtx = { run: RunRow; flow: typeof flow.$inferSelect | null; actor: Actor; teamFlow: boolean }
const runCache = new Map<string, { at: number; ctx: RunCtx }>()

function covered(list: string[], p: string) {
  return list.some((q) => p === q || p.startsWith(q.endsWith('/') ? q : q + '/'))
}

/**
 * The only door from flow code back into Brainspace. Every call carries the
 * run's signed token, and is checked against the scope the run was granted.
 */
export class FlowBrain extends WorkerEntrypoint<Env, BrainProps> {
  async call(token: string, op: string, args: Record<string, any>) {
    try {
      const ctx = await this.#context(token)
      // The actor is cached for a few seconds; access rules must not be.
      forgetAccess(ctx.actor)
      ctx.actor.activityAudience = ctx.flow ? await flowAudience(ctx.actor, ctx.flow) : [ctx.actor.userId]
      return JSON.parse(JSON.stringify((await this.#dispatch(ctx, op, args ?? {})) ?? null))
    } catch (err) {
        if (err instanceof AppError) {
        const msg = err.hint ? `${err.message} ${err.hint}` : err.message
        // Policy and input errors won't fix themselves: tell the SDK not to retry.
        throw new Error(['forbidden', 'invalid', 'not_found', 'too_large', 'unauthorized'].includes(err.code) ? `${FATAL}${msg}` : msg)
      }
      throw err
    }
  }

  async #context(token: string): Promise<RunCtx> {
    const runId = await verifyRunToken(String(token ?? ''))
    if (!runId) throw new AppError('forbidden', 'Invalid run token.')
    const hit = runCache.get(runId)
    if (hit && Date.now() - hit.at < 15_000) return hit.ctx
    const run = await loadRun(runId)
    if (!run || run.workspaceId !== this.ctx.props.workspaceId || run.flowId !== this.ctx.props.flowId) {
      throw new AppError('forbidden', 'This run belongs to another flow.')
    }
    // A run's token only works while that run is live, so a token from an old run can't be reused later.
    if (run.status === 'cancelled') throw new AppError('forbidden', 'This run was cancelled.')
    if (run.status !== 'queued' && run.status !== 'running' && run.status !== 'waiting') throw new AppError('forbidden', 'This run has finished.')
    const [f] = await getDb().select().from(flow).where(eq(flow.id, run.flowId))
    const actor = await runActor(run)
    const ctx: RunCtx = {
      run,
      flow: f ?? null,
      actor: { ...actor, via: 'flow' as const, clientName: run.flowName },
      teamFlow: f?.spaceId === TEAM,
    }
    runCache.set(runId, { at: Date.now(), ctx })
    return ctx
  }

  #checkPath(c: RunCtx, path: string, write: boolean) {
    if (typeof path !== 'string' || !path) throw new AppError('invalid', 'Pass a path like /team/reports/weekly.md.')
    const p = parsePath(c.actor, path)
    const shown = displayPath(c.actor, p.spaceId, p.path)
    if (c.teamFlow && p.spaceId !== TEAM) throw new AppError('forbidden', `Team flows can't use personal spaces (${shown}).`)
    const s = c.run.scope
    const ok = write ? covered(s.write, shown) : covered(s.read, shown) || covered(s.write, shown)
    if (!ok) {
      throw new AppError('forbidden', `This flow isn't allowed to ${write ? 'write to' : 'read'} ${shown}.`, {
        hint: `Add it under uses.${write ? 'write' : 'read'} in FLOW.md (for example "${shown.split('/').slice(0, 3).join('/')}").`,
      })
    }
    return shown
  }

  #capture(c: RunCtx, kind: string, target: string, preview: string) {
    const item = { kind, target, preview: preview.slice(0, 4000) }
    return getDb()
      .update(flowRun)
      .set({ captured: sql`json_insert(coalesce(${flowRun.captured}, '[]'), '$[#]', json(${JSON.stringify(item)}))` })
      .where(eq(flowRun.id, c.run.id))
      .then(() => ({ path: target, captured: true, note: 'Test run: this change was recorded, not made.' }))
  }

  async #dispatch(c: RunCtx, op: string, a: Record<string, any>): Promise<unknown> {
    const { actor, run } = c
    switch (op) {
      case 'step':
        return this.#recordStep(run, a)
      case 'sleep':
        return this.#recordSleep(run, a)
      case 'log':
        return this.#log(run, a)
      case 'approvalRequest':
        return this.#requestApproval(c, a)
      case 'approvalExpired':
        await getDb().update(flowRun).set({ pendingApproval: null, status: 'running' }).where(eq(flowRun.id, run.id))
        await this.#log(run, { level: 'warn', message: 'An approval request expired without an answer.' })
        notifyRun(run, 'flow_run_running')
        return null

      case 'read': {
        const shown = this.#checkPath(c, a.path, false)
        return files.read(actor, shown, { version: a.version, offset: a.offset, limit: a.limit })
      }
      case 'readMany': {
        const paths = (Array.isArray(a.paths) ? a.paths : []).slice(0, 50) as string[]
        return Promise.all(paths.map(async (p) => {
          try {
            return await files.read(actor, this.#checkPath(c, p, false))
          } catch (err) {
            return { path: p, error: (err as Error).message }
          }
        }))
      }
      case 'list': {
        const shown = this.#checkPath(c, a.path, false)
        return files.list(actor, shown, { depth: a.depth, limit: a.limit })
      }
      case 'search': {
        const s = run.scope
        const allowed = [...s.read, ...s.write].filter((p) => !c.teamFlow || p.startsWith('/team'))
        if (!allowed.length) throw new AppError('forbidden', "This flow can't read any part of the brain.", { hint: 'Add paths under uses.read in FLOW.md.' })
        if (a.pathPrefix) this.#checkPath(c, a.pathPrefix, false)
        const hits = await search(actor, String(a.query ?? ''), { mode: a.mode, limit: Math.min(Number(a.limit) || 10, 50), pathPrefix: a.pathPrefix, space: c.teamFlow ? 'team' : 'all' })
        return hits.filter((h) => covered(allowed, h.path))
      }
      case 'skill': {
        const skill = await this.#skill(c, String(a.name ?? ''))
        return { name: skill.name, description: skill.description, content: skill.content }
      }
      case 'write':
      case 'edit':
      case 'append':
      case 'upload': {
        const shown = this.#checkPath(c, a.path, true)
        if (run.mode === 'test') {
          const preview = op === 'edit' ? JSON.stringify(a.edits) : op === 'upload' ? `[${String(a.data ?? '').length} chars of file data]` : String(a.content ?? a.text ?? '')
          return this.#capture(c, op, shown, preview)
        }
        const message = a.message ?? `${run.flowName}: ${op}`
        let res
        if (op === 'write') res = await files.write(actor, shown, String(a.content ?? ''), { message, baseVersion: a.baseVersion, description: a.description })
        else if (op === 'edit') res = await files.edit(actor, shown, a.edits ?? [], { message, baseVersion: a.baseVersion })
        else if (op === 'append') res = await files.append(actor, shown, String(a.text ?? ''), { message })
        else {
          const data = typeof a.data === 'string' ? Uint8Array.from(atob(a.data.replace(/^data:[^,]+,/, '')), (ch) => ch.charCodeAt(0)).buffer : new Uint8Array(a.data ?? []).buffer
          res = await files.upload(actor, shown, data, { mimeType: a.mimeType, description: a.description, message })
        }
        return { path: shown, version: res.node.version }
      }

      case 'pdf': {
        const shown = this.#checkPath(c, a.path, true)
        if (!/\.pdf$/i.test(shown)) throw new AppError('invalid', `brain.pdf writes a PDF, so the path must end in .pdf (got ${shown}).`)
        const network = run.scope.network
        const out = await renderPdf(String(a.html ?? ''), {
          format: a.format,
          landscape: a.landscape,
          margin: a.margin,
          allowHost: (host) => hostAllowed(network.map((h) => h.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')), host),
          // Space files in the page are read as the flow: same paths it could brain.read.
          loadFile: async (path) => {
            try {
              const f = await files.readBytes(actor, this.#checkPath(c, path, false))
              return { data: f.data, mimeType: f.mimeType }
            } catch {
              return null
            }
          },
        })
        if (out.blocked.length) {
          await this.#log(run, { level: 'warn', message: `brain.pdf: the page asked for things it couldn't load: ${out.blocked.join(', ')}. Hosts need to be in uses.network and space files under uses.read.` })
        }
        const info = { pages: out.pages, bytes: out.data.byteLength, blocked: out.blocked }
        // A test run still renders, so layout and loading problems show up, but saves nothing.
        if (run.mode === 'test') return { ...(await this.#capture(c, 'pdf', shown, `[PDF, ${out.pages ?? '?'} pages, ${out.data.byteLength} bytes]`)), ...info }
        const res = await files.upload(actor, shown, out.data, { mimeType: 'application/pdf', description: a.description, message: a.message ?? `${run.flowName}: pdf` })
        return { path: shown, version: res.node.version, ...info }
      }

      case 'dbSchema':
        return dbs.getSchema(actor, this.#checkPath(c, files.databasePath(String(a.path ?? '')), false))
      case 'dbQuery': {
        const shown = this.#checkPath(c, files.databasePath(String(a.path ?? '')), false)
        let r
        try {
          r = await dbs.queryDatabase(actor, shown, String(a.sql ?? ''), a.params, { maxRows: 5000 })
        } catch (err) {
          // A test run doesn't create databases, so one the flow would have made reads as empty.
          if (run.mode === 'test' && (err as AppError).code === 'not_found') return []
          throw err
        }
        // Dropping rows silently would make a flow act on part of the data.
        if (r.truncated) {
          throw new AppError('too_large', `That query returns more than ${r.rows.length.toLocaleString('en-US')} rows (or about 900 KB), more than one step can hold.`, {
            hint: 'Filter or aggregate in SQL, or page with LIMIT and OFFSET in separate steps.',
          })
        }
        return r.rows.map((row) => Object.fromEntries(r.columns.map((col, i) => [col, row[i]])))
      }
      case 'dbCreate': {
        const shown = this.#checkPath(c, files.databasePath(String(a.path ?? '')), true)
        if (run.mode === 'test') {
          const existing = await files.resolve(actor, shown)
          if (existing.node?.kind === 'database') return { path: shown, created: false }
          await this.#capture(c, 'db_create', shown, String(a.sql ?? a.description ?? ''))
          return { path: shown, created: true, captured: true }
        }
        const r = await dbs.createDatabase(actor, shown, { description: a.description, sql: a.sql, ifNotExists: true })
        return { path: r.path, created: r.created }
      }
      case 'dbExec':
      case 'dbInsert': {
        const shown = this.#checkPath(c, files.databasePath(String(a.path ?? '')), true)
        const test = run.mode === 'test'
        const preview = op === 'dbInsert' ? `${a.upsertOn?.length ? 'upsert' : 'insert'} ${(a.rows ?? []).length} rows into ${a.table}: ${JSON.stringify((a.rows ?? []).slice(0, 3))}` : a.statements ? JSON.stringify(a.statements) : `${String(a.sql ?? '')}${a.params?.length ? `\n${JSON.stringify(a.params)}` : ''}`
        try {
          // Test runs still run the SQL, then roll it back: the flow sees real counts and real errors, and nothing changes.
          if (op === 'dbInsert') {
            const r = await dbs.insertRows(actor, shown, String(a.table ?? ''), a.rows ?? [], { upsertOn: a.upsertOn, onConflict: a.onConflict, dryRun: test })
            if (test) await this.#capture(c, 'db_insert', shown, preview)
            return { changes: r.changes, rows: r.rows }
          }
          const r = await dbs.execDatabase(actor, shown, a.statements ?? String(a.sql ?? ''), { params: a.statements ? undefined : a.params, dryRun: test, maxRows: 5000 })
          if (test) await this.#capture(c, 'db_exec', shown, preview)
          const last = [...r.results].reverse().find((x) => 'columns' in x) as { columns: string[]; rows: unknown[][] } | undefined
          return { changes: r.changes, rows: last ? last.rows.map((row) => Object.fromEntries(last.columns.map((col, i) => [col, row[i]]))) : [] }
        } catch (err) {
          if (test && (err as AppError).code === 'not_found') {
            await this.#capture(c, op === 'dbInsert' ? 'db_insert' : 'db_exec', shown, preview)
            return { changes: 0, rows: op === 'dbInsert' ? null : [] }
          }
          throw err
        }
      }

      case 'connectionCall': {
        const info = await connectionToolInfo(actor, String(a.connection ?? ''), String(a.tool ?? ''), a.args ?? {})
        const allowed = run.scope.connections.map((x) => x.toLowerCase())
        if (![info.slug, info.name.toLowerCase(), info.presetId ?? '', info.id].some((k) => allowed.includes(k.toLowerCase()))) {
          throw new AppError('forbidden', `This flow isn't allowed to use ${info.name}.`, { hint: `Add "${info.slug}" under uses.connections in FLOW.md.` })
        }
        // Slack's upload_file and Drive's create_file read Brainspace files, so they get the same path check as brain.read.
        if (info.type === 'slack' || info.type === 'gdrive') {
          let toolArgs: Record<string, unknown>
          try {
            toolArgs = typeof a.args === 'string' ? (a.args.trim() ? JSON.parse(a.args) : {}) : (a.args ?? {})
          } catch {
            throw new AppError('invalid', 'args is not valid JSON.', { hint: 'Pass an object.' })
          }
          if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) throw new AppError('invalid', 'Pass args as an object.')
          if (toolArgs.path !== undefined) toolArgs = { ...toolArgs, path: this.#checkPath(c, toolArgs.path as string, false) }
          a.args = toolArgs
        }
        if (run.mode === 'test' && !info.readOnly) {
          return this.#capture(c, 'connection', `${info.slug} · ${a.tool}`, JSON.stringify(a.args ?? {}))
        }
        const result = (await callConnectionTool(actor, info.id, String(a.tool), a.args ?? {})) as {
          isError?: boolean
          content?: { type: string; text?: string }[]
          structuredContent?: unknown
          _meta?: { brainspaceTruncated?: { shown: number; total: number } }
        }
        const text = (result.content ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('\n')
        if (result.isError) throw new AppError('upstream', `${info.name} ${a.tool} failed: ${text.slice(0, 1000)}`)
        // Cut off, the result is half a JSON document. Handing that back as a string would let the flow carry on with nothing.
        const cut = result._meta?.brainspaceTruncated
        if (cut) {
          throw new AppError('too_large', `${info.name} ${a.tool} returned ${cut.total.toLocaleString()} characters, more than the ${cut.shown.toLocaleString()} a connection call can hand back.`, {
            hint: 'Ask for less: a smaller limit or page size, fewer fields, or for Gmail read_thread a smaller last.',
          })
        }
        if (result.structuredContent) return result.structuredContent
        try {
          return JSON.parse(text)
        } catch {
          return text
        }
      }
      case 'connectionTools': {
        return searchTools(actor, { connection: a.connection, query: a.query, limit: 20 })
      }

      case 'ai':
        return this.#ai(c, a)

      case 'flowStart':
        return startChildRun(actor, run, String(a.flow ?? ''), (a.inputs ?? {}) as Record<string, unknown>, String(a.key ?? a.flow ?? ''))
      case 'flowResult':
        return childResult(run, String(a.runId ?? ''))
      case 'botStart': {
        const name = String(a.bot ?? '').trim()
        if (!(run.scope.bots ?? []).some((b) => b.toLowerCase() === name.toLowerCase())) {
          throw new AppError('forbidden', `${run.flowName} isn't allowed to run the ${name} bot.`, { hint: `Add "${name}" under uses.bots in FLOW.md.` })
        }
        if (run.mode === 'test') {
          const captured = await this.#capture(c, 'bot', name, a.input === undefined ? '' : typeof a.input === 'string' ? a.input : JSON.stringify(a.input, null, 2))
          return { ...captured, finished: true, runId: null }
        }
        return startFlowRun(actor, { id: run.id, flowName: run.flowName, team: c.teamFlow }, name, a.input, String(a.key ?? name))
      }
      case 'botResult':
        return flowRunResult(run.id, String(a.runId ?? ''))
    }
    throw new AppError('invalid', `Unknown operation "${op}".`)
  }

  async #ai(c: RunCtx, a: Record<string, any>) {
    if (!c.run.scope.ai) throw new AppError('forbidden', "This flow isn't allowed to use AI.", { hint: 'Set uses.ai: true in FLOW.md.' })
    const model = a.model || c.run.model || undefined
    let skillText = ''
    if (a.skill) {
      const s = await this.#skill(c, String(a.skill))
      skillText = `\n\nFollow this team skill ("${s.name}"):\n\n${s.content}`
    }
    const ctxText = a.context === undefined ? '' : `\n\nContext:\n${typeof a.context === 'string' ? a.context : JSON.stringify(a.context, null, 2)}`.slice(0, 400_000)
    const system = `You are part of an automated workflow ("${c.run.flowName}") for the ${c.actor.workspaceName} team. Output only what is asked for, with no preamble.${a.system ? `\n\n${a.system}` : ''}${skillText}`
    let res
    switch (a.op) {
      case 'write':
        res = await chat(c.run.workspaceId, {
          model,
          maxTokens: a.maxTokens,
          temperature: a.temperature,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: `${a.task ?? 'Write it.'}${a.format === 'text' ? '\n\nPlain text, no markdown.' : '\n\nFormat: markdown.'}${ctxText}` },
          ],
        })
        await this.#countAi(c, res.spend)
        return res.text
      case 'extract': {
        if (!a.schema || typeof a.schema !== 'object') throw new AppError('invalid', 'ai.extract needs a JSON schema in `schema`.')
        const schema = strictSchema(a.schema)
        res = await chat(c.run.workspaceId, {
          model,
          maxTokens: a.maxTokens,
          schema,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: `${a.task ?? 'Extract the data described by the schema.'}\n\nInput:\n${typeof a.input === 'string' ? a.input : JSON.stringify(a.input, null, 2)}${ctxText}` },
          ],
        })
        await this.#countAi(c, res.spend)
        return (a.schema as { type?: string }).type === 'object' ? res.json : (res.json as { value: unknown }).value
      }
      case 'classify': {
        const labels = (a.labels ?? []) as string[]
        if (!labels.length) throw new AppError('invalid', 'ai.classify needs labels: ["bug", "feature", ...].')
        res = await chat(c.run.workspaceId, {
          model,
          schema: strictSchema({ type: 'object', properties: { label: { type: 'string', enum: labels }, reason: { type: 'string' } } }),
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: `${a.task ?? 'Pick the best label.'}\n\nLabels: ${labels.join(', ')}\n\nInput:\n${typeof a.input === 'string' ? a.input : JSON.stringify(a.input, null, 2)}${ctxText}` },
          ],
        })
        await this.#countAi(c, res.spend)
        return res.json
      }
      case 'decide': {
        const d = await decide(c.run.workspaceId, { model: a.model || undefined, input: a.context === undefined ? a.input : { input: a.input, context: a.context }, questions: a.questions })
        await this.#countAi(c, d.spend)
        return d.answers
      }
      case 'chat': {
        const messages = Array.isArray(a.messages) ? a.messages : [{ role: 'user', content: String(a.prompt ?? '') }]
        res = await chat(c.run.workspaceId, { model, maxTokens: a.maxTokens, temperature: a.temperature, messages: [{ role: 'system', content: system }, ...messages] })
        await this.#countAi(c, res.spend)
        return { text: res.text, model: res.model, tokens: res.tokens }
      }
    }
    throw new AppError('invalid', `Unknown ai operation "${a.op}".`)
  }

  /** Team flows only see team skills, never the private skills of the person they run as. */
  async #skill(c: RunCtx, name: string) {
    const s = await getSkill(c.actor, name)
    if (!c.teamFlow || s.space === 'team') return s
    const team = (await listSkills(c.actor)).find((x) => x.space === 'team' && x.name.toLowerCase() === s.name.toLowerCase())
    if (!team) throw new AppError('not_found', `Team skill "${name}" not found.`, { hint: 'Team flows can only load skills from /team/skills.' })
    const doc = await files.read(c.actor, team.path)
    return { ...team, content: 'content' in doc ? String(doc.content ?? '') : '' }
  }

  async #countAi(c: RunCtx, used: AiSpend) {
    await getDb()
      .update(flowRun)
      .set({
        aiCalls: sql`${flowRun.aiCalls} + 1`,
        aiTokens: sql`${flowRun.aiTokens} + ${used.tokens}`,
        aiInputTokens: sql`${flowRun.aiInputTokens} + ${used.inputTokens}`,
        aiOutputTokens: sql`${flowRun.aiOutputTokens} + ${used.outputTokens}`,
        ...(used.cost !== null ? { aiCost: sql`coalesce(${flowRun.aiCost}, 0) + ${used.cost}` } : {}),
      })
      .where(eq(flowRun.id, c.run.id))
  }

  async #recordStep(run: RunRow, a: Record<string, any>) {
    const db = getDb()
    const name = String(a.name).slice(0, 300)
    const now = new Date()
    const [existing] = await db.select().from(flowRunStep).where(and(eq(flowRunStep.runId, run.id), eq(flowRunStep.name, name)))
    await db
      .update(flowRunStep)
      .set({ status: 'done', finishedAt: now })
      .where(and(eq(flowRunStep.runId, run.id), eq(flowRunStep.status, 'sleeping'), sql`${flowRunStep.until} <= ${now.getTime()}`))
    if (!existing) {
      const [n] = await db.select({ n: sql<number>`count(*)` }).from(flowRunStep).where(eq(flowRunStep.runId, run.id))
      await db
        .insert(flowRunStep)
        .values({ id: newId('fst'), runId: run.id, seq: n?.n ?? 0, name, kind: a.kind === 'flow' ? 'flow' : a.kind === 'bot' ? 'bot' : name.startsWith('ask: ') ? 'approval' : 'step', status: a.status, startedAt: now, error: a.error ?? null, preview: a.preview ?? null, finishedAt: a.status === 'running' ? null : now })
        .onConflictDoNothing()
    } else if (a.status === 'running') {
      await db.update(flowRunStep).set({ status: 'running', attempt: existing.status === 'running' ? existing.attempt : existing.attempt + 1, error: null, finishedAt: null }).where(eq(flowRunStep.id, existing.id))
    } else {
      await db.update(flowRunStep).set({ status: a.status, finishedAt: now, error: a.error ?? null, preview: a.preview ?? null }).where(eq(flowRunStep.id, existing.id))
    }
    notifyRun(run, 'flow_step')
    return null
  }

  async #recordSleep(run: RunRow, a: Record<string, any>) {
    const until = a.until ? new Date(a.until) : new Date(Date.now() + durationMs(a.duration))
    const db = getDb()
    const [n] = await db.select({ n: sql<number>`count(*)` }).from(flowRunStep).where(eq(flowRunStep.runId, run.id))
    await db
      .insert(flowRunStep)
      .values({ id: newId('fst'), runId: run.id, seq: n?.n ?? 0, name: String(a.name).slice(0, 300), kind: 'sleep', status: 'sleeping', startedAt: new Date(), until })
      .onConflictDoNothing()
    notifyRun(run, 'flow_step')
    return null
  }

  async #log(run: RunRow, a: Record<string, any>) {
    const message = String(a.message ?? '').slice(0, 2000)
    const data = a.data === undefined ? null : (JSON.parse(JSON.stringify(a.data)) as Json)
    const hash = (await sha256Hex(`${a.level}:${message}:${JSON.stringify(data)}`)).slice(0, 24)
    const db = getDb()
    const [n] = await db.select({ n: sql<number>`count(*)` }).from(flowRunLog).where(eq(flowRunLog.runId, run.id))
    if ((n?.n ?? 0) >= MAX_LOGS) return null
    await db
      .insert(flowRunLog)
      .values({ id: newId('flg'), runId: run.id, at: new Date(), level: ['warn', 'error'].includes(a.level) ? a.level : 'info', message, data, hash })
      .onConflictDoNothing()
    return null
  }

  async #requestApproval(c: RunCtx, a: Record<string, any>) {
    const { run } = c
    const approval = {
      key: String(a.key),
      title: String(a.title).slice(0, 200),
      summary: a.summary ? String(a.summary).slice(0, 2000) : undefined,
      preview: a.preview ? String(a.preview).slice(0, 20_000) : undefined,
      requestedAt: Date.now(),
      timeoutAt: Date.now() + durationMs(a.timeout ?? '7 days'),
    }
    await getDb().update(flowRun).set({ status: 'waiting', pendingApproval: approval }).where(eq(flowRun.id, run.id))
    await logActivity(c.actor, 'flow_approval', { details: { flow: run.flowName, run: run.id, title: approval.title } })
    notifyRun(run, 'flow_run_waiting')
    if (run.mode === 'live') {
      const { approvalEmail, sendEmail } = await import('../email')
      const url = appLink(`/app/flows/runs/${run.id}`, run.workspaceId)
      await sendEmail({
        to: c.actor.email,
        ...approvalEmail({ flowName: run.flowName, title: approval.title, summary: approval.summary, url }),
      }).catch(() => false)
    }
    return { waiting: true }
  }
}

function durationMs(d: unknown): number {
  if (typeof d === 'number') return d
  const m = String(d ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|millisecond|second|minute|hour|day|week|month|year)s?$/i)
  if (!m) return 0
  const n = Number(m[1])
  const unit = m[2]!.toLowerCase()
  const mult: Record<string, number> = { ms: 1, millisecond: 1, second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6, year: 31536e6 }
  return n * (mult[unit] ?? 0)
}

const SECRET_TOKEN = /__bs_secret_([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)__/g
const TEXTUAL = /^(text\/|application\/(json|xml|x-www-form-urlencoded|javascript|graphql|[a-z.+-]*\+json|[a-z.+-]*\+xml))/i

function tokensIn(...parts: string[]) {
  const names = new Set<string>()
  for (const p of parts) for (const m of p.matchAll(SECRET_TOKEN)) names.add(m[1]!)
  return [...names]
}

function swap(text: string, values: Map<string, string>) {
  return text.replace(SECRET_TOKEN, (whole, name: string) => values.get(name) ?? whole)
}

/**
 * Every fetch() from flow code lands here. Only hosts the flow declared in
 * uses.network get through, and each request is logged on the run. Secret
 * placeholders (from secret("NAME")) are swapped for real values here, and
 * only on requests to the hosts each secret is bound to.
 */
export class FlowOutbound extends WorkerEntrypoint<Env, OutboundProps> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const host = url.hostname.toLowerCase()
    const allowed = this.ctx.props.network.some((h) => {
      const k = h.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
      return k.startsWith('*.') ? host.endsWith(k.slice(1)) : host === k
    })
    const runId = this.ctx.props.runId
    const db = getDb()
    const logLine = async (message: string, level: 'info' | 'warn') => {
      const hash = (await sha256Hex(`${message}:${Date.now()}:${Math.random()}`)).slice(0, 24)
      await db.insert(flowRunLog).values({ id: newId('flg'), runId, at: new Date(), level, message, data: null, hash }).onConflictDoNothing()
    }
    const block = async (message: string) => {
      await logLine(`Blocked ${req.method} ${url.origin}${url.pathname}: ${message}`, 'warn')
      return new Response(JSON.stringify({ error: 'blocked', message }), { status: 403, headers: { 'Content-Type': 'application/json' } })
    }
    if (!allowed || url.protocol !== 'https:') {
      return block(`This flow can't reach ${host}. Add it under uses.network in FLOW.md, or use a connection.`)
    }

    // Secrets: find placeholders in the URL, headers and (text) body.
    const headerText = [...req.headers].map(([k, v]) => `${k}:${v}`).join('\n')
    const ctype = req.headers.get('content-type') ?? ''
    const len = Number(req.headers.get('content-length') ?? 0)
    let bodyText: string | null = null
    if (req.body && TEXTUAL.test(ctype) && len <= 2_000_000) bodyText = await req.text()
    const names = tokensIn(req.url, headerText, bodyText ?? '')
    if (!names.length) {
      const res = await fetch(bodyText !== null ? new Request(req, { body: bodyText }) : req)
      await logLine(`${req.method} ${url.origin}${url.pathname} → ${res.status}`, 'info')
      return res
    }

    const run = await loadRun(runId)
    if (!run) return block('This run has no record.')
    const declared = run.scope.secrets ?? []
    const undeclared = names.filter((n) => !declared.includes(n))
    if (undeclared.length) return block(`${undeclared.join(', ')} ${undeclared.length > 1 ? "aren't" : "isn't"} in uses.secrets in FLOW.md.`)
    const resolved = await resolveSecrets(run.workspaceId, run.runAsUserId, names, await decryptRunSecrets(run.runSecrets), run.scope.network)
    const values = new Map<string, string>()
    for (const n of names) {
      const s = resolved.get(n)
      if (!s) return block(`Secret ${n} isn't saved for this workspace, or the person this run acts as isn't allowed to use it.`)
      if (!hostAllowed(s.hosts, host)) return block(`Secret ${n} may only be sent to ${s.hosts.join(', ')}, not ${host}.`)
      values.set(n, s.value)
    }
    const headers = new Headers()
    for (const [k, v] of req.headers) headers.set(k, swap(v, values))
    if (bodyText !== null) headers.delete('content-length')
    const out = new Request(swap(req.url, values), {
      method: req.method,
      headers,
      body: bodyText !== null ? swap(bodyText, values) : req.body,
      // Never carry a secret across a redirect to another host: hand the redirect back to the flow.
      redirect: 'manual',
    })
    const res = await fetch(out)
    for (const s of resolved.values()) if (s.id) await touchSecret(s.id)
    await logLine(`${req.method} ${url.origin}${url.pathname} → ${res.status} (with ${names.join(', ')})`, 'info')

    // Some APIs echo the key back. Scrub it from text responses so it never reaches flow code.
    const rtype = res.headers.get('content-type') ?? ''
    const rlen = Number(res.headers.get('content-length') ?? 0)
    if (!TEXTUAL.test(rtype) || rlen > 10_000_000) return res
    let text = await res.text()
    for (const [n, v] of values) if (v.length >= 4) text = text.split(v).join(`[secret ${n}]`)
    const rh = new Headers(res.headers)
    rh.delete('content-length')
    rh.delete('content-encoding')
    return new Response(text, { status: res.status, statusText: res.statusText, headers: rh })
  }
}
