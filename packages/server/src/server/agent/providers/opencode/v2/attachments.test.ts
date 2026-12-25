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
        { label: "Earlier chat", kind: "text", text: "User: hi" },
        {
          label: "notes.txt",
          kind: "file",
          // Read from the text, so a message stored before this was shown gives its file back too.
          upload: {
            id: upload.id,
            path: upload.path,
            mimeType: upload.mimeType,
            size: upload.size,
          },
        },
      ],
    });
    expect(JSON.stringify(input.attachments)).not.toContain(upload.path);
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
    const note =
      "Uploaded file: a.txt\nPath: /uploads/upload_2/a.txt\nMIME: text/plain\nSize: 3 bytes";
    expect(
      readMessage(`Fix it\n\n${note}`, {
        arenaAttachments: {
          words: { start: 0, end: 6 },
          items: [{ start: 8, end: 8 + note.length, tag: { label: "a.txt", kind: "file" } }],
        },
      }),
    ).toEqual({
      text: "Fix it",
      labeledAttachments: [
        {
          label: "a.txt",
          kind: "file",
          upload: {
            id: "upload_2",
            path: "/uploads/upload_2/a.txt",
            mimeType: "text/plain",
            size: 3,
          },
        },
      ],
    });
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
