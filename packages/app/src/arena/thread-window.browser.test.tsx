import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";

// Uneven heights, so a position kept by counting rows rather than by what is drawn would drift.
const heights = vi.hoisted(() => [24, 37, 50, 63, 76].map((height) => ({ height })));

const noop = () => {};

vi.mock("./assistant-message", () => ({
  ArenaAssistantMessage: ({ text }: { text: string }) => (
    <div data-step={text} style={heights[Number(text.split(" ")[1]) % heights.length]}>
      {text}
    </div>
  ),
}));
vi.mock("@/components/message", () => ({
  EXPANDABLE_BADGE_DETAIL_INSET: 13,
  ExpandableBadge: ({
    label,
    isExpanded,
    onToggle,
    renderDetails,
  }: {
    label: string;
    isExpanded: boolean;
    onToggle?: () => void;
    renderDetails?: () => React.ReactNode;
  }) => (
    <div>
      <button type="button" data-badge={label} data-open={isExpanded} onClick={onToggle}>
        {label}
      </button>
      {isExpanded ? renderDetails?.() : null}
    </div>
  ),
  MessageOuterSpacingProvider: ({ children }: { children: React.ReactNode }) => children,
  ToolCall: ({ toolName }: { toolName: string }) => <p>{toolName}</p>,
  UserMessage: ({ messageId, message }: { messageId: string; message: string }) => (
    <div data-user={messageId}>{message}</div>
  ),
}));
vi.mock("@/components/question-form-card", () => ({
  QuestionFormCard: () => <div data-question="">Which one?</div>,
}));
vi.mock("@/components/markdown/renderer", () => ({ MarkdownRenderer: () => null }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ testID, onPress }: { testID?: string; onPress?: () => void }) => (
    <button type="button" data-testid={testID} onClick={onPress} />
  ),
}));
vi.mock("@/components/ui/alert", () => ({ Alert: () => null }));
vi.mock("./run-turns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run-turns")>();
  const { useCallback } = await import("react");
  function ArenaRunTurnsMenu({
    side,
    onJumpToMessage,
  }: {
    side: string;
    onJumpToMessage: (messageId: string | null) => void;
  }) {
    const toSteer = useCallback(() => onJumpToMessage("steer"), [onJumpToMessage]);
    const toStart = useCallback(() => onJumpToMessage(null), [onJumpToMessage]);
    return (
      <>
        <button type="button" data-testid={`jump-steer-${side}`} onClick={toSteer} />
        <button type="button" data-testid={`jump-start-${side}`} onClick={toStart} />
      </>
    );
  }
  return { ...actual, ArenaRunTurnsMenu };
});
vi.mock("./permission", () => ({
  ArenaPermissionCard: () => null,
  arenaPendingPermissions: () => [],
}));
vi.mock("./task-progress-card", () => ({
  ArenaRunTaskFooter: () => null,
  ArenaTaskProgressCard: () => null,
}));
vi.mock("./readiness-strip", () => ({ ArenaBattleDiskCallout: () => null }));
vi.mock("./pane-actions", () => ({ ArenaPaneActions: () => null, ArenaPanePreview: () => null }));
vi.mock("./run-meta", () => ({ ARENA_RUN_META_HEIGHT: 20, ArenaRunMeta: () => null }));
vi.mock("./working-in-row", () => ({ ArenaWorkingInRow: () => <div data-folder="">folder</div> }));
vi.mock("./queued-steers", () => ({ ArenaQueuedSteers: () => null }));
vi.mock("./run-retry", () => ({ ArenaRunRetry: () => null }));
vi.mock("./transition-row", () => ({
  ArenaTransitionRow: () => null,
  arenaTransitionRowVisible: () => false,
}));
vi.mock("./transition-timeline", () => ({ ArenaTransitionTimeline: () => null }));
vi.mock("./battle-judging", () => ({ ArenaLiveReview: () => null }));
vi.mock("./battle-summary", () => ({ ArenaBattleOutcome: () => null }));
vi.mock("./review-telemetry", () => ({ useArenaReviewTelemetry: () => {} }));
vi.mock("./use-battle-actions", () => ({
  useArenaBattleActions: () => ({ pending: false, pendingAction: null, actionError: null }),
}));

import { ArenaBattleView } from "./battle-view";

const STARTED_AT = "2026-12-06T12:00:00.000Z";
const STEPS = 300;

function step(index: number): unknown[] {
  return [
    { id: `text-${index}`, type: "text", text: `Step ${index}` },
    ...["first", "second"].map((call) => ({
      id: `${call}-${index}`,
      callID: `${call}-${index}`,
      type: "tool",
      tool: "bash",
      state: {
        status: "completed",
        input: { command: `npm test -- ${index}`, description: `Check ${index}` },
        output: "ok",
      },
    })),
  ];
}

interface RunInput {
  side: "a" | "b";
  steps: number;
  /** Steps after which the user sent a message. */
  steerAfter?: number;
  askAt?: number;
}

function run({ side, steps, steerAfter, askAt }: RunInput): ArenaRun {
  const sessionID = `session-${side}`;
  const messages: unknown[] = [{ id: "prompt", role: "user", sessionID }];
  const parts: Record<string, unknown[]> = {
    prompt: [{ id: "prompt-text", type: "text", text: "Fix the build" }],
  };
  for (let index = 0; index < steps; index += 1) {
    if (index === steerAfter) {
      messages.push({ id: "steer", role: "user", sessionID });
      parts.steer = [{ id: "steer-text", type: "text", text: "Use pnpm" }];
    }
    messages.push({ id: `m-${index}`, role: "assistant", sessionID });
    parts[`m-${index}`] = step(index);
    if (index === askAt) {
      parts[`m-${index}`].push({
        id: "question",
        callID: "question",
        type: "tool",
        tool: "question",
        state: { status: "running", input: {} },
      });
    }
  }
  return {
    id: `run-${side}`,
    side,
    sessionID,
    descendantSessionIDs: [],
    worktree: `/tmp/${side}`,
    worktreeName: side,
    worktreeActive: true,
    runState: "pending",
    durationMs: null,
    selectable: false,
    applicable: false,
    canRetry: false,
    startedAt: STARTED_AT,
    promptMessageID: "prompt",
    messages,
    parts,
    ...(askAt === undefined
      ? {}
      : {
          questions: [
            {
              id: "ask",
              sessionID,
              tool: { messageID: `m-${askAt}`, callID: "question" },
              questions: [{ question: "Which one?", header: "Pick", options: [] }],
            },
          ],
        }),
  } as unknown as ArenaRun;
}

let root: Root;
let container: HTMLElement;
const client = new QueryClient();

function battle(runB: ArenaRun): ArenaSnapshot {
  return {
    chat: { id: "chat", status: "battle_active" },
    turn: { id: "turn", index: 0, state: "running", prompt: "Go", createdAt: STARTED_AT },
    runs: [run({ side: "a", steps: 1 }), runB],
  } as unknown as ArenaSnapshot;
}

function draw(runB: ArenaRun) {
  root.render(
    <QueryClientProvider client={client}>
      <ArenaBattleView
        serverId="s"
        workspaceId="w"
        agentId="agent"
        snapshot={battle(runB)}
        onEditQueuedSteer={noop}
      />
    </QueryClientProvider>,
  );
}

const thread = () => document.querySelector<HTMLElement>('[data-testid="arena-thread-b"]')!;
const drawn = () =>
  [...thread().querySelectorAll<HTMLElement>("[data-step]")].map((row) =>
    Number(row.dataset.step!.split(" ")[1]),
  );
const distanceFromEnd = () => thread().scrollHeight - thread().clientHeight - thread().scrollTop;
const topOf = (selector: string) => {
  const row = thread().querySelector<HTMLElement>(selector);
  return row ? row.getBoundingClientRect().top - thread().getBoundingClientRect().top : null;
};
const frames = async (count: number) => {
  for (let index = 0; index < count; index += 1) await new Promise(requestAnimationFrame);
};

beforeEach(() => {
  container = document.createElement("div");
  Object.assign(container.style, { width: "1100px", height: "700px", display: "flex" });
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
});

it("draws the latest steps and stays at the end as more arrive", async () => {
  draw(run({ side: "b", steps: STEPS }));
  await expect.poll(() => drawn().at(-1)).toBe(STEPS - 1);
  await frames(10);
  expect(drawn().length).toBeLessThan(100);
  expect(distanceFromEnd()).toBeLessThan(2);
  expect(thread().querySelector("[data-folder]")).toBeNull();

  for (let steps = STEPS + 1; steps <= STEPS + 60; steps += 1) {
    draw(run({ side: "b", steps }));
    await frames(1);
  }
  await frames(5);
  expect(drawn().at(-1)).toBe(STEPS + 59);
  expect(drawn().length).toBeLessThan(100);
  expect(distanceFromEnd()).toBeLessThan(2);
});

it("adds earlier steps as the reader scrolls up, without moving what they read", async () => {
  draw(run({ side: "b", steps: STEPS }));
  await expect.poll(() => drawn().at(-1)).toBe(STEPS - 1);
  await frames(10);

  // A scroll view reports its first scroll late, so output before that would pull the reader back.
  thread().scrollTop -= 120;
  await expect.element(page.getByTestId("arena-latest-b")).toBeInTheDocument();

  let steps = STEPS;
  let furthestJump = 0;
  for (let wheel = 0; wheel < 400 && drawn()[0] > 0; wheel += 1) {
    const rows = [...thread().querySelectorAll<HTMLElement>("[data-step]")];
    const reading = rows.find(
      (row) => row.getBoundingClientRect().top > thread().getBoundingClientRect().top + 150,
    )!;
    const selector = `[data-step="${reading.dataset.step}"]`;
    const before = topOf(selector)!;
    const offset = Math.min(120, thread().scrollTop);
    thread().scrollTop -= offset;
    // New output keeps arriving below while the reader goes up.
    if (wheel % 5 === 0) draw(run({ side: "b", steps: (steps += 1) }));
    await frames(3);
    furthestJump = Math.max(furthestJump, Math.abs(topOf(selector)! - before - offset));
  }
  expect(drawn()[0]).toBe(0);
  expect(drawn()).toHaveLength(steps);
  expect(furthestJump).toBeLessThan(2);
  thread().scrollTop = 0;
  await frames(3);
  expect(thread().querySelector("[data-folder]")).not.toBeNull();

  // Back at the end, the thread draws only the latest steps again.
  document.querySelector<HTMLElement>('[data-testid="arena-latest-b"]')!.click();
  await frames(10);
  expect(drawn().length).toBeLessThan(100);
  expect(drawn().at(-1)).toBe(steps - 1);
  expect(distanceFromEnd()).toBeLessThan(2);
});

it("keeps loading when the reader goes straight to the top", async () => {
  draw(run({ side: "b", steps: STEPS }));
  await expect.poll(() => drawn().at(-1)).toBe(STEPS - 1);
  await frames(10);
  const first = drawn()[0];
  thread().scrollTop = 0;
  await expect.poll(() => drawn()[0]).toBeLessThan(first);
  await frames(20);
  // One batch, not a chain of them up to the first step.
  expect(drawn()[0]).toBe(first - 40);
  // The steps they arrived at stay on screen, and the new ones are above them.
  expect(topOf(`[data-step="Step ${first}"]`)).toBeGreaterThanOrEqual(-40);
  expect(topOf(`[data-step="Step ${first}"]`)).toBeLessThan(120);
  expect(thread().scrollTop).toBeGreaterThan(200);
});

it("jumps to a message among the steps that are not drawn", async () => {
  draw(run({ side: "b", steps: STEPS, steerAfter: 100 }));
  await expect.poll(() => drawn().at(-1)).toBe(STEPS - 1);
  await frames(10);
  document.querySelector<HTMLElement>('[data-testid="jump-steer-b"]')!.click();
  await expect.poll(() => topOf('[data-user="steer"]'), { timeout: 5000 }).toBeGreaterThan(-5);
  await expect.poll(() => topOf('[data-user="steer"]'), { timeout: 5000 }).toBeLessThan(40);
});

it("always draws a step that waits for an answer", async () => {
  draw(run({ side: "b", steps: STEPS, askAt: 120 }));
  await expect.poll(() => drawn().at(-1)).toBe(STEPS - 1);
  expect(thread().querySelector("[data-question]")).not.toBeNull();
});

it("brings an opened row back open", async () => {
  draw(run({ side: "b", steps: STEPS }));
  await expect.poll(() => drawn().at(-1)).toBe(STEPS - 1);
  await frames(10);
  const badges = () => [...thread().querySelectorAll<HTMLElement>("[data-badge]")];
  const fromEnd = badges().length - 5;
  badges()[fromEnd].click();
  await frames(3);
  const open = () => badges().filter((badge) => badge.dataset.open === "true").length;
  expect(open()).toBe(1);
  document.querySelector<HTMLElement>('[data-testid="arena-latest-b"]')?.click();
  // Enough new steps that the opened row is no longer drawn.
  draw(run({ side: "b", steps: STEPS + 120 }));
  await frames(6);
  expect(open()).toBe(0);
  for (let wheel = 0; wheel < 120 && open() === 0; wheel += 1) {
    thread().scrollTop -= 200;
    await frames(2);
  }
  expect(open()).toBe(1);
});
