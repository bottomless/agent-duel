import { describe, expect, it } from "vitest";
import { ArenaSummaryConversationSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import { summaryStreamItems, summaryTurnPresentation } from "./summary-stream";

function conversation() {
  return ArenaSummaryConversationSchema.parse({
    id: "conversation",
    turnID: "battle",
    state: "idle",
    error: null,
    messages: [
      {
        id: "question",
        role: "user",
        createdAt: 1000,
        parts: [{ type: "text", text: "What changed?" }],
      },
      {
        id: "reply",
        role: "assistant",
        createdAt: 2000,
        parts: [
          { type: "text", text: "I will inspect both results." },
          {
            type: "tool",
            id: "read-a",
            name: "read",
            status: "completed",
            input: { path: "/snapshot/a/file.txt" },
            output: "1: hello",
            error: null,
            createdAt: 2100,
          },
          { type: "text", text: "A added a greeting." },
          {
            type: "tool",
            id: "search-b",
            name: "grep",
            status: "error",
            input: { pattern: "hello" },
            output: "",
            error: "Search failed",
            createdAt: 2200,
          },
        ],
      },
      {
        id: "follow-up",
        role: "user",
        createdAt: 3000,
        parts: [{ type: "text", text: "Check B again" }],
      },
      {
        id: "second-reply",
        role: "assistant",
        createdAt: 4000,
        parts: [
          {
            type: "tool",
            id: "read-b",
            name: "read",
            status: "running",
            input: { path: "/snapshot/b/file.txt" },
            output: "",
            error: null,
            createdAt: 4100,
          },
        ],
      },
    ],
  });
}

describe("summarizing agent timeline", () => {
  it("starts the activity timer at submission while the new prompt is still being saved", () => {
    const saved = conversation();
    saved.state = "running";
    const submission = { id: "new-request", createdAt: 10000 };
    expect(summaryTurnPresentation(saved, submission, false)).toEqual({
      isActive: true,
      isCancelling: false,
      startedAt: new Date(10000),
      turnId: "new-request",
    });
    saved.messages.push({
      id: "saved-request",
      role: "user",
      createdAt: 10001,
      parts: [{ type: "text", text: "Again" }],
    });
    expect(summaryTurnPresentation(saved, submission, true)).toEqual({
      isActive: true,
      isCancelling: true,
      startedAt: new Date(10001),
      turnId: "saved-request",
    });
    expect(summaryTurnPresentation(saved, null, false).startedAt).toEqual(new Date(10001));
  });
  it("preserves message order, turns, timestamps and expandable tool evidence", () => {
    const items = summaryStreamItems(conversation());
    expect(items.map((item) => item.kind)).toEqual([
      "user_message",
      "assistant_message",
      "tool_call",
      "assistant_message",
      "tool_call",
      "user_message",
      "tool_call",
    ]);
    expect(items.map((item) => item.turnId)).toEqual([
      "question",
      "question",
      "question",
      "question",
      "question",
      "follow-up",
      "follow-up",
    ]);
    expect(items[2]).toMatchObject({
      timestamp: new Date(2100),
      payload: {
        source: "agent",
        data: {
          provider: "opencode",
          status: "completed",
          detail: { type: "read", filePath: "/snapshot/a/file.txt", content: "hello", offset: 1 },
        },
      },
    });
    expect(items[4]).toMatchObject({
      payload: {
        data: {
          status: "failed",
          error: "Search failed",
          detail: { type: "search", query: "hello", toolName: "grep" },
        },
      },
    });
    expect(items[6]).toMatchObject({ payload: { data: { status: "running" } } });
  });

  it("keeps tool identities stable as a reply settles and supports an empty conversation", () => {
    const saved = conversation();
    const before = summaryStreamItems(saved);
    const tool = saved.messages.at(-1)?.parts[0];
    if (!tool || tool.type !== "tool") throw new Error("Missing test tool");
    tool.status = "completed";
    tool.output = "1: goodbye";
    const after = summaryStreamItems(saved);
    expect(after.map((item) => item.id)).toEqual(before.map((item) => item.id));
    expect(after.at(-1)).toMatchObject({
      payload: { data: { status: "completed", detail: { content: "goodbye" } } },
    });
    expect(summaryStreamItems(null)).toEqual([]);
  });
});
