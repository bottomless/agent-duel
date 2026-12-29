import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { darwinTable, processDirectories } from "../../src/arena/process-directories"
import { hasControllingTerminal, parseProcessTable, processTableSnapshot } from "../../src/arena/services"

async function withProcessIn(name: string, run: (pid: number, directory: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "arena-directories-")))
  const directory = path.join(root, name)
  await mkdir(directory)
  const child = Bun.spawn([process.execPath, "-e", "console.log(1); setInterval(() => {}, 1000)"], {
    cwd: directory,
    stdout: "pipe",
  })
  try {
    await child.stdout.getReader().read()
    await run(child.pid, directory)
  } finally {
    child.kill()
    await child.exited
    await rm(root, { recursive: true, force: true })
  }
}

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "lists where every process stands without starting a tool",
  async () => {
    await withProcessIn("plain", async (pid, directory) => {
      const env = process.env.PATH
      process.env.PATH = directory
      try {
        const listed = await processDirectories()
        expect(listed).toContainEqual({ pid, directory })
        expect(listed).toContainEqual({ pid: process.pid, directory: await realpath(process.cwd()) })
      } finally {
        process.env.PATH = env
      }
    })
  },
)

test.skipIf(process.platform === "win32")("a scan finds a process in a folder with a non-ASCII name", async () => {
  await withProcessIn("śród 日本", async (pid, directory) => {
    const listed = await processTableSnapshot().listProcesses!()
    expect(listed.find((item) => item.pid === pid)?.cwd).toBe(directory)
  })
})

const OWNER = `PASEO_ARENA_OWNER_ID=${"c".repeat(64)} PASEO_ARENA_RELATIVE_CWD=caf%C3%A9`

test.skipIf(process.platform !== "darwin")("macOS says the same about a process as `ps`, odd ones too", async () => {
  const every = String.fromCharCode(...Array.from({ length: 160 }, (_, i) => i + 1))
  const wait = "console.log(1); setInterval(() => {}, 1000)"
  const mine = Object.fromEntries(OWNER.split(" ").map((entry) => entry.split("=")))
  // First too, so that an inherited one keeps the order.
  const env = { ...mine, ...process.env, ...mine }
  const start = (cmd: string[]) => Bun.spawn(cmd, { env, stdin: "ignore", stdout: "pipe" })
  const children = [
    start([process.execPath, "-e", wait, "śród 日本", every, "", "  two  spaces ", OWNER]),
    // Its first child ends and is never waited for. A shell sometimes would.
    start(["/usr/bin/perl", "-e", "fork or exit; exec @ARGV", process.execPath, "-e", wait]),
    // A shell in a terminal of its own.
    start(["/usr/bin/script", "-q", "/dev/null", process.execPath, "-e", wait]),
  ]
  try {
    // Not just the first output, `script` prints a ^D before its program has started.
    for (const child of children) for await (const output of child.stdout) if (Buffer.from(output).includes("1")) break
    const ps = async (...args: string[]) =>
      await new Response(Bun.spawn(["/bin/ps", ...args], { env: { ...process.env, LC_ALL: "C" } }).stdout).text()
    const ours = (output: string) => {
      const rows = parseProcessTable(output)
      const pids = new Set(children.map((child) => child.pid))
      return rows
        .filter((row) => row.pid === process.pid || pids.has(row.pid) || pids.has(row.ppid))
        .map((row) => ({ ...row, tty: hasControllingTerminal(row.tty) }))
        .sort((a, b) => a.pid - b.pid)
    }
    const listed = async () => ours(await ps("axww", "-o", "pid=,ppid=,pgid=,tty=,lstart=,command="))
    while (!(await listed()).some((row) => row.command === "<defunct>")) await Bun.sleep(5)
    const native = (await darwinTable())!
    const expected = await listed()
    expect(ours(native.table)).toEqual(expected)
    expect(expected.map((row) => row.command)).toContain("<defunct>")
    expect(expected.filter((row) => row.tty).length).toBeGreaterThan(0)
    // Another user's process has a row too. A terminal's shell is told apart by its parent, often root's.
    expect(parseProcessTable(native.table).some((row) => row.pid === 1)).toBe(true)

    const markers = (output: string) =>
      children.map(({ pid }) => {
        const line = output.split("\n").find((item) => Number.parseInt(item) === pid)
        return line?.match(/PASEO_ARENA_(OWNER_ID|RELATIVE_CWD)=\S+/g) ?? []
      })
    expect(markers(native.owners)).toEqual(markers(await ps("axeww", "-o", "pid=,command=")))
    // Once in its arguments and once in its environment.
    expect(markers(native.owners)[0]).toEqual([...OWNER.split(" "), ...OWNER.split(" ")])
  } finally {
    for (const child of children) child.kill("SIGKILL")
    await Promise.all(children.map((child) => child.exited))
  }
})

// Put before the worker's source. Its `sysctl` lets BEFORE move on just before its arguments are first read
// and AFTER just after that.
const HELD_READS = String.raw`
  import { dlopen as open } from "bun:ffi";
  const held = (...library) => {
    const { sysctl, ...others } = open(...library).symbols;
    const moved = new Set();
    const hold = (name, count, into, size, ...rest) => {
      const room = size[0];
      const read = (into) => {
        size[0] = room;
        return sysctl(name, count, into, size, ...rest);
      };
      const move = () => {
        moved.add(name[2]);
        process.kill(name[2], "SIGUSR1");
        const seen = Buffer.alloc(Number(room));
        // Only what was just read. The rest of the buffer is from other processes.
        const marked = () => seen.subarray(0, Number(size[0])).includes("PASEO_ARENA_OWNER_ID=");
        for (let i = 0; i < 4000 && (read(seen) !== 0 || !marked()); i++) Bun.sleepSync(1);
      };
      if (name[2] === BEFORE && !moved.has(BEFORE)) move();
      const answer = read(into), length = size[0];
      if (name[2] === AFTER && !moved.has(AFTER)) move();
      size[0] = length;
      return answer;
    };
    return { symbols: { ...others, sysctl: hold } };
  };
`

test.skipIf(process.platform !== "darwin")(
  "an owner marker never shows beside an older group, nor a command beside a newer one",
  async () => {
    // A fresh process, so its worker can be one whose reads wait at the right moment.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const wait = "console.log(1); setInterval(() => {}, 1000)"
const { PASEO_ARENA_OWNER_ID: _, ...env } = process.env
// When told to, it leaves this process's group and becomes a program that carries the marker.
const move = '$SIG{USR1} = sub { setpgrp; $ENV{PASEO_ARENA_OWNER_ID} = "c" x 64; exec @ARGV }; $| = 1; print 1; sleep 1 while 1'
const mover = () => Bun.spawn(["/usr/bin/perl", "-e", move, process.execPath, "-e", wait], { env, stdout: "pipe" })
const [before, after] = [mover(), mover()]
process.on("exit", () => [before, after].forEach((item) => item.kill("SIGKILL")))
for (const item of [before, after]) await item.stdout.getReader().read()
const held = ${JSON.stringify(HELD_READS)}
  .replaceAll("BEFORE", before.pid).replaceAll("AFTER", after.pid)
// Told that it runs as root, it sees the same markers. Only macOS itself keeps an environment from root.
globalThis.Blob = class extends Blob {
  constructor([source], options) { super([held + source.replace("= dlopen(", "= held(").replace("process.getuid()", "0")], options) }
}
const { darwinTable } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/arena/process-directories.ts"))})
const { table, owners } = await darwinTable()
const line = (text, pid) => text.split("\\n").find((item) => Number.parseInt(item) === pid)
const about = ({ pid }) => ({
  marker: Boolean(line(owners, pid)),
  group: Number(line(table, pid).split(" ")[2]) === pid ? "its own" : "its launcher's",
  perl: line(table, pid).includes("perl"),
})
console.log(JSON.stringify([before, after].map(about)))
process.exit(0)`,
      ],
      { stdout: "pipe" },
    )
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual([
      { marker: true, group: "its own", perl: false },
      { marker: false, group: "its own", perl: false },
    ])
  },
)

// `ps` runs as root, and macOS then ignores a TZ that is a path or has a dot in it. There a regular scan has
// to ask it too.
test.skipIf(process.platform !== "darwin").each([
  ["Asia/Kathmandu", []],
  [":/usr/share/zoneinfo/Asia/Kathmandu", ["axeww", "axww"]],
  ["../zoneinfo/Asia/Kathmandu", ["axeww", "axww"]],
])(
  "a regular scan needs no `ps`, and a stop finds its server again through `ps`, in the time zone %s",
  async (TZ, scan) => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "arena-counted-ps-")))
    try {
      await writeFile(path.join(directory, "ps"), `#!/bin/sh\necho "$1" >> "${directory}/calls"\nexec /bin/ps "$@"\n`)
      await chmod(path.join(directory, "ps"), 0o755)
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `const services = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/arena/services.ts"))})
const worktree = ${JSON.stringify(directory)}
// Known only by its folder.
const server = Bun.spawn([process.execPath, "-e", "console.log(1); setInterval(() => {}, 1000)"], { cwd: worktree, detached: true, stdout: "pipe" })
process.on("exit", () => server.kill("SIGKILL"))
await server.stdout.getReader().read()
const calls = () => Bun.file(worktree + "/calls").text().then((text) => text.split("\\n").filter(Boolean), () => [])
const captured = await services.captureOwnedServices({ worktree, adapter: services.processTableSnapshot() })
const scan = await calls()
await Bun.write(worktree + "/calls", "")
let signalled
const adapter = {
  ...services.defaultServiceAdapter,
  stopProcessGroup: (group) => void (signalled = group === server.pid),
  processGroupAlive: () => !signalled,
}
const stopped = await services.stopOwnedServices(captured, { worktree, adapter })
console.log(JSON.stringify({ scan, stop: await calls(), signalled, stopped: stopped.map((item) => item.status) }))
process.exit(0)`,
        ],
        {
          cwd: path.resolve(import.meta.dir, "../.."),
          env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, TZ },
          stdout: "pipe",
        },
      )
      expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
        scan,
        stop: ["axeww", "axww", "-o"],
        signalled: true,
        stopped: ["stopped"],
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "while a lookup is stuck, cleanup gives up, a scan waits, and lookups do not pile up",
  async () => {
    const source = (name: string) => JSON.stringify(path.resolve(import.meta.dir, `../../src/arena/${name}.ts`))
    // A fresh process, so its worker can be one stuck in the kernel, and cleanup's 10 s can pass in 50 ms.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `let worker, asked = 0
// The second worker would be the table's. Without one it comes from ps.
globalThis.Worker = class { constructor() { if (worker) throw 0; worker = this } postMessage() { asked++ } unref() {} addEventListener() {} }
const wait = globalThis.setTimeout
globalThis.setTimeout = (run, ms) => wait(run, ms / 200)
const { processDirectories } = await import(${source("process-directories")})
const { processTableSnapshot } = await import(${source("services")})
const cleanup = [String(await processDirectories())]
const scan = processTableSnapshot().listProcesses()
cleanup.push(String(await processDirectories()), String(await processDirectories()))
const stuck = await Promise.race([scan.then(() => "answered"), Bun.sleep(300).then(() => "waiting")])
const askedWhileStuck = asked
// The mount is back. The first lookup's answer is older than the scan, which gets the next one.
worker.onmessage({ data: [{ pid: process.pid, directory: "/old" }] })
for (let i = 0; i < 100 && asked < 2; i++) await Bun.sleep(5)
worker.onmessage({ data: [{ pid: process.pid, directory: "/now" }] })
const own = (await scan).find((item) => item.pid === process.pid)
console.log(JSON.stringify({ askedWhileStuck, asked, cleanup, stuck, cwd: own.cwd }))`,
      ],
      { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe" },
    )
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
      askedWhileStuck: 1,
      asked: 2,
      cleanup: ["undefined", "undefined", "undefined"],
      stuck: "waiting",
      cwd: "/now",
    })
  },
)

test.skipIf(process.platform !== "darwin")(
  "a table without its first pass is no answer, and one that never comes holds up no folder lookup",
  async () => {
    // A fresh process with real workers. In the first pass the first table can't list the processes and the
    // second can't read their arguments. The fourth blocks.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `globalThis.Blob = class extends Blob {
  constructor([source], options) {
    super(["let lists = 0, tables = 0;" + source
      .replace("read(KERN_PROC_ALL, rows)", "lists++ ? read(KERN_PROC_ALL, rows) : -1")
      .replace("read([...KERN_PROCARGS2, pid], memory)", "tables === 2 && lists === 3 ? -1 : $&")
      .replace("const table = () => {", "$& if (++tables === 4) Bun.sleepSync(60_000);")], options)
  }
}
const { darwinTable, processDirectories } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/arena/process-directories.ts"))})
const tables = [await darwinTable(), await darwinTable(), await darwinTable()]
const stuck = darwinTable().then(() => "the table first")
const stop = await Promise.race([processDirectories({ timeout: 0 }), stuck, Bun.sleep(3_000)])
console.log(JSON.stringify({ tables: tables.map(Boolean), stop: Array.isArray(stop) && stop.some((entry) => entry.pid === process.pid) }))
process.exit(0)`,
      ],
      { stdout: "pipe" },
    )
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual({ tables: [false, false, true], stop: true })
  },
)

test.skipIf(process.platform !== "darwin")("lookups go through lsof once the worker has closed", async () => {
  const source = JSON.stringify(path.resolve(import.meta.dir, "../../src/arena/process-directories.ts"))
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `let close, workers = 0
globalThis.Worker = class {
  constructor() { workers++ }
  postMessage() { close?.() }
  addEventListener(name, run) { if (name === "close") close = run }
  unref() {}
  terminate() {}
}
const { processDirectories } = await import(${source})
const own = async () => (await processDirectories()).some((entry) => entry.pid === process.pid)
console.log(JSON.stringify({ listed: [await own(), await own()], workers }))`,
    ],
    { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe" },
  )
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual({ listed: [true, true], workers: 1 })
})
