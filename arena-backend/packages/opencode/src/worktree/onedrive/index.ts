import { mkdir, readFile, rmdir, stat, writeFile } from "fs/promises"
import path from "path"
import { randomUUID } from "crypto"
import { renameRetrying } from "@/util/rename-retry"
import { accountFor, foldPath, readAccounts, type OneDriveAccount } from "./accounts"
import { isClientRunning, restartClient, systemProcessControl, type ProcessControl } from "./client"
import { isExcludedAttributes, waitForExclusion, type Poll } from "./exclusion"
import { checkoutIdentity, enableFallback, fallbackRoot, fallbackStatePath } from "./fallback"
import { LOCAL_STATE_DIRNAME, type Win32Files } from "./migration"
import { windowsNative, type RegistryReader } from "./native"
import { dropFolderRule, ensureFolderRule } from "./odignore"

/**
 * Keeping a checkout's `.agent-duel` inside the checkout and out of OneDrive, on Windows.
 *
 * OneDrive syncs everything under its folder, and `.agent-duel` churns: worktrees renamed every
 * turn, ignored files deleted and copied again, git hosts rewritten. Synced, that churn fails git
 * with EBUSY and EPERM, sets folders ReadOnly, brings up the mass-delete prompt and uploads
 * gigabytes. Junctions, symlinks, attributes and the Cloud Files excluded pin all failed (OneDrive
 * follows a junction and uploads through it). OneDrive's own `odignore.txt` works: Agent Duel adds a
 * folder rule for `.agent-duel` to the account's file, restarts OneDrive once so it loads, and checks
 * on a real folder that it took before relying on it. Where it does not take, the checkout's state
 * moves to `%LOCALAPPDATA%` (`fallback.ts`).
 *
 * This module decides and records. Moving a checkout's existing state needs its chats released
 * first, which only the Arena service can do, so the service drives `migration.ts` itself.
 */
export type EnsureOutcome =
  /** Not in OneDrive, or not on Windows: nothing to do. */
  | { readonly kind: "outside" }
  | { readonly kind: "fallback" }
  | { readonly kind: "excluded" }
  /** OneDrive is not running, so nothing could be checked; asked again next time. */
  | { readonly kind: "unverified" }
  /** `.agent-duel` already syncs. The service moves it once the checkout is idle. */
  | { readonly kind: "needs-migration"; readonly account: string }

export type ProjectState = "excluded" | "fallback" | "syncing"

export type ProjectRecord = {
  readonly checkout: string
  readonly account: string
  readonly state: ProjectState
}

type AccountRecord = {
  /** When Agent Duel added the rule; absent when the rule was there already. */
  readonly addedAt?: string
  readonly createdFile?: boolean
  /** Whether OneDrive has read the file since the rule went in. */
  readonly loaded: boolean
}

type Persisted = {
  readonly version: 1
  readonly accounts: Record<string, AccountRecord>
  readonly projects: Record<string, ProjectRecord>
  readonly undo?: { readonly requestedAt: string; readonly completedAt?: string }
}

/** What the app shows: a one-time line while Agent Duel's rule is in place, with Undo. */
export type OneDriveStatus = {
  readonly rule: { readonly addedAt: string } | null
  readonly undo: "pending" | "done" | null
}

export type OneDriveDependencies = {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly files: () => Promise<(Win32Files & { readonly registry: RegistryReader }) | undefined>
  readonly control: ProcessControl
  /** The JSON file this module keeps its records in; none off Windows, where it never acts. */
  readonly stateFile: string | undefined
  readonly fallbackRoot: string | undefined
  readonly poll?: Poll
  readonly log?: (message: string, fields?: Record<string, unknown>) => void
  /** How long a new folder may take to show as excluded; longer right after a restart. */
  readonly exclusionTimeoutMs?: number
  readonly restartExclusionTimeoutMs?: number
}

const EMPTY: Persisted = { version: 1, accounts: {}, projects: {} }
/** A folder younger than this may simply not be marked yet. */
const FRESH_FOLDER_MS = 2 * 60_000

export class OneDriveLocalState {
  readonly #deps: OneDriveDependencies
  readonly #settled = new Map<string, EnsureOutcome>()
  readonly #pending = new Map<string, Promise<EnsureOutcome>>()
  readonly #rules = new Map<string, Promise<boolean>>()
  #writes: Promise<unknown> = Promise.resolve()

  constructor(deps: OneDriveDependencies) {
    this.#deps = deps
  }

  /**
   * Settle where a checkout's state lives before Arena puts anything there. Remembered once settled,
   * so after the first call per checkout it costs nothing. Never rejects: a checkout that keeps
   * syncing still battles, as it did before.
   */
  ensure(checkout: string): Promise<EnsureOutcome> {
    const identity = checkoutIdentity(checkout)
    const settled = this.#settled.get(identity)
    if (settled) return Promise.resolve(settled)
    const pending = this.#pending.get(identity)
    if (pending) return pending
    const work = this.#ensure(checkout)
      .catch((error: unknown): EnsureOutcome => {
        this.#log("OneDrive exclusion check failed", { checkout, error: String(error) })
        return { kind: "unverified" }
      })
      .then((outcome) => {
        if (outcome.kind === "outside" || outcome.kind === "fallback" || outcome.kind === "excluded") {
          this.#settled.set(identity, outcome)
        }
        return outcome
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
    const files = await this.#deps.files()
    if (!files || !this.#deps.fallbackRoot) return { kind: "outside" }
    const account = accountFor(
      readAccounts({ registry: files.registry, env: this.#deps.env }),
      checkoutIdentity(checkout),
    )
    if (!account) return { kind: "outside" }
    const state = path.join(checkout, LOCAL_STATE_DIRNAME)
    const persisted = await this.#read()
    if (persisted.undo) {
      // The user took the rule back: what is new goes to the fallback, and an existing folder,
      // which syncs again, is the service's to move.
      if (await exists(state)) return { kind: "needs-migration", account: account.key }
      await enableFallback(checkout, this.#deps.fallbackRoot)
      await this.#recordProject(checkout, account.key, "fallback")
      return { kind: "fallback" }
    }
    const restarted = await this.#ensureRule(account)
    if (!(await isClientRunning(this.#deps.control))) return { kind: "unverified" }
    const timeoutMs = restarted
      ? (this.#deps.restartExclusionTimeoutMs ?? 90_000)
      : (this.#deps.exclusionTimeoutMs ?? 15_000)
    const found = await stat(state).catch(() => undefined)
    if (!found) {
      await mkdir(state)
      if (await waitForExclusion(state, files.attributes, { timeoutMs, poll: this.#deps.poll })) {
        await this.#recordProject(checkout, account.key, "excluded")
        return { kind: "excluded" }
      }
      this.#log("OneDrive did not exclude a new .agent-duel; using the fallback", { checkout })
      await rmdir(state).catch(() => undefined)
      await enableFallback(checkout, this.#deps.fallbackRoot)
      await this.#recordProject(checkout, account.key, "fallback")
      return { kind: "fallback" }
    }
    const fresh = Date.now() - found.birthtimeMs < FRESH_FOLDER_MS
    const excluded = fresh
      ? await waitForExclusion(state, files.attributes, { timeoutMs, poll: this.#deps.poll })
      : isExcludedAttributes(files.attributes(state))
    if (excluded) {
      await this.#recordProject(checkout, account.key, "excluded")
      return { kind: "excluded" }
    }
    await this.#recordProject(checkout, account.key, "syncing")
    return { kind: "needs-migration", account: account.key }
  }

  /**
   * Put the rule in the account's file and have OneDrive read it, once per account per process.
   * True when OneDrive was restarted just now, so a folder may take longer to be marked.
   */
  #ensureRule(account: OneDriveAccount): Promise<boolean> {
    const existing = this.#rules.get(account.key)
    if (existing) return existing.then(() => false)
    const work = (async () => {
      const persisted = await this.#read()
      const record = persisted.accounts[account.key]
      const added = await ensureFolderRule(account.settings, LOCAL_STATE_DIRNAME)
      if (added.added) {
        this.#log("Added the .agent-duel folder rule to OneDrive", { account: account.key })
        await this.#update((current) => ({
          ...current,
          accounts: {
            ...current.accounts,
            [account.key]: {
              // Re-added after the file was rewritten: the notice keeps its first date.
              addedAt: current.accounts[account.key]?.addedAt ?? new Date().toISOString(),
              createdFile: current.accounts[account.key]?.createdFile ?? added.createdFile,
              loaded: false,
            },
          },
        }))
      } else if (!record) {
        // Someone else's rule: nothing to announce or undo, and OneDrive has read it already.
        await this.#update((current) => ({
          ...current,
          accounts: { ...current.accounts, [account.key]: { loaded: true } },
        }))
        return false
      }
      if (!added.added && record?.loaded) return false
      const outcome = await restartClient({ env: this.#deps.env, control: this.#deps.control })
      this.#log("Restarted OneDrive to load the folder rule", { account: account.key, outcome })
      if (outcome.kind === "failed") return false
      await this.#update((current) => ({
        ...current,
        accounts: {
          ...current.accounts,
          [account.key]: { ...current.accounts[account.key], loaded: true },
        },
      }))
      return outcome.kind === "restarted"
    })()
    // A failed attempt is tried again by the next caller.
    this.#rules.set(account.key, work)
    work.catch(() => this.#rules.delete(account.key))
    return work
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

  async status(): Promise<OneDriveStatus> {
    const persisted = await this.#read()
    const added = Object.values(persisted.accounts)
      .map((account) => account.addedAt)
      .filter((value): value is string => Boolean(value))
      .sort()[0]
    const undo = persisted.undo ? (persisted.undo.completedAt ? "done" : "pending") : null
    return { rule: added && !persisted.undo ? { addedAt: added } : null, undo }
  }

  /** Record that the user took the rule back. From here on nothing adds it again. */
  async requestUndo() {
    await this.#update((current) =>
      current.undo ? current : { ...current, undo: { requestedAt: new Date().toISOString() } },
    )
    this.#settled.clear()
  }

  async undoRequested() {
    return (await this.#read()).undo !== undefined
  }

  /**
   * Take Agent Duel's rule out of every account it added it to and restart OneDrive so it stops
   * excluding. Only once nothing Agent Duel can rebuild is left in an excluded folder: OneDrive
   * uploads everything it had excluded as soon as the rule is gone.
   */
  async finishUndo() {
    const persisted = await this.#read()
    if (persisted.undo?.completedAt) return
    const files = await this.#deps.files()
    const accounts = files ? readAccounts({ registry: files.registry, env: this.#deps.env }) : []
    let restart = false
    for (const [key, record] of Object.entries(persisted.accounts)) {
      if (!record.addedAt) continue
      const account = accounts.find((candidate) => candidate.key === key)
      if (!account) continue
      const dropped = await dropFolderRule(account.settings, LOCAL_STATE_DIRNAME, record.createdFile ?? false)
      if (dropped.removed) restart = true
    }
    if (restart) {
      const outcome = await restartClient({ env: this.#deps.env, control: this.#deps.control })
      this.#log("Restarted OneDrive after removing the folder rule", { outcome })
    }
    await this.#update((current) => ({
      ...current,
      undo: {
        requestedAt: current.undo?.requestedAt ?? new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
    }))
  }

  async #read(): Promise<Persisted> {
    if (!this.#deps.stateFile) return EMPTY
    const text = await readFile(this.#deps.stateFile, "utf8").catch(() => undefined)
    if (!text) return EMPTY
    try {
      const parsed = JSON.parse(text) as Partial<Persisted>
      return {
        version: 1,
        accounts: parsed.accounts ?? {},
        projects: parsed.projects ?? {},
        ...(parsed.undo ? { undo: parsed.undo } : {}),
      }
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

/** The module wired to this PC: the Win32 bindings, `tasklist`, and `%LOCALAPPDATA%\agent-duel`. */
export function systemOneDriveLocalState(log?: OneDriveDependencies["log"]) {
  const root = fallbackRoot()
  return new OneDriveLocalState({
    env: process.env,
    files: windowsNative,
    control: systemProcessControl(process.env),
    stateFile: root && process.platform === "win32" ? path.join(path.dirname(root), "onedrive.json") : undefined,
    fallbackRoot: root,
    log,
  })
}
