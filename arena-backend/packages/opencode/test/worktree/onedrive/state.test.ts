import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "fs"
import { mkdir } from "fs/promises"
import path from "path"
import { ACCOUNTS_KEY } from "@/worktree/onedrive/accounts"
import { fallbackStatePath, resetFallbackCache } from "@/worktree/onedrive/fallback"
import { OneDriveLocalState } from "@/worktree/onedrive/index"
import type { RegistryReader } from "@/worktree/onedrive/native"
import { tempDirectory } from "./fakes"

afterEach(() => resetFallbackCache())

/** A PC with one personal OneDrive account syncing `<tmp>/OneDrive`. */
async function machine(tmp: string) {
  const local = path.join(tmp, "Local")
  const oneDrive = path.join(tmp, "OneDrive")
  await mkdir(path.join(local, "Microsoft", "OneDrive", "settings", "Personal"), { recursive: true })
  await mkdir(oneDrive, { recursive: true })
  const registry: RegistryReader = {
    subkeys: (key) => (key === ACCOUNTS_KEY ? ["Personal"] : []),
    values: (key) => new Map(key === `${ACCOUNTS_KEY}\\Personal` ? [["UserFolder", oneDrive]] : []),
  }
  const fallbackRoot = path.join(tmp, "agent-duel", "projects")
  const state = new OneDriveLocalState({
    env: { LOCALAPPDATA: local },
    registry: async () => registry,
    stateFile: path.join(tmp, "agent-duel", "onedrive.json"),
    fallbackRoot,
  })
  const project = async (name: string) => {
    const checkout = path.join(oneDrive, name)
    await mkdir(checkout, { recursive: true })
    return checkout
  }
  return { state, project, fallbackRoot }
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
    expect((await pc.state.projects()).map((project) => project.state)).toEqual(["fallback"])
  })

  test("asks for a migration when the checkout already holds a .agent-duel", async () => {
    await using tmp = await tempDirectory()
    const pc = await machine(tmp.path)
    const checkout = await pc.project("app")
    await mkdir(path.join(checkout, ".agent-duel"))
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "needs-migration", account: "Personal" })
    expect(fallbackStatePath(checkout, pc.fallbackRoot)).toBeUndefined()
    expect((await pc.state.projects())[0]?.state).toBe("syncing")
    // Not remembered: asked again until the service has moved it.
    expect(await pc.state.ensure(checkout)).toEqual({ kind: "needs-migration", account: "Personal" })
  })

  test("leaves the checkout alone when the registry cannot be read", async () => {
    await using tmp = await tempDirectory()
    const checkout = path.join(tmp.path, "OneDrive", "app")
    await mkdir(checkout, { recursive: true })
    const state = new OneDriveLocalState({
      env: { LOCALAPPDATA: path.join(tmp.path, "Local") },
      registry: async () => undefined,
      stateFile: undefined,
      fallbackRoot: path.join(tmp.path, "agent-duel", "projects"),
    })
    expect(await state.ensure(checkout)).toEqual({ kind: "outside" })
  })
})
