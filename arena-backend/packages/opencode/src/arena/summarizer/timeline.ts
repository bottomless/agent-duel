import { ArenaPrivacy } from "../privacy"
import { readRecord, publicPart } from "../live"

/** Keep full tool evidence on disk; the window's abbreviated previews are insufficient for investigation. */
export function timeline(messages: readonly unknown[]) {
  return JSON.stringify(
    messages.flatMap((value) => {
      const message = readRecord(value)
      const info = readRecord(message?.info)
      if (!info || !Array.isArray(message?.parts)) return []
      if (info.role !== "user" && info.role !== "assistant") return []
      const parts = message.parts.flatMap((value: unknown) => {
        const original = readRecord(value)
        if (!original || original.type === "reasoning" || original.type === "thought") return []
        const safe = readRecord(ArenaPrivacy.event({ type: "message.part.updated", properties: { part: original } }))
        const part = readRecord(publicPart(readRecord(safe?.properties)?.part))
        return part ? [part] : []
      })
      return [{ id: info.id, sessionID: info.sessionID, role: info.role, time: info.time, parts }]
    }),
    null,
    2,
  )
}
