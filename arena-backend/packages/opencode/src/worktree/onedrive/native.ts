/**
 * The few Win32 calls the OneDrive handling needs, through `bun:ffi`: file attributes, the Cloud
 * Files sync root and placeholder state, and the sync roots registered for Explorer. Each is a
 * syscall or a few where a PowerShell child would take half a second.
 *
 * Loaded on first use and only on Windows; every function answers `undefined` elsewhere or when a
 * library does not load.
 */

const INVALID_FILE_ATTRIBUTES = 0xffffffff
const FILE_READ_ATTRIBUTES = 0x80
const FILE_SHARE_ALL = 0x7
const OPEN_EXISTING = 3
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const CF_PLACEHOLDER_INFO_BASIC = 0
const CF_SYNC_ROOT_INFO_PROVIDER = 2
/** `HRESULT_FROM_WIN32(ERROR_MORE_DATA)`: the basic fields are filled, the file identity is not. */
const HRESULT_MORE_DATA = 0x800700ea
/** `HRESULT_FROM_WIN32(ERROR_CLOUD_FILE_NOT_UNDER_SYNC_ROOT)`. */
const HRESULT_NOT_UNDER_SYNC_ROOT = 0x80070186
/** `HRESULT_FROM_WIN32(ERROR_INVALID_FUNCTION)`: a volume with no Cloud Files filter, such as FAT. */
const HRESULT_INVALID_FUNCTION = 0x80070001
/** `CF_SYNC_ROOT_PROVIDER_INFO`: a status, then the name and the version, 256 UTF-16 units each. */
const PROVIDER_NAME_OFFSET = 4
const PROVIDER_NAME_UNITS = 256
/** `HKEY_LOCAL_MACHINE`, `(HKEY)(LONG)0x80000002` sign-extended to a 64-bit handle. */
const HKEY_LOCAL_MACHINE = -2147483646n
const KEY_READ = 0x20019
const ERROR_FILE_NOT_FOUND = 2
const ERROR_NO_MORE_ITEMS = 259
const REG_SZ = 1
const REG_EXPAND_SZ = 2
/** Where Explorer keeps every registered sync root: `<id>\UserSyncRoots` holds a path per user SID. */
const SYNC_ROOT_MANAGER = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager"
/** The longest key name and value name the registry allows, with the terminating null. */
const KEY_NAME_UNITS = 256
const VALUE_NAME_UNITS = 16_384
/** The longest path a value holds: 32,767 UTF-16 units and the null. */
const PATH_BYTES = 65_536

type Native = {
  readonly attributes: (path: string) => number | undefined
  readonly setAttributes: (path: string, attributes: number) => boolean
  readonly placeholder: (path: string) => PlaceholderState | undefined
  /** Undefined only when this Windows has no Cloud Files API. */
  readonly syncRoot: (path: string) => SyncRootState | undefined
  /** Undefined when the registry cannot be read; empty when nothing was ever registered. */
  readonly registeredSyncRoots: () => RegisteredSyncRoot[] | undefined
}

/** What `CfGetPlaceholderInfo` says about an item a sync root tracks. */
export type PlaceholderState = {
  /** `CF_PIN_STATE`: 0 unspecified, 1 pinned, 2 unpinned, 3 excluded, 4 inherit. */
  readonly pinState: number
  /** `CF_IN_SYNC_STATE`: 1 when the provider has processed the item's last change. */
  readonly inSync: number
}

/**
 * What `CfGetSyncRootInfoByPath` says about a path. A sync client built on the Cloud Files API
 * registers its folder as a sync root; OneDrive names itself `OneDrive - Personal` or
 * `OneDrive - <organization>`. Any other failure is `unknown`, such as a path that does not exist.
 */
export type SyncRootState =
  | { readonly kind: "synced"; readonly provider: string }
  | { readonly kind: "not-synced" }
  | { readonly kind: "unknown"; readonly hresult: number }

/**
 * A sync root as `StorageProviderSyncRootManager.Register` records it for Explorer, for any user of
 * this PC. `provider` is the start of its id: `OneDrive` for `OneDrive!<SID>!Personal|<n>`.
 */
export type RegisteredSyncRoot = {
  readonly path: string
  readonly provider: string
}

const wide = (value: string) => Buffer.from(`${value}\0`, "utf16le")
const narrow = (buffer: Uint8Array, offset: number, units: number) =>
  Buffer.from(buffer.buffer, buffer.byteOffset + offset, units * 2)
    .toString("utf16le")
    .replace(/\0[\s\S]*$/, "")

let loaded: Promise<Native | undefined> | undefined

async function load(): Promise<Native | undefined> {
  if (process.platform !== "win32") return undefined
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi")
    const kernel32 = dlopen("kernel32.dll", {
      GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
      SetFileAttributesW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      CreateFileW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
        returns: FFIType.i64,
      },
      CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
    })
    const advapi32 = dlopen("advapi32.dll", {
      RegOpenKeyExW: { args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      RegEnumKeyExW: {
        args: [FFIType.i64, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      RegEnumValueW: {
        args: [FFIType.i64, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      RegCloseKey: { args: [FFIType.i64], returns: FFIType.i32 },
    })
    /** The opened key, or the status opening it failed with. */
    const openKey = (parent: bigint, name: string) => {
      const handle = new BigInt64Array(1)
      const status = advapi32.symbols.RegOpenKeyExW(parent, wide(name), 0, KEY_READ, ptr(handle))
      return status === 0 ? { handle: handle[0]! } : { status }
    }
    /** A key's subkey names, or undefined when not all of them can be read. */
    const subkeys = (key: bigint) => {
      const names: string[] = []
      const name = new Uint16Array(KEY_NAME_UNITS)
      const length = new Uint32Array(1)
      for (let index = 0; ; index++) {
        length[0] = KEY_NAME_UNITS
        const status = advapi32.symbols.RegEnumKeyExW(key, index, ptr(name), ptr(length), null, null, null, null)
        if (status === ERROR_NO_MORE_ITEMS) return names
        if (status !== 0) return undefined
        names.push(Buffer.from(name.buffer, 0, length[0]! * 2).toString("utf16le"))
      }
    }
    /** A key's string values, or undefined when not all of them can be read. */
    const strings = (key: bigint) => {
      const values: string[] = []
      const name = new Uint16Array(VALUE_NAME_UNITS)
      const nameLength = new Uint32Array(1)
      const type = new Uint32Array(1)
      const data = new Uint8Array(PATH_BYTES)
      const dataLength = new Uint32Array(1)
      for (let index = 0; ; index++) {
        nameLength[0] = VALUE_NAME_UNITS
        dataLength[0] = PATH_BYTES
        const status = advapi32.symbols.RegEnumValueW(
          key,
          index,
          ptr(name),
          ptr(nameLength),
          null,
          ptr(type),
          ptr(data),
          ptr(dataLength),
        )
        if (status === ERROR_NO_MORE_ITEMS) return values
        if (status !== 0) return undefined
        if (type[0] !== REG_SZ && type[0] !== REG_EXPAND_SZ) continue
        const value = narrow(data, 0, Math.floor(dataLength[0]! / 2))
        values.push(
          type[0] === REG_EXPAND_SZ
            ? value.replace(/%([^%]+)%/g, (whole, variable: string) => process.env[variable] ?? whole)
            : value,
        )
      }
    }
    const cldapi = (() => {
      try {
        return dlopen("cldapi.dll", {
          CfGetPlaceholderInfo: {
            args: [FFIType.i64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
            returns: FFIType.i32,
          },
          CfGetSyncRootInfoByPath: {
            args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
            returns: FFIType.i32,
          },
        })
      } catch {
        // Windows 10 before 1709 has no Cloud Files API.
        return undefined
      }
    })()

    return {
      attributes: (path) => {
        const value = kernel32.symbols.GetFileAttributesW(wide(path))
        return value === INVALID_FILE_ATTRIBUTES ? undefined : value
      },
      setAttributes: (path, attributes) => kernel32.symbols.SetFileAttributesW(wide(path), attributes) !== 0,
      placeholder: (path) => {
        if (!cldapi) return undefined
        const handle = BigInt(
          kernel32.symbols.CreateFileW(
            wide(path),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_ALL,
            null,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            null,
          ),
        )
        if (handle === -1n || handle === 0n) return undefined
        try {
          const info = new Uint8Array(64)
          const returned = new Uint32Array(1)
          const result =
            cldapi.symbols.CfGetPlaceholderInfo(
              handle,
              CF_PLACEHOLDER_INFO_BASIC,
              ptr(info),
              info.length,
              ptr(returned),
            ) >>> 0
          if (result !== 0 && result !== HRESULT_MORE_DATA) return undefined
          const view = new DataView(info.buffer)
          return { pinState: view.getInt32(0, true), inSync: view.getInt32(4, true) }
        } finally {
          kernel32.symbols.CloseHandle(handle)
        }
      },
      syncRoot: (path) => {
        if (!cldapi) return undefined
        const info = new Uint8Array(PROVIDER_NAME_OFFSET + PROVIDER_NAME_UNITS * 4)
        const returned = new Uint32Array(1)
        const result =
          cldapi.symbols.CfGetSyncRootInfoByPath(
            wide(path),
            CF_SYNC_ROOT_INFO_PROVIDER,
            ptr(info),
            info.length,
            ptr(returned),
          ) >>> 0
        if (result === 0) return { kind: "synced", provider: narrow(info, PROVIDER_NAME_OFFSET, PROVIDER_NAME_UNITS) }
        if (result === HRESULT_NOT_UNDER_SYNC_ROOT || result === HRESULT_INVALID_FUNCTION) return { kind: "not-synced" }
        return { kind: "unknown", hresult: result }
      },
      registeredSyncRoots: () => {
        const manager = openKey(HKEY_LOCAL_MACHINE, SYNC_ROOT_MANAGER)
        if ("status" in manager) return manager.status === ERROR_FILE_NOT_FOUND ? [] : undefined
        try {
          const ids = subkeys(manager.handle)
          if (!ids) return undefined
          const roots: RegisteredSyncRoot[] = []
          for (const id of ids) {
            const users = openKey(manager.handle, `${id}\\UserSyncRoots`)
            if ("status" in users) {
              if (users.status === ERROR_FILE_NOT_FOUND) continue
              return undefined
            }
            try {
              const paths = strings(users.handle)
              if (!paths) return undefined
              const provider = id.split("!")[0] ?? id
              roots.push(...paths.filter(Boolean).map((path) => ({ path, provider })))
            } finally {
              advapi32.symbols.RegCloseKey(users.handle)
            }
          }
          return roots
        } finally {
          advapi32.symbols.RegCloseKey(manager.handle)
        }
      },
    }
  } catch {
    return undefined
  }
}

/** The Win32 bindings, or undefined off Windows or when they cannot load. */
export function windowsNative() {
  loaded ??= load()
  return loaded
}
