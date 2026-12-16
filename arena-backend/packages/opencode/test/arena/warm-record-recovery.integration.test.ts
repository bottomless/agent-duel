import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { chatSlug } from "@/arena/domain"
import { connectLocalStore } from "@/arena/local-store"
import type { RunDocument, TurnDocument } from "@/arena/records"
import { registry, setStoreForTest } from "@/arena/runtime"
import { isolatedRoot } from "@/worktree"
import { arenaRequest, installOpenRouterStub, json, type PublicSnapshot } from "./harness"

afterEach(() => {
  delete process.env.OPENCODE_ARENA
  setStoreForTest(undefined)
  registry.assignments.clear()
})

const headers = { "content-type": "application/json" }
/** The engine routes a request to the project its `directory` query names. */
const inProject = (route: string, root: string) =>
  `${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(root)}`

/** A session in the test repository, standing in for a warm-up fork or a run's own. */
async function newSession(root: string, title: string) {
  const { data } = await json<{ data: { id: string } }>(
    await arenaRequest(inProject("/api/session", root), {
      method: "POST",
      headers,
      body: JSON.stringify({ title, location: { directory: root } }),
    }),
  )
  return data.id
}

async function repository() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "arena-warm-record-")))
  await $`git init`.cwd(root).quiet()
  await $`git config commit.gpgsign false`.cwd(root).quiet()
  await $`git config user.email "test@opencode.test"`.cwd(root).quiet()
  await $`git config user.name "Test"`.cwd(root).quiet()
  await writeFile(
    path.join(root, "opencode.json"),
    JSON.stringify({ formatter: false, lsp: false, watcher: { ignore: [".git"] } }),
  )
  await $`git add opencode.json`.cwd(root).quiet()
  await $`git commit -m "test: warm record fixture"`.cwd(root).quiet()
  return root
}

/**
 * A chat past two turns whose turns hold `records`, after a restart, with a folder in its pool.
 * Startup recovery runs before the request that opens the chat is answered. A `claimed` record is
 * the refresh its turn's send took: side a's worktree and forked session became that turn's run,
 * and side b's fork is one no run took over. An `active` chat holds its last turn as the battle in
 * progress, as a battle the restart cut off does.
 */
async function restartedChat(
  records: Array<{ state: string; generation: number; claimed?: boolean }>,
  options?: { active?: boolean },
) {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-warm-record-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  const { data: source } = await json<{ data: { id: string } }>(
    await arenaRequest(inProject("/api/session", root), {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Stale warm record", location: { directory: root } }),
    }),
  )
  const attached = await json<PublicSnapshot>(
    await arenaRequest(inProject(`/arena/sessions/${source.id}`, root), { headers }),
  )
  const chatID = attached.chat.id
  if ((await store.chat(chatID))?.repository.root !== root)
    throw new Error("the chat must belong to the test repository")
  await store.updateChat({ _id: chatID }, { $set: { turnCount: 2 } })
  const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
  const turnIDs: string[] = []
  const forks: { owned?: string; spare?: string } = {}
  for (const [turnIndex, { state, generation, claimed }] of records.entries()) {
    const id = `${chatID}|turn-${turnIndex}`
    turnIDs.push(id)
    let worktrees = {}
    if (claimed) {
      forks.owned = await newSession(root, "Run on side a")
      forks.spare = await newSession(root, "Warm fork on side b")
      const runWorktree = path.join(dataDir, "run-a")
      await mkdir(runWorktree, { recursive: true })
      worktrees = {
        a: { side: "a", name: "run-a", directory: runWorktree, forkedSessionID: forks.owned, ready: true },
        b: {
          side: "b",
          name: "fork-b",
          directory: path.join(dataDir, "fork-b"),
          forkedSessionID: forks.spare,
          ready: true,
        },
      }
      await store.runs.insertOne({
        _id: `${id}|a`,
        turnID: id,
        side: "a",
        rootSessionID: forks.owned,
        descendantSessionIDs: [],
        worktree: runWorktree,
        worktreeCreatedAt: new Date(),
        runState: "interrupted",
      } as unknown as RunDocument)
    }
    // The pair the control plane drew for an active battle, which a discard reveals.
    const placement = options?.active
      ? await json<{ assignments: Array<{ assignmentID: string }> }>(
          await fetch("https://control.test/api/arena/assignments", {
            method: "POST",
            headers: { Authorization: "Bearer test-session" },
            body: JSON.stringify({ action: "create", kind: "battle", scopeID: id }),
          }),
        ).then(({ assignments: [a, b] }) => ({ a, b }))
      : {}
    await store.turns.insertOne({
      _id: id,
      chatID,
      turnIndex,
      state,
      userPrompt: "Fix the bug.",
      frozenBaseSHA: head,
      comparisonState: "skipped",
      placement,
      runIDs: claimed ? { a: `${id}|a` } : {},
      createdAt: new Date(),
      updatedAt: new Date(),
      transitionTimestamps: { [state]: new Date() },
      warmPreparation: { generation, state: "pending", worktrees },
    } as unknown as TurnDocument)
  }
  if (options?.active)
    await store.updateChat({ _id: chatID }, { $set: { status: "battle_active", activeTurnID: turnIDs.at(-1) } })
  await store.close()
  store = await connectLocalStore({ directory: dataDir })
  setStoreForTest(store)
  await arenaRequest(inProject(`/arena/sessions/${source.id}`, root), { headers })
  // Placed after recovery, which deletes what nothing in the pool owns.
  const pool = path.join(isolatedRoot(root), chatSlug(chatID))
  await mkdir(path.join(pool, "spare"), { recursive: true })
  await writeFile(path.join(pool, "spare", "file.txt"), "kept by the chat\n")
  return {
    store,
    root,
    pool,
    turnIDs,
    forks,
    sessionStatus: async (id: string) =>
      (await arenaRequest(inProject(`/api/session/${id}/message`, root), { headers })).status,
    trim: async () =>
      json<{ released: number; kept: number }>(
        await arenaRequest(inProject("/arena/environments/trim", root), {
          method: "POST",
          headers,
          body: JSON.stringify({ keep: 0 }),
        }),
      ),
    dispose: async () => {
      await arenaRequest(inProject(`/arena/sessions/${source.id}/archive`, root), { method: "POST", headers }).catch(
        () => undefined,
      )
      router.restore()
      await store.close()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    },
  }
}

// Startup cleared only the next turn's pending record. A finished turn's, such as the refresh a
// discarded turn claimed in a local store from October, kept the chat's worktrees for good:
// release waits while any record of the chat is pending.
test("clears a finished turn's warm record still pending at startup, so its worktrees are released", async () => {
  const chat = await restartedChat([{ state: "discarded", generation: 0 }])
  try {
    expect(await chat.trim()).toMatchObject({ released: 1, kept: 0 })
    expect(existsSync(path.join(chat.pool, "spare"))).toBe(false)
    expect((await chat.store.turn(chat.turnIDs[0]))?.warmPreparation).toBeUndefined()
  } finally {
    await chat.dispose()
  }
}, 60_000)

// A finished turn's pending record can be the refresh its own send claimed. Its forked session on a
// side the run took over is that run's transcript and stays; only a fork no run took over goes.
test("clears a claimed refresh's record without removing the session its run took over", async () => {
  const chat = await restartedChat([{ state: "discarded", generation: 0, claimed: true }])
  try {
    expect((await chat.store.turn(chat.turnIDs[0]))?.warmPreparation).toBeUndefined()
    expect(await chat.sessionStatus(chat.forks.owned!)).toBe(200)
    expect(await chat.sessionStatus(chat.forks.spare!)).not.toBe(200)
  } finally {
    await chat.dispose()
  }
}, 60_000)

test("keeps the warm record of a turn that has not finished, since recovery may still settle it", async () => {
  const chat = await restartedChat([{ state: "awaiting_vote", generation: 0 }])
  try {
    expect((await chat.store.turn(chat.turnIDs[0]))?.warmPreparation?.state).toBe("pending")
  } finally {
    await chat.dispose()
  }
}, 60_000)

// A restart while a send was still refreshing the warm pair leaves that turn's record pending, and
// startup keeps it while the turn is unsettled. Discarding the battle then left it pending until
// the next start, holding the chat's worktrees, since nothing finishes that refresh once it is discarded.
test("clears the discarded battle's warm record still pending, without waiting for a restart", async () => {
  const chat = await restartedChat([{ state: "awaiting_vote", generation: 0, claimed: true }], { active: true })
  try {
    const [turnID] = chat.turnIDs
    const discarded = await arenaRequest(inProject(`/arena/turns/${turnID}/stop-resolution`, chat.root), {
      method: "POST",
      headers,
      body: JSON.stringify({ resolution: "discard", revision: 0 }),
    })
    expect(discarded.status).toBe(200)
    expect((await chat.store.turn(turnID!))?.state).toBe("discarded")
    expect((await chat.store.turn(turnID!))?.warmPreparation).toBeUndefined()
    // The discard removes the run's own session; the fork no run took over goes with the record.
    expect(await chat.sessionStatus(chat.forks.spare!)).not.toBe(200)
    expect(await chat.trim()).toMatchObject({ released: 1, kept: 0 })
  } finally {
    await chat.dispose()
  }
}, 60_000)
