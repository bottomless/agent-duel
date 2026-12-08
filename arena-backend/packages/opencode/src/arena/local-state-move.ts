import type { BattleState } from "./domain"

/**
 * What a send refused while a checkout's `.agent-duel` waits to move out of OneDrive tells the
 * person sending (`LocalStateMovingError`). The move renames the whole folder, so it waits for
 * every chat in the checkout; each refusal names the chat that holds it and what frees it. A
 * refusal that only says "still working" left people waiting on a battle that waited for their
 * vote.
 */

/** States in which a battle waits for the person, not for an agent or for Agent Duel. */
const WAITS_FOR_YOU: ReadonlySet<BattleState> = new Set<BattleState>([
  "awaiting_stop_resolution",
  "creation_failed",
  "finalization_failed",
  "application_failed",
  "canonicalization_failed",
])

const PROMPT_CHARS = 60

/**
 * The name a refusal gives a chat: by the prompt of its latest battle, which the chat shows. The
 * title in the sidebar lives in the daemon and can change after the first prompt (the engine's
 * own canonical sessions stay untitled), so a refusal never claims to quote it.
 */
export function chatLabel(prompt: string | undefined) {
  const line = prompt
    ?.split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean)
    ?.replace(/\s+/g, " ")
  if (!line) return "another chat"
  const shown = line.length > PROMPT_CHARS ? `${line.slice(0, PROMPT_CHARS).trimEnd()}…` : line
  return `the chat where you sent "${shown}"`
}

/** A detail can open with a label, which starts in lower case. */
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** A chat in the checkout whose battle holds the move, by the battle's state. */
export function battleDetail(label: string, state: BattleState | undefined) {
  if (state === "awaiting_vote")
    return `A battle in ${label} is waiting for your vote. Vote in that chat or archive it, then send again.`
  if (state && WAITS_FOR_YOU.has(state))
    return `A battle in ${label} is waiting for you. Finish it in that chat or archive the chat, then send again.`
  return `A battle in ${label} is still running. Send again once it finishes.`
}

/** A chat that stays blocked after its checkout was looked at again. */
export function blockedDetail(label: string, reason: string | undefined) {
  return sentence(
    `${label} is blocked${reason ? `: ${reason.replace(/\.$/, "")}` : ""}. Fix it or archive that chat, then send again.`,
  )
}

/**
 * A chat whose worktrees `releaseChatEnvironments` kept, by the reason it gave. Reasons it may
 * add later fall back to a retry, which the engine runs every few minutes anyway.
 */
export function keptDetail(label: string, reason: string) {
  return sentence(keptText(label, reason))
}

function keptText(label: string, reason: string) {
  switch (reason) {
    case "the app shows the chat":
      return `${label} is open in the app. Close it and send again.`
    case "the chat's agent is working":
    case "a send to the chat is waiting":
    case "a send to the chat is starting":
      return `The agent in ${label} is working. Send again once it finishes.`
    case "its worktrees are being prepared":
      return `${label} is still preparing its worktrees. Send again in a minute.`
    case "a terminal is open in one of its worktrees":
      return `A terminal is open in a battle worktree of ${label}. Close it and send again.`
    case "the retained winner has changes its result does not hold":
      return `The last winner in ${label} has changes that aren't in its result. Send your next battle from that chat, or archive it, then send again.`
    case "its services could not be stopped":
      return `A server a battle started in ${label} could not be stopped. Stop it and send again.`
    default:
      return `${label} is still busy. Send again in a few minutes.`
  }
}

/** A move `moveToFallback` postponed, or one that failed, by its reason. */
export function postponedDetail(reason: string) {
  return reason.startsWith("OneDrive is still syncing")
    ? "OneDrive is still syncing that folder. Send again in a minute or two."
    : "The move failed, and Agent Duel tries it again every few minutes. Send again later."
}
