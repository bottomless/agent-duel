/**
 * What the daemon needs to explain an engine that dies without a word (agent-duel #493).
 *
 * On Windows, `abort()` in native code exits with 0xC0000409 and prints nothing, and Bun's crash
 * handler never runs. JavaScriptCore's own assertions and failed allocations end that way there
 * too. Bun starts with libuv's error mode, whose SEM_NOGPFAULTERRORBOX keeps Windows Error
 * Reporting from recording the crash at all. With that bit cleared, Windows logs the faulting
 * module, offset and fast-fail code, and the daemon reads them into its crash report. The report
 * is queued without a window: Windows then holds the crashed engine 1-2 seconds instead of about 3
 * before the daemon sees it exit, and no machine shows a "stopped working" dialog.
 *
 * The engine also prints its memory to stdout every 30 seconds, and the daemon adds the newest
 * sample to a crash report: whether the engine or the machine ran out of commit is the other half
 * of the question.
 */
import { memoryUsage as jscMemoryUsage } from "bun:jsc"

/** Read by the daemon: `packages/server/src/server/agent/providers/opencode/engine-memory.ts`. */
export const MEMORY_LINE_PREFIX = "[arena-memory] "
const MEMORY_SAMPLE_INTERVAL_MS = 30_000
const SEM_NOGPFAULTERRORBOX = 0x0002
const WER_FAULT_REPORTING_FLAG_QUEUE = 0x0002
const WER_FAULT_REPORTING_NO_UI = 0x0020
const MEMORYSTATUSEX_SIZE = 64

type Kernel32 = {
  GetErrorMode(): number
  SetErrorMode(mode: number): number
  WerSetFlags(flags: number): number
  GlobalMemoryStatusEx(status: Uint8Array): number
}

async function loadKernel32(): Promise<Kernel32 | null> {
  if (process.platform !== "win32") return null
  // A runtime without bun:ffi still runs battles; its reports carry only the engine's own memory.
  return import("bun:ffi")
    .then(
      ({ dlopen, FFIType }) =>
        dlopen("kernel32.dll", {
          GetErrorMode: { args: [], returns: FFIType.u32 },
          SetErrorMode: { args: [FFIType.u32], returns: FFIType.u32 },
          WerSetFlags: { args: [FFIType.u32], returns: FFIType.i32 },
          GlobalMemoryStatusEx: { args: [FFIType.ptr], returns: FFIType.i32 },
        }).symbols as unknown as Kernel32,
    )
    .catch(() => null)
}

/** Commit is what a failed allocation runs out of on Windows: RAM plus what the page file holds. */
function systemCommit(kernel32: Kernel32) {
  const status = new Uint8Array(MEMORYSTATUSEX_SIZE)
  const view = new DataView(status.buffer)
  view.setUint32(0, MEMORYSTATUSEX_SIZE, true)
  if (!kernel32.GlobalMemoryStatusEx(status)) return null
  const limit = Number(view.getBigUint64(24, true))
  const available = Number(view.getBigUint64(32, true))
  return { used: limit - available, limit }
}

function memorySample(kernel32: Kernel32 | null) {
  const usage = process.memoryUsage()
  const jsc = jscMemoryUsage()
  return {
    uptime: Math.round(process.uptime()),
    rss: usage.rss,
    peakRss: jsc.peak,
    commit: jsc.currentCommit,
    peakCommit: jsc.peakCommit,
    heapUsed: usage.heapUsed,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
    systemCommit: kernel32 ? systemCommit(kernel32) : null,
    // Read on every sample, so a report shows whether anything set the mode back.
    windowsErrorReporting: kernel32 ? (kernel32.GetErrorMode() & SEM_NOGPFAULTERRORBOX) === 0 : null,
  }
}

/** Turns Windows error reporting back on and starts the memory samples. Returns a stop for tests. */
export async function startCrashDiagnostics(write: (line: string) => void = (line) => process.stdout.write(line)) {
  const kernel32 = await loadKernel32()
  kernel32?.WerSetFlags(WER_FAULT_REPORTING_FLAG_QUEUE | WER_FAULT_REPORTING_NO_UI)
  kernel32?.SetErrorMode(kernel32.GetErrorMode() & ~SEM_NOGPFAULTERRORBOX)
  const sample = () => write(`${MEMORY_LINE_PREFIX}${JSON.stringify(memorySample(kernel32))}\n`)
  sample()
  const timer = setInterval(sample, MEMORY_SAMPLE_INTERVAL_MS)
  timer.unref()
  return () => clearInterval(timer)
}
