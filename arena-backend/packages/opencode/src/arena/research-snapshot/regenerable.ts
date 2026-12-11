import { createHash } from "node:crypto"
import { lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isUtf8 } from "./archive"
import { entryKind, objectFormatOf, ObjectReader, parseTree, type SnapshotRepository } from "./git-objects"

/**
 * Decides which frozen ignored roots a staged-inputs archive may leave out because they are
 * dependency or build directories. This is a storage decision about the archive only: nothing here
 * writes to, cleans or deletes a checkout, a contestant worktree or the frozen copy.
 *
 * Only Kondo identifies. For every directory above a candidate, the engine builds one shallow probe
 * in its scratch space: the directory's own entries by name, a regular file as an empty file, a
 * directory as an empty directory, a link as a link that leads nowhere. The `agent-duel-kondo`
 * helper runs upstream `kondo-lib`'s scan on each probe once, so Kondo sees every marker of the
 * directory together, its directory markers included, and picks the project type itself. A
 * candidate is left out only when its path is exactly one of the artifact directories of the
 * project Kondo picked for the nearest such directory. Every directory above a candidate is asked,
 * so a project nested in another project is found although Kondo's own scan stops at the outer one.
 *
 * The entries come from the turn's starting environment: the pinned base tree's listings and the
 * freeze's record of ignored roots. The live checkout is never read, no link is followed, and
 * nothing below a candidate is listed for a probe. Around Kondo's answer sit guards that can only
 * keep more: a directory with an entry of unknown kind, recovery data a cleanup tool would drop, a
 * root the base tree also holds, a root with a Git directory in it, and a root whose inventory does
 * not finish are kept. Any failure keeps every root.
 */

export const REGENERABLE_OMISSION_REASON = "regenerable_kondo"
export const KONDO_SOURCE = "https://github.com/tbillington/kondo"
const KONDO_TOOL = "agent-duel-kondo"
const KONDO_PROTOCOL = 1

const DETECTOR_TIMEOUT_MS = 10_000
const DETECTOR_OUTPUT_BYTES = 8 * 1024 * 1024
const MAX_DIRECTORIES = 2_048
const MAX_DIRECTORY_ENTRIES = 20_000
const MAX_PROBE_ENTRIES = 200_000
const MAX_INVENTORY_ENTRIES = 2_000_000
const INVENTORY_MS = 60_000
const MAX_LISTED = 5_000
const MAX_LOCKFILES = 32
/** Where a probe's links point: a name no probe holds, so a link is seen and never followed. */
const NOWHERE = ".agent-duel-kondo-nowhere/unfollowed"

/**
 * Directories that hold a user's recovery data although Kondo calls them artifacts: Jupyter's
 * checkpoints, Unreal's `Saved` (autosaves and backups) and Unity's memory captures. Nothing
 * rebuilds them, so they stay in the archive whatever the detector says. This list only ever keeps
 * content; it identifies nothing.
 */
const RECOVERY_DATA = new Set([".ipynb_checkpoints", "saved", "memorycaptures"])
/** Recovery data that keeps a root when it sits anywhere inside it. */
const NESTED_RECOVERY_DATA = ".ipynb_checkpoints"

/**
 * Names that look like a lockfile. Evidence for the record only: it never decides whether a root is
 * left out, it says whether the capture holds something that may pin what a regeneration fetches.
 */
const LOCKFILE = /(?:^|[._-])lock(?:file)?(?:[._-]|$)|\.lockb$|\.resolved$|^go\.sum$/i

/** What a reader must know before treating an omitted root as recoverable. */
export const REGENERABLE_LIMITATIONS = [
  "identification_only: Kondo named these directories from the project directory's entries and the directory's path; nothing was regenerated or compared with the omitted content",
  "project_type: the type is the one Kondo picked for a probe holding the directory's entry names; where a directory holds markers of several project types, Kondo picks by the order it lists them in",
  "toolchain: the package managers, compilers, registries and their versions that produced the omitted content are not captured",
  "local_changes: edits made inside an omitted directory after it was generated are not captured; the inventory digest covers paths, modes, sizes and link targets, not file contents",
  "contestants: both contestants started with the omitted directories; this archive and the base tree alone do not rebuild that starting state",
  "project_files: `ignoredEntries` counts the project directory's ignored entries; such a file is in the capture only when this archive lists it",
  "exact_reproduction: `unverified` means the capture holds a lockfile-like file in or above the project, listed under `lockfiles`; whether it pins the omitted directory was not checked and nothing was regenerated from it. `unavailable` means the capture holds none",
] as const

export type ProbeKind = "file" | "directory" | "symlink"

/** One directory of the starting environment, as far as a probe shows it: its own entries, no deeper. */
export interface ProbeDirectory {
  /** The directory's path in the project; empty for the root. */
  readonly id: string
  readonly entries: readonly { readonly name: string; readonly kind: ProbeKind }[]
}

export interface KondoProject {
  readonly projectType: string
  /** Relative to the project directory, `/`-separated, as Kondo names them. */
  readonly artifactDirs: readonly string[]
}

export interface KondoAnswer {
  readonly tool: string
  readonly toolVersion: string
  readonly protocol: number
  readonly kondoLib: string
  readonly binarySha256?: string
  /** By directory id: the project Kondo picked for it. A directory Kondo sees no project in is absent. */
  readonly projects: ReadonlyMap<string, KondoProject>
  /** Directories no probe could be built for. Nothing is known about them. */
  readonly unprobed: ReadonlySet<string>
}

/** Asks Kondo about each directory once. `scratch` is a directory the detector may fill and need not empty. */
export type KondoDetector = (input: { readonly directories: readonly ProbeDirectory[]; readonly scratch: string }) => Promise<KondoAnswer>

/** A failure whose code is safe to record: it never carries a path or a message. */
export class RegenerableFailure extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = "RegenerableFailure"
  }
}

export type EvidenceSource = "base_tree" | "staged_inputs" | "not_captured"

export interface RegenerableOmission {
  readonly path: string
  readonly reason: typeof REGENERABLE_OMISSION_REASON
  readonly project: {
    /** `.` for the repository root. */
    readonly path: string
    /** The project type Kondo picked for the directory. */
    readonly type: string
    /** The candidate's path below the project, one of `artifactDirs`. */
    readonly artifactDir: string
    /** Every artifact directory Kondo names for that project. */
    readonly artifactDirs: readonly string[]
    /** How many entries the probe of the directory held, and how many of them are ignored. */
    readonly probedEntries: number
    readonly ignoredEntries: number
  }
  /** What was left out, measured on the frozen copy. No file content was read. */
  readonly inventory: {
    readonly entries: number
    readonly files: number
    readonly directories: number
    readonly symlinks: number
    readonly special: number
    readonly bytes: number
    /** SHA-256 over `<d|f|l|s> <mode> <path>\0<size, or SHA-256 of the link target>\n`, depth first in byte order of names. */
    readonly metadataDigest: string
  }
  readonly restoration: {
    /** Always false: identifying a directory is not regenerating it. */
    readonly verified: false
    /** Lockfile-like names in the project directory and above it, nearest first. */
    readonly lockfiles: readonly { readonly path: string; readonly source: EvidenceSource }[]
    readonly exactReproduction: "unverified" | "unavailable"
  }
}

export interface RegenerableReport {
  readonly classifier: "kondo"
  /** `failed`: nothing was classified and every root was kept. */
  readonly status: "classified" | "no_candidates" | "failed"
  readonly failure?: string
  readonly detector?: {
    readonly tool: string
    readonly toolVersion: string
    readonly protocol: number
    readonly kondoLib: string
    readonly source: typeof KONDO_SOURCE
    readonly binarySha256?: string
    readonly options: { readonly followSymlinks: false; readonly sameFileSystem: true }
    readonly directoriesProbed: number
    readonly projectsRecognized: number
  }
  /** The frozen directory roots that were put to the classifier. */
  readonly candidates: number
  readonly omitted: readonly RegenerableOmission[]
  readonly omittedTotal: number
  readonly omittedBytes: number
  readonly omittedEntries: number
  /** Candidates that stayed in the archive, and why. */
  readonly kept: readonly { readonly path: string; readonly reason: string }[]
  readonly keptTotal: number
  readonly keptByReason: Readonly<Record<string, number>>
  readonly limitations: readonly string[]
}

export interface IgnoredPath {
  readonly path: string
  /** `special` and `unknown` make the directory that holds the path one nothing is decided for. */
  readonly type: "file" | "directory" | "symlink" | "special" | "unknown"
}

export interface RegenerableInput {
  /** Where the pinned base tree's objects are. Only tree objects are read. */
  readonly repository: SnapshotRepository
  readonly baseTree: string
  /** The frozen copy's `ignored` directory. */
  readonly frozen: string
  /** Frozen directory roots that are safe and not denied, `/`-separated. */
  readonly candidates: readonly string[]
  /** Every ignored path the freeze knew, candidates included. */
  readonly ignored: readonly IgnoredPath[]
  readonly denied: (file: string) => string | undefined
  /** A directory this run may create and removes again. */
  readonly scratch: string
  readonly detector?: KondoDetector | undefined
  readonly inventory?: { readonly entries: number; readonly ms: number } | undefined
}

function byBytes(left: string, right: string) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

/** Where a build of this checkout or of the desktop app puts the helper. */
export function kondoBinaryPath() {
  const name = process.platform === "win32" ? `${KONDO_TOOL}.exe` : KONDO_TOOL
  // A source run finds the helper `build:kondo-detector` built in the checkout. The compiled engine
  // finds the one shipped and signed beside it; a path under `$bunfs` is not on disk.
  if (Bun.main.endsWith(".ts")) return fileURLToPath(new URL(`../../../../kondo-detector/target/release/${name}`, import.meta.url))
  return path.join(path.dirname(process.execPath), name)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A relative, `/`-separated path with no empty, `.` or `..` part. */
function plainRelative(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\")) return false
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
}

/** A name one probe entry can carry on any file system the engine runs on. */
function probeName(name: string) {
  return name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\") && !name.includes("\0") && Buffer.byteLength(name) <= 255
}

/** Builds one probe. False when the file system cannot hold the directory's entries as they are. */
async function buildProbe(probe: string, directory: ProbeDirectory) {
  try {
    await mkdir(probe, { mode: 0o700 })
    for (const entry of directory.entries) {
      if (!probeName(entry.name)) return false
      const target = path.join(probe, entry.name)
      // Each call fails on a name already there, as two names that differ only by case are on macOS.
      if (entry.kind === "file") await writeFile(target, "", { flag: "wx", mode: 0o600 })
      else if (entry.kind === "directory") await mkdir(target, { mode: 0o700 })
      else await symlink(NOWHERE, target)
    }
    return true
  } catch {
    return false
  }
}

/**
 * The detector that runs the `agent-duel-kondo` helper. It gives the helper one shallow probe per
 * directory, made of empty files, empty directories and links that lead nowhere: the helper never
 * sees a project, a file's content or a link it could follow.
 */
export function kondoDetector(binary: string = kondoBinaryPath()): KondoDetector {
  return async ({ directories, scratch }) => {
    const executable = await readFile(binary).catch(() => undefined)
    if (!executable) throw new RegenerableFailure("detector_unavailable")
    await mkdir(scratch, { recursive: true, mode: 0o700 })
    const probed: string[] = []
    const unprobed = new Set<string>()
    for (const directory of directories) {
      const probe = path.join(scratch, String(probed.length))
      if (await buildProbe(probe, directory)) probed.push(directory.id)
      else {
        unprobed.add(directory.id)
        await rm(probe, { recursive: true, force: true })
      }
    }
    let child: Bun.Subprocess<"ignore", "pipe", "ignore">
    try {
      child = Bun.spawn([binary, "detect", scratch], {
        cwd: scratch,
        // Nothing of the engine's environment reaches the helper.
        env: { LC_ALL: "C", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      })
    } catch {
      throw new RegenerableFailure("detector_unavailable")
    }
    let failure: string | undefined
    const stop = (code: string) => {
      failure ??= code
      child.kill("SIGKILL")
    }
    const timer = setTimeout(() => stop("detector_timeout"), DETECTOR_TIMEOUT_MS)
    let output = Buffer.alloc(0)
    try {
      // The helper prints at most one short line per probe, and the timeout ends one that does not stop.
      const [stdout, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited])
      output = Buffer.from(stdout)
      if (!failure && code !== 0) failure = "detector_failed"
    } catch {
      stop("detector_failed")
    } finally {
      clearTimeout(timer)
    }
    if (failure) throw new RegenerableFailure(failure)
    if (output.length > DETECTOR_OUTPUT_BYTES) throw new RegenerableFailure("detector_protocol")

    const lines = output
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line): unknown => {
        try {
          return JSON.parse(line)
        } catch {
          return undefined
        }
      })
    const header = lines[0]
    const footer = lines.at(-1)
    const invalid = () => new RegenerableFailure("detector_protocol")
    if (!record(header) || !record(footer) || lines.length < 2) throw invalid()
    const { version, kondoLib } = header
    if (header.tool !== KONDO_TOOL || header.protocol !== KONDO_PROTOCOL) throw invalid()
    if (typeof version !== "string" || typeof kondoLib !== "string") throw invalid()
    // The helper must say it ran Kondo the way this module records it ran.
    if (header.followSymlinks !== false || header.sameFileSystem !== true) throw invalid()
    if (footer.done !== true || footer.probes !== probed.length) throw invalid()
    if (footer.errors !== 0) throw new RegenerableFailure("detector_scan_error")
    const projects = new Map<string, KondoProject>()
    for (const line of lines.slice(1, -1)) {
      if (!record(line)) throw invalid()
      const { probe, projectType, artifactDirs } = line
      if (typeof probe !== "string" || !/^(0|[1-9]\d*)$/.test(probe)) throw invalid()
      const id = probed[Number(probe)]
      if (id === undefined || projects.has(id)) throw invalid()
      if (typeof projectType !== "string" || !projectType || !Array.isArray(artifactDirs)) throw invalid()
      const named: unknown[] = artifactDirs
      if (!named.every(plainRelative)) throw invalid()
      projects.set(id, { projectType, artifactDirs: named })
    }
    return {
      tool: KONDO_TOOL,
      toolVersion: version,
      protocol: KONDO_PROTOCOL,
      kondoLib,
      binarySha256: createHash("sha256").update(executable).digest("hex"),
      projects,
      unprobed,
    }
  }
}

interface Listed {
  readonly kind: ProbeKind | "other"
  readonly source: EvidenceSource
}

/** Every directory above `file`, the repository root (`""`) first. */
function ancestors(file: string) {
  const parts = file.split("/")
  return parts.map((_, index) => parts.slice(0, index).join("/"))
}

function parentOf(file: string) {
  const at = file.lastIndexOf("/")
  return at < 0 ? "" : file.slice(0, at)
}

function baseName(file: string) {
  return file.slice(file.lastIndexOf("/") + 1)
}

function join(directory: string, name: string) {
  return directory ? `${directory}/${name}` : name
}

/**
 * Lists each directory as the base tree holds it, from the raw tree objects. A directory the tree
 * does not hold lists as empty. `unclear` names the directories with an entry no probe can show.
 */
async function listBaseTree(repository: SnapshotRepository, baseTree: string, directories: readonly string[]) {
  const format = objectFormatOf(baseTree)
  const reader = new ObjectReader(repository)
  const listings = new Map<string, Map<string, Listed>>()
  const trees = new Map<string, Map<string, string>>()
  const unclear = new Set<string>()
  try {
    // Parents first: a directory's tree is named by its parent's.
    for (const directory of [...directories].sort((left, right) => left.split("/").length - right.split("/").length || byBytes(left, right))) {
      const oid = directory === "" ? baseTree : trees.get(parentOf(directory))?.get(baseName(directory))
      const listing = new Map<string, Listed>()
      const subtrees = new Map<string, string>()
      listings.set(directory, listing)
      trees.set(directory, subtrees)
      if (!oid) continue
      const entries = parseTree(await reader.read(oid, "tree"), format)
      if (entries.length > MAX_DIRECTORY_ENTRIES) {
        unclear.add(directory)
        // Its subdirectories are still found; nothing is decided for the directory itself.
      }
      for (const entry of entries) {
        if (!isUtf8(entry.name)) {
          unclear.add(directory)
          continue
        }
        const name = entry.name.toString("utf8")
        const kind = entryKind(entry.mode)
        // A gitlink is a directory in a checkout.
        listing.set(name, { kind: kind === "file" ? "file" : kind === "symlink" ? "symlink" : "directory", source: "base_tree" })
        if (kind === "tree") subtrees.set(name, entry.oid)
      }
    }
  } catch {
    throw new RegenerableFailure("base_tree_unreadable")
  } finally {
    await reader.close()
  }
  return { listings, unclear }
}

interface InventoryBudget {
  entries: number
  readonly deadline: number
}

/** Measures one frozen root without opening a file. A failure names why the root is kept instead. */
async function inventoryOf(frozen: string, root: string, budget: InventoryBudget): Promise<RegenerableOmission["inventory"] | { readonly failure: string }> {
  const digest = createHash("sha256")
  const counts = { entries: 0, files: 0, directories: 0, symlinks: 0, special: 0, bytes: 0 }
  let failure: string | undefined
  const line = (letter: string, mode: string, relative: string, content: string) => {
    counts.entries++
    digest.update(Buffer.concat([Buffer.from(`${letter} ${mode} ${relative}`), Buffer.from([0]), Buffer.from(`${content}\n`)]))
  }
  const visit = async (relative: string, top: boolean): Promise<void> => {
    if (failure) return
    if (--budget.entries < 0 || Date.now() > budget.deadline) {
      failure = "inventory_budget"
      return
    }
    const absolute = path.join(frozen, ...relative.split("/"))
    const stats = await lstat(absolute)
    const permissions = Number(stats.mode) & 0o777
    if (top && !stats.isDirectory()) {
      failure = "not_a_directory"
      return
    }
    if (stats.isSymbolicLink()) {
      counts.symlinks++
      line("l", "120000", relative, createHash("sha256").update(await readlink(absolute)).digest("hex"))
      return
    }
    if (stats.isDirectory()) {
      counts.directories++
      line("d", (0o040000 | permissions).toString(8), relative, "")
      for (const name of (await readdir(absolute)).sort(byBytes)) {
        if (failure) return
        // A repository inside the root is someone's work, whatever the directory is called.
        if (name.toLowerCase() === ".git") {
          failure = "contains_git_directory"
          return
        }
        if (name.toLowerCase() === NESTED_RECOVERY_DATA) {
          failure = "contains_recovery_data"
          return
        }
        await visit(`${relative}/${name}`, false)
      }
      return
    }
    if (!stats.isFile()) {
      counts.special++
      line("s", "0", relative, "")
      return
    }
    counts.files++
    counts.bytes += Number(stats.size)
    line("f", (0o100000 | permissions).toString(8), relative, String(stats.size))
  }
  try {
    await visit(root, true)
  } catch {
    failure = "inventory_failed"
  }
  if (failure) return { failure }
  return { ...counts, metadataDigest: digest.digest("hex") }
}

function empty(status: RegenerableReport["status"], candidates: number, failure?: string): RegenerableReport {
  return {
    classifier: "kondo",
    status,
    ...(failure ? { failure } : {}),
    candidates,
    omitted: [],
    omittedTotal: 0,
    omittedBytes: 0,
    omittedEntries: 0,
    kept: [],
    keptTotal: candidates,
    keptByReason: candidates ? { classifier_failed: candidates } : {},
    limitations: REGENERABLE_LIMITATIONS,
  }
}

async function classify(input: RegenerableInput): Promise<RegenerableReport> {
  const candidates = [...new Set(input.candidates)].filter(plainRelative).sort(byBytes)
  if (candidates.length === 0) return empty("no_candidates", 0)
  const directories = [...new Set(candidates.flatMap(ancestors))].sort(byBytes)
  if (directories.length > MAX_DIRECTORIES) return empty("failed", candidates.length, "too_many_directories")

  // The starting environment's view of each directory: the base tree's entries, then the ignored
  // paths the freeze knew. A name the tree holds is the tree's.
  const { listings, unclear } = await listBaseTree(input.repository, input.baseTree, directories)
  const ignoredEntries = new Map<string, number>()
  for (const ignored of input.ignored) {
    if (!plainRelative(ignored.path)) continue
    const directory = parentOf(ignored.path)
    const listing = listings.get(directory)
    const name = baseName(ignored.path)
    if (!listing || listing.has(name)) continue
    const kind = ignored.type === "special" || ignored.type === "unknown" ? "other" : ignored.type
    listing.set(name, { kind, source: ignored.type === "unknown" ? "not_captured" : "staged_inputs" })
    ignoredEntries.set(directory, (ignoredEntries.get(directory) ?? 0) + 1)
  }

  // One probe per directory, holding its own entries and nothing below them. A directory with an
  // entry whose kind is not known gets no probe: Kondo would be answering about another directory.
  const probes: ProbeDirectory[] = []
  let probeEntries = 0
  for (const directory of directories) {
    const listing = listings.get(directory)!
    const entries: { name: string; kind: ProbeKind }[] = []
    for (const [name, entry] of [...listing].sort(([left], [right]) => byBytes(left, right))) {
      if (entry.kind === "other" || !probeName(name)) unclear.add(directory)
      else entries.push({ name, kind: entry.kind })
    }
    if (listing.size > MAX_DIRECTORY_ENTRIES) unclear.add(directory)
    if (unclear.has(directory)) continue
    probeEntries += entries.length
    probes.push({ id: directory, entries })
  }
  if (probeEntries > MAX_PROBE_ENTRIES) return empty("failed", candidates.length, "probe_too_large")
  const answer = await (input.detector ?? kondoDetector())({ directories: probes, scratch: input.scratch })
  if (answer.protocol !== KONDO_PROTOCOL) throw new RegenerableFailure("detector_protocol")
  for (const id of answer.unprobed) unclear.add(id)

  const budget: InventoryBudget = {
    entries: input.inventory?.entries ?? MAX_INVENTORY_ENTRIES,
    deadline: Date.now() + (input.inventory?.ms ?? INVENTORY_MS),
  }
  const omitted: RegenerableOmission[] = []
  const kept: { path: string; reason: string }[] = []
  for (const candidate of candidates) {
    const parts = candidate.split("/")
    let match: { readonly directory: string; readonly artifactDir: string; readonly project: KondoProject } | undefined
    let blocked = false
    // Nearest project first: the directory that holds the candidate, then each one above it.
    for (let depth = parts.length - 1; depth >= 0 && !match && !blocked; depth--) {
      const directory = parts.slice(0, depth).join("/")
      const artifactDir = parts.slice(depth).join("/")
      // Nothing is known about this directory, so nothing above it can speak for the candidate.
      if (unclear.has(directory)) blocked = true
      else {
        const project = answer.projects.get(directory)
        if (project?.artifactDirs.includes(artifactDir)) match = { directory, artifactDir, project }
      }
    }
    if (!match) {
      kept.push({ path: candidate, reason: blocked ? "ambiguous_project_directory" : "not_a_kondo_artifact" })
      continue
    }
    if (match.artifactDir.split("/").some((part) => RECOVERY_DATA.has(part.toLowerCase()))) {
      kept.push({ path: candidate, reason: "protected_recovery_data" })
      continue
    }
    // The freeze lists only ignored roots, so the base tree should not hold this path. If it does,
    // tracked content lives there and the root stays.
    if (listings.get(parentOf(candidate))?.get(baseName(candidate))?.source === "base_tree") {
      kept.push({ path: candidate, reason: "tracked_in_base_tree" })
      continue
    }
    const { entries } = budget
    const inventory = await inventoryOf(input.frozen, candidate, budget)
    if ("failure" in inventory) {
      // What the kept root used is free again for the roots after it; the deadline is not.
      budget.entries = entries
      kept.push({ path: candidate, reason: inventory.failure })
      continue
    }
    // The project directory, then each directory above it: a workspace keeps its lockfile at its root.
    const lockfiles = ancestors(join(match.directory, "x"))
      .reverse()
      .flatMap((directory) =>
        [...(listings.get(directory) ?? [])]
          .filter(([name, entry]) => LOCKFILE.test(name) && (entry.kind === "file" || entry.kind === "other") && !input.denied(join(directory, name)))
          .sort(([left], [right]) => byBytes(left, right))
          .map(([name, entry]) => ({ path: join(directory, name), source: entry.source })),
      )
      .slice(0, MAX_LOCKFILES)
    omitted.push({
      path: candidate,
      reason: REGENERABLE_OMISSION_REASON,
      project: {
        path: match.directory || ".",
        type: match.project.projectType,
        artifactDir: match.artifactDir,
        artifactDirs: match.project.artifactDirs,
        probedEntries: listings.get(match.directory)?.size ?? 0,
        ignoredEntries: ignoredEntries.get(match.directory) ?? 0,
      },
      inventory,
      restoration: {
        verified: false,
        lockfiles,
        exactReproduction: lockfiles.some((lockfile) => lockfile.source !== "not_captured") ? "unverified" : "unavailable",
      },
    })
  }
  const keptByReason: Record<string, number> = {}
  for (const entry of kept) keptByReason[entry.reason] = (keptByReason[entry.reason] ?? 0) + 1
  return {
    classifier: "kondo",
    status: "classified",
    detector: {
      tool: answer.tool,
      toolVersion: answer.toolVersion,
      protocol: answer.protocol,
      kondoLib: answer.kondoLib,
      source: KONDO_SOURCE,
      ...(answer.binarySha256 ? { binarySha256: answer.binarySha256 } : {}),
      options: { followSymlinks: false, sameFileSystem: true },
      directoriesProbed: probes.length - answer.unprobed.size,
      projectsRecognized: answer.projects.size,
    },
    candidates: candidates.length,
    omitted,
    omittedTotal: omitted.length,
    omittedBytes: omitted.reduce((sum, entry) => sum + entry.inventory.bytes, 0),
    omittedEntries: omitted.reduce((sum, entry) => sum + entry.inventory.entries, 0),
    kept,
    keptTotal: kept.length,
    keptByReason,
    limitations: REGENERABLE_LIMITATIONS,
  }
}

/**
 * Classifies the frozen directory roots. Never rejects: a failure of any kind is a report that
 * left nothing out.
 */
export async function classifyRegenerable(input: RegenerableInput): Promise<RegenerableReport> {
  try {
    await rm(input.scratch, { recursive: true, force: true })
    return await classify(input)
  } catch (error) {
    // Only a code is kept: an error's message can name a path on this machine.
    return empty("failed", new Set(input.candidates).size, error instanceof RegenerableFailure ? error.code : "error")
  } finally {
    await rm(input.scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Corrects the evidence once the archive's contents are known: an ignored lockfile that policy
 * kept out of the archive is not in the capture.
 */
export function settleEvidence(report: RegenerableReport, archived: (file: string) => boolean): RegenerableReport {
  return {
    ...report,
    omitted: report.omitted.map((entry) => {
      const lockfiles = entry.restoration.lockfiles.map((lockfile) =>
        lockfile.source === "staged_inputs" && !archived(lockfile.path) ? { ...lockfile, source: "not_captured" as const } : lockfile,
      )
      return {
        ...entry,
        restoration: {
          ...entry.restoration,
          lockfiles,
          exactReproduction: lockfiles.some((lockfile) => lockfile.source !== "not_captured") ? "unverified" : "unavailable",
        },
      }
    }),
  }
}

/** The report as an archive lists it: the counts are complete, the lists are capped. */
export function listedReport(report: RegenerableReport): RegenerableReport {
  return { ...report, omitted: report.omitted.slice(0, MAX_LISTED), kept: report.kept.slice(0, MAX_LISTED) }
}

/** The part of a report a capture's diagnostics carry to the control plane. */
export function reportSummary(report: RegenerableReport) {
  return {
    classifier: report.classifier,
    status: report.status,
    ...(report.failure ? { failure: report.failure } : {}),
    ...(report.detector ? { tool: report.detector.tool, toolVersion: report.detector.toolVersion, kondoLib: report.detector.kondoLib } : {}),
    candidates: report.candidates,
    omittedRoots: report.omittedTotal,
    omittedBytes: report.omittedBytes,
    omittedEntries: report.omittedEntries,
    keptByReason: report.keptByReason,
  }
}

export * as SnapshotRegenerable from "./regenerable"
