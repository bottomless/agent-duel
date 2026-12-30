import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import {
  captureOwnedServices,
  pauseOwnedProcessGroups,
  resumeProcessGroups,
  SERVICE_OWNER_ENV,
  serviceOwnerID,
  stopOwnedServices,
} from "@/arena/services"
import {
  COMMAND_ID_ENV,
  commandListeners,
  directoryHolders,
  groupListeners,
  groupMembers,
  isSessionShell,
  readWindowsProcesses,
  splitWindowsCommandLine,
  terminateWindowsGroup,
  windowsSnapshots,
  type WindowsProcessRow,
} from "@/arena/windows-processes"

const row = (
  pid: number,
  ppid: number,
  created: number,
  extra: Partial<WindowsProcessRow> = {},
): WindowsProcessRow => ({
  pid,
  ppid,
  created: BigInt(created),
  image: "node.exe",
  ...extra,
})

describe("Windows process groups", () => {
  // explorer(1) > app(2) > daemon(3) > engine(10) > tool bash(20) > npm(21) > node(22)
  const tree = [
    row(1, 0, 1, { image: "explorer.exe" }),
    row(2, 1, 2, { image: "Agent Duel.exe" }),
    row(3, 2, 3),
    row(10, 3, 4, { image: "agent-duel-arena.exe" }),
    row(20, 10, 5, { image: "bash.exe", commandLine: 'bash.exe -l -c "npm run dev"', cwd: "C:\\repo\\wt" }),
    row(21, 20, 6, { commandLine: "npm run dev", cwd: "C:\\repo\\wt" }),
    row(22, 21, 7, { commandLine: "node server.js", cwd: "C:\\repo\\wt" }),
  ]

  const byPid = (snapshots: readonly { pid: number; processGroupID?: number }[]) =>
    snapshots.map((item) => [item.pid, item.processGroupID]).toSorted(([left], [right]) => left! - right!)

  test("groups a command's tree under the shell the engine started, and never lists the engine's ancestry", () => {
    expect(byPid(windowsSnapshots(tree, 10))).toEqual([
      [20, 20],
      [21, 20],
      [22, 20],
    ])
    expect(groupMembers(tree, 20, 10).toSorted()).toEqual([20, 21, 22])
  })

  test("lists what a shell started ahead of the shell, newest first, so a group is named after its server", () => {
    expect(windowsSnapshots(tree, 10).map((item) => item.pid)).toEqual([22, 21, 20])
  })

  test("keeps the group when its shell has exited, the way a process group outlives its leader", () => {
    const orphaned = tree.filter((item) => item.pid !== 20)
    expect(byPid(windowsSnapshots(orphaned, 10))).toEqual([
      [21, 20],
      [22, 20],
    ])
    expect(groupMembers(orphaned, 20, 10).toSorted()).toEqual([21, 22])
  })

  test("does not join a reused pid to the children of the process that had it", () => {
    // The shell exited and its pid now names an unrelated, younger process.
    const reused = [...tree.filter((item) => item.pid !== 20), row(20, 1, 9, { image: "notepad.exe" })]
    const groups = new Map(windowsSnapshots(reused, 10).map((item) => [item.pid, item.processGroupID]))
    expect(groups.get(21)).toBe(20)
    expect(groups.get(20)).toBeUndefined()
    expect(groupMembers(reused, 20, 10).toSorted()).toEqual([21, 22])
  })

  test("leaves the engine's own tools alone, wherever they run", () => {
    const tools = [
      ...tree,
      row(40, 10, 8, { image: "git.exe", commandLine: "git ls-files --stage -z", cwd: "C:\\repo\\wt" }),
      row(41, 3, 8, { image: "rg.exe", commandLine: "rg --files", cwd: "C:\\repo\\wt" }),
    ]
    const listed = windowsSnapshots(tools, 10).map((item) => item.pid)
    expect(listed.toSorted()).toEqual([20, 21, 22])
    expect(groupMembers(tools, 40, 10)).toEqual([])
  })

  test("keeps a server `npm start` launched in the group of the shell that ran it", () => {
    // The chain Git Bash builds for `npm start`, as recorded on a held side: npm is a shell script,
    // run as `bash <script> start` by env, and bash forks a subshell with the same command line.
    const npm = '"C:\\Program Files\\Git\\usr\\bin\\bash.exe" "/c/Program Files/nodejs/npm" start'
    const chain = [
      ...tree.slice(0, 4),
      row(20, 10, 5, { image: "bash.exe", commandLine: '"C:/Program Files/Git/bin/bash.exe" -c "npm start"' }),
      row(21, 20, 6, { image: "bash.exe", commandLine: '"C:\\Program Files\\Git\\usr\\bin\\bash.exe" -c "npm start"' }),
      row(22, 21, 7, { image: "env.exe", commandLine: "/usr/bin/env bash /c/Program Files/nodejs/npm start" }),
      row(23, 22, 8, { image: "bash.exe", commandLine: npm }),
      row(24, 23, 9, { image: "bash.exe", commandLine: npm }),
      row(25, 24, 10, { image: "node.exe", commandLine: '"C:\\Program Files\\nodejs\\node.exe" npm-cli.js start' }),
      row(26, 25, 11, { image: "cmd.exe", commandLine: "C:\\WINDOWS\\system32\\cmd.exe /d /s /c node server.js" }),
      row(27, 26, 12, { image: "node.exe", commandLine: "node  server.js", cwd: "C:\\repo\\wt" }),
    ]
    expect(groupMembers(chain, 20, 10).toSorted()).toEqual([20, 21, 22, 23, 24, 25, 26, 27])
    expect(windowsSnapshots(chain, 10).some((item) => item.sessionShell)).toBe(false)
  })

  test("finds a command's server by its marker once the chain to its shell broke", () => {
    const marked = { commandID: "cmd-1" }
    const broken = [
      ...tree.slice(0, 4),
      row(20, 10, 5, { image: "bash.exe", commandLine: 'bash.exe -c "npm start"', ...marked }),
      // `env` (pid 21) exited after starting npm's script.
      row(23, 21, 8, { image: "bash.exe", commandLine: 'bash.exe "/c/Program Files/nodejs/npm" start', ...marked }),
      row(27, 23, 12, { commandLine: "node server.js", ...marked }),
      row(30, 10, 13, { image: "bash.exe", commandLine: 'bash.exe -c "npm run build"', commandID: "cmd-2" }),
      row(31, 30, 14, { commandLine: "node build.js", commandID: "cmd-2" }),
    ]
    const listening = [
      { pid: 27, port: 5173 },
      { pid: 31, port: 9229 },
    ]
    expect(groupListeners(broken, listening, 20)).toEqual([])
    expect(commandListeners(broken, listening, 20, 10)).toEqual([{ port: 5173 }])
    expect(commandListeners(broken, listening, 30, 10)).toEqual([{ port: 9229 }])
  })

  test("stops a group at a terminal's shell, which is never a member", () => {
    const terminal = [
      ...tree.slice(0, 4),
      row(30, 3, 5, { image: "pwsh.exe", commandLine: "pwsh.exe -NoLogo", cwd: "C:\\repo\\wt" }),
      row(31, 30, 6, { commandLine: "node server.js", cwd: "C:\\repo\\wt" }),
    ]
    const snapshots = windowsSnapshots(terminal, 10)
    expect(snapshots.find((item) => item.pid === 30)?.sessionShell).toBe(true)
    expect(snapshots.find((item) => item.pid === 31)?.processGroupID).toBe(31)
  })

  test("tells a terminal's shell from a one-shot shell command", () => {
    expect(isSessionShell({ image: "bash.exe", commandLine: "bash.exe --login -i" })).toBe(true)
    expect(isSessionShell({ image: "bash.exe", commandLine: 'bash.exe -l -c "ls"' })).toBe(false)
    expect(isSessionShell({ image: "powershell.exe", commandLine: "powershell.exe -NoProfile -Command ls" })).toBe(
      false,
    )
    expect(isSessionShell({ image: "cmd.exe", commandLine: "cmd.exe /c dir" })).toBe(false)
    expect(isSessionShell({ image: "cmd.exe", commandLine: "cmd.exe" })).toBe(true)
    expect(isSessionShell({ image: "bash.exe", commandLine: "bash.exe -l" })).toBe(true)
    expect(isSessionShell({ image: "bash.exe", commandLine: "bash.exe --rcfile init.sh -i" })).toBe(true)
    expect(isSessionShell({ image: "bash.exe", commandLine: "bash.exe -o vi" })).toBe(true)
    expect(isSessionShell({ image: "bash.exe", commandLine: 'bash.exe "/c/Program Files/nodejs/npm" start' })).toBe(
      false,
    )
    expect(isSessionShell({ image: "sh.exe", commandLine: "sh.exe -e ./build.sh" })).toBe(false)
    expect(isSessionShell({ image: "bash.exe", commandLine: 'bash.exe -lc "npm run dev"' })).toBe(false)
    expect(isSessionShell({ image: "node.exe", commandLine: "node.exe" })).toBe(false)
  })

  test("splits a command line as Windows does", () => {
    expect(splitWindowsCommandLine('"C:\\Program Files\\nodejs\\node.exe" server.js --port 3000')).toEqual([
      "C:\\Program Files\\nodejs\\node.exe",
      "server.js",
      "--port",
      "3000",
    ])
    expect(splitWindowsCommandLine('a "b c" d\\"e "f\\\\"')).toEqual(["a", "b c", 'd"e', "f\\"])
  })
})

describe("directoryHolders", () => {
  // explorer(1) > app(2) > daemon(3) > engine(10), with the engine's MCP server(11); two contestant
  // servers(30, 31) whose shell exited; the user's terminals(40, 42) and an editor(41) in a sibling.
  const slot = String.raw`C:\repo\.agent-duel\worktrees\0123456789abcdef\generation-2-a`
  const rows = [
    row(1, 0, 1, { image: "explorer.exe" }),
    row(2, 1, 2, { image: "Agent Duel.exe" }),
    row(3, 2, 3, { cwd: slot }),
    row(10, 3, 4, { image: "agent-duel-arena.exe", cwd: String.raw`C:\repo` }),
    row(11, 10, 5, { image: "mcp.exe", cwd: `${slot}\\` }),
    row(30, 29, 6, { cwd: slot.toUpperCase(), commandID: "cmd-1" }),
    row(31, 29, 7, { cwd: `${slot}\\web`, ownerID: "a".repeat(64) }),
    row(40, 1, 8, { image: "WindowsTerminal.exe", cwd: `${slot}\\src` }),
    row(41, 1, 9, { image: "Code.exe", cwd: `${slot}-other` }),
    row(42, 1, 10, { image: "pwsh.exe", cwd: slot }),
  ]

  test("parts the Arena's own processes in a directory from everyone else's", () => {
    const { leftovers, others } = directoryHolders(rows, slot, 10)
    expect(leftovers.map((item) => item.pid).toSorted()).toEqual([11, 30, 31])
    // A sibling whose name starts the same is not inside, and the daemon above the engine is never listed.
    expect(others.map((item) => item.pid)).toEqual([40, 42])
  })

  test("a pid the engine's child once had, now a younger stranger's, is not the engine's", () => {
    const reused = [...rows.filter((item) => item.pid !== 11), row(11, 10, 1, { image: "notepad.exe", cwd: slot })]
    expect(directoryHolders(reused, slot, 10).others.map((item) => item.pid)).toContain(11)
  })
})

describe.skipIf(process.platform !== "win32")("Windows process table", () => {
  test("lists this process's own directory and command line", async () => {
    const rows = await readWindowsProcesses()
    const self = rows.find((item) => item.pid === process.pid)
    expect(self?.ppid).toBe(process.ppid)
    expect(self?.cwd?.toLowerCase()).toBe(process.cwd().toLowerCase())
    expect(self?.commandLine).toContain("bun")
  })

  test("captures a server started in a worktree with its port, then stops it", async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), "arena-windows-services-"))
    // A port picked by the OS, so the server's own listener is the only one asserted on.
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const address = probe.address()
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0))
      })
    })
    // Started straight from this process, the way the engine starts its own tools, so only the
    // owner marker every contestant command carries makes it a service.
    const server = spawn(
      process.execPath,
      ["-e", `require("node:net").createServer(() => {}).listen(${port}, "127.0.0.1"); setInterval(() => {}, 1000)`],
      {
        cwd: worktree,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, [SERVICE_OWNER_ENV]: serviceOwnerID(worktree) },
      },
    )
    try {
      let captured: Awaited<ReturnType<typeof captureOwnedServices>> = []
      for (let attempt = 0; attempt < 50 && !captured.some((item) => item.listeners.length > 0); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        captured = await captureOwnedServices({ worktree })
      }
      expect(captured).toHaveLength(1)
      expect(captured[0]!.processGroupID).toBe(server.pid)
      expect(captured[0]!.relativeCwd).toBe(".")
      expect(captured[0]!.listeners.map((item) => item.port)).toEqual([port])

      const stopped = await stopOwnedServices(captured, { worktree, graceMs: 200 })
      expect(stopped.map((item) => item.status)).toEqual(["stopped"])
      const exited = await new Promise<boolean>((resolve) => {
        if (server.exitCode !== null || server.signalCode !== null) return resolve(true)
        server.once("exit", () => resolve(true))
        setTimeout(() => resolve(false), 5_000)
      })
      expect(exited).toBe(true)
    } finally {
      server.kill()
      await rm(worktree, { recursive: true, force: true })
    }
  })

  // Rewrites files past 32 KB, which Git maps into memory: one that shrinks there ends `git add` with
  // an access violation and no reason. `beat` tells whether the program runs.
  const writer = `
    const fs = require("node:fs")
    fs.mkdirSync("Generated", { recursive: true })
    let n = 0
    setInterval(() => {
      for (let i = 0; i < 10; i++) {
        const text = "generated line\\n".repeat(3000 + Math.floor(Math.random() * 6000))
        fs.writeFileSync("Generated/f" + (n++ % 100) + ".txt", text)
      }
      fs.writeFileSync(process.env.BEAT, String(n))
    }, 1)`

  /** Runs `writer` in a new repository, in the group of a `cmd` as a contestant's command does. */
  async function writingIn(marker: Record<string, string>) {
    const worktree = await mkdtemp(path.join(os.tmpdir(), "arena-windows-pause-"))
    const outside = await mkdtemp(path.join(os.tmpdir(), "arena-windows-writer-"))
    const beat = path.join(outside, "beat")
    await writeFile(path.join(outside, "writer.cjs"), writer)
    spawnSync("git", ["init", "-q"], { cwd: worktree, windowsHide: true })
    // The paths go through the environment, so one with a space keeps its quotes.
    const shell = spawn("cmd.exe", ["/d", "/s", "/c", '""%RUNTIME%" "%WRITER%""'], {
      cwd: worktree,
      stdio: "ignore",
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: {
        ...process.env,
        ...marker,
        RUNTIME: process.execPath,
        WRITER: path.join(outside, "writer.cjs"),
        BEAT: beat,
      },
    })
    const read = () => readFile(beat, "utf8").catch(() => "")
    const deadline = Date.now() + 10_000
    while (!(await read()) && Date.now() < deadline) await Bun.sleep(50)
    return {
      worktree,
      group: shell.pid!,
      /** Whether the writer got anywhere in the next moments. */
      writes: async () => {
        const before = await read()
        await Bun.sleep(500)
        return (await read()) !== before
      },
      stop: async () => {
        await terminateWindowsGroup(shell.pid!)
        // Windows keeps a directory in use for a moment after the process working in it ended.
        for (let attempt = 0; ; attempt++) {
          const removed = await Promise.all(
            [worktree, outside].map((directory) => rm(directory, { recursive: true, force: true })),
          ).then(
            () => true,
            () => false,
          )
          if (removed || attempt === 50) return
          await Bun.sleep(100)
        }
      },
    }
  }

  test("a contestant's paused program cannot change the worktree under git add", async () => {
    const run = await writingIn({ [COMMAND_ID_ENV]: "pause-test" })
    try {
      expect(await run.writes()).toBe(true)
      const paused = await pauseOwnedProcessGroups(run.worktree)
      expect(paused).toEqual([run.group])
      expect(await run.writes()).toBe(false)
      for (let attempt = 0; attempt < 5; attempt++) {
        const add = spawnSync("git", ["-c", "core.autocrlf=true", "add", "-A"], {
          cwd: run.worktree,
          windowsHide: true,
          env: { ...process.env, GIT_INDEX_FILE: path.join(run.worktree, ".git", `paused-${attempt}`) },
        })
        expect(add.status).toBe(0)
      }
      await resumeProcessGroups(paused)
      expect(await run.writes()).toBe(true)
    } finally {
      await run.stop()
    }
  }, 30_000)

  test("a program someone else runs in the worktree is never paused", async () => {
    const run = await writingIn({})
    try {
      const paused = await pauseOwnedProcessGroups(run.worktree)
      expect(paused).toEqual([run.group])
      expect(await run.writes()).toBe(true)
      await resumeProcessGroups(paused)
    } finally {
      await run.stop()
    }
  }, 30_000)
})
