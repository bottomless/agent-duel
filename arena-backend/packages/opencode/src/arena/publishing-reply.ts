import type { ArenaTranscript, ArenaTranscriptEntry } from "./session-runtime/schema"

export const blockedPushAndPr = "Both `git push` and opening a new pull request were blocked."

const pushRefusal =
  /^Remote writes are disabled during a battle\.(?: Arena recorded this attempt\.)? Do not retry this push\./m
const prRefusal = /^Pull request creation is disabled during a battle\. Do not retry this request\./m

export function settledPublishingParts(answer: ArenaTranscriptEntry, transcript: ArenaTranscript) {
  if (answer.info.role !== "assistant" || answer.info.error || answer.info.finish !== "stop") return answer.parts
  const finalText = answer.parts.findLast((part) => part.type === "text" && !part.synthetic && !part.ignored)
  if (!finalText) return answer.parts

  let push = false
  let pr = false
  for (let i = transcript.length - 1; i >= 0; i--) {
    const message = transcript[i]!
    if (message.info.role === "user") break
    for (const part of message.parts) {
      if (part.type !== "tool") continue
      if (part.state.status !== "error" && part.state.status !== "completed") continue
      const output = part.state.status === "error" ? part.state.error : part.state.output
      if (part.tool === "shell") push ||= pushRefusal.test(output)
      if (part.tool === "shell" || /(?:^|[./:_-])create_pull_request$/i.test(part.tool)) pr ||= prRefusal.test(output)
    }
    if (push && pr) break
  }
  if (!push || !pr) return answer.parts
  return answer.parts.map((part) => {
    if (part.type !== "text" || part.synthetic || part.ignored) return part
    const text = part === finalText ? blockedPushAndPr : ""
    return text === part.text ? part : { ...part, text }
  })
}
