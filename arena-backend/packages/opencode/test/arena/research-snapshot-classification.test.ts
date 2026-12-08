import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, cp, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { connectLocalStore } from "../../src/arena/local-store"
import {
  buildInventory,
  checkpointPath,
  ClassificationDeferred,
  CLASSIFICATION_RECORD_NAME,
  CLASSIFIER_MODEL,
  decide,
  inventoryDigest,
  type Inventory,
  type LocalInventory,
} from "../../src/arena/research-snapshot/classification"
import { restoreCommandValid } from "../../src/arena/research-snapshot/restore-validation"
import { exportTreeArchive } from "../../src/arena/research-snapshot/archive"
import { SnapshotCollector } from "../../src/arena/research-snapshot/collector"
import { exportInputsArchive, FROZEN_RECORD_NAME, inputsSource, INPUTS_META_NAME, type InputsClassifier } from "../../src/arena/research-snapshot/inputs-archive"
import { SnapshotInputs, type FreezeEntry } from "../../src/arena/research-snapshot/inputs"
import { baseJobID, inputsJobID } from "../../src/arena/research-snapshot/jobs"
import type { EffectiveLimits } from "../../src/arena/research-snapshot/policy"
import { SnapshotTransfer, SnapshotTransferError } from "../../src/arena/research-snapshot/transfer"
import { tmpdir } from "../../../core/test/fixture/tmpdir"

const limits: EffectiveLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxFiles: 10_000,
  maxPatchBytes: 16 * 1024 * 1024,
  deniedPaths: [],
}

// An isolated Git: no system or global configuration can change what these fixtures contain.
function git(cwd: string, args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@localhost",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@localhost",
    },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")

interface TarEntry {
  path: string
  type: string
  link?: string
  mode?: string
  data: Buffer
}

/** A minimal pax reader written for this test, independent of the exporter. */
function readTar(file: Buffer) {
  const archive = zstdDecompressSync(file)
  const entries: TarEntry[] = []
  let offset = 0
  let pax = new Map<string, Buffer>()
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512)
    if (block.every((byte) => byte === 0)) break
    const size = Number.parseInt(block.subarray(124, 136).toString("latin1").replace(/\0.*$/, ""), 8)
    const type = String.fromCharCode(block[156]!)
    const data = archive.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === "x") {
      pax = new Map()
      let cursor = 0
      while (cursor < data.length) {
        const space = data.indexOf(0x20, cursor)
        const length = Number(data.subarray(cursor, space).toString("latin1"))
        const record = data.subarray(space + 1, cursor + length - 1)
        const equals = record.indexOf(0x3d)
        pax.set(record.subarray(0, equals).toString("latin1"), Buffer.from(record.subarray(equals + 1)))
        cursor += length
      }
      continue
    }
    const name = block.subarray(0, 100)
    entries.push({
      path: (pax.get("path") ?? name.subarray(0, name.indexOf(0) < 0 ? 100 : name.indexOf(0))).toString("utf8"),
      type,
      link: pax.get("linkpath")?.toString("utf8"),
      mode: pax.get("AGENTDUEL.mode")?.toString("latin1"),
      data: Buffer.from(data),
    })
    pax = new Map()
  }
  return entries
}

/** Every archived ignored entry as one comparable line: kind, mode, path and the bytes' digest. */
function ignoredLines(entries: TarEntry[]) {
  return entries
    .filter((item) => item.path.startsWith("ignored/"))
    .map((item) => `${item.type} ${item.mode} ${item.path} ${item.type === "2" ? item.link : sha256(item.data)}`)
}

/** Every file, link and directory under `root`, with modes, modification times and content digests. */
async function listing(root: string, skip: readonly string[] = []) {
  const lines: string[] = []
  const walk = async (directory: string) => {
    for (const name of (await readdir(directory)).sort()) {
      if (skip.includes(name)) continue
      const file = path.join(directory, name)
      const info = await lstat(file)
      const relative = path.relative(root, file)
      if (info.isSymbolicLink()) lines.push(`l ${relative} ${await readlink(file)}`)
      else if (info.isDirectory()) {
        lines.push(`d ${relative} ${info.mode & 0o777}`)
        await walk(file)
      } else lines.push(`f ${relative} ${info.mode & 0o777} ${info.mtimeMs} ${sha256(await readFile(file))}`)
    }
  }
  await walk(root)
  return lines
}

const entry = (relativePath: string, type: FreezeEntry["type"]): FreezeEntry => ({ relativePath, type, state: "copied" })

// A plain copy, so the fixtures do not depend on the filesystem's copy-on-write support.
const copyClone = async (source: string, target: string) => {
  await cp(source, target, { recursive: true, verbatimSymlinks: true })
  return "test-copy"
}

async function write(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

const STAGED_ENTRIES = [
  entry("node_modules", "directory"),
  entry("services/api/.venv", "directory"),
  entry("dist", "directory"),
  entry("local-data", "directory"),
  entry("mixed", "directory"),
  entry("generated", "directory"),
  entry("local.db", "file"),
]

/**
 * A project with a nested Python service, and a staged contestant worktree holding its tracked
 * files plus the ignored roots a real checkout would have.
 */
async function project(options: { readonly markers?: boolean } = {}) {
  const dir = await tmpdir()
  const root = path.join(dir.path, "project")
  const staged = path.join(dir.path, "worktree-a")
  const directory = path.join(dir.path, "snapshots")
  if (options.markers !== false) {
    await write(path.join(root, "package.json"), '{"name":"fixture","scripts":{"build":"vite build --outDir dist"}}\n')
    await write(path.join(root, "package-lock.json"), '{"lockfileVersion":3}\n')
    await write(path.join(root, "services/api/requirements.txt"), "example==1.0.0\n")
  }
  await write(path.join(root, "src/index.js"), "console.log(1)\n")
  await write(path.join(root, "services/api/app.py"), "print(1)\n")
  // A file committed under a name the project otherwise ignores.
  await write(path.join(root, "generated/schema.sql"), "create table t (id int);\n")
  await write(path.join(root, ".gitignore"), "node_modules\n.venv\ndist\nlocal-data\nmixed\ngenerated/*.js\nlocal.db\n")
  await write(path.join(root, "services/api/.gitignore"), "# service dependencies\n.venv/\n")
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "first"])
  const head = git(root, ["rev-parse", "HEAD"])
  const baseTree = git(root, ["rev-parse", "HEAD^{tree}"])
  await cp(root, staged, { recursive: true, filter: (source) => path.basename(source) !== ".git" })
  git(dir.path, ["clone", "-q", "--bare", root, `${staged}.git`])
  await write(path.join(staged, "node_modules/left-pad/index.js"), "module.exports = 1\n")
  await write(path.join(staged, "node_modules/left-pad/package.json"), '{"name":"left-pad"}\n')
  await chmod(path.join(staged, "node_modules/left-pad/index.js"), 0o755)
  await symlink("left-pad/index.js", path.join(staged, "node_modules/entry"))
  await write(path.join(staged, "services/api/.venv/lib/site.py"), "import sys\n")
  await write(path.join(staged, "dist/bundle.js"), "bundle()\n")
  await write(path.join(staged, "local-data/customers.csv"), "id,name\n1,Ada\n")
  await write(path.join(staged, "mixed/data.txt"), "mine\n")
  await write(path.join(staged, "mixed/.git/HEAD"), "ref: refs/heads/main\n")
  await write(path.join(staged, "generated/out.js"), "out()\n")
  await write(path.join(staged, "local.db"), "db\n")
  return { dir, root, staged, directory, head, baseTree }
}

type Project = Awaited<ReturnType<typeof project>>

async function freeze(fixture: Project, turnID = "turn-1", entries: readonly FreezeEntry[] = STAGED_ENTRIES) {
  const inputs = new SnapshotInputs({
    directory: fixture.directory,
    jobs: { repositoryOf: () => ({ root: fixture.root }), admitFrozen: () => true },
    clone: copyClone,
  })
  expect(await inputs.freeze({ turnID, stagedRoot: fixture.staged, head: fixture.head, entries })).toBe("frozen")
  await inputs.flush()
  return inputsSource(fixture.directory, turnID)
}

type Answer = { readonly decision: "omit" | "keep"; readonly category?: string; readonly script?: string; readonly evidence?: readonly string[] }

/** What a control plane answers once the model decided, with marker paths turned into the inventory's IDs. */
function classified(byPath: Record<string, Answer>) {
  return (inventory: Inventory) => ({
    status: "classified",
    model: CLASSIFIER_MODEL,
    inventoryDigest: inventoryDigest(inventory),
    cached: false,
    decisions: inventory.candidates.map((candidate) => {
      const answer = byPath[candidate.path] ?? { decision: "keep" as const, category: "unknown" }
      return {
        id: candidate.id,
        decision: answer.decision,
        category: answer.category ?? "unknown",
        script: answer.script,
        evidence: (answer.evidence ?? []).map((marker) => inventory.markers.find((known) => known.path === marker)?.id ?? "m999"),
      }
    }),
  })
}

function inspectThen(answer: (inventory: Inventory) => unknown) {
  return (inventory: Inventory) => inventory.rounds?.length ? answer(inventory) : {
    status:"inspect", model:CLASSIFIER_MODEL, inventoryDigest:inventoryDigest(inventory),
    queries:["package-lock.json","package.json","services/api/requirements.txt"].map(path=>({op:"read",path})),
  }
}

const NAMED: Record<string, Answer> = {
  node_modules: { decision: "omit", category: "dependencies", script:"npm ci", evidence: ["package-lock.json","package.json"] },
  "services/api/.venv": { decision: "omit", category: "virtual_environment", script:"cd services/api && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt", evidence: ["services/api/requirements.txt"] },
  dist: { decision: "omit", category: "build_output", script:"npm run build", evidence: ["package-lock.json","package.json"] },
  "local-data": { decision: "keep", category: "unknown" },
}

/** A control plane that answers `classify` through the real transfer client. */
function controlPlane(fixture: Project, answer: (inventory: Inventory) => unknown) {
  const requests: Record<string, unknown>[] = []
  const transfer = new SnapshotTransfer({
    url: "https://control.test",
    token: "token",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      requests.push(body)
      const result = await answer(body.inventory as Inventory)
      return result instanceof Response ? result : Response.json(result)
    },
  })
  const classifier: InputsClassifier = {
    repository: { root: fixture.root },
    request: (inventory) =>
      transfer.classify({ sourceID: "0c9d3f5e-4b1a-4c55-8f0e-6a7b8c9d0e1f", turnID: "turn-1", chatID: "chat-1", projectID: "project-1", inventory }),
  }
  return { requests, classifier }
}

async function packaged(fixture: Project, source: string, name: string, classifier?: InputsClassifier, deniedPaths: readonly string[] = []) {
  const staged = await exportInputsArchive({
    source,
    baseTree: fixture.baseTree,
    limits: { ...limits, deniedPaths },
    destination: path.join(fixture.dir.path, `${name}.tar.zst`),
    engine: {},
    classifier,
  })
  const entries = readTar(await readFile(staged.path))
  const meta = JSON.parse(entries.find((item) => item.path === INPUTS_META_NAME)!.data.toString())
  return { staged, entries, meta, lines: ignoredLines(entries) }
}

describe("staged inputs classification", () => {
  test("leaves out only the roots the classifier names, across a nested project, and records what and why", async () => {
    const fixture = await project()
    const source = await freeze(fixture)
    const before = { project: await listing(fixture.root, [".git"]), staged: await listing(fixture.staged), frozen: await listing(source) }
    const baseline = await packaged(fixture, source, "baseline")
    const plane = controlPlane(fixture, inspectThen(classified(NAMED)))
    const result = await packaged(fixture, source, "classified", plane.classifier)

    expect(plane.requests).toHaveLength(2)
    const initial = plane.requests[0]!.inventory as Inventory
    expect(initial.candidates.map(c=>c.path)).toEqual(["dist","local-data","node_modules","services/api/.venv"])
    expect(initial.markers).toEqual([])
    expect(initial.rounds).toBeUndefined()
    const inspected = plane.requests[1]!.inventory as Inventory
    expect(inspected.rounds![0]![1]!.result).toContain("vite build")
    const sent = JSON.stringify(plane.requests[0])
    for (const absent of [fixture.dir.path, "left-pad", "customers", "site.py", "bundle.js", "lockfileVersion", "local.db", "mixed", "generated"]) {
      expect(sent).not.toContain(absent)
    }

    // The archive: the three named roots are gone, and everything else is byte for byte the baseline.
    const gone = ["ignored/node_modules", "ignored/services/api/.venv", "ignored/dist"]
    const under = (line: string) => gone.some((root) => line.includes(` ${root} `) || line.includes(` ${root}/`))
    expect(result.lines.some(under)).toBe(false)
    expect(result.lines).toEqual(baseline.lines.filter((line) => !under(line)))
    expect(baseline.lines.filter(under).length).toBeGreaterThan(0)
    const kept = result.entries.map((item) => item.path)
    expect(kept).toContain("ignored/local-data/customers.csv")
    expect(kept).toContain("ignored/local.db")
    expect(kept).toContain("ignored/mixed/data.txt")
    expect(kept).toContain("ignored/generated/out.js")

    // The record in the downloadable archive: what was left out, why, and what cannot be assumed.
    const classification = result.meta.classification
    expect(classification).toMatchObject({ status: "classified", model: "deepseek/deepseek-v4.1-flash-1017", offered: 4, omittedRoots: 3 })
    expect(classification.protected).toEqual([
      { path: "generated", reason: "tracked_content" },
      { path: "mixed", reason: "nested_repository" },
    ])
    expect(classification.kept).toEqual([{ path: "local-data", reason: "classifier_keep" }])
    const omitted = Object.fromEntries(classification.omitted.map((item: { path: string }) => [item.path, item]))
    expect(Object.keys(omitted).sort()).toEqual(["dist", "node_modules", "services/api/.venv"])
    expect(omitted.node_modules).toMatchObject({
      category: "dependencies",
      entries: 5,
      files: 2,
      directories: 2,
      symlinks: 1,
      bytes: Buffer.byteLength("module.exports = 1\n") + Buffer.byteLength('{"name":"left-pad"}\n'),
      restoration: {
        verified: false,
        exactReproduction: "not_verified",
        script: "npm ci", inputs: [{ path: "package-lock.json", kind: "lockfile", source: "base_tree" },{path:"package.json",kind:"manifest",source:"base_tree"}],
      },
    })
    expect(classification.recipeVersion).toBe(3)
    expect(omitted["services/api/.venv"].restoration).toMatchObject({
      verified: false,
      exactReproduction: "not_verified",
      inputs: [{ path: "services/api/requirements.txt", kind: "manifest", source: "base_tree" }],
    })
    // The only child is dist/bundle.js. This encodes the shared v3 wire contract independently.
    expect(omitted.dist.restoration.treeSha256).toBe(sha256(Buffer.concat([
      Buffer.from("f\0bundle.js\0"),Buffer.from(sha256(Buffer.from("bundle()\n"))+"\n"),
    ])))
    expect(omitted.node_modules.restoration.limitations.join(" ")).toContain("nothing was regenerated")
    const reasons = Object.fromEntries(result.meta.omitted.map((item: { path: string; reason: string }) => [item.path, item.reason]))
    expect(reasons).toMatchObject({ node_modules: "regenerable_by_classifier", dist: "regenerable_by_classifier", "mixed/.git": "git_admin" })
    expect(result.meta.omittedByReason.regenerable_by_classifier).toBe(3)
    expect(result.staged.diagnostics.classification).toMatchObject({ status: "classified", omittedRoots: 3, omittedFiles: 5 })
    expect(JSON.stringify(result.meta)).not.toContain(fixture.dir.path)
    expect(result.staged.diagnostics.totalBytes).toBeLessThan(baseline.staged.diagnostics.totalBytes)
    expect(result.staged.diagnostics.entries).toBe(baseline.staged.diagnostics.entries - 10)

    // A storage decision only: the checkout, the contestant's worktree and the frozen copy are as they were.
    const after = { project: await listing(fixture.root, [".git"]), staged: await listing(fixture.staged), frozen: await listing(source, [CLASSIFICATION_RECORD_NAME,"classification-1.json"]) }
    expect(after).toEqual(before)
    expect(after.frozen.some((line) => line.includes("ignored/node_modules/left-pad/index.js"))).toBe(true)
  })

  test("inspection reads unchanged committed blobs only, filters denied paths, and refuses links and traversal", async () => {
    const fixture = await project()
    const frozen = await freeze(fixture)
    await write(path.join(fixture.root,"private-new.txt"),"untracked-private-canary")
    await write(path.join(fixture.root,"readme.md"),"not in the admission commit")
    await write(path.join(fixture.root,"services/api/app.py"),"private-uncommitted-canary")
    git(fixture.root,["add","-A"])
    fixture.baseTree = git(fixture.root,["write-tree"])
    await write(path.join(fixture.root,"src/index.js"),"changed after battle")
    await write(path.join(fixture.staged,"local-data/customers.csv"),"changed after battle")
    const batches = [
      [{op:"list",path:"."},{op:"read",path:"src/index.js"},{op:"read",path:"local-data/customers.csv"},{op:"read",path:"package.json"}],
      [{op:"read",path:"node_modules/entry"},{op:"read",path:"../outside"},{op:"list",path:".git"},{op:"read",path:"/etc/passwd"}],
    ]
    batches.push(["private-new.txt","services/api/app.py","readme.md"].map(path=>({op:"read",path})))
    const plane=controlPlane(fixture,inventory=>{
      const queries=batches[inventory.rounds?.length ?? 0]
      return queries ? {status:"inspect",model:CLASSIFIER_MODEL,inventoryDigest:inventoryDigest(inventory),queries} : classified({})(inventory)
    })
    const result=await packaged(fixture,frozen,"inspected",plane.classifier,["package.json"])
    const final=(plane.requests.at(-1)!.inventory as Inventory)
    const [first,second]=final.rounds!
    expect(first![0]!.result).not.toContain("package.json")
    expect(first![0]!.result).not.toContain("private-new.txt")
    expect(final.rounds![2]!.every(q=>q.result==="unavailable")).toBe(true)
    expect(JSON.stringify(plane.requests)).not.toContain("private-canary")
    expect(first![1]!.result).toContain("console.log(1)")
    expect(first![2]!.result).toBe("unavailable")
    expect(first![3]!.result).toBe("unavailable")
    expect(second!.every(q=>q.result==="unavailable")).toBe(true)
    expect(final.markers.map(m=>m.path)).toEqual(["src/index.js"])
    expect(result.meta.classification.omittedRoots).toBe(0)
  })

  test("retains cleanup-only caches and builds, and requires the applicable frozen install for node_modules", async () => {
    const fixture = await project()
    for (const [index, recipe] of ["rm -rf node_modules", "npm install", "npm ci"].entries()) {
      const source = await freeze(fixture, "bad-setup-"+index)
      const plan = {
        ...NAMED,
        dist: {...NAMED.dist!,script:"cd . && /bin/rm -rf dist"},
        "local-data": {decision:"omit" as const,category:"cache",script:"rm -rf local-data",evidence:["package.json"]},
        node_modules:{...NAMED.node_modules!,script:recipe,evidence:index===2 ? ["package.json"] : ["package.json","package-lock.json"]},
      }
      const plane = controlPlane(fixture,inspectThen(classified(plan)))
      const result = await packaged(fixture,source,"rejected-"+index,plane.classifier)
      for (const folder of ["local-data","dist","node_modules"]) {
        expect(result.meta.classification.kept).toContainEqual({path:folder,reason:"invalid_restore_script"})
        expect(result.entries.some(e=>e.path.startsWith("ignored/"+folder+"/"))).toBe(true)
      }
    }
  })

  test("keeps unrelated builds, install-only venvs, and unsupported cache producers", async () => {
    const fixture = await project()
    const source = await freeze(fixture)
    const plane = controlPlane(fixture, inspectThen(classified({
      dist: {...NAMED.dist!,script:"npm ci"},
      "services/api/.venv": {...NAMED["services/api/.venv"]!,script:"cd services/api && python3 -m venv .venv"},
      "local-data": {decision:"omit",category:"cache",script:"npm run build",evidence:["package.json"]},
    })))
    const result = await packaged(fixture,source,"target-specific",plane.classifier)
    for (const folder of ["dist","services/api/.venv","local-data"])
      expect(result.meta.classification.kept).toContainEqual({path:folder,reason:"invalid_restore_script"})
    expect(result.meta.classification.omitted).toEqual([])
  })

  test("verifies cited custom script and rejects an unrelated or empty-directory producer", async () => {
    const entry = {path:"cards",category:"build_output" as const,script:"sh tools/assemble.sh --cards",
      evidence:[{path:"tools/assemble.sh",kind:"file" as const,source:"base_tree" as const}]}
    const valid = (body:string) => restoreCommandValid(entry,[],async file => file === "tools/assemble.sh" ? body : undefined,async () => [])
    expect(await valid("mkdir -p cards\ncp source.txt cards/card.txt")).toBe(true)
    for (const script of ["mkdir -p cards","install -d cards","printf ok > unrelated","tsc --noEmit --outDir cards"])
      expect(await valid(script)).toBe(false)
  })

  test("an ancestor npm lock owns only workspace packages with a physical nested install", async () => {
    const fixture = await project()
    const names = ["packages/installed","packages/hoisted","standalone"]
    for (const name of names) await write(path.join(fixture.root,name,"package.json"),'{"name":"fixture-child"}')
    await write(path.join(fixture.root,"package.json"),'{"workspaces":["packages/*"]}')
    await write(path.join(fixture.root,"package-lock.json"),JSON.stringify({packages:{
      "packages/installed":{}, "packages/installed/node_modules/local":{},
      "packages/hoisted":{}, "standalone/node_modules/local":{},
    }}))
    git(fixture.root,["add","-A"])
    const local = await buildInventory({repository:{root:fixture.root},baseTree:git(fixture.root,["write-tree"]),denied:()=>undefined,
      roots:names.map(name=>({path:name+"/node_modules",type:"directory",partialRecovery:false,holdsRepository:false,holdsNotebookCheckpoints:false}))})
    expect(local.nodeLocks?.get("packages/installed/node_modules")).toEqual(["package-lock.json"])
    expect(local.nodeLocks?.get("packages/hoisted/node_modules")).toEqual([])
    expect(local.nodeLocks?.get("standalone/node_modules")).toEqual([])
  })

  test("keeps every root, with the same archive contents, when the classifier fails or answers badly", async () => {
    const fixture = await project()
    const source = await freeze(fixture)
    const before = { project: await listing(fixture.root, [".git"]), staged: await listing(fixture.staged) }
    const baseline = await packaged(fixture, source, "baseline")
    expect(baseline.meta.classification).toMatchObject({ status: "not_requested", omittedRoots: 0 })
    const good = classified(NAMED)
    const cases: [string, (inventory: Inventory) => unknown, string][] = [
      ["network", () => { throw new TypeError("fetch failed") }, "request_failed"],
      ["timeout", () => { throw new DOMException("timed out", "TimeoutError") }, "request_timeout"],
      ["server-error", () => Response.json({ error: "down", code: "unavailable" }, { status: 503 }), "request_failed_503"],
      ["not-json", () => new Response("<html>", { status: 200 }), "invalid_response"],
      ["wrong-shape", () => ({ status: "classified", decisions: "all" }), "invalid_response"],
      ["safe-failure", (inventory) => ({ status: "unavailable", model: CLASSIFIER_MODEL, inventoryDigest: inventoryDigest(inventory), reason: "model_timeout" }), "model_timeout"],
      ["other-model", (inventory) => ({ ...good(inventory), model: "openai/gpt-oss-120b" }), "unexpected_model"],
      ["other-inventory", (inventory) => ({ ...good(inventory), inventoryDigest: "0".repeat(64) }), "inventory_mismatch"],
    ]
    for (const [name, answer, reason] of cases) {
      await rm(path.join(source, CLASSIFICATION_RECORD_NAME), { force: true })
      const plane = controlPlane(fixture, answer)
      const result = await packaged(fixture, source, name, plane.classifier)
      expect(plane.requests).toHaveLength(1)
      expect(result.meta.classification).toMatchObject({ status: "unavailable", reason, omittedRoots: 0, omitted: [] })
      expect(result.lines).toEqual(baseline.lines)
      expect(result.staged.diagnostics.contentDigest).toBe(baseline.staged.diagnostics.contentDigest)
    }

    // Answers the desktop refuses one by one: each such root stays, and says why.
    await rm(path.join(source, CLASSIFICATION_RECORD_NAME), { force: true })
    const refused = controlPlane(fixture, (inventory) => {
      const answer = good(inventory)
      const id = (candidate: string) => inventory.candidates.find((known) => known.path === candidate)!.id
      return {
        ...answer,
        decisions: [
          // An ID that is not in the inventory, and a name used as an ID.
          { id: "c99", decision: "omit", category: "dependencies", evidence: ["m1"] },
          { id: "local-data", decision: "omit", category: "dependencies", evidence: ["m1"] },
          // The nested project's manifest was not offered for the root-level directory.
          { id: id("dist"), decision: "omit", category: "build_output", evidence: ["m3"] },
          { id: id("local-data"), decision: "omit", category: "user_data", evidence: ["m1"] },
          { id: id("node_modules"), decision: "omit", category: "dependencies", evidence: ["m1"] },
          { id: id("node_modules"), decision: "omit", category: "dependencies", evidence: ["m1"] },
          { id: id("services/api/.venv"), decision: "omit", category: "virtual_environment", evidence: [] },
        ],
      }
    })
    const result = await packaged(fixture, source, "refused", refused.classifier)
    expect(result.meta.classification).toMatchObject({ status: "classified", omittedRoots: 0 })
    expect(result.meta.classification.kept).toEqual([
      { path: "dist", reason: "invalid_evidence" },
      { path: "local-data", reason: "invalid_category" },
      { path: "node_modules", reason: "duplicate_decision" },
      { path: "services/api/.venv", reason: "invalid_evidence" },
    ])
    expect(result.lines).toEqual(baseline.lines)
    expect({ project: await listing(fixture.root, [".git"]), staged: await listing(fixture.staged) }).toEqual(before)
  })

  test("asks once per inventory, stops after two failed requests, and defers without counting", async () => {
    const fixture = await project()
    const source = await freeze(fixture)
    const answered = controlPlane(fixture, inspectThen(classified(NAMED)))
    const first = await packaged(fixture, source, "first", answered.classifier)
    const again = await packaged(fixture, source, "again", answered.classifier)
    expect(answered.requests).toHaveLength(2)
    expect(again.lines).toEqual(first.lines)
    expect(again.meta.classification.omittedRoots).toBe(3)

    await rm(path.join(source, CLASSIFICATION_RECORD_NAME), { force: true })
    const failing = controlPlane(fixture, () => Response.json({ error: "down" }, { status: 502 }))
    const reasons: string[] = []
    for (const name of ["one", "two", "three", "four"]) {
      reasons.push((await packaged(fixture, source, name, failing.classifier)).meta.classification.reason)
    }
    expect(failing.requests).toHaveLength(2)
    expect(reasons).toEqual(["request_failed_502", "request_failed_502", "local_attempt_limit", "local_attempt_limit"])

    // The battle's records have not reached the control plane yet: the job waits, and nothing is counted.
    await rm(path.join(source, CLASSIFICATION_RECORD_NAME), { force: true })
    const notReady = new SnapshotTransferError(409, "battle_not_ready", "Hosted battle records are unavailable for this capture")
    const deferred = packaged(fixture, source, "deferred", {
      repository: { root: fixture.root },
      request: async () => {
        throw new ClassificationDeferred(notReady)
      },
    })
    await expect(deferred).rejects.toBe(notReady)
    expect(await lstat(path.join(source, CLASSIFICATION_RECORD_NAME)).catch(() => undefined)).toBeUndefined()
  })

  test("keeps the historical provenance when classifying recovered ignored roots", async () => {
    const fixture = await project()
    const source = await freeze(fixture)
    const recordPath = path.join(source, FROZEN_RECORD_NAME)
    const record = JSON.parse(await readFile(recordPath, "utf8"))
    const recovery = { kind: "historical", verification: "unverified", collectedAt: "2026-12-02T12:00:00Z" }
    const retained = { path: "local-data/customers.csv", verification: "unverified" }
    const dependency = { path: "node_modules/left-pad/index.js", verification: "unverified" }
    await writeFile(recordPath, JSON.stringify({ ...record, recovery: { ...recovery, files: [dependency, retained] } }))
    const plane = controlPlane(fixture, inspectThen(classified(NAMED)))
    const result = await packaged(fixture, source, "historical-classified", plane.classifier)
    expect(plane.requests).toHaveLength(2)
    expect(result.meta).toMatchObject({ recovered: true, recovery, classification: { status: "classified" } })
    expect(result.staged.diagnostics).toMatchObject({ recovered: true, classification: { omittedRoots: 3 } })
    expect(result.meta.recovery.files).toEqual([retained])
    expect(result.entries.some((entry) => entry.path.endsWith("/local-data/customers.csv"))).toBe(true)
    expect(result.entries.some((entry) => entry.path.endsWith("/node_modules/left-pad/index.js"))).toBe(false)
  })

  test("keeps partial historical directories and excludes them from the model request", async () => {
    const fixture = await project()
    const source = await freeze(fixture)
    const recordPath = path.join(source, FROZEN_RECORD_NAME)
    const record = JSON.parse(await readFile(recordPath, "utf8"))
    await writeFile(recordPath, JSON.stringify({
      ...record,
      omitted: [
        { path: "node_modules/a/dangling", reason: "historical_copy_unavailable" },
        { path: "services/api/.venv", reason: "directory_unreadable" },
        { path: "mixed/vendor", reason: "contains_git_admin" },
      ],
      recovery: { kind: "historical", collectedAt: "2026-12-02" },
    }))
    const plane = controlPlane(fixture, inspectThen(classified(NAMED)))
    const result = await packaged(fixture, source, "partial-history", plane.classifier)
    const offered = plane.requests.flatMap((request) => (request.inventory as Inventory).candidates.map((candidate) => candidate.path))
    expect(offered).toContain("dist")
    for (const root of ["node_modules", "services/api/.venv", "mixed"]) {
      expect(offered).not.toContain(root)
      expect(result.meta.classification.protected).toContainEqual({ path: root, reason: "incomplete_historical_directory" })
      expect(result.entries.some((entry) => entry.path.startsWith("ignored/" + root + "/"))).toBe(true)
    }
  })

  test("keeps a dependency folder when the projected base excludes its only project markers", async () => {
    const fixture = await project()
    const frozen = await freeze(fixture, "turn-1", [entry("node_modules", "directory")])
    const plane = controlPlane(fixture, inspectThen(classified(NAMED)))
    const deniedPaths = ["package.json", "package-lock.json"]
    const base = await exportTreeArchive({
      tree: fixture.baseTree,
      repository: { root: fixture.root },
      limits: { ...limits, deniedPaths },
      engine: {},
      destination: path.join(fixture.dir.path, "projected-base.tar.zst"),
    })
    const captured = readTar(await readFile(base.path)).map((item) => item.path)
    expect(captured.some((file) => file.endsWith("src/index.js"))).toBe(true)
    expect(captured.some((file) => deniedPaths.some((name) => file.endsWith(name)))).toBe(false)
    const result = await packaged(fixture, frozen, "excluded-markers", plane.classifier, deniedPaths)
    expect(plane.requests).toHaveLength(0)
    expect(result.meta.classification.protected).toContainEqual({path:"node_modules",reason:"incomplete_frozen_directory"})
    expect(result.meta.classification.omittedRoots).toBe(0)
    expect(result.entries.some((entry) => entry.path.endsWith("/node_modules/left-pad/index.js"))).toBe(true)
  })

  test("keeps folders without inspected evidence and handles an unreadable base tree", async () => {
    const bare = await project({ markers: false })
    const source = await freeze(bare)
    const plane = controlPlane(bare, inspectThen(classified(NAMED)))
    const baseline = await packaged(bare, source, "baseline")
    const result = await packaged(bare, source, "no-markers", plane.classifier)
    expect(plane.requests).toHaveLength(2)
    expect(result.meta.classification).toMatchObject({ status: "classified", omittedRoots: 0 })
    expect(result.lines).toEqual(baseline.lines)

    const fixture = await project()
    const frozen = await freeze(fixture)
    const unreadable = controlPlane(fixture, inspectThen(classified(NAMED)))
    const missing = await exportInputsArchive({
      source: frozen,
      baseTree: "1".repeat(40),
      limits,
      destination: path.join(fixture.dir.path, "missing.tar.zst"),
      engine: {},
      classifier: unreadable.classifier,
    })
    expect(unreadable.requests).toEqual([])
    expect(missing.diagnostics.classification).toMatchObject({ status: "unavailable", reason: "inventory_failed", omittedRoots: 0 })
  })

  test("keeps checkpoint roots whatever the model answers, also under a name that reads like cleanup", async () => {
    for (const [name, expected] of [
      ["checkpoints", true],
      ["runs/checkpoint-500", true],
      [".ipynb_checkpoints", true],
      ["notebooks/.ipynb_checkpoints", true],
      ["tmp/model_ckpt", true],
      ["ckpt", true],
      ["CHECKPOINTS", true],
      ["node_modules", false],
      ["mycheckpoints", false],
      ["dist", false],
    ] as const) {
      expect(checkpointPath(name)).toBe(expected)
    }

    const fixture = await project()
    await write(path.join(fixture.staged, "checkpoints/epoch-3.pt"), "weights that took a week\n")
    await write(path.join(fixture.staged, "runs/checkpoint-500/optimizer.bin"), "optimizer state\n")
    // A directory whose own name says "throw me away", holding a notebook's recovery copies.
    await write(path.join(fixture.staged, "tmp-cache/.ipynb_checkpoints/analysis-checkpoint.ipynb"), '{"cells":["unsaved work"]}\n')
    const source = await freeze(fixture, "turn-1", [
      ...STAGED_ENTRIES,
      entry("checkpoints", "directory"),
      entry("runs/checkpoint-500", "directory"),
      entry("tmp-cache", "directory"),
    ])
    const baseline = await packaged(fixture, source, "baseline")
    // The model answers for what it was offered, and also tries to leave the checkpoint roots out:
    // by invented IDs, by using their paths as IDs, and with valid categories and markers.
    const plane = controlPlane(fixture, inspectThen((inventory) => {
      const answer = classified(NAMED)(inventory)
      const tries = ["c5", "c6", "c7", "checkpoints", "checkpoint-500", "tmp-cache"]
      return {
        ...answer,
        decisions: [...answer.decisions, ...tries.map((id) => ({ id, decision: "omit", category: "cache", evidence: ["m1", "m2"] }))],
      }
    }))
    const result = await packaged(fixture, source, "checkpoints", plane.classifier)

    // They were never offered, so no ID exists that an answer could name them by.
    const offered = (plane.requests[0]!.inventory as Inventory).candidates.map((candidate) => candidate.path)
    expect(offered).toEqual(["dist", "local-data", "node_modules", "services/api/.venv"])
    expect(JSON.stringify(plane.requests[0])).not.toContain("checkpoint")
    expect(JSON.stringify(plane.requests[0])).not.toContain("tmp-cache")
    expect(result.meta.classification.protected).toEqual([
      { path: "checkpoints", reason: "checkpoint_data" },
      { path: "generated", reason: "tracked_content" },
      { path: "mixed", reason: "nested_repository" },
      { path: "runs/checkpoint-500", reason: "checkpoint_data" },
      { path: "tmp-cache", reason: "checkpoint_data" },
    ])
    expect(result.meta.classification.omitted.map((item: { path: string }) => item.path)).toEqual(["dist", "node_modules", "services/api/.venv"])
    const byPath = new Map(result.entries.map((item) => [item.path, item]))
    expect(byPath.get("ignored/checkpoints/epoch-3.pt")?.data.toString()).toBe("weights that took a week\n")
    expect(byPath.get("ignored/runs/checkpoint-500/optimizer.bin")?.data.toString()).toBe("optimizer state\n")
    expect(byPath.get("ignored/tmp-cache/.ipynb_checkpoints/analysis-checkpoint.ipynb")?.data.toString()).toBe('{"cells":["unsaved work"]}\n')
    const checkpoint = (line: string) => line.includes("checkpoint") || line.includes("tmp-cache")
    expect(result.lines.filter(checkpoint)).toEqual(baseline.lines.filter(checkpoint))
    expect(result.lines.filter(checkpoint).length).toBe(7)

    // The second guard, on the answer itself: had such a root been offered, a valid `omit` for it is still refused.
    const inventory: Inventory = {
      version: 2,
      candidates: [
        { id: "c1", path: "node_modules", markers: ["m1","m2"] },
        { id: "c2", path: "tmp/checkpoints", markers: ["m1"] },
      ],
      markers: [{ id: "m1", path: "package-lock.json", kind: "lockfile" },{id:"m2",path:"package.json",kind:"manifest"}],
    }
    const local: LocalInventory = { inventory, digest: inventoryDigest(inventory), markerSource: new Map([["m1", "base_tree" as const]]), protected: [] }
    const decision = decide({
      local,
      response: {
        status: "classified",
        model: CLASSIFIER_MODEL,
        inventoryDigest: local.digest,
        decisions: [
          { id: "c1", decision: "omit", category: "dependencies", script:"npm ci", evidence: ["m1","m2"] },
          { id: "c2", decision: "omit", category: "cache", evidence: ["m1"] },
        ],
      },
    })
    expect(decision.omit.map((omission) => omission.path)).toEqual(["node_modules"])
    expect(decision.kept).toEqual([{ path: "tmp/checkpoints", reason: "checkpoint_data" }])
  })

  test("the collector classifies in the background, after the freeze, and uploads the smaller archive", async () => {
    const fixture = await project()
    const home = await tmpdir()
    const snapshots = path.join(home.path, "research-snapshots")
    await mkdir(snapshots, { recursive: true })
    git(fixture.root, ["update-ref", "refs/battles/x/turn-0/base", fixture.head])
    const local = await connectLocalStore({
      directory: path.join(home.path, "arena"),
      researchPartition: "partition-a",
      researchSnapshots: { partition: "partition-a", accountID: "account-a", destination: "http://127.0.0.1:8790", exportDelayMs: 0 },
    })
    const calls: Record<string, unknown>[] = []
    const stored = new Map<string, Buffer>()
    const declared = new Map<string, number>()
    const fetch = async (url: string, init: RequestInit) => {
      if (url.startsWith("http://127.0.0.1:4566/")) {
        stored.set(url, Buffer.from(init.body as Uint8Array))
        return new Response(null, { status: 200, headers: { etag: `"etag-${stored.size}"` } })
      }
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      calls.push(body)
      if (body.action === "policy") {
        return Response.json({
          enabled: true,
          formatVersions: { archive: 1, patch: 1, inputs: 1 },
          limits,
          deniedPaths: [],
          partBytes: 5 * 1024 * 1024,
          classification: { model: CLASSIFIER_MODEL, maxCandidates: 48, maxMarkers: 96 },
        })
      }
      if (body.action === "classify") return Response.json(inspectThen(classified(NAMED))(body.inventory as Inventory))
      if (body.action === "begin") {
        const captureID = `capture-${body.kind}`
        declared.set(captureID, body.bytes as number)
        return Response.json({ captureID, status: "uploading", partBytes: 5 * 1024 * 1024, parts: [] })
      }
      if (body.action === "sign") {
        return Response.json({
          urls: (body.parts as { partNumber: number }[]).map(({ partNumber }) => ({
            partNumber,
            url: `http://127.0.0.1:4566/bucket/${String(body.captureID)}?partNumber=${partNumber}`,
            bytes: declared.get(String(body.captureID))!,
          })),
        })
      }
      if (body.action === "complete") return Response.json({ status: "ready" })
      if (body.action === "skip") return Response.json({ status: "skipped" })
      return Response.json({ error: "unexpected" }, { status: 400 })
    }
    const collector = new SnapshotCollector({
      jobs: local.snapshotJobs!,
      transfer: new SnapshotTransfer({ url: "http://127.0.0.1:8790", token: "token", uploadOrigin: "http://127.0.0.1:4566", fetch }),
      sourceID: local.sourceID,
      directory: snapshots,
      warn: () => {},
    })
    try {
      await local.chats.insertOne({ _id: "chat-1", userId: "account-a", repository: { projectID: "project-1", root: fixture.root } } as never)
      await local.turns.insertOne({
        _id: "turn-1",
        chatID: "chat-1",
        turnIndex: 0,
        state: "creating",
        frozenBaseSHA: fixture.head,
        baseSnapshot: { canonicalHead: fixture.head, tree: fixture.baseTree, indexTree: fixture.baseTree, permanentRef: "refs/battles/x/turn-0/base" },
      } as never)
      await collector.flush()
      expect(local.snapshotJobs!.get(baseJobID("turn-1"))!.state).toBe("done")

      // The freeze is what a contestant waits for. It resolves with no model request made.
      const inputs = new SnapshotInputs({ directory: snapshots, jobs: local.snapshotJobs!, clone: copyClone })
      expect(await inputs.freeze({ turnID: "turn-1", stagedRoot: fixture.staged, head: fixture.head, entries: STAGED_ENTRIES })).toBe("frozen")
      expect(calls.some((call) => call.action === "classify")).toBe(false)
      await inputs.flush()
      const before = { project: await listing(fixture.root, [".git"]), staged: await listing(fixture.staged) }

      // A desktop upgrade can inherit an inputs archive staged by the foundation collector.
      const old = await exportInputsArchive({
        source: inputsSource(snapshots, "turn-1"),
        baseTree: fixture.baseTree,
        limits,
        destination: path.join(snapshots, "staging", "before-gpt.tar.zst"),
        engine: {},
      })
      const base = local.snapshotJobs!.get(baseJobID("turn-1"))!
      const pending = local.snapshotJobs!.get(inputsJobID("turn-1"))!
      const { policyDigest } = JSON.parse(base.stagedMeta!)
      expect(typeof policyDigest).toBe("string")
      local.snapshotJobs!.update(pending.jobID, pending.epoch, {
        state: "staged", stagedPath: old.path, stagedBytes: old.bytes, stagedSha256: old.sha256,
        stagedMeta: JSON.stringify({ ...old.diagnostics, policyDigest }),
      })
      await collector.flush()
      expect(await lstat(old.path).catch(() => undefined)).toBeUndefined()
      expect(local.snapshotJobs!.get(inputsJobID("turn-1"))!.state).toBe("done")
      const asked = calls.filter((call) => call.action === "classify")
      expect(asked).toHaveLength(2)
      expect(asked[0]).toMatchObject({ sourceID: local.sourceID, turnID: "turn-1", chatID: "chat-1", projectID: "project-1" })
      expect(JSON.stringify(asked[0])).not.toContain(fixture.dir.path)

      const begun = calls.find((call) => call.action === "begin" && call.kind === "inputs")!
      expect((begun.diagnostics as { classification: unknown }).classification).toMatchObject({
        status: "classified",
        model: CLASSIFIER_MODEL,
        offered: 4,
        omittedRoots: 3,
      })
      const uploaded = [...stored].find(([url]) => url.includes("capture-inputs"))![1]
      const paths = readTar(uploaded).map((item) => item.path)
      expect(paths.some((name) => name.startsWith("ignored/node_modules") || name.startsWith("ignored/dist") || name.includes(".venv"))).toBe(false)
      expect(paths).toContain("ignored/local-data/customers.csv")
      expect(paths).toContain("ignored/local.db")
      expect({ project: await listing(fixture.root, [".git"]), staged: await listing(fixture.staged) }).toEqual(before)
    } finally {
      await collector.close()
      await local.close()
    }
  })
})
