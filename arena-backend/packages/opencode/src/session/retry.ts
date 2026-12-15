import { SessionV1 } from "@opencode/schema/v1/session"
import { Cause, Clock, Duration, Effect, Schedule, Schema } from "effect"
import { iife } from "@/util/iife"
import { isRecord } from "@/util/record"
import {
  readNetworkUnavailable,
  readPaymentError,
  readSessionRejected,
  SESSION_REJECTED_RETRY_MESSAGE,
  TERMS_WAIT_MESSAGE,
  readTermsRequired,
} from "@agent-duel/arena-service/request-error"

export type Err = NonNullable<SessionV1.Assistant["error"]>

export const GO_UPSELL_MESSAGE = "Free usage exceeded, subscribe to Go"
export const GO_UPSELL_URL = "https://opencode.ai/go"
export type RetryReason = "free_tier_limit" | "account_rate_limit" | (string & {})

export type Retryable = {
  message: string
  action?: {
    reason: RetryReason
    provider: string
    title: string
    message: string
    label: string
    link?: string
  }
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
export const RETRY_MAX_DELAY = 2_147_483_647 // max 32-bit signed integer for setTimeout
const ARENA_RETRY_MAX_ATTEMPTS = 8
const ARENA_RETRY_WINDOW_MS = 120_000
// Short enough that a contestant resumes within seconds of Wi-Fi reconnecting after sleep.
const ARENA_OFFLINE_MAX_DELAY_MS = 10_000
/** The retry status while an Arena contestant waits for the network. The app labels it by this text. */
export const ARENA_OFFLINE_MESSAGE = "Waiting for network"

function cap(ms: number) {
  return Math.min(ms, RETRY_MAX_DELAY)
}

export function delay(attempt: number, error?: SessionV1.APIError) {
  if (error) {
    const headers = error.data.responseHeaders
    if (headers) {
      const retryAfterMs = headers["retry-after-ms"]
      if (retryAfterMs) {
        const parsedMs = Number.parseFloat(retryAfterMs)
        if (!Number.isNaN(parsedMs)) {
          return cap(parsedMs)
        }
      }

      const retryAfter = headers["retry-after"]
      if (retryAfter) {
        const parsedSeconds = Number.parseFloat(retryAfter)
        if (!Number.isNaN(parsedSeconds)) {
          // convert seconds to milliseconds
          return cap(Math.ceil(parsedSeconds * 1000))
        }
        // Try parsing as HTTP date format
        const parsed = Date.parse(retryAfter) - Date.now()
        if (!Number.isNaN(parsed) && parsed > 0) {
          return cap(Math.ceil(parsed))
        }
      }

      return cap(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1))
    }
  }

  return cap(Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS))
}

function arenaDelay(attempt: number, error: SessionV1.APIError | undefined, now: number) {
  const fallback = Math.min(RETRY_INITIAL_DELAY * RETRY_BACKOFF_FACTOR ** (attempt - 1), RETRY_MAX_DELAY_NO_HEADERS)
  const headers = error?.data.responseHeaders
  const milliseconds = headers?.["retry-after-ms"]?.trim()
  if (milliseconds && /^\d+(?:\.\d+)?$/.test(milliseconds)) {
    const value = Number(milliseconds)
    if (Number.isFinite(value)) return Math.max(fallback, Math.ceil(value))
  }
  const seconds = headers?.["retry-after"]?.trim()
  if (seconds) {
    if (/^\d+(?:\.\d+)?$/.test(seconds)) {
      const value = Number(seconds)
      if (Number.isFinite(value)) return Math.max(fallback, Math.ceil(value * 1000))
    }
    const date = Date.parse(seconds)
    if (Number.isFinite(date)) return Math.max(fallback, date - now)
  }
  return fallback
}

/** Whether an Arena request failed because this machine is offline (`arena_network_unavailable`). */
function networkUnavailable(error: Err) {
  return (
    Schema.is(SessionV1.APIError.Schema)(error) &&
    error.data.statusCode === 503 &&
    readNetworkUnavailable(error.data.responseBody)
  )
}

/** Whether the control plane refused the user's session (`arena_session_rejected`). */
function sessionRejected(error: Err) {
  return (
    Schema.is(SessionV1.APIError.Schema)(error) &&
    error.data.statusCode === 401 &&
    readSessionRejected(error.data.responseBody)
  )
}

function termsRequired(error: Err) {
  return (
    Schema.is(SessionV1.APIError.Schema)(error) &&
    error.data.statusCode === 403 &&
    readTermsRequired(error.data.responseBody)
  )
}

export function retryable(error: Err, provider: string) {
  // context overflow errors should not be retried
  if (Schema.is(SessionV1.ContextOverflowError.Schema)(error)) return undefined
  if (provider === "arena" && networkUnavailable(error)) return { message: ARENA_OFFLINE_MESSAGE }
  if (provider === "arena" && termsRequired(error)) return { message: TERMS_WAIT_MESSAGE }
  if (provider === "arena" && sessionRejected(error)) return { message: SESSION_REJECTED_RETRY_MESSAGE }
  if (Schema.is(SessionV1.APIError.Schema)(error)) {
    const status = error.data.statusCode
    if (provider === "arena" && status === 402) {
      if (readPaymentError(error.data.responseBody) !== "arena_temporary_budget") return undefined
      return { message: "The agent is temporarily unavailable. Retrying shortly." }
    }
    // 5xx errors are transient server failures and should always be retried,
    // even when the provider SDK doesn't explicitly mark them as retryable.
    if (!error.data.isRetryable && !(status !== undefined && status >= 500)) return undefined
    if (error.data.responseBody?.includes("FreeUsageLimitError")) {
      return {
        message: GO_UPSELL_MESSAGE,
        action: {
          reason: "free_tier_limit",
          provider,
          title: "Free limit reached",
          message: "Subscribe to OpenCode Go for reliable access to the best open-source models, starting at $5/month.",
          label: "subscribe",
          link: GO_UPSELL_URL,
        },
      }
    }
    if (error.data.responseBody?.includes("GoUsageLimitError")) {
      const body = parseJSON(error.data.responseBody)
      const workspace = str(body?.metadata?.workspace)
      const limitName = str(body?.metadata?.limitName)
      const retryAfter = num(error.data.responseHeaders?.["retry-after"])
      const resetIn = iife(() => {
        if (retryAfter === undefined) return ""
        const seconds = Math.max(0, Math.ceil(retryAfter))
        const days = Math.floor(seconds / 86_400)
        const hours = Math.floor((seconds % 86_400) / 3_600)
        const minutes = Math.ceil((seconds % 3_600) / 60)
        const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"}`

        if (days > 0) return hours > 0 ? `${unit(days, "day")} ${unit(hours, "hour")}` : unit(days, "day")
        if (hours > 0) return minutes > 0 ? `${unit(hours, "hour")} ${unit(minutes, "minute")}` : unit(hours, "hour")
        return minutes > 0 ? unit(minutes, "minute") : "less than a minute"
      })

      const message = `${
        limitName ? `${limitName} usage limit` : "Usage limit"
      } reached. It will reset in ${resetIn}. To continue using this model now, enable usage from your available balance`

      const link = `https://opencode.ai/workspace/${workspace}/go`
      return {
        message: `${message} - ${link}`,
        action: {
          reason: "account_rate_limit",
          provider,
          title: "Go limit reached",
          message,
          label: "open settings",
          link,
        },
      }
    }
    return { message: error.data.message.includes("Overloaded") ? "Provider is overloaded" : error.data.message }
  }

  // Check for rate limit patterns in plain text error messages
  const msg = isRecord(error.data) ? error.data.message : undefined
  if (typeof msg === "string") {
    const lower = msg.toLowerCase()
    if (
      lower.includes("rate increased too quickly") ||
      lower.includes("rate limit") ||
      lower.includes("too many requests")
    ) {
      return { message: msg }
    }
  }

  const json = parseJSON(msg)
  if (!json || typeof json !== "object") return undefined
  const code = typeof json.code === "string" ? json.code : ""

  if (json.type === "error" && json.error?.type === "too_many_requests") {
    return { message: "Too Many Requests" }
  }
  if (code.includes("exhausted") || code.includes("unavailable")) {
    return { message: "Provider is overloaded" }
  }
  if (json.type === "error" && typeof json.error?.code === "string" && json.error.code.includes("rate_limit")) {
    return { message: "Rate Limited" }
  }
  return undefined
}

function str(value: unknown) {
  if (value === undefined || value === null) return ""
  return String(value)
}

function num(value: unknown) {
  const parsed = Number.parseFloat(str(value))
  if (Number.isNaN(parsed)) return undefined
  return parsed
}

function parseJSON(value: unknown) {
  return iife(() => {
    try {
      if (typeof value !== "string") return undefined
      return JSON.parse(value)
    } catch {
      return undefined
    }
  })
}

export function policy(opts: {
  provider: string
  parse: (error: unknown) => Err
  canRetryPayment?: () => boolean
  // Arena only: false once the attempt started a local tool, so a restart could repeat it.
  canRestart?: () => boolean
  set: (input: { attempt: number; message: string; action?: Retryable["action"]; next: number }) => Effect.Effect<void>
}) {
  return Schedule.fromStepWithMetadata(
    Effect.sync(() => {
      let paymentAttempts = 0
      let paymentWaitMs = 0
      let arenaAttempts = 0
      let offlineAttempts = 0
      let firstArenaFailure: bigint | undefined
      return (meta: Schedule.InputMetadata<unknown>) => {
        const error = opts.parse(meta.input)
        const retry = retryable(error, opts.provider)
        if (!retry) return Cause.done(meta.attempt)
        if (opts.provider === "arena" && opts.canRestart?.() === false) return Cause.done(meta.attempt)
        // Offline is not a failure of the request: it waits for as long as the network is gone,
        // spends no retry, and gives the next real failure a fresh window once the network is back.
        // A refused session waits the same way, for a new sign-in.
        if (
          opts.provider === "arena" &&
          (networkUnavailable(error) || sessionRejected(error) || termsRequired(error))
        ) {
          return Effect.gen(function* () {
            offlineAttempts += 1
            firstArenaFailure = undefined
            const wait = Math.min(
              RETRY_INITIAL_DELAY * RETRY_BACKOFF_FACTOR ** (offlineAttempts - 1),
              ARENA_OFFLINE_MAX_DELAY_MS,
            )
            yield* opts.set({
              attempt: meta.attempt,
              message: retry.message,
              next: (yield* Clock.currentTimeMillis) + wait,
            })
            return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
          })
        }
        offlineAttempts = 0
        return Effect.gen(function* () {
          const apiError = Schema.is(SessionV1.APIError.Schema)(error) ? error : undefined
          const payment = opts.provider === "arena" && apiError?.data.statusCode === 402
          if (payment && opts.canRetryPayment?.() === false) return yield* Cause.done(meta.attempt)
          const arena = opts.provider === "arena"
          const attempt = arena ? arenaAttempts + 1 : meta.attempt
          const now = yield* Clock.currentTimeMillis
          const wait = arena ? arenaDelay(attempt, apiError, now) : delay(attempt, apiError)
          if (arena) {
            const monotonicNow = yield* Clock.currentTimeNanos
            firstArenaFailure ??= monotonicNow
            const elapsed = Number(monotonicNow - firstArenaFailure) / 1_000_000
            if (
              arenaAttempts >= ARENA_RETRY_MAX_ATTEMPTS ||
              elapsed >= ARENA_RETRY_WINDOW_MS ||
              wait > ARENA_RETRY_WINDOW_MS - elapsed
            ) {
              return yield* Cause.done(meta.attempt)
            }
          }
          if (payment) {
            if (paymentAttempts >= 3 || !Number.isFinite(wait) || wait < 0 || paymentWaitMs + wait > 120_000) {
              return yield* Cause.done(meta.attempt)
            }
            paymentAttempts += 1
            paymentWaitMs += wait
          }
          if (arena) arenaAttempts += 1
          yield* opts.set({
            attempt: meta.attempt,
            message: retry.message,
            action: retry.action,
            next: now + wait,
          })
          return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
        })
      }
    }),
  )
}

export * as SessionRetry from "./retry"
