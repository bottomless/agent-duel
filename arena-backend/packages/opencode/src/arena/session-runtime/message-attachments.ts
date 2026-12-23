import type { ArenaPromptPart } from "./schema"

/**
 * Core keeps a user message as one text, so an attachment's own text is joined onto the user's words
 * and its part is gone. This message metadata says where each piece lies, so the projection can give
 * the parts back while the model still reads the one text. The daemon writes and reads the same shape
 * for Battle off messages (`packages/server/src/server/agent/providers/opencode/v2/attachments.ts`).
 */
export const MESSAGE_ATTACHMENTS_KEY = "arenaAttachments"

/** The part metadata that marks a text part as an attachment; `ArenaAttachments` writes it. */
const PART_ATTACHMENT_KEY = "arenaAttachment"
const SEPARATOR = "\n\n"

type Range = { readonly start: number; readonly end: number }
type Item = Range & { readonly tag: unknown }
type MessageAttachments = { readonly words: Range; readonly items: readonly Item[] }

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isRange = (value: unknown, length: number): value is Range =>
  record(value) &&
  Number.isInteger(value.start) &&
  Number.isInteger(value.end) &&
  (value.start as number) >= 0 &&
  (value.start as number) <= (value.end as number) &&
  (value.end as number) <= length

function read(text: string, metadata: unknown): MessageAttachments | undefined {
  const value = record(metadata) ? metadata[MESSAGE_ATTACHMENTS_KEY] : undefined
  if (!record(value) || !isRange(value.words, text.length) || !Array.isArray(value.items)) return undefined
  if (value.items.length === 0 || !value.items.every((item) => isRange(item, text.length))) return undefined
  return value as MessageAttachments
}

function partText(part: ArenaPromptPart) {
  if (part.type === "text") return part.text
  if (part.type === "subtask") return `${part.description}\n${part.prompt}`
  if (part.type === "agent") return `Continue with the ${part.name} agent.`
  return ""
}

const tagOf = (part: ArenaPromptPart) => (part.type === "text" ? part.metadata?.[PART_ATTACHMENT_KEY] : undefined)

/** The one text Core stores for a prompt, with metadata that locates its attachments if it has any. */
export function joinPrompt(text: string | undefined, parts: readonly ArenaPromptPart[] = []) {
  let joined = ""
  const append = (piece: string): Range | undefined => {
    if (!piece) return undefined
    if (joined) joined += SEPARATOR
    const start = joined.length
    joined += piece
    return { start, end: joined.length }
  }
  append(text ?? "")
  // The words come first, so they stay one range however many parts they arrived in.
  for (const part of parts) if (tagOf(part) === undefined) append(partText(part))
  const words: Range = { start: 0, end: joined.length }
  const items: Item[] = []
  for (const part of parts) {
    const tag = tagOf(part)
    const range = tag === undefined ? undefined : append(partText(part))
    if (range) items.push({ ...range, tag })
  }
  const metadata: Record<string, unknown> = items.length
    ? { [MESSAGE_ATTACHMENTS_KEY]: { words, items } satisfies MessageAttachments }
    : {}
  return { text: joined, metadata }
}

/** The user's words and each attachment's text with its part metadata, read back from a stored message. */
export function splitMessage(text: string, metadata: unknown) {
  const found = read(text, metadata)
  if (!found) return { words: text, attachments: [] }
  return {
    words: text.slice(found.words.start, found.words.end),
    attachments: found.items.map((item) => ({
      text: text.slice(item.start, item.end),
      metadata: { [PART_ATTACHMENT_KEY]: item.tag },
    })),
  }
}

/** A stored message with the text its command sent joined after it, as `commandParts` does for a battle. */
export function appendCommand(
  text: string,
  metadata: Record<string, unknown> | undefined,
  command: { readonly name: string; readonly text: string },
) {
  const found = read(text, metadata)
  const joined = text + SEPARATOR + command.text
  const item: Item = {
    start: text.length + SEPARATOR.length,
    end: joined.length,
    tag: { label: `/${command.name}`, kind: "command" },
  }
  const attachments: MessageAttachments = {
    words: found?.words ?? { start: 0, end: text.length },
    items: [...(found?.items ?? []), item],
  }
  return { text: joined, metadata: { ...metadata, [MESSAGE_ATTACHMENTS_KEY]: attachments } }
}

/** Replace only the user's words, keeping the attachments joined to them and their ranges right. */
export function replaceWords(text: string, metadata: Record<string, unknown> | undefined, words: string) {
  const found = read(text, metadata)
  if (!found) return { text: words, metadata }
  const shift = words.length - (found.words.end - found.words.start)
  const items = found.items.map((item) =>
    item.start >= found.words.end ? { ...item, start: item.start + shift, end: item.end + shift } : item,
  )
  return {
    text: text.slice(0, found.words.start) + words + text.slice(found.words.end),
    metadata: {
      ...metadata,
      [MESSAGE_ATTACHMENTS_KEY]: { words: { start: found.words.start, end: found.words.end + shift }, items },
    },
  }
}

/**
 * A message's text in pieces that each lie wholly inside or outside every range, with a join that
 * moves the ranges to where rewritten pieces put them. Nothing for a message without attachments.
 */
export function messagePieces(text: string, metadata: Record<string, unknown> | undefined) {
  const found = read(text, metadata)
  if (!found) return undefined
  const ranges = [found.words, ...found.items]
  const edges = [...new Set([0, text.length, ...ranges.flatMap((range) => [range.start, range.end])])].toSorted(
    (a, b) => a - b,
  )
  const commands = found.items.filter((item) => record(item.tag) && item.tag.kind === "command")
  const pieces = edges.slice(1).map((end, index) => ({
    text: text.slice(edges[index], end),
    /** Text a command sent, rather than words the user typed or attached. */
    command: commands.some((item) => item.start <= edges[index]! && end <= item.end),
  }))
  return {
    pieces,
    join: (rewritten: readonly string[]) => {
      const moved = new Map<number, number>([[edges[0]!, 0]])
      let length = 0
      for (const [index, piece] of rewritten.entries()) {
        length += piece.length
        moved.set(edges[index + 1]!, length)
      }
      const move = <T extends Range>(range: T): T => ({
        ...range,
        start: moved.get(range.start)!,
        end: moved.get(range.end)!,
      })
      return {
        text: rewritten.join(""),
        metadata: {
          ...metadata,
          [MESSAGE_ATTACHMENTS_KEY]: { words: move(found.words), items: found.items.map(move) },
        } as Record<string, unknown>,
      }
    },
  }
}
