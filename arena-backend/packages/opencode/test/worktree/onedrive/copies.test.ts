import { describe, expect, test } from "bun:test"
import { execFileSync } from "child_process"
import { mkdir, stat, utimes, writeFile } from "fs/promises"
import path from "path"
import { copyIgnoredSeed, createIgnoredContentSnapshot } from "@/arena/copy-snapshot"
import { copyGitState } from "@/worktree/git-state"
import { COPY_TIME_SHIFT_MS, unmatchSyncedCopy } from "@/worktree/onedrive/copies"
import { EXCLUDED_ATTRIBUTES } from "@/worktree/onedrive/exclusion"
import { windowsNative } from "@/worktree/onedrive/native"
import { tempDirectory } from "./fakes"

const WHEN = new Date("2026-11-30T10:00:00.000Z")
const mtime = async (file: string) => (await stat(file)).mtimeMs

/** A tree whose every entry was last written at `WHEN`. */
async function tree(root: string) {
  await mkdir(path.join(root, "seed", "nested"), { recursive: true })
  await writeFile(path.join(root, "seed", ".env"), "KEY=1\n")
  await writeFile(path.join(root, "seed", "nested", "index"), "index\n")
  for (const entry of ["seed/nested/index", "seed/.env", "seed/nested", "seed"]) {
    await utimes(path.join(root, entry), WHEN, WHEN)
  }
  return path.join(root, "seed")
}

describe("unmatchSyncedCopy", () => {
  test("moves every time in a copy back when its folder is excluded", async () => {
    await using tmp = await tempDirectory()
    const seed = await tree(tmp.path)
    await unmatchSyncedCopy(seed, (file) => (file === tmp.path ? EXCLUDED_ATTRIBUTES | 0x10 : 0x10))
    const shifted = WHEN.getTime() - COPY_TIME_SHIFT_MS
    for (const entry of ["", ".env", "nested", "nested/index"]) {
      expect(await mtime(path.join(seed, entry))).toBe(shifted)
    }
  })

  test("leaves a copy outside an excluded folder as it is", async () => {
    await using tmp = await tempDirectory()
    const seed = await tree(tmp.path)
    await unmatchSyncedCopy(seed, () => 0x10)
    await unmatchSyncedCopy(path.join(seed, ".env"), () => undefined)
    expect(await mtime(path.join(seed, ".env"))).toBe(WHEN.getTime())
    expect(await mtime(seed)).toBe(WHEN.getTime())
  })

  test("ignores a target that is gone", async () => {
    await using tmp = await tempDirectory()
    await unmatchSyncedCopy(path.join(tmp.path, "missing"), () => EXCLUDED_ATTRIBUTES)
  })

  // NTFS hands both pin attributes to every item created under a folder that has them, as OneDrive's
  // excluded folder does, so a plain temp folder with them set stands in for the pool.
  test.skipIf(process.platform !== "win32")("gives a host copied into an excluded pool its own times", async () => {
    await using tmp = await tempDirectory()
    const checkout = path.join(tmp.path, "checkout")
    await mkdir(checkout)
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: checkout })
    await writeFile(path.join(checkout, "file.txt"), "checkout\n")
    execFileSync("git", ["add", "."], { cwd: checkout })
    const index = path.join(checkout, ".git", "index")
    await utimes(index, WHEN, WHEN)
    const pool = path.join(tmp.path, ".agent-duel")
    await mkdir(pool)
    const native = await windowsNative()
    expect(native?.setAttributes(pool, EXCLUDED_ATTRIBUTES | 0x10)).toBe(true)

    await copyGitState({ source: path.join(checkout, ".git"), target: path.join(pool, "spare.git") })

    expect(await mtime(path.join(pool, "spare.git", "index"))).toBe(WHEN.getTime() - COPY_TIME_SHIFT_MS)
    expect(await mtime(index)).toBe(WHEN.getTime())
  })

  test.skipIf(process.platform !== "win32")("gives a contestant's seeded .env its own times", async () => {
    await using tmp = await tempDirectory()
    const checkout = path.join(tmp.path, "checkout")
    await mkdir(checkout)
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: checkout })
    await writeFile(path.join(checkout, ".gitignore"), ".env\n")
    const env = path.join(checkout, ".env")
    await writeFile(env, "KEY=1\n")
    await utimes(env, WHEN, WHEN)
    const pool = path.join(tmp.path, ".agent-duel")
    await mkdir(path.join(pool, "generation-1-a"), { recursive: true })
    const native = await windowsNative()
    expect(native?.setAttributes(pool, EXCLUDED_ATTRIBUTES | 0x10)).toBe(true)

    const manifest = await createIgnoredContentSnapshot({ canonical: checkout })
    await copyIgnoredSeed({ targetRoot: path.join(pool, "generation-1-a"), manifest, trash: path.join(pool, ".trash") })

    expect(await mtime(path.join(pool, "generation-1-a", ".env"))).toBe(WHEN.getTime() - COPY_TIME_SHIFT_MS)
    expect(await mtime(env)).toBe(WHEN.getTime())
  })
})
