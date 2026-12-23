import { structuredOutput } from "./structured-output.js";
import type { OpenCodeEvent, SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { Logger } from "pino";

import { randomUUID } from "node:crypto";

import type {
  AgentPromptInput,
  AgentRunOptions,
  AgentStreamEvent,
  SteerActiveTurnOptions,
  SteerResult,
} from "../../../agent-sdk-types.js";

import {
  isArenaAccountError,
  runWithArenaAccountSession,
} from "../../../../arena/account-session.js";

import { toDiagnosticErrorMessage } from "../../diagnostic-utils.js";

import {
  attachmentMetadata,
  buildPromptInput,
  withoutPrefix,
  type PromptInput,
} from "./attachments.js";

import { usageFromV2 } from "./mapping.js";

import { commands } from "./commands.js";

import type { V2Api } from "./api.js";

const INTERRUPT_SETTLE_POLL_MS = 25;
// Shorter than the agent manager's wait for an interrupt to return, so a stop that the session
// ignores still counts as acknowledged and ends the turn.
const STOP_SETTLE_MS = 1_000;
const INTERRUPT_RECONCILE_TIMEOUT_MS = 250;
const FALLBACK_EXECUTION_ERROR = "OpenCode execution failed";

type ExecutionEvent = Extract<
  OpenCodeEvent,
  {
    type:
      | "session.execution.started"
      | "session.execution.succeeded"
      | "session.execution.failed"
      | "session.execution.interrupted";
  }
>;
function isExecutionEvent(event: { type: string }): event is ExecutionEvent {
  return (
    event.type === "session.execution.started" ||
    event.type === "session.execution.succeeded" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted"
  );
}

type TurnResolution =
  | { outcome: "succeeded" }
  | { outcome: "interrupted" }
  | { outcome: "failed"; error: string };

/** OpenCode 2.2.2 and later stamp `time.busy` when an execution starts; the client type omits it. */
function sessionBusyTime(info: SessionInfo): number | undefined {
  const busy: unknown = Reflect.get(info.time, "busy");
  return typeof busy === "number" && Number.isFinite(busy) ? busy : undefined;
}

/**
 * OpenCode stamps `time.idle` and `outcome` together when an execution succeeds, fails, or is
 * interrupted, except for `reason: "shutdown"`, so a turn that resumes after a restart stays open.
 */
function isTurnFinalized(info: SessionInfo, turn: Turn): boolean {
  if (info.outcome === undefined || info.time.idle === undefined) return false;
  if (turn.baselineIdleTime !== undefined && info.time.idle <= turn.baselineIdleTime) return false;
  const busy = sessionBusyTime(info);
  if (busy !== undefined && info.time.idle < busy) return false;
  return true;
}

function readErrorMessage(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const message: unknown = Reflect.get(value, "message");
  return typeof message === "string" && message.length > 0 ? message : undefined;
}

/**
 * The failure reason among the newest messages, newest first: the idle message's error
 * (OpenCode 2.1+), else the latest assistant step's error (2.0.10-2.0.x). Stops at the
 * previous turn's boundary.
 */
function extractFailureMessage(tailDescending: readonly SessionMessageInfo[]): string {
  let seenIdle = false;
  for (const message of tailDescending) {
    if (message.type === "idle") {
      if (seenIdle) break;
      seenIdle = true;
      const idleError = readErrorMessage(Reflect.get(message, "error"));
      if (idleError) return idleError;
      continue;
    }
    if (message.type === "assistant") {
      const assistantError = readErrorMessage(message.error);
      if (assistantError) return assistantError;
      continue;
    }
    if (message.type === "user") break;
  }
  return FALLBACK_EXECUTION_ERROR;
}

/** Resolves true when `completion` settles or `signal` aborts, false after `pollMs`. */
async function waitForTurnOrPoll(
  completion: Promise<void>,
  pollMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const poll = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(true);
    timer = setTimeout(() => resolve(false), pollMs);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([completion.then(() => true), poll]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

interface TurnSnapshot {
  info: SessionInfo;
  history: SessionMessageInfo[];
}
interface TurnOptions {
  client(): V2Api;
  id: string;
  cwd: string;
  /** The Arena engine assigns each prompt its model, so commands reach it as prompts. */
  arena?: boolean;
  signal: AbortSignal;
  logger?: Logger;
  sessionIdleTime(): number | undefined;
  updateInfo?(info: SessionInfo): void;
  emit(event: AgentStreamEvent): void;
  reconcile(): Promise<TurnSnapshot>;
  scheduleReconcile(): void;
  clearPermissions(): Promise<void>;
  reportReconciliationError(error: unknown): void;
}
interface Turn {
  output?: ReturnType<typeof structuredOutput>;
  id: string;
  submitted: Promise<void>;
  completion: Promise<void>;
  settle(): void;
  accepted: boolean;
  requestDenied: boolean;
  interruptRequested: boolean;
  /** `time.idle` before this turn ran; only a later idle can be this turn's end. */
  baselineIdleTime: number | undefined;
}

interface DispatchOptions extends Pick<AgentRunOptions, "clientMessageId"> {
  output?: ReturnType<typeof structuredOutput>;
  /** The running turn this message joins. */
  steers?: string;
}

/**
 * Whether `/goal` with this text takes effect at once and sends the model nothing. The goal plugin
 * takes the quotes off an objective first. The Arena engine answers this for its own commands.
 */
function isGoalControl(text: string | undefined) {
  const control = text
    ?.trim()
    .replace(/^"([\s\S]*)"$|^'([\s\S]*)'$|^“([\s\S]*)”$|^‘([\s\S]*)’$/, "$1$2$3$4")
    .trim()
    .toLowerCase();
  return control === "pause" || control === "clear";
}

export class SessionTurns {
  private turn: Turn | null = null;
  private stopping: Promise<void> | null = null;
  private stopFailed = false;
  private revision = 0;
  private execution: ExecutionEvent | null = null;
  private sequence = 0;
  private refresh: Promise<void> | null = null;
  private dirty = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly options: TurnOptions) {}
  get id() {
    return this.turn?.id;
  }
  get hasStructuredOutput() {
    return Boolean(this.turn?.output);
  }
  fail(error: Error) {
    const turn = this.turn;
    if (!turn) return;
    this.release(turn);
    this.options.emit({
      type: "turn_failed",
      provider: "opencode",
      turnId: turn.id,
      error: toDiagnosticErrorMessage(error),
    });
  }
  private release(turn: Turn) {
    this.turn = null;
    this.revision += 1;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    turn.settle();
  }
  close() {
    if (this.turn) this.release(this.turn);
  }
  private createTurn(submitted: Promise<void>, accepted: boolean, output?: Turn["output"]): Turn {
    let settle!: () => void;
    const completion = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const turn: Turn = {
      id: randomUUID(),
      submitted,
      completion,
      settle,
      accepted,
      output,
      requestDenied: false,
      interruptRequested: false,
      baselineIdleTime: this.options.sessionIdleTime(),
    };
    this.turn = turn;
    this.execution = null;
    this.revision += 1;
    this.options.emit({ type: "turn_started", provider: "opencode", turnId: turn.id });
    this.scheduleRecovery();
    return turn;
  }
  async startTurn(prompt: AgentPromptInput, options?: AgentRunOptions) {
    await this.stopping;
    if (this.options.signal.aborted) throw new Error("OpenCode session is closed");
    if (this.turn) throw new Error("OpenCode session already has an active turn");
    const input = buildPromptInput(prompt);
    let accept!: () => void;
    const submitted = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const output =
      options?.outputSchema === undefined ? undefined : structuredOutput(options.outputSchema);
    const turn = this.createTurn(submitted, false, output);
    void this.submit(turn, input, accept, options);
    return { turnId: turn.id };
  }
  private async submit(
    turn: Turn,
    input: PromptInput,
    accept: () => void,
    options?: AgentRunOptions,
  ) {
    try {
      // Refresh the baseline before dispatch, so a turn another client finished while this
      // session was idle cannot pass for this one on servers without `time.busy`.
      try {
        const info = await this.options
          .client()
          .session.get({ sessionID: this.options.id }, { signal: this.options.signal });
        if (this.turn !== turn) return;
        turn.baselineIdleTime = info.time.idle;
        this.options.updateInfo?.(info);
      } catch {
        // A failed read keeps the cached baseline.
      }
      const dispatch = () => this.dispatch(input, { ...options, output: turn.output });
      const sent = this.options.arena
        ? await runWithArenaAccountSession("session.prompt", dispatch)
        : await dispatch();
      if (this.turn !== turn) return;
      if (sent === "control" && !(await this.sessionActive())) {
        // Nothing runs for it, so no execution will ever end this turn.
        if (this.turn === turn) this.complete(turn);
        return;
      }
      turn.accepted = true;
      this.revision += 1;
      // Covers a fast execution whose terminal event preceded the admission response.
      this.requestReconciliation();
    } catch (error) {
      // The turn's error is all the app gets, and it knows an account refusal by its exact words
      // (`useAccountRefusalCheck`).
      const message = isArenaAccountError(error) ? error.message : toDiagnosticErrorMessage(error);
      if (this.turn === turn) this.fail(new Error(message));
    } finally {
      accept();
    }
  }
  observe(event: OpenCodeEvent) {
    if (!isExecutionEvent(event) || event.durable.seq <= this.sequence) return;
    this.revision += 1;
    if (event.type === "session.execution.started") this.observeActiveTurn();
    this.execution = event;
    this.sequence = event.durable.seq;
    this.requestReconciliation();
  }
  // OpenCode ends the execution when the user denies its permission or dismisses its question,
  // but reports the interruption as "shutdown", the same reason as an execution it will resume.
  requestDenied() {
    if (!this.turn) return;
    this.turn.requestDenied = true;
    this.requestReconciliation();
  }
  private requestReconciliation() {
    void this.reconcile().catch((error: unknown) => this.options.reportReconciliationError(error));
  }
  // Recovery reads state; a quiet stream (including SSE comment heartbeats) is not a reason to reconnect.
  private scheduleRecovery() {
    if (this.retryTimer || !this.turn || this.options.signal.aborted) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.requestReconciliation();
    }, 5_000);
    this.retryTimer.unref();
  }
  reconcile(): Promise<void> {
    this.dirty = true;
    if (this.refresh) return this.refresh;
    this.refresh = Promise.resolve()
      .then(() => this.drainReconciliation())
      .finally(() => {
        this.refresh = null;
        this.scheduleRecovery();
      });
    return this.refresh;
  }
  private async drainReconciliation() {
    while (this.dirty && !this.options.signal.aborted) {
      this.dirty = false;
      await this.reconcileTurn();
    }
  }
  private logReconcileReturn(reason: string, turn: Turn | null, extra?: Record<string, unknown>) {
    this.options.logger?.debug(
      { sessionId: this.options.id, turnId: turn?.id, reason, ...extra },
      "OpenCode turn reconciliation returned early",
    );
  }
  private liveResolution(turn: Turn): TurnResolution | null {
    const execution = this.execution;
    if (!execution) return null;
    if (execution.type === "session.execution.succeeded") return { outcome: "succeeded" };
    if (execution.type === "session.execution.failed")
      return { outcome: "failed", error: execution.data.error.message };
    if (
      execution.type === "session.execution.interrupted" &&
      (execution.data.reason !== "shutdown" || turn.requestDenied || turn.interruptRequested)
    )
      return { outcome: "interrupted" };
    return null;
  }
  private async readFailureMessage(): Promise<string> {
    const page = await this.options
      .client()
      .message.list(
        { sessionID: this.options.id, order: "desc", limit: 5 },
        { signal: this.options.signal },
      );
    return extractFailureMessage(page.data);
  }
  private async resolvePersistedOutcome(
    turn: Turn,
    revision: number,
  ): Promise<TurnResolution | "stale" | null> {
    // OpenCode keeps no durable event log by default (session.log returns only log.synced), so a
    // missed terminal event is recovered from the session's persisted outcome instead.
    const info = await this.options
      .client()
      .session.get({ sessionID: this.options.id }, { signal: this.options.signal });
    if (revision !== this.revision) {
      this.logReconcileReturn("revision_changed_after_session_get", turn);
      return "stale";
    }
    this.options.updateInfo?.(info);
    if (!isTurnFinalized(info, turn)) {
      if (turn.requestDenied || turn.interruptRequested) return { outcome: "interrupted" };
      this.logReconcileReturn("turn_not_finalized", turn, {
        outcome: info.outcome,
        idleTime: info.time.idle,
        busyTime: sessionBusyTime(info),
        baselineIdleTime: turn.baselineIdleTime,
      });
      return null;
    }
    if (info.outcome === "failed") {
      const error = await this.readFailureMessage();
      if (revision !== this.revision) {
        this.logReconcileReturn("revision_changed_after_failure_read", turn);
        return "stale";
      }
      return { outcome: "failed", error };
    }
    if (info.outcome === "interrupted") return { outcome: "interrupted" };
    return { outcome: "succeeded" };
  }
  private async settleImmediate(
    turn: Turn,
    resolution: Exclude<TurnResolution, { outcome: "succeeded" }>,
  ) {
    // Give the snapshot a short window, so final tool states (a running tool marked failed by
    // Stop) arrive under this turn's id before its terminal event. A slow or failed read does
    // not hold Stop: the turn settles anyway and the read lands later.
    let reconcileFailed = false;
    const catchUp = this.options.reconcile().then(
      () => undefined,
      (error: unknown) => {
        reconcileFailed = true;
        this.options.reportReconciliationError(error);
      },
    );
    await waitForTurnOrPoll(catchUp, INTERRUPT_RECONCILE_TIMEOUT_MS, this.options.signal);
    if (this.turn !== turn) return;
    this.release(turn);
    if (resolution.outcome === "interrupted")
      this.options.emit({
        type: "turn_canceled",
        provider: "opencode",
        turnId: turn.id,
        reason: "OpenCode interrupted execution",
      });
    else
      this.options.emit({
        type: "turn_failed",
        provider: "opencode",
        turnId: turn.id,
        error: resolution.error,
      });
    if (reconcileFailed) this.options.scheduleReconcile();
  }
  private async reconcileTurn() {
    const revision = this.revision;
    const turn = this.turn;
    const active = await this.options.client().session.active({ signal: this.options.signal });
    if (revision !== this.revision) {
      this.logReconcileReturn("revision_changed_after_active", turn);
      this.dirty = true;
      return;
    }
    if (active[this.options.id]) {
      if (turn) this.logReconcileReturn("session_still_active", turn);
      this.observeActiveTurn();
      return;
    }
    if (!turn?.accepted) {
      if (turn) this.logReconcileReturn("turn_not_accepted", turn);
      return;
    }
    const resolution =
      this.liveResolution(turn) ?? (await this.resolvePersistedOutcome(turn, revision));
    if (resolution === "stale") {
      this.dirty = true;
      return;
    }
    if (!resolution) return;
    if (resolution.outcome !== "succeeded") {
      await this.settleImmediate(turn, resolution);
      return;
    }
    // Read the final history only after observing idle. Never turn an observation transport error into an execution failure.
    const snapshot = await this.options.reconcile();
    if (revision !== this.revision) {
      this.logReconcileReturn("revision_changed_after_snapshot", turn);
      this.dirty = true;
      return;
    }
    try {
      turn.output?.assert(snapshot.history);
      this.complete(turn, usageFromV2(snapshot.info));
    } catch (error) {
      if (this.turn === turn) this.fail(new Error(toDiagnosticErrorMessage(error)));
    }
  }
  private complete(turn: Turn, usage?: ReturnType<typeof usageFromV2>) {
    this.release(turn);
    this.options.emit({
      type: "turn_completed",
      provider: "opencode",
      turnId: turn.id,
      ...(usage ? { usage } : {}),
    });
  }
  private async sessionActive() {
    const active = await this.options.client().session.active({ signal: this.options.signal });
    return Boolean(active[this.options.id]);
  }
  /**
   * Sends a message, or runs the compaction, command or skill its first word names. A "control"
   * command changes the session's goal and starts nothing. "late" is a steer whose turn ended while
   * its command was looked up; nothing was sent.
   */
  private async dispatch(
    input: PromptInput,
    options: DispatchOptions = {},
  ): Promise<"message" | "control" | "late"> {
    const delivery = options.steers ? { delivery: "steer" as const } : {};
    const command = input.text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (command?.[1] === "compact" || command?.[1] === "summarize") {
      await this.options.client().session.compact({ sessionID: this.options.id, ...delivery });
      return "message";
    }
    const selected = command
      ? (await commands(this.options.client(), this.options.cwd)).find(
          (item) => item.name === command[1],
        )
      : undefined;
    if (options.steers && !this.canSteer(options.steers)) return "late";
    const text = command?.[2];
    if (selected?.kind === "skill") {
      await this.sendSkill(input, selected.name, text, options);
      return "message";
    }
    if (selected && !this.options.arena) {
      await this.options.client().session.command({
        sessionID: this.options.id,
        name: selected.name,
        text: text ?? "",
        files: input.files,
        ...delivery,
      });
      return selected.name === "goal" && isGoalControl(text) ? "control" : "message";
    }
    const isCommand = selected !== undefined;
    const admitted = await this.sendPrompt(input, { ...options, command: isCommand });
    // The engine admits no message for a command that only changes the goal.
    return isCommand && admitted === null ? "control" : "message";
  }
  private async sendSkill(
    input: PromptInput,
    skill: string,
    text: string | undefined,
    options: DispatchOptions,
  ) {
    // A skill prompt drops the command from the front of the text.
    const cut = text ? input.text.length - text.length : 0;
    await this.sendPrompt(
      {
        ...input,
        text: text ?? `Use the ${skill} skill.`,
        attachments: withoutPrefix(input.attachments, cut),
      },
      { ...options, skill },
    );
  }
  private async sendPrompt(
    input: PromptInput,
    options: DispatchOptions & { skill?: string; command?: boolean },
  ) {
    const { attachments, ...content } = input;
    return await this.options.client().session.prompt({
      sessionID: this.options.id,
      ...content,
      ...(options.skill ? { skills: [{ id: options.skill }] } : {}),
      ...(options.steers ? { delivery: "steer" } : {}),
      metadata: {
        ...attachmentMetadata(attachments),
        ...(options.clientMessageId ? { paseoClientMessageId: options.clientMessageId } : {}),
        ...(options.output ? { paseoOutputSchema: options.output.schema } : {}),
        // The engine runs the command and adds its text (`prepareNativePrompt` in its server.ts).
        ...(options.command ? { arenaCommand: true } : {}),
      },
    });
  }
  private canSteer(turnId: string) {
    return this.turn?.id === turnId && !this.stopping;
  }
  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    if (!this.canSteer(options.expectedTurnId)) return { status: "unavailable" };
    const sent = await this.dispatch(buildPromptInput(prompt), {
      clientMessageId: options.clientMessageId,
      steers: options.expectedTurnId,
    });
    if (sent === "late") return { status: "unavailable" };
    if (options.clearPendingPermissions) await this.options.clearPermissions();
    return { status: "accepted" };
  }
  // Stop ends the turn even when the session does not go idle. Waiting for idle with no limit
  // left Stop, every later press and the next prompt waiting forever on a session that kept
  // waking.
  private async settleInterruptedTurn(turn: Turn | null) {
    if (!turn) {
      await this.reconcile();
      return;
    }
    await waitForTurnOrPoll(this.pollInterruptedTurn(turn), STOP_SETTLE_MS, this.options.signal);
    if (this.turn !== turn || this.options.signal.aborted) return;
    this.release(turn);
    this.options.emit({
      type: "turn_canceled",
      provider: "opencode",
      turnId: turn.id,
      reason: "Stopped before OpenCode went idle",
    });
  }
  // OpenCode interrupts on a forked fiber, so active can clear after the request returns, and the
  // stream can miss that. Ends with the turn, which `settleInterruptedTurn` releases at its limit.
  private async pollInterruptedTurn(turn: Turn) {
    await this.reconcile();
    while (this.turn === turn && !this.options.signal.aborted) {
      const done = await waitForTurnOrPoll(
        turn.completion,
        INTERRUPT_SETTLE_POLL_MS,
        this.options.signal,
      );
      if (done || this.turn !== turn) return;
      await this.reconcile();
    }
  }
  async interrupt() {
    if (!this.stopping || this.stopFailed) {
      this.stopFailed = false;
      const turn = this.turn;
      const stop = (async () => {
        await this.sendInterrupt(turn);
        await this.settleInterruptedTurn(turn);
      })();
      this.stopping = stop;
      try {
        await stop;
        this.stopping = null;
      } catch (error) {
        this.stopFailed = true;
        throw error;
      }
    } else {
      // A session can start again after one interrupt (a background job's result wakes it), so
      // every press sends its own.
      await this.sendInterrupt(this.turn);
      await this.stopping;
    }
  }
  private async sendInterrupt(turn: Turn | null) {
    // A stop sent before the queued prompt is accepted would interrupt an idle session.
    await turn?.submitted;
    await this.options.client().session.interrupt({ sessionID: this.options.id });
    if (turn && this.turn === turn) {
      turn.interruptRequested = true;
      this.revision += 1;
    }
  }
  private observeActiveTurn() {
    if (this.turn || this.options.signal.aborted) return;
    this.createTurn(Promise.resolve(), true);
  }
}
