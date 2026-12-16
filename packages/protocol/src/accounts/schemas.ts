import { z } from "zod";

export const signInMethodSchema = z.enum(["email", "google", "github"]);
export type SignInMethod = z.infer<typeof signInMethodSchema>;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// A local control plane (agent-duel-cloud scripts/dev.sh) serves its policy pages over loopback HTTP.
const legalDocumentUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
    );
  }, "Legal document links must use HTTPS");

export const legalDocumentsSchema = z.object({
  termsVersion: z.string().min(1),
  termsUrl: legalDocumentUrlSchema,
  privacyPolicyVersion: z.string().min(1),
  privacyPolicyUrl: legalDocumentUrlSchema,
});
export type LegalDocuments = z.infer<typeof legalDocumentsSchema>;

export const acceptTermsRequestSchema = legalDocumentsSchema
  .pick({ termsVersion: true, privacyPolicyVersion: true })
  .extend({ accepted: z.literal(true) });
export type AcceptTermsRequest = z.infer<typeof acceptTermsRequestSchema>;

export const legalAcceptanceSchema = legalDocumentsSchema
  .pick({ termsVersion: true, privacyPolicyVersion: true })
  .extend({ acceptedAt: z.string().datetime() });
export type LegalAcceptance = z.infer<typeof legalAcceptanceSchema>;

export function hasAcceptedLegalDocuments(
  acceptance: LegalAcceptance | null | undefined,
  documents: LegalDocuments,
): boolean {
  return (
    acceptance != null &&
    acceptance.termsVersion === documents.termsVersion &&
    acceptance.privacyPolicyVersion === documents.privacyPolicyVersion &&
    Number.isFinite(Date.parse(acceptance.acceptedAt))
  );
}

export const accountUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  image: z.string().nullable(),
  // Existing persisted accounts and tokens predate acceptance records.
  legalAcceptance: legalAcceptanceSchema.nullish(),
});
export type AccountUser = z.infer<typeof accountUserSchema>;

export const authMethodsResponseSchema = z.object({
  /** False when the daemon has no accounts database and therefore no sign-in. */
  enabled: z.boolean(),
  methods: z.array(signInMethodSchema),
  legal: legalDocumentsSchema.nullable(),
  /**
   * The control plane's verdict on this build's version: below its minimum or on its blocklist.
   * Absent from a control plane that predates the check and from a daemon without accounts.
   */
  updateRequired: z.boolean().optional(),
});
export type AuthMethodsResponse = z.infer<typeof authMethodsResponseSchema>;

// A desktop return link can only activate an existing loopback listener. It
// never carries the session token and cannot redirect to an arbitrary site.
export const desktopSignInReturnUrlSchema = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/accounts\/return\/[a-f0-9]{64}$/)
  .refine((value) => Number(value.split(":")[2]?.split("/")[0]) <= 65535);

export const openSignInFlowRequestSchema = z.object({
  desktopReturnUrl: desktopSignInReturnUrlSchema.optional(),
  acceptance: acceptTermsRequestSchema,
  /** The button that opened the flow, for the control plane's anonymous sign-in counts. */
  method: signInMethodSchema.optional(),
  /** Whether this install has held an account session before, for the same counts. */
  returning: z.boolean().optional(),
});
export type OpenSignInFlowRequest = z.infer<typeof openSignInFlowRequestSchema>;

/**
 * One app window load, for the control plane's anonymous sign-in counts: whether it shows the
 * app or sign-in, whether this install has already reported its first open (an install an earlier
 * build ran in never reports first), and whether this install has held an account session.
 * Nothing that tells installs apart.
 */
export const appOpenedRequestSchema = z
  .object({
    session: z.enum(["signed-in", "signed-out"]),
    launch: z.enum(["first", "repeat"]),
    returning: z.boolean(),
  })
  .strict();
export type AppOpenedRequest = z.infer<typeof appOpenedRequestSchema>;

export const openSignInFlowResponseSchema = z.object({
  flowId: z.string(),
  secret: z.string(),
  expiresAt: z.string(),
});
export type OpenSignInFlowResponse = z.infer<typeof openSignInFlowResponseSchema>;

export const claimSignInFlowRequestSchema = z.object({
  flowId: z.string(),
  secret: z.string(),
});
export type ClaimSignInFlowRequest = z.infer<typeof claimSignInFlowRequestSchema>;

export const claimSignInFlowResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("expired") }),
  z.object({
    status: z.literal("signed-in"),
    sessionToken: z.string(),
    method: signInMethodSchema,
    user: accountUserSchema,
  }),
]);
export type ClaimSignInFlowResponse = z.infer<typeof claimSignInFlowResponseSchema>;

export const sendMagicLinkRequestSchema = z.object({
  email: z.string(),
  flowId: z.string(),
});
export type SendMagicLinkRequest = z.infer<typeof sendMagicLinkRequestSchema>;

export const currentSessionResponseSchema = z.object({
  user: accountUserSchema,
  method: signInMethodSchema,
});
export type CurrentSessionResponse = z.infer<typeof currentSessionResponseSchema>;

/**
 * Codes on the daemon's 503 when the control plane did not serve a request the daemon forwarded.
 * The daemon itself answered, so the app names the server, not the daemon. Unreachable: no answer
 * at all (offline, DNS, a refused, blocked or timed-out connection), so the network between this
 * computer and the server is the likely cause. Unavailable: the server answered with its own error,
 * or with an answer this build does not understand.
 * A battle start whose assignment request got no answer fails with the unreachable code too.
 */
export const CONTROL_PLANE_UNREACHABLE_CODE = "control_plane_unreachable";
export const CONTROL_PLANE_UNREACHABLE_MESSAGE =
  "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again.";
export const CONTROL_PLANE_UNAVAILABLE_CODE = "control_plane_unavailable";
export const CONTROL_PLANE_UNAVAILABLE_MESSAGE =
  "Agent Duel's server isn't answering right now. Try again in a few minutes.";
export type ControlPlaneFailureCode =
  | typeof CONTROL_PLANE_UNREACHABLE_CODE
  | typeof CONTROL_PLANE_UNAVAILABLE_CODE;

export function isControlPlaneFailureCode(value: unknown): value is ControlPlaneFailureCode {
  return value === CONTROL_PLANE_UNREACHABLE_CODE || value === CONTROL_PLANE_UNAVAILABLE_CODE;
}

/** Header the app presents on HTTP requests once it holds a session token. */
export const SESSION_HEADER = "x-paseo-session";

/**
 * Close codes for a refused socket. A liveness probe must read these as "the
 * daemon is up and answering" — it is refusing the caller, not absent — or the
 * desktop shell concludes its daemon died and starts a second one.
 */
export const WS_CLOSE_SIGN_IN_REQUIRED = 4402;
export const WS_CLOSE_ACCOUNTS_UNAVAILABLE = 4503;

/** Close reasons paired with the codes above; probes match on these. */
export const SIGN_IN_REQUIRED_REASON = "Sign in to use Agent Duel";
export const ACCOUNTS_UNAVAILABLE_REASON = "Accounts service starting";

/**
 * RPC error code for an Arena request refused because the control plane rejected the account
 * session (revoked or expired there) while the token still verifies locally. The app rechecks
 * its session and shows sign-in.
 */
export const ACCOUNT_SESSION_REJECTED_CODE = "account_session_rejected";
export const ACCOUNT_SESSION_REJECTED_MESSAGE = "Your session expired. Sign in again to continue.";

/**
 * RPC error code for an Arena request the control plane refused until the user accepts the
 * current Terms of Service and Privacy Policy. The app reloads the account and shows the terms.
 */
export const ACCOUNT_TERMS_REQUIRED_CODE = "account_terms_required";
export const ACCOUNT_TERMS_REQUIRED_MESSAGE =
  "Accept the current Terms of Service and Privacy Policy to continue.";

/**
 * RPC error code for an Arena request the control plane refused because this build is no longer
 * supported. Same code as the control plane's answer; the message is the control plane's own
 * text, which carries the download link.
 */
export const APP_UPDATE_REQUIRED_CODE = "app_update_required";
export const APP_UPDATE_REQUIRED_MESSAGE =
  "This version of Agent Duel is no longer supported. Download the latest version.";

/**
 * RPC error code for an Arena request that failed because a control-plane request failed. The
 * control plane's own text can name a contestant model or a provider, so the daemon replaces it
 * with this message and keeps the text in its log.
 */
export const ARENA_CONTROL_PLANE_FAILED_CODE = "arena_control_plane_failed";
export const ARENA_CONTROL_PLANE_FAILED_MESSAGE =
  "Agent Duel could not complete this request. Try again.";

/**
 * RPC error code for a battle the control plane has no assignment for on the signed-in account. It
 * keys assignments by the account that started the battle, so after an account switch the other
 * account's battle can't be voted on or discarded from this one, and a retry fails the same way.
 */
export const ARENA_ASSIGNMENT_NOT_FOUND_CODE = "arena_assignment_not_found";
export const ARENA_ASSIGNMENT_NOT_FOUND_MESSAGE =
  "This battle isn't on the account you're signed in with. If you started it from another account, sign in with that one to vote on it or discard it.";

/**
 * Code the control plane answers when an account has used its single-agent allowance, which
 * reviewed battle votes add to. The daemon passes the refusal with this fixed message; it starts
 * with "Arena " so the engine shows it as the turn's refusal instead of a generic one. Twin of
 * `singleAgentAllowanceMessage` in `arena-backend/packages/arena-service/src/request-error.ts`,
 * which words the same refusal on a prompt's first model call.
 */
export const SINGLE_AGENT_ALLOWANCE_CODE = "single_agent_allowance";
export const SINGLE_AGENT_ALLOWANCE_MESSAGE =
  "Arena single-agent limit reached. Review and vote on battles to add to it, or try again later.";

/** WebSocket subprotocol prefix carrying the same token on the socket handshake. */
export const SESSION_WS_PROTOCOL_PREFIX = "paseo.session.";

export function buildSessionWsProtocol(token: string): string {
  return `${SESSION_WS_PROTOCOL_PREFIX}${token}`;
}

export function extractSessionWsToken(headerValue: string | undefined): string | null {
  if (!headerValue) {
    return null;
  }
  for (const entry of headerValue.split(",")) {
    const trimmed = entry.trim();
    if (trimmed.startsWith(SESSION_WS_PROTOCOL_PREFIX)) {
      const token = trimmed.slice(SESSION_WS_PROTOCOL_PREFIX.length);
      if (token) {
        return token;
      }
    }
  }
  return null;
}
