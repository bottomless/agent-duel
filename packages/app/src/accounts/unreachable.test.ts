import { describe, expect, it } from "vitest";
import { AccountsRequestError } from "./client";
import { unreachableCause } from "./unreachable";

describe("unreachableCause", () => {
  it("blames the daemon only when the daemon gave no answer at all", () => {
    expect(unreachableCause({ error: new TypeError("Failed to fetch"), answered: false })).toBe(
      "daemon",
    );
    expect(
      unreachableCause({
        error: new AccountsRequestError(403, "Accounts request failed with status 403"),
        answered: false,
      }),
    ).toBe("control_plane_unavailable");
  });

  it("names the server when the daemon reported that it did not serve the request", () => {
    const unreachable = new AccountsRequestError(
      503,
      "Agent Duel's server can't be reached from this network.",
      "control_plane_unreachable",
    );
    const unavailable = new AccountsRequestError(
      503,
      "Agent Duel's server isn't answering right now.",
      "control_plane_unavailable",
    );
    expect(unreachableCause({ error: unreachable, answered: false })).toBe(
      "control_plane_unreachable",
    );
    expect(unreachableCause({ error: unavailable, answered: false })).toBe(
      "control_plane_unavailable",
    );
  });

  it("names the server when it answered without what sign-in needs", () => {
    expect(unreachableCause({ error: null, answered: true })).toBe("control_plane_unavailable");
  });
});
