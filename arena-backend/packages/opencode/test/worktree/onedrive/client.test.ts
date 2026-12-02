import { describe, expect, test } from "bun:test"
import {
  CLIENT_IMAGE,
  SERVICE_IMAGE,
  parseTasklist,
  restartClient,
  type ProcessControl,
} from "@/worktree/onedrive/client"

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
    start: (file, args) => {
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
