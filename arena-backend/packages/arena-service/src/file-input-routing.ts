import type { ArenaCollection, ArenaDb } from "./collection"
import { inspectionFailedError } from "./request-error"
import type { RequestEndpoint } from "./request-budget"
import { CALIBRATION_TTL_MS, documentID, type CalibrationKey } from "./request-calibration"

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

/** Whether a request carries a file part (a PDF or other document) anywhere in its history. */
export function hasFileInput(body: Record<string, unknown>) {
  return itemsHaveFile(body.messages) || itemsHaveFile(body.input)
}

/**
 * The request without its restored encrypted reasoning payloads, or undefined when it has none.
 * Plaintext reasoning stays; it does not pin routing. The input body is never rewritten.
 */
export function withoutEncryptedReasoning(body: Record<string, unknown>) {
  const stripped = { ...body }
  if (Array.isArray(body.messages)) stripped.messages = body.messages.map(withoutEncryptedDetails)
  if (Array.isArray(body.input)) stripped.input = body.input.filter(keepsItem)
  const messagesChanged =
    Array.isArray(body.messages) &&
    (stripped.messages as unknown[]).some((message, index) => message !== (body.messages as unknown[])[index])
  const inputChanged = Array.isArray(body.input) && (stripped.input as unknown[]).length !== body.input.length
  return messagesChanged || inputChanged ? stripped : undefined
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

/** The request with OpenRouter's file parser set to OCR, or undefined when that cannot apply. */
export function withPdfOcr(request: Record<string, unknown>, endpoint: RequestEndpoint) {
  const hasPdf =
    endpoint === "chat"
      ? itemsHaveFile(request.messages, (part) => part.type === "file" && isPdf(part.file))
      : itemsHaveFile(request.input, (part) => part.type === "input_file" && isPdf(part))
  if (!hasPdf) return undefined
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

/** The body of OpenRouter's pre-generation file-input 404, or undefined for any other response. */
async function fileInputRefusal(response: Response) {
  if (response.status !== 404 || response.headers.get("content-type")?.includes("text/event-stream")) return undefined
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
  return refusal
}

/**
 * What a side's request needs once OpenRouter refused its file input:
 * - `without-reasoning`: encrypted reasoning pins a request to the endpoint that produced it, and that
 *   endpoint may take no files. Without the payloads (and the Gemini signer pin they set), any
 *   endpoint the policy allows can take the request.
 * - `ocr`: no allowed endpoint takes the file, so OpenRouter's file parser reads the PDF with OCR.
 */
export type FileInputStep = "without-reasoning" | "ocr"

/**
 * The next step for a request OpenRouter refused with the file-input 404, or undefined. `unpinned`
 * replaces the request's provider routing with the assignment's own policy.
 */
export async function fileInputRetry(
  request: Record<string, unknown>,
  endpoint: RequestEndpoint,
  response: Response,
  unpinned: (request: Record<string, unknown>) => Record<string, unknown>,
): Promise<{ request: Record<string, unknown>; refusal: string; step: FileInputStep } | undefined> {
  if (!hasFileInput(request)) return undefined
  const refusal = await fileInputRefusal(response)
  if (refusal === undefined) return undefined
  const stripped = withoutEncryptedReasoning(request)
  if (stripped) return { request: unpinned(stripped), refusal, step: "without-reasoning" }
  const ocr = withPdfOcr(request, endpoint)
  return ocr ? { request: ocr, refusal, step: "ocr" } : undefined
}

// One small record per side that hit a file-input refusal, so its later calls skip the refused
// attempt (and, for OCR, the second refused attempt). It expires with the side's calibration; a
// TTL index on `expiresAt`, if the control plane adds one, only cleans up old records.
type FileInputStepDocument = CalibrationKey & {
  readonly _id: string
  readonly step: FileInputStep
  readonly updatedAt: Date
  readonly expiresAt: Date
}

function stepCollection(db: ArenaDb): ArenaCollection<FileInputStepDocument> {
  return db.collection<FileInputStepDocument>("arenaFileInputSteps")
}

export async function readFileInputStep(db: ArenaDb, key: CalibrationKey, now = new Date()) {
  const document = await stepCollection(db).findOne({ _id: documentID(key) })
  if (!document || document.expiresAt.getTime() <= now.getTime()) return undefined
  return document.step === "without-reasoning" || document.step === "ocr" ? document.step : undefined
}

export async function recordFileInputStep(db: ArenaDb, key: CalibrationKey, step: FileInputStep, at = new Date()) {
  const id = documentID(key)
  await stepCollection(db).replaceOne(
    { _id: id },
    { _id: id, ...key, step, updatedAt: at, expiresAt: new Date(at.getTime() + CALIBRATION_TTL_MS) },
    { upsert: true },
  )
}
