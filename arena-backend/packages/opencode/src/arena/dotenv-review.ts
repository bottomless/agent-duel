import { DotenvReviewError, type DotenvReview } from "./research-snapshot/environment"
import type { ArenaBackend } from "./backend"

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Asks the backend which `.env` values a research snapshot may upload (`dotenv-review` in
 * arena-service). Only the hosted control plane collects snapshots, so this runs on its key.
 */
export const dotenvReviewer = (backend: () => ArenaBackend | undefined): DotenvReview => async (files) => {
  const target = backend()
  if (!target) throw new DotenvReviewError(401, "Arena credentials are unavailable")
  let response: Response
  try {
    response = await target.fetch(`${target.url}/api/arena/dotenv-review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files }),
      signal: AbortSignal.timeout(120_000),
    })
  } catch {
    throw new DotenvReviewError(0, "Arena .env review could not reach the backend")
  }
  if (!response.ok) throw new DotenvReviewError(response.status, `Arena .env review failed with status ${response.status}`)
  const body: unknown = await response.json().catch(() => undefined)
  if (!record(body) || !record(body.keep)) throw new DotenvReviewError(502, "Arena .env review answered no list")
  const keep: Record<string, string[]> = {}
  for (const [path, names] of Object.entries(body.keep)) {
    if (Array.isArray(names)) keep[path] = names.filter((name): name is string => typeof name === "string")
  }
  return { keep }
}
