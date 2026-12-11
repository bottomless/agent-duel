import { createContext, useCallback, useContext, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useFetchQueries } from "@/data/query";
import { arenaSizeErrorOr, isArenaSizeError } from "./chat-too-large";
import type { InlinePathTarget } from "@/assistant-file-links/parse";
import type { OpenFileDisposition } from "@/workspace/file-open";
import type { ToastApi } from "@/components/toast-host";

type UnknownRecord = Record<string, unknown>;

/** The host services shared by a battle's panes; paths are resolved against each run's worktree. */
interface ArenaPartSource {
  serverId: string;
  agentId: string;
  /**
   * The chat's daemon client. The chat reads it once for every row: a pane draws thousands of
   * rows, and a store subscription in each ran its selector on every session store update.
   */
  client: DaemonClient | null;
  /** The chat's workspace, where the applied side's files are once its worktree is gone. */
  workspaceRoot?: string;
  /**
   * Opens a path an answer links to. One opener serves every row, as `client` does. A side's links
   * arrive absolute inside its worktree, which sits under the chat's workspace, so they open as a
   * normal chat's do: a folder in the Files panel, a file in a tab.
   */
  openPath?: (target: InlinePathTarget, disposition: OpenFileDisposition) => void;
  toast?: ToastApi;
}

export const ArenaPartSourceContext = createContext<ArenaPartSource | null>(null);

function record(value: unknown): UnknownRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

/** A snapshot sends a tool call's large fields shortened and lists them (engine `withPartPreviews`). */
export function arenaToolPartPreviewed(part: UnknownRecord): boolean {
  const previewed = record(part.state)?.previewed;
  return Array.isArray(previewed) && previewed.length > 0;
}

type Opened = "never" | "open" | "closed";

/**
 * The part whole once its finished call is opened, when its snapshot copy was shortened. A running
 * call keeps its preview, whose end is the latest output, and so does a call whose fetch fails.
 * `onOpenedChange` follows the row's inline details.
 */
export function useFullToolPart(part: UnknownRecord, runId: string | undefined) {
  const source = useContext(ArenaPartSourceContext);
  const queryClient = useQueryClient();
  const partId = typeof part.id === "string" ? part.id : undefined;
  const queryKey = ["arena", "run-part", source?.serverId, source?.agentId, runId, partId];
  // A row drawn again, folded into earlier updates or in the battle's summary, starts with the
  // query an earlier row loaded. The chat keeps the call open but reports that only after the first
  // render, so without it the open row would draw the preview first and then the whole part.
  const [opened, setOpened] = useState<Opened>(() =>
    arenaToolPartPreviewed(part) && queryClient.getQueryData(queryKey) !== undefined
      ? "closed"
      : "never",
  );
  const onOpenedChange = useCallback((expanded: boolean) => {
    setOpened((current) => {
      if (expanded) return "open";
      return current === "never" ? "never" : "closed";
    });
  }, []);
  const client = source?.client ?? null;
  const status = record(part.state)?.status;
  // A long run draws thousands of calls and few are opened, so a row holds no query, and the cache
  // no entry for it, until it is first opened. It keeps the query after that, so a closed row still
  // shows what it loaded.
  const [query] = useFetchQueries<UnknownRecord | null>(
    opened === "never"
      ? []
      : [
          {
            queryKey,
            dataShape: "value",
            // A finished call's part does not change: this only bounds how long it is kept, and a
            // row opened again reads the kept copy.
            staleTimeMs: 5 * 60_000,
            gcTime: 5 * 60_000,
            refetchOnMount: false,
            queryFn: async () => {
              if (!client || !source || !runId || !partId) return null;
              try {
                return record(
                  await client.arenaRunPart(source.agentId, runId, partId, {
                    ...(typeof part.sessionID === "string" ? { sessionId: part.sessionID } : {}),
                    ...(typeof part.messageID === "string" ? { messageId: part.messageID } : {}),
                  }),
                );
              } catch (error) {
                throw arenaSizeErrorOr(error);
              }
            },
            // A part too large to send is refused the same way every time.
            retry: (failures, error) => failures < 2 && !isArenaSizeError(error),
            enabled:
              opened === "open" &&
              status !== "running" &&
              status !== "pending" &&
              arenaToolPartPreviewed(part) &&
              Boolean(client && source && runId && partId),
          },
        ],
  );
  return { part: query?.data ?? part, onOpenedChange };
}
