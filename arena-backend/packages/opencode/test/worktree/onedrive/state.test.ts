import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "fs"
import { mkdir, realpath, symlink } from "fs/promises"
import path from "path"
import { fallbackStatePath, resetFallbackCache } from "@/worktree/onedrive/fallback"
import { OneDriveLocalState } from "@/worktree/onedrive/index"
import type { SyncRootState } from "@/worktree/onedrive/native"
import { tempDirectory } from "./fakes"

afterEach(() => resetFallbackCache())

/** A PC where Windows reports `<tmp>/OneDrive` as a personal OneDrive sync root. */
async function machine(tmp: string) {
  await mkdir(path.join(tmp, "OneDrive"))
  const oneDrive = await realpath(path.join(tmp, "OneDrive"))
  const asked: string[] = []
  const syncRoot = async (target: string): Promise<SyncRootState> => {
    asked.push(target)
    return target === oneDrive || target.startsWith(`${oneDrive}${path.sep}`)
      ? { kind: "synced", provider: "OneDrive - Personal" }
      : { kind: "not-synced" }
  }
  const fallbackRoot = path.join(tmp, "agent-duel", "projects")
  const state = new OneDriveLocalState({
    syncRoot,
    stateFile: path.join(tmp, "agent-duel", "onedrive.json"),
    fallbackRoot,
  })
  const project = async (name: string) => {
    const checkout = path.join(oneDrive, name)
    await mkdir(checkout, { recursive: true })
    return checkout
  }
  return { state, project, fallbackRoot, asked }
}

describe("OneDriveLocalState", () => {
  test("leaves a checkout outside OneDrive alone", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const checkout = path.join(tmp.path, "elsewhere")
    await mkdir(checkout)
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "outside" })
    expect(fallbackStatePath(checkout, pc.fallbackRoot)).toBeUndefined()
    expect(await pc.state.projects()).toEqual([])
  })

  test("points a checkout in OneDrive at LocalAppData and creates nothing in it", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const checkout = await pc.project("app")
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "fallback" })
    expect(existsSync(path.join(checkout, ".agent-duel"))).toBe(false)
    expect(fallbackStatePath(checkout, pc.fallbackRoot)).toStartWith(pc.fallbackRoot)
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "fallback" })
    expect(await pc.state.projects()).toEqual([{ checkout, provider: "OneDrive - Personal", state: "fallback" }])
  })

  test("asks for a migration when the checkout already holds a .agent-duel", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const checkout = await pc.project("app")
    await mkdir(path.join(checkout, ".agent-duel"))
    const migration = { kind: "needs-migration", provider: "OneDrive - Personal" }
    expect(await pc.state.ensure(checkout)).toEqual(migration)
    expect(fallbackStatePath(checkout, pc.fallbackRoot)).toBeUndefined()
    expect((await pc.state.projects())[0]?.state).toBe("syncing")
    // Not remembered: asked again until the service has moved it.
    expect(await pc.state.ensure(checkout)).toEqual(migration)
  })

  test("asks Windows about the folder a junction leads to", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const target = await pc.project("app")
    const link = path.join(tmp.path, "code-app")
    await symlink(target, link, "junction")
    expect(await pc.state.ensure(link)).toEqual({ kind: "fallback" })
    expect(pc.asked).toEqual([target])
  })

  test("leaves the checkout alone without the Cloud Files API", async () => {
    await using tmp = await tempDirectory()
    const checkout = path.join(tmp.path, "OneDrive", "app")
    await mkdir(checkout, { recursive: true })
    const state = new OneDriveLocalState({
      syncRoot: async () => undefined,
      stateFile: undefined,
      fallbackRoot: path.join(tmp.path, "agent-duel", "projects"),
    })
    expect(await state.ensure(checkout)).toEqual({ kind: "outside" })
  })

  /** A checkout Windows answers for from `answers` in turn, then as not synced. */
  async function unsure(tmp: string, answers: SyncRootState[]) {
    const checkout = path.join(tmp, "OneDrive", "app")
    await mkdir(checkout, { recursive: true })
    const fallbackRoot = path.join(tmp, "agent-duel", "projects")
    const state = new OneDriveLocalState({
      syncRoot: async () => answers.shift() ?? { kind: "not-synced" },
      stateFile: path.join(tmp, "agent-duel", "onedrive.json"),
      fallbackRoot,
      unknownRetryMs: [0, 0],
    })
    return { checkout, fallbackRoot, state }
  }

  test("asks again while Windows cannot say", async () => {
    await using tmp = await tempDirectory()
    const pc = await unsure(tmp.path, [
      { kind: "unknown", hresult: 0x80070005 },
      { kind: "unknown", hresult: 0x80070005 },
      { kind: "synced", provider: "OneDrive - Personal" },
    ])
    expect(await pc.state.ensure(pc.checkout)).toEqual({ kind: "fallback" })
    expect((await pc.state.projects())[0]?.provider).toBe("OneDrive - Personal")
  })

  test("puts a new checkout's state in the fallback when Windows never says", async () => {
    await using tmp = await tempDirectory()
    const unknown: SyncRootState = { kind: "unknown", hresult: 0x80070005 }
    const pc = await unsure(tmp.path, [unknown, unknown, unknown])
    expect(await pc.state.ensure(pc.checkout)).toEqual({ kind: "fallback" })
    expect(fallbackStatePath(pc.checkout, pc.fallbackRoot)).toStartWith(pc.fallbackRoot)
    expect(existsSync(path.join(pc.checkout, ".agent-duel"))).toBe(false)
    expect((await pc.state.projects())[0]).toEqual({ checkout: pc.checkout, provider: "unknown", state: "fallback" })
  })

  test("leaves an existing state where it is when Windows never says, and asks again next time", async () => {
    await using tmp = await tempDirectory()
    const unknown: SyncRootState = { kind: "unknown", hresult: 0x80070005 }
    const pc = await unsure(tmp.path, [unknown, unknown, unknown, { kind: "synced", provider: "OneDrive - Personal" }])
    await mkdir(path.join(pc.checkout, ".agent-duel"))
    // A move waits for OneDrive's placeholder states, which a folder outside a sync root never has.
    expect(await pc.state.ensure(pc.checkout)).toEqual({ kind: "outside" })
    expect(await pc.state.projects()).toEqual([])
    expect(await pc.state.ensure(pc.checkout)).toEqual({ kind: "needs-migration", provider: "OneDrive - Personal" })
  })

  test("settles nothing for a checkout that is not there", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const checkout = path.join(path.dirname(await pc.project("app")), "gone")
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "outside" })
    expect(pc.asked).toEqual([])
    await mkdir(checkout)
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "fallback" })
  })
})
