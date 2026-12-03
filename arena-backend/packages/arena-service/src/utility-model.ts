import type { ArenaContext } from "./context"

// Comparison reports and metadata use these fast defaults. Interactive summarizer chat overrides
// them with high reasoning, including on fallback. Each entry
// pins one provider, because the reasoning setting is tuned per provider: Baseten ignores
// `effort: low` and reasons for thousands of tokens, so DeepSeek runs with reasoning off.
export const utilityModels = [
  {
    id: "qwen/qwen3.8-27b",
    provider: "cerebras",
    reasoning: { effort: "low" },
    routing: { order: ["cerebras"], allow_fallbacks: false, require_parameters: true },
  },
  {
    id: "deepseek/deepseek-v4.1-flash-1017",
    provider: "baseten",
    reasoning: { enabled: false },
    routing: { order: ["baseten"], allow_fallbacks: false, require_parameters: true },
  },
] as const

/**
 * Sends one chat completion to the first utility model that accepts it. Any failure status or
 * network error moves on to the next model; the last model's answer is returned as it is. A
 * response that has started streaming is never retried.
 */
export async function requestUtilityModel(
  context: Pick<ArenaContext, "fetch">,
  input: {
    readonly headers: Record<string, string>
    readonly body: Record<string, unknown>
    readonly signal: AbortSignal
    readonly reasoning?: { readonly effort: "high" }
  },
) {
  for (const [index, model] of utilityModels.entries()) {
    const last = index === utilityModels.length - 1
    const reasoning = input.reasoning ?? model.reasoning
    try {
      const response = await context.fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: input.headers,
        body: JSON.stringify({
          model: model.id,
          ...input.body,
          reasoning,
          provider: model.routing,
        }),
        signal: input.signal,
      })
      if (response.ok || last) {
        const headers = new Headers(response.headers)
        headers.set("x-arena-utility-model", model.id)
        headers.set("x-arena-utility-provider", model.provider)
        headers.set("x-arena-utility-reasoning-effort", "effort" in reasoning ? reasoning.effort : "none")
        return new Response(response.body, { status: response.status, headers })
      }
      await response.body?.cancel().catch(() => undefined)
      console.error(`[arena-service] Utility model ${model.id} failed with status ${response.status}`)
    } catch (error) {
      if (last || input.signal.aborted) throw error
      console.error(`[arena-service] Utility model ${model.id} failed`)
    }
  }
  throw new Error("No utility model is configured")
}
