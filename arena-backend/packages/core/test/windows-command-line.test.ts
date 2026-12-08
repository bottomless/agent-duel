import { expect, test } from "bun:test"
import {
  MSYS_ARGUMENT_LIMIT,
  WINDOWS_COMMAND_LINE_LIMIT,
  windowsCommandLineError,
} from "@opencode/core/shell/windows-command-line"

// Nushell takes `-c` like the POSIX shells but is a native Windows program, so only the system limit applies to it.
test("counts the executable, switches, separators and terminating NUL against the limit", () => {
  const shell = "C:\\Program Files\\nu\\bin\\nu.exe"
  const prefix = `"${shell}" -c `
  const fits = "x".repeat(WINDOWS_COMMAND_LINE_LIMIT - prefix.length - 1)
  expect(windowsCommandLineError(shell, ["-c", fits])).toBeUndefined()
  expect(windowsCommandLineError(shell, ["-c", fits + "x"])).toBe(
    "Shell command is too long for Windows (limit 31,743 UTF-16 units, including the shell and its arguments). Split the command or use the write tool to save a script and run it by path.",
  )
})

test("uses UTF-16 units, not bytes or Unicode code points", () => {
  const fits = "😀".repeat(15_868) // 31,736 units plus `nu -c ` and NUL
  expect(windowsCommandLineError("nu", ["-c", fits])).toBeUndefined()
  expect(windowsCommandLineError("nu", ["-c", fits + "😀"])).toContain("too long for Windows")
})

test("counts the escapes before embedded and closing quotes", () => {
  // Both the backslash before the literal quote and the trailing backslash double inside quotes.
  const suffix = '\\" \\'
  const encodedSuffix = '\\\\\\" \\\\'
  const command = "x".repeat(WINDOWS_COMMAND_LINE_LIMIT - `nu -c "${encodedSuffix}"`.length - 1) + suffix
  expect(windowsCommandLineError("nu", ["-c", command])).toBeUndefined()
  expect(windowsCommandLineError("nu", ["-c", "x" + command])).toContain("too long for Windows")
})

test("counts cmd.exe's whole command line against its limit, without imposing it on other shells", () => {
  // Measured on Windows: this cmd.exe ran 8,160 units of /c text and refused 8,161.
  const shell = "C:\\WINDOWS\\system32\\cmd.exe"
  const command = "x".repeat(8_160)
  expect(windowsCommandLineError(shell, ["/c", command])).toBeUndefined()
  expect(windowsCommandLineError(shell, ["/c", command + "x"])).toContain("8,191")
  expect(windowsCommandLineError("pwsh.exe", ["-Command", command + "x"])).toBeUndefined()
})

test("leaves room below the 32,767-unit system limit for Git Bash's second launch", () => {
  expect(WINDOWS_COMMAND_LINE_LIMIT).toBe(31_743)
  const shell = "C:\\Program Files\\nu\\bin\\nu.exe"
  const command = "x".repeat(32_767 - `"${shell}" -c `.length - 1)
  expect(windowsCommandLineError(shell, ["-c", command])).toContain("too long for Windows")
})

test("counts the quotes cmd.exe receives once its command text is escaped for the launch", () => {
  // 6,005 units as typed; each quote gains a backslash and the whole text is quoted.
  const command = "echo " + '"a" '.repeat(1_500)
  expect(command.length).toBeLessThan(8_191)
  expect(windowsCommandLineError("cmd.exe", ["/c", command])).toContain("8,191")
})

test("applies cmd.exe's limit to a .cmd shell, which runs through cmd.exe with escaped arguments", () => {
  const shell = "C:\\tools\\bash.cmd"
  expect(windowsCommandLineError(shell, ["-c", "echo " + "x".repeat(9_000)])).toContain("8,191")
  // `<comspec> /d /s /c "^"C:\tools\bash.cmd^" ^"-c^" ^"x…^""`, escaped the way cross-spawn does.
  const launch = `${process.env.comspec || "cmd.exe"} /d /s /c `
  const fits = "x".repeat(8_191 - launch.length - '"C:\\tools\\bash.cmd ^"-c^" ^"^""'.length)
  expect(windowsCommandLineError(shell, ["-c", fits])).toBeUndefined()
  expect(windowsCommandLineError(shell, ["-c", fits + "x"])).toContain("8,191")
  expect(windowsCommandLineError("C:\\Program Files\\nu\\bin\\nu.exe", ["-c", fits + "x"])).toBeUndefined()
})

test("refuses a Git Bash command that MSYS would cut, counted in UTF-16 units", () => {
  expect(MSYS_ARGUMENT_LIMIT).toBe(8_000)
  for (const shell of [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\msys64\\usr\\bin\\zsh.exe",
    "sh",
  ]) {
    expect(windowsCommandLineError(shell, ["-c", "x".repeat(8_000)])).toBeUndefined()
    expect(windowsCommandLineError(shell, ["-c", "x".repeat(8_001)])).toContain("limit 8,000 UTF-16 units")
    // MSYS cut ğ (two UTF-8 bytes) at the same unit count as ASCII.
    expect(windowsCommandLineError(shell, ["-c", "ğ".repeat(8_000)])).toBeUndefined()
    expect(windowsCommandLineError(shell, ["-c", "ğ".repeat(8_001)])).toContain("limit 8,000 UTF-16 units")
    // An emoji is two units.
    expect(windowsCommandLineError(shell, ["-c", "😀".repeat(4_000)])).toBeUndefined()
    expect(windowsCommandLineError(shell, ["-c", "😀".repeat(4_001)])).toContain("limit 8,000 UTF-16 units")
  }
  expect(windowsCommandLineError("C:\\Program Files\\Git\\bin\\bash.exe", ["-c", "x".repeat(8_001)])).toBe(
    "Shell command is too long for bash on Windows (limit 8,000 UTF-16 units). Split the command or use the write tool to save a script and run it by path.",
  )
  // Many short arguments are fine; only one long argument is cut.
  expect(
    windowsCommandLineError(
      "bash.exe",
      Array.from({ length: 3_000 }, () => "x".repeat(8)),
    ),
  ).toBeUndefined()
})
