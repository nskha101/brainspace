import { eq } from 'drizzle-orm'
import type { Actor } from '../actor'
import { requireRole } from '../actor'
import { decryptJson, encryptJson } from '../crypto'
import { getDb, workspace } from '../db'
import { getEnv } from '../env'
import { AppError, invalid } from '../errors'
import { DEFAULT_MODEL } from '../flows/manifest'
import { logActivity } from './activity'
import { turnCost, type ModelPricing, type TurnUsage } from './ai-cost'

const GATEWAY = 'https://ai-gateway.vercel.sh/v1'

export async function aiSettings(workspaceId: string) {
  const [w] = await getDb()
    .select({ key: workspace.aiGatewayKey, model: workspace.aiModel })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
  const key = w?.key ? await decryptJson<string>(w.key) : undefined
  return {
    key: key ?? (getEnv() as { AI_GATEWAY_API_KEY?: string }).AI_GATEWAY_API_KEY ?? null,
    hasOwnKey: !!key,
    model: w?.model || DEFAULT_MODEL,
  }
}

export async function getAiSettings(actor: Actor) {
  const s = await aiSettings(actor.workspaceId)
  return { configured: !!s.key, model: s.model, defaultModel: DEFAULT_MODEL }
}

export async function setAiSettings(actor: Actor, input: { key?: string | null; model?: string | null }) {
  requireRole(actor, 'admin', 'change the AI settings')
  const set: Partial<typeof workspace.$inferInsert> = {}
  if (input.key !== undefined) {
    if (input.key) {
      const key = input.key.trim()
      await checkKey(key)
      set.aiGatewayKey = await encryptJson(key)
    } else set.aiGatewayKey = null
  }
  if (input.model !== undefined) {
    const m = input.model?.trim()
    if (m && !/^[a-z0-9-]+\/[A-Za-z0-9._:-]+$/.test(m)) throw invalid(`"${m}" doesn't look like an AI Gateway model id.`, 'Use provider/model, like google/gemini-4-argon or anthropic/claude-sonnet-5.5.')
    set.aiModel = m || null
  }
  if (Object.keys(set).length) await getDb().update(workspace).set(set).where(eq(workspace.id, actor.workspaceId))
  await logActivity(actor, 'ai_settings', { details: { key: input.key === undefined ? 'unchanged' : input.key ? 'set' : 'removed', model: input.model ?? null } })
  return getAiSettings(actor)
}

async function checkKey(key: string) {
  const res = await fetch(`${GATEWAY}/credits`, { headers: { Authorization: `Bearer ${key}` } }).catch(() => null)
  if (res && (res.status === 401 || res.status === 403)) {
    throw invalid('Vercel AI Gateway rejected that key.', 'Create a key under AI Gateway → API keys in the Vercel dashboard and paste it again.')
  }
}

type GatewayModel = { id: string; name?: string; type?: string; tags?: string[]; modalities?: { input?: string[] }; pricing?: ModelPricing }

let catalog: { at: number; models: Map<string, GatewayModel> } | undefined
let catalogAsked = 0

/** What the gateway says about each model it offers, kept for an hour. When it can't be asked, the last answer stands. */
async function gatewayModels(): Promise<Map<string, GatewayModel>> {
  if (catalog && Date.now() - catalog.at < 3600_000) return catalog.models
  // Every bot turn asks. While the list is down, ask once a minute, not once a turn.
  if (Date.now() - catalogAsked < 60_000) return catalog?.models ?? new Map()
  catalogAsked = Date.now()
  const res = await fetch(`${GATEWAY}/models`, { signal: AbortSignal.timeout(10_000) }).catch(() => null)
  if (res?.ok) {
    const data = (await res.json().catch(() => null)) as { data?: GatewayModel[] } | null
    if (Array.isArray(data?.data)) catalog = { at: Date.now(), models: new Map(data.data.map((m) => [m.id, m])) }
  }
  return catalog?.models ?? new Map()
}

/** Models the gateway offers, for the settings picker. */
export async function listModels() {
  return [...(await gatewayModels()).values()]
    .filter((m) => !m.type || m.type === 'language')
    .filter((m) => !/-batch$|embedding|image|tts|transcribe|live/.test(m.id))
    .map((m) => ({ id: m.id, name: m.name ?? m.id, type: m.type }))
}

/** The gateway's list price for a model, or null when it lists none. */
export async function modelPricing(model: string): Promise<ModelPricing | null> {
  return (await gatewayModels()).get(model)?.pricing ?? null
}

type Message = { role: 'system' | 'user' | 'assistant'; content: string }

/** What one call to a model used, and what that costs in US dollars at the gateway's list price. Null when it lists none. */
export type AiSpend = TurnUsage & { tokens: number; cost: number | null }

/** Token counts as the gateway reports them, in OpenAI's names or (from /decisions) Anthropic's. */
type Usage = {
  total_tokens?: number
  prompt_tokens?: number
  completion_tokens?: number
  input_tokens?: number
  output_tokens?: number
  // Cache writes have no place in OpenAI's usage, so where a provider's count lands isn't settled.
  cache_creation_input_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number; cache_creation_input_tokens?: number; cache_write_tokens?: number }
}

function countUsage(u: Usage | null | undefined): TurnUsage & { tokens: number } {
  const inputTokens = u?.prompt_tokens ?? u?.input_tokens ?? 0
  const outputTokens = u?.completion_tokens ?? u?.output_tokens ?? 0
  return {
    tokens: u?.total_tokens ?? inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    cachedTokens: u?.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: u?.prompt_tokens_details?.cache_creation_input_tokens ?? u?.prompt_tokens_details?.cache_write_tokens ?? u?.cache_creation_input_tokens ?? 0,
  }
}

/** Put a price on what a call used. A call whose input and output weren't reported can't be priced. */
async function spent(model: string, used: TurnUsage & { tokens: number }): Promise<AiSpend> {
  return { ...used, cost: used.inputTokens || used.outputTokens ? turnCost(await modelPricing(model).catch(() => null), used) : null }
}

export async function chat(
  workspaceId: string,
  opts: { model?: string; messages: Message[]; schema?: Record<string, unknown>; maxTokens?: number; temperature?: number },
): Promise<{ text: string; json?: unknown; model: string; tokens: number; spend: AiSpend }> {
  const s = await aiSettings(workspaceId)
  if (!s.key) {
    throw new AppError('invalid', 'AI is not set up for this workspace.', {
      hint: 'An admin adds a Vercel AI Gateway key in Settings → AI (or with the workspace_ai tool).',
    })
  }
  const model = opts.model || s.model
  const body: Record<string, unknown> = {
    model,
    messages: opts.messages,
    ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    // Streamed, because a long answer sent in one piece outlives the gateway's
    // idle limit and comes back as HTTP 524 with nothing in it.
    stream: true,
    stream_options: { include_usage: true },
    // Anthropic models only cache a prompt when it carries cache markers. The gateway adds them; other providers cache by themselves.
    providerOptions: { gateway: { caching: 'auto' } },
  }
  if (opts.schema) {
    body.response_format = { type: 'json_schema', json_schema: { name: 'result', strict: true, schema: opts.schema } }
  }
  const res = await fetch(`${GATEWAY}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.key}`, 'Content-Type': 'application/json', 'X-Title': 'Brainspace flows' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5 * 60_000),
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } | string }
    const msg = typeof data.error === 'string' ? data.error : data.error?.message
    throw new AppError('upstream', `AI Gateway (${model}) returned HTTP ${res.status}: ${msg ?? 'no details'}`, {
      hint: res.status === 404 || res.status === 400 ? 'Check the model id against the AI Gateway model list.' : res.status === 401 ? 'The workspace AI key was rejected. An admin can replace it in Settings → AI.' : undefined,
    })
  }
  const { text, usage } = await readCompletion(res, model)
  let json: unknown
  if (opts.schema) {
    try {
      json = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''))
    } catch {
      throw new AppError('upstream', `${model} didn't return valid JSON for the schema.`, { hint: 'Try a different model, or simplify the schema.' })
    }
  }
  const spend = await spent(model, countUsage(usage))
  return { text, json, model, tokens: spend.tokens, spend }
}

type Completion = {
  choices?: { message?: { content?: string }; delta?: { content?: string | null } }[]
  usage?: Usage | null
  error?: { message?: string } | string
}

/** The text of a chat completion, whether the gateway streamed it or sent it whole. */
async function readCompletion(res: Response, model: string): Promise<{ text: string; usage: Usage | null }> {
  if (!res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = (await res.json().catch(() => ({}))) as Completion
    return { text: data.choices?.[0]?.message?.content ?? '', usage: data.usage ?? null }
  }
  let text = ''
  let usage: Usage | null = null
  await readSse<Completion>(res.body, (chunk) => {
    if (chunk.error) {
      const msg = typeof chunk.error === 'string' ? chunk.error : chunk.error.message
      throw new AppError('upstream', `AI Gateway (${model}) stopped mid-answer: ${msg ?? 'no details'}`)
    }
    text += chunk.choices?.[0]?.delta?.content ?? ''
    if (chunk.usage) usage = chunk.usage
  })
  return { text, usage }
}

/**
 * Read a streamed completion, handing each chunk to `take` as it arrives. `alive` is called
 * whenever bytes come in. Resolves to whether the stream said it was done, which a connection
 * that drops halfway doesn't.
 */
async function readSse<T>(body: ReadableStream, take: (chunk: T) => void, alive?: () => void): Promise<boolean> {
  let buffer = ''
  let done = false
  const line = (raw: string) => {
    if (!raw.startsWith('data:')) return
    const payload = raw.slice(5).trim()
    if (!payload) return
    if (payload === '[DONE]') {
      done = true
      return
    }
    let chunk: T
    try {
      chunk = JSON.parse(payload) as T
    } catch {
      return
    }
    take(chunk)
  }
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  try {
    for (;;) {
      const { value, done: end } = await reader.read()
      if (end) break
      alive?.()
      buffer += value
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const l of lines) line(l.trimEnd())
    }
    line(buffer.trimEnd())
  } finally {
    // Stopping early (a chunk carried an error) shouldn't leave the connection open.
    reader.cancel().catch(() => {})
  }
  return done
}

export const DEFAULT_DECISION_MODEL = 'typesafe-ai/jev'

export type DecisionQuestion =
  | { type: 'yesno'; ask: string }
  | { type: 'choice'; ask: string; choices: string[] | Record<string, string> }
  | { type: 'score'; ask: string; levels: string[] }

/**
 * Ask a decision model typed questions about some input. These models don't write:
 * they return a probability, a pick or a score per question, fast and for very little.
 */
export async function decide(
  workspaceId: string,
  opts: { model?: string; input: unknown; questions: Record<string, DecisionQuestion> },
): Promise<{ answers: Record<string, Record<string, unknown>>; model: string; tokens: number; spend: AiSpend }> {
  const s = await aiSettings(workspaceId)
  if (!s.key) {
    throw new AppError('invalid', 'AI is not set up for this workspace.', {
      hint: 'An admin adds a Vercel AI Gateway key in Settings → AI (or with the workspace_ai tool).',
    })
  }
  const names = Object.keys(opts.questions ?? {})
  if (!names.length || names.length > 20) throw invalid('ai.decide takes 1 to 20 questions, keyed by name.')
  const questions = names.map((name) => {
    const q = opts.questions[name]!
    if (!q || typeof q.ask !== 'string' || !q.ask.trim()) throw invalid(`Question "${name}" needs ask: what to decide.`)
    if (q.type === 'yesno') return { type: 'predicate', name, instructions: q.ask }
    if (q.type === 'choice') {
      const choices = Array.isArray(q.choices) ? q.choices.map((value) => ({ value: String(value) })) : Object.entries(q.choices ?? {}).map(([value, description]) => ({ value, description: String(description) }))
      if (choices.length < 2) throw invalid(`Question "${name}" needs at least two choices.`)
      return { type: 'choice', name, instructions: q.ask, choices }
    }
    if (q.type === 'score') {
      if (!Array.isArray(q.levels) || q.levels.length < 2) throw invalid(`Question "${name}" needs at least two levels, lowest first.`)
      return { type: 'score', name, instructions: q.ask, levels: q.levels.map((label) => ({ label: String(label) })) }
    }
    throw invalid(`Question "${name}" has an unknown type.`, 'Use yesno, choice or score.')
  })
  const model = opts.model || DEFAULT_DECISION_MODEL
  const res = await fetch(`${GATEWAY}/decisions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.key}`, 'Content-Type': 'application/json', 'X-Title': 'Brainspace flows' },
    body: JSON.stringify({ model, input: typeof opts.input === 'string' ? opts.input : JSON.stringify(opts.input, null, 2), questions }),
    signal: AbortSignal.timeout(60_000),
  })
  const data = (await res.json().catch(() => ({}))) as {
    answers?: ({ name?: string; type?: string } & Record<string, unknown>)[]
    usage?: Usage
    error?: { message?: string } | string
  }
  if (!res.ok || !Array.isArray(data.answers)) {
    const msg = typeof data.error === 'string' ? data.error : data.error?.message
    throw new AppError('upstream', `AI Gateway (${model}) returned HTTP ${res.status}: ${msg ?? 'no details'}`, {
      hint: res.status === 404 || res.status === 400 ? 'ai.decide needs a decision model, like typesafe-ai/jev. Models that write text can\'t answer it.' : undefined,
    })
  }
  const answers: Record<string, Record<string, unknown>> = {}
  data.answers.forEach((a, i) => {
    const { name, type: _type, ...rest } = a
    answers[name ?? names[i]!] = rest
  })
  const spend = await spent(model, countUsage(data.usage))
  return { answers, model, tokens: spend.tokens, spend }
}

/** Make an object schema strict the way OpenAI-style structured output wants it. */
export function strictSchema(schema: unknown): Record<string, unknown> {
  const walk = (s: any): any => {
    if (!s || typeof s !== 'object') return s
    if (Array.isArray(s)) return s.map(walk)
    const out: any = { ...s }
    if (out.type === 'object' && out.properties) {
      out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, walk(v)]))
      out.required = Object.keys(out.properties)
      out.additionalProperties = false
    }
    if (out.items) out.items = walk(out.items)
    for (const k of ['anyOf', 'oneOf', 'allOf']) if (out[k]) out[k] = walk(out[k])
    return out
  }
  const s = walk(schema)
  if (s?.type !== 'object') return { type: 'object', properties: { value: s }, required: ['value'], additionalProperties: false }
  return s
}

// Tool calling, for bots ---------------------------------------------------

export type ToolCall = { id: string; name: string; arguments: string }
export type ToolMessage =
  | { role: 'system' | 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string }
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
export type ToolImage = { mimeType: string; data: string; /** What to call it when telling the model which picture is which. */ name?: string }

/** Whether a model can be shown pictures, going by the gateway's model list. Unknown models count as no. */
export async function modelSeesImages(model: string) {
  const m = (await gatewayModels()).get(model)
  return !!m && (!!m.modalities?.input?.includes('image') || !!m.tags?.includes('vision'))
}

export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> }

type ToolTurn = TurnUsage & {
  text: string
  reasoning: string
  calls: ToolCall[]
  tokens: number
}
type ToolUsage = Usage
type ReasoningDetail = { type?: string; text?: string; summary?: string; index?: number }
type ToolAnswer = {
  content?: string | null
  /** What the model thought before answering, when it shows that. AI Gateway returns it unless the request excludes it. */
  reasoning?: string | null
  reasoning_details?: ReasoningDetail[]
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
}
type ToolCompletion = {
  choices?: { message?: ToolAnswer; delta?: ToolAnswer; finish_reason?: string | null }[]
  usage?: ToolUsage | null
  error?: { message?: string } | string
}

/** How long a turn may go without a byte from the gateway before it is given up on. */
const TURN_IDLE_MS = 3 * 60_000
/** Before a turn that failed on the gateway's side is sent once more. */
const TURN_RETRY_MS = 2_000

/** Errors that say the gateway or the connection failed, not the request. The same turn can be sent again. */
const sendAgain = new WeakSet<Error>()
const again = (message: string) => {
  const err = new AppError('upstream', message)
  sendAgain.add(err)
  return err
}

/** The readable part of a model's reasoning: some providers fill only the structured details. */
const detailText = (d: ReasoningDetail) => (d.type === 'reasoning.summary' ? d.summary : d.type === 'reasoning.text' ? d.text : '') ?? ''

const toolTurn = (m: { text: string; reasoning: string; details: string; calls: { id: string; name: string; arguments: string }[]; usage: ToolUsage | null | undefined }): ToolTurn => ({
  text: m.text,
  reasoning: (m.reasoning.trim() ? m.reasoning : m.details).trim(),
  calls: m.calls.filter((c) => c.name).map((c, i) => ({ id: c.id || `call_${i}`, name: c.name, arguments: c.arguments || '{}' })),
  ...countUsage(m.usage),
})

/**
 * Put a turn back together from its stream. Text and reasoning arrive in pieces. So does each
 * tool call: its id and name come first, then its arguments a fragment at a time, with `index`
 * saying which call a fragment belongs to.
 */
export async function readToolTurn(res: Response, model: string, alive?: () => void): Promise<ToolTurn> {
  if (!res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = (await res.json().catch(() => ({}))) as ToolCompletion
    const m = data.choices?.[0]?.message
    return toolTurn({
      text: m?.content ?? '',
      reasoning: typeof m?.reasoning === 'string' ? m.reasoning : '',
      details: (m?.reasoning_details ?? []).map(detailText).filter(Boolean).join('\n\n'),
      calls: (m?.tool_calls ?? []).map((c) => ({ id: c.id ?? '', name: c.function?.name ?? '', arguments: c.function?.arguments ?? '' })),
      usage: data.usage,
    })
  }
  let text = ''
  let reasoning = ''
  let details = ''
  let detailAt: number | undefined
  let usage: ToolUsage | undefined
  let finished = false
  const calls: { id: string; name: string; arguments: string }[] = []
  const byIndex = new Map<number, (typeof calls)[number]>()
  const done = await readSse<ToolCompletion>(
    res.body,
    (chunk) => {
      if (chunk.error) {
        const msg = typeof chunk.error === 'string' ? chunk.error : chunk.error.message
        throw again(`AI Gateway (${model}) stopped mid-answer: ${msg ?? 'no details'}`)
      }
      if (chunk.usage) usage = chunk.usage
      const choice = chunk.choices?.[0]
      if (!choice) return
      if (choice.finish_reason) finished = true
      const d = choice.delta
      if (!d) return
      text += d.content ?? ''
      if (typeof d.reasoning === 'string') reasoning += d.reasoning
      for (const r of d.reasoning_details ?? []) {
        const piece = detailText(r)
        if (!piece) continue
        // Pieces of one thought run together. A new index is a new thought.
        if (details && r.index !== detailAt) details += '\n\n'
        detailAt = r.index
        details += piece
      }
      for (const [i, t] of (d.tool_calls ?? []).entries()) {
        const index = t.index ?? i
        let call = byIndex.get(index)
        // A different id at the same index is another call, from a provider that doesn't number them.
        if (!call || (t.id && call.id && t.id !== call.id)) {
          call = { id: '', name: '', arguments: '' }
          byIndex.set(index, call)
          calls.push(call)
        }
        if (t.id) call.id = t.id
        call.name += t.function?.name ?? ''
        call.arguments += t.function?.arguments ?? ''
      }
    },
    alive,
  )
  // Half a turn isn't a turn: tool calls cut short would run with broken arguments.
  if (!done && !finished) throw again(`AI Gateway (${model}) closed the connection before the answer finished.`)
  return toolTurn({ text, reasoning, details, calls, usage })
}

/** Send one turn and read the answer. Any failure that isn't the request's own fault is marked as safe to send again. */
async function sendToolTurn(key: string, model: string, body: string): Promise<ToolTurn> {
  // Not a limit on the whole turn, which can run long: a limit on silence. Every chunk pushes it back.
  const ctl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => ctl.abort(), TURN_IDLE_MS)
  }
  alive()
  try {
    const res = await fetch(`${GATEWAY}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Brainspace bots' },
      body,
      signal: ctl.signal,
    })
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as ToolCompletion
      const msg = typeof data.error === 'string' ? data.error : data.error?.message
      const text = `AI Gateway (${model}) returned HTTP ${res.status}: ${msg ?? 'no details'}`
      // 5xx (524 is the gateway's own timeout) and 408 are the gateway's trouble. Anything else is ours to fix.
      if (res.status >= 500 || res.status === 408) throw again(text)
      throw new AppError('upstream', text, {
        hint: res.status === 404 || res.status === 400 ? 'Check the model id against the AI Gateway model list. The model has to support tool calling.' : res.status === 401 ? 'The workspace AI key was rejected. An admin can replace it in Settings → AI.' : undefined,
      })
    }
    return await readToolTurn(res, model, alive)
  } catch (err) {
    if (err instanceof AppError) throw err
    if (ctl.signal.aborted) throw again(`AI Gateway (${model}) sent nothing for ${TURN_IDLE_MS / 60_000} minutes.`)
    throw again(`AI Gateway (${model}) couldn't be reached: ${(err as Error)?.message ?? String(err)}`)
  } finally {
    clearTimeout(timer)
  }
}

/** One model turn that may ask for tools. The caller runs them and calls again. */
export async function chatTools(
  workspaceId: string,
  opts: { model?: string | null; messages: ToolMessage[]; tools: ToolSpec[]; maxTokens?: number },
): Promise<ToolTurn & { model: string; /** US dollars at the gateway's list price for the model. Null when it lists none. */ cost: number | null }> {
  const s = await aiSettings(workspaceId)
  if (!s.key) {
    throw new AppError('invalid', 'AI is not set up for this workspace.', {
      hint: 'An admin adds a Vercel AI Gateway key in Settings → AI (or with the workspace_ai tool).',
    })
  }
  const model = opts.model || s.model
  const body = JSON.stringify({
    model,
    messages: opts.messages,
    ...(opts.tools.length ? { tools: opts.tools.map((t) => ({ type: 'function', function: t })), tool_choice: 'auto' } : {}),
    ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
    // Streamed, because the gateway drops a connection that carries nothing for about two minutes
    // (HTTP 524), and a turn over a long run can take a model longer than that to answer in one piece.
    stream: true,
    stream_options: { include_usage: true },
    // Each turn of a bot run resends the run so far with a little more on the end. Cached, that prefix
    // costs a fraction of fresh input. Anthropic models need the cache markers the gateway adds here;
    // Google, OpenAI and DeepSeek cache by themselves.
    providerOptions: { gateway: { caching: 'auto' } },
  })
  const priced = async (turn: ToolTurn) => ({ ...turn, model, cost: (await spent(model, turn)).cost })
  try {
    return await priced(await sendToolTurn(s.key, model, body))
  } catch (err) {
    if (!(err instanceof Error) || !sendAgain.has(err)) throw err
    // A turn only asks: nothing has run yet, so sending it again repeats nothing.
    console.warn('[ai] sending the turn again', model, err.message)
    await new Promise((r) => setTimeout(r, TURN_RETRY_MS))
    return await priced(await sendToolTurn(s.key, model, body))
  }
}
