import { describe, expect, test } from "bun:test"
import { isExcludedAttributes, waitForExclusion, waitForRenameProcessed } from "@/worktree/onedrive/exclusion"
import { virtualPoll } from "./fakes"

describe("OneDrive exclusion", () => {
  test("reads excluded from both pin attributes together", () => {
    expect(isExcludedAttributes(0x180010)).toBe(true)
    expect(isExcludedAttributes(0x80010)).toBe(false)
    expect(isExcludedAttributes(0x10)).toBe(false)
    expect(isExcludedAttributes(undefined)).toBe(false)
  })

  test("waits until OneDrive marks a new folder", async () => {
    const poll = virtualPoll()
    const attributes = () => (poll.elapsed() >= 1_000 ? 0x180010 : 0x10)
    expect(await waitForExclusion("x", attributes, { poll, pollMs: 250, timeoutMs: 15_000 })).toBe(true)
    expect(poll.elapsed()).toBe(1_000)
  })

  test("gives up when the folder is never marked", async () => {
    const poll = virtualPoll()
    expect(await waitForExclusion("x", () => 0x10, { poll, timeoutMs: 5_000 })).toBe(false)
    expect(poll.elapsed()).toBeGreaterThanOrEqual(5_000)
  })

  test("sees a rename processed once the folder is back in sync", async () => {
    const poll = virtualPoll()
    const placeholder = () => ({ pinState: 0, inSync: poll.elapsed() >= 300 && poll.elapsed() < 1_500 ? 0 : 1 })
    expect(await waitForRenameProcessed("x", placeholder, { poll, pollMs: 50 })).toBe(true)
    expect(poll.elapsed()).toBe(1_500)
  })

  test("counts a drop it missed between polls as done after settling", async () => {
    const poll = virtualPoll()
    const placeholder = () => ({ pinState: 0, inSync: 1 })
    expect(await waitForRenameProcessed("x", placeholder, { poll, pollMs: 50, settleMs: 5_000 })).toBe(true)
    expect(poll.elapsed()).toBe(5_000)
  })

  test("times out on a folder that never comes back in sync", async () => {
    const poll = virtualPoll()
    const placeholder = () => ({ pinState: 0, inSync: 0 })
    expect(await waitForRenameProcessed("x", placeholder, { poll, timeoutMs: 2_000 })).toBe(false)
  })
})
