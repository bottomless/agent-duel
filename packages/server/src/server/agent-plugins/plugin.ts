import path from "node:path";

import type {
  AgentPluginContents,
  AgentPluginKind,
  AgentPluginSource,
  AgentPlugin,
} from "@getpaseo/protocol/messages";

/** The rulesync features Agent Duel imports. Hooks are left out: each battle contestant would run them. */
export const IMPORT_FEATURES = ["skills", "commands", "subagents", "mcp"] as const;
export type ImportFeature = (typeof IMPORT_FEATURES)[number];

export function presentFeatures(counts: Record<ImportFeature, number>): ImportFeature[] {
  return IMPORT_FEATURES.filter((feature) => counts[feature] > 0);
}

/**
 * The engine's own agents (`arena-backend/packages/core/src/agent.ts` and the agents its plugins
 * add). An imported agent by one of these names would replace the agent a contestant runs as, so
 * none is imported.
 */
const ENGINE_AGENTS = new Set([
  "build",
  "plan",
  "general",
  "explore",
  "title",
  "summary",
  "compaction",
]);

export function isEngineAgent(name: string): boolean {
  return ENGINE_AGENTS.has(name.toLowerCase());
}

/** `isEngineAgent` for an agent file, by its path below the agents folder. */
export function isEngineAgentFile(relative: string): boolean {
  return isEngineAgent(
    relative
      .replace(/\.(md|toml)$/, "")
      .split(path.sep)
      .join("/"),
  );
}

export type PluginImporter =
  | {
      kind: "rulesync";
      target: "claudecode-plugin" | "claudecode" | "codexcli";
      root: string;
      features: ImportFeature[];
    }
  | {
      // rulesync has no Codex plugin target, so its skills and MCP servers are staged directly.
      kind: "codex-plugin";
      skillsDir: string | null;
      mcpServers: Record<string, unknown>;
    }
  | {
      // The user's own OpenCode config directory, which the engine no longer reads itself. Its
      // commands, agents, skills and MCP servers are copied as OpenCode reads them; rulesync's
      // OpenCode import refuses layouts OpenCode accepts. Plugins and settings stay out.
      kind: "opencode";
      root: string;
    };

/** A plugin found on disk, before the user's decision about it is applied. */
export interface DetectedPlugin extends Pick<
  AgentPlugin,
  "id" | "name" | "description" | "version"
> {
  source: AgentPluginSource;
  kind: AgentPluginKind;
  contents: AgentPluginContents;
  importer: PluginImporter;
  /** Changes whenever the plugin's files change, so a changed plugin is imported again. */
  signature: string;
}
