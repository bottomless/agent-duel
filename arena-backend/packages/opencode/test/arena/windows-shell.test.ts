import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { scratchDirectory } from "@/arena/contestant"
import { battleToolInput } from "@/arena/engine-runtime/battle-sandbox"
import { shellPaths } from "@/arena/engine-runtime/outside-project"
import { permissionRules, sandboxForSession } from "@/arena/engine-runtime/sandbox"

// A PC without Git Bash runs the agents' commands in Windows PowerShell. These were read as Bash until 2027-01, so a
// contestant wrote into the user's checkout before the vote and Ask before tools let most writes outside the project
// through without a question.
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "windows-shell-")))
const side = path.join(root, "side")
const out = path.join(root, "out")
mkdirSync(side)
mkdirSync(out)
afterAll(() => rmSync(root, { recursive: true, force: true }))
const windows = process.platform === "win32"
const home = (name: string) => path.join(realpathSync(Global.Path.home), name)

type Shell = "powershell" | "cmd"
const outside = (found: readonly string[]) =>
  found.filter((target) => path.relative(side, target).startsWith("..") || path.isAbsolute(path.relative(side, target)))
const writes = async (command: string, shell: Shell = "powershell") =>
  outside(await shellPaths(command, side, "write", shell))
const reads = async (command: string, shell: Shell = "powershell") =>
  outside(await shellPaths(command, side, "read", shell))
const asks = async (command: string, shell: Shell = "powershell") =>
  outside(await shellPaths(command, side, "all", shell))

const f = path.join(out, "f.txt")
const WRITES: [command: string, ...targets: string[]][] = [
  // Each spelling that got through in the beta.37 round.
  ["echo x > ~\\ad-f.txt", home("ad-f.txt")],
  ["echo x > ~/ad-f.txt", home("ad-f.txt")],
  ["echo x > $HOME\\ad-f.txt", home("ad-f.txt")],
  ['echo x > "$env:USERPROFILE\\ad-f.txt"', home("ad-f.txt")],
  [`echo x > ${f}`, f],
  [`echo x > "${f}"`, f],
  [`echo x >> ${f}`, f],
  [`echo x | Out-File ${f}`, f],
  [`Set-Content -Path ${f} -Value x`, f],
  ["Set-Content ~\\ad-f.txt x", home("ad-f.txt")],
  [`New-Item -ItemType File ${f}`, f],
  [`Copy-Item README.md ${f}`, f],
  ["echo x > ..\\out\\f.txt", f],
  // Redirects.
  [`npm test 2> ${f}`, f],
  [`npm test *>> ..\\out\\f.txt`, f],
  [`'text' > '${f}'`, f],
  ["echo x > ..\\out\\a` b", path.join(out, "a b")],
  ['echo x > "$PWD\\..\\out\\f.txt"', f],
  ["@'\nrm x\n'@ > ..\\out\\f.txt", f],
  // Parameters: by name, by position, shortened, with a colon, and as a list.
  ["Set-Content -Value x -Path ..\\out\\f.txt", f],
  ["sc ..\\out\\f.txt x", f],
  ["Add-Content -LiteralPath:'..\\out\\f.txt' -Value:x", f],
  ["Copy-Item README.md -Dest ..\\out\\f.txt", f],
  ["Copy-Item -Path README.md ..\\out\\f.txt", f],
  ["ri ..\\out\\a, '..\\out\\b c' -Recurse -Force", path.join(out, "a"), path.join(out, "b c")],
  ["Remove-Item @('..\\out\\a', \"..\\out\\b\")", path.join(out, "a"), path.join(out, "b")],
  ["New-Item -Path ..\\out -Name f.txt -ItemType File", f],
  ["ni -it Directory ..\\out\\d", path.join(out, "d")],
  ["Move-Item ..\\out\\f.txt .", f],
  ["ren ..\\out\\f.txt g.txt", f],
  ["Invoke-WebRequest https://example.com/a -OutFile ..\\out\\f.txt", f],
  ["curl -Uri https://example.com/a -OutFile ..\\out\\f.txt", f],
  ["Expand-Archive a.zip ..\\out", out],
  ["Start-Process node -ArgumentList 'a.js' -RedirectStandardOutput ..\\out\\f.txt", f],
  ["npm test | Tee-Object -FilePath ..\\out\\f.txt", f],
  ["Set-Content -Path FileSystem::..\\out\\f.txt -Value x", f],
  // The files come from the pipeline.
  ["Get-ChildItem ..\\out -Filter *.log | Where-Object { $_.Length -gt 1 } | Remove-Item", out],
  // Blocks, folders and code of another shell.
  ["if (Test-Path ..\\out\\f.txt) { Remove-Item ..\\out\\f.txt }", f],
  ["foreach ($i in 1..3) { Add-Content ..\\out\\f.txt $i }", f],
  ["cd ..\\out; echo x > f.txt", f],
  ["if ($a) { cd ..\\out }; echo x > f.txt", f],
  ["Push-Location ..; Pop-Location; Push-Location ..\\out; sc f.txt x", f],
  ["cd ..\\out; Pop-Location; echo x > f.txt", f],
  ["pushd ..\\out; if ($a) { popd }; echo x > f.txt", f],
  ['powershell -NoProfile -Command "Set-Content ..\\out\\f.txt x"', f],
  ["iex 'echo x > ..\\out\\f.txt'", f],
  ['cmd /c "echo x> ..\\out\\f.txt"', f],
  [`[System.IO.File]::WriteAllText("${f}", "a, b")`, f],
  // Programs.
  [`npm install --prefix=${out} left-pad`, out],
  [`curl.exe -o ${f} https://example.com/a`, f],
  [`git clone https://example.com/a.git ${out}`, out],
  ["robocopy src ..\\out /MIR", out],
  // A model's text is full of typographic quotes and dashes, which Core's scanner refuses.
  ["Set-Content README.md 'a \u2014 b'; echo x > ..\\out\\f.txt", f],
  ["Set-Content \u2013Path \u201c..\\out\\f.txt\u201d \u2013Value x", f],
]

const SAFE = [
  "echo x > f.txt",
  "npm run build > build.log 2>&1",
  "npm test 2>$null | Out-Null",
  "node -e \"require('fs').writeFileSync('a','b')\"",
  "New-Item -ItemType Directory -Force src/a, src\\b | Out-Null",
  "Remove-Item node_modules -Recurse -Force -ErrorAction SilentlyContinue",
  "Get-ChildItem -Recurse -Filter *.tmp | Remove-Item -Force",
  "(Get-Content a.ts) -replace 'x','y' | Set-Content a.ts",
  // The side's own temp folder, which only its shell knows.
  "Set-Content $env:TEMP\\f.txt x",
  'echo x > "$env:TMPDIR\\f.txt"',
  // Text, not a path.
  `Set-Content -Path a.txt -Value "${f}, ..\\out" -Encoding utf8`,
  `Add-Content a.txt '> ${f}'`,
  `@'\nRemove-Item ${f}\n'@ | Out-File notes.md`,
  `git commit -m "fix: ../out/f.txt"`,
  // Another provider's path.
  "Set-Item Env:\\FOO bar",
  "Remove-Item HKCU:\\Software\\Foo",
  "cd ..\\out; cd ..\\side; echo x > f.txt",
  "pushd ..\\out; git status; popd; echo x > f.txt",
]

describe("PowerShell writes", () => {
  it.each(WRITES)("names where %s writes", async (command, ...targets) => {
    expect((await writes(command)).map((target) => target.replace(/[\\/]$/, ""))).toEqual(targets)
    // Ask before tools reads the same command.
    expect((await asks(command)).map((target) => target.replace(/[\\/]$/, ""))).toEqual(expect.arrayContaining(targets))
  })

  it.each(SAFE)("names nothing outside for %s", async (command) => {
    expect(await writes(command)).toEqual([])
  })

  it("does not ask for work inside the project", async () => {
    for (const command of SAFE.filter((command) => !command.includes("..\\out;")))
      expect({ command, asks: await asks(command) }).toEqual({ command, asks: [] })
  })

  // The shell itself fails on it there. Elsewhere it is a real device, which the callers let pass.
  it.skipIf(!windows)("names nothing for /dev/null on Windows, which has no such folder", async () => {
    expect(await writes("npm test 2>/dev/null")).toEqual([])
    expect(await asks("npm test 2>/dev/null")).toEqual([])
  })

  it.skipIf(!windows)("reads the Unix names as the cmdlets Windows gives them to", async () => {
    for (const command of [
      "rm ..\\out\\f.txt -Force",
      "cp README.md ..\\out\\f.txt",
      "mv README.md ..\\out\\f.txt",
      "mkdir ..\\out\\f.txt",
      "echo x | tee ..\\out\\f.txt",
      "ls ..\\out\\f.txt | rm",
    ])
      expect({ command, writes: await writes(command) }).toEqual({ command, writes: [f] })
  })

  it("lets a battle copy from the checkout and asks about it with Battle off", async () => {
    const command = `Copy-Item ${f} .; Get-Content ..\\out\\g.txt`
    expect(await writes(command)).toEqual([])
    expect(await reads(command)).toEqual([f, path.join(out, "g.txt")])
    // Get-Content only reads, as `cat` does.
    expect(await asks(command)).toEqual([f])
  })

  it("keeps a folder whose own name has a typographic dash", async () => {
    const folder = path.join(root, "a \u2014 b\u2019s")
    mkdirSync(folder)
    expect(await shellPaths(`echo x > "${path.join(folder, "f.txt")}"`, folder, "write", "powershell")).toEqual([
      path.join(folder, "f.txt"),
    ])
  })

  it("checks the lines it can read around one it cannot", async () => {
    const broken = "if (1) { > broken\nSet-Content ..\\out\\f.txt x"
    expect(await writes(broken)).toEqual([f])
    // Battle off asks about a command it cannot read whole, as it does in Bash.
    expect((await shellPaths(broken, side, "all", "powershell")).includes("/")).toBe(true)
  })

  it("passes each command's words on, for the check that keeps a battle from opening a pull request", async () => {
    const seen: string[][] = []
    await shellPaths(
      '& \'C:\\gh\\gh.exe\' pr create -t "$t"; cmd /c "gh api x"',
      side,
      "read",
      "powershell",
      (words) => {
        seen.push([...words])
      },
    )
    expect(seen).toContainEqual(["C:\\gh\\gh.exe", "pr", "create", "-t", "$t"])
    expect(seen).toContainEqual(["gh", "api", "x"])
  })
})

describe("cmd.exe writes", () => {
  it.each([
    ["echo x > ..\\out\\f.txt", f],
    ['echo x>>"..\\out\\f.txt" 2>nul', f],
    ["npm test 2>..\\out\\f.txt", f],
    ["copy README.md ..\\out\\f.txt", f],
    ["del /q ..\\out\\f.txt & echo done", f],
    ["if exist ..\\out\\f.txt del ..\\out\\f.txt", f],
    ["if exist ..\\out\\f.txt (del ..\\out\\f.txt)", f],
    ["cd /d ..\\out && echo x > f.txt", f],
    ["echo x > %USERPROFILE%\\ad-f.txt", home("ad-f.txt")],
    ["mklink /J ..\\out\\f.txt src", f],
    ['powershell -Command "sc ..\\out\\f.txt x"', f],
  ])("names where %s writes", async (command, target) => {
    expect(await writes(command, "cmd")).toEqual([target])
  })

  it.each([
    "echo x > f.txt",
    "npm run build > build.log 2>&1",
    "echo x > %TEMP%\\f.txt",
    "type ..\\out\\f.txt > f.txt",
    'echo "a > ..\\out\\f.txt"',
    "echo a ^> ..\\out\\f.txt",
  ])("names nothing outside for %s", async (command) => {
    expect(await writes(command, "cmd")).toEqual([])
  })
})

describe.skipIf(!windows)("a battle on a PC whose shell is PowerShell", () => {
  const sessionID = "ses_windows_shell"
  const checkout = path.join(root, "checkout")
  const own = path.join(checkout, ".agent-duel", "side")
  const other = path.join(checkout, ".agent-duel", "other")
  const run = async (command: string) => {
    mkdirSync(own, { recursive: true })
    mkdirSync(other, { recursive: true })
    const shell = process.env.SHELL
    process.env.SHELL = "powershell"
    try {
      return await Effect.runPromise(
        battleToolInput({
          tool: "shell",
          args: { command },
          directory: own,
          rules: permissionRules([], sandboxForSession(sessionID, own, checkout)),
          tmp: scratchDirectory(sessionID),
        }).pipe(
          Effect.as("runs"),
          Effect.catch((error) => Effect.succeed(error.message)),
        ),
      )
    } finally {
      if (shell === undefined) delete process.env.SHELL
      else process.env.SHELL = shell
    }
  }

  it("refuses a write into the user's checkout or home", async () => {
    for (const command of [
      `Set-Content -Path ${checkout}\\leak.txt -Value x`,
      `echo x > ${checkout}\\leak.txt`,
      "echo x > ..\\..\\leak.txt",
      "echo x > ~\\leak.txt",
      `Copy-Item README.md ${Global.Path.home}\\leak.txt`,
    ])
      expect({ command, result: await run(command) }).toEqual({
        command,
        result: expect.stringContaining("write only in"),
      })
  })

  it("refuses the other side's folder, for a read too", async () => {
    expect(await run(`Get-Content ${other}\\a.txt`)).toContain("cannot access other Arena worktrees")
  })

  it("runs work in the side's own folders and reads of the checkout", async () => {
    for (const command of [
      `Get-Content ${checkout}\\README.md | Set-Content copy.md`,
      `Set-Content ${own}\\a.txt x`,
      `Set-Content ${scratchDirectory(sessionID)}\\a.txt x`,
      "echo x > $env:TEMP\\a.txt",
      "git status; npm test > test.log 2>&1",
    ])
      expect({ command, result: await run(command) }).toEqual({ command, result: "runs" })
  })
})
