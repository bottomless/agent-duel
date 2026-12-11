import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** Every module the entry loads at startup. Nothing is written or run. */
async function startupModules(entry: string): Promise<string[]> {
  const { metafile } = await build({
    absWorkingDir: packageRoot,
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    external: ["*.node"],
    outdir: "unused",
  });
  return Object.keys(metafile.inputs).map((input) => input.split(path.sep).join("/"));
}

// These processes live as long as the app, and whatever they import stays in memory for that long.
describe("modules loaded to record a crash", () => {
  it.each([
    ["the daemon's supervisor", "scripts/supervisor-entrypoint.ts"],
    ["Electron's crash reports", "src/server/crash-reports/index.ts"],
    ["Electron's daemon control", "src/server/daemon-instance.ts"],
  ])("leave the daemon and its wire schemas out of %s", async (_label, entry) => {
    const modules = await startupModules(entry);
    expect(modules.some((module) => module.endsWith("crash-reports/store.ts"))).toBe(true);
    expect(
      modules.filter((module) =>
        /\/protocol\/(src|dist)\/messages\.|ws-outbound\.aot|server\/bootstrap\.|server\/exports\./.test(
          module,
        ),
      ),
    ).toEqual([]);
  });
});
