// Battles that meet a full disk, through the real routes and a stubbed OpenRouter.
import { afterEach, expect, spyOn, test } from "bun:test"
import { ArenaDiskSpace } from "@/arena/disk-space"
import { arenaRequest, json, type PublicSnapshot, waitForTurn } from "./harness"
import { cleanup, headers, setup, start } from "./storage-harness"

afterEach(cleanup)

const diskFull = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })

/** Fail a store write with a full disk for `count` calls once `armed` is set, then let it through. */
function failWrites<T extends object, K extends keyof T>(
  target: T,
  method: K,
  count: number,
  matches: (...args: unknown[]) => boolean = () => true,
) {
  const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target)
  const state = { armed: false, failed: 0 }
  ;(target as Record<K, unknown>)[method] = async (...args: unknown[]) => {
    if (state.armed && state.failed < count && matches(...args)) {
      state.failed++
      throw diskFull()
    }
    return original(...args)
  }
  return state
}

test("a disk that fills during worktree preparation records an actionable start failure", async () => {
  const { root, store, router, chatID } = await setup()
  try {
    const transition = store.transitionTurn.bind(store)
    store.transitionTurn = async (id, state, at) => {
      if (state === "worktrees_ready") throw new Error("fatal: Unable to create 'HEAD.lock': No space left on device")
      return transition(id, state, at)
    }
    const turnID = await start(store, root, chatID)
    const turn = await waitForTurn(store, turnID, "discarded")
    expect(turn.resolution).toMatchObject({ kind: "aborted", reason: "arena_low_disk_space" })
    expect((await store.runsForTurn(turnID)).map((run) => run.error)).toEqual([
      "The disk filled up while preparing the battle. Free some space and try again.",
      "The disk filled up while preparing the battle. Free some space and try again.",
    ])
  } finally {
    router.restore()
  }
}, 180_000)

test("a side whose save meets a full disk waits, says so, and is saved once there is room", async () => {
  const { root, store, router, chatID, sessionID } = await setup()
  try {
    // What saving a side writes: its transcript archive and its patch.
    const artifacts = failWrites(store, "storeArtifact", 6, (input) =>
      ["transcript", "patch"].includes((input as { kind?: string }).kind ?? ""),
    )
    const seen: Array<Date | null | undefined> = []
    const updateTurn = store.updateTurn.bind(store)
    store.updateTurn = async (id, patch) => {
      if ("waitingForDiskSince" in patch) seen.push(patch.waitingForDiskSince)
      return updateTurn(id, patch)
    }
    const turnID = await start(store, root, chatID)
    artifacts.armed = true
    await waitForTurn(store, turnID, "awaiting_vote")
    expect(artifacts.failed).toBe(6)
    expect(seen[0]).toBeInstanceOf(Date)
    expect(seen.at(-1)).toBeNull()
    const runs = await store.runsForTurn(turnID)
    expect(runs.map((run) => [run.runState, run.selectable, run.error ?? null])).toEqual([
      ["complete", true, null],
      ["complete", true, null],
    ])
    expect((await store.turn(turnID))?.waitingForDiskSince).toBeNull()
    await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
      () => undefined,
    )
  } finally {
    router.restore()
  }
}, 180_000)

test("event writes a full disk refused leave a gap, and the battle still reaches its vote", async () => {
  const { root, store, router, chatID, sessionID } = await setup()
  try {
    const events = failWrites(store, "saveEvent", 25)
    const turnID = await start(store, root, chatID)
    events.armed = true
    await waitForTurn(store, turnID, "awaiting_vote")
    expect(events.failed).toBe(25)
    const gaps = await store.events.find({ turnID, type: "arena.persistence.gap" }).toArray()
    expect(gaps.length).toBeGreaterThan(0)
    expect((await store.runsForTurn(turnID)).every((run) => run.selectable)).toBe(true)
    await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
      () => undefined,
    )
  } finally {
    router.restore()
  }
}, 180_000)

test("a battle the disk is short for starts anyway and says how much it needs", async () => {
  const { root, store, router, chatID, sessionID } = await setup()
  try {
    // More headroom than any disk has: the check releases what it can, then warns.
    process.env.OPENCODE_ARENA_DISK_HEADROOM_BYTES = String(1e18)
    const turnID = await start(store, root, chatID)
    await waitForTurn(store, turnID, "awaiting_vote")
    const warning = (await store.turn(turnID))?.lowDiskSpace
    expect(warning?.neededBytes).toBeGreaterThan(1e18 - 1)
    expect(warning?.freeBytes).toBeGreaterThan(0)
    const snapshot = await json<PublicSnapshot>(
      await arenaRequest(`/arena/chats/${chatID}`, { headers: headers(root) }),
    )
    expect((snapshot.turn as { lowDiskSpace?: unknown }).lowDiskSpace).toEqual(warning)
    await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
      () => undefined,
    )
  } finally {
    router.restore()
  }
}, 180_000)

test("a critically low drive refuses a new battle and the same chat can retry after space returns", async () => {
  const { root, store, router, chatID, sessionID } = await setup()
  const probe = spyOn(ArenaDiskSpace, "criticalVolume").mockResolvedValue("project")
  try {
    await expect(start(store, root, chatID)).rejects.toThrow("The project drive needs at least 512 MiB free")
    expect(await store.turnsForChat(chatID)).toEqual([])
    expect((await store.chat(chatID))?.status).toBe("ready")
    probe.mockResolvedValue(undefined)
    const turnID = await start(store, root, chatID)
    await waitForTurn(store, turnID, "awaiting_vote")
    await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) })
  } finally {
    probe.mockRestore()
    router.restore()
  }
}, 180_000)
