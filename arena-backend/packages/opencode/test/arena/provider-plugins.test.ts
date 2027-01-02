import { afterAll, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "provider-plugins-")))
process.env.PASEO_HOME = home
process.env.OPENCODE_ARENA = "1"
afterAll(() => rm(home, { recursive: true, force: true }))

const { Server } = await import("@/server/server")
const { hashArenaControlToken, setArenaCredentials } = await import("@/arena/credentials")

// Every chat runs on Arena's provider, so the engine loads no gateway or local-server provider.
test("gateway and local-server provider plugins stay off", async () => {
  const directory = await mkdtemp(path.join(home, "project-"))
  setArenaCredentials({
    mode: "hosted",
    token: "test",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: hashArenaControlToken("control"),
    researchAccountID: "account",
    researchPartition: "partition",
  })
  const app = Server.Default().app
  const headers = { "x-paseo-control-token": "control", "x-opencode-directory": directory }
  const created = await app.request("/api/session", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ location: { directory }, model: { providerID: "arena", id: "medium" } }),
  })
  expect(created.status).toBe(200)
  // The list stays empty until the project's plugins are loaded, then holds all of them.
  const list = async (): Promise<string[]> => {
    const { data } = await (await app.request("/api/plugin", { headers })).json()
    if (data.length) return data.map((plugin: { id: string }) => plugin.id)
    await Bun.sleep(20)
    return list()
  }
  const listed = await list()
  expect(listed).toContain("opencode.provider.openrouter")
  const off = ["bifrost", "kong", "litellm", "lmstudio", "ollama", "portkey", "vllm"]
  expect(off.filter((id) => listed.includes(`opencode.provider.${id}`))).toEqual([])
}, 30_000)
