import { promises as fs } from "node:fs";
import path from "node:path";

import { isRecord, readJsonObject, realpathOrNull } from "./files.js";

/** One of the user's own skills, which the engine reads in place and loads by name once switched on. */
export interface PersonalSkill {
  /** The skill's id in the engine: its folder's name, or a top-level `.md` file's name. */
  name: string;
  /** `.claude` or `.agents`, the folder in the home directory the skill sits under. */
  root: ".claude" | ".agents";
}

/** The skill's id in the plugin lists and in the global `off` and `announced` decisions. */
export function skillId(name: string): string {
  return `skill:${name}`;
}

// The engine's skill scan (`config/plugin/skill-scan.ts` in core), so the list names what it loads.
const MAX_DEPTH = 6;
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__"]);

/** Follows symlinks, as the engine's scan does. */
async function entryType(target: string): Promise<"file" | "directory" | null> {
  const stat = await fs.stat(target).catch(() => null);
  if (stat?.isFile()) return "file";
  if (stat?.isDirectory()) return "directory";
  return null;
}

async function scanSkillFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [{ directory: root, depth: 0 }];
  for (const item of queue) {
    const names = await fs.readdir(item.directory).catch(() => []);
    const children: { name: string; path: string; type: "file" | "directory" | null }[] = [];
    for (const name of names) {
      if (name.startsWith(".") || IGNORED_DIRECTORIES.has(name)) continue;
      const target = path.join(item.directory, name);
      children.push({ name, path: target, type: await entryType(target) });
    }
    const skill = children.find((child) => child.type === "file" && child.name === "SKILL.md");
    if (skill) {
      files.push(skill.path);
      continue;
    }
    if (item.depth === 0) {
      files.push(
        ...children
          .filter((child) => child.type === "file" && child.name.endsWith(".md"))
          .map((child) => child.path),
      );
    }
    if (item.depth < MAX_DEPTH) {
      queue.push(
        ...children
          .filter((child) => child.type === "directory")
          .map((child) => ({ directory: child.path, depth: item.depth + 1 })),
      );
    }
  }
  return files.toSorted();
}

/** The engine's skill id rule: a top-level `.md` file by its name, a SKILL.md by its folder. */
function skillName(root: string, file: string): string {
  return path.dirname(file) === root && path.basename(file) !== "SKILL.md"
    ? path.basename(file, ".md")
    : path.basename(path.dirname(file));
}

/**
 * The skill folders Claude Code synced from the user's claude.ai account that are Anthropic's
 * rather than the user's. Each sync bucket's manifest.json marks Anthropic's skills with a `source`
 * of `anthropic` or `anthropic-example`; the user's own, such as an uploaded plugin's skill, carry
 * another source. The format is Claude Code's and undocumented: without a manifest nothing is hidden.
 */
async function anthropicSyncedSkills(skillsRoot: string): Promise<Set<string>> {
  const synced = path.join(skillsRoot, "synced");
  const hidden = new Set<string>();
  const buckets = await fs.readdir(synced).catch(() => []);
  for (const bucket of buckets) {
    const manifest = await readJsonObject(path.join(synced, bucket, "manifest.json"));
    const skills = Array.isArray(manifest?.skills) ? manifest.skills : [];
    for (const skill of skills) {
      if (!isRecord(skill) || typeof skill.name !== "string") continue;
      if (typeof skill.source === "string" && skill.source.startsWith("anthropic")) {
        hidden.add(path.join(synced, bucket, skill.name));
      }
    }
  }
  return hidden;
}

/**
 * The skills in ~/.claude/skills and ~/.agents/skills the engine would load, one per name as the
 * engine keeps them, without the ones Claude Code synced from Anthropic.
 */
export async function detectPersonalSkills(home: string): Promise<PersonalSkill[]> {
  const found = new Map<string, PersonalSkill>();
  for (const root of [".claude", ".agents"] as const) {
    const skillsRoot = await realpathOrNull(path.join(home, root, "skills"));
    if (!skillsRoot) continue;
    const hidden = root === ".claude" ? await anthropicSyncedSkills(skillsRoot) : new Set<string>();
    for (const file of await scanSkillFiles(skillsRoot)) {
      if (hidden.has(path.dirname(file))) continue;
      const name = skillName(skillsRoot, file);
      found.set(name, { name, root });
    }
  }
  return [...found.values()].toSorted((a, b) => a.name.localeCompare(b.name));
}
