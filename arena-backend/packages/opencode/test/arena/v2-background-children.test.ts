import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { $ } from "bun"
import { SubagentHold } from "@opencode/core/session/subagent-hold"

type Completion = {
  readonly side: string
  readonly role: "parent-start" | "parent-idle" | "parent-reply" | "parent-woken" | "child"
  readonly messages: string
}

/** A model request as the control plane receives it. */
type ModelRequest = {
  readonly side: "a" | "b"
  readonly kind: string
  readonly child: boolean
  readonly messages: string
}

const stream = (delta: object, finish: string) =>
  new Response(
    `data: ${JSON.stringify({ id: "r", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n`,
    { headers: { "content-type": "text/event-stream" } },
  )

const text = (content: string) => stream({ role: "assistant", content }, "stop")

/** A child's result in JSON-encoded messages. The subagent tool's own answer names the tag without a session. */
const childResult = /<background-result kind=\\"subagent\\" sessionID/

/** A background command's result in JSON-encoded messages. */
const shellResult = /<background-result kind=\\"shell\\" id=/

const shellCall = (command: string, background = true, persistent = false) =>
  stream(
    {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: "call_shell",
          type: "function",
          function: { name: "shell", arguments: JSON.stringify({ command, background, ...(persistent ? { persistent } : {}) }) },
        },
      ],
    },
    "tool_calls",
  )

const subagentCall = (id = "call_child", prompt = "Do the slow part.") =>
  stream(
    {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id,
          type: "function",
          function: {
            name: "subagent",
            arguments: JSON.stringify({
              agent: "general",
              description: "Background child",
              prompt,
              background: true,
            }),
          },
        },
      ],
    },
    "tool_calls",
  )

describe("Arena background child agents", () => {
  let originalFetch: typeof globalThis.fetch | undefined
  let home: string | undefined
  const previousArena = process.env.OPENCODE_ARENA
  const previousHome = process.env.PASEO_HOME

  afterEach(async () => {
    if (originalFetch) globalThis.fetch = originalFetch
    originalFetch = undefined
    const [{ ArenaRuntime }, credentials] = await Promise.all([
      import("@/arena/runtime"),
      import("@/arena/credentials"),
    ])
    await ArenaRuntime.closeStore()
    credentials.setArenaCredentials(undefined)
    if (previousArena === undefined) delete process.env.OPENCODE_ARENA
    else process.env.OPENCODE_ARENA = previousArena
    if (previousHome === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previousHome
    if (home) await rm(home, { recursive: true, force: true })
    home = undefined
  })

  /**
   * A battle against a scripted model. A parent starts one background child and ends its response.
   * The child's model request stays open until `releaseChildren`, so the child is working for as
   * long as a test needs it to be. The parent of `answerAtOnce` starts no child.
   * In worker tests the same gate holds the model response after the shell tool returns.
   */
  const battle = async (
    options: {
      readonly answerAtOnce?: "a" | "b"
      readonly manual?: "a" | "b" | "neither" | "both"
      /** Answers a request before the script below does; undefined leaves the request to it. */
      readonly answer?: (request: ModelRequest) => Promise<Response | undefined>
    } = {},
  ) => {
    const [{ Server }, credentials] = await Promise.all([import("@/server/server"), import("@/arena/credentials")])
    home = await mkdtemp(path.join(os.tmpdir(), "agent-duel-v2-children-home-"))
    const directory = await mkdtemp(path.join(home, "workspace-"))
    await $`git init`.cwd(directory).quiet()
    await $`git config user.email test@example.com`.cwd(directory).quiet()
    await $`git config user.name test`.cwd(directory).quiet()
    await writeFile(path.join(directory, "README.md"), "arena\n")
    await writeFile(path.join(directory, "opencode.json"), "{}\n")
    await $`git add README.md opencode.json`.cwd(directory).quiet()
    await $`git commit -m initial`.cwd(directory).quiet()

    const completions: Completion[] = []
    let releaseChildren = () => {}
    const childrenReleased = new Promise<void>((resolve) => {
      releaseChildren = resolve
    })
    let assignmentCount = 0
    originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
      if (url.origin !== "https://control.test") return originalFetch!(input, init)
      const request = new Request(input, init)
      if (url.pathname === "/api/research") {
        const batch = (await request.json()) as { records: unknown[] }
        return Response.json({ received: batch.records.length, stored: batch.records.length })
      }
      if (url.pathname === "/api/arena/assignments") {
        const body = (await request.json()) as { action: string; kind: string; decision?: string }
        if (body.action === "create") {
          assignmentCount++
          return Response.json({
            assignments:
              body.kind === "battle"
                ? [{ assignmentID: `a-${assignmentCount}` }, { assignmentID: `b-${assignmentCount}` }]
                : [{ assignmentID: `s-${assignmentCount}` }],
            decided: false,
          })
        }
        return Response.json({
          decision: body.decision,
          assignments: [
            { assignmentID: `a-${assignmentCount}`, model: "model-a" },
            { assignmentID: `b-${assignmentCount}`, model: "model-b" },
          ],
        })
      }
      if (url.pathname === "/api/arena/comparison")
        return Response.json({ provider: "test", choices: [{ message: { content: "comparison" } }] })
      if (url.pathname !== "/api/openrouter/api/v1/chat/completions") return originalFetch!(input, init)
      const body = (await request.json()) as { messages?: readonly unknown[]; tools?: readonly unknown[] }
      const messages = JSON.stringify(body.messages ?? [])
      const child = messages.includes("You are a subagent spawned by another session")
      const answer = await options.answer?.({
        side: request.headers.get("x-arena-assignment-id")?.startsWith("b-") ? "b" : "a",
        kind: /You MUST summarize the conversation|Update the existing checkpoint/.test(messages)
          ? "compaction"
          : body.tools?.length
            ? "step"
            : "title",
        child,
        messages,
      })
      if (answer) return answer
      // Native root sessions also request a title, which carries no tools.
      if (!body.tools?.length) return text("Battle title")
      const side = /generation-\d+-([ab])/.exec(messages)?.[1] ?? "unknown"
      if (options.manual && !completions.some((item) => item.side === side)) {
        completions.push({ side, role: "parent-start", messages })
        // Allow 60s for release so a worker cannot expire before the 45s test timeout.
        const worker = `bash -c '
          echo $$ > probe-pid
          touch probe-ready
          for i in {1..600}; do
            if test -f probe-release; then echo done > probe-done; exit 0; fi
            sleep 0.1
          done
        '`
        return side === options.manual || options.manual === "both"
          ? shellCall(`(nohup ${worker} > probe.log 2>&1 &)`, false)
          : shellCall(worker)
      }
      if (child || options.manual) {
        completions.push({ side, role: child ? "child" : "parent-idle", messages })
        await Promise.race([
          childrenReleased,
          new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
        ])
        return text(child ? "child finished" : "done")
      }
      if (side === options.answerAtOnce) return text("answered without a child")
      if (messages.includes("Reply while the child works.") && !childResult.test(messages)) {
        completions.push({ side, role: "parent-reply", messages })
        return text("answered the reply")
      }
      if (childResult.test(messages)) {
        completions.push({ side, role: "parent-woken", messages })
        return text("final answer after the child")
      }
      if (messages.includes("call_child")) {
        completions.push({ side, role: "parent-idle", messages })
        return text("I started a child and will wait for its report.")
      }
      completions.push({ side, role: "parent-start", messages })
      return subagentCall()
    }) as typeof globalThis.fetch

    const controlToken = "v2-children-token"
    credentials.setArenaCredentials({
      mode: "hosted",
      token: "test-token",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: credentials.hashArenaControlToken(controlToken),
      researchAccountID: "test-account",
      researchPartition: "test-partition",
    })
    process.env.PASEO_HOME = home
    process.env.OPENCODE_ARENA = "1"
    const app = Server.Default().app
    const call = (route: string, init?: RequestInit) =>
      app.request(route, {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-paseo-control-token": controlToken,
          "x-opencode-directory": directory,
          ...(init?.headers ?? {}),
        },
      })
    const created = await call("/api/session", {
      method: "POST",
      body: JSON.stringify({ location: { directory }, model: { providerID: "arena", id: "medium" } }),
    })
    expect(created.status).toBe(200)
    const source = (await created.json()).data as { id: string }
    const attached = await call(`/arena/sessions/${source.id}`)
    expect(attached.status).toBe(200)
    const { chat } = (await attached.json()) as { chat: { id: string } }
    const started = await call(`/arena/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ prompt: "Start a background child, then report." }),
    })
    expect(started.status).toBe(200)
    await started.text()

    type Snapshot = {
      runs?: readonly {
        id: string
        side: "a" | "b"
        sessionID: string
        runState: string
        worktreeActive: boolean
        selectable: boolean
        error?: string
      }[]
      turn?: {
        id: string
        state: string
        canVote?: boolean
        resolution?: { kind: string; appliedSide?: string }
      }
      environment?: { warmPair?: { state: string } }
    }
    const snapshot = async () => (await (await call(`/arena/sessions/${source.id}`)).json()) as Snapshot
    const until = async (done: (current: Snapshot) => boolean, what: string, timeout = 30_000) => {
      const deadline = Date.now() + timeout
      let current = await snapshot()
      while (Date.now() < deadline && !done(current)) {
        await Bun.sleep(50)
        current = await snapshot()
      }
      if (!done(current)) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(current.turn)}`)
      return current
    }
    const exportedMessages = async (sessionID: string) => {
      const exported = await call(`/api/experimental/session/${sessionID}/export`)
      expect(exported.status).toBe(200)
      return JSON.stringify(((await exported.json()) as { data?: { messages?: readonly unknown[] } }).data?.messages)
    }
    const running = () => completions.filter((completion) => completion.role === "child").length
    return { call, completions, exportedMessages, releaseChildren, running, snapshot, until }
  }

  // docs/arena.md documents that a shell child can survive Stop. Characterize that
  // limitation separately from review and the intentional retention of winner services.
  // The two flags indicate whether A and B can still write after the action.
  for (const [manual, action, expected] of [
    ["a", "stop", [true, false]],
    ["b", "stop", [false, true]],
    ["neither", "stop", [false, false]],
    ["both", "review", [true, true]],
    ["both", "vote-a", [true, false]],
    ["both", "vote-b", [false, true]],
  ] as const) {
    test.skipIf(process.platform === "win32")(
      `worker lifecycle, manual on ${manual}, action ${action}`,
      async () => {
        const { call, until, completions, releaseChildren } = await battle({ manual })
        try {
          const before = await until(
            () => completions.filter((x) => x.role === "parent-idle").length === 2,
            "both shell results",
          )
          const ready = new Bun.Glob("workspace-*/.agent-duel/worktrees/*/generation-1-*/probe-ready")
          const dirs = () =>
            [...ready.scanSync({ cwd: home!, absolute: true })].map((file) => path.dirname(file)).sort()
          await until(() => dirs().length === 2, "both worker markers")
          const roots = dirs()
          expect(roots.map((root) => path.basename(root))).toEqual(["generation-1-a", "generation-1-b"])
          const workers = roots.map((root) => {
            const pid = Number(readFileSync(path.join(root, "probe-pid"), "utf8"))
            expect(pid).toBeGreaterThan(0)
            return {
              root,
              alive: () => {
                const ps = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
                const stat = ps.stdout.toString().trim()
                if (ps.exitCode === 1 && !stat && !ps.stderr.length) return false
                if (!ps.success || !stat) throw new Error(`Could not read status for ${pid}: ${ps.stderr}`)
                return !stat.startsWith("Z")
              },
              done: Bun.file(path.join(root, "probe-done")),
            }
          })
          expect(workers.map((worker) => worker.alive())).toEqual([true, true])
          const post = async (target: "stop" | "vote", body: object) => {
            const response = await call(`/arena/turns/${before.turn?.id}/${target}`, {
              method: "POST",
              body: JSON.stringify(body),
            })
            expect(response.status).toBe(200)
            await response.text()
          }
          if (action === "stop") {
            await post("stop", {})
            await until((s) => s.runs?.filter((r) => r.runState === "stopped").length === 2, "both stopped")
          } else {
            releaseChildren()
            await until(
              (s) => s.runs?.filter((r) => r.runState === "complete").length === 2 && !!s.turn?.canVote,
              "review",
            )
            if (action !== "review") {
              const vote = action === "vote-a" ? "a" : "b"
              await post("vote", { vote })
              // The winner is published before the loser is released and the next pair is ready.
              await until(
                (s) =>
                  s.turn?.state === "complete" &&
                  s.runs?.find((run) => run.side !== vote)?.worktreeActive === false &&
                  s.environment?.warmPair?.state === "ready",
                "vote to complete, loser worktree to be released and next pair to be ready",
              )
            }
          }
          // Never create a file in a losing worktree after it has been released.
          await until(
            () => workers.every((worker, index) => expected[index] || !worker.alive()),
            "cancelled workers to exit",
            5000,
          )
          for (const worker of workers) {
            expect(await worker.done.exists()).toBe(false)
            if (worker.alive()) await writeFile(path.join(worker.root, "probe-release"), "go")
          }
          await until(() => workers.every((worker) => !worker.alive()), "released workers to exit", 5000)
          expect(await Promise.all(workers.map((worker) => worker.done.exists()))).toEqual([...expected])
        } finally {
          releaseChildren()
        }
      },
      45000,
    )
  }

  const occurrences = (text: string, part: string) => text.split(part).length - 1

  test("a side waits for its children and each result arrives once", async () => {
    const { completions, exportedMessages, releaseChildren, running, snapshot, until } = await battle()
    await until(() => running() === 2, "both children to start")
    await until(
      () => completions.filter((completion) => completion.role === "parent-idle").length === 2,
      "both parents to end their responses",
    )
    // Both parents are idle and their children work. The battle stays open.
    await Bun.sleep(1_500)
    const waiting = await snapshot()
    expect(waiting.turn?.state).toBe("running")

    releaseChildren()
    const done = await until((current) => current.turn?.state === "awaiting_vote", "the vote")
    expect(done.turn?.canVote).toBe(true)
    expect(done.runs?.length).toBe(2)
    for (const run of done.runs ?? []) {
      expect(run.error).toBeUndefined()
      expect(run.runState).toBe("complete")
      const messages = await exportedMessages(run.sessionID)
      expect(occurrences(messages, 'state=\\"completed\\"')).toBe(1)
      expect(messages).toContain("final answer after the child")
    }
    // Each parent ran once more for its child's result, and only once.
    expect(completions.filter((completion) => completion.role === "parent-woken").length).toBe(2)
  }, 60_000)

  // Core would hold a child's report until the child's own background commands end. A server never does, and neither
  // does a watcher or an app started with `persistent: true`. Both outlive the engine here, so they end themselves
  // after the test gave up waiting.
  for (const [name, command, persistent] of [
    [
      "a server",
      `python3 -c 'import http.server, os, threading
threading.Timer(30, os._exit, [0]).start()
http.server.test(port=0, bind="127.0.0.1")'`,
      false,
    ],
    ["a persistent process", "sleep 30", true],
  ] as const) {
    test.skipIf(process.platform === "win32")(
      `a child that leaves ${name} running does not hold its side`,
      async () => {
        const { completions, until } = await battle({
          answer: async ({ kind, child, messages }) => {
            if (kind !== "step" || !child) return undefined
            if (messages.includes("call_shell")) return text("it is running")
            return shellCall(command, true, persistent)
          },
        })
        const done = await until((current) => current.turn?.state === "awaiting_vote", "the vote", 20_000)
        expect(done.runs?.map((run) => [run.runState, run.error])).toEqual([
          ["complete", undefined],
          ["complete", undefined],
        ])
        // Each parent still got its child's answer.
        const woken = completions.filter((completion) => completion.role === "parent-woken")
        expect(woken.map((completion) => completion.messages.includes("it is running"))).toEqual([true, true])
      },
      45_000,
    )
  }

  test.skipIf(process.platform === "win32")(
    "a child's background command that ends after its report wakes it, and its side waits for the second report",
    async () => {
      const { exportedMessages, until } = await battle({
        answer: async ({ kind, child, messages }) => {
          if (kind !== "step") return undefined
          if (child && shellResult.test(messages)) return text("the build passed")
          if (child) return messages.includes("call_shell") ? text("the build is running") : shellCall("sleep 2")
          if (messages.includes("the build passed")) return text("final answer after the build")
          return messages.includes("the build is running") ? text("waiting for the build") : undefined
        },
      })
      const done = await until((current) => current.turn?.state === "awaiting_vote", "the vote", 20_000)
      for (const run of done.runs ?? []) {
        expect([run.runState, run.error]).toEqual(["complete", undefined])
        const messages = await exportedMessages(run.sessionID)
        expect(occurrences(messages, "the build is running")).toBe(1)
        expect(occurrences(messages, "the build passed")).toBe(1)
        expect(messages).toContain("final answer after the build")
      }
    },
    45_000,
  )

  /**
   * Both sides lose the summary their main agent needs, with their first child's result already in
   * the queue behind it. Core starts a new run at once for a result that waits behind a failed one.
   */
  const loseSummary = async (finish: "length" | "content_filter") => {
    type CoreEvent = {
      readonly type: string
      readonly data: { sessionID?: string; item?: { payload?: { text?: string } }; error?: { message?: string } }
    }
    const events: CoreEvent[] = []
    const checks = new Set<() => void>()
    const onEvent = (event: { payload: { type?: unknown; properties?: unknown } }) => {
      const { type, properties } = event.payload
      if (typeof type !== "string" || !type.startsWith("session.")) return
      events.push({ type, data: (properties ?? {}) as CoreEvent["data"] })
      for (const check of checks) check()
    }
    const find = (sessionID: string, type: string, input = "") =>
      events.findIndex(
        (event) =>
          event.type === type &&
          event.data.sessionID === sessionID &&
          (!input || event.data.item?.payload?.text?.includes(input)),
      )
    const once = (...event: Parameters<typeof find>) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (find(...event) < 0) return
          checks.delete(check)
          resolve()
        }
        checks.add(check)
        check()
      })
    // Events reach this listener late, so the script follows its own answers and waits on events only
    // to hold a request open.
    const script = () => ({
      firstChild: Promise.withResolvers<void>(),
      stage: "start" as "start" | "refused" | "cut off" | "summarized" | "waiting",
      /** Model requests of the main agent after its first run lost its summary. */
      afterFailure: 0,
    })
    const sides = { a: script(), b: script() }
    const { GlobalBus } = await import("@/bus/global")
    GlobalBus.on("event", onEvent)
    try {
      const started: ReturnType<typeof battle> = battle({
        answer: async ({ side, kind, child, messages }) => {
          if (kind === "title") return undefined
          const current = sides[side]
          const parent = async () =>
            (await (await started).snapshot()).runs?.find((run) => run.side === side)?.sessionID ?? ""
          if (child) {
            if (!messages.includes("Do the second part.")) {
              await current.firstChild.promise
              return text("first child finished")
            }
            // Works until the run that started it has ended.
            await once(await parent(), "session.execution.succeeded")
            return text("second child finished")
          }
          if (current.stage !== "start" && current.stage !== "refused") current.afterFailure++
          if (kind === "compaction") {
            if (current.stage !== "refused") {
              current.stage = "summarized"
              return text("## Objective\n- Work so far")
            }
            // The summary is cut off only once the first child's result waits in the parent's queue.
            current.firstChild.resolve()
            await once(await parent(), "session.inbox.enqueued", "first child finished")
            current.stage = "cut off"
            return stream({ role: "assistant", content: "## Objective" }, finish)
          }
          if (current.stage === "start") {
            current.stage = "refused"
            return subagentCall()
          }
          if (current.stage === "refused" || current.stage === "cut off")
            return Response.json({ error: { type: "arena_compaction_required", message: "" } }, { status: 413 })
          if (current.stage === "summarized") {
            current.stage = "waiting"
            return subagentCall("call_second", "Do the second part.")
          }
          return text(messages.includes("second child finished") ? "final answer" : "Waiting for the second child.")
        },
      })
      const { exportedMessages, until } = await started
      const ended = (state: string) => state === "complete" || state === "error"
      const done = await until(
        (current) =>
          current.turn?.state !== "running" &&
          current.runs?.length === 2 &&
          current.runs.every((run) => ended(run.runState)),
        "both sides to end",
      )
      for (const run of done.runs ?? []) {
        await once(run.sessionID, "session.execution.failed")
        // The first run failed on its summary, with the first child's result already behind it.
        const order = [
          find(run.sessionID, "session.inbox.enqueued", "first child finished"),
          find(run.sessionID, "session.compaction.failed"),
          find(run.sessionID, "session.execution.failed"),
        ]
        expect(order).not.toContain(-1)
        expect(order).toEqual(order.toSorted((left, right) => left - right))
      }
      return await Promise.all(
        (done.runs ?? []).map(async (run) => ({
          state: run.runState,
          error: run.error,
          afterFailure: sides[run.side].afterFailure,
          // Core starts the next run as soon as the failed one ends, before the side does.
          laterRuns: events
            .slice(find(run.sessionID, "session.execution.failed"))
            .filter((event) => event.type === "session.execution.started" && event.data.sessionID === run.sessionID)
            .length,
          summaryError: events[find(run.sessionID, "session.compaction.failed")]?.data.error?.message,
          messages: await exportedMessages(run.sessionID),
        })),
      )
    } finally {
      GlobalBus.off("event", onEvent)
    }
  }

  // The recovered run compacts and starts a second child, so the side must also wait for that one.
  test("a side goes on when its session recovers from a failed summary", async () => {
    const runs = await loseSummary("length")
    expect(runs).toHaveLength(2)
    for (const run of runs) {
      expect(run.summaryError).toBe("Compaction summary reached the output token limit")
      expect(run).toMatchObject({ state: "complete" })
      expect(run.error).toBeFalsy()
      expect(run.messages).toContain("second child finished")
      expect(run.messages).toContain("final answer")
    }
  }, 60_000)

  test("a content filter on the summary ends the side, with a child's result behind it", async () => {
    const runs = await loseSummary("content_filter")
    expect(runs).toHaveLength(2)
    for (const run of runs) {
      expect(run).toMatchObject({
        state: "error",
        error: "A content filter blocked this response.",
        afterFailure: 0,
        laterRuns: 0,
      })
      expect(run.messages).toContain("first child finished")
      expect(run.messages).not.toContain("too large to process")
    }
  }, 60_000)

  test("a reply reaches a parent that waits for its child", async () => {
    const { call, completions, releaseChildren, running, snapshot, until } = await battle()
    await until(() => running() === 2, "both children to start")
    const before = await until(
      () => completions.filter((completion) => completion.role === "parent-idle").length === 2,
      "both parents to end their responses",
    )
    const replied = await call(`/arena/turns/${before.turn?.id}/reply`, {
      method: "POST",
      body: JSON.stringify({ prompt: "Reply while the child works.", target: "both" }),
    })
    expect(replied.status).toBe(200)
    await replied.text()
    await until(
      () => completions.filter((completion) => completion.role === "parent-reply").length === 2,
      "both parents to answer the reply",
    )
    await Bun.sleep(500)
    expect((await snapshot()).turn?.state).toBe("running")
    releaseChildren()
    const done = await until((current) => current.turn?.state === "awaiting_vote", "the vote")
    for (const run of done.runs ?? []) expect(run.runState).toBe("complete")
    expect(completions.filter((completion) => completion.role === "parent-woken").length).toBe(2)
  }, 60_000)

  test("Stop cancels the children without waking the parents", async () => {
    const { call, completions, exportedMessages, running, until } = await battle()
    await until(() => running() === 2, "both children to start")
    const before = await until(
      () => completions.filter((completion) => completion.role === "parent-idle").length === 2,
      "both parents to end their responses",
    )
    const stopped = await call(`/arena/turns/${before.turn?.id}/stop`, { method: "POST", body: "{}" })
    expect(stopped.status).toBe(200)
    await stopped.text()
    const after = await until(
      (current) => current.turn?.state !== "running" && current.turn?.state !== "stopping",
      "the stopped battle to settle",
    )
    // Long enough for a woken parent to reach the model.
    await Bun.sleep(1_000)
    expect(completions.filter((completion) => completion.role === "parent-woken")).toEqual([])
    for (const run of after.runs ?? []) {
      expect(run.runState).toBe("stopped")
      expect(occurrences(await exportedMessages(run.sessionID), 'state=\\"cancelled\\"')).toBe(1)
    }
  }, 60_000)

  // Side B answers at once and leaves a command running that outlives the test.
  const answerWithCommandRunning = async (
    other: (request: ModelRequest) => Promise<Response | undefined>,
    command = "sleep 60",
  ) => {
    const started = await battle({
      answer: async (request) => {
        if (request.kind !== "step") return undefined
        if (request.side === "a") return other(request)
        if (shellResult.test(request.messages)) return text("the command ended")
        return request.messages.includes("call_shell") ? text("answered, command left running") : shellCall(command)
      },
    })
    const sideB = (current: Awaited<ReturnType<typeof started.snapshot>>) =>
      current.runs?.find((run) => run.side === "b")
    const vote = async (turnID: string | undefined, context = { revision: 0, early: true }) => {
      const response = await started.call(`/arena/turns/${turnID}/vote`, {
        method: "POST",
        body: JSON.stringify({ vote: "b", context }),
      })
      await response.text()
      return response.status
    }
    return { ...started, sideB, vote }
  }

  test("a side that only waits for a background command can be chosen while the other works", async () => {
    const { exportedMessages, sideB, until, vote } = await answerWithCommandRunning(
      // Side A works until the vote cancels it.
      async () => new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } }),
    )
    const waiting = await until((current) => sideB(current)?.selectable === true, "side B to be offered")
    expect(waiting.turn?.state).toBe("running")
    expect(sideB(waiting)?.runState).toBe("pending")
    expect(waiting.runs?.find((run) => run.side === "a")?.selectable).toBe(false)

    // A vote from a screen that has not seen a later change still ends nothing.
    expect(await vote(waiting.turn?.id, { revision: 1, early: true })).toBe(400)
    expect(await vote(waiting.turn?.id, { revision: 0, early: false })).toBe(400)
    expect(await vote(waiting.turn?.id)).toBe(200)

    const done = await until((current) => current.turn?.state === "complete", "the early vote")
    expect(done.turn?.resolution).toMatchObject({ kind: "early", appliedSide: "b" })
    expect([sideB(done)?.runState, sideB(done)?.error]).toEqual(["complete", undefined])
    const messages = await exportedMessages(sideB(done)!.sessionID)
    expect(messages).toContain("answered, command left running")
    expect(messages).not.toContain("the command ended")
  }, 60_000)

  test("a vote for a side that waits for a command counts when the other side has finished", async () => {
    const { sideB, until, vote } = await answerWithCommandRunning(async () => text("answered"))
    const waiting = await until(
      (current) => current.runs?.length === 2 && current.runs.every((run) => run.selectable),
      "both sides to be offered",
    )
    expect(waiting.turn?.state).toBe("running")
    expect(sideB(waiting)?.runState).toBe("pending")
    expect(await vote(waiting.turn?.id)).toBe(200)
    const done = await until((current) => current.turn?.state === "complete", "the vote")
    expect(done.turn?.resolution).toMatchObject({ kind: "vote", appliedSide: "b" })
  }, 60_000)

  test("a command that ends before a vote still reaches its side", async () => {
    const { exportedMessages, sideB, until } = await answerWithCommandRunning(async () => text("answered"), "sleep 6")
    await until((current) => sideB(current)?.selectable === true, "side B to be offered")
    const done = await until((current) => current.turn?.state === "awaiting_vote", "the vote")
    expect(sideB(done)?.runState).toBe("complete")
    expect(await exportedMessages(sideB(done)!.sessionID)).toContain("the command ended")
  }, 60_000)

  test("an early vote cancels the other side's children without waking its parent", async () => {
    const { call, completions, running, until } = await battle({ answerAtOnce: "a" })
    await until(() => running() === 1, "the child to start")
    const finished = await until(
      (current) => current.runs?.find((run) => run.side === "a")?.runState === "complete",
      "side A to finish",
    )
    expect(finished.turn?.state).toBe("running")
    // The run reads as complete a moment before its result can be selected.
    let voted = new Response(null, { status: 400 })
    const voteDeadline = Date.now() + 10_000
    while (voted.status !== 200 && Date.now() < voteDeadline) {
      voted = await call(`/arena/turns/${finished.turn?.id}/vote`, {
        method: "POST",
        body: JSON.stringify({ vote: "a", context: { revision: 0, early: true } }),
      })
      await voted.text()
      if (voted.status !== 200) await Bun.sleep(100)
    }
    expect(voted.status).toBe(200)
    const after = await until(
      (current) => current.runs?.find((run) => run.side === "b")?.runState !== "pending",
      "side B to settle",
    )
    await Bun.sleep(1_000)
    expect(completions.filter((completion) => completion.role === "parent-woken")).toEqual([])
    expect(after.runs?.find((run) => run.side === "b")?.runState).toBe("stopped")
  }, 60_000)

  type ChatMessage = { readonly role: string; readonly content?: unknown; readonly tool_calls?: readonly unknown[] }
  type SingleCompletion = {
    readonly role: "parent-start" | "parent-working" | "parent-idle" | "parent-woken" | "child"
    readonly messages: string
  }

  /**
   * A chat with Battle off, prompted the way the daemon prompts it, against a scripted model. Each
   * prompt (marked `PROMPT-`) starts one background child. While `parentWorks` is set, the parent's
   * request after that call stays open until it is aborted, as a parent still at work; otherwise
   * the parent ends its response. A child's request stays open until `releaseChildren` or an
   * abort. An interrupt here does not abort the open request, so releasing it after Stop shows
   * whether the child still runs.
   */
  const chatWithBattleOff = async ({ background = "subagent" }: { background?: "subagent" | "shell" } = {}) => {
    const [{ Server }, credentials] = await Promise.all([import("@/server/server"), import("@/arena/credentials")])
    home = await mkdtemp(path.join(os.tmpdir(), "agent-duel-v2-single-children-home-"))
    const shellRelease = path.join(home, "shell-release")
    const directory = await mkdtemp(path.join(home, "workspace-"))
    await $`git init`.cwd(directory).quiet()
    await $`git config user.email test@example.com`.cwd(directory).quiet()
    await $`git config user.name test`.cwd(directory).quiet()
    await writeFile(path.join(directory, "README.md"), "arena\n")
    await writeFile(
      path.join(directory, "opencode.json"),
      JSON.stringify({ commands: { again: { template: "PROMPT-2 Start another child and end your response." } } }),
    )
    await $`git add README.md opencode.json`.cwd(directory).quiet()
    await $`git commit -m initial`.cwd(directory).quiet()

    const completions: SingleCompletion[] = []
    const script = { parentWorks: true }
    let releaseChildren = () => {}
    const childrenReleased = new Promise<void>((resolve) => {
      releaseChildren = resolve
    })
    let spawned = 0
    let assignmentCount = 0
    const aborted = (signal: AbortSignal | null | undefined) =>
      new Promise<never>((_, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        signal?.addEventListener("abort", () => reject(signal.reason))
      })
    originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
      if (url.origin !== "https://control.test") return originalFetch!(input, init)
      const request = new Request(input, init)
      if (url.pathname === "/api/research") {
        const batch = (await request.json()) as { records: unknown[] }
        return Response.json({ received: batch.records.length, stored: batch.records.length })
      }
      if (url.pathname === "/api/arena/assignments") {
        const body = (await request.json()) as { action: string; decision?: string }
        if (body.action === "create") {
          assignmentCount++
          return Response.json({ assignments: [{ assignmentID: `s-${assignmentCount}` }], decided: false })
        }
        return Response.json({
          decision: body.decision,
          assignments: [{ assignmentID: `s-${assignmentCount}`, model: "model-s" }],
        })
      }
      if (url.pathname !== "/api/openrouter/api/v1/chat/completions") return originalFetch!(input, init)
      const body = (await request.json()) as { messages?: readonly ChatMessage[]; tools?: readonly unknown[] }
      // Native root sessions also request a title, which carries no tools.
      if (!body.tools?.length) return text("Chat title")
      const list = body.messages ?? []
      const messages = JSON.stringify(list)
      if (messages.includes("You are a subagent spawned by another session")) {
        completions.push({ role: "child", messages })
        await Promise.race([childrenReleased, aborted(request.signal)])
        return text("child finished")
      }
      const turn = list.slice(
        list.findLastIndex((message) => message.role === "user" && JSON.stringify(message).includes("PROMPT-")) + 1,
      )
      const call = turn.findLastIndex((message) => message.role === "assistant" && message.tool_calls?.length)
      if (call < 0) {
        completions.push({ role: "parent-start", messages })
        if (background === "shell")
          return shellCall(`while [ ! -f '${shellRelease}' ]; do sleep 0.05; done; echo shell finished`)
        return subagentCall(`call_child_${++spawned}`)
      }
      const results = turn.slice(call + 1).map((message) => JSON.stringify(message))
      // A stopped child's cancelled result can arrive just after the next prompt. Only the result of
      // a child this turn started, which its tool answer names, is the wake under test.
      const answers = turn.filter((message) => message.role === "tool").map((message) => JSON.stringify(message))
      const ownChildResult = (message: string) => {
        const child = message.match(/<background-result kind=\\"subagent\\" sessionID=\\"(ses_\w+)/)?.[1]
        return child !== undefined && answers.some((answer) => answer.includes(child))
      }
      if (results.some((message) => ownChildResult(message) || shellResult.test(message))) {
        completions.push({ role: "parent-woken", messages })
        return text("final answer after the child")
      }
      if (script.parentWorks) {
        completions.push({ role: "parent-working", messages })
        return aborted(request.signal)
      }
      completions.push({ role: "parent-idle", messages })
      return text("I started a child and will wait for its report.")
    }) as typeof globalThis.fetch

    const controlToken = "v2-single-children-token"
    credentials.setArenaCredentials({
      mode: "hosted",
      token: "test-token",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: credentials.hashArenaControlToken(controlToken),
      researchAccountID: "test-account",
      researchPartition: "test-partition",
    })
    process.env.PASEO_HOME = home
    process.env.OPENCODE_ARENA = "1"
    const app = Server.Default().app
    const call = (route: string, init?: RequestInit) =>
      app.request(route, {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-paseo-control-token": controlToken,
          "x-opencode-directory": directory,
          ...(init?.headers ?? {}),
        },
      })
    const created = await call("/api/session", {
      method: "POST",
      body: JSON.stringify({ location: { directory }, model: { providerID: "arena", id: "medium" } }),
    })
    expect(created.status).toBe(200)
    const sessionID = ((await created.json()).data as { id: string }).id
    const attached = await call(`/arena/sessions/${sessionID}`)
    expect(attached.status).toBe(200)
    await attached.text()

    const count = (role: SingleCompletion["role"]) =>
      completions.filter((completion) => completion.role === role).length
    const until = async (done: () => boolean | Promise<boolean>, what: string, timeout = 30_000) => {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline && !(await done())) await Bun.sleep(50)
      if (!(await done()))
        throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(completions.map((c) => c.role))}`)
    }
    const idle = async () => {
      const active = await call("/api/session/active")
      expect(active.status).toBe(200)
      return !((await active.json()) as { data: Record<string, unknown> }).data[sessionID]
    }
    const prompt = async (text: string) => {
      const sent = await call(`/api/session/${sessionID}/prompt`, { method: "POST", body: JSON.stringify({ text }) })
      expect(sent.status).toBe(200)
      await sent.text()
    }
    const stop = async () => {
      // Core's own interrupt route, which the daemon calls; the engine adds `stopNormalTurn` to it.
      const stopped = await call(`/api/session/${sessionID}/interrupt`, { method: "POST", body: "{}" })
      expect(stopped.ok).toBe(true)
      await stopped.text()
    }
    /** Stop while the parent and its child both work. */
    const stopWhileBothWork = async () => {
      await prompt("PROMPT-1 Start a background child, then keep working yourself.")
      await until(
        () => (background === "shell" || count("child") === 1) && count("parent-working") === 1,
        "the parent and its background work to run",
      )
      await stop()
      await until(idle, "the stopped chat to go idle")
    }
    const releaseShell = () => writeFile(shellRelease, "")
    const post = async (action: "command" | "compact", body: Record<string, unknown>) => {
      const sent = await call(`/api/session/${sessionID}/${action}`, { method: "POST", body: JSON.stringify(body) })
      expect(sent.ok).toBe(true)
      await sent.text()
    }
    const held = () => SubagentHold.isHeld(sessionID as Parameters<typeof SubagentHold.isHeld>[0])
    return {
      completions,
      count,
      held,
      idle,
      post,
      prompt,
      releaseChildren,
      releaseShell,
      script,
      stopWhileBothWork,
      until,
    }
  }

  test("Stop in a chat with Battle off cancels its child without waking the chat", async () => {
    const { count, idle, releaseChildren, stopWhileBothWork } = await chatWithBattleOff()
    await stopWhileBothWork()
    // The child's open request answers now. A child that missed the cancel would ask the model
    // again, and its result would wake the chat.
    releaseChildren()
    await Bun.sleep(1_500)
    expect(count("child")).toBe(1)
    expect(count("parent-woken")).toBe(0)
    expect(await idle()).toBe(true)
  }, 60_000)

  test("the next prompt after Stop delivers the cancelled result and lets a new child wake the chat", async () => {
    const { completions, count, idle, prompt, releaseChildren, script, stopWhileBothWork, until } =
      await chatWithBattleOff()
    await stopWhileBothWork()
    script.parentWorks = false
    await prompt("PROMPT-2 Start another child and end your response.")
    await until(() => count("child") === 2 && count("parent-idle") === 1, "the second child to start")
    // Only a wake can start the chat again once it is idle; a running chat takes the result anyway.
    await until(idle, "the chat to go idle while its child works")
    releaseChildren()
    await until(() => count("parent-woken") === 1, "the second child's result to wake the chat")
    const second = completions.filter((completion) => completion.role === "parent-start")[1]
    // The cancelled child's result, held at Stop, goes out with the next prompt.
    expect(second?.messages).toContain('state=\\"cancelled\\"')
    expect(count("child")).toBe(2)
    // The model can send the stopped child follow-up work, so its hold ends with the chat's.
    const stoppedChild = second?.messages.match(/sessionID: (ses_\w+)/)?.[1]
    expect(stoppedChild).toBeDefined()
    expect(SubagentHold.isHeld(stoppedChild as Parameters<typeof SubagentHold.isHeld>[0])).toBe(false)
  }, 60_000)

  test("a command after Stop lets a child it starts wake the chat", async () => {
    const { count, idle, post, releaseChildren, script, stopWhileBothWork, until } = await chatWithBattleOff()
    await stopWhileBothWork()
    script.parentWorks = false
    await post("command", { name: "again", text: "" })
    await until(() => count("child") === 2 && count("parent-idle") === 1, "the second child to start")
    await until(idle, "the chat to go idle while its child works")
    releaseChildren()
    await until(() => count("parent-woken") === 1, "the second child's result to wake the chat")
  }, 60_000)

  test("a compaction after Stop ends the hold", async () => {
    const { held, post, stopWhileBothWork } = await chatWithBattleOff()
    await stopWhileBothWork()
    expect(held()).toBe(true)
    await post("compact", {})
    expect(held()).toBe(false)
  }, 60_000)

  test("a background command keeps running after Stop and its result waits for the chat's next prompt", async () => {
    const { completions, count, idle, prompt, releaseShell, script, stopWhileBothWork, until } =
      await chatWithBattleOff({ background: "shell" })
    await stopWhileBothWork()
    await releaseShell()
    await Bun.sleep(1_500)
    expect(count("parent-woken")).toBe(0)
    expect(await idle()).toBe(true)
    script.parentWorks = false
    await prompt("PROMPT-2 Start another command and end your response.")
    await until(() => count("parent-start") === 2, "the next prompt to start")
    const next = completions.filter((completion) => completion.role === "parent-start")[1]?.messages
    expect(next).toMatch(shellResult)
    // Stop left the command running, so it ended on its own.
    expect(next).toMatch(/<background-result kind=\\"shell\\"[^>]*state=\\"completed\\"/)
  }, 60_000)
})
