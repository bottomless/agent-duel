import { mkdir, readFile, realpath, stat, writeFile } from "fs/promises"
import path from "path"
import { randomUUID } from "crypto"
import { renameRetrying } from "@/util/rename-retry"
import { checkoutIdentity, enableFallback, fallbackRoot, fallbackStatePath } from "./fallback"
import { LOCAL_STATE_DIRNAME } from "./migration"
import { windowsNative, type RegisteredSyncRoot, type SyncRootState } from "./native"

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
 * A checkout counts as synced when Windows puts it under a Cloud Files sync root
 * (`CfGetSyncRootInfoByPath`). Every OneDrive account and SharePoint library registers one, and so
 * does any other sync client built on that API, whose syncing would meet the same churn. When that
 * call cannot answer, the roots registered for Explorer (`SyncRootManager` in the registry) are
 * the second source. OneDrive's own registry keys are not: a `Business1` key outlives a setup never
 * finished. When neither can answer, nothing battles in a checkout whose state may be synced.
 *
 * This module decides and records. Moving a checkout's existing state needs its chats released
 * first, which only the Arena service can do, so the service drives `migration.ts` itself.
 */
export type EnsureOutcome =
  /**
   * Not under a sync root, not on Windows, or not there: nothing to do. `notSynced` when Windows
   * placed it outside every sync root, which also drops a record an earlier answer left.
   */
  | { readonly kind: "outside"; readonly notSynced?: true }
  | { readonly kind: "fallback" }
  /** A `.agent-duel` is already in the checkout. The service moves it once the checkout is idle. */
  | { readonly kind: "needs-migration"; readonly provider: string }
  /**
   * Its state may be synced and cannot go to the fallback yet: Windows could not place a checkout
   * that already holds a `.agent-duel`, or pointing it at the fallback failed. Nothing battles
   * there until a later call settles it. `reason` completes "Agent Duel can't start a battle in
   * this project yet:".
   */
  | { readonly kind: "undecided"; readonly reason: string }

export type ProjectState = "fallback" | "syncing"

export type ProjectRecord = {
  readonly checkout: string
  /**
   * The sync root's provider, as Windows names it: `OneDrive - Personal`. `unknown` when Windows
   * could not say and the checkout went to the fallback to be safe.
   */
  readonly provider: string
  readonly state: ProjectState
}

type Persisted = {
  readonly version: 1
  readonly projects: Record<string, ProjectRecord>
}

export type OneDriveDependencies = {
  /** Undefined off Windows; `unknown` on a Windows that cannot say. */
  readonly syncRoot: (path: string) => Promise<SyncRootState | undefined>
  /** The sync roots registered for Explorer; undefined, or left out, when they cannot be read. */
  readonly registeredSyncRoots?: () => Promise<readonly RegisteredSyncRoot[] | undefined>
  /** The JSON file this module keeps its records in; none off Windows, where it never acts. */
  readonly stateFile: string | undefined
  readonly fallbackRoot: string | undefined
  readonly log?: (message: string, fields?: Record<string, unknown>) => void
  /** Waits before asking again while Windows cannot say; `UNKNOWN_RETRY_MS` unless set. */
  readonly unknownRetryMs?: readonly number[]
}

const EMPTY: Persisted = { version: 1, projects: {} }
const UNKNOWN_RETRY_MS = [250, 1_000]
/** The provider recorded for a checkout Windows could not place, which went to the fallback. */
const UNKNOWN_PROVIDER = "unknown"
const UNKNOWN_REASON = "Windows can't tell whether OneDrive syncs its folder"

/** Thrown for a checkout that is not there: nothing battles in it, and the next call asks again. */
class CheckoutMissing extends Error {}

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
   * so after the first call per checkout it costs nothing. Never rejects. A failure once the
   * checkout may be synced is `undecided`, never `outside`: battling in place could land in OneDrive.
   */
  ensure(checkout: string): Promise<EnsureOutcome> {
    const identity = checkoutIdentity(checkout)
    const settled = this.#settled.get(identity)
    if (settled) return Promise.resolve(settled)
    const pending = this.#pending.get(identity)
    if (pending) return pending
    const work = this.#ensure(checkout)
      .then((outcome) => {
        if (outcome.kind === "outside" || outcome.kind === "fallback") this.#settled.set(identity, outcome)
        return outcome
      })
      // Not remembered: the next battle asks again.
      .catch((error: unknown): EnsureOutcome => {
        this.#log("OneDrive state check failed", { checkout, error: String(error) })
        if (error instanceof CheckoutMissing) return { kind: "outside" }
        return { kind: "undecided", reason: `its .agent-duel folder couldn't be set up outside OneDrive (${error})` }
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
    // The real path: a junction or a subst drive can lead into a sync root. Only a checkout that is
    // not there counts as missing; any other failure leaves its place unknown.
    const real = await realpath(checkout).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new CheckoutMissing(String(error))
      throw error
    })
    const root = await this.#placement(real)
    if (!root) return { kind: "outside" }
    if (root.kind === "not-synced") {
      // A checkout recorded while synced and no longer is: OneDrive unlinked, or the folder left
      // its sync. Its record would hold deletes in its `.agent-duel` at every start.
      await this.#forgetProject(checkout)
      return { kind: "outside", notSynced: true }
    }
    const present = await exists(path.join(checkout, LOCAL_STATE_DIRNAME))
    if (root.kind === "unknown") {
      // Neither source can say. An existing state can't stay in place, which could be OneDrive, and
      // can't move: a move waits for OneDrive's placeholder states, which a folder outside a sync
      // root never reports. So it waits for an answer, and nothing battles there meanwhile.
      if (present) return { kind: "undecided", reason: UNKNOWN_REASON }
      // Nothing there yet: the fallback is safe either way.
      this.#log("OneDrive sync state unknown, so the checkout's state goes to the fallback", {
        checkout,
        hresult: `0x${root.hresult.toString(16)}`,
      })
    }
    const provider = root.kind === "synced" ? root.provider : UNKNOWN_PROVIDER
    if (present) {
      await this.#recordProject(checkout, provider, "syncing")
      return { kind: "needs-migration", provider }
    }
    await enableFallback(checkout, this.#deps.fallbackRoot)
    await this.#recordProject(checkout, provider, "fallback")
    return { kind: "fallback" }
  }

  /**
   * Whether a sync root holds `real`. Windows' answer first, asked again a few times while it
   * cannot say; then the roots registered for Explorer. `unknown` only when neither can say.
   */
  async #placement(real: string): Promise<SyncRootState | undefined> {
    const ask = () => this.#deps.syncRoot(real).catch((): SyncRootState => ({ kind: "unknown", hresult: 0 }))
    let root = await ask()
    for (const delay of this.#deps.unknownRetryMs ?? UNKNOWN_RETRY_MS) {
      if (root?.kind !== "unknown") return root
      await new Promise((resolve) => setTimeout(resolve, delay))
      root = await ask()
    }
    if (root?.kind !== "unknown") return root
    const registered = await this.#deps.registeredSyncRoots?.().catch(() => undefined)
    this.#log("OneDrive sync state unknown, so the registered sync roots answer", {
      checkout: real,
      hresult: `0x${root.hresult.toString(16)}`,
      registered: registered?.map((candidate) => candidate.path),
    })
    if (!registered) return root
    for (const candidate of registered) {
      if (await within(real, candidate.path)) return { kind: "synced", provider: candidate.provider }
    }
    return { kind: "not-synced" }
  }

  /** Every synced checkout this module has looked at. */
  async projects() {
    return Object.values((await this.#read()).projects)
  }

  async recordProject(checkout: string, provider: string, state: ProjectState) {
    await this.#recordProject(checkout, provider, state)
  }

  async #recordProject(checkout: string, provider: string, state: ProjectState) {
    const key = recordKey(checkout)
    await this.#update((current) => ({
      ...current,
      projects: { ...current.projects, [key]: { checkout, provider, state } },
    }))
  }

  /** Drop the checkout's record, if it has one; no write otherwise. */
  async #forgetProject(checkout: string) {
    const key = recordKey(checkout)
    if (!(key in (await this.#read()).projects)) return
    await this.#update((current) => {
      const { [key]: _, ...projects } = current.projects
      return { ...current, projects }
    })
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

/** A record's key: Windows paths are case-insensitive and take either separator. */
function recordKey(checkout: string) {
  return path.win32
    .resolve(checkout)
    .replace(/[\\/]+$/, "")
    .toLowerCase()
}

async function exists(target: string) {
  return stat(target).then(
    () => true,
    () => false,
  )
}

/** Whether `target`, a real path, is `root` or below it, compared the way Windows compares paths. */
async function within(target: string, root: string) {
  const base = await realpath(root).catch(() => root)
  const relative = path.win32.relative(base.toLowerCase(), target.toLowerCase())
  return relative === "" || (relative.split(/[\\/]/)[0] !== ".." && !path.win32.isAbsolute(relative))
}

/** The module wired to this PC: Cloud Files through `bun:ffi`, and `%LOCALAPPDATA%\agent-duel`. */
export function systemOneDriveLocalState(log?: OneDriveDependencies["log"]) {
  const root = fallbackRoot()
  return new OneDriveLocalState({
    syncRoot: async (target) => {
      if (process.platform !== "win32") return undefined
      // Bindings that did not load, or a Windows without the Cloud Files API, cannot say. That is
      // unknown, never outside: the registered sync roots answer next.
      return (await windowsNative())?.syncRoot(target) ?? { kind: "unknown", hresult: 0 }
    },
    registeredSyncRoots: async () => (await windowsNative())?.registeredSyncRoots(),
    stateFile: root && process.platform === "win32" ? path.join(path.dirname(root), "onedrive.json") : undefined,
    fallbackRoot: root,
    log,
  })
}
