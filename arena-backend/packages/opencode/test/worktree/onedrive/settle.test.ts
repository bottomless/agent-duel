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

  test("stops a walk at the first folder out of sync", async () => {
    await using tmp = await tempDirectory()
    await mkdir(path.join(tmp.path, "worktrees", "a", "node_modules"), { recursive: true })
    await mkdir(path.join(tmp.path, "worktrees", "b"), { recursive: true })
    const poll = virtualPoll()
    const asked: string[] = []
    const placeholder = (target: string) => {
      asked.push(target)
      return { pinState: 0, inSync: target === tmp.path ? 0 : 1 }
    }
    expect(await waitForTreeSettled(tmp.path, placeholder, { poll, timeoutMs: 3_000 })).toBe(false)
    expect(new Set(asked)).toEqual(new Set([tmp.path]))
  })

  test("waits between walks at least as long as a walk took", async () => {
    await using tmp = await tempDirectory()
    const slept: number[] = []
    let clock = 0
    const poll = {
      sleep: async (ms: number) => {
        slept.push(ms)
        clock += ms
      },
      now: () => clock,
    }
    // Each walk takes 4 s of a tree with tens of thousands of folders.
    const placeholder = () => {
      clock += 4_000
      return { pinState: 0, inSync: 1 }
    }
    expect(await waitForTreeSettled(tmp.path, placeholder, { poll, quietMs: 5_000 })).toBe(true)
    expect(slept).toEqual([4_000])
  })
})
