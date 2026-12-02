import { existsSync } from "fs"
import path from "path"
import type { RegistryReader } from "./native"

/**
 * A signed-in OneDrive account on this PC: the folders it syncs and the settings folder its
 * `odignore.txt` lives in. The account key (`Personal`, `Business1`, ...) names both the registry
 * key under `HKCU\Software\Microsoft\OneDrive\Accounts` and the settings folder under
 * `%LOCALAPPDATA%\Microsoft\OneDrive\settings`.
 */
export type OneDriveAccount = {
  readonly key: string
  readonly roots: readonly string[]
  readonly settings: string
}

export const ACCOUNTS_KEY = "Software\\Microsoft\\OneDrive\\Accounts"

export type AccountSources = {
  readonly registry?: RegistryReader
  readonly env: Readonly<Record<string, string | undefined>>
  readonly exists?: (path: string) => boolean
}

/**
 * Every account with a settings folder, read from the registry, else from the environment.
 *
 * An account key can outlive its sign-in: a PC that once started business setup keeps a
 * `Business1` key naming the same folder as `Personal`, with no settings folder. Only a key whose
 * settings folder exists counts, so the rule goes where OneDrive reads it.
 *
 * Besides `UserFolder`, an account syncs the folders in `ScopeIdToMountPointPathCache` and, for a
 * work account, the SharePoint libraries named under `Tenants\<name>`.
 */
export function readAccounts(sources: AccountSources): OneDriveAccount[] {
  const localAppData = sources.env.LOCALAPPDATA
  if (!localAppData) return []
  const exists = sources.exists ?? existsSync
  const settingsOf = (key: string) => path.join(localAppData, "Microsoft", "OneDrive", "settings", key)
  const accounts = new Map<string, string[]>()
  const registry = sources.registry
  if (registry) {
    for (const key of registry.subkeys(ACCOUNTS_KEY)) {
      const base = `${ACCOUNTS_KEY}\\${key}`
      const folder = registry.values(base).get("UserFolder")
      if (!folder) continue
      const roots = [folder, ...registry.values(`${base}\\ScopeIdToMountPointPathCache`).values()]
      for (const tenant of registry.subkeys(`${base}\\Tenants`)) {
        roots.push(...registry.values(`${base}\\Tenants\\${tenant}`).keys())
      }
      accounts.set(key, roots)
    }
  }
  if (accounts.size === 0) {
    const consumer = sources.env.OneDriveConsumer
    const commercial = sources.env.OneDriveCommercial
    if (consumer) accounts.set("Personal", [consumer])
    if (commercial) accounts.set("Business1", [commercial])
    // `OneDrive` names whichever account signed in first.
    const either = sources.env.OneDrive
    if (either && !consumer && !commercial) {
      accounts.set(exists(settingsOf("Personal")) ? "Personal" : "Business1", [either])
    }
  }
  return [...accounts]
    .map(([key, roots]) => ({
      key,
      roots: [...new Set(roots.filter((root) => path.win32.isAbsolute(root)).map(normalize))],
      settings: settingsOf(key),
    }))
    .filter((account) => account.roots.length > 0 && exists(account.settings))
}

function normalize(folder: string) {
  return path.win32.resolve(folder)
}

/** A path folded for comparison: Windows paths are case-insensitive and take either separator. */
export function foldPath(value: string) {
  return path.win32
    .resolve(value)
    .replace(/[\\/]+$/, "")
    .toLowerCase()
}

/** Whether `child` is `parent` or inside it, on Windows path rules. */
export function isWithin(parent: string, child: string) {
  const outer = foldPath(parent)
  const inner = foldPath(child)
  return inner === outer || inner.startsWith(`${outer}\\`)
}

/** The account whose sync root holds `directory`, by the longest matching root. */
export function accountFor(accounts: readonly OneDriveAccount[], directory: string) {
  let best: { account: OneDriveAccount; length: number } | undefined
  for (const account of accounts) {
    for (const root of account.roots) {
      if (!isWithin(root, directory)) continue
      if (!best || root.length > best.length) best = { account, length: root.length }
    }
  }
  return best?.account
}
