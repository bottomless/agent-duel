import { promises as fs } from "node:fs";
import path from "node:path";

import {
  isRecord,
  listFiles,
  listSkillNames,
  mcpServersOf,
  readJsonObject,
  readText,
} from "../detect/files.js";
import {
  openCodeAgents,
  openCodeCommands,
  openCodeInline,
  openCodeMcp,
  openCodeSkills,
  readOpenCodeConfig,
  type OpenCodeMcp,
} from "../detect/opencode.js";
import {
  IMPORT_FEATURES,
  isEngineAgentFile,
  type DetectedPlugin,
  type PluginImporter,
} from "../plugin.js";
import { RulesyncError, runRulesync } from "./rulesync.js";

/** Bump when a build's output changes, so imports made by an older daemon are redone. */
export const IMPORT_FORMAT = 6;

/** Why a plugin is missing from the build, by plugin id. */
export type BuildErrors = Record<string, string>;

const RULESYNC_DIR = ".rulesync";
const MCP_FILE = "mcp.jsonc";

// Project-mode imports of `claudecode` and `codexcli` write their MCP file into the output root's
// `.rulesync/`, so they read a private copy of these files and never the repository itself.
const REPOSITORY_FILES: Record<"claudecode" | "codexcli", readonly string[]> = {
  claudecode: [".claude/commands", ".claude/agents", ".mcp.json"],
  codexcli: [".codex/config.toml", ".codex/agents"],
};

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false,
  );
}

async function copy(source: string, destination: string): Promise<void> {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.cp(source, destination, { recursive: true, dereference: true });
}

function resolvePluginRoot(value: string, root: string): string {
  const expanded = value
    .replaceAll("${CLAUDE_PLUGIN_ROOT}", root)
    .replaceAll("$CLAUDE_PLUGIN_ROOT", root);
  return expanded.startsWith("./") ? path.join(root, expanded.slice(2)) : expanded;
}

/**
 * rulesync turns `${CLAUDE_PLUGIN_ROOT}/server.js` into `./server.js` for repackaging the plugin.
 * The import runs the server from the plugin's install folder, so anchor those paths there.
 */
function anchorServer(config: unknown, root: string): unknown {
  if (!isRecord(config)) return config;
  const anchor = (value: unknown) =>
    typeof value === "string" ? resolvePluginRoot(value, root) : value;
  const env = isRecord(config.env)
    ? Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, anchor(value)]))
    : config.env;
  return {
    ...config,
    command: anchor(config.command),
    ...(Array.isArray(config.args) ? { args: config.args.map(anchor) } : {}),
    ...(config.cwd !== undefined ? { cwd: anchor(config.cwd) } : {}),
    ...(env !== undefined ? { env } : {}),
  };
}

async function writeMcp(rulesyncDir: string, servers: Record<string, unknown>): Promise<void> {
  await fs.mkdir(rulesyncDir, { recursive: true });
  await fs.writeFile(
    path.join(rulesyncDir, MCP_FILE),
    `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`,
  );
}

/**
 * The user's OpenCode setup, kept as OpenCode reads it: `dir` holds `skills/<name>/SKILL.md`,
 * `commands/` and `subagents/` files; inline config entries and MCP servers are kept as written.
 */
interface OpenCodeLayer {
  dir: string;
  command: Record<string, unknown>;
  agent: Record<string, unknown>;
  mcp: OpenCodeMcp;
}

/** A plugin's files in rulesync's format, and why any of its features did not convert. */
interface Staged {
  dir: string;
  failures: string[];
  openCode?: OpenCodeLayer;
}

/**
 * Imports one feature at a time: rulesync refuses a whole run over one file it cannot parse, such
 * as an agent whose frontmatter Claude Code reads leniently, and that should cost only that feature.
 */
async function stageRulesync(
  importer: Extract<PluginImporter, { kind: "rulesync" }>,
  stage: string,
): Promise<Staged> {
  const { target } = importer;
  const isPlugin = target === "claudecode-plugin";
  if (target !== "claudecode-plugin") {
    for (const file of REPOSITORY_FILES[target]) {
      const source = path.join(importer.root, file);
      if (await exists(source)) await copy(source, path.join(stage, file));
    }
  }
  const outputRoot = isPlugin ? importer.root : stage;
  const failures: string[] = [];
  for (const feature of importer.features) {
    try {
      await runRulesync(
        [
          "import",
          "--targets",
          importer.target,
          "--features",
          feature,
          "--output-root",
          outputRoot,
        ],
        stage,
      );
    } catch (error) {
      if (!(error instanceof RulesyncError)) throw error;
      // rulesync names files by absolute path; the plugin's own layout is what the user can act on.
      failures.push(error.reason.replaceAll(`${outputRoot}${path.sep}`, ""));
    }
  }
  const rulesyncDir = path.join(stage, RULESYNC_DIR);
  if (isPlugin) {
    const servers = mcpServersOf(await readJsonObject(path.join(rulesyncDir, MCP_FILE)));
    const anchored = Object.fromEntries(
      Object.entries(servers).map(([name, config]) => [name, anchorServer(config, importer.root)]),
    );
    if (Object.keys(anchored).length > 0) await writeMcp(rulesyncDir, anchored);
  }
  return { dir: rulesyncDir, failures };
}

async function stageCodexPlugin(
  importer: Extract<PluginImporter, { kind: "codex-plugin" }>,
  stage: string,
): Promise<Staged> {
  const rulesyncDir = path.join(stage, RULESYNC_DIR);
  if (importer.skillsDir) {
    for (const name of await listSkillNames(importer.skillsDir)) {
      await copy(path.join(importer.skillsDir, name), path.join(rulesyncDir, "skills", name));
    }
  }
  if (Object.keys(importer.mcpServers).length > 0) await writeMcp(rulesyncDir, importer.mcpServers);
  return { dir: rulesyncDir, failures: [] };
}

/**
 * The user's own OpenCode setup, copied as OpenCode reads it and kept out of rulesync, whose
 * OpenCode import refuses skills without a `name` or `description`, skills in nested folders, and
 * agents in subfolders. Besides those and the MCP timeouts, nothing of its config is staged, so
 * plugins, providers, policies, `small_model` and permissions stay out. Agents and commands lose
 * their `model`, which names the user's own provider.
 */
async function stageOpenCode(
  importer: Extract<PluginImporter, { kind: "opencode" }>,
  stage: string,
): Promise<Staged> {
  const dir = path.join(stage, "opencode");
  for (const skill of await openCodeSkills(importer.root)) {
    const destination = path.join(dir, "skills", skill.name);
    // A Markdown file directly in the skills folder is a skill too; the engine names both the same.
    if (path.basename(skill.file) === "SKILL.md") await copy(path.dirname(skill.file), destination);
    else await copy(skill.file, path.join(destination, "SKILL.md"));
  }
  const files = [
    { feature: "commands", entries: await openCodeCommands(importer.root) },
    { feature: "subagents", entries: await openCodeAgents(importer.root) },
  ];
  for (const { feature, entries } of files) {
    for (const entry of entries) {
      const text = await readText(entry.file);
      if (text === null) continue;
      const destination = path.join(dir, feature, `${entry.name}.md`);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, withoutModel(text));
    }
  }
  const config = await readOpenCodeConfig(importer.root);
  return {
    dir: path.join(stage, RULESYNC_DIR),
    failures: [],
    openCode: {
      dir,
      command: withoutModelKey(openCodeInline(config, "command")),
      agent: withoutModelKey(openCodeInline(config, "agent")),
      mcp: openCodeMcp(config),
    },
  };
}

function withoutModelKey(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(entries).map(([name, value]) => {
      if (!isRecord(value)) return [name, value];
      const { model: _model, ...rest } = value;
      return [name, rest];
    }),
  );
}

/** Drops `model` lines from a Markdown file's frontmatter, at any depth, keeping its line endings. */
function withoutModel(markdown: string): string {
  const match = /^---(\r?\n)([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(markdown);
  if (!match) return markdown;
  const eol = match[1] ?? "\n";
  const frontmatter = (match[2] ?? "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*model\s*:/.test(line))
    .join(eol);
  return `---${eol}${frontmatter}${eol}---${markdown.slice(match[0].length)}`;
}

function stagePlugin(plugin: DetectedPlugin, directory: string): Promise<Staged> {
  switch (plugin.importer.kind) {
    case "rulesync":
      return stageRulesync(plugin.importer, directory);
    case "codex-plugin":
      return stageCodexPlugin(plugin.importer, directory);
    case "opencode":
      return stageOpenCode(plugin.importer, directory);
  }
}

interface Merged {
  dir: string;
  servers: Record<string, unknown>;
  openCode: OpenCodeLayer;
}

function hasServer(merged: Merged, name: string): boolean {
  return (
    name in merged.servers ||
    name in merged.openCode.mcp.legacy ||
    name in merged.openCode.mcp.native
  );
}

type FileFeature = "skills" | "commands" | "subagents";

/** Whether a plugin merged earlier has a skill folder, or a command or agent file, at `entry`. */
async function claimed(merged: Merged, feature: FileFeature, entry: string): Promise<boolean> {
  if (await exists(path.join(merged.dir, feature, entry))) return true;
  if (await exists(path.join(merged.openCode.dir, feature, entry))) return true;
  if (feature === "skills") return false;
  const name = entry.replace(/\.md$/, "").split(path.sep).join("/");
  return name in merged.openCode[feature === "commands" ? "command" : "agent"];
}

/** Copies skills, commands and agents from `from` into `into`, leaving out names already claimed. */
async function mergeFiles(from: string, into: string, merged: Merged): Promise<void> {
  for (const name of await listSkillNames(path.join(from, "skills"))) {
    if (!(await claimed(merged, "skills", name)))
      await copy(path.join(from, "skills", name), path.join(into, "skills", name));
  }
  for (const feature of ["commands", "subagents"] as const) {
    for (const file of await listFiles(path.join(from, feature), [".md"])) {
      if (feature === "subagents" && isEngineAgentFile(file)) continue;
      if (!(await claimed(merged, feature, file)))
        await copy(path.join(from, feature, file), path.join(into, feature, file));
    }
  }
}

/** The first plugin to claim a skill, command, agent or server name keeps it. */
async function merge(staged: Staged, merged: Merged): Promise<void> {
  await mergeFiles(staged.dir, merged.dir, merged);
  const servers = mcpServersOf(await readJsonObject(path.join(staged.dir, MCP_FILE)));
  for (const [name, config] of Object.entries(servers)) {
    if (!hasServer(merged, name)) merged.servers[name] = config;
  }
  const layer = staged.openCode;
  if (!layer) return;
  await mergeFiles(layer.dir, merged.openCode.dir, merged);
  for (const key of ["command", "agent"] as const) {
    for (const [name, value] of Object.entries(layer[key])) {
      const feature = key === "command" ? "commands" : "subagents";
      if (!(await claimed(merged, feature, `${name}.md`))) merged.openCode[key][name] = value;
    }
  }
  for (const shape of ["legacy", "native"] as const) {
    for (const [name, config] of Object.entries(layer.mcp[shape])) {
      if (!hasServer(merged, name)) merged.openCode.mcp[shape][name] = config;
    }
  }
  for (const key of ["timeout", "experimentalTimeout"] as const) {
    if (layer.mcp[key] !== undefined && merged.openCode.mcp[key] === undefined)
      merged.openCode.mcp[key] = layer.mcp[key];
  }
}

function openCodeServerNames(merged: Merged): string[] {
  return [...Object.keys(merged.openCode.mcp.legacy), ...Object.keys(merged.openCode.mcp.native)];
}

function hasMcpTimeout(mcp: OpenCodeMcp): boolean {
  return mcp.timeout !== undefined || mcp.experimentalTimeout !== undefined;
}

async function hasOpenCodeSetup(merged: Merged): Promise<boolean> {
  const { dir, command, agent, mcp } = merged.openCode;
  return (
    (await listFiles(dir, [".md"])).length > 0 ||
    Object.keys(command).length > 0 ||
    Object.keys(agent).length > 0 ||
    openCodeServerNames(merged).length > 0 ||
    hasMcpTimeout(mcp)
  );
}

const OPENCODE_OUTPUT_FOLDERS: Record<FileFeature, string> = {
  skills: "skills",
  commands: "commands",
  subagents: "agents",
};

function withEntries(
  value: unknown,
  entries: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (Object.keys(entries).length === 0) return isRecord(value) ? value : undefined;
  return { ...(isRecord(value) ? value : {}), ...entries };
}

/** Adds the user's OpenCode setup to the generated config directory, as they wrote it. */
async function addOpenCodeSetup(output: string, layer: OpenCodeLayer): Promise<void> {
  for (const [feature, folder] of Object.entries(OPENCODE_OUTPUT_FOLDERS)) {
    const source = path.join(layer.dir, feature);
    if (await exists(source)) await copy(source, path.join(output, ".opencode", folder));
  }
  const { mcp } = layer;
  const hasMcp = Object.keys(mcp.legacy).length > 0 || Object.keys(mcp.native).length > 0;
  const hasInline = Object.keys(layer.command).length > 0 || Object.keys(layer.agent).length > 0;
  if (!hasMcp && !hasInline && !hasMcpTimeout(mcp)) return;
  const configFile = path.join(output, "opencode.jsonc");
  const config = (await readJsonObject(configFile)) ?? {};
  const command = withEntries(config.command, layer.command);
  const agent = withEntries(config.agent, layer.agent);
  if (command) config.command = command;
  if (agent) config.agent = agent;
  if (hasMcp || mcp.timeout !== undefined) {
    const block = isRecord(config.mcp) ? config.mcp : {};
    config.mcp = {
      ...block,
      ...(mcp.timeout !== undefined ? { timeout: mcp.timeout } : {}),
      ...mcp.legacy,
      ...(Object.keys(mcp.native).length > 0
        ? { servers: { ...(isRecord(block.servers) ? block.servers : {}), ...mcp.native } }
        : {}),
    };
  }
  if (mcp.experimentalTimeout !== undefined) {
    const experimental = isRecord(config.experimental) ? config.experimental : {};
    config.experimental = { ...experimental, mcp_timeout: mcp.experimentalTimeout };
  }
  await fs.writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);
}

async function presentMergedFeatures(merged: Merged): Promise<string[]> {
  const present = await Promise.all(
    IMPORT_FEATURES.map(async (feature) => {
      if (feature === "mcp") return Object.keys(merged.servers).length > 0;
      if (feature === "skills")
        return (await listSkillNames(path.join(merged.dir, "skills"))).length > 0;
      return (await listFiles(path.join(merged.dir, feature), [".md"])).length > 0;
    }),
  );
  return IMPORT_FEATURES.filter((_, index) => present[index]);
}

/**
 * The engine's permission action for every tool of an MCP server (`McpTool.name` in
 * `arena-backend/packages/core/src/tool/mcp.ts`), which normalizes the server name the same way.
 */
function mcpToolsAction(server: string): string {
  return `${server.replace(/[^a-zA-Z0-9_-]/g, "_")}_*`;
}

/**
 * Imported MCP servers ask before each call, as they do in Claude Code. Agent Duel's Ask before
 * tools otherwise asks only for work outside the project, so a server with side effects (posting to
 * Slack, writing to a database) would run once per battle contestant without the user seeing it.
 * Auto Accept still runs them, and the user's own config ranks above the import and can allow them.
 */
async function askBeforeMcpCalls(configFile: string, servers: readonly string[]): Promise<void> {
  if (servers.length === 0 || !(await exists(configFile))) return;
  const config = await readJsonObject(configFile);
  if (!config) throw new Error(`rulesync wrote an unreadable ${configFile}`);
  const permissions = Array.isArray(config.permissions) ? config.permissions : [];
  config.permissions = [
    ...permissions,
    ...servers.map((server) => ({ action: mcpToolsAction(server), resource: "*", effect: "ask" })),
  ];
  await fs.writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * What the engine loads in place for this scope (`config/imported-setup.ts` in the engine's core):
 * a project's AGENTS.md or CLAUDE.md, or the user's own instruction files and, by name, skills.
 */
export interface ImportSetup {
  instructions: boolean;
  /** The global scope's switched-on skills in ~/.claude/skills and ~/.agents/skills. */
  skills?: readonly string[];
}

const SETUP_FILE = "agent-duel.json";

async function writeSetup(target: string, setup: ImportSetup): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, SETUP_FILE), `${JSON.stringify(setup, null, 2)}\n`);
}

/**
 * Replaces the files inside `target` rather than the directory itself, so the engine's watch on
 * the directory keeps working across imports.
 */
async function replaceContents(
  target: string,
  output: string | null,
  setup: ImportSetup,
): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(target)) {
    if (entry === SETUP_FILE) continue;
    await fs.rm(path.join(target, entry), { recursive: true, force: true });
  }
  // Rewritten in place, so the engine never reads the scope without its switch.
  await writeSetup(target, setup);
  if (!output) return;
  const configDir = path.join(output, ".opencode");
  if (await exists(configDir)) {
    for (const entry of await fs.readdir(configDir)) {
      await copy(path.join(configDir, entry), path.join(target, entry));
    }
  }
  const config = path.join(output, "opencode.jsonc");
  if (await exists(config)) await copy(config, path.join(target, "opencode.jsonc"));
}

/**
 * Converts `plugins` into an OpenCode config directory at `target`. Each plugin is imported on its
 * own, so what rulesync refuses in one leaves the rest in; the merged set is generated once.
 */
export async function buildImport(input: {
  plugins: readonly DetectedPlugin[];
  target: string;
  workRoot: string;
  setup: ImportSetup;
}): Promise<BuildErrors> {
  await fs.mkdir(input.workRoot, { recursive: true });
  const work = await fs.mkdtemp(path.join(input.workRoot, "build-"));
  try {
    const errors: BuildErrors = {};
    const merged: Merged = {
      dir: path.join(work, "merged", RULESYNC_DIR),
      servers: {},
      openCode: {
        dir: path.join(work, "merged", "opencode"),
        command: {},
        agent: {},
        mcp: { legacy: {}, native: {} },
      },
    };
    await fs.mkdir(merged.dir, { recursive: true });
    const imported: DetectedPlugin[] = [];
    for (const [index, plugin] of input.plugins.entries()) {
      const directory = path.join(work, "stage", String(index));
      await fs.mkdir(directory, { recursive: true });
      const staged = await stagePlugin(plugin, directory);
      await merge(staged, merged);
      imported.push(plugin);
      if (staged.failures.length > 0) errors[plugin.id] = staged.failures.join("\n");
    }
    if (Object.keys(merged.servers).length > 0) await writeMcp(merged.dir, merged.servers);
    const features = await presentMergedFeatures(merged);
    if (features.length === 0 && !(await hasOpenCodeSetup(merged))) {
      await replaceContents(input.target, null, input.setup);
      return errors;
    }
    const output = path.join(work, "out");
    await fs.mkdir(output, { recursive: true });
    try {
      if (features.length > 0)
        await runRulesync(
          [
            "generate",
            "--targets",
            "opencode",
            "--features",
            features.join(","),
            "--output-roots",
            output,
          ],
          path.dirname(merged.dir),
        );
    } catch (error) {
      if (!(error instanceof RulesyncError)) throw error;
      // The previous import stays in place, with this one's switch; every plugin reports the failure.
      await writeSetup(input.target, input.setup);
      const failed = Object.fromEntries(imported.map((plugin) => [plugin.id, error.reason]));
      return { ...errors, ...failed };
    }
    const config = path.join(output, "opencode.jsonc");
    await addOpenCodeSetup(output, merged.openCode);
    await askBeforeMcpCalls(config, [
      ...Object.keys(merged.servers),
      ...openCodeServerNames(merged),
    ]);
    await replaceContents(input.target, output, input.setup);
    return errors;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
