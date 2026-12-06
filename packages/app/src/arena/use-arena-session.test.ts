import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ArenaSnapshotSchema, type ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { arenaSessionQueryKey, replaceArenaSessionSnapshot } from "./use-arena-session";

describe("replaceArenaSessionSnapshot", () => {
  it("prevents an older poll from restoring the vote UI after resolution", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = arenaSessionQueryKey("server-1", "agent-1");
    const staleSnapshot = { chat: { status: "battle_active" } } as ArenaSnapshot;
    const resolvedSnapshot = { chat: { status: "ready" } } as ArenaSnapshot;
    let resolvePoll!: (snapshot: ArenaSnapshot) => void;
    const poll = queryClient
      .fetchQuery({
        queryKey,
        queryFn: () =>
          new Promise<ArenaSnapshot>((resolve) => {
            resolvePoll = resolve;
          }),
      })
      .catch(() => undefined);

    await Promise.resolve();
    await replaceArenaSessionSnapshot({
      queryClient,
      serverId: "server-1",
      agentId: "agent-1",
      snapshot: resolvedSnapshot,
    });
    resolvePoll(staleSnapshot);
    await poll;

    expect(queryClient.getQueryData(queryKey)).toBe(resolvedSnapshot);
  });

  it("publishes the vote acknowledgement before polling cancellation settles", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = arenaSessionQueryKey("server-1", "agent-1");
    const acknowledged = { chat: { status: "battle_active" } } as ArenaSnapshot;
    const cancellation = Promise.withResolvers<void>();
    vi.spyOn(queryClient, "cancelQueries").mockReturnValue(cancellation.promise);

    const replacement = replaceArenaSessionSnapshot({
      queryClient,
      serverId: "server-1",
      agentId: "agent-1",
      snapshot: acknowledged,
    });

    expect(queryClient.getQueryData(queryKey)).toBe(acknowledged);
    cancellation.resolve();
    await replacement;
    expect(queryClient.getQueryData(queryKey)).toBe(acknowledged);
  });

  it("keeps the panes' unchanged parts and writes the answer once", async () => {
    // The stream query turns structural sharing off (use-arena-stream.ts).
    const queryClient = new QueryClient({
      defaultOptions: { queries: { structuralSharing: false } },
    });
    const queryKey = arenaSessionQueryKey("server-1", "agent-1");
    const shown = battle(300);
    queryClient.setQueryData(queryKey, shown);
    const answer: ArenaSnapshot = JSON.parse(JSON.stringify(shown));
    answer.chat.status = "ready";
    const done = { id: "p4", messageID: "m4", sessionID: "a", type: "text", text: "done" };
    answer.runs[0].parts = { ...answer.runs[0].parts, m4: [done] };
    let writes = 0;
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success") writes++;
    });

    await replaceArenaSessionSnapshot({
      queryClient,
      serverId: "server-1",
      agentId: "agent-1",
      snapshot: answer,
    });

    const written = queryClient.getQueryData<ArenaSnapshot>(queryKey);
    expect(written).toStrictEqual(answer);
    const kept = new Set(shown.runs.flatMap((run) => Object.values(run.parts ?? {}).flat()));
    const parts = (written?.runs ?? []).flatMap((run) => Object.values(run.parts ?? {}).flat());
    expect(parts.filter((part) => !kept.has(part))).toHaveLength(1);
    expect(written?.runs[1]).toBe(shown.runs[1]);
    expect(writes).toBe(1);
  });

  it("keeps the panes' threads when the answer carries only the controls", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { structuralSharing: false } },
    });
    const queryKey = arenaSessionQueryKey("server-1", "agent-1");
    const shown = battle(300);
    queryClient.setQueryData(queryKey, shown);
    // The engine answers an action without the threads; the resubscribe after it brings them.
    const answer: ArenaSnapshot = JSON.parse(JSON.stringify(shown));
    answer.chat.status = "ready";
    for (const run of answer.runs) {
      delete run.messages;
      delete run.parts;
    }
    answer.runs[0].runState = "stopped";

    await replaceArenaSessionSnapshot({
      queryClient,
      serverId: "server-1",
      agentId: "agent-1",
      snapshot: answer,
    });

    const written = queryClient.getQueryData<ArenaSnapshot>(queryKey);
    expect(written?.chat.status).toBe("ready");
    expect(written?.runs[0].runState).toBe("stopped");
    expect(written?.runs[0].messages).toBe(shown.runs[0].messages);
    expect(written?.runs[0].parts).toBe(shown.runs[0].parts);
    expect(written?.runs[1]).toBe(shown.runs[1]);
  });
});

function battle(steps: number): ArenaSnapshot {
  return ArenaSnapshotSchema.parse({
    chat: {
      id: "chat",
      status: "battle_active",
      canonicalSessionID: "s",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    history: [],
    events: [],
    runs: ["a", "b"].map((side) => ({
      id: side,
      side,
      sessionID: side,
      descendantSessionIDs: [],
      worktree: "/tmp/" + side,
      worktreeName: side,
      worktreeActive: true,
      runState: "complete",
      durationMs: null,
      selectable: true,
      applicable: true,
      canRetry: false,
      messages: Array.from({ length: steps }, (_, step) => ({ id: `m${step}`, sessionID: side })),
      parts: Object.fromEntries(
        Array.from({ length: steps }, (_, step) => [
          `m${step}`,
          [{ id: `p${step}`, messageID: `m${step}`, sessionID: side, type: "text", text: "ok" }],
        ]),
      ),
    })),
  });
}
