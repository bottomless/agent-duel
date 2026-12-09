import { useEffect, useMemo } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useFileExplorerActions } from "@/hooks/use-file-explorer-actions";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSessionStore } from "@/stores/session-store";
import type { OpenFileDisposition, WorkspaceFileLocation } from "@/workspace/file-open";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { openWorkspaceSidePanelTab } from "@/workspace/side-panel-command";
import type { InlinePathTarget } from "./parse";
import { createInlinePathOpener } from "./path-open";

/**
 * Opens a path an assistant message links to: a file in a tab, a folder in the Files panel, and a
 * folder outside the workspace in the file manager. A battle's links are already absolute inside
 * the side's worktree, which sits under the chat's workspace, so both chats open them the same way.
 */
export function useInlinePathOpener(input: {
  serverId: string;
  workspaceId?: string;
  workspaceRoot: string;
  resolveRelativeFiles?: boolean;
  openFile: (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => void;
}): (target: InlinePathTarget, disposition: OpenFileDisposition) => void {
  const { serverId, workspaceId, workspaceRoot, resolveRelativeFiles } = input;
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const { revealDirectory } = useFileExplorerActions({ serverId, workspaceId, workspaceRoot });
  const openFile = useStableEvent(input.openFile);
  const openDirectory = useStableEvent((directoryPath: string) => {
    void revealDirectory(directoryPath);
    openWorkspaceSidePanelTab({ serverId, workspaceId, target: { kind: "files" } });
  });
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const opener = useMemo(
    () =>
      createInlinePathOpener({
        workspaceRoot,
        resolveRelativeFiles,
        client,
        openFile,
        openDirectory,
        openOutsideDirectory,
      }),
    [workspaceRoot, resolveRelativeFiles, client, openFile, openDirectory, openOutsideDirectory],
  );
  const isActive = useRetainedPanelActive();
  useEffect(() => {
    if (!isActive) opener.cancel();
    return () => opener.cancel();
  }, [opener, isActive]);
  return useStableEvent((target: InlinePathTarget, disposition: OpenFileDisposition) => {
    if (isActive) void opener.open(target, disposition);
  });
}
