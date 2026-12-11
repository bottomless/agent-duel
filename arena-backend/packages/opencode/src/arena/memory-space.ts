import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { freemem } from "node:os"

/**
 * Memory around a battle. Two contestants with their tools take 0.5 GB to several GB, and a battle
 * added to one already running on a full computer slows everything to a crawl or gets the app killed.
 */

/** What must be available before a battle joins another one that is still running. */
const battleBytes = 1024 ** 3

/** `kern.memorystatus_vm_pressure_level` once macOS starts killing processes to free memory. */
const MACOS_CRITICAL = 4

const sysctl = (name: string) =>
  new Promise<string>((resolve) =>
    execFile("/usr/sbin/sysctl", ["-n", name], { encoding: "utf8", timeout: 2_000 }, (_, stdout) => resolve(stdout)),
  )

/** Memory Linux says programs can take without swapping, from `/proc/meminfo`. */
export function availableBytes(meminfo: string) {
  const kilobytes = meminfo.match(/^MemAvailable:\s+(\d+) kB/m)?.[1]
  return kilobytes === undefined ? undefined : Number(kilobytes) * 1024
}

/**
 * Whether the computer has no memory left for another battle. macOS fills free memory with caches and
 * compresses the rest, so its free bytes say nothing and only its own pressure level counts. A
 * platform that does not answer is not low.
 */
export async function low({
  platform = process.platform as NodeJS.Platform,
  pressureLevel = () => sysctl("kern.memorystatus_vm_pressure_level"),
  meminfo = () => readFile("/proc/meminfo", "utf8").catch(() => ""),
  free = freemem,
} = {}) {
  if (platform === "darwin") return Number((await pressureLevel()).trim()) >= MACOS_CRITICAL
  const available = platform === "linux" ? availableBytes(await meminfo()) : free()
  return available !== undefined && available < battleBytes
}

/** Its code lets the app show the refusal as a dialog and keep the draft. */
export class ArenaLowMemoryError extends Error {
  readonly code = "arena_low_memory"

  constructor() {
    super(
      "Your computer is almost out of memory and another battle is still running. Wait for it to finish or close other apps, then try again.",
    )
  }
}

export * as ArenaMemorySpace from "./memory-space"
