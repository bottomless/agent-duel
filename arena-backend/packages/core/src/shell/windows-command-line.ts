import path from "node:path"

// Agent Duel vendor patch: an oversized shell invocation on Windows can leave the tool waiting for a spawn
// that never reports ready. Measure argv as one Windows command line, not as UTF-8 bytes or JS code points.
function quotedLength(arg: string) {
  if (!arg.length) return 2 // ""
  if (!/[ \t"]/.test(arg)) return arg.length
  let length = arg.length + 2 // surrounding quotes
  let slashes = 0
  for (let i = 0; i < arg.length; i++) {
    if (arg[i] === "\\") {
      slashes++
      continue
    }
    // A literal quote needs an escape, and backslashes before it must be doubled.
    if (arg[i] === '"') length += 1 + slashes
    slashes = 0
  }
  return length + slashes // backslashes before the closing quote are doubled too
}

// cross-spawn 7 (`util/src/cross-spawn-spawner.ts`) runs a file that is not an .exe or .com, such as a .cmd
// wrapper, as `cmd.exe /d /s /c "<file> <args>"`, escaping each part the way its lib/util/escape.js does.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g
const cmdEscapedCommand = (file: string) => file.replace(CMD_META, "^$1")
const cmdEscapedArgument = (arg: string) =>
  `"${arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, "$1$1")}"`.replace(CMD_META, "^$1")

function launchedThroughCmd(shell: string) {
  const extension = /\.[^.\\/]+$/.exec(shell)?.[0].toLowerCase()
  return extension !== undefined && extension !== ".exe" && extension !== ".com"
}

// cmd.exe reads at most 8,191 UTF-16 units of its whole command line, its own path and switches included: on a
// Windows PC, `C:\WINDOWS\system32\cmd.exe /c <text>` ran with 8,160 units of text and failed with 8,161.
const CMD_LIMIT = 8_191

// Windows allows 32,767 UTF-16 units per command line. Git for Windows' bin\bash.exe starts
// usr\bin\bash.exe again with a slightly longer line, so leave room for that second launch.
export const WINDOWS_COMMAND_LINE_LIMIT = 32_767 - 1_024

// Git Bash (MSYS) cuts a single argument after 8,186 UTF-16 units and runs the rest without an error, so
// `bash -c <command>` ran a truncated command and exited 0 (#327; Git for Windows 2.56.1, both bin\bash.exe and
// usr\bin\bash.exe, from Bun and from .NET; the same unit count for ASCII and for ğ, which is two UTF-8 bytes).
// Many shorter arguments still fit in the Windows limit, but the shell tool passes the whole command as one.
export const MSYS_ARGUMENT_LIMIT = 8_000
const MSYS_SHELLS = new Set(["bash", "sh", "zsh"])

export function windowsCommandLineError(shell: string, args: readonly string[]): string | undefined {
  const advice = "Split the command or use the write tool to save a script and run it by path."
  const cmdError = `Shell command is too long for cmd.exe (8,191 UTF-16 units). ${advice}`
  // One space before each argument; CreateProcessW adds a terminating NUL, which cmd.exe's limit leaves out.
  const line = args.reduce((n, arg) => n + 1 + quotedLength(arg), quotedLength(shell))
  // ShellSelect passes the command text to cmd.exe after /c, quoted and escaped for the launch.
  if (args[0] === "/c" && args[1] && line > CMD_LIMIT) return cmdError
  if (launchedThroughCmd(shell)) {
    const text = [cmdEscapedCommand(shell), ...args.map(cmdEscapedArgument)].join(" ")
    const comspec = process.env.comspec || "cmd.exe" // what cross-spawn launches
    if (`${comspec} /d /s /c "${text}"`.length > CMD_LIMIT) return cmdError
  } else {
    const name = path.win32.parse(shell).name.toLowerCase()
    if (MSYS_SHELLS.has(name) && args.some((arg) => arg.length > MSYS_ARGUMENT_LIMIT)) {
      return `Shell command is too long for ${name} on Windows (limit ${MSYS_ARGUMENT_LIMIT.toLocaleString("en-US")} UTF-16 units). ${advice}`
    }
  }
  if (line + 1 > WINDOWS_COMMAND_LINE_LIMIT) {
    return `Shell command is too long for Windows (limit ${WINDOWS_COMMAND_LINE_LIMIT.toLocaleString("en-US")} UTF-16 units, including the shell and its arguments). ${advice}`
  }
  return undefined
}
