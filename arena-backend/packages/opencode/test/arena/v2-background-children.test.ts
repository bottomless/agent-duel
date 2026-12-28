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

const shellCall = (command: string, background = true) =>
  stream(
    {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: "call_shell",
          type: "function",
          function: { name: "shell", arguments: JSON.stringify({ command, background }) },
        },
      ],
    },
    "tool_calls",
  )

const shellCalls = (commands: readonly string[]) =>
  stream(
    {
      role: "assistant",
      tool_calls: commands.map((command, index) => ({
        index,
        id: `call_shell_${index}`,
        type: "function",
        function: { name: "shell", arguments: JSON.stringify({ command, background: true }) },
      })),
    },
    "tool_calls",
  )

const subagentCall = (id = "call_child") =>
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
              prompt: "Do the slow part.",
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
  const previousLimit = process.env.OPENCODE_ARENA_CHILD_WAIT_LIMIT_MS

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
    if (previousLimit === undefined) delete process.env.OPENCODE_ARENA_CHILD_WAIT_LIMIT_MS
    else process.env.OPENCODE_ARENA_CHILD_WAIT_LIMIT_MS = previousLimit
    if (home) await rm(home, { recursive: true, force: true })
    home = undefined
  })

  /**
   * A battle against a scripted model. A parent starts one background child and ends its response.
   * The child's model request stays open until `releaseChildren`, so the child is working for as
   * long as a test needs it to be. The parent of `answerAtOnce` starts no child.
   * In worker tests the same gate holds the model response after the shell tool returns.
   * `waitLimitMs` shortens the background wait limit, and `holdWoken` leaves a parent's answer to its
   * child's result unfinished. With `commands`, a parent starts those background commands and no child.
   */
  const battle = async (
    options: {
      readonly answerAtOnce?: "a" | "b"
      readonly manual?: "a" | "b" | "neither" | "both"
      readonly waitLimitMs?: number
      readonly holdWoken?: boolean
      readonly commands?: readonly string[]
    } = {},
  ) => {
    if (options.waitLimitMs) process.env.OPENCODE_ARENA_CHILD_WAIT_LIMIT_MS = String(options.waitLimitMs)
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
      // Native root sessions also request a title, which carries no tools.
      if (!body.tools?.length) return text("Battle title")
      const messages = JSON.stringify(body.messages ?? [])
      const side = /generation-\d+-([ab])/.exec(messages)?.[1] ?? "unknown"
      const child = messages.includes("You are a subagent spawned by another session")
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
      if (options.commands) {
        const started = messages.includes("call_shell")
        completions.push({ side, role: started ? "parent-idle" : "parent-start", messages })
        return started ? text("I started the commands and will report.") : shellCalls(options.commands)
      }
      if (side === options.answerAtOnce) return text("answered without a child")
      if (messages.includes("Reply while the child works.") && !childResult.test(messages)) {
        completions.push({ side, role: "parent-reply", messages })
        return text("answered the reply")
      }
      if (childResult.test(messages)) {
        completions.push({ side, role: "parent-woken", messages })
        if (options.holdWoken) {
          await new Promise((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          )
        }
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
        error?: string
        selectable: boolean
        canAcceptFailed: boolean
        backgroundStopped?: true
      }[]
      turn?: {
        id: string
        state: string
        canVote?: boolean
        canTie?: boolean
        canRetry?: boolean
        appliedSide?: string
        voteDiscardedReason?: string
        decisionRevision?: number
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
    /** Both parents ended their response, so a child's result starts a new run instead of joining this one. */
    const parentsIdle = async () => {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const { data } = (await (await call("/api/session/active")).json()) as { data: Record<string, unknown> }
        const sessions = (await snapshot()).runs?.map((run) => run.sessionID) ?? []
        const answered = completions.filter((completion) => completion.role === "parent-idle").length === 2
        if (answered && sessions.length === 2 && sessions.every((id) => !(id in data))) return
        await Bun.sleep(50)
      }
      throw new Error("Timed out waiting for both parents to go idle")
    }
    return { call, completions, directory, exportedMessages, parentsIdle, releaseChildren, running, snapshot, until }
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

  test("both sides reach the background wait limit and the voter can still choose", async () => {
    const { call, completions, exportedMessages, until } = await battle({ waitLimitMs: 2_000 })
    const done = await until((current) => current.turn?.state === "awaiting_vote", "the vote")
    expect(done.turn).toMatchObject({ canVote: true, canTie: true, canRetry: false })
    expect(done.runs?.length).toBe(2)
    for (const run of done.runs ?? []) {
      expect(run).toMatchObject({
        runState: "complete",
        selectable: true,
        backgroundStopped: true,
        canAcceptFailed: false,
      })
      expect(run.error).toBeUndefined()
      expect(occurrences(await exportedMessages(run.sessionID), 'state=\\"cancelled\\"')).toBe(1)
    }
    // The cancelled children wake no parent, so nothing more is paid for after the limit.
    expect(completions.filter((completion) => completion.role === "parent-woken")).toEqual([])

    const voted = await call(`/arena/turns/${done.turn?.id}/vote`, {
      method: "POST",
      body: JSON.stringify({ vote: "b" }),
    })
    expect(voted.status).toBe(200)
    await voted.text()
    const resolved = await until((current) => current.turn?.state === "complete", "the vote to complete")
    expect(resolved.turn?.appliedSide).toBe("b")
    // A vote against a failed side carries `contestant_failed` and does not count; this one counts.
    expect(resolved.turn?.voteDiscardedReason).toBeUndefined()
  }, 60_000)

  test.skipIf(process.platform === "win32")(
    "the background wait limit stops commands before the save and keeps servers",
    async () => {
      const { call, completions, directory, until } = await battle({
        waitLimitMs: 3_000,
        commands: [
          "echo $$ > command-pid; while true; do echo tick >> ticks.txt; sleep 0.1; done",
          `echo $$ > server-pid; exec '${process.execPath}' -e 'Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })'`,
        ],
      })
      const pids: number[] = []
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }
      try {
        const limited = await until((current) => current.turn?.state === "awaiting_vote", "the vote")
        const roots = [
          ...new Bun.Glob("workspace-*/.agent-duel/worktrees/*/generation-1-*/command-pid").scanSync({
            cwd: home!,
            absolute: true,
          }),
        ]
          .map((file) => path.dirname(file))
          .sort()
        expect(roots.map((root) => path.basename(root))).toEqual(["generation-1-a", "generation-1-b"])
        const pid = (root: string, name: string) => Number(readFileSync(path.join(root, name), "utf8"))
        pids.push(...roots.flatMap((root) => [pid(root, "command-pid"), pid(root, "server-pid")]))
        expect(limited.runs?.map((run) => [run.runState, run.backgroundStopped])).toEqual([
          ["complete", true],
          ["complete", true],
        ])
        // The voter previews the server, and nothing changes the worktree under it any more.
        expect(pids.map(alive)).toEqual([false, true, false, true])
        const ticks = (root: string) => readFileSync(path.join(root, "ticks.txt"), "utf8")
        const saved = roots.map(ticks)
        await Bun.sleep(500)
        expect(roots.map(ticks)).toEqual(saved)

        const replied = await call(`/arena/turns/${limited.turn?.id}/reply`, {
          method: "POST",
          body: JSON.stringify({ prompt: "Go on without the command.", target: "b" }),
        })
        expect(replied.status).toBe(200)
        await replied.text()
        const reply = () => completions.find((item) => item.messages.includes("Go on without the command."))
        const answered = await until((current) => !!reply() && current.turn?.state === "awaiting_vote", "the reply's answer")
        // The model reads that its command was cancelled, and nothing about the server.
        expect(occurrences(reply()!.messages, '<background-result kind=\\"shell\\"')).toBe(1)
        expect(reply()!.messages).toContain('state=\\"cancelled\\"')

        const voted = await call(`/arena/turns/${limited.turn?.id}/vote`, {
          method: "POST",
          body: JSON.stringify({
            vote: "b",
            context: { revision: answered.turn?.decisionRevision ?? 0, early: false },
          }),
        })
        expect(voted.status).toBe(200)
        await voted.text()
        await until((current) => current.turn?.state === "complete", "the vote to complete")
        expect(readFileSync(path.join(directory, "ticks.txt"), "utf8")).toBe(saved[1]!)
      } finally {
        for (const pid of pids) if (alive(pid)) process.kill(pid)
      }
    },
    60_000,
  )

  test("a reply continues a side the background wait limit stopped", async () => {
    const { call, completions, until } = await battle({ answerAtOnce: "a", waitLimitMs: 2_000 })
    const limited = await until((current) => current.turn?.state === "awaiting_vote", "the vote")
    expect(limited.runs?.map((run) => [run.side, run.runState, run.backgroundStopped])).toEqual([
      ["a", "complete", undefined],
      ["b", "complete", true],
    ])
    const replied = await call(`/arena/turns/${limited.turn?.id}/reply`, {
      method: "POST",
      body: JSON.stringify({ prompt: "Go on without the child.", target: "b" }),
    })
    expect(replied.status).toBe(200)
    await replied.text()
    const done = await until(
      (current) =>
        current.turn?.state === "awaiting_vote" &&
        completions.some((completion) => completion.role === "parent-woken"),
      "the reply's answer",
    )
    const continued = done.runs?.find((run) => run.side === "b")
    expect(continued).toMatchObject({ runState: "complete", selectable: true })
    expect(continued?.backgroundStopped).toBeUndefined()
    // The model reads that its child was cancelled.
    const woken = completions.find((completion) => completion.role === "parent-woken")
    expect(woken?.messages).toContain('state=\\"cancelled\\"')
  }, 60_000)

  test("the background wait limit keeps the work of a main agent it cuts off mid-answer", async () => {
    const { completions, parentsIdle, releaseChildren, running, until } = await battle({
      waitLimitMs: 6_000,
      holdWoken: true,
    })
    await until(() => running() === 2, "both children to start")
    // A result that arrives before its parent ends joins the first run, and the wait never starts.
    await parentsIdle()
    releaseChildren()
    await until(
      () => completions.filter((completion) => completion.role === "parent-woken").length === 2,
      "both parents to work on their child's result",
    )
    const done = await until((current) => current.turn?.state === "awaiting_vote", "the vote")
    expect(done.turn).toMatchObject({ canVote: true, canTie: true })
    for (const run of done.runs ?? []) {
      expect(run).toMatchObject({ runState: "complete", selectable: true, backgroundStopped: true })
      expect(run.error).toBeUndefined()
    }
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
