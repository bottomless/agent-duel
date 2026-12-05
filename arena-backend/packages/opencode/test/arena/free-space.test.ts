import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, statfs } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { freeBytesOnVolume } from "@/arena/free-space"

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

test("a folder that is not there yet is measured on its nearest existing parent's volume", async () => {
  const directory = await mkdtemp(join(tmpdir(), "free-space-"))
  directories.push(directory)
  const stats = await statfs(directory)
  const expected = Number(stats.bavail) * Number(stats.bsize)

  // Spares are measured before their folder exists; statfs alone fails there.
  const measured = await freeBytesOnVolume(join(directory, "state", "worktrees", "_spares"))

  expect(Number.isFinite(measured)).toBe(true)
  // Other processes write to the same volume between the two readings.
  expect(Math.abs(measured - expected)).toBeLessThan(1_000_000_000)
})
