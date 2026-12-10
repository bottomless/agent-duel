import path from "node:path"
import { install } from "../util/private-executable.js"
import asset from "./pty-binding.js"

// Agent Duel vendor patch: the desktop build does not ship opencode-pty for Windows yet (see
// packages/opencode/script/build-desktop.ts), so Windows keeps the non-persistent shell path.
export const available = process.platform !== "win32"

export async function resolveBinary(bin: string) {
  if (process.env.OPENCODE_PTY_BIN) return process.env.OPENCODE_PTY_BIN
  if (!asset) return "opencode-pty"
  if (typeof asset === "string") return asset
  const embedded = asset
  return install({
    root: path.join(bin, "opencode-pty"),
    name: "opencode-pty",
    version: embedded.version,
    sha256: embedded.sha256,
    read: async () => new Uint8Array(await Bun.file(embedded.path).arrayBuffer()),
  })
}
