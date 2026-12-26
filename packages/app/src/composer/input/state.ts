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
  /** Attachments are still uploading: insert the text but hold the send, like a normal send. */
  uploadsPending?: boolean;
}

export type DictationTranscriptOutcome = "empty" | "inserted" | "sent" | "send-deferred";

export function applyDictationTranscript(
  text: string,
  ctx: DictationTranscriptContext,
): DictationTranscriptOutcome {
  if (!text) return "empty";
  const shouldPad = ctx.value.length > 0 && !/\s$/.test(ctx.value);
  const nextValue = `${ctx.value}${shouldPad ? " " : ""}${text}`;

  if (!ctx.autoSend) {
    ctx.replaceText(nextValue);
    return "inserted";
  }

  ctx.replaceText(nextValue);

  if (ctx.uploadsPending) return "send-deferred";

  if (ctx.defaultSendBehavior === "queue" && ctx.isAgentRunning && ctx.onQueue) {
    ctx.onQueue({ text: nextValue, attachments: ctx.attachments, cwd: ctx.cwd });
    ctx.replaceText("");
    return "sent";
  }

  ctx.onSubmit({
    text: nextValue,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
    forceSend: ctx.isAgentRunning || undefined,
  });
  return "sent";
}

interface MessageInputKeyboardActions {
  focusInput: () => void;
  isDictationRecording: () => boolean;
  /** A take is being transcribed or has failed: the send keys must not send around it. */
  isDictationBusy?: () => boolean;
  /** Attachments are uploading, so a dictated send has to wait. */
  isSendBlocked?: () => boolean;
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
    if (actions.isDictationRecording()) {
      if (actions.isSendBlocked?.()) return true;
      actions.markTranscriptForSend();
      void actions.confirmDictation();
      return true;
    }
    return actions.isDictationBusy?.() ?? false;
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
      actions.markTranscriptForSend();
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
  /** The toolbar swaps its agent controls for the waveform. */
  showsWaveform: boolean;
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
    showsWaveform: phase !== "failed",
  };
}

/**
 * The text input stays read-only from Send until the dictated message has gone out, so
 * nothing typed in between can join it. A failed take hands the input back.
 */
export function resolveDictationInputLocked(input: {
  view: DictationComposerView | null;
  sendRequested: boolean;
}): boolean {
  return input.sendRequested && input.view?.phase !== "failed";
}

/** Enter in the text input: dictation owns it while a take is active or its send is pending. */
export function shouldBlockEnterForDictation(input: {
  view: DictationComposerView | null;
  inputLocked: boolean;
}): boolean {
  return input.view !== null || input.inputLocked;
}

const WAVEFORM_DOT_PITCH = 7;

/** How many dots fit a toolbar slot of this width. */
export function resolveWaveformDotCount(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0;
  return Math.max(0, Math.min(96, Math.floor(width / WAVEFORM_DOT_PITCH)));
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
  /** Attachments are still uploading: a dictated send waits, as a normal send does. */
  uploadsPending?: boolean;
  insertAndSend: () => void | Promise<void>;
  send: () => void;
}

/** The send button: while dictating it inserts the transcript and sends; otherwise a normal send. */
export function runDictationAwareSend(ctx: DictationSendContext): void {
  if (!ctx.view) {
    ctx.send();
    return;
  }
  if (ctx.view.canConfirm && !ctx.uploadsPending) {
    void ctx.insertAndSend();
  }
}

export interface DictationToolbarView {
  showsWaveform: boolean;
  waveformLive: boolean;
  canCancel: boolean;
}

const NO_DICTATION_TOOLBAR: DictationToolbarView = {
  showsWaveform: false,
  waveformLive: false,
  canCancel: false,
};

/** What the toolbar changes while dictating: the waveform, whether it samples, and the X. */
export function resolveDictationToolbar(view: DictationComposerView | null): DictationToolbarView {
  if (!view) return NO_DICTATION_TOOLBAR;
  return {
    showsWaveform: view.showsWaveform,
    waveformLive: view.phase === "recording",
    canCancel: view.canCancel,
  };
}
