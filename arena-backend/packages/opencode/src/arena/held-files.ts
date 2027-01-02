/**
 * Windows refuses to read a file that another program has open for itself, such as the lock file of
 * a game editor, and then the side it is in cannot be saved. A program one of the side's commands
 * started has done its work once the side is saved, so the save ends it. Anything else may hold
 * someone's unsaved work: it is never ended, and the save waits until it lets go.
 */
import path from "path"
import { Effect } from "effect"
import { fileInUseMessage } from "./domain"
import { fileInUse, FilesInUseError, OperationError } from "./git"
import { serviceOwnerID } from "./services"
import { endProcesses, windowsSystem, type SlotHolderSystem } from "./slot-holders"
import { fileHolders, protectedPids, type FileHolder } from "./windows-processes"

/** A save stopped at a `file` of the side that `program`, which the side did not start, has open. */
export class FileHeldError extends OperationError {
  readonly file: string
  readonly program: string
  readonly pid: number

  constructor(from: FilesInUseError, file: string, holder: Pick<FileHolder, "name" | "pid">) {
    super(from.operation, `${from.message}\n${fileInUseMessage(file, holder.name)}`, from.paths)
    this.file = file
    this.program = holder.name
    this.pid = holder.pid
  }
}

export type HeldFileSystem = SlotHolderSystem & {
  /** The programs that have one of `files` open, or nothing when Windows could not say. */
  readonly holders: (files: readonly string[]) => Promise<readonly FileHolder[] | undefined>
}

const windows: HeldFileSystem = { ...windowsSystem, holders: fileHolders }

// A program can hold more than the files seen so far, and Git stops at the first one.
const RELEASE_ATTEMPTS = 3

/**
 * Ends the programs that have `files` in the side's `directory` open, if the side started every one of
 * them: with another one left the save would fail all the same. `free` when nothing should hold them
 * any more, and otherwise a file and the program that keeps it.
 */
export async function releaseHeldFiles(directory: string, files: readonly string[], system = windows) {
  const first = { file: files[0]!, holder: undefined as FileHolder | undefined }
  const holders = await system.holders(files.map((file) => path.join(directory, file)))
  if (!holders) return { free: false as const, ...first }
  const rows = await system.read()
  const guarded = protectedPids(rows)
  const owner = serviceOwnerID(directory)
  // The owner marker alone is also on what the project's own setup started.
  const startedBySide = (holder: FileHolder) =>
    !guarded.has(holder.pid) &&
    rows.some(
      (row) =>
        row.pid === holder.pid &&
        row.created === holder.created &&
        row.ownerID === owner &&
        row.commandID !== undefined,
    )
  if (!holders.every(startedBySide)) {
    for (const file of files) {
      const other = (await system.holders([path.join(directory, file)]))?.find((holder) => !startedBySide(holder))
      if (other) return { free: false as const, file, holder: other }
    }
    return { free: false as const, ...first }
  }
  try {
    if (holders.length > 0) await endProcesses(holders, system)
  } catch {
    return { free: false as const, file: first.file, holder: holders[0] }
  }
  return { free: true as const, ended: holders.map((holder) => `${holder.name} (${holder.pid})`) }
}

/** Runs `save` for the side in `directory`, and again once the files that kept it from finishing are free. */
export const withHeldFilesReleased = <A, E, R>(
  directory: string,
  save: Effect.Effect<A, E, R>,
  system = windows,
  attempts = RELEASE_ATTEMPTS,
): Effect.Effect<A, E | OperationError, R> =>
  save.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (!(error instanceof FilesInUseError)) return yield* Effect.fail(error)
        const files = error.paths
        const release = yield* Effect.promise(() =>
          releaseHeldFiles(directory, files, system).catch(() => ({
            free: false as const,
            file: files[0]!,
            holder: undefined,
          })),
        )
        if (release.free && attempts > 1) {
          if (release.ended.length > 0) {
            yield* Effect.logWarning("Arena ended programs a side left running with its files open", {
              directory,
              files,
              programs: release.ended,
            })
          }
          return yield* withHeldFilesReleased(directory, save, system, attempts - 1)
        }
        const { file, holder } = release.free ? { file: files[0]!, holder: undefined } : release
        return yield* Effect.fail(
          holder?.name
            ? new FileHeldError(error, file, holder)
            : new OperationError(error.operation, `${error.message}\n${fileInUseMessage(file)}`, files),
        )
      }),
    ),
  )

/**
 * Whether the program a save stopped at still has the file open. With `named`, also whether it is
 * still that program rather than another one; Windows needs about 50 ms to say, so ask seldom.
 */
export async function stillHeld(directory: string, held: Pick<FileHeldError, "file" | "pid">, named: boolean) {
  const file = path.join(directory, held.file)
  if (!(await fileInUse(file))) return false
  const holders = named ? await fileHolders([file]) : undefined
  return !holders || holders.some((holder) => holder.pid === held.pid)
}
