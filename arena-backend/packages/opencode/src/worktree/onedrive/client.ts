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

/** Restart the client so it reads `odignore.txt` again. */
export async function restartClient(options: RestartOptions): Promise<RestartOutcome> {
  const { control } = options
  const exitTimeoutMs = options.exitTimeoutMs ?? 30_000
  const pollMs = options.pollMs ?? 500
  const executable = clientExecutables(options.env).find((file) => control.exists(file))
  if (!executable) return { kind: "failed", reason: "OneDrive.exe was not found" }
  if (!(await isClientRunning(control))) return { kind: "not-running" }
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
      if (control.now() >= killDeadline) return { kind: "failed", reason: "OneDrive did not exit" }
      await control.sleep(pollMs)
    }
  }
  await control.start(executable, ["/background"])
  return { kind: "restarted", killed: remaining.length }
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

/** The real processes, through `tasklist` and `taskkill`, for the signed-in user only. */
export function systemProcessControl(env: Readonly<Record<string, string | undefined>>): ProcessControl {
  const user = env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME
  return {
    list: async (images) => {
      const found: ProcessEntry[] = []
      for (const image of images) {
        const args = ["/fo", "csv", "/nh", "/fi", `IMAGENAME eq ${image}`]
        if (user) args.push("/fi", `USERNAME eq ${user}`)
        const { stdout } = await execFileAsync("tasklist.exe", args, { windowsHide: true })
        found.push(...parseTasklist(stdout).filter((entry) => entry.image.toLowerCase() === image.toLowerCase()))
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
      // The daemon stops the engine with `taskkill /T`, which takes every process whose parent PID
      // is in the tree. Started as the engine's child, the client went with it: quitting Agent Duel
      // quit OneDrive. Started through a `cmd` that exits at once, it went too once Windows gave
      // that PID to a process in the tree, minutes later in testing. Through WMI the parent is the
      // WMI provider host, which keeps running and so keeps its PID. The client still runs in the
      // user's desktop session.
      const commandLine = [`"${file}"`, ...args].join(" ").replaceAll("'", "''")
      const script = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${commandLine}' }; exit $r.ReturnValue`
      const created = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        timeout: 30_000,
      }).then(
        () => true,
        () => false,
      )
      if (created) return
      // Without WMI the client still starts, with the PID risk above.
      const child = spawn(env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"start "" "${file}" ${args.join(" ")}"`], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        windowsVerbatimArguments: true,
      })
      child.on("error", () => undefined)
      child.unref()
    },
    exists: existsSync,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  }
}
