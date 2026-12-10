import type { TFunction } from "i18next";
import type { AgentPlugin } from "@getpaseo/protocol/messages";

/** Instruction files and the user's own skills are switched in the same lists but are not plugins. */
export function isPlugin(plugin: AgentPlugin): boolean {
  return plugin.kind !== "instructions" && plugin.kind !== "skill";
}

/** The user's own skills wait for the global review as plugins do; instruction files never wait. */
export function waitsForReview(plugin: AgentPlugin): boolean {
  return plugin.kind !== "instructions";
}

/** What the review callout found: plugins by count, the user's own skills, or both. */
export function foundSummary(found: readonly AgentPlugin[], t: TFunction): string {
  const skills = found.filter((plugin) => plugin.kind === "skill").length;
  const plugins = found.length - skills;
  if (skills === 0) return t("agentPlugins.callout.description", { count: plugins });
  if (plugins === 0) return t("agentPlugins.callout.descriptionSkills", { count: skills });
  return t("agentPlugins.callout.descriptionBoth");
}

/**
 * A repository's own setup has no plugin name, so it is named after where it came from. So is the
 * user's own OpenCode setup, which is not a plugin either.
 */
export function pluginLabel(plugin: AgentPlugin, t: TFunction): string {
  if (plugin.source === "opencode" && plugin.kind === "plugin") {
    return t("agentPlugins.plugin.openCodeSetup");
  }
  if (plugin.kind === "plugin" || plugin.kind === "skill") return plugin.name;
  if (plugin.kind === "instructions") {
    return plugin.id === "instructions:global"
      ? t("agentPlugins.instructions.global")
      : t("agentPlugins.instructions.project");
  }
  return plugin.source === "claude-code"
    ? t("agentPlugins.plugin.repositoryClaude")
    : t("agentPlugins.plugin.repositoryCodex");
}

/** "9 skills · 5 commands · MCP: slack" */
export function contentsSummary(plugin: AgentPlugin, t: TFunction): string {
  const { skills, commands, agents, mcpServers } = plugin.contents;
  const servers = mcpServers.map((server) => server.name).join(", ");
  const parts = [
    skills > 0 ? t("agentPlugins.plugin.skills", { count: skills }) : null,
    commands > 0 ? t("agentPlugins.plugin.commands", { count: commands }) : null,
    agents > 0 ? t("agentPlugins.plugin.agents", { count: agents }) : null,
    servers ? t("agentPlugins.plugin.mcp", { servers }) : null,
  ];
  return parts.filter((part): part is string => part !== null).join(" · ");
}

const SHOWN_FILES = 3;

/** A monorepo can have an AGENTS.md in every package, so a long list ends in a count. */
function shownFiles(files: readonly string[], t: TFunction): string[] {
  if (files.length <= SHOWN_FILES) return [...files];
  const shown = files.slice(0, SHOWN_FILES - 1);
  return [...shown, t("agentPlugins.instructions.more", { count: files.length - shown.length })];
}

/** "~/.claude/CLAUDE.md · 3 skills" */
function instructionsSummary(plugin: AgentPlugin, t: TFunction): string {
  const { skills } = plugin.contents;
  const parts = [
    ...shownFiles(plugin.files, t),
    skills > 0 ? t("agentPlugins.plugin.skills", { count: skills }) : null,
  ];
  return parts.filter((part): part is string => part !== null).join(" · ");
}

function sourceLabel(plugin: AgentPlugin, t: TFunction): string {
  // The user's own skill sits in ~/.claude or ~/.agents, but it is theirs, not Claude Code's or Codex's.
  if (plugin.kind === "skill") return t("agentPlugins.plugin.fromUser");
  switch (plugin.source) {
    case "claude-code":
      return t("agentPlugins.plugin.fromClaude");
    case "codex":
      return t("agentPlugins.plugin.fromCodex");
    case "opencode":
      return t("agentPlugins.plugin.fromOpenCode");
  }
}

/** "Claude Code · 9 skills · 5 commands · MCP: slack", or "User · 1 skill" for the user's own. */
export function pluginSummary(plugin: AgentPlugin, t: TFunction): string {
  if (plugin.kind === "instructions") return instructionsSummary(plugin, t);
  const source = sourceLabel(plugin, t);
  const contents = contentsSummary(plugin, t);
  return contents ? `${source} · ${contents}` : source;
}

/** The banner's heading names where the project's plugins come from. */
export function bannerTitle(plugins: readonly AgentPlugin[], t: TFunction): string {
  const claude = plugins.some((plugin) => plugin.source === "claude-code");
  const codex = plugins.some((plugin) => plugin.source === "codex");
  if (claude && codex) return t("agentPlugins.banner.titleBoth");
  return codex ? t("agentPlugins.banner.titleCodex") : t("agentPlugins.banner.titleClaude");
}

/**
 * What the banner offers: plugins by name, and the repository's own setup by what it holds, since
 * the heading already says whose setup it is.
 */
export function bannerItem(plugin: AgentPlugin, t: TFunction): string {
  if (plugin.kind === "plugin") return plugin.name;
  return contentsSummary(plugin, t) || pluginLabel(plugin, t);
}
