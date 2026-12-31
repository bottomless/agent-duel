import { readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { z } from "zod"

/**
 * What the hosted control plane allows the collector to send. The control plane is the authority:
 * it repeats every limit when a capture begins and when it completes.
 */
export const collectionPolicySchema = z.object({
  enabled: z.boolean(),
  battleLinkVersion: z.literal(1).optional(),
  finishWhenStored: z.literal(true).optional(),
  projectUnitsVersion: z.literal(1).optional(),
  inventoryVersion: z.literal(1).optional(),
  incrementalVersion: z.literal(1).optional(),
  battleBytes: z.number().int().positive().optional(),
  formatVersions: z
    .object({
      archive: z.number().int().positive(),
      patch: z.number().int().positive(),
      /** Absent on a control plane from before staged inputs and external reads; nothing of either kind is sent to it. */
      inputs: z.number().int().positive().optional(),
      reads: z.number().int().positive().optional(),
      repo: z.number().int().positive().optional(),
      /** Absent on a control plane from before the separate machine record; none is sent to it. */
      environment: z.number().int().positive().optional(),
      /** Absent on a control plane that does not take service data; services are then never paused or copied. */
      services: z.number().int().positive().optional(),
    })
    .optional(),
  limits: z
    .object({
      maxArchiveBytes: z.number().int().positive(),
      maxFiles: z.number().int().positive(),
      maxPatchBytes: z.number().int().positive(),
      /** The largest history bundle. The control plane also counts it against the battle's budget. */
      maxRepoBytes: z.number().int().positive().optional(),
      /** The largest services archive, compressed; `maxArchiveBytes` when absent. */
      maxServicesBytes: z.number().int().positive().optional(),
    })
    .optional(),
  deniedPaths: z.array(z.string()).optional(),
  partBytes: z.number().int().positive().optional(),
})
export type CollectionPolicy = z.infer<typeof collectionPolicySchema>

/**
 * What bounds a capture: the stored size of each artifact and the number of files. Nothing bounds
 * a file's own uncompressed size or their sum; the battle's byte budget on the control plane and
 * the freeze's own disk allowance are separate.
 */
export interface EffectiveLimits {
  readonly maxArchiveBytes: number
  readonly maxFiles: number
  readonly maxPatchBytes: number
  readonly maxRepoBytes?: number | undefined
  readonly maxServicesBytes?: number | undefined
  readonly deniedPaths: readonly string[]
}

// pilot.json holds the optional local settings: per-project path exclusions, the external input
// roots a project's battles are recorded from, and local retention.
const localSettingsSchema = z.object({
  projects: z
    .array(
      z.union([
        z.string(),
        z.object({
          root: z.string(),
          deniedPaths: z.array(z.string()).optional(),
          /**
           * Directories outside the project whose files are this project's inputs. A file a
           * contestant opens there with the read tool is recorded with its bytes. Naming a root
           * opens nothing to a contestant; it only decides what is recorded.
           */
          inputRoots: z.array(z.string()).optional(),
        }),
      ]),
    )
    .optional(),
  localExpiryDays: z.number().positive().optional(),
})

export const DEFAULT_LOCAL_EXPIRY_MS = 7 * 24 * 60 * 60_000

/**
 * Paths the staged inputs and external reads never freeze, record or package, whatever the control
 * plane's list says. Ignored content is where a project keeps its credentials, and these artifacts
 * are built before any policy answer is at hand, so the floor is local. The control plane's list
 * and the per-project exclusions are added to it when an artifact is packaged.
 */
export const ENVIRONMENT_PATHS = [".env", ".env.*", "*.env", ".envrc", ".flaskenv", ".dev.vars", ".dev.vars.*"] as const

/**
 * `.env.*` for the project's own tree and history, which keep a `.env.example`: a repository commits
 * that template for others to copy. Ignored files, external reads and a project's own exclusions
 * keep the plain pattern.
 */
export const COMMITTED_ENVIRONMENT_PATHS = ".env.* except .env.example"
const COMMITTED_ENVIRONMENT = /(?:^|\/)\.env\.(?!example$)[^/]*(?:\/.*)?$/i

export const LOCAL_DENIED_PATHS: readonly string[] = [
  ...ENVIRONMENT_PATHS,
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa",
  "id_rsa.*",
  "id_dsa",
  "id_dsa.*",
  "id_ecdsa",
  "id_ecdsa.*",
  "id_ed25519",
  "id_ed25519.*",
  ".npmrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".docker",
  ".kube",
  ".terraform",
  "*.tfstate",
  "*.tfstate.*",
  "*.tfvars",
]

/** The control plane's limits with the local floor of denied paths in front. */
export function withLocalDeniedPaths(limits: EffectiveLimits): EffectiveLimits {
  return { ...limits, deniedPaths: [...LOCAL_DENIED_PATHS, ...limits.deniedPaths] }
}

function canonicalRoot(root: string) {
  try {
    return realpathSync.native(path.resolve(root))
  } catch {
    return path.resolve(root)
  }
}

export function readSnapshotSettings(file: string) {
  let settings: z.infer<typeof localSettingsSchema> = {}
  try {
    settings = localSettingsSchema.parse(JSON.parse(readFileSync(file, "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
  }
  const exclusions = new Map<string, readonly string[]>()
  const inputRoots = new Map<string, readonly string[]>()
  for (const project of settings.projects ?? []) {
    if (typeof project === "string") continue
    if (project.deniedPaths?.length) exclusions.set(canonicalRoot(project.root), project.deniedPaths)
    if (project.inputRoots?.length) inputRoots.set(canonicalRoot(project.root), project.inputRoots)
  }
  return {
    localExpiryMs: settings.localExpiryDays === undefined ? DEFAULT_LOCAL_EXPIRY_MS : settings.localExpiryDays * 24 * 60 * 60_000,
    deniedPathsFor: (root: string) => exclusions.size ? exclusions.get(canonicalRoot(root)) ?? [] : [],
    /** The project's authorized external input roots, in the order the settings list them. */
    inputRootsFor: (root: string) => (inputRoots.size ? inputRoots.get(canonicalRoot(root)) ?? [] : []),
  }
}

export function effectiveLimits(policy: CollectionPolicy, extraDeniedPaths: readonly string[]): EffectiveLimits | undefined {
  if (!policy.enabled || !policy.limits) return undefined
  const { maxArchiveBytes, maxFiles, maxPatchBytes, maxRepoBytes, maxServicesBytes } = policy.limits
  const shared = [...ENVIRONMENT_PATHS, ...(policy.deniedPaths ?? [])].map((pattern) =>
    pattern.trim() === ".env.*" ? COMMITTED_ENVIRONMENT_PATHS : pattern,
  )
  return {
    maxArchiveBytes,
    maxFiles,
    maxPatchBytes,
    ...(maxRepoBytes === undefined ? {} : { maxRepoBytes }),
    ...(maxServicesBytes === undefined ? {} : { maxServicesBytes }),
    deniedPaths: [...new Set([...shared, ...extraDeniedPaths])],
  }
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
      if (pattern === COMMITTED_ENVIRONMENT_PATHS) return COMMITTED_ENVIRONMENT
      const anchored = pattern.replace(/^\//, "").replace(/\/$/, "")
      return anchored.includes("/")
        ? new RegExp(`^${globSource(anchored)}(?:/.*)?$`, "i")
        : new RegExp(`(?:^|/)${globSource(anchored)}(?:/.*)?$`, "i")
    })
  return (file: string) => expressions.find((expression) => expression.test(file))?.source
}

/**
 * The same matcher over a Git path's raw bytes, for the exports that leave denied paths out. A
 * pattern that matches a directory matches everything below it, so a denied directory is left out
 * whole without being opened.
 */
export function deniedBytesMatcher(patterns: readonly string[]) {
  const denied = deniedPathMatcher(patterns)
  return (file: Buffer) => denied(file.toString("utf8")) !== undefined
}

/** Names that are never safe to restore, whatever the platform. */
export function unsafeName(name: Buffer) {
  if (name.length === 0) return true
  const text = name.toString("latin1")
  if (text === "." || text === ".." || text.includes("/") || text.includes("\0")) return true
  return text.toLowerCase() === ".git"
}

export * as SnapshotPolicy from "./policy"
