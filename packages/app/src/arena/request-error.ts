import {
  ARENA_CONTROL_PLANE_FAILED_CODE,
  CONTROL_PLANE_UNREACHABLE_CODE,
} from "@getpaseo/protocol/accounts/schemas";
import { i18n } from "@/i18n/i18next";

// The engine refuses a battle another account started before it asks the control plane anything.
const BATTLE_OTHER_ACCOUNT_CODE = "arena_battle_other_account";

/** The error a failed battle start shows: a control-plane failure says the battle did not start. */
export function neutralBattleStartError(error: unknown): unknown {
  return neutralArenaRequestError(error, i18n.t("battleStart.failed"));
}

/** The error a failed battle action shows, such as a follow-up, a vote or a retry. */
export function neutralBattleActionError(error: unknown): unknown {
  return neutralArenaRequestError(error, i18n.t("arena.requestFailed"));
}

/**
 * The shown text, with the daemon's code still on the error for the callers that read it: a queued
 * steer's delete that lost to its delivery (`arena_steer_delivered`) is not a failure.
 */
class ArenaRequestError extends Error {
  constructor(
    message: string,
    readonly code: unknown,
    cause: Error,
  ) {
    super(message, { cause });
    this.name = "ArenaRequestError";
  }
}

/**
 * A failed Arena request as the user sees it. Only a failure the daemon marks as a control-plane
 * failure is replaced, with `failedText`: its text can name a contestant model or a provider (the
 * contestant pool check names an unavailable model), so the daemon already swapped it for fixed
 * text and logged the original. A request whose assignment request got no answer says to check the
 * network, which a bare "Try again" does not hint at, since every retry fails the same way until
 * it is back. A battle another account started says to sign in with that account, since no retry
 * on this one can succeed. Every other error says what to do (terms, a trunk conflict, a chat that is too large,
 * a missing key, an expired session) and keeps its words, without the request details the client
 * appends for logs.
 */
function neutralArenaRequestError(error: unknown, failedText: string): unknown {
  if (!(error instanceof Error) || error.name !== "DaemonRpcError") return error;
  const code = "code" in error ? error.code : undefined;
  if (code === ARENA_CONTROL_PLANE_FAILED_CODE) {
    return new ArenaRequestError(failedText, code, error);
  }
  if (code === CONTROL_PLANE_UNREACHABLE_CODE) {
    return new ArenaRequestError(i18n.t("arena.serverUnreachable"), code, error);
  }
  if (code === BATTLE_OTHER_ACCOUNT_CODE) {
    return new ArenaRequestError(i18n.t("arena.battleOtherAccount"), code, error);
  }
  const userMessage =
    "userMessage" in error && typeof error.userMessage === "string" ? error.userMessage : null;
  return userMessage === null ? error : new ArenaRequestError(userMessage, code, error);
}
