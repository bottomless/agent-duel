import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { clearArenaCredentials, installArenaCredentials } from "../accounts/credentials.js";
import { requestHostedButtonPage } from "./hosted-button.js";

interface ReceivedRequest {
  readonly path: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

type Answer = { status: number; body: unknown } | "hang" | "drop";

let server: Server | undefined;
const held: ServerResponse[] = [];

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Answers each request with the next of `answers`, and the last of them from then on. */
async function controlPlane(...answers: Answer[]) {
  const received: ReceivedRequest[] = [];
  server = createServer(async (request, response) => {
    const answer = answers[Math.min(received.length, answers.length - 1)];
    received.push({
      path: request.url,
      authorization: request.headers.authorization,
      body: await readBody(request),
    });
    if (answer === "drop") return void request.socket.destroy();
    if (answer === "hang") return void held.push(response);
    response.writeHead(answer?.status ?? 500, { "Content-Type": "application/json" });
    response.end(JSON.stringify(answer?.body));
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, received };
}

const page = { status: 200, body: { url: "https://control.test/api/arena/hosted-button/t1" } };
const options = { logger: createTestLogger(), retryDelayMs: 1, timeoutMs: 200 };

afterEach(async () => {
  clearArenaCredentials();
  for (const response of held.splice(0)) response.destroy();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("hosted buttons", () => {
  it("asks the signed-in account's control plane for a battle turn's page", async () => {
    const plane = await controlPlane(page);
    installArenaCredentials({ mode: "hosted", token: "session-token", controlPlaneUrl: plane.url });

    expect(await requestHostedButtonPage({ kind: "battle", scopeId: "turn-1" }, options)).toEqual({
      status: "ready",
      url: "https://control.test/api/arena/hosted-button/t1",
    });
    expect(plane.received).toEqual([
      {
        path: "/api/arena/hosted-button",
        authorization: "Bearer session-token",
        body: { kind: "battle", scopeID: "turn-1" },
      },
    ]);
  });

  it("answers that there is no page without a control plane", async () => {
    installArenaCredentials({ mode: "byok", openRouterApiKey: "user-key" });
    expect(await requestHostedButtonPage({ kind: "single", scopeId: "rating-1" }, options)).toEqual(
      { status: "none" },
    );
  });

  it("says why the control plane gave no page, and does not ask a refusal twice", async () => {
    const plane = await controlPlane({
      status: 409,
      body: { error: "Arena assignment is already resolved" },
    });
    installArenaCredentials({ mode: "hosted", token: "session-token", controlPlaneUrl: plane.url });
    expect(await requestHostedButtonPage({ kind: "single", scopeId: "rating-1" }, options)).toEqual(
      { status: "unavailable", detail: "http_409" },
    );
    expect(plane.received).toHaveLength(1);
  });

  it.each<{ name: string; first: Answer }>([
    { name: "a server error", first: { status: 500, body: { error: "Internal error" } } },
    { name: "a dropped connection", first: "drop" },
    { name: "no answer in time", first: "hang" },
  ])("asks once more after $name", async ({ first }) => {
    const plane = await controlPlane(first, page);
    installArenaCredentials({ mode: "hosted", token: "session-token", controlPlaneUrl: plane.url });
    expect(await requestHostedButtonPage({ kind: "battle", scopeId: "turn-1" }, options)).toEqual({
      status: "ready",
      url: "https://control.test/api/arena/hosted-button/t1",
    });
    expect(plane.received).toHaveLength(2);
  });

  it("names a failure that lasts, so the app can ask again", async () => {
    const down = await controlPlane({ status: 503, body: {} });
    installArenaCredentials({ mode: "hosted", token: "session-token", controlPlaneUrl: down.url });
    expect(await requestHostedButtonPage({ kind: "battle", scopeId: "turn-1" }, options)).toEqual({
      status: "unavailable",
      detail: "http_503",
    });
    expect(down.received).toHaveLength(2);
    await new Promise<void>((resolve) => server?.close(() => resolve()));

    const silent = await controlPlane("hang");
    installArenaCredentials({
      mode: "hosted",
      token: "session-token",
      controlPlaneUrl: silent.url,
    });
    expect(await requestHostedButtonPage({ kind: "battle", scopeId: "turn-1" }, options)).toEqual({
      status: "unavailable",
      detail: "timeout",
    });
  });
});
