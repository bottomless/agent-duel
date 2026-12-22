import { Duration, Effect } from "effect"
import type { Git } from "@/git"

export const code = "arena_git_corruption"
export const message =
  "Git found damaged data while preparing the battle. Back up your changes and check the repository with git fsck before retrying."

// Git can also report a corrupt pack after an allocation failure.
function allocationFailed(detail: string) {
  return /out of memory|malloc failed/i.test(detail)
}

export function isCorruption(detail: string | undefined) {
  if (!detail || allocationFailed(detail)) return false
  return (
    !!corruptObject(detail) ||
    /inflate: data stream error|error: corrupt loose object|fatal: SHA1 COLLISION FOUND/.test(detail)
  )
}

export function corruptObject(detail: string | undefined) {
  if (!detail || allocationFailed(detail)) return
  const named = /fatal: (?:packed|loose) object ([0-9a-f]{40}|[0-9a-f]{64})(?: \(.*\))? is corrupt/.exec(detail)
  if (named) return named[1]
  const loose = /error: corrupt loose object '([0-9a-f]{40}|[0-9a-f]{64})'/.exec(detail)
  if (loose) return loose[1]
  // index-pack reports this pair when it cannot compare an incoming result with a local blob.
  if (detail.includes("inflate: data stream error")) {
    const existing = /fatal: cannot read existing object info ([0-9a-f]{40}|[0-9a-f]{64})\b/.exec(detail)
    if (existing) return existing[1]
  }
  // For an empty loose file Git reports only its path, split after the first two hex digits.
  const empty = /error: object file .*objects[/\\]([0-9a-f]{2})[/\\]([0-9a-f]{38}|[0-9a-f]{62}) is empty/.exec(detail)
  if (empty) return empty[1] + empty[2]
}

// A partial clone or a missing alternate can add warnings to Git's usual missing-object reply.
// Do not clear a suspect if an I/O or allocation failure made the lookup inconclusive.
function absent(lines: string[], oid: string) {
  let missing = false
  for (const line of lines) {
    if (
      line === `fatal: Not a valid object name ${oid}` ||
      line.startsWith(`fatal: could not fetch ${oid} from promisor remote`)
    ) {
      missing = true
      continue
    }
    if (line.startsWith("warning: ") || line.startsWith("hint: ")) continue
    if (/^error: object directory .* does not exist; check .*alternates$/.test(line)) continue
    if (/^fatal: transport '.*' not allowed$/.test(line)) continue
    return false
  }
  return missing
}

class DamagedRepositoryError extends Error {
  readonly code = code
  constructor() {
    super(
      "Git still cannot read a damaged object in this project. Back up your local changes, run git fsck and repair the repository before retrying.",
    )
  }
}

class CheckFailedError extends Error {
  readonly code = "arena_git_check_failed"
  constructor() {
    super("Git could not finish checking this project. Try again when the drive is available.")
  }
}

/** Contestants have private copies. Only a failed read in the checkout itself may block a new draw. */
export class Guard {
  private readonly suspects = new Map<string, Set<string>>()

  remember(root: string, detail: string | undefined) {
    const oid = corruptObject(detail)
    if (!oid) return
    const objects = this.suspects.get(root) ?? new Set<string>()
    objects.add(oid)
    this.suspects.set(root, objects)
  }

  check(git: Git.Interface, root: string, timeoutMs = 45_000) {
    const objects = this.suspects.get(root)
    if (!objects) return Effect.void
    const suspects = this.suspects
    return Effect.gen(function* () {
      for (const oid of objects) {
        // Existence and size checks can pass on a broken stream. Drain the body without keeping it.
        const result = yield* git.run(["--no-replace-objects", "cat-file", "-p", oid], {
          cwd: root,
          // Older supported Git versions can ignore GIT_NO_LAZY_FETCH. Deny remote transports too.
          env: { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
          maxOutputBytes: 4096,
        })
        const detail = result.stderr.toString("utf8").trim()
        const lines = detail.split(/\r?\n/)
        // A truncated blob can fail while streaming, after Git has already read its header.
        if (isCorruption(detail) || lines.includes(`fatal: unable to stream ${oid} to stdout`)) {
          return yield* Effect.fail(new DamagedRepositoryError())
        }
        // A private-only or pruned object is absent. A failed probe proves nothing about a repair.
        if (result.exitCode !== 0 && !absent(lines, oid)) {
          return yield* Effect.fail(new CheckFailedError())
        }
        objects.delete(oid)
      }
      if (suspects.get(root) === objects) suspects.delete(root)
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new CheckFailedError()),
      }),
    )
  }
}

export * as ArenaGitCorruption from "./git-corruption"
