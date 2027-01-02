export type ModelProfile = {
  readonly displayName: string
  readonly slug: string
  readonly canonicalSlug: string
  readonly contextWindow: number
  /** Model ceiling at the draw. The providers eligible for each attempt can narrow it further. */
  readonly maxCompletionTokens?: number
  /** Private endpoint limits. These are never part of a public assignment response. */
  readonly limits?: {
    readonly context?: number
    readonly output?: number
    /** Input tokens at which a compactable request is answered with the compaction signal. */
    readonly compactAt?: number
  }
  /** Sent to OpenRouter as `provider`. */
  readonly routing: Readonly<Record<string, unknown>>
  /**
   * Why `routing.only` lists each host, in OpenRouter's provider slugs. A hosted assignment stores
   * this with the model so a call's `admittedBy` follows the policy of its draw. Never public.
   */
  readonly endpointPolicy?: {
    readonly firstParty: ReadonlyArray<string>
    readonly trustedHosts: ReadonlyArray<string>
    readonly approved: ReadonlyArray<string>
  }
  /** Null enables reasoning without an effort level for models that do not expose one. */
  readonly reasoningEffort?: "high" | "xhigh" | null
  /**
   * Asks each chat call for token logprobs with this many alternatives (0–20), kept only in the
   * generation capture for research. Under `require_parameters` it also narrows routing to the
   * endpoints that return them. Providers return them for visible text only, not for reasoning or
   * tool calls.
   */
  readonly topLogprobs?: number
}

/** OpenRouter's ceiling for `top_logprobs`. */
export const MAX_TOP_LOGPROBS = 20

// Match Core's session/model-request.ts. Only the service sees the model behind an assignment.
export const MAX_MODEL_OUTPUT_LIMIT = 256_000
export const DEFAULT_MODEL_OUTPUT_LIMIT = 32_000
/** The savings level every large window compacts at, in measured input tokens. */
export const DEFAULT_COMPACT_AT = 272_000
// Below the savings level a window compacts at this share of its input room. The rest absorbs the
// error of the calibrated estimate; a provider refusal still compacts when it is not enough.
const COMPACT_SHARE = 0.85

export type ModelLimits = {
  readonly context: number
  readonly output: number
  readonly compactAt: number
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

/**
 * Reserve room for a reply without making long-output models compact short histories. For a small
 * endpoint, the system prompt and tools alone take about 15k, so reserving half of a 64k window
 * would leave almost no room for history.
 */
export function modelLimits(
  profile: Pick<ModelProfile, "contextWindow" | "maxCompletionTokens" | "limits">,
): ModelLimits {
  const advertisedContext = profile.contextWindow
  if (!positiveInteger(advertisedContext)) throw new Error("Arena model context limit is invalid")
  const context = profile.limits?.context ?? advertisedContext
  if (!positiveInteger(context)) throw new Error("Arena model context limit is invalid")
  if (context > advertisedContext) throw new Error("Arena model context limit is invalid")
  const endpoint = profile.limits?.output
  const fallback = endpoint ?? Math.min(DEFAULT_MODEL_OUTPUT_LIMIT, Math.max(1, Math.floor(context / 4)))
  if (!positiveInteger(fallback) || fallback >= context) throw new Error("Arena model output limit is invalid")
  const advertisedOutput = positiveInteger(profile.maxCompletionTokens) ? profile.maxCompletionTokens : fallback
  const output = Math.min(advertisedOutput, endpoint ?? context, MAX_MODEL_OUTPUT_LIMIT)
  const reserve = Math.min(fallback, output)
  const compactAt =
    profile.limits?.compactAt ?? Math.min(DEFAULT_COMPACT_AT, Math.floor((context - reserve) * COMPACT_SHARE))
  if (!positiveInteger(compactAt) || compactAt > context - reserve) {
    throw new Error("Arena model compaction level is invalid")
  }
  return { context, output, compactAt }
}

export type ModelPool = readonly ModelProfile[]

type CatalogModel = {
  readonly id?: unknown
  readonly canonical_slug?: unknown
  readonly context_length?: unknown
  readonly top_provider?: { readonly max_completion_tokens?: unknown }
  readonly architecture?: { readonly input_modalities?: unknown; readonly output_modalities?: unknown }
  readonly supported_parameters?: unknown
  readonly reasoning?: { readonly supported_efforts?: unknown }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function strings(value: unknown) {
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [])
}

export type CatalogOutputs = ReadonlyMap<string, number>

export function validateCatalog(pool: ModelPool, value: unknown): CatalogOutputs {
  if (!record(value) || !Array.isArray(value.data)) throw new Error("OpenRouter returned an invalid model catalog")
  const catalog = value.data.filter(record) as CatalogModel[]
  const outputsBySlug = new Map<string, number>()
  for (const profile of pool) {
    modelLimits(profile)
    // OpenRouter also lists :batch and :tee under the same canonical slug, with different limits.
    const model = catalog.find((item) => {
      if (typeof item.id === "string" && item.id.includes(":") && item.id !== profile.slug) return false
      return (
        item.canonical_slug === profile.canonicalSlug ||
        (profile.canonicalSlug === profile.slug && item.id === profile.slug)
      )
    })
    if (!model) {
      throw new Error(`Arena contestant is unavailable: ${profile.displayName}`)
    }
    const maximum = model.top_provider?.max_completion_tokens
    // The catalog can report a wrong low cap: on 23 Dec 2026 it listed 4096 for a DeepSeek model whose
    // endpoints allow 131072+, and its reasoning spent all of that twice, so Core failed the side.
    // Save the maximum instead, so that each call reads the real limit from the endpoints
    // (`endpoint-output.ts`), which falls back to the default. `limits.output` can still lower it.
    if (positiveInteger(maximum)) {
      const low = maximum < DEFAULT_MODEL_OUTPUT_LIMIT
      if (low) {
        console.warn("[arena-service] Ignoring a catalog output limit below the default", profile.canonicalSlug, maximum)
      }
      outputsBySlug.set(profile.canonicalSlug, low ? MAX_MODEL_OUTPUT_LIMIT : maximum)
    }
    const parameters = strings(model.supported_parameters)
    const inputs = strings(model.architecture?.input_modalities)
    const outputs = strings(model.architecture?.output_modalities)
    const efforts = strings(model.reasoning?.supported_efforts)
    if (model.context_length !== profile.contextWindow) {
      throw new Error(`Arena contestant context window drifted: ${profile.displayName}`)
    }
    if (!inputs.has("text") || !outputs.has("text") || !parameters.has("tools") || !parameters.has("tool_choice")) {
      throw new Error(`Arena contestant is missing required text or tool capabilities: ${profile.displayName}`)
    }
    // Every contestant is offered the same image attachments. One that cannot read them would lose
    // the battle to its input, and refusing the send only for that draw would reveal the model.
    if (!inputs.has("image")) {
      throw new Error(`Arena contestant cannot read images: ${profile.displayName}`)
    }
    const effort = profile.reasoningEffort === undefined ? "high" : profile.reasoningEffort
    if (
      !parameters.has("reasoning") ||
      (effort !== null && (!parameters.has("reasoning_effort") || !efforts.has(effort)))
    ) {
      throw new Error(`Arena contestant does not support ${effort ?? "enabled"} reasoning: ${profile.displayName}`)
    }
    if (profile.topLogprobs !== undefined) {
      if (
        !Number.isSafeInteger(profile.topLogprobs) ||
        profile.topLogprobs < 0 ||
        profile.topLogprobs > MAX_TOP_LOGPROBS
      ) {
        throw new Error(`Arena contestant logprob count is invalid: ${profile.displayName}`)
      }
      // Under `require_parameters` a model without them would find no endpoint, and only its draws would fail.
      if (!parameters.has("logprobs") || !parameters.has("top_logprobs")) {
        throw new Error(`Arena contestant does not return logprobs: ${profile.displayName}`)
      }
    }
  }
  return outputsBySlug
}

/** Checks the pool against the models this API key can reach, which honours the key's own account settings. */
export async function validateOpenRouter(
  pool: ModelPool,
  apiKey: string,
  execute: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
) {
  const response = await execute("https://openrouter.ai/api/v1/models/user", {
    headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
  })
  if (!response.ok) throw new Error(`OpenRouter model catalog request failed with status ${response.status}`)
  return validateCatalog(pool, await response.json())
}

function index(random: () => number, length: number) {
  const value = random()
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new Error("Arena assignment randomness must return a finite value in [0, 1)")
  }
  return Math.floor(value * length)
}

export function samplePair(pool: ModelPool, random: () => number = Math.random): readonly [ModelProfile, ModelProfile] {
  const first = index(random, pool.length)
  const second = index(random, pool.length - 1)
  const a = pool[first]
  const b = pool[second >= first ? second + 1 : second]
  if (!a || !b) throw new Error("Arena model pool could not produce a pair")
  return [a, b]
}

export function sampleOne(pool: ModelPool, random: () => number = Math.random) {
  const selected = pool[index(random, pool.length)]
  if (!selected) throw new Error("Arena model pool could not produce a contestant")
  return selected
}
