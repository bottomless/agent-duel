import { lstat, readdir, utimes } from "fs/promises"
import path from "path"
import { isExcludedAttributes } from "./exclusion"
import { windowsNative } from "./native"

/** How far back a copy's modification times move. */
export const COPY_TIME_SHIFT_MS = 2_000

type Attributes = (file: string) => number | undefined

/**
 * Make a copy from the checkout into an excluded folder stop looking like the synced file it
 * came from.
 *
 * When a file OneDrive syncs disappears and a file with the same name, size and modification time
 * sits in a folder it excludes, OneDrive takes it for the synced file moved there. It refuses the
 * move ("Item can't be moved to this folder"), moves the excluded file back, and renames the file
 * now at that path with a conflict suffix (`index-<user>`). Git replaces `.git/index` by rename on
 * most commands and editors save `.env` the same way, so a host copied from `.git` and a seeded
 * `.env` were taken out of the pool, and the checkout's index went back to the copy's (OneDrive
 * 26.212, 2026-12-02). Robocopy and `CopyFile` keep the times, and so does every seed on purpose.
 *
 * Older, not newer: git trusts an index's cached stat data only for files that changed before the
 * index was written, so an older index only makes git hash more, and a tree keeps its files' order.
 * Does nothing outside an excluded folder, off Windows, or for a target that is not there.
 */
export async function unmatchSyncedCopy(target: string, attributes?: Attributes) {
  const read = attributes ?? (await windowsNative())?.attributes
  if (!read || !insideExcludedFolder(target, read)) return
  await shiftTimes(target).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT") throw cause
  })
}

/**
 * Any folder above, not only the parent: an item takes the pin attributes when it is created, so a
 * folder made before OneDrive marked the pool's has none of its own.
 */
function insideExcludedFolder(target: string, read: Attributes) {
  for (let folder = path.dirname(target); ; folder = path.dirname(folder)) {
    if (isExcludedAttributes(read(folder))) return true
    if (path.dirname(folder) === folder) return false
  }
}

/**
 * Children first: setting a child's times does not move its directory's. A link is left as it
 * is, since OneDrive syncs what it points to, and a junction reads as one.
 */
async function shiftTimes(entry: string): Promise<void> {
  const stats = await lstat(entry)
  if (stats.isSymbolicLink()) return
  if (stats.isDirectory()) {
    const names = await readdir(entry)
    await Promise.all(names.map((name) => shiftTimes(path.join(entry, name))))
  }
  await utimes(entry, stats.atime, new Date(stats.mtimeMs - COPY_TIME_SHIFT_MS))
}
