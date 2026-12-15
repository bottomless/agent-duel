import { afterEach, describe, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { readdir } from "fs/promises"
import os from "os"
import path from "path"
import { discardContents, discardTree, sweepTrash, TRASH_DIRNAME, trashFor } from "@/util/discard-tree"

const roots: string[] = []

function workspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), "discard-tree-"))
  roots.push(root)
  return root
}

/** A directory with something in it, so a rename cannot be mistaken for removing an empty one. */
function tree(root: string, name: string) {
  const directory = path.join(root, name)
  mkdirSync(path.join(directory, "nested"), { recursive: true })
  writeFileSync(path.join(directory, "nested", "file.txt"), "contents")
  return directory
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("discardTree", () => {
  test("frees the path and keeps the contents under the trash", async () => {
    const root = workspace()
    const directory = tree(root, "worktree")

    const grave = await discardTree(directory)

    expect(grave).toBeDefined()
    expect(existsSync(directory)).toBe(false)
    expect(existsSync(path.join(grave!, "nested", "file.txt"))).toBe(true)
    expect(path.dirname(grave!)).toBe(trashFor(directory))
  })

  test("takes the same path twice without the second colliding with the first", async () => {
    const root = workspace()

    const first = await discardTree(tree(root, "worktree"))
    const second = await discardTree(tree(root, "worktree"))

    expect(first).not.toBe(second)
    expect(existsSync(first!)).toBe(true)
    expect(existsSync(second!)).toBe(true)
    expect(await readdir(path.join(root, TRASH_DIRNAME))).toHaveLength(2)
  })

  // Callers fall back to deleting in place on this, so it has to be reported rather than thrown.
  test("reports failure instead of raising when there is nothing to move", async () => {
    const root = workspace()
    expect(await discardTree(path.join(root, "absent"))).toBeUndefined()
  })
})

/** A process working in `directory` until it is killed, the way a terminal opened there holds it. */
async function holdDirectory(directory: string) {
  const holder = spawn("ping", ["-n", "60", "127.0.0.1"], { cwd: directory, stdio: "ignore" })
  await new Promise((resolve, reject) => holder.once("spawn", resolve).once("error", reject))
  // The new process opens its working directory as it starts, a moment after `spawn`.
  await new Promise((resolve) => setTimeout(resolve, 500))
  return holder
}

async function release(holder: ChildProcess) {
  const exited = new Promise((resolve) => holder.once("exit", resolve))
  holder.kill()
  await exited
}

describe("discardContents", () => {
  test("moves everything inside into one grave and leaves the directory standing, empty", async () => {
    const root = workspace()
    const directory = tree(root, "worktree")
    writeFileSync(path.join(directory, ".git"), "gitdir: elsewhere\n")

    const moved = await discardContents(directory)

    expect(moved?.emptied).toBe(true)
    expect(await readdir(directory)).toEqual([])
    expect(path.dirname(moved!.grave)).toBe(trashFor(directory))
    expect((await readdir(moved!.grave)).toSorted()).toEqual([".git", "nested"])
  })

  test("reports failure instead of raising when there is nothing to read", async () => {
    expect(await discardContents(path.join(workspace(), "absent"))).toBeUndefined()
  })

  // What a battle met in production: a process working in the slot keeps Windows from moving it.
  test.skipIf(process.platform !== "win32")(
    "empties a directory a process works in, which cannot be moved",
    async () => {
      const root = workspace()
      const directory = tree(root, "worktree")
      const holder = await holdDirectory(directory)
      try {
        expect(await discardTree(directory)).toBeUndefined()

        const moved = await discardContents(directory)

        expect(moved?.emptied).toBe(true)
        expect(await readdir(directory)).toEqual([])
        expect(existsSync(path.join(moved!.grave, "nested", "file.txt"))).toBe(true)
      } finally {
        await release(holder)
      }
    },
  )

  test.skipIf(process.platform !== "win32")("says so when what a process works in cannot be moved", async () => {
    const root = workspace()
    const directory = tree(root, "worktree")
    const holder = await holdDirectory(path.join(directory, "nested"))
    try {
      const moved = await discardContents(directory)

      expect(moved?.emptied).toBe(false)
      expect(await readdir(directory)).toEqual(["nested"])
    } finally {
      await release(holder)
    }
  })
})

describe("sweepTrash", () => {
  test("clears what an earlier process left behind", async () => {
    const root = workspace()
    await discardTree(tree(root, "one"))
    await discardTree(tree(root, "two"))
    const trash = path.join(root, TRASH_DIRNAME)

    expect(await sweepTrash(trash)).toBe(2)
    expect(await readdir(trash)).toHaveLength(0)
  })

  test("says nothing was cleared when the trash has never been used", async () => {
    expect(await sweepTrash(path.join(workspace(), TRASH_DIRNAME))).toBe(0)
  })

  // Git writes its objects read-only. On a FAT32 or exFAT drive Bun's rm refuses those (EPERM).
  test("clears a tree whose files are read-only, as git leaves its objects", async () => {
    const root = workspace()
    const host = tree(root, "generation-1-a.git")
    const object = path.join(host, "nested", "object")
    writeFileSync(object, "blob")
    chmodSync(object, 0o444)
    const grave = await discardTree(host)

    expect(await sweepTrash(trashFor(host))).toBe(1)
    expect(existsSync(grave!)).toBe(false)
  })
})
