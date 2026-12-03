import { describe, expect, test } from "bun:test"
import { realpathSync } from "fs"
import os from "os"
import path from "path"
import { DateTime } from "effect"
import { SessionMessage } from "@opencode/core/session/message"
import { instructionTexts, turnInstructions, withTurnInstructions } from "../../src/arena/loaded-setup"

const worktree = realpathSync(os.tmpdir())
const api = path.join(worktree, "packages", "api", "AGENTS.md")
const web = path.join(worktree, "packages", "web", "AGENTS.md")

const synthetic = (text: string, metadata?: Record<string, unknown>): SessionMessage.Info => ({
  id: SessionMessage.ID.create(),
  type: "synthetic",
  text,
  time: { created: DateTime.makeUnsafe(0) },
  ...(metadata ? { metadata } : {}),
})

describe("turn instructions", () => {
  test("splits a synthetic message back into each file's text", () => {
    const text = `Instructions from: ${api}\nUse pnpm.\n\nMore rules.\n\nInstructions from: ${web}\nNo semicolons.`
    expect(instructionTexts(text, [api, web])).toEqual([
      { path: api, content: "Use pnpm.\n\nMore rules." },
      { path: web, content: "No semicolons." },
    ])
  })

  test("records the files a read added, once each, and ignores other synthetic messages", () => {
    const files = turnInstructions(worktree, [
      synthetic(`Instructions from: ${api}\nUse pnpm.`, { instruction: { paths: [api] } }),
      synthetic("A reminder that is not an instruction file."),
      synthetic(`Instructions from: ${api}\nUse pnpm.`, { instruction: { paths: [api] } }),
    ])
    expect(files).toEqual([{ scope: "project", path: path.join("packages", "api", "AGENTS.md"), sha256: expect.any(String) }])
  })

  test("adds turn files after the prompt's own and keeps a file the prompt already carried", () => {
    const root = { scope: "project" as const, path: "AGENTS.md", sha256: "a" }
    const nested = { scope: "project" as const, path: path.join("packages", "api", "AGENTS.md"), sha256: "b" }
    const setup = { instructions: [root], skills: [] }
    expect(withTurnInstructions(setup, [root, nested])).toEqual({ instructions: [root, nested], skills: [] })
    expect(withTurnInstructions(setup, [root])).toBe(setup)
    const unavailable = { instructions: "unavailable" as const, skills: [] }
    expect(withTurnInstructions(unavailable, [nested])).toBe(unavailable)
  })
})
