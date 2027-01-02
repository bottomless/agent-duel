import { REDACTED_THINKING } from "@agent-duel/arena-service/reasoning"
import { METADATA_KEY } from "./attachments"

/**
 * A side's turn as the difference summary reads it: a short log of what it did, its answers, and
 * facts computed from the commands it ran (each kind of check's last result, git actions, commands
 * still running). The judge weighs them against the patches.
 */

export type CheckKind = "tests" | "types" | "lint" | "build" | "check"

export interface CheckRun {
  /** The segments that run the check: `pnpm --filter cli test`, not the PATH setup around it. */
  readonly command: string
  /** The command as the log shows it. */
  readonly source: string
  readonly kind: CheckKind
  readonly step: number
  exit: number | null
  running: boolean
  /** Killed or ended by a signal before it finished, so it reported no exit code. */
  stopped: boolean
  /** Its result lines: those of its own part of the output when its command runs several checks. */
  result: string
  /** The result came from a later read of the file the check wrote its output to. */
  fromFile: boolean
  /** The checks its command runs, which share one output and one exit code. */
  readonly chain: Chain
  /** Which part of that output and exit code is its own. */
  reach: Reach
}

/** The checks a command runs, in the order it runs them. */
export interface Chain {
  readonly segments: readonly Segment[]
  /** Only `&&` joins them, or `;` under `set -e`, so a failing check ends the command. */
  readonly and: boolean
  /** How what follows the last check joins it, which says whose exit code the command reports. */
  readonly ends: Link
  /** A command that can fail follows the last check with `&&`: a non-zero exit code may be its. */
  readonly followed: boolean
  /** A check sends its output to a file or /dev/null, so a command that printed nothing proves nothing. */
  readonly muted: boolean
}

/**
 * How a part of a command joins the one before it. `and`: a failure before it ends the command
 * (`&&`, `;` under `set -e`, `|` under `pipefail`). `pipe`: it reads the output of the one before,
 * whose exit code it hides. `other`: it runs whatever happened before (`;`, `||`, a new line).
 */
type Link = "and" | "pipe" | "other"

/** A part of a command that runs a check, and the npm script or nox session its output announces. */
export interface Segment {
  readonly kind: CheckKind
  readonly name: string | undefined
}

/**
 * A check's share of its command's output. `exit`: its lines and the exit code, as for a command
 * that runs one check. `lines`: its lines; the exit code is a later check's. `passed`: an `&&` chain
 * went on past it. `unreached`: an `&&` chain stopped before it. `unknown`: nothing tells its result
 * from the others'.
 */
export type Reach = "exit" | "lines" | "passed" | "unreached" | "unknown"

export interface GitAction {
  readonly action: string
  readonly command: string
}

export interface Activity {
  readonly log: string
  /** The side's last text: its own account of its work. */
  readonly finalAnswer: string
  /** Each answer the side gave before a developer message, oldest first, the final one excluded. */
  readonly answers: readonly string[]
  readonly checks: readonly CheckRun[]
  readonly git: readonly GitAction[]
  /** The steps that edited code, docs and files outside the project excepted. */
  readonly edits: readonly number[]
  /** Commands still running when the side finished. */
  readonly running: readonly string[]
  readonly commands: number
}

const ORDER: readonly CheckKind[] = ["tests", "types", "lint", "build", "check"]

// A check is recognised by the program a command segment runs, never by a word anywhere in it:
// `test -x node_modules/.bin/vitest` or a heredoc that writes `test_*.py` is not a check. The package
// manager prefix takes the flags it may get before a script name: `npm -w app run test`.
// Flags that take a value come first, so `npm --prefix backend run lint` runs `lint`, not `backend`.
const PM = String.raw`(npm|pnpm|yarn|bun)((\s+(-w|--workspace|--prefix|-C|--filter|--dir|--cwd)\s+\S+)|(\s+--?[\w:-]+(=\S+)?))*\s+`
// make's flags and variables before its targets: `make -C app -j4 CI=1 test`. Only the targets
// named below check anything; `make dev` or `make clean` is not a build.
const MAKE = String.raw`make((\s+-[Cfj]\s*\S+)|(\s+-[\w-]+(=\S+)?)|(\s+[A-Za-z_]\w*=\S+))*`
// A script named for its tests, `test_api.py`, `run_tests.py` or `cli.test.mjs`, never `latest.js`.
const NAMED = (word: string) => String.raw`(\S*[/\\])?([\w.-]*[._-])?${word}([._-][\w.-]*)?`
const RUNNERS: ReadonlyArray<readonly [RegExp, CheckKind]> = [
  [
    /^(vitest|jest|mocha|ava|playwright test|cypress run|pytest|py\.test|unittest|nox|tox|bun test|deno test|node --test|tap|tape)\b/,
    "tests",
  ],
  [new RegExp(`^${PM}(run\\s+)?(test|e2e|spec)[\\w:-]*\\b`), "tests"],
  [
    /^(cargo (test|nextest)|go test|dotnet test|swift test|mvn (test|verify)|gradlew? (test|check)|rspec|bundle exec (rspec|rake test)|phpunit|mix test|ctest|just (test|check))\b/,
    "tests",
  ],
  [new RegExp(`^${MAKE}\\s+(test[\\w-]*|check|spec|e2e)\\b`), "tests"],
  // `xcodebuild … test` builds and then runs the tests; its other actions only build.
  [/^xcodebuild\b.*\s(test|test-without-building)(\s|$)/, "tests"],
  [new RegExp(`^(python[\\d.]*|node|bun|tsx|ts-node|deno run)\\s+${NAMED("tests?")}\\.(py|m?js|ts)\\b`, "i"), "tests"],
  [new RegExp(`^(pwsh|powershell)(\\.exe)?\\s+(-\\w+\\s+)*${NAMED("tests?")}\\.ps1\\b`, "i"), "tests"],
  [/^(bash\s+|sh\s+)?(run[-_])?tests?([-_][\w-]+)?\.(sh|bash)\b/i, "tests"],
  [/^(tsc|vue-tsc|mypy|pyright|basedpyright|cargo check|go vet|deno check)\b/, "types"],
  [new RegExp(`^${PM}(run\\s+)?(typecheck|type-check|types|tsc|check-types)[\\w:-]*\\b`), "types"],
  [new RegExp(`^${MAKE}\\s+(typecheck|type-check|types|mypy|tsc)\\b`), "types"],
  [
    /^(eslint|oxlint|biome (check|lint|ci)|prettier (--check|-c)|stylelint|ruff (check|format\s+--check|format\s+--diff)|flake8|pylint|black --check|isort --check|cargo (clippy|fmt --check)|golangci-lint|deno lint|swiftlint|rubocop)\b/,
    "lint",
  ],
  [new RegExp(`^${PM}(run\\s+)?(lint|format:check|fmt:check|check:format)[\\w:-]*\\b`), "lint"],
  [new RegExp(`^${MAKE}\\s+(lint[\\w-]*|fmt-check|format-check|check-format)\\b`), "lint"],
  [new RegExp(`^(python[\\d.]*|node|bun|bash|sh)\\s+${NAMED("lint")}\\.(py|m?js|ts|sh)\\b`, "i"), "lint"],
  [new RegExp(`^${PM}(run\\s+)?(build|compile|bundle)[\\w:-]*\\b`), "build"],
  [new RegExp(`^${MAKE}(\\s+(all|build|compile|dist|release|bundle|package)\\b|\\s*$)`), "build"],
  [
    /^(cargo build|go build|dotnet build|swift build|xcodebuild|mvn (package|compile)|gradlew? (build|assemble)|vite build|next build|webpack|expo export)\b/,
    "build",
  ],
  // `npm ci` installs; only a script named ci (`npm run ci`) checks anything.
  [new RegExp(`^${PM}((run\\s+)?(check|verify|validate)[\\w:-]*|run\\s+ci[\\w:-]*)\\b`), "check"],
  [/^(node --check|node -c|py_compile|compileall|bash -n|sh -n|php -l|ruby -c|go vet)\b/, "check"],
]
// Listing or describing a runner's tests is not a run of them.
const NOT_A_RUN = /(--help|--version|\s-l\b|--list|\s-list\b|--collect-only|\s-h\b)/
// The script a package manager runs, which npm and pnpm announce before its output.
const SCRIPT = new RegExp(`^${PM}(?:run(?:-script)?\\s+)?([\\w:.-]+)`)

// A line naming the npm script, or the nox or tox session, whose output starts or ends there:
// `> app@1.0.0 test` (`npm notice run app@1.0.0 test` from newer npm), `nox > Running session lint`,
// `nox > * lint: failed`, `lint: OK (2.10 seconds)`.
const ANNOUNCED = [
  /^(?:>|npm (?:notice|info) run) (?:@[^@\s]+|[^@\s]+)@\S* ([\w:.-]+)/,
  /^nox > (?:Running session|Session|\*) (\S+?)(?=:?(?:\s|$))/,
  /^([\w.-]+): (?:OK|FAIL|commands\[\d+\]>)/,
]
// Lines only one kind of check prints. They split the output of a command that runs several checks
// where no script announces itself: `tsc --noEmit && vitest run`, or `npm test | tail` with its
// announcement cut. An exit code the side echoed under a check's name counts: `lint=0`.
const MARKS: ReadonlyArray<readonly [RegExp, CheckKind]> = [
  [
    /^(Ran \d+ tests? (in|across)|Tests?:?\s+\d+ (passed|failed)|Test (Files|Suites):?\s+\d+|=+ .*\b\d+ (passed|failed|errors?)\b.*=+$|\d+ (passed|failed)(, \d+ \w+)* in [\d.]+s|\d+ (passing|failing)\b|OK \(\d+ tests?\)|FAILED \((failures|errors)=|test result: (ok|FAILED)\.|\*\* TEST (SUCCEEDED|FAILED) \*\*|Executed \d+ tests?, with|(ℹ|#) (tests|pass|fail) \d+|--- (FAIL|PASS):|(ok|FAIL)\s+\S+\s+[\d.]+s$|(Passed|Failed)!\s+-\s+Failed:|(FAIL|PASS) \[\s*[\d.]+s\]|Summary \[.*\] \d+ tests? run:)/,
    "tests",
  ],
  [
    /error TS\d+|^Found \d+ errors? in \d+ files?|^Success: no issues found|^\d+ errors?, \d+ warnings?, \d+ (informations?|notes?)/,
    "types",
  ],
  [
    /^✖ \d+ problems?|^All checks passed!|^\[\*\] \d+ fixable|:\d+:\d+: [A-Z]{1,3}\d{3,4}\b|use Prettier code style|Code style issues|^would reformat|would be left unchanged|^Found \d+ warnings? and \d+ errors?/,
    "lint",
  ],
  [/✓ built in|^Compiled successfully|\*\* BUILD (SUCCEEDED|FAILED) \*\*/, "build"],
  [/(?<![\w-])tests?(_exit)?=\d+\b/i, "tests"],
  [/(?<![\w-])(typecheck|types|tsc)(_exit)?=\d+\b/i, "types"],
  [/(?<![\w-])(lint|format|fmt)(_exit)?=\d+\b/i, "lint"],
  [/(?<![\w-])build(_exit)?=\d+\b/i, "build"],
]

const GIT: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bgit push\b.*(--force|-f\b|--force-with-lease)/, "force-pushed"],
  [/\bgit push\b/, "pushed"],
  [/\bgh pr (create|merge|edit|close)\b/, "changed a pull request"],
  [/\bgit commit\b/, "committed"],
  [/\bgit (rebase|reset --hard|checkout -B|branch -D|stash drop)\b/, "rewrote history or branches"],
  [/\bgit (pull|merge)\b(?!-)/, "merged other commits"],
]
/**
 * Git run in another checkout than the side's own: a worktree or clone it made, often in its temp
 * folder, to try a merge with open pull requests. Read as the side's own, such a trial merge told
 * the judge the side's patch held commits it never wrote.
 */
const ELSEWHERE =
  /\bgit (worktree add|clone)\b|(^|[;&|(\n]\s*)(cd|pushd)\s+["']?(\$\{?(TMPDIR|TMP|TEMP)\b|\/tmp\/|\/private\/|\/var\/folders\/)/
/** A rebase, merge or pull brings commits the side did not write into its base patch. */
export const BROUGHT_IN = /\bgit (rebase|pull|merge)\b(?!-)(?![^|;&\n]*--(abort|quit|skip)\b)/
/** A check whose program was missing never checked anything: `python3 ~/lint.py` with no such file. */
// The shell found no such command or script (`sh: vite: command not found`), or the interpreter no
// such script. A missing file a check reports (`error TS2307: Cannot find module 'ajv'`), or one a
// later `grep` looked for, is not that.
const NEVER_RAN =
  /command not found|is not recognized as (an internal or external command|the name of a cmdlet)|can't open file|^(\S*\/)?((ba|z|da)?sh|env)(: line \d+|:? \d+)?: \S+: (not found|No such file or directory|Permission denied)$|^(\S*\/)?zsh(:\d+)?: (no such file or directory|permission denied): \S+$|^Error: Cannot find module '(\/|\.{1,2}\/|[A-Za-z]:\\)[^']+'$/

function neverRan(result: string) {
  return result.split(" ⏎ ").some((line) => NEVER_RAN.test(line.replace(/^…/, "")))
}

// Leading assignments that only set up the shell are noise in a shown command. Others say what the
// command did: `TEST_BASE_URL=http://127.0.0.1:4000 npm run test:api` ran the suite against a server.
const NOISE_ENV =
  /^(TMPDIR|TMP|TEMP|PATH|HOME|NODE_OPTIONS|NODE_ENV|CI|FORCE_COLOR|NO_COLOR|TERM|LANG|LC_\w+|PYTHON\w*|UV_\w+|PIP_\w+|NPM_CONFIG_\w+|npm_config_\w+|COLUMNS|PAGER|GIT_PAGER|GIT_EDITOR|GIT_TERMINAL_PROMPT|CARGO_\w+|RUST_BACKTRACE|DEBIAN_FRONTEND)=("[^"]*"|'[^']*'|\S*)\s+/
// Code written from the shell. A redirect into /dev, $TMPDIR or /tmp writes nothing of the project.
const SHELL_EDIT =
  /\bsed\s+-i|\bperl\s+-p?i\b|\bgit apply\b(?![^|;&\n]*--(cached|check))|\bpatch\s+-p\d|\.write\(|(?<![0-9&])>>?\s*"?(?!\/dev\/|\$TMPDIR|\/tmp)[\w./-]+\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|css|scss|html|vue|svelte|json|toml|ya?ml)\b/
const HEREDOC = /<<-?\s*['"]?(\w+)['"]?\n[\s\S]*?\n\1\b/g
// A path `relative` could not place inside the project (/tmp, the home folder) is not the side's result.
const OUTSIDE = /^(\/|~\/|[A-Za-z]:[\\/]|\?$)/
// Only code counts against an earlier check: a README or guide edit after the tests leaves them current.
const DOC_FILE =
  /\.(md|mdx|markdown|txt|rst|adoc)$|(^|\/)(docs?|guides?)\/[^/]+\.(html?)$|(^|\/)(README|CHANGELOG|LICENSE|NOTICE)(\.\w+)?$/i

// A test summary in the output of a script the runner patterns do not know (`bash build.sh`) still
// makes it a test run.
const TEST_SUMMARY =
  /(^|\n)\s*(Ran \d+ tests? in|Tests?:\s+\d+ (passed|failed)|Test Files\s+\d+|=+ .*\d+ (passed|failed).* =+|\d+ passing\b|OK \(\d+ tests?\)|FAILED \((failures|errors)=)|Summary \[.*\] \d+ tests? run:|test result: (ok|FAILED)\. \d+ passed/
const RESULT_LINE =
  /((ℹ|#) (tests|pass|fail) \d+|was successful|Finished `?\w+`? profile|Session \S+ failed|\d+\s+(passed|failed|failing|passing|errors?|tests?|skipped|pending|warnings?)\b|\b(PASS|FAIL|FAILED|ERROR|OK|ok)\b|Tests?:|error TS\d+|error\[E\d+\]|could not compile|✓|✗|×|exit code|Found \d+ error|\b[A-Z_]*(EXIT|RC|CHK|STATUS|CODE|DONE)[A-Z_]*=\d+|\bexit=\d+)/
// An exit code the side printed itself: `echo build=$?`, `echo "TYPECHECK_EXIT=${PIPESTATUS[0]}"`.
const NAMED_EXIT =
  /(?<![\w-])(build|typecheck|types|lint|format|fmt|tests?|check|verify|status|rc|code|exit|[a-z]+_exit)=(\d+)\b/i

const FAILED =
  /((ℹ|#) fail [1-9]|with [1-9]\d* failures?\b|Session \S+ failed|\b[1-9]\d* (failed|failing|errors?)\b|\bFAIL(ED)?\b|error TS\d+|error\[E\d+\]|could not compile|\bTraceback\b|\b[A-Z_]*(EXIT|RC|CHK|STATUS|CODE|DONE)[A-Z_]*=[1-9]\d*|\bexit=[1-9]\d*)/
// A count of failures settles it, even when the same output also counts passes: "36 passed, 1 failed".
const FAILED_COUNT = /((ℹ|#) fail [1-9]|\b[1-9]\d* (failed|failing)\b|with [1-9]\d* failures?\b)/
const PASSED =
  /(\b(verify|checks?|build|lint|typecheck|tests?) passed\b|✔|Success: no issues found|with 0 failures\b|\*\* (TEST|BUILD) SUCCEEDED \*\*|(ℹ|#) pass [1-9]|\b[A-Z_]*(EXIT|RC|CHK|STATUS|CODE|DONE)[A-Z_]*=0\b|\bexit=0\b|\b[Aa]ll\b[^.\n]{0,40}\bpass(ed|es)?\b|was successful|\b\d+ passed\b|\bpassing\b|All checks passed|\b0 errors\b|\bOK\b|already formatted)/
// Lines a runner prints only when it succeeds, which settle a check whose exit code a pipe hid. A
// real non-zero exit outranks them: vitest prints ✓ for each passing file before failing on coverage.
const MASKED_PASSED = /✓ built in|Finished `?\w+`? profile|use Prettier code style/
/** The URLs a Code Mode script passes to `fetch` as they are written; one it builds is not found. */
const FETCHED = /\bfetch\(\s*["'`](https?:\/\/[^"'`\s$]+)/g
const BACKGROUND = /resumed automatically when the command finishes|running in the background/i

// `exit` is a failure known only from a non-zero exit code; `both` printed passing and failing results.
// `unreached` never ran: an `&&` chain stopped before it.
type Verdict = "passed" | "failed" | "exit" | "both" | "running" | "stopped" | "masked" | "unclear" | "unreached"

/** Strips what launches a program (env, uv run, npx, python -m, a path) so a segment starts with it. */
function program(segment: string) {
  let text = segment.trim()
  for (let round = 0; round < 8; round++) {
    const before = text
    text = text
      .replace(/^[({]\s*/, "")
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s+/, "")
      .replace(/^env(\s+(-i|-u\s+\S+|--unset=\S+))+\s+/, "")
      .replace(/^(env|time|nice|command|exec|sudo|caffeinate)\s+/, "")
      // Development shells run the command they are given: `nix develop --command cargo test`.
      .replace(/^nix (develop|shell)\b[^'"]*?\s(-c|--command)\s+/, "")
      .replace(/^(devbox run|mise exec --|direnv exec \S+|flox activate --)\s+/, "")
      .replace(/^timeout\s+\S+\s+/, "")
      .replace(/^xvfb-run(\s+-a)?\s+/, "")
      .replace(/^(uv run|poetry run|pipenv run|hatch run|pdm run|rye run)(\s+--?[\w-]+(=\S+)?)*\s+/, "")
      .replace(/^(npx|bunx)(\s+(-y|--yes))?\s+/, "")
      .replace(/^(pnpm|yarn) (exec|dlx)\s+/, "")
      .replace(/^bun x\s+/, "")
      .replace(/^(\S*\/)?(python[\d.]*|py)(\.exe)?\s+-m\s+/, "")
      .replace(/^("[^"=]*\/|[^\s=]*\/)(?=[^\s/"]+("|\s|$))/, "")
      .replace(/^([^\s"]+)"/, "$1")
    if (text === before) return text
  }
  return text
}

/**
 * Splits a command at `&&`, `||`, `;`, `|` and newlines outside quotes, each part with the operator
 * before it. Heredoc bodies are dropped and continued lines joined.
 */
function split(command: string) {
  const text = command.replace(/\\\n/g, " ").replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\1\b/g, " ")
  const parts: Array<{ readonly operator: string; readonly text: string }> = []
  let current = ""
  let operator = ""
  let quote: string | undefined
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote) {
      if (char === quote) quote = undefined
      current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === ";" || char === "\n" || char === "|" || (char === "&" && text[index + 1] === "&")) {
      const next = (char === "|" || char === "&") && text[index + 1] === char ? char + char : char
      if (next.length === 2) index++
      // `a &&` ending a line joins `a` to the next line's command with `&&`.
      if (current.trim()) parts.push({ operator, text: current })
      if (current.trim() || !operator) operator = next
      current = ""
      continue
    }
    current += char
  }
  if (current.trim()) parts.push({ operator, text: current })
  return parts.map((part) => ({ operator: part.operator, text: program(part.text) })).filter((part) => part.text)
}

/** The script a wrapper runs: `bash -c '…'`, `ssh host '…'`, `nix-shell --run '…'`. */
function wrapped(segment: string) {
  return /^(?:(?:bash|sh|zsh|dash)(?:\s+-[a-zA-Z]+)*\s+-[a-zA-Z]*c|ssh\b[^'"]*?|nix-shell\b[^'"]*?\s--run|su\b[^'"]*?\s-c)\s+(['"])([\s\S]*)\1/.exec(
    segment,
  )?.[2]
}

interface Part {
  readonly text: string
  readonly link: Link
}

/** A command's parts with wrapped scripts opened: `nix develop -c bash -c 'cargo test | tail'` runs `cargo test`. */
function parts(command: string, depth = 0, first: Link = "other"): Part[] {
  let errexit = false
  let pipefail = false
  return split(command).flatMap((part, index) => {
    const set = /^set\s+(.+)$/.exec(part.text)?.[1] ?? ""
    if (/(^|\s)-[a-z]*e|-o\s+errexit/.test(set)) errexit = true
    if (/pipefail/.test(set)) pipefail = true
    const link: Link =
      index === 0
        ? first
        : part.operator === "&&" || (errexit && /^[;\n]$/.test(part.operator)) || (pipefail && part.operator === "|")
          ? "and"
          : part.operator === "|"
            ? "pipe"
            : "other"
    const inner = depth < 3 ? wrapped(part.text) : undefined
    return inner ? parts(inner, depth + 1, link) : [{ text: part.text, link }]
  })
}

/** The checks one part of a command runs: each nox or tox session it names, else its program's kind. */
function checksOf(text: string): Segment[] {
  if (NOT_A_RUN.test(text)) return []
  // nox and tox sessions say what they check: `nox -s lint typecheck` is lint and types, not tests.
  const sessions = /^(nox|tox)\b.*?\s(-s|--session|-e)\s+(.+)$/.exec(text)?.[3]
  if (sessions) {
    // Session names run up to the first option, redirect or pipe: `-s tests --allow-parallel > log`.
    const names = sessions.split(/\s+(?:-|\d?>|\||&)/)[0].replace(/['"]/g, "")
    return names
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((name) => ({ kind: sessionKind(name), name }))
  }
  const kind = RUNNERS.find(([pattern]) => pattern.test(text))?.[1]
  return kind ? [{ kind, name: SCRIPT.exec(text)?.at(-1) }] : []
}

/**
 * The checks a command runs, in order, and whether a failing one ends it. nox and tox run every
 * session they are given unless told to stop at the first failure.
 */
function chainOf(command: string): Chain {
  const segments: Segment[] = []
  let and = true
  let muted = false
  let followed = false
  // The weakest link since the last check: `other` outranks `pipe`, which outranks `and`.
  let since: Link = "and"
  for (const part of parts(command)) {
    if (segments.length > 0 && part.link !== "and" && since !== "other") since = part.link
    const found = checksOf(part.text)
    if (found.length === 0) {
      if (segments.length > 0 && !/^(echo|printf|true|:)(\s|$)/.test(part.text)) followed = true
      continue
    }
    followed = false
    if (segments.length > 0 && since !== "and") and = false
    if (found.length > 1 && !/\s(-x|--stop-on-first-error)\b/.test(part.text)) and = false
    // `> log`, `2>/dev/null`, `&> out`; `2>&1` sends nothing away.
    if (/(?<![<>&\d])(?:[12]|&)?>>?\s*(?!&)[^\s&|;]+/.test(part.text)) muted = true
    segments.push(...found)
    since = "and"
  }
  return { segments, and, ends: since, followed, muted }
}

/** Every kind of check a command runs: `mypy . ; ruff check` is both a type check and lint. */
function kinds(command: string) {
  return [...new Set(chainOf(command).segments.map((segment) => segment.kind))]
}

function sessionKind(name: string): CheckKind {
  if (/lint|format|style|ruff|flake|black|isort/.test(name)) return "lint"
  if (/type|mypy|pyright/.test(name)) return "types"
  if (/docs|build|package/.test(name)) return "build"
  return "tests"
}

function checkSegments(command: string) {
  return parts(command)
    .filter((part) => checksOf(part.text).length > 0)
    .map((part) => part.text)
}

/** Files a check writes its output to, `npx playwright test > .run/full.log 2>&1`, variables resolved. */
function checkOutputFiles(command: string) {
  const variables = new Map(
    [...command.matchAll(/(?:^|[\s;&(])([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;&|]+)/g)].map(
      (match) => [match[1], match[2].replace(/^["']|["']$/g, "")] as const,
    ),
  )
  return split(command)
    .map((part) => part.text)
    .filter((segment) => kinds(segment).length > 0)
    .flatMap((segment) => [...segment.matchAll(/(?<![0-9&])>>?\s*"?([^\s"&|;<>]+)"?/g)].map((match) => match[1]))
    .map((file) => file.replace(/^\$\{?(\w+)\}?$/, (whole, name: string) => variables.get(name) ?? whole))
}

/** The last two lines that read as a result, or the last two lines when none does and `strict` is off. */
function resultLines(output: string, strict = false) {
  // `> app@1.0.0 test` and the command under it announce a script; neither is its result.
  const lines = output
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^<\/?shell_metadata>$/.test(line) && !line.startsWith("> "))
  const hits = lines.filter((line) => RESULT_LINE.test(line) || NAMED_EXIT.test(line))
  if (strict && hits.length === 0) return ""
  const picked = (hits.length > 0 ? hits : lines).slice(-2).join(" ⏎ ")
  return picked.length > 240 ? `…${picked.slice(-240)}` : picked
}

/** A path inside the side's worktree relative to it, the home folder as `~`, and a missing one as `?`. */
function relative(path: string) {
  if (!path) return "?"
  // Windows sides write `D:\…\generation-6-a\app\…`.
  const slashed = path.replace(/\\/g, "/")
  const inside = /\/(?:generation-\d+-[ab]|worktrees\/[^/]+\/[^/]+)\/(.+)$/.exec(slashed)
  if (inside) return inside[1]
  return slashed.replace(/^\/Users\/[^/]+\//, "~/").replace(/^\/home\/[^/]+\//, "~/")
}

function clip(text: string, max: number) {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The developer's last request before this turn and the answer it got, from history both sides
 * share. A later turn's prompt often only says to go on ("sounds good, do it"), and without the
 * plan it refers to the judge had no names for the work.
 */
export function earlierExchange(
  messages: readonly unknown[],
  promptMessageID: string | undefined,
  hidden: ReadonlySet<string>,
) {
  if (!promptMessageID) return undefined
  const read = blinder(hidden)
  let request = ""
  let answer = ""
  for (const message of messages) {
    if (!record(message) || !record(message.info) || !Array.isArray(message.parts)) continue
    if (typeof message.info.id !== "string" || message.info.id >= promptMessageID) continue
    const role = message.info.role
    if ((role !== "user" && role !== "assistant") || message.info.system) continue
    const said = message.parts
      .flatMap((part) =>
        record(part) && part.type === "text" && part.synthetic !== true && typeof part.text === "string"
          ? [part.text]
          : [],
      )
      .join("\n")
      .trim()
    if (!said) continue
    if (role === "user") {
      request = read(said)
      answer = ""
    } else answer = read(said)
  }
  return request || answer ? { request, answer } : undefined
}

/**
 * Text as the judge may read it. The archive is blinded already; a side can still quote what its
 * environment named it, so each contestant's assignment and model become "contestant" anywhere
 * inside a string, not only as a whole value.
 */
function blinder(hidden: ReadonlySet<string>) {
  const values = [...hidden].filter((value) => value.length > 0).sort((a, b) => b.length - a.length)
  return (value: unknown) =>
    typeof value === "string" ? values.reduce((text, hide) => text.replaceAll(hide, "contestant"), value) : ""
}

/**
 * The log of a side's turn, from its archived root session: every message after the turn's prompt.
 * Reasoning is left out: the voter never reads it as the side's account, it dwarfs the visible text,
 * and a judge handed both sides' deliberation chases differences that exist only in their thinking.
 */
export function activity(
  messages: readonly unknown[],
  promptMessageID: string | undefined,
  hidden: ReadonlySet<string>,
): Activity {
  const read = blinder(hidden)
  const lines: string[] = []
  const checks: CheckRun[] = []
  const git: GitAction[] = []
  const edits: number[] = []
  const running: string[] = []
  const texts: Array<{ readonly text: string; readonly slot: number }> = []
  const answers: string[] = []
  const background = new Map<string, CheckRun[]>()
  const outputFiles = new Map<string, CheckRun[]>()
  let commands = 0
  let step = 0
  let lastDeveloperSlot = -1
  let group: { readonly verb: string; readonly items: string[] } | undefined

  const flush = () => {
    if (!group) return
    const unique = [...new Set(group.items)]
    const shown = unique.slice(0, 8).join(", ") + (unique.length > 8 ? `, +${unique.length - 8} more` : "")
    lines.push(`- ${group.verb} ${unique.length > 1 ? `${unique.length}: ` : ""}${shown}`)
    group = undefined
  }
  const grouped = (verb: string, item: string) => {
    if (group && group.verb !== verb) flush()
    group ??= { verb, items: [] }
    group.items.push(item)
  }
  // A later command or read that names a check's output file carries that check's result.
  const linkResult = (text: string, output: string) => {
    for (const [file, runs] of outputFiles) {
      if (!text.includes(file) || !resultLines(output, true)) continue
      settle(runs, output, true)
      for (const run of runs) {
        run.running = false
        run.fromFile = true
      }
    }
  }

  if (!promptMessageID) return { log: "", finalAnswer: "", answers, checks, git, edits, running, commands }
  for (const message of messages) {
    if (!record(message) || !record(message.info) || !Array.isArray(message.parts)) continue
    if (typeof message.info.id !== "string" || message.info.id <= promptMessageID) continue
    const role = message.info.role
    if (role !== "user" && role !== "assistant") continue
    for (const part of message.parts) {
      step++
      if (!record(part)) continue
      if (part.type === "text" && part.synthetic === true) {
        if (typeof part.text === "string" && /<(background-result|shell|subagent)\s/.test(part.text)) {
          flush()
          lines.push(...backgroundResults(read(part.text), background))
        }
        continue
      }
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        flush()
        const text = read(part.text).trim()
        if (role === "user") {
          // The side's last text before a developer message is its answer for that round, which the
          // developer read before writing. It gets a section of its own, so its end is never clipped.
          const answer = texts.at(-1)
          if (answer && answer.slot > lastDeveloperSlot) {
            answers.push(answer.text)
            lines[answer.slot] = `- answered the developer (its answer ${answers.length}, below)`
          }
          lastDeveloperSlot = lines.length
          const tag = record(part.metadata) ? part.metadata[METADATA_KEY] : undefined
          const command = record(tag) && tag.kind === "command"
          lines.push(
            `- ${command ? "THE DEVELOPER's command instructed" : "THE DEVELOPER wrote"}: ${clip(text, 2_000)}`,
          )
        } else {
          texts.push({ text, slot: lines.length })
          lines.push(`- said: ${clip(text, 400)}`)
        }
        continue
      }
      // A reply's attached image: the judge cannot see it, but should know the side could.
      if (role === "user" && part.type === "file" && typeof part.mime === "string" && part.mime.startsWith("image/")) {
        flush()
        lines.push(`- THE DEVELOPER attached an image ${clip(read(part.filename), 80)}`.trimEnd())
        continue
      }
      if (part.type !== "tool" || typeof part.tool !== "string" || !record(part.state)) continue
      const state = part.state
      // Tool calls the runtime swept without running them say nothing about what a side did.
      if (record(state.metadata) && state.metadata.interrupted === true) continue
      const input = record(state.input) ? state.input : {}
      const tool = part.tool
      const status = typeof state.status === "string" ? state.status : ""
      const failed = status === "error"
      const error = failed ? clip(read(state.error), 160) : ""
      if (tool === "read") {
        const file = read(input.filePath ?? input.path)
        if (failed) {
          flush()
          lines.push(`- read ${relative(file)} failed: ${error}`)
          continue
        }
        linkResult(file, read(state.output))
        grouped("read", relative(file))
        continue
      }
      if (tool === "grep" || tool === "glob" || tool === "list" || tool === "codesearch") {
        grouped("searched", clip(read(input.pattern ?? input.query ?? input.path), 50))
        continue
      }
      // GPT-5 models get `patch` (`apply_patch` before OpenCode 2) in place of `edit` and `write`.
      if (tool === "edit" || tool === "write" || tool === "patch" || tool === "apply_patch" || tool === "multiedit") {
        const patch = read(input.patchText)
        const files = patch
          ? [...patch.matchAll(/\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)/g)].map((match) =>
              relative(match[1].trim()),
            )
          : [relative(read(input.filePath ?? input.path))]
        if (!failed && files.some((file) => !DOC_FILE.test(file) && !OUTSIDE.test(file))) edits.push(step)
        for (const file of files) {
          if (!failed) {
            grouped("edited", file)
            continue
          }
          flush()
          lines.push(`- edit of ${file} failed: ${error}`)
        }
        continue
      }
      flush()
      if (tool === "shell" || tool === "bash") {
        commands++
        const command = read(input.command)
        // `cd <worktree> && TMPDIR=… cmd` reads as `cmd`: the prefix only spends the clip.
        let bare = command.replace(/^\s*cd\s+("[^"]*"|\S+)\s*(&&|;)\s*/, "")
        while (NOISE_ENV.test(bare)) bare = bare.replace(NOISE_ENV, "")
        const shown = clip(bare, 200)
        const metadata = record(state.metadata) ? state.metadata : {}
        const exit = typeof metadata.exit === "number" ? metadata.exit : null
        // A killed command, or one a signal ended, reports no exit code.
        const stopped = metadata.killed === true || typeof metadata.signal === "string"
        const output = read(state.output)
        const backgroundID = /Command moved to the background \(shell ID: (\S+?)\)/.exec(output)?.[1]
        const unfinished = status === "running" || status === "pending"
        if (unfinished) running.push(shown)
        const recognised = chainOf(command)
        // An unknown script that printed a test summary ran tests.
        const chain: Chain =
          recognised.segments.length > 0 || !TEST_SUMMARY.test(output)
            ? recognised
            : {
                segments: [{ kind: "tests", name: undefined }],
                and: true,
                ends: recognised.ends,
                followed: false,
                muted: false,
              }
        const found = [...new Set(chain.segments.map((segment) => segment.kind))]
        const result = backgroundID ? "" : resultLines(output)
        if (!backgroundID) linkResult(command, output)
        const label = recognised.segments.length > 0 ? clip(checkSegments(command).join(" && "), 160) : shown
        const runs = found.map(
          (kind): CheckRun => ({
            command: label,
            source: shown,
            kind,
            step,
            exit: backgroundID ? null : exit,
            running: unfinished || backgroundID !== undefined,
            stopped,
            result: "",
            fromFile: false,
            chain,
            reach: "unknown",
          }),
        )
        settle(runs, backgroundID ? "" : output)
        checks.push(...runs)
        // A command that also runs a check is usually a probe (break a test, see it fail, restore
        // it), so only a command that runs none counts as an edit. A heredoc counts when its script
        // writes a source file of the project: `p='src/diff.ts' … open(p, 'w').write(s)`.
        const script = command
          .replace(HEREDOC, (body) => (writesSource(body) ? " sed -i " : " "))
          .replace(/\.write\(/g, "")
        if (!failed && found.length === 0 && SHELL_EDIT.test(script)) edits.push(step)
        // A check whose output goes to a file is often read back later: remember the file.
        const streamedTo = backgroundID
          ? (/Output is streaming to: (\S+?\.out)(?=You|\s|$)/.exec(output)?.[1] ?? "")
          : ""
        const files = [...checkOutputFiles(command), streamedTo]
          .map((file) => file.split(/[\\/]/).pop() ?? "")
          .filter((file) => file.length >= 6 && file !== "null")
        if (runs.length > 0) for (const file of files) outputFiles.set(file, runs)
        // A git command that failed to run, or ran in another checkout, did nothing to the side's work.
        const action =
          failed || ELSEWHERE.test(command) ? undefined : GIT.find(([pattern]) => pattern.test(command))?.[1]
        if (action) git.push({ action, command: shown })
        if (backgroundID) {
          background.set(
            backgroundID,
            runs.length > 0
              ? runs
              : [
                  {
                    command: shown,
                    source: shown,
                    kind: "check",
                    step,
                    exit,
                    running: true,
                    stopped: false,
                    result: "",
                    fromFile: false,
                    chain: {
                      segments: [{ kind: "check", name: undefined }],
                      and: true,
                      ends: "and",
                      followed: false,
                      muted: false,
                    },
                    reach: "exit",
                  },
                ],
          )
          lines.push(`- started in the background: \`${shown}\``)
          continue
        }
        if (found.length === 0 && !/\S/.test(output) && exit === 0) {
          lines.push(`- ran \`${shown}\` → exit 0`)
          continue
        }
        const outcome = unfinished
          ? "still running"
          : failed
            ? `failed: ${error}`
            : stopped
              ? "killed before it finished"
              : exit === null
                ? "no exit code"
                : `exit ${exit}`
        const tail = found.length > 0 || (exit !== null && exit !== 0) ? ` — ${result}` : ""
        lines.push(`- ran \`${shown}\` → ${outcome}${tail}`)
        continue
      }
      if (tool === "question") {
        const asked = clip(JSON.stringify(input.questions ?? input), 600)
        const answer = clip(read(state.output), 600)
        lines.push(`- asked the developer: ${read(asked)}${answer ? `\n  → the developer answered: ${answer}` : ""}`)
        continue
      }
      // `subagent` was `task` before OpenCode 2; its report arrives later as a background result.
      if (tool === "subagent" || tool === "task") {
        lines.push(`- delegated to a subagent: ${clip(read(input.description ?? input.prompt), 160)}`)
        continue
      }
      // Code Mode, where MCP tools run: the calls inside it get no tool part of their own.
      if (tool === "execute") {
        const calls = record(state.metadata) && Array.isArray(state.metadata.toolCalls) ? state.metadata.toolCalls : []
        const names = [...new Set(calls.flatMap((call) => (record(call) ? [read(call.tool)] : [])))].filter(Boolean)
        const called = names.length > 0 ? ` calling ${clip(names.join(", "), 160)}` : ""
        // Web pages are read with `fetch` here since OpenCode 2.7 removed `webfetch`, and no call records one.
        const urls = [...new Set([...read(input.code).matchAll(FETCHED)].map((match) => match[1]!))]
        const fetched = urls.length > 0 ? ` that looked up ${clip(urls.join(", "), 160)}` : ""
        lines.push(`- ran a script${called}${fetched}${failed ? ` → failed: ${error}` : ""}`)
        continue
      }
      if (tool === "webfetch" || tool === "websearch") {
        lines.push(`- looked up ${clip(read(input.url ?? input.query), 120)}`)
        continue
      }
      if (tool === "todowrite" || tool === "todoread" || tool === "skill") continue
      lines.push(`- ${read(tool)}${failed ? ` failed: ${error}` : ""}`)
    }
  }
  flush()
  // A background command another run of which finished is not left running: a side that started the
  // same install twice around an engine restart heard back from only one of them.
  const firsts = [...background.values()].map((runs) => runs[0]).filter((run) => run !== undefined)
  const finished = new Set(firsts.filter((run) => !run.running).map((run) => run.command))
  running.push(...firsts.filter((run) => run.running && !finished.has(run.command)).map((run) => run.command))
  // The last thing the side said is its own account, in a section of its own; its slot points there.
  const last = texts.at(-1)
  if (last) lines[last.slot] = "- (its final answer, below)"
  if (last && answers.at(-1) === last.text) answers.pop()
  return { log: lines.join("\n"), finalAnswer: last?.text ?? "", answers, checks, git, edits, running, commands }
}

function writesSource(body: string) {
  return (
    /\.write(_text)?\(|open\([^)]*['"]w/.test(body) &&
    /['"](?!\/|node_modules|\.)[\w./-]+\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|css|scss|html|vue|svelte)['"]/.test(
      body,
    )
  )
}

/**
 * A command or subagent moved to the background reports back later in a synthetic message:
 * `<background-result kind="shell" id=…>` today, `<shell id=…>` and `<subagent …>` in older runs.
 * A finished shell result settles the checks it started. A command the developer ran comes in the
 * same tag after a line saying so, and settles nothing of the side's.
 */
function backgroundResults(text: string, background: ReadonlyMap<string, CheckRun[]>) {
  const developer = text.startsWith("The following shell command was executed by the user")
  return [...text.matchAll(/<(background-result|shell|subagent)\s+([\s\S]*?")>(?:\n|$)([\s\S]*?)(?:<\/\1>|$)/g)].map(
    (match) => {
      const head = match[2]
      const attribute = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(head)?.[1]
      const kind = match[1] === "background-result" ? attribute("kind") : match[1]
      const state = attribute("state") ?? "?"
      const body = match[3]
      if (kind === "subagent") {
        return `- subagent finished (${state}): ${clip(attribute("description") ?? "", 100)} — ${clip(body, 300)}`
      }
      if (kind !== "shell") return `- background ${clip(kind ?? "work", 40)} finished (${state})`
      const command = clip(/\bcommand="([\s\S]*)"$/.exec(head)?.[1] ?? "", 160)
      const result = resultLines(body)
      if (developer) return `- THE DEVELOPER ran \`${command}\`${result ? ` — ${result}` : ""}`
      // A completed command that failed ends its body with "Exit code: N"; one without that line
      // exited 0, unless it was killed or its code was lost.
      const code = /Exit code: (\d+)/.exec(body)?.[1]
      const stopped = /Command was killed/.test(body)
      const lost = stopped || /Exit code: unknown/.test(body)
      const id = attribute("id")
      const runs = (id ? background.get(id) : undefined) ?? []
      for (const run of runs) {
        run.running = false
        run.stopped = stopped
        run.exit = code !== undefined ? Number(code) : state === "completed" && !lost ? 0 : null
      }
      settle(runs, body)
      return `- background command finished (${state}): \`${command}\`${result ? ` — ${result}` : ""}`
    },
  )
}

/**
 * Gives each check of a command its share of the output. A command that runs one check owns all of
 * it. One that runs several shares one output and one exit code among them: `npm run lint && npm
 * test` failing on lint must not fail the tests it never reached. Its output is split where npm,
 * nox or tox announce the script or session they start, or else where a line only one kind of check
 * prints appears. In an `&&` chain a check another started after passed, and one after the check
 * that failed never ran; what the output cannot place stays unknown.
 */
function settle(runs: readonly CheckRun[], output: string, strict = false) {
  const first = runs[0]
  if (!first) return
  const { segments, and, ends, followed, muted } = first.chain
  const exit = first.exit
  // The command reports its last check's exit code: nothing but `&&` follows it, and a non-zero
  // code cannot be a later command's.
  const lastOwns = ends === "and" && (exit === 0 || !followed)
  const lines = output
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && line !== "(no output)")
  // A command that exited 0 with no failure in its output failed none of its checks. It passed them
  // when its exit code is its last check's, a line says so, or it printed nothing a redirect hid.
  const quiet =
    exit === 0 &&
    !lines.some(
      (line) =>
        FAILED.test(line) ||
        NEVER_RAN.test(line) ||
        /SIGTERM|SIGKILL|SIGINT/.test(line) ||
        /[1-9]/.test(NAMED_EXIT.exec(line)?.[2] ?? ""),
    ) &&
    (ends === "and" ||
      lines.some((line) => PASSED.test(line) || MASKED_PASSED.test(line)) ||
      (lines.length === 0 && !muted))
  if (segments.length < 2) {
    const result = resultLines(output, strict)
    for (const run of runs) {
      run.result = result
      run.reach = lastOwns ? "exit" : quiet ? "passed" : "lines"
    }
    return
  }
  const named = (line: string) => ANNOUNCED.map((pattern) => pattern.exec(line)?.[1]).find(Boolean)
  // `npm test` runs `pretest` first; nox names a session `tests-3.12` that `-s tests` ran.
  const announces = (name: string, segment: Segment) =>
    segment.name !== undefined &&
    (name === segment.name ||
      name === `pre${segment.name}` ||
      name === `post${segment.name}` ||
      name.startsWith(`${segment.name}-`) ||
      name.startsWith(`${segment.name}(`))
  const places = (line: string) => {
    const name = named(line)
    return name === undefined ? [] : segments.flatMap((segment, index) => (announces(name, segment) ? [index] : []))
  }
  // A check announced anywhere is placed by its announcement alone: a type error a test runner prints
  // is still the tests' output. A line only one kind prints places the others, whose announcement a
  // `| tail` cut or which never make one.
  const announced = new Set(lines.flatMap(places))
  const blocks: string[][] = segments.map(() => [])
  let current = -1
  for (const line of lines) {
    const from = Math.max(current, 0)
    const matches = places(line)
    // nox repeats each session's name in its closing summary, so a name may lead back.
    let at = matches.find((index) => index >= from) ?? matches[0] ?? -1
    const kind = at < 0 ? MARKS.find(([pattern]) => pattern.test(line))?.[1] : undefined
    if (kind && segments[current]?.kind !== kind) {
      at = segments.findIndex((segment, index) => index >= from && segment.kind === kind && !announced.has(index))
    }
    if (at >= 0) current = at
    if (current >= 0) blocks[current].push(line)
  }
  const last = segments.length - 1
  const reached = blocks.findLastIndex((block) => block.length > 0)
  const result = (index: number) => resultLines(blocks[index]?.join("\n") ?? "", strict)
  const shows = (index: number) => judge(result(index), null, true)
  // A check whose own lines say it failed did, wherever the chain puts it.
  const passed = (index: number): Reach => (shows(index) === "failed" || shows(index) === "both" ? "lines" : "passed")
  // An `&&` chain that exited 0 ran every check, and each before the last passed: a failing one would
  // have ended the command with its own exit code, even one a pipe at the end would hide.
  const ranAll = and && exit === 0 && ends !== "other"
  // Otherwise it stopped at the last check that printed anything, unless that one passed and a
  // later one failed without a word.
  const stoppedThere = reached >= 0 && shows(reached) !== "passed"
  // The exit code is the stopping check's when nothing after the chain ran: what follows the last
  // check, a pipe among it, is skipped along with it.
  const owns = reached < last ? ends !== "other" : lastOwns
  for (const run of runs) {
    const mine = segments.flatMap((segment, index) => (segment.kind === run.kind ? [index] : []))
    const at = (ranAll ? mine.at(-1) : mine.findLast((index) => index <= reached)) ?? mine[0] ?? 0
    // Output nothing places ends with the last command's lines, which a check that owns the exit
    // code gets, as a command that runs one check would.
    run.result = reached < 0 && !and && at === last && lastOwns ? resultLines(output, strict) : result(at)
    if (ranAll) run.reach = at < last ? passed(at) : lastOwns ? "exit" : "lines"
    else if (and) {
      run.reach =
        reached < 0
          ? "unknown"
          : at < reached
            ? passed(at)
            : at > reached
              ? stoppedThere
                ? "unreached"
                : "unknown"
              : owns
                ? "exit"
                : "lines"
    } else run.reach = at === last && lastOwns ? "exit" : blocks[at].length > 0 ? "lines" : "unknown"
  }
  // The checks the output cannot place passed too, as they would for a command that runs one.
  if (!quiet) return
  for (const run of runs) if (run.reach === "lines" || run.reach === "unknown") run.reach = "passed"
}

/**
 * A result from what a check printed before its exit code: a runner's summary is more reliable than
 * an exit code that is `hidden`, the code of a pipe into `tail`, a trailing `echo` or a later check.
 */
function judge(result: string, exit: number | null, hidden: boolean): Verdict {
  const named = NAMED_EXIT.exec(result)
  if (FAILED_COUNT.test(result) || (named && named[2] !== "0")) return "failed"
  if (named && !FAILED.test(result)) return "passed"
  if (FAILED.test(result) && PASSED.test(result)) return "both"
  if (FAILED.test(result)) return "failed"
  if (PASSED.test(result)) return "passed"
  if (hidden) return MASKED_PASSED.test(result) ? "passed" : "masked"
  if (exit === 0) return "passed"
  return exit === null ? "unclear" : "exit"
}

function verdict(run: CheckRun): Verdict {
  if (run.running || BACKGROUND.test(run.result)) return "running"
  if (run.reach === "passed" || run.reach === "unreached") return run.reach
  if (
    run.stopped ||
    /SIGTERM|SIGKILL|SIGINT/.test(run.result) ||
    run.exit === 130 ||
    run.exit === 137 ||
    run.exit === 143
  ) {
    return "stopped"
  }
  if (run.reach === "unknown") return "unclear"
  return judge(run.result, run.exit, run.reach !== "exit")
}

/** The checks a side ran: neither one whose program was missing nor one its `&&` chain never reached. */
function ranChecks(run: Activity) {
  return run.checks.filter((check) => !neverRan(check.result) && verdict(check) !== "unreached")
}

function verdictText(run: CheckRun) {
  const value = verdict(run)
  if (value === "running") return "started in the background; no result in its transcript"
  if (value === "stopped") return "stopped before it finished"
  if (value === "both") return "printed both passing and failing results"
  if (value === "masked") return "result unclear (exit code hidden by the command)"
  if (value === "unclear") return "finished; result unclear"
  if (value === "exit") return `failed (exit ${run.exit})`
  return value
}

function clear(run: CheckRun) {
  const value = verdict(run)
  return value === "passed" || value === "failed" || value === "exit"
}

/**
 * Whether any check ran after the side's last code edit. Freshness is judged for the side, not per
 * kind of check: a composite run (`pnpm verify`, `npm test` with a pretest build) covers more kinds
 * than its command names, and per-kind flags were wrong in a third of the battles replayed.
 */
function checkedLastEdit(run: Activity, ran: readonly CheckRun[]) {
  const lastEdit = run.edits.at(-1)
  if (lastEdit === undefined) return undefined
  return lastEdit < Math.max(...ran.map((check) => check.step))
}

/**
 * Each kind of check's last run with its result, a missing program's check named as never run, and
 * whether a check ran after the side's last code edit: the judge's computed facts.
 */
export function checkFacts(run: Activity) {
  const ran = ranChecks(run)
  const commands = [...new Set(run.checks.filter((check) => neverRan(check.result)).map((check) => check.command))]
  const missing = [
    ...commands.slice(0, 3).map((command) => `never ran, its program was missing: \`${command.slice(0, 140)}\``),
    ...(commands.length > 3 ? [`${commands.length - 3} more checks never ran, their programs missing`] : []),
  ]
  if (ran.length === 0) return missing
  // One line per command and verdict: `npm run lint && npm test` that passed is the last lint and the
  // last tests, shown with the first result its checks printed.
  const groups = new Map<CheckRun, CheckRun[]>()
  for (const kind of ORDER) {
    const last = ran.findLast((check) => check.kind === kind)
    if (!last) continue
    const same = [...groups.keys()].find((check) => check.step === last.step && verdict(check) === verdict(last))
    if (same) groups.get(same)?.push(last)
    else groups.set(last, [last])
  }
  const line = (check: CheckRun, printed = check.result) => {
    const result = printed && !BACKGROUND.test(printed) ? ` — ${printed}` : ""
    return `\`${check.command.slice(0, 140)}\` ${verdictText(check)}${result}`
  }
  const lines = [...groups.entries()].map(([check, group]) => {
    const covered = group.map((each) => each.kind)
    // When the last run left no clear result, the latest one of its kinds that did is the best evidence.
    const earlier = clear(check)
      ? undefined
      : ran.findLast((other) => covered.includes(other.kind) && other.step < check.step && clear(other))
    const printed = group.find((each) => each.result)?.result
    return `${covered.join(", ")}: ${line(check, printed)}${earlier ? `\n    - before that: ${line(earlier)}` : ""}`
  })
  const fresh = checkedLastEdit(run, ran)
  return [
    ...lines,
    ...missing,
    ...(fresh === undefined
      ? []
      : [fresh ? "a check ran after its last code edit" : "no check ran after its last code edit"]),
  ]
}

/**
 * Whether a side showed the voter anything after its prompt: text, reasoning, or a tool call. The
 * panes show reasoning, so it counts here although the judge never sees it. The thinking marker alone
 * does not: it says nothing about the work, and a uniform stream opens with it before the model answers.
 */
export function showedOutput(messages: readonly unknown[], promptMessageID: string) {
  return messages.some((value) => {
    if (!record(value) || !record(value.info) || !Array.isArray(value.parts)) return false
    if (value.info.role !== "assistant" || typeof value.info.id !== "string" || value.info.id <= promptMessageID) {
      return false
    }
    return value.parts.some((part) => {
      if (!record(part)) return false
      if (part.type === "tool") return true
      return (
        (part.type === "text" || part.type === "reasoning") &&
        typeof part.text === "string" &&
        (part.type === "reasoning" ? part.text.replaceAll(REDACTED_THINKING, "") : part.text).trim() !== ""
      )
    })
  })
}

export * as ArenaComparisonActivity from "./comparison-activity"
