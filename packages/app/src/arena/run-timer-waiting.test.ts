import { describe, expect, it } from "vitest";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { formatDuration } from "@/utils/time";
import { arenaRunClock, arenaRunElapsedMs, arenaRunStatusLabel } from "./run-stats";
import { arenaRunRequestTimes } from "./run-segments";

// Issue #295: the side works for 3 minutes, asks a question at 10:03, and the user answers 2h 19m
// later, at 12:22.
const STARTED_AT = "2026-09-03T10:00:00.000Z";
const ASKED_AT = "2026-09-03T10:03:00.000Z";
const ANSWERED_AT = "2026-09-03T12:22:00.000Z";
const WORKED_BEFORE_QUESTION_MS = 3 * 60_000;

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
    canRetry: false,
    startedAt: STARTED_AT,
    lastEventAt: ASKED_AT,
    ...input,
  };
}

const questionInput = { questions: [{ question: "Which database?", header: "DB", options: [] }] };

/**
 * The pane heading as `ArenaRunMeta` (run-meta.tsx) renders it for a pending run: the status
 * label, then the clock, ticking from its start or held where the run began to wait.
 */
function paneHeading(value: ArenaRun, now: number): string {
  const clock = arenaRunClock(value);
  if (clock === null) throw new Error("run has no clock");
  const elapsedMs = (clock.heldAt ?? now) - clock.startedAt;
  return `${arenaRunStatusLabel(value, now)} · ${formatDuration(Math.max(0, elapsedMs))}`;
}

describe("a side's clock while it waits for the user", () => {
  it("holds at the worked time while the side waits for an answer", () => {
    const waiting = run({
      questions: [{ id: "frm_1", sessionID: "session-a", ...questionInput }],
      userWaits: [{ startedAt: ASKED_AT }],
    });
    const now = Date.parse(ANSWERED_AT);

    expect(paneHeading(waiting, now)).toBe("Waiting for your answer · 3m");
    expect(arenaRunElapsedMs(waiting, now)).toBe(WORKED_BEFORE_QUESTION_MS);
  });

  it("holds the same way while the side waits for a permission", () => {
    const waiting = run({
      permissions: [{ id: "per_1", sessionID: "session-a", permission: "bash" }],
      userWaits: [{ startedAt: ASKED_AT }],
    });
    const now = Date.parse(ANSWERED_AT);

    expect(paneHeading(waiting, now)).toBe("Waiting for permission · 3m");
  });

  it("resumes from the worked time once the user answers", () => {
    // Answered at 12:22, then three more minutes of work: 6 minutes worked in all.
    const now = Date.parse(ANSWERED_AT) + 3 * 60_000;
    const resumed = run({
      lastEventAt: new Date(now).toISOString(),
      userWaits: [{ startedAt: ASKED_AT, endedAt: ANSWERED_AT }],
    });

    expect(paneHeading(resumed, now)).toBe("Working · 6m");
    expect(arenaRunElapsedMs(resumed, now)).toBe(6 * 60_000);
  });

  it("counts every earlier wait and the time before a follow-up while it waits again", () => {
    // Two minutes worked in an earlier request; this one asked twice.
    const waiting = run({
      priorDurationMs: 2 * 60_000,
      questions: [{ id: "frm_2", sessionID: "session-a", ...questionInput }],
      userWaits: [
        { startedAt: "2026-09-03T09:00:00.000Z", endedAt: "2026-09-03T09:30:00.000Z" },
        { startedAt: ASKED_AT, endedAt: "2026-09-03T10:30:00.000Z" },
        { startedAt: "2026-09-03T10:31:00.000Z" },
      ],
    });
    const now = Date.parse(ANSWERED_AT);

    expect(paneHeading(waiting, now)).toBe("Waiting for your answer · 6m");
    expect(arenaRunElapsedMs(waiting, now)).toBe(6 * 60_000);
  });

  it("shows a stopped side's time without the wait it was stopped in", () => {
    const stopped = run({
      runState: "stopped",
      completedAt: "2026-09-03T10:30:00.000Z",
      userWaits: [{ startedAt: ASKED_AT, endedAt: "2026-09-03T10:30:00.000Z" }],
    });

    expect(arenaRunElapsedMs(stopped, Date.parse(ANSWERED_AT))).toBe(WORKED_BEFORE_QUESTION_MS);
  });

  it("splits a finished run's time by request without the wait for an answer", () => {
    // The first request works 3 minutes, waits 2h 19m, works 3 more; the follow-up works 2.
    const finished = run({
      runState: "complete",
      durationMs: 8 * 60_000,
      priorDurationMs: 6 * 60_000,
      completedAt: "2026-09-03T12:30:00.000Z",
      promptMessageID: "msg_prompt",
      messages: [
        {
          id: "msg_prompt",
          role: "user",
          sessionID: "session-a",
          time: { created: Date.parse(STARTED_AT) },
        },
        {
          id: "msg_answer",
          role: "assistant",
          sessionID: "session-a",
          finish: "stop",
          time: {
            created: Date.parse(STARTED_AT),
            completed: Date.parse("2026-09-03T12:25:00.000Z"),
          },
        },
        {
          id: "msg_follow_up",
          role: "user",
          sessionID: "session-a",
          time: { created: Date.parse("2026-09-03T12:28:00.000Z") },
        },
        {
          id: "msg_reply",
          role: "assistant",
          sessionID: "session-a",
          finish: "stop",
          time: {
            created: Date.parse("2026-09-03T12:28:00.000Z"),
            completed: Date.parse("2026-09-03T12:30:00.000Z"),
          },
        },
      ],
      userWaits: [{ startedAt: ASKED_AT, endedAt: ANSWERED_AT }],
    });

    expect(arenaRunRequestTimes(finished)).toEqual([
      { durationMs: 6 * 60_000, messageId: "msg_prompt" },
      { durationMs: 2 * 60_000, messageId: "msg_follow_up" },
    ]);
  });
});
