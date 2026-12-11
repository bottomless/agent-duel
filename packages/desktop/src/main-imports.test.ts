import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = __dirname;

describe("what Electron's main process imports", () => {
  // The root of `@getpaseo/server` re-exports the daemon. Loading it here costs every launch about
  // 150 MB for the app's whole life, so the desktop takes what it needs from narrower entries.
  it("never loads the whole daemon", () => {
    const offenders = readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) =>
        /(from|import\(|require\()\s*["']@getpaseo\/server["']/.test(
          readFileSync(path.join(sourceRoot, file), "utf8"),
        ),
      );
    expect(offenders).toEqual([]);
  });
});
