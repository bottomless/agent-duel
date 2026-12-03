import { spawn, execFile } from "child_process"
import { existsSync } from "fs"
import path from "path"
import { promisify } from "util"

/**
 * Starting and stopping the OneDrive client, which reads `odignore.txt` only when it starts.
 *
 * Tested on OneDrive 26.212 (2026-12-02): after `OneDrive.exe /shutdown` the sync service
 * (`OneDrive.Sync.Service.exe`) lingered or hung in every round, and a client started beside it
 * came up idle and synced nothing until the service was killed. So the restart waits for both to
 * exit, kills what is left after the wait, then starts the client again with `/background`.
 */
export const CLIENT_IMAGE = "OneDrive.exe"
export const SERVICE_IMAGE = "OneDrive.Sync.Service.exe"

export type ProcessEntry = { readonly image: string; readonly pid: number }

export type ProcessControl = {
  /** This user's processes with the given image names. */
  readonly list: (images: readonly string[]) => Promise<ProcessEntry[]>
  readonly kill: (pid: number) => Promise<void>
  /** Run and wait, for `/shutdown`. */
  readonly run: (file: string, args: readonly string[]) => Promise<void>
  /** Start without waiting and without tying the child to Agent Duel's lifetime. */
  readonly start: (file: string, args: readonly string[]) => Promise<void>
  /**
   * Start a process outside Agent Duel that finishes the restart if Agent Duel stops halfway:
   * it waits for `watched` to exit, kills what is left, and starts `file` unless a new client
   * already runs. It ends on its own once the restart is done. Resolves to its PID.
   */
  readonly guard: (
    file: string,
    args: readonly string[],
    watched: readonly ProcessEntry[],
  ) => Promise<number | undefined>
  readonly exists: (file: string) => boolean
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
}

/** Where OneDrive installs: per machine under Program Files, or per user under LocalAppData. */
export function clientExecutables(env: Readonly<Record<string, string | undefined>>) {
  return [
    env.ProgramFiles && path.win32.join(env.ProgramFiles, "Microsoft OneDrive", CLIENT_IMAGE),
    env["ProgramFiles(x86)"] && path.win32.join(env["ProgramFiles(x86)"], "Microsoft OneDrive", CLIENT_IMAGE),
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Microsoft", "OneDrive", CLIENT_IMAGE),
  ].filter((file): file is string => Boolean(file))
}

export type RestartOutcome =
  | { readonly kind: "restarted"; readonly killed: number }
  /** Not running: it reads the file whenever the user starts it. */
  | { readonly kind: "not-running" }
  | { readonly kind: "failed"; readonly reason: string }

export type RestartOptions = {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly control: ProcessControl
  readonly exitTimeoutMs?: number
  readonly pollMs?: number
}

export async function isClientRunning(control: ProcessControl) {
  return (await control.list([CLIENT_IMAGE])).length > 0
}

const START_ARGS = ["/background"]

/** Restart the client so it reads `odignore.txt` again. */
export async function restartClient(options: RestartOptions): Promise<RestartOutcome> {
  const { control } = options
  const executable = clientExecutables(options.env).find((file) => control.exists(file))
  if (!executable) return { kind: "failed", reason: "OneDrive.exe was not found" }
  const running = await control.list([CLIENT_IMAGE, SERVICE_IMAGE])
  if (!running.some((entry) => sameImage(entry.image, CLIENT_IMAGE))) return { kind: "not-running" }
  // Quitting Agent Duel stops the engine with this restart halfway done, and nothing started
  // OneDrive again until the user signed in to Windows again.
  await control.guard(executable, START_ARGS, running).catch(() => undefined)
  let stopped: { readonly killed: number } | { readonly reason: string }
  try {
    stopped = await stopClient(control, executable, options.exitTimeoutMs ?? 30_000, options.pollMs ?? 500)
  } finally {
    // Also when it did not stop cleanly: a OneDrive left shut down syncs nothing at all.
    await control.start(executable, START_ARGS)
  }
  return "reason" in stopped ? { kind: "failed", reason: stopped.reason } : { kind: "restarted", ...stopped }
}

async function stopClient(control: ProcessControl, executable: string, exitTimeoutMs: number, pollMs: number) {
  // `/shutdown` exits once it has asked the running client to stop; a failure here is the
  // request, not the stop, and the wait below still decides.
  await control.run(executable, ["/shutdown"]).catch(() => undefined)
  const deadline = control.now() + exitTimeoutMs
  let remaining = await control.list([CLIENT_IMAGE, SERVICE_IMAGE])
  while (remaining.length > 0 && control.now() < deadline) {
    await control.sleep(pollMs)
    remaining = await control.list([CLIENT_IMAGE, SERVICE_IMAGE])
  }
  for (const entry of remaining) await control.kill(entry.pid).catch(() => undefined)
  if (remaining.length > 0) {
    const killDeadline = control.now() + 10_000
    while ((await control.list([CLIENT_IMAGE, SERVICE_IMAGE])).length > 0) {
      if (control.now() >= killDeadline) return { reason: "OneDrive did not exit" }
      await control.sleep(pollMs)
    }
  }
  return { killed: remaining.length }
}

function sameImage(left: string, right: string) {
  return left.toLowerCase() === right.toLowerCase()
}

const execFileAsync = promisify(execFile)

/** `tasklist` CSV rows: `"image","pid","session name","session#","mem usage"`. */
export function parseTasklist(output: string): ProcessEntry[] {
  return output.split(/\r?\n/).flatMap((line) => {
    // Anything else is tasklist's localized "no tasks" message.
    const match = /^"([^"]+)","(\d+)"/.exec(line.trim())
    return match ? [{ image: match[1]!, pid: Number(match[2]) }] : []
  })
}

/** A PowerShell single-quoted string literal. */
function quote(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

function commandLineOf(file: string, args: readonly string[]) {
  return [`"${file}"`, ...args].join(" ")
}

export type GuardInput = {
  /** Agent Duel's engine: the guard acts only once it is gone. */
  readonly engine: number
  readonly file: string
  readonly args: readonly string[]
  /** The client and sync service the restart stops. */
  readonly watched: readonly ProcessEntry[]
  readonly exitTimeoutMs: number
  /** How long the guard waits for the restart before it gives up and exits. */
  readonly lifetimeMs: number
}

/**
 * The guard's PowerShell. Processes are matched by PID and start time, so a PID Windows has
 * given to another process meanwhile is never waited for or killed.
 */
export function guardScript(input: GuardInput) {
  const client = path.win32.parse(input.file).name
  const watched = input.watched
    .map((entry) => `@{ Id = ${entry.pid}; Name = ${quote(entry.image.replace(/\.exe$/i, ""))} }`)
    .join(", ")
  return [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `$session = (Get-Process -Id $PID).SessionId`,
    `$engine = Get-Process -Id ${input.engine}`,
    `$engineStart = if ($engine) { $engine.StartTime } else { $null }`,
    `$old = @(@(${watched}) | ForEach-Object { $p = Get-Process -Id $_.Id; if ($p -and $p.ProcessName -eq $_.Name) { @{ Id = $p.Id; Start = $p.StartTime } } })`,
    `function Test-Old($p) { [bool]($old | Where-Object { $_.Id -eq $p.Id -and $_.Start -eq $p.StartTime }) }`,
    `function Get-Old { @($old | Where-Object { $p = Get-Process -Id $_.Id; $p -and $p.StartTime -eq $_.Start }) }`,
    `function Get-New { @(Get-Process -Name ${quote(client)} | Where-Object { $_.SessionId -eq $session -and -not (Test-Old $_) }) }`,
    `$deadline = (Get-Date).AddMilliseconds(${input.lifetimeMs})`,
    `$engineGone = $false`,
    `while ((Get-Date) -lt $deadline) {`,
    `  if ((Get-Old).Count -eq 0 -and (Get-New).Count -gt 0) { exit 0 }`,
    `  $e = Get-Process -Id ${input.engine}`,
    `  if (-not $e -or $e.StartTime -ne $engineStart) { $engineGone = $true; break }`,
    `  Start-Sleep -Milliseconds 250`,
    `}`,
    `if (-not $engineGone) { exit 0 }`,
    `$wait = (Get-Date).AddMilliseconds(${input.exitTimeoutMs})`,
    `while ((Get-Old).Count -gt 0 -and (Get-Date) -lt $wait) { Start-Sleep -Milliseconds 250 }`,
    `foreach ($p in Get-Old) { Stop-Process -Id $p.Id -Force }`,
    `$wait = (Get-Date).AddSeconds(10)`,
    `while ((Get-Old).Count -gt 0 -and (Get-Date) -lt $wait) { Start-Sleep -Milliseconds 250 }`,
    `if ((Get-New).Count -gt 0) { exit 0 }`,
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${quote(commandLineOf(input.file, input.args))} }`,
    `exit $r.ReturnValue`,
  ].join("\n")
}

/**
 * Start a process through WMI and resolve to its PID, or undefined when WMI could not.
 *
 * The daemon stops the engine with `taskkill /T`, which takes every process whose parent PID is in
 * the tree. Started as the engine's child, the client went with it: quitting Agent Duel quit
 * OneDrive. Started through a `cmd` that exits at once, it went too once Windows gave that PID to a
 * process in the tree, minutes later in testing. Through WMI the parent is the WMI provider host,
 * which keeps running and so keeps its PID. The process still runs in the user's desktop session.
 */
async function createThroughWmi(commandLine: string, options: { readonly hidden?: boolean } = {}) {
  const startup = options.hidden
    ? `; ProcessStartupInformation = (New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 })`
    : ""
  const script = [
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${quote(commandLine)}${startup} }`,
    `if ($r.ReturnValue -ne 0) { exit $r.ReturnValue }`,
    `$r.ProcessId`,
  ].join("\n")
  return execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 30_000,
  }).then(
    ({ stdout }) => {
      const pid = Number(stdout.trim())
      return Number.isInteger(pid) && pid > 0 ? pid : undefined
    },
    () => undefined,
  )
}

/** The real processes, through `tasklist` and `taskkill`, for the signed-in user only. */
export function systemProcessControl(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly guardExitTimeoutMs?: number } = {},
): ProcessControl {
  const user = env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME
  return {
    list: async (images) => {
      const found: ProcessEntry[] = []
      for (const image of images) {
        const args = ["/fo", "csv", "/nh", "/fi", `IMAGENAME eq ${image}`]
        if (user) args.push("/fi", `USERNAME eq ${user}`)
        const { stdout } = await execFileAsync("tasklist.exe", args, { windowsHide: true })
        found.push(...parseTasklist(stdout).filter((entry) => sameImage(entry.image, image)))
      }
      return found
    },
    kill: async (pid) => {
      await execFileAsync("taskkill.exe", ["/F", "/PID", String(pid)], { windowsHide: true })
    },
    run: async (file, args) => {
      await execFileAsync(file, [...args], { windowsHide: true, timeout: 60_000 })
    },
    start: async (file, args) => {
      if (await createThroughWmi(commandLineOf(file, args))) return
      // Without WMI the client still starts, with the PID risk `createThroughWmi` describes.
      const child = spawn(env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"start "" "${file}" ${args.join(" ")}"`], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        windowsVerbatimArguments: true,
      })
      child.on("error", () => undefined)
      child.unref()
    },
    guard: (file, args, watched) => {
      const script = guardScript({
        engine: process.pid,
        file,
        args,
        watched,
        exitTimeoutMs: options.guardExitTimeoutMs ?? 30_000,
        // Longer than the restart can take: `/shutdown` (60 s), the exit wait, the kill wait.
        lifetimeMs: 180_000,
      })
      const encoded = Buffer.from(script, "utf16le").toString("base64")
      return createThroughWmi(
        `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${encoded}`,
        { hidden: true },
      )
    },
    exists: existsSync,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  }
}
