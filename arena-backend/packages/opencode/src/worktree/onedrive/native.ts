/**
 * The few Win32 calls the OneDrive handling needs, through `bun:ffi`: file attributes and the
 * Cloud Files sync root and placeholder state. Each is one syscall where a PowerShell child would
 * take half a second.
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

type Native = {
  readonly attributes: (path: string) => number | undefined
  readonly setAttributes: (path: string, attributes: number) => boolean
  readonly placeholder: (path: string) => PlaceholderState | undefined
  /** Undefined only when this Windows has no Cloud Files API. */
  readonly syncRoot: (path: string) => SyncRootState | undefined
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
