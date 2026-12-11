import { createHash, randomUUID } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { homedir } from "node:os"
import { imageArtifactID, RESEARCH_IMAGE_REFERENCE } from "@agent-duel/arena-service/research-protocol"
import { LOCAL_STATE_DIRNAME } from "@/worktree/layout"
import { METADATA_KEY, notedUpload } from "../attachments"
import * as Transcript from "../transcript-artifact"
import { gitBytes } from "./git-objects"
import type { HistoricalInputs, HistoricalInputsRequest } from "./historical-backfill"
import {
  FROZEN_RECORD_NAME,
  FROZEN_TREE_DIRNAME,
  inputsSource,
  READS_BLOBS_DIRNAME,
  READS_LOG_NAME,
  readsSource,
  RECOVERY_RECORD_NAME,
  safeRelativePath,
  type FrozenRecord,
  type InputOmission,
  type RecordedInput,
} from "./inputs-archive"
import { deniedPathMatcher, LOCAL_DENIED_PATHS } from "./policy"

type Side = "a" | "b"
type Action = "read" | "created" | "changed"
type Identity = Record<string, unknown>
interface ScopeRoot {
  path: string
  prefix: string
  kind: "checkout" | "authorized" | "upload"
}
interface Located {
  root: ScopeRoot
  relative: string
  label: string
}
interface Observation {
  ref: string
  action: Action
  via: "tool" | "model"
}
interface Evidence {
  file: Located
  observations: Observation[]
}
interface Event {
  ref: string
  tool: string
  operation: string
  paths: { file: Located; hint?: Action }[]
}
interface RootEntry {
  path: string
  type: "file" | "directory" | "symlink" | "special"
  identity?: Identity
}
interface SideData {
  side: Side
  recorded?: string
  retained?: string
  transcript?: unknown
  runID: string
  rootSessionID?: string
  promptMessageID?: string
  battleStart?: number
  offered: Set<string>
  evidence: Map<string, Evidence>
  payloads: { name?: string; bytes?: Buffer; imageID?: string; mime?: string }[]
  review: string
}
interface AdapterOptions {
  sourceID: string
  transfer: { backfillEvidence(input: Record<string, unknown>): Promise<unknown> }
  inputRootsFor(project: string): readonly string[]
  attachmentRoots?: readonly string[]
}

function obj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function text(value: unknown) {
  return typeof value === "string" && value.length ? value : undefined
}
function digest(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex")
}
function relativeTo(root: string, file: string) {
  const relative = path.relative(root, file).split(path.sep).join("/")
  return safeRelativePath(relative) ? relative : undefined
}
function blocked(relative: string, denied: ReturnType<typeof deniedPathMatcher>) {
  return (
    !safeRelativePath(relative) || relative.toLowerCase().split("/").includes(LOCAL_STATE_DIRNAME) || !!denied(relative)
  )
}
export function timestampMs(value: unknown) {
  const time =
    value instanceof Date
      ? value.getTime()
      : typeof value === "number"
        ? value
        : typeof value === "string"
          ? Date.parse(value)
          : NaN
  return Number.isFinite(time) ? time : undefined
}
function parseManifest(value: unknown): RootEntry[] {
  if (!obj(value) || !Array.isArray(value.entries)) return []
  const roots: RootEntry[] = []
  for (const item of value.entries) {
    if (
      !obj(item) ||
      item.state !== "copied" ||
      typeof item.relativePath !== "string" ||
      !safeRelativePath(item.relativePath)
    )
      continue
    const type = item.type ?? item.fileType
    if (type !== "directory" && type !== "file" && type !== "symlink" && type !== "special") continue
    let identity = item.sourceIdentity
    if (typeof identity === "string") {
      try {
        identity = JSON.parse(identity)
      } catch {
        identity = undefined
      }
    }
    roots.push({ path: item.relativePath, type, ...(obj(identity) ? { identity } : {}) })
  }
  return roots.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path))
}

async function jsonArtifact(request: HistoricalInputsRequest, id: string, kind: string, runID?: string) {
  const artifact = await request.documents.artifact(id).catch(() => undefined)
  if (
    !artifact ||
    artifact.kind !== kind ||
    artifact.turnID !== request.turnID ||
    (runID && artifact.runID !== runID) ||
    !(artifact.data instanceof Uint8Array) ||
    artifact.truncated
  )
    return undefined
  try {
    return Transcript.decode({
      compression: artifact.compression === "gzip" ? "gzip" : "none",
      data: Buffer.from(artifact.data),
    })
  } catch {
    return undefined
  }
}

function remember(store: Map<string, Evidence>, file: Located, observation: Observation) {
  const current = store.get(file.label) ?? { file, observations: [] }
  current.observations.push(observation)
  store.set(file.label, current)
}

function locate(
  raw: string,
  project: ScopeRoot,
  side: SideData,
  roots: readonly ScopeRoot[],
  denied: ReturnType<typeof deniedPathMatcher>,
  offering = false,
): Located | undefined {
  if (!raw || raw.length > 1024 || /[\x00-\x1f\x7f\\*?$\x60~]/.test(raw) || raw.split("/").includes(".."))
    return undefined
  const basis = side.recorded ?? project.path
  const absolute = path.resolve(basis, raw)
  const mappings = [
    ...(side.recorded ? [{ root: project, dir: side.recorded }] : []),
    ...roots.map((root) => ({ root, dir: root.path })),
    { root: project, dir: project.path },
  ]
  for (const { root, dir } of mappings) {
    const relative = relativeTo(dir, absolute)
    if (!relative) continue
    if (
      blocked(relative, denied) ||
      (root.kind === "upload" && (!/^[^/]+\/[^/]+$/.test(relative) || (!offering && !side.offered.has(absolute))))
    )
      return undefined
    return { root, relative, label: root.prefix + "/" + relative }
  }
  return undefined
}

const ACTION_BY_TOOL: Readonly<Record<string, Action>> = {
  read: "read",
  write: "changed",
  edit: "changed",
  multiedit: "changed",
}
const SAFE_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "cp",
  "mv",
  "sed",
  "awk",
  "rg",
  "grep",
  "node",
  "python",
  "python3",
  "bun",
  "sh",
  "bash",
  "npm",
  "make",
  "git",
  "diff",
  "sort",
  "wc",
  "tee",
  "touch",
  "mkdir",
  "test",
  "source",
])
/** Shell arguments remain local. Send a known command name, redirections, and path operands only. */
function shellOperands(command: string) {
  const first = command.trim().split(/\s+/, 1)[0]!
  const operation = SAFE_COMMANDS.has(first) ? first : "shell"
  const tokens = command.slice(0, 4096).match(/"[^"\n]+"|'[^'\n]+'|[^\s"'|&;<>]+/g) ?? []
  const paths: string[] = []
  for (const token of tokens.slice(1)) {
    const word = token.replace(/^["']|["']$/g, "")
    if (/^[\w./ -]+$/u.test(word) && /(?:[/]|\.[\w-]+$)/.test(word) && !word.startsWith("-")) paths.push(word)
  }
  return { operation: operation + (/(?:^|\s)>>?/.test(command) ? " with output redirection" : ""), paths }
}

function collectSide(
  side: SideData,
  project: ScopeRoot,
  roots: readonly ScopeRoot[],
  denied: ReturnType<typeof deniedPathMatcher>,
) {
  const sessions = Array.isArray(side.transcript)
    ? side.transcript
    : obj(side.transcript) && Array.isArray(side.transcript.sessions)
      ? side.transcript.sessions
      : []
  const events: Event[] = []
  for (const [sessionIndex, session] of sessions.entries()) {
    if (!obj(session) || !Array.isArray(session.messages)) continue
    let atPrompt = false
    for (const [messageIndex, message] of session.messages.entries()) {
      if (!obj(message) || !Array.isArray(message.parts)) continue
      const info = obj(message.info) ? message.info : {}
      if (side.promptMessageID && session.sessionID === side.rootSessionID) {
        if (info.id === side.promptMessageID) atPrompt = true
        if (!atPrompt) continue
      } else {
        const created = obj(info.time) ? timestampMs(info.time.created) : undefined
        if (side.battleStart !== undefined && (created === undefined || created < side.battleStart)) continue
      }
      for (const [partIndex, part] of message.parts.entries()) {
        if (!obj(part)) continue
        // Names a position in the immutable archived transcript, including its side.
        const ref = [side.side, sessionIndex, messageIndex, partIndex].join(":")
        if (info.role === "user" && part.type === "file" && typeof part.url === "string") {
          const name = text(part.filename)
          if (name && blocked(name, denied)) continue
          const match = /^data:([^;,]*);base64,([\w+/=\s]+)$/.exec(part.url)
          if (part.url.startsWith(RESEARCH_IMAGE_REFERENCE)) {
            const imageID = part.url.slice(RESEARCH_IMAGE_REFERENCE.length)
            if (/^[0-9a-f]{64}$/.test(imageID)) side.payloads.push({ name, imageID })
          } else if (match) side.payloads.push({ name, bytes: Buffer.from(match[2]!, "base64"), mime: match[1] })
          continue
        }
        if (
          info.role === "user" &&
          part.type === "text" &&
          typeof part.text === "string" &&
          obj(part.metadata) &&
          obj(part.metadata[METADATA_KEY])
        ) {
          const note = part.metadata[METADATA_KEY]
          if (typeof note.label === "string" && denied(note.label)) continue
          if (note.kind === "text") side.payloads.push({ bytes: Buffer.from(part.text), mime: "text/plain" })
          if (note.kind === "file") {
            const offered = notedUpload(part.text)
            const found = offered ? locate(offered, project, side, roots, denied, true) : undefined
            if (offered && found?.root.kind === "upload" && path.isAbsolute(offered)) {
              side.offered.add(offered)
              remember(side.evidence, found, { ref, action: "read", via: "tool" })
            }
          }
          continue
        }
        if (
          part.type === "text" &&
          (info.role === "assistant" || info.role === "user") &&
          typeof part.text === "string"
        ) {
          const paths = new Map<string, Located>()
          for (const match of part.text.matchAll(/(?:^|[\s`"'(])((?:[.\w-]+\/)*[\w-]+\.[\w-]+)(?=$|[\s`"'),;])/g)) {
            const candidate = locate(match[1]!, project, side, roots, denied)
            if (candidate) paths.set(candidate.label, candidate)
          }
          if (paths.size) {
            const verbs =
              part.text.match(
                /\b(?:read|opened|loaded|created|generated|edited|changed|wrote|write|deleted|removed)\b/gi,
              ) ?? []
            events.push({
              ref,
              tool: info.role + "_message",
              operation: "mentions " + [...new Set(verbs.map((v) => v.toLowerCase()))].join(" "),
              paths: [...paths.values()].map((file) => ({ file })),
            })
          }
          continue
        }
        if (part.type !== "tool" || !obj(part.state) || part.state.status !== "completed" || !obj(part.state.input))
          continue
        const tool = text(part.tool)?.toLowerCase()
        if (!tool || !/^[a-z0-9_.-]{1,64}$/.test(tool)) continue
        const args = part.state.input
        const event: Event = { ref, tool, operation: tool, paths: [] }
        const offer = (raw: unknown, hint?: Action) => {
          if (typeof raw !== "string") return
          const file = locate(raw, project, side, roots, denied)
          if (!file || event.paths.some((p) => p.file.label === file.label)) return
          event.paths.push({ file, hint })
          if (hint) remember(side.evidence, file, { ref, action: hint, via: "tool" })
        }
        if (ACTION_BY_TOOL[tool]) offer(args.filePath ?? args.file_path ?? args.path, ACTION_BY_TOOL[tool])
        else if (tool === "apply_patch" || tool === "patch") {
          for (const line of String(args.patchText ?? args.patch_text ?? "").split(/\r?\n/)) {
            const match = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
            if (match) offer(match[2], match[1] === "Add File" || match[1] === "Move to" ? "created" : "changed")
          }
        } else if ((tool === "bash" || tool === "shell") && typeof args.command === "string") {
          const shell = shellOperands(args.command)
          event.operation = shell.operation
          for (const raw of shell.paths) offer(raw)
        }
        if (event.paths.length) events.push(event)
      }
    }
  }
  return events
}

/** The cloud can return only selections of event/path pairs it received. Never resolve a model-supplied path. */
async function review(options: AdapterOptions, request: HistoricalInputsRequest, side: SideData, events: Event[]) {
  if (!events.length) return "no_eligible_events"
  const lookup = new Map<string, { ref: string; file: Located }>()
  const offered = []
  let paths = 0,
    bytes = 0
  for (const event of events.slice(0, 400)) {
    const entries = []
    for (const candidate of event.paths.slice(0, 32)) {
      if (paths >= 600 || bytes > 180_000 || candidate.file.label.length > 1024) break
      const id: string = String(entries.length)
      entries.push({ id, path: candidate.file.label, ...(candidate.hint ? { hint: candidate.hint } : {}) })
      lookup.set(event.ref + "/" + id, { ref: event.ref, file: candidate.file })
      bytes += Buffer.byteLength(event.ref + candidate.file.label) + 130
      paths++
    }
    if (entries.length) offered.push({ id: event.ref, tool: event.tool, input: event.operation, paths: entries })
  }
  if (!offered.length) return "no_eligible_events"
  try {
    const result = await options.transfer.backfillEvidence({
      sourceID: options.sourceID,
      turnID: request.turnID,
      chatID: request.chatID,
      projectID: request.projectID,
      side: side.side,
      transcript: {
        complete: events.length === offered.length && paths === events.reduce((n, e) => n + e.paths.length, 0),
        omittedEvents: events.length - offered.length,
        events: offered,
      },
    })
    if (!obj(result) || result.status !== "ready" || !obj(result.evidence)) return "unavailable"
    const evidence = result.evidence
    if (evidence.method !== "model" || !Array.isArray(evidence.actions))
      return typeof evidence.reason === "string" ? evidence.reason : "deterministic"
    for (const item of evidence.actions) {
      if (!obj(item) || typeof item.eventID !== "string" || typeof item.pathID !== "string") continue
      const candidate = lookup.get(item.eventID + "/" + item.pathID)
      if (
        candidate &&
        item.path === candidate.file.label &&
        (item.action === "read" || item.action === "created" || item.action === "changed")
      ) {
        remember(side.evidence, candidate.file, { ref: candidate.ref, action: item.action, via: "model" })
      }
    }
    return "reviewed"
  } catch {
    return "unavailable"
  }
}

class Unavailable extends Error {}
async function checked(root: string, relative: string) {
  const candidate = path.join(root, relative)
  const canonical = await realpath(candidate)
  if (canonical !== candidate || !relativeTo(root, canonical)) throw new Unavailable("symlink_or_outside")
  return { candidate, stats: await lstat(candidate) }
}
function unchanged(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

/** Copy and hash the same open file. The private hash index identifies the resulting immutable
 * copy; the original file's times remain recovery evidence only. */
async function copyCandidate(
  root: string,
  relative: string,
  dest: string,
  signal: AbortSignal,
  found?: Awaited<ReturnType<typeof checked>>,
) {
  const { candidate, stats } = found ?? await checked(root, relative)
  if (!stats.isFile()) throw new Unavailable("not_regular_file")
  const handle = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let destination: Awaited<ReturnType<typeof open>> | undefined
  try {
    if (!unchanged(stats, await handle.stat())) throw new Unavailable("changed_during_scan")
    const hash = createHash("sha256")
    await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
    destination = await open(dest, "wx", 0o600)
    const buffer = Buffer.allocUnsafe(Math.min(stats.size, 256 * 1024))
    let remaining = stats.size
    while (remaining > 0) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, Math.min(remaining, buffer.length))
      if (!bytesRead) throw new Unavailable("changed_during_scan")
      const chunk = buffer.subarray(0, bytesRead)
      hash.update(chunk)
      await destination.writeFile(chunk)
      remaining -= bytesRead
    }
    const after = await checked(root, relative)
    if (!unchanged(stats, after.stats)) throw new Unavailable("changed_during_scan")
    await destination.chmod(stats.mode & 0o777)
    const stored = await destination.stat({ bigint: true })
    return {
      sha256: hash.digest("hex"),
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      birthtimeMs: stats.birthtimeMs,
      frozenIdentity: {
        dev: String(stored.dev),
        ino: String(stored.ino),
        size: Number(stored.size),
        mtimeNs: String(stored.mtimeNs),
        ctimeNs: String(stored.ctimeNs),
      },
    }
  } catch (err) {
    if (destination) await rm(dest, { force: true }).catch(() => {})
    throw err
  } finally {
    await Promise.all([handle.close().catch(() => {}), destination?.close().catch(() => {})])
  }
}

type Candidate = { state: "materialized"; provenance: Identity } | { state: "unavailable"; reason: string }
async function stage(
  dest: string,
  existsMarker: string,
  build: (partial: string) => Promise<Identity>,
): Promise<Candidate> {
  if (
    await lstat(path.join(dest, existsMarker)).then(
      (s) => s.isFile(),
      () => false,
    )
  )
    return { state: "materialized", provenance: { existingSource: true } }
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
  const partial = dest + ".backfill-" + randomUUID()
  await mkdir(partial, { mode: 0o700 })
  try {
    const provenance = await build(partial)
    // rename onto a nonempty existing directory fails atomically and never removes a live source.
    try {
      await rename(partial, dest)
    } catch (err) {
      if (
        !(await lstat(path.join(dest, existsMarker)).then(
          (s) => s.isFile(),
          () => false,
        ))
      )
        throw err
    }
    return { state: "materialized", provenance }
  } finally {
    await rm(partial, { recursive: true, force: true }).catch(() => {})
  }
}
function candidateResult(value: Candidate) {
  return value.state === "materialized"
    ? { status: "materialized" as const, provenance: value.provenance }
    : { status: "unavailable" as const, reason: value.reason }
}
function unavailable(reason: string) {
  return { status: "unavailable" as const, reason }
}

export function historicalInputsAdapter(options: AdapterOptions): HistoricalInputs {
  return {
    recoverInputs: async (request) => {
      const deny = deniedPathMatcher([...LOCAL_DENIED_PATHS, ...request.deniedPaths])
      const projectRoot = await realpath(request.repository.root)
      const project: ScopeRoot = { path: projectRoot, prefix: "project", kind: "checkout" }
      const roots: ScopeRoot[] = []
      async function includeRoots(dirs: readonly string[], kind: "authorized" | "upload", prefix: string) {
        for (const [index, dir] of dirs.entries()) {
          if (!path.isAbsolute(dir)) continue
          const actual = await realpath(dir).catch(() => undefined)
          if (
            !actual ||
            actual === homedir() ||
            path.dirname(actual) === actual ||
            relativeTo(actual, projectRoot) ||
            actual === projectRoot ||
            deny(actual)
          )
            continue
          roots.push({ path: actual, prefix: prefix + "-" + (index + 1), kind })
        }
      }
      await includeRoots(options.inputRootsFor(request.repository.root), "authorized", "input")
      await includeRoots(options.attachmentRoots ?? [], "upload", "upload")
      const manifest = await jsonArtifact(request, request.turnID + "|copy-manifest", "other")
      const copied = parseManifest(manifest)
      const sides: SideData[] = []
      for (const row of request.sides) {
        const recorded = text(row.run.worktree)
        const own = recorded && path.isAbsolute(recorded) && request.documents.worktreeOwned?.(row.runID, recorded)
        const candidate =
          own && !row.run.worktreeRemovedAt ? await realpath(recorded).catch(() => undefined) : undefined
        const allowed = path.join(projectRoot, LOCAL_STATE_DIRNAME, "worktrees")
        const retained =
          candidate && candidate === recorded && path.dirname(candidate) === allowed ? candidate : undefined
        const side: SideData = {
          side: row.side,
          runID: row.runID,
          rootSessionID: text(row.run.rootSessionID),
          promptMessageID: text(row.run.promptMessageID),
          battleStart: timestampMs(request.turn.createdAt),
          offered: new Set(),
          recorded: recorded && path.dirname(recorded) === allowed ? recorded : undefined,
          retained,
          transcript: await jsonArtifact(request, row.runID + "|transcript", "transcript", row.runID),
          evidence: new Map(),
          payloads: [],
          review: "unavailable",
        }
        const events = collectSide(side, project, roots, deny)
        side.review = await review(options, request, side, events)
        sides.push(side)
      }
      const collectedAt = new Date().toISOString()
      const battleStartedMs = timestampMs(request.turn.createdAt)
      const battleEndedMs =
        timestampMs(request.turn.voteAt) ??
        (Math.max(...request.sides.map((s) => timestampMs(s.run.completedAt) ?? 0)) || undefined)
      const reviews = Object.fromEntries(sides.map((s) => [s.side, s.review]))
      const recovery = {
        kind: "historical" as const,
        verification: "unverified" as const,
        collectedAt,
        reviews,
        battleStartedMs,
        battleEndedMs,
      }
      const reads: Partial<Record<Side, ReturnType<typeof candidateResult>>> = {}
      let inputs: ReturnType<typeof candidateResult> | undefined
      if (request.wanted.inputs) {
        inputs =
          manifest === undefined && !sides.some((s) => s.evidence.size)
            ? unavailable("no_manifest_or_transcript")
            : candidateResult(
                await stage(inputsSource(request.directory, request.turnID), FROZEN_RECORD_NAME, async (partial) => {
                  const heldRoot = path.join(partial, FROZEN_TREE_DIRNAME)
                  await mkdir(heldRoot, { mode: 0o700 })
                  const omitted: InputOmission[] = []
                  const heldRoots: Array<FrozenRecord["roots"][number]> = []
                  const inventory: Identity[] = []
                  const frozenHashes = new Map<
                    string,
                    Awaited<ReturnType<typeof copyCandidate>>["frozenIdentity"] & { sha256: string }
                  >()
                  // Limit outstanding filesystem work across the whole recursive traversal.
                  let spareWorkers = 3
                  const scopes = [
                    ...sides.flatMap((s) => (s.retained ? [{ path: s.retained, from: "worktree-" + s.side }] : [])),
                    { path: projectRoot, from: "project" },
                  ]
                  const seen = new Set<string>()
                  const treeData = await gitBytes(request.repository, "historical_base_paths", [
                    "ls-tree",
                    "-r",
                    "-z",
                    "--name-only",
                    request.provenance.base.tree,
                  ])
                  const tracked = new Set(treeData.toString("utf8").split("\0"))
                  const named = new Set<string>()
                  for (const side of sides)
                    for (const e of side.evidence.values())
                      if (e.file.root.kind === "checkout") named.add(e.file.relative)
                  const entries = [
                    ...copied,
                    ...[...named].map((name) => ({ path: name, type: "file" as const, identity: undefined })),
                  ]
                  async function visit(
                    name: string,
                    base: RootEntry,
                    allowDirectory: boolean,
                  ): Promise<"file" | "directory" | undefined> {
                    if (request.signal.aborted) throw request.signal.reason
                    if (path.basename(name).toLowerCase() === ".git") {
                      omitted.push({ path: path.posix.dirname(name), reason: "contains_git_admin" })
                      return
                    }
                    if (seen.has(name) || blocked(name, deny) || tracked.has(name)) return
                    seen.add(name)
                    const dest = path.join(heldRoot, name)
                    const original = name === base.path && base.type === "file" ? base.identity : undefined
                    const available = []
                    for (const source of scopes) {
                      const found = await checked(source.path, name).catch(() => undefined)
                      if (found) available.push({ ...found, source })
                    }
                    if (allowDirectory && available.some((item) => item.stats.isDirectory())) {
                      await mkdir(dest, { recursive: true, mode: 0o700 })
                      const children = new Set<string>()
                      for (const folder of available.filter((item) => item.stats.isDirectory())) {
                        const names = await readdir(folder.candidate).catch(() => undefined)
                        if (!names) omitted.push({ path: name, reason: "directory_unreadable" })
                        else for (const child of names) children.add(child)
                      }
                      const ordered = [...children].sort()
                      const extraWorkers = Math.min(Math.max(0, ordered.length - 1), spareWorkers)
                      let index = 0
                      async function visitNext() {
                        while (index < ordered.length) {
                          const child = ordered[index++]!
                          await visit(path.posix.join(name, child), base, true)
                        }
                      }
                      if (extraWorkers === 0) await visitNext()
                      else {
                        spareWorkers -= extraWorkers
                        try {
                          const results = await Promise.allSettled(Array.from({ length: extraWorkers + 1 }, visitNext))
                          for (const result of results) if (result.status === "rejected") throw result.reason
                        } finally {
                          spareWorkers += extraWorkers
                        }
                      }
                      return "directory"
                    }
                    // Prefer a surviving version that still agrees with the individually recorded file.
                    const score = (stats: Stats) =>
                      original?.size === stats.size && original.mtimeMs === stats.mtimeMs
                        ? 2
                        : battleStartedMs !== undefined && stats.mtimeMs <= battleStartedMs
                          ? 1
                          : 0
                    const versions = available
                      .filter((item) => item.stats.isFile())
                      .sort((a, b) => score(b.stats) - score(a.stats))
                    for (const version of versions) {
                      const { source } = version
                      try {
                        const { frozenIdentity, ...facts } = await copyCandidate(
                          source.path, name, dest, request.signal, version,
                        )
                        frozenHashes.set(name, { ...frozenIdentity, sha256: facts.sha256 })
                        const evidence = sides.flatMap((s) => s.evidence.get("project/" + name)?.observations ?? [])
                        inventory.push({
                          path: name,
                          source: source.from,
                          ...facts,
                          verification: "unverified",
                          ...(original
                            ? {
                                originalSize: original.size,
                                originalMtimeMs: original.mtimeMs,
                                originalCtimeMs: original.ctimeMs,
                                sizeAndMtimeMatch: original.size === facts.size && original.mtimeMs === facts.mtimeMs,
                              }
                            : {}),
                          ...(battleStartedMs !== undefined ? { modifiedSinceBattleStart: facts.mtimeMs > battleStartedMs } : {}),
                          ...(battleEndedMs !== undefined
                            ? { modifiedAfterBattle: facts.mtimeMs > battleEndedMs }
                            : {}),
                          ...(evidence.length ? { evidence } : {}),
                        })
                        return "file"
                      } catch (err) {
                        if (request.signal.aborted) throw err
                      }
                    }
                    omitted.push({ path: name, reason: "historical_copy_unavailable" })
                  }
                  for (const base of entries) {
                    const kind = await visit(base.path, base, base.type === "directory")
                    if (kind) heldRoots.push({ path: base.path, type: kind, method: "historical_copy" })
                  }
                  // Stable manifest order is independent of which disk operation finished first.
                  const byPath = (a: { path?: unknown }, b: { path?: unknown }) => {
                    const left = String(a.path)
                    const right = String(b.path)
                    return left < right ? -1 : left > right ? 1 : 0
                  }
                  inventory.sort(byPath)
                  omitted.sort(byPath)
                  await writeFile(
                    path.join(partial, "frozen-hashes.json"),
                    JSON.stringify(Object.fromEntries(frozenHashes)),
                    { mode: 0o600 },
                  )
                  const marker: FrozenRecord = {
                    format: "agent-duel-frozen-inputs",
                    formatVersion: 1,
                    frozenAt: collectedAt,
                    roots: heldRoots,
                    omitted,
                    notStaged: [],
                    recovery: { ...recovery, files: inventory },
                  }
                  await writeFile(path.join(partial, FROZEN_RECORD_NAME), JSON.stringify(marker), { mode: 0o600 })
                  return {
                    source: "backfill",
                    preTurn: false,
                    files: inventory.length,
                    omitted: omitted.length,
                    reviews,
                  }
                }),
              )
      }
      for (const side of sides) {
        if (!request.wanted.reads.includes(side.side)) continue
        if (side.transcript === undefined) {
          reads[side.side] = unavailable("historical_transcript_missing")
          continue
        }
        reads[side.side] = candidateResult(
          await stage(readsSource(request.directory, request.turnID, side.side), READS_LOG_NAME, async (partial) => {
            const blobs = path.join(partial, READS_BLOBS_DIRNAME)
            await mkdir(blobs, { mode: 0o700 })
            const lines: RecordedInput[] = []
            for (const payload of side.payloads) {
              let bytes = payload.bytes
              if (!bytes && payload.imageID) {
                const runID = side.runID
                const image = await request.documents
                  .artifact(imageArtifactID(runID, payload.imageID))
                  .catch(() => undefined)
                if (
                  image?.kind === "image" &&
                  image.turnID === request.turnID &&
                  image.runID === runID &&
                  !image.truncated &&
                  image.data instanceof Uint8Array &&
                  digest(Buffer.from(image.data)) === payload.imageID
                )
                  bytes = Buffer.from(image.data)
              }
              if (!bytes) {
                lines.push({
                  at: collectedAt,
                  event: "recovered",
                  root: "attachment",
                  kind: "payload",
                  gap: "transcript_image_unavailable",
                })
                continue
              }
              const sha256 = digest(bytes)
              await writeFile(path.join(blobs, sha256), bytes, { mode: 0o600 })
              lines.push({
                at: collectedAt,
                event: "recovered",
                root: "attachment",
                kind: "payload",
                ...(payload.name ? { path: payload.name } : {}),
                sha256,
                bytes: bytes.length,
                complete: true,
                recovery: { source: "transcript_payload", verification: "stored_with_transcript" },
              })
            }
            for (const { file, observations } of side.evidence.values()) {
              if (request.signal.aborted) throw request.signal.reason
              const event = {
                at: collectedAt,
                event: "recovered" as const,
                root: file.root.kind,
                path: file.label,
                kind: "file" as const,
                recovery: { ...recovery, evidence: observations },
              }
              const fromWorkspace = file.root.kind === "checkout"
              // Only promote the already recovered, policy-checked ignored copy. Tracked
              // paths and unavailable files stay references to the normal workspace recovery.
              const source = fromWorkspace
                ? path.join(inputsSource(request.directory, request.turnID), FROZEN_TREE_DIRNAME)
                : file.root.path
              if (fromWorkspace && !observations.some(observation => observation.action === "read")) {
                lines.push({ ...event, gap: "see_recovered_workspace" })
                continue
              }
              const temp = path.join(blobs, "copy-" + randomUUID())
              try {
                const copied = await copyCandidate(source, file.relative, temp, request.signal)
                const { sha256, size, mtimeMs, ctimeMs, birthtimeMs } = copied
                const facts = { sha256, size, mtimeMs, ctimeMs, birthtimeMs }
                await rename(temp, path.join(blobs, facts.sha256))
                lines.push({
                  ...event,
                  ...{ sha256: facts.sha256, bytes: facts.size, fileBytes: facts.size },
                  recovery: {
                    ...event.recovery,
                    ...(fromWorkspace
                      ? { source: "recovered_workspace", workspacePath: file.relative }
                      : { ...facts, source: file.root.kind + "_current",
                        ...(battleStartedMs !== undefined ? { modifiedSinceBattleStart: facts.mtimeMs > battleStartedMs } : {}),
                        ...(battleEndedMs !== undefined ? { modifiedAfterBattle: facts.mtimeMs > battleEndedMs } : {}) }),
                  },
                })
              } catch (err) {
                if (request.signal.aborted) throw err
                lines.push({ ...event, gap: fromWorkspace ? "see_recovered_workspace" : "historical_copy_unavailable" })
              }
            }
            await writeFile(path.join(partial, RECOVERY_RECORD_NAME), JSON.stringify(recovery), { mode: 0o600 })
            await writeFile(path.join(partial, READS_LOG_NAME), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", {
              mode: 0o600,
            })
            return { source: "backfill", preTurn: false, review: side.review, events: lines.length }
          }),
        )
      }
      return { ...(inputs ? { inputs } : {}), reads }
    },
  }
}
