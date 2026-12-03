import { Database } from "bun:sqlite"
import { execFile } from "node:child_process"
import { mkdir, readFile, statfs } from "node:fs/promises"
import { freemem, tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const GiB = 1024 ** 3
const MEMORY_PER_WORKER = 4 * GiB
// The oversized historical fixture used 18.4 GB of staging. Reserve on both volumes if TMPDIR is separate.
const DISK_PER_WORKER = 20 * GiB

async function availableMemory() {
  if (process.platform === "darwin") {
    const [vm, pressure] = await Promise.all([
      exec("/usr/bin/vm_stat"),
      exec("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).catch(() => undefined),
    ])
    if (pressure && Number(pressure.stdout.trim()) > 1) return 0
    const page = Number(vm.stdout.match(/page size of (\d+) bytes/)?.[1])
    const pages = (label: string) => Number(vm.stdout.match(new RegExp("^" + label + ":\\s+(\\d+)", "m"))?.[1])
    // Bun's freemem on macOS misses reclaimable file cache. Exclude anonymous inactive pages.
    const bytes = page * (pages("Pages free") + Math.min(pages("Pages inactive"), pages("File-backed pages")))
    return Number.isFinite(bytes) ? bytes : freemem()
  }
  if (process.platform === "linux") {
    const info = await readFile("/proc/meminfo", "utf8")
    const kb = Number(info.match(/^MemAvailable:\s+(\d+) kB/m)?.[1])
    if (Number.isFinite(kb)) return kb * 1024
  }
  return freemem()
}

export function migrationSlots(memory: number, staging: number, temporary: number) {
  return Math.floor(Math.min(memory / MEMORY_PER_WORKER, staging / DISK_PER_WORKER, temporary / DISK_PER_WORKER))
}

async function capacity(directory: string) {
  const [memory, staging, temp] = await Promise.all([availableMemory(), statfs(directory), statfs(tmpdir())])
  return migrationSlots(memory, staging.bavail * staging.bsize, temp.bavail * temp.bsize)
}

export interface MigrationTask {
  readonly chatID: string
  readonly turnID: string
  readonly packaging: boolean
}

export class MigrationWorkers {
  constructor(private readonly directory: string, private readonly slots = capacity) {}

  // A separate SQLite file lets the OS release ownership on exit or crash without locking the arena store.
  // All engines sharing the desktop store use the same reservation budget and staging directory.
  async exclusive<T>(run: () => Promise<T>): Promise<T | undefined> {
    await mkdir(this.directory, { recursive: true })
    const lock = new Database(path.join(this.directory, "migration-lock.sqlite"), { create: true })
    try {
      lock.run("PRAGMA busy_timeout = 0")
      try {
        lock.run("BEGIN IMMEDIATE")
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") return undefined
        throw error
      }
      return await run()
    } finally {
      lock.close()
    }
  }

  // The caller holds exclusive ownership. Reserve a chat synchronously before starting its task.
  async drain(signal: AbortSignal, next: (busy: readonly string[]) => MigrationTask | undefined,
    run: (task: MigrationTask) => Promise<void>) {
    const active = new Map<string, Promise<void>>()
    let failure: { error: unknown } | undefined
    try {
      while (!signal.aborted && !failure) {
        const task = next([...active.keys()])
        const available = task ? await this.slots(this.directory).catch(() => 0) : 0
        if (task && active.size < available && !signal.aborted && !failure) {
          const worker = Promise.resolve()
            .then(() => run(task))
            .catch(error => { failure = { error } })
            .finally(() => { active.delete(task.chatID) })
          active.set(task.chatID, worker)
          continue
        }
        if (!active.size) break
        await Promise.race(active.values())
      }
    } finally {
      await Promise.all(active.values())
    }
    if (failure) throw failure.error
  }
}
