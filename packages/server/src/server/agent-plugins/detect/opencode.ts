import path from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

import { isEngineAgent, presentFeatures, type DetectedPlugin } from "../plugin.js";
import {
  describeMcpServers,
  isRecord,
  listFiles,
  listSkillNames,
  modificationSignature,
  readText,
} from "./files.js";

export const OPENCODE_SETUP_ID = "opencode:global";

/** OpenCode reads both spellings of each folder in its config directory. */
export const OPENCODE_FOLDERS = {
  commands: ["command", "commands"],
  subagents: ["agent", "agents"],
  skills: ["skill", "skills"],
} as const;

const CONFIG_FILES = ["opencode.jsonc", "opencode.json"];

/** The user's OpenCode config, JSONC like OpenCode's own reader; a malformed file reads as null. */
export async function readOpenCodeConfig(
  root: string,
): Promise<{ file: string; config: Record<string, unknown> } | null> {
  for (const name of CONFIG_FILES) {
    const file = path.join(root, name);
    const text = await readText(file);
    if (text === null) continue;
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
    return errors.length === 0 && isRecord(parsed) ? { file, config: parsed } : null;
  }
  return null;
}

/**
 * OpenCode's `mcp` servers that are switched on, in the shape its config gave them: OpenCode 1.x keys
 * them by name (`legacy`), 2.x nests them under `servers` (`native`). The engine reads both, and
 * rulesync only the first, so they are copied as they are.
 */
export interface OpenCodeMcp {
  legacy: Record<string, unknown>;
  native: Record<string, unknown>;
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
  // `servers` and `timeout` are 2.x settings, not 1.x servers.
  const legacy = Object.entries(block).filter(([name]) => name !== "servers" && name !== "timeout");
  return {
    legacy: switchedOn(Object.fromEntries(legacy)),
    native: switchedOn(isRecord(block.servers) ? block.servers : {}),
  };
}

function launchOf(server: Record<string, unknown>): Record<string, unknown> {
  // `describeMcpServers` reads Claude Code's shape: `command` and `args`, or `url`.
  return { command: server.command, url: server.url };
}

/** Commands, agents and skills in the config directory's folders and inline in its config. */
async function countFolders(root: string, config: Record<string, unknown> | null) {
  const files = async (folders: readonly string[], extensions: readonly string[]) =>
    (
      await Promise.all(
        folders.map(async (folder) =>
          (await listFiles(path.join(root, folder), extensions)).map((file) =>
            path.join(root, folder, file),
          ),
        ),
      )
    ).flat();
  const commandFiles = await files(OPENCODE_FOLDERS.commands, [".md"]);
  // Agents named after the engine's own are not imported (`isEngineAgent`), so they are not counted.
  const agentFiles = (await files(OPENCODE_FOLDERS.subagents, [".md"])).filter(
    (file) => !isEngineAgent(path.basename(file, ".md")),
  );
  const skillFiles = (
    await Promise.all(
      OPENCODE_FOLDERS.skills.map(async (folder) =>
        (await listSkillNames(path.join(root, folder))).map((name) =>
          path.join(root, folder, name, "SKILL.md"),
        ),
      ),
    )
  ).flat();
  const inline = (key: string) => (config && isRecord(config[key]) ? Object.keys(config[key]) : []);
  return {
    commandFiles,
    agentFiles,
    skillFiles,
    skills: new Set(skillFiles.map((file) => path.basename(path.dirname(file)))).size,
    commands: commandFiles.length + inline("command").length,
    agents: agentFiles.length + inline("agent").filter((name) => !isEngineAgent(name)).length,
  };
}

/**
 * The user's own OpenCode setup: MCP servers, commands, agents and skills from OpenCode's global
 * config directory. The engine no longer reads that directory, since a provider policy, a plugin or
 * an agent override there changed every battle; this brings back what a user set up to use there.
 */
export async function detectOpenCodeSetup(configHome: string): Promise<DetectedPlugin | null> {
  const root = path.join(configHome, "opencode");
  const found = await readOpenCodeConfig(root);
  const config = found?.config ?? null;
  const { legacy, native } = openCodeMcp(config);
  const mcpServers = describeMcpServers(
    Object.fromEntries(
      Object.entries({ ...native, ...legacy }).map(([name, server]) => [
        name,
        isRecord(server) ? launchOf(server) : server,
      ]),
    ),
  );
  const counts = await countFolders(root, config);
  const features = presentFeatures({
    skills: counts.skills,
    commands: counts.commands,
    subagents: counts.agents,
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
    contents: {
      skills: counts.skills,
      commands: counts.commands,
      agents: counts.agents,
      mcpServers,
    },
    importer: { kind: "opencode", root, features },
    signature: await modificationSignature([
      ...CONFIG_FILES.map((name) => path.join(root, name)),
      ...counts.commandFiles,
      ...counts.agentFiles,
      ...counts.skillFiles,
    ]),
  };
}
