/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArenaSnapshotSchema, type ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ArenaStreamPacket } from "@getpaseo/protocol/arena/stream";
import type { ArenaStreamClient } from "./stream-subscription";
import { useArenaStream } from "./use-arena-stream";
import { useArenaLoopbackHidesHistoryError } from "./use-loopback-history";
import { useArenaShownBattleStore } from "./shown-battle";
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

describe("the snapshot of a battle its chat shows", () => {
  const chatKey = ["arena", "session", "server", "agent"];
  const turnKey = ["arena", "turn", "server", "agent", "turn"];

  afterEach(() => {
    useArenaShownBattleStore.setState({ byAgent: {} });
  });

  it("stays while the chat is open with its tab hidden, and goes a minute after it is hidden", async () => {
    queryClient.setQueryData(chatKey, snapshot);
    queryClient.setQueryData(turnKey, snapshot);
    act(() => useArenaShownBattleStore.getState().show("agent", "turn"));
    // The workspace reads the chat's snapshot for as long as it is mounted.
    const workspace = renderHook(() => useArenaStream("server", "agent"), { wrapper });
    // Newer tabs in the pane unmount the chat's tab, and the shown battle with it.
    renderHook(() => useArenaStream("server", "agent", "turn"), { wrapper }).unmount();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(queryClient.getQueryData(turnKey)).toBe(snapshot);

    act(() => useArenaShownBattleStore.getState().hide("agent"));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(queryClient.getQueryData(turnKey)).toBeUndefined();
    workspace.unmount();
  });

  it("goes a minute after the chat's own snapshot", async () => {
    queryClient.setQueryData(chatKey, snapshot);
    queryClient.setQueryData(turnKey, snapshot);
    act(() => useArenaShownBattleStore.getState().show("agent", "turn"));
    const workspace = renderHook(() => useArenaStream("server", "agent"), { wrapper });
    renderHook(() => useArenaStream("server", "agent", "turn"), { wrapper }).unmount();

    workspace.unmount();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(queryClient.getQueryData(chatKey)).toBeUndefined();
    expect(queryClient.getQueryData(turnKey)).toBe(snapshot);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(queryClient.getQueryData(turnKey)).toBeUndefined();
  });
});

/** A daemon connection that hands each packet to the subscription it names. */
function streamingClient() {
  const subscriptions: string[] = [];
  let listener: Parameters<ArenaStreamClient["subscribeArenaUpdates"]>[0] | undefined;
  const streaming: ArenaStreamClient = {
    ...client,
    subscribeArenaUpdates: (next) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    subscribeConnectionStatus: (connection) => {
      connection({ status: "connected" });
      return () => {};
    },
    arenaStreamSubscribe: async (_agent, id) => {
      subscriptions.push(id);
    },
  };
  useSessionStore.setState({
    sessions: { server: { client: streaming, serverInfo: { features: { arena: true } } } },
  } as never);
  return {
    /** Delivers `packet`, then lets the query cache tell its readers. */
    emit: async (packet: ArenaStreamPacket) => {
      act(() => listener?.({ ...packet, subscriptionId: subscriptions.at(-1)! }));
      await act(() => vi.advanceTimersByTimeAsync(0));
    },
    subscriptions,
  };
}

const decoded = (value: ArenaSnapshot): ArenaSnapshot => JSON.parse(JSON.stringify(value));

/** A battle whose side B is writing its answer. */
const running = ArenaSnapshotSchema.parse({
  ...snapshot,
  chat: { ...snapshot.chat, status: "battle_active" },
  runs: [
    {
      id: "run-b",
      side: "b",
      sessionID: "session-b",
      descendantSessionIDs: [],
      worktree: "/tmp/b",
      worktreeName: "b",
      worktreeActive: true,
      runState: "pending",
      durationMs: null,
      selectable: false,
      applicable: false,
      canRetry: false,
      startedAt: "2026-12-06T12:00:00.000Z",
      promptMessageID: "b-prompt",
      messages: [{ id: "b-answer", role: "assistant", sessionID: "session-b" }],
      parts: { "b-answer": [{ id: "b-text", type: "text", text: "Working" }] },
    },
  ],
});

describe("a stream that repeats what the panes show", () => {
  it("does not draw them again", async () => {
    const daemon = streamingClient();
    let renders = 0;
    const view = renderHook(
      () => {
        renders += 1;
        return useArenaStream("server", "agent");
      },
      { wrapper },
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    await daemon.emit({ generation: "g", sequence: 1, frame: { kind: "snapshot", snapshot } });
    expect(view.result.current.data).toBe(snapshot);
    const drawn = renders;

    // A state change that changes nothing.
    await daemon.emit({
      generation: "g",
      sequence: 2,
      frame: { kind: "changes", changes: [{ kind: "state", snapshot: decoded(snapshot) }] },
    });
    await act(() => vi.advanceTimersByTimeAsync(100));
    // The conflict callout's refresh, answered with the same chat.
    let refreshed: Promise<unknown> | undefined;
    act(() => {
      refreshed = view.result.current.refetch();
    });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(daemon.subscriptions).toHaveLength(2);
    await daemon.emit({
      generation: "h",
      sequence: 1,
      frame: { kind: "snapshot", snapshot: decoded(snapshot) },
    });
    await act(async () => {
      await refreshed;
    });

    expect(renders).toBe(drawn);
    expect(view.result.current.data).toBe(snapshot);
    view.unmount();
  });

  it("still fetches history a loopback refusal hid once the stream answers again", async () => {
    const daemon = streamingClient();
    queryClient.setQueryData(["arena", "session", "server", "agent"], snapshot);
    const retryHistory = vi.fn();
    const view = renderHook(
      () => ({
        hidden: useArenaLoopbackHidesHistoryError({
          serverId: "server",
          agentId: "agent",
          historyFailed: true,
          retryHistory,
        }),
        stream: useArenaStream("server", "agent"),
      }),
      { wrapper },
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    await daemon.emit({
      generation: "g",
      sequence: 1,
      frame: { kind: "reset", reason: "loopback", code: "loopback_required" },
    });
    expect(view.result.current.hidden).toBe(true);

    // Retry; the engine starts and answers with the chat the panes already show.
    act(() => view.result.current.stream.subscription?.retry());
    await act(() => vi.advanceTimersByTimeAsync(1));
    await daemon.emit({
      generation: "h",
      sequence: 1,
      frame: { kind: "snapshot", snapshot: decoded(snapshot) },
    });
    expect(view.result.current.hidden).toBe(false);
    expect(retryHistory).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});

describe("the history banner's loopback check", () => {
  it("does not render for a running side's packets", async () => {
    const daemon = streamingClient();
    let renders = 0;
    const view = renderHook(
      () => {
        renders += 1;
        return useArenaLoopbackHidesHistoryError({
          serverId: "server",
          agentId: "agent",
          historyFailed: true,
          retryHistory: () => {},
        });
      },
      { wrapper },
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    await daemon.emit({
      generation: "g",
      sequence: 1,
      frame: { kind: "snapshot", snapshot: running },
    });
    const drawn = renders;

    // A running side sends a packet about every 100 ms, and the stream draws each one.
    let text = "Working";
    for (let sequence = 2; sequence <= 11; sequence += 1) {
      const words = ` step ${sequence}`;
      await daemon.emit({
        generation: "g",
        sequence,
        frame: {
          kind: "changes",
          changes: [
            {
              kind: "text",
              runId: "run-b",
              messageId: "b-answer",
              partId: "b-text",
              offset: text.length,
              text: words,
            },
          ],
        },
      });
      text += words;
      await act(() => vi.advanceTimersByTimeAsync(100));
    }

    const drawnSnapshot = queryClient.getQueryData<ArenaSnapshot>([
      "arena",
      "session",
      "server",
      "agent",
    ]);
    expect(drawnSnapshot?.runs[0]?.parts?.["b-answer"]).toMatchObject([{ text }]);
    expect(renders).toBe(drawn);
    expect(view.result.current).toBe(false);
    view.unmount();
  });
});
