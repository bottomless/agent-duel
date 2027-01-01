import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import path from "node:path"

const previous = {
  OPENCODE_ARENA: process.env.OPENCODE_ARENA,
  OPENCODE_DB: process.env.OPENCODE_DB,
  PASEO_HOME: process.env.PASEO_HOME,
}
let originalFetch: typeof globalThis.fetch | undefined

afterEach(async () => {
  if (originalFetch) globalThis.fetch = originalFetch
  originalFetch = undefined
  const [{ ArenaRuntime }, credentials] = await Promise.all([import("@/arena/runtime"), import("@/arena/credentials")])
  await ArenaRuntime.closeStore()
  credentials.setArenaCredentials(undefined)
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

function sse(...chunks: object[]) {
  const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
  return new Response(`${lines.join("")}data: [DONE]\n`, { headers: { "content-type": "text/event-stream" } })
}

/** Both sides of a battle run the prompt's commands, one per step, then answer. `SIDE` becomes "a" or "b". */
const battles: Record<string, readonly string[]> = {
  "Change several files.": [
    "echo changed > one.txt",
    "echo changed > docs/two.txt; mkdir added; echo new > added/file.txt",
    "echo changed > crlf.txt; rm unsaved.txt",
  ],
  "Change them again.": ["echo again > one.txt", "echo again > docs/two.txt"],
  "Redraw the art.": ["echo first SIDE > edited.psd; git commit -qam first; echo new SIDE > added.psd"],
  "Redraw it once more.": ["echo second SIDE > edited.psd"],
}

/** A chat on a new project with these files committed. */
async function openProject(committed: Record<string, string>, gitConfig: Record<string, string> = {}) {
  const [{ Server }, { ArenaRuntime }, credentials] = await Promise.all([
    import("@/server/server"),
    import("@/arena/runtime"),
    import("@/arena/credentials"),
  ])
  // The preload removes this folder, retrying while Windows still holds the store's files.
  const home = await realpath(await mkdtemp(path.join(path.dirname(process.env.XDG_DATA_HOME!), "rewind-")))
  const directory = path.join(home, "project")
  await mkdir(path.join(directory, "docs"), { recursive: true })
  await $`git init -q -b main`.cwd(directory).quiet()
  await $`git config user.email test@example.com`.cwd(directory).quiet()
  await $`git config user.name test`.cwd(directory).quiet()
  // The assertions compare bytes, even where Git's own default is core.autocrlf=true.
  await $`git config core.autocrlf false`.cwd(directory).quiet()
  for (const [name, value] of Object.entries(gitConfig)) await $`git config ${name} ${value}`.cwd(directory).quiet()
  for (const [file, text] of Object.entries(committed)) await writeFile(path.join(directory, file), text)
  await $`git add .`.cwd(directory).quiet()
  await $`git commit -qm initial`.cwd(directory).quiet()

  let draws = 0
  originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    if (url.origin !== "https://control.test") return originalFetch!(input, init)
    const request = new Request(input, init)
    if (url.pathname === "/api/arena/assignments") {
      const body = (await request.json()) as { action: string; decision?: string }
      if (body.action === "create") draws++
      const ids = [`a-${draws}`, `b-${draws}`]
      return body.action === "create"
        ? Response.json({ assignments: ids.map((assignmentID) => ({ assignmentID })), decided: false })
        : Response.json({
            decision: body.decision,
            assignments: ids.map((assignmentID) => ({ assignmentID, model: `model-${assignmentID[0]}` })),
          })
    }
    if (url.pathname === "/api/arena/comparison")
      return Response.json({ provider: "test", choices: [{ message: { content: "comparison" } }] })
    if (url.pathname.includes("research")) {
      const count = ((await request.json().catch(() => ({}))) as { records?: unknown[] }).records?.length ?? 0
      return Response.json({ received: count, stored: count })
    }
    const { messages = [] } = (await request.json()) as { messages?: { role?: string; content?: unknown }[] }
    const asked = messages.findLastIndex((message) => message.role === "user")
    const step = messages.slice(asked).filter((message) => message.role === "tool").length
    const prompt = JSON.stringify(messages[asked]?.content ?? "")
    const command = Object.entries(battles).find(([text]) => prompt.includes(text))?.[1][step]
    const id = crypto.randomUUID()
    if (!command) return sse({ id, choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] })
    const side = request.headers.get("x-arena-assignment-id")!.slice(0, 1)
    const args = { command: command.replaceAll("SIDE", side), description: "Change files" }
    const call = {
      index: 0,
      id: `call-${id}`,
      type: "function",
      function: { name: "shell", arguments: JSON.stringify(args) },
    }
    return sse(
      { id, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] },
      { id, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    )
  }) as typeof globalThis.fetch

  const token = "rewind-files-token"
  credentials.setArenaCredentials({
    mode: "hosted",
    token: "test-token",
    controlPlaneUrl: "https://control.test",
    researchPartition: "test",
    researchAccountID: "acct-test",
    controlTokenHash: credentials.hashArenaControlToken(token),
  })
  process.env.PASEO_HOME = home
  process.env.OPENCODE_ARENA = "1"
  delete process.env.OPENCODE_DB
  const app = Server.Default().app
  const send = async (route: string, body?: object) => {
    const response = await app.request(route, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        "x-paseo-control-token": token,
        "x-opencode-directory": directory,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${route}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : undefined
  }

  const session = (await send("/api/session", {
    location: { directory },
    model: { providerID: "arena", id: "medium" },
  })) as { data: { id: string } }
  const chat = (await send(`/arena/sessions/${session.data.id}`)) as { chat: { id: string } }
  const store = await ArenaRuntime.store()
  const reach = async (turnID: string, state: string) => {
    const deadline = Date.now() + 40_000
    while ((await store.turn(turnID))?.state !== state) {
      if (Date.now() > deadline) throw new Error(`The battle is ${(await store.turn(turnID))?.state}, not ${state}`)
      await Bun.sleep(50)
    }
  }
  const battle = async (prompt: string, reply?: string) => {
    const started = (await send(`/arena/chats/${chat.chat.id}/turns`, { prompt, autoAccept: true })) as {
      turn: { id: string }
    }
    await reach(started.turn.id, "awaiting_vote")
    if (reply) {
      const finished = async () => (await store.turn(started.turn.id))!.transitionTimestamps.awaiting_vote!.getTime()
      const before = await finished()
      await send(`/arena/turns/${started.turn.id}/reply`, { prompt: reply, target: "both" })
      const deadline = Date.now() + 40_000
      while ((await finished()) === before && Date.now() < deadline) await Bun.sleep(50)
      await reach(started.turn.id, "awaiting_vote")
    }
    const revision = (await store.turn(started.turn.id))!.decisionRevision ?? 0
    await send(`/arena/turns/${started.turn.id}/vote`, { vote: "a", context: { revision, early: false } })
    await reach(started.turn.id, "complete")
    return (await store.turn(started.turn.id))!.canonicalUserMessageID!
  }
  const read = (file: string) => readFile(path.join(directory, file), "utf8").catch(() => undefined)
  const rewind = (messageID: string) => send(`/api/session/${session.data.id}/revert/stage`, { messageID })
  return { directory, battle, read, rewind }
}

test("rewinding past two battles restores every file their winners changed", async () => {
  const committed = {
    ".gitattributes": "crlf.txt text eol=crlf\n",
    "one.txt": "one\n",
    "docs/two.txt": "two\n",
    // Git holds this one with LF, as it does every text file under Git for Windows' default `core.autocrlf=true`.
    "crlf.txt": "first\r\nsecond\r\n",
  }
  const { directory, battle, read, rewind } = await openProject(committed)
  const original = { ...committed, "unsaved.txt": "not committed\n" }
  await writeFile(path.join(directory, "unsaved.txt"), original["unsaved.txt"])

  const first = await battle("Change several files.")
  const second = await battle("Change them again.")
  expect(await read("one.txt")).toBe("again\n")
  expect(await read("added/file.txt")).toBe("new\n")

  // Back to the second prompt first: only that battle's changes go.
  await rewind(second)
  expect(await read("one.txt")).toBe("changed\n")
  expect(await read("docs/two.txt")).toBe("changed\n")

  await rewind(first)
  for (const [file, text] of Object.entries(original)) expect(await read(file)).toBe(text)
  expect(await read("added/file.txt")).toBeUndefined()
}, 120_000)

/**
 * What Git LFS does, for machines without it. `clean` stores the file in the repository it runs in and gives Git
 * a pointer, `smudge` turns a pointer back into the file and fails when that repository doesn't hold it.
 */
const STAND_IN = `
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
const repository = path.resolve(execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim())
const stored = (oid) => path.join(repository, "lfs/objects", oid.slice(0, 2), oid.slice(2, 4), oid)
const input = readFileSync(0)
if (process.argv[2] === "clean") {
  const oid = createHash("sha256").update(input).digest("hex")
  mkdirSync(path.dirname(stored(oid)), { recursive: true })
  writeFileSync(stored(oid), input)
  console.log("version https://git-lfs.github.com/spec/v1\\noid sha256:" + oid + "\\nsize " + input.length)
} else process.stdout.write(readFileSync(stored(/sha256:([0-9a-f]{64})/.exec(input.toString())[1])))
`

test("a vote brings the winner's Git LFS files", async () => {
  const folder = await mkdtemp(path.join(path.dirname(process.env.XDG_DATA_HOME!), "stand-in-"))
  const script = path.join(folder, "stand-in.mjs")
  await writeFile(script, STAND_IN)
  const filter = (name: string) => `"${process.execPath}" "${script}" ${name}`.replaceAll("\\", "/")
  const { directory, battle, read } = await openProject(
    { ".gitattributes": "*.psd filter=stand-in -text\n", "edited.psd": "old\n" },
    {
      "filter.stand-in.clean": filter("clean"),
      "filter.stand-in.smudge": filter("smudge"),
      "filter.stand-in.required": "true",
    },
  )
  await battle("Redraw the art.", "Redraw it once more.")
  expect(await read("edited.psd")).toBe("second a\n")
  expect(await read("added.psd")).toBe("new a\n")
  // A push also sends what the file held in the winner's first commit.
  expect(await $`git cat-file --filters HEAD:edited.psd`.cwd(directory).quiet().text()).toBe("first a\n")
}, 120_000)
