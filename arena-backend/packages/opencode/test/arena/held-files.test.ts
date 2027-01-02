import { $ } from "bun"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "fs/promises"
import os from "os"
import path from "path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { fileInUseMessage } from "@/arena/domain"
import { FilesInUseError, finalize } from "@/arena/git"
import {
  FileHeldError,
  releaseHeldFiles,
  stillHeld,
  withHeldFilesReleased,
  type HeldFileSystem,
} from "@/arena/held-files"
import { SERVICE_OWNER_ENV, serviceOwnerID } from "@/arena/services"
import { COMMAND_ID_ENV, type WindowsProcessRow } from "@/arena/windows-processes"
import { Git } from "@/git"
import { holdFile } from "./hold-file"

const directory = path.resolve("side-a")
const owner = serviceOwnerID(directory)
/** The markers on everything a command of the side started. */
const bySide = { ownerID: owner, commandID: "command" }

/** A machine where each program holds its files until it is ended. */
function fakeSystem(
  programs: readonly (Partial<WindowsProcessRow> & { pid: number; files: readonly string[]; stubborn?: boolean })[],
  known = true,
) {
  const ended: number[] = []
  const running = () => programs.filter((program) => !ended.includes(program.pid))
  const row = ({ files: _, stubborn: __, ...program }: (typeof programs)[number]): WindowsProcessRow => ({
    ppid: 1,
    created: BigInt(program.pid),
    image: `${program.pid}.exe`,
    ...program,
  })
  const system: HeldFileSystem = {
    platform: "win32",
    read: async () => [
      { pid: process.pid, ppid: 4, created: 1n, image: "agent-duel-arena.exe", ...bySide },
      ...running().map(row),
    ],
    terminate: async (targets) => {
      if (programs.some((program) => program.stubborn && targets.some((target) => target.pid === program.pid))) {
        throw new Error("cannot open process")
      }
      ended.push(...targets.map((target) => target.pid))
    },
    sleep: async () => {},
    holders: async (files) =>
      known
        ? running()
            .filter((program) => program.files.some((file) => files.includes(path.join(directory, file))))
            .map((program) => ({ pid: program.pid, created: BigInt(program.pid), name: `Program ${program.pid}` }))
        : undefined,
  }
  return { system, ended }
}

describe("releaseHeldFiles", () => {
  test("ends every program of the side that holds a file, and no other program of it", async () => {
    const { system, ended } = fakeSystem([
      { pid: 10, ...bySide, files: ["Temp/lock"] },
      { pid: 11, ...bySide, files: ["data.db"] },
      { pid: 12, ...bySide, files: ["free.txt"] },
    ])
    expect(await releaseHeldFiles(directory, ["Temp/lock", "data.db"], system)).toEqual({
      free: true,
      ended: ["Program 10 (10)", "Program 11 (11)"],
    })
    expect(ended).toEqual([10, 11])
  })

  test.each([
    ["the user's", {}],
    ["the project setup's", { ownerID: owner }],
    ["the other side's", { ...bySide, ownerID: serviceOwnerID(path.resolve("side-b")) }],
    // The pid went to a program that started later than the one holding the file.
    ["an exited", { ...bySide, created: 99n }],
  ])("ends nothing when %s program holds one of the files", async (_, extra) => {
    const { system, ended } = fakeSystem([
      { pid: 10, ...bySide, files: ["Temp/lock"] },
      { pid: 20, files: ["report.docx"], ...extra },
    ])
    expect(await releaseHeldFiles(directory, ["Temp/lock", "report.docx"], system)).toEqual({
      free: false,
      file: "report.docx",
      holder: { pid: 20, created: expect.any(BigInt), name: "Program 20" },
    })
    expect(ended).toEqual([])
  })

  test("never ends the engine itself", async () => {
    const { system, ended } = fakeSystem([])
    const held: HeldFileSystem = {
      ...system,
      holders: async () => [{ pid: process.pid, created: 1n, name: "Agent Duel" }],
    }
    expect(await releaseHeldFiles(directory, ["a.txt"], held)).toMatchObject({
      free: false,
      holder: { name: "Agent Duel" },
    })
    expect(ended).toEqual([])
  })

  test("names a program it could not end, and no program when Windows names none", async () => {
    const stubborn = fakeSystem([{ pid: 10, ...bySide, files: ["a.txt"], stubborn: true }])
    expect(await releaseHeldFiles(directory, ["a.txt"], stubborn.system)).toEqual({
      free: false,
      file: "a.txt",
      holder: { pid: 10, created: 10n, name: "Program 10" },
    })
    const unknown = fakeSystem([{ pid: 10, ...bySide, files: ["a.txt"] }], false)
    expect(await releaseHeldFiles(directory, ["a.txt"], unknown.system)).toEqual({
      free: false,
      file: "a.txt",
      holder: undefined,
    })
  })

  test("gives up on a save whose file stays held although nothing holds it", async () => {
    const { system } = fakeSystem([])
    let saves = 0
    const save = Effect.suspend(() => {
      saves++
      return Effect.fail(new FilesInUseError("stage_snapshot", "fatal: adding files failed", ["a.txt"]))
    })
    const error = await Effect.runPromise(withHeldFilesReleased(directory, save, system).pipe(Effect.flip))
    expect(error.message).toBe(`fatal: adding files failed\n${fileInUseMessage("a.txt")}`)
    expect(saves).toBe(3)
  })

  test("keeps the save's own error when the programs cannot be listed", async () => {
    const { system } = fakeSystem([{ pid: 10, ...bySide, files: ["a.txt"] }])
    const save = Effect.fail(new FilesInUseError("stage_snapshot", "fatal: adding files failed", ["a.txt"]))
    const unreadable: HeldFileSystem = { ...system, read: () => Promise.reject(new Error("no snapshot")) }
    const error = await Effect.runPromise(withHeldFilesReleased(directory, save, unreadable).pipe(Effect.flip))
    expect(error.message).toBe(
      `fatal: adding files failed\nAnother program has “a.txt” open, so this side’s changes could not be saved. Close it and try again.`,
    )
  })

  test("leaves another failure of the save alone", async () => {
    const { system } = fakeSystem([])
    const failure = new Error("No space left on device")
    expect(
      await Effect.runPromise(withHeldFilesReleased(directory, Effect.fail(failure), system).pipe(Effect.flip)),
    ).toBe(failure)
  })
})

describe.skipIf(process.platform !== "win32")("held files on Windows", () => {
  const cleanups: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  async function side() {
    const worktree = await realpath(await mkdtemp(path.join(os.tmpdir(), "arena-held-")))
    cleanups.push(() => rm(worktree, { recursive: true, force: true }))
    await $`git init -q`.cwd(worktree)
    await $`git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m base`.cwd(worktree)
    await mkdir(path.join(worktree, "Temp"))
    await writeFile(path.join(worktree, "answer.txt"), "answer\n")
    await writeFile(path.join(worktree, "Temp", "Kilit ğş"), "")
    const baseSHA = (await $`git rev-parse HEAD`.cwd(worktree).text()).trim()
    const save = () =>
      Effect.runPromise(
        withHeldFilesReleased(worktree, finalize({ worktree, baseSHA, permanentRef: "refs/battles/held/a" })).pipe(
          Effect.provide(LayerNode.compile(LayerNode.group([Git.node]))),
          Effect.result,
        ),
      )
    return { worktree, baseSHA, save }
  }

  async function editor(worktree: string, env: Record<string, string>) {
    const program = await holdFile(path.join(worktree, "Temp", "Kilit ğş"), env)
    cleanups.push(program.close)
    return program
  }

  test("a program the side left running is ended, and the whole result is saved", async () => {
    const { worktree, baseSHA, save } = await side()
    const program = await editor(worktree, {
      [SERVICE_OWNER_ENV]: serviceOwnerID(worktree),
      [COMMAND_ID_ENV]: "command",
    })
    const saved = await save()
    if (saved._tag === "Failure") throw saved.failure
    const files = await $`git -c core.quotePath=false diff --name-only ${baseSHA} ${saved.success.finalCommit}`
      .cwd(worktree)
      .text()
    expect(files.trim().split("\n")).toEqual(["Temp/Kilit ğş", "answer.txt"])
    expect(saved.success.leftOutPaths).toEqual([])
    expect(await program.exited).toBe(1)
  }, 30_000)

  test("the user's program keeps running, and the error names it and the file", async () => {
    const { worktree, save } = await side()
    const program = await editor(worktree, {})
    const refused = await save()
    if (refused._tag === "Success") throw new Error("the save did not fail")
    const held = refused.failure
    if (!(held instanceof FileHeldError)) throw held
    expect(held.message).toMatch(/\n.*PowerShell.* has “Temp\/Kilit ğş” open, so this side’s changes/)
    expect(held).toMatchObject({ file: "Temp/Kilit ğş", pid: program.pid })
    expect(await stillHeld(worktree, held, true)).toBe(true)
    // Another program has it by now, so the next save has to say which.
    expect(await stillHeld(worktree, { ...held, pid: 4 }, true)).toBe(false)
    await program.close()
    expect(await stillHeld(worktree, held, false)).toBe(false)
    expect((await save())._tag).toBe("Success")
  }, 30_000)
})
