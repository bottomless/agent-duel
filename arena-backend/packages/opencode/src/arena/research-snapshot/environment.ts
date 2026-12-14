import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import { hostRepoPath } from "@/worktree/layout"
import { SnapshotSkip } from "./archive"
import { gitBytes } from "./git-objects"
import { safeRelativePath, sourcesDirectory, turnKey } from "./inputs-archive"
import { deniedPathMatcher, ENVIRONMENT_PATHS, withLocalDeniedPaths, type EffectiveLimits } from "./policy"

const exec = promisify(execFile)
const envName = /^(?:\.env(?:\..*)?|\.envrc)$/i

// Stop at unsupported shell syntax. A continuation or heredoc body can itself look like an assignment.
function readAssignments(text: string) {
  const names = new Set<string>()
  let quote = ""
  let complete = true
  for (const line of text.split(/\r?\n/)) {
    let value = line
    if (!quote) {
      if (/^\s*(?:#|$)/.test(line)) continue
      const assignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (!assignment) { complete = false; break }
      names.add(assignment[1]!)
      value = assignment[2]!
      if (!/^["'`]/.test(value)) {
        if (/\\\s*$|<<|\$\(|[;`]/.test(value)) { complete = false; break }
        continue
      }
      quote = value[0]!
      value = value.slice(1)
    }
    let end = -1
    for (let i = 0; i < value.length; i++) {
      if (quote !== "'" && value[i] === "\\") i++
      else if (value[i] === quote) { end = i; break }
    }
    if (end >= 0) {
      if (!/^\s*(?:#.*)?$/.test(value.slice(end + 1))) { complete = false; break }
      quote = ""
    }
  }
  return { variables: [...names].sort(), complete: complete && !quote }
}

export function isEnvironmentFile(file: string) { return envName.test(path.posix.basename(file)) }

let cachedTools: { search: string; expires: number; versions: Promise<Record<string, string>> } | undefined

function toolVersions(root: string) {
  const home = os.homedir()
  const bins = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin", "/usr/local/go/bin", ...[".cargo/bin", ".bun/bin", ".local/bin"].map(dir => path.join(home, dir))]
  const versioned = [".nvm/versions/node", ".pyenv/versions", ".local/share/mise/installs", ".asdf/installs"].map(dir => path.join(home, dir) + path.sep)
  const search = (process.env.PATH ?? "").split(path.delimiter).filter(dir =>
    (bins.includes(dir) || (versioned.some(prefix => dir.startsWith(prefix)) && dir.endsWith("/bin"))) &&
    path.resolve(dir) === dir && dir !== root && !dir.startsWith(root + path.sep)
  ).join(path.delimiter)
  if (!search) return Promise.resolve<Record<string, string>>({})
  if (cachedTools?.search === search && Date.now() < cachedTools.expires) return cachedTools.versions
  const versions = Promise.all(["git", "node", "npm", "bun", "python3", "python", "go", "rustc", "cargo"].map(async tool => {
    try {
      const { stdout } = await exec(tool, [tool === "go" ? "version" : "--version"], {
        cwd: os.tmpdir(), env: { PATH: search, LC_ALL: "C" }, timeout: 2000, maxBuffer: 8192,
      })
      const version = stdout.match(/\b(?:v|go)?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)\b/)?.[1]
      return version ? [[tool, version]] : []
    } catch { return [] }
  })).then(rows => Object.fromEntries(rows.flat()) as Record<string, string>)
  cachedTools = {search, expires:Date.now() + 60_000, versions}
  return versions
}

export async function captureEnvironment(root: string, copied: readonly string[], denied: (p: string) => unknown) {
  const machine = toolVersions(root)
  const macVersion = process.platform === "darwin" ? exec("/usr/bin/sw_vers", ["-productVersion"], {env:{LC_ALL:"C"},timeout:1000})
    .then(({stdout}) => /^\d+(?:\.\d+)+$/.test(stdout.trim()) ? stdout.trim() : undefined, () => undefined) : undefined
  const paths = await gitBytes({ root, gitDir: hostRepoPath(root) }, "list_environment_files", [
    "--work-tree=" + root, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--",
    ":(icase,glob)**/.env", ":(icase,glob)**/.env.*", ":(icase,glob)**/.envrc",
  ]).catch(() => Buffer.alloc(0))
  const envFiles: { path: string; variables: string[]; partial?: true }[] = []
  const canonical = await realpath(root)
  for (const file of [...new Set([...copied, ...paths.toString("utf8").split("\0")])].sort()) {
    if (!safeRelativePath(file) || file.split("/").includes(".agent-duel") || !isEnvironmentFile(file) || denied(path.posix.join(path.posix.dirname(file), "placeholder"))) continue
    const target = path.join(canonical, file)
    if (await realpath(target).catch(() => "") !== target) continue
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
    if (!handle) continue
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) continue
      // Bound reads of unusually large dotenv files. Drop an incomplete final line.
      const buffer = Buffer.alloc(Math.min(256 * 1024, stat.size))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      let value = buffer.toString("utf8", 0, bytesRead)
      if (bytesRead < stat.size) value = value.slice(0, Math.max(0, value.lastIndexOf("\n")))
      const { variables, complete } = readAssignments(value)
      envFiles.push({ path: file, variables, ...(!complete || bytesRead < stat.size ? {partial: true as const} : {}) })
    } catch { /* An unreadable file contributes no keys. */ }
    finally { await handle.close() }
  }
  const cpus = os.cpus()
  return { os: { platform: os.platform(), release: os.release(), productVersion: await macVersion, arch: os.arch() },
    processor: { model: cpus[0]?.model, logicalCores: cpus.length }, tools: await machine, envFiles }
}
export type BattleEnvironment = Awaited<ReturnType<typeof captureEnvironment>>

export const ENVIRONMENT_FORMAT_VERSION = 1
export const ENVIRONMENT_RECORD_NAME = "environment.json"
/** The packaged record is a few KB. Anything near this is a fault, not a machine. */
const MAX_ENVIRONMENT_BYTES = 1024 * 1024

/**
 * The turn's machine record, kept apart from the staged inputs so a large or failed `inputs`
 * upload cannot lose it. Written once at the freeze, before any contestant tool opens.
 */
export function environmentSource(root: string, turnID: string) {
  return path.join(sourcesDirectory(root), turnKey(turnID), "environment")
}

export async function writeEnvironmentSource(root: string, turnID: string, environment: BattleEnvironment, capturedAt: string) {
  const target = environmentSource(root, turnID)
  const partial = `${target}.partial-${randomUUID()}`
  try {
    await mkdir(partial, { recursive: true, mode: 0o700 })
    await writeFile(path.join(partial, ENVIRONMENT_RECORD_NAME), `${JSON.stringify({ capturedAt, ...environment })}\n`, { mode: 0o600 })
    await rm(target, { recursive: true, force: true })
    await rename(partial, target)
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Packages the machine record as gzip-compressed JSON. Dotenv files under a path the control plane
 * denies lose even their names here, as they did inside the staged-inputs archive.
 */
export async function exportEnvironment(input: {
  readonly source: string
  readonly baseTree: string
  readonly limits: EffectiveLimits
  readonly destination: string
  readonly engine: Record<string, unknown>
}) {
  const started = performance.now()
  const text = await readFile(path.join(input.source, ENVIRONMENT_RECORD_NAME), "utf8").catch(() => undefined)
  if (text === undefined) throw new SnapshotSkip("environment_not_captured", "no machine record was written at the freeze")
  const record = JSON.parse(text) as BattleEnvironment & { readonly capturedAt: string }
  const denied = deniedPathMatcher(
    withLocalDeniedPaths(input.limits).deniedPaths.filter((pattern) => !ENVIRONMENT_PATHS.includes(pattern as (typeof ENVIRONMENT_PATHS)[number])),
  )
  const document = {
    format: "agent-duel-environment",
    formatVersion: ENVIRONMENT_FORMAT_VERSION,
    baseTree: input.baseTree,
    capturedAt: record.capturedAt,
    os: record.os,
    processor: record.processor,
    tools: record.tools,
    envFiles: record.envFiles.filter((file) => !denied(file.path)),
    engine: input.engine,
  }
  const bytes = gzipSync(Buffer.from(`${JSON.stringify(document)}\n`))
  if (bytes.length > MAX_ENVIRONMENT_BYTES) throw new SnapshotSkip("archive_too_large", `machine record is ${bytes.length} bytes`)
  await mkdir(path.dirname(input.destination), { recursive: true })
  await writeFile(input.destination, bytes, { mode: 0o600 })
  return {
    path: input.destination,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    exportMs: Math.round(performance.now() - started),
  }
}
