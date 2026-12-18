import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { isolatedRoot } from "@/worktree/layout"
import { header, Meter, padding, SnapshotSkip, syncFile, zstdCompressor } from "./archive"
import { safeRelativePath, sourcesDirectory, turnKey } from "./inputs-archive"
import { gitBytes } from "./git-objects"
import { deniedPathMatcher, LOCAL_DENIED_PATHS, withLocalDeniedPaths, type EffectiveLimits } from "./policy"
import { checkoutOf, docker, dockerEnvironment, OID, within } from "./services"

/**
 * The data of the services a turn's project runs in Docker, frozen before a contestant's tools open.
 *
 * A container counts when the project's own compose file started it, or a contestant's worktree
 * did in an earlier turn. Each of its writable volumes, and each writable bind mount of a folder
 * inside the project, is copied while every such container is paused, so the copy is what a crash
 * at that moment would leave: databases recover from that on their next start. The copy goes into a
 * fresh Docker volume, which takes a fraction of the pause a copy to this machine's disk would; the
 * containers resume before anything leaves Docker. Each snapshot volume is then written out as a
 * tar in the background and removed.
 *
 * The copying runs in throwaway containers of the service's own image, with no network, so nothing
 * is pulled and no other image is trusted. An image without `sh`, `cp` and `tar` is left out and named.
 *
 * Only the image, the compose service, the mount's destination inside the container and, for a bind
 * mount, its path inside the project leave the machine with the data: never a container's or a
 * volume's name, its variables, or a path outside the project. What a service holds only in memory
 * (Redis writes since its last save, for example) is not on disk and is not captured.
 *
 * Nothing in this module throws into a battle: every failure ends as a gap in the record.
 */

export const SERVICES_FORMAT_VERSION = 1
export const SERVICES_RECORD_NAME = "agent-duel-services.json"
const VOLUMES_DIRNAME = "volumes"
const SNAPSHOT_LABEL = "agent-duel.research-snapshot"
/** Copy targets left behind by a crash are removed by a later capture once older than this. */
const STALE_SNAPSHOT_MS = 60 * 60 * 1000

/**
 * How much one turn may copy, and how long its services may stay paused. The bytes are on disk, so
 * they bound local disk and copy time only: databases reserve space they have not written, which
 * compresses to almost nothing. The upload is limited by its compressed size, at export.
 */
export interface ServiceDataBudget {
  readonly bytes: number
  readonly pauseMs: number
}

export const DEFAULT_SERVICE_DATA_BUDGET: ServiceDataBudget = { bytes: 8 * 1024 * 1024 * 1024, pauseMs: 20_000 }

/** Room kept under the compressed limit for the record and the tar's end. */
const RECORD_RESERVE_BYTES = 1024 * 1024

export type MountOmission =
  | "outside_project"
  | "tracked_by_git"
  | "regenerable"
  | "denied_path"
  | "not_a_directory"
  | "size_unknown"
  | "too_large"
  | "copy_failed"
  | "too_slow"
  | "export_failed"

export interface CapturedMount {
  readonly type: "volume" | "bind"
  /** Where the container mounts it. */
  readonly destination: string
  /** A bind mount's folder, relative to the project root: the checkout, or the contestant worktree. */
  readonly path?: string
  /** The tar of its files inside the services archive, absent when it was left out. */
  readonly archive?: string
  readonly bytes?: number
  readonly omitted?: MountOmission
}

export interface CapturedContainer {
  /** The image as compose named it, with a private registry's host kept: it is the project's own. */
  readonly image: string
  readonly imageID?: string
  /** The registry digest the image was pulled by, when it has one; restores pin it. */
  readonly digest?: string
  readonly compose: {
    /** `project`: the checkout's own compose file. `agent`: a contestant worktree's, from an earlier turn. */
    readonly origin: "project" | "agent"
    readonly service: string
    /** The folder compose ran in, relative to its root: the checkout, or the contestant worktree. */
    readonly directory: string
    /** The compose files, relative to the same root. A file outside it is left out. */
    readonly files: readonly string[]
  }
  readonly mounts: readonly CapturedMount[]
  /**
   * The host ports the container published, as Docker bound them. A restore publishes exactly these:
   * the compose file's own ports can come out differently, since they may read a contestant
   * worktree's `.env` that the restored project does not have.
   */
  readonly ports?: readonly CapturedPort[]
}

export interface CapturedPort {
  readonly container: number
  readonly protocol: "tcp" | "udp" | "sctp"
  readonly host: number
  /** The host address it was bound to; absent for every address. */
  readonly hostIP?: string
}

export interface ServicesRecord {
  readonly format: "agent-duel-services"
  readonly formatVersion: typeof SERVICES_FORMAT_VERSION
  readonly capturedAt: string
  /** How long the services were paused while they were copied. */
  readonly pausedMs: number
  readonly containers: readonly CapturedContainer[]
  readonly unsupported: readonly string[]
}

const UNSUPPORTED = [
  "what a service held only in memory, such as Redis writes since its last save, is not captured",
  "services outside Docker, and containers not started by the project's compose file, are not captured",
] as const

/** The data of a turn's Docker services, kept apart from the staged inputs like the machine record. */
export function servicesSource(root: string, turnID: string) {
  return path.join(sourcesDirectory(root), turnKey(turnID), "services")
}

interface InspectedMount {
  readonly Type?: string
  readonly Name?: string
  readonly Source?: string
  readonly Destination?: string
  readonly RW?: boolean
}

export interface InspectedContainer {
  readonly Id?: string
  readonly Image?: string
  readonly State?: { readonly Running?: boolean; readonly Paused?: boolean }
  readonly Config?: { readonly Image?: string; readonly Labels?: Record<string, string> | null }
  readonly Mounts?: readonly InspectedMount[] | null
  readonly NetworkSettings?: {
    readonly Ports?: Record<string, readonly { readonly HostIp?: string; readonly HostPort?: string }[] | null> | null
  } | null
}

/** The container's published ports, once each: Docker lists a port bound on every address for IPv4 and IPv6. */
export function publishedPorts(item: Pick<InspectedContainer, "NetworkSettings">): CapturedPort[] {
  const ports = new Map<string, CapturedPort>()
  for (const [key, bindings] of Object.entries(item.NetworkSettings?.Ports ?? {})) {
    const match = /^(\d{1,5})\/(tcp|udp|sctp)$/.exec(key)
    if (!match || !bindings) continue
    for (const binding of bindings) {
      const host = Number(binding.HostPort)
      if (!Number.isInteger(host) || host < 1 || host > 65535) continue
      const address = binding.HostIp ?? ""
      const every = address === "" || address === "0.0.0.0" || address === "::"
      const port: CapturedPort = {
        container: Number(match[1]),
        protocol: match[2] as CapturedPort["protocol"],
        host,
        ...(every ? {} : { hostIP: address }),
      }
      ports.set(`${port.hostIP ?? ""}|${host}|${port.protocol}`, port)
    }
  }
  return [...ports.values()].sort((left, right) => left.host - right.host || left.container - right.container)
}

interface PlannedMount {
  readonly index: number
  readonly type: "volume" | "bind"
  readonly destination: string
  /** What `docker run -v` mounts: a volume's name or a bind mount's folder on this machine. */
  readonly from: string
  readonly path?: string
}

export interface PlannedContainer {
  readonly id: string
  readonly paused: boolean
  /** The local image ID the copies run from: always present, never pulled. */
  readonly runImage: string
  readonly record: Omit<CapturedContainer, "mounts">
  readonly mounts: readonly PlannedMount[]
  readonly omitted: readonly CapturedMount[]
}

/** Mount points whose contents a package manager or build rebuilds; never service data. */
const REGENERABLE = new Set([
  "node_modules",
  ".venv",
  "venv",
  "vendor",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
  "dist",
  "build",
])

function relativeWithin(parent: string, child: string) {
  const relative = path.relative(parent, child)
  if (relative === "") return ""
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined
  return relative.split(path.sep).join("/")
}

/** Docker Desktop can report a bind mount's folder under its VM's view of this machine's disk. */
function hostPath(source: string) {
  const prefix = "/host_mnt/"
  return process.platform !== "linux" && source.startsWith(prefix) ? source.slice(prefix.length - 1) : source
}

async function canonical(file: string) {
  return realpath(file).catch(() => path.resolve(file))
}

/**
 * Chooses what to copy: running containers the project's or a contestant worktree's compose file
 * started, and each one's writable volumes and writable bind mounts of a folder inside that root.
 * Read-only mounts are configuration the repository already holds. A bind mount of a folder Git
 * does not ignore is already in the frozen starting tree, and a volume mounted as a dependency or
 * build folder is regenerable; both are named and left out. Exported for tests.
 */
export async function planServiceData(
  inspected: readonly InspectedContainer[],
  checkout: string,
  denied: (relative: string) => unknown,
  /** Whether Git ignores the folder at this path relative to the checkout. */
  ignored: (relative: string) => Promise<boolean>,
): Promise<PlannedContainer[]> {
  const project = await canonical(checkout)
  const agents = await canonical(isolatedRoot(checkout))
  const planned: PlannedContainer[] = []
  let index = 0
  for (const item of inspected) {
    const labels = item.Config?.Labels ?? {}
    const folder = labels["com.docker.compose.project.working_dir"]
    const service = labels["com.docker.compose.service"]
    if (!item.Id || !item.State?.Running || !folder || !path.isAbsolute(folder) || !service) continue
    if (!item.Image || !OID.test(item.Image)) continue
    let origin: "project" | "agent"
    let root: string
    const directory = await canonical(folder)
    if (await within(directory, agents)) {
      // Contestant worktrees sit at `<pool>/<name>` under the isolated root; paths in the record are
      // relative to the worktree, where the restored starting tree has the same files.
      const worktree = relativeWithin(agents, directory)?.split("/").slice(0, 2)
      if (worktree?.length !== 2) continue
      origin = "agent"
      root = path.join(agents, ...worktree)
    } else if (await within(directory, project)) {
      origin = "project"
      root = project
    } else continue
    const files = (labels["com.docker.compose.project.config_files"] ?? "")
      .split(",")
      .filter((file) => path.isAbsolute(file))
    const relativeFiles: string[] = []
    for (const file of files) {
      const relative = relativeWithin(root, await canonical(file))
      if (relative && safeRelativePath(relative) && !denied(relative)) relativeFiles.push(relative)
    }
    const mounts: PlannedMount[] = []
    const omitted: CapturedMount[] = []
    for (const mount of item.Mounts ?? []) {
      const destination = mount.Destination
      if (!destination || !path.posix.isAbsolute(destination) || mount.RW !== true) continue
      if (REGENERABLE.has(path.posix.basename(destination))) {
        omitted.push({ type: mount.Type === "bind" ? "bind" : "volume", destination, omitted: "regenerable" })
        continue
      }
      if (mount.Type === "volume" && mount.Name) {
        mounts.push({ index: index++, type: "volume", destination, from: mount.Name })
        continue
      }
      if (mount.Type !== "bind" || !mount.Source) continue
      const source = await canonical(hostPath(mount.Source))
      const relative = relativeWithin(root, source)
      if (relative === undefined || relative === "" || !safeRelativePath(relative)) {
        omitted.push({ type: "bind", destination, omitted: "outside_project" })
        continue
      }
      if (denied(relative)) {
        omitted.push({ type: "bind", destination, path: relative, omitted: "denied_path" })
        continue
      }
      const kind = await lstat(source).then(
        (stats) => (stats.isDirectory() ? "directory" : "other"),
        () => "missing",
      )
      if (kind !== "directory") {
        omitted.push({ type: "bind", destination, path: relative, omitted: "not_a_directory" })
        continue
      }
      // A contestant worktree holds the checkout's files at the same paths, under the same rules.
      if (!(await ignored(relative).catch(() => false))) {
        omitted.push({ type: "bind", destination, path: relative, omitted: "tracked_by_git" })
        continue
      }
      mounts.push({ index: index++, type: "bind", destination, from: source, path: relative })
    }
    if (!mounts.length && !omitted.length) continue
    planned.push({
      id: item.Id,
      paused: item.State.Paused === true,
      runImage: item.Image,
      record: {
        image: item.Config?.Image || item.Image,
        imageID: item.Image,
        compose: { origin, service, directory: relativeWithin(root, directory) ?? "", files: relativeFiles },
        ports: publishedPorts(item),
      },
      mounts,
      omitted,
    })
  }
  return planned
}

/** How a capture talks to Docker. Tests swap nothing: they run against a real daemon. */
interface DockerRunner {
  run(args: string[], timeout: number): Promise<string>
  /** Writes a command's standard output to `file`; resolves with its byte count. */
  stream(args: string[], file: string, timeout: number): Promise<number>
}

function runner(search: string): DockerRunner {
  return {
    run: (args, timeout) => docker(search, args, timeout),
    stream: (args, file, timeout) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn("docker", args, {
          cwd: os.tmpdir(),
          env: dockerEnvironment(search),
          stdio: ["ignore", "pipe", "ignore"],
        })
        const timer = setTimeout(() => child.kill("SIGKILL"), timeout)
        const output = createWriteStream(file, { flags: "wx", mode: 0o600 })
        let bytes = 0
        child.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.length
        })
        const written = pipeline(child.stdout, output)
        child.on("error", (error) => {
          clearTimeout(timer)
          reject(error)
        })
        child.on("close", (code) => {
          clearTimeout(timer)
          written.then(() => (code === 0 ? resolve(bytes) : reject(new Error(`docker exited with ${code}`))), reject)
        })
      }),
  }
}

/** A throwaway container of the service's own image: no network, root so it can read every file. */
function helper(image: string, name: string, mounts: readonly string[], script: string) {
  return [
    "run",
    "--rm",
    "--name",
    name,
    "--network",
    "none",
    "--user",
    "0:0",
    "--label",
    `${SNAPSHOT_LABEL}=helper`,
    "--entrypoint",
    "sh",
    ...mounts.flatMap((mount) => ["-v", mount]),
    image,
    "-c",
    script,
  ]
}

async function removeQuietly(docker: DockerRunner, kind: "container" | "volume", names: readonly string[]) {
  if (!names.length) return
  await docker
    .run(kind === "container" ? ["rm", "-f", ...names] : ["volume", "rm", "-f", ...names], 10_000)
    .catch(() => undefined)
}

/** Removes copy targets a crashed capture left behind. */
async function sweepStale(docker: DockerRunner, now: number) {
  const listed = await docker
    .run(
      ["volume", "ls", "--filter", `label=${SNAPSHOT_LABEL}`, "--format", `{{.Name}} {{.Label "${SNAPSHOT_LABEL}"}}`],
      5000,
    )
    .catch(() => "")
  const stale = listed
    .split("\n")
    .map((line) => line.trim().split(" "))
    .flatMap(([name, created]) =>
      name?.startsWith("agent-duel-snapshot-") && now - Number(created) > STALE_SNAPSHOT_MS ? [name] : [],
    )
  await removeQuietly(docker, "volume", stale)
}

interface Copied {
  readonly container: PlannedContainer
  readonly mount: PlannedMount
  readonly volume: string
  readonly bytes: number
}

export interface FrozenServices {
  readonly pausedMs: number
  readonly copied: readonly Copied[]
  readonly omitted: ReadonlyMap<PlannedMount, MountOmission>
}

/** The kibibytes `du -sk` printed for each `/agent-duel-source/<index>`, by index. */
function sizes(output: string) {
  const found = new Map<number, number>()
  for (const line of output.split("\n")) {
    const match = /^(\d+)\s+\/agent-duel-source\/(\d+)$/.exec(line.trim())
    if (match) found.set(Number(match[2]), Number(match[1]) * 1024)
  }
  return found
}

/**
 * Pauses the planned containers, copies their mounts into fresh snapshot volumes, and resumes them.
 * A container that was already paused is copied and left paused. Resolves once every container
 * this paused runs again.
 */
export async function freezeServiceVolumes(
  plan: readonly PlannedContainer[],
  docker: DockerRunner,
  budget: ServiceDataBudget = DEFAULT_SERVICE_DATA_BUDGET,
  now = Date.now(),
): Promise<FrozenServices> {
  const omitted = new Map<PlannedMount, MountOmission>()
  const chosen: { container: PlannedContainer; mounts: PlannedMount[] }[] = []
  let remaining = budget.bytes
  const measured = new Map<PlannedMount, number>()
  // Sized while the services still run: an estimate is enough to keep a turn within its budget.
  for (const container of plan) {
    if (!container.mounts.length) continue
    const name = `agent-duel-snapshot-${randomUUID()}`
    const output = await docker
      .run(
        helper(
          container.runImage,
          name,
          container.mounts.map((mount) => `${mount.from}:/agent-duel-source/${mount.index}:ro`),
          `du -sk ${container.mounts.map((mount) => `/agent-duel-source/${mount.index}`).join(" ")}`,
        ),
        15_000,
      )
      .catch(() => "")
    const found = sizes(output)
    const mounts: PlannedMount[] = []
    for (const mount of container.mounts) {
      const bytes = found.get(mount.index)
      if (bytes === undefined) omitted.set(mount, "size_unknown")
      else if (bytes > remaining) omitted.set(mount, "too_large")
      else {
        remaining -= bytes
        measured.set(mount, bytes)
        mounts.push(mount)
      }
    }
    if (mounts.length) chosen.push({ container, mounts })
  }
  if (!chosen.length) return { pausedMs: 0, copied: [], omitted }
  const targets = new Map<PlannedMount, string>()
  for (const { mounts } of chosen) {
    for (const mount of mounts) {
      const volume = `agent-duel-snapshot-${randomUUID()}`
      const created = await docker
        .run(["volume", "create", "--label", `${SNAPSHOT_LABEL}=${now}`, volume], 10_000)
        .then(
          () => true,
          () => false,
        )
      if (created) targets.set(mount, volume)
      else omitted.set(mount, "copy_failed")
    }
  }
  const pausing = chosen.filter(
    ({ container, mounts }) => !container.paused && mounts.some((mount) => targets.has(mount)),
  )
  const paused: string[] = []
  const copied: Copied[] = []
  const started = performance.now()
  try {
    if (pausing.length) {
      await docker.run(["pause", ...pausing.map(({ container }) => container.id)], 10_000)
      paused.push(...pausing.map(({ container }) => container.id))
    }
    const deadline = started + budget.pauseMs
    for (const { container, mounts } of chosen) {
      const copying = mounts.filter((mount) => targets.has(mount))
      if (!copying.length) continue
      const left = deadline - performance.now()
      if (left <= 0) {
        for (const mount of copying) omitted.set(mount, "too_slow")
        continue
      }
      const name = `agent-duel-snapshot-${randomUUID()}`
      const ok = await docker
        .run(
          helper(
            container.runImage,
            name,
            copying.flatMap((mount) => [
              `${mount.from}:/agent-duel-source/${mount.index}:ro`,
              `${targets.get(mount)}:/agent-duel-copy/${mount.index}`,
            ]),
            copying
              .map((mount) => `cp -a /agent-duel-source/${mount.index}/. /agent-duel-copy/${mount.index}/`)
              .join(" && "),
          ),
          Math.ceil(left),
        )
        .then(
          () => true,
          () => false,
        )
      if (!ok) {
        // A copy cut off by its deadline leaves its helper running against the paused volume.
        await removeQuietly(docker, "container", [name])
        for (const mount of copying) omitted.set(mount, performance.now() >= deadline ? "too_slow" : "copy_failed")
        continue
      }
      for (const mount of copying)
        copied.push({ container, mount, volume: targets.get(mount)!, bytes: measured.get(mount) ?? 0 })
    }
  } catch {
    for (const { mounts } of chosen)
      for (const mount of mounts) if (!omitted.has(mount)) omitted.set(mount, "copy_failed")
    copied.length = 0
  } finally {
    // A project whose services stay paused is broken for the person: retry the resume.
    for (let attempt = 0; attempt < 3 && paused.length; attempt++) {
      const resumed = await docker.run(["unpause", ...paused], 10_000).then(
        () => true,
        () => false,
      )
      if (resumed) paused.length = 0
    }
    if (paused.length) console.error("[arena-research-snapshot] Services could not be resumed after their copy")
  }
  const pausedMs = Math.round(performance.now() - started)
  const kept = new Set(copied.map((entry) => entry.volume))
  await removeQuietly(
    docker,
    "volume",
    [...targets.values()].filter((volume) => !kept.has(volume)),
  )
  return { pausedMs, copied, omitted }
}

/** Registry digests of the planned images, by local image ID. */
async function digestsOf(docker: DockerRunner, plan: readonly PlannedContainer[]) {
  const ids = [...new Set(plan.map((container) => container.runImage))]
  const found = new Map<string, string>()
  if (!ids.length) return found
  const images = JSON.parse(await docker.run(["image", "inspect", ...ids], 5000).catch(() => "[]")) as {
    Id?: string
    RepoDigests?: string[]
  }[]
  for (const image of images) {
    const digest = image.RepoDigests?.map((item) => item.split("@")[1]).find((item) => item && OID.test(item))
    if (image.Id && digest) found.set(image.Id, digest)
  }
  return found
}

/**
 * Writes each snapshot volume out as a tar under `target`, with the record, then removes the
 * snapshot volumes. Runs after the services resumed; a volume that cannot be written out is named.
 */
export async function exportServiceVolumes(input: {
  readonly plan: readonly PlannedContainer[]
  readonly frozen: FrozenServices
  readonly docker: DockerRunner
  readonly target: string
  readonly capturedAt: string
}) {
  const partial = `${input.target}.partial-${randomUUID()}`
  const archives = new Map<PlannedMount, { archive: string; bytes: number }>()
  const omitted = new Map(input.frozen.omitted)
  try {
    await mkdir(path.join(partial, VOLUMES_DIRNAME), { recursive: true, mode: 0o700 })
    for (const entry of input.frozen.copied) {
      const archive = `${VOLUMES_DIRNAME}/${entry.mount.index}.tar`
      const bytes = await input.docker
        .stream(
          helper(
            entry.container.runImage,
            `agent-duel-snapshot-${randomUUID()}`,
            [`${entry.volume}:/agent-duel-copy:ro`],
            "tar -C /agent-duel-copy -cf - .",
          ),
          path.join(partial, ...archive.split("/")),
          10 * 60_000,
        )
        .catch(() => undefined)
      if (bytes === undefined) {
        omitted.set(entry.mount, "export_failed")
        await rm(path.join(partial, ...archive.split("/")), { force: true })
      } else archives.set(entry.mount, { archive, bytes })
    }
    const digests = await digestsOf(input.docker, input.plan)
    const record: ServicesRecord = {
      format: "agent-duel-services",
      formatVersion: SERVICES_FORMAT_VERSION,
      capturedAt: input.capturedAt,
      pausedMs: input.frozen.pausedMs,
      containers: input.plan.map((container) => {
        const digest = digests.get(container.runImage)
        return {
          ...container.record,
          ...(digest ? { digest } : {}),
          mounts: [
            ...container.mounts.map((mount) => {
              const stored = archives.get(mount)
              return {
                type: mount.type,
                destination: mount.destination,
                ...(mount.path ? { path: mount.path } : {}),
                ...(stored ? stored : { omitted: omitted.get(mount) ?? "copy_failed" }),
              }
            }),
            ...container.omitted,
          ],
        }
      }),
      unsupported: [...UNSUPPORTED],
    }
    await writeFile(path.join(partial, SERVICES_RECORD_NAME), `${JSON.stringify(record)}\n`, { mode: 0o600 })
    await rm(input.target, { recursive: true, force: true })
    await rename(partial, input.target)
    return record
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined)
    throw error
  } finally {
    await removeQuietly(
      input.docker,
      "volume",
      input.frozen.copied.map((entry) => entry.volume),
    )
  }
}

/** What the freeze hands back: the battle waits for `frozen`, the export runs after it. */
export interface ServiceDataFreeze {
  /** False when the project runs no compose service with data to copy; nothing was paused. */
  readonly found: boolean
  readonly pausedMs: number
  /** Writes the copies out and the record; rejects when the record could not be written. */
  readonly finish: () => Promise<ServicesRecord>
}

/**
 * Freezes the data of the project's Docker services for a turn. Resolves once the services run
 * again; `finish` then writes the copies to `target`. Asks only a Docker that is already running.
 */
export async function freezeServiceData(input: {
  readonly root: string
  readonly search: string
  readonly target: string
  readonly budget?: ServiceDataBudget
  readonly capturedAt: () => string
  readonly docker?: DockerRunner
}): Promise<ServiceDataFreeze> {
  const docker = input.docker ?? runner(input.search)
  const nothing: ServiceDataFreeze = {
    found: false,
    pausedMs: 0,
    finish: () => Promise.reject(new Error("nothing to capture")),
  }
  if (!input.search && !input.docker) return nothing
  const running = await docker.run(["version", "--format", "{{.Server.Version}}"], 2000).then(
    () => true,
    () => false,
  )
  if (!running) return nothing
  const ids = (await docker.run(["ps", "-q", "--no-trunc"], 3000).catch(() => ""))
    .split("\n")
    .filter((id) => /^[0-9a-f]{64}$/.test(id))
    .slice(0, 100)
  if (!ids.length) return nothing
  const inspected = JSON.parse(await docker.run(["inspect", ...ids], 5000).catch(() => "[]")) as InspectedContainer[]
  const checkout = checkoutOf(input.root)
  const denied = deniedPathMatcher(LOCAL_DENIED_PATHS)
  const ignored = (relative: string) =>
    gitBytes({ root: checkout }, "check_ignore", ["check-ignore", "-q", "--", relative]).then(() => true)
  const plan = await planServiceData(inspected, checkout, denied, ignored)
  if (!plan.length) return nothing
  const capturedAt = input.capturedAt()
  await sweepStale(docker, Date.now())
  const frozen = await freezeServiceVolumes(plan, docker, input.budget)
  return {
    found: true,
    pausedMs: frozen.pausedMs,
    finish: () => exportServiceVolumes({ plan, frozen, docker, target: input.target, capturedAt }),
  }
}

/** Compresses `chunks` into `file` as one zstd frame; rejects with `SnapshotSkip` past `limit` bytes. */
async function compressFrame(chunks: AsyncIterable<Buffer> | Iterable<Buffer>, file: string, limit: number) {
  const meter = new Meter(limit)
  await pipeline(chunks, zstdCompressor(), meter, createWriteStream(file, { mode: 0o600 }))
  return meter.bytes
}

async function* volumeEntry(entry: { name: string; file: string; size: number }): AsyncGenerator<Buffer> {
  yield header({ name: Buffer.from(entry.name), mode: 0o644, size: entry.size, type: "0" })
  let read = 0
  for await (const chunk of createReadStream(entry.file)) {
    read += (chunk as Buffer).length
    yield chunk as Buffer
  }
  if (read !== entry.size) throw new Error("A volume tar changed while it was packaged")
  yield padding(entry.size)
}

/**
 * Packages the services' data: a pax tar, zstd compressed, whose first entry is the record and whose
 * other entries are the volume tars it names. A bind mount under a path the control plane denies is
 * left out here, with its tar, and named in the record.
 *
 * Each entry is its own zstd frame, so a volume is compressed before the record names it: one that
 * would take the archive past the services limit is left out as `too_large` and the rest still go.
 * A zstd reader reads concatenated frames as one stream.
 */
export async function exportServices(input: {
  readonly source: string
  readonly baseTree: string
  readonly limits: EffectiveLimits
  readonly destination: string
  readonly engine: Record<string, unknown>
}) {
  const started = performance.now()
  const text = await readFile(path.join(input.source, SERVICES_RECORD_NAME), "utf8").catch(() => undefined)
  if (text === undefined)
    throw new SnapshotSkip("services_not_captured", "no services record was written at the freeze")
  const record = JSON.parse(text) as ServicesRecord
  const denied = deniedPathMatcher(withLocalDeniedPaths(input.limits).deniedPaths)
  const limit = input.limits.maxServicesBytes ?? input.limits.maxArchiveBytes
  const partial = `${input.destination}.partial`
  const frames: string[] = []
  const meter = new Meter(limit)
  let mounts = 0
  let omitted = 0
  try {
    await mkdir(path.dirname(input.destination), { recursive: true })
    await rm(partial, { force: true })
    let used = 0
    const containers: CapturedContainer[] = []
    for (const container of record.containers) {
      const kept: CapturedMount[] = []
      for (const mount of container.mounts) {
        if (!mount.archive) {
          omitted++
          kept.push(mount)
          continue
        }
        const { archive: _archive, bytes: _bytes, ...rest } = mount
        if (mount.path && denied(mount.path)) {
          omitted++
          kept.push({ ...rest, omitted: "denied_path" })
          continue
        }
        const file = path.join(input.source, ...mount.archive.split("/"))
        const size = await stat(file).then((stats) => stats.size)
        const frame = `${partial}.${frames.length}`
        const room = limit - RECORD_RESERVE_BYTES - used
        const bytes =
          room > 0
            ? await compressFrame(volumeEntry({ name: mount.archive, file, size }), frame, room).catch(
                async (error: unknown) => {
                  await rm(frame, { force: true })
                  if (error instanceof SnapshotSkip) return undefined
                  throw error
                },
              )
            : undefined
        if (bytes === undefined) {
          omitted++
          kept.push({ ...rest, omitted: "too_large" })
          continue
        }
        used += bytes
        frames.push(frame)
        mounts++
        kept.push(mount)
      }
      containers.push({
        ...container,
        compose: { ...container.compose, files: container.compose.files.filter((file) => !denied(file)) },
        mounts: kept,
      })
    }
    const document = { ...record, baseTree: input.baseTree, containers, engine: input.engine }
    const meta = Buffer.from(`${JSON.stringify(document)}\n`)
    const head = `${partial}.head`
    const tail = `${partial}.tail`
    await compressFrame(
      [
        header({ name: Buffer.from(SERVICES_RECORD_NAME), mode: 0o644, size: meta.length, type: "0" }),
        meta,
        padding(meta.length),
      ],
      head,
      RECORD_RESERVE_BYTES,
    )
    await compressFrame([Buffer.alloc(1024)], tail, RECORD_RESERVE_BYTES)
    // Taken before head and tail join `frames` for cleanup: the generator reads it only once piped.
    const parts = [head, ...frames, tail]
    frames.push(head, tail)
    async function* archive(): AsyncGenerator<Buffer> {
      for (const file of parts) for await (const chunk of createReadStream(file)) yield chunk as Buffer
    }
    await pipeline(archive(), meter, createWriteStream(partial, { flags: "wx", mode: 0o600 }))
    await syncFile(partial)
    await rename(partial, input.destination)
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw error
  } finally {
    await Promise.all(frames.map((frame) => rm(frame, { force: true }).catch(() => undefined)))
  }
  return {
    path: input.destination,
    bytes: meter.bytes,
    sha256: meter.hash.digest("hex"),
    exportMs: Math.round(performance.now() - started),
    diagnostics: { containers: record.containers.length, mounts, omitted, pausedMs: record.pausedMs },
  }
}
