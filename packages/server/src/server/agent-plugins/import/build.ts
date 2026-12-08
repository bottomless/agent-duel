import { promises as fs } from "node:fs";
import path from "node:path";

import {
  isRecord,
  listFiles,
  listSkillNames,
  mcpServersOf,
  readJsonObject,
} from "../detect/files.js";
import {
  OPENCODE_FOLDERS,
  openCodeMcp,
  readOpenCodeConfig,
  type OpenCodeMcp,
} from "../detect/opencode.js";
import {
  IMPORT_FEATURES,
  isEngineAgent,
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

/** A plugin's files in rulesync's format, and why any of its features did not convert. */
interface Staged {
  dir: string;
  failures: string[];
  /** OpenCode MCP servers, copied as the user wrote them rather than through rulesync. */
  openCodeMcp?: OpenCodeMcp;
}

/** Runs rulesync's import of each feature on its own, keeping the reasons the ones it refused give. */
async function importFeatures(input: {
  target: string;
  features: readonly string[];
  outputRoot: string;
  stage: string;
}): Promise<string[]> {
  const failures: string[] = [];
  for (const feature of input.features) {
    try {
      await runRulesync(
        [
          "import",
          "--targets",
          input.target,
          "--features",
          feature,
          "--output-root",
          input.outputRoot,
        ],
        input.stage,
      );
    } catch (error) {
      if (!(error instanceof RulesyncError)) throw error;
      // rulesync names files by absolute path; the plugin's own layout is what the user can act on.
      failures.push(error.reason.replaceAll(`${input.outputRoot}${path.sep}`, ""));
    }
  }
  return failures;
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
  const failures = await importFeatures({
    target: importer.target,
    features: importer.features,
    outputRoot,
    stage,
  });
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
 * The user's own OpenCode setup. Its folders and inline commands and agents go through rulesync as
 * a project's would; nothing else of its config is staged, so plugins, providers, policies,
 * `small_model` and permissions stay out. Agents lose their `model`, which names the user's own
 * provider. MCP servers skip rulesync, which reads only OpenCode 1.x's shape.
 */
async function stageOpenCode(
  importer: Extract<PluginImporter, { kind: "opencode" }>,
  stage: string,
): Promise<Staged> {
  for (const [feature, folders] of Object.entries(OPENCODE_FOLDERS)) {
    for (const folder of folders) {
      const source = path.join(importer.root, folder);
      if (await exists(source))
        await copy(
          source,
          path.join(stage, ".opencode", feature === "subagents" ? "agents" : feature),
        );
    }
  }
  const config = (await readOpenCodeConfig(importer.root))?.config ?? null;
  const inline: Record<string, unknown> = {};
  for (const key of ["command", "agent"]) {
    if (config && isRecord(config[key])) inline[key] = config[key];
  }
  await fs.writeFile(path.join(stage, "opencode.json"), `${JSON.stringify(inline, null, 2)}\n`);
  const failures = await importFeatures({
    target: "opencode",
    features: importer.features.filter((feature) => feature !== "mcp"),
    outputRoot: stage,
    stage,
  });
  const rulesyncDir = path.join(stage, RULESYNC_DIR);
  for (const file of await listFiles(path.join(rulesyncDir, "subagents"), [".md"])) {
    const agent = path.join(rulesyncDir, "subagents", file);
    await fs.writeFile(agent, withoutModel(await fs.readFile(agent, "utf8")));
  }
  return { dir: rulesyncDir, failures, openCodeMcp: openCodeMcp(config) };
}

/** Drops `model` lines from a Markdown file's frontmatter, at any depth. */
function withoutModel(markdown: string): string {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (!match) return markdown;
  const frontmatter = (match[1] ?? "")
    .split("\n")
    .filter((line) => !/^\s*model\s*:/.test(line))
    .join("\n");
  return `---\n${frontmatter}\n---\n${markdown.slice(match[0].length)}`;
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
  openCode: OpenCodeMcp;
}

function hasServer(merged: Merged, name: string): boolean {
  return name in merged.servers || name in merged.openCode.legacy || name in merged.openCode.native;
}

/** The first plugin to claim a skill, command, agent or server name keeps it. */
async function merge(staged: Staged, merged: Merged): Promise<void> {
  const rulesyncDir = staged.dir;
  for (const name of await listSkillNames(path.join(rulesyncDir, "skills"))) {
    const destination = path.join(merged.dir, "skills", name);
    if (!(await exists(destination)))
      await copy(path.join(rulesyncDir, "skills", name), destination);
  }
  for (const feature of ["commands", "subagents"]) {
    for (const file of await listFiles(path.join(rulesyncDir, feature), [".md"])) {
      if (feature === "subagents" && isEngineAgent(path.basename(file, ".md"))) continue;
      const destination = path.join(merged.dir, feature, file);
      if (!(await exists(destination)))
        await copy(path.join(rulesyncDir, feature, file), destination);
    }
  }
  const servers = mcpServersOf(await readJsonObject(path.join(rulesyncDir, MCP_FILE)));
  for (const [name, config] of Object.entries(servers)) {
    if (!hasServer(merged, name)) merged.servers[name] = config;
  }
  for (const shape of ["legacy", "native"] as const) {
    for (const [name, config] of Object.entries(staged.openCodeMcp?.[shape] ?? {})) {
      if (!hasServer(merged, name)) merged.openCode[shape][name] = config;
    }
  }
}

function openCodeServerNames(merged: Merged): string[] {
  return [...Object.keys(merged.openCode.legacy), ...Object.keys(merged.openCode.native)];
}

/** Adds the user's OpenCode MCP servers to the generated config, in the shape they were written in. */
async function addOpenCodeMcp(configFile: string, mcp: OpenCodeMcp): Promise<void> {
  if (Object.keys(mcp.legacy).length === 0 && Object.keys(mcp.native).length === 0) return;
  const config = (await readJsonObject(configFile)) ?? {};
  const block = isRecord(config.mcp) ? config.mcp : {};
  const servers = isRecord(block.servers) ? block.servers : {};
  config.mcp = {
    ...block,
    ...mcp.legacy,
    ...(Object.keys(mcp.native).length > 0 ? { servers: { ...servers, ...mcp.native } } : {}),
  };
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
      openCode: { legacy: {}, native: {} },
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
    if (features.length === 0 && openCodeServerNames(merged).length === 0) {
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
    await addOpenCodeMcp(config, merged.openCode);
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
