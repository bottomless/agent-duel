import { expect, it, vi } from "vitest";
import { ArenaSnapshotSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import { hydrateArenaWinner } from "./winner-hydration.js";

const WAIT = 10_000;

function turn(id: string, index: number) {
  return { id, index, state: "complete", appliedSide: "a", createdAt: "date", updatedAt: "date" };
}

/** A chat whose history holds `turns` turns, each with a kept answer; a newer winner has more. */
function snapshot(
  turns = 1,
  history = Array.from({ length: turns }, (_, i) => turn(`turn-${i + 1}`, i)),
) {
  return ArenaSnapshotSchema.parse({
    chat: {
      id: "chat",
      status: "ready",
      canonicalSessionID: "session",
      canonicalSHA: "same-sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    runs: [],
    events: [],
    history,
  });
}

it("hydrates the same winner once across windows and reconnect snapshots", async () => {
  const owner = {};
  let calls = 0;
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const hydrate = async () => {
    calls++;
    await pending;
  };
  const first = hydrateArenaWinner(owner, snapshot(), hydrate, WAIT);
  const second = hydrateArenaWinner(owner, snapshot(), hydrate, WAIT);
  await Promise.resolve();
  expect(calls).toBe(1);
  finish();
  await Promise.all([first, second]);
  await hydrateArenaWinner(owner, snapshot(), hydrate, WAIT);
  expect(calls).toBe(1);
});

it("serializes different winners, including text-only winners with the same Git SHA", async () => {
  const owner = {};
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const calls: number[] = [];
  const first = hydrateArenaWinner(
    owner,
    snapshot(1),
    async () => {
      calls.push(1);
      await pending;
    },
    WAIT,
  );
  const second = hydrateArenaWinner(
    owner,
    snapshot(2),
    async () => {
      calls.push(2);
    },
    WAIT,
  );
  const peer = hydrateArenaWinner(
    owner,
    snapshot(2),
    async () => {
      calls.push(2);
    },
    WAIT,
  );
  await Promise.resolve();
  expect(calls).toEqual([1]);
  finish();
  await Promise.all([first, second, peer]);
  expect(calls).toEqual([1, 2]);
  await hydrateArenaWinner(
    owner,
    snapshot(1),
    async () => {
      calls.push(1);
    },
    WAIT,
  );
  expect(calls).toEqual([1, 2]);
});

it("shares a failed attempt and allows the same winner to retry", async () => {
  const owner = {};
  const error = new Error("history unavailable");
  let calls = 0;
  const hydrate = async () => {
    calls++;
    throw error;
  };
  const results = await Promise.allSettled([
    hydrateArenaWinner(owner, snapshot(), hydrate, WAIT),
    hydrateArenaWinner(owner, snapshot(), hydrate, WAIT),
  ]);
  expect(results).toEqual([
    { status: "rejected", reason: error },
    { status: "rejected", reason: error },
  ]);
  expect(calls).toBe(1);
  await hydrateArenaWinner(
    owner,
    snapshot(),
    async () => {
      calls++;
    },
    WAIT,
  );
  expect(calls).toBe(2);
});

it("does not hydrate before application is ready or without an applied winner", async () => {
  const owner = {};
  let calls = 0;
  const hydrate = async () => {
    calls++;
  };
  const applying = snapshot();
  applying.chat.status = "battle_active";
  await hydrateArenaWinner(owner, applying, hydrate, WAIT);
  const empty = snapshot();
  empty.history = [];
  await hydrateArenaWinner(owner, empty, hydrate, WAIT);
  expect(calls).toBe(0);
  await hydrateArenaWinner(owner, snapshot(), hydrate, WAIT);
  await hydrateArenaWinner({}, snapshot(), hydrate, WAIT);
  expect(calls).toBe(2);
});

it("hydrates a winner parked on a review once its transcript is copied", async () => {
  // The engine finishes the graft before it parks the apply on a review and hands the chat back,
  // so the battle's prompt and kept answer are in the session while the review stands.
  const parked = (copied: boolean) => {
    const item = {
      ...turn("turn-2", 1),
      state: "application_failed",
      canonicalUserMessageID: "msg_2",
      ...(copied ? { canonicalLastMessageID: "msg_3" } : {}),
    };
    const state = snapshot(2, [turn("turn-1", 0), item]);
    state.chat.status = "battle_active";
    state.turn = {
      ...item,
      prompt: "Change the summary",
      baseSHA: "same-sha",
      comparisonState: "complete",
      canVote: false,
      canTie: false,
      canDiscardBattle: false,
      canResumeBattle: false,
      canRetry: false,
      canRetryResolution: true,
      revealed: true,
    } as NonNullable<typeof state.turn>;
    return state;
  };
  const owner = {};
  let calls = 0;
  const hydrate = async () => {
    calls++;
  };
  // The previous winner is already in the chat.
  await hydrateArenaWinner(owner, snapshot(), hydrate, WAIT);
  expect(calls).toBe(1);
  await hydrateArenaWinner(owner, parked(false), hydrate, WAIT);
  expect(calls).toBe(1);
  await hydrateArenaWinner(owner, parked(true), hydrate, WAIT);
  expect(calls).toBe(2);
  // Settling the review does not copy the transcript again.
  const settled = parked(true);
  settled.chat.status = "ready";
  settled.history[1] = { ...settled.history[1], state: "complete" };
  settled.turn = undefined;
  await hydrateArenaWinner(owner, settled, hydrate, WAIT);
  expect(calls).toBe(2);
});

it("loads a newer winner after the previous hydration fails", async () => {
  const owner = {};
  const error = new Error("old history unavailable");
  const calls: number[] = [];
  const first = hydrateArenaWinner(
    owner,
    snapshot(1),
    async () => {
      calls.push(1);
      throw error;
    },
    WAIT,
  );
  const next = hydrateArenaWinner(
    owner,
    snapshot(2),
    async () => {
      calls.push(2);
    },
    WAIT,
  );
  expect(await Promise.allSettled([first, next])).toEqual([
    { status: "rejected", reason: error },
    { status: "fulfilled", value: undefined },
  ]);
  expect(calls).toEqual([1, 2]);
});

it("lets a newer winner take over from one that never settles, and drops the stuck result", async () => {
  const owner = {};
  let finishStuck = () => {};
  const stuck = new Promise<void>((resolve) => {
    finishStuck = resolve;
  });
  let stuckSignal: AbortSignal | undefined;
  const calls: number[] = [];
  const first = hydrateArenaWinner(
    owner,
    snapshot(1),
    async (signal) => {
      calls.push(1);
      stuckSignal = signal;
      await stuck;
    },
    10,
  );
  let finishNext = () => {};
  const nextPending = new Promise<void>((resolve) => {
    finishNext = resolve;
  });
  const next = hydrateArenaWinner(
    owner,
    snapshot(2),
    async (signal) => {
      calls.push(2);
      expect(signal.aborted).toBe(false);
      await nextPending;
    },
    10,
  );
  await vi.waitFor(() => expect(calls).toEqual([1, 2]));
  expect(stuckSignal?.aborted).toBe(true);
  // The stuck attempt settling late must not release the newer one's slot.
  finishStuck();
  await first;
  const peer = hydrateArenaWinner(
    owner,
    snapshot(2),
    async () => {
      calls.push(2);
    },
    10,
  );
  await Promise.resolve();
  expect(calls).toEqual([1, 2]);
  finishNext();
  await Promise.all([next, peer]);
  // Neither the late result nor a repeat of the older winner hydrates again.
  await hydrateArenaWinner(
    owner,
    snapshot(1),
    async () => {
      calls.push(1);
    },
    10,
  );
  await hydrateArenaWinner(
    owner,
    snapshot(2),
    async () => {
      calls.push(2);
    },
    10,
  );
  expect(calls).toEqual([1, 2]);
});

it("does not let an older winner take over from a newer one that is still running", async () => {
  const owner = {};
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let newerSignal: AbortSignal | undefined;
  const calls: number[] = [];
  const newer = hydrateArenaWinner(
    owner,
    snapshot(2),
    async (signal) => {
      calls.push(2);
      newerSignal = signal;
      await pending;
    },
    10,
  );
  const older = hydrateArenaWinner(
    owner,
    snapshot(1),
    async () => {
      calls.push(1);
    },
    10,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls).toEqual([2]);
  expect(newerSignal?.aborted).toBe(false);
  finish();
  await Promise.all([newer, older]);
  expect(calls).toEqual([2]);
});

it("keeps an older winner waiting on a newer stuck one without polling", async () => {
  vi.useFakeTimers();
  try {
    const owner = {};
    void hydrateArenaWinner(owner, snapshot(2), () => new Promise<void>(() => {}), WAIT);
    void hydrateArenaWinner(owner, snapshot(1), async () => {}, WAIT);
    await vi.advanceTimersByTimeAsync(WAIT * 10);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("loads a fork's own winners after the turns it copied, whose indexes they repeat", async () => {
  const owner = {};
  const calls: string[] = [];
  const copied = [turn("source-0", 0), turn("source-1", 1)];
  const hydrateAs = (name: string) => async () => {
    calls.push(name);
  };
  await hydrateArenaWinner(owner, snapshot(0, copied), hydrateAs("copied"), WAIT);
  await hydrateArenaWinner(
    owner,
    snapshot(0, [...copied, turn("own-0", 0)]),
    hydrateAs("own-0"),
    WAIT,
  );
  await hydrateArenaWinner(
    owner,
    snapshot(0, [...copied, turn("own-0", 0), turn("own-1", 1)]),
    hydrateAs("own-1"),
    WAIT,
  );
  expect(calls).toEqual(["copied", "own-0", "own-1"]);
});

it("loads the next winner after a rewind took earlier ones out of the history", async () => {
  const owner = {};
  const calls: string[] = [];
  const load = (name: string, state: ReturnType<typeof snapshot>) =>
    hydrateArenaWinner(
      owner,
      state,
      async () => {
        calls.push(name);
      },
      WAIT,
    );
  await load("three", snapshot(3));
  // Back to the first battle: its winner is still in the chat.
  await load("rewound", snapshot(1));
  await load("next", snapshot(0, [turn("turn-1", 0), turn("next", 3)]));
  expect(calls).toEqual(["three", "next"]);
  // Back to the first message, which leaves no winner at all.
  await load("empty", snapshot(0));
  await load("last", snapshot(0, [turn("last", 4)]));
  expect(calls).toEqual(["three", "next", "last"]);
  // A snapshot read before a rewind can arrive late. Its winner was in the chat already.
  await load("late", snapshot(3));
  await load("last again", snapshot(0, [turn("last", 4)]));
  expect(calls).toEqual(["three", "next", "last"]);
});

it("lets the winner after a rewind take over from a rewound one that never settles", async () => {
  const owner = {};
  const calls: string[] = [];
  let stuckSignal: AbortSignal | undefined;
  void hydrateArenaWinner(
    owner,
    snapshot(2),
    (signal) => {
      stuckSignal = signal;
      return new Promise<void>(() => {});
    },
    10,
  );
  await hydrateArenaWinner(
    owner,
    snapshot(0, [turn("next", 2)]),
    async () => {
      calls.push("next");
    },
    10,
  );
  expect(calls).toEqual(["next"]);
  expect(stuckSignal?.aborted).toBe(true);
});

it("does not let a late snapshot from before a rewind stop the next winner's load", async () => {
  const owner = {};
  await hydrateArenaWinner(owner, snapshot(2), async () => {}, 10);
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let nextSignal: AbortSignal | undefined;
  const next = hydrateArenaWinner(
    owner,
    snapshot(0, [turn("next", 2)]),
    async (signal) => {
      nextSignal = signal;
      await pending;
    },
    10,
  );
  const late = hydrateArenaWinner(owner, snapshot(2), async () => {}, 10);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(nextSignal?.aborted).toBe(false);
  finish();
  await Promise.all([next, late]);
});
