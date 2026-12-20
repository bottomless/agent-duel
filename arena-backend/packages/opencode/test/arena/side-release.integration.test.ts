// The MCP servers a contestant starts, once its side finishes, through the real routes, a real stdio
// server and a stubbed OpenRouter. It builds its own checkout instead of using the shared fixtures.
import { $ } from "bun"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { setStoreForTest } from "@/arena/runtime"
import type { Store } from "@/arena/mongo"
import {
  arenaRequest,
  installOpenRouterStub,
  json,
  memoryStore,
  type PublicSnapshot,
  shownRevision,
  waitForTurn,
} from "./harness"

const headers = (directory: string) => ({ "content-type": "application/json", "x-opencode-directory": directory })
const SERVER = path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")

async function checkout(started: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "arena-side-release-"))
  await $`git init -q && git config core.fsmonitor false && git config commit.gpgsign false && git config user.email t@t.test && git config user.name T && git commit -q --allow-empty -m root`
    .cwd(root)
    .quiet()
  await writeFile(
    path.join(root, "opencode.json"),
    JSON.stringify({
      formatter: false,
      lsp: false,
      watcher: { ignore: [".git"] },
      mcp: {
        fixture: {
          type: "local",
          command: ["sh", "-c", `echo "$$ $PWD" >> '${started}'; exec '${process.execPath}' '${SERVER}'`],
        },
      },
    }),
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

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.skipIf(process.platform === "win32")(
  "a finished side's MCP servers end before the vote, its dev server runs on, and a reply starts them again",
  async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "arena-side-release-log-"))
    const started = path.join(outside, "started.txt")
    const root = await checkout(started)
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    process.env.OPENCODE_ARENA_PROJECT_SPARES = "0"
    setStoreForTest(memory.store)
    const router = installOpenRouterStub({
      promptCommands: (text) =>
        text.includes("start a server")
          ? `printf 'work\\n' > work.txt; nohup node -e 'require("http").createServer().listen(0); require("fs").writeFileSync("pid.txt", String(process.pid))' >/dev/null 2>&1 & while [ ! -s pid.txt ]; do sleep 0.1; done`
          : undefined,
    })
    const devServers: number[] = []
    /** Every MCP server started in one of these folders so far. */
    const serversIn = async (directories: readonly string[]) =>
      (await readFile(started, "utf8").catch(() => ""))
        .split("\n")
        .filter((line) => directories.some((directory) => line.endsWith(path.basename(directory))))
        .map((line) => Number(line.split(" ")[0]))
    const ended = async (pids: readonly number[]) => {
      const deadline = Date.now() + 10_000
      while (pids.some(alive) && Date.now() < deadline) await Bun.sleep(50)
      return !pids.some(alive)
    }
    try {
      const chat = await openChat(root)
      const turnID = await startBattle(memory.store, root, chat.chatID, "start a server")
      const worktrees = (await memory.store.runsForTurn(turnID)).map((run) => run.worktree)
      for (const worktree of worktrees) devServers.push(Number(await readFile(path.join(worktree, "pid.txt"), "utf8")))

      const first = await serversIn(worktrees)
      expect(first.length).toBeGreaterThanOrEqual(2)
      expect(await ended(first)).toBe(true)
      // Nothing opens the folders again while the battle waits.
      await Bun.sleep(1_000)
      expect(await serversIn(worktrees)).toEqual(first)
      expect(devServers.map(alive)).toEqual([true, true])

      const before = Date.now()
      await json(
        await arenaRequest(`/arena/turns/${turnID}/reply`, {
          method: "POST",
          headers: headers(root),
          body: JSON.stringify({ prompt: "follow up", target: "both" }),
        }),
      )
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const turn = await memory.store.turn(turnID)
        if (turn?.state === "awaiting_vote" && turn.transitionTimestamps.awaiting_vote!.getTime() > before) break
        await Bun.sleep(50)
      }
      expect((await memory.store.runsForTurn(turnID)).map((run) => run.runState)).toEqual(["complete", "complete"])
      const second = await serversIn(worktrees)
      expect(second.length).toBeGreaterThan(first.length)
      expect(await ended(second)).toBe(true)
      expect(devServers.map(alive)).toEqual([true, true])

      const revision = await shownRevision(turnID, headers(root))
      await json(
        await arenaRequest(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers: headers(root),
          body: JSON.stringify({ vote: "a", context: { revision, early: false } }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")
      expect(await readFile(path.join(root, "work.txt"), "utf8")).toBe("work\n")
    } finally {
      for (const pid of devServers.filter(alive)) process.kill(pid)
      router.restore()
      setStoreForTest(undefined)
      for (const name of ["OPENCODE_ARENA", "OPENROUTER_API_KEY", "OPENCODE_ARENA_PROJECT_SPARES"])
        delete process.env[name]
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  },
  180_000,
)
