// A pair's two worktrees copy the checkout's ignored files at different moments, so a file written
// in between leaves the sides with different content. Real routes, a stubbed OpenRouter.
import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import * as CopySnapshot from "@/arena/copy-snapshot"
import type { Store } from "@/arena/mongo"
import type { SnapshotInputs } from "@/arena/research-snapshot/inputs"
import { setSnapshotInputsForTest } from "@/arena/runtime"
import { arenaRequest, json, type PublicSnapshot, shownRevision, waitForTurn } from "./harness"
import { cleanup, headers, setup, start } from "./storage-harness"

let restore: (() => void) | undefined

afterEach(async () => {
  restore?.()
  restore = undefined
  setSnapshotInputsForTest(undefined)
  await cleanup()
})

/** Runs a step before a pair's copies, or once side A has copied and side B has not. */
function interfereWithCopies() {
  const apply = CopySnapshot.applyIgnoredResync
  let armed: { readonly when: "before" | "between"; readonly step: () => Promise<void> } | undefined
  let fired = false
  let sideA = Promise.withResolvers<void>()
  const spy = spyOn(CopySnapshot, "applyIgnoredResync").mockImplementation(async (input) => {
    // The first battle also copies into a spare worktree, which belongs to no pair yet.
    const side = /^generation-.*-([ab])$/.exec(path.basename(input.targetRoot))?.[1]
    if (!armed || !side) return apply(input)
    if (side === "b") {
      await sideA.promise
      armed = undefined
      return apply(input)
    }
    const { when, step } = armed
    fired = true
    try {
      if (when === "before") await step()
      const result = await apply(input)
      if (when === "between") await step()
      return result
    } finally {
      sideA.resolve()
    }
  })
  restore = () => spy.mockRestore()
  return {
    arm: (when: "before" | "between", step: () => Promise<void>) => {
      sideA = Promise.withResolvers<void>()
      armed = { when, step }
    },
    fired: () => fired,
  }
}

async function setupWithFiles() {
  const battle = await setup()
  await writeFile(path.join(battle.root, ".git/info/exclude"), "cache.txt\n.DS_Store\nbuild/\n", { flag: "a" })
  await writeFile(path.join(battle.root, "cache.txt"), "cache v1\n")
  await writeFile(path.join(battle.root, ".DS_Store"), "finder v1\n")
  await mkdir(path.join(battle.root, "build/logs"), { recursive: true })
  await writeFile(path.join(battle.root, "build/logs/out.txt"), "build v1\n")
  return battle
}

async function vote(store: Store, root: string, turnID: string) {
  await json<PublicSnapshot>(
    await arenaRequest(`/arena/turns/${turnID}/vote`, {
      method: "POST",
      headers: headers(root),
      body: JSON.stringify({
        vote: "a",
        expectedDecisionRevision: await shownRevision(turnID, headers(root)),
      }),
    }),
  )
  await waitForTurn(store, turnID, "complete")
}

async function warmPair(store: Store, turnID: string) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const warm = (await store.turn(turnID))?.warmPreparation
    if (warm?.state === "failed") throw new Error(`Warm preparation failed: ${warm.error}`)
    if (warm?.state === "ready" && warm.generation === 1) return warm.worktrees
    await Bun.sleep(25)
  }
  throw new Error("The warm pair did not become ready")
}

/** Waits for the vote, or says why the battle stopped short of it. */
async function awaitVote(store: Store, turnID: string) {
  await waitForTurn(store, turnID, "awaiting_vote").catch(async (cause) => {
    const errors = (await store.runsForTurn(turnID)).map((run) => run.error)
    throw new Error(`${cause}\n${errors.join("\n")}`)
  })
}

const sideFiles = async (store: Store, turnID: string, file: string) =>
  Promise.all((await store.runsForTurn(turnID)).map((run) => readFile(path.join(run.worktree, file), "utf8")))

const rewrite = (root: string, file: string) => writeFile(path.join(root, file), "written between the copies\n")
const remove = (root: string, file: string) => rm(path.join(root, file))

for (const { name, file, step } of [
  { name: "Finder rewrites a .DS_Store", file: ".DS_Store", step: rewrite },
  { name: "something removes a .DS_Store", file: ".DS_Store", step: remove },
  { name: "a program writes an ignored file", file: "cache.txt", step: rewrite },
  { name: "a program removes an ignored file", file: "cache.txt", step: remove },
  { name: "a program writes a file inside an ignored folder", file: "build/logs/out.txt", step: rewrite },
  { name: "a program removes a file inside an ignored folder", file: "build/logs/out.txt", step: remove },
]) {
  test(`a refreshed battle starts when ${name} between the two copies`, async () => {
    const { root, store, router, chatID } = await setupWithFiles()
    const copies = interfereWithCopies()
    try {
      const first = await start(store, root, chatID)
      await awaitVote(store, first)
      await vote(store, root, first)
      await warmPair(store, first)
      // Both files change while the pair is idle, so the send refreshes it and copies both again.
      await writeFile(path.join(root, ".DS_Store"), "finder v2\n")
      await writeFile(path.join(root, "cache.txt"), "cache v2\n")
      await writeFile(path.join(root, "build/logs/out.txt"), "build v2\n")
      // The watch reports a write inside a folder up to half a second later.
      await Bun.sleep(1_000)
      copies.arm("between", () => step(root, file))
      const second = await start(store, root, chatID)
      await awaitVote(store, second)
      expect(copies.fired()).toBe(true)
      expect((await store.turn(second))?.setupTimings?.warmPath).toBe("refreshed")
      // Side A's copy, which the checkout held when it was made.
      expect(await sideFiles(store, second, "cache.txt")).toEqual(["cache v2\n", "cache v2\n"])
      expect(await sideFiles(store, second, "build/logs/out.txt")).toEqual(["build v2\n", "build v2\n"])
    } finally {
      router.restore()
    }
  }, 180_000)
}

test("a refreshed battle starts when one side keeps a file the other copies again after it changed", async () => {
  const { root, store, router, chatID } = await setupWithFiles()
  const copies = interfereWithCopies()
  try {
    const first = await start(store, root, chatID)
    await awaitVote(store, first)
    await vote(store, root, first)
    const pair = await warmPair(store, first)
    // Side B's copy is no longer the one its sync left, so B copies the file again and A keeps it.
    await writeFile(path.join(pair.b!.directory, "cache.txt"), "tampered\n")
    copies.arm("before", () => writeFile(path.join(root, "cache.txt"), "cache v2\n"))
    const second = await start(store, root, chatID)
    await awaitVote(store, second)
    expect(copies.fired()).toBe(true)
    expect((await store.turn(second))?.setupTimings?.warmPath).toBe("refreshed")
    expect(await sideFiles(store, second, "cache.txt")).toEqual(["cache v1\n", "cache v1\n"])
  } finally {
    router.restore()
  }
}, 180_000)

for (const { name, step } of [
  { name: "changes", step: rewrite },
  { name: "is removed", step: remove },
]) {
  test(`a pair is prepared when an ignored file ${name} between its two copies`, async () => {
    const { root, store, router, chatID } = await setupWithFiles()
    const copies = interfereWithCopies()
    try {
      const first = await start(store, root, chatID)
      await awaitVote(store, first)
      // Changed since the first battle's copies, so neither side of the next pair keeps its own.
      await writeFile(path.join(root, "cache.txt"), "cache v2\n")
      copies.arm("between", () => step(root, "cache.txt"))
      await vote(store, root, first)
      const pair = await warmPair(store, first)
      expect(copies.fired()).toBe(true)
      expect(pair.a!.contentFingerprint).toBe(pair.b!.contentFingerprint!)
      for (const slot of [pair.a!, pair.b!]) {
        expect(await readFile(path.join(slot.directory, "cache.txt"), "utf8")).toBe("cache v2\n")
      }
    } finally {
      router.restore()
    }
  }, 180_000)
}

test("a refresh stopped while side B copies still records what side A was staged with", async () => {
  const { root, store, router, chatID } = await setupWithFiles()
  const copies = interfereWithCopies()
  const frozen: { readonly turnID: string; readonly cache: string }[] = []
  const recorder: Pick<SnapshotInputs, "freeze"> = {
    freeze: async ({ turnID, stagedRoot }) => {
      frozen.push({ turnID, cache: await readFile(path.join(stagedRoot, "cache.txt"), "utf8") })
      return "frozen"
    },
  }
  try {
    const first = await start(store, root, chatID)
    await awaitVote(store, first)
    await vote(store, root, first)
    await warmPair(store, first)
    await writeFile(path.join(root, "cache.txt"), "cache v2\n")
    setSnapshotInputsForTest(recorder as SnapshotInputs)
    copies.arm("between", async () => {
      const active = (await store.chat(chatID))!.activeTurnID!
      await arenaRequest(`/arena/turns/${active}/stop`, { method: "POST", headers: headers(root) })
    })
    const second = await start(store, root, chatID)
    await waitForTurn(store, second, "awaiting_stop_resolution")
    expect(copies.fired()).toBe(true)
    expect(frozen).toEqual([{ turnID: second, cache: "cache v2\n" }])
  } finally {
    router.restore()
  }
}, 180_000)
