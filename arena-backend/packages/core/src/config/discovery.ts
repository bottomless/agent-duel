export * as ConfigDiscovery from "./discovery.js"

import { createHash } from "crypto"
import path from "path"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Location } from "../location.js"
import { Project } from "../project.js"
import { AbsolutePath } from "../schema.js"
import type { Options } from "../config.js"
import { ConfigHost } from "#config-host"

export const names = ["opencode.json", "opencode.jsonc"]

/** Eligible sources in priority order, including paths that may appear later. */
export interface Sources {
  readonly system?: { readonly path: AbsolutePath; readonly present: boolean }
  /** macOS MDM managed preferences plist (`ai.opencode.managed`), when one is deployed. */
  readonly preferences?: AbsolutePath
  /** Read the Windows Group Policy registry key (`HKLM\SOFTWARE\Policies\opencode`). */
  readonly registry?: boolean
  readonly global?: AbsolutePath
  readonly explicit?: AbsolutePath
  readonly direct: readonly AbsolutePath[]
  readonly project: readonly { readonly path: AbsolutePath; readonly present: boolean }[]
  readonly claude: readonly AbsolutePath[]
  readonly agents: readonly AbsolutePath[]
  /** ~/.claude and ~/.agents when global sources load; they also lead `claude` and `agents`. */
  readonly claudeGlobal?: AbsolutePath
  readonly agentsGlobal?: AbsolutePath
  /** Config dirs Agent Duel imports from the user's Claude Code and Codex plugins (`options.imported`). */
  readonly imported?: {
    readonly global?: Root
    /** One candidate per ancestor of the location, outermost first. */
    readonly project: readonly Root[]
  }
}

interface Root {
  readonly path: AbsolutePath
  readonly present: boolean
}

/**
 * The imported config dir of the project at `root`, a resolved path. The daemon writes it under the
 * same name (`packages/server/src/server/agent-plugins/layout.ts`), so keep the two in step.
 */
export function importedProjectDirectory(imported: string, root: string) {
  const key = createHash("sha256").update(root).digest("hex").slice(0, 32)
  return AbsolutePath.make(path.join(imported, "projects", key))
}

/**
 * Agent Duel vendor patch: the checkout a battle slot belongs to, and the counterpart there of a directory inside the
 * slot. `slots` is a regular expression source for a slot's path below its checkout (`options.slots`).
 */
export function slotCheckout(directory: string, slots: string) {
  const match = new RegExp(`^(.*?)/(?:${slots})(?=/|$)(.*)$`).exec(directory.split(path.sep).join("/"))
  if (!match) return undefined
  const root = (match[1] || "/").split("/").join(path.sep) || path.sep
  return { root, start: path.join(root, ...match[2].split("/")) }
}

function ancestors(directory: string): string[] {
  const parent = path.dirname(directory)
  return parent === directory ? [directory] : [...ancestors(parent), directory]
}

/** Platform system configuration directory (`/Library/Application Support/opencode`, `/etc/opencode`, `C:\ProgramData\opencode`). */
export function systemDirectory(
  platform: NodeJS.Platform = process.platform,
  windowsDirectory = ConfigHost.windowsDirectory,
) {
  if (platform === "darwin") return AbsolutePath.make("/Library/Application Support/opencode")
  // ProgramData on the drive Windows runs from, never `%ProgramData%`: whoever launches OpenCode sets its environment,
  // and managed policy must not follow it.
  if (platform === "win32")
    return AbsolutePath.make(path.win32.join(path.win32.parse(windowsDirectory()).root, "ProgramData", "opencode"))
  return AbsolutePath.make("/etc/opencode")
}

/** macOS MDM managed preferences plists, most specific first; the first one present wins. */
export function preferencePaths(user: string) {
  const machine = AbsolutePath.make("/Library/Managed Preferences/ai.opencode.managed.plist")
  // Anything but one path segment could point the per-user plist outside Managed Preferences.
  if (!user || user === "." || user === ".." || /[/\0]/.test(user)) return [machine]
  return [AbsolutePath.make(path.posix.join("/Library/Managed Preferences", user, "ai.opencode.managed.plist")), machine]
}

// Keys macOS and MDM profiles inject into managed preferences that are not OpenCode config.
const preferenceMetadata = new Set([
  "PayloadDisplayName",
  "PayloadIdentifier",
  "PayloadType",
  "PayloadUUID",
  "PayloadVersion",
  "_manualProfile",
])

/** Removes MDM payload metadata from `plutil -convert json` output. */
export function stripPreferenceMetadata(json: string) {
  const parsed: unknown = JSON.parse(json)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json
  return JSON.stringify(Object.fromEntries(Object.entries(parsed).filter(([key]) => !preferenceMetadata.has(key))))
}

/** Windows Group Policy key whose `Config` string value holds managed config; only administrators can write HKLM. */
export const registryKey = "HKLM\\SOFTWARE\\Policies\\opencode"

/** The project's personal config dir under the global config dir, layered above the repo's own `.opencode` dirs. */
export const overlay = Effect.fn("ConfigDiscovery.overlay")(function* (options?: Options) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  if (
    options?.global === false ||
    options?.userConfig === false ||
    options?.project === false ||
    location.project.id === Project.ID.global
  )
    return
  const directory = AbsolutePath.make(path.join(global.config, "project", location.project.id))
  return { path: directory, present: yield* fs.isDir(directory) }
})

export const discover = Effect.fn("ConfigDiscovery.discover")(function* (options?: Options) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const root = (item: AbsolutePath) => fs.isDir(item).pipe(Effect.map((present) => ({ path: item, present })))
  const system = (() => {
    if (options?.system === false) return
    if (typeof options?.system === "string") return AbsolutePath.make(path.resolve(options.system))
    return systemDirectory()
  })()
  const globalDirectory = AbsolutePath.make(global.config)
  const globalAgentsDirectory = AbsolutePath.make(path.join(global.home, ".agents"))
  const globalClaudeDirectory = AbsolutePath.make(path.join(global.home, ".claude"))
  const configDirectories = [...(system ? [system] : []), globalDirectory]
  const globalRoots = yield* Effect.forEach(
    [...configDirectories, globalClaudeDirectory, globalAgentsDirectory],
    (item) => fs.resolve(item),
    { concurrency: "unbounded" },
  )
  const current = yield* fs.resolve(location.directory)
  // Agent Duel vendor patch: the project walk ends at the project root. Upstream walks on to the filesystem root, so
  // every ancestor's opencode.json and .opencode dir loaded, the home folder's included. A battle slot walks its
  // checkout instead of itself, so a side's own config files never load, whatever wrote them, and both sides load the
  // same set.
  const walk = yield* Effect.gen(function* () {
    const slot = options?.slots ? slotCheckout(current, options.slots) : undefined
    if (slot) return { start: slot.start, stop: slot.root }
    const project = yield* fs.resolve(location.project.directory)
    if (!FSUtil.contains(project, current)) return { start: location.directory, stop: location.directory }
    const depth = path.relative(project, current).split(path.sep).filter(Boolean).length
    return {
      start: location.directory,
      stop: path.resolve(location.directory, ...Array.from({ length: depth }, () => "..")),
    }
  })
  const directories =
    options?.project === false
      ? []
      : // The global config dir is also the server's base configuration location, so it reads its own nested
        // project entries but never its ancestors'.
        globalRoots.slice(0, configDirectories.length).includes(current)
        ? [location.directory]
        : yield* fs.up({ targets: ["."], start: walk.start, stop: walk.stop }).pipe(Effect.orDie)
  const candidates = [".claude", ".agents", ".opencode", ...names.toReversed()]
  const discovered = yield* Effect.forEach(
    directories,
    (directory) =>
      Effect.gen(function* () {
        // Resolve the parent too: missing children must honor symlinked global roots.
        const parent = directory === location.directory ? current : yield* fs.resolve(directory)
        // One directory listing skips realpath and stat on absent candidates; sandboxes that deny
        // listing an ancestor fall back to probing each candidate directly.
        const entries = yield* fs.readDirectory(parent).pipe(
          Effect.map((list) => new Set(list.map((entry) => entry.toLowerCase()))),
          Effect.orElseSucceed(() => undefined),
        )
        return yield* Effect.forEach(
          candidates,
          (name) => {
            const item = AbsolutePath.make(path.join(directory, name))
            if (entries && !entries.has(name.toLowerCase())) {
              return Effect.succeed({ item, resolved: path.resolve(parent, name), missing: true })
            }
            return fs
              .resolve(path.join(parent, name))
              .pipe(Effect.map((resolved) => ({ item, resolved, missing: false })))
          },
          { concurrency: "unbounded" },
        )
      }),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((items) => items.flat()),
    Effect.orDie,
  )

  const globalEnabled = options?.global !== false
  // Every ancestor is a candidate, so a battle slot under `<checkout>/.agent-duel/` finds the
  // checkout's imports and both sides of a battle load the same set.
  const importedRoot = options?.imported
  const imported = importedRoot
    ? {
        global: globalEnabled ? yield* root(AbsolutePath.make(path.join(importedRoot, "global"))) : undefined,
        project:
          directories.length === 0
            ? []
            : yield* Effect.forEach(ancestors(current), (item) => root(importedProjectDirectory(importedRoot, item))),
      }
    : undefined
  const globalFiles = yield* Effect.forEach(
    configDirectories.flatMap((directory) => names.map((name) => path.join(directory, name))),
    (file) => fs.resolve(file),
    { concurrency: "unbounded" },
  )
  // Global sources must not re-enter through the project walk.
  const visibleEntries = discovered.filter((entry) =>
    globalEnabled
      ? !globalRoots.includes(entry.resolved) && !globalFiles.includes(entry.resolved)
      : !globalRoots.some((root) => entry.resolved === root || entry.resolved.startsWith(root + path.sep)),
  )
  const visible = visibleEntries.map((entry) => entry.item)

  const userConfig = globalEnabled && options?.userConfig !== false
  // A custom system directory replaces platform discovery, so it also skips host MDM preferences and Group Policy.
  // Agent Duel vendor patch: so does `userConfig: false`; both are the machine's own config.
  const platformManaged = userConfig && (options?.system ?? true) === true
  const preferences =
    platformManaged && process.platform === "darwin"
      ? (yield* Effect.filter(preferencePaths(ConfigHost.userName()), fs.isFile)).at(0)
      : undefined

  return {
    system: userConfig && system ? { path: system, present: yield* fs.isDir(system) } : undefined,
    preferences,
    registry: platformManaged && process.platform === "win32",
    global: userConfig ? globalDirectory : undefined,
    explicit: options?.file ? AbsolutePath.make(path.resolve(options.file)) : undefined,
    direct: visible.filter((item) => ![".agents", ".claude", ".opencode"].includes(path.basename(item))).toReversed(),
    project: yield* Effect.forEach(
      visibleEntries.filter((entry) => path.basename(entry.item) === ".opencode").toReversed(),
      (entry) =>
        entry.missing
          ? Effect.succeed({ path: entry.item, present: false })
          : fs.isDir(entry.item).pipe(Effect.map((present) => ({ path: entry.item, present }))),
      { concurrency: "unbounded" },
    ),
    imported,
    claudeGlobal: globalEnabled && options?.claude !== false ? globalClaudeDirectory : undefined,
    agentsGlobal: globalEnabled ? globalAgentsDirectory : undefined,
    claude:
      options?.claude === false
        ? []
        : [
            ...new Set([
              ...(globalEnabled ? [globalClaudeDirectory] : []),
              ...visible.filter((item) => path.basename(item) === ".claude").toReversed(),
            ]),
          ],
    agents: [
      ...new Set([
        ...(globalEnabled ? [globalAgentsDirectory] : []),
        ...visible.filter((item) => path.basename(item) === ".agents").toReversed(),
      ]),
    ],
  } satisfies Sources
})
