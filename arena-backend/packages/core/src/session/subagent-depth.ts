export * as SubagentDepth from "./subagent-depth.js"

import { Effect } from "effect"
import { Config } from "../config.js"
import type { SessionSchema } from "./schema.js"

/** The configured limit if another generation of children would exceed it. */
export const reached = Effect.fnUntraced(function* <E>(
  parent: SessionSchema.Info,
  sessions: { readonly get: (id: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined, E> },
  config: Config.Interface,
) {
  // Agent Duel vendor patch: one level of subagents by default, as before OpenCode 2.6.0. A second level lets each
  // child start its own, so one side of a battle could run several times the sessions of the other.
  const limit = Config.latest(yield* config.entries(), "experimental")?.subagent_depth ?? 1
  let current = parent
  for (let depth = 0; depth < limit; depth++) {
    if (!current.parentID) return undefined
    const next = yield* sessions.get(current.parentID)
    if (!next) return undefined
    current = next
  }
  return limit
})
