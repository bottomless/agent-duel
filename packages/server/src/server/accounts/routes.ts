import express, { type Request, type RequestHandler, type Router } from "express";
import {
  appOpenedRequestSchema,
  claimSignInFlowRequestSchema,
  acceptTermsRequestSchema,
  CONTROL_PLANE_UNAVAILABLE_CODE,
  CONTROL_PLANE_UNAVAILABLE_MESSAGE,
  CONTROL_PLANE_UNREACHABLE_CODE,
  CONTROL_PLANE_UNREACHABLE_MESSAGE,
  openSignInFlowRequestSchema,
  sendMagicLinkRequestSchema,
  SESSION_HEADER,
} from "@getpaseo/protocol/accounts/schemas";
import type { AccountsService } from "./service.js";
import { AccountsBackendUnavailableError, AccountsRequestError } from "./backend.js";
import { isValidEmail, normalizeEmail } from "./email-address.js";

// The daemon answered, so the app must not send the user to check it: the code names the server
// and says whether it gave no answer or an error (`accounts/unreachable.ts` in the app).
function unavailableBody(error: AccountsBackendUnavailableError) {
  return error.reason === "unavailable"
    ? { error: CONTROL_PLANE_UNAVAILABLE_MESSAGE, code: CONTROL_PLANE_UNAVAILABLE_CODE }
    : { error: CONTROL_PLANE_UNREACHABLE_MESSAGE, code: CONTROL_PLANE_UNREACHABLE_CODE };
}

export function readSessionToken(req: Request): string | null {
  const header = req.header(SESSION_HEADER);
  return header?.trim() ? header.trim() : null;
}

type AsyncRouteHandler = (req: Request, res: express.Response) => Promise<void>;

function route(handler: AsyncRouteHandler): RequestHandler {
  return async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof AccountsBackendUnavailableError) {
        res.status(503).json(unavailableBody(error));
        return;
      }
      if (error instanceof AccountsRequestError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  };
}

function oauthProvider(value: string): value is "google" | "github" {
  return value === "google" || value === "github";
}

export function createAccountsRouter(service: AccountsService): Router {
  const router = express.Router();
  router.use(express.json());

  router.get(
    "/methods",
    route(async (_req, res) => {
      res.json(await service.availableMethods());
    }),
  );

  // The app sends this in the background and nothing waits on the answer. The control plane
  // answers a first launch only once it is counted, so one whose count was lost stays owed to the
  // next window load instead of being marked as reported. Any other open is answered at once,
  // counted or not.
  router.post(
    "/opened",
    route(async (req, res) => {
      const parsed = appOpenedRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid request body" });
        return;
      }
      if (await service.backend.appOpened(parsed.data)) {
        res.status(204).end();
        return;
      }
      res.status(502).json({ error: "The control plane did not take the app open" });
    }),
  );

  router.post(
    "/flow",
    route(async (req, res) => {
      const parsed = openSignInFlowRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid sign-in request or missing terms acceptance" });
        return;
      }
      res.json(await service.backend.openFlow(parsed.data));
    }),
  );

  router.post(
    "/flow/claim",
    route(async (req, res) => {
      const parsed = claimSignInFlowRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid request body" });
        return;
      }
      const claimed = await service.backend.claimFlow(parsed.data);
      if (claimed.status !== "signed-in") {
        res.json(claimed);
        return;
      }
      const resolved = await service.sessions.resolve(claimed.sessionToken);
      if (resolved.kind !== "authenticated" || resolved.user.id !== claimed.user.id) {
        res.json({ status: "expired" });
        return;
      }
      res.json(claimed);
    }),
  );

  router.post(
    "/magic-link",
    route(async (req, res) => {
      const parsed = sendMagicLinkRequestSchema.safeParse(req.body);
      if (!parsed.success || !isValidEmail(parsed.data.email)) {
        res.status(400).json({ error: "Enter a valid email address." });
        return;
      }
      await service.backend.sendMagicLink({
        email: normalizeEmail(parsed.data.email),
        flowId: parsed.data.flowId,
      });
      res.json({ ok: true });
    }),
  );

  router.get("/oauth/:provider/start", (req, res) => {
    const provider = req.params.provider;
    const flowId = typeof req.query.flow === "string" ? req.query.flow : null;
    if (!oauthProvider(provider) || !flowId) {
      res.status(400).json({ error: "Invalid sign-in request" });
      return;
    }
    res.redirect(service.backend.oauthStartUrl(provider, flowId));
  });

  router.get(
    "/session",
    route(async (req, res) => {
      const token = readSessionToken(req);
      const resolved = token
        ? await service.sessions.resolve(token)
        : ({ kind: "rejected" } as const);
      if (resolved.kind !== "authenticated") {
        res.status(401).json({ error: "Not signed in" });
        return;
      }
      // Acceptance is account data, not an immutable claim in a 30-day token.
      let current;
      try {
        current = await service.backend.currentSession(token!);
      } catch (error) {
        if (error instanceof AccountsRequestError && error.status === 401) {
          await service.sessionChecked(token!, false);
        }
        throw error;
      }
      // The app rechecks here after a refused Arena request; an accepted session is forwarded again.
      await service.sessionChecked(token!, true);
      res.json(current);
    }),
  );

  router.post(
    "/accept-terms",
    route(async (req, res) => {
      const token = readSessionToken(req);
      if (!token) {
        res.status(401).json({ error: "Not signed in" });
        return;
      }
      const parsed = acceptTermsRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Explicit terms acceptance is required" });
        return;
      }
      res.json(await service.backend.acceptTerms(token, parsed.data));
    }),
  );

  router.post(
    "/sign-out",
    route(async (req, res) => {
      const token = readSessionToken(req);
      if (token) {
        await service.sessions.forget(token);
        await service.backend.revokeSession(token).catch((error) => {
          service.logger.warn({ err: error }, "Control-plane session revocation failed");
        });
      }
      res.json({ ok: true });
    }),
  );

  return router;
}
