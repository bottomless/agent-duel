import { beforeEach, expect, it } from "vitest";
import type { UserComposerAttachment } from "@/attachments/types";
import { submitAgentInput } from "@/composer/submit";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { recoverBattleReplyDrafts, rememberReplyAttachments } from "./unanswered-follow-up";

const draftKey = buildDraftStoreKey({ serverId: "server", agentId: "agent" });
const file: UserComposerAttachment = {
  kind: "workspace_file",
  path: "README.md",
  selection: { kind: "whole_file" },
};
const first = {
  id: "one",
  index: 1,
  state: "complete",
  unansweredReplies: [
    { text: "Check this", replyID: "a" },
    { text: "Check this", replyID: "b" },
  ],
} as const;
const turn = { ...first, unansweredReplies: [...first.unansweredReplies] };
const next = { id: "two", index: 2, state: "running" } as const;
const store = () => useDraftStore.getState();
const recover = () => recoverBattleReplyDrafts(draftKey, [turn], next);
beforeEach(() =>
  useDraftStore.setState({ drafts: {}, restoredReplyTurns: {}, submittingDrafts: {} }),
);

it("recovers matching receipts once in delivery order, sweeping old receipts even after advancing", () => {
  rememberReplyAttachments(draftKey, turn, "discarded", [file]);
  rememberReplyAttachments(draftKey, turn, "b", [file]);
  rememberReplyAttachments(draftKey, next, "active", [file]);
  rememberReplyAttachments("other chat", turn, "other", [file]);
  recover();
  expect(store().getDraftInput(draftKey)).toEqual({
    text: "Check this\n\nCheck this",
    attachments: [file],
  });
  expect(Object.keys(store().drafts)).toHaveLength(3);
  store().clearDraftInput({ draftKey });
  recover();
  expect(store().getDraftInput(draftKey)).toBeUndefined();
  recoverBattleReplyDrafts(draftKey, [turn], { ...next, state: "discarded" });
  expect(Object.keys(store().drafts)).toHaveLength(1);
});

it.each(["success", "failure"])(
  "preserves both drafts through an in-flight %s and a turn change",
  async (outcome) => {
    const newer = "My newer draft";
    rememberReplyAttachments(draftKey, turn, "a", [file]);
    store().editDraftText({ draftKey, text: newer });
    recoverBattleReplyDrafts(draftKey, [], turn);
    expect(store().getDraftInput(draftKey)?.text).toBe(newer);
    const gate = Promise.withResolvers<void>();
    const finish = store().beginDraftSubmit(draftKey);
    const send = submitAgentInput({
      message: newer,
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: () => {},
      submitMessage: () => gate.promise,
      clearDraft: (lifecycle) => store().clearDraftInput({ draftKey, lifecycle }),
      setUserInput: (text) => store().editDraftText({ draftKey, text }),
      setAttachments: () => {},
      setSendError: () => {},
      setIsProcessing: () => {},
    }).finally(finish);
    recover();
    expect(store().getDraftInput(draftKey)).toBeUndefined();
    if (outcome === "success") gate.resolve();
    else gate.reject(Error("offline"));
    await send;
    recover();
    if (outcome === "failure") {
      expect(store().getDraftInput(draftKey)?.text).toBe(newer);
      store().clearDraftInput({ draftKey });
      recover();
    }
    expect(store().getDraftInput(draftKey)).toEqual({
      text: "Check this\n\nCheck this",
      attachments: [file],
    });
  },
);
