import { useQuery, useQueryClient } from "@tanstack/react-query";
import equal from "fast-deep-equal/es6";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { isWeb } from "@/constants/platform";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { checkoutStatusQueryKey } from "@/git/query-keys";
import { type CheckoutStatusPayload, fetchCheckoutStatus } from "./checkout-status-cache";

export type { CheckoutStatusPayload } from "./checkout-status-cache";

export const CHECKOUT_STATUS_STALE_TIME = 15_000;

// Each follow read is a full local Git refresh. Double the gap after every read that found the
// checkout unchanged and drop back as soon as one did not, as the daemon's degraded watch poll
// does. Entry, resume and window focus read at once.
const CHECKOUT_FOLLOW_INTERVAL_MS = 2_000;
const CHECKOUT_FOLLOW_MAX_INTERVAL_MS = 30_000;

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
  const queryClient = useQueryClient();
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
  useEffect(() => {
    // A project without workspaces has no daemon observer yet. Read local Git on
    // entry/resume and window focus as well as on the interval; keep this off the
    // foreground refresh key.
    if (!followCheckout || !client || !isConnected || !cwd) return;
    const readNow = () => {
      followIntervalMsRef.current = CHECKOUT_FOLLOW_INTERVAL_MS;
      // Join a read already running. Cancelling it would not stop its daemon request, so a fresh
      // read waiting on it (refreshCheckoutStatus) would join that older request instead.
      return refetch({ cancelRefetch: false });
    };
    void readNow();
    if (!isWeb || typeof window === "undefined") return;
    const readOnFocus = () => {
      // A read still running when focus comes back may have started before what changed.
      const running =
        queryClient.getQueryState(checkoutStatusQueryKey(serverId, cwd))?.fetchStatus ===
        "fetching";
      void readNow().then(() => (running ? readNow() : undefined));
    };
    window.addEventListener("focus", readOnFocus);
    return () => window.removeEventListener("focus", readOnFocus);
  }, [followCheckout, client, isConnected, serverId, cwd, refetch, queryClient]);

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
