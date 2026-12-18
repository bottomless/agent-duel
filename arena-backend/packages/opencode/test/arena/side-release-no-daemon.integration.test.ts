// A finished side's folder when the process daemon cannot start, so its shell commands run in the folder
// itself, through the real routes and a stubbed OpenRouter. It builds its own checkout instead of using the
// shared fixtures.
import { $ } from "bun"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setStoreForTest } from "@/arena/runtime"
import { arenaRequest, installOpenRouterStub, json, memoryStore, type PublicSnapshot, waitForTurn } from "./harness"

const headers = (directory: string) => ({ "content-type": "application/json", "x-opencode-directory": directory })
const ENV = ["OPENCODE_ARENA", "OPENROUTER_API_KEY", "OPENCODE_ARENA_PROJECT_SPARES", "OPENCODE_PTY_BIN"]

// The process daemon is one per test process and starts with its first command, so a run with other files
// has one already. The test runs again in a process of its own, where it can never start.
const OWN_PROCESS = "ARENA_TEST_OWN_PROCESS"

async function inOwnProcess() {
  const child = Bun.spawn(["bun", "test", "--timeout", "180000", import.meta.path], {
    cwd: path.join(import.meta.dir, "../.."),
    env: { ...process.env, [OWN_PROCESS]: "1" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [output, exit] = await Promise.all([new Response(child.stderr).text(), child.exited])
  if (exit !== 0)
    throw new Error(
      output
        .split("\n")
        .filter((line) => !line.startsWith("["))
        .slice(-40)
        .join("\n"),
    )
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
  "a finished side keeps its folder open while a dev server the folder started itself runs",
  async () => {
    if (process.env[OWN_PROCESS] !== "1") return inOwnProcess()
    const root = await mkdtemp(path.join(os.tmpdir(), "arena-side-no-daemon-"))
    await $`git init -q && git config core.fsmonitor false && git config commit.gpgsign false && git config user.email t@t.test && git config user.name T && git commit -q --allow-empty -m root`
      .cwd(root)
      .quiet()
    await writeFile(
      path.join(root, "opencode.json"),
      JSON.stringify({ formatter: false, lsp: false, watcher: { ignore: [".git"] } }),
    )
    await $`git add opencode.json && git commit -q -m base`.cwd(root).quiet()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    process.env.OPENCODE_ARENA_PROJECT_SPARES = "0"
    process.env.OPENCODE_PTY_BIN = path.join(root, "missing-opencode-pty")
    setStoreForTest(memory.store)
    const router = installOpenRouterStub({
      promptCommands: (text) =>
        text.includes("start a server")
          ? {
              command: `exec node -e 'require("http").createServer().listen(0, () => require("fs").writeFileSync("pid.txt", String(process.pid)))'`,
              background: true,
            }
          : undefined,
    })
    const servers: number[] = []
    try {
      const created = await json<{ data: { id: string } }>(
        await arenaRequest("/api/session", {
          method: "POST",
          headers: headers(root),
          body: JSON.stringify({ location: { directory: root }, model: { providerID: "arena", id: "medium" } }),
        }),
      )
      const chatID = (
        await json<PublicSnapshot>(await arenaRequest(`/arena/sessions/${created.data.id}`, { headers: headers(root) }))
      ).chat.id
      const turnID = (
        await json<PublicSnapshot>(
          await arenaRequest(`/arena/chats/${chatID}/turns`, {
            method: "POST",
            headers: headers(root),
            body: JSON.stringify({ prompt: "start a server" }),
          }),
        )
      ).turn!.id
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      for (const run of await memory.store.runsForTurn(turnID)) {
        servers.push(Number(await readFile(path.join(run.worktree, "pid.txt"), "utf8")))
      }
      expect(servers).toHaveLength(2)
      // Started by this server rather than a daemon, so closing the folder would end them.
      for (const pid of servers) expect(Number((await $`ps -o ppid= -p ${pid}`.text()).trim())).toBe(process.pid)
      // The release of a finished side does not wait for the folder to close.
      await Bun.sleep(2_000)
      expect(servers.map(alive)).toEqual([true, true])
    } finally {
      for (const pid of servers.filter(alive)) process.kill(pid)
      router.restore()
      setStoreForTest(undefined)
      for (const name of ENV) delete process.env[name]
      await rm(root, { recursive: true, force: true })
    }
  },
  180_000,
)
