import { describe, expect, it } from "vitest";
import { DaemonRpcError } from "@getpaseo/client/internal/daemon-client";
import { AccountSessionRejectedError } from "@/accounts/session-rejected";
import { i18n } from "@/i18n/i18next";
import { neutralBattleActionError, neutralBattleStartError } from "./request-error";

// The client's RPC error, whose message also names the request and its code.
function daemonError(
  userMessage: string,
  code: string,
  requestType = "arena.turn.start.request",
): DaemonRpcError {
  return new DaemonRpcError({ requestId: "request-1", error: userMessage, requestType, code });
}

describe("neutralBattleStartError", () => {
  it("shows fixed, localized text for a failed control-plane request", () => {
    const failed = daemonError(
      "Agent Duel could not complete this request. Try again.",
      "arena_control_plane_failed",
    );

    const shown = neutralBattleStartError(failed) as Error;

    expect(shown.message).toBe("The battle could not start. Try again.");
    expect(shown.cause).toBe(failed);
  });

  it("says to check the network when the battle's assignment request got no answer", () => {
    const unreachable = daemonError(
      "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again.",
      "control_plane_unreachable",
    );

    const shown = neutralBattleStartError(unreachable) as Error;

    expect(shown.message).toBe(
      "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again.",
    );
    expect(shown.cause).toBe(unreachable);
  });

  it("keeps the words of every other refusal, without the request details", () => {
    const conflict = daemonError(
      "Request failed: Resolve the conflicts in src/app.ts first",
      "handler_error",
    );
    expect((neutralBattleStartError(conflict) as Error).message).toBe(
      "Request failed: Resolve the conflicts in src/app.ts first",
    );
    const terms = daemonError(
      "Accept the current Terms of Service and Privacy Policy to continue.",
      "account_terms_required",
    );
    expect((neutralBattleStartError(terms) as Error).message).toBe(
      "Accept the current Terms of Service and Privacy Policy to continue.",
    );
    const update =
      "This version of Agent Duel is no longer supported. Download the latest version: https://example.test/releases/latest";
    expect(
      (neutralBattleStartError(daemonError(update, "app_update_required")) as Error).message,
    ).toBe(update);
  });

  it("passes the errors the app words itself through", () => {
    const expired = new AccountSessionRejectedError();
    const local = new Error("Add your OpenRouter key in Settings to start a battle.");
    expect(neutralBattleStartError(expired)).toBe(expired);
    expect(neutralBattleStartError(local)).toBe(local);
  });
});

describe("neutralBattleActionError", () => {
  it("shows fixed, localized text for a failed control-plane request, without naming a start", () => {
    const failed = daemonError(
      "Agent Duel could not complete this request. Try again.",
      "arena_control_plane_failed",
      "arena.turn.reply.request",
    );

    const shown = neutralBattleActionError(failed) as Error;

    expect(shown.message).toBe("Agent Duel could not complete this request. Try again.");
    expect(shown.cause).toBe(failed);
  });

  it("says to check the network when the server gave no answer", () => {
    const unreachable = daemonError(
      "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again.",
      "control_plane_unreachable",
      "arena.turn.reply.request",
    );

    expect((neutralBattleActionError(unreachable) as Error).message).toBe(
      "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again.",
    );
  });

  it("says the battle is on another account in the window's language, without Try again", async () => {
    const notFound = daemonError(
      "This battle isn't on the account you're signed in with. If you started it from another account, sign in with that one to vote on it or discard it.",
      "arena_assignment_not_found",
      "arena.turn.vote.request",
    );
    await i18n.changeLanguage("fr");
    try {
      const shown = neutralBattleActionError(notFound) as Error & { code?: unknown };
      expect({ message: shown.message, code: shown.code }).toEqual({
        message:
          "Cette bataille n’est pas sur le compte avec lequel vous êtes connecté. Si vous l’avez lancée depuis un autre compte, connectez-vous avec celui-ci pour voter ou l’abandonner.",
        code: "arena_assignment_not_found",
      });
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("keeps the words of every other refusal, without the request details", () => {
    const refused = daemonError(
      "Request failed: Arena reply target is unavailable",
      "handler_error",
      "arena.turn.reply.request",
    );

    expect((neutralBattleActionError(refused) as Error).message).toBe(
      "Request failed: Arena reply target is unavailable",
    );
  });

  it("keeps the code a caller checks, such as a steer delivered before its delete", () => {
    const delivered = daemonError(
      "The message was already delivered.",
      "arena_steer_delivered",
      "arena.run.steer.discard.request",
    );

    const shown = neutralBattleActionError(delivered) as Error & { code?: unknown };

    expect({ message: shown.message, code: shown.code }).toEqual({
      message: "The message was already delivered.",
      code: "arena_steer_delivered",
    });
  });
});
