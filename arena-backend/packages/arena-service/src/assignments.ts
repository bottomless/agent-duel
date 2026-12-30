import { createHash } from "crypto"
import { NAMES_MEDIUM_HEADER, isAssignmentDecision, type AssignmentDecision } from "./assignment-decision"
import { isDuplicateKeyError, type ArenaCollection, type ArenaDb } from "./collection"
import { authorize, type ArenaContext, type ResolveDetails } from "./context"
import type { StoredGenerationMetrics } from "./metrics"
import { unnamedMediumModel } from "./default-pool"
import { sampleOne, samplePair, type ModelProfile } from "./pool"

export type SingleAgentModelSize = "medium" | "frontier"

type PrivateAssignment = {
  readonly assignmentID: string
  readonly model: ModelProfile
  readonly modelSize?: SingleAgentModelSize
}

type AssignmentSetDocument = {
  readonly _id: string
  readonly userId: string
  readonly scopeID: string
  readonly kind: "battle" | "single"
  readonly assignments: readonly PrivateAssignment[]
  readonly createdAt: Date
  decisionEpoch?: number
  decision?: AssignmentDecision
  revealedAt?: Date
}

type PublicAssignment = Pick<PrivateAssignment, "assignmentID"> & {
  /** Medium's display name. A contestant's stays out until its reveal. */
  readonly model?: string
}

type AssignmentGenerationMetricsDocument = StoredGenerationMetrics & {
  readonly _id: string
  readonly userId: string
  readonly scopeID: string
  readonly assignmentID: string
  readonly createdAt: Date
}

function collection(db: ArenaDb): ArenaCollection<AssignmentSetDocument> {
  return db.collection<AssignmentSetDocument>("arenaAssignmentSets")
}

function metricsCollection(db: ArenaDb): ArenaCollection<AssignmentGenerationMetricsDocument> {
  return db.collection<AssignmentGenerationMetricsDocument>("arenaAssignmentGenerationMetrics")
}

function setID(userId: string, kind: AssignmentSetDocument["kind"], scopeID: string) {
  return createHash("sha256").update(`${userId.length}:${userId}|${kind}|${scopeID}`).digest("hex")
}

function publicAssignments(document: AssignmentSetDocument, namesMedium: boolean): readonly PublicAssignment[] {
  return document.assignments.map(({ assignmentID, model, modelSize }) => ({
    assignmentID,
    ...(namesMedium && document.kind === "single" && modelSize === "medium" ? { model: model.displayName } : {}),
  }))
}

/** A request the caller got wrong. Anything else thrown while answering one is the service's own failure. */
class InvalidRequestError extends Error {}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidRequestError("Arena assignment request must be an object")
  }
  return value as Record<string, unknown>
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    throw new InvalidRequestError("Arena assignment request is not valid JSON")
  }
}

function requiredString(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new InvalidRequestError(`Arena assignment ${name} is required`)
  return value.trim()
}

function requireOnly(input: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new InvalidRequestError("Arena assignment request contains an unsupported field")
  }
}

// `decided` lets the engine skip a scope an earlier, since-forgotten battle already decided: a store
// restored behind the control plane reuses turn IDs. It rides on the draw the engine already waits
// for, so the check costs no round trip of its own.
function createAnswer(document: AssignmentSetDocument, namesMedium = false) {
  return Response.json({
    assignments: publicAssignments(document, namesMedium),
    decided: document.decision !== undefined,
    ...(document.decisionEpoch !== undefined ? { decisionEpoch: document.decisionEpoch } : {}),
  })
}

async function createSet(
  db: ArenaDb,
  context: ArenaContext,
  userId: string,
  input: Record<string, unknown>,
  namesMedium: boolean,
) {
  requireOnly(input, ["action", "kind", "scopeID", "modelSize"])
  const kind = input.kind
  if (kind !== "battle" && kind !== "single") throw new InvalidRequestError("Arena assignment kind is invalid")
  const scopeID = requiredString(input.scopeID, "scopeID")
  // Desktop builds released before model sizes send none and route as `contestant`, so the
  // default keeps them on the frontier pool.
  const modelSize = (input.modelSize === undefined ? "frontier" : input.modelSize) as SingleAgentModelSize
  if (kind === "battle" && input.modelSize !== undefined) {
    throw new InvalidRequestError("Arena battle assignments do not support modelSize")
  }
  if (kind === "single" && modelSize !== "medium" && modelSize !== "frontier") {
    throw new InvalidRequestError("Arena single-agent modelSize is invalid")
  }
  const assignments = collection(db)
  const id = setID(userId, kind, scopeID)
  const existing = await assignments.findOne({ _id: id, userId, kind, scopeID })
  if (existing) return createAnswer(existing, namesMedium)

  // Recovery reads a saved pair through create. Only a new draw needs the model catalog.
  const apiKey = context.openRouterApiKey
  if (!apiKey) return Response.json({ error: "Arena contestants are unavailable" }, { status: 503 })
  const outputs = await context.validateModels(apiKey)
  const medium = namesMedium ? context.mediumModel : unnamedMediumModel
  const profiles =
    kind === "battle"
      ? samplePair(context.pool, context.random)
      : [modelSize === "medium" ? medium : sampleOne(context.pool, context.random)]
  const privateAssignments: readonly PrivateAssignment[] = profiles.map((profile) => {
    const maxCompletionTokens = outputs?.get(profile.canonicalSlug)
    const model = maxCompletionTokens === undefined ? profile : { ...profile, maxCompletionTokens }
    const value = { assignmentID: context.uuid(), model }
    return kind === "single" ? { ...value, modelSize } : value
  })
  const now = context.now()
  const document: AssignmentSetDocument = {
    _id: id,
    userId,
    scopeID,
    kind,
    assignments: privateAssignments,
    createdAt: now,
  }
  try {
    await assignments.insertOne(document)
    return createAnswer(document, namesMedium)
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error
    const raced = await assignments.findOne({ _id: id, userId, kind, scopeID })
    if (!raced) throw error
    return createAnswer(raced, namesMedium)
  }
}

async function revealedAssignments(db: ArenaDb, document: AssignmentSetDocument) {
  const metrics = await metricsCollection(db).find({ userId: document.userId, scopeID: document.scopeID }).toArray()
  return document.assignments.map(({ assignmentID, model }) => {
    const revealedMetrics = metrics
      // Only a call that finished normally has usage to reveal. An early end is for measuring
      // stalls, and a row written before outcomes existed is complete.
      .filter((item) => item.assignmentID === assignmentID && (item.outcome ?? "complete") === "complete")
      .map(({ generationID, usage, finishReason }) => ({
        generationID,
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finishReason } : {}),
      }))
    return {
      assignmentID,
      model: model.displayName,
      ...(revealedMetrics.length > 0 ? { metrics: revealedMetrics } : {}),
    }
  })
}

async function resolveExtension(
  context: ArenaContext,
  input: Record<string, unknown>,
  details: Omit<ResolveDetails, "token">,
) {
  // The engine sends `token` only with a vote, null when the vote carried none.
  if (!context.extendResolve || !("token" in input)) return {}
  const token = input.token === null ? null : requiredString(input.token, "token")
  return context.extendResolve({ ...details, token })
}

function epochFilter(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER)
    throw new InvalidRequestError("Arena decision epoch is invalid")
  return value === 0 ? { $exists: false } : value
}

// The old HTTP request may still be executing. Race its conditional write on the same document.
// Repeating an invalidation after losing the response must never cancel the next submission.
async function invalidateDecision(db: ArenaDb, userId: string, input: Record<string, unknown>) {
  requireOnly(input, ["action", "kind", "scopeID", "decisionEpoch", "pair"])
  if (input.kind !== "battle" || !Array.isArray(input.pair) || input.pair.length !== 2)
    throw new InvalidRequestError("Arena battle pair is invalid")
  const scopeID = requiredString(input.scopeID, "scopeID")
  const key = {
    _id: setID(userId, "battle", scopeID),
    userId,
    kind: "battle" as const,
    scopeID,
  }
  const assignments = collection(db)
  // Assignment IDs never change. The SQLite store does not support matching array indices.
  const saved = await assignments.findOne(key)
  if (
    !saved ||
    saved.assignments[0]?.assignmentID !== input.pair[0] ||
    saved.assignments[1]?.assignmentID !== input.pair[1]
  )
    return Response.json({ error: "Arena assignment was not found" }, { status: 404 })
  const advanced = await assignments.findOneAndUpdate(
    { ...key, decision: { $exists: false }, decisionEpoch: epochFilter(input.decisionEpoch) },
    { $inc: { decisionEpoch: 1 } },
    { returnDocument: "after" },
  )
  const current = advanced ?? (await assignments.findOne(key))
  if (!current) return Response.json({ error: "Arena assignment was not found" }, { status: 404 })
  return createAnswer(current)
}

async function resolveSet(db: ArenaDb, context: ArenaContext, userId: string, input: Record<string, unknown>) {
  requireOnly(input, [
    "action",
    "kind",
    "scopeID",
    "decision",
    "token",
    ...(input.kind === "battle" ? ["decisionEpoch"] : []),
  ])
  const kind = input.kind
  if (kind !== "battle" && kind !== "single") throw new InvalidRequestError("Arena assignment kind is invalid")
  const scopeID = requiredString(input.scopeID, "scopeID")
  if (!isAssignmentDecision(kind, input.decision)) {
    throw new InvalidRequestError("Arena assignment decision is invalid")
  }
  const decision = input.decision
  const epoch = epochFilter(input.decisionEpoch === undefined ? 0 : input.decisionEpoch)
  const assignments = collection(db)
  const id = setID(userId, kind, scopeID)
  const at = context.now()
  const extension = await resolveExtension(context, input, { callerID: userId, kind, scopeID, decision })
  const revealed = await assignments.findOneAndUpdate(
    { _id: id, userId, kind, scopeID, decision: { $exists: false }, decisionEpoch: epoch },
    { $set: { ...extension, decision, revealedAt: at } },
    { returnDocument: "after" },
  )
  const document = revealed ?? (await assignments.findOne({ _id: id, userId, kind, scopeID }))
  if (!document) return Response.json({ error: "Arena assignment was not found" }, { status: 404 })
  if (document.decision === undefined) return Response.json({ error: "Arena decision has expired" }, { status: 409 })
  return Response.json({
    decision: document.decision,
    assignments: await revealedAssignments(db, document),
  })
}

export async function recordAssignmentGenerationMetrics(
  db: ArenaDb,
  input: {
    readonly userId: string
    readonly scopeID: string
    readonly assignmentID: string
    readonly metrics: StoredGenerationMetrics
    readonly at?: Date
  },
) {
  const id = createHash("sha256")
    .update(
      `${input.userId.length}:${input.userId}|${input.scopeID.length}:${input.scopeID}|${input.assignmentID.length}:${input.assignmentID}|${input.metrics.generationID}`,
    )
    .digest("hex")
  await metricsCollection(db).replaceOne(
    { _id: id },
    {
      _id: id,
      userId: input.userId,
      scopeID: input.scopeID,
      assignmentID: input.assignmentID,
      ...input.metrics,
      createdAt: input.at ?? new Date(),
    },
    { upsert: true },
  )
}

// Sets are found by their derived ids rather than by a dotted path into the
// assignments array: the desktop's SQLite store cannot match through an array.
export async function reserveRoutingAssignment(db: ArenaDb, userId: string, scopeID: string, assignmentID: string) {
  const documents = await collection(db)
    .find({
      _id: { $in: [setID(userId, "battle", scopeID), setID(userId, "single", scopeID)] },
      userId,
      scopeID,
      decision: { $exists: false },
    })
    .toArray()
  for (const document of documents) {
    const assignment = document.assignments.find((value) => value.assignmentID === assignmentID)
    if (assignment) return assignment
  }
  return undefined
}

export async function hasActiveComparisonScope(db: ArenaDb, userId: string, scopeID: string) {
  const document = await collection(db).findOne({
    _id: setID(userId, "battle", scopeID),
    userId,
    kind: "battle",
    scopeID,
    decision: { $exists: false },
  })
  return document !== null
}

/** A caller's own field in a log line, cut at a length no battle ID reaches because the caller chose it. */
function label(value: unknown) {
  return typeof value === "string" ? value.slice(0, 200) : undefined
}

export async function handleAssignmentsRequest(request: Request, context: ArenaContext) {
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 })
  const caller = await authorize(request, context, (message, status) => Response.json({ error: message }, { status }))
  if (caller instanceof Response) return caller
  let input: Record<string, unknown> | undefined
  try {
    // Read apart from parsing, so a body that never arrived isn't logged as bad JSON, and from a copy, as a
    // deployment may read the request again in `db`.
    input = record(parsed(await request.clone().text()))
    const db = await context.db()
    if (input.action === "create") {
      const namesMedium = request.headers.get(NAMES_MEDIUM_HEADER) === "1"
      return await createSet(db, context, caller.id, input, namesMedium)
    }
    if (input.action === "invalidate") return await invalidateDecision(db, caller.id, input)
    if (input.action === "resolve") return await resolveSet(db, context, caller.id, input)
    throw new InvalidRequestError("Arena assignment action is invalid")
  } catch (error) {
    const status = error instanceof InvalidRequestError ? 400 : 500
    // Node's fetch quotes a header it refuses, and one of them carries the OpenRouter key.
    const key = context.openRouterApiKey
    const withoutKey = (text: string) => (key ? text.replaceAll(key, "[OpenRouter key]") : text)
    const message = withoutKey(error instanceof Error ? error.message : "Arena assignment request failed")
    // Node's fetch says only "fetch failed" and keeps the reason in its cause.
    const cause = error instanceof Error && error.cause ? withoutKey(String(error.cause)) : undefined
    console.error(
      "[arena-service] Arena assignment request failed",
      JSON.stringify({
        status,
        action: label(input?.action),
        kind: label(input?.kind),
        scopeID: label(input?.scopeID),
        error: message,
        cause,
      }),
    )
    return Response.json({ error: message }, { status })
  }
}
