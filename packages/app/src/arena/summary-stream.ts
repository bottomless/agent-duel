import type { ArenaSummaryConversation } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { StreamItem } from "@/types/stream";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import { deriveArenaToolCallDetail, normalizeArenaToolCallStatus } from "./tool-call-detail";

type SummaryTool = Extract<
  ArenaSummaryConversation["messages"][number]["parts"][number],
  { type: "tool" }
>;

export function summaryTurnPresentation(
  conversation: ArenaSummaryConversation | null | undefined,
  submission: { id: string; createdAt: number } | null,
  stopping: boolean,
): TurnPresentation {
  const prompt = conversation?.messages.findLast((message) => message.role === "user");
  // Sending starts the worker before the new user message reaches the saved timeline.
  const latest =
    submission && submission.createdAt > (prompt?.createdAt ?? 0) ? submission : prompt;
  return {
    isActive: conversation?.state === "running",
    isCancelling: stopping,
    startedAt: latest ? new Date(latest.createdAt) : null,
    turnId: latest?.id ?? null,
  };
}

function toolDetail(tool: SummaryTool): ToolCallDetail {
  const detail = deriveArenaToolCallDetail(tool.name, tool.input, tool.output);
  if (detail) return detail;
  if (
    (tool.name === "glob" || tool.name === "grep") &&
    typeof tool.input === "object" &&
    tool.input !== null &&
    "pattern" in tool.input &&
    typeof tool.input.pattern === "string"
  ) {
    return { type: "search", query: tool.input.pattern, toolName: tool.name, content: tool.output };
  }
  return { type: "unknown", input: tool.input, output: tool.output };
}

export function summaryStreamItems(
  conversation: ArenaSummaryConversation | null | undefined,
): StreamItem[] {
  const items: StreamItem[] = [];
  let turnId: string | undefined;
  for (const message of conversation?.messages ?? []) {
    if (message.role === "user") turnId = message.id;
    message.parts.forEach((part, index) => {
      if (part.type === "text") {
        if (!part.text) return;
        items.push({
          kind: message.role === "user" ? "user_message" : "assistant_message",
          id: `${message.id}:${index}`,
          messageId: message.id,
          turnId,
          text: part.text,
          timestamp: new Date(message.createdAt),
        });
      } else {
        items.push({
          kind: "tool_call",
          id: `${message.id}:${part.id}`,
          turnId,
          timestamp: new Date(part.createdAt),
          payload: {
            source: "agent",
            data: {
              provider: "opencode",
              callId: part.id,
              name: part.name,
              status: normalizeArenaToolCallStatus(part.status, part.error, part.output),
              error: part.error,
              detail: toolDetail(part),
            },
          },
        });
      }
    });
  }
  return items;
}
