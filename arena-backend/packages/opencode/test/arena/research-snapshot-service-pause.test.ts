import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  freezeServiceVolumes,
  resumeLeftPaused,
  type DockerRunner,
  type PlannedContainer,
} from "../../src/arena/research-snapshot/service-data"

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
})

async function directory() {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-duel-service-pause-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const ID = { a: "a".repeat(64), b: "b".repeat(64), c: "c".repeat(64) }

function planned(id: string, index: number, runImage = "image", from = `volume-${index}`): PlannedContainer {
  return {
    id,
    paused: false,
    runImage,
    record: { image: runImage, compose: { origin: "project", service: `s${index}`, directory: "", files: [] } },
    mounts: [{ index, type: "volume", destination: "/data", from }],
    omitted: [],
  }
}

/** Docker's own rules for pausing, with a failure to inject per command. */
function fakeDocker(paused: Set<string>, fail: (command: string, id: string) => Error | undefined | void = () => undefined) {
  const calls: string[] = []
  const docker: DockerRunner = {
    async run(args) {
      const [command] = args
      if (command === "run") {
        calls.push(args.at(-1)!.startsWith("du") ? "measure" : "copy")
        return args.at(-1)!.replace(/^du -sk /, "").split(" ").map((source) => `4\t${source}`).join("\n")
      }
      if (command === "inspect") {
        const ids = args.slice(args.indexOf("-f") + 2)
        const error = fail("inspect", ids[0]!)
        if (error) throw error
        return args.includes("{{.State.Paused}}") ? `${paused.has(ids[0]!)}\n` : ids.map((id) => `${id} ${paused.has(id)}`).join("\n")
      }
      if (command === "pause" || command === "unpause") {
        expect(args).toHaveLength(2)
        const id = args[1]!
        calls.push(`${command} ${id[0]}`)
        const error = fail(command, id)
        if (error) throw error
        if (command === "pause" ? paused.has(id) : !paused.has(id)) throw new Error(`Container ${id} is ${command === "pause" ? "already" : "not"} paused`)
        if (command === "pause") paused.add(id)
        else paused.delete(id)
      }
      return ""
    },
    stream: async () => 0,
  }
  return { docker, calls }
}

const plan = [planned(ID.a, 0), planned(ID.b, 1), planned(ID.c, 2)]

test("resumes the first container when the second one's pause fails", async () => {
  const paused = new Set<string>()
  const { docker, calls } = fakeDocker(paused, (command, id) => (command === "pause" && id === ID.b ? new Error("cannot pause") : undefined))
  const pauses = await directory()
  const frozen = await freezeServiceVolumes(plan, docker, undefined, undefined, pauses)
  expect(paused.size).toBe(0)
  expect(calls).toContain("unpause a")
  expect(calls).not.toContain("pause c")
  expect(calls).not.toContain("copy")
  expect(frozen.copied).toEqual([])
  expect([...frozen.omitted.values()]).toEqual(["copy_failed", "copy_failed", "copy_failed"])
  expect(await readdir(pauses)).toEqual([])
})

test("resumes a container whose pause timed out and happened afterwards", async () => {
  const paused = new Set<string>()
  const { docker } = fakeDocker(paused, (command, id) => {
    if (command !== "pause" || id !== ID.b) return
    // Docker carries the request out after its client was stopped, and after the first resume.
    setTimeout(() => paused.add(id), 200)
    return new Error("Command failed: docker pause")
  })
  await freezeServiceVolumes(plan, docker)
  await Bun.sleep(300)
  expect(paused.size).toBe(0)
})

test("one container that cannot be resumed at first holds back no other", async () => {
  const paused = new Set<string>()
  let refused = 0
  const { docker } = fakeDocker(paused, (command, id) => (command === "unpause" && id === ID.a && refused++ < 2 ? new Error("busy") : undefined))
  const frozen = await freezeServiceVolumes(plan, docker)
  expect(refused).toBe(3)
  expect(paused.size).toBe(0)
  expect(frozen.copied).toHaveLength(3)
})

test("never resumes a container the person paused, before the plan or just before the pause", async () => {
  const paused = new Set([ID.a])
  const { docker, calls } = fakeDocker(paused)
  const frozen = await freezeServiceVolumes([{ ...plan[0]!, paused: true }, plan[1]!], docker)
  expect(frozen.copied).toHaveLength(2)
  expect([...paused]).toEqual([ID.a])
  expect(calls.filter((call) => call.endsWith(" a"))).toEqual([])

  // Listed as running, paused by the person since.
  const later = fakeDocker(new Set([ID.a]))
  await freezeServiceVolumes([plan[0]!, plan[1]!], later.docker)
  expect(later.calls.filter((call) => call.endsWith(" a"))).toEqual([])
})

test("stops pausing at the time limit and resumes what it paused", async () => {
  const paused = new Set<string>()
  const { docker, calls } = fakeDocker(paused)
  const slow: DockerRunner = {
    ...docker,
    run: async (args, timeout) => {
      if (args[0] === "pause") await Bun.sleep(60)
      return docker.run(args, timeout)
    },
  }
  const frozen = await freezeServiceVolumes(plan, slow, { bytes: 1024 * 1024, pauseMs: 50 })
  expect(calls.filter((call) => call.startsWith("pause"))).toEqual(["pause a"])
  expect(paused.size).toBe(0)
  expect(new Set(frozen.omitted.values())).toEqual(new Set(["too_slow"]))
})

test("resumes what a stopped engine left paused, and only that", async () => {
  const pauses = await directory()
  const paused = new Set([ID.a, ID.b, ID.c])
  const { docker } = fakeDocker(paused)
  const gone = Bun.spawnSync(["true"]).pid
  await writeFile(path.join(pauses, "crashed.json"), JSON.stringify({ pid: gone, containers: [ID.a] }))
  // Another engine that is still in the middle of its copy.
  await writeFile(path.join(pauses, "other.json"), JSON.stringify({ pid: process.ppid, containers: [ID.b] }))
  await writeFile(path.join(pauses, "cut.json"), '{"pid":')
  expect(await resumeLeftPaused(pauses, docker)).toBe(true)
  expect([...paused]).toEqual([ID.b, ID.c])
  expect(await readdir(pauses)).toEqual(["other.json"])

  // Docker does not answer: the file stays for the next try.
  await writeFile(path.join(pauses, "crashed.json"), JSON.stringify({ pid: gone, containers: [ID.c] }))
  const silent = fakeDocker(paused, () => new Error("Cannot connect to the Docker daemon"))
  expect(await resumeLeftPaused(pauses, silent.docker)).toBe(false)
  expect((await readdir(pauses)).sort()).toEqual(["crashed.json", "other.json"])
})

const image = "redis:7.2"
const hasImage = (await $`docker image inspect ${image}`.quiet().nothrow()).exitCode === 0

test.skipIf(!hasImage)(
  "with real containers, a failed pause leaves the first running and a paused one paused",
  async () => {
    const names = ["one", "two", "held"].map((name) => `agent-duel-test-${name}-${randomUUID().slice(0, 8)}`)
    cleanups.push(() => $`docker rm -f -v ${names}`.quiet().nothrow())
    const ids = await Promise.all(names.map(async (name) => (await $`docker run -d --name ${name} ${image}`.quiet().text()).trim()))
    await $`docker pause ${names[2]}`.quiet()
    const state = async () => (await $`docker inspect -f {{.State.Paused}} ${names}`.quiet().text()).trim().split("\n")
    const imageID = (await $`docker image inspect -f {{.Id}} ${image}`.quiet().text()).trim()
    const volume = async (id: string) => (await $`docker inspect -f ${"{{range .Mounts}}{{.Name}}{{end}}"} ${id}`.quiet().text()).trim()
    const containers = await Promise.all(ids.map(async (id, index) => ({ ...planned(id, index, imageID, await volume(id)), paused: index === 2 })))
    let broken = true
    const seen: string[][] = []
    const docker: DockerRunner = {
      async run(args) {
        if (args[0] === "run" && args.at(-1)!.startsWith("cp")) seen.push(await state())
        // The second pause reaches Docker, but its client reports a failure, like one that timed out.
        const text = await $`docker ${args}`.quiet().text()
        if (broken && args[0] === "pause" && args[1] === ids[1]) throw new Error("Command failed: docker pause")
        return text
      },
      stream: async () => 0,
    }
    await freezeServiceVolumes(containers, docker)
    expect(await state()).toEqual(["false", "false", "true"])
    expect(seen).toEqual([])

    broken = false
    const frozen = await freezeServiceVolumes(containers, docker)
    cleanups.push(() => $`docker volume rm -f ${frozen.copied.map((entry) => entry.volume)}`.quiet().nothrow())
    expect(frozen.copied).toHaveLength(3)
    // Every one was paused for every copy.
    expect(seen).toEqual(Array.from({ length: 3 }, () => ["true", "true", "true"]))
    expect(await state()).toEqual(["false", "false", "true"])
  },
  60_000,
)
