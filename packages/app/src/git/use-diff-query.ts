import { shareCheckoutDiff } from "./diff-sharing";
import { useSessionStore } from "@/stores/session-store";
import { useMemo } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useReplicaQuery } from "@/data/query";
import { checkoutDiffPushRoute } from "@/data/push-router";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  checkoutDiffComparisonError,
  deriveCheckoutDiffResult,
  type CheckoutDiffSnapshot,
} from "./diff-snapshot";
export { deriveCheckoutDiffResult } from "./diff-snapshot";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { checkoutDiffQueryKey } from "@/git/query-keys";

interface UseCheckoutDiffQueryOptions {
  serverId: string;
  cwd: string;
  mode: "uncommitted" | "base" | "all";
  baseRef?: string;
  /** `baseRef` is a snapshot commit on top of HEAD rather than a commit on its history. */
  baseIsSnapshot?: boolean;
  ignoreWhitespace?: boolean;
  enabled?: boolean;
  queryScope?: string;
}

type CheckoutDiffQueryPayload = CheckoutDiffSnapshot;

// Re-export the canonical protocol type so all consumers share one definition.
export type { ParsedDiffFile };
export type DiffHunk = ParsedDiffFile["hunks"][number];
export type DiffLine = DiffHunk["lines"][number];
export type HighlightToken = NonNullable<DiffLine["tokens"]>[number];

export function normalizeCheckoutDiffCompare(compare: {
  mode: "uncommitted" | "base" | "all";
  baseRef?: string;
  baseIsSnapshot?: boolean;
  ignoreWhitespace?: boolean;
}): {
  mode: "uncommitted" | "base" | "all";
  baseRef?: string;
  baseIsSnapshot?: boolean;
  ignoreWhitespace?: boolean;
} {
  const ignoreWhitespace = compare.ignoreWhitespace === true;
  const trimmedBaseRef = compare.baseRef?.trim();
  // Uncommitted is measured from HEAD, so it keeps a base only when that base is a snapshot.
  const snapshot = compare.baseIsSnapshot === true && Boolean(trimmedBaseRef);
  if (compare.mode === "uncommitted" && !snapshot) {
    return { mode: "uncommitted", ignoreWhitespace };
  }
  return {
    mode: compare.mode,
    ...(trimmedBaseRef ? { baseRef: trimmedBaseRef } : {}),
    ...(snapshot ? { baseIsSnapshot: true } : {}),
    ignoreWhitespace,
  };
}

export function useCheckoutDiffQuery({
  serverId,
  cwd,
  mode,
  baseRef,
  baseIsSnapshot,
  ignoreWhitespace,
  enabled = true,
  queryScope,
}: UseCheckoutDiffQueryOptions) {
  // COMPAT(checkoutDiffAll): added in v0.12.0, remove after 2027-04-21 once host floor includes All changes.
  const allSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.checkoutDiffAll === true,
  );
  const requiresUpdate = mode === "all" && !allSupported;
  const retainedPanelActive = useRetainedPanelActive();
  const queryEnabled = enabled && retainedPanelActive;
  const isConnected = useHostRuntimeIsConnected(serverId);
  const normalizedCompare = useMemo(
    () => normalizeCheckoutDiffCompare({ mode, baseRef, baseIsSnapshot, ignoreWhitespace }),
    [mode, baseRef, baseIsSnapshot, ignoreWhitespace],
  );
  const compareMode = normalizedCompare.mode;
  const compareBaseRef = normalizedCompare.baseRef;
  const compareIgnoreWhitespace = normalizedCompare.ignoreWhitespace;
  const queryKey = useMemo(() => {
    const comparisonKey = checkoutDiffQueryKey(
      serverId,
      cwd,
      compareMode,
      compareBaseRef,
      compareIgnoreWhitespace,
    );
    const normalizedScope = queryScope?.trim();
    return normalizedScope ? [...comparisonKey, "scope", normalizedScope] : comparisonKey;
  }, [serverId, cwd, compareMode, compareBaseRef, compareIgnoreWhitespace, queryScope]);
  const subscriptionId = useMemo(() => `checkoutDiff:${JSON.stringify(queryKey)}`, [queryKey]);
  const comparisonError =
    queryEnabled && isConnected ? checkoutDiffComparisonError(normalizedCompare) : null;
  const routeEnabled = Boolean(
    queryEnabled && isConnected && cwd && !requiresUpdate && !comparisonError,
  );

  const query = useReplicaQuery<CheckoutDiffQueryPayload>({
    queryKey,
    structuralSharing: shareCheckoutDiff,
    enabled: routeEnabled,
    pushEvent: "checkout_diff_update",
    meta: checkoutDiffPushRoute({
      enabled: routeEnabled,
      serverId,
      subscriptionId,
      cwd,
      compare: normalizedCompare,
    }),
  });

  const boundaryError =
    requiresUpdate && isConnected
      ? { code: "UNKNOWN" as const, message: "Update the host to view All changes" }
      : comparisonError;
  return deriveCheckoutDiffResult(
    boundaryError
      ? { requestId: "unavailable", cwd, files: [], error: boundaryError }
      : (query.data ?? null),
  );
}
