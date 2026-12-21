import { describe, expect, it } from "vitest";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import {
  arenaQueuedSteerAttachments,
  arenaQueuedSteerDelivery,
  arenaQueuedSteering,
  arenaSendNowHint,
  arenaToolOutput,
  queuedArenaSteerDraftAttachments,
} from "./steering";

function running(): ArenaRun {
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
    startedAt: "2026-10-05T12:00:00Z",
    promptMessageID: "prompt",
    queuedMessageIDs: ["steer"],
    messages: [
      { id: "prompt", role: "user" },
      { id: "working", role: "assistant", parentID: "prompt" },
      { id: "steer", role: "user" },
    ],
    parts: {
      working: [
        {
          id: "tool",
          type: "tool",
          tool: "bash",
          state: {
            status: "running",
            input: { command: "sleep 60", description: "Wait for the preview" },
            metadata: { output: "Starting preview…" },
            time: { start: 1000 },
          },
        },
      ],
      steer: [{ type: "text", text: "Can I see the preview?" }],
    },
  };
}

describe("queued Arena steering", () => {
  it("keeps a steer pending while an earlier command runs", () => {
    const run = running();
    expect(arenaQueuedSteering(run)).toEqual([
      { id: "steer", text: "Can I see the preview?", images: [], attachments: [] },
    ]);
  });

  it("queues a steer that carries only an image, and keeps a file's text out of the message", () => {
    const run = running();
    run.messages?.push({ id: "image-only", role: "user" }, { id: "with-file", role: "user" });
    run.queuedMessageIDs = ["steer", "image-only", "with-file"];
    run.parts = {
      ...run.parts,
      "image-only": [{ type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" }],
      "with-file": [
        { type: "text", text: "Use this config." },
        {
          type: "text",
          text: "SECRET_FILE_CONTENTS",
          metadata: { arenaAttachment: { label: "notes.md", kind: "file" } },
        },
      ],
    };
    const queued = arenaQueuedSteering(run);
    expect(queued.map((message) => message.id)).toEqual(["steer", "image-only", "with-file"]);
    expect(queued[1]?.text).toBe("");
    expect(arenaQueuedSteerAttachments(queued[1]!)).toBe("1 image");
    expect(queued[2]?.text).toBe("Use this config.");
    expect(arenaQueuedSteerAttachments(queued[2]!)).toBe("notes.md");
    expect(JSON.stringify(queued)).not.toContain("SECRET_FILE_CONTENTS");
  });

  // Production #10: the runner had taken the steer, the model had not answered it yet, and the
  // queue still offered to delete it.
  it("lets a steer leave the queue once the engine delivers it, before any answer names it", () => {
    const run = running();
    run.messages?.push({ id: "steer-2", role: "user" });
    run.parts = { ...run.parts, "steer-2": [{ type: "text", text: "Use port 3000." }] };
    run.queuedMessageIDs = ["steer", "steer-2"];
    expect(arenaQueuedSteering(run).map((message) => message.id)).toEqual(["steer", "steer-2"]);
    run.queuedMessageIDs = [];
    expect(arenaQueuedSteering(run)).toEqual([]);
  });

  it("ignores a subagent's task prompt", () => {
    const run = running();
    run.messages?.push({ id: "child-prompt", role: "user", sessionID: "child" });
    run.parts = { ...run.parts, "child-prompt": [{ type: "text", text: "Find the config." }] };
    expect(arenaQueuedSteering(run).map((message) => message.id)).toEqual(["steer"]);
  });

  it("leaves ended runs with transcript history instead of a live queue", () => {
    const run = { ...running(), runState: "stopped" as const };
    expect(arenaQueuedSteering(run)).toEqual([]);
  });

  it("says the queue waits for the running command, tool, or reply", () => {
    const run = running();
    expect(arenaQueuedSteerDelivery(run)).toBe("Sends when the current command finishes");
    run.parts = {
      ...run.parts,
      working: [{ type: "tool", tool: "read", state: { status: "running", input: {} } }],
    };
    expect(arenaQueuedSteerDelivery(run)).toBe("Sends when the current tool finishes");
    run.parts = { ...run.parts, working: [{ type: "text", text: "Thinking it through" }] };
    expect(arenaQueuedSteerDelivery(run)).toBe("Sends after the current reply");
  });

  it("says Send now interrupts the running command, tool, or reply", () => {
    const run = running();
    expect(arenaSendNowHint(run)).toBe("Interrupts the current command");
    run.parts = {
      ...run.parts,
      working: [{ type: "tool", tool: "read", state: { status: "running", input: {} } }],
    };
    expect(arenaSendNowHint(run)).toBe("Interrupts the current tool");
    run.parts = { ...run.parts, working: [{ type: "text", text: "Thinking it through" }] };
    expect(arenaSendNowHint(run)).toBe("Interrupts the current reply");
  });

  // The open question is the running tool, and it finishes only once answered (#296).
  it("says a follow-up waits for the answer to an open question, and Send now withdraws it", () => {
    const run = running();
    run.parts = {
      ...run.parts,
      working: [
        {
          type: "tool",
          tool: "question",
          callID: "call_q",
          state: { status: "running", input: {} },
        },
      ],
    };
    run.questions = [
      {
        id: "que_1",
        sessionID: run.sessionID,
        tool: { messageID: "working", callID: "call_q" },
        questions: [
          {
            header: "Stack",
            question: "Which stack should I use?",
            multiple: false,
            custom: true,
            options: [{ label: "React" }, { label: "Vue" }],
          },
        ],
      },
    ];
    expect(arenaQueuedSteerDelivery(run)).toBe("Sends after you answer the question");
    expect(arenaSendNowHint(run)).toBe("Withdraws the open question");
  });

  it("prefers final output over running tool output", () => {
    expect(arenaToolOutput({ output: "done", metadata: { output: "working" } })).toBe("done");
    expect(arenaToolOutput({ status: "running", metadata: { output: "working" } })).toBe("working");
  });

  it("restores a queued steer's images to the composer and drops files it has no bytes for", () => {
    const run = running();
    run.messages?.push({ id: "image-only", role: "user" }, { id: "with-file", role: "user" });
    run.queuedMessageIDs = ["steer", "image-only", "with-file"];
    run.parts = {
      ...run.parts,
      "image-only": [{ type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" }],
      "with-file": [
        { type: "text", text: "Use this config." },
        {
          type: "text",
          text: "SECRET_FILE_CONTENTS",
          metadata: { arenaAttachment: { label: "notes.md", kind: "file" } },
        },
      ],
    };
    const [steer, imageOnly, withFile] = arenaQueuedSteering(run);
    expect(queuedArenaSteerDraftAttachments(steer!)).toEqual({ attachments: [], droppedCount: 0 });
    expect(queuedArenaSteerDraftAttachments(imageOnly!)).toEqual({
      attachments: [{ kind: "image", metadata: imageOnly!.images[0] }],
      droppedCount: 0,
    });
    expect(queuedArenaSteerDraftAttachments(withFile!)).toEqual({
      attachments: [],
      droppedCount: 1,
    });
  });
});
