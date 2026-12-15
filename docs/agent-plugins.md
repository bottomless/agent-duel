# Imported agent plugins

Agent Duel loads the plugins a user installed in Claude Code and Codex, and their own OpenCode
setup, into the battle engine. The
daemon finds them, converts them with [rulesync](https://github.com/dyoshikawa/rulesync), and writes
OpenCode config folders the engine reads. The same lists switch the instruction files the engine
reads in place (see [Instruction files and your own skills](#instruction-files-and-your-own-skills)). Code: `packages/server/src/server/agent-plugins/`,
`packages/app/src/agent-plugins/`, and `importedProjectDirectory` in
`arena-backend/packages/core/src/config/discovery.ts`.

## What gets imported

| Source                                      | Where it is found                                                                                          | Scope        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------ |
| Claude Code plugin, `user` scope            | `~/.claude/plugins/installed_plugins.json`, enabled unless `enabledPlugins` says `false`                   | Global       |
| Claude Code plugin, `project`/`local` scope | Same file, with a `projectPath`                                                                            | That project |
| Codex plugin                                | `~/.codex/plugins/cache/<marketplace>/<plugin>/<newest version>`                                           | Global       |
| The repository's own setup                  | `.claude/commands`, `.claude/agents`, `.mcp.json`, `.codex/config.toml`, `.codex/agents`                   | That project |
| The user's own OpenCode setup               | `~/.config/opencode` or `$OPENCODE_CONFIG_DIR`: both config files and the command, agent and skill folders | Global       |

Skills, commands, agents and MCP servers convert. Hooks do not: each battle contestant would run
them. An imported command reaches the engine but cannot be used: the app blocks it with the engine's
own commands (**Slash commands and skills** under [A turn](arena.md#a-turn)), so the review and Settings do not count commands.

Each contestant starts its own copy of every imported MCP server and calls it on its own, so a
server with side effects (posting to Slack, writing to a database) acts once per side, and the vote
does not undo the losing side's calls. A local server runs in the side's worktree for as long as the
engine keeps that folder open, and Windows cannot remove a folder a live process works in. So nothing
may open a side's folder before its worktree is made, and a worktree's folder is closed before it is
removed. The builder adds an `ask` permission rule for each imported
server (`<server>_*`), so Ask before tools asks before every call, as Claude Code does. Without it,
Ask before tools asks only for work outside the project. Auto Accept runs them, and a rule in the
project's `opencode.json` ranks above the import. Skills in `.claude/skills` and `.agents/skills` are left out because the engine reads them
itself. A Codex plugin whose `.app.json` requires a ChatGPT app is left out of every list: its
skills drive the app's tools, which run only through OpenAI's backend, so the user has nothing to
decide. So is every plugin in the `openai-bundled`, `openai-bundled-alpha` and
`openai-primary-runtime` caches. The ChatGPT desktop app installs those (Browser, Computer Use,
Visualize, Documents, Spreadsheets and the like) and switches them on in `~/.codex/config.toml`
without asking, so neither the config entry nor the marketplace's install policy shows whether the
user chose a plugin; the marketplace name does.

The engine does not read the user's OpenCode config directory itself: a provider policy, a plugin or
an agent override there changed every battle
([what the engine leaves off](upstream-sync.md#opencode-features-agent-duel-leaves-off)). The
OpenCode row brings back MCP servers, commands, agents and skills from it (`detect/opencode.ts`),
from `$OPENCODE_CONFIG_DIR` when set, which OpenCode 2 reads in place of `~/.config/opencode`.

This row skips rulesync, whose OpenCode import refuses what OpenCode loads: one skill without
`name` and `description`, nested a folder deeper, or written as a loose `.md` file fails every
skill, and agents in subfolders are dropped. The builder copies the files as the engine's own scan finds them, with
inline `command` and `agent` entries, switched-on MCP servers and the MCP timeouts (`mcp.timeout`,
or 1.x's `experimental.mcp_timeout`) added to the generated config as written, with the same `ask`
rules. It merges `opencode.json` and `opencode.jsonc` as the engine
does, and makes relative `{file:}` paths absolute, since OpenCode resolves them against the config's
folder. Plugins, providers, provider policies, `small_model` and permissions stay out, and
imported agents and commands lose their `model`, in files and inline, since it would send their
calls to the user's own provider. An agent
from any source named after one of the engine's built-in agents (`isEngineAgent` in `plugin.ts`) is
skipped and not counted, since it would replace that agent. The row is never pending: the engine
loaded this setup before the import existed, so it stays on until the user turns it off in the
global review or Settings.

## Instruction files and your own skills

More entries switch files the engine reads in place rather than imports, so a battle carries the
user's own setup only when they chose it:

| Entry                                                | Files                                                                                    | Default                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------- |
| This project's instructions (`instructions:project`) | The `AGENTS.md`, or the `CLAUDE.md` where it has none, at the root and in each subfolder | On                      |
| Your own instructions (`instructions:global`)        | `AGENTS.md` in OpenCode's config directory, or `~/.claude/CLAUDE.md` without it          | Off                     |
| One entry per skill of your own (`skill:<name>`)     | Each skill in `~/.claude/skills` and `~/.agents/skills`                                  | On, after global review |

The instruction entries are never pending. The project entry loads until the user turns it off on
the project's settings page; the line below the composer asks only about plugins, since a project's
instructions are almost always wanted. The global entry sits switched off in the global review and
in Settings until the user turns it on, and switching it is not the global review. Each skill of the
user's own is decided as a global plugin is: pending until the global review, checked in it, then
on unless turned off, so a skill added later loads on its own. Skill ids share the global `off` and
`announced` lists with plugins. Skills in a project's `.claude/skills` and `.agents/skills` have no
switch.

The engine names a skill by its folder, finds skills nested up to six folders deep, and also reads
a top-level `.md` file as a skill (`config/plugin/skill-scan.ts` in core). The daemon's list
(`detect/personal-skills.ts`) repeats that scan so every row is a skill the engine loads; change
both together. Claude Code syncs the skills of the user's claude.ai account into
`~/.claude/skills/synced/<bucket>/`, Anthropic's own among them. Those get no row and never load,
as with the [Codex plugins the ChatGPT app installs](#what-gets-imported): the bucket's
`manifest.json` gives Anthropic's a `source` of `anthropic` or `anthropic-example`.

A subfolder's file loads mid-turn, when the agent reads a file in or below that folder
(`tool/plugin/read.ts` in core), so the switch has to stop that path too. The file arrives as a
message, so it stays in the history of a chat that loaded it before the switch went off, and that
chat's later runs still record it; check a switch in a new chat. The daemon lists the subfolder
files with `git ls-files`, and a project with only subfolder files still gets the entry.

Files a project's `opencode.json` names in `instructions` follow the project's switch. The engine
loads no other config that names any: the user's own OpenCode config stays out, and the imports carry
none.

The daemon writes each scope's switches as `agent-duel.json` into the imported folder, also when it
holds no plugins: `{ "instructions": boolean }` for a project, plus `"skills": [names]` for the
global scope. `config/imported-setup.ts` in the engine's core reads it, and the instruction and
skill discovery follow it without a restart; under `~/.claude` and `~/.agents` only the named skills
load. A missing file means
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

Imports rank below the project's own config. The engine watches the folders, so a
finished import loads without a restart. The builder replaces the files inside a folder, never the
folder itself, because the engine's watch is on the folder.

## rulesync gotchas

- Run the CLI in a child process. Its library API reads `process.cwd()`. In the packaged app that
  child is the Electron binary in Node mode, which reads its arguments differently (`LOAD_CLI` in
  `import/rulesync.ts`). Dev runs the daemon on Node, so only a packaged build shows a break here.
- Project-mode `import` of `claudecode` and `codexcli` writes its MCP file into
  `<output-root>/.rulesync/`, so with the repository as output root it writes into the repository.
  The builder copies the needed files into a staging folder and imports from there.
- One unparsable file fails the whole run. Claude Code reads agent frontmatter leniently, and
  official plugins ship descriptions strict YAML rejects. Import one feature per run, so a bad
  agent costs that plugin's agents and nothing else.
- Under `NODE_ENV=test` rulesync prints nothing, including the reason it failed. The runner clears
  it for the child.
- `${CLAUDE_PLUGIN_ROOT}/x` becomes `./x` on import, which is right for repackaging a plugin and
  wrong for running it. The builder anchors those paths at the install folder.
- rulesync pins its own zod. The root `overrides` keep the workspace on zod 4.4.3, because 4.6
  breaks the protocol's message type inference, and give rulesync its own copy.
- Bump `IMPORT_FORMAT` in `import/build.ts` whenever a build's output changes, or existing imports
  stay as the old daemon wrote them.
