import { z } from "zod";
import type { CrashReportSection } from "../../../crash-reports/store.js";
import { formatBytes, formatDuration } from "../../../crash-reports/system-state.js";

// The engine prints one every 30 seconds:
// `arena-backend/packages/opencode/src/arena/crash-diagnostics.ts`.
const ENGINE_MEMORY_LINE_PREFIX = "[arena-memory] ";

const bytes = z.number().nonnegative();
const engineMemorySchema = z.object({
  uptime: z.number().nonnegative(),
  rss: bytes,
  peakRss: bytes,
  commit: bytes,
  peakCommit: bytes,
  heapUsed: bytes,
  external: bytes,
  arrayBuffers: bytes,
  systemCommit: z.object({ used: bytes, limit: bytes }).nullable(),
  windowsErrorReporting: z.boolean().nullable(),
});

/** The newest memory line the engine finished printing, or null when there is none yet. */
export function latestEngineMemoryLine(stdout: string): string | null {
  // The last piece has no newline yet, so it may still be printing.
  const complete = stdout.split("\n").slice(0, -1);
  for (let index = complete.length - 1; index >= 0; index -= 1) {
    if (complete[index].startsWith(ENGINE_MEMORY_LINE_PREFIX)) return complete[index].trimEnd();
  }
  return null;
}

function parseSample(line: string): z.infer<typeof engineMemorySchema> | null {
  let json: unknown;
  try {
    json = JSON.parse(line.slice(ENGINE_MEMORY_LINE_PREFIX.length));
  } catch {
    // Not one the engine printed whole.
    return null;
  }
  const parsed = engineMemorySchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/**
 * The engine's last memory sample as a crash report section: whether the engine grew or the
 * machine ran out of commit before it died.
 */
export function describeEngineMemory(input: {
  readonly line: string;
  readonly sampledAt: number;
  readonly exitedAt: number;
}): CrashReportSection | null {
  const sample = parseSample(input.line);
  if (!sample) return null;
  const before = formatDuration(Math.max(0, input.exitedAt - input.sampledAt) / 1000);
  const engine = [
    `rss ${formatBytes(sample.rss)} (peak ${formatBytes(sample.peakRss)})`,
    `commit ${formatBytes(sample.commit)} (peak ${formatBytes(sample.peakCommit)})`,
    `JS heap ${formatBytes(sample.heapUsed)}`,
    `external ${formatBytes(sample.external)}`,
    `array buffers ${formatBytes(sample.arrayBuffers)}`,
  ].join(", ");
  const lines = [
    `sampled ${before} before the exit, engine up ${formatDuration(sample.uptime)}`,
    `engine: ${engine}`,
  ];
  if (sample.systemCommit) {
    const { used, limit } = sample.systemCommit;
    lines.push(`system commit: ${formatBytes(used)} of ${formatBytes(limit)}`);
  }
  // A Windows fast fail leaves no error report then, so the report has nothing more to find.
  if (sample.windowsErrorReporting === false)
    lines.push("Windows error reporting: off in the engine");
  return { title: "engine memory", lines };
}
