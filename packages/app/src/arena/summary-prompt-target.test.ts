import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArenaSnapshotSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import {
  answerConfirmDialog,
  registerConfirmDialogHost,
  selectActiveConfirmDialog,
  useConfirmDialogStore,
} from "@/utils/confirm-dialog";
import { isStaleSummary, resolveSummaryPromptTarget } from "./summary-prompt-target";

function snapshot(turnId: string, running = false) {
  return ArenaSnapshotSchema.parse({
    chat: {
      id: "chat",
      status: "battle_active",
      canonicalSessionID: "session",
      canonicalSHA: "base",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    turn: {
      id: turnId,
      index: 1,
      state: running ? "running" : "awaiting_vote",
      prompt: "Change a word",
      baseSHA: "base",
      comparisonState: "complete",
      canVote: true,
      canTie: true,
      canDiscardBattle: false,
      canResumeBattle: false,
      canRetryResolution: false,
      revealed: false,
      createdAt: "2026-11-06T12:00:00Z",
      updatedAt: "2026-11-06T12:01:00Z",
    },
    runs: ["a", "b"].map((side) => ({
      id: side,
      side,
      sessionID: side,
      descendantSessionIDs: [],
      worktree: `/${side}`,
      worktreeName: side,
      worktreeActive: true,
      runState: running ? "pending" : "complete",
      durationMs: 1000,
      finalCommit: side,
      selectable: true,
      applicable: true,
      canRetry: false,
    })),
    history: [],
    events: [],
  });
}

const original = { turnId: "old", revision: "saved" };
const active = () => selectActiveConfirmDialog(useConfirmDialogStore.getState());
async function answer(choice: string | false) {
  // Let the fresh snapshot read reach the dialog before answering it.
  await Promise.resolve();
  const request = active();
  if (!request) throw new Error("Expected a dialog");
  answerConfirmDialog(request.id, choice !== false, choice || undefined);
}

describe("sending to a battle summarizer", () => {
  let unregister: () => void;
  beforeEach(() => {
    unregister = registerConfirmDialogHost();
  });
  afterEach(() => unregister());

  it("sends to the current battle without a warning", async () => {
    const target = await resolveSummaryPromptTarget({
      original,
      readCurrent: async () => snapshot("old"),
      isStarting: () => false,
    });
    expect(target).toEqual(original);
    expect(active()).toBeNull();
  });

  it("warns immediately during start, before the new turn exists", async () => {
    expect(isStaleSummary("old", snapshot("old"), true)).toBe(true);
    const target = resolveSummaryPromptTarget({
      original,
      readCurrent: async () => snapshot("old"),
      isStarting: () => true,
    });
    await answer("stale");
    await expect(target).resolves.toEqual(original);
  });

  it("does not route a prompt when the warning is dismissed", async () => {
    const target = resolveSummaryPromptTarget({
      original,
      readCurrent: async () => snapshot("new"),
      isStarting: () => false,
    });
    await answer(false);
    await expect(target).resolves.toBeNull();
  });

  it("checks the latest battle again after the user chooses current", async () => {
    let current = snapshot("new");
    const target = resolveSummaryPromptTarget({
      original,
      readCurrent: async () => current,
      isStarting: () => false,
    });
    current = snapshot("newest");
    await answer("current");
    await expect(target).resolves.toEqual({
      turnId: "newest",
      revision: '[[["a","a"],["b","b"]],null]',
    });
  });

  it.each([false, true])(
    "shows only Okay when the current summarizer is not ready (starting: %s)",
    async (starting) => {
      const target = resolveSummaryPromptTarget({
        original,
        readCurrent: async () => snapshot(starting ? "old" : "new", !starting),
        isStarting: () => starting,
      });
      await answer("current");
      // Choice resolution and the second snapshot read are asynchronous.
      await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
      expect(active()).toMatchObject({
        title: "Current summarizer isn't ready",
        actions: [{ id: "okay", label: "Okay" }],
      });
      await answer("okay");
      await expect(target).resolves.toBeNull();
    },
  );
});
