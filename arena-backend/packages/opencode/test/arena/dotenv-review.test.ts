import { describe, expect, test } from "bun:test"
import type { ArenaBackend } from "../../src/arena/backend"
import { dotenvReviewer } from "../../src/arena/dotenv-review"
import { DotenvReviewError } from "../../src/arena/research-snapshot/environment"

const files = [{ path: ".env", variables: [{ name: "DATABASE_URL", value: "postgres://localhost/shop" }] }]

function backend(fetch: ArenaBackend["fetch"]): () => ArenaBackend {
  return () => ({ url: "https://control.test", fetch }) as ArenaBackend
}

async function status(promise: Promise<unknown>) {
  const error = await promise.then(() => undefined, (error: unknown) => error)
  return error instanceof DotenvReviewError ? error.status : "other"
}

describe("Arena .env reviewer", () => {
  test("posts the files to the backend's route and answers its names", async () => {
    let sent: { url: string; body: unknown } | undefined
    const review = dotenvReviewer(backend(async (url, init) => {
      sent = { url: String(url), body: JSON.parse(String(init?.body)) }
      return Response.json({ keep: { ".env": ["DATABASE_URL", 7], other: "x" } })
    }))
    expect(await review(files)).toEqual({ keep: { ".env": ["DATABASE_URL"] } })
    expect(sent).toEqual({ url: "https://control.test/api/arena/dotenv-review", body: { files } })
  })

  test("names the status of a failure, 0 when the backend was never reached", async () => {
    expect(await status(dotenvReviewer(() => undefined)(files))).toBe(401)
    expect(await status(dotenvReviewer(backend(async () => { throw new TypeError("fetch failed") }))(files))).toBe(0)
    expect(await status(dotenvReviewer(backend(async () => Response.json({ error: "x" }, { status: 429 })))(files))).toBe(429)
    expect(await status(dotenvReviewer(backend(async () => Response.json({ nothing: true })))(files))).toBe(502)
  })
})
