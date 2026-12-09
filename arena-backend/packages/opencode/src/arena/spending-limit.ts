export const battleLimits = ["battle_spend_limit", "battle_follow_up_limit"] as const
export type BattleLimit = (typeof battleLimits)[number]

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
