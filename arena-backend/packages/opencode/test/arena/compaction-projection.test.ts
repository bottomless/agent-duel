import { describe, expect, test } from "bun:test"
import { DateTime } from "effect"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { comparisonTimeline, showedOutput } from "@/arena/comparison-timeline"
import { failedAnswer, project } from "@/arena/session-runtime/projection"

const at = DateTime.makeUnsafe(1_700_000_000_000)
const sessionID = Session.ID.make("ses_compaction_projection")
const prompt: SessionMessage.Info = {
  id: SessionMessage.ID.make("msg_100_prompt"),
  type: "user",
  text: "Fix the parser",
  time: { created: at },
}

const compaction = (
  status: "running" | "completed" | "failed",
  id = SessionMessage.ID.make("msg_200_compaction"),
): SessionMessage.Info => {
  if (status === "failed")
    return {
      id,
      type: "compaction",
      status,
      reason: "auto",
      error: { type: "compaction.empty-summary", message: "The summary was empty" },
      time: { created: at },
    }
  return {
    id,
    type: "compaction",
    status,
    reason: "auto",
    summary: "\n## Objective\n- Fix the parser\n",
    time: { created: at },
  }
}

describe("Arena compaction projection", () => {
  test("a finished compaction becomes its request row and the summary the side continued from", () => {
    const [, request, summary] = project([prompt, compaction("completed")], sessionID)

    expect(request?.info).toMatchObject({ id: "msg_200_compaction", role: "user" })
    expect(request?.parts).toMatchObject([{ type: "compaction", auto: true, messageID: "msg_200_compaction" }])
    expect(summary?.info).toMatchObject({
      id: "msg_200_compaction_summary",
      role: "assistant",
      parentID: "msg_200_compaction",
      summary: true,
      agent: "compaction",
      mode: "compaction",
      time: { completed: 1_700_000_000_000 },
    })
    expect(summary?.parts).toMatchObject([{ type: "text", text: "## Objective\n- Fix the parser" }])
  })

  test("a running compaction has no completed time and a failed one carries its error and no text", () => {
    const [, , running] = project([prompt, compaction("running")], sessionID)
    expect(running?.info.role).toBe("assistant")
    expect(running?.info.role === "assistant" ? running.info.time.completed : 0).toBeUndefined()

    const [, , failed] = project([prompt, compaction("failed")], sessionID)
    expect(failed?.info).toMatchObject({ summary: true, error: { name: "APIError" } })
    expect(failed?.parts).toEqual([])
  })

  test("keeps the summary out of what the judge reads and out of what the side showed", () => {
    const projected = project([prompt, compaction("completed")], sessionID)

    expect(comparisonTimeline(projected, "msg_100_prompt", new Set())).toBe("[]")
    expect(showedOutput(projected, "msg_100_prompt")).toBe(false)
  })

  test("a run that failed on its summary settles on its prompt, not on the compaction rows", () => {
    const projected = project([prompt, compaction("failed")], sessionID)
    const failed = failedAnswer(
      projected,
      { type: "compaction.empty-summary", message: "The summary was empty" },
      { started: 0, now: 5 },
    )

    expect(failed?.info).toMatchObject({ role: "assistant", parentID: "msg_100_prompt", time: { completed: 5 } })
  })
})
