import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { chmod, readFile, readdir, rename, stat, writeFile } from "node:fs/promises"
import { refRoot } from "@/arena/git"
import path from "node:path"
import { hostRepoPath } from "@/worktree"
import { gitFailureCases } from "./git-failure-cases"
import { arenaRequest, waitForTurn, json, type PublicSnapshot } from "./harness"
import { cleanup, headers, setup, start } from "./storage-harness"

afterEach(cleanup)

async function expectBlocked(root: string, chatID: string, code = "arena_git_corruption") {
  const retry = await arenaRequest(`/arena/chats/${chatID}/turns`, {
    method: "POST",
    headers: headers(root),
    body: JSON.stringify({ prompt: "task" }),
  })
  expect(await retry.json()).toMatchObject({ data: { code } })
}

async function objectLocation(root: string, oid: string, packed: boolean) {
  const objects = path.join(root, ".git/objects")
  if (!packed) return { file: path.join(objects, oid.slice(0, 2), oid.slice(2)), offset: -1, header: 0 }
  await $`git repack -ad`.cwd(root).quiet()
  const name = (await readdir(path.join(objects, "pack"))).find((name) => name.endsWith(".idx"))!
  const index = path.join(objects, "pack", name)
  const listing = (await $`git verify-pack -v ${index}`.cwd(root).quiet()).text()
  const row = listing
    .split("\n")
    .find((line) => line.startsWith(oid))!
    .split(/\s+/)
  return { file: index.replace(/\.idx$/, ".pack"), header: Number(row[4]), offset: Number(row[4]) + Number(row[3]) - 1 }
}

test.each(["loose", "packed"])(
  "a corrupt %s project blob stops repeated starts until repaired",
  async (kind) => {
    const { root, store, router, chatID, sessionID } = await setup()
    try {
      const oid = (await $`git rev-parse HEAD:README.md`.cwd(root).quiet()).text().trim()
      const { file, offset } = await objectLocation(root, oid, kind === "packed")
      const bytes = await readFile(file)
      const damaged = Buffer.from(bytes)
      damaged[offset < 0 ? damaged.length - 1 : offset] ^= 1
      await chmod(file, 0o600)
      await writeFile(file, damaged)
      const turnID = await start(store, root, chatID)
      const turn = await waitForTurn(store, turnID, "discarded")
      expect(turn.resolution).toMatchObject({ kind: "aborted", reason: "arena_git_corruption" })
      for (const run of await store.runsForTurn(turnID)) expect(run.error).toContain("git fsck")
      const count = (await store.chat(chatID))?.turnCount
      await expectBlocked(root, chatID)
      expect((await store.chat(chatID))?.turnCount).toBe(count)
      expect(await readFile(file)).toEqual(damaged)
      await writeFile(file, bytes)
      const repaired = await start(store, root, chatID)
      await waitForTurn(store, repaired, "awaiting_vote")
    } finally {
      router.restore()
      await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
        () => undefined,
      )
    }
  },
  180_000,
)

test.each(["checksum", "wrong contents"])(
  "corruption first encountered importing a result blocks the next draw (%s)",
  async (damage) => {
    const { root, store, router, chatID } = await setup()
    try {
      // The stub writes "work" in each contestant. Force index-pack to compare the incoming
      // blob with an existing, damaged copy in the checkout during the result fetch.
      await $`git config fetch.unpackLimit 1`.cwd(root).quiet()
      const oid = (await $`echo work | git hash-object -w --stdin`.cwd(root).quiet()).text().trim()
      const { file } = await objectLocation(root, oid, false)
      const bytes = await readFile(file)
      const damaged = Buffer.from(bytes)
      damaged[damaged.length - 1] ^= 1
      const other = (await $`echo fake | git hash-object -w --stdin`.cwd(root).quiet()).text().trim()
      const replacement = await readFile((await objectLocation(root, other, false)).file)
      const transition = store.transitionTurn.bind(store)
      store.transitionTurn = async (id, state, at) => {
        if (state === "worktrees_ready") {
          await writeFile(file + ".fixture", damage === "checksum" ? damaged : replacement)
          await rename(file + ".fixture", file)
        }
        return transition(id, state, at)
      }
      const turnID = await start(store, root, chatID)
      await waitForTurn(store, turnID, "awaiting_stop_resolution")
      const runs = await store.runsForTurn(turnID)
      expect(runs.map((run) => run.error)).toEqual([expect.stringContaining(oid), expect.stringContaining(oid)])
      if (damage === "wrong contents") expect(runs[0]?.error).toContain("SHA1 COLLISION FOUND WITH")
      const discard = await arenaRequest(`/arena/turns/${turnID}/stop-resolution`, {
        method: "POST",
        headers: headers(root),
        body: JSON.stringify({ revision: 0, resolution: "discard" }),
      })
      expect(discard.ok).toBe(true)
      const count = (await store.chat(chatID))?.turnCount
      await expectBlocked(root, chatID)
      await expectBlocked(root, chatID)
      expect((await store.chat(chatID))?.turnCount).toBe(count)
    } finally {
      router.restore()
    }
  },
  180_000,
)

test.each(["checkout", "private", "HEAD", "HEAD^{tree}"])(
  "a late setup failure handles damage to the %s copy",
  async (location) => {
    const { root, store, router, chatID, sessionID } = await setup()
    try {
      const revision = location.startsWith("HEAD") ? location : "HEAD:README.md"
      const oid = (await $`git rev-parse ${revision}`.cwd(root).quiet()).text().trim()
      const { file } = await objectLocation(root, oid, false)
      const bytes = await readFile(file)
      const update = store.updateRun.bind(store)
      let injected = false
      store.updateRun = async (id, patch) => {
        if (patch.readyAt && !injected) {
          injected = true
          const worktree = (await store.run(id))!.worktree
          const source = location === "private" ? worktree : root
          const target =
            location === "private" ? path.join(hostRepoPath(worktree), "objects", oid.slice(0, 2), oid.slice(2)) : file
          // Replace the file so even a hard-linked private copy cannot damage the checkout.
          await writeFile(target + ".empty", "")
          await rename(target + ".empty", target)
          const probe = await $`git cat-file -p ${oid}`
            .cwd(source)
            .env({ ...process.env, LC_ALL: "C" })
            .quiet()
            .nothrow()
          throw new Error(probe.stderr.toString())
        }
        return update(id, patch)
      }
      const failed = await waitForTurn(store, await start(store, root, chatID), "discarded")
      expect(failed.resolution).toMatchObject({ kind: "aborted", reason: "arena_git_corruption" })
      if (location !== "private") {
        await expectBlocked(root, chatID)
        await writeFile(file, bytes)
      }
      expect(await readFile(file)).toEqual(bytes)
      await waitForTurn(store, await start(store, root, chatID), "awaiting_vote")
    } finally {
      router.restore()
      await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
        () => undefined,
      )
    }
  },
  180_000,
)

test.each(["HEAD", "HEAD^{tree}", "initial commit"])(
  "damaged %s reports corruption before a draw and recovers after repair",
  async (revision) => {
    const { root, store, router, chatID, sessionID } = await setup()
    const snapshot = async () =>
      (await json<PublicSnapshot>(await arenaRequest(`/arena/sessions/${sessionID}`, { headers: headers(root) }))).chat
    try {
      if (revision === "initial commit") await $`git commit --allow-empty -qm next`.cwd(root).quiet()
      const ref = revision === "initial commit" ? "HEAD~1" : revision
      const oid = (await $`git rev-parse ${ref}`.cwd(root).quiet()).text().trim()
      const { file } = await objectLocation(root, oid, false)
      const bytes = await readFile(file)
      await chmod(file, 0o600)
      await writeFile(file, bytes.subarray(0, bytes.length / 2))
      const blocked = await snapshot()
      expect(blocked.status).toBe("blocked")
      expect(blocked.blockedReason).toContain("git fsck")
      expect(blocked.blockedReason).not.toContain("location")
      expect(blocked.blockedReason).not.toContain(oid)
      await expectBlocked(root, chatID)
      expect(await store.turnsForChat(chatID)).toEqual([])
      await writeFile(file, bytes)
      expect((await snapshot()).status).toBe("ready")
      await waitForTurn(store, await start(store, root, chatID), "awaiting_vote")
    } finally {
      router.restore()
      await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
        () => undefined,
      )
    }
  },
  180_000,
)

test.each(["vote", "discard"])(
  "damage during %s keeps the result recoverable after repair",
  async (decision) => {
    const { root, store, router, chatID } = await setup()
    try {
      const turnID = await start(store, root, chatID)
      const turn = await waitForTurn(store, turnID, "awaiting_vote")
      const winner = (await store.runsForTurn(turnID)).find((run) => run.side === "a")!
      const head = (await $`git rev-parse HEAD`.cwd(root).quiet()).text().trim()
      const oid = decision === "vote" ? winner.rawHead! : head
      expect(oid).toBeTruthy()
      const { file } = await objectLocation(root, oid, false)
      const bytes = await readFile(file)
      await writeFile(file + ".broken", "")
      await rename(file + ".broken", file)
      const post = (action: string, body: object) =>
        arenaRequest(`/arena/turns/${turnID}/${action}`, {
          method: "POST",
          headers: headers(root),
          body: JSON.stringify(body),
        })
      const revision = turn.decisionRevision ?? 0
      if (decision === "discard") {
        await json<PublicSnapshot>(
          await post("stop-resolution", { revision, resolution: "discard", discardReason: "both_wrong" }),
        )
        await waitForTurn(store, turnID, "discarded")
        await expectBlocked(root, chatID)
        await writeFile(file, bytes)
        await waitForTurn(store, await start(store, root, chatID), "awaiting_vote")
      } else {
        await json<PublicSnapshot>(await post("vote", { vote: "a", context: { revision, early: false } }))
        const failed = await waitForTurn(store, turnID, "application_failed")
        expect(failed.gitApplication?.reason).toContain("git fsck")
        expect(failed.gitApplication?.reason).not.toContain(oid)
        await writeFile(file, bytes)
        await json<PublicSnapshot>(await post("retry-resolution", {}))
        await waitForTurn(store, turnID, "complete")
      }
    } finally {
      router.restore()
    }
  },
  180_000,
)

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a vote refused write access keeps the selected side for retry",
  async () => {
    const { root, store, router, chatID } = await setup()
    try {
      const turnID = await start(store, root, chatID)
      const turn = await waitForTurn(store, turnID, "awaiting_vote")
      const dir = path.join(root, ".git", refRoot(turn))
      const { mode } = await stat(dir)
      await chmod(dir, 0o555)
      try {
        await json<PublicSnapshot>(
          await arenaRequest(`/arena/turns/${turnID}/vote`, {
            method: "POST",
            headers: headers(root),
            body: JSON.stringify({ vote: "a", context: { revision: turn.decisionRevision ?? 0, early: false } }),
          }),
        )
        const failed = await waitForTurn(store, turnID, "application_failed")
        expect(failed.gitApplication?.reason).toContain("write access")
        expect(failed.gitApplication?.reason).not.toContain(refRoot(turn))
        expect(failed.appliedSide).toBe("a")
      } finally {
        await chmod(dir, mode)
      }
      await json<PublicSnapshot>(
        await arenaRequest(`/arena/turns/${turnID}/retry-resolution`, {
          method: "POST",
          headers: headers(root),
          body: "{}",
        }),
      )
      await waitForTurn(store, turnID, "complete")
    } finally {
      router.restore()
    }
  },
  180_000,
)

test.each(gitFailureCases)(
  "reports a setup failure for $detail",
  async ({ detail, code }) => {
    const { root, store, router, chatID } = await setup()
    try {
      const transition = store.transitionTurn.bind(store)
      store.transitionTurn = async (id, state, at) => {
        if (state === "worktrees_ready") throw new Error(detail)
        return transition(id, state, at)
      }
      const id = await start(store, root, chatID)
      const failed = await waitForTurn(store, id, "discarded")
      expect(failed.resolution).toMatchObject({ kind: "aborted", reason: code })
      const runs = await store.runsForTurn(id)
      expect(runs).toHaveLength(2)
      for (const run of runs) {
        expect(run.error).toContain("git fsck")
        expect(run.error).not.toContain(detail)
      }
    } finally {
      router.restore()
    }
  },
  180_000,
)

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable object prompts a retry and the battle starts once permissions are restored",
  async () => {
    const { root, store, router, chatID } = await setup()
    const oid = (await $`echo unused | git hash-object -w --stdin`.cwd(root).quiet()).text().trim()
    const { file } = await objectLocation(root, oid, false)
    try {
      const transition = store.transitionTurn.bind(store)
      store.transitionTurn = async (id, state, at) => {
        if (state === "worktrees_ready") {
          store.transitionTurn = transition
          await chmod(file, 0)
          throw new Error("fatal: SHA1 COLLISION FOUND")
        }
        return transition(id, state, at)
      }
      const failed = await waitForTurn(store, await start(store, root, chatID), "discarded")
      expect(failed.resolution).toMatchObject({ kind: "aborted", reason: "arena_git_corruption" })
      await expectBlocked(root, chatID, "arena_git_check_failed")
      expect(await store.turnsForChat(chatID)).toHaveLength(1)
      // The contestants need read access to copy the whole project, including dangling objects.
      await chmod(file, 0o444)
      await waitForTurn(store, await start(store, root, chatID), "awaiting_vote")
    } finally {
      router.restore()
      await chmod(file, 0o444)
    }
  },
  180_000,
)

async function checkPackRepair(sidecars: "none" | "pack" | "mixed") {
  const { root, store, router, chatID, sessionID } = await setup()
  try {
    const oid = (await $`git rev-parse HEAD:README.md`.cwd(root).quiet()).text().trim()
    const { file, header } = await objectLocation(root, oid, true)
    const bytes = await readFile(file)
    const sidecar = path.join(path.dirname(file), "._" + path.basename(file))
    if (sidecars !== "none") {
      await writeFile(sidecar, "pack metadata")
      await writeFile(sidecar.replace(/\.pack$/, ".idx"), sidecars === "mixed" ? "short" : "index metadata".repeat(128))
    }
    if (sidecars === "mixed") {
      const loose = (await $`echo extra | git hash-object -w --stdin`.cwd(root).quiet()).text().trim()
      await writeFile(path.join(root, ".git/objects", loose.slice(0, 2), "._" + loose.slice(2)), "metadata")
      await writeFile(path.join(root, ".git/refs/heads/._branch"), Buffer.from([0, 5, 22, 7]))
    }
    const transition = store.transitionTurn.bind(store)
    let injected = false
    store.transitionTurn = async (id, state, at) => {
      if (state === "worktrees_ready" && !injected) {
        injected = true
        const damaged = Buffer.from(bytes)
        // Change the entry type without touching the compressed data.
        damaged[header] ^= 0x20
        await writeFile(file + ".fixture", damaged)
        await rename(file + ".fixture", file)
        throw new Error("fatal: SHA1 COLLISION FOUND")
      }
      return transition(id, state, at)
    }
    const failed = await waitForTurn(store, await start(store, root, chatID), "discarded")
    expect(failed.resolution).toMatchObject({ kind: "aborted", reason: "arena_git_corruption" })
    for (let i = 0; i < 3; i++) await expectBlocked(root, chatID)
    expect(await store.turnsForChat(chatID)).toHaveLength(1)
    await writeFile(file, bytes)
    await waitForTurn(store, await start(store, root, chatID), "awaiting_vote")
    if (sidecars !== "none") expect(await readFile(sidecar, "utf8")).toBe("pack metadata")
  } finally {
    router.restore()
    await arenaRequest(`/arena/sessions/${sessionID}/archive`, { method: "POST", headers: headers(root) }).catch(
      () => undefined,
    )
  }
}

test(
  "an unnamed collision keeps blocking for a damaged pack header until repair",
  () => checkPackRepair("none"),
  180_000,
)
test("a repaired pack with AppleDouble files allows another battle", () => checkPackRepair("pack"), 180_000)
test("a repaired pack with mixed AppleDouble metadata allows another battle", () => checkPackRepair("mixed"), 180_000)
