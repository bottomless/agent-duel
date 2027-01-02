import { $ } from "bun"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setStoreForTest } from "@/arena/runtime"
import type { Store } from "@/arena/mongo"
import { arenaRequest, installOpenRouterStub, json, memoryStore, type PublicSnapshot } from "./harness"

export const headers = (directory: string) => ({
  "content-type": "application/json",
  "x-opencode-directory": directory,
})
const ENV = [
  "OPENCODE_ARENA",
  "OPENROUTER_API_KEY",
  "OPENCODE_ARENA_PROJECT_SPARES",
  "OPENCODE_ARENA_DISK_RETRY_MS",
  "OPENCODE_ARENA_DISK_HEADROOM_BYTES",
]
const roots: string[] = []

export async function cleanup() {
  setStoreForTest(undefined)
  for (const name of ENV) delete process.env[name]
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
}

const WORK = `printf 'work\\n' > "work-$(basename "$PWD").txt"`

/** A project with one chat; `command` is what each contestant runs for the prompt of `start`. */
export async function setup(options: { readonly command?: string; readonly store?: Store } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "arena-storage-e2e-"))
  roots.push(root)
  await $`git init -q && git config core.fsmonitor false && git config commit.gpgsign false && git config user.email t@t.test && git config user.name T && git commit -q --allow-empty -m root`
    .cwd(root)
    .quiet()
  await writeFile(
    path.join(root, "opencode.json"),
    JSON.stringify({ formatter: false, lsp: false, watcher: { ignore: [".git"] } }),
  )
  await writeFile(path.join(root, "README.md"), "readme\n")
  await $`git add opencode.json README.md && git commit -q -m base`.cwd(root).quiet()
  await writeFile(path.join(root, ".git/info/exclude"), "\ndeps/\n", { flag: "a" })
  await mkdir(path.join(root, "deps/pkg"), { recursive: true })
  await writeFile(path.join(root, "deps/pkg/index.js"), "module.exports = 1\n")
  const store = options.store ?? memoryStore().store
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENROUTER_API_KEY = "test-openrouter-key"
  process.env.OPENCODE_ARENA_PROJECT_SPARES = "0"
  process.env.OPENCODE_ARENA_DISK_RETRY_MS = "50"
  setStoreForTest(store)
  const router = installOpenRouterStub({
    promptCommands: (text) => (text.includes("task") ? (options.command ?? WORK) : undefined),
  })
  const created = await arenaRequest("/api/session", {
    method: "POST",
    headers: headers(root),
    body: JSON.stringify({ location: { directory: root }, model: { providerID: "arena", id: "medium" } }),
  })
  const source = (await json<{ data: { id: string } }>(created)).data
  const attached = await json<PublicSnapshot>(
    await arenaRequest(`/arena/sessions/${source.id}`, { headers: headers(root) }),
  )
  return { root, store, router, chatID: attached.chat.id, sessionID: source.id }
}

export async function start(store: Store, root: string, chatID: string) {
  const admitted = await json<PublicSnapshot>(
    await arenaRequest(`/arena/chats/${chatID}/turns`, {
      method: "POST",
      headers: headers(root),
      body: JSON.stringify({ prompt: "task" }),
    }),
  )
  return admitted.turn!.id
}
