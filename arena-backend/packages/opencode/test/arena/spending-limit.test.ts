import { describe, expect, test } from "bun:test"
import { confirmedLimitFor, followUpTarget, limitUpdate } from "../../src/arena/spending-limit"

describe("follow-up targets", () => {
  test("a reply to both is the both target and any other reply is the one target", () => {
    expect(followUpTarget("both")).toBe("both")
    expect(followUpTarget("a")).toBe("one")
    expect(followUpTarget("b")).toBe("one")
    expect(followUpTarget("")).toBe("one")
  })

  test("a refusal of one target leaves the other open", () => {
    expect(limitUpdate({}, "battle_follow_up_limit", "one")).toEqual({
      followUpTargetLimit: "one",
      followUpLimitChecked: true,
    })
    expect(limitUpdate({}, "battle_follow_up_both_limit", "both")).toEqual({
      followUpTargetLimit: "both",
      followUpLimitChecked: true,
    })
  })

  test("once both targets are refused the whole battle is", () => {
    expect(limitUpdate({ followUpTargetLimit: "one" }, "battle_follow_up_both_limit", "both")).toEqual({
      spendingLimit: "battle_follow_up_limit",
      followUpLimitChecked: true,
    })
    expect(limitUpdate({ followUpTargetLimit: "both" }, "battle_follow_up_limit", "one")).toEqual({
      spendingLimit: "battle_follow_up_limit",
      followUpLimitChecked: true,
    })
  })

  test("a repeated refusal of the same target stays on that target", () => {
    expect(limitUpdate({ followUpTargetLimit: "one" }, "battle_follow_up_limit", "one")).toEqual({
      followUpTargetLimit: "one",
      followUpLimitChecked: true,
    })
  })

  test("a control plane from before the split refuses a reply to both with the shared code, which blocks every reply", () => {
    expect(limitUpdate({}, "battle_follow_up_limit", "both")).toEqual({
      spendingLimit: "battle_follow_up_limit",
      followUpLimitChecked: true,
    })
  })

  test("the battle spend limit blocks every reply", () => {
    expect(limitUpdate({ followUpTargetLimit: "both" }, "battle_spend_limit", "one")).toEqual({
      spendingLimit: "battle_spend_limit",
      followUpLimitChecked: true,
    })
  })

  test("a stored target limit refuses only its own target", () => {
    expect(confirmedLimitFor({ followUpTargetLimit: "one" }, "one")).toBe("battle_follow_up_limit")
    expect(confirmedLimitFor({ followUpTargetLimit: "one" }, "both")).toBeUndefined()
    expect(confirmedLimitFor({ followUpTargetLimit: "both" }, "both")).toBe("battle_follow_up_both_limit")
    expect(confirmedLimitFor({ followUpTargetLimit: "both" }, "one")).toBeUndefined()
    expect(confirmedLimitFor({ spendingLimit: "battle_follow_up_limit" }, "both")).toBe("battle_follow_up_limit")
  })

  test("an unchecked legacy spend limit refuses nothing until it is rechecked", () => {
    expect(confirmedLimitFor({ spendingLimit: "battle_spend_limit" }, "one")).toBeUndefined()
  })
})
