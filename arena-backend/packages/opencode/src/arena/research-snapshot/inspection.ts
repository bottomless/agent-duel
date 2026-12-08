import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import path from "node:path"
import type { ScannedEntry } from "./inputs-archive"

export interface InspectionQuery {
  op: "list" | "read"
  path: string
}
export interface Observation extends InspectionQuery {
  result: string
}

interface FrozenTree {
  list(directory: string): Promise<readonly { name: string; kind: string }[] | undefined>
  text(relative: string): Promise<{ size: number; oid: string; bytes?: Buffer } | undefined>
}

export function frozenInspection(input: {
  tree: FrozenTree
  staged: readonly ScannedEntry[]
  stagedBase: string
  denied: (relative: string) => string | undefined
}) {
  const entries = new Map(input.staged.map((e) => [e.path, e]))
  const unavailable = { result: "unavailable" }
  function allowed(relative: string) {
    if (Buffer.byteLength(relative) > 240 || /[\\:\x00-\x1f\x7f�]/.test(relative)) return false
    let prefix = ""
    for (const part of relative.split("/")) {
      if (!part || part === "." || part === ".." || part.toLowerCase() === ".git") return false
      prefix = prefix ? prefix + "/" + part : part
      if (input.denied(prefix)) return false
    }
    return true
  }
  return async (q: InspectionQuery): Promise<{ result: string; source?: "base_tree" | "staged_inputs" }> => {
    if (!(q.op === "list" && q.path === ".") && !allowed(q.path)) return unavailable
    if (q.op === "list") {
      const dir = q.path === "." ? "" : q.path
      const relative = (name: string) => (dir ? dir + "/" + name : name)
      const names = new Map<string, string>()
      const children = await input.tree.list(dir)
      for (const item of children ?? []) {
        if (allowed(relative(item.name))) names.set(item.name, item.kind === "tree" ? "directory" : item.kind)
      }
      const prefix = dir ? dir + "/" : ""
      for (const e of entries.values()) {
        if (!e.path.startsWith(prefix)) continue
        const [name, ...rest] = e.path.slice(prefix.length).split("/")
        if (name && !names.has(name) && allowed(relative(name))) names.set(name, rest.length ? "directory" : e.kind)
      }
      if (!children && !names.size && entries.get(dir)?.kind !== "directory") return unavailable
      const listing = [...names].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      let length = 0
      const shown = []
      for (const entry of listing) {
        length += Buffer.byteLength(JSON.stringify(entry)) + 1
        if (length > 3500 || shown.length === 96) break
        shown.push(entry)
      }
      return { result: JSON.stringify({ entries: shown, truncated: shown.length < listing.length }) }
    }
    const blob = await input.tree.text(q.path)
    if (blob && !blob.bytes)
      return {
        result: JSON.stringify({ size: blob.size, gitBlob: blob.oid, preview: "file too large" }),
        source: "base_tree",
      }
    let body = blob?.bytes
    let source: "base_tree" | "staged_inputs" = "base_tree"
    if (!body) {
      const e = entries.get(q.path)
      if (e?.kind !== "file" || e.size > 128 * 1024) return unavailable
      const root = await realpath(input.stagedBase)
      if ((await realpath(e.absolute)) !== path.join(root, q.path)) return unavailable
      const handle = await open(e.absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size !== e.size) return unavailable
        body = Buffer.alloc(Math.min(stat.size, 3501))
        const { bytesRead } = await handle.read(body)
        body = body.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
      source = "staged_inputs"
    }
    const preview = body.subarray(0, 3500)
    const text = preview.toString("utf8")
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f�]/.test(text)) return unavailable
    return {
      result: JSON.stringify({
        text,
        truncated: body.length > preview.length,
        ...(blob && body.length > preview.length ? { gitBlob: blob.oid } : {}),
      }),
      source,
    }
  }
}
