import { constants } from "node:fs"
import { lstat, open, readdir, readFile, rename, rm } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import type { CopyManifest } from "./copy-snapshot"
import { gitBytes } from "./research-snapshot/git-objects"

/**
 * Carries the winner's Git-ignored dotenv files into the checkout after a vote.
 *
 * A vote applies the winner's Git state, and Git leaves ignored files behind. A contestant that wires
 * a service, such as a database in Docker, writes its address to `.env.local`; without this the next
 * turn starts without it, so the next pair, and a restored turn, cannot reach the service.
 *
 * Only `.env` and `.env.*` files move. Not `.envrc`: direnv runs it as a shell script, and nobody
 * reviewed the contestant's copy. Never over the developer's own edit: a file the checkout lacks is
 * written, and one it has is replaced only while it still matches what the turn started from (its
 * copy record). The winner's worktree is read as plain files: its `.git` belongs to the contestant,
 * and running Git there would run its configuration. Git runs only in the checkout, to ask what it
 * ignores, so a file the checkout tracks stays with the Git apply.
 */

const DOTENV = /^\.env(?:\..*)?$/i
/** Folders that never hold a project's own configuration, and can be huge. */
const SKIPPED = new Set([
  ".git",
  ".agent-duel",
  "node_modules",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
])
const MAX_DEPTH = 6
const MAX_FILES = 64
const MAX_BYTES = 64 * 1024

export interface DotenvCarry {
  /** Written into the checkout: new there, or unchanged there since the turn began. */
  readonly written: readonly string[]
  /** Left as they are: the developer changed the checkout's copy during the turn. */
  readonly kept: readonly string[]
}

async function findDotenvFiles(root: string) {
  const found: string[] = []
  const walk = async (relative: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || found.length >= MAX_FILES) return
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) await walk(child, depth + 1)
      } else if (entry.isFile() && DOTENV.test(entry.name) && found.length < MAX_FILES) found.push(child)
    }
  }
  await walk("", 0)
  return found.sort((left, right) => left.localeCompare(right))
}

/** The paths among `candidates` the checkout ignores. A file it tracks is the Git apply's to write. */
async function ignoredByCheckout(checkout: string, candidates: readonly string[]) {
  if (!candidates.length) return new Set<string>()
  const out = await gitBytes({ root: checkout }, "carry_dotenv_check_ignore", ["check-ignore", "-z", "--stdin"], {
    cwd: checkout,
    stdin: new TextEncoder().encode(`${candidates.join("\0")}\0`),
    // Exit 1 means none is ignored; any failure carries nothing.
  }).catch(() => Buffer.alloc(0))
  return new Set(out.toString("utf8").split("\0").filter(Boolean))
}

/** Reads a regular file without following a link, or nothing when it is not one or too large. */
async function readPlain(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    () => undefined,
  )
  if (!handle) return undefined
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined
    return { bytes: await handle.readFile(), mode: stat.mode & 0o777 }
  } finally {
    await handle.close()
  }
}

/** Whether the checkout's file is the one the turn copied: same size and times as its copy record. */
function unchangedSinceTurnStart(
  manifest: CopyManifest | undefined,
  relative: string,
  stat: { size: number; mtimeMs: number; ctimeMs: number },
) {
  const entry = manifest?.entries.find(
    (item) => item.relativePath === relative && item.type === "file" && item.state === "copied",
  )
  const source = entry?.sourceIdentity
  return !!source && source.size === stat.size && source.mtimeMs === stat.mtimeMs && source.ctimeMs === stat.ctimeMs
}

export async function carryWinnerDotenvFiles(input: {
  readonly worktree: string
  readonly checkout: string
  /** The turn's copy record of the checkout's ignored content; without it no existing file is replaced. */
  readonly manifest?: CopyManifest
}): Promise<DotenvCarry> {
  const candidates = await findDotenvFiles(input.worktree)
  const ignored = await ignoredByCheckout(input.checkout, candidates)
  const written: string[] = []
  const kept: string[] = []
  for (const relative of candidates) {
    if (!ignored.has(relative)) continue
    const winner = await readPlain(path.join(input.worktree, relative))
    if (!winner) continue
    const target = path.join(input.checkout, relative)
    // Never write through a link or into a folder the checkout does not have as a plain directory.
    const parent = await lstat(path.dirname(target)).catch(() => undefined)
    if (!parent?.isDirectory()) continue
    const existing = await lstat(target).catch(() => undefined)
    if (existing) {
      if (!existing.isFile()) continue
      const current = await readFile(target).catch(() => undefined)
      if (current?.equals(winner.bytes)) continue
      if (!unchangedSinceTurnStart(input.manifest, relative, existing)) {
        kept.push(relative)
        continue
      }
    }
    const partial = `${target}.agent-duel-${randomUUID()}`
    try {
      const handle = await open(
        partial,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        winner.mode || 0o600,
      )
      try {
        await handle.writeFile(winner.bytes)
      } finally {
        await handle.close()
      }
      await rename(partial, target)
      written.push(relative)
    } catch {
      await rm(partial, { force: true }).catch(() => undefined)
    }
  }
  return { written, kept }
}
