import { describe, expect, test } from "bun:test"
import { spawnSync } from "child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { safeDirectory, safeDirectoryEnv, safeDirectoryValue } from "@opencode/core/util/git-safe-directory"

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

  test("writes a Windows network path the way git's own message does", () => {
    expect(safeDirectoryValue("\\\\wsl.localhost\\Ubuntu\\root\\app", "win32")).toBe(
      "%(prefix)///wsl.localhost/Ubuntu/root/app"
    )
    expect(safeDirectoryValue("\\\\nas\\share\\app", "win32")).toBe("%(prefix)///nas/share/app")
    expect(safeDirectoryValue("X:\\outer\\app", "win32")).toBe("X:/outer/app")
    expect(safeDirectoryValue("//srv/app", "linux")).toBe("//srv/app")
  })

  // What a contestant's shell gets: git there runs from commands the engine does not build.
  test("trusts a repository for git a shell runs, after config the environment already holds", () => {
    const directory = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "safe-directory-env-")))
    try {
      const run = (args: string[], env: Record<string, string | undefined>) =>
        spawnSync("git", args, { cwd: directory, env: { ...process.env, ...env }, encoding: "utf8" })
      run(["init", "-q"], {})
      const unowned = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }
      const held = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "qa.marker", GIT_CONFIG_VALUE_0: "kept" }
      const env = { ...unowned, ...held, ...safeDirectoryEnv(directory, held) }

      expect(env.GIT_CONFIG_COUNT).toBe("2")
      expect(run(["rev-parse", "--is-inside-work-tree"], unowned).stderr).toContain("dubious ownership")
      expect(run(["rev-parse", "--is-inside-work-tree"], env).stdout.trim()).toBe("true")
      expect(run(["config", "qa.marker"], env).stdout.trim()).toBe("kept")
      // A subfolder finds the repository above it, which stays refused.
      mkdirSync(path.join(directory, "inside"))
      const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: path.join(directory, "inside"),
        env: { ...process.env, ...unowned, ...safeDirectoryEnv(path.join(directory, "inside"), {}) },
        encoding: "utf8",
      })
      expect(inside.stderr).toContain("dubious ownership")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
