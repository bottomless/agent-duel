import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "fs"
import { mkdir, readFile, rm, writeFile } from "fs/promises"
import path from "path"
import { enableFallback, fallbackStatePath, resetFallbackCache } from "@/worktree/onedrive/fallback"
import { ORPHAN_GRACE_MS, sweepOrphans } from "@/worktree/onedrive/orphans"
import { tempDirectory } from "./fakes"

async function tree(root: string, files: readonly string[]) {
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), file)
  }
}

/** A OneDrive checkout with fallback state holding `files`, relative to its `.agent-duel`. */
async function project(tmp: string, name: string, files: readonly string[]) {
  const checkout = path.join(tmp, "OneDrive", name)
  await mkdir(checkout, { recursive: true })
  const root = path.join(tmp, "projects")
  const state = await enableFallback(checkout, root)
  await tree(state, files)
  return { checkout, root, state, directory: path.dirname(state) }
}

describe("sweepOrphans", () => {
  afterEach(() => resetFallbackCache())

  test("deletes a missing checkout's state only after the grace period", async () => {
    await using tmp = await tempDirectory()
    const gone = await project(tmp.path, "gone", ["worktrees/0123456789abcdef/generation-1-a/node_modules/x.js"])
    const kept = await project(tmp.path, "kept", ["worktrees/_spares/spare-1/a.ts"])
    await rm(gone.checkout, { recursive: true })
    let now = 1_000
    const sweep = () => sweepOrphans(gone.root, { now: () => now })

    expect((await sweep()).toSorted((a, b) => a.checkout.localeCompare(b.checkout))).toEqual([
      { checkout: gone.checkout, outcome: "waiting" },
      { checkout: kept.checkout, outcome: "present" },
    ])
    now += ORPHAN_GRACE_MS - 1
    expect((await sweep()).find((entry) => entry.checkout === gone.checkout)?.outcome).toBe("waiting")
    now += 1
    expect((await sweep()).find((entry) => entry.checkout === gone.checkout)?.outcome).toBe("deleted")
    expect(existsSync(gone.directory)).toBe(false)
    expect(fallbackStatePath(gone.checkout, gone.root)).toBeUndefined()
    expect(existsSync(path.join(kept.state, "worktrees", "_spares", "spare-1", "a.ts"))).toBe(true)
  })

  test("starts the clock again when the checkout comes back", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, "app", ["worktrees/_spares/spare-1/a.ts"])
    await rm(p.checkout, { recursive: true })
    let now = 1_000
    await sweepOrphans(p.root, { now: () => now })
    await mkdir(p.checkout)
    expect(await sweepOrphans(p.root, { now: () => now })).toEqual([{ checkout: p.checkout, outcome: "present" }])
    await rm(p.checkout, { recursive: true })
    now += ORPHAN_GRACE_MS
    expect(await sweepOrphans(p.root, { now: () => now })).toEqual([{ checkout: p.checkout, outcome: "waiting" }])
    expect(existsSync(p.state)).toBe(true)
  })

  test("keeps the user's own worktrees and deletes only what Arena rebuilds", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, "app", [
      "worktrees/abcd1234/notes.txt",
      "worktrees/0123456789abcdef/generation-1-a/a.ts",
      "clone-probe-1/x",
    ])
    await rm(p.checkout, { recursive: true })
    await writeFile(path.join(p.directory, "missing-since"), "1\n")
    expect(await sweepOrphans(p.root, { now: () => 1 + ORPHAN_GRACE_MS })).toEqual([
      { checkout: p.checkout, outcome: "kept-user-entries" },
    ])
    expect(await readFile(path.join(p.state, "worktrees", "abcd1234", "notes.txt"), "utf8")).toBe(
      "worktrees/abcd1234/notes.txt",
    )
    expect(existsSync(path.join(p.state, "worktrees", "0123456789abcdef"))).toBe(false)
    expect(existsSync(path.join(p.state, "clone-probe-1"))).toBe(false)
  })

  test("deletes nothing when it cannot list the state", async () => {
    await using tmp = await tempDirectory()
    // A file where the worktrees folder should be: listing it fails with something other than "not there".
    const p = await project(tmp.path, "app", ["clone-probe-1/x", "worktrees"])
    await rm(p.checkout, { recursive: true })
    await writeFile(path.join(p.directory, "missing-since"), "1\n")
    expect(await sweepOrphans(p.root, { now: () => 1 + ORPHAN_GRACE_MS })).toEqual([
      { checkout: p.checkout, outcome: "unreadable" },
    ])
    expect(existsSync(path.join(p.state, "clone-probe-1", "x"))).toBe(true)
    expect(fallbackStatePath(p.checkout, p.root)).toBeDefined()
  })

  test("leaves a missing checkout's state alone while a chat in it is working", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, "app", ["worktrees/_spares/spare-1/a.ts"])
    await rm(p.checkout, { recursive: true })
    await writeFile(path.join(p.directory, "missing-since"), "1\n")
    const outcome = await sweepOrphans(p.root, { now: () => 1 + ORPHAN_GRACE_MS, busy: async () => true })
    expect(outcome).toEqual([{ checkout: p.checkout, outcome: "busy" }])
    expect(existsSync(p.state)).toBe(true)
  })

  test("ignores folders with no checkout record", async () => {
    await using tmp = await tempDirectory()
    const root = path.join(tmp.path, "projects")
    await tree(path.join(root, "stray"), [".agent-duel/worktrees/_spares/a.ts"])
    expect(await sweepOrphans(root)).toEqual([])
    expect(existsSync(path.join(root, "stray", ".agent-duel"))).toBe(true)
  })
})
