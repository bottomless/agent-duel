import path from "node:path";
import { transformFileSync } from "@babel/core";
import { expect, it } from "vitest";

const parsers = path.join(import.meta.dirname, "../../highlight/src/parsers.ts");

it("loads every grammar inside the function that builds its language", () => {
  const code =
    transformFileSync(parsers, {
      babelrc: false,
      configFile: false,
      presets: ["@babel/preset-typescript"],
      plugins: [path.join(import.meta.dirname, "lazy-grammars.cjs")],
    })?.code ?? "";
  expect(code).not.toMatch(/^import .*grammars/m);
  expect(code).toContain('rs: () => language(require("./grammars/rust.js").rustParser)');
  // A require outside a function would load its grammar at startup.
  const eager = code
    .split("\n")
    .filter((line) => line.includes("require(") && !line.includes("() =>"));
  expect(eager).toEqual([]);
});
