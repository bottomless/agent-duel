import { AssignmentRegistry, proxy, type Telemetry } from "./proxy"
import type { Store } from "./mongo"
import { isFinalState, isParkedPromotion } from "./domain"
import { join } from "node:path"
import { arenaDirectory } from "./database-upgrade"
import { ResearchUploader } from "./research"
import { MigrationWorkers } from "./research-snapshot/migration-workers"
import { HistoricalBackfill } from "./research-snapshot/historical-backfill"
import { historicalInputsAdapter } from "./research-snapshot/historical-inputs"
import { SnapshotCollector } from "./research-snapshot/collector"
import { SnapshotInputs } from "./research-snapshot/inputs"
import { readSnapshotSettings } from "./research-snapshot/policy"
import { SnapshotTransfer } from "./research-snapshot/transfer"
import { arenaCredentials, type ArenaCredentials } from "./credentials"
import { createArenaBackend, type ArenaBackend } from "./backend"
import { idleSession, KeepAlive } from "./keep-alive"
import { referencesSupported } from "./media-reference"
import type { MediaCarriage } from "./engine-runtime/request-size"
import { GlobalBus } from "@/bus/global"

export const providerID = "arena"
export const registry = new AssignmentRegistry()
export const keepAlive = new KeepAlive()
let watchingIdle = false

let persistence: Promise<Store> | undefined
let telemetry: Telemetry | undefined
let recovery: Promise<void> | undefined
let built: { readonly credentials: ArenaCredentials; readonly backend: ArenaBackend } | undefined

export function enabled(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env.OPENCODE_ARENA === "1"
}

export function setTelemetry(next: Telemetry | undefined) {
  telemetry = next
}

// What each running contestant does when its main session's step fails for good, by root session.
const runFailureHandlers = new Map<string, () => Promise<void>>()

// A handler that never settles must not hold the failure back from the model call.
const RUN_FAILURE_HANDLER_MS = 5_000

/** Registers the session's run-failure handler; the returned function removes it. */
export function onRunFailure(sessionID: string, handler: () => Promise<void>) {
  runFailureHandlers.set(sessionID, handler)
  return () => {
    if (runFailureHandlers.get(sessionID) === handler) runFailureHandlers.delete(sessionID)
  }
}

/**
 * Runs the session's handler before Core settles a step that fails without a retry: a content
 * filter, or any failure the retry policy gives up on. Never rejects, and waits at most 5 s.
 */
export async function runFailed(sessionID: string) {
  const handler = runFailureHandlers.get(sessionID)
  if (!handler) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      handler().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RUN_FAILURE_HANDLER_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function setStoreForTest(next: Store | undefined) {
  persistence = next ? Promise.resolve(next) : undefined
  recovery = undefined
}

export function recoverOnce(run: () => Promise<void>) {
  if (recovery) return recovery
  recovery = run().catch((error) => {
    recovery = undefined
    throw error
  })
  return recovery
}

/** Per home, like the store: an engine with another home never reads this engine's shells. */
export function shellLedgerDirectory() {
  return join(arenaDirectory(), "engine-shells")
}

let inputs: SnapshotInputs | undefined

/**
 * Freezes and records what the research snapshots hold beyond Git: undefined unless this engine
 * collects them (hosted, with the local store open).
 */
export function snapshotInputs() {
  return inputs
}

export function setSnapshotInputsForTest(next: SnapshotInputs | undefined) {
  inputs = next
}

async function openLocalStore() {
  const { connectLocalStore } = await import("./local-store")
  let uploader: ResearchUploader | undefined
  let collector: SnapshotCollector | undefined
  let battleUploads: import("./battle-uploads").BattleUploads | undefined
  let backfill: Promise<void> | undefined
  let historical: HistoricalBackfill | undefined
  const historicalProgress = new EventTarget()
  let historicalRevision = 0
  const backfillController = new AbortController()
  const directory = arenaDirectory()
  const credentials = arenaCredentials()
  const snapshotDirectory = join(directory, "research-snapshots")
  const local = await connectLocalStore({
    directory,
    researchPartition: credentials?.mode === "hosted" ? credentials.researchPartition : undefined,
    ...(credentials?.mode === "hosted"
      ? {
          researchSnapshots: {
            partition: credentials.researchPartition,
            accountID: credentials.researchAccountID,
            destination: credentials.researchDestination,
          },
        }
      : {}),
    onMutation: () => {
      uploader?.wake()
      collector?.wake()
      battleUploads?.wake()
    },
    onClose: async () => {
      backfillController.abort()
      // A freeze still running ends on its own; its admission fails quietly against the closed store.
      inputs = undefined
      await collector?.close()
      await uploader?.close()
      await battleUploads?.close()
      await backfill
    },
  })
  if (credentials?.mode === "hosted" && local.snapshotJobs) {
    const transfer = new SnapshotTransfer({ url: credentials.controlPlaneUrl, token: credentials.token })
    const migrationWorkers = local.historicalWorklist ? new MigrationWorkers(snapshotDirectory) : undefined
    collector = new SnapshotCollector({
      migrationWorkers,
      jobs: local.snapshotJobs,
      transfer,
      sourceID: local.sourceID,
      directory: snapshotDirectory,
      warn: (warning) => console.warn("[arena-research-snapshot] Job status", warning),
      historicalProgress: () => { historicalRevision++; historicalProgress.dispatchEvent(new Event("progress")) },
      recorded: async (turnID, side) => inputs?.flushSide(turnID, side),
    })
    const wake = collector.wake.bind(collector)
    const settings = () => readSnapshotSettings(join(snapshotDirectory, "pilot.json"))
    const inputRootsFor = (checkout: string) => settings()?.inputRootsFor(checkout) ?? []
    if (local.historicalWorklist && migrationWorkers) {
      historical = new HistoricalBackfill({
        migration: { workers: migrationWorkers, packageTurn: collector.packageHistoricalTurn.bind(collector) },
        worklist: local.historicalWorklist, jobs: local.snapshotJobs, transfer, directory: snapshotDirectory, wake,
        inputs: historicalInputsAdapter({ sourceID: local.sourceID, transfer, inputRootsFor, attachmentRoots: [join(directory, "..", "uploads")] }),
        async deniedPathsFor(checkout) {
          const current = settings()
          const policy = await transfer.policy()
          return current && policy.enabled && policy.limits ? [...(policy.deniedPaths ?? []), ...current.deniedPathsFor(checkout)] : undefined
        },
      })
    }
    inputs = new SnapshotInputs({
      directory: snapshotDirectory,
      jobs: local.snapshotJobs,
      wake,
      inputRoots: inputRootsFor,
    })
  } else inputs = undefined
  // Research is the hosted product's data; a BYOK build keeps everything local.
  if (credentials?.mode === "hosted") {
    if (!local.researchQueue) throw new Error("Hosted research queue is unavailable")
    uploader = new ResearchUploader({
      url: credentials.controlPlaneUrl,
      token: credentials.token,
      sourceID: local.sourceID,
      queue: local.researchQueue,
      warn: (warning) => console.warn("[arena-research] Upload status", warning),
    })
    // Each battle keeps uploading with its own key, whichever account is signed in.
    if (local.snapshotJobs) {
      const { BattleUploads } = await import("./battle-uploads")
      battleUploads = new BattleUploads({
        database: local.database,
        sourceID: local.sourceID,
        url: credentials.controlPlaneUrl,
        token: credentials.token,
        active: { partition: credentials.researchPartition, accountID: credentials.researchAccountID },
        transfer: new SnapshotTransfer({ url: credentials.controlPlaneUrl, token: credentials.token }),
        snapshotDirectory,
        warnResearch: (warning) => console.warn("[arena-research] Battle upload status", warning),
        warnSnapshot: (warning) => console.warn("[arena-research-snapshot] Battle job status", warning),
      })
    }
  }
  if (credentials?.mode === "hosted") {
    const accountID = credentials.researchAccountID
    backfill = (async () => {
      const signal = backfillController.signal
      let retryUnavailable = true
      let documentsDone = false
      let snapshotsDone = false
      while (!signal.aborted) {
        const revision = historicalRevision
        try {
          documentsDone ||= await local.backfillResearch(accountID, signal, { retryUnavailable })
          if (historical && (!snapshotsDone || local.snapshotJobs?.historicalBacklog())) {
            snapshotsDone = await historical.run(signal) === "done"
          }
          if (documentsDone && !historical) return
        } catch {
          console.warn("[arena-research] Historical backfill pending; will retry")
        } finally {
          retryUnavailable = false
        }
        if (signal.aborted) return
        if (historicalRevision !== revision) continue
        await new Promise<void>((resolve) => {
          const stop = () => {
            clearTimeout(timer)
            signal.removeEventListener("abort", stop)
            historicalProgress.removeEventListener("progress", stop)
            resolve()
          }
          const timer = setTimeout(stop, 60_000)
          historicalProgress.addEventListener("progress", stop, { once: true })
          timer.unref()
          signal.addEventListener("abort", stop, { once: true })
        })
      }
    })()
  }
  return local
}

export async function store() {
  if (persistence) return persistence
  persistence = openLocalStore().catch((error) => {
    persistence = undefined
    throw error
  })
  return persistence
}

export async function closeStore() {
  const current = persistence
  persistence = undefined
  recovery = undefined
  if (current) await (await current).close()
}

export async function isUnresolvedContestantSession(sessionID: string) {
  if (!enabled()) return false
  const database = await store()
  const assigned = registry.assignments.get(sessionID)
  if (assigned && !assigned.telemetry) return false
  const run = assigned
    ? await database.run(assigned.runID)
    : await database.runs.findOne({
        $or: [{ rootSessionID: sessionID }, { descendantSessionIDs: sessionID }],
      })
  if (!run) return assigned !== undefined
  const turn = await database.turn(run.turnID)
  if (!turn) return true
  return !isFinalState(turn.state)
}

export async function isBattleActiveCanonicalSession(sessionID: string) {
  if (!enabled()) return false
  const persisted = await store()
  const chat = await persisted.chatForSession(sessionID)
  if (chat?.status !== "battle_active" || chat.canonicalSessionID !== sessionID) return false
  // A promotion parked on the user still takes prompts: that prompt is how the user asks an agent
  // to resolve the thing Arena is parked on. `beginNormalTurn` allows the same state, and this
  // guard runs first, so leaving it out here refuses the send before anything can explain why.
  if (!chat.activeTurnID) return true
  const turn = await persisted.turn(chat.activeTurnID)
  return !turn || !isParkedPromotion(turn)
}

/** The control-plane routes for the startup credentials, or undefined before the daemon sent any. */
export function backend() {
  const credentials = arenaCredentials()
  if (!credentials) return undefined
  // One backend per credential set: the BYOK service checks the model catalog once per instance.
  if (built?.credentials !== credentials) {
    built = { credentials, backend: createArenaBackend(credentials, async () => (await store()).db) }
  }
  return built.backend
}

const contestantUpstream = (target: Pick<ArenaBackend, "url">) => `${target.url}/api/openrouter`

/**
 * How a contestant request will carry its images and PDFs, which its size check counts. A hosted
 * request counts references from its first call: counting media in full until an upload had
 * succeeded left images out of the first request after every start, and the prompt prefix with them.
 */
export function mediaCarriage(): MediaCarriage {
  return carriageOf(backend())
}

/** `mediaCarriage` for one backend. */
export function carriageOf(target: Pick<ArenaBackend, "url" | "mediaByReference"> | undefined): MediaCarriage {
  if (target && !target.mediaByReference) return "local"
  return target && referencesSupported(contestantUpstream(target)) ? "reference" : "inline"
}

/** End cache pings on both legacy idle events and Core's native execution lifecycle. */
export function stopIdleKeepAlive(payload: Record<string, unknown>, waits: KeepAlive = keepAlive) {
  const legacy = idleSession(payload)
  if (legacy) {
    waits.idle(legacy)
    return
  }
  if (
    payload.type !== "session.execution.succeeded" &&
    payload.type !== "session.execution.failed" &&
    payload.type !== "session.execution.interrupted" &&
    payload.type !== "session.deleted"
  )
    return
  const properties = payload.properties
  if (typeof properties !== "object" || properties === null || !("sessionID" in properties)) return
  if (typeof properties.sessionID === "string") waits.idle(properties.sessionID)
}

export async function contestantFetch(input: string | URL | Request, init?: RequestInit) {
  const target = backend()
  if (!target) {
    return Response.json(
      { error: { message: "Arena OpenRouter credentials are unavailable", type: "arena_configuration_error" } },
      { status: 503 },
    )
  }
  // A session's loop reports idle when its turn ends, by finishing, Stop, an error or the battle's end.
  if (!watchingIdle) {
    watchingIdle = true
    GlobalBus.on("event", (event) => {
      stopIdleKeepAlive(event.payload)
    })
  }
  return proxy(new Request(input, init), registry, {
    upstream: contestantUpstream(target),
    fetch: target.fetch,
    telemetry,
    keepAlive,
    mediaByReference: target.mediaByReference,
    contentFilter: runFailed,
    async spendingRefusal(assignment, limit, endsRun, target) {
      const db = await store()
      await db.recordBattleLimit(assignment.scopeID, limit, target)
      if (endsRun) await db.updateRun(assignment.runID, { spendingEnded: true })
    },
  })
}

export * as ArenaRuntime from "./runtime"
