import path from "node:path"
import { Effect, Schema } from "effect"
import type { Image } from "@/image/image"
import type { ArenaPromptInput, ArenaPromptPart } from "./session-runtime/schema"
import type { Side } from "./domain"
import type { AttachmentSummary } from "./records"
import type { ArenaCommand, CommandExpansion } from "./command"

/**
 * What arrives with a battle prompt: pasted images as bytes, context the daemon rendered to text,
 * and uploaded files by the path the daemon stored them at, for the contestants to open themselves
 * as a single agent would.
 */
export const Input = Schema.Union([
  Schema.Struct({ type: Schema.Literal("image"), mimeType: Schema.String, data: Schema.String }),
  Schema.Struct({ type: Schema.Literal("text"), label: Schema.String, text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("file"),
    path: Schema.String,
    name: Schema.String,
    mimeType: Schema.String,
    size: Schema.Number,
  }),
])
export type Input = typeof Input.Type

export type Summary = AttachmentSummary

/**
 * What both contestants are sent, and the directories they may read outside their worktree to
 * open the uploaded files it names.
 */
export type ContestantPrompt = {
  readonly replyID?: string
  /** On a pre-vote reply: whether it went to one contestant or both, for the follow-up allowances. */
  readonly followUpTarget?: "one" | "both"
  /**
   * On a battle's own prompt: the length of the largest text paste in it, paste-size metadata the
   * model requests of the turn carry to the hosted service (`engine-runtime/plugin.ts`).
   */
  readonly pastedChars?: number
  readonly parts: readonly ArenaPromptPart[]
  readonly readable: readonly string[]
  /** The command the message names. Each side is sent it expanded for its own worktree. */
  readonly command?: ArenaCommand
  /** Sides whose command already ran, before the message was accepted. */
  readonly expansions?: Partial<Record<Side, CommandExpansion>>
  /** What a command adds to the message it was expanded into (`command.ts`). */
  readonly files?: ArenaPromptInput["files"]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly agent?: string
}

/**
 * Marks a text part as an attachment rather than the user's words, with the label the app shows for
 * it and whether it is an uploaded file, text or a command's instructions, which the label alone
 * cannot say and the app does not show for a command. The one text
 * metadata key `ArenaPrivacy` keeps, so the chat's history can tell them apart.
 */
export const METADATA_KEY = "arenaAttachment"

// The app holds a battle message to this count before it sends
// (`ARENA_MAX_IMAGES` in packages/app/src/arena/constants.ts).
export const MAX_IMAGES = 4
const MAX_TEXT_BYTES = 256 * 1024
const JUDGE_EXCERPT_CHARS = 1_000
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
}

/**
 * Every model call re-sends the whole conversation through the control plane, whose hosted
 * function accepts about 4.5 MB per request, so a message's images together stay near half of that.
 * 1568 px is the long edge the pool's vision models read at full detail.
 */
export const IMAGE_LIMITS: Image.Limits = { maxWidth: 1568, maxHeight: 1568, maxBase64Bytes: 600 * 1024 }

/**
 * Turn a prompt and its attachments into the parts both contestants receive. Images are resized
 * here, once, so the two sides get identical bytes and an image too large to send fails before a
 * turn is admitted. File names are neutral: a user's name for a screenshot reaches the model, the
 * transcripts, and the judge.
 */
export const prepare = Effect.fn("ArenaAttachments.prepare")(function* (
  text: string,
  inputs: readonly Input[],
  normalize: Image.Interface["normalize"],
) {
  const images = inputs.filter((input) => input.type === "image")
  const texts = inputs.filter((input) => input.type === "text")
  const uploads = inputs.filter((input) => input.type === "file")
  if (uploads.some((input) => !path.isAbsolute(input.path))) {
    return yield* Effect.fail(new Error("An uploaded file must be named by its absolute path"))
  }
  if (images.length > MAX_IMAGES) {
    return yield* Effect.fail(new Error(`A battle message can include at most ${MAX_IMAGES} images`))
  }
  if (texts.reduce((total, input) => total + Buffer.byteLength(input.text, "utf8"), 0) > MAX_TEXT_BYTES) {
    return yield* Effect.fail(new Error("Attached text is too large for a battle message"))
  }
  const files = yield* Effect.forEach(images, (input, index) => {
    const extension = IMAGE_EXTENSIONS[input.mimeType]
    if (!extension) return Effect.fail(new Error(`Battles cannot include ${input.mimeType} images`))
    return normalize({ mime: input.mimeType, url: `data:${input.mimeType};base64,${input.data}` }, IMAGE_LIMITS).pipe(
      Effect.mapError((cause) => new Error(`Image ${index + 1} cannot be attached: ${cause.message}`)),
      Effect.map((image) => ({
        type: "file" as const,
        mime: image.mime,
        filename: `attachment-${index + 1}.${IMAGE_EXTENSIONS[image.mime] ?? extension}`,
        url: image.url,
      })),
    )
  })
  const others = inputs.filter((input) => input.type !== "image")
  const parts: ContestantPrompt["parts"] = [
    ...(text ? [{ type: "text" as const, text }] : []),
    ...files,
    ...others.map((input) => ({
      type: "text" as const,
      text: input.type === "file" ? uploadNote(input) : input.text,
      metadata: {
        [METADATA_KEY]:
          input.type === "file" ? { label: input.name, kind: "file" } : { label: input.label, kind: "text" },
      },
    })),
  ]
  const summary: Summary[] = [
    ...images.map((_, index) => ({ kind: "image" as const, label: `Image ${index + 1}` })),
    ...others.map((input) =>
      input.type === "file"
        ? { kind: "file" as const, label: input.name, excerpt: `${input.mimeType}, ${input.size} bytes` }
        : { kind: "text" as const, label: input.label, excerpt: input.text.slice(0, JUDGE_EXCERPT_CHARS) },
    ),
  ]
  // Each upload sits alone in its own directory, so this lets a contestant open those files only.
  const readable = [...new Set(uploads.map((input) => path.dirname(input.path)))]
  return { prompt: { parts, readable } satisfies ContestantPrompt, summary }
})

/** The judge reads text only, so it gets told what the contestants were shown alongside the prompt. */
export function describeForJudge(summary: readonly Summary[] | undefined) {
  if (!summary?.length) return undefined
  return summary
    .map((item) => {
      if (item.kind === "image") return `- ${item.label}: an image both contestants could see and you cannot`
      if (item.kind === "file") return `- ${item.label}: a file both contestants could open (${item.excerpt ?? ""})`
      return `- ${item.label}:\n${item.excerpt ?? ""}`
    })
    .join("\n")
}

/**
 * The upload a prompt's text part names, if it is an upload note: this module's or the one the
 * daemon writes for a single agent (`prompt-attachments.ts`), which this matches.
 */
export function notedUpload(text: string) {
  if (!text.startsWith("Uploaded file: ")) return undefined
  return text.match(/^Path: (.+)$/m)?.[1]
}

/** The note a single agent gets for an upload, so a contestant reads it the same way. */
function uploadNote(input: Extract<Input, { type: "file" }>) {
  return [
    `Uploaded file: ${input.name}`,
    `Path: ${input.path}`,
    `MIME: ${input.mimeType}`,
    `Size: ${input.size} bytes`,
  ].join("\n")
}

export * as ArenaAttachments from "./attachments"
