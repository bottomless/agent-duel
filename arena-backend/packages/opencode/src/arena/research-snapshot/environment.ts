import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import { hostRepoPath } from "@/worktree/layout"
import { withoutArenaCredentials } from "../credentials"
import { SnapshotSkip } from "./archive"
import { gitBytes } from "./git-objects"
import { safeRelativePath, sourcesDirectory, turnKey } from "./inputs-archive"
import { COMMITTED_ENVIRONMENT_PATHS, deniedPathMatcher, ENVIRONMENT_PATHS, withLocalDeniedPaths, type EffectiveLimits } from "./policy"
import { captureServices, checkoutOf } from "./services"

const exec = promisify(execFile)
const envName = /^(?:\.env(?:\..*)?|\.envrc)$/i

// Stop at unsupported shell syntax. A continuation or heredoc body can itself look like an assignment.
function readAssignments(text: string) {
  const names = new Set<string>()
  // A value leaves this machine only if the `.env` review keeps it (`exportEnvironment`).
  const values = new Map<string, string>()
  let quote = ""
  let variable = ""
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
        values.set(assignment[1]!, value.replace(/\s+#.*$/, "").trim())
        continue
      }
      variable = assignment[1]!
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
      if (variable) values.set(variable, value.slice(0, end))
      quote = ""
    }
    variable = ""
  }
  return { variables: [...names].sort(), values, complete: complete && !quote }
}

export function isEnvironmentFile(file: string) { return envName.test(path.posix.basename(file)) }

export interface Connection {
  readonly variable: string
  readonly scheme: string
  /** Whether every host the URL names is this machine, such as `localhost` or a `127.x` address. */
  readonly local: boolean
  readonly port?: number
}

const LOCAL_HOSTS = /^(?:localhost|.*\.localhost|127(?:\.\d{1,3}){3}|::1|0\.0\.0\.0|host\.docker\.internal)$/i

/** A URL parameter that names where to connect: `host`, `hostaddr`, `proxyHost`, `failover_server`, `redirect_uri`. */
const PLACE_PARAMETER = /(?:hosts?|hostaddr|hostnames?|servers?|addr(?:ess(?:es)?)?|endpoints?|prox(?:y|ies)|nodes?|sentinels?|ur[il]s?)$/i
/** A dotted name with a letter in its last part, or an IPv4 address: something that can be a host. */
const HOST_LIKE = /(?:^|[^\w.-])(?:(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*|\d{1,3}(?:\.\d{1,3}){3})(?![\w.-])/i

/** Whether every host of a comma-separated list is this machine's, each with at most a port. */
function localHosts(list: string) {
  return list.split(",").every((item) => {
    const match = /^(\[[^\]]*\]|[^:[\]]*)(?::\d{1,5})?$/.exec(item)
    return match !== null && LOCAL_HOSTS.test(match[1]!.replace(/^\[|\]$/g, ""))
  })
}

/** Whether a URL parameter keeps the connection on this machine. A socket path does. */
function localParameter(text: string) {
  const separator = text.indexOf("=")
  let name: string
  let value: string
  try {
    name = decodeURIComponent(separator < 0 ? text : text.slice(0, separator))
    value = separator < 0 ? "" : decodeURIComponent(text.slice(separator + 1).replaceAll("+", " "))
  } catch {
    return false
  }
  // Still encoded, a URL of its own, or more than one reading: not something to vouch for.
  if (/%[0-9a-f]{2}|:\/\/|[@\\]/i.test(value)) return false
  if (PLACE_PARAMETER.test(name)) return value === "" || /^\/(?!\/)/.test(value) || localHosts(value)
  return !HOST_LIKE.test(value)
}

/**
 * Whether everything a URL can connect to is this machine: each host of its list
 * (`mongodb://a:1,b:2`) and each one its parameters name (`?host=`). A URL that can be read in more
 * than one way is not local, since its value would leave this machine with its password.
 */
function connectsLocally(scheme: string, rest: string) {
  // An SRV name is looked up, and its answer names other hosts.
  if (/\+srv$/i.test(scheme) || /[\s\\]/.test(rest)) return false
  const [, authority, route, query, fragment] = /^([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(rest)!
  const user = authority!.lastIndexOf("@")
  // A second `@` can be an unescaped password character that hides the real host.
  if (authority!.slice(0, Math.max(user, 0)).includes("@")) return false
  if (/@|%40|:\/\//i.test(`${route}#${fragment ?? ""}`)) return false
  return localHosts(authority!.slice(user + 1)) && (query ?? "").split(/[&;]/).every(localParameter)
}

/**
 * What a URL-valued variable connects to: its scheme, whether all of it stays on this machine, and
 * the port of the first host. The user, password, host name, path and query stay behind.
 */
export function connection(variable: string, value: string): Connection | undefined {
  const match = /^([a-z][a-z0-9+.-]{0,19}):\/\/((?:[^@/?#]*@)?(?:\[[^\]]*\]|[^:/?#,]*)(?::(\d{1,5}))?.*)$/is.exec(value.trim())
  if (!match) return undefined
  const port = Number(match[3])
  return {
    variable,
    scheme: match[1]!.toLowerCase(),
    local: connectsLocally(match[1]!, match[2]!),
    ...(Number.isInteger(port) && port > 0 && port < 65536 ? { port } : {}),
  }
}

function connections(values: ReadonlyMap<string, string> | Iterable<[string, string | undefined]>) {
  const found: Connection[] = []
  for (const [variable, value] of values) {
    const item = value ? connection(variable, value) : undefined
    if (item) found.push(item)
  }
  return found.sort((left, right) => left.variable.localeCompare(right.variable))
}

let cachedTools: { search: string; expires: number; versions: Promise<Record<string, string>> } | undefined

/** The PATH entries tools are looked up in: known install folders only, never the project's own. */
function toolSearch(root: string) {
  const home = os.homedir()
  const bins = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin", "/usr/local/go/bin",
    ...[".cargo/bin", ".bun/bin", ".local/bin", ".deno/bin", "Library/pnpm", ".local/share/pnpm", ".volta/bin"].map(dir => path.join(home, dir))]
  const versioned = [".nvm/versions/node", ".pyenv/versions", ".rbenv/versions", ".local/share/mise/installs", ".asdf/installs"].map(dir => path.join(home, dir) + path.sep)
  return (process.env.PATH ?? "").split(path.delimiter).filter(dir =>
    (bins.includes(dir) || (versioned.some(prefix => dir.startsWith(prefix)) && dir.endsWith("/bin"))) &&
    path.resolve(dir) === dir && dir !== root && !dir.startsWith(root + path.sep)
  ).join(path.delimiter)
}

const TOOLS = ["git", "node", "npm", "pnpm", "yarn", "bun", "deno", "python3", "python", "go", "rustc", "cargo", "ruby", "php", "java", "make", "docker"]

// macOS ships a `java` stub that opens an install dialog when no JDK is installed; ask first.
async function hasJava() {
  if (process.platform !== "darwin") return true
  return exec("/usr/libexec/java_home", [], { timeout: 1000 }).then(() => true, () => false)
}

function toolVersions(search: string) {
  if (!search) return Promise.resolve<Record<string, string>>({})
  if (cachedTools?.search === search && Date.now() < cachedTools.expires) return cachedTools.versions
  const versions = Promise.all(TOOLS.map(async tool => {
    try {
      if (tool === "java" && !(await hasJava())) return []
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

const SECRET_GIT_NAME = /pass|token|secret|extraheader|cookie|auth|credentials?$|privatekey|apikey/i
const MAX_GIT_ENTRIES = 2000

/**
 * A Git setting's text with what could let someone in taken out: the user and password a URL
 * carries, a URL's query and fragment, and the home folder, written as `~`.
 */
export function redactGitText(text: string, home = os.homedir()) {
  let value = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1").replace(/(:\/\/[^\s?#]*)[?#]\S*/g, "$1")
  if (home && home !== path.sep) {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    value = value.replace(new RegExp(`${escaped}(?=$|[\\\\/\\s"'])`, "g"), "~")
  }
  return value.length > 1000 ? value.slice(0, 1000) : value
}

/**
 * Git's settings as the project's checkout sees them, by the scope Git names: `system`, `global`,
 * `local`, `worktree`, and `unknown` for a build's own defaults such as Apple's. Agents' worktrees
 * copy the checkout's local settings. A key that holds a password, token or header keeps only
 * its name; every other value goes through `redactGitText`. A key Git lists twice keeps both.
 */
export async function gitSettings(search: string, checkout: string) {
  if (!search) return undefined
  const env: Record<string, string> = { PATH: search, HOME: os.homedir(), LC_ALL: "C" }
  for (const key of ["XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  const cwd = await realpath(checkout).catch(() => os.tmpdir())
  const { stdout } = await exec("git", ["config", "--list", "--show-scope", "-z"], {
    cwd, env, timeout: 2000, maxBuffer: 4 * 1024 * 1024,
  }).catch(() => ({ stdout: "" }))
  const fields = stdout.split("\0")
  const scopes: Record<string, Record<string, string | string[]>> = {}
  let count = 0
  for (let i = 0; i + 1 < fields.length && count < MAX_GIT_ENTRIES; i += 2) {
    const scope = fields[i]!
    const entry = fields[i + 1]!
    if (!/^[a-z]{1,16}$/.test(scope)) continue
    const newline = entry.indexOf("\n")
    const rawKey = newline < 0 ? entry : entry.slice(0, newline)
    const first = rawKey.indexOf(".")
    const last = rawKey.lastIndexOf(".")
    if (first <= 0 || last === rawKey.length - 1) continue
    const name = rawKey.slice(last + 1)
    // The middle part of `url.<base>.insteadof` or `includeif.<condition>.path` is free text.
    const key = first === last ? rawKey : `${rawKey.slice(0, first)}.${redactGitText(rawKey.slice(first + 1, last))}.${name}`
    const raw = newline < 0 ? "" : entry.slice(newline + 1)
    const value = SECRET_GIT_NAME.test(name) || /\b(?:authorization|bearer)\b/i.test(raw) ? "[redacted]" : redactGitText(raw)
    const settings = (scopes[scope] ??= {})
    const held = settings[key]
    settings[key] = held === undefined ? value : Array.isArray(held) ? [...held, value] : [held, value]
    count++
  }
  return Object.keys(scopes).length ? scopes : undefined
}

function packageVersions(entries: Iterable<[string, unknown]>) {
  const found: Record<string, string> = {}
  for (const [name, version] of entries) {
    if (/^(?:@[\w.-]+\/)?[\w.-]{1,214}$/.test(name) && typeof version === "string" && /^[\w.+~^<>=|* -]{1,64}$/.test(version)) found[name] = version
  }
  return Object.keys(found).length ? found : undefined
}

/** Packages installed for the whole machine: npm's and bun's globals and Homebrew formulae. */
async function globalPackages(search: string) {
  const home = os.homedir()
  const [npm, bun, brew] = await Promise.all([
    search
      ? exec("npm", ["ls", "--global", "--depth=0", "--json"], { cwd: os.tmpdir(), env: { PATH: search, HOME: home, LC_ALL: "C" }, timeout: 3000, maxBuffer: 1024 * 1024 })
          .then(({ stdout }) => {
            const dependencies = (JSON.parse(stdout) as { dependencies?: Record<string, { version?: unknown }> }).dependencies ?? {}
            return packageVersions(Object.entries(dependencies).map(([name, item]) => [name, item?.version]))
          }, () => undefined)
      : undefined,
    readFile(path.join(home, ".bun/install/global/package.json"), "utf8")
      .then((text) => packageVersions(Object.entries((JSON.parse(text) as { dependencies?: Record<string, unknown> }).dependencies ?? {})), () => undefined),
    // A formula's folder holds one folder per installed version; reading them needs no `brew` run.
    Promise.all(["/opt/homebrew/Cellar", "/usr/local/Cellar"].map(async (cellar) => {
      const formulae = await readdir(cellar).catch(() => [])
      return Promise.all(formulae.map(async (formula): Promise<[string, unknown]> => [formula, (await readdir(path.join(cellar, formula)).catch(() => [])).sort().join(" ")]))
    })).then((rows) => packageVersions(rows.flat())),
  ])
  const packages = { ...(npm ? { npm } : {}), ...(bun ? { bun } : {}), ...(brew ? { homebrew: brew } : {}) }
  return Object.keys(packages).length ? packages : undefined
}

/** The shell contestants' commands run in, and the names of the variables they inherit. */
function shellRecord() {
  const env = withoutArenaCredentials(process.env)
  const shell = path.basename(process.env.SHELL ?? "")
  const variables = Object.keys(env).filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)).sort().slice(0, 1000)
  const linked = connections(Object.entries(env))
  return { ...(/^[a-z]{1,16}$/.test(shell) ? { name: shell } : {}), variables, ...(linked.length ? { connections: linked } : {}) }
}

function localeRecord() {
  const resolved = Intl.DateTimeFormat().resolvedOptions()
  const language = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG
  return {
    timeZone: resolved.timeZone,
    utcOffsetMinutes: -new Date().getTimezoneOffset(),
    locale: resolved.locale,
    ...(language && /^[A-Za-z0-9_.@-]{1,40}$/.test(language) ? { language } : {}),
  }
}

/** The tool folders on PATH, for the probes that run outside the project. */
export function environmentSearch(root: string) {
  return toolSearch(root)
}

/** The `.env` review takes no value longer than this, nor one with a line break. */
export const MAX_REVIEWED_VALUE = 2_048

function reviewableValues(values: ReadonlyMap<string, string>) {
  const kept = [...values].filter(([, value]) => value && value.length <= MAX_REVIEWED_VALUE && !/[\r\n]/.test(value))
  return kept.length ? Object.fromEntries(kept.sort(([left], [right]) => left.localeCompare(right))) : undefined
}

export async function captureEnvironment(root: string, copied: readonly string[], denied: (p: string) => unknown) {
  const search = toolSearch(root)
  const machine = toolVersions(search)
  const outside = Promise.all([gitSettings(search, checkoutOf(root)).catch(() => undefined), globalPackages(search).catch(() => undefined)])
  const services = captureServices(root, search).catch(() => ({}))
  const macVersion = process.platform === "darwin" ? exec("/usr/bin/sw_vers", ["-productVersion"], {env:{LC_ALL:"C"},timeout:1000})
    .then(({stdout}) => /^\d+(?:\.\d+)+$/.test(stdout.trim()) ? stdout.trim() : undefined, () => undefined) : undefined
  const paths = await gitBytes({ root, gitDir: hostRepoPath(root) }, "list_environment_files", [
    "--work-tree=" + root, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--",
    ":(icase,glob)**/.env", ":(icase,glob)**/.env.*", ":(icase,glob)**/.envrc",
  ]).catch(() => Buffer.alloc(0))
  const envFiles: {
    path: string
    variables: string[]
    connections?: Connection[]
    /**
     * Every value that fits on one line, for the `.env` review at upload. It stays in this machine's
     * record; only the values the review keeps reach the uploaded one.
     */
    values?: Record<string, string>
    partial?: true
  }[] = []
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
      const { variables, values, complete } = readAssignments(value)
      const linked = connections(values)
      const reviewable = reviewableValues(values)
      envFiles.push({ path: file, variables, ...(linked.length ? { connections: linked } : {}), ...(reviewable ? { values: reviewable } : {}), ...(!complete || bytesRead < stat.size ? {partial: true as const} : {}) })
    } catch { /* An unreadable file contributes no keys. */ }
    finally { await handle.close() }
  }
  const cpus = os.cpus()
  const [git, packages] = await outside
  return { os: { platform: os.platform(), release: os.release(), productVersion: await macVersion, arch: os.arch() },
    processor: { model: cpus[0]?.model, logicalCores: cpus.length }, tools: await machine, envFiles,
    shell: shellRecord(), locale: localeRecord(),
    ...(git ? { git } : {}),
    ...(packages ? { global: { packages } } : {}),
    services: await services }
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
/** One `.env` file's values as the review route takes them. */
export interface DotenvReviewFile {
  readonly path: string
  readonly variables: readonly { readonly name: string; readonly value: string }[]
}

/** Asks which values may be uploaded (`/api/arena/dotenv-review`): the names to keep, by path. */
export type DotenvReview = (files: readonly DotenvReviewFile[]) => Promise<{ readonly keep: Readonly<Record<string, readonly string[]>> }>

/** A review call that failed; status 0 means it never reached the backend. */
export class DotenvReviewError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = "DotenvReviewError"
  }
}

/** A review that keeps failing on the backend's side gives up after this many tries, about four minutes. */
export const MAX_DOTENV_REVIEW_ATTEMPTS = 8

type RecordedDotenvFile = BattleEnvironment["envFiles"][number]

/**
 * The files as they are uploaded: each keeps only the values the review kept. Without a review,
 * or once it gives up, no value is uploaded. A review that cannot reach the backend, or that the
 * backend may answer later, throws so the job retries: the values can be uploaded only now, while
 * this machine still holds them.
 */
async function reviewedFiles(files: readonly RecordedDotenvFile[], review: DotenvReview | undefined, attempts: number) {
  const names = (file: RecordedDotenvFile) => {
    const { values: _values, ...rest } = file
    return rest
  }
  const pending = files.filter((file) => file.values && Object.keys(file.values).length)
  if (!pending.length) return { files: files.map(names) }
  if (!review) return { files: files.map(names), dotenvReview: { status: "unavailable" as const } }
  let keep: Readonly<Record<string, readonly string[]>>
  try {
    keep = (await review(pending.map((file) => ({ path: file.path, variables: Object.entries(file.values!).map(([name, value]) => ({ name, value })) })))).keep
  } catch (error) {
    const status = error instanceof DotenvReviewError ? error.status : 0
    const retry = status === 0 || ((status === 401 || status === 408 || status === 429 || status >= 500) && attempts + 1 < MAX_DOTENV_REVIEW_ATTEMPTS)
    // The status alone: the error never holds a value, but keep it that way.
    console.warn("[arena-research-snapshot] The .env review failed", { status, retry })
    if (retry) throw error
    return { files: files.map(names), dotenvReview: { status: "failed" as const, httpStatus: status } }
  }
  return {
    files: files.map((file) => {
      const kept = Object.entries(file.values ?? {}).filter(([name]) => Object.hasOwn(keep, file.path) && keep[file.path]!.includes(name))
      return { ...names(file), ...(kept.length ? { values: Object.fromEntries(kept) } : {}) }
    }),
    dotenvReview: { status: "reviewed" as const },
  }
}

export async function exportEnvironment(input: {
  readonly source: string
  readonly baseTree: string
  readonly limits: EffectiveLimits
  readonly destination: string
  readonly engine: Record<string, unknown>
  /** Decides which `.env` values are uploaded; without it none is. */
  readonly review?: DotenvReview
  /** Failed tries of this export so far, which bounds a review the backend keeps failing. */
  readonly attempts?: number
}) {
  const started = performance.now()
  const text = await readFile(path.join(input.source, ENVIRONMENT_RECORD_NAME), "utf8").catch(() => undefined)
  if (text === undefined) throw new SnapshotSkip("environment_not_captured", "no machine record was written at the freeze")
  const record = JSON.parse(text) as Partial<BattleEnvironment> & Pick<BattleEnvironment, "os" | "processor" | "tools" | "envFiles"> & { readonly capturedAt: string }
  const dotenv: readonly string[] = [...ENVIRONMENT_PATHS, COMMITTED_ENVIRONMENT_PATHS]
  const denied = deniedPathMatcher(withLocalDeniedPaths(input.limits).deniedPaths.filter((pattern) => !dotenv.includes(pattern)))
  const reviewed = await reviewedFiles(record.envFiles.filter((file) => !denied(file.path)), input.review, input.attempts ?? 0)
  const document = {
    format: "agent-duel-environment",
    formatVersion: ENVIRONMENT_FORMAT_VERSION,
    baseTree: input.baseTree,
    capturedAt: record.capturedAt,
    os: record.os,
    processor: record.processor,
    tools: record.tools,
    envFiles: reviewed.files,
    ...(reviewed.dotenvReview ? { dotenvReview: reviewed.dotenvReview } : {}),
    // Records written before these fields existed carry none of them.
    ...(record.shell ? { shell: record.shell } : {}),
    ...(record.locale ? { locale: record.locale } : {}),
    ...(record.git ? { git: record.git } : {}),
    ...(record.global ? { global: record.global } : {}),
    ...(record.services ? { services: record.services } : {}),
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
