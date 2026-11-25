import { inspectionFailedError } from "./request-error"
import type { RequestEndpoint } from "./request-budget"

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Chat completions carries PDFs as `file` content parts, the Responses API as `input_file`. Images
// (`image_url`/`input_image`) route through a separate support filter and keep their reasoning pins.
const filePartTypes = new Set(["file", "input_file"])
type FileFilter = (part: Record<string, unknown>) => boolean

function contentHasFile(value: unknown, accepts?: FileFilter): boolean {
  if (Array.isArray(value)) return value.some((part) => contentHasFile(part, accepts))
  if (!record(value)) return false
  if (typeof value.type === "string" && filePartTypes.has(value.type)) return !accepts || accepts(value)
  // Tool results can carry media in nested content/output values, as in `request-budget.ts`.
  if (value.type !== "tool-result" && value.type !== "tool_result" && value.type !== "function_call_output") {
    return false
  }
  if (contentHasFile(value.content, accepts) || contentHasFile(value.output, accepts)) return true
  return (
    record(value.output) &&
    (contentHasFile(value.output.content, accepts) || contentHasFile(value.output.value, accepts))
  )
}

function itemsHaveFile(items: unknown, accepts?: FileFilter) {
  return (
    Array.isArray(items) &&
    items.some((item: unknown) => {
      if (!record(item)) return false
      return (
        contentHasFile(item.content, accepts) ||
        (item.type === "function_call_output" && contentHasFile(item.output, accepts))
      )
    })
  )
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
  if (!itemsHaveFile(body.messages) && !itemsHaveFile(body.input)) return body
  const routed = { ...body }
  if (Array.isArray(body.messages)) routed.messages = body.messages.map(withoutEncryptedDetails)
  if (Array.isArray(body.input)) routed.input = body.input.filter(keepsItem)
  return routed
}

function isPdf(file: unknown) {
  if (!record(file)) return false
  const source = file.file_data ?? file.file_url
  if (typeof source !== "string" || !source) return false
  if (/^data:/i.test(source)) return /^data:application\/pdf[;,]/i.test(source)
  if (typeof file.filename === "string" && /\.pdf$/i.test(file.filename)) return true
  return /^https?:\/\/[^/?#]+\/[^?#]*\.pdf(?:[?#]|$)/i.test(source)
}

const OCR_ENGINE = "mistral-ocr"
const CONTENT_REFUSALS = new Set<unknown>(["content_filter", "content_policy_violation", "refusal"])

function withPdfOcr(request: Record<string, unknown>) {
  const { plugins = [] } = request
  if (!Array.isArray(plugins)) return undefined
  const parsers = plugins.filter(
    (plugin: unknown): plugin is Record<string, unknown> => record(plugin) && plugin.id === "file-parser",
  )
  if (parsers.length > 1) return undefined
  const parser = parsers[0]
  const pdf = record(parser?.pdf) ? parser.pdf : {}
  if (parser?.enabled === false || pdf.engine === OCR_ENGINE) return undefined
  const ocr = { ...parser, id: "file-parser", pdf: { ...pdf, engine: OCR_ENGINE } }
  return {
    ...request,
    plugins: parser ? plugins.map((plugin) => (plugin === parser ? ocr : plugin)) : [...plugins, ocr],
  }
}

/** Retry only the router's pre-generation file-input 404, never a refusal inside model output. */
export async function pdfOcrRetry(request: Record<string, unknown>, endpoint: RequestEndpoint, response: Response) {
  if (response.status !== 404 || response.headers.get("content-type")?.includes("text/event-stream")) return undefined
  const hasPdf =
    endpoint === "chat"
      ? itemsHaveFile(request.messages, (part) => part.type === "file" && isPdf(part.file))
      : itemsHaveFile(request.input, (part) => part.type === "input_file" && isPdf(part))
  if (!hasPdf) return undefined
  const ocr = withPdfOcr(request)
  if (!ocr) return undefined

  const refusal = await response
    .clone()
    .text()
    .catch(() => undefined)
  if (refusal === undefined) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(refusal)
  } catch {
    return undefined
  }
  if (!record(payload) || !record(payload.error) || payload.error.code !== 404) return undefined
  const { message } = payload.error
  if (
    message !== "No endpoints found that support file input" &&
    message !== "No endpoints found that support file input."
  ) {
    return undefined
  }
  const errorTypes = [payload.error.type, payload.error.error_type, payload.error_type]
  if (errorTypes.some((type) => CONTENT_REFUSALS.has(type)) || inspectionFailedError(payload)) return undefined
  if ("choices" in payload || "output" in payload || "response" in payload) return undefined
  return { request: ocr, refusal }
}
