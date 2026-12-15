import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { RefusalShownElsewhereError } from "@/composer/submit";

export type BattleLimit = NonNullable<NonNullable<ArenaSnapshot["turn"]>["spendingLimit"]>;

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
  if (
    !(error instanceof Error) ||
    !("code" in error) ||
    (error.code !== "battle_spend_limit" && error.code !== "battle_follow_up_limit")
  ) {
    return error;
  }
  // The daemon client's message also names the request and its code.
  const message =
    "userMessage" in error && typeof error.userMessage === "string"
      ? error.userMessage
      : error.message;
  return new BattleReplyLimitError(error.code, message, { cause: error });
}
