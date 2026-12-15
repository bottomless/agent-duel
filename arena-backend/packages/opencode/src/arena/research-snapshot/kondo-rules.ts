/**
 * Kondo's project rules, ported from `kondo-lib` 0.9.0 (https://github.com/tbillington/kondo,
 * MIT, © 2020 Trent Billington; the license is in `LICENSE-KONDO` beside this file and ships with
 * the app). Kondo names a project type from the files directly in a directory and lists the
 * directories it calls that type's artifacts. Its matching was a small Rust helper the engine ran
 * on probe copies of each directory; this module answers the same question from the listing the
 * engine already holds, so the app needs no Rust and no native helper on any platform.
 *
 * The rules are Kondo's, entry for entry, including what it does not recognize (a directory with
 * only `pyproject.toml` is no Python project; Kondo needs a `*.py` file there). One deliberate
 * difference: Kondo takes the first marker in the order the file system lists a directory, so a
 * directory with two markers could be typed differently on two machines. Here the first marker in
 * byte order of names wins, the order the engine lists entries in.
 *
 * To move to a newer Kondo, compare its `lib.rs` with these tables, update them and
 * `KONDO_RULES_VERSION`, and keep the tests in `research-snapshot-regenerable.test.ts` passing.
 */

/** The `kondo-lib` release these rules come from. Every recorded decision carries it. */
export const KONDO_RULES_VERSION = "0.9.0"

export interface KondoEntry {
  readonly name: string
  readonly kind: "file" | "directory" | "symlink"
}

export interface KondoProjectRule {
  readonly projectType: string
  /** Relative to the project directory, `/`-separated, as Kondo names them. */
  readonly artifactDirs: readonly string[]
}

const CARGO: KondoProjectRule = { projectType: "Cargo", artifactDirs: ["target", ".xwin-cache"] }
const NODE: KondoProjectRule = { projectType: "Node", artifactDirs: ["node_modules", ".angular"] }
const REACT_NATIVE: KondoProjectRule = {
  projectType: "Node (React Native)",
  artifactDirs: [
    "node_modules",
    "android/build",
    "android/.gradle",
    "ios/build",
    "ios/DerivedData",
    "ios/Pods",
    ".expo",
    ".metro",
  ],
}
const UNITY: KondoProjectRule = {
  projectType: "Unity",
  artifactDirs: ["Library", "Temp", "Obj", "Logs", "MemoryCaptures", "Build", "Builds"],
}
const STACK: KondoProjectRule = { projectType: "Stack", artifactDirs: [".stack-work"] }
const CABAL: KondoProjectRule = { projectType: "Cabal", artifactDirs: ["dist-newstyle"] }
const SBT: KondoProjectRule = { projectType: "SBT", artifactDirs: ["target", "project/target"] }
const MAVEN: KondoProjectRule = { projectType: "Maven", artifactDirs: ["target"] }
const GRADLE: KondoProjectRule = { projectType: "Gradle", artifactDirs: ["build", ".gradle"] }
const CMAKE: KondoProjectRule = {
  projectType: "CMake",
  artifactDirs: ["build", "cmake-build-debug", "cmake-build-release"],
}
const UNREAL: KondoProjectRule = {
  projectType: "Unreal",
  artifactDirs: ["Binaries", "Build", "Saved", "DerivedDataCache", "Intermediate"],
}
const JUPYTER: KondoProjectRule = { projectType: "Jupyter", artifactDirs: [".ipynb_checkpoints"] }
const PYTHON: KondoProjectRule = {
  projectType: "Python",
  artifactDirs: [
    ".mypy_cache",
    ".nox",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".venv",
    "__pycache__",
    "__pypackages__",
  ],
}
const PIXI: KondoProjectRule = { projectType: "Pixi", artifactDirs: [".pixi"] }
const COMPOSER: KondoProjectRule = { projectType: "Composer", artifactDirs: ["vendor"] }
const PUB: KondoProjectRule = {
  projectType: "Pub",
  artifactDirs: ["build", ".dart_tool", "linux/flutter/ephemeral", "windows/flutter/ephemeral"],
}
const ELIXIR: KondoProjectRule = {
  projectType: "Elixir",
  artifactDirs: ["_build", ".elixir-tools", ".elixir_ls", ".lexical"],
}
const SWIFT: KondoProjectRule = { projectType: "Swift", artifactDirs: [".build", ".swiftpm"] }
const ZIG: KondoProjectRule = { projectType: "Zig", artifactDirs: ["zig-cache", ".zig-cache", "zig-out"] }
const GODOT_4: KondoProjectRule = { projectType: "Godot 4.x", artifactDirs: [".godot"] }
const DOTNET: KondoProjectRule = { projectType: ".NET", artifactDirs: ["bin", "obj"] }
const TURBOREPO: KondoProjectRule = { projectType: "Turborepo", artifactDirs: [".turbo"] }
const TERRAFORM: KondoProjectRule = { projectType: "Terraform", artifactDirs: [".terraform"] }
const COCOAPODS: KondoProjectRule = { projectType: "CocoaPods", artifactDirs: ["Pods"] }

/** Kondo's exact file names. `Node` is resolved against React Native below. */
const MARKERS: Readonly<Record<string, KondoProjectRule>> = {
  "Cargo.toml": CARGO,
  "package.json": NODE,
  "Assembly-CSharp.csproj": UNITY,
  "stack.yaml": STACK,
  "cabal.project": CABAL,
  "build.sbt": SBT,
  "pom.xml": MAVEN,
  "CMakeLists.txt": CMAKE,
  "composer.json": COMPOSER,
  "pubspec.yaml": PUB,
  "pixi.toml": PIXI,
  "mix.exs": ELIXIR,
  "Package.swift": SWIFT,
  "build.gradle": GRADLE,
  "build.gradle.kts": GRADLE,
  "build.zig": ZIG,
  "project.godot": GODOT_4,
  "turbo.json": TURBOREPO,
  ".terraform.lock.hcl": TERRAFORM,
  Podfile: COCOAPODS,
}

/** The rule one file name selects, as Kondo's match tests it: exact names first, then suffixes. */
function ruleFor(name: string, files: ReadonlySet<string>): KondoProjectRule | undefined {
  if (Object.hasOwn(MARKERS, name)) return MARKERS[name]
  if (name.endsWith(".uproject")) return UNREAL
  if (name.endsWith(".ipynb")) return JUPYTER
  if (name.endsWith(".py")) return PYTHON
  if (name.endsWith(".csproj") || name.endsWith(".fsproj")) {
    if (files.has("project.godot")) return GODOT_4
    if (files.has("Assembly-CSharp.csproj")) return UNITY
    return DOTNET
  }
  return undefined
}

function byBytes(left: string, right: string) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

/**
 * The project Kondo sees in a directory from its own entries, or undefined. Only regular files are
 * markers; a link never is, and a link named `ios` or `android` does not make a React Native
 * project, as Kondo reads neither through a link.
 */
export function kondoProject(entries: readonly KondoEntry[]): KondoProjectRule | undefined {
  const files = new Set(entries.filter((entry) => entry.kind === "file").map((entry) => entry.name))
  for (const name of [...files].sort(byBytes)) {
    const rule = ruleFor(name, files)
    if (!rule) continue
    if (rule !== NODE) return rule
    const native = entries.some(
      (entry) => entry.kind === "directory" && (entry.name === "ios" || entry.name === "android"),
    )
    return native ? REACT_NATIVE : NODE
  }
  return undefined
}
