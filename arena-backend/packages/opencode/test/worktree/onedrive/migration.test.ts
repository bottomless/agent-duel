import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync } from "fs"
import { mkdir, readdir, readFile, rm, writeFile } from "fs/promises"
import path from "path"
import { EXCLUDED_ATTRIBUTES } from "@/worktree/onedrive/exclusion"
import {
  drainTree,
  excludeOldCopies,
  keptEntries,
  OLD_COPY_EXCLUDE,
  OLD_COPY_PREFIX,
  oldCopies,
  rebuildableEntries,
  removeExcludedTree,
  swapLocalState,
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

describe("swapLocalState", () => {
  /**
   * OneDrive as seen through Win32: the renamed copy drops out of sync for a moment. `settlesAt`
   * keeps the folder out of sync until then; `restores` puts `.agent-duel` back, with an empty
   * folder in it, as soon as the rename is processed, excluded or synced.
   */
  function oneDrive(options: {
    excludesNewFolder: boolean
    processesRename?: boolean
    settlesAt?: number
    restores?: "excluded" | "synced"
  }) {
    const poll = virtualPoll()
    const renamedAt = new Map<string, number>()
    let restore = options.restores
    let restored: "excluded" | "synced" | undefined
    const files: Win32Files = {
      attributes: (target) => {
        if (path.basename(target) !== ".agent-duel") return DIRECTORY
        const excluded = restored ? restored === "excluded" : options.excludesNewFolder
        return excluded ? DIRECTORY | EXCLUDED_ATTRIBUTES : DIRECTORY
      },
      setAttributes: () => true,
      placeholder: (target) => {
        if (!path.basename(target).startsWith(OLD_COPY_PREFIX)) {
          return { pinState: 0, inSync: poll.elapsed() >= (options.settlesAt ?? 0) ? 1 : 0 }
        }
        // The synced folder OneDrive put back is gone once it is renamed away in turn.
        if (target.endsWith("-1")) restored = undefined
        const at = renamedAt.get(target) ?? poll.elapsed()
        renamedAt.set(target, at)
        const inSync = options.processesRename === false || poll.elapsed() - at < 1_500 ? 0 : 1
        if (inSync && restore) {
          mkdirSync(path.join(path.dirname(target), ".agent-duel", "worktrees", "generation-1-a"), { recursive: true })
          restored = restore
          restore = undefined
        }
        return { pinState: 0, inSync }
      },
    }
    return { files, poll }
  }

  test("renames the synced folder away and puts an excluded one in its place", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [".agent-duel/worktrees/abcd1234/a.ts"])
    const outcome = await swapLocalState(tmp.path, { ...oneDrive({ excludesNewFolder: true }), now: () => 42 })
    expect(outcome).toEqual({ kind: "swapped", old: path.join(tmp.path, `${OLD_COPY_PREFIX}42`) })
    expect(await readdir(path.join(tmp.path, ".agent-duel"))).toEqual([])
    expect(existsSync(path.join(tmp.path, `${OLD_COPY_PREFIX}42`, "worktrees", "abcd1234", "a.ts"))).toBe(true)
    expect(await oldCopies(tmp.path)).toEqual([path.join(tmp.path, `${OLD_COPY_PREFIX}42`)])
  })

  test("removes the new folder again when OneDrive does not exclude it", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [".agent-duel/a.txt"])
    const outcome = await swapLocalState(tmp.path, { ...oneDrive({ excludesNewFolder: false }), now: () => 7 })
    expect(outcome.kind).toBe("not-excluded")
    expect(existsSync(path.join(tmp.path, ".agent-duel"))).toBe(false)
    expect(existsSync(path.join(tmp.path, `${OLD_COPY_PREFIX}7`, "a.txt"))).toBe(true)
  })

  test("puts the folder back when OneDrive never takes the rename in", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [".agent-duel/a.txt"])
    const outcome = await swapLocalState(tmp.path, {
      ...oneDrive({ excludesNewFolder: true, processesRename: false }),
      renameTimeoutMs: 1_000,
    })
    expect(outcome.kind).toBe("postponed")
    expect(existsSync(path.join(tmp.path, ".agent-duel", "a.txt"))).toBe(true)
    expect(await oldCopies(tmp.path)).toEqual([])
  })

  test("waits for OneDrive to finish with the folder before renaming it", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [".agent-duel/worktrees/abcd1234/a.ts"])
    const { files, poll } = oneDrive({ excludesNewFolder: true, settlesAt: 20_000 })
    expect((await swapLocalState(tmp.path, { files, poll, now: () => 1 })).kind).toBe("swapped")
    // In sync at 20 s, quiet for 5 s, then the rename and 1.5 s for OneDrive to take it in.
    expect(poll.elapsed()).toBeGreaterThanOrEqual(26_500)
  })

  test("leaves the folder alone while OneDrive is still busy with it", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [".agent-duel/a.txt"])
    const outcome = await swapLocalState(tmp.path, {
      ...oneDrive({ excludesNewFolder: true, settlesAt: Infinity }),
      settleTimeoutMs: 10_000,
    })
    expect(outcome.kind).toBe("postponed")
    expect(existsSync(path.join(tmp.path, ".agent-duel", "a.txt"))).toBe(true)
    expect(await oldCopies(tmp.path)).toEqual([])
  })

  test("empties a .agent-duel OneDrive puts back once it is excluded", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [".agent-duel/worktrees/abcd1234/a.ts"])
    const outcome = await swapLocalState(tmp.path, {
      ...oneDrive({ excludesNewFolder: true, restores: "excluded" }),
      now: () => 3,
    })
    expect(outcome).toEqual({ kind: "swapped", old: path.join(tmp.path, `${OLD_COPY_PREFIX}3`) })
    expect(await readdir(path.join(tmp.path, ".agent-duel"))).toEqual([])
  })

  test("renames a synced .agent-duel OneDrive puts back away as well", async () => {
    await using tmp = await tempDirectory()
    await tree(tmp.path, [".agent-duel/worktrees/abcd1234/a.ts"])
    const outcome = await swapLocalState(tmp.path, {
      ...oneDrive({ excludesNewFolder: true, restores: "synced" }),
      now: () => 4,
    })
    expect(outcome).toEqual({ kind: "swapped", old: path.join(tmp.path, `${OLD_COPY_PREFIX}4`) })
    expect(await readdir(path.join(tmp.path, ".agent-duel"))).toEqual([])
    expect((await oldCopies(tmp.path)).sort()).toEqual([
      path.join(tmp.path, `${OLD_COPY_PREFIX}4`),
      path.join(tmp.path, `${OLD_COPY_PREFIX}4-1`),
    ])
  })

  test("postpones when there is nothing to rename", async () => {
    await using tmp = await tempDirectory()
    expect((await swapLocalState(tmp.path, oneDrive({ excludesNewFolder: true }))).kind).toBe("postponed")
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

describe("removeExcludedTree", () => {
  // Bun's recursive rm resolves with most of the tree left when another delete runs in it, as a
  // retired spare's background delete does while an Undo empties the pool.
  test("deletes a tree another delete is working in at the same time", async () => {
    await using tmp = await tempDirectory()
    for (let run = 0; run < 4; run++) {
      const root = path.join(tmp.path, `pool-${run}`)
      const grave = path.join(root, "_spares", ".trash", "spare-1")
      await tree(
        grave,
        Array.from({ length: 300 }, (_, index) => `d${index % 15}/sub/f${index}`),
      )
      const concurrent = rm(grave, { recursive: true, force: true }).catch(() => undefined)
      await removeExcludedTree(root)
      expect(existsSync(root)).toBe(false)
      await concurrent
    }
  })
})
