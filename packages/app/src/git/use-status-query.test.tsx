/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CheckoutStatusClient,
  type CheckoutStatusPayload,
  refreshCheckoutStatus,
} from "./checkout-status-cache";
import { checkoutStatusQueryKey } from "./query-keys";
import { useCheckoutStatusQuery } from "./use-status-query";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));

const runtime = vi.hoisted(() => ({
  branch: "main",
  reads: 0,
  client: null as null | { getCheckoutStatus: (cwd: string) => Promise<unknown> },
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => runtime.client,
  useHostRuntimeIsConnected: () => true,
}));

const cwd = "/repo";

function checkoutStatus(requestId: string): CheckoutStatusPayload {
  return {
    cwd,
    error: null,
    requestId,
    isGit: true,
    isPaseoOwnedWorktree: false,
    repoRoot: cwd,
    currentBranch: runtime.branch,
    isDirty: false,
    baseRef: "main",
    aheadBehind: null,
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    hasRemote: true,
    remoteUrl: "git@github.com:example/repo.git",
    mainRepoRoot: null,
    remoteSignInRequired: false,
  };
}

// Like the daemon, every answer has a new requestId, even when the checkout did not move.
function answer(): CheckoutStatusPayload {
  runtime.reads += 1;
  return checkoutStatus(`checkout-status-${runtime.reads}`);
}

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

function followCheckout() {
  const options = { serverId: "server", cwd, followCheckout: true };
  return renderHook(() => useCheckoutStatusQuery(options), { wrapper });
}

async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("following the checkout on the New chat screen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    runtime.branch = "main";
    runtime.reads = 0;
    runtime.client = { getCheckoutStatus: vi.fn(async () => answer()) };
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("reads Git less and less while the checkout does not change", async () => {
    followCheckout();

    await wait(59_000);

    // A fixed 2 s poll reads 30 times a minute. Backing off reads at 0, 2, 6, 14 and 30 s.
    expect(runtime.reads).toBeGreaterThanOrEqual(3);
    expect(runtime.reads).toBeLessThanOrEqual(6);
  });

  it("goes back to a read every 2 s once a read finds a new branch", async () => {
    const { result } = followCheckout();
    await wait(31_000);
    const readsBeforeSwitch = runtime.reads;

    runtime.branch = "feature";
    await wait(30_000);
    expect(result.current.status?.currentBranch).toBe("feature");
    const readsAtSwitch = runtime.reads;

    await wait(2_000);
    expect(readsAtSwitch).toBe(readsBeforeSwitch + 1);
    expect(runtime.reads).toBe(readsAtSwitch + 1);
  });

  it("reads at once when the window gets focus back", async () => {
    followCheckout();
    await wait(31_000);
    const readsBeforeFocus = runtime.reads;

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runtime.reads).toBe(readsBeforeFocus + 1);

    // The back-off starts over: the next read is 4 s later, not 30 s.
    await wait(4_000);
    expect(runtime.reads).toBe(readsBeforeFocus + 2);
  });

  it("keeps backing off when pushed updates with the same checkout land between reads", async () => {
    followCheckout();

    // A pushed update carries the PR status too, so it never equals a read's answer. Push once
    // after every read (any cache write also restarts the poll timer, so no more often).
    const pushed = { ...checkoutStatus(`subscription:${cwd}`), prStatus: { status: null } };
    let readsSeen = runtime.reads;
    for (let ms = 0; ms < 59_000; ms += 100) {
      if (runtime.reads !== readsSeen) {
        readsSeen = runtime.reads;
        act(() => queryClient.setQueryData(checkoutStatusQueryKey("server", cwd), pushed));
      }
      await wait(100);
    }

    expect(runtime.reads).toBeGreaterThanOrEqual(3);
    expect(runtime.reads).toBeLessThanOrEqual(6);
  });

  it("lets a fresh read before acting see a branch switch when focus comes back during a poll", async () => {
    // Like DaemonClient, a request for a checkout joins the one already in flight. The daemon
    // answers with the checkout as it was when that request started.
    const answers: Array<() => void> = [];
    let inFlight: Promise<CheckoutStatusPayload> | null = null;
    const client: CheckoutStatusClient = {
      getCheckoutStatus: () => {
        if (inFlight) return inFlight;
        const status = answer();
        const request = new Promise<CheckoutStatusPayload>((resolve) => {
          answers.push(() => {
            inFlight = null;
            resolve(status);
          });
        });
        inFlight = request;
        return request;
      },
    };
    runtime.client = client;
    followCheckout();
    await act(async () => {
      answers.shift()?.();
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(answers).toHaveLength(1);

    // The branch moves while the poll is running. Opening the branch picker or sending reads
    // fresh, then the window gets focus.
    runtime.branch = "feature";
    const freshRead = refreshCheckoutStatus({ queryClient, client, serverId: "server", cwd });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    });
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        answers.shift()?.();
        await vi.advanceTimersByTimeAsync(0);
      });
    }

    await expect(freshRead).resolves.toMatchObject({ currentBranch: "feature" });
  });

  it("shows a branch switch by the next short poll when focus comes back during an older read", async () => {
    // Like DaemonClient, a request for a checkout joins the one already in flight. The daemon
    // answers with the checkout as it was when that request started.
    const answers: Array<() => void> = [];
    let inFlight: Promise<CheckoutStatusPayload> | null = null;
    runtime.client = {
      getCheckoutStatus: () => {
        if (inFlight) return inFlight;
        const status = answer();
        const request = new Promise<CheckoutStatusPayload>((resolve) => {
          answers.push(() => {
            inFlight = null;
            resolve(status);
          });
        });
        inFlight = request;
        return request;
      },
    };
    const { result } = followCheckout();
    // Back off to a 16 s gap and leave the next poll running. Without focus the one after it
    // would be 30 s away.
    for (const gap of [2_000, 4_000, 8_000, 16_000]) {
      await act(async () => {
        answers.shift()?.();
        await vi.advanceTimersByTimeAsync(gap);
      });
    }
    expect(answers).toHaveLength(1);

    // The branch moves while a poll is running, then the window gets focus. The focus read joins
    // that poll, so it answers with the old branch.
    runtime.branch = "feature";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      answers.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status?.currentBranch).toBe("main");

    // Focus put the gap back to the short end, so the next poll comes within 4 s and shows it.
    await wait(4_000);
    expect(answers).toHaveLength(1);
    await act(async () => {
      answers.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status?.currentBranch).toBe("feature");
  });

  it("does not poll when it is not following the checkout", async () => {
    renderHook(() => useCheckoutStatusQuery({ serverId: "server", cwd }), { wrapper });

    await wait(59_000);

    expect(runtime.reads).toBe(1);
  });
});
