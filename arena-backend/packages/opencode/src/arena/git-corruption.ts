import { Duration, Effect } from "effect"
import { safeDirectoryEnv } from "@opencode/core/util/git-safe-directory"
import type { Git } from "@/git"
import { ObjectMismatchError, ObjectReader, repositoryEnvironment } from "./research-snapshot/git-objects"

export const code = "arena_git_corruption"
export const transferCode = "arena_git_transfer_failed"
export const transferMessage =
  "Git could not verify the transferred data. Try again. If this keeps happening, run git fsck in the project."
export const checkoutMessage =
  "Git found damaged data in this project. Back up your changes, run git fsck and repair the repository before retrying."
export const message =
  "Git found damaged data while preparing the battle. Back up your changes and check the repository with git fsck before retrying."

// Git can also report a corrupt pack after an allocation failure.
function allocationFailed(detail: string) {
  return /out of memory|malloc failed/i.test(detail)
}

// index-pack can also fail on an interrupted transfer. A more specific error takes precedence.
export function isTransferFailure(detail: string | undefined) {
  return !!detail && !allocationFailed(detail) && detail.includes("invalid index-pack output")
}

const packMismatch = /pack checksum mismatch|index CRC mismatch for object/

export function isCorruption(detail: string | undefined) {
  if (!detail || allocationFailed(detail)) return false
  return (
    !!corruptObject(detail) ||
    packMismatch.test(detail) ||
    /inflate: data stream error|error: corrupt loose object|SHA1 COLLISION FOUND/.test(detail)
  )
}

export function corruptObject(detail: string | undefined, inflate = detail?.includes("inflate: data stream error")) {
  if (!detail || allocationFailed(detail)) return
  const collision = /(?:SHA1 COLLISION FOUND WITH|error: hash mismatch) ([0-9a-f]{40}|[0-9a-f]{64})\b/.exec(detail)
  if (collision) return collision[1]
  const packed =
    /error: (?:index CRC mismatch for object|packed) ([0-9a-f]{40}|[0-9a-f]{64}) from .*?(?: is corrupt| at offset )/.exec(
      detail,
    )
  if (packed) return packed[1]
  const named = /fatal: (?:packed|loose) object ([0-9a-f]{40}|[0-9a-f]{64})(?: \(.*\))? is corrupt/.exec(detail)
  if (named) return named[1]
  const loose = /error: corrupt loose object '([0-9a-f]{40}|[0-9a-f]{64})'/.exec(detail)
  if (loose) return loose[1]
  // index-pack reports this pair when it cannot compare an incoming result with a local blob.
  if (inflate) {
    const existing = /fatal: cannot read existing object info ([0-9a-f]{40}|[0-9a-f]{64})\b/.exec(detail)
    if (existing) return existing[1]
  }
  // For an empty loose file Git reports only its path, split after the first two hex digits.
  const empty = /error: object file .*objects[/\\]([0-9a-f]{2})[/\\]([0-9a-f]{38}|[0-9a-f]{62}) is empty/.exec(detail)
  if (empty) return empty[1] + empty[2]
}

// Git scans macOS AppleDouble metadata alongside real packs. fsck also reports the
// missing index and reverse index for the metadata file it mistook for a pack.
function isPackSidecarDiagnostic(line: string) {
  return (
    /^error: non-monotonic index (?:.*[/\\])?\._pack-[^/\\]+\.idx$/.test(line) ||
    /^error: index file (?:.*[/\\])?\._pack-[^/\\]+\.idx is too small$/.test(line) ||
    /^error: packfile (?:.*[/\\])?\._pack-[^/\\]+\.pack index not opened$/.test(line) ||
    /^error: unable to load rev-index for pack '(?:.*[/\\])?\._pack-[^/\\]+\.pack'$/.test(line)
  )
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
    if (isPackSidecarDiagnostic(line)) continue
    if (/^fatal: transport '.*' not allowed$/.test(line)) continue
    return false
  }
  return missing
}

export class DamagedRepositoryError extends Error {
  readonly code = code
  constructor() {
    super(checkoutMessage)
  }
}

class CheckFailedError extends Error {
  readonly code = "arena_git_check_failed"
  constructor() {
    super("Git could not finish checking this project. Try again or run git fsck to check the repository.")
  }
}

// Prevent lazy fetches even on Git versions that ignore GIT_NO_LAZY_FETCH.
const localOnly = { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }

// A readable object can still have the wrong contents. Reuse the streaming verifier so even a
// large blob is checked without buffering it. Interrupting the check also closes the Git process.
function verifyIdentity(root: string, oid: string) {
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => new ObjectReader({ root }, repositoryEnvironment({ ...localOnly, ...safeDirectoryEnv(root, {}) })),
      catch: () => new CheckFailedError(),
    }),
    (reader) =>
      Effect.tryPromise({
        try: async () => {
          const { type } = await reader.info(oid)
          await reader.contents(oid, type, () => {})
        },
        catch: (error) =>
          error instanceof ObjectMismatchError ? new DamagedRepositoryError() : new CheckFailedError(),
      }),
    (reader) => Effect.promise(() => reader.close()),
  )
}

// An unnamed object or a pack-level checksum failure needs a repository-wide check.
function checkRepository(git: Git.Interface, root: string) {
  return Effect.gen(function* () {
    const result = yield* git.run(["--no-replace-objects", "fsck", "--no-progress", "--no-dangling", "--no-reflogs"], {
      cwd: root,
      env: localOnly,
      // Metadata warnings for old commits can precede the actual pack diagnostics.
      maxOutputBytes: 1024 * 1024,
    })
    if (result.exitCode === 0) return
    const detail = result.stderr.toString("utf8")
    const lines = detail.trim().split(/\r?\n/)
    // fsck follows a failed open or mmap with "object corrupt or missing". Discount that
    // summary without hiding a separate damaged object in the same scan.
    const damagedObject =
      !allocationFailed(detail) &&
      lines.some(
        (line, index) =>
          line.includes("corrupt or missing") &&
          !/(?:unable|failed) to (?:open|mmap|read)\b|Permission denied|Input\/output error/i.test(
            lines[index - 1] ?? "",
          ),
      )
    if (
      isCorruption(detail) ||
      /hash-path mismatch|hash mismatch/.test(detail) ||
      packMismatch.test(detail) ||
      damagedObject
    ) {
      return yield* Effect.fail(new DamagedRepositoryError())
    }
    // fsck also lints historical commit metadata, e.g. badTimezone. That does not show
    // that the local copy of the object that failed in the contestant is damaged.
    if (
      !result.truncated &&
      !result.stdout.length &&
      lines.every(
        (line) =>
          isPackSidecarDiagnostic(line) || /^(?:error in (?:commit|tag) [0-9a-f]+: |warning|notice: )/.test(line),
      )
    )
      return
    return yield* Effect.fail(new CheckFailedError())
  })
}

type Suspects = { scan?: "unverified" | "retry" | "confirmed"; objects: Map<string, "read" | "verify"> }

/** Contestants have private copies. Only a failed read in the checkout itself may block a new draw. */
export class Guard {
  private readonly suspects = new Map<string, Suspects>()

  remember(root: string, detail: string | undefined) {
    if (!detail || !isCorruption(detail)) return
    const pending: Suspects = this.suspects.get(root) ?? { objects: new Map() }
    // Several Git processes can fail together. A private-only failure must not hide the checkout's.
    const inflate = detail.includes("inflate: data stream error")
    let named = false
    for (const line of detail.split(/\r?\n/)) {
      const oid = corruptObject(line, inflate)
      if (!oid) {
        if (line.includes("SHA1 COLLISION FOUND")) pending.scan ??= "unverified"
        continue
      }
      named = true
      if (/SHA1 COLLISION FOUND|error: hash mismatch/.test(line)) pending.objects.set(oid, "verify")
      else if (!pending.objects.has(oid)) pending.objects.set(oid, "read")
    }
    // A readable entry does not establish that the pack and its index agree.
    if (!named || packMismatch.test(detail)) pending.scan ??= "unverified"
    this.suspects.set(root, pending)
  }

  check(git: Git.Interface, root: string, timeoutMs = 45_000) {
    const pending = this.suspects.get(root)
    if (!pending) return Effect.void
    const suspects = this.suspects
    return Effect.gen(function* () {
      const { objects } = pending
      for (const [oid, mode] of objects) {
        // Existence and size checks can pass on a broken stream. Drain the body without keeping it.
        const result = yield* git.run(["--no-replace-objects", "cat-file", "-p", oid], {
          cwd: root,
          env: localOnly,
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
        if (result.exitCode === 0 && mode === "verify") yield* verifyIdentity(root, oid)
        if (objects.get(oid) === mode) objects.delete(oid)
      }
      if (pending.scan) {
        yield* checkRepository(git, root)
        pending.scan = undefined
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new CheckFailedError()),
      }),
      Effect.catch((failure) => {
        // Named objects and confirmed damage always require a successful recheck. An
        // inconclusive repository scan gets one retry so a slow checkout stays usable.
        if (pending.objects.size || !pending.scan) return Effect.fail(failure)
        if (failure instanceof DamagedRepositoryError) pending.scan = "confirmed"
        else if (pending.scan === "retry") {
          pending.scan = undefined
          return Effect.void
        } else if (pending.scan === "unverified") pending.scan = "retry"
        return Effect.fail(failure)
      }),
      Effect.tap(() =>
        Effect.sync(() => {
          if (!pending.scan && !pending.objects.size && suspects.get(root) === pending) suspects.delete(root)
        }),
      ),
    )
  }
}

export * as ArenaGitCorruption from "./git-corruption"
