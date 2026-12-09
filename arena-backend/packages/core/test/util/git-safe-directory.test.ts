import { describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { safeDirectory } from "@opencode/core/util/git-safe-directory"

describe("Git safe.directory", () => {
  test("names the directory as git resolves it", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "safe-directory-"))
    try {
      const resolved = realpathSync.native(directory)
      const expected = process.platform === "win32" ? resolved.replaceAll("\\", "/") : resolved
      expect(safeDirectory(directory)).toEqual(["-c", `safe.directory=${expected}`])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("adds nothing without a directory", () => {
    expect(safeDirectory(undefined)).toEqual([])
  })
})
