// Servers contestants leave running while their chat goes unwatched, through the real routes, real
// processes and a stubbed OpenRouter. It builds its own checkout instead of using the shared fixtures.
import { $ } from "bun"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { setStoreForTest } from "@/arena/runtime"
import type { Store } from "@/arena/mongo"
import { arenaRequest, installOpenRouterStub, json, memoryStore, type PublicSnapshot, waitForTurn } from "./harness"

const headers = (directory: string) => ({ "content-type": "application/json", "x-opencode-directory": directory })
async function checkout() {
  const root = await mkdtemp(path.join(os.tmpdir(), "arena-unwatched-servers-"))
  await $`git init -q && git config core.fsmonitor false && git config commit.gpgsign false && git config user.email t@t.test && git config user.name T && git commit -q --allow-empty -m root`
    .cwd(root)
    .quiet()
  await writeFile(
    path.join(root, "opencode.json"),
    JSON.stringify({ formatter: false, lsp: false, watcher: { ignore: [".git"] } }),
  )
  await writeFile(path.join(root, "README.md"), "readme\n")
  await $`git add opencode.json README.md && git commit -q -m base`.cwd(root).quiet()
  return root
}

async function openChat(root: string) {
  const created = await arenaRequest("/api/session", {
    method: "POST",
    headers: headers(root),
    body: JSON.stringify({ location: { directory: root }, model: { providerID: "arena", id: "medium" } }),
  })
  const createdText = await created.text()
  if (!created.ok) throw new Error(`create ${created.status}: ${createdText}`)
  const source = (JSON.parse(createdText) as { data: { id: string } }).data
  const attachedResponse = await arenaRequest(`/arena/sessions/${source.id}`, { headers: headers(root) })
  const attachedText = await attachedResponse.text()
  if (!attachedResponse.ok) throw new Error(`attach ${attachedResponse.status}: ${attachedText}`)
  const attached = JSON.parse(attachedText) as PublicSnapshot
  return { chatID: attached.chat.id, sessionID: source.id }
}

async function startBattle(store: Store, root: string, chatID: string, prompt: string) {
  const admitted = await json<PublicSnapshot>(
    await arenaRequest(`/arena/chats/${chatID}/turns`, {
      method: "POST",
      headers: headers(root),
      body: JSON.stringify({ prompt }),
    }),
  )
  const turnID = admitted.turn!.id
  await waitForTurn(store, turnID, "awaiting_vote").catch(async (cause) => {
    const log = await readFile(`${Global.Path.log}/opencode.log`, "utf8").catch(() => "")
    throw new Error(
      `${cause}\n${log
        .split("\n")
        .filter((l) => l.includes("ERROR"))
        .slice(-20)
        .join("\n")}`,
    )
  })
  return turnID
}

/** Opens a connection and keeps it, as a browser showing a preview does. */
const connect = (port: number) =>
  new Promise<net.Socket | undefined>((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => resolve(socket))
    socket.once("error", () => resolve(undefined))
  })
const listening = async (port: number) => {
  const socket = await connect(port)
  socket?.destroy()
  return socket !== undefined
}
async function stopsListening(port: number, milliseconds: number) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline) {
    if (!(await listening(port))) return true
    await Bun.sleep(100)
  }
  return false
}

const SERVER = `require("http").createServer((_, r) => r.end("ok")).listen(0, "127.0.0.1", function () {
  require("fs").writeFileSync("port.txt", String(this.address().port)) })`

// Windows reports no connections and its shell starts no such server.
test.skipIf(process.platform === "win32")(
  "an unvoted battle's servers stop once its chat goes unwatched, except one still in use, and the vote applies",
  async () => {
    const root = await checkout()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    process.env.OPENCODE_ARENA_PROJECT_SPARES = "0"
    // Shortens the pass; only the unwatched limit below decides when servers stop.
    process.env.OPENCODE_ARENA_IDLE_UNLOAD_MS = "200"
    setStoreForTest(memory.store)
    const router = installOpenRouterStub({
      promptCommands: (text) =>
        text.includes("start a server")
          ? `printf 'work\\n' > work.txt; nohup node -e '${SERVER}' >/dev/null 2>&1 & while [ ! -s port.txt ]; do sleep 0.1; done`
          : undefined,
    })
    let held: net.Socket | undefined
    try {
      const chat = await openChat(root)
      const turnID = await startBattle(memory.store, root, chat.chatID, "start a server")
      const runs = await memory.store.runsForTurn(turnID)
      const portOf = async (side: string) =>
        Number(await readFile(path.join(runs.find((run) => run.side === side)!.worktree, "port.txt"), "utf8"))
      const [a, b] = [await portOf("a"), await portOf("b")]
      held = await connect(a)
      expect(held).toBeDefined()

      // Within the hour both keep running.
      await Bun.sleep(1_500)
      expect([await listening(a), await listening(b)]).toEqual([true, true])

      process.env.OPENCODE_ARENA_UNWATCHED_SERVERS_MS = "1"
      expect(await stopsListening(b, 15_000)).toBe(true)
      expect(await listening(a)).toBe(true)
      held?.destroy()
      expect(await stopsListening(a, 15_000)).toBe(true)

      const shown = await json<PublicSnapshot>(
        await arenaRequest(`/arena/chats/${chat.chatID}`, { headers: headers(root) }),
      )
      expect(shown.turn?.state).toBe("awaiting_vote")
      expect(shown.runs.map((run: { worktreeActive: boolean }) => run.worktreeActive)).toEqual([true, true])
      await json(
        await arenaRequest(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers: headers(root),
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")
      expect(await readFile(path.join(root, "work.txt"), "utf8")).toBe("work\n")
    } finally {
      held?.destroy()
      router.restore()
      setStoreForTest(undefined)
      for (const name of [
        "OPENCODE_ARENA",
        "OPENROUTER_API_KEY",
        "OPENCODE_ARENA_PROJECT_SPARES",
        "OPENCODE_ARENA_IDLE_UNLOAD_MS",
        "OPENCODE_ARENA_UNWATCHED_SERVERS_MS",
      ])
        delete process.env[name]
      await rm(root, { recursive: true, force: true })
    }
  },
  180_000,
)
