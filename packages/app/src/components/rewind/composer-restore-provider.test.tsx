/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import React, { type ReactNode } from "react";
import { describe, expect, test } from "vitest";
import type { WorkspaceComposerAttachment } from "@/attachments/types";
import { RewindComposerRestoreProvider, useRewindComposerRestore } from "./composer-restore";

const pullRequestComment: WorkspaceComposerAttachment = {
  kind: "github.pull_request_comment",
  id: "comment-1",
  title: "Comment",
  text: "Please check this.",
};

const textSource = { getSnapshot: () => "", subscribe: () => () => undefined };
const noop = () => undefined;
const attachments: never[] = [];

function wrapper({ children }: { children: ReactNode }) {
  return (
    <RewindComposerRestoreProvider
      textSource={textSource}
      setText={noop}
      flushText={noop}
      attachments={attachments}
      setAttachments={noop}
      onRewindComplete={noop}
    >
      {children}
    </RewindComposerRestoreProvider>
  );
}

describe("RewindComposerRestoreProvider", () => {
  test("counts the workspace attachments the composer shows, not one it has hidden", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper });
    act(() => result.current?.showWorkspaceAttachments([pullRequestComment]));
    expect(result.current?.hasDraft()).toBe(true);
    act(() => result.current?.showWorkspaceAttachments([]));
    expect(result.current?.hasDraft()).toBe(false);
  });

  test("counts no workspace attachment while no composer is on screen", () => {
    const { result } = renderHook(() => useRewindComposerRestore(), { wrapper });
    expect(result.current?.hasDraft()).toBe(false);
    act(() => result.current?.showWorkspaceAttachments([pullRequestComment]));
    act(() => result.current?.showWorkspaceAttachments(null));
    expect(result.current?.hasDraft()).toBe(false);
  });
});
