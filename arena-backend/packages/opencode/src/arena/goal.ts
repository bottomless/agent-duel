import type { KV } from "@opencode/core/kv"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { GoalHold } from "@opencode/core/plugin/goal-hold"
import { PluginHost } from "@opencode/core/plugin/host"
import { Goal } from "@opencode/schema/goal"
import { Clock, Effect, Option, Schema } from "effect"

// A contestant's goal belongs to Arena: the goal plugin loops inside the side's run, and Arena ends
// the goal when the side settles, so nothing wakes a session that waits for a vote or was grafted.

/** Why Arena paused a goal, which a Retry of that side continues. */
export const SIDE_ENDED = "The battle side ended before the goal did"

const decode = Schema.decodeUnknownOption(Goal.State)
const key = (sessionID: string) => GoalPlugin.PREFIX + sessionID

export const read = (kv: KV.Interface, sessionID: string) =>
  PluginHost.storage(kv, GoalPlugin.Plugin.id)
    .get(key(sessionID))
    .pipe(Effect.map((value) => Option.getOrUndefined(decode(value))))

const write = Effect.fnUntraced(function* (kv: KV.Interface, sessionID: string, goal: Goal.State) {
  yield* PluginHost.storage(kv, GoalPlugin.Plugin.id).set(key(sessionID), {
    ...goal,
    updatedAt: yield* Clock.currentTimeMillis,
  })
})

/** Pause a goal that is still active, so nothing continues it, and give it back to the plugin. */
export const end = Effect.fn("ArenaGoal.end")(function* (kv: KV.Interface, sessionID: string, reason: string) {
  const goal = yield* read(kv, sessionID)
  if (goal?.status === "active") yield* write(kv, sessionID, { ...goal, status: "paused", reason })
  yield* GoalHold.release(sessionID)
})

/** Continue a goal that stopped with its side. One the reviewer or the user paused stays paused. */
export const rearm = Effect.fn("ArenaGoal.rearm")(function* (kv: KV.Interface, sessionID: string) {
  const goal = yield* read(kv, sessionID)
  if (!goal || goal.status === "complete") return
  const restarted = goal.boot !== GoalPlugin.boot()
  if (goal.status === "paused" && goal.reason !== SIDE_ENDED && !(restarted && goal.reason === RESTARTED)) return
  yield* GoalHold.hold(sessionID)
  yield* write(kv, sessionID, { ...goal, status: "active", boot: GoalPlugin.boot() })
})

/** The goal plugin's own reason for a goal that an earlier process left active. */
const RESTARTED = "The server restarted while the goal was active"

/** Undo a goal whose message the model never read: `previous` is what the session had before it. */
export const restore = Effect.fn("ArenaGoal.restore")(function* (
  kv: KV.Interface,
  sessionID: string,
  goalID: string,
  previous: Goal.State | undefined,
) {
  const goal = yield* read(kv, sessionID)
  if (goal?.id !== goalID) return
  if (previous) return yield* write(kv, sessionID, previous)
  yield* PluginHost.storage(kv, GoalPlugin.Plugin.id).remove(key(sessionID))
})

export * as ArenaGoal from "./goal"
