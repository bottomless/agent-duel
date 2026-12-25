import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { storeAttachmentLocally } from "@/attachments/service";
import type {
  AttachmentMetadata,
  UserComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import type { ComposerTextSource } from "@/composer/text-source";
import { useStableEvent } from "@/hooks/use-stable-event";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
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
  /** Whether the composer holds a draft, which stops a rewind. */
  hasDraft: () => boolean;
  /**
   * The composer reports the workspace attachments it shows, since it can hide one (a dismissed
   * review) that stays in the store; null once it is gone, and then none count.
   */
  showWorkspaceAttachments: (shown: readonly WorkspaceComposerAttachment[] | null) => void;
  /** Puts the message back in the composer unless both hold text; says whether it did. */
  completeRewind: (message: RewoundMessage) => boolean;
}

interface RewindComposerRestoreProviderProps {
  textSource: ComposerTextSource;
  setText: (text: string) => void;
  flushText: () => void;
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
 * or not within `limitMs`, is left out. In a message without words it stops the rewind, which could
 * leave nothing of the message. `leftOut` counts every attachment that cannot come back.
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
    }
  }
  if (images.length < input.images.length && input.text.trim().length === 0) {
    release();
    throw new Error(input.imageError);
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
 * Rewinds without losing the message. A composer holding a draft stops it, before the message is
 * read and again before the rewind, since the rewind cannot be undone and typed text can keep the
 * message out. Only a rewind the daemon refused releases the message. One that got no answer may
 * have gone through, so the composer takes the message then too: a copy of one still in the chat
 * can be cleared, a lost one cannot be written again. Once the rewind is done the message is gone
 * from the chat, so a refresh that fails or hangs after it still leaves the message for the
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
  try {
    await steps.rewind();
  } catch (error) {
    if (rewound && isUnanswered(error)) return { rewound, answered: false };
    rewound?.release();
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

type RewindNotice = `rewind.errors.${
  | "composerTookDraft"
  | "noAnswerTookDraft"
  | "noAnswer"
  | "attachmentsLeftOut"}`;

/** What to tell the user once the composer was offered the message. */
export function rewindNotices(result: {
  answered: boolean;
  restored: boolean;
  leftOut: number;
}): RewindNotice[] {
  if (!result.restored) {
    return [
      result.answered ? "rewind.errors.composerTookDraft" : "rewind.errors.noAnswerTookDraft",
    ];
  }
  const notices: RewindNotice[] = [];
  if (!result.answered) notices.push("rewind.errors.noAnswer");
  if (result.leftOut > 0) notices.push("rewind.errors.attachmentsLeftOut");
  return notices;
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
    // The message is gone from the chat by now, so only typed text keeps its words out, and a
    // message without words always goes back. An attachment the composer finished adding during the
    // rewind stays beside it.
    const hasWords = rewound.text.trim().length > 0;
    const restored = !hasWords || readDraft().text.trim().length === 0;
    if (restored) {
      if (rewound.attachments.length > 0) {
        setAttachments((added) => [...rewound.attachments, ...added]);
      }
      if (hasWords) setText(rewound.text);
    }
    onRewindComplete();
    return restored;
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
