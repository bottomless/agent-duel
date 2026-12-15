import { Effect } from "effect"
import { Plugin } from "@opencode/core/plugin"
import { Skill } from "@opencode/core/skill"
import type { SessionMessage } from "@opencode/schema/session-message"
import { replaceWords, splitMessage } from "./message-attachments"

/**
 * A message that starts with `/name` loads the skill of that name: Core gets the skill's ID and only
 * the words after it. The daemon does the same for single-agent messages, with the same sentence
 * (`packages/server/src/server/agent/providers/opencode/v2/commands.ts`), and reads a kept battle's.
 */
const TYPED_SKILL = /^\/(\S+)(?:\s+([\s\S]*))?$/
const withoutWords = (id: string) => `Use the ${id} skill.`

type Prompt = { readonly text: string; readonly metadata: Record<string, unknown> | undefined }

/** Looks the skill up where the prompt runs, so each side loads it from its own worktree. */
export const selectTypedSkill = Effect.fn("ArenaSession.selectTypedSkill")(function* (prompt: Prompt) {
  const typed = splitMessage(prompt.text, prompt.metadata).words.match(TYPED_SKILL)
  const name = typed?.[1]
  if (!name) return { ...prompt, skills: undefined }
  yield* Plugin.awaitActivation
  const skill = yield* (yield* Skill.Service).get(Skill.ID.make(name))
  if (!skill) return { ...prompt, skills: undefined }
  return {
    ...replaceWords(prompt.text, prompt.metadata, typed[2] || withoutWords(skill.id)),
    skills: [{ id: skill.id }],
  }
})

// A skill with a `mention` is named inside the text already.
const typedSkillOf = (skills: SessionMessage.User["skills"]) => skills?.find((skill) => !skill.mention)?.id

/** The user's words as they typed them, with the skill's name in front. */
export function typedWords(words: string, skills: SessionMessage.User["skills"]) {
  const id = typedSkillOf(skills)
  if (!id) return words
  return !words || words === withoutWords(id) ? `/${id}` : `/${id} ${words}`
}

/** Undoes `typedWords`, for a part that is written back to its stored message. */
export function storedWords(typed: string, skills: SessionMessage.User["skills"]) {
  const id = typedSkillOf(skills)
  if (!id || !typed.startsWith(`/${id}`)) return typed
  return typed.slice(id.length + 1).trimStart() || withoutWords(id)
}
