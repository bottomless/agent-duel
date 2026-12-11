import { expect, test } from "bun:test"
import { availableBytes, low } from "@/arena/memory-space"

const GiB = 1024 ** 3

test("macOS is low only at critical pressure, never on an unreadable level", async () => {
  const at = (level: string) => low({ platform: "darwin", pressureLevel: async () => level, free: () => 1 })
  expect(await Promise.all(["1\n", "2\n", "4\n", ""].map(at))).toEqual([false, false, true, false])
})

test("Linux reads what is available rather than what is free", async () => {
  const meminfo = (available: number) => `MemTotal: 16000000 kB\nMemFree: 100 kB\nMemAvailable:   ${available} kB\n`
  expect(availableBytes(meminfo(2048))).toBe(2048 * 1024)
  const at = (text: string) => low({ platform: "linux", meminfo: async () => text, free: () => 1 })
  expect(await Promise.all([meminfo(4_000_000), meminfo(500_000), ""].map(at))).toEqual([false, true, false])
})

test("Windows goes by free memory", async () => {
  expect(await low({ platform: "win32", free: () => GiB * 2 })).toBe(false)
  expect(await low({ platform: "win32", free: () => GiB / 2 })).toBe(true)
})
