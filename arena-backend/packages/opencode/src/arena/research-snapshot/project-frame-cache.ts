import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import type { ProjectFrame, ScannedEntry } from "./inputs-archive"

type ContentFrame = Extract<ProjectFrame, { sha256: string }>

interface CachedFolder {
  frame: ContentFrame
  hashes: readonly string[]
}

// Scoped to this collector's account and destination. Entries contain digests only. Losing this
// cache changes the cost of packaging, never the cloud lookup or what a restore contains.
export class ProjectFrameCache {
  private readonly entries = new Map<string, CachedFolder>()
  private files = 0

  key(project: string, entries: readonly ScannedEntry[], layoutOnly = false) {
    const hash = createHash("sha256").update(JSON.stringify([project, layoutOnly]))
    for (const entry of entries) {
      if (entry.kind === "file" && !entry.identity) return undefined
      hash.update(
        JSON.stringify([
          entry.path,
          entry.mode,
          entry.kind,
          entry.kind === "file" && layoutOnly ? entry.size : (entry.identity ?? entry.link?.toString("base64")),
        ]),
      )
    }
    return hash.digest("hex")
  }

  get(key: string | undefined) {
    return key ? this.entries.get(key) : undefined
  }

  // A new freeze has new inodes. A matching layout is only a hint: verify every
  // regular file against the previous digest before reusing its compressed frame.
  async matchCopy(layout: string | undefined, files: readonly ScannedEntry[]) {
    const prior = this.get(layout)
    if (!prior || files.length !== prior.hashes.length) return
    for (const [index, file] of files.entries()) {
      const hash = createHash("sha256")
      for await (const chunk of createReadStream(file.absolute)) hash.update(chunk)
      if (hash.digest("hex") !== prior.hashes[index]) return
    }
    return prior
  }

  remember(key: string | undefined, frame: ContentFrame, hashes: readonly string[]) {
    if (!key || hashes.length > 200_000) return
    this.files -= this.entries.get(key)?.hashes.length ?? 0
    this.entries.delete(key)
    this.entries.set(key, { frame, hashes })
    this.files += hashes.length
    while (this.files > 200_000 || this.entries.size > 2048) {
      const oldest = this.entries.keys().next().value!
      this.files -= this.entries.get(oldest)!.hashes.length
      this.entries.delete(oldest)
    }
  }
}
