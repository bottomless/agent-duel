import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { V2Harness } from "../test-utils/v2-harness.js";
import { OpenCodeV2Session } from "./session.js";
import { createArenaSessionApi } from "./arena.js";
import { ArenaRefusalError, SettledArenaRequestError } from "../../../../arena/refusal.js";
import { managedV2ProcessEvents } from "./runtime.js";
import { OpenCodeV2AgentClient } from "./agent.js";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import { AgentManager } from "../../../agent-manager.js";
import { buildProviderRegistry } from "../../../provider-registry.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
          server.closeAllConnections();
        }),
    ),
  );
});

test("an Arena request uses the replacement generation after reconnecting", async () => {
  const received: Array<{
    url?: string;
    token?: string | string[];
    directory?: string | string[];
  }> = [];
  const server = createServer((request, response) => {
    received.push({
      url: request.url,
      token: request.headers["x-paseo-control-token"],
      directory: request.headers["x-opencode-directory"],
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end("null");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let connection = { serverUrl: "http://127.0.0.1:1", controlToken: "retired" };
  const replacement = {
    serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    controlToken: "replacement",
  };
  const api = createArenaSessionApi({
    connection: () => connection,
    ensureRuntime: async () => {
      connection = replacement;
    },
    sessionId: "ses_canonical",
    directory: "/tmp/arena-project",
  });
  await expect(api.archive()).resolves.toBeNull();
  expect(received).toEqual([
    {
      url: "/arena/sessions/ses_canonical/archive",
      token: "replacement",
      directory: encodeURIComponent("/tmp/arena-project"),
    },
  ]);
  expect(api.streamKey).toContain(replacement.serverUrl);
});

test("the V2 session requests an empty-only archive for draft cleanup but not for an explicit archive", async () => {
  const received: string[] = [];
  const server = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`);
    response.end("null");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const harness = new V2Harness();
  const session = new OpenCodeV2Session(
    {
      ...harness.connection,
      arena: {
        serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        controlToken: "archive-test",
      },
    },
    harness.info,
    { provider: "opencode", cwd: harness.info.location.directory },
    createTestLogger(),
    true,
    false,
  );
  try {
    const arena = session.arena;
    if (!arena) throw new Error("Expected an Arena session");
    await arena.archive({ onlyIfEmpty: true });
    await arena.archive();
    expect(received).toEqual([
      "POST /arena/sessions/session/archive?onlyIfEmpty=true",
      "POST /arena/sessions/session/archive",
    ]);
  } finally {
    await session.close();
  }
});

test("a 404 is an answer for an explicit archive but not for an empty-only one", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = createArenaSessionApi({
    connection: () => ({
      serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      controlToken: "archive-test",
    }),
    sessionId: "ses_canonical",
    directory: "/tmp/arena-project",
  });
  await expect(api.archive()).resolves.toBeNull();
  await expect(api.archive({ onlyIfEmpty: true })).rejects.toThrow(
    "Arena request failed with status 404",
  );
});

test("an engine refusal the app words itself keeps its code; other failures do not", async () => {
  const failures = [
    {
      name: "ArenaApiError",
      data: {
        message: "Agent B is finishing its turn. Send your message again.",
        code: "arena_side_closing",
      },
    },
    {
      name: "ArenaApiError",
      data: {
        message: "You’ve used your battle follow-up allowance. Vote to continue the chat.",
        code: "battle_follow_up_limit",
      },
    },
    { name: "ArenaApiError", data: { message: "Cannot write file", code: "ENOENT" } },
  ];
  const server = createServer((_request, response) => {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify(failures.shift()));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = createArenaSessionApi({
    connection: () => ({
      serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      controlToken: "refusal-test",
    }),
    sessionId: "ses_canonical",
    directory: "/tmp/arena-project",
  });
  const refused = await api.reply("turn", "steer", "b", []).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ArenaRefusalError);
  expect(refused).toMatchObject({
    code: "arena_side_closing",
    message: "Agent B is finishing its turn. Send your message again.",
  });
  // A reply past a battle limit: the app shows its limit notice for the code.
  const limited = await api.reply("turn", "steer", "both", []).catch((error: unknown) => error);
  expect(limited).toBeInstanceOf(ArenaRefusalError);
  expect(limited).toMatchObject({ code: "battle_follow_up_limit" });
  const failed = await api.reply("turn", "steer", "b", []).catch((error: unknown) => error);
  expect(failed).not.toBeInstanceOf(ArenaRefusalError);
  expect(failed).toBeInstanceOf(SettledArenaRequestError);
  expect(failed).toMatchObject({ message: "Cannot write file" });
  // A failed status without the engine's terminal error envelope isn't a proven refusal.
  const unanswered = await api
    .start("chat", "hello", "voter", false)
    .catch((error: unknown) => error);
  expect(unanswered).toMatchObject({ message: "Arena request failed with status 400" });
  expect(unanswered).not.toBeInstanceOf(SettledArenaRequestError);
});

test("a battle start carries its prompt's paste size to the engine only when there was a paste", async () => {
  const bodies: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(400, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = createArenaSessionApi({
    connection: () => ({
      serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      controlToken: "paste-size-test",
    }),
    sessionId: "ses_canonical",
    directory: "/tmp/arena-project",
  });
  await api.start("chat", "hello", "voter", false, [], 1200).catch(() => undefined);
  await api.start("chat", "hello", "voter", false, [], 0).catch(() => undefined);
  expect(bodies).toEqual([
    { prompt: "hello", participantID: "voter", autoAccept: false, pastedChars: 1200 },
    { prompt: "hello", participantID: "voter", autoAccept: false },
  ]);
});

test("a vote on a battle another account started keeps its code for the app", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        name: "ArenaApiError",
        data: {
          message:
            "This battle was started from another account. Sign in with that account to continue it.",
          code: "arena_battle_other_account",
        },
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = createArenaSessionApi({
    connection: () => ({
      serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      controlToken: "other-account-test",
    }),
    sessionId: "ses_canonical",
    directory: "/tmp/arena-project",
  });
  const refused = await api.vote("turn", "a").catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ArenaRefusalError);
  expect(refused).toMatchObject({ code: "arena_battle_other_account" });
});

test("managed V2 generations report process exit even to late subscribers", async () => {
  const pending = Promise.withResolvers<Error>();
  const events = managedV2ProcessEvents({ processExit: pending.promise });
  const error = new Error("generation exited");
  pending.resolve(error);
  await pending.promise;
  const observed: unknown[] = [];
  events.subscribe((event) => observed.push(event));
  expect(observed).toEqual([{ type: "server-exited", error }]);
  await events.close();
  events.subscribe((event) => observed.push(event));
  expect(observed).toHaveLength(1);
});

test("refreshing an Arena project uses native location reload and accepts no content", async () => {
  const received: string[] = [];
  const server = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`);
    response.writeHead(204);
    response.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let releases = 0;
  const acquisition = {
    environment: {},
    server: {
      port: (server.address() as AddressInfo).port,
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      controlToken: "reload-test",
    },
    events: { ready: async () => undefined, subscribe: () => () => undefined },
    release: async () => {
      releases++;
    },
  };
  const acquire = async () => acquisition;
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    arenaMode: true,
    serverManager: {
      acquireCurrent: acquire,
      acquireNew: acquire,
      acquireDedicated: acquire,
      acquireExisting: () => acquisition,
      shutdown: async () => undefined,
    },
  });
  await expect(client.refreshProjectDirectory("/tmp/arena-project")).resolves.toBeUndefined();
  expect(received).toEqual(["POST /api/location/reload"]);
  expect(releases).toBe(1);
});

async function startPrewarmEngine(answer: { status: number; body: string }) {
  const received: Array<{
    request: string;
    token?: string | string[];
    directory?: string | string[];
    body: unknown;
  }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({
        request: `${request.method} ${request.url}`,
        token: request.headers["x-paseo-control-token"],
        directory: request.headers["x-opencode-directory"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      response.writeHead(answer.status);
      response.end(answer.body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const engine = { received, releases: 0 };
  const acquisition = {
    environment: {},
    server: { port, url: `http://127.0.0.1:${port}`, controlToken: "prewarm-test" },
    events: { ready: async () => undefined, subscribe: () => () => undefined },
    release: async () => {
      engine.releases++;
    },
  };
  const acquire = async () => acquisition;
  const createClient = () =>
    new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      arenaMode: true,
      serverManager: {
        acquireCurrent: acquire,
        acquireNew: acquire,
        acquireDedicated: acquire,
        acquireExisting: () => acquisition,
        shutdown: async () => undefined,
      },
    });
  return { engine, createClient };
}

test("adding a project asks the Arena engine to build its spare worktrees", async () => {
  const { engine, createClient } = await startPrewarmEngine({ status: 204, body: "" });
  // The registry wraps every provider's client alike; a registered provider hands it an
  // Arena-mode client whose engine this test runs.
  const logger = createTestLogger();
  const registry = buildProviderRegistry(logger, {
    pluginProviders: {
      "arena-opencode": {
        id: "arena-opencode",
        label: "Arena OpenCode",
        description: "OpenCode on the Arena engine",
        defaultModeId: null,
        modes: [],
        supportsExactMcpPreapproval: false,
        createClient,
      },
    },
  });
  const manager = new AgentManager({
    logger,
    clients: { "arena-opencode": registry["arena-opencode"].createClient(logger) },
  });

  // What `project.add` runs once the project is registered (session.ts).
  await manager.prewarmProject("/tmp/arena project");

  expect(engine.received).toEqual([
    {
      request: "POST /arena/projects/prewarm",
      token: "prewarm-test",
      directory: encodeURIComponent("/tmp/arena project"),
      body: { root: "/tmp/arena project" },
    },
  ]);
  expect(engine.releases).toBe(1);
});

test("a refused Arena prewarm reports the engine's status and reason", async () => {
  const { createClient } = await startPrewarmEngine({ status: 400, body: "not a repository" });
  await expect(createClient().prewarmProject("/tmp/arena-project")).rejects.toThrow(
    "Arena project prewarm failed with status 400: not a repository",
  );
});

test("an Arena source keeps its engine between polls and follows a replacement", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end("[]");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  // Mirrors OpenCodeServerManager: a generation stops when its last reference is released.
  const generations: Array<{ token: string; refs: number; stopped: boolean }> = [];
  let current: (typeof generations)[number] | null = null;
  const acquire = (generation: (typeof generations)[number]) => {
    generation.refs += 1;
    let released = false;
    return {
      environment: {},
      server: { port, url: `http://127.0.0.1:${port}`, controlToken: generation.token },
      events: { ready: async () => undefined, subscribe: () => () => undefined },
      release: async () => {
        if (released) return;
        released = true;
        generation.refs -= 1;
        if (generation.refs > 0) return;
        generation.stopped = true;
        if (current === generation) current = null;
      },
    };
  };
  const acquireCurrent = async () => {
    if (!current) {
      current = { token: `generation-${generations.length + 1}`, refs: 0, stopped: false };
      generations.push(current);
    }
    return acquire(current);
  };
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    arenaMode: true,
    serverManager: {
      acquireCurrent,
      acquireNew: acquireCurrent,
      acquireDedicated: acquireCurrent,
      acquireExisting: () => (current && !current.stopped ? acquire(current) : null),
      shutdown: async () => undefined,
    },
  });
  const source = await client.openArenaActivitySource("/tmp/arena-project");
  if (!source) throw new Error("expected an Arena activity source");

  for (let poll = 0; poll < 3; poll += 1) await expect(source.read(["ses_a"])).resolves.toEqual([]);
  expect(generations).toEqual([{ token: "generation-1", refs: 1, stopped: false }]);

  // A rotation retires the held generation; the next poll moves the hold to its replacement.
  const retired = generations[0];
  current = { token: "generation-2", refs: 0, stopped: false };
  generations.push(current);
  await source.read(["ses_a"]);
  await expect.poll(() => retired.stopped).toBe(true);
  expect(generations[1]).toEqual({ token: "generation-2", refs: 1, stopped: false });

  await source.close();
  expect(generations[1]).toEqual({ token: "generation-2", refs: 0, stopped: true });
  expect(generations).toHaveLength(2);
});
