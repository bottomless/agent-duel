// A battle released while it waited for its vote, then replied to and voted on, through the real
// routes and a stubbed OpenRouter. It builds its own checkout instead of using the shared fixtures.
import { $ } from "bun"
import { expect, test } from "bun:test"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { setStoreForTest } from "@/arena/runtime"
import { connectLocalStore } from "@/arena/local-store"
import type { Store } from "@/arena/mongo"
import type { RunDocument } from "@/arena/records"
import {
  arenaRequest,
  installOpenRouterStub,
  json,
  memoryStore,
  type PublicSnapshot,
  shownRevision,
  waitForTurn,
} from "./harness"

const headers = (directory: string) => ({ "content-type": "application/json", "x-opencode-directory": directory })
const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  )

async function checkout() {
  const root = await mkdtemp(path.join(os.tmpdir(), "arena-unvoted-e2e-"))
  await $`git init -q && git config core.fsmonitor false && git config commit.gpgsign false && git config user.email t@t.test && git config user.name T && git commit -q --allow-empty -m root`
    .cwd(root)
    .quiet()
  await writeFile(
    path.join(root, "opencode.json"),
    JSON.stringify({ formatter: false, lsp: false, watcher: { ignore: [".git"] } }),
  )
  await writeFile(path.join(root, "README.md"), "readme\n")
  // The assertions compare bytes after a Git checkout and a shell append, even with core.autocrlf=true.
  await writeFile(path.join(root, ".gitattributes"), "*.txt text eol=lf\n*.md text eol=lf\n*.js text eol=lf\n")
  await $`git add .gitattributes opencode.json README.md && git commit -q -m base`.cwd(root).quiet()
  await writeFile(path.join(root, ".git/info/exclude"), "\ndeps/\ncache.txt\n", { flag: "a" })
  await mkdir(path.join(root, "deps/pkg"), { recursive: true })
  await writeFile(path.join(root, "deps/pkg/index.js"), "module.exports = 1\n")
  await writeFile(path.join(root, "cache.txt"), "cache v1\n")
  return root
}

async function openChat(root: string) {
  const created = await arenaRequest("/api/session", {
    method: "POST",
    headers: headers(root),
    body: JSON.stringify({ location: { directory: root }, model: { providerID: "arena", id: "medium" } }),
  })
  const createdText = await created.text()
  if (!created.ok) throw new Error(`create ${created.status}: ${createdText}`)
  const source = (JSON.parse(createdText) as { data: { id: string } }).data
  const attachedResponse = await arenaRequest(`/arena/sessions/${source.id}`, { headers: headers(root) })
  const attachedText = await attachedResponse.text()
  if (!attachedResponse.ok) throw new Error(`attach ${attachedResponse.status}: ${attachedText}`)
  const attached = JSON.parse(attachedText) as PublicSnapshot
  return { chatID: attached.chat.id, sessionID: source.id }
}

async function startBattle(store: Store, root: string, chatID: string, prompt: string) {
  const admitted = await json<PublicSnapshot>(
    await arenaRequest(`/arena/chats/${chatID}/turns`, {
      method: "POST",
      headers: headers(root),
      body: JSON.stringify({ prompt }),
    }),
  )
  const turnID = admitted.turn!.id
  await waitForTurn(store, turnID, "awaiting_vote").catch(async (cause) => {
    const log = await readFile(`${Global.Path.log}/opencode.log`, "utf8").catch(() => "")
    throw new Error(
      `${cause}\n${log
        .split("\n")
        .filter((l) => l.includes("ERROR"))
        .slice(-20)
        .join("\n")}`,
    )
  })
  return turnID
}

const trim = async (root: string, keep: number) =>
  json<{ chats: number; released: number; kept: number }>(
    await arenaRequest("/arena/environments/trim", {
      method: "POST",
      headers: headers(root),
      body: JSON.stringify({ keep }),
    }),
  )

test("an unvoted battle's files go, a reply brings them back, and the vote still applies", async () => {
  const root = await checkout()
  const memory = memoryStore()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENROUTER_API_KEY = "test-openrouter-key"
  process.env.OPENCODE_ARENA_PROJECT_SPARES = "0"
  setStoreForTest(memory.store)
  const router = installOpenRouterStub({
    promptCommands: (text) =>
      text.includes("first task")
        ? `printf 'side work\\n' > "work-$(basename "$PWD").txt" && printf 'installed\\n' > deps/pkg/new.js`
        : text.includes("follow up")
          ? `printf 'reply\\n' >> "work-$(basename "$PWD").txt"`
          : text.includes("second task")
            ? `printf 'second\\n' > second.txt`
            : undefined,
  })
  try {
    const chat = await openChat(root)
    const turnID = await startBattle(memory.store, root, chat.chatID, "first task")
    const runs = await memory.store.runsForTurn(turnID)
    for (const run of runs) {
      expect(await exists(path.join(run.worktree, `work-${path.basename(run.worktree)}.txt`))).toBe(true)
      expect(await exists(path.join(run.worktree, "deps/pkg/new.js"))).toBe(true)
    }

    // Not long enough: nothing goes.
    expect((await trim(root, 5)).released).toBe(0)
    for (const run of runs) expect((await readdir(run.worktree)).length).toBeGreaterThan(1)

    process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS = "1"
    await Bun.sleep(20)
    const released = await trim(root, 5)
    expect(released.released).toBe(1)
    for (const run of await memory.store.runsForTurn(turnID)) {
      expect(await readdir(run.worktree)).toEqual([".git"])
      expect(await exists(`${run.worktree}.git`)).toBe(true)
      expect(run.filesReleasedAt).toBeInstanceOf(Date)
      expect(run.worktreeRemovedAt).toBeUndefined()
    }
    const snapshot = await json<PublicSnapshot>(
      await arenaRequest(`/arena/chats/${chat.chatID}`, { headers: headers(root) }),
    )
    expect(snapshot.runs.map((run: { worktreeActive: boolean }) => run.worktreeActive)).toEqual([false, false])
    // The Changes view reads the recorded results.
    const diff = await json<{ files: unknown[] }>(
      await arenaRequest(`/arena/turns/${turnID}/diff`, { headers: headers(root) }),
    )
    expect(diff.files.length).toBeGreaterThan(0)
    // A second trim finds nothing more to release.
    expect((await trim(root, 5)).released).toBe(0)

    // The second side cannot restore. The first must still be released, and the original
    // vote and comparison must survive so the same reply can be sent once the folder returns.
    const previous = await memory.store.turn(turnID)
    const comparisonID = previous?.comparisonID
    const slot = runs.find((run) => run.side === "b")!.worktree
    await rename(slot, `${slot}.away`)
    try {
      const failed = await arenaRequest(`/arena/turns/${turnID}/reply`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify({ prompt: "follow up", target: "both" }),
      })
      expect(failed.ok).toBe(false)
      const restored = await memory.store.turn(turnID)
      expect(restored?.state).toBe("awaiting_vote")
      expect(restored?.comparisonID).toBe(comparisonID)
      expect(restored?.finalizedSides?.toSorted()).toEqual(["a", "b"])
      expect(restored?.selectableSides?.toSorted()).toEqual(["a", "b"])
      expect(restored?.steerCount ?? 0).toBe(0)
      for (const run of await memory.store.runsForTurn(turnID)) {
        expect(run.runState).toBe("complete")
        expect(run.filesReleasedAt).toBeInstanceOf(Date)
      }
      expect(await readdir(runs.find((run) => run.side === "a")!.worktree)).toEqual([".git"])
    } finally {
      await rename(`${slot}.away`, slot)
    }

    const before = (await memory.store.turn(turnID))!.transitionTimestamps.awaiting_vote!.getTime()
    await json(
      await arenaRequest(`/arena/turns/${turnID}/reply`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify({ prompt: "follow up", target: "both" }),
      }),
    )
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      const turn = await memory.store.turn(turnID)
      if (turn?.state === "awaiting_vote" && turn.transitionTimestamps.awaiting_vote!.getTime() > before) break
      if (turn?.state === "awaiting_stop_resolution")
        throw new Error(`reply failed: ${JSON.stringify(turn.failureReason)}`)
      await Bun.sleep(100)
    }
    for (const run of await memory.store.runsForTurn(turnID)) {
      const name = path.basename(run.worktree)
      expect(run.filesReleasedAt).toBeNull()
      expect(run.runState).toBe("complete")
      expect(await readFile(path.join(run.worktree, `work-${name}.txt`), "utf8")).toBe("side work\nreply\n")
      expect(await readFile(path.join(run.worktree, "README.md"), "utf8")).toBe("readme\n")
      // Ignored content comes from the checkout again; what the contestant wrote there is gone.
      expect(await readFile(path.join(run.worktree, "deps/pkg/index.js"), "utf8")).toBe("module.exports = 1\n")
      expect(await exists(path.join(run.worktree, "deps/pkg/new.js"))).toBe(false)
    }
    const shown = await json<PublicSnapshot>(
      await arenaRequest(`/arena/chats/${chat.chatID}`, { headers: headers(root) }),
    )
    expect(shown.runs.map((run: { worktreeActive: boolean }) => run.worktreeActive)).toEqual([true, true])
    // Each reply reopened the ballot, the refused one too, so the vote carries the revision the
    // screen now shows.
    expect(shown.turn?.decisionRevision).toBeGreaterThan(0)

    await json(
      await arenaRequest(`/arena/turns/${turnID}/vote`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify({ vote: "a", context: { revision: shown.turn!.decisionRevision!, early: false } }),
      }),
    )
    await waitForTurn(memory.store, turnID, "complete")
    const winner = (await memory.store.runsForTurn(turnID)).find((run) => run.side === "a")!
    expect(await readFile(path.join(root, `work-${path.basename(winner.worktree)}.txt`), "utf8")).toBe(
      "side work\nreply\n",
    )

    // Second battle: released, then voted on without a reply; the next trim still releases the chat.
    delete process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS
    const second = await startBattle(memory.store, root, chat.chatID, "second task")
    process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS = "1"
    await Bun.sleep(20)
    expect((await trim(root, 5)).released).toBe(1)
    await json(
      await arenaRequest(`/arena/turns/${second}/vote`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify({ vote: "b" }),
      }),
    )
    await waitForTurn(memory.store, second, "complete")
    expect(await readFile(path.join(root, "second.txt"), "utf8")).toBe("second\n")
    const pool = path.dirname(winner.worktree)
    const final = await trim(root, 0)
    expect(final.released).toBe(1)
    expect(await exists(pool)).toBe(false)

    await arenaRequest(`/arena/sessions/${chat.sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
      () => undefined,
    )
  } finally {
    router.restore()
    setStoreForTest(undefined)
    for (const name of ["OPENCODE_ARENA", "OPENROUTER_API_KEY", "OPENCODE_ARENA_UNVOTED_RELEASE_MS"])
      delete process.env[name]
    await rm(root, { recursive: true, force: true })
  }
}, 240_000)

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a link replaced between restores cannot turn a missing build file into a tracked deletion",
  async () => {
    const root = await checkout()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    const router = installOpenRouterStub()
    try {
      await mkdir(path.join(root, "src"))
      await writeFile(path.join(root, "src/index.js"), "tracked\n")
      await $`git add src && git commit -qm source`.cwd(root).quiet()
      const chat = await openChat(root)
      const id = await startBattle(memory.store, root, chat.chatID, "first task")
      process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS = "1"
      await Bun.sleep(20)
      expect((await trim(root, 5)).released).toBe(1)

      const runs = await memory.store.runsForTurn(id)
      const first = runs.find((run) => run.side === "a")!
      const output = path.join(root, "deps/current")
      await symlink("../src", output)
      // The next restore reads the chat after A has copied the link. Change the real files
      // at that boundary so no timer needs to race the copy.
      const readChat = memory.store.chat.bind(memory.store)
      let rebuilt = false
      memory.store.chat = async (chatID) => {
        if (!rebuilt && (await exists(path.join(first.worktree, "deps/current")))) {
          rebuilt = true
          await unlink(output)
          await mkdir(output)
          await writeFile(path.join(output, "index.js"), "built", { mode: 0 })
        }
        return readChat(chatID)
      }
      await json(
        await arenaRequest(`/arena/turns/${id}/reply`, {
          method: "POST",
          headers: headers(root),
          body: JSON.stringify({ prompt: "follow up", target: "both" }),
        }),
      )
      expect(rebuilt).toBe(true)
      await waitForTurn(memory.store, id, "awaiting_vote")
      for (const run of runs) {
        expect(await readFile(path.join(run.worktree, "src/index.js"), "utf8")).toBe("tracked\n")
        expect(await exists(path.join(run.worktree, "deps/current/index.js"))).toBe(false)
      }
      await chmod(path.join(output, "index.js"), 0o644)
      const revision = await shownRevision(id, headers(root))
      await json(
        await arenaRequest(`/arena/turns/${id}/vote`, {
          method: "POST",
          headers: headers(root),
          body: JSON.stringify({ vote: "a", context: { revision, early: false } }),
        }),
      )
      await waitForTurn(memory.store, id, "complete")
      expect(await readFile(path.join(root, "src/index.js"), "utf8")).toBe("tracked\n")
      await arenaRequest(`/arena/sessions/${chat.sessionID}/archive`, { method: "POST", headers: headers(root) })
    } finally {
      router.restore()
      setStoreForTest(undefined)
      delete process.env.OPENCODE_ARENA
      delete process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS
      await rm(root, { recursive: true, force: true })
    }
  },
  120_000,
)

const FIRST = "first answer\n"
const BOTH = "first answer\nsecond answer\n"

/** A battle whose sides both wrote `first answer`, ready for a follow-up that runs `followUp`. */
async function followUpBattle(
  followUp: string,
  run: (battle: {
    readonly store: Store
    readonly root: string
    readonly turnID: string
    readonly sideA: () => Promise<RunDocument>
    readonly post: (action: string, body: object) => Promise<Response>
    readonly choose: (resolution: string) => Promise<Response>
    readonly snapshot: () => Promise<PublicSnapshot>
    readonly project: () => Promise<string | undefined>
  }) => Promise<void>,
  env: Record<string, string> = {},
) {
  const root = await checkout()
  const directory = await mkdtemp(path.join(os.tmpdir(), "arena-follow-up-"))
  const store = await connectLocalStore({ directory })
  const settings = {
    OPENCODE_ARENA: "1",
    OPENROUTER_API_KEY: "test-openrouter-key",
    OPENCODE_ARENA_PROJECT_SPARES: "0",
    ...env,
  }
  const before = Object.keys(settings).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, settings)
  setStoreForTest(store)
  const router = installOpenRouterStub({
    promptCommands: (text) =>
      text.includes("first task")
        ? `printf 'first answer\\n' > work.txt`
        : text.includes("follow up")
          ? followUp
          : undefined,
  })
  try {
    const chat = await openChat(root)
    const turnID = await startBattle(store, root, chat.chatID, "first task")
    const post = (action: string, body: object) =>
      arenaRequest(`/arena/turns/${turnID}/${action}`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify(body),
      })
    await run({
      store,
      root,
      turnID,
      sideA: async () => (await store.runsForTurn(turnID)).find((run) => run.side === "a")!,
      post,
      choose: async (resolution) =>
        post("stop-resolution", { revision: await shownRevision(turnID, headers(root)), resolution }),
      snapshot: async () =>
        json<PublicSnapshot>(await arenaRequest(`/arena/chats/${chat.chatID}`, { headers: headers(root) })),
      project: () => readFile(path.join(root, "work.txt"), "utf8").catch(() => undefined),
    })
    await arenaRequest(`/arena/sessions/${chat.sessionID}/archive`, { method: "POST", headers: headers(root) })
  } finally {
    router.restore()
    setStoreForTest(undefined)
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await store.close()
    await rm(directory, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}

// Git cannot save a file whose required filter fails.
const UNSAVABLE = [
  `printf 'second answer\\n' >> work.txt`,
  `printf x > locked.txt`,
  `git config filter.broken.clean false`,
  `git config filter.broken.required true`,
  `mkdir -p "$(git rev-parse --git-common-dir)/info"`,
  `echo 'locked.txt filter=broken' >> "$(git rev-parse --git-common-dir)/info/attributes"`,
].join(" && ")

test.skipIf(process.platform === "win32")(
  "a reply whose save fails does not leave the first answer standing in for it",
  async () => {
    await followUpBattle(
      UNSAVABLE,
      async ({ store, root, turnID, sideA, post, choose, snapshot, project }) => {
        const saved = async () => $`git show ${(await sideA()).finalCommit}:work.txt`.cwd(root).quiet().text()
        await json(await post("reply", { prompt: "follow up", target: "a" }))
        await waitForTurn(store, turnID, "awaiting_stop_resolution")
        const { worktree, error } = await sideA()
        expect(error).toContain("locked.txt")
        expect(await saved()).toBe(FIRST)

        // The first answer is not offered or applied as this one.
        expect((await snapshot()).runs.map((run) => [run.side, run.applicable])).toEqual([
          ["a", false],
          ["b", true],
        ])
        expect((await choose("apply_a")).ok).toBe(false)
        expect(await project()).toBeUndefined()

        // The worktree holds the only copy of the second answer.
        process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS = "1"
        await Bun.sleep(20)
        expect((await trim(root, 5)).released).toBe(0)
        expect(await readFile(path.join(worktree, "work.txt"), "utf8")).toBe(BOTH)

        // Retry saves it once Git can.
        await rm(path.join(worktree, "locked.txt"))
        await json(await post("retry", {}))
        await waitForTurn(store, turnID, "awaiting_vote")
        expect(await sideA()).toMatchObject({ runState: "complete", selectable: true, applicability: "applicable" })
        expect(await saved()).toBe(BOTH)
        expect((await trim(root, 5)).released).toBe(1)
      },
      { OPENCODE_ARENA_UNVOTED_RELEASE_MS: "3600000" },
    )
  },
  120_000,
)

test.skipIf(process.platform === "win32")(
  "a decision the control plane holds for an unsaved side applies nothing",
  async () => {
    await followUpBattle(UNSAVABLE, async ({ store, turnID, post, choose, project }) => {
      // A run stored by an older version can lack the mark.
      await store.runs.updateOne({ turnID, side: "a" }, { $unset: { applicability: "" } })
      await json(await post("reply", { prompt: "follow up", target: "a" }))
      await waitForTurn(store, turnID, "awaiting_stop_resolution")
      const held = await fetch("https://control.test/api/arena/assignments", {
        method: "POST",
        headers: { Authorization: "Bearer test-session", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolve", kind: "battle", scopeID: turnID, decision: "select:a" }),
      })
      expect(held.status).toBe(200)
      await json(await choose("apply_b"))
      const turn = await waitForTurn(store, turnID, "application_failed")
      expect(turn.gitApplication).toMatchObject({
        state: "blocked",
        reason: expect.stringContaining("could not be saved"),
      })
      expect(await project()).toBeUndefined()
    })
  },
  60_000,
)

test.skipIf(process.platform === "win32")(
  "Stop saves what a reply wrote when its command will not end",
  async () => {
    await followUpBattle(
      `trap '' TERM; printf 'second answer\\n' >> work.txt; sleep 30`,
      async ({ store, turnID, sideA, post, choose, project }) => {
        await json(await post("reply", { prompt: "follow up", target: "a" }))
        const { worktree } = await sideA()
        while ((await readFile(path.join(worktree, "work.txt"), "utf8")) !== BOTH) await Bun.sleep(20)
        await json(await post("stop", {}))
        const stopped = await waitForTurn(store, turnID, "awaiting_stop_resolution")
        expect(stopped.transitionTimestamps.interrupted_recovery).toBeDefined()
        while (!(await sideA()).finalizedAt) await Bun.sleep(20)
        expect(await sideA()).toMatchObject({ runState: "stopped", applicability: "applicable" })
        await json(await choose("apply_a"))
        await waitForTurn(store, turnID, "complete")
        expect(await project()).toBe(BOTH)
      },
      // The watchdog's recovery saves the side, as a restart would.
      { OPENCODE_ARENA_STOP_WATCHDOG_MS: "1" },
    )
  },
  60_000,
)

test("a reply that fails before a contestant starts leaves the first answers to choose", async () => {
  await followUpBattle("true", async ({ store, turnID, post, choose, project }) => {
    const update = store.updateRun.bind(store)
    store.updateRun = async (id, patch) => {
      const updated = await update(id, patch)
      if (patch.startedAt) throw new Error("The store is locked")
      return updated
    }
    await json(await post("reply", { prompt: "follow up", target: "both" }))
    await waitForTurn(store, turnID, "awaiting_stop_resolution")
    await json(await choose("apply_a"))
    await waitForTurn(store, turnID, "complete")
    expect(await project()).toBe(FIRST)
  })
}, 60_000)

test("a failed restore cannot undo a concurrent reply to the other side", async () => {
  const root = await checkout()
  const directory = await mkdtemp(path.join(os.tmpdir(), "arena-overlapping-replies-"))
  const store = await connectLocalStore({ directory })
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  const router = installOpenRouterStub()
  const resume = Promise.withResolvers<void>()
  const finishB = Promise.withResolvers<void>()
  try {
    const chat = await openChat(root)
    const id = await startBattle(store, root, chat.chatID, "first task")
    process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS = "1"
    await Bun.sleep(20)
    expect((await trim(root, 5)).released).toBe(1)
    const slot = (await store.runsForTurn(id)).find((run) => run.side === "a")!.worktree
    const reply = (target: "a" | "b") =>
      arenaRequest(`/arena/turns/${id}/reply`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify({ prompt: `follow up ${target}`, target }),
      })

    // Pause A after it reopens the vote. Send B while A is still claimed, then force
    // A's restore to fail. B must start with A back in the finalized set.
    const claimed = Promise.withResolvers<void>()
    const claim = store.claimReplyContinuation.bind(store)
    store.claimReplyContinuation = async (...args) => {
      const result = await claim(...args)
      if (result.claimed && args[1].includes("a")) {
        claimed.resolve()
        await resume.promise
      }
      return result
    }
    const finalize = store.markRunFinalized.bind(store)
    store.markRunFinalized = async (input) => {
      if (input.side === "b") await finishB.promise
      return finalize(input)
    }
    const expectOnlyAFinalized = async () => {
      const turn = await store.turn(id)
      expect(turn?.state).toBe("running")
      expect(turn?.finalizedSides).toEqual(["a"])
      expect(turn?.selectableSides).toEqual(["a"])
    }
    const a = reply("a")
    await claimed.promise
    const b = reply("b")
    await rename(slot, `${slot}.away`)
    resume.resolve()
    const [failed, accepted] = await Promise.all([a, b])
    expect(failed.status).toBe(400)
    expect(accepted.status).toBe(200)
    await expectOnlyAFinalized()

    // A second attempt sees an already-running B. Only A's claim can be undone.
    expect((await reply("a")).status).toBe(400)
    await expectOnlyAFinalized()
    await rename(`${slot}.away`, slot)
    finishB.resolve()
    const turn = await waitForTurn(store, id, "awaiting_vote")
    expect(turn.finalizedSides?.toSorted()).toEqual(["a", "b"])
    expect(turn.selectableSides?.toSorted()).toEqual(["a", "b"])
    expect(turn.steerCount).toBe(1)
    await arenaRequest(`/arena/sessions/${chat.sessionID}/archive`, { method: "POST", headers: headers(root) })
  } finally {
    resume.resolve()
    finishB.resolve()
    router.restore()
    setStoreForTest(undefined)
    delete process.env.OPENCODE_ARENA
    delete process.env.OPENCODE_ARENA_UNVOTED_RELEASE_MS
    await store.close()
    await rm(directory, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)
