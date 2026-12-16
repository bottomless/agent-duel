// The engine waits for the network on this body instead of spending a contestant's retry budget.
// Twin of `arena-backend/packages/arena-service/src/request-error.ts` (`networkUnavailableError`),
// which the daemon cannot import.
export const networkUnavailableBody = {
  error: { message: "Arena network is unavailable", type: "arena_network_unavailable" },
} as const;

// Failures that mean this machine has no route out, whatever the host. A connection that times
// out counts too: on a link that is up but passes no traffic, DNS still answers from cache and
// every request hangs until Node's 10 s connect timeout. Answered as a 502, each Retry spent its
// two-minute retry window inside the outage and the contestant failed before the network was back.
const offlineCodes = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "ETIMEDOUT",
]);

// The connection was never made, so no request reached the control plane and nothing ran: the
// connect was refused, or it timed out.
const notConnectedCodes = new Set(["ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);

// The control plane took the request and is slow to answer it. That is the request's own trouble,
// not the network's.
const slowAnswerCodes = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

function codeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("code" in value)) return undefined;
  return typeof value.code === "string" ? value.code : undefined;
}

// Node's fetch names the failure in `cause`; a host with several addresses reports one failure
// per address in `cause.errors`.
function codesOf(error: Error): string[] {
  const cause = error.cause;
  const nested = cause instanceof AggregateError ? cause.errors.map(codeOf) : [];
  return [codeOf(error), codeOf(cause), ...nested].filter(
    (code): code is string => code !== undefined,
  );
}

/**
 * Whether a fetch to the control plane threw before the request could reach it: this machine is
 * offline (no route, no DNS), or the connect was refused or timed out.
 */
function requestNeverReachedControlPlane(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return codesOf(error).some((code) => offlineCodes.has(code) || notConnectedCodes.has(code));
}

/**
 * Whether a contestant waits for the network after this failure instead of spending its two-minute
 * retry window: the request never reached the control plane, or the connection broke before any
 * answer (a reset, a closed socket, a TLS drop). A broken connection can come after the request was
 * written, so a wait can send a model call the control plane already started again; Retry already
 * did. Dec 15: on a network that reset about a quarter of the connections, sides failed every few
 * hours while most attempts went through.
 */
export function contestantWaitsForNetwork(error: unknown): boolean {
  if (requestNeverReachedControlPlane(error)) return true;
  if (!(error instanceof TypeError) || !(error.cause instanceof Error)) return false;
  return !codesOf(error).some((code) => slowAnswerCodes.has(code));
}

/**
 * Whether a fetch to the control plane threw without an answer: the request never reached it, or
 * the connection broke before an answer came (a reset, a TLS failure). Node's fetch reports every
 * network failure as a `TypeError` whose cause names it. What the user can do is the same for all
 * of them, so this is for wording a failure.
 */
export function controlPlaneGaveNoAnswer(error: unknown): boolean {
  return (
    requestNeverReachedControlPlane(error) ||
    (error instanceof TypeError && error.cause instanceof Error)
  );
}
