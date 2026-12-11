#!/usr/bin/env node
// Builds agent-duel-kondo, the read-only Kondo helper the Arena engine asks which ignored
// directories are dependency or build output (arena-backend/packages/kondo-detector).
//
//   node scripts/build-kondo-detector.mjs [--optional] [--out <directory>]
//
// The binary stays in the crate's target/release, where an engine run from source looks for it.
// --out also copies it to <directory>, beside the compiled engine. With --optional a missing or
// failing cargo is a warning: the engine then keeps every ignored directory in its archives.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "../../..");
const crateDir = path.resolve(rootDir, "arena-backend/packages/kondo-detector");
const targetDir = path.join(crateDir, "target");

export const kondoExecutable =
  process.platform === "win32" ? "agent-duel-kondo.exe" : "agent-duel-kondo";

function fail(message, optional) {
  if (!optional) throw new Error(message);
  console.warn(`[kondo-detector] ${message}; research snapshots will keep every ignored directory`);
  return undefined;
}

export function buildKondoDetector({ optional = false, out } = {}) {
  const locked = existsSync(path.join(crateDir, "Cargo.lock"));
  if (!locked && !optional) {
    throw new Error(
      `${path.join(crateDir, "Cargo.lock")} is missing; run cargo generate-lockfile there and commit it`,
    );
  }
  const result = spawnSync(
    "cargo",
    [
      "build",
      "--release",
      ...(locked ? ["--locked"] : []),
      "--manifest-path",
      path.join(crateDir, "Cargo.toml"),
      // The engine reads this exact directory when it runs from source.
      "--target-dir",
      targetDir,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        // electron-builder.yml's minimumSystemVersion.
        ...(process.platform === "darwin"
          ? { MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET ?? "13.0" }
          : {}),
      },
    },
  );
  if (result.error) {
    return fail(
      `cargo is not available (${result.error.code ?? result.error.message}); install Rust from https://rustup.rs`,
      optional,
    );
  }
  if (result.status !== 0) return fail(`cargo build exited with ${result.status}`, optional);

  const built = path.join(targetDir, "release", kondoExecutable);
  // The engine refuses a helper that does not answer this way, so a broken one fails here instead.
  let header;
  try {
    header = JSON.parse(execFileSync(built, ["--version"], { encoding: "utf8" }));
  } catch {
    header = undefined;
  }
  if (header?.tool !== "agent-duel-kondo" || typeof header.kondoLib !== "string") {
    return fail(`${built} did not report its versions`, optional);
  }
  console.log(
    `[kondo-detector] built ${header.tool} ${header.version} (kondo-lib ${header.kondoLib})`,
  );
  if (!out) return built;
  mkdirSync(out, { recursive: true });
  const shipped = path.join(out, kondoExecutable);
  copyFileSync(built, shipped);
  chmodSync(shipped, 0o755);
  return shipped;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const outAt = args.indexOf("--out");
  try {
    buildKondoDetector({
      optional: args.includes("--optional"),
      out: outAt >= 0 && args[outAt + 1] ? path.resolve(args[outAt + 1]) : undefined,
    });
  } catch (error) {
    console.error(`[kondo-detector] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
