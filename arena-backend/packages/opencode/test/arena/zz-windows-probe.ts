import { $ } from "bun"
import fs from "node:fs/promises"
import { constants } from "node:fs"
import os from "node:os"
import path from "node:path"
const who = "*S-1-1-0"
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => `${e.code}(${e.errno})`)
const look = async (f: string) => ({
  lstat: await code(fs.lstat(f)), access: await code(fs.access(f, constants.R_OK)), read: await code(fs.readFile(f)),
  open: await code(fs.open(f, "r").then((h) => h.close())), readdir: await code(fs.readdir(f)),
})
const repo = async () => {
  const c = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "probe-")))
  await $`git init -q . && git config user.email a@b.c && git config user.name n`.cwd(c).quiet()
  await fs.mkdir(path.join(c, "dir/deep"), { recursive: true })
  for (const f of ["tracked.txt", "dir/tracked.txt", "dir/deep/tracked.txt"]) await fs.writeFile(path.join(c, f), "base\n")
  await $`git add -A && git commit -qm x`.cwd(c).quiet()
  for (const f of ["new.txt", "dir/new.txt", ".env", "tracked.txt"]) await fs.writeFile(path.join(c, f), "side\n")
  await fs.writeFile(path.join(c, ".gitignore"), ".env\n")
  return c
}
const git = async (c: string, ...a: string[]) => { const r = await $`git ${a}`.cwd(c).env({ ...process.env, LC_ALL: "C" }).quiet().nothrow(); return `exit ${r.exitCode} stderr=${JSON.stringify(r.stderr.toString())} stdout=${JSON.stringify(r.stdout.toString())}` }
const show = async (name: string, c: string, f: string, around: (run: () => Promise<void>) => Promise<void>) => {
  await around(async () => {
    console.log(`\n### ${name}`); console.log(JSON.stringify(await look(path.join(c, f))))
    console.log("inside:", JSON.stringify(await look(path.join(c, f, "tracked.txt"))))
    console.log("ls-files:", await git(c, "ls-files", "--others", "--modified", "--exclude-standard"))
    console.log("add:", await git(c, "add", "-A")); console.log("staged:", await git(c, "diff", "--cached", "--name-status"))
  })
}
const deny = (rights: string) => async (c: string, f: string, run: () => Promise<void>) => {
  await $`icacls ${path.join(c, f)} /deny ${`${who}:${rights}`}`.quiet(); try { await run() } finally { await $`icacls ${path.join(c, f)} /remove:d ${who}`.quiet().nothrow() }
}
for (const [f, rights] of [["new.txt", "(R)"], ["new.txt", "(RD)"], ["tracked.txt", "(R)"], [".gitignore", "(R)"], ["dir", "(RD)"], ["dir", "(R)"], ["dir", "(OI)(CI)(F)"]] as const) {
  const c = await repo(); await show(`deny ${rights} on ${f}`, c, f, (run) => deny(rights)(c, f, run))
}
for (const f of ["new.txt", ".gitignore"]) {
  const c = await repo()
  const p = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", `$h=[IO.File]::Open('${path.join(c, f)}','Open','ReadWrite','None'); 'held'; [Console]::In.ReadLine() | Out-Null; $h.Close()`], { stdin: "pipe", stdout: "pipe" })
  await p.stdout.getReader().read()
  await show(`held open without sharing: ${f}`, c, f, async (run) => { await run(); p.stdin.write("\n"); p.stdin.end(); await p.exited })
}
{ const c = await repo(); await fs.chmod(path.join(c, "new.txt"), 0); await show("chmod 000 new.txt", c, "new.txt", (run) => run()) }
{ const c = await repo(); await $`sh -c "chmod 000 new.txt dir"`.cwd(c).quiet().nothrow(); await show("Git Bash chmod 000 new.txt", c, "new.txt", (run) => run()); console.log("dir:", JSON.stringify(await look(path.join(c, "dir")))) }
process.exit(0)
