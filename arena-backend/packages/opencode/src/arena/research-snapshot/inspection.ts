import path from "node:path"

export interface InspectionQuery {
  op: "list" | "read"
  path: string
}
export interface Observation extends InspectionQuery {
  result: string
}

interface FrozenTree {
  list(directory: string): Promise<readonly { name: string; kind: string; oid: string }[] | undefined>
  text(relative: string): Promise<{ size: number; oid: string; bytes?: Buffer } | undefined>
}

export function frozenInspection(input: {
  tree: FrozenTree
  committed: FrozenTree
  denied: (relative: string) => string | undefined
}) {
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
  return async (q: InspectionQuery): Promise<{ result: string; source?: "base_tree" }> => {
    if (!(q.op === "list" && q.path === ".") && !allowed(q.path)) return unavailable
    if (q.op === "list") {
      const dir = q.path === "." ? "" : q.path
      const relative = (name: string) => (dir ? dir + "/" + name : name)
      const names = new Map<string, string>()
      const children = await input.tree.list(dir)
      const committed = await input.committed.list(dir)
      if (!children || !committed) return unavailable
      const tracked = new Map(committed.map((entry) => [entry.name, entry]))
      for (const item of children) {
        const original = tracked.get(item.name)
        if (original?.kind !== item.kind || !allowed(relative(item.name))) continue
        if (item.kind === "tree" || original.oid === item.oid)
          names.set(item.name, item.kind === "tree" ? "directory" : item.kind)
      }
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
    const directory = path.posix.dirname(q.path)
    const parent = directory === "." ? "" : directory
    const name = path.posix.basename(q.path)
    const frozen = (await input.tree.list(parent))?.find((entry) => entry.name === name)
    const tracked = (await input.committed.list(parent))?.find((entry) => entry.name === name)
    if (frozen?.kind !== "file" || tracked?.kind !== "file" || tracked.oid !== frozen.oid) return unavailable
    const blob = await input.tree.text(q.path)
    if (!blob) return unavailable
    if (!blob.bytes)
      return {
        result: JSON.stringify({ size: blob.size, gitBlob: blob.oid, preview: "file too large" }),
        source: "base_tree",
      }
    const body = blob.bytes
    const preview = body.subarray(0, 3500)
    const text = preview.toString("utf8")
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f�]/.test(text)) return unavailable
    return {
      result: JSON.stringify({
        text,
        truncated: body.length > preview.length,
        ...(blob && body.length > preview.length ? { gitBlob: blob.oid } : {}),
      }),
      source: "base_tree",
    }
  }
}
