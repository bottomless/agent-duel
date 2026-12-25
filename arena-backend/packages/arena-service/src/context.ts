import type { ArenaDb } from "./collection"
import type { EndpointLabelReader } from "./endpoint-label"
import type { endpointOutputReader } from "./endpoint-output"
import type { MediaStore } from "./media-store"
import type { MetadataRateLimit } from "./metadata"
import type { CatalogOutputs, ModelPool, ModelProfile } from "./pool"
import type { MediaUploadLimit } from "./media-limit"
import type { WebSearchRateLimit } from "./websearch"

/** The only facts the battle routes read about whoever is calling. */
export type Caller = {
  readonly id: string
  readonly email?: string
  readonly name?: string | null
}

/** A decision as the reveal received it. */
export type ResolveDetails = {
  readonly callerID: string
  readonly kind: "battle" | "single"
  readonly scopeID: string
  readonly decision: string
  /** Opaque to this package; null when the client sent none. */
  readonly token: string | null
}

/** Fields a deployment stores with a decision. The reveal never returns them. */
export type ResolveExtension = (details: ResolveDetails) => Promise<Record<string, unknown>>

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type ArenaContext = {
  readonly resolveCaller: (request: Request) => Promise<Caller | undefined>
  readonly db: () => Promise<ArenaDb>
  readonly pool: ModelPool
  /** The model behind Medium, for a desktop that shows the name the answer carries. */
  readonly mediumModel: ModelProfile
  readonly openRouterApiKey: string | undefined
  readonly fetch: Fetch
  readonly random: () => number
  readonly uuid: () => string
  readonly now: () => Date
  readonly validateModels: (apiKey: string) => Promise<CatalogOutputs | void>
  readonly readEndpointOutput: ReturnType<typeof endpointOutputReader>
  readonly networkUnavailable?: (error: unknown) => Promise<boolean>
  readonly metadataRateLimit?: MetadataRateLimit
  readonly webSearchRateLimit?: WebSearchRateLimit
  /** Heartbeats and replayable responses on contestant streams (`stream-recovery.ts`). */
  readonly streamRecovery: boolean
  /** Keeps each battle call's request and response (`generation-capture.ts`). */
  readonly captureGenerations: boolean
  /** Adds the endpoint catalog's label to each call's stored metrics (`endpoint-label.ts`). */
  readonly readEndpointLabel?: EndpointLabelReader
  /** Holds the media contestant requests name by reference (`media-store.ts`). */
  readonly mediaStore?: MediaStore
  /** How much each account may upload to `mediaStore` per window (`media-limit.ts`). */
  readonly mediaUploadLimit?: MediaUploadLimit
  readonly extendResolve?: ResolveExtension
}

type Failure = (message: string, status: number) => Response

export async function authorize(request: Request, context: ArenaContext, failure: Failure) {
  try {
    const caller = await context.resolveCaller(request)
    return caller ?? failure("Unauthorized", 401)
  } catch (error) {
    if (error instanceof Response) return error
    console.error("[arena-service] Arena caller could not be resolved", error)
    return failure("Arena accounts are unavailable", 503)
  }
}
