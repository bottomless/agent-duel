// Runs on POSIX with node-pty's Windows pid timing emulated, so the Windows rehome path is
// covered on a Mac. Real Windows runs the same code with the real ConPTY timing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPlatform } from "../test-utils/platform.js";
import { createTerminal, type TerminalSession } from "./terminal.js";

// node-pty on Windows starts a terminal with pid 0. Its ConPTY agent gets the shell's pid when
// the output worker is ready, and the terminal copies it once the output pipe connects.
const conpty = vi.hoisted(() => ({ emulate: false, agentPidAfterMs: 30, pidAfterMs: 300 }));

vi.mock("node-pty", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node-pty")>();
  const spawn: typeof actual.spawn = (...args) => {
    const real = actual.spawn(...args);
    if (!conpty.emulate) return real;
    const spawnedAt = Date.now();
    const after = (ms: number) => Date.now() - spawnedAt >= ms;
    const agent = {
      get innerPid() {
        return after(conpty.agentPidAfterMs) ? real.pid : 0;
      },
    };
    return new Proxy(real, {
      get(target, key) {
        if (key === "pid") return after(conpty.pidAfterMs) ? target.pid : 0;
        if (key === "_agent") return agent;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { ...actual, spawn };
});

const sessions: TerminalSession[] = [];
const directories: string[] = [];

afterEach(() => {
  conpty.emulate = false;
  for (const session of sessions.splice(0)) {
    session.kill();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function asWindows<T>(run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  if (!original) throw new Error("process.platform has no descriptor");
  Object.defineProperty(process, "platform", { ...original, value: "win32" });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

describe.skipIf(isPlatform("win32"))("terminal rehome with Windows pid timing", () => {
  it("returns once the replacement shell has a pid, so the worker never saves pid 0", async () => {
    const session = await createTerminal({
      cwd: makeDirectory("rehome-pid-a-"),
      workspaceId: "ws-rehome-pid",
      shell: "/bin/sh",
    });
    sessions.push(session);
    const before = session.pid;

    conpty.emulate = true;
    await asWindows(() => session.rehome({ cwd: makeDirectory("rehome-pid-b-") }));

    // Read right away, as the terminal worker does when it saves the rehomed terminal.
    expect(session.pid).toBeGreaterThan(0);
    expect(session.pid).not.toBe(before);
  });
});
