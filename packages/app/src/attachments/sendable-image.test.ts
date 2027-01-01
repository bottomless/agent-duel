import { afterEach, expect, it, vi } from "vitest";
import { persistSendableImages } from "./sendable-image";
import { garbageCollectAttachments, holdSavedAttachments } from "./service";
import { __setAttachmentStoreForTests } from "./store";
import { generateAttachmentId } from "./utils";

afterEach(() => {
  __setAttachmentStoreForTests(null);
  vi.unstubAllGlobals();
});

/** The desktop app's store, with `read` standing in for reading a stored file back. */
function useDesktopStore(read: (isStored: boolean) => Promise<string>): Set<string> {
  vi.stubGlobal("window", { paseoDesktop: {} });
  const stored = new Set<string>();
  __setAttachmentStoreForTests({
    storageType: "desktop-file",
    async save({ mimeType = "image/png", fileName }) {
      const id = generateAttachmentId();
      stored.add(id);
      return { id, mimeType, storageType: "desktop-file", storageKey: id, fileName, createdAt: 0 };
    },
    async encodeBase64({ attachment }) {
      await garbageCollectAttachments({ referencedIds: new Set() });
      return await read(stored.has(attachment.id));
    },
    resolvePreviewUrl: async () => "",
    async delete({ attachment }) {
      stored.delete(attachment.id);
    },
    async garbageCollect({ referencedIds }) {
      for (const id of stored) {
        if (!referencedIds.has(id)) stored.delete(id);
      }
    },
  });
  return stored;
}

function pickOneByPath() {
  return holdSavedAttachments(() =>
    persistSendableImages(
      [{ source: { kind: "file_uri", uri: "/shots/one.png" }, mimeType: "image/png" }],
      { decode: async () => ({ toPng: async () => new Blob(), close: () => {} }) },
    ),
  );
}

it("reads an image picked by path when a cleanup runs before its copy is read", async () => {
  const stored = useDesktopStore(async (isStored) => {
    if (!isStored) throw new Error("no such file");
    return "AAECAw==";
  });

  const { attachments, errors } = await pickOneByPath();

  expect(errors).toEqual([]);
  expect(attachments).toMatchObject([{ fileName: "one.png" }]);
  // The copy it was read from is gone, the image itself is there.
  expect(stored).toEqual(new Set([attachments[0].id]));
});

it("deletes the copy of an image picked by path when it cannot be read", async () => {
  const read = vi.fn(async (_isStored: boolean): Promise<string> => {
    throw new Error("read failed");
  });
  const stored = useDesktopStore(read);

  const { attachments, errors } = await pickOneByPath();

  expect(read).toHaveBeenCalledExactlyOnceWith(true);
  expect(attachments).toEqual([]);
  expect(errors).toHaveLength(1);
  expect(stored).toEqual(new Set());
});
