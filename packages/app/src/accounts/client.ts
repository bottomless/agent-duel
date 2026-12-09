import {
  authMethodsResponseSchema,
  claimSignInFlowResponseSchema,
  currentSessionResponseSchema,
  openSignInFlowResponseSchema,
  SESSION_HEADER,
  type AuthMethodsResponse,
  type ClaimSignInFlowResponse,
  type CurrentSessionResponse,
  type OpenSignInFlowResponse,
  type OpenSignInFlowRequest,
  type SignInMethod,
  type AcceptTermsRequest,
  type AppOpenedRequest,
  type ControlPlaneFailureCode,
  isControlPlaneFailureCode,
} from "@getpaseo/protocol/accounts/schemas";

export interface AccountsEndpoint {
  readonly baseUrl: string;
  readonly authHeader: string | null;
  readonly daemonPassword: string | null;
}

export class AccountsRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The daemon's code for a control plane that did not serve the request, if that was why. */
    readonly controlPlaneFailure: ControlPlaneFailureCode | null = null,
  ) {
    super(message);
    this.name = "AccountsRequestError";
  }
}

async function readError(response: Response): Promise<AccountsRequestError> {
  const body: unknown = await response.json().catch(() => null);
  const fields = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const message =
    typeof fields.error === "string" && fields.error.trim()
      ? fields.error
      : `Request failed with ${response.status}`;
  const code = isControlPlaneFailureCode(fields.code) ? fields.code : null;
  return new AccountsRequestError(response.status, message, code);
}

function headersFor(endpoint: AccountsEndpoint, sessionToken: string | null): HeadersInit {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.daemonPassword) {
    headers.Authorization = `Bearer ${endpoint.daemonPassword}`;
  } else if (endpoint.authHeader) {
    headers.Authorization = endpoint.authHeader;
  }
  if (sessionToken) {
    headers[SESSION_HEADER] = sessionToken;
  }
  return headers;
}

interface RequestInput {
  path: string;
  method: "GET" | "POST";
  body?: unknown;
  sessionToken?: string | null;
  /** Gives the request up after this long; it then rejects like any failed request. */
  timeoutMs?: number;
}

async function request(endpoint: AccountsEndpoint, input: RequestInput): Promise<unknown> {
  const controller = input.timeoutMs === undefined ? null : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), input.timeoutMs) : undefined;
  try {
    const response = await fetch(new URL(input.path, endpoint.baseUrl).toString(), {
      method: input.method,
      headers: headersFor(endpoint, input.sessionToken ?? null),
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) {
      throw await readError(response);
    }
    return response.status === 204 ? null : await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAuthMethods(endpoint: AccountsEndpoint): Promise<AuthMethodsResponse> {
  const body = await request(endpoint, { path: "/api/auth/methods", method: "GET" });
  return authMethodsResponseSchema.parse(body);
}

export async function fetchCurrentSession(
  endpoint: AccountsEndpoint,
  sessionToken: string,
): Promise<CurrentSessionResponse | null> {
  try {
    const body = await request(endpoint, {
      path: "/api/auth/session",
      method: "GET",
      sessionToken,
    });
    return currentSessionResponseSchema.parse(body);
  } catch (error) {
    if (error instanceof AccountsRequestError && error.status === 401) {
      return null;
    }
    throw error;
  }
}

export async function openSignInFlow(
  endpoint: AccountsEndpoint,
  input: OpenSignInFlowRequest,
): Promise<OpenSignInFlowResponse> {
  const body = await request(endpoint, { path: "/api/auth/flow", method: "POST", body: input });
  return openSignInFlowResponseSchema.parse(body);
}

// Sign-in claims one poll at a time, so a claim that never answers would stop the polling. The
// daemon gives its own request to the control plane up after 15 s; this is the backstop for a
// daemon that does not answer at all.
export const CLAIM_TIMEOUT_MS = 20_000;

export async function claimSignInFlow(
  endpoint: AccountsEndpoint,
  input: { flowId: string; secret: string },
  options: { timeoutMs?: number } = {},
): Promise<ClaimSignInFlowResponse> {
  const body = await request(endpoint, {
    path: "/api/auth/flow/claim",
    method: "POST",
    body: input,
    timeoutMs: options.timeoutMs ?? CLAIM_TIMEOUT_MS,
  });
  return claimSignInFlowResponseSchema.parse(body);
}

export async function sendMagicLink(
  endpoint: AccountsEndpoint,
  input: { email: string; flowId: string },
): Promise<void> {
  await request(endpoint, { path: "/api/auth/magic-link", method: "POST", body: input });
}

/**
 * Resolves once the control plane took the open, and throws when it did not. It takes a first
 * launch only once it is counted, and any other open at once.
 */
export async function reportAppOpened(
  endpoint: AccountsEndpoint,
  input: AppOpenedRequest,
): Promise<void> {
  await request(endpoint, { path: "/api/auth/opened", method: "POST", body: input });
}

export async function signOut(endpoint: AccountsEndpoint, sessionToken: string): Promise<void> {
  await request(endpoint, { path: "/api/auth/sign-out", method: "POST", sessionToken });
}

export async function acceptTerms(
  endpoint: AccountsEndpoint,
  sessionToken: string,
  acceptance: AcceptTermsRequest,
): Promise<CurrentSessionResponse> {
  const body = await request(endpoint, {
    path: "/api/auth/accept-terms",
    method: "POST",
    sessionToken,
    body: acceptance,
  });
  return currentSessionResponseSchema.parse(body);
}

export function buildOAuthStartUrl(
  endpoint: AccountsEndpoint,
  input: { provider: Exclude<SignInMethod, "email">; flowId: string },
): string {
  const url = new URL(`/api/auth/oauth/${input.provider}/start`, endpoint.baseUrl);
  url.searchParams.set("flow", input.flowId);
  return url.toString();
}
