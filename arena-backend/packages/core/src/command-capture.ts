export * as CommandCapture from "./command-capture.js"

import type { PromptInput } from "@opencode/schema/prompt-input"
import type { Session } from "@opencode/schema/session"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, DateTime, Effect } from "effect"

// Agent Duel vendor patch: a command sends its own prompt under an ID of its own, with its own model. Arena needs the
// text instead: a battle sends it to each side under the ID its vote, steers and Retry are keyed on, and a Battle off
// prompt needs the same for its model assignment. While a command runs with a capture, `ctx.session` records what the
// command would send to that session and sends nothing (`plugin/host.ts`).

/** What a command would have sent. */
export interface Message {
  readonly text: string
  readonly files?: PromptInput.Prompt["files"]
  readonly agents?: PromptInput.Prompt["agents"]
  readonly skills?: PromptInput.Prompt["skills"]
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface Capture {
  readonly sessionID: Session.ID
  /** The round limit of a goal this command sets, instead of the plugin's own. */
  readonly goalRounds?: number
  message?: Message
  /** The agent the command switches to. Its model is dropped: Arena chooses the model. */
  agent?: string
  /** The command's own state change, for the caller to make once the message is sure to be sent. */
  commit?: Effect.Effect<void, unknown>
}

const Current = Context.Reference<Capture | undefined>("@opencode/CommandCapture", { defaultValue: () => undefined })

export const provide = (capture: Capture) => Effect.provideService(Current, capture)

/** The capture that takes this session's messages, if the calling command runs with one. */
export const forSession = (sessionID: Session.ID) =>
  Effect.map(Current, (capture) => (capture?.sessionID === sessionID ? capture : undefined))

const record = Effect.fnUntraced(function* (
  capture: Capture,
  input: Message & { readonly id?: SessionMessage.ID; readonly delivery?: SessionInbox.Delivery },
) {
  const { text, files, agents, skills, metadata } = input
  capture.message = { text, files, agents, skills, metadata }
  return {
    id: input.id ?? SessionMessage.ID.create(),
    sessionID: capture.sessionID,
    time: { created: yield* DateTime.now },
    delivery: input.delivery ?? ("steer" as const),
  }
})

export const prompt = (capture: Capture, input: Parameters<typeof record>[1]) =>
  record(capture, input).pipe(
    Effect.map((item) => SessionInbox.User.make({ ...item, type: "user", payload: { text: input.text } })),
  )

export const synthetic = (capture: Capture, input: Parameters<typeof record>[1]) =>
  record(capture, input).pipe(
    Effect.map((item) => SessionInbox.Synthetic.make({ ...item, type: "synthetic", payload: { text: input.text } })),
  )
