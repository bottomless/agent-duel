/**
 * Windows will not move or remove a directory a process works in. A slot the Arena clears for a new
 * side can be held that way: by a server a contestant started that the stop at the vote missed, or
 * by a terminal or an editor someone opened there. The first is the Arena's to end; the second is
 * never stopped, and is named in the error when it keeps a slot from being cleared.
 */
import { lstat } from "fs/promises"
import {
  directoryHolders,
  readWindowsProcesses,
  terminateWindowsProcesses,
  type WindowsProcessRow,
} from "./windows-processes"

/** How long a stopped leftover gets to exit, and so to let go of its directory. */
export const LEFTOVER_EXIT_WAIT_MS = 3_000
const LEFTOVER_EXIT_POLL_MS = 100

export type SlotHolderSystem = {
  readonly platform: NodeJS.Platform
  readonly read: () => Promise<readonly WindowsProcessRow[]>
  readonly terminate: (targets: readonly { readonly pid: number; readonly created: bigint }[]) => Promise<void>
  readonly sleep: (ms: number) => Promise<void>
}

export const windowsSystem: SlotHolderSystem = {
  platform: process.platform,
  read: readWindowsProcesses,
  terminate: terminateWindowsProcesses,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/** End `targets` and wait until they are gone. */
export async function endProcesses(
  targets: readonly Pick<WindowsProcessRow, "pid" | "created">[],
  system: SlotHolderSystem = windowsSystem,
) {
  await system.terminate(targets.map(({ pid, created }) => ({ pid, created })))
  // TerminateProcess returns before the process is gone, and it holds what it held until it is.
  const stopped = new Map(targets.map((target) => [target.pid, target.created]))
  const deadline = Date.now() + LEFTOVER_EXIT_WAIT_MS
  while (Date.now() < deadline) {
    const rows = await system.read()
    if (!rows.some((row) => stopped.has(row.pid) && stopped.get(row.pid) === row.created)) break
    await system.sleep(LEFTOVER_EXIT_POLL_MS)
  }
}

/**
 * End the Arena's own processes working in `directory`, before it is cleared. On Windows a process
 * whose parent exited is outside the tree a group stop walks, and only its marker still ties it to
 * the command that started it, so a server can outlive its side and hold the slot. Returns what
 * was stopped, as `image (pid)`, for the log; nothing on other systems, where a process never
 * keeps a directory from being moved.
 */
export async function stopSlotLeftovers(directory: string, system: SlotHolderSystem = windowsSystem) {
  if (system.platform !== "win32") return []
  if (!(await lstat(directory).catch(() => undefined))) return []
  const { leftovers } = directoryHolders(await system.read(), directory)
  if (leftovers.length === 0) return []
  await endProcesses(leftovers, system)
  return leftovers.map((row) => `${row.image} (${row.pid})`)
}

/** The programs other than the Arena's own working in `directory`, by image name. */
export async function slotHolderNames(directory: string, system: SlotHolderSystem = windowsSystem) {
  if (system.platform !== "win32") return []
  const rows = await system.read().catch(() => [] as readonly WindowsProcessRow[])
  return Array.from(new Set(directoryHolders(rows, directory).others.map((row) => row.image)))
}

/**
 * Whether `failure` is the kind a program working in the folder causes on Windows: removing the
 * folder failed because it, or a file in it, is busy, refused, or not empty. A disk that is full,
 * or a host `.git` copy that hit a held file, is not explained by whatever terminal happens to be
 * open in the old folder.
 */
export function heldFolderFailure(failure: Error) {
  const tag = (failure as { readonly _tag?: unknown })._tag ?? failure.name
  return (
    tag === "WorktreeRemoveFailedError" &&
    /\b(EBUSY|EPERM|EACCES|ENOTEMPTY)\b|resource busy|Permission denied|Directory not empty/i.test(failure.message)
  )
}

/**
 * A slot that could not be cleared, with what holds it. Only image names: a command line can
 * carry paths and secrets, and this message is stored with the turn.
 */
export function busySlotError(failure: Error, holders: readonly string[]) {
  if (holders.length === 0) return failure
  const named = new Error(
    `${failure.message}. ${holders.join(", ")} ${holders.length === 1 ? "is" : "are"} working in this folder, and Windows does not let a folder a program works in be removed. Close ${holders.length === 1 ? "it" : "them"} and start the battle again.`,
    { cause: failure },
  )
  named.name = failure.name
  return named
}
