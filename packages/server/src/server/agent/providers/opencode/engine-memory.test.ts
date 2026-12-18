import { describe, expect, test } from "vitest";
import { describeEngineMemory, latestEngineMemoryLine } from "./engine-memory.js";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function memoryLine(overrides: Record<string, unknown> = {}): string {
  const sample = {
    uptime: 11_520,
    rss: 1.2 * GiB,
    peakRss: 2 * GiB,
    commit: 1.5 * GiB,
    peakCommit: 2.3 * GiB,
    heapUsed: 410 * MiB,
    external: 80 * MiB,
    arrayBuffers: 60 * MiB,
    systemCommit: { used: 28.3 * GiB, limit: 36 * GiB },
    windowsErrorReporting: true,
    ...overrides,
  };
  return `[arena-memory] ${JSON.stringify(sample)}`;
}

describe("latestEngineMemoryLine", () => {
  test("is the newest complete memory line, among the engine's other output", () => {
    const older = memoryLine({ uptime: 30 });
    const newer = memoryLine({ uptime: 60 });
    const stdout = `Agent Arena backend listening on http://127.0.0.1:4000\n${older}\n[arena-upgrade] done\n${newer}\r\n${memoryLine().slice(0, 40)}`;
    expect(latestEngineMemoryLine(stdout)).toBe(newer);
  });

  test("is null before the engine printed one whole", () => {
    expect(latestEngineMemoryLine("listening on\n")).toBeNull();
    expect(latestEngineMemoryLine(memoryLine())).toBeNull();
  });
});

describe("describeEngineMemory", () => {
  test("says how big the engine and the machine's commit were, and how long before the exit", () => {
    expect(
      describeEngineMemory({ line: memoryLine(), sampledAt: 1_000, exitedAt: 26_000 }),
    ).toEqual({
      title: "engine memory",
      lines: [
        "sampled 25s before the exit, engine up 3h 12m",
        "engine: rss 1.2 GiB (peak 2.0 GiB), commit 1.5 GiB (peak 2.3 GiB), JS heap 410 MiB, external 80 MiB, array buffers 60 MiB",
        "system commit: 28.3 GiB of 36.0 GiB",
      ],
    });
  });

  test("names Windows error reporting when it was off, and leaves out what the platform lacks", () => {
    const line = memoryLine({ systemCommit: null, windowsErrorReporting: false });
    expect(describeEngineMemory({ line, sampledAt: 0, exitedAt: 5_000 })?.lines).toEqual([
      "sampled 5s before the exit, engine up 3h 12m",
      "engine: rss 1.2 GiB (peak 2.0 GiB), commit 1.5 GiB (peak 2.3 GiB), JS heap 410 MiB, external 80 MiB, array buffers 60 MiB",
      "Windows error reporting: off in the engine",
    ]);
  });

  test("is null for a line that is not a memory sample", () => {
    expect(
      describeEngineMemory({ line: "[arena-memory] {", sampledAt: 0, exitedAt: 0 }),
    ).toBeNull();
    expect(
      describeEngineMemory({ line: memoryLine({ rss: "big" }), sampledAt: 0, exitedAt: 0 }),
    ).toBeNull();
  });
});
