/**
 * @vitest-environment jsdom
 */
import React from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { createUserMessage, type StreamItem } from "@/types/stream";
import { usePendingArenaPrompt } from "./use-pending-arena-prompt";

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: unknown) => unknown) => select({ sessions: {} }),
}));

/** `items`, counting how many of its rows are read. */
function counted(items: StreamItem[]) {
  let reads = 0;
  const watched = new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  return { items: watched, reads: () => reads };
}

function rows(count: number, from: number): StreamItem[] {
  return Array.from({ length: count }, (_, index) =>
    createUserMessage({
      messageId: `row-${from + index}`,
      text: "earlier",
      timestamp: new Date(Date.UTC(2026, 7, 1, 0, 0, from + index)),
    }),
  );
}

const battle = {
  chat: { id: "chat", status: "battle_active" },
  turn: { id: "turn", state: "running", prompt: "Build it", createdAt: "2026-08-12T00:00:00Z" },
  history: [],
  runs: [],
} as unknown as ArenaSnapshot;

describe("usePendingArenaPrompt", () => {
  it("reads none of the chat's rows when a battle packet arrives", () => {
    const tail = counted(rows(2_000, 0));
    const head = counted(rows(20, 2_000));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result, rerender } = renderHook(
      ({ snapshot }: { snapshot: ArenaSnapshot }) =>
        usePendingArenaPrompt({
          serverId: "server",
          agentId: "agent",
          snapshot,
          streamItems: tail.items,
          streamHead: head.items,
          hasAppliedAuthoritativeHistory: true,
        }),
      { wrapper, initialProps: { snapshot: battle } },
    );
    const shown = result.current;
    const readBefore = tail.reads() + head.reads();

    // A packet replaces the runs and keeps the chat, the turn and the history.
    rerender({ snapshot: { ...battle, runs: [] } });

    expect(tail.reads() + head.reads() - readBefore).toBe(0);
    expect(result.current).toBe(shown);
  });
});
