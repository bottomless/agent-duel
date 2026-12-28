/** Where every process stands. Service capture and worktree cleanup match it against a worktree. */
import { execFile as nodeExecFile } from "node:child_process"
import { readdir, readlink } from "node:fs/promises"
import { promisify } from "node:util"
import { readWindowsProcesses } from "./windows-processes"

const execFile = promisify(nodeExecFile)

export type WorkingProcess = { readonly pid: number; readonly directory: string }

// Asks the library `lsof` itself asks. In `struct proc_vnodepathinfo` (<sys/proc_info.h>, 2352 bytes)
// the working directory's path comes after its 152-byte `vnode_info`.
const DIRECTORIES_WORKER = String.raw`
  import { dlopen, FFIType } from "bun:ffi";
  const PROC_PIDVNODEPATHINFO = 9;
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
  self.onmessage = () => {
    // Room for processes that start between the two calls.
    const pids = new Int32Array(Math.max(0, lib.symbols.proc_listallpids(null, 0)) + 256);
    const count = Math.max(0, lib.symbols.proc_listallpids(pids, pids.byteLength));
    const info = Buffer.alloc(2352);
    const listed = [];
    for (const pid of pids.subarray(0, count)) {
      // Another user's process, or one that just exited, answers 0.
      if (lib.symbols.proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, info, info.length) !== info.length) continue;
      const directory = info.toString("utf8", 152, info.indexOf(0, 152));
      if (directory) listed.push({ pid, directory });
    }
    // A full buffer may have cut the list short, and the engine can always see itself. Otherwise the
    // answer is not to be trusted.
    const whole = count < pids.length && listed.some((entry) => entry.pid === process.pid);
    self.postMessage(whole ? listed : null);
  };
`

type Answer = readonly WorkingProcess[] | null
let directoriesWorker: (Worker & { unref?: () => void }) | null | undefined
let settle: (answer: Answer) => void = () => {}
let running: Promise<Answer> = Promise.resolve(null)
let next: Promise<Answer> | undefined

function withoutWorker() {
  directoriesWorker?.terminate()
  directoriesWorker = null
  settle(null)
}

/** One lookup. Null when this Mac can't be asked this way, and then no later one tries again. */
function askWorker(): Promise<Answer> {
  return new Promise((resolve) => {
    settle = resolve
    try {
      if (directoriesWorker === undefined) {
        directoriesWorker = new Worker(URL.createObjectURL(new Blob([DIRECTORIES_WORKER], { type: "text/javascript" })))
        directoriesWorker.unref?.()
        directoriesWorker.onmessage = (event) => settle(event.data)
        directoriesWorker.onerror = withoutWorker
        // All that Bun sends for a worker that ends without an error.
        directoriesWorker.addEventListener("close", withoutWorker)
      }
      if (!directoriesWorker) return resolve(null)
      directoriesWorker.postMessage(null)
    } catch {
      withoutWorker()
    }
  })
}

/**
 * Every process's directory in under 1 ms, where starting `lsof` costs about 70 ms of CPU.
 *
 * The lookup is synchronous, and a process on a network mount that stopped answering blocks it for as
 * long as the mount is gone. On the engine's own thread that would freeze every battle, so it runs in
 * a worker, one at a time. Everyone who asks while one runs shares the next: it has not started yet,
 * so it is as fresh as their own would be, and lookups nobody waits for any more never pile up.
 */
function darwinDirectories(): Promise<Answer> {
  next ??= running.then(() => {
    next = undefined
    running = askWorker()
    return running
  })
  return next
}

async function lsofDirectories(timeout: number): Promise<readonly WorkingProcess[] | undefined> {
  // In the C locale lsof prints every non-ASCII path byte as `\xNN`, and no path would match.
  const listed = await execFile("lsof", ["-nP", "-a", "-d", "cwd", "-F", "pn"], {
    env: { ...process.env, LC_ALL: "en_US.UTF-8" },
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).catch((cause: { readonly code?: unknown; readonly stdout?: unknown }) =>
    // lsof exits 1 when a process vanished while it looked; what it printed still stands.
    cause.code === 1 && typeof cause.stdout === "string" && cause.stdout.length > 0
      ? { stdout: cause.stdout }
      : undefined,
  )
  if (!listed) return undefined
  let pid = 0
  return listed.stdout.split("\n").flatMap((line) => {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    return line.startsWith("n") ? [{ pid, directory: line.slice(1) }] : []
  })
}

/**
 * The working directory of every process this user can see, as resolved paths, or undefined
 * when they could not be listed. On macOS that includes no answer within `timeout` ms; 0 waits for one.
 */
export async function processDirectories({ timeout = 10_000 } = {}): Promise<readonly WorkingProcess[] | undefined> {
  // No lsof or /proc: the process table services are captured from carries each directory.
  if (process.platform === "win32") {
    const rows = await readWindowsProcesses().catch(() => undefined)
    return rows?.flatMap((row) => (row.cwd ? [{ pid: row.pid, directory: row.cwd }] : []))
  }
  if (process.platform === "linux") {
    const pids = await readdir("/proc").catch(() => undefined)
    if (!pids) return undefined
    const listed = await Promise.all(
      pids
        .filter((pid) => /^\d+$/.test(pid))
        .map(async (pid) => {
          const directory = await readlink(`/proc/${pid}/cwd`).catch(() => undefined)
          return directory === undefined ? [] : [{ pid: Number(pid), directory }]
        }),
    )
    return listed.flat()
  }
  if (process.platform !== "darwin") return await lsofDirectories(timeout)
  const lookup = darwinDirectories().then((answer) => answer ?? lsofDirectories(timeout))
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    if (timeout > 0) timer = setTimeout(() => resolve(undefined), timeout)
  })
  return await Promise.race([lookup, late]).finally(() => clearTimeout(timer))
}
