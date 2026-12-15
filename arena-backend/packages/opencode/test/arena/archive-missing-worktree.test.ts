import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Snapshot } from "@/arena/schema"
import { renameRetrying } from "@/util/rename-retry"

// #307: a chat whose "New worktree" folder the daemon's automatic cleanup removed could not be
// archived. Eviction removed the warm pair but left the turn's record naming it, and archive then
// removed those slots again with Git run inside the chat's folder, which was gone: "git worktree
// list --porcelain: NotFound". Built like `switched-checkout.test.ts`, because `test/fixture` and the
// slot tests built on it import `@opencode-ai/core` modules that no longer resolve.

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

/** A real engine over a temporary repository with one "New worktree" folder, and a stubbed control plane. */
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
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "arena-archive-missing-")))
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
    await rm(home, { recursive: true, force: true })
  })

  const source = await mkdtemp(path.join(home, "repo-"))
  await $`git init -q -b main`.cwd(source).quiet()
  await Bun.write(path.join(source, "opencode.json"), "{}\n")
  await Bun.write(path.join(source, "README.md"), "readme\n")
  await $`git add opencode.json README.md`.cwd(source).quiet()
  await $`${{ raw: gitUser }} commit -qm initial`.cwd(source).quiet()
  // A "New worktree" chat: a detached linked worktree where the daemon puts them.
  const worktree = path.join(source, ".agent-duel", "worktrees", "worried-mantis")
  await $`git worktree add -q --detach ${worktree} HEAD`.cwd(source).quiet()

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
          return Response.json({ provider: "test", choices: [{ message: { content: "Title: Missing" } }] })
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
  const call = (route: string, directory: string, body?: object) =>
    app.request(route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        "x-opencode-directory": directory,
        "x-paseo-control-token": controlToken,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  async function request<T>(route: string, body?: object): Promise<T> {
    const response = await call(route, worktree, body)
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
  return { source, worktree, store, call, request, until }
}

test("archives a chat whose New worktree folder automatic cleanup removed (#307)", async () => {
  const { source, worktree, store, call, request, until } = await startArena()

  const { data } = await request<{ data: { id: string } }>("/api/session", {
    location: { directory: worktree },
    model: { providerID: "arena", id: "medium" },
  })
  const { chat } = await request<Snapshot>(`/arena/sessions/${data.id}`)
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
  await request(`${route}/vote`, { vote: "a" })
  // The vote applied, Arena prepares the next turn's pair and records it on this turn.
  const warm = await until("the warm pair", async () => {
    const stored = await store.turn(turn.id)
    if (stored?.warmPreparation?.state === "failed")
      throw new Error(`warm pair failed: ${stored.warmPreparation.error}`)
    return stored?.state === "complete" && stored.warmPreparation?.state === "ready"
      ? stored.warmPreparation
      : undefined
  })

  // Automatic workspace cleanup (`WorkspaceCleanupService.evict`): the engine prepares the
  // checkout, then the daemon renames the folder to trash, prunes, and deletes it.
  const prepared = await call("/arena/checkout/prepare", source, { root: worktree })
  expect(prepared.status).toBe(204)
  // Eviction removes the pair and the record that names it.
  expect(await Bun.file(path.join(warm.worktrees.a!.directory, "README.md")).exists()).toBe(false)
  expect((await store.turn(turn.id))?.warmPreparation).toBeUndefined()
  expect((await store.chat(chat.id))?.checkoutEvicted).toBe(true)
  // Its worktree folder goes with the pair once the background sweep emptied the trash, so no empty
  // `<id>/.trash` folder is left behind.
  const pool = path.dirname(warm.worktrees.a!.directory)
  await until("the retired pool to go", () =>
    stat(pool).then(
      () => undefined,
      () => true,
    ),
  )
  // Every run's worktree is marked removed too, so archive skips the runs: a warm record is the
  // only thing that could send it back to Git. A chat an earlier build evicted still has one.
  expect((await store.runsForTurn(turn.id)).every((run) => run.worktreeRemovedAt)).toBe(true)
  await store.updateTurn(turn.id, { warmPreparation: warm })

  const trash = path.join(path.dirname(worktree), ".trash", "workspace-repro")
  await mkdir(path.dirname(trash), { recursive: true })
  // Windows refuses the rename while Defender or the indexer still holds a file the battle just wrote.
  await renameRetrying(worktree, trash)
  await $`git worktree prune`.cwd(source).quiet()
  await rm(trash, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })

  // The daemon archives the chat with the agent's cwd, the folder that is now gone.
  const archived = await call(`/arena/sessions/${data.id}/archive`, worktree, {})
  const body = await archived.text()
  expect({ status: archived.status, body: body.slice(0, 400) }).toMatchObject({ status: 200 })
  expect((await store.chat(chat.id))?.status).toBe("archived")
}, 120_000)

test("evicting a checkout shared by several chats removes every chat's empty worktree folder", async () => {
  const { worktree, source, store, call, request, until } = await startArena()
  const chats: Array<{ id: string; turnID: string }> = []
  for (const index of [1, 2, 3, 4]) {
    const { data } = await request<{ data: { id: string } }>("/api/session", {
      location: { directory: worktree },
      model: { providerID: "arena", id: "medium" },
    })
    const { chat } = await request<Snapshot>(`/arena/sessions/${data.id}`)
    const { turn } = await request<Snapshot>(`/arena/chats/${encodeURIComponent(chat.id)}/turns`, {
      prompt: `Write work ${index}.`,
    })
    if (!turn) throw new Error("Battle was not admitted")
    const route = `/arena/turns/${encodeURIComponent(turn.id)}`
    await until("the vote", async () => {
      const snapshot = await request<Snapshot>(route)
      return snapshot.turn?.state === "awaiting_vote" && snapshot.runs.every((run) => run.selectable)
        ? snapshot
        : undefined
    })
    await request(`${route}/vote`, { vote: "a" })
    chats.push({ id: chat.id, turnID: turn.id })
  }
  const pools = await Promise.all(
    chats.map(async ({ turnID }) => {
      const warm = await until("the warm pair", async () => {
        const stored = await store.turn(turnID)
        if (stored?.warmPreparation?.state === "failed")
          throw new Error(`warm pair failed: ${stored.warmPreparation.error}`)
        return stored?.state === "complete" && stored.warmPreparation?.state === "ready"
          ? stored.warmPreparation
          : undefined
      })
      return path.dirname(warm.worktrees.a!.directory)
    }),
  )
  expect(new Set(pools).size).toBe(chats.length)

  // Eviction holds every chat's start lock while it clears the pools, so each empty folder has to
  // be deleted once the locks are free again, not skipped because its lock was taken.
  const prepared = await call("/arena/checkout/prepare", source, { root: worktree })
  expect(prepared.status).toBe(204)
  for (const { id } of chats) expect((await store.chat(id))?.checkoutEvicted).toBe(true)
  const remaining = async () =>
    (
      await Promise.all(
        pools.map((pool) =>
          stat(pool).then(
            () => pool,
            () => undefined,
          ),
        ),
      )
    ).filter(Boolean)
  await until("every retired pool to go", async () => ((await remaining()).length === 0 ? true : undefined))
  expect(await remaining()).toEqual([])
}, 180_000)
