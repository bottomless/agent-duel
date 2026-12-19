import { realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Language, Parser, type Node } from "web-tree-sitter"
import { lazy } from "@/util/lazy"
import { DIRECTORY as SHELL_OUTPUT } from "@opencode/core/shell"
import { ShellScan } from "@opencode/core/shell/scan"
import { ShellSelect } from "@opencode/core/shell/select"
import { DIRECTORY as TOOL_OUTPUT } from "@opencode/core/tool-output"
import type { Permission } from "@opencode/schema/permission"
import { Global } from "@opencode/util/global"
import type { Types } from "effect"

const ACTION = "external_directory"
const GLOB_SUFFIX = path.sep + "*"

/**
 * "Ask before tools" must ask before a tool leaves the project. OpenCode 2.0 documents `ask` as the
 * built-in default for `external_directory`, but its default agent rules start with `* allow`, which
 * matches it first (upstream #54524). Put the rule back at the agent level, so it reaches chats that
 * already exist and their subagents, and it stays below a user's configured rules and a contestant's
 * sandbox, which comes from the session. Auto Accept answers the request in the daemon.
 */
export function askOutsideProject(rules: Types.DeepMutable<Permission.Ruleset>) {
  // Explore is the one built-in agent that allows it outright, and its shell can write.
  const explicit = rules.findLast((rule) => rule.action === ACTION && rule.resource === "*")
  if (explicit) {
    if (explicit.effect === "allow") explicit.effect = "ask"
    return
  }
  const fallback = rules.findLastIndex((rule) => rule.action === "*" && rule.resource === "*")
  if (fallback < 0 || rules[fallback].effect !== "allow") return
  rules.splice(fallback + 1, 0, { action: ACTION, resource: "*", effect: "ask" })
}

function spellings(directory: string) {
  try {
    return [directory, realpathSync(directory)]
  } catch {
    return [directory]
  }
}

/**
 * A Windows network path (`\\server\share\...`, also written `//server/share` or `\\?\UNC\...`). Windows answers
 * a lookup on one only after it has tried the host, and a host that drops the connection holds the caller for
 * about 21 s. The path checks run on the engine's only thread, so one such lookup stopped every chat (2026-12).
 */
export function isNetworkPath(target: string, platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32") return false
  return /^\\\\(?:[?.]\\UNC\\|(?![?.]\\))/i.test(path.win32.resolve(target))
}

export function resolveExistingPrefix(target: string): string {
  // Taken as written: it never lands inside a project on a local disk, so it stays outside without a lookup.
  if (isNetworkPath(target)) return path.resolve(target)
  const parent = path.dirname(target)
  // fs.realpath normalizes `..` before following links. Resolve its parent first instead.
  if (target.split(path.sep).includes("..")) return path.resolve(resolveExistingPrefix(parent), path.basename(target))
  try {
    return realpathSync(target)
  } catch {
    // A write's leaf (and some parents) may not exist yet, but an ancestor can still be a symlink.
    if (parent === target) return target
    return path.join(resolveExistingPrefix(parent), path.basename(target))
  }
}

function contains(directory: string, target: string) {
  const relative = path.relative(directory, target)
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

/**
 * Directories the agent's own work puts files in. It has to open them to read long tool output, a
 * background command's output, a skill, its plan, or an upload the user attached, so they never ask.
 */
function trustedDirectories(skillFiles: readonly string[]) {
  const home = process.env.PASEO_HOME?.trim() || path.join(Global.Path.home, ".paseo")
  return [
    path.join(Global.Path.data, TOOL_OUTPUT),
    path.join(Global.Path.data, SHELL_OUTPUT),
    Global.Path.tmp,
    "/tmp",
    "/var/tmp",
    path.join(Global.Path.home, ".opencode", "plan"),
    path.join(home, "uploads"),
    ...skillFiles.map((file) => path.dirname(file)),
  ].flatMap(spellings)
}

export function isTrusted(resources: readonly string[], skillFiles: readonly string[]) {
  const trusted = trustedDirectories(skillFiles)
  return resources.every((resource) => {
    const directory = resource.endsWith(GLOB_SUFFIX) ? resource.slice(0, -GLOB_SUFFIX.length) : resource
    return trusted.some((root) => contains(root, directory))
  })
}

// Commands that only read their arguments. A redirect on one still counts as a write.
const READS = new Set([
  "[",
  "cat",
  "diff",
  "echo",
  "file",
  "grep",
  "head",
  "ls",
  "printf",
  "pwd",
  "rg",
  "stat",
  "tail",
  "test",
  "wc",
  "which",
])

// Git is not a reader as a whole: aliases, configuration and output/helper flags can write.
function gitRead(words: readonly string[]) {
  if (path.basename(words[0] ?? "") !== "git") return false
  if (
    words.some((word) =>
      /^(?:-c.*|--(?:config-env|exec-path|git-dir|work-tree|output|ext-diff|textconv)(?:=.*)?|-o.*)$/.test(word),
    )
  )
    return false
  let index = 1
  while (words[index] === "-C" && words[index + 1]) index += 2
  const command = words[index]
  const args = words.slice(index + 1)
  if (command === "branch") return args.length === 1 && args[0] === "--show-current"
  if (command === "remote") return args.length === 1 && args[0] === "-v"
  return ["log", "status", "rev-parse", "show", "diff", "ls-files"].includes(command)
}

function gitDirectories(words: readonly string[], cwd: string) {
  const directories = [cwd]
  for (let index = 1; words[index] === "-C" && words[index + 1]; index += 2)
    directories.push(path.resolve(directories.at(-1)!, expandHome(words[index + 1])))
  return directories
}
// Track directory changes before reading the next command in this shell scope.
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const SHELLS = new Set(["bash", "csh", "tcsh", "dash", "eval", "fish", "ksh", "sh", "xargs", "zsh"])
const INTERPRETERS = new Set([
  "bun",
  "deno",
  "lua",
  "node",
  "nodejs",
  "perl",
  "php",
  "python",
  "python2",
  "python3",
  "ruby",
])
// A lone `/` is an operand or a separator to these, not the root directory.
const SLASH_AS_TEXT = new Set(["awk", "bc", "cut", "expr", "tr"])
// Text for humans or for a search. These values name no file.
const TEXT_FLAGS = new Set(["-S", "-G", "-b", "-m", "-t", "--author", "--body", "--grep", "--message", "--title"])
const QUOTED_PATH = /(['"`])((?:~\/|\.\.\/|\/)[^'"`\n]*)\1/g
const TOKEN_BREAK = /[\s=<>(),;|&'"`]+/
const PATH_FLAGS: Record<string, string> = {
  curl: "oDK",
  wget: "OP",
  tar: "CfT",
  install: "t",
  gcc: "o",
  cc: "o",
  clang: "o",
}
// File commands whose short options are switches (`rm -rf`) except the ones listed, which take a path
// or part of one (a backup prefix, patch's backup suffix, a macOS `mktemp -t` prefix).
const FILE_PATH_FLAGS: Record<string, string> = {
  chgrp: "",
  chmod: "",
  chown: "",
  mkdir: "",
  mkfifo: "",
  mknod: "",
  mktemp: "pt",
  mv: "t",
  patch: "oidrBYz",
  rm: "",
  rmdir: "",
  shred: "",
  tee: "",
  touch: "r",
  truncate: "r",
  unlink: "",
}

/** Device files a shell may name. They are not paths on disk; on Windows they would resolve to `C:\dev\...`. */
export const DEVICE_PATH = /^\/dev\/(?:null|std(?:in|out|err)|fd\/\d+)$/

/**
 * On Windows a contestant's shell is Git Bash, which spells `C:\Users\...` as `/c/Users/...` and the
 * user's temp directory as `/tmp`, so `$TMPDIR` reads as `/tmp/opencode/arena/...`. Read as Windows
 * paths, those would land in `C:\c\...` or `C:\tmp\...`. Other words stay as written.
 */
export function windowsShellPath(word: string) {
  if (process.platform !== "win32") return word
  const drive = /^\/([a-zA-Z])(?=\/|$)(.*)$/.exec(word)
  if (drive) return path.win32.join(`${drive[1].toUpperCase()}:\\`, drive[2])
  const tmp = /^\/tmp(?=\/|$)(.*)$/.exec(word)
  if (tmp) return path.win32.join(os.tmpdir(), tmp[1])
  return word
}

function expandHome(word: string) {
  const expanded = word.replace(/\$(?:HOME\b|\{HOME\})/g, Global.Path.home)
  if (expanded === "~") return Global.Path.home
  return expanded.startsWith("~/") ? path.join(Global.Path.home, expanded.slice(2)) : expanded
}

/** An absolute path, a path from home, or one with a `..` segment. A lone `/` is the caller's call. */
function looksOutside(word: string) {
  if (word.startsWith("/") || word === "~" || word.startsWith("~/")) return word !== "/"
  return word.split("/").includes("..")
}

/** The paths in text that a shell or an interpreter will read as code, so words cannot be trusted. */
function codePaths(text: string, slashIsPath: boolean) {
  const found: string[] = []
  const rest = text.replace(QUOTED_PATH, (_match, _quote: string, literal: string) => {
    if (literal !== "/" || slashIsPath) found.push(literal)
    return " "
  })
  for (const token of rest.split(TOKEN_BREAK)) {
    if (looksOutside(token) || (slashIsPath && token === "/")) found.push(token)
  }
  // The end of a string: `os.system('rm -rf /')`.
  if (/\s\/['"`]/.test(rest)) found.push("/")
  return found
}

/** Whether this word is the program of a sed or awk command, and not a file for it to work on. */
function isScript(name: string, words: readonly string[], index: number) {
  if (name !== "sed" && name !== "awk") return false
  if (words.includes("-f") || words.includes("--file")) return false
  if (name === "sed" && words.some((value) => value === "-e" || value === "--expression"))
    return words[index - 1] === "-e" || words[index - 1] === "--expression"
  const valued = name === "awk" ? ["-F", "-v"] : []
  const script = words.findIndex(
    (value, at) => at > 0 && value !== "" && !value.startsWith("-") && !valued.includes(words[at - 1]),
  )
  return index === script
}

/** The paths a sed or awk program can write to. Its patterns are not paths; `w` and `>` targets are. */
function scriptPaths(name: string, script: string) {
  if (name === "awk") return /[>|]|system|getline/.test(script) ? codePaths(script, false) : []
  const commands = script
    .replace(/(^|[;{}\s])s(.)(?:\\.|(?!\2).)*\2(?:\\.|(?!\2).)*\2[gip\d]*/g, "$1")
    .replace(/(^|[;{,])\/(?:\\.|[^/])*\/I?/g, "$1")
    .replace(/(^|[;{,])\/(?:\\.|[^/])*\/I?/g, "$1")
  return /^[\s\d,;$!{}pdqnNgGhHxPD=-]*$/.test(commands) ? [] : codePaths(commands.replace(/\bw(?=\/)/g, "w "), false)
}

/** The parts of a command word that can name a path: `--out=/x`, `-o/x`, `/a:/b`, `a,/b`. */
function wordParts(word: string, name: string) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return word.toLowerCase().startsWith("file://") ? [word.slice(7)] : []
  // A path-taking short option ends the flag cluster; everything after it is its value.
  let attached = /^-[A-Za-z](.+)$/.exec(word)?.[1]
  if (word.startsWith("-") && !word.startsWith("--") && PATH_FLAGS[name]) {
    const at = [...word.slice(1)].findIndex((letter) => PATH_FLAGS[name].includes(letter))
    if (at >= 0) attached = word.slice(at + 2)
  }
  const fileFlags = FILE_PATH_FLAGS[name]
  if (word.startsWith("-") && !word.startsWith("--") && fileFlags !== undefined) {
    const switches = /^-([A-Za-z]*)/.exec(word)![1]
    const at = Array.from(switches).findIndex((letter) => fileFlags.includes(letter))
    attached = at >= 0 ? word.slice(at + 2) : undefined
    // The suffix goes on the end of the file name, so it can only leave the folder through a `/`, or a `\`
    // in Git Bash on Windows.
    if (name === "patch" && switches[at] === "z" && !/[/\\]/.test(attached ?? "")) attached = undefined
  }
  const separators = word.match(/[=,:]/g) ?? []
  const pieces = separators.length ? word.split(/[=,:]/) : []
  return [
    word,
    ...(attached ? [attached] : []),
    ...pieces.flatMap((piece, at) => (at > 0 ? urlPiece(pieces[at - 1], separators[at - 1], piece) : [piece])),
  ]
}

/**
 * A URL inside a word (`--url=https://host/a`, `fetch('https://host/a')`), split at its `:`, leaves `//host/a`. That
 * names no file, and Windows reads it as a network share. The whole word is still checked as a path. A `file:` URL
 * keeps its path. A one-letter scheme is a drive (`C://x`), and a `..` segment keeps the piece: a program that takes
 * the word as a path climbs out of the folder with it.
 */
function urlPiece(before: string, separator: string, piece: string): string[] {
  if (separator !== ":" || !piece.startsWith("//")) return [piece]
  const scheme = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]+$/.exec(before)?.[0]
  if (!scheme) return [piece]
  if (scheme.toLowerCase() === "file") return [piece]
  if (!/^\/\/[A-Za-z0-9[]/.test(piece) || piece.split(/[\\/]/).includes("..")) return [piece]
  return []
}

function executableWords(words: readonly string[]): readonly string[] {
  const name = path.basename(words[0] ?? "")
  if (!["sudo", "env", "command", "builtin", "exec"].includes(name)) return words
  const valued: Record<string, readonly string[]> = {
    sudo: ["-u", "-g", "-h", "-p", "-C", "-T", "--user", "--group", "--host", "--prompt"],
    env: ["-u", "-C", "--unset", "--chdir"],
    exec: ["-a"],
  }
  let index = 1
  for (; index < words.length; index++) {
    const word = words[index]
    if (word === "--") {
      index++
      break
    }
    if (valued[name]?.includes(word)) {
      index++
      continue
    }
    if (word.startsWith("-") || /^[A-Za-z_][A-Za-z_0-9]*=/.test(word)) continue
    break
  }
  return executableWords(words.slice(index))
}

/**
 * `--` ends the options, so a later word that starts with `-` is still a file (`rm -rf -- -x`). It can also be
 * an option for the program a command runs (`npm run build -- -o/out`), so callers read it as an option too.
 */
function dashOperand(words: readonly string[], index: number) {
  const end = words.indexOf("--")
  return end >= 0 && index > end && words[index].startsWith("-") ? [words[index]] : []
}

function wordPaths(input: readonly string[], skip: ReadonlySet<number> = new Set()) {
  const words = executableWords(input)
  const name = path.basename(words[0] ?? "")
  const found: string[] = []
  for (let index = 1; index < words.length; index++) {
    if (skip.has(index)) continue
    const word = words[index]
    found.push(...dashOperand(words, index))
    if (name === "git" || name === "gh") {
      const flag = word.startsWith("--") ? word.split("=")[0] : word.slice(0, 2)
      if (TEXT_FLAGS.has(flag) && word.length > flag.length) continue
      if (TEXT_FLAGS.has(words[index - 1])) continue
    }
    if (name === "sed" && /^(?:-e|--expression=).+/.test(word)) {
      found.push(...scriptPaths(name, word.replace(/^(?:-e|--expression=)/, "")))
      continue
    }
    if (isScript(name, words, index)) {
      found.push(...scriptPaths(name, word))
      continue
    }
    for (const part of wordParts(word, name)) {
      if (part === "/" && SLASH_AS_TEXT.has(name)) continue
      if (!part.startsWith("-")) found.push(part)
    }
  }
  return found
}

/**
 * A battle contestant's shell is checked for the files it writes, not for every word that could be a
 * path. Only these forms write: redirects (see `shellPaths`), the operands of file commands, the
 * destination of a copy, in-place edits, and the values of output flags. Every other operand is a
 * read, so a URL, a JSON body, or a `sed -n` of a log does not count as a write. A script that an
 * interpreter runs (`node -e`, `python3 x.py`) is not read for paths: its writes are not visible in
 * the command text, and guessing them refused safe commands (bench 2026-11-06).
 */
type Operand = readonly [word: string, operation: "read" | "write"]

const WRITERS = new Set(Object.keys(FILE_PATH_FLAGS))
// Every operand but the destination is a read.
const COPIES = new Set(["cp", "install", "ln", "rsync", "scp"])
const FIND_WRITES = ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf"]
const COMPILER_OUTPUT = ["-o"]
const PIP_OUTPUT = ["--target", "-t", "--prefix", "--root", "--cache-dir", "--src"]
// The values of these flags are files or directories the program writes.
const WRITE_FLAGS: Record<string, readonly string[]> = {
  curl: [
    "-o",
    "--output",
    "-D",
    "--dump-header",
    "-c",
    "--cookie-jar",
    "--trace",
    "--trace-ascii",
    "--stderr",
    "--output-dir",
  ],
  wget: ["-O", "--output-document", "-o", "--output-file", "-a", "--append-output", "-P", "--directory-prefix"],
  cc: COMPILER_OUTPUT,
  gcc: COMPILER_OUTPUT,
  "g++": COMPILER_OUTPUT,
  clang: COMPILER_OUTPUT,
  "clang++": COMPILER_OUTPUT,
  go: COMPILER_OUTPUT,
  rustc: ["-o", "--out-dir"],
  javac: ["-d"],
  tsc: ["--outDir", "--outFile", "--out"],
  esbuild: ["--outfile", "--outdir"],
  sort: ["-o", "--output"],
  unzip: ["-d"],
  npm: ["--prefix", "--cache"],
  pnpm: ["--dir", "-C", "--store-dir"],
  yarn: ["--cwd", "--cache-folder", "--modules-folder"],
  bun: ["--cwd", "--cache-dir"],
  pip: PIP_OUTPUT,
  pip3: PIP_OUTPUT,
}

/** The indexes of the values of `flags`: `-o x`, `--output x`, `--output=x`, `-ox`, `-sSo x`. */
function flagValues(words: readonly string[], flags: readonly string[]) {
  const values = new Map<number, string>()
  for (let index = 1; index < words.length; index++) {
    const word = words[index]
    for (const flag of flags) {
      if (word === flag && index + 1 < words.length) {
        values.set(index + 1, words[index + 1])
        index++
        break
      }
      if (flag.startsWith("--")) {
        if (word.startsWith(flag + "=")) {
          values.set(index, word.slice(flag.length + 1))
          break
        }
        continue
      }
      if (word.startsWith("--") || !word.startsWith("-") || flag.length !== 2) continue
      const letter = flag[1]
      if (new RegExp(`^-[A-Za-z]*${letter}$`).test(word) && index + 1 < words.length) {
        values.set(index + 1, words[index + 1])
        index++
        break
      }
      if (word.startsWith(flag) && word.length > 2) {
        values.set(index, word.slice(2))
        break
      }
    }
  }
  return values
}

function operands(words: readonly string[], operation: "read" | "write", skip?: ReadonlySet<number>): Operand[] {
  return wordPaths(words, skip).map((word) => [word, operation] as const)
}

function flagOperands(words: readonly string[], flags: readonly string[]): Operand[] {
  const values = flagValues(words, flags)
  return [
    ...[...values.values()].map((word) => [word, "write"] as const),
    ...operands(words, "read", new Set(values.keys())),
  ]
}

function copyOperands(words: readonly string[]): Operand[] {
  const found = wordPaths(words)
  const targetFlag = words.findIndex((word) => word === "-t" || word === "--target-directory")
  const attachedTarget = words.find((word) => word.startsWith("--target-directory=") || /^-t.+/.test(word))
  let destination = found.at(-1)
  if (attachedTarget) destination = attachedTarget.replace(/^(?:--target-directory=|-t)/, "")
  if (targetFlag >= 0) destination = words[targetFlag + 1]
  return found.map((word) => [word, word === destination ? "write" : "read"] as const)
}

// `sed -n '1,9p' file` reads its file. `-i` edits it. A `w` command in the script writes.
function sedOperands(words: readonly string[]): Operand[] {
  const inPlace = words.some((word) => /^-[nErsuzl]*i/.test(word) || /^--in-place(?:=|$)/.test(word))
  const found: Operand[] = []
  for (let index = 1; index < words.length; index++) {
    const word = words[index]
    for (const part of dashOperand(words, index)) found.push([part, inPlace ? "write" : "read"])
    if (/^(?:-e|--expression=).+/.test(word)) {
      for (const target of scriptPaths("sed", word.replace(/^(?:-e|--expression=)/, ""))) found.push([target, "write"])
      continue
    }
    if (isScript("sed", words, index)) {
      for (const target of scriptPaths("sed", word)) found.push([target, "write"])
      continue
    }
    if (word.startsWith("-")) continue
    for (const part of wordParts(word, "sed")) found.push([part, inPlace ? "write" : "read"])
  }
  return found
}

// `perl -pi -e 's/a/b/' file` edits its file. Without `-i`, perl and ruby read their files.
function inPlaceOperands(words: readonly string[]): Operand[] {
  const inPlace = words.some((word) => /^-[^-eEI]*i/.test(word))
  const found: Operand[] = []
  let code = false
  for (let index = 1; index < words.length; index++) {
    const word = words[index]
    for (const part of dashOperand(words, index)) found.push([part, inPlace ? "write" : "read"])
    if (/^-[A-Za-z0-9]*[eE]$/.test(word)) {
      code = true
      index++
      continue
    }
    if (word.startsWith("-")) continue
    // Without -e, the first operand is the script itself.
    const script = !code && !found.length && !inPlace
    for (const part of wordParts(word, path.basename(words[0])))
      found.push([part, inPlace && !script ? "write" : "read"])
  }
  return found
}

function tarOperands(words: readonly string[]): Operand[] {
  const clusters = words
    .slice(1)
    .filter((word, index) => /^-[A-Za-z]+$/.test(word) || (index === 0 && /^[A-Za-z]+$/.test(word)))
  const letters = clusters.join("").replaceAll("-", "")
  const extract = /x/.test(letters) || words.some((word) => word === "--extract" || word === "--get")
  const create =
    /[cruA]/.test(letters) || words.some((word) => /^--(?:create|append|update|concatenate|catenate)$/.test(word))
  const writes = new Map<number, string>()
  if (extract) for (const [index, value] of flagValues(words, ["-C", "--directory"])) writes.set(index, value)
  if (create) {
    for (const [index, value] of flagValues(words, ["-f", "--file"])) writes.set(index, value)
    // `tar czf out.tgz src`: the archive follows the cluster that holds `f`.
    const cluster = words.findIndex((word, index) => index > 0 && clusters.includes(word) && word.includes("f"))
    if (cluster > 0 && cluster + 1 < words.length) writes.set(cluster + 1, words[cluster + 1])
  }
  return [
    ...[...writes.values()].map((word) => [word, "write"] as const),
    ...operands(words, "read", new Set(writes.keys())),
  ]
}

/** What each operand of one battle command does to it. `words` is already unwrapped (`sudo`, `env`). */
function battleOperands(words: readonly string[]): Operand[] {
  const program = path.basename(words[0] ?? "")
  if (READS.has(program) || gitRead(words)) return operands(words, "read")
  if (program === "git") return operands(words, "write")
  if (program === "find") return operands(words, words.some((word) => FIND_WRITES.includes(word)) ? "write" : "read")
  if (WRITERS.has(program)) return operands(words, "write")
  if (COPIES.has(program)) return copyOperands(words)
  if (program === "sed") return sedOperands(words)
  if (program === "perl" || program === "ruby") return inPlaceOperands(words)
  if (program === "tar") return tarOperands(words)
  if (program === "dd")
    return words.slice(1).flatMap((word): Operand[] => {
      if (word.startsWith("of=")) return [[word.slice(3), "write"]]
      if (word.startsWith("if=")) return [[word.slice(3), "read"]]
      return []
    })
  if (program === "zip") {
    const found = wordPaths(words)
    return found.map((word, index) => [word, index === 0 ? "write" : "read"] as const)
  }
  const flags = WRITE_FLAGS[program]
  if (flags) return flagOperands(words, flags)
  return operands(words, "read")
}

// A word the shell computes at run time (a substitution inside it). The battle split passes it over like a
// variable's value; a `cd` to it leaves the directory unknown.
const UNREADABLE = "\u0000"

/** The dialect Core's scanner reads a contestant's command in: that of the shell its shell tool runs it with. */
function shellDialect(): ShellScan.Dialect {
  const name = ShellSelect.name(ShellSelect.resolve({ priority: "compat" }))
  return name === "bash" || name === "zsh" ? name : "posix"
}

const parser = lazy(async () => {
  const { default: runtime } = await import("web-tree-sitter/tree-sitter.wasm" as string, { with: { type: "wasm" } })
  // A Windows path (`C:\...`, `B:\~BUN\...` in the compiled engine) would parse as a URL with a drive
  // letter for its scheme; see `resolveWasm` in tool/shell.ts.
  const resolve = (asset: string) => {
    if (asset.startsWith("file://")) return fileURLToPath(asset)
    if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
    return fileURLToPath(new URL(asset, import.meta.url))
  }
  await Parser.init({ locateFile: () => resolve(runtime) })
  const { default: grammar } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const instance = new Parser()
  instance.setLanguage(await Language.load(resolve(grammar)))
  return instance
})

// Expand literal brace alternatives without executing shell code. Quoted braces stay literal.
function alternatives(raw: string, budget = 64): string[] | undefined {
  if (budget <= 0) return undefined
  let quote = ""
  let start = -1
  let depth = 0
  const cuts: number[] = []
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    if (char === "\\" && quote !== "'") {
      index++
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "{") {
      if (depth++ === 0) start = index
      continue
    }
    if (char === "," && depth === 1) cuts.push(index)
    if (char !== "}" || depth === 0 || --depth !== 0) continue
    if (!cuts.length) continue
    const bounds = [start, ...cuts, index]
    const result: string[] = []
    for (let at = 1; at < bounds.length; at++) {
      const next = alternatives(
        raw.slice(0, start) + raw.slice(bounds[at - 1] + 1, bounds[at]) + raw.slice(index + 1),
        budget - result.length - 1,
      )
      if (!next) return undefined
      result.push(...next)
    }
    return result
  }
  return [raw]
}

function literalWords(raw: string): string[] | undefined {
  const expanded = alternatives(raw)
  if (!expanded) return undefined
  const words: string[] = []
  for (const text of expanded) {
    const scan = ShellScan.scan(`echo ${text}`, "bash")
    if (scan.kind !== "scanned" || scan.commands[0]?.words.length !== 2) return undefined
    words.push(scan.commands[0].words[1])
  }
  return words
}

interface DirectoryFlow {
  success: string[]
  failure: string[]
}

function after(flow: DirectoryFlow) {
  return [...new Set([...flow.failure, ...flow.success])]
}

/**
 * Walk shell scopes and redirects, without running code or resolving computed path values.
 *
 * Battle off (`all`) asks about whatever it cannot read, as `/`. A battle (`read`, `write`) checks what it can
 * read and lets the rest run: a command tree-sitter-bash cannot parse is read again by Core's scanner in the
 * dialect of the shell that runs it (`dialect`, else the one Core's shell tool picks), and when neither reads it
 * whole, the parts tree-sitter-bash reads around its error are still checked. The rest is broken shell the shell
 * itself rejects or syntax both scanners miss. Refusing those told the model that it wrote to a `/` it never
 * named (production 2026-11).
 */
export async function shellPaths(
  command: string,
  cwd: string,
  access: "all" | "read" | "write" = "all",
  dialect?: ShellScan.Dialect,
) {
  const battle = access !== "all"
  const paths = new Set<string>(access === "write" ? [] : [cwd + "/"])
  const add = (word: string, base: string, directory = false, operation: "read" | "write" = "write") => {
    if (access !== "all" && access !== operation) return
    if (word === UNREADABLE) return
    const expanded = windowsShellPath(expandHome(word))
    // Variables and computed path values are intentionally outside this policy.
    if (expanded.includes("$") || expanded.includes("`")) return
    if (DEVICE_PATH.test(expanded)) {
      paths.add(expanded)
      return
    }
    const resolved = resolveExistingPrefix(path.isAbsolute(expanded) ? expanded : `${base}/${expanded}`)
    paths.add((directory || expanded.endsWith("/")) && resolved !== "/" ? resolved + "/" : resolved)
  }
  const unreadable = () => {
    if (!battle) paths.add("/")
  }
  const read = (node: Node) => {
    const words = literalWords(node.text)
    if (words) return words
    if (access !== "all") return [UNREADABLE]
    unreadable()
    return []
  }
  const redirects = (nodes: readonly Node[], base: string) => {
    for (const node of nodes) {
      const operator = node.children.find((child) => child && /^(?:[&]?>>?|>\||>&|<>|<|<&)$/.test(child.text))?.text
      if (!operator) continue
      const input = operator === "<" || operator === "<&"
      if (input && access === "all") continue
      const targets = node.childrenForFieldName("destination").filter((child): child is Node => child !== null)
      if (!targets.length) {
        unreadable()
        continue
      }
      for (const target of targets) {
        if ((operator === ">&" || operator === "<&") && /^(?:\d+|-)$/.test(target.text)) continue
        for (const word of read(target)) {
          add(word, base, false, input ? "read" : "write")
          if (operator === "<>") add(word, base, false, "read")
        }
      }
    }
  }
  // The directories a literal `cd` moves each base to; undefined for a computed target, which leaves them unknown.
  const changeDirectory = (words: readonly string[], initial: readonly string[]) => {
    const target = words.slice(1).find((word) => !word.startsWith("-")) ?? Global.Path.home
    if (target === UNREADABLE || /[$`]/.test(target)) return undefined
    const bases = initial.map((base) => path.resolve(base, expandHome(target)))
    for (const base of bases) add(base, base, true, "read")
    return [...new Set(bases)]
  }
  // What a contestant's command reads and writes through its words; its program name is a basename.
  const battleCommand = (words: readonly string[], initial: readonly string[]) => {
    const executable = executableWords(words)
    const program = path.basename(executable[0] ?? "")
    if (program === "git")
      for (const base of initial)
        for (const directory of gitDirectories(executable, base))
          add(directory, base, true, gitRead(executable) ? "read" : "write")
    for (const [word, operation] of battleOperands(executable))
      for (const base of initial) add(word, base, false, operation)
    // find passes its nested command as arguments, so it has no command node of its own.
    if (program === "find") {
      const exec = executable.findIndex((word) => ["-exec", "-execdir", "-ok", "-okdir"].includes(word))
      const nested = executable.slice(exec + 1)
      const flag = nested.findIndex((word) => /^-[A-Za-z]*c/.test(word))
      if (exec >= 0 && SHELLS.has(path.basename(nested[0] ?? "")) && flag >= 0 && nested[flag + 1])
        for (const base of initial) scanCode(nested[flag + 1], base)
    }
  }
  // Scans the code a shell runs from its words (`sh -c '…'`, `eval …`, `sudo bash -c …`); false when it is no shell.
  const shellCode = (words: readonly string[], initial: readonly string[]) => {
    const name = words[0]
    let shellIndex = -1
    if (SHELLS.has(name)) shellIndex = 0
    else if (["sudo", "env", "command", "builtin", "exec"].includes(name))
      shellIndex = words.findIndex((word) => SHELLS.has(path.basename(word)))
    if (shellIndex < 0) return false
    const flag = words.findIndex((word, index) => index > shellIndex && /^-[A-Za-z]*c/.test(word))
    let code: string | undefined
    if (name === "eval") code = words.slice(1).join(" ")
    else if (flag >= 0) code = words[flag + 1]
    if (code) for (const base of initial) scanCode(code, base)
    return true
  }
  /**
   * A battle command tree-sitter-bash cannot parse, read with Core's scanner instead; false when Core's scanner
   * cannot read all of it either. Its commands come as a flat list, so a `cd` counts for every later command,
   * whichever branch of `&&` or `||` it was on.
   */
  const fallback = (text: string, initial: readonly string[]) => {
    const scanned = ShellScan.scan(text, dialect ?? shellDialect(), { redirects: true })
    if (scanned.kind !== "scanned") return false
    let bases = [...initial]
    for (const command of scanned.commands) {
      for (const { operator, target } of command.redirects ?? [])
        for (const base of bases) {
          add(target, base, false, operator === "<" || operator === "<&" ? "read" : "write")
          if (operator === "<>") add(target, base, false, "read")
        }
      const words = [path.basename(command.words[0] ?? ""), ...command.words.slice(1)]
      if (CWD.has(words[0])) bases = [...new Set([...bases, ...(changeDirectory(words, bases) ?? [])])]
      else {
        battleCommand(words, bases)
        shellCode(words, bases)
      }
    }
    return true
  }
  const sequence = (
    nodes: readonly Node[],
    initial: readonly string[],
    trailing: readonly Node[] = [],
  ): DirectoryFlow => {
    let flow: DirectoryFlow = { success: [...initial], failure: [...initial] }
    for (let index = 0; index < nodes.length; index++)
      flow = walk(nodes[index], after(flow), index === nodes.length - 1 ? trailing : [])
    return flow
  }
  const walk = (node: Node, initial: readonly string[], trailing: readonly Node[] = []): DirectoryFlow => {
    const unchanged = { success: [...initial], failure: [...initial] }
    const children = node.namedChildren.filter((child): child is Node => child !== null)
    const own = children.flatMap((child) => {
      if (child.type === "file_redirect") return [child]
      return child.type === "heredoc_redirect"
        ? child.descendantsOfType("file_redirect").filter((node): node is Node => node !== null)
        : []
    })
    if (node.type === "redirected_statement") {
      const body = node.childForFieldName("body")
      if (!body) {
        unreadable()
        return unchanged
      }
      return walk(body, initial, [...own, ...trailing])
    }
    if (node.type === "list") {
      const left = children[0]
      const right = children[1]
      if (!left || !right) return sequence(children, initial, trailing)
      const operator = node.children.find((child) => child?.text === "&&" || child?.text === "||")?.text
      const first = walk(left, initial)
      const next = operator === "||" ? first.failure : first.success
      const last = walk(right, next, trailing)
      // Only the executed side of &&/|| feeds the next command in that chain. Both exits feed `;`.
      if (operator === "&&")
        return { success: last.success, failure: [...new Set([...first.failure, ...last.failure])] }
      if (operator === "||")
        return { success: [...new Set([...first.success, ...last.success])], failure: last.failure }
      return sequence(children, initial, trailing)
    }
    if (node.type === "program") return sequence(children, initial, trailing)
    if (node.type === "pipeline") {
      for (let index = 0; index < children.length; index++)
        walk(children[index], initial, index === children.length - 1 ? trailing : [])
      return unchanged
    }
    for (const base of initial) redirects([...own, ...trailing], base)
    if (node.type === "if_statement" || node.type === "elif_clause") {
      const success: string[] = []
      const failure: string[] = []
      let remaining = [...initial]
      const clauses = [node, ...children.filter((child) => child.type === "elif_clause")]
      for (const clause of clauses) {
        const then = clause.children.find((child) => child?.text === "then")
        if (!then) {
          unreadable()
          return unchanged
        }
        const nodes = clause.namedChildren.filter((child): child is Node => child !== null)
        const condition = nodes.filter((child) => child.endIndex <= then.startIndex)
        const flow = sequence(condition, remaining)
        const body = nodes.filter(
          (child) => child.startIndex >= then.endIndex && child.type !== "elif_clause" && child.type !== "else_clause",
        )
        const taken = sequence(body, flow.success)
        success.push(...taken.success)
        failure.push(...taken.failure)
        remaining = flow.failure
      }
      const otherwise = children.find((child) => child.type === "else_clause")
      if (otherwise) {
        const flow = walk(otherwise, remaining)
        success.push(...flow.success)
        failure.push(...flow.failure)
        remaining = []
      }
      return { success: [...new Set([...success, ...remaining])], failure: [...new Set(failure)] }
    }
    if (node.type === "case_statement") {
      const outcomes = children
        .filter((child) => child.type === "case_item")
        .flatMap((child) => after(walk(child, initial)))
      const bases = [...new Set([...initial, ...outcomes])]
      return { success: bases, failure: bases }
    }
    if (["while_statement", "for_statement", "c_style_for_statement"].includes(node.type)) {
      const flow = sequence(children, initial)
      const bases = [...new Set([...initial, ...after(flow)])]
      return { success: bases, failure: bases }
    }
    if (node.type === "command") {
      const nameNode = node.childForFieldName("name")
      const args = node.childrenForFieldName("argument").filter((child): child is Node => child !== null)
      const names = nameNode ? read(nameNode) : []
      const name = path.basename(names[0] ?? "")
      const words = [name, ...args.flatMap(read)]
      let flow = unchanged
      if (CWD.has(name)) {
        const bases = changeDirectory(words, initial)
        if (bases) flow = { success: bases, failure: [] }
      } else {
        if (access === "all") {
          const executable = executableWords(words)
          if (!READS.has(name) && !gitRead(executable))
            for (const word of wordPaths(words)) for (const base of initial) add(word, base)
          if (path.basename(executable[0] ?? "") === "git" && !gitRead(executable))
            for (const base of initial)
              for (const directory of gitDirectories(executable, base)) add(directory, base, true)
        } else battleCommand(words, initial)
        if (!shellCode(words, initial) && INTERPRETERS.has(name) && access === "all") {
          for (const word of codePaths(args.map((arg) => arg.text).join(" "), false))
            for (const base of initial) add(word, base)
        }
      }
      // A substitution has its own cd state; its output remains a computed path.
      for (const child of node.descendantsOfType(["command_substitution", "process_substitution"]))
        if (child) walk(child, initial)
      return flow
    }
    if (
      [
        "string",
        "raw_string",
        "ansi_c_string",
        "word",
        "concatenation",
        "comment",
        "heredoc_body",
        "heredoc_redirect",
        "file_redirect",
      ].includes(node.type)
    )
      return unchanged
    const flow = sequence(
      children.filter((child) => child.type !== "file_redirect"),
      initial,
    )
    return node.type === "subshell" || node.type === "command_substitution" || node.type === "process_substitution"
      ? unchanged
      : flow
  }
  // Code that a battle shell cannot parse goes to Core's scanner. What that cannot read whole either is checked
  // where tree-sitter-bash still reads it, as Battle off does, because the shell runs what comes before a broken
  // part: zsh wrote `echo x > <checkout>/x` and only then failed on `ls ./*(N` on the next line.
  const scanCode = (text: string, base: string) => {
    const nested = parserInstance.parse(text + "\n")
    if (!nested) {
      if (battle) fallback(text, [base])
      else unreadable()
      return
    }
    try {
      if (nested.rootNode.hasError) {
        if (battle && fallback(text, [base])) return
        unreadable()
      }
      walk(nested.rootNode, [base])
    } finally {
      nested.delete()
    }
  }
  const parserInstance = await parser()
  const tree = parserInstance.parse(command + "\n")
  if (!tree) {
    if (!battle) return ["/"]
    fallback(command, [cwd])
    return [...paths]
  }
  try {
    if (tree.rootNode.hasError) {
      if (battle && fallback(command, [cwd])) return [...paths]
      unreadable()
      if (!battle) for (const word of codePaths(command, true)) add(word, cwd)
    }
    walk(tree.rootNode, [cwd])
    return [...paths]
  } finally {
    tree.delete()
  }
}

export async function shellOutsideDirectories(command: string, cwd: string, project: readonly string[]) {
  const roots = project.map(resolveExistingPrefix)
  const directories = (await shellPaths(command, cwd))
    .filter((target) => !target.startsWith("/dev/"))
    .map((target) => {
      const resolved = resolveExistingPrefix(target)
      return target.endsWith("/") && resolved !== "/" ? resolved + "/" : resolved
    })
    .filter((target) => !target.startsWith("/dev/") && !roots.some((root) => contains(root, target)))
    .map((target) => {
      if (target.length > 1 && target.endsWith("/")) return target.slice(0, -1)
      // A share is not asked whether this is a folder; it is read as a file, as a path that does not exist yet is.
      if (isNetworkPath(target)) return path.dirname(target)
      return statSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : path.dirname(target)
    })
  return [...new Set(directories)].map((directory) => path.join(directory, "*"))
}

function commandWordSets(node: Node): string[][] | undefined {
  const nameNode = node.childForFieldName("name")
  if (!nameNode) return undefined
  const parts = [nameNode, ...node.childrenForFieldName("argument").filter((child): child is Node => child !== null)]
  let sets: string[][] = [[]]
  for (const part of parts) {
    const words = literalWords(part.text)
    if (!words) return undefined
    const next: string[][] = []
    for (const prefix of sets) {
      for (const word of words) {
        next.push([...prefix, word])
        if (next.length > 64) return undefined
      }
    }
    sets = next
  }
  return sets
}

function gitPushWords(words: readonly string[]): boolean {
  const executable = executableWords(words)
  const name = path.basename(executable[0] ?? "")
  if (name === "git") {
    let index = 1
    while (index < executable.length) {
      const word = executable[index]
      if (word === "--") {
        index++
        break
      }
      if (!word.startsWith("-")) break
      if (
        [
          "-C",
          "-c",
          "--git-dir",
          "--work-tree",
          "--namespace",
          "--config-env",
          "--super-prefix",
          "--exec-path",
        ].includes(word)
      ) {
        index += 2
        continue
      }
      index++
    }
    return executable[index] === "push"
  }
  if (name === "xargs" || name === "find") {
    for (let index = 1; index < executable.length; index++) {
      if (name === "find" && !["-exec", "-execdir", "-ok", "-okdir"].includes(executable[index])) continue
      const command = name === "find" ? executable.slice(index + 1) : executable.slice(index)
      if (gitPushWords(command)) return true
      if (name === "xargs") {
        const gitIndex = executable.indexOf("git", index)
        if (gitIndex >= 0 && gitPushWords(executable.slice(gitIndex))) return true
      }
    }
  }
  return false
}

function shellCodeTexts(words: readonly string[]): string[] {
  const executable = executableWords(words)
  const name = path.basename(executable[0] ?? "")
  if (name === "eval") return [executable.slice(1).join(" ")]
  if (!["bash", "csh", "dash", "fish", "ksh", "sh", "tcsh", "zsh"].includes(name)) return []
  const flag = executable.findIndex((word, index) => index > 0 && /^-[A-Za-z]*c/.test(word))
  return flag >= 0 && executable[flag + 1] ? [executable[flag + 1]] : []
}

async function scanGitPush(parserInstance: Parser, text: string, depth = 0): Promise<boolean> {
  if (depth > 8) return false
  const tree = parserInstance.parse(text + "\n")
  if (!tree) return false
  try {
    const commands = tree.rootNode.descendantsOfType("command")
    const nested: string[] = []
    for (const command of commands) {
      if (!command) continue
      const sets = commandWordSets(command)
      if (!sets) continue
      for (const words of sets) {
        if (gitPushWords(words)) return true
        nested.push(...shellCodeTexts(words))
      }
    }
    for (const code of nested) {
      if (await scanGitPush(parserInstance, code, depth + 1)) return true
    }
    return false
  } finally {
    tree.delete()
  }
}

/** Whether a contestant shell command runs `git push`, including wrappers and nested shell code. */
export async function gitPushViolation(command: string): Promise<boolean> {
  return scanGitPush(await parser(), command)
}

export * as ArenaOutsideProject from "./outside-project.js"
