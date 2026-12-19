import { $ } from "bun"
import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import * as ArenaGit from "@/arena/git"
import type { Snapshot } from "@/arena/schema"
import * as GitState from "@/worktree/git-state"

// The app shows a failure's text as the engine records it: a battle that cannot prepare its
// worktrees under "Battle couldn't start", from the snapshot's `environment.warmPair.error`, and a
// winner that cannot be applied under "Git application failed", from `turn.gitApplication.reason`.
// Windows beta.33 showed the failure's whole stack under the first, below the sentence naming the
// program that held the folder. Built like `archive-missing-worktree.test.ts`, because
// `test/fixture` does not load on the 2.0 engine.

const gitUser = "git -c user.name=test -c user.email=test@example.com"

function stream(delta: object, finish: string) {
  const chunk = {
    id: "response",
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finish }],
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

function shell(command: string) {
  return stream(
    {
      tool_calls: [
        {
          index: 0,
          id: `call_${Bun.hash(command)}`,
          type: "function",
          function: { name: "shell", arguments: JSON.stringify({ command, description: "Write a file" }) },
        },
      ],
    },
    "tool_calls",
  )
}

const restore: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const step of restore.splice(0).reverse()) await step()
})

/** A real engine over a temporary repository, with a stubbed control plane. */
async function startArena() {
  const [{ Server }, credentials, { ArenaRuntime }] = await Promise.all([
    import("@/server/server"),
    import("@/arena/credentials"),
    import("@/arena/runtime"),
  ])
  const originalFetch = globalThis.fetch
  const previousArena = process.env.OPENCODE_ARENA
  const previousHome = process.env.PASEO_HOME
  const previousDb = process.env.OPENCODE_DB
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "arena-setup-failure-")))
  restore.push(async () => {
    await ArenaRuntime.closeStore()
    globalThis.fetch = originalFetch
    credentials.setArenaCredentials(undefined)
    if (previousDb === undefined) delete process.env.OPENCODE_DB
    else process.env.OPENCODE_DB = previousDb
    if (previousArena === undefined) delete process.env.OPENCODE_ARENA
    else process.env.OPENCODE_ARENA = previousArena
    if (previousHome === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previousHome
    await rm(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
  })

  const source = await mkdtemp(path.join(home, "repo-"))
  await $`git init -q -b main`.cwd(source).quiet()
  await Bun.write(path.join(source, "opencode.json"), "{}\n")
  await Bun.write(path.join(source, "README.md"), "readme\n")
  await $`git add opencode.json README.md`.cwd(source).quiet()
  await $`${{ raw: gitUser }} commit -qm initial`.cwd(source).quiet()

  const controlPlaneUrl = "https://control.test"
  globalThis.fetch = (async (input, init) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    if (url.origin === controlPlaneUrl) {
      switch (url.pathname) {
        case "/api/arena/assignments": {
          const { action, decision } = (await req.json()) as { action: string; decision?: string }
          if (action === "resolve")
            return Response.json({
              decision,
              assignments: [
                { assignmentID: "side-1", model: "model-1" },
                { assignmentID: "side-2", model: "model-2" },
              ],
            })
          return Response.json({ assignments: [{ assignmentID: "side-1" }, { assignmentID: "side-2" }] })
        }
        case "/api/research": {
          const { records } = (await req.json()) as { records: unknown[] }
          return Response.json({ received: records.length, stored: records.length })
        }
        case "/api/arena/comparison":
          return Response.json({ provider: "test", choices: [{ message: { content: "Title: Setup failure" } }] })
        case "/api/openrouter/api/v1/chat/completions": {
          const body = (await req.json()) as { tools?: unknown[]; messages: { role: string }[] }
          if (!body.tools?.length) return stream({ content: "Battle title" }, "stop")
          if (body.messages.at(-1)?.role === "tool") return stream({ content: "Done" }, "stop")
          return shell("printf 'work\\n' > work.txt")
        }
      }
    }
    throw new Error(`Unexpected fetch: ${url.origin}${url.pathname}`)
  }) as typeof globalThis.fetch
  const controlToken = "test-control"
  credentials.setArenaCredentials({
    mode: "hosted",
    token: "test-token",
    controlPlaneUrl,
    researchPartition: "test",
    researchAccountID: "acct-test",
    controlTokenHash: credentials.hashArenaControlToken(controlToken),
  })
  process.env.OPENCODE_ARENA = "1"
  process.env.PASEO_HOME = home
  delete process.env.OPENCODE_DB
  const store = await ArenaRuntime.store()

  const app = Server.Default().app
  async function request<T>(route: string, body?: object): Promise<T> {
    const response = await app.request(route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        "x-opencode-directory": source,
        "x-paseo-control-token": controlToken,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (response.status !== 200) throw new Error(`${route} returned ${response.status}: ${await response.text()}`)
    return response.json() as Promise<T>
  }
  async function until<T>(label: string, read: () => Promise<T | undefined>) {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      const value = await read()
      if (value !== undefined) return value
      await Bun.sleep(50)
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  /** A chat with one decided battle, and the turn whose record holds the next pair. */
  async function votedChat(beforeVote?: () => void) {
    const { data } = await request<{ data: { id: string } }>("/api/session", {
      location: { directory: source },
      model: { providerID: "arena", id: "medium" },
    })
    const { chat } = await request<Snapshot>(`/arena/sessions/${data.id}`)
    restore.push(() =>
      request(`/arena/sessions/${data.id}/archive`, {}).then(
        () => undefined,
        () => undefined,
      ),
    )
    const { turn } = await request<Snapshot>(`/arena/chats/${encodeURIComponent(chat.id)}/turns`, {
      prompt: "Write work.txt.",
    })
    if (!turn) throw new Error("Battle was not admitted")
    const route = `/arena/turns/${encodeURIComponent(turn.id)}`
    await until("the vote", async () => {
      const snapshot = await request<Snapshot>(route)
      return snapshot.turn?.state === "awaiting_vote" && snapshot.runs.every((run) => run.selectable)
        ? snapshot
        : undefined
    })
    beforeVote?.()
    await request(`${route}/vote`, { vote: "a" })
    return { chatID: chat.id, turnID: turn.id }
  }

  return { source, store, request, until, votedChat }
}

/** What a tester's Windows laptop answered when a scanner held the fresh host copy. */
function holdHostCopies() {
  const held = spyOn(GitState, "copyGitState").mockRejectedValue(
    Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }),
  )
  restore.push(() => held.mockRestore())
  return held
}

/** What Git answers when a lock file from a process that died is still in the repository. */
const lockedRef =
  "fatal: cannot lock ref 'refs/arena/selected': Unable to create 'refs/arena/selected.lock': File exists."

/** The selected result cannot be recorded, before any of it is written to the checkout. */
function lockSelectedRef() {
  const locked = spyOn(ArenaGit, "selectResult").mockImplementation(() => Effect.fail(new Error(lockedRef)))
  restore.push(() => locked.mockRestore())
  return locked
}

/** The text the app shows for a failure: what failed, never a stack frame or a cause block. */
function expectMessageOnly(error: string | undefined, message = "EPERM: operation not permitted, rename") {
  expect(error).toContain(message)
  expect(error).not.toMatch(/^\s+at /m)
  expect(error).not.toContain("[cause]")
}

test("a battle whose pair cannot be refreshed says what failed, without the stack", async () => {
  const { source, store, request, until, votedChat } = await startArena()
  const { chatID, turnID } = await votedChat()
  await until("the next pair", async () => {
    const stored = await store.turn(turnID)
    if (stored?.warmPreparation?.state === "failed")
      throw new Error(`warm pair failed: ${stored.warmPreparation.error}`)
    return stored?.state === "complete" && stored.warmPreparation?.state === "ready" ? true : undefined
  })

  // The checkout moved on since the pair was prepared, so the send refreshes it.
  await writeFile(path.join(source, "README.md"), "readme, edited after the pair\n")
  const held = holdHostCopies()
  const { turn } = await request<Snapshot>(`/arena/chats/${encodeURIComponent(chatID)}/turns`, {
    prompt: "Write work.txt again.",
  })
  if (!turn) throw new Error("Battle was not admitted")
  const failed = await until("the failed pair", async () => {
    const stored = await store.turn(turn.id)
    return stored?.warmPreparation?.state === "failed" ? stored.warmPreparation : undefined
  })
  expect(held).toHaveBeenCalled()
  expectMessageOnly(failed.error)
  const shown = await request<Snapshot>(`/arena/turns/${encodeURIComponent(turn.id)}`)
  expectMessageOnly(shown.environment.warmPair?.error)
}, 120_000)

test("a pair that fails while it is prepared after the vote says what failed, without the stack", async () => {
  const { store, request, until, votedChat } = await startArena()
  let held: ReturnType<typeof holdHostCopies> | undefined
  const { turnID } = await votedChat(() => {
    held = holdHostCopies()
  })
  const failed = await until("the failed pair", async () => {
    const stored = await store.turn(turnID)
    return stored?.warmPreparation?.state === "failed" ? stored.warmPreparation : undefined
  })
  expect(held).toHaveBeenCalled()
  expectMessageOnly(failed.error)
  const shown = await request<Snapshot>(`/arena/turns/${encodeURIComponent(turnID)}`)
  expectMessageOnly(shown.environment.warmPair?.error)
}, 120_000)

test("a winner that cannot be applied says what failed, without the stack", async () => {
  const { store, request, until, votedChat } = await startArena()
  let locked: ReturnType<typeof lockSelectedRef> | undefined
  const { turnID } = await votedChat(() => {
    locked = lockSelectedRef()
  })
  const failed = await until("the failed application", async () => {
    const stored = await store.turn(turnID)
    return stored?.gitApplication?.state === "failed" ? stored.gitApplication : undefined
  })
  expect(locked).toHaveBeenCalled()
  expectMessageOnly(failed.reason, lockedRef)
  const shown = await request<Snapshot>(`/arena/turns/${encodeURIComponent(turnID)}`)
  expect(shown.turn?.gitApplication?.state).toBe("failed")
  expectMessageOnly(shown.turn?.gitApplication?.reason, lockedRef)
}, 120_000)
