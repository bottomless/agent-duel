import type { Href } from "expo-router";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { buildHostRootRoute, buildNewWorkspaceRoute } from "@/utils/host-routes";
import { resolveWorkspaceRouteId } from "@/utils/workspace-identity";

interface ArchiveRedirectInput {
  serverId: string;
  archivedWorkspaceId: string;
  workspaces: Iterable<WorkspaceDescriptor>;
}

function findArchivedWorkspaceProject(
  input: ArchiveRedirectInput,
): { workspace: WorkspaceDescriptor; sourceDirectory: string } | null {
  const archivedWorkspaceId = resolveWorkspaceRouteId({
    routeWorkspaceId: input.archivedWorkspaceId,
  });
  if (!archivedWorkspaceId) return null;
  const workspace =
    Array.from(input.workspaces).find((candidate) => candidate.id === archivedWorkspaceId) ?? null;
  const sourceDirectory = workspace?.projectRootPath || workspace?.workspaceDirectory;
  if (!workspace || !sourceDirectory) return null;
  return { workspace, sourceDirectory };
}

/** The project New chat opens after the archive, or null when the redirect goes to the host root. */
export function resolveWorkspaceArchiveSourceDirectory(input: ArchiveRedirectInput): string | null {
  return findArchivedWorkspaceProject(input)?.sourceDirectory ?? null;
}

export function buildWorkspaceArchiveRedirectRoute(input: ArchiveRedirectInput): Href {
  const archived = findArchivedWorkspaceProject(input);
  if (!archived) {
    return buildHostRootRoute(input.serverId);
  }
  return buildNewWorkspaceRoute({
    serverId: input.serverId,
    sourceDirectory: archived.sourceDirectory,
    displayName: archived.workspace.projectDisplayName,
    projectId: archived.workspace.projectId,
  });
}
