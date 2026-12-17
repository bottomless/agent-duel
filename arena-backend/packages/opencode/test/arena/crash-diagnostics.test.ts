import { dlopen, FFIType } from "bun:ffi"
import { describe, expect, test } from "bun:test"
import { MEMORY_LINE_PREFIX, startCrashDiagnostics } from "../../src/arena/crash-diagnostics"

const windows = process.platform === "win32"

async function printedLines() {
  const lines: string[] = []
  const stop = await startCrashDiagnostics((line) => lines.push(line))
  stop()
  return lines
}

function sampleOf(line: string) {
  return JSON.parse(line.slice(MEMORY_LINE_PREFIX.length))
}

describe("startCrashDiagnostics", () => {
  test("prints the engine's memory at once, as one line the daemon reads", async () => {
    const lines = await printedLines()
    expect(lines).toHaveLength(1)
    const [line] = lines
    expect(line.startsWith(MEMORY_LINE_PREFIX)).toBe(true)
    expect(line.endsWith("\n")).toBe(true)
    expect(line.slice(0, -1)).not.toContain("\n")

    const sample = sampleOf(line)
    expect(Object.keys(sample).toSorted()).toEqual([
      "arrayBuffers",
      "commit",
      "external",
      "heapUsed",
      "peakCommit",
      "peakRss",
      "rss",
      "systemCommit",
      "uptime",
      "windowsErrorReporting",
    ])
    expect(sample.rss).toBeGreaterThan(0)
    expect(sample.peakRss).toBeGreaterThanOrEqual(sample.rss)
    expect(sample.commit).toBeGreaterThan(0)
    expect(sample.peakCommit).toBeGreaterThanOrEqual(sample.commit)
  })

  test.skipIf(!windows)("on Windows, adds the system's commit and whether error reporting is on", async () => {
    const sample = sampleOf((await printedLines())[0])
    expect(sample.systemCommit.limit).toBeGreaterThan(sample.systemCommit.used)
    expect(sample.systemCommit.used).toBeGreaterThanOrEqual(sample.commit)
    expect(sample.windowsErrorReporting).toBe(true)
  })

  test.skipIf(windows)("elsewhere, leaves the Windows fields empty", async () => {
    const sample = sampleOf((await printedLines())[0])
    expect(sample.systemCommit).toBeNull()
    expect(sample.windowsErrorReporting).toBeNull()
  })

  // Bun starts with libuv's error mode, whose SEM_NOGPFAULTERRORBOX keeps Windows from recording a
  // fast fail at all.
  test.skipIf(!windows)("turns Windows error reporting back on", async () => {
    const kernel32 = dlopen("kernel32.dll", {
      GetErrorMode: { args: [], returns: FFIType.u32 },
      SetErrorMode: { args: [FFIType.u32], returns: FFIType.u32 },
    }).symbols
    kernel32.SetErrorMode(kernel32.GetErrorMode() | 0x0002)

    await printedLines()

    expect(kernel32.GetErrorMode() & 0x0002).toBe(0)
  })

  // Without them Windows holds a crashed engine about 3 seconds instead of 1-2, and may show a dialog.
  test.skipIf(!windows)("asks Windows to queue the report without a window", async () => {
    const kernel32 = dlopen("kernel32.dll", {
      GetCurrentProcess: { args: [], returns: FFIType.ptr },
      WerGetFlags: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    }).symbols
    const flags = new Uint32Array(1)

    await printedLines()

    expect(kernel32.WerGetFlags(kernel32.GetCurrentProcess(), flags)).toBe(0)
    expect(flags[0]).toBe(0x0020 | 0x0002)
  })
})
