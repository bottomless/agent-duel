import { beforeEach, describe, expect, test, vi } from "vitest";
import { MissingImageError } from "@/attachments/daemon-image-cache";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import type { AttachmentMetadata } from "@/attachments/types";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { AgentAttachment, UploadedFileAttachment } from "@getpaseo/protocol/messages";
import {
  readRewoundMessage,
  rewindKeepingMessage,
  rewindNotices,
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

describe("rewindKeepingMessage", () => {
  function readMessage() {
    return { message: { text: "resend me", attachments: [] }, release: vi.fn() };
  }

  const takeBack = vi.fn();
  const restore = vi.fn(() => takeBack);
  beforeEach(() => vi.clearAllMocks());

  test("puts the message in the composer before the rewind removes it", async () => {
    const read = readMessage();
    const rewind = vi.fn(async () => undefined);
    await rewindKeepingMessage({
      composer: { hasDraft: () => false, read: async () => read, restore },
      draftError: "Clear the composer first",
      rewind,
      refresh: null,
    });
    expect(restore).toHaveBeenCalledExactlyOnceWith(read);
    expect(restore).toHaveBeenCalledBefore(rewind);
    expect(takeBack).not.toHaveBeenCalled();
    expect(read.release).toHaveBeenCalledTimes(1);
  });

  test("keeps the message for the composer when the refresh fails after the rewind", async () => {
    const read = readMessage();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => false, read: async () => read, restore },
        draftError: "Clear the composer first",
        rewind: async () => undefined,
        refresh: async () => {
          throw new Error("Timeline fetch failed");
        },
      }),
    ).resolves.toEqual({ rewound: read, answered: true });
    expect(takeBack).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  test("does not hold the message back for a refresh that hangs", async () => {
    const read = readMessage();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      rewindKeepingMessage(
        {
          composer: { hasDraft: () => false, read: async () => read, restore },
          draftError: "Clear the composer first",
          rewind: async () => undefined,
          refresh: () => new Promise(() => undefined),
        },
        10,
      ),
    ).resolves.toEqual({ rewound: read, answered: true });
    expect(takeBack).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  test("takes the message out of the composer when the rewind itself fails", async () => {
    const read = readMessage();
    const refresh = vi.fn(async () => undefined);
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => false, read: async () => read, restore },
        draftError: "Clear the composer first",
        rewind: async () => {
          throw new Error("Agent rewind failed");
        },
        refresh,
      }),
    ).rejects.toThrow("Agent rewind failed");
    expect(takeBack).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  test.each([
    [
      "the connection drops",
      new DaemonConnectionError("Connection lost", undefined, { outcome: "unknown" }),
    ],
    ["the request times out", new DaemonConnectionError("Timeout", "DAEMON_REQUEST_TIMEOUT")],
  ])("keeps the message for the composer when %s before the answer", async (_, error) => {
    const read = readMessage();
    const refresh = vi.fn(async () => undefined);
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => false, read: async () => read, restore },
        draftError: "Clear the composer first",
        rewind: async () => {
          throw error;
        },
        refresh,
      }),
    ).resolves.toEqual({ rewound: read, answered: false });
    expect(takeBack).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  test("takes the message out of the composer when the rewind was never sent", async () => {
    const read = readMessage();
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => false, read: async () => read, restore },
        draftError: "Clear the composer first",
        rewind: async () => {
          throw new DaemonConnectionError("Not connected");
        },
        refresh: null,
      }),
    ).rejects.toThrow("Not connected");
    expect(takeBack).toHaveBeenCalledTimes(1);
  });

  test("does not rewind when the composer holds a draft", async () => {
    const read = vi.fn(async () => readMessage());
    const rewind = vi.fn(async () => undefined);
    await expect(
      rewindKeepingMessage({
        composer: { hasDraft: () => true, read, restore },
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
          restore,
        },
        draftError: "Clear the composer first",
        rewind,
        refresh: null,
      }),
    ).rejects.toThrow("Clear the composer first");
    expect(rewind).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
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

  test("gives back an issue, a review and a text as they were sent", () => {
    const sent: AgentAttachment[] = [
      {
        type: "forge_issue",
        mimeType: "application/paseo-forge-issue",
        forge: "github",
        number: 12,
        title: "Crash",
        url: "https://github.com/acme/app/issues/12",
      },
      {
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/repo",
        mode: "uncommitted",
        comments: [],
      },
      { type: "text", mimeType: "text/plain", title: "main.ts", text: "File: src/main.ts" },
    ];
    expect(rewoundComposerAttachments({ images: [], attachments: sent })).toEqual(
      sent.map((attachment) => ({ kind: "sent", attachment })),
    );
  });

  test("leaves out an attachment a replayed message names only by its label", () => {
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
    expect(read.leftOut).toBe(0);
    expect(collectRetainedAttachmentIds().has("saved-1")).toBe(true);
    read.release();
    expect(collectRetainedAttachmentIds().has("saved-1")).toBe(false);
  });

  test("leaves out and counts an image the daemon no longer has", async () => {
    const missing = image({ id: "missing", storageType: "daemon-history" });
    const read = await readRewoundMessage(
      { text: "two images", images: [missing, image()], attachments: [], imageError },
      async (held) => {
        if (held.id === "missing")
          throw new MissingImageError("This image is no longer in the chat's history");
        return held;
      },
    );

    expect(read.message.attachments).toEqual([{ kind: "image", metadata: image() }]);
    expect(read.leftOut).toBe(1);
    read.release();
  });

  test("counts an attachment history names only by its label", async () => {
    const labelOnly: AgentAttachment = {
      type: "text",
      mimeType: "text/plain",
      title: "#12 Crash",
      text: "",
    };
    const read = await readRewoundMessage({
      text: "fix it",
      images: [],
      attachments: [uploadedFile, labelOnly],
      imageError,
    });
    expect(read.message.attachments).toEqual([{ kind: "file", attachment: uploadedFile }]);
    expect(read.leftOut).toBe(1);
  });

  test("stops at an image the daemon no longer has in a message without words", async () => {
    const missing = image({ id: "missing", storageType: "daemon-history" });
    const kept = image({ id: "kept" });
    await expect(
      readRewoundMessage(
        { text: "", images: [kept, missing], attachments: [], imageError },
        async (held) => {
          if (held.id === "missing")
            throw new MissingImageError("This image is no longer in the chat's history");
          return held;
        },
      ),
    ).rejects.toThrow(imageError);
    expect(collectRetainedAttachmentIds().has("kept")).toBe(false);
  });
});

describe("readRewoundMessage with an image that may be read next time", () => {
  const message = { text: "look at this", images: [image()], attachments: [], imageError };

  test("stops when the image does not come in time", async () => {
    const never = () => new Promise<AttachmentMetadata>(() => {});
    await expect(readRewoundMessage(message, never, 5)).rejects.toThrow(imageError);
  });

  test("stops when the copy cannot be saved", async () => {
    const full = () => Promise.reject(new Error("The quota has been exceeded."));
    await expect(readRewoundMessage(message, full)).rejects.toThrow(imageError);
  });
});

describe("rewindNotices", () => {
  test("says what an answered rewind left out, and nothing when all of it is back", () => {
    expect(rewindNotices({ answered: true, leftOut: 0 })).toEqual([]);
    expect(rewindNotices({ answered: true, leftOut: 1 })).toEqual([
      "rewind.errors.attachmentsLeftOut",
    ]);
  });

  test("says when no answer came back", () => {
    expect(rewindNotices({ answered: false, leftOut: 1 })).toEqual([
      "rewind.errors.noAnswer",
      "rewind.errors.attachmentsLeftOut",
    ]);
  });
});

describe("shouldRestoreComposerForRewindMode", () => {
  test("restores only conversation-mutating rewind modes", () => {
    expect(shouldRestoreComposerForRewindMode("conversation")).toBe(true);
    expect(shouldRestoreComposerForRewindMode("files")).toBe(false);
    expect(shouldRestoreComposerForRewindMode("both")).toBe(true);
  });
});
