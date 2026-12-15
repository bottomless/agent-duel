import { describe, expect, test } from "bun:test"
import { existsSync } from "fs"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import { cloudSyncRoot } from "@/util/cloud-sync-root"

const windows = process.platform === "win32"
/** Set by OneDrive for a signed-in account; its folder is a sync root. */
const oneDrive = windows ? process.env.OneDrive : undefined

describe("cloudSyncRoot", () => {
  test.skipIf(windows)("answers not synced off Windows", async () => {
    expect(await cloudSyncRoot(tmpdir())).toEqual({ kind: "not-synced" })
  })

  test.skipIf(!windows)("answers not synced for a folder outside every sync root", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arena-cloud-sync-test-"))
    try {
      expect(await cloudSyncRoot(directory)).toEqual({ kind: "not-synced" })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test.skipIf(!windows)("cannot say for a folder that is not there", async () => {
    const outcome = await cloudSyncRoot(join(tmpdir(), `arena-cloud-sync-missing-${Date.now()}`))
    expect(outcome.kind).toBe("unknown")
  })

  test.skipIf(!oneDrive || !existsSync(oneDrive))("names OneDrive for a folder inside it", async () => {
    const outcome = await cloudSyncRoot(oneDrive!)
    expect(outcome.kind).toBe("synced")
    if (outcome.kind === "synced") expect(outcome.provider).toStartWith("OneDrive")
  })
})
