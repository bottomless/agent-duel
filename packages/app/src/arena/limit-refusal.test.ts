import { expect, test } from "vitest";
import { DaemonRpcError } from "@getpaseo/client/internal/daemon-client";
import { RefusalShownElsewhereError } from "@/composer/submit";
import { battleLimitRefusalOr } from "./limit-refusal";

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
