import { createHash, randomUUID } from "node:crypto"
import { constants, realpathSync } from "node:fs"
import { appendFile, chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { cloneFile, cloneTree } from "@/util/copy-tree"
import { hostRepoPath, LOCAL_STATE_DIRNAME } from "@/worktree/layout"
import { METADATA_KEY, notedUpload } from "../attachments"
import { tmpDirectory } from "../contestant"
import type { CopyManifestEntry } from "../copy-snapshot"
import { SnapshotSkip } from "./archive"
import { gitBytes, GitCommandError, type SnapshotRepository } from "./git-objects"
import { captureEnvironment, ENVIRONMENT_RECORD_NAME, environmentSearch, environmentSource, isEnvironmentFile, writeEnvironmentSource } from "./environment"
import type { FrozenKind } from "./jobs"
import { pausedServices, resumeServices, freezeServiceData, SERVICES_RECORD_NAME, servicesSource, type ServiceDataBudget } from "./service-data"
import { freezeRepository, readFrozenRefs, REPO_RECORD_NAME, type FrozenRefs } from "./repo-bundle"
import {
  FROZEN_RECORD_NAME,
  FROZEN_TREE_DIRNAME,
  inputsSource,
  READS_BLOBS_DIRNAME,
  READS_LOG_NAME,
  readsSource,
  repoSource,
  safeRelativePath,
  type FrozenRecord,
  type InputOmission,
  type RecordedInput,
} from "./inputs-archive"
import { deniedPathMatcher, LOCAL_DENIED_PATHS } from "./policy"

/**
 * Takes the local copies the staged-inputs and external-reads artifacts are packaged from.
 *
 * Staged inputs are frozen once per turn, out of a staged contestant worktree while that side's
 * tools are still gated, so the copy is what the contestant receives and nothing can write under
 * it. A root is taken as a copy-on-write clone, or as a plain copy within a bounded allowance;
 * anything else is left out and named. The live checkout is never read.
 *
 * The same freeze reads the repository's refs once and writes the history bundle from them.
 *
 * External inputs are recorded per side, as they happen: the bytes the read tool took from a file
 * in one of the turn's uploads or in one of the project's authorized input roots, and the payloads
 * a user's message carried. The bytes are the ones the tool's own read of
 * the file returned, before the tool rendered them, so a file that changes afterwards is kept as
 * it was read. Only a completed read is recorded. A permission check, a search and a shell command
 * are not reads here, and a read anywhere else on the machine is counted without its path or bytes.
 *
 * Nothing in this module throws into a battle: every failure ends as a gap in the record.
 */

export type FreezeEntry = Pick<CopyManifestEntry, "relativePath" | "type" | "state" | "omissionReason">

export interface FreezeInput {
  readonly turnID: string
  /** A contestant worktree that is staged and whose tools have not opened yet. */
  readonly stagedRoot: string
  readonly entries: readonly FreezeEntry[]
  /** The commit the turn recorded as the checkout's HEAD at admission. */
  readonly head?: string | undefined
}

export type FreezeOutcome = "frozen" | "exists" | "failed" | "not_collected"

/** A copy that shares blocks with its source, or undefined where this filesystem has none. */
export type FreezeClone = (source: string, target: string, type: "file" | "directory") => Promise<string | undefined>

export interface InputsJobs {
  /** Undefined for a turn nothing is collected for; nothing is frozen for it. */
  repositoryOf(turnID: string): SnapshotRepository | undefined
  admitFrozen(kind: FrozenKind, turnID: string, skip?: { readonly reason: string; readonly detail: string }): boolean
}

export interface InputsOptions {
  /** `$PASEO_HOME/arena/research-snapshots`. */
  readonly directory: string
  readonly jobs: InputsJobs
  /** Called once a job was admitted, so the collector looks at it. */
  readonly wake?: () => void
  readonly clone?: FreezeClone
  /** What one turn may copy byte for byte without copy-on-write. Defaults to 256 MiB, 20,000 entries, 20 s. */
  readonly plainCopy?: { readonly bytes: number; readonly files: number; readonly ms: number }
  readonly now?: () => Date
  /** The side's own temp directory, whose files are its output and never an input. */
  readonly tmpOf?: (rootSessionID: string) => string
  /** The external input roots the user authorized for the project at `checkout`, as absolute paths. */
  readonly inputRoots?: (checkout: string) => readonly string[]
  /**
   * Whether the control plane takes the data of the project's Docker services. Pausing a person's
   * services for a copy nobody will receive is never worth it, so absent means no.
   */
  readonly servicesAccepted?: () => boolean
  /** What one turn may copy out of its Docker services, and how long they may stay paused. */
  readonly servicesBudget?: ServiceDataBudget
}

export interface BindInput {
  readonly rootSessionID: string
  readonly turnID: string
  readonly side: "a" | "b"
  readonly worktree: string
  /** The main checkout. Read from the worktree's path when absent. */
  readonly checkout?: string
}

/** One answer of the file handle the read tool read from: the bytes at `offset` and the file's size then. */
export interface ReadChunk {
  readonly path: string
  readonly offset: number
  readonly bytes: Uint8Array
  readonly size: number
}

export interface ReadInput {
  /** The absolute path the read tool was run with. */
  readonly path: string
  readonly offset?: number | undefined
  readonly limit?: number | undefined
  /** Every answer the tool got from the file, in order. Empty for a directory listing. */
  readonly chunks: readonly ReadChunk[]
}

/** What one turn may copy byte for byte where the filesystem has no copy-on-write, and how long it may take. */
const PLAIN_COPY_BYTES = 256 * 1024 * 1024
const PLAIN_COPY_FILES = 20_000
const PLAIN_COPY_MS = 20_000
const MAX_SIDE_BYTES = 256 * 1024 * 1024
const MAX_SIDE_EVENTS = 20_000
const MAX_BINDINGS = 256

interface Binding {
  readonly turnID: string
  readonly side: "a" | "b"
  readonly directory: string
  readonly worktree: string
  readonly own: readonly string[]
  readonly checkout: string | undefined
  /** The authorized input roots, each under the name its events carry in place of its path. */
  readonly authorized: readonly { readonly directory: string; readonly name: string }[]
  readonly uploads: Map<string, string>
  readonly blobs: Set<string>
  tail: Promise<void>
  storedBytes: number
  events: number
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The real path of `target`, through its nearest existing parent when it does not exist. */
function real(target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    const parent = path.dirname(target)
    return parent === target ? target : path.join(real(parent), path.basename(target))
  }
}

function inside(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function posix(relative: string) {
  return path.sep === "/" ? relative : relative.split(path.sep).join("/")
}

function dataURI(uri: string): { readonly mime: string | undefined; readonly bytes: Buffer } | undefined {
  const match = /^data:([^;,]*)((?:;[^;,]*)*),([\s\S]*)$/.exec(uri)
  if (!match) return undefined
  try {
    const bytes = match[2]!.includes(";base64")
      ? Buffer.from(match[3]!, "base64")
      : Buffer.from(decodeURIComponent(match[3]!), "utf8")
    return { mime: match[1] || undefined, bytes }
  } catch {
    return undefined
  }
}

const defaultClone: FreezeClone = (source, target, type) =>
  type === "file" ? cloneFile(source, target) : cloneTree(source, target)

/**
 * The file as the tool's reads returned it: the bytes from its start as far as the reads reach
 * without a hole. The tool reads a small file in one answer and pages a large one from the start,
 * so this is the whole file unless the tool stopped early. Nothing is read here.
 */
function assemble(chunks: readonly ReadChunk[]) {
  const file = chunks.at(-1)
  if (!file) return undefined
  const own = chunks.filter((chunk) => chunk.path === file.path).sort((left, right) => left.offset - right.offset)
  const parts: Uint8Array[] = []
  let end = 0
  for (const chunk of own) {
    if (chunk.offset > end || end > MAX_SIDE_BYTES) break
    const fresh = chunk.bytes.subarray(end - chunk.offset)
    parts.push(fresh)
    end += fresh.length
  }
  return {
    path: file.path,
    // Copied now: the event is written later, and the tool keeps using its buffers.
    bytes: end > MAX_SIDE_BYTES ? undefined : Buffer.concat(parts),
    read: end,
    fileBytes: file.size,
    complete: end === file.size && own.every((chunk) => chunk.size === file.size),
  }
}

const PLAIN_COPY_PROBE_CONCURRENCY = 64

interface CopyBudget {
  bytes: number
  files: number
  readonly deadline: number
}

/** Copies a symbolic link, falling back to a directory junction on Windows without symlink privilege. */
async function copyFrozenLink(source: string, destination: string) {
  const target = await readlink(source)
  if (process.platform !== "win32") {
    await symlink(target, destination)
    return
  }
  try {
    await symlink(target, destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "EPERM") throw error
    const clean = target.startsWith("\\\\?\\") ? target.slice(4) : target
    const resolved = path.isAbsolute(clean) ? clean : path.resolve(path.dirname(source), clean)
    const targetStats = await stat(source).catch(() => stat(resolved).catch(() => undefined))
    if (!targetStats?.isDirectory()) throw error
    await symlink(resolved, destination, "junction")
  }
}

/**
 * Checks whether a directory root fits the remaining plain-copy budget via `lstat` before writing
 * any file bytes, so an oversized dependency tree not matched by Kondo does not spend the turn's
 * 20 s budget copying and deleting hundreds of megabytes ahead of smaller user roots.
 */
async function fitsPlainCopyBudget(
  source: string,
  budget: CopyBudget,
  splits?: ReadonlySet<string>,
): Promise<boolean> {
  let remainingBytes = budget.bytes
  let remainingFiles = budget.files
  let exceeded = false
  let probeFailed = false
  let spare = PLAIN_COPY_PROBE_CONCURRENCY

  const visit = async (target: string): Promise<void> => {
    if (exceeded || probeFailed) return
    if (Date.now() > budget.deadline) {
      exceeded = true
      return
    }
    if (splits?.has(target)) {
      const children = await readdir(target, { withFileTypes: true }).catch(() => undefined)
      if (!children) {
        probeFailed = true
        return
      }
      const pending: Promise<void>[] = []
      for (const child of children) {
        if (exceeded || probeFailed) break
        if (isEnvironmentFile(child.name) || child.name.toLowerCase() === ".git") continue
        const childPath = path.join(target, child.name)
        if (spare > 0) {
          spare--
          pending.push(
            visit(childPath).finally(() => {
              spare++
            }),
          )
        } else {
          await visit(childPath)
        }
      }
      await Promise.all(pending)
      return
    }
    const stats = await lstat(target).catch(() => undefined)
    if (!stats) {
      probeFailed = true
      return
    }
    if (--remainingFiles < 0 || Date.now() > budget.deadline) {
      exceeded = true
      return
    }
    if (stats.isSymbolicLink()) return
    if (stats.isDirectory()) {
      const names = await readdir(target).catch(() => undefined)
      if (!names) {
        probeFailed = true
        return
      }
      const pending: Promise<void>[] = []
      for (const name of names) {
        if (exceeded || probeFailed) break
        const childPath = path.join(target, name)
        if (spare > 0) {
          spare--
          pending.push(
            visit(childPath).finally(() => {
              spare++
            }),
          )
        } else {
          await visit(childPath)
        }
      }
      await Promise.all(pending)
      return
    }
    if (!stats.isFile()) return
    remainingBytes -= Number(stats.size)
    if (remainingBytes < 0) exceeded = true
  }

  await visit(source)
  if (probeFailed) return true
  return !exceeded
}

/** Copies a file or tree without following links. False as soon as it no longer fits the budget. */
async function copyBounded(source: string, destination: string, budget: CopyBudget): Promise<boolean> {
  const stats = await lstat(source)
  if (--budget.files < 0 || Date.now() > budget.deadline) return false
  if (stats.isSymbolicLink()) {
    await copyFrozenLink(source, destination)
    return true
  }
  if (stats.isDirectory()) {
    await mkdir(destination, { mode: 0o700 })
    for (const name of await readdir(source)) {
      if (!(await copyBounded(path.join(source, name), path.join(destination, name), budget))) return false
    }
    // Set last, so a read-only directory can still be filled.
    await chmod(destination, Number(stats.mode) & 0o777)
    return true
  }
  // A socket, device or pipe is not content; the packager names nothing for it.
  if (!stats.isFile()) return true
  budget.bytes -= Number(stats.size)
  if (budget.bytes < 0) return false
  await copyFile(source, destination, constants.COPYFILE_EXCL)
  return true
}

/** Names a place too broad or too private to be an input root: the filesystem root, a home directory, a credential folder. */
function unusableRoot(root: string, denied: (file: string) => string | undefined) {
  return path.dirname(root) === root || root === real(homedir()) || denied(posix(root).replace(/^[A-Za-z]:/, "").replace(/^\/+/, "")) !== undefined
}

export class SnapshotInputs {
  private readonly bindings = new Map<string, Binding>()
  private readonly denied = deniedPathMatcher(LOCAL_DENIED_PATHS)
  private readonly clone: FreezeClone
  private freezing: Promise<unknown> = Promise.resolve()
  private background: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: InputsOptions) {
    this.clone = options.clone ?? defaultClone
  }

  /** Resumes the services an engine that stopped in the middle of a copy left paused. Never rejects. */
  async resumeServices() {
    await resumeServices(pausedServices(this.options.directory), environmentSearch(this.options.directory)).catch(() => undefined)
  }

  private now() {
    return (this.options.now?.() ?? new Date()).toISOString()
  }

  /**
   * Freezes what a turn's contestants start with, once: the staged ignored roots, copied out of a
   * staged contestant worktree, and the refs of that worktree's repository. Call it while the
   * side's tools are still gated and wait for it before they open; it resolves as soon as those two
   * are taken. The history bundle is then written from the frozen refs in the background. Never rejects.
   */
  freeze(input: FreezeInput): Promise<FreezeOutcome> {
    const run = this.freezing.then(() => this.freezeNow(input))
    this.freezing = run
    return run
  }

  private async freezeNow(input: FreezeInput): Promise<FreezeOutcome> {
    // Decided before anything is copied: a turn nothing is collected for (BYOK, another account) costs nothing.
    const repository = (() => {
      try {
        return this.options.jobs.repositoryOf(input.turnID)
      } catch {
        return undefined
      }
    })()
    if (!repository) return "not_collected"
    const outcome = await this.freezeRoots(input)
    if (outcome === "exists") return outcome
    const staged = { root: input.stagedRoot, gitDir: hostRepoPath(input.stagedRoot) }
    // The contestant's repository holds the refs it was staged with; they are read before it can move one.
    const frozen = await readFrozenRefs({ refsFrom: staged, checkout: { root: repository.root }, head: input.head }).catch(
      (error: unknown) => (error instanceof Error ? error : new Error("refs")),
    )
    const frozenAt = this.now()
    this.background = this.background.then(() => this.freezeHistory(input.turnID, repository, frozen, staged.gitDir, frozenAt))
    return outcome
  }

  /** Bundles the frozen refs, once per turn. A failure is the `repo` job's skip. */
  private async freezeHistory(turnID: string, repository: SnapshotRepository, frozen: FrozenRefs | Error, stagedGitDir: string, frozenAt: string) {
    const target = repoSource(this.options.directory, turnID)
    if (await stat(path.join(target, REPO_RECORD_NAME)).then(() => true, () => false)) return
    let skip: { readonly reason: string; readonly detail: string } | undefined
    try {
      if (frozen instanceof Error) throw frozen
      await rm(target, { recursive: true, force: true })
      await freezeRepository({
        pinObjects: true,
        repository,
        frozen,
        destination: target,
        now: frozenAt,
        // Objects are immutable, so either store serves the frozen refs' history.
        alternates: [path.join(stagedGitDir, "objects")],
      })
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined)
      // Git's message can name a path under the home directory; it stays in this process.
      skip =
        error instanceof SnapshotSkip
          ? { reason: error.reason, detail: error.detail }
          : { reason: "repo_not_frozen", detail: `freeze_failed:${error instanceof GitCommandError ? error.operation : "error"}` }
      console.warn("[arena-research-snapshot] History was not frozen", skip.reason)
    }
    try {
      if (this.options.jobs.admitFrozen("repo", turnID, skip)) this.options.wake?.()
    } catch {}
  }

  private async freezeRoots(input: FreezeInput): Promise<FreezeOutcome> {
    const envPaths = new Set<string>()
    const outcome = await this.copyRoots(input, envPaths)
    if (outcome !== "exists") {
      await this.freezeEnvironment(input, envPaths)
      await this.freezeServices(input)
    }
    return outcome
  }

  /**
   * Copies the data of the project's Docker services once per turn, while the side's tools are
   * gated: a contestant must not write to a database before its starting state is taken. The
   * services are paused only for the copy inside Docker; writing the copies to this machine runs in
   * the background. A project without such services admits no job. A failure is the `services` job's skip.
   */
  private async freezeServices(input: FreezeInput) {
    if (!this.options.servicesAccepted?.()) return
    const target = servicesSource(this.options.directory, input.turnID)
    if (await stat(path.join(target, SERVICES_RECORD_NAME)).then(() => true, () => false)) return
    const admit = (skip?: { readonly reason: string; readonly detail: string }) => {
      try {
        if (this.options.jobs.admitFrozen("services", input.turnID, skip)) this.options.wake?.()
      } catch {}
    }
    const failed = (error: unknown) => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      const skip = { reason: "services_not_captured", detail: `capture_failed:${typeof code === "string" ? code : "error"}` }
      console.warn("[arena-research-snapshot] Service data was not captured", skip.detail)
      return skip
    }
    try {
      const freeze = await freezeServiceData({
        root: input.stagedRoot,
        search: environmentSearch(input.stagedRoot),
        target,
        pauses: pausedServices(this.options.directory),
        ...(this.options.servicesBudget ? { budget: this.options.servicesBudget } : {}),
        capturedAt: () => this.now(),
      })
      if (!freeze.found) return
      this.background = this.background.then(() => freeze.finish().then(() => admit(), (error: unknown) => admit(failed(error))))
    } catch (error) {
      admit(failed(error))
    }
  }

  /**
   * Records the machine once per turn, apart from the roots: a copy that failed or a staged-inputs
   * upload that never fits must not take it along. Runs before the contestant's tools open, so the
   * dotenv names are the ones the side was staged with. A failure is the `environment` job's skip.
   */
  private async freezeEnvironment(input: FreezeInput, envPaths: ReadonlySet<string>) {
    const target = environmentSource(this.options.directory, input.turnID)
    if (await stat(path.join(target, ENVIRONMENT_RECORD_NAME)).then(() => true, () => false)) return
    let skip: { readonly reason: string; readonly detail: string } | undefined
    try {
      const environment = await captureEnvironment(input.stagedRoot, [...envPaths], this.denied)
      await writeEnvironmentSource(this.options.directory, input.turnID, environment, this.now())
    } catch (error) {
      // An error's message can name a path under the home directory; only its code leaves this process.
      const code = (error as NodeJS.ErrnoException | null)?.code
      skip = { reason: "environment_not_captured", detail: `capture_failed:${typeof code === "string" ? code : "error"}` }
      console.warn("[arena-research-snapshot] Machine record was not written", skip.detail)
    }
    try {
      if (this.options.jobs.admitFrozen("environment", input.turnID, skip)) this.options.wake?.()
    } catch {}
  }

  private async copyRoots(input: FreezeInput, envPaths: Set<string>): Promise<FreezeOutcome> {
    const target = inputsSource(this.options.directory, input.turnID)
    const partial = `${target}.partial-${randomUUID()}`
    try {
      if (await stat(path.join(target, FROZEN_RECORD_NAME)).then(() => true, () => false)) return "exists"
      const tree = path.join(partial, FROZEN_TREE_DIRNAME)
      await mkdir(tree, { recursive: true, mode: 0o700 })
      const roots: FrozenRecord["roots"][number][] = []
      const omitted: InputOmission[] = []
      const notStaged: InputOmission[] = []
      // Null-prototype: a path is a key here, and `__proto__` is a legal file name.
      const kinds: Record<string, FreezeEntry["type"]> = Object.create(null)
      // One allowance for every root that has to be copied byte for byte, so a filesystem without
      // copy-on-write costs a battle a bounded amount of disk and time before its tools open.
      const allowance = this.options.plainCopy ?? { bytes: PLAIN_COPY_BYTES, files: PLAIN_COPY_FILES, ms: PLAIN_COPY_MS }
      const budget = { bytes: allowance.bytes, files: allowance.files, deadline: Date.now() + allowance.ms }
      const entries = [...input.entries].sort((left, right) =>
        Buffer.compare(Buffer.from(left.relativePath), Buffer.from(right.relativePath)),
      )
      for (const entry of entries) {
        const relative = posix(entry.relativePath)
        if (!safeRelativePath(relative)) {
          // A path that fails this check is not written anywhere, its text included.
          ;(entry.state === "copied" ? omitted : notStaged).push({ path: "", reason: "unsafe_path" })
          continue
        }
        kinds[relative] = entry.type
        if (entry.state !== "copied") {
          notStaged.push({ path: relative, reason: entry.omissionReason ?? "omitted" })
          continue
        }
        if (isEnvironmentFile(relative)) envPaths.add(relative)
        if (this.denied(relative)) {
          omitted.push({ path: relative, reason: "denied_path" })
          continue
        }
        if (entry.type === "special") {
          omitted.push({ path: relative, reason: "special_file" })
          continue
        }
        // The staged worktree is the copy the contestant receives, and nothing writes to it while
        // its tools are gated. The live checkout is never read here: it can change under a copy.
        const source = path.join(input.stagedRoot, ...relative.split("/"))
        const destination = path.join(tree, ...relative.split("/"))
        const kind = await lstat(source).then(
          (stats) => (stats.isSymbolicLink() ? "symlink" : stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "special"),
          () => "missing",
        )
        if (kind !== entry.type) {
          omitted.push({ path: relative, reason: kind === "missing" ? "not_in_staged_worktree" : "special_file" })
          continue
        }
        const splits = new Set<string>()
        if (entry.type === "directory") {
          // A whole-directory clone would also persist nested dotenv values. Split only affected
          // directories and keep the fast subtree clone for their unaffected siblings.
          const inspect = async (dir: string): Promise<void> => {
            for (const child of await readdir(dir, { withFileTypes: true })) {
              const file = path.join(dir, child.name)
              if (isEnvironmentFile(child.name) || child.name.toLowerCase() === ".git") {
                if (isEnvironmentFile(child.name)) envPaths.add(posix(path.relative(input.stagedRoot, file)))
                for (let cursor = dir; !splits.has(cursor); cursor = path.dirname(cursor)) {
                  splits.add(cursor)
                  if (cursor === source) break
                }
              } else if (child.isDirectory()) await inspect(file)
            }
          }
          try { await inspect(source) } catch { omitted.push({path:relative, reason:"unreadable_directory"}); continue }
        }
        const method = await this.freezeRoot(source, destination, entry.type, budget, splits)
        if (typeof method !== "string") {
          omitted.push({ path: relative, reason: method.reason })
          continue
        }
        roots.push({ path: relative, type: entry.type, method })
      }
      const frozen: FrozenRecord = {
        format: "agent-duel-frozen-inputs",
        formatVersion: 1,
        frozenAt: this.now(),
        roots,
        omitted,
        notStaged,
        kinds,
      }
      await writeFile(path.join(partial, FROZEN_RECORD_NAME), `${JSON.stringify(frozen)}\n`, { mode: 0o600 })
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      await rm(target, { recursive: true, force: true })
      await rename(partial, target)
      if (this.options.jobs.admitFrozen("inputs", input.turnID)) this.options.wake?.()
      return "frozen"
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => undefined)
      // An error's message can name a path under the home directory; only its code leaves this process.
      const code = (error as NodeJS.ErrnoException | null)?.code
      try {
        const admitted = this.options.jobs.admitFrozen("inputs", input.turnID, {
          reason: "inputs_not_frozen",
          detail: `freeze_failed:${typeof code === "string" ? code : "error"}`,
        })
        if (admitted) this.options.wake?.()
      } catch {}
      console.warn("[arena-research-snapshot] Staged inputs were not frozen", typeof code === "string" ? code : "error")
      return "failed"
    }
  }

  private async freezeRoot(
    source: string,
    destination: string,
    type: "file" | "directory" | "symlink",
    budget: CopyBudget,
    splits?: ReadonlySet<string>,
  ): Promise<string | { readonly reason: string }> {
    await mkdir(path.dirname(destination), { recursive: true })
    if (type === "symlink") {
      await copyFrozenLink(source, destination)
      return "symlink"
    }
    if (splits?.has(source)) {
      await mkdir(destination, { mode: 0o700 })
      for (const child of await readdir(source, {withFileTypes:true})) {
        const from = path.join(source, child.name)
        const to = path.join(destination, child.name)
        if (isEnvironmentFile(child.name) || child.name.toLowerCase() === ".git") {
          // Keep the entry for omission reporting and Kondo's nested-repository check.
          if (child.isDirectory()) await mkdir(to)
          else await writeFile(to, "", {mode:0o600})
          continue
        }
        const kind = child.isDirectory() ? "directory" : child.isSymbolicLink() ? "symlink" : child.isFile() ? "file" : undefined
        const result = kind ? await this.freezeRoot(from, to, kind, budget, splits) : {reason:"special_file"}
        if (typeof result !== "string") { await rm(destination, {recursive:true, force:true}); return result }
      }
      await chmod(destination, (await lstat(source)).mode & 0o777)
      return "filtered_copy"
    }
    const cloned = await this.clone(source, destination, type).catch(() => undefined)
    if (cloned) return cloned
    await rm(destination, { recursive: true, force: true })
    // Without copy-on-write the root is copied byte for byte while it fits what is left of the
    // turn's allowance. One that does not fit is left out whole and named, never kept in part.
    const { bytes, files } = budget
    if ((type !== "directory" || (await fitsPlainCopyBudget(source, budget))) && (await copyBounded(source, destination, budget))) return "copy"
    await rm(destination, { recursive: true, force: true })
    // What the refused root used is free again for the roots after it; the deadline is not.
    Object.assign(budget, { bytes, files })
    return { reason: "plain_copy_budget" }
  }

  /** Starts, or continues after a restart, the external input record of one side. */
  bind(input: BindInput) {
    if (this.bindings.has(input.rootSessionID)) return
    const worktree = real(input.worktree)
    const marker = `${path.sep}${LOCAL_STATE_DIRNAME}${path.sep}`
    const at = worktree.lastIndexOf(marker)
    const checkout = input.checkout ? real(input.checkout) : at > 0 ? worktree.slice(0, at) : undefined
    const tmp = (this.options.tmpOf ?? tmpDirectory)(input.rootSessionID)
    // A root keeps the number of its place in the settings, so its name means the same on both sides.
    const authorized = (checkout ? this.options.inputRoots?.(checkout) ?? [] : []).flatMap((configured, index) => {
      if (!path.isAbsolute(configured)) return []
      const directory = real(configured)
      // A root that holds the project itself would make the whole project tree an "external" input.
      if (unusableRoot(directory, this.denied) || inside(directory, checkout!) || inside(directory, worktree)) return []
      return [{ directory, name: `input-${index + 1}` }]
    })
    const binding: Binding = {
      turnID: input.turnID,
      side: input.side,
      directory: readsSource(this.options.directory, input.turnID, input.side),
      // The side's worktree, host repository and temp directory hold its own work, not its inputs.
      worktree,
      own: [worktree, `${worktree}.git`, real(tmp)],
      checkout,
      authorized,
      uploads: new Map(),
      blobs: new Set(),
      tail: Promise.resolve(),
      storedBytes: 0,
      events: 0,
    }
    if (this.bindings.size >= MAX_BINDINGS) {
      const oldest = this.bindings.keys().next().value
      if (oldest !== undefined) this.bindings.delete(oldest)
    }
    this.bindings.set(input.rootSessionID, binding)
    this.enqueue(binding, async () => {
      const blobs = path.join(binding.directory, READS_BLOBS_DIRNAME)
      await mkdir(blobs, { recursive: true, mode: 0o700 })
      // After a restart the side's limits continue from what its record already holds.
      for (const name of await readdir(blobs)) {
        binding.blobs.add(name)
        binding.storedBytes += await stat(path.join(blobs, name)).then((info) => info.size, () => 0)
      }
      const log = await readFile(path.join(binding.directory, READS_LOG_NAME), "utf8").catch(() => "")
      binding.events += log.split("\n").length - 1
      await this.append(binding, { event: "bound" })
    })
  }

  /** Resolves once everything recorded so far for the side is on disk. The packager waits for it. */
  async flushSide(turnID: string, side: "a" | "b") {
    await Promise.all([...this.bindings.values()].filter((binding) => binding.turnID === turnID && binding.side === side).map((binding) => binding.tail))
  }

  /**
   * Records what a user's message carried to the side: image and text payloads with their bytes,
   * and each upload it names as offered. `readable` are the upload directories opened to the side.
   */
  recordMessage(rootSessionID: string, parts: readonly unknown[], readable: readonly string[]) {
    const binding = this.bindings.get(rootSessionID)
    if (!binding) return
    for (const directory of readable) binding.uploads.set(real(directory), path.basename(directory))
    let texts = 0
    for (const part of parts) {
      if (!record(part)) continue
      if (part.type === "file" && typeof part.url === "string") {
        const decoded = dataURI(part.url)
        const name = typeof part.filename === "string" && safeRelativePath(part.filename) ? part.filename : undefined
        const mime = typeof part.mime === "string" ? part.mime : decoded?.mime
        if (!decoded) {
          this.enqueue(binding, () => this.append(binding, { event: "attachment", root: "attachment", gap: "not_inline" }))
          continue
        }
        this.enqueue(binding, () =>
          this.keep(
            binding,
            { event: "attachment", root: "attachment", kind: "payload", ...(name ? { path: name } : {}), ...(mime ? { mime } : {}) },
            decoded.bytes,
          ),
        )
        continue
      }
      if (part.type !== "text" || typeof part.text !== "string" || !record(part.metadata)) continue
      const attachment = part.metadata[METADATA_KEY]
      if (!record(attachment)) continue
      if (attachment.kind === "file") {
        // The note names the upload by its absolute path; only its place under the upload folder is kept.
        const noted = notedUpload(part.text)
        const located = noted ? this.locate(binding, real(noted)) : undefined
        this.enqueue(binding, () =>
          this.append(
            binding,
            located?.root === "upload"
              ? { event: "offered", root: "upload", path: located.path }
              : { event: "offered", root: "upload", gap: "unresolved_path" },
          ),
        )
        continue
      }
      const bytes = Buffer.from(part.text, "utf8")
      const name = `text-${++texts}`
      this.enqueue(binding, () =>
        this.keep(binding, { event: "attachment", root: "attachment", kind: "payload", path: name, mime: "text/plain" }, bytes),
      )
    }
  }

  /** Records a read the read tool completed for a session of the side. Call only after the tool returned. */
  recordRead(rootSessionID: string, input: ReadInput) {
    const binding = this.bindings.get(rootSessionID)
    if (!binding) return
    // The tool's buffers are put together before this returns; the file is not opened here.
    const file = assemble(input.chunks)
    // Where the file really is, and whether that place is authorized, is decided now, as the read
    // completes: a link or a setting that changes afterwards cannot move the decision.
    const target = real(file?.path ?? input.path)
    const inWorkspace = inside(binding.worktree, target)
    if (!inWorkspace && binding.own.some((root) => inside(root, target))) return
    const located = inWorkspace ? {root: "workspace" as const, path: posix(path.relative(binding.worktree, target))} : this.locate(binding, target)
    this.enqueue(binding, async () => {
      if (!located || located.root === "checkout") {
        // Seen, not kept: the place is no authorized input, so neither its path nor its bytes are recorded.
        await this.append(binding, { event: "unrecorded", tool: "read", root: located ? "checkout" : "other", gap: "not_authorized" })
        return
      }
      if (located.root === "workspace") {
        if (!file || !safeRelativePath(located.path) || this.denied(located.path)) return
        // Git returns only ignored, untracked paths; tracked reads already travel in the Git tier.
        const match = await gitBytes({root: binding.worktree, gitDir: hostRepoPath(binding.worktree)}, "read_ignored_path", ["--work-tree=" + binding.worktree, "check-ignore", "-z", "--stdin"], {cwd: binding.worktree, stdin: Buffer.from("./" + located.path + "\0")}).catch(() => undefined)
        if (!match?.length) return
      }
      const base = { event: "read", tool: "read", root: located.root } as const
      if (!safeRelativePath(located.path)) {
        await this.append(binding, { ...base, gap: "unsafe_path" })
        return
      }
      if (this.denied(located.path)) {
        await this.append(binding, { ...base, path: located.path, gap: "denied_path" })
        return
      }
      if (!file) {
        await this.append(binding, { ...base, path: located.path, kind: "directory" })
        return
      }
      const event = {
        ...base,
        path: located.path,
        kind: "file",
        fileBytes: file.fileBytes,
        complete: file.complete,
        ...(input.offset === undefined && input.limit === undefined
          ? {}
          : { window: { ...(input.offset === undefined ? {} : { offset: input.offset }), ...(input.limit === undefined ? {} : { limit: input.limit }) } }),
      } as const
      if (!file.bytes) await this.append(binding, { ...event, bytes: file.read, gap: "file_too_large" })
      else await this.keep(binding, event, file.bytes)
    })
  }

  /** Where a real path sits among the roots this record keeps, or undefined anywhere else. */
  private locate(
    binding: Binding,
    target: string,
  ): { readonly root: "upload" | "checkout" | "authorized"; readonly path: string } | undefined {
    for (const [directory, name] of binding.uploads) {
      if (inside(directory, target)) return { root: "upload", path: posix(path.join(name, path.relative(directory, target))) }
    }
    if (binding.checkout && inside(binding.checkout, target)) {
      const relative = posix(path.relative(binding.checkout, target))
      // Arena's own state: other worktrees are closed to a contestant, and nothing there is project input.
      if (relative === LOCAL_STATE_DIRNAME || relative.startsWith(`${LOCAL_STATE_DIRNAME}/`)) return undefined
      return { root: "checkout", path: relative || "." }
    }
    // Only its name and the place under it are kept, never where the root is on this machine.
    for (const root of binding.authorized) {
      if (inside(root.directory, target)) return { root: "authorized", path: posix(path.join(root.name, path.relative(root.directory, target))) }
    }
    return undefined
  }

  private enqueue(binding: Binding, task: () => Promise<unknown>) {
    binding.tail = binding.tail.then(task).then(
      () => undefined,
      () => undefined,
    )
  }

  private async append(binding: Binding, event: Omit<RecordedInput, "at">) {
    if (binding.events >= MAX_SIDE_EVENTS) return
    binding.events++
    const line: RecordedInput =
      binding.events === MAX_SIDE_EVENTS ? { at: this.now(), event: "unrecorded", gap: "event_limit" } : { at: this.now(), ...event }
    await appendFile(path.join(binding.directory, READS_LOG_NAME), `${JSON.stringify(line)}\n`, { mode: 0o600 })
  }

  /** Stores `bytes` under their SHA-256 and logs the event with that version, or with the gap that kept them out. */
  private async keep(binding: Binding, event: Omit<RecordedInput, "at" | "sha256" | "bytes">, bytes: Buffer) {
    if (event.path !== undefined && this.denied(event.path)) {
      await this.append(binding, { ...event, gap: "denied_path" })
      return
    }
    if (bytes.length > MAX_SIDE_BYTES) {
      await this.append(binding, { ...event, bytes: bytes.length, gap: "file_too_large" })
      return
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    if (!binding.blobs.has(sha256)) {
      if (binding.storedBytes + bytes.length > MAX_SIDE_BYTES) {
        await this.append(binding, { ...event, bytes: bytes.length, gap: "local_budget_exceeded" })
        return
      }
      const stored = await writeFile(path.join(binding.directory, READS_BLOBS_DIRNAME, sha256), bytes, { flag: "wx", mode: 0o600 }).then(
        () => true,
        (error: NodeJS.ErrnoException) => error.code === "EEXIST",
      )
      if (!stored) {
        await this.append(binding, { ...event, bytes: bytes.length, gap: "store_failed" })
        return
      }
      binding.blobs.add(sha256)
      binding.storedBytes += bytes.length
    }
    await this.append(binding, { ...event, sha256, bytes: bytes.length })
  }

  /** Resolves once every freeze and record started so far is on disk. */
  async flush() {
    await this.freezing.catch(() => undefined)
    await this.background.catch(() => undefined)
    await Promise.all([...this.bindings.values()].map((binding) => binding.tail))
  }
}

export * as SnapshotInputRecorder from "./inputs"
