import { createRequire } from "node:module";
import path from "node:path";
import { transformSync } from "@babel/core";
import { expect, it } from "vitest";

const plugin = path.join(import.meta.dirname, "lucide-imports.cjs");
const resolve = createRequire(import.meta.url).resolve;

function importsOf(source: string): string[] {
  const code = transformSync(source, {
    babelrc: false,
    configFile: false,
    filename: "example.ts",
    presets: ["@babel/preset-typescript"],
    plugins: [plugin],
  })?.code;
  return (code ?? "").split("\n").filter((line) => line.startsWith("import"));
}

it("imports each icon from its own module, by any of its names", () => {
  const imports = importsOf(`
    import { House, Home as Start, FileDiff, type LucideIcon } from "lucide-react-native";
    export const icons: LucideIcon[] = [House, Start, FileDiff];
  `);
  expect(imports).toEqual([
    'import { default as House } from "lucide-react-native/icons/house";',
    'import { default as Start } from "lucide-react-native/icons/house";',
    'import { default as FileDiff } from "lucide-react-native/icons/file-diff";',
  ]);
  for (const line of imports) expect(() => resolve(line.split('"')[1])).not.toThrow();
});

it("takes the provider from the module the icons read it from", () => {
  const [line] = importsOf(`
    import { LucideProvider } from "lucide-react-native";
    export { LucideProvider };
  `);
  expect(line).toMatch(/lucide-react-native\/dist\/esm\/context\.mjs/);
});
