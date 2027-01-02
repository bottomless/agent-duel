import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto"
import { deflateRawSync, inflateRawSync } from "node:zlib"

export const REDACTED_THINKING = "[Thinking redacted]"
const prefix = "arena_reasoning_v1."
const markerID = "arena_redacted_thinking"
const plaintextFields = ["reasoning", "reasoning_content"]
const fields = new Set([...plaintextFields, "reasoning_details"])
// Count incoming serialized bytes, including metadata, rather than retaining an entire step.
// A single upstream chunk can exceed this limit; it is sealed immediately.
const batchBytes = 64 * 1024
// A uniform stream seals once a reply ends its thinking, and earlier only past this size.
const uniformBatchBytes = 1024 * 1024

/** The smallest envelopes of a uniform stream, in bytes. Larger ones double them until they fit. */
type EnvelopeSizes = { readonly first: number; readonly later: number }

// The first envelope of a reply holds nearly all its thinking, and a later one what a provider signs with
// a call or the finish. These sizes fit nearly every reply (measured in December 2026).
const usualEnvelopes: EnvelopeSizes = { first: 8 * 1024, later: 2 * 1024 }
// Every request of a tool loop carries the envelopes of its earlier steps, and a hosted request holds
// 4.5 MB. The switch depends on the size of the request alone.
const longLoopEnvelopes: EnvelopeSizes = { first: 1024, later: 512 }
const longLoopRequestBytes = 2 * 1024 * 1024

/** The envelope sizes for a uniform reply to a request of this many bytes. */
export function envelopeSizes(requestBytes: number) {
  return requestBytes > longLoopRequestBytes ? longLoopEnvelopes : usualEnvelopes
}

type Binding = { readonly userId: string; readonly scopeID: string; readonly assignmentID: string }
type Packet = {
  kind: "chat" | "responses"
  value: Record<string, unknown>
  stream: boolean
  rendered: string
  plaintextDeduplicated?: boolean
  /** Absent on legacy or unsigned packets. Null means the upstream did not identify the signer. */
  signatureProvider?: string | null
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function marker(text: string) {
  return { type: "reasoning.text", text, format: "unknown", id: markerID }
}

/** The event a uniform stream opens with, and repeats without text while the model has nothing to show. */
export function thinkingEvent(generationID: string, first: boolean) {
  const delta = {
    role: "assistant",
    content: "",
    reasoning: REDACTED_THINKING,
    reasoning_details: [marker(first ? REDACTED_THINKING : "")],
  }
  return { id: generationID, choices: [{ index: 0, delta, finish_reason: null }] }
}

// A padded packet starts with this byte, and one that is not with the `{` of its JSON.
const PADDED = 1
const PADDED_HEADER = 5

/**
 * Compresses a packet and fills it up to the next step, so envelopes come in a few fixed sizes.
 * Compressed, most thinking fits the smallest one.
 */
function padded(packet: Packet, minimum: number) {
  const compressed = deflateRawSync(JSON.stringify(packet))
  const size = PADDED_HEADER + compressed.length
  const bytes = Buffer.alloc(minimum * 2 ** Math.max(0, Math.ceil(Math.log2(size / minimum))))
  bytes.writeUInt8(PADDED)
  bytes.writeUInt32BE(compressed.length, 1)
  compressed.copy(bytes, PADDED_HEADER)
  return bytes
}

function packetText(bytes: Buffer) {
  if (bytes[0] !== PADDED) return bytes.toString()
  return inflateRawSync(bytes.subarray(PADDED_HEADER, PADDED_HEADER + bytes.readUInt32BE(1))).toString()
}

function reasoningDetails(value: Record<string, unknown>): unknown[] {
  return Array.isArray(value.reasoning_details) ? value.reasoning_details : []
}

// The same signed blocks `signed` looks for: an encrypted detail, or a `signature` on a text detail.
function unsignedDetails(details: unknown[]) {
  return details.flatMap((detail: unknown) => {
    if (!record(detail)) return [detail]
    if (detail.type === "reasoning.encrypted") return []
    if (detail.signature === undefined) return [detail]
    const { signature: _signature, ...unsigned } = detail
    return [unsigned]
  })
}

function signed(packet: Packet) {
  if (packet.kind === "responses") {
    const content = packet.value.encrypted_content
    return typeof content === "string" && content.length > 0
  }
  return reasoningDetails(packet.value).some(
    (detail) =>
      record(detail) &&
      ((typeof detail.signature === "string" && detail.signature.length > 0) ||
        (detail.type === "reasoning.encrypted" && typeof detail.data === "string" && detail.data.length > 0)),
  )
}

function appendPlaintext(target: Record<string, unknown>, value: Record<string, unknown>) {
  for (const field of plaintextFields) {
    const text = value[field]
    if (typeof text !== "string") continue
    const previous = target[field]
    target[field] = typeof previous === "string" ? previous + text : text
  }
}

function renderedReasoning(value: Record<string, unknown>, details: unknown[]) {
  if (details.length === 0) return typeof value.reasoning === "string" ? value.reasoning : ""
  return details
    .map((detail: unknown) => {
      if (!record(detail)) return ""
      if (detail.type === "reasoning.text" && typeof detail.text === "string") return detail.text
      if (detail.type === "reasoning.summary" && typeof detail.summary === "string") return detail.summary
      return ""
    })
    .join("")
}

/**
 * The engine must echo original reasoning (including late signatures) during tool continuation.
 * Seal it at the cloud boundary instead of disabling thinking or forwarding provider-shaped blocks.
 * Authenticated envelopes need no per-token database writes and survive cloud function restarts.
 *
 * With `uniform`, every reply carries envelopes of these sizes at the same points, empty ones included,
 * and the stream sends its own thinking events (`thinkingEvent`) in place of one marker per provider chunk.
 */
export function createReasoningRedactor(apiKey: string, binding: Binding, modelSlug?: string, uniform?: EnvelopeSizes) {
  const gemini = modelSlug?.startsWith("google/gemini-")
  let responseProvider: string | null | undefined
  const key = createHash("sha256").update("arena-reasoning-v1\0").update(apiKey).digest()
  const aad = Buffer.from(JSON.stringify([binding.userId, binding.scopeID, binding.assignmentID]))
  const marked = new Set<number>()
  const textStarted = new Set<number>()
  const enveloped = new Map<number, Set<string>>()
  const buffered = new Map<number, { value: Record<string, unknown>; rendered: string; bytes: number }>()

  function id(value: string) {
    return "rs_arena_" + createHmac("sha256", key).update(aad).update(value).digest("hex").slice(0, 32)
  }

  function seal(packet: Packet, minimum = uniform?.later) {
    if (gemini && signed(packet)) packet.signatureProvider = responseProvider ?? null
    const nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    cipher.setAAD(aad)
    const encrypted = Buffer.concat([
      cipher.update(minimum === undefined ? JSON.stringify(packet) : padded(packet, minimum)),
      cipher.final(),
    ])
    return prefix + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")
  }

  // An envelope sealed for another scope (an earlier single-agent message), assignment, account, or
  // server key does not open. Callers drop it: it reveals nothing, and only the current tool loop
  // needs its reasoning back.
  function open(token: string, kind: Packet["kind"]): Packet | undefined {
    try {
      const bytes = Buffer.from(token.slice(prefix.length), "base64url")
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
      decipher.setAAD(aad)
      decipher.setAuthTag(bytes.subarray(12, 28))
      const decoded: unknown = JSON.parse(
        packetText(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])),
      )
      if (
        !record(decoded) ||
        !record(decoded.value) ||
        typeof decoded.stream !== "boolean" ||
        typeof decoded.rendered !== "string" ||
        decoded.kind !== kind
      )
        return undefined
      const signer =
        gemini && (typeof decoded.signatureProvider === "string" || decoded.signatureProvider === null)
          ? { signatureProvider: decoded.signatureProvider }
          : {}
      return {
        kind,
        value: decoded.value,
        stream: decoded.stream,
        rendered: decoded.rendered,
        plaintextDeduplicated: decoded.plaintextDeduplicated === true,
        ...signer,
      }
    } catch {
      return undefined
    }
  }

  /**
   * The smallest size of the envelope due with this chunk, or undefined when none is. The first output,
   * the first tool call and the finish each carry one. The SDK keeps the details it has by then with the
   * reasoning, the first tool call and the finish, so later thinking can wait for the next of these points.
   */
  function envelopeDue(sizes: EnvelopeSizes, choice: number, text: boolean, tool: boolean, finished: boolean) {
    const seen = enveloped.get(choice) ?? new Set<string>()
    enveloped.set(choice, seen)
    const before = seen.size
    if (text || tool) seen.add("output")
    if (tool) seen.add("tool")
    if (finished) seen.add("finish")
    return seen.size === before ? undefined : before === 0 ? sizes.first : sizes.later
  }

  function redactMessage(message: Record<string, unknown>, stream: boolean, choice: number, finished = false) {
    const afterText = stream && textStarted.has(choice)
    if (stream && typeof message.content === "string" && message.content.length > 0) textStarted.add(choice)
    const reasoning = Object.fromEntries(
      [...fields].filter((field) => message[field] !== undefined).map((field) => [field, message[field]]),
    )
    const safe = Object.fromEntries(Object.entries(message).filter(([field]) => !fields.has(field)))
    const hasReasoning = Object.values(reasoning).some((value) =>
      Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.length > 0,
    )
    const chunkDetails = reasoningDetails(reasoning)
    const rendered = afterText ? "" : renderedReasoning(reasoning, chunkDetails)
    let packet: Packet | undefined
    let minimum: number | undefined
    if (stream) {
      if (hasReasoning) {
        const pending = buffered.get(choice) ?? { value: {}, rendered: "", bytes: 0 }
        // Prefer provider details only for the chunk that supplied them. A batch can also
        // contain plaintext-only chunks, which cannot be recovered from its merged details.
        if (chunkDetails.length > 0) {
          const details = reasoningDetails(pending.value)
          mergeDetails(details, chunkDetails, true)
          pending.value.reasoning_details = details
        } else appendPlaintext(pending.value, reasoning)
        pending.rendered += rendered
        pending.bytes += Buffer.byteLength(JSON.stringify(reasoning))
        buffered.set(choice, pending)
      }
      const text = typeof message.content === "string" && message.content.length > 0
      const tool = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      minimum = uniform && envelopeDue(uniform, choice, text, tool, finished)
      const due = minimum !== undefined
      const pending = buffered.get(choice) ?? (due ? { value: {}, rendered: "", bytes: 0 } : undefined)
      if (
        pending &&
        (due || finished || pending.bytes >= (uniform ? uniformBatchBytes : batchBytes) || (!uniform && (text || tool)))
      ) {
        packet = {
          kind: "chat",
          value: pending.value,
          rendered: pending.rendered,
          stream: true,
          plaintextDeduplicated: true,
        }
        buffered.delete(choice)
      }
    } else if (hasReasoning || uniform) packet = { kind: "chat", value: reasoning, stream: false, rendered }
    const marks = uniform ? !stream : hasReasoning
    if (!marks && !packet) return safe
    const details: Record<string, unknown>[] = []
    // Empty markers keep reasoning progress flowing without repeating visible text or
    // making one encrypted continuation envelope for every provider token.
    if (marks) {
      details.push(marker(!stream || !marked.has(choice) ? REDACTED_THINKING : ""))
      marked.add(choice)
    }
    if (packet) details.push({ type: "reasoning.encrypted", data: seal(packet, minimum), format: "unknown" })
    return { ...safe, reasoning: REDACTED_THINKING, reasoning_details: details }
  }

  function flush() {
    const choices = [...buffered.keys()].map((index) => ({
      index,
      delta: redactMessage({}, true, index, true),
      finish_reason: null,
    }))
    return choices.length ? { choices } : undefined
  }

  function clear() {
    responseProvider = undefined
    buffered.clear()
    marked.clear()
    textStarted.clear()
    enveloped.clear()
  }

  function redactItem(item: Record<string, unknown>, stream: boolean) {
    return {
      type: "reasoning",
      ...(typeof item.id === "string" ? { id: id(item.id) } : {}),
      summary: [{ type: "summary_text", text: REDACTED_THINKING }],
      encrypted_content: seal({ kind: "responses", value: item, stream, rendered: "" }),
      ...(typeof item.status === "string" ? { status: item.status } : {}),
    }
  }

  function redact(value: unknown, stream = false, provider?: string): unknown {
    if (provider) {
      // A signature can sit in a batch until a later SSE event. A conflicting label on the
      // flush event cannot identify which endpoint signed that batch.
      if (responseProvider === undefined) responseProvider = provider
      else if (responseProvider !== provider) responseProvider = null
    }
    if (Array.isArray(value)) return value.map((item) => redact(item, stream))
    if (!record(value)) return value
    if (value.type === "reasoning") return redactItem(value, stream)
    const type = typeof value.type === "string" ? value.type : ""
    if (type.startsWith("response.reasoning")) {
      const safe = { ...value }
      if (typeof safe.item_id === "string") safe.item_id = id(safe.item_id)
      for (const field of ["delta", "text"]) if (typeof safe[field] === "string") safe[field] = REDACTED_THINKING
      if (record(safe.part)) safe.part = { type: "summary_text", text: REDACTED_THINKING }
      return safe
    }
    const safe: Record<string, unknown> = { ...value }
    if (Array.isArray(value.choices)) {
      safe.choices = value.choices.map((choice) => {
        if (!record(choice)) return choice
        const index = typeof choice.index === "number" ? choice.index : 0
        return {
          ...choice,
          ...(record(choice.delta) || (stream && choice.finish_reason != null)
            ? {
                delta: redactMessage(
                  record(choice.delta) ? choice.delta : {},
                  stream,
                  index,
                  choice.finish_reason != null,
                ),
              }
            : {}),
          ...(record(choice.message) ? { message: redactMessage(choice.message, false, index) } : {}),
        }
      })
    }
    for (const field of ["output", "item", "response", "data"]) {
      if (safe[field] !== undefined) safe[field] = redact(safe[field], stream)
    }
    return safe
  }

  // Match the OpenRouter SDK's streaming accumulator: text fragments share a block;
  // signatures can arrive in the final fragment, while encrypted/summary blocks stay ordered.
  function mergeDetails(target: unknown[], incoming: unknown[], stream: boolean) {
    for (const detail of incoming) {
      const previous = target.at(-1)
      if (
        stream &&
        record(detail) &&
        detail.type === "reasoning.text" &&
        record(previous) &&
        previous.type === "reasoning.text"
      ) {
        previous.text = String(previous.text ?? "") + String(detail.text ?? "")
        if (!previous.signature && detail.signature !== undefined) previous.signature = detail.signature
        if (!previous.format && detail.format !== undefined) previous.format = detail.format
      } else target.push(structuredClone(detail))
    }
  }

  // A packet another signer than `keep` signed loses its signatures. The text stays.
  function dropped(packet: Packet, keep: string | undefined) {
    return keep !== undefined && typeof packet.signatureProvider === "string" && packet.signatureProvider !== keep
  }

  function track(packet: Packet, signers: Set<string | null> | undefined) {
    if (packet.signatureProvider !== undefined) signers?.add(packet.signatureProvider)
  }

  function restoreMessage(message: Record<string, unknown>, signers?: Set<string | null>, keep?: string) {
    if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) return message
    const details: unknown[] = []
    const restored: Record<string, unknown> = { ...message }
    for (const field of fields) delete restored[field]
    let redacted = false
    let rendered = ""
    for (const detail of message.reasoning_details) {
      if (record(detail) && detail.id === markerID) {
        redacted = true
        continue
      }
      if (!record(detail) || typeof detail.data !== "string" || !detail.data.startsWith(prefix)) {
        details.push(detail)
        continue
      }
      redacted = true
      const packet = open(detail.data, "chat")
      if (!packet) continue
      rendered += packet.rendered
      const drop = dropped(packet, keep)
      if (!drop) track(packet, signers)
      const packetDetails = drop ? unsignedDetails(reasoningDetails(packet.value)) : reasoningDetails(packet.value)
      // Older envelopes and JSON replies did not filter plaintext before sealing. Prefer
      // their original provider details when present; never synthesize structured blocks.
      if (packet.plaintextDeduplicated || packetDetails.length === 0) appendPlaintext(restored, packet.value)
      mergeDetails(details, packetDetails, packet.stream)
    }
    // Markers never go upstream, even when no envelope opened.
    if (!redacted) return message
    if (details.length > 0) restored.reasoning_details = details
    else if (restored.reasoning === undefined && rendered) restored.reasoning = rendered
    return restored
  }

  function envelopes(input: Record<string, unknown>) {
    const found: { token: string; kind: Packet["kind"] }[] = []
    if (Array.isArray(input.messages)) {
      for (const message of input.messages) {
        if (!record(message) || message.role !== "assistant") continue
        for (const detail of reasoningDetails(message)) {
          if (record(detail) && typeof detail.data === "string" && detail.data.startsWith(prefix)) {
            found.push({ token: detail.data, kind: "chat" })
          }
        }
      }
    }
    if (Array.isArray(input.input)) {
      for (const item of input.input) {
        if (record(item) && item.type === "reasoning" && typeof item.encrypted_content === "string") {
          if (item.encrypted_content.startsWith(prefix))
            found.push({ token: item.encrypted_content, kind: "responses" })
        }
      }
    }
    return found
  }

  /**
   * The newest named signer when the history holds signatures from more than one Gemini provider,
   * which happens after a busy provider was left out (`provider-fallback.ts`). Neither provider
   * accepts the other's signatures, so only the newest signer's stay.
   */
  function newestSigner(input: Record<string, unknown>) {
    if (!gemini) return undefined
    const named = envelopes(input).flatMap(({ token, kind }) => {
      const signer = open(token, kind)?.signatureProvider
      return typeof signer === "string" ? [signer] : []
    })
    return new Set(named).size > 1 ? named.at(-1) : undefined
  }

  function restore(input: Record<string, unknown>, signers?: Set<string | null>): Record<string, unknown> {
    const keep = newestSigner(input)
    const restored = { ...input }
    if (Array.isArray(input.messages))
      restored.messages = input.messages.map((message) =>
        record(message) ? restoreMessage(message, signers, keep) : message,
      )
    if (Array.isArray(input.input)) {
      restored.input = input.input.flatMap((item) => {
        if (
          !record(item) ||
          item.type !== "reasoning" ||
          typeof item.encrypted_content !== "string" ||
          !item.encrypted_content.startsWith(prefix)
        )
          return [item]
        const packet = open(item.encrypted_content, "responses")
        // A Responses reasoning item exists to carry its encrypted payload.
        if (!packet || dropped(packet, keep)) return []
        track(packet, signers)
        return [packet.value]
      })
    }
    return restored
  }

  return { redact, restore, flush, clear }
}
