import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { storeAttachmentLocally } from "@/attachments/service";
import type {
  AttachmentMetadata,
  UserComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import type { ComposerTextSource } from "@/composer/text-source";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from "react";

interface RewoundMessage {
  text: string;
  attachments: UserComposerAttachment[];
}

/** The composer's typed text, its own attachments, and the workspace's (PR context, review). */
interface ComposerDraft {
  text: string;
  attachments: readonly UserComposerAttachment[];
  workspaceAttachments: readonly WorkspaceComposerAttachment[];
}

interface RewindComposerRestoreContextValue {
  /** Whether the composer holds a draft, which would keep the rewound message out. */
  hasDraft: () => boolean;
  /**
   * The composer reports the workspace attachments it shows, since it can hide one (a dismissed
   * review) that stays in the store; null once it is gone, and then none count.
   */
  showWorkspaceAttachments: (shown: readonly WorkspaceComposerAttachment[] | null) => void;
  /** Puts the message back in the composer unless it holds a draft; says whether it did. */
  completeRewind: (message: RewoundMessage) => boolean;
}

interface RewindComposerRestoreProviderProps {
  textSource: ComposerTextSource;
  setText: (text: string) => void;
  flushText: () => void;
  attachments: readonly UserComposerAttachment[];
  setAttachments: (attachments: UserComposerAttachment[]) => void;
  onRewindComplete: () => void;
  children: ReactNode;
}

const RewindComposerRestoreContext = createContext<RewindComposerRestoreContextValue | null>(null);

/**
 * What the rewound message carried that can be sent again: its images, and each file its upload
 * path still names. A message replayed from history keeps a file's label but not its path, and the
 * other kinds have no way back into the composer.
 */
export function rewoundComposerAttachments(input: {
  images: readonly AttachmentMetadata[];
  attachments: readonly AgentAttachment[];
}): UserComposerAttachment[] {
  const restored: UserComposerAttachment[] = input.images.map((metadata) => ({
    kind: "image",
    metadata,
  }));
  for (const attachment of input.attachments) {
    if (attachment.type === "uploaded_file" && attachment.path) {
      restored.push({ kind: "file", attachment });
    }
  }
  return restored;
}

// A shown image reads at once from the history cache; one that does not can sit through the
// cache's retries, and the rewind waits on this read.
const IMAGE_READ_LIMIT_MS = 10_000;
// A refresh can hang until its request times out (60 s); the composer takes the message after this.
const REFRESH_WAIT_MS = 5_000;

function within<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Not done within ${ms} ms`)), ms);
  });
  return Promise.race([read, limit]).finally(() => clearTimeout(timer));
}

/**
 * The message read before the rewind removes it, with the chat history its images may be read
 * from. Each image is saved on this device and kept from garbage collection until `release`, since
 * nothing refers to it between the rewind and the composer taking it. An image that cannot be read,
 * or not within `limitMs`, is left out and counted. In a message without words it stops the rewind,
 * which could leave nothing of the message.
 */
export async function readRewoundMessage(
  input: {
    text: string;
    images: readonly AttachmentMetadata[];
    attachments: readonly AgentAttachment[];
    /** Thrown when an image of a message without words cannot be read. */
    imageError: string;
  },
  storeImage: (image: AttachmentMetadata) => Promise<AttachmentMetadata> = storeAttachmentLocally,
  limitMs = IMAGE_READ_LIMIT_MS,
): Promise<{ message: RewoundMessage; unreadImages: number; release: () => void }> {
  const images: AttachmentMetadata[] = [];
  const releases: Array<() => void> = [];
  const release = () => {
    for (const releaseImage of releases) releaseImage();
  };
  let unreadImages = 0;
  for (const image of input.images) {
    try {
      const stored = await within(storeImage(image), limitMs);
      releases.push(retainAttachmentForGarbageCollection(stored.id));
      images.push(stored);
    } catch (error) {
      console.warn("[rewind] Could not keep an image for the composer", { id: image.id, error });
      unreadImages += 1;
    }
  }
  if (unreadImages > 0 && input.text.trim().length === 0) {
    release();
    throw new Error(input.imageError);
  }
  return {
    message: {
      text: input.text,
      attachments: rewoundComposerAttachments({ images, attachments: input.attachments }),
    },
    unreadImages,
    release,
  };
}

function holdsDraft({ text, attachments, workspaceAttachments }: ComposerDraft): boolean {
  return text.trim().length > 0 || attachments.length > 0 || workspaceAttachments.length > 0;
}

/** Only an empty composer takes the message back, so a draft is never mixed with it. */
export function restoreRewoundMessageIfEmpty(input: {
  current: ComposerDraft;
  rewound: RewoundMessage;
}): RewoundMessage | null {
  return holdsDraft(input.current) ? null : input.rewound;
}

/**
 * Rewinds without losing the message. A composer holding a draft stops it, before the message is
 * read and again before the rewind, since the rewind cannot be undone and the draft would keep the
 * message out. Only a failed rewind releases the message. Once the rewind is done the message is
 * gone from the chat, so a refresh that fails or hangs after it still leaves the message for the
 * composer.
 */
export async function rewindKeepingMessage<Rewound extends { release: () => void }>(
  steps: {
    /** Null when this rewind leaves the composer alone. */
    composer: { hasDraft: () => boolean; read: () => Promise<Rewound> } | null;
    /** Thrown instead of rewinding while the composer holds a draft. */
    draftError: string;
    rewind: () => Promise<unknown>;
    /** Null when this rewind leaves the conversation alone. */
    refresh: (() => Promise<unknown>) | null;
  },
  refreshWaitMs = REFRESH_WAIT_MS,
): Promise<Rewound | null> {
  const { composer } = steps;
  if (composer?.hasDraft()) throw new Error(steps.draftError);
  // Read before the rewind, which removes the message and the history its images are read from.
  const rewound = composer ? await composer.read() : null;
  // Reading the images can take a while, and the composer can take a draft meanwhile.
  if (composer?.hasDraft()) {
    rewound?.release();
    throw new Error(steps.draftError);
  }
  try {
    await steps.rewind();
  } catch (error) {
    rewound?.release();
    throw error;
  }
  try {
    if (steps.refresh) await within(steps.refresh(), refreshWaitMs);
  } catch (error) {
    // The daemon's replacement event refetches the timeline too.
    console.warn("[rewind] Timeline refresh after the rewind failed or took too long", { error });
  }
  return rewound;
}

export function RewindComposerRestoreProvider({
  textSource,
  setText,
  flushText,
  attachments,
  setAttachments,
  onRewindComplete,
  children,
}: RewindComposerRestoreProviderProps) {
  const shownWorkspaceAttachments = useRef<readonly WorkspaceComposerAttachment[] | null>(null);
  const showWorkspaceAttachments = useCallback(
    (shown: readonly WorkspaceComposerAttachment[] | null) => {
      shownWorkspaceAttachments.current = shown;
    },
    [],
  );
  const readDraft = (): ComposerDraft => {
    flushText();
    return {
      text: textSource.getSnapshot(),
      attachments,
      workspaceAttachments: shownWorkspaceAttachments.current ?? [],
    };
  };
  // Stable, so a change to the draft's attachments does not render every message again.
  const hasDraft = useStableEvent(() => holdsDraft(readDraft()));
  const completeRewind = useStableEvent((rewound: RewoundMessage) => {
    const restored = restoreRewoundMessageIfEmpty({ current: readDraft(), rewound });
    if (restored) {
      if (restored.attachments.length > 0) setAttachments(restored.attachments);
      if (restored.text.length > 0) setText(restored.text);
    }
    onRewindComplete();
    return restored !== null;
  });

  const value = useMemo(
    () => ({ hasDraft, completeRewind, showWorkspaceAttachments }),
    [hasDraft, completeRewind, showWorkspaceAttachments],
  );

  return (
    <RewindComposerRestoreContext.Provider value={value}>
      {children}
    </RewindComposerRestoreContext.Provider>
  );
}

export function useRewindComposerRestore(): RewindComposerRestoreContextValue | null {
  return useContext(RewindComposerRestoreContext);
}
