import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SINGLE_AGENT_ALLOWANCE_CODE,
  SINGLE_AGENT_ALLOWANCE_MESSAGE,
} from "@getpaseo/protocol/accounts/schemas";
import { createArenaRuntimeRouter } from "./arena-runtime-router.js";
import {
  arenaTermsRefusals,
  arenaUpdateRefusals,
  controlPlaneFailedBody,
  isControlPlaneFailure,
} from "./control-plane-outcomes.js";
import {
  arenaSessionRefusals,
  clearArenaCredentials,
  installArenaCredentials,
  isArenaSessionRejected,
  issueArenaLaunchCredentials,
  rejectArenaSession,
  replaceArenaCredentialsToken,
  setArenaSessionVerifier,
  type ArenaSessionVerdict,
  type HostedArenaCredentials,
} from "./credentials.js";

let server: Server;
let baseUrl: string;
const upstream = vi.fn<typeof fetch>();
const warn = vi.fn();

beforeAll(async () => {
  const app = express();
  app.use(
    "/api/arena-runtime",
    createArenaRuntimeRouter({
      logger: { warn },
      appVersion: "0.4.0-beta.14",
      fetchImpl: upstream,
    }),
  );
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
  clearArenaCredentials();
  setArenaSessionVerifier(null);
  upstream.mockReset();
});

function issueRuntimeCapability(): HostedArenaCredentials {
  const launch = issueArenaLaunchCredentials(baseUrl);
  if (launch?.credentials.mode !== "hosted") throw new Error("Expected a signed-in Arena launch");
  return launch.credentials;
}

describe("Arena runtime proxy", () => {
  it.each(["advertised", "unexpected", "fast-clock-outage", "suspended-clock", "revoked-session"])(
    "finishes after switching accounts despite storage and renewal failures (%s)",
    async (scenario) => {
      const fast = scenario === "fast-clock-outage";
      // The control plane revokes A's session while its token stays installed, as after a remote sign-out.
      const revoked = scenario === "revoked-session";
      const sleep = scenario === "suspended-clock";
      const sleepMs = 15 * 60_000;
      const knownExpiry = scenario === "advertised";
      const started = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(started + (fast ? 3_600_000 : 0));
      let refused = true;
      let stalePuts = 0;
      let renewedPuts = 0;
      let renewals = 0;
      const dir = await mkdtemp(join(tmpdir(), "arena-transfer-"));
      const staging = join(dir, "staging");
      await mkdir(staging);
      const file = join(staging, "fixture");
      const data = Buffer.from("firstlast");
      await writeFile(file, data);
      const captureID = "d".repeat(64);
      const endpoint = "http://127.0.0.1:4566";
      const origin = "http://127.0.0.1:8790";
      const login = (account: string) =>
        installArenaCredentials({
          mode: "hosted",
          token: "fixture-" + account,
          controlPlaneUrl: origin,
          researchAccountID: account,
          researchPartition: account,
        });
      login("a");
      const storage: Buffer[] = [];
      const calls: string[] = [];
      let next!: HostedArenaCredentials;
      let duplicateStatus: number | undefined;
      async function storePart(url: string, init?: RequestInit) {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        const part = Buffer.from(init?.body as Uint8Array);
        expect(new Headers(init?.headers).get("x-amz-checksum-sha256")).toBe(
          createHash("sha256").update(part).digest("base64"),
        );
        if (String(url).endsWith("/part/2")) {
          stalePuts++;
          return new Response(null, { status: 403 });
        }
        if (String(url).endsWith("/renewed/2")) {
          if (++renewedPuts === 1) throw new TypeError("connection reset");
          if (renewedPuts <= (fast ? 5 : 2)) return new Response(null, { status: 503 });
        }
        storage.push(part);
        if (storage.length === 1) {
          if (!fast) clock.mockReturnValue(started + (sleep ? sleepMs : 120_000));
          if (revoked) rejectArenaSession("fixture-a");
          else {
            clearArenaCredentials();
            login("b");
            next = issueRuntimeCapability();
            if (knownExpiry) {
              // B's engine sees A's keyed job while A's committed part is still in flight.
              const duplicate = await fetch(address + "/api/research/snapshots", {
                method: "POST",
                headers: {
                  Authorization: "Bearer " + next.token,
                  "Content-Type": "application/json",
                  "x-research-battle": "fixture",
                  "x-research-battle-signature": "fixture",
                },
                body: JSON.stringify({
                  action: "begin",
                  bytes: data.length,
                  sha256: createHash("sha256").update(data).digest("hex"),
                }),
              });
              duplicateStatus = duplicate.status;
              await duplicate.body?.cancel();
            }
          }
        }
        return new Response(null, { headers: { etag: "stored-" + storage.length } });
      }
      function renewPart(init?: RequestInit) {
        calls.push("renewPart");
        if (fast)
          expect(Math.abs(JSON.parse(String(init?.body)).time - started)).toBeLessThan(60_000);
        if (++renewals === 1) {
          if (sleep) {
            expect(JSON.parse(String(init?.body)).time).toBeLessThan(started + 60_000);
            return Response.json(
              {
                code: "renewal_clock_skew",
                serverTime: new Date(started + sleepMs).toISOString(),
              },
              { status: 403 },
            );
          }
          return new Response(null, { status: 502 });
        }
        if (sleep)
          expect(Math.abs(JSON.parse(String(init?.body)).time - started - sleepMs)).toBeLessThan(
            60_000,
          );
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return Response.json({
          urls: [{ partNumber: 2, bytes: 4, url: endpoint + "/renewed/2" }],
        });
      }
      const execute = vi.fn<typeof fetch>(async (url, init) => {
        if (String(url).startsWith(endpoint)) return storePart(String(url), init);
        const headers = new Headers(init?.headers);
        if (headers.has("x-research-renewal")) return renewPart(init);
        if (headers.has("x-research-battle"))
          return Response.json({ status: "uploading", captureID, partBytes: 5, parts: [] });
        expect(headers.get("authorization")).toBe("Bearer fixture-a");
        const body = JSON.parse(
          init?.body instanceof ArrayBuffer
            ? Buffer.from(init.body).toString()
            : String(init?.body),
        );
        calls.push(body.action);
        if (body.action === "begin")
          return Response.json({ status: "uploading", captureID, partBytes: 5, parts: [] });
        if (body.action === "sign" && refused) {
          refused = false;
          return Response.json(
            { error: "private diagnostic", code: "verification_failed" },
            { status: 422 },
          );
        }
        if (body.action === "sign")
          return Response.json({
            ...(knownExpiry || fast || sleep
              ? { expiresAt: new Date(started + 60_000).toISOString() }
              : {}),
            urls: [
              { partNumber: 1, bytes: 5, url: endpoint + "/part/1" },
              { partNumber: 2, bytes: 4, url: endpoint + "/part/2" },
            ],
          });
        if (body.action === "finishWhenStored")
          return Response.json({
            accepted: true,
            ...(fast || sleep
              ? {
                  serverTime: new Date(started).toISOString(),
                  renewUntil: new Date(started + (sleep ? 2 * sleepMs : 60_000)).toISOString(),
                }
              : {}),
          });
        throw new Error("Unexpected cloud request");
      });
      const app = express();
      app.use(
        "/api/arena-runtime",
        createArenaRuntimeRouter({
          logger: { warn },
          appVersion: "test",
          snapshotDirectory: dir,
          snapshotStorageEndpoint: endpoint,
          fetchImpl: execute,
        }),
      );
      const daemon = createServer(app);
      await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
      const address =
        "http://127.0.0.1:" + (daemon.address() as AddressInfo).port + "/api/arena-runtime";
      const send = (runtime: HostedArenaCredentials, route: string, body: object) =>
        fetch(address + route, {
          method: "POST",
          headers: { Authorization: "Bearer " + runtime.token, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      try {
        const owner = issueRuntimeCapability();
        expect(
          (
            await send(owner, "/api/research/snapshots", {
              action: "begin",
              bytes: data.length,
              sha256: createHash("sha256").update(data).digest("hex"),
            })
          ).ok,
        ).toBe(true);
        const plan = { captureID, file, rate: 0 };
        const rejected = await send(owner, "/snapshot-storage-transfer", plan);
        expect(rejected.status).toBe(422);
        expect(await rejected.json()).toEqual({
          error: "Storage transfer did not finish",
          code: "verification_failed",
        });
        await send(owner, "/api/research/snapshots", {
          action: "begin",
          bytes: data.length,
          sha256: createHash("sha256").update(data).digest("hex"),
        });
        expect(await (await send(owner, "/snapshot-storage-transfer", plan)).json()).toHaveLength(
          1,
        );
        await vi.waitFor(() => expect(storage).toHaveLength(2), { timeout: fast ? 20_000 : 6000 });
        expect(Buffer.concat(storage)).toEqual(data);
        expect(calls).toEqual([
          "begin",
          "sign",
          "begin",
          "sign",
          "finishWhenStored",
          "renewPart",
          "renewPart",
        ]);
        if (knownExpiry) expect(duplicateStatus).toBe(503);
        expect(stalePuts).toBe(knownExpiry ? 0 : 1);
        expect(renewedPuts).toBe(fast ? 6 : 3);
        expect((await send(owner, "/snapshot-storage-transfer", plan)).status).toBe(401);
        if (!revoked) expect((await send(next, "/snapshot-storage-transfer", plan)).ok).toBe(false);
      } finally {
        clock.mockRestore();
        await new Promise<void>((resolve) => daemon.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
    25_000,
  );

  it("finishes a committed upload after the app quits with another account signed in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arena-transfer-"));
    await mkdir(join(dir, "staging"));
    const file = join(dir, "staging", "fixture");
    const data = Buffer.from("firstlast");
    await writeFile(file, data);
    const captureID = "e".repeat(64);
    const endpoint = "http://127.0.0.1:4566";
    const origin = "http://127.0.0.1:8790";
    const login = (account: string) =>
      installArenaCredentials({
        mode: "hosted",
        token: "fixture-" + account,
        controlPlaneUrl: origin,
        researchAccountID: account,
        researchPartition: account,
      });
    const stored: string[] = [];
    let renewalKey = "";
    // The first daemon: account A commits the upload, then B signs in and the app quits during part 2.
    const first = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).startsWith(endpoint)) {
        if (String(url).endsWith("/part/2")) return new Promise<Response>(() => {});
        stored.push("1:" + Buffer.from(init?.body as Uint8Array).toString());
        clearArenaCredentials();
        login("b");
        return new Response(null, { headers: { etag: "stored-1" } });
      }
      const body = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString());
      if (body.action === "begin")
        return Response.json({ status: "uploading", captureID, partBytes: 5, parts: [] });
      if (body.action === "sign")
        return Response.json({
          urls: [
            { partNumber: 1, bytes: 5, url: endpoint + "/part/1" },
            { partNumber: 2, bytes: 4, url: endpoint + "/part/2" },
          ],
        });
      if (body.action === "finishWhenStored") {
        renewalKey = body.renewal.key;
        return Response.json({
          accepted: true,
          serverTime: new Date().toISOString(),
          renewUntil: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      throw new Error("Unexpected cloud request");
    });
    const daemon = (execute: typeof fetch) => {
      const app = express();
      app.use(
        "/api/arena-runtime",
        createArenaRuntimeRouter({
          logger: { warn },
          appVersion: "test",
          snapshotDirectory: dir,
          snapshotStorageEndpoint: endpoint,
          fetchImpl: execute,
        }),
      );
      return app;
    };
    const firstDaemon = createServer(daemon(first));
    await new Promise<void>((resolve) => firstDaemon.listen(0, "127.0.0.1", resolve));
    const address =
      "http://127.0.0.1:" + (firstDaemon.address() as AddressInfo).port + "/api/arena-runtime";
    const records = join(dir, "detached-uploads");
    try {
      login("a");
      const owner = issueRuntimeCapability();
      const send = (route: string, body: object) =>
        fetch(address + route, {
          method: "POST",
          headers: { Authorization: "Bearer " + owner.token, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      await send("/api/research/snapshots", {
        action: "begin",
        bytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
      });
      await send("/snapshot-storage-transfer", { captureID, file, rate: 0 });
      await vi.waitFor(async () => {
        const [name] = await readdir(records);
        expect(JSON.parse(await readFile(join(records, name!), "utf8")).stored).toEqual([1]);
      });
      const [name] = await readdir(records);
      expect((await stat(join(records, name!))).mode & 0o777).toBe(0o600);
    } finally {
      await new Promise<void>((resolve) => firstDaemon.close(() => resolve()));
    }
    // The restarted daemon has no session at all. It renews part 2 with the saved key.
    clearArenaCredentials();
    const cloud: string[] = [];
    const second = vi.fn<typeof fetch>(async (url, init) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      if (String(url).startsWith(endpoint)) {
        stored.push("2:" + Buffer.from(init?.body as Uint8Array).toString());
        return new Response(null, { headers: { etag: "stored-2" } });
      }
      const body = JSON.parse(String(init?.body));
      cloud.push(body.action);
      const message = JSON.stringify([
        "agent-duel.renew-part.v1",
        captureID,
        body.partNumber,
        body.time,
      ]);
      expect(body.key).toBe(renewalKey);
      expect(
        verifySignature(
          null,
          Buffer.from(message),
          createPublicKey({ key: Buffer.from(body.key, "base64"), format: "der", type: "spki" }),
          Buffer.from(body.signature, "base64"),
        ),
      ).toBe(true);
      return Response.json({ urls: [{ partNumber: 2, bytes: 4, url: endpoint + "/renewed/2" }] });
    });
    try {
      // A direct upload already owns the desktop's storage slot when the daemon resumes.
      const { DatabaseSync } = await import("node:sqlite");
      const lock = new DatabaseSync(join(dir, "storage-lock.sqlite"));
      try {
        lock.exec("BEGIN IMMEDIATE");
        daemon(second);
        await vi.waitFor(() => expect(cloud).toEqual(["renewPart"]));
        expect(stored).toEqual(["1:first"]);
      } finally {
        lock.close();
      }
      await vi.waitFor(async () => expect(await readdir(records)).toEqual([]));
      expect(stored).toEqual(["1:first", "2:last"]);
      expect(cloud).toEqual(["renewPart"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects the session only when the control plane's session route refuses it too", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "revoked-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const verify = vi.fn(async (): Promise<ArenaSessionVerdict> => "rejected");
    setArenaSessionVerifier(verify);
    upstream.mockImplementation(async () =>
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const post = (path: string) =>
      fetch(`${baseUrl}/api/arena-runtime${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", kind: "battle", scopeID: "battle-1" }),
      });

    expect(isArenaSessionRejected()).toBe(false);
    const refusalsBefore = arenaSessionRefusals();
    const assignment = await post("/api/arena/assignments");
    expect(assignment.status).toBe(401);
    expect(await assignment.json()).toEqual({
      error: "Your session expired. Sign in again to continue.",
      type: "arena_session_rejected",
    });
    expect(verify).toHaveBeenCalledWith("revoked-session-token");
    expect(isArenaSessionRejected()).toBe(true);
    expect(arenaSessionRefusals()).toBe(refusalsBefore + 1);

    // Answered here from now on, in the OpenRouter shape the engine waits on, without sending the
    // refused token again.
    const contestant = await post("/api/openrouter/api/v1/chat/completions");
    expect(await contestant.json()).toEqual({
      error: {
        message: "Your session expired. Sign in again to continue.",
        type: "arena_session_rejected",
      },
    });
    const research = await post("/api/research");
    expect(research.status).toBe(401);
    expect((await post("/api/research/snapshots")).status).toBe(401);
    expect(upstream).toHaveBeenCalledOnce();
    // A research upload retries on its own schedule; it is not a refused user request.
    expect(arenaSessionRefusals()).toBe(refusalsBefore + 2);

    // Another session of the account replaces the refused one in place.
    replaceArenaCredentialsToken("fresh-session-token");
    expect(isArenaSessionRejected()).toBe(false);
  });

  it("keeps a contestant waiting when the session route gives no answer, and backs off the checks", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const verify = vi.fn(async (): Promise<ArenaSessionVerdict> => "unknown");
    setArenaSessionVerifier(verify);
    upstream.mockImplementation(async () =>
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const post = (path: string) =>
      fetch(`${baseUrl}/api/arena-runtime${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "contestant" }),
      });

    const contestant = await post("/api/openrouter/api/v1/chat/completions");
    expect(contestant.status).toBe(503);
    expect(await contestant.json()).toEqual({
      error: { message: "Arena network is unavailable", type: "arena_network_unavailable" },
    });
    const research = await post("/api/research");
    expect(research.status).toBe(502);

    // Never a sign-out, and no second check inside the backoff.
    expect(isArenaSessionRejected()).toBe(false);
    expect(verify).toHaveBeenCalledOnce();
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("sends a request again on the new session when a sign-in replaced the refused one", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "revoked-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    setArenaSessionVerifier(async () => {
      // The user signs in again while the old session is checked.
      replaceArenaCredentialsToken("fresh-session-token");
      return "rejected";
    });
    upstream.mockImplementation(async (_url, init) =>
      new Headers(init?.headers).get("authorization") === "Bearer fresh-session-token"
        ? Response.json({ ok: true })
        : Response.json({ error: "Unauthorized" }, { status: 401 }),
    );

    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "contestant" }),
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(isArenaSessionRejected()).toBe(false);
  });

  it("passes a model's own 401 through when the control plane still accepts the session", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    setArenaSessionVerifier(async () => "accepted");
    upstream.mockImplementation(async () =>
      Response.json({ error: { message: "Invalid API key" } }, { status: 401 }),
    );

    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "contestant" }),
      },
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { message: "Invalid API key" } });
    expect(isArenaSessionRejected()).toBe(false);
  });

  it("exchanges a local capability for the account session on an allowed route", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    upstream.mockResolvedValue(
      new Response('data: {"ok":true}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream", "x-arena-prompt-preview": "1" },
      }),
    );

    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "assignment-1",
          "X-Arena-Scope-ID": "battle-1",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000001",
          "X-Arena-Compaction": "auto",
          "X-Arena-Follow-Up": "1",
          "X-Arena-Follow-Up-Target": "both",
          "X-Arena-Fully-Pasted-Chars": "1200",
          "X-Arena-Prompt-Command": "1",
        },
        body: JSON.stringify({ model: "contestant", stream: true }),
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-arena-prompt-preview")).toBe("1");
    expect(await response.text()).toBe('data: {"ok":true}\n\n');
    expect(runtime.token).not.toBe("account-session-token");
    expect(runtime.controlPlaneUrl).toBe(`${baseUrl}/api/arena-runtime`);
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://control.agentduel.test/api/openrouter/api/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account-session-token");
    expect(new Headers(init?.headers).get("x-arena-assignment-id")).toBe("assignment-1");
    expect(new Headers(init?.headers).get("x-arena-scope-id")).toBe("battle-1");
    expect(new Headers(init?.headers).get("x-arena-generation-id")).toBe(
      "gen_00000000000000000000000000000001",
    );
    expect(new Headers(init?.headers).get("x-agent-duel-version")).toBe("0.4.0-beta.14");
    expect(new Headers(init?.headers).get("x-agent-duel-os")).toBe(process.platform);
    expect(new Headers(init?.headers).get("x-agent-duel-arch")).toBe(process.arch);
    expect(new Headers(init?.headers).get("x-arena-compaction")).toBe("auto");
    // The control plane charges a follow-up to the allowance for its target: one agent or both.
    expect(new Headers(init?.headers).get("x-arena-follow-up")).toBe("1");
    expect(new Headers(init?.headers).get("x-arena-follow-up-target")).toBe("both");
    expect(new Headers(init?.headers).get("x-arena-prompt-command")).toBe("1");
    expect(new Headers(init?.headers).get("x-arena-fully-pasted-chars")).toBe("1200");
  });

  it("stops the control-plane request when the Arena runtime disconnects mid-stream", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    let upstreamSignal: AbortSignal | undefined;
    let upstreamCancelled = false;
    upstream.mockImplementation(async (_input, init) => {
      upstreamSignal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
          },
          cancel() {
            upstreamCancelled = true;
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    });
    const client = new AbortController();

    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`,
      {
        method: "POST",
        signal: client.signal,
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "contestant", stream: true }),
      },
    );
    const reader = response.body!.getReader();
    await reader.read();
    client.abort();

    await vi.waitFor(() => {
      expect(upstreamSignal?.aborted).toBe(true);
      expect(upstreamCancelled).toBe(true);
    });
  });

  it("preserves neutral payment errors and Retry-After across the desktop proxy", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const body = { error: { code: "arena_temporary_budget", message: "Temporary request budget" } };
    upstream.mockResolvedValue(
      Response.json(body, { status: 402, headers: { "Retry-After": "60" } }),
    );
    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "contestant" }),
      },
    );
    expect(response.status).toBe(402);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.json()).toEqual(body);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("lets a contestant wait only when its request never reached the control plane", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const failure = (message: string, code: string, syscall?: string) =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error(message), { code, ...(syscall ? { syscall } : {}) }),
      });
    // Several addresses for one host: one failure per address.
    const refusedEverywhere = new TypeError("fetch failed", {
      cause: new AggregateError([
        Object.assign(new Error("connect ECONNREFUSED ::1"), { code: "ECONNREFUSED" }),
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" }),
      ]),
    });
    const send = (path: string) =>
      fetch(`${baseUrl}/api/arena-runtime${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "contestant" }),
      });

    // The shapes Node's fetch gives (probed against real sockets in the round-6 test). A connection
    // that broke before any answer waits too: a network that resets some of them would otherwise
    // fail the side once a two-minute window of resets lines up.
    for (const error of [
      failure("getaddrinfo ENOTFOUND control.agentduel.test", "ENOTFOUND", "getaddrinfo"),
      failure("connect ECONNREFUSED 127.0.0.1:8813", "ECONNREFUSED", "connect"),
      failure("Connect Timeout Error", "UND_ERR_CONNECT_TIMEOUT"),
      refusedEverywhere,
      failure("read ECONNRESET", "ECONNRESET", "read"),
      failure("other side closed", "UND_ERR_SOCKET"),
      failure(
        "Client network socket disconnected before secure TLS connection was established",
        "ECONNRESET",
      ),
      failure("write EPIPE", "EPIPE", "write"),
    ]) {
      upstream.mockRejectedValueOnce(error);
      const contestant = await send("/api/openrouter/api/v1/chat/completions");
      expect(contestant.status).toBe(503);
      expect(await contestant.json()).toEqual({
        error: { message: "Arena network is unavailable", type: "arena_network_unavailable" },
      });
    }

    // The control plane took the request and is slow to answer: the retry budget, as for an answer.
    // So does a certificate that fails validation, which fails every attempt the same way.
    for (const error of [
      failure("Headers Timeout Error", "UND_ERR_HEADERS_TIMEOUT"),
      failure("Body Timeout Error", "UND_ERR_BODY_TIMEOUT"),
      failure("certificate has expired", "CERT_HAS_EXPIRED"),
      failure("unable to verify the first certificate", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"),
      failure("self-signed certificate in certificate chain", "SELF_SIGNED_CERT_IN_CHAIN"),
      new Error("not a network failure"),
    ]) {
      upstream.mockRejectedValueOnce(error);
      expect((await send("/api/openrouter/api/v1/chat/completions")).status).toBe(502);
    }
    // The control plane answered, so its error is the request's own.
    upstream.mockResolvedValueOnce(Response.json({ error: "Upstream failed" }, { status: 500 }));
    expect((await send("/api/openrouter/api/v1/chat/completions")).status).toBe(500);
    // Only a contestant waits; other routes fail.
    upstream.mockRejectedValueOnce(failure("connect ECONNREFUSED", "ECONNREFUSED"));
    expect((await send("/api/arena/assignments")).status).toBe(502);
  });

  it("names a terms refusal and replaces a failed assignment's text with a marked one", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const send = (path: string) =>
      fetch(`${baseUrl}/api/arena-runtime${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create" }),
      });
    const termsBefore = arenaTermsRefusals();
    const terms = {
      error: "Accept the current Terms of Service",
      code: "terms_acceptance_required",
    };

    upstream.mockResolvedValueOnce(Response.json(terms, { status: 403 }));
    const refused = await send("/api/arena/assignments");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual(terms);
    expect(arenaTermsRefusals()).toBe(termsBefore + 1);

    upstream.mockResolvedValueOnce(
      Response.json({ error: "Arena contestant is unavailable: Hidden Model" }, { status: 400 }),
    );
    const pool = await send("/api/arena/assignments");
    expect(pool.status).toBe(400);
    const body = (await pool.json()) as { error: string };
    expect(body.error).not.toContain("Hidden Model");
    expect(isControlPlaneFailure(new Error(body.error))).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("Hidden Model") }),
      "Arena control plane refused an assignment",
    );

    // A refused build passes in the control plane's words, with the download link.
    const updatesBefore = arenaUpdateRefusals();
    const update = {
      error:
        "This version of Agent Duel is no longer supported. Download the latest version: https://example.test/releases/latest",
      code: "app_update_required",
    };
    upstream.mockResolvedValueOnce(Response.json(update, { status: 403 }));
    const outdated = await send("/api/arena/assignments");
    expect(outdated.status).toBe(403);
    expect(await outdated.json()).toEqual(update);
    expect(arenaUpdateRefusals()).toBe(updatesBefore + 1);

    // A used-up single-agent allowance reaches the engine in the daemon's words, which start
    // with "Arena " so the engine shows them; the control plane's own text stays out.
    upstream.mockResolvedValueOnce(
      Response.json(
        { error: "control plane text", code: SINGLE_AGENT_ALLOWANCE_CODE },
        { status: 403 },
      ),
    );
    const limited = await send("/api/arena/assignments");
    expect(limited.status).toBe(403);
    const limitedBody = (await limited.json()) as { error: string; code: string };
    expect(limitedBody).toEqual({
      error: SINGLE_AGENT_ALLOWANCE_MESSAGE,
      code: SINGLE_AGENT_ALLOWANCE_CODE,
    });
    expect(limitedBody.error.startsWith("Arena ")).toBe(true);
    expect(isControlPlaneFailure(new Error(limitedBody.error))).toBe(false);

    // The router's own failure on the assignment route is marked too.
    upstream.mockRejectedValueOnce(new Error("socket hang up"));
    const down = (await (await send("/api/arena/assignments")).json()) as { error: string };
    expect(isControlPlaneFailure(new Error(down.error))).toBe(true);

    // A payment refusal carries fixed text; comparison and metadata fail with their status only.
    upstream.mockResolvedValueOnce(Response.json({ error: "Add credits" }, { status: 402 }));
    expect(await (await send("/api/arena/assignments")).json()).toEqual({ error: "Add credits" });
    upstream.mockResolvedValueOnce(Response.json({ error: "Upstream" }, { status: 500 }));
    expect(await (await send("/api/arena/metadata")).json()).toEqual({ error: "Upstream" });
    expect(arenaTermsRefusals()).toBe(termsBefore + 1);
  });

  it("logs which assignment request the control plane refused, also when the answer has no text", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const refuse = async (body: string, status: number) => {
      warn.mockClear();
      upstream.mockResolvedValueOnce(new Response(null, { status }));
      const refused = await fetch(`${baseUrl}/api/arena-runtime/api/arena/assignments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body,
      });
      expect(refused.status).toBe(status);
      return warn.mock.calls;
    };
    const message = "Arena control plane refused an assignment";
    const path = "/api/arena/assignments";

    const vote = {
      action: "resolve",
      kind: "battle",
      scopeID: "turn-1",
      decision: "select:a",
      token: "opaque-vote-token",
    };
    expect(await refuse(JSON.stringify(vote), 409)).toEqual([
      [
        { path, status: 409, body: "", action: "resolve", kind: "battle", scopeID: "turn-1" },
        message,
      ],
    ]);
    const reply = { action: "check_follow_up", scopeID: "turn-1", target: "one" };
    expect(await refuse(JSON.stringify(reply), 404)).toEqual([
      [{ path, status: 404, body: "", action: "check_follow_up", scopeID: "turn-1" }, message],
    ]);
    const odd = { action: "a".repeat(1_000), kind: { nested: "opaque-vote-token" }, scopeID: 7 };
    expect(await refuse(JSON.stringify(odd), 400)).toEqual([
      [{ path, status: 400, body: "", action: "a".repeat(200) }, message],
    ]);
    for (const unreadable of ['{"action":"cre', "", "null", '["opaque-vote-token"]']) {
      expect(await refuse(unreadable, 400)).toEqual([[{ path, status: 400, body: "" }, message]]);
    }
  });

  it("tells a contestant the machine is offline when the connection to the control plane times out", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const send = () =>
      fetch(`${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "contestant" }),
      });
    // What Node's fetch throws when the network is up but packets go nowhere.
    const connectTimeout = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout Error (timeout: 10000ms)"), {
        name: "ConnectTimeoutError",
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });
    const socketTimeout = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
    });

    for (const error of [connectTimeout, socketTimeout]) {
      upstream.mockRejectedValueOnce(error);
      const response = await send();
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { message: "Arena network is unavailable", type: "arena_network_unavailable" },
      });
    }
  });

  it("marks a battle start whose assignment request got no answer, so it says to check the network", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const send = () =>
      fetch(`${baseUrl}/api/arena-runtime/api/arena/assignments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", kind: "battle", scopeID: "scope-1" }),
      });
    const failure = (message: string, code: string) =>
      new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
    const unreachable = {
      error:
        "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again. [control_plane_unreachable]",
      code: "control_plane_unreachable",
    };

    // Timed out, refused, no DNS, and a connection the network broke before any answer.
    for (const error of [
      failure("Connect Timeout Error (timeout: 10000ms)", "UND_ERR_CONNECT_TIMEOUT"),
      failure("connect ECONNREFUSED 127.0.0.1:8813", "ECONNREFUSED"),
      failure("getaddrinfo ENOTFOUND control.agentduel.test", "ENOTFOUND"),
      failure("Client network socket disconnected before secure TLS connection", "ECONNRESET"),
    ]) {
      upstream.mockRejectedValueOnce(error);
      const response = await send();
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual(unreachable);
    }

    // An answer is the control plane's own failure, and a failure that is not the network's is
    // not worded as one.
    upstream.mockResolvedValueOnce(Response.json({ error: "Pool is empty" }, { status: 503 }));
    expect(await (await send()).json()).toEqual(controlPlaneFailedBody);
    upstream.mockRejectedValueOnce(new Error("unexpected"));
    expect(await (await send()).json()).toEqual(controlPlaneFailedBody);
  });

  it("forwards commit message and pull request requests to the control plane's metadata route", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    upstream.mockResolvedValue(Response.json({ message: "Add retries" }));

    const response = await fetch(`${baseUrl}/api/arena-runtime/api/arena/metadata`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "commit_message", changes: "diff" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: "Add retries" });
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://control.agentduel.test/api/arena/metadata");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account-session-token");
  });

  it("sends a battle-signed research request without the account session, also after the session was refused", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    rejectArenaSession("account-session-token");
    upstream.mockImplementation(async () => Response.json({ received: 1, stored: 1 }));
    const body = JSON.stringify({ version: 1, sourceID: "source", records: [] });
    const send = (path: string, headers: Record<string, string>) =>
      fetch(`${baseUrl}/api/arena-runtime${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body,
      });
    const battle = { "x-research-battle": "claim", "x-research-battle-signature": "signature" };

    for (const path of ["/api/research", "/api/research/snapshots"]) {
      const response = await send(path, battle);
      expect(response.status).toBe(200);
      const [url, init] = upstream.mock.calls.at(-1)!;
      expect(url).toBe(`https://control.agentduel.test${path}`);
      const forwarded = new Headers(init?.headers);
      expect(forwarded.get("authorization")).toBeNull();
      expect(forwarded.get("x-research-battle")).toBe("claim");
      expect(forwarded.get("x-research-battle-signature")).toBe("signature");
      expect(Buffer.from(init?.body as ArrayBuffer).toString()).toBe(body);
    }
    // The battle headers open no other route, and an unsigned request still needs the session.
    expect((await send("/api/arena/metadata", battle)).status).toBe(401);
    expect((await send("/api/research", {})).status).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("forwards a web search to the control plane's web search route", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    upstream.mockResolvedValue(Response.json({ results: [{ url: "https://docs.expo.dev/" }] }));

    const response = await fetch(`${baseUrl}/api/arena-runtime/api/arena/websearch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "latest expo sdk" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [{ url: "https://docs.expo.dev/" }] });
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://control.agentduel.test/api/arena/websearch");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account-session-token");
  });

  it("forwards a request for media upload URLs", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const answer = { uploads: [{ digest: "a".repeat(64), url: "https://storage.test/upload" }] };
    upstream.mockResolvedValue(Response.json(answer));
    const body = JSON.stringify({
      files: [{ digest: "a".repeat(64), mimeType: "image/png", size: 6 }],
    });

    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/arena/media-upload`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body,
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(answer);
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://control.agentduel.test/api/openrouter/api/v1/arena/media-upload");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer account-session-token");
    expect(headers.get("x-arena-assignment-id")).toBe("opaque-id");
    expect(new TextDecoder().decode(init?.body as ArrayBuffer)).toBe(body);

    // Only the route for a file's bytes takes raw bytes.
    const raw = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/arena/media-upload`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array([137, 80, 78, 71]),
      },
    );
    expect(raw.status).toBe(415);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("forwards a file the storage host did not take as raw bytes with its media type", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    upstream.mockResolvedValue(Response.json({ sha256: "digest" }));
    const bytes = new Uint8Array([137, 80, 78, 71, 0, 255]);

    const response = await fetch(`${baseUrl}/api/arena-runtime/api/openrouter/api/v1/arena/media`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        "Content-Type": "application/octet-stream",
        "X-Arena-Assignment-ID": "opaque-id",
        "X-Arena-Scope-ID": "turn-1",
        "X-Arena-Media-Type": "image/png",
      },
      body: bytes,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sha256: "digest" });
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://control.agentduel.test/api/openrouter/api/v1/arena/media");
    const headers = new Headers(init?.headers);
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get("x-arena-media-type")).toBe("image/png");
    expect(new Uint8Array(init?.body as ArrayBuffer)).toEqual(bytes);

    const json = await fetch(`${baseUrl}/api/arena-runtime/api/openrouter/api/v1/arena/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(json.status).toBe(415);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("forwards a contestant replay and the heartbeat period the engine times out on", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    upstream.mockResolvedValue(
      new Response('data: {"ok":true}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream", "X-Arena-Heartbeat-Ms": "10000" },
      }),
    );

    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/arena/replay`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "assignment-1",
          "X-Arena-Scope-ID": "battle-1",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000001",
        },
        body: "{}",
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-arena-heartbeat-ms")).toBe("10000");
    expect(await response.text()).toBe('data: {"ok":true}\n\n');
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://control.agentduel.test/api/openrouter/api/v1/arena/replay");
    expect(new Headers(init?.headers).get("x-arena-generation-id")).toBe(
      "gen_00000000000000000000000000000001",
    );
  });

  it("forwards a keep-alive ping and the header that says the control plane took it", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    upstream.mockResolvedValue(
      new Response(null, { status: 204, headers: { "X-Arena-Keep-Alive": "1" } }),
    );

    const response = await fetch(
      `${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "assignment-1",
          "X-Arena-Scope-ID": "battle-1",
          "X-Arena-Keep-Alive": "1",
        },
        body: JSON.stringify({ model: "contestant", stream: true, max_tokens: 1 }),
      },
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("x-arena-keep-alive")).toBe("1");
    const [, init] = upstream.mock.calls[0]!;
    expect(new Headers(init?.headers).get("x-arena-keep-alive")).toBe("1");
  });

  it("rejects routes outside the Arena allowlist", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();

    const response = await fetch(`${baseUrl}/api/arena-runtime/api/auth/session`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });

    expect(response.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not limit the proxied request body size", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    const content = "x".repeat(3 * 1024 * 1024 + 1);
    upstream.mockResolvedValue(Response.json({ ok: true }));

    const response = await fetch(`${baseUrl}/api/arena-runtime/api/research`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ content }),
    });

    expect(response.status).toBe(200);
    const [, init] = upstream.mock.calls[0]!;
    expect(init).toBeDefined();
    expect((init!.body as ArrayBuffer).byteLength).toBeGreaterThan(3 * 1024 * 1024);
  });

  it("invalidates every local capability when the account session changes", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "old-account-session",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "new-account-session",
      controlPlaneUrl: "https://control.agentduel.test",
    });

    const response = await fetch(`${baseUrl}/api/arena-runtime/api/arena/assignments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });

    expect(response.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("authorizes nothing once Arena runs on the user's own OpenRouter key", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "sk-or-v1-private" });

    expect(issueArenaLaunchCredentials(baseUrl)?.credentials).toEqual({
      mode: "byok",
      openRouterApiKey: "sk-or-v1-private",
    });
    const response = await fetch(`${baseUrl}/api/arena-runtime/api/arena/assignments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });

    expect(response.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("logs when the runtime disconnects before upstream response headers arrive", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "account-session-token",
      controlPlaneUrl: "https://control.agentduel.test",
    });
    const runtime = issueRuntimeCapability();
    warn.mockClear();
    let upstreamStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });
    const waitUntilAborted = (signal?: AbortSignal | null) =>
      new Promise<Response>((_resolve, reject) => {
        upstreamStarted();
        const fail = () => reject(new Error("aborted"));
        signal?.addEventListener("abort", fail, { once: true });
      });
    upstream.mockImplementationOnce((_url, init) => waitUntilAborted(init?.signal));

    const clientAbort = new AbortController();
    const pending = fetch(`${baseUrl}/api/arena-runtime/api/openrouter/api/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        "Content-Type": "application/json",
        "X-Arena-Generation-ID": "gen_preheader_disconnect_1",
      },
      body: JSON.stringify({ model: "contestant" }),
      signal: clientAbort.signal,
    }).catch(() => undefined);

    await started;
    clientAbort.abort();
    await pending;
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/openrouter/api/v1/chat/completions",
          generationId: "gen_preheader_disconnect_1",
          requestBytes: JSON.stringify({ model: "contestant" }).length,
          elapsedMs: expect.any(Number),
        }),
        "Arena runtime client disconnected before upstream response headers",
      );
    });
  });
});
