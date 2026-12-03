import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "fs"
import { mkdir, readFile, writeFile } from "fs/promises"
import path from "path"
import { ACCOUNTS_KEY } from "@/worktree/onedrive/accounts"
import { CLIENT_IMAGE, type ProcessControl } from "@/worktree/onedrive/client"
import { EXCLUDED_ATTRIBUTES } from "@/worktree/onedrive/exclusion"
import { fallbackStatePath, resetFallbackCache } from "@/worktree/onedrive/fallback"
import { OneDriveLocalState } from "@/worktree/onedrive/index"
import type { RegistryReader } from "@/worktree/onedrive/native"
import { ODIGNORE_FILENAME } from "@/worktree/onedrive/odignore"
import { tempDirectory, virtualPoll } from "./fakes"

const DIRECTORY = 0x10

afterEach(() => resetFallbackCache())

/**
 * A PC with one personal OneDrive account syncing `<tmp>/OneDrive`. OneDrive excludes a new
 * `.agent-duel` only after it restarted with the rule in its file, and only when `ruleWorks`.
 */
async function machine(tmp: string, options: { running?: boolean; ruleWorks?: boolean } = {}) {
  const local = path.join(tmp, "Local")
  const oneDrive = path.join(tmp, "OneDrive")
  const settings = path.join(local, "Microsoft", "OneDrive", "settings", "Personal")
  const exe = path.join(tmp, "Program Files", "Microsoft OneDrive", "OneDrive.exe")
  await mkdir(settings, { recursive: true })
  await mkdir(oneDrive, { recursive: true })
  let running = options.running ?? true
  let loadedRule = false
  const calls: string[] = []
  const registry: RegistryReader = {
    subkeys: (key) => (key === ACCOUNTS_KEY ? ["Personal"] : []),
    values: (key) => new Map(key === `${ACCOUNTS_KEY}\\Personal` ? [["UserFolder", oneDrive]] : []),
  }
  const control: ProcessControl = {
    list: async (images) => (running && images.includes(CLIENT_IMAGE) ? [{ image: CLIENT_IMAGE, pid: 1 }] : []),
    kill: async () => undefined,
    run: async (_file, args) => {
      calls.push(args.join(" "))
      running = false
    },
    start: async (_file, args) => {
      calls.push(args.join(" "))
      loadedRule = existsSync(path.join(settings, ODIGNORE_FILENAME))
      running = true
    },
    guard: async () => undefined,
    exists: (file) => file === exe,
    sleep: async () => undefined,
    now: () => 0,
  }
  const excluded = (target: string) =>
    path.basename(target) === ".agent-duel" && loadedRule && (options.ruleWorks ?? true)
  const state = new OneDriveLocalState({
    env: { LOCALAPPDATA: local, ProgramFiles: path.join(tmp, "Program Files") },
    files: async () => ({
      registry,
      attributes: (target) => (excluded(target) ? DIRECTORY | EXCLUDED_ATTRIBUTES : DIRECTORY),
      setAttributes: () => true,
      placeholder: () => ({ pinState: 0, inSync: 1 }),
    }),
    control,
    stateFile: path.join(tmp, "agent-duel", "onedrive.json"),
    fallbackRoot: path.join(tmp, "agent-duel", "projects"),
    poll: virtualPoll(),
  })
  const project = async (name: string) => {
    const checkout = path.join(oneDrive, name)
    await mkdir(checkout, { recursive: true })
    return checkout
  }
  return {
    state,
    calls,
    project,
    odignore: () => readFile(path.join(settings, ODIGNORE_FILENAME), "utf8").catch(() => undefined),
    odignoreFile: path.join(settings, ODIGNORE_FILENAME),
    fallbackRoot: path.join(tmp, "agent-duel", "projects"),
  }
}

describe("OneDriveLocalState", () => {
  test("leaves a checkout outside OneDrive alone", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const checkout = path.join(tmp.path, "elsewhere")
    await mkdir(checkout)
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "outside" })
    expect(await pc.odignore()).toBeUndefined()
    expect(pc.calls).toEqual([])
  })

  test("adds the rule, restarts OneDrive once, and keeps .agent-duel in the checkout", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const first = await pc.project("first")
    expect(await pc.state.ensure(first)).toEqual({ kind: "excluded" })
    expect(existsSync(path.join(first, ".agent-duel"))).toBe(true)
    expect(await pc.odignore()).toBe("# OneDrive-ODIgnore: folders\r\n.agent-duel\r\n")
    expect(pc.calls).toEqual(["/shutdown", "/background"])

    const second = await pc.project("second")
    expect(await pc.state.ensure(second)).toEqual({ kind: "excluded" })
    expect(pc.calls).toEqual(["/shutdown", "/background"])

    const status = await pc.state.status()
    expect(status.undo).toBeNull()
    expect(typeof status.rule?.addedAt).toBe("string")
    expect((await pc.state.projects()).map((project) => project.state)).toEqual(["excluded", "excluded"])
  })

  test("moves the state to LocalAppData when the rule does not take", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path, { ruleWorks: false })
    const checkout = await pc.project("app")
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "fallback" })
    expect(existsSync(path.join(checkout, ".agent-duel"))).toBe(false)
    expect(fallbackStatePath(checkout, pc.fallbackRoot)).toBeDefined()
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "fallback" })
  })

  test("asks for a migration when .agent-duel already syncs", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path, { ruleWorks: false })
    const checkout = await pc.project("app")
    await mkdir(path.join(checkout, ".agent-duel"))
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "needs-migration", account: "Personal" })
    expect((await pc.state.projects())[0]?.state).toBe("syncing")
  })

  test("trusts a rule the user wrote and shows nothing", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    await writeFile(pc.odignoreFile, "# OneDrive-ODIgnore: folders\r\n.agent-duel\r\n")
    // OneDrive read the user's file when it last started.
    pc.calls.length = 0
    const checkout = await pc.project("app")
    const outcome = await pc.state.ensure(checkout)
    expect(pc.calls).toEqual([])
    expect(outcome.kind === "excluded" || outcome.kind === "fallback").toBe(true)
    expect(await pc.state.status()).toEqual({ rule: null, undo: null })
  })

  test("checks again later when OneDrive is not running", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path, { running: false })
    const checkout = await pc.project("app")
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "unverified" })
    expect(await pc.odignore()).toContain(".agent-duel")
    expect(pc.calls).toEqual([])
  })

  test("undo sends new state to LocalAppData and takes the rule out", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const kept = await pc.project("kept")
    expect(await pc.state.ensure(kept)).toEqual({ kind: "excluded" })

    await pc.state.requestUndo()
    expect(await pc.state.status()).toEqual({ rule: null, undo: "pending" })
    // The service moves an existing folder out before the rule goes.
    expect(await pc.state.ensure(kept)).toEqual({ kind: "needs-migration", account: "Personal" })
    const fresh = await pc.project("fresh")
    expect(await pc.state.ensure(fresh)).toEqual({ kind: "fallback" })
    expect(existsSync(path.join(fresh, ".agent-duel"))).toBe(false)

    pc.calls.length = 0
    await pc.state.finishUndo()
    expect(existsSync(pc.odignoreFile)).toBe(false)
    expect(pc.calls).toEqual(["/shutdown", "/background"])
    expect(await pc.state.status()).toEqual({ rule: null, undo: "done" })

    // Nothing adds it back.
    const later = await pc.project("later")
    expect(await pc.state.ensure(later)).toEqual({ kind: "fallback" })
    expect(existsSync(pc.odignoreFile)).toBe(false)
  })
})
