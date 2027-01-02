/**
 * @vitest-environment jsdom
 */
import React from "react";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepHostedPages } from "./hosted-button.test-helpers";
import type { ArenaTurnAction } from "./use-arena-session";
import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";

vi.stubGlobal("React", React);

const testMocks = vi.hoisted(() => ({
  hostedUrl: null as string | null,
  actions: {
    pending: false,
    pendingAction: undefined as ArenaTurnAction | undefined,
    choose: vi.fn(),
    pickEarly: vi.fn(),
    tie: vi.fn(),
    stop: vi.fn(),
    resolveStop: vi.fn(),
    acceptStoppedFailed: vi.fn(),
    retry: vi.fn(),
  },
}));

// The decision bar these buttons come from also lays out the composer slot; the pill uses none of it.
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

// The pill only reads `pending` and the callbacks; the mutations themselves are the daemon's.
vi.mock("./use-battle-actions", () => ({
  useArenaBattleActions: () => testMocks.actions,
}));

// No daemon serves a hosted button unless a test sets one, so every button takes its own click.
// As with the real hook, a pill that names no turn gets none.
vi.mock("./hosted-button", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./hosted-button")>()),
  useHostedButtonPage: (_serverId: string, _kind: string, scopeId: string | undefined) =>
    scopeId === undefined || testMocks.hostedUrl === null
      ? { status: "none" }
      : { status: "ready", url: testMocks.hostedUrl },
}));

import {
  ArenaDecisionBar,
  LiveBattleLimitDialog,
  type BattleReplyAttempt,
  ArenaPastDecision,
  STUCK_STOPPING_DISCARD_DELAY_MS,
} from "./decision-bar";
import { ArenaDecisionPill, runningSideMaxWidth } from "./decision-pill";
import { subscribeArenaJumpToPane } from "./jump-to-pane";
import { PaneFocusProvider, createPaneFocusContextValue } from "@/panels/pane-context";

const noop = () => {};

function run(input: Partial<ArenaRun>): ArenaRun {
  return {
    id: "run-a",
    side: "a",
    sessionID: "session-a",
    descendantSessionIDs: [],
    worktree: "/tmp/a",
    worktreeName: "a",
    worktreeActive: true,
    runState: "complete",
    durationMs: null,
    selectable: true,
    applicable: true,
    ...input,
  };
}

type Turn = NonNullable<ArenaSnapshot["turn"]>;

function awaitingVote(
  runs: ArenaRun[],
  turn: Pick<Turn, "canTie" | "canDiscardBattle"> & Partial<Turn>,
): ArenaSnapshot {
  return {
    chat: {
      id: "chat-1",
      status: "battle_active",
      canonicalSessionID: "session-canonical",
      canonicalSHA: "abc",
      trunk: { worktreeName: "repository", branch: "main" },
    },
    environment: {},
    turn: {
      id: "turn-1",
      index: 0,
      state: "awaiting_vote",
      prompt: "make it faster",
      baseSHA: "abc",
      comparisonState: "complete",
      canVote: true,
      canRetryResolution: false,
      revealed: false,
      createdAt: "2026-10-14T10:00:00.000Z",
      updatedAt: "2026-10-14T10:00:00.000Z",
      canResumeBattle: false,
      canRetry: false,
      ...turn,
    },
    history: [],
    runs,
    events: [],
  };
}

const failed = (side: "a" | "b") =>
  run({
    id: `run-${side}`,
    side,
    runState: "error",
    selectable: false,
    applicable: false,
  });

function choiceRowDiscard(view: ReturnType<typeof render>) {
  return within(view.getByTestId("arena-battle-choice-row")).queryByTestId("arena-stopped-discard");
}

describe("ArenaDecisionPill", () => {
  const hostedUrl = "https://control.test/api/arena/hosted-button/ticket";
  let restorePages = () => {};

  beforeEach(() => {
    restorePages = keepHostedPages();
  });

  afterEach(() => {
    cleanup();
    restorePages();
    testMocks.hostedUrl = null;
    testMocks.actions.pending = false;
    testMocks.actions.pendingAction = undefined;
    vi.clearAllMocks();
  });

  it("offers Retry and Discard, on the failure line, when both agents failed with no saved work", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([failed("a"), failed("b")], {
          canTie: false,
          canDiscardBattle: true,
          canRetry: true,
        })}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Both agents failed · retry or discard")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).not.toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
    // Nothing is left to choose, so no empty pill sits under the line.
    expect(view.queryByTestId("arena-battle-choice-row")).toBeNull();
    expect(view.queryByTestId("arena-choose-tie")).toBeNull();
    // Neither failure can be voted for, so neither Choose is offered at all.
    expect(view.queryByTestId("arena-choose-a")).toBeNull();
    expect(view.queryByTestId("arena-choose-b")).toBeNull();
    expect(view.queryByTestId("arena-accept-failed-a")).toBeNull();
    expect(view.queryByTestId("arena-accept-failed-b")).toBeNull();
  });

  it("offers Accept for each failed side with saved work, and Discard on the failure line", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [
            { ...failed("a"), canAcceptFailed: true },
            { ...failed("b"), canAcceptFailed: true },
          ],
          { canTie: false, canDiscardBattle: true },
        )}
        onHeightChange={noop}
      />,
    );
    expect(
      view.getByText("Both agents failed · accepting either won't count as a vote"),
    ).toBeTruthy();
    expect(view.queryByTestId("arena-accept-failed-a")).not.toBeNull();
    expect(view.queryByTestId("arena-accept-failed-b")).not.toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
    expect(choiceRowDiscard(view)).toBeNull();
    expect(view.queryByTestId("arena-choose-tie")).toBeNull();
  });

  it("drops Retry once neither side can be retried", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([failed("a"), failed("b")], {
          canTie: false,
          canDiscardBattle: true,
        })}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Both agents failed")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
  });

  it("offers Retry beside Discard when one side failed and the other finished", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([failed("a"), run({ id: "run-b", side: "b" })], {
          canTie: false,
          canDiscardBattle: true,
          canRetry: true,
        })}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent A failed · choosing B won't count as a vote")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).not.toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
    expect(view.queryByTestId("arena-choose-b")).not.toBeNull();
  });

  it("allows Stop during a pending reply but prevents a second Stop", () => {
    testMocks.actions.pending = true;
    testMocks.actions.pendingAction = {
      kind: "reply",
      turnId: "turn-1",
      prompt: "/check",
      target: "a",
    };
    const pill = () => (
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [run({}), run({ id: "run-b", side: "b", runState: "pending", selectable: false })],
          { canTie: false, canDiscardBattle: false, state: "running" },
        )}
        onHeightChange={noop}
      />
    );
    const view = render(pill());
    fireEvent.click(view.getByTestId("arena-stop-battle"));
    expect(testMocks.actions.stop).toHaveBeenCalledTimes(1);

    testMocks.actions.pendingAction = { kind: "stop", turnId: "turn-1" };
    view.rerender(pill());
    fireEvent.click(view.getByTestId("arena-stop-battle"));
    expect(testMocks.actions.stop).toHaveBeenCalledTimes(1);
  });

  it("offers Retry on the failure line while the other side still works", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [failed("a"), run({ id: "run-b", side: "b", runState: "pending", selectable: false })],
          { canTie: false, canDiscardBattle: false, canRetry: true, state: "running" },
        )}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent A failed")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).not.toBeNull();
    // Stop stands alone, as while both work, so Retry never takes the place of A's Choose early.
    const row = within(view.getByTestId("arena-battle-choice-row"));
    expect(row.queryByTestId("arena-retry-battle")).toBeNull();
    expect(row.queryByTestId("arena-stop-battle")).not.toBeNull();
    expect(row.queryByTestId("arena-working-b")).toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).toBeNull();
  });

  it("says a side saves by itself once its file is closed, with no Retry beside it", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [
            run({}),
            run({
              id: "run-b",
              side: "b",
              runState: "complete",
              selectable: false,
              waitingForFile: { file: "Temp/UnityLockfile", program: "Unity Editor" },
            }),
          ],
          { canTie: false, canDiscardBattle: false, canRetry: false, state: "running" },
        )}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Saves by itself when Unity Editor is closed")).toBeTruthy();
    expect(view.getByText("Agent B is waiting to save")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).toBeNull();
    expect(view.queryByTestId("arena-pick-early-a-now")).not.toBeNull();
    expect(view.queryByTestId("arena-stop-battle")).not.toBeNull();
  });

  it("names a side's open question or permission instead of still working, and presses to it", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [
            run({}),
            run({
              id: "run-b",
              side: "b",
              runState: "pending",
              selectable: false,
              questions: [{ id: "q1" }],
            }),
          ],
          { canTie: false, canDiscardBattle: false, state: "running" },
        )}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent B is waiting for your answer")).toBeTruthy();
    expect(view.queryByText("Agent B is still working")).toBeNull();
    const jumped = vi.fn();
    const unsubscribe = subscribeArenaJumpToPane("turn-1", jumped);
    fireEvent.click(view.getByTestId("arena-working-b"));
    expect(jumped).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("gives a running side half the chat beside Stop, and never less than its button needs", () => {
    expect(runningSideMaxWidth(880)).toBe(360);
    expect(runningSideMaxWidth(600)).toBe(220);
    expect(runningSideMaxWidth(300)).toBe(160);
  });

  it("names no failure while running when the failed side cannot be retried", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [failed("a"), run({ id: "run-b", side: "b", runState: "pending", selectable: false })],
          { canTie: false, canDiscardBattle: false, canRetry: false, state: "running" },
        )}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByText("Agent A failed")).toBeNull();
    expect(view.queryByTestId("arena-retry-battle")).toBeNull();
  });

  it("offers Choose and Accept while one result can be chosen, and Discard on the failure line", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [{ ...failed("a"), canAcceptFailed: true }, run({ id: "run-b", side: "b" })],
          { canTie: false, canDiscardBattle: true },
        )}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByTestId("arena-choose-tie")).toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
    expect(choiceRowDiscard(view)).toBeNull();
    expect(view.queryByText(/Both agents failed/)).toBeNull();
    // The voter learns first that neither choice counts.
    expect(view.getByText("Agent A failed · choosing either won't count as a vote")).toBeTruthy();
    expect(view.queryByTestId("arena-accept-failed-a")).not.toBeNull();
    expect(view.queryByTestId("arena-choose-a")).toBeNull();
    expect(view.queryByTestId("arena-choose-b")).not.toBeNull();
  });

  it("leaves out a failed side whose result was not saved", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([failed("a"), run({ id: "run-b", side: "b" })], {
          canTie: false,
          canDiscardBattle: true,
        })}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent A failed · choosing B won't count as a vote")).toBeTruthy();
    expect(view.getByTestId("arena-stopped-discard").textContent).toContain("Discard battle");
    expect(view.queryByTestId("arena-accept-failed-a")).toBeNull();
    expect(view.queryByTestId("arena-choose-a")).toBeNull();
    expect(view.queryByTestId("arena-choose-b")).not.toBeNull();
  });

  it("offers Tie and no Discard when both sides finished", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([run({ id: "run-a", side: "a" }), run({ id: "run-b", side: "b" })], {
          canTie: true,
          canDiscardBattle: true,
        })}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByTestId("arena-choose-a")).not.toBeNull();
    expect(view.queryByTestId("arena-choose-tie")).not.toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).toBeNull();
    expect(view.queryByTestId("arena-choose-b")).not.toBeNull();
  });

  it("votes for a side without a token when the app's own button takes the click", async () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([run({ id: "run-a", side: "a" }), run({ id: "run-b", side: "b" })], {
          canTie: false,
          canDiscardBattle: false,
        })}
        onHeightChange={noop}
      />,
    );

    fireEvent.click(view.getByTestId("arena-choose-a"));

    await waitFor(() => {
      expect(testMocks.actions.choose).toHaveBeenCalledWith("a", undefined);
    });
  });

  it("keeps both vote buttons neutral when a side has a push proposal", async () => {
    const pill = (id: string) => (
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [run({ side: "a", pushChoice: { id, branch: "main" } }), run({ side: "b" })],
          { canTie: true, canDiscardBattle: false },
        )}
        onHeightChange={noop}
      />
    );
    const view = render(pill("original"));
    expect(view.queryByTestId("arena-vote-options-b")).toBeNull();
    expect(view.queryByTestId("arena-vote-options-a")).toBeNull();
    expect(view.getByTestId("arena-choose-a").textContent).toBe("Choose A");
    expect(view.getByTestId("arena-choose-b").textContent).toBe("Choose B");
    expect(view.queryByText("main")).toBeNull();
    view.rerender(pill("replacement"));
    fireEvent.click(view.getByTestId("arena-choose-a"));
    expect(testMocks.actions.choose).toHaveBeenCalledWith("a", undefined);
  });

  it("forwards the hosted vote token without submitting a publication choice", async () => {
    testMocks.hostedUrl = "https://control.test/api/arena/hosted-button/ticket";
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(
          [run({ side: "a", pushChoice: { id: "push-id", branch: "topic" } }), run({ side: "b" })],
          { canTie: true, canDiscardBattle: false },
        )}
        onHeightChange={noop}
      />,
    );
    const page = hostedPage(view, "a");
    page.click();
    page.submit("push-token");
    expect(testMocks.actions.choose).toHaveBeenCalledExactlyOnceWith("a", "push-token");
  });

  // The pill's pages: over a button, or waiting out of sight until one shows.
  function hostedFrames() {
    return [...document.querySelectorAll<HTMLIFrameElement>("iframe:not([data-backing])")];
  }

  function hostedPage(_view: ReturnType<typeof render>, choice: "a" | "b" | "tie") {
    const frames = hostedFrames();
    const frame = frames.find((item) => new URL(item.src).searchParams.get("choice") === choice);
    if (!frame?.contentWindow) throw new Error(`No hosted button for ${choice}`);
    const source = frame.contentWindow;
    const post = (data: Record<string, unknown>) =>
      fireEvent(
        window,
        new MessageEvent("message", {
          source,
          data: { channel: "agent-duel-hosted-button", ...data },
        }),
      );
    return {
      /** The page takes a click and asks the desktop host about it before it votes. */
      click: () => post({ type: "call", requestId: "1", request: "{}" }),
      submit: (token: string) => post({ type: "submit", token }),
    };
  }

  function hostedSubmit(view: ReturnType<typeof render>, choice: "a" | "b" | "tie") {
    return hostedPage(view, choice).submit;
  }

  it.each(["a", "b", "tie"] as const)(
    "ignores a delayed hosted %s vote after a follow-up",
    (choice) => {
      testMocks.hostedUrl = hostedUrl;
      const results = (decisionRevision: number) => (
        <ArenaDecisionPill
          serverId="server"
          agentId="agent"
          snapshot={awaitingVote([run({}), run({ id: "run-b", side: "b" })], {
            canTie: true,
            canDiscardBattle: false,
            decisionRevision,
          })}
          onHeightChange={noop}
        />
      );
      const view = render(results(0));
      const page = hostedPage(view, choice);
      page.click();
      // A window that missed the running state can go straight from one ballot to the next. The
      // page stays through it, so the click is told from one made on the new ballot.
      view.rerender(results(1));
      page.submit("old");
      expect(testMocks.actions.choose).not.toHaveBeenCalled();
      expect(testMocks.actions.tie).not.toHaveBeenCalled();

      page.click();
      page.submit("current");
      if (choice === "tie")
        expect(testMocks.actions.tie).toHaveBeenCalledExactlyOnceWith("current");
      else expect(testMocks.actions.choose).toHaveBeenCalledExactlyOnceWith(choice, "current");
    },
  );

  // A battle shows no button while it finishes or stops. Pages dropped there would load again just
  // as the voter reaches for the buttons.
  it.each([
    { through: "finalizing", to: "awaiting_vote", button: "arena-choose-a" },
    { through: "stopping", to: "awaiting_stop_resolution", button: "arena-stopped-choose-a" },
  ] as const)(
    "keeps the pages loaded while the agents ran through $through",
    ({ through, to, button }) => {
      testMocks.hostedUrl = hostedUrl;
      const runs = [run({}), run({ id: "run-b", side: "b" })];
      const at = (state: Turn["state"]) => (
        <ArenaDecisionPill
          serverId="server"
          agentId="agent"
          snapshot={awaitingVote(runs, { canTie: true, canDiscardBattle: true, state })}
          onHeightChange={noop}
        />
      );
      const view = render(at("running"));
      const loaded = hostedFrames();
      // A page that is loaded again gets a new frame, and the old one leaves the document.
      const kept = () => hostedFrames().length === 3 && loaded.every((frame) => frame.isConnected);
      expect(kept()).toBe(true);
      view.rerender(at(through));
      expect(kept()).toBe(true);
      view.rerender(at(to));
      expect(kept()).toBe(true);
      expect(view.getByTestId(button).closest("[inert]")).not.toBeNull();
    },
  );

  it("loads no page before the agents run, and drops the pages once the battle is decided", () => {
    testMocks.hostedUrl = hostedUrl;
    const runs = [run({}), run({ id: "run-b", side: "b" })];
    const at = (turn: Partial<Turn>) => (
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote(runs, { canTie: true, canDiscardBattle: false, ...turn })}
        onHeightChange={noop}
      />
    );
    const view = render(at({ state: "worktrees_ready" }));
    expect(hostedFrames()).toEqual([]);
    view.rerender(at({ state: "awaiting_vote" }));
    expect(hostedFrames()).toHaveLength(3);
    view.rerender(
      at({ state: "applying", resolution: { kind: "vote", vote: "a", appliedSide: "a" } }),
    );
    expect(hostedFrames()).toEqual([]);
  });

  describe("after a stop", () => {
    const stopped = (a: ArenaRun) =>
      awaitingVote([a, run({ id: "run-b", side: "b", runState: "stopped" })], {
        state: "awaiting_stop_resolution",
        canTie: false,
        canDiscardBattle: true,
      });
    const pill = (a: ArenaRun) => (
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={stopped(a)}
        onHeightChange={noop}
      />
    );

    /** The choices whose page sits over a button; the other pages wait outside the pill. */
    function framedChoices(view: ReturnType<typeof render>) {
      return hostedFrames()
        .filter((frame) => view.container.contains(frame))
        .map((frame) => new URL(frame.src).searchParams.get("choice"));
    }

    it("lays the hosted buttons over both sides' Choose, as at the vote, and none over Discard", () => {
      testMocks.hostedUrl = hostedUrl;
      const view = render(pill(run({ runState: "stopped" })));
      expect(framedChoices(view)).toEqual(["a", "b"]);
    });

    it("keeps a side without a token when the app's own button takes the click", () => {
      const view = render(pill(run({ runState: "stopped" })));
      fireEvent.click(view.getByTestId("arena-stopped-choose-a"));
      expect(testMocks.actions.resolveStop).toHaveBeenCalledExactlyOnceWith("apply_a", undefined);
    });

    it("keeps a side with the hosted button's token, as at the vote", () => {
      testMocks.hostedUrl = hostedUrl;
      const view = render(pill(run({ runState: "stopped" })));
      hostedSubmit(view, "b")("token-b");
      expect(testMocks.actions.resolveStop).toHaveBeenCalledExactlyOnceWith("apply_b", "token-b");
    });

    it("accepts a failed side with the hosted button's token", () => {
      testMocks.hostedUrl = hostedUrl;
      const view = render(pill({ ...failed("a"), applicable: true }));
      hostedSubmit(view, "a")("token-a");
      expect(testMocks.actions.acceptStoppedFailed).toHaveBeenCalledExactlyOnceWith("a", "token-a");
      expect(testMocks.actions.resolveStop).not.toHaveBeenCalled();
    });
  });

  const interrupted = (side: "a" | "b") =>
    run({
      id: `run-${side}`,
      side,
      runState: "interrupted",
      selectable: false,
      applicable: false,
    });

  it("offers only Retry and Discard when the restart cut off both agents", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([interrupted("a"), interrupted("b")], {
          canTie: false,
          canDiscardBattle: true,
          canResumeBattle: true,
          canRetry: true,
        })}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent Duel closed during the battle · retry or discard")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).not.toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
    expect(view.queryByTestId("arena-choose-a")).toBeNull();
    expect(view.queryByTestId("arena-choose-b")).toBeNull();
    expect(view.queryByText(/Both agents failed/)).toBeNull();
  });

  it("offers no choice of the side that finished before the restart", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={awaitingVote([run({ id: "run-a", side: "a" }), interrupted("b")], {
          canTie: false,
          canDiscardBattle: true,
          canResumeBattle: true,
          canRetry: true,
        })}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent Duel closed during the battle · retry or discard")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).not.toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
    expect(view.queryByTestId("arena-choose-a")).toBeNull();
    expect(view.queryByTestId("arena-choose-tie")).toBeNull();
  });

  it("says first that choosing either side after a failure will not count", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={STOPPED_AFTER_FAILURE}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent A failed · choosing either won't count as a vote")).toBeTruthy();
    // After a stop the sides read as at the vote: Choose, or Accept for the side that failed.
    expect(view.getByTestId("arena-stopped-choose-b").textContent).toBe("Choose B");
    expect(view.queryByText(/Keep/)).toBeNull();
    // After a stop Discard is one of the pill's three choices, not a row action.
    expect(choiceRowDiscard(view)).not.toBeNull();
    expect(choiceRowDiscard(view)?.textContent).not.toContain("Discard battle");
  });
});

describe("a failed side after a stop", () => {
  it("offers Accept, as at the vote, when its work can be applied", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={STOPPED_WITH_ACCEPTABLE_FAILURE}
        onHeightChange={noop}
      />,
    );
    expect(view.getByTestId("arena-stopped-choose-a").textContent).toBe("Accept A");
    expect(view.getByTestId("arena-stopped-choose-b").textContent).toBe("Choose B");
    expect(view.queryByTestId("arena-retry-battle")).toBeNull();
    view.unmount();
  });

  it("offers Retry on the failure line when a result could not be saved", () => {
    const parked = awaitingVote([run({ id: "run-a", side: "a" }), failed("b")], {
      canTie: false,
      canDiscardBattle: true,
      canRetry: true,
      state: "awaiting_stop_resolution",
    });
    const view = render(
      <ArenaDecisionPill
        serverId="server"
        agentId="agent"
        snapshot={parked}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Agent B failed · choosing either won't count as a vote")).toBeTruthy();
    expect(view.queryByTestId("arena-retry-battle")).not.toBeNull();
    view.unmount();
  });
});

const STOPPED_WITH_ACCEPTABLE_FAILURE: ArenaSnapshot = (() => {
  const snapshot = awaitingVote(
    [
      run({ id: "run-a", side: "a", runState: "error", selectable: false, applicable: true }),
      run({ id: "run-b", side: "b", runState: "stopped", selectable: false, applicable: true }),
    ],
    { canTie: false, canDiscardBattle: true },
  );
  return { ...snapshot, turn: { ...snapshot.turn!, state: "awaiting_stop_resolution" } };
})();

const STOPPED_AFTER_FAILURE: ArenaSnapshot = (() => {
  const snapshot = awaitingVote(
    [
      failed("a"),
      run({ id: "run-b", side: "b", runState: "stopped", selectable: false, applicable: true }),
    ],
    { canTie: false, canDiscardBattle: true },
  );
  return { ...snapshot, turn: { ...snapshot.turn!, state: "awaiting_stop_resolution" } };
})();

describe("the decision just made", () => {
  const runs = [run({}), run({ id: "run-b", side: "b" })];
  const voting = awaitingVote(runs, { canTie: true, canDiscardBattle: false });
  const identities = {
    a: { name: "GLM 5.3 FlashX" },
    b: { name: "Qwen 3.8 Max" },
  };
  const voted = (state: string, chatStatus: "battle_active" | "ready"): ArenaSnapshot => ({
    ...voting,
    chat: { ...voting.chat, status: chatStatus },
    turn: {
      ...voting.turn!,
      state,
      vote: "b",
      resolution: { kind: "vote", vote: "b", appliedSide: "b" },
      identities,
      revealed: true,
    } as ArenaSnapshot["turn"],
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("names the models and marks the choice while it applies, and at least five seconds", () => {
    vi.useFakeTimers();
    const view = render(
      <ArenaDecisionPill serverId="s" agentId="agent" snapshot={voting} onHeightChange={noop} />,
    );
    view.rerender(
      <ArenaDecisionPill
        serverId="s"
        agentId="agent"
        snapshot={voted("applying", "battle_active")}
        onHeightChange={noop}
      />,
    );
    const decided = view.getByTestId("arena-past-decision");
    expect(decided.textContent).toContain("GLM 5.3 FlashX");
    expect(decided.textContent).toContain("Qwen 3.8 Max");
    expect(view.getByTestId("arena-past-decision-b-chosen").textContent).toContain("Qwen 3.8 Max");

    // Applied within a second: the chat is ready, but the result stays for the full hold.
    view.rerender(
      <ArenaDecisionPill
        serverId="s"
        agentId="agent"
        snapshot={voted("complete", "ready")}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByTestId("arena-past-decision")).not.toBeNull();
    React.act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(view.queryByTestId("arena-decision-pill")).toBeNull();
  });

  it("stays past five seconds while the result is still being applied", () => {
    vi.useFakeTimers();
    const view = render(
      <ArenaDecisionPill serverId="s" agentId="agent" snapshot={voting} onHeightChange={noop} />,
    );
    view.rerender(
      <ArenaDecisionPill
        serverId="s"
        agentId="agent"
        snapshot={voted("applying", "battle_active")}
        onHeightChange={noop}
      />,
    );
    React.act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(view.queryByTestId("arena-past-decision")).not.toBeNull();
    view.rerender(
      <ArenaDecisionPill
        serverId="s"
        agentId="agent"
        snapshot={voted("complete", "ready")}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByTestId("arena-decision-pill")).toBeNull();
  });

  it("holds nothing for a battle decided before the chat was opened", () => {
    const view = render(
      <ArenaDecisionPill
        serverId="s"
        agentId="agent"
        snapshot={voted("complete", "ready")}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByTestId("arena-decision-pill")).toBeNull();
  });
});

describe("ArenaPastDecision", () => {
  it("draws a taken Tie or Discard in the foreground, not the browser's default black", () => {
    for (const kind of ["vote", "stop"] as const) {
      const view = render(<ArenaPastDecision kind={kind} chosen="middle" />);
      const taken = within(view.getByTestId("arena-past-decision-middle-chosen")).getByText(
        kind === "vote" ? "Tie" : "Discard",
      );
      const side = within(view.getByTestId("arena-past-decision-a")).getByText("Choose A");
      expect(taken.style.color).not.toBe("");
      expect(taken.style.color).toBe(side.style.color);
      view.unmount();
    }
  });
});

describe("ArenaDecisionBar spending limit", () => {
  afterEach(cleanup);

  it.each([
    [
      "battle_follow_up_limit",
      "Your battle follow-up allowance is used up. You can still vote and continue this chat.",
    ],
    ["battle_spend_limit", "This battle reached its spending limit. Vote to continue the chat."],
  ] as const)("shows %s inline and interrupts only a local blocked follow-up", (limit, message) => {
    const dismiss = vi.fn();
    const liveStream = (turn: ArenaSnapshot["turn"]) => ({
      listen: () => () => {},
      getLiveTurn: () => turn,
    });
    const sentToBoth = (turnId: string): BattleReplyAttempt => ({ turnId, target: "both" });
    const renderBar = (
      state: Turn["state"],
      {
        focused = true,
        id = limit as string,
        limited = true,
        live = true,
        active = true,
        attempt = sentToBoth(id),
        spendingEnded = true,
      }: {
        focused?: boolean;
        id?: string;
        limited?: boolean;
        live?: boolean;
        active?: boolean;
        attempt?: BattleReplyAttempt | null;
        spendingEnded?: boolean;
      } = {},
    ) => {
      const snapshot = awaitingVote(
        [
          {
            ...run({ id: "run-a", side: "a", runState: "complete" }),
            ...(spendingEnded ? { spendingEnded: true as const } : {}),
          },
        ],
        {
          id,
          state,
          canTie: true,
          canDiscardBattle: false,
          spendingLimit: limited ? limit : undefined,
        },
      );
      const subscription = live ? liveStream(snapshot.turn) : null;
      return (
        <RetainedPanelActivity active={active}>
          <PaneFocusProvider
            value={createPaneFocusContextValue({
              isWorkspaceFocused: true,
              isPaneFocused: focused,
            })}
          >
            <LiveBattleLimitDialog
              runs={snapshot.runs}
              attempt={attempt}
              dismiss={dismiss}
              subscription={subscription}
              serverId="server"
              turn={snapshot.turn}
            />
            <ArenaDecisionBar
              serverId="server"
              agentId="agent"
              snapshot={snapshot}
              onHeightChange={noop}
            />
          </PaneFocusProvider>
        </RetainedPanelActivity>
      );
    };
    // A new battle can acquire the account limit at the vote without any send in this window.
    const passiveState = { attempt: null, spendingEnded: false };
    const passive = render(renderBar("running", { ...passiveState, limited: false }));
    passive.rerender(renderBar("awaiting_vote", passiveState));
    expect(passive.getByRole("alert").textContent).toBe(message);
    expect(passive.queryByTestId("arena-spending-limit-dialog")).toBeNull();
    // Even an earlier successful follow-up does not make the passive balance check a refusal.
    const sent = { turnId: limit, target: "a" } as const;
    passive.rerender(renderBar("awaiting_vote", { attempt: sent, spendingEnded: false }));
    expect(passive.queryByTestId("arena-spending-limit-dialog")).toBeNull();
    passive.rerender(
      renderBar("awaiting_vote", { attempt: { ...sent, refusal: limit }, spendingEnded: false }),
    );
    fireEvent.click(
      within(passive.getByTestId("arena-spending-limit-dialog")).getByText("Review answers"),
    );
    expect(dismiss).toHaveBeenCalledOnce();
    passive.rerender(renderBar("awaiting_vote", passiveState));
    expect(passive.queryByTestId("arena-spending-limit-dialog")).toBeNull();
    passive.unmount();
    const view = render(renderBar("running", { limited: false }));
    view.rerender(renderBar("running"));
    expect(view.getByRole("alert").textContent).toBe(message);
    expect(view.queryByTestId("arena-spending-limit-dialog")).toBeNull();
    view.rerender(renderBar("running", { focused: false, live: false, active: false }));
    view.rerender(renderBar("running", { live: false }));
    view.rerender(renderBar("running"));
    view.rerender(renderBar("finalizing", { focused: false }));
    expect(view.queryByTestId("arena-spending-limit-dialog")).toBeNull();
    view.rerender(renderBar("awaiting_vote"));
    const dialog = view.getByTestId("arena-spending-limit-dialog");
    expect(within(dialog).getByText(message)).toBeDefined();
    fireEvent.click(within(dialog).getByText("Review answers"));
    view.unmount();
    const reopened = render(renderBar("awaiting_vote"));
    expect(reopened.queryByTestId("arena-spending-limit-dialog")).toBeNull();
    expect(reopened.getByRole("alert").textContent).toBe(message);
    reopened.rerender(renderBar("running", { id: limit + "-next", limited: false }));
    reopened.rerender(
      renderBar("running", { focused: false, id: limit + "-next", limited: false }),
    );
    // On reactivation the query can still show an unlimited snapshot from the closed stream.
    reopened.rerender(renderBar("running", { id: limit + "-next", limited: false, live: false }));
    reopened.rerender(renderBar("awaiting_stop_resolution", { id: limit + "-next" }));
    expect(reopened.queryByTestId("arena-spending-limit-dialog")).toBeNull();
    const parked = limit + "-parked";
    reopened.rerender(renderBar("running", { id: parked, limited: false }));
    reopened.rerender(renderBar("running", { id: parked }));
    reopened.rerender(
      renderBar("running", { focused: false, id: parked, live: false, active: false }),
    );
    reopened.rerender(renderBar("running", { id: parked, live: false }));
    reopened.rerender(renderBar("awaiting_vote", { id: parked }));
    expect(reopened.queryByTestId("arena-spending-limit-dialog")).toBeNull();
  });
});

describe("ArenaDecisionBar stuck stopping discard", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function stoppingSnapshot(stoppingAt: string, recovering = false): ArenaSnapshot {
    const base = awaitingVote(
      [
        run({ id: "run-a", side: "a", runState: "complete", selectable: true }),
        run({ id: "run-b", side: "b", runState: "pending", selectable: false, applicable: false }),
      ],
      { canTie: false, canDiscardBattle: true },
    );
    return {
      ...base,
      turn: {
        ...base.turn!,
        state: recovering ? "interrupted_recovery" : "stopping",
        stoppingAt,
        ...(recovering ? { activeOperations: ["snapshotting_changes"] } : {}),
      },
    };
  }

  it("hides Discard during a fresh stop and offers it once stopping takes too long", () => {
    vi.useFakeTimers();
    const now = new Date("2026-10-14T10:00:00.000Z");
    vi.setSystemTime(now);

    const view = render(
      <ArenaDecisionBar
        serverId="server"
        agentId="agent"
        snapshot={stoppingSnapshot(now.toISOString())}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByTestId("arena-decision-transitional")).not.toBeNull();
    expect(view.queryByTestId("arena-stopped-discard")).toBeNull();

    React.act(() => {
      vi.advanceTimersByTime(STUCK_STOPPING_DISCARD_DELAY_MS - 1);
    });
    expect(view.queryByTestId("arena-stopped-discard")).toBeNull();

    React.act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();

    view.rerender(
      <ArenaDecisionBar
        serverId="server"
        agentId="agent"
        snapshot={stoppingSnapshot(now.toISOString(), true)}
        onHeightChange={noop}
      />,
    );
    expect(view.getByText("Stopping the battle · Saving worktree changes")).not.toBeNull();
    expect(view.getByTestId("arena-stopped-discard")).not.toBeNull();
  });

  it("offers Discard immediately when reopening a battle already stuck in stopping", () => {
    vi.useFakeTimers();
    const now = new Date("2026-10-14T10:01:00.000Z");
    vi.setSystemTime(now);

    const view = render(
      <ArenaDecisionBar
        serverId="server"
        agentId="agent"
        snapshot={stoppingSnapshot(
          new Date(now.getTime() - STUCK_STOPPING_DISCARD_DELAY_MS).toISOString(),
        )}
        onHeightChange={noop}
      />,
    );
    expect(view.queryByTestId("arena-stopped-discard")).not.toBeNull();
  });
});
