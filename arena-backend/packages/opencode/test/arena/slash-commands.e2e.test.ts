import { afterAll, beforeAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { $ } from "bun"
import { splitMessage } from "@/arena/session-runtime/message-attachments"

type Completion = {
  /** Whose request it is, from the assignment's ID; "s" for a Battle off session. */
  readonly side: string
  readonly model: string
  readonly messages: readonly { readonly role: string; readonly content: unknown }[]
  readonly tools: boolean
  /** The goal reviewer's question, rather than a step of the contestant. */
  readonly review: boolean
  readonly compaction: boolean
}
type Snapshot = {
  readonly chat: { readonly id: string; readonly canonicalSessionID: string; readonly activeTurnID?: string }
  readonly turn?: {
    readonly id: string
    readonly state: string
    readonly prompt: string
    readonly decisionRevision?: number
  }
  readonly history: readonly unknown[]
  readonly runs?: readonly {
    readonly id: string
    readonly side: "a" | "b"
    readonly sessionID: string
    readonly runState: string
    readonly selectable: boolean
    readonly worktree: string
  }[]
}

const CONTROL_TOKEN = "slash-command-token"
const previous = {
  arena: process.env.OPENCODE_ARENA,
  home: process.env.PASEO_HOME,
  database: process.env.OPENCODE_DB,
}
const originalFetch = globalThis.fetch
let home: string
let request: (route: string, init?: { method?: string; body?: unknown; directory?: string }) => Promise<Response>

let completions: Completion[] = []
let draws: string[] = []
let judged: string[] = []
let respond: (completion: Completion) => string | Response | Promise<string | Response> = () => "Done."

beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-duel-slash-")))
  // A file, so a test can read the goal the engine stored.
  process.env.OPENCODE_DB = path.join(home, "engine.db")
  const [{ Server }, credentials] = await Promise.all([import("@/server/server"), import("@/arena/credentials")])
  let drawn = 0
  globalThis.fetch = (async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    if (url.origin !== "https://control.test") return originalFetch(input, init)
    const sent = new Request(input, init)
    if (url.pathname === "/api/research") {
      const batch = (await sent.json()) as { records: unknown[] }
      return Response.json({ received: batch.records.length, stored: batch.records.length })
    }
    if (url.pathname === "/api/arena/assignments") {
      const body = (await sent.json()) as { action: string; kind: string; scopeID: string; decision?: string }
      if (body.action === "check_follow_up") return Response.json({ assignments: [] })
      if (body.action === "create") {
        draws.push(body.kind)
        drawn++
        return Response.json({
          assignments: (body.kind === "battle" ? ["a", "b"] : ["s"]).map((side) => ({
            assignmentID: `${side}-${drawn}`,
          })),
          decided: false,
        })
      }
      return Response.json({
        decision: body.decision,
        assignments: [
          { assignmentID: `a-${drawn}`, model: "model-a" },
          { assignmentID: `b-${drawn}`, model: "model-b" },
        ],
      })
    }
    if (url.pathname === "/api/arena/comparison") {
      judged.push(await sent.text())
      return Response.json({ provider: "test", choices: [{ message: { content: "comparison" } }] })
    }
    if (url.pathname === "/api/openrouter/api/v1/chat/completions") {
      const body = (await sent.json()) as { model: string; messages: Completion["messages"]; tools?: unknown[] }
      const completion: Completion = {
        side: sent.headers.get("x-arena-assignment-id")?.slice(0, 1) ?? "",
        model: body.model,
        messages: body.messages,
        tools: Boolean(body.tools?.length),
        compaction: JSON.stringify(body.messages.at(-1)).includes("You MUST use this format"),
        review: JSON.stringify(body.messages.at(-1)).includes("You are now the reviewer"),
      }
      completions.push(completion)
      const answer = await respond(completion)
      if (answer instanceof Response) return answer
      const content = JSON.stringify(answer)
      return new Response(
        `data: {"id":"r","choices":[{"index":0,"delta":{"role":"assistant","content":${content}},"finish_reason":"stop"}]}\n\ndata: [DONE]\n`,
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch
  credentials.setArenaCredentials({
    mode: "hosted",
    token: "test-token",
    controlPlaneUrl: "https://control.test",
    researchAccountID: "test-account",
    researchPartition: "test-partition",
    controlTokenHash: credentials.hashArenaControlToken(CONTROL_TOKEN),
  })
  process.env.PASEO_HOME = home
  process.env.OPENCODE_ARENA = "1"
  const app = Server.Default().app
  request = async (route, init = {}) =>
    app.request(route, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        "content-type": "application/json",
        "x-paseo-control-token": CONTROL_TOKEN,
        ...(init.directory ? { "x-opencode-directory": init.directory } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
})

afterAll(async () => {
  globalThis.fetch = originalFetch
  const [{ ArenaRuntime }, credentials] = await Promise.all([import("@/arena/runtime"), import("@/arena/credentials")])
  await ArenaRuntime.closeStore()
  credentials.setArenaCredentials(undefined)
  for (const [name, value] of [
    ["OPENCODE_ARENA", previous.arena],
    ["PASEO_HOME", previous.home],
    ["OPENCODE_DB", previous.database],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await rm(home, { recursive: true, force: true })
})

/** A chat on a new project, with the requests of earlier tests forgotten. */
async function chat(config: unknown = {}) {
  completions = []
  draws = []
  judged = []
  respond = () => "Done."
  const directory = await mkdtemp(path.join(home, "workspace-"))
  await writeFile(path.join(directory, "README.md"), "arena\n")
  await writeFile(path.join(directory, "opencode.json"), JSON.stringify(config))
  await $`git init -q && git add . && git -c user.email=test@example.com -c user.name=test commit -qm initial`
    .cwd(directory)
    .quiet()
  const send = (route: string, body?: unknown, method?: string) => request(route, { body, method, directory })
  const created = await send("/api/session", { location: { directory }, model: { providerID: "arena", id: "medium" } })
  const sessionID = ((await created.json()) as { data: { id: string } }).data.id
  const snapshot = async () => (await (await send(`/arena/sessions/${sessionID}`)).json()) as Snapshot
  const chatID = (await snapshot()).chat.id
  const until = async (done: (current: Snapshot) => boolean | Promise<boolean>, what: string) => {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const current = await snapshot()
      if (await done(current)) return current
      await Bun.sleep(50)
    }
    throw new Error(`Timed out: ${what}; turn is ${(await snapshot()).turn?.state}`)
  }
  return {
    directory,
    sessionID,
    send,
    snapshot,
    until,
    start: (prompt: string) => send(`/arena/chats/${chatID}/turns`, { prompt }),
    reply: async (prompt: string, target = "both") =>
      send(`/arena/turns/${(await snapshot()).turn!.id}/reply`, { prompt, target }),
    voted: () => until((current) => current.turn?.state === "awaiting_vote", "the battle waits for a vote"),
    vote: async () => {
      const { turn } = await snapshot()
      const response = await send(`/arena/turns/${turn!.id}/vote`, {
        vote: "a",
        context: { revision: turn!.decisionRevision ?? 0, early: turn!.state === "running" },
      })
      expect(response.status).toBe(200)
      return until((current) => !current.chat.activeTurnID, "the winner is applied")
    },
    history: async (id: string) => {
      const response = await send(`/api/experimental/session/${id}/export`)
      const body = (await response.json()) as {
        data: { messages: { type: string; text?: string; metadata?: Record<string, unknown>; status?: string }[] }
      }
      return body.data.messages
    },
  }
}

async function failure(response: Response) {
  expect(response.ok).toBe(false)
  return (await response.json()) as { data?: { message: string }; message?: string } as {
    data: { message: string }
  }
}

const textOf = (completion: Completion) => JSON.stringify(completion.messages)

/** The goal the plugin keeps for a session. */
function goalOf(sessionID: string) {
  const database = new Database(process.env.OPENCODE_DB!, { readonly: true })
  try {
    const row = database.query("select value from kv where key like ?").get(`%:session:${sessionID}`) as {
      value: string
    } | null
    return row
      ? (JSON.parse(row.value) as {
          objective: string
          status: string
          reason?: string
          maxRounds: number
          rounds: number
        })
      : undefined
  } finally {
    database.close()
  }
}

const SUMMARY = `## Objective
- Explain the project

## Requirements
- (none)

## Work State
### Completed
- The project was explained

## Next Move
1. (none)`

const CHECK = {
  commands: { check: { template: "Check $ARGUMENTS in !`printf %s $PWD`", model: "other/model" } },
}

test("expands a command in each side's own worktree, on the side's own model", async () => {
  const battle = await chat(CHECK)
  expect((await battle.start("/check the parser")).status).toBe(200)
  let current = await battle.voted()
  const steps = completions.filter((completion) => completion.tools)
  const worktrees = steps.map((step) => /Check the parser in ([^"\\]+)/.exec(textOf(step))?.[1])
  expect(new Set(worktrees).size).toBe(2)
  for (const worktree of worktrees) expect(worktree).toContain(`${battle.directory}/.agent-duel/worktrees/`)
  expect(new Set(completions.map((completion) => completion.model))).toEqual(new Set(["contestant"]))
  expect(current.turn?.prompt).toBe("/check the parser")
  // The judge is told what the command asked for, without a side's path.
  await battle.until(() => judged.length > 0, "the judge is asked")
  const brief = judged.find((text) => text.includes("Instructions that `/check` gave both contestants"))
  expect(brief).toContain(`Check the parser in ${battle.directory}`)
  expect(brief).not.toContain("/.agent-duel/worktrees/")

  current = await battle.vote()
  const [prompt] = (await battle.history(current.chat.canonicalSessionID)).filter((message) => message.type === "user")
  expect(splitMessage(prompt!.text!, prompt!.metadata)).toEqual({
    words: "/check the parser",
    attachments: [
      {
        text: `Check the parser in ${battle.directory}`,
        metadata: { arenaAttachment: { label: "/check", kind: "command" } },
      },
    ],
  })

  // The next battle's sides read the kept command as text about their own worktree.
  completions = []
  expect((await battle.start("/usr/bin/python fails")).status).toBe(200)
  await battle.voted()
  const next = completions.filter((completion) => completion.tools)
  expect(next.length).toBe(2)
  for (const step of next) {
    expect(textOf(step)).toContain("/usr/bin/python fails")
    expect(textOf(step)).toMatch(/Check the parser in [^"\\]+\/\.agent-duel\/worktrees\//)
  }
}, 60_000)

test("a reply's command goes to a finished side expanded, and reads as typed", async () => {
  const battle = await chat(CHECK)
  await battle.start("Work")
  await battle.voted()
  completions = []
  expect((await battle.reply("/check the docs", "a")).status).toBe(200)
  await battle.until(
    (current) => current.turn?.state === "awaiting_vote" && completions.some((completion) => completion.tools),
    "side A answers",
  )
  const run = (await battle.snapshot()).runs!.find((item) => item.side === "a")!
  const [sent] = completions.filter((completion) => completion.tools)
  expect(sent!.side).toBe("a")
  expect(textOf(sent!)).toContain("Check the docs in ")
  const asked = (await battle.history(run.sessionID)).findLast((message) => message.type === "user")!
  expect(splitMessage(asked.text!, asked.metadata).words).toBe("/check the docs")
}, 60_000)

test("a command that cannot run starts no battle", async () => {
  const battle = await chat()
  expect((await failure(await battle.start("/goal"))).data.message).toContain("/goal <objective>")
  expect((await failure(await battle.start("/goal pause"))).data.message).toBe("No active goal to pause.")
  expect((await failure(await battle.start("/compact"))).data.message).toBe("This chat has nothing to compact yet.")
  const current = await battle.snapshot()
  expect(current.turn).toBeUndefined()
  expect(draws).toEqual([])
  expect(completions).toEqual([])
}, 60_000)

test("compacts the chat between battles without a battle", async () => {
  const battle = await chat()
  respond = (completion) => (completion.compaction ? SUMMARY : "A long answer. ".repeat(400))
  await battle.start("Explain the project")
  await battle.voted()
  const before = await battle.vote()
  draws = []
  const response = await battle.start("/compact")
  expect(await response.json()).toMatchObject({ chat: { id: before.chat.id } })
  expect(response.status).toBe(200)
  expect(draws).toEqual(["single"])
  const after = await battle.snapshot()
  expect(after.turn?.id).toBe(before.turn?.id)
  const compactions = (await battle.history(after.chat.canonicalSessionID)).filter(
    (message) => message.type === "compaction",
  )
  expect(compactions).toMatchObject([{ status: "completed" }])
  // With Battle off, `/compact` sends no prompt either, so it brings its own assignment.
  expect((await battle.send(`/api/session/${after.chat.canonicalSessionID}/compact`, {})).ok).toBe(true)
  expect(draws).toEqual(["single", "single"])
}, 60_000)

test("waits for each side's goal, and leaves no goal in the chat", async () => {
  const battle = await chat()
  const reviews = new Map<string, number>()
  respond = (completion) => {
    if (!completion.review) return "Worked."
    const count = (reviews.get(completion.side) ?? 0) + 1
    reviews.set(completion.side, count)
    return count === 1
      ? '{"verdict":"continue","reason":"The docs are missing","next_step":"Write them"}'
      : '{"verdict":"done","reason":"All written"}'
  }
  expect((await battle.start("/goal Ship the docs")).status).toBe(200)
  let current = await battle.voted()
  for (const run of current.runs!) {
    expect(reviews.get(run.side)).toBe(2)
    expect(goalOf(run.sessionID)).toMatchObject({ status: "complete", rounds: 1, maxRounds: 10 })
    const users = (await battle.history(run.sessionID)).filter((message) => message.type === "user")
    expect(users.map((message) => splitMessage(message.text!, message.metadata).words)).toEqual(["/goal Ship the docs"])
  }
  expect((await failure(await battle.reply("/goal pause"))).data.message).toBe("No active goal to pause.")
  current = await battle.vote()
  expect(goalOf(current.chat.canonicalSessionID)).toBeUndefined()
}, 60_000)

test("Send now keeps the goal, and Stop ends it", async () => {
  const battle = await chat()
  let release = () => {}
  let gate = new Promise<void>((resolve) => (release = resolve))
  respond = async (completion) => {
    if (completion.review) return '{"verdict":"done","reason":"Shipped"}'
    if (completion.tools && !textOf(completion).includes("And the changelog")) await gate
    return "Worked."
  }
  await battle.start("/goal Ship it")
  let current = await battle.until(() => completions.filter((item) => item.tools).length === 2, "both sides work")
  const run = current.runs!.find((item) => item.side === "a")!
  expect((await battle.reply("And the changelog", "a")).status).toBe(200)
  const inbox = (await (await battle.send(`/api/session/${run.sessionID}/inbox`)).json()) as { data: { id: string }[] }
  const interrupted = await battle.send(`/arena/runs/${run.id}/steer/${inbox.data[0]!.id}/interrupt`, undefined, "POST")
  expect(interrupted.status).toBe(200)
  await battle.until(() => goalOf(run.sessionID)?.status === "complete", "side A's goal goes on and is met")

  const other = current.runs!.find((item) => item.side === "b")!
  expect(goalOf(other.sessionID)).toMatchObject({ status: "active" })
  expect((await battle.send(`/arena/turns/${current.turn!.id}/stop`, undefined, "POST")).status).toBe(200)
  current = await battle.until((next) => next.runs!.every((item) => item.runState !== "pending"), "the battle stops")
  expect(goalOf(other.sessionID)).toMatchObject({ status: "paused" })
  release()
}, 60_000)

test("a goal paused during its step ends the side after that step", async () => {
  const battle = await chat()
  let release = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  respond = async (completion) => {
    if (completion.review) return '{"verdict":"continue","reason":"More to do","next_step":"Go on"}'
    if (completion.tools) await gate
    return "Worked."
  }
  await battle.start("/goal Ship it")
  await battle.until(() => completions.filter((item) => item.tools).length === 2, "both sides work")
  expect((await battle.reply("/goal pause")).status).toBe(200)
  release()
  const current = await battle.voted()
  expect(completions.filter((item) => item.review)).toEqual([])
  for (const run of current.runs!) expect(goalOf(run.sessionID)).toMatchObject({ status: "paused" })
}, 60_000)

test("a Battle off command is sent expanded, on the assigned model", async () => {
  const single = await chat(CHECK)
  const prompt = (text: string) =>
    single.send(`/api/session/${single.sessionID}/prompt`, {
      text,
      metadata: { arenaCommand: true, paseoClientMessageId: "client-1" },
    })
  expect((await prompt("/check the parser")).status).toBe(200)
  await single.until(() => completions.some((item) => item.tools), "the agent answers")
  expect(completions.every((item) => item.model === "medium")).toBe(true)
  expect(textOf(completions.find((item) => item.tools)!)).toContain(`Check the parser in ${single.directory}`)
  const [asked] = (await single.history(single.sessionID)).filter((message) => message.type === "user")
  expect(splitMessage(asked!.text!, asked!.metadata).words).toBe("/check the parser")
  expect(asked!.metadata).toMatchObject({ paseoClientMessageId: "client-1" })
  expect(asked!.metadata).not.toHaveProperty("arenaCommand")
  expect(await (await prompt("/goal resume")).json()).toMatchObject({ message: "No paused goal to resume." })

  await single.until(async () => {
    const active = (await (await single.send("/api/session/active")).json()) as { data: Record<string, unknown> }
    return !active.data[single.sessionID]
  }, "the turn ends")
  respond = (completion) => (completion.compaction ? SUMMARY : "Done.")
  expect((await single.send(`/api/session/${single.sessionID}/compact`, {})).ok).toBe(true)
  await single.until(
    async () =>
      (await single.history(single.sessionID)).some(
        (item) => item.type === "compaction" && item.status === "completed",
      ),
    "the chat is compacted",
  )
}, 60_000)

test("compacts a working and a finished side during the battle, with no new message", async () => {
  const battle = await chat()
  let release = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  respond = async (completion) => {
    if (completion.compaction) return SUMMARY
    if (completion.tools && completion.side === "b") await gate
    return "A long answer. ".repeat(400)
  }
  await battle.start("Explain the project")
  const working = await battle.until(
    (current) =>
      current.runs?.find((run) => run.side === "a")?.runState === "complete" &&
      completions.some((item) => item.tools && item.side === "b"),
    "side A finishes while side B works",
  )
  expect((await battle.reply("/compact")).status).toBe(200)
  release()
  const compacted = async () =>
    Promise.all(
      working.runs!.map(async (run) => {
        const messages = await battle.history(run.sessionID)
        return {
          compactions: messages.filter((message) => message.type === "compaction").map((message) => message.status),
          users: messages.filter((message) => message.type === "user").length,
        }
      }),
    )
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && (await compacted()).some((side) => side.compactions.at(-1) !== "completed"))
    await Bun.sleep(100)
  expect(await compacted()).toEqual([
    { compactions: ["completed"], users: 1 },
    { compactions: ["completed"], users: 1 },
  ])
  const current = await battle.voted()
  expect(current.runs!.map((run) => run.runState)).toEqual(["complete", "complete"])
}, 60_000)

for (const [name, failed] of [
  [
    "a content filter blocked",
    () =>
      new Response(
        'data: {"id":"r","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n',
        { headers: { "content-type": "text/event-stream" } },
      ),
  ],
  ["the provider rejected", () => Response.json({ error: { code: 400, message: "Bad request" } }, { status: 400 })],
] as const)
  test(`answers a message queued behind a /compact whose summary ${name}`, async () => {
    const battle = await chat()
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let fail = () => {}
    const steered = new Promise<void>((resolve) => (fail = resolve))
    let answer = () => {}
    const asked = new Promise<void>((resolve) => (answer = resolve))
    respond = async (completion) => {
      if (completion.compaction) {
        await steered
        return failed()
      }
      if (completion.tools && textOf(completion).includes("Add the tests")) await asked
      else if (completion.tools && completion.side === "b") await gate
      return "A long answer. ".repeat(400)
    }
    const sides = (done: (item: Completion) => boolean) =>
      new Set(completions.filter(done).map((item) => item.side)).size === 2
    await battle.start("Explain the project")
    // The command reopens the finished side A, and side B takes it at its next step.
    await battle.until(
      (current) =>
        current.runs?.find((run) => run.side === "a")?.runState === "complete" &&
        completions.some((item) => item.tools && item.side === "b"),
      "side A finishes while side B works",
    )
    expect((await battle.reply("/compact")).status).toBe(200)
    release()
    await battle.until(() => sides((item) => item.compaction), "both sides write the summary")
    expect((await battle.reply("Add the tests")).status).toBe(200)
    fail()
    await battle.until(
      () => sides((item) => item.tools && textOf(item).includes("Add the tests")),
      "both sides answer the queued message",
    )
    // The sides are still open to messages.
    expect((await battle.reply("And the docs")).status).toBe(200)
    answer()
    const current = await battle.voted()
    expect(current.runs!.map((run) => run.runState)).toEqual(["complete", "complete"])
    for (const run of current.runs!) {
      const messages = await battle.history(run.sessionID)
      expect(messages.filter((message) => message.type === "compaction")).toMatchObject([{ status: "failed" }])
      const last = messages.findLast((message) => message.type === "user" || message.type === "assistant")
      expect(last?.type).toBe("assistant")
    }
    expect(sides((item) => item.tools && textOf(item).includes("And the docs"))).toBe(true)
  }, 60_000)

test("a skill goes to both sides with the message that names it", async () => {
  const battle = await chat()
  const skill = path.join(battle.directory, ".opencode/skills/tidy")
  await mkdir(skill, { recursive: true })
  await writeFile(
    path.join(skill, "SKILL.md"),
    "---\nname: tidy\ndescription: Tidy code\n---\nAlways sort the imports.\n",
  )
  await writeFile(path.join(skill, "order.md"), "a to z\n")
  await $`git add . && git -c user.email=test@example.com -c user.name=test commit -qm skill`
    .cwd(battle.directory)
    .quiet()
  await battle.until(async () => {
    const skills = (await (await battle.send("/api/skill")).json()) as { data: { id: string }[] }
    return skills.data.some((item) => item.id === "tidy")
  }, "the engine reads the skill")
  completions = []
  expect((await battle.start("/tidy the parser")).status).toBe(200)
  const current = await battle.voted()
  const steps = completions.filter((item) => item.tools)
  expect(steps.map((step) => step.side).toSorted()).toEqual(["a", "b"])
  for (const step of steps) {
    expect(textOf(step)).toContain("Always sort the imports.")
    expect(textOf(step)).toContain("/tidy the parser")
    const worktree = current.runs!.find((run) => run.side === step.side)!.worktree
    expect(textOf(step)).toContain(`Base directory for this skill: ${worktree}/.opencode/skills/tidy`)
    expect(textOf(step)).toContain(`<file>${worktree}/.opencode/skills/tidy/order.md</file>`)
    expect(textOf(step)).not.toContain(`${battle.directory}/.opencode/skills`)
  }
  await battle.until(() => judged.length > 0, "the judge is asked")
  expect(judged.join()).toContain("Always sort the imports.")
  expect(current.turn?.prompt).toBe("/tidy the parser")
}, 60_000)

test("resumes a paused goal on a finished side", async () => {
  const battle = await chat()
  respond = (completion) => (completion.review ? '{"verdict":"blocked","reason":"Needs a key"}' : "Worked.")
  await battle.start("/goal Deploy it")
  const paused = await battle.voted()
  const run = paused.runs!.find((item) => item.side === "a")!
  expect(goalOf(run.sessionID)).toMatchObject({ status: "paused", reason: "Needs a key" })
  respond = (completion) => (completion.review ? '{"verdict":"done","reason":"Deployed"}' : "Worked.")
  expect((await battle.reply("/goal resume", "a")).status).toBe(200)
  await battle.until(() => goalOf(run.sessionID)?.status === "complete", "the goal goes on")
  await battle.voted()
  const asked = (await battle.history(run.sessionID)).findLast((message) => message.type === "user")!
  expect(splitMessage(asked.text!, asked.metadata).words).toBe("/goal resume")
}, 60_000)

/** A `/check` whose template runs this shell command. */
const shellCommand = (command: string) => ({ commands: { check: { template: `Report: !\`${command}\`` } } })

test("Retry sends the message of a command that failed before it was sent", async () => {
  const fixed = path.join(home, `fixed-${crypto.randomUUID()}`)
  const battle = await chat(shellCommand(`case "$PWD" in *-b) test -f ${fixed} || kill -9 $$;; esac; echo ready`))
  expect((await battle.start("/check the parser")).status).toBe(200)
  const failed = await battle.voted()
  const run = failed.runs!.find((item) => item.side === "b")!
  expect(run.runState).toBe("error")
  expect(completions.filter((item) => item.side === "b")).toEqual([])

  await writeFile(fixed, "")
  expect((await battle.send(`/arena/turns/${failed.turn!.id}/retry`, undefined, "POST")).status).toBe(200)
  const current = await battle.until(
    (next) => next.turn?.state === "awaiting_vote" && next.runs!.every((item) => item.runState === "complete"),
    "side B completes",
  )
  const users = (await battle.history(run.sessionID)).filter((message) => message.type === "user")
  expect(users.map((message) => splitMessage(message.text!, message.metadata).words)).toEqual(["/check the parser"])
  expect(users[0]!.metadata).not.toHaveProperty("arenaFollowUp")
  expect(textOf(completions.find((item) => item.side === "b" && item.tools)!)).toContain("Report: ready")
  expect(current.turn?.prompt).toBe("/check the parser")
}, 60_000)

for (const action of ["stop", "vote"] as const) {
  test(`${action} preempts a follow-up command on a finished side`, async () => {
    const started = path.join(home, `${action}-started`)
    const release = path.join(home, `${action}-release`)
    const battle = await chat(
      shellCommand(`touch "${started}"; while [ ! -f "${release}" ]; do sleep 0.1; done; echo done`),
    )
    const pending = Promise.withResolvers<void>()
    respond = async (completion) => {
      if (completion.side === "b" && completion.tools) await pending.promise
      return "Done."
    }
    try {
      await battle.start("Explain the project")
      const current = await battle.until(
        (next) => next.runs?.some((run) => run.side === "a" && run.selectable) === true,
        "side A finishes",
      )
      const reply = battle.reply("/check the parser", "a")
      await battle.until(() => Bun.file(started).exists(), "the follow-up command starts")
      const decision = battle.send(
        `/arena/turns/${current.turn!.id}/${action}`,
        action === "vote" ? { vote: "a", context: { revision: 0, early: true } } : undefined,
        "POST",
      )
      expect(await Promise.race([decision.then((r) => r.status), Bun.sleep(5000)])).toBe(200)
      expect((await failure(await reply)).data.message).toBe(
        "The battle changed before your reply was delivered. Send it again.",
      )
      await writeFile(release, "")
      pending.resolve()
      await battle.until(
        (next) => (action === "vote" ? !next.chat.activeTurnID : next.turn?.state === "awaiting_stop_resolution"),
        "the decision takes effect",
      )
      expect(completions.filter((item) => item.tools && item.side === "a")).toHaveLength(1)
    } finally {
      await writeFile(release, "")
      pending.resolve()
    }
  }, 45_000)
}

test("an early vote and Stop do not wait for a side's command", async () => {
  const config = shellCommand('case "$PWD" in *-b) sleep 45;; esac; echo ready')
  const early = await chat(config)
  await early.start("/check")
  await early.until((current) => current.runs?.find((run) => run.side === "a")?.selectable === true, "side A finishes")
  const voted = Date.now()
  await early.vote()
  expect(Date.now() - voted).toBeLessThan(15_000)
  expect(completions.filter((item) => item.side === "b")).toEqual([])

  const stopped = await chat(config)
  await stopped.start("/check")
  const current = await stopped.until(
    (next) => next.runs?.find((run) => run.side === "a")?.runState === "complete",
    "side A finishes",
  )
  expect((await stopped.send(`/arena/turns/${current.turn!.id}/stop`, undefined, "POST")).status).toBe(200)
  await stopped.until((next) => next.runs!.every((run) => run.runState !== "pending"), "the battle stops")
  expect(completions.filter((item) => item.side === "b")).toEqual([])
}, 90_000)

test("withdrawing a queued goal brings back the one it replaced", async () => {
  const battle = await chat()
  let release = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  respond = async (completion) => {
    if (completion.review) return '{"verdict":"done","reason":"Shipped"}'
    if (completion.tools) await gate
    return "Worked."
  }
  await battle.start("/goal Ship it")
  const current = await battle.until(() => completions.filter((item) => item.tools).length === 2, "both sides work")
  const run = current.runs!.find((item) => item.side === "a")!
  const inbox = async () =>
    ((await (await battle.send(`/api/session/${run.sessionID}/inbox`)).json()) as { data: { id: string }[] }).data
  const discard = async (id: string) =>
    expect((await battle.send(`/arena/runs/${run.id}/steer/discard`, { messageIDs: [id] })).status).toBe(200)

  await battle.reply("/goal Write the docs", "a")
  const [first] = await inbox()
  await battle.reply("/goal Write the tests", "a")
  const second = (await inbox()).find((item) => item.id !== first!.id)!
  expect(goalOf(run.sessionID)).toMatchObject({ objective: "Write the tests" })
  // The goal in the middle goes first: the last one must not bring it back.
  await discard(first!.id)
  expect(goalOf(run.sessionID)).toMatchObject({ objective: "Write the tests" })
  await discard(second.id)
  expect(goalOf(run.sessionID)).toMatchObject({ objective: "Ship it", status: "active" })

  // Both resumes are of the same goal: the first one's withdrawal leaves the second's.
  for (const text of ["/goal pause", "/goal resume", "/goal pause", "/goal resume"])
    expect((await battle.reply(text, "a")).status).toBe(200)
  const [earlier] = await inbox()
  await discard(earlier!.id)
  expect(goalOf(run.sessionID)).toMatchObject({ objective: "Ship it", status: "active" })
  release()
  await battle.voted()
  expect(goalOf(run.sessionID)).toMatchObject({ objective: "Ship it", status: "complete" })
}, 60_000)

test("a Battle off goal command changes nothing the session did not take", async () => {
  const single = await chat()
  const prompt = (text: string, files?: unknown) =>
    single.send(`/api/session/${single.sessionID}/prompt`, { text, files, metadata: { arenaCommand: true } })
  const idle = () =>
    single.until(async () => {
      const active = (await (await single.send("/api/session/active")).json()) as { data: Record<string, unknown> }
      return !active.data[single.sessionID]
    }, "the turn ends")
  const missing = [{ uri: `file://${single.directory}/missing.png` }]
  expect((await prompt("/goal Ship it", missing)).ok).toBe(false)
  expect(goalOf(single.sessionID)).toBeUndefined()

  respond = (completion) => (completion.review ? '{"verdict":"blocked","reason":"Needs a key"}' : "Worked.")
  expect((await prompt("/goal Ship it")).status).toBe(200)
  await single.until(() => goalOf(single.sessionID)?.status === "paused", "the goal pauses")
  await idle()
  expect((await prompt("/goal Write the docs", missing)).ok).toBe(false)
  expect(goalOf(single.sessionID)).toMatchObject({ objective: "Ship it", status: "paused", reason: "Needs a key" })

  completions = []
  const cleared = await prompt('/goal "clear"')
  expect(await cleared.json()).toEqual({ data: null })
  expect(goalOf(single.sessionID)).toBeUndefined()
  expect(completions).toEqual([])
}, 60_000)

test("refuses the command of an Effect plugin, as of a Promise plugin", async () => {
  const battle = await chat()
  const plugins = path.join(battle.directory, ".opencode/plugins")
  await mkdir(plugins, { recursive: true })
  const add = (name: string) =>
    `(ctx) => ctx.command.transform((editor) => editor.add({ name: "${name}", portable: true, execute: () => {} }))`
  await writeFile(path.join(plugins, "one.ts"), `export default { id: "one", effect: ${add("one")} }\n`)
  await writeFile(path.join(plugins, "two.ts"), `export default { id: "two", setup: ${add("two")} }\n`)
  const listed = async () =>
    ((await (await battle.send("/api/command")).json()) as { data: { name: string }[] }).data.map((item) => item.name)
  await battle.until(async () => {
    const names = await listed()
    return names.includes("one") && names.includes("two")
  }, "the engine loads the plugins")
  for (const name of ["one", "two"]) {
    const message = `/${name} comes from a project plugin, and Agent Duel cannot run its commands.`
    expect((await failure(await battle.start(`/${name}`))).data.message).toBe(message)
    const prompted = await battle.send(`/api/session/${battle.sessionID}/prompt`, {
      text: `/${name}`,
      metadata: { arenaCommand: true },
    })
    expect(await prompted.json()).toMatchObject({ message })
  }
  expect(draws).toEqual([])
}, 60_000)

test("a steer waits for the battle's own command, and one whose command outlasts the battle wakes nobody", async () => {
  const waiting = await chat(shellCommand('case "$PWD" in *-b) sleep 4;; esac; echo ready'))
  await waiting.start("/check the parser")
  await waiting.until((current) => current.runs?.find((run) => run.side === "a")?.selectable === true, "side A finishes")
  expect((await failure(await waiting.reply("Also the lexer", "b"))).data.message).toBe(
    "Agent B is still running the command you sent. Send your message once it has started.",
  )
  await waiting.voted()
  const [first] = completions.filter((item) => item.side === "b" && item.tools)
  expect(textOf(first!)).toContain("/check the parser")

  const battle = await chat(shellCommand("sleep 4; touch after-stop; echo ready"))
  respond = async (completion) => {
    if (completion.tools) await new Promise(() => {})
    return "Done."
  }
  await battle.start("Explain the project")
  const current = await battle.until(() => completions.filter((item) => item.tools).length === 2, "both sides work")
  const late = battle.reply("/check the parser")
  await Bun.sleep(500)
  expect((await battle.send(`/arena/turns/${current.turn!.id}/stop`, undefined, "POST")).status).toBe(200)
  await battle.until((next) => next.runs!.every((run) => run.runState !== "pending"), "the battle stops")
  completions = []
  expect((await failure(await late)).data.message).toBe(
    "The battle changed before your reply was delivered. Send it again.",
  )
  await Bun.sleep(5_000)
  expect(completions).toEqual([])
  for (const run of current.runs!) expect(await Bun.file(path.join(run.worktree, "after-stop")).exists()).toBe(false)
}, 60_000)

test("a goal cleared in any quotes sends no side a message", async () => {
  const battle = await chat()
  let release = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  respond = async (completion) => {
    if (completion.tools) await gate
    return "Worked."
  }
  await battle.start("/goal Ship it")
  const current = await battle.until(() => completions.filter((item) => item.tools).length === 2, "both sides work")
  expect((await battle.reply("/goal “ clear ”")).status).toBe(200)
  release()
  await battle.voted()
  for (const run of current.runs!) {
    expect(goalOf(run.sessionID)).toBeUndefined()
    expect((await battle.history(run.sessionID)).filter((message) => message.type === "user")).toHaveLength(1)
  }
}, 60_000)
