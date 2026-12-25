import { i18n } from "@/i18n/i18next";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";

export type SingleAgentModelSize = NonNullable<ArenaSnapshot["singleAgent"]>["modelSize"];

export const SINGLE_AGENT_MODELS = {
  medium: { model: "arena/medium", thinking: "xhigh", label: "DeepSeek V4.1 Flash 1214" },
  frontier: {
    model: "arena/contestant",
    thinking: "high",
    get label() {
      return i18n.t("arena.hiddenRating");
    },
  },
} as const;

export function singleAgentRatingRequired(singleAgent: ArenaSnapshot["singleAgent"]): boolean {
  return singleAgent?.ratingRequired === true && singleAgent.vote === undefined;
}

/** A stopped frontier result offers the rating without gating the chat. */
export function singleAgentRatingOptional(singleAgent: ArenaSnapshot["singleAgent"]): boolean {
  return (
    singleAgent?.modelSize === "frontier" &&
    singleAgent.stopped &&
    singleAgent.completed &&
    singleAgent.vote === undefined
  );
}

export function singleAgentControlsLocked(input: {
  singleAgent: ArenaSnapshot["singleAgent"];
  modelSize: SingleAgentModelSize;
  running: boolean;
}): boolean {
  if (singleAgentRatingRequired(input.singleAgent)) return true;
  return input.running && input.modelSize === "frontier";
}

type SingleAgentTurn = NonNullable<ArenaSnapshot["singleAgentTurns"]>[number];

/**
 * Each single-agent turn under every ID its prompt row can carry: the engine's, and the client's,
 * which a prompt this daemon sent keeps in the chat until the daemon rereads the session.
 */
export function singleAgentTurnsByPrompt(
  turns: ArenaSnapshot["singleAgentTurns"],
): ReadonlyMap<string, SingleAgentTurn> {
  const byPrompt = new Map<string, SingleAgentTurn>();
  for (const turn of turns ?? []) {
    byPrompt.set(turn.messageID, turn);
    if (turn.clientMessageID) byPrompt.set(turn.clientMessageID, turn);
  }
  return byPrompt;
}
