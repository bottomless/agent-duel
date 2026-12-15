import { withoutEncryptedReasoning } from "./file-input-routing"
import type { ModelProfile } from "./pool"

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// OpenRouter names the provider that refused a call in the error's metadata, as `provider` or
// `provider_name`.
export function refusedProvider(body: string) {
  let payload: unknown
  try {
    payload = JSON.parse(body) as unknown
  } catch {
    payload = undefined
  }
  if (record(payload) && record(payload.error) && record(payload.error.metadata)) {
    for (const value of [payload.error.metadata.provider, payload.error.metadata.provider_name]) {
      if (typeof value === "string" && value) return value
    }
  }
  return undefined
}

// Errors name a provider; routing takes its slug. /api/v1/providers pairs the two, and the slug is
// the name in kebab case except for these.
const SLUG_EXCEPTIONS: Readonly<Record<string, string>> = {
  Google: "google-vertex",
  "Moonshot AI": "moonshotai",
  "Claude Platform on AWS": "claude-on-aws",
  AtlasCloud: "atlas-cloud",
  InferenceNet: "inference-net",
}

export function providerSlug(name: string) {
  return (
    SLUG_EXCEPTIONS[name] ??
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
  )
}

// A rate limit or an overloaded provider. Anything else from the provider is about the request.
const BUSY_STATUSES = new Set([429, 503])

/** OpenRouter exhausted the fallback routes under the account's data policy. Other 404s stay terminal. */
export function noPolicyEligibleFallback(body: string): boolean {
  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return false
  }
  return record(payload) && record(payload.error) && payload.error.code === 404 &&
    typeof payload.error.message === "string" &&
    /^0 endpoints out of \d+ requested are available matching your guardrail restrictions and data policy\b/i.test(payload.error.message)
}

function allowsAnother(policy: ModelProfile["routing"], slug: string) {
  if (!Array.isArray(policy.only)) return true
  return policy.only.some((tag: unknown) => typeof tag === "string" && tag !== slug && !tag.startsWith(`${slug}/`))
}

/**
 * The request without the provider that refused it as busy, or undefined.
 *
 * A side's calls stay on one provider: OpenRouter keeps a `session_id` on the provider that first
 * served it, and a Gemini continuation is pinned to the provider that signed its reasoning
 * (`gemini-signature-routing.ts`). OpenRouter then had nowhere to fall back, and minutes of 429s from
 * one provider's shared pool failed sides while the model's other providers were idle. The retry
 * runs once and leaves that provider out; a success moves the session to the provider that answered,
 * so the side's next calls stay off the busy one. A Gemini retry drops the signatures, which only
 * their signer accepts, and the next call keeps only the newest signer's (`reasoning.ts`).
 */
export async function providerFallbackRetry(
  request: Record<string, unknown>,
  response: Response,
  model: Pick<ModelProfile, "slug" | "routing">,
): Promise<{ request: Record<string, unknown>; refusal: string } | undefined> {
  if (!BUSY_STATUSES.has(response.status)) return undefined
  const refusal = await response
    .clone()
    .text()
    .catch(() => undefined)
  if (refusal === undefined) return undefined
  const name = refusedProvider(refusal)
  if (!name) return undefined
  const slug = providerSlug(name)
  if (!allowsAnother(model.routing, slug)) return undefined
  const gemini = model.slug.startsWith("google/gemini-")
  const body = gemini ? (withoutEncryptedReasoning(request) ?? request) : request
  const routing = !gemini && record(request.provider) ? request.provider : model.routing
  const ignore = Array.isArray(routing.ignore) ? routing.ignore : []
  return { request: { ...body, provider: { ...routing, ignore: [...ignore, slug] } }, refusal }
}
