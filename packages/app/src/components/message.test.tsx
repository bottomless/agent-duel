/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";

vi.stubGlobal("React", React);

const menu = vi.hoisted(() => ({ text: null as string | null }));
vi.mock("@/components/rewind/use-rewind-agent-mutation", () => ({
  useRewindAgentMutation: () => ({ rewindAgent: vi.fn(), isPending: false }),
}));
vi.mock("@/components/rewind/rewind-menu", () => ({
  RewindMenu: ({ rewoundText }: { rewoundText: string }) => {
    menu.text = rewoundText;
    return null;
  },
}));

import { UserMessage } from "./message";

afterEach(() => {
  cleanup();
  menu.text = null;
});

const file = {
  type: "uploaded_file" as const,
  id: "upload_1",
  fileName: "notes.txt",
  mimeType: "text/plain",
  size: 5,
  path: "/uploads/upload_1/notes.txt",
};

describe("UserMessage", () => {
  it("offers rewind, but no copy, on a message that is only an attachment", () => {
    const props = {
      messageId: "message",
      timestamp: 0,
      capabilities: { supportsRewindBoth: true } as AgentCapabilityFlags,
      attachments: [file],
    };
    const { rerender } = render(<UserMessage {...props} message="" />);
    expect(menu.text).toBe("");
    expect(screen.queryByLabelText("Copy message")).toBeNull();

    rerender(<UserMessage {...props} message="Read it" />);
    expect(screen.getByLabelText("Copy message")).toBeTruthy();
  });

  it("offers no rewind on a message without words that the composer can't take back whole", () => {
    const review = {
      type: "text" as const,
      mimeType: "text/plain" as const,
      title: "Review",
      text: "",
    };
    const props = {
      messageId: "message",
      timestamp: 0,
      capabilities: { supportsRewindBoth: true } as AgentCapabilityFlags,
      message: "",
    };
    const only = [review];
    const { rerender } = render(<UserMessage {...props} attachments={only} />);
    expect(menu.text).toBeNull();

    const beside = [file, review];
    rerender(<UserMessage {...props} attachments={beside} />);
    expect(menu.text).toBeNull();

    // History had no room for the second image's bytes.
    const kept = { id: "1", mimeType: "image/png", storageKey: "1", createdAt: 0, byteSize: 9 };
    const images = [
      { ...kept, storageType: "daemon-history" as const },
      { ...kept, id: "2", storageType: "daemon-history" as const, byteSize: 0 },
    ];
    rerender(<UserMessage {...props} images={images} />);
    expect(menu.text).toBeNull();
    rerender(<UserMessage {...props} images={images.slice(0, 1)} />);
    expect(menu.text).toBe("");
  });
});
