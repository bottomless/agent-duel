import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FALLBACK_ROOT_ENV,
  fallbackOwner,
  fallbackRoot,
  fallbackStatePath,
  oldLocalStateCopiesIn,
} from "./local-state-fallback.js";
import { isPaseoOwnedWorktreeCwd, localWorktreesRoot } from "./worktree.js";

let directory: string;
let checkout: string;
let root: string;

/**
 * What the Arena backend writes when it moves a checkout's state out of OneDrive
 * (`arena-backend/packages/opencode/src/worktree/onedrive/fallback.ts`). Spelled out here so a
 * change to the convention on either side fails a test.
 */
async function enableFallback(target: string): Promise<string> {
  const real = await realpath(target);
  const identity = process.platform === "win32" ? real.toLowerCase() : real;
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  const name = path.basename(identity).replace(/[^A-Za-z0-9._-]+/g, "_");
  const project = path.join(root, `${name}-${hash}`);
  await mkdir(path.join(project, ".agent-duel"), { recursive: true });
  await writeFile(path.join(project, "checkout"), `${real}\n`);
  return project;
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(tmpdir(), "local-state-fallback-")));
  checkout = path.join(directory, "My App");
  root = path.join(directory, "fallback");
  await mkdir(checkout);
});

afterEach(async () => {
  delete process.env[FALLBACK_ROOT_ENV];
  await rm(directory, { recursive: true, force: true });
});

describe("local state fallback", () => {
  it("lives under LocalAppData on Windows only, unless overridden", () => {
    expect(fallbackRoot({ LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }, "win32")).toBe(
      path.join("C:\\Users\\dev\\AppData\\Local", "agent-duel", "projects"),
    );
    expect(fallbackRoot({ LOCALAPPDATA: "/x" }, "darwin")).toBeUndefined();
    expect(fallbackRoot({ [FALLBACK_ROOT_ENV]: "/state" }, "linux")).toBe("/state");
  });

  it("finds the backend's directory for the checkout once it holds a record", async () => {
    expect(await fallbackStatePath(checkout, root)).toBeUndefined();
    const project = await enableFallback(checkout);
    expect(await fallbackStatePath(checkout, root)).toBe(path.join(project, ".agent-duel"));
  });

  it("names the checkout a path inside the fallback belongs to", async () => {
    const project = await enableFallback(checkout);
    const slot = path.join(project, ".agent-duel", "worktrees", "abcd1234", "src");
    expect(await fallbackOwner(slot, root)).toEqual({ checkout, prefix: project });
    expect(await fallbackOwner(path.join(directory, "elsewhere"), root)).toBeUndefined();
  });

  it("puts new worktrees in the fallback and still owns them there", async () => {
    process.env[FALLBACK_ROOT_ENV] = root;
    expect(await localWorktreesRoot(checkout)).toBe(
      path.join(checkout, ".agent-duel", "worktrees"),
    );
    const project = await enableFallback(checkout);
    const worktreeRoot = path.join(project, ".agent-duel", "worktrees");
    expect(await localWorktreesRoot(checkout)).toBe(worktreeRoot);

    const worktree = path.join(worktreeRoot, "abcd1234");
    await mkdir(path.join(worktree, "src"), { recursive: true });
    await expect(
      isPaseoOwnedWorktreeCwd(path.join(worktree, "src"), { knownGitCommonDir: null }),
    ).resolves.toEqual({ allowed: true, repoRoot: checkout, worktreeRoot, worktreePath: worktree });
  });
});

describe("oldLocalStateCopiesIn", () => {
  it("lists the old .agent-duel copies a move recorded and still there, nothing else", async () => {
    const other = path.join(directory, "Other");
    const moved = path.join(checkout, ".agent-duel-old-1764000000000");
    const deleted = path.join(checkout, ".agent-duel-old-1763000000000");
    await mkdir(path.join(checkout, ".agent-duel"));
    await mkdir(path.join(moved, "worktrees"), { recursive: true });
    // The user's own folder with the same prefix, never recorded.
    await mkdir(path.join(checkout, ".agent-duel-old-personal-notes"));
    await mkdir(other);
    const project = await enableFallback(checkout);
    // As the backend's `recordOldCopy` writes it, one path a line; the user deleted one since.
    await writeFile(
      path.join(project, "old-copies"),
      `${deleted}\n${moved}\n${path.join(other, ".agent-duel-old-1")}\n`,
    );
    expect(
      await oldLocalStateCopiesIn([checkout, other, path.join(directory, "gone")], root),
    ).toEqual([{ projectRoot: checkout, path: moved }]);
  });
});
