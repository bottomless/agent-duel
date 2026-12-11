const TESTED_MODELS = new Set(["google/gemini-4-carbon", "google/gemini-4-carbon-20261110"])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const PREFILL_REFUSAL =
  "This Gemini model does not support assistant prefill: the last message must be a user or tool message, not an assistant message. Upstream error:"

/** Retry only request shapes Carbon on AI Studio has explicitly refused. */
export async function geminiRequestRetry(request: Record<string, unknown>, response: Response) {
  if (typeof request.model !== "string" || !TESTED_MODELS.has(request.model)) return undefined
  if (response.status !== 400 || !Array.isArray(request.messages)) return undefined
  const refusal = await response
    .clone()
    .text()
    .catch(() => undefined)
  if (refusal === undefined) return undefined
  const payload = json(refusal)
  if (!record(payload) || !record(payload.error) || payload.error.code !== 400) return undefined
  const metadata = payload.error.metadata
  if (!record(metadata) || metadata.provider_name !== "Google AI Studio" || typeof metadata.raw !== "string") {
    return undefined
  }
  const raw = json(metadata.raw.startsWith(PREFILL_REFUSAL) ? metadata.raw.slice(PREFILL_REFUSAL.length) : metadata.raw)
  if (!record(raw) || !record(raw.error)) return undefined
  const error = raw.error
  if (error.code !== 400 || error.status !== "INVALID_ARGUMENT") return undefined
  if (error.message === "Requests ending with a model turn are not supported.") {
    const last = request.messages.at(-1)
    if (!record(last) || last.role !== "assistant" || typeof last.content !== "string" || !last.content.trim()) {
      return undefined
    }
    if (
      last.function_call != null ||
      (last.tool_calls != null && (!Array.isArray(last.tool_calls) || last.tool_calls.length > 0))
    ) {
      return undefined
    }
    // Preserve the prior answer and signed reasoning. Only the outbound retry gets a continuation.
    return {
      request: {
        ...request,
        messages: [...request.messages, { role: "user", content: "Continue the previous response." }],
      },
      refusal,
    }
  }
  if (error.message !== "Request contains an invalid argument.") return undefined

  const messages: unknown[] = [...request.messages]
  let changed = false
  // Only the pending tool-result batch changes. Earlier history and signed assistant calls stay intact.
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!record(message) || message.role !== "tool") break
    const content = message.content
    // JSON values, image/content blocks, and empty outputs retain their original representation.
    if (typeof content !== "string" || !content.trim() || json(content) !== undefined) continue
    messages[index] = { ...message, content: JSON.stringify({ output: content }) }
    changed = true
  }
  if (!changed) return undefined
  return { request: { ...request, messages }, refusal }
}
