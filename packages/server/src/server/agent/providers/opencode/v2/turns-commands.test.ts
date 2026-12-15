import { afterEach, describe, expect, test } from "vitest";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import type { V2Api } from "./api.js";
import { SessionTurns } from "./turns.js";

const aborts: AbortController[] = [];
afterEach(() => {
  for (const abort of aborts.splice(0)) abort.abort();
});

function start(arena: boolean) {
  const harness = new V2Harness();
  const calls: Array<[string, unknown]> = [];
  const events: AgentStreamEvent[] = [];
  const location = harness.info.location;
  harness.api.command.list = async () =>
    ({
      location,
      data: ["review", "goal"].map((name) => ({ name })),
    }) as Awaited<ReturnType<V2Api["command"]["list"]>>;
  harness.api.skill.list = async () =>
    ({ location, data: [{ id: "tidy" }] }) as Awaited<ReturnType<V2Api["skill"]["list"]>>;
  harness.api.session.prompt = async (input) => {
    calls.push(["prompt", input]);
    harness.startExecution();
  };
  harness.api.session.command = async (input) => {
    calls.push(["command", input]);
  };
  harness.api.session.compact = async (input) => {
    calls.push(["compact", input]);
  };
  const abort = new AbortController();
  aborts.push(abort);
  const turns = new SessionTurns({
    client: () => harness.api,
    id: harness.info.id,
    cwd: location.directory,
    arena,
    signal: abort.signal,
    sessionIdleTime: () => harness.info.time.idle,
    emit: (event) => events.push(event),
    reconcile: async () => ({ info: harness.info, history: harness.history }),
    scheduleReconcile: () => undefined,
    clearPermissions: async () => undefined,
    reportReconciliationError: (error) => {
      throw error;
    },
  });
  const steer = async (text: string) => {
    if (!turns.id) {
      await turns.startTurn("Work");
      await expect.poll(() => calls.length).toBe(1);
      calls.length = 0;
    }
    const result = await turns.steerActiveTurn([{ type: "text", text }], {
      expectedTurnId: turns.id!,
      clientMessageId: "steer",
    });
    expect(result).toEqual({ status: "accepted" });
    return calls.splice(0);
  };
  const eventTypes = () => events.map((event) => event.type);
  return { turns, calls, eventTypes, steer };
}

describe("slash commands in a steer", () => {
  test("run as they do when they start a turn", async () => {
    const { steer } = start(false);
    expect(await steer("/compact")).toEqual([
      ["compact", { sessionID: "session", delivery: "steer" }],
    ]);
    expect(await steer("/review main")).toEqual([
      [
        "command",
        { sessionID: "session", name: "review", text: "main", files: [], delivery: "steer" },
      ],
    ]);
    expect(await steer("/tidy the tests")).toMatchObject([
      ["prompt", { text: "the tests", skills: [{ id: "tidy" }], delivery: "steer" }],
    ]);
  });

  test("leave text that only starts with a slash alone", async () => {
    const { steer } = start(true);
    for (const text of ["/usr/bin/python fails", "/unknown thing"]) {
      const [[kind, input]] = await steer(text);
      expect([kind, input]).toMatchObject(["prompt", { text, delivery: "steer" }]);
      expect(input).not.toHaveProperty("metadata.arenaCommand");
    }
  });
});

describe("slash commands on the Arena engine", () => {
  test("go as prompts, which the engine assigns a model and expands", async () => {
    const { turns, calls, steer } = start(true);
    await turns.startTurn("/goal Make the tests pass", { clientMessageId: "first" });
    await expect
      .poll(() => calls.splice(0))
      .toEqual([
        [
          "prompt",
          {
            sessionID: "session",
            text: "/goal Make the tests pass",
            files: [],
            metadata: { paseoClientMessageId: "first", arenaCommand: true },
          },
        ],
      ]);
    expect(await steer("/review")).toMatchObject([
      ["prompt", { text: "/review", delivery: "steer", metadata: { arenaCommand: true } }],
    ]);
    expect(await steer("/goal pause")).toMatchObject([
      ["command", { name: "goal", text: "pause", delivery: "steer" }],
    ]);
  });

  test("end the turn of a goal change that started nothing", async () => {
    const { turns, calls, eventTypes } = start(true);
    await turns.startTurn("/goal clear");
    await expect.poll(eventTypes).toEqual(["turn_started", "turn_completed"]);
    expect(calls).toMatchObject([["command", { name: "goal", text: "clear" }]]);
    expect(turns.id).toBeUndefined();
  });
});
