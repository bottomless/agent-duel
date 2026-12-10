import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { RefusalShownElsewhereError } from "@/composer/submit";

type BattleLimit = NonNullable<NonNullable<ArenaSnapshot["turn"]>["spendingLimit"]>;

const BATTLE_LIMITS: ReadonlySet<unknown> = new Set<BattleLimit>([
  "battle_spend_limit",
  "battle_follow_up_limit",
]);

/**
 * A reply the engine refused because the battle reached a limit. The engine stores the limit on
 * the turn before refusing, so the limit notice and its vote dialog say why, and the reply shows no
 * error of its own. Any other error unchanged.
 */
export function battleLimitRefusalOr(error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error) || !BATTLE_LIMITS.has(error.code)) {
    return error;
  }
  // The daemon client's message also names the request and its code.
  const message =
    "userMessage" in error && typeof error.userMessage === "string"
      ? error.userMessage
      : error.message;
  return new RefusalShownElsewhereError(message, { cause: error });
}
