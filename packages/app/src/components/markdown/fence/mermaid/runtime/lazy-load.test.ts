import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const mermaidRoot = path.resolve(__dirname, "..");

describe("the Mermaid runtime page", () => {
  // A static import puts its 3.6 MB into the app's main bundle, in memory whether or not a chat
  // ever shows a diagram. The unshipped native host is the one exception.
  it("is only imported on demand", () => {
    const importers = readdirSync(mermaidRoot, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.ts$|\.native\.tsx$/.test(file))
      .filter((file) =>
        /^import .*html\.gen"/m.test(readFileSync(path.join(mermaidRoot, file), "utf8")),
      );
    expect(importers).toEqual([]);
  });
});
