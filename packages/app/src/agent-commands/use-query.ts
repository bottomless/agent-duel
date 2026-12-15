import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { useTranslation } from "react-i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isBlockedCommand, leadingCommandName } from "@getpaseo/protocol/blocked-commands";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useSessionStore } from "@/stores/session-store";
import { useShallow } from "zustand/shallow";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  agentCommandsQueryKey,
  sessionCommandQueryPolicy,
  type AgentCommandsDraftConfig,
} from "./cache";

export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  kind?: string;
}

export type DraftCommandConfig = AgentCommandsDraftConfig;

/** What a draft composer can list commands for, before an agent exists. */
export type DraftCommandTarget =
  | { status: "ready"; config: DraftCommandConfig }
  | { status: "needs-project" }
  | { status: "needs-provider" };

interface ListAgentCommandsOptions {
  agentId: string;
  draftConfig?: DraftCommandConfig;
}

export interface AgentCommandsClient {
  listCommands(options: ListAgentCommandsOptions): ReturnType<DaemonClient["listCommands"]>;
}

export async function fetchAgentCommands(input: {
  client: AgentCommandsClient;
  agentId: string;
  draftConfig?: DraftCommandConfig;
}): Promise<AgentSlashCommand[]> {
  const response = await input.client.listCommands({
    agentId: input.agentId,
    draftConfig: input.draftConfig,
  });
  if (response.error) throw new Error(response.error);
  return response.commands as AgentSlashCommand[];
}

/**
 * The blocked command a message starts with, or null. A list that cannot load blocks nothing, so a
 * prompt that begins with a path still sends.
 */
export async function findBlockedCommand(
  text: string,
  loadCommands: () => Promise<readonly AgentSlashCommand[]>,
): Promise<string | null> {
  const name = leadingCommandName(text);
  if (!name) return null;
  const commands = await loadCommands().catch(() => []);
  return commands.some((command) => command.name === name && isBlockedCommand(command))
    ? name
    : null;
}

/**
 * Checks a message about to leave the composer against the daemon's command list, loading the list
 * if the chat has none yet. Returns null at once for text that starts with no `/name`.
 */
export function useBlockedCommandCheck({
  serverId,
  agentId,
  enabled,
  draftConfig,
}: UseAgentCommandsQueryOptions): (text: string) => Promise<string | null> | null {
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  return useCallback(
    (text: string) => {
      if (!client || !enabled || !leadingCommandName(text)) return null;
      return findBlockedCommand(text, () =>
        queryClient.fetchQuery({
          queryKey: agentCommandsQueryKey({ serverId, agentId, draftConfig }),
          queryFn: () => fetchAgentCommands({ client, agentId, draftConfig }),
          staleTime: Infinity,
        }),
      );
    },
    [agentId, client, draftConfig, enabled, queryClient, serverId],
  );
}

interface UseAgentCommandsQueryOptions {
  serverId: string;
  agentId: string;
  enabled?: boolean;
  draftConfig?: DraftCommandConfig;
}

export function useAgentCommandsQuery({
  serverId,
  agentId,
  enabled = true,
  draftConfig,
}: UseAgentCommandsQueryOptions) {
  const { t } = useTranslation();
  const retainedPanelActive = useRetainedPanelActive();
  const queryEnabled = enabled && retainedPanelActive;
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { provider, cwd } = useSessionStore(
    useShallow((state) => {
      const agent =
        state.sessions[serverId]?.agents?.get(agentId) ??
        state.sessions[serverId]?.agentDetails?.get(agentId);
      return { provider: agent?.provider, cwd: agent?.cwd };
    }),
  );

  const queryClient = useQueryClient();
  const query = useFetchQuery({
    queryKey: agentCommandsQueryKey({ serverId, agentId, draftConfig }),
    queryFn: async () => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      return fetchAgentCommands({ client, agentId, draftConfig });
    },
    enabled: queryEnabled && !!client && isConnected && (!!agentId || !!draftConfig),
    dataShape: "value",
    meta: {
      agentCommandProvider: draftConfig?.provider ?? provider,
      agentCommandCwd: draftConfig?.cwd ?? cwd,
    },
    ...(draftConfig
      ? { immutableWhen: () => true as const }
      : { ...sessionCommandQueryPolicy, staleTimeMs: sessionCommandQueryPolicy.staleTime }),
    subscribed: queryEnabled,
    retry: 3,
    retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 5000),
  });

  // isPending is true when the query has never run yet (no cached data and not fetching)
  // isLoading is true when fetching and no data yet
  const isLoading = query.isPending || query.isLoading;

  // Reset rather than refetch: a refetch keeps the error status while it runs, and the menu
  // shows loading for the retry.
  const retry = useCallback(() => {
    void queryClient.resetQueries({
      queryKey: agentCommandsQueryKey({ serverId, agentId, draftConfig }),
      exact: true,
    });
  }, [agentId, draftConfig, queryClient, serverId]);

  // Blocked commands stay in the cached list, where `useBlockedCommandCheck` finds them.
  const commands = useMemo(
    () => (query.data ?? []).filter((command) => !isBlockedCommand(command)),
    [query.data],
  );

  return {
    commands,
    isLoading,
    isError: query.isError && query.data === undefined,
    error: query.error,
    retry,
  };
}
