import { chmod, mkdir, readdir, rename, rm } from "fs/promises"
import path from "path"
import { randomUUID } from "crypto"

/**
 * Clear the read-only flag on every file in a tree, so it can be deleted.
 *
 * Git writes its objects read-only. Bun's `rm` deletes those on NTFS but not on a drive without
 * POSIX delete semantics (FAT32, exFAT), where it fails with EPERM; Node clears the flag itself.
 * Links are not followed.
 */
export async function makeWritable(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const child = path.join(directory, entry.name)
    if (entry.isDirectory()) await makeWritable(child)
    else if (entry.isFile()) await chmod(child, 0o666).catch(() => undefined)
  }
}

/** `rm` of a tree, retried once with its files made writable when Windows refuses with EPERM. */
export async function removeTree(target: string): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true })
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error
    await makeWritable(target)
    await rm(target, { recursive: true, force: true })
  }
}

/**
 * Where discarded trees wait to be deleted, relative to the directory they came from.
 *
 * A sibling, so the move is a rename inside one filesystem rather than a copy across two.
 */
export const TRASH_DIRNAME = ".trash"

export function trashFor(target: string) {
  return path.join(path.dirname(target), TRASH_DIRNAME)
}

/**
 * Take a directory out of the caller's way without waiting for it to be deleted.
 *
 * A contestant worktree is upwards of a hundred thousand files, and unlinking one is long
 * enough to be felt by whoever is waiting on it. A rename costs a syscall regardless of what
 * is inside, so the path is free immediately and the bytes can go later. Returns where the
 * tree went, or undefined if it could not be moved — Windows refuses while any handle into
 * the tree is open, and callers have to fall back to deleting in place.
 *
 * A tree with a process still running inside it moves fine on POSIX: the process keeps its
 * working directory by inode and never learns the path changed.
 *
 * `trash` defaults to a sibling of the target. A caller clearing a tree from inside a
 * worktree passes the worktree root's trash instead, so the grave does not show up as an
 * untracked directory in the checkout it was taken out of.
 */
export async function discardTree(target: string, trash = trashFor(target)): Promise<string | undefined> {
  const grave = path.join(trash, `${path.basename(target)}-${randomUUID()}`)
  try {
    await mkdir(trash, { recursive: true })
    await rename(target, grave)
    return grave
  } catch {
    return undefined
  }
}

/**
 * Empty a directory that cannot itself be moved, leaving it standing.
 *
 * Windows will not move or remove a directory a process works in, such as a terminal opened
 * there or a server started there, but what is inside it moves like anything else. Everything
 * goes into one grave, by rename. Returns the grave, which holds whatever moved, and whether the
 * directory is empty now; undefined when it could not be read or the grave could not be made.
 */
export async function discardContents(
  target: string,
  trash = trashFor(target),
): Promise<{ readonly grave: string; readonly emptied: boolean } | undefined> {
  const entries = await readdir(target).catch(() => undefined)
  if (!entries) return undefined
  const grave = path.join(trash, `${path.basename(target)}-${randomUUID()}`)
  const made = await mkdir(grave, { recursive: true }).then(
    () => true,
    () => false,
  )
  if (!made) return undefined
  let emptied = true
  for (const entry of entries) {
    await rename(path.join(target, entry), path.join(grave, entry)).catch(() => {
      emptied = false
    })
  }
  return { grave, emptied }
}

/**
 * Finish deletions an earlier process did not, under one trash directory.
 *
 * Everything here is already detached from git and from any live path, so there is nothing
 * to identify or spare. Best effort per entry: one tree that cannot be removed must not stop
 * the rest. Returns how many were cleared.
 */
export async function sweepTrash(trash: string): Promise<number> {
  const entries = await readdir(trash).catch(() => [] as string[])
  let cleared = 0
  for (const entry of entries) {
    const removed = await removeTree(path.join(trash, entry)).then(
      () => true,
      () => false,
    )
    if (removed) cleared++
  }
  return cleared
}
