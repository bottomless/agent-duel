import { describe, expect, test } from "bun:test"
import { mkdir } from "fs/promises"
import path from "path"
import { waitForTreeSettled } from "@/worktree/onedrive/settle"
import { tempDirectory, virtualPoll } from "./fakes"

describe("waitForTreeSettled", () => {
  test("waits for every folder of a tree to stay in sync", async () => {
    await using tmp = await tempDirectory()
    const busy = path.join(tmp.path, "worktrees", "generation-1-a")
    await mkdir(busy, { recursive: true })
    const poll = virtualPoll()
    // The deep folder is in sync, drops out at 3 s (a delete beside it), and is back at 4 s.
    const placeholder = (target: string) => ({
      pinState: 0,
      inSync: target === busy && poll.elapsed() < 2_000 ? 0 : target === busy && poll.elapsed() === 3_000 ? 0 : 1,
    })
    expect(await waitForTreeSettled(tmp.path, placeholder, { poll, quietMs: 5_000 })).toBe(true)
    expect(poll.elapsed()).toBe(4_000 + 5_000)
  })

  test("gives up on a tree OneDrive never catches up with", async () => {
    await using tmp = await tempDirectory()
    const poll = virtualPoll()
    expect(await waitForTreeSettled(tmp.path, () => undefined, { poll, timeoutMs: 10_000 })).toBe(false)
  })
})
