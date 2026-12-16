import { Command } from "@opencode/core/command"
import { Plugin } from "@opencode/core/plugin"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { Skill } from "@opencode/core/skill"
import { FSUtil } from "@opencode/util/fs-util"
import { relocateHostPaths } from "@/session/tool-execution-gate"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import type { ArenaPromptInput, ArenaPromptPart } from "./session-runtime/schema"
import { METADATA_KEY, type ContestantPrompt } from "./attachments"

/** Continuations a goal may send per side. A goal outside a battle keeps the goal plugin's own limit. */
export const BATTLE_GOAL_ROUNDS = 10

/** What a message that starts with `/` asks the engine for. Any other message is the text it is. */
export type ArenaCommand =
  | { readonly kind: "compact" }
  | { readonly kind: "skill"; readonly name: string; readonly id: Skill.ID }
  | {
      readonly kind: "command"
      readonly name: string
      readonly arguments: string
      /** The text is the same in every copy of the project, so the checkout's expansion serves both sides. */
      readonly portable: boolean
    }

/**
 * Whether the checkout's expansion serves both sides. A skill's does: both sides load the checkout's
 * skills, and its text names only the skill's own files.
 */
export const isPortable = (command: ArenaCommand) =>
  command.kind === "skill" || (command.kind === "command" && command.portable)

/** What a command sends to one session. */
export type CommandExpansion = {
  /** Absent for a command that only changes state, such as `/goal pause`. */
  readonly message?: {
    readonly text: string
    readonly files?: ArenaPromptInput["files"]
    readonly metadata?: Readonly<Record<string, unknown>>
  }
  readonly agent?: string
  /** The goal this command sets or resumes, which the battle then waits for. */
  readonly goalID?: string
  /** The command's own state change, made just before its message is sent. */
  readonly commit: Effect.Effect<void, Error>
}

const asError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))

export function parse(text: string) {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text)
  return match ? { name: match[1], arguments: match[2] ?? "" } : undefined
}

/**
 * The command, skill or compaction the message's first word names in the current location. Only an
 * exact name counts: `/usr/bin/python fails` is a sentence, and goes out as one.
 */
export const resolve = Effect.fn("ArenaCommand.resolve")(function* (text: string) {
  const parsed = parse(text)
  if (!parsed) return undefined
  const { name } = parsed
  if (name === "compact" || name === "summarize") return { kind: "compact" } satisfies ArenaCommand
  yield* Plugin.awaitActivation
  const command = yield* (yield* Command.Service).inspect(name)
  if (command?.detached) {
    return yield* Effect.fail(
      new Error(`/${name} comes from a project plugin, and Agent Duel cannot run its commands.`),
    )
  }
  if (command) {
    return { kind: "command", name, arguments: parsed.arguments, portable: command.portable } satisfies ArenaCommand
  }
  const skill = (yield* (yield* Skill.Service).list()).find((item) => item.id === name)
  return skill ? ({ kind: "skill", name, id: skill.id } satisfies ArenaCommand) : undefined
})

/** Run a command for a session without sending anything, in the location whose files it may read. */
export const expand = Effect.fn("ArenaCommand.expand")(function* (input: {
  readonly sessionID: Session.ID
  readonly command: Exclude<ArenaCommand, { kind: "compact" }>
  readonly goalRounds?: number
}) {
  yield* Plugin.awaitActivation
  if (input.command.kind === "skill") return yield* expandSkill(input.command)
  const expanded = yield* (yield* Command.Service)
    .expand({
      name: input.command.name,
      invocation: { sessionID: input.sessionID, prompt: { text: input.command.arguments }, delivery: "steer" },
      goalRounds: input.goalRounds,
    })
    .pipe(Effect.mapError(asError))
  const metadata = expanded.message?.metadata
  const goalID = metadata?.source === "goal" && typeof metadata.goalID === "string" ? metadata.goalID : undefined
  return {
    ...(expanded.message ? { message: { text: expanded.message.text, files: expanded.message.files, metadata } } : {}),
    agent: expanded.agent,
    goalID,
    commit: expanded.commit.pipe(Effect.mapError(asError)),
  } satisfies CommandExpansion
})

/**
 * A skill as text, rather than as Core's skill attachment: that names the skill's files in the
 * checkout, and a side must read its own copies.
 */
const expandSkill = Effect.fnUntraced(function* (command: Extract<ArenaCommand, { kind: "skill" }>) {
  const skills = yield* Skill.Service
  const skill = yield* skills.get(command.id)
  if (!skill) return yield* Effect.fail(new Error(`The ${command.name} skill is no longer available.`))
  const content = yield* skills.instructions(skill.id).pipe(Effect.mapError(asError))
  const { output } = yield* Skill.prepare(
    yield* FSUtil.Service,
    { ...skill, content },
    yield* skills.files(skill.id),
  ).pipe(Effect.mapError(asError))
  return {
    message: { text: `Use the ${command.name} skill.\n\n${output}` },
    commit: Effect.void,
  } satisfies CommandExpansion
})

/** `/goal pause` or `/goal clear`: a state change that sends nothing and waits behind no step. */
export function goalControl(command: ArenaCommand | undefined) {
  // A project can define its own `/goal`, whose text is an ordinary command's.
  if (command?.kind !== "command" || command.name !== "goal" || !command.portable) return undefined
  const control = GoalPlugin.unquote(command.arguments.trim()).toLowerCase()
  return control === "pause" || control === "clear" || control === "resume" ? control : undefined
}

/**
 * The parts for a message whose command text follows what the user typed. The text is a tagged part
 * like an attachment's, so the model reads it and the thread, the queue and the chat show the typed
 * words. `host` is the checkout the text may name, which a side must read as its own worktree.
 */
export function commandParts(
  parts: readonly ArenaPromptPart[],
  name: string,
  text: string,
  directory?: { readonly host: string; readonly worktree: string },
): ArenaPromptPart[] {
  const item: ArenaPromptPart = {
    type: "text",
    text: directory ? relocateHostPaths(text, directory.host, directory.worktree) : text,
    metadata: { [METADATA_KEY]: { label: `/${name}`, kind: "command" } },
  }
  const [words, ...rest] = parts
  return words?.type === "text" && words.metadata?.[METADATA_KEY] === undefined
    ? [words, item, ...rest]
    : [item, ...parts]
}

/** A prompt with its command's text, as one side receives it. */
export function expandedPrompt(
  prompt: ContestantPrompt,
  command: ArenaCommand,
  expansion: CommandExpansion | undefined,
  directory: { readonly host: string; readonly worktree: string },
): ContestantPrompt {
  if (command.kind === "compact" || !expansion?.message) return prompt
  return {
    ...prompt,
    parts: commandParts(prompt.parts, command.name, expansion.message.text, directory),
    files: expansion.message.files,
    metadata: expansion.message.metadata,
    agent: expansion.agent,
  }
}

const JUDGE_INSTRUCTION_CHARS = 8_000

/** What the judge is told a command asked for: it sees only the user's words otherwise. */
export function describeForJudge(prompt: string, instructions: string | undefined) {
  const name = parse(prompt)?.name
  if (!instructions || !name) return undefined
  return `- Instructions that \`/${name}\` gave both contestants:\n${instructions.slice(0, JUDGE_INSTRUCTION_CHARS)}`
}

export * as ArenaCommands from "./command"
