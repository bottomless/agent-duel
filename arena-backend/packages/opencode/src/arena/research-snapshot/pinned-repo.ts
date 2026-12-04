import { constants } from "node:fs"
import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"

async function objectStores(sources: readonly string[]) {
  const stores = new Set<string>()
  const pending = [...sources]
  while (pending.length) {
    const directory = await realpath(pending.pop()!)
    if (stores.has(directory)) continue
    stores.add(directory)
    const alternates = await readFile(path.join(directory, "info", "alternates"), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return ""
        throw error
      },
    )
    for (const name of alternates.split("\n").filter(Boolean)) {
      if (name.startsWith('"')) throw new Error("Quoted alternate requires a full freeze")
      pending.push(path.resolve(directory, name))
    }
  }
  return [...stores]
}

async function cloneBatch(files: string[], destination: string) {
  if (process.platform === "darwin") {
    const copy = Bun.spawn(["/bin/cp", "-c", "-n", ...files, destination], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    })
    if ((await copy.exited) !== 0) throw new Error("Could not clone frozen Git objects")
    return
  }
  const results = await Promise.allSettled(
    files.map((file) =>
      copyFile(
        file,
        path.join(destination, path.basename(file)),
        constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL,
      ),
    ),
  )
  for (const result of results) if (result.status === "rejected") throw result.reason
}

/**
 * Pin Git packs with filesystem clones. Look up only the loose objects reachable from the frozen refs.
 * A repack, unsupported filesystem or missing object falls back to the ordinary self-contained bundle.
 */
export async function pinObjectFiles(destination: string, sources: readonly string[], loose: AsyncIterable<Buffer>) {
  const device = (await stat(destination)).dev
  const stores = await objectStores(sources)
  const packs = new Map<string, string>()
  for (const directory of stores) {
    if ((await stat(directory)).dev !== device) throw new Error("Cannot clone a Git store across devices")
    const files = await readdir(path.join(directory, "pack"), { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      },
    )
    for (const file of files) {
      if (
        file.isFile() &&
        /^pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.(?:pack|idx)$/.test(file.name) &&
        !packs.has(file.name)
      )
        packs.set(file.name, path.join(directory, "pack", file.name))
    }
  }
  const batches = new Map<string, string[]>([["pack", [...packs.values()]]])
  let looseCount = 0
  for await (const line of loose) {
    const oid = line.toString("ascii")
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error("Invalid frozen object ID")
    if (++looseCount > 100_000) throw new Error("Loose history requires packing")
    const bucket = oid.slice(0, 2)
    let found = false
    for (const store of stores) {
      const file = path.join(store, bucket, oid.slice(2))
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined
        throw error
      })
      if (!info?.isFile()) continue
      const files = batches.get(bucket) ?? []
      files.push(file)
      batches.set(bucket, files)
      found = true
      break
    }
    if (!found) throw new Error("Reachable loose object was repacked during capture")
  }
  for (const [bucket, files] of batches) {
    if (!files.length) continue
    const target = path.join(destination, bucket)
    await mkdir(target, { recursive: true, mode: 0o700 })
    for (let i = 0; i < files.length; i += 64) await cloneBatch(files.slice(i, i + 64), target)
  }
}
