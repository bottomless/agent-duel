import type { Message, NativeMetadata } from "@opencode/ai"
import { AssistantMessage } from "@opencode/ai/effect"
import type { SessionMessage } from "@opencode/schema/session-message"
import { REDACTED_THINKING } from "@agent-duel/arena-service/reasoning"

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// Only call at an assignment/scope boundary. Text and tool payloads never pass through this cleaner.
function expiredState(value: unknown): unknown {
  if (typeof value === "string") return value.startsWith("arena_reasoning_v1.") ? undefined : value
  if (Array.isArray(value)) {
    const kept = value.map(expiredState).filter((item) => item !== undefined)
    if (kept.every((item, index) => item === value[index]) && kept.length === value.length) return value
    return kept.length ? kept : undefined
  }
  if (!record(value)) return value
  if (value.id === "arena_redacted_thinking") return undefined
  if (
    value.type === "reasoning.encrypted" &&
    typeof value.data === "string" &&
    value.data.startsWith("arena_reasoning_v1.")
  )
    return undefined
  const entries = Object.entries(value)
  const cleaned = entries.map(([key, item]) => [key, expiredState(item)] as const)
  if (cleaned.every(([, item], index) => item === entries[index][1])) return value
  const kept = Object.fromEntries(cleaned.filter(([, item]) => item !== undefined))
  return Object.keys(kept).length ? kept : undefined
}

function expireState(state: Record<string, unknown> | undefined) {
  const kept = expiredState(state)
  return record(kept) ? kept : undefined
}

/** Copies cross assignments; the source must retain replay state for retry and Resume. */
export function expireCopiedReasoning(message: SessionMessage.Info): SessionMessage.Info {
  if (message.type !== "assistant" || message.model.providerID !== "arena") return message
  return {
    ...message,
    native: expireState(message.native),
    // A tool's call and result data share `native`.
    content: message.content.map((part) => ({ ...part, native: expireState(part.native) })),
  }
}

/** The same object when nothing expired, so an unchanged part needs no copy. */
function expireMetadata(metadata: NativeMetadata | undefined): NativeMetadata | undefined {
  if (metadata === undefined) return undefined
  const entries = Object.entries(metadata)
  const cleaned = entries.map(([provider, state]) => [provider, expireState(state)] as const)
  if (cleaned.every(([, state], index) => state === entries[index][1])) return metadata
  const kept = Object.fromEntries(
    cleaned.flatMap(([provider, state]) => (state === undefined ? [] : [[provider, state] as const])),
  )
  return Object.keys(kept).length ? kept : undefined
}

type AssistantPart = AssistantMessage["content"][number]

function expiredContent(content: AssistantMessage["content"]): AssistantMessage["content"] {
  const kept = content.flatMap((part): AssistantPart[] => {
    if (part.type === "reasoning" && part.text.replaceAll(REDACTED_THINKING, "").trim() === "") return []
    return [expirePart(part)]
  })
  return kept.length === content.length && kept.every((part, index) => part === content[index]) ? content : kept
}

// Request hooks see provider metadata as `providerMetadata` (Core's `SessionHookMessage`); a part rebuilt with the
// `@opencode/ai` constructors carries it as `native`. Either key is cleaned.
function expirePart(part: AssistantPart): AssistantPart {
  const view = part as AssistantPart & { readonly native?: NativeMetadata; readonly providerMetadata?: NativeMetadata }
  let next: AssistantPart = part
  if ("native" in view) {
    const native = expireMetadata(view.native)
    if (native !== view.native) next = { ...next, native } as AssistantPart
  }
  if ("providerMetadata" in view) {
    const providerMetadata = expireMetadata(view.providerMetadata)
    if (providerMetadata !== view.providerMetadata) next = Object.assign({}, next, { providerMetadata })
  }
  return next
}

/** Battle-off changes scope on each prompt. Do not mutate its canonical rows or transcript hash. */
export function reasoningContext(messages: Message[], fromMessageID?: string): Message[] {
  return messages.flatMap((message): Message[] => {
    if (message.role !== "assistant") return [message]
    const expired = fromMessageID !== undefined && message.id !== undefined && String(message.id) < fromMessageID
    const content = expired ? expiredContent(message.content) : message.content
    // Moonshot rejects an assistant with no reply or tool call, even if reasoning remains.
    const hasReply = content.some(
      (part) => part.type !== "reasoning" && (part.type !== "text" || part.text.trim().length > 0),
    )
    if (!hasReply) return []
    // This runs on every request for every assistant since the checkpoint, and the class
    // constructor parses the whole message, so rebuild only one that expiry changed.
    return content === message.content ? [message] : [new AssistantMessage({ ...message, content })]
  })
}
