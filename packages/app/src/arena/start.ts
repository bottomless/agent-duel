import type { ArenaPromptAttachments } from "@getpaseo/client/internal/daemon-client";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { i18n } from "@/i18n/i18next";
import { confirmDialog, useConfirmDialogStore } from "@/utils/confirm-dialog";

interface ArenaStartClient {
  arenaResolve(agentId: string): Promise<ArenaSnapshot>;
  arenaStart(
    agentId: string,
    chatId: string,
    prompt: string,
    attachments?: ArenaPromptAttachments,
  ): Promise<ArenaSnapshot>;
}

export async function startArenaTurn(
  client: Pick<ArenaStartClient, "arenaStart">,
  ...args: Parameters<ArenaStartClient["arenaStart"]>
): Promise<ArenaSnapshot> {
  try {
    return await client.arenaStart(...args);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "arena_low_disk_space" &&
      "userMessage" in error &&
      typeof error.userMessage === "string" &&
      useConfirmDialogStore.getState().hostCount > 0
    ) {
      await confirmDialog({
        title: i18n.t("arena.lowDisk"),
        message: error.userMessage,
        confirmLabel: i18n.t("common.actions.dismiss"),
        cancelLabel: null,
      });
    }
    throw error;
  }
}

export async function resolveAndStartArenaTurn(input: {
  client: ArenaStartClient;
  agentId: string;
  prompt: string;
  attachments?: ArenaPromptAttachments;
  onResolved: (snapshot: ArenaSnapshot) => void;
}): Promise<ArenaSnapshot> {
  const current = await input.client.arenaResolve(input.agentId);
  input.onResolved(current);
  return startArenaTurn(
    input.client,
    input.agentId,
    current.chat.id,
    input.prompt,
    input.attachments,
  );
}
