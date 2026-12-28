import type { UserComposerAttachment } from "./types";

/** Whether a rewind gave this back and `text` is what it sends, as a file's or plugin item's text. */
export function isSentText(attachment: UserComposerAttachment, text: string): boolean {
  return (
    attachment.kind === "sent" &&
    attachment.attachment.type === "text" &&
    attachment.attachment.text === text
  );
}
