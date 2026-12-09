import { createHash } from "node:crypto"

/** Notes for a contestant that goes on after the engine cut it off. History leaves them out. */
export const BATTLE_RESUME_MESSAGE_PREFIX = "msg_arena_resume_"

function note(parts: readonly unknown[], text: string) {
  const identity = createHash("sha256").update(JSON.stringify(parts)).digest("hex")
  return { id: `${BATTLE_RESUME_MESSAGE_PREFIX}${identity}`, text }
}

export function battleResumeInput(sessionID: string, battleID: string) {
  return note([sessionID, battleID], "The engine restarted. Check the current state before you run a step again.")
}

/** Retry after the wait limit cancelled the side's background work; `failedAt` names the failure. */
export function backgroundWaitInput(sessionID: string, failedAt: number) {
  return note(
    [sessionID, "background_wait", failedAt],
    "Your background agents and commands ran past the wait limit and were stopped. Check the current state, and start again only what is still needed.",
  )
}
