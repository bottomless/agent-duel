import { statSync, statfsSync } from "node:fs";
import os from "node:os";

// What the machine looked like when a crash was recorded. The logs say what the app was doing;
// these lines say whether the machine could still run it: a full disk stops Windows growing its
// page file, and every process that then asks for memory fails at once.
//
// No line names a path, the computer, the user or a network address (docs/accounts.md): a disk is
// named by what the app keeps on it.

// Windows exit codes worth a name: NTSTATUS values a crashed process exits with, and the ones
// Chromium uses for its child processes.
const WINDOWS_EXIT_CODES: Record<number, string> = {
  0x40000015: "STATUS_FATAL_APP_EXIT, abort()",
  0x80000003: "STATUS_BREAKPOINT, a failed assertion",
  0xc0000005: "STATUS_ACCESS_VIOLATION",
  0xc0000017: "STATUS_NO_MEMORY",
  0xc000001d: "STATUS_ILLEGAL_INSTRUCTION",
  0xc0000022: "STATUS_ACCESS_DENIED",
  0xc00000fd: "STATUS_STACK_OVERFLOW",
  0xc000012d: "STATUS_COMMITMENT_LIMIT, the system ran out of memory and page file",
  0xc0000135: "STATUS_DLL_NOT_FOUND",
  0xc0000139: "STATUS_ENTRYPOINT_NOT_FOUND, a Windows function this version lacks",
  0xc000013a: "STATUS_CONTROL_C_EXIT",
  0xc0000142: "STATUS_DLL_INIT_FAILED, often no memory left to start the process",
  0xc0000374: "STATUS_HEAP_CORRUPTION",
  0xc0000409: "STATUS_STACK_BUFFER_OVERRUN, a fail-fast abort",
  0xc000041d: "STATUS_FATAL_USER_CALLBACK_EXCEPTION",
  0xc0000428: "STATUS_INVALID_IMAGE_HASH, blocked by code integrity",
  0xc0000602: "STATUS_FAIL_FAST_EXCEPTION",
  0xe0000008: "Chromium out of memory",
};

/** An exit code as the platform names it, such as `0xC0000409 STATUS_STACK_BUFFER_OVERRUN`. */
export function describeExitCode(
  code: number | null | undefined,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (code === null || code === undefined) return null;
  if (platform === "win32") {
    // Node reports Windows codes unsigned and Chromium signed; both are the same 32 bits.
    const unsigned = code >>> 0;
    if (unsigned < 0x10000000) return `exit code ${code}`;
    const hex = `0x${unsigned.toString(16).toUpperCase().padStart(8, "0")}`;
    const name = WINDOWS_EXIT_CODES[unsigned];
    return name ? `exit code ${hex}: ${name}` : `exit code ${hex}`;
  }
  // A shell-style 128 + n is the signal n.
  const signal = Object.entries(os.constants.signals).find(([, number]) => number === code - 128);
  return code > 128 && signal ? `exit code ${code}: ${signal[0]}` : `exit code ${code}`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

/** A clock's offset from UTC, east positive, such as `UTC+05:30`. */
export function formatUtcOffset(minutesEast: number): string {
  const sign = minutesEast < 0 ? "-" : "+";
  const minutes = Math.abs(minutesEast);
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  return `UTC${sign}${hours}:${String(minutes % 60).padStart(2, "0")}`;
}

export function formatDuration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.floor(seconds)}s`;
}

// Each line is read on its own, so one that fails leaves the rest.
function line(read: () => string | null): string[] {
  try {
    const value = read();
    return value ? [value] : [];
  } catch {
    return [];
  }
}

/** Free space on the disks the app depends on, one entry per disk. */
function describeDisks(home: string, platform: NodeJS.Platform): string | null {
  const roles: [string, string][] = [
    ["app data", home],
    ["temp", os.tmpdir()],
    ["system", platform === "win32" ? `${process.env.SystemDrive ?? "C:"}\\` : "/"],
  ];
  // Keyed by device, since free space moves between reads and two disks can be the same size.
  const disks = new Map<number, { free: number; total: number; roles: string[] }>();
  for (const [role, location] of roles) {
    try {
      const device = statSync(location).dev;
      const known = disks.get(device);
      if (known) {
        known.roles.push(role);
        continue;
      }
      const stats = statfsSync(location);
      disks.set(device, {
        free: stats.bavail * stats.bsize,
        total: stats.blocks * stats.bsize,
        roles: [role],
      });
    } catch {
      // A disk that cannot be read is left out.
    }
  }
  if (disks.size === 0) return null;
  const entries = [...disks.values()].map(
    (disk) => `${formatBytes(disk.free)} of ${formatBytes(disk.total)} (${disk.roles.join(", ")})`,
  );
  return `disk free: ${entries.join("; ")}`;
}

/**
 * Lines describing the machine and this process as the crash is recorded. Synchronous and cheap, so
 * it runs in a process about to exit. A report recorded on the next start, such as an unclean
 * shutdown, describes that start.
 */
export function describeSystemState(input: {
  readonly home: string;
  readonly exitCode?: number | null;
  readonly platform?: NodeJS.Platform;
}): string[] {
  const platform = input.platform ?? process.platform;
  // The process recording the crash, never the engine: the daemon records the engine's crashes.
  const recorder = process.versions.electron ? "app" : "daemon";
  return [
    ...line(() => describeExitCode(input.exitCode, platform)),
    ...line(() => `memory: ${formatBytes(os.freemem())} free of ${formatBytes(os.totalmem())}`),
    ...line(() => describeDisks(input.home, platform)),
    ...line(
      () =>
        `uptime: system ${formatDuration(os.uptime())}, ${recorder} ${formatDuration(process.uptime())}`,
    ),
    ...line(() => {
      const usage = process.memoryUsage();
      return `${recorder} memory: rss ${formatBytes(usage.rss)}, heap ${formatBytes(usage.heapUsed)} of ${formatBytes(usage.heapTotal)}`;
    }),
    ...line(() => `cpus: ${os.availableParallelism()}`),
    // The desktop log stamps its lines in local time and the daemon's log in UTC.
    ...line(() => `time zone: ${formatUtcOffset(-new Date().getTimezoneOffset())}`),
  ];
}
