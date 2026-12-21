import { expect, test } from "vitest";
import { DaemonRpcError } from "@getpaseo/client/internal/daemon-client";
import { RefusalShownElsewhereError } from "@/composer/submit";
import { battleLimitMessageKey, battleLimitRefusalOr, turnLimitMessageKey } from "./limit-refusal";

function replyRefused(code: string, error: string) {
  return new DaemonRpcError({
    requestId: "request",
    error,
    requestType: "arena.turn.reply.request",
    code,
    requestSettled: true,
  });
}

test.each([
  [
    "battle_follow_up_limit",
    "You’ve used your battle follow-up allowance. Vote to continue the chat.",
  ],
  ["battle_spend_limit", "This battle reached its spending limit. Vote to continue the chat."],
  [
    "battle_follow_up_both_limit",
    "Your follow-up allowance for Both is used up. You can still send to Agent A or Agent B, or vote and continue this chat.",
  ],
])("a reply refused by %s is shown by the limit notice, not as a failure", (code, error) => {
  const refused = replyRefused(code, error);
  const shown = battleLimitRefusalOr(refused);
  expect(shown).toBeInstanceOf(RefusalShownElsewhereError);
  expect(shown).toMatchObject({ message: error, cause: refused, limit: code });
});

test("any other failure is left as it is", () => {
  const failure = replyRefused(
    "handler_error",
    "Request failed: Arena reply target is unavailable",
  );
  expect(battleLimitRefusalOr(failure)).toBe(failure);
});

test("a used-up allowance for one follow-up target names the target that still takes replies", () => {
  expect(battleLimitMessageKey("battle_follow_up_both_limit", {})).toBe("arena.followUpBothLimit");
  expect(battleLimitMessageKey("battle_follow_up_limit", { followUpTargetLimit: "one" })).toBe(
    "arena.followUpOneLimit",
  );
  // Both used up, or a control plane from before the split: every reply waits for the vote.
  expect(
    battleLimitMessageKey("battle_follow_up_both_limit", {
      spendingLimit: "battle_follow_up_limit",
    }),
  ).toBe("arena.battleFollowUpLimit");
  expect(battleLimitMessageKey("battle_follow_up_limit", {})).toBe("arena.battleFollowUpLimit");
  expect(battleLimitMessageKey("battle_spend_limit", {})).toBe("arena.battleSpendLimit");
});

test("an unresolved turn shows the notice for its limit", () => {
  expect(turnLimitMessageKey(undefined)).toBeUndefined();
  expect(turnLimitMessageKey({})).toBeUndefined();
  expect(turnLimitMessageKey({ followUpTargetLimit: "one" })).toBe("arena.followUpOneLimit");
  expect(turnLimitMessageKey({ followUpTargetLimit: "both" })).toBe("arena.followUpBothLimit");
  expect(
    turnLimitMessageKey({ spendingLimit: "battle_follow_up_limit", followUpTargetLimit: "one" }),
  ).toBe("arena.battleFollowUpLimit");
  // No other target remains (a side failed), so the notice offers none.
  expect(turnLimitMessageKey({ followUpTargetLimit: "one" }, false)).toBe(
    "arena.battleFollowUpLimit",
  );
});
