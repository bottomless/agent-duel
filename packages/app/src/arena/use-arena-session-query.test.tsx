/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArenaSnapshotSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ArenaStreamClient } from "./stream-subscription";
import { useArenaSessionControl } from "./use-arena-session";
import { useSessionStore } from "@/stores/session-store";

class Client implements ArenaStreamClient {
  isConnected = true;
  subscriptions: string[] = [];
  unsubscriptions: string[] = [];
  private listener: Parameters<ArenaStreamClient["subscribeArenaUpdates"]>[0] | undefined;
  getLastServerInfoMessage() {
    return { arenaDatabaseUpgrade: null };
  }
  on() {
    return () => {};
  }
  subscribeArenaUpdates(listener: Parameters<ArenaStreamClient["subscribeArenaUpdates"]>[0]) {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }
  subscribeConnectionStatus(
    listener: Parameters<ArenaStreamClient["subscribeConnectionStatus"]>[0],
  ) {
    listener({ status: "connected" });
    return () => {};
  }
  async arenaStreamSubscribe(_agent: string, id: string) {
    this.subscriptions.push(id);
  }
  async arenaStreamUnsubscribe(id: string) {
    this.unsubscriptions.push(id);
  }
  async arenaStreamAck() {}
  /** Answers the latest subscribe with a snapshot of the chat. */
  answer(trunkConflicts?: string[]) {
    const snapshot = ArenaSnapshotSchema.parse({
      chat: {
        id: "chat",
        status: "ready",
        canonicalSessionID: "s",
        canonicalSHA: "sha",
        trunk: { worktreeName: "trunk" },
        ...(trunkConflicts ? { trunkConflicts } : {}),
      },
      environment: {},
      history: [],
      events: [],
      runs: [],
    });
    this.listener?.({
      subscriptionId: this.subscriptions.at(-1)!,
      generation: this.subscriptions.at(-1)!,
      sequence: 1,
      frame: { kind: "snapshot", snapshot },
    });
  }
}

let client: Client;
let queryClient: QueryClient;
const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(QueryClientProvider, { client: queryClient }, children);

/** The panes of one open chat that each read its session. */
function useChatPanes() {
  useArenaSessionControl("server", "agent");
  useArenaSessionControl("server", "agent");
  return useArenaSessionControl("server", "agent");
}

beforeEach(() => {
  vi.useFakeTimers();
  client = new Client();
  queryClient = new QueryClient();
  useSessionStore.setState({
    sessions: { server: { client, serverInfo: { features: { arena: true } } } },
  } as never);
});

afterEach(() => {
  useSessionStore.setState({ sessions: {} } as never);
  vi.useRealTimers();
});

async function open() {
  const view = renderHook(useChatPanes, { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(0));
  return view;
}

describe("conflict re-read", () => {
  it("resubscribes a conflicted chat once per period however many panes read it", async () => {
    const view = await open();
    expect(client.subscriptions).toHaveLength(1);
    await act(async () => client.answer(["src/a.ts"]));

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await act(async () => client.answer(["src/a.ts"]));
    expect(client.subscriptions).toHaveLength(2);
    expect(client.unsubscriptions).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(client.subscriptions).toHaveLength(3);
    view.unmount();
  });

  it("stops re-reading once the conflicts clear", async () => {
    const view = await open();
    await act(async () => client.answer(["src/a.ts"]));
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await act(async () => client.answer());

    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(client.subscriptions).toHaveLength(2);
    view.unmount();
  });

  it("keeps re-reading while one pane stays and stops when the last one leaves", async () => {
    const first = await open();
    const second = renderHook(() => useArenaSessionControl("server", "agent"), { wrapper });
    await act(async () => client.answer(["src/a.ts"]));

    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(client.subscriptions).toHaveLength(2);

    second.unmount();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(client.subscriptions).toHaveLength(2);
  });
});
