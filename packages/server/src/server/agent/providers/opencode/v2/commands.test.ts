import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import type { AgentPromptInput } from "../../../agent-sdk-types.js";
import { OpenCodeV2AgentClient } from "./agent.js";
import { typedWords } from "./commands.js";
import type { V2Api } from "./api.js";
import { V2Harness } from "../test-utils/v2-harness.js";

type SentPrompt = Parameters<V2Api["session"]["prompt"]>[0];

const upload = {
  type: "uploaded_file" as const,
  id: "upload_1",
  fileName: "a.txt",
  mimeType: "text/plain",
  size: 1,
  path: "/u/a.txt",
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** A session whose engine has the commands `goal` and `review`, and the skills `tdd` and `review`. */
async function openSession() {
  const harness = new V2Harness();
  harness.autoComplete = false;
  const location = { directory: "/tmp/project" } as Awaited<
    ReturnType<V2Api["command"]["list"]>
  >["location"];
  harness.api.command.list = async () => ({
    location,
    data: [
      { name: "goal", template: "" },
      { name: "review", template: "" },
    ],
  });
  harness.api.skill.list = async () => ({
    location,
    data: ["tdd", "review"].map((id) => ({ id, name: id, path: `/s/${id}/SKILL.md`, content: "" })),
  });
  const sent: SentPrompt[] = [];
  const prompt = harness.prompt;
  harness.prompt = async (input, options) => {
    sent.push(input);
    await prompt(input, options);
  };
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    runtime: harness.runtime,
    arenaMode: true,
  });
  const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
  closers.push(() => session.close());
  const steer = async (text: AgentPromptInput) => {
    const { turnId } = await session.startTurn("Start work");
    await expect.poll(() => sent.length).toBe(1);
    if (!session.steerActiveTurn) throw new Error("OpenCode v2 must support steering");
    return session.steerActiveTurn(text, { expectedTurnId: turnId });
  };
  return { session, sent, steer };
}

describe("typed commands and skills", () => {
  test("lists a skill in place of the blocked command of the same name", async () => {
    const { session } = await openSession();
    const listed = (await session.listCommands?.())?.map(({ name, kind }) => ({ name, kind }));
    expect(listed).toEqual([
      { name: "compact", kind: "command" },
      { name: "summarize", kind: "command" },
      { name: "goal", kind: "command" },
      { name: "review", kind: "skill" },
      { name: "tdd", kind: "skill" },
    ]);
  });

  test("loads a skill for a message that starts a turn and for a steer", async () => {
    const first = await openSession();
    await first.session.startTurn("/tdd fix it");
    await expect
      .poll(() => first.sent)
      .toMatchObject([{ text: "fix it", skills: [{ id: "tdd" }] }]);

    const second = await openSession();
    await expect(second.steer([{ type: "text", text: "/tdd fix it" }, upload])).resolves.toEqual({
      status: "accepted",
    });
    const steered = second.sent[1];
    expect(steered).toMatchObject({ delivery: "steer", skills: [{ id: "tdd" }] });
    expect(steered?.text.startsWith("fix it\nUploaded file: a.txt")).toBe(true);
    expect(steered?.metadata).toMatchObject({
      arenaAttachments: { words: { start: 0, end: 6 }, items: [{ start: 7 }] },
    });
  });

  test("refuses a blocked command without sending it", async () => {
    const first = await openSession();
    const events: unknown[] = [];
    first.session.subscribe((event) => events.push(event));
    await first.session.startTurn("/compact");
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "turn_failed",
          error: "/compact isn't available in Agent Duel yet.",
        }),
      );
    expect(first.sent).toEqual([]);

    const second = await openSession();
    await expect(second.steer("/goal ship it")).rejects.toThrow(
      "/goal isn't available in Agent Duel yet.",
    );
    expect(second.sent).toHaveLength(1);
  });

  test("sends a path and an unknown word as text", async () => {
    const { steer, sent } = await openSession();
    await steer("/usr/bin/python fails");
    expect(sent[1]?.text).toBe("/usr/bin/python fails");
    expect(sent[1]?.skills).toBeUndefined();
  });

  test("shows a skill message as the user typed it", () => {
    const skills = [{ id: "tdd", name: "tdd" }];
    expect(typedWords("fix it", skills)).toBe("/tdd fix it");
    expect(typedWords("Use the tdd skill.", skills)).toBe("/tdd");
    expect(typedWords("fix it", undefined)).toBe("fix it");
  });
});
