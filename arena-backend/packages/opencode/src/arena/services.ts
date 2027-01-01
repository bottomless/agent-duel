import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import path from "node:path"
import { darwinTable, processDirectories } from "./process-directories"
import type { ArenaPortAlias, CapturedService } from "./records"
import {
  commandListeners,
  groupListeners,
  protectedPids,
  readWindowsListeners,
  readWindowsProcesses,
  resumeWindowsGroup,
  suspendWindowsGroup,
  terminateWindowsGroup,
  windowsCommandListeners,
  windowsGroupAlive,
  windowsGroupListeners,
  windowsGroupProtected,
  windowsSnapshots,
} from "./windows-processes"

const PORT_ALIASES = ["PASEO_PORT", "PASEO_PORT2", "PASEO_PORT3"] as const
const MAX_COMMAND_BYTES = 512
const MAX_ARGUMENT_BYTES = 512
const MAX_ARGUMENTS = 128
export const SERVICE_OWNER_ENV = "PASEO_ARENA_OWNER_ID"
export const SERVICE_RELATIVE_CWD_ENV = "PASEO_ARENA_RELATIVE_CWD"

export function serviceOwnerID(worktree: string) {
  return createHash("sha256").update(path.resolve(worktree)).digest("hex")
}

export type ServiceListener = {
  readonly port: number
  readonly alias?: ArenaPortAlias
  readonly verifiedAt?: Date
}

export type ProcessSnapshot = {
  readonly pid: number
  readonly processGroupID?: number
  readonly cwd?: string
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly ownerID?: string
  readonly ownerRelativeCwd?: string
  /**
   * True for the first process of a terminal session: it holds a controlling terminal its
   * parent does not. That is an interactive shell — a contestant terminal, or the user's own
   * — and never a service the turn started, however deep in the worktree it stands.
   */
  readonly sessionShell?: boolean
  /** True for any process with a controlling terminal: a terminal's shell and what runs in it. */
  readonly terminal?: boolean
  /** A stable process start token (for example, `ps lstart`) used to reject reused PIDs. */
  readonly processStartIdentity?: string
  readonly listeners?: readonly ServiceListener[]
}

export type ManagedTerminalSnapshot = {
  readonly id: string
  readonly cwd: string
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly ownerID?: string
  readonly ownerRelativeCwd?: string
  readonly processStartIdentity?: string
  readonly listeners?: readonly ServiceListener[]
}

export type ServiceProxyRoute = CapturedService["proxyRoutes"][number]

/** One end of an open TCP connection: the process group that holds it, its own address and its peer's. */
export type PortConnection = { readonly processGroupID: number; readonly local: string; readonly remote: string }

export type ServiceAdapter = {
  /** Return all candidates. The implementation must not filter by port. */
  readonly listProcesses?: () => Promise<readonly ProcessSnapshot[]> | readonly ProcessSnapshot[]
  readonly listTerminals?: () => Promise<readonly ManagedTerminalSnapshot[]> | readonly ManagedTerminalSnapshot[]
  readonly stopProcessGroup?: (
    processGroupID: number,
    signal: "SIGTERM" | "SIGKILL",
  ) => Promise<void> | void
  readonly stopTerminal?: (terminalID: string) => Promise<void> | void
  readonly pauseProcessGroup?: (processGroupID: number, signal: "SIGSTOP" | "SIGCONT") => Promise<void> | void
  readonly processGroupAlive?: (processGroupID: number) => Promise<boolean> | boolean
  readonly terminalAlive?: (terminalID: string) => Promise<boolean> | boolean
  /** Re-scan listeners after stopping. A missing method means no listener data is available. */
  readonly listenersForProcessGroup?: (processGroupID: number) => Promise<readonly ServiceListener[]> | readonly ServiceListener[]
  /** The ports a contestant command listens on, given the pid of the shell it runs in. */
  readonly listenersForCommand?: (pid: number) => Promise<readonly ServiceListener[]> | readonly ServiceListener[]
  /** Open connections to a port, both ends of one inside the machine. A missing method means none are known. */
  readonly connectionsToPort?: (port: number) => Promise<readonly PortConnection[]> | readonly PortConnection[]
  readonly listenersForTerminal?: (terminalID: string) => Promise<readonly ServiceListener[]> | readonly ServiceListener[]
  readonly wait?: (milliseconds: number) => Promise<void> | void
  /** Refuse to signal groups shared with the daemon/test runner. */
  readonly isProtectedProcessGroup?: (processGroupID: number) => Promise<boolean> | boolean
}

export type CaptureServicesInput = {
  readonly worktree: string
  readonly adapter?: ServiceAdapter
  readonly processes?: readonly ProcessSnapshot[]
  readonly terminals?: readonly ManagedTerminalSnapshot[]
  readonly portAliases?: Partial<Record<ArenaPortAlias, number>>
  readonly proxyRoutes?: readonly ServiceProxyRoute[]
  readonly now?: Date
}

export type ServiceStopRecord = {
  readonly command: string
  readonly relativeCwd: string
  readonly status: "stopped" | "already_absent" | "failed"
  readonly verified: boolean
  readonly error?: string
  readonly captured: CapturedService
  readonly stoppedAt: Date
}

function bounded(value: string, limit: number) {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  if (Buffer.byteLength(normalized) <= limit) return normalized
  return `${normalized.slice(0, Math.max(0, limit - 1))}…`
}

export function normalizeCommand(command: string) {
  return bounded(command, MAX_COMMAND_BYTES)
}

export function normalizeArguments(args: readonly string[] = []) {
  return args.slice(0, MAX_ARGUMENTS).map((arg) => bounded(arg, MAX_ARGUMENT_BYTES))
}

function inside(root: string, candidate: string) {
  const relative = path.relative(root, path.resolve(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

// Stored with `/`, the form `safeOwnerRelativeCwd` gives an owner-reported directory.
function relativeCwd(root: string, cwd: string) {
  const relative = path.relative(root, path.resolve(cwd))
  return relative.replaceAll(path.sep, "/") || "."
}

function safeOwnerRelativeCwd(value: string | undefined) {
  if (!value) return "."
  const normalized = value.replaceAll("\\", "/")
  if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../")) return "."
  return normalized || "."
}

function relevantEnv(env: Readonly<Record<string, string | undefined>> | undefined) {
  if (!env) return {}
  const result: Record<string, string> = {}
  for (const key of Object.keys(env).sort()) {
    const value = env[key]
    if (value === undefined) continue
    // Keep the aliases and variables that can affect a listener. Do not persist the
    // complete contestant environment (which often contains tokens and absolute paths).
    if (!PORT_ALIASES.includes(key as ArenaPortAlias) && !/(?:PORT|HOST|URL)$/i.test(key)) continue
    result[key] = bounded(value, MAX_ARGUMENT_BYTES)
  }
  return result
}

function listenersFor(
  listeners: readonly ServiceListener[] | undefined,
  aliases: Partial<Record<ArenaPortAlias, number>> | undefined,
  now: Date,
) {
  const byPort = new Map<number, ArenaPortAlias>()
  for (const alias of PORT_ALIASES) {
    const port = aliases?.[alias]
    if (port !== undefined) byPort.set(port, alias)
  }
  return (listeners ?? [])
    .filter((listener) => Number.isInteger(listener.port) && listener.port > 0 && listener.port <= 65_535)
    .map((listener) => ({
      port: listener.port,
      ...(listener.alias || !byPort.has(listener.port) ? {} : { alias: byPort.get(listener.port) }),
      verifiedAt: listener.verifiedAt ?? now,
    }))
}

function routesFor(routes: readonly ServiceProxyRoute[] | undefined) {
  return (routes ?? []).map((route) => ({
    hostname: bounded(route.hostname, 255),
    ...(route.url ? { url: bounded(route.url, 1024) } : {}),
    active: route.active,
  }))
}

function processBelongsTo(root: string, process: Pick<ProcessSnapshot, "cwd" | "ownerID" | "processGroupID">) {
  if (process.processGroupID === undefined) return false
  return (
    (process.cwd !== undefined && inside(root, process.cwd)) ||
    process.ownerID === serviceOwnerID(root)
  )
}

function terminalBelongsTo(root: string, terminal: Pick<ManagedTerminalSnapshot, "cwd" | "ownerID" | "id">) {
  return Boolean(terminal.id) && (inside(root, terminal.cwd) || terminal.ownerID === serviceOwnerID(root))
}

function captureProcess(
  root: string,
  process: ProcessSnapshot,
  aliases: Partial<Record<ArenaPortAlias, number>> | undefined,
  routes: readonly ServiceProxyRoute[] | undefined,
  now: Date,
): CapturedService | undefined {
  if (!processBelongsTo(root, process)) return
  const cwdOwned = process.cwd !== undefined && inside(root, process.cwd)
  const expectedOwnerID = serviceOwnerID(root)
  const tokenOwned = process.ownerID === expectedOwnerID
  if (!cwdOwned && !tokenOwned) return
  const command = normalizeCommand(process.command)
  if (!command) return
  return {
    kind: "owned_process",
    command,
    args: normalizeArguments(process.args),
    env: relevantEnv(process.env),
    relativeCwd: cwdOwned ? relativeCwd(root, process.cwd!) : safeOwnerRelativeCwd(process.ownerRelativeCwd),
    ...(process.processGroupID === undefined ? {} : { processGroupID: process.processGroupID }),
    ...(tokenOwned ? { ownerID: expectedOwnerID } : {}),
    ...(process.processStartIdentity === undefined ? {} : { processStartIdentity: process.processStartIdentity }),
    listeners: listenersFor(process.listeners, aliases, now),
    proxyRoutes: routesFor(routes),
    capturedAt: now,
    verifiedAt: now,
  }
}

function captureTerminal(
  root: string,
  terminal: ManagedTerminalSnapshot,
  aliases: Partial<Record<ArenaPortAlias, number>> | undefined,
  routes: readonly ServiceProxyRoute[] | undefined,
  now: Date,
): CapturedService | undefined {
  const cwdOwned = inside(root, terminal.cwd)
  const expectedOwnerID = serviceOwnerID(root)
  const tokenOwned = terminal.ownerID === expectedOwnerID
  if (!terminalBelongsTo(root, terminal) || (!cwdOwned && !tokenOwned)) return
  const command = normalizeCommand(terminal.command)
  if (!command) return
  return {
    kind: "owned_process",
    command,
    args: normalizeArguments(terminal.args),
    env: relevantEnv(terminal.env),
    relativeCwd: cwdOwned ? relativeCwd(root, terminal.cwd) : safeOwnerRelativeCwd(terminal.ownerRelativeCwd),
    managedTerminalID: bounded(terminal.id, 256),
    ...(tokenOwned ? { ownerID: expectedOwnerID } : {}),
    ...(terminal.processStartIdentity === undefined ? {} : { processStartIdentity: terminal.processStartIdentity }),
    listeners: listenersFor(terminal.listeners, aliases, now),
    proxyRoutes: routesFor(routes),
    capturedAt: now,
    verifiedAt: now,
  }
}

async function resolved<A>(value: A | Promise<A>) {
  return await value
}

/** Capture process groups and managed terminals belonging to one worktree. */
export async function captureOwnedServices(input: CaptureServicesInput): Promise<readonly CapturedService[]> {
  const root = path.resolve(input.worktree)
  const adapter = input.adapter ?? defaultServiceAdapter
  const now = input.now ?? new Date()
  const processes = input.processes ?? (adapter.listProcesses ? await resolved(adapter.listProcesses()) : [])
  const terminals = input.terminals ?? (adapter.listTerminals ? await resolved(adapter.listTerminals()) : [])
  // Explicit snapshots are already deterministic input; do not consult the host process table
  // while unit tests or a restart reconciler supplies them.
  const protectedGroup = input.processes === undefined ? adapter.isProtectedProcessGroup : undefined
  const captured: CapturedService[] = []
  const inspectedGroups = new Set<number>()
  for (const item of processes) {
    // A terminal's shell lives in the worktree by design. It is the user's session, not a
    // service the turn started, so it is never captured and never stopped. What the user runs
    // inside it shares the shell's terminal and is captured normally.
    if (item.sessionShell) continue
    if (!processBelongsTo(root, item) || item.processGroupID === undefined || inspectedGroups.has(item.processGroupID)) {
      continue
    }
    inspectedGroups.add(item.processGroupID)
    if (item.processGroupID !== undefined && protectedGroup && await resolved(protectedGroup(item.processGroupID))) continue
    const listeners =
      item.listeners ??
      (item.processGroupID !== undefined && adapter.listenersForProcessGroup
        ? await resolved(adapter.listenersForProcessGroup(item.processGroupID))
        : undefined)
    const record = captureProcess(root, { ...item, ...(listeners ? { listeners } : {}) }, input.portAliases, input.proxyRoutes, now)
    if (record) captured.push(record)
  }
  const terminalRecords: CapturedService[] = []
  for (const item of terminals) {
    if (!terminalBelongsTo(root, item)) continue
    const listeners =
      item.listeners ??
      (adapter.listenersForTerminal ? await resolved(adapter.listenersForTerminal(item.id)) : undefined)
    const record = captureTerminal(root, { ...item, ...(listeners ? { listeners } : {}) }, input.portAliases, input.proxyRoutes, now)
    if (record) terminalRecords.push(record)
  }
  // A terminal can also appear in the process table. Keep one durable record for a managed
  // terminal and one for an independently owned process group, never one record per listener.
  const seen = new Set<string>()
  return [...captured, ...terminalRecords].filter((item) => {
    const key = item.managedTerminalID
      ? `terminal:${item.managedTerminalID}`
      : item.processGroupID === undefined
        ? `process:${item.command}:${item.relativeCwd}`
        : `group:${item.processGroupID}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export const captureServices = captureOwnedServices

/** Assign each observed listener one stable preview alias and route, including listeners on ad-hoc ports. */
export function assignProxyRoutes(
  services: readonly CapturedService[],
  routes: readonly ServiceProxyRoute[],
): CapturedService[] {
  const byAlias = new Map(routes.flatMap((route) => (route.alias ? [[route.alias, route] as const] : [])))
  const explicit = new Set(
    services.flatMap((service) =>
      service.listeners.flatMap((listener) =>
        listener.alias && PORT_ALIASES.includes(listener.alias) ? [listener.alias] : [],
      ),
    ),
  )
  const available = PORT_ALIASES.filter((alias) => !explicit.has(alias))
  let nextAlias = 0
  return services.map((service) => {
    const listeners = service.listeners.map((listener) => {
      const assigned = listener.alias ?? available[nextAlias++]
      return { ...listener, ...(assigned ? { alias: assigned } : {}) }
    })
    return {
      ...service,
      listeners,
      proxyRoutes: listeners.flatMap((listener) => {
        if (!listener.alias) return []
        const route = byAlias.get(listener.alias)
        return route ? [{ ...route, port: listener.port }] : []
      }),
    }
  })
}

/**
 * Whether two discoveries found the same services. Every capture stamps `capturedAt` and
 * `verifiedAt` with the time it ran, and nothing reads them back, so they are left out: a battle
 * waiting for its vote rediscovers the same servers every second and must not rewrite the run.
 */
export function sameServices(
  left: readonly CapturedService[] | undefined,
  right: readonly CapturedService[] | undefined,
) {
  return comparable(left) === comparable(right)
}

const comparable = (services: readonly CapturedService[] | undefined) =>
  JSON.stringify(services, (key, value) => (key === "capturedAt" || key === "verifiedAt" ? undefined : value))

/** Reuse proxy routes persisted on a run when the live preview registry is unavailable. */
export function persistedProxyRoutes(
  services: readonly Pick<CapturedService, "proxyRoutes">[] | undefined,
): readonly ServiceProxyRoute[] {
  return services?.flatMap((service) => service.proxyRoutes) ?? []
}

/** Reconcile live state after a daemon restart using the same identity/CWD rules as stopping. */
export async function rediscoverOwnedServices(input: CaptureServicesInput): Promise<readonly CapturedService[]> {
  return captureOwnedServices(input)
}

function ownedCandidate(root: string, record: CapturedService, candidate: { cwd?: string; ownerID?: string }) {
  if (candidate.cwd !== undefined && inside(root, candidate.cwd)) return true
  return record.ownerID !== undefined && candidate.ownerID === record.ownerID && record.ownerID === serviceOwnerID(root)
}

function matchingProcess(root: string, record: CapturedService, candidates: readonly ProcessSnapshot[]) {
  return candidates.find((candidate) => {
    if (candidate.sessionShell) return false
    if (record.processGroupID === undefined || candidate.processGroupID === undefined) return false
    if (candidate.processGroupID !== record.processGroupID || !ownedCandidate(root, record, candidate)) return false
    // The stamped owner survives exec and chdir across every member of the
    // process group. If its original shell exited, a surviving child has a
    // different start identity but is still part of the same owned group.
    if (record.ownerID !== undefined && candidate.ownerID === record.ownerID) return true
    // A reused process group is not ours. If either side has a start identity, both must match.
    return record.processStartIdentity === undefined || candidate.processStartIdentity === record.processStartIdentity
  })
}

function matchingTerminal(root: string, record: CapturedService, candidates: readonly ManagedTerminalSnapshot[]) {
  return candidates.find((candidate) => {
    if (!record.managedTerminalID || candidate.id !== record.managedTerminalID || !ownedCandidate(root, record, candidate)) return false
    if (record.ownerID !== undefined && candidate.ownerID === record.ownerID) return true
    return record.processStartIdentity === undefined || candidate.processStartIdentity === record.processStartIdentity
  })
}

async function rediscover(root: string, record: CapturedService, adapter: ServiceAdapter) {
  const processes = adapter.listProcesses ? await resolved(adapter.listProcesses()) : []
  const terminals = adapter.listTerminals ? await resolved(adapter.listTerminals()) : []
  const matchedProcess = matchingProcess(root, record, processes)
  const process = matchedProcess && adapter.isProtectedProcessGroup && await resolved(adapter.isProtectedProcessGroup(matchedProcess.processGroupID!))
    ? undefined
    : matchedProcess
  return {
    process,
    terminal: matchingTerminal(root, record, terminals),
  }
}

async function listenersReleased(
  record: CapturedService,
  adapter: ServiceAdapter,
  processGroupID: number | undefined,
  terminalID: string | undefined,
) {
  const listeners = processGroupID !== undefined && adapter.listenersForProcessGroup
    ? await resolved(adapter.listenersForProcessGroup(processGroupID))
    : terminalID !== undefined && adapter.listenersForTerminal
      ? await resolved(adapter.listenersForTerminal(terminalID))
      : undefined
  if (listeners === undefined) return true
  return listeners.length === 0
}

async function ownerStillPresent(
  root: string,
  record: CapturedService,
  adapter: ServiceAdapter,
  processGroupID: number | undefined,
  terminalID: string | undefined,
) {
  if (processGroupID !== undefined && adapter.processGroupAlive) {
    return await resolved(adapter.processGroupAlive(processGroupID))
  }
  if (terminalID !== undefined && adapter.terminalAlive) {
    return await resolved(adapter.terminalAlive(terminalID))
  }
  const owner = await rediscover(root, record, adapter)
  return owner.process !== undefined || owner.terminal !== undefined
}

/**
 * Whether the owner and its listeners are both gone, or `undefined` when the probes could not
 * answer. The caller must treat `undefined` as "still there": an unanswerable probe is the one
 * case where guessing absence would let Arena trash a worktree with a live server inside it.
 */
async function provenAbsent(
  root: string,
  record: CapturedService,
  adapter: ServiceAdapter,
  processGroupID: number | undefined,
  terminalID: string | undefined,
): Promise<boolean | undefined> {
  try {
    if (await ownerStillPresent(root, record, adapter, processGroupID, terminalID)) return false
    return await listenersReleased(record, adapter, processGroupID, terminalID)
  } catch {
    return undefined
  }
}

/**
 * Stop each captured owner without ever using a port as an ownership key. The adapter is
 * deliberately injectable so restart, PID reuse, listener release, and terminal failures can
 * be tested without spawning or killing real processes.
 */
export async function stopOwnedServices(
  services: readonly CapturedService[],
  options: {
    readonly worktree: string
    readonly adapter?: ServiceAdapter
    readonly graceMs?: number
    readonly now?: Date
  },
): Promise<readonly ServiceStopRecord[]> {
  const adapter = options.adapter ?? defaultServiceAdapter
  const root = path.resolve(options.worktree)
  const stoppedGroups = new Set<number>()
  const stoppedTerminals = new Set<string>()
  const results: ServiceStopRecord[] = []
  for (const record of services) {
    const stoppedAt = options.now ?? new Date()
    const owner = await rediscover(root, record, adapter)
    const group = owner.process?.processGroupID
    const terminal = owner.terminal?.id
    if (!owner.process && !owner.terminal) {
      results.push({ ...stopRecord(record, "already_absent", true, stoppedAt), stoppedAt })
      continue
    }
    try {
      if (group !== undefined && adapter.stopProcessGroup && !stoppedGroups.has(group)) {
        stoppedGroups.add(group)
        await resolved(adapter.stopProcessGroup(group, "SIGTERM"))
      }
      if (terminal !== undefined && adapter.stopTerminal && !stoppedTerminals.has(terminal)) {
        stoppedTerminals.add(terminal)
        await resolved(adapter.stopTerminal(terminal))
      }
      if (adapter.wait && (options.graceMs ?? 0) > 0) await resolved(adapter.wait(options.graceMs ?? 0))
      let alive = await ownerStillPresent(root, record, adapter, group, terminal)
      if (alive && group !== undefined && adapter.stopProcessGroup) {
        await resolved(adapter.stopProcessGroup(group, "SIGKILL"))
        if (adapter.wait && (options.graceMs ?? 0) > 0) await resolved(adapter.wait(options.graceMs ?? 0))
        alive = await ownerStillPresent(root, record, adapter, group, terminal)
      }
      const released = !alive && await listenersReleased(record, adapter, group, terminal)
      results.push({ ...stopRecord(record, released ? "stopped" : "failed", released, stoppedAt), stoppedAt, ...(released ? {} : { error: "owner or listener is still present" }) })
    } catch (cause) {
      // A throw is a symptom, not a verdict. The owner may have exited on its own between
      // rediscovery and the signal, which is the outcome we wanted — so look at the machine
      // before recording anything. Only an owner and listeners that are provably gone earn
      // `already_absent`; a probe that cannot answer stays a failure.
      const absent = await provenAbsent(root, record, adapter, group, terminal)
      results.push(
        absent === true
          ? { ...stopRecord(record, "already_absent", true, stoppedAt), stoppedAt }
          : {
              ...stopRecord(record, "failed", false, stoppedAt),
              stoppedAt,
              error: cause instanceof Error ? cause.message : String(cause),
            },
      )
    }
  }
  return results
}

/**
 * Whether something besides the services themselves is connected to one of their ports, such as a
 * browser showing a preview: a dev server's page keeps a socket open for hot reload. A connection
 * between two of the services, such as a frontend and its API, does not count. Windows reports no
 * connections, so there nothing reads as in use.
 */
export async function servicesInUse(
  services: readonly CapturedService[],
  adapter: ServiceAdapter = defaultServiceAdapter,
) {
  const groups = new Set(services.flatMap((service) => service.processGroupID ?? []))
  const ports = new Set(services.flatMap((service) => service.listeners.map((listener) => listener.port)))
  for (const port of ports) {
    const connections = (await resolved(adapter.connectionsToPort?.(port))) ?? []
    const own = new Set(connections.filter((item) => groups.has(item.processGroupID)).map((item) => item.local))
    if (connections.some((item) => item.local.endsWith(`:${port}`) && !own.has(item.remote))) return true
  }
  return false
}

function stopRecord(record: CapturedService, status: ServiceStopRecord["status"], verified: boolean, _stoppedAt: Date) {
  return {
    command: record.command,
    relativeCwd: record.relativeCwd,
    status,
    verified,
    captured: record,
  }
}

export const stopServices = stopOwnedServices

/**
 * Pauses the worktree's own process groups and returns them for `resumeProcessGroups`. A dev
 * server or build watcher the contestant left running can delete a file between Git listing and
 * reading it, or rewrite it, and fails the result snapshot on every attempt while it keeps
 * churning. Paused, it stays alive, so the voter still opens its preview. A group with a
 * controlling terminal is left running: stopping a terminal's job hands the terminal back to its
 * shell as a suspended job. Contestant commands start in their own session, without one. A group
 * that cannot be signalled keeps running, and the snapshot's own retry is all that covers it.
 * Windows has neither signals nor terminals to tell by; see `suspendWindowsGroup`.
 */
export async function pauseOwnedProcessGroups(
  worktree: string,
  adapter: ServiceAdapter = defaultServiceAdapter,
): Promise<readonly number[]> {
  const pause = adapter.pauseProcessGroup
  if (!adapter.listProcesses || !pause) return []
  const root = path.resolve(worktree)
  const processes = await resolved(adapter.listProcesses())
  const withTerminal = new Set(processes.flatMap((item) => (item.terminal ? [item.processGroupID] : [])))
  const groups = new Set<number>()
  for (const item of processes) {
    const group = item.processGroupID
    if (group === undefined || item.sessionShell || !processBelongsTo(root, item)) continue
    if (withTerminal.has(group) || groups.has(group)) continue
    if (adapter.isProtectedProcessGroup && (await resolved(adapter.isProtectedProcessGroup(group)))) continue
    groups.add(group)
  }
  const paused: number[] = []
  for (const group of groups) {
    try {
      await resolved(pause(group, "SIGSTOP"))
      paused.push(group)
    } catch {
      // Left running; see above.
    }
  }
  return paused
}

/** Resumes the groups `pauseOwnedProcessGroups` paused. A group that has since gone is skipped. */
export async function resumeProcessGroups(
  groups: readonly number[],
  adapter: ServiceAdapter = defaultServiceAdapter,
): Promise<void> {
  for (const group of groups) {
    try {
      await resolved(adapter.pauseProcessGroup?.(group, "SIGCONT"))
    } catch {
      // A group that cannot be resumed is one that no longer exists.
    }
  }
}

// Without `ps` nothing is listed. Without `lsof` a service stamped with the owner marker is still
// found and stopped through `ps`, but ports go unread.
const MISSING_TOOL_HINTS: Readonly<Record<string, string>> = {
  lsof: "service ports cannot be read; install the `lsof` package",
  ps: "contestant services cannot be captured or stopped; install the `procps` package (`procps-ng` on Fedora and Arch)",
}

const reportedMissingTools = new Set<string>()

/**
 * Capture reads the process table through `lsof` and `ps`. macOS always ships both, but a minimal
 * Linux install can lack either, and then its lookups come back empty with nothing to say why.
 * Say it once per tool so the log names the fix.
 */
export function reportMissingTool(command: string, cause: unknown, warn: (message: string) => void = console.warn) {
  if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return
  if (reportedMissingTools.has(command)) return
  reportedMissingTools.add(command)
  const hint = MISSING_TOOL_HINTS[command] ?? `install \`${command}\``
  warn(`[arena-services] \`${command}\` is not on PATH: ${hint}`)
}

async function commandOutput(command: string, args: readonly string[]) {
  return await new Promise<string>((resolve) => {
    // `ps lstart` is parsed as a fixed 24-character column below. That width only holds in the
    // C locale: a Polish "czw." weekday is one character wider than "śr.", so with the user's
    // LANG every process line failed to parse on some days of the week and no service was captured.
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C" },
    })
    let output = ""
    child.stdout.on("data", (chunk) => { output += String(chunk) })
    child.once("error", (cause) => {
      reportMissingTool(command, cause)
      resolve("")
    })
    child.once("close", () => resolve(output))
  })
}

function parseOwnerProcesses(output: string) {
  const result = new Map<number, { ownerID: string; ownerRelativeCwd?: string }>()
  for (const line of output.split("\n")) {
    const process = line.trim().match(/^(\d+)\s+(.*)$/)
    if (!process) continue
    const owner = process[2]!.match(/(?:^|\s)PASEO_ARENA_OWNER_ID=([a-f0-9]{64})(?:\s|$)/)
    if (!owner) continue
    const relative = process[2]!.match(/(?:^|\s)PASEO_ARENA_RELATIVE_CWD=([^\s]+)(?:\s|$)/)
    let ownerRelativeCwd: string | undefined
    if (relative) {
      try {
        ownerRelativeCwd = decodeURIComponent(relative[1]!)
      } catch {
        ownerRelativeCwd = undefined
      }
    }
    result.set(Number(process[1]), {
      ownerID: owner[1]!,
      ...(ownerRelativeCwd ? { ownerRelativeCwd } : {}),
    })
  }
  return result
}

function splitCommand(line: string) {
  const tokens = line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  const unquote = (token: string) => token.length >= 2 && ((token[0] === '"' && token.at(-1) === '"') || (token[0] === "'" && token.at(-1) === "'")) ? token.slice(1, -1) : token
  return tokens.map(unquote)
}

export type TerminalProcessRow = { readonly pid: number; readonly ppid: number; readonly tty: string }

/** `ps -o tty=` prints `??` on macOS and `?` on Linux for a process with no controlling terminal. */
export function hasControllingTerminal(tty: string) {
  return tty !== "" && tty !== "?" && tty !== "??"
}

type ProcessTableRow = TerminalProcessRow & {
  readonly processGroupID: number
  readonly start: string
  /** Empty when `ps` has none to show. The row still counts as a parent. */
  readonly command: string
}

/** Reads `ps -o pid=,ppid=,pgid=,tty=,lstart=,command=`. */
export function parseProcessTable(output: string): readonly ProcessTableRow[] {
  const rows: ProcessTableRow[] = []
  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.{24})(?:\s+(.*))?$/)
    if (!match) continue
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      processGroupID: Number(match[3]),
      tty: match[4]!,
      start: match[5]!,
      command: match[6] ?? "",
    })
  }
  return rows
}

/**
 * The process that opened a terminal session holds a controlling terminal its parent does not:
 * an interactive shell, whether the daemon opened it for a contestant seat or the user opened
 * it themselves. Everything started inside it inherits that same terminal from a parent that
 * already has it, so only the shell matches — a dev server the user runs there is still found.
 * A process whose parent is gone or is init is left alone: it could be anything.
 */
export function sessionShellPids(rows: readonly TerminalProcessRow[]): ReadonlySet<number> {
  const terminalByPid = new Map(rows.map((row) => [row.pid, row.tty] as const))
  const shells = new Set<number>()
  for (const row of rows) {
    if (!hasControllingTerminal(row.tty)) continue
    if (row.ppid <= 1) continue
    const parentTerminal = terminalByPid.get(row.ppid)
    if (parentTerminal === undefined || hasControllingTerminal(parentTerminal)) continue
    shells.add(row.pid)
  }
  return shells
}

/**
 * Periodic discovery asks macOS itself, and `ps` only when that fails. What stops or pauses something, or
 * looks for an open terminal first, always reads through `ps`. That runs as root, so it also sees an owner
 * marker in another user's arguments, or on a setuid program the user started. Nothing here sees the
 * environment of a process `sudo` started, or of a program macOS protects, such as its own.
 */
async function listRealProcesses(discovery = false): Promise<readonly ProcessSnapshot[]> {
  if (process.platform === "win32") return windowsSnapshots(await readWindowsProcesses())
  // No limit: giving up would read as "no terminal is open here", and what runs under one would be stopped.
  const directories = (await processDirectories({ timeout: 0 })) ?? []
  const cwds = new Map(directories.map((row) => [row.pid, row.directory] as const))
  // The shell hook stamps child environments before launch. Reading only the
  // ownership marker lets a service remain discoverable after it changes cwd.
  // The complete process environment is neither logged nor persisted.
  const native = discovery && process.platform === "darwin" ? await darwinTable() : null
  const owners = parseOwnerProcesses(native?.owners ?? (await commandOutput("ps", ["axeww", "-o", "pid=,command="])))
  // The engine is always listed, even with no cwd to show: its row says which group is its own.
  const pids = [...new Set([process.pid, ...cwds.keys(), ...owners.keys()])].sort((a, b) => a - b)
  // Every process, not only `pids`: a terminal's shell is told apart by its parent, which may not be one of them.
  const table = parseProcessTable(
    native?.table ?? (await commandOutput("ps", ["axww", "-o", "pid=,ppid=,pgid=,tty=,lstart=,command="])),
  )
  const shells = sessionShellPids(table)
  const byPid = new Map(table.map((row) => [row.pid, row] as const))
  return pids.flatMap((pid) => {
    const details = byPid.get(pid)
    if (!details?.command) return []
    const tokens = splitCommand(details.command)
    const owner = owners.get(pid)
    return [{
      pid,
      processGroupID: details.processGroupID,
      ...(cwds.has(pid) ? { cwd: cwds.get(pid) } : {}),
      command: tokens[0] ?? details.command,
      args: tokens.slice(1),
      ...(owner ?? {}),
      ...(shells.has(pid) ? { sessionShell: true } : {}),
      ...(hasControllingTerminal(details.tty) ? { terminal: true } : {}),
      processStartIdentity: details.start,
    }]
  })
}

async function realListeners(processGroupID: number) {
  if (process.platform === "win32") return await windowsGroupListeners(processGroupID)
  const output = await commandOutput("lsof", ["-nP", "-a", "-g", String(processGroupID), "-iTCP", "-sTCP:LISTEN", "-FnP"])
  return output.split("\n").flatMap((line) => {
    const match = line.match(/^n.*:(\d+)$/)
    if (!match) return []
    const port = Number(match[1])
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? [{ port }] : []
  })
}

export function parseConnections(output: string): readonly PortConnection[] {
  const rows: PortConnection[] = []
  let processGroupID: number | undefined
  for (const line of output.split("\n")) {
    if (line.startsWith("g")) processGroupID = Number(line.slice(1))
    const ends = line.match(/^n(\S+)->(\S+)/)
    if (ends && processGroupID !== undefined) rows.push({ processGroupID, local: ends[1]!, remote: ends[2]! })
  }
  return rows
}

async function realConnections(port: number) {
  if (process.platform === "win32") return []
  return parseConnections(await commandOutput("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-Fgn"]))
}

/**
 * Whether a terminal session's shell works under any of `roots`: someone has a terminal open
 * there, the user's own or a contestant seat's. Its shell is never a service, and what runs in it
 * is theirs.
 */
export async function terminalOpenUnder(roots: readonly string[], adapter: ServiceAdapter = defaultServiceAdapter) {
  const processes = adapter.listProcesses ? await resolved(adapter.listProcesses()) : []
  return processes.some(
    (item) =>
      item.sessionShell && item.cwd !== undefined && roots.some((root) => inside(path.resolve(root), item.cwd!)),
  )
}

export const defaultServiceAdapter: ServiceAdapter = {
  listProcesses: () => listRealProcesses(),
  listTerminals: () => [],
  stopProcessGroup: (processGroupID, signal) => {
    // Windows has no signals to ask with: both steps terminate the group's members.
    if (process.platform === "win32") return terminateWindowsGroup(processGroupID)
    try {
      process.kill(-processGroupID, signal)
    } catch (cause) {
      // ESRCH is the outcome the signal was asking for: the group drained between
      // rediscovery and the kill. `processGroupAlive` below already reads the same errno
      // from the same syscall as "gone"; this keeps the two in agreement. Every other
      // errno — EPERM above all — is a real failure and has to keep throwing, because a
      // group we may not signal is one we must never report as stopped.
      if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause
    }
  },
  pauseProcessGroup: (processGroupID, signal) => {
    if (process.platform === "win32") {
      return signal === "SIGSTOP" ? suspendWindowsGroup(processGroupID) : resumeWindowsGroup(processGroupID)
    }
    process.kill(-processGroupID, signal)
  },
  processGroupAlive: (processGroupID) => {
    if (process.platform === "win32") return windowsGroupAlive(processGroupID)
    try { process.kill(-processGroupID, 0); return true } catch { return false }
  },
  listenersForProcessGroup: realListeners,
  // Core starts each command's shell as a process group of its own, except on Windows.
  listenersForCommand: (pid) => (process.platform === "win32" ? windowsCommandListeners(pid) : realListeners(pid)),
  connectionsToPort: realConnections,
  wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  isProtectedProcessGroup: async (processGroupID) => {
    if (process.platform === "win32") return await windowsGroupProtected(processGroupID)
    const own = Number((await commandOutput("ps", ["-o", "pgid=", "-p", String(process.pid)])).trim())
    return Number.isInteger(own) && own > 0 && own === processGroupID
  },
}

function once<A>(read: () => Promise<A>) {
  let value: Promise<A> | undefined
  return () => (value ??= read())
}

/**
 * A capture-only adapter that reads the process table once and answers every question from that
 * read. `captureOwnedServices` with the default adapter reads the whole table again for each owned
 * group's protection check and listeners: on Windows a full walk of every process's memory, ~25 ms
 * on the engine's own thread; elsewhere `lsof` and `ps`. Stopping keeps the default adapter, which
 * reads after every signal.
 */
export function processTableSnapshot(): ServiceAdapter {
  if (process.platform === "win32") {
    const rows = once(readWindowsProcesses)
    const listeners = once(readWindowsListeners)
    return {
      listProcesses: once(async () => windowsSnapshots(await rows())),
      listTerminals: () => [],
      isProtectedProcessGroup: async (group) => protectedPids(await rows()).has(group),
      listenersForProcessGroup: async (group) => groupListeners(await rows(), await listeners(), group),
      listenersForCommand: async (pid) => commandListeners(await rows(), await listeners(), pid),
    }
  }
  const processes = once(() => listRealProcesses(true))
  const byGroup = new Map<number, Promise<readonly ServiceListener[]>>()
  return {
    listProcesses: processes,
    listTerminals: () => [],
    isProtectedProcessGroup: async (group) =>
      (await processes()).some((item) => item.pid === process.pid && item.processGroupID === group),
    listenersForProcessGroup: (group) => {
      const listeners = byGroup.get(group) ?? realListeners(group)
      byGroup.set(group, listeners)
      return listeners
    },
    listenersForCommand: (pid) => {
      const listeners = byGroup.get(pid) ?? realListeners(pid)
      byGroup.set(pid, listeners)
      return listeners
    },
  }
}

/**
 * How long one read of the process table answers periodic discovery. Every open Arena stream
 * discovers on the whole second (`stream.ts`), both runs of each and every chat at once, so one
 * read serves them all instead of one per run per stream.
 */
export const SHARED_PROCESS_TABLE_MS = 250

let sharedTable: { readonly at: number; readonly adapter: ServiceAdapter } | undefined

/** The `processTableSnapshot` periodic discovery shares, taken anew once the last one is older than `SHARED_PROCESS_TABLE_MS`. */
export function sharedProcessTable(now = Date.now()): ServiceAdapter {
  const age = sharedTable ? now - sharedTable.at : Number.POSITIVE_INFINITY
  if (sharedTable && age >= 0 && age < SHARED_PROCESS_TABLE_MS) return sharedTable.adapter
  const adapter = processTableSnapshot()
  sharedTable = { at: now, adapter }
  return adapter
}

export * as ArenaServices from "./services"
