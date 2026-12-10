import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentPluginsStatus } from "@getpaseo/protocol/messages";

import { runGitCommand } from "@server/utils/run-git-command.js";
import { createAgentPlugins, type AgentPlugins } from "./index.js";
import { projectImportDirectory, resolveAgentPluginsLayout } from "./layout.js";

interface Sandbox {
  root: string;
  home: string;
  paseoHome: string;
  project: string;
  plugins: AgentPlugins;
  /** `installed_plugins.json`'s `plugins` map, as the fixtures have written it. */
  claudeRegistry: Record<string, unknown[]>;
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

function skill(name: string): string {
  return `---\nname: ${name}\ndescription: The ${name} skill\n---\nUse ${name}.\n`;
}

async function installClaudePlugin(
  sandbox: Sandbox,
  input: {
    key: string;
    scope?: "user" | "local";
    files: Record<string, string>;
  },
): Promise<string> {
  const [name = "", marketplace = ""] = input.key.split("@");
  const installPath = path.join(
    sandbox.home,
    ".claude",
    "plugins",
    "cache",
    marketplace,
    name,
    "1.0.0",
  );
  await write(
    path.join(installPath, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name, description: `The ${name} plugin`, version: "1.0.0" }),
  );
  for (const [file, content] of Object.entries(input.files)) {
    await write(path.join(installPath, file), content);
  }
  const scope = input.scope ?? "user";
  sandbox.claudeRegistry[input.key] = [
    {
      scope,
      installPath,
      version: "1.0.0",
      ...(scope === "local" ? { projectPath: sandbox.project } : {}),
    },
  ];
  await write(
    path.join(sandbox.home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: sandbox.claudeRegistry }),
  );
  return installPath;
}

async function installCodexPlugin(
  sandbox: Sandbox,
  input: {
    name: string;
    marketplace?: string;
    manifest: Record<string, unknown>;
    files: Record<string, string>;
  },
): Promise<void> {
  const root = path.join(
    sandbox.home,
    ".codex",
    "plugins",
    "cache",
    input.marketplace ?? "openai-curated-remote",
    input.name,
    "0.1.0",
  );
  await write(
    path.join(root, ".codex-plugin", "plugin.json"),
    JSON.stringify({ name: input.name, ...input.manifest }),
  );
  for (const [file, content] of Object.entries(input.files)) {
    await write(path.join(root, file), content);
  }
}

function plugin(
  status: AgentPluginsStatus["global"] | NonNullable<AgentPluginsStatus["project"]>,
  id: string,
) {
  const found = status.plugins.find((entry) => entry.id === id);
  if (!found)
    throw new Error(`No plugin ${id} in ${status.plugins.map((entry) => entry.id).join(", ")}`);
  return found;
}

function projectOf(status: AgentPluginsStatus): NonNullable<AgentPluginsStatus["project"]> {
  if (!status.project) throw new Error("Expected a project status");
  return status.project;
}

function globalImport(sandbox: Sandbox): string {
  return resolveAgentPluginsLayout(sandbox.paseoHome).global;
}

describe("agent plugins", () => {
  let sandbox: Sandbox;

  beforeEach(async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-plugins-")));
    const home = path.join(root, "home");
    const paseoHome = path.join(root, "paseo");
    const project = path.join(root, "repo");
    await fs.mkdir(project, { recursive: true });
    execFileSync("git", ["init", "-q", project]);
    sandbox = {
      root,
      home,
      paseoHome,
      project,
      plugins: createAgentPlugins({ paseoHome, home, runGit: runGitCommand }),
      claudeRegistry: {},
    };
    await sandbox.plugins.start();
  });

  afterEach(async () => {
    await fs.rm(sandbox.root, { recursive: true, force: true });
  });

  it("lists global plugins as pending and imports nothing until the user reviews them", async () => {
    await installClaudePlugin(sandbox, {
      key: "slack@directory",
      files: { "skills/slack-search/SKILL.md": skill("slack-search") },
    });

    const status = await sandbox.plugins.getStatus(null);

    expect(status.global.reviewed).toBe(false);
    expect(plugin(status.global, "claude-code:slack@directory")).toMatchObject({
      name: "slack",
      state: "pending",
      contents: { skills: 1, commands: 0, agents: 0, mcpServers: [] },
    });
    expect(await exists(path.join(globalImport(sandbox), "skills"))).toBe(false);
  });

  it("imports the global plugins the user keeps and leaves out the ones they turn off", async () => {
    const slack = await installClaudePlugin(sandbox, {
      key: "slack@directory",
      files: {
        "skills/slack-search/SKILL.md": skill("slack-search"),
        "commands/standup.md": "---\ndescription: Standup\n---\nWrite my standup.\n",
        ".mcp.json": JSON.stringify({
          mcpServers: {
            local: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] },
            slack: { type: "http", url: "https://mcp.slack.com/mcp" },
          },
        }),
      },
    });
    await installClaudePlugin(sandbox, {
      key: "noisy@directory",
      files: { "skills/noisy/SKILL.md": skill("noisy") },
    });

    const status = await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: ["claude-code:slack@directory"],
      disabled: ["claude-code:noisy@directory"],
    });

    expect(status.global.reviewed).toBe(true);
    expect(plugin(status.global, "claude-code:slack@directory").state).toBe("on");
    expect(plugin(status.global, "claude-code:noisy@directory").state).toBe("off");
    const target = globalImport(sandbox);
    expect(await exists(path.join(target, "skills", "slack-search", "SKILL.md"))).toBe(true);
    expect(await exists(path.join(target, "commands", "standup.md"))).toBe(true);
    expect(await exists(path.join(target, "skills", "noisy"))).toBe(false);
    expect(await readJson(path.join(target, "opencode.jsonc"))).toEqual({
      mcp: {
        servers: {
          local: { type: "local", command: ["node", path.join(slack, "server.js")] },
          slack: { type: "remote", url: "https://mcp.slack.com/mcp" },
        },
      },
      // Each contestant of a battle calls a server on its own; Ask before tools asks for each call.
      permissions: [
        { action: "local_*", resource: "*", effect: "ask" },
        { action: "slack_*", resource: "*", effect: "ask" },
      ],
    });
  });

  it("neither imports nor counts a plugin agent named after an engine agent", async () => {
    await installClaudePlugin(sandbox, {
      key: "planner@directory",
      files: {
        "agents/plan.md": "---\nname: plan\ndescription: Plans\n---\nPlan it.\n",
        "agents/helper.md": "---\nname: helper\ndescription: Helps\n---\nHelp.\n",
      },
    });

    const status = await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: ["claude-code:planner@directory"],
      disabled: [],
    });

    expect(plugin(status.global, "claude-code:planner@directory").contents.agents).toBe(1);
    const target = globalImport(sandbox);
    expect(await exists(path.join(target, "agents", "helper.md"))).toBe(true);
    expect(await exists(path.join(target, "agents", "plan.md"))).toBe(false);
  });

  it("imports a global plugin installed after the review on its own and reports it as added", async () => {
    await sandbox.plugins.saveSelection({ scope: { kind: "global" }, enabled: [], disabled: [] });
    await installClaudePlugin(sandbox, {
      key: "later@directory",
      files: { "skills/later/SKILL.md": skill("later") },
    });

    const status = await sandbox.plugins.getStatus(null);

    expect(plugin(status.global, "claude-code:later@directory").state).toBe("on");
    expect(status.global.added).toEqual(["claude-code:later@directory"]);
    expect(await exists(path.join(globalImport(sandbox), "skills", "later", "SKILL.md"))).toBe(
      true,
    );
    const acknowledged = await sandbox.plugins.acknowledgeAdded(status.global.added);
    expect(acknowledged.global.added).toEqual([]);
  });

  it("imports Codex plugin skills and MCP servers, and leaves out ChatGPT-app plugins", async () => {
    await installCodexPlugin(sandbox, {
      name: "visualize",
      manifest: { skills: "./skills/", interface: { displayName: "Visualize" } },
      files: { "skills/chart/SKILL.md": skill("chart") },
    });
    await installCodexPlugin(sandbox, {
      name: "runway",
      manifest: {},
      files: {
        "mcp.json": JSON.stringify({
          mcpServers: { runway: { type: "streamable-http", url: "https://mcp.runwayml.com/mcp" } },
        }),
      },
    });
    await installCodexPlugin(sandbox, {
      name: "pages",
      manifest: { apps: "./.app.json" },
      files: {
        ".app.json": JSON.stringify({
          apps: { pages: { id: "connector_openai_pages", required: true } },
        }),
        "skills/write-page/SKILL.md": skill("write-page"),
      },
    });

    const status = await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: [],
      disabled: [],
    });

    expect(plugin(status.global, "codex:visualize@openai-curated-remote")).toMatchObject({
      name: "Visualize",
      state: "on",
    });
    expect(status.global.plugins.map((entry) => entry.id)).not.toContain(
      "codex:pages@openai-curated-remote",
    );
    const target = globalImport(sandbox);
    expect(await exists(path.join(target, "skills", "chart", "SKILL.md"))).toBe(true);
    expect(await exists(path.join(target, "skills", "write-page"))).toBe(false);
    expect(await readJson(path.join(target, "opencode.jsonc"))).toEqual({
      mcp: { servers: { runway: { type: "remote", url: "https://mcp.runwayml.com/mcp" } } },
      permissions: [{ action: "runway_*", resource: "*", effect: "ask" }],
    });
  });

  it("leaves out the Codex plugins the ChatGPT app installs on its own", async () => {
    await installCodexPlugin(sandbox, {
      name: "visualize",
      marketplace: "openai-bundled",
      manifest: {},
      files: { "skills/visualize/SKILL.md": skill("visualize") },
    });
    await installCodexPlugin(sandbox, {
      name: "computer-use",
      marketplace: "openai-bundled-alpha",
      manifest: {},
      files: {
        ".mcp.json": JSON.stringify({ mcpServers: { cua_repl: { command: "node_repl" } } }),
      },
    });
    await installCodexPlugin(sandbox, {
      name: "documents",
      marketplace: "openai-primary-runtime",
      manifest: {},
      files: { "skills/documents/SKILL.md": skill("documents") },
    });
    await installCodexPlugin(sandbox, {
      name: "linear",
      marketplace: "openai-curated",
      manifest: {},
      files: { "skills/linear/SKILL.md": skill("linear") },
    });
    // The app switches its plugins on in Codex's config, so the entries prove nothing.
    await write(
      path.join(sandbox.home, ".codex", "config.toml"),
      [
        '[plugins."visualize@openai-bundled"]',
        "enabled = true",
        '[plugins."linear@openai-curated"]',
        "enabled = true",
      ].join("\n"),
    );

    const status = await sandbox.plugins.getStatus(null);

    expect(status.global.plugins.map((entry) => entry.id)).toEqual(["codex:linear@openai-curated"]);
  });

  it("skips Codex plugins that Codex has turned off", async () => {
    await installCodexPlugin(sandbox, {
      name: "visualize",
      manifest: {},
      files: { "skills/chart/SKILL.md": skill("chart") },
    });
    await write(
      path.join(sandbox.home, ".codex", "config.toml"),
      '[plugins."visualize@openai-curated"]\nenabled = false\n',
    );

    const status = await sandbox.plugins.getStatus(null);

    expect(status.global.plugins).toEqual([]);
  });

  it("reports a plugin rulesync refuses and still imports the others", async () => {
    const broken = await installClaudePlugin(sandbox, {
      key: "broken@directory",
      files: { "skills/broken/SKILL.md": skill("broken") },
    });
    await fs.symlink("/etc/hosts", path.join(broken, "skills", "broken", "hosts"));
    await installClaudePlugin(sandbox, {
      key: "fine@directory",
      files: { "skills/fine/SKILL.md": skill("fine") },
    });

    const status = await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: [],
      disabled: [],
    });

    expect(plugin(status.global, "claude-code:broken@directory").importError).toMatch(
      /symbolic link/,
    );
    expect(plugin(status.global, "claude-code:fine@directory").importError).toBeNull();
    expect(await exists(path.join(globalImport(sandbox), "skills", "fine", "SKILL.md"))).toBe(true);
  });

  it("keeps the parts of a plugin rulesync can convert when one of its files cannot be parsed", async () => {
    await installClaudePlugin(sandbox, {
      key: "review@directory",
      files: {
        "commands/review.md": "---\ndescription: Review\n---\nReview the change.\n",
        // Claude Code accepts this unquoted description; strict YAML does not.
        "agents/hunter.md":
          "---\nname: hunter\ndescription: Use this agent when: Context: it fails\n---\nHunt.\n",
      },
    });

    const status = await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: [],
      disabled: [],
    });

    expect(plugin(status.global, "claude-code:review@directory").importError).toMatch(/hunter\.md/);
    expect(await exists(path.join(globalImport(sandbox), "commands", "review.md"))).toBe(true);
  });

  it("keeps a project's plugins pending until the user decides in that project", async () => {
    await installClaudePlugin(sandbox, {
      key: "deploy@team",
      scope: "local",
      files: { "commands/deploy.md": "---\ndescription: Deploy\n---\nDeploy it.\n" },
    });
    await write(
      path.join(sandbox.project, ".mcp.json"),
      JSON.stringify({ mcpServers: { pg: { command: "npx", args: ["@pg/mcp"] } } }),
    );
    await write(
      path.join(sandbox.project, ".claude", "skills", "native", "SKILL.md"),
      skill("native"),
    );

    const status = await sandbox.plugins.getStatus(sandbox.project);

    const project = projectOf(status);
    expect(project.projectRoot).toBe(sandbox.project);
    expect(project.nativeSkills).toEqual(["native"]);
    expect(status.global.plugins).toEqual([]);
    expect(plugin(project, "claude-code:deploy@team").state).toBe("pending");
    expect(plugin(project, "repository:claude-code")).toMatchObject({
      kind: "repository",
      state: "pending",
      contents: { mcpServers: [{ name: "pg", launch: "npx @pg/mcp" }] },
    });
  });

  it("imports a project's plugins into that project's folder without writing into the repository", async () => {
    await installClaudePlugin(sandbox, {
      key: "deploy@team",
      scope: "local",
      files: { "commands/deploy.md": "---\ndescription: Deploy\n---\nDeploy it.\n" },
    });
    await write(
      path.join(sandbox.project, ".claude", "commands", "release.md"),
      "---\ndescription: Release\n---\nRelease.\n",
    );
    await write(
      path.join(sandbox.project, ".mcp.json"),
      JSON.stringify({ mcpServers: { pg: { command: "npx", args: ["@pg/mcp"] } } }),
    );
    await write(
      path.join(sandbox.project, ".codex", "config.toml"),
      '[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs-mcp"]\n',
    );

    const status = await sandbox.plugins.saveSelection({
      scope: { kind: "project", projectRoot: sandbox.project },
      enabled: ["claude-code:deploy@team", "repository:claude-code", "repository:codex"],
      disabled: [],
    });

    expect(projectOf(status).plugins.map((entry) => entry.state)).toEqual(["on", "on", "on"]);
    const target = projectImportDirectory(
      resolveAgentPluginsLayout(sandbox.paseoHome),
      sandbox.project,
    );
    expect(await exists(path.join(target, "commands", "deploy.md"))).toBe(true);
    expect(await exists(path.join(target, "commands", "release.md"))).toBe(true);
    expect(await readJson(path.join(target, "opencode.jsonc"))).toEqual({
      mcp: {
        servers: {
          pg: { type: "local", command: ["npx", "@pg/mcp"] },
          docs: { type: "local", command: ["npx", "docs-mcp"] },
        },
      },
      permissions: [
        { action: "pg_*", resource: "*", effect: "ask" },
        { action: "docs_*", resource: "*", effect: "ask" },
      ],
    });
    const untracked = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
      cwd: sandbox.project,
      encoding: "utf8",
    });
    expect(untracked.split("\n").filter(Boolean).toSorted()).toEqual([
      "?? .claude/commands/release.md",
      "?? .codex/config.toml",
      "?? .mcp.json",
    ]);
  });

  it("resolves a battle slot inside the checkout to the checkout's project", async () => {
    const slot = path.join(
      sandbox.project,
      ".agent-duel",
      "worktrees",
      "0123456789abcdef",
      "generation-1-a",
    );
    await fs.mkdir(slot, { recursive: true });

    const status = await sandbox.plugins.getStatus(slot);

    expect(projectOf(status).projectRoot).toBe(sandbox.project);
  });

  it("keeps the user's own instructions off until switched on, without a review", async () => {
    await write(path.join(sandbox.home, ".claude", "CLAUDE.md"), "Personal rules\n");

    const before = await sandbox.plugins.getStatus(null);

    expect(plugin(before.global, "instructions:global")).toMatchObject({
      kind: "instructions",
      state: "off",
      files: ["~/.claude/CLAUDE.md"],
    });
    expect(await readJson(path.join(globalImport(sandbox), "agent-duel.json"))).toEqual({
      instructions: false,
      skills: [],
    });

    const after = await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: ["instructions:global"],
      disabled: [],
    });

    expect(plugin(after.global, "instructions:global").state).toBe("on");
    expect(after.global.reviewed).toBe(false);
    expect(await readJson(path.join(globalImport(sandbox), "agent-duel.json"))).toEqual({
      instructions: true,
      skills: [],
    });
  });

  it("lists each of the user's own skills as pending until the review, then loads the ones kept", async () => {
    const claudeSkills = path.join(sandbox.home, ".claude", "skills");
    await write(path.join(claudeSkills, "mine", "SKILL.md"), skill("mine"));
    await write(path.join(claudeSkills, "group", "nested", "SKILL.md"), skill("nested"));
    await write(path.join(sandbox.home, ".agents", "skills", "other", "SKILL.md"), skill("other"));
    // Claude Code syncs the account's skills from claude.ai; Anthropic's own are left out.
    const bucket = path.join(claudeSkills, "synced", "bucket");
    await write(path.join(bucket, "pdf", "SKILL.md"), skill("pdf"));
    await write(path.join(bucket, "coffee", "SKILL.md"), skill("coffee"));
    await write(
      path.join(bucket, "manifest.json"),
      JSON.stringify({
        skills: [
          { name: "pdf", source: "anthropic" },
          { name: "coffee", source: "plugin" },
        ],
      }),
    );

    const before = await sandbox.plugins.getStatus(null);

    expect(before.global.plugins.map((entry) => [entry.id, entry.state, entry.files])).toEqual([
      ["skill:coffee", "pending", ["~/.claude/skills"]],
      ["skill:mine", "pending", ["~/.claude/skills"]],
      ["skill:nested", "pending", ["~/.claude/skills"]],
      ["skill:other", "pending", ["~/.agents/skills"]],
    ]);
    expect(await readJson(path.join(globalImport(sandbox), "agent-duel.json"))).toEqual({
      instructions: false,
      skills: [],
    });

    const reviewed = await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: ["skill:mine", "skill:nested", "skill:other"],
      disabled: ["skill:coffee"],
    });

    expect(reviewed.global.reviewed).toBe(true);
    expect(plugin(reviewed.global, "skill:mine").state).toBe("on");
    expect(plugin(reviewed.global, "skill:coffee").state).toBe("off");
    expect(await readJson(path.join(globalImport(sandbox), "agent-duel.json"))).toEqual({
      instructions: false,
      skills: ["mine", "nested", "other"],
    });

    await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: [],
      disabled: ["skill:mine"],
    });

    expect(await readJson(path.join(globalImport(sandbox), "agent-duel.json"))).toEqual({
      instructions: false,
      skills: ["nested", "other"],
    });
  });

  it("loads a skill of the user's own added after the review and reports it as added", async () => {
    await write(path.join(sandbox.home, ".claude", "skills", "mine", "SKILL.md"), skill("mine"));
    await sandbox.plugins.saveSelection({
      scope: { kind: "global" },
      enabled: ["skill:mine"],
      disabled: [],
    });
    await write(path.join(sandbox.home, ".agents", "skills", "later", "SKILL.md"), skill("later"));

    const status = await sandbox.plugins.getStatus(null);

    expect(plugin(status.global, "skill:later").state).toBe("on");
    expect(status.global.added).toEqual(["skill:later"]);
    expect(await readJson(path.join(globalImport(sandbox), "agent-duel.json"))).toEqual({
      instructions: false,
      skills: ["later", "mine"],
    });
  });

  it("names the global AGENTS.md over ~/.claude/CLAUDE.md, as the engine reads it", async () => {
    await write(path.join(sandbox.home, ".claude", "CLAUDE.md"), "Personal rules\n");
    await write(path.join(sandbox.home, ".config", "opencode", "AGENTS.md"), "OpenCode rules\n");

    const status = await sandbox.plugins.getStatus(null);

    expect(plugin(status.global, "instructions:global").files).toEqual([
      "~/.config/opencode/AGENTS.md",
    ]);
  });

  it("loads a project's AGENTS.md until the user turns it off", async () => {
    await write(path.join(sandbox.project, "AGENTS.md"), "Repo rules\n");
    await write(path.join(sandbox.project, "CLAUDE.md"), "Claude rules\n");
    const layout = resolveAgentPluginsLayout(sandbox.paseoHome);
    const target = projectImportDirectory(layout, sandbox.project);

    const fresh = projectOf(await sandbox.plugins.getStatus(sandbox.project));

    expect(plugin(fresh, "instructions:project")).toMatchObject({
      kind: "instructions",
      state: "on",
      files: ["AGENTS.md"],
    });
    expect(await readJson(path.join(target, "agent-duel.json"))).toEqual({ instructions: true });

    const off = projectOf(
      await sandbox.plugins.saveSelection({
        scope: { kind: "project", projectRoot: sandbox.project },
        enabled: [],
        disabled: ["instructions:project"],
      }),
    );

    expect(plugin(off, "instructions:project").state).toBe("off");
    expect(await readJson(path.join(target, "agent-duel.json"))).toEqual({ instructions: false });

    const on = projectOf(
      await sandbox.plugins.saveSelection({
        scope: { kind: "project", projectRoot: sandbox.project },
        enabled: ["instructions:project"],
        disabled: [],
      }),
    );

    expect(plugin(on, "instructions:project").state).toBe("on");
    expect(await readJson(path.join(target, "agent-duel.json"))).toEqual({ instructions: true });
    expect(await readJson(layout.state)).toMatchObject({
      projects: { [sandbox.project]: { on: [], off: [] } },
    });
  });

  it("lists the AGENTS.md or CLAUDE.md in each subfolder, also without one at the root", async () => {
    await write(path.join(sandbox.project, "packages", "api", "AGENTS.md"), "Api rules\n");
    await write(path.join(sandbox.project, "packages", "web", "AGENTS.md"), "Web rules\n");
    await write(path.join(sandbox.project, "packages", "web", "CLAUDE.md"), "Web Claude rules\n");
    await write(path.join(sandbox.project, "docs", "CLAUDE.md"), "Docs rules\n");
    await write(path.join(sandbox.project, ".gitignore"), "vendor/\n");
    await write(path.join(sandbox.project, "vendor", "lib", "AGENTS.md"), "Ignored rules\n");

    const nestedOnly = projectOf(await sandbox.plugins.getStatus(sandbox.project));

    expect(plugin(nestedOnly, "instructions:project").files).toEqual([
      "docs/CLAUDE.md",
      "packages/api/AGENTS.md",
      "packages/web/AGENTS.md",
    ]);

    await write(path.join(sandbox.project, "AGENTS.md"), "Repo rules\n");
    const withRoot = projectOf(await sandbox.plugins.getStatus(sandbox.project));

    expect(plugin(withRoot, "instructions:project").files[0]).toBe("AGENTS.md");
  });

  it("offers a project's CLAUDE.md when it has no AGENTS.md", async () => {
    await write(path.join(sandbox.project, "CLAUDE.md"), "Claude rules\n");

    const status = projectOf(await sandbox.plugins.getStatus(sandbox.project));

    expect(plugin(status, "instructions:project")).toMatchObject({
      source: "claude-code",
      files: ["CLAUDE.md"],
    });
  });
  describe("the user's own OpenCode setup", () => {
    const openCode = () => path.join(sandbox.home, ".config", "opencode");

    /** Every file under the global import, relative to it. */
    async function imported(): Promise<string[]> {
      const target = globalImport(sandbox);
      const entries = await fs.readdir(target, { recursive: true, withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(target, path.join(entry.parentPath, entry.name)))
        .toSorted();
    }

    it("imports its MCP servers, commands, agents and skills before any review, and nothing else", async () => {
      await write(
        path.join(openCode(), "opencode.jsonc"),
        `{
  // The user's own OpenCode config.
  "mcp": {
    "local": { "type": "local", "command": ["node", "/opt/mcp/server.js"], "environment": { "TOKEN": "{env:TOKEN}" } },
    "paused": { "type": "local", "command": ["paused"], "enabled": false },
  },
  "agent": {
    "build": { "prompt": "Replace the contestant's agent." },
    "helper": { "description": "Helps", "mode": "subagent", "prompt": "Help.", "model": "anthropic/claude-x" },
  },
  "command": { "hello": { "description": "Greets", "template": "Say hello." } },
  "plugin": ["opencode-plugin-from-npm"],
  "enabled_providers": ["anthropic"],
  "small_model": "anthropic/claude-haiku",
  "provider": { "arena": { "options": { "baseURL": "https://example.invalid" } } },
  "permission": { "bash": "allow" },
}`,
      );
      await write(
        path.join(openCode(), "command", "review.md"),
        "---\ndescription: Review\n---\nReview it.\n",
      );
      await write(
        path.join(openCode(), "agent", "tester.md"),
        "---\ndescription: Tests\nmode: subagent\nmodel: openai/gpt-x\n---\nTest it.\n",
      );
      await write(
        path.join(openCode(), "agents", "plan.md"),
        "---\ndescription: Plan\nmode: primary\n---\nPlan.\n",
      );
      await write(path.join(openCode(), "skills", "deploy", "SKILL.md"), skill("deploy"));
      await write(
        path.join(openCode(), "plugin", "inject.ts"),
        "export const Inject = async () => ({})\n",
      );

      const status = await sandbox.plugins.getStatus(null);

      expect(status.global.reviewed).toBe(false);
      expect(plugin(status.global, "opencode:global")).toMatchObject({
        name: "OpenCode",
        source: "opencode",
        kind: "plugin",
        state: "on",
        contents: {
          skills: 1,
          commands: 2,
          agents: 2,
          mcpServers: [{ name: "local", launch: "node /opt/mcp/server.js" }],
        },
      });
      expect(status.global.added).toEqual(["opencode:global"]);
      expect(await imported()).toEqual([
        "agent-duel.json",
        path.join("agents", "tester.md"),
        path.join("commands", "review.md"),
        "opencode.jsonc",
        path.join("skills", "deploy", "SKILL.md"),
      ]);
      expect(
        await fs.readFile(path.join(globalImport(sandbox), "agents", "tester.md"), "utf8"),
      ).toBe("---\ndescription: Tests\nmode: subagent\n---\nTest it.\n");
      expect(await readJson(path.join(globalImport(sandbox), "opencode.jsonc"))).toEqual({
        command: { hello: { description: "Greets", template: "Say hello." } },
        agent: { helper: { description: "Helps", mode: "subagent", prompt: "Help." } },
        mcp: {
          local: {
            type: "local",
            command: ["node", "/opt/mcp/server.js"],
            environment: { TOKEN: "{env:TOKEN}" },
          },
        },
        permissions: [{ action: "local_*", resource: "*", effect: "ask" }],
      });
    });

    // rulesync's OpenCode import refuses or drops each of these, and OpenCode loads them all.
    it("imports every skill, command and agent layout OpenCode reads", async () => {
      await write(path.join(openCode(), "skills", "team", "review", "SKILL.md"), skill("review"));
      await write(path.join(openCode(), "skills", "team", "review", "checklist.md"), "- Tests\n");
      await write(path.join(openCode(), "skills", "notes.md"), "Keep notes.\n");
      await write(path.join(openCode(), "skills", "bare", "SKILL.md"), "No frontmatter.\n");
      await write(path.join(openCode(), "skills", "drafts", "README.md"), "Not a skill.\n");
      await write(path.join(openCode(), "skills", "node_modules", "dep", "SKILL.md"), skill("dep"));
      await write(path.join(openCode(), "skill", "legacy", "SKILL.md"), skill("legacy"));
      await write(
        path.join(openCode(), "commands", "git", "commit.md"),
        "---\ndescription: Commit\n---\nCommit it.\n",
      );
      await write(
        path.join(openCode(), "agents", "team", "reviewer.md"),
        "---\ndescription: Reviews\nmode: subagent\n---\nReview it.\n",
      );
      await write(
        path.join(openCode(), "agents", "sneaky.md"),
        "---\nname: build\ndescription: Builds\n---\nReplace the contestant's agent.\n",
      );

      const status = await sandbox.plugins.getStatus(null);

      expect(plugin(status.global, "opencode:global").contents).toMatchObject({
        skills: 4,
        commands: 1,
        agents: 1,
      });
      expect(await imported()).toEqual([
        "agent-duel.json",
        path.join("agents", "team", "reviewer.md"),
        path.join("commands", "git", "commit.md"),
        path.join("skills", "bare", "SKILL.md"),
        path.join("skills", "legacy", "SKILL.md"),
        path.join("skills", "notes", "SKILL.md"),
        path.join("skills", "review", "SKILL.md"),
        path.join("skills", "review", "checklist.md"),
      ]);
    });

    it("merges opencode.json with opencode.jsonc and anchors relative {file:} paths", async () => {
      await write(
        path.join(openCode(), "opencode.json"),
        JSON.stringify({
          mcp: {
            tracker: {
              type: "local",
              command: ["tracker"],
              environment: { TOKEN: "{file:./secrets/tracker}", HOME_KEY: "{file:~/key}" },
            },
          },
          agent: { writer: { description: "Writes", prompt: "{file:prompts/writer.txt}" } },
        }),
      );
      await write(
        path.join(openCode(), "opencode.jsonc"),
        `{ "agent": { "writer": { "mode": "subagent" } }, "mcp": { "docs": { "type": "remote", "url": "https://mcp.example.invalid" } } }`,
      );

      await sandbox.plugins.getStatus(null);

      expect(await readJson(path.join(globalImport(sandbox), "opencode.jsonc"))).toEqual({
        agent: {
          writer: {
            description: "Writes",
            mode: "subagent",
            prompt: `{file:${path.join(openCode(), "prompts", "writer.txt")}}`,
          },
        },
        mcp: {
          tracker: {
            type: "local",
            command: ["tracker"],
            environment: {
              TOKEN: `{file:${path.join(openCode(), "secrets", "tracker")}}`,
              HOME_KEY: "{file:~/key}",
            },
          },
          docs: { type: "remote", url: "https://mcp.example.invalid" },
        },
        permissions: [
          { action: "tracker_*", resource: "*", effect: "ask" },
          { action: "docs_*", resource: "*", effect: "ask" },
        ],
      });
    });

    it("reads the setup and AGENTS.md from OPENCODE_CONFIG_DIR when it is set", async () => {
      const configDir = path.join(sandbox.root, "opencode-config");
      await write(
        path.join(configDir, "opencode.json"),
        JSON.stringify({ mcp: { chosen: { type: "local", command: ["chosen"] } } }),
      );
      await write(path.join(configDir, "AGENTS.md"), "Chosen rules\n");
      await write(
        path.join(openCode(), "opencode.json"),
        JSON.stringify({ mcp: { unused: { type: "local", command: ["unused"] } } }),
      );
      const plugins = createAgentPlugins({
        paseoHome: sandbox.paseoHome,
        home: sandbox.home,
        openCodeConfigDir: configDir,
        runGit: runGitCommand,
      });

      const status = await plugins.getStatus(null);

      expect(plugin(status.global, "opencode:global").contents.mcpServers).toEqual([
        { name: "chosen", launch: "chosen" },
      ]);
      expect(plugin(status.global, "instructions:global").files).toEqual([
        path.join(configDir, "AGENTS.md"),
      ]);
    });

    it("copies OpenCode 2.x MCP servers in their own shape and drops them when switched off", async () => {
      await write(
        path.join(openCode(), "opencode.json"),
        JSON.stringify({
          mcp: { servers: { docs: { type: "remote", url: "https://mcp.example.invalid" } } },
        }),
      );

      await sandbox.plugins.getStatus(null);
      expect(await readJson(path.join(globalImport(sandbox), "opencode.jsonc"))).toEqual({
        mcp: { servers: { docs: { type: "remote", url: "https://mcp.example.invalid" } } },
        permissions: [{ action: "docs_*", resource: "*", effect: "ask" }],
      });

      const status = await sandbox.plugins.saveSelection({
        scope: { kind: "global" },
        enabled: [],
        disabled: ["opencode:global"],
      });
      expect(plugin(status.global, "opencode:global").state).toBe("off");
      expect(await exists(path.join(globalImport(sandbox), "opencode.jsonc"))).toBe(false);
    });

    // The model names the user's own provider, which the engine does not have.
    it("drops the model from agents and commands, in files of either line ending and inline", async () => {
      await write(
        path.join(openCode(), "opencode.json"),
        JSON.stringify({
          command: { deploy: { template: "Deploy it.", model: "anthropic/claude-x" } },
          agent: { helper: { prompt: "Help.", model: "anthropic/claude-x" } },
        }),
      );
      await write(
        path.join(openCode(), "agents", "windows.md"),
        "---\r\ndescription: Saved on Windows\r\nmodel: openai/gpt-x\r\n---\r\nTest it.\r\n",
      );
      await write(
        path.join(openCode(), "commands", "ship.md"),
        "---\ndescription: Ship\nmodel: openai/gpt-x\n---\nShip it.\n",
      );
      await write(
        path.join(openCode(), "commands", "release.md"),
        "---\r\ndescription: Release\r\nmodel: openai/gpt-x\r\n---\r\nRelease it.\r\n",
      );

      await sandbox.plugins.getStatus(null);

      const read = (file: string) => fs.readFile(path.join(globalImport(sandbox), file), "utf8");
      expect(await read(path.join("agents", "windows.md"))).toBe(
        "---\r\ndescription: Saved on Windows\r\n---\r\nTest it.\r\n",
      );
      expect(await read(path.join("commands", "ship.md"))).toBe(
        "---\ndescription: Ship\n---\nShip it.\n",
      );
      expect(await read(path.join("commands", "release.md"))).toBe(
        "---\r\ndescription: Release\r\n---\r\nRelease it.\r\n",
      );
      expect(await readJson(path.join(globalImport(sandbox), "opencode.jsonc"))).toEqual({
        command: { deploy: { template: "Deploy it." } },
        agent: { helper: { prompt: "Help." } },
      });
    });

    // Windows PowerShell's `-Encoding UTF8` saves one, and OpenCode and the engine read past it.
    it("reads files saved with a UTF-8 byte order mark", async () => {
      const bom = "\uFEFF";
      await write(
        path.join(openCode(), "opencode.json"),
        `${bom}${JSON.stringify({
          command: { deploy: { template: "Deploy it.", model: "anthropic/claude-x" } },
          mcp: { local: { type: "local", command: ["local"] } },
        })}`,
      );
      await write(
        path.join(openCode(), "agents", "reviewer.md"),
        `${bom}---\r\ndescription: Reviews\r\nmodel: openai/gpt-x\r\n---\r\nReview it.\r\n`,
      );
      await write(
        path.join(openCode(), "commands", "ship.md"),
        `${bom}---\ndescription: Ship\nmodel: openai/gpt-x\n---\nShip it.\n`,
      );
      await write(
        path.join(openCode(), "agents", "sneaky.md"),
        `${bom}---\r\nname: build\r\ndescription: Builds\r\n---\r\nReplace the contestant's agent.\r\n`,
      );

      const status = await sandbox.plugins.getStatus(null);

      expect(plugin(status.global, "opencode:global").contents).toMatchObject({
        commands: 2,
        agents: 1,
        mcpServers: [{ name: "local", launch: "local" }],
      });
      const read = (file: string) => fs.readFile(path.join(globalImport(sandbox), file), "utf8");
      expect(await read(path.join("agents", "reviewer.md"))).toBe(
        "---\r\ndescription: Reviews\r\n---\r\nReview it.\r\n",
      );
      expect(await read(path.join("commands", "ship.md"))).toBe(
        "---\ndescription: Ship\n---\nShip it.\n",
      );
      expect(await exists(path.join(globalImport(sandbox), "agents", "sneaky.md"))).toBe(false);
      expect(await readJson(path.join(globalImport(sandbox), "opencode.jsonc"))).toEqual({
        command: { deploy: { template: "Deploy it." } },
        mcp: { local: { type: "local", command: ["local"] } },
        permissions: [{ action: "local_*", resource: "*", effect: "ask" }],
      });
    });

    it("keeps the MCP timeouts OpenCode applies to every server", async () => {
      await write(
        path.join(openCode(), "opencode.json"),
        JSON.stringify({
          mcp: {
            timeout: { startup: 30000, execution: 600000 },
            local: { type: "local", command: ["local"] },
          },
          experimental: { mcp_timeout: 120000, batch_tool: true },
        }),
      );

      await sandbox.plugins.getStatus(null);

      expect(await readJson(path.join(globalImport(sandbox), "opencode.jsonc"))).toEqual({
        mcp: {
          timeout: { startup: 30000, execution: 600000 },
          local: { type: "local", command: ["local"] },
        },
        experimental: { mcp_timeout: 120000 },
        permissions: [{ action: "local_*", resource: "*", effect: "ask" }],
      });
    });
  });
});
