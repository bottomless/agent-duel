import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { SnapshotInputs } from "../../src/arena/research-snapshot/inputs"
import { zstdChunks } from "../../src/arena/research-snapshot/inputs-archive"
import {
  exportServices,
  freezeServiceData,
  planServiceData,
  publishedPorts,
  SERVICES_RECORD_NAME,
  servicesSource,
  type InspectedContainer,
  type ServicesRecord,
} from "../../src/arena/research-snapshot/service-data"

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
})

async function directory() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "agent-duel-service-data-")))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const IMAGE_ID = `sha256:${"a".repeat(64)}`

function container(input: {
  readonly workingDir: string
  readonly mounts: InspectedContainer["Mounts"]
  readonly service?: string
  readonly running?: boolean
  readonly paused?: boolean
  readonly name?: string
  readonly project?: string
  readonly dependsOn?: string
}): InspectedContainer {
  return {
    Id: randomUUID().replaceAll("-", "").padEnd(64, "0"),
    Name: `/${input.name ?? `app-${input.service ?? "db"}-1`}`,
    Image: IMAGE_ID,
    State: { Running: input.running ?? true, Paused: input.paused ?? false },
    Config: {
      Image: "mongo:7",
      Labels: {
        "com.docker.compose.project": input.project ?? "app",
        ...(input.dependsOn ? { "com.docker.compose.depends_on": input.dependsOn } : {}),
        "com.docker.compose.project.working_dir": input.workingDir,
        "com.docker.compose.service": input.service ?? "db",
        "com.docker.compose.project.config_files": path.join(input.workingDir, "compose.yml"),
      },
    },
    Mounts: input.mounts,
  }
}

test("plans the writable data of the project's compose services and names what it leaves out", async () => {
  const checkout = await directory()
  await mkdir(path.join(checkout, "data", "redis"), { recursive: true })
  await mkdir(path.join(checkout, "src"), { recursive: true })
  await mkdir(path.join(checkout, ".ssh"), { recursive: true })
  const outside = await directory()
  // The real layout: `<pool>/<name>`, two levels under the isolated root.
  const worktree = path.join(checkout, ".agent-duel", "worktrees", "2e3ad008fd011880", "generation-1-a")
  await mkdir(path.join(worktree, "data"), { recursive: true })
  const ignored = async (relative: string) => relative.startsWith("data")

  const plan = await planServiceData(
    [
      container({
        workingDir: checkout,
        mounts: [
          { Type: "volume", Name: "app_mongo", Destination: "/data/db", RW: true },
          { Type: "volume", Name: "app_modules", Destination: "/app/node_modules", RW: true },
          { Type: "bind", Source: path.join(checkout, "data", "redis"), Destination: "/data", RW: true },
          { Type: "bind", Source: path.join(checkout, "src"), Destination: "/app/src", RW: true },
          {
            Type: "bind",
            Source: path.join(checkout, "init.js"),
            Destination: "/docker-entrypoint-initdb.d/init.js",
            RW: false,
          },
          { Type: "bind", Source: path.join(checkout, ".ssh"), Destination: "/root/.ssh", RW: true },
          { Type: "bind", Source: outside, Destination: "/backup", RW: true },
          { Type: "tmpfs", Destination: "/tmp", RW: true },
        ],
      }),
      container({
        workingDir: outside,
        mounts: [{ Type: "volume", Name: "other", Destination: "/data/db", RW: true }],
      }),
      container({
        workingDir: checkout,
        running: false,
        mounts: [{ Type: "volume", Name: "stopped", Destination: "/data/db", RW: true }],
      }),
      container({
        workingDir: worktree,
        service: "cache",
        name: "shop-cache",
        mounts: [{ Type: "bind", Source: path.join(worktree, "data"), Destination: "/data", RW: true }],
      }),
    ],
    checkout,
    (relative) => relative.split("/").includes(".ssh"),
    ignored,
  )

  expect(plan).toHaveLength(2)
  const [project, agent] = plan
  // Generated or set by the compose file: a restore gives the container the name agents saw.
  expect(project!.record.name).toBe("app-db-1")
  expect(agent!.record.name).toBe("shop-cache")
  expect(project!.record.compose).toEqual({ origin: "project", project: "app", service: "db", directory: "", files: ["compose.yml"] })
  expect(project!.mounts.map(({ type, destination, path }) => ({ type, destination, path }))).toEqual([
    { type: "volume", destination: "/data/db", path: undefined },
    { type: "bind", destination: "/data", path: "data/redis" },
  ])
  expect(project!.omitted).toEqual([
    { type: "volume", destination: "/app/node_modules", omitted: "regenerable" },
    { type: "bind", destination: "/app/src", path: "src", omitted: "tracked_by_git" },
    { type: "bind", destination: "/root/.ssh", path: ".ssh", omitted: "denied_path" },
    { type: "bind", destination: "/backup", omitted: "outside_project" },
  ])
  // A path outside the project never leaves the machine, not even in the record.
  expect(JSON.stringify(project!.omitted)).not.toContain(outside)
  expect(agent!.record.compose).toEqual({ origin: "agent", project: "app", service: "cache", directory: "", files: ["compose.yml"] })
  expect(agent!.mounts.map((mount) => mount.path)).toEqual(["data"])
})

test("keeps every running service of the project, also those without data, in each of its compose projects", async () => {
  const checkout = await directory()
  const data = (name: string) => [{ Type: "volume", Name: name, Destination: "/data", RW: true }]
  const plan = await planServiceData(
    [
      container({ workingDir: checkout, service: "worker", mounts: data("jobs"), dependsOn: "db:service_healthy:false,queue:service_started:true" }),
      container({ workingDir: checkout, service: "queue", mounts: [], dependsOn: "broker:service_started:false" }),
      container({ workingDir: checkout, service: "broker", mounts: [] }),
      // The person paused it: a restore starts it paused too.
      container({ workingDir: checkout, service: "db", mounts: data("db"), paused: true }),
      // A background worker holds no data and nothing depends on it, but it ran.
      container({ workingDir: checkout, service: "web", mounts: [], dependsOn: "db:service_started:false" }),
      container({ workingDir: checkout, service: "stopped", mounts: [], running: false }),
      // The same service name in another of the project's compose projects is another container.
      container({ workingDir: checkout, project: "other", service: "broker", mounts: [] }),
    ],
    checkout,
    () => false,
    async () => true,
  )
  expect(plan.map(({ record }) => `${record.compose.project}/${record.compose.service}`)).toEqual(["app/worker", "app/db", "app/queue", "app/broker", "app/web", "other/broker"])
  expect(plan.slice(2).every(({ mounts, omitted }) => !mounts.length && !omitted.length)).toBe(true)
  expect(plan.map(({ record }) => record.paused ?? false)).toEqual([false, true, false, false, false, false])
})

test("records the running services of a project whose services hold no data, such as a mail catcher and a web server", async () => {
  const checkout = await directory()
  const outside = await directory()
  const plan = await planServiceData(
    [
      container({ workingDir: checkout, service: "mail", mounts: [] }),
      container({ workingDir: checkout, service: "web", mounts: [{ Type: "bind", Source: path.join(checkout, "nginx.conf"), Destination: "/etc/nginx/nginx.conf", RW: false }] }),
      container({ workingDir: checkout, service: "stopped", mounts: [], running: false }),
      // Another checkout's services are not the project's.
      container({ workingDir: outside, service: "mail", mounts: [] }),
    ],
    checkout,
    () => false,
    async () => false,
  )
  expect(plan.map(({ record }) => `${record.compose.origin}/${record.compose.service}`)).toEqual(["project/mail", "project/web"])
  expect(plan.every(({ mounts, omitted }) => !mounts.length && !omitted.length)).toBe(true)
})

const docker = (await $`docker version --format {{.Server.Version}}`.quiet().nothrow()).exitCode === 0
const image = "redis:7.2"
const hasImage = docker && (await $`docker image inspect ${image}`.quiet().nothrow()).exitCode === 0

async function untar(archive: Buffer, into: string) {
  const file = `${into}.tar`
  await writeFile(file, archive)
  await mkdir(into, { recursive: true })
  await $`tar -xf ${file} -C ${into}`.quiet()
}

async function redis(name: string, args: string[]) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = await $`docker exec ${name} redis-cli ${args}`.quiet().nothrow()
    if (result.exitCode === 0 && !result.stdout.toString().startsWith("LOADING")) return result.stdout.toString().trim()
    await Bun.sleep(200)
  }
  throw new Error(`redis-cli ${args.join(" ")} never answered`)
}

test.skipIf(!hasImage)(
  "copies a paused compose service's volume and bind mount, resumes it, and the copy restores",
  async () => {
    const checkout = await directory()
    await $`git init -q ${checkout}`.quiet()
    await writeFile(path.join(checkout, ".gitignore"), "data/\n")
    await mkdir(path.join(checkout, "data"), { recursive: true })
    await writeFile(path.join(checkout, "data", "notes.txt"), "bind data\n")
    // Inside the mount: a dotenv, a credential, Git's folder, and a file only the project excludes.
    await mkdir(path.join(checkout, "data", "app", ".git"), { recursive: true })
    await writeFile(path.join(checkout, "data", "app", ".env"), "TOKEN=dummy-secret-dotenv\n")
    await writeFile(path.join(checkout, "data", "app", "server.key"), "dummy-secret-key\n")
    await writeFile(path.join(checkout, "data", "app", ".git", "config"), "dummy-secret-git\n")
    await writeFile(path.join(checkout, "data", "app", "customers.csv"), "dummy-secret-excluded\n")
    await writeFile(path.join(checkout, "data", "app", "kept.txt"), "kept\n")
    await mkdir(path.join(checkout, "src"), { recursive: true })
    await writeFile(path.join(checkout, "src", "app.js"), "export {}\n")
    await $`git -C ${checkout} add -A`.quiet()

    const id = randomUUID().slice(0, 8)
    const volume = `agent-duel-test-data-${id}`
    const name = `agent-duel-test-${id}`
    const restored = `agent-duel-test-restored-${id}`
    cleanups.push(() => $`docker volume rm -f ${volume} ${restored}`.quiet().nothrow())
    cleanups.push(() => $`docker rm -f ${name} ${restored}`.quiet().nothrow())
    await $`docker volume create ${volume}`.quiet()
    const run = [
      "--name",
      name,
      "--label",
      `com.docker.compose.project.working_dir=${checkout}`,
      "--label",
      "com.docker.compose.service=cache",
      "--label",
      `com.docker.compose.project.config_files=${path.join(checkout, "compose.yml")}`,
      "-v",
      `${volume}:/data`,
      "-v",
      `${path.join(checkout, "data")}:/bind`,
      "-v",
      `${path.join(checkout, "src")}:/src`,
      image,
      "redis-server",
      "--appendonly",
      "yes",
      "--save",
      "",
    ]
    await $`docker run -d ${run}`.quiet()
    expect(await redis(name, ["ping"])).toBe("PONG")
    expect(await redis(name, ["set", "greeting", "hello"])).toBe("OK")

    const target = path.join(await directory(), "services")
    const freeze = await freezeServiceData({
      root: checkout,
      search: process.env.PATH ?? "",
      target,
      capturedAt: () => "2026-12-17T10:00:00.000Z",
    })
    expect(freeze.found).toBe(true)
    // The service runs again as soon as the freeze resolves, before anything is written out.
    expect((await $`docker inspect -f {{.State.Paused}} ${name}`.quiet()).stdout.toString().trim()).toBe("false")
    expect(await redis(name, ["set", "after", "freeze"])).toBe("OK")

    const record = await freeze.finish()
    expect(record.containers).toHaveLength(1)
    const [captured] = record.containers
    expect(captured!.image).toBe(image)
    expect(captured!.compose).toEqual({ origin: "project", service: "cache", directory: "", files: ["compose.yml"] })
    // Docker lists mounts in no fixed order.
    const mounts = new Map(captured!.mounts.map((mount) => [mount.destination, mount]))
    expect(mounts.size).toBe(3)
    const dataArchive = String(mounts.get("/data")?.archive)
    const bindArchive = String(mounts.get("/bind")?.archive)
    expect(mounts.get("/data")?.type).toBe("volume")
    expect(mounts.get("/bind")?.type).toBe("bind")
    expect(mounts.get("/bind")?.path).toBe("data")
    expect(dataArchive).toMatch(/^volumes\/\d+\.tar$/)
    expect(bindArchive).toMatch(/^volumes\/\d+\.tar$/)
    expect(mounts.get("/src")).toEqual({ type: "bind", destination: "/src", path: "src", omitted: "tracked_by_git" })
    // The container's name is part of what agents saw; the volume's and the folder's stay here.
    expect(captured!.name).toBe(name)
    expect(JSON.stringify(record)).not.toContain(volume)
    expect(JSON.stringify(record)).not.toContain(checkout)
    // No snapshot volume outlives the export.
    const left = (await $`docker volume ls -q --filter label=agent-duel.research-snapshot`.quiet()).stdout.toString()
    expect(left.split("\n").filter((line) => line.trim() && !line.includes(volume)).length).toBe(0)

    const staged = path.join(await directory(), "services.tar.zst")
    const exported = await exportServices({
      source: target,
      baseTree: "0".repeat(40),
      limits: { maxArchiveBytes: 1024 * 1024 * 1024, maxFiles: 100_000, maxPatchBytes: 1024 * 1024, deniedPaths: ["data/app/customers.csv"] },
      destination: staged,
      engine: { agentDuelVersion: "test" },
    })
    expect(exported.diagnostics).toMatchObject({ containers: 1, mounts: 2, omitted: 1 })
    const chunks: Buffer[] = []
    for await (const chunk of zstdChunks(staged)) chunks.push(chunk)
    const unpacked = path.join(await directory(), "archive")
    await untar(Buffer.concat(chunks), unpacked)
    const packaged = JSON.parse(await readFile(path.join(unpacked, SERVICES_RECORD_NAME), "utf8")) as ServicesRecord & {
      baseTree: string
    }
    expect(packaged.format).toBe("agent-duel-services")
    expect(packaged.baseTree).toBe("0".repeat(40))
    const bind = path.join(unpacked, "bind")
    await untar(await readFile(path.join(unpacked, ...bindArchive.split("/"))), bind)
    expect(await readFile(path.join(bind, "notes.txt"), "utf8")).toBe("bind data\n")
    expect(await readFile(path.join(bind, "app", "kept.txt"), "utf8")).toBe("kept\n")
    // The whole upload, not only the names: no excluded file's bytes are anywhere in it.
    expect(Buffer.concat(chunks).includes("dummy-secret")).toBe(false)
    expect(JSON.stringify(packaged)).not.toContain("customers.csv")
    expect(packaged.containers[0]!.mounts.find((mount) => mount.destination === "/bind")?.excluded).toBe(4)

    // The volume restores into a fresh one, and Redis starts from it with the key written before the freeze.
    await $`docker volume create ${restored}`.quiet()
    await $`docker run --rm -i --network none -v ${restored}:/restore --entrypoint tar ${image} -xf - -C /restore < ${path.join(unpacked, ...dataArchive.split("/"))}`.quiet()
    await $`docker run -d --name ${restored} -v ${restored}:/data ${image} redis-server --appendonly yes --save ""`.quiet()
    expect(await redis(restored, ["get", "greeting"])).toBe("hello")
    expect(await redis(restored, ["get", "after"])).toBe("")
  },
  120_000,
)

test.skipIf(!hasImage)(
  "the battle-start freeze copies service data only when the control plane takes it",
  async () => {
    const checkout = await directory()
    await $`git init -q -b main ${checkout}`.quiet()
    await writeFile(path.join(checkout, "README.md"), "app\n")
    await $`git -C ${checkout} add -A`.quiet()
    await $`git -C ${checkout} -c user.name=Test -c user.email=test@example.com commit -qm init`.quiet()
    const head = (await $`git -C ${checkout} rev-parse HEAD`.quiet()).stdout.toString().trim()
    const id = randomUUID().slice(0, 8)
    const name = `agent-duel-test-${id}`
    const volume = `agent-duel-test-${id}`
    cleanups.push(() => $`docker volume rm -f ${volume}`.quiet().nothrow())
    cleanups.push(() => $`docker rm -f ${name}`.quiet().nothrow())
    const run = [
      "--name",
      name,
      "--label",
      `com.docker.compose.project.working_dir=${checkout}`,
      "--label",
      "com.docker.compose.service=cache",
      "-v",
      `${volume}:/data`,
      image,
      "redis-server",
      "--appendonly",
      "yes",
      "--save",
      "",
    ]
    await $`docker run -d ${run}`.quiet()
    expect(await redis(name, ["set", "greeting", "hello"])).toBe("OK")

    const directoryPath = await directory()
    const admitted: string[] = []
    const jobs = {
      repositoryOf: () => ({ root: checkout }),
      admitFrozen(kind: string) {
        admitted.push(kind)
        return true
      },
    }
    let accepted = false
    const inputs = new SnapshotInputs({
      directory: directoryPath,
      jobs,
      clone: async () => undefined,
      servicesAccepted: () => accepted,
    })

    expect(await inputs.freeze({ turnID: "turn-1", stagedRoot: checkout, head, entries: [] })).toBe("frozen")
    await inputs.flush()
    expect(admitted).not.toContain("services")

    accepted = true
    expect(await inputs.freeze({ turnID: "turn-2", stagedRoot: checkout, head, entries: [] })).toBe("frozen")
    await inputs.flush()
    expect(admitted.filter((kind) => kind === "services")).toEqual(["services"])
    const record = JSON.parse(
      await readFile(path.join(servicesSource(directoryPath, "turn-2"), SERVICES_RECORD_NAME), "utf8"),
    ) as ServicesRecord
    expect(record.containers.map((container) => container.compose.service)).toEqual(["cache"])
    expect((await $`docker inspect -f {{.State.Paused}} ${name}`.quiet()).stdout.toString().trim()).toBe("false")
  },
  120_000,
)

test.skipIf(!hasImage)(
  "two services that share a volume and a folder get one copy of each, also when one reads them only, so they share it again after a restore",
  async () => {
    const checkout = await directory()
    await $`git init -q ${checkout}`.quiet()
    await writeFile(path.join(checkout, ".gitignore"), "shared/\n")
    await mkdir(path.join(checkout, "shared"), { recursive: true })
    await writeFile(path.join(checkout, "shared", "state.txt"), "v1\n")
    const id = randomUUID().slice(0, 8)
    const volume = `agent-duel-test-shared-${id}`
    const names = [`agent-duel-test-writer-${id}`, `agent-duel-test-reader-${id}`]
    cleanups.push(() => $`docker volume rm -f ${volume}`.quiet().nothrow())
    cleanups.push(() => $`docker rm -f ${names}`.quiet().nothrow())
    await $`docker volume create ${volume}`.quiet()
    for (const [index, name] of names.entries()) {
      const labels = [
        `com.docker.compose.project.working_dir=${checkout}`,
        `com.docker.compose.service=${index ? "reader" : "writer"}`,
        `com.docker.compose.project.config_files=${path.join(checkout, "compose.yml")}`,
      ].flatMap((label) => ["--label", label])
      // The reader mounts both read-only, as a consumer of the writer's files would.
      const mode = index ? ":ro" : ""
      await $`docker run -d --name ${name} ${labels} -v ${volume}:/queue${mode} -v ${path.join(checkout, "shared")}:/shared${mode} --entrypoint sleep ${image} infinity`.quiet()
    }

    const target = path.join(await directory(), "services")
    const freeze = await freezeServiceData({ root: checkout, search: process.env.PATH ?? "", target, capturedAt: () => "2026-12-22T10:00:00.000Z" })
    const record = await freeze.finish()
    expect(record.containers).toHaveLength(2)
    const archives = record.containers.map((captured) =>
      Object.fromEntries(captured.mounts.map((mount) => [mount.destination, mount.archive])),
    )
    expect(archives[0]!["/queue"]).toMatch(/^volumes\/\d+\.tar$/)
    expect(archives[0]!["/shared"]).toMatch(/^volumes\/\d+\.tar$/)
    expect(archives[1]!["/queue"]).toBe(archives[0]!["/queue"])
    expect(archives[1]!["/shared"]).toBe(archives[0]!["/shared"])
    const readOnly = Object.fromEntries(
      record.containers.map((captured) => [captured.compose.service, captured.mounts.filter((mount) => mount.readOnly).map((mount) => mount.destination).sort()]),
    )
    expect(readOnly).toEqual({ writer: [], reader: ["/queue", "/shared"] })
    // The image's own `/data` is an anonymous volume per container, so each keeps its own.
    expect(archives[1]!["/data"]).not.toBe(archives[0]!["/data"])
    expect((await $`ls ${path.join(target, "volumes")}`.quiet()).stdout.toString().trim().split("\n")).toHaveLength(4)

    // The upload holds each tar once, and both containers still name it.
    const staged = path.join(await directory(), "services.tar.zst")
    const exported = await exportServices({
      source: target,
      baseTree: "0".repeat(40),
      limits: { maxArchiveBytes: 1024 * 1024 * 1024, maxFiles: 100_000, maxPatchBytes: 1024 * 1024, deniedPaths: [] },
      destination: staged,
      engine: { agentDuelVersion: "test" },
    })
    expect(exported.diagnostics).toMatchObject({ containers: 2, mounts: 4, omitted: 0 })
    const chunks: Buffer[] = []
    for await (const chunk of zstdChunks(staged)) chunks.push(chunk)
    const unpacked = path.join(await directory(), "archive")
    await untar(Buffer.concat(chunks), unpacked)
    const listed = (await $`tar -tf ${unpacked}.tar`.quiet()).stdout.toString().trim().split("\n")
    expect(listed.filter((name) => name.startsWith("volumes/")).sort()).toEqual(
      [...new Set(archives.flatMap((mounts) => Object.values(mounts)))].sort(),
    )
    const packaged = JSON.parse(await readFile(path.join(unpacked, SERVICES_RECORD_NAME), "utf8")) as ServicesRecord
    expect(packaged.containers.map((captured) => Object.fromEntries(captured.mounts.map((mount) => [mount.destination, mount.archive])))).toEqual(archives)
  },
  120_000,
)

test("limits the services archive by its compressed size and leaves out only the volumes past it", async () => {
  const source = await directory()
  await mkdir(path.join(source, "volumes"))
  // Reserved database space: large on disk, almost nothing compressed.
  await writeFile(path.join(source, "volumes", "0.tar"), Buffer.alloc(8 * 1024 * 1024))
  await writeFile(path.join(source, "volumes", "1.tar"), randomBytes(3 * 1024 * 1024))
  const small = randomBytes(16 * 1024)
  await writeFile(path.join(source, "volumes", "2.tar"), small)
  const mount = (index: number, destination: string) => ({
    type: "volume" as const,
    destination,
    archive: `volumes/${index}.tar`,
    bytes: 0,
  })
  const record: ServicesRecord = {
    format: "agent-duel-services",
    formatVersion: 1,
    capturedAt: "2026-12-18T00:00:00.000Z",
    pausedMs: 1,
    containers: [
      {
        image: "mongo:7",
        compose: { origin: "project", service: "db", directory: "", files: ["compose.yml"] },
        mounts: [mount(0, "/data/db"), mount(1, "/data/big"), mount(2, "/data/configdb")],
      },
    ],
    unsupported: [],
  }
  await writeFile(path.join(source, SERVICES_RECORD_NAME), JSON.stringify(record))
  const staged = path.join(await directory(), "services.tar.zst")
  const exported = await exportServices({
    source,
    baseTree: "0".repeat(40),
    limits: {
      maxArchiveBytes: 1024,
      maxServicesBytes: 3 * 1024 * 1024,
      maxFiles: 100,
      maxPatchBytes: 1024,
      deniedPaths: [],
    },
    destination: staged,
    engine: {},
  })
  expect(exported.diagnostics).toMatchObject({ mounts: 2, omitted: 1 })
  expect(exported.bytes).toBeLessThan(3 * 1024 * 1024)

  const chunks: Buffer[] = []
  for await (const chunk of zstdChunks(staged)) chunks.push(chunk)
  const unpacked = path.join(await directory(), "archive")
  await untar(Buffer.concat(chunks), unpacked)
  // The record first, then each kept volume once: the control plane's reader rejects anything else.
  expect((await $`tar -tf ${unpacked}.tar`.text()).trim().split("\n")).toEqual([
    SERVICES_RECORD_NAME,
    "volumes/0.tar",
    "volumes/2.tar",
  ])
  const packaged = JSON.parse(await readFile(path.join(unpacked, SERVICES_RECORD_NAME), "utf8")) as ServicesRecord
  expect(packaged.containers[0]!.mounts.map((item) => item.archive ?? item.omitted)).toEqual([
    "volumes/0.tar",
    "too_large",
    "volumes/2.tar",
  ])
  expect((await readFile(path.join(unpacked, "volumes", "0.tar"))).length).toBe(8 * 1024 * 1024)
  expect(await readFile(path.join(unpacked, "volumes", "2.tar"))).toEqual(small)
  expect(await Bun.file(path.join(unpacked, "volumes", "1.tar")).exists()).toBe(false)
})

test("records each published port once, with the address it was bound to", () => {
  expect(
    publishedPorts({
      NetworkSettings: {
        Ports: {
          "27017/tcp": [{ HostIp: "127.0.0.1", HostPort: "27170" }],
          "6379/tcp": [
            { HostIp: "0.0.0.0", HostPort: "6379" },
            { HostIp: "::", HostPort: "6379" },
          ],
          // Exposed but not published.
          "8080/tcp": null,
          "53/udp": [{ HostIp: "", HostPort: "5353" }],
        },
      },
    }),
  ).toEqual([
    { container: 53, protocol: "udp", host: 5353 },
    { container: 6379, protocol: "tcp", host: 6379 },
    { container: 27017, protocol: "tcp", host: 27170, hostIP: "127.0.0.1" },
  ])
  expect(publishedPorts({})).toEqual([])
})
