/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ArenaPartSourceContext, useFullToolPart } from "./full-tool-part";

const arenaRunPart = vi.hoisted(() => vi.fn());
const client = { arenaRunPart } as unknown as DaemonClient;

const shortened = {
  id: "call",
  sessionID: "ses",
  messageID: "msg",
  type: "tool",
  tool: "bash",
  state: {
    status: "completed",
    output: "start … 36000 more characters … end",
    previewed: ["output"],
  },
};
const whole = { ...shortened, state: { status: "completed", output: "x".repeat(40_000) } };

function render(
  part: Record<string, unknown>,
  opened: boolean,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  // Every part the row was drawn with, from its first render on.
  const drawn: Record<string, unknown>[] = [];
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(
        ArenaPartSourceContext.Provider,
        { value: { serverId: "server", agentId: "agent", client } },
        children,
      ),
    );
  const hook = renderHook(
    ({ shown }) => {
      const result = useFullToolPart(shown, "run");
      drawn.push(result.part);
      return result;
    },
    { wrapper, initialProps: { shown: part } },
  );
  if (opened) act(() => hook.result.current.onOpenedChange(true));
  return { ...hook, drawn, queryClient };
}

describe("a shortened tool call", () => {
  it("shows the preview until it is opened, then the whole part", async () => {
    arenaRunPart.mockReset().mockResolvedValue(whole);
    expect(render(shortened, false).result.current.part).toBe(shortened);
    expect(arenaRunPart).not.toHaveBeenCalled();

    const opened = render(shortened, true);
    await waitFor(() => expect(opened.result.current.part).toEqual(whole));
    // Its session and message let the engine read the one row.
    expect(arenaRunPart).toHaveBeenCalledWith("agent", "run", "call", {
      sessionId: "ses",
      messageId: "msg",
    });
  });

  // A row folded into earlier updates, or drawn again in the battle's summary, mounts again. The
  // chat keeps it open, and it reports that only after its first render.
  it("draws what an earlier row loaded from its first render", async () => {
    arenaRunPart.mockReset().mockResolvedValue(whole);
    const first = render(shortened, true);
    await waitFor(() => expect(first.result.current.part).toEqual(whole));
    first.unmount();

    const again = render(shortened, false, first.queryClient);
    expect(again.drawn[0]).toEqual(whole);
    expect(arenaRunPart).toHaveBeenCalledTimes(1);
  });

  it("keeps the preview of a running call, whose end is its latest output", () => {
    arenaRunPart.mockReset();
    const running = { ...shortened, state: { ...shortened.state, status: "running" } };
    expect(render(running, true).result.current.part).toBe(running);
    expect(arenaRunPart).not.toHaveBeenCalled();
  });

  it("never asks for a call that was sent whole", () => {
    arenaRunPart.mockReset();
    const sent = { ...whole };
    expect(render(sent, true).result.current.part).toBe(sent);
    expect(arenaRunPart).not.toHaveBeenCalled();
  });
});
