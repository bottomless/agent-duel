export const battleLimits = ["battle_spend_limit", "battle_follow_up_limit"] as const
export type BattleLimit = (typeof battleLimits)[number]

/** Older desktop versions included the opening answers in the per-battle limit. */
export function confirmedBattleLimit(turn: { spendingLimit?: BattleLimit; followUpLimitChecked?: boolean }) {
  if (turn.spendingLimit === "battle_spend_limit" && !turn.followUpLimitChecked) return undefined
  return turn.spendingLimit
}

export function battleLimit(value: unknown): BattleLimit | undefined {
  return battleLimits.find((code) => code === value)
}

export function battleLimitMessage(limit: BattleLimit) {
  return limit === "battle_spend_limit"
    ? "This battle reached its spending limit. Vote to continue the chat."
    : "You’ve used your battle follow-up allowance. Vote to continue the chat."
}

export function responseBattleLimit(body?: string) {
  if (!body) return
  try {
    return battleLimit(JSON.parse(body)?.code)
  } catch {
    return undefined
  }
}
