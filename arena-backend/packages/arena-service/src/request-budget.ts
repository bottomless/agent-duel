import type { ModelLimits } from "./pool"

/** Provider neutral allowance for each image or file part after its encoded bytes are removed. */
export const MEDIA_TOKEN_ALLOWANCE = 4_000

export type RequestEndpoint = "chat" | "responses"

/** The engine sends this header on a step it can summarize first; every hop forwards only `auto`. */
export const COMPACTION_HEADER = "x-arena-compaction"
export const COMPACTION_OFFER = "auto"

const MEDIA_TYPES = new Set([
  "file",
  "image",
  "image_url",
  "input_file",
  "input_image",
  "file-data",
  "file-url",
  "image-data",
  "image-url",
  "media",
])

const MEDIA_FIELDS = new Set(["data", "file_data", "file_url", "image", "image_url", "url"])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stripMediaBytes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripMediaBytes)
  if (!record(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !MEDIA_FIELDS.has(key))
      .map(([key, item]) => [key, stripMediaBytes(item)]),
  )
}

function stripMediaPart(value: unknown, state: { count: number }): unknown {
  if (Array.isArray(value)) return value.map((item) => stripMediaPart(item, state))
  if (!record(value)) return value
  const type = typeof value.type === "string" ? value.type : undefined
  if (type === undefined || !MEDIA_TYPES.has(type)) return value
  state.count++
  return stripMediaBytes(value)
}

function stripContent(value: unknown, state: { count: number }): unknown {
  if (Array.isArray(value)) return value.map((item) => stripContent(item, state))
  if (!record(value)) return value
  const type = typeof value.type === "string" ? value.type : undefined
  if (type !== undefined && MEDIA_TYPES.has(type)) return stripMediaPart(value, state)

  // Tool results can carry media in nested content/output values. Only these known content
  // containers are traversed; tool definitions and JSON schemas stay byte-for-byte represented.
  if (type === "tool-result" || type === "tool_result" || type === "function_call_output") {
    const result = { ...value }
    if ("content" in result) result.content = stripContent(result.content, state)
    if (Array.isArray(result.output)) result.output = stripContent(result.output, state)
    if (record(result.output) && "content" in result.output) {
      result.output = { ...result.output, content: stripContent(result.output.content, state) }
    }
    if (record(result.output) && Array.isArray(result.output.value)) {
      result.output = { ...result.output, value: stripContent(result.output.value, state) }
    }
    return result
  }
  return value
}

function stripRequestMedia(value: unknown, state: { count: number }): unknown {
  if (!record(value)) return value
  const result = { ...value }
  if (Array.isArray(result.messages)) {
    result.messages = result.messages.map((message) => {
      if (!record(message) || !("content" in message)) return message
      return { ...message, content: stripContent(message.content, state) }
    })
  }
  if (Array.isArray(result.input)) {
    result.input = result.input.map((item) => {
      if (record(item) && (item.type === "message" || typeof item.role === "string")) {
        return { ...item, content: stripContent(item.content, state) }
      }
      return stripContent(item, state)
    })
  }
  return result
}

/**
 * Estimates the full outgoing request while excluding encoded media bytes. A request without media
 * is estimated from `serialized`, the body that is sent, instead of being serialized a second time.
 */
export function estimateRequest(input: unknown, serialized?: string) {
  const state = { count: 0 }
  const withoutMedia = stripRequestMedia(input, state)
  const text = state.count === 0 && serialized !== undefined ? serialized : JSON.stringify(withoutMedia)
  return Math.max(0, Math.round(text.length / 4)) + state.count * MEDIA_TOKEN_ALLOWANCE
}

function numeric(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function outputKeys(endpoint: RequestEndpoint) {
  return endpoint === "responses" ? ["max_output_tokens"] : ["max_completion_tokens", "max_tokens"]
}

/** Make a missing output field explicit so the provider cannot choose a larger default. */
export function withOutputLimit(input: Record<string, unknown>, endpoint: RequestEndpoint, output: number) {
  const request = { ...input }
  if (endpoint === "responses") {
    request.max_output_tokens = output
  } else {
    const hasCompletion = "max_completion_tokens" in request
    const hasLegacy = "max_tokens" in request
    if (hasCompletion) request.max_completion_tokens = output
    if (hasLegacy) request.max_tokens = output
    if (!hasCompletion && !hasLegacy) request.max_tokens = output
  }
  return request
}

export function requestedOutput(input: Record<string, unknown>, endpoint: RequestEndpoint, maximum: number) {
  const keys = outputKeys(endpoint)
  const requested = keys.map((key) => numeric(input[key])).filter((value): value is number => value !== undefined)
  return requested.length > 0 ? Math.min(maximum, Math.max(...requested)) : maximum
}

/** Apply the private output cap and estimate the request from its outgoing body. */
export function prepareRequest(
  input: Record<string, unknown>,
  endpoint: RequestEndpoint,
  limits: Pick<ModelLimits, "output">,
) {
  const output = requestedOutput(input, endpoint, limits.output)
  const request = withOutputLimit(input, endpoint, output)
  const body = JSON.stringify(request)
  const estimated = estimateRequest(request, body)
  return {
    request,
    body,
    output,
    input: estimated,
    estimate: estimated + output,
  }
}
