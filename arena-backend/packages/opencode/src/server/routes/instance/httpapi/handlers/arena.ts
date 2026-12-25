import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import { HttpApiBuilder } from "effect/http-api"
import { seedWorktreeIgnoredContent } from "@/arena/copy-snapshot"
import { cloudSyncRoot } from "@/util/cloud-sync-root"
import { forkSessionInto } from "@/arena/fork"
import { generate as generateMetadata } from "@/arena/metadata"
import { ArenaService } from "@/arena/service"
import { encodeArenaStream } from "@/arena/sse"
import { MessageID, SessionID } from "@/session/schema"
import { ArenaApi } from "../groups/arena"
import { ArenaApiError, type ForkSessionPayload } from "../groups/arena"
import { assertSessionForkAllowed } from "./arena-session-guard"

function map<A, R>(effect: Effect.Effect<A, Error, R>) {
  return effect.pipe(
    Effect.mapError(
      (error) =>
        new ArenaApiError({
          name: "ArenaApiError",
          data:
            "code" in error && typeof error.code === "string"
              ? { message: error.message, code: error.code }
              : { message: error.message },
        }),
    ),
  )
}

const forkSession = Effect.fn("ArenaHttpApi.forkSession")(function* (
  ctx: {
    params: { sessionID: string }
    payload: typeof ForkSessionPayload.Type
  },
  arena: ArenaService.Interface,
) {
  const sessionID = SessionID.make(ctx.params.sessionID)
  yield* assertSessionForkAllowed(sessionID).pipe(
    Effect.mapError(() => new Error("An unresolved contestant session cannot be forked")),
  )
  let messages: ReadonlyMap<string, string> = new Map()
  const forked = yield* forkSessionInto({
    sessionID,
    destination: ctx.payload.destination,
    ...(ctx.payload.messageID ? { messageID: MessageID.make(ctx.payload.messageID) } : {}),
    onMessageMapping(mapping) {
      messages = new Map(mapping)
    },
  }).pipe(Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))))
  // The copy works without its lineage; a fork that could not record it only shows its copied
  // battles as the plain agent's turns.
  yield* arena
    .recordFork({ sessionID: forked.id, sourceSessionID: sessionID, messages })
    .pipe(Effect.catchCause((cause) => Effect.logWarning("Arena could not record a fork's lineage", { cause })))
  return { sessionID: forked.id }
})

export const arenaHandlers = HttpApiBuilder.group(ArenaApi, "arena", (handlers) =>
  Effect.gen(function* () {
    const arena = yield* ArenaService.Service
    return handlers
      .handle("activity", (ctx) => map(arena.activity(ctx.payload.sessionIDs)))
      .handleRaw("stream", (ctx) =>
        map(arena.stream(ctx.params.sessionID, ctx.query.turnID, ctx.query.userID)).pipe(
          Effect.map((stream) =>
            HttpServerResponse.stream(encodeArenaStream(stream), {
              contentType: "text/event-stream",
              headers: { "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" },
            }),
          ),
        ),
      )
      .handle("session", (ctx) => map(arena.session(ctx.params.sessionID, ctx.query.userID)))
      .handle("singleAgentVote", (ctx) =>
        map(
          arena.singleAgentVote(
            ctx.params.sessionID,
            ctx.payload.ratingID,
            ctx.payload.vote,
            ctx.payload.participantID,
            ctx.payload.token,
          ),
        ),
      )
      .handle("archiveSession", (ctx) =>
        map(arena.archiveSession(ctx.params.sessionID, ctx.query.onlyIfEmpty ? { onlyIfEmpty: true } : undefined)),
      )
      .handle("unarchiveSession", (ctx) => map(arena.unarchiveSession(ctx.params.sessionID)))
      .handle("forkSession", (ctx) => map(forkSession(ctx, arena)))
      .handle("snapshot", (ctx) => map(arena.snapshot(ctx.params.chatID, ctx.query.afterSequence)))
      .handle("turn", (ctx) => map(arena.turn(ctx.params.turnID, ctx.query.afterSequence)))
      .handle("runPart", (ctx) =>
        map(
          arena.runPart(ctx.params.runID, ctx.params.partID, {
            sessionID: ctx.query.sessionID,
            messageID: ctx.query.messageID,
          }),
        ),
      )
      .handle("diff", (ctx) => map(arena.diff(ctx.params.turnID)))
      .handle("fileDiff", (ctx) => map(arena.fileDiff(ctx.params.turnID, ctx.query.path)))
      .handle("inspect", (ctx) => map(arena.inspect(ctx.params.chatID, ctx.params.turnID, ctx.params.side)))
      .handle("inspectTree", (ctx) => map(arena.inspectTree(ctx.params.chatID, ctx.params.turnID, ctx.params.side)))
      .handle("inspectFile", (ctx) =>
        map(arena.inspectFile(ctx.params.chatID, ctx.params.turnID, ctx.params.side, ctx.query.path)),
      )
      .handle("replyPermission", (ctx) =>
        map(arena.replyPermission(ctx.params.runID, ctx.params.requestID, ctx.payload.response)),
      )
      .handle("replyQuestion", (ctx) =>
        map(arena.replyQuestion(ctx.params.runID, ctx.params.requestID, ctx.payload.answers)),
      )
      .handle("rejectQuestion", (ctx) => map(arena.rejectQuestion(ctx.params.runID, ctx.params.requestID)))
      .handle("startTurn", (ctx) =>
        map(
          arena.startTurn(
            ctx.params.chatID,
            ctx.payload.prompt,
            ctx.payload.participantID,
            ctx.payload.autoAccept,
            ctx.payload.attachments,
            ctx.payload.pastedChars,
          ),
        ),
      )
      .handle("setAutoAccept", (ctx) =>
        map(arena.setAutoAccept(ctx.params.sessionID, ctx.payload.enabled).pipe(Effect.as(null))),
      )
      .handle("interruptSteer", (ctx) => map(arena.interruptSteer(ctx.params.runID, ctx.params.messageID)))
      .handle("discardSteer", (ctx) => map(arena.discardSteer(ctx.params.runID, ctx.payload.messageIDs)))
      .handle("retryBattle", (ctx) => map(arena.retryBattle(ctx.params.turnID)))
      .handle("reply", (ctx) =>
        map(
          arena.reply(
            ctx.params.turnID,
            ctx.payload.prompt,
            ctx.payload.target,
            ctx.payload.attachments,
            ctx.payload.replyID,
          ),
        ),
      )
      .handle("vote", (ctx) =>
        map(
          arena.vote(
            ctx.params.turnID,
            ctx.payload.vote,
            ctx.payload.participantID,
            ctx.payload.acceptFailed,
            ctx.payload.token,
            ctx.payload.context,
            ctx.payload.pushChoiceId,
            ctx.payload.dismissPush,
          ),
        ),
      )
      .handle("recordReview", (ctx) =>
        map(
          arena.recordReview(ctx.params.turnID, ctx.payload.events, ctx.payload.participantID, ctx.payload.ipAddress),
        ),
      )
      .handle("retryResolution", (ctx) =>
        map(arena.retryResolution(ctx.params.turnID, ctx.payload.mode, ctx.payload.answers)),
      )
      .handle("retryComparison", (ctx) => map(arena.retryComparison(ctx.params.turnID)))
      .handle("stop", (ctx) => map(arena.stop(ctx.params.turnID)))
      .handle("resolveStop", (ctx) =>
        map(
          arena.resolveStop(ctx.params.turnID, ctx.payload.resolution, ctx.payload.revision, {
            discardReason: ctx.payload.discardReason,
            discardReasonText: ctx.payload.discardReasonText,
            token: ctx.payload.token,
          }),
        ),
      )
      .handle("inspectCheckout", (ctx) => map(arena.inspectCheckout(ctx.payload.root)))
      .handle("prepareCheckout", (ctx) =>
        map(arena.prepareCheckout(ctx.payload.root).pipe(Effect.as(HttpApiSchema.NoContent.make()))),
      )
      .handle("releaseCheckout", (ctx) =>
        map(arena.releaseCheckout(ctx.payload.root).pipe(Effect.as(HttpApiSchema.NoContent.make()))),
      )
      .handle("trimEnvironments", (ctx) => map(arena.trimEnvironments(ctx.payload.keep, ctx.payload.volumeOf)))
      .handle("removeOrphanPools", (ctx) => map(arena.removeOrphanPools(ctx.payload.checkouts)))
      .handle("prewarmProject", (ctx) =>
        map(arena.prewarmProject(ctx.payload.root).pipe(Effect.as(HttpApiSchema.NoContent.make()))),
      )
      .handle("projectCloudSync", (ctx) =>
        Effect.promise(() => cloudSyncRoot(ctx.payload.root)).pipe(
          Effect.tap((root) =>
            root.kind === "unknown"
              ? Effect.logWarning("cloud sync check failed", { root: ctx.payload.root, reason: root.reason })
              : Effect.void,
          ),
          Effect.map((root) => ({ provider: root.kind === "synced" ? root.provider : null })),
        ),
      )
      .handle("seedWorktree", (ctx) =>
        map(
          Effect.tryPromise({
            try: () => seedWorktreeIgnoredContent({ source: ctx.payload.source, target: ctx.payload.target }),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }),
        ),
      )
      .handle("metadata", (ctx) =>
        map(
          Effect.tryPromise({
            try: (signal) => generateMetadata(ctx.payload, signal),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }),
        ),
      )
  }),
)
