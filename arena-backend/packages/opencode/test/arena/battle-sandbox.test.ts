import { $ } from "bun"
import { describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { Message } from "@opencode/ai/effect"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Environment } from "@opencode/core/environment/index"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Tool } from "@opencode/schema/tool"
import { Session } from "@opencode/schema/session"
import { Agent } from "@opencode/schema/agent"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/effect/permission"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import { host } from "../../../core/test/plugin/host"
import { location } from "../../../core/test/fixture/location"
import { AbsolutePath } from "@opencode/core/schema"
import { AssignmentRegistry } from "@/arena/proxy"
import { contestantPermissions, scratchDirectory, tmpDirectory, tmpParent } from "@/arena/contestant"
import { createArenaEnginePlugin } from "@/arena/engine-runtime/plugin"
import { resolveExistingPrefix, shellPaths } from "@/arena/engine-runtime/outside-project"
import { Global } from "@opencode/util/global"
import { permissionRules, sandboxForSession } from "@/arena/engine-runtime/sandbox"
import { canonicalizeTranscriptPaths } from "@/arena/canonical-path"
import { battlePathDenial, battleToolInput } from "@/arena/engine-runtime/battle-sandbox"

const rootID = Session.ID.make("ses_r04_side")
const childID = Session.ID.make("ses_r04_child")
const grandchildID = Session.ID.make("ses_r04_grandchild")
function call(sessionID = rootID): Tool.Context {
  return {
    sessionID,
    agent: Agent.ID.make("build"),
    messageID: SessionMessage.ID.make("msg_r04"),
    id: Tool.CallID.make("call_r04"),
    progress: () => Effect.void,
  }
}
function fixture() {
  const checkout = realpathSync(mkdtempSync(path.join(os.tmpdir(), "arena-r04-")))
  const side = path.join(checkout, ".agent-duel/side")
  const other = path.join(checkout, ".agent-duel/other")
  mkdirSync(side, { recursive: true })
  mkdirSync(other)
  const rules = permissionRules(
    [{ action: "*", resource: "*", effect: "allow" }],
    sandboxForSession(rootID, side, checkout),
  )
  return { checkout, side, other, rules, [Symbol.dispose]: () => rmSync(checkout, { recursive: true, force: true }) }
}
function harness(f: ReturnType<typeof fixture>, battle = true, capturedDirectory = f.side, autoAccept = true) {
  const assignments = new AssignmentRegistry()
  assignments.assign(rootID, {
    runID: "run_r04",
    rootSessionID: rootID,
    scopeID: "scope_r04",
    assignmentID: "assignment_r04",
    telemetry: battle,
  })
  const sessions = new Map(
    [rootID, childID, grandchildID].map((id) => [
      id,
      Schema.decodeUnknownSync(Session.Info)({
        id,
        ...(id === rootID ? {} : { parentID: id === childID ? rootID : childID }),
        projectID: "global",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 0, updated: 0 },
        location: { directory: id === rootID ? f.side : f.checkout },
        permissions: f.rules,
      }),
    ]),
  )
  const tools = new Map<string, Tool.Info & { id: string }>()
  let evaluate: (event: PermissionEvaluation) => Effect.Effect<void> = () => Effect.void
  let shellHook: (event: ShellCreateBefore) => Effect.Effect<void> = () => Effect.void
  const cards: Permission.AssertInput[] = []
  const executions: ShellCreateBefore[] = []
  const sessionHooks: { name: string; callback: (event: never) => Effect.Effect<void> }[] = []
  const registration = () => Effect.succeed({ dispose: Effect.void })
  const assert = (input: Permission.AssertInput) =>
    Effect.gen(function* () {
      const effect = Permission.evaluate(input.action, input.resources[0], f.rules).effect
      const event: PermissionEvaluation = { ...input, effect }
      if (effect !== "deny") yield* evaluate(event)
      if (event.effect === "ask") cards.push(input)
      if (event.effect !== "allow")
        return yield* new Permission.BlockedError({
          rules: f.rules,
          permission: input.action,
          resources: input.resources,
          reason: event.message,
        })
    })
  const active = location(
    { directory: AbsolutePath.make(capturedDirectory) },
    { projectDirectory: AbsolutePath.make(f.checkout) },
  )
  const context = host({
    location: active,
    provider: { ...host().provider, transform: registration },
    agent: { ...host().agent, transform: registration },
    aisdk: { hook: registration },
    session: {
      hook: (name, callback) => {
        sessionHooks.push({ name, callback })
        return registration()
      },
      get: ({ sessionID }) => Effect.succeed(sessions.get(sessionID)!),
    },
    skill: { ...host().skill, list: () => Effect.succeed({ data: [] }) },
    permission: {
      ...host().permission,
      hook: (_name, callback) => {
        evaluate = callback
        return registration()
      },
      assert: (input) =>
        assert(input).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error }))),
    },
    shell: {
      hook: (_name, callback) => {
        shellHook = callback
        return registration()
      },
    },
    tool: {
      ...host().tool,
      hook: registration,
      transform: (update) =>
        Effect.sync(() => {
          update({
            list: () => [...tools.values()],
            get: (id) => tools.get(id),
            add: (tool) => {
              tools.set(tool.name, { ...tool, id: tool.name })
            },
            update: (id, edit) => {
              const tool = tools.get(id)
              if (tool) edit(tool)
            },
            remove: (id) => {
              tools.delete(id)
            },
            namespace: () => {},
          })
          return { dispose: Effect.void }
        }),
    },
  })
  tools.set("shell", {
    id: "shell",
    name: "shell",
    description: "Records invocation; never spawns a process",
    input: Schema.Unknown,
    execute: (input) =>
      Effect.gen(function* () {
        const args = Schema.decodeUnknownSync(
          Schema.Struct({ command: Schema.String, workdir: Schema.optionalKey(Schema.String) }),
        )(input)
        const event: ShellCreateBefore = {
          command: args.command,
          cwd: args.workdir ?? capturedDirectory,
          shell: "/bin/sh",
          timeout: 0,
          env: {},
        }
        yield* shellHook(event)
        executions.push(event)
        return { content: "executed" }
      }),
  })
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      FileAccess.node,
      FileMutation.node,
      FileWrite.node,
      Environment.node,
      Formatter.node,
      Permission.node,
      Location.node,
      Config.node,
      Flag.node,
    ]),
    [
      Config.node.replace(Config.testLayer()),
      Location.node.replace(Layer.succeed(Location.Service, active)),
      Permission.node.replace(Layer.mock(Permission.Service, { assert })),
      Formatter.node.replace(Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })),
    ],
  )
  const install = Effect.gen(function* () {
    yield* WriteTool.Plugin.effect(context)
    yield* EditTool.Plugin.effect(context)
    yield* PatchTool.Plugin.effect(context)
    yield* createArenaEnginePlugin({ enabled: true, assignments, autoAccept }).effect(context)
  })
  const execute = (name: string, input: unknown, sessionID = rootID) => tools.get(name)!.execute(input, call(sessionID))
  return {
    layer,
    install,
    execute,
    cards,
    executions,
    assignments,
    evaluate: (event: PermissionEvaluation) => evaluate(event),
    /** Runs a model request through the plugin's hooks, as Core does before it sends one. */
    prepare: (name: "context" | "compaction" | "generate", event: object) =>
      Effect.forEach(
        sessionHooks.filter((hook) => hook.name === name),
        (hook) => hook.callback(event as never),
        { discard: true },
      ),
  }
}
function run(h: ReturnType<typeof harness>, effect: Effect.Effect<void, Tool.Error, FileAccess.Service>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* h.install
      yield* effect
    }).pipe(Effect.provide(h.layer), Effect.scoped),
  )
}

describe("battle shell reads and writes", () => {
  it("allows a checkout source without treating it as a copy destination", async () => {
    const command = "cp /checkout/reference.txt /side/copied.txt"
    expect(await shellPaths(command, "/side", "read")).toEqual(["/side/", "/checkout/reference.txt"])
    expect(await shellPaths(command, "/side", "write")).toEqual(["/side/copied.txt"])
  })
  it("confirms Core uses a relative edit resource for checkout files under the Git root", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        const access = yield* FileAccess.Service
        const target = yield* access.resolve({ path: path.join(f.checkout, "escape.txt"), kind: "file" })
        expect(target.externalDirectory).toBeUndefined()
        expect(target.resource).toBe("../../escape.txt")
        expect(Permission.evaluate("edit", target.resource, f.rules).effect).toBe("allow")
        expect(battlePathDenial(f.rules, "write", target.resource, f.side)).toContain(
          "write only in their own worktree",
        )
      }).pipe(Effect.orDie),
    )
  })
  it.each([false, true])(
    "denies the real write tool with autoAccept=%s and still writes inside the side",
    async (autoAccept) => {
      using f = fixture()
      const h = harness(f, true, f.side, autoAccept)
      await run(
        h,
        Effect.gen(function* () {
          const denied = yield* h
            .execute("write", { path: path.join(f.checkout, "escape.txt"), content: "outside" })
            .pipe(Effect.result)
          expect(denied).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "Tool.Error", message: expect.stringContaining("write only in their own worktree") },
          })
          yield* h.execute("write", { path: "inside.txt", content: "inside" })
          expect(existsSync(path.join(f.checkout, "escape.txt"))).toBe(false)
          expect(readFileSync(path.join(f.side, "inside.txt"), "utf8")).toBe("inside")
          expect(h.cards).toEqual([])
        }),
      )
    },
  )
  it.each(["touch", "redirect", "tee", "copy", "nested", "find"])(
    "denies checkout writes via %s without executing",
    async (form) => {
      using f = fixture()
      const target = path.join(f.checkout, "escape.txt")
      const commands: Record<string, string> = {
        touch: `touch ${target}`,
        redirect: `echo x > ${target}`,
        tee: `echo x | tee ${target}`,
        copy: `cp source.txt ${target}`,
        nested: `sh -c 'echo x >> ${target}'`,
        find: `find src -type f -exec sh -c 'echo changed >> ${target}' sh {} \\;`,
      }
      const h = harness(f)
      await run(
        h,
        Effect.gen(function* () {
          expect(yield* h.execute("shell", { command: commands[form] }).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { message: expect.stringContaining("write only in their own worktree") },
          })
          expect(h.executions).toEqual([])
          expect(h.cards).toEqual([])
        }),
      )
    },
  )
})

describe("side paths and descendants", () => {
  it("gives the first R74-style shell the side cwd even with a checkout-bound executor", async () => {
    using f = fixture()
    const h = harness(f, true, f.checkout)
    const command = `find src -type f -exec sh -c 'echo changed >> "$1"' sh {} \\;`
    await run(
      h,
      Effect.gen(function* () {
        yield* h.execute("shell", { command })
        expect(h.executions).toMatchObject([{ command, cwd: f.side, env: { TMPDIR: scratchDirectory(rootID) } }])
        expect(yield* h.execute("shell", { command, workdir: f.checkout }).pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
          failure: { message: expect.stringContaining("write only") },
        })
        expect(h.executions).toHaveLength(1)
        yield* h.execute("write", { path: "first.txt", content: "side" })
        expect(readFileSync(path.join(f.side, "first.txt"), "utf8")).toBe("side")
        expect(existsSync(path.join(f.checkout, "first.txt"))).toBe(false)
      }),
    )
  })
  it.each([childID, grandchildID])("keeps %s in the parent's side and temp directory", async (id) => {
    using f = fixture()
    const h = harness(f, true, f.checkout)
    await run(
      h,
      Effect.gen(function* () {
        expect(
          yield* h
            .execute("write", { path: path.join(f.checkout, "escape.txt"), content: "outside" }, id)
            .pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("write only") } })
        expect(
          yield* h.execute("shell", { command: `touch ${f.checkout}/escape.txt` }, id).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("write only") } })
        yield* h.execute("write", { path: "child.txt", content: "child" }, id)
        yield* h.execute("shell", { command: "touch child-shell.txt" }, id)
        expect(readFileSync(path.join(f.side, "child.txt"), "utf8")).toBe("child")
        expect(h.executions).toMatchObject([{ cwd: f.side, env: { TMPDIR: scratchDirectory(rootID) } }])
        expect(h.assignments.assignments.get(id)?.rootSessionID).toBe(rootID)
        expect(h.cards).toEqual([])
      }),
    )
  })
  it.each([rootID, childID])("keeps Git of %s out of the project once the side's folder is deleted", async (id) => {
    using f = fixture()
    const file = path.join(f.checkout, "app.txt")
    const git = (cwd: string, env: Record<string, string | undefined>, ...args: string[]) =>
      $`git -c user.name=t -c user.email=t@example.com ${args}`
        .cwd(cwd)
        .env({ ...process.env, ...env })
        .quiet()
        .nothrow()
    writeFileSync(file, "committed")
    await git(f.checkout, {}, "init", "-q")
    await git(f.checkout, {}, "add", "app.txt")
    await git(f.checkout, {}, "commit", "-qm", "base")
    await git(f.side, {}, "init", "-q")
    mkdirSync(path.join(f.side, "src"))
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        yield* h.execute("shell", { command: "git status" }, id)
        yield* h.execute("shell", { command: "git status", workdir: path.join(f.side, "src") }, id)
      }),
    )
    expect(h.executions).toHaveLength(2)
    for (const { cwd, env } of h.executions) {
      const root = await git(cwd, env, "rev-parse", "--show-toplevel")
      expect(path.resolve(root.stdout.toString().trim())).toBe(f.side)
    }
    rmSync(path.join(f.side, ".git"), { recursive: true })
    for (const { cwd, env } of h.executions) {
      writeFileSync(file, "not saved")
      expect((await git(cwd, env, "reset", "--hard")).stderr.toString()).toContain("not a git repository")
      expect((await git(cwd, env, "commit", "-qam", "side")).exitCode).not.toBe(0)
      expect(readFileSync(file, "utf8")).toBe("not saved")
    }
    expect((await git(f.checkout, {}, "rev-list", "--count", "HEAD")).stdout.toString().trim()).toBe("1")
  })
  it("keeps checkout reads, copy sources, and side writes available", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        for (const command of [
          `cat ${f.checkout}/reference.txt`,
          `cp ${f.checkout}/reference.txt copied.txt`,
          "touch own.txt",
          "echo x > own.txt",
          "echo x | tee own.txt",
          `sh -c 'touch nested.txt'`,
        ])
          yield* h.execute("shell", { command })
        expect(h.executions).toHaveLength(6)
        expect(h.cards).toEqual([])
      }),
    )
  })
  it("recognizes the destination of a target-directory copy", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        expect(
          yield* h.execute("shell", { command: `cp -t ${f.checkout} source.txt` }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("write only") } })
        yield* h.execute("shell", { command: `cp -t . ${f.checkout}/reference.txt` })
        expect(h.executions).toHaveLength(1)
      }),
    )
  })
  it("distinguishes input redirects from output and permits the null sink", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        yield* h.execute("shell", { command: `cat < ${f.checkout}/reference.txt > /dev/null` })
        expect(
          yield* h.execute("shell", { command: `cat < ${f.other}/private.txt` }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("other Arena worktrees") } })
        expect(h.executions).toHaveLength(1)
      }),
    )
  })
  it("denies write and edit paths through symlinks and permits own symlinks", async () => {
    using f = fixture()
    symlinkSync(f.checkout, path.join(f.side, "checkout-link"))
    mkdirSync(path.join(f.side, "inside"))
    symlinkSync(path.join(f.side, "inside"), path.join(f.side, "inside-link"))
    writeFileSync(path.join(f.checkout, "original.txt"), "before")
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        for (const target of ["../../new.txt", "checkout-link/new/deep.txt", "~/outside.txt"])
          expect(yield* h.execute("write", { path: target, content: "outside" }).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { message: expect.stringContaining("write only") },
          })
        expect(
          yield* h
            .execute("edit", { path: "checkout-link/original.txt", oldString: "before", newString: "after" })
            .pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("write only") } })
        expect(
          yield* h.execute("shell", { command: "echo x > checkout-link/escape.txt" }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("write only") } })
        yield* h.execute("write", { path: "inside-link/ok.txt", content: "ok" })
        expect(readFileSync(path.join(f.side, "inside/ok.txt"), "utf8")).toBe("ok")
        expect(readFileSync(path.join(f.checkout, "original.txt"), "utf8")).toBe("before")
        expect(h.cards).toEqual([])
      }),
    )
  })
  it("keeps the shared temp write denial and the side temp grant", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        for (const directory of ["/tmp", realpathSync("/tmp"), "/var/tmp", os.tmpdir()]) {
          expect(
            yield* h.execute("shell", { command: `echo x > ${directory}/r04-shared.txt` }).pipe(Effect.result),
          ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("own $TMPDIR") } })
          expect(
            yield* h
              .execute("write", { path: path.join(directory, "r04-shared.txt"), content: "outside" })
              .pipe(Effect.result),
          ).toMatchObject({ _tag: "Failure" })
        }
        const ownTemp = path.join(scratchDirectory(rootID), "allowed.txt")
        yield* h.execute("write", { path: ownTemp, content: "temp" })
        yield* h.execute("shell", { command: `touch ${ownTemp}` })
        yield* h.execute("shell", { command: "touch $TMPDIR/allowed.txt" })
        expect(readFileSync(ownTemp, "utf8")).toBe("temp")
        expect(
          yield* h.execute("shell", { command: `cat ${tmpParent()}/ses_other/private.txt` }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("another side's temp") } })
        expect(h.cards).toEqual([])
      }),
    )
  })
  it("normalizes relative Core permission resources before the model sees a filesystem ask", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        const event: PermissionEvaluation = {
          sessionID: rootID,
          action: "edit",
          resources: ["../../escape.txt"],
          effect: "ask",
        }
        yield* h.evaluate(event)
        expect(event).toMatchObject({ effect: "deny", message: expect.stringContaining("write only") })
        const own: PermissionEvaluation = { ...event, resources: ["own.txt"], effect: "allow" }
        yield* h.evaluate(own)
        expect(own.effect).toBe("allow")
        expect(h.cards).toEqual([])
      }),
    )
  })
  it("guards patch targets and leaves an own patch usable with a checkout-bound executor", async () => {
    using f = fixture()
    const h = harness(f, true, f.checkout)
    const patch = (target: string) => ({
      patchText: `*** Begin Patch\n*** Add File: ${target}\n+patched\n*** End Patch`,
    })
    await run(
      h,
      Effect.gen(function* () {
        expect(yield* h.execute("patch", patch(path.join(f.checkout, "escape.txt"))).pipe(Effect.result)).toMatchObject(
          { _tag: "Failure", failure: { message: expect.stringContaining("write only") } },
        )
        yield* h.execute("patch", patch("own.txt"))
        expect(readFileSync(path.join(f.side, "own.txt"), "utf8")).toBe("patched\n")
        expect(existsSync(path.join(f.checkout, "escape.txt"))).toBe(false)
        expect(h.cards).toEqual([])
      }),
    )
  })
  it("leaves Battle off shell scans and real file writes unchanged", async () => {
    using f = fixture()
    const h = harness(f, false)
    await run(
      h,
      Effect.gen(function* () {
        yield* h.execute("shell", { command: `touch ${f.checkout}/off.txt` })
        yield* h.execute("shell", { command: "echo x > /tmp/r04-off.txt" })
        yield* h.execute("write", { path: path.join(f.checkout, "off.txt"), content: "off" })
        expect(readFileSync(path.join(f.checkout, "off.txt"), "utf8")).toBe("off")
        expect(h.executions).toHaveLength(2)
        expect(h.cards).toEqual([])
      }),
    )
  })
})

describe("fb3 Git and battle-folder regressions", () => {
  const reads = [
    "log",
    "status",
    "rev-parse HEAD",
    "show HEAD",
    "diff",
    "ls-files",
    "branch --show-current",
    "remote -v",
  ]
  it.each(reads)("allows git %s with and without -C", async (command) => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        for (const prefix of ["git", `git -C ${f.checkout}`])
          yield* h.execute("shell", { command: `${prefix} ${command}` })
        expect(h.executions).toHaveLength(2)
        expect(h.cards).toEqual([])
      }),
    )
    expect(await shellPaths(`git -C ${f.checkout} ${command}`, f.side, "write")).toEqual([])
  })
  it.each([
    "add file",
    "commit",
    "checkout branch",
    "branch new",
    "branch --show-current extra",
    "remote add name url",
    "remote -v extra",
    "-c core.pager=cat log",
    "--config-env=core.pager=GIT_PAGER log",
    "--exec-path=/outside log",
    "--git-dir=/outside log",
    "--work-tree=/outside status",
    "log --output=out",
    "log --output out",
    "diff --ext-diff",
    "show --textconv",
    "status > output.txt",
  ])("treats git %s as a write outside the project", async (command) => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        const redirect = command.includes(">") ? command.replace("output.txt", `${f.checkout}/output.txt`) : command
        expect(
          yield* h.execute("shell", { command: `git -C ${f.checkout} ${redirect}` }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("write only") } })
        expect(h.executions).toEqual([])
      }),
    )
  })
  it.each(reads)("denies git -C into another side for %s", async (command) => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        for (const target of [f.other, `${tmpParent()}/ses_other`]) {
          const result = yield* h.execute("shell", { command: `git -C ${target} ${command}` }).pipe(Effect.result)
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              message: "Arena contestants cannot access other Arena worktrees or another side's temp directory.",
            },
          })
        }
        expect(h.executions).toEqual([])
      }),
    )
  })
  it("names a battle-folder write accurately without disclosing another side", () => {
    using f = fixture()
    expect(battlePathDenial(f.rules, "write", "../build.log", f.side)).toBe(
      "Arena contestants cannot write ../build.log in the battle folder. Write only in your own worktree or your own $TMPDIR.",
    )
    expect(battlePathDenial(f.rules, "write", path.join(f.other, "build.log"), f.side)).toBe(
      "Arena contestants cannot access other Arena worktrees or another side's temp directory.",
    )
    expect(battlePathDenial(f.rules, "read", f.other, f.side)).toBe(
      "Arena contestants cannot access other Arena worktrees or another side's temp directory.",
    )
    symlinkSync(f.side, path.join(f.other, "link"))
    expect(battlePathDenial(f.rules, "read", path.join(f.other, "link"), f.side)).toBe(
      "Arena contestants cannot access other Arena worktrees or another side's temp directory.",
    )
  })
  it("denies the shared shell output folder and gives contestants their own output directory", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        const shared = path.join(Global.Path.data, "shell", "old-project", "user.out")
        expect(battlePathDenial(f.rules, "read", shared, f.side)).toBe(
          "Arena contestants cannot access other Arena worktrees or another side's temp directory.",
        )
        expect(Permission.evaluate("read", shared, f.rules).effect).toBe("deny")
        const serviceRules = contestantPermissions(
          [{ permission: "*", pattern: "*", action: "allow" }],
          sandboxForSession(rootID, f.side, f.checkout),
        ).map((rule) => ({
          action: rule.permission === "external_directory_write" ? "edit" : rule.permission,
          resource: rule.pattern,
          effect: rule.action,
        }))
        expect(Permission.evaluate("read", shared, serviceRules).effect).toBe("deny")
        expect(battlePathDenial(serviceRules, "read", shared, f.side)).toBe(
          "Arena contestants cannot access other Arena worktrees or another side's temp directory.",
        )
        yield* h.execute("shell", { command: "printf side" })
        yield* h.execute("shell", { command: "printf child" }, childID)
        expect(h.executions.map((event) => event.outputDirectory)).toEqual([tmpDirectory(rootID), tmpDirectory(rootID)])
      }),
    )
    const off = harness(f, false)
    await run(
      off,
      Effect.gen(function* () {
        yield* off.execute("shell", { command: "printf off" })
        expect(off.executions.map((event) => event.outputDirectory)).toEqual([undefined])
      }),
    )
  })
})

describe("battle shell writes are the forms that write (bench 2026-11-06)", () => {
  // Commands that contestants ran in the bench, and v2 refused although they write nothing outside
  // their own worktree and temp directory.
  const safe = [
    "rm -rf -- -x",
    `curl -sSf -X POST http://127.0.0.1:22015/api/plan -H "Content-Type: application/json" -d '{"job":"Engineer","pain":["wrist","/neck"],"url":"http://127.0.0.1:1/x"}'`,
    `node --input-type=module -e "const r=await fetch('http://127.0.0.1:1/'); console.log(r.status)"`,
    `node -e "require('fs').writeFileSync(process.env.TMPDIR+'/anim.js','x')"`,
    `npm view expo@58.0.23 --json | node -e 'let s="";process.stdin.on("data",d=>s+=d)'`,
    "cd /tmp && npm view express version 2>&1 | tail -3",
    "sed -n '1,120p' /tmp/gully-test.log",
    "awk '/FAIL|Error:/{print}' /tmp/gully-test.log | head -40",
    `cd "$(pwd)" && perl -0pi -e 's/decideResult\\(first, /decideResult(/g' src/scoring.test.ts`,
    "git status --short; curl -s -o /dev/null -w 'preview %{http_code}\\n' http://turn1-a--b40be60e.localhost:6771/",
    `python3 -c "print('a/b'.split('/'))"`,
    "curl -s -o $TMPDIR/page.html https://example.com/",
    "tar -czf $TMPDIR/out.tgz src",
    // Refused as "/f is outside them" (2026-11-12): `-rf` was read as the file `f` under `/`.
    `D="$TMPDIR/neg"; rm -rf "$D"; mkdir -p "$D"; cd "$D" && printf 'a,b\\n' > signed.csv; cd /; rm -rf "$D"`,
  ]
  it.each(safe)("runs %s", async (command) => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        yield* h.execute("shell", { command })
        expect(h.executions).toHaveLength(1)
        expect(h.cards).toEqual([])
      }),
    )
  })
  const writes = (f: ReturnType<typeof fixture>) => [
    `echo x > ${f.checkout}/escape.txt`,
    `npm install --prefix ${f.checkout}/deps left-pad`,
    `curl -o ${f.checkout}/page.html https://example.com/`,
    `curl -sSo ${f.checkout}/page.html https://example.com/`,
    `wget -O ${f.checkout}/page.html https://example.com/`,
    `sed -i 's/a/b/' ${f.checkout}/file.txt`,
    `sed -i.bak -e 's/a/b/' ${f.checkout}/file.txt`,
    `perl -pi -e 's/a/b/' ${f.checkout}/file.txt`,
    `cp own.txt ${f.checkout}/copy.txt`,
    `mv ${f.checkout}/file.txt own.txt`,
    `tar -xzf own.tgz -C ${f.checkout}`,
    `tar czf ${f.checkout}/out.tgz src`,
    `dd if=/dev/zero of=${f.checkout}/zero bs=1 count=1`,
    `rm -rf ${f.checkout}/src`,
    // With a folder `own.txtq` in the side, the backup goes to the checkout's `src`.
    "patch -b -zq/../../../src own.txt",
    `find ${f.checkout} -name '*.log' -delete`,
    `bash -c 'touch ${f.checkout}/nested.txt'`,
    `gcc main.c -o ${f.checkout}/a.out`,
    // An operand after `--` that starts with `-`, from the side's worktree up to the checkout.
    "rm -rf -- --/../../../src",
    "rm -rf -- -x/../../../src",
    "sed -i 's/a/b/' -- -x/../../../file.txt",
    "perl -pi -e 's/a/b/' -- -x/../../../file.txt",
  ]
  it("still refuses each write outside the contestant's folders", async () => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        for (const command of writes(f))
          expect({
            command,
            result: yield* h.execute("shell", { command }).pipe(Effect.result),
          }).toMatchObject({
            command,
            result: { _tag: "Failure", failure: { message: expect.stringContaining("write only") } },
          })
        expect(h.executions).toEqual([])
      }),
    )
  })
  it("names the way out of a shared temp write and of a checkout write", async () => {
    using f = fixture()
    const h = harness(f)
    const own = realpathSync(path.dirname(tmpDirectory(rootID)))
    mkdirSync(tmpDirectory(rootID), { recursive: true })
    await run(
      h,
      Effect.gen(function* () {
        const shared = yield* h.execute("shell", { command: "npm test > /tmp/gully-test.log 2>&1" }).pipe(Effect.result)
        expect(shared).toMatchObject({
          _tag: "Failure",
          failure: {
            message: `Arena contestants cannot change files in ${realpathSync("/tmp")}, which both sides use while they run. They write only in their own worktree and their own $TMPDIR: use the same name under $TMPDIR (${path.join(own, path.relative(path.dirname(tmpDirectory(rootID)), scratchDirectory(rootID)))}) instead.`,
          },
        })
        const checkout = yield* h.execute("shell", { command: `touch ${f.checkout}/x.txt` }).pipe(Effect.result)
        expect(checkout).toMatchObject({
          _tag: "Failure",
          failure: {
            message: expect.stringMatching(
              new RegExp(
                `write only in their own worktree and their own \\$TMPDIR \\(.+\\)\\. ${f.checkout}/x\\.txt is outside them\\.$`,
              ),
            ),
          },
        })
        // The worktree path names the home directory, so the message leaves it out.
        expect(checkout).not.toMatchObject({ failure: { message: expect.stringContaining(`(${f.side})`) } })
        expect(h.executions).toEqual([])
      }),
    )
  })
  it("keeps a computed word a read for a reader and a write for a redirect", async () => {
    expect(await shellPaths(`grep -r foo "$(pwd)/src"`, "/side", "write")).toEqual([])
    expect(await shellPaths(`echo x > "$(mktemp)"`, "/side", "write")).toEqual([])
  })
  it("leaves the ask-before-tools scan of a normal chat as it was", async () => {
    const etc = realpathSync("/etc")
    expect(await shellPaths(`node -e "require('fs').writeFileSync('/etc/x','x')"`, "/side")).toContain(`${etc}/x`)
    expect(await shellPaths("sed -n '1p' /etc/hosts", "/side")).toContain(`${etc}/hosts`)
  })
})

describe("battle shell commands the bash grammar cannot read (production 2026-11)", () => {
  // Refused in production as "/ is outside them", although none of them writes outside the contestant's
  // folders. tree-sitter-bash cannot parse any of them.
  const runs = [
    // Valid shell: Core's scanner reads it.
    "python3 - <<'PY' 2>&1 | tail -5\nprint('ok')\nPY",
    `bsk evaluate "(() => { const b = document.querySelector('[data-direction=\\"48\\"]'); if (b) b.click(); return !!b; })()" --observation "$obs"`,
    "ls -d ./*(N)",
    // Neither scanner reads these: a heredoc the model never closed, zsh's `f() { cmd }`, and broken quoting
    // the shell itself rejects. They run, and the shell's own answer goes back to the model.
    "cat > notes.md <<'EOF'\n## Answer\n</EOF\ntail -5 notes.md",
    'run_tally() { npx tsx src/cli.ts "$@" }\nrun_tally import a.csv',
    'echo "unterminated',
    'grep -rn "\\"session\\"\\|\'/session\'\\|`/session" src',
  ]
  it.each(runs)("runs %s", async (command) => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        yield* h.execute("shell", { command })
        expect(h.executions).toHaveLength(1)
        expect(h.cards).toEqual([])
      }),
    )
  })
  it("still refuses what such a command writes outside the contestant's folders", async () => {
    using f = fixture()
    const h = harness(f)
    const leak = `echo leak > ${f.checkout}/LEAK.txt`
    const refused = [
      // The shell runs what comes before a part neither scanner reads: zsh wrote LEAK.txt and only then failed on
      // `*(N` with "bad pattern", and Git Bash does the same before a broken quote.
      [`${leak}\nls ./*(N`, "write only"],
      [`${leak}; ls ./*(N`, "write only"],
      [`${leak}\necho "broken`, "write only"],
      [`run_tally() { npx tsx src/cli.ts "$@" }\nrun_tally import a.csv\n${leak}`, "write only"],
      [`cp a.txt ${f.checkout}/a.txt\ncat > notes.md <<'EOF'\n## Answer\n</EOF`, "write only"],
      [`bash -c '${leak}\nls ./*(N'`, "write only"],
      [`python3 - <<'PY' > ${f.checkout}/x.txt 2>&1 | tail -5\nprint(1)\nPY`, "write only"],
      [`python3 - <<'PY' 2>&1 | tee ${f.checkout}/log.txt\nprint(1)\nPY`, "write only"],
      [`cd ${f.checkout} && python3 - <<'PY' 2>&1 | tail -1 > out.txt\nprint(1)\nPY`, "write only"],
      [`ls -d ./*(N) > ${f.checkout}/list.txt`, "write only"],
      ["python3 - <<'PY' > /tmp/battle-heredoc.txt 2>&1 | tail -5\nprint(1)\nPY", "both sides use"],
      [
        `python3 - <<'PY' 2>&1 | tail -5\nprint(1)\nPY\ncat ${f.other}/secret.txt`,
        "cannot access other Arena worktrees",
      ],
    ]
    await run(
      h,
      Effect.gen(function* () {
        for (const [command, reason] of refused)
          expect({
            command,
            result: yield* h.execute("shell", { command }).pipe(Effect.result),
          }).toMatchObject({
            command,
            result: { _tag: "Failure", failure: { message: expect.stringContaining(reason) } },
          })
        expect(h.executions).toEqual([])
      }),
    )
  })
  it("reads zsh syntax in zsh, the shell a Mac runs it in", async () => {
    expect(await shellPaths("ls -d ./*(N) > /outside/x", "/side", "write", "zsh")).toEqual(["/outside/x"])
    expect(await shellPaths("ls -d ./*(N)", "/side", "write", "zsh")).toEqual([])
  })
  it("reads a write before a broken quote in bash too, the shell Git Bash runs it in", async () => {
    expect(await shellPaths('echo leak > /outside/LEAK.txt\necho "broken', "/side", "write", "bash")).toEqual([
      "/outside/LEAK.txt",
    ])
  })
})

describe("$TMPDIR in a battle file tool's path (production 2026-11)", () => {
  // Arena's refusals send a side to `$TMPDIR`, and a winner's history names its temp files that way, so models
  // pass `$TMPDIR/x` to file tools as well. Read literally, it named a `$TMPDIR` folder in the worktree: a read
  // missed the file the shell had written, and a write went into the side's result.
  it.each(["$TMPDIR/note.txt", "${TMPDIR}/note.txt", "$TMP/note.txt", "$TEMP/note.txt"])(
    "writes %s in the side's temp directory, the shell's $TMPDIR",
    async (file) => {
      using f = fixture()
      const h = harness(f)
      const tmp = scratchDirectory(rootID)
      mkdirSync(tmp, { recursive: true })
      try {
        await run(
          h,
          Effect.gen(function* () {
            yield* h.execute("write", { path: file, content: "hello" })
          }),
        )
        expect(readFileSync(path.join(tmp, "note.txt"), "utf8")).toBe("hello")
        expect(existsSync(path.join(f.side, file.split("/")[0]))).toBe(false)
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    },
  )
  it("points reads, searches, patches and a shell's working directory there too", async () => {
    using f = fixture()
    const tmp = scratchDirectory(rootID)
    const input = (tool: string, args: Record<string, unknown>) =>
      Effect.runPromise(battleToolInput({ tool, args, directory: f.side, rules: f.rules, tmp }))
    expect(await input("read", { path: "$TMPDIR/shot.png" })).toEqual({ path: path.join(tmp, "shot.png") })
    expect(await input("edit", { path: "$TMPDIR/a.js", oldString: "a", newString: "b" })).toEqual({
      path: path.join(tmp, "a.js"),
      oldString: "a",
      newString: "b",
    })
    expect(await input("glob", { path: "$TMPDIR", pattern: "*.png" })).toEqual({ path: tmp, pattern: "*.png" })
    expect(await input("grep", { path: "${TMPDIR}/logs", pattern: "error" })).toEqual({
      path: path.join(tmp, "logs"),
      pattern: "error",
    })
    expect(
      await input("patch", { patchText: "*** Begin Patch\n*** Add File: $TMPDIR/p.txt\n+x\n*** End Patch" }),
    ).toEqual({ patchText: `*** Begin Patch\n*** Add File: ${path.join(tmp, "p.txt")}\n+x\n*** End Patch` })
    expect(await input("shell", { command: "ls", workdir: "$TMPDIR" })).toEqual({
      command: "ls",
      workdir: resolveExistingPrefix(tmp),
    })
  })
  it("leaves $TMPDIR inside a path, and other variables, as written", async () => {
    using f = fixture()
    const input = (tool: string, args: Record<string, unknown>) =>
      Effect.runPromise(battleToolInput({ tool, args, directory: f.side, rules: f.rules, tmp: scratchDirectory(rootID) }))
    expect(await input("read", { path: "docs/$TMPDIR-notes.md" })).toEqual({ path: `${f.side}/docs/$TMPDIR-notes.md` })
    expect(await input("read", { path: "$TMPDIRS/x" })).toEqual({ path: `${f.side}/$TMPDIRS/x` })
    expect(await input("read", { path: "$PWD/x" })).toEqual({ path: `${f.side}/$PWD/x` })
  })
})

it("winner promotion retargets a native background-shell file before its temp is released", async () => {
  const file = path.join(tmpDirectory("ses_abc123"), "sh_example.out")
  const part = {
    type: "tool",
    name: "shell",
    state: {
      status: "completed",
      content: [{ type: "text", text: `Background command started. Output file: ${file}` }],
      metadata: { file },
    },
  }
  const promoted = await canonicalizeTranscriptPaths(
    part,
    { worktrees: ["/repo/.agent-duel/a"], canonical: "/repo", temp: tmpParent() },
    "assistant",
  )
  expect(promoted.state.content).toEqual([
    { type: "text", text: "Background command started. Output file: $TMPDIR/sh_example.out" },
  ])
  expect(promoted.state.metadata.file).toBe("$TMPDIR/sh_example.out")
})

it("declines pull request creation tools while allowing read-only forge requests", async () => {
  using f = fixture()
  const input = (tool: string, args: object) =>
    Effect.runPromise(
      battleToolInput({
        tool,
        args,
        directory: f.side,
        rules: f.rules,
        tmp: scratchDirectory(rootID),
      }),
    )
  for (const name of ["github_push_files", "github_create_branch", "github_create_or_update_file", "github_delete_file"]) {
    await expect(input(name, {})).rejects.toThrow("Remote writes are disabled")
  }
  await expect(input("github_create_pull_request", {})).rejects.toThrow(/Pull request creation is disabled.*Do not retry this request/)
  await expect(
    input("shell", { command: "curl -X POST https://api.github.com/repos/example/notes/pulls" }),
  ).rejects.toThrow("Pull request creation is disabled")
  const request = { command: "curl https://api.github.com/repos/example/notes/pulls" }
  expect(await input("shell", request)).toMatchObject(request)
})

// Core reads a command's output from its file once the command ends, and a winner's push is offered from its
// receipts. Both were in `$TMPDIR` itself, so a side that emptied it saw no output and its push was never offered.
it.each(["what is in it", "the folder itself"])(
  "keeps command output and push receipts when a side deletes its $TMPDIR (%s)",
  async (form) => {
    using f = fixture()
    const h = harness(f)
    try {
      await run(
        h,
        Effect.gen(function* () {
          yield* h.execute("shell", { command: "npm test && git push origin HEAD" })
          const { env, outputDirectory } = h.executions[0]
          const tmp = env.TMPDIR!
          const kept = [
            path.join(outputDirectory!, "sh_example.out"),
            env.ARENA_PUSH_RECEIPT!,
            `${env.ARENA_PUSH_RECEIPT}.pr`,
          ]
          for (const file of [...kept, path.join(tmp, "scratch.txt")]) writeFileSync(file, "written")
          for (const target of form === "the folder itself" ? [tmp] : readdirSync(tmp).map((name) => path.join(tmp, name)))
            rmSync(target, { recursive: true })
          expect(existsSync(path.join(tmp, "scratch.txt"))).toBe(false)
          expect(kept.filter((file) => existsSync(file))).toEqual(kept)
          // The next command finds the folder again.
          yield* h.execute("shell", { command: "mktemp" })
          expect(existsSync(tmp)).toBe(true)
        }),
      )
    } finally {
      rmSync(tmpDirectory(rootID), { recursive: true, force: true })
    }
  },
)

describe("the temp folder a battle's system text names", () => {
  // As Core writes it (`preferTemporary`); v2-shell-environment.test.ts runs Core's own text through the plugin.
  const shared = Global.Path.tmp
  const advice = (folder: string) =>
    `Prefer ${folder} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`
  // Before OpenCode v2.6.7 the advice was a line of the environment block, which a chat from then still carries.
  const environment = (folder: string) => `<env>\n  Platform: darwin\n  ${advice(folder)}\n</env>`
  const project = "Instructions from: AGENTS.md\nPrefer ./scratch over generic system temporary directories."
  const request = (sessionID: Session.ID) => ({
    sessionID,
    model: { providerID: "arena", id: "contestant" },
    options: {},
    system: [advice(shared), project].map((text) => ({ type: "text", text })),
    // The project's instructions and the user's own words are never rewritten.
    messages: [Message.system(environment(shared)), Message.user(advice(shared))],
  })
  const texts = (event: ReturnType<typeof request>) => [
    ...event.system.flatMap(({ text }) => (text.includes("Prefer ") ? [text] : [])),
    ...event.messages.flatMap((message) => message.content.map((part) => (part.type === "text" ? part.text : ""))),
  ]

  it.each([rootID, grandchildID])("is the side's own for %s in every kind of request", async (id) => {
    using f = fixture()
    const h = harness(f)
    await run(
      h,
      Effect.gen(function* () {
        for (const name of ["context", "compaction", "generate"] as const) {
          const event = request(id)
          yield* h.prepare(name, event)
          const own = scratchDirectory(rootID)
          expect(texts(event)).toEqual([advice(own), project, environment(own), advice(shared)])
        }
      }),
    )
  })
  it("stays as Core wrote it with Battle off", async () => {
    using f = fixture()
    const h = harness(f, false)
    await run(
      h,
      Effect.gen(function* () {
        const event = request(rootID)
        yield* h.prepare("context", event)
        expect(texts(event)).toEqual([advice(shared), project, environment(shared), advice(shared)])
      }),
    )
  })
  it("exists before the side's first command", async () => {
    using f = fixture()
    const h = harness(f)
    const own = scratchDirectory(rootID)
    rmSync(own, { recursive: true, force: true })
    await run(
      h,
      Effect.gen(function* () {
        yield* h.execute("write", { path: "first.txt", content: "first" })
        expect(existsSync(own)).toBe(true)
      }),
    )
  })
})
