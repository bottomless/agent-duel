import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  describeExitCode,
  describeSystemState,
  formatBytes,
  formatDuration,
  formatUtcOffset,
} from "./system-state.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "crash-system-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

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

  it("formats sizes and durations for a person to read", () => {
    expect(formatBytes(42.8 * 1024 ** 2)).toBe("43 MB");
    expect(formatBytes(15.9 * 1024 ** 3)).toBe("15.9 GB");
    expect(formatDuration(42)).toBe("42s");
    expect(formatDuration(2 * 3_600 + 13 * 60)).toBe("2h 13m");
    expect(formatDuration(3 * 86_400 + 4 * 3_600)).toBe("3d 4h");
    expect(formatUtcOffset(330)).toBe("UTC+05:30");
    expect(formatUtcOffset(-480)).toBe("UTC-08:00");
    expect(formatUtcOffset(0)).toBe("UTC+00:00");
  });
});
