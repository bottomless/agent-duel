import { minimatch } from "minimatch"
import { nodeLocks } from "./restore-validation"
import { frozenInspection, type Observation } from "./inspection"
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { entryKind, gitText, objectFormatOf, ObjectReader, parseTree, type EntryKind, type SnapshotRepository } from "./git-objects"

/**
 * Only frozen ignored directories are eligible for omission. Decisions use the pinned
 * project evidence and the model's restore fragment. The collector protects user data
 * and keeps a directory when the evidence or shell validation fails.
 */
export const CLASSIFIER_MODEL = "deepseek/deepseek-v4.1-flash-1017"
export const CLASSIFICATION_RECORD_NAME = "classification.json"
export const CLASSIFIER_OMISSION_REASON = "regenerable_by_classifier"
export const INVENTORY_VERSION = 2

/** The categories an omission may carry. Anything else keeps the root. */
export const OMITTABLE_CATEGORIES = ["dependencies", "virtual_environment", "build_output", "cache"] as const

const DEFAULT_MAX_CANDIDATES = 48
export const MAX_INSPECTION_ROUNDS = 5
const MAX_PATH_BYTES = 240
const MAX_TREE_READS = 512
/** Requests one battle's inventory may cost from this desktop, whatever the control plane allows. */
const MAX_LOCAL_ATTEMPTS = 2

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

export interface InventoryMarker {
  readonly id: string
  readonly path: string
  readonly kind: "manifest" | "lockfile" | "file"
}

export interface InventoryCandidate {
  readonly id: string
  readonly path: string
  /** Retained files read during this inspection. */
  readonly markers: readonly string[]
}

/** What the control plane and the model are sent. */
export interface Inventory {
  readonly rounds?: readonly (readonly Observation[])[]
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
  readonly incomplete?: boolean
  readonly locationDependentVenv?: boolean
  readonly partialRecovery: boolean
  /** True when the scan found a notebook recovery directory (`.ipynb_checkpoints`) inside the root. */
  readonly holdsNotebookCheckpoints: boolean
}

export interface LocalInventory {
  readonly inventory: Inventory
  readonly digest: string
  /** Where each offered marker is captured: the base archive, or a file root of this archive. */
  readonly nodeLocks?: ReadonlyMap<string,readonly string[]>
  readonly markerSource: ReadonlyMap<string, "base_tree" | "staged_inputs">
  /** Directory roots that were not offered, and why. They are always kept. */
  readonly protected: readonly { readonly path: string; readonly reason: string }[]
}

/** Field order is fixed here and on the control plane, which computes the same digest. */
export function inventoryDigest(inventory: Inventory) {
  const canonical = JSON.stringify({
    version: inventory.version, recipeVersion: 4,
    candidates: inventory.candidates.map(({id,path,markers}) => ({id,path,markers})),
    markers: inventory.markers.map(({id,path,kind}) => ({id,path,kind})),
    rounds: (inventory.rounds ?? []).map(round => round.map(({op,path,result}) => ({op,path,result}))),

  })
  return createHash("sha256").update(canonical).digest("hex")
}

interface TreeChild {
  readonly name: string
  readonly kind: EntryKind
  readonly oid: string
}

/** Reads the directories of the pinned base tree that sit above a candidate, each once. */
export class BaseTreeDirectories {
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

  async text(relative: string, maxBytes = 128 * 1024) {
    const entry = (await this.list(parentOf(relative)))?.find(child => child.name === path.posix.basename(relative))
    if (entry?.kind !== "file") return undefined
    const {size} = await this.reader.info(entry.oid)
    return {size,oid:entry.oid,...(size <= maxBytes ? {bytes:await this.reader.read(entry.oid,"blob")} : {})}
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
  const tree = new BaseTreeDirectories(input.repository, input.baseTree)
  const protectedRoots: { path: string; reason: string }[] = []
  const locks = new Map<string,string[]>()
  const offered: InventoryCandidate[] = []
  // npm records the *physical* nested installs in its lock. Workspace membership alone
  // is insufficient because npm can hoist all of a member's dependencies to the root.
  const workspaceLocks = new Map<string,{patterns:string[]; nested:Set<string>} | undefined>()
  async function ownsNestedModules(dir:string, owner:string, file:string) {
    if (!["package-lock.json","npm-shrinkwrap.json"].includes(path.posix.basename(file))) return false
    if (!workspaceLocks.has(file)) {
      const text = (await tree.text(file, 16 * 1024 * 1024))?.bytes
      const manifest = (await tree.text(path.posix.join(dir,"package.json")))?.bytes
      let workspace: {patterns:string[]; nested:Set<string>} | undefined
      if (text && manifest) {
        try {
          const lock = JSON.parse(text.toString("utf8"))
          const declared = JSON.parse(manifest.toString("utf8")).workspaces
          const patterns = Array.isArray(declared) ? declared : declared?.packages
          if (Array.isArray(patterns) && patterns.every(p => typeof p === "string" && !p.startsWith("!"))) {
            const nested = new Set<string>()
            for (const name of Object.keys(lock.packages ?? {})) {
              const separator = name.indexOf("/node_modules/")
              if (separator > 0) nested.add(name.slice(0,separator))
            }
            workspace = {patterns, nested}
          }
        } catch { /* An ambiguous lock keeps the nested dependencies. */ }
      }
      workspaceLocks.set(file,workspace)
    }
    const relative = path.posix.relative(dir,owner)
    const workspace = workspaceLocks.get(file)
    return workspace?.nested.has(relative) && workspace.patterns.some(p => minimatch(relative,p,{nonegate:true}))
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
      if (root.incomplete || root.locationDependentVenv) {
        protect(root.incomplete ? "incomplete_frozen_directory" : "location_dependent_venv")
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
      if (name === "node_modules" && !input.denied(path.posix.join(parentOf(root.path),"package.json")) && siblings?.some(file => file.name === "package.json" && file.kind === "file")) {
        const owner = parentOf(root.path)
        for (let dir = owner; ; dir = parentOf(dir)) {
          const children = await tree.list(dir)
          const files = nodeLocks.filter(lock => children?.some(e => e.name === lock && e.kind === "file"))
          if (files.length) {
            const shrinkwrap = files.includes("npm-shrinkwrap.json")
            const applicable: string[] = []
            for (const lock of files) {
              if (shrinkwrap && lock === "package-lock.json") continue
              const file = path.posix.join(dir,lock)
              if (dir === owner || await ownsNestedModules(dir, owner, file)) applicable.push(file)
            }
            locks.set(root.path,applicable)
            break
          }
          if (!dir) break
        }
      }
      offered.push({ id: `c${offered.length + 1}`, path: root.path, markers: [] })
    }
  } finally {
    await tree.close()
  }
  const inventory: Inventory = { version: INVENTORY_VERSION, candidates: offered, markers: [] }
  return {
    inventory,
    digest: inventoryDigest(inventory),
    nodeLocks: locks, markerSource: new Map(),
    protected: protectedRoots,
  }
}

const responseSchema = z.object({
  status: z.enum(["classified", "unavailable", "inspect"]),
  queries: z.array(z.object({op:z.enum(["list","read"]),path:z.string().min(1).max(240)})).min(1).max(4).optional(),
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
        script: z.string().max(4096).optional(),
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
  readonly model: string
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
  const round = input.local.inventory.rounds?.length ?? 0
  const file = path.join(input.source, round ? `classification-${round}.json` : CLASSIFICATION_RECORD_NAME)
  const stored = await readRecord(file)
  const own = stored?.model === CLASSIFIER_MODEL && stored.inventoryDigest === input.local.digest ? stored : undefined
  if (own?.response) return { response: own.response }
  const attempts = own?.attempts ?? 0
  if (attempts >= MAX_LOCAL_ATTEMPTS) return { failure: "local_attempt_limit" }
  const store = (response?: ClassificationResponse) =>
    writeFile(
      file,
      `${JSON.stringify({ format: "agent-duel-classification", model: CLASSIFIER_MODEL, inventoryDigest: input.local.digest, attempts: attempts + 1, ...(response ? { response } : {}) } satisfies LocalRecord)}\n`,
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
  if (parsed.data.status === "unavailable") {
    // The control plane may still answer a later request; it bounds its own calls.
    await store()
    return { failure: parsed.data.reason ?? "unavailable" }
  }
  await store(parsed.data)
  return { response: parsed.data }
}

/** Replay the requested reads on every follow-up so only identical observations reuse a plan. */
export async function inspectAndClassify(input: {
  source: string
  initial: LocalInventory
  request: (inventory: Inventory) => Promise<unknown>
  repository: SnapshotRepository
  baseTree: string
  denied: (relative: string) => string | undefined
  committedHead: string | undefined
}) {
  if (!input.committedHead || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.committedHead))
    return {local:input.initial, failure:"missing_committed_head"}
  const committedTree = await gitText(input.repository,"resolve inspection tree",["rev-parse","--verify",input.committedHead+"^{tree}"])
  const committed = new BaseTreeDirectories(input.repository, committedTree)
  const tree = new BaseTreeDirectories(input.repository, input.baseTree)
  const inspect = frozenInspection({tree, committed, denied:input.denied})
  let local = input.initial
  try {
    for (let round = 0; round <= MAX_INSPECTION_ROUNDS; round++) {
      const answer = await requestClassification({source:input.source,local,request:input.request})
      const response = answer.response
      if (response?.status !== "inspect") return {local, ...answer}
      if (response.model !== CLASSIFIER_MODEL || response.inventoryDigest !== local.digest || !response.queries?.length || round === MAX_INSPECTION_ROUNDS) break
      const observations: Observation[] = []
      const markers = [...local.inventory.markers]
      const sources = new Map(local.markerSource)
      for (const query of response.queries) {
        const read = await inspect(query)
        observations.push({op:query.op,path:query.path,result:read.result})
        if (!read.source || markers.some(m => m.path === query.path)) continue
        const id = `m${markers.length + 1}`
        const name = path.posix.basename(query.path)
        const kind = /^(?:.+\.lockb?|.+-lock\.(?:json|ya?ml)|npm-shrinkwrap\.json|go\.sum|packages\.lock\.json|package\.resolved)$/i.test(name) ? "lockfile"
          : /(?:^|\/)(?:package\.json|requirements\.txt|pyproject\.toml)$/.test(query.path) ? "manifest" : "file"
        markers.push({id,path:query.path,kind})
        sources.set(id,read.source)
      }
      const inventory: Inventory = {
        ...local.inventory, markers,
        candidates: local.inventory.candidates.map(c => ({...c, markers:markers.map(m=>m.id)})),
        rounds: [...(local.inventory.rounds ?? []), observations],
      }
      local = {...local, inventory, digest:inventoryDigest(inventory), markerSource:sources}
    }
    return {local, failure:"inspection_limit"}
  } finally {
    await Promise.all([tree.close(),committed.close()])
  }
}

export interface ClassifiedOmission {
  readonly script: string
  readonly path: string
  readonly category: (typeof OMITTABLE_CATEGORIES)[number]
  readonly evidence: readonly {
    readonly path: string
    readonly kind: "manifest" | "lockfile" | "file"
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
    if (evidence.length !== cited.length) {
      keep("evidence_not_captured")
      continue
    }
    const script = answer.script?.trim()
    if (!script?.split("\n").some(line => line.trim() && !line.trimStart().startsWith("#")) || !script || script.startsWith("```") || /[\x00-\x08\x0b-\x1f\x7f]/.test(script)) {
      keep("no_restore_script")
      continue
    }
    omit.push({path:candidate.path,category,evidence,script})
  }
  return { status: "classified", omit, kept }
}

/** What an omission can and cannot promise a reader who wants the root back. */
export function restorationOf(omission: ClassifiedOmission) {
  return {
    /** Never true here: naming a root as regenerable is not a regeneration that was run and compared. */
    verified: false,
    inputs: omission.evidence,
    script: omission.script,
    exactReproduction: "not_verified",
    limitations: [
      `identified by ${CLASSIFIER_MODEL} by inspecting the frozen workspace`,
      "nothing was regenerated at capture; setup compares the recreated tree with the frozen tree digest",
      "toolchain versions, registries, network state, install scripts and local edits can affect reproduction",
    ],
  }
}

export * as SnapshotClassification from "./classification"
