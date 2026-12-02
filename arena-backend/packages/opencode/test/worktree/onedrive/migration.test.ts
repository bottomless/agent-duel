import { describe, expect, test } from "bun:test"
import { existsSync } from "fs"
import { mkdir, readdir, readFile, writeFile } from "fs/promises"
import path from "path"
import { EXCLUDED_ATTRIBUTES } from "@/worktree/onedrive/exclusion"
import {
  drainTree,
  excludeOldCopies,
  keptEntries,
  OLD_COPY_EXCLUDE,
  OLD_COPY_PREFIX,
  oldCopies,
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
  /** OneDrive as seen through Win32: the renamed copy drops out of sync for a moment. */
  function oneDrive(options: { excludesNewFolder: boolean; processesRename?: boolean }) {
    const poll = virtualPoll()
    const files: Win32Files = {
      attributes: (target) =>
        path.basename(target) === ".agent-duel" && options.excludesNewFolder
          ? DIRECTORY | EXCLUDED_ATTRIBUTES
          : DIRECTORY,
      setAttributes: () => true,
      placeholder: () => ({
        pinState: 0,
        inSync: options.processesRename === false || poll.elapsed() < 1_500 ? 0 : 1,
      }),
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
