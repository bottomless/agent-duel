import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { ArenaProjectCloudSync } from "@getpaseo/protocol/arena/rpc-schemas";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { useFetchQuery } from "@/data/query";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { cloudSyncProviderLabel } from "./cloud-sync-provider";

/** Mounted once for the app: the warning for the project of the workspace on screen. */
export function CloudSyncCalloutSource() {
  const selection = useActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const projectRoot = useWorkspaceFields(
    serverId,
    selection?.workspaceId ?? null,
    (workspace) => workspace.projectRootPath,
  );
  if (!serverId || !projectRoot) return null;
  return <ProjectCloudSyncCallout serverId={serverId} projectRoot={projectRoot} />;
}

/**
 * A sidebar callout while the project sits in a folder a cloud sync client syncs (OneDrive on
 * Windows): every battle writes and deletes thousands of files in its `.agent-duel`, which the
 * client then syncs. It only asks the user to move the project; it never blocks a send or moves
 * anything. "Continue anyway" hides it for this project for good.
 */
export function ProjectCloudSyncCallout({
  serverId,
  projectRoot,
}: {
  serverId: string;
  projectRoot: string;
}) {
  const { t } = useTranslation();
  const callouts = useSidebarCallouts();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const query = useFetchQuery<ArenaProjectCloudSync | null>({
    queryKey: ["arena", "project", "cloud-sync", serverId, projectRoot],
    dataShape: "value",
    // Where a folder sits does not change while it is open; a moved project is another path. A
    // failed ask holds no answer, so the next mount asks again, after the user signs in say.
    immutableWhen: () => true,
    queryFn: () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.getArenaProjectCloudSync(projectRoot);
    },
    enabled: Boolean(client && isConnected),
    retry: false,
  });
  const cloudSync = query.data ?? null;
  const id = `cloud-sync:${serverId}:${projectRoot}`;
  const continueAnyway = useStableEvent(() => callouts.dismiss(id));

  useEffect(() => {
    if (!cloudSync) return;
    const provider = cloudSyncProviderLabel(cloudSync.provider);
    const folder = cloudSync.suggestedFolder;
    return callouts.show({
      id,
      dismissalKey: id,
      title: provider
        ? t("cloudSync.callout.title", { provider })
        : t("cloudSync.callout.titleUnnamed"),
      description: provider
        ? t("cloudSync.callout.description", { provider, folder })
        : t("cloudSync.callout.descriptionUnnamed", { folder }),
      // The labeled action is the only way to hide it, so its meaning is never a guess.
      dismissible: false,
      // Below a desktop update, above the plugins review, which waits until the user decides.
      priority: 150,
      actions: [
        {
          label: t("cloudSync.callout.continueAnyway"),
          onPress: continueAnyway,
          variant: "secondary",
          testID: "cloud-sync-callout-continue",
        },
      ],
      testID: "cloud-sync-callout",
    });
  }, [callouts, cloudSync, continueAnyway, id, t]);

  return null;
}
