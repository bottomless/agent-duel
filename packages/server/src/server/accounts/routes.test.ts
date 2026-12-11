import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Router } from "express";
import pino from "pino";
import type { AccountsConfig } from "./config.js";
import {
  AccountsBackend,
  AccountsBackendUnavailableError,
  AccountsRequestError,
  type AccountUser,
} from "./backend.js";
import { createAccountsRouter } from "./routes.js";
import { createAccountsService, type AccountsService } from "./service.js";
import { verifySessionToken } from "./token.js";
import type { AcceptTermsRequest } from "@getpaseo/protocol/accounts/schemas";
import {
  clearArenaCredentials,
  confirmArenaSessionRejection,
  isArenaSessionRejected,
  issueArenaLaunchCredentials,
  readArenaCredentials,
  rejectArenaSession,
  resolveArenaRuntimeCredentials,
  type HostedArenaCredentials,
} from "./credentials.js";

const keys = generateKeyPairSync("ed25519");
const config: AccountsConfig = {
  controlPlaneUrl: "https://control.agentduel.test",
  development: true,
  sessionPublicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
};
const user = { id: "user-1", email: "dev@example.com", name: "Dev", image: null };
const otherUser = { id: "user-2", email: "other@example.com", name: "Other", image: null };

const acceptance: AcceptTermsRequest = {
  accepted: true,
  termsVersion: "v1",
  privacyPolicyVersion: "v1",
};
const legalAcceptance = {
  termsVersion: "v1",
  privacyPolicyVersion: "v1",
  acceptedAt: "2026-10-15T12:00:00.000Z",
};

interface TestSession {
  readonly account?: AccountUser;
  /** Signing is deterministic, so two sessions of one account need different claims. */
  readonly name?: string;
}

function sessionToken(session: TestSession = {}) {
  const account = session.account ?? user;
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: "agent-duel-control-plane",
      aud: "agent-duel-desktop",
      sub: account.id,
      email: account.email,
      name: session.name ?? account.name,
      image: account.image,
      method: "email",
      iat: now,
      exp: now + 60,
    }),
  ).toString("base64url");
  return `${header}.${payload}.${sign(null, Buffer.from(`${header}.${payload}`), keys.privateKey).toString("base64url")}`;
}

class StubBackend {
  unavailable = false;
  unavailableReason: "unreachable" | "unavailable" = "unreachable";
  requestError: AccountsRequestError | null = null;
  sent: { email: string; flowId: string } | null = null;
  claim: Awaited<ReturnType<AccountsBackend["claimFlow"]>> = { status: "pending" };

  accepted: { token: string; input: AcceptTermsRequest } | null = null;
  openedFlows: unknown[] = [];
  appOpens: unknown[] = [];
  /** Holds every app-open report until released, like a control plane that does not answer. */
  appOpenedHang: Promise<void> | null = null;

  private guard() {
    if (this.unavailable) {
      throw new AccountsBackendUnavailableError(new Error("offline"), this.unavailableReason);
    }
    if (this.requestError) throw this.requestError;
  }

  async methods() {
    this.guard();
    return { enabled: true, methods: ["email" as const, "github" as const] };
  }

  async openFlow(input: { desktopReturnUrl?: string }) {
    this.guard();
    this.openedFlows.push(input);
    return {
      flowId: input.desktopReturnUrl ?? "flow-1",
      secret: "secret-1",
      expiresAt: new Date().toISOString(),
    };
  }

  async claimFlow() {
    this.guard();
    return this.claim;
  }

  async sendMagicLink(input: { email: string; flowId: string }) {
    this.guard();
    this.sent = input;
  }

  oauthStartUrl(provider: "google" | "github", flowId: string) {
    return `${config.controlPlaneUrl}/api/auth/oauth/${provider}/start?flow=${flowId}`;
  }

  appOpenedCounted = true;
  async appOpened(input: unknown) {
    this.appOpens.push(input);
    await this.appOpenedHang;
    return this.appOpenedCounted;
  }

  revokeError: Error | null = null;
  /** Every token the control plane was asked to revoke, in order. */
  revokedTokens: string[] = [];
  async revokeSession(token: string) {
    this.revokedTokens.push(token);
    if (this.revokeError) throw this.revokeError;
  }
  /** Sessions the control plane revoked or expired; they still verify locally. */
  revoked = new Set<string>();
  /** Every token whose session was asked for, in order. */
  checked: string[] = [];

  async currentSession(token: string) {
    this.checked.push(token);
    this.guard();
    const session = verifySessionToken(token, keys.publicKey);
    if (!session || this.revoked.has(token)) throw new AccountsRequestError(401, "Not signed in");
    return { user: { ...session.user, legalAcceptance }, method: session.method };
  }
  async acceptTerms(token: string, input: AcceptTermsRequest) {
    const session = await this.currentSession(token);
    this.accepted = { token, input };
    return session;
  }
  async close() {}
}

let backend: StubBackend;
let router: Router;
let service: AccountsService;
let server: Server;
let baseUrl: string;
let shutdownCalls = 0;

beforeAll(async () => {
  const app = express();
  backend = new StubBackend();
  // Each test gets a fresh service, so no test inherits another's signed-in account.
  app.use("/api/auth", (req, res, next) => router(req, res, next));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  clearArenaCredentials();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

beforeEach(() => {
  backend.unavailable = false;
  backend.unavailableReason = "unreachable";
  backend.revokeError = null;
  backend.revokedTokens = [];
  backend.requestError = null;
  backend.sent = null;
  backend.accepted = null;
  backend.openedFlows = [];
  backend.appOpens = [];
  backend.appOpenedHang = null;
  backend.appOpenedCounted = true;
  backend.claim = { status: "pending" };
  backend.revoked.clear();
  backend.checked = [];
  shutdownCalls = 0;
  clearArenaCredentials();
  service = createAccountsService({
    config,
    logger: pino({ enabled: false }),
    appVersion: "0.4.0-beta.14",
    backend: backend as unknown as AccountsBackend,
    shutdownArena: async () => {
      shutdownCalls += 1;
    },
  });
  router = createAccountsRouter(service);
});

afterEach(async () => {
  vi.useRealTimers();
  await service.close();
});

async function authenticate(token: string) {
  const response = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { "x-paseo-session": token },
  });
  expect(response.status).toBe(200);
}

async function signOut(token: string) {
  const response = await fetch(`${baseUrl}/api/auth/sign-out`, {
    method: "POST",
    headers: { "x-paseo-session": token },
  });
  expect(response.status).toBe(200);
}

function issueRuntimeCapability(): HostedArenaCredentials {
  const launch = issueArenaLaunchCredentials(baseUrl);
  if (launch?.credentials.mode !== "hosted") throw new Error("Expected a signed-in Arena launch");
  return launch.credentials;
}

function arenaCredentials(token: string) {
  return {
    mode: "hosted",
    researchAccountID: verifySessionToken(token, keys.publicKey)!.user.id,
    researchPartition: createHash("sha256")
      .update(
        JSON.stringify([
          config.controlPlaneUrl,
          verifySessionToken(token, keys.publicKey)!.user.id,
        ]),
      )
      .digest("hex"),
    token,
    controlPlaneUrl: config.controlPlaneUrl,
  };
}

describe("account routes", () => {
  it("passes explicit acceptance to the authenticated account and reads the saved date", async () => {
    const token = sessionToken();
    const response = await fetch(`${baseUrl}/api/auth/accept-terms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paseo-session": token },
      body: JSON.stringify(acceptance),
    });
    expect(response.status).toBe(200);
    expect(backend.accepted).toEqual({ token, input: acceptance });
    expect((await response.json()).user.legalAcceptance).toEqual(legalAcceptance);
    const reload = await fetch(`${baseUrl}/api/auth/session`, {
      headers: { "x-paseo-session": token },
    });
    expect((await reload.json()).user.legalAcceptance).toEqual(legalAcceptance);
  });

  it("refuses missing authentication and unchecked acceptance without recording it", async () => {
    const unauthenticated = await fetch(`${baseUrl}/api/auth/accept-terms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(acceptance),
    });
    expect(unauthenticated.status).toBe(401);
    const unchecked = await fetch(`${baseUrl}/api/auth/accept-terms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paseo-session": sessionToken() },
      body: JSON.stringify({ ...acceptance, accepted: false }),
    });
    expect(unchecked.status).toBe(400);
    expect(backend.accepted).toBeNull();
  });

  it("returns a retryable save failure without recording acceptance", async () => {
    backend.unavailable = true;
    const response = await fetch(`${baseUrl}/api/auth/accept-terms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paseo-session": sessionToken() },
      body: JSON.stringify(acceptance),
    });
    expect(response.status).toBe(503);
    expect(backend.accepted).toBeNull();
  });

  it("does not open a sign-in flow without explicit acceptance", async () => {
    const response = await fetch(`${baseUrl}/api/auth/flow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(400);
  });
  it("reports the control plane's sign-in methods", async () => {
    const response = await fetch(`${baseUrl}/api/auth/methods`);
    expect(await response.json()).toEqual({ enabled: true, methods: ["email", "github"] });
  });

  it("passes the desktop return address when opening a flow", async () => {
    const desktopReturnUrl = `http://127.0.0.1:9911/accounts/return/${"a".repeat(64)}`;
    const response = await fetch(`${baseUrl}/api/auth/flow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ desktopReturnUrl, acceptance }),
    });
    expect((await response.json()).flowId).toBe(desktopReturnUrl);
  });

  it("passes the button and whether the install held a session on for the sign-in counts", async () => {
    const response = await fetch(`${baseUrl}/api/auth/flow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptance, method: "github", returning: true }),
    });
    expect(response.status).toBe(200);
    expect(backend.openedFlows).toEqual([{ acceptance, method: "github", returning: true }]);
  });

  it("answers an app open once the control plane counted it", async () => {
    let release = () => {};
    backend.appOpenedHang = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered = false;
    const response = fetch(`${baseUrl}/api/auth/opened`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "signed-out", launch: "first", returning: false }),
    }).finally(() => {
      answered = true;
    });
    await vi.waitFor(() => expect(backend.appOpens).toHaveLength(1));
    expect(answered).toBe(false);
    release();
    expect((await response).status).toBe(204);
    expect(backend.appOpens).toEqual([
      { session: "signed-out", launch: "first", returning: false },
    ]);
  });

  it("answers 502 for an app open the control plane did not count", async () => {
    backend.appOpenedCounted = false;
    const response = await fetch(`${baseUrl}/api/auth/opened`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "signed-out", launch: "first", returning: false }),
    });
    expect(response.status).toBe(502);
  });

  it("refuses an app open that does not say what it was", async () => {
    const response = await fetch(`${baseUrl}/api/auth/opened`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session: "signed-out",
        launch: "first",
        returning: false,
        email: "dev@example.com",
      }),
    });
    expect(response.status).toBe(400);
    const missing = await fetch(`${baseUrl}/api/auth/opened`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "maybe" }),
    });
    expect(missing.status).toBe(400);
    const noReturning = await fetch(`${baseUrl}/api/auth/opened`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "signed-out", launch: "first" }),
    });
    expect(noReturning.status).toBe(400);
    expect(backend.appOpens).toEqual([]);
  });

  it("verifies a claimed session locally and installs the Arena credential", async () => {
    const token = sessionToken();
    backend.claim = { status: "signed-in", sessionToken: token, method: "email", user };
    const response = await fetch(`${baseUrl}/api/auth/flow/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: "flow-1", secret: "secret-1" }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("signed-in");
    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()).toEqual({
      credentials: arenaCredentials(token),
      version: expect.any(Number),
    });

    backend.unavailable = true;
    const offline = await fetch(`${baseUrl}/api/auth/session`, {
      headers: { "x-paseo-session": token },
    });
    expect(offline.status).toBe(503);
  });

  it("does not restart Arena when the same token is resolved again", async () => {
    const token = sessionToken();
    backend.claim = { status: "signed-in", sessionToken: token, method: "email", user };
    await fetch(`${baseUrl}/api/auth/flow/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: "flow-1", secret: "secret-1" }),
    });
    shutdownCalls = 0;

    const response = await fetch(`${baseUrl}/api/auth/flow/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: "flow-1", secret: "secret-1" }),
    });

    expect(response.status).toBe(200);
    expect(shutdownCalls).toBe(0);
  });

  it("keeps Arena running when the same account presents another session", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    await authenticate(desktop);
    expect(shutdownCalls).toBe(1);
    const installed = readArenaCredentials()!;
    const runtime = issueRuntimeCapability();

    await authenticate(browser);

    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()).toEqual({
      credentials: arenaCredentials(browser),
      version: installed.version,
    });
    expect(resolveArenaRuntimeCredentials(runtime.token)).toEqual(arenaCredentials(browser));
  });

  it("restarts Arena and forgets earlier sessions when the account changes", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    const other = sessionToken({ account: otherUser });
    await authenticate(desktop);
    await authenticate(browser);
    const runtime = issueRuntimeCapability();
    shutdownCalls = 0;

    await authenticate(other);

    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(other));
    expect(resolveArenaRuntimeCredentials(runtime.token)).toBeNull();

    await signOut(other);

    expect(shutdownCalls).toBe(2);
    expect(readArenaCredentials()).toBeNull();
  });

  it("falls back to another session of the account when the active one signs out", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    await authenticate(desktop);
    await authenticate(browser);
    const installed = readArenaCredentials()!;
    const runtime = issueRuntimeCapability();
    shutdownCalls = 0;

    await signOut(browser);

    expect(shutdownCalls).toBe(0);
    expect(readArenaCredentials()).toEqual({
      credentials: arenaCredentials(desktop),
      version: installed.version,
    });
    expect(resolveArenaRuntimeCredentials(runtime.token)).toEqual(arenaCredentials(desktop));

    await signOut(desktop);

    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()).toBeNull();
    expect(resolveArenaRuntimeCredentials(runtime.token)).toBeNull();
  });

  it("only forgets a signed-out session that is not active", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    await authenticate(desktop);
    await authenticate(browser);
    shutdownCalls = 0;

    await signOut(desktop);

    expect(shutdownCalls).toBe(0);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(browser));

    await signOut(browser);

    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()).toBeNull();
  });

  it("never forwards a signed-out session again, though another tab still presents it", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    await authenticate(desktop);
    await authenticate(browser);
    await signOut(browser);
    shutdownCalls = 0;

    await authenticate(browser);

    expect(shutdownCalls).toBe(0);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(desktop));
  });

  it("stops forwarding a session the control plane rejected until a new sign-in replaces it", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    await authenticate(desktop);
    const installed = readArenaCredentials()!;
    const runtime = issueRuntimeCapability();
    shutdownCalls = 0;
    backend.revoked.add(desktop);

    expect(await confirmArenaSessionRejection(desktop)).toBe("rejected");

    expect(isArenaSessionRejected()).toBe(true);
    const fresh = sessionToken({ name: "Fresh" });
    await authenticate(fresh);
    // Replaced in place: the running Arena child keeps its capability, so a waiting contestant
    // continues on the new session.
    expect(shutdownCalls).toBe(0);
    expect(isArenaSessionRejected()).toBe(false);
    expect(readArenaCredentials()).toEqual({
      credentials: arenaCredentials(fresh),
      version: installed.version,
    });
    expect(resolveArenaRuntimeCredentials(runtime.token)).toEqual(arenaCredentials(fresh));

    // It still verifies locally, but the control plane refuses it, so it is never forwarded again.
    const again = await fetch(`${baseUrl}/api/auth/session`, {
      headers: { "x-paseo-session": desktop },
    });
    expect(again.status).toBe(401);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(fresh));
  });

  it("does not reject a session the control plane's session route still accepts", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    await authenticate(desktop);

    expect(await confirmArenaSessionRejection(desktop)).toBe("accepted");
    expect(isArenaSessionRejected()).toBe(false);
  });

  it("forwards a refused session again once the control plane accepts it", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    await authenticate(desktop);
    // Refused once, as a model's 401 used to be read.
    rejectArenaSession(desktop);
    expect(isArenaSessionRejected()).toBe(true);

    // The app's recheck reaches the control plane, which accepts the session.
    await authenticate(desktop);

    expect(isArenaSessionRejected()).toBe(false);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(desktop));
  });

  it("falls back to another session of the account when the control plane rejects one", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    await authenticate(desktop);
    await authenticate(browser);

    backend.revoked.add(browser);
    expect(await confirmArenaSessionRejection(browser)).toBe("rejected");
    // Credential changes run in order, so this request settles after the fallback.
    await authenticate(desktop);

    expect(isArenaSessionRejected()).toBe(false);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(desktop));
  });

  it("does not fall back to a session the control plane refuses too", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    await authenticate(desktop);
    await authenticate(browser);
    // Both sessions of the account revoked together.
    backend.revoked.add(browser);
    backend.revoked.add(desktop);
    backend.checked = [];

    expect(await confirmArenaSessionRejection(browser)).toBe("rejected");
    await vi.waitFor(() => expect(backend.checked).toEqual([browser, desktop]));
    await new Promise((resolve) => setImmediate(resolve));

    expect(isArenaSessionRejected()).toBe(true);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(browser));

    // A new sign-in still replaces the refused session in place.
    const fresh = sessionToken({ name: "Fresh" });
    await authenticate(fresh);
    expect(isArenaSessionRejected()).toBe(false);
    expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(fresh));
  });

  it("remembers the latest four sessions of the account", async () => {
    const tokens = ["One", "Two", "Three", "Four", "Five"].map((name) => sessionToken({ name }));
    for (const token of tokens) await authenticate(token);
    shutdownCalls = 0;

    for (const [index, token] of tokens.slice(2).toReversed().entries()) {
      await signOut(token);
      expect(shutdownCalls).toBe(0);
      expect(readArenaCredentials()?.credentials).toEqual(arenaCredentials(tokens[3 - index]!));
    }
    // The first session fell out of what is remembered, so the last one's sign-out restarts.
    await signOut(tokens[1]!);

    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()).toBeNull();
  });

  it("does not fall back to an expired session", async () => {
    const desktop = sessionToken({ name: "Desktop" });
    const browser = sessionToken({ name: "Browser" });
    await authenticate(desktop);
    await authenticate(browser);
    shutdownCalls = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 120_000);

    await signOut(browser);

    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()).toBeNull();
  });

  it("normalizes email and delegates delivery to the control plane", async () => {
    const response = await fetch(`${baseUrl}/api/auth/magic-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: " Dev@Example.com ", flowId: "flow-1" }),
    });
    expect(response.status).toBe(200);
    expect(backend.sent).toEqual({ email: "dev@example.com", flowId: "flow-1" });
  });

  it("redirects OAuth starts to the control plane", async () => {
    const response = await fetch(`${baseUrl}/api/auth/oauth/github/start?flow=flow-1`, {
      redirect: "manual",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `${config.controlPlaneUrl}/api/auth/oauth/github/start?flow=flow-1`,
    );
  });

  it("reports control-plane outages when account data cannot be refreshed", async () => {
    backend.unavailable = true;
    const methods = await fetch(`${baseUrl}/api/auth/methods`);
    expect(methods.status).toBe(503);
    const session = await fetch(`${baseUrl}/api/auth/session`, {
      headers: { "x-paseo-session": sessionToken() },
    });
    expect(session.status).toBe(503);
  });

  it("names the server, not the daemon, in a control-plane outage, and whether it answered", async () => {
    backend.unavailable = true;
    const unreachable = await fetch(`${baseUrl}/api/auth/methods`);
    expect(await unreachable.json()).toEqual({
      error:
        "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again.",
      code: "control_plane_unreachable",
    });

    backend.unavailableReason = "unavailable";
    const failing = await fetch(`${baseUrl}/api/auth/flow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptance }),
    });
    expect(failing.status).toBe(503);
    expect(await failing.json()).toEqual({
      error: "Agent Duel's server isn't answering right now. Try again in a few minutes.",
      code: "control_plane_unavailable",
    });
  });

  it("signs out on this computer even when the control plane cannot hear of it", async () => {
    const token = sessionToken();
    await authenticate(token);
    shutdownCalls = 0;
    backend.revokeError = new AccountsBackendUnavailableError(new Error("connect timeout"));

    await signOut(token);

    expect(backend.revokedTokens).toEqual([token]);
    expect(shutdownCalls).toBe(1);
    expect(readArenaCredentials()).toBeNull();
  });

  it("preserves actionable control-plane errors", async () => {
    backend.requestError = new AccountsRequestError(429, "Too many requests");
    const response = await fetch(`${baseUrl}/api/auth/magic-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "dev@example.com", flowId: "flow-1" }),
    });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "Too many requests" });
  });
});
