import { mkdtemp, realpath, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import type { Poll } from "@/worktree/onedrive/exclusion"

/** A clock that moves only when something sleeps on it. */
export function virtualPoll(): Poll & { readonly elapsed: () => number } {
  let clock = 0
  return {
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
    elapsed: () => clock,
  }
}

/** A real directory under the system temp folder, removed when disposed. */
export async function tempDirectory() {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "agent-duel-onedrive-test-")))
  return {
    path: directory,
    [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
  }
}
