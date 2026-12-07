import path from "node:path"
import { realpathSync } from "node:fs"
import { Permission } from "@opencode/schema/permission"
import { Global } from "@opencode/util/global"
import { DIRECTORY as SHELL_OUTPUT } from "@opencode/core/shell"
import { localStatePath, oldLocalStatePattern } from "@/worktree/layout"

const GLOB_SUFFIX = path.sep + "*"

export interface Sandbox {
  readonly tmp: string
  readonly readOnly: readonly string[]
  readonly blocked: readonly string[]
  readonly own: readonly string[]
}

const tmpRoot = () => path.join(Global.Path.tmp, "arena")
const glob = (directory: string) => path.join(directory, "*")
const globDirectory = (pattern: string) =>
  pattern.endsWith(GLOB_SUFFIX) ? pattern.slice(0, -GLOB_SUFFIX.length) : pattern

function spellings(directory: string) {
  const real = (value: string): string => {
    try {
      return realpathSync(value)
    } catch {
      const parent = path.dirname(value)
      return parent === value ? value : path.join(real(parent), path.basename(value))
    }
  }
  const resolved = real(directory)
  return resolved === directory ? [directory] : [directory, resolved]
}

const contestantTmp = (sessionID: string) => path.join(tmpRoot(), sessionID)
const sharedTmp = () => [...new Set(["/tmp", "/var/tmp", Global.Path.tmp].flatMap(spellings))]

function contestantPermissions(source: Permission.Ruleset | undefined, sandbox: Sandbox): Permission.Ruleset {
  const deny = (action: string) => (directory: string) => ({
    action,
    resource: glob(directory),
    effect: "deny" as const,
  })
  const reopen = (directory: string) => [
    { action: "external_directory", resource: glob(directory), effect: "allow" as const },
    { action: "read", resource: glob(directory), effect: "allow" as const },
    { action: "edit", resource: glob(directory), effect: "allow" as const },
  ]
  return [
    ...(source ?? []),
    { action: "external_directory", resource: "*", effect: "allow" },
    ...sharedTmp().map(deny("edit")),
    ...spellings(tmpRoot()).map(deny("external_directory")),
    ...sandbox.readOnly.map(deny("edit")),
    ...spellings(path.join(Global.Path.data, SHELL_OUTPUT)).flatMap((directory) => [
      deny("external_directory")(directory),
      deny("read")(directory),
      deny("edit")(directory),
    ]),
    ...sandbox.blocked.map(deny("external_directory")),
    ...sandbox.own.flatMap(reopen),
    ...spellings(sandbox.tmp).reverse().flatMap(reopen),
  ]
}

export interface ArenaSandbox extends Sandbox {
  readonly sessionID: string
}

export function sandboxForSession(sessionID: string, worktree: string, mainDirectory: string): ArenaSandbox {
  const tmp = contestantTmp(sessionID)
  return {
    sessionID,
    tmp,
    readOnly: spellings(mainDirectory),
    // Both: a checkout whose state moved out of OneDrive can still hold New worktree folders there,
    // and its old copies hold earlier battles' worktrees.
    blocked: [
      ...new Set([
        path.normalize(localStatePath(mainDirectory)),
        path.join(mainDirectory, ".agent-duel"),
        path.normalize(oldLocalStatePattern(mainDirectory)),
      ]),
    ].flatMap(spellings),
    own: spellings(worktree),
  }
}

export function permissionRules(source: Parameters<typeof contestantPermissions>[0], sandbox: ArenaSandbox) {
  return contestantPermissions(source, sandbox)
}

export function previewEnvironment(sessionID: string, preview: Readonly<Record<string, string | undefined>> = {}) {
  const tmp = contestantTmp(sessionID)
  return {
    ...preview,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
  }
}

export function toolEnvironment(sessionID: string, preview: Readonly<Record<string, string | undefined>> = {}) {
  return previewEnvironment(sessionID, preview)
}

export * as ArenaEngineSandbox from "./sandbox.js"
