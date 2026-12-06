/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArenaSnapshotSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ArenaStreamClient } from "./stream-subscription";
import { useArenaStream } from "./use-arena-stream";
import { useSessionStore } from "@/stores/session-store";

const client: ArenaStreamClient = {
  isConnected: true,
  getLastServerInfoMessage: () => null,
  on: () => () => {},
  subscribeArenaUpdates: () => () => {},
  subscribeConnectionStatus: () => () => {},
  arenaStreamSubscribe: async () => {},
  arenaStreamUnsubscribe: async () => {},
  arenaStreamAck: async () => {},
};

const snapshot = ArenaSnapshotSchema.parse({
  chat: {
    id: "chat",
    status: "ready",
    canonicalSessionID: "s",
    canonicalSHA: "sha",
    trunk: { worktreeName: "trunk" },
  },
  environment: {},
  history: [],
  events: [],
  runs: [],
});

let queryClient: QueryClient;
const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(QueryClientProvider, { client: queryClient }, children);

beforeEach(() => {
  vi.useFakeTimers();
  queryClient = new QueryClient();
  useSessionStore.setState({
    sessions: { server: { client, serverInfo: { features: { arena: true } } } },
  } as never);
});

afterEach(() => {
  queryClient.clear();
  useSessionStore.setState({ sessions: {} } as never);
  vi.useRealTimers();
});

describe.each([
  { target: "the current chat", turnId: undefined, key: ["arena", "session", "server", "agent"] },
  { target: "a shown turn", turnId: "turn", key: ["arena", "turn", "server", "agent", "turn"] },
])("the snapshot of $target", ({ turnId, key }) => {
  it("is dropped a minute after the last pane showing it closes", async () => {
    // An answer or a battle start writes the snapshot before any pane reads it.
    queryClient.setQueryData(key, snapshot);
    const first = renderHook(() => useArenaStream("server", "agent", turnId), { wrapper });
    const second = renderHook(() => useArenaStream("server", "agent", turnId), { wrapper });
    expect(first.result.current.data).toBe(snapshot);

    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(queryClient.getQueryData(key)).toBe(snapshot);

    second.unmount();
    await act(() => vi.advanceTimersByTimeAsync(60_000 - 1));
    expect(queryClient.getQueryData(key)).toBe(snapshot);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });

  it("is shown again from the cache when a pane reopens within a minute", async () => {
    queryClient.setQueryData(key, snapshot);
    renderHook(() => useArenaStream("server", "agent", turnId), { wrapper }).unmount();
    await act(() => vi.advanceTimersByTimeAsync(50_000));

    const reopened = renderHook(() => useArenaStream("server", "agent", turnId), { wrapper });
    expect(reopened.result.current.data).toBe(snapshot);
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(queryClient.getQueryData(key)).toBe(snapshot);
    reopened.unmount();
  });
});
