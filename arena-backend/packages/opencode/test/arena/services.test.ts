import { $ } from "bun"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  assignProxyRoutes,
  captureOwnedServices,
  defaultServiceAdapter,
  hasControllingTerminal,
  parseProcessTable,
  pauseOwnedProcessGroups,
  resumeProcessGroups,
  sessionShellPids,
  persistedProxyRoutes,
  reportMissingTool,
  processTableSnapshot,
  sameServices,
  sharedProcessTable,
  SHARED_PROCESS_TABLE_MS,
  parseConnections,
  serviceOwnerID,
  servicesInUse,
  stopOwnedServices,
  terminalOpenUnder,
  type ProcessSnapshot,
  type ServiceAdapter,
} from "@/arena/services"
import type { CapturedService } from "@/arena/records"

test("assigns unused aliases and proxy routes to listeners on ad-hoc ports", () => {
  const now = new Date("2026-08-28T12:00:00.000Z")
  const services = [
    {
      kind: "owned_process" as const,
      command: "node services.mjs",
      args: [],
      env: {},
      relativeCwd: ".",
      listeners: [
        { port: 4100, alias: "PASEO_PORT" as const, verifiedAt: now },
        { port: 5100, verifiedAt: now },
        { port: 5101, verifiedAt: now },
      ],
      proxyRoutes: [],
      capturedAt: now,
      verifiedAt: now,
    },
  ]
  const routed = assignProxyRoutes(services, [
    { hostname: "preview.localhost", alias: "PASEO_PORT", port: 4100, active: true },
    { hostname: "api.localhost", alias: "PASEO_PORT2", port: 4101, active: true },
    { hostname: "events.localhost", alias: "PASEO_PORT3", port: 4102, active: true },
  ])

  expect(routed[0]?.listeners.map((listener) => [listener.port, listener.alias])).toEqual([
    [4100, "PASEO_PORT"],
    [5100, "PASEO_PORT2"],
    [5101, "PASEO_PORT3"],
  ])
  expect(routed[0]?.proxyRoutes.map((route) => [route.alias, route.port])).toEqual([
    ["PASEO_PORT", 4100],
    ["PASEO_PORT2", 5100],
    ["PASEO_PORT3", 5101],
  ])
})

test("reuses persisted preview routes when the live registry is unavailable", () => {
  const persisted = [
    {
      proxyRoutes: [
        {
          hostname: "preview.localhost",
          url: "http://preview.localhost:6771",
          port: 43121,
          alias: "PASEO_PORT" as const,
          active: true,
        },
      ],
    },
  ] satisfies readonly Pick<CapturedService, "proxyRoutes">[]
  const captured = [
    {
      kind: "owned_process" as const,
      command: "npm run dev",
      args: [],
      env: {},
      relativeCwd: ".",
      listeners: [{ port: 43121 }],
      proxyRoutes: [],
      capturedAt: new Date("2026-08-28T12:00:00.000Z"),
      verifiedAt: new Date("2026-08-28T12:00:00.000Z"),
    },
  ]

  const routes = persistedProxyRoutes(persisted)
  expect(assignProxyRoutes(captured, routes)[0]?.proxyRoutes).toEqual(persisted[0]!.proxyRoutes)
})

test("captures only CWD-owned processes, keeps listener aliases, and bounds the environment", async () => {
  const capturedAt = new Date("2026-08-28T12:00:00.000Z")
  const processes: ProcessSnapshot[] = [
    {
      pid: 10,
      processGroupID: 20,
      cwd: "/repo/contestant/apps/web",
      command: "npm",
      args: ["run", "dev", "--port", "43121"],
      env: { PASEO_PORT: "43121", PORT: "43121", SECRET_TOKEN: "do-not-persist" },
      processStartIdentity: "start-10",
      listeners: [{ port: 43121 }],
    },
    {
      pid: 11,
      processGroupID: 21,
      cwd: "/repo/other-contestant",
      command: "npm",
      args: ["run", "dev"],
      listeners: [{ port: 43121 }],
    },
  ]
  await expect(
    captureOwnedServices({
      worktree: "/repo/contestant",
      processes,
      portAliases: { PASEO_PORT: 43121, PASEO_PORT2: 43122, PASEO_PORT3: 43123 },
      now: capturedAt,
    }),
  ).resolves.toEqual([
    {
      kind: "owned_process",
      command: "npm",
      args: ["run", "dev", "--port", "43121"],
      env: { PASEO_PORT: "43121", PORT: "43121" },
      relativeCwd: "apps/web",
      processGroupID: 20,
      processStartIdentity: "start-10",
      listeners: [{ port: 43121, alias: "PASEO_PORT", verifiedAt: capturedAt }],
      proxyRoutes: [],
      capturedAt,
      verifiedAt: capturedAt,
    },
  ])
})

test("does not stop a reused process group when its start identity changed", async () => {
  const calls: number[] = []
  const adapter: ServiceAdapter = {
    listProcesses: () => [
      {
        pid: 10,
        processGroupID: 20,
        cwd: "/repo/contestant",
        command: "npm",
        processStartIdentity: "new-process",
      },
    ],
    stopProcessGroup: (group) => calls.push(group),
  }
  const [service] = await captureOwnedServices({
    worktree: "/repo/contestant",
    processes: [
      {
        pid: 10,
        processGroupID: 20,
        cwd: "/repo/contestant",
        command: "npm",
        processStartIdentity: "old-process",
      },
    ],
  })
  const [result] = await stopOwnedServices([service!], { worktree: "/repo/contestant", adapter })
  expect(calls).toEqual([])
  expect(result?.status).toBe("already_absent")
  expect(result?.verified).toBe(true)
})

test("keeps ownership after a launched service changes out of the worktree cwd", async () => {
  const root = "/repo/contestant"
  const ownerID = serviceOwnerID(root)
  let alive = true
  const process = {
    pid: 10,
    processGroupID: 20,
    cwd: "/tmp/runtime",
    command: "npm",
    args: ["run", "dev"],
    ownerID,
    ownerRelativeCwd: "apps/web",
    processStartIdentity: "start-10",
  } satisfies ProcessSnapshot
  const adapter: ServiceAdapter = {
    listProcesses: () =>
      alive ? [{ ...process, pid: 12, processStartIdentity: "surviving-child" }] : [],
    stopProcessGroup: () => {
      alive = false
    },
    processGroupAlive: () => alive,
  }
  const [service] = await captureOwnedServices({
    worktree: root,
    processes: [
      process,
      { ...process, pid: 11, processGroupID: 21, ownerID: serviceOwnerID("/repo/other") },
    ],
  })

  expect(service?.ownerID).toBe(ownerID)
  expect(service?.relativeCwd).toBe("apps/web")
  const [result] = await stopOwnedServices([service!], { worktree: root, adapter })
  expect(result?.status).toBe("stopped")
  expect(result?.verified).toBe(true)
})

test("stops owned groups and verifies listener release with an injectable adapter", async () => {
  let alive = true
  let listeners = [{ port: 43121 }, { port: 43122 }, { port: 43123 }]
  const stoppedGroups: number[] = []
  const adapter: ServiceAdapter = {
    listProcesses: () =>
      alive
        ? [
            {
              pid: 10,
              processGroupID: 20,
              cwd: "/repo/contestant",
              command: "npm",
              processStartIdentity: "start-10",
              listeners,
            },
          ]
        : [],
    stopProcessGroup: (group) => {
      stoppedGroups.push(group)
      alive = false
      listeners = []
    },
    processGroupAlive: () => alive,
    listenersForProcessGroup: () => listeners,
  }
  const [service] = await captureOwnedServices({
    worktree: "/repo/contestant",
    adapter,
    portAliases: { PASEO_PORT: 43121, PASEO_PORT2: 43122, PASEO_PORT3: 43123 },
    now: new Date("2026-08-28T12:00:00.000Z"),
  })
  expect(service?.listeners.map((listener) => listener.alias)).toEqual([
    "PASEO_PORT",
    "PASEO_PORT2",
    "PASEO_PORT3",
  ])
  const [result] = await stopOwnedServices([service!], { worktree: "/repo/contestant", adapter })
  expect(stoppedGroups).toEqual([20])
  expect(result?.status).toBe("stopped")
  expect(result?.verified).toBe(true)
})

test("force-stops an owned group when terminate does not release it", async () => {
  let alive = true
  const signals: Array<"SIGTERM" | "SIGKILL"> = []
  const adapter: ServiceAdapter = {
    listProcesses: () =>
      alive
        ? [
            {
              pid: 10,
              processGroupID: 20,
              cwd: "/repo/contestant",
              command: "/bin/zsh",
              processStartIdentity: "start-10",
            },
          ]
        : [],
    stopProcessGroup: (_group, signal) => {
      signals.push(signal)
      if (signal === "SIGKILL") alive = false
    },
    processGroupAlive: () => alive,
    wait: () => undefined,
  }
  const [service] = await captureOwnedServices({ worktree: "/repo/contestant", adapter })

  const [result] = await stopOwnedServices([service!], {
    worktree: "/repo/contestant",
    adapter,
    graceMs: 250,
  })

  expect(signals).toEqual(["SIGTERM", "SIGKILL"])
  expect(result?.status).toBe("stopped")
  expect(result?.verified).toBe(true)
})

test("never captures a terminal's own shell standing in the worktree", async () => {
  const capturedAt = new Date("2026-09-09T09:00:00.000Z")
  const processes: ProcessSnapshot[] = [
    {
      pid: 30,
      processGroupID: 30,
      cwd: "/repo/contestant",
      command: "/bin/zsh",
      sessionShell: true,
      processStartIdentity: "start-30",
    },
    {
      pid: 31,
      processGroupID: 31,
      cwd: "/repo/contestant",
      command: "npm",
      args: ["run", "dev"],
      processStartIdentity: "start-31",
    },
  ]

  const captured = await captureOwnedServices({
    worktree: "/repo/contestant",
    processes,
    now: capturedAt,
  })

  // The contestant terminal is the user's session, not a service the turn started: stopping
  // it between turns would take the user's shell and its scrollback with it.
  expect(captured.map((service) => service.command)).toEqual(["npm"])
})

test("does not stop a terminal shell that reuses a recorded process group", async () => {
  const stopped: number[] = []
  const record: CapturedService = {
    kind: "owned_process",
    command: "npm",
    args: ["run", "dev"],
    env: {},
    relativeCwd: ".",
    processGroupID: 40,
    processStartIdentity: "start-40",
    listeners: [],
    proxyRoutes: [],
    capturedAt: new Date("2026-09-09T09:00:00.000Z"),
    verifiedAt: new Date("2026-09-09T09:00:00.000Z"),
  }
  const adapter: ServiceAdapter = {
    listProcesses: () => [
      {
        pid: 40,
        processGroupID: 40,
        cwd: "/repo/contestant",
        command: "/bin/zsh",
        sessionShell: true,
        processStartIdentity: "start-40",
      },
    ],
    stopProcessGroup: (group) => {
      stopped.push(group)
    },
  }

  const [result] = await stopOwnedServices([record], { worktree: "/repo/contestant", adapter })

  expect(stopped).toEqual([])
  expect(result?.status).toBe("already_absent")
})

test("reads a terminal session's own shell out of the process table", () => {
  // The daemon's terminal worker holds no terminal; the shell it spawned holds one, and the
  // command the user ran inherits it from the shell.
  const rows = parseProcessTable(
    [
      "  9817     9814     9817 ??       Wed Dec 23 15:12:50 2026     /Applications/Daemon",
      " 20275     9817    20275 ttys027  Wed Dec 23 15:12:50 2026     -zsh",
      " 20301    20275    20301 ttys027  Wed Dec 23 15:12:50 2026     node server.js",
      "     1        0        1 ??       Wed Dec 23 15:12:50 2026     /sbin/launchd",
      " 30500        1    30500 ttys031  Wed Dec 23 15:12:50 2026     vim",
    ].join("\n"),
  )

  expect([...sessionShellPids(rows)]).toEqual([20275])
})

test("reads a terminal session's own shell out of a Linux process table", () => {
  // Linux `ps` prints `?` where macOS prints `??` for a process with no controlling terminal.
  const rows = parseProcessTable(
    [
      "   4210     4207     4210 ?        Wed Dec 23 15:12:50 2026     /usr/bin/daemon",
      "   4388     4210     4388 pts/3    Wed Dec 23 15:12:50 2026     -bash",
      "   4412     4388     4412 pts/3    Wed Dec 23 15:12:50 2026     node server.js",
      "      1        0        1 ?        Wed Dec 23 15:12:50 2026     /sbin/init",
      "   5100        1     5100 pts/4    Wed Dec 23 15:12:50 2026     vim",
    ].join("\n"),
  )

  expect([...sessionShellPids(rows)]).toEqual([4388])
  expect(rows.filter((row) => hasControllingTerminal(row.tty)).map((row) => row.pid)).toEqual([4388, 4412, 5100])
})

test("treats both macOS and Linux no-terminal markers as no terminal", () => {
  expect(hasControllingTerminal("??")).toBe(false)
  expect(hasControllingTerminal("?")).toBe(false)
  expect(hasControllingTerminal("")).toBe(false)
  expect(hasControllingTerminal("ttys027")).toBe(true)
  expect(hasControllingTerminal("pts/3")).toBe(true)
  expect(hasControllingTerminal("tty1")).toBe(true)
})

// The stop path races the thing it is stopping. A service that exits on its own between
// rediscovery and the signal is the outcome we wanted, so it must never be recorded as a
// cleanup failure — that state fails the turn and leaves the worktree behind.
function errno(code: string, message: string) {
  return Object.assign(new Error(message), { code })
}

test("treats a self-exit between rediscovery and SIGTERM as absent, not failed", async () => {
  let alive = true
  const adapter: ServiceAdapter = {
    listProcesses: () =>
      alive
        ? [
            {
              pid: 10,
              processGroupID: 20,
              cwd: "/repo/contestant",
              command: "npm",
              processStartIdentity: "start-10",
            },
          ]
        : [],
    // The window: the group drains after it was rediscovered and before the kill lands.
    stopProcessGroup: () => {
      alive = false
      throw errno("ESRCH", "No such process")
    },
    processGroupAlive: () => alive,
    listenersForProcessGroup: () => [],
  }
  const [service] = await captureOwnedServices({ worktree: "/repo/contestant", adapter })

  const [result] = await stopOwnedServices([service!], { worktree: "/repo/contestant", adapter })

  expect(result?.status).toBe("already_absent")
  expect(result?.verified).toBe(true)
  expect(result?.error).toBeUndefined()
})

test("keeps a signal we were not allowed to send a failure", async () => {
  const adapter: ServiceAdapter = {
    listProcesses: () => [
      {
        pid: 10,
        processGroupID: 20,
        cwd: "/repo/contestant",
        command: "npm",
        processStartIdentity: "start-10",
      },
    ],
    // The owner outlives the throw, so the error is the truth rather than a lost race.
    stopProcessGroup: () => {
      throw errno("EPERM", "Operation not permitted")
    },
    processGroupAlive: () => true,
    listenersForProcessGroup: () => [{ port: 43121 }],
  }
  const [service] = await captureOwnedServices({ worktree: "/repo/contestant", adapter })

  const [result] = await stopOwnedServices([service!], { worktree: "/repo/contestant", adapter })

  expect(result?.status).toBe("failed")
  expect(result?.verified).toBe(false)
  expect(result?.error).toBe("Operation not permitted")
})

test("stays a failure when the listener probe cannot answer", async () => {
  let alive = true
  const adapter: ServiceAdapter = {
    listProcesses: () =>
      alive
        ? [
            {
              pid: 10,
              processGroupID: 20,
              cwd: "/repo/contestant",
              command: "npm",
              processStartIdentity: "start-10",
            },
          ]
        : [],
    stopProcessGroup: () => {
      alive = false
      throw errno("ESRCH", "No such process")
    },
    processGroupAlive: () => alive,
    // The owner is gone but the ports cannot be checked, so absence is unproven and the
    // worktree must not be trashed on the strength of a guess.
    listenersForProcessGroup: () => {
      throw new Error("lsof unavailable")
    },
  }
  const [service] = await captureOwnedServices({
    worktree: "/repo/contestant",
    processes: [
      {
        pid: 10,
        processGroupID: 20,
        cwd: "/repo/contestant",
        command: "npm",
        processStartIdentity: "start-10",
      },
    ],
  })

  const [result] = await stopOwnedServices([service!], { worktree: "/repo/contestant", adapter })

  expect(result?.status).toBe("failed")
  expect(result?.verified).toBe(false)
  expect(result?.error).toBe("No such process")
})

test("a real kill of a vanished group does not throw out of the default adapter", async () => {
  const { defaultServiceAdapter } = await import("@/arena/services")
  // A group id that cannot exist: killing it is the exact ESRCH the race produces.
  expect(() => defaultServiceAdapter.stopProcessGroup?.(2_147_483_646, "SIGTERM")).not.toThrow()
})

test("a terminal shell under a chat's worktrees counts as open; its servers and shells elsewhere do not", async () => {
  const adapter = {
    listProcesses: () => [
      { pid: 10, processGroupID: 10, cwd: "/repo/.agent-duel/worktrees/chat/generation-1-a", command: "node" },
      { pid: 11, processGroupID: 11, cwd: "/elsewhere", command: "zsh", sessionShell: true },
    ],
  }
  expect(await terminalOpenUnder(["/repo/.agent-duel/worktrees/chat"], adapter)).toBe(false)
  const withShell = {
    listProcesses: () => [
      ...adapter.listProcesses(),
      {
        pid: 12,
        processGroupID: 12,
        cwd: "/repo/.agent-duel/worktrees/chat/generation-1-a/src",
        command: "zsh",
        sessionShell: true,
      },
    ],
  }
  expect(await terminalOpenUnder(["/repo/.agent-duel/worktrees/chat"], withShell)).toBe(true)
})

test("pauses only the worktree's own groups without a terminal, and resumes them", async () => {
  const signals: string[] = []
  const processes: ProcessSnapshot[] = [
    { pid: 40, processGroupID: 40, cwd: "/repo/contestant", command: "vite" },
    { pid: 41, processGroupID: 40, cwd: "/repo/contestant/web", command: "esbuild" },
    { pid: 42, processGroupID: 42, ownerID: serviceOwnerID("/repo/contestant"), command: "node" },
    { pid: 43, processGroupID: 43, cwd: "/repo/contestant", command: "/bin/zsh", sessionShell: true, terminal: true },
    { pid: 44, processGroupID: 44, cwd: "/repo/contestant", command: "npm", terminal: true },
    { pid: 45, processGroupID: 45, cwd: "/repo/other", command: "vite" },
    { pid: 46, processGroupID: 46, cwd: "/repo/contestant", command: "opencode" },
  ]
  const adapter: ServiceAdapter = {
    listProcesses: () => processes,
    isProtectedProcessGroup: (group) => group === 46,
    pauseProcessGroup: (group, signal) => {
      signals.push(`${signal} ${group}`)
    },
  }

  const paused = await pauseOwnedProcessGroups("/repo/contestant", adapter)
  await resumeProcessGroups(paused, adapter)

  // The npm in the user's terminal keeps running: stopping it would suspend the terminal's job.
  expect(signals).toEqual(["SIGSTOP 40", "SIGSTOP 42", "SIGCONT 40", "SIGCONT 42"])
})

// `windows-processes.test.ts` covers Windows, which has no `ps -o stat` to read the state with.
test.skipIf(process.platform === "win32")("a paused dev server cannot change the worktree under git add", async () => {
  const dir = { path: await realpath(await mkdtemp(path.join(tmpdir(), "arena-services-"))) }
  await $`git init -q`.cwd(dir.path).quiet()
  await $`mkdir -p ${dir.path}/.cache`.quiet()
  // Keeps short-lived files coming, as a build watcher does; unpaused, nearly every `add -A` loses
  // one. Detached like a contestant command, so it leads its own process group with no terminal.
  const churn = `let n = 0; setInterval(() => { for (let i = 0; i < 5; i++) { const f = ".cache/t" + n++; require("fs").writeFileSync(f, "x".repeat(4096)); setTimeout(() => require("fs").rmSync(f, { force: true }), 30 * Math.random()) } }, 1)`
  const churner = spawn(process.execPath, ["-e", churn], {
    cwd: dir.path,
    detached: true,
    stdio: "ignore",
  })
  try {
    await Bun.sleep(300)
    const paused = await pauseOwnedProcessGroups(dir.path)
    expect(paused).toContain(churner.pid!)
    const state = await $`ps -o stat= -p ${churner.pid!}`.quiet().text()
    expect(state.trim()).toStartWith("T")
    for (let attempt = 0; attempt < 10; attempt++) {
      const add = await $`git add -A`.cwd(dir.path).env({ ...process.env, GIT_INDEX_FILE: `${dir.path}/.git/paused-index` }).quiet().nothrow()
      expect(add.stderr.toString()).toBe("")
      expect(add.exitCode).toBe(0)
    }
    await resumeProcessGroups(paused)
    const resumed = await $`ps -o stat= -p ${churner.pid!}`.quiet().text()
    expect(resumed.trim()).not.toStartWith("T")
  } finally {
    defaultServiceAdapter.stopProcessGroup?.(churner.pid!, "SIGKILL")
    await rm(dir.path, { recursive: true, force: true })
  }
})

test("warns once per missing tool and stays quiet about other spawn failures", () => {
  const warnings: string[] = []
  const warn = (message: string) => warnings.push(message)
  const missing = Object.assign(new Error("spawn missing"), { code: "ENOENT" })
  reportMissingTool("arena-test-missing-tool", missing, warn)
  reportMissingTool("arena-test-missing-tool", missing, warn)
  reportMissingTool("arena-test-denied-tool", Object.assign(new Error("spawn denied"), { code: "EACCES" }), warn)
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain("`arena-test-missing-tool` is not on PATH")
})

test("an unchanged discovery is the same services whatever times it stamped", () => {
  const at = (iso: string) => new Date(iso)
  const discovery = (time: Date, port = 43121) => [
    {
      kind: "environment" as const,
      command: "Arena preview environment",
      args: [],
      env: { PASEO_PORT: "43121" },
      relativeCwd: ".",
      listeners: [{ port: 43121, alias: "PASEO_PORT" as const, verifiedAt: time }],
      proxyRoutes: [{ hostname: "a.localhost", port: 43121, alias: "PASEO_PORT" as const, active: true }],
      capturedAt: time,
      verifiedAt: time,
    },
    {
      kind: "owned_process" as const,
      command: "npm",
      args: ["run", "dev"],
      env: {},
      relativeCwd: ".",
      processGroupID: 7,
      listeners: [{ port, verifiedAt: time }],
      proxyRoutes: [],
      capturedAt: time,
      verifiedAt: time,
    },
  ]
  // What the Store hands back: the same document after a JSON round trip.
  const stored = JSON.parse(JSON.stringify(discovery(at("2026-12-05T10:00:00.000Z"))))
  expect(sameServices(discovery(at("2026-12-05T19:24:00.000Z")), stored)).toBe(true)
  expect(sameServices(discovery(at("2026-12-05T19:24:00.000Z"), 43122), stored)).toBe(false)
  const inactive = discovery(at("2026-12-05T10:00:00.000Z"))
  inactive[0]!.proxyRoutes[0]!.active = false
  expect(sameServices(inactive, stored)).toBe(false)
  expect(sameServices([], undefined)).toBe(false)
  expect(sameServices(undefined, undefined)).toBe(true)
})

test("a process table snapshot reads the table once for every question asked of it", async () => {
  const snapshot = processTableSnapshot()
  const first = await snapshot.listProcesses!()
  expect(await snapshot.listProcesses!()).toBe(first)
  expect(snapshot.stopProcessGroup).toBeUndefined()
  expect(snapshot.pauseProcessGroup).toBeUndefined()
})

// Runs `script` in a fresh process whose `ps` and `lsof` are fakes answering from a fixed table, and
// returns what it printed with every call the fakes got. The engine is that process, in group 777.
async function withFakeProcessTable(script: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "arena-fake-ps-"))
  try {
    const started = "Wed Dec 23 15:12:50 2026"
    const table = [
      ["1", "0", "1", "??", "/sbin/launchd"],
      ["9817", "1", "9817", "??", "/Applications/Daemon --serve"],
      ["20275", "9817", "20275", "ttys027", "-zsh"],
      ["20301", "20275", "20301", "ttys027", "node 'dev server.js' --port 4100"],
      ["30000", "1", "30000", "??", "node marked.js"],
      ["50000", "1", "50000", "??", ""],
      ["50001", "50000", "50001", "ttys031", "-bash"],
    ] as const
    const rows = (columns: (row: (typeof table)[number]) => string) => table.map(columns).join("\n")
    const answers = {
      cwds: "p9817\nn/\np20275\nn/w/a\np20301\nn/w/a/app\np40000\nn/w/gone\np50001\nn/w/b\n",
      environments: `30000 node marked.js PASEO_ARENA_OWNER_ID=${"a".repeat(64)} PASEO_ARENA_RELATIVE_CWD=pkg%2Fweb`,
      terminals: rows(([pid, ppid, , tty]) => `${pid} ${ppid} ${tty}`),
      details: rows(([pid, , pgid, , command]) => `${pid} ${pgid} ${started} ${command}`),
      whole: rows(([pid, ppid, pgid, tty, command]) => `${pid} ${ppid} ${pgid} ${tty} ${started} ${command}`),
    }
    for (const [name, text] of Object.entries(answers)) await writeFile(path.join(directory, name), text)
    await writeFile(
      path.join(directory, "lsof"),
      `#!/bin/sh\necho "lsof $*" >> "${directory}/calls"\ncat "${directory}/cwds"\n`,
    )
    await writeFile(
      path.join(directory, "ps"),
      `#!/bin/sh
echo "ps $*" >> "${directory}/calls"
case "$*" in
  "axeww -o pid=,command=") cat "${directory}/environments" ;;
  "ax -o pid=,ppid=,tty=") cat "${directory}/terminals" ;;
  "-o pid=,pgid=,lstart=,command= -p "*) cat "${directory}/details" ;;
  "axww -o pid=,ppid=,pgid=,tty=,lstart=,command=") cat "${directory}/whole"; echo; echo "$PPID 1 777 ?? ${started} engine" ;;
  "-o pgid= -p "*) echo " 777" ;;
esac
`,
    )
    await chmod(path.join(directory, "lsof"), 0o755)
    await chmod(path.join(directory, "ps"), 0o755)
    const services = path.resolve(import.meta.dir, "../../src/arena/services.ts")
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        // A platform with no lookup of its own reads the directories through `lsof`, which can be faked.
        `Object.defineProperty(process, "platform", { value: "freebsd" })
const services = await import(${JSON.stringify(services)});\n${script}`,
      ],
      {
        cwd: path.resolve(import.meta.dir, "../.."),
        env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [output, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code !== 0) throw new Error(errors)
    const calls = (await readFile(path.join(directory, "calls"), "utf8")).trim().split("\n")
    return { result: JSON.parse(output), calls }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test.skipIf(process.platform === "win32")(
  "one scan reads every process's details, its terminal and the engine's own group in the same `ps`",
  async () => {
    const { result, calls } = await withFakeProcessTable(`
      const scan = services.processTableSnapshot()
      const processes = (await scan.listProcesses()).filter((item) => item.pid !== process.pid)
      // Both sides of a battle ask at once.
      const own = await Promise.all([777, 777, 20301].map((group) => scan.isProtectedProcessGroup(group)))
      console.log(JSON.stringify({ processes, own }))
    `)

    const listed = (pid: number, command: string, args: string[], rest: Partial<ProcessSnapshot>) => ({
      pid,
      processGroupID: pid,
      command,
      args,
      processStartIdentity: "Wed Dec 23 15:12:50 2026",
      ...rest,
    })
    // `lsof` had no directory for the engine, and its group is still known.
    expect(result.own).toEqual([true, true, false])
    expect(result.processes).toEqual([
      listed(9817, "/Applications/Daemon", ["--serve"], { cwd: "/" }),
      listed(20275, "-zsh", [], { cwd: "/w/a", sessionShell: true, terminal: true }),
      listed(20301, "node", ["dev server.js", "--port", "4100"], { cwd: "/w/a/app", terminal: true }),
      listed(30000, "node", ["marked.js"], { ownerID: "a".repeat(64), ownerRelativeCwd: "pkg/web" }),
      listed(50001, "-bash", [], { cwd: "/w/b", sessionShell: true, terminal: true }),
    ])
    expect(calls.filter((call) => call.startsWith("lsof "))).toHaveLength(1)
    // The environments are their own read: next to `command` they would end up in the recorded arguments.
    expect(calls.filter((call) => call.startsWith("ps "))).toEqual([
      "ps axeww -o pid=,command=",
      "ps axww -o pid=,ppid=,pgid=,tty=,lstart=,command=",
    ])
  },
)

test("periodic discovery shares one process table snapshot within its window", () => {
  const now = Date.now() + 10_000_000
  const shared = sharedProcessTable(now)
  expect(sharedProcessTable(now + SHARED_PROCESS_TABLE_MS - 1)).toBe(shared)
  expect(sharedProcessTable(now + SHARED_PROCESS_TABLE_MS)).not.toBe(shared)
})

test("a service counts as in use only while something besides the services is connected", async () => {
  const at = new Date("2026-12-11T12:00:00.000Z")
  const service = (processGroupID: number, port: number): CapturedService => ({
    kind: "owned_process",
    command: "node",
    args: [],
    env: {},
    relativeCwd: ".",
    processGroupID,
    listeners: [{ port, verifiedAt: at }],
    proxyRoutes: [],
    capturedAt: at,
    verifiedAt: at,
  })
  const services = [service(10, 3000), service(20, 4000)]
  const inUse = (output: string) =>
    servicesInUse(services, { connectionsToPort: (port) => (port === 4000 ? parseConnections(output) : []) })

  expect(await inUse("")).toBe(false)
  // The frontend calling its own API: both ends belong to the services.
  expect(
    await inUse("p1\ng20\nf5\nn127.0.0.1:4000->127.0.0.1:60000\np2\ng10\nf6\nn127.0.0.1:60000->127.0.0.1:4000\n"),
  ).toBe(false)
  // A browser on this machine.
  expect(
    await inUse("p1\ng20\nf5\nn[::1]:4000->[::1]:60001\np9\ng99\nf7\nn[::1]:60001->[::1]:4000\n"),
  ).toBe(true)
  // A phone on the network: only the server's end is visible here.
  expect(await inUse("p1\ng20\nf5\nn192.168.1.5:4000->192.168.1.9:51000\n")).toBe(true)
})
