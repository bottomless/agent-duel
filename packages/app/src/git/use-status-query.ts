import { useQuery } from "@tanstack/react-query";
import equal from "fast-deep-equal/es6";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isWeb } from "@/constants/platform";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { checkoutStatusQueryKey } from "@/git/query-keys";
import { decodeUtf8 } from "@/utils/decode-utf8";
import { type CheckoutStatusPayload, fetchCheckoutStatus } from "./checkout-status-cache";

export type { CheckoutStatusPayload } from "./checkout-status-cache";

export const CHECKOUT_STATUS_STALE_TIME = 15_000;

// Each follow read is a full local Git refresh. Double the gap after every read that found the
// checkout unchanged and drop back as soon as one did not, as the daemon's degraded watch poll
// does. Entry, resume, window focus and a HEAD change read at once.
const CHECKOUT_FOLLOW_INTERVAL_MS = 2_000;
const CHECKOUT_FOLLOW_MAX_INTERVAL_MS = 30_000;

// A branch switch, a detached checkout or a rename rewrites HEAD, or in a reftable repository the
// table list. The daemon's file watch sees that at once without running Git, so a switch made
// outside the app shows while the poll is backed off. In a linked worktree .git is a file naming
// the real git dir.
function watchGitHead(client: DaemonClient, repoRoot: string, onChange: () => void): () => void {
  const stop = new AbortController();
  const signal = stop.signal;
  const watch = async (cwd: string, path: string) => {
    const { initial, unsubscribe } = await client.subscribeFile({ cwd, path, signal }, onChange);
    if (initial.status === "ready") return true;
    void unsubscribe();
    return false;
  };
  const start = async () => {
    let gitDir = repoRoot;
    let inGitDir = ".git/";
    if (!(await watch(repoRoot, ".git/HEAD"))) {
      const dotGit = decodeUtf8((await client.readFile(repoRoot, ".git")).bytes);
      const named = /^gitdir: (.+)$/m.exec(dotGit)?.[1]?.trim();
      if (!named || signal.aborted) return;
      gitDir = /^([A-Za-z]:)?[\\/]/.test(named) ? named : `${repoRoot}/${named}`;
      inGitDir = "";
      if (!(await watch(gitDir, "HEAD"))) return;
    }
    await watch(gitDir, `${inGitDir}reftable/tables.list`);
  };
  // A host or checkout that cannot be watched keeps the backed-off poll alone.
  start().catch(() => undefined);
  // Aborting releases every watch, including one still being set up.
  return () => stop.abort();
}

// Every response carries a fresh requestId; any other difference is a change.
function isSameCheckoutStatus(a: CheckoutStatusPayload, b: CheckoutStatusPayload): boolean {
  const { requestId: _a, ...left } = a;
  const { requestId: _b, ...right } = b;
  return equal(left, right);
}

interface UseCheckoutStatusQueryOptions {
  serverId: string;
  cwd: string;
  followCheckout?: boolean;
}

export function useCheckoutStatusQuery({
  serverId,
  cwd,
  followCheckout = false,
}: UseCheckoutStatusQueryOptions) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const followIntervalMsRef = useRef(CHECKOUT_FOLLOW_INTERVAL_MS);
  // Compared with this hook's own last read, not the cache, which pushes and refreshes also write.
  const lastReadRef = useRef<CheckoutStatusPayload | null>(null);

  const query = useQuery({
    queryKey: checkoutStatusQueryKey(serverId, cwd),
    queryFn: async () => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const next = await fetchCheckoutStatus({ client, serverId, cwd, refreshGit: followCheckout });
      const previous = lastReadRef.current;
      lastReadRef.current = next;
      followIntervalMsRef.current =
        previous && isSameCheckoutStatus(previous, next)
          ? Math.min(followIntervalMsRef.current * 2, CHECKOUT_FOLLOW_MAX_INTERVAL_MS)
          : CHECKOUT_FOLLOW_INTERVAL_MS;
      return next;
    },
    enabled: !!client && isConnected && !!cwd,
    staleTime: Infinity,
    // Freshness is push-driven (checkout_status_update applied globally); with
    // staleTime: Infinity, refetchOnMount only fires after an explicit invalidation
    // (e.g. reconnect), which is exactly when the push stream may have been missed.
    refetchOnMount: true,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    refetchInterval: followCheckout ? () => followIntervalMsRef.current : false,
  });

  const { refetch } = query;
  const readNow = useCallback(() => {
    followIntervalMsRef.current = CHECKOUT_FOLLOW_INTERVAL_MS;
    // Join a read already running. Cancelling it would not stop its daemon request, so a fresh
    // read waiting on it (refreshCheckoutStatus) would join that older request instead.
    void refetch({ cancelRefetch: false });
  }, [refetch]);
  useEffect(() => {
    // A project without workspaces has no daemon observer yet. Read local Git on
    // entry/resume and window focus as well as on the interval; keep this off the
    // foreground refresh key.
    if (!followCheckout || !client || !isConnected || !cwd) return;
    readNow();
    if (!isWeb || typeof window === "undefined") return;
    window.addEventListener("focus", readNow);
    return () => window.removeEventListener("focus", readNow);
  }, [followCheckout, client, isConnected, serverId, cwd, readNow]);

  const repoRoot = followCheckout && query.data?.isGit ? query.data.repoRoot : null;
  useEffect(() => {
    if (!client || !isConnected || !repoRoot) return;
    return watchGitHead(client, repoRoot, readNow);
  }, [client, isConnected, repoRoot, readNow]);

  return {
    status: query.data ?? null,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
  };
}

/**
 * Subscribe to checkout status updates from the React Query cache without
 * initiating a fetch. Useful for list rows where a parent component prefetches
 * only the visible agents.
 */
export function useCheckoutStatusCacheOnly({ serverId, cwd }: UseCheckoutStatusQueryOptions) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);

  return useQuery({
    queryKey: checkoutStatusQueryKey(serverId, cwd),
    queryFn: async () => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      return await fetchCheckoutStatus({ client, serverId, cwd });
    },
    enabled: false,
    staleTime: CHECKOUT_STATUS_STALE_TIME,
  });
}
