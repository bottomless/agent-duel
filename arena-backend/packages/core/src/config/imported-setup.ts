export * as ConfigImportedSetup from "./imported-setup.js"

import path from "path"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { isRecord } from "@opencode/util/record"
import type { ConfigDiscovery } from "./discovery.js"

/**
 * Agent Duel's choice of which of the user's own files reach a session, written by the daemon into
 * the imported config dirs (`packages/server/src/server/agent-plugins/`). In the global dir,
 * `{ "instructions": boolean, "skills": string[] }`: `instructions` covers the global AGENTS.md and
 * ~/.claude/CLAUDE.md, and `skills` names the skills in ~/.claude and ~/.agents that load, by folder
 * name. In a project's dir, `{ "instructions": boolean }` covers that project's AGENTS.md and
 * CLAUDE.md files.
 */
export const FILE = "agent-duel.json"

export interface Setup {
  readonly project: boolean
  readonly global: boolean
  /** The user's own skills that load, by id; every other skill in ~/.claude and ~/.agents is left out. */
  readonly skills: readonly string[]
}

/** A project's files load until the user turns them off; the user's global files wait to be turned on. */
export const defaults: Setup = { project: true, global: false, skills: [] }

interface Choice {
  readonly instructions: boolean | undefined
  readonly skills: readonly string[] | undefined
}

const readChoice = Effect.fnUntraced(function* (fs: FSUtil.Interface, directory: string) {
  const text = yield* fs.readFileStringSafe(path.join(directory, FILE)).pipe(Effect.orElseSucceed(() => undefined))
  if (text === undefined) return
  const parsed: unknown = yield* Effect.try(() => JSON.parse(text) as unknown).pipe(
    Effect.orElseSucceed(() => undefined),
  )
  if (!isRecord(parsed)) return
  return {
    instructions: typeof parsed.instructions === "boolean" ? parsed.instructions : undefined,
    skills: Array.isArray(parsed.skills)
      ? parsed.skills.filter((skill): skill is string => typeof skill === "string")
      : undefined,
  } satisfies Choice
})

/** Undefined without an imported config root, where upstream discovery applies unchanged. */
export const read = Effect.fnUntraced(function* (fs: FSUtil.Interface, sources: ConfigDiscovery.Sources) {
  if (!sources.imported) return
  const global = sources.imported.global?.present ? yield* readChoice(fs, sources.imported.global.path) : undefined
  // Outermost first, so the nearest project dir that decided wins.
  let project: boolean | undefined
  for (const root of sources.imported.project) {
    if (!root.present) continue
    project = (yield* readChoice(fs, root.path))?.instructions ?? project
  }
  return {
    project: project ?? defaults.project,
    global: global?.instructions ?? defaults.global,
    skills: global?.skills ?? defaults.skills,
  } satisfies Setup
})
