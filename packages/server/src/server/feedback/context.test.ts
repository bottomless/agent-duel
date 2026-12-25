import { describe, expect, it } from "vitest";
import {
  feedbackContextSchema,
  feedbackContextStreamTimelineSchema,
} from "@getpaseo/protocol/feedback/schemas";
import type { AgentTimelineRow } from "../agent/agent-timeline-store-types.js";
import { limitAgentTimelineItemContent } from "../agent/agent-timeline-content.js";
import { createFeedbackContextCapture } from "./context.js";
import { prepareFeedbackContextStream } from "./stream.js";

const feedback = {
  id: "9d5b3081-70b8-4d51-82d4-5d76035ea62f",
  source: "chat" as const,
  rating: "great" as const,
  battleId: "battle-1",
  agentId: "agent-1",
  workspaceId: "workspace-1",
};

function agent(workspaceId: string) {
  return {
    id: "agent-1",
    workspaceId,
    provider: "opencode" as const,
    cwd: "/repo",
    persistence: { sessionId: "session-1" },
  };
}

const userMessage = {
  seq: 1,
  timestamp: "2026-09-22T09:58:00.000Z",
  item: { type: "user_message" as const, text: "bug" },
};

const notGit = {
  getSnapshot: async () => ({
    git: {
      isGit: false,
      repoRoot: null,
      mainRepoRoot: null,
      currentBranch: null,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      isDirty: null,
      baseRef: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      diffStat: null,
    },
  }),
};

describe("feedback context", () => {
  it("uploads cut output with its size marker, without changing retained content or the capture source", async () => {
    const output = "x".repeat(5_000_024);
    const rows: AgentTimelineRow[] = [
      {
        ...userMessage,
        providerMessageId: "message-1",
        item: limitAgentTimelineItemContent({
          type: "tool_call",
          callId: "large-shell",
          name: "Bash",
          status: "failed",
          detail: { type: "shell", command: "echo large", output },
          error: { content: output, exitCode: 1 },
          metadata: { existing: "kept" },
        }),
      },
      {
        ...userMessage,
        seq: 2,
        item: limitAgentTimelineItemContent({
          type: "tool_call",
          callId: "large-text",
          name: "terminal",
          status: "completed",
          detail: { type: "plain_text", text: output },
          error: null,
        }),
      },
      { ...userMessage, seq: 3 },
    ];
    const beforeCapture = JSON.stringify(rows);
    const capture = createFeedbackContextCapture({
      agents: { getAgent: () => agent("workspace-1"), getTimelineRows: async () => rows },
      storage: { get: async () => ({ workspaceId: "workspace-1" }) },
      loadAgent: async () => agent("workspace-1"),
      git: notGit,
    });

    const context = feedbackContextSchema.parse(await capture.capture(feedback));
    const prepared = prepareFeedbackContextStream({ feedbackId: feedback.id, attempt: 1, context });
    const uploadedRows = prepared.chunks.slice(1).map((chunk) => {
      const line: unknown = JSON.parse(new TextDecoder().decode(chunk));
      return feedbackContextStreamTimelineSchema.parse(line).row;
    });

    expect(uploadedRows).toEqual(rows);
    // The daemon cuts long fields where it stores them and ends each with the size it removed, so
    // a feedback reader can tell output is missing.
    const cutMarker = expect.stringMatching(/^x+…\[truncated \d+(\.\d)? (KB|MB)\]$/);
    expect(uploadedRows[0].item).toMatchObject({
      detail: { output: cutMarker },
      error: { content: cutMarker, exitCode: 1 },
      metadata: { existing: "kept" },
    });
    expect(uploadedRows[1].item).toMatchObject({ detail: { text: cutMarker } });
    expect(uploadedRows[2]).toEqual({ ...userMessage, seq: 3 });
    expect(JSON.stringify(rows)).toBe(beforeCapture);
    expect(prepared.transfer).toMatchObject({
      originalTimelineItems: 3,
      includedTimelineItems: 3,
      truncated: false,
    });
  });

  it("uploads a message's images within the row budget, since the upload carries them inline", async () => {
    const rows: AgentTimelineRow[] = [
      {
        ...userMessage,
        item: limitAgentTimelineItemContent({
          type: "user_message",
          text: "bug",
          messageId: "message-1",
          images: [{ mimeType: "image/png", data: "A".repeat(1024 * 1024) }],
        }),
      },
    ];
    const capture = createFeedbackContextCapture({
      agents: { getAgent: () => agent("workspace-1"), getTimelineRows: async () => rows },
      storage: { get: async () => ({ workspaceId: "workspace-1" }) },
      loadAgent: async () => agent("workspace-1"),
      git: notGit,
    });

    const context = await capture.capture(feedback);
    expect(context.timeline).toEqual([
      { ...userMessage, item: { type: "user_message", text: "bug", messageId: "message-1" } },
    ]);
  });

  it("leaves out what only a rewind needs of an attachment", async () => {
    const upload = {
      id: "upload_1",
      path: "/home/user/uploads/upload_1/notes.txt",
      mimeType: "text/plain",
      size: 5,
    };
    const issue = { label: "#12 Crash", kind: "text" as const };
    // The image fits the row only once the files' places and the text are out of it.
    const images = [{ mimeType: "image/png", data: "A".repeat(260_000) }];
    const file = { label: "notes.txt", kind: "file" as const };
    const item = {
      ...userMessage.item,
      images,
      labeledAttachments: [
        ...Array.from({ length: 20 }, () => ({ ...file, upload })),
        { ...issue, text: "It crashes" },
      ],
    };
    const context = await createFeedbackContextCapture({
      agents: {
        getAgent: () => agent("workspace-1"),
        getTimelineRows: async () => [{ ...userMessage, item }],
      },
      storage: { get: async () => null },
      loadAgent: async () => agent("workspace-1"),
      git: notGit,
    }).capture(feedback);

    expect(context.timeline[0]?.item).toEqual({
      ...userMessage.item,
      images,
      labeledAttachments: [...Array.from({ length: 20 }, () => file), issue],
    });
  });

  it("captures the canonical timeline and a fresh git status", async () => {
    const capture = createFeedbackContextCapture({
      agents: {
        getAgent: () => ({
          id: "agent-1",
          workspaceId: "workspace-1",
          provider: "codex",
          cwd: "/repo",
          persistence: { sessionId: "session-1" },
        }),
        getTimelineRows: async () => [
          {
            seq: 4,
            timestamp: "2026-09-22T09:59:00.000Z",
            item: {
              type: "tool_call",
              callId: "call-1",
              name: "Shell",
              status: "completed",
              error: null,
              detail: { type: "shell", command: "npm test", output: "passed", exitCode: 0 },
            },
          },
        ],
      },
      storage: { get: async () => ({ workspaceId: "workspace-1" }) },
      loadAgent: async () => {
        throw new Error("The agent is already loaded");
      },
      git: {
        getSnapshot: async () => ({
          git: {
            isGit: true,
            repoRoot: "/repo",
            mainRepoRoot: "/repo",
            currentBranch: "main",
            remoteUrl: null,
            isPaseoOwnedWorktree: false,
            isDirty: true,
            baseRef: "main",
            aheadBehind: { ahead: 1, behind: 0 },
            upstreamRef: "refs/remotes/origin/main",
            aheadOfOrigin: 1,
            behindOfOrigin: 0,
            hasRemote: true,
            diffStat: { additions: 3, deletions: 1 },
          },
        }),
      },
      readGitStatus: async () => "## main...origin/main [ahead 1]\n M src/app.ts",
      now: () => new Date("2026-09-22T10:00:00.000Z"),
    });

    await expect(capture.capture(feedback)).resolves.toEqual({
      version: 1,
      capturedAt: "2026-09-22T10:00:00.000Z",
      agent: { id: "agent-1", provider: "codex", sessionId: "session-1" },
      timeline: [
        {
          seq: 4,
          timestamp: "2026-09-22T09:59:00.000Z",
          item: {
            type: "tool_call",
            callId: "call-1",
            name: "Shell",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "npm test", output: "passed", exitCode: 0 },
          },
        },
      ],
      git: {
        kind: "git",
        branch: "main",
        baseRef: "main",
        upstreamRef: "refs/remotes/origin/main",
        isDirty: true,
        aheadBehind: { ahead: 1, behind: 0 },
        diffStat: { additions: 3, deletions: 1 },
        status: "## main...origin/main [ahead 1]\n M src/app.ts",
      },
    });
  });

  it("loads an agent the daemon does not hold, such as one archived since the battle", async () => {
    const loaded: string[] = [];
    let live: ReturnType<typeof agent> | null = null;
    const capture = createFeedbackContextCapture({
      agents: {
        getAgent: () => live,
        getTimelineRows: async () => (live ? [userMessage] : []),
      },
      storage: { get: async () => ({ workspaceId: "workspace-1" }) },
      loadAgent: async (id) => {
        loaded.push(id);
        live = agent("workspace-1");
        return live;
      },
      git: notGit,
      now: () => new Date("2026-09-22T10:00:00.000Z"),
    });

    const context = await capture.capture(feedback);

    expect(loaded).toEqual(["agent-1"]);
    expect(context.timeline).toEqual([userMessage]);
    expect(context.git).toEqual({ kind: "not_git" });
  });

  it("accepts the workspace an unarchive moved the agent to", async () => {
    const capture = createFeedbackContextCapture({
      agents: { getAgent: () => agent("workspace-2"), getTimelineRows: async () => [userMessage] },
      storage: { get: async () => ({ workspaceId: "workspace-1" }) },
      loadAgent: async () => {
        throw new Error("The agent is already loaded");
      },
      git: notGit,
    });

    await expect(capture.capture(feedback)).resolves.toMatchObject({ timeline: [userMessage] });
  });

  it("refuses to capture a different workspace", async () => {
    const capture = createFeedbackContextCapture({
      agents: { getAgent: () => agent("workspace-2"), getTimelineRows: async () => [] },
      storage: { get: async () => ({ workspaceId: "workspace-2" }) },
      loadAgent: async () => agent("workspace-2"),
      git: notGit,
    });

    await expect(capture.capture(feedback)).rejects.toThrow(
      "Feedback agent belongs to another workspace",
    );
  });

  it("says when the agent does not exist", async () => {
    const capture = createFeedbackContextCapture({
      agents: { getAgent: () => null, getTimelineRows: async () => [] },
      storage: { get: async () => null },
      loadAgent: async () => agent("workspace-1"),
      git: notGit,
    });

    await expect(capture.capture(feedback)).rejects.toThrow("Feedback agent was not found");
  });

  it("says why an agent could not be loaded", async () => {
    const capture = createFeedbackContextCapture({
      agents: { getAgent: () => null, getTimelineRows: async () => [] },
      storage: { get: async () => ({ workspaceId: "workspace-1" }) },
      loadAgent: async () => {
        throw new Error("OpenCode session is gone");
      },
      git: notGit,
    });

    await expect(capture.capture(feedback)).rejects.toThrow(
      "Feedback agent could not be loaded: OpenCode session is gone",
    );
  });
});
