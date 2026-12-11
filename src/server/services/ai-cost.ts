/**
 * What a model turn costs, worked out from the prices AI Gateway lists for the model
 * (GET /v1/models, `pricing`). Every price there is US dollars per token, as a string.
 */

type Tier = { cost?: string; min?: number; max?: number }

/** The part of a model's `pricing` that applies to text in and text out. */
export type ModelPricing = {
  input?: string
  output?: string
  input_cache_read?: string
  input_cache_write?: string
  input_tiers?: Tier[]
  output_tiers?: Tier[]
  input_cache_read_tiers?: Tier[]
  input_cache_write_tiers?: Tier[]
}

/** The token counts of one turn, as an OpenAI-style `usage` reports them. */
export type TurnUsage = {
  /** Everything sent, cached or not. */
  inputTokens: number
  /** Everything written back, reasoning included. */
  outputTokens: number
  /** Of the input, what the provider read from its prompt cache. */
  cachedTokens: number
  /** Of the input, what the provider wrote to its prompt cache. */
  cacheWriteTokens: number
}

const num = (v: unknown) => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/**
 * The price per token of one kind. Models with a long-context price list it as tiers by
 * prompt size, and a prompt over the line pays the higher price for the whole request.
 */
function rate(p: ModelPricing, kind: 'input' | 'output' | 'input_cache_read' | 'input_cache_write', promptTokens: number) {
  const tier = p[`${kind}_tiers`]?.find((t) => promptTokens >= (t.min ?? 0) && (t.max === undefined || promptTokens < t.max))
  return num(tier?.cost) ?? num(p[kind])
}

/**
 * The cost of a turn in US dollars at the model's list price, or null when the gateway
 * lists no price for it. This is the base price: a provider that charges more in one
 * region, or a fast or priority tier, isn't known from here.
 */
export function turnCost(p: ModelPricing | null | undefined, u: TurnUsage): number | null {
  if (!p) return null
  const input = rate(p, 'input', u.inputTokens)
  const output = rate(p, 'output', u.inputTokens)
  if (input === undefined || output === undefined) return null
  const cached = Math.min(u.cachedTokens, u.inputTokens)
  const written = Math.min(u.cacheWriteTokens, u.inputTokens - cached)
  const fresh = u.inputTokens - cached - written
  return (
    fresh * input +
    // A model with no cache price charges cached input like any other.
    cached * (rate(p, 'input_cache_read', u.inputTokens) ?? input) +
    written * (rate(p, 'input_cache_write', u.inputTokens) ?? input) +
    u.outputTokens * output
  )
}
