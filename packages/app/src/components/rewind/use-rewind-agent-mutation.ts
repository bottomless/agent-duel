import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { useToast } from "@/contexts/toast-context";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { RewindMode } from "./use-rewind-capabilities";
import {
  readRewoundMessage,
  rewindKeepingMessage,
  useRewindComposerRestore,
} from "./composer-restore";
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
      const { client, agentId, messageId, serverId } = input;
      if (!client || !agentId || !messageId) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const refreshes = mode !== "files";
      if (refreshes && !serverId) throw new Error(t("common.errors.daemonClientUnavailable"));
      return rewindKeepingMessage({
        composer:
          composerRestore && shouldRestoreComposerForRewindMode(mode)
            ? {
                hasDraft: composerRestore.hasDraft,
                read: () =>
                  readRewoundMessage({
                    text: rewoundText,
                    images: input.images ?? [],
                    attachments: input.attachments ?? [],
                    imageError: t("rewind.errors.failed"),
                  }),
              }
            : null,
        draftError: t("rewind.errors.composerHasDraft"),
        rewind: () => client.rewindAgent(agentId, messageId, mode),
        refresh:
          refreshes && serverId
            ? async () => {
                const cursor = useSessionStore
                  .getState()
                  .sessions[serverId]?.agentTimelineCursor.get(agentId);
                await getHostRuntimeStore().fetchAgentTimeline(serverId, agentId, {
                  ...planTimelineTailFetch(),
                  ...(cursor ? { cursor: { epoch: cursor.epoch, seq: cursor.endSeq } } : {}),
                });
              }
            : null,
      });
    },
    onSuccess: ({ rewound, answered }) => {
      if (!rewound) return;
      try {
        const restored = composerRestore?.completeRewind(rewound.message) ?? false;
        if (!restored) toast.error(t("rewind.errors.composerTookDraft"));
        else if (!answered) toast.error(t("rewind.errors.noAnswer"));
        else if (rewound.leftOut > 0) toast.error(t("rewind.errors.attachmentsLeftOut"));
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
