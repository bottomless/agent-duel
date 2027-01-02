import { battleLimit, type FollowUpTarget } from "./spending-limit"
import { randomBytes } from "crypto"
import { REPLAY_PATH } from "@agent-duel/arena-service/stream-recovery"
import { ArenaCredentialsError, arenaCredentials } from "./credentials"
import type { ArenaBackend } from "./backend"
import { backend } from "./runtime"
import {
  isAssignmentDecision,
  type AssignmentDecision,
  type BattleAssignmentDecision,
  type SingleAssignmentDecision,
} from "@agent-duel/arena-service/assignment-decision"
import type { GenerationMetrics, UsageTotals } from "./records"
import type { SingleAgentModelSize } from "./records"

export type OpaqueAssignment = {
  readonly assignmentID: string
}

export type RevealedAssignment = {
  readonly assignmentID: string
  readonly model: string
  readonly metrics: readonly GenerationMetrics[]
}

type AssignmentRequest = Readonly<Record<string, unknown>>

type AssignmentPayload = {
  readonly assignments?: readonly unknown[]
  readonly decision?: unknown
  readonly decided?: unknown
  readonly decisionEpoch?: unknown
  readonly code?: unknown
  readonly error?: string
}

// Safe to send twice. A draw is saved under its scope, so the second answer is the same pair. The reply
// check decides nothing: at most it settles charges that a later check would settle. A vote's token is
// spent once, and `verifyChoice` settles a lost vote or discard, so neither is sent again here.
const repeatableActions: ReadonlySet<unknown> = new Set(["create", "check_follow_up"])
const RETRY_DELAY_MS = 500
// A network that is down takes the daemon ten seconds to report. The user waits for that once.
const RETRY_WITHIN_MS = 5_000

async function send(target: ArenaBackend, input: AssignmentRequest) {
  const response = await target.fetch(`${target.url}/api/arena/assignments`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  })
  return { response, payload: (await response.json()) as AssignmentPayload }
}

/**
 * Sends a repeatable request once more after a failure that may have passed: a 5xx or a lost answer. A
 * 4xx is a refusal, and a second request gets the same one. A BYOK service runs in this process, so its
 * requests cross no network.
 */
async function answer(target: ArenaBackend, input: AssignmentRequest) {
  const startedAt = performance.now()
  const repeatable = repeatableActions.has(input.action) && arenaCredentials()?.mode === "hosted"
  const repeats = () => repeatable && performance.now() - startedAt < RETRY_WITHIN_MS
  try {
    const first = await send(target, input)
    if (first.response.status < 500 || !repeats()) return first
  } catch (error) {
    if (!repeats()) throw error
  }
  await Bun.sleep(RETRY_DELAY_MS)
  return send(target, input)
}

async function request(input: AssignmentRequest) {
  const target = backend()
  if (!target) throw new ArenaCredentialsError()
  const { response, payload } = await answer(target, input)
  const limit = response.status === 403 ? battleLimit(payload.code) : undefined
  if (limit && input.action === "check_follow_up") return { assignments: [], limit }
  if (!response.ok) throw new Error(payload.error ?? `Arena assignment request failed with status ${response.status}`)
  if (!Array.isArray(payload.assignments)) throw new Error("Arena assignment response is invalid")
  return {
    assignments: payload.assignments,
    preview: response.headers.get("x-arena-prompt-preview") === "1",
    decision: payload.decision,
    decided: payload.decided,
    decisionEpoch: payload.decisionEpoch,
  }
}

function opaque(value: unknown): OpaqueAssignment {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Arena opaque assignment is invalid")
  }
  const input = value as Record<string, unknown>
  if (typeof input.assignmentID !== "string" || !input.assignmentID) {
    throw new Error("Arena assignment ID is invalid")
  }
  return { assignmentID: input.assignmentID }
}

function revealed(value: unknown): RevealedAssignment {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Arena revealed assignment is invalid")
  }
  const input = value as Record<string, unknown>
  if (
    typeof input.assignmentID !== "string" ||
    !input.assignmentID ||
    typeof input.model !== "string" ||
    !input.model
  ) {
    throw new Error("Arena revealed assignment is invalid")
  }
  const metrics = Array.isArray(input.metrics) ? input.metrics.map(generationMetrics) : []
  return { assignmentID: input.assignmentID, model: input.model, metrics }
}

function finite(value: unknown, name: string) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Arena revealed assignment ${name} is invalid`)
  }
  return value
}

function optionalNonNegative(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function usage(value: unknown): UsageTotals {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Arena revealed assignment usage is invalid")
  }
  const input = value as Record<string, unknown>
  const upstreamInferenceCost = optionalNonNegative(input.upstreamInferenceCost)
  return {
    promptTokens: finite(input.promptTokens, "prompt tokens"),
    completionTokens: finite(input.completionTokens, "completion tokens"),
    reasoningTokens: finite(input.reasoningTokens, "reasoning tokens"),
    totalTokens: finite(input.totalTokens, "total tokens"),
    cacheReadTokens: finite(input.cacheReadTokens, "cache read tokens"),
    cacheWriteTokens: finite(input.cacheWriteTokens, "cache write tokens"),
    cost: finite(input.cost, "cost"),
    ...(upstreamInferenceCost === undefined ? {} : { upstreamInferenceCost }),
    attempts: finite(input.attempts, "attempts"),
    latencyMs: finite(input.latencyMs, "latency"),
  }
}

function generationMetrics(value: unknown): GenerationMetrics {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Arena revealed assignment metrics are invalid")
  }
  const input = value as Record<string, unknown>
  if (typeof input.generationID !== "string" || !input.generationID) {
    throw new Error("Arena revealed assignment generation ID is invalid")
  }
  if (input.finishReason !== undefined && typeof input.finishReason !== "string") {
    throw new Error("Arena revealed assignment finish reason is invalid")
  }
  return {
    generationID: input.generationID,
    ...(input.usage === undefined ? {} : { usage: usage(input.usage) }),
    ...(typeof input.finishReason === "string" ? { finishReason: input.finishReason } : {}),
  }
}

/**
 * Draws the pair for `scopeID`. `decided` is the control plane's answer to whether an earlier
 * battle already decided this scope; it is absent from a control plane that predates it.
 */
export async function createBattleAssignments(scopeID: string, prompt?: string, pastedChars = 0) {
  const answer = await request({ action: "create", kind: "battle", scopeID })
  const pair = battlePair(answer)
  // Only a supporting server receives text. Setup never waits for this optional request.
  if (prompt && answer.preview && !pair.decided && arenaCredentials()?.mode === "hosted") {
    void request({
      action: "prepare_prompt",
      scopeID,
      promptPreview: prompt.slice(0, 16_384),
      ...(pastedChars === prompt.length ? { fullyPastedChars: pastedChars } : {}),
    }).catch(() => {})
  }
  return pair
}

export async function invalidateBattleDecision(
  scopeID: string,
  pair: readonly [string, string],
  decisionEpoch: number,
) {
  const result = battlePair(await request({ action: "invalidate", kind: "battle", scopeID, pair, decisionEpoch }))
  if (result.decided !== true && (result.decided !== false || (result.decisionEpoch ?? 0) <= decisionEpoch))
    throw new Error("Arena could not invalidate the pending decision")
  return result
}

function battlePair({ assignments: values, decided, decisionEpoch }: Awaited<ReturnType<typeof request>>) {
  if (
    decisionEpoch !== undefined &&
    (typeof decisionEpoch !== "number" || !Number.isSafeInteger(decisionEpoch) || decisionEpoch < 0)
  )
    throw new Error("Arena decision epoch is invalid")
  if (values.length !== 2) throw new Error("Arena battle assignment response must contain two contestants")
  return {
    a: opaque(values[0]),
    b: opaque(values[1]),
    ...(typeof decided === "boolean" ? { decided } : {}),
    ...(decisionEpoch === undefined ? {} : { decisionEpoch }),
  } as const
}

// The assigned routes refuse an assignment whose set is decided with this text (arena-service
// `openrouter.ts`); the replay route answers it before it reads anything else.
const DECIDED_ASSIGNMENT_MESSAGE = "Arena assignment is invalid"

/**
 * Whether the battle set the control plane returned for `scopeID` is already decided, for a control
 * plane whose create answer does not say. It asks the replay route, which reads the set and nothing
 * else, for a generation that cannot exist: a decided set is refused with 403, an open one answers
 * 404, and a backend without replay answers 400. Anything but that refusal leaves the draw as it
 * was. This costs a round trip after the draw; `createBattleAssignments` answers it in the draw.
 */
export async function battleAssignmentsDecided(scopeID: string, assignmentID: string) {
  const target = backend()
  if (!target) return false
  try {
    const response = await target.fetch(`${target.url}/api/openrouter${REPLAY_PATH}`, {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        "X-Arena-Assignment-ID": assignmentID,
        "X-Arena-Scope-ID": scopeID,
        "X-Arena-Generation-ID": `gen_${randomBytes(16).toString("hex")}`,
      },
      body: "{}",
    })
    const text = await response.text().catch(() => "")
    if (response.status !== 403) return false
    const payload = JSON.parse(text) as { readonly error?: { readonly message?: unknown } }
    return payload.error?.message === DECIDED_ASSIGNMENT_MESSAGE
  } catch {
    return false
  }
}

/** Whether the control plane still takes a pre-vote reply to `target`; the refusal code when it does not. */
export async function checkBattleReply(scopeID: string, target: FollowUpTarget) {
  if (arenaCredentials()?.mode !== "hosted") return
  return (await request({ action: "check_follow_up", scopeID, target })).limit
}

export async function createSingleAssignment(scopeID: string, modelSize: SingleAgentModelSize = "medium") {
  const { assignments: values } = await request({ action: "create", kind: "single", scopeID, modelSize })
  if (values.length !== 1) throw new Error("Arena single-agent assignment response must contain one contestant")
  return opaque(values[0])
}

type ResolvedAssignments<D extends AssignmentDecision> = {
  readonly decision: D
  readonly assignments: readonly RevealedAssignment[]
}

/** A vote as the reveal receives it: the app's token, opaque to the engine, null when it sent none. */
export type CastVote = { readonly token: string | null }

export function submittedVote(token: string | undefined): CastVote {
  return { token: token ?? null }
}

export function resolveAssignments(
  kind: "battle",
  scopeID: string,
  decision: BattleAssignmentDecision,
  vote?: CastVote,
  decisionEpoch?: number,
): Promise<ResolvedAssignments<BattleAssignmentDecision>>
export function resolveAssignments(
  kind: "single",
  scopeID: string,
  decision: SingleAssignmentDecision,
  vote: CastVote,
): Promise<ResolvedAssignments<SingleAssignmentDecision>>
export async function resolveAssignments(
  kind: "battle" | "single",
  scopeID: string,
  decision: AssignmentDecision,
  vote?: CastVote,
  decisionEpoch?: number,
): Promise<ResolvedAssignments<AssignmentDecision>> {
  const payload = await request({
    action: "resolve",
    kind,
    scopeID,
    decision,
    ...(vote ? { token: vote.token } : {}),
    ...(decisionEpoch ? { decisionEpoch } : {}),
  })
  if (!isAssignmentDecision(kind, payload.decision)) {
    throw new Error("Arena resolved assignment decision is invalid")
  }
  return {
    decision: payload.decision,
    assignments: payload.assignments.map(revealed),
  }
}

export * as ArenaAssignmentClient from "./assignment-client"
