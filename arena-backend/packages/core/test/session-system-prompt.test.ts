import { expect, test } from "bun:test"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

test("renders the default system prompt instructions", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell"])
  expect(prompt).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(prompt).toContain("Use the edit tool for targeted changes to existing text files")
  expect(prompt).not.toContain("use the `question` tool")
})

// Agent Duel vendor patch: the question-tool line is left out (see session/system-prompt.ts).
test("renders no question guidance, even when the question tool is available", () => {
  const withQuestion = SessionSystemPrompt.make(["execute", "question"])
  expect(withQuestion).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(withQuestion).not.toContain("use the `question` tool")
  expect(withQuestion).not.toContain("at the end of a turn")

  const withoutQuestion = SessionSystemPrompt.make(["execute", "subagent"])
  expect(withoutQuestion).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(withoutQuestion).not.toContain("use the `question` tool")
})
