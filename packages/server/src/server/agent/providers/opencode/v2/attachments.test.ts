import { describe, expect, test } from "vitest";
import { attachmentMetadata, buildPromptInput, readMessage, withoutPrefix } from "./attachments.js";

const upload = {
  type: "uploaded_file" as const,
  id: "upload_1",
  fileName: "notes.txt",
  mimeType: "text/plain",
  size: 5,
  path: "/uploads/upload_1/notes.txt",
};
const history = {
  type: "text" as const,
  mimeType: "text/plain" as const,
  title: "Earlier chat",
  text: "User: hi",
};

describe("OpenCode message attachments", () => {
  test("stores the attachments' text for the model and reads back only the user's words", () => {
    const input = buildPromptInput([history, { type: "text", text: "Read it" }, upload]);
    expect(input.text).toBe(
      "User: hi\nRead it\nUploaded file: notes.txt\nPath: /uploads/upload_1/notes.txt\nMIME: text/plain\nSize: 5 bytes",
    );
    expect(readMessage(input.text, attachmentMetadata(input.attachments))).toEqual({
      text: "Read it",
      labeledAttachments: [
        { label: "Earlier chat", kind: "text" },
        { label: "notes.txt", kind: "file" },
      ],
    });
  });

  test("follows the text when a skill command is cut from its front", () => {
    const input = buildPromptInput([{ type: "text", text: "/review the code" }, upload]);
    const cut = "/review ".length;
    expect(
      readMessage(input.text.slice(cut), attachmentMetadata(withoutPrefix(input.attachments, cut))),
    ).toMatchObject({ text: "the code", labeledAttachments: [{ label: "notes.txt" }] });
  });

  test("leaves a plain message as it is", () => {
    expect(buildPromptInput("Hello")).toEqual({ text: "Hello", files: [] });
    expect(readMessage("Hello", { paseoClientMessageId: "one" })).toEqual({ text: "Hello" });
  });

  // Written by the Arena engine (arena-backend's session-runtime/message-attachments.ts).
  test("reads the shape the Arena engine writes for a battle message", () => {
    expect(
      readMessage("Fix it\n\nUploaded file: a.txt", {
        arenaAttachments: {
          words: { start: 0, end: 6 },
          items: [{ start: 8, end: 28, tag: { label: "a.txt", kind: "file" } }],
        },
      }),
    ).toEqual({ text: "Fix it", labeledAttachments: [{ label: "a.txt", kind: "file" }] });
  });

  test("leaves out the instructions a command sent after the user's words", () => {
    expect(
      readMessage("/review main\n\nYou are a code reviewer.", {
        arenaAttachments: {
          words: { start: 0, end: 12 },
          items: [{ start: 14, end: 38, tag: { label: "/review", kind: "command" } }],
        },
      }),
    ).toEqual({ text: "/review main" });
  });
});
