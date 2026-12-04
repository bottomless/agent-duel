# Imported agent plugins

Agent Duel loads the plugins a user installed in Claude Code and Codex into the battle engine. The
daemon finds them, converts them with [rulesync](https://github.com/dyoshikawa/rulesync), and writes
OpenCode config folders the engine reads. The same lists switch the instruction files the engine
reads in place (see [Instruction files](#instruction-files)). Code: `packages/server/src/server/agent-plugins/`,
`packages/app/src/agent-plugins/`, and `importedProjectDirectory` in
`arena-backend/packages/core/src/config/discovery.ts`.

## What gets imported

| Source                                      | Where it is found                                                                        | Scope        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------ |
| Claude Code plugin, `user` scope            | `~/.claude/plugins/installed_plugins.json`, enabled unless `enabledPlugins` says `false` | Global       |
| Claude Code plugin, `project`/`local` scope | Same file, with a `projectPath`                                                          | That project |
| Codex plugin                                | `~/.codex/plugins/cache/<marketplace>/<plugin>/<newest version>`                         | Global       |
| The repository's own setup                  | `.claude/commands`, `.claude/agents`, `.mcp.json`, `.codex/config.toml`, `.codex/agents` | That project |

Skills, commands, agents and MCP servers convert. Hooks do not: each battle contestant would run
them.

Each contestant starts its own copy of every imported MCP server and calls it on its own, so a
server with side effects (posting to Slack, writing to a database) acts once per side, and the vote
does not undo the losing side's calls. A local server runs in the side's worktree for as long as the
engine keeps that folder open, and Windows cannot remove a folder a live process works in. So nothing
may open a side's folder before its worktree is made, and a worktree's folder is closed before it is
removed. The builder adds an `ask` permission rule for each imported
server (`<server>_*`), so Ask before tools asks before every call, as Claude Code does. Without it,
Ask before tools asks only for work outside the project. Auto Accept runs them, and a rule in the
user's own config ranks above the import. Skills in `.claude/skills`, `.agents/skills` and `.codex/skills` are left out because the
engine reads them itself, under the switches in [Instruction files](#instruction-files). These plugins are left out of every list, so the user has nothing to decide:

- A plugin with nothing the engine loads, such as Claude Code's LSP, hook-only and output-style
  plugins. Its switch would change nothing.
- Codex plugins in `openai-bundled` and `openai-primary-runtime`, the marketplaces the Codex app ships
  with itself and its runtime. Codex installs and turns them on without asking, and they drive
  Codex's own features (its document runtime, inline visualizations, computer use, an MCP server
  that manages Codex threads).
- A Codex plugin whose `.app.json` requires a ChatGPT app. Its skills drive the app's tools, which
  run only through OpenAI's backend.

Claude Code's own plugins never reach the lists: its built-in ones (`@builtin`) live in its binary
and the ones synced from claude.ai (`@synced`) in `~/.claude/plugins/synced`, and neither is in
`installed_plugins.json`.

## Instruction files

Two more entries switch files the engine reads in place rather than imports, so a battle carries
the user's own setup only when they chose it:

| Entry                                                           | Files                                                                                                                                                                    | Default |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| This project's instructions and skills (`instructions:project`) | The `AGENTS.md`, or the `CLAUDE.md` where it has none, at the root and in each subfolder; skills in the project's `.claude/skills`, `.agents/skills` and `.codex/skills` | On      |
| Your own instructions and skills (`instructions:global`)        | `~/.config/opencode/AGENTS.md`, or `~/.claude/CLAUDE.md` without it; skills in `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`                              | Off     |

Neither entry is ever pending. The project entry loads until the user turns it off on the
project's settings page; the line below the composer asks only about plugins, since a project's
instructions are almost always wanted. The global entry sits switched off in the global review and
in Settings until the user turns it on, and switching it is not the global review.

Each entry covers the `.claude`, `.agents` and `.codex` skill folders on its side: the project's
for the project entry, the home directory's for the global one. Codex reads `.codex/skills` in
both places. Upstream OpenCode never reads `.codex`; the engine adds those folders only with Agent
Duel's imports (`codexGlobal` and `codex` in `core/src/config/discovery.ts`, which keeps `~/.codex`
out of a project walk that reaches home). Codex's system skills sit in `~/.codex/skills/.system`,
which the skill scan skips like every dot folder.

A subfolder's file loads mid-turn, when the agent reads a file in or below that folder
(`tool/plugin/read.ts` in core), so the switch has to stop that path too. The file arrives as a
message, so it stays in the history of a chat that loaded it before the switch went off, and that
chat's later runs still record it; check a switch in a new chat. The daemon lists the subfolder
files with `git ls-files`, and a project with only subfolder files still gets the entry.

Files an `opencode.json` names in `instructions` follow the switch of the config that names them:
the project's for a config inside the project, the global one for the user's OpenCode config. Config
from anywhere else, such as `OPENCODE_CONFIG`, still loads its files.

The daemon writes each scope's switch as `agent-duel.json` (`{ "instructions": boolean }`) into the
imported folder, also when it holds no plugins; `config/imported-setup.ts` in the engine's core
reads it, and the instruction and skill discovery follow it without a restart. A missing file means
the defaults above. Without `AGENT_DUEL_IMPORTED_CONFIG`, upstream discovery applies, except that
`CLAUDE.md` never loads (`routeOptions` in `arena-backend/packages/opencode/src/server/server.ts`).

Each side's run records what it loaded (`loadedSetup`, `arena/loaded-setup.ts`): the instruction
files by scope and project- or `~/`-relative path with a hash of their text, and the skill names by
scope. Its prompt sets the record, and the subfolder files its sessions loaded join it when the
run ends. It carries no file text or absolute path, since runs mirror to research.

## Decisions

Global plugins wait for one review: the sidebar callout's Review, or its X, which turns the plugins
found so far off as Not now does below the composer. After it, new global plugins import on
their own and the app shows a toast; Settings → Instructions, skills and MCP switches them later. Project plugins wait
for a decision in that project (the line below the composer), and the project's settings page
switches them later. Every undecided plugin starts checked. Decisions live in
`$PASEO_HOME/agent-plugins/state.json`, never in the user's repository or OpenCode config.

## Where the engine finds them

The daemon passes `AGENT_DUEL_IMPORTED_CONFIG` (`$PASEO_HOME/agent-plugins/opencode`) to the
engine. It holds `global/` and `projects/<key>/`, where the key is the first 32 hex characters of
the SHA-256 of the project's resolved root. The engine hashes every resolved ancestor of a
session's directory, so a battle slot under `<checkout>/.agent-duel/` finds its checkout's folder
and both contestants load the same set. Keep the daemon's `projectKey` and the engine's
`importedProjectDirectory` identical.

Imports rank below the user's own config at each level. The engine watches the folders, so a
finished import loads without a restart. The builder replaces the files inside a folder, never the
folder itself, because the engine's watch is on the folder.

## rulesync gotchas

- Run the CLI in a child process. Its library API reads `process.cwd()`. In the packaged app that
  child is the Electron binary in Node mode, which reads its arguments differently (`LOAD_CLI` in
  `import/rulesync.ts`). Dev runs the daemon on Node, so only a packaged build shows a break here.
- Project-mode `import` of `claudecode` and `codexcli` writes its MCP file into
  `<output-root>/.rulesync/`, so with the repository as output root it writes into the repository.
  The builder copies the needed files into a staging folder and imports from there.
- One unparsable file fails the whole run. Claude Code quotes a frontmatter value that is not valid
  YAML on its own (`description: Use this agent when: …`), and official plugins ship such files
  (pr-review-toolkit, code-modernization). rulesync repairs only skills, so the builder quotes those
  values in agents and commands first (`import/frontmatter.ts`), in a copy of the plugin. It still
  imports one feature per run, so a file the repair cannot fix costs that plugin's agents and
  nothing else.
- Under `NODE_ENV=test` rulesync prints nothing, including the reason it failed. The runner clears
  it for the child.
- `${CLAUDE_PLUGIN_ROOT}/x` becomes `./x` on import, which is right for repackaging a plugin and
  wrong for running it. The builder anchors those paths at the install folder.
- rulesync pins its own zod. The root `overrides` keep the workspace on zod 4.4.3, because 4.6
  breaks the protocol's message type inference, and give rulesync its own copy.
- Bump `IMPORT_FORMAT` in `import/build.ts` whenever a build's output changes, or existing imports
  stay as the old daemon wrote them.
