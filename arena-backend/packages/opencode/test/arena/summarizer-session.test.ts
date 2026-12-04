import { $ } from "bun"
import { expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { createRoutes } from "@opencode/server/routes"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { connectLocalStore } from "@/arena/local-store"
import { setStoreForTest } from "@/arena/runtime"
import { SessionRuntime, Session, SessionPrompt, CurrentDirectory } from "@/arena/session-runtime"
import { createSummarizerPlugin, model } from "@/arena/summarizer/plugin"
import { createSummarizer } from "@/arena/summarizer/service"
import { conversationID, systemPrompt } from "@/arena/summarizer/evidence"
import type { ArtifactDocument, ChatDocument, TurnDocument, RunDocument, ComparisonDocument } from "@/arena/records"
import type { ConversationDocument } from "@/arena/summarizer/schema"
import { projectResearchMutation } from "@agent-duel/arena-service/research-protocol"

function streamed(delta: object, finish: string) {
  const chunks = [
    { id: "summary-test", choices: [{ index: 0, delta, finish_reason: null }] },
    {
      id: "summary-test",
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    },
  ]
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

test("native summary chat reads both results and timelines, replays history, persists analysis records and recovers from failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "summary-native-"))
  const evidence = join(root, "evidence")
  await mkdir(join(evidence, "a"), { recursive: true })
  await mkdir(join(evidence, "b"))
  await writeFile(join(evidence, "a/result.txt"), "A rejects empty input")
  await writeFile(join(evidence, "b/result.txt"), "B returns an empty array")
  await writeFile(join(evidence, "timeline-b.json"), '[{"text":"B ran the empty input test"}]')
  await writeFile(join(root, "outside.txt"), "OUTSIDE_SECRET")
  const research: string[] = []
  const store = await connectLocalStore({
    directory: join(root, "arena"),
    onMutation: (mutation) => {
      const record = projectResearchMutation(mutation)
      if (record) research.push(record.collection)
    },
  })
  setStoreForTest(store)
  let scope = Scope.makeUnsafe()
  const requests: Record<string, unknown>[] = []
  let failure = false
  let stall = false
  let waiting = false
  let aborted = false
  const extension = Layer.mergeAll(
    SessionRuntime.runtimeLayer,
    Layer.effectDiscard(
      Effect.gen(function* () {
        const sdk = yield* SdkPlugins.Service
        yield* sdk.register(
          createSummarizerPlugin({
            fetch: async (input, init) => {
              const request = new Request(input, init)
              const body = await request.json()
              requests.push(body)
              if (stall)
                return new Promise<Response>((_resolve, reject) => {
                  waiting = true
                  request.signal.addEventListener(
                    "abort",
                    () => {
                      aborted = true
                      reject(request.signal.reason)
                    },
                    { once: true },
                  )
                })
              if (failure) return Response.json({ error: { message: "Insufficient credits" } }, { status: 402 })
              if (requests.length === 1)
                return streamed(
                  {
                    tool_calls: ["a/result.txt", "b/result.txt", "timeline-b.json", "../outside.txt"].map(
                      (path, index) => ({
                        index,
                        id: `call_${index}`,
                        type: "function",
                        function: { name: "read", arguments: JSON.stringify({ path }) },
                      }),
                    ),
                  },
                  "tool_calls",
                )
              return streamed({ content: "B handles empty input; its timeline records the test." }, "stop")
            },
          }),
        )
      }),
    ),
  )
  try {
    const boot = () =>
      Effect.runPromise(
        Layer.buildWithScope(
          createRoutes(
            {
              app: { version: "test" },
              database: { path: join(root, "core.sqlite") },
              fs: { filewatcher: false },
              models: { fetch: false },
            },
            () => [],
            [],
            extension,
          ).pipe(Layer.provide(HttpServer.layerServices)),
          scope,
        ),
      )
    let context = await boot()
    const sessions = Context.get(context, Session)
    const prompts = Context.get(context, SessionPrompt)
    const inDirectory = <A, E>(directory: string, effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.provideService(CurrentDirectory, Location.Ref.make({ directory: AbsolutePath.make(directory) })),
        Effect.provide(context),
      )
    const native = await Effect.runPromise(
      inDirectory(
        evidence,
        sessions.create({
          title: "Summary conversation",
          model,
          agent: "build",
          location: { directory: evidence },
          permissions: [
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "allow" },
          ],
        }),
      ),
    )
    const now = new Date()
    const comparison: ComparisonDocument = {
      _id: "comparison",
      turnID: "turn",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base",
      aTree: "a",
      bTree: "b",
      artifactIDs: [],
      utilityInputManifest: [],
      truncated: false,
      omittedArtifacts: [],
      promptVersion: "comparison-v12",
      model: "utility",
      provider: "utility",
      state: "complete",
      output: "A and B changed empty input handling.",
      createdAt: now,
      updatedAt: now,
    }
    await store.saveComparison(comparison)
    await store.db
      .collection<Pick<TurnDocument, "_id" | "chatID" | "frozenBaseSHA" | "createdAt">>("turns")
      .insertOne({ _id: "turn", chatID: "chat", frozenBaseSHA: "base", createdAt: now })
    for (const side of ["a", "b"] as const)
      await store.db
        .collection<Pick<RunDocument, "_id" | "turnID" | "side" | "runState" | "finalCommit">>("runs")
        .insertOne({ _id: `run-${side}`, turnID: "turn", side, runState: "complete", finalCommit: side })
    const saved: ConversationDocument = {
      _id: conversationID(comparison),
      chatID: "chat",
      turnID: "turn",
      sessionID: native.id,
      comparisonID: comparison._id,
      comparisonCreatedAt: now,
      runIDs: { a: "run-a", b: "run-b" },
      commits: { base: "base", a: "a", b: "b" },
      promptVersion: "summary-chat-v1",
      engineVersion: "2.0.32",
      access: "read_only",
      directory: evidence,
      system: systemPrompt(evidence),
      request: "Summarize the empty input fixes",
      summary: comparison.output!,
      state: "idle",
      error: null,
      submissions: [],
      createdAt: now,
      updatedAt: now,
    }
    await store.summaryConversations.insertOne(saved)
    let chat = createSummarizer({
      store: Effect.succeed(store),
      sessions,
      prompts,
      scope,
      inDirectory,
      timeline: () => Effect.succeed("[]"),
    })
    const wait = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (;;) {
            const value = yield* chat.get("turn")
            if (value?.state !== "running") return value
            yield* Effect.sleep("10 millis")
          }
        }).pipe(Effect.timeout("20 seconds")),
      )
    await Effect.runPromise(
      chat.send("turn", "Inspect both files and the timeline. Does B handle empty input?", "send-1"),
    )
    const completed = await wait()
    expect(completed?.state).toBe("idle")
    const displayedTools = completed?.messages.flatMap((message) =>
      message.parts.filter((part) => part.type === "tool"),
    )
    expect(displayedTools?.[0]?.input).toEqual({ path: "a/result.txt" })
    expect(displayedTools?.[0]?.output).toContain("A rejects empty input")
    expect(displayedTools?.[3]?.error).toBeString()
    expect(completed?.messages.every((message) => message.createdAt > 0)).toBe(true)
    expect(
      completed?.messages
        .flatMap((message) => message.parts.filter((part) => part.type === "tool"))
        .map((tool) => tool.status),
    ).toEqual(["completed", "completed", "completed", "error"])
    expect(completed?.messages.at(-1)?.parts).toEqual([
      { type: "text", text: "B handles empty input; its timeline records the test." },
    ])
    expect(JSON.stringify(requests[1])).not.toContain("OUTSIDE_SECRET")
    expect(JSON.stringify(requests[1])).toContain("A rejects empty input")
    expect(JSON.stringify(requests[1])).toContain("B returns an empty array")
    expect(JSON.stringify(requests[1])).toContain("B ran the empty input test")
    expect(requests[0].tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ function: expect.objectContaining({ name: "read" }) })]),
    )
    const first = JSON.stringify(requests[0])
    expect(first).toContain("abbreviated report input, not the limit of your evidence")
    expect(first).toContain("actual tool commands and outputs in both timelines")
    expect(requests[0].max_tokens).toBe(16384)
    expect(first.indexOf("Summarize the empty input fixes")).toBeLessThan(first.indexOf(saved.summary))
    expect(first.indexOf(saved.summary)).toBeLessThan(first.indexOf("Inspect both files"))
    expect(first).not.toContain('"name":"edit"')
    expect(first).not.toContain('"name":"shell"')
    await Effect.runPromise(chat.send("turn", "duplicate", "send-1"))
    expect(requests).toHaveLength(2)
    failure = true
    await Effect.runPromise(chat.send("turn", "Explain the consequence", "send-2"))
    expect((await wait())?.state).toBe("failed")
    failure = false
    await Effect.runPromise(chat.send("turn", "Try again", "send-3"))
    expect((await wait())?.state).toBe("idle")
    expect(JSON.stringify(requests.at(-1))).toContain("Explain the consequence")
    expect(research).toContain("summaryConversations")
    expect(research).toContain("summaryMessages")
    expect(await readFile(join(evidence, "b/result.txt"), "utf8")).toBe("B returns an empty array")
    stall = true
    await Effect.runPromise(chat.send("turn", "Keep investigating", "send-4"))
    await Effect.runPromise(
      Effect.gen(function* () {
        while (!waiting) yield* Effect.sleep("10 millis")
      }).pipe(Effect.timeout("10 seconds")),
    )
    expect((await Effect.runPromise(chat.stop("turn")))?.state).toBe("idle")
    expect(aborted).toBe(true)
    stall = false
    await Effect.runPromise(Scope.close(scope, Exit.void))
    scope = Scope.makeUnsafe()
    const restarted = await boot()
    context = restarted
    chat = createSummarizer({
      store: Effect.succeed(store),
      sessions: Context.get(restarted, Session),
      prompts: Context.get(restarted, SessionPrompt),
      scope,
      inDirectory,
      timeline: () => Effect.succeed("[]"),
    })
    expect(
      (await Effect.runPromise(chat.get("turn")))?.messages.some((message) =>
        message.parts.some((part) => part.type === "text" && part.text.includes("Try again")),
      ),
    ).toBe(true)
    await Effect.runPromise(chat.send("turn", "Continue after restart", "send-5"))
    expect((await wait())?.state).toBe("idle")
    expect(JSON.stringify(requests.at(-1))).toContain("Inspect both files")
    const reopened = await connectLocalStore({ directory: join(root, "arena") })
    expect((await reopened.summaryConversations.findOne({ _id: saved._id }))?.submissions).toEqual([
      "send-1",
      "send-2",
      "send-3",
      "send-4",
      "send-5",
    ])
    expect(
      (await reopened.summaryMessages.find({ conversationID: saved._id }).toArray()).some(
        (entry) => entry.message.type === "assistant",
      ),
    ).toBe(true)
    await reopened.close()
    // First use creates the native session and freezes evidence, with the original request.
    const repository = join(root, "repository")
    await mkdir(repository)
    await $`git init`.cwd(repository).quiet()
    await $`git config user.email test@example.com`.cwd(repository).quiet()
    await $`git config user.name test`.cwd(repository).quiet()
    await writeFile(join(repository, "result.txt"), "A")
    await $`git add result.txt`.cwd(repository).quiet()
    await $`git commit -m A`.cwd(repository).quiet()
    const a = (await $`git rev-parse HEAD`.cwd(repository).text()).trim()
    await writeFile(join(repository, "result.txt"), "B")
    await $`git commit -am B`.cwd(repository).quiet()
    const b = (await $`git rev-parse HEAD`.cwd(repository).text()).trim()
    await store.db
      .collection<Pick<ChatDocument, "_id" | "repository">>("chats")
      .insertOne({ _id: "cold-chat", repository: { root: repository, projectID: "project" } })
    await store.db
      .collection<Pick<TurnDocument, "_id" | "chatID" | "userPrompt" | "frozenBaseSHA" | "createdAt">>("turns")
      .insertOne({
        _id: "cold-turn",
        chatID: "cold-chat",
        userPrompt: "Fix empty input",
        frozenBaseSHA: a,
        createdAt: now,
      })
    for (const side of ["a", "b"] as const)
      await store.db
        .collection<Pick<RunDocument, "_id" | "turnID" | "side" | "runState" | "finalCommit">>("runs")
        .insertOne({
          _id: `cold-${side}`,
          turnID: "cold-turn",
          side,
          runState: "complete",
          finalCommit: side === "a" ? a : b,
        })
    await store.db.collection<Pick<ArtifactDocument, "_id" | "data">>("artifacts").insertOne({
      _id: "original-request",
      data: Buffer.from(
        JSON.stringify({ messages: [{ role: "user", content: "Original full summary request with evidence" }] }),
      ),
    })
    await store.saveComparison({
      ...comparison,
      _id: "cold-comparison",
      turnID: "cold-turn",
      baseCommit: a,
      aCommit: a,
      bCommit: b,
      requestArtifactID: "original-request",
    })
    expect(await Effect.runPromise(chat.get("cold-turn"))).toBeNull()
    const cold = await Effect.runPromise(chat.send("cold-turn", "Explain this summary", "cold-send"))
    const document = await store.summaryConversations.findOne({ _id: cold.id })
    if (!document) throw new Error("Conversation was not persisted")
    expect(document).toMatchObject({
      chatID: "cold-chat",
      turnID: "cold-turn",
      runIDs: { a: "cold-a", b: "cold-b" },
      commits: { base: a, a, b },
      access: "read_only",
      request: "Original full summary request with evidence",
      summary: comparison.output,
    })
    expect(await readFile(join(document.directory, "a/result.txt"), "utf8")).toBe("A")
    expect(await readFile(join(document.directory, "b/result.txt"), "utf8")).toBe("B")
    expect(await readFile(join(document.directory, "timeline-b.json"), "utf8")).toBe("[]")
    await Effect.runPromise(
      Effect.gen(function* () {
        while ((yield* chat.get("cold-turn"))?.state === "running") yield* Effect.sleep("10 millis")
      }).pipe(Effect.timeout("10 seconds")),
    )
    expect(JSON.stringify(requests.at(-1))).toContain("Original full summary request with evidence")
    // Existing identical battles have no generated report or request artifact.
    await store.runs.updateOne({ _id: "cold-b" }, { $set: { finalCommit: a } })
    await store.comparisons.replaceOne(
      { _id: "cold-comparison" },
      {
        ...comparison,
        _id: "cold-comparison",
        turnID: "cold-turn",
        baseCommit: a,
        aCommit: a,
        bCommit: a,
        aTree: "same-tree",
        bTree: "same-tree",
        output: undefined,
      },
    )
    expect(await Effect.runPromise(chat.get("cold-turn"))).toBeNull()
    const identical = await Effect.runPromise(
      chat.send("cold-turn", "How did their approaches differ?", "identical-send"),
    )
    const identicalDocument = await store.summaryConversations.findOne({ _id: identical.id })
    expect(identicalDocument?.summary).toContain("Both agents produced identical file results.")
    expect(identicalDocument?.request).toContain("Fix empty input")
    expect(identical.id).not.toBe(cold.id)
    await Effect.runPromise(
      Effect.gen(function* () {
        while ((yield* chat.get("cold-turn"))?.state === "running") yield* Effect.sleep("10 millis")
      }).pipe(Effect.timeout("10 seconds")),
    )
    expect((await Effect.runPromise(chat.get("cold-turn")))?.state).toBe("idle")
    expect(JSON.stringify(requests.at(-1))).toContain("Both agents produced identical file results.")
    expect(JSON.stringify(requests.at(-1))).toContain("How did their approaches differ?")
    // Stopping a battle can leave no comparison at all and no final snapshot for a side.
    await store.comparisons.deleteOne({ _id: "cold-comparison" })
    await store.runs.updateOne({ _id: "cold-b" }, { $set: { runState: "error" }, $unset: { finalCommit: "" } })
    const stopped = await Effect.runPromise(
      chat.send("cold-turn", "What happened before the battle stopped?", "stopped-send"),
    )
    const stoppedDocument = await store.summaryConversations.findOne({ _id: stopped.id })
    expect(stoppedDocument?.comparisonID).toBeUndefined()
    expect(stoppedDocument?.summary).toContain("No generated difference summary")
    expect(stoppedDocument?.system).toContain("Agent B status at capture: error.")
    expect(stoppedDocument?.system).toContain("starting tree, not its unfinished edits")
    await Effect.runPromise(
      Effect.gen(function* () {
        while ((yield* chat.get("cold-turn"))?.state === "running") yield* Effect.sleep("10 millis")
      }).pipe(Effect.timeout("10 seconds")),
    )
    expect((await Effect.runPromise(chat.get("cold-turn")))?.state).toBe("idle")
    await store.runs.updateOne({ _id: "cold-b" }, { $set: { runState: "pending" } })
    await expect(Effect.runPromise(chat.send("cold-turn", "Too early", "pending-send"))).rejects.toThrow(
      "Chat will be ready once both agents finish or stop",
    )
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    setStoreForTest(undefined)
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 60000)
