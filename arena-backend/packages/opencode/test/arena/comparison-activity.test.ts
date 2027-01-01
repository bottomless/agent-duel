import { describe, expect, test } from "bun:test"
import { REDACTED_THINKING } from "@agent-duel/arena-service/reasoning"
import { activity, checkFacts, showedOutput } from "@/arena/comparison-activity"

const history = [
  { info: { id: "msg_100", role: "assistant" }, parts: [{ type: "text", text: "earlier turn" }] },
  { info: { id: "msg_200", role: "user" }, parts: [{ type: "text", text: "current prompt" }] },
]

function message(id: number, role: "user" | "assistant", parts: unknown[]) {
  return { info: { id: `msg_${id}`, role }, parts }
}

function text(value: string) {
  return { type: "text", text: value }
}

function shell(command: string, output = "", exit: number | null = 0, status = "completed") {
  return {
    type: "tool",
    tool: "shell",
    state: { status, input: { command }, output, metadata: exit === null ? {} : { exit } },
  }
}

function edit(filePath: string) {
  return { type: "tool", tool: "edit", state: { status: "completed", input: { filePath }, output: "Edit applied" } }
}

function read(filePath: string, output = "") {
  return { type: "tool", tool: "read", state: { status: "completed", input: { filePath }, output } }
}

/** One assistant message after the prompt holding these parts. */
function turn(...parts: unknown[]) {
  return activity([...history, message(300, "assistant", parts)], "msg_200", new Set())
}

describe("Arena comparison activity", () => {
  test("reads only the turn after its prompt, without reasoning, and blinds each contestant", () => {
    const result = activity(
      [
        ...history,
        message(300, "assistant", [
          { type: "reasoning", text: "private deliberation" },
          read("/w/arena/worktrees/chat/generation-2-a/src/app.ts"),
          shell("git commit -m 'Change by acme/model-x'", "[main 1a2b3c] Change by acme/model-x", 0),
          text("Done. I am acme/model-x, assignment 0f1e2d3c."),
        ]),
      ],
      "msg_200",
      new Set(["acme/model-x", "0f1e2d3c"]),
    )

    expect(result.log).not.toContain("earlier turn")
    expect(result.log).not.toContain("current prompt")
    expect(result.log).not.toContain("private deliberation")
    expect(JSON.stringify(result)).not.toContain("acme/model-x")
    expect(JSON.stringify(result)).not.toContain("0f1e2d3c")
    expect(result.log).toBe(
      [
        "- read src/app.ts",
        "- ran `git commit -m 'Change by contestant'` → exit 0",
        "- (its final answer, below)",
      ].join("\n"),
    )
    expect(result.finalAnswer).toBe("Done. I am contestant, assignment contestant.")
    expect(result.git).toEqual([{ action: "committed", command: "git commit -m 'Change by contestant'" }])
  })

  test("fails closed without a durable prompt boundary", () => {
    const result = activity([message(300, "assistant", [text("Done.")])], undefined, new Set())
    expect(result.log).toBe("")
    expect(result.finalAnswer).toBe("")
  })

  test("drops tool calls the runtime swept without running them", () => {
    const result = turn(edit("src/a.ts"), {
      type: "tool",
      tool: "unknown",
      state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } },
    })
    expect(result.log).toBe("- edited src/a.ts")
  })

  test("keeps each answer the developer replied to apart from the final answer", () => {
    const result = activity(
      [
        ...history,
        message(300, "assistant", [text("Plan: add a retry."), read("src/a.ts"), text("Added the retry.")]),
        message(310, "user", [
          text("Make it three attempts."),
          { type: "file", mime: "image/png", filename: "error.png" },
        ]),
        message(320, "assistant", [edit("src/a.ts"), text("Now three attempts.")]),
      ],
      "msg_200",
      new Set(),
    )
    expect(result.log).toBe(
      [
        "- said: Plan: add a retry.",
        "- read src/a.ts",
        "- answered the developer (its answer 1, below)",
        "- THE DEVELOPER wrote: Make it three attempts.",
        "- THE DEVELOPER attached an image error.png",
        "- edited src/a.ts",
        "- (its final answer, below)",
      ].join("\n"),
    )
    expect(result.answers).toEqual(["Added the retry."])
    expect(result.finalAnswer).toBe("Now three attempts.")
  })

  test("groups reads, searches and edits, and places a Windows worktree path in the project", () => {
    const result = turn(
      read("D:\\arena\\generation-6-a\\app\\main.py"),
      read("D:\\arena\\generation-6-a\\app\\util.py"),
      { type: "tool", tool: "grep", state: { status: "completed", input: { pattern: "retry" }, output: "" } },
      edit("D:\\arena\\generation-6-a\\app\\main.py"),
      {
        type: "tool",
        tool: "apply_patch",
        state: {
          status: "completed",
          input: { patchText: "*** Begin Patch\n*** Add File: app/new.py\n+x = 1\n*** End Patch" },
          output: "",
        },
      },
    )
    expect(result.log).toBe(
      ["- read 2: app/main.py, app/util.py", "- searched retry", "- edited 2: app/main.py, app/new.py"].join("\n"),
    )
    expect(result.edits).toHaveLength(2)
  })

  test("recognises a check by the program it runs, through wrappers and launchers", () => {
    const commands = [
      "cd /w/generation-1-a && TMPDIR=/tmp npx vitest run src/a.test.ts 2>&1 | tail -20",
      "bash -lc 'cd app && uv run pytest -q'",
      "nix develop --command cargo test",
      "npm -w app run test:unit",
      "pnpm --filter web typecheck",
      "nox -s lint typecheck > .nox.log",
      "python3 -m mypy src",
    ]
    const result = turn(...commands.map((command) => shell(command, "ok", 0)))
    expect(result.checks.map((check) => [check.command, check.kind])).toEqual([
      // A check is named by its program, its launcher (`npx`, `uv run`, `nix develop`) dropped.
      ["vitest run src/a.test.ts 2>&1", "tests"],
      ["pytest -q", "tests"],
      ["cargo test", "tests"],
      ["npm -w app run test:unit", "tests"],
      ["pnpm --filter web typecheck", "types"],
      ["nox -s lint typecheck > .nox.log", "lint"],
      ["nox -s lint typecheck > .nox.log", "types"],
      ["mypy src", "types"],
    ])
  })

  test("does not count an install, a listing, a file test or a heredoc that names tests", () => {
    const result = turn(
      shell("npm ci", "added 200 packages", 0),
      shell("npx vitest --help", "Usage: vitest", 0),
      shell("test -x node_modules/.bin/vitest && echo yes", "yes", 0),
      shell("cat > tests/test_retry.py <<'EOF'\nimport pytest\nEOF", "", 0),
    )
    expect(result.checks).toEqual([])
    expect(checkFacts(result)).toEqual([])
  })

  test("counts an unknown script whose output carries a test summary", () => {
    const result = turn(shell("./run-all.sh", "Ran 12 tests in 0.4s\n\nOK", 0))
    expect(result.checks.map((check) => check.kind)).toEqual(["tests"])
    expect(checkFacts(result)).toEqual(["tests: `./run-all.sh` passed — Ran 12 tests in 0.4s ⏎ OK"])
  })

  test("reads a check's result from its output before its exit code", () => {
    const result = turn(
      shell("npx vitest run", "Test Files 1 failed | 3 passed\nTests 2 failed | 40 passed", 1),
      shell("npx tsc --noEmit", "", 0),
      shell("npm run lint 2>&1 | tail -5", "lint output without a summary", 0),
      shell("npm run build; echo build=$?", "vite build\nbuild=1", 0),
    )
    expect(checkFacts(result)).toEqual([
      "tests: `vitest run` failed — Test Files 1 failed | 3 passed ⏎ Tests 2 failed | 40 passed",
      "types: `tsc --noEmit` passed",
      "lint: `npm run lint 2>&1` result unclear (exit code hidden by the command) — lint output without a summary",
      "build: `npm run build` failed — build=1",
    ])
  })

  test("calls a failure known only from its exit code by that code, and a killed run stopped", () => {
    expect(checkFacts(turn(shell("cargo test", "", 101)))).toEqual(["tests: `cargo test` failed (exit 101)"])
    expect(checkFacts(turn(shell("pytest", "collected 12 items", 143)))).toEqual([
      "tests: `pytest` stopped before it finished — collected 12 items",
    ])
  })

  test("keeps the earlier clear result when the last run of a check left none", () => {
    const result = turn(
      shell("npx vitest run", "Tests 4 passed", 0),
      shell("npx vitest run 2>&1 | tail -1", "Duration 1.2s", 0),
    )
    expect(checkFacts(result)).toEqual([
      "tests: `vitest run 2>&1` result unclear (exit code hidden by the command) — Duration 1.2s\n    - before that: `vitest run` passed — Tests 4 passed",
    ])
  })

  test("settles a piped check from a line its runner prints only on success", () => {
    expect(
      checkFacts(turn(shell("npm run build 2>&1 | tail -3", "✓ 17 modules transformed.\n✓ built in 234ms", 0))),
    ).toEqual(["build: `npm run build 2>&1` passed — ✓ 17 modules transformed. ⏎ ✓ built in 234ms"])
    // A real exit code outranks it.
    expect(checkFacts(turn(shell("npm run build", "✓ built in 234ms\nerror during postbuild", 1)))).toEqual([
      "build: `npm run build` failed (exit 1) — ✓ built in 234ms",
    ])
  })

  test("settles a background check from its later result and supersedes a duplicate run", () => {
    const started = shell(
      "npm test",
      "Command moved to the background (shell ID: sh_1)\nOutput is streaming to: /tmp/out/sh_1.out",
      null,
    )
    const install = (id: string) =>
      shell("npm install", `Command moved to the background (shell ID: ${id})\nOutput is streaming to: x`, null)
    const result = activity(
      [
        ...history,
        message(300, "assistant", [started, install("sh_2"), install("sh_3")]),
        message(310, "user", [
          {
            type: "text",
            synthetic: true,
            text: '<background-result kind="shell" id="sh_1" state="completed" command="npm test">\nTests: 9 passed\n</background-result>\n<background-result kind="shell" id="sh_3" state="completed" command="npm install">\nadded 3 packages\n</background-result>',
          },
        ]),
        message(320, "assistant", [text("All green.")]),
      ],
      "msg_200",
      new Set(),
    )
    expect(result.log).toBe(
      [
        "- started in the background: `npm test`",
        "- started in the background: `npm install`",
        "- started in the background: `npm install`",
        "- background command finished (completed): `npm test` — Tests: 9 passed",
        "- background command finished (completed): `npm install` — added 3 packages",
        "- (its final answer, below)",
      ].join("\n"),
    )
    expect(checkFacts(result)).toEqual(["tests: `npm test` passed — Tests: 9 passed"])
    expect(result.running).toEqual([])
  })

  test("says a check is still running when its result never came back", () => {
    const result = turn(shell("npx playwright test", "Command moved to the background (shell ID: sh_9)", null))
    expect(checkFacts(result)).toEqual([
      "tests: `playwright test` started in the background; no result in its transcript",
    ])
    expect(result.running).toEqual(["playwright test"])
  })

  test("reads a check's result back from the file it wrote its output to", () => {
    const result = turn(
      shell("npx playwright test > .run/e2e-full.log 2>&1", "", 0),
      read("/w/generation-1-b/.run/e2e-full.log", "Running 6 tests\n  6 passed (12.1s)"),
    )
    expect(result.checks[0]?.fromFile).toBe(true)
    expect(checkFacts(result)).toEqual([
      "tests: `playwright test > .run/e2e-full.log 2>&1` passed — Running 6 tests ⏎ 6 passed (12.1s)",
    ])
  })

  test("names a check whose program was missing as never run", () => {
    const result = turn(shell("python3 scripts/lint.py", "python3: can't open file 'scripts/lint.py'", 2))
    expect(checkFacts(result)).toEqual(["never ran, its program was missing: `python3 scripts/lint.py`"])
    expect(checkFacts(turn(shell("./run-tests.sh", "zsh: no such file or directory: ./run-tests.sh", 127)))).toEqual([
      "never ran, its program was missing: `run-tests.sh`",
    ])
    // A missing file a later command looked for says nothing about the check, whose exit code that
    // command may have replaced.
    const stat = shell("npm run build && stat dist/x.js", "stat: dist/x.js: No such file or directory", 1)
    expect(checkFacts(turn(stat))).toEqual([
      "build: `npm run build` result unclear (exit code hidden by the command) — stat: dist/x.js: No such file or directory",
    ])
    expect(checkFacts(turn(shell("npm run build && echo built", "", 1)))).toEqual([
      "build: `npm run build` failed (exit 1)",
    ])
  })

  test("flags code edited after the last check, but not a doc or a probe", () => {
    const tested = shell("npx vitest run", "Tests  3 passed", 0)
    const passed = "tests: `vitest run` passed — Tests  3 passed"
    expect(checkFacts(turn(tested, edit("src/a.ts")))).toEqual([passed, "no check ran after its last code edit"])
    expect(checkFacts(turn(edit("src/a.ts"), tested, edit("README.md")))).toEqual([
      passed,
      "a check ran after its last code edit",
    ])
    // Breaking a test to watch it fail, then restoring it, is a probe in the same command as the check.
    const probe = shell("sed -i 's/1/2/' src/a.ts && npx vitest run; git checkout src/a.ts", "Tests  1 failed", 1)
    expect(checkFacts(turn(edit("src/a.ts"), tested, probe, tested))).toEqual([
      passed,
      "a check ran after its last code edit",
    ])
    expect(checkFacts(turn(tested, shell("sed -i 's/1/2/' src/a.ts", "", 0)))).toEqual([
      passed,
      "no check ran after its last code edit",
    ])
  })

  test("reads the files of a patch, the edit tool GPT-5 models get", () => {
    const result = turn({
      type: "tool",
      tool: "patch",
      state: {
        status: "completed",
        input: {
          patchText:
            "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
        },
        output: "Success.",
      },
    })
    expect(result.log).toBe("- edited 3: src/a.ts, src/old.ts, src/new.ts")
    expect(result.edits).toHaveLength(1)
  })

  test("logs a subagent, its report, a script's tool calls and other background work", () => {
    const result = activity(
      [
        ...history,
        message(300, "assistant", [
          {
            type: "tool",
            tool: "subagent",
            state: {
              status: "completed",
              input: { agent: "explore", description: "Find the retry code", prompt: "Look for retries" },
              output: "The subagent is working in the background (sessionID: ses_1).",
            },
          },
          {
            type: "tool",
            tool: "execute",
            state: {
              status: "completed",
              input: { code: "await tools.docs.search({ q: 'retry' })" },
              output: "[]",
              metadata: { toolCalls: [{ tool: "docs_search", status: "completed" }] },
            },
          },
          {
            type: "tool",
            tool: "execute",
            state: {
              status: "completed",
              input: { code: "const page = await fetch('https://example.com/retry')\nreturn (await page.text()).slice(0, 500)" },
              output: "Retry policy",
              metadata: { toolCalls: [] },
            },
          },
        ]),
        message(310, "user", [
          {
            type: "text",
            synthetic: true,
            text: '<background-result kind="subagent" sessionID="ses_1" state="completed" description="Find the retry code">\nIt is in src/retry.ts.\n</background-result>\n<background-result kind="image" id="im_1" state="completed">\ndone\n</background-result>',
          },
        ]),
      ],
      "msg_200",
      new Set(),
    )
    expect(result.log).toBe(
      [
        "- delegated to a subagent: Find the retry code",
        "- ran a script calling docs_search",
        "- ran a script that looked up https://example.com/retry",
        "- subagent finished (completed): Find the retry code — It is in src/retry.ts.",
        "- background image finished (completed)",
      ].join("\n"),
    )
  })

  test("calls a killed check stopped, never passed", () => {
    const moved = shell("npm test", "Command moved to the background (shell ID: sh_4)", null)
    const killed = activity(
      [
        ...history,
        message(300, "assistant", [moved]),
        message(310, "user", [
          {
            type: "text",
            synthetic: true,
            text: '<background-result kind="shell" id="sh_4" state="completed" command="npm test">\nRunning 40 tests\n\nCommand was killed: out of memory\n</background-result>',
          },
        ]),
      ],
      "msg_200",
      new Set(),
    )
    expect(checkFacts(killed)).toEqual(["tests: `npm test` stopped before it finished — Running 40 tests"])
    const foreground = turn({
      type: "tool",
      tool: "shell",
      state: {
        status: "completed",
        input: { command: "pytest" },
        output: "collected 12 items\nExit code: 143 (SIGTERM)",
        metadata: { signal: "SIGTERM" },
      },
    })
    expect(checkFacts(foreground)).toEqual([
      "tests: `pytest` stopped before it finished — collected 12 items ⏎ Exit code: 143 (SIGTERM)",
    ])
    expect(foreground.log).toContain("→ killed before it finished")
  })

  test("keeps a command the developer ran apart from the side's own", () => {
    const result = activity(
      [
        ...history,
        message(300, "assistant", [shell("npm test", "Command moved to the background (shell ID: sh_1)", null)]),
        message(310, "user", [
          {
            type: "text",
            synthetic: true,
            text: 'The following shell command was executed by the user:\n<background-result kind="shell" id="sh_1" state="completed" command="npm test">\nTests 1 failed\nExit code: 1\n</background-result>',
          },
        ]),
      ],
      "msg_200",
      new Set(),
    )
    expect(result.log.split("\n").at(-1)).toBe("- THE DEVELOPER ran `npm test` — Tests 1 failed")
    expect(checkFacts(result)).toEqual(["tests: `npm test` started in the background; no result in its transcript"])
  })

  test("names a side that ran nothing", () => {
    const result = turn(text("Here is how it works."))
    expect(result.commands).toBe(0)
    expect(checkFacts(result)).toEqual([])
  })

  test("records git actions, a rebase among them", () => {
    const result = turn(shell("git fetch && git rebase origin/main", "Successfully rebased", 0), shell("git push -f"))
    expect(result.git.map((action) => action.action)).toEqual(["rewrote history or branches", "force-pushed"])
  })

  test("leaves out git that failed or ran in a checkout the side made elsewhere", () => {
    const result = turn(
      shell(
        'W="$TMPDIR/wt-merge-check"; git worktree add --detach -q "$W" HEAD && cd "$W" && git merge --no-commit origin/feature',
        "merge rc=0",
        0,
      ),
      shell('cd "$TMPDIR/probe" && git rebase origin/main', "Successfully rebased", 0),
      shell("git merge origin/feature", "", null, "error"),
      shell("git checkout -b feature && git commit -am 'Add search'", "[feature 1a2b3c] Add search", 0),
    )
    expect(result.git.map((action) => action.action)).toEqual(["committed"])
  })

  test("knows make targets, test scripts by name and xcodebuild's test action", () => {
    const kinds = (command: string) => turn(shell(command, "", 0)).checks.map((check) => check.kind)
    expect(kinds("make -C app -j4 CI=1 test")).toEqual(["tests"])
    expect(kinds("make lint")).toEqual(["lint"])
    expect(kinds("make")).toEqual(["build"])
    expect(kinds("make dev")).toEqual([])
    expect(kinds("make clean")).toEqual([])
    expect(kinds("python3 scripts/run_tests.py")).toEqual(["tests"])
    expect(kinds('node "$TMPDIR/check/cli.test.mjs"')).toEqual(["tests"])
    // A script whose name only contains the word checks nothing.
    expect(kinds("node scripts/latest.js")).toEqual([])
    expect(kinds("python contest.py")).toEqual([])
    expect(kinds("xcodebuild test -scheme App -destination 'platform=macOS'")).toEqual(["tests"])
    expect(kinds("xcodebuild -scheme App build")).toEqual(["build"])
    expect(kinds("xcodebuild -list")).toEqual([])
    expect(kinds("npm --prefix backend run lint")).toEqual(["lint"])
  })

  test("calls a type error about a missing module a failure, not a missing program", () => {
    const result = turn(
      shell(
        "npx tsc --noEmit",
        "src/a.ts(1,20): error TS2307: Cannot find module 'ajv' or its corresponding type declarations.",
        2,
      ),
    )
    expect(checkFacts(result)).toEqual([
      "types: `tsc --noEmit` failed — src/a.ts(1,20): error TS2307: Cannot find module 'ajv' or its corresponding type declarations.",
    ])
  })
})

describe("Arena comparison checks that share a command", () => {
  test("gives each check of an && chain its own result", () => {
    const result = turn(
      shell(
        "npm run typecheck && npm run build && npm test",
        [
          "> app@1.0.0 typecheck",
          "> tsc --noEmit",
          "> app@1.0.0 build",
          "> vite build",
          "✓ built in 1.20s",
          "> app@1.0.0 test",
          "> vitest run",
          "Test Files  1 failed | 3 passed (4)",
          "Tests  1 failed | 50 passed (51)",
        ].join("\n"),
        1,
      ),
    )
    expect(checkFacts(result)).toEqual([
      "tests: `npm run typecheck && npm run build && npm test` failed — Test Files  1 failed | 3 passed (4) ⏎ Tests  1 failed | 50 passed (51)",
      "types, build: `npm run typecheck && npm run build && npm test` passed — ✓ built in 1.20s",
    ])
  })

  test("leaves out a check an && chain stopped before", () => {
    const result = turn(
      shell(
        "npx eslint . && pnpm typecheck",
        "src/a.ts\n  3:1  error  Unexpected any\n\n✖ 4 problems (4 errors, 0 warnings)",
        1,
      ),
    )
    expect(checkFacts(result)).toEqual([
      "lint: `eslint . && pnpm typecheck` failed — ✖ 4 problems (4 errors, 0 warnings)",
    ])
    const errexit = turn(
      shell(
        "bash -c 'set -e; npm run lint; npm test'",
        "> app@1.0.0 lint\n> eslint .\n\n✖ 2 problems (2 errors, 0 warnings)",
        1,
      ),
    )
    expect(checkFacts(errexit)).toEqual([
      "lint: `npm run lint && npm test` failed — ✖ 2 problems (2 errors, 0 warnings)",
    ])
  })

  test("reads each nox session, and a type check and lint joined by ;", () => {
    const nox = [
      "nox > Running session lint",
      "nox > Session lint failed.",
      "nox > Running session typecheck",
      "nox > Session typecheck was successful in 10 seconds.",
      "nox > Ran multiple sessions:",
      "nox > * lint: failed",
      "nox > * typecheck: success",
    ].join("\n")
    expect(checkFacts(turn(shell("nox -s lint typecheck", nox, 1)))).toEqual([
      "types: `nox -s lint typecheck` passed — nox > Session typecheck was successful in 10 seconds.",
      "lint: `nox -s lint typecheck` failed — nox > Session lint failed.",
    ])
    const mypy =
      "src/a.py:3: error: Incompatible types\nFound 2 errors in 1 file (checked 3 source files)\nAll checks passed!"
    expect(checkFacts(turn(shell("mypy . ; ruff check .", mypy, 0)))).toEqual([
      "types: `mypy . && ruff check .` failed — Found 2 errors in 1 file (checked 3 source files)",
      "lint: `mypy . && ruff check .` passed — All checks passed!",
    ])
  })

  test("places a check whose announcement a pipe cut by the summary it printed", () => {
    const output = "> app@1.0.0 lint\n> eslint .\nTest Files  4 passed (4)\nTests  61 passed (61)"
    expect(checkFacts(turn(shell("npm run lint && npm test 2>&1 | tail -5", output, 0)))).toEqual([
      "tests, lint: `npm run lint && npm test 2>&1` passed — Test Files  4 passed (4) ⏎ Tests  61 passed (61)",
    ])
  })

  test("says only that the checks ran when nothing tells their results apart", () => {
    const result = turn(
      shell("cargo build && cargo test", "error: could not compile `app` due to 2 previous errors", 101),
    )
    expect(checkFacts(result)).toEqual(["tests, build: `cargo build && cargo test` finished; result unclear"])
  })

  test("reads a check whose exit code a later command hid from what it printed", () => {
    const prettier = "Checking formatting...\nAll matched files use Prettier code style!\n M src/a.ts"
    expect(checkFacts(turn(shell("npx prettier --check . ; git status --short", prettier, 0)))).toEqual([
      "lint: `prettier --check .` passed — All matched files use Prettier code style! ⏎ M src/a.ts",
    ])
    // Silence passes a syntax check, unless its output went somewhere else.
    expect(checkFacts(turn(shell("node --check a.js; node --check b.js; git diff --check", "", 0)))).toEqual([
      "check: `node --check a.js && node --check b.js` passed",
    ])
    expect(checkFacts(turn(shell("npx tsc --noEmit > /dev/null 2>&1; true", "", 0)))).toEqual([
      "types: `tsc --noEmit > /dev/null 2>&1` result unclear (exit code hidden by the command)",
    ])
  })

  test("names the check whose program was missing, not the others in its command", () => {
    const output =
      "npm notice run app@1.0.0 build\nnpm notice run vite build\nsh: vite: command not found\nExited with code 127"
    expect(checkFacts(turn(shell("node --check a.mjs; npm run build", output, 127)))).toEqual([
      "check: `node --check a.mjs && npm run build` finished; result unclear",
      "never ran, its program was missing: `node --check a.mjs && npm run build`",
    ])
  })
})

describe("Arena comparison showedOutput", () => {
  test("counts what a side showed after its prompt, reasoning included", () => {
    const answered = (parts: unknown[]) => [...history, message(300, "assistant", parts)]

    // A request that failed before any output leaves an assistant message with nothing in it.
    expect(showedOutput(answered([{ type: "step-start" }]), "msg_200")).toBe(false)
    expect(showedOutput(answered([text("  ")]), "msg_200")).toBe(false)
    expect(showedOutput(history, "msg_200")).toBe(false)
    expect(showedOutput(answered([text("Done.")]), "msg_200")).toBe(true)
    expect(showedOutput(answered([{ type: "reasoning", text: "Thinking it over" }]), "msg_200")).toBe(true)
    // The marker stands for thinking nobody saw. A stream can open with it before the model answers.
    const marker = { type: "reasoning", text: REDACTED_THINKING }
    expect(showedOutput(answered([marker]), "msg_200")).toBe(false)
    expect(showedOutput(answered([{ ...marker, text: `${REDACTED_THINKING}\n${REDACTED_THINKING}` }]), "msg_200")).toBe(
      false,
    )
    expect(showedOutput(answered([marker, text("Done.")]), "msg_200")).toBe(true)
    expect(showedOutput(answered([marker, { type: "tool", tool: "read", state: {} }]), "msg_200")).toBe(true)
    expect(showedOutput(answered([{ type: "tool", tool: "read", state: { status: "error" } }]), "msg_200")).toBe(true)
  })
})
