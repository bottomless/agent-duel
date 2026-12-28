import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { processDirectories } from "../../src/arena/process-directories"
import { processTableSnapshot } from "../../src/arena/services"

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
globalThis.Worker = class { constructor() { worker = this } postMessage() { asked++ } unref() {} addEventListener() {} }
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
