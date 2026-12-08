import path from "node:path"
import { literalSetupCommands } from "../path-command"
import type { ClassifiedOmission } from "./classification"

export const nodeLocks = [
  "npm-shrinkwrap.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]

function lockedInstall(words: string[], lock: string) {
  const [tool, verb, ...flags] = words
  if (lock === "package-lock.json" || lock === "npm-shrinkwrap.json")
    return (
      tool === "npm" &&
      verb === "ci" &&
      flags.every((flag) => ["--offline", "--prefer-offline", "--no-audit", "--no-fund"].includes(flag))
    )
  if (lock === "yarn.lock")
    return (
      tool === "yarn" &&
      verb === "install" &&
      flags.length === 1 &&
      ["--immutable", "--frozen-lockfile"].includes(flags[0]!)
    )
  return (
    tool === (lock === "pnpm-lock.yaml" ? "pnpm" : "bun") &&
    verb === "install" &&
    flags.length === 1 &&
    flags[0] === "--frozen-lockfile"
  )
}

type ReadText = (relative: string) => Promise<string | undefined>

function pinnedRequirements(source?: string) {
  const lines = source
    ?.split(/\r?\n/)
    .map((line) => line.replace(/\s*#.*$/, "").trim())
    .filter(Boolean)
  return !!lines?.length && lines.every((line) => /^[a-z0-9][\w.-]*(?:\[[\w.,-]+\])?==[a-z0-9][\w.+!-]*$/i.test(line))
}

/** A literal output path in a supported invocation. Other project commands retain their outputs. */
function outputPath(word: string | undefined, cwd: string, target: string) {
  if (!word || word.startsWith("-") || path.posix.isAbsolute(word)) return false
  const output = path.posix.normalize(path.posix.join(cwd, word)).replace(/\/$/, "")
  return output === target || output.startsWith(target + "/")
}

async function producesOutput(source: string, cwd: string, target: string, hasViteConfig: boolean) {
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const commands = await literalSetupCommands(line)
    for (const [tool, ...args] of commands ?? []) {
      if (args.some((flag) => ["--help", "--version", "--dry-run", "--noEmit"].includes(flag))) continue
      if (tool === "vite" && args[0] === "build") {
        const index = args.indexOf("--outDir")
        if (index !== -1 && outputPath(args[index + 1], cwd, target)) return true
        if (args.length === 1 && !hasViteConfig && path.posix.join(cwd, "dist") === target) return true
      }
      if (tool === "cp" || tool === "install") {
        const operands = args.filter((arg) => !arg.startsWith("-"))
        if (
          operands.length === 2 &&
          args.every((arg) => !arg.startsWith("-") || /^-[rpRf]+$/.test(arg)) &&
          outputPath(operands[1], cwd, target)
        ) {
          const dest = path.posix.join(cwd, operands[1]!)
          if (dest !== target || (tool === "cp" && args.some((arg) => /^-[rpRf]*[rR]/.test(arg)))) return true
        }
      }
      if (["tsc", "esbuild", "rollup"].includes(tool!)) {
        for (const [i, arg] of args.entries()) {
          if (
            ["--outdir", "--outfile", "--dir", "--file"].includes(arg.toLowerCase()) &&
            outputPath(args[i + 1], cwd, target)
          )
            return true
          if (/^--(?:outdir|outfile|dir|file)=/i.test(arg) && outputPath(arg.slice(arg.indexOf("=") + 1), cwd, target))
            return true
        }
      }
    }
    // Recognize literal writes used by small project generators. Dynamic expressions and
    // mere mentions of a directory (including mkdir by itself) provide no output evidence.
    const redirected = /^(?:printf|echo|cat)\s+[^;&|\n]*?\s+>{1,2}\s*["']?([^"'\s;|&<>]+)["']?$/.exec(line)
    if (outputPath(redirected?.[1], cwd, target)) return true
    const literalWrite =
      /^(?:(?:await\s+)?(?:fs\.)?(?:writeFile|writeFileSync)\(\s*["']([^"']+)["']\s*,|(?:with\s+)?open\(\s*["']([^"']+)["']\s*,\s*["'](?:w|a)b?["']|(?:pathlib\.)?Path\(\s*["']([^"']+)["']\s*\)\.write_(?:bytes|text)\()/.exec(
        line,
      )
    if (literalWrite && outputPath(literalWrite[1] ?? literalWrite[2] ?? literalWrite[3], cwd, target)) return true
  }
  return false
}

export async function restoreCommandValid(
  entry: ClassifiedOmission,
  locks: readonly string[],
  read: ReadText,
  list: (dir: string) => Promise<readonly { name: string }[] | undefined>,
) {
  const commands = await literalSetupCommands(entry.script)
  if (!commands?.length) return false
  const cited = new Set(entry.evidence.map((file) => file.path))
  const nodeModules = path.posix.basename(entry.path) === "node_modules"
  const venv = entry.category === "virtual_environment" || [".venv", "venv"].includes(path.posix.basename(entry.path))
  let cwd = "."
  let produced = false
  let installed = false
  let createdVenv = false
  for (const [program, ...args] of commands) {
    if (!program) return false
    const [action] = args
    if (program === "cd" && args.length === 1 && action && !path.posix.isAbsolute(action) && !action.startsWith("-")) {
      cwd = path.posix.join(cwd, action).replace(/\/$/, "") || "."
      if (cwd === ".." || cwd.startsWith("../")) return false
      continue
    }
    if (program === "set" && args.length === 1 && /^-[eu]+$/.test(action ?? "")) continue
    if (nodeModules) {
      if (
        !cited.has(path.posix.join(cwd, "package.json")) ||
        !locks.some(
          (lock) =>
            path.posix.dirname(lock) === cwd &&
            cited.has(lock) &&
            lockedInstall([program, ...args], path.posix.basename(lock)),
        )
      )
        return false
      installed = true
      continue
    }
    if (venv) {
      if (
        !createdVenv &&
        /^python3?$/.test(program) &&
        args.length === 3 &&
        action === "-m" &&
        args[1] === "venv" &&
        path.posix.join(cwd, args[2]!) === entry.path
      ) {
        createdVenv = true
        continue
      }
      const executable = path.posix.join(cwd, program)
      const pip = executable === entry.path + "/bin/pip" || executable === entry.path + "/bin/pip3"
      const python = executable === entry.path + "/bin/python" || executable === entry.path + "/bin/python3"
      const install = pip ? args : python && action === "-m" && args[1] === "pip" ? args.slice(2) : []
      if (!createdVenv || install.length !== 3 || install[0] !== "install" || install[1] !== "-r") return false
      const requirements = path.posix.join(cwd, install[2]!)
      if (!cited.has(requirements) || !pinnedRequirements(await read(requirements))) return false
      installed = true
      continue
    }
    if (entry.category !== "cache" && entry.category !== "build_output") return false
    let body: string | undefined
    if (/^(?:npm|pnpm|yarn|bun)$/.test(program) && action === "run" && args.length === 2) {
      const manifest = path.posix.join(cwd, "package.json")
      if (!cited.has(manifest)) return false
      const pkg = JSON.parse((await read(manifest)) ?? "{}")
      body = pkg.scripts?.[args[1]!]
    } else {
      const interpreter = ["sh", "bash", "python", "python3", "node", "ruby", "perl"].includes(program)
      const file = interpreter ? action : program.startsWith("./") ? program : undefined
      if (!file || file.startsWith("-") || path.posix.isAbsolute(file)) return false
      const script = path.posix.join(cwd, file)
      if (!cited.has(script)) return false
      body = await read(script)
    }
    const names = await list(cwd === "." ? "" : cwd)
    if (
      typeof body !== "string" ||
      !(await producesOutput(body, cwd, entry.path, !names || names.some((item) => /^vite\.config\./.test(item.name))))
    )
      return false
    produced = true
  }
  return nodeModules || venv ? installed : produced
}
