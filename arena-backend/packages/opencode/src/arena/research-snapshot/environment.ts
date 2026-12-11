import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { hostRepoPath } from "@/worktree/layout"
import { gitBytes } from "./git-objects"
import { safeRelativePath } from "./inputs-archive"

const exec = promisify(execFile)
const envName = /^(?:\.env(?:\..*)?|\.envrc)$/i

// Stop at unsupported shell syntax. A continuation or heredoc body can itself look like an assignment.
function readAssignments(text: string) {
  const names = new Set<string>()
  let quote = ""
  let complete = true
  for (const line of text.split(/\r?\n/)) {
    let value = line
    if (!quote) {
      if (/^\s*(?:#|$)/.test(line)) continue
      const assignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (!assignment) { complete = false; break }
      names.add(assignment[1]!)
      value = assignment[2]!
      if (!/^["'`]/.test(value)) {
        if (/\\\s*$|<<|\$\(|[;`]/.test(value)) { complete = false; break }
        continue
      }
      quote = value[0]!
      value = value.slice(1)
    }
    let end = -1
    for (let i = 0; i < value.length; i++) {
      if (quote !== "'" && value[i] === "\\") i++
      else if (value[i] === quote) { end = i; break }
    }
    if (end >= 0) {
      if (!/^\s*(?:#.*)?$/.test(value.slice(end + 1))) { complete = false; break }
      quote = ""
    }
  }
  return { variables: [...names].sort(), complete: complete && !quote }
}

export function isEnvironmentFile(file: string) { return envName.test(path.posix.basename(file)) }

let cachedTools: { search: string; expires: number; versions: Promise<Record<string, string>> } | undefined

function toolVersions(root: string) {
  const home = os.homedir()
  const bins = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin", "/usr/local/go/bin", ...[".cargo/bin", ".bun/bin", ".local/bin"].map(dir => path.join(home, dir))]
  const versioned = [".nvm/versions/node", ".pyenv/versions", ".local/share/mise/installs", ".asdf/installs"].map(dir => path.join(home, dir) + path.sep)
  const search = (process.env.PATH ?? "").split(path.delimiter).filter(dir =>
    (bins.includes(dir) || (versioned.some(prefix => dir.startsWith(prefix)) && dir.endsWith("/bin"))) &&
    path.resolve(dir) === dir && dir !== root && !dir.startsWith(root + path.sep)
  ).join(path.delimiter)
  if (!search) return Promise.resolve<Record<string, string>>({})
  if (cachedTools?.search === search && Date.now() < cachedTools.expires) return cachedTools.versions
  const versions = Promise.all(["git", "node", "npm", "bun", "python3", "python", "go", "rustc", "cargo"].map(async tool => {
    try {
      const { stdout } = await exec(tool, [tool === "go" ? "version" : "--version"], {
        cwd: os.tmpdir(), env: { PATH: search, LC_ALL: "C" }, timeout: 2000, maxBuffer: 8192,
      })
      const version = stdout.match(/\b(?:v|go)?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)\b/)?.[1]
      return version ? [[tool, version]] : []
    } catch { return [] }
  })).then(rows => Object.fromEntries(rows.flat()) as Record<string, string>)
  cachedTools = {search, expires:Date.now() + 60_000, versions}
  return versions
}

export async function captureEnvironment(root: string, copied: readonly string[], denied: (p: string) => unknown) {
  const machine = toolVersions(root)
  const macVersion = process.platform === "darwin" ? exec("/usr/bin/sw_vers", ["-productVersion"], {env:{LC_ALL:"C"},timeout:1000})
    .then(({stdout}) => /^\d+(?:\.\d+)+$/.test(stdout.trim()) ? stdout.trim() : undefined, () => undefined) : undefined
  const paths = await gitBytes({ root, gitDir: hostRepoPath(root) }, "list_environment_files", [
    "--work-tree=" + root, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--",
    ":(icase,glob)**/.env", ":(icase,glob)**/.env.*", ":(icase,glob)**/.envrc",
  ]).catch(() => Buffer.alloc(0))
  const envFiles: { path: string; variables: string[]; partial?: true }[] = []
  const canonical = await realpath(root)
  for (const file of [...new Set([...copied, ...paths.toString("utf8").split("\0")])].sort()) {
    if (!safeRelativePath(file) || file.split("/").includes(".agent-duel") || !isEnvironmentFile(file) || denied(path.posix.join(path.posix.dirname(file), "placeholder"))) continue
    const target = path.join(canonical, file)
    if (await realpath(target).catch(() => "") !== target) continue
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
    if (!handle) continue
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) continue
      // Bound reads of unusually large dotenv files. Drop an incomplete final line.
      const buffer = Buffer.alloc(Math.min(256 * 1024, stat.size))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      let value = buffer.toString("utf8", 0, bytesRead)
      if (bytesRead < stat.size) value = value.slice(0, Math.max(0, value.lastIndexOf("\n")))
      const { variables, complete } = readAssignments(value)
      envFiles.push({ path: file, variables, ...(!complete || bytesRead < stat.size ? {partial: true as const} : {}) })
    } catch { /* An unreadable file contributes no keys. */ }
    finally { await handle.close() }
  }
  const cpus = os.cpus()
  return { os: { platform: os.platform(), release: os.release(), productVersion: await macVersion, arch: os.arch() },
    processor: { model: cpus[0]?.model, logicalCores: cpus.length }, tools: await machine, envFiles }
}
export type BattleEnvironment = Awaited<ReturnType<typeof captureEnvironment>>
