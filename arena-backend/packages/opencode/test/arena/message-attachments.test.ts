import { describe, expect, test } from "bun:test"
import { joinPrompt, replaceWords, splitMessage } from "../../src/arena/session-runtime/message-attachments"

const note = {
  type: "text" as const,
  text: "Uploaded file: a.txt\nPath: /u/a.txt",
  metadata: { arenaAttachment: { label: "a.txt", kind: "file" } },
}
const review = {
  type: "text" as const,
  text: "Line 3 is wrong",
  metadata: { arenaAttachment: { label: "Review comments", kind: "text" } },
}

describe("message attachments", () => {
  test("gives the model one text and gives the parts back from it", () => {
    const prompt = joinPrompt(undefined, [{ type: "text", text: "Fix it" }, note, review])
    expect(prompt.text).toBe(`Fix it\n\n${note.text}\n\n${review.text}`)
    expect(splitMessage(prompt.text, prompt.metadata)).toEqual({
      words: "Fix it",
      attachments: [
        { text: note.text, metadata: note.metadata },
        { text: review.text, metadata: review.metadata },
      ],
    })
  })

  test("leaves a message without attachments as it is", () => {
    expect(joinPrompt("Hello", [{ type: "text", text: "there" }])).toEqual({ text: "Hello\n\nthere", metadata: {} })
    expect(splitMessage("Hello", undefined)).toEqual({ words: "Hello", attachments: [] })
  })

  test("keeps the attachments of a message whose words are rewritten", () => {
    const prompt = joinPrompt("Look at /old/path", [note, review])
    const changed = replaceWords(prompt.text, prompt.metadata, "Look at /a/longer/path")
    expect(splitMessage(changed.text, changed.metadata)).toEqual({
      words: "Look at /a/longer/path",
      attachments: splitMessage(prompt.text, prompt.metadata).attachments,
    })
  })

  test("shows the whole text when the ranges do not fit it", () => {
    const { metadata } = joinPrompt("Long enough words", [note])
    expect(splitMessage("short", metadata)).toEqual({ words: "short", attachments: [] })
  })
})
