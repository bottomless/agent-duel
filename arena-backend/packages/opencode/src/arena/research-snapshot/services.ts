import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { isolatedRoot, LOCAL_STATE_DIRNAME } from "@/worktree/layout"

const exec = promisify(execFile)

/**
 * The services a project could reach: containers Docker is already running and a fixed list of
 * database, cache and mail programs listening on this machine. Only images, ports and which
 * folder a compose container came from leave the machine: never a container's name, variables,
 * volumes or data, and never another project's folder.
 */
export interface Services {
  readonly docker?: { readonly running: boolean; readonly version?: string }
  readonly containers?: readonly Container[]
  readonly listeners?: readonly Listener[]
}

export interface Container {
  readonly image: string
  readonly imageID?: string
  readonly digest?: string
  readonly createdAt?: string
  readonly ports: readonly Port[]
  /**
   * `project`: started from the project's own compose file. `agent`: from a contestant's worktree,
   * named in `worktree`. `other`: from another folder. Absent: started without compose.
   */
  readonly compose?: {
    readonly origin: "project" | "agent" | "other"
    readonly service?: string
    readonly worktree?: string
  }
}

export interface Port {
  readonly host: number
  readonly container: number
  readonly protocol: string
  /** `local` when only this machine can connect, `all` when the port is open to the network. */
  readonly bind: "local" | "all"
}

export interface Listener {
  readonly program: string
  readonly port: number
  readonly bind: "local" | "all"
}

// Programs whose listening port says which service a project can use. Anything else listening,
// such as an editor or a chat app, says nothing about the project and stays private.
const SERVICE_PROGRAMS = new Set([
  "mongod",
  "mongos",
  "postgres",
  "mysqld",
  "mariadbd",
  "redis-server",
  "valkey-server",
  "memcached",
  "MailHog",
  "mailhog",
  "mailpit",
  "nats-server",
  "minio",
  "clickhouse-server",
  "clickhouse",
  "etcd",
  "consul",
  "influxd",
  "meilisearch",
  "typesense-server",
  "dragonfly",
  "keydb-server",
])
const MAX_CONTAINERS = 100
export const OID = /^sha256:[0-9a-f]{64}$/

function bind(address: string): "local" | "all" {
  const host = address.replace(/^\[|\]$/g, "")
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || host.startsWith("127.") ? "local" : "all"
}

function port(value: unknown) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 && number < 65536 ? number : undefined
}

/** Another project's image may live in a private registry whose host names an account; keep its name and tag. */
function publicImage(image: string) {
  const [first, ...rest] = image.split("/")
  return rest.length && first && /[.:]|^localhost$/.test(first) ? rest.join("/") : image
}

/** The checkout a staged worktree was built from, so its compose containers count as the project's. */
export function checkoutOf(root: string) {
  const marker = `${path.sep}${LOCAL_STATE_DIRNAME}${path.sep}`
  const index = root.indexOf(marker)
  return index >= 0 ? root.slice(0, index) : root
}

export async function within(directory: string, parent: string) {
  const resolved = await realpath(directory).catch(() => path.resolve(directory))
  return resolved === parent || resolved.startsWith(parent + path.sep)
}

export function dockerEnvironment(search: string) {
  const env: Record<string, string> = { PATH: search, HOME: os.homedir(), LC_ALL: "C" }
  for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

export async function docker(search: string, args: string[], timeout = 3000) {
  const { stdout } = await exec("docker", args, {
    cwd: os.tmpdir(),
    env: dockerEnvironment(search),
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

interface Inspected {
  readonly Image?: string
  readonly Created?: string
  readonly Config?: { readonly Image?: string; readonly Labels?: Record<string, string> | null }
  readonly NetworkSettings?: {
    readonly Ports?: Record<string, readonly { HostIp?: string; HostPort?: string }[] | null> | null
  }
}

/**
 * Lists running containers. Asks only a Docker that is already running: `docker version` fails at
 * once when it is not, and nothing here starts it.
 */
async function containers(search: string, checkout: string) {
  if (!search) return {}
  let version: string | undefined
  try {
    version = (await docker(search, ["version", "--format", "{{.Server.Version}}"], 2000)).trim()
  } catch (error) {
    // No Docker command at all says nothing; a command whose server is down says it was not running.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { docker: { running: false } }
  }
  const ids = (await docker(search, ["ps", "-q", "--no-trunc"]).catch(() => ""))
    .split("\n")
    .filter((id) => /^[0-9a-f]{64}$/.test(id))
    .slice(0, MAX_CONTAINERS)
  const result: Container[] = []
  if (ids.length) {
    const inspected = JSON.parse(await docker(search, ["inspect", ...ids])) as Inspected[]
    const imageIDs = [
      ...new Set(inspected.map((item) => item.Image).filter((id): id is string => !!id && OID.test(id))),
    ]
    const digests = new Map<string, string>()
    if (imageIDs.length) {
      const images = JSON.parse(await docker(search, ["image", "inspect", ...imageIDs]).catch(() => "[]")) as {
        Id?: string
        RepoDigests?: string[]
      }[]
      for (const image of images) {
        const digest = image.RepoDigests?.map((item) => item.split("@")[1]).find((item) => item && OID.test(item))
        if (image.Id && digest) digests.set(image.Id, digest)
      }
    }
    const canonical = await realpath(checkout).catch(() => checkout)
    const agents = await realpath(isolatedRoot(checkout)).catch(() => isolatedRoot(checkout))
    for (const item of inspected) {
      const labels = item.Config?.Labels ?? {}
      const folder = labels["com.docker.compose.project.working_dir"]
      let compose: Container["compose"]
      if (folder && path.isAbsolute(folder)) {
        const service = labels["com.docker.compose.service"]
        if (await within(folder, agents)) {
          compose = { origin: "agent", ...(service ? { service } : {}), worktree: path.basename(folder) }
        } else if (await within(folder, canonical)) {
          compose = { origin: "project", ...(service ? { service } : {}) }
        } else compose = { origin: "other" }
      }
      const image = item.Config?.Image ?? ""
      const ports: Port[] = []
      for (const [key, bindings] of Object.entries(item.NetworkSettings?.Ports ?? {})) {
        const [inside, protocol = "tcp"] = key.split("/")
        const containerPort = port(inside)
        for (const binding of bindings ?? []) {
          const hostPort = port(binding.HostPort)
          if (!containerPort || !hostPort) continue
          const entry = { host: hostPort, container: containerPort, protocol, bind: bind(binding.HostIp ?? "") }
          // Docker lists one binding per address family; one per port says the same.
          if (!ports.some((seen) => seen.host === entry.host && seen.protocol === entry.protocol)) ports.push(entry)
          else if (entry.bind === "all")
            ports.splice(
              ports.findIndex((seen) => seen.host === entry.host && seen.protocol === entry.protocol),
              1,
              entry,
            )
        }
      }
      result.push({
        image: compose?.origin === "project" || compose?.origin === "agent" ? image : publicImage(image),
        ...(item.Image && OID.test(item.Image) ? { imageID: item.Image } : {}),
        // Docker's containerd store names an image by its registry digest; then it says nothing new.
        ...(item.Image && digests.has(item.Image) && digests.get(item.Image) !== item.Image
          ? { digest: digests.get(item.Image) }
          : {}),
        ...(item.Created && !Number.isNaN(Date.parse(item.Created))
          ? { createdAt: new Date(item.Created).toISOString() }
          : {}),
        ports: ports.sort((left, right) => left.host - right.host),
        ...(compose ? { compose } : {}),
      })
    }
  }
  return { docker: { running: true, ...(/^[\w.+-]{1,40}$/.test(version) ? { version } : {}) }, containers: result }
}

/** Known service programs listening on TCP, from `lsof`; nothing on a machine without it. */
async function listeners() {
  const lsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].find((file) => existsSync(file))
  if (!lsof || process.platform === "win32") return []
  const { stdout } = await exec(lsof, ["+c", "0", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fcn"], {
    cwd: os.tmpdir(),
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
    timeout: 3000,
    maxBuffer: 4 * 1024 * 1024,
  }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }))
  const found = new Map<string, Listener>()
  let program = ""
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) program = ""
    else if (line.startsWith("c")) program = line.slice(1)
    else if (line.startsWith("n") && SERVICE_PROGRAMS.has(program)) {
      const at = line.lastIndexOf(":")
      const number = port(line.slice(at + 1))
      if (!number) continue
      const entry = { program, port: number, bind: bind(line.slice(1, at)) }
      const key = `${program}:${number}`
      if (!found.has(key) || entry.bind === "all") found.set(key, entry)
    }
  }
  return [...found.values()].sort((left, right) => left.port - right.port)
}

export async function captureServices(root: string, search: string): Promise<Services> {
  const checkout = checkoutOf(root)
  const [docker, listening] = await Promise.all([
    containers(search, checkout).catch(() => ({})),
    listeners().catch(() => []),
  ])
  return { ...docker, ...(listening.length ? { listeners: listening } : {}) }
}

/**
 * The containers running when a side's result is packaged that were created after its battle
 * began: those started from the side's own worktree, and those started without compose, which
 * either side or the person could have started. A container removed before then is not listed.
 */
export async function startedContainers(input: {
  readonly root: string
  readonly search: string
  readonly side: string
  readonly since: number
}) {
  const found = await containers(input.search, checkoutOf(input.root)).catch(
    () => ({}) as Awaited<ReturnType<typeof containers>>,
  )
  if (!("containers" in found) || !found.containers) return undefined
  const recent = found.containers.filter((item) => item.createdAt && Date.parse(item.createdAt) >= input.since)
  return {
    side: recent.filter(
      (item) => item.compose?.origin === "agent" && item.compose.worktree?.endsWith(`-${input.side}`),
    ),
    unattributed: recent.filter((item) => !item.compose),
  }
}
