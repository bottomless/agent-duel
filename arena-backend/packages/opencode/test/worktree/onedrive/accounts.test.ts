import { describe, expect, test } from "bun:test"
import { ACCOUNTS_KEY, accountFor, isWithin, readAccounts } from "@/worktree/onedrive/accounts"
import type { RegistryReader } from "@/worktree/onedrive/native"

const LOCAL = "C:\\Users\\dev\\AppData\\Local"
const SETTINGS = `${LOCAL}\\Microsoft\\OneDrive\\settings`

/** A registry made of `path → values`, with subkeys derived from the paths. */
function registry(tree: Record<string, Record<string, string>>): RegistryReader {
  const fold = (key: string) => key.toLowerCase()
  return {
    subkeys: (parent) => {
      const prefix = `${fold(parent)}\\`
      const names = Object.keys(tree)
        .filter((key) => fold(key).startsWith(prefix))
        .map((key) => key.slice(prefix.length).split("\\")[0]!)
      return [...new Set(names)]
    },
    values: (key) => new Map(Object.entries(tree[key] ?? {})),
  }
}

const settingsExist =
  (...keys: string[]) =>
  (target: string) =>
    keys.some((key) => target === `${SETTINGS}\\${key}`)

describe("OneDrive accounts", () => {
  test("reads each signed-in account's folders from the registry", () => {
    const accounts = readAccounts({
      env: { LOCALAPPDATA: LOCAL },
      exists: settingsExist("Personal", "Business1"),
      registry: registry({
        [`${ACCOUNTS_KEY}\\Personal`]: { UserFolder: "C:\\Users\\dev\\OneDrive" },
        [`${ACCOUNTS_KEY}\\Personal\\ScopeIdToMountPointPathCache`]: { abc: "D:\\Shared\\Team" },
        [`${ACCOUNTS_KEY}\\Business1`]: { UserFolder: "C:\\Users\\dev\\OneDrive - Contoso" },
        [`${ACCOUNTS_KEY}\\Business1\\Tenants\\Contoso`]: { "C:\\Users\\dev\\Contoso\\Docs": "" },
      }),
    })
    expect(accounts).toEqual([
      {
        key: "Personal",
        roots: ["C:\\Users\\dev\\OneDrive", "D:\\Shared\\Team"],
        settings: `${SETTINGS}\\Personal`,
      },
      {
        key: "Business1",
        roots: ["C:\\Users\\dev\\OneDrive - Contoso", "C:\\Users\\dev\\Contoso\\Docs"],
        settings: `${SETTINGS}\\Business1`,
      },
    ])
  })

  test("skips a leftover account key with no settings folder", () => {
    const accounts = readAccounts({
      env: { LOCALAPPDATA: LOCAL },
      exists: settingsExist("Personal"),
      registry: registry({
        [`${ACCOUNTS_KEY}\\Personal`]: { UserFolder: "C:\\Users\\dev\\OneDrive" },
        [`${ACCOUNTS_KEY}\\Business1`]: { UserFolder: "C:\\Users\\dev\\OneDrive", OneDriveDeviceId: "x" },
      }),
    })
    expect(accounts.map((account) => account.key)).toEqual(["Personal"])
  })

  test("falls back to the environment when the registry names no account", () => {
    const accounts = readAccounts({
      env: { LOCALAPPDATA: LOCAL, OneDrive: "C:\\Users\\dev\\OneDrive" },
      exists: settingsExist("Personal"),
      registry: registry({}),
    })
    expect(accounts).toEqual([
      { key: "Personal", roots: ["C:\\Users\\dev\\OneDrive"], settings: `${SETTINGS}\\Personal` },
    ])
    expect(
      readAccounts({
        env: { LOCALAPPDATA: LOCAL, OneDriveCommercial: "C:\\Users\\dev\\OneDrive - Contoso" },
        exists: settingsExist("Business1"),
      }).map((account) => account.key),
    ).toEqual(["Business1"])
  })

  test("picks the account with the longest root holding the folder", () => {
    const personal = { key: "Personal", roots: ["C:\\Users\\dev\\OneDrive"], settings: "" }
    const team = { key: "Business1", roots: ["C:\\Users\\dev\\OneDrive\\Team"], settings: "" }
    expect(accountFor([personal, team], "c:/users/dev/onedrive/team/app")?.key).toBe("Business1")
    expect(accountFor([personal, team], "C:\\Users\\dev\\OneDrive\\app")?.key).toBe("Personal")
    expect(accountFor([personal, team], "C:\\Users\\dev\\OneDrive - Contoso\\app")).toBeUndefined()
  })

  test("compares Windows paths without case and with either separator", () => {
    expect(isWithin("C:\\Users\\dev\\OneDrive", "c:/USERS/dev/onedrive/")).toBe(true)
    expect(isWithin("C:\\Users\\dev\\OneDrive", "C:\\Users\\dev\\OneDriveBackup")).toBe(false)
  })
})
