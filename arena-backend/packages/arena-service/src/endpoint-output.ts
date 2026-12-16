import { z } from "zod"
import type { Fetch } from "./context"
import { routable } from "./endpoint-label"
import { DEFAULT_MODEL_OUTPUT_LIMIT, modelLimits, type ModelProfile } from "./pool"

const CACHE_TTL_MS = 15 * 60_000
const READ_TIMEOUT_MS = 2_000

const endpoint = z.object({
  tag: z.string().min(1),
  quantization: z
    .string()
    .nullish()
    .transform((value) => value ?? "unknown"),
  pricing: z.object({ prompt: z.string(), completion: z.string() }),
  supported_parameters: z.array(z.string()),
  max_completion_tokens: z.number().int().positive().nullish(),
})
const catalog = z.object({ data: z.object({ endpoints: z.array(endpoint).min(1) }) })
type Endpoint = z.infer<typeof endpoint>

// Prices in the endpoint list are per token. The profile's ceilings are per million tokens.
function exceedsPrice(price: string, ceiling: unknown) {
  return typeof ceiling === "number" && Number(price) * 1_000_000 > ceiling + 1e-9
}

function eligible(routing: ModelProfile["routing"], candidate: Endpoint, required: readonly string[]) {
  if (!routable(routing, candidate)) return false
  const price = routing.max_price
  if (price && typeof price === "object") {
    if ("prompt" in price && exceedsPrice(candidate.pricing.prompt, price.prompt)) return false
    if ("completion" in price && exceedsPrice(candidate.pricing.completion, price.completion)) return false
  }
  return !routing.require_parameters || required.every((key) => candidate.supported_parameters.includes(key))
}

async function readEndpoints(slug: string, execute: Fetch) {
  const response = await execute(`https://openrouter.ai/api/v1/models/${slug}/endpoints`, {
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`OpenRouter endpoint catalog returned ${response.status}`)
  return catalog.parse(await response.json()).data.endpoints
}

// A successful high-budget request can still have silently excluded a cheaper or faster route.
// Cache only the catalog. Signatures and retries change the allowed routes within one assignment.
export function endpointOutputReader(execute: Fetch, now: () => Date) {
  const cache = new Map<string, { expiresAt: number; endpoints: Promise<Endpoint[]> }>()
  function lookup(slug: string) {
    const time = now().getTime()
    const cached = cache.get(slug)
    if (cached && cached.expiresAt > time) return cached.endpoints
    const endpoints = readEndpoints(slug, execute).catch(() => {
      cache.delete(slug)
      console.warn("[arena-service] Endpoint output limits unavailable, keeping the previous budget", slug)
      return []
    })
    cache.set(slug, { expiresAt: time + CACHE_TTL_MS, endpoints })
    return endpoints
  }

  return async (model: ModelProfile, requested: number, attempt: Record<string, unknown>) => {
    const previous = modelLimits({ contextWindow: model.contextWindow, limits: model.limits })
    const baseline = Math.min(DEFAULT_MODEL_OUTPUT_LIMIT, previous.output)
    const maximum = Math.min(requested, model.limits?.output ?? requested)
    if (maximum <= baseline) return maximum
    const candidates = await lookup(model.slug)
    // Summaries can omit tools, and logprobs are only requested over chat.
    const required = ["max_tokens", "reasoning"]
    if (model.reasoningEffort !== null) required.push("reasoning_effort")
    if (Array.isArray(attempt.tools) && attempt.tools.length) required.push("tools")
    if (attempt.tool_choice !== undefined) required.push("tool_choice")
    if (attempt.logprobs === true) required.push("logprobs", "top_logprobs")
    // A smaller endpoint was already excluded. An unreported limit may have worked at the old budget.
    const limits = candidates
      .filter((item) => eligible(model.routing, item, required))
      .map((item) => item.max_completion_tokens ?? baseline)
      .filter((limit) => limit >= baseline)
    return limits.length ? Math.min(maximum, ...limits) : baseline
  }
}
