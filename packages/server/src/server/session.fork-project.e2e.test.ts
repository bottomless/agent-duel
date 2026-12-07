import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import {
  createDaemonTestContext,
  type DaemonTestContext,
} from "@server/server/test-utils/daemon-test-context.js";
import { createTestAgentClients } from "@server/server/test-utils/fake-agent-client.js";

let ctx: DaemonTestContext;
let repoDir: string;

beforeEach(async ({ onTestFinished }) => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "fork-project-"));
  onTestFinished(() => rmSync(tempRoot, { recursive: true, force: true }));
  repoDir = path.join(realpathSync(tempRoot), "repo");
  initializeGitRepo(repoDir);

  const clients = createTestAgentClients();
  // The inherited fake has no forkSession; the failed-fork suite installs one the same way.
  clients.opencode.forkSession = async (input) =>
    clients.opencode.createSession(input.config, input.launchContext);
  ctx = await createDaemonTestContext({ agentClients: clients });
  onTestFinished(ctx.cleanup);
});

function initializeGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main", dir], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: dir, stdio: "pipe" });
  writeFileSync(path.join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
    cwd: dir,
    stdio: "pipe",
  });
}

// #237: a same-worktree fork of a worktree chat was filed under a new project named
// after the worktree folder. The fork request mirrors the app: source cwd, no worktree target.
test("a same-worktree fork of a worktree chat stays in the source chat's project", async () => {
  const source = await ctx.client.createAgent({
    config: { provider: "opencode", cwd: repoDir, title: "Poem" },
    worktree: { mode: "branch-off", newBranch: "poem", base: "main", workspaceTitle: "Poem" },
    initialPrompt: "Say done.",
  });
  await ctx.client.waitForFinish(source.id, 10_000);
  expect(path.dirname(source.cwd)).toBe(path.join(repoDir, ".agent-duel", "worktrees"));
  const sourceWorkspace = await ctx.client.findWorkspace(source.workspaceId);
  expect(sourceWorkspace).toMatchObject({
    projectId: expect.any(String),
    projectRootPath: repoDir,
  });
  const projectsBefore = (await ctx.client.listProjects()).projects;
  expect(projectsBefore.map((project) => project.projectId)).toEqual([sourceWorkspace!.projectId]);

  const fork = await ctx.client.createAgent({
    config: { provider: "opencode", cwd: source.cwd, title: "Poem (2)" },
    forkFrom: { sourceAgentId: source.id },
  });

  expect(fork.cwd).toBe(source.cwd);
  expect(fork.workspaceId).not.toBe(source.workspaceId);
  const forkWorkspace = await ctx.client.findWorkspace(fork.workspaceId);
  expect(forkWorkspace).toMatchObject({
    projectId: sourceWorkspace!.projectId,
    projectRootPath: repoDir,
    name: "Poem (2)",
  });
  expect((await ctx.client.listProjects()).projects).toEqual(projectsBefore);

  await ctx.client.archivePaseoWorktree({ worktreePath: source.cwd });
});

test("a same-directory fork without a source workspace creates a project for the directory", async () => {
  const source = await ctx.client.resumeAgent({
    provider: "opencode",
    sessionId: "unregistered-provider-session",
    metadata: { cwd: repoDir },
  });
  expect(source.workspaceId).toBeUndefined();

  const fork = await ctx.client.createAgent({
    config: { provider: "opencode", cwd: source.cwd },
    forkFrom: { sourceAgentId: source.id },
  });

  expect(await ctx.client.findWorkspace(fork.workspaceId)).toMatchObject({
    workspaceDirectory: repoDir,
    projectRootPath: repoDir,
  });
});
