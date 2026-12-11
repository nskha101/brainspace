import type { Actor } from '../actor'
import { AppError } from '../errors'
import { chatTools, modelSeesImages, type ContentPart, type ToolImage, type ToolMessage } from '../services/ai'
import { eq } from 'drizzle-orm'
import { botRun, getDb } from '../db'
import { addEvent, addUsage, isWorkspaceBot, runStatus, scopeOf, slackBlockFor, type BotRow } from '../services/bots'
import type { Step } from './progress'
import { callTool, toolSpecs } from './tools'

/** One model turn plus the tool calls it asks for, repeated until the model answers in plain text. */

const MAX_TURNS = 60
const MAX_SUBAGENT_TURNS = 20
/**
 * Stop taking new turns after this long. The run's fiber keeps the agent awake, and a restart
 * picks the run up from its checkpoint, so this is a cap on spend, not on what the platform allows.
 */
export const BUDGET_MS = 20 * 60_000
/** A subagent is one step of its bot's run, so it gets less. */
export const SUBAGENT_BUDGET_MS = 10 * 60_000
/**
 * This long before the budget ends, or this many turns before the last, the bot is told to save
 * its work. The final turn has no tools, so whatever isn't written down by then is lost.
 */
const WRAP_UP_MS = 4 * 60_000
const WRAP_UP_TURNS = 5

/** Where a run is against its limits: working, told to save and finish, or on its last turn. */
export function runPhase(turn: number, turns: number, elapsed: number, budget: number): 'work' | 'wrap-up' | 'last' {
  if (turn >= turns - 1 || elapsed > budget) return 'last'
  if (turn >= turns - 1 - WRAP_UP_TURNS || elapsed > budget - WRAP_UP_MS) return 'wrap-up'
  return 'work'
}

/** Pictures cost tokens on every later turn, so a run only gets to look at a few. */
const MAX_IMAGES = 6

/** Something the person asking sent: what they wrote, and any pictures that came with it. */
export type Said = { text: string; images?: ToolImage[] }

export type OwnTools = Record<string, (args: Record<string, unknown>) => Promise<string>>

/**
 * Where a run's loop has got to, saved after every step so a run the platform restarted
 * (a deploy, or Cloudflare moving the bot) can pick up from here instead of starting over.
 * `pending` holds the tool calls the last turn asked for that have no result yet.
 */
export type LoopCheckpoint = {
  messages: ToolMessage[]
  turn: number
  elapsed: number
  seen: number
  pending: { id: string; name: string }[]
  /** Set once the bot has been told to save its work and finish, so a picked-up run isn't told twice. */
  warned?: boolean
}

/** A checkpoint has to fit in one row of the agent's SQLite. Past this, older tool results are cut. */
const MAX_CHECKPOINT_CHARS = 1_500_000

/** A checkpoint without pictures (they come back as a note) and, if it's still too big, with older tool results cut short. */
export function compactCheckpoint(c: LoopCheckpoint): LoopCheckpoint {
  const messages = c.messages.map((m) =>
    Array.isArray(m.content)
      ? { ...m, content: m.content.map((p) => (p.type === 'text' ? p.text : '[An image was here. It was left out when the run was saved, so it is not shown again.]')).join('\n\n') }
      : m,
  ) as ToolMessage[]
  let size = JSON.stringify(messages).length
  // Keep the newest results whole; the model has already read the older ones.
  for (let i = 0; i < messages.length - 6 && size > MAX_CHECKPOINT_CHARS; i++) {
    const m = messages[i]!
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 1500) {
      size -= m.content.length - 1500
      messages[i] = { ...m, content: `${m.content.slice(0, 1500)}\n[Cut when the run was saved.]` }
    }
  }
  return { ...c, messages }
}

export function errorText(err: unknown) {
  if (err instanceof AppError) return err.hint ? `${err.message} ${err.hint}` : err.message
  if (err && typeof err === 'object' && 'issues' in err && Array.isArray((err as { issues: unknown }).issues)) {
    return `Invalid arguments: ${(err as { issues: { path: (string | number)[]; message: string }[] }).issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
  }
  return String((err as Error)?.message ?? err)
}

export async function runLoop(opts: {
  bot: BotRow
  actor: Actor
  runId: string
  model: string
  system: string
  task: string
  /** Pictures that came with the task, shown to the model beside it. */
  images?: ToolImage[]
  /** Set for a subagent: its name, shown beside everything it does. */
  subagent?: string
  /** Tools the calling agent handles itself (memory, subagents). */
  own?: OwnTools
  /** Told which tools a turn is about to call, before it calls them. It must not throw. */
  onStep?: (steps: Step[]) => Promise<void>
  /** What the person who asked has added since the last time this was called, as messages for the model. It must not throw. */
  more?: () => Promise<(string | Said)[]>
  /** Saves where the loop has got to, after every step. Synchronous; it must not throw. */
  checkpoint?: (c: LoopCheckpoint) => void
  /** Pick up a run the platform restarted, from its last checkpoint, instead of starting over. */
  resume?: LoopCheckpoint
}): Promise<string> {
  const { bot, runId } = opts
  const [run] = await getDb().select({ startedBy: botRun.startedBy, flowRunId: botRun.flowRunId }).from(botRun).where(eq(botRun.id, runId))
  // A team bot answers anyone it is shared with, but always acts as its owner.
  const guest = !isWorkspaceBot(bot) && !!run?.startedBy && run.startedBy !== bot.ownerId
  const scope = { ...scopeOf(bot), runId, guest, slackBlock: await slackBlockFor(opts.actor, bot, { guest, flowRunId: run?.flowRunId ?? null }) }
  const tools = toolSpecs(scope, { subagent: !!opts.subagent })
  let seen = opts.resume?.seen ?? 0
  /** What someone sent, as a message for the model, with as many of its pictures as the run still has room for. */
  const said = async (s: string | Said): Promise<ToolMessage> => {
    const { text, images = [] } = typeof s === 'string' ? { text: s } : s
    if (!images.length) return { role: 'user', content: text }
    const n = images.length === 1 ? 'is an image' : `are ${images.length} images`
    if (!(await modelSeesImages(opts.model))) return { role: 'user', content: `${text}\n\n[There ${n} with this, but this bot's model (${opts.model}) can't look at images. Say so if it matters.]` }
    const shown = images.slice(0, Math.max(MAX_IMAGES - seen, 0))
    if (!shown.length) return { role: 'user', content: `${text}\n\n[There ${n} with this, but this run has already looked at ${MAX_IMAGES}, which is the most allowed.]` }
    seen += shown.length
    const names = shown.map((p, i) => `${i + 1}. ${p.name ?? 'image'}`).join(', ')
    return {
      role: 'user',
      content: [
        { type: 'text', text: `${text}\n\n[${shown.length === 1 ? 'The image that came with this follows' : 'The images that came with this follow, in order'}: ${names}.]` },
        ...shown.map((p): ContentPart => ({ type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.data}` } })),
      ],
    }
  }
  const resume = opts.resume
  const messages: ToolMessage[] = resume ? [...resume.messages] : [{ role: 'system', content: opts.system }, await said({ text: opts.task, images: opts.images })]
  if (resume) {
    // The calls the last turn asked for that never came back: say so, rather than pretend they ran or didn't.
    for (const p of resume.pending) {
      messages.push({
        role: 'tool',
        tool_call_id: p.id,
        content: `No result: the bot restarted while this call (${p.name}) was running. It may or may not have taken effect. Check before you make it again.`,
      })
    }
    messages.push({ role: 'user', content: 'The bot restarted in the middle of this run (a deploy, or the platform moving it). Pick up where you left off: the conversation above is everything so far.' })
  }
  // The time budget counts only time spent working, so a restart doesn't eat into it.
  const started = Date.now() - (resume?.elapsed ?? 0)
  const turns = opts.subagent ? MAX_SUBAGENT_TURNS : MAX_TURNS
  const budget = opts.subagent ? SUBAGENT_BUDGET_MS : BUDGET_MS
  let warned = resume?.warned ?? false
  const agent = opts.subagent ?? null
  const save = (turn: number, pending: { id: string; name: string }[]) => {
    try {
      opts.checkpoint?.(compactCheckpoint({ messages, turn, elapsed: Date.now() - started, seen, pending: pending.map((c) => ({ id: c.id, name: c.name })), warned }))
    } catch (err) {
      console.warn('[bots] checkpoint not saved', runId, (err as Error).message)
    }
  }

  for (let turn = resume ? resume.turn + 1 : 0; turn < turns; turn++) {
    // Asked so a cancelled run stops. If the database can't say, even after waiting, the run goes on: not knowing isn't a cancel.
    const status = await runStatus(runId).catch((err) => {
      console.warn('[bots] run status not read', runId, (err as Error).message)
      return 'running' as const
    })
    if (status !== 'running') throw new AppError('conflict', 'The run was cancelled.')
    const phase = runPhase(turn, turns, Date.now() - started, budget)
    const last = phase === 'last'
    for (const added of (await opts.more?.()) ?? []) messages.push(await said(added))
    if (phase === 'wrap-up' && !warned) {
      warned = true
      const left = Math.max(1, Math.round((budget - (Date.now() - started)) / 60_000))
      messages.push({
        role: 'user',
        content: opts.subagent
          ? `This task has about ${Math.min(left, WRAP_UP_MS / 60_000)} minutes or ${turns - 1 - turn} turns left, whichever comes first. Stop starting new work and reply with everything you found: the bot that gave you this task sees nothing else.`
          : `This run has about ${Math.min(left, WRAP_UP_MS / 60_000)} minutes or ${turns - 1 - turn} turns left, whichever comes first, and your last turn has no tools. Stop starting new work. Save what you have now: write your findings where they belong (docs, databases), and note where you stopped and what is next, in a doc or with remember, so your next run can pick it up. Your next run sees only what you saved. Then reply with what you finished and what is left.`,
      })
    }
    save(turn - 1, [])
    if (last) messages.push({ role: 'user', content: 'You are out of time for this run. Do not call any more tools. Say what you finished and what is left.' })
    const res = await chatTools(bot.workspaceId, { model: opts.model, messages, tools: last ? [] : tools })
    await addUsage(runId, res.tokens, res.cachedTokens)
    // What the model thought before this turn's message and tool calls, for whoever reads the run.
    if (res.reasoning) await addEvent(bot, runId, { kind: 'think', agent, output: res.reasoning })
    if (!res.calls.length || last) {
      const text = res.text.trim()
      if (text) await addEvent(bot, runId, { kind: 'say', agent, output: text })
      // They added something while this answer was being written: it isn't the answer yet.
      const added = last ? [] : ((await opts.more?.()) ?? [])
      if (!added.length) return text || 'Finished without a summary.'
      if (text) messages.push({ role: 'assistant', content: text })
      for (const a of added) messages.push(await said(a))
      continue
    }
    if (res.text.trim()) await addEvent(bot, runId, { kind: 'say', agent, output: res.text.trim() })
    messages.push({
      role: 'assistant',
      content: res.text || null,
      tool_calls: res.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
    })
    // From here until each result is in, a restart leaves these calls in doubt.
    save(turn, res.calls)
    await opts.onStep?.(
      res.calls.map((c) => {
        let args: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(c.arguments || '{}')
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
        } catch {}
        return { name: c.name, args }
      }),
    )
    // Pictures can't ride in a tool result, so they follow the turn's results as one message.
    const pictures: ToolImage[] = []
    for (const call of res.calls) {
      let output: string
      let ok = true
      try {
        const args = JSON.parse(call.arguments || '{}') as Record<string, unknown>
        const own = opts.own?.[call.name]
        if (own) output = await own(args)
        else {
          // A fresh copy each call: access rules are looked up once per actor object, and a run can outlast a change to them.
          const r = await callTool({ ...opts.actor }, scope, call.name, args)
          output = r.text
          if (r.images.length) {
            const room = MAX_IMAGES - seen - pictures.length
            if (!(await modelSeesImages(opts.model))) output += `\n\n[There is an image here, but this bot's model (${opts.model}) can't look at images. Say so if it matters.]`
            else if (room <= 0) output += `\n\n[There is an image here, but this run has already looked at ${MAX_IMAGES}, which is the most allowed.]`
            else {
              pictures.push(...r.images.slice(0, room))
              output += '\n\n[The image follows these results.]'
            }
          }
        }
      } catch (err) {
        ok = false
        output = `Error: ${errorText(err)}`
      }
      // Subagents report through their own event.
      if (call.name !== 'run_subagents') await addEvent(bot, runId, { kind: 'tool', agent, name: call.name, input: call.arguments, output, ok })
      messages.push({ role: 'tool', tool_call_id: call.id, content: output })
      save(turn, res.calls.slice(res.calls.indexOf(call) + 1))
    }
    if (pictures.length) {
      seen += pictures.length
      const parts: ContentPart[] = [
        { type: 'text', text: pictures.length > 1 ? 'The images those tools opened, in order:' : 'The image that tool opened:' },
        ...pictures.map((p): ContentPart => ({ type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.data}` } })),
      ]
      messages.push({ role: 'user', content: parts })
    }
  }
  return 'Finished without a summary.'
}
