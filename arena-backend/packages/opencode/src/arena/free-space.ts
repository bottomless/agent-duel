import { statfs } from "fs/promises"
import { dirname } from "path"

/**
 * Free bytes on the volume that holds, or will hold, `target`. A folder that is not there yet is
 * measured at its nearest existing parent, since `statfs` fails on a missing path. Infinite when
 * nothing on the way can be read, so a failed reading never stops work on its own.
 */
export async function freeBytesOnVolume(target: string): Promise<number> {
  for (let current = target; ; current = dirname(current)) {
    const stats = await statfs(current).catch(() => undefined)
    if (stats) return Number(stats.bavail) * Number(stats.bsize)
    if (dirname(current) === current) return Number.POSITIVE_INFINITY
  }
}
