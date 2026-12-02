import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { ArenaOneDriveStatus } from "@getpaseo/protocol/arena/rpc-schemas";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { useToast } from "@/contexts/toast-context";
import { useFetchQuery } from "@/data/query";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";

/** Until the backend adds the rule, which happens when a project in OneDrive is first opened. */
const RULE_POLL_MS = 60_000;

const statusQueryKey = (serverId: string) => ["arena", "onedrive", serverId] as const;

/**
 * Mounted once for the app. The OneDrive rule is set on the user's own computer, so this follows
 * the local daemon: one dismissible line the first time the backend tells OneDrive to skip
 * `.agent-duel` folders, with Undo. Nothing here asks before the rule goes in; the line only says
 * it happened.
 */
export function OneDriveCalloutSource() {
  const serverId = useLocalDaemonServerId();
  return serverId ? <LocalOneDriveCallout serverId={serverId} /> : null;
}

function LocalOneDriveCallout({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const callouts = useSidebarCallouts();
  const toast = useToast();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const [undoing, setUndoing] = useState(false);

  const statusQuery = useFetchQuery<ArenaOneDriveStatus>({
    queryKey: statusQueryKey(serverId),
    dataShape: "value",
    staleTimeMs: 0,
    queryFn: () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.getArenaOneDriveStatus();
    },
    enabled: Boolean(client && isConnected),
    refetchInterval: (query) => (query.state.data?.rule ? false : RULE_POLL_MS),
    retry: false,
  });
  const status = statusQuery.data;

  const undo = useCallback(async () => {
    if (!client || undoing) return;
    setUndoing(true);
    try {
      const next = await client.undoArenaOneDrive();
      queryClient.setQueryData(statusQueryKey(serverId), next);
      toast.show(t("oneDrive.undone"), { testID: "onedrive-undone-toast" });
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setUndoing(false);
    }
  }, [client, queryClient, serverId, t, toast, undoing]);

  const addedAt = status?.rule?.addedAt;
  const showLine = addedAt !== undefined && status?.undo === null;
  useEffect(() => {
    if (!showLine) return;
    return callouts.show({
      id: "onedrive-rule",
      // A rule added again later, after the user removed it by hand, is worth one more line.
      dismissalKey: `onedrive-rule:${addedAt}`,
      title: t("oneDrive.callout.title"),
      description: t("oneDrive.callout.description"),
      dismissible: true,
      // Above the plugins line: the sidebar shows one callout at a time, and this one reports a
      // change already made to the user's OneDrive, with its only Undo.
      priority: 150,
      actions: [
        {
          label: t("oneDrive.callout.undo"),
          onPress: () => void undo(),
          variant: "secondary",
          disabled: undoing,
        },
      ],
      testID: "onedrive-callout",
    });
  }, [addedAt, callouts, showLine, t, undo, undoing]);

  return null;
}
