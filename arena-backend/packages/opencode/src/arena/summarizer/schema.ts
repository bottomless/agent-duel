import { Schema } from "effect"
import type { SessionMessage } from "@opencode/schema/session-message"

export const Tool = Schema.Struct({
  type: Schema.Literal("tool"),
  id: Schema.String,
  name: Schema.String,
  status: Schema.Literals(["streaming", "running", "completed", "error"]),
  input: Schema.Unknown,
  output: Schema.String,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
})
export const Message = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  createdAt: Schema.Number,
  parts: Schema.Array(Schema.Union([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }), Tool])),
})
export const Conversation = Schema.Struct({
  id: Schema.String,
  turnID: Schema.String,
  state: Schema.Literals(["idle", "running", "failed"]),
  error: Schema.NullOr(Schema.String),
  messages: Schema.Array(Message),
})
export type Conversation = typeof Conversation.Type

export interface ConversationDocument {
  _id: string
  chatID: string
  turnID: string
  sessionID: string
  comparisonID?: string
  comparisonCreatedAt?: Date
  runIDs: { a: string; b: string }
  commits: { base: string; a: string; b: string }
  promptVersion: string
  engineVersion: string
  access: "read_only"
  directory: string
  system: string
  request: string
  summary: string
  state: "idle" | "running" | "failed"
  error: string | null
  submissions: string[]
  createdAt: Date
  updatedAt: Date
}

export interface MessageDocument {
  _id: string
  conversationID: string
  chatID: string
  turnID: string
  sessionID: string
  message: typeof SessionMessage.Info.Encoded
  updatedAt: Date
}

export interface CallDocument {
  _id: string
  conversationID: string
  chatID: string
  turnID: string
  sessionID: string
  model: string | null
  provider: string | null
  reasoningEffort: string | null
  promptVersion: string
  system: string
  status: number
  createdAt: Date
}
