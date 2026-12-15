import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { useToast } from "@/contexts/toast-context";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { RewindMode } from "./use-rewind-capabilities";
import { readRewoundMessage, useRewindComposerRestore } from "./composer-restore";
import { useSessionStore } from "@/stores/session-store";
import { shouldRestoreComposerForRewindMode } from "./rewind-mode";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { UserMessageImageAttachment } from "@/types/stream";
import type { AgentAttachment } from "@getpaseo/protocol/messages";

interface UseRewindAgentMutationInput {
  serverId?: string;
  agentId?: string;
  messageId?: string;
  client?: DaemonClient | null;
  images?: readonly UserMessageImageAttachment[];
  attachments?: readonly AgentAttachment[];
}

interface RewindAgentInput {
  mode: RewindMode;
  rewoundText: string;
}

export function useRewindAgentMutation(input: UseRewindAgentMutationInput): {
  rewindAgent: (input: RewindAgentInput) => Promise<void>;
  isPending: boolean;
} {
  const toast = useToast();
  const { t } = useTranslation();
  const composerRestore = useRewindComposerRestore();
  const { isPending, mutateAsync } = useMutation({
    mutationFn: async ({ mode, rewoundText }: RewindAgentInput) => {
      if (!input.client || !input.agentId || !input.messageId) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      // Read before the rewind, which removes the message and the history its images are read from.
      const rewound =
        composerRestore && shouldRestoreComposerForRewindMode(mode)
          ? await readRewoundMessage({
              text: rewoundText,
              images: input.images ?? [],
              attachments: input.attachments ?? [],
            })
          : null;
      try {
        await input.client.rewindAgent(input.agentId, input.messageId, mode);
        if (mode !== "files") {
          const cursor = input.serverId
            ? useSessionStore
                .getState()
                .sessions[input.serverId]?.agentTimelineCursor.get(input.agentId)
            : undefined;
          if (!input.serverId) throw new Error(t("common.errors.daemonClientUnavailable"));
          await getHostRuntimeStore().fetchAgentTimeline(input.serverId, input.agentId, {
            ...planTimelineTailFetch(),
            ...(cursor ? { cursor: { epoch: cursor.epoch, seq: cursor.endSeq } } : {}),
          });
        }
      } catch (error) {
        rewound?.release();
        throw error;
      }
      return rewound;
    },
    onSuccess: (rewound) => {
      if (!rewound) return;
      try {
        const restored = composerRestore?.completeRewind(rewound.message) ?? false;
        if (restored && rewound.unreadImages > 0) toast.error(t("arena.imageReadFailed"));
      } finally {
        rewound.release();
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : t("rewind.errors.failed"));
    },
  });

  const rewindAgent = useCallback(
    async (rewindInput: RewindAgentInput) => {
      if (isPending) {
        return;
      }
      await mutateAsync(rewindInput);
    },
    [isPending, mutateAsync],
  );

  return {
    rewindAgent,
    isPending,
  };
}
