import { mkdir, readFile, stat, writeFile } from "fs/promises"
import path from "path"
import { randomUUID } from "crypto"
import { renameRetrying } from "@/util/rename-retry"
import { accountFor, foldPath, readAccounts } from "./accounts"
import { checkoutIdentity, enableFallback, fallbackRoot, fallbackStatePath } from "./fallback"
import { LOCAL_STATE_DIRNAME } from "./migration"
import { windowsNative, type RegistryReader } from "./native"

/**
 * Keeping a Windows checkout's Agent Duel state out of OneDrive.
 *
 * OneDrive syncs everything under its folder, and `.agent-duel` churns: worktrees renamed every
 * turn, ignored files deleted and copied again, git hosts rewritten. Synced, that churn failed git
 * with EBUSY and EPERM, set folders ReadOnly, brought up the mass-delete prompt and uploaded
 * gigabytes. Junctions, symlinks, attributes and the Cloud Files excluded pin all failed (OneDrive
 * follows a junction and uploads through it). OneDrive's own `odignore.txt` worked, but it needed
 * OneDrive restarted to load it, and OneDrive still spent about 75 ms of CPU on every file created
 * in an excluded folder (a first battle's 6,946 items: 7.5 minutes of one core, 2026-12-03). So a
 * checkout in OneDrive keeps its state under `%LOCALAPPDATA%` (`fallback.ts`), which OneDrive never
 * sees.
 *
 * This module decides and records. Moving a checkout's existing state needs its chats released
 * first, which only the Arena service can do, so the service drives `migration.ts` itself.
 */
export type EnsureOutcome =
  /** Not in OneDrive, or not on Windows: nothing to do. */
  | { readonly kind: "outside" }
  | { readonly kind: "fallback" }
  /** A `.agent-duel` is already in the checkout. The service moves it once the checkout is idle. */
  | { readonly kind: "needs-migration"; readonly account: string }

export type ProjectState = "fallback" | "syncing"

export type ProjectRecord = {
  readonly checkout: string
  readonly account: string
  readonly state: ProjectState
}

type Persisted = {
  readonly version: 1
  readonly projects: Record<string, ProjectRecord>
}

export type OneDriveDependencies = {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly registry: () => Promise<RegistryReader | undefined>
  /** The JSON file this module keeps its records in; none off Windows, where it never acts. */
  readonly stateFile: string | undefined
  readonly fallbackRoot: string | undefined
  readonly log?: (message: string, fields?: Record<string, unknown>) => void
}

const EMPTY: Persisted = { version: 1, projects: {} }

export class OneDriveLocalState {
  readonly #deps: OneDriveDependencies
  readonly #settled = new Map<string, EnsureOutcome>()
  readonly #pending = new Map<string, Promise<EnsureOutcome>>()
  #writes: Promise<unknown> = Promise.resolve()

  constructor(deps: OneDriveDependencies) {
    this.#deps = deps
  }

  /**
   * Settle where a checkout's state lives before Arena puts anything there. Remembered once settled,
   * so after the first call per checkout it costs nothing. Never rejects: a checkout whose state
   * cannot move still battles where it is, as it did before.
   */
  ensure(checkout: string): Promise<EnsureOutcome> {
    const identity = checkoutIdentity(checkout)
    const settled = this.#settled.get(identity)
    if (settled) return Promise.resolve(settled)
    const pending = this.#pending.get(identity)
    if (pending) return pending
    const work = this.#ensure(checkout)
      .then((outcome) => {
        if (outcome.kind !== "needs-migration") this.#settled.set(identity, outcome)
        return outcome
      })
      // Not remembered: the next battle asks again.
      .catch((error: unknown): EnsureOutcome => {
        this.#log("OneDrive state check failed", { checkout, error: String(error) })
        return { kind: "outside" }
      })
      .finally(() => this.#pending.delete(identity))
    this.#pending.set(identity, work)
    return work
  }

  /** Forget a settled answer, after the service moved the checkout's state. */
  forget(checkout: string) {
    this.#settled.delete(checkoutIdentity(checkout))
  }

  async #ensure(checkout: string): Promise<EnsureOutcome> {
    if (fallbackStatePath(checkout, this.#deps.fallbackRoot)) return { kind: "fallback" }
    if (!this.#deps.fallbackRoot) return { kind: "outside" }
    const registry = await this.#deps.registry()
    if (!registry) return { kind: "outside" }
    const account = accountFor(readAccounts({ registry, env: this.#deps.env }), checkoutIdentity(checkout))
    if (!account) return { kind: "outside" }
    if (await exists(path.join(checkout, LOCAL_STATE_DIRNAME))) {
      await this.#recordProject(checkout, account.key, "syncing")
      return { kind: "needs-migration", account: account.key }
    }
    await enableFallback(checkout, this.#deps.fallbackRoot)
    await this.#recordProject(checkout, account.key, "fallback")
    return { kind: "fallback" }
  }

  /** Every checkout this module has looked at in OneDrive. */
  async projects() {
    return Object.values((await this.#read()).projects)
  }

  async recordProject(checkout: string, account: string, state: ProjectState) {
    await this.#recordProject(checkout, account, state)
  }

  async #recordProject(checkout: string, account: string, state: ProjectState) {
    const key = foldPath(checkout)
    await this.#update((current) => ({
      ...current,
      projects: { ...current.projects, [key]: { checkout, account, state } },
    }))
  }

  async #read(): Promise<Persisted> {
    if (!this.#deps.stateFile) return EMPTY
    const text = await readFile(this.#deps.stateFile, "utf8").catch(() => undefined)
    if (!text) return EMPTY
    try {
      const parsed = JSON.parse(text) as Partial<Persisted>
      return { version: 1, projects: parsed.projects ?? {} }
    } catch {
      return EMPTY
    }
  }

  /** Read, change and write the records, one change at a time. */
  #update(change: (current: Persisted) => Persisted) {
    const file = this.#deps.stateFile
    if (!file) return Promise.resolve()
    const write = this.#writes.then(async () => {
      const next = change(await this.#read())
      await mkdir(path.dirname(file), { recursive: true })
      const temporary = `${file}.${randomUUID()}.tmp`
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8")
      await renameRetrying(temporary, file)
    })
    this.#writes = write.catch(() => undefined)
    return write
  }

  #log(message: string, fields?: Record<string, unknown>) {
    this.#deps.log?.(message, fields)
  }
}

async function exists(target: string) {
  return stat(target).then(
    () => true,
    () => false,
  )
}

/** The module wired to this PC: the registry through `bun:ffi`, and `%LOCALAPPDATA%\agent-duel`. */
export function systemOneDriveLocalState(log?: OneDriveDependencies["log"]) {
  const root = fallbackRoot()
  return new OneDriveLocalState({
    env: process.env,
    registry: async () => (await windowsNative())?.registry,
    stateFile: root && process.platform === "win32" ? path.join(path.dirname(root), "onedrive.json") : undefined,
    fallbackRoot: root,
    log,
  })
}
