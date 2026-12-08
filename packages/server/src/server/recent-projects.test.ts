import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGitCommand } from "../utils/run-git-command.js";
import { discoverRecentProjects, type RecentProjectsEnvironment } from "./recent-projects.js";

let root: string;
let home: string;

function repository(name: string): string {
  const directory = path.join(root, "code", name);
  mkdirSync(directory, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "ignore" });
  git("init", "-q");
  git(
    "-c",
    "user.email=qa@localhost",
    "-c",
    "user.name=QA",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Initial",
  );
  return realpathSync(directory);
}

// The workspace's @types/node predates zstd in node:zlib.
function zstdCompress(text: string): Buffer {
  const compress: unknown = Reflect.get(zlib, "zstdCompressSync");
  if (typeof compress !== "function") throw new Error("this Node has no zstd in node:zlib");
  const compressed: unknown = compress(Buffer.from(text));
  if (!Buffer.isBuffer(compressed)) throw new Error("zstdCompressSync did not return a Buffer");
  return compressed;
}

function write(file: string, text: string | Buffer, usedAt: Date): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, usedAt, usedAt);
  utimesSync(path.dirname(file), usedAt, usedAt);
}

function environment(
  overrides: Partial<RecentProjectsEnvironment> = {},
): RecentProjectsEnvironment {
  return {
    home,
    env: {},
    platform: "linux",
    ignoredRoots: [],
    runGit: runGitCommand,
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "recent-projects-"));
  home = path.join(root, "home");
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("discoverRecentProjects", () => {
  it("lists each git project once, from every tool that used it, newest first", async () => {
    const duel = repository("duel");
    const coffee = repository("coffee");
    mkdirSync(path.join(duel, "packages", "app"), { recursive: true });
    const worktree = path.join(root, "worktrees", "duel-feature");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feature", worktree], { cwd: duel });

    // Claude Code: the working directory is in a message, not the first line.
    write(
      path.join(home, ".claude", "projects", "-code-duel-packages-app", "session.jsonl"),
      [
        JSON.stringify({ type: "summary", sessionId: "s1" }),
        JSON.stringify({ type: "user", cwd: path.join(duel, "packages", "app") }),
      ].join("\n"),
      new Date("2026-10-20T10:00:00Z"),
    );
    // Codex, in a worktree of the same project.
    write(
      path.join(home, ".codex", "sessions", "2026", "10", "27", "rollout-1.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "c1", cwd: worktree } })}\n`,
      new Date("2026-10-27T10:00:00Z"),
    );
    // VS Code: a project, a remote folder and a folder outside git.
    const storage = path.join(home, ".config", "Code", "User", "workspaceStorage");
    write(
      path.join(storage, "a", "workspace.json"),
      JSON.stringify({ folder: pathToFileURL(coffee).href }),
      new Date("2026-10-25T10:00:00Z"),
    );
    write(
      path.join(storage, "b", "workspace.json"),
      JSON.stringify({ folder: "vscode-remote://ssh-remote+box/home/me/project" }),
      new Date("2026-10-26T10:00:00Z"),
    );
    const plain = path.join(root, "code", "notes");
    mkdirSync(plain, { recursive: true });
    write(
      path.join(storage, "c", "workspace.json"),
      JSON.stringify({ folder: pathToFileURL(plain).href }),
      new Date("2026-10-28T10:00:00Z"),
    );

    const projects = await discoverRecentProjects(environment());

    expect(projects).toEqual([
      {
        path: duel,
        name: "duel",
        sources: ["claude", "codex"],
        lastUsedAt: "2026-10-27T10:00:00.000Z",
      },
      { path: coffee, name: "coffee", sources: ["vscode"], lastUsedAt: "2026-10-25T10:00:00.000Z" },
    ]);
  });

  it("leaves out scratch folders, folders that are gone and a repository at the home folder", async () => {
    const scratch = path.join(root, "scratch");
    const scratchRepo = path.join(scratch, "experiment");
    mkdirSync(scratchRepo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: scratchRepo });
    execFileSync("git", ["init", "-q"], { cwd: home });
    const usedAt = new Date("2026-10-27T10:00:00Z");
    for (const [index, cwd] of [scratchRepo, path.join(root, "deleted"), home].entries()) {
      write(
        path.join(home, ".codex", "sessions", "2026", "10", "27", `rollout-${index}.jsonl`),
        `${JSON.stringify({ type: "session_meta", payload: { cwd } })}\n`,
        usedAt,
      );
    }

    expect(await discoverRecentProjects(environment({ ignoredRoots: [scratch] }))).toEqual([]);
  });

  it("never offers a battle side, and counts a chat's worktree toward its project", async () => {
    const desk = repository("desk");
    // A battle side keeps its own git folder next to it, so git reports it as its own repository.
    const battle = path.join(desk, ".agent-duel", "worktrees", "6f00896a16", "generation-1-b");
    mkdirSync(battle, { recursive: true });
    execFileSync("git", ["init", "-q", `--separate-git-dir=${battle}.git`], { cwd: battle });
    // A "New worktree" chat is a linked worktree of the project.
    const chat = path.join(desk, ".agent-duel", "worktrees", "special-yak");
    execFileSync("git", ["worktree", "add", "-q", "--detach", chat], { cwd: desk });
    const storage = path.join(home, ".config", "Code", "User", "workspaceStorage");
    write(
      path.join(storage, "a", "workspace.json"),
      JSON.stringify({ folder: pathToFileURL(battle).href }),
      new Date("2026-11-20T10:00:00Z"),
    );
    write(
      path.join(storage, "b", "workspace.json"),
      JSON.stringify({ folder: pathToFileURL(chat).href }),
      new Date("2026-11-19T10:00:00Z"),
    );

    expect(await discoverRecentProjects(environment())).toEqual([
      { path: desk, name: "desk", sources: ["vscode"], lastUsedAt: "2026-11-19T10:00:00.000Z" },
    ]);
  });

  it("reads Codex sessions that Codex stored compressed", async () => {
    const duel = repository("duel");
    const coffee = repository("coffee");
    const day = path.join(home, ".codex", "sessions", "2026", "10", "27");
    // The working directory is in the first record; the rest of the session follows it.
    const rollout = [
      JSON.stringify({ type: "session_meta", payload: { id: "c1", cwd: duel } }),
      ...Array.from({ length: 2000 }, (_, index) =>
        JSON.stringify({ type: "response_item", payload: { text: `line ${index}`.repeat(20) } }),
      ),
    ].join("\n");
    write(
      path.join(day, "rollout-1.jsonl.zst"),
      zstdCompress(rollout),
      new Date("2026-10-27T10:00:00Z"),
    );
    write(
      path.join(day, "rollout-2.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "c2", cwd: coffee } })}\n`,
      new Date("2026-10-27T09:00:00Z"),
    );
    // Not a zstd stream: skipped, and the others still count.
    write(
      path.join(day, "rollout-3.jsonl.zst"),
      JSON.stringify({ type: "session_meta", payload: { id: "c3", cwd: coffee } }),
      new Date("2026-10-27T11:00:00Z"),
    );

    expect(await discoverRecentProjects(environment())).toEqual([
      { path: duel, name: "duel", sources: ["codex"], lastUsedAt: "2026-10-27T10:00:00.000Z" },
      { path: coffee, name: "coffee", sources: ["codex"], lastUsedAt: "2026-10-27T09:00:00.000Z" },
    ]);
  });

  it("finds nothing, without failing, when no tool has history here", async () => {
    expect(await discoverRecentProjects(environment({ platform: "darwin" }))).toEqual([]);
  });
});
