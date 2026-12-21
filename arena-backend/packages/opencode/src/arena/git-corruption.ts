import { Effect } from "effect"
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
  return /fatal: (?:packed|loose) object ([0-9a-f]{40}|[0-9a-f]{64})(?: \(.*\))? is corrupt/.exec(detail)?.[1]
}

class DamagedRepositoryError extends Error {
  readonly code = code
  constructor() {
    super(
      "Git still cannot read a damaged object in this project. Back up your local changes, run git fsck and repair the repository before retrying.",
    )
  }
}

/** Contestants have private copies. Only a failed read in the checkout itself may block a new draw. */
export class Guard {
  private readonly suspects = new Map<string, Set<string>>()

  remember(root: string, failure: Error) {
    const oid = corruptObject(failure.message)
    if (!oid) return
    const objects = this.suspects.get(root) ?? new Set<string>()
    objects.add(oid)
    this.suspects.set(root, objects)
  }

  check(git: Git.Interface, root: string) {
    const objects = this.suspects.get(root)
    if (!objects) return Effect.void
    const suspects = this.suspects
    return Effect.gen(function* () {
      for (const oid of objects) {
        // Existence and size checks can pass on a broken stream. Drain the body without keeping it.
        const result = yield* git.run(["--no-replace-objects", "cat-file", "-p", oid], {
          cwd: root,
          env: { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1" },
          maxOutputBytes: 4096,
        })
        const detail = result.stderr.toString("utf8")
        if (result.exitCode !== 0 && isCorruption(detail)) {
          return yield* Effect.fail(new DamagedRepositoryError())
        }
        // The object may have existed only in the contestant's copy or been pruned since.
        objects.delete(oid)
      }
      if (suspects.get(root) === objects) suspects.delete(root)
    })
  }
}

export * as ArenaGitCorruption from "./git-corruption"
