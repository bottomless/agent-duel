/** Refusal codes the control plane sends. */
export const battleLimits = ["battle_spend_limit", "battle_follow_up_limit", "battle_follow_up_both_limit"] as const
export type BattleLimit = (typeof battleLimits)[number]
/** A limit that blocks every reply in the battle, which the turn keeps in `spendingLimit`. */
export type TurnBattleLimit = Exclude<BattleLimit, "battle_follow_up_both_limit">

/**
 * Pre-vote follow-ups have two hosted allowances: one for replies to a single contestant and a larger
 * one for replies to both, which keep the battle a comparison. Each refuses only its own target.
 */
export type FollowUpTarget = "one" | "both"

export function followUpTarget(target: string): FollowUpTarget {
  return target === "both" ? "both" : "one"
}

type LimitState = {
  spendingLimit?: TurnBattleLimit
  followUpLimitChecked?: boolean
  followUpTargetLimit?: FollowUpTarget
}

/** Older desktop versions included the opening answers in the per-battle limit. */
export function confirmedBattleLimit(turn: LimitState) {
  if (turn.spendingLimit === "battle_spend_limit" && !turn.followUpLimitChecked) return undefined
  return turn.spendingLimit
}

const TARGET_LIMIT = {
  one: "battle_follow_up_limit",
  both: "battle_follow_up_both_limit",
} as const satisfies Record<FollowUpTarget, BattleLimit>

/** The limit that already refuses a reply to `target`, from the turn alone. */
export function confirmedLimitFor(turn: LimitState, target: FollowUpTarget): BattleLimit | undefined {
  const all = confirmedBattleLimit(turn)
  if (all) return all
  return turn.followUpTargetLimit === target ? TARGET_LIMIT[target] : undefined
}

/**
 * The turn fields a refusal of a reply to `target` leaves. Once both targets are refused the whole
 * battle is, as before the split. A control plane from before the split answers a reply to both with
 * the shared `battle_follow_up_limit`, which then refuses every reply.
 */
export function limitUpdate(
  turn: LimitState,
  limit: BattleLimit,
  target: FollowUpTarget,
): { spendingLimit?: TurnBattleLimit; followUpTargetLimit?: FollowUpTarget; followUpLimitChecked: true } {
  if (limit === "battle_spend_limit") return { spendingLimit: limit, followUpLimitChecked: true }
  const refused: FollowUpTarget = limit === "battle_follow_up_both_limit" ? "both" : target
  if (limit === "battle_follow_up_limit" && target === "both")
    return { spendingLimit: "battle_follow_up_limit", followUpLimitChecked: true }
  if (turn.followUpTargetLimit && turn.followUpTargetLimit !== refused)
    return { spendingLimit: "battle_follow_up_limit", followUpLimitChecked: true }
  return { followUpTargetLimit: refused, followUpLimitChecked: true }
}

export function battleLimit(value: unknown): BattleLimit | undefined {
  return battleLimits.find((code) => code === value)
}

export function battleLimitMessage(limit: BattleLimit) {
  if (limit === "battle_spend_limit") return "This battle reached its spending limit. Vote to continue the chat."
  if (limit === "battle_follow_up_both_limit")
    return "Your follow-up allowance for Both is used up. You can still send to Agent A or Agent B, or vote and continue this chat."
  return "You’ve used your battle follow-up allowance. Vote to continue the chat."
}

/**
 * A reply refused because the battle reached a limit. `code` names the limit, so the app shows its
 * own limit notice and vote dialog for it instead of a failed send.
 */
export class BattleLimitError extends Error {
  readonly code: BattleLimit

  constructor(limit: BattleLimit) {
    super(battleLimitMessage(limit))
    this.name = "BattleLimitError"
    this.code = limit
  }
}

export function responseBattleLimit(body?: string) {
  if (!body) return
  try {
    return battleLimit(JSON.parse(body)?.code)
  } catch {
    return undefined
  }
}
