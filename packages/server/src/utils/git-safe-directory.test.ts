import { describe, expect, it } from "vitest";
import { gitSafeDirectoryArgs, safeDirectoryValue } from "./git-safe-directory.js";

describe("git safe.directory", () => {
  it("adds nothing without a directory", () => {
    expect(gitSafeDirectoryArgs(undefined)).toEqual([]);
  });

  it("writes a Windows path with forward slashes", () => {
    expect(safeDirectoryValue("X:\\outer\\app", "win32")).toBe("X:/outer/app");
  });

  it("writes a Windows network path the way git's own message does", () => {
    expect(safeDirectoryValue("\\\\wsl.localhost\\Ubuntu\\root\\app", "win32")).toBe(
      "%(prefix)///wsl.localhost/Ubuntu/root/app",
    );
    expect(safeDirectoryValue("\\\\nas\\share\\app", "win32")).toBe("%(prefix)///nas/share/app");
  });

  it("leaves other platforms' paths as they are", () => {
    expect(safeDirectoryValue("/home/me/app", "linux")).toBe("/home/me/app");
    expect(safeDirectoryValue("//srv/app", "darwin")).toBe("//srv/app");
  });
});
