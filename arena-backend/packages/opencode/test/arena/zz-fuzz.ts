import { $ } from "bun"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Logger } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Git } from "../../src/git"
const api = await import(process.env.API ?? "../../src/arena/git")
const layer = LayerNode.compile(LayerNode.group([Git.node]))
const run = (e: any): Promise<any> => Effect.runPromise(e.pipe(Effect.provide(layer), Effect.provide(Logger.layer([]))) as any)
const msg = (e: any) => String(e?.message ?? e).replaceAll("\n", "\\n").slice(0, 260)
const sh = async (cwd: string, ...args: string[]) => {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const text = await new Response(p.stdout).text(); await p.exited
  return { text, code: p.exitCode }
}
function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
const WIN = process.platform === "win32"
const valid = (n: string) => !WIN || (!/[\n":*\\?<>|]/.test(n) && !/[ .]$/.test(n))
const shut_ = async (p: string, mode: number) => {
  if (!WIN) return fs.chmod(p, mode)
  const rights = !(await fs.stat(p)).isDirectory() ? "(R)" : mode === 0o111 ? "(RD)" : "(OI)(CI)(F)"
  const r = await $`icacls ${p} /deny ${`*S-1-1-0:${rights}`}`.quiet().nothrow(); if (r.exitCode) throw new Error("icacls")
}
const open_ = async (p: string, m: number) => { if (!WIN) return fs.chmod(p, m); await $`icacls ${p} /remove:d ${"*S-1-1-0"}`.quiet().nothrow() }
const NAMES = ["plain.txt", "with space.txt", "quote'd.txt", 'dq".txt', "line\nbreak.txt", "ünï.txt", ":colon", "-dash", "star*.txt", "[br].txt", "trail ", "#hash", "!bang", "back\\slash", "report", "report 2", "a': Permission denied"].filter(valid)
const DIRS = ["", "", "src/", "src/deep/", "odd dir/", "nl\ndir/", "[x]/", ":d/"].filter((d) => valid(d.replace(/\/$/, "")))
const tally: Record<string, number> = { "saved, files left out": 0, "saved whole": 0, "refused: ignore rules": 0 }
async function one(seed: number): Promise<string[]> {
  const r = rng(seed), pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!, chance = (p: number) => r() < p
  const bad: string[] = [], notes: string[] = []
  const top = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zf-")))
  const c = path.join(top, "c"), w = path.join(top, "w")
  const put = async (root: string, f: string, v: string) => { try { await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true }); await fs.writeFile(path.join(root, f), v); return true } catch { return false } }
  const modes: [string, number][] = []
  const unlock = async () => { for (const [p, m] of modes.splice(0).reverse()) await open_(p, m).catch(() => undefined) }
  try {
    await fs.mkdir(c); await sh(c, "init", "-q", "-b", "main"); await sh(c, "config", "user.email", "a@b.c"); await sh(c, "config", "user.name", "n"); await sh(c, "config", "core.autocrlf", WIN && chance(0.5) ? "true" : "false")
    const file = () => pick(DIRS) + pick(NAMES)
    const base: string[] = []
    for (let i = 0; i < 6; i++) { const f = file(); if (await put(c, f, `base ${i}\n`)) base.push(f) }
    if (chance(0.4)) await put(c, pick(DIRS) + ".gitignore", ".env\n*.key\n")
    await sh(c, "add", "-A"); await sh(c, "commit", "-qm", "base", "--allow-empty")
    const merge = chance(0.35) && base.length > 0
    if (merge) {
      await sh(c, "checkout", "-qb", "other")
      const f = pick(base); if (chance(0.3)) await fs.rm(path.join(c, f), { force: true }); else await put(c, f, chance(0.3) ? "\0theirs" : "theirs\n")
      await put(c, "theirs.txt", "theirs\n"); await sh(c, "add", "-A"); await sh(c, "commit", "-qm", "other"); await sh(c, "checkout", "-q", "main")
      await put(c, f, chance(0.3) ? "\0ours" : "ours\n"); await sh(c, "add", "-A"); await sh(c, "commit", "-qm", "main")
    }
    // The developer's staged, unstaged and untracked work.
    if (chance(0.5)) { await put(c, file(), "dev staged\n"); await sh(c, "add", "-A") }
    for (let i = 0; i < 2; i++) if (chance(0.5)) await put(c, file(), `dev edit ${i}\n`)
    const b = await run(api.snapshotBase({ canonical: c }))
    await sh(c, "worktree", "add", "-q", "--detach", w, b.frozenHead)
    await run(api.prepareContestantState({ worktree: w, frozenHead: b.frozenHead, indexTree: b.indexTree, workingTree: b.baseTree }))
    // The side's work.
    if (merge) { await sh(w, "stash", "-q", "-u"); await sh(w, "merge", "other"); notes.push("merge") }
    for (let i = 0; i < 4; i++) {
      const f = chance(0.5) && base.length ? pick(base) : file(), k = r()
      if (k < 0.45) await put(w, f, `side ${i}\n`)
      else if (k < 0.6) await fs.rm(path.join(w, f), { force: true })
      else if (k < 0.7) await sh(w, "--literal-pathspecs", "rm", "-q", "--cached", "--", f)
      else if (k < 0.8) await sh(w, "--literal-pathspecs", "restore", "--staged", "--", f)
      else if (k < 0.92) await sh(w, "--literal-pathspecs", "add", "--", f)
      else if (!merge) await sh(w, "commit", "-qm", "side")
    }
    // Ignore rules in each place Git reads them, and what they hide.
    const rules: string[] = []
    const extra = path.join(top, "home-ignore")
    for (let i = 0; i < 2; i++) {
      const k = r(), d = pick(DIRS)
      if (k < 0.4) { if (await put(w, d + ".gitignore", ".env\n*.key\n")) rules.push(d + ".gitignore") }
      else if (k < 0.6) { const f = d + pick(["ignore-rules", ".rules ", "nl\nrules", ".gitignore"].filter(valid)); if (await put(w, f, ".env\n*.key\n")) { rules.push(f); await sh(w, "config", "core.excludesFile", chance(0.5) ? f : path.join(w, f)) } }
      else if (k < 0.7) { await put(top, "home-ignore", ".env\n*.key\n"); await sh(w, "config", "core.excludesFile", extra); if (!WIN && chance(0.5)) { await shut_(extra, 0); modes.push([extra, 0o644]) } }
      else if (k < 0.8) { const f = d + ".gitignore"; await fs.mkdir(path.join(w, d), { recursive: true }).catch(() => undefined); await fs.symlink(".gitignore", path.join(w, f)).catch(() => undefined) }
      else if (k < 0.9) { await put(w, d + ".gitattributes", "*.txt text\n") }
    }
    for (const d of ["", pick(DIRS)]) {
      await put(w, d + ".env", "SECRET\n"); await put(w, d + "api.key", "SECRET\n")
      if (chance(0.5)) await put(w, d + ".env 2", "SECRET\n")
      if (chance(0.3)) await put(w, d + "api 2.key", "SECRET\n")
    }
    if (chance(0.4)) {
      const e = pick(DIRS) + "inner"; await fs.mkdir(path.join(w, e), { recursive: true }); const E = path.join(w, e)
      await sh(E, "init", "-q"); await sh(E, "config", "user.email", "a@b.c"); await sh(E, "config", "user.name", "n")
      const k = r()
      if (k < 0.4) { await put(E, ".gitignore", ".env\n"); rules.push(e + "/.gitignore") }
      else if (k < 0.6) { await put(E, ".git/info/exclude", ".env\n"); rules.push(e + "/.git/info/exclude") }
      else if (k < 0.8 && rules[0]) await sh(E, "config", "core.excludesFile", path.join(w, rules[0]))
      await put(E, ".env", "SECRET\n"); await put(E, pick(NAMES), "inner\n"); await put(E, "sub/" + pick(NAMES), "inner\n")
      if (chance(0.5)) { await sh(E, "add", "-A"); await sh(E, "commit", "-qm", "inner") }
      notes.push("embedded")
    }
    const externalLocked = modes.length > 0
    const save = (ref: string) => run(api.finalize({ worktree: w, baseSHA: b.baseCommit, baseIndexTree: b.indexTree, frozenHead: b.frozenHead, permanentRef: `refs/battles/${ref}/a` })).then((v) => ({ v }), (e) => ({ e: msg(e) })) as Promise<{ v?: any; e?: string }>
    const files = async (tree: string) => new Map((await sh(w, "ls-tree", "-r", "-z", tree)).text.split("\0").filter(Boolean).map((l) => { const t = l.indexOf("\t"); return [l.slice(t + 1), l.slice(0, t)] as [string, string] }))
    const state = async () => (await sh(w, "ls-files", "-s", "-z")).text + (await sh(w, "rev-parse", "-q", "--verify", "MERGE_HEAD")).text
    const before = await state()
    const open = await save("open")
    if (!open.v) return [`unlocked save failed: ${open.e} [${notes}]`]
    const T0 = await files(open.v.finalCommit), B = await files(b.baseCommit), I = await files(open.v.finalIndexTree), H = await files("HEAD")
    const match = (v: any) => run(api.snapshotBase({ canonical: w, sideResult: { tree: v.finalTree, unmergedPaths: v.unmergedPaths } })).then((s) => s.frozenHead === v.rawHead && s.baseTree === v.finalTree && s.indexTree === v.finalIndexTree, () => false)
    if (!(await match(open.v))) bad.push(`unchanged kept worktree does not match (external rules locked: ${externalLocked})`)
    const real = (await sh(w, "ls-files", "-z")).text.split("\0")
    for (const p of [...B.keys()]) if (p.endsWith(".gitignore")) rules.push(p)
    // Lock.
    const all: string[] = []
    const walk = async (d: string) => { for (const x of await fs.readdir(path.join(w, d), { withFileTypes: true })) { const p = d + x.name; if (x.name === ".git") continue; if (x.isDirectory()) { all.push(p + "/"); await walk(p + "/") } else if (x.isFile()) all.push(p) } }
    await walk("")
    const locked: string[] = []
    for (let i = 0, n = 1 + Math.floor(r() * 3); i < n; i++) {
      const p = rules.length && chance(0.3) ? pick(rules) : pick(all), full = path.join(w, p)
      const st = await fs.lstat(full).catch(() => undefined); if (!st || st.isSymbolicLink()) continue
      const mode = st.isDirectory() ? pick([0, 0, 0o444, 0o111]) : 0
      await shut_(full, mode).then(() => { modes.push([full, st.mode & 0o777]); locked.push(p.replace(/\/$/, "") + (st.isDirectory() ? `/(${mode.toString(8)})` : "")) }, () => undefined)
    }
    const L = locked.map((l) => l.replace(/\/\(\d+\)$/, ""))
    const under = (p: string) => L.some((l) => p === l || p.startsWith(l + "/"))
    const shut = await save("shut"), J = JSON.stringify
    tally[shut.v ? (shut.v.leftOutPaths.length ? "saved, files left out" : "saved whole") : "refused: ignore rules"]++
    const ctx = `locked=${J(locked)} rules=${J(rules)} [${notes}]`
    const during = await state()
    if (!shut.v) {
      if (!rules.some(under)) bad.push(`needless failure: ${shut.e} ${ctx}`)
    } else {
      const T1 = await files(shut.v.finalCommit), left: string[] = shut.v.leftOutPaths
      for (const [p, v] of T1) {
        if (!T0.has(p) && !B.has(p)) bad.push(`LEAK ${J(p)} ${ctx}`)
        else if (!T0.has(p) && !under(p)) bad.push(`undeleted ${J(p)} ${ctx}`)
        else if (T0.get(p) !== v && ![B, I, H].some((m) => m.get(p) === v)) bad.push(`wrong version ${J(p)} ${ctx}`)
        else if (T0.has(p) && T0.get(p) !== v && !under(p)) bad.push(`readable file not saved as it is ${J(p)} ${ctx}`)
      }
      for (const p of T0.keys()) if (!T1.has(p)) {
        // Taken out of the index and unchanged since HEAD: behind a closed folder that reads as deleted, on purpose.
        if (B.has(p) && B.get(p) === H.get(p) && !real.includes(p)) continue
        if (B.has(p)) bad.push(`PHANTOM DELETION ${J(p)} ${ctx}`)
        else if (!under(p) && !/ 2(\.|$)/.test(p)) bad.push(`readable file dropped ${J(p)} ${ctx}`)
        else if (under(p) && !left.some((l) => p === l || p.startsWith(l.replace(/\/?$/, "/")))) bad.push(`dropped without a note ${J(p)} left=${J(left)} ${ctx}`)
      }
      if (shut.v.finalTree !== open.v.finalTree && (await match(shut.v))) bad.push(`kept worktree with unsaved work matches ${ctx}`)
    }
    await unlock()
    if ((await state()) !== before) bad.push(`the side's index changed ${ctx}`)
    void during
    const again = await save("again")
    if (!again.v) bad.push(`Retry failed after unlocking: ${again.e} ${ctx}`)
    else if (!externalLocked && again.v.finalTree !== open.v.finalTree) bad.push(`Retry saved something else ${ctx}`)
    return bad
  } catch (e) { return [`harness: ${msg(e)}`] } finally { await unlock(); if (!WIN) await $`chmod -R u+rwX ${top}`.quiet().nothrow(); await fs.rm(top, { recursive: true, force: true }).catch(() => undefined) }
}
const [from, seconds] = [Number(process.argv[2]), Number(process.argv[3] ?? 45)]
const only = process.argv[4]
let n = 0; const end = Date.now() + seconds * 1000
for (let s = from; only ? n < 1 : Date.now() < end; s++, n++) for (const line of await one(s)) console.log(`#${s} ${line}`)
console.log(`cases ${n} ${JSON.stringify(tally)}`); process.exit(0)
