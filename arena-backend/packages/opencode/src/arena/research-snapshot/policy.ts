import { readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { z } from "zod"

/**
 * What the hosted control plane allows the collector to send. The control plane is the authority:
 * it repeats every limit when a capture begins and when it completes.
 */
export const collectionPolicySchema = z.object({
  enabled: z.boolean(),
  formatVersions: z.object({ archive: z.number().int().positive(), patch: z.number().int().positive() }).optional(),
  limits: z
    .object({
      maxArchiveBytes: z.number().int().positive(),
      maxFileBytes: z.number().int().positive(),
      maxTotalBytes: z.number().int().positive(),
      maxFiles: z.number().int().positive(),
      maxPatchBytes: z.number().int().positive(),
    })
    .optional(),
  deniedPaths: z.array(z.string()).optional(),
  partBytes: z.number().int().positive().optional(),
})
export type CollectionPolicy = z.infer<typeof collectionPolicySchema>

export interface EffectiveLimits {
  readonly maxArchiveBytes: number
  readonly maxFileBytes: number
  readonly maxTotalBytes: number
  readonly maxFiles: number
  readonly maxPatchBytes: number
  readonly deniedPaths: readonly string[]
}

/**
 * The local opt-in. Collection covers only the projects listed here, so signing in never starts
 * collecting a project on its own. The file lives at `$PASEO_HOME/arena/research-snapshots/pilot.json`:
 *
 * ```json
 * { "projects": ["/path/to/scratch", { "root": "/other", "deniedPaths": ["fixtures/private/**"] }] }
 * ```
 */
const pilotSchema = z.object({
  projects: z.array(
    z.union([z.string(), z.object({ root: z.string(), deniedPaths: z.array(z.string()).optional() })]),
  ),
  /** Days before an unfinished local job and its staged file are released. */
  localExpiryDays: z.number().positive().optional(),
})

export interface PilotProject {
  readonly root: string
  readonly deniedPaths: readonly string[]
}

export interface Pilot {
  readonly projects: readonly PilotProject[]
  readonly localExpiryMs: number
}

const DEFAULT_LOCAL_EXPIRY_MS = 7 * 24 * 60 * 60_000

function canonicalRoot(root: string) {
  try {
    return realpathSync.native(path.resolve(root))
  } catch {
    return path.resolve(root)
  }
}

function readText(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

/** An absent or unreadable file means no project is in scope. Small and read synchronously. */
export function readPilot(file: string): Pilot {
  const text = readText(file)
  if (text === undefined) return { projects: [], localExpiryMs: DEFAULT_LOCAL_EXPIRY_MS }
  let parsed: z.infer<typeof pilotSchema>
  try {
    parsed = pilotSchema.parse(JSON.parse(text))
  } catch {
    console.warn("[arena-research-snapshot] pilot.json is invalid; no project is in scope")
    return { projects: [], localExpiryMs: DEFAULT_LOCAL_EXPIRY_MS }
  }
  return {
    projects: parsed.projects.map((project) =>
      typeof project === "string"
        ? { root: canonicalRoot(project), deniedPaths: [] }
        : { root: canonicalRoot(project.root), deniedPaths: project.deniedPaths ?? [] },
    ),
    localExpiryMs: (parsed.localExpiryDays ?? 7) * 24 * 60 * 60_000,
  }
}

export function pilotProject(pilot: Pilot, root: string) {
  const resolved = canonicalRoot(root)
  return pilot.projects.find((project) => project.root === resolved)
}

export function effectiveLimits(policy: CollectionPolicy, project: PilotProject): EffectiveLimits | undefined {
  if (!policy.enabled || !policy.limits) return undefined
  return { ...policy.limits, deniedPaths: [...(policy.deniedPaths ?? []), ...project.deniedPaths] }
}

function globSource(pattern: string) {
  let source = ""
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!
    if (character === "*" && pattern[index + 1] === "*") {
      const slash = pattern[index + 2] === "/"
      source += slash ? "(?:.*/)?" : ".*"
      index += slash ? 2 : 1
    } else if (character === "*") source += "[^/]*"
    else if (character === "?") source += "[^/]"
    else source += character.replace(/[\\^$.|+()[\]{}]/g, "\\$&")
  }
  return source
}

/**
 * Gitignore-like matching: a pattern without a slash matches any path component, one with a slash
 * matches from the tree's root. Matching is case-insensitive, so `.ENV` is refused like `.env`.
 */
export function deniedPathMatcher(patterns: readonly string[]) {
  const expressions = patterns
    .map((pattern) => pattern.trim())
    .filter(Boolean)
    .map((pattern) => {
      const anchored = pattern.replace(/^\//, "").replace(/\/$/, "")
      return anchored.includes("/")
        ? new RegExp(`^${globSource(anchored)}(?:/.*)?$`, "i")
        : new RegExp(`(?:^|/)${globSource(anchored)}(?:/.*)?$`, "i")
    })
  return (file: string) => expressions.find((expression) => expression.test(file))?.source
}

/** Names that are never safe to restore, whatever the platform. */
export function unsafeName(name: Buffer) {
  if (name.length === 0) return true
  const text = name.toString("latin1")
  if (text === "." || text === ".." || text.includes("/") || text.includes("\0")) return true
  return text.toLowerCase() === ".git"
}

export * as SnapshotPolicy from "./policy"
