import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { ArenaOneDriveOldCopy } from "@getpaseo/protocol/arena/rpc-schemas";
import { getIsElectron } from "@/constants/platform";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { useToast } from "@/contexts/toast-context";
import { useFetchQuery } from "@/data/query";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { openDesktopTarget, useDesktopOpenTargets } from "@/workspace/desktop-open-targets";

/** A project's working files move to this PC before a battle, so new copies show up rarely. */
const IDLE_POLL_MS = 60_000;
/** While a line is up, so it goes soon after the user deletes the folder in Explorer. */
const SHOWING_POLL_MS = 10_000;

/**
 * Mounted once for the app. Old copies sit on the user's own computer, so this follows the local
 * daemon: one dismissible line for each `.agent-duel-old-…` folder a OneDrive project kept when
 * its working files moved to this PC, until the folder is gone. Agent Duel leaves the deleting to
 * the user, since any delete it makes there brings up OneDrive's mass-delete prompt.
 */
export function OneDriveCalloutSource() {
  const serverId = useLocalDaemonServerId();
  return serverId ? <LocalOldCopyCallouts serverId={serverId} /> : null;
}

function LocalOldCopyCallouts({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const copiesQuery = useFetchQuery<ArenaOneDriveOldCopy[]>({
    queryKey: ["arena", "onedrive", "old-copies", serverId],
    dataShape: "list",
    staleTimeMs: 0,
    queryFn: () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.listArenaOneDriveOldCopies();
    },
    enabled: Boolean(client && isConnected),
    refetchInterval: (query) => (query.state.data?.length ? SHOWING_POLL_MS : IDLE_POLL_MS),
    retry: false,
  });
  return (
    <>
      {(copiesQuery.data ?? []).map((copy) => (
        <OldCopyCallout key={copy.path} copy={copy} />
      ))}
    </>
  );
}

function OldCopyCallout({ copy }: { copy: ArenaOneDriveOldCopy }) {
  const { t } = useTranslation();
  const callouts = useSidebarCallouts();
  const toast = useToast();
  const { targets } = useDesktopOpenTargets({
    isLocalExecution: getIsElectron(),
    workspacePath: copy.projectRoot,
  });
  const fileManager = targets.find((target) => target.kind === "file-manager");

  const reveal = useCallback(() => {
    if (!fileManager) return;
    void openDesktopTarget({
      editorId: fileManager.id,
      workspacePath: copy.projectRoot,
      filePath: copy.path,
    }).catch((error) => {
      console.warn("[onedrive-callout] reveal failed", error);
      toast.error(t("sidebar.project.actions.openFolderFailed"));
    });
  }, [copy.path, copy.projectRoot, fileManager, t, toast]);

  useEffect(
    () =>
      callouts.show({
        id: `onedrive-old-copy:${copy.path}`,
        dismissalKey: `onedrive-old-copy:${copy.path}`,
        title: t("oneDrive.oldCopyCallout.title", { project: lastSegment(copy.projectRoot) }),
        description: t("oneDrive.oldCopyCallout.description", { folder: lastSegment(copy.path) }),
        dismissible: true,
        // Above the plugins line, which stays until the user reviews: the sidebar shows one
        // callout at a time, and this one is dismissed in a click.
        priority: 150,
        actions: fileManager
          ? [{ label: t("oneDrive.oldCopyCallout.show"), onPress: reveal, variant: "secondary" }]
          : [],
        testID: "onedrive-old-copy-callout",
      }),
    [callouts, copy.path, copy.projectRoot, fileManager, reveal, t],
  );

  return null;
}

/** The last segment of a daemon path, which on Windows uses backslashes. */
function lastSegment(path: string): string {
  return path.split(/[\\/]/).findLast(Boolean) ?? path;
}
