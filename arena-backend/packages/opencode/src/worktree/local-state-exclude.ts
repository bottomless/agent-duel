import { appendFile, mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { KeyedMutex } from "@opencode/core/effect/keyed-mutex"
import { Effect } from "effect"
import { LOCAL_STATE_DIRNAME } from "./layout"

const locks = KeyedMutex.makeUnsafe<string>()
const pattern = `/${LOCAL_STATE_DIRNAME}/`

/** Linked worktrees share info/exclude. Append so installing the rule never truncates the user's patterns. */
export function ensureLocalStateExcluded(commonGitDir: string) {
  const directory = join(commonGitDir, "info")
  const file = join(directory, "exclude")
  return locks.withLock(file)(
    Effect.tryPromise(async () => {
      const current = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return ""
        throw error
      })
      if (current.split(/\r?\n/).includes(pattern)) return
      await mkdir(directory, { recursive: true })
      const separator = current && !current.endsWith("\n") ? "\n" : ""
      await appendFile(file, `${separator}${pattern}\n`)
    }),
  )
}
