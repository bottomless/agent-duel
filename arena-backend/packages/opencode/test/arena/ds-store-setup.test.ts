import { $ } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import {
  applyIgnoredResync,
  createIgnoredContentSnapshot,
  ignoredRootsMismatch,
  listIgnoredRoots,
  planIgnoredResync,
  type CopyManifest,
  type RootObservation,
} from "@/arena/copy-snapshot"
import { cloneTree, copyDirectory } from "@/util/copy-tree"

// macOS Finder writes `.DS_Store` into any folder someone browses, and most macOS developers ignore
// it in their global gitignore. A side's setup plans the ignored roots to copy, copies them, then
// checks the side holds exactly those roots. One Finder wrote while a 4-minute copy ran failed the
// battle with "extra .DS_Store".

const quiet: RootObservation = { complete: true, changed: new Set() }

let previousGlobal: string | undefined

beforeAll(async () => {
  // The developer's global gitignore, made explicit so the machine's own file does not decide.
  const home = await mkdtemp(join(tmpdir(), "arena-ds-store-global-"))
  await writeFile(join(home, "gitignore_global"), ".DS_Store\n")
  // Git reads a backslash in a config value as an escape, so a Windows path is written with forward
  // slashes, which Windows Git accepts; otherwise every Git call fails with "bad config line".
  const excludes = join(home, "gitignore_global").replaceAll("\\", "/")
  await writeFile(join(home, "gitconfig"), `[core]\n\texcludesFile = ${excludes}\n`)
  previousGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig")
})

afterAll(() => {
  if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
  else process.env.GIT_CONFIG_GLOBAL = previousGlobal
})

/** A checkout with an ignored build folder and a `.DS_Store` Finder already left in it. */
async function checkout() {
  const root = await mkdtemp(join(tmpdir(), "arena-ds-store-checkout-"))
  await $`git init -q ${root}`.env(process.env)
  await $`git -C ${root} config user.email arena@example.test`.env(process.env)
  await $`git -C ${root} config user.name Arena`.env(process.env)
  await writeFile(join(root, "tracked.txt"), "tracked\n")
  await writeFile(join(root, ".gitignore"), "dist/\n")
  await mkdir(join(root, "docs"))
  await writeFile(join(root, "docs", "notes.md"), "notes\n")
  await $`git -C ${root} add tracked.txt .gitignore docs/notes.md`.env(process.env)
  await $`git -C ${root} commit -qm initial`.env(process.env)
  await mkdir(join(root, "dist", "assets"), { recursive: true })
  for (let index = 0; index < 50; index++) {
    await writeFile(join(root, "dist", "assets", `chunk-${index}.js`), `chunk ${index}\n`)
  }
  await writeFile(join(root, "docs", ".DS_Store"), "finder checkout\n")
  return root
}

/** A fresh side: the checkout's tracked files and none of its ignored content yet. */
async function side(root: string) {
  const directory = join(await mkdtemp(join(tmpdir(), "arena-ds-store-side-")), "side")
  await $`git clone -q ${root} ${directory}`.env(process.env)
  return directory
}

/** Plan and copy the side's ignored content, running `during` once the first root starts cloning. */
async function sync(directory: string, manifest: CopyManifest, during?: () => Promise<void>) {
  const plan = await planIgnoredResync({
    targetRoot: directory,
    manifest,
    slotRoots: await listIgnoredRoots(directory),
    canonical: quiet,
    slot: quiet,
  })
  let ran = false
  const trash = join(await mkdtemp(join(tmpdir(), "arena-ds-store-trash-")), "trash")
  await applyIgnoredResync({
    targetRoot: directory,
    manifest,
    plan,
    trash,
    // One root at a time, so `during` lands before any root is cloned.
    concurrency: 1,
    clone: async (source, target, options) => {
      if (!ran && during) {
        ran = true
        await during()
      }
      return cloneTree(source, target, options)
    },
  })
  return plan
}

const setupCheck = async (directory: string, manifest: CopyManifest) =>
  ignoredRootsMismatch(await listIgnoredRoots(directory), manifest)

describe("a .DS_Store Finder writes into a side's folder during setup", () => {
  test("the checkout's own .DS_Store files are ignored content the side copies", async () => {
    const root = await checkout()
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => [entry.relativePath, entry.state])).toEqual([
      ["dist", "copied"],
      ["docs/.DS_Store", "copied"],
    ])
  })

  test("one already there when the plan is made is binned", async () => {
    const root = await checkout()
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = await side(root)
    await writeFile(join(directory, ".DS_Store"), "finder side\n")
    const plan = await sync(directory, manifest)
    expect(plan.discard).toEqual([".DS_Store"])
    expect(await setupCheck(directory, manifest)).toEqual({ extra: [], missing: [] })
  })

  test("one written while the copy runs does not fail setup", async () => {
    const root = await checkout()
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = await side(root)
    // The user opens the side's folder in Finder while its ignored content is still copying.
    await sync(directory, manifest, () => writeFile(join(directory, ".DS_Store"), "finder side\n"))
    expect(await listIgnoredRoots(directory)).toContain(".DS_Store")
    expect(await setupCheck(directory, manifest)).toEqual({ extra: [], missing: [] })
  })

  test("one planned for the bin that Finder removes first does not fail setup", async () => {
    const root = await checkout()
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = await side(root)
    const plan = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      slotRoots: [".DS_Store"],
      canonical: quiet,
      slot: quiet,
    })
    expect(plan.discard).toEqual([".DS_Store"])
    const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan })
    expect(applied.discarded).toBe(0)
    expect(await setupCheck(directory, manifest)).toEqual({ extra: [], missing: [] })
  })

  test("one Finder removes as soon as it is copied does not fail setup", async () => {
    const root = await checkout()
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = await side(root)
    const plan = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      slotRoots: [],
      canonical: quiet,
      slot: quiet,
    })
    const applied = await applyIgnoredResync({
      targetRoot: directory,
      manifest,
      plan,
      clone: async (source, target, options) =>
        source.endsWith(".DS_Store") ? "clonefile" : cloneTree(source, target, options),
    })
    expect([...applied.records.keys()]).toEqual(["dist"])
    expect(await setupCheck(directory, manifest)).toEqual({ extra: [], missing: [] })
  })

  test("a folder copied without one still counts as a complete copy", async () => {
    const root = await checkout()
    const finder = join(await realpath(root), "dist", ".DS_Store")
    await writeFile(finder, "finder\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = await side(root)
    const plan = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      slotRoots: [],
      canonical: quiet,
      slot: quiet,
    })
    const applied = await applyIgnoredResync({
      targetRoot: directory,
      manifest,
      plan,
      clone: async () => undefined,
      copy: async (source, target) => {
        if (!source.endsWith("dist")) return copyDirectory(source, target)
        await rm(finder)
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT", path: finder })
      },
    })
    expect(applied.leftOut).toEqual(["dist/.DS_Store"])
    expect([...applied.records.keys()]).toContain("dist")
  })

  test("one written into a planned folder is replaced by the copy", async () => {
    const root = await checkout()
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = await side(root)
    await sync(directory, manifest, () => writeFile(join(directory, "docs", ".DS_Store"), "finder side\n"))
    expect(await setupCheck(directory, manifest)).toEqual({ extra: [], missing: [] })
  })
})

describe("ignoredRootsMismatch", () => {
  const manifest = (...copied: string[]) =>
    ({ entries: copied.map((relativePath) => ({ relativePath, state: "copied" })) }) as unknown as CopyManifest

  test("leaves out the metadata file managers write, at any depth", () => {
    const listed = [".env", ".DS_Store", "src/._index.ts", "assets/Thumbs.db", "assets/desktop.ini", "dist/.ds_store"]
    expect(ignoredRootsMismatch(listed, manifest(".env"))).toEqual({ extra: [], missing: [] })
  })

  test("still fails on any other root the checkout does not have", () => {
    expect(ignoredRootsMismatch([".env ", "notes.DS_Store", "x._y"], manifest(".env"))).toEqual({
      extra: [".env ", "notes.DS_Store", "x._y"],
      missing: [".env"],
    })
  })

  test("leaves out a copied .DS_Store that is gone again, and no other missing root", () => {
    expect(ignoredRootsMismatch(["dist"], manifest("dist", "docs/.DS_Store", ".env"))).toEqual({
      extra: [],
      missing: [".env"],
    })
  })
})
