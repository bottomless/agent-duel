import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, symlinkSync } from "fs"
import { mkdir, readFile, writeFile } from "fs/promises"
import path from "path"
import { fallbackStatePath, resetFallbackCache } from "@/worktree/onedrive/fallback"
import {
  drainTree,
  excludeOldCopies,
  keptEntries,
  moveToFallback,
  OLD_COPY_EXCLUDE,
  OLD_COPY_PREFIX,
  oldCopies,
  rebuildableEntries,
  type Win32Files,
} from "@/worktree/onedrive/migration"
import { FILE_ATTRIBUTE_READONLY } from "@/worktree/onedrive/native"
import { tempDirectory, virtualPoll } from "./fakes"

const DIRECTORY = 0x10

async function tree(root: string, files: readonly string[]) {
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), file)
  }
}

describe("keptEntries", () => {
  test("keeps the user's worktrees and anything unknown, nothing Arena rebuilds", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [
      ".eslintrc.json",
      "clone-probe-1/x",
      "notes.txt",
      "worktrees/0123456789abcdef/generation-1-a/a.ts",
      "worktrees/_spares/spare-1/a.ts",
      "worktrees/.trash/old/a.ts",
      "worktrees/.staging/s/a.ts",
      "worktrees/abcd1234/a.ts",
    ])
    expect((await keptEntries(tmp.path)).sort()).toEqual(["notes.txt", "worktrees/abcd1234"])
    expect((await rebuildableEntries(tmp.path)).sort()).toEqual(
      [
        ".eslintrc.json",
        "clone-probe-1",
        path.join("worktrees", ".staging"),
        path.join("worktrees", ".trash"),
        path.join("worktrees", "0123456789abcdef"),
        path.join("worktrees", "_spares"),
      ].sort(),
    )
  })

  test("finds nothing to rebuild in a state that holds only the user's worktrees", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, ["worktrees/abcd1234/a.ts"])
    expect(await rebuildableEntries(tmp.path)).toEqual([])
    expect(await rebuildableEntries(path.join(tmp.path, "missing"))).toEqual([])
  })
})

describe("excludeOldCopies", () => {
  test("adds the line once and keeps what the file had", async () => {
    await using tmp = await tempDirectory()
    const file = path.join(tmp.path, "info", "exclude")
    await mkdir(path.dirname(file))
    await writeFile(file, "# git ls-files --others --exclude-from=.git/info/exclude\n/.agent-duel/")
    await excludeOldCopies(tmp.path)
    await excludeOldCopies(tmp.path)
    expect(await readFile(file, "utf8")).toBe(
      `# git ls-files --others --exclude-from=.git/info/exclude\n/.agent-duel/\n${OLD_COPY_EXCLUDE}\n`,
    )
  })
})

describe("moveToFallback", () => {
  /** OneDrive as seen through Win32: every folder is in sync from `settlesAt` on. */
  function oneDrive(settlesAt = 0) {
    const poll = virtualPoll()
    const files: Win32Files = {
      attributes: () => DIRECTORY,
      setAttributes: () => true,
      placeholder: () => ({ pinState: 0, inSync: poll.elapsed() >= settlesAt ? 1 : 0 }),
    }
    return { files, poll }
  }

  async function project(tmp: string, files: readonly string[]) {
    const checkout = path.join(tmp, "app")
    const commonGitDir = path.join(checkout, ".git")
    await mkdir(commonGitDir, { recursive: true })
    await tree(checkout, files)
    return { checkout, commonGitDir, fallbackRoot: path.join(tmp, "projects") }
  }

  afterEach(() => resetFallbackCache())

  test("renames the whole folder away when the user has no worktrees in it", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, [".agent-duel/worktrees/0123456789abcdef/generation-1-a/a.ts"])
    const outcome = await moveToFallback(p.checkout, { ...oneDrive(), ...p, now: () => 42 })
    const old = path.join(p.checkout, `${OLD_COPY_PREFIX}42`)
    expect(outcome).toEqual({ kind: "moved", old, kept: 0 })
    expect(existsSync(path.join(p.checkout, ".agent-duel"))).toBe(false)
    expect(existsSync(path.join(old, "worktrees", "0123456789abcdef", "generation-1-a", "a.ts"))).toBe(true)
    expect(fallbackStatePath(p.checkout, p.fallbackRoot)).toStartWith(p.fallbackRoot)
    expect(await readFile(path.join(p.commonGitDir, "info", "exclude"), "utf8")).toBe(`${OLD_COPY_EXCLUDE}
`)
  })

  test("moves only what Arena rebuilds and leaves the user's worktrees in place", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, [
      ".agent-duel/worktrees/abcd1234/a.ts",
      ".agent-duel/worktrees/_spares/spare-1/a.ts",
    ])
    const outcome = await moveToFallback(p.checkout, { ...oneDrive(), ...p, now: () => 7 })
    const old = path.join(p.checkout, `${OLD_COPY_PREFIX}7`)
    expect(outcome).toEqual({ kind: "moved", old, kept: 1 })
    expect(existsSync(path.join(p.checkout, ".agent-duel", "worktrees", "abcd1234", "a.ts"))).toBe(true)
    expect(existsSync(path.join(p.checkout, ".agent-duel", "worktrees", "_spares"))).toBe(false)
    expect(existsSync(path.join(old, "worktrees", "_spares", "spare-1", "a.ts"))).toBe(true)
    expect(fallbackStatePath(p.checkout, p.fallbackRoot)).toBeDefined()
  })

  test("leaves no old copy when only the user's worktrees are there", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, [".agent-duel/worktrees/abcd1234/a.ts"])
    expect(await moveToFallback(p.checkout, { ...oneDrive(), ...p })).toEqual({
      kind: "moved",
      old: undefined,
      kept: 1,
    })
    expect(await oldCopies(p.checkout)).toEqual([])
    expect(fallbackStatePath(p.checkout, p.fallbackRoot)).toBeDefined()
  })

  test("waits for OneDrive to finish with the folder before moving it", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, [".agent-duel/clone-probe-1/x"])
    const { files, poll } = oneDrive(20_000)
    expect((await moveToFallback(p.checkout, { files, poll, ...p, now: () => 1 })).kind).toBe("moved")
    expect(poll.elapsed()).toBeGreaterThanOrEqual(20_000)
  })

  test("leaves the folder alone while OneDrive is still busy with it", async () => {
    await using tmp = await tempDirectory()
    const p = await project(tmp.path, [".agent-duel/a.txt"])
    const outcome = await moveToFallback(p.checkout, { ...oneDrive(Infinity), ...p, settleTimeoutMs: 10_000 })
    expect(outcome.kind).toBe("postponed")
    expect(existsSync(path.join(p.checkout, ".agent-duel", "a.txt"))).toBe(true)
    expect(await oldCopies(p.checkout)).toEqual([])
    expect(fallbackStatePath(p.checkout, p.fallbackRoot)).toBeUndefined()
  })
})

describe("drainTree", () => {
  const PACE = { filesPerBatch: 3, batchIntervalMs: 30_000, folderIntervalMs: 8_000 }
  const FILES = ["a", "b", "c", "d/e", "d/f", "d/g/h"]

  function win32(readOnly: Set<string>) {
    const cleared: string[] = []
    return {
      cleared,
      files: {
        attributes: (target: string) => (readOnly.has(target) ? DIRECTORY | FILE_ATTRIBUTE_READONLY : DIRECTORY),
        setAttributes: (target: string, attributes: number) => {
          cleared.push(target)
          if (!(attributes & FILE_ATTRIBUTE_READONLY)) readOnly.delete(target)
          return true
        },
      },
    }
  }

  test("deletes files a batch at a time, then folders one at a time", async () => {
    await using tmp = await tempDirectory()
    const root = path.join(tmp.path, "old")
    await tree(root, FILES)
    const poll = virtualPoll()
    const { files, cleared } = win32(new Set([path.join(root, "d")]))
    expect(await drainTree(root, { pace: PACE, files, poll })).toEqual({ files: 6, folders: 3, complete: true })
    expect(existsSync(root)).toBe(false)
    // One pause after the first three files, then one before each of the three folders.
    expect(poll.elapsed()).toBe(30_000 + 3 * 8_000)
    expect(cleared).toEqual([path.join(root, "d")])
  })

  test("removes a link to a folder without touching what it points at", async () => {
    await using tmp = await tempDirectory()
    const root = path.join(tmp.path, "old")
    const target = path.join(tmp.path, "elsewhere")
    await tree(root, ["a", "d/b"])
    await tree(target, ["keep", "deep/keep"])
    symlinkSync(target, path.join(root, "d", "link"), "junction")
    const { files } = win32(new Set())
    expect(await drainTree(root, { pace: PACE, files, poll: virtualPoll() })).toEqual({
      files: 3,
      folders: 2,
      complete: true,
    })
    expect(existsSync(path.join(target, "deep", "keep"))).toBe(true)
  })

  test("stops when aborted and finishes on the next call", async () => {
    await using tmp = await tempDirectory()
    const root = path.join(tmp.path, "old")
    await tree(root, FILES)
    const controller = new AbortController()
    const poll = { ...virtualPoll(), sleep: async () => controller.abort() }
    const { files } = win32(new Set())
    const first = await drainTree(root, { pace: PACE, files, poll, signal: controller.signal })
    expect(first).toEqual({ files: 3, folders: 0, complete: false })
    expect(existsSync(root)).toBe(true)
    expect(await drainTree(root, { pace: PACE, files, poll: virtualPoll() })).toEqual({
      files: 3,
      folders: 3,
      complete: true,
    })
  })
})
