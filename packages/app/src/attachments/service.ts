import {
  collectRetainedAttachmentIds,
  retainAttachmentForGarbageCollection,
} from "@/attachments/gc-retention";
import { getAttachmentStore } from "@/attachments/store";
import { hideHistoryImage, resolveHistoryImage } from "@/attachments/history-image";
import { hideArenaPartImage, resolveArenaPartImage } from "@/attachments/arena-part-image";
import type { AttachmentMetadata, SaveAttachmentInput } from "@/attachments/types";

const activePersistence = new Set<Promise<AttachmentMetadata>>();
const persistedDuringGarbageCollection = new Set<string>();
const openHolds = new Set<Array<() => void>>();
let pendingGarbageCollections = 0;
let garbageCollectionTail: Promise<void> = Promise.resolve();
let persistenceBarrier: Promise<void> | null = null;
let releasePersistenceBarrier: (() => void) | null = null;

async function waitForPersistenceBarrier(): Promise<void> {
  const barrier = persistenceBarrier;
  if (!barrier) {
    return;
  }
  await barrier;
  await waitForPersistenceBarrier();
}

async function persistAttachment(input: SaveAttachmentInput): Promise<AttachmentMetadata> {
  await waitForPersistenceBarrier();
  const pending = (async () => {
    const store = await getAttachmentStore();
    const attachment = await store.save(input);
    for (const releases of openHolds) {
      releases.push(retainAttachmentForGarbageCollection(attachment.id));
    }
    if (pendingGarbageCollections > 0) {
      persistedDuringGarbageCollection.add(attachment.id);
    }
    return attachment;
  })();
  activePersistence.add(pending);
  try {
    return await pending;
  } finally {
    activePersistence.delete(pending);
  }
}

export async function persistAttachmentFromBlob(input: {
  blob: Blob;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "blob", blob: input.blob },
  });
}

export async function persistAttachmentFromDataUrl(input: {
  dataUrl: string;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "data_url", dataUrl: input.dataUrl },
  });
}

export async function persistAttachmentFromBytes(input: {
  bytes: Uint8Array;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "bytes", bytes: input.bytes },
  });
}

export async function persistAttachmentFromFileUri(input: {
  uri: string;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "file_uri", uri: input.uri },
  });
}

/**
 * Keeps every attachment saved while `run` is pending. Nothing references a saved attachment until
 * it is in a draft, so a batch must add its attachments to the draft before `run` settles.
 */
export async function holdSavedAttachments<T>(run: () => Promise<T>): Promise<T> {
  const releases: Array<() => void> = [];
  openHolds.add(releases);
  try {
    return await run();
  } finally {
    openHolds.delete(releases);
    for (const release of releases) {
      release();
    }
  }
}

/** An image whose bytes are in the message itself, the chat's history or a battle's run. */
function isHeldElsewhere(attachment: AttachmentMetadata): boolean {
  return (
    attachment.storageType === "inline" ||
    attachment.storageType === "daemon-history" ||
    attachment.storageType === "arena-part"
  );
}

function dataUrlBase64(url: string): string {
  return url.slice(url.indexOf(",") + 1);
}

async function attachmentBase64(
  attachment: AttachmentMetadata,
  store: Awaited<ReturnType<typeof getAttachmentStore>>,
): Promise<string> {
  if (attachment.storageType === "inline") return dataUrlBase64(attachment.storageKey);
  if (attachment.storageType === "daemon-history") {
    return dataUrlBase64(await resolveHistoryImage(attachment));
  }
  if (attachment.storageType === "arena-part") {
    return dataUrlBase64(await resolveArenaPartImage(attachment));
  }
  return await store.encodeBase64({ attachment });
}

/**
 * A copy of the image in this device's attachment store. A rewind needs it: it removes the message,
 * and with it the chat history a `daemon-history` image is read from. One already in the store is
 * copied too. The message can still be in the chat when no answer came, and removing the image from
 * the composer deletes its file.
 */
export async function storeAttachmentLocally(
  attachment: AttachmentMetadata,
): Promise<AttachmentMetadata> {
  const store = await getAttachmentStore();
  const data = await attachmentBase64(attachment, store);
  return await persistAttachmentFromDataUrl({
    dataUrl: `data:${attachment.mimeType};base64,${data}`,
    mimeType: attachment.mimeType,
    fileName: attachment.fileName,
  });
}

export async function encodeAttachmentsForSend(
  attachments: readonly AttachmentMetadata[] | undefined,
): Promise<Array<{ data: string; mimeType: string }> | undefined> {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }

  const store = await getAttachmentStore();
  const encoded = await Promise.all(
    attachments.map(async (attachment) => {
      try {
        const data = await attachmentBase64(attachment, store);
        return {
          data,
          mimeType: attachment.mimeType,
        };
      } catch (error) {
        console.error("[attachments] Failed to encode attachment for send", {
          id: attachment.id,
          error,
        });
        return null;
      }
    }),
  );

  const valid = encoded.filter(
    (entry): entry is { data: string; mimeType: string } => entry !== null,
  );
  return valid.length > 0 ? valid : undefined;
}

export async function resolveAttachmentPreviewUrl(attachment: AttachmentMetadata): Promise<string> {
  if (attachment.storageType === "inline") return attachment.storageKey;
  if (attachment.storageType === "daemon-history")
    return await resolveHistoryImage(attachment, true);
  if (attachment.storageType === "arena-part") return await resolveArenaPartImage(attachment, true);
  const store = await getAttachmentStore();
  return await store.resolvePreviewUrl({ attachment });
}

export async function releaseAttachmentPreviewUrl(input: {
  attachment: AttachmentMetadata;
  url: string;
}): Promise<void> {
  if (input.attachment.storageType === "inline") return;
  if (input.attachment.storageType === "daemon-history") {
    hideHistoryImage(input.attachment);
    return;
  }
  if (input.attachment.storageType === "arena-part") {
    hideArenaPartImage(input.attachment);
    return;
  }
  const store = await getAttachmentStore();
  if (!store.releasePreviewUrl) {
    return;
  }
  await store.releasePreviewUrl({ attachment: input.attachment, url: input.url });
}

export async function deleteAttachments(
  attachments: readonly AttachmentMetadata[] | undefined,
): Promise<void> {
  if (!attachments || attachments.length === 0) {
    return;
  }
  const store = await getAttachmentStore();
  await Promise.all(
    attachments.map(async (attachment) => {
      if (isHeldElsewhere(attachment)) return;
      try {
        await store.delete({ attachment });
      } catch (error) {
        console.warn("[attachments] Failed to delete attachment", {
          id: attachment.id,
          error,
        });
      }
    }),
  );
}

export async function garbageCollectAttachments(input: {
  referencedIds: ReadonlySet<string>;
}): Promise<void> {
  pendingGarbageCollections += 1;
  if (!persistenceBarrier) {
    persistenceBarrier = new Promise<void>((resolve) => {
      releasePersistenceBarrier = resolve;
    });
  }

  const previousGarbageCollection = garbageCollectionTail;
  const currentGarbageCollection = (async () => {
    await previousGarbageCollection;
    while (activePersistence.size > 0) {
      await Promise.allSettled(activePersistence);
    }
    const referencedIds = new Set(input.referencedIds);
    for (const id of collectRetainedAttachmentIds()) {
      referencedIds.add(id);
    }
    for (const id of persistedDuringGarbageCollection) {
      referencedIds.add(id);
    }
    const store = await getAttachmentStore();
    await store.garbageCollect({ referencedIds });
  })();
  garbageCollectionTail = currentGarbageCollection.catch(() => undefined);

  try {
    await currentGarbageCollection;
  } finally {
    pendingGarbageCollections -= 1;
    if (pendingGarbageCollections === 0) {
      persistedDuringGarbageCollection.clear();
      const release = releasePersistenceBarrier;
      releasePersistenceBarrier = null;
      persistenceBarrier = null;
      release?.();
    }
  }
}
