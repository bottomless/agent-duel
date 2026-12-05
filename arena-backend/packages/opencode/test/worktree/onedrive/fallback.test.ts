import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "crypto"
import { mkdir, readFile } from "fs/promises"
import path from "path"
import {
  CHECKOUT_RECORD,
  FALLBACK_ROOT_ENV,
  checkoutOfFallbackPath,
  enableFallback,
  fallbackRoot,
  fallbackStatePath,
  resetFallbackCache,
} from "@/worktree/onedrive/fallback"
import { isolatedRoot, localStatePath } from "@/worktree/layout"
import { tempDirectory } from "./fakes"

afterEach(() => {
  delete process.env[FALLBACK_ROOT_ENV]
  resetFallbackCache()
})

describe("fallback state directory", () => {
  test("lives under LocalAppData on Windows only, unless overridden", () => {
    expect(fallbackRoot({ LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }, "win32")).toBe(
      path.join("C:\\Users\\dev\\AppData\\Local", "agent-duel", "projects"),
    )
    expect(fallbackRoot({ LOCALAPPDATA: "/x" }, "darwin")).toBeUndefined()
    expect(fallbackRoot({ [FALLBACK_ROOT_ENV]: "/state" }, "darwin")).toBe("/state")
  })

  test("is used only once enabled, and then by every spelling of the checkout", async () => {
    await using tmp = await tempDirectory()
    const checkout = path.join(tmp.path, "My App")
    const root = path.join(tmp.path, "fallback")
    await mkdir(checkout)
    expect(fallbackStatePath(checkout, root)).toBeUndefined()

    const state = await enableFallback(checkout, root)
    // The daemon computes the same folder name (packages/server/src/utils/local-state-fallback.ts).
    const identity = process.platform === "win32" ? checkout.toLowerCase() : checkout
    const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12)
    const name = process.platform === "win32" ? "my_app" : "My_App"
    expect(state).toBe(path.join(root, `${name}-${hash}`, ".agent-duel"))
    expect(await readFile(path.join(root, `${name}-${hash}`, CHECKOUT_RECORD), "utf8")).toBe(`${checkout}\n`)

    resetFallbackCache()
    expect(fallbackStatePath(checkout, root)).toBe(state)
    expect(fallbackStatePath(`${checkout}${path.sep}`, root)).toBe(state)
    if (process.platform === "win32") expect(fallbackStatePath(checkout.toUpperCase(), root)).toBe(state)
  })

  test("maps a path inside the fallback back to its checkout", async () => {
    await using tmp = await tempDirectory()
    const checkout = path.join(tmp.path, "app")
    const root = path.join(tmp.path, "fallback")
    await mkdir(checkout)
    const state = await enableFallback(checkout, root)
    expect(checkoutOfFallbackPath(path.join(state, "worktrees", "0123456789abcdef", "generation-1-a"), root)).toBe(
      checkout,
    )
    expect(checkoutOfFallbackPath(path.join(tmp.path, "elsewhere"), root)).toBeUndefined()
  })

  test("moves the battle pool when the checkout is in fallback", async () => {
    await using tmp = await tempDirectory()
    const checkout = path.join(tmp.path, "app")
    await mkdir(checkout)
    process.env[FALLBACK_ROOT_ENV] = path.join(tmp.path, "fallback")
    expect(localStatePath(checkout)).toBe(`${checkout}/.agent-duel`)
    const state = await enableFallback(checkout)
    expect(localStatePath(checkout)).toBe(state)
    expect(isolatedRoot(checkout)).toBe(`${state}/worktrees`)
  })
})
