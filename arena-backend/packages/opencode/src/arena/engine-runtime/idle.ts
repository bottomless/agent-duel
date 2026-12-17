import { Effect } from "effect"
import { makeParser } from "effect/encoding/Sse"
import type { SessionMessage } from "@opencode/core/session/message"
import { ArenaResponseRecovery } from "../response-recovery"

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** A main model request's session and the root session of its run. */
export type MainSession = { readonly sessionID: string; readonly rootSessionID: string }

// `streamDeadline` and `idleBudgetFetch` fail a request with these messages when the SSE chunk or
// header deadline passes. Heartbeat comments do not move either deadline.
const STREAM_TIMEOUT_MESSAGE = "SSE read timed out"
const HEADER_TIMEOUT_MESSAGE = "Response headers timed out"

// OpenAI-compatible finish reasons of a complete step: 1.x `stop` and `tool-calls`.
const NORMAL_FINISH = new Set(["stop", "tool_calls"])
// A non-null finish reason, in compact or spaced JSON.
const FINISH_VALUE = /"finish_reason"\s*:\s*"/

// Timed-out mid-stream SSE reads since the session's last normally finished response, as 1.x
// counted them (`ArenaResponseRecovery.count`: a user message or a complete response ends the
// sequence). Kept in memory: an engine restart marks the running turn interrupted, and nothing
// continues it without a new prompt, which ends the sequence in 1.x too.
const timeouts = new Map<string, number>()
// Consecutive pre-header timeouts since the session's last 2xx response (or prompt/run reset).
// Kept separate from `timeouts` so slow/stalled request delivery never spends the model-idle
// recovery budget, while still bounding how long a run can wait before failing.
const headerTimeouts = new Map<string, number>()
// Sessions whose main request is a retry after a mid-stream timeout, until that request's stream
// ends. After the last timeout it keeps the session until the run settles, so the pane never shows
// the session as working between the final timeout and the failure.
const recovering = new Map<string, number>()
// The run each counted session belongs to, so a settled run can drop all of its sessions.
const roots = new Map<string, string>()

function hasErrorMessage(error: unknown, message: string, depth = 0): boolean {
  if (depth > 4 || !(error instanceof Error)) return false
  return error.message === message || hasErrorMessage(error.cause, message, depth + 1)
}

function streamTimeoutError(error: unknown): boolean {
  return hasErrorMessage(error, STREAM_TIMEOUT_MESSAGE)
}

function headerTimeoutError(error: unknown): boolean {
  return hasErrorMessage(error, HEADER_TIMEOUT_MESSAGE)
}

/** True for a model request whose SSE stream went silent past the chunk deadline. */
export function idleTimeout(error: { readonly type: string; readonly message: string }) {
  const message = error.message.replace(/^Connection lost while reading the response: /, "")
  return error.type === "provider.transport" && message === STREAM_TIMEOUT_MESSAGE
}

/** True for a model request that received no response headers before the header deadline. */
export function headerTimeout(error: { readonly type: string; readonly message: string }) {
  const message = error.message.replace(/^Connection lost while reading the response: /, "")
  return error.type === "provider.transport" && message === HEADER_TIMEOUT_MESSAGE
}

/**
 * The note for a retry after a model stopped sending output. Core replays a cut answer only up to its last
 * local call that ran, so that is the partial reply the model can continue; text after it and calls that never
 * ran are not replayed, and the model starts again.
 */
export function idleRecoveryNote(message: SessionMessage.Info | undefined) {
  const continues =
    message?.type === "assistant" &&
    message.content.some(
      (part) =>
        part.type === "tool" &&
        part.executed !== true &&
        (part.time.ran !== undefined || part.state.status === "completed"),
    )
  return continues ? ArenaResponseRecovery.IDLE_CONTINUE : ArenaResponseRecovery.IDLE_RESTART
}

/** True for the failure that ends a turn whose mid-stream timeout budget is spent. */
export function idleExhausted(error: { readonly message: string }) {
  return error.message === ArenaResponseRecovery.IDLE_EXHAUSTED
}

/** True for the failure that ends a turn whose pre-header timeout budget is spent. */
export function headerTimeoutExhausted(error: { readonly message: string }) {
  return error.message === ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED
}

/** Ends the session's timeout sequences: a new prompt, or a normally finished response. */
export function resetIdleBudget(sessionID: string) {
  timeouts.delete(sessionID)
  headerTimeouts.delete(sessionID)
  recovering.delete(sessionID)
  roots.delete(sessionID)
}

/** Drops every session of a settled run: the root and its child agents. */
export function resetIdleRun(rootSessionID: string) {
  resetIdleBudget(rootSessionID)
  for (const [sessionID, root] of roots) if (root === rootSessionID) resetIdleBudget(sessionID)
}

/** Runs `effect`, then drops the run's timeout state however the effect ends. */
export function withIdleCleanup<A, E, R>(rootSessionID: string, effect: Effect.Effect<A, E, R>) {
  return effect.pipe(Effect.ensuring(Effect.sync(() => resetIdleRun(rootSessionID))))
}

/** The recovery attempt the session is running after a timeout, or undefined. */
export function idleRecovery(sessionID: string) {
  return recovering.get(sessionID)
}

function timedOut(sessionID: string, error: unknown) {
  if (!streamTimeoutError(error)) return error
  const count = (timeouts.get(sessionID) ?? 0) + 1
  timeouts.set(sessionID, count)
  if (count <= ArenaResponseRecovery.MAX_RECOVERIES) {
    recovering.set(sessionID, count)
    return error
  }
  // As in 1.x: three recoveries in a row, then the run ends with this neutral explanation. The label
  // stays (see `recovering`) until the run settles or a new prompt starts.
  timeouts.delete(sessionID)
  return new Error(ArenaResponseRecovery.IDLE_EXHAUSTED)
}

function headerTimedOut(sessionID: string, error: unknown) {
  if (!headerTimeoutError(error)) return timedOut(sessionID, error)
  const count = (headerTimeouts.get(sessionID) ?? 0) + 1
  headerTimeouts.set(sessionID, count)
  if (count <= ArenaResponseRecovery.MAX_HEADER_TIMEOUT_RETRIES) return error
  headerTimeouts.delete(sessionID)
  return new Error(ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED)
}

/**
 * Reads the finish of an OpenAI-compatible SSE stream without holding it: only the unfinished last
 * line is kept. A step is normal when its last finish reason is `stop` or `tool_calls` and no event
 * carries an error.
 */
function finishReader() {
  const decoder = new TextDecoder()
  let pending = ""
  let finish: string | undefined
  let failed = false
  const line = (text: string) => {
    if (!text.startsWith("data:")) return
    // Most deltas carry `"finish_reason":null`; parse only the events that can change the result.
    if (!text.includes('"error"') && !FINISH_VALUE.test(text)) return
    let event: unknown
    try {
      event = JSON.parse(text.slice(5))
    } catch {
      return
    }
    if (typeof event !== "object" || event === null) return
    if ("error" in event && event.error !== null && event.error !== undefined) failed = true
    if (!("choices" in event) || !Array.isArray(event.choices)) return
    for (const choice of event.choices as unknown[]) {
      if (typeof choice !== "object" || choice === null || !("finish_reason" in choice)) continue
      if (typeof choice.finish_reason === "string") finish = choice.finish_reason
    }
  }
  return {
    push(chunk: Uint8Array) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
      pending = lines.pop() ?? ""
      for (const text of lines) line(text.trim())
    },
    normal() {
      line((pending + decoder.decode()).trim())
      pending = ""
      return !failed && finish !== undefined && NORMAL_FINISH.has(finish)
    },
  }
}

/**
 * Fails a streamed SSE response with `SSE read timed out`, and aborts its request, once no event has
 * arrived for `ms`. Only parsed events move the deadline: chunks that carry only OpenRouter
 * `reasoning_details` keep a long thought alive, and keep-alive comments do not, so a stalled model
 * still times out. OpenCode 2.6 moved request deadlines into the AI package's executor, whose chunk
 * deadline moves on any bytes, comments included, so Arena's requests turn it off and keep this one.
 */
export function streamDeadline(send: Fetch, ms: number): Fetch {
  return async (input, init) => {
    const chunks = new AbortController()
    const signal = init?.signal ? AbortSignal.any([init.signal, chunks.signal]) : chunks.signal
    const res = await send(input, { ...init, signal })
    if (ms <= 0 || !res.body || !res.headers.get("content-type")?.includes("text/event-stream")) return res
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let deadline: number | undefined
    const parser = makeParser((event) => {
      if (event._tag === "Event") deadline = Date.now() + ms
    })
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const expires = deadline ?? Date.now() + ms
        deadline = expires
        const part = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
          const id = setTimeout(
            () => {
              const error = new Error(STREAM_TIMEOUT_MESSAGE)
              chunks.abort(error)
              void reader.cancel(error)
              reject(error)
            },
            Math.max(0, expires - Date.now()),
          )
          reader.read().then(
            (part) => {
              clearTimeout(id)
              resolve(part)
            },
            (error: unknown) => {
              clearTimeout(id)
              reject(error)
            },
          )
        })
        if (part.done) {
          controller.close()
          return
        }
        parser.feed(decoder.decode(part.value, { stream: true }))
        controller.enqueue(part.value)
      },
      async cancel(reason) {
        chunks.abort(reason)
        await reader.cancel(reason)
      },
    })
    return new Response(body, { headers: new Headers(res.headers), status: res.status, statusText: res.statusText })
  }
}

/**
 * Fails a request with `Response headers timed out`, and aborts it, when no response headers arrive within `ms`.
 */
export function headerDeadline(send: Fetch, ms: number): Fetch {
  if (ms <= 0) return send
  return async (input, init) => {
    const headers = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Rejected before the abort, which can make `send` reject first with an interruption of its own.
        const error = new Error(HEADER_TIMEOUT_MESSAGE)
        reject(error)
        headers.abort(error)
      }, ms)
    })
    const signal = init?.signal ? AbortSignal.any([init.signal, headers.signal]) : headers.signal
    return Promise.race([send(input, { ...init, signal }), deadline]).finally(() => clearTimeout(timer))
  }
}

/**
 * Counts the timeouts of main model requests (the ones `mainSession` returns a session for) against separate
 * pre-header and mid-stream recovery budgets. Title and compaction requests neither count nor end a recovery.
 * Exhausting either budget fails with `HEADER_TIMEOUT_EXHAUSTED` or `IDLE_EXHAUSTED`, which the retry hook does not
 * retry.
 *
 * The deadlines themselves (`headerDeadline`, `streamDeadline`) sit in Arena's transport, under the HTTP hooks, so the
 * proxy sees which one aborted a request. This count wraps the SDK's fetch instead: a timeout reaches it as the
 * executor's transport failure, and an exhausted budget fails the request with its own message, not one the executor
 * reports as a lost connection.
 */
export function idleBudgetFetch(
  send: Fetch,
  options: { readonly mainSession: (headers: Headers) => MainSession | undefined },
): Fetch {
  return async (input, init) => {
    const main = options.mainSession(
      new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
    )
    if (main) roots.set(main.sessionID, main.rootSessionID)
    const sessionID = main?.sessionID
    const response = await send(input, init).catch((error: unknown) => {
      throw sessionID ? headerTimedOut(sessionID, error) : error
    })
    // An error answer (offline, 5xx) neither counts nor ends either sequence.
    if (!sessionID || !response.ok) return response
    headerTimeouts.delete(sessionID)
    if (!response.body) {
      recovering.delete(sessionID)
      return response
    }
    const finish = finishReader()
    const reader = response.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const part = await reader.read().catch((error: unknown) => {
          throw timedOut(sessionID, error)
        })
        if (part.done) {
          // The recovery request is over. Only a complete step ends the sequence, as in 1.x; a
          // `length` cutoff or an in-stream error does not.
          if (finish.normal()) resetIdleBudget(sessionID)
          else recovering.delete(sessionID)
          controller.close()
          return
        }
        finish.push(part.value)
        controller.enqueue(part.value)
      },
      cancel: (reason) => reader.cancel(reason),
    })
    return new Response(body, { headers: response.headers, status: response.status, statusText: response.statusText })
  }
}

export * as ArenaEngineIdle from "./idle.js"
