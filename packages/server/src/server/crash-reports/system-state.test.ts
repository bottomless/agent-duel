import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeExitCode,
  describeMacMemory,
  describeSystemState,
  formatBytes,
  formatDuration,
  formatUtcOffset,
  startSystemStateSampling,
} from "./system-state.js";

// The real sysctl runs; a test makes it fail to start, as on a Mac out of memory.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "crash-system-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  vi.mocked(execFileSync).mockReset();
  vi.useRealTimers();
});

const onMac = process.platform === "darwin";

describe("crash report system state", () => {
  it("names the Windows exit codes production reported, whichever sign they arrive with", () => {
    // The engine on a machine whose disk was full: Node reports it unsigned.
    expect(describeExitCode(3221226505, "win32")).toBe(
      "exit code 0xC0000409: STATUS_STACK_BUFFER_OVERRUN, a fail-fast abort",
    );
    // Chromium reports the same 32 bits signed.
    expect(describeExitCode(0xc000012d | 0, "win32")).toBe(
      "exit code 0xC000012D: STATUS_COMMITMENT_LIMIT, the system ran out of memory and page file",
    );
    // The engine on Windows 10 1607, older than the engine supports.
    expect(describeExitCode(3221225785, "win32")).toBe(
      "exit code 0xC0000139: STATUS_ENTRYPOINT_NOT_FOUND, a Windows function this version lacks",
    );
    expect(describeExitCode(0xc0001234, "win32")).toBe("exit code 0xC0001234");
    expect(describeExitCode(1, "win32")).toBe("exit code 1");
    expect(describeExitCode(null, "win32")).toBeNull();
  });

  it("names the signal behind a shell-style exit code elsewhere", () => {
    expect(describeExitCode(139, "linux")).toBe("exit code 139: SIGSEGV");
    expect(describeExitCode(1, "darwin")).toBe("exit code 1");
  });

  it("describes memory, disks, uptime and the process without naming a path", () => {
    const lines = describeSystemState({ home, exitCode: 3221226505, platform: "win32" });

    expect(lines[0]).toMatch(/^exit code 0xC0000409/);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^memory: .+ free of .+$/),
        // The home is inside the temp folder, so both are one disk.
        expect.stringMatching(/^disk free: [^;]+ \(app data, temp\b/),
        expect.stringMatching(/^uptime: system .+, daemon .+$/),
        expect.stringMatching(/^daemon memory: rss .+, heap .+ of .+$/),
        expect.stringMatching(/^cpus: \d+$/),
        expect.stringMatching(/^time zone: UTC[+-]\d{2}:\d{2}$/),
      ]),
    );
    const text = lines.join("\n");
    expect(text).not.toContain(home);
    expect(text).not.toContain(os.tmpdir());
    expect(text).not.toContain(os.hostname());
  });

  it("names the daemon run as Electron in node mode, and the app by Electron's process type", () => {
    // The packaged daemon runs the Electron binary with ELECTRON_RUN_AS_NODE, which keeps this.
    Object.defineProperty(process.versions, "electron", { value: "44.2.0", configurable: true });
    try {
      expect(describeSystemState({ home })).toContainEqual(
        expect.stringMatching(/^daemon memory: /),
      );
      Object.defineProperty(process, "type", { value: "browser", configurable: true });
      expect(describeSystemState({ home })).toContainEqual(expect.stringMatching(/^app memory: /));
    } finally {
      Reflect.deleteProperty(process.versions, "electron");
      Reflect.deleteProperty(process, "type");
    }
  });

  it("reads a Mac's memory as its pressure and swap, since its free memory is always low", () => {
    const total = 16 * 1024 ** 3;
    // Two moments on one 16 GiB Mac with about 300 MiB free in both; Activity Monitor was green in the first.
    expect(
      describeMacMemory(
        "1\ntotal = 6144.00M  used = 5199.25M  free = 944.75M  (encrypted)\n",
        total,
      ),
    ).toBe("pressure normal, swap 5.1 GiB used of 6.0 GiB, 16.0 GiB total");
    expect(
      describeMacMemory(
        "2\ntotal = 6144.00M  used = 5087.25M  free = 1056.75M  (encrypted)\n",
        total,
      ),
    ).toBe("pressure warning, swap 5.0 GiB used of 6.0 GiB, 16.0 GiB total");
    expect(describeMacMemory("4\ntotal = 0.00M  used = 0.00M  free = 0.00M  \n", total)).toBe(
      "pressure critical, no swap, 16.0 GiB total",
    );
    expect(describeMacMemory("sysctl: unknown oid\n", total)).toBeNull();
  });

  it.runIf(onMac)("reads this Mac's memory pressure as the crash is recorded", () => {
    expect(describeSystemState({ home, platform: "darwin" })).toContainEqual(
      expect.stringMatching(/^memory: pressure (normal|warning|critical), (swap|no swap)/),
    );
  });

  it.runIf(onMac)("reads the last sample, with its age, when sysctl cannot start", async () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error("spawn EAGAIN");
    });
    // Before the first sample, the total is all there is.
    expect(describeSystemState({ home, platform: "darwin" })).toContainEqual(
      expect.stringMatching(/^memory: [\d.]+ GiB total, pressure not read$/),
    );
    startSystemStateSampling();
    await vi.waitFor(() =>
      expect(describeSystemState({ home, platform: "darwin" })).toContainEqual(
        expect.stringMatching(/^memory: pressure /),
      ),
    );

    vi.useFakeTimers({ now: Date.now() + 90_000, toFake: ["Date"] });
    expect(describeSystemState({ home, platform: "darwin" })).toContainEqual(
      expect.stringMatching(/^memory 1m 30s before: pressure /),
    );

    // A clock set back since the sample cannot say how old it is.
    vi.setSystemTime(Date.now() - 180_000);
    expect(describeSystemState({ home, platform: "darwin" })).toContainEqual(
      expect.stringMatching(/^memory earlier: pressure /),
    );
  });

  it("formats sizes and durations for a person to read", () => {
    expect(formatBytes(42.8 * 1024 ** 2)).toBe("43 MiB");
    expect(formatBytes(15.9 * 1024 ** 3)).toBe("15.9 GiB");
    expect(formatDuration(42)).toBe("42s");
    expect(formatDuration(113)).toBe("1m 53s");
    expect(formatDuration(120)).toBe("2m");
    expect(formatDuration(12 * 60 + 5)).toBe("12m");
    expect(formatDuration(2 * 3_600 + 13 * 60)).toBe("2h 13m");
    expect(formatDuration(3 * 86_400 + 4 * 3_600)).toBe("3d 4h");
    expect(formatUtcOffset(330)).toBe("UTC+05:30");
    expect(formatUtcOffset(-480)).toBe("UTC-08:00");
    expect(formatUtcOffset(0)).toBe("UTC+00:00");
  });
});
