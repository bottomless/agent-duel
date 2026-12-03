import { describe, expect, test } from "bun:test"
import { spawn, execFileSync } from "child_process"
import { writeFile } from "fs/promises"
import path from "path"
import {
  CLIENT_IMAGE,
  SERVICE_IMAGE,
  parseTasklist,
  restartClient,
  systemProcessControl,
  type ProcessControl,
  type ProcessEntry,
} from "@/worktree/onedrive/client"
import { tempDirectory } from "./fakes"

const ENV = { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }
const MACHINE_EXE = "C:\\Program Files\\Microsoft OneDrive\\OneDrive.exe"

type Fake = ProcessControl & {
  readonly calls: string[]
  running: Map<number, string>
}

/**
 * A OneDrive that stops its client when asked and its sync service `serviceExitsAfterMs` later
 * (never, when undefined). `stuck` keeps the service through a kill; `failsAfterShutdown` makes
 * listing fail once it was asked to stop. Time is virtual.
 */
function fakeOneDrive(
  options: {
    running?: boolean
    serviceExitsAfterMs?: number
    installed?: string[]
    stuck?: boolean
    failsAfterShutdown?: boolean
  } = {},
) {
  let clock = 0
  let shutDown = false
  let serviceStopsAt: number | undefined
  const installed = options.installed ?? [MACHINE_EXE]
  const fake: Fake = {
    calls: [],
    running: new Map(
      options.running === false
        ? []
        : [
            [1, CLIENT_IMAGE],
            [2, SERVICE_IMAGE],
          ],
    ),
    list: async (images) => {
      if (shutDown && options.failsAfterShutdown) throw new Error("tasklist failed")
      if (serviceStopsAt !== undefined && clock >= serviceStopsAt) fake.running.delete(2)
      return [...fake.running].filter(([, image]) => images.includes(image)).map(([pid, image]) => ({ pid, image }))
    },
    kill: async (pid) => {
      fake.calls.push(`kill ${pid}`)
      if (!options.stuck) fake.running.delete(pid)
    },
    run: async (file, args) => {
      fake.calls.push(`run ${file} ${args.join(" ")}`)
      shutDown = true
      fake.running.delete(1)
      if (options.serviceExitsAfterMs !== undefined) serviceStopsAt = clock + options.serviceExitsAfterMs
    },
    start: async (file, args) => {
      fake.calls.push(`start ${file} ${args.join(" ")}`)
      fake.running.set(3, CLIENT_IMAGE)
    },
    guard: async (file, args, watched) => {
      fake.calls.push(`guard ${file} ${args.join(" ")} ${watched.map((entry) => entry.pid).join(",")}`)
      return 99
    },
    exists: (file) => installed.includes(file),
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
  }
  return fake
}

describe("restarting OneDrive", () => {
  test("shuts it down, waits for the sync service, and starts it in the background", async () => {
    const control = fakeOneDrive({ serviceExitsAfterMs: 2_000 })
    expect(await restartClient({ env: ENV, control })).toEqual({ kind: "restarted", killed: 0 })
    expect(control.calls).toEqual([
      `guard ${MACHINE_EXE} /background 1,2`,
      `run ${MACHINE_EXE} /shutdown`,
      `start ${MACHINE_EXE} /background`,
    ])
  })

  test("kills a sync service still running after the wait", async () => {
    const control = fakeOneDrive({ serviceExitsAfterMs: undefined })
    expect(await restartClient({ env: ENV, control, exitTimeoutMs: 30_000 })).toEqual({
      kind: "restarted",
      killed: 1,
    })
    expect(control.calls).toEqual([
      `guard ${MACHINE_EXE} /background 1,2`,
      `run ${MACHINE_EXE} /shutdown`,
      "kill 2",
      `start ${MACHINE_EXE} /background`,
    ])
  })

  test("starts it again when the sync service survives the kill", async () => {
    const control = fakeOneDrive({ serviceExitsAfterMs: undefined, stuck: true })
    expect(await restartClient({ env: ENV, control })).toEqual({ kind: "failed", reason: "OneDrive did not exit" })
    expect(control.calls.at(-1)).toBe(`start ${MACHINE_EXE} /background`)
  })

  test("starts it again when a step after the shutdown fails", async () => {
    const control = fakeOneDrive({ failsAfterShutdown: true })
    await expect(restartClient({ env: ENV, control })).rejects.toThrow("tasklist failed")
    expect(control.calls.at(-1)).toBe(`start ${MACHINE_EXE} /background`)
  })

  test("leaves a OneDrive that is not running alone", async () => {
    const control = fakeOneDrive({ running: false })
    expect(await restartClient({ env: ENV, control })).toEqual({ kind: "not-running" })
    expect(control.calls).toEqual([])
  })

  test("uses the per-user install when there is no machine install", async () => {
    const perUser = `${ENV.LOCALAPPDATA}\\Microsoft\\OneDrive\\OneDrive.exe`
    const control = fakeOneDrive({ serviceExitsAfterMs: 0, installed: [perUser] })
    await restartClient({ env: ENV, control })
    expect(control.calls[1]).toBe(`run ${perUser} /shutdown`)
  })

  test("fails without OneDrive installed", async () => {
    const control = fakeOneDrive({ installed: [] })
    expect((await restartClient({ env: ENV, control })).kind).toBe("failed")
    expect(control.calls).toEqual([])
  })
})

describe("parseTasklist", () => {
  test("reads image and pid from CSV rows and ignores the no-tasks message", () => {
    const output = [
      '"OneDrive.exe","1234","Console","1","215,332 K"',
      '"OneDrive.Sync.Service.exe","88","Console","1","9,100 K"',
      "",
    ].join("\r\n")
    expect(parseTasklist(output)).toEqual([
      { image: "OneDrive.exe", pid: 1234 },
      { image: "OneDrive.Sync.Service.exe", pid: 88 },
    ])
    expect(parseTasklist("INFO: No tasks are running which match the specified criteria.\r\n")).toEqual([])
  })
})

/** A process's parent, and whether that parent is still running. */
function parentOf(pid: number) {
  const script = `$p = (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId; "$p $([bool](Get-Process -Id $p -ErrorAction SilentlyContinue))"`
  const [parent, alive] = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
  })
    .trim()
    .split(" ")
  return { pid: Number(parent), alive: alive === "True" }
}

describe("starting OneDrive", () => {
  // The daemon stops the engine with `taskkill /T`, which takes every process whose parent PID is in
  // the tree. A client started as the engine's child went with it, and so did one whose exited
  // parent's PID Windows had given to a process in the tree.
  test.skipIf(process.platform !== "win32")(
    "outlives the engine's process tree",
    async () => {
      await using tmp = await tempDirectory()
      const control = systemProcessControl(process.env)
      const image = "PING.EXE"
      const before = new Set((await control.list([image])).map((entry) => entry.pid))
      const script = path.join(tmp.path, "engine.ts")
      const client = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", image)
      const module = JSON.stringify(path.join(import.meta.dir, "../../../src/worktree/onedrive/client.ts"))
      await writeFile(
        script,
        [
          `import { systemProcessControl } from ${module}`,
          `await systemProcessControl(process.env).start(${JSON.stringify(client)}, ["-n", "30", "127.0.0.1"])`,
          `console.log("started")`,
          `setInterval(() => undefined, 1_000)`,
        ].join("\n"),
      )
      const engine = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] })
      await new Promise<void>((resolve) => engine.stdout.once("data", () => resolve()))
      const started = async () => (await control.list([image])).filter((entry) => !before.has(entry.pid))
      for (let tries = 0; (await started()).length === 0 && tries < 40; tries++) await Bun.sleep(100)
      execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(engine.pid)], { stdio: "ignore" })
      const survivors = await started()
      // A parent still running keeps its PID, so no process in the tree can come to hold it.
      const parents = survivors.map((entry) => parentOf(entry.pid))
      for (const entry of survivors) await control.kill(entry.pid).catch(() => undefined)
      expect(survivors.length).toBe(1)
      expect(parents[0]?.alive).toBe(true)
    },
    30_000,
  )
})

function isAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() >= deadline) return false
    await Bun.sleep(200)
  }
  return true
}

// PING.EXE stands in for OneDrive: the guard watches an "old client" and starts a new one.
describe.skipIf(process.platform !== "win32")("guarding a restart", () => {
  const image = "PING.EXE"
  const client = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", image)
  const module = JSON.stringify(path.join(import.meta.dir, "../../../src/worktree/onedrive/client.ts"))
  const control = systemProcessControl(process.env)

  /** A stand-in engine that guards a restart of `client`, then waits to be killed. */
  async function guardedEngine(directory: string, watched: ProcessEntry[]) {
    const script = path.join(directory, "engine.ts")
    await writeFile(
      script,
      [
        `import { systemProcessControl } from ${module}`,
        `const control = systemProcessControl(process.env, { guardExitTimeoutMs: 2_000 })`,
        `const guard = await control.guard(${JSON.stringify(client)}, ["-n", "30", "127.0.0.1"], ${JSON.stringify(watched)})`,
        `console.log(String(guard))`,
        `setInterval(() => undefined, 1_000)`,
      ].join("\n"),
    )
    const engine = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] })
    const guard = await new Promise<number>((resolve) =>
      engine.stdout.once("data", (data) => resolve(Number(String(data).trim()))),
    )
    return { engine, guard }
  }

  function oldClient() {
    const child = spawn(client, ["-n", "60", "127.0.0.1"], { stdio: "ignore" })
    return { child, watched: [{ pid: child.pid!, image }] }
  }

  test("finishes the restart when the engine dies halfway", async () => {
    await using tmp = await tempDirectory()
    const before = new Set((await control.list([image])).map((entry) => entry.pid))
    const old = oldClient()
    before.add(old.child.pid!)
    const { engine, guard } = await guardedEngine(tmp.path, old.watched)
    expect(guard).toBeGreaterThan(0)
    // The old client keeps running, as a sync service that ignores `/shutdown` does.
    execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(engine.pid)], { stdio: "ignore" })
    const started = async () => (await control.list([image])).filter((entry) => !before.has(entry.pid))
    await until(async () => (await started()).length > 0, 20_000)
    const survivors = await started()
    const parents = survivors.map((entry) => parentOf(entry.pid))
    const oldExited = !isAlive(old.child.pid!)
    for (const entry of survivors) await control.kill(entry.pid).catch(() => undefined)
    old.child.kill()
    expect(oldExited).toBe(true)
    expect(survivors.length).toBe(1)
    expect(parents[0]?.alive).toBe(true)
  }, 40_000)

  test("leaves a restart that finished alone", async () => {
    await using tmp = await tempDirectory()
    const before = new Set((await control.list([image])).map((entry) => entry.pid))
    const old = oldClient()
    const { engine, guard } = await guardedEngine(tmp.path, old.watched)
    // The engine's own restart: the old client exits and a new one starts.
    old.child.kill()
    const restarted = spawn(client, ["-n", "60", "127.0.0.1"], { stdio: "ignore" })
    before.add(old.child.pid!).add(restarted.pid!)
    const guardExited = await until(() => !isAlive(guard), 20_000)
    execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(engine.pid)], { stdio: "ignore" })
    await Bun.sleep(3_000)
    const started = (await control.list([image])).filter((entry) => !before.has(entry.pid))
    for (const entry of started) await control.kill(entry.pid).catch(() => undefined)
    restarted.kill()
    expect(guardExited).toBe(true)
    expect(started).toEqual([])
  }, 40_000)
})
