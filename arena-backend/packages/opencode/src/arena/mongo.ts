import { MongoClient, MongoServerError, type Db } from "mongodb"
import { inheritSingleAgentTurns, inheritTurns, MAX_FORK_DEPTH } from "./fork-lineage"
import {
  isDuplicateKeyError,
  type ArenaClient,
  type ArenaCollection,
  type ArenaDb,
  type ArenaFilter,
  type ArenaRecord,
  type ArenaUpdate,
} from "@agent-duel/arena-service/collection"
import { MongoDb, type Configuration } from "@agent-duel/arena-service/mongo"
import {
  abortedResolution,
  earlyResolution,
  requireTransition,
  type AbortableState,
  type BattleState,
  type Resolution,
  type Side,
  type Vote,
  type VoteDiscardedReason,
  type DiscardReason,
  type DiscardStage,
} from "./domain"
import { ArenaActivity } from "./activity"
import { bound, boundPrepared } from "./artifact"
import type {
  ArenaEventDocument,
  ArtifactDocument,
  BattleSnapshot,
  BattleHistoryTurn,
  ChatDocument,
  CheckoutEvictionDocument,
  ComparisonDocument,
  GenerationDocument,
  GenerationRetry,
  BattleMetricsDocument,
  ReviewEventDocument,
  RunDocument,
  RunFinalizationTimings,
  SessionArchiveDocument,
  SingleAgentRatingDocument,
  SingleAgentVote,
  TurnDocument,
  ApplyBaseChoice,
  PortCursorDocument,
  ForkLineageDocument,
  MachineSleep,
} from "./records"
import type { PortCursor } from "./preview"
import { workedMs } from "./user-wait"
import { limitUpdate, type BattleLimit, type FollowUpTarget } from "./spending-limit"

const PORT_CURSOR_ID = "contestant-ports"

/** The `$min` fields that end every request in `waits` still open, at `at`. */
function openWaitEnds(waits: RunDocument["userWaits"], at: Date): Record<string, Date> {
  const open = Object.entries(waits ?? {}).filter(([, wait]) => !wait.endedAt)
  return Object.fromEntries(open.map(([requestID]) => [`userWaits.${requestID}.endedAt`, at]))
}

export type ArtifactInput = Omit<
  ArtifactDocument,
  "data" | "originalSize" | "storedSize" | "contentHash" | "truncated" | "truncationReason"
> & {
  readonly data: Uint8Array
}

export type PreparedArtifactInput = Omit<ArtifactDocument, "data" | "storedSize" | "truncated" | "truncationReason"> & {
  readonly data: Uint8Array
}

async function insertIdempotent<T extends ArenaRecord>(collection: ArenaCollection<T>, value: T) {
  return (await insertClaimed(collection, value)).value
}

async function insertClaimed<T extends ArenaRecord>(collection: ArenaCollection<T>, value: T) {
  try {
    await collection.insertOne(value)
    return { value, inserted: true as const }
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error
    const existing = await collection.findOne({ _id: value._id } as ArenaFilter<T>)
    if (!existing) throw error
    return { value: existing, inserted: false as const }
  }
}

/** The collection, calling `deleted` after each deletion through it. */
function onDelete<T extends ArenaRecord>(collection: ArenaCollection<T>, deleted: () => void): ArenaCollection<T> {
  return Object.assign(Object.create(collection) as ArenaCollection<T>, {
    deleteOne: (filter: ArenaFilter<T>) => collection.deleteOne(filter).finally(deleted),
    deleteMany: (filter: ArenaFilter<T>) => collection.deleteMany(filter).finally(deleted),
  })
}

const historyProjection = {
  _id: 1,
  turnIndex: 1,
  state: 1,
  resolution: 1,
  vote: 1,
  voteDiscardedReason: 1,
  acceptedFailedSide: 1,
  // Only a discarded turn sends its prompt: it is in no session for the chat to show.
  userPrompt: 1,
  selectedEarly: 1,
  appliedSide: 1,
  canonicalUserMessageID: 1,
  canonicalLastMessageID: 1,
  unansweredReplies: 1,
  gitApplication: 1,
  transitionEvent: 1,
  transitionTimestamps: 1,
  placement: 1,
  createdAt: 1,
  updatedAt: 1,
} satisfies Record<Exclude<keyof BattleHistoryTurn, "appliedDurationMs">, 1>

type ObservedHistory = {
  subscribers: number
  version?: string
  rows?: readonly BattleHistoryTurn[]
  pending?: Promise<readonly BattleHistoryTurn[]>
}

export class Store {
  private mutationListeners?: Set<{ listener: () => void; chatID?: string }>
  private observedHistories?: Map<string, ObservedHistory>
  onChange(listener: () => void, chatID?: string) {
    const listeners = (this.mutationListeners ??= new Set())
    const observer = { listener, chatID }
    listeners.add(observer)
    if (chatID) {
      const histories = (this.observedHistories ??= new Map())
      const history = histories.get(chatID) ?? { subscribers: 0 }
      history.subscribers++
      histories.set(chatID, history)
    }
    return () => {
      if (!listeners.delete(observer) || !chatID) return
      const history = this.observedHistories?.get(chatID)
      if (history && --history.subscribers === 0) this.observedHistories?.delete(chatID)
    }
  }
  changed(scope?: { chatID?: string; turnID?: string }) {
    if (!this.mutationListeners?.size) return
    const version = scope?.turnID ? this.db?.cacheVersion?.("turns") : undefined
    const chatID =
      scope?.chatID ??
      (version === undefined
        ? undefined
        : [...(this.observedHistories ?? [])].find(
            ([, history]) => history.version === version && history.rows?.some((turn) => turn._id === scope?.turnID),
          )?.[0])
    // Unknown ownership (including a not-yet-read new turn) still wakes every observer.
    for (const observer of this.mutationListeners ?? []) {
      if (!chatID || !observer.chatID || observer.chatID === chatID) observer.listener()
    }
  }

  private async history(chatID: string): Promise<readonly BattleHistoryTurn[]> {
    const observed = this.observedHistories?.get(chatID)
    const version = observed ? this.db?.cacheVersion?.("turns") : undefined
    if (observed && version !== undefined && observed.version === version) {
      if (observed.rows) return observed.rows
      if (observed.pending) return observed.pending
    }
    const pending = this.turns
      .find({ chatID, rewoundAt: { $exists: false } }, { projection: historyProjection })
      .sort({ turnIndex: 1 })
      .toArray()
      .then(async (rows) => {
        const applied = rows.filter((turn) => turn.state === "complete" && turn.appliedSide !== undefined)
        if (applied.length === 0) return rows
        const runs = await this.runs
          .find(
            { turnID: { $in: applied.map((turn) => turn._id) } },
            { projection: { turnID: 1, side: 1, durationMs: 1 } },
          )
          .toArray()
        const durations = new Map(runs.map((run) => [`${run.turnID}:${run.side}`, run.durationMs]))
        return rows.map((turn) => {
          const duration = turn.state === "complete" ? durations.get(`${turn._id}:${turn.appliedSide}`) : undefined
          return duration == null ? turn : { ...turn, appliedDurationMs: duration }
        })
      })
    if (!observed || version === undefined) return pending
    observed.version = version
    observed.rows = undefined
    observed.pending = pending
    try {
      const rows = await pending
      if (
        this.observedHistories?.get(chatID) === observed &&
        observed.pending === pending &&
        this.db?.cacheVersion?.("turns") === version
      )
        observed.rows = rows
      return rows
    } finally {
      if (observed.pending === pending) observed.pending = undefined
    }
  }

  async updateChat(filter: ArenaFilter<ChatDocument>, update: ArenaUpdate<ChatDocument>) {
    const result = await this.chats.updateOne(filter, update)
    if (result.modifiedCount) this.changed({ chatID: typeof filter._id === "string" ? filter._id : undefined })
    return result
  }
  async updateChatReturning(filter: ArenaFilter<ChatDocument>, update: ArenaUpdate<ChatDocument>) {
    const updated = await this.chats.findOneAndUpdate(filter, update, { returnDocument: "after" })
    if (updated) this.changed({ chatID: updated._id })
    return updated
  }
  /**
   * `chatID` names the run's chat. The recorder writes a run on every tool call, and a write that
   * names neither its chat nor a turn an open stream has read wakes every chat's stream.
   */
  async writeRun(filter: ArenaFilter<RunDocument>, update: ArenaUpdate<RunDocument>, chatID?: string) {
    const result = await this.runs.updateOne(filter, update)
    if (result.modifiedCount)
      this.changed({ chatID, turnID: typeof filter.turnID === "string" ? filter.turnID : undefined })
    return result
  }

  /** The run began waiting for the user on a question or permission request. */
  async recordUserWaitAsked(runID: string, requestID: string, at: Date, chatID?: string) {
    return this.writeRun(
      { _id: runID },
      { $min: { [`userWaits.${requestID}.askedAt`]: at }, $set: { updatedAt: at } },
      chatID,
    )
  }

  /** The user settled a question or permission request, or Core withdrew it. The first end counts. */
  async recordUserWaitEnded(runID: string, requestID: string, at: Date, chatID?: string) {
    return this.writeRun(
      { _id: runID, [`userWaits.${requestID}.askedAt`]: { $exists: true } },
      { $min: { [`userWaits.${requestID}.endedAt`]: at }, $set: { updatedAt: at } },
      chatID,
    )
  }

  /** Ends every request the run still waits on: Core withdraws an interrupted permission silently. */
  async endUserWaits(runID: string, at: Date) {
    const run = await this.runs.findOne({ _id: runID }, { projection: { userWaits: 1 } })
    const settled = openWaitEnds(run?.userWaits, at)
    if (Object.keys(settled).length === 0) return
    await this.writeRun({ _id: runID }, { $min: settled, $set: { updatedAt: at } })
  }

  /** The machine slept while these runs were pending. */
  async recordSleep(sleep: MachineSleep) {
    const result = await this.runs.updateMany(
      { runState: "pending" },
      { $set: { [`sleeps.${sleep.startedAt.getTime()}`]: sleep, updatedAt: sleep.endedAt } },
    )
    if (result.modifiedCount) this.changed()
  }

  readonly client: ArenaClient
  readonly db: ArenaDb
  readonly chats: ArenaCollection<ChatDocument>
  readonly checkoutEvictions: ArenaCollection<CheckoutEvictionDocument>
  readonly turns: ArenaCollection<TurnDocument>
  readonly runs: ArenaCollection<RunDocument>
  readonly generations: ArenaCollection<GenerationDocument>
  readonly events: ArenaCollection<ArenaEventDocument>
  readonly sessionArchives: ArenaCollection<SessionArchiveDocument>
  readonly artifacts: ArenaCollection<ArtifactDocument>
  readonly comparisons: ArenaCollection<ComparisonDocument>
  readonly reviewEvents: ArenaCollection<ReviewEventDocument>
  readonly battleMetrics: ArenaCollection<BattleMetricsDocument>
  readonly singleAgentRatings: ArenaCollection<SingleAgentRatingDocument>
  readonly portCursors: ArenaCollection<PortCursorDocument>
  readonly forkLineages: ArenaCollection<ForkLineageDocument>
  readonly artifactQueues = new Map<string, Promise<void>>()
  // What each run's artifacts store, for its budget: read from the database on the run's first write and
  // counted from there. Read on every write, it made each write of a long run slower than the last. Any
  // deletion forgets the counts, since it can free a run's budget.
  private readonly runArtifactBytes = new Map<string, number>()
  private artifactDeletions = 0

  constructor(client: ArenaClient, db: ArenaDb | Db) {
    this.client = client
    this.db = "databaseName" in db ? new MongoDb(db as Db) : db
    this.chats = this.db.collection<ChatDocument>("chats")
    this.checkoutEvictions = this.db.collection<CheckoutEvictionDocument>("checkoutEvictions")
    this.turns = this.db.collection<TurnDocument>("turns")
    this.runs = this.db.collection<RunDocument>("runs")
    this.generations = this.db.collection<GenerationDocument>("generations")
    this.events = this.db.collection<ArenaEventDocument>("events")
    this.sessionArchives = this.db.collection<SessionArchiveDocument>("sessionArchives")
    this.artifacts = onDelete(this.db.collection<ArtifactDocument>("artifacts"), () => {
      this.artifactDeletions++
      this.runArtifactBytes.clear()
    })
    this.comparisons = this.db.collection<ComparisonDocument>("comparisons")
    this.reviewEvents = this.db.collection<ReviewEventDocument>("reviewEvents")
    this.battleMetrics = this.db.collection<BattleMetricsDocument>("battleMetrics")
    this.singleAgentRatings = this.db.collection<SingleAgentRatingDocument>("singleAgentRatings")
    this.portCursors = this.db.collection<PortCursorDocument>("portCursors")
    this.forkLineages = this.db.collection<ForkLineageDocument>("forkLineages")
  }

  async initialize() {
    const ignoreMissingIndex = (error: unknown) => {
      if (error instanceof MongoServerError && (error.code === 26 || error.code === 27)) return
      throw error
    }
    await Promise.all([
      this.chats.dropIndex("repository.root_1").catch(ignoreMissingIndex),
      this.singleAgentRatings.dropIndex("sessionID_1").catch(ignoreMissingIndex),
      // Superseded when a battle became one document instead of one per side.
      this.battleMetrics.dropIndex("turnID_1_side_1").catch(ignoreMissingIndex),
      this.battleMetrics.dropIndex("canonicalSlug_1_computedAt_-1").catch(ignoreMissingIndex),
    ])
    // `terminal` was renamed to `runState`: the old name read as the PTY terminal a
    // battle can open. The field is required, so a run left under the old key fails
    // to project and the battle it belongs to cannot be opened.
    await Promise.all([
      this.runs.updateMany({ terminal: { $exists: true } }, { $rename: { terminal: "runState" } }),
      // `$rename` cannot reach into an array, so the nested copy needs a pipeline.
      this.sessionArchives.updateMany({ "sessions.terminal": { $exists: true } }, [
        {
          $set: {
            sessions: {
              $map: { input: "$sessions", in: { $mergeObjects: ["$$this", { runState: "$$this.terminal" }] } },
            },
          },
        },
        { $unset: "sessions.terminal" },
      ]),
    ])
    await Promise.all([
      this.chats.createIndex({ status: 1, updatedAt: -1 }),
      this.checkoutEvictions.createIndex({ root: 1 }, { unique: true }),
      this.chats.createIndex({ canonicalSessionID: 1 }),
      // Ownership. Every other battle collection reaches its owner through the
      // chat, so these two are the only indexes a per-user listing needs.
      this.chats.createIndex(
        { userId: 1, updatedAt: -1 },
        { partialFilterExpression: { userId: { $type: "string" } } },
      ),
      this.turns.createIndex({ chatID: 1, turnIndex: 1 }, { unique: true }),
      this.turns.createIndex({ chatID: 1, state: 1, updatedAt: -1 }),
      this.runs.createIndex({ turnID: 1, side: 1 }, { unique: true }),
      this.runs.createIndex({ forkOperationID: 1 }, { unique: true }),
      this.runs.createIndex({ moveOperationID: 1 }, { unique: true }),
      this.runs.createIndex({ rootSessionID: 1 }),
      this.runs.createIndex({ descendantSessionIDs: 1 }),
      this.runs.createIndex({ permanentRef: 1 }, { sparse: true }),
      this.generations.createIndex({ runID: 1, callIndex: 1 }, { unique: true }),
      this.generations.createIndex({ runID: 1, requestID: 1, callIndex: 1 }),
      this.generations.createIndex(
        { runID: 1, providerGenerationID: 1 },
        { unique: true, partialFilterExpression: { providerGenerationID: { $type: "string" } } },
      ),
      this.events.createIndex({ turnID: 1, sequence: 1 }, { unique: true }),
      this.events.createIndex(
        { sessionID: 1, durableSequence: 1 },
        {
          unique: true,
          partialFilterExpression: { sessionID: { $type: "string" }, durableSequence: { $type: "number" } },
        },
      ),
      this.sessionArchives.createIndex({ runID: 1 }, { unique: true }),
      this.artifacts.createIndex({ runID: 1, createdAt: 1 }, { sparse: true }),
      this.comparisons.createIndex({ turnID: 1 }, { unique: true }),
      // The rollup reads one turn's review in the order the voter produced it.
      this.reviewEvents.createIndex({ turnID: 1, offsetMs: 1 }),
      this.reviewEvents.createIndex({ userId: 1, receivedAt: -1 }, { sparse: true }),
      this.battleMetrics.createIndex({ chatID: 1, turnIndex: 1 }),
      this.battleMetrics.createIndex({ userId: 1, computedAt: -1 }, { sparse: true }),
      this.battleMetrics.createIndex({ computedAt: -1 }),
      this.singleAgentRatings.createIndex({ sessionID: 1, messageID: 1 }, { unique: true }),
      this.singleAgentRatings.createIndex({ sessionID: 1, createdAt: -1 }),
      this.singleAgentRatings.createIndex(
        { userId: 1, createdAt: -1 },
        { partialFilterExpression: { userId: { $type: "string" } } },
      ),
    ])
    await Promise.all([
      this.turns.updateMany({ resolution: { $exists: true } }, { $unset: { endedEarly: "", benchmarkEligible: "" } }),
      this.turns.updateMany({ "resolution.kind": "early" }, { $set: { selectedEarly: true } }),
      this.turns.updateMany({ "resolution.kind": "vote" }, { $set: { selectedEarly: false } }),
      this.turns.updateMany({ "resolution.kind": { $in: ["stopped", "aborted"] } }, { $unset: { selectedEarly: "" } }),
    ])
  }

  async close() {
    this.mutationListeners?.clear()
    this.observedHistories?.clear()
    await this.client.close()
  }

  async createChat(chat: ChatDocument) {
    if (await this.checkoutEvictions.findOne({ root: chat.canonicalCheckout?.root ?? chat.repository.root })) {
      throw new Error("Arena checkout is currently being evicted")
    }
    const result = await insertIdempotent(this.chats, chat)
    this.changed({ chatID: chat._id })
    return result
  }

  async claimCheckoutEviction(root: string) {
    return insertClaimed(this.checkoutEvictions, {
      _id: `checkout|${root}`,
      root,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  }

  async checkoutEviction(root: string) {
    return this.checkoutEvictions.findOne({ root })
  }

  /** The cursor `sequentialAllocator` (`preview.ts`) reads, kept across engine restarts. */
  portCursor(): PortCursor {
    return {
      read: async () => (await this.portCursors.findOne({ _id: PORT_CURSOR_ID }))?.next,
      write: async (next) => {
        await this.portCursors.replaceOne(
          { _id: PORT_CURSOR_ID },
          { _id: PORT_CURSOR_ID, next, updatedAt: new Date() },
          { upsert: true },
        )
      },
    }
  }

  async releaseCheckoutEviction(root: string) {
    await this.checkoutEvictions.deleteOne({ root })
    this.changed()
  }

  async chat(chatID: string) {
    return this.chats.findOne({ _id: chatID })
  }

  async chatForSession(sessionID: string) {
    const direct = await this.chats.findOne({ canonicalSessionID: sessionID })
    if (direct) return direct

    const source = await this.turns.findOne({ sourceCanonicalSessionID: sessionID })
    if (source) return this.chats.findOne({ _id: source.chatID })

    const run = await this.runs.findOne({
      $or: [{ rootSessionID: sessionID }, { descendantSessionIDs: sessionID }],
    })
    if (!run) return undefined
    const turn = await this.turns.findOne({ _id: run.turnID })
    if (!turn) return undefined
    return this.chats.findOne({ _id: turn.chatID })
  }

  async activity(sessionIDs: readonly string[]): Promise<ArenaActivity.Record[]> {
    if (sessionIDs.length === 0) return []
    const chatProjection = { _id: 1, canonicalSessionID: 1, activeTurnID: 1, status: 1, repository: 1 }
    const direct = await this.chats
      .find({ canonicalSessionID: { $in: [...sessionIDs] } }, { projection: chatProjection })
      .toArray()
    const bySession = new Map(direct.map((chat) => [chat.canonicalSessionID, chat]))
    const missing = sessionIDs.filter((id) => !bySession.has(id))
    // A winner can replace the canonical session. Resolve old native handles in one
    // batch, preserving the same ownership lookup as chatForSession.
    const sources = await this.turns
      .find({ sourceCanonicalSessionID: { $in: missing } }, { projection: { chatID: 1, sourceCanonicalSessionID: 1 } })
      .sort({ updatedAt: -1 })
      .toArray()
    const chatForSource = new Map<string, string>()
    for (const turn of sources) {
      if (!chatForSource.has(turn.sourceCanonicalSessionID))
        chatForSource.set(turn.sourceCanonicalSessionID, turn.chatID)
    }
    const runSessions = missing.filter((id) => !chatForSource.has(id))
    const owners = await this.runs
      .find(
        { $or: [{ rootSessionID: { $in: runSessions } }, { descendantSessionIDs: { $in: runSessions } }] },
        { projection: { turnID: 1, rootSessionID: 1, descendantSessionIDs: 1 } },
      )
      .toArray()
    const ownerTurns = await this.turns
      .find({ _id: { $in: owners.map((run) => run.turnID) } }, { projection: { _id: 1, chatID: 1 } })
      .toArray()
    const ownerChats = new Map(ownerTurns.map((turn) => [turn._id, turn.chatID]))
    for (const run of owners) {
      const chatID = ownerChats.get(run.turnID)
      if (!chatID) continue
      for (const id of [run.rootSessionID, ...run.descendantSessionIDs]) {
        if (runSessions.includes(id)) chatForSource.set(id, chatID)
      }
    }
    const indirect = await this.chats
      .find({ _id: { $in: [...chatForSource.values()] } }, { projection: chatProjection })
      .toArray()
    const chats = new Map([...direct, ...indirect].map((chat) => [chat._id, chat]))
    for (const [sessionID, chatID] of chatForSource) {
      const chat = chats.get(chatID)
      if (chat) bySession.set(sessionID, chat)
    }
    const activeTurnIDs = [...chats.values()].flatMap((chat) => (chat.activeTurnID ? [chat.activeTurnID] : []))
    const idleChatIDs = [...chats.values()].filter((chat) => !chat.activeTurnID).map((chat) => chat._id)
    const candidateTurns = (
      await Promise.all([
        this.turns.find({ _id: { $in: activeTurnIDs } }).toArray(),
        ...idleChatIDs.map((chatID) =>
          this.turns
            .find({ chatID, rewoundAt: { $exists: false } })
            .sort({ turnIndex: -1 })
            .limit(1)
            .toArray(),
        ),
      ])
    ).flat()
    const turns = [...candidateTurns]
      .sort((a, b) => a.chatID.localeCompare(b.chatID) || b.turnIndex - a.turnIndex)
      .filter((turn, index, all) => index === 0 || turn.chatID !== all[index - 1]!.chatID)
    const byChat = new Map(turns.map((turn) => [turn.chatID, turn]))
    const runs = await this.runs
      .find(
        { turnID: { $in: turns.map((turn) => turn._id) } },
        {
          projection: {
            _id: 1,
            turnID: 1,
            side: 1,
            rootSessionID: 1,
            descendantSessionIDs: 1,
            worktree: 1,
            runState: 1,
            readyAt: 1,
            startedAt: 1,
            completedAt: 1,
            diff: 1,
          },
        },
      )
      .sort({ side: 1 })
      .toArray()
    const comparisons = await this.comparisons
      .find({
        _id: { $in: turns.flatMap((turn) => (turn.comparisonID ? [turn.comparisonID] : [])) },
        state: "complete",
      })
      .toArray()
      .then((items) =>
        items.map((item) => ({ _id: item._id, turnID: item.turnID, output: item.output?.slice(0, 4096) ?? "" })),
      )
    const byComparison = new Map(comparisons.map((comparison) => [comparison._id, comparison]))
    const spans = await this.contributionSpans([...chats.values()])
    return sessionIDs.flatMap((sessionID) => {
      const chat = bySession.get(sessionID)
      if (!chat || chat.status === "archived") return []
      const turn = byChat.get(chat._id) ?? null
      const comparison = turn?.comparisonID ? byComparison.get(turn.comparisonID) : undefined
      const summary =
        turn?.comparisonState === "complete" && comparison?.turnID === turn._id ? comparison.output : undefined
      const contribution = spans.get(chat._id)
      return [
        {
          sessionID,
          chat,
          turn,
          summary,
          ...(contribution ? { contribution } : {}),
          runs: runs.filter((run) => run.turnID === turn?._id),
        },
      ]
    })
  }

  /**
   * Where each chat's own work starts and ends, as two tree ids.
   *
   * A workspace's diff stat is read off its checkout, and several chats can share one checkout,
   * so every one of them reports the same number. These two anchors are what a chat changed on
   * its own: the tree its first battle froze, and the newest result from either an applied battle
   * or a later normal turn. Both are already written -- the span is a lookup, and the diff between
   * them is one git call the service memoizes per chat.
   *
   * A chat with no applied turn has no span, and the checkout's number stands in. That covers a
   * chat that has only ever run with Battle off: those turns fold straight into the canonical
   * spine without a turn record, so there is nothing here to anchor to.
   */
  private async contributionSpans(chats: readonly Pick<ChatDocument, "_id" | "canonicalSessionID">[]) {
    const spans = new Map<string, { base: string; result: string }>()
    if (chats.length === 0) return spans
    const chatIDs = chats.map((chat) => chat._id)
    const [firsts, applied, normalResults] = await Promise.all([
      this.turns
        .find(
          { chatID: { $in: chatIDs }, turnIndex: 0 },
          { projection: { chatID: 1, frozenBaseSHA: 1, baseSnapshot: 1 } },
        )
        .toArray(),
      Promise.all(
        chatIDs.map((chatID) =>
          this.turns
            .find(
              { chatID, "gitApplication.state": "applied", rewoundAt: { $exists: false } },
              { projection: { chatID: 1, turnIndex: 1, appliedSide: 1, runIDs: 1 } },
            )
            .sort({ turnIndex: -1 })
            .limit(1)
            .toArray(),
        ),
      ).then((turns) => turns.flat()),
      this.singleAgentRatings
        .find(
          {
            sessionID: { $in: chats.map((chat) => chat.canonicalSessionID) },
            completedAt: { $exists: true },
            precedingTurnCount: { $exists: true },
            resultTree: { $exists: true },
          },
          { projection: { sessionID: 1, precedingTurnCount: 1, resultTree: 1 } },
        )
        .sort({ sessionID: 1, createdAt: -1, _id: -1 })
        .toArray(),
    ])
    const latestApplied = new Map<string, (typeof applied)[number]>()
    for (const turn of applied) if (!latestApplied.has(turn.chatID)) latestApplied.set(turn.chatID, turn)
    const winnerIDs = [...latestApplied.values()].flatMap((turn) =>
      turn.appliedSide ? [turn.runIDs[turn.appliedSide]] : [],
    )
    if (winnerIDs.length === 0) return spans
    const winners = await this.runs
      .find({ _id: { $in: winnerIDs } }, { projection: { _id: 1, finalTree: 1 } })
      .toArray()
    const treeByRun = new Map(winners.map((run) => [run._id, run.finalTree]))
    const baseByChat = new Map(
      firsts.map((turn) => [turn.chatID, turn.baseSnapshot?.tree ?? turn.frozenBaseSHA] as const),
    )
    const latestNormalBySession = new Map<string, (typeof normalResults)[number]>()
    for (const result of normalResults) {
      if (!latestNormalBySession.has(result.sessionID)) latestNormalBySession.set(result.sessionID, result)
    }
    const sessionByChat = new Map(chats.map((chat) => [chat._id, chat.canonicalSessionID] as const))
    for (const [chatID, turn] of latestApplied) {
      const base = baseByChat.get(chatID)
      const winnerTree = turn.appliedSide ? treeByRun.get(turn.runIDs[turn.appliedSide]) : undefined
      const normal = latestNormalBySession.get(sessionByChat.get(chatID) ?? "")
      const result =
        normal?.resultTree !== undefined &&
        normal.precedingTurnCount !== undefined &&
        normal.precedingTurnCount > turn.turnIndex
          ? normal.resultTree
          : winnerTree
      if (base && result) spans.set(chatID, { base, result })
    }
    return spans
  }

  async createTurn(turn: TurnDocument) {
    const result = await insertIdempotent(this.turns, turn)
    this.changed({ chatID: turn.chatID })
    return result
  }

  /**
   * A rewind deletes the canonical messages from a prompt on, and the battle turns whose prompt
   * went with them leave the chat. A battle after a removed one is gone too, also one whose prompt
   * never reached the canonical session (it failed, or was discarded). The active turn is left to
   * its own lifecycle. Nothing is deleted: votes and metrics stay for research.
   */
  async markRewoundTurns(chatID: string, survivingMessageIDs: ReadonlySet<string>) {
    const chat = await this.chats.findOne({ _id: chatID }, { projection: { activeTurnID: 1 } })
    const turns = await this.turns
      .find(
        { chatID, rewoundAt: { $exists: false } },
        { projection: { _id: 1, turnIndex: 1, canonicalUserMessageID: 1 } },
      )
      .sort({ turnIndex: 1 })
      .toArray()
    const first = turns.find(
      (turn) => turn.canonicalUserMessageID !== undefined && !survivingMessageIDs.has(turn.canonicalUserMessageID),
    )
    if (!first) return []
    const removed = turns
      .filter((turn) =>
        turn._id === chat?.activeTurnID
          ? false
          : turn.canonicalUserMessageID !== undefined
            ? !survivingMessageIDs.has(turn.canonicalUserMessageID)
            : turn.turnIndex > first.turnIndex,
      )
      .map((turn) => turn._id)
    if (removed.length === 0) return []
    await this.turns.updateMany(
      { _id: { $in: removed }, rewoundAt: { $exists: false } },
      { $set: { rewoundAt: new Date() } },
    )
    this.changed({ chatID })
    return removed
  }

  async claimSingleAgentRating(rating: SingleAgentRatingDocument) {
    const result = await insertClaimed(this.singleAgentRatings, rating)
    this.changed()
    return result
  }

  /**
   * A rating can be written before its chat exists, because a plain prompt
   * assigns a contestant without one. Claim those for the chat's owner when the
   * chat arrives; ratings that already name an owner are left alone.
   */
  async adoptSessionRatings(sessionID: string, userId: string) {
    await this.singleAgentRatings.updateMany(
      { sessionID, userId: { $exists: false } },
      { $set: { userId, updatedAt: new Date() } },
    )
  }

  singleAgentRating(sessionID: string, messageID: string) {
    return this.singleAgentRatings.findOne({ sessionID, messageID })
  }

  singleAgentRatingByID(sessionID: string, ratingID: string) {
    return this.singleAgentRatings.findOne({ _id: ratingID, sessionID })
  }

  latestSingleAgentRating(sessionID: string) {
    return this.singleAgentRatings.find({ sessionID }).sort({ createdAt: -1, _id: -1 }).limit(1).next()
  }

  pendingSingleAgentRating(sessionID: string) {
    return this.singleAgentRatings.findOne({
      sessionID,
      modelSize: "frontier",
      vote: { $exists: false },
      stoppedAt: { $exists: false },
    })
  }

  snapshotSingleAgentRating(sessionID: string) {
    return this.singleAgentRatings
      .find({
        sessionID,
        modelSize: "frontier",
        vote: { $exists: false },
        stoppedAt: { $exists: false },
      })
      .sort({ createdAt: 1, _id: 1 })
      .limit(1)
      .next()
      .then((pending) => pending ?? this.latestSingleAgentRating(sessionID))
  }

  async completeSingleAgentRating(input: { sessionID: string; messageID: string; stopped?: boolean; at?: Date }) {
    const at = input.at ?? new Date()
    const updated = await this.singleAgentRatings.findOneAndUpdate(
      { sessionID: input.sessionID, messageID: input.messageID, completedAt: { $exists: false } },
      { $set: { completedAt: at, updatedAt: at, ...(input.stopped ? { stoppedAt: at } : {}) } },
      { returnDocument: "after" },
    )
    if (updated) this.changed()
    if (updated) return updated
    const current = await this.singleAgentRatings.findOne({
      sessionID: input.sessionID,
      messageID: input.messageID,
    })
    if (!current) throw new Error(`Arena single-agent pass not found: ${input.messageID}`)
    return current
  }

  async abandonSingleAgentRating(input: { sessionID: string; messageID: string }) {
    const result = await this.singleAgentRatings.deleteOne({
      sessionID: input.sessionID,
      messageID: input.messageID,
      vote: { $exists: false },
    })
    if ((result.deletedCount ?? 0) > 0) this.changed()
  }

  async recordSingleAgentResult(input: {
    sessionID: string
    messageID: string
    precedingTurnCount: number
    resultTree: string
  }) {
    const updated = await this.singleAgentRatings.findOneAndUpdate(
      {
        sessionID: input.sessionID,
        messageID: input.messageID,
        completedAt: { $exists: true },
      },
      {
        $set: {
          precedingTurnCount: input.precedingTurnCount,
          resultTree: input.resultTree,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena single-agent pass not found: ${input.messageID}`)
    this.changed()
    return updated
  }

  async recordSingleAgentVote(input: {
    sessionID: string
    ratingID: SingleAgentRatingDocument["_id"]
    vote: SingleAgentVote
    model: string
    participantID?: string
    at?: Date
  }) {
    const at = input.at ?? new Date()
    const current = await this.singleAgentRatingByID(input.sessionID, input.ratingID)
    if (!current) throw new Error(`Arena single-agent rating not found: ${input.ratingID}`)
    if (!current.completedAt) throw new Error("Arena single-agent pass is not complete")
    const updated = await this.singleAgentRatings.findOneAndUpdate(
      {
        _id: input.ratingID,
        sessionID: input.sessionID,
        completedAt: { $exists: true },
        vote: { $exists: false },
      },
      {
        $set: {
          vote: input.vote,
          "assignment.model": input.model,
          ...(input.participantID ? { voteParticipantID: input.participantID } : {}),
          voteAt: at,
          revealAt: at,
          updatedAt: at,
        },
      },
      { returnDocument: "after" },
    )
    if (updated) {
      this.changed()
      return updated
    }
    const recorded = await this.singleAgentRatings.findOne({ _id: input.ratingID })
    if (!recorded) throw new Error(`Arena single-agent rating not found: ${input.ratingID}`)
    if (recorded.vote === input.vote) return recorded
    throw new Error("Arena single-agent rating has already been recorded")
  }

  async claimTurn(turn: TurnDocument) {
    const result = await insertClaimed(this.turns, turn)
    this.changed({ chatID: turn.chatID })
    return result
  }

  async saveRun(run: RunDocument) {
    const result = await insertIdempotent(this.runs, run)
    this.changed({ turnID: run.turnID })
    return result
  }

  async run(runID: string) {
    return this.runs.findOne({ _id: runID })
  }

  async runsForTurn(turnID: string) {
    return this.runs.find({ turnID }).sort({ side: 1 }).toArray()
  }

  async runsForChat(chatID: string) {
    const turnIDs = (await this.turns.find({ chatID }, { projection: { _id: 1 } }).toArray()).map((turn) => turn._id)
    if (turnIDs.length === 0) return []
    return this.runs.find({ turnID: { $in: turnIDs } }).toArray()
  }

  // Every worktree this chat has ever used. A contestant transcript can reference an earlier turn's
  // worktree, so canonicalizing paths needs the full set rather than just the turn being promoted.
  async worktreesForChat(chatID: string) {
    const turnIDs = (await this.turns.find({ chatID }, { projection: { _id: 1 } }).toArray()).map((turn) => turn._id)
    if (turnIDs.length === 0) return []
    const runs = await this.runs.find({ turnID: { $in: turnIDs } }, { projection: { worktree: 1 } }).toArray()
    return [...new Set(runs.map((run) => run.worktree).filter((worktree) => !!worktree))]
  }

  async updateRun(runID: string, patch: Partial<Omit<RunDocument, "_id" | "turnID" | "side">>) {
    const updatedAt = patch.updatedAt ?? new Date()
    const updated = await this.runs.findOneAndUpdate(
      { _id: runID },
      { $set: { ...patch, updatedAt } },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena run not found: ${runID}`)
    this.changed({ turnID: updated.turnID })
    return updated
  }

  async recordRunFinalizationTimings(runID: string, timings: RunFinalizationTimings) {
    // Stop measures the cancel calls and prompt wait independently. Neither writer can replace
    // the other's fields, even when a runner finishes before the cancel call acknowledges.
    const fields = Object.fromEntries(
      Object.entries(timings).map(([key, value]) => [`finalizationTimings.${key}`, value]),
    )
    const updated = await this.runs.findOneAndUpdate(
      { _id: runID },
      {
        $set: { ...fields, updatedAt: new Date() },
        ...(!timings.failedStep ? { $unset: { "finalizationTimings.failedStep": "" } } : {}),
      },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena run not found: ${runID}`)
    this.changed({ turnID: updated.turnID })
    return updated.finalizationTimings
  }

  /**
   * Reopen a settled battle for the sides that go on. A Retry also reopens a battle parked after
   * its result could not be saved (`from: "awaiting_stop_resolution"`).
   */
  async claimReplyContinuation(
    turnID: string,
    sides: readonly Side[],
    from: "awaiting_vote" | "awaiting_stop_resolution" = "awaiting_vote",
    at = new Date(),
  ) {
    requireTransition(from, "running")
    const current = await this.turns.findOne({ _id: turnID })
    if (!current) throw new Error(`Arena turn not found: ${turnID}`)
    if (current.state !== from || current.resolution) {
      return { turn: current, claimed: false as const, comparisonID: current.comparisonID }
    }
    // Restoring released worktrees can fail before a single run is reset. Keep the vote
    // and comparison intact, but never undo a Stop or a later claim.
    const prior = {
      state: from,
      finalizedSides: current.finalizedSides ?? [],
      selectableSides: current.selectableSides ?? [],
      comparisonState: current.comparisonState,
      comparisonID: current.comparisonID,
      transitionTimestamps: { ...current.transitionTimestamps },
    }
    const rollback = async () => {
      const restored = await this.turns.findOneAndUpdate(
        { _id: turnID, state: "running", "transitionTimestamps.running": at, resolution: { $exists: false } },
        { $set: { ...prior, updatedAt: new Date() } },
        { returnDocument: "after" },
      )
      if (restored) this.changed({ chatID: restored.chatID })
    }
    const updated = await this.turns.findOneAndUpdate(
      { _id: turnID, state: from, resolution: { $exists: false } },
      {
        $set: {
          state: "running",
          comparisonState: "pending",
          updatedAt: at,
          "transitionTimestamps.running": at,
        },
        $unset: { comparisonID: "" },
        $inc: { decisionRevision: 1 },
        $pullAll: {
          finalizedSides: [...sides],
          selectableSides: [...sides],
        },
      },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    if (updated) return { turn: updated, claimed: true as const, comparisonID: prior.comparisonID, rollback }
    const latest = await this.turns.findOne({ _id: turnID })
    if (!latest) throw new Error(`Arena turn not found: ${turnID}`)
    return { turn: latest, claimed: false as const, comparisonID: latest.comparisonID }
  }

  async claimRunningReplyContinuation(turnID: string, sides: readonly Side[], at = new Date()) {
    const updated = await this.turns.findOneAndUpdate(
      {
        _id: turnID,
        state: "running",
        resolution: { $exists: false },
        finalizedSides: { $all: [...sides] },
      },
      {
        $set: { updatedAt: at },
        $inc: { decisionRevision: 1 },
        $pullAll: {
          finalizedSides: [...sides],
          selectableSides: [...sides],
        },
      },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    if (updated) return { turn: updated, claimed: true as const, comparisonID: undefined }
    const current = await this.turns.findOne({ _id: turnID })
    if (!current) throw new Error(`Arena turn not found: ${turnID}`)
    return { turn: current, claimed: false as const, comparisonID: undefined }
  }

  // The other contestant may finish during a restore. Merge only the sides we claimed
  // back into the running turn, preserving that result and any intervening Stop.
  async restoreRunningReplySides(turn: TurnDocument, runs: readonly RunDocument[]) {
    const restored = await this.turns.findOneAndUpdate(
      {
        _id: turn._id,
        state: "running",
        "transitionTimestamps.running": turn.transitionTimestamps.running,
        resolution: { $exists: false },
      },
      {
        $addToSet: {
          finalizedSides: { $each: runs.map((run) => run.side) },
          selectableSides: { $each: runs.filter((run) => run.selectable).map((run) => run.side) },
        },
        $set: { updatedAt: new Date() },
      },
      { returnDocument: "after" },
    )
    if (restored) this.changed({ chatID: restored.chatID })
    return restored
  }

  async claimTurnFinalization(turnID: string, at = new Date()) {
    requireTransition("running", "finalizing")
    const updated = await this.turns.findOneAndUpdate(
      {
        _id: turnID,
        state: "running",
        resolution: { $exists: false },
        finalizedSides: { $all: ["a", "b"] },
      },
      {
        $set: {
          state: "finalizing",
          updatedAt: at,
          "transitionTimestamps.finalizing": at,
        },
      },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    if (updated) return { turn: updated, claimed: true as const }
    const current = await this.turns.findOne({ _id: turnID })
    if (!current) throw new Error(`Arena turn not found: ${turnID}`)
    return { turn: current, claimed: false as const }
  }

  async resetRunForReply(runID: string, at = new Date()) {
    const run = await this.runs.findOne({ _id: runID })
    if (!run) throw new Error(`Arena run not found: ${runID}`)
    if (run.transcriptArchiveID) {
      const manifest = await this.sessionArchives.findOne({ _id: run.transcriptArchiveID, runID })
      if (manifest?.artifactIDs.length) await this.artifacts.deleteMany({ _id: { $in: [...manifest.artifactIDs] } })
      await this.sessionArchives.deleteOne({ _id: run.transcriptArchiveID, runID })
    }
    // The request that ended counts toward the run's time whether it completed or failed, less the
    // time it waited for the user or the machine slept. The new request's `startedAt` replaces its
    // own, so this is the last moment it can be measured. A request it still waited on ended with it.
    const ended = run.startedAt && run.completedAt ? workedMs(run, run.startedAt, run.completedAt) : 0
    const settled = openWaitEnds(run.userWaits, run.completedAt ?? at)
    const updated = await this.runs.findOneAndUpdate(
      { _id: runID },
      {
        $set: {
          runState: "pending",
          durationMs: null,
          priorDurationMs: (run.priorDurationMs ?? 0) + ended,
          selectable: false,
          startedAt: at,
          updatedAt: at,
        },
        ...(Object.keys(settled).length > 0 ? { $min: settled } : {}),
        $unset: {
          error: "",
          errorBeforeSave: "",
          waitingForFile: "",
          waitingForCommand: "",
          failure: "",
          errorRetryable: "",
          completedAt: "",
          terminalAssistantMessageID: "",
          archivedAt: "",
          transcriptArchiveID: "",
          archiveComplete: "",
          finalizedAt: "",
          finalizationTimings: "",
          suggestedTitle: "",
          // One target's allowance can end a run while the other still takes replies.
          spendingEnded: "",
        },
      },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena run not found: ${runID}`)
    this.changed({ turnID: updated.turnID })
    return updated
  }

  async clearComparison(turnID: string, comparisonID?: string) {
    const comparison = comparisonID
      ? await this.comparisons.findOne({ _id: comparisonID, turnID })
      : await this.comparisons.findOne({ turnID })
    const artifactIDs = [
      `${turnID}|comparison-base-to-a`,
      `${turnID}|comparison-base-to-b`,
      `${turnID}|comparison-a-to-b`,
      comparison?.requestArtifactID,
      comparison?.responseArtifactID,
    ].filter((id): id is string => !!id)
    if (artifactIDs.length) await this.artifacts.deleteMany({ _id: { $in: artifactIDs } })
    if (comparison) {
      await this.comparisons.deleteOne({ _id: comparison._id, turnID })
      this.changed({ turnID })
    }
  }

  /**
   * Claims a failed comparison for a retry. The turn and its record both read `running` before the
   * press is answered: the app reads the record's state first, so a record left `failed` kept the
   * Retry button up for the whole retry and every further press failed. Of two racing presses, only
   * one claims the turn. The record keeps its error and artifacts until the retry overwrites them.
   */
  async claimComparisonRetry(turnID: string, at = new Date()) {
    const claimed = await this.turns.findOneAndUpdate(
      { _id: turnID, comparisonState: "failed" },
      { $set: { comparisonState: "running", updatedAt: at } },
      { returnDocument: "after" },
    )
    if (!claimed) {
      const current = await this.turns.findOne({ _id: turnID })
      if (!current) throw new Error(`Arena turn not found: ${turnID}`)
      return { turn: current, claimed: false as const }
    }
    if (claimed.comparisonID) {
      await this.comparisons.updateOne(
        { _id: claimed.comparisonID, state: "failed" },
        { $set: { state: "running", updatedAt: at } },
      )
    }
    this.changed({ chatID: claimed.chatID, turnID })
    return { turn: claimed, claimed: true as const }
  }

  /** Puts a claimed retry that ended before its record was settled back to `failed`, record first. */
  async releaseComparisonRetry(turnID: string, comparisonID: string | undefined) {
    if (comparisonID) {
      await this.comparisons.updateOne(
        { _id: comparisonID, state: "running" },
        { $set: { state: "failed", updatedAt: new Date() } },
      )
    }
    return this.updateTurn(turnID, { comparisonState: "failed" })
  }

  async addDescendant(runID: string, sessionID: string, chatID?: string) {
    const updated = await this.runs.findOneAndUpdate(
      { _id: runID },
      { $addToSet: { descendantSessionIDs: sessionID }, $set: { updatedAt: new Date() } },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena run not found: ${runID}`)
    this.changed({ chatID, turnID: updated.turnID })
    return updated
  }

  async recordGenerationRetry(runID: string, retry: GenerationRetry, chatID?: string) {
    const updated = await this.runs.findOneAndUpdate(
      { _id: runID },
      { $addToSet: { retries: retry }, $set: { updatedAt: new Date() } },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena run not found: ${runID}`)
    this.changed({ chatID, turnID: updated.turnID })
    return updated
  }

  async addResolvedProvider(runID: string, provider: string) {
    const updated = await this.runs.findOneAndUpdate(
      { _id: runID },
      { $addToSet: { resolvedProviders: provider }, $set: { updatedAt: new Date() } },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena run not found: ${runID}`)
    this.changed({ turnID: updated.turnID })
    return updated
  }

  saveGeneration(generation: GenerationDocument) {
    return insertIdempotent(this.generations, generation)
  }

  /**
   * Wakes no stream: no control read includes a generation, and the proxy writes each model request's
   * generation three times or more, which woke every open chat's stream.
   */
  async updateGeneration(
    generationID: string,
    patch: Partial<Omit<GenerationDocument, "_id" | "runID" | "callIndex">>,
  ) {
    const updated = await this.generations.findOneAndUpdate(
      { _id: generationID },
      { $set: patch },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena generation not found: ${generationID}`)
    return updated
  }

  async accumulateRunUsage(runID: string, usage: NonNullable<GenerationDocument["usage"]>) {
    const increments = {
      "usage.promptTokens": usage.promptTokens,
      "usage.completionTokens": usage.completionTokens,
      "usage.reasoningTokens": usage.reasoningTokens,
      "usage.totalTokens": usage.totalTokens,
      "usage.cacheReadTokens": usage.cacheReadTokens,
      "usage.cacheWriteTokens": usage.cacheWriteTokens,
      "usage.cost": usage.cost,
      "usage.attempts": usage.attempts,
      "usage.latencyMs": usage.latencyMs,
    }
    const options = { returnDocument: "after" as const }
    const unknownUpdate: ArenaUpdate<RunDocument> = {
      $inc: increments,
      $set: { updatedAt: new Date() },
      $unset: { "usage.upstreamInferenceCost": "" },
    }
    let updated =
      usage.upstreamInferenceCost === undefined
        ? await this.runs.findOneAndUpdate({ _id: runID }, unknownUpdate, options)
        : await this.runs.findOneAndUpdate(
            {
              _id: runID,
              $or: [
                { usage: { $exists: false } },
                { "usage.attempts": 0 },
                { "usage.upstreamInferenceCost": { $exists: true } },
              ],
            },
            {
              $inc: { ...increments, "usage.upstreamInferenceCost": usage.upstreamInferenceCost },
              $set: { updatedAt: new Date() },
            },
            options,
          )
    if (!updated && usage.upstreamInferenceCost !== undefined) {
      updated = await this.runs.findOneAndUpdate({ _id: runID }, unknownUpdate, options)
    }
    if (!updated) throw new Error(`Arena run not found: ${runID}`)
    this.changed({ turnID: updated.turnID })
    return updated
  }

  saveSessionArchive(archive: SessionArchiveDocument) {
    return insertIdempotent(this.sessionArchives, archive)
  }

  /**
   * Saves a skipped comparison only while its turn is still skipped. A reply, retry or resume that
   * claimed the turn while the title request was out resets its comparison, and this late record
   * must not land on the turn's next comparison.
   */
  async saveSkippedComparison(comparison: ComparisonDocument) {
    const updated = await this.turns.findOneAndUpdate(
      { _id: comparison.turnID, comparisonState: "skipped" },
      { $set: { comparisonID: comparison._id, updatedAt: new Date() } },
      { returnDocument: "after" },
    )
    if (!updated) return undefined
    const saved = await insertIdempotent(this.comparisons, comparison)
    this.changed({ chatID: updated.chatID, turnID: comparison.turnID })
    return saved
  }

  async saveComparison(comparison: ComparisonDocument) {
    const result = await insertIdempotent(this.comparisons, comparison)
    this.changed({ turnID: comparison.turnID })
    return result
  }

  async updateComparison(
    comparisonID: string,
    patch: Partial<Omit<ComparisonDocument, "_id" | "turnID" | "model" | "provider">>,
  ) {
    const updatedAt = patch.updatedAt ?? new Date()
    const updated = await this.comparisons.findOneAndUpdate(
      { _id: comparisonID },
      { $set: { ...patch, updatedAt } },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena comparison not found: ${comparisonID}`)
    this.changed({ turnID: updated.turnID })
    return updated
  }

  /** `chatID` as for `writeRun`: a coalesced part is saved again on every update. */
  async saveEvent(event: ArenaEventDocument, chatID?: string) {
    if (!event.snapshotKey) return insertIdempotent(this.events, event)
    const claimed = await insertClaimed(this.events, {
      ...event,
      firstSequence: event.sequence,
      firstReceivedAt: event.receivedAt,
      updateCount: 1,
      duplicateCount: 0,
    })
    if (claimed.inserted) return claimed.value
    const duplicate = claimed.value.contentHash === event.contentHash
    const {
      _id,
      firstSequence: _firstSequence,
      firstReceivedAt: _firstReceivedAt,
      updateCount: _updateCount,
      duplicateCount: _duplicateCount,
      ...latest
    } = event
    const updated = await this.events.findOneAndUpdate(
      { _id },
      {
        $set: latest,
        $inc: { updateCount: 1, ...(duplicate ? { duplicateCount: 1 } : {}) },
      },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena event snapshot upsert failed: ${_id}`)
    this.changed({ chatID, turnID: updated.turnID })
    return updated
  }

  async transitionTurn(turnID: string, to: BattleState, at = new Date()) {
    for (const _attempt of [0, 1, 2]) {
      const current = await this.turns.findOne({ _id: turnID })
      if (!current) throw new Error(`Arena turn not found: ${turnID}`)
      if (current.state === to) return current
      requireTransition(current.state, to)
      const updated = await this.turns.findOneAndUpdate(
        { _id: turnID, state: current.state },
        {
          $set: {
            state: to,
            updatedAt: at,
            [`transitionTimestamps.${to}`]: at,
            // A stopped battle ends at Keep or Discard and never gets a summary. In the same write,
            // so the decision never shows one on its way and a restart cannot find it pending.
            ...(to === "stopping" ? { comparisonState: "skipped" as const } : {}),
          },
        },
        { returnDocument: "after" },
      )
      if (updated) this.changed({ chatID: updated.chatID })
      if (updated) return updated
    }
    throw new Error(`Arena turn transition lost a concurrent update: ${turnID}`)
  }

  async claimTransition(turnID: string, from: BattleState, to: BattleState, at = new Date()) {
    requireTransition(from, to)
    const updated = await this.turns.findOneAndUpdate(
      { _id: turnID, state: from },
      {
        $set: {
          state: to,
          updatedAt: at,
          [`transitionTimestamps.${to}`]: at,
          ...(to === "stopping" ? { comparisonState: "skipped" as const } : {}),
        },
      },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    if (updated) return { turn: updated, claimed: true as const }

    const current = await this.turns.findOne({ _id: turnID })
    if (!current) throw new Error(`Arena turn not found: ${turnID}`)
    if (current.state === to) return { turn: current, claimed: false as const }
    throw new Error(`Arena turn cannot be claimed from ${from}: ${turnID}`)
  }

  /**
   * Claim a parked promotion for discard and record the answer in the same update.
   *
   * Recovery treats an unapplied `application_failed` turn as still to apply. Keeping the choice
   * in the compare-and-set prevents a restart between the state transition and the choice write
   * from applying the winner before the discard can take effect.
   */
  async claimApplyBaseChoice(input: { readonly turnID: string; readonly choice: ApplyBaseChoice; readonly at: Date }) {
    const updated = await this.turns.findOneAndUpdate(
      {
        _id: input.turnID,
        state: "application_failed",
        "gitApplication.state": { $in: ["review", "manual", "blocked", "failed"] },
        applyBaseChoice: { $exists: false },
      },
      {
        $set: {
          state: "applying" as const,
          applyBaseChoice: input.choice,
          updatedAt: input.at,
          "transitionTimestamps.applying": input.at,
        },
      },
      { returnDocument: "after" },
    )
    if (updated) return { turn: updated, claimed: true as const }

    const current = await this.turns.findOne({ _id: input.turnID })
    if (!current) throw new Error(`Arena turn not found: ${input.turnID}`)
    if (current.applyBaseChoice === input.choice) return { turn: current, claimed: false as const }
    throw new Error(`Arena turn is not ready to discard its winner: ${input.turnID}`)
  }

  async turn(turnID: string) {
    return this.turns.findOne({ _id: turnID })
  }

  async turnsForChat(chatID: string) {
    return this.turns.find({ chatID }).sort({ turnIndex: 1 }).toArray()
  }

  async claimCompletedWinnerPush(turnID: string, choiceID: string, at: Date) {
    const claimed = await this.turns.updateOne(
      { _id: turnID, state: "complete", "gitApplication.publishOffer.id": choiceID,
        $or: [{ pushClaimedAt: { $exists: false } }, { pushClaimedAt: { $lt: new Date(at.getTime() - 90_000) } }] },
      { $set: { pushClaimedAt: at } },
    )
    return claimed.modifiedCount === 1
  }

  async finishWinnerPush(turnID: string, claim: Date, application: NonNullable<TurnDocument["gitApplication"]>) {
    const turn = await this.turns.findOneAndUpdate(
      { _id: turnID, pushClaimedAt: claim },
      { $set: { gitApplication: application }, $unset: { pushClaimedAt: "" } },
      { returnDocument: "after" },
    )
    if (!turn) throw new Error("Another publication is in progress.")
    this.changed({ chatID: turn.chatID })
  }

  async recordResolution(input: {
    readonly turnID: string
    readonly resolution: Resolution
    readonly vote?: Vote
    readonly voteDiscardedReason?: VoteDiscardedReason
    readonly acceptedFailedSide?: Side
    readonly discardStage?: DiscardStage
    readonly discardReason?: DiscardReason
    /** Free text that only accompanies `discardReason: "other"`. */
    readonly discardReasonText?: string
    readonly participantID?: string
    readonly appliedSide?: Side
    /** Left out for a discard that names nobody (`identitiesRevealed`). */
    readonly models?: Readonly<Record<Side, string>>
    /** A failed or stopping state for a discard recorded directly (`discardCommitted`). */
    readonly expectedState:
      | "awaiting_vote"
      | "awaiting_stop_resolution"
      | "stopping"
      | "finalization_failed"
      | "interrupted_recovery"
    readonly at: Date
  }) {
    const candidate = await this.turns.findOne({ _id: input.turnID })
    if (!candidate) throw new Error(`Arena turn not found: ${input.turnID}`)
    const awaitingVoteAt = candidate.transitionTimestamps.awaiting_vote
    const updated = await this.turns.findOneAndUpdate(
      { _id: input.turnID, state: input.expectedState, resolution: { $exists: false } },
      {
        $unset: { pendingChoice: "" },
        $set: {
          resolution: input.resolution,
          ...(input.vote ? { vote: input.vote } : {}),
          ...(input.voteDiscardedReason ? { voteDiscardedReason: input.voteDiscardedReason } : {}),
          ...(input.acceptedFailedSide ? { acceptedFailedSide: input.acceptedFailedSide } : {}),
          ...(input.discardStage ? { discardStage: input.discardStage } : {}),
          ...(input.discardReason ? { discardReason: input.discardReason } : {}),
          ...(input.discardReasonText ? { discardReasonText: input.discardReasonText } : {}),
          ...(input.participantID ? { voteParticipantID: input.participantID } : {}),
          ...(input.resolution.kind === "vote" ? { selectedEarly: false } : {}),
          ...(input.resolution.kind === "vote"
            ? {
                state: "applying" as const,
                "transitionTimestamps.applying": input.at,
              }
            : {}),
          // A battle discarded at its vote has a comparison of its own, finished or on its way.
          ...(input.resolution.kind === "stopped" && input.expectedState !== "awaiting_vote"
            ? { comparisonState: "skipped" as const }
            : {}),
          ...(input.appliedSide ? { appliedSide: input.appliedSide } : {}),
          ...(input.models
            ? { "placement.a.model": input.models.a, "placement.b.model": input.models.b, revealAt: input.at }
            : {}),
          ...(input.resolution.kind === "vote" && awaitingVoteAt
            ? { timeToVoteMs: Math.max(0, input.at.getTime() - awaitingVoteAt.getTime()) }
            : {}),
          voteAt: input.at,
          updatedAt: input.at,
        },
      },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    if (updated) return { turn: updated, recorded: true as const }

    const current = await this.turns.findOne({ _id: input.turnID })
    if (!current) throw new Error(`Arena turn not found: ${input.turnID}`)
    if (current.resolution) return { turn: current, recorded: false as const }
    throw new Error(`Arena turn is not ready to record a resolution: ${input.turnID}`)
  }

  async markRunFinalized(input: {
    readonly turnID: string
    readonly side: Side
    readonly selectable: boolean
    readonly at: Date
  }) {
    const updated = await this.turns.findOneAndUpdate(
      { _id: input.turnID },
      {
        $addToSet: {
          finalizedSides: input.side,
          ...(input.selectable ? { selectableSides: input.side } : {}),
        },
        // A side finalizes again after a retry or a resume; the first result is still the first.
        $min: { firstResultAt: input.at },
        $set: { updatedAt: input.at },
      },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena turn not found: ${input.turnID}`)
    this.changed({ chatID: updated.chatID })
    return updated
  }

  async clearUnconfirmedChoice(turnID: string, decisionEpoch: number) {
    const updated = await this.turns.findOneAndUpdate(
      { _id: turnID, "pendingChoice.verify": true, resolution: { $exists: false } },
      { $unset: { pendingChoice: "" }, $set: { decisionEpoch, updatedAt: new Date() } },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    return updated
  }

  async claimEarlyResolution(input: {
    readonly turnID: string
    readonly side: Side
    readonly participantID?: string
    readonly models: Readonly<Record<Side, string>>
    readonly at: Date
  }) {
    const other = input.side === "a" ? "b" : "a"
    const resolution = earlyResolution(input.side)
    const updated = await this.turns.findOneAndUpdate(
      {
        _id: input.turnID,
        state: "running",
        resolution: { $exists: false },
        finalizedSides: { $all: [input.side], $nin: [other] },
        selectableSides: { $all: [input.side] },
      },
      {
        $set: {
          state: "early_selected",
          resolution,
          vote: input.side,
          ...(input.participantID ? { voteParticipantID: input.participantID } : {}),
          selectedEarly: true,
          comparisonState: "skipped",
          appliedSide: input.side,
          "placement.a.model": input.models.a,
          "placement.b.model": input.models.b,
          voteAt: input.at,
          revealAt: input.at,
          updatedAt: input.at,
          "transitionTimestamps.early_selected": input.at,
        },
        $unset: { pendingChoice: "" },
      },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    if (updated) return { turn: updated, claimed: true as const }

    const current = await this.turns.findOne({ _id: input.turnID })
    if (!current) throw new Error(`Arena turn not found: ${input.turnID}`)
    return { turn: current, claimed: false as const }
  }

  async recordAbort(input: {
    readonly turnID: string
    readonly expectedState: AbortableState
    readonly reason: string
    /** Left out for a battle that never started, which ends without naming either side. */
    readonly models?: Readonly<Record<Side, string>>
    readonly at: Date
  }) {
    const resolution = abortedResolution(input.reason, input.models ? undefined : { revealed: false })
    const updated = await this.turns.findOneAndUpdate(
      { _id: input.turnID, state: input.expectedState, resolution: { $exists: false } },
      {
        $set: {
          resolution,
          ...(input.models
            ? {
                "placement.a.model": input.models.a,
                "placement.b.model": input.models.b,
                revealAt: input.at,
              }
            : {}),
          comparisonState: "skipped",
          updatedAt: input.at,
        },
        $unset: { pendingChoice: "" },
      },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
    if (updated) return { turn: updated, recorded: true as const }

    const current = await this.turns.findOne({ _id: input.turnID })
    if (!current) throw new Error(`Arena turn not found: ${input.turnID}`)
    if (current.resolution?.kind === "aborted") return { turn: current, recorded: false as const }
    throw new Error(`Arena turn is not ready to record an abort: ${input.turnID}`)
  }

  async recheckLegacyBattleLimit(turnID: string, limit: TurnDocument["spendingLimit"]) {
    const updated = await this.turns.findOneAndUpdate(
      { _id: turnID, spendingLimit: "battle_spend_limit", followUpLimitChecked: { $exists: false } },
      limit
        ? { $set: { spendingLimit: limit, followUpLimitChecked: true, updatedAt: new Date() } }
        : { $unset: { spendingLimit: "" }, $set: { updatedAt: new Date() } },
      { returnDocument: "after" },
    )
    if (updated) this.changed({ chatID: updated.chatID })
  }

  /** Keeps a control-plane refusal of a reply to `target` on the turn (`limitUpdate`). */
  async recordBattleLimit(turnID: string, limit: BattleLimit, target: FollowUpTarget) {
    // A vote-time check and a send can refuse different targets at once; each write is conditional
    // on the state it merged, so neither refusal is lost.
    for (let attempt = 0; attempt < 5; attempt++) {
      const turn = await this.turns.findOne({ _id: turnID })
      if (!turn) return
      const updated = await this.turns.findOneAndUpdate(
        {
          _id: turnID,
          spendingLimit: turn.spendingLimit ?? { $exists: false },
          followUpTargetLimit: turn.followUpTargetLimit ?? { $exists: false },
        },
        { $set: { ...limitUpdate(turn, limit, target), updatedAt: new Date() } },
        { returnDocument: "after" },
      )
      if (updated) return this.changed({ chatID: updated.chatID })
    }
    throw new Error(`Arena could not record the battle limit for turn ${turnID}`)
  }

  async updateTurn(turnID: string, patch: Partial<Omit<TurnDocument, "_id" | "chatID" | "turnIndex">>) {
    const updatedAt = patch.updatedAt ?? new Date()
    const updated = await this.turns.findOneAndUpdate(
      { _id: turnID },
      { $set: { ...patch, updatedAt } },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena turn not found: ${turnID}`)
    this.changed({ chatID: updated.chatID })
    return updated
  }

  async activateTurn(
    chatID: string,
    turn: TurnDocument,
    canonical: {
      readonly previous: {
        readonly branch?: string
        readonly head: string
        readonly sessionID: string
        readonly transcriptHash: string
        readonly transcriptVersion: number
      }
      readonly branch?: string
      readonly head: string
      readonly indexTree?: string
      // Symmetry with completeTurn. No caller reaches it today: a battle cannot activate on a
      // conflicted trunk, because startTurnUnlocked and snapshotBase both refuse first.
      readonly trunkConflicts?: readonly string[]
      readonly sessionID: string
      readonly transcriptHash: string
      readonly transcriptChanged: boolean
    },
  ) {
    const claimed = await this.claimTurn(turn)
    const admitted = claimed.value
    // A duplicate logical ID can return another admission's document. Only that admission
    // may dispatch work into its ref namespace, even if this checkout looks ready again.
    if (admitted.baseSnapshot?.permanentRef !== turn.baseSnapshot?.permanentRef) {
      const active = await this.chats.findOne({ _id: chatID, activeTurnID: admitted._id })
      if (active) return { chat: active, turn: admitted, activated: false as const }
      throw new Error(`Arena turn ${turn._id} was already claimed by another admission`)
    }
    const clearedConflicts = canonical.trunkConflicts?.length === 0
    const activated = await this.chats
      .findOneAndUpdate(
        {
          _id: chatID,
          status: "ready",
          checkoutEvicted: { $ne: true },
          arenaBranch: canonical.previous.branch ?? { $exists: false },
          currentCanonicalSHA: canonical.previous.head,
          canonicalSessionID: canonical.previous.sessionID,
          canonicalTranscriptHash: canonical.previous.transcriptHash,
          canonicalTranscriptVersion: canonical.previous.transcriptVersion,
        },
        {
          $set: {
            status: "battle_active",
            activeTurnID: admitted._id,
            ...(canonical.branch
              ? {
                  arenaBranch: canonical.branch,
                  "repository.branch": canonical.branch,
                  "canonicalCheckout.branch": canonical.branch,
                }
              : {}),
            "canonicalCheckout.detached": !canonical.branch,
            "canonicalCheckout.head": canonical.head,
            ...(canonical.indexTree ? { "canonicalCheckout.indexTree": canonical.indexTree } : {}),
            ...(canonical.trunkConflicts?.length ? { trunkConflicts: canonical.trunkConflicts } : {}),
            "canonicalCheckout.transcriptHash": canonical.transcriptHash,
            currentCanonicalSHA: canonical.head,
            canonicalSessionID: canonical.sessionID,
            canonicalTranscriptHash: canonical.transcriptHash,
            updatedAt: admitted.createdAt,
          },
          ...(canonical.branch && !clearedConflicts
            ? {}
            : {
                $unset: {
                  ...(canonical.branch
                    ? {}
                    : {
                        arenaBranch: "",
                        "repository.branch": "",
                        "canonicalCheckout.branch": "",
                      }),
                  ...(clearedConflicts ? { trunkConflicts: "" } : {}),
                },
              }),
          $inc: { turnCount: 1, ...(canonical.transcriptChanged ? { canonicalTranscriptVersion: 1 } : {}) },
        },
        { returnDocument: "after" },
      )
      .catch(async (error) => {
        if (!isDuplicateKeyError(error)) throw error
        if (claimed.inserted) await this.turns.deleteOne({ _id: admitted._id, state: "creating" })
        throw new Error(`Arena turn activation conflicted with another request`)
      })
    if (activated) {
      this.changed()
      return { chat: activated, turn: admitted, activated: true as const }
    }
    const current = await this.chats.findOne({ _id: chatID })
    if (current?.activeTurnID === admitted._id) {
      return { chat: current, turn: admitted, activated: false as const }
    }
    if (claimed.inserted) await this.turns.deleteOne({ _id: admitted._id, state: "creating" })
    throw new Error(`Arena chat is not ready for turn ${admitted._id}`)
  }

  async completeTurn(input: {
    readonly chatID: string
    readonly turnID: string
    readonly canonicalSHA: string
    readonly canonicalSessionID: string
    readonly branch?: string
    readonly detached?: boolean
    readonly indexTree?: string
    readonly trunkConflicts?: readonly string[]
    readonly completedAt: Date
  }) {
    const updated = await this.chats.findOneAndUpdate(
      { _id: input.chatID, activeTurnID: input.turnID, status: "battle_active" },
      {
        $set: {
          status: "ready",
          currentCanonicalSHA: input.canonicalSHA,
          canonicalSessionID: input.canonicalSessionID,
          "canonicalCheckout.head": input.canonicalSHA,
          ...(input.detached === undefined ? {} : { "canonicalCheckout.detached": input.detached }),
          ...(input.branch
            ? {
                arenaBranch: input.branch,
                "repository.branch": input.branch,
                "canonicalCheckout.branch": input.branch,
              }
            : {}),
          ...(input.indexTree ? { "canonicalCheckout.indexTree": input.indexTree } : {}),
          ...(input.trunkConflicts?.length ? { trunkConflicts: input.trunkConflicts } : {}),
          updatedAt: input.completedAt,
        },
        $unset: {
          activeTurnID: "",
          ...(input.detached
            ? {
                arenaBranch: "",
                "repository.branch": "",
                "canonicalCheckout.branch": "",
              }
            : {}),
          ...(input.trunkConflicts?.length === 0 ? { trunkConflicts: "" } : {}),
        },
      },
      { returnDocument: "after" },
    )
    if (!updated) throw new Error(`Arena chat completion guard failed for turn ${input.turnID}`)
    this.changed({ chatID: updated._id })
    return updated
  }

  /** Idempotent on `_id`, so a replayed flush costs a duplicate-key error and nothing else. */
  async saveReviewEvents(events: readonly ReviewEventDocument[]) {
    if (events.length === 0) return 0
    let inserted = 0
    for (const event of events) {
      if ((await insertClaimed(this.reviewEvents, event)).inserted) inserted += 1
    }
    return inserted
  }

  /** A turn's review in the order the voter produced it, for the metrics rollup. */
  async reviewEventsForTurn(turnID: string) {
    return this.reviewEvents.find({ turnID }).sort({ offsetMs: 1 }).toArray()
  }

  /**
   * One document per battle, replaced rather than inserted: a recompute after a
   * definition changes has to overwrite the old row, not sit beside it.
   */
  /**
   * Resolved turns whose analytics row is missing or was computed against an older
   * definition. The row is derived, so it can always be rebuilt from the turn; what
   * cannot be rebuilt is a turn nobody noticed was absent.
   */
  async staleBattleMetrics(schemaVersion: number, limit: number) {
    const current = await this.battleMetrics
      .find({ schemaVersion: { $gte: schemaVersion } }, { projection: { _id: 1 } })
      .toArray()
    return this.turns
      .find(
        { "resolution.kind": { $exists: true }, _id: { $nin: current.map((row) => row._id) } },
        { projection: { _id: 1 } },
      )
      .sort({ updatedAt: -1 })
      .limit(limit)
      .toArray()
  }

  async saveBattleMetrics(row: BattleMetricsDocument) {
    const result = await this.battleMetrics.replaceOne({ _id: row._id }, row, { upsert: true })
    return (result.insertedId ? 1 : 0) + result.modifiedCount
  }

  async generationsForRuns(runIDs: readonly string[]) {
    if (runIDs.length === 0) return []
    return this.generations.find({ runID: { $in: [...runIDs] } }).toArray()
  }

  async sessionArchive(runID: string) {
    return this.sessionArchives.findOne({ runID })
  }

  async artifact(artifactID: string) {
    return this.artifacts.findOne({ _id: artifactID })
  }

  /** Every resolved turn, oldest first, for a backfill of the metrics table. */
  async resolvedTurns() {
    return this.turns
      .find({ resolution: { $exists: true } })
      .sort({ createdAt: 1 })
      .toArray()
  }

  async countSteer(turnID: string) {
    await this.turns.updateOne({ _id: turnID }, { $inc: { steerCount: 1 }, $set: { updatedAt: new Date() } })
  }

  async storeArtifact(input: ArtifactInput) {
    const runID = input.runID
    if (!runID) return this.storeArtifactNow(input)
    const previous = this.artifactQueues.get(runID) ?? Promise.resolve()
    const write = previous.then(() => this.storeArtifactNow(input))
    const tail = write.then(
      () => undefined,
      () => undefined,
    )
    this.artifactQueues.set(runID, tail)
    return write.finally(() => {
      if (this.artifactQueues.get(runID) === tail) this.artifactQueues.delete(runID)
    })
  }

  async storePreparedArtifact(input: PreparedArtifactInput) {
    const runID = input.runID
    if (!runID) return this.storePreparedArtifactNow(input)
    const previous = this.artifactQueues.get(runID) ?? Promise.resolve()
    const write = previous.then(() => this.storePreparedArtifactNow(input))
    const tail = write.then(
      () => undefined,
      () => undefined,
    )
    this.artifactQueues.set(runID, tail)
    return write.finally(() => {
      if (this.artifactQueues.get(runID) === tail) this.artifactQueues.delete(runID)
    })
  }

  private async storeArtifactNow(input: ArtifactInput) {
    const existing = await this.artifacts.findOne({ _id: input._id })
    if (existing) return existing
    const deletions = this.artifactDeletions
    // The transcript and its images are written when the run ends and are its record. The run budget
    // bounds the per-call artifacts written before them, which a long run can fill on its own.
    const record = input.kind === "transcript" || input.kind === "image"
    const totals = input.runID && !record ? await this.runStoredBytes(input.runID) : 0
    const limited = bound({
      data: input.data,
      runStoredBytes: totals,
      ...(record ? { artifactLimit: input.data.byteLength, runLimit: input.data.byteLength } : {}),
      // A gzip stream or an image cut short does not decode.
      whole: input.compression === "gzip" || input.kind === "image",
    })
    return this.insertArtifact({ ...input, ...limited }, deletions)
  }

  private async storePreparedArtifactNow(input: PreparedArtifactInput) {
    const existing = await this.artifacts.findOne({ _id: input._id })
    if (existing) return existing
    const deletions = this.artifactDeletions
    const totals = input.runID ? await this.runStoredBytes(input.runID) : 0
    const limited = boundPrepared({
      data: input.data,
      originalSize: input.originalSize,
      contentHash: input.contentHash,
      runStoredBytes: totals,
    })
    return this.insertArtifact({ ...input, ...limited }, deletions)
  }

  private async runStoredBytes(runID: string) {
    const counted = this.runArtifactBytes.get(runID)
    if (counted !== undefined) return counted
    const deletions = this.artifactDeletions
    const stored = (await this.artifacts.find({ runID }, { projection: { storedSize: 1 } }).toArray()).reduce(
      (sum, artifact) => sum + artifact.storedSize,
      0,
    )
    if (deletions === this.artifactDeletions) this.runArtifactBytes.set(runID, stored)
    return stored
  }

  /** `deletions` is the count when the write began: one since then may have freed bytes it counted. */
  private async insertArtifact(artifact: ArtifactDocument, deletions: number) {
    const claimed = await insertClaimed(this.artifacts, artifact)
    const counted = artifact.runID ? this.runArtifactBytes.get(artifact.runID) : undefined
    if (claimed.inserted && artifact.runID && counted !== undefined && deletions === this.artifactDeletions)
      this.runArtifactBytes.set(artifact.runID, counted + artifact.storedSize)
    return claimed.value
  }

  async recordForkLineage(lineage: ForkLineageDocument) {
    await this.forkLineages.replaceOne({ _id: lineage._id }, lineage, { upsert: true })
    this.changed()
  }

  /**
   * The battles a forked chat copied from the chats it was forked from, under its own message IDs
   * (`inheritTurns`), oldest fork first. A chat that was never forked inherits none.
   */
  async inheritedHistory(sessionID: string, depth = 0): Promise<readonly BattleHistoryTurn[]> {
    if (depth >= MAX_FORK_DEPTH) return []
    const lineage = await this.forkLineages.findOne({ _id: sessionID })
    if (!lineage) return []
    const source = await this.chatForSession(lineage.sourceSessionID)
    const sourceTurns = [
      ...(await this.inheritedHistory(lineage.sourceSessionID, depth + 1)),
      ...(source ? await this.history(source._id) : []),
    ]
    return inheritTurns(sourceTurns, lineage)
  }

  /**
   * Every single-agent turn of a session, the ones its fork sources had first
   * (`inheritSingleAgentTurns`), so each answer can name the size and model it ran on.
   */
  async singleAgentTurns(sessionID: string, depth = 0): Promise<readonly SingleAgentRatingDocument[]> {
    const own = await this.singleAgentRatings.find({ sessionID }).sort({ createdAt: 1, _id: 1 }).toArray()
    if (depth >= MAX_FORK_DEPTH) return own
    const lineage = await this.forkLineages.findOne({ _id: sessionID })
    if (!lineage) return own
    const source = await this.singleAgentTurns(lineage.sourceSessionID, depth + 1)
    return [...inheritSingleAgentTurns(source, lineage), ...own]
  }

  /** `afterSequence` reads the turn's stored events after it; by default none are read (see `project`). */
  async snapshot(chatID: string, afterSequence = Number.MAX_SAFE_INTEGER): Promise<BattleSnapshot> {
    const chat = await this.chats.findOne({ _id: chatID })
    if (!chat) throw new Error(`Arena chat not found: ${chatID}`)
    const singleAgentRating = await this.snapshotSingleAgentRating(chat.canonicalSessionID)
    const singleAgentTurns = await this.singleAgentTurns(chat.canonicalSessionID)
    const own = await this.history(chatID)
    const history = [...(await this.inheritedHistory(chat.canonicalSessionID)), ...own]
    const targetTurnID = chat.activeTurnID ?? own.at(-1)?._id
    if (!targetTurnID)
      return {
        chat,
        history,
        runs: [],
        events: [],
        singleAgentTurns,
        ...(singleAgentRating ? { singleAgentRating } : {}),
      }
    const [turn, runs, events, comparison] = await Promise.all([
      this.turns.findOne({ _id: targetTurnID }),
      this.runs.find({ turnID: targetTurnID }).sort({ side: 1 }).toArray(),
      this.events
        .find({ turnID: targetTurnID, sequence: { $gt: afterSequence } })
        .sort({ sequence: 1 })
        .toArray(),
      this.comparisons.findOne({ turnID: targetTurnID }),
    ])
    if (!turn) throw new Error(`Arena turn not found: ${targetTurnID}`)
    return {
      chat,
      turn,
      history,
      runs,
      events,
      singleAgentTurns,
      ...(singleAgentRating ? { singleAgentRating } : {}),
      ...(comparison ? { comparison } : {}),
    }
  }

  async snapshotTurn(turnID: string, afterSequence = Number.MAX_SAFE_INTEGER): Promise<BattleSnapshot> {
    const turn = await this.turns.findOne({ _id: turnID })
    if (!turn) throw new Error(`Arena turn not found: ${turnID}`)
    const [chat, own, runs, events, comparison] = await Promise.all([
      this.chats.findOne({ _id: turn.chatID }),
      this.history(turn.chatID),
      this.runs.find({ turnID }).sort({ side: 1 }).toArray(),
      this.events
        .find({ turnID, sequence: { $gt: afterSequence } })
        .sort({ sequence: 1 })
        .toArray(),
      this.comparisons.findOne({ turnID }),
    ])
    if (!chat) throw new Error(`Arena chat not found: ${turn.chatID}`)
    const singleAgentRating = await this.snapshotSingleAgentRating(chat.canonicalSessionID)
    const singleAgentTurns = await this.singleAgentTurns(chat.canonicalSessionID)
    const history = [...(await this.inheritedHistory(chat.canonicalSessionID)), ...own]
    return {
      chat,
      turn,
      history,
      runs,
      events,
      singleAgentTurns,
      ...(comparison ? { comparison } : {}),
      ...(singleAgentRating ? { singleAgentRating } : {}),
    }
  }
}

export async function connect(input: Configuration) {
  const client = new MongoClient(input.uri)
  await client.connect()
  const store = new Store(client, client.db(input.database))
  await store.initialize()
  return store
}

export * as ArenaMongo from "./mongo"
