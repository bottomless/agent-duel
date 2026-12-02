import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { entryKind, objectFormatOf, ObjectReader, parseTree, type EntryKind, type SnapshotRepository } from "./git-objects"

/**
 * Decides which frozen ignored roots a staged-inputs archive leaves out because a project can
 * build them again: dependency trees, virtual environments, build output and caches.
 *
 * This is a storage decision about the archive only. It reads the frozen copy and the pinned base
 * tree, never the checkout or a contestant worktree, and it runs in the collector's background
 * worker after the contestants started. Nothing is deleted from the frozen copy either: an omitted
 * root is not written into the archive.
 *
 * The decision is the model's, `openai/gpt-oss-20b`, asked through the signed-in control plane.
 * There is no local rule that names a dependency directory. What is local is only protective:
 * which roots are never offered (`protect`), and which answers are refused (`decide`). A root that
 * holds checkpoints by its own name is protected in both places (`checkpointPath`). A root is
 * left out only when the model says so, names a category from the fixed list, and cites at least
 * one project marker that was offered for that root and that the turn's captures hold. Anything
 * else keeps the root: no answer, a late answer, an unknown ID, a duplicate, a missing root.
 *
 * The request carries relative paths of candidate roots and of manifest and lockfile names beside
 * them, and nothing else: no absolute path, no file content, no size, no digest.
 */
export const CLASSIFIER_MODEL = "openai/gpt-oss-20b"
export const CLASSIFICATION_RECORD_NAME = "classification.json"
export const CLASSIFIER_OMISSION_REASON = "regenerable_by_classifier"
export const INVENTORY_VERSION = 1

/** The categories an omission may carry. Anything else keeps the root. */
export const OMITTABLE_CATEGORIES = ["dependencies", "virtual_environment", "build_output", "cache"] as const

const DEFAULT_MAX_CANDIDATES = 48
const DEFAULT_MAX_MARKERS = 96
const MAX_MARKERS_PER_CANDIDATE = 8
const MAX_PATH_BYTES = 240
const MAX_TREE_READS = 512
/** Requests one battle's inventory may cost from this desktop, whatever the control plane allows. */
const MAX_LOCAL_ATTEMPTS = 2

/**
 * File names that count as project evidence when they sit in a directory above a candidate. They
 * select what the model is shown; they decide nothing. A root with no such file above it is never
 * offered, because no answer about it could cite evidence.
 */
const PROJECT_MARKERS: Readonly<Record<string, "manifest" | "lockfile">> = {
  "package.json": "manifest",
  "deno.json": "manifest",
  "pyproject.toml": "manifest",
  "requirements.txt": "manifest",
  "setup.py": "manifest",
  "setup.cfg": "manifest",
  pipfile: "manifest",
  "cargo.toml": "manifest",
  "go.mod": "manifest",
  gemfile: "manifest",
  "composer.json": "manifest",
  "pom.xml": "manifest",
  "build.gradle": "manifest",
  "build.gradle.kts": "manifest",
  "settings.gradle": "manifest",
  "settings.gradle.kts": "manifest",
  "mix.exs": "manifest",
  "pubspec.yaml": "manifest",
  "package.swift": "manifest",
  podfile: "manifest",
  "cmakelists.txt": "manifest",
  makefile: "manifest",
  "package-lock.json": "lockfile",
  "npm-shrinkwrap.json": "lockfile",
  "yarn.lock": "lockfile",
  "pnpm-lock.yaml": "lockfile",
  "bun.lock": "lockfile",
  "bun.lockb": "lockfile",
  "deno.lock": "lockfile",
  "poetry.lock": "lockfile",
  "uv.lock": "lockfile",
  "pdm.lock": "lockfile",
  "pipfile.lock": "lockfile",
  "cargo.lock": "lockfile",
  "go.sum": "lockfile",
  "gemfile.lock": "lockfile",
  "composer.lock": "lockfile",
  "gradle.lockfile": "lockfile",
  "mix.lock": "lockfile",
  "pubspec.lock": "lockfile",
  "package.resolved": "lockfile",
  "podfile.lock": "lockfile",
  "packages.lock.json": "lockfile",
  "flake.lock": "lockfile",
}

/**
 * A path that says it holds checkpoints: a training run's saved weights, or a notebook's recovery
 * copies. `checkpoints`, `checkpoint-500`, `.ipynb_checkpoints`, `model_ckpt` and `ckpt` match;
 * `mycheckpoints` does not. Such a root is kept whatever the model answers. A checkpoint cannot be
 * built again from a manifest, and a name beside it that reads like cleanup, such as `cache` or
 * `tmp`, is exactly what a model would call regenerable. This protects; it never classifies.
 */
export function checkpointPath(relative: string) {
  return relative.split("/").some((part) => /(^|[^a-z])(checkpoints?|ckpts?)([^a-z]|$)/.test(part.toLowerCase()))
}

function markerKind(name: string) {
  const key = name.toLowerCase()
  return Object.hasOwn(PROJECT_MARKERS, key) ? PROJECT_MARKERS[key] : undefined
}

export interface InventoryMarker {
  readonly id: string
  readonly path: string
  readonly kind: "manifest" | "lockfile"
}

export interface InventoryCandidate {
  readonly id: string
  readonly path: string
  /** The markers in the directories above this root, nearest first. */
  readonly markers: readonly string[]
}

/** What the control plane and the model are sent. */
export interface Inventory {
  readonly version: typeof INVENTORY_VERSION
  readonly candidates: readonly InventoryCandidate[]
  readonly markers: readonly InventoryMarker[]
}

/** A frozen root as the packager scanned it. */
export interface ScannedRoot {
  readonly path: string
  readonly type: "file" | "directory" | "symlink"
  /** True when the scan found a Git directory inside the root. */
  readonly holdsRepository: boolean
  readonly partialRecovery: boolean
  /** True when the scan found a notebook recovery directory (`.ipynb_checkpoints`) inside the root. */
  readonly holdsNotebookCheckpoints: boolean
}

export interface LocalInventory {
  readonly inventory: Inventory
  readonly digest: string
  /** Where each offered marker is captured: the base archive, or a file root of this archive. */
  readonly markerSource: ReadonlyMap<string, "base_tree" | "staged_inputs">
  /** Directory roots that were not offered, and why. They are always kept. */
  readonly protected: readonly { readonly path: string; readonly reason: string }[]
}

/** Field order is fixed here and on the control plane, which computes the same digest. */
export function inventoryDigest(inventory: Inventory) {
  const canonical = JSON.stringify({
    version: inventory.version,
    candidates: inventory.candidates.map((candidate) => ({ id: candidate.id, path: candidate.path, markers: [...candidate.markers] })),
    markers: inventory.markers.map((marker) => ({ id: marker.id, path: marker.path, kind: marker.kind })),
  })
  return createHash("sha256").update(canonical).digest("hex")
}

interface TreeChild {
  readonly name: string
  readonly kind: EntryKind
  readonly oid: string
}

/** Reads the directories of the pinned base tree that sit above a candidate, each once. */
class BaseTreeDirectories {
  private readonly reader: ObjectReader
  private readonly listed = new Map<string, readonly TreeChild[] | undefined>()
  private reads = 0

  constructor(
    repository: SnapshotRepository,
    private readonly tree: string,
  ) {
    this.reader = new ObjectReader(repository)
  }

  private async read(oid: string) {
    if (++this.reads > MAX_TREE_READS) throw new Error("Too many base tree directories")
    const body = await this.reader.read(oid, "tree")
    return parseTree(body, objectFormatOf(oid)).map((entry) => ({
      name: entry.name.toString("utf8"),
      kind: entryKind(entry.mode),
      oid: entry.oid,
    }))
  }

  /** The children of a directory of the base tree, or undefined when the tree has no such directory. */
  async list(directory: string): Promise<readonly TreeChild[] | undefined> {
    if (this.listed.has(directory)) return this.listed.get(directory)
    let children: readonly TreeChild[] | undefined
    if (directory === "") children = await this.read(this.tree)
    else {
      const parent = await this.list(path.posix.dirname(directory) === "." ? "" : path.posix.dirname(directory))
      const own = parent?.find((child) => child.name === path.posix.basename(directory) && child.kind === "tree")
      children = own ? await this.read(own.oid) : undefined
    }
    this.listed.set(directory, children)
    return children
  }

  close() {
    return this.reader.close()
  }
}

function parentOf(relative: string) {
  const parent = path.posix.dirname(relative)
  return parent === "." ? "" : parent
}

/** A path that can go into a prompt as one line of data. */
function plainPath(relative: string) {
  return Buffer.byteLength(relative) <= MAX_PATH_BYTES && !/[\u0000-\u001f\u007f�]/.test(relative)
}

/**
 * Builds the inventory of one turn from its scanned frozen roots and the pinned base tree.
 * Throws when the base tree cannot be read; the caller then keeps everything.
 */
export async function buildInventory(input: {
  readonly roots: readonly ScannedRoot[]
  readonly repository: SnapshotRepository
  readonly baseTree: string
  readonly denied: (path: string) => string | undefined
  readonly maxCandidates?: number
  readonly maxMarkers?: number
}): Promise<LocalInventory> {
  const maxCandidates = Math.min(input.maxCandidates ?? DEFAULT_MAX_CANDIDATES, DEFAULT_MAX_CANDIDATES)
  const maxMarkers = Math.min(input.maxMarkers ?? DEFAULT_MAX_MARKERS, DEFAULT_MAX_MARKERS)
  const tree = new BaseTreeDirectories(input.repository, input.baseTree)
  const protectedRoots: { path: string; reason: string }[] = []
  const markers = new Map<
    string,
    { readonly kind: "manifest" | "lockfile"; readonly source: "base_tree" | "staged_inputs" }
  >()
  const offered: { readonly path: string; readonly markers: readonly string[] }[] = []
  // An ignored manifest or lockfile is evidence too, where this archive keeps it as a file root.
  const stagedFiles = new Map<string, string[]>()
  for (const root of input.roots) {
    if (root.type !== "file") continue
    const directory = parentOf(root.path)
    stagedFiles.set(directory, [...(stagedFiles.get(directory) ?? []), path.posix.basename(root.path)])
  }
  try {
    const directories = input.roots
      .filter((root) => root.type === "directory")
      .sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)))
    for (const root of directories) {
      const protect = (reason: string) => protectedRoots.push({ path: plainPath(root.path) ? root.path : "", reason })
      if (!plainPath(root.path)) {
        protect("unusual_path")
        continue
      }
      if (root.partialRecovery) {
        protect("incomplete_historical_directory")
        continue
      }
      if (root.holdsRepository) {
        protect("nested_repository")
        continue
      }
      if (checkpointPath(root.path) || root.holdsNotebookCheckpoints) {
        protect("checkpoint_data")
        continue
      }
      const name = path.posix.basename(root.path).toLowerCase()
      const siblings = await tree.list(parentOf(root.path))
      // The base tree holds this path: tracked or untracked source lives under an ignored name.
      if (siblings?.some((child) => child.name.toLowerCase() === name)) {
        protect("tracked_content")
        continue
      }
      if (offered.length >= maxCandidates) {
        protect("candidate_limit")
        continue
      }
      const own: string[] = []
      for (let directory = parentOf(root.path); ; directory = parentOf(directory)) {
        const found: { readonly file: string; readonly source: "base_tree" | "staged_inputs" }[] = []
        for (const child of (await tree.list(directory)) ?? []) {
          if (child.kind === "file" && markerKind(child.name)) found.push({ file: child.name, source: "base_tree" })
        }
        for (const file of stagedFiles.get(directory) ?? []) {
          if (markerKind(file)) found.push({ file, source: "staged_inputs" })
        }
        for (const marker of found.sort((left, right) =>
          Buffer.compare(Buffer.from(left.file), Buffer.from(right.file)),
        )) {
          const markerPath = directory ? `${directory}/${marker.file}` : marker.file
          if (own.length >= MAX_MARKERS_PER_CANDIDATE || !plainPath(markerPath) || input.denied(markerPath)) continue
          if (!markers.has(markerPath)) {
            if (markers.size >= maxMarkers) continue
            markers.set(markerPath, { kind: markerKind(marker.file)!, source: marker.source })
          }
          own.push(markerPath)
        }
        if (directory === "") break
      }
      if (own.length === 0) {
        protect("no_project_evidence")
        continue
      }
      offered.push({ path: root.path, markers: own })
    }
  } finally {
    await tree.close()
  }
  // A marker no offered root names is not sent.
  const used = new Set(offered.flatMap((candidate) => candidate.markers))
  const markerList = [...markers]
    .filter(([markerPath]) => used.has(markerPath))
    .sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
  const markerID = new Map(markerList.map(([markerPath], index) => [markerPath, `m${index + 1}`]))
  const inventory: Inventory = {
    version: INVENTORY_VERSION,
    candidates: offered.map((candidate, index) => ({
      id: `c${index + 1}`,
      path: candidate.path,
      markers: candidate.markers.map((markerPath) => markerID.get(markerPath)!),
    })),
    markers: markerList.map(([markerPath, marker]) => ({
      id: markerID.get(markerPath)!,
      path: markerPath,
      kind: marker.kind,
    })),
  }
  return {
    inventory,
    digest: inventoryDigest(inventory),
    markerSource: new Map(markerList.map(([markerPath, marker]) => [markerID.get(markerPath)!, marker.source])),
    protected: protectedRoots,
  }
}

const responseSchema = z.object({
  status: z.enum(["classified", "unavailable"]),
  model: z.string().max(128).optional(),
  inventoryDigest: z.string().max(128).optional(),
  reason: z.string().max(64).optional(),
  cached: z.boolean().optional(),
  decisions: z
    .array(
      z.object({
        id: z.string().max(16),
        decision: z.enum(["omit", "keep"]),
        category: z.string().max(32).optional(),
        evidence: z.array(z.string().max(16)).max(32).optional(),
      }),
    )
    .max(512)
    .optional(),
})
export type ClassificationResponse = z.infer<typeof responseSchema>

/** Thrown by a request that should be tried again later without counting as an attempt. */
export class ClassificationDeferred extends Error {
  constructor(readonly original: unknown) {
    super("The classification request was deferred")
    this.name = "ClassificationDeferred"
  }
}

interface LocalRecord {
  readonly format: "agent-duel-classification"
  readonly inventoryDigest: string
  readonly attempts: number
  readonly response?: ClassificationResponse | undefined
}

async function readRecord(file: string): Promise<LocalRecord | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as LocalRecord
    if (parsed.format !== "agent-duel-classification" || typeof parsed.inventoryDigest !== "string") return undefined
    const response = parsed.response === undefined ? undefined : responseSchema.safeParse(parsed.response)
    if (response && !response.success) return undefined
    return { ...parsed, attempts: Number.isSafeInteger(parsed.attempts) ? parsed.attempts : MAX_LOCAL_ATTEMPTS, response: response?.data }
  } catch {
    return undefined
  }
}

function failureCode(error: unknown) {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "request_timeout"
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === "number" && status > 0 ? `request_failed_${status}` : "request_failed"
}

/**
 * The control plane's answer for this inventory: the one stored beside the frozen copy when the
 * turn was asked before, or a new request. A classified answer is stored and never asked again. A
 * failed request counts, and after `MAX_LOCAL_ATTEMPTS` nothing more is sent for this inventory.
 */
export async function requestClassification(input: {
  /** The directory `inputsSource` names. */
  readonly source: string
  readonly local: LocalInventory
  readonly request: (inventory: Inventory) => Promise<unknown>
}): Promise<{ readonly response?: ClassificationResponse | undefined; readonly failure?: string | undefined }> {
  const file = path.join(input.source, CLASSIFICATION_RECORD_NAME)
  const stored = await readRecord(file)
  const own = stored?.inventoryDigest === input.local.digest ? stored : undefined
  if (own?.response) return { response: own.response }
  const attempts = own?.attempts ?? 0
  if (attempts >= MAX_LOCAL_ATTEMPTS) return { failure: "local_attempt_limit" }
  const store = (response?: ClassificationResponse) =>
    writeFile(
      file,
      `${JSON.stringify({ format: "agent-duel-classification", inventoryDigest: input.local.digest, attempts: attempts + 1, ...(response ? { response } : {}) } satisfies LocalRecord)}\n`,
      { mode: 0o600 },
    ).catch(() => undefined)
  let answer: unknown
  try {
    answer = await input.request(input.local.inventory)
  } catch (error) {
    if (error instanceof ClassificationDeferred) throw error
    await store()
    return { failure: failureCode(error) }
  }
  const parsed = responseSchema.safeParse(answer)
  if (!parsed.success) {
    await store()
    return { failure: "invalid_response" }
  }
  if (parsed.data.status !== "classified") {
    // The control plane may still answer a later request; it bounds its own calls.
    await store()
    return { failure: parsed.data.reason ?? "unavailable" }
  }
  await store(parsed.data)
  return { response: parsed.data }
}

export interface ClassifiedOmission {
  readonly path: string
  readonly category: (typeof OMITTABLE_CATEGORIES)[number]
  readonly evidence: readonly {
    readonly path: string
    readonly kind: "manifest" | "lockfile"
    /** Which of the turn's captures holds the file. */
    readonly source: "base_tree" | "staged_inputs"
  }[]
}

export interface Decision {
  readonly status: "classified" | "unavailable" | "not_needed"
  readonly reason?: string
  readonly omit: readonly ClassifiedOmission[]
  /** Offered roots that stay in the archive, and why. */
  readonly kept: readonly { readonly path: string; readonly reason: string }[]
}

/**
 * Applies an answer to the inventory it was asked for. `capturedMarker` says whether a marker's
 * file is in the turn's captures; a root whose every cited marker is missing there stays.
 */
export function decide(input: {
  readonly local: LocalInventory
  readonly response?: ClassificationResponse | undefined
  readonly failure?: string | undefined
  readonly capturedMarker?: (marker: InventoryMarker, source: "base_tree" | "staged_inputs") => boolean
}): Decision {
  const { inventory } = input.local
  const keepAll = (status: Decision["status"], reason?: string): Decision => ({
    status,
    ...(reason ? { reason } : {}),
    omit: [],
    kept: inventory.candidates.map((candidate) => ({ path: candidate.path, reason: reason ?? "not_classified" })),
  })
  if (inventory.candidates.length === 0) return keepAll("not_needed")
  const response = input.response
  if (!response) return keepAll("unavailable", input.failure ?? "no_response")
  if (response.status !== "classified") return keepAll("unavailable", response.reason ?? "unavailable")
  if (response.model !== CLASSIFIER_MODEL) return keepAll("unavailable", "unexpected_model")
  if (response.inventoryDigest !== input.local.digest) return keepAll("unavailable", "inventory_mismatch")
  const answers = new Map<string, NonNullable<ClassificationResponse["decisions"]>[number] | "duplicate">()
  for (const answer of response.decisions ?? []) answers.set(answer.id, answers.has(answer.id) ? "duplicate" : answer)
  const markerByID = new Map(inventory.markers.map((marker) => [marker.id, marker]))
  const omit: ClassifiedOmission[] = []
  const kept: { path: string; reason: string }[] = []
  for (const candidate of inventory.candidates) {
    const answer = answers.get(candidate.id)
    const keep = (reason: string) => kept.push({ path: candidate.path, reason })
    if (!answer) {
      keep("no_decision")
      continue
    }
    if (answer === "duplicate") {
      keep("duplicate_decision")
      continue
    }
    if (answer.decision !== "omit") {
      keep("classifier_keep")
      continue
    }
    // Checked again here, on the answer: no inventory and no model decision can leave a checkpoint root out.
    if (checkpointPath(candidate.path)) {
      keep("checkpoint_data")
      continue
    }
    const category = OMITTABLE_CATEGORIES.find((known) => known === answer.category)
    if (!category) {
      keep("invalid_category")
      continue
    }
    const cited = [...new Set(answer.evidence ?? [])]
    if (cited.length === 0 || cited.some((id) => !candidate.markers.includes(id))) {
      keep("invalid_evidence")
      continue
    }
    const evidence = cited.flatMap((id) => {
      const marker = markerByID.get(id)!
      const source = input.local.markerSource.get(id) ?? "base_tree"
      return input.capturedMarker && !input.capturedMarker(marker, source) ? [] : [{ path: marker.path, kind: marker.kind, source }]
    })
    if (evidence.length === 0) {
      keep("evidence_not_captured")
      continue
    }
    omit.push({ path: candidate.path, category, evidence })
  }
  return { status: "classified", omit, kept }
}

/** What an omission can and cannot promise a reader who wants the root back. */
export function restorationOf(omission: ClassifiedOmission) {
  const pinned = omission.evidence.some((marker) => marker.kind === "lockfile")
  return {
    /** Never true here: naming a root as regenerable is not a regeneration that was run and compared. */
    verified: false,
    inputs: omission.evidence,
    exactReproduction: pinned ? "not_verified" : "unavailable",
    limitations: [
      `identified by ${CLASSIFIER_MODEL} from relative path names and project marker names; no file content was read`,
      "nothing was regenerated or compared with the omitted bytes, and no digest of them is kept",
      "the omitted bytes are in no capture of this battle",
      "toolchain versions, registries, network state, install scripts and local edits inside the root are not captured",
      pinned
        ? "a cited lockfile pins declared versions; identical bytes are not verified"
        : "no lockfile was cited, so versions are not pinned and exact reproduction is unavailable",
    ],
  }
}

export * as SnapshotClassification from "./classification"
