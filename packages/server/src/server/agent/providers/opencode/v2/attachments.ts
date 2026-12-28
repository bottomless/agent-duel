import { z } from "zod";
import type { AgentPromptInput } from "../../../agent-sdk-types.js";
import {
  labeledPromptAttachment,
  renderPromptAttachmentAsText,
  withContent,
  type LabeledPromptAttachment,
} from "../../../prompt-attachments.js";

// OpenCode keeps a user message as one text, so this metadata says where each attachment's text
// lies in it and history can show the attachment instead. The Arena engine writes and reads the
// same shape (arena-backend's session-runtime/message-attachments.ts): a battle contestant reads
// the messages this daemon sent, and this daemon reads a kept battle's.
const MESSAGE_ATTACHMENTS_KEY = "arenaAttachments";

const RangeSchema = z.object({ start: z.number().int().min(0), end: z.number().int().min(0) });
const MessageAttachmentsSchema = z.object({
  words: RangeSchema,
  items: z
    .array(
      RangeSchema.extend({
        // The engine adds a "command" item: the instructions a slash command sent after the words.
        tag: z.object({ label: z.string(), kind: z.enum(["file", "text", "command"]).optional() }),
      }),
    )
    .min(1),
});
type MessageAttachments = z.infer<typeof MessageAttachmentsSchema>;
type Range = z.infer<typeof RangeSchema>;

export interface PromptInput {
  text: string;
  files: Array<{ uri: string }>;
  attachments?: MessageAttachments;
}

/** The text, files and attachment ranges OpenCode stores for a prompt. */
export function buildPromptInput(prompt: AgentPromptInput): PromptInput {
  if (typeof prompt === "string") return { text: prompt, files: [] };
  const pieces: string[] = [];
  const files: PromptInput["files"] = [];
  const items: MessageAttachments["items"] = [];
  let words: Range | undefined;
  let length = 0;
  const append = (piece: string): Range => {
    const start = pieces.length > 0 ? length + 1 : 0;
    pieces.push(piece);
    length = start + piece.length;
    return { start, end: length };
  };
  for (const part of prompt) {
    if (part.type === "image") {
      files.push({ uri: `data:${part.mimeType};base64,${part.data}` });
    } else if (part.type === "text" && !("mimeType" in part)) {
      const range = append(part.text);
      words = { start: words?.start ?? range.start, end: range.end };
    } else {
      items.push({
        ...append(renderPromptAttachmentAsText(part)),
        tag: labeledPromptAttachment(part),
      });
    }
  }
  const text = pieces.join("\n");
  if (items.length === 0) return { text, files };
  return { text, files, attachments: { words: words ?? { start: 0, end: 0 }, items } };
}

/** The same ranges after `length` characters were cut from the start of the text. */
export function withoutPrefix(
  attachments: MessageAttachments | undefined,
  length: number,
): MessageAttachments | undefined {
  if (!attachments) return undefined;
  const shift = <T extends Range>(range: T): T => ({
    ...range,
    start: Math.max(0, range.start - length),
    end: Math.max(0, range.end - length),
  });
  return { words: shift(attachments.words), items: attachments.items.map(shift) };
}

export function attachmentMetadata(
  attachments: MessageAttachments | undefined,
): Record<string, MessageAttachments> {
  return attachments ? { [MESSAGE_ATTACHMENTS_KEY]: attachments } : {};
}

/** A stored message as history shows it: the user's words, and each attachment by its label. */
export function readMessage(
  text: string,
  metadata: Record<string, unknown> | undefined,
): { text: string; labeledAttachments?: LabeledPromptAttachment[] } {
  const parsed = MessageAttachmentsSchema.safeParse(metadata?.[MESSAGE_ATTACHMENTS_KEY]);
  if (!parsed.success) return { text };
  const { words, items } = parsed.data;
  const labeledAttachments = items.flatMap(({ start, end, tag: { label, kind } }) => {
    if (kind === "command") return [];
    return [withContent(kind ? { label, kind } : { label }, text.slice(start, end))];
  });
  return {
    text: text.slice(words.start, words.end),
    ...(labeledAttachments.length > 0 ? { labeledAttachments } : {}),
  };
}
