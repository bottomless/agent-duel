import type { ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";
import { hasDraftContent } from "@/composer/draft/input-draft-core";
import { useDraftStore } from "@/stores/draft-store";
import { useArenaReplyTargetStore } from "./reply-target-store";
import type { QueuedArenaSteer } from "./steering";
import { queuedSteerAttachments } from "./unanswered-follow-up";

/** The engine delivered the steer before it could be withdrawn (`SteerDeliveredError`). */
export function isSteerDelivered(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "arena_steer_delivered";
}

/**
 * Edit on a queued steer. It leaves the queue the way × takes it out, and only once the engine has
 * withdrawn it do its words and the chips this device sent it with go back in the composer, aimed at
 * the same side. Sending it again queues it behind the steers still waiting.
 *
 * - `draft`: the composer holds a message, which is never replaced, so the steer stays queued.
 * - `delivered`: the model got it first; it moves into the thread, as after ×, and nothing comes back.
 * - `edited_without_attachments`: its words came back, but its images or files were sent from
 *   another device or before this device kept them, and must be attached again.
 */
export async function editQueuedArenaSteer(input: {
  draftKey: string;
  turnId: string;
  side: ArenaSide;
  steer: QueuedArenaSteer;
  discard: () => Promise<unknown>;
}): Promise<"draft" | "delivered" | "edited" | "edited_without_attachments"> {
  const store = useDraftStore.getState();
  const draft = store.getDraftInput(input.draftKey);
  if (store.submittingDrafts[input.draftKey] || (draft && hasDraftContent(draft))) return "draft";
  // Read before the delete: the snapshot that answers it no longer names the steer.
  const receipt = queuedSteerAttachments(input.draftKey, input.steer.id);
  try {
    await input.discard();
  } catch (error) {
    if (isSteerDelivered(error)) return "delivered";
    throw error;
  }
  // A send started while the delete was on its way clears the composer when it lands.
  await sendSettled(input.draftKey);
  useArenaReplyTargetStore.getState().select(input.turnId, input.side);
  // Anything typed meanwhile, or a failed send's words, stays first, with the steer after it.
  const current = store.getDraftInput(input.draftKey) ?? { text: "", attachments: [] };
  const text = [current.text, input.steer.text].filter(Boolean).join("\n\n");
  const attachments = [...current.attachments, ...receipt.attachments];
  if (text || attachments.length > 0) {
    store.saveDraftInput({ draftKey: input.draftKey, draft: { text, attachments } });
    store.replaceDraftText({ draftKey: input.draftKey, text });
  }
  if (receipt.key) store.clearDraftInput({ draftKey: receipt.key });
  const carried = input.steer.images.length + input.steer.attachments.length;
  return carried > 0 && receipt.attachments.length === 0 ? "edited_without_attachments" : "edited";
}

/** Resolves once no send from this composer is in flight. */
function sendSettled(draftKey: string): Promise<void> {
  const idle = () => !useDraftStore.getState().submittingDrafts[draftKey];
  if (idle()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = useDraftStore.subscribe(() => {
      if (!idle()) return;
      stop();
      resolve();
    });
  });
}
