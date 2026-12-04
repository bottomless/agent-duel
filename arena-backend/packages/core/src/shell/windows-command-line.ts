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

// Windows allows 32,767 UTF-16 units per command line. Git for Windows' bin\bash.exe starts
// usr\bin\bash.exe again with a slightly longer line, so leave room for that second launch.
export const WINDOWS_COMMAND_LINE_LIMIT = 32_767 - 1_024

export function windowsCommandLineError(shell: string, args: readonly string[]): string | undefined {
  const advice = "Split the command or use the write tool to save a script and run it by path."
  // ShellSelect passes the command text to cmd.exe after /c. Its own limit is lower than CreateProcessW's.
  if (args[0] === "/c" && args[1] && args[1].length > 8_191) {
    return `Shell command is too long for cmd.exe (8,191 UTF-16 units). ${advice}`
  }
  // CreateProcessW counts one space before each argument and a terminating NUL.
  const length = args.reduce((n, arg) => n + 1 + quotedLength(arg), quotedLength(shell) + 1)
  if (length > WINDOWS_COMMAND_LINE_LIMIT) {
    return `Shell command is too long for Windows (limit ${WINDOWS_COMMAND_LINE_LIMIT.toLocaleString("en-US")} UTF-16 units, including the shell and its arguments). ${advice}`
  }
  return undefined
}
