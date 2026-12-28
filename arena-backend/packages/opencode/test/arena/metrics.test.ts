import { describe, expect, test } from "bun:test"
import {
  computeBattleMetrics,
  finalAssistantText,
  mentionedAlias,
  reviewEffort,
  textMessageCount,
  wordCount,
} from "@/arena/metrics"
import { earlyResolution } from "@/arena/domain"
import type { ChatDocument, GenerationDocument, ReviewEventDocument, RunDocument, TurnDocument } from "@/arena/records"

function event(offsetMs: number, rest: Partial<ReviewEventDocument>): ReviewEventDocument {
  return {
    _id: `event|${rest.mountId ?? "m1"}|${offsetMs}`,
    turnID: "turn",
    chatID: "chat",
    mountId: "m1",
    offsetMs,
    clientAt: new Date(offsetMs),
    receivedAt: new Date(offsetMs),
    ...rest,
  } as ReviewEventDocument
}

/** A second viewing of the same battle: offsets restart, arrival keeps going. */
function remount(offsetMs: number, receivedAt: number, rest: Partial<ReviewEventDocument>) {
  return event(offsetMs, { ...rest, mountId: "m2", receivedAt: new Date(receivedAt) })
}

describe("ArenaMetrics review effort", () => {
  test("credits a pane with the time spent after it opened, not before", () => {
    // The gap after a tab.viewed belongs to the tab that just opened. Crediting
    // it to the previous pane silently moves every tab's reading time one tab
    // back and leaves the first one at zero.
    const effort = reviewEffort(
      [
        event(0, { type: "battle.opened" }),
        event(1000, { type: "tab.viewed", tab: "verdict" }),
        event(4000, { type: "tab.viewed", tab: "changes" }),
        event(9000, { type: "file.selected", file: "x.ts", index: 0 }),
      ],
    )
    expect(effort?.dwellMsByPane).toEqual({ verdict: 3000, changes: 5000 })
    expect(effort?.panesOpened).toEqual(["verdict", "changes"])
    // The second before the first tab opened is not reading time; 3000 + 5000.
    expect(effort?.activeMs).toBe(8000)
  })

  test("does not count time with the window blurred", () => {
    const effort = reviewEffort(
      [
        event(0, { type: "battle.opened" }),
        event(1000, { type: "tab.viewed", tab: "verdict" }),
        event(2000, { type: "window.blur" }),
        event(5000, { type: "window.focus" }),
        event(6000, { type: "verdict.expanded" }),
      ],
    )
    expect(effort?.activeMs).toBe(2000)
    expect(effort?.dwellMsByPane.verdict).toBe(2000)
  })

  test("drops an idle gap rather than counting a lunch break as reading", () => {
    const effort = reviewEffort(
      [
        event(0, { type: "battle.opened" }),
        event(1000, { type: "tab.viewed", tab: "changes" }),
        event(200_000, { type: "file.selected", file: "a.ts", index: 0 }),
      ],
    )
    // The idle gap is dropped and the second before the tab opened never counted,
    // so a battle the voter opened and walked away from scores nothing.
    expect(effort?.activeMs).toBe(0)
    expect(effort?.dwellMsByPane.changes).toBeUndefined()
  })

  test("does not count time with the review folded away", () => {
    // Folding hands the screen back to the threads. Opening the review again
    // brings back the same tab without a new tab.viewed, so its time resumes.
    const effort = reviewEffort(
      [
        event(0, { type: "battle.opened" }),
        event(1000, { type: "tab.viewed", tab: "changes" }),
        event(3000, { type: "review.collapsed", on: true }),
        event(60_000, { type: "review.collapsed", on: false }),
        event(64_000, { type: "file.selected", file: "a.ts", index: 0 }),
      ],
    )
    expect(effort?.dwellMsByPane).toEqual({ changes: 6000 })
    expect(effort?.activeMs).toBe(6000)
    expect(effort?.interactionCount).toBe(4)
  })

  test("closes a review that ends while blurred", () => {
    const effort = reviewEffort(
      [
        event(0, { type: "battle.opened" }),
        event(1000, { type: "tab.viewed", tab: "changes" }),
        event(2000, { type: "window.blur" }),
        event(9000, { type: "file.selected", file: "a.ts", index: 0 }),
      ],
    )
    expect(effort?.activeMs).toBe(1000)
  })

  test("orders by offset and counts a file once however often it is opened", () => {
    const effort = reviewEffort(
      [
        event(3000, { type: "file.selected", file: "a.ts", index: 0 }),
        event(0, { type: "battle.opened" }),
        event(1000, { type: "tab.viewed", tab: "changes" }),
        event(2000, { type: "file.selected", file: "a.ts", index: 0 }),
      ],
    )
    expect(effort?.filesViewed).toBe(1)
    expect(effort?.activeMs).toBe(2000)
  })

  test("measures the first interaction from the voter, not from the window", () => {
    const effort = reviewEffort(
      [
        event(0, { type: "battle.opened" }),
        event(500, { type: "window.focus" }),
        event(1000, { type: "tab.viewed", tab: "changes" }),
      ],
    )
    expect(effort?.msToFirstInteraction).toBe(1000)
  })

  test("keeps each mounting of the card on its own timeline", () => {
    // A card mounted twice restarts `offsetMs` at zero, so the second mount's
    // events sort in among the first's. Sorting them together invents gaps
    // between events that were minutes apart, and pairs a blur from one
    // viewing with a focus from the other.
    const effort = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "tab.viewed", tab: "changes" }),
      event(4000, { type: "file.selected", file: "a.ts", index: 0 }),
      remount(0, 600_000, { type: "battle.opened" }),
      remount(1000, 601_000, { type: "tab.viewed", tab: "verdict" }),
      remount(3000, 603_000, { type: "verdict.expanded" }),
    ])
    // Per mount, only the time with a tab on screen: 3000 + 2000. The second
    // before each mount's tab opens is not reading, so `activeMs` is exactly the
    // dwell total. Interleaved, both would be nonsense.
    expect(effort?.activeMs).toBe(5000)
    expect(effort?.dwellMsByPane).toEqual({ changes: 3000, verdict: 2000 })
    expect(effort?.panesOpened).toEqual(["changes", "verdict"])
    // Measured from the first viewing, not the fastest one.
    expect(effort?.msToFirstInteraction).toBe(1000)
  })

  test("separates what the voter did from what the window reported", () => {
    const effort = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "window.blur" }),
      event(2000, { type: "window.focus" }),
      event(3000, { type: "tab.viewed", tab: "changes" }),
      event(4000, { type: "file.selected", file: "a.ts", index: 0 }),
    ])
    expect(effort?.eventCount).toBe(5)
    expect(effort?.interactionCount).toBe(2)
  })

  test("counts each contestant's preview once, however often it is opened", () => {
    const effort = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "preview.opened", side: "a" }),
      event(2000, { type: "preview.opened", side: "b" }),
      event(3000, { type: "preview.opened", side: "a" }),
    ])
    expect(effort?.previewsOpened).toBe(2)
    expect(reviewEffort([event(0, { type: "battle.opened" })])?.previewsOpened).toBe(0)
  })

  test("separates leaving the verdict folded from having nothing to unfold", () => {
    // A short report shows whole and offers no button, so an unexpanded verdict
    // and an unfoldable one must not both read as `false`.
    const unfoldable = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "tab.viewed", tab: "verdict" }),
    ])
    expect(unfoldable?.verdictExpanded).toBeUndefined()

    const leftFolded = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "verdict.folded" }),
    ])
    expect(leftFolded?.verdictExpanded).toBe(false)

    const opened = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "verdict.folded" }),
      event(2000, { type: "verdict.expanded" }),
    ])
    expect(opened?.verdictExpanded).toBe(true)
  })

  test("scores a vote cast without a glance at nothing", () => {
    // Taken from a recorded battle: the only two events are the card opening and
    // the card switching to the verdict when the comparison landed, 116s later.
    // Counting that gap read as two minutes of study for a vote cast blind, and
    // ranked it above battles that were actually reviewed.
    const blind = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(116_382, { type: "tab.viewed", tab: "verdict" }),
    ])
    expect(blind?.activeMs).toBe(0)
    expect(blind?.dwellMsByPane).toEqual({})
  })

  test("does not count the fold the card offers as something the voter did", () => {
    // `verdict.folded` is the card reporting that the report was long enough to
    // fold. Only `verdict.expanded` is a click.
    const effort = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "verdict.folded" }),
      event(2000, { type: "tab.viewed", tab: "verdict" }),
    ])
    expect(effort?.interactionCount).toBe(1)
    expect(effort?.msToFirstInteraction).toBe(2000)
    // Still recorded, so an unexpanded verdict stays distinguishable from no fold.
    expect(effort?.verdictExpanded).toBe(false)
  })

  test("counts each contestant's vote hover once, and never invents one", () => {
    // The event a card cannot fake: only a pointer produces it. This is what tells a
    // reader who looked and voted from a voter who clicked without looking, and the
    // run that motivated it could not tell those apart at all.
    const swept = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "vote.hovered", side: "a" }),
      event(2000, { type: "vote.hovered", side: "b" }),
      event(3000, { type: "vote.hovered", side: "a" }),
    ])
    expect(swept?.votesHovered).toBe(2)
    // A hover is the pointer, not a click: it must not inflate the count of things
    // the voter chose to open.
    expect(swept?.interactionCount).toBe(0)

    const blind = reviewEffort([event(0, { type: "battle.opened" })])
    expect(blind?.votesHovered).toBe(0)
  })

  test("keeps the deepest point reached in a diff, and stays absent when nothing scrolled", () => {
    const read = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "tab.viewed", tab: "changes" }),
      event(2000, { type: "diff.scrolled", file: "a.ts", depth: 0.4 }),
      event(3000, { type: "diff.scrolled", file: "a.ts", depth: 0.9 }),
      // A second, shorter file must not drag the high-water mark back down.
      event(4000, { type: "diff.scrolled", file: "b.ts", depth: 0.2 }),
    ])
    expect(read?.deepestDiffDepth).toBeCloseTo(0.9)
    // Repeats as the reader descends, so it is not a click either.
    expect(read?.interactionCount).toBe(1)

    // A diff shorter than its viewport cannot be scrolled; absent beats a 0 that
    // would read as "never bothered".
    const unscrollable = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(1000, { type: "tab.viewed", tab: "changes" }),
    ])
    expect(unscrollable?.deepestDiffDepth).toBeUndefined()
  })

  test("counts the wait for the other side apart from the review", () => {
    // One side finished at 0 and the other at 5s; the voter read the review for 3s.
    const effort = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(0, { type: "battle.waiting" }),
      event(2000, { type: "early_pick.hovered", side: "a" }),
      event(5000, { type: "battle.settled" }),
      event(5000, { type: "tab.viewed", tab: "changes" }),
      event(8000, { type: "file.selected", file: "a.ts", index: 0 }),
    ])
    expect(effort?.waitingActiveMs).toBe(5000)
    expect(effort?.activeMs).toBe(3000)
    expect(effort?.earlyPicksHovered).toBe(1)
    // The phase events are the card reporting, and a hover is the pointer.
    expect(effort?.interactionCount).toBe(2)
    // Counted from the review opening, as it was before the wait was recorded.
    expect(effort?.msToFirstInteraction).toBe(0)
  })

  test("gives an early vote a review of its own", () => {
    // Nothing settles: the voter took the early pick while the other side worked.
    const effort = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(0, { type: "battle.waiting" }),
      event(1500, { type: "window.blur" }),
      event(2500, { type: "window.focus" }),
      event(4000, { type: "early_pick.hovered", side: "b" }),
    ])
    expect(effort?.waitingActiveMs).toBe(3000)
    expect(effort?.activeMs).toBe(0)
    expect(effort?.earlyPicksHovered).toBe(1)
    expect(effort?.votesHovered).toBe(0)
    expect(effort?.msToFirstInteraction).toBeUndefined()
  })

  test("does not time the first interaction from an act during the wait", () => {
    const effort = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(0, { type: "battle.waiting" }),
      event(2000, { type: "contestant.expanded", side: "a" }),
      event(10_000, { type: "battle.settled" }),
      event(10_000, { type: "tab.viewed", tab: "verdict" }),
    ])
    expect(effort?.interactionCount).toBe(2)
    expect(effort?.msToFirstInteraction).toBe(0)
  })

  test("does not read a card that never said it was waiting as waiting", () => {
    // Events from before the phase was reported have a gap before the first tab
    // too, and that gap is the comparison loading, not the early pick on offer.
    const legacy = reviewEffort([
      event(0, { type: "battle.opened" }),
      event(40_000, { type: "tab.viewed", tab: "verdict" }),
    ])
    expect(legacy?.waitingActiveMs).toBe(0)
  })

  test("has nothing to say about a review that never happened", () => {
    expect(reviewEffort([])).toBeUndefined()
    const opened = reviewEffort([event(0, { type: "battle.opened" })])
    expect(opened?.activeMs).toBe(0)
    expect(opened?.msToFirstInteraction).toBeUndefined()
  })
})

describe("ArenaMetrics blinding leak", () => {
  test("names the vendor the contestant actually is", () => {
    expect(mentionedAlias("I'm Claude, and I added the endpoint.", "anthropic/claude-opus-4")).toBe("Claude")
    expect(mentionedAlias("As Grok, I refactored the parser.", "x-ai/grok-4.6")).toBe("Grok")
    expect(mentionedAlias("Added a Z.ai integration.", "z-ai/glm-5.2")).toBe("Z.ai")
  })

  test("ignores a vendor the contestant is not", () => {
    expect(mentionedAlias("I'm Claude, and I added the endpoint.", "x-ai/grok-4.6")).toBeUndefined()
  })

  test.each(["MiMo-V2.6 Flash", "xiaomi/mimo-v2.6-flash"])("recognizes MiMo and Xiaomi for %s", (model) => {
    expect(mentionedAlias("I'm MiMo, and I added the endpoint.", model)).toBe("MiMo")
    expect(mentionedAlias("Developed by XIAOMI.", model)).toBe("Xiaomi")
    expect(mentionedAlias("Updated the mimosa fixture.", model)).toBeUndefined()
    expect(mentionedAlias("Added the endpoint.", model)).toBeUndefined()
    expect(mentionedAlias("I'm MiMo, developed by Xiaomi.", "deepseek/deepseek-v4.1-flash-1017")).toBeUndefined()
  })

  test("does not match a vendor buried inside another word", () => {
    // "encrypt" contains gpt, "grokking" contains grok, "metagame" contains meta.
    expect(mentionedAlias("The encryption helper was updated.", "openai/gpt-5")).toBeUndefined()
    expect(mentionedAlias("Updated grokking docs.", "x-ai/grok-4.6")).toBeUndefined()
    expect(mentionedAlias("Refactored the metagame module.", "meta/llama-4")).toBeUndefined()
  })
})

describe("ArenaMetrics summary", () => {
  test("counts words in the reply the voter reads", () => {
    expect(wordCount("one two three")).toBe(3)
    expect(wordCount("  ")).toBe(0)
    expect(wordCount("a\n\nb  c")).toBe(3)
  })

  test("reads the terminal assistant message out of an archived transcript", () => {
    const transcript = [
      {
        messages: [
          { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "do the thing" }] },
          {
            info: { id: "m2", role: "assistant" },
            parts: [
              { type: "reasoning", text: "thinking" },
              { type: "text", text: "Added the endpoint." },
            ],
          },
        ],
      },
    ]
    expect(finalAssistantText(transcript, "m2")).toBe("Added the endpoint.")
    // Falls back to the last assistant message when the recorded id is gone.
    expect(finalAssistantText(transcript, "missing")).toBe("Added the endpoint.")
    expect(finalAssistantText([], "m2")).toBeUndefined()
    expect(finalAssistantText("not a transcript")).toBeUndefined()
  })

  test("counts the blocks of prose the contestant addressed to the voter", () => {
    const transcript = [
      {
        messages: [
          { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "do the thing" }] },
          {
            info: { id: "m2", role: "assistant" },
            parts: [
              { type: "reasoning", text: "thinking" },
              { type: "text", text: "Reading the file." },
              { type: "tool", tool: "read" },
              // A second block in the same message: the card draws two, so this counts two.
              { type: "text", text: "Now the edit." },
              { type: "text", text: "   " },
            ],
          },
          { info: { id: "m3", role: "assistant" }, parts: [{ type: "text", text: "Done." }] },
        ],
      },
    ]
    expect(textMessageCount(transcript)).toBe(3)
    expect(textMessageCount([])).toBe(0)
    expect(textMessageCount("not a transcript")).toBe(0)
  })
})

const assignment = {
  assignmentID: "assignment",
  model: "Contestant",
  requestedReasoning: {},
  enforcedReasoning: {},
}

function turnFor(vote: "a" | "b" | "tie"): TurnDocument {
  return {
    _id: "turn",
    chatID: "chat",
    turnIndex: 0,
    userPrompt: "do it",
    frozenBaseSHA: "base",
    sourceCanonicalSessionID: "canonical",
    canonicalTranscriptHash: "hash",
    pair: ["arena-01", "arena-02"],
    placement: { a: assignment, b: assignment },
    runIDs: { a: "run-a", b: "run-b" },
    state: "complete",
    transitionTimestamps: {},
    comparisonState: "complete",
    vote,
    // A tie applies A to git; the metrics row must not read that as a win.
    appliedSide: vote === "tie" ? "a" : vote,
    resolution: { kind: "vote", vote, appliedSide: vote === "tie" ? "a" : vote },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as TurnDocument
}

function runFor(side: "a" | "b"): RunDocument {
  return {
    _id: `run-${side}`,
    turnID: "turn",
    side,
    rootSessionID: `ses-${side}`,
    descendantSessionIDs: [],
    sourceCanonicalSessionID: "canonical",
    forkOperationID: `fork-${side}`,
    moveOperationID: `move-${side}`,
    proxyAssignmentID: `proxy-${side}`,
    assignment,
    worktree: `/tmp/${side}`,
    worktreeCreatedAt: new Date(0),
    durationMs: 1000,
    runState: "complete",
    retries: [],
    permissionOutcomes: [],
    questionOutcomes: [],
    toolCount: 0,
    testCommands: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as RunDocument
}

function battleFor(vote: "a" | "b" | "tie") {
  return computeBattleMetrics({
    chat: { _id: "chat" } as ChatDocument,
    turn: turnFor(vote),
    runs: [runFor("a"), runFor("b")],
    generations: [],
    reviewEvents: [],
    transcripts: {},
    computedAt: new Date(0),
  })
}

describe("ArenaMetrics outcome", () => {
  test("flags MiMo identity mentions in resolved battle metrics", () => {
    const turn = turnFor("a")
    turn.placement.a = { ...assignment, model: "MiMo-V2.6 Flash" }
    turn.placement.b = { ...assignment, model: "DeepSeek V4.1 Flash 1017" }
    const transcript = [
      {
        messages: [
          {
            info: { id: "reply", role: "assistant" },
            parts: [{ type: "text", text: "I'm MiMo, developed by Xiaomi." }],
          },
        ],
      },
    ]
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn,
      runs: [runFor("a"), runFor("b")],
      generations: [],
      reviewEvents: [],
      transcripts: { a: transcript, b: transcript },
      computedAt: new Date(0),
    })
    expect(battle.sides.a?.mentionsOwnName).toBe(true)
    expect(battle.sides.a?.matchedAlias).toBe("MiMo")
    expect(battle.sides.b?.mentionsOwnName).toBe(false)
    expect(battle.sides.b).not.toHaveProperty("matchedAlias")
  })

  test("nobody wins a tie, even though A is what gets applied", () => {
    const battle = battleFor("tie")
    expect(battle.sides.a?.won).toBe(false)
    expect(battle.sides.b?.won).toBe(false)
    expect(battle.vote).toBe("tie")
  })

  test("times every vote from the first result, early or not", () => {
    const early = turnFor("a")
    early.resolution = earlyResolution("a")
    early.firstResultAt = new Date(60_000)
    early.voteAt = new Date(64_000)
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: early,
      runs: [runFor("a"), runFor("b")],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.msFromFirstResultToVote).toBe(4000)
    // Measured from `awaiting_vote`, which an early vote never reaches.
    expect(battle).not.toHaveProperty("timeToVoteMs")

    // A battle from before the stamp existed is left unknown rather than estimated.
    expect(battleFor("a")).not.toHaveProperty("msFromFirstResultToVote")
  })

  test("the voted side wins", () => {
    expect([battleFor("a").sides.a?.won, battleFor("a").sides.b?.won]).toEqual([true, false])
    expect([battleFor("b").sides.a?.won, battleFor("b").sides.b?.won]).toEqual([false, true])
  })

  test("a vote cast while a side failed does not count, even from before the turn recorded it", () => {
    const finished = { ...runFor("a"), selectable: true, finalizedAt: new Date(0) }
    const failed = { ...runFor("b"), runState: "error" as const, selectable: false, finalizedAt: new Date(0) }
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [finished, failed],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.voteDiscardedReason).toBe("contestant_failed")
    expect(battle.vote).toBe("a")
    expect([battle.sides.a?.won, battle.sides.b?.won]).toEqual([false, false])
    expect(battleFor("a")).not.toHaveProperty("voteDiscardedReason")
  })

  test("a failed side accepted on purpose is named, and it is not a win", () => {
    const failed = { ...runFor("a"), runState: "error" as const, selectable: false, finalizedAt: new Date(0) }
    const finished = { ...runFor("b"), selectable: true, finalizedAt: new Date(0) }
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [failed, finished],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.acceptedFailedSide).toBe("a")
    expect(battle.voteDiscardedReason).toBe("contestant_failed")
    expect([battle.sides.a?.won, battle.sides.b?.won]).toEqual([false, false])
    expect(battleFor("a")).not.toHaveProperty("acceptedFailedSide")
  })

  test("a discard carries its stage and reason, and nobody won", () => {
    const { vote: _vote, appliedSide: _applied, ...voted } = turnFor("a")
    const turn = {
      ...voted,
      resolution: { kind: "stopped", resolution: "discard" },
      discardStage: "vote",
      discardReason: "both_wrong",
    } as TurnDocument
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn,
      runs: [runFor("a"), runFor("b")],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle).toMatchObject({ resolutionKind: "stopped", discardStage: "vote", discardReason: "both_wrong" })
    expect([battle.sides.a?.won, battle.sides.b?.won]).toEqual([false, false])
  })

  test("a discard with 'other' as the reason carries its free-text explanation", () => {
    const { vote: _vote, appliedSide: _applied, ...voted } = turnFor("a")
    const turn = {
      ...voted,
      resolution: { kind: "stopped", resolution: "discard" },
      discardStage: "vote",
      discardReason: "other",
      discardReasonText: "Both sides ignored the explicit constraint in the prompt.",
    } as TurnDocument
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn,
      runs: [runFor("a"), runFor("b")],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle).toMatchObject({
      resolutionKind: "stopped",
      discardStage: "vote",
      discardReason: "other",
      discardReasonText: "Both sides ignored the explicit constraint in the prompt.",
    })
  })

  test("a side kept after Stop while the other side failed does not count as a win", () => {
    const { vote: _vote, ...voted } = turnFor("a")
    const turn = { ...voted, resolution: { kind: "stopped", resolution: "apply_a", appliedSide: "a" } } as TurnDocument
    const stopped = { ...runFor("a"), runState: "stopped" as const, finalizedAt: new Date(0) }
    const failed = { ...runFor("b"), runState: "error" as const, selectable: false, finalizedAt: new Date(0) }
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn,
      runs: [stopped, failed],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.voteDiscardedReason).toBe("contestant_failed")
    expect([battle.sides.a?.won, battle.sides.b?.won]).toEqual([false, false])
  })

  test("carries upstream inference cost into resolved battle research metrics", () => {
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [
        {
          ...runFor("a"),
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            reasoningTokens: 0,
            totalTokens: 15,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cost: 0,
            upstreamInferenceCost: 0.456,
            attempts: 1,
            latencyMs: 100,
          },
        } as RunDocument,
        runFor("b"),
      ],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.sides.a?.cost).toBe(0)
    expect(battle.sides.a?.upstreamInferenceCost).toBe(0.456)
    expect(battle.sides.b).not.toHaveProperty("upstreamInferenceCost")
  })

  test("counts only the services the contestant started itself", () => {
    const withServices = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [
        {
          ...runFor("a"),
          services: [
            { kind: "owned_process", command: "npm run dev" },
            { kind: "environment", command: "postgres" },
          ],
        } as RunDocument,
        runFor("b"),
      ],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    // Two were captured; the environment row is Arena's, not the contestant's.
    expect(withServices.sides.a?.serviceCount).toBe(1)
    expect(withServices.sides.b?.serviceCount).toBe(0)
  })

  test("claims a race only when both sides ran to the end", () => {
    // An early vote stops the loser, and a stopped run still carries a
    // `completedAt`. Two timestamps looked like a finish line, so every early
    // vote recorded a winner of a race that was never run.
    const base = { chat: { _id: "chat" } as ChatDocument, generations: [], reviewEvents: [], transcripts: {}, computedAt: new Date(0) }
    const raced = computeBattleMetrics({
      ...base,
      turn: turnFor("a"),
      runs: [
        { ...runFor("a"), completedAt: new Date(1000) } as RunDocument,
        { ...runFor("b"), completedAt: new Date(2000) } as RunDocument,
      ],
    })
    expect(raced.sides.a?.finishedFirst).toBe(true)
    expect(raced.sides.b?.finishedFirst).toBe(false)

    const stopped = computeBattleMetrics({
      ...base,
      turn: turnFor("a"),
      runs: [
        { ...runFor("a"), completedAt: new Date(1000) } as RunDocument,
        { ...runFor("b"), runState: "stopped", completedAt: new Date(2000) } as RunDocument,
      ],
    })
    expect(stopped.sides.a?.finishedFirst).toBeUndefined()
    expect(stopped.sides.b?.finishedFirst).toBeUndefined()

    // A side the background wait limit ended is complete, but it was still working.
    for (const limitedA of [false, true]) {
      const limited = computeBattleMetrics({
        ...base,
        turn: turnFor("a"),
        runs: [
          { ...runFor("a"), completedAt: new Date(1000), ...(limitedA ? { backgroundStopped: true } : {}) } as RunDocument,
          { ...runFor("b"), completedAt: new Date(2000), backgroundStopped: true } as RunDocument,
        ],
      })
      expect(limited.sides.a?.finishedFirst).toBeUndefined()
      expect(limited.sides.b?.finishedFirst).toBeUndefined()
      expect(limited.sides.a?.backgroundStopped).toBe(limitedA ? true : undefined)
      expect(limited.sides.b?.backgroundStopped).toBe(true)
    }
  })

  test("reads the summary and the block count from the same transcript", () => {
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [runFor("a"), runFor("b")],
      generations: [],
      reviewEvents: [],
      transcripts: {
        a: [
          {
            messages: [
              { info: { id: "m1", role: "assistant" }, parts: [{ type: "text", text: "Reading the file." }] },
              { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "Renamed the handler." }] },
            ],
          },
        ],
      },
      computedAt: new Date(0),
    })
    expect(battle.sides.a?.textMessageCount).toBe(2)
    expect(battle.sides.a?.summaryWordCount).toBe(3)
    // Absent rather than zero: B's transcript was never read, so nothing is known.
    expect(battle.sides.b?.textMessageCount).toBeUndefined()
  })

  test("is one document per battle, with the turn described once", () => {
    const battle = battleFor("a")
    expect(battle._id).toBe("turn")
    expect(Object.keys(battle.sides).sort()).toEqual(["a", "b"])
    // Everything outside `sides` belongs to the turn, so nothing that varies by
    // contestant may sit at the top level.
    expect(battle).not.toHaveProperty("side")
    expect(battle).not.toHaveProperty("model")
    expect(battle).not.toHaveProperty("won")
  })

  test("omits a side that never ran rather than inventing one", () => {
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [runFor("a")],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.sides.a).toBeDefined()
    expect(battle.sides.b).toBeUndefined()
    // A race nobody finished is not a race won.
    expect(battle.sides.a?.finishedFirst).toBeUndefined()
  })

  test("leaves the model out of a battle that was never revealed, not an assignment ID", () => {
    const turn = turnFor("a")
    // A discard before either side showed output records no models on the placement.
    turn.placement.a = {
      assignmentID: "aa4ac6b3-d1b8-4f00-8000-000000000000",
      requestedReasoning: {},
      enforcedReasoning: {},
    }
    turn.placement.b = {
      assignmentID: "bb4ac6b3-d1b8-4f00-8000-000000000000",
      requestedReasoning: {},
      enforcedReasoning: {},
    }
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn,
      runs: [runFor("a"), runFor("b")],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.modelPair).toEqual([])
    expect(battle.sides.a).not.toHaveProperty("model")
    expect(battle.sides.b).not.toHaveProperty("model")
    expect(battleFor("a").sides.a?.model).toBe("Contestant")
  })

  test("counts retried attempts and refused responses, and times the first token from a real one", () => {
    const a = { ...runFor("a"), telemetryVersion: 1 }
    a.retries = [1, 2].map((attemptIndex) => ({
      requestID: "request",
      generationID: `gen-${attemptIndex}`,
      retryParentID: `gen-${attemptIndex - 1}`,
      attemptIndex,
      observedAt: new Date(attemptIndex),
    }))
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [a, { ...runFor("b"), telemetryVersion: 1 }],
      generations: [
        generationFor("gen-0", 0, 5, 500),
        generationFor("gen-1", 100, 104, 500),
        generationFor("gen-2", 200, 1200, 200),
      ],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.sides.a).toMatchObject({ retries: 2, providerErrors: 2, llmCalls: 3, ttftMs: 1000 })
    expect(battle.sides.b).toMatchObject({ retries: 0, providerErrors: 0, llmCalls: 0 })
  })

  test("rebuilds an old row: refusals count, the unknown retry count stays out", () => {
    // Before the fix a refused attempt was saved as completed (no `error`) and every attempt had its
    // own request ID, so `run.retries` is empty whatever happened.
    const legacy = (id: string, startedAt: number, status: number) => {
      const { error: _error, ...generation } = generationFor(id, startedAt, startedAt + 5, status)
      return generation as GenerationDocument
    }
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [runFor("a"), runFor("b")],
      generations: [legacy("gen-0", 0, 500), legacy("gen-1", 100, 500), legacy("gen-2", 200, 200)],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.sides.a).toMatchObject({ providerErrors: 2, llmCalls: 3 })
    // Without request kinds the title request cannot be told from the contestant's first step.
    expect(battle.sides.a).not.toHaveProperty("ttftMs")
    expect(battle.sides.a).not.toHaveProperty("retries")
    expect(battle.sides.b).not.toHaveProperty("retries")
  })

  test("reports a run's duration only once it leaves out the time it waited for the user", () => {
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [
        { ...runFor("a"), telemetryVersion: 2 },
        { ...runFor("b"), telemetryVersion: 1 },
      ],
      generations: [],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.sides.a?.durationMs).toBe(1000)
    // An older run counted its waits for an answer or a permission as worked.
    expect(battle.sides.b).not.toHaveProperty("durationMs")
  })

  test("does not count a wait on the user's network as a provider error", () => {
    const offline = { ...generationFor("gen-0", 0, 5, 503), wait: "network" as const }
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [{ ...runFor("a"), telemetryVersion: 1 }, runFor("b")],
      generations: [offline, generationFor("gen-1", 100, 104, 500), generationFor("gen-2", 200, 1200, 200)],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.sides.a).toMatchObject({ providerErrors: 1, retries: 0, llmCalls: 3, ttftMs: 1000 })
  })

  test("times the first token of the contestant's first step, not the title request before it", () => {
    const title = { ...generationFor("gen-0", 0, 300, 200), requestKind: "utility" as const }
    const child = { ...generationFor("gen-2", 50, 60, 200), sessionID: "ses-child" }
    const battle = computeBattleMetrics({
      chat: { _id: "chat" } as ChatDocument,
      turn: turnFor("a"),
      runs: [{ ...runFor("a"), telemetryVersion: 1 }, runFor("b")],
      generations: [title, generationFor("gen-1", 10, 2010, 200), child],
      reviewEvents: [],
      transcripts: {},
      computedAt: new Date(0),
    })
    expect(battle.sides.a?.ttftMs).toBe(2000)
  })
})

function generationFor(id: string, startedAt: number, firstTokenAt: number, status: number) {
  return {
    _id: id,
    runID: "run-a",
    rootSessionID: "ses-a",
    sessionID: "ses-a",
    callIndex: Number(id.at(-1)),
    requestID: "request",
    assignmentID: "assignment",
    requestedModel: "contestant",
    requestedReasoning: {},
    enforcedReasoning: {},
    classification: "root",
    startedAt: new Date(startedAt),
    firstTokenAt: new Date(firstTokenAt),
    routing: { status, headers: {} },
    requestKind: "generation",
    ...(status >= 400 ? { error: "Arena contestant request failed" } : {}),
  } as GenerationDocument
}
