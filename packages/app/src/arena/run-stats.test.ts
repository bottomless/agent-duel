import { describe, expect, it } from "vitest";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { POSSIBLY_STALLED_AFTER_MS } from "./run-liveness";
import {
  arenaRunAccountWait,
  arenaRunElapsedMs,
  arenaRunFilesLabel,
  arenaRunStatusLabel,
  arenaRunClock,
  arenaRunSleptMs,
  arenaRunWaitingReason,
  arenaSuspendGapMs,
  ARENA_SUSPEND_MIN_MS,
  arenaRunWaitsForSignIn,
  mergeArenaSleeps,
} from "./run-stats";

const NOW = Date.parse("2026-09-03T10:05:00.000Z");
const STARTED_AT = "2026-09-03T10:00:00.000Z";

function run(input: Partial<ArenaRun> = {}): ArenaRun {
  return {
    id: "run-a",
    side: "a",
    sessionID: "session-a",
    descendantSessionIDs: [],
    worktree: "/tmp/a",
    worktreeName: "a",
    worktreeActive: true,
    runState: "pending",
    durationMs: null,
    selectable: false,
    applicable: false,
    ...input,
  };
}

describe("arenaRunElapsedMs", () => {
  it("prefers the engine's duration once a run has settled", () => {
    expect(
      arenaRunElapsedMs(
        run({ runState: "complete", startedAt: STARTED_AT, durationMs: 42_000 }),
        NOW,
      ),
    ).toBe(42_000);
  });

  it("falls back to the completion timestamps without a duration", () => {
    expect(
      arenaRunElapsedMs(
        run({
          runState: "complete",
          startedAt: STARTED_AT,
          completedAt: "2026-09-03T10:02:30.000Z",
        }),
        NOW,
      ),
    ).toBe(150_000);
  });

  it("counts live from the start while the run is pending", () => {
    expect(arenaRunElapsedMs(run({ startedAt: STARTED_AT }), NOW)).toBe(300_000);
  });

  it("adds the time worked before a follow-up or a retry", () => {
    expect(arenaRunElapsedMs(run({ startedAt: STARTED_AT, priorDurationMs: 60_000 }), NOW)).toBe(
      360_000,
    );
    expect(
      arenaRunElapsedMs(
        run({
          runState: "error",
          startedAt: STARTED_AT,
          completedAt: "2026-09-03T10:02:30.000Z",
          priorDurationMs: 60_000,
        }),
        NOW,
      ),
    ).toBe(210_000);
  });

  it("reports nothing before a run starts or for a settled run with no timing", () => {
    expect(arenaRunElapsedMs(run(), NOW)).toBeNull();
    expect(arenaRunElapsedMs(run({ runState: "error", startedAt: STARTED_AT }), NOW)).toBeNull();
  });
});

describe("arenaRunStatusLabel", () => {
  it("names each terminal state", () => {
    expect(
      arenaRunStatusLabel(run({ runState: "pending", startedAt: STARTED_AT }), NOW - 299_000),
    ).toBe("Working");
    expect(arenaRunStatusLabel(run({ runState: "complete" }), NOW)).toBe("Finished");
    expect(arenaRunStatusLabel(run({ runState: "stopped" }), NOW)).toBe("Stopped");
    expect(arenaRunStatusLabel(run({ runState: "interrupted" }), NOW)).toBe("Interrupted");
    expect(arenaRunStatusLabel(run({ runState: "error" }), NOW)).toBe("Failed");
  });

  it("says that a finished side's save waits for a program", () => {
    const waiting = run({
      runState: "complete",
      waitingForFile: { file: "Temp/UnityLockfile", program: "Unity Editor" },
    });
    expect(arenaRunStatusLabel(waiting, NOW)).toBe("Waiting to save");
  });

  it("names the required user action instead of reporting a waiting run as stalled", () => {
    const quiet = { startedAt: STARTED_AT, lastEventAt: STARTED_AT };
    expect(arenaRunStatusLabel(run({ ...quiet, questions: [{ id: "q1" }] }), NOW)).toBe(
      "Waiting for your answer",
    );
    expect(arenaRunStatusLabel(run({ ...quiet, permissions: [{ id: "p1" }] }), NOW)).toBe(
      "Waiting for permission",
    );
    expect(
      arenaRunStatusLabel(run({ ...quiet, questions: [{ id: "q1" }], runState: "complete" }), NOW),
    ).toBe("Finished");
  });

  it("names the question or permission blocking a pending run, and neither once it is answered or settled", () => {
    const quiet = { startedAt: STARTED_AT, lastEventAt: STARTED_AT };
    expect(arenaRunWaitingReason(run({ ...quiet, questions: [{ id: "q1" }] }))).toBe("question");
    expect(arenaRunWaitingReason(run({ ...quiet, permissions: [{ id: "p1" }] }))).toBe(
      "permission",
    );
    expect(arenaRunWaitingReason(run(quiet))).toBe(null);
    expect(
      arenaRunWaitingReason(run({ ...quiet, questions: [{ id: "q1" }], runState: "complete" })),
    ).toBe(null);
  });

  it("describes silence without claiming the agent is stalled", () => {
    const quiet = run({ runState: "pending", startedAt: STARTED_AT, lastEventAt: STARTED_AT });
    expect(arenaRunStatusLabel(quiet, Date.parse(STARTED_AT) + POSSIBLY_STALLED_AFTER_MS)).toBe(
      "No recent activity",
    );
  });

  it("names a long tool call instead of calling its silence no activity", () => {
    const quietAt = Date.parse(STARTED_AT) + POSSIBLY_STALLED_AFTER_MS;
    const running = (tool: string, input: unknown) =>
      run({
        startedAt: STARTED_AT,
        lastEventAt: STARTED_AT,
        parts: { step: [{ type: "tool", tool, state: { status: "running", input } }] },
      });
    expect(arenaRunStatusLabel(running("bash", { command: "npm run check" }), quietAt)).toBe(
      "Running a command",
    );
    expect(arenaRunStatusLabel(running("task", { prompt: "Audit the site" }), quietAt)).toBe(
      "Running a tool",
    );
    const beforeQuiet = Date.parse(STARTED_AT) + 1_000;
    expect(arenaRunStatusLabel(running("bash", { command: "npm run check" }), beforeQuiet)).toBe(
      "Working",
    );
  });

  it("keeps naming a long command after a steer is queued", () => {
    // Queuing or deleting a steer is a run event, so lastEventAt moves while the command runs on.
    const commandAt = Date.parse(STARTED_AT);
    const steerAt = commandAt + POSSIBLY_STALLED_AFTER_MS + 5_000;
    const steered = (command: string, startedAt: number) =>
      run({
        startedAt: STARTED_AT,
        lastEventAt: new Date(steerAt).toISOString(),
        parts: {
          step: [
            {
              type: "tool",
              tool: "bash",
              state: { status: "running", input: { command }, time: { start: startedAt } },
            },
          ],
        },
      });
    expect(arenaRunStatusLabel(steered("sleep 130", commandAt), steerAt + 1_000)).toBe(
      "Running a command",
    );
    expect(arenaRunStatusLabel(steered("ls", steerAt - 1_000), steerAt + 1_000)).toBe("Working");
  });

  it("shows retry before the silence warning", () => {
    const quiet = run({ startedAt: STARTED_AT, lastEventAt: STARTED_AT });
    expect(
      arenaRunStatusLabel({ ...quiet, status: { type: "retry", next: NOW + 5_000 } }, NOW),
    ).toBe("Retrying");
    expect(
      arenaRunStatusLabel({ ...quiet, status: { type: "retry" }, questions: [{ id: "q1" }] }, NOW),
    ).toBe("Waiting for your answer");
  });

  it("names a contestant waiting for a new sign-in, and only that wait", () => {
    const waiting = run({
      startedAt: STARTED_AT,
      lastEventAt: STARTED_AT,
      status: { type: "retry", message: "Waiting for sign-in", next: NOW },
    });
    expect(arenaRunStatusLabel(waiting, NOW)).toBe("Waiting for sign-in");
    expect(arenaRunWaitsForSignIn(waiting)).toBe(true);
    expect(
      arenaRunWaitsForSignIn({
        ...waiting,
        status: { type: "retry", message: "Waiting for network", next: NOW },
      }),
    ).toBe(false);
    expect(arenaRunWaitsForSignIn({ ...waiting, runState: "error" })).toBe(false);
  });

  it("tells the waits the app rechecks the session for apart", () => {
    const waiting = (message: string) =>
      run({ status: { type: "retry", message, next: NOW }, startedAt: STARTED_AT });
    expect(arenaRunAccountWait(waiting("Waiting for sign-in"))).toBe("sign-in");
    expect(arenaRunAccountWait(waiting("Waiting for terms acceptance"))).toBe("terms");
    expect(arenaRunAccountWait(waiting("Waiting for network"))).toBe("network");
    expect(arenaRunAccountWait(waiting("Arena contestant is retrying"))).toBeNull();
    expect(
      arenaRunAccountWait({ ...waiting("Waiting for network"), runState: "error" }),
    ).toBeNull();
  });

  it("names the engine's offline wait instead of a retry", () => {
    const quiet = run({ startedAt: STARTED_AT, lastEventAt: STARTED_AT });
    expect(
      arenaRunStatusLabel(
        { ...quiet, status: { type: "retry", message: "Waiting for network", next: NOW } },
        Date.parse(STARTED_AT) + POSSIBLY_STALLED_AFTER_MS,
      ),
    ).toBe("Waiting for network");
    expect(
      arenaRunStatusLabel(
        { ...quiet, status: { type: "retry", message: "Arena contestant is retrying" } },
        NOW,
      ),
    ).toBe("Retrying");
  });

  it("lets terminal states override stale waits and restores Working on new activity", () => {
    const waiting = run({ status: { type: "retry" }, questions: [{}], lastEventAt: STARTED_AT });
    expect(arenaRunStatusLabel({ ...waiting, runState: "error" }, NOW)).toBe("Failed");
    expect(arenaRunStatusLabel({ ...waiting, runState: "complete" }, NOW)).toBe("Finished");
    expect(arenaRunStatusLabel(run({ lastEventAt: new Date(NOW).toISOString() }), NOW)).toBe(
      "Working",
    );
  });
});

describe("arenaRunFilesLabel", () => {
  it("pluralizes the changed file count", () => {
    expect(arenaRunFilesLabel({ files: 1, additions: 3, deletions: 0 })).toBe("1 file");
    expect(arenaRunFilesLabel({ files: 3, additions: 3, deletions: 0 })).toBe("3 files");
    expect(arenaRunFilesLabel(undefined)).toBeNull();
  });
});

describe("arenaSuspendGapMs", () => {
  it("counts timer jitter and a throttled tick as no sleep", () => {
    expect(arenaSuspendGapMs(10_000, 10_000)).toBe(0);
    expect(arenaSuspendGapMs(11_500, 10_000)).toBe(0);
    // A hidden window's tick comes late on both clocks.
    expect(arenaSuspendGapMs(60_000, 60_000)).toBe(0);
    expect(arenaSuspendGapMs(10_000 + ARENA_SUSPEND_MIN_MS - 1, 10_000)).toBe(0);
  });

  it("returns what the wall clock moved beyond the monotonic clock", () => {
    const sixHours = 6 * 60 * 60 * 1000;
    expect(arenaSuspendGapMs(sixHours + 10_000, 10_000)).toBe(sixHours);
    expect(arenaSuspendGapMs(2 * 60_000 + 10_000, 10_000)).toBe(2 * 60_000);
  });

  it("ignores a clock that went backwards", () => {
    expect(arenaSuspendGapMs(-3_600_000, 10_000)).toBe(0);
  });
});

describe("mergeArenaSleeps", () => {
  const HOUR = 3_600_000;
  const T0 = Date.parse("2026-09-03T10:00:00.000Z");
  const sleep = (fromMs: number, toMs: number) => ({ startMs: T0 + fromMs, endMs: T0 + toMs });

  it("keeps every sleep the system reported and every detected one it did not", () => {
    expect(mergeArenaSleeps([sleep(HOUR, 2 * HOUR)], [sleep(4 * HOUR, 5 * HOUR)])).toEqual([
      sleep(HOUR, 2 * HOUR),
      sleep(4 * HOUR, 5 * HOUR),
    ]);
  });

  it("counts a sleep that both the system and the clock check saw once", () => {
    // The clock check sees a sleep on its first tick after waking, so its stretch ends a little later.
    const reported = sleep(HOUR, 3 * HOUR);
    expect(mergeArenaSleeps([reported], [sleep(HOUR + 800, 3 * HOUR + 800)])).toEqual([reported]);
  });

  it("counts one detected stretch that covers two reported sleeps once", () => {
    const reported = [sleep(HOUR, 2 * HOUR), sleep(2 * HOUR + 10_000, 3 * HOUR)];
    expect(mergeArenaSleeps(reported, [sleep(HOUR + 10_000, 3 * HOUR + 500)])).toEqual(reported);
  });
});

describe("arenaRunSleptMs", () => {
  const HOUR = 3_600_000;
  const T0 = Date.parse("2026-09-03T10:00:00.000Z");
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  const sleep = (fromMs: number, toMs: number) => ({ startMs: T0 + fromMs, endMs: T0 + toMs });
  const started = { startedAt: at(0), userWaits: [] };

  it("sums the sleeps inside the run", () => {
    expect(
      arenaRunSleptMs(started, [sleep(HOUR, 3 * HOUR), sleep(4 * HOUR, 5 * HOUR)], T0 + 9 * HOUR),
    ).toBe(3 * HOUR);
  });

  it("clips a sleep to the run and to the end of the range", () => {
    expect(
      arenaRunSleptMs({ startedAt: at(HOUR), userWaits: [] }, [sleep(0, 2 * HOUR)], T0 + 9 * HOUR),
    ).toBe(HOUR);
    expect(arenaRunSleptMs(started, [sleep(HOUR, 3 * HOUR)], T0 + 2 * HOUR)).toBe(HOUR);
  });

  it("leaves out the part of a sleep that a wait for the user already covers", () => {
    const covered = {
      startedAt: at(0),
      userWaits: [{ startedAt: at(HOUR), endedAt: at(9 * HOUR) }],
    };
    expect(arenaRunSleptMs(covered, [sleep(2 * HOUR, 10 * HOUR)], T0 + 10 * HOUR)).toBe(HOUR);
    const open = { startedAt: at(0), userWaits: [{ startedAt: at(HOUR) }] };
    expect(arenaRunSleptMs(open, [sleep(2 * HOUR, 10 * HOUR)], T0 + 10 * HOUR)).toBe(0);
  });

  it("reads the same live as the settled duration once the engine recorded the sleep", () => {
    // macOS announces the sleep 5 seconds before it begins, and the app hears of the wake a second
    // after the engine. The engine's duration leaves out its own record of the sleep.
    const now = T0 + 7 * HOUR;
    const recorded = run({
      startedAt: at(0),
      userWaits: [{ startedAt: at(HOUR), endedAt: at(6 * HOUR) }],
    });
    const announced = [sleep(HOUR - 5_000, 6 * HOUR + 1_000)];
    const clock = arenaRunClock(recorded);
    const live = now - clock!.startedAt - arenaRunSleptMs(recorded, announced, now);
    expect(live).toBe(2 * HOUR);
    expect(live).toBe(arenaRunElapsedMs(recorded, now));
  });

  it("leaves out a second sleep the engine has not recorded yet", () => {
    const recorded = {
      startedAt: at(0),
      userWaits: [{ startedAt: at(HOUR), endedAt: at(6 * HOUR) }],
    };
    const sleeps = [sleep(HOUR - 5_000, 6 * HOUR), sleep(7 * HOUR, 8 * HOUR)];
    expect(arenaRunSleptMs(recorded, sleeps, T0 + 9 * HOUR)).toBe(HOUR);
  });
});
