import { describe, expect, it } from "vitest";
import { ArenaSnapshotSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import { canChatWithSummarizer, summarizerPanelTarget } from "./summary-panel";

function snapshot() {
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
      id: "turn",
      index: 1,
      state: "awaiting_vote",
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
      runState: "complete",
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

describe("summarizer sidebar availability", () => {
  it("offers settled results without requiring a generated summary", () => {
    expect(summarizerPanelTarget("agent", snapshot())).toEqual({
      kind: "arena_summary",
      agentId: "agent",
      turnId: "turn",
    });
  });

  it("hides the option while either contestant is running or its final snapshot is missing", () => {
    const input = snapshot();
    input.runs[1].runState = "pending";
    expect(canChatWithSummarizer(input)).toBe(false);
    input.runs[1].runState = "complete";
    delete input.runs[1].finalCommit;
    expect(canChatWithSummarizer(input)).toBe(false);
  });

  it("allows failed and stopped battles once they can be reviewed", () => {
    const input = snapshot();
    input.runs[0].runState = "error";
    input.runs[1].runState = "stopped";
    delete input.runs[0].finalCommit;
    expect(canChatWithSummarizer(input)).toBe(true);
  });

  it("hides the option for new chats and battles awaiting resume", () => {
    expect(summarizerPanelTarget(null, snapshot())).toBeUndefined();
    expect(summarizerPanelTarget("agent", undefined)).toBeUndefined();
    const input = snapshot();
    if (!input.turn) throw new Error("Missing fixture turn");
    input.turn.canResumeBattle = true;
    expect(canChatWithSummarizer(input)).toBe(false);
  });
});
