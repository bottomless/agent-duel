import { i18n } from "@/i18n/i18next";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import type { UserComposerAttachment } from "@/attachments/types";
import { arenaUserMessageContent, type ArenaUserMessageContent } from "./prompt-images";
import { arenaRunningTool } from "./run-liveness";
import { arenaThreadMessages } from "./run-thread-selection";

export interface QueuedArenaSteer extends ArenaUserMessageContent {
  id: string;
}

/**
 * A restored steer's images carry the metadata a composer attachment needs; its files and text
 * attachments only carry a label the engine tagged them with, with nothing left to resend, so
 * editing drops them rather than attaching an empty placeholder.
 */
export function queuedArenaSteerDraftAttachments(message: QueuedArenaSteer): {
  attachments: UserComposerAttachment[];
  droppedCount: number;
} {
  return {
    attachments: message.images.map((metadata) => ({ kind: "image" as const, metadata })),
    droppedCount: message.attachments.length,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function arenaToolOutput(state: unknown): unknown {
  if (!isRecord(state)) return undefined;
  if (state.output !== undefined) return state.output;
  if (state.status === "running" && isRecord(state.metadata)) return state.metadata.output;
  return undefined;
}

export function arenaQueuedSteering(run: ArenaRun): QueuedArenaSteer[] {
  if (run.runState !== "pending") return [];
  // The engine names the steers still in the contestant's inbox. Reading delivery off the thread
  // instead, from an answer that names the steer, kept a delivered steer queued until the model
  // streamed its first words, and deleting it then failed.
  const queued = new Set(run.queuedMessageIDs ?? []);
  if (queued.size === 0) return [];
  return arenaThreadMessages(run).flatMap((message) => {
    if (!isRecord(message) || typeof message.id !== "string" || !queued.has(message.id)) return [];
    if (message.role !== "user") return [];
    // A steer can carry only an image or a file, and a file arrives as a text part: read the
    // message the way the thread does, so its words show and the file's contents do not.
    const content = arenaUserMessageContent(message.id, run.parts?.[message.id] ?? []);
    if (!content.text && content.images.length === 0 && content.attachments.length === 0) return [];
    return [{ id: message.id, ...content }];
  });
}

/**
 * When queued messages reach the model, named by what the contestant is in the middle of: a steer
 * goes out with the next model request, after the running tool call or reply.
 */
export function arenaQueuedSteerDelivery(run: ArenaRun): string {
  // An open question is a running tool that finishes only when the user answers it.
  if (run.questions?.length) return i18n.t("arena.queuedQuestion");
  const tool = arenaRunningTool(run);
  if (tool === "command") return i18n.t("arena.queuedCommand");
  if (tool === "tool") return i18n.t("arena.queuedTool");
  return i18n.t("arena.queuedReply");
}

/** Send now cuts the running work short but, unlike Stop, keeps the contestant going. */
export function arenaSendNowHint(run: ArenaRun): string {
  if (run.questions?.length) return i18n.t("arena.interruptQuestion");
  const tool = arenaRunningTool(run);
  if (tool === "command") return i18n.t("arena.interruptCommand");
  if (tool === "tool") return i18n.t("arena.interruptTool");
  return i18n.t("arena.interruptReply");
}

/** What a queued steer attaches, as one line under its text: `2 images · notes.md`. */
export function arenaQueuedSteerAttachments(
  steer: Pick<QueuedArenaSteer, "images" | "attachments">,
) {
  const images = steer.images.length;
  const parts = steer.attachments.map((attachment) => attachment.label);
  if (images > 0)
    parts.unshift(
      images === 1 ? i18n.t("arena.oneImage") : i18n.t("arena.imageCount", { total: images }),
    );
  return parts.join(" · ");
}
