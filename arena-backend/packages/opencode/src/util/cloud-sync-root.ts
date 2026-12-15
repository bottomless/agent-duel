import { realpath } from "fs/promises"

/**
 * Whether Windows syncs a folder through a cloud sync client, and that client's name.
 *
 * Every OneDrive account and SharePoint library registers its folder as a Cloud Files sync root, and
 * so does any other sync client built on that API. Arena's `.agent-duel` churns: slots renamed every
 * turn, ignored files deleted and copied again, git hosts rewritten. Synced, that churn failed git
 * with EBUSY and EPERM, made saves take minutes and brought up OneDrive's mass-delete prompt. The app
 * tells the user to move such a project; nothing here changes where Arena keeps its state.
 *
 * `CfGetSyncRootInfoByPath` answers through `bun:ffi` in one call, where a PowerShell child would
 * take half a second.
 */
export type CloudSyncRoot =
  /** `provider` is what the client registered: `OneDrive - Personal`, `OneDrive - <organization>`. */
  | { readonly kind: "synced"; readonly provider: string }
  | { readonly kind: "not-synced" }
  /** Windows could not say. The caller treats it as not synced. */
  | { readonly kind: "unknown"; readonly reason: string }

const CF_SYNC_ROOT_INFO_PROVIDER = 2
/** `HRESULT_FROM_WIN32(ERROR_CLOUD_FILE_NOT_UNDER_SYNC_ROOT)`. */
const HRESULT_NOT_UNDER_SYNC_ROOT = 0x80070186
/** `HRESULT_FROM_WIN32(ERROR_INVALID_FUNCTION)`: a volume with no Cloud Files filter, such as FAT. */
const HRESULT_INVALID_FUNCTION = 0x80070001
/** `CF_SYNC_ROOT_PROVIDER_INFO`: a status, then the name and the version, 256 UTF-16 units each. */
const PROVIDER_NAME_OFFSET = 4
const PROVIDER_NAME_UNITS = 256

type SyncRootInfo = (path: string) => CloudSyncRoot

let loaded: Promise<SyncRootInfo | string> | undefined

/** The bound call, or why it could not be bound. */
async function load(): Promise<SyncRootInfo | string> {
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi")
    const cldapi = dlopen("cldapi.dll", {
      CfGetSyncRootInfoByPath: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
    })
    return (path) => {
      const info = new Uint8Array(PROVIDER_NAME_OFFSET + PROVIDER_NAME_UNITS * 4)
      const returned = new Uint32Array(1)
      const result =
        cldapi.symbols.CfGetSyncRootInfoByPath(
          Buffer.from(`${path}\0`, "utf16le"),
          CF_SYNC_ROOT_INFO_PROVIDER,
          ptr(info),
          info.length,
          ptr(returned),
        ) >>> 0
      if (result === 0) return { kind: "synced", provider: providerName(info) }
      if (result === HRESULT_NOT_UNDER_SYNC_ROOT || result === HRESULT_INVALID_FUNCTION) return { kind: "not-synced" }
      return { kind: "unknown", reason: `CfGetSyncRootInfoByPath returned 0x${result.toString(16)}` }
    }
  } catch (error) {
    // Windows 10 before 1709 has no Cloud Files API.
    return `cldapi.dll could not be loaded: ${error}`
  }
}

function providerName(info: Uint8Array) {
  return Buffer.from(info.buffer, info.byteOffset + PROVIDER_NAME_OFFSET, PROVIDER_NAME_UNITS * 2)
    .toString("utf16le")
    .replace(/\0[\s\S]*$/, "")
    .trim()
}

/**
 * Where Windows places `path`. Always `not-synced` off Windows: macOS sync clients are kept out of
 * `.agent-duel` by `file-provider-ignore.ts` instead. Never rejects.
 */
export async function cloudSyncRoot(path: string): Promise<CloudSyncRoot> {
  if (process.platform !== "win32") return { kind: "not-synced" }
  // The real path: a junction or a subst drive can lead into a sync root.
  const real = await realpath(path).catch((error: unknown) => error)
  if (typeof real !== "string") return { kind: "unknown", reason: `the folder could not be resolved: ${real}` }
  loaded ??= load()
  const info = await loaded
  if (typeof info === "string") return { kind: "unknown", reason: info }
  try {
    return info(real)
  } catch (error) {
    return { kind: "unknown", reason: String(error) }
  }
}
