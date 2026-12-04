// @vitest-environment jsdom
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { arenaSessionQueryKey } from "./use-arena-session";
import { useArenaStream } from "./use-arena-stream";

const TEN_MINUTES_MS = 10 * 60_000;
const queryKey = arenaSessionQueryKey("server", "chat");
const snapshot = { chat: { status: "ready" } } as ArenaSnapshot;

function openChat(queryClient: QueryClient) {
  return renderHook(() => useArenaStream("server", "chat"), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

describe("useArenaStream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("drops a closed chat's snapshot ten minutes after its last viewer leaves", () => {
    const queryClient = new QueryClient();
    const chat = openChat(queryClient);
    act(() => {
      queryClient.setQueryData(queryKey, snapshot);
    });

    chat.unmount();
    vi.advanceTimersByTime(TEN_MINUTES_MS - 1);
    expect(queryClient.getQueryData(queryKey)).toBe(snapshot);
    vi.advanceTimersByTime(1);

    expect(queryClient.getQueryCache().find({ queryKey, exact: true })).toBeUndefined();
  });

  it("shows the kept snapshot at once when the chat opens again within ten minutes", () => {
    const queryClient = new QueryClient();
    const chat = openChat(queryClient);
    act(() => {
      queryClient.setQueryData(queryKey, snapshot);
    });
    chat.unmount();
    vi.advanceTimersByTime(TEN_MINUTES_MS - 1);

    const reopened = openChat(queryClient);
    vi.advanceTimersByTime(TEN_MINUTES_MS);

    expect(reopened.result.current.data).toBe(snapshot);
    expect(queryClient.getQueryData(queryKey)).toBe(snapshot);
  });
});
