import { promises as fs } from "node:fs";
import path from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

import { isEngineAgent, presentFeatures, type DetectedPlugin } from "../plugin.js";
import {
  describeMcpServers,
  isRecord,
  listDirectory,
  listFiles,
  modificationSignature,
  readText,
} from "./files.js";

export const OPENCODE_SETUP_ID = "opencode:global";

/** OpenCode reads both spellings of each folder in its config directory. */
const OPENCODE_FOLDERS = {
  commands: ["command", "commands"],
  subagents: ["agent", "agents"],
  skills: ["skill", "skills"],
} as const;

// The engine loads both, in this order, so opencode.jsonc wins where they disagree.
const CONFIG_FILES = ["opencode.json", "opencode.jsonc"];

/**
 * The user's global OpenCode config directory. `OPENCODE_CONFIG_DIR` replaces
 * `$XDG_CONFIG_HOME/opencode` in OpenCode 2 (`Global` in `arena-backend/packages/util/src/global.ts`).
 */
export function openCodeConfigDir(input: { configHome: string; configDir?: string }): string {
  return input.configDir || path.join(input.configHome, "opencode");
}

/**
 * OpenCode resolves `{file:path}` against the folder of the config that names it. The import moves
 * these values into another folder, so relative paths are anchored at `root`.
 */
function anchorFileReferences(value: unknown, root: string): unknown {
  if (typeof value === "string")
    return value.replace(/\{file:([^}]+)\}/g, (token, file: string) =>
      file.startsWith("~/") || path.isAbsolute(file) ? token : `{file:${path.resolve(root, file)}}`,
    );
  if (Array.isArray(value)) return value.map((item) => anchorFileReferences(item, root));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, anchorFileReferences(item, root)]),
    );
  return value;
}

function mergeConfig(
  base: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...base };
  for (const [key, value] of Object.entries(next)) {
    const current = merged[key];
    merged[key] = isRecord(current) && isRecord(value) ? mergeConfig(current, value) : value;
  }
  return merged;
}

/**
 * The user's OpenCode config: both files merged, JSONC like OpenCode's own reader, with `{file:}`
 * paths made absolute. A malformed file is skipped and the other still counts.
 */
export async function readOpenCodeConfig(root: string): Promise<Record<string, unknown> | null> {
  let config: Record<string, unknown> | null = null;
  for (const name of CONFIG_FILES) {
    const text = await readText(path.join(root, name));
    if (text === null) continue;
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
    if (errors.length > 0 || !isRecord(parsed)) continue;
    const anchored = anchorFileReferences(parsed, root);
    if (isRecord(anchored)) config = mergeConfig(config ?? {}, anchored);
  }
  return config;
}

/**
 * OpenCode's `mcp` servers that are switched on, in the shape its config gave them: OpenCode 1.x keys
 * them by name (`legacy`), 2.x nests them under `servers` (`native`). The engine reads both, and
 * rulesync only the first, so they are copied as they are.
 */
export interface OpenCodeMcp {
  legacy: Record<string, unknown>;
  native: Record<string, unknown>;
  /** `mcp.timeout`, the timeouts every server starts from, as written. */
  timeout?: unknown;
  /** OpenCode 1.x's spelling of that default, `experimental.mcp_timeout`. */
  experimentalTimeout?: unknown;
}

function switchedOn(servers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(servers).filter(
      ([, server]) => isRecord(server) && server.enabled !== false && server.disabled !== true,
    ),
  );
}

export function openCodeMcp(config: Record<string, unknown> | null): OpenCodeMcp {
  const block = config && isRecord(config.mcp) ? config.mcp : {};
  const experimental = config && isRecord(config.experimental) ? config.experimental : {};
  // `servers` and `timeout` are 2.x settings, not 1.x servers.
  const legacy = Object.entries(block).filter(([name]) => name !== "servers" && name !== "timeout");
  return {
    legacy: switchedOn(Object.fromEntries(legacy)),
    native: switchedOn(isRecord(block.servers) ? block.servers : {}),
    ...(block.timeout !== undefined ? { timeout: block.timeout } : {}),
    ...(experimental.mcp_timeout !== undefined
      ? { experimentalTimeout: experimental.mcp_timeout }
      : {}),
  };
}

/** Inline `command` or `agent` entries of the config. Agents named after the engine's own are left out. */
export function openCodeInline(
  config: Record<string, unknown> | null,
  key: "command" | "agent",
): Record<string, unknown> {
  const entries = config && isRecord(config[key]) ? Object.entries(config[key]) : [];
  return Object.fromEntries(
    key === "agent" ? entries.filter(([name]) => !isEngineAgent(name)) : entries,
  );
}

/** A command, agent or skill file, by the name OpenCode gives it. */
export interface OpenCodeFile {
  name: string;
  file: string;
}

/** Markdown files below either spelling of a folder, named by their path there without `.md`. */
async function markdownFiles(root: string, folders: readonly string[]): Promise<OpenCodeFile[]> {
  const found = new Map<string, OpenCodeFile>();
  for (const folder of folders) {
    for (const file of await listFiles(path.join(root, folder), [".md"])) {
      const name = file.slice(0, -".md".length).split(path.sep).join("/");
      if (!found.has(name)) found.set(name, { name, file: path.join(root, folder, file) });
    }
  }
  return [...found.values()];
}

export function openCodeCommands(root: string): Promise<OpenCodeFile[]> {
  return markdownFiles(root, OPENCODE_FOLDERS.commands);
}

/** The `name` an agent file's frontmatter gives, which OpenCode uses over the file's path. */
function declaredName(markdown: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1] ?? "";
  const line = frontmatter.split(/\r?\n/).find((entry) => /^name\s*:/.test(entry));
  return line
    ? line
        .replace(/^name\s*:\s*/, "")
        .replace(/^["']|["']$/g, "")
        .trim()
    : null;
}

/** Agent files, without the ones that would replace an engine agent (`isEngineAgent`). */
export async function openCodeAgents(root: string): Promise<OpenCodeFile[]> {
  const agents: OpenCodeFile[] = [];
  for (const agent of await markdownFiles(root, OPENCODE_FOLDERS.subagents)) {
    const declared = declaredName((await readText(agent.file)) ?? "");
    if (!isEngineAgent(agent.name) && !(declared && isEngineAgent(declared))) agents.push(agent);
  }
  return agents;
}

// What the engine's skill scan skips (`FSUtil.ignoredDirectories`), besides hidden entries.
const IGNORED_DIRECTORIES = new Set(["node_modules", "venv", "__pycache__"]);
const SKILL_DEPTH = 6;

async function entryKind(directory: string, entry: import("node:fs").Dirent) {
  if (!entry.isSymbolicLink()) return entry.isDirectory() ? "directory" : "file";
  const info = await fs.stat(path.join(directory, entry.name)).catch(() => null);
  if (!info) return "missing";
  return info.isDirectory() ? "directory" : "file";
}

async function childrenOf(directory: string): Promise<{ name: string; kind: string }[]> {
  const children: { name: string; kind: string }[] = [];
  for (const entry of await listDirectory(directory)) {
    if (entry.name.startsWith(".") || IGNORED_DIRECTORIES.has(entry.name)) continue;
    children.push({ name: entry.name, kind: await entryKind(directory, entry) });
  }
  return children;
}

/**
 * The skills in one skills folder as the engine's scan finds them (`config/plugin/skill-scan.ts` in
 * its core): a folder with a SKILL.md up to six levels down, named by that folder, or a Markdown file
 * directly in the skills folder, named by the file.
 */
async function skillsIn(skills: string): Promise<OpenCodeFile[]> {
  const found: OpenCodeFile[] = [];
  const queue = [{ directory: skills, depth: 0 }];
  for (const { directory, depth } of queue) {
    const children = await childrenOf(directory);
    const files = children.filter((child) => child.kind === "file").map((child) => child.name);
    if (depth > 0 && files.includes("SKILL.md")) {
      found.push({ name: path.basename(directory), file: path.join(directory, "SKILL.md") });
      continue;
    }
    if (depth === 0)
      found.push(
        ...files
          .filter((name) => name.endsWith(".md") && name !== "SKILL.md")
          .map((name) => ({
            name: name.slice(0, -".md".length),
            file: path.join(directory, name),
          })),
      );
    if (depth < SKILL_DEPTH)
      queue.push(
        ...children
          .filter((child) => child.kind === "directory")
          .map((child) => ({ directory: path.join(directory, child.name), depth: depth + 1 })),
      );
  }
  return found;
}

/** Skills in either spelling of the skills folder; the first by a name wins. */
export async function openCodeSkills(root: string): Promise<OpenCodeFile[]> {
  const found = new Map<string, OpenCodeFile>();
  for (const folder of OPENCODE_FOLDERS.skills) {
    for (const skill of await skillsIn(path.join(root, folder))) {
      if (!found.has(skill.name)) found.set(skill.name, skill);
    }
  }
  return [...found.values()];
}

function launchOf(server: Record<string, unknown>): Record<string, unknown> {
  // `describeMcpServers` reads Claude Code's shape: `command` and `args`, or `url`.
  return { command: server.command, url: server.url };
}

/**
 * The user's own OpenCode setup: MCP servers, commands, agents and skills from OpenCode's global
 * config directory. The engine no longer reads that directory, since a provider policy, a plugin or
 * an agent override there changed every battle; this brings back what a user set up to use there.
 */
export async function detectOpenCodeSetup(root: string): Promise<DetectedPlugin | null> {
  const config = await readOpenCodeConfig(root);
  const { legacy, native } = openCodeMcp(config);
  const mcpServers = describeMcpServers(
    Object.fromEntries(
      Object.entries({ ...native, ...legacy }).map(([name, server]) => [
        name,
        isRecord(server) ? launchOf(server) : server,
      ]),
    ),
  );
  const commandFiles = await openCodeCommands(root);
  const agentFiles = await openCodeAgents(root);
  const skillFiles = await openCodeSkills(root);
  const names = (files: OpenCodeFile[], key: "command" | "agent") =>
    new Set([...files.map((file) => file.name), ...Object.keys(openCodeInline(config, key))]).size;
  const contents = {
    skills: skillFiles.length,
    commands: names(commandFiles, "command"),
    agents: names(agentFiles, "agent"),
    mcpServers,
  };
  const features = presentFeatures({
    skills: contents.skills,
    commands: contents.commands,
    subagents: contents.agents,
    mcp: mcpServers.length,
  });
  if (features.length === 0) return null;
  return {
    id: OPENCODE_SETUP_ID,
    name: "OpenCode",
    description: null,
    version: null,
    source: "opencode",
    kind: "plugin",
    contents,
    importer: { kind: "opencode", root },
    signature: await modificationSignature([
      ...CONFIG_FILES.map((name) => path.join(root, name)),
      ...[...commandFiles, ...agentFiles, ...skillFiles].map((entry) => entry.file),
    ]),
  };
}
