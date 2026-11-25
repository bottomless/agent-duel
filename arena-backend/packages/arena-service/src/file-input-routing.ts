function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Chat completions carries PDFs as `file` content parts, the Responses API as `input_file`. Images
// (`image_url`/`input_image`) route through a separate support filter and keep their reasoning pins.
const filePartTypes = new Set(["file", "input_file"])

function contentHasFile(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(contentHasFile)
  if (!record(value)) return false
  if (typeof value.type === "string" && filePartTypes.has(value.type)) return true
  // Tool results can carry media in nested content/output values, as in `request-budget.ts`.
  if (value.type !== "tool-result" && value.type !== "tool_result" && value.type !== "function_call_output") {
    return false
  }
  if (contentHasFile(value.content) || contentHasFile(value.output)) return true
  return record(value.output) && (contentHasFile(value.output.content) || contentHasFile(value.output.value))
}

function itemHasFile(item: unknown) {
  if (!record(item)) return false
  return contentHasFile(item.content) || (item.type === "function_call_output" && contentHasFile(item.output))
}

function withoutEncryptedDetails(message: unknown) {
  if (!record(message) || !Array.isArray(message.reasoning_details)) return message
  const details = message.reasoning_details.filter(
    (detail) => !(record(detail) && detail.type === "reasoning.encrypted"),
  )
  if (details.length === message.reasoning_details.length) return message
  const stripped = { ...message }
  if (details.length > 0) stripped.reasoning_details = details
  else delete stripped.reasoning_details
  return stripped
}

// A Responses reasoning item exists to carry its encrypted payload; without one it is dropped, the
// way `reasoning.ts` drops an envelope that does not open.
function keepsItem(item: unknown) {
  return !(record(item) && item.type === "reasoning" && typeof item.encrypted_content === "string")
}

/**
 * OpenRouter pins a request carrying encrypted reasoning payloads to the endpoint that produced
 * them, and that endpoint may not accept file input: the pin then fails routing with a 404 while
 * file-capable endpoints sit unused. A request with file parts therefore drops the restored
 * encrypted payloads on the way out. Stored history keeps its sealed envelopes, so a later call
 * without file parts pins again. Plaintext reasoning stays; it does not pin.
 */
export function fileInputRouting(body: Record<string, unknown>) {
  const items = [
    ...(Array.isArray(body.messages) ? body.messages : []),
    ...(Array.isArray(body.input) ? body.input : []),
  ]
  if (!items.some(itemHasFile)) return body
  const routed = { ...body }
  if (Array.isArray(body.messages)) routed.messages = body.messages.map(withoutEncryptedDetails)
  if (Array.isArray(body.input)) routed.input = body.input.filter(keepsItem)
  return routed
}
