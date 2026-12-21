import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "child_process"
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { Cause, Effect, Exit } from "effect"
import { causeMessage } from "@/arena/cause-message"
import {
  busySlotError,
  heldFolderFailure,
  slotHolderNames,
  stopSlotLeftovers,
  type SlotHolderSystem,
} from "@/arena/slot-holders"
import { Worktree } from "@/worktree"
import {
  COMMAND_ID_ENV,
  directoryHolders,
  readWindowsProcesses,
  type WindowsProcessRow,
} from "@/arena/windows-processes"

const roots: string[] = []

function slot() {
  const root = mkdtempSync(path.join(os.tmpdir(), "slot-holders-"))
  roots.push(root)
  const directory = path.join(root, "generation-2-a")
  mkdirSync(path.join(directory, "src"), { recursive: true })
  return directory
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const row = (pid: number, ppid: number, extra: Partial<WindowsProcessRow> = {}): WindowsProcessRow => ({
  pid,
  ppid,
  created: BigInt(pid),
  image: "node.exe",
  ...extra,
})

/** A process table that loses what is terminated after `exitAfter` more reads. */
function fakeSystem(rows: WindowsProcessRow[], exitAfter = 1) {
  const terminated: number[] = []
  let reads = 0
  let left = rows
  const system: SlotHolderSystem = {
    platform: "win32",
    read: async () => {
      reads++
      if (terminated.length > 0 && --exitAfter < 0) left = left.filter((item) => !terminated.includes(item.pid))
      return left
    },
    terminate: async (targets) => {
      terminated.push(...targets.map((target) => target.pid))
    },
    sleep: async () => {},
  }
  return { system, terminated, reads: () => reads }
}

describe("stopSlotLeftovers", () => {
  test("stops only the Arena's own processes in the slot and waits for them to go", async () => {
    const directory = slot()
    const fake = fakeSystem(
      [
        row(30, 29, { cwd: directory, commandID: "cmd-1" }),
        row(31, 29, { cwd: path.join(directory, "src"), ownerID: "a".repeat(64) }),
        row(40, 1, { image: "WindowsTerminal.exe", cwd: directory }),
        row(50, 29, { cwd: path.dirname(directory), commandID: "cmd-2" }),
      ],
      2,
    )

    const stopped = await stopSlotLeftovers(directory, fake.system)

    expect(fake.terminated.toSorted()).toEqual([30, 31])
    expect(stopped).toEqual(["node.exe (30)", "node.exe (31)"])
    // One read to find them, then until they are gone.
    expect(fake.reads()).toBe(4)
  })

  test("does nothing off Windows or for a slot that is not there", async () => {
    const directory = slot()
    const fake = fakeSystem([row(30, 29, { cwd: directory, commandID: "cmd-1" })])

    expect(await stopSlotLeftovers(directory, { ...fake.system, platform: "linux" })).toEqual([])
    expect(await stopSlotLeftovers(path.join(directory, "absent"), fake.system)).toEqual([])
    expect(fake.terminated).toEqual([])
  })
})

describe("heldFolderFailure", () => {
  const removal = (message: string) => new Worktree.RemoveFailedError({ message })

  test("is a folder removal refused because something works in it", () => {
    expect(heldFolderFailure(removal("EBUSY: resource busy or locked, rename 'slot'"))).toBe(true)
    expect(heldFolderFailure(removal("EPERM: operation not permitted, rmdir 'slot'"))).toBe(true)
    expect(heldFolderFailure(removal("ENOTEMPTY: directory not empty, rmdir 'slot'"))).toBe(true)
    expect(heldFolderFailure(removal("error: failed to delete 'slot': Permission denied"))).toBe(true)
  })

  test("is not a full disk, nor a host .git copy that hit a held file", () => {
    expect(heldFolderFailure(removal("ENOSPC: no space left on device, rmdir 'slot'"))).toBe(false)
    expect(
      heldFolderFailure(new Worktree.CreateFailedError({ message: "EBUSY: resource busy or locked, copyfile 'index'" })),
    ).toBe(false)
    expect(heldFolderFailure(new Error("EBUSY: resource busy or locked, rename 'slot'"))).toBe(false)
  })
})

describe("busySlotError", () => {
  test("names what holds the slot and keeps the original error's name", () => {
    const failure = new Error("EBUSY: resource busy or locked, rm 'slot'")
    failure.name = "WorktreeRemoveFailedError"

    const named = busySlotError(failure, ["Code.exe"])

    expect(named.name).toBe("WorktreeRemoveFailedError")
    expect(named.message).toContain("Code.exe is working in this folder")
    expect(named.cause).toBe(failure)
    expect(busySlotError(failure, [])).toBe(failure)
  })

  test("a battle it fails shows the sentence naming the program, without the stack", async () => {
    const failure = new Worktree.RemoveFailedError({ message: "EBUSY: resource busy or locked, rm 'slot'" })
    const claim = Effect.fn("Arena.claimSlot")(function* () {
      return yield* Effect.fail(busySlotError(failure, ["powershell.exe"]))
    })

    const exit = await Effect.runPromiseExit(claim())
    if (Exit.isSuccess(exit)) throw new Error("the claim did not fail")

    // What Windows beta.33 stored for the card: the stack and a `[cause]` block below the sentence.
    expect(Cause.pretty(exit.cause)).toMatch(/^\s+at busySlotError/m)
    expect(causeMessage(exit.cause)).toBe(
      "EBUSY: resource busy or locked, rm 'slot'. powershell.exe is working in this folder, and Windows does not let a folder a program works in be removed. Close it and start the battle again.",
    )
  })
})

/**
 * A process working in `directory` whose parent has already exited, the way a contestant's server
 * outlives the shell that started it. Returns its pid.
 */
async function orphanIn(directory: string, env: Record<string, string> = {}) {
  const starter = spawn(
    process.execPath,
    [
      "-e",
      "require('child_process').spawn('ping', ['-n', '60', '127.0.0.1'], { detached: true, stdio: 'ignore' }).unref()",
    ],
    { cwd: directory, env: { ...process.env, ...env }, stdio: "ignore" },
  )
  const starterPid = starter.pid
  await new Promise((resolve) => starter.once("exit", resolve))
  for (const _ of Array.from({ length: 50 })) {
    const found = (await readWindowsProcesses()).find(
      (item) => item.ppid === starterPid && item.image.toLowerCase() === "ping.exe",
    )
    if (found?.cwd) return found.pid
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("the orphan did not start")
}

describe.skipIf(process.platform !== "win32")("slot holders on Windows", () => {
  test("a contestant's orphaned server is stopped and the slot can be moved again", async () => {
    const directory = slot()
    const pid = await orphanIn(directory, { [COMMAND_ID_ENV]: "item6-test" })
    expect(() => renameSync(directory, `${directory}-moved`)).toThrow()

    const stopped = await stopSlotLeftovers(directory)

    expect(stopped).toEqual([expect.stringContaining(`(${pid})`)])
    renameSync(directory, `${directory}-moved`)
  })

  test("someone else's process is left running and named", async () => {
    const directory = slot()
    const pid = await orphanIn(directory)
    try {
      expect(await stopSlotLeftovers(directory)).toEqual([])
      expect((await slotHolderNames(directory)).map((name) => name.toLowerCase())).toEqual(["ping.exe"])
      expect(directoryHolders(await readWindowsProcesses(), directory).others.map((item) => item.pid)).toEqual([pid])
    } finally {
      process.kill(pid)
      // Gone only once the table no longer lists it; until then it still holds the slot.
      for (const _ of Array.from({ length: 50 })) {
        if (!(await readWindowsProcesses()).some((item) => item.pid === pid)) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  })
})
