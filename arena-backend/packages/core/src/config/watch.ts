export * as ConfigWatch from "./watch.js"

import path from "path"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import type { Watcher } from "../filesystem/watcher.js"
import { ConfigDiscovery } from "./discovery.js"
import { ConfigImportedSetup } from "./imported-setup.js"

// Case-insensitive everywhere: macOS volumes usually are too, and a false match only costs a reload.
function key(file: string) {
  return path.normalize(file).toLowerCase()
}

/** Paths whose content or presence feeds the loaded config; other writes under watched roots do not. */
export const inputs = Effect.fnUntraced(function* (sources: ConfigDiscovery.Sources, references: Set<string>) {
  const fs = yield* FSUtil.Service
  const real = yield* Effect.forEach(references, (file) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file)), {
    concurrency: "unbounded",
  })
  const roots = [
    ...(sources.system ? [sources.system.path] : []),
    ...(sources.global ? [sources.global] : []),
    ...sources.project.map((root) => root.path),
  ]
  const paths = new Set(
    [
      ...roots,
      ...roots.flatMap((root) => ConfigDiscovery.names.map((name) => path.join(root, name))),
      ...sources.direct,
      ...sources.claude,
      ...sources.agents,
      // Agent Duel vendor patch: a project `.codex` dir that appears changes the skill roots.
      ...(sources.codex ?? []),
      ...(sources.explicit ? [sources.explicit] : []),
      // Agent Duel's switches are read beside config, not loaded as config, so name them here.
      ...importedRoots(sources).map((root) => path.join(root.path, ConfigImportedSetup.FILE)),
      ...references,
      ...real,
    ].map(key),
  )
  return (file: string) => paths.has(key(file))
})

export function plan(sources: ConfigDiscovery.Sources) {
  const directories = [
    ...(sources.system?.present ? [sources.system.path] : []),
    ...(sources.global ? [sources.global] : []),
    ...sources.project.filter((root) => root.present).map((root) => root.path),
    ...importedRoots(sources)
      .filter((root) => root.present)
      .map((root) => root.path),
  ]
  const files = [
    ...(sources.system ? [sources.system.path] : []),
    ...sources.direct,
    ...sources.project.map((root) => root.path),
    ...sources.claude,
    ...sources.agents,
    ...(sources.explicit ? [sources.explicit] : []),
    // The daemon creates an import's dir when the user first imports, so watch for its arrival.
    ...importedRoots(sources).map((root) => root.path),
  ]
  // Keep a parent watch for each root so deletion/recreation is observable.
  const parents = Map.groupBy(
    files.filter((file) => !directories.some((directory) => file !== directory && FSUtil.contains(directory, file))),
    (file) => path.dirname(file),
  )
  return new Map(
    [
      ...directories.map((path) => ({
        path,
        type: "directory" as const,
        ignore: FSUtil.ignoreGlobs,
      })),
      ...Array.from(parents, ([parent, files]) => ({
        path: parent,
        type: "entries" as const,
        names: [...new Set(files.map((file) => path.basename(file)))].toSorted(),
      })),
    ].map((target) => [JSON.stringify(target), target satisfies Watcher.WatchInput]),
  )
}

function importedRoots(sources: ConfigDiscovery.Sources) {
  return [...(sources.imported?.global ? [sources.imported.global] : []), ...(sources.imported?.project ?? [])]
}
