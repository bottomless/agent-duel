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

function pullRequest(number: number): UserComposerAttachment {
  return {
    kind: "forge_change_request",
    item: {
      kind: "change_request",
      forge: "github",
      number,
      title: "Fix",
      url: `https://github.com/acme/app/pull/${number}`,
      state: "OPEN",
      body: null,
      labels: [],
      baseRefName: null,
      headRefName: null,
    },
  };
}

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
let sending = false;
const isSending = () => sending;
const add = (attachment: UserComposerAttachment) =>
  setAttachments((current) => [...current, attachment]);
const addFile = (id: string) => add(uploadedFile(id));

function Wrapper({ children }: { children: ReactNode }) {
  [attachments, setAttachments] = useState<UserComposerAttachment[]>([]);
  return (
    <RewindComposerRestoreProvider
      textSource={textSource}
      setText={setText}
      flushText={noop}
      isSending={isSending}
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
  sending = false;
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

  test("counts a message still being sent, which clears the composer once it is", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    sending = true;
    expect(result.current?.hasDraft()).toBe(true);
    sending = false;
    expect(result.current?.hasDraft()).toBe(false);
  });

  const rewound = { text: "message before rewind", attachments: [uploadedFile("rewound")] };

  test("puts the message in an empty composer, and takes it out again", () => {
    text = " \n";
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    let takeBack = () => {};
    act(() => {
      takeBack = result.current!.restore(rewound);
    });
    expect({ text, attachments }).toEqual(rewound);
    act(() => takeBack());
    expect({ text, attachments }).toEqual({ text: "", attachments: [] });
  });

  test("takes the message out, not what the composer added meanwhile", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    let takeBack = () => {};
    act(() => {
      // Added since the last render.
      addFile("first");
      takeBack = result.current!.restore(rewound);
      addFile("second");
    });
    const added = [uploadedFile("first"), uploadedFile("second")];
    expect({ text, attachments }).toEqual({
      text: rewound.text,
      attachments: [...rewound.attachments, ...added],
    });
    act(() => takeBack());
    expect({ text, attachments }).toEqual({ text: "", attachments: added });
  });

  test("takes out the pull request the message links to, not one picked meanwhile", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    let takeBack = () => {};
    const linking = { text: "see https://github.com/acme/app/pull/7", attachments: [] };
    act(() => {
      takeBack = result.current!.restore(linking);
    });
    act(() => add(pullRequest(7)));
    act(() => add(pullRequest(12)));
    act(() => takeBack());
    expect({ text, attachments }).toEqual({ text: "", attachments: [pullRequest(12)] });
  });

  test("leaves the message in once words were typed after it", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper: Wrapper });
    let takeBack = () => {};
    act(() => {
      takeBack = result.current!.restore(rewound);
    });
    text += " and more";
    act(() => takeBack());
    expect({ text, attachments }).toEqual({ ...rewound, text: `${rewound.text} and more` });
  });
});
