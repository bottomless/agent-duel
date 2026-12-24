import { Duration, Effect } from "effect"
import { safeDirectoryEnv } from "@opencode/core/util/git-safe-directory"
import type { Git } from "@/git"
import { ArenaDiskSpace } from "./disk-space"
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
const accessFailure =
  /(?:unable|failed) to (?:open|mmap|read)\b|permission denied|operation not permitted|insufficient permission|read-only file system|access is denied|input\/output error/i

export function accessFailed(detail: string) {
  return allocationFailed(detail) || accessFailure.test(detail)
}

export function isCorruption(detail: string | undefined) {
  if (!detail || allocationFailed(detail) || ArenaDiskSpace.isDiskFull(detail)) return false
  return (
    !!corruptObject(detail) ||
    packMismatch.test(detail) ||
    /inflate: data stream error|error: corrupt loose object|SHA1 COLLISION FOUND/.test(detail) ||
    (!accessFailed(detail) && /(?:fatal: bad object|error: bad tree object) HEAD\b/.test(detail))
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
  return /error: header for ([0-9a-f]{40}|[0-9a-f]{64}) too long\b/.exec(detail)?.[1]
}

// fsck also walks loose objects and refs. Match only metadata names that cannot
// be a Git object or a valid ref. A bad ref can include arbitrary content.
function harmlessScanLine(line: string) {
  return (
    isPackSidecarDiagnostic(line) ||
    /^bad sha1 file: (?:.*[/\\])?objects[/\\][0-9a-f]{2}[/\\]\._(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(line) ||
    /^error: refs\/(?:[^/:]+\/)*\._[^/:]+: (?:badRefName|badRefContent):/.test(line) ||
    /^error: refs\/remotes\/[^:]+\/HEAD: invalid (?:sha1|sha256) pointer (?:0{40}|0{64})$/.test(line) ||
    /^(?:warning: |notice: |(?:warning|error) in (?:commit|tag|tree|blob) [0-9a-f]+: (?!git(?:modules|attributes)Missing))/.test(
      line,
    )
  )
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

export class CheckFailedError extends Error {
  readonly code = "arena_git_check_failed"
  constructor(message = checkFailedMessage) {
    super(message)
  }
}
export const checkFailedMessage =
  "Git could not finish checking this project. Check access to the repository and try again, or run git fsck."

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

// fsck reports missing reachable objects on stdout. Open failures can cause the
// same report, but only for the affected ID. A lint diagnostic such as
// "gitattributesMissing: unable to read ..." is not a filesystem access error.
function missingObjects(lines: string[], output: string) {
  const unreadable = new Set<string>()
  for (const line of lines) {
    if (!/^(?:error|fatal): /.test(line) || !accessFailure.test(line)) continue
    const path = /objects[/\\]([0-9a-f]{2})[/\\]([0-9a-f]{38}|[0-9a-f]{62})\b/.exec(line)
    const oid = path ? path[1] + path[2] : /\b(?:[0-9a-f]{40}|[0-9a-f]{64})\b/.exec(line)?.[0]
    if (!oid) return false
    unreadable.add(oid)
  }
  for (const match of output.matchAll(/^missing (?:blob|tree|commit|tag) ([0-9a-f]{40}|[0-9a-f]{64})$/gm)) {
    if (!unreadable.has(match[1])) return true
  }
  // A missing ref tip may appear only on stderr. A dangling remote HEAD
  // can also produce an all-zero pointer, which identifies no object.
  for (const line of lines) {
    const tip = /^error: (?:HEAD|refs\/[^:]+): invalid (?:sha1|sha256) pointer ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(line)
    if (tip && !harmlessScanLine(line) && !unreadable.has(tip[1])) return true
  }
  return false
}

// An unnamed object or a pack-level checksum failure needs a repository-wide check.
function checkRepository(git: Git.Interface, root: string, connectivityOnly: boolean) {
  return Effect.gen(function* () {
    const args = ["--no-replace-objects", "fsck", "--no-progress", "--no-dangling", "--no-reflogs"]
    if (connectivityOnly) args.push("--connectivity-only")
    const result = yield* git.run(args, {
      cwd: root,
      env: localOnly,
      maxOutputBytes: 1024 * 1024,
      maxErrorBytes: 1024 * 1024,
    })
    if (result.exitCode === 0) return
    const detail = result.stderr.toString("utf8")
    const lines = detail.trim().split(/\r?\n/)
    // fsck follows a failed open or mmap with "object corrupt or missing". Discount that
    // summary without hiding a separate damaged object in the same scan.
    const damagedObject =
      !allocationFailed(detail) &&
      lines.some((line, index) => line.includes("corrupt or missing") && !accessFailure.test(lines[index - 1] ?? ""))
    const missing = !allocationFailed(detail) && missingObjects(lines, result.text())
    if (
      isCorruption(detail) ||
      /hash-path mismatch|hash mismatch/.test(detail) ||
      packMismatch.test(detail) ||
      damagedObject ||
      missing
    ) {
      return yield* Effect.fail(new DamagedRepositoryError())
    }
    // fsck also lints historical commit metadata, e.g. badTimezone. That does not show
    // that the local copy of the object that failed in the contestant is damaged.
    if (!result.truncated && !result.stdout.length && lines.every(harmlessScanLine)) return
    return yield* Effect.fail(new CheckFailedError())
  })
}

// A failed streaming read needs Git's diagnostic to distinguish truncation from a
// transient I/O failure. Only the error path reads the object again.
function checkObject(git: Git.Interface, root: string, oid: string) {
  return Effect.gen(function* () {
    const options = { cwd: root, env: localOnly, maxOutputBytes: 4096, maxErrorBytes: 1024 * 1024 }
    const verified = yield* Effect.result(verifyIdentity(root, oid))
    if (verified._tag === "Success") return "verified" as const
    if (verified.failure instanceof DamagedRepositoryError) return yield* Effect.fail(verified.failure)
    const result = yield* git.run(["--no-replace-objects", "cat-file", "-p", oid], options)
    const detail = result.stderr.toString("utf8").trim()
    const lines = detail.split(/\r?\n/)
    if (isCorruption(detail) || (!accessFailed(detail) && lines.includes(`fatal: unable to stream ${oid} to stdout`))) {
      return yield* Effect.fail(new DamagedRepositoryError())
    }
    if (result.exitCode !== 0 && !result.truncated && absent(lines, oid)) return "absent" as const
    return yield* Effect.fail(new CheckFailedError())
  })
}

type Suspects = {
  scan?: "unverified" | "confirmed"
  objects: Map<string, "reported" | "confirmed">
  revision: number
  retry?: boolean
  checking?: boolean
}

/** Contestants have private copies. Only a failed read in the checkout itself may block a new draw. */
export class Guard {
  private readonly suspects = new Map<string, Suspects>()

  remember(key: string, detail: string | undefined) {
    if (!detail || !isCorruption(detail)) return
    const pending: Suspects = this.suspects.get(key) ?? { objects: new Map(), revision: 0 }
    pending.revision++
    pending.retry = false
    const inflate = detail.includes("inflate: data stream error")
    let named = false
    for (const line of detail.split(/\r?\n/)) {
      const oid = corruptObject(line, inflate)
      if (!oid) {
        if (line.includes("SHA1 COLLISION FOUND")) pending.scan ??= "unverified"
        continue
      }
      named = true
      if (!pending.objects.has(oid)) pending.objects.set(oid, "reported")
    }
    if (!named || packMismatch.test(detail)) pending.scan ??= "unverified"
    this.suspects.set(key, pending)
  }

  check(git: Git.Interface, root: string, timeoutMs = 45_000, key = root) {
    return Effect.suspend(() => {
      const pending = this.suspects.get(key)
      if (!pending) return Effect.void
      if (pending.checking)
        return Effect.fail(new CheckFailedError("Another chat is checking this repository. Try again shortly."))
      pending.checking = true
      const { revision, objects } = pending
      let scanning = false
      const unchanged = () => revision === pending.revision
      return Effect.gen(function* () {
        for (const oid of objects.keys()) {
          const result = yield* checkObject(git, root, oid).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (error instanceof DamagedRepositoryError) objects.set(oid, "confirmed")
              }),
            ),
          )
          if (!unchanged()) return yield* Effect.fail(new CheckFailedError())
          if (result === "verified") objects.delete(oid)
        }
        // Remaining IDs may be private, pruned, or still needed. Keep them until
        // connectivity is verified so a direct repair can clear a timed-out scan.
        if (!pending.scan && !objects.size) return
        scanning = true
        yield* checkRepository(git, root, !pending.scan)
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () => Effect.fail(new CheckFailedError()),
        }),
        Effect.catch((failure) => {
          if (!scanning) return Effect.fail(failure)
          if (failure instanceof DamagedRepositoryError) {
            if (pending.scan) pending.scan = "confirmed"
            for (const oid of objects.keys()) objects.set(oid, "confirmed")
          } else if (
            unchanged() &&
            pending.scan !== "confirmed" &&
            !Array.from(objects.values()).includes("confirmed")
          ) {
            // Only inconclusive scans with no evidence of damage may give way to a retry.
            if (pending.retry) return Effect.void
            pending.retry = true
          }
          return Effect.fail(failure)
        }),
        // A second chat may report damage even while the last Git command finishes.
        Effect.flatMap(() => {
          if (!unchanged()) return Effect.fail(new CheckFailedError())
          this.suspects.delete(key)
          return Effect.void
        }),
        Effect.ensuring(
          Effect.sync(() => {
            pending.checking = false
          }),
        ),
      )
    })
  }
}

export * as ArenaGitCorruption from "./git-corruption"
