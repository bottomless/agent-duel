import type { ArenaDb } from "./collection"
import type { ArenaContext, Caller, Fetch, ResolveExtension } from "./context"
import { validateOpenRouter, type CatalogOutputs, type ModelPool } from "./pool"
import { handleAssignmentsRequest } from "./assignments"
import { handleComparisonRequest } from "./comparison"
import type { MediaStore } from "./media-store"
import { defaultMetadataRateLimit, handleMetadataRequest, type MetadataRateLimit } from "./metadata"
import { handleDotenvReviewRequest } from "./dotenv-review"
import { endpointLabelReader } from "./endpoint-label"
import { endpointOutputReader } from "./endpoint-output"
import { handleOpenRouterRequest } from "./openrouter"
import { defaultMediaUploadLimit, type MediaUploadLimit } from "./media-limit"
import { defaultWebSearchRateLimit, handleWebSearchRequest, type WebSearchRateLimit } from "./websearch"
import { mediumModel } from "./default-pool"

export type ArenaServiceOptions = {
  /**
   * Who is calling. Return undefined to answer 401. Throw a Response to answer
   * with it, which is how a deployment refuses a known caller (403, 429). Any
   * other throw answers 503, so an outage never reads as a rejected session.
   */
  readonly resolveCaller: (request: Request) => Promise<Caller | undefined>
  readonly db: () => Promise<ArenaDb>
  readonly pool: ModelPool
  /** Pays for contestant, comparison, metadata and catalog calls. Without it the routes answer 503. */
  readonly openRouterApiKey: string | undefined
  readonly fetch?: Fetch
  readonly random?: () => number
  readonly uuid?: () => string
  readonly now?: () => Date
  /** Defaults to checking the pool against the key's OpenRouter catalog once per service. */
  readonly validateModels?: ArenaContext["validateModels"]
  /**
   * Set where the service runs on the user's machine: whether a failed OpenRouter fetch means the
   * machine is offline, which answers 503 `arena_network_unavailable` so the contestant waits for
   * the network. The control plane leaves it unset; its own outbound failures are not the user's.
   */
  readonly networkUnavailable?: (error: unknown) => Promise<boolean>
  /**
   * Commit message and pull request requests each account may make per window. Defaults to
   * `defaultMetadataRateLimit`; null turns the limit off, as a BYOK engine does for its own key.
   */
  readonly metadataRateLimit?: MetadataRateLimit | null
  /** Web searches each account may make per window. Defaults to `defaultWebSearchRateLimit`; null turns it off. */
  readonly webSearchRateLimit?: WebSearchRateLimit | null
  /** What each account may upload per window. Defaults to `defaultMediaUploadLimit`; null turns it off. */
  readonly mediaUploadLimit?: MediaUploadLimit | null
  /**
   * Heartbeats on contestant streams and a replay route for a response whose connection died
   * (`stream-recovery.ts`). On by default for the control plane; a service on the user's machine has
   * no network between it and the engine and turns it off.
   */
  readonly streamRecovery?: boolean
  /**
   * Keeps every battle call's request as OpenRouter received it and its raw response
   * (`generation-capture.ts`). Off by default: only the control plane turns it on. A BYOK service
   * stores into the voter's own machine, where the real model, tool ids and reasoning would unblind
   * the battle.
   */
  readonly captureGenerations?: boolean
  /**
   * Adds the endpoint catalog's quantization label to each call's stored metrics
   * (`endpoint-label.ts`). Off by default: only the control plane saves a catalog.
   */
  readonly recordEndpointLabels?: boolean
  /**
   * Keeps the images and PDFs contestant requests name by reference (`media-store.ts`). Only the
   * control plane sets it. Without one the media routes answer 404 and the engine sends media inline.
   */
  readonly mediaStore?: MediaStore
  /** Runs at each reveal that carries a `token` field. Unset where nothing reads one. */
  readonly extendResolve?: ResolveExtension
}

export type ArenaService = {
  readonly assignments: (request: Request) => Promise<Response>
  readonly openrouter: (request: Request) => Promise<Response>
  readonly comparison: (request: Request) => Promise<Response>
  readonly metadata: (request: Request) => Promise<Response>
  /** Which `.env` values a research snapshot may keep (`dotenv-review.ts`). */
  readonly dotenvReview: (request: Request) => Promise<Response>
  readonly websearch: (request: Request) => Promise<Response>
  /** Answers any of the routes above by path, or undefined when the path is not one of them. */
  readonly route: (request: Request) => Promise<Response | undefined>
}

export function createArenaService(options: ArenaServiceOptions): ArenaService {
  const fetch = options.fetch ?? globalThis.fetch
  let validation: Promise<CatalogOutputs> | undefined
  const now = options.now ?? (() => new Date())
  const context: ArenaContext = {
    resolveCaller: options.resolveCaller,
    db: options.db,
    pool: options.pool,
    openRouterApiKey: options.openRouterApiKey?.trim() || undefined,
    fetch,
    random: options.random ?? Math.random,
    uuid: options.uuid ?? (() => crypto.randomUUID()),
    now,
    readEndpointOutput: endpointOutputReader(fetch, now),
    validateModels:
      options.validateModels ??
      ((apiKey) =>
        (validation ??= validateOpenRouter([...options.pool, mediumModel], apiKey, fetch).catch((error) => {
          validation = undefined
          throw error
        }))),
    networkUnavailable: options.networkUnavailable,
    metadataRateLimit:
      options.metadataRateLimit === null ? undefined : (options.metadataRateLimit ?? defaultMetadataRateLimit),
    webSearchRateLimit:
      options.webSearchRateLimit === null ? undefined : (options.webSearchRateLimit ?? defaultWebSearchRateLimit),
    streamRecovery: options.streamRecovery ?? true,
    captureGenerations: options.captureGenerations ?? false,
    readEndpointLabel: options.recordEndpointLabels ? endpointLabelReader(now) : undefined,
    mediaStore: options.mediaStore,
    mediaUploadLimit:
      options.mediaUploadLimit === null ? undefined : (options.mediaUploadLimit ?? defaultMediaUploadLimit),
    extendResolve: options.extendResolve,
  }
  const assignments = (request: Request) => handleAssignmentsRequest(request, context)
  const openrouter = (request: Request) => handleOpenRouterRequest(request, context)
  const comparison = (request: Request) => handleComparisonRequest(request, context)
  const metadata = (request: Request) => handleMetadataRequest(request, context)
  const dotenvReview = (request: Request) => handleDotenvReviewRequest(request, context)
  const websearch = (request: Request) => handleWebSearchRequest(request, context)
  return {
    assignments,
    openrouter,
    comparison,
    metadata,
    dotenvReview,
    websearch,
    async route(request) {
      const path = new URL(request.url).pathname
      if (path === "/api/arena/assignments") return assignments(request)
      if (path === "/api/arena/comparison") return comparison(request)
      if (path === "/api/arena/metadata") return metadata(request)
      if (path === "/api/arena/dotenv-review") return dotenvReview(request)
      if (path === "/api/arena/websearch") return websearch(request)
      if (path.startsWith("/api/openrouter/")) return openrouter(request)
      return undefined
    },
  }
}
