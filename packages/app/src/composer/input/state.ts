import type { SendShortcut } from "@/hooks/use-settings";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import type { DictationStatus } from "@/hooks/use-dictation";
import type { MessagePayload, TextReplacement } from "@/composer/types";
import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";

export type SendBehavior = ActiveTurnBehavior | "queue";

export function resolveActiveSendBehavior(
  sendBehavior: SendBehavior,
  hasPendingPermission: boolean,
): SendBehavior {
  return sendBehavior === "queue" && hasPendingPermission ? "interrupt" : sendBehavior;
}

interface SendActionContext {
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  handleSendMessage: () => void;
  handleQueueMessage: () => void;
}

interface DictationTranscriptContext {
  value: string;
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  onSubmit: (payload: MessagePayload) => void;
  replaceText: (text: string) => void;
  attachments: MessagePayload["attachments"];
  cwd: string;
  autoSend: boolean;
  /** The composer cannot send right now: keep the words in the draft for the user to send. */
  isSendBlocked: boolean;
}

/** What stands between the draft and the words dictated after it. */
export function dictationSeparator(draft: string): string {
  return draft.length > 0 && !/\s$/.test(draft) ? " " : "";
}

export function applyDictationTranscript(text: string, ctx: DictationTranscriptContext): void {
  if (!text) return;
  const nextValue = `${ctx.value}${dictationSeparator(ctx.value)}${text}`;

  ctx.replaceText(nextValue);
  if (!ctx.autoSend || ctx.isSendBlocked) return;

  if (ctx.defaultSendBehavior === "queue" && ctx.isAgentRunning && ctx.onQueue) {
    ctx.onQueue({ text: nextValue, attachments: ctx.attachments, cwd: ctx.cwd });
    ctx.replaceText("");
    return;
  }

  ctx.onSubmit({
    text: nextValue,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
    forceSend: ctx.isAgentRunning || undefined,
  });
}

interface MessageInputKeyboardActions {
  focusInput: () => void;
  isDictationRecording: () => boolean;
  /** The focus is on one of the take's own controls, such as a reply target, which Enter presses. */
  isDictationControlFocused: () => boolean;
  /** The composer cannot send right now, such as while attachments upload. */
  isSendBlocked: () => boolean;
  markTranscriptForSend: () => void;
  confirmDictation: () => void | Promise<void>;
  cancelDictation: () => void | Promise<void>;
  startDictation: () => void | Promise<void>;
}

export function computeCanStartDictation(input: {
  client: DaemonClient | null;
  isReadyForDictation: boolean | undefined;
  disabled: boolean;
  dictationUnavailableMessage: string | null | undefined;
}): boolean {
  const socketConnected = input.client?.isConnected ?? false;
  const readyForDictation = input.isReadyForDictation ?? socketConnected;
  return (
    socketConnected && readyForDictation && !input.disabled && !input.dictationUnavailableMessage
  );
}

export function runDefaultSendAction(ctx: SendActionContext): void {
  if (ctx.defaultSendBehavior === "queue" && ctx.isAgentRunning && ctx.onQueue) {
    ctx.handleQueueMessage();
    return;
  }
  ctx.handleSendMessage();
}

export type AlternateSendAction = "queue" | "send";

/**
 * What Mod+Enter and a long-press on Send do instead of the default send. Null while
 * no turn is running, where both fall back to the default send.
 */
export function resolveAlternateSendAction(
  ctx: Pick<SendActionContext, "defaultSendBehavior" | "isAgentRunning" | "onQueue">,
): AlternateSendAction | null {
  if (!ctx.isAgentRunning || !ctx.onQueue) return null;
  return ctx.defaultSendBehavior === "queue" ? "send" : "queue";
}

export function runAlternateSendAction(ctx: SendActionContext): void {
  const action = resolveAlternateSendAction(ctx);
  if (action === "queue") {
    ctx.handleQueueMessage();
    return;
  }
  if (action === "send") {
    ctx.handleSendMessage();
    return;
  }
  runDefaultSendAction(ctx);
}

export type MessageInputEnterAction = "alternate-send" | "default-send";

export interface MessageInputEnterContext {
  submitOnEnter: boolean;
  sendShortcut: SendShortcut;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
}

export function resolveMessageInputEnterAction(
  ctx: MessageInputEnterContext,
): MessageInputEnterAction | null {
  if (!ctx.submitOnEnter) return null;
  if (ctx.shiftKey) return null;
  const hasModifier = ctx.metaKey || ctx.ctrlKey;
  if (ctx.sendShortcut === "mod-enter") return hasModifier ? "default-send" : null;
  if (hasModifier && ctx.isAgentRunning && ctx.onQueue) return "alternate-send";
  return "default-send";
}

export function runMessageInputKeyboardAction(
  action: MessageInputKeyboardActionKind,
  actions: MessageInputKeyboardActions,
): boolean {
  if (action === "focus") {
    actions.focusInput();
    return true;
  }
  if (action === "send" || action === "dictation-confirm") {
    // Enter reaches this from anywhere in the app, so it is only taken while a take can use it.
    // The input itself holds Enter back while the take is transcribed or has failed.
    if (!actions.isDictationRecording() || actions.isDictationControlFocused()) return false;
    if (actions.isSendBlocked()) return true;
    actions.markTranscriptForSend();
    void actions.confirmDictation();
    return true;
  }
  if (action === "dictation-cancel") {
    if (actions.isDictationRecording()) {
      void actions.cancelDictation();
      return true;
    }
    return false;
  }
  if (action === "dictation-toggle") {
    if (actions.isDictationRecording()) {
      // The shortcut always stops the take; a blocked send leaves the words in the draft.
      if (!actions.isSendBlocked()) actions.markTranscriptForSend();
      void actions.confirmDictation();
    } else {
      void actions.startDictation();
    }
    return true;
  }
  return false;
}

/**
 * Offset that aligns a glyph's visible ink with the Send arrow's ink when both sit in
 * equal controls on the same right rail. In Lucide's 24px viewBox ArrowUp ends at
 * x19 while Maximize2/Minimize2 end at x21, so equal boxes leave the fullscreen
 * glyphs visibly past the arrow.
 */
export function resolveGlyphRailOffset(input: {
  controlSize: number;
  sendIconSize: number;
  glyphIconSize: number;
}): number {
  const arrowInkInset =
    (input.controlSize - input.sendIconSize) / 2 + (5 * input.sendIconSize) / 24;
  const glyphInkInset =
    (input.controlSize - input.glyphIconSize) / 2 + (3 * input.glyphIconSize) / 24;
  return arrowInkInset - glyphInkInset;
}

export function resolveComposerSurfaceText(
  liveText: string,
  replacement: TextReplacement,
  appliedReplacementKey: string,
): string {
  return replacement.key === appliedReplacementKey ? liveText : replacement.text;
}

/** A retained caret must fit the text the remounted editor shows. */
export function resolveRetainedSelection(
  retained: { start: number; end: number },
  textLength: number,
): { start: number; end: number } {
  const end = Math.min(Math.max(retained.end, 0), textLength);
  const start = Math.min(Math.max(retained.start, 0), end);
  return { start, end };
}

export type DictationComposerPhase = "recording" | "paused" | "processing" | "failed";

export interface DictationComposerView {
  phase: DictationComposerPhase;
  /** Live words, shown muted and read-only after the draft until the user confirms. */
  transcript: string;
  /** Whether the Send button inserts and sends the transcript. */
  canConfirm: boolean;
  canRetry: boolean;
  /** Whether the recording can be discarded with the X button. */
  canCancel: boolean;
  /**
   * From the first word until the transcript lands or the take fails. The draft and its
   * attachments are locked, and the toolbar swaps its controls for the X and the waveform.
   */
  isInProgress: boolean;
}

/**
 * What the composer shows while dictating: null when it behaves normally. The draft
 * itself is never touched; the transcript only joins it on insert.
 */
export function resolveDictationComposerView(input: {
  isRecording: boolean;
  isProcessing: boolean;
  status: DictationStatus;
  partialTranscript: string;
}): DictationComposerView | null {
  const failed = input.status === "failed";
  if (!input.isRecording && !input.isProcessing && !failed) {
    return null;
  }
  let phase: DictationComposerPhase = "recording";
  if (failed) phase = "failed";
  else if (input.isProcessing) phase = "processing";
  else if (input.status === "paused") phase = "paused";
  return {
    phase,
    transcript: input.partialTranscript.replace(/\s+/g, " ").trim(),
    canConfirm: phase === "recording" || phase === "paused",
    canRetry: phase === "failed",
    canCancel: phase === "recording" || phase === "paused",
    isInProgress: phase !== "failed",
  };
}

export function isDictationTakeInProgress(view: DictationComposerView | null): boolean {
  return view?.isInProgress ?? false;
}

const WAVEFORM_DOT_PITCH = 7;

/** How many dots fit a toolbar slot of this width. */
export function resolveWaveformDotCount(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0;
  return Math.max(0, Math.min(96, Math.floor(width / WAVEFORM_DOT_PITCH)));
}

// In decibels of the recorder's volume. Measured on a laptop microphone: a quiet room stays under
// the first, speech across a desk lands between them.
const WAVEFORM_SILENT_DB = -34;
const WAVEFORM_LOUD_DB = -4;

/**
 * How tall a bar stands for this volume, from 0 to 1. Loudness is heard in ratios, so a bar drawn
 * from the raw volume barely leaves its dot at the level of ordinary speech.
 */
export function resolveWaveformLevel(volume: number): number {
  if (!(volume > 0)) return 0;
  const decibels = 20 * Math.log10(volume);
  const level = (decibels - WAVEFORM_SILENT_DB) / (WAVEFORM_LOUD_DB - WAVEFORM_SILENT_DB);
  return Math.min(1, Math.max(0, level));
}

/** Newest level enters on the right; the history never outgrows the slot. */
export function pushWaveformLevel(
  history: readonly number[],
  level: number,
  count: number,
): number[] {
  if (count <= 0) return [];
  const clamped = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const next = [...history, clamped];
  return next.length > count ? next.slice(next.length - count) : next;
}

interface DictationPressContext {
  view: DictationComposerView | null;
  start: () => void | Promise<void>;
  /** Stops recording and inserts the transcript without sending. */
  insert: () => void | Promise<void>;
}

/** The mic button: starts, or while recording stops and inserts. Inert while busy or failed. */
export function runDictationButtonPress(ctx: DictationPressContext): void {
  if (!ctx.view) {
    void ctx.start();
    return;
  }
  if (ctx.view.canConfirm) {
    void ctx.insert();
  }
}

interface DictationSendContext {
  view: DictationComposerView | null;
  isSendBlocked: boolean;
  insertAndSend: () => void | Promise<void>;
  send: () => void;
}

/** The send button: while dictating it inserts the transcript and sends; otherwise a normal send. */
export function runDictationAwareSend(ctx: DictationSendContext): void {
  if (!ctx.view) {
    ctx.send();
    return;
  }
  if (ctx.view.canConfirm && !ctx.isSendBlocked) {
    void ctx.insertAndSend();
  }
}
