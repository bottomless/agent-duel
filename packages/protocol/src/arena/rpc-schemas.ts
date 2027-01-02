import { z } from "zod";

export const ArenaSideSchema = z.enum(["a", "b"]);
export const ArenaReplyTargetSchema = z.enum(["a", "b", "both"]);
export const ArenaVoteSchema = z.enum(["a", "b", "tie"]);
/** Opaque to the app, daemon and engine; the control plane reads it at the reveal. */
export const ArenaVoteTokenSchema = z.string().min(1).max(16_384);
export const ArenaBattleStateSchema = z.enum([
  "creating",
  "worktrees_ready",
  "running",
  "early_selected",
  "finalizing",
  "awaiting_vote",
  "applying",
  "canonicalizing",
  "cleanup_pending",
  "complete",
  "stopping",
  "awaiting_stop_resolution",
  "discarding",
  "discarded",
  "creation_failed",
  "finalization_failed",
  "application_failed",
  "canonicalization_failed",
  "interrupted_recovery",
]);
export const ArenaActiveOperationSchema = z.enum([
  "preparing_workspaces",
  "copying_environment",
  "checking_workspace",
  "releasing_environment",
  "stopping_agents",
  "pausing_services",
  "snapshotting_changes",
  "resuming_services",
  "importing_results",
  "archiving_transcripts",
  "preserving_results",
  "applying_changes",
  "updating_conversation",
  "releasing_loser",
]);
export const ArenaOperationProgressSchema = z.discriminatedUnion("state", [
  z
    .object({
      operation: ArenaActiveOperationSchema,
      startedAt: z.number(),
      state: z.literal("running"),
    })
    .passthrough(),
  z
    .object({
      operation: ArenaActiveOperationSchema,
      startedAt: z.number(),
      finishedAt: z.number(),
      state: z.literal("completed"),
    })
    .passthrough(),
  z
    .object({
      operation: ArenaActiveOperationSchema,
      startedAt: z.number(),
      finishedAt: z.number(),
      state: z.literal("failed"),
    })
    .passthrough(),
  z
    .object({
      operation: ArenaActiveOperationSchema,
      startedAt: z.number(),
      finishedAt: z.number(),
      state: z.literal("interrupted"),
    })
    .passthrough(),
]);

const ArenaIdentitySchema = z.object({ name: z.string() }).passthrough();
const ArenaIdentitiesSchema = z
  .object({ a: ArenaIdentitySchema, b: ArenaIdentitySchema })
  .passthrough();

// Keep this public shape to UI-safe labels and relative diagnostics. Absolute
// paths and copy identities remain behind trusted local-host inspection surfaces.
const ArenaCopyOmissionSchema = z
  .object({
    relativePath: z.string(),
    omissionReason: z.string().optional(),
  })
  .passthrough();

const ArenaServiceSchema = z
  .object({
    kind: z.literal("owned_process"),
    command: z.string(),
    relativeCwd: z.string(),
    listeners: z.array(
      z
        .object({
          port: z.number(),
          alias: z.string().optional(),
        })
        .passthrough(),
    ),
    proxyRoutes: z.array(
      z
        .object({
          hostname: z.string(),
          url: z.string().optional(),
          port: z.number().optional(),
          alias: z.string().optional(),
          active: z.boolean(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const ArenaTransitionStoppedCommandSchema = z
  .object({
    command: z.string(),
    relativeCwd: z.string(),
    status: z.enum(["stopped", "already_absent", "failed"]),
    verified: z.boolean(),
    listeners: z
      .array(
        z
          .object({
            alias: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
    error: z.string().optional(),
  })
  .passthrough();

const ArenaTransitionSummarySchema = z
  .object({
    commandsStopped: z.number(),
    commandsAlreadyAbsent: z.number(),
    stopFailures: z.number(),
    listenersReleased: z.number(),
    pathsOmitted: z.number(),
  })
  .passthrough();

const ArenaEnvironmentTransitionSchema = z
  .object({
    id: z.string(),
    previousWinningRunID: z.string(),
    stoppedCommands: z.array(ArenaTransitionStoppedCommandSchema),
    copyOmissions: z.array(ArenaCopyOmissionSchema),
    summary: ArenaTransitionSummarySchema.optional(),
    createdAt: z.string(),
  })
  .passthrough();

/** A retry's mode: drop the winner, or put back a checkout an apply left half written. */
export const ArenaRetryModeSchema = z.enum(["discard_winner", "restore_workspace"]);
export type ArenaRetryMode = z.infer<typeof ArenaRetryModeSchema>;

const ArenaRefOutcomeSchema = z
  .object({
    ref: z.string(),
    action: z.enum(["created", "updated", "deleted", "skipped"]),
    reason: z.string().optional(),
    /** Where the value the write replaced is kept. */
    backupRef: z.string().optional(),
    /** Commits the ref no longer reaches after the write. */
    removed: z.number().optional(),
    /** How a branch both sides changed was combined, when Arena replayed one side onto the other. */
    how: z.enum(["agent_on_yours", "yours_on_agent"]).optional(),
  })
  .passthrough();

export const ArenaBranchActionSchema = z.enum([
  "agent",
  "yours",
  "agent_on_yours",
  "yours_on_agent",
  "combine",
]);
export type ArenaBranchAction = z.infer<typeof ArenaBranchActionSchema>;
const ArenaAgentMoveSchema = z.enum(["created", "added", "rewrote", "deleted"]);
const ArenaYourMoveSchema = z.enum(["untouched", "created", "added", "rewrote", "deleted"]);
const ArenaOccupiedChoiceSchema = z.enum(["take", "stay"]);
const ArenaSwitchedChoiceSchema = z.enum(["move", "stay"]);

/**
 * One question the review asks before the winner is written. `key` names its subject -- a full
 * ref name, or `@edits`, `@occupied`, `@busy` -- and `fingerprint` changes when
 * the situation behind it does; an answer carries both back.
 */
export const ArenaReviewItemSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("ref"),
      key: z.string(),
      fingerprint: z.string(),
      namespace: z.enum(["branch", "tag", "remote"]),
      agentMove: ArenaAgentMoveSchema,
      yourMove: ArenaYourMoveSchema,
      proposal: z.union([ArenaBranchActionSchema, z.literal("ask_agent")]),
      choices: z.array(ArenaBranchActionSchema),
      checkout: z.boolean(),
      checkedOutAt: z.string().optional(),
      clash: z.array(z.string()).optional(),
      agentRef: z.string().optional(),
      lost: z.number().optional(),
      lostSubjects: z.array(z.string()).optional(),
      rewound: z.boolean().optional(),
      agentSubject: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("edits"),
      key: z.literal("@edits"),
      fingerprint: z.string(),
      paths: z.array(z.string()),
      unmergeable: z.array(z.string()),
      choices: z.array(z.enum(["combine", "agent", "yours"])),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("occupied"),
      key: z.literal("@occupied"),
      fingerprint: z.string(),
      branch: z.string(),
      path: z.string(),
      proposal: ArenaOccupiedChoiceSchema,
      choices: z.array(ArenaOccupiedChoiceSchema),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("switched"),
      key: z.literal("@switched"),
      fingerprint: z.string(),
      from: z.string(),
      to: z.string(),
      clash: z.array(z.string()).optional(),
      agentRef: z.string().optional(),
      start: z.string().optional(),
      gone: z.boolean().optional(),
      choices: z.array(ArenaSwitchedChoiceSchema),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("busy"),
      key: z.literal("@busy"),
      fingerprint: z.string(),
      operation: z.string(),
    })
    .passthrough(),
]);
export type ArenaReviewItem = z.infer<typeof ArenaReviewItemSchema>;

export const ArenaReviewAnswerSchema = z.object({
  key: z.string(),
  fingerprint: z.string(),
  choice: z.union([ArenaBranchActionSchema, ArenaOccupiedChoiceSchema, ArenaSwitchedChoiceSchema]),
});
export type ArenaReviewAnswer = z.infer<typeof ArenaReviewAnswerSchema>;

const ArenaBlockedPublishingSchema = z.enum(["push", "pull_request", "both"]);

const ArenaGitApplicationSchema = z
  .object({
    blockedPublishing: ArenaBlockedPublishingSchema.optional(),
    publishOffer: z
      .object({
        id: z.string(),
        commit: z.string(),
        branch: z.string(),
        branches: z.array(z.string()).optional(),
        pullRequest: z
          .object({
            head: z.string(),
            base: z.string().optional(),
            draft: z.boolean().optional(),
            title: z.string().optional(),
            body: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
    push: z
      .object({
        branch: z.string(),
        branches: z.array(z.string()).optional(),
        state: z.enum(["published", "failed", "unknown"]),
        reason: z.string().optional(),
        pullRequestUrl: z.string().optional(),
      })
      .optional(),
    // `review` alone describes work not yet done: the promotion stopped before writing anything,
    // and `review.items` are the questions it needs answered first.
    state: z.enum([
      "pending",
      "applied",
      "blocked",
      "failed",
      "conflicted",
      "manual",
      "review",
      "discarded",
    ]),
    reason: z.string().optional(),
    resultCommit: z.string().optional(),
    branch: z.string().optional(),
    baseCommit: z.string().optional(),
    conflicts: z.array(z.string()).optional(),
    /** `review` only: the open questions, and the refs written without asking once they are answered. */
    review: z
      .object({
        items: z.array(ArenaReviewItemSchema),
        planned: z.array(
          z.object({ ref: z.string(), action: ArenaBranchActionSchema }).passthrough(),
        ),
        switchTo: z.string().optional(),
      })
      .passthrough()
      .optional(),
    /** The workspace holds part of the winner and Arena could not undo it; restoring puts it back. */
    partial: z.object({}).passthrough().optional(),
    /** Where a discarded workspace state was preserved, so the user can get it back. */
    discardedRef: z.string().optional(),
    /** Refs the vote wrote or skipped, the checkout's own branch first when Arena combined or created it. */
    refs: z.array(ArenaRefOutcomeSchema).optional(),
    /** The branch the vote moved this workspace to, when it is not the one the battle started on. */
    switchedTo: z.string().optional(),
  })
  .passthrough();

const ArenaResolutionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("vote"),
      vote: ArenaVoteSchema,
      appliedSide: ArenaSideSchema,
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("stopped"),
      resolution: z.enum(["discard", "apply_a", "apply_b"]),
      appliedSide: ArenaSideSchema.optional(),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("early"),
      vote: ArenaSideSchema,
      appliedSide: ArenaSideSchema,
    })
    .passthrough(),
  z.object({ kind: z.literal("aborted"), reason: z.string() }).passthrough(),
]);

export const ArenaHistoryItemSchema = z
  .object({
    unansweredReplies: z
      .array(z.object({ text: z.string(), replyID: z.string().optional() }))
      .optional(),
    id: z.string(),
    index: z.number(),
    state: ArenaBattleStateSchema,
    resolution: ArenaResolutionSchema.optional(),
    vote: ArenaVoteSchema.optional(),
    // The chosen side applied, but the vote does not count because a side failed.
    voteDiscardedReason: z.enum(["contestant_failed"]).optional(),
    // The applied side had failed and the voter took its work anyway.
    acceptedFailedSide: ArenaSideSchema.optional(),
    // A discarded turn's prompt, which no session holds for the chat to show.
    prompt: z.string().optional(),
    selectedEarly: z.boolean().optional(),
    appliedSide: ArenaSideSchema.optional(),
    canonicalUserMessageID: z.string().optional(),
    canonicalLastMessageID: z.string().optional(),
    appliedDurationMs: z.number().nonnegative().optional(),
    endedAt: z.string().optional(),
    identities: ArenaIdentitiesSchema.optional(),
    gitApplication: ArenaGitApplicationSchema.optional(),
    transition: ArenaEnvironmentTransitionSchema.optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough();

export const ArenaRunSchema = z
  .object({
    id: z.string(),
    side: ArenaSideSchema,
    sessionID: z.string(),
    descendantSessionIDs: z.array(z.string()),
    worktree: z.string(),
    worktreeName: z.string(),
    branchAtRun: z.string().optional(),
    worktreeActive: z.boolean(),
    copyOmissions: z.array(ArenaCopyOmissionSchema).optional(),
    portAliases: z.record(z.string(), z.number()).optional(),
    services: z.array(ArenaServiceSchema).optional(),
    retention: z.enum(["none", "retained_until_next_send", "cleanup_failed"]).optional(),
    spendingEnded: z.literal(true).optional(),
    runState: z.enum(["pending", "complete", "stopped", "error", "interrupted"]),
    error: z.string().optional(),
    startedAt: z.string().optional(),
    firstEventAt: z.string().optional(),
    lastEventAt: z.string().optional(),
    completedAt: z.string().optional(),
    durationMs: z.number().nullable(),
    // Time worked before the current request; see the engine's `RunDocument`.
    priorDurationMs: z.number().optional(),
    // When the run waited for an answer or a permission or the machine slept, oldest first and never
    // overlapping. The last has no end while the run still waits. See the engine's `pauseSpans`.
    userWaits: z
      .array(z.object({ startedAt: z.string(), endedAt: z.string().optional() }))
      .optional(),
    promptMessageID: z.string().optional(),
    // The files in conflict in a merge the side left open. Its result holds them as they are.
    unmergedPaths: z.array(z.string()).optional(),
    // The save waits until the program closes this file of the side, and then goes on by itself.
    waitingForFile: z.object({ file: z.string(), program: z.string() }).optional(),
    diff: z
      .object({
        files: z.number(),
        additions: z.number(),
        deletions: z.number(),
      })
      .passthrough()
      .optional(),
    finalCommit: z.string().optional(),
    blockedPublishing: ArenaBlockedPublishingSchema.optional(),
    pushChoice: z
      .object({
        actions: z
          .array(z.object({ args: z.array(z.string()), branches: z.array(z.string()) }))
          .optional(),
        branch: z.string(),
        branches: z.array(z.string()).optional(),
        id: z.string(),
        pullRequest: z
          .object({ head: z.string(), base: z.string().optional(), draft: z.boolean().optional() })
          .optional(),
      })
      .optional(),
    finalTree: z.string().optional(),
    permanentRef: z.string().optional(),
    selectable: z.boolean(),
    applicable: z.boolean(),
    // Its work can be accepted though it failed (`canAcceptFailed` in the engine's `arena/domain.ts`).
    canAcceptFailed: z.boolean().optional(),
    identity: ArenaIdentitySchema.optional(),
    messages: z.array(z.unknown()).optional(),
    parts: z.record(z.string(), z.array(z.unknown())).optional(),
    /** The steers the model has not received yet. They are in `messages` too, at the end. */
    queuedMessageIDs: z.array(z.string()).optional(),
    /** How many of the thread's oldest messages the engine left out to keep the battle loadable. */
    activityOmitted: z.number().optional(),
    status: z.unknown().optional(),
    permissions: z.array(z.unknown()).optional(),
    questions: z.array(z.unknown()).optional(),
  })
  .passthrough();

// One value of the difference summary's table and the line it is about: an added line numbered in
// that side's file; a removed one, or one the side kept where the other removed it, numbered in the
// base (`arena/comparison-links.ts` in the engine).
export const ArenaSummaryLinkSchema = z.object({
  row: z.number(),
  side: ArenaSideSchema,
  file: z.string(),
  change: z.enum(["add", "remove", "keep"]),
  line: z.number(),
  text: z.string(),
});

export const ArenaSnapshotSchema = z
  .object({
    chat: z
      .object({
        id: z.string(),
        status: z.enum(["ready", "battle_active", "blocked", "failed", "archived"]),
        canonicalSessionID: z.string(),
        canonicalSHA: z.string(),
        shellStops: z.array(z.object({ startedAt: z.number(), stoppedAt: z.number() })).optional(),
        activeTurnID: z.string().optional(),
        blockedReason: z.string().optional(),
        trunkConflicts: z.array(z.string()).optional(),
        trunk: z
          .object({
            worktreeName: z.string(),
            branch: z.string().optional(),
          })
          .passthrough(),
      })
      .passthrough(),
    environment: z
      .object({
        retainedWinner: z
          .object({
            runID: z.string(),
            side: ArenaSideSchema,
            worktreeName: z.string(),
            branch: z.string().optional(),
            state: z.enum(["live", "stopping", "cleanup_failed"]),
          })
          .passthrough()
          .optional(),
        warmPair: z
          .object({
            generation: z.number(),
            state: z.enum(["pending", "ready", "failed"]),
            sides: z.array(
              z
                .object({
                  side: ArenaSideSchema,
                  worktreeName: z.string(),
                  branch: z.string().optional(),
                  ready: z.boolean(),
                })
                .passthrough(),
            ),
            error: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
    singleAgent: z
      .object({
        id: z.string(),
        modelSize: z.enum(["medium", "frontier"]),
        ratingRequired: z.boolean(),
        completed: z.boolean(),
        stopped: z.boolean(),
        revealed: z.boolean(),
        vote: z.enum(["up", "down"]).optional(),
        identity: ArenaIdentitySchema.optional(),
      })
      .passthrough()
      .optional(),
    // Each single-agent turn under its prompt's message ID: Medium named, frontier once rated.
    singleAgentTurns: z
      .array(
        z
          .object({
            messageID: z.string(),
            // The sender's ID for the prompt: a prompt the daemon sent shows under it until reread.
            clientMessageID: z.string().optional(),
            modelSize: z.enum(["medium", "frontier"]),
            identity: ArenaIdentitySchema.optional(),
          })
          .passthrough(),
      )
      .optional(),
    turn: ArenaHistoryItemSchema.extend({
      prompt: z.string(),
      attachments: z
        .array(z.object({ kind: z.enum(["image", "text", "file"]), label: z.string() }))
        .optional(),
      baseSHA: z.string(),
      // The checkout had uncommitted work, so `baseSHA` is a snapshot commit of it on top of HEAD.
      startedWithUncommittedWork: z.boolean().optional(),
      comparisonState: z.enum(["pending", "running", "complete", "skipped", "failed"]),
      activeOperations: z.array(ArenaActiveOperationSchema).optional(),
      operationProgress: z.array(ArenaOperationProgressSchema).optional(),
      spendingLimit: z.enum(["battle_spend_limit", "battle_follow_up_limit"]).optional(),
      // The follow-up target whose allowance is used up while the other can still take replies:
      // `one` refuses replies to Agent A or B alone, `both` refuses replies to Both.
      followUpTargetLimit: z.enum(["one", "both"]).optional(),
      decisionRevision: z.number().int().nonnegative().optional(),
      canVote: z.boolean(),
      // Both results can be chosen (`canTie` in the engine's `arena/domain.ts`).
      canTie: z.boolean(),
      // Discard instead of applying a result: at the vote or after a stop.
      canDiscardBattle: z.boolean(),
      // An engine restart cut a side off: no vote until the battle is retried or discarded
      // (`canResumeBattle` in the engine's `arena/domain.ts`).
      canResumeBattle: z.boolean(),
      // Retry continues every side that can go on, together (`battleRetries`).
      canRetry: z.boolean(),
      canRetryResolution: z.boolean(),
      canDiscardWinner: z.boolean().optional(),
      revealed: z.boolean(),
      stoppingAt: z.string().optional(),
      // The disk was short when the battle started; it runs anyway (`ArenaDiskSpace`).
      lowDiskSpace: z.object({ freeBytes: z.number(), neededBytes: z.number() }).optional(),
      // Saving the battle waits for disk space; it goes on once there is room.
      waitingForDiskSince: z.string().optional(),
    })
      .passthrough()
      .optional(),
    history: z.array(ArenaHistoryItemSchema),
    runs: z.array(ArenaRunSchema),
    events: z.array(z.unknown()),
    comparison: z
      .object({
        state: z.enum(["pending", "running", "complete", "failed"]),
        output: z.string().optional(),
        links: z.array(ArenaSummaryLinkSchema).optional(),
        title: z.string().optional(),
        truncated: z.boolean(),
        omittedArtifacts: z.array(z.string()),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

// Where one retained run of lines starts in this side's file, 1-based.
const ArenaFileRegionSchema = z
  .object({
    start: z.number(),
    lines: z.number(),
  })
  .passthrough();

const ArenaFileContentSchema = z
  .object({
    content: z.string(),
    truncated: z.boolean(),
    missing: z.boolean(),
    // Absent means content is the whole file -- an older daemon never sends it. Present, it
    // says which parts of the file content holds, so the viewer can number lines correctly
    // and name what sits between them instead of running them together.
    regions: z.array(ArenaFileRegionSchema).optional(),
    // Lines in the whole file, sent alongside regions so the viewer can name the part
    // after the last window as well as the parts between them.
    lines: z.number().optional(),
  })
  .passthrough();

// One row per file touched by either contestant, carrying its content at base, A,
// and B so the UI can render a three-way comparison (Agent A / base / Agent B)
// instead of an A -> B delta that mixes both sides' edits into one confusing patch.
const ArenaThreeWayFileSchema = z
  .object({
    file: z.string(),
    binary: z.boolean(),
    additionsA: z.number(),
    deletionsA: z.number(),
    additionsB: z.number(),
    deletionsB: z.number(),
    base: ArenaFileContentSchema.optional(),
    a: ArenaFileContentSchema.optional(),
    b: ArenaFileContentSchema.optional(),
  })
  .passthrough();

// How the two contestants' work on one file relates, decided by git's three-way merge
// of A and B over the frozen base: `diverging` is a conflict (same region, different
// content), `compatible` merged cleanly, `identical` is the same result on both sides,
// `only_a`/`only_b` means the other side left the file alone.
export const ArenaDivergenceStatusSchema = z.enum([
  "identical",
  "only_a",
  "only_b",
  "compatible",
  "diverging",
  "binary",
]);

const ArenaDivergenceFileSchema = z
  .object({
    file: z.string(),
    status: ArenaDivergenceStatusSchema,
    // The file as merge-tree wrote it, conflicts left as zdiff3 blocks. Only for
    // compatible and diverging files small enough to send whole.
    merged: ArenaFileContentSchema.optional(),
  })
  .passthrough();

// One file either contestant changed, without contents: the Changes row.
const ArenaComparisonFileSchema = z
  .object({
    file: z.string(),
    binary: z.boolean(),
    additionsA: z.number(),
    deletionsA: z.number(),
    additionsB: z.number(),
    deletionsB: z.number(),
    status: ArenaDivergenceStatusSchema,
  })
  .passthrough();

export const ArenaComparisonDiffSchema = z
  .object({
    turnID: z.string(),
    baseCommit: z.string(),
    a: z
      .object({
        commit: z.string(),
        tree: z.string(),
        ref: z.string().optional(),
      })
      .passthrough(),
    b: z
      .object({
        commit: z.string(),
        tree: z.string(),
        ref: z.string().optional(),
      })
      .passthrough(),
    treesEqual: z.boolean(),
    // Every file either side changed, in path order. Contents come per file, on request.
    files: z.array(ArenaComparisonFileSchema),
  })
  .passthrough();

export const ArenaComparisonFileDiffSchema = z
  .object({
    turnID: z.string(),
    file: ArenaThreeWayFileSchema,
    divergence: ArenaDivergenceFileSchema,
  })
  .passthrough();

const ArenaAgentRequestFields = {
  requestId: z.string(),
  agentId: z.string(),
} as const;
/** Events per flush. A larger batch means the client's buffer is broken, not that the review was long. */
export const ARENA_REVIEW_FLUSH_LIMIT = 500;
const ArenaReviewEventFields = {
  id: z.string(),
  /** One value per mounting of the card; `offsetMs` restarts at zero with it. */
  mountId: z.string(),
  offsetMs: z.number(),
  clientAtMs: z.number(),
} as const;
const ArenaSnapshotResponsePayloadSchema = z.object({
  requestId: z.string(),
  snapshot: ArenaSnapshotSchema,
});

export const ArenaSessionResolveRequestSchema = z.object({
  type: z.literal("arena.session.resolve.request"),
  ...ArenaAgentRequestFields,
});
export const ArenaSessionResolveResponseSchema = z.object({
  type: z.literal("arena.session.resolve.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaSingleAgentVoteRequestSchema = z.object({
  type: z.literal("arena.single_agent.vote.request"),
  ...ArenaAgentRequestFields,
  ratingId: z.string().optional(),
  vote: z.enum(["up", "down"]),
  token: ArenaVoteTokenSchema.optional(),
});
export const ArenaSingleAgentVoteResponseSchema = z.object({
  type: z.literal("arena.single_agent.vote.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
/**
 * `available`: this daemon runs Arena on the user's own OpenRouter key instead of an account.
 * `configured`: it holds that key in memory.
 */
export const ArenaByokStatusSchema = z.object({
  available: z.boolean(),
  configured: z.boolean(),
});
export type ArenaByokStatus = z.infer<typeof ArenaByokStatusSchema>;
/**
 * A client that just connected sends `keyHandover: "pending"` before it reads its stored key, and
 * `"none"` if it has none. While a key may still arrive, a daemon without one holds Arena starts
 * for it rather than failing the chats the client reopens.
 */
export const ArenaByokKeyHandoverSchema = z.enum(["pending", "none"]);
export type ArenaByokKeyHandover = z.infer<typeof ArenaByokKeyHandoverSchema>;
export const ArenaByokStatusGetRequestSchema = z.object({
  type: z.literal("arena.byok.status.get.request"),
  requestId: z.string(),
  keyHandover: ArenaByokKeyHandoverSchema.optional(),
});
export const ArenaByokStatusGetResponseSchema = z.object({
  type: z.literal("arena.byok.status.get.response"),
  payload: z.object({
    requestId: z.string(),
    ...ArenaByokStatusSchema.shape,
  }),
});
/**
 * The page the control plane serves over a vote button for one battle turn or single-agent rating.
 * A daemon without a control plane answers `none`, and the app's own buttons take the click. One
 * that has a control plane and got no page from it answers `unavailable` with why, so the app can
 * ask again instead of taking that for an answer.
 */
export const ArenaHostedButtonPageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), url: z.string().url() }),
  z.object({ status: z.literal("none") }),
  z.object({ status: z.literal("unavailable"), detail: z.string().max(64) }),
]);
export type ArenaHostedButtonPage = z.infer<typeof ArenaHostedButtonPageSchema>;
export const ArenaHostedButtonGetRequestSchema = z.object({
  type: z.literal("arena.hosted_button.get.request"),
  requestId: z.string(),
  kind: z.enum(["battle", "single"]),
  scopeId: z.string().min(1),
});
export const ArenaHostedButtonGetResponseSchema = z.object({
  type: z.literal("arena.hosted_button.get.response"),
  payload: z.object({
    requestId: z.string(),
    page: ArenaHostedButtonPageSchema,
  }),
});
export const ArenaByokKeySetResultSchema = z.object({ configured: z.boolean() });
export type ArenaByokKeySetResult = z.infer<typeof ArenaByokKeySetResultSchema>;
/** `null` clears the key. */
export const ArenaByokKeySetRequestSchema = z.object({
  type: z.literal("arena.byok.key.set.request"),
  requestId: z.string(),
  key: z.string().nullable(),
});
export const ArenaByokKeySetResponseSchema = z.object({
  type: z.literal("arena.byok.key.set.response"),
  payload: z.object({
    requestId: z.string(),
    ...ArenaByokKeySetResultSchema.shape,
  }),
});
export const ArenaSnapshotGetRequestSchema = z.object({
  type: z.literal("arena.snapshot.get.request"),
  ...ArenaAgentRequestFields,
  chatId: z.string(),
});
export const ArenaSnapshotGetResponseSchema = z.object({
  type: z.literal("arena.snapshot.get.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaTurnGetRequestSchema = z.object({
  type: z.literal("arena.turn.get.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
});
export const ArenaTurnGetResponseSchema = z.object({
  type: z.literal("arena.turn.get.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
/**
 * What a battle message carries besides its text, in the same shape `send_agent_message` uses.
 * Attachments stay loose here because their schema lives in `messages.ts`, which imports this file;
 * the daemon normalizes them with `normalizeAgentAttachments`.
 */
const ArenaPromptAttachmentFields = {
  images: z.array(z.object({ data: z.string(), mimeType: z.string() })).optional(),
  attachments: z.array(z.unknown()).optional(),
};
export const ArenaTurnStartRequestSchema = z.object({
  type: z.literal("arena.turn.start.request"),
  ...ArenaAgentRequestFields,
  chatId: z.string(),
  prompt: z.string(),
  ...ArenaPromptAttachmentFields,
  /** Trimmed prompt length, only when all submitted text came from paste events. */
  pastedChars: z.number().int().nonnegative().optional(),
});
export const ArenaTurnStartResponseSchema = z.object({
  type: z.literal("arena.turn.start.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaTurnReplyRequestSchema = z.object({
  type: z.literal("arena.turn.reply.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
  prompt: z.string(),
  target: ArenaReplyTargetSchema,
  ...ArenaPromptAttachmentFields,
});
export const ArenaTurnReplyResponseSchema = z.object({
  type: z.literal("arena.turn.reply.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaRunSteerInterruptRequestSchema = z.object({
  type: z.literal("arena.run.steer.interrupt.request"),
  ...ArenaAgentRequestFields,
  runId: z.string(),
  messageId: z.string(),
});
export const ArenaRunSteerInterruptResponseSchema = z.object({
  type: z.literal("arena.run.steer.interrupt.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaRunSteerDiscardRequestSchema = z.object({
  type: z.literal("arena.run.steer.discard.request"),
  ...ArenaAgentRequestFields,
  runId: z.string(),
  messageIds: z.array(z.string()).min(1),
});
export const ArenaRunSteerDiscardResponseSchema = z.object({
  type: z.literal("arena.run.steer.discard.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
/**
 * What a voter did while reviewing a battle. Every variant carries `side` at
 * most: the app does not know which model it is drawing, and this stream must
 * not become the thing that tells it.
 */
export const ArenaReviewEventSchema = z.discriminatedUnion("type", [
  z.object({ ...ArenaReviewEventFields, type: z.literal("battle.opened") }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("battle.waiting") }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("battle.settled") }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("window.focus") }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("window.blur") }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("focus.toggled"), on: z.boolean() }),
  z.object({
    ...ArenaReviewEventFields,
    type: z.literal("tab.viewed"),
    tab: z.enum(["verdict", "changes"]),
  }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("review.collapsed"), on: z.boolean() }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("verdict.expanded") }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("verdict.folded") }),
  z.object({
    ...ArenaReviewEventFields,
    type: z.literal("file.selected"),
    file: z.string(),
    index: z.number().int().nonnegative(),
  }),
  z.object({
    ...ArenaReviewEventFields,
    type: z.literal("diff.scrolled"),
    file: z.string(),
    depth: z.number().min(0).max(1),
  }),
  z.object({
    ...ArenaReviewEventFields,
    type: z.literal("layout.changed"),
    layout: z.enum(["split", "single"]),
  }),
  z.object({
    ...ArenaReviewEventFields,
    type: z.literal("contestant.expanded"),
    side: ArenaSideSchema,
  }),
  z.object({
    ...ArenaReviewEventFields,
    type: z.literal("activity.expanded"),
    side: ArenaSideSchema,
  }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("vote.hovered"), side: ArenaSideSchema }),
  z.object({
    ...ArenaReviewEventFields,
    type: z.literal("early_pick.hovered"),
    side: ArenaSideSchema,
  }),
  z.object({ ...ArenaReviewEventFields, type: z.literal("preview.opened"), side: ArenaSideSchema }),
]);
export type ArenaReviewEvent = z.infer<typeof ArenaReviewEventSchema>;

export const ArenaReviewIngestResultSchema = z.object({
  received: z.number(),
  accepted: z.number(),
});
export type ArenaReviewIngestResult = z.infer<typeof ArenaReviewIngestResultSchema>;

export const ArenaTurnRecordReviewRequestSchema = z.object({
  type: z.literal("arena.turn.record_review.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
  events: z.array(ArenaReviewEventSchema).max(ARENA_REVIEW_FLUSH_LIMIT),
});
export const ArenaTurnRecordReviewResponseSchema = z.object({
  type: z.literal("arena.turn.record_review.response"),
  payload: z.object({
    requestId: z.string(),
    ...ArenaReviewIngestResultSchema.shape,
  }),
});

export const ArenaTurnVoteRequestSchema = z.object({
  type: z.literal("arena.turn.vote.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
  vote: ArenaVoteSchema,
  context: z.object({ revision: z.number().int().nonnegative(), early: z.boolean() }).optional(),
  acceptFailed: z.boolean().optional(),
  pushChoiceId: z.string().optional(),
  dismissPush: z.boolean().optional(),
  token: ArenaVoteTokenSchema.optional(),
});
export const ArenaTurnVoteResponseSchema = z.object({
  type: z.literal("arena.turn.vote.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaTurnStopRequestSchema = z.object({
  type: z.literal("arena.turn.stop.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
});
export const ArenaTurnStopResponseSchema = z.object({
  type: z.literal("arena.turn.stop.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaTurnRetryRequestSchema = z.object({
  type: z.literal("arena.turn.retry.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
});
export const ArenaTurnRetryResponseSchema = z.object({
  type: z.literal("arena.turn.retry.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaDiscardReasonSchema = z.enum(["both_wrong", "changed_mind", "other"]);
export type ArenaDiscardReason = z.infer<typeof ArenaDiscardReasonSchema>;
export interface ArenaResolveStopOptions {
  readonly discardReason?: ArenaDiscardReason;
  /** Free text that only accompanies `discardReason: "other"`. */
  readonly discardReasonText?: string;
  readonly token?: string;
}
export const ArenaTurnResolveStopRequestSchema = z.object({
  type: z.literal("arena.turn.resolve_stop.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
  resolution: z.enum(["discard", "apply_a", "apply_b"]),
  revision: z.number().int().nonnegative(),
  discardReason: ArenaDiscardReasonSchema.optional(),
  /** Free text that only accompanies `discardReason: "other"`; the dialog hides it otherwise. */
  discardReasonText: z.string().trim().min(1).max(500).optional(),
  token: ArenaVoteTokenSchema.optional(),
});
export const ArenaTurnResolveStopResponseSchema = z.object({
  type: z.literal("arena.turn.resolve_stop.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaTurnRetryComparisonRequestSchema = z.object({
  type: z.literal("arena.turn.retry_comparison.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
});
export const ArenaTurnRetryComparisonResponseSchema = z.object({
  type: z.literal("arena.turn.retry_comparison.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaTurnRetryResolutionRequestSchema = z.object({
  type: z.literal("arena.turn.retry_resolution.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
  /** Discards the winner instead of applying it; absent for a retry or a review answer. */
  mode: ArenaRetryModeSchema.optional(),
  /** Answers to a `review` application. */
  answers: z.array(ArenaReviewAnswerSchema).optional(),
});
export const ArenaTurnRetryResolutionResponseSchema = z.object({
  type: z.literal("arena.turn.retry_resolution.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaTurnDiffRequestSchema = z.object({
  type: z.literal("arena.turn.diff.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
});
export const ArenaTurnDiffResponseSchema = z.object({
  type: z.literal("arena.turn.diff.response"),
  payload: z.object({ requestId: z.string(), diff: ArenaComparisonDiffSchema }),
});
export const ArenaTurnGetFileDiffRequestSchema = z.object({
  type: z.literal("arena.turn.get_file_diff.request"),
  ...ArenaAgentRequestFields,
  turnId: z.string(),
  file: z.string(),
});
export const ArenaTurnGetFileDiffResponseSchema = z.object({
  type: z.literal("arena.turn.get_file_diff.response"),
  payload: z.object({ requestId: z.string(), fileDiff: ArenaComparisonFileDiffSchema }),
});
/** A run part whole: a snapshot sends its large tool fields shortened and lists them in `state.previewed`. */
export const ArenaRunGetPartRequestSchema = z.object({
  type: z.literal("arena.run.get_part.request"),
  ...ArenaAgentRequestFields,
  runId: z.string(),
  partId: z.string(),
  // Where the part lives, so the engine reads one row instead of the run's whole transcript.
  sessionId: z.string().optional(),
  messageId: z.string().optional(),
});
export const ArenaRunGetPartResponseSchema = z.object({
  type: z.literal("arena.run.get_part.response"),
  payload: z.object({ requestId: z.string(), part: z.unknown() }),
});
export const ArenaRunQuestionReplyRequestSchema = z.object({
  type: z.literal("arena.run.question.reply.request"),
  ...ArenaAgentRequestFields,
  runId: z.string(),
  questionRequestId: z.string(),
  answers: z.array(z.array(z.string())),
});
export const ArenaRunQuestionReplyResponseSchema = z.object({
  type: z.literal("arena.run.question.reply.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaRunQuestionRejectRequestSchema = z.object({
  type: z.literal("arena.run.question.reject.request"),
  ...ArenaAgentRequestFields,
  runId: z.string(),
  questionRequestId: z.string(),
});
export const ArenaRunQuestionRejectResponseSchema = z.object({
  type: z.literal("arena.run.question.reject.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});
export const ArenaPermissionReplySchema = z.enum(["once", "always", "reject"]);
export const ArenaRunPermissionReplyRequestSchema = z.object({
  type: z.literal("arena.run.permission.reply.request"),
  ...ArenaAgentRequestFields,
  runId: z.string(),
  permissionRequestId: z.string(),
  response: ArenaPermissionReplySchema,
});
export const ArenaRunPermissionReplyResponseSchema = z.object({
  type: z.literal("arena.run.permission.reply.response"),
  payload: ArenaSnapshotResponsePayloadSchema,
});

/** What a trim of idle chats' battle environments did (`arena.environments.trim`). */
export const ArenaEnvironmentTrimSchema = z.object({
  /** Chats that held battle environments before the trim. */
  chats: z.number(),
  /** Chats whose environments were released. */
  released: z.number(),
  /** Chats past the limit that could not give theirs up yet, such as one with a battle open. */
  kept: z.number(),
});
/** Keeps the `keep` most recently active chats' environments; 0 releases every idle chat's. */
export const ArenaEnvironmentsTrimRequestSchema = z.object({
  type: z.literal("arena.environments.trim.request"),
  requestId: z.string(),
  keep: z.number().int().min(0),
});
export const ArenaEnvironmentsTrimResponseSchema = z.object({
  type: z.literal("arena.environments.trim.response"),
  payload: z.object({
    requestId: z.string(),
    result: ArenaEnvironmentTrimSchema.nullable(),
    error: z.string().nullable(),
  }),
});
/** Free space where battle environments live, for the Storage settings. */
export const ArenaEnvironmentStatusSchema = z.object({
  /** The least free space among the open projects' volumes, or null when unknown. */
  freeBytes: z.number().nullable(),
  /** Below this, only the latest chat keeps its battle environments, whatever the limit says. */
  lowDiskBytes: z.number(),
});
export const ArenaEnvironmentsGetStatusRequestSchema = z.object({
  type: z.literal("arena.environments.get_status.request"),
  requestId: z.string(),
});
export const ArenaEnvironmentsGetStatusResponseSchema = z.object({
  type: z.literal("arena.environments.get_status.response"),
  payload: z.object({
    requestId: z.string(),
    status: ArenaEnvironmentStatusSchema.nullable(),
    error: z.string().nullable(),
  }),
});

/** A project whose folder a cloud sync client syncs, on Windows; battles there fail or run slowly. */
export const ArenaProjectCloudSyncSchema = z.object({
  /** What the sync client calls itself (`OneDrive - Personal`); null when it names nothing. */
  provider: z.string().nullable(),
  /** A folder on the daemon's computer to suggest moving the project into. */
  suggestedFolder: z.string(),
});
export const ArenaProjectGetCloudSyncRequestSchema = z.object({
  type: z.literal("arena.project.get_cloud_sync.request"),
  requestId: z.string(),
  cwd: z.string(),
});
export const ArenaProjectGetCloudSyncResponseSchema = z.object({
  type: z.literal("arena.project.get_cloud_sync.response"),
  payload: z.object({
    requestId: z.string(),
    cwd: z.string(),
    /** Null when nothing syncs the folder, or when Windows cannot tell. */
    cloudSync: ArenaProjectCloudSyncSchema.nullable(),
    /** Set when the engine could not be asked, such as before the user signs in; ask again later. */
    error: z.string().nullable(),
  }),
});

export type ArenaSnapshot = z.infer<typeof ArenaSnapshotSchema>;
export type ArenaProjectCloudSync = z.infer<typeof ArenaProjectCloudSyncSchema>;
export type ArenaEnvironmentStatus = z.infer<typeof ArenaEnvironmentStatusSchema>;
export type ArenaEnvironmentTrim = z.infer<typeof ArenaEnvironmentTrimSchema>;
export type ArenaRun = z.infer<typeof ArenaRunSchema>;
export type ArenaHistoryItem = z.infer<typeof ArenaHistoryItemSchema>;
export type ArenaComparisonDiff = z.infer<typeof ArenaComparisonDiffSchema>;
export type ArenaComparisonFile = z.infer<typeof ArenaComparisonFileSchema>;
export type ArenaComparisonFileDiff = z.infer<typeof ArenaComparisonFileDiffSchema>;
export type ArenaDivergenceFile = z.infer<typeof ArenaDivergenceFileSchema>;
export type ArenaDivergenceStatus = z.infer<typeof ArenaDivergenceStatusSchema>;
export type ArenaThreeWayFile = z.infer<typeof ArenaThreeWayFileSchema>;
export type ArenaFileContent = z.infer<typeof ArenaFileContentSchema>;
export type ArenaSide = z.infer<typeof ArenaSideSchema>;
export type ArenaSummaryLink = z.infer<typeof ArenaSummaryLinkSchema>;
export type ArenaReplyTarget = z.infer<typeof ArenaReplyTargetSchema>;
export type ArenaVote = z.infer<typeof ArenaVoteSchema>;
export type ArenaVoteContext = NonNullable<z.infer<typeof ArenaTurnVoteRequestSchema>["context"]>;
export type ArenaSingleAgentVote = "up" | "down";
export type ArenaPermissionReply = z.infer<typeof ArenaPermissionReplySchema>;
