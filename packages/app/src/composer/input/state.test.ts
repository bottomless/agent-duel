import { describe, expect, it } from "vitest";
import {
  applyDictationTranscript,
  computeCanStartDictation,
  pushWaveformLevel,
  resolveDictationComposerView,
  resolveWaveformDotCount,
  resolveWaveformLevel,
  runDictationAwareSend,
  runDictationButtonPress,
  type MessageInputEnterContext,
  resolveActiveSendBehavior,
  resolveComposerSurfaceText,
  resolveGlyphRailOffset,
  resolveMessageInputEnterAction,
  resolveRetainedSelection,
  resolveAlternateSendAction,
  runAlternateSendAction,
  runDefaultSendAction,
  runMessageInputKeyboardAction,
} from "./state";

const connected = { isConnected: true } as never;
const disconnected = { isConnected: false } as never;

function createDictationKeyboard({ startsRecording }: { startsRecording: boolean }) {
  let isRecording = false;
  const actions: string[] = [];

  return {
    actions,
    pressDictationShortcut: () =>
      runMessageInputKeyboardAction("dictation-toggle", {
        focusInput: () => undefined,
        isDictationRecording: () => isRecording,
        isDictationControlFocused: () => false,
        isSendBlocked: () => false,
        markTranscriptForSend: () => actions.push("send transcript"),
        startDictation: () => {
          actions.push("start");
          isRecording = startsRecording;
        },
        confirmDictation: () => {
          actions.push("confirm");
          isRecording = false;
        },
        cancelDictation: () => undefined,
      }),
  };
}

describe("computeCanStartDictation", () => {
  it("returns false when socket is disconnected", () => {
    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when isReadyForDictation is explicitly false", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: false,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns true when connected and ready", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);
  });

  it("falls back to socket connected state when isReadyForDictation is undefined", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);

    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when the input is disabled", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: true,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when a dictation unavailable message is present", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: "Microphone unavailable",
      }),
    ).toBe(false);
  });

  it("returns false when client is null", () => {
    expect(
      computeCanStartDictation({
        client: null,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });
});

describe("dictation keyboard behavior", () => {
  it("starts dictation again after the previous dictation finishes", () => {
    const keyboard = createDictationKeyboard({ startsRecording: true });

    keyboard.pressDictationShortcut();
    keyboard.pressDictationShortcut();
    keyboard.pressDictationShortcut();

    expect(keyboard.actions).toEqual(["start", "send transcript", "confirm", "start"]);
  });

  it("can retry when starting dictation does not enter the recording state", () => {
    const keyboard = createDictationKeyboard({ startsRecording: false });

    keyboard.pressDictationShortcut();
    keyboard.pressDictationShortcut();

    expect(keyboard.actions).toEqual(["start", "start"]);
  });
});

describe("dictation transcript behavior", () => {
  it("publishes an auto-sent transcript to the composer before submitting it", () => {
    const actions: string[] = [];

    applyDictationTranscript("spoken prompt", {
      value: "typed context",
      defaultSendBehavior: "interrupt",
      isAgentRunning: false,
      onQueue: undefined,
      replaceText: (text) => actions.push(`replace:${text}`),
      onSubmit: (payload) => actions.push(`submit:${payload.text}`),
      attachments: [],
      cwd: "/repo",
      autoSend: true,
      isSendBlocked: false,
    });

    expect(actions).toEqual([
      "replace:typed context spoken prompt",
      "submit:typed context spoken prompt",
    ]);
  });

  it("keeps the transcript in the draft when the composer cannot send", () => {
    const actions: string[] = [];
    applyDictationTranscript("spoken prompt", {
      value: "typed context",
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: (payload) => actions.push(`queue:${payload.text}`),
      replaceText: (text) => actions.push(`replace:${text}`),
      onSubmit: (payload) => actions.push(`submit:${payload.text}`),
      attachments: [],
      cwd: "/repo",
      autoSend: true,
      isSendBlocked: true,
    });
    expect(actions).toEqual(["replace:typed context spoken prompt"]);
  });
});

describe("composer send behavior", () => {
  it("sends immediately when queue mode cannot advance past a permission", () => {
    expect(resolveActiveSendBehavior("queue", true)).toBe("interrupt");
    expect(resolveActiveSendBehavior("queue", false)).toBe("queue");
    expect(resolveActiveSendBehavior("steer", true)).toBe("steer");
  });

  function actions() {
    const calls: string[] = [];
    return {
      calls,
      handleSendMessage: () => calls.push("send"),
      handleQueueMessage: () => calls.push("queue"),
      onQueue: () => undefined,
    };
  }

  it("uses Enter to interrupt and Mod+Enter to queue when interrupt is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["queue"]);
  });

  it("uses Enter to steer and Mod+Enter to queue when steer is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["queue"]);
  });

  it("uses Enter to queue and Mod+Enter to submit when queue is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["queue"]);
    expect(alternateAction.calls).toEqual(["send"]);
  });

  it("sends with the alternate action while no turn is running", () => {
    for (const defaultSendBehavior of ["steer", "interrupt", "queue"] as const) {
      const alternateAction = actions();
      runAlternateSendAction({
        defaultSendBehavior,
        isAgentRunning: false,
        onQueue: alternateAction.onQueue,
        handleSendMessage: alternateAction.handleSendMessage,
        handleQueueMessage: alternateAction.handleQueueMessage,
      });
      expect(alternateAction.calls).toEqual(["send"]);
    }
  });

  it("offers an alternate action only while a turn runs and the composer can queue", () => {
    const onQueue = () => undefined;
    expect(
      resolveAlternateSendAction({ defaultSendBehavior: "steer", isAgentRunning: true, onQueue }),
    ).toBe("queue");
    expect(
      resolveAlternateSendAction({
        defaultSendBehavior: "interrupt",
        isAgentRunning: true,
        onQueue,
      }),
    ).toBe("queue");
    expect(
      resolveAlternateSendAction({ defaultSendBehavior: "queue", isAgentRunning: true, onQueue }),
    ).toBe("send");
    expect(
      resolveAlternateSendAction({ defaultSendBehavior: "steer", isAgentRunning: false, onQueue }),
    ).toBeNull();
    expect(
      resolveAlternateSendAction({
        defaultSendBehavior: "queue",
        isAgentRunning: true,
        onQueue: undefined,
      }),
    ).toBeNull();
  });
});

describe("resolveMessageInputEnterAction", () => {
  function enterContext(
    overrides: Partial<MessageInputEnterContext> = {},
  ): MessageInputEnterContext {
    return {
      submitOnEnter: true,
      sendShortcut: "enter",
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      isAgentRunning: false,
      onQueue: () => undefined,
      ...overrides,
    };
  }

  it("returns null for plain, Shift, and modifier Enter when submit on enter is disabled", () => {
    expect(resolveMessageInputEnterAction(enterContext({ submitOnEnter: false }))).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, shiftKey: true })),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, metaKey: true })),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, ctrlKey: true })),
    ).toBeNull();
  });

  it("still returns null when modifier Enter sends and submit on enter is disabled", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", submitOnEnter: false, metaKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", submitOnEnter: false }),
      ),
    ).toBeNull();
  });

  it("sends on plain Enter when Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext())).toBe("default-send");
  });

  it("returns null for Shift+Enter when Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext({ shiftKey: true }))).toBeNull();
  });

  it("returns null for Shift+Cmd+Enter and Shift+Ctrl+Enter so Shift keeps its newline", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ shiftKey: true, metaKey: true, isAgentRunning: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ shiftKey: true, ctrlKey: true, isAgentRunning: true }),
      ),
    ).toBeNull();
  });

  it("sends on Cmd+Enter and Ctrl+Enter while idle even with a queue handler", () => {
    expect(resolveMessageInputEnterAction(enterContext({ metaKey: true }))).toBe("default-send");
    expect(resolveMessageInputEnterAction(enterContext({ ctrlKey: true }))).toBe("default-send");
  });

  it("queues on Cmd+Enter and Ctrl+Enter while the agent is running with a queue handler", () => {
    expect(
      resolveMessageInputEnterAction(enterContext({ metaKey: true, isAgentRunning: true })),
    ).toBe("alternate-send");
    expect(
      resolveMessageInputEnterAction(enterContext({ ctrlKey: true, isAgentRunning: true })),
    ).toBe("alternate-send");
  });

  it("sends on Cmd+Enter and Ctrl+Enter while running when no queue handler exists", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ metaKey: true, isAgentRunning: true, onQueue: undefined }),
      ),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(
        enterContext({ ctrlKey: true, isAgentRunning: true, onQueue: undefined }),
      ),
    ).toBe("default-send");
  });

  it("returns null for plain and Shift+Enter when modifier Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter" }))).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", shiftKey: true })),
    ).toBeNull();
  });

  it("returns null for Shift+Cmd+Enter and Shift+Ctrl+Enter when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", shiftKey: true, metaKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", shiftKey: true, ctrlKey: true }),
      ),
    ).toBeNull();
  });

  it("sends on Cmd+Enter and Ctrl+Enter while idle when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", metaKey: true })),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", ctrlKey: true })),
    ).toBe("default-send");
  });

  it("uses the default action on modifier Enter while running when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: true }),
      ),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", ctrlKey: true, isAgentRunning: true }),
      ),
    ).toBe("default-send");
  });

  describe("composed with the send actions", () => {
    function actions() {
      const calls: string[] = [];
      return {
        calls,
        handleSendMessage: () => calls.push("send"),
        handleQueueMessage: () => calls.push("queue"),
        onQueue: () => undefined,
      };
    }

    function resolveCommandEnterToSendModifierEnter() {
      return resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: true }),
      );
    }

    it("queues through the default send action when queue behavior is selected and the agent is running", () => {
      const sendAction = actions();

      expect(resolveCommandEnterToSendModifierEnter()).toBe("default-send");

      runDefaultSendAction({
        defaultSendBehavior: "queue",
        isAgentRunning: true,
        onQueue: sendAction.onQueue,
        handleSendMessage: sendAction.handleSendMessage,
        handleQueueMessage: sendAction.handleQueueMessage,
      });

      expect(sendAction.calls).toEqual(["queue"]);
    });

    it("sends through the default send action when queue behavior is selected and the agent is idle", () => {
      const sendAction = actions();

      expect(
        resolveMessageInputEnterAction(
          enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: false }),
        ),
      ).toBe("default-send");

      runDefaultSendAction({
        defaultSendBehavior: "queue",
        isAgentRunning: false,
        onQueue: sendAction.onQueue,
        handleSendMessage: sendAction.handleSendMessage,
        handleQueueMessage: sendAction.handleQueueMessage,
      });

      expect(sendAction.calls).toEqual(["send"]);
    });

    it.each([{ defaultSendBehavior: "steer" }, { defaultSendBehavior: "interrupt" }] as const)(
      "sends through the default send action when $defaultSendBehavior behavior is selected and the agent is running",
      ({ defaultSendBehavior }) => {
        const sendAction = actions();

        expect(resolveCommandEnterToSendModifierEnter()).toBe("default-send");

        runDefaultSendAction({
          defaultSendBehavior,
          isAgentRunning: true,
          onQueue: sendAction.onQueue,
          handleSendMessage: sendAction.handleSendMessage,
          handleQueueMessage: sendAction.handleQueueMessage,
        });

        expect(sendAction.calls).toEqual(["send"]);
      },
    );
  });
});

describe("composer surface text", () => {
  it("measures a new nonempty replacement before it reaches the editing handle", () => {
    const replacement = { kind: "replace" as const, key: "draft:2", text: "First\nSecond\nThird" };
    expect(resolveComposerSurfaceText("Short draft", replacement, "draft:1")).toBe(
      replacement.text,
    );
  });

  it("keeps live typing once the replacement is applied", () => {
    const replacement = { kind: "replace" as const, key: "draft:2", text: "First\nSecond\nThird" };
    expect(resolveComposerSurfaceText("Edited live draft", replacement, "draft:2")).toBe(
      "Edited live draft",
    );
  });

  it("keeps the live buffer when the initial publication is already applied", () => {
    const replacement = { kind: "initial" as const, key: "draft:0", text: "Stale publication" };
    expect(resolveComposerSurfaceText("Live edited draft", replacement, "draft:0")).toBe(
      "Live edited draft",
    );
  });
});

describe("retained selection", () => {
  it("keeps a caret that fits and clamps one that no longer does", () => {
    expect(resolveRetainedSelection({ start: 4, end: 17 }, 40)).toEqual({ start: 4, end: 17 });
    expect(resolveRetainedSelection({ start: 4, end: 17 }, 10)).toEqual({ start: 4, end: 10 });
    expect(resolveRetainedSelection({ start: 12, end: 17 }, 10)).toEqual({ start: 10, end: 10 });
    expect(resolveRetainedSelection({ start: -1, end: 3 }, 10)).toEqual({ start: 0, end: 3 });
  });
});

describe("fullscreen glyph rail", () => {
  it("nudges 16px fullscreen glyphs onto the Send arrow's ink edge", () => {
    expect(
      resolveGlyphRailOffset({ controlSize: 28, sendIconSize: 16, glyphIconSize: 16 }),
    ).toBeCloseTo(4 / 3);
    expect(
      resolveGlyphRailOffset({ controlSize: 28, sendIconSize: 20, glyphIconSize: 16 }),
    ).toBeCloseTo(1 / 6);
  });
});

describe("dictation in the composer", () => {
  const recording = resolveDictationComposerView({
    isRecording: true,
    isProcessing: false,
    status: "recording",
    partialTranscript: "  hello \n world ",
  });

  function press(view: typeof recording) {
    const calls: string[] = [];
    runDictationButtonPress({
      view,
      start: () => void calls.push("start"),
      insert: () => void calls.push("insert"),
    });
    return calls;
  }

  function send(view: typeof recording) {
    const calls: string[] = [];
    runDictationAwareSend({
      view,
      isSendBlocked: false,
      insertAndSend: () => void calls.push("insert and send"),
      send: () => void calls.push("send draft"),
    });
    return calls;
  }

  it("keeps the composer normal when not dictating", () => {
    expect(
      resolveDictationComposerView({
        isRecording: false,
        isProcessing: false,
        status: "idle",
        partialTranscript: "stale",
      }),
    ).toBeNull();
  });

  it("shows the whole live transcript, whitespace collapsed, without truncating it", () => {
    expect(recording).toMatchObject({ phase: "recording", transcript: "hello world" });
    const long = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
    const view = resolveDictationComposerView({
      isRecording: true,
      isProcessing: false,
      status: "recording",
      partialTranscript: long,
    });
    expect(view?.transcript).toBe(long);
  });

  it("keeps the transcript visible while paused", () => {
    const view = resolveDictationComposerView({
      isRecording: true,
      isProcessing: false,
      status: "paused",
      partialTranscript: "so far",
    });
    expect(view).toMatchObject({ phase: "paused", transcript: "so far", canConfirm: true });
  });

  it("starts on the first mic press and inserts on the second", () => {
    expect(press(null)).toEqual(["start"]);
    expect(press(recording)).toEqual(["insert"]);
  });

  it("inserts and sends from the send button while dictating, and sends the draft otherwise", () => {
    expect(send(recording)).toEqual(["insert and send"]);
    expect(send(null)).toEqual(["send draft"]);
  });

  it("cancels on Escape only while recording", () => {
    const calls: string[] = [];
    const actions = (isRecording: boolean) => ({
      focusInput: () => undefined,
      isDictationRecording: () => isRecording,
      isDictationControlFocused: () => false,
      isSendBlocked: () => false,
      markTranscriptForSend: () => void calls.push("send transcript"),
      confirmDictation: () => void calls.push("confirm"),
      cancelDictation: () => void calls.push("cancel"),
      startDictation: () => void calls.push("start"),
    });
    expect(runMessageInputKeyboardAction("dictation-cancel", actions(true))).toBe(true);
    expect(runMessageInputKeyboardAction("dictation-cancel", actions(false))).toBe(false);
    expect(calls).toEqual(["cancel"]);
  });

  it("holds the transcript text while processing and ignores mic and send", () => {
    const view = resolveDictationComposerView({
      isRecording: false,
      isProcessing: true,
      status: "recording",
      partialTranscript: "almost done",
    });
    expect(view).toMatchObject({
      phase: "processing",
      transcript: "almost done",
      canConfirm: false,
      canRetry: false,
    });
    expect(press(view)).toEqual([]);
    expect(send(view)).toEqual([]);
  });

  it("offers retry, not insert, after a failure", () => {
    const view = resolveDictationComposerView({
      isRecording: false,
      isProcessing: false,
      status: "failed",
      partialTranscript: "",
    });
    expect(view).toMatchObject({ phase: "failed", canConfirm: false, canRetry: true });
    expect(press(view)).toEqual([]);
    expect(send(view)).toEqual([]);
  });

  it("stays in progress until the transcript lands or the take fails, and cancels before that", () => {
    expect(recording).toMatchObject({ isInProgress: true, canCancel: true });
    const paused = resolveDictationComposerView({
      isRecording: true,
      isProcessing: false,
      status: "paused",
      partialTranscript: "",
    });
    expect(paused).toMatchObject({ isInProgress: true, canCancel: true });
    const processing = resolveDictationComposerView({
      isRecording: false,
      isProcessing: true,
      status: "recording",
      partialTranscript: "x",
    });
    expect(processing).toMatchObject({ isInProgress: true, canCancel: false });
    const failed = resolveDictationComposerView({
      isRecording: false,
      isProcessing: false,
      status: "failed",
      partialTranscript: "",
    });
    expect(failed).toMatchObject({ isInProgress: false, canCancel: false });
  });

  it("does not send while the composer cannot, from the button, Enter or the shortcut", () => {
    const calls: string[] = [];
    runDictationAwareSend({
      view: recording,
      isSendBlocked: true,
      insertAndSend: () => void calls.push("insert and send"),
      send: () => void calls.push("send draft"),
    });
    const keyboard = (blocked: boolean) => ({
      focusInput: () => undefined,
      isDictationRecording: () => true,
      isDictationControlFocused: () => false,
      isSendBlocked: () => blocked,
      markTranscriptForSend: () => void calls.push("send transcript"),
      confirmDictation: () => void calls.push("confirm"),
      cancelDictation: () => undefined,
      startDictation: () => undefined,
    });
    expect(runMessageInputKeyboardAction("send", keyboard(true))).toBe(true);
    expect(calls).toEqual([]);

    // The shortcut still stops the take, and the words stay in the draft.
    expect(runMessageInputKeyboardAction("dictation-toggle", keyboard(true))).toBe(true);
    expect(calls).toEqual(["confirm"]);

    for (const action of ["send", "dictation-toggle"] as const) {
      calls.length = 0;
      expect(runMessageInputKeyboardAction(action, keyboard(false))).toBe(true);
      expect(calls).toEqual(["send transcript", "confirm"]);
    }
  });

  it("leaves Enter to the rest of the app unless a take can use it", () => {
    const calls: string[] = [];
    const actions = (isRecording: boolean, controlFocused: boolean) => ({
      focusInput: () => undefined,
      isDictationRecording: () => isRecording,
      isDictationControlFocused: () => controlFocused,
      isSendBlocked: () => false,
      markTranscriptForSend: () => void calls.push("send transcript"),
      confirmDictation: () => void calls.push("confirm"),
      cancelDictation: () => undefined,
      startDictation: () => undefined,
    });
    expect(runMessageInputKeyboardAction("dictation-confirm", actions(false, false))).toBe(false);
    expect(runMessageInputKeyboardAction("dictation-confirm", actions(true, true))).toBe(false);
    expect(calls).toEqual([]);
    expect(runMessageInputKeyboardAction("dictation-confirm", actions(true, false))).toBe(true);
    expect(calls).toEqual(["send transcript", "confirm"]);
  });

  it("keeps the waveform to the dots that fit and the newest levels", () => {
    expect(resolveWaveformDotCount(0)).toBe(0);
    expect(resolveWaveformDotCount(Number.NaN)).toBe(0);
    expect(resolveWaveformDotCount(70)).toBe(10);
    expect(resolveWaveformDotCount(5000)).toBe(96);
    expect(pushWaveformLevel([0.1, 0.2], 0.3, 3)).toEqual([0.1, 0.2, 0.3]);
    expect(pushWaveformLevel([0.1, 0.2, 0.3], 0.4, 3)).toEqual([0.2, 0.3, 0.4]);
    expect(pushWaveformLevel([0.1], 7, 3)).toEqual([0.1, 1]);
    expect(pushWaveformLevel([0.1], Number.NaN, 3)).toEqual([0.1, 0]);
    expect(pushWaveformLevel([0.1], 0.5, 0)).toEqual([]);
  });

  it("keeps a quiet room at rest and gives ordinary speech a bar that shows", () => {
    // Volumes measured on a laptop microphone.
    expect(resolveWaveformLevel(0.006)).toBe(0);
    expect(resolveWaveformLevel(0.16)).toBeGreaterThan(0.5);
    expect(resolveWaveformLevel(0.68)).toBe(1);
    expect(resolveWaveformLevel(0)).toBe(0);
    expect(resolveWaveformLevel(Number.NaN)).toBe(0);
  });
});
