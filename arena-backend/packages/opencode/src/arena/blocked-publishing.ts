import type { ArenaTranscript } from "./session-runtime/schema"

export type BlockedPublishing = "push" | "pull_request" | "both"

const pushRefusal = /^Remote writes are disabled during a battle\.(?: Arena recorded this attempt\.)? Do not retry this push\./m
const prRefusal = /^Pull request creation is disabled during a battle\. Do not retry this request\./m

/** Observe the tool results without changing the messages that the user and model share. */
export function blockedPublishing(
  messages: ArenaTranscript,
  startedAt: number,
  previous?: BlockedPublishing,
): BlockedPublishing | undefined {
  if (previous === "both") return previous
  let push = previous === "push"
  let pr = previous === "pull_request"
  for (const { info, parts } of messages) {
    if (info.role !== "assistant" || info.time.created < startedAt) continue
    for (const part of parts) {
      if (part.type !== "tool" || (part.state.status !== "completed" && part.state.status !== "error")) continue
      const output = part.state.status === "error" ? part.state.error : part.state.output
      if (part.tool === "shell") push ||= pushRefusal.test(output)
      if (part.tool === "shell" || /(?:^|[./:_-])create_pull_request$/i.test(part.tool)) pr ||= prRefusal.test(output)
      if (push && pr) return "both"
    }
  }
  if (push) return "push"
  if (pr) return "pull_request"
}
