import { expect, test } from "bun:test"
import { windowsCommandLineError } from "@opencode/core/shell/windows-command-line"

test("counts the executable, switches, separators and terminating NUL against the Windows limit", () => {
  const shell = "C:\\Program Files\\Git\\bin\\bash.exe"
  const prefix = `"${shell}" -c `
  const fits = "x".repeat(32_767 - prefix.length - 1)
  expect(windowsCommandLineError(shell, ["-c", fits])).toBeUndefined()
  expect(windowsCommandLineError(shell, ["-c", fits + "x"])).toBe(
    "Shell command is too long for Windows (32,767 UTF-16 units including the shell and its arguments). Split the command or use the write tool to save a script and run it by path.",
  )
})

test("uses UTF-16 units, not bytes or Unicode code points", () => {
  const fits = "😀".repeat(16_380) // 32,760 units plus `sh -c ` and NUL
  expect(windowsCommandLineError("sh", ["-c", fits])).toBeUndefined()
  expect(windowsCommandLineError("sh", ["-c", fits + "😀"])).toContain("too long for Windows")
})

test("counts the escapes before embedded and closing quotes", () => {
  // Both the backslash before the literal quote and the trailing backslash double inside quotes.
  const suffix = '\\" \\'
  const encodedSuffix = '\\\\\\" \\\\'
  const command = "x".repeat(32_767 - `sh -c "${encodedSuffix}"`.length - 1) + suffix
  expect(windowsCommandLineError("sh", ["-c", command])).toBeUndefined()
  expect(windowsCommandLineError("sh", ["-c", "x" + command])).toContain("too long for Windows")
})

test("also respects cmd.exe's smaller command text limit without imposing it on other shells", () => {
  const command = "x".repeat(8_191)
  expect(windowsCommandLineError("cmd.exe", ["/c", command])).toBeUndefined()
  expect(windowsCommandLineError("cmd.exe", ["/c", command + "x"])).toContain("8,191")
  expect(windowsCommandLineError("pwsh.exe", ["-Command", command + "x"])).toBeUndefined()
})
