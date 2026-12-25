import { describe, expect, it } from "vitest";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import {
  SINGLE_AGENT_MODELS,
  singleAgentControlsLocked,
  singleAgentRatingOptional,
  singleAgentRatingRequired,
  singleAgentTurnsByPrompt,
} from "./single-agent";

const frontier: NonNullable<ArenaSnapshot["singleAgent"]> = {
  id: "frontier-rating",
  modelSize: "frontier",
  ratingRequired: true,
  completed: true,
  stopped: false,
  revealed: false,
};

describe("single-agent rating gate", () => {
  it("keeps an unrated frontier result locked even when the preference changes to Medium", () => {
    expect(
      singleAgentControlsLocked({ singleAgent: frontier, modelSize: "medium", running: false }),
    ).toBe(true);
  });

  it("locks frontier while running before its snapshot arrives", () => {
    expect(
      singleAgentControlsLocked({ singleAgent: undefined, modelSize: "frontier", running: true }),
    ).toBe(true);
  });

  it("only unlocks a finished frontier result after a saved thumbs vote", () => {
    for (const vote of ["up", "down"] as const) {
      const rated = { ...frontier, vote, revealed: true };
      expect(singleAgentRatingRequired(rated)).toBe(false);
      expect(
        singleAgentControlsLocked({ singleAgent: rated, modelSize: "frontier", running: false }),
      ).toBe(false);
    }
  });

  it("offers a stopped frontier rating without locking the chat", () => {
    const stopped = { ...frontier, ratingRequired: false, stopped: true };
    expect(singleAgentRatingRequired(stopped)).toBe(false);
    expect(singleAgentRatingOptional(stopped)).toBe(true);
    expect(
      singleAgentControlsLocked({ singleAgent: stopped, modelSize: "frontier", running: false }),
    ).toBe(false);
    expect(singleAgentRatingOptional({ ...stopped, vote: "up", revealed: true })).toBe(false);
    expect(singleAgentRatingOptional(frontier)).toBe(false);
  });

  it("lets Medium continue without rating", () => {
    const medium = {
      ...frontier,
      modelSize: "medium",
      ratingRequired: false,
      revealed: true,
    } as const;
    expect(
      singleAgentControlsLocked({ singleAgent: medium, modelSize: "medium", running: false }),
    ).toBe(false);
    expect(
      singleAgentControlsLocked({ singleAgent: medium, modelSize: "medium", running: true }),
    ).toBe(false);
    expect(SINGLE_AGENT_MODELS.medium).toEqual({
      model: "arena/medium",
      thinking: "xhigh",
      label: "DeepSeek V4.1 Flash 1214",
    });
  });
});

describe("singleAgentTurnsByPrompt", () => {
  it("finds a turn by the engine's prompt ID and by the client's", () => {
    const medium = {
      messageID: "msg_engine",
      clientMessageID: "msg_client",
      modelSize: "medium" as const,
      identity: { name: "DeepSeek V4.1 Flash 1214" },
    };
    const unrated = { messageID: "msg_other", modelSize: "frontier" as const };
    const byPrompt = singleAgentTurnsByPrompt([medium, unrated]);
    expect(byPrompt.get("msg_engine")).toBe(medium);
    expect(byPrompt.get("msg_client")).toBe(medium);
    expect(byPrompt.get("msg_other")).toBe(unrated);
    expect(singleAgentTurnsByPrompt(undefined).size).toBe(0);
  });
});
