import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { resolveArenaBuildDefines } from "./build-arena-runtime.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const opencode = JSON.parse(
  readFileSync(path.join(root, "arena-backend/packages/opencode/package.json"), "utf8"),
);
const agentDuel = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

describe("packaged Arena build metadata", () => {
  test("reserves build zero for local builds and rejects malformed release build numbers", () => {
    expect(resolveArenaBuildDefines({})).toEqual({
      OPENCODE_VERSION: JSON.stringify(opencode.version),
      AGENT_DUEL_BUILD_NUMBER: "0",
    });
    for (const build of ["-1", "1.5", "NaN", "1e3", "9007199254740992"]) {
      expect(() => resolveArenaBuildDefines({ AGENT_DUEL_BUILD_NUMBER: build })).toThrow(
        "AGENT_DUEL_BUILD_NUMBER must be a non-negative safe integer",
      );
    }
  });

  test("a compiled runtime keeps both versions and its build number outside the source checkout", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "agent-duel-build-metadata-"));
    try {
      const entry = path.join(directory, "metadata.ts");
      const executable = path.join(
        directory,
        process.platform === "win32" ? "metadata.exe" : "metadata",
      );
      const provenance = path.join(root, "arena-backend/packages/opencode/src/arena/provenance.ts");
      writeFileSync(
        entry,
        `import { resolveBuildMetadata } from ${JSON.stringify(provenance)};
console.log(JSON.stringify(await resolveBuildMetadata()));
`,
      );
      const defines = resolveArenaBuildDefines({ AGENT_DUEL_BUILD_NUMBER: "42" });
      execFileSync(
        "bun",
        [
          "build",
          "--compile",
          entry,
          "--outfile",
          executable,
          ...Object.entries(defines).flatMap(([key, value]) => ["--define", `${key}=${value}`]),
        ],
        { cwd: directory, stdio: "pipe" },
      );
      rmSync(entry);
      const stdout = execFileSync(executable, [], {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...process.env,
          OPENCODE_ARENA_BUILD_SHA: "abcdef1234567",
          AGENT_DUEL_BUILD_NUMBER: "999",
        },
      });
      expect(JSON.parse(stdout)).toEqual({
        opencodeVersion: opencode.version,
        agentDuelVersion: agentDuel.version,
        agentDuelBuildNumber: 42,
        agentDuelCommit: "abcdef1234567",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

// The shell's redirection creates the probe file before `tty` writes to it, so an existing file can
// still be empty. Waits up to five seconds for the whole line; returns what is there at the deadline.
async function ttyProbe(file) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const written = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (written.endsWith("\n") || Date.now() >= deadline) return written;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("the compiled engine starts with its native assets outside the checkout", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "agent-duel-engine-package-"));
  const executableName = process.platform === "win32" ? "agent-duel-arena.exe" : "agent-duel-arena";
  const executable = path.join(directory, executableName);
  let child;
  try {
    execFileSync(
      process.execPath,
      [path.join(root, "packages/desktop/scripts/build-arena-runtime.mjs")],
      { cwd: root, stdio: "pipe" },
    );
    // Ship the directory as the app does: the executable and every native file beside it.
    const arena = path.join(root, "packages/desktop/dist/arena");
    const assets = readdirSync(arena);
    if (process.platform === "darwin") {
      expect(assets).toEqual(
        expect.arrayContaining([
          executableName,
          "watcher.node",
          "opencode-pty",
          "libfff_c.dylib",
          process.arch === "arm64" ? "librust_pty_arm64.dylib" : "librust_pty.dylib",
          "agent-duel-kondo",
        ]),
      );
    }
    for (const asset of assets) copyFileSync(path.join(arena, asset), path.join(directory, asset));
    if (process.platform === "darwin") {
      // The helper as shipped, run from beside the engine where the engine looks for it: it names
      // the pinned upstream Kondo and answers a plain Node project with Kondo's own rule.
      const helper = path.join(directory, "agent-duel-kondo");
      expect(JSON.parse(execFileSync(helper, ["--version"], { encoding: "utf8" }))).toEqual({
        tool: "agent-duel-kondo",
        version: "0.1.0",
        protocol: 1,
        kondoLib: "0.9.0",
        followSymlinks: false,
        sameFileSystem: true,
      });
      const probes = path.join(directory, "kondo-probes");
      mkdirSync(path.join(probes, "0"), { recursive: true });
      writeFileSync(path.join(probes, "0", "package.json"), "");
      const lines = execFileSync(helper, ["detect", probes], { encoding: "utf8" })
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines).toHaveLength(3);
      expect(lines[1]).toMatchObject({ probe: "0", projectType: "Node" });
      expect(lines[1].artifactDirs).toContain("node_modules");
      expect(lines[2]).toEqual({ done: true, probes: 1, errors: 0 });
    }
    // Bun extracts a native file it embedded into TMPDIR; the hardened runtime refuses that copy.
    const temp = path.join(directory, "tmp");
    mkdirSync(temp);
    const project = path.join(directory, "project");
    mkdirSync(path.join(project, "src"), { recursive: true });
    writeFileSync(path.join(project, "src", "needle-file.ts"), "export {}\n");
    execFileSync("git", ["init", "-q"], { cwd: project });
    const token = "packaged-engine-test";
    child = spawn(
      executable,
      ["--arena-credentials-stdin", "--hostname", "127.0.0.1", "--port", "0"],
      {
        cwd: directory,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          PASEO_HOME: path.join(directory, "paseo"),
          // A home other than ~/.paseo must hold its engine database (verifyDatabaseOwnership in
          // arena/database-upgrade.ts), so the engine's data directory sits inside it.
          XDG_DATA_HOME: path.join(directory, "paseo", "data"),
          XDG_CACHE_HOME: path.join(directory, "cache"),
          XDG_CONFIG_HOME: path.join(directory, "config"),
          XDG_STATE_HOME: path.join(directory, "state"),
          OPENCODE_TEST_HOME: path.join(directory, "home"),
          OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(directory, "managed"),
          TMPDIR: `${temp}/`,
        },
      },
    );
    child.stdin.end(
      JSON.stringify({
        mode: "byok",
        openRouterApiKey: "test-key",
        controlTokenHash: createHash("sha256").update(token).digest("hex"),
      }),
    );
    let output = "";
    const url = await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Engine startup timed out: ${output}`)),
        20_000,
      );
      const capture = (chunk) => {
        output += chunk.toString();
        const match = /Agent Arena backend listening on (http:\/\/[^\s]+)/.exec(output);
        if (match) {
          clearTimeout(timeout);
          resolve(match[1]);
        }
      };
      child.stdout.on("data", capture);
      child.stderr.on("data", capture);
      child.once("error", reject);
      child.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Engine exited (${code}): ${output}`));
      });
    });
    const health = await fetch(new URL("/global/health", url));
    expect(await health.json()).toEqual({ healthy: true, version: opencode.version });
    expect((await fetch(new URL("/api/info", url))).status).toBe(404);
    const info = await fetch(new URL("/api/info", url), {
      headers: { "x-paseo-control-token": token },
    });
    expect(info.status).toBe(200);
    const session = await fetch(new URL("/api/session", url), {
      method: "POST",
      headers: { "content-type": "application/json", "x-paseo-control-token": token },
      body: JSON.stringify({
        location: { directory },
        model: { id: "medium", providerID: "arena" },
      }),
    });
    expect(session.status).toBe(200);
    if (process.platform !== "win32") {
      // The persistent-PTY binding must name the opencode-pty shipped beside the executable.
      const { data } = await session.json();
      const terminal = await fetch(new URL(`/api/experimental/session/${data.id}/terminal`, url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-paseo-control-token": token },
        body: JSON.stringify({
          command: "/bin/sh",
          args: ["-c", "tty > pty-probe.txt; sleep 5"],
          cwd: directory,
          title: "probe",
          env: {},
        }),
      });
      expect(terminal.status).toBe(200);
      expect(await ttyProbe(path.join(directory, "pty-probe.txt"))).toMatch(/^\/dev\/tty/);
      await fetch(new URL("/api/experimental/persistent-pty/shutdown", url), {
        method: "POST",
        headers: { "x-paseo-control-token": token },
      });

      const at = (route) => {
        const target = new URL(route, url);
        target.searchParams.set("location[directory]", project);
        return target;
      };
      // fff file search.
      const find = await fetch(at("/api/fs/find?query=needle"), {
        headers: { "x-paseo-control-token": token },
        signal: AbortSignal.timeout(10_000),
      });
      expect(find.status).toBe(200);
      expect((await find.json()).data).toContainEqual({ path: "src/needle-file.ts", type: "file" });
      // bun-pty terminal.
      const pty = await fetch(at("/api/pty"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-paseo-control-token": token },
        body: JSON.stringify({
          command: "/bin/sh",
          args: ["-c", "tty > bun-pty-probe.txt; sleep 5"],
          cwd: directory,
          title: "probe",
        }),
      });
      expect(pty.status).toBe(200);
      expect(await ttyProbe(path.join(directory, "bun-pty-probe.txt"))).toMatch(/^\/dev\/tty/);

      expect(readdirSync(temp).filter((name) => name.startsWith(".bun-"))).toEqual([]);
      expect(output).not.toContain("watcher backend not supported");
      expect(output).not.toContain("Arena filesystem watcher unavailable");
    }
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
