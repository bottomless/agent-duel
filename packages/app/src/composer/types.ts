import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";

export type ImageAttachment = AttachmentMetadata;

export interface MessagePayload {
  text: string;
  attachments: ComposerAttachment[];
  cwd: string;
  forceSend?: boolean;
  /**
   * The length of the largest text paste in the message, which a battle prompt carries as
   * paste-size metadata for the hosted service. Absent when nothing was pasted.
   */
  pastedChars?: number;
}

export interface ComposerSubmitAction {
  id: string;
  label: string;
  accessibilityLabel?: string;
  testID?: string;
  isDefault?: boolean;
}

/**
 * Text the draft owner hands the editor. `hydrated` is the owner's answer to a mount:
 * the draft's text as persisted or still pending from the editor that unmounted.
 */
export interface TextReplacement {
  kind: "initial" | "hydrated" | "replace";
  key: string;
  text: string;
}
