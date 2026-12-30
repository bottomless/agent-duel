import { Effect, Stream } from "effect"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import type { SessionMessage } from "@opencode/core/session/message"
import { Snapshot } from "@opencode/core/snapshot"
import { Git } from "@/git"

const EMPTY_MODE = "000000"
const SUBMODULE_MODE = "160000"

/** The before and after trees of each step that changed files, once each. */
export function changedSteps(messages: readonly SessionMessage.Info[]) {
  const steps = new Map<string, { readonly start: string; readonly end: string }>()
  for (const message of messages) {
    if (message.type !== "assistant") continue
    const { start, end, files } = message.snapshot ?? {}
    if (start && end && files?.length) steps.set(`${start} ${end}`, { start, end })
  }
  return [...steps.values()]
}

/** What each file held before a step changed it, from `git diff-tree --raw` with full IDs. */
export function replacedBlobs(raw: string) {
  return raw.split("\n").flatMap((line) => {
    const entry = /^:(\d{6}) \d{6} ([0-9a-f]+) /.exec(line)
    return entry && entry[1] !== EMPTY_MODE && entry[1] !== SUBMODULE_MODE ? [entry[2]!] : []
  })
}

/**
 * Copies the trees a rewind restores files from out of the winner's snapshot store into the chat's.
 *
 * A step records the files it started from as a tree ID, and the tree is in the store of the folder the
 * step ran in. The winner ran in its own worktree, whose store is deleted after it, while its messages
 * move to the chat. Without a copy, "Rewind conversation and files" works only when the project's own Git
 * holds the same tree: not after the winner's first edit, nor where Git converts line endings, because a
 * store keeps files as they are on disk.
 *
 * Copies every folder listing under those trees, but only the file contents a step replaced: a rewind
 * reads nothing else, and a store can hold the whole project.
 */
export const copyRewindTrees = Effect.fn("Arena.copyRewindTrees")(function* (input: {
  readonly locations: LocationServiceMap.Service["Service"]
  readonly worktree: string
  readonly canonical: string
  readonly messages: readonly SessionMessage.Info[]
}) {
  const steps = changedSteps(input.messages)
  if (steps.length === 0) return 0
  const git = yield* Git.Service
  const storeOf = (directory: string) =>
    Effect.scoped(
      Snapshot.Service.use((snapshot) => snapshot.store()).pipe(
        Effect.provide(input.locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
      ),
    )
  const source = yield* storeOf(input.worktree)
  const target = yield* storeOf(input.canonical)
  const run = Effect.fnUntraced(function* (store: string, args: string[], lines: readonly string[]) {
    const result = yield* git.run([`--git-dir=${store}`, ...args], {
      cwd: store,
      stdin: Stream.make(new TextEncoder().encode(`${lines.join("\n")}\n`)),
    })
    if (result.exitCode === 0 && !result.truncated) return result.text()
    return yield* Effect.fail(new Error(result.stderr.toString("utf8").trim() || `git ${args.join(" ")} failed`))
  })
  const [folders, changes] = yield* Effect.all(
    [
      run(
        source,
        ["rev-list", "--objects", "--no-object-names", "--filter=blob:none", "--stdin"],
        [...new Set(steps.map((step) => step.start))],
      ),
      run(
        source,
        ["diff-tree", "--stdin", "-r", "--raw", "--no-renames", "--no-abbrev"],
        steps.map((step) => `${step.start} ${step.end}`),
      ),
    ],
    { concurrency: 2 },
  )
  const needed = [...new Set([...folders.split("\n").filter(Boolean), ...replacedBlobs(changes)])]
  const missing = (yield* run(target, ["cat-file", "--batch-check=%(objectname)"], needed))
    .split("\n")
    .flatMap((line) => (line.endsWith(" missing") ? [line.slice(0, line.indexOf(" "))] : []))
  if (missing.length === 0) return 0
  // Git writes the pack's index last, so a rewind never sees half of it. The limits are the store's own.
  yield* run(
    source,
    ["-c", "pack.threads=2", "-c", "pack.windowMemory=64m", "pack-objects", "-q", `${target}/objects/pack/pack`],
    missing,
  )
  return missing.length
})
