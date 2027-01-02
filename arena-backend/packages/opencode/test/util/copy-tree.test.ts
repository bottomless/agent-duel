import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs"
import os from "os"
import path from "path"
import {
  canCloneDirectory,
  canHardlinkDirectory,
  cloneTree,
  copyDirectory,
  copyTree,
  isLinkableDependencyRoot,
  isSkippedDependencyEntry,
  linkDependencyTree,
} from "@/util/copy-tree"

const directories: string[] = []

function workspace() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "copy-tree-"))
  directories.push(directory)
  return directory
}

function write(root: string, relative: string, contents: string) {
  const target = path.join(root, relative)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, contents)
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("copyTree", () => {
  test("copies a nested tree and creates missing parents", async () => {
    const root = workspace()
    write(root, "source/lib/index.js", "module.exports = 1")

    const result = await copyTree(path.join(root, "source"), path.join(root, "nested/deep/target"))

    expect(result).not.toBe("skipped")
    expect(readFileSync(path.join(root, "nested/deep/target/lib/index.js"), "utf8")).toBe("module.exports = 1")
  })

  test("leaves an existing target alone", async () => {
    const root = workspace()
    write(root, "source/file.txt", "from source")
    write(root, "target/file.txt", "already here")

    expect(await copyTree(path.join(root, "source"), path.join(root, "target"))).toBe("skipped")
    expect(readFileSync(path.join(root, "target/file.txt"), "utf8")).toBe("already here")
  })

  test("the copy is independent of the source", async () => {
    const root = workspace()
    write(root, "source/file.txt", "original")
    await copyTree(path.join(root, "source"), path.join(root, "target"))

    writeFileSync(path.join(root, "source/file.txt"), "changed")

    expect(readFileSync(path.join(root, "target/file.txt"), "utf8")).toBe("original")
  })

  // Windows keeps no directory modes, and a file link there needs a privilege.
  test.skipIf(process.platform === "win32")(
    "keeps scoped packages, links, and directory modes and times when cloning child by child",
    async () => {
      const root = workspace()
      write(root, "source/plain/index.js", "plain")
      write(root, "source/@scope/pkg/index.js", "scoped")
      write(root, "source/.bin/.keep", "")
      symlinkSync("../plain/index.js", path.join(root, "source/.bin/plain"))
      chmodSync(path.join(root, "source/@scope"), 0o750)
      chmodSync(path.join(root, "source"), 0o755)
      const past = new Date("2001-02-03T04:05:06Z")
      utimesSync(path.join(root, "source/@scope"), past, past)
      utimesSync(path.join(root, "source"), past, past)

      const result = await copyTree(path.join(root, "source"), path.join(root, "target"))

      expect(result).not.toBe("skipped")
      expect(readFileSync(path.join(root, "target/plain/index.js"), "utf8")).toBe("plain")
      expect(readFileSync(path.join(root, "target/@scope/pkg/index.js"), "utf8")).toBe("scoped")
      expect(readlinkSync(path.join(root, "target/.bin/plain"))).toBe("../plain/index.js")
      expect(lstatSync(path.join(root, "target/.bin/plain")).isSymbolicLink()).toBe(true)
      expect(statSync(path.join(root, "target/@scope")).mode & 0o777).toBe(0o750)
      expect(statSync(path.join(root, "target")).mode & 0o777).toBe(0o755)
      if (result === "cloned") {
        expect(statSync(path.join(root, "target")).mtime.getTime()).toBe(past.getTime())
        expect(statSync(path.join(root, "target/@scope")).mtime.getTime()).toBe(past.getTime())
      }
    },
  )

  test("builds a staged tree outside the target and moves it in whole", async () => {
    const root = workspace()
    write(root, "source/plain/index.js", "plain")
    write(root, "source/@scope/pkg/index.js", "scoped")
    const staging = path.join(root, "staging")

    const method = await cloneTree(path.join(root, "source"), path.join(root, "target"), { staging })
    if (!method) return

    expect(readFileSync(path.join(root, "target/@scope/pkg/index.js"), "utf8")).toBe("scoped")
    expect(readdirSync(staging)).toEqual([])
  })

  // Non-CoW volumes (Windows NTFS, Linux ext4) have no clone to stop: `cloneTree` returns at once.
  test.skipIf(process.platform === "win32")(
    "stops a staged clone partway and leaves neither the target nor the staged tree",
    async () => {
      const root = workspace()
      if (!(await canCloneDirectory(root))) return
      for (let index = 0; index < 4000; index++) write(root, `source/pkg-${index}/index.js`, String(index))
      const staging = path.join(root, "staging")
      const controller = new AbortController()
      const stopped = new Error("stopped")
      const started = performance.now()
      const cloning = cloneTree(path.join(root, "source"), path.join(root, "target"), {
        staging,
        signal: controller.signal,
      })
      setTimeout(() => controller.abort(stopped), 20)

      await expect(cloning).rejects.toBe(stopped)
      expect(performance.now() - started).toBeLessThan(2_000)
      expect(() => lstatSync(path.join(root, "target"))).toThrow()
      for (let attempt = 0; attempt < 100 && readdirSync(staging).length > 0; attempt++) await Bun.sleep(20)
      expect(readdirSync(staging)).toEqual([])
    },
  )

  test("does not start a clone once stopped", async () => {
    const root = workspace()
    write(root, "source/file.txt", "text")
    const controller = new AbortController()
    controller.abort(new Error("stopped first"))

    await expect(
      cloneTree(path.join(root, "source"), path.join(root, "target"), { signal: controller.signal }),
    ).rejects.toThrow("stopped first")
    expect(() => lstatSync(path.join(root, "target"))).toThrow()
  })
})

describe("copyDirectory", () => {
  test("copies a tree with its empty directories and keeps links as links", async () => {
    const root = workspace()
    // A name robocopy has to be handed whole, as a contestant's project can have.
    const source = path.join(root, "şube dosyası", "node_modules")
    write(source, "pkg/lib/index.js", "module.exports = 1")
    write(source, ".bin/tool.cmd", "@echo tool")
    mkdirSync(path.join(source, "empty"))
    // npm links a workspace package with a junction on Windows, which needs no privilege.
    symlinkSync(path.join(source, "pkg"), path.join(source, "linked"), "junction")
    const target = path.join(root, "copy", "node_modules")
    mkdirSync(path.dirname(target))

    await copyDirectory(source, target)

    expect(readFileSync(path.join(target, "pkg/lib/index.js"), "utf8")).toBe("module.exports = 1")
    expect(readFileSync(path.join(target, ".bin/tool.cmd"), "utf8")).toBe("@echo tool")
    expect(readdirSync(path.join(target, "empty"))).toEqual([])
    expect(lstatSync(path.join(target, "linked")).isSymbolicLink()).toBe(true)
    expect(readFileSync(path.join(target, "linked/lib/index.js"), "utf8")).toBe("module.exports = 1")
  })

  test("copies a single file", async () => {
    const root = workspace()
    write(root, "source.txt", "one file")

    await copyDirectory(path.join(root, "source.txt"), path.join(root, "target.txt"))

    expect(readFileSync(path.join(root, "target.txt"), "utf8")).toBe("one file")
  })

  test("does not copy once stopped", async () => {
    const root = workspace()
    write(root, "source/file.txt", "never copied")
    const controller = new AbortController()
    controller.abort(new Error("stopped first"))

    await expect(
      copyDirectory(path.join(root, "source"), path.join(root, "target"), controller.signal),
    ).rejects.toThrow()
  })

  test("stops an in-progress plain copy and removes the partial target", async () => {
    const root = workspace()
    const payload = "export const value = 1\n".repeat(512)
    for (let index = 0; index < 600; index++) {
      write(root, `source/pkg-${index}/index.js`, payload)
    }
    const controller = new AbortController()
    const stopped = new Error("copy stopped")
    const copying = copyDirectory(path.join(root, "source"), path.join(root, "target"), controller.signal)
    setTimeout(() => controller.abort(stopped), 5)

    await expect(copying).rejects.toThrow()
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        lstatSync(path.join(root, "target"))
        await Bun.sleep(20)
      } catch {
        break
      }
    }
    expect(() => lstatSync(path.join(root, "target"))).toThrow()
  }, 20_000)
})

describe("linkDependencyTree", () => {
  test("recognizes package dependency roots and transient bundler cache folders", () => {
    expect(isLinkableDependencyRoot("node_modules")).toBe(true)
    expect(isLinkableDependencyRoot("packages/app/node_modules")).toBe(true)
    expect(isLinkableDependencyRoot(".venv")).toBe(true)
    expect(isLinkableDependencyRoot("services/api/venv")).toBe(true)
    expect(isLinkableDependencyRoot("ios/Pods")).toBe(true)
    expect(isLinkableDependencyRoot("dist")).toBe(false)
    expect(isLinkableDependencyRoot("target")).toBe(false)
    expect(isLinkableDependencyRoot(".next")).toBe(false)

    expect(isSkippedDependencyEntry(".cache")).toBe(true)
    expect(isSkippedDependencyEntry(".cache/babel/entry.json")).toBe(true)
    expect(isSkippedDependencyEntry(".tmp/tsconfig.app.tsbuildinfo")).toBe(true)
    expect(isSkippedDependencyEntry(".vite/deps/_metadata.json")).toBe(true)
    expect(isSkippedDependencyEntry("pkg/.cache/keep.json")).toBe(false)
  })

  test("hardlinks package files while copying mutable root manifests and skipping bundler caches", async () => {
    const root = workspace()
    expect(await canHardlinkDirectory(root)).toBe(true)
    const canonical = path.join(root, "canonical")
    const source = path.join(canonical, "node_modules")
    write(source, "lodash/index.js", "module.exports = 'lodash'")
    write(source, "@scope/pkg/lib/main.js", "export const ok = true")
    write(source, ".package-lock.json", '{"lockfileVersion":3}')
    write(source, ".modules.yaml", "hoistPattern:\n  - '*'\n")
    write(source, ".pnpm/lock.yaml", "lockfileVersion: '9.0'\n")
    write(source, ".prisma/client/index.js", "exports.PrismaClient = class {}")
    write(source, ".pnpm/@prisma+client@5.22.0/node_modules/.prisma/client/schema.prisma", "model User { id Int @id }")
    write(source, "better-sqlite3/build/Release/better_sqlite3.node", "native-binary")
    write(source, "better-sqlite3/build/Release/.forge-meta", "32.2.0")
    write(source, "lib/site-packages/easy-install.pth", "./editable\n")
    write(source, "@scope/patched/index.js", "export const patched = 1")
    write(canonical, "patches/@scope+patched+1.0.0.patch", "--- a\n+++ b\n")
    write(source, ".cache/webpack/pack.gz", "cached")
    write(source, ".tmp/tsconfig.app.tsbuildinfo", "{}")
    write(source, ".vite/deps/_metadata.json", "{}")
    mkdirSync(path.join(source, "empty-pkg"))
    write(canonical, "packages/shared/index.js", "export const version = 'canonical'")
    if (process.platform === "win32") {
      symlinkSync(path.join(canonical, "packages/shared"), path.join(source, "@scope/shared"), "junction")
    } else {
      symlinkSync("../../packages/shared", path.join(source, "@scope/shared"))
    }

    const worktree = path.join(root, "worktree-a")
    write(worktree, "packages/shared/index.js", "export const version = 'worktree-a'")
    const staging = path.join(root, "staging")
    const target = path.join(worktree, "node_modules")

    const linked = await linkDependencyTree(source, target, {
      staging,
      canonicalRoot: canonical,
      targetRoot: worktree,
    })

    expect(linked).toBe(true)
    expect(readdirSync(staging)).toEqual([])
    // Package files share the source inode (0 extra disk blocks).
    expect(statSync(path.join(target, "lodash/index.js")).ino).toBe(statSync(path.join(source, "lodash/index.js")).ino)
    expect(statSync(path.join(target, "@scope/pkg/lib/main.js")).ino).toBe(
      statSync(path.join(source, "@scope/pkg/lib/main.js")).ino,
    )
    // Mutable manifests, codegen outputs, .pth hooks, and patch-package targets are plain copies
    // so in-place `install` / `postinstall` / `prisma generate` writes never touch canonical.
    for (const mutablePath of [
      ".package-lock.json",
      ".pnpm/lock.yaml",
      ".prisma/client/index.js",
      ".pnpm/@prisma+client@5.22.0/node_modules/.prisma/client/schema.prisma",
      "better-sqlite3/build/Release/better_sqlite3.node",
      "better-sqlite3/build/Release/.forge-meta",
      "lib/site-packages/easy-install.pth",
      "@scope/patched/index.js",
    ]) {
      expect(statSync(path.join(target, mutablePath)).ino).not.toBe(statSync(path.join(source, mutablePath)).ino)
    }
    writeFileSync(path.join(target, ".package-lock.json"), '{"changed":true}')
    expect(readFileSync(path.join(source, ".package-lock.json"), "utf8")).toBe('{"lockfileVersion":3}')
    // Bundler and tsc caches are omitted.
    expect(() => lstatSync(path.join(target, ".cache"))).toThrow()
    expect(() => lstatSync(path.join(target, ".tmp"))).toThrow()
    expect(() => lstatSync(path.join(target, ".vite"))).toThrow()
    expect(readdirSync(path.join(target, "empty-pkg"))).toEqual([])
    // Workspace package link resolves inside the contestant worktree, not back into canonical.
    expect(lstatSync(path.join(target, "@scope/shared")).isSymbolicLink()).toBe(true)
    expect(readFileSync(path.join(target, "@scope/shared/index.js"), "utf8")).toBe(
      "export const version = 'worktree-a'",
    )
  })

  test("stops a staged dependency link partway and cleans up staging", async () => {
    const root = workspace()
    for (let index = 0; index < 800; index++) write(root, `source/pkg-${index}/index.js`, String(index))
    const staging = path.join(root, "staging")
    const controller = new AbortController()
    const stopped = new Error("stopped")
    const linking = linkDependencyTree(path.join(root, "source"), path.join(root, "target"), {
      staging,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(stopped), 5)

    await expect(linking).rejects.toBe(stopped)
    expect(() => lstatSync(path.join(root, "target"))).toThrow()
    for (let attempt = 0; attempt < 100 && readdirSync(staging).length > 0; attempt++) await Bun.sleep(20)
    expect(readdirSync(staging)).toEqual([])
  }, 20_000)
})
