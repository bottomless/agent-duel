import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { parseOpenCodeTodoWriteState, type OpenCodeTodo } from "@getpaseo/protocol/arena/todo";
import { arenaThreadMessages } from "./run-thread-selection";

export type ArenaTask = Pick<OpenCodeTodo, "content" | "status">;

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

export function arenaTodoWriteTasks(part: unknown): ArenaTask[] | null {
  const record = asRecord(part);
  if (record?.type !== "tool" || record.tool !== "todowrite") return null;

  const state = asRecord(record.state);
  if (state?.status !== "completed") return null;

  const todos = parseOpenCodeTodoWriteState(state);
  if (todos === null) return null;

  return todos.map(({ content, status }) => ({ content, status }));
}

// The running pane's footer looks for the checklist on every packet, and a run that never wrote one
// would have every part read each time. A packet replaces the part lists it changes and never edits
// one in place (`applyArenaChanges` in the protocol), so each list is read once. Keeping the result
// also hands the memoized card the same checklist until it changes.
const listTasks = new WeakMap<readonly unknown[], ArenaTask[] | null>();

function latestListTasks(parts: readonly unknown[]): ArenaTask[] | null {
  const cached = listTasks.get(parts);
  if (cached !== undefined) return cached;
  let tasks: ArenaTask[] | null = null;
  for (let partIndex = parts.length - 1; partIndex >= 0 && tasks === null; partIndex -= 1) {
    tasks = arenaTodoWriteTasks(parts[partIndex]);
  }
  listTasks.set(parts, tasks);
  return tasks;
}

export function arenaRunTasks(run: ArenaRun): ArenaTask[] {
  const messages = arenaThreadMessages(run);
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const record = asRecord(messages[messageIndex]);
    if (record?.role !== "assistant") continue;
    if (typeof record.id !== "string") continue;

    const parts = run.parts?.[record.id];
    const tasks = parts ? latestListTasks(parts) : null;
    if (tasks !== null) return tasks;
  }

  return [];
}
