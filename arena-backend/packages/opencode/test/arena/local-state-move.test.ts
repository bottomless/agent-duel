import { describe, expect, test } from "bun:test"
import { battleDetail, blockedDetail, chatLabel, keptDetail, postponedDetail } from "../../src/arena/local-state-move"
import { LocalStateMovingError } from "../../src/arena/service"

describe("a send refused while a checkout's .agent-duel waits to move out of OneDrive", () => {
  test("names the chat whose battle waits for a vote, and what frees it", () => {
    const error = new LocalStateMovingError(
      "a chat is battle_active (awaiting_vote)",
      battleDetail(chatLabel("Fix the login page"), "awaiting_vote"),
    )
    expect(error.message).toBe(
      "Agent Duel can't start a battle until it moves this project's .agent-duel folder out of OneDrive. " +
        'A battle in the chat where you sent "Fix the login page" is waiting for your vote. ' +
        "Vote in that chat or archive it, then send again.",
    )
  })

  test("tells a battle that waits for the person from one that still runs", () => {
    expect(battleDetail("another chat", "awaiting_stop_resolution")).toStartWith(
      "A battle in another chat is waiting for you.",
    )
    expect(battleDetail("another chat", "application_failed")).toStartWith(
      "A battle in another chat is waiting for you.",
    )
    expect(battleDetail("another chat", "running")).toBe(
      "A battle in another chat is still running. Send again once it finishes.",
    )
    expect(battleDetail("another chat", undefined)).toBe(
      "A battle in another chat is still running. Send again once it finishes.",
    )
  })

  test("says what frees each kept chat, as a sentence", () => {
    const label = chatLabel("A")
    expect(keptDetail(label, "a terminal is open in one of its worktrees")).toBe(
      'A terminal is open in a battle worktree of the chat where you sent "A". Close it and send again.',
    )
    expect(keptDetail(label, "the retained winner has changes its result does not hold")).toContain(
      "Send your next battle from that chat, or archive it",
    )
    expect(keptDetail(label, "the app shows the chat")).toBe(
      'The chat where you sent "A" is open in the app. Close it and send again.',
    )
    expect(keptDetail("another chat", "a reason added later")).toBe(
      "Another chat is still busy. Send again in a few minutes.",
    )
  })

  test("quotes the first line of the prompt, cut short", () => {
    expect(chatLabel("\n  Fix the   login page\nthen run the tests")).toBe(
      'the chat where you sent "Fix the login page"',
    )
    expect(chatLabel(`${"a".repeat(60)}b`)).toBe(`the chat where you sent "${"a".repeat(60)}…"`)
    expect(chatLabel(undefined)).toBe("another chat")
    expect(chatLabel("  \n ")).toBe("another chat")
  })

  test("names a blocked chat's reason", () => {
    expect(blockedDetail(chatLabel("A"), "The trunk worktree is unavailable.")).toBe(
      'The chat where you sent "A" is blocked: The trunk worktree is unavailable. Fix it or archive that chat, then send again.',
    )
    expect(blockedDetail("another chat", undefined)).toBe(
      "Another chat is blocked. Fix it or archive that chat, then send again.",
    )
  })

  test("keeps the OneDrive and retry wording for a postponed move", () => {
    expect(new LocalStateMovingError("OneDrive is still syncing changes in it").message).toEndWith(
      "OneDrive is still syncing that folder. Send again in a minute or two.",
    )
    expect(postponedDetail("EBUSY: resource busy or locked")).toBe(
      "The move failed, and Agent Duel tries it again every few minutes. Send again later.",
    )
  })
})
