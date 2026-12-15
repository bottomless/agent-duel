// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { StreamItem, ToolCallItem } from "@/types/stream";
import { useArenaChatOrderForTest } from "./view";

function user(id: string): StreamItem {
  return { id, kind: "user_message", text: id, timestamp: new Date(0) };
}
function thought(id: string): StreamItem {
  return { id, kind: "thought", text: id, status: "ready", timestamp: new Date(0) };
}
function call(id: string, detail: ToolCallDetail = { type: "shell", command: id }): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: new Date(0),
    payload: {
      source: "agent",
      data: {
        provider: "opencode",
        callId: id,
        name: detail.type,
        status: "completed",
        error: null,
        detail,
      },
    },
  };
}
function text(id: string): StreamItem {
  return { id, kind: "assistant_message", text: id, timestamp: new Date(0) };
}
const ids = (items: StreamItem[] | undefined) => items?.map((item) => item.id);

describe("useArenaChatOrder settled tail", () => {
  it("keeps the settled tail array stable while the head streams", () => {
    // The tail's last turn has leading work with no text yet, so the head's text plus a
    // following call pulls that work beneath the text: the settled tail is everything
    // before the pending work (chat-order.test.ts "orderArenaChatHead").
    const tail = [user("u1"), call("read"), thought("r1"), call("ls")];
    const { result, rerender } = renderHook(
      ({ head }: { head: StreamItem[] }) => useArenaChatOrderForTest(true, tail, head, true),
      { initialProps: { head: [text("t1"), call("edit")] } },
    );
    const firstTail = result.current.tail;
    expect(ids(firstTail)).toEqual(["u1"]);
    expect(ids(result.current.head)).toEqual(["t1", "read", "r1", "ls", "edit"]);

    // Head ticks that do not change the split must not rebuild the settled tail array.
    rerender({ head: [text("t1"), call("edit"), thought("r2")] });
    expect(result.current.tail).toBe(firstTail);

    rerender({ head: [text("t1"), call("edit"), thought("r2"), text("t2")] });
    expect(result.current.tail).toBe(firstTail);
  });
});
