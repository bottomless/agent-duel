/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import React, { useState, type ReactNode } from "react";
import { beforeEach, describe, expect, test } from "vitest";
import type { UserComposerAttachment, WorkspaceComposerAttachment } from "@/attachments/types";
import { RewindComposerRestoreProvider, useRewindComposerRestore } from "./composer-restore";

const pullRequestComment: WorkspaceComposerAttachment = {
  kind: "github.pull_request_comment",
  id: "comment-1",
  title: "Comment",
  text: "Please check this.",
};

function uploadedFile(id: string): UserComposerAttachment {
  return {
    kind: "file",
    attachment: {
      type: "uploaded_file",
      id,
      fileName: `${id}.txt`,
      mimeType: "text/plain",
      size: 5,
      path: `/uploads/${id}/${id}.txt`,
    },
  };
}

let text = "";
let attachments: UserComposerAttachment[] = [];
let setAttachments: React.Dispatch<React.SetStateAction<UserComposerAttachment[]>>;
const textSource = { getSnapshot: () => text, subscribe: () => () => undefined };
const setText = (next: string) => {
  text = next;
};
const noop = () => undefined;
const addFile = (id: string) => setAttachments((current) => [...current, uploadedFile(id)]);

function Wrapper({ children }: { children: ReactNode }) {
  [attachments, setAttachments] = useState<UserComposerAttachment[]>([]);
  return (
    <RewindComposerRestoreProvider
      textSource={textSource}
      setText={setText}
      flushText={noop}
      attachments={attachments}
      setAttachments={setAttachments}
      onRewindComplete={noop}
    >
      {children}
    </RewindComposerRestoreProvider>
  );
}

beforeEach(() => {
  text = "";
});

describe("RewindComposerRestoreProvider", () => {
  test("counts the workspace attachments the composer shows, not one it has hidden", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    act(() => result.current?.showWorkspaceAttachments([pullRequestComment]));
    expect(result.current?.hasDraft()).toBe(true);
    act(() => result.current?.showWorkspaceAttachments([]));
    expect(result.current?.hasDraft()).toBe(false);
  });

  test("counts no workspace attachment while no composer is on screen", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    expect(result.current?.hasDraft()).toBe(false);
    act(() => result.current?.showWorkspaceAttachments([pullRequestComment]));
    act(() => result.current?.showWorkspaceAttachments(null));
    expect(result.current?.hasDraft()).toBe(false);
  });

  const rewound = { text: "message before rewind", attachments: [uploadedFile("rewound")] };

  test("puts the message back in an empty composer", () => {
    text = " \n";
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    let restored: boolean | undefined;
    act(() => {
      restored = result.current?.completeRewind(rewound);
    });
    expect({ restored, text, attachments }).toEqual({ restored: true, ...rewound });
  });

  test("puts the message back beside what the composer finished adding during the rewind", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    act(() => addFile("first"));
    let restored: boolean | undefined;
    act(() => {
      result.current?.showWorkspaceAttachments([pullRequestComment]);
      // Added since the last render.
      addFile("second");
      restored = result.current?.completeRewind(rewound);
    });
    expect({ restored, text, attachments }).toEqual({
      restored: true,
      text: rewound.text,
      attachments: [uploadedFile("rewound"), uploadedFile("first"), uploadedFile("second")],
    });
  });

  test("leaves text typed during the rewind alone", () => {
    text = "keep this draft";
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    let restored: boolean | undefined;
    act(() => {
      restored = result.current?.completeRewind(rewound);
    });
    expect({ restored, text, attachments }).toEqual({
      restored: false,
      text: "keep this draft",
      attachments: [],
    });
  });

  test("puts a message without words back beside text typed during the rewind", () => {
    text = "keep this draft";
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    let restored: boolean | undefined;
    act(() => {
      restored = result.current?.completeRewind({ ...rewound, text: " " });
    });
    expect({ restored, text, attachments }).toEqual({
      restored: true,
      text: "keep this draft",
      attachments: rewound.attachments,
    });
  });
});
