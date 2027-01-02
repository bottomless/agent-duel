// Battles whose result another program keeps from being saved, through the real routes and a stubbed OpenRouter.
import { $ } from "bun"
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { RESULT_NOT_SAVED_MESSAGE } from "@/arena/domain"
import type { Store } from "@/arena/mongo"
import { connectLocalStore } from "@/arena/local-store"
import { registry, setStoreForTest } from "@/arena/runtime"
import { arenaRequest, json, type PublicSnapshot, waitForTurn } from "./harness"
import { holdFile } from "./hold-file"
import { cleanup, headers, setup, start } from "./storage-harness"

// Each contestant writes its report, then ends once the test lets it.
const command = "mkdir -p Temp && echo report > Temp/report.docx && until [ -e go.txt ]; do sleep 0.1; done"

async function until<T>(what: string, read: () => Promise<T | undefined | false>) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting until ${what}`)
}

describe.skipIf(process.platform !== "win32")("a side whose file another program has open", () => {
  const cleanups: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    for (const close of cleanups.splice(0).reverse()) await close()
    await cleanup()
  })

  /** A battle with side A done and side B waiting for the program that has its report open. */
  async function heldBattle(store?: Store) {
    const battle = await setup({ command, store })
    cleanups.push(async () => {
      // Archiving lets go of the project's folders, which Windows then lets the test delete.
      await arenaRequest(`/arena/sessions/${battle.sessionID}/archive`, {
        method: "POST",
        headers: headers(battle.root),
      })
      battle.router.restore()
    })
    const turnID = await start(battle.store, battle.root, battle.chatID)
    const runs = await until("both reports are written", async () => {
      const found = await battle.store.runsForTurn(turnID)
      return (
        found.length === 2 &&
        found.every((run) => existsSync(path.join(run.worktree, "Temp/report.docx"))) &&
        found.toSorted((a, b) => a.side.localeCompare(b.side))
      )
    })
    const program = await holdFile(path.join(runs[1]!.worktree, "Temp/report.docx"))
    cleanups.push(program.close)
    for (const run of runs) await writeFile(path.join(run.worktree, "go.txt"), "")
    const snapshot = () => view(battle.root, turnID)
    const waiting = await until("side B waits", async () => {
      const current = await snapshot()
      const [a, b] = sides(current)
      return a?.selectable && b?.waitingForFile ? current : undefined
    })
    return { ...battle, turnID, program, snapshot, waiting }
  }

  const view = async (root: string, turnID: string) =>
    json<PublicSnapshot>(await arenaRequest(`/arena/turns/${encodeURIComponent(turnID)}`, { headers: headers(root) }))
  const sides = (snapshot: PublicSnapshot) => snapshot.runs.toSorted((a, b) => a.side.localeCompare(b.side))
  const outcome = async (store: Store, turnID: string) =>
    (await store.runsForTurn(turnID))
      .toSorted((a, b) => a.side.localeCompare(b.side))
      .map((run) => [run.side, run.runState, run.selectable, run.error ?? null])

  test("is not failed: it waits, says for what, and saves by itself once the file is closed", async () => {
    const { root, store, router, turnID, program, snapshot, waiting } = await heldBattle()
    const calls = router.contestantRequests.length
    expect(waiting.turn?.state).toBe("running")
    expect(waiting.turn?.canRetry).toBe(false)
    expect(sides(waiting).map((run) => [run.runState, run.waitingForFile])).toEqual([
      ["complete", undefined],
      ["complete", { file: "Temp/report.docx", program: expect.stringContaining("PowerShell") }],
    ])
    // Longer than one look at the file, and nothing gives up.
    await Bun.sleep(2_500)
    expect(sides(await snapshot())[1]!.waitingForFile).toBeDefined()

    await program.close()
    await waitForTurn(store, turnID, "awaiting_vote")
    expect(await outcome(store, turnID)).toEqual([
      ["a", "complete", true, null],
      ["b", "complete", true, null],
    ])
    expect(sides(await snapshot()).map((run) => run.waitingForFile)).toEqual([undefined, undefined])
    const b = (await store.runsForTurn(turnID)).find((run) => run.side === "b")!
    expect(await $`git show ${b.finalCommit}:Temp/report.docx`.cwd(root).text()).toBe("report\n")
    expect(router.contestantRequests.length).toBe(calls)
  }, 120_000)

  test("fails with Retry when the save still cannot finish after the file is closed", async () => {
    const { root, store, turnID, program, snapshot } = await heldBattle()
    const storeArtifact = store.storeArtifact.bind(store)
    store.storeArtifact = async () => {
      store.storeArtifact = storeArtifact
      throw new Error("the save broke")
    }
    await program.close()
    await waitForTurn(store, turnID, "awaiting_stop_resolution")
    const failed = await snapshot()
    expect(failed.turn?.canRetry).toBe(true)
    expect(sides(failed)[1]).toMatchObject({ runState: "error" })
    expect(sides(failed)[1]!.waitingForFile).toBeUndefined()
    expect((await outcome(store, turnID))[1]![3]).toStartWith(RESULT_NOT_SAVED_MESSAGE)

    await json(
      await arenaRequest(`/arena/turns/${encodeURIComponent(turnID)}/retry`, {
        method: "POST",
        headers: headers(root),
      }),
    )
    await waitForTurn(store, turnID, "awaiting_vote")
    expect((await outcome(store, turnID))[1]).toEqual(["b", "complete", true, null])
  }, 120_000)

  test("does not keep the finished side from being chosen", async () => {
    const { root, store, turnID } = await heldBattle()
    await json(
      await arenaRequest(`/arena/turns/${encodeURIComponent(turnID)}/vote`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify({ vote: "a", context: { revision: 0, early: true } }),
      }),
    )
    const turn = await waitForTurn(store, turnID, "complete")
    expect(turn.resolution).toMatchObject({ kind: "early", vote: "a" })
  }, 120_000)

  test("does not keep Stop from ending the battle", async () => {
    const { root, store, turnID } = await heldBattle()
    await json(
      await arenaRequest(`/arena/turns/${encodeURIComponent(turnID)}/stop`, { method: "POST", headers: headers(root) }),
    )
    await waitForTurn(store, turnID, "awaiting_stop_resolution")
    const [a, b] = await outcome(store, turnID)
    expect(a).toEqual(["a", "complete", true, null])
    expect(b![1]).toBe("error")
    expect(b![3]).toContain("has “Temp/report.docx” open")
  }, 120_000)

  for (const closed of [true, false]) {
    test(`goes on after a restart with the file ${closed ? "closed meanwhile" : "still open"}`, async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "arena-held-data-"))
      let restarted: Store | undefined
      cleanups.push(async () => {
        await restarted?.close()
        await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      })
      const quit = await connectLocalStore({ directory })
      const { root, router, turnID, program } = await heldBattle(quit)
      const calls = router.contestantRequests.length
      const worked = async (store: Store) =>
        (await store.runsForTurn(turnID)).find((run) => run.side === "b")!.durationMs!
      const before = await worked(quit)
      await quit.close()
      // Its process would be gone; here it ends its wait at the next look.
      quit.turn = async () => ({ resolution: { kind: "aborted" } }) as never
      if (closed) await program.close()
      await Bun.sleep(3_000)
      registry.assignments.clear()
      restarted = await connectLocalStore({ directory })
      setStoreForTest(restarted)

      if (!closed) {
        await until("side B waits again", async () => sides(await view(root, turnID))[1]?.waitingForFile)
        await program.close()
      }
      await until("the battle reaches its vote", async () => {
        const current = await view(root, turnID)
        return current.turn?.state === "awaiting_vote" && sides(current).every((run) => run.selectable)
      })
      expect(await outcome(restarted, turnID)).toEqual([
        ["a", "complete", true, null],
        ["b", "complete", true, null],
      ])
      expect(router.contestantRequests.length).toBe(calls)
      // The time the app was closed is not time the contestant worked.
      expect(await worked(restarted)).toBeLessThan(before + 1_500)
    }, 120_000)
  }
})
