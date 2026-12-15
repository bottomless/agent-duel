import path from "path"
import { existsSync } from "fs"
import fs from "fs/promises"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import type { Options } from "@opencode/core/config"
import { ConfigDiscovery } from "@opencode/core/config/discovery"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

function inFixture(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function discoverWith(
  root: string,
  directory: string,
  projectDirectory = directory,
  wrapFs?: (base: FSUtil.Interface) => Partial<FSUtil.Interface>,
  imported?: string,
  options?: Pick<Options, "userConfig" | "slots">,
) {
  const globalDir = path.join(root, "global")
  const fsLayer = wrapFs
    ? Layer.effect(
        FSUtil.Service,
        Effect.map(FSUtil.Service, (base) => FSUtil.Service.of({ ...base, ...wrapFs(base) })),
      ).pipe(Layer.provide(AppNodeBuilder.build(FSUtil.node)))
    : AppNodeBuilder.build(FSUtil.node)

  return ConfigDiscovery.discover({ system: false, imported, ...options }).pipe(
    Effect.provide(
      Layer.mergeAll(
        fsLayer,
        Global.layerWith({ config: globalDir, home: path.join(globalDir, "home") }),
        Layer.succeed(
          Location.Service,
          Location.Service.of(
            location(
              { directory: AbsolutePath.make(directory) },
              { projectDirectory: AbsolutePath.make(projectDirectory) },
            ),
          ),
        ),
      ),
    ),
  )
}

describe("ConfigDiscovery.discover", () => {
  it.live("finds the checkout's imported plugins from a battle slot inside it", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const imported = path.join(root, "agent-plugins")
          const checkout = path.join(root, "repo")
          const slot = path.join(checkout, ".agent-duel", "worktrees", "0123456789abcdef", "generation-1-a")
          const projectImport = ConfigDiscovery.importedProjectDirectory(imported, checkout)
          yield* Effect.promise(async () => {
            await fs.mkdir(slot, { recursive: true })
            await fs.mkdir(path.join(imported, "global"), { recursive: true })
            await fs.mkdir(projectImport, { recursive: true })
          })

          const sources = yield* discoverWith(root, slot, slot, undefined, imported)

          expect(sources.imported?.global).toEqual({
            path: AbsolutePath.make(path.join(imported, "global")),
            present: true,
          })
          expect(sources.imported?.project.filter((entry) => entry.present)).toEqual([
            { path: projectImport, present: true },
          ])
          expect(sources.imported?.project.at(-1)).toEqual({
            path: ConfigDiscovery.importedProjectDirectory(imported, slot),
            present: false,
          })
        }),
      ),
    ),
  )

  // Agent Duel vendor patch: the walk ends at the project root, and a battle slot walks its checkout.
  it.live("walks no further than the project root", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const outer = path.join(root, "home")
          const repo = path.join(outer, "repo")
          const nested = path.join(repo, "packages", "app")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(outer, ".opencode"), { recursive: true })
            await fs.writeFile(path.join(outer, "opencode.json"), "{}")
            await fs.mkdir(path.join(repo, ".opencode"), { recursive: true })
            await fs.mkdir(nested, { recursive: true })
          })

          const sources = yield* discoverWith(root, nested, repo)

          expect(sources.direct).toContain(AbsolutePath.make(path.join(repo, "opencode.json")))
          expect(sources.direct).not.toContain(AbsolutePath.make(path.join(outer, "opencode.json")))
          expect(sources.project).toContainEqual({
            path: AbsolutePath.make(path.join(repo, ".opencode")),
            present: true,
          })
          expect(sources.project.map((entry) => entry.path)).not.toContain(
            AbsolutePath.make(path.join(outer, ".opencode")),
          )
        }),
      ),
    ),
  )

  it.live("loads a battle slot's checkout config instead of the slot's own", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const checkout = path.join(root, "repo")
          const state = path.join(checkout, ".agent-duel")
          const pool = path.join(state, "worktrees", "0123456789abcdef")
          const slot = path.join(pool, "generation-1-a")
          const newWorktree = path.join(state, "worktrees", "feature")
          yield* Effect.promise(async () => {
            for (const directory of [checkout, state, pool, slot, newWorktree]) {
              await fs.mkdir(path.join(directory, ".opencode", "plugin"), { recursive: true })
              await fs.writeFile(path.join(directory, "opencode.json"), "{}")
            }
            await fs.mkdir(path.join(slot, "packages", "app"), { recursive: true })
            await fs.mkdir(path.join(checkout, "packages", "app"), { recursive: true })
          })
          const slots = String.raw`\.agent-duel/worktrees/[0-9a-f]{16}/(?:generation-[1-9][0-9]*-[ab]|spare-[0-9a-f]{8})`
          const configs = (sources: ConfigDiscovery.Sources) => [
            ...sources.direct.filter((item) => existsSync(item)),
            ...sources.project.filter((entry) => entry.present).map((entry) => entry.path),
          ]

          expect(configs(yield* discoverWith(root, slot, slot, undefined, undefined, { slots }))).toEqual([
            AbsolutePath.make(path.join(checkout, "opencode.json")),
            AbsolutePath.make(path.join(checkout, ".opencode")),
          ])
          // A directory inside the slot maps onto the same directory in the checkout.
          const inner = yield* discoverWith(root, path.join(slot, "packages", "app"), slot, undefined, undefined, {
            slots,
          })
          expect(inner.project.map((entry) => entry.path)).toContain(
            AbsolutePath.make(path.join(checkout, "packages", "app", ".opencode")),
          )
          expect(configs(inner)).toEqual([
            AbsolutePath.make(path.join(checkout, "opencode.json")),
            AbsolutePath.make(path.join(checkout, ".opencode")),
          ])
          // A Battle off New worktree is not a slot: it loads its own config, as a checkout does.
          expect(configs(yield* discoverWith(root, newWorktree, newWorktree, undefined, undefined, { slots }))).toEqual(
            [
              AbsolutePath.make(path.join(newWorktree, "opencode.json")),
              AbsolutePath.make(path.join(newWorktree, ".opencode")),
            ],
          )
        }),
      ),
    ),
  )

  it.live("skips the user's own, system and MDM config without dropping imports or personal roots", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const imported = path.join(root, "agent-plugins")
          const project = path.join(root, "repo")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(root, "global"), { recursive: true })
            await fs.writeFile(path.join(root, "global", "opencode.json"), "{}")
            await fs.mkdir(path.join(imported, "global"), { recursive: true })
            await fs.mkdir(project, { recursive: true })
          })

          const included = yield* discoverWith(root, project, project, undefined, imported)
          expect(included.global).toBe(AbsolutePath.make(path.join(root, "global")))

          const sources = yield* discoverWith(root, project, project, undefined, imported, { userConfig: false })
          expect(sources.global).toBeUndefined()
          expect(sources.system).toBeUndefined()
          expect(sources.preferences).toBeUndefined()
          expect(sources.imported?.global).toEqual({
            path: AbsolutePath.make(path.join(imported, "global")),
            present: true,
          })
          expect(sources.claudeGlobal).toBe(AbsolutePath.make(path.join(root, "global", "home", ".claude")))
          expect(sources.agentsGlobal).toBe(AbsolutePath.make(path.join(root, "global", "home", ".agents")))
        }),
      ),
    ),
  )

  it.live("has no imported sources unless the engine is given an imported root", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const project = path.join(root, "repo")
          yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))

          const sources = yield* discoverWith(root, project)

          expect(sources.imported).toBeUndefined()
        }),
      ),
    ),
  )

  it.live("skips resolve and stat calls for absent ancestor candidates while keeping watch paths", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const ancestor = path.join(root, "ws", "org", "repo")
          const nested = path.join(ancestor, "packages", "feature")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(ancestor, ".opencode"), { recursive: true })
            await fs.mkdir(nested, { recursive: true })
            await fs.writeFile(path.join(nested, "opencode.json"), "{}")
          })

          const resolved: string[] = []
          const dirChecks: string[] = []
          const sources = yield* discoverWith(root, nested, ancestor, (base) => ({
            resolve: (input) => {
              resolved.push(input)
              return base.resolve(input)
            },
            isDir: (input) => {
              dirChecks.push(input)
              return base.isDir(input)
            },
          }))

          const ws = path.join(root, "ws")
          const fixtureResolved = resolved.filter((item) => inFixture(ws, item))
          expect(fixtureResolved).not.toContain(path.join(nested, "opencode.jsonc"))
          expect(fixtureResolved).not.toContain(path.join(nested, ".opencode"))
          expect(fixtureResolved).not.toContain(path.join(ancestor, "opencode.json"))
          expect(fixtureResolved).toContain(path.join(nested, "opencode.json"))
          expect(fixtureResolved).toContain(path.join(ancestor, ".opencode"))

          expect(dirChecks.filter((item) => inFixture(ws, item))).toEqual([path.join(ancestor, ".opencode")])

          const wsDirect = sources.direct.filter((item) => inFixture(ws, item))
          expect(wsDirect).toContain(AbsolutePath.make(path.join(nested, "opencode.jsonc")))
          expect(wsDirect).toContain(AbsolutePath.make(path.join(nested, "opencode.json")))
          const wsProject = sources.project.filter((entry) => inFixture(ws, entry.path))
          expect(wsProject).toContainEqual({ path: AbsolutePath.make(path.join(ancestor, ".opencode")), present: true })
          expect(wsProject).toContainEqual({ path: AbsolutePath.make(path.join(nested, ".opencode")), present: false })
        }),
      ),
    ),
  )

  it.live("falls back to direct candidate probes when listing an ancestor directory is denied", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const guarded = path.join(root, "guarded")
          const project = path.join(guarded, "project")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(guarded, ".opencode"), { recursive: true })
            await fs.mkdir(project, { recursive: true })
          })

          const sources = yield* discoverWith(root, project, guarded, (base) => ({
            readDirectory: (target, options) =>
              target === guarded
                ? base.readDirectory(path.join(target, "unreadable-missing"), options)
                : base.readDirectory(target, options),
          }))
          expect(sources.project).toContainEqual({
            path: AbsolutePath.make(path.join(guarded, ".opencode")),
            present: true,
          })
        }),
      ),
    ),
  )

  it.live("probes candidates when readDirectory reports a differently cased entry", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = yield* Effect.promise(() => fs.realpath(tmp.path))
          const project = path.join(root, "cased")
          yield* Effect.promise(() => fs.mkdir(path.join(project, ".opencode"), { recursive: true }))

          const sources = yield* discoverWith(root, project, project, (base) => ({
            readDirectory: (target, options) =>
              target === project ? Effect.succeed([".OPENCODE"]) : base.readDirectory(target, options),
          }))
          expect(sources.project).toContainEqual({
            path: AbsolutePath.make(path.join(project, ".opencode")),
            present: true,
          })
        }),
      ),
    ),
  )
})
