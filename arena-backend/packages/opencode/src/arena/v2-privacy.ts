import { blindCallID, callMessageID } from "./tool-call-id"
import {
  contentFilterMessage,
  conversationBlockedMessage,
  requestTooLargeMessage,
  paymentMessage,
  singleAgentAllowanceMessage,
} from "@agent-duel/arena-service/request-error"
import { REDACTED_THINKING } from "@agent-duel/arena-service/reasoning"
import { ARENA_OFFLINE_MESSAGE } from "@/session/retry"
import { ArenaResponseRecovery } from "./response-recovery"

const OPAQUE_PROVIDER = "arena"
const OPAQUE_MODEL = "contestant"
const CATALOG_KEYS = new Set(["models", "providers", "catalog", "modelcatalog", "providercatalog"])
const PRIVATE_KEYS = new Set([
  // Provider replay data: `native` since OpenCode 2.1, `providerState`/`providerResultState` before it.
  "native",
  "providerstate",
  "providerresultstate",
  "rawfinish",
  "rawproviderstate",
  "reasoningdetails",
  "identity",
  "requestmetadata",
  "replaymetadata",
])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function keyName(key: string) {
  return key.replace(/[-_]/g, "").toLowerCase()
}

function opaqueModelID(value: unknown) {
  // The Arena router uses two deliberately opaque model classes. Keep that
  // distinction so the normal-turn size survives a history round-trip.
  return value === "medium" ? "medium" : OPAQUE_MODEL
}

/** The parts of an error that the client never sees. */
export interface HiddenError {
  readonly message: string
  readonly name?: string
  readonly type?: string
  readonly statusCode?: number
}

// Set only for the duration of one synchronous `sanitizeV2` call.
let reportHidden: ((error: HiddenError) => void) | undefined

function safeError(value: unknown) {
  const text =
    typeof value === "string" ? value : record(value) && typeof value.message === "string" ? value.message : ""
  const data = record(value) && record(value.data) ? value.data : undefined
  const statusCode = data && typeof data.statusCode === "number" ? data.statusCode : undefined
  const responseBody = data && typeof data.responseBody === "string" ? data.responseBody : undefined
  if (record(value) && value.type === "provider.content-filter")
    return { type: value.type, message: contentFilterMessage }
  if (record(value) && value.name === "ContentFilterError")
    return { name: value.name, data: { message: contentFilterMessage } }
  const message = (() => {
    for (const neutral of [
      conversationBlockedMessage,
      requestTooLargeMessage,
      singleAgentAllowanceMessage,
      ArenaResponseRecovery.IDLE_EXHAUSTED,
      ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED,
    ]) {
      if (text === neutral || data?.message === neutral) return neutral
    }
    if (statusCode === 402) return paymentMessage(statusCode, responseBody) ?? "The agent could not complete this run."
    const lower = text.toLowerCase()
    if (lower.includes("offline") || lower.includes("network") || lower.includes("connection refused")) {
      return ARENA_OFFLINE_MESSAGE
    }
    if (lower.includes("payment") || lower.includes("billing") || lower.includes("credit") || lower.includes("quota")) {
      return paymentMessage(402, undefined) ?? "The agent could not complete this run."
    }
    return "The agent could not complete this run."
  })()
  const original = text || (data && typeof data.message === "string" ? data.message : "")
  if (original && original !== message && reportHidden) {
    reportHidden({
      message: original,
      ...(record(value) && typeof value.name === "string" ? { name: value.name } : {}),
      ...(record(value) && typeof value.type === "string" ? { type: value.type } : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
    })
  }
  if (record(value)) {
    const output: Record<string, unknown> = {}
    if (typeof value.name === "string") output.name = value.name
    if (typeof value.type === "string") output.type = value.type
    output.message = message
    if (record(value.data)) {
      const data: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value.data)) {
        const normalized = keyName(key)
        if (
          normalized === "responsebody" ||
          normalized === "responseheaders" ||
          normalized === "metadata" ||
          normalized.includes("provider") ||
          normalized.includes("identity") ||
          PRIVATE_KEYS.has(normalized)
        ) {
          continue
        }
        data[key] = normalized === "message" ? message : item
      }
      data.message = message
      output.data = data
    }
    return output
  }
  return message
}

function zeroNumbers(value: unknown): unknown {
  if (typeof value === "number") return 0
  if (Array.isArray(value)) return value.map(zeroNumbers)
  if (!record(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, zeroNumbers(item)]))
}

function sanitizeModel(value: unknown): unknown {
  if (!record(value)) return { id: OPAQUE_MODEL, providerID: OPAQUE_PROVIDER }
  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    const normalized = keyName(key)
    if (normalized === "id" || normalized === "modelid" || normalized === "model") output[key] = opaqueModelID(item)
    else if (normalized === "providerid" || normalized === "provider") output[key] = OPAQUE_PROVIDER
    else if (normalized === "name") output[key] = "Arena model"
    else if (normalized === "family") output[key] = "arena"
    else if (normalized === "package") output[key] = ""
    else if (normalized === "canonical") output[key] = OPAQUE_PROVIDER
    else if (!PRIVATE_KEYS.has(normalized) && !CATALOG_KEYS.has(normalized)) output[key] = sanitize(item, key)
  }
  if (!("id" in output) && !("modelID" in output) && !("modelId" in output)) output.id = OPAQUE_MODEL
  if (!("providerID" in output) && !("providerId" in output)) output.providerID = OPAQUE_PROVIDER
  return output
}

function isModelInfo(value: Record<string, unknown>) {
  return "modelID" in value || "capabilities" in value || "variants" in value
}

function isProviderInfo(value: Record<string, unknown>) {
  return "activation" in value && "package" in value
}

function sanitizeProvider(value: Record<string, unknown>) {
  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    const normalized = keyName(key)
    if (normalized === "id" || normalized === "canonical" || normalized === "providerid") output[key] = OPAQUE_PROVIDER
    else if (normalized === "name") output[key] = "Arena"
    else if (normalized === "package") output[key] = ""
    else if (normalized === "integrationid") continue
    else if (normalized === "settings" || normalized === "headers" || normalized === "body") continue
    else if (!PRIVATE_KEYS.has(normalized) && !CATALOG_KEYS.has(normalized)) output[key] = sanitize(item, key)
  }
  if (!("id" in output)) output.id = OPAQUE_PROVIDER
  if (!("name" in output)) output.name = "Arena"
  if (!("package" in output)) output.package = ""
  return output
}

function isToolState(value: Record<string, unknown>) {
  return (
    typeof value.status === "string" && ["streaming", "pending", "running", "completed", "error"].includes(value.status)
  )
}

function sanitize(value: unknown, parentKey = "", inTool = false, owner?: string): unknown {
  if (typeof value === "string") {
    return keyName(parentKey) === "reasoning" || keyName(parentKey) === "thinking" ? REDACTED_THINKING : value
  }
  if (typeof value !== "object" || value === null) return value
  if (Array.isArray(value)) return value.map((item) => sanitize(item, parentKey, inTool, owner))

  const object = value as Record<string, unknown>
  if (isModelInfo(object)) return sanitizeModel(object)
  if (isProviderInfo(object)) return sanitizeProvider(object)
  const output: Record<string, unknown> = {}
  const scope = callMessageID(object) ?? owner
  const objectType = typeof object.type === "string" ? keyName(object.type) : ""
  const nativeReasoningDelta = objectType === "session.reasoning.delta"
  const nativeReasoningEnded = objectType === "session.reasoning.ended"
  const nativeSessionError = objectType === "session.error"
  const nativeToolEvent = objectType.startsWith("session.tool.")
  for (const [key, item] of Object.entries(object)) {
    const normalized = keyName(key)
    if (CATALOG_KEYS.has(normalized)) continue
    if (PRIVATE_KEYS.has(normalized)) continue
    if (normalized === "cost" || normalized === "tokens" || normalized === "usage") {
      output[key] = zeroNumbers(item)
      continue
    }
    if (normalized === "reasoning" || normalized === "thinking") {
      output[key] = typeof item === "string" ? REDACTED_THINKING : sanitize(item, key, false, scope)
      continue
    }
    if (normalized === "text" && objectType === "reasoning") {
      output[key] = REDACTED_THINKING
      continue
    }
    if (normalized === "error" || normalized === "providererror" || normalized === "rawerror") {
      output[key] = safeError(item)
      continue
    }
    if (
      normalized === "data" &&
      record(item) &&
      (nativeReasoningDelta || nativeReasoningEnded || nativeSessionError || nativeToolEvent)
    ) {
      const data = sanitize(item, key, inTool, scope) as Record<string, unknown>
      if (nativeToolEvent && typeof item.id === "string") data.id = blindCallID(item.id, callMessageID(item) ?? scope)
      if (nativeReasoningDelta && "delta" in item) data.delta = REDACTED_THINKING
      if (nativeReasoningEnded && "text" in item) data.text = REDACTED_THINKING
      if (nativeSessionError && "error" in item) data.error = safeError(item.error)
      output[key] = data
      continue
    }
    if ((normalized === "model" || normalized === "modelref") && record(item)) {
      output[key] = sanitizeModel(item)
      continue
    }
    if (normalized === "modelid") {
      output[key] = opaqueModelID(item)
      continue
    }
    if (normalized === "providerid" || normalized === "provider") {
      output[key] = OPAQUE_PROVIDER
      continue
    }
    if (
      normalized === "callid" ||
      normalized === "toolcallid" ||
      (normalized === "id" && (inTool || objectType === "tool"))
    ) {
      output[key] = blindCallID(typeof item === "string" ? item : JSON.stringify(item), scope)
      continue
    }
    if (normalized === "state") {
      if (!record(item) || !isToolState(item)) continue
      output[key] = sanitize(item, key, true, scope)
      continue
    }
    if (normalized === "metadata" && record(item)) {
      const metadata: Record<string, unknown> = {}
      for (const [metadataKey, metadataValue] of Object.entries(item)) {
        const metadataName = keyName(metadataKey)
        if (PRIVATE_KEYS.has(metadataName) || metadataName.includes("provider") || metadataName.includes("identity"))
          continue
        metadata[metadataKey] = sanitize(metadataValue, metadataKey, inTool, scope)
      }
      output[key] = metadata
      continue
    }
    output[key] = sanitize(item, key, inTool || normalized === "tool", scope)
  }
  return output
}

/**
 * Sanitize native OpenCode v2 history and event envelopes at the Arena client boundary.
 * `onHiddenError` receives the original text of every error the client gets only generic text for.
 */
export function sanitizeV2<T>(value: T, onHiddenError?: (error: HiddenError) => void): T {
  const previous = reportHidden
  // A session error passes through `safeError` twice. Report each error once per call.
  const reported = new Set<string>()
  reportHidden = onHiddenError
    ? (error) => {
        const key = JSON.stringify(error)
        if (reported.has(key)) return
        reported.add(key)
        onHiddenError(error)
      }
    : undefined
  try {
    return sanitize(value) as T
  } finally {
    reportHidden = previous
  }
}

export { OPAQUE_MODEL, OPAQUE_PROVIDER }
