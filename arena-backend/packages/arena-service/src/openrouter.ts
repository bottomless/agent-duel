import { createHash, createHmac, randomUUID } from "crypto"
import { recordAssignmentGenerationMetrics, reserveRoutingAssignment, type SingleAgentModelSize } from "./assignments"
import type { ArenaDb } from "./collection"
import { authorize, type ArenaContext, type Fetch } from "./context"
import { KEEP_ALIVE_HEADER, keepAliveAnswer, keepsCacheWarm } from "./keep-alive"
import type { GenerationOutcome, StoredGenerationMetrics, UsageTotals } from "./metrics"
import {
  classifyPaymentError,
  compactionRequiredError,
  contentFilterError,
  contentFilterRefusal,
  filteredStreamChunk,
  providerContentRefusal,
  providerTemporarilyUnavailable,
  providerConversationBlocked,
  conversationBlockedError,
  providerContentError,
  isContextOverflow,
  networkUnavailableError,
  normalizeToolCutoff,
  refusalUsage,
  retryableStreamError,
  routingRefusal,
} from "./request-error"
import { DEFAULT_MODEL_OUTPUT_LIMIT, modelLimits, type ModelLimits, type ModelPool, type ModelProfile } from "./pool"
import {
  COMPACTION_HEADER,
  COMPACTION_OFFER,
  prepareRequest,
  requestedOutput,
  withOutputLimit,
  type RequestEndpoint,
} from "./request-budget"
import {
  calibrate,
  MAX_CALIBRATION_RATIO,
  needsCalibration,
  readCalibration,
  recordCalibration,
  type CalibrationSample,
} from "./request-calibration"
import {
  generationCapture,
  MEDIA_LOAD_MS,
  resolveMedia,
  type CaptureState,
  type GenerationCapture,
} from "./generation-capture"
import { geminiSignatureRouting } from "./gemini-signature-routing"
import { geminiRequestRetry } from "./gemini-request-retry"
import { noPolicyEligibleFallback, providerFallbackRetry, refusedProvider } from "./provider-fallback"
import {
  fileInputRetry,
  hasFileInput,
  type FileInputStep,
  keepsReasoningForFiles,
  readFileInputStep,
  recordFileInputStep,
  withoutEncryptedReasoning,
  withPdfOcr,
} from "./file-input-routing"
import {
  isMediaType,
  MEDIA_FILE_BYTES,
  MEDIA_PATH,
  MEDIA_TYPE_HEADER,
  MEDIA_UPLOAD_PATH,
  mediaMissingError,
  mediaTooLargeError,
  mediaUnavailableError,
  mediaUploadAnswer,
  readMediaUploadRequest,
} from "./media"
import { admitMediaUpload, mediaUploadLimitError } from "./media-limit"
import { mediaPathname } from "./media-store"
import { visibleLogprobs } from "./logprobs"
import { createReasoningRedactor, envelopeSizes, thinkingEvent } from "./reasoning"
import {
  HEARTBEAT_HEADER,
  HEARTBEAT_LINE,
  HEARTBEAT_MS,
  REPLAY_PATH,
  replayRecorder,
  replayResponse,
  type ReplayRecorder,
} from "./stream-recovery"

type ReasoningRedactor = ReturnType<typeof createReasoningRedactor>

/** One call's capture with the upstream status bound (`generation-capture.ts`). */
type ResponseCapture = {
  readonly record: (text: string) => void
  readonly finish: (state: CaptureState) => Promise<void>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sanitizeUsage(value: unknown) {
  if (!record(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !key.toLowerCase().includes("cost")))
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function nonNegativeNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function usage(value: unknown, latencyMs: number): UsageTotals | undefined {
  if (!record(value)) return undefined
  const source = record(value.usage)
    ? value.usage
    : record(value.data) && record(value.data.usage)
      ? value.data.usage
      : undefined
  if (!source) return undefined
  const promptDetails = record(source.prompt_tokens_details) ? source.prompt_tokens_details : undefined
  const completionDetails = record(source.completion_tokens_details) ? source.completion_tokens_details : undefined
  const cacheDetails = record(source.cache_tokens) ? source.cache_tokens : undefined
  const promptTokens = number(source.prompt_tokens ?? source.input_tokens)
  const completionTokens = number(source.completion_tokens ?? source.output_tokens)
  const costDetails = record(source.cost_details) ? source.cost_details : undefined
  const upstreamInferenceCost = nonNegativeNumber(costDetails?.upstream_inference_cost)
  return {
    promptTokens,
    completionTokens,
    reasoningTokens: number(completionDetails?.reasoning_tokens ?? source.reasoning_tokens),
    totalTokens: number(source.total_tokens) || promptTokens + completionTokens,
    cacheReadTokens: number(promptDetails?.cached_tokens ?? cacheDetails?.read ?? source.cache_read_tokens),
    cacheWriteTokens: number(promptDetails?.cache_write_tokens ?? cacheDetails?.write ?? source.cache_write_tokens),
    cost: number(source.cost ?? value.cost),
    ...(upstreamInferenceCost === undefined ? {} : { upstreamInferenceCost }),
    attempts: 1,
    latencyMs,
  }
}

function finishReason(value: unknown) {
  if (!record(value)) return undefined
  if (providerContentError(value)) return "content_filter"
  if (record(value.error) && value.error.type === "content_filter") return "content_filter"
  if (typeof value.status === "string" && ["completed", "incomplete", "failed"].includes(value.status)) {
    return value.status
  }
  if (!Array.isArray(value.choices)) return undefined
  for (const choice of value.choices) {
    if (!record(choice)) continue
    const reason = choice.finish_reason ?? choice.finishReason
    if (typeof reason === "string" && reason.trim()) return reason
  }
  return undefined
}

// A `/responses` stream nests the response, with its usage, status and provider, in each event.
function generation(value: unknown) {
  return record(value) && record(value.response) ? value.response : value
}

/**
 * The engine cuts a contestant call after this long without a model event
 * (`opencode/src/arena/model-idle.ts`). The proxy sees each event before the engine does, so its
 * own quiet time for that cut is never shorter.
 */
const ENGINE_IDLE_CUT_MS = 150_000

/**
 * How often a uniform stream shows progress while the provider sends only events that show nothing.
 * The engine's idle cut counts from the last event it received, so this shortens it by at most as much.
 */
const PROGRESS_MS = 30_000

function metricsCollector(generationID: string, startedAt: number) {
  let usagePayload: unknown
  let finished: string | undefined
  let provider: string | undefined
  let upstreamGenerationID: string | undefined
  return {
    observe(event: unknown) {
      const value = generation(event)
      if (record(value) && (value.usage !== undefined || (record(value.data) && value.data.usage !== undefined))) {
        usagePayload = value
      }
      finished = finishReason(value) ?? finished
      if (record(value) && typeof value.provider === "string" && value.provider) provider = value.provider
      if (record(value) && typeof value.id === "string" && value.id) upstreamGenerationID = value.id
      return provider
    },
    // What the stream showed before it ended, for the log an early end writes.
    observed() {
      return { upstreamGenerationID, provider }
    },
    /**
     * This call's one row. A complete call has usage; an early end keeps what the stream showed. A
     * content-filter refusal also ended the response, so its usage is final and is kept even though
     * the call is recorded as an error. A stream that closed without a finish reason still gets its
     * row: the provider may have cut it, which is what these rows are for.
     */
    value(
      outcome: GenerationOutcome = "complete",
      extra: { readonly quietMs?: number; readonly status?: number } = {},
    ): StoredGenerationMetrics {
      const measured =
        outcome === "complete" || finished === "content_filter"
          ? usage(usagePayload, Math.max(0, Date.now() - startedAt))
          : undefined
      return {
        generationID,
        outcome,
        ...(measured ? { usage: measured } : {}),
        ...(finished ? { finishReason: finished } : {}),
        ...(provider ? { provider } : {}),
        ...(upstreamGenerationID ? { upstreamGenerationID } : {}),
        ...extra,
      }
    },
  }
}

// OpenRouter's file parser adds a `file` annotation (hash, name, parsed text) to the answer. Only
// a side whose PDF was parsed gets one, so it would tell the two sides apart.
function withoutFileAnnotations(value: unknown) {
  if (!record(value) || !Array.isArray(value.annotations)) return value
  const kept = value.annotations.filter((annotation: unknown) => !(record(annotation) && annotation.type === "file"))
  if (kept.length === value.annotations.length) return value
  const { annotations: _annotations, ...rest } = value
  return kept.length > 0 ? { ...rest, annotations: kept } : rest
}

function sanitizePayload(value: unknown, generationID: string, stream = false): unknown {
  if (!record(value)) return value
  const blocked = stream && filteredStreamChunk(value, generationID)
  if (blocked) return blocked
  if (value.error !== undefined) {
    return {
      error: {
        message: "Arena contestant request failed",
        type: stream && retryableStreamError(value.error) ? "arena_retryable_stream_error" : "arena_upstream_error",
      },
    }
  }
  const sanitized = { ...value }
  if ("id" in sanitized) sanitized.id = generationID
  for (const key of [
    "model",
    "model_id",
    "provider",
    "provider_name",
    "openrouter_metadata",
    "system_fingerprint",
    "cost",
    "cost_details",
  ]) {
    delete sanitized[key]
  }
  if ("usage" in sanitized) sanitized.usage = sanitizeUsage(sanitized.usage)
  // Logprobs are research data from the capture. Their tokens show the tokenizer, and their presence
  // shows which models return them, so either would tell the voter which model answered.
  if (Array.isArray(sanitized.choices)) {
    sanitized.choices = sanitized.choices.map((choice) => {
      if (!record(choice)) return choice
      const { logprobs: _logprobs, ...rest } = choice
      if ("message" in rest) rest.message = withoutFileAnnotations(rest.message)
      if ("delta" in rest) rest.delta = withoutFileAnnotations(rest.delta)
      return rest
    })
  }
  if (Array.isArray(sanitized.output)) {
    sanitized.output = sanitized.output.map((item) =>
      record(item) && Array.isArray(item.content)
        ? { ...item, content: item.content.map(withoutFileAnnotations) }
        : item,
    )
  }
  if (record(sanitized.data)) sanitized.data = sanitizePayload(sanitized.data, generationID)
  if (record(sanitized.response)) sanitized.response = sanitizePayload(sanitized.response, generationID)
  return sanitized
}

/** Whether an event has nothing a reader would see, such as thinking a uniform stream keeps back. */
function showsNothing(value: unknown) {
  if (!record(value) || !Array.isArray(value.choices) || value.usage != null || value.error !== undefined) return false
  return value.choices.every(
    (choice) =>
      record(choice) &&
      choice.finish_reason == null &&
      Object.entries(record(choice.delta) ? choice.delta : {}).every(
        ([key, item]) => key === "role" || item == null || item === "" || (Array.isArray(item) && item.length === 0),
      ),
  )
}

/** The line to send, or undefined for an event a uniform stream leaves out. */
function sanitizeLine(
  line: string,
  generationID: string,
  reasoning: ReasoningRedactor,
  normalize: (value: unknown) => unknown,
  observe: (value: unknown) => string | undefined,
  filtered?: (value: unknown) => void,
  uniform = false,
) {
  if (!line.startsWith("data:")) return ""
  const raw = line.slice("data:".length).trimStart()
  if (!raw) return line
  try {
    if (raw === "[DONE]") {
      const tail = reasoning.flush()
      reasoning.clear()
      return tail ? `data: ${JSON.stringify({ id: generationID, ...tail })}\n\n${line}` : line
    }
    const value = normalize(JSON.parse(raw))
    const provider = observe(value)
    const blocked = record(value) && filteredStreamChunk(value, generationID)
    if (blocked) {
      reasoning.clear()
      filtered?.(value)
      // The filter finish can carry the call's usage; keep it (cost scrubbed) for the engine.
      const kept = record(value) && record(value.usage) ? { ...blocked, usage: sanitizeUsage(value.usage) } : blocked
      return `data: ${JSON.stringify(kept)}`
    }
    const sanitized = reasoning.redact(sanitizePayload(value, generationID, true), true, provider)
    return uniform && showsNothing(sanitized) ? undefined : `data: ${JSON.stringify(sanitized)}`
  } catch {
    reasoning.clear()
    return `data: ${JSON.stringify({
      error: { message: "Arena contestant stream failed", type: "arena_stream_error" },
    })}`
  }
}

/** Writes the call's one row. */
type RecordCall = (metrics: StoredGenerationMetrics) => Promise<void>

function sanitizeStream(
  stream: ReadableStream<Uint8Array>,
  refusal: RefusalContext,
  reasoning: ReasoningRedactor,
  output: number,
  startedAt: number,
  recordCall: RecordCall,
  recovery?: ReplayRecorder,
  capture?: ResponseCapture,
  signal?: AbortSignal,
  uniform = false,
) {
  const { generationID } = refusal
  // The engine can only check the neutral ceiling. Apply the actual limit before replay and redaction.
  const normalize = normalizeToolCutoff(output)
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ""
  let cancelled = false
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let lastWrite = Date.now()
  let writes = 0
  const metrics = metricsCollector(generationID, startedAt)
  // Counts from the request, so a provider that sends nothing at all is measured from the start.
  let lastUpstreamDataAt = startedAt
  const observeData = (event: unknown) => {
    // OpenRouter's processing comments keep the connection alive without ending model silence.
    lastUpstreamDataAt = Date.now()
    return metrics.observe(event)
  }
  const quietMs = () => Math.max(0, Date.now() - lastUpstreamDataAt)
  // Metrics, including the provider, are recorded when the stream finishes or ends early, so the
  // log and the stored row both describe what the stream showed before it stopped.
  let earlyEndLogged = false
  const logEarlyEnd = (state: "cancelled" | "failed", quiet: number) => {
    if (earlyEndLogged) return
    earlyEndLogged = true
    const { upstreamGenerationID, provider } = metrics.observed()
    // A Stop or a vote cancels open streams too. Only the engine's idle cut comes after that much
    // quiet, and a broken connection is never the client's doing.
    const stalled = state === "failed" || quiet >= ENGINE_IDLE_CUT_MS
    ;(stalled ? console.error : console.info)(
      "[arena-service] OpenRouter contestant stream ended early",
      JSON.stringify({
        generationID,
        upstreamGenerationID: upstreamGenerationID ?? null,
        provider: provider ?? null,
        outcome: state,
        quietMs: quiet,
      }),
    )
  }
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = undefined
  }
  // Whether the client has data lines of an event whose closing blank line it has not received. An
  // error written into that event becomes one more data line, the client cannot parse the joined
  // data, and a retryable failure turns into a final one.
  let open = false
  let blocked = false
  let refusalLogged = false
  const write = (controller: ReadableStreamDefaultController<Uint8Array>, text: string) => {
    controller.enqueue(encoder.encode(text))
    recovery?.record(text)
    lastWrite = Date.now()
    writes++
  }
  // When the client last got an event, and whether the provider has sent one since that was left out.
  let eventAt = Date.now()
  let leftOut = false
  const writeLine = (controller: ReadableStreamDefaultController<Uint8Array>, line: string, fresh = false) => {
    // The blank line of an event that was left out, or of a provider's own comment.
    if (uniform && line === "" && !open) return
    if (open && (fresh || line.startsWith('data: {"error":'))) write(controller, "\n")
    write(controller, `${line}\n`)
    if (line.startsWith("data:")) {
      open = true
      eventAt = Date.now()
      leftOut = false
    } else if (line === "") open = false
  }
  const writeThinking = (controller: ReadableStreamDefaultController<Uint8Array>, first: boolean) => {
    writeLine(controller, `data: ${JSON.stringify(thinkingEvent(generationID, first))}`)
    writeLine(controller, "")
  }
  const writeSanitized = (controller: ReadableStreamDefaultController<Uint8Array>, line: string) => {
    let fresh = false
    const sanitized = sanitizeLine(
      line,
      generationID,
      reasoning,
      normalize,
      observeData,
      (value) => {
        fresh = true
        blocked = true
        // The client only gets a neutral finish, so the reason the provider gave is logged here.
        if (!refusalLogged) {
          refusalLogged = true
          logRefusal(refusal, 200, JSON.stringify(value))
        }
      },
      uniform,
    )
    if (sanitized === undefined) leftOut = true
    else writeLine(controller, sanitized, fresh)
  }
  // A filter finished the choice: the call is an error, but its response ended, so the replay stays
  // available and any usage the stream showed is kept. A later transport break must not turn it into
  // a retryable failure.
  const finishBlocked = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (open) writeLine(controller, "")
    stopHeartbeat()
    await Promise.all([recordCall(metrics.value("error")), recovery?.complete(), capture?.finish("failed")])
    controller.close()
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Sent before the model answers, so every stream opens alike.
      if (uniform) writeThinking(controller, true)
      if (!recovery && !uniform) return
      // A model that thinks without output still sends comments, so a quiet connection is a dead one.
      heartbeat = setInterval(() => {
        try {
          // Written here and recorded with the rest, so a replay has the same events.
          if (leftOut && !open && Date.now() - eventAt >= PROGRESS_MS) writeThinking(controller, false)
          if (!recovery || Date.now() - lastWrite < HEARTBEAT_MS) return
          controller.enqueue(encoder.encode(`${HEARTBEAT_LINE}\n`))
          lastWrite = Date.now()
        } catch {
          stopHeartbeat()
        }
      }, HEARTBEAT_MS / 4)
    },
    async pull(controller) {
      try {
        // A pull that emits nothing may never be called again. Keep reading a fragmented SSE line.
        while (true) {
          const next = await reader.read()
          if (cancelled) return
          if (next.done) {
            const rest = decoder.decode()
            capture?.record(rest)
            pending += rest
            if (pending) writeSanitized(controller, pending)
            if (blocked) return finishBlocked(controller)
            if (open) writeLine(controller, "")
            const tail = reasoning.flush()
            if (tail) write(controller, `\n\ndata: ${JSON.stringify({ id: generationID, ...tail })}\n\n`)
            reasoning.clear()
            stopHeartbeat()
            // Recorded before the close: a hosted function may stop once its response ends.
            await Promise.all([recordCall(metrics.value()), recovery?.complete(), capture?.finish("complete")])
            controller.close()
            return
          }
          const text = decoder.decode(next.value, { stream: true })
          capture?.record(text)
          pending += text
          const lines = pending.split("\n")
          pending = lines.pop() ?? ""
          if (!lines.length) continue
          const before = writes
          for (const line of lines) writeSanitized(controller, line)
          if (writes === before) continue
          // Keep reading after a filter finish so a trailing usage chunk is still observed; the
          // done/catch paths record the refusal once the upstream ends or the engine cancels.
          return
        }
      } catch {
        reasoning.clear()
        stopHeartbeat()
        if (cancelled) return
        if (blocked) return finishBlocked(controller)
        // The upstream fetch shares the client's signal, so a client that left can break the read
        // before `cancel` runs. That end is the client's, not the provider's.
        const outcome = signal?.aborted ? "cancelled" : "failed"
        const quiet = quietMs()
        logEarlyEnd(outcome, quiet)
        await Promise.all([
          recordCall(metrics.value(outcome, { quietMs: quiet })),
          recovery?.fail(),
          capture?.finish("failed"),
        ])
        controller.enqueue(
          encoder.encode(
            `${open ? "\n" : ""}data: ${JSON.stringify({
              error: { message: "Arena contestant request failed", type: "arena_retryable_stream_error" },
            })}\n\n`,
          ),
        )
        controller.close()
      }
    },
    cancel(reason) {
      cancelled = true
      const quiet = quietMs()
      if (!blocked) logEarlyEnd("cancelled", quiet)
      stopHeartbeat()
      reasoning.clear()
      void (blocked ? recovery?.complete() : recovery?.fail())
      // Awaited: a hosted function may stop once the cancel settles.
      return Promise.all([
        reader.cancel(reason),
        recordCall(blocked ? metrics.value("error") : metrics.value("cancelled", { quietMs: quiet })),
        capture?.finish(blocked ? "failed" : "cancelled"),
      ]).then(() => undefined)
    },
  })
}

function assignedHeaders(source: Headers) {
  const headers = new Headers()
  for (const name of ["content-type", "cache-control", "retry-after"]) {
    const value = source.get(name)
    if (value) headers.set(name, value)
  }
  return headers
}

// Anthropic caches a prompt only when the request asks, and the blinded engine cannot tell it is
// talking to Claude, so without this every contestant step pays full input price for the whole
// conversation. OpenRouter puts the breakpoint on the last cacheable block of each request. The
// engine sends no tools only for compaction summaries and titles, whose prefix no later request
// shares, so a write there would cost 25% more and never be read. A body that marks its own
// breakpoints keeps them alone: one more could exceed Anthropic's four or clash with their TTL, and
// only Claude requests would fail.
function promptCache(slug: string, input: Record<string, unknown>) {
  const tools = Array.isArray(input.tools) ? input.tools : []
  if (!slug.startsWith("anthropic/") || tools.length === 0 || input.cache_control !== undefined) return {}
  const messages = Array.isArray(input.messages) ? input.messages : []
  const marked = messages.some(
    (message) =>
      record(message) &&
      (message.cache_control !== undefined ||
        (Array.isArray(message.content) &&
          message.content.some((part) => record(part) && part.cache_control !== undefined))),
  )
  return marked ? {} : { cache_control: { type: "ephemeral" } }
}

// The engine cannot tell which model it is talking to, so any sampling it sends was chosen for no
// model in particular (the title agent asks for a temperature of 0.5). Claude and OpenAI's reasoning
// models take none of these, and under the pool's `require_parameters` OpenRouter then finds no
// endpoint, so only those draws would fail. Every contestant runs on its provider's defaults.
// Logprobs are the profile's choice too (`logprobRequest`): one the engine asked for would fail
// every draw whose model has none under `require_parameters`.
const samplingParameters = new Set(["temperature", "top_p", "top_k", "logprobs", "top_logprobs"])

function withoutSampling(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).filter(([key]) => !samplingParameters.has(key)))
}

const alternateSelectors = new Set(["model_id", "models", "preset", "presets", "provider", "provider_name", "route"])

const unsupportedServerFeatures = new Set(["plugin", "plugins", "server_tools", "web_search_options"])

function invalidRequestBody(input: unknown) {
  if (!record(input)) return "Arena OpenRouter request body must be an object"
  for (const key of Object.keys(input)) {
    const normalized = key.toLowerCase()
    if (alternateSelectors.has(normalized)) return `Arena OpenRouter request field is not allowed: ${key}`
    if (unsupportedServerFeatures.has(normalized)) return `Arena OpenRouter request field is not supported: ${key}`
  }
  if (input.tools !== undefined) {
    if (!Array.isArray(input.tools)) return "Arena OpenRouter tools must be an array"
    for (const tool of input.tools) {
      if (!record(tool) || tool.type !== "function") return "Arena OpenRouter server-side tools are not supported"
    }
  }
  return undefined
}

// A battle side lives for one turn, so its assignment id keys its cache and its provider. A
// single-agent chat draws a new assignment for every message over one growing conversation, and a
// key per message would send each message's first call away from the cache the last one wrote. The
// engine names that scope after the session and the message (`ensureSingleAgentRating` in
// `opencode/src/arena/service.ts`), so the key is a keyed hash of the account and the session: the
// same for the whole chat, whatever model each message draws, and naming neither.
const singleAgentScope = /^single-agent\|(\d+):/

function cacheKey(
  apiKey: string,
  userId: string,
  scopeID: string,
  assignment: { readonly assignmentID: string; readonly modelSize?: SingleAgentModelSize },
) {
  const match = assignment.modelSize === undefined ? null : singleAgentScope.exec(scopeID)
  if (!match) return assignment.assignmentID
  const sessionID = scopeID.slice(match[0].length, match[0].length + Number(match[1]))
  if (!sessionID || sessionID.length !== Number(match[1])) return assignment.assignmentID
  const key = createHash("sha256").update("arena-cache-key-v1\0").update(apiKey).digest()
  return createHmac("sha256", key).update(`${userId.length}:${userId}|${sessionID}`).digest("hex").slice(0, 32)
}

/** The fields the proxy decides for every contestant call, replacing any the engine sent. */
function assignedRouting(
  model: ModelProfile,
  modelSize: SingleAgentModelSize | undefined,
  key: string,
  provider = model.routing,
) {
  return {
    model: model.slug,
    reasoning:
      model.reasoningEffort === null
        ? { enabled: true }
        : { effort: model.reasoningEffort ?? (modelSize === "medium" ? "xhigh" : "high") },
    provider,
    // Without these OpenRouter's throughput sort can move a conversation to another provider whose
    // cache is empty, and some providers miss their own cache without a key.
    session_id: key,
    prompt_cache_key: key,
  }
}

/**
 * The logprob fields of a profile that collects them (`ModelProfile.topLogprobs`). Only chat calls
 * ask: `/responses` names them differently, and the models that return them are called over chat.
 */
function logprobRequest(model: ModelProfile, endpoint: "chat" | "responses") {
  if (model.topLogprobs === undefined || endpoint !== "chat") return {}
  return { logprobs: true, top_logprobs: model.topLogprobs }
}

function assignmentHeaders(request: Request) {
  const assignmentHeader = request.headers.get("x-arena-assignment-id")
  const scopeHeader = request.headers.get("x-arena-scope-id")
  const assignmentID = assignmentHeader?.trim()
  const scopeID = scopeHeader?.trim()
  const hasAssignmentHeader = assignmentHeader !== null
  const hasScopeHeader = scopeHeader !== null
  if (!assignmentID || !scopeID || !hasAssignmentHeader || !hasScopeHeader) return undefined
  return { assignmentID, scopeID }
}

// Enough of an upstream error to name the cause; some provider errors quote the request.
const MAX_LOGGED_REFUSAL = 4_000

interface RefusalContext {
  readonly userId: string
  readonly scopeID: string
  readonly assignmentID: string
  readonly generationID: string
  readonly model: string
}

// The client only ever gets a neutral answer, so the reason OpenRouter gave is logged here, the one
// place that sees it. `scopeID` is the battle ID a feedback report carries, which finds the line.
function logRefusal(context: RefusalContext, status: number, upstream: string) {
  console.error(
    "[arena-service] OpenRouter refused a contestant request",
    JSON.stringify({ ...context, status, upstream: upstream.slice(0, MAX_LOGGED_REFUSAL) }),
  )
}

// Nobody reads a ping's one token. Whether it read the cache is what tells a ping that kept the
// entry from one that landed on another provider and wrote a new one, so that much is logged.
/**
 * A ping that failed kept nothing warm, so it gets one more try. Every ping still gets the same
 * answer, so a failure names no model.
 */
async function keepCacheWarm(send: () => Promise<Response>, startedAt: number, signal: AbortSignal) {
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    if (await logKeepAlive(await send().catch(() => undefined), startedAt)) break
  }
  return keepAliveAnswer()
}

async function logKeepAlive(response: Response | undefined, startedAt: number) {
  const text = await response?.text().catch(() => undefined)
  if (!response?.ok || text === undefined) {
    console.warn("[arena-service] Keep-alive ping failed", JSON.stringify({ status: response?.status ?? "unsent" }))
    return (
      response !== undefined &&
      text !== undefined &&
      (providerContentRefusal(response.status, text) || providerConversationBlocked(response.status, text))
    )
  }
  const metrics = metricsCollector("keep-alive", startedAt)
  const values = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").flatMap((line) => {
        const raw = line.startsWith("data:") ? line.slice("data:".length).trim() : ""
        return raw && raw !== "[DONE]" ? [raw] : []
      })
    : [text]
  for (const raw of values) {
    try {
      metrics.observe(JSON.parse(raw))
    } catch {
      // A line that is not JSON carries no usage.
    }
  }
  const measured = metrics.value()
  console.info(
    "[arena-service] Keep-alive ping",
    JSON.stringify({
      provider: measured?.provider,
      promptTokens: measured?.usage?.promptTokens,
      cacheReadTokens: measured?.usage?.cacheReadTokens,
      cacheWriteTokens: measured?.usage?.cacheWriteTokens,
    }),
  )
  return true
}

// Match Core's headroom and minimum reply on the private window. Core has already fitted the
// request to the public window, but only the service knows the endpoint and its calibrated input.
const WINDOW_HEADROOM = 0.01
const ESTIMATE_ERROR = 0.15
const OUTPUT_TOKEN_MIN = 1_024

async function budgetRequest(
  request: Request,
  input: Record<string, unknown>,
  endpoint: RequestEndpoint,
  limits: ModelLimits,
  sample: () => Promise<CalibrationSample | undefined>,
) {
  const budget = prepareRequest(input, endpoint, limits)
  const window = Math.floor(limits.context * (1 - WINDOW_HEADROOM))
  const fits = limits.context - Math.min(budget.output, OUTPUT_TOKEN_MIN)
  const auto = request.headers.get(COMPACTION_HEADER) === COMPACTION_OFFER
  const level = auto ? Math.min(limits.compactAt, fits) : fits
  // Most requests are far below their level whatever the tokenizer; skip the read for those.
  if (budget.input * MAX_CALIBRATION_RATIO < Math.min(level, window - budget.output)) return budget
  const previous = await sample().catch(() => undefined)
  const measured = calibrate(budget.input, previous)
  // Only a hard overflow needs a shortened summary. A savings refusal can reuse the cached prompt.
  if (measured >= level) return Response.json(compactionRequiredError(measured >= fits), { status: 413 })
  const prompt = previous ? measured : Math.ceil(budget.input * (1 + ESTIMATE_ERROR))
  const room = Math.max(OUTPUT_TOKEN_MIN, window - prompt)
  return room < budget.output ? prepareRequest(input, endpoint, { output: room }) : budget
}

async function sanitizeAssignedResponse(
  response: Response,
  refusal: RefusalContext,
  reasoning: ReasoningRedactor,
  output: number,
  startedAt: number,
  recordCall: RecordCall,
  recovery?: () => ReplayRecorder | undefined,
  capture?: ResponseCapture,
  signal?: AbortSignal,
  busyRoute?: { status: number; retryAfter: string | null },
  uniformThinking = false,
) {
  const { generationID } = refusal
  const headers = assignedHeaders(response.headers)
  if (!response.ok) {
    const upstream = await response.text().catch(() => "")
    capture?.record(upstream)
    // Log every refusal, the content filter included: the client's answer is neutral, so this is the
    // only place the provider's reason is kept.
    logRefusal(refusal, response.status, upstream)
    const provider = refusedProvider(upstream)
    const filtered = providerContentRefusal(response.status, upstream)
    await Promise.all([
      capture?.finish("failed"),
      recordCall({
        generationID,
        outcome: "error",
        status: response.status,
        ...(provider ? { provider } : {}),
        ...(filtered ? { finishReason: "content_filter" } : {}),
      }),
    ])
    if (filtered) return Response.json(contentFilterError(), { status: 400, headers })
    if (providerConversationBlocked(response.status, upstream))
      return Response.json(conversationBlockedError(), { status: 400, headers })
    // The original route can serve the request again after backoff. Keep the fallback's real
    // refusal in diagnostics, and let the engine's bounded retry start with the original policy.
    if (busyRoute && response.status === 404 && noPolicyEligibleFallback(upstream)) {
      if (busyRoute.retryAfter) headers.set("retry-after", busyRoute.retryAfter)
      else headers.delete("retry-after")
      return Response.json(
        { error: { type: "arena_upstream_error", message: "Arena contestant request failed" } },
        {
          status: busyRoute.status,
          headers,
        },
      )
    }
    if (isContextOverflow(response.status, upstream)) {
      return Response.json(compactionRequiredError(true), { status: 413, headers })
    }
    // Answered as a busy provider: the engine retries the side, then offers Retry without a limit.
    if (providerTemporarilyUnavailable(response.status, upstream)) {
      return Response.json(
        { error: { message: "Arena contestant request failed", type: "arena_upstream_error" } },
        { status: 503, headers },
      )
    }
    if (response.status === 402) {
      let payload: unknown = null
      try {
        payload = JSON.parse(upstream)
      } catch {
        payload = null
      }
      return Response.json(classifyPaymentError(payload), { status: 402, headers })
    }
    return Response.json(
      { error: { message: "Arena contestant request failed", type: "arena_upstream_error" } },
      { status: response.status, headers },
    )
  }
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream") && response.body) {
    const recorder = recovery?.()
    if (recorder) headers.set(HEARTBEAT_HEADER, String(HEARTBEAT_MS))
    return new Response(
      sanitizeStream(
        response.body,
        refusal,
        reasoning,
        output,
        startedAt,
        recordCall,
        recorder,
        capture,
        signal,
        uniformThinking,
      ),
      { status: response.status, headers },
    )
  }
  const text = await response.text()
  capture?.record(text)
  const raw = JSON.parse(text) as unknown
  const metrics = metricsCollector(generationID, startedAt)
  const provider = metrics.observe(raw)
  // A complete response can carry the same refusal shapes a streamed chunk does; handle them alike.
  if (contentFilterRefusal(raw)) {
    logRefusal(refusal, response.status, text)
    await Promise.all([recordCall(metrics.value("error")), capture?.finish("failed")])
    // The reveal returns only complete calls, so the engine's own record is the one that keeps this
    // call's tokens. Send the usage (cost scrubbed) beside the neutral error, as a filtered stream does.
    const reported = refusalUsage(raw)
    return Response.json(
      { ...contentFilterError(), ...(reported ? { usage: sanitizeUsage(reported) } : {}) },
      { status: 400, headers },
    )
  }
  await Promise.all([recordCall(metrics.value()), capture?.finish("complete")])
  const payload = reasoning.redact(sanitizePayload(raw, generationID), false, provider)
  headers.set("content-type", "application/json")
  return Response.json(payload, { status: response.status, headers })
}

// The engine sends the media inline when the body fits, and otherwise tries the request again.
function mediaStoreFailed() {
  console.error("[arena-service] Arena media store failed")
  return Response.json({ error: { message: "Arena media store is unavailable" } }, { status: 502 })
}

/**
 * A refusal when the upload would take the account past its limit. The engine then sends a body
 * that fits inline, and tries a larger one again.
 */
async function overUploadLimit(
  context: ArenaContext,
  db: ArenaDb,
  userId: string,
  upload: { readonly bytes: number; readonly files: number },
) {
  const limit = context.mediaUploadLimit
  if (!limit) return undefined
  const now = context.now()
  const allowed = await admitMediaUpload(db, userId, upload, limit, now).catch((error: unknown) => {
    console.error("[arena-service] Arena media upload limit could not be read", error)
    return undefined
  })
  if (allowed === undefined) {
    return Response.json({ error: { message: "Arena media upload is unavailable" } }, { status: 503 })
  }
  if (allowed) return undefined
  // No Retry-After: released desktops pass the refusal to the session, which would wait on the
  // hint, fifteen minutes at a time, instead of trying the step again.
  return Response.json(mediaUploadLimitError(), { status: 429 })
}

export async function handleOpenRouterRequest(request: Request, context: ArenaContext) {
  const caller = await authorize(request, context, (message, status) =>
    Response.json({ error: { message } }, { status }),
  )
  if (caller instanceof Response) return caller
  const apiKey = context.openRouterApiKey
  if (!apiKey) return Response.json({ error: { message: "OpenRouter is unavailable" } }, { status: 503 })

  const url = new URL(request.url)
  const suffix = url.pathname.replace(/^\/api\/openrouter/, "")
  if (!suffix.startsWith("/api/v1/")) return Response.json({ error: { message: "Not found" } }, { status: 404 })
  const mediaStore = context.mediaStore
  // No store answers as a control plane from before the media routes does, and the engine sends its
  // media inline.
  if (!mediaStore && request.method === "POST" && (suffix === MEDIA_PATH || suffix === MEDIA_UPLOAD_PATH)) {
    return Response.json({ error: { message: "Not found" } }, { status: 404 })
  }
  const upstream = new URL(`https://openrouter.ai${suffix}`)
  const headers = new Headers()
  headers.set("Authorization", `Bearer ${apiKey}`)
  headers.set("Accept", request.headers.get("accept") || "application/json")
  const contentType = request.headers.get("content-type")
  if (contentType) headers.set("Content-Type", contentType)
  headers.set("X-OpenRouter-Metadata", "enabled")

  let capture: GenerationCapture | undefined
  let upstreamStatus: number | undefined
  // Assigned once the call has an assignment and a generation id, so a fetch that rejects still
  // records how it ended.
  let recordFailure: ((outcome: "cancelled" | "failed") => Promise<void>) | undefined
  try {
    let body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer()
    const assignment = assignmentHeaders(request)
    if (!assignment) {
      return Response.json({ error: { message: "Arena assignment scope is invalid" } }, { status: 400 })
    }
    if (url.search) {
      return Response.json(
        { error: { message: "Arena OpenRouter query parameters are not supported" } },
        { status: 400 },
      )
    }
    const requestedGenerationID = request.headers.get("x-arena-generation-id")?.trim()
    if (requestedGenerationID && !/^gen_[0-9a-f]{32}$/i.test(requestedGenerationID)) {
      return Response.json({ error: { message: "Arena generation ID is invalid" } }, { status: 400 })
    }
    if (context.streamRecovery && request.method === "POST" && suffix === REPLAY_PATH) {
      if (!requestedGenerationID) {
        return Response.json({ error: { message: "Arena generation ID is required" } }, { status: 400 })
      }
      const db = await context.db()
      const routeAssignment = await reserveRoutingAssignment(db, caller.id, assignment.scopeID, assignment.assignmentID)
      if (!routeAssignment) return Response.json({ error: { message: "Arena assignment is invalid" } }, { status: 403 })
      return await replayResponse(
        db,
        { userId: caller.id, ...assignment, generationID: requestedGenerationID },
        context.now,
        request.signal,
      )
    }
    // Both media routes answer from the account and the files alone, so the two sides of a battle
    // get the same answers.
    if (mediaStore && request.method === "POST" && suffix === MEDIA_UPLOAD_PATH) {
      const files = body && readMediaUploadRequest(new TextDecoder().decode(body))
      if (!files) {
        return Response.json({ error: { message: "Arena media upload request is invalid" } }, { status: 400 })
      }
      const db = await context.db()
      const routeAssignment = await reserveRoutingAssignment(db, caller.id, assignment.scopeID, assignment.assignmentID)
      if (!routeAssignment) return Response.json({ error: { message: "Arena assignment is invalid" } }, { status: 403 })
      const bytes = files.reduce((total, file) => total + file.size, 0)
      const limited = await overUploadLimit(context, db, caller.id, { bytes, files: files.length })
      if (limited) return limited
      const urls = await Promise.all(
        files.map((file) =>
          mediaStore.uploadUrl({
            pathname: mediaPathname(caller.id, file.digest),
            contentType: file.mimeType,
            maxBytes: file.size,
          }),
        ),
      ).catch(mediaStoreFailed)
      if (urls instanceof Response) return urls
      return Response.json(mediaUploadAnswer(files.map((file, index) => ({ digest: file.digest, url: urls[index]! }))))
    }
    // Desktops released before the upload route send each file's bytes here.
    if (mediaStore && request.method === "POST" && suffix === MEDIA_PATH) {
      const mimeType = request.headers.get(MEDIA_TYPE_HEADER)?.trim().toLowerCase()
      if (!isMediaType(mimeType)) {
        return Response.json({ error: { message: "Arena media type is not supported" } }, { status: 400 })
      }
      if (!body || body.byteLength === 0) {
        return Response.json({ error: { message: "Arena media body is required" } }, { status: 400 })
      }
      if (body.byteLength > MEDIA_FILE_BYTES) {
        return Response.json({ error: { message: "Arena media is too large" } }, { status: 400 })
      }
      const db = await context.db()
      const routeAssignment = await reserveRoutingAssignment(db, caller.id, assignment.scopeID, assignment.assignmentID)
      if (!routeAssignment) return Response.json({ error: { message: "Arena assignment is invalid" } }, { status: 403 })
      const limited = await overUploadLimit(context, db, caller.id, { bytes: body.byteLength, files: 1 })
      if (limited) return limited
      const data = new Uint8Array(body)
      const digest = createHash("sha256").update(data).digest("hex")
      const failure = await mediaStore
        .write({ pathname: mediaPathname(caller.id, digest), contentType: mimeType, data })
        .catch(mediaStoreFailed)
      return failure ?? Response.json({ sha256: digest })
    }
    if (request.method !== "POST" || !["/api/v1/chat/completions", "/api/v1/responses"].includes(suffix)) {
      return Response.json({ error: { message: "Arena assignment cannot access this route" } }, { status: 400 })
    }

    if (!body)
      return Response.json({ error: { message: "Arena OpenRouter request body is required" } }, { status: 400 })
    let input: unknown
    try {
      input = JSON.parse(new TextDecoder().decode(body)) as unknown
    } catch {
      return Response.json({ error: { message: "Arena OpenRouter request body is invalid JSON" } }, { status: 400 })
    }
    const bodyError = invalidRequestBody(input)
    if (bodyError) return Response.json({ error: { message: bodyError } }, { status: 400 })
    if (!record(input)) {
      return Response.json({ error: { message: "Arena OpenRouter request body must be an object" } }, { status: 400 })
    }
    if (input.model !== "contestant" && input.model !== "medium") {
      return Response.json({ error: { message: "Arena contestant model is invalid" } }, { status: 400 })
    }
    const db = await context.db()
    const routeAssignment = await reserveRoutingAssignment(db, caller.id, assignment.scopeID, assignment.assignmentID)
    if (!routeAssignment) return Response.json({ error: { message: "Arena assignment is invalid" } }, { status: 403 })
    const calibrationKey = { userId: caller.id, scopeID: assignment.scopeID, assignmentID: assignment.assignmentID }
    const expectedModel = routeAssignment.modelSize === "medium" ? "medium" : "contestant"
    if (input.model !== expectedModel) {
      return Response.json({ error: { message: "Arena contestant model is invalid" } }, { status: 400 })
    }
    const keepAlive = request.headers.get(KEEP_ALIVE_HEADER) === "1"
    if (keepAlive && (suffix !== "/api/v1/chat/completions" || !keepsCacheWarm(routeAssignment.model.slug))) {
      return keepAliveAnswer()
    }
    const uniformThinking = context.uniformThinking && suffix === "/api/v1/chat/completions"
    const reasoning = createReasoningRedactor(
      apiKey,
      calibrationKey,
      routeAssignment.model.slug,
      uniformThinking ? envelopeSizes(body.byteLength) : undefined,
    )
    const signers = new Set<string | null>()
    const replay = reasoning.restore(input, signers)
    const signedProvider = geminiSignatureRouting(routeAssignment.model.routing, signers)
    // Images and PDFs the engine uploaded come back here, before the budget counts them (`media.ts`).
    const media = await resolveMedia(
      mediaStore,
      caller.id,
      replay,
      context.now(),
      AbortSignal.any([request.signal, AbortSignal.timeout(MEDIA_LOAD_MS)]),
    ).catch((error: unknown) => {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError"
      console.error("[arena-service] Arena media store failed", JSON.stringify({ timedOut }))
      return undefined
    })
    // Only Claude pings get this far, so a ping with media the proxy cannot send answers like every
    // other ping, or a made-up reference would tell the sides apart.
    if (keepAlive && (!media || media.tooLarge || media.missing.length > 0)) {
      console.warn(
        "[arena-service] Keep-alive ping skipped",
        JSON.stringify({ media: !media ? "unavailable" : media.tooLarge ? "too large" : "missing" }),
      )
      return keepAliveAnswer()
    }
    if (!media) return Response.json(mediaUnavailableError(), { status: 503 })
    if (media.tooLarge) return Response.json(mediaTooLargeError(), { status: 413 })
    if (media.missing.length > 0) return Response.json(mediaMissingError(media.missing), { status: 409 })
    const endpoint = suffix === "/api/v1/responses" ? "responses" : "chat"
    // A side whose file input OpenRouter already refused starts at the step that got through
    // (`file-input-routing.ts`). Without encrypted reasoning there are no Gemini signatures left
    // to pin, so the request takes the assignment's own policy. That also lets a file request
    // through whose history holds signatures from two Gemini providers. Outbound only.
    const mediaBody = media.body as Record<string, unknown>
    const fileInput = hasFileInput(mediaBody)
    // A failed read only costs the refused attempt the record would have skipped.
    const rememberedStep = fileInput
      ? await readFileInputStep(db, calibrationKey, context.now()).catch(() => undefined)
      : undefined
    const keepReasoning = keepsReasoningForFiles(routeAssignment.model.slug)
    const unsigned =
      fileInput && !keepReasoning && (rememberedStep || !signedProvider)
        ? withoutEncryptedReasoning(mediaBody)
        : undefined
    const provider = unsigned ? routeAssignment.model.routing : signedProvider
    if (!provider) {
      return Response.json(
        { error: { message: "Arena contestant request failed", type: "arena_upstream_error" } },
        { status: 400 },
      )
    }
    const outgoing = unsigned ?? mediaBody
    const restored = rememberedStep === "ocr" ? (withPdfOcr(outgoing, endpoint) ?? outgoing) : outgoing
    const generationID = requestedGenerationID || `gen_${randomUUID().replaceAll("-", "")}`
    const startedAt = Date.now()
    const routed = {
      ...withoutSampling(restored),
      ...assignedRouting(
        routeAssignment.model,
        routeAssignment.modelSize,
        cacheKey(apiKey, caller.id, assignment.scopeID, routeAssignment),
        provider,
      ),
      ...promptCache(routeAssignment.model.slug, input),
      ...logprobRequest(routeAssignment.model, endpoint),
      stream_options: record(input.stream_options)
        ? { ...input.stream_options, include_usage: true }
        : { include_usage: true },
    }
    if (keepAlive) {
      // A ping repeats a request the proxy already accepted. The output cap is not part of the
      // cached prompt, so the ping reads what the call wrote.
      body = new TextEncoder().encode(
        JSON.stringify({ ...routed, max_tokens: 1, max_completion_tokens: undefined }),
      ).buffer
      return await keepCacheWarm(
        () => context.fetch(upstream, { method: request.method, headers, body, signal: request.signal }),
        startedAt,
        request.signal,
      )
    }
    const limits = modelLimits(routeAssignment.model)
    const prepare = async (attempt: Record<string, unknown>) => {
      const routing = record(attempt.provider) ? attempt.provider : routeAssignment.model.routing
      const maximum = requestedOutput(attempt, endpoint, limits.output)
      const output = await context.readEndpointOutput({ ...routeAssignment.model, routing }, maximum, attempt)
      const prepared = await budgetRequest(request, attempt, endpoint, { ...limits, output }, () =>
        readCalibration(db, calibrationKey),
      )
      if (prepared instanceof Response) return prepared
      // Send and capture the fitted body. Rewrite retries from the original request so a provider's
      // ceiling applies only to its attempt, while an explicit parameter fallback stays in effect.
      return { request: attempt, body: prepared.body, input: prepared.input, output: prepared.output }
    }
    const initial = await prepare(routed)
    if (initial instanceof Response) return initial
    let budget = initial
    body = new TextEncoder().encode(budget.body).buffer
    // One row per call: the first outcome recorded is this call's, and a second write is ignored.
    let recorded = false
    const recordCall = async (metrics: StoredGenerationMetrics | undefined) => {
      if (recorded) return
      recorded = true
      if (!metrics || !requestedGenerationID) return
      try {
        // Any call whose provider is known has an endpoint to label, early ends included.
        const label = metrics.provider
          ? await context.readEndpointLabel?.(db, routeAssignment.model, metrics.provider)
          : undefined
        await recordAssignmentGenerationMetrics(db, {
          userId: caller.id,
          scopeID: assignment.scopeID,
          assignmentID: assignment.assignmentID,
          metrics: { ...metrics, startedAt: new Date(startedAt), ...label },
        })
      } catch {
        console.error("[arena-service] Arena generation metrics could not be recorded")
      }
    }
    recordFailure = (outcome) => recordCall({ generationID, outcome })
    const sending = context.fetch(upstream, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
    })
    // A single-agent turn's scopeID is its singleAgentRatings record's _id (`ensureSingleAgentRating`
    // in opencode), so its captures join to the rating the way a battle's join to its turn.
    capture = context.captureGenerations
      ? generationCapture(
          db,
          { userId: caller.id, ...assignment, generationID, model: routeAssignment.model.slug, endpoint },
          context.now,
        )
      : undefined
    capture?.request(budget.body)
    let response = await sending
    upstreamStatus = response.status
    // Awaited so a body that fails to read or parse still gets the 502 below.
    const refusal = {
      userId: caller.id,
      scopeID: assignment.scopeID,
      assignmentID: assignment.assignmentID,
      generationID,
      model: routeAssignment.model.slug,
    }
    const unpinned = (body: Record<string, unknown>) => ({ ...body, provider: routeAssignment.model.routing })
    // After each refusal, try every fix that has not run yet: a file-input refusal can take two
    // (without encrypted reasoning, then OCR), plus one each for output, Gemini and a busy provider.
    let geminiRequestRewritten = false
    type BusyRoute = { status: number; retryAfter: string | null }
    let providerLeftOut = false
    let busyRoute: BusyRoute | undefined
    const nextRetry = async (): Promise<
      { request: Record<string, unknown>; refusal: string; step?: FileInputStep; busy?: BusyRoute } | undefined
    > => {
      if (request.signal.aborted) return undefined
      const file = await fileInputRetry(budget.request, endpoint, response, unpinned, keepReasoning)
      if (file) return file
      // A model's largest output can exclude the only available host. Keep every routing constraint
      // and retry once at the fallback. Subsequent rewrites inherit the smaller request.
      if (budget.output > DEFAULT_MODEL_OUTPUT_LIMIT) {
        const refusal = await routingRefusal(response, "parameters")
        if (refusal) return { request: withOutputLimit(budget.request, endpoint, DEFAULT_MODEL_OUTPUT_LIMIT), refusal }
      }
      if (endpoint === "chat" && !geminiRequestRewritten) {
        const rewritten = await geminiRequestRetry(budget.request, response)
        if (rewritten) {
          geminiRequestRewritten = true
          return rewritten
        }
      }
      if (providerLeftOut) return undefined
      const fallback = await providerFallbackRetry(budget.request, response, routeAssignment.model)
      if (!fallback) return undefined
      providerLeftOut = true
      return { ...fallback, busy: { status: response.status, retryAfter: response.headers.get("retry-after") } }
    }
    let fileStep: FileInputStep | undefined
    let retry = await nextRetry()
    for (let retries = 0; retries < 5 && retry; retries++) {
      if (
        providerContentRefusal(response.status, retry.refusal) ||
        providerConversationBlocked(response.status, retry.refusal) ||
        request.signal.aborted
      )
        break
      fileStep = retry.step ?? fileStep
      logRefusal(refusal, response.status, retry.refusal)
      capture?.record(retry.refusal)
      await capture?.finish("failed", response.status)
      const retryBudget = await prepare(retry.request)
      if (retryBudget instanceof Response) return retryBudget
      if (capture) {
        // Keep the first attempt under its own ID. The client's generation ID must still load the
        // actual final request, so captures, usage metrics and replay recovery describe the same call.
        const refused = generationCapture(
          db,
          {
            ...refusal,
            endpoint,
            generationID: `gen_${randomUUID().replaceAll("-", "")}`,
            retriedByGenerationID: generationID,
          },
          context.now,
        )
        refused.request(budget.body)
        refused.record(retry.refusal)
        await refused.finish("failed", response.status)
      }
      request.signal.throwIfAborted()
      await response.body?.cancel()
      busyRoute = retry.busy
      budget = retryBudget
      if (capture) {
        capture = generationCapture(db, { ...refusal, endpoint }, context.now)
        capture.request(budget.body)
      }
      upstreamStatus = undefined
      response = await context.fetch(upstream, {
        method: request.method,
        headers,
        body: new TextEncoder().encode(budget.body).buffer,
        signal: request.signal,
      })
      upstreamStatus = response.status
      retry = await nextRetry()
    }
    // Only a step that got an answer is worth starting from next time.
    if (fileStep && response.ok) {
      await recordFileInputStep(db, calibrationKey, fileStep, context.now()).catch(() => {
        console.error("[arena-service] Arena file input step could not be recorded")
      })
    }
    const recordMeasuredInput = async (metrics: StoredGenerationMetrics | undefined) => {
      const promptTokens = metrics?.usage?.promptTokens
      if (!promptTokens || !needsCalibration(budget.input, limits.compactAt)) return
      await recordCalibration(db, calibrationKey, { estimate: budget.input, promptTokens }).catch(() => {
        console.error("[arena-service] Arena request calibration could not be recorded")
      })
    }
    // Both writes finish before the stream closes, so they run side by side.
    const recordMetrics = async (metrics: StoredGenerationMetrics | undefined) => {
      await Promise.all([recordCall(metrics), recordMeasuredInput(metrics)])
    }
    const recovery = () =>
      context.streamRecovery && requestedGenerationID
        ? replayRecorder(db, { userId: caller.id, ...assignment, generationID: requestedGenerationID }, context.now)
        : undefined
    const started = capture
    const responseCapture = started && {
      record: started.record,
      finish: (state: CaptureState) => started.finish(state, response.status),
    }
    return await sanitizeAssignedResponse(
      response,
      refusal,
      reasoning,
      budget.output,
      startedAt,
      recordMetrics,
      recovery,
      responseCapture,
      request.signal,
      busyRoute,
      uniformThinking,
    )
  } catch (error) {
    // A rejected fetch, an unreadable body or malformed JSON: close the call with what it ended as.
    const outcome = request.signal.aborted ? "cancelled" : "failed"
    await Promise.all([capture?.finish(outcome, upstreamStatus), recordFailure?.(outcome)])
    if (await context.networkUnavailable?.(error)) return Response.json(networkUnavailableError(), { status: 503 })
    console.error("[arena-service] OpenRouter proxy failed")
    return Response.json({ error: { message: "OpenRouter request failed" } }, { status: 502 })
  }
}

/**
 * Sends one small tool-carrying request per profile with the fields `assignedRouting` adds. Under
 * `require_parameters` OpenRouter refuses a field a model's providers lack for that model's draws
 * only, and the refusal tells the voter which model it is. The catalog check cannot show that, so
 * run this before a pool change ships. It pays for one call per profile, and one or two more for a
 * profile that collects logprobs.
 */
export async function probeRouting(pool: ModelPool, apiKey: string, execute: Fetch = fetch) {
  for (const profile of pool) {
    const response = await execute("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...assignedRouting(profile, undefined, randomUUID()),
        ...logprobRequest(profile, "chat"),
        messages: [{ role: "user", content: "Reply with OK." }],
        tools: [{ type: "function", function: { name: "noop", parameters: { type: "object", properties: {} } } }],
        stream: false,
      }),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => "")
      throw new Error(
        `Arena contestant refused the proxy's routing fields: ${profile.displayName} (${response.status}) ${detail.slice(0, MAX_LOGGED_REFUSAL)}`,
      )
    }
    if (profile.topLogprobs !== undefined) await probeLogprobs(profile, apiKey, execute)
  }
}

/**
 * Whether a profile that collects logprobs gets them back. The catalog can list them for a model
 * whose provider sends `null` (Grok), which validation cannot see. The call has no tools, so the
 * model answers in text, and it runs twice because a provider can skip them on a single call.
 */
async function probeLogprobs(profile: ModelProfile, apiKey: string, execute: Fetch) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await execute("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...assignedRouting(profile, undefined, randomUUID()),
        ...logprobRequest(profile, "chat"),
        messages: [{ role: "user", content: "Reply with OK." }],
        stream: false,
      }),
    })
    const body = await response.text().catch(() => "")
    if (response.ok && visibleLogprobs(body)) return
  }
  throw new Error(`Arena contestant returned no logprobs: ${profile.displayName}`)
}
