import { describe, expect, test, vi } from "vitest";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import type { AttachmentMetadata, WorkspaceComposerAttachment } from "@/attachments/types";
import type { AgentAttachment, UploadedFileAttachment } from "@getpaseo/protocol/messages";
import {
  readRewoundMessage,
  restoreRewoundMessageIfEmpty,
  rewindKeepingMessage,
  rewoundComposerAttachments,
} from "./composer-restore";
import { shouldRestoreComposerForRewindMode } from "./rewind-mode";

function image(input: Partial<AttachmentMetadata> = {}): AttachmentMetadata {
  return {
    id: "image-1",
    mimeType: "image/png",
    storageType: "desktop-file",
    storageKey: "/attachments/image-1.png",
    createdAt: 1,
    ...input,
  };
}

const uploadedFile: UploadedFileAttachment = {
  type: "uploaded_file",
  id: "file-1",
  fileName: "notes.txt",
  mimeType: "text/plain",
  size: 5,
  path: "/uploads/file-1/notes.txt",
};

describe("restoreRewoundMessageIfEmpty", () => {
  const rewound = {
    text: "message before rewind",
    attachments: [{ kind: "image" as const, metadata: image() }],
  };

  test("restores the rewound message with its attachments when the composer is empty", () => {
    expect(
      restoreRewoundMessageIfEmpty({
        current: { text: "", attachments: [], workspaceAttachments: [] },
        rewound,
      }),
    ).toEqual(rewound);
  });

  test("leaves a typed draft alone", () => {
    expect(
      restoreRewoundMessageIfEmpty({
        current: { text: "keep this draft", attachments: [], workspaceAttachments: [] },
        rewound,
      }),
    ).toBeNull();
  });

  test("leaves a draft that holds only attachments alone", () => {
    expect(
      restoreRewoundMessageIfEmpty({
        current: {
          text: "",
          attachments: [{ kind: "image", metadata: image({ id: "other" }) }],
          workspaceAttachments: [],
        },
        rewound,
      }),
    ).toBeNull();
  });

  test("leaves a draft that holds only a PR comment alone", () => {
    const pullRequestComment: WorkspaceComposerAttachment = {
      kind: "github.pull_request_comment",
      id: "comment-1",
      title: "Comment",
      text: "Please check this.",
    };
    expect(
      restoreRewoundMessageIfEmpty({
        current: { text: "", attachments: [], workspaceAttachments: [pullRequestComment] },
        rewound,
      }),
    ).toBeNull();
  });

  test("treats a composer holding only spaces as empty", () => {
    expect(
      restoreRewoundMessageIfEmpty({
        current: { text: " \n", attachments: [], workspaceAttachments: [] },
        rewound,
      }),
    ).toBe(rewound);
  });
});

describe("rewindKeepingMessage", () => {
  function readMessage() {
    return { message: { text: "resend me", attachments: [] }, release: vi.fn() };
  }

  test("keeps the message for the composer when the refresh fails after the rewind", async () => {
    const read = readMessage();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => false, read: async () => read },
        draftError: "Clear the composer first",
        rewind: async () => undefined,
        refresh: async () => {
          throw new Error("Timeline fetch failed");
        },
      }),
    ).resolves.toBe(read);
    expect(read.release).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  test("does not hold the message back for a refresh that hangs", async () => {
    const read = readMessage();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      rewindKeepingMessage(
        {
          composer: { hasDraft: () => false, read: async () => read },
          draftError: "Clear the composer first",
          rewind: async () => undefined,
          refresh: () => new Promise(() => undefined),
        },
        10,
      ),
    ).resolves.toBe(read);
    expect(read.release).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  test("releases the message when the rewind itself fails", async () => {
    const read = readMessage();
    const refresh = vi.fn(async () => undefined);
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => false, read: async () => read },
        draftError: "Clear the composer first",
        rewind: async () => {
          throw new Error("Agent rewind failed");
        },
        refresh,
      }),
    ).rejects.toThrow("Agent rewind failed");
    expect(read.release).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  test("does not rewind when the composer holds a draft", async () => {
    const read = vi.fn(async () => readMessage());
    const rewind = vi.fn(async () => undefined);
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => true, read },
        draftError: "Clear the composer first",
        rewind,
        refresh: null,
      }),
    ).rejects.toThrow("Clear the composer first");
    expect(read).not.toHaveBeenCalled();
    expect(rewind).not.toHaveBeenCalled();
  });

  test("does not rewind when a draft is typed while the message is read", async () => {
    const read = readMessage();
    let typed = false;
    const rewind = vi.fn(async () => undefined);
    await expect(
      rewindKeepingMessage({
        composer: {
          hasDraft: () => typed,
          read: async () => {
            typed = true;
            return read;
          },
        },
        draftError: "Clear the composer first",
        rewind,
        refresh: null,
      }),
    ).rejects.toThrow("Clear the composer first");
    expect(rewind).not.toHaveBeenCalled();
    expect(read.release).toHaveBeenCalledTimes(1);
  });
});

describe("rewoundComposerAttachments", () => {
  test("gives back the images and the uploaded files", () => {
    expect(rewoundComposerAttachments({ images: [image()], attachments: [uploadedFile] })).toEqual([
      { kind: "image", metadata: image() },
      { kind: "file", attachment: uploadedFile },
    ]);
  });

  test("leaves out a file a replayed message names only by its label", () => {
    const labelOnly: AgentAttachment[] = [
      { ...uploadedFile, path: "", size: 0 },
      { type: "text", mimeType: "text/plain", title: "pasted.txt", text: "" },
    ];
    expect(rewoundComposerAttachments({ images: [], attachments: labelOnly })).toEqual([]);
  });
});

const imageError = "An attached image could not be read";

describe("readRewoundMessage", () => {
  test("saves each image on this device and keeps it until released", async () => {
    const fromHistory = image({
      id: "msg-1:image:0",
      storageType: "daemon-history",
      storageKey: JSON.stringify({ agentId: "agent-1", messageId: "msg-1", index: 0 }),
    });
    const saved = image({ id: "saved-1", storageType: "web-indexeddb", storageKey: "saved-1" });
    const read = await readRewoundMessage(
      { text: "look at this", images: [fromHistory], attachments: [uploadedFile], imageError },
      async (held) => (held.id === fromHistory.id ? saved : held),
    );

    expect(read.message).toEqual({
      text: "look at this",
      attachments: [
        { kind: "image", metadata: saved },
        { kind: "file", attachment: uploadedFile },
      ],
    });
    expect(read.unreadImages).toBe(0);
    expect(collectRetainedAttachmentIds().has("saved-1")).toBe(true);
    read.release();
    expect(collectRetainedAttachmentIds().has("saved-1")).toBe(false);
  });

  test("leaves out and counts an image that cannot be read", async () => {
    const missing = image({ id: "missing", storageType: "daemon-history" });
    const read = await readRewoundMessage(
      { text: "two images", images: [missing, image()], attachments: [], imageError },
      async (held) => {
        if (held.id === "missing") throw new Error("This image is no longer in the chat's history");
        return held;
      },
    );

    expect(read.message.attachments).toEqual([{ kind: "image", metadata: image() }]);
    expect(read.unreadImages).toBe(1);
    read.release();
  });

  test("stops at an image that cannot be read in a message without words", async () => {
    const missing = image({ id: "missing", storageType: "daemon-history" });
    const kept = image({ id: "kept" });
    await expect(
      readRewoundMessage(
        { text: "", images: [kept, missing], attachments: [], imageError },
        async (held) => {
          if (held.id === "missing")
            throw new Error("This image is no longer in the chat's history");
          return held;
        },
      ),
    ).rejects.toThrow(imageError);
    expect(collectRetainedAttachmentIds().has("kept")).toBe(false);
  });
});

describe("readRewoundMessage time limit", () => {
  test("goes on without an image that is not read in time", async () => {
    const read = await readRewoundMessage(
      {
        text: "slow image",
        images: [image({ storageType: "daemon-history" })],
        attachments: [],
        imageError,
      },
      () => new Promise<AttachmentMetadata>(() => {}),
      5,
    );

    expect(read.message).toEqual({ text: "slow image", attachments: [] });
    expect(read.unreadImages).toBe(1);
  });
});

describe("shouldRestoreComposerForRewindMode", () => {
  test("restores only conversation-mutating rewind modes", () => {
    expect(shouldRestoreComposerForRewindMode("conversation")).toBe(true);
    expect(shouldRestoreComposerForRewindMode("files")).toBe(false);
    expect(shouldRestoreComposerForRewindMode("both")).toBe(true);
  });
});
