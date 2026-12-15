export * as SubagentHold from "./subagent-hold.js"

import { Effect } from "effect"
import type { SessionSchema } from "./schema.js"

// Agent Duel: whoever stops a run decides what runs next, so a child's report must not wake its
// parent after a stop, and neither must the result of a background command it started. Held sessions
// still receive both in their inbox, and the next run that the session's owner starts delivers them.
const held = new Set<SessionSchema.ID>()

/** Stops child reports and background command results from starting a run of this session. */
export const hold = (sessionID: SessionSchema.ID) => Effect.sync(() => void held.add(sessionID))

/** Lets child reports and background command results start runs of this session again. */
export const release = (sessionID: SessionSchema.ID) => Effect.sync(() => void held.delete(sessionID))

export const isHeld = (sessionID: SessionSchema.ID) => held.has(sessionID)
