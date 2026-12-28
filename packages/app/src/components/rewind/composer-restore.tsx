import { MissingImageError } from "@/attachments/daemon-image-cache";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { storeAttachmentLocally } from "@/attachments/service";
import type {
  AttachmentMetadata,
  UserComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import { attachedForgeItem } from "@/composer/actions";
import type { ComposerTextSource } from "@/composer/text-source";
import { useStableEvent } from "@/hooks/use-stable-event";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import equal from "fast-deep-equal";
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
  /** Whether the composer holds a draft, which stops a rewind. */
  hasDraft: () => boolean;
  /**
   * The composer reports the workspace attachments it shows, since it can hide one (a dismissed
   * review) that stays in the store; null once it is gone, and then none count.
   */
  showWorkspaceAttachments: (shown: readonly WorkspaceComposerAttachment[] | null) => void;
  /** Puts the message in the composer. Returns how to take it out again. */
  restore: (message: RewoundMessage) => () => void;
  onRewindComplete: () => void;
}

interface RewindComposerRestoreProviderProps {
  textSource: ComposerTextSource;
  setText: (text: string) => void;
  flushText: () => void;
  /** Whether a message left the composer and is still being sent: it clears the draft once it is. */
  isSending: () => boolean;
  attachments: readonly UserComposerAttachment[];
  setAttachments: (
    update: (attachments: UserComposerAttachment[]) => UserComposerAttachment[],
  ) => void;
  onRewindComplete: () => void;
  children: ReactNode;
}

const RewindComposerRestoreContext = createContext<RewindComposerRestoreContextValue | null>(null);

/**
 * What the rewound message carried that can be sent again: its images, each file its upload path
 * still names, and any other attachment as it was sent. One history had no room for is left out: an
 * image without bytes, or any other named by its label alone.
 */
export function rewoundComposerAttachments(input: {
  images: readonly AttachmentMetadata[];
  attachments: readonly AgentAttachment[];
}): UserComposerAttachment[] {
  const restored: UserComposerAttachment[] = input.images
    .filter((image) => image.byteSize !== 0)
    .map((metadata) => ({ kind: "image", metadata }));
  for (const attachment of input.attachments) {
    if (attachment.type === "uploaded_file") {
      if (attachment.path) restored.push({ kind: "file", attachment });
    } else if (attachment.type !== "text" || attachment.text) {
      restored.push({ kind: "sent", attachment });
    }
  }
  return restored;
}

// A shown image reads at once from the history cache; one that does not can sit through the
// cache's retries, and the rewind waits on this read.
const IMAGE_READ_LIMIT_MS = 10_000;
// A refresh can hang until its request times out (60 s), and the rewind menu stays open meanwhile.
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
 * nothing refers to it before the composer takes it. An image the daemon no longer has is left out,
 * unless the message has no words and could lose all of itself. Any other failure, or no image within
 * `limitMs`, stops the rewind, as the next try may work. `leftOut` counts every attachment that
 * cannot come back.
 */
export async function readRewoundMessage(
  input: {
    text: string;
    images: readonly AttachmentMetadata[];
    attachments: readonly AgentAttachment[];
    /** Thrown when an image stops the rewind. */
    imageError: string;
  },
  storeImage: (image: AttachmentMetadata) => Promise<AttachmentMetadata> = storeAttachmentLocally,
  limitMs = IMAGE_READ_LIMIT_MS,
): Promise<{ message: RewoundMessage; leftOut: number; release: () => void }> {
  const images: AttachmentMetadata[] = [];
  const releases: Array<() => void> = [];
  const release = () => {
    for (const releaseImage of releases) releaseImage();
  };
  for (const image of input.images) {
    try {
      const stored = await within(storeImage(image), limitMs);
      releases.push(retainAttachmentForGarbageCollection(stored.id));
      images.push(stored);
    } catch (error) {
      console.warn("[rewind] Could not keep an image for the composer", { id: image.id, error });
      if (error instanceof MissingImageError && input.text.trim().length > 0) continue;
      release();
      throw new Error(input.imageError, { cause: error });
    }
  }
  const attachments = rewoundComposerAttachments({ images, attachments: input.attachments });
  return {
    message: { text: input.text, attachments },
    leftOut: input.images.length + input.attachments.length - attachments.length,
    release,
  };
}

function holdsDraft({ text, attachments, workspaceAttachments }: ComposerDraft): boolean {
  return text.trim().length > 0 || attachments.length > 0 || workspaceAttachments.length > 0;
}

/** Whether the daemon may have rewound without its answer reaching this window. */
function isUnanswered(error: unknown): boolean {
  return (
    error instanceof DaemonConnectionError &&
    (error.outcome === "unknown" || error.code === "DAEMON_REQUEST_TIMEOUT")
  );
}

/**
 * Rewinds without losing the message. The composer takes it before the rewind removes it from the
 * chat, so a reload, a lost connection or a closed chat meanwhile leaves it there. A composer
 * holding a draft stops the rewind, before the message is read and again once it is. A rewind that
 * failed takes the message out again, since the chat still shows it. One that got no answer may have
 * gone through: a copy of a message still in the chat can be cleared, a lost one cannot be written
 * again.
 */
export async function rewindKeepingMessage<Rewound extends { release: () => void }>(
  steps: {
    /** Null when this rewind leaves the composer alone. `restore` returns how to undo it. */
    composer: {
      hasDraft: () => boolean;
      read: () => Promise<Rewound>;
      restore: (rewound: Rewound) => () => void;
    } | null;
    /** Thrown instead of rewinding while the composer holds a draft. */
    draftError: string;
    rewind: () => Promise<unknown>;
    /** Null when this rewind leaves the conversation alone. */
    refresh: (() => Promise<unknown>) | null;
  },
  refreshWaitMs = REFRESH_WAIT_MS,
): Promise<{ rewound: Rewound | null; answered: boolean }> {
  const { composer } = steps;
  if (composer?.hasDraft()) throw new Error(steps.draftError);
  // Read before the rewind, which removes the message and the history its images are read from.
  const rewound = composer ? await composer.read() : null;
  // Reading the images can take a while, and the composer can take a draft meanwhile.
  if (composer?.hasDraft()) {
    rewound?.release();
    throw new Error(steps.draftError);
  }
  const takeBack = rewound && composer?.restore(rewound);
  rewound?.release();
  try {
    await steps.rewind();
  } catch (error) {
    if (rewound && isUnanswered(error)) return { rewound, answered: false };
    takeBack?.();
    throw error;
  }
  try {
    if (steps.refresh) await within(steps.refresh(), refreshWaitMs);
  } catch (error) {
    // The daemon's replacement event refetches the timeline too.
    console.warn("[rewind] Timeline refresh after the rewind failed or took too long", { error });
  }
  return { rewound, answered: true };
}

type RewindNotice = `rewind.errors.${"noAnswer" | "attachmentsLeftOut"}`;

/** What to tell the user about the message now in the composer. */
export function rewindNotices(result: { answered: boolean; leftOut: number }): RewindNotice[] {
  const notices: RewindNotice[] = [];
  if (!result.answered) notices.push("rewind.errors.noAnswer");
  if (result.leftOut > 0) notices.push("rewind.errors.attachmentsLeftOut");
  return notices;
}

export function RewindComposerRestoreProvider({
  textSource,
  setText,
  flushText,
  isSending,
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
  const hasDraft = useStableEvent(() => isSending() || holdsDraft(readDraft()));
  const takeBack = useStableEvent((message: RewoundMessage) => {
    // Words typed since are the user's draft now, and the message stays with them.
    if (readDraft().text !== message.text) return;
    const isTheirs = (attachment: UserComposerAttachment) => {
      // The composer attaches an issue or PR its words link to, so that one goes with the words.
      // A digit after its address makes it another number's.
      const url = attachedForgeItem(attachment)?.url;
      const afterEachLink = url ? message.text.split(url).slice(1) : [];
      const isLinked = afterEachLink.some((after) => !/^\d/.test(after));
      return !isLinked && !message.attachments.some((its) => equal(its, attachment));
    };
    setText("");
    setAttachments((current) => current.filter(isTheirs));
  });
  const restore = useStableEvent((message: RewoundMessage) => {
    setText(message.text);
    setAttachments((added) => [...message.attachments, ...added]);
    return () => takeBack(message);
  });

  const value = useMemo(
    () => ({ hasDraft, restore, onRewindComplete, showWorkspaceAttachments }),
    [hasDraft, restore, onRewindComplete, showWorkspaceAttachments],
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
