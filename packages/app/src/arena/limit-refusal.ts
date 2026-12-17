import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { RefusalShownElsewhereError } from "@/composer/submit";

type Turn = NonNullable<ArenaSnapshot["turn"]>;

/** A limit the engine refuses a reply with: one on the whole battle, or the allowance for replies to both. */
export type BattleLimit = NonNullable<Turn["spendingLimit"]> | "battle_follow_up_both_limit";

const BATTLE_LIMITS: ReadonlySet<unknown> = new Set<BattleLimit>([
  "battle_spend_limit",
  "battle_follow_up_limit",
  "battle_follow_up_both_limit",
]);

function isBattleLimit(value: unknown): value is BattleLimit {
  return BATTLE_LIMITS.has(value);
}

type BattleLimitMessageKey =
  | "arena.battleSpendLimit"
  | "arena.battleFollowUpLimit"
  | "arena.followUpOneLimit"
  | "arena.followUpBothLimit";

/**
 * The words for a refusal. Replies to one agent and replies to both have separate follow-up
 * allowances, so while only one is used up the notice names the other, which still takes replies.
 */
export function battleLimitMessageKey(
  limit: BattleLimit,
  turn: Pick<Turn, "spendingLimit" | "followUpTargetLimit"> | undefined,
): BattleLimitMessageKey {
  if (limit === "battle_spend_limit") return "arena.battleSpendLimit";
  if (limit === "battle_follow_up_both_limit") {
    return turn?.spendingLimit ? "arena.battleFollowUpLimit" : "arena.followUpBothLimit";
  }
  return !turn?.spendingLimit && turn?.followUpTargetLimit === "one"
    ? "arena.followUpOneLimit"
    : "arena.battleFollowUpLimit";
}

/**
 * The notice an unresolved turn shows for its limit, if it has one. With `canReply` false the other
 * target cannot take a reply either (a side failed), so the notice does not offer it.
 */
export function turnLimitMessageKey(
  turn: Pick<Turn, "resolution" | "spendingLimit" | "followUpTargetLimit"> | undefined,
  canReply = true,
): BattleLimitMessageKey | undefined {
  if (!turn || turn.resolution) return undefined;
  if (turn.spendingLimit) return battleLimitMessageKey(turn.spendingLimit, turn);
  if (turn.followUpTargetLimit && !canReply) return "arena.battleFollowUpLimit";
  if (turn.followUpTargetLimit === "one") return "arena.followUpOneLimit";
  if (turn.followUpTargetLimit === "both") return "arena.followUpBothLimit";
  return undefined;
}

export class BattleReplyLimitError extends RefusalShownElsewhereError {
  constructor(
    readonly limit: BattleLimit,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * A reply the engine refused because the battle reached a limit. The engine stores the limit on
 * the turn before refusing, so the limit notice and its vote dialog say why, and the reply shows no
 * error of its own. Any other error unchanged.
 */
export function battleLimitRefusalOr(error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error) || !isBattleLimit(error.code)) {
    return error;
  }
  // The daemon client's message also names the request and its code.
  const message =
    "userMessage" in error && typeof error.userMessage === "string"
      ? error.userMessage
      : error.message;
  return new BattleReplyLimitError(error.code, message, { cause: error });
}
