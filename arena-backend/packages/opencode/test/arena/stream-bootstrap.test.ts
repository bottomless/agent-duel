import { expect, test } from "bun:test"
import { Effect, Schema, Stream } from "effect"
import { ArenaLive, type LiveBinding } from "../../src/arena/live"
import { Snapshot } from "../../src/arena/schema"
import { createArenaStream, type Frame } from "../../src/arena/stream"

const watched: LiveBinding = { runID: "a", turnID: "turn", rootSessionID: "a" }
const elsewhere: LiveBinding = { runID: "x", turnID: "other-turn", rootSessionID: "x" }

function fixture() {
  return Schema.decodeUnknownSync(Snapshot)({
    chat: {
      id: "chat",
      status: "battle_active",
      canonicalSessionID: "canonical",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    turn: {
      id: "turn",
      index: 1,
      state: "running",
      prompt: "hello",
      baseSHA: "sha",
      comparisonState: "pending",
      canVote: false,
      canTie: false,
      canDiscardBattle: false,
      canResumeBattle: false,
      canRetryResolution: false,
      canDiscardWinner: false,
      revealed: false,
      createdAt: "now",
      updatedAt: "now",
    },
    environment: {},
    history: [],
    events: [],
    runs: [
      {
        id: "a",
        side: "a",
        sessionID: "a",
        descendantSessionIDs: [],
        worktree: "/tmp/a",
        worktreeName: "a",
        worktreeActive: true,
        runState: "pending",
        durationMs: null,
        selectable: false,
        applicable: false,
        canRetry: false,
        canAcceptFailed: false,
        messages: [{ id: "m", sessionID: "a", role: "assistant" }],
        parts: {},
      },
    ],
  })
}

function message(live: ArenaLive, binding: LiveBinding, id: string, size = 0) {
  live.capture(binding, {
    type: "message.updated",
    properties: { info: { id, sessionID: binding.rootSessionID, role: "assistant", note: "x".repeat(size) } },
  })
}

// Runs one subscription whose snapshot build calls `during` while it reads. Answers with the first
// frame, or the error the subscription failed with.
async function build(live: ArenaLive, during: (found: (turnID: string | undefined) => void) => void) {
  let builds = 0
  const outcome = await Effect.runPromise(
    createArenaStream({
      live,
      read: (full, found) =>
        Effect.sync(() => {
          if (full) {
            builds++
            during((turnID) => found?.(turnID))
          }
          return fixture()
        }),
      discover: Effect.void,
      onChange: () => () => {},
    }).pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map((frames): Frame | Error => Array.from(frames)[0]!),
      Effect.catch((error) => Effect.succeed(error)),
      Effect.timeout("2 seconds"),
    ),
  )
  return { outcome, builds }
}

test("another battle's steps during a build do not fail the subscription", async () => {
  const live = new ArenaLive()
  const { outcome, builds } = await build(live, (found) => {
    found("turn")
    // Five 1 MiB changes in another chat's battle: past the 4 MiB the build may hold.
    for (let index = 0; index < 5; index++) message(live, elsewhere, "other-" + index, 1024 * 1024)
    // And more of its steps than the 256 a subscription's buffer holds.
    for (let index = 0; index < 300; index++) message(live, elsewhere, "step-" + index)
    message(live, watched, "mine")
  })
  expect(builds).toBe(1)
  expect(outcome).toMatchObject({ kind: "snapshot" })
  if (!("kind" in outcome) || outcome.kind !== "snapshot") return
  expect(outcome.snapshot.runs.map((run) => run.messages?.map((item) => (item as { id: string }).id))).toEqual([
    ["m", "mine"],
  ])
})

test("changes held before the read finds its turn are dropped for other battles once it does", async () => {
  const live = new ArenaLive()
  const { outcome } = await build(live, (found) => {
    for (let index = 0; index < 3; index++) message(live, elsewhere, "before-" + index, 1024 * 1024)
    message(live, watched, "early")
    found("turn")
    for (let index = 0; index < 2; index++) message(live, elsewhere, "after-" + index, 1024 * 1024)
    // With the 3 MiB held above, this would pass the 4 MiB the build may hold.
    message(live, watched, "late", 1.5 * 1024 * 1024)
  })
  expect(outcome).toMatchObject({ kind: "snapshot" })
  if (!("kind" in outcome) || outcome.kind !== "snapshot") return
  expect(outcome.snapshot.runs[0]!.messages?.map((item) => (item as { id: string }).id)).toEqual(["m", "early", "late"])
})

test("a slow build keeps more than 256 of the watched battle's changes", async () => {
  const live = new ArenaLive()
  const { outcome } = await build(live, (found) => {
    found("turn")
    for (let index = 0; index < 300; index++) message(live, watched, "step-" + index)
  })
  expect(outcome).toMatchObject({ kind: "snapshot" })
  if (!("kind" in outcome) || outcome.kind !== "snapshot") return
  expect(outcome.snapshot.runs[0]!.messages).toHaveLength(301)
})

test("a build still resets once the watched battle's changes pass 4 MiB", async () => {
  const live = new ArenaLive()
  const { outcome } = await build(live, (found) => {
    found("turn")
    for (let index = 0; index < 5; index++) message(live, watched, "big-" + index, 1024 * 1024)
  })
  expect(String(outcome)).toContain("buffer exceeded")
})
