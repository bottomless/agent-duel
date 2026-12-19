import { describe, expect, it } from "vitest";
import {
  appendSubmittedUserMessage,
  applyStreamEvent,
  createUserMessage,
  type StreamItem,
} from "@/types/stream";
import type {
  ArenaComparisonDiff,
  ArenaHistoryItem,
  ArenaRun,
  ArenaSnapshot,
} from "@getpaseo/protocol/arena/rpc-schemas";
import {
  battleChoiceLabel,
  battleFailedToStart,
  battleKeptSide,
  battleWinnerSide,
  divergenceFilesLabel,
  gitApplicationNotice,
  isResolvingBattleState,
  resolutionRetryDetail,
  RESOLVING_BATTLE_STATES,
  settledHistoryRun,
} from "./battle-result";
import {
  arenaDiffQueryKey,
  battleReviewPhase,
  battleSummaryStatus,
  canRequestBattleDiff,
  canReviewBattle,
  hasBattleDiff,
  shownBattleComparability,
} from "./comparison-visibility";
import { comparisonDiff, threeWayFile } from "./review-fixtures.test-helpers";
import {
  arenaKeptAnswerRowIds,
  arenaOnScreenBattleRowIds,
  arenaSummaryAnchor,
  arenaSummaryAnchors,
  arenaTurnFollowedUp,
  arenaTurnStartRowIds,
  pendingArenaPrompt,
  projectDiscardedArenaPrompts,
  projectPendingArenaPrompt,
  isArenaBattleOnScreen,
  isArenaBattleUnresolved,
  partitionArenaSummaries,
} from "./summary-anchor";

const historyItem = {
  id: "turn-1",
  index: 1,
  state: "complete",
  canonicalUserMessageID: "user-1",
  createdAt: "2026-08-12T00:00:00.000Z",
  updatedAt: "2026-08-12T00:01:00.000Z",
} as ArenaHistoryItem;

describe("arenaSummaryAnchor", () => {
  it("places the summary right after the battle's prompt, above the kept answer", () => {
    expect(
      arenaSummaryAnchor(historyItem, [
        { id: "user-1", kind: "user_message", messageId: "user-1" },
        { id: "thought-1", kind: "thought" },
        { id: "assistant-1", kind: "assistant_message" },
        { id: "user-2", kind: "user_message", messageId: "user-2" },
      ]),
    ).toBe("user-1");
  });

  it("waits for canonical history when the promoted prompt is not present", () => {
    expect(
      arenaSummaryAnchor(historyItem, [{ id: "local-user", kind: "user_message" }]),
    ).toBeNull();
  });
});

describe("a discarded battle between two votes", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 7, 12, 0, minute));
  const turn = (index: number, extra: Partial<ArenaHistoryItem>) =>
    ({
      id: `turn-${index}`,
      index,
      state: "complete",
      resolution: { kind: "vote", vote: "a", appliedSide: "a" },
      createdAt: at(index * 10).toISOString(),
      updatedAt: at(index * 10 + 5).toISOString(),
      ...extra,
    }) as ArenaHistoryItem;
  const voted1 = turn(1, { canonicalUserMessageID: "user-1" });
  const discarded = turn(2, {
    state: "discarded",
    resolution: { kind: "stopped", resolution: "discard" },
    prompt: "Try it another way",
  });
  const voted3 = turn(3, { canonicalUserMessageID: "user-3" });
  const user = (id: string, minute: number) =>
    createUserMessage({ id, messageId: id, text: id, timestamp: at(minute) });
  const answer = (id: string, minute: number) =>
    ({ id, kind: "assistant_message", text: id, timestamp: at(minute) }) as StreamItem;
  const options = { onScreenTurnId: null, hasOlderTimeline: false };

  it("keeps the discarded prompt and its card after the next vote", () => {
    const canonical = [
      user("user-1", 10),
      answer("answer-1", 11),
      user("user-3", 30),
      answer("answer-3", 31),
    ];
    const stream = projectDiscardedArenaPrompts(
      { tail: canonical, head: [] },
      [voted1, discarded, voted3],
      options,
    );
    expect(stream.tail.map((item) => item.id)).toEqual([
      "user-1",
      "answer-1",
      "arena-prompt:turn-2",
      "user-3",
      "answer-3",
    ]);
    expect(arenaSummaryAnchors([voted1, discarded], stream)).toEqual([
      "user-1",
      "arena-prompt:turn-2",
    ]);
  });

  it("puts each of several discarded battles in a row under its own prompt", () => {
    const discard = (index: number) =>
      turn(index, {
        state: "discarded",
        resolution: { kind: "stopped", resolution: "discard" },
        prompt: `Discard test ${index}`,
      });
    const discards = [discard(2), discard(3), discard(4)];
    const canonical = [user("user-1", 10), answer("answer-1", 11)];
    const stream = projectDiscardedArenaPrompts(
      { tail: canonical, head: [] },
      [voted1, ...discards],
      options,
    );
    expect(arenaSummaryAnchors(discards, stream)).toEqual([
      "arena-prompt:turn-2",
      "arena-prompt:turn-3",
      "arena-prompt:turn-4",
    ]);
    // Each discarded prompt starts its own turn, so the chat draws a rule above every one.
    expect([...arenaTurnStartRowIds([voted1, ...discards], stream)]).toEqual([
      "user-1",
      "arena-prompt:turn-2",
      "arena-prompt:turn-3",
      "arena-prompt:turn-4",
    ]);
  });

  it("puts the earlier card under its own turn right after the discard", () => {
    const canonical = [user("user-1", 10), answer("answer-1", 11)];
    const stream = projectDiscardedArenaPrompts(
      { tail: canonical, head: [] },
      [voted1, discarded],
      options,
    );
    expect(arenaTurnFollowedUp(discarded, stream)).toBe(false);
    expect(arenaTurnFollowedUp(voted1, stream)).toBe(true);
    expect(arenaSummaryAnchors([voted1], stream)).toEqual(["user-1"]);
  });

  it("waits for its page when the loaded rows start after the discarded turn", () => {
    const page = [user("user-3", 30), answer("answer-3", 31)];
    const stream = projectDiscardedArenaPrompts({ tail: page, head: [] }, [discarded, voted3], {
      onScreenTurnId: null,
      hasOlderTimeline: true,
    });
    expect(stream.tail.map((item) => item.id)).toEqual(["user-3", "answer-3"]);
  });

  it("leaves the prompt to the battle while its discard is still on screen", () => {
    const canonical = [user("user-1", 10), answer("answer-1", 11)];
    const stream = projectDiscardedArenaPrompts(
      { tail: canonical, head: [] },
      [voted1, discarded],
      {
        onScreenTurnId: "turn-2",
        hasOlderTimeline: false,
      },
    );
    expect(stream.tail.map((item) => item.id)).toEqual(["user-1", "answer-1"]);
  });

  it("keeps the projected tail identity across live head updates", () => {
    const canonical = [
      user("user-1", 10),
      answer("answer-1", 11),
      user("user-3", 30),
      answer("answer-3", 31),
    ];
    const history = [voted1, discarded, voted3];
    const first = projectDiscardedArenaPrompts(
      { tail: canonical, head: [answer("live-1", 32)] },
      history,
      options,
    );
    const nextHead = [{ ...answer("live-1", 32), text: "live-1 more" } as StreamItem];
    const second = projectDiscardedArenaPrompts(
      { tail: canonical, head: nextHead },
      history,
      options,
    );
    expect(second.tail).toBe(first.tail);
    expect(second.head).toBe(nextHead);
    expect(second.tail.map((item) => item.id)).toEqual([
      "user-1",
      "answer-1",
      "arena-prompt:turn-2",
      "user-3",
      "answer-3",
    ]);
  });
});

describe("arenaSummaryAnchors", () => {
  const prompt = createUserMessage({
    messageId: "user-1",
    text: "First battle",
    timestamp: new Date(historyItem.createdAt),
  });

  function liveAnswer(tail: StreamItem[], head: StreamItem[], text: string) {
    return applyStreamEvent({
      tail,
      head,
      event: {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", messageId: "answer-1", text },
      },
      timestamp: new Date("2026-08-12T00:00:30Z"),
      source: "live",
    });
  }

  it("finds a battle whose whole turn is still in the head", () => {
    // Before a new chat's history loads, the graft's events land in the head, and nothing
    // completes the turn. Searching the tail alone hid the summary while the next battle ran.
    // The overlay `session-stream-reducers.ts` builds without an authoritative baseline.
    const overlay = liveAnswer([prompt], [], "The answer");
    const stream = { tail: [], head: [...overlay.tail, ...overlay.head] };
    expect(arenaSummaryAnchors([historyItem], stream)).toEqual([prompt.id]);
    expect(arenaSummaryAnchor(historyItem, stream.tail)).toBeNull();
  });
});

describe("arenaTurnFollowedUp", () => {
  const prompt = createUserMessage({
    messageId: "user-1",
    text: "Battle prompt",
    timestamp: new Date(historyItem.createdAt),
  });
  const answer = { id: "answer-1", kind: "assistant_message" } as StreamItem;

  it("is false while the battle's turn is the last thing in the chat", () => {
    expect(arenaTurnFollowedUp(historyItem, { tail: [prompt, answer], head: [] })).toBe(false);
  });

  it("is true once a later prompt follows, in the tail or the head", () => {
    // A Battle-off reply; the summary used to stay below it until the next battle started.
    const reply = createUserMessage({
      clientMessageId: "reply",
      text: "Battle-off follow-up",
      timestamp: new Date("2026-08-12T00:05:00Z"),
    });
    expect(arenaTurnFollowedUp(historyItem, { tail: [prompt, answer, reply], head: [] })).toBe(
      true,
    );
    expect(arenaTurnFollowedUp(historyItem, { tail: [prompt], head: [answer, reply] })).toBe(true);
  });

  it("is false until the battle's own prompt is in the chat", () => {
    expect(arenaTurnFollowedUp(historyItem, { tail: [answer], head: [] })).toBe(false);
  });
});

describe("a battle with replies sent inside it", () => {
  // Canonical message IDs ascend; the graft records the last one it copied.
  const battle = {
    ...historyItem,
    canonicalUserMessageID: "msg_0100",
    canonicalLastMessageID: "msg_0199",
  } as ArenaHistoryItem;
  const shellCall = (id: string) =>
    ({
      id,
      kind: "tool_call",
      timestamp: new Date(historyItem.createdAt),
      payload: {
        source: "agent",
        data: {
          provider: "opencode",
          callId: id,
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "ls" },
        },
      },
    }) as StreamItem;
  const battleRows = [
    { id: "msg_0100", kind: "user_message", messageId: "msg_0100" },
    { id: "answer-1", kind: "assistant_message" },
    { id: "msg_0120", kind: "user_message", messageId: "msg_0120" },
    { id: "answer-2", kind: "assistant_message" },
    shellCall("tool-2"),
    { id: "msg_0150", kind: "user_message", messageId: "msg_0150" },
    { id: "answer-3", kind: "assistant_message" },
  ] as StreamItem[];
  const later = [
    { id: "msg_0300", kind: "user_message", messageId: "msg_0300" },
    { id: "answer-later", kind: "assistant_message" },
  ] as StreamItem[];

  it("anchors at the battle's own prompt, above every answer inside it", () => {
    expect(arenaSummaryAnchor(battle, battleRows)).toBe("msg_0100");
    expect(arenaTurnFollowedUp(battle, { tail: battleRows, head: [] })).toBe(false);
  });

  it("stays under the battle once a single-agent reply follows it", () => {
    const stream = { tail: [...battleRows, ...later], head: [] };
    expect(arenaSummaryAnchors([battle], stream)).toEqual(["msg_0100"]);
    expect(arenaTurnFollowedUp(battle, stream)).toBe(true);
    const sending = createUserMessage({
      clientMessageId: "reply",
      text: "Battle-off follow-up",
      timestamp: new Date("2026-08-12T00:05:00Z"),
    });
    expect(arenaSummaryAnchor(battle, [...battleRows, sending])).toBe("msg_0100");
    expect(arenaTurnFollowedUp(battle, { tail: battleRows, head: [sending] })).toBe(true);
  });

  it("waits for the battle's prompt when the loaded page starts after it", () => {
    const page = [...battleRows.slice(2), ...later];
    expect(arenaSummaryAnchor(battle, page)).toBeNull();
    expect(arenaTurnFollowedUp(battle, { tail: page, head: [] })).toBe(true);
  });

  it("waits for older history when the page holds none of the battle's prompts", () => {
    const page = [...battleRows.slice(6), ...later];
    expect(arenaSummaryAnchor(battle, page)).toBeNull();
    // A canonical prompt past the graft still means the chat moved on.
    expect(arenaTurnFollowedUp(battle, { tail: page, head: [] })).toBe(true);
    expect(arenaTurnFollowedUp(battle, { tail: battleRows.slice(6), head: [] })).toBe(false);
  });

  it("finds the kept answer's rows, replies inside the battle included", () => {
    const stream = { tail: [...battleRows, ...later], head: [] };
    expect([...arenaKeptAnswerRowIds(battle, stream)]).toEqual([
      "answer-1",
      "msg_0120",
      "answer-2",
      "tool-2",
      "msg_0150",
      "answer-3",
    ]);
  });

  it("anchors a turn grafted without the bound at its own prompt too", () => {
    const { canonicalLastMessageID: _omitted, ...older } = battle;
    expect(arenaSummaryAnchor(older, battleRows)).toBe("msg_0100");
  });

  it("leaves the prompt and kept answer to the battle on screen once they are in the chat", () => {
    // A winner parked on a review is in the chat before an answer brings its panes back.
    const stream = { tail: [...battleRows, ...later], head: [] };
    expect([...arenaOnScreenBattleRowIds(battle, stream)]).toEqual([
      "msg_0100",
      "answer-1",
      "msg_0120",
      "answer-2",
      "tool-2",
      "msg_0150",
      "answer-3",
    ]);
    // Before the graft lands, the battle draws its own prompt and the chat has nothing of it.
    expect(arenaOnScreenBattleRowIds(battle, { tail: later, head: [] }).size).toBe(0);
    const { canonicalUserMessageID: _none, ...ungrafted } = battle;
    expect(arenaOnScreenBattleRowIds(ungrafted, stream).size).toBe(0);
    expect(arenaOnScreenBattleRowIds(undefined, stream).size).toBe(0);
  });
});

describe("partitionArenaSummaries", () => {
  const older = {
    ...historyItem,
    id: "turn-older",
    resolution: { kind: "vote", vote: "a", appliedSide: "a" },
    identities: { a: { name: "Model A" }, b: { name: "Model B" } },
  } as ArenaHistoryItem;
  const latest = { ...older, id: "turn-latest", index: 2 } as ArenaHistoryItem;

  it("keeps the newest completed battle at the live end of the timeline", () => {
    expect(partitionArenaSummaries([older, latest], false)).toEqual({
      inline: [older],
      live: latest,
    });
  });

  it("returns completed summaries inline while another battle is active", () => {
    expect(partitionArenaSummaries([older, latest], true)).toEqual({
      inline: [older, latest],
      live: null,
    });
  });

  it.each(["early_selected", "applying", "canonicalizing", "cleanup_pending"] as const)(
    "keeps the selected %s battle out of history while its progress is visible",
    (state) => {
      const applying = { ...latest, state };
      // The graft can expose the canonical prompt anchor before application finishes.
      expect(arenaSummaryAnchor(applying, [{ id: "user-1", kind: "user_message" }])).toBe("user-1");
      expect(partitionArenaSummaries([older, applying], true)).toEqual({
        inline: [older],
        live: null,
      });
      expect(partitionArenaSummaries([older, latest], false)).toEqual({
        inline: [older],
        live: latest,
      });
    },
  );

  it.each(["application_failed", "canonicalization_failed"] as const)(
    "shows the selected battle when %s requires recovery",
    (state) => {
      const failed = { ...latest, state };
      expect(partitionArenaSummaries([older, failed], false)).toEqual({
        inline: [older],
        live: failed,
      });
    },
  );

  it("shows a battle discarded before either side answered, though it names nobody", () => {
    const unseen = {
      ...historyItem,
      id: "turn-unseen",
      index: 2,
      state: "discarded",
      canonicalUserMessageID: undefined,
      resolution: { kind: "stopped", resolution: "discard" },
    } as ArenaHistoryItem;
    expect(partitionArenaSummaries([older, unseen], false)).toEqual({
      inline: [older],
      live: unseen,
    });
  });

  it("shows a battle that failed to start, though it names nobody", () => {
    const unstarted = {
      ...historyItem,
      id: "turn-unstarted",
      index: 2,
      state: "discarded",
      canonicalUserMessageID: undefined,
      resolution: { kind: "aborted", reason: "Arena battle failed before resolution" },
    } as ArenaHistoryItem;
    expect(partitionArenaSummaries([older, unstarted], false)).toEqual({
      inline: [older],
      live: unstarted,
    });
  });
});

describe("settledHistoryRun", () => {
  it("shows a run an older build left pending in a decided battle as interrupted", () => {
    const pending = { side: "a", runState: "pending" } as ArenaRun;
    expect(settledHistoryRun(pending)?.runState).toBe("interrupted");
    const complete = { side: "b", runState: "complete" } as ArenaRun;
    expect(settledHistoryRun(complete)).toBe(complete);
    expect(settledHistoryRun(undefined)).toBeUndefined();
  });
});

describe("battleFailedToStart", () => {
  it("is an abort that names neither side", () => {
    const aborted = { resolution: { kind: "aborted", reason: "failed" } } as ArenaHistoryItem;
    expect(battleFailedToStart(aborted)).toBe(true);
    expect(
      battleFailedToStart({
        ...aborted,
        identities: { a: { name: "Model A" }, b: { name: "Model B" } },
      }),
    ).toBe(false);
    expect(
      battleFailedToStart({
        resolution: { kind: "stopped", resolution: "discard" },
      } as ArenaHistoryItem),
    ).toBe(false);
    expect(battleFailedToStart({} as ArenaHistoryItem)).toBe(false);
  });
});

describe("isArenaBattleUnresolved", () => {
  it("switches to the resolved feed presentation as soon as the vote is recorded", () => {
    const active = {
      chat: { status: "battle_active" },
      turn: { state: "awaiting_vote" },
    } as ArenaSnapshot;
    const applying = {
      chat: { status: "battle_active" },
      turn: {
        state: "applying",
        resolution: { kind: "vote", vote: "b", appliedSide: "b" },
      },
    } as ArenaSnapshot;

    expect(isArenaBattleUnresolved(active)).toBe(true);
    expect(isArenaBattleUnresolved(applying)).toBe(false);
  });
});

describe("isArenaBattleOnScreen", () => {
  const snapshot = (state: string, resolved: boolean, status = "battle_active") =>
    ({
      chat: { status },
      turn: {
        state,
        ...(resolved ? { resolution: { kind: "vote", vote: "b", appliedSide: "b" } } : {}),
      },
    }) as ArenaSnapshot;

  it("holds the panes through the resolution the vote kicks off", () => {
    // The winner's work is not in the chat until the graft and the winner's environment is
    // not reported until after it, so unmounting on the resolution leaves a gap with nothing
    // in it. Every state between the vote and `complete` keeps the panes.
    expect(isArenaBattleOnScreen(snapshot("awaiting_vote", false))).toBe(true);
    expect(isArenaBattleOnScreen(snapshot("early_selected", true))).toBe(true);
    expect(isArenaBattleOnScreen(snapshot("applying", true))).toBe(true);
    expect(isArenaBattleOnScreen(snapshot("canonicalizing", true))).toBe(true);
    expect(isArenaBattleOnScreen(snapshot("cleanup_pending", true))).toBe(true);
  });

  it.each(["a", "b"] as const)(
    "keeps the stopped battle visible when Keep %s is acknowledged before application",
    (side) => {
      const stopped = snapshot("awaiting_stop_resolution", false);
      const selected: ArenaHistoryItem = {
        ...historyItem,
        state: "awaiting_stop_resolution",
        appliedSide: side,
        resolution: {
          kind: "stopped",
          resolution: side === "a" ? "apply_a" : "apply_b",
          appliedSide: side,
        },
        identities: { a: { name: "Model A" }, b: { name: "Model B" } },
      };
      const acknowledged = {
        ...stopped,
        turn: { ...stopped.turn!, ...selected },
        history: [selected],
      };

      expect(isArenaBattleUnresolved(stopped)).toBe(true);
      expect(isArenaBattleOnScreen(stopped)).toBe(true);
      expect(isArenaBattleUnresolved(acknowledged)).toBe(false);
      expect(isArenaBattleOnScreen(acknowledged)).toBe(true);
      expect(partitionArenaSummaries(acknowledged.history, true)).toEqual({
        inline: [],
        live: null,
      });
      expect(battleChoiceLabel(selected)).toBe(
        `Chose Model ${side.toUpperCase()} (Agent ${side.toUpperCase()})`,
      );
      expect(battleWinnerSide(selected)).toBeUndefined();

      const applied: ArenaHistoryItem = { ...selected, state: "complete" };
      expect(
        isArenaBattleOnScreen({
          ...acknowledged,
          turn: { ...acknowledged.turn, ...applied },
        }),
      ).toBe(false);
      expect(partitionArenaSummaries([applied], false)).toEqual({
        inline: [],
        live: applied,
      });
    },
  );

  it("hands over once the turn completes", () => {
    expect(isArenaBattleOnScreen(snapshot("complete", true))).toBe(false);
    expect(isArenaBattleOnScreen(snapshot("complete", true, "ready"))).toBe(false);
  });

  it("does not hold the panes for a resolution that needs the user", () => {
    // These are reported by the collapsed summary, which carries the retry affordance.
    expect(isArenaBattleOnScreen(snapshot("application_failed", true))).toBe(false);
    expect(isArenaBattleOnScreen(snapshot("canonicalization_failed", true))).toBe(false);
  });

  it("holds the battle on screen while resolution progress is shown", () => {
    for (const state of RESOLVING_BATTLE_STATES) {
      expect(isResolvingBattleState(state)).toBe(true);
      expect(isArenaBattleOnScreen(snapshot(state, true))).toBe(true);
    }
    expect(isResolvingBattleState("complete")).toBe(false);
    expect(isResolvingBattleState(undefined)).toBe(false);
  });
});

describe("hasBattleDiff", () => {
  it("omits an empty patch for identical trees", () => {
    expect(hasBattleDiff(comparisonDiff({ treesEqual: true, files: [], divergence: [] }))).toBe(
      false,
    );
  });

  it("shows shared base changes when the final trees are identical", () => {
    const file = threeWayFile({ file: "main.py", base: "old", a: "new", b: "new" });
    expect(
      hasBattleDiff(
        comparisonDiff({
          treesEqual: true,
          files: [file],
          divergence: [{ file: file.file, status: "identical" }],
        }),
      ),
    ).toBe(true);
  });

  it("shows comparisons when the agents produced different trees", () => {
    expect(hasBattleDiff({ treesEqual: false } as ArenaComparisonDiff)).toBe(true);
  });

  it("waits until the diff is available", () => {
    expect(hasBattleDiff(undefined)).toBe(false);
  });
});

describe("canRequestBattleDiff", () => {
  it("waits for stop reconciliation before requesting a diff", () => {
    expect(canRequestBattleDiff("stopping")).toBe(false);
    expect(canRequestBattleDiff("awaiting_stop_resolution")).toBe(true);
  });

  it("allows normal and terminal comparison states", () => {
    expect(canRequestBattleDiff("awaiting_vote")).toBe(true);
    expect(canRequestBattleDiff("applying")).toBe(true);
    expect(canRequestBattleDiff("complete")).toBe(true);
    expect(canRequestBattleDiff("discarded")).toBe(true);
  });
});

describe("canReviewBattle", () => {
  const turn = (input: Partial<NonNullable<ArenaSnapshot["turn"]>>): ArenaSnapshot["turn"] => ({
    id: "turn-1",
    index: 0,
    state: "awaiting_vote",
    prompt: "make it faster",
    baseSHA: "abc",
    comparisonState: "complete",
    canVote: true,
    canTie: true,
    canDiscardBattle: false,
    canResumeBattle: false,
    canRetry: false,
    canRetryResolution: false,
    revealed: false,
    createdAt: "2026-10-14T10:00:00.000Z",
    updatedAt: "2026-10-14T10:00:00.000Z",
    ...input,
  });

  it("shows the summary and changes once the vote opens", () => {
    expect(canReviewBattle(turn({}))).toBe(true);
  });

  it("hides them while a battle the restart cut off waits to resume", () => {
    expect(
      canReviewBattle(turn({ canVote: false, canDiscardBattle: true, canResumeBattle: true })),
    ).toBe(false);
  });
});

describe("arenaDiffQueryKey", () => {
  type Run = Parameters<typeof arenaDiffQueryKey>[3];
  const run = (finalCommit?: string) =>
    ({ runState: "complete", ...(finalCommit ? { finalCommit } : {}) }) as Run;
  const key = (a: Run, b: Run) => arenaDiffQueryKey("server-1", "agent-1", "turn-1", a, b);

  it("fetches the comparison again when a side's reply lands a new commit", () => {
    // B reads complete while it still carries its previous result; its new commit lands after.
    expect(key(run("a1"), run("b2"))).not.toEqual(key(run("a1"), run("b1")));
  });

  it("keeps one key while the commits stay, so the card and the history share a fetch", () => {
    expect(key(run("a1"), run("b1"))).toEqual(key(run("a1"), run("b1")));
    expect(key(run("a1"), run())).not.toEqual(key(run("a1"), run("b1")));
  });
});

describe("battleReviewPhase", () => {
  type Run = Parameters<typeof battleReviewPhase>[1];
  type Turn = NonNullable<Parameters<typeof battleReviewPhase>[0]>;
  const turn = (state: Turn["state"]) => ({ state }) as Turn;
  const run = (runState: NonNullable<Run>["runState"], finalCommit?: string) =>
    ({ runState, ...(finalCommit ? { finalCommit } : {}) }) as Run;

  it("reviews the first result alone while the other side still works", () => {
    expect(battleReviewPhase(turn("running"), run("complete", "a1"), run("pending"))).toEqual({
      kind: "partial",
      finished: "a",
      waitingFor: "b",
    });
    expect(battleReviewPhase(turn("running"), run("pending"), run("complete", "b1"))).toEqual({
      kind: "partial",
      finished: "b",
      waitingFor: "a",
    });
  });

  it("has nothing to review while both work, or when the finished side has no result", () => {
    expect(battleReviewPhase(turn("running"), run("pending"), run("pending")).kind).toBe("none");
    expect(battleReviewPhase(turn("running"), run("error"), run("pending")).kind).toBe("none");
    expect(battleReviewPhase(undefined, run("complete", "a1"), run("pending")).kind).toBe("none");
  });

  it("drops a side's last result while it works again after a reply", () => {
    expect(battleReviewPhase(turn("running"), run("pending", "a1"), run("complete", "b1"))).toEqual(
      {
        kind: "partial",
        finished: "b",
        waitingFor: "a",
      },
    );
  });

  it("stays on the first result while the other side's run is complete but its commit is not", () => {
    expect(battleReviewPhase(turn("running"), run("complete", "a1"), run("complete"))).toEqual({
      kind: "partial",
      finished: "a",
      waitingFor: "b",
    });
    expect(battleReviewPhase(turn("running"), run("complete"), run("complete", "b1"))).toEqual({
      kind: "partial",
      finished: "b",
      waitingFor: "a",
    });
  });

  it("reviews both results as soon as both are in, and otherwise once the turn can be diffed", () => {
    expect(battleReviewPhase(turn("awaiting_vote"), run("complete", "a1"), run("error")).kind).toBe(
      "full",
    );
    expect(
      battleReviewPhase(turn("running"), run("complete", "a1"), run("complete", "b1")).kind,
    ).toBe("full");
    expect(battleReviewPhase(turn("running"), run("complete", "a1"), run("error")).kind).toBe(
      "none",
    );
    expect(battleReviewPhase(turn("stopping"), run("stopped"), run("stopped")).kind).toBe("none");
    // A battle the engine's restart cut off waits to resume before anything is compared.
    expect(
      battleReviewPhase(
        { state: "awaiting_vote", canResumeBattle: true } as Turn,
        run("interrupted"),
        run("complete", "b1"),
      ).kind,
    ).toBe("none");
  });
});

describe("shownBattleComparability", () => {
  type Snapshot = NonNullable<Parameters<typeof shownBattleComparability>[0]>;
  const snapshot = (a: ArenaRun["runState"], b: ArenaRun["runState"]) =>
    ({
      runs: [
        { side: "a", runState: a },
        { side: "b", runState: b },
      ],
    }) as Snapshot;

  // Show battle read the missing runs as unfinished and said both agents failed (#313).
  it("waits for the battle instead of calling it unfinished while it loads", () => {
    expect(shownBattleComparability(undefined, false)).toBe("loading");
    expect(shownBattleComparability(undefined, true)).toBe("loading");
  });

  it("compares once both sides settled, however each ended", () => {
    expect(shownBattleComparability(snapshot("complete", "complete"), false)).toBe("comparable");
    expect(shownBattleComparability(snapshot("complete", "stopped"), true)).toBe("comparable");
    expect(shownBattleComparability(snapshot("complete", "error"), false)).toBe("comparable");
  });

  it("names why a loaded battle has nothing to compare", () => {
    expect(shownBattleComparability(snapshot("complete", "pending"), true)).toBe("decided_early");
    expect(shownBattleComparability(snapshot("complete", "pending"), false)).toBe("unfinished");
    expect(shownBattleComparability({ runs: [] }, false)).toBe("unfinished");
  });
});

describe("battleSummaryStatus", () => {
  const record = (state: "running" | "complete" | "failed", output?: string) => ({
    state,
    ...(output ? { output } : {}),
    truncated: false,
    omittedArtifacts: [],
  });

  it("counts a summary as coming before the engine writes its record", () => {
    expect(battleSummaryStatus(undefined, "pending", false)).toEqual({
      available: true,
      pending: true,
      failed: false,
    });
    expect(battleSummaryStatus(undefined, "running", false)).toEqual({
      available: true,
      pending: true,
      failed: false,
    });
  });

  it("offers a retry for a summary that failed before its record was written", () => {
    expect(battleSummaryStatus(undefined, "failed", false)).toEqual({
      available: true,
      pending: false,
      failed: true,
    });
  });

  it("follows the record once it exists", () => {
    expect(battleSummaryStatus(record("running"), "running", false)).toEqual({
      available: true,
      pending: true,
      failed: false,
    });
    expect(battleSummaryStatus(record("complete", "report"), "complete", false)).toEqual({
      available: true,
      pending: false,
      failed: false,
    });
    expect(battleSummaryStatus(record("failed"), "failed", false)).toEqual({
      available: true,
      pending: false,
      failed: true,
    });
  });

  it("leaves out a failed summary once the turn is decided, but keeps one still on its way", () => {
    expect(battleSummaryStatus(record("failed"), "failed", true)).toEqual({
      available: false,
      pending: false,
      failed: false,
    });
    expect(battleSummaryStatus(undefined, "failed", true).failed).toBe(false);
    expect(battleSummaryStatus(record("running"), "running", true)).toEqual({
      available: true,
      pending: true,
      failed: false,
    });
    expect(battleSummaryStatus(record("complete", "report"), "complete", true).available).toBe(
      true,
    );
  });

  it("has nothing to show for identical results or a stopped battle", () => {
    expect(battleSummaryStatus(record("complete"), "complete", false).available).toBe(false);
    expect(battleSummaryStatus(undefined, "skipped", false).available).toBe(false);
    expect(battleSummaryStatus(record("running"), "skipped", false).available).toBe(false);
  });
});

describe("battleChoiceLabel", () => {
  const chosen: ArenaHistoryItem = {
    ...historyItem,
    state: "applying",
    vote: "b",
    appliedSide: "b",
    resolution: { kind: "vote", vote: "b", appliedSide: "b" },
    identities: { a: { name: "Model A" }, b: { name: "Model B" } },
  };

  it.each(["early_selected", "applying", "canonicalizing", "cleanup_pending"] as const)(
    "names the durable choice while %s is still in progress",
    (state) => {
      expect(battleChoiceLabel({ ...chosen, state })).toBe("Chose Model B (Agent B)");
    },
  );

  it("does not claim a tied result was applied before the write succeeds", () => {
    const tie: ArenaHistoryItem = {
      ...chosen,
      vote: "tie",
      appliedSide: "a",
      resolution: { kind: "vote", vote: "tie", appliedSide: "a" },
    };
    expect(battleChoiceLabel(tie)).toBe("Tie — A chosen (Model A)");
    expect(
      battleChoiceLabel({
        ...tie,
        state: "application_failed",
        gitApplication: { state: "failed" },
      }),
    ).toBe("Tie — A chosen (Model A)");
    expect(battleChoiceLabel({ ...tie, gitApplication: { state: "applied" } })).toBe(
      "Tie — A applied (Model A)",
    );
  });

  it("keeps a stopped choice distinct from a discard", () => {
    expect(
      battleChoiceLabel({
        ...chosen,
        vote: undefined,
        resolution: { kind: "stopped", resolution: "apply_b", appliedSide: "b" },
      }),
    ).toBe("Chose Model B (Agent B)");
    expect(
      battleChoiceLabel({
        ...chosen,
        vote: undefined,
        appliedSide: undefined,
        resolution: { kind: "stopped", resolution: "discard" },
      }),
    ).toBe("Battle discarded");
    expect(battleChoiceLabel({ ...chosen, gitApplication: { state: "discarded" } })).toBe(
      "Winning changes discarded",
    );
  });
});

describe("battleWinnerSide", () => {
  it("marks an A or B vote as the winner", () => {
    expect(battleWinnerSide({ ...historyItem, vote: "b", appliedSide: "b" })).toBe("b");
  });

  it("does not mark the applied tie side as a winner", () => {
    expect(battleWinnerSide({ ...historyItem, vote: "tie", appliedSide: "a" })).toBeUndefined();
  });
});

describe("battleKeptSide", () => {
  it("keeps the winner, and the side a tie applied", () => {
    expect(battleKeptSide({ ...historyItem, vote: "b", appliedSide: "b" })).toBe("b");
    expect(battleKeptSide({ ...historyItem, vote: "tie", appliedSide: "a" })).toBe("a");
  });

  it("keeps the side Stop then Keep applied, and nothing when nothing was applied", () => {
    expect(battleKeptSide({ ...historyItem, appliedSide: "b" })).toBe("b");
    expect(battleKeptSide(historyItem)).toBeUndefined();
  });
});

describe("gitApplicationNotice", () => {
  it("leaves a conflicted promotion to the callout that can clear it", () => {
    // Otherwise one conflict lands three times on a screen: header badge, card notice, callout.
    expect(
      gitApplicationNotice({
        ...historyItem,
        appliedSide: "a",
        gitApplication: {
          state: "conflicted",
          conflicts: ["src/app.ts", "src/state.ts"],
        },
      }),
    ).toBeUndefined();
  });

  it("keeps ref carry-over visible when the winner also has conflicts", () => {
    // The conflict itself is the callout's to report. The branches the winner carried are not in
    // it, so suppressing the whole notice would be the one thing that loses them.
    expect(
      gitApplicationNotice({
        ...historyItem,
        appliedSide: "a",
        gitApplication: {
          state: "conflicted",
          conflicts: ["src/app.ts"],
          refs: [{ ref: "refs/heads/carried", action: "created" }],
        },
      }),
    ).toEqual({
      tone: "info",
      title: "Branches updated",
      detail: "Created carried.",
      conflicts: [],
    });
  });

  it("surfaces a preserved result that needs manual application", () => {
    expect(
      gitApplicationNotice({
        ...historyItem,
        gitApplication: {
          state: "manual",
          reason: "The checked-out branch changed during the battle.",
        },
      }),
    ).toMatchObject({
      tone: "warning",
      title: "Git application needs attention",
      detail: "The checked-out branch changed during the battle.",
    });
  });

  it("stays quiet after a successful application", () => {
    expect(
      gitApplicationNotice({
        ...historyItem,
        gitApplication: { state: "applied", resultCommit: "abc123" },
      }),
    ).toBeUndefined();
  });

  it("lists the other refs the winner moved", () => {
    const notice = gitApplicationNotice({
      ...historyItem,
      gitApplication: {
        state: "applied",
        resultCommit: "abc123",
        refs: [
          { ref: "refs/heads/main", action: "updated" },
          { ref: "refs/tags/v2", action: "created" },
          { ref: "refs/remotes/origin/main", action: "updated" },
          { ref: "refs/heads/old", action: "deleted" },
        ],
      },
    });
    expect(notice).toEqual({
      tone: "info",
      title: "Branches updated",
      detail: "Updated main. Created tag v2. Updated origin/main. Deleted old.",
      conflicts: [],
    });
    // Every non-skipped action renders its own verb; none of them fall through to "undefined".
    expect(notice?.detail).not.toContain("undefined");
  });

  it("says how Arena combined a branch both sides changed, and where the workspace ended", () => {
    const notice = gitApplicationNotice({
      ...historyItem,
      gitApplication: {
        state: "applied",
        resultCommit: "abc123",
        switchedTo: "feat/studio",
        refs: [
          { ref: "refs/heads/feat/studio", action: "updated", how: "agent_on_yours" },
          {
            ref: "refs/heads/feat/side",
            action: "updated",
            how: "yours_on_agent",
            removed: 2,
            backupRef: "refs/battles/c/turn-0/replaced/heads/feat/side",
          },
        ],
      },
    });
    expect(notice?.detail).toBe(
      "Updated feat/studio: the agent’s commits now follow yours, and this workspace is now on it. " +
        "Updated feat/side: your commits now follow the agent’s version. " +
        "Its 2 old commits are kept at refs/battles/c/turn-0/replaced/heads/feat/side.",
    );
    expect(
      gitApplicationNotice({
        ...historyItem,
        gitApplication: { state: "applied", switchedTo: "arena/turn-2" },
      })?.detail,
    ).toBe("This workspace is now on arena/turn-2.");
  });

  it("warns when a moved ref was skipped and says why", () => {
    expect(
      gitApplicationNotice({
        ...historyItem,
        gitApplication: {
          state: "applied",
          resultCommit: "abc123",
          refs: [
            { ref: "refs/heads/main", action: "updated" },
            {
              ref: "refs/heads/release/2",
              action: "skipped",
              reason: "release/2 moved during the battle.",
            },
          ],
        },
      }),
    ).toEqual({
      tone: "warning",
      title: "Some branches were not updated",
      detail: "Updated main. release/2 moved during the battle.",
      conflicts: [],
    });
  });

  it("clamps a reason carrying git's own error text", () => {
    const long = `feature/x could not be written: ${"cannot lock ref ".repeat(20)}`;
    const notice = gitApplicationNotice({
      ...historyItem,
      gitApplication: {
        state: "applied",
        resultCommit: "abc123",
        refs: [{ ref: "refs/heads/feature/x", action: "skipped", reason: long }],
      },
    });
    expect(notice?.tone).toBe("warning");
    // The clamp bounds one reason, not the whole notice. This fixture has a single skipped ref,
    // so the whole detail happens to be that one clamped sentence -- see the next test for a
    // fixture with more than one, where the two do not coincide.
    expect(notice?.detail.length).toBeLessThanOrEqual(160);
    expect(notice?.detail.startsWith("feature/x could not be written:")).toBe(true);
    expect(notice?.detail.endsWith("…")).toBe(true);
  });

  it("clamps each skipped reason independently, so the notice itself can exceed 160 characters", () => {
    const long = `feature/x could not be written: ${"cannot lock ref ".repeat(20)}`;
    const notice = gitApplicationNotice({
      ...historyItem,
      gitApplication: {
        state: "applied",
        resultCommit: "abc123",
        refs: [
          { ref: "refs/heads/feature/x", action: "skipped", reason: long },
          { ref: "refs/heads/feature/y", action: "skipped", reason: long },
        ],
      },
    });
    // Two clamped reasons (each at most 160 characters) joined by a single space: the notice
    // exceeds the per-reason bound, because the bound was never on the notice as a whole.
    expect(notice?.detail.length).toBeGreaterThan(160);
    expect(notice?.detail.length).toBeLessThanOrEqual(160 * 2 + 1);
    expect(notice?.detail.endsWith("…")).toBe(true);
  });
});

describe("Arena resolution retry copy", () => {
  it("counts the conflicted files instead of listing paths the bar cannot fit", () => {
    const detail = resolutionRetryDetail({
      state: "conflicted",
      conflicts: ["packages/app/src/components/sidebar/workspace-meta-row/index.tsx", "src/b.ts"],
    });
    expect(detail).toBe("2 files have unresolved merge conflicts. Resolve each one, then retry.");
    expect(detail).not.toContain("index.tsx");
  });

  it("keeps the single-file wording singular", () => {
    expect(resolutionRetryDetail({ state: "conflicted", conflicts: ["src/a.ts"] })).toBe(
      "1 file has unresolved merge conflicts. Resolve it, then retry.",
    );
  });

  it("asks for nothing but the markers, which are all the retry reads", () => {
    const detail = resolutionRetryDetail({ state: "conflicted", conflicts: ["src/a.ts"] });
    // The promotion writes in one step: no unmerged index to stage, no sequencer to continue.
    expect(detail).not.toContain("`git add`");
    expect(detail).not.toContain("cherry-pick");
  });

  it("still instructs when the conflict list is missing", () => {
    expect(resolutionRetryDetail({ state: "conflicted" })).toBe(
      "Unresolved merge conflicts remain. Resolve each one, then retry.",
    );
  });

  it("does not describe canonicalization recovery as a Git conflict", () => {
    expect(resolutionRetryDetail({ state: "applied" })).toContain("already in this workspace");
    expect(resolutionRetryDetail({ state: "failed" })).toContain("preserved");
  });
});

describe("Arena review copy", () => {
  it("labels the conflicting files with their count", () => {
    expect(divergenceFilesLabel(["src/a.ts"])).toBe("Conflicting files (1)");
    expect(divergenceFilesLabel(["src/a.ts", "src/b.ts"])).toBe("Conflicting files (2)");
  });

  it("leaves a review to the callout, which carries the choices", () => {
    const notice = gitApplicationNotice({
      ...historyItem,
      gitApplication: { state: "review", review: { items: [], planned: [] } },
    });
    expect(notice).toBeUndefined();
  });

  it("names where a ref write kept the commits it dropped", () => {
    const notice = gitApplicationNotice({
      ...historyItem,
      gitApplication: {
        state: "applied",
        refs: [
          {
            ref: "refs/heads/feat",
            action: "updated",
            backupRef: "refs/agent-duel/t/replaced/heads/feat",
            removed: 2,
          },
        ],
      },
    });
    expect(notice?.detail).toContain(
      "2 old commits are kept at refs/agent-duel/t/replaced/heads/feat",
    );
  });
});

describe("Arena discard recovery copy", () => {
  it("explains that discarded winning changes were never applied", () => {
    expect(
      gitApplicationNotice({ ...historyItem, gitApplication: { state: "discarded" } }),
    ).toEqual({
      tone: "info",
      title: "Winning changes discarded",
      detail: "The winning agent’s changes were not applied.",
      conflicts: [],
    });
  });

  it("names the ref holding what the discard threw away", () => {
    const notice = gitApplicationNotice({
      ...historyItem,
      gitApplication: {
        state: "applied",
        discardedRef: "refs/battles/chat-1/turn-0/public-safety",
      },
    });
    expect(notice?.tone).toBe("info");
    expect(notice?.title).toBe("Your changes were set aside");
    expect(notice?.detail).toContain("refs/battles/chat-1/turn-0/public-safety");
  });

  it("stays silent on an ordinary application", () => {
    expect(
      gitApplicationNotice({ ...historyItem, gitApplication: { state: "applied" } }),
    ).toBeUndefined();
  });
});

describe("pendingArenaPrompt", () => {
  const snapshot = {
    chat: { status: "ready" },
    turn: { ...historyItem, prompt: "Keep this prompt visible" },
  } as ArenaSnapshot;
  const active = {
    ...snapshot,
    chat: { ...snapshot.chat, status: "battle_active" },
    turn: { ...snapshot.turn!, state: "awaiting_vote", resolution: undefined },
  } as ArenaSnapshot;
  const canonicalPrompt = createUserMessage({
    messageId: "user-1",
    text: snapshot.turn!.prompt,
    timestamp: new Date(historyItem.createdAt),
    timelineCursor: { epoch: "canonical", seq: 2 },
  });

  function observeBattle() {
    const pending = pendingArenaPrompt({
      snapshot: active,
      streamItems: [],
      streamHead: [],
      pendingTurnId: null,
    });
    expect(pending).toBe(active.turn);
    return pending!.id;
  }

  it("keeps an observed battle prompt until its canonical row arrives", () => {
    const pendingTurnId = observeBattle();
    expect(pendingArenaPrompt({ snapshot, streamItems: [], streamHead: [], pendingTurnId })).toBe(
      snapshot.turn,
    );
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: [canonicalPrompt],
        streamHead: [],
        pendingTurnId,
      }),
    ).toBeNull();
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: [{ id: "user-1", kind: "user_message" }],
        streamHead: [],
        pendingTurnId,
      }),
    ).toBeNull();
  });

  it("finds the canonical row in the live head as well as the loaded tail", () => {
    const pendingTurnId = observeBattle();
    const earlier = { id: "winner-tool", kind: "tool_call" as const };
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: [earlier],
        streamHead: [canonicalPrompt],
        pendingTurnId,
      }),
    ).toBeNull();
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: [canonicalPrompt],
        streamHead: [earlier],
        pendingTurnId,
      }),
    ).toBeNull();
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: [earlier],
        streamHead: [earlier],
        pendingTurnId,
      }),
    ).toBe(snapshot.turn);
  });

  it("keeps the handoff through vote resolution for a winner or a tie", () => {
    for (const vote of ["a", "tie"] as const) {
      const pendingTurnId = observeBattle();
      const resolution = { kind: "vote" as const, vote, appliedSide: "a" as const };
      const resolving = {
        ...active,
        turn: { ...active.turn!, state: "canonicalizing" as const, resolution },
      };
      const pending = pendingArenaPrompt({
        snapshot: resolving,
        streamItems: [],
        streamHead: [],
        pendingTurnId,
      });
      expect(pending).toBe(resolving.turn);
      const completed = { ...snapshot, turn: { ...snapshot.turn!, resolution } };
      expect(
        pendingArenaPrompt({
          snapshot: completed,
          streamItems: [],
          streamHead: [],
          pendingTurnId: pending!.id,
        }),
      ).toBe(completed.turn);
    }
  });

  it("keeps the prompt through optimistic submission and the server's accepted echo", () => {
    const pendingTurnId = observeBattle();
    const previous = createUserMessage({
      messageId: "previous-prompt",
      text: "Previous turn",
      timestamp: new Date("2026-08-11T23:59:00.000Z"),
      timelineCursor: { epoch: "previous", seq: 1 },
    });
    const followUp = createUserMessage({
      clientMessageId: "queued-follow-up",
      text: "Continue in single-agent mode",
      timestamp: new Date("2026-08-12T00:02:00.000Z"),
    });
    expect(
      projectPendingArenaPrompt({ tail: [previous], head: [] }, snapshot.turn!).tail.map(
        (item) => item.id,
      ),
    ).toEqual([previous.id, "arena-prompt:turn-1"]);
    const stream = appendSubmittedUserMessage({ tail: [previous], head: [], message: followUp });
    expect(projectPendingArenaPrompt(stream, snapshot.turn!).tail.map((item) => item.id)).toEqual([
      previous.id,
      "arena-prompt:turn-1",
      followUp.id,
    ]);
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: stream.tail,
        streamHead: stream.head,
        pendingTurnId,
      }),
    ).toBe(snapshot.turn);
    const accepted = applyStreamEvent({
      tail: stream.tail,
      head: stream.head,
      event: {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "user_message",
          clientMessageId: "queued-follow-up",
          messageId: "queued-follow-up",
          text: followUp.text,
        },
      },
      timestamp: new Date("2026-08-12T00:02:00.100Z"),
      timelineCursor: { epoch: "previous", seq: 2 },
      source: "live",
    });
    const items = [...accepted.tail, ...accepted.head];
    const laterFollowUp = createUserMessage({
      clientMessageId: "second-follow-up",
      text: "Another follow-up",
      timestamp: new Date("2026-08-12T00:03:00.000Z"),
    });
    expect(
      projectPendingArenaPrompt(
        { tail: [...items, laterFollowUp], head: [] },
        snapshot.turn!,
      ).tail.map((item) => item.id),
    ).toEqual([previous.id, "arena-prompt:turn-1", followUp.id, laterFollowUp.id]);
    const unprojected = { tail: items, head: [] };
    expect(projectPendingArenaPrompt(unprojected, null)).toBe(unprojected);
    expect(projectPendingArenaPrompt(unprojected, active.turn!)).toBe(unprojected);
    expect(
      pendingArenaPrompt({ snapshot, streamItems: items, streamHead: [], pendingTurnId }),
    ).toBe(snapshot.turn);
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: [...items, canonicalPrompt],
        streamHead: [],
        pendingTurnId,
      }),
    ).toBeNull();
  });

  it("keeps the previous answer before the prompt even if its live timestamp was refreshed", () => {
    const previous = createUserMessage({
      messageId: "previous",
      text: "Previous prompt",
      timestamp: new Date("2026-08-11T23:59:00Z"),
    });
    const stream = applyStreamEvent({
      tail: [previous],
      head: [],
      event: {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", messageId: "previous-answer", text: "Previous answer" },
      },
      timestamp: new Date("2026-08-12T00:02:00Z"),
      source: "live",
    });
    const items = [...stream.tail, ...stream.head];
    expect(
      projectPendingArenaPrompt({ tail: items, head: [] }, snapshot.turn!).tail.map(
        (item) => item.id,
      ),
    ).toEqual([previous.id, items[1].id, "arena-prompt:turn-1"]);
  });

  it("moves the end of the previous answer out of the head and above the prompt", () => {
    // A grafted winner sends no turn completion, so the last block of its answer stays in the
    // head through the next battle. Left there, it drew below the next battle's prompt.
    const previous = createUserMessage({
      messageId: "previous",
      text: "Previous prompt",
      timestamp: new Date("2026-08-11T23:59:00Z"),
    });
    const stream = applyStreamEvent({
      tail: [previous],
      head: [],
      event: {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", messageId: "previous-answer", text: "Previous answer" },
      },
      timestamp: new Date("2026-08-11T23:59:30Z"),
      source: "live",
    });
    expect(stream.head.map((item) => item.kind)).toEqual(["assistant_message"]);
    const projected = projectPendingArenaPrompt(stream, snapshot.turn!);
    expect(projected.tail.map((item) => item.id)).toEqual([
      previous.id,
      stream.head[0].id,
      "arena-prompt:turn-1",
    ]);
    expect(projected.head).toEqual([]);
    // A follow-up sent after the battle stays below the prompt, in the head.
    const followUp = createUserMessage({
      clientMessageId: "follow-up",
      text: "Continue",
      timestamp: new Date("2026-08-12T00:02:00.000Z"),
    });
    const withFollowUp = projectPendingArenaPrompt(
      { tail: stream.tail, head: [...stream.head, followUp] },
      snapshot.turn!,
    );
    expect(withFollowUp.tail.map((item) => item.id)).toEqual([
      previous.id,
      stream.head[0].id,
      "arena-prompt:turn-1",
    ]);
    expect(withFollowUp.head).toEqual([followUp]);
  });

  it("removes the projected prompt on an index-only update without touching the live head", () => {
    const head = [
      createUserMessage({
        clientMessageId: "follow-up",
        text: "Continue",
        timestamp: new Date("2026-08-12T00:02:00.000Z"),
      }),
    ];
    const tail = [
      createUserMessage({
        messageId: "later-winner-reply",
        text: "A later reply within the battle",
        timestamp: new Date("2026-08-12T00:00:30.000Z"),
        timelineCursor: { epoch: "winner", seq: 10 },
      }),
    ];
    const input = {
      snapshot,
      streamItems: tail,
      streamHead: head,
      pendingTurnId: observeBattle(),
      timelineRange: { epoch: "winner", startSeq: 10 },
    };
    const before = projectPendingArenaPrompt({ tail, head }, pendingArenaPrompt(input));
    expect(before.head).toBe(head);
    expect([...before.tail, ...before.head].map((item) => item.id)).toEqual([
      "arena-prompt:turn-1",
      "later-winner-reply",
      "follow-up",
    ]);
    expect(before.tail[0]).toEqual({
      kind: "user_message",
      id: "arena-prompt:turn-1",
      text: snapshot.turn!.prompt,
      timestamp: new Date(historyItem.createdAt),
    });
    const after = projectPendingArenaPrompt(
      { tail, head },
      pendingArenaPrompt({
        ...input,
        promptIndex: {
          epoch: "winner",
          prompts: [
            { messageId: "user-1", seq: 1, timestamp: historyItem.createdAt, preview: "prompt" },
          ],
        },
      }),
    );
    expect(after.tail).toBe(tail);
    expect(after.head).toBe(head);
    expect([...after.tail, ...after.head].map((item) => item.id)).toEqual([
      "later-winner-reply",
      "follow-up",
    ]);
    expect(tail).toHaveLength(1);
    expect(head).toHaveLength(1);
  });

  it("replaces the presentation row with canonical history without persisting it", () => {
    const tail: (typeof canonicalPrompt)[] = [];
    const pendingTurnId = observeBattle();
    expect(
      projectPendingArenaPrompt(
        { tail, head: [] },
        pendingArenaPrompt({ snapshot, streamItems: tail, streamHead: [], pendingTurnId }),
      ).tail,
    ).toHaveLength(1);
    expect(tail).toEqual([]);
    const loaded = [canonicalPrompt];
    expect(
      projectPendingArenaPrompt(
        { tail: loaded, head: [] },
        pendingArenaPrompt({ snapshot, streamItems: loaded, streamHead: [], pendingTurnId }),
      ).tail,
    ).toBe(loaded);
    expect(
      projectPendingArenaPrompt(
        { tail, head: [] },
        pendingArenaPrompt({ snapshot, streamItems: tail, streamHead: [], pendingTurnId: null }),
      ).tail,
    ).toBe(tail);
  });

  it("finishes a retained handoff when reconnect loads a page after the indexed prompt", () => {
    const pendingTurnId = observeBattle();
    const streamItems = Array.from({ length: 40 }, (_, index) => ({
      id: `winner-tool-${index}`,
      kind: "tool_call" as const,
    }));
    const timelineRange = { epoch: "winner-epoch", startSeq: 7 };
    const promptIndex = {
      epoch: "winner-epoch",
      prompts: [
        { seq: 1, messageId: "user-1", timestamp: historyItem.createdAt, preview: "prompt" },
      ],
    };
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems,
        streamHead: [],
        pendingTurnId,
        timelineRange,
        promptIndex,
      }),
    ).toBeNull();
    // A missing index, a different epoch, or a later accepted prompt proves nothing.
    for (const index of [
      undefined,
      { ...promptIndex, epoch: "previous-epoch" },
      { ...promptIndex, prompts: [{ ...promptIndex.prompts[0], messageId: "follow-up" }] },
    ]) {
      expect(
        pendingArenaPrompt({
          snapshot,
          streamItems,
          streamHead: [],
          pendingTurnId,
          timelineRange,
          promptIndex: index,
        }),
      ).toBe(snapshot.turn);
    }
    // If the prompt belongs inside the current window, keep waiting for its actual row.
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems,
        streamHead: [],
        pendingTurnId,
        promptIndex,
        timelineRange: { epoch: "winner-epoch", startSeq: 1 },
      }),
    ).toBe(snapshot.turn);
  });

  it("does not start a handoff on reload, including an empty or paginated history", () => {
    const newerPage = Array.from({ length: 40 }, (_, index) => ({
      id: `tool-${index}`,
      kind: "tool_call" as const,
    }));
    for (const streamItems of [[], newerPage, [canonicalPrompt]]) {
      expect(
        pendingArenaPrompt({ snapshot, streamItems, streamHead: [], pendingTurnId: null }),
      ).toBeNull();
    }
  });

  it("does not resurrect a finished handoff when its prompt leaves the loaded page", () => {
    const finished = pendingArenaPrompt({
      snapshot,
      streamItems: [canonicalPrompt],
      streamHead: [],
      pendingTurnId: observeBattle(),
    });
    expect(finished).toBeNull();
    expect(
      pendingArenaPrompt({
        snapshot,
        streamItems: [{ id: "winner-tool", kind: "tool_call" }],
        streamHead: [],
        pendingTurnId: finished?.id ?? null,
      }),
    ).toBeNull();
  });

  it("clears the handoff when the chat or turn changes, or the battle is discarded", () => {
    const pendingTurnId = observeBattle();
    expect(
      pendingArenaPrompt({ snapshot: undefined, streamItems: [], streamHead: [], pendingTurnId }),
    ).toBeNull();
    for (const turn of [
      { ...snapshot.turn!, id: "another-turn" },
      { ...snapshot.turn!, state: "discarded" as const },
      { ...snapshot.turn!, canonicalUserMessageID: undefined },
    ]) {
      expect(
        pendingArenaPrompt({
          snapshot: { ...snapshot, turn },
          streamItems: [],
          streamHead: [],
          pendingTurnId,
        }),
      ).toBeNull();
    }
  });
});
