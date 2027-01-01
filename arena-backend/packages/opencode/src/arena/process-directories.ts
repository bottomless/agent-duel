/** What runs here and where it stands. Service capture and worktree cleanup match it against a worktree. */
import { execFile as nodeExecFile } from "node:child_process"
import { readdir, readlink } from "node:fs/promises"
import { promisify } from "node:util"
import { readWindowsProcesses } from "./windows-processes"

const execFile = promisify(nodeExecFile)

export type WorkingProcess = { readonly pid: number; readonly directory: string }

/** What the two `ps` reads of a scan print. */
export type ProcessTable = {
  /** `ps axww -o pid=,ppid=,pgid=,tty=,lstart=,command=`, only with the names of other users' processes. */
  readonly table: string
  /** `ps axeww -o pid=,command=`, cut down to the processes that carry the owner marker and to the marker. */
  readonly owners: string
}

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

// Asks what `ps` itself asks, and prints it as `ps` does. The offsets are those of `struct kinfo_proc`
// (<sys/sysctl.h>, 648 bytes).
const TABLE_WORKER = String.raw`
  import { dlopen, FFIType, ptr } from "bun:ffi";
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    devname: { args: [FFIType.i32, FFIType.u16], returns: FFIType.ptr },
    localtime_r: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    asctime_r: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  });
  const KERN_PROC_ALL = [1, 14, 0, 0], KERN_PROCARGS2 = [1, 49], ROW = 648, ZOMBIE = 5, S_IFCHR = 0x2000;
  // How many bytes the kernel wrote into the buffer, or would write if there is none. -1 when it refused.
  const size = new BigUint64Array(1);
  const read = (name, into) => {
    size[0] = BigInt(into?.length ?? 0);
    return lib.symbols.sysctl(new Int32Array(name), name.length, into, size, null, 0) === 0 ? Number(size[0]) : -1;
  };

  // ps prints through vis(3) in the C locale, where only printable ASCII stands for itself.
  const visible = Array.from({ length: 256 }, (_, byte) => {
    if (byte === 9 || byte === 10 || byte === 160) return "\\" + byte.toString(8).padStart(3, "0");
    const low = byte & 127, control = low < 32 || low === 127;
    return (byte > 127 ? "M" : "") + (control ? "^" : "-") + String.fromCharCode(control ? low ^ 64 : low);
  });
  const print = (bytes) =>
    bytes.toString("latin1").replaceAll("\0", " ").replace(/[^ -~]/g, (byte) => visible[byte.charCodeAt(0)]);

  // ARG_MAX, the most that arguments and environment can take, and the most the kernel accepts here.
  const memory = Buffer.alloc(1024 * 1024);
  // The kernel hands over an argument count, the program's path, the arguments, the environment and an
  // empty string. Taken apart as ps does it, odd cases included. No command when the kernel refused, as
  // it does while a process is starting or ending.
  const commandOf = (pid, withEnvironment) => {
    const length = read([...KERN_PROCARGS2, pid], memory);
    if (length < 4) return { command: "" };
    const bytes = memory.subarray(0, length);
    let start = bytes.indexOf(0, 4);
    while (bytes[start] === 0) start++;
    const text = bytes.subarray(start < 0 ? length : start);
    let end = -1;
    for (let left = bytes.readInt32LE(0); left > 0; left--) {
      const next = text.indexOf(0, end + 1);
      if (next < 0) break;
      end = next;
    }
    const command = text.subarray(0, Math.max(end, 0));
    const last = text.indexOf("\0\0", command.length, "latin1");
    const shown = withEnvironment ? text.subarray(0, last < 0 ? length : last) : command;
    return {
      command: print(command),
      marker: shown.includes("PASEO_ARENA_OWNER_ID=")
        ? print(shown).match(/(?<![^ ])PASEO_ARENA_(OWNER_ID|RELATIVE_CWD)=[^ ]*/g)
        : null,
    };
  };

  // Every process's row, or none when the kernel refused.
  const processes = () => {
    // Room for processes that start between the two calls. The kernel refuses when it is too little.
    const rows = Buffer.alloc(Math.max(0, read(KERN_PROC_ALL, null)) + 256 * ROW);
    const length = read(KERN_PROC_ALL, rows);
    const listed = [];
    for (let at = 0; at < length; at += ROW) listed.push(rows.subarray(at, at + ROW));
    return listed;
  };

  const table = () => {
    // ps runs as root, and macOS then ignores a TZ that is a path or has a dot in it. The same start would
    // be another text.
    if (/^:?\/|\./.test(process.env.TZ ?? "")) return null;
    const user = process.getuid();
    // The markers first and the table after them. A child that moves to a group of its own and then
    // runs its program would otherwise show that program's marker next to its launcher's group, and
    // the launcher would be saved as a service.
    const markers = new Map();
    for (const row of processes()) {
      // ps shows an environment only to root and to the user who started the process.
      const pid = row.readInt32LE(40);
      markers.set(pid, commandOf(pid, user === 0 || row.readUInt32LE(392) === user).marker);
    }
    const time = Buffer.alloc(56), date = Buffer.alloc(26);
    const printed = [], owners = [];
    let engine = false;
    for (const row of processes()) {
      const pid = row.readInt32LE(40);
      const parent = row.readInt32LE(560);
      const terminal = row.readInt32LE(572);
      const tty = terminal !== -1 && lib.symbols.devname(terminal, S_IFCHR) ? "tty" : "??";
      lib.symbols.asctime_r(lib.symbols.localtime_r(ptr(row), time), date);
      const start = date.toString("latin1", 0, 24);
      // Read again, beside the row. A shell may have become the program it was asked to run.
      const { command } = commandOf(pid);
      const name = "(" + print(row.subarray(243, row.indexOf(0, 243))) + ")";
      const marker = markers.get(pid);
      if (marker) owners.push([pid, ...marker].join(" "));
      if (pid === process.pid) engine = parent === process.ppid && Boolean(command) && marker !== undefined;
      const shown = row[36] === ZOMBIE ? "<defunct>" : command || name;
      printed.push([pid, parent, row.readInt32LE(564), tty, start, shown].join(" "));
    }
    // The engine can always see itself, in both passes. Otherwise the answer is not to be trusted.
    return engine ? { table: printed.join("\n"), owners: owners.join("\n") } : null;
  };

  self.onmessage = () => self.postMessage(table());
`

/**
 * Asks through a worker of its own, so a lookup that gets stuck holds up no other kind.
 *
 * The lookup is synchronous, and a process on a network mount that stopped answering blocks it for as
 * long as the mount is gone. On the engine's own thread that would freeze every battle, so it runs in
 * a worker, one at a time. Everyone who asks while one runs shares the next: it has not started yet,
 * so it is as fresh as their own would be, and lookups nobody waits for any more never pile up.
 */
function lookup<Answer>(source: string): () => Promise<Answer | null> {
  let worker: (Worker & { unref?: () => void }) | null | undefined
  let settle: (answer: Answer | null) => void = () => {}
  let running: Promise<Answer | null> = Promise.resolve(null)
  let next: Promise<Answer | null> | undefined

  const withoutWorker = () => {
    worker?.terminate()
    worker = null
    settle(null)
  }

  /** One lookup. Null when this Mac can't be asked this way, and then no later one tries again. */
  const ask = () =>
    new Promise<Answer | null>((resolve) => {
      settle = resolve
      try {
        if (worker === undefined) {
          worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })))
          worker.unref?.()
          worker.onmessage = (event) => settle(event.data)
          worker.onerror = withoutWorker
          // All that Bun sends for a worker that ends without an error.
          worker.addEventListener("close", withoutWorker)
        }
        if (!worker) return resolve(null)
        worker.postMessage(null)
      } catch {
        withoutWorker()
      }
    })

  return () => {
    next ??= running.then(() => {
      next = undefined
      running = ask()
      return running
    })
    return next
  }
}

/** Every process's directory in under 1 ms, where starting `lsof` costs about 70 ms of CPU. */
const darwinDirectories = lookup<readonly WorkingProcess[]>(DIRECTORIES_WORKER)
/** Everything the two `ps` of a scan print about every process. */
export const darwinTable = lookup<ProcessTable>(TABLE_WORKER)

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
