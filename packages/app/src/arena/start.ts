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

/** Refusals that name something to fix on this computer before the same message can be sent again. */
const DIALOG_TITLES: Readonly<Record<string, string>> = {
  arena_git_check_failed: "common.errors.error",
  arena_git_corruption: "arena.gitCorruption",
  arena_low_disk_space: "arena.lowDisk",
  arena_low_memory: "arena.lowMemory",
};

export async function startArenaTurn(
  client: Pick<ArenaStartClient, "arenaStart">,
  ...args: Parameters<ArenaStartClient["arenaStart"]>
): Promise<ArenaSnapshot> {
  try {
    return await client.arenaStart(...args);
  } catch (error) {
    const title =
      error instanceof Error && "code" in error ? DIALOG_TITLES[String(error.code)] : undefined;
    if (
      title &&
      error instanceof Error &&
      "userMessage" in error &&
      typeof error.userMessage === "string" &&
      useConfirmDialogStore.getState().hostCount > 0
    ) {
      await confirmDialog({
        title: i18n.t(title),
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
