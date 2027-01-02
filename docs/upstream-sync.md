# Upstream sync

Agent Duel merges upstream [OpenCode](https://github.com/anomalyco/opencode) into `arena-backend/`
once a week. Paseo syncs have stopped ([Paseo](#paseo)).

## Cadence

Sync once a week, to OpenCode's newest release tag. Upstream lands several hundred commits a week;
v2.2.6 to v2.3.2 (568 commits over 12 days) left 8 source files and 2 tests to resolve by hand. When
you are more than one release behind, go straight to the newest tag. Stepping through the tags in
between conflicts on the same files at every step.

## How the history fits

`arena-backend/` is a subtree of OpenCode. [#184](https://github.com/bottomless/agent-duel/pull/184)
joined the histories with a one-time `-s ours` merge of upstream v2.0.32, and every sync since merges
an upstream tag with `-X subtree=arena-backend`. The merge base is the last synced upstream commit, so
a merge sees only upstream's new commits.

Release tags sit on release branches. The merge base is the previous tag's parent on upstream's
`dev`, so every kept `package.json` conflicts on its `version` line. The cleanup script resolves
those.

## Run it

1. Cut a worktree from the current `origin/main` on `chore/opencode-v<version>`. Use the Bun version
   pinned in `arena-backend/package.json`; another Bun rewrites `bun.lock`.
2. Fetch the new tag and the previous one, then merge without committing:

   ```bash
   git fetch --no-tags https://github.com/anomalyco/opencode refs/tags/v<previous>:refs/oc/v<previous> refs/tags/v<version>:refs/oc/v<version>
   git -c merge.conflictStyle=zdiff3 merge -X subtree=arena-backend -X no-renames --no-commit refs/oc/v<version>
   ```

   Without `-X no-renames`, git pairs the upstream packages we deleted with our own packages as
   renames and moves upstream files into the engine. The cost: when upstream renames a file we
   patched, the merge shows it as changed by us and deleted upstream, plus a clean add, and you port
   the patch to the new file by hand.

3. Run `scripts/opencode-sync-cleanup.sh`, with `--dry-run` first to preview. It deletes what
   upstream ships outside the keep-list, resolves the `package.json` conflicts that are only the
   version line, and prints the conflicts left. A path it reports as not on the known-removed list is
   a new upstream package or root file: decide whether we ship it, and add it to the keep-list or the
   known-removed list in the script.
4. Resolve the rest ([rules](#resolving-conflicts)). Rerun the script once the root `package.json`
   is resolved; its last check lists kept packages that depend on a package we don't ship.
5. Take our `bun.lock` (`git checkout --ours arena-backend/bun.lock`) and run `bun install` in
   `arena-backend` to add upstream's dependency changes. `bunfig.toml` installs only versions
   published at least three days ago, so a newer upstream dependency goes in
   `minimumReleaseAgeExcludes` (v2.3.2's `@opencode/pty` packages). `bun install --frozen-lockfile`
   must pass afterwards.
6. Set `version` in `arena-backend/packages/opencode/package.json` to the tag. Battle records carry
   it as the OpenCode version ([deployment](deployment.md)).
7. Commit the merge locally as `chore(arena-backend): merge upstream OpenCode v<version>` and check
   that no vendor patch was lost ([below](#check-the-vendor-patches)).
8. Test it ([below](#test-it)).
9. Open the PR. Its body lists what we took, the upstream changes that needed work on our side, and
   what we left off.

## Resolving conflicts

- Battle behavior belongs in `packages/opencode/src/arena/`. A change to one of upstream's packages
  (Core, server, plugin, util) is a vendor patch that every sync has to carry. Keep it small, put it
  in a module of its own where you can (`core/src/session/subagent-hold.ts`), and mark it with an
  `Agent Duel vendor patch:` comment that says why.
- Keep upstream's structure and re-apply our change on top. Do not revert an upstream refactor to
  make an old patch apply.
- When upstream fixed what a patch did, take upstream's version and drop the patch.
- On a conflict, `arena-backend/AGENTS.md`, `README.md` and `.oxlintrc.json` keep our side. Merge
  `package.json` and `bunfig.toml` by hand. Resolve `.gitattributes` first if it conflicts: its
  markers make every git command warn.
- Keep both sides' tests.

### Check the vendor patches

Right after the merge commit, compare the files we changed in upstream's packages before and after
it:

```bash
P=(packages/core packages/server packages/plugin packages/util packages/schema)
git diff --name-only refs/oc/v<previous> HEAD^1:arena-backend -- "${P[@]}" > before.txt
git diff --name-only refs/oc/v<version> HEAD:arena-backend -- "${P[@]}" > after.txt
comm -23 before.txt after.txt
```

Each file it prints carried a patch before the merge and matches upstream after it. Account for
each one: the patch moved, upstream absorbed it, or a resolution dropped it.

## What a clean merge still breaks

Typecheck and the engine tests catch API breaks. These need a read of upstream's changes and a
battle:

- **Message IDs.** The vote graft gives the winner's messages new IDs, so upstream state that points
  at a message by ID breaks after a vote. v2.2.6's compaction `keepID` lost the prompt of a turn that
  compacted mid-turn. Check every new field that holds a message ID.
- **New synthetic messages.** Contestants and retries are forks of the chat, and the graft copies
  their messages into it. Check what upstream adds to a session on its own (v2.3.2's fork notice,
  v2.6.7's note after an empty reply).
- **Stored wake-ups.** Since v2.6.7 a session's row keeps whether it owes a run (`doorbell`), and any
  later `poke` starts it. Arena holds a stopped session with `SubagentHold`, which must also keep the
  doorbell from ringing (`wake: false` on what it admits). Skipping only the wake left the run stored,
  and moving the idle session would have started a paid run nobody asked for.
- **Slash commands.** Arena captures what a command sends through `ctx.session`
  (`core/src/command-capture.ts`, `plugin/host.ts`). A command that reaches the session any other way
  sends its prompt outside the battle. A command whose text names no file and runs no shell needs
  `portable: true`, or its errors show on a side instead of in the composer. Check new built-in
  commands, and the goal plugin's own writes (`capture` and `GoalHold` in `plugin/goal.ts`). v2.6.7
  clears a goal whose message was withdrawn, before Arena puts back the goal it replaced.
- **New defaults.** Upstream turns on features that change a battle (v2.3.2's background
  compaction). Compare the requests a contestant sends before and after the sync: the tools, the
  system prompt, the messages, and any request after the turn. A flag that leaves
  `ConfigFlag.registry` is on for everyone, and `engineFlags` no longer reaches it: v2.7.0 did that
  to six. Diff the registry on each sync and decide each missing flag as a new default.
- **The request path.** Arena's transport and deadlines depend on how Core sends an SDK request.
  v2.6.1 moved every request into the AI package's executor and removed Core's `providerFetch`;
  with the deadlines left where they were, their errors no longer read as transport failures and
  the idle retry stopped, while typecheck stayed green. After a sync that touches
  `core/src/aisdk.ts` or `ai/src/route/`, stall a stub stream and check for **Continuing after model
  timeout**.
- **Renamed error reasons.** A check on an error's `_tag` compiles against a tag that still exists
  and turns false. v2.6.1 moved context overflow from `InvalidRequest` to `ContextOverflow`, which
  turned every Arena compaction into an overflow summary until the check followed. Grep `_tag`
  checks in `arena/` and the vendor patches.
- **Blinding.** A new part or message field can carry the model's identity. Add it to
  `PRIVATE_KEYS` in `packages/opencode/src/arena/v2-privacy.ts` (v2.2.6's `native`;
  [blinding](arena.md#blinding)).
- **Processes.** A side's commands, servers and subagents end with it: the loser's on the vote, the
  winner's on the next send, both on Stop. In v2.3.2 shells moved into a pty daemon that outlived the
  side's Location.
- **When a side finishes.** The vote waits for both sides to finish. Work upstream lets outlive a
  tool call (a background command, a subagent) has to join that wait or be dropped on purpose
  ([a turn](arena.md#a-turn)). v2.3.2 moved a timed-out command to the background, and the side
  ended before its result arrived. The opposite also happens: v2.7.0 keeps a subagent's job running
  until its background commands end, so a dev server left for Preview would have held its side for
  the five-hour child limit.
- **The test harness.** A service an upstream tool starts reading breaks every engine test that
  builds that tool (v2.3.2's write tools read Config and Flag).
- **The read tool's file reads.** `ReadTool.Observer` in `core/src/tool/plugin/read.ts` (vendor
  patch) wraps the `Files` the tool reads through, so the research snapshot records the bytes a
  contestant's read took from the file (the `reads` artifact in [arena.md](arena.md)). It sees only reads
  that go through `ReadToolFileSystem.read(target.environment.files, …)`. If upstream reads a file
  another way (a new stream API, a cache, a second code path for media), those reads go unrecorded
  with no error. After a sync, read an authorized input file in a battle and check that the side's
  `reads` archive holds its bytes with `complete: true`.

## Test it

1. `npm run build:server`, `npm run typecheck` and `npm run lint`, then CI's engine typecheck from
   `arena-backend`:
   `bun turbo typecheck --filter=opencode --filter=@opencode/core --filter=@agent-duel/arena-service`.
2. Run every `packages/opencode/test/arena/*.test.ts` file one at a time
   ([testing](testing.md#running-tests-locally)), on the branch and in a worktree of `main`, each
   file's output to its own log, and compare the pass and fail counts. Some fail on `main` already. A
   hand-picked list missed three broken files in v2.3.2. Also run Core's tests for the Core files you
   resolved.
3. Compile the engine with `npm --prefix packages/desktop run build:arena-runtime`, which writes
   `packages/desktop/dist/arena/agent-duel-arena`. `npm run dev:desktop` runs the engine from source,
   so a bundling bug shows only in a compiled engine: v2.2.6's crashed at start on every platform
   after passing every source run.
4. Run the desktop stack on the compiled engine with stubbed models ([QA](qa.md)):

   ```bash
   PASEO_ARENA_BACKEND_EXECUTABLE="$PWD/packages/desktop/dist/arena/agent-duel-arena" \
     XDG_DATA_HOME="$PWD/.dev/paseo-home/xdg-data" \
     OPENCODE_ARENA_BUILD_SHA="$(git rev-parse HEAD)" \
     npm run dev:desktop
   ```

   The engine refuses a database outside the dev home, and a compiled engine cannot read the commit
   from git. Check a battle with a background command (the loser's process ends on the vote, the
   winner's on the next send), a background build the side waits for, a second turn and vote, Stop
   during a command, a reply with Battle off, a relaunch that restores the chat, and each
   contestant's request (the same tools, nothing new from upstream).

5. A few battles on real models. Test on Windows too when the sync touches shells or processes:
   Windows runs shells without the pty daemon.

## Land it

Never squash a sync. A squash drops upstream's parent, and the next merge would replay all upstream
history since v2.0.32. The `main` ruleset allows only squash merges, so a sync lands by
fast-forward:

1. Merge `main` into the branch. Do not rebase it: the branch holds upstream's commits, and
   rewriting them needs a force push.
2. Push, wait for CI, and get the review. The push in step 3 skips the PR's required review.
3. `git push origin <branch head>:main`, without `--force`. Git refuses it if `main` moved; merge
   `main` again and retry. GitHub marks the PR merged once `main` reaches its head.

CodeQL flags upstream's own code on each sync. Leave those alerts; a fix there is a vendor patch
every sync has to carry. GitHub's generated release notes came out empty for beta.21, which carried
two fast-forwarded syncs; write such a release's PR list by hand. After the sync lands, update the
OpenCode version in the hosted leaderboard's FAQ.

## OpenCode features Agent Duel leaves off

Record each decision against an upstream feature here, with where it is cut.

| Feature                                                                 | Decision                                                                                                                                                                                                                                                                                                                                                                | Where it is cut                                                                                                                                                                                        |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fork notice (v2.3.2)                                                    | Off; it tells a contestant another copy may be running, and the graft would copy it into the chat (2026-11-19)                                                                                                                                                                                                                                                          | `core/src/plugin/internal.ts` (vendor patch)                                                                                                                                                           |
| Background compaction on by default (v2.3.2)                            | Off, even when config turns it on; it would be a paid request after the turn, a project's opencode.json can come from a contestant's winning edit, and Arena compacts on its own ceiling (2026-11-27)                                                                                                                                                                   | `compaction` in `core/src/config/plugin/observers.ts` (vendor patch)                                                                                                                                   |
| CLAUDE.md fallback (v2.3.2)                                             | Only with imports, where the user's switches decide ([instruction files](agent-plugins.md#instruction-files-and-your-own-skills)); off otherwise (2026-11-25)                                                                                                                                                                                                           | `routeOptions` in `opencode/src/server/server.ts`; `core/src/config/imported-setup.ts` and its readers (vendor patch)                                                                                  |
| Experimental flags (full Code Mode, machines, artifacts, …)             | Off, even when `experimental` or `all_flags` in config turns them on; a project's opencode.json can come from a contestant's winning edit, and the flags change what contestants can do (2026-11-27)                                                                                                                                                                    | `engineFlags` in `opencode/src/server/server.ts`                                                                                                                                                       |
| Automations on by default (v2.4.0)                                      | Off unless config turns them on, and never a contestant tool; a contestant could schedule work outside its turn, and no screen shows it (2026-11-27)                                                                                                                                                                                                                    | `core/src/automation.ts`, `core/src/tool/plugin/automation.ts` (vendor patch); contestants lose the `automation` tools and `opencode.list_mcp_events` in `opencode/src/arena/engine-runtime/plugin.ts` |
| Image and video generation (video since v2.4.0), `classify` (v2.5.1)    | Not a contestant tool; it runs on the image, video or decision models of the user's own OpenCode sign-ins or API keys, billed to them and outside the Arena proxy (2026-11-26, `classify` 2026-12-10)                                                                                                                                                                   | `opencode/src/arena/engine-runtime/plugin.ts`                                                                                                                                                          |
| `cd` and `machine` tools (v2.4.0)                                       | Not a contestant tool; the `machines` flag that adds them can be turned on by config, and they work outside the side's worktree (2026-11-27)                                                                                                                                                                                                                            | `opencode/src/arena/engine-runtime/plugin.ts`                                                                                                                                                          |
| Plugins updating on their own (v2.4.0)                                  | Off; they are only marked outdated, since an update lands in every location at once and both sides of a battle would switch mid-turn (2026-11-27)                                                                                                                                                                                                                       | `core/src/plugin/supervisor.ts` (vendor patch)                                                                                                                                                         |
| Plugin removal in config (`-<id>`, `-*`)                                | Skips Arena's engine and web search plugins and the compaction settings, which hold the battle restrictions; a project's opencode.json can come from a contestant's winning edit (2026-12-03)                                                                                                                                                                           | `core/src/plugin/supervisor.ts` keeps the host's own plugins, `core/src/plugin/internal.ts` the compaction settings (vendor patch)                                                                     |
| Web search provider in config (`websearch`)                             | Ignored, `false` included; searches always go through Arena's backend, which keeps search and its rate limit in our hands, and a project's opencode.json can come from a contestant's winning edit (2026-12-04)                                                                                                                                                         | `websearch` in `core/src/config/plugin/observers.ts` (vendor patch)                                                                                                                                    |
| Provider policy and settings in config                                  | Never removes or rewrites the `arena` provider; every chat and battle runs on it, and a user's OpenCode config listing only their own providers failed every side with "Model unavailable" (2026-12-07)                                                                                                                                                                 | `core/src/config/plugin/policy.ts` and `core/src/config/plugin/provider.ts` (vendor patch)                                                                                                             |
| Providers other than Arena's                                            | Removed from the engine's catalog; a key in the user's shell environment or an OpenCode sign-in in the shared `auth.json` connected them, and tools that run on any model of a type billed the user outside Arena's proxy. A provider a project's opencode.json defines still loads, since it registers after Arena's plugin; the per-tool blocks cover it (2026-12-10) | `opencode/src/arena/engine-runtime/plugin.ts`                                                                                                                                                          |
| Bundled models.dev model list                                           | Not loaded; Arena removes every provider in it, and the parsed list held about 65 MB for the engine's life. A provider a project's opencode.json defines no longer learns its key variable from the list, so the project names it in `env` (2026-12-11)                                                                                                                 | `snapshot: false` in `routeOptions`, `opencode/src/server/server.ts`                                                                                                                                   |
| The user's own, system, MDM and Group Policy config                     | Never loaded; settings and plugins there changed every battle. The daemon imports its MCP servers, commands, agents and skills behind a switch ([imports](agent-plugins.md#what-gets-imported)) (2026-12-08)                                                                                                                                                            | `userConfig` in `core/src/config/discovery.ts` (vendor patch), set in `routeOptions` in `opencode/src/server/server.ts`                                                                                |
| Well-known organization config                                          | Off; an organization's remote config and plugins would reach battles (2026-12-08)                                                                                                                                                                                                                                                                                       | `noWellKnown` in `opencode/src/server/server.ts`                                                                                                                                                       |
| Project config above the project root                                   | Not loaded; the walk stops at the project root, as instruction files do, so `~/opencode.json` and parent folders stay out (2026-12-08)                                                                                                                                                                                                                                  | `discover` in `core/src/config/discovery.ts` (vendor patch)                                                                                                                                            |
| A battle side's own config                                              | Not loaded; a side loads its checkout's `opencode.json` and `.opencode`, since a contestant could write a plugin into its worktree and the engine would run it mid-battle (2026-12-08)                                                                                                                                                                                  | `slots` in `core/src/config/discovery.ts` (vendor patch), `engineSlots` in `opencode/src/server/server.ts`                                                                                             |
| `OPENCODE_*` variables from the user's shell                            | Dropped before the engine starts, except `OPENCODE_ARENA_*`, `OPENCODE_CONFIG_DIR` (its config stays out, its AGENTS.md follows the global switch) and an `OPENCODE_DB` inside `PASEO_HOME`; `OPENCODE_ARENA=0` turned Arena off, and a relative `OPENCODE_DB` or `OPENCODE_DISABLE_CHANNEL_DB` opened stock OpenCode's database (2026-12-08)                           | `withoutInheritedOpenCodeEnv` in `packages/server/src/server/agent/providers/opencode/server-manager.ts`                                                                                               |
| Running a command the shell scanner cannot read (v2.4.0)                | Contestants run it after the battle check reads what it can, and the shell rejects broken shell with its own error (2026-12-04, #323); with Battle off it asks under Ask before tools (2026-11-27)                                                                                                                                                                      | `opencode/src/arena/engine-runtime/plugin.ts`; redirect targets from `Redirect` in `core/src/shell/scan.ts`, for Bash and PowerShell (vendor patch)                                                    |
| Approval and save policies (v2.4.4)                                     | Off; config cannot set `experimental.tool.auto` or `experimental.permission.save`. A project's opencode.json can come from a contestant's winning edit, and a contestant cannot be asked for approval (2026-12-03)                                                                                                                                                      | `statements` in `core/src/managed-policy.ts` (vendor patch)                                                                                                                                            |
| OpenCode Console connection (v2.0.32)                                   | Off; it sent the user's OpenCode key to the Console each minute; org rules could reach battles (2026-11-25)                                                                                                                                                                                                                                                             | `core/src/plugin/internal.ts` (vendor patch)                                                                                                                                                           |
| Keeping 25 finished commands per folder                                 | Forgotten once Arena lets a folder go; opencode-pty holds a thread and about 350 KB for each, and contestant folders come and go with every battle (2026-12-11)                                                                                                                                                                                                         | `forgetFinished` in `core/src/shell.ts` (vendor patch), called from `opencode/src/project/instance-store.ts`                                                                                           |
| MCP connection sharing (v2.5.1)                                         | Off, whatever a config's `pool` says; both sides of a battle run in one engine, so a shared connection would carry one side's MCP session into the other side and the user's other chats (2026-12-10)                                                                                                                                                                   | `makeEntry` in `core/src/mcp/index.ts` (vendor patch)                                                                                                                                                  |
| Google AI plan provider (always loaded since v2.5.1)                    | Off; it signs in with the user's Google plan, which Arena never routes to (2026-12-10)                                                                                                                                                                                                                                                                                  | `core/src/plugin/internal.ts` (vendor patch)                                                                                                                                                           |
| Gateway model discovery (v2.6.0)                                        | Off; a provider's `discovery` in a project's `opencode.json` would send the key or environment variables the project names to the address it gives, at startup (2026-12-17)                                                                                                                                                                                             | `core/src/plugin/internal.ts` (vendor patch)                                                                                                                                                           |
| Gateway and local-server providers (v2.7.0)                             | Off; every chat runs on Arena's provider (2026-12-31)                                                                                                                                                                                                                                                                                                                   | `core/src/plugin/internal.ts` (vendor patch)                                                                                                                                                           |
| Two levels of subagents (v2.6.0)                                        | One level, as before; `general` cannot start subagents. A second level lets each child start its own, so one side could run several times the sessions of the other (2026-12-17)                                                                                                                                                                                        | `core/src/session/subagent-depth.ts`, `core/src/plugin/agent.ts` (vendor patch)                                                                                                                        |
| 413 recovery (v2.5.1)                                                   | Off; a 413 fails the side as before, without trimming older images or summarizing. Contestants re-read the trimmed images, and on Claude each trim rewrote the whole cached prompt; it also started a paid summary before Arena's own irreducible refusal (2026-12-11)                                                                                                  | `runner/step.ts` in `core/src/session` (vendor patch)                                                                                                                                                  |
| A command's own `model`, and its subagent run by the engine             | Dropped in chats and battles; the assignment chooses the model, and a subagent command asks the model to start the subagent ([slash commands](arena.md#a-turn)) (2026-12-15)                                                                                                                                                                                            |
| Commands of a project's plugins                                         | Refused; a plugin module calls the engine from a runtime of its own, so Arena cannot capture what its command sends and it would bypass the battle (2026-12-15)                                                                                                                                                                                                         |
| Code Mode's `opencode://` API (v2.7.0)                                  | Off; a script could list, read, prompt and delete any session in the engine, the other side's included, past the server's `boundary` (2026-12-31)                                                                                                                                                                                                                       | `noCodeModeApi` in `opencode/src/server/server.ts`                                                                                                                                                     |
| A subagent's report waiting for its background commands (v2.7.0)        | Off; it reports when its turn ends, as before, and again if a command wakes it. A dev server left for Preview never ends, so its side could not finish (2026-12-31)                                                                                                                                                                                                     | `childReportsWithoutCommands` in `opencode/src/server/server.ts`                                                                                                                                       |
| Side threads, saved tool state (`side_threads`, `tool_updates`, v2.7.0) | Off with the other experimental flags (2026-12-31)                                                                                                                                                                                                                                                                                                                      | `engineFlags` in `opencode/src/server/server.ts`                                                                                                                                                       |

## Paseo

Paseo syncs stopped after [#210](https://github.com/bottomless/agent-duel/pull/210), which merged
Paseo's `main` up to `68818067f2` on 2026-11-13. Port a Paseo fix by hand when you need it.
`scripts/upstream-sync.mjs` still holds the lists that sync used.

Before porting from Paseo, check the features Agent Duel declined:

| Feature                                                       | Decision                                                                              | Where it is cut                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Send behavior setting                                         | Enter steers a running turn, Cmd/Ctrl+Enter queues; no setting (2026-10-24)           | `packages/app/src/composer/index.tsx`                                                                         |
| Provider account usage                                        | Not shown; Agent Duel does not use local subscriptions (2026-10-24)                   | `components/context-window-details.tsx`; the sidebar's Usage item has no setting to turn it on                |
| Sidebar head rows (New workspace, History, Search, Schedules) | Agent Duel's head (Home, Chats, Archived) stays                                       | `components/sidebar/sidebar-nav-rows.tsx` renders plugin items only                                           |
| `changes_tree` tab                                            | Hidden; the side panel's Changes keeps the list with its optional tree (2026-10-24)   | nothing opens it; the side panel launcher and `+` menu open `changes`                                         |
| Terminal profiles in the tab launcher                         | No profile UI                                                                         | `workspace-tabs/launcher/index.tsx`                                                                           |
| Host filters (plugin screens, Usage, label manager)           | One host                                                                              | removed from those screens                                                                                    |
| Workspace diff pill above the composer                        | Not shown; the checkout's diff is neither contestant's work (2026-11-10)              | `panels/agent-tracks.tsx` does not render `WorkspaceDiffStatPill`; `agent-panel.tsx` reserves no space for it |
| Built-in plugins (usage sources, Antigravity, Hoplite, Muse)  | Not shipped; they require Paseo 0.9.2 or newer and failed on every start (2026-10-26) | `plugins/` is dropped; `server/plugins/builtin/index.ts` lists none                                           |
| First-run setup modal                                         | Not shipped; Agent Duel's welcome screen is the first run (2026-11-12)                | `packages/app/src/onboarding/` is dropped; startup in `app/_layout.tsx` does not wait for it                  |
| Send shortcut setting                                         | No setting; Enter steers, Cmd/Ctrl+Enter queues (2026-11-12)                          | `composer/index.tsx` passes `sendShortcut="enter"`; the Sending settings section is not here                  |
| Sidebar footer overflow menu (Usage, Hosts, Help)             | Not shipped; Agent Duel's footer icons fit the minimum sidebar width (2026-11-12)     | the overflow menu files are removed; `left-sidebar.tsx` renders Agent Duel's footer                           |
| Voice settings page                                           | Not shipped; the composer mic (dictation) keeps working as before (2026-11-13)        | `packages/app/src/screens/settings/voice/` is dropped; `HOST_SECTION_SLUGS` has no `voice`                    |
| Idle runtime release after an hour                            | Not for Arena chats; a battle waiting for a vote looks idle (2026-11-12)              | `OpenCodeV2Session.canStopRuntime` returns false in Arena mode                                                |
| Folding finished turns by default                             | Off by default; "Collapse tool calls" stays the default chat display (2026-11-12)     | `DEFAULT_CLIENT_SETTINGS.chatDisplay` in `hooks/use-settings/storage.ts`                                      |
| Chat outline (prompt minimap on the chat's left)              | Removed; it covered battle cards and read as IDE chrome (2026-11-13)                  | `agent-stream/view.tsx` neither loads nor renders it; Settings has no Chat outline switch                     |
