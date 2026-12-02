/**
 * The few Win32 calls the OneDrive exclusion needs, through `bun:ffi`: file attributes, the
 * Cloud Files placeholder state, and the current user's registry. Each is one syscall where a
 * PowerShell child would take half a second, and the registry is read as UTF-16, so a user folder
 * with non-ASCII letters (`C:\Users\Ünal\OneDrive`) survives, which `reg query` piped through the
 * OEM code page does not.
 *
 * Loaded on first use and only on Windows; every function answers `undefined` elsewhere or when a
 * library does not load.
 */

/** `FILE_ATTRIBUTE_READONLY`: OneDrive sets it on every folder it tracks. */
export const FILE_ATTRIBUTE_READONLY = 0x1
/** `FILE_ATTRIBUTE_PINNED`: always keep this item local. */
export const FILE_ATTRIBUTE_PINNED = 0x80000
/** `FILE_ATTRIBUTE_UNPINNED`: never keep this item local. */
export const FILE_ATTRIBUTE_UNPINNED = 0x100000

const INVALID_FILE_ATTRIBUTES = 0xffffffff
const FILE_READ_ATTRIBUTES = 0x80
const FILE_SHARE_ALL = 0x7
const OPEN_EXISTING = 3
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const CF_PLACEHOLDER_INFO_BASIC = 0
/** `HRESULT_FROM_WIN32(ERROR_MORE_DATA)`: the basic fields are filled, the file identity is not. */
const HRESULT_MORE_DATA = 0x800700ea
/** `HKEY_CURRENT_USER`, sign-extended the way a 64-bit `HKEY` carries it. */
const HKEY_CURRENT_USER = -2147483647n
const KEY_READ = 0x20019
const ERROR_SUCCESS = 0
const ERROR_MORE_DATA = 234
const REG_SZ = 1
const REG_EXPAND_SZ = 2

type Native = {
  readonly attributes: (path: string) => number | undefined
  readonly setAttributes: (path: string, attributes: number) => boolean
  readonly placeholder: (path: string) => PlaceholderState | undefined
  readonly registry: RegistryReader
}

/** What `CfGetPlaceholderInfo` says about an item a sync root tracks. */
export type PlaceholderState = {
  /** `CF_PIN_STATE`: 0 unspecified, 1 pinned, 2 unpinned, 3 excluded, 4 inherit. */
  readonly pinState: number
  /** `CF_IN_SYNC_STATE`: 1 when the provider has processed the item's last change. */
  readonly inSync: number
}

export type RegistryReader = {
  /** Subkey names of `HKCU\<path>`; empty when the key is missing. */
  readonly subkeys: (path: string) => string[]
  /** String values of `HKCU\<path>` by name; empty when the key is missing. */
  readonly values: (path: string) => Map<string, string>
}

const wide = (value: string) => Buffer.from(`${value}\0`, "utf16le")
const narrow = (buffer: Uint8Array, units: number) =>
  Buffer.from(buffer.buffer, buffer.byteOffset, units * 2).toString("utf16le")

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
    const cldapi = (() => {
      try {
        return dlopen("cldapi.dll", {
          CfGetPlaceholderInfo: {
            args: [FFIType.i64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
            returns: FFIType.i32,
          },
        })
      } catch {
        // Windows 10 before 1709 has no Cloud Files API, and no OneDrive that reads odignore.txt.
        return undefined
      }
    })()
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

    const open = (path: string) => {
      const out = new BigInt64Array(1)
      const status = advapi32.symbols.RegOpenKeyExW(HKEY_CURRENT_USER, wide(path), 0, KEY_READ, ptr(out))
      return status === ERROR_SUCCESS ? out[0]! : undefined
    }
    const withKey = <T>(path: string, empty: T, read: (key: bigint) => T): T => {
      const key = open(path)
      if (key === undefined) return empty
      try {
        return read(key)
      } finally {
        advapi32.symbols.RegCloseKey(key)
      }
    }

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
      registry: {
        subkeys: (path) =>
          withKey(path, [] as string[], (key) => {
            const names: string[] = []
            for (let index = 0; ; index++) {
              const name = new Uint8Array(512)
              const length = new Uint32Array([name.length / 2])
              const status = advapi32.symbols.RegEnumKeyExW(key, index, ptr(name), ptr(length), null, null, null, null)
              if (status !== ERROR_SUCCESS) break
              names.push(narrow(name, length[0]!))
            }
            return names
          }),
        values: (path) =>
          withKey(path, new Map<string, string>(), (key) => {
            const values = new Map<string, string>()
            for (let index = 0; ; index++) {
              let name = new Uint8Array(1024)
              let data = new Uint8Array(4096)
              const nameLength = new Uint32Array([name.length / 2])
              const type = new Uint32Array(1)
              const dataLength = new Uint32Array([data.length])
              let status = advapi32.symbols.RegEnumValueW(
                key,
                index,
                ptr(name),
                ptr(nameLength),
                null,
                ptr(type),
                ptr(data),
                ptr(dataLength),
              )
              if (status === ERROR_MORE_DATA) {
                // A value name may be a long path (`Tenants` keys name folders), or the data large.
                name = new Uint8Array(32768 * 2)
                data = new Uint8Array(Math.max(dataLength[0]!, 4096) + 2)
                nameLength[0] = name.length / 2
                dataLength[0] = data.length
                status = advapi32.symbols.RegEnumValueW(
                  key,
                  index,
                  ptr(name),
                  ptr(nameLength),
                  null,
                  ptr(type),
                  ptr(data),
                  ptr(dataLength),
                )
              }
              if (status !== ERROR_SUCCESS) break
              if (type[0] !== REG_SZ && type[0] !== REG_EXPAND_SZ) continue
              const text = narrow(data, Math.floor(dataLength[0]! / 2)).replace(/\0+$/, "")
              values.set(narrow(name, nameLength[0]!), text)
            }
            return values
          }),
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
