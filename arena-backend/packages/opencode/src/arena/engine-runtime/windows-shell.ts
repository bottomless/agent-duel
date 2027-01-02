import path from "node:path"
import { ShellScan } from "@opencode/core/shell/scan"
import { Global } from "@opencode/util/global"

/**
 * What a PowerShell or cmd.exe command line names, for the checks in `outside-project.ts`. The engine runs these
 * shells on a Windows PC without Git Bash. Their rules are not Bash's: `\` separates folders, a cmdlet takes its
 * paths through named parameters, and a command's aliases (`rm`, `cp`, `curl`) are cmdlets with those parameters.
 */

// A word the shell computes at run time. The checks pass it over, as they do a variable's value in Bash.
export const UNREADABLE = "\u0000"

export type Operand = readonly [word: string, operation: "read" | "write"]

export interface WindowsCommand {
  /** The program (its lower-case name, without a folder or `.exe`) and its words, quotes and expansions resolved. */
  readonly words: readonly string[]
  /** The same words with expansions as written, for checks that read a command's text. */
  readonly written: readonly string[]
  readonly redirects: readonly Operand[]
  /** What a cmdlet or a cmd builtin does with its words. Undefined for a program, whose words are read as Bash's are. */
  readonly operands?: readonly Operand[]
  /** It only reads what it names. */
  readonly reader?: boolean
  /** Where a `cd` goes; `back` returns to the folder before the last one. */
  readonly directory?: { readonly to?: string; readonly push?: boolean; readonly back?: boolean }
  /** In a block, which may not run, so a `cd` there may not happen. */
  readonly nested?: boolean
  /** Code another shell runs. */
  readonly code?: { readonly text: string; readonly shell: WindowsShell | "bash" }
}

export type WindowsShell = "powershell" | "cmd"

/** `complete` is false when part of the text could not be read; the commands are then the ones that could. */
export interface WindowsScan {
  readonly commands: readonly WindowsCommand[]
  readonly complete: boolean
}

// Folders Windows names in the environment. The engine's own value is the shell's too. Every other variable, and the
// side's own `$env:TEMP`, is left unread.
const FOLDERS = new Set([
  "appdata",
  "homepath",
  "localappdata",
  "onedrive",
  "programdata",
  "programfiles",
  "public",
  "systemdrive",
  "systemroot",
  "windir",
])

function environment(name: string) {
  const key = name.toLowerCase()
  if (key === "userprofile" || key === "home") return Global.Path.home
  if (!FOLDERS.has(key)) return undefined
  return Object.entries(process.env).find(([item]) => item.toLowerCase() === key)?.[1]
}

function programName(word: string) {
  return path.win32
    .basename(word)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/, "")
}

// ---------------------------------------------------------------------------------------------------------------------
// PowerShell
// ---------------------------------------------------------------------------------------------------------------------

interface Cmdlet {
  readonly write?: readonly string[]
  readonly read?: readonly string[]
  /** Parameters an unnamed word is given to, in order. */
  readonly positional?: readonly string[]
  /** Parameters that take no value here but do elsewhere. */
  readonly switches?: readonly string[]
  /** Takes its files from the pipeline when it names none (`Get-ChildItem x | Remove-Item`). */
  readonly piped?: boolean
  /** Hands its files to the pipeline. */
  readonly lists?: boolean
}

const PATH = ["Path", "LiteralPath", "PSPath", "LP"]
const CONTENT: Cmdlet = { write: PATH, positional: ["Path", "Value"] }
const PROPERTY: Cmdlet = { write: PATH, positional: ["Path", "Name", "Value"], piped: true }
const WEB: Cmdlet = { write: ["OutFile"], read: ["InFile"], positional: ["Uri"] }
const ARCHIVE: Cmdlet = { read: PATH, write: ["DestinationPath"], positional: ["Path", "DestinationPath"] }

// Only what these parameters name is a file. The text a cmdlet writes, a filter or an encoding is not.
const CMDLETS: Record<string, Cmdlet> = {
  "add-content": CONTENT,
  "clear-content": { ...CONTENT, piped: true },
  "clear-item": { ...CONTENT, piped: true },
  "clear-itemproperty": PROPERTY,
  "compress-archive": ARCHIVE,
  "copy-item": { read: PATH, write: ["Destination"], positional: ["Path", "Destination"] },
  "expand-archive": ARCHIVE,
  "export-clixml": { write: PATH, positional: ["Path"] },
  "export-csv": { write: PATH, positional: ["Path", "Delimiter"] },
  "get-childitem": {
    read: PATH,
    positional: ["Path", "Filter"],
    switches: ["Name", "Directory", "File", "Hidden", "ReadOnly", "System", "FollowSymlink"],
    lists: true,
  },
  "get-item": { read: PATH, positional: ["Path"], lists: true },
  "invoke-restmethod": WEB,
  "invoke-webrequest": WEB,
  "move-item": { write: [...PATH, "Destination"], positional: ["Path", "Destination"], piped: true },
  "new-item": { write: ["Path"], read: ["Target"], positional: ["Path"] },
  "new-itemproperty": PROPERTY,
  "out-file": { write: ["FilePath", ...PATH], positional: ["FilePath", "Encoding"] },
  "remove-item": { write: PATH, positional: ["Path"], piped: true },
  "remove-itemproperty": PROPERTY,
  "rename-item": { write: PATH, positional: ["Path", "NewName"], piped: true },
  "set-acl": { write: PATH, positional: ["Path", "AclObject"] },
  "set-content": CONTENT,
  "set-item": CONTENT,
  "set-itemproperty": PROPERTY,
  "start-bitstransfer": { read: ["Source"], write: ["Destination"], positional: ["Source", "Destination"] },
  "start-process": {
    write: ["RedirectStandardOutput", "RedirectStandardError", "RSO", "RSE"],
    read: ["FilePath", "RedirectStandardInput", "RSI", "WorkingDirectory"],
    positional: ["FilePath", "ArgumentList"],
  },
  "start-transcript": { write: [...PATH, "OutputDirectory"], positional: ["Path"] },
  "tee-object": { write: ["FilePath", ...PATH], positional: ["FilePath"] },
}

const ALIASES: Record<string, string> = {
  ac: "add-content",
  chdir: "set-location",
  clc: "clear-content",
  cli: "clear-item",
  clp: "clear-itemproperty",
  copy: "copy-item",
  cpi: "copy-item",
  del: "remove-item",
  dir: "get-childitem",
  echo: "write-output",
  epcsv: "export-csv",
  erase: "remove-item",
  gc: "get-content",
  gci: "get-childitem",
  gi: "get-item",
  iex: "invoke-expression",
  irm: "invoke-restmethod",
  iwr: "invoke-webrequest",
  md: "new-item",
  mi: "move-item",
  move: "move-item",
  ni: "new-item",
  popd: "pop-location",
  pushd: "push-location",
  rd: "remove-item",
  ren: "rename-item",
  ri: "remove-item",
  rni: "rename-item",
  rp: "remove-itemproperty",
  saps: "start-process",
  sc: "set-content",
  si: "set-item",
  sl: "set-location",
  sls: "select-string",
  sp: "set-itemproperty",
  type: "get-content",
  cd: "set-location",
  write: "write-output",
}
// PowerShell takes these names from the programs only on Windows.
const WINDOWS_ALIASES: Record<string, string> = {
  cat: "get-content",
  cp: "copy-item",
  ls: "get-childitem",
  mkdir: "new-item",
  mv: "move-item",
  rm: "remove-item",
  rmdir: "remove-item",
  sort: "sort-object",
  start: "start-process",
  tee: "tee-object",
}
const READ_VERBS =
  /^(?:compare|convert|convertfrom|convertto|find|foreach|format|get|group|import|join|measure|out|read|resolve|select|show|sort|split|test|wait|where|write)-|^[%?]$/

// Parameters that take no value. A parameter that is neither one of these nor a cmdlet's path takes the next word.
const SWITCHES = [
  "AllowClobber",
  "AllowInsecureRedirect",
  "AllowUnencryptedAuthentication",
  "Append",
  "AsByteStream",
  "Asynchronous",
  "Confirm",
  "Container",
  "Debug",
  "DisableKeepAlive",
  "Force",
  "IncludeInvocationHeader",
  "IncludeTypeInformation",
  "LoadUserProfile",
  "NoClobber",
  "NoHeader",
  "NoNewline",
  "NoNewWindow",
  "NoOverwrite",
  "NoProxy",
  "NoTypeInformation",
  "PassThru",
  "PreserveAuthorizationOnRedirect",
  "PreserveHttpMethodOnRedirect",
  "ProxyUseDefaultCredentials",
  "Recurse",
  "Resume",
  "SkipCertificateCheck",
  "SkipHeaderValidation",
  "SkipHttpErrorCheck",
  "Update",
  "UseBasicParsing",
  "UseCulture",
  "UseDefaultCredentials",
  "UseMinimalHeader",
  "UseNewEnvironment",
  "UseTransaction",
  "Verbose",
  "Wait",
  "WhatIf",
]
// Short names of common parameters that take a value and would otherwise read as the start of a switch.
const VALUED = new Set(["ea", "ev", "infa", "iv", "ob", "ov", "proga", "pv", "wa", "wv"])
const PARAMETER = /^-([A-Za-z_?][\w-]*)(?::([\s\S]*))?$/

/** The index of the bracket that closes the one at `open`, or the end of the text. */
function closing(text: string, open: number) {
  let depth = 0
  for (let index = open; index < text.length; index++) {
    if (text[index] === "(") depth++
    if (text[index] === ")" && --depth === 0) return index
  }
  return text.length
}

/**
 * The values of one argument as PowerShell reads them: `a,"b c"` is two. In an expression (`quoted`) only quoted text
 * and variables are literals.
 */
function argumentValues(raw: string, quoted = false): string[] {
  // A script block or a hashtable. The scanner lists a block's commands on their own.
  if (/^@?\{/.test(raw)) return [UNREADABLE]
  const values: string[] = []
  let value = ""
  let started = false
  let readable = true
  let quote = ""
  const finish = () => {
    if (started) values.push(readable ? value : UNREADABLE)
    value = ""
    started = false
    readable = true
  }
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    if (quote === "'") {
      if (char !== "'") value += char
      else if (raw[index + 1] === "'") value += raw[++index]
      else quote = ""
      continue
    }
    if (char === "`") {
      const next = raw[++index] ?? ""
      // A backtick before a letter is a control character, which no file here is named with.
      if (/[0abefnrtuv]/.test(next)) readable = false
      // At the end of a line it joins the next one.
      else if (next !== "\n" && next !== "\r") value += next
      started = true
      continue
    }
    if (char === '"') {
      if (quote && raw[index + 1] === '"') value += raw[++index]
      else quote = quote ? "" : '"'
      started = true
      continue
    }
    if (char === "$") {
      started = true
      if (raw[index + 1] === "(") {
        readable = false
        index = closing(raw, index + 1)
        continue
      }
      const variable = /^\$(?:\{([^}]+)\}|((?:env:)?\w+))/i.exec(raw.slice(index))
      const name = variable?.[1] ?? variable?.[2] ?? ""
      if (variable) index += variable[0].length - 1
      const key = name.toLowerCase()
      const known = key === "home" ? Global.Path.home : key.startsWith("env:") ? environment(key.slice(4)) : undefined
      if (known !== undefined) value += known
      else if (key === "pwd" && !value) {
        value = "."
        if (!quote && /^\.Path\b/i.test(raw.slice(index + 1))) index += 5
      }
      // `$` that starts no variable is text.
      else if (variable) readable = false
      else value += char
      // A property or an element of a known folder is something else.
      if (!quote && /[.[]/.test(raw[index + 1] ?? "")) readable = false
      continue
    }
    if (quote) {
      value += char
      continue
    }
    if (char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ",") {
      finish()
      continue
    }
    if (/\s/.test(char)) {
      if (quoted) continue
      value += char
      continue
    }
    if (!started && (char === "(" || raw.startsWith("@(", index))) {
      const open = char === "(" ? index : index + 1
      // `@('a', 'b')` is two values. Anything else in brackets is computed.
      index = closing(raw, open)
      values.push(...argumentValues(raw.slice(open + 1, index), true))
      continue
    }
    if (quoted || char === "(" || char === "{") readable = false
    started = true
    value += char
  }
  finish()
  return values
}

/** The words between spaces, with `a, b` and `a ,b` joined again as the one list they are. */
function joinLists(raw: readonly string[]) {
  const joined: string[] = []
  for (const word of raw) {
    const before = joined.at(-1)
    if (before !== undefined && (before.endsWith(",") || word.startsWith(",")))
      joined[joined.length - 1] = before + word
    else joined.push(word)
  }
  return joined
}

/** The parameter a name stands for: PowerShell takes any unique start of it. Undefined for a switch. */
function parameterName(written: string, cmdlet: Cmdlet) {
  const key = written.toLowerCase()
  const named = (names: readonly string[]) =>
    names.find((name) => name.toLowerCase() === key) ?? names.find((name) => name.toLowerCase().startsWith(key))
  if (VALUED.has(key)) return written
  if (key === "iti" || key === "nti") return undefined
  if (named(cmdlet.switches ?? [])) return undefined
  return (
    named([...(cmdlet.write ?? []), ...(cmdlet.read ?? []), ...(cmdlet.positional ?? [])]) ??
    (named(SWITCHES) ? undefined : key)
  )
}

/** Each parameter of a cmdlet call with the values it is given, by name or by position. */
function bindParameters(raw: readonly string[], cmdlet: Cmdlet) {
  const bound = new Map<string, string[]>()
  const unnamed: string[][] = []
  for (let index = 0; index < raw.length; index++) {
    const parameter = PARAMETER.exec(raw[index])
    if (!parameter) {
      unnamed.push(argumentValues(raw[index]))
      continue
    }
    const name = parameterName(parameter[1], cmdlet)
    if (name === undefined) continue
    if (parameter[2]) bound.set(name, argumentValues(parameter[2]))
    else if (index + 1 < raw.length && !PARAMETER.test(raw[index + 1])) bound.set(name, argumentValues(raw[++index]))
  }
  const named = PATH.some((name) => bound.has(name))
  const free = (cmdlet.positional ?? []).filter((name) => !bound.has(name) && !(name === "Path" && named))
  for (const [index, values] of unnamed.entries()) if (free[index]) bound.set(free[index], values)
  return bound
}

const DOTNET_WRITES =
  /^\[(?:System\.)?IO\.(?:File|Directory)\]::(AppendAll\w+|AppendText|Copy|Create\w*|Delete|Move|OpenWrite|Replace|WriteAll\w+)$/i

/** `[IO.File]::WriteAllText('x', …)`, which Windows PowerShell needs for UTF-8 without a byte-order mark. */
function dotnetOperands(head: string, args: string): Operand[] {
  const method = DOTNET_WRITES.exec(head)?.[1].toLowerCase()
  if (!method) return []
  const values = argumentValues(args)
  if (method === "copy") return values.slice(0, 2).map((value, index) => [value, index ? "write" : "read"] as const)
  const files = method === "move" || method === "replace" ? 2 : 1
  return values.slice(0, files).map((value) => [value, "write"] as const)
}

/**
 * The file a provider path names. `HKCU:\x`, `Env:\x` and a URL name none. A single letter is a disk.
 */
function filePath(word: string) {
  const file = word.replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i, "")
  return /^[A-Za-z][\w.+-]+:/.test(file) ? UNREADABLE : file
}

function files(operands: readonly Operand[]) {
  return operands.map(([word, operation]) => [filePath(word), operation] as const)
}

// PowerShell reads these as the plain quotes and dash. Its scanner in Core refuses a command that holds one, and
// text a model writes is full of them.
const TYPOGRAPHIC = /[\u2013-\u2015\u2018-\u201e]/g
function plain(text: string) {
  return text.replace(TYPOGRAPHIC, (char) => {
    if (char <= "\u2015") return "-"
    return char <= "\u201b" ? "'" : '"'
  })
}

interface PowerShellCommand {
  readonly words: readonly string[]
  readonly rawWords: readonly string[]
  readonly resource: string
  readonly redirects?: readonly ShellScan.Redirect[]
  readonly pipeline?: number
  readonly nested?: true
}

function powerShellCommand(command: PowerShellCommand, listed: Map<number, Operand[]>): WindowsCommand {
  const redirects = files(
    (command.redirects ?? []).flatMap(({ target }) =>
      argumentValues(target)
        .filter((value) => target.toLowerCase() !== "$null" && value.toLowerCase() !== "nul")
        .map((value) => [value, "write"] as const),
    ),
  )
  const raw = joinLists(command.rawWords)
  const shared = { redirects, nested: command.nested, written: command.words }
  // A value that starts the command (`"text" > x`, `[IO.File]::Delete('x')`), unless `&` runs it.
  if (/^["'$([@{]/.test(raw[0]) && !/^[&.]/.test(command.resource))
    return { ...shared, words: [""], operands: files(dotnetOperands(raw[0], raw[1] ?? "")) }

  const first = argumentValues(raw[0]).join(",")
  const alias = first.toLowerCase()
  const name =
    ALIASES[alias] ?? (process.platform === "win32" ? WINDOWS_ALIASES[alias] : undefined) ?? programName(first)
  const args = raw.slice(1)
  const values = () => args.flatMap((arg) => argumentValues(arg))

  if (name === "set-location" || name === "push-location") {
    const bound = bindParameters(args, { read: PATH, positional: ["Path"] })
    const to = PATH.flatMap((key) => bound.get(key) ?? [])[0]
    const back = to === "-" || to === "+"
    return {
      ...shared,
      words: [name],
      directory: { to: back || !to ? undefined : filePath(to), push: name[0] === "p", back },
    }
  }
  if (name === "pop-location") return { ...shared, words: [name], directory: { back: true } }
  if (name === "invoke-expression") {
    const text = values()
      .filter((value) => !PARAMETER.test(value))
      .join(" ")
    return { ...shared, words: [name], operands: [], code: { text, shell: "powershell" } }
  }

  // Windows PowerShell's own `curl` and `wget` are Invoke-WebRequest; PowerShell 7 runs the programs.
  const web = (name === "curl" || name === "wget") && args.some((arg) => /^-ou/i.test(arg))
  const cmdlet = CMDLETS[web ? "invoke-webrequest" : name]
  if (cmdlet) {
    const bound = bindParameters(args, cmdlet)
    const named = (names: readonly string[] = []) => names.flatMap((key) => bound.get(key) ?? [])
    let writes = named(cmdlet.write)
    if (name === "new-item") {
      const names = bound.get("name") ?? []
      if (names.length)
        writes = (writes.length ? writes : ["."]).flatMap((folder) => names.map((item) => `${folder}/${item}`))
    }
    const operands: Operand[] = [
      ...named(cmdlet.read).map((word) => [word, "read"] as const),
      ...writes.map((word) => [word, "write"] as const),
    ]
    const pipeline = command.pipeline
    if (cmdlet.lists && pipeline !== undefined) listed.set(pipeline, operands.length ? operands : [[".", "read"]])
    if (cmdlet.piped && !named(PATH).length && pipeline !== undefined)
      operands.push(...(listed.get(pipeline) ?? []).map(([word]) => [word, "write"] as const))
    return { ...shared, words: [name, ...values()], operands: files(operands), reader: !cmdlet.write }
  }
  if (/^[a-z]+-[a-z]\w*$/.test(name) || /^[%?]$/.test(name)) {
    const operands = args.flatMap((arg) => {
      const parameter = PARAMETER.exec(arg)
      return argumentValues(parameter ? (parameter[2] ?? "") : arg).map((value) => [value, "read"] as const)
    })
    return { ...shared, words: [name, ...values()], operands: files(operands), reader: READ_VERBS.test(name) }
  }
  return { ...shared, ...program(name, values()) }
}

/** A program's words. A shell among them runs code of its own. */
function program(name: string, args: readonly string[]): Pick<WindowsCommand, "words" | "code" | "operands"> {
  const words = [name, ...args]
  if (name === "cmd") {
    const at = args.findIndex((arg) => /^\/+[ck]/i.test(arg))
    return { words, operands: [], code: at < 0 ? undefined : { text: args.slice(at + 1).join(" "), shell: "cmd" } }
  }
  if (name === "powershell" || name === "pwsh") {
    const at = args.findIndex((arg) => /^[-/](?:c|co\w*)$/i.test(arg))
    const bare = args.findIndex((arg) => !/^[-/]/.test(arg))
    // `powershell "code"` runs it too. `-File x.ps1` runs a script, which is not read.
    const start = at >= 0 ? at + 1 : args.some((arg) => /^[-/](?:f|e)/i.test(arg)) ? -1 : bare
    return start < 0
      ? { words }
      : { words, operands: [], code: { text: args.slice(start).join(" "), shell: "powershell" } }
  }
  if (name === "bash" || name === "sh") {
    const at = args.findIndex((arg) => /^-[A-Za-z]*c/.test(arg))
    return at < 0 ? { words } : { words, operands: [], code: { text: args[at + 1] ?? "", shell: "bash" } }
  }
  if (name === "robocopy" || name === "xcopy") return { words, operands: cmdOperands(name, args) }
  // `taskkill /PID 1 /F`: a word like `/F` is an option to a Windows program, not a file on the disk's root.
  return SLASH_OPTIONS.has(name) ? { words: words.filter((word) => !/^\/[\w?]+(?::.*)?$/.test(word)) } : { words }
}

const SLASH_OPTIONS = new Set([
  "attrib",
  "certutil",
  "fc",
  "findstr",
  "icacls",
  "msbuild",
  "net",
  "netsh",
  "reg",
  "sc",
  "schtasks",
  "takeown",
  "taskkill",
  "tasklist",
  "where",
  "wmic",
])

export function readPowerShell(text: string): WindowsScan {
  const source = plain(text)
  const listed = new Map<number, Operand[]>()
  const scan = (part: string) => ShellScan.scanPowerShell(part, { redirects: true })
  const whole = scan(source)
  if (whole.kind === "scanned")
    return { commands: whole.commands.map((command) => powerShellCommand(command, listed)), complete: true }
  // Syntax Core's scanner does not read. Each line it can read on its own is still checked.
  const commands = source.split(/[;\r\n]+/).flatMap((line) => {
    const part = scan(line)
    return part.kind === "scanned" ? part.commands.map((command) => powerShellCommand(command, new Map())) : []
  })
  return { commands, complete: false }
}

/** `roots` keep their own spelling where `readPowerShell` read their quotes and dashes as the plain ones. */
export function restoreRoot(word: string, roots: readonly string[]) {
  for (const root of roots) {
    const read = plain(root)
    if (read !== root && word.toLowerCase().startsWith(read.toLowerCase())) return root + word.slice(read.length)
  }
  return word
}

// ---------------------------------------------------------------------------------------------------------------------
// cmd.exe
// ---------------------------------------------------------------------------------------------------------------------

const CMD_WRITERS = new Set(["del", "erase", "md", "mkdir", "move", "rd", "ren", "rename", "rmdir"])
const CMD_READERS = new Set(["dir", "echo", "find", "findstr", "for", "if", "rem", "set", "type", "where"])

function cmdOperands(name: string, args: readonly string[]): Operand[] | undefined {
  const named = args.filter((arg) => !arg.startsWith("/"))
  if (CMD_WRITERS.has(name)) return named.map((word) => [word, "write"] as const)
  if (CMD_READERS.has(name)) return named.map((word) => [word, "read"] as const)
  // `robocopy from to file…` names its files after the folder they go to.
  const target = name === "robocopy" ? 1 : named.length - 1
  if (name === "copy" || name === "xcopy" || name === "robocopy")
    return named.map((word, index) => [word, index > 0 && index === target ? "write" : "read"] as const)
  if (name === "mklink") return named.map((word, index) => [word, index === 0 ? "write" : "read"] as const)
  return undefined
}

function cmdCommand(input: readonly string[], redirects: readonly Operand[]): WindowsCommand {
  const first = input[0].replace(/^@/, "").toLowerCase()
  // `if exist x del y` and `for … do del y` run the command inside them.
  const inner = ["if", "do", "else"].includes(first)
    ? input.findIndex(
        (word, index) => index > 0 && (first !== "if" || cmdOperands(programName(word), []) !== undefined),
      )
    : -1
  if (inner > 0) return cmdCommand(input.slice(inner), redirects)
  const words = [first, ...input.slice(1)]
  const name = programName(first)
  const args = words.slice(1)
  const shared = { redirects, written: words }
  if (name === "cd" || name === "chdir" || name === "pushd") {
    const to = args.filter((arg) => !/^\/d$/i.test(arg)).join(" ")
    return { ...shared, words: [name], directory: { to: to || undefined, push: name === "pushd" } }
  }
  if (name === "popd") return { ...shared, words: [name], directory: { back: true } }
  const operands = cmdOperands(name, args)
  if (operands) return { ...shared, words, operands, reader: CMD_READERS.has(name) }
  return { ...shared, ...program(name, args) }
}

export function readCmd(text: string): WindowsScan {
  const commands: WindowsCommand[] = []
  let words: string[] = []
  let redirects: Operand[] = []
  let redirect: Operand[1] | undefined
  let word: string | undefined
  let quoted = false
  const finishWord = () => {
    if (word === undefined) return
    const value = word.includes("%") || /![^!]+!/.test(word) ? UNREADABLE : word
    if (!redirect) words.push(value)
    else if (!/^(?:nul|&\d)$/i.test(value)) redirects.push([value, redirect])
    redirect = undefined
    word = undefined
  }
  const finishCommand = () => {
    finishWord()
    if (words.length || redirects.length) commands.push(cmdCommand(words.length ? words : [""], redirects))
    words = []
    redirects = []
    redirect = undefined
  }
  const source = text.replace(/%([^%\s]+)%/g, (written, name: string) =>
    name.toLowerCase() === "cd" ? "." : (environment(name) ?? written),
  )
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === '"') {
      quoted = !quoted
      word ??= ""
    } else if (quoted) word = (word ?? "") + char
    else if (char === "^") word = (word ?? "") + (source[++index] ?? "")
    else if (char === ">" || char === "<") {
      // `2>x`: the digit is part of the redirect.
      if (word && /^\d$/.test(word)) word = undefined
      finishWord()
      if (source[index + 1] === ">") index++
      redirect = char === "<" ? "read" : "write"
      if (source[index + 1] === "&") {
        word = "&"
        index++
      }
    } else if (/[&|()\r\n]/.test(char)) finishCommand()
    else if (/\s/.test(char)) finishWord()
    else word = (word ?? "") + char
  }
  finishCommand()
  return { commands, complete: !quoted }
}

export * as ArenaWindowsShell from "./windows-shell.js"
