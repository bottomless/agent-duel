import { $ } from "bun"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
if (process.platform === "win32") {
  const f = path.join(os.tmpdir(), "denied.txt"); await fs.writeFile(f, "x"); await $`icacls ${f} /deny ${"*S-1-1-0:(R)"}`.quiet()
  console.log("denied file:", await fs.readFile(f).then(() => "READABLE", (e) => e.code), "| privileges:", (await $`whoami /priv`.text()).split("\n").filter((l) => /Backup|Restore/.test(l)).map((l) => l.trim().replace(/ +/g, " ")).join("; "))
}
const runs = [1, 2, 3, 4].map((k) => Bun.spawn(["bun", "run", "test/arena/zz-fuzz.ts", String(k * 10000), process.argv[2] ?? "270"], { stdout: "pipe", stderr: "pipe" }))
for (const r of runs) console.log(await new Response(r.stdout).text(), await new Response(r.stderr).text())
