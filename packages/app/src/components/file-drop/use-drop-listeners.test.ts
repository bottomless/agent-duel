import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImageCodec } from "@/attachments/sendable-image";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import { useDraftStore } from "@/stores/draft-store";
import { deliverDroppedImages } from "./use-drop-listeners";

const codec: ImageCodec = {
  decode: async () => ({
    toPng: async () => new Blob(),
    close: () => {},
  }),
};

describe("a drop of several images and a file", () => {
  const draftKey = "agent:host:mixed-drop";

  afterEach(() => {
    useDraftStore.getState().clearDraftInput({ draftKey });
    __setAttachmentStoreForTests(null);
  });

  it("keeps the images that were saved before the uploaded file changed the draft", async () => {
    const storedIds = new Set<string>();
    const slowSave = Promise.withResolvers<void>();
    const collected = Promise.withResolvers<void>();
    const unused = async () => {
      throw new Error("not used in this test");
    };
    const store: AttachmentStore = {
      storageType: "desktop-file",
      async save({ mimeType, fileName }) {
        if (fileName === "slow.png") await slowSave.promise;
        const id = `att:${fileName}`;
        storedIds.add(id);
        return {
          id,
          mimeType: mimeType ?? "image/png",
          storageType: "desktop-file",
          storageKey: id,
          fileName,
          createdAt: 0,
        };
      },
      async garbageCollect({ referencedIds }) {
        for (const id of storedIds) {
          if (!referencedIds.has(id)) storedIds.delete(id);
        }
        collected.resolve();
      },
      encodeBase64: unused,
      resolvePreviewUrl: unused,
      async delete() {},
    };
    __setAttachmentStoreForTests(store);

    const onFiles: Parameters<typeof deliverDroppedImages>[1] = (images) => {
      useDraftStore.getState().updateDraftInput({
        draftKey,
        update: (draft) => ({
          ...draft,
          attachments: [
            ...draft.attachments,
            ...images.map((metadata) => ({ kind: "image" as const, metadata })),
          ],
        }),
      });
    };
    const delivered = deliverDroppedImages(
      { onFiles },
      onFiles,
      ["fast.png", "slow.png"].map((fileName) => ({
        source: { kind: "blob", blob: new Blob() },
        mimeType: "image/png",
        fileName,
      })),
      codec,
    );
    await vi.waitFor(() => expect(storedIds).toEqual(new Set(["att:fast.png"])));

    // The dropped file finishes uploading first. Changing the draft schedules a collection.
    useDraftStore.getState().updateDraftInput({
      draftKey,
      update: (draft) => ({ ...draft, text: "notes.md uploaded" }),
    });
    await Promise.resolve();
    slowSave.resolve();
    await Promise.all([delivered, collected.promise]);

    expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toHaveLength(2);
    expect(storedIds).toEqual(new Set(["att:fast.png", "att:slow.png"]));
  });
});
