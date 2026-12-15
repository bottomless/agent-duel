import { readRecord, withPartPreviews } from "./live"
import type { Store } from "./mongo"
import type { RunDocument } from "./records"
import { ArenaTranscript } from "./transcript"
import { ArenaTranscriptArtifact } from "./transcript-artifact"

type ArchivedRunDocument = Pick<
  RunDocument,
  "_id" | "rootSessionID" | "promptMessageID" | "startedAt" | "transcriptArchiveID" | "archivedAt"
>

/** The sessions a run's transcript archive holds, as `Arena.archive` wrote them. */
export async function archivedSessions(
  store: Store,
  run: Pick<RunDocument, "_id" | "transcriptArchiveID">,
): Promise<unknown[]> {
  const manifest = run.transcriptArchiveID
    ? await store.sessionArchives.findOne({ _id: run.transcriptArchiveID, runID: run._id })
    : undefined
  const artifact = await store.artifacts.findOne({ _id: manifest?.artifactIDs[0] ?? `${run._id}|transcript` })
  if (!artifact) throw new Error(`Arena transcript archive not found: ${run._id}`)
  const payload = ArenaTranscriptArtifact.decode(artifact)
  if (!Array.isArray(payload)) throw new Error(`Arena transcript archive is invalid: ${run._id}`)
  return payload
}

export function archivedMessages(payload: readonly unknown[]): unknown[] {
  return payload.flatMap((item) =>
    typeof item === "object" && item !== null && "messages" in item && Array.isArray(item.messages)
      ? item.messages
      : [],
  )
}

/** What a window reads of an archived run. */
type ArchivedRead = {
  /** This turn's thread as a snapshot carries it; absent when the archive lost the run's root. */
  readonly thread: ReturnType<typeof ArenaTranscript.withinBudget> | undefined
  /** The root's requests still open when it was archived, as stored. */
  readonly permissionState: readonly unknown[]
  readonly questionState: readonly unknown[]
  /** The parts the thread shortened, whole and by ID, for the window to fetch. */
  readonly parts: ReadonlyMap<string, unknown>
}

// A side is archived as soon as it finishes, and from then on every snapshot reads its thread from the
// archive, which holds the whole chat the run was forked from. A pane also fetches each photo it shows
// and each call it opens. So an archive is decoded once, cut to this turn before it is blinded, and kept
// as what both readers need. A reply or Retry archives the run again under the same IDs, so the key
// carries when it was archived and the prompt it is read from. Run IDs are unique within one store
// only, so each store keeps its own.
const ARCHIVED_RUN_CACHE_LIMIT = 4
const archivedRunCaches = new WeakMap<Store, Map<string, Promise<ArchivedRead>>>()

function archivedRunCacheOf(store: Store) {
  const existing = archivedRunCaches.get(store)
  if (existing) return existing
  const created = new Map<string, Promise<ArchivedRead>>()
  archivedRunCaches.set(store, created)
  return created
}

function archivedRun(store: Store, run: ArchivedRunDocument): Promise<ArchivedRead> {
  const archivedRunCache = archivedRunCacheOf(store)
  const boundary = ArenaTranscript.promptBoundary(run)
  const key = `${run._id}|${run.transcriptArchiveID ?? ""}|${run.archivedAt?.getTime() ?? ""}|${String(boundary)}`
  const cached = archivedRunCache.get(key)
  if (cached) {
    archivedRunCache.delete(key)
    archivedRunCache.set(key, cached)
    return cached
  }
  const loading = archivedSessions(store, run).then((payload) => readArchive(payload, run.rootSessionID, boundary))
  loading.catch(() => archivedRunCache.delete(key))
  archivedRunCache.set(key, loading)
  for (const oldest of archivedRunCache.keys()) {
    if (archivedRunCache.size <= ARCHIVED_RUN_CACHE_LIMIT) break
    archivedRunCache.delete(oldest)
  }
  return loading
}

function readArchive(
  payload: readonly unknown[],
  rootSessionID: string,
  boundary: string | undefined | null,
): ArchivedRead {
  const root = payload.find(
    (item): item is Record<string, unknown> =>
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      "sessionID" in item &&
      item.sessionID === rootSessionID,
  )
  const messages = ArenaTranscript.fromPromptMessages(archivedMessages(payload), rootSessionID, boundary)
  const parts = new Map<string, unknown>()
  for (const message of messages) {
    const list = readRecord(message)?.parts
    if (!Array.isArray(list)) continue
    for (const part of list) {
      const id = readRecord(part)?.id
      const whole = ArenaTranscript.windowPart(part)
      if (typeof id === "string" && whole && withPartPreviews(whole) !== whole) parts.set(id, whole)
    }
  }
  return {
    // `fromPrompt` stays as the guard, as for a live run: a row written after the prompt can still
    // sort before it. Images stay named, and the window fetches the ones it shows.
    thread:
      root && Array.isArray(root.messages)
        ? ArenaTranscript.withinBudget(
            ArenaTranscript.fromPrompt(ArenaTranscript.project(messages), rootSessionID, boundary),
            rootSessionID,
            boundary,
          )
        : undefined,
    permissionState: Array.isArray(root?.permissionState) ? root.permissionState : [],
    questionState: Array.isArray(root?.questionState) ? root.questionState : [],
    parts,
  }
}

/**
 * An archived run's thread as a snapshot carries it, with the root's requests still open when it was
 * archived, as stored.
 */
export async function archivedThread(store: Store, run: ArchivedRunDocument) {
  const { thread, permissionState, questionState } = await archivedRun(store, run)
  if (!thread) throw new Error(`Arena root transcript archive is missing: ${run._id}`)
  return { thread, permissionState, questionState }
}

/** One part of an archived run whole, as a window fetches what its snapshot shortened. */
export async function archivedPart(store: Store, run: ArchivedRunDocument, partID: string): Promise<unknown> {
  return (await archivedRun(store, run)).parts.get(partID)
}

export * as ArenaArchivedRun from "./archived-run"
