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
 * (never, when undefined). Time is virtual.
 */
function fakeOneDrive(options: { running?: boolean; serviceExitsAfterMs?: number; installed?: string[] } = {}) {
  let clock = 0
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
      if (serviceStopsAt !== undefined && clock >= serviceStopsAt) fake.running.delete(2)
      return [...fake.running].filter(([, image]) => images.includes(image)).map(([pid, image]) => ({ pid, image }))
    },
    kill: async (pid) => {
      fake.calls.push(`kill ${pid}`)
      fake.running.delete(pid)
    },
    run: async (file, args) => {
      fake.calls.push(`run ${file} ${args.join(" ")}`)
      fake.running.delete(1)
      if (options.serviceExitsAfterMs !== undefined) serviceStopsAt = clock + options.serviceExitsAfterMs
    },
    start: async (file, args) => {
      fake.calls.push(`start ${file} ${args.join(" ")}`)
      fake.running.set(3, CLIENT_IMAGE)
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
    expect(control.calls).toEqual([`run ${MACHINE_EXE} /shutdown`, `start ${MACHINE_EXE} /background`])
  })

  test("kills a sync service still running after the wait", async () => {
    const control = fakeOneDrive({ serviceExitsAfterMs: undefined })
    expect(await restartClient({ env: ENV, control, exitTimeoutMs: 30_000 })).toEqual({
      kind: "restarted",
      killed: 1,
    })
    expect(control.calls).toEqual([`run ${MACHINE_EXE} /shutdown`, "kill 2", `start ${MACHINE_EXE} /background`])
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
    expect(control.calls[0]).toBe(`run ${perUser} /shutdown`)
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
