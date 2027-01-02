import { SnapshotStorageTransfers } from "./snapshot-storage-transfer.js";
import { once } from "node:events";
import express from "express";
import type { Logger } from "pino";
import { clientHeaders } from "./config.js";
import {
  ACCOUNT_SESSION_REJECTED_MESSAGE,
  SINGLE_AGENT_ALLOWANCE_CODE,
} from "@getpaseo/protocol/accounts/schemas";
import {
  confirmArenaSessionRejection,
  isArenaSessionRejected,
  noteArenaSessionRefusal,
  resolveArenaRuntimeCredentials,
} from "./credentials.js";
import {
  contestantWaitsForNetwork,
  controlPlaneGaveNoAnswer,
  networkUnavailableBody,
} from "./network-unavailable.js";
import {
  controlPlaneFailedBody,
  controlPlaneUnreachableBody,
  noteArenaTermsRefusal,
  noteArenaUpdateRequired,
  singleAgentAllowanceBody,
} from "./control-plane-outcomes.js";

// The only route whose body is raw bytes rather than JSON.
const mediaRoute = "/api/openrouter/api/v1/arena/media";

const allowedRoutes = new Set([
  "/api/arena/assignments",
  "/api/arena/comparison",
  "/api/arena/metadata",
  // A contestant's or a chat's web search (arena-service `websearch.ts`).
  "/api/arena/websearch",
  "/api/research",
  "/api/research/snapshots",
  "/api/openrouter/api/v1/chat/completions",
  "/api/openrouter/api/v1/responses",
  // A contestant stream whose connection died fetches its recorded response here
  // (arena-service `stream-recovery.ts`).
  "/api/openrouter/api/v1/arena/replay",
  // Upload URLs for the images and PDFs a contestant request then names by reference
  // (arena-service `media.ts`). The engine sends the bytes to the storage host itself, not through
  // here: that host must not get the account session.
  "/api/openrouter/api/v1/arena/media-upload",
  // A file the storage host did not take from this machine, for the control plane to write to the
  // store itself: a network can block the storage host and not the control plane.
  mediaRoute,
]);

type Fetch = typeof fetch;

// The assignment route's error text reaches the user through the engine, and it can name a model.
// The comparison and metadata routes fail with their status only.
const assignmentsRoute = "/api/arena/assignments";
// Routes whose terms refusal is the user's own action, not a contestant or a research upload.
const userActionRoutes = new Set([
  assignmentsRoute,
  "/api/arena/comparison",
  "/api/arena/metadata",
]);

type Warn = Pick<Logger, "warn">;

/** The router's own failure answer; an assignment's carries the failure mark. */
function sendUnavailable(res: express.Response, path: string): void {
  res
    .status(502)
    .json(
      path === assignmentsRoute
        ? controlPlaneFailedBody
        : { error: "Arena control plane is unavailable" },
    );
}

/**
 * Settles a control-plane error answer to a user's action. A terms or update refusal is named by
 * its code and passes; a single-agent allowance refusal passes with the daemon's fixed text; a
 * payment refusal carries fixed text and passes; any other assignment error
 * is replaced with fixed, marked text, and its own text goes to the log only. Returns the answer to
 * pass on.
 */
async function settleErrorAnswer(
  path: string,
  requestBody: unknown,
  answered: Response,
  logger: Warn,
): Promise<Response> {
  if (!userActionRoutes.has(path) || answered.status < 400 || answered.status === 402) {
    return answered;
  }
  if (answered.status !== 403 && path !== assignmentsRoute) return answered;
  const body = await answered.text().catch(() => "");
  const code = answered.status === 403 ? readCode(body) : undefined;
  // The control plane's coded refusals of the caller say what to do, and name no model: they
  // pass in their own words (the update refusal carries the download link).
  if (code === "terms_acceptance_required" || code === "app_update_required") {
    if (code === "terms_acceptance_required") noteArenaTermsRefusal();
    else noteArenaUpdateRequired();
    return new Response(body, { status: answered.status, headers: answered.headers });
  }
  if (path !== assignmentsRoute) {
    return new Response(body, { status: answered.status, headers: answered.headers });
  }
  if (
    code === "battle_spend_limit" ||
    code === "battle_follow_up_limit" ||
    code === "battle_follow_up_both_limit"
  ) {
    return Response.json({ code }, { status: answered.status });
  }
  if (code === SINGLE_AGENT_ALLOWANCE_CODE) {
    return Response.json(singleAgentAllowanceBody, { status: answered.status });
  }
  logger.warn(
    { path, status: answered.status, body: body.slice(0, 500), ...assignmentLabels(requestBody) },
    "Arena control plane refused an assignment",
  );
  return Response.json(controlPlaneFailedBody, { status: answered.status });
}

/**
 * Names a refused assignment request in the log. The control plane can refuse one with no text,
 * such as a reply to a battle that is already decided. The rest of the request stays out: it can
 * carry a vote token. Each value is cut at a length no battle ID reaches.
 */
function assignmentLabels(requestBody: unknown): Record<string, string> {
  try {
    const input: unknown = JSON.parse(String(requestBody));
    if (typeof input !== "object" || input === null) return {};
    const labels: Record<string, string> = {};
    for (const name of ["action", "kind", "scopeID"]) {
      const value: unknown = Reflect.get(input, name);
      if (typeof value === "string") labels[name] = value.slice(0, 200);
    }
    return labels;
  } catch {
    return {};
  }
}

function readCode(body: string): unknown {
  try {
    const payload: unknown = JSON.parse(body);
    return typeof payload === "object" && payload !== null && "code" in payload
      ? payload.code
      : undefined;
  } catch {
    return undefined;
  }
}

// A contestant waits out a network that gave its request no answer; every other failure answers
// 502 and spends the contestant's retry budget. An assignment that got no answer fails the user's
// battle start, which then says to check the network.
function sendFailure(res: express.Response, path: string, error: unknown): void {
  if (path.startsWith("/api/openrouter/") && contestantWaitsForNetwork(error)) {
    res.status(503).json(networkUnavailableBody);
    return;
  }
  if (path === assignmentsRoute && controlPlaneGaveNoAnswer(error)) {
    res.status(502).json(controlPlaneUnreachableBody);
    return;
  }
  sendUnavailable(res, path);
}

// Keep-alive marks cache pings; compaction marks steps the control plane can ask to summarize;
// media type names an uploaded file's type.
const forwardedRequestHeaders = [
  "x-arena-assignment-id",
  "x-arena-scope-id",
  "x-arena-generation-id",
  "x-arena-keep-alive",
  "x-arena-follow-up",
  "x-arena-follow-up-target",
  "x-arena-fully-pasted-chars",
  "x-arena-prompt-command",
  "x-arena-compaction",
  "x-arena-media-type",
];

function forwardedHeaders(
  req: express.Request,
  token: string,
  appVersion: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: req.header("accept") ?? "application/json",
    Authorization: `Bearer ${token}`,
    "Content-Type": req.path === mediaRoute ? "application/octet-stream" : "application/json",
    ...clientHeaders(appVersion),
  };
  for (const name of forwardedRequestHeaders) {
    const value = req.header(name);
    if (value) headers[name] = value;
  }
  return headers;
}

// A request the engine signed with a battle key goes to the control plane without the account
// session, so a battle's uploads finish after its account signs out or another account signs in.
// The control plane checks the signature. Twin of `research-snapshots/battle-key.ts` in the cloud.
const battleRequestHeaders = ["x-research-battle", "x-research-battle-signature"];

function battleSigned(req: express.Request): boolean {
  return (
    (req.path === "/api/research" || req.path === "/api/research/snapshots") &&
    Boolean(req.header(battleRequestHeaders[0]!))
  );
}

function forwardBattleRequest(
  execute: Fetch,
  req: express.Request,
  controlPlaneUrl: string,
  signal: AbortSignal,
  appVersion: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...clientHeaders(appVersion),
  };
  for (const name of battleRequestHeaders) {
    const value = req.header(name);
    if (value) headers[name] = value;
  }
  return execute(`${controlPlaneUrl}${req.path}`, {
    signal,
    method: "POST",
    headers,
    body: Uint8Array.from(req.body as Buffer).buffer,
  });
}

// The engine waits on a contestant request with this body until the session is replaced, instead
// of failing the run. Twin of `arena-backend/packages/arena-service/src/request-error.ts`
// (`sessionRejectedType`), which the daemon cannot import.
const sessionRejectedType = "arena_session_rejected";

// The session verifies here, but the control plane revoked or expired it. Answered here without
// forwarding the token again, in the engine's error shapes. Research uploads retry on their own
// schedule, so they do not count as a refusal of the user's request.
function refuseRejectedSession(res: express.Response, path: string): void {
  if (path !== "/api/research" && path !== "/api/research/snapshots") noteArenaSessionRefusal();
  res
    .status(401)
    .json(
      path.startsWith("/api/openrouter/")
        ? { error: { message: ACCOUNT_SESSION_REJECTED_MESSAGE, type: sessionRejectedType } }
        : { error: ACCOUNT_SESSION_REJECTED_MESSAGE, type: sessionRejectedType },
    );
}

/**
 * A 401 is the session only when the control plane's session route refuses it too; a model's own
 * 401, which the control plane passes through, goes back to the engine unchanged. When the session
 * route gives no answer, the 401 means nothing yet: a contestant waits as for the network, and
 * asks again, instead of failing on a session that may have expired. Returns the response to pass
 * on, "replaced" when a newer session should carry the request instead, or null once the request
 * is answered here.
 */
async function resolveUnauthorized(
  upstream: Response,
  token: string,
  path: string,
  res: express.Response,
): Promise<Response | "replaced" | null> {
  const body = await upstream.text().catch(() => "");
  const verdict = await confirmArenaSessionRejection(token);
  if (verdict === "replaced") return "replaced";
  if (verdict === "rejected") {
    refuseRejectedSession(res, path);
    return null;
  }
  if (verdict === "unknown") {
    if (path.startsWith("/api/openrouter/")) {
      res.status(503).json(networkUnavailableBody);
    } else {
      sendUnavailable(res, path);
    }
    return null;
  }
  return new Response(body, { status: upstream.status, headers: upstream.headers });
}

type RuntimeCredentials = NonNullable<ReturnType<typeof resolveArenaRuntimeCredentials>>;

/**
 * Sends the request with the account session and settles a 401. A sign-in that replaced the session
 * while it ran sends it once more on the new one. Returns the response to stream back, or null once
 * the request is answered here.
 */
async function forward(
  execute: Fetch,
  logger: Warn,
  req: express.Request,
  res: express.Response,
  runtimeToken: string,
  credentials: RuntimeCredentials,
  signal: AbortSignal,
  appVersion: string,
): Promise<Response | null> {
  const body = Uint8Array.from(req.body as Buffer).buffer;
  const attempt = async (session: RuntimeCredentials) => {
    const answered = await execute(`${session.controlPlaneUrl}${req.path}`, {
      signal,
      method: "POST",
      headers: forwardedHeaders(req, session.token, appVersion),
      body,
    });
    return answered.status === 401
      ? resolveUnauthorized(answered, session.token, req.path, res)
      : settleErrorAnswer(req.path, req.body, answered, logger);
  };
  const first = await attempt(credentials);
  if (first !== "replaced") return first;
  const replacement = resolveArenaRuntimeCredentials(runtimeToken);
  if (!replacement || isArenaSessionRejected()) {
    refuseRejectedSession(res, req.path);
    return null;
  }
  const second = await attempt(replacement);
  if (second !== "replaced") return second;
  sendUnavailable(res, req.path);
  return null;
}

const preparationCodes = new Set([
  "base_not_ready",
  "base_skipped",
  "battle_budget_exceeded",
  "battle_not_ready",
  "capture_busy",
  "capture_conflict",
  "capture_deleted",
  "capture_skipped",
  "collection_disabled",
  "completing",
  "dependency_unavailable",
  "invalid",
  "invalid_checksum",
  "inventory_not_ready",
  "not_found",
  "not_uploading",
  "parts_mismatch",
  "stale_epoch",
  "stored_bytes_mismatch",
  "superseded",
  "too_large",
  "unauthorized",
  "unavailable",
  "unverifiable_object",
  "upload_expired",
  "verification_failed",
]);

class StoragePreparationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super("Cloud refused transfer preparation");
  }
}

async function dispatchStorage(
  logger: Pick<Logger, "warn">,
  transfers: SnapshotStorageTransfers,
  execute: Fetch,
  appVersion: string,
  req: express.Request,
  res: express.Response,
  token: string,
  credentials: RuntimeCredentials,
) {
  try {
    const parts = await transfers.send(
      token,
      JSON.parse(req.body.toString()),
      credentials.controlPlaneUrl,
      async (body) => {
        const owner = resolveArenaRuntimeCredentials(token);
        if (!owner || isArenaSessionRejected()) throw new Error("Upload owner signed out");
        const response = await execute(owner.controlPlaneUrl + "/api/research/snapshots", {
          method: "POST",
          redirect: "error",
          body: JSON.stringify(body),
          headers: {
            ...forwardedHeaders(req, owner.token, appVersion),
            ...(body.action === "finishWhenStored" ? { "X-Research-Upload-Plan": "1" } : {}),
          },
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          const code =
            typeof payload?.code === "string" && preparationCodes.has(payload.code)
              ? payload.code
              : "storage_transfer_failed";
          logger.warn(
            { status: response.status, code },
            "Cloud refused snapshot transfer preparation",
          );
          throw new StoragePreparationError(response.status, code);
        }
        return response.json();
      },
      // A session the control plane refused keeps its token, but the engine can no longer send.
      () => Boolean(resolveArenaRuntimeCredentials(token)) && !isArenaSessionRejected(),
    );
    if (!res.destroyed) res.json(parts);
  } catch (error) {
    if (!res.destroyed)
      res.status(error instanceof StoragePreparationError ? error.status : 502).json({
        error: "Storage transfer did not finish",
        code: error instanceof StoragePreparationError ? error.code : "storage_transfer_failed",
      });
  }
}

async function observeSnapshot(
  transfers: SnapshotStorageTransfers | undefined,
  req: express.Request,
  token: string,
  response: Response,
) {
  if (transfers && req.path === "/api/research/snapshots" && response.ok)
    return transfers.observeBegin(
      token,
      JSON.parse(req.body.toString()),
      response,
      battleSigned(req),
    );
}

function logProxyFailure(
  logger: Pick<Logger, "warn">,
  req: express.Request,
  res: express.Response,
  startedAt: number,
  aborted: boolean,
  error: unknown,
): void {
  const details = {
    path: req.path,
    generationId: req.header("x-arena-generation-id"),
    requestBytes: Buffer.isBuffer(req.body) ? req.body.byteLength : 0,
    elapsedMs: Date.now() - startedAt,
  };
  if (aborted) {
    if (!res.headersSent) {
      logger.warn(details, "Arena runtime client disconnected before upstream response headers");
    }
    return;
  }
  logger.warn(
    { ...details, err: error, headersSent: res.headersSent },
    "Arena runtime proxy request failed",
  );
}

export function createArenaRuntimeRouter(options: {
  readonly logger: Pick<Logger, "warn">;
  readonly appVersion: string;
  readonly fetchImpl?: Fetch;
  readonly snapshotDirectory?: string;
  readonly snapshotStorageEndpoint?: string;
}): express.Router {
  const router = express.Router();
  const execute = options.fetchImpl ?? fetch;
  const transfers =
    options.snapshotDirectory &&
    new SnapshotStorageTransfers(
      options.snapshotDirectory,
      execute,
      options.snapshotStorageEndpoint,
      (captureID) =>
        options.logger.warn(
          { captureID },
          "Interrupted research upload needs its original account to retry",
        ),
    );
  // Finish uploads a previous daemon committed, also with another account or none signed in.
  if (transfers)
    void transfers
      .resumeStored()
      .catch(() => options.logger.warn("Could not read interrupted research uploads"));

  router.use(
    express.raw({
      type: ["application/json", "application/octet-stream"],
      limit: Number.POSITIVE_INFINITY,
    }),
  );
  function authorizeRequest(req: express.Request, res: express.Response) {
    const authorization = req.header("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    const credentials = token ? resolveArenaRuntimeCredentials(token) : null;
    if (!credentials) {
      res.status(401).json({ error: "Invalid Arena runtime credential" });
      return;
    }
    const storageDispatch = req.path === "/snapshot-storage-transfer" ? transfers : undefined;
    if (!storageDispatch && !allowedRoutes.has(req.path)) {
      res.status(404).json({ error: "Arena runtime route is not available" });
      return;
    }
    const expectedType = req.path === mediaRoute ? "application/octet-stream" : "application/json";
    if (!Buffer.isBuffer(req.body) || !req.is(expectedType)) {
      res
        .status(415)
        .json({ error: `Arena runtime requests to this route must use ${expectedType}` });
      return;
    }

    if (isArenaSessionRejected() && !battleSigned(req)) {
      refuseRejectedSession(res, req.path);
      return;
    }

    return { token, credentials, storageDispatch };
  }
  async function handleRequest(req: express.Request, res: express.Response): Promise<void> {
    const session = authorizeRequest(req, res);
    if (!session) return;
    const { token, credentials, storageDispatch } = session;
    if (storageDispatch)
      return dispatchStorage(
        options.logger,
        storageDispatch,
        execute,
        options.appVersion,
        req,
        res,
        token,
        credentials,
      );
    // A contestant stream the runtime abandons would otherwise run, and bill, until the control
    // plane's own deadline.
    const startedAt = Date.now();
    const disconnected = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) disconnected.abort();
    });
    try {
      const signedByBattle = battleSigned(req);
      const upstream = signedByBattle
        ? await forwardBattleRequest(
            execute,
            req,
            credentials.controlPlaneUrl,
            disconnected.signal,
            options.appVersion,
          )
        : await forward(
            execute,
            options.logger,
            req,
            res,
            token,
            credentials,
            disconnected.signal,
            options.appVersion,
          );
      if (!upstream) return;
      if ((await observeSnapshot(transfers || undefined, req, token, upstream)) === "busy") {
        await upstream.body?.cancel();
        res
          .status(503)
          .json({ code: "transfer_in_progress", error: "The desktop is finishing this upload" });
        return;
      }
      res.status(upstream.status);
      // x-arena-heartbeat-ms tells the engine the stream carries heartbeats it can time out on.
      // x-arena-keep-alive tells it the control plane took a ping; without it the engine stops pinging.
      for (const name of [
        "content-type",
        "cache-control",
        "x-request-id",
        "retry-after",
        "x-arena-prompt-preview",
        "x-arena-heartbeat-ms",
        "x-arena-keep-alive",
      ]) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      const cancel = () => void reader.cancel().catch(() => undefined);
      disconnected.signal.addEventListener("abort", cancel, { once: true });
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(value)) await once(res, "drain", { signal: disconnected.signal });
        }
        res.end();
      } finally {
        disconnected.signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    } catch (error) {
      logProxyFailure(options.logger, req, res, startedAt, disconnected.signal.aborted, error);
      if (disconnected.signal.aborted) return;
      if (!res.headersSent) {
        sendFailure(res, req.path, error);
      } else {
        res.destroy();
      }
    }
  }
  router.post("*", (req, res) => {
    void handleRequest(req, res);
  });

  return router;
}
