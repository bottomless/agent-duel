import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FSUtil } from "../src/fs-util.js"

test("Git's symlink setting matches the filesystem probe", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "arena-symlink-"))
  try {
    const supported = await fs.symlink("missing-target", path.join(directory, "link")).then(() => true, () => false)
    expect(FSUtil.canSymlink()).toBe(supported)
    expect(FSUtil.canSymlink()).toBe(supported)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

describe("FSUtil.expandHome", () => {
  const home = path.resolve("home-dir")

  test("expands ~ and ~/ on every platform", () => {
    expect(FSUtil.expandHome("~", home)).toBe(home)
    expect(FSUtil.expandHome("~/", home)).toBe(home)
    expect(FSUtil.expandHome("~/notes/a.md", home)).toBe(path.join(home, "notes", "a.md"))
  })

  test("expands ~\\ only on Windows for a host home path", () => {
    expect(FSUtil.expandHome("~\\notes\\a.md", home)).toBe(
      process.platform === "win32" ? path.join(home, "notes", "a.md") : "~\\notes\\a.md",
    )
  })

  test("uses the home path's own platform rules", () => {
    expect(FSUtil.expandHome("~/p/**", "C:\\Users\\test")).toBe("C:\\Users\\test\\p\\**")
    expect(FSUtil.expandHome("~\\private\\*", "C:\\Users\\test")).toBe("C:\\Users\\test\\private\\*")
    expect(FSUtil.expandHome("~\\", "C:\\Users\\test")).toBe("C:\\Users\\test")
    expect(FSUtil.expandHome("~\\\\dir\\\\secret.txt", "C:\\Users\\test")).toBe("C:\\Users\\test\\dir\\secret.txt")
    expect(FSUtil.expandHome("~\\docs", "C:/Users/test")).toBe("C:\\Users\\test\\docs")
    expect(FSUtil.expandHome("~\\docs", "\\\\server\\share\\test")).toBe("\\\\server\\share\\test\\docs")
    expect(FSUtil.expandHome("~/p/**", "/home/test")).toBe("/home/test/p/**")
    expect(FSUtil.expandHome("~\\private\\*", "/home/test")).toBe("~\\private\\*")
  })

  test("leaves other text unchanged", () => {
    for (const input of ["~user", "~user/a", "~user\\a", "~+/a", "a/~/b", "./~", "/abs/path", ""]) {
      expect(FSUtil.expandHome(input, "C:\\Users\\test")).toBe(input)
      expect(FSUtil.expandHome(input, "/home/test")).toBe(input)
    }
  })
})
