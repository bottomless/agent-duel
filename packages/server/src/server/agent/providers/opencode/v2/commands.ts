import type { SessionMessageInfo } from "@opencode/client";
import { isBlockedCommand } from "@getpaseo/protocol/blocked-commands";

import { withoutPrefix, type PromptInput } from "./attachments.js";

import { waitForLocationReady } from "./readiness.js";

import type { V2Api } from "./api.js";

import type { AgentSlashCommand } from "../../../agent-sdk-types.js";

export async function commands(client: V2Api, directory: string): Promise<AgentSlashCommand[]> {
  const location = { directory };
  await waitForLocationReady({ client, location });
  const [configured, skills] = await Promise.all([
    client.command.list({ location }),
    client.skill.list({ location }),
  ]);
  const result = new Map<string, AgentSlashCommand>();
  for (const name of ["compact", "summarize"])
    result.set(name, {
      name,
      description: "Compact the current session",
      argumentHint: "",
      kind: "command",
    });
  for (const command of configured.data)
    result.set(command.name, {
      name: command.name,
      description: command.description ?? "",
      argumentHint: "",
      kind: "command",
    });
  // A skill replaces a command of the same name: commands are blocked, so the skill is what runs.
  for (const skill of skills.data)
    result.set(skill.id, {
      name: skill.id,
      description: skill.description ?? "",
      argumentHint: "",
      kind: "skill",
    });
  return [...result.values()];
}

// The battle engine stores a typed skill the same way, with the same sentence (arena-backend's
// session-runtime/message-skill.ts), so a kept battle's messages read back here too.
const withoutWords = (skill: string) => `Use the ${skill} skill.`;

/**
 * The prompt OpenCode gets for a message that may start with `/name`: a skill's ID with the words
 * after it. Any other `/word` is text. A blocked command is refused here for the senders that have
 * no composer, such as the CLI and schedules; the app refuses it before it sends.
 */
export async function resolveTypedCommand(
  client: V2Api,
  directory: string,
  input: PromptInput,
): Promise<PromptInput & { skills?: Array<{ id: string }> }> {
  const typed = input.text.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  if (!typed) return input;
  const selected = (await commands(client, directory)).find((item) => item.name === typed[1]);
  if (!selected) return input;
  if (isBlockedCommand(selected))
    throw new Error(`/${selected.name} isn't available in Agent Duel yet.`);
  const words = typed[2] ?? "";
  return {
    ...input,
    text: words || withoutWords(selected.name),
    skills: [{ id: selected.name }],
    attachments: withoutPrefix(input.attachments, input.text.length - words.length),
  };
}

/** The user's words as they typed them, with the skill's name in front. */
export function typedWords(
  words: string,
  skills: Extract<SessionMessageInfo, { type: "user" }>["skills"],
): string {
  // A skill with a `mention` is named inside the text already.
  const id = skills?.find((skill) => !skill.mention)?.id;
  if (!id) return words;
  return !words || words === withoutWords(id) ? `/${id}` : `/${id} ${words}`;
}
