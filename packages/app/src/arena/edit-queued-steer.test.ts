import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import type { UserComposerAttachment } from "@/attachments/types";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { editQueuedArenaSteer } from "./edit-queued-steer";
import { useArenaReplyTargetStore } from "./reply-target-store";
import type { QueuedArenaSteer } from "./steering";
import {
  queuedSteerAttachments,
  recoverBattleReplyDrafts,
  rememberQueuedSteerAttachments,
} from "./unanswered-follow-up";

const draftKey = buildDraftStoreKey({ serverId: "server", agentId: "agent" });
const turn = { id: "turn", index: 3 };
const image: UserComposerAttachment = {
  kind: "image",
  metadata: {
    id: "screenshot",
    mimeType: "image/png",
    storageType: "web-indexeddb",
    storageKey: "screenshot",
    createdAt: 1,
  },
};
const file: UserComposerAttachment = {
  kind: "file",
  attachment: {
    type: "uploaded_file",
    id: "upload",
    fileName: "notes.md",
    mimeType: "text/markdown",
    size: 12,
    path: "/uploads/upload/notes.md",
  },
};
const steer: QueuedArenaSteer = {
  id: "steer-a",
  text: "Use the blue button",
  images: [
    {
      id: "steer-a:image:1",
      mimeType: "image/png",
      storageType: "inline",
      storageKey: "data:image/png;base64,AAAA",
      createdAt: 0,
    },
  ],
  attachments: [{ label: "notes.md", kind: "file" }],
};
const store = () => useDraftStore.getState();
const target = () => useArenaReplyTargetStore.getState().selections.turn?.target;

function delivered() {
  return Object.assign(new Error("Arena pending steer was already consumed"), {
    code: "arena_steer_delivered",
  });
}

function runs(a: string[], b: string[]): Pick<ArenaRun, "side" | "queuedMessageIDs">[] {
  return [
    { side: "a", queuedMessageIDs: a },
    { side: "b", queuedMessageIDs: b },
  ];
}

function edit(discard: () => Promise<unknown>) {
  return editQueuedArenaSteer({ draftKey, turnId: turn.id, side: "a", steer, discard });
}

beforeEach(() => {
  useDraftStore.setState({ drafts: {}, restoredReplyTurns: {}, submittingDrafts: {} });
  useArenaReplyTargetStore.setState({ selections: { turn: { turnId: turn.id, target: "both" } } });
});

describe("remembering a queued steer's attachments", () => {
  it("keeps them under each steer the reply left at the end of a side's queue", () => {
    rememberQueuedSteerAttachments(
      draftKey,
      turn,
      { runs: runs(["older-a"], []) as ArenaRun[] },
      { runs: runs(["older-a", "steer-a"], ["steer-b"]) as ArenaRun[] },
      "both",
      [image, file],
    );
    expect(queuedSteerAttachments(draftKey, "steer-a").attachments).toEqual([image, file]);
    expect(queuedSteerAttachments(draftKey, "steer-b").attachments).toEqual([image, file]);
    expect(queuedSteerAttachments(draftKey, "older-a").attachments).toEqual([]);
  });

  it("skips a side the reply did not reach and a steer already queued before it", () => {
    rememberQueuedSteerAttachments(
      draftKey,
      turn,
      { runs: runs(["older-a"], ["other-b"]) as ArenaRun[] },
      // Delivered at once on A, so its last queued steer is the older one.
      { runs: runs(["older-a"], ["other-b"]) as ArenaRun[] },
      "a",
      [image],
    );
    expect(Object.keys(store().drafts)).toEqual([]);
  });

  it("drops them with the turn's other receipts once the turn is over", () => {
    rememberQueuedSteerAttachments(
      draftKey,
      turn,
      undefined,
      { runs: runs(["steer-a"], []) as ArenaRun[] },
      "a",
      [image],
    );
    recoverBattleReplyDrafts(draftKey, [{ ...turn, state: "complete" }]);
    expect(queuedSteerAttachments(draftKey, "steer-a").key).toBeUndefined();
  });
});

describe("editing a queued steer", () => {
  it("puts its text and the chips it was sent with in the composer, aimed at its side", async () => {
    rememberQueuedSteerAttachments(
      draftKey,
      turn,
      undefined,
      { runs: runs(["steer-a"], []) as ArenaRun[] },
      "a",
      [image, file],
    );
    const discard = vi.fn(async () => undefined);
    await expect(edit(discard)).resolves.toBe("edited");
    expect(discard).toHaveBeenCalledOnce();
    expect(store().getDraftInput(draftKey)).toEqual({
      text: "Use the blue button",
      attachments: [image, file],
    });
    expect(store().textReplacementRequestByDraftKey[draftKey]).toBe(1);
    expect(target()).toBe("a");
    // The composer holds the chips now; the receipt is done.
    expect(queuedSteerAttachments(draftKey, "steer-a").key).toBeUndefined();
  });

  it("leaves a draft alone and keeps the steer queued", async () => {
    store().saveDraftInput({ draftKey, draft: { text: "half a thought", attachments: [] } });
    const discard = vi.fn(async () => undefined);
    await expect(edit(discard)).resolves.toBe("draft");
    expect(discard).not.toHaveBeenCalled();
    expect(store().getDraftInput(draftKey)?.text).toBe("half a thought");
    expect(target()).toBe("both");
  });

  it("leaves the composer alone while a send is in flight", async () => {
    const finish = store().beginDraftSubmit(draftKey);
    const discard = vi.fn(async () => undefined);
    await expect(edit(discard)).resolves.toBe("draft");
    expect(discard).not.toHaveBeenCalled();
    finish();
  });

  it("restores nothing when the model got the steer first", async () => {
    rememberQueuedSteerAttachments(
      draftKey,
      turn,
      undefined,
      { runs: runs(["steer-a"], []) as ArenaRun[] },
      "a",
      [image],
    );
    await expect(edit(async () => Promise.reject(delivered()))).resolves.toBe("delivered");
    expect(store().getDraftInput(draftKey)).toBeUndefined();
    expect(target()).toBe("both");
    expect(queuedSteerAttachments(draftKey, "steer-a").attachments).toEqual([image]);
  });

  it("restores nothing when the delete fails", async () => {
    await expect(edit(async () => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    expect(store().getDraftInput(draftKey)).toBeUndefined();
    expect(target()).toBe("both");
  });

  it("keeps text typed during the delete first, with the steer after it", async () => {
    const discard = vi.fn(async () => {
      store().saveDraftInput({ draftKey, draft: { text: "Also", attachments: [file] } });
    });
    await expect(edit(discard)).resolves.toBe("edited_without_attachments");
    expect(store().getDraftInput(draftKey)).toEqual({
      text: "Also\n\nUse the blue button",
      attachments: [file],
    });
  });

  it("waits for a send started during the delete before it fills the composer", async () => {
    let finishSend = () => {};
    const editing = edit(async () => {
      finishSend = store().beginDraftSubmit(draftKey);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The send lands after the delete: the composer clears what it sent.
    store().clearDraftInput({ draftKey, lifecycle: "sent" });
    finishSend();
    await expect(editing).resolves.toBe("edited_without_attachments");
    expect(store().getDraftInput(draftKey)?.text).toBe("Use the blue button");
  });

  it("says so when a steer's attachments cannot come back", async () => {
    await expect(edit(async () => undefined)).resolves.toBe("edited_without_attachments");
    expect(store().getDraftInput(draftKey)?.text).toBe("Use the blue button");
  });
});
