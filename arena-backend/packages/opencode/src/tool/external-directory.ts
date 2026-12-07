import path from "path"
import { Effect } from "effect"
import { InstanceState } from "@/effect/instance-state"
import type * as Tool from "./tool"
import { containsPath } from "../project/instance-context"
import { FSUtil } from "@opencode/util/fs-util"

type Kind = "file" | "directory"

type Options = {
  bypass?: boolean
  kind?: Kind
  /**
   * What the tool does there. Writes are also held to the read-only rules that keep Arena
   * contestants from changing the main checkout; the default is the stricter `write`.
   */
  access?: "read" | "write"
}

export const assertExternalDirectoryEffect = Effect.fn("Tool.assertExternalDirectory")(function* (
  ctx: Tool.Context,
  target?: string,
  options?: Options,
) {
  if (!target) return false

  if (options?.bypass) return false

  const ins = yield* InstanceState.context
  const full = process.platform === "win32" ? FSUtil.normalizePath(target) : target
  if (containsPath(full, ins)) return false

  const kind = options?.kind ?? "file"
  const dir = kind === "directory" ? full : path.dirname(full)
  const glob =
    process.platform === "win32"
      ? FSUtil.normalizePathPattern(path.join(dir, "*"))
      : path.join(dir, "*").replaceAll("\\", "/")

  yield* ctx.ask({
    permission: "external_directory",
    patterns: [glob],
    always: [glob],
    ...(options?.access === "read" ? {} : { writes: [glob] }),
    metadata: {
      filepath: full,
      parentDir: dir,
    },
  })
  return true
})

export async function assertExternalDirectory(ctx: Tool.Context, target?: string, options?: Options) {
  return Effect.runPromise(assertExternalDirectoryEffect(ctx, target, options))
}

/**
 * Ripgrep globs that leave the blocked directories below `cwd` out of a search started there. The
 * permission check sees only where a search starts, so a search from a parent directory would
 * otherwise list files inside a blocked one. Each glob is anchored with a leading `/`: unanchored, a
 * one-segment path matches that name at any depth. A `*` stays a wildcard, as it is in the
 * permission rule: an Arena sandbox blocks a checkout's OneDrive old copies by one pattern.
 */
export function excludedBelow(cwd: string, blocked: readonly string[] | undefined): string[] {
  return (blocked ?? []).flatMap((directory) => {
    const relative = path.relative(cwd, directory)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return []
    const anchored =
      "/" +
      relative
        .split(path.sep)
        .join("/")
        .replace(/[\\[\]{}?!]/g, "\\$&")
    return [anchored, `${anchored}/**`]
  })
}
