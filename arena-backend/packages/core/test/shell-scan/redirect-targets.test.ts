// Agent Duel vendor patch: Arena's battle shell check reads redirect targets from this scan when the bash
// grammar it parses with first cannot read a command.
import { describe, expect, test } from "bun:test"
import { ShellScan } from "../../src/shell/scan.js"

function targets(input: string, dialect: ShellScan.Dialect = "zsh") {
  const result = ShellScan.scan(input, dialect, { redirects: true })
  if (result.kind !== "scanned") throw new Error(`${input} is opaque: ${result.reason}`)
  return result.commands.map((command) => [command.words, command.redirects])
}

describe("redirect targets", () => {
  test("lists each command's file redirects in order", () => {
    expect(targets("echo hi > out.txt 2> err.txt | tee -a log >> all.log")).toEqual([
      [
        ["echo", "hi"],
        [
          { operator: ">", target: "out.txt" },
          { operator: ">", target: "err.txt" },
        ],
      ],
      [["tee", "-a", "log"], [{ operator: ">>", target: "all.log" }]],
    ])
  })

  test("reads the bash grammar's blind spot: a heredoc followed by a redirect and a pipe", () => {
    expect(targets("python3 - <<'PY' > /tmp/x.txt 2>&1 | tail -5\nprint(1)\nPY")).toEqual([
      [["python3", "-"], [{ operator: ">", target: "/tmp/x.txt" }]],
      [["tail", "-5"], undefined],
    ])
  })

  test("leaves out heredoc delimiters, here-strings and descriptor copies", () => {
    expect(targets("cat <<'EOF' 2>&1 >&-\nhi\nEOF")).toEqual([[["cat"], undefined]])
    expect(targets("cat <<< hello")).toEqual([[["cat"], undefined]])
  })

  test("keeps input redirects, file copies and computed targets as written", () => {
    expect(targets(`wc -l < in.txt >& "$TMPDIR/x" &> both.log`, "bash")).toEqual([
      [
        ["wc", "-l"],
        [
          { operator: "<", target: "in.txt" },
          { operator: ">&", target: "$TMPDIR/x" },
          { operator: "&>", target: "both.log" },
        ],
      ],
    ])
  })

  test("gives a group's redirect to the command that stands for the group", () => {
    expect(targets("{ echo a; echo b; } > out.txt").at(-1)?.[1]).toEqual([{ operator: ">", target: "out.txt" }])
  })

  test("adds nothing unless asked", () => {
    const result = ShellScan.scan("echo hi > out.txt", "zsh")
    expect(result.kind === "scanned" && result.commands.map((command) => "redirects" in command)).toEqual([false])
  })
})

// Arena reads a contestant's PowerShell command from this scan on a PC without Git Bash.
describe("PowerShell redirect targets", () => {
  function commands(input: string) {
    const result = ShellScan.scanPowerShell(input, { redirects: true })
    if (result.kind !== "scanned") throw new Error(`${input} is opaque: ${result.reason}`)
    return result.commands
  }

  test("lists each command's file redirects as written, without the stream number", () => {
    expect(commands(`echo hi > "$HOME\\a b.txt" 2>> ~\\err.txt 3>&1`).map((command) => command.redirects)).toEqual([
      [
        { operator: ">", target: `"$HOME\\a b.txt"` },
        { operator: ">>", target: "~\\err.txt" },
      ],
    ])
    expect(commands(`'text' *> out.txt; ls`).map((command) => command.redirects)).toEqual([
      [{ operator: ">", target: "out.txt" }],
      undefined,
    ])
  })

  test("tells which commands share a pipeline and which are in a block", () => {
    const list = commands("gci x | ? { Test-It } | ri; if ($a) { cd b }; ls")
    expect(list.map((command) => [command.words[0], command.nested ?? false])).toEqual([
      ["gci", false],
      ["?", false],
      ["Test-It", true],
      ["ri", false],
      ["cd", true],
      ["ls", false],
    ])
    const pipelines = list.map((command) => command.pipeline)
    expect([pipelines[1], pipelines[3]]).toEqual([pipelines[0], pipelines[0]])
    expect(new Set([0, 2, 4, 5].map((index) => pipelines[index])).size).toBe(4)
  })

  test("adds nothing unless asked", () => {
    const result = ShellScan.scanPowerShell("echo hi > out.txt")
    expect(result.kind === "scanned" && Object.keys(result.commands[0]!).sort()).toEqual([
      "rawWords",
      "resource",
      "statementHead",
      "wordEnds",
      "words",
    ])
  })
})
