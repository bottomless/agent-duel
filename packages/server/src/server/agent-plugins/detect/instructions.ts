import { promises as fs } from "node:fs";
import path from "node:path";

import type { RunGitCommand } from "../../../utils/run-git-command.js";
import { listSkillNames } from "./files.js";

/**
 * Instruction files and skills the engine reads in place, so they are switched rather than
 * imported. Agent Duel writes the switch into the imported config dirs (`agent-duel.json`), and
 * `config/imported-setup.ts` in the engine's core reads it.
 */
export const INSTRUCTIONS_IDS = {
  project: "instructions:project",
  global: "instructions:global",
} as const;

export interface DetectedInstructions {
  id: (typeof INSTRUCTIONS_IDS)[keyof typeof INSTRUCTIONS_IDS];
  /** What the engine would load, `~/`-relative or project-relative, in its order. */
  files: string[];
  skills: number;
}

async function isFile(target: string): Promise<boolean> {
  return fs.stat(target).then(
    (stat) => stat.isFile(),
    () => false,
  );
}

/** The first file the engine reads where a directory has both: AGENTS.md wins over CLAUDE.md. */
async function firstPresent(candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Each subfolder's AGENTS.md, or its CLAUDE.md when it has none, that git lists or would add. The
 * engine loads one when the agent reads a file in or below its folder. Empty outside a git repo.
 */
async function subfolderInstructions(
  projectRoot: string,
  runGit: RunGitCommand,
): Promise<string[]> {
  const listed = await runGit(
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ":(glob)**/AGENTS.md",
      ":(glob)**/CLAUDE.md",
    ],
    { cwd: projectRoot },
  ).then(
    (result) => result.stdout.split("\0"),
    () => [],
  );
  const byFolder = new Map<string, string>();
  for (const file of listed) {
    const folder = path.posix.dirname(file);
    // --cached also lists a tracked file deleted from disk, which the engine cannot read.
    if (!file || folder === "." || !(await isFile(path.join(projectRoot, file)))) continue;
    if (path.posix.basename(file) === "AGENTS.md" || !byFolder.has(folder))
      byFolder.set(folder, file);
  }
  return [...byFolder.values()].toSorted();
}

/** Skill names in `root`'s `.claude/skills`, `.agents/skills` and `.codex/skills`, once each. */
async function skillsUnder(root: string): Promise<Set<string>> {
  const names = await Promise.all(
    [".claude", ".agents", ".codex"].map((dir) => listSkillNames(path.join(root, dir, "skills"))),
  );
  return new Set(names.flat());
}

/**
 * The project's AGENTS.md, or its CLAUDE.md when it has none, then the ones in its subfolders, and
 * the skills in its `.claude`, `.agents` and `.codex` folders: one switch covers them all.
 */
export async function detectProjectInstructions(
  projectRoot: string,
  runGit: RunGitCommand,
): Promise<DetectedInstructions | null> {
  const file = await firstPresent([
    path.join(projectRoot, "AGENTS.md"),
    path.join(projectRoot, "CLAUDE.md"),
  ]);
  const files = [
    ...(file ? [path.basename(file)] : []),
    ...(await subfolderInstructions(projectRoot, runGit)),
  ];
  const skills = await skillsUnder(projectRoot);
  if (files.length === 0 && skills.size === 0) return null;
  return { id: INSTRUCTIONS_IDS.project, files, skills: skills.size };
}

/**
 * The global AGENTS.md in OpenCode's config dir, or ~/.claude/CLAUDE.md when it has none, and the
 * skills in ~/.claude/skills, ~/.agents/skills and ~/.codex/skills. Codex keeps its own system
 * skills in ~/.codex/skills/.system, which, like every dot folder, is not counted or loaded.
 */
export async function detectGlobalInstructions(input: {
  home: string;
  configHome: string;
}): Promise<DetectedInstructions | null> {
  const { home, configHome } = input;
  const file = await firstPresent([
    path.join(configHome, "opencode", "AGENTS.md"),
    path.join(home, ".claude", "CLAUDE.md"),
  ]);
  const skills = await skillsUnder(home);
  if (!file && skills.size === 0) return null;
  const shown = (target: string) =>
    target.startsWith(`${home}${path.sep}`) ? `~/${path.relative(home, target)}` : target;
  return {
    id: INSTRUCTIONS_IDS.global,
    files: file ? [shown(file)] : [],
    skills: skills.size,
  };
}
