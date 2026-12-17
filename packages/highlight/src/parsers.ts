import { defineLanguageFacet, Language, StreamLanguage } from "@codemirror/language";
import type { Parser } from "@lezer/common";
import { astroParser } from "./grammars/astro.js";
import { cppParser } from "./grammars/cpp.js";
import { csharpLanguage } from "./grammars/csharp.js";
import { cssParser } from "./grammars/css.js";
import { dart } from "./grammars/dart.js";
import { elixirParser } from "./grammars/elixir.js";
import { goParser } from "./grammars/go.js";
import { hclLanguage } from "./grammars/hcl.js";
import { htmlParser } from "./grammars/html.js";
import { javaParser } from "./grammars/java.js";
import { jsParser } from "./grammars/javascript.js";
import { jsonParser } from "./grammars/json.js";
import { markdownParser } from "./grammars/markdown.js";
import { nixLanguage } from "./grammars/nix.js";
import { phpParser } from "./grammars/php.js";
import { pythonParser } from "./grammars/python.js";
import { rustParser } from "./grammars/rust.js";
import { svelteParser } from "./grammars/svelte.js";
import { swift } from "./grammars/swift.js";
import { vueParser } from "./grammars/vue.js";
import { xmlParser } from "./grammars/xml.js";
import { yamlParser } from "./grammars/yaml.js";

function language(parser: Parser): Language {
  return new Language(defineLanguageFacet(), parser);
}

// Built on first use. A grammar unpacks its tables into memory when its module loads, so the app
// loads each module here too, where its name is used (packages/app/babel/lazy-grammars.cjs). Use a
// grammar only inside these functions.
const languagesByExtension: Record<string, () => Language> = {
  // JavaScript/TypeScript
  js: () => language(jsParser),
  jsx: () => language(jsParser.configure({ dialect: "jsx" })),
  ts: () => language(jsParser.configure({ dialect: "ts" })),
  tsx: () => language(jsParser.configure({ dialect: "ts jsx" })),
  mjs: () => language(jsParser),
  cjs: () => language(jsParser),
  // C / C++ / Objective-C
  c: () => language(cppParser),
  h: () => language(cppParser),
  cc: () => language(cppParser),
  cpp: () => language(cppParser),
  cxx: () => language(cppParser),
  hpp: () => language(cppParser),
  hxx: () => language(cppParser),
  m: () => language(cppParser),
  mm: () => language(cppParser),
  // JSON
  json: () => language(jsonParser),
  // CSS
  css: () => language(cssParser),
  scss: () => language(cssParser),
  // HTML
  html: () => language(htmlParser),
  htm: () => language(htmlParser),
  // Svelte
  svelte: () => language(svelteParser),
  // Astro
  astro: () => language(astroParser),
  // Vue
  vue: () => language(vueParser),
  // XML
  xml: () => language(xmlParser),
  // Java
  java: () => language(javaParser),
  // Python
  py: () => language(pythonParser),
  // Go
  go: () => language(goParser),
  // PHP
  php: () => language(phpParser),
  // YAML
  yaml: () => language(yamlParser),
  yml: () => language(yamlParser),
  // Rust
  rs: () => language(rustParser),
  // Swift
  swift: () => StreamLanguage.define(swift),
  // Dart
  dart: () => StreamLanguage.define(dart),
  // C#
  cs: () => csharpLanguage,
  // Nix
  nix: () => nixLanguage,
  // Terraform / HCL
  tf: () => hclLanguage,
  tfvars: () => hclLanguage,
  hcl: () => hclLanguage,
  // Elixir
  ex: () => language(elixirParser),
  exs: () => language(elixirParser),
  // Markdown
  md: () => language(markdownParser),
  mdx: () => language(markdownParser),
};

const languageBuilders = new Map(Object.entries(languagesByExtension));
const builtLanguages = new Map<string, Language>();

function languageExtension(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() ?? "";
}

export function getLanguageForFile(filename: string): Language | null {
  const extension = languageExtension(filename);
  const built = builtLanguages.get(extension) ?? languageBuilders.get(extension)?.();
  if (!built) return null;
  builtLanguages.set(extension, built);
  return built;
}

export function getParserForFile(filename: string): Parser | null {
  return getLanguageForFile(filename)?.parser ?? null;
}

export function isLanguageSupported(filename: string): boolean {
  return languageBuilders.has(languageExtension(filename));
}

export function getSupportedExtensions(): string[] {
  return [...languageBuilders.keys()];
}
