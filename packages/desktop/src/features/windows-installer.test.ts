import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startWindowsInstaller } from "./windows-installer";

// Shell scripts stand in for the installer, so these need a POSIX host.
describe.skipIf(process.platform === "win32")("startWindowsInstaller", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "windows-installer-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function installer(body: string): Promise<string> {
    const file = path.join(dir, "setup.sh");
    await writeFile(file, `#!/bin/sh\n${body}\n`);
    await chmod(file, 0o755);
    return file;
  }

  it("resolves while the installer keeps running, with electron-updater's arguments", async () => {
    await startWindowsInstaller(await installer(`echo "$@" > "${dir}/args"\nsleep 3`));
    expect(await readFile(path.join(dir, "args"), "utf8")).toBe("--updated --force-run\n");
  });

  it("rejects when the installer ends right away", async () => {
    await expect(startWindowsInstaller(await installer("exit 7"))).rejects.toThrow("(7)");
    await expect(startWindowsInstaller(await installer("exit 0"))).rejects.toThrow("(0)");
    await expect(startWindowsInstaller(await installer("kill -9 $$"))).rejects.toThrow("(SIGKILL)");
  });

  it("rejects when the installer cannot start", async () => {
    await expect(startWindowsInstaller(path.join(dir, "missing.exe"))).rejects.toThrow("ENOENT");
    const blocked = await installer("sleep 3");
    await chmod(blocked, 0o644);
    await expect(startWindowsInstaller(blocked)).rejects.toThrow("EACCES");
  });
});
