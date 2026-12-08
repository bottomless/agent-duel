import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { $ } from "bun"

// #296: a steer sent while the side's question is open. Core promotes a steer only at a step
// boundary, and the open question blocks inside the question tool, so the steer waits for the user
// to answer (then rides the next model request) or to dismiss (then the side answers it). A dismiss
// used to file the steer unanswered and end the side.
describe("a steer sent while a contestant's question is open (#296)", () => {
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

  const sse = (chunks: readonly unknown[]) =>
    new Response(
      chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join(""),
      {
        headers: { "content-type": "text/event-stream" },
      },
    )
  const text = (content: string) =>
    sse([{ id: "r", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] }, "[DONE]"])
  const askQuestion = () =>
    sse([
      { id: "q", choices: [{ index: 0, delta: { role: "assistant" } }] },
      {
        id: "q",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-question",
                  type: "function",
                  function: {
                    name: "question",
                    arguments: JSON.stringify({
                      questions: [
                        {
                          question: "Which stack should I use?",
                          header: "Stack",
                          options: [{ label: "React", description: "Use React." }],
                        },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
      },
      { id: "q", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      "[DONE]",
    ])

  test("holds the steer until the question is answered or dismissed, then answers it", async () => {
    const [{ Server }, credentials] = await Promise.all([import("@/server/server"), import("@/arena/credentials")])
    home = await mkdtemp(path.join(os.tmpdir(), "agent-duel-steer-question-home-"))
    const directory = await mkdtemp(path.join(home, "workspace-"))
    await $`git init`.cwd(directory).quiet()
    await $`git config user.email test@example.com`.cwd(directory).quiet()
    await $`git config user.name test`.cwd(directory).quiet()
    await writeFile(path.join(directory, "README.md"), "arena\n")
    await writeFile(path.join(directory, "opencode.json"), "{}\n")
    await $`git add README.md opencode.json`.cwd(directory).quiet()
    await $`git commit -m initial`.cwd(directory).quiet()

    const steerText = "Actually, just use plain HTML."
    // Model requests that carried the steer.
    const steeredCalls: string[] = []
    originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
      if (url.origin === "https://control.test") {
        const request = new Request(input, init)
        if (url.pathname === "/api/research") {
          const batch = (await request.json()) as { records: unknown[] }
          return Response.json({ received: batch.records.length, stored: batch.records.length })
        }
        if (url.pathname === "/api/arena/assignments") {
          const body = (await request.json()) as { action: string; kind: string; decision?: string }
          if (body.action === "create")
            return Response.json({
              assignments: body.kind === "battle" ? [{ assignmentID: "a-1" }, { assignmentID: "b-1" }] : [],
            })
          return Response.json({
            decision: body.decision,
            assignments: [
              { assignmentID: "a-1", model: "model-a" },
              { assignmentID: "b-1", model: "model-b" },
            ],
          })
        }
        if (url.pathname === "/api/arena/comparison")
          return Response.json({ provider: "test", choices: [{ message: { content: "comparison" } }] })
        if (url.pathname === "/api/openrouter/api/v1/chat/completions") {
          const body = (await request.json()) as { messages?: readonly unknown[]; tools?: readonly unknown[] }
          const messages = JSON.stringify(body.messages ?? [])
          if (!body.tools?.length) return text("Steer question title")
          if (messages.includes(steerText)) {
            steeredCalls.push(messages)
            return text("Steered reply.")
          }
          if (messages.includes('"role":"tool"')) return text("Answered reply.")
          return askQuestion()
        }
      }
      return originalFetch!(input, init)
    }) as typeof globalThis.fetch
    const controlToken = "steer-question-token"
    credentials.setArenaCredentials({
      mode: "hosted",
      token: "test-token",
      controlPlaneUrl: "https://control.test",
      researchAccountID: "test-account",
      researchPartition: "test-partition",
      controlTokenHash: credentials.hashArenaControlToken(controlToken),
    })
    process.env.PASEO_HOME = home
    process.env.OPENCODE_ARENA = "1"
    const app = Server.Default().app
    const request = (route: string, init?: RequestInit) =>
      app.request(route, {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-paseo-control-token": controlToken,
          "x-opencode-directory": directory,
          ...(init?.headers ?? {}),
        },
      })

    const created = await request("/api/session", {
      method: "POST",
      body: JSON.stringify({ location: { directory }, model: { providerID: "arena", id: "medium" } }),
    })
    expect(created.status).toBe(200)
    const source = (await created.json()).data as { id: string }
    const attached = await request(`/arena/sessions/${source.id}`)
    if (!attached.ok) throw new Error(await attached.text())
    const chat = ((await attached.json()) as { chat: { id: string } }).chat
    const started = await request(`/arena/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ prompt: "Ask me which stack to use before you start." }),
    })
    expect(started.status).toBe(200)
    await started.text()

    type Run = {
      id: string
      side: "a" | "b"
      sessionID: string
      runState: string
      questions?: readonly { id: string }[]
    }
    type Snapshot = { turn?: { id: string; state: string }; runs?: readonly Run[] }
    const snapshot = async () => (await (await request(`/arena/sessions/${source.id}`)).json()) as Snapshot
    const side = (current: Snapshot, which: "a" | "b") => current.runs?.find((run) => run.side === which)
    const deadline = Date.now() + 30_000
    let current = await snapshot()
    while (Date.now() < deadline && (current.runs ?? []).filter((run) => run.questions?.length).length < 2) {
      await Bun.sleep(50)
      current = await snapshot()
    }
    const turnID = current.turn?.id
    const a = side(current, "a")
    const b = side(current, "b")
    if (!turnID || !a?.questions?.[0] || !b?.questions?.[0]) throw new Error("Both sides did not ask their question")

    // The composer lets the user steer both sides while each waits on its question.
    const replied = await request(`/arena/turns/${turnID}/reply`, {
      method: "POST",
      body: JSON.stringify({ prompt: steerText, target: "both" }),
    })
    expect(replied.status).toBe(200)
    await replied.text()

    // Nothing else is running, yet the steer is held: no model request carries it.
    await Bun.sleep(1_500)
    current = await snapshot()
    expect(steeredCalls).toEqual([])
    expect(side(current, "a")).toMatchObject({ runState: "pending", questions: [{ id: a.questions[0].id }] })
    expect(side(current, "b")).toMatchObject({ runState: "pending", questions: [{ id: b.questions[0].id }] })

    // Answering A's question ends the tool call; the next model request carries the answer and the steer.
    const answered = await request(
      `/arena/runs/${encodeURIComponent(a.id)}/questions/${encodeURIComponent(a.questions[0].id)}/reply`,
      { method: "POST", body: JSON.stringify({ answers: [["React"]] }) },
    )
    expect(answered.status).toBe(200)
    await answered.text()
    // Dismissing B's question ends B's prompt, and B goes on to answer the waiting steer.
    const dismissed = await request(
      `/arena/runs/${encodeURIComponent(b.id)}/questions/${encodeURIComponent(b.questions[0].id)}/reject`,
      { method: "POST" },
    )
    expect(dismissed.status).toBe(200)
    await dismissed.text()

    while (Date.now() < deadline && (current.runs ?? []).some((run) => run.runState === "pending")) {
      await Bun.sleep(100)
      current = await snapshot()
    }
    await Bun.sleep(500)
    expect(steeredCalls).toHaveLength(2)
    expect(steeredCalls.filter((call) => call.includes("User has answered your questions"))).toHaveLength(1)
    expect(side(current, "a")?.runState).toBe("complete")
    expect(side(current, "b")?.runState).toBe("complete")
    const exportedA = await request(`/api/experimental/session/${a.sessionID}/export`)
    expect(exportedA.status).toBe(200)
    const historyA = await exportedA.text()
    expect(historyA).toContain(steerText)
    expect(historyA).toContain("Steered reply.")
    const exportedB = await request(`/api/experimental/session/${b.sessionID}/export`)
    expect(exportedB.status).toBe(200)
    const historyB = await exportedB.text()
    expect(historyB).toContain(steerText)
    expect(historyB).toContain("Steered reply.")
  }, 45_000)
})
