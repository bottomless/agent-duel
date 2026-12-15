// A battle sent while another runs on a computer out of memory, through the real routes and a stubbed OpenRouter. It builds its
// own checkout instead of using the shared fixtures.
import { $ } from "bun"
import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ArenaMemorySpace } from "@/arena/memory-space"
import { setStoreForTest } from "@/arena/runtime"
import { arenaRequest, installOpenRouterStub, json, memoryStore, type PublicSnapshot, waitForTurn } from "./harness"

const headers = (directory: string) => ({ "content-type": "application/json", "x-opencode-directory": directory })
const ENV = ["OPENCODE_ARENA", "OPENROUTER_API_KEY", "OPENCODE_ARENA_PROJECT_SPARES"]
const roots: string[] = []

afterEach(async () => {
  setStoreForTest(undefined)
  for (const name of ENV) delete process.env[name]
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function checkout() {
  const root = await mkdtemp(path.join(os.tmpdir(), "arena-memory-e2e-"))
  roots.push(root)
  await $`git init -q && git config core.fsmonitor false && git config commit.gpgsign false && git config user.email t@t.test && git config user.name T && git commit -q --allow-empty -m root`
    .cwd(root)
    .quiet()
  await writeFile(
    path.join(root, "opencode.json"),
    JSON.stringify({ formatter: false, lsp: false, watcher: { ignore: [".git"] } }),
  )
  await $`git add opencode.json && git commit -q -m base`.cwd(root).quiet()
  return root
}

async function openChat(root: string) {
  const created = await arenaRequest("/api/session", {
    method: "POST",
    headers: headers(root),
    body: JSON.stringify({ location: { directory: root }, model: { providerID: "arena", id: "medium" } }),
  })
  const source = (await json<{ data: { id: string } }>(created)).data
  return (await json<PublicSnapshot>(await arenaRequest(`/arena/sessions/${source.id}`, { headers: headers(root) })))
    .chat.id
}

const send = (root: string, chatID: string, prompt: string) =>
  arenaRequest(`/arena/chats/${chatID}/turns`, {
    method: "POST",
    headers: headers(root),
    body: JSON.stringify({ prompt }),
  })

test("a full computer runs one battle at a time and takes the second once the first is done", async () => {
  const low = spyOn(ArenaMemorySpace, "low").mockResolvedValue(true)
  const memory = memoryStore()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENROUTER_API_KEY = "test-openrouter-key"
  process.env.OPENCODE_ARENA_PROJECT_SPARES = "0"
  setStoreForTest(memory.store)
  const router = installOpenRouterStub({ promptCommands: (text) => (text.includes("slow") ? "sleep 4" : undefined) })
  try {
    const root = await checkout()
    const [first, second] = [await openChat(root), await openChat(root)]
    // Nothing else runs, so the first battle starts however little memory there is.
    const running = (await json<PublicSnapshot>(await send(root, first, "slow task"))).turn!.id

    const refused = await send(root, second, "task")
    expect(refused.status).toBe(400)
    expect((await refused.json()) as unknown).toMatchObject({ data: { code: "arena_low_memory" } })
    expect(await memory.store.turnsForChat(second)).toEqual([])
    expect((await memory.store.chat(second))?.status).toBe("ready")

    // A battle waiting for its vote does no work, so it does not hold up the next one.
    await waitForTurn(memory.store, running, "awaiting_vote")
    const next = (await json<PublicSnapshot>(await send(root, second, "task"))).turn!.id
    await waitForTurn(memory.store, next, "awaiting_vote")
  } finally {
    low.mockRestore()
    router.restore()
  }
}, 120_000)

test("a full computer lets in only one of two battles sent at the same moment", async () => {
  const low = spyOn(ArenaMemorySpace, "low").mockResolvedValue(true)
  const memory = memoryStore()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENROUTER_API_KEY = "test-openrouter-key"
  process.env.OPENCODE_ARENA_PROJECT_SPARES = "0"
  setStoreForTest(memory.store)
  const router = installOpenRouterStub({ promptCommands: (text) => (text.includes("slow") ? "sleep 4" : undefined) })
  try {
    const root = await checkout()
    const chats = [await openChat(root), await openChat(root)]
    // Neither battle is saved when the other one is checked.
    const answers = await Promise.all(chats.map((chat) => send(root, chat, "slow task")))
    const statuses = answers.map((answer) => answer.status).sort()
    expect(statuses).toEqual([200, 400])
    const refusedChat = chats[answers.findIndex((answer) => answer.status === 400)]!
    expect((await answers.find((answer) => answer.status === 400)!.json()) as unknown).toMatchObject({
      data: { code: "arena_low_memory" },
    })
    expect(await memory.store.turnsForChat(refusedChat)).toEqual([])
    const started = (await json<PublicSnapshot>(answers.find((answer) => answer.status === 200)!)).turn!.id
    await waitForTurn(memory.store, started, "awaiting_vote")
  } finally {
    low.mockRestore()
    router.restore()
  }
}, 120_000)
