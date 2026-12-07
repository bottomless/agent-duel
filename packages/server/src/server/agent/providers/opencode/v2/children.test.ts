import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { describe, expect, test } from "vitest";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import type { AgentSession, AgentStreamEvent } from "../../../agent-sdk-types.js";
import { ProviderSubagentStore } from "../../../provider-subagents/store.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { OpenCodeV2Session } from "./session.js";
import { CHILD_DELTA_REFRESH_MS, SessionChildren } from "./children.js";

function setup() {
  const harness = new V2Harness();
  const child: SessionInfo = {
    ...harness.info,
    id: "child",
    parentID: "session",
    title: "Check the worker model",
    agent: "worker",
    model: { providerID: "test", id: "worker-model", variant: "xhigh" },
    tokens: { input: 10000, output: 3000, reasoning: 2000, cache: { read: 3000, write: 800 } },
  };
  harness.api.session.list = async (input) => ({
    data: input?.parentID === "session" ? [child] : [],
    cursor: {},
  });
  harness.api.session.get = async () => child;
  const events: AgentStreamEvent[] = [];
  const children = new SessionChildren({
    client: () => harness.api,
    id: "session",
    emit: (event) => events.push(event),
    reconcilePermissions: async () => {},
  });
  const upserts = () =>
    events.flatMap((event) =>
      event.type === "provider_subagent" && event.event.type === "upsert" ? [event.event] : [],
    );
  return { children, child, upserts };
}

describe("OpenCode v2 child presentation", () => {
  test("restores agent, model, variant and all token categories in the child subtitle", async () => {
    const { children, upserts } = setup();
    await children.reconcile("session");
    expect(upserts()).toEqual([
      expect.objectContaining({
        id: "child",
        title: "Check the worker model",
        parentSubagentId: null,
        status: "completed",
        subtitle: "worker · worker-model · Extra High · 18.8k tokens",
      }),
    ]);
    await children.reconcile("session");
    expect(upserts()).toHaveLength(1);
  });

  test("publishes changed child facts on live events even when its timestamp is unchanged", async () => {
    const { children, child, upserts } = setup();
    try {
      children.enqueue({ id: "created", created: 1, type: "session.created", data: child });
      await expect.poll(() => upserts()).toHaveLength(1);
      child.model = { providerID: "test", id: "next-model", variant: "low" };
      child.tokens.output += 1200;
      children.enqueue({
        id: "finished",
        created: 2,
        type: "session.execution.succeeded",
        durable: { aggregateID: "child", seq: 1, version: 1 },
        data: { sessionID: "child" },
      });
      await expect.poll(() => upserts()).toHaveLength(2);
      expect(upserts().map((event) => event.subtitle)).toEqual([
        "worker · worker-model · Extra High · 18.8k tokens",
        "worker · next-model · Low · 20k tokens",
      ]);
    } finally {
      children.close();
    }
  });

  test("keeps available agent information before a child has a model or token usage", async () => {
    const { children, child, upserts } = setup();
    delete child.model;
    child.tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    await children.reconcile("session");
    expect(upserts()[0]).toMatchObject({ title: "Check the worker model", subtitle: "worker" });
  });
});

test("winner hydration reloads saved children and nested transcripts after the daemon drops them", async () => {
  const harness = new V2Harness();
  const child: SessionInfo = {
    ...harness.info,
    id: "ses_saved_child",
    parentID: harness.info.id,
    title: "Create quick.txt",
  };
  const nested: SessionInfo = {
    ...child,
    id: "ses_saved_nested",
    parentID: child.id,
    title: "Check quick.txt",
  };
  const history: SessionMessageInfo[] = [
    { id: "prompt", type: "user", text: "Write quick.txt and report done", time: { created: 1 } },
    {
      id: "answer",
      type: "assistant",
      agent: "general",
      model: { providerID: "arena", id: "contestant" },
      time: { created: 2 },
      content: [
        {
          type: "tool",
          id: "command",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "echo quick > quick.txt" },
            content: [{ type: "text", text: "" }],
          },
          time: { created: 2, completed: 3 },
        },
        { type: "text", text: "Created quick.txt" },
      ],
    },
  ];
  // Only canonical copies remain. No operation can read a released contestant's location.
  harness.api.session.list = async ({ parentID } = {}) => ({
    data: [child, nested].filter((info) => info.parentID === parentID),
    cursor: {},
  });
  harness.api.message.list = async ({ sessionID }) => {
    expect([child.id, nested.id]).toContain(sessionID);
    return { data: history, cursor: {} };
  };
  const session: AgentSession = new OpenCodeV2Session(
    harness.connection,
    harness.info,
    { provider: "opencode", cwd: "/tmp/project" },
    createTestLogger(),
    false,
    false,
  );
  const store = new ProviderSubagentStore();
  session.subscribe((event) => {
    if (event.type === "provider_subagent") store.apply("chat", event.provider, event.event);
  });

  try {
    await session.reloadProviderSubagents?.();
    expect(store.list("chat").map(({ id }) => id)).toEqual([child.id, nested.id]);
    store.deleteParent("chat");
    await session.reloadProviderSubagents?.();
    expect(store.list("chat")).toMatchObject([
      { id: child.id, parentSubagentId: null, status: "completed" },
      { id: nested.id, parentSubagentId: child.id, status: "completed" },
    ]);
    for (const id of [child.id, nested.id]) {
      const timeline = store.fetchTimeline("chat", id, { direction: "tail", limit: 0 });
      expect(timeline.rows.map(({ item }) => item)).toMatchObject([
        { type: "user_message", text: "Write quick.txt and report done" },
        { type: "tool_call", detail: { type: "shell", command: "echo quick > quick.txt" } },
        { type: "assistant_message", text: "Created quick.txt" },
      ]);
    }
  } finally {
    await session.close();
  }
});

test("a failed child reload rejects so winner hydration can retry", async () => {
  const harness = new V2Harness();
  const unavailable = new Error("Saved children temporarily unavailable");
  let fail = true;
  harness.api.session.list = async ({ parentID } = {}) => {
    if (fail) throw unavailable;
    return {
      data:
        parentID === harness.info.id
          ? [{ ...harness.info, id: "saved", parentID: harness.info.id }]
          : [],
      cursor: {},
    };
  };
  const store = new ProviderSubagentStore();
  const children = new SessionChildren({
    client: () => harness.api,
    id: harness.info.id,
    emit: (event) => {
      if (event.type === "provider_subagent") store.apply("chat", event.provider, event.event);
    },
    reconcilePermissions: async () => undefined,
  });

  await expect(children.reload()).rejects.toBe(unavailable);
  fail = false;
  await children.reload();
  expect(store.list("chat")).toMatchObject([{ id: "saved", status: "completed" }]);
});

test("a streaming child's deltas reread its transcript on a timer, not a full reconcile per token", async () => {
  const harness = new V2Harness();
  const child: SessionInfo = { ...harness.info, id: "child", parentID: "session", title: "Stream" };
  const calls = { get: 0, active: 0, permissions: 0, messages: 0 };
  harness.api.session.list = async (input) => ({
    data: input?.parentID === "session" ? [child] : [],
    cursor: {},
  });
  harness.api.session.get = async () => {
    calls.get++;
    return child;
  };
  const active = harness.api.session.active;
  harness.api.session.active = async (...args) => {
    calls.active++;
    return active(...args);
  };
  harness.api.message.list = async () => {
    calls.messages++;
    return { data: [], cursor: {} };
  };
  const children = new SessionChildren({
    client: () => harness.api,
    id: "session",
    emit: () => {},
    reconcilePermissions: async () => {
      calls.permissions++;
    },
  });
  try {
    await children.reconcile("session");
    const tracked = { ...calls };
    for (let ordinal = 0; ordinal < 50; ordinal++)
      children.enqueue({
        id: `delta-${ordinal}`,
        created: ordinal,
        type: ordinal % 2 ? "session.text.delta" : "session.reasoning.delta",
        data: { sessionID: "child", assistantMessageID: "reply", ordinal, delta: "x" },
      });
    expect(calls).toEqual(tracked);
    await expect
      .poll(() => calls.messages, { timeout: CHILD_DELTA_REFRESH_MS * 4 })
      .toBe(tracked.messages + 1);
    expect({ ...calls, messages: tracked.messages }).toEqual(tracked);
    // Anything else still reconciles the child right away: permissions, forms and run state.
    children.enqueue({
      id: "asked",
      created: 60,
      type: "session.execution.succeeded",
      durable: { aggregateID: "child", seq: 1, version: 1 },
      data: { sessionID: "child" },
    });
    await expect.poll(() => calls.get).toBe(tracked.get + 1);
    expect(calls.permissions).toBe(tracked.permissions + 1);
    expect(calls.active).toBe(tracked.active + 1);
  } finally {
    children.close();
  }
});

test("reconciles a burst of child events once, off the event reader, from the transcript's tail", async () => {
  const harness = new V2Harness();
  const child: SessionInfo = { ...harness.info, id: "child", parentID: "session", title: "Worker" };
  let getCalls = 0;
  const messageCalls: Array<{ order?: string; cursor?: string }> = [];
  harness.api.session.list = async (input) => ({
    data: input?.parentID === "session" ? [child] : [],
    cursor: {},
  });
  harness.api.session.get = async () => {
    getCalls += 1;
    return child;
  };
  const list = harness.api.message.list;
  harness.api.message.list = async (input, options) => {
    messageCalls.push({ order: input.order, cursor: input.cursor });
    return list(input, options);
  };
  harness.history.push({ id: "c-prompt", type: "user", text: "Work", time: { created: 1 } });
  const events: AgentStreamEvent[] = [];
  const children = new SessionChildren({
    client: () => harness.api,
    id: "session",
    emit: (event) => events.push(event),
    reconcilePermissions: async () => {},
  });
  try {
    await children.reconcile("session");
    getCalls = 0;
    messageCalls.length = 0;
    harness.history.push({
      id: "c-msg-1",
      type: "assistant",
      agent: "worker",
      model: { providerID: "test", id: "model" },
      time: { created: 10 },
      content: [{ type: "text", text: "hello world" }],
    });
    for (let i = 0; i < 40; i++)
      children.enqueue({
        id: `tool-${i}`,
        created: 10 + i,
        type: "session.tool.updated",
        data: { sessionID: "child", assistantMessageID: "c-msg-1" },
      } as never);
    // Enqueue returns at once; the burst becomes one reconcile.
    expect(getCalls).toBe(0);
    await expect.poll(() => getCalls).toBe(1);
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "provider_subagent" &&
            event.event.type === "timeline" &&
            event.event.item.type === "assistant_message" &&
            event.event.item.text === "hello world",
        ),
      )
      .toBe(true);
    expect(messageCalls).toEqual([{ order: "desc", cursor: undefined }]);
  } finally {
    children.close();
  }
});

test("closing drops queued child reconciliations", async () => {
  const harness = new V2Harness();
  const child: SessionInfo = { ...harness.info, id: "child", parentID: "session" };
  let getCalls = 0;
  harness.api.session.list = async (input) => ({
    data: input?.parentID === "session" ? [child] : [],
    cursor: {},
  });
  harness.api.session.get = async () => {
    getCalls += 1;
    return child;
  };
  const children = new SessionChildren({
    client: () => harness.api,
    id: "session",
    emit: () => {},
    reconcilePermissions: async () => {},
  });
  await children.reconcile("session");
  children.enqueue({
    id: "done",
    created: 1,
    type: "session.execution.succeeded",
    durable: { aggregateID: "child", seq: 1, version: 1 },
    data: { sessionID: "child" },
  });
  children.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(getCalls).toBe(0);
});
