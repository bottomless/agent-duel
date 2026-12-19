/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { useArenaReplyTargetStore } from "./reply-target-store";

vi.stubGlobal("React", React);

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  mutateAsync: vi.fn(async (_action: unknown) => undefined),
  toast: { show: vi.fn(), error: vi.fn() },
}));

// The delete and Edit reach the daemon through the battle's mutation; the test stands in for it.
vi.mock("./use-arena-session", () => ({
  useArenaTurnMutation: () => ({
    mutate: mocks.mutate,
    mutateAsync: mocks.mutateAsync,
    isPending: false,
    isError: false,
  }),
  useArenaTurnPending: () => false,
}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => mocks.toast }));

import { ArenaQueuedSteers } from "./queued-steers";

const draftKey = buildDraftStoreKey({ serverId: "server", agentId: "agent" });

function queuedOnB(): ArenaRun {
  return {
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
    startedAt: "2026-10-05T12:00:00Z",
    promptMessageID: "prompt",
    queuedMessageIDs: ["steer"],
    messages: [
      { id: "prompt", role: "user" },
      { id: "working", role: "assistant", parentID: "prompt" },
      { id: "steer", role: "user" },
    ],
    parts: { steer: [{ type: "text", text: "Can I see the preview?" }] },
  };
}

beforeEach(() => {
  useDraftStore.setState({ drafts: {}, restoredReplyTurns: {}, submittingDrafts: {} });
  useArenaReplyTargetStore.setState({ selections: {} });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("Edit beside × takes the steer out of the queue and puts it in the composer for its side", async () => {
  const view = render(
    <ArenaQueuedSteers run={queuedOnB()} serverId="server" agentId="agent" turnId="turn" />,
  );
  fireEvent.click(view.getByTestId("arena-queued-steer-edit"));
  await waitFor(() =>
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("Can I see the preview?"),
  );
  expect(mocks.mutateAsync).toHaveBeenCalledWith({
    kind: "discard_steer",
    runId: "run-b",
    messageIds: ["steer"],
  });
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(useArenaReplyTargetStore.getState().selections.turn?.target).toBe("b");
});
