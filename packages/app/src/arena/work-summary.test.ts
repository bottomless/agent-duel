import { describe, expect, it } from "vitest";
import {
  arenaPartIsWork,
  arenaRunIsAwaitingResponse,
  arenaRunIsResponding,
  presentArenaWork,
  arenaWorkSummaryLabel,
  projectArenaActivityRows,
  projectArenaActivitySegments,
  summarizeArenaWork,
  type ArenaActivitySegment,
  type ArenaWorkSummary,
} from "./work-summary";

describe("presentArenaWork", () => {
  it.each(["running", "completed"])(
    "shows the latest %s shell even while an older task is unfinished",
    (status) => {
      const task = {
        type: "tool",
        tool: "task",
        state: { status: "running", input: { description: "Explore vote storage" } },
      };
      const shell = {
        type: "tool",
        tool: "bash",
        state: { status, input: { command: "ls docs" } },
      };

      expect(
        presentArenaWork({
          parts: [task, shell],
          runState: "pending",
          isLatest: true,
          awaitingResponse: false,
        }),
      ).toMatchObject({
        kind: "tool",
        label: "Shell",
        secondaryLabel: "ls docs",
        active: status === "running",
      });
    },
  );

  it("names an uploaded file and what a command does with it", () => {
    const command = `python3 - <<'PY'
import json
p='/home/user/.paseo/uploads/upload_00000000-0000-4000-8000-000000000000/data.json'
d=json.load(open(p))
print('COUNT',len(d))
PY`;
    const shell = {
      type: "tool",
      tool: "shell",
      state: { status: "completed", input: { command } },
    };

    expect(
      presentArenaWork({
        parts: [shell],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
      }),
    ).toMatchObject({
      kind: "tool",
      label: "Shell",
      secondaryLabel: "data.json · print('COUNT',len(d))",
    });
  });

  it("names a settled step's single tool instead of counting it as a group", () => {
    const step = {
      parts: [
        { type: "reasoning", text: "Plan the read", time: { start: 1, end: 2 } },
        toolPart("read", { filePath: "index.html" }),
      ],
      runState: "complete" as const,
      isLatest: false,
      awaitingResponse: false,
    };
    expect(presentArenaWork(step)).toMatchObject({
      kind: "tool",
      label: "Read",
      secondaryLabel: "index.html",
      active: false,
    });
    expect(
      presentArenaWork({
        ...step,
        parts: [...step.parts, toolPart("read", { filePath: "style.css" })],
      }),
    ).toMatchObject({ kind: "summary", label: "Read 2 files" });
  });

  it("does not promote earlier unfinished reasoning over the latest tool", () => {
    expect(
      presentArenaWork({
        parts: [
          { type: "reasoning", text: "Inspecting the result", time: { start: 1 } },
          toolPart("read", { filePath: "app.ts" }),
        ],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
      }),
    ).toMatchObject({ kind: "tool", label: "Read", secondaryLabel: "app.ts", active: false });
  });

  it("shows thinking during the next empty assistant message instead of a finished tool", () => {
    const run = {
      runState: "pending" as const,
      messages: [
        { id: "previous", role: "assistant", time: { completed: 2 } },
        { id: "next", role: "assistant", time: { created: 3 } },
      ],
      parts: { next: [{ type: "step-start" }] },
    };
    const awaitingResponse = arenaRunIsAwaitingResponse(run);
    expect(awaitingResponse).toBe(true);
    expect(
      presentArenaWork({
        parts: [toolPart("read", { filePath: "app.ts" })],
        runState: run.runState,
        isLatest: true,
        awaitingResponse,
      }),
    ).toEqual({ kind: "reasoning", label: "Thinking…", active: true });
    expect(
      presentArenaWork({ parts: [], runState: run.runState, isLatest: true, awaitingResponse }),
    ).toEqual({ kind: "reasoning", label: "Thinking…", active: true });
    expect(
      presentArenaWork({
        parts: [{ type: "tool", tool: "task", state: { status: "running" } }],
        runState: run.runState,
        isLatest: true,
        awaitingResponse,
      }),
    ).toEqual({ kind: "reasoning", label: "Thinking…", active: true });
  });

  it("keeps historical summaries still even when an old part has no completion timestamp", () => {
    expect(
      presentArenaWork({
        parts: [{ type: "reasoning", text: "Old reasoning" }],
        runState: "pending",
        isLatest: false,
        awaitingResponse: true,
      }),
    ).toEqual({ kind: "summary", label: "Reasoned", active: false });
  });

  it("shows the latest tool until newer content moves its block into history", () => {
    const input = { command: "npm run typecheck" };
    const running = { type: "tool", tool: "bash", state: { status: "running", input } };
    const completed = {
      ...running,
      state: { status: "completed", input, output: "Passed" },
    };
    const before = toolPart("read", { filePath: "README.md" });

    expect(
      presentArenaWork({
        parts: [before, running],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
      }),
    ).toMatchObject({
      kind: "tool",
      label: "Shell",
      secondaryLabel: "npm run typecheck",
      active: true,
      failed: false,
    });
    expect(
      presentArenaWork({
        parts: [before, completed],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
      }),
    ).toMatchObject({
      kind: "tool",
      label: "Shell",
      secondaryLabel: "npm run typecheck",
      active: false,
      failed: false,
    });
    expect(
      presentArenaWork({
        parts: [before, completed],
        runState: "pending",
        isLatest: false,
        awaitingResponse: false,
      }),
    ).toEqual({
      kind: "summary",
      label: "Read 1 file · Ran 1 command",
      active: false,
    });
  });

  it("updates the current row to the next tool without aggregating the newest block", () => {
    expect(
      presentArenaWork({
        parts: [
          toolPart("bash", { command: "git status" }),
          toolPart("read", { filePath: "src/app.ts" }),
        ],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
      }),
    ).toMatchObject({
      kind: "tool",
      label: "Read",
      secondaryLabel: "src/app.ts",
      active: false,
    });
  });

  it("shows current reasoning until a newer block arrives", () => {
    const thinking = { type: "reasoning", text: "Checking", time: { start: 1 } };
    const finished = { ...thinking, time: { start: 1, end: 2 } };
    expect(
      presentArenaWork({
        parts: [thinking],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
      }),
    ).toEqual({
      kind: "reasoning",
      label: "Reasoning…",
      active: true,
    });
    expect(
      presentArenaWork({
        parts: [finished],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
      }),
    ).toEqual({
      kind: "reasoning",
      label: "Reasoned",
      active: false,
    });
    expect(
      presentArenaWork({
        parts: [finished],
        runState: "pending",
        isLatest: false,
        awaitingResponse: false,
      }),
    ).toEqual({
      kind: "summary",
      label: "Reasoned",
      active: false,
    });
  });

  it.each(["complete", "stopped", "error", "interrupted"] as const)(
    "keeps the newest tool visible without ongoing progress when the run is %s",
    (runState) => {
      expect(
        presentArenaWork({
          parts: [
            {
              type: "tool",
              tool: "bash",
              state: { status: "running", input: { command: "npm run lint" } },
            },
          ],
          runState: runState,
          isLatest: true,
          awaitingResponse: false,
        }),
      ).toMatchObject({
        kind: "tool",
        label: "Shell",
        secondaryLabel: "npm run lint",
        active: false,
        failed: false,
      });
    },
  );

  it("animates Responding while a reply streams after finished reasoning", () => {
    const reasoning = { type: "reasoning", text: "Ready to report", time: { start: 1, end: 2 } };
    expect(
      presentArenaWork({
        parts: [reasoning],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
        responding: true,
      }),
    ).toEqual({ kind: "reasoning", label: "Responding…", active: true });
    expect(
      presentArenaWork({
        parts: [reasoning],
        runState: "stopped",
        isLatest: true,
        awaitingResponse: false,
        responding: true,
      }),
    ).toEqual({ kind: "reasoning", label: "Reasoned", active: false });
  });

  it("shows paths inside the contestant worktree relative to it", () => {
    const worktree = "/repo/.agent-duel/worktrees/turn/generation-1-a";
    expect(
      presentArenaWork({
        parts: [toolPart("write", { filePath: `${worktree}/test/dates.test.js` })],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
        cwd: worktree,
      }),
    ).toMatchObject({ kind: "tool", secondaryLabel: "test/dates.test.js" });
  });

  it("shows an uploaded file by its name", () => {
    const worktree = "/repo/.agent-duel/worktrees/turn/generation-1-a";
    const upload =
      "/home/user/.paseo/uploads/upload_00000000-0000-4000-8000-000000000000/data.json";
    expect(
      presentArenaWork({
        parts: [toolPart("read", { path: upload })],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
        cwd: worktree,
      }),
    ).toMatchObject({ kind: "tool", label: "Read", secondaryLabel: "data.json" });
  });

  it("shows a command's worktree paths relative to the worktree", () => {
    const worktree = "/repo/.agent-duel/worktrees/turn/generation-1-a";
    expect(
      presentArenaWork({
        parts: [toolPart("shell", { command: `cd ${worktree} && ls ${worktree}/src` })],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
        cwd: worktree,
      }),
    ).toMatchObject({ kind: "tool", label: "Shell", secondaryLabel: "ls src" });
  });

  it("names the project for a read of the worktree root", () => {
    const worktree = "/repo/.agent-duel/worktrees/turn/generation-1-a";
    expect(
      presentArenaWork({
        parts: [toolPart("read", { path: worktree })],
        runState: "pending",
        isLatest: true,
        awaitingResponse: false,
        cwd: worktree,
      }),
    ).toMatchObject({ kind: "tool", label: "Read", secondaryLabel: "repo" });
  });
});

describe("arenaRunIsResponding", () => {
  const message = { id: "latest", role: "assistant", time: { created: 1 } };
  const reasoning = { type: "reasoning", text: "Ready", time: { start: 1, end: 2 } };

  it("holds while the newest part is unfinished reply text", () => {
    expect(
      arenaRunIsResponding({
        runState: "pending",
        messages: [message],
        parts: { latest: [reasoning, { type: "text", text: "Found", time: { start: 2 } }] },
      }),
    ).toBe(true);
  });

  it("stops once the text ends, a tool follows, the message finishes or the run ends", () => {
    const streaming = { type: "text", text: "Found", time: { start: 2 } };
    const cases = [
      {
        runState: "pending" as const,
        messages: [message],
        parts: { latest: [{ ...streaming, time: { start: 2, end: 3 } }] },
      },
      {
        runState: "pending" as const,
        messages: [message],
        parts: { latest: [streaming, toolPart("read", { filePath: "app.ts" })] },
      },
      {
        runState: "pending" as const,
        messages: [{ ...message, time: { created: 1, completed: 4 } }],
        parts: { latest: [streaming] },
      },
      { runState: "stopped" as const, messages: [message], parts: { latest: [streaming] } },
      { runState: "pending" as const, messages: [message], parts: { latest: [reasoning] } },
    ];
    for (const run of cases) expect(arenaRunIsResponding(run)).toBe(false);
  });
});

describe("arenaRunIsAwaitingResponse", () => {
  it("stops waiting when content arrives or the latest message finishes", () => {
    const message = { id: "latest", role: "assistant", time: { created: 1 } };
    expect(
      arenaRunIsAwaitingResponse({
        runState: "pending",
        messages: [message],
        parts: { latest: [{ type: "text", text: "An update" }] },
      }),
    ).toBe(false);
    expect(
      arenaRunIsAwaitingResponse({
        runState: "pending",
        messages: [message],
        parts: { latest: [{ type: "reasoning", text: "Thinking" }] },
      }),
    ).toBe(false);
    expect(
      arenaRunIsAwaitingResponse({
        runState: "pending",
        messages: [message],
        parts: { latest: [{ type: "tool", tool: "read", state: { status: "pending" } }] },
      }),
    ).toBe(false);
    expect(
      arenaRunIsAwaitingResponse({
        runState: "pending",
        messages: [{ ...message, time: { created: 1, completed: 2 } }],
        parts: { latest: [] },
      }),
    ).toBe(false);
    expect(
      arenaRunIsAwaitingResponse({
        runState: "complete",
        messages: [message],
        parts: { latest: [] },
      }),
    ).toBe(false);
    expect(
      arenaRunIsAwaitingResponse({
        runState: "pending",
        messages: [{ id: "user", role: "user" }],
        parts: {},
      }),
    ).toBe(false);
  });
});

describe("projectArenaActivitySegments", () => {
  const thinking = { type: "reasoning", text: "thinking" };
  const summarize = (segments: ReturnType<typeof projectArenaActivitySegments>) =>
    segments.map((segment) => [
      segment.content ? (segment.content.part as { text?: string }).text : null,
      segment.trailing.map((entry) => (entry.part as { type: string }).type),
    ]);

  it("keeps the work above a final answer that is the run's first text", () => {
    const grep = toolPart("grep", { pattern: "gtag" });
    const segments = projectArenaActivitySegments(["work", "answer"], {
      work: [thinking, grep],
      answer: [thinking, { type: "text", text: "No analytics." }],
    });

    expect(summarize(segments)).toEqual([
      [null, ["reasoning", "tool", "reasoning"]],
      ["No analytics.", []],
    ]);
  });

  it("still moves the work before a first text beneath it when work follows that text", () => {
    const grep = toolPart("grep", { pattern: "gtag" });
    const segments = projectArenaActivitySegments(["plan"], {
      plan: [thinking, { type: "text", text: "I'll grep the layouts." }, grep],
    });

    expect(summarize(segments)).toEqual([["I'll grep the layouts.", ["reasoning", "tool"]]]);
  });

  it("folds reasoning written after the final answer into the work above it once settled", () => {
    const grep = toolPart("grep", { pattern: "gtag" });
    const parts = {
      plan: [{ type: "text", text: "I'll check." }, grep],
      answer: [{ type: "text", text: "No analytics." }, thinking],
    };

    expect(
      summarize(
        projectArenaActivitySegments(["plan", "answer"], parts, undefined, { settled: true }),
      ),
    ).toEqual([
      ["I'll check.", ["tool", "reasoning"]],
      ["No analytics.", []],
    ]);
    // While the run works, the text may not be its last.
    expect(summarize(projectArenaActivitySegments(["plan", "answer"], parts))).toEqual([
      ["I'll check.", ["tool"]],
      ["No analytics.", ["reasoning"]],
    ]);
  });

  it("keeps a question between the work before and after it", () => {
    const before = toolPart("bash", { command: "git remote -v" });
    const question = toolPart("question", { questions: [{ question: "Create a repository?" }] });
    const after = toolPart("bash", { command: "gh repo create" });
    const reply = { type: "text", text: "Created the repository." };
    const segments = projectArenaActivitySegments(["ask", "continue"], {
      ask: [before, question],
      continue: [after, reply],
    });

    expect(segments).toEqual([
      {
        key: "ask:activity",
        content: null,
        trailing: [{ messageId: "ask", partIndex: 0, part: before }],
      },
      {
        key: "ask:1",
        content: { messageId: "ask", partIndex: 1, part: question },
        trailing: [{ messageId: "continue", partIndex: 0, part: after }],
      },
      {
        key: "continue:1",
        content: { messageId: "continue", partIndex: 1, part: reply },
        trailing: [],
      },
    ]);
  });

  it("keeps question positions stable from pending to answered", () => {
    const input = { questions: [{ question: "Which format?" }] };
    const pending = { type: "tool", tool: "question", state: { status: "running", input } };
    const answered = {
      ...pending,
      state: {
        status: "completed",
        input,
        metadata: { answers: [["Markdown"]] },
      },
    };
    const before = { type: "text", text: "Pick a format." };
    const secondQuestion = toolPart("question", { questions: [{ question: "Anything else?" }] });
    const parts = [before, pending, secondQuestion];
    const first = projectArenaActivitySegments(["ask"], { ask: parts });
    const second = projectArenaActivitySegments(["ask"], {
      ask: [before, answered, secondQuestion],
    });

    expect(first.map((segment) => segment.key)).toEqual(["ask:0", "ask:1", "ask:2"]);
    expect(second.map((segment) => segment.key)).toEqual(first.map((segment) => segment.key));
    expect(second.map((segment) => segment.content?.part)).toEqual([
      before,
      answered,
      secondQuestion,
    ]);
    expect(second.every((segment) => segment.trailing.length === 0)).toBe(true);
  });

  it("puts activity beneath the latest text update across message boundaries", () => {
    const reasoningBeforeText = { type: "reasoning", text: "first" };
    const firstText = { type: "text", text: "I am checking the SVG." };
    const firstTool = toolPart("read", { filePath: "icon.svg" });
    const secondReasoning = { type: "reasoning", text: "next" };
    const secondText = { type: "text", text: "I found the white seam." };
    const secondTool = toolPart("edit", { filePath: "icon.svg" });

    const segments = projectArenaActivitySegments(["message-1", "message-2"], {
      "message-1": [reasoningBeforeText, firstText, firstTool],
      "message-2": [secondReasoning, secondText, secondTool],
    });

    expect(segments).toHaveLength(2);
    expect(segments[0].content?.part).toBe(firstText);
    expect(segments[0].trailing.map((entry) => entry.part)).toEqual([
      reasoningBeforeText,
      firstTool,
      secondReasoning,
    ]);
    expect(segments[1].content?.part).toBe(secondText);
    expect(segments[1].trailing.map((entry) => entry.part)).toEqual([secondTool]);
  });

  it("shows one activity-only segment until the first text update arrives", () => {
    const reasoning = { type: "reasoning", text: "working" };
    const tool = toolPart("bash", { command: "npm test" });

    const segments = projectArenaActivitySegments(["message-1"], {
      "message-1": [reasoning, tool],
    });

    expect(segments).toEqual([
      {
        key: "message-1:activity",
        content: null,
        trailing: [
          { messageId: "message-1", partIndex: 0, part: reasoning },
          { messageId: "message-1", partIndex: 1, part: tool },
        ],
      },
    ]);
  });

  it("keeps each text part as its own display segment", () => {
    const firstText = { type: "text", text: "First update" };
    const secondText = { type: "text", text: "Second update" };

    const segments = projectArenaActivitySegments(["message-1"], {
      "message-1": [firstText, secondText],
    });

    expect(segments.map((segment) => segment.content?.part)).toEqual([firstText, secondText]);
  });
});

describe("projectArenaActivityRows", () => {
  const text = (textValue: string) => ({ type: "text", text: textValue });
  const segment = (key: string, part: unknown, trailing: unknown[] = []) => ({
    key,
    content: part === null ? null : { messageId: "m", partIndex: 0, part },
    trailing: trailing.map((trailingPart, partIndex) => ({
      messageId: "m",
      partIndex: partIndex + 1,
      part: trailingPart,
    })),
  });

  it("folds everything before the final text into one row once the run is done", () => {
    const first = segment("first", text("First update"), [toolPart("read", { filePath: "a.ts" })]);
    const second = segment("second", text("Second update"));
    const final = segment("final", text("Final answer"));
    const segments = [first, second, final];

    expect(projectArenaActivityRows(segments, "pending").map((row) => row.kind)).toEqual([
      "segment",
      "segment",
      "segment",
    ]);
    const rows = projectArenaActivityRows(segments, "complete");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: "earlier", key: "earlier:first" });
    expect(rows[0]?.kind === "earlier" ? rows[0].segments : []).toEqual([first, second]);
    expect(rows[1]).toMatchObject({ kind: "segment", segment: final });
  });

  it("keeps standalone rows in place and folds the history around them", () => {
    const before = segment("before", text("Before"));
    const question = segment("question", toolPart("question", { questions: ["Scope?"] }));
    const after = segment("after", text("After"));
    const final = segment("final", text("Final answer"));
    const rows = projectArenaActivityRows(
      [before, question, after, final],
      "complete",
      (row) => row.key === "question",
    );

    expect(rows.map((row) => row.kind)).toEqual(["earlier", "segment", "earlier", "segment"]);
    expect(rows[1]).toMatchObject({ kind: "segment", segment: question });
    expect(rows[3]).toMatchObject({ kind: "segment", segment: final });
  });

  it("keeps an exchange a later message followed folded while the run answers it", () => {
    const first = segment("first", text("First update"), [toolPart("read", { filePath: "a.ts" })]);
    const answer = segment("answer", text("Answer"));

    const rows = projectArenaActivityRows([first, answer], "pending", undefined, {
      superseded: true,
    });

    expect(rows.map((row) => row.kind)).toEqual(["earlier", "segment"]);
    expect(rows[1]).toMatchObject({ kind: "segment", segment: answer });
  });

  it("keeps the last update and its work in view when a steer cut the exchange off", () => {
    const first = segment("first", text("First update"));
    const last = segment("last", text("Running a command"), [
      toolPart("bash", { command: "sleep 25" }),
    ]);

    const rows = projectArenaActivityRows([first, last], "pending", undefined, {
      superseded: true,
    });

    expect(rows.map((row) => row.kind)).toEqual(["earlier", "segment"]);
    expect(rows[1]).toMatchObject({ kind: "segment", segment: last });
  });

  it("keeps a long answer open when the run signs off with a short line after more work", () => {
    const update = segment("update", text("Reading the code"), [
      toolPart("read", { filePath: "a.ts" }),
    ]);
    const shortWrapUp = segment("wrap", text("w".repeat(416)), [
      toolPart("bash", { command: "ls" }),
    ]);
    const answer = segment("answer", text("a".repeat(4538)), [
      toolPart("bash", { command: "npm test" }),
    ]);
    const closing = segment("closing", text("c".repeat(119)));

    const rows = projectArenaActivityRows([update, answer, shortWrapUp, closing], "complete");

    expect(rows.map((row) => row.kind)).toEqual(["earlier", "segment", "segment", "segment"]);
    expect(rows[0]?.kind === "earlier" ? rows[0].segments : []).toEqual([update]);
    expect(rows[1]).toMatchObject({ kind: "segment", segment: answer });
  });

  it("keeps the answer open in an exchange a later message followed", () => {
    const answer = segment("answer", text("a".repeat(1200)), [
      toolPart("bash", { command: "git status" }),
    ]);
    const closing = segment("closing", text("Done."));

    const rows = projectArenaActivityRows([answer, closing], "pending", undefined, {
      superseded: true,
    });

    expect(rows.map((row) => row.kind)).toEqual(["segment", "segment"]);
  });

  it("keeps a long plan folded when much more work follows it", () => {
    const plan = segment(
      "plan",
      text("p".repeat(2000)),
      Array.from({ length: 6 }, () => toolPart("bash", { command: "npm test" })),
    );
    const summary = segment("summary", text("s".repeat(300)));

    const rows = projectArenaActivityRows([plan, summary], "complete");

    expect(rows.map((row) => row.kind)).toEqual(["earlier", "segment"]);
    expect(rows[1]).toMatchObject({ kind: "segment", segment: summary });
  });

  it("does not count the work before the first text as work after the answer", () => {
    const reads = Array.from({ length: 8 }, (_, n) => toolPart("read", { filePath: `f${n}.ts` }));
    const segments = projectArenaActivitySegments(["work", "answer", "closing"], {
      work: reads,
      answer: [{ type: "text", text: "a".repeat(8641) }, toolPart("bash", { command: "ls" })],
      closing: [{ type: "text", text: "c".repeat(184) }],
    });

    const rows = projectArenaActivityRows(segments, "complete");

    expect(rows.map((row) => row.kind)).toEqual(["segment", "segment"]);
    expect(rows[0]).toMatchObject({ kind: "segment", segment: segments[0] });
  });

  it("still folds short updates and texts that are not much longer than the last one", () => {
    const update = segment("update", text("u".repeat(252)), [
      toolPart("read", { filePath: "a.ts" }),
    ]);
    const similar = segment("similar", text("s".repeat(1500)), [
      toolPart("bash", { command: "ls" }),
    ]);
    const final = segment("final", text("f".repeat(679)));

    const rows = projectArenaActivityRows([update, similar, final], "complete");

    expect(rows.map((row) => row.kind)).toEqual(["earlier", "segment"]);
    expect(rows[1]).toMatchObject({ kind: "segment", segment: final });
  });

  it("leaves a run with no final text, or only a final text, unfolded", () => {
    const workOnly = segment("work", null, [toolPart("bash", { command: "npm test" })]);
    expect(projectArenaActivityRows([workOnly], "error").map((row) => row.kind)).toEqual([
      "segment",
    ]);
    const finalOnly = segment("final", text("Done"));
    expect(projectArenaActivityRows([finalOnly], "complete")).toEqual([
      { kind: "segment", key: "final", segment: finalOnly },
    ]);
  });

  // A settled pane works this out on every render, so it has to stay linear in the exchange.
  it.each([
    { work: "one call after each update", calls: 1, folded: 1_995 },
    { work: "no work between updates", calls: 0, folded: 0 },
  ])(
    "finds the answer without rescanning the exchange for each long update, with $work",
    ({ calls, folded }) => {
      const reads = { count: 0 };
      const counted = <T extends object>(value: T): T =>
        new Proxy(value, {
          get(target, key, receiver) {
            reads.count += 1;
            return Reflect.get(target, key, receiver);
          },
        });
      const segments: ArenaActivitySegment[] = [];
      for (let index = 0; index < 2_000; index += 1) {
        const work = Array.from({ length: calls }, () => counted({ type: "tool", tool: "bash" }));
        segments.push(counted(segment(`update-${index}`, counted(text("u".repeat(400))), work)));
      }
      segments.push(counted(segment("closing", counted(text("All checks pass.")))));

      const rows = projectArenaActivityRows(segments, "complete");

      expect(foldedCount(rows)).toBe(folded);
      // A few reads per segment, where a scan from each update to the end made millions.
      expect(reads.count).toBeLessThan(20 * segments.length);
    },
  );

  it("stops the fold where a full scan of the work after each text would", () => {
    const random = seededRandom(7);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
    const lengths = [0, 12, 90, 299, 300, 450, 900, 1_400, 5_000];
    const trailingParts = [
      { type: "tool", tool: "bash" },
      { type: "reasoning", text: "thinking" },
      { type: "thought", text: "thinking" },
      { type: "step-start" },
      { type: "tool", tool: "read" },
    ];
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const count = 1 + Math.floor(random() * 24);
      const segments: ArenaActivitySegment[] = [];
      for (let index = 0; index < count; index += 1) {
        const roll = random();
        let content: unknown = null;
        if (roll < 0.75)
          content = text(`${"x".repeat(pick(lengths))}${random() < 0.2 ? "   " : ""}`);
        else if (roll < 0.85) content = toolPart("question", { questions: ["Scope?"] });
        const trailing = Array.from(
          { length: Math.floor(random() * 4) * Math.floor(random() * 3) },
          () => pick(trailingParts),
        );
        const built: ArenaActivitySegment = segment(`s${index}`, content, trailing);
        if (index === 0 && trailing.length > 0 && random() < 0.5) {
          built.leading = Math.floor(random() * (trailing.length + 1));
        }
        segments.push(built);
      }

      expect(foldedCount(projectArenaActivityRows(segments, "complete"))).toBe(
        Math.max(0, fullScanAnswerIndex(segments)),
      );
    }
  });
});

function foldedCount(rows: ReturnType<typeof projectArenaActivityRows>): number {
  const first = rows[0];
  return first?.kind === "earlier" ? first.segments.length : 0;
}

/** Where the fold stopped when every long text counted all the work up to the closing line. */
function fullScanAnswerIndex(segments: readonly ArenaActivitySegment[]): number {
  const textLength = (segment: ArenaActivitySegment): number | null => {
    const part = segment.content?.part as { type?: unknown; text?: unknown } | undefined;
    if (part?.type !== "text" || typeof part.text !== "string" || part.text.length === 0) {
      return null;
    }
    return part.text.trim().length;
  };
  const texts = segments.flatMap((segment, index) => (textLength(segment) === null ? [] : [index]));
  const last = texts.at(-1);
  if (last === undefined) return -1;
  const closing = textLength(segments[last]) ?? 0;
  let answer = last;
  let answerLength = 0;
  for (const index of texts.slice(0, -1)) {
    const length = textLength(segments[index]) ?? 0;
    if (length < 300 || length < 3 * closing) continue;
    let work = 0;
    for (let at = index; at < last; at += 1) {
      const trailing =
        at === index
          ? segments[at].trailing.slice(segments[at].leading ?? 0)
          : segments[at].trailing;
      work += trailing.filter((entry) => arenaPartIsWork(entry.part)).length;
    }
    if (work <= 5 && length > answerLength) {
      answer = index;
      answerLength = length;
    }
  }
  return answer;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("arenaPartIsWork", () => {
  it("counts tool calls and thinking as work", () => {
    expect(arenaPartIsWork({ type: "tool", tool: "bash" })).toBe(true);
    expect(arenaPartIsWork({ type: "reasoning", text: "considering" })).toBe(true);
    expect(arenaPartIsWork({ type: "thought", text: "considering" })).toBe(true);
  });

  it("leaves the answer itself out of the fold", () => {
    expect(arenaPartIsWork({ type: "text", text: "Done — the CTA now reads…" })).toBe(false);
  });

  it("treats anything unrecognisable as not work", () => {
    expect(arenaPartIsWork(null)).toBe(false);
    expect(arenaPartIsWork(undefined)).toBe(false);
    expect(arenaPartIsWork("tool")).toBe(false);
    expect(arenaPartIsWork([{ type: "tool" }])).toBe(false);
    expect(arenaPartIsWork({ type: 7 })).toBe(false);
    expect(arenaPartIsWork({})).toBe(false);
  });
});

function toolPart(tool: string, input: unknown = {}, output: unknown = "done"): unknown {
  return { type: "tool", tool, state: { input, output } };
}

describe("summarizeArenaWork", () => {
  it("summarizes tool categories and deduplicates file paths", () => {
    const summary = summarizeArenaWork([
      toolPart("read", { filePath: "src/app.ts" }),
      toolPart("read", { filePath: "src/app.ts" }),
      toolPart("read", { filePath: "src/theme.ts" }),
      toolPart("bash", { command: "npm test" }),
      toolPart("bash", { command: "npm run lint" }),
      toolPart("write", { filePath: "src/app.ts", content: "new" }),
      toolPart("edit", { filePath: "src/app.ts", oldString: "old", newString: "new" }),
      toolPart("glob", { pattern: "src/**/*.ts" }),
      toolPart("question", { questions: ["continue?"] }),
      { type: "reasoning", text: "checking" },
    ]);

    expect(summary).toEqual({
      editedFileCount: 1,
      readFileCount: 2,
      commandCount: 2,
      searchCount: 1,
      otherToolCount: 1,
      reasoningCount: 1,
    });
  });

  it("counts current Core v2 path inputs as file work", () => {
    const summary = summarizeArenaWork([
      toolPart("read", { path: "src/app.ts" }),
      toolPart("edit", { path: "src/app.ts", oldString: "old", newString: "new" }),
      toolPart("write", { path: "README.md", content: "new" }),
    ]);

    expect(summary).toEqual({
      editedFileCount: 2,
      readFileCount: 1,
      commandCount: 0,
      searchCount: 0,
      otherToolCount: 0,
      reasoningCount: 0,
    });
    expect(arenaWorkSummaryLabel(summary, false)).toBe("Read 1 file · Edited 2 files");
  });

  it("falls back to other tools and counts both reasoning part kinds", () => {
    expect(
      summarizeArenaWork([
        toolPart("mystery_tool"),
        { type: "reasoning", text: "one" },
        { type: "thought", text: "two" },
      ]),
    ).toEqual({
      editedFileCount: 0,
      readFileCount: 0,
      commandCount: 0,
      searchCount: 0,
      otherToolCount: 1,
      reasoningCount: 2,
    });
  });
});

describe("arenaWorkSummaryLabel", () => {
  it("uses concise completed labels in a stable order", () => {
    const summary: ArenaWorkSummary = {
      editedFileCount: 1,
      readFileCount: 3,
      commandCount: 2,
      searchCount: 0,
      otherToolCount: 0,
      reasoningCount: 4,
    };

    expect(arenaWorkSummaryLabel(summary, false)).toBe(
      "Read 3 files · Ran 2 commands · Edited 1 file",
    );
  });

  it("uses present-progress labels while active", () => {
    const summary = summarizeArenaWork([toolPart("read", { filePath: "README.md" })]);
    expect(arenaWorkSummaryLabel(summary, true)).toBe("Reading 1 file");
  });

  it("labels searches as actions rather than exposing reasoning alongside them", () => {
    const summary = summarizeArenaWork([
      toolPart("glob", { pattern: "src/**/*.ts" }),
      toolPart("grep", { pattern: "activity" }),
      { type: "reasoning", text: "checking" },
    ]);

    expect(arenaWorkSummaryLabel(summary, false)).toBe("Ran 2 searches");
    expect(arenaWorkSummaryLabel(summary, true)).toBe("Running 2 searches");
  });

  it("uses Reasoned when reasoning is the only completed work", () => {
    const summary = summarizeArenaWork([{ type: "thought", text: "checking" }]);
    expect(arenaWorkSummaryLabel(summary, false)).toBe("Reasoned");
  });
});

/** A tool part whose input counts how often a row reads it to work out what the call did. */
function countedToolPart(
  tool: string,
  input: Record<string, unknown>,
  reads: { count: number },
  status = "completed",
): unknown {
  const counted = new Proxy(input, {
    get(target, key, receiver) {
      reads.count += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  return { type: "tool", tool, state: { status, input: counted, output: "done" } };
}

// Every packet renders every row of the pane whose run it changed again, while a packet replaces
// only the parts it changed. A row works out an unchanged part's call from what it already has.
describe("tool row derivation", () => {
  const worktree = "/repo/.agent-duel/worktrees/turn/generation-1-a";

  it("reads no unchanged part again when a pane renders again", () => {
    const reads = { count: 0 };
    const parts = Array.from({ length: 1_000 }, (_, index) =>
      index % 2 === 0
        ? countedToolPart("read", { path: `${worktree}/src/file-${index}.ts` }, reads)
        : countedToolPart("bash", { command: `npm test -- part-${index}` }, reads),
    );
    const first = summarizeArenaWork(parts);
    expect(reads.count).toBeGreaterThan(0);

    reads.count = 0;
    expect(summarizeArenaWork(parts)).toEqual(first);
    expect(reads.count).toBe(0);
  });

  it("reads again only the part a packet replaced", () => {
    const reads = [{ count: 0 }, { count: 0 }, { count: 0 }];
    const parts = [
      countedToolPart("read", { path: "src/a.ts" }, reads[0]),
      countedToolPart("read", { path: "src/a.ts" }, reads[1]),
      countedToolPart("bash", { command: "npm test" }, reads[2]),
    ];
    expect(summarizeArenaWork(parts)).toMatchObject({ readFileCount: 1, commandCount: 1 });

    for (const counter of reads) counter.count = 0;
    const next = [parts[0], countedToolPart("edit", { path: "src/b.ts" }, reads[1]), parts[2]];
    expect(summarizeArenaWork(next)).toMatchObject({
      readFileCount: 1,
      editedFileCount: 1,
      commandCount: 1,
    });
    expect(reads.map((counter) => counter.count > 0)).toEqual([false, true, false]);
  });

  it("names a settled tool once and still follows whether it runs", () => {
    const reads = { count: 0 };
    const part = countedToolPart("read", { path: `${worktree}/src/app.ts` }, reads, "running");
    const step = { parts: [part], isLatest: false, awaitingResponse: false, cwd: worktree };
    expect(presentArenaWork({ ...step, runState: "pending" })).toMatchObject({
      kind: "tool",
      label: "Read",
      secondaryLabel: "src/app.ts",
      active: true,
    });

    reads.count = 0;
    expect(presentArenaWork({ ...step, runState: "stopped" })).toMatchObject({
      kind: "tool",
      label: "Read",
      secondaryLabel: "src/app.ts",
      active: false,
    });
    expect(reads.count).toBe(0);
  });

  it("names a tool again for another worktree", () => {
    const part = toolPart("read", { path: `${worktree}/src/app.ts` });
    const step = { parts: [part], runState: "complete" as const, isLatest: false };
    const secondaryLabel = (cwd?: string) => {
      const presentation = presentArenaWork({ ...step, awaitingResponse: false, cwd });
      return presentation.kind === "tool" ? presentation.secondaryLabel : undefined;
    };
    expect(secondaryLabel(worktree)).toBe("src/app.ts");
    expect(secondaryLabel(undefined)).toBe(`${worktree}/src/app.ts`);
    expect(secondaryLabel(worktree)).toBe("src/app.ts");
  });
});
