import { afterEach, describe, expect, test } from "vitest";
import { noteArenaTermsRefusal } from "../../../../accounts/control-plane-outcomes.js";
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
    // The engine admits no message for a command that only changes the goal.
    if (input.metadata?.arenaCommand && /^\/goal "?(pause|clear)"?$/.test(input.text)) {
      return null as unknown as Awaited<ReturnType<V2Api["session"]["prompt"]>>;
    }
    harness.startExecution();
    return {} as Awaited<ReturnType<V2Api["session"]["prompt"]>>;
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
  return { turns, calls, events, eventTypes, steer, harness };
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

  test("send nothing once the turn ended during the command's lookup", async () => {
    const { turns, calls, harness } = start(true);
    await turns.startTurn("Work");
    await expect.poll(() => calls.length).toBe(1);
    calls.length = 0;
    const list = harness.api.command.list;
    harness.api.command.list = async (input) => {
      turns.close();
      return list(input);
    };
    const options = { expectedTurnId: turns.id!, clientMessageId: "steer" };
    expect(await turns.steerActiveTurn([{ type: "text", text: "/review" }], options)).toEqual({
      status: "unavailable",
    });
    expect(calls).toEqual([]);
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
      ["prompt", { text: "/goal pause", delivery: "steer", metadata: { arenaCommand: true } }],
    ]);
  });
});

describe("a goal change that starts nothing", () => {
  for (const arena of [true, false]) {
    test(`ends its turn ${arena ? "on the Arena engine" : "on OpenCode"}`, async () => {
      for (const text of ["clear", '"clear"']) {
        const { turns, calls, eventTypes } = start(arena);
        await turns.startTurn(`/goal ${text}`);
        await expect.poll(eventTypes).toEqual(["turn_started", "turn_completed"]);
        expect(calls).toMatchObject([
          arena ? ["prompt", { text: `/goal ${text}` }] : ["command", { name: "goal", text }],
        ]);
        expect(turns.id).toBeUndefined();
      }
    });
  }
});

describe("a prompt the Arena engine refuses", () => {
  async function refusedTurn(arena: boolean, beforeRefusal: () => void) {
    const { turns, events, harness } = start(arena);
    harness.api.session.prompt = async () => {
      beforeRefusal();
      throw new Error("Arena refused this turn");
    };
    await turns.startTurn("Work");
    await expect.poll(() => events.at(-1)?.type).toBe("turn_failed");
    return events.at(-1);
  }

  test("names the terms when the control plane refused the assignment for them", async () => {
    expect(await refusedTurn(true, noteArenaTermsRefusal)).toMatchObject({
      error: "Accept the current Terms of Service and Privacy Policy to continue.",
    });
  });

  test("keeps the engine's words for any other refusal", async () => {
    noteArenaTermsRefusal();
    expect(await refusedTurn(true, () => undefined)).toMatchObject({
      error: "Arena refused this turn",
    });
    expect(await refusedTurn(false, noteArenaTermsRefusal)).toMatchObject({
      error: "Arena refused this turn",
    });
  });
});
