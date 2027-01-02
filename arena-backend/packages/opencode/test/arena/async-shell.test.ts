import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { createRoutes } from "@opencode/server/routes"
import { define } from "@opencode/plugin/effect/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Plugin } from "@opencode/core/plugin"
import { Session } from "@opencode/core/session"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionExecution } from "@opencode/core/session/execution"
import { Shell } from "@opencode/core/shell"
import { Job } from "@opencode/core/job"
import { Tool } from "@opencode/core/tool"
import { Agent } from "@opencode/schema/agent"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Job as JobInfo } from "@opencode/schema/job"
import { Shell as ShellSchema } from "@opencode/schema/shell"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { InstanceStore } from "@/project/instance-store"
import { AssignmentRegistry } from "@/arena/proxy"
import { createArenaEnginePlugin } from "@/arena/engine-runtime/plugin"
import {
  awaitedShells,
  cancelSessionShells,
  closeShellTurn,
  contestantShellInput,
  knownShells,
  BACKGROUND_WAIT_LIMIT_MS,
  MAX_FOREGROUND_TIMEOUT_MS,
  RESULT_DELIVERY_GRACE_MS,
  openShellTurn,
  pendingShellsOf,
  shellNotification,
  type PendingShell,
} from "@/arena/engine-runtime/shell"
import { defaultServiceAdapter } from "@/arena/services"

test("contestant foreground timeouts default to two minutes and honor requests up to ten minutes", () => {
  for (const [requested, applied] of [
    [undefined, 120_000],
    [0, 120_000],
    [25, 25],
    [240_000, 240_000],
    [600_000, 600_000],
    [600_001, 600_000],
    [2_147_483_647, 600_000],
  ]) {
    expect(contestantShellInput({ command: "sleep 9999", timeout: requested })).toEqual({
      command: "sleep 9999",
      timeout: applied,
    })
  }
  expect(contestantShellInput({ command: "sleep 9999" })).toEqual({
    command: "sleep 9999",
    timeout: 120_000,
  })
  const background = { command: "sleep 9999", background: true, timeout: 0 }
  expect(contestantShellInput(background)).toBe(background)
})

test("delivery and side closure serialize; old results cannot reach a reply or the next turn", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const delivered: string[] = []
        yield* openShellTurn("a")
        yield* openShellTurn("b")
        const notifyA = shellNotification("a")
        const notifyB = shellNotification("b")
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const admission = yield* notifyA(
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            delivered.push("before close")
          }),
        ).pipe(Effect.forkScoped)
        yield* Deferred.await(entered)
        const closing = yield* closeShellTurn(
          "a",
          Effect.sync(() => {
            expect(delivered).toEqual(["before close"])
            return false
          }),
        ).pipe(Effect.forkScoped)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(admission)
        yield* Fiber.join(closing)
        yield* notifyA(
          Effect.sync(() => {
            delivered.push("after final answer")
          }),
        )
        yield* openShellTurn("a")
        yield* notifyA(
          Effect.sync(() => {
            delivered.push("after vote / old generation")
          }),
        )
        yield* shellNotification("a")(
          Effect.sync(() => {
            delivered.push("new reply")
          }),
        )
        yield* notifyB(
          Effect.sync(() => {
            delivered.push("other contestant")
          }),
        )
        expect(delivered).toEqual(["before close", "new reply", "other contestant"])
        yield* closeShellTurn("a", Effect.succeed(false))
        yield* closeShellTurn("b", Effect.succeed(false))
      }),
    ).pipe(Effect.timeout("5 seconds")),
  )
})

interface Fixture {
  readonly execute: (
    sessionID: Session.ID,
    input: Record<string, unknown>,
  ) => Promise<Effect.Success<ReturnType<Tool.Snapshot["execute"]>>>
  readonly shell: Shell.Interface
  readonly root: Effect.Success<ReturnType<Session.Interface["create"]>>
  readonly child: Fixture["root"]
  readonly other: Fixture["root"]
  readonly sessions: Session.Interface
  readonly jobs: Job.Interface
  readonly directory: string
  readonly timeouts: number[]
  readonly loaded: () => Promise<boolean>
  readonly dispose: (options?: { readonly keepShells?: boolean }) => Promise<void>
}

// Native tools, jobs, processes and an in-memory database. No HTTP listener, daemon or model calls.
async function fixture(body: (input: Fixture) => Promise<void>) {
  const scope = Scope.makeUnsafe()
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "arena-async-shell-")))
  const assignments = new AssignmentRegistry()
  const timeouts: number[] = []
  async function setup() {
    const extension = Layer.effectDiscard(
      Effect.gen(function* () {
        const sdk = yield* SdkPlugins.Service
        yield* sdk.register(
          createArenaEnginePlugin({
            enabled: true,
            assignments,
            autoAccept: true,
            previewEnvironment: () => ({}),
            gate: () => Effect.void,
          }),
        )
        yield* sdk.register(
          define({
            id: "test-shell-deadline",
            effect: (ctx) =>
              ctx.shell
                .hook("create.before", (event) =>
                  Effect.sync(() => {
                    timeouts.push(event.timeout)
                    // Exercise the timer without waiting minutes; record the production deadline first.
                    if (event.command === "sleep 60; printf foreground" && event.timeout > 0) event.timeout = 25
                  }),
                )
                .pipe(Effect.asVoid),
          }),
        )
      }),
    )
    const context = await Effect.runPromise(
      Layer.buildWithScope(
        createRoutes(
          {
            app: { version: "test" },
            database: { path: ":memory:" },
            fs: { filewatcher: false },
            models: { fetch: false },
          },
          () => [],
          [SessionExecution.node.replace(SessionExecution.noopLayer)],
          extension,
        ).pipe(Layer.provide(HttpServer.layerServices)),
        scope,
      ),
    )
    const sessions = Context.get(context, Session.Service)
    const jobs = Context.get(context, Job.Service)
    const permissions = [
      { action: "shell", resource: "*", effect: "allow" as const },
      { action: "external_directory", resource: "*", effect: "deny" as const },
      { action: "external_directory", resource: path.join(directory, "*"), effect: "allow" as const },
      { action: "edit", resource: path.join(directory, "*"), effect: "allow" as const },
    ]
    const location = { directory: AbsolutePath.make(directory) }
    const root = await Effect.runPromise(sessions.create({ location, permissions }))
    const other = await Effect.runPromise(sessions.create({ location, permissions }))
    const child = await Effect.runPromise(sessions.create({ parentID: root.id, permissions }))
    for (const info of [root, child])
      assignments.assign(info.id, {
        runID: "run",
        rootSessionID: root.id,
        scopeID: "turn",
        assignmentID: "assignment",
        telemetry: true,
      })
    await Effect.runPromise(openShellTurn(root.id))
    const locations = Context.get(context, LocationServiceMap.Service)
    const layer = locations.get(root.location)
    const native = await Effect.runPromise(
      Effect.gen(function* () {
        const plugin = yield* Plugin.Service
        yield* plugin.awaitActivation
        return { shell: yield* Shell.Service, tools: yield* Tool.Service }
      }).pipe(Effect.provide(layer)),
    )
    let ordinal = 0
    function execute(sessionID: Session.ID, input: Record<string, unknown>) {
      return Effect.runPromise(
        native.tools.snapshot().pipe(
          Effect.flatMap((tools) =>
            tools.execute({
              sessionID,
              agent: Agent.ID.make("code"),
              messageID: SessionMessage.ID.create(),
              call: { type: "tool-call", id: `call-${ordinal++}`, name: "shell", input },
            }),
          ),
          Effect.timeout("10 seconds"),
        ),
      )
    }
    return {
      ...native,
      execute,
      root,
      child,
      other,
      sessions,
      jobs,
      directory,
      timeouts,
      // Whether InstanceStore sees the directory's Location as open, as Arena's disposal checks first.
      loaded: () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const store = yield* InstanceStore.Service
            return yield* store.loaded(directory)
          }).pipe(
            Effect.provide(InstanceStore.layer),
            Effect.provideService(LocationServiceMap.Service, locations),
            Effect.scoped,
          ),
        ),
      // The Arena's real disposal path: InstanceStore ends the Location's shells, which the process daemon keeps.
      dispose: (options?: { readonly keepShells?: boolean }) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const store = yield* InstanceStore.Service
            yield* store.disposeDirectory(directory, options)
          }).pipe(
            Effect.provide(InstanceStore.layer),
            Effect.provideService(LocationServiceMap.Service, locations),
            Effect.scoped,
          ),
        ),
    }
  }
  try {
    await body(await setup())
  } finally {
    for (const id of assignments.assignments.keys()) await Effect.runPromise(closeShellTurn(id, Effect.succeed(false)))
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await rm(directory, { recursive: true, force: true })
  }
}

async function drainNotification(jobs: Job.Interface, shellID: string) {
  await Effect.runPromise(jobs.wait({ id: shellID }).pipe(Effect.timeout("5 seconds")))
  for (let i = 0; i < 1000; i++) {
    const pending = await Effect.runPromise(jobs.pendingBackground)
    if (!pending.some((entry) => entry.recovery.kind === "shell" && entry.recovery.shellID === shellID)) return
    await Bun.sleep(1)
  }
  throw new Error("shell notification did not finish")
}

async function expectProcessGroupEnded(
  pid: number | undefined,
  signal: (group: number) => unknown = (group) => process.kill(group, 0),
) {
  if (pid === undefined || pid <= 1) throw new Error("shell process group missing")
  for (let i = 0; i < 1000; i++) {
    try {
      signal(-pid)
    } catch (error) {
      // macOS can keep a zombie-only group visible but unsignalable (EPERM).
      if (error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM")) return
      throw error
    }
    await Bun.sleep(1)
  }
  throw new Error(`shell process group ${pid} survived cleanup`)
}

test("process-death assertions accept absent or unsignalable groups and propagate other errors", async () => {
  for (const code of ["ESRCH", "EPERM"]) {
    await expectProcessGroupEnded(12345, (group) => {
      expect(group).toBe(-12345)
      throw Object.assign(new Error(code), { code })
    })
  }
  const error = Object.assign(new Error("unexpected signal failure"), { code: "EIO" })
  const failure = await expectProcessGroupEnded(12345, () => {
    throw error
  }).catch((cause: unknown) => cause)
  expect(failure).toBe(error)
})

// Core moves a foreground command that outlives its timeout to the background instead of stopping it.
test("native contestant and child shells apply the capped deadline; ordinary shells keep their requested timeout", async () => {
  await fixture(async ({ execute, shell, root, child, other, timeouts }) => {
    const backgrounded = async (result: Awaited<ReturnType<typeof execute>>) => {
      expect(result.metadata).toMatchObject({ status: "running" })
      expect(JSON.stringify(result.content)).toContain("moved to the background")
      const shellID = result.metadata?.shellID
      if (typeof shellID !== "string") throw new Error("shell ID missing")
      await Effect.runPromise(shell.stop(shellID, "killed").pipe(Effect.ignore))
    }
    for (const info of [root, child]) {
      for (const [timeout, applied] of [
        [undefined, 120_000],
        [0, 120_000],
        [240_000, 240_000],
        [600_000, 600_000],
        [2_147_483_647, 600_000],
      ]) {
        const input = timeout === undefined ? {} : { timeout }
        const result = await execute(info.id, { command: "sleep 60; printf foreground", ...input })
        expect(timeouts.at(-1)).toBe(applied)
        await backgrounded(result)
      }
    }
    const timedOut = await execute(other.id, { command: "sleep 60; printf foreground", timeout: 42 })
    expect(timeouts.at(-1)).toBe(42)
    await backgrounded(timedOut)
    const ordinary = await execute(other.id, { command: "printf ordinary", timeout: 0 })
    expect(timeouts.at(-1)).toBe(120_000)
    expect(ordinary.metadata).toMatchObject({ status: "completed", exit: 0 })
  })
}, 30_000)

test("open contestants receive completed output; ordinary sessions keep Core's default notification", async () => {
  await fixture(async ({ execute, root, other, sessions, jobs, directory }) => {
    for (const info of [root, other]) {
      const result = await execute(info.id, {
        command: "while [ ! -e notify ]; do sleep 0.01; done; printf early-result",
        background: true,
      })
      const shellID = result.metadata?.shellID
      if (typeof shellID !== "string") throw new Error("shell ID missing")
      await writeFile(path.join(directory, "notify"), "")
      await drainNotification(jobs, shellID)
      expect(await Effect.runPromise(sessions.inbox(info.id))).toMatchObject([
        {
          type: "synthetic",
          payload: { text: expect.stringContaining("early-result"), metadata: { source: "shell", shellID } },
        },
      ])
    }
  })
}, 30_000)

test("a side waits up to an hour for its running commands and briefly for undelivered results, not for a server", async () => {
  const now = 1_000_000_000
  const servers = new Set([3])
  const checked: number[] = []
  const awaited = (shells: PendingShell[]) =>
    Effect.runPromise(
      awaitedShells(shells, now, (pid) =>
        Effect.sync(() => {
          checked.push(pid)
          return servers.has(pid)
        }),
      ),
    )
  // A build that outlived its call, and one whose result Core is still delivering.
  expect(await awaited([{ shellID: "sh_build", running: true, started: now - 130_000, pid: 1 }])).toBe(1)
  expect(await awaited([{ shellID: "sh_done", running: false, started: now - 200_000, pid: 2 }])).toBe(1)
  // A server is kept for Preview, and a command still running after the limit would hold the side forever.
  expect(await awaited([{ shellID: "sh_server", running: true, started: now - 130_000, pid: 3 }])).toBe(0)
  // One the contestant means to outlive its answer is not waited for either, listening or not, until it exits.
  const persistent = { shellID: "sh_watch", running: true, started: now - 1_000, pid: 5, persistent: true }
  expect(await awaited([persistent])).toBe(0)
  expect(await awaited([{ ...persistent, running: false, completed: now - 1 }])).toBe(1)
  // A test suite still running past the foreground limit holds the side, up to the background wait limit.
  const slow = { shellID: "sh_slow", running: true, started: now - MAX_FOREGROUND_TIMEOUT_MS, pid: 4 }
  expect(await awaited([slow])).toBe(1)
  expect(await awaited([{ ...slow, started: now - BACKGROUND_WAIT_LIMIT_MS + 1 }])).toBe(1)
  expect(await awaited([{ ...slow, shellID: "sh_hung", started: now - BACKGROUND_WAIT_LIMIT_MS }])).toBe(0)
  // A command that ran past the foreground limit and just exited holds the side while Core delivers its
  // result, and a result that never arrives stops holding it a minute after the exit.
  const exited = { shellID: "sh_exited", running: false, started: now - 30 * 60_000 }
  expect(await awaited([{ ...exited, completed: now - 1 }])).toBe(1)
  expect(await awaited([{ ...exited, completed: now - RESULT_DELIVERY_GRACE_MS + 1 }])).toBe(1)
  expect(await awaited([{ ...exited, completed: now - RESULT_DELIVERY_GRACE_MS }])).toBe(0)
  // A job stored without its exit time keeps the foreground limit from its start.
  expect(await awaited([{ shellID: "sh_lost", running: false, started: now - MAX_FOREGROUND_TIMEOUT_MS }])).toBe(0)
  expect(await awaited([{ shellID: "sh_unknown", running: true, started: now - 1_000 }])).toBe(1)
  expect(checked).toEqual([1, 3, 4, 4])
})

test("a job whose shell this engine does not have ran under an engine that died, so no side waits for it", () => {
  const job = (shellID: string, status: JobInfo.Status) =>
    ({
      kind: "shell",
      id: shellID,
      sessionID: "ses_side",
      status,
      time: { started: 1_000 },
      shellID,
      command: "sleep 300",
    }) as unknown as JobInfo.Info
  const jobs = [
    job("sh_live", "running"),
    job("sh_dead", "running"),
    { ...job("sh_done", "completed"), time: { started: 1_000, completed: 2_000 } } as JobInfo.Info,
    { ...job("sh_watch", "running"), persistent: true } as JobInfo.Info,
    // Finished before its engine died, with a result nothing will deliver now.
    job("sh_lost", "completed"),
  ]
  const pending = pendingShellsOf(jobs, [{ id: "sh_live", pid: 42 }], "ses_side", new Set(["sh_live", "sh_done", "sh_watch"]))
  expect(pending).toEqual([
    { shellID: "sh_live", running: true, started: 1_000, pid: 42 },
    { shellID: "sh_done", running: false, started: 1_000, completed: 2_000 },
    { shellID: "sh_watch", running: true, started: 1_000, persistent: true },
  ])
  // A command that just exited has left the running list but is still known: its result is on its way.
  expect(pendingShellsOf([job("sh_exited", "running")], [], "ses_side", new Set(["sh_exited"]))).toEqual([
    { shellID: "sh_exited", running: true, started: 1_000 },
  ])
})

test("after an engine restart, a background command that died with the old engine no longer holds the side", async () => {
  await fixture(async ({ execute, root, jobs, shell }) => {
    const command = await execute(root.id, { command: "sleep 30", background: true })
    const shellID = command.metadata?.shellID
    if (typeof shellID !== "string") throw new Error("shell ID missing")
    // The job list survives a restart in the engine database; the Shell service starts empty.
    const restarted: Pick<Shell.Interface, "get"> = {
      get: (id) => Effect.fail(new Shell.NotFoundError({ id })),
    }
    const pendingWith = (service: Pick<Shell.Interface, "get">) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const items = yield* jobs.backgroundJobs
          const known = yield* knownShells(items, root.id).pipe(
            Effect.provideService(Shell.Service, { ...shell, ...service }),
          )
          return pendingShellsOf(items, yield* shell.list(), root.id, known).map((item) => item.shellID)
        }),
      )
    try {
      expect(await pendingWith(shell)).toContain(shellID)
      expect(await pendingWith(restarted)).not.toContain(shellID)
    } finally {
      await Effect.runPromise(shell.stop(ShellSchema.ID.make(shellID), "killed").pipe(Effect.ignore))
    }
  })
}, 30_000)

test("a background command stays pending until its result is delivered, and a server shows its port", async () => {
  await fixture(async ({ execute, root, jobs, shell }) => {
    const pending = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const items = yield* jobs.backgroundJobs
          const known = yield* knownShells(items, root.id).pipe(Effect.provideService(Shell.Service, shell))
          return pendingShellsOf(items, yield* shell.list(), root.id, known)
        }),
      )
    const until = async (check: () => Promise<boolean>) => {
      const deadline = Date.now() + 10_000
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error("timed out")
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    const build = await execute(root.id, { command: "sleep 1; printf built", background: true })
    const buildID = build.metadata?.shellID
    if (typeof buildID !== "string") throw new Error("shell ID missing")
    expect((await pending()).find((item) => item.shellID === buildID)).toMatchObject({
      running: true,
      pid: expect.any(Number),
    })
    // Delivery to the open contestant removes it.
    await until(async () => !(await pending()).some((item) => item.shellID === buildID))

    const server = await execute(root.id, {
      command: `node -e "require('http').createServer().listen(0, '127.0.0.1'); setInterval(() => {}, 1000)"`,
      background: true,
    })
    const serverID = server.metadata?.shellID
    if (typeof serverID !== "string") throw new Error("shell ID missing")
    const pid = (await pending()).find((item) => item.shellID === serverID)?.pid
    if (pid === undefined) throw new Error("server pid missing")
    // The shell leads the process group its server listens from.
    await until(async () => ((await defaultServiceAdapter.listenersForProcessGroup?.(pid)) ?? []).length > 0)
    await Effect.runPromise(shell.stop(serverID, "killed").pipe(Effect.ignore))
  })
}, 30_000)

// Git Bash runs npm as a shell script through `env`, which exits once it started it: the server it
// starts must still count as the command's, or the side waits for it until the time limit.
test.skipIf(process.platform !== "win32")(
  "a background `npm start` reads as a server from its shell",
  async () => {
    await fixture(async ({ execute, root, jobs, shell, directory }) => {
      await writeFile(
        path.join(directory, "package.json"),
        JSON.stringify({ name: "server", private: true, scripts: { start: "node server.js" } }),
      )
      await writeFile(
        path.join(directory, "server.js"),
        "require('http').createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1')",
      )
      const server = await execute(root.id, { command: "npm start", background: true })
      const serverID = server.metadata?.shellID
      if (typeof serverID !== "string") throw new Error("shell ID missing")
      try {
        const items = await Effect.runPromise(jobs.backgroundJobs)
        const known = await Effect.runPromise(
          knownShells(items, root.id).pipe(Effect.provideService(Shell.Service, shell)),
        )
        const pending = pendingShellsOf(items, await Effect.runPromise(shell.list()), root.id, known)
        const command = pending.find((item) => item.shellID === serverID)
        if (command?.pid === undefined) throw new Error("server pid missing")
        const isServer = (pid: number) =>
          Effect.promise(async () => ((await defaultServiceAdapter.listenersForCommand?.(pid)) ?? []).length > 0)
        const deadline = Date.now() + 20_000
        while ((await Effect.runPromise(awaitedShells([command], Date.now(), isServer))) > 0) {
          if (Date.now() > deadline) throw new Error("the side still waits for its server")
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      } finally {
        await Effect.runPromise(shell.stop(serverID, "killed").pipe(Effect.ignore))
      }
    })
  },
  40_000,
)

test("background acknowledgement finishes while the process stays alive; late output never enters history", async () => {
  await fixture(async ({ execute, root, child, shell, sessions, jobs, directory }) => {
    const result = await execute(root.id, {
      command: "while [ ! -e release ]; do sleep 0.01; done; printf late-result",
      background: true,
    })
    const [running] = await Effect.runPromise(shell.list())
    expect(result.metadata).toMatchObject({ status: "running", shellID: running.id })
    expect(running.status).toBe("running")
    expect((await Effect.runPromise(sessions.active)).has(root.id)).toBe(false)
    await Effect.runPromise(closeShellTurn(root.id, Effect.succeed(false)))
    expect((await Effect.runPromise(shell.get(running.id))).status).toBe("running")
    await writeFile(path.join(directory, "release"), "")
    await drainNotification(jobs, running.id)
    expect(await Effect.runPromise(sessions.inbox(root.id))).toEqual([])
    expect(await Effect.runPromise(sessions.messages({ sessionID: root.id }))).toEqual([])

    // A reply/next turn opens a new generation on the same session; old shells still cannot wake it.
    await Effect.runPromise(openShellTurn(root.id))
    const next = await execute(child.id, {
      command: "while [ ! -e release-next ]; do sleep 0.01; done; printf after-vote",
      background: true,
    })
    const [old] = await Effect.runPromise(shell.list())
    expect(next.metadata).toMatchObject({ shellID: old.id })
    await Effect.runPromise(closeShellTurn(root.id, Effect.succeed(false)))
    await Effect.runPromise(openShellTurn(root.id))
    await writeFile(path.join(directory, "release-next"), "")
    await drainNotification(jobs, old.id)
    expect(await Effect.runPromise(sessions.inbox(root.id))).toEqual([])
    expect(await Effect.runPromise(sessions.messages({ sessionID: root.id }))).toEqual([])
    expect(await Effect.runPromise(sessions.inbox(child.id))).toEqual([])
    expect(await Effect.runPromise(sessions.messages({ sessionID: child.id }))).toEqual([])
  })
}, 30_000)

test("Stop/release cancels root and child shell jobs without killing another session's shell", async () => {
  await fixture(async ({ execute, root, child, other, shell, jobs, sessions }) => {
    for (const info of [root, child, other]) await execute(info.id, { command: "sleep 60", background: true })
    const before = await Effect.runPromise(shell.list())
    expect(before).toHaveLength(3)
    await Effect.runPromise(closeShellTurn(root.id, Effect.succeed(false)))
    for (const info of [root, child])
      await Effect.runPromise(
        cancelSessionShells(info.id).pipe(
          Effect.provideService(Shell.Service, shell),
          Effect.provideService(Job.Service, jobs),
        ),
      )
    expect((await Effect.runPromise(shell.list())).map((info) => info.metadata.sessionID)).toEqual([other.id])
    for (const stopped of before.filter((info) => info.metadata.sessionID !== other.id)) {
      expect(await Effect.runPromiseExit(shell.get(stopped.id))).toMatchObject({ _tag: "Failure" })
      expect(await Effect.runPromise(jobs.get(stopped.id))).toBeUndefined()
      await expectProcessGroupEnded(stopped.pid)
    }
    expect(await Effect.runPromise(sessions.inbox(root.id))).toEqual([])
    expect(await Effect.runPromise(sessions.inbox(child.id))).toEqual([])
    await Effect.runPromise(
      cancelSessionShells(other.id).pipe(
        Effect.provideService(Shell.Service, shell),
        Effect.provideService(Job.Service, jobs),
      ),
    )
    expect(await Effect.runPromise(shell.list())).toEqual([])
  })
}, 30_000)

// The Location map keys entries by their canonical ref, which a ref built from a path never equals.
// Looking an open Location up by the raw ref found nothing, so disposal closed nothing: a retired
// worktree kept its MCP servers, and Windows could not remove the folder.
test("disposing a directory finds and closes its open Location", async () => {
  await fixture(async ({ execute, root, loaded, dispose }) => {
    await execute(root.id, { command: "echo ready" })
    expect(await loaded()).toBe(true)
    await dispose()
    expect(await loaded()).toBe(false)
  })
}, 30_000)

// An idle chat unloads its Locations, but its retained winner's commands (a dev server behind Preview)
// keep running until the next send releases the winner.
test("disposing a directory while keeping its shells leaves a background command running", async () => {
  await fixture(async ({ execute, root, shell, loaded, dispose }) => {
    await execute(root.id, { command: "sleep 60", background: true })
    const [running] = await Effect.runPromise(shell.list())
    await Effect.runPromise(closeShellTurn(root.id, Effect.succeed(false)))
    await dispose({ keepShells: true })
    expect(await loaded()).toBe(false)
    expect(() => process.kill(-running.pid!, 0)).not.toThrow()
    process.kill(-running.pid!, "SIGKILL")
  })
}, 30_000)

// The process daemon holds a thread for every finished command it remembers.
for (const keepShells of [true, false])
  test(`disposing a directory forgets its finished commands (keepShells: ${keepShells})`, async () => {
    await fixture(async ({ execute, root, shell, dispose }) => {
      await execute(root.id, { command: "sleep 60", background: true })
      const [running] = await Effect.runPromise(shell.list())
      await execute(root.id, { command: "sleep 0.5; echo finished", background: true })
      const finished = (await Effect.runPromise(shell.list())).find((info) => info.id !== running.id)!
      await Effect.runPromise(shell.wait(finished.id))
      await Effect.runPromise(closeShellTurn(root.id, Effect.succeed(false)))
      await dispose({ keepShells })
      expect(Exit.isFailure(await Effect.runPromiseExit(shell.get(finished.id)))).toBe(true)
      expect(await Bun.file(finished.file).text()).toBe("finished\n")
      expect((await Effect.runPromiseExit(shell.get(running.id)))._tag).toBe(keepShells ? "Success" : "Failure")
      if (keepShells) process.kill(-running.pid!, "SIGKILL")
    })
  }, 30_000)

test("existing environment disposal ends a retained background shell, including one with no listener", async () => {
  await fixture(async ({ execute, root, shell, dispose }) => {
    await execute(root.id, { command: "sleep 60", background: true })
    const [running] = await Effect.runPromise(shell.list())
    await Effect.runPromise(closeShellTurn(root.id, Effect.succeed(false)))
    expect((await Effect.runPromise(shell.get(running.id))).status).toBe("running")
    const failure = await expectProcessGroupEnded(running.pid).catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(Error)
    expect(failure).toMatchObject({ message: `shell process group ${running.pid} survived cleanup` })
    await dispose()
    await expectProcessGroupEnded(running.pid)
  })
}, 30_000)
