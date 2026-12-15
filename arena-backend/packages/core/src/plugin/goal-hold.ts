export * as GoalHold from "./goal-hold.js"

import { Effect } from "effect"

// Agent Duel vendor patch: Arena owns a contestant's goal. Send now interrupts a run that goes straight on, and Retry
// continues a failed one, so neither may pause the goal. Arena ends the goal itself when the side settles.
const held = new Set<string>()

/** Interrupts and failures of this session stop pausing its goal. */
export const hold = (sessionID: string) => Effect.sync(() => void held.add(sessionID))

export const release = (sessionID: string) => Effect.sync(() => void held.delete(sessionID))

export const isHeld = (sessionID: string) => held.has(sessionID)
