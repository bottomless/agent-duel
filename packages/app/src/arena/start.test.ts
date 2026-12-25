import { describe, expect, it, vi } from "vitest";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { resolveAndStartArenaTurn, startArenaTurn } from "./start";
import {
  answerConfirmDialog,
  registerConfirmDialogHost,
  selectActiveConfirmDialog,
  useConfirmDialogStore,
} from "@/utils/confirm-dialog";

function snapshot(chatId: string): ArenaSnapshot {
  return {
    chat: {
      id: chatId,
      status: "ready",
      canonicalSessionID: "session-a",
      canonicalSHA: "abc123",
      trunk: { worktreeName: "repository", branch: "main" },
    },
    environment: {},
    runs: [],
    history: [],
    events: [],
  };
}

describe("resolveAndStartArenaTurn", () => {
  it("resolves a fresh chat before starting", async () => {
    const resolved = snapshot("fresh-chat");
    const started = snapshot("fresh-chat");
    const client = {
      arenaResolve: vi.fn().mockResolvedValue(resolved),
      arenaStart: vi.fn().mockResolvedValue(started),
    };
    const onResolved = vi.fn();

    await expect(
      resolveAndStartArenaTurn({ client, agentId: "agent-a", prompt: "Build it", onResolved }),
    ).resolves.toBe(started);
    expect(onResolved).toHaveBeenCalledWith(resolved);
    expect(client.arenaStart).toHaveBeenCalledWith("agent-a", "fresh-chat", "Build it", undefined);
  });

  it("starts the turn with the prompt's attachments and paste size", async () => {
    const client = {
      arenaResolve: vi.fn().mockResolvedValue(snapshot("fresh-chat")),
      arenaStart: vi.fn().mockResolvedValue(snapshot("fresh-chat")),
    };
    const options = {
      images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
      pastedChars: 1200,
    };

    await resolveAndStartArenaTurn({
      client,
      agentId: "agent-a",
      prompt: "Match this",
      options,
      onResolved: vi.fn(),
    });

    expect(client.arenaStart).toHaveBeenCalledWith("agent-a", "fresh-chat", "Match this", options);
  });

  it("does not start when the current chat cannot be resolved", async () => {
    const client = {
      arenaResolve: vi.fn().mockRejectedValue(new Error("Mongo unavailable")),
      arenaStart: vi.fn(),
    };

    await expect(
      resolveAndStartArenaTurn({
        client,
        agentId: "agent-a",
        prompt: "Build it",
        onResolved: vi.fn(),
      }),
    ).rejects.toThrow("Mongo unavailable");
    expect(client.arenaStart).not.toHaveBeenCalled();
  });
});

it.each([
  ["arena_git_check_failed", "Error"],
  ["arena_git_corruption", "Damaged Git repository"],
  ["arena_low_disk_space", "Low disk space"],
  ["arena_low_memory", "Low memory"],
])(
  "shows %s in a dismissible dialog and preserves the refusal for draft recovery",
  async (code, title) => {
    const unregister = registerConfirmDialogHost();
    const message = "The project drive needs at least 512 MiB free to start a battle.";
    const error = Object.assign(new Error("transport details"), {
      code,
      userMessage: message,
    });
    try {
      const start = startArenaTurn(
        { arenaStart: vi.fn().mockRejectedValue(error) },
        "agent",
        "chat",
        "prompt",
      );
      await Promise.resolve();
      const dialog = selectActiveConfirmDialog(useConfirmDialogStore.getState());
      expect(dialog).toMatchObject({
        title,
        message,
        confirmLabel: "Dismiss",
        cancelLabel: null,
      });
      answerConfirmDialog(dialog!.id, true);
      await expect(start).rejects.toBe(error);
    } finally {
      unregister();
    }
  },
);
