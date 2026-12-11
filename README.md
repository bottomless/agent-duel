<p align="center">
  <img src="docs/images/logo.png" width="64" height="64" alt="Agent Duel logo">
</p>

<h1 align="center">Agent Duel</h1>

<p align="center">A desktop app for head-to-head coding agent battles, with frontier models and free inference. Pick the winning agent and continue from its work.</p>

<p align="center">
  <a href="https://agentduel.com">Website</a> · <a href="https://agentduel.com/leaderboard">Leaderboard</a>
</p>

<p align="center">
  <a href="https://agentduel.com/download/mac?from=readme"><img src="docs/images/download-macos.svg" width="268" height="84" alt="Download for macOS · Apple silicon"></a>
  <a href="https://agentduel.com/download/windows?from=readme"><img src="docs/images/download-windows.svg" width="268" height="84" alt="Download for Windows · 64-bit"></a>
  <a href="https://agentduel.com/download/linux?from=readme"><img src="docs/images/download-linux.svg" width="268" height="84" alt="Download for Linux · x64 AppImage"></a>
</p>

<p align="center">
  Free to use. Inference included.
  <br>
  <sub>v0.4.0-beta.29 · <a href="https://github.com/bottomless/agent-duel/releases/tag/v0.4.0-beta.29">Release notes</a></sub>
</p>

## How a battle works

**1. One prompt.** You describe a coding task once.

<p align="center">
  <img src="docs/images/battle-steps/1-prompt.png" width="700" alt="The composer with Battle on and a prompt to add a shield power-up">
</p>

**2. Two models, drawn at random.** Both get the same prompt, tools and system prompt, and each works in its own copy of your repo. Sides are random, so A and B carry no meaning.

<p align="center">
  <img src="docs/images/battle-steps/2-agents.png" width="700" alt="Agent A and Agent B working side by side">
</p>

**3. Compare the results.** Read the Difference summary, open Files changed for the code, and try each version with Preview.

<p align="center">
  <img src="docs/images/battle-steps/3-compare.png" width="700" alt="The Difference summary tab open, with Files changed beside it, describing how each agent built the shield">
</p>

**4. Vote.** Keep one result or call a tie, before either model is named.

<p align="center">
  <img src="docs/images/battle-steps/4-vote.png" width="700" alt="Choose A, Tie and Choose B">
</p>

**5. Both models named.** You see which model wrote each result, and the one you kept is applied to your repo.

<p align="center">
  <img src="docs/images/battle-steps/5-result.png" width="700" alt="The result line: GLM 5.3 FlashX Won vs Grok 4.6, Show battle">
</p>

## Demo

<table align="center"><tr><td width="700">

https://github.com/user-attachments/assets/44253e54-28db-4390-9746-d9072a8efa23

</td></tr></table>

## Current models

Each battle draws its two models from this list:

<a href="https://agentduel.com/leaderboard">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://agentduel.com/readme/current-models-dark.svg">
    <img src="https://agentduel.com/readme/current-models.svg" alt="Current Agent Duel models — open the leaderboard for details">
  </picture>
</a>

See how they rank on the [leaderboard](https://agentduel.com/leaderboard).

## Architecture

**What runs where.** Everything runs on your machine except model calls:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
    <img src="docs/images/architecture.svg" width="560" alt="On your machine: Electron UI, then the local daemon, then the local Arena runtime, then local repositories and agents. Model calls go through Agent Duel cloud to OpenRouter in the official download, or straight to OpenRouter with your key in a bring-your-own-key (BYOK) build.">
  </picture>
</p>

The desktop app includes the interface (Electron UI), the daemon, and the Arena runtime. Agent Duel has no hosted web version.

**Your data.** Your battle history is stored on your machine, in the `$PASEO_HOME` folder (`~/.paseo` by default). The official download also shares battle data with Agent Duel's cloud service. [docs/arena.md](docs/arena.md) lists what it sends and what stays local.

**The cloud service.** The official download uses Agent Duel's cloud service for sign-in, model draw, and model calls. The cloud service is closed source and isn't part of this repository.

**Desktop shell and daemon.** Agent Duel is built on [Paseo](https://github.com/getpaseo/paseo), which provides the Electron desktop app and the local daemon that manages your chats and agents. The app's interface uses the daemon as its only backend.

**The battle.** Agent Duel brings the battle: blinded agents, side-by-side comparison, and a vote that carries the winning result into your chat and repository. It runs every battle on your machine with its own engine, the Arena runtime, with [OpenCode](https://github.com/anomalyco/opencode) as the agent harness.

**More detail.** Read [docs/architecture.md](docs/architecture.md) for the complete system design and [docs/arena.md](docs/arena.md) for how the Arena runtime runs a battle.

## Developing Agent Duel

### Local setup

Local development requires no sign-in, and battles run on your own OpenRouter key. Local votes don't count toward the [leaderboard](https://agentduel.com/leaderboard).

#### Requirements

- macOS, Linux, or Windows ([Windows setup](docs/development.md#windows))
- Node.js 22 with npm
- Bun 1.4.4
- An OpenRouter API key

#### Quick start

From the repository root, install dependencies, then start the desktop stack in bring-your-own-key mode:

```bash
npm install
npm run dev:desktop -- --byok
```

`npm run dev:desktop` installs the Arena runtime (`arena-backend`) with Bun, then starts the local daemon, the Expo dev server for the app's interface, and Electron. It stores its chats, battles, and settings in `.dev/paseo-home` instead of `~/.paseo`, so they stay separate from the released app's.

When the terminal shows `[dev] healthy:`, the app is ready. Paste your OpenRouter key in Settings.

More detail:

- [docs/development.md](docs/development.md): worktrees, running several instances, Playwright testing, logs, and more
- [docs/deployment.md](docs/deployment.md#build-the-macos-desktop-application): packaging your own macOS build, with Agent Duel sign-in or on your own OpenRouter key

#### Troubleshooting

- If the Arena runtime install fails, run `bun --version` and make sure it shows 1.4.4.
- If a dependency is missing after a pull, run `npm install` again.
- If a port is busy, unset any port you've set yourself (`PASEO_LISTEN`, `EXPO_PORT`, or `PASEO_ELECTRON_REMOTE_DEBUGGING_PORT`) so `npm run dev:desktop` can pick a free port.
- Check `.dev/paseo-home/daemon.log` for daemon failures and `.dev/paseo-home/engine.log` for battle failures.

### Repository map

- `arena-backend/packages/opencode`: the local Arena runtime and the OpenCode fork it runs on, compiled into the desktop app
- `arena-backend/packages/arena-service`: battle routes shared with Agent Duel's cloud service (model draw, model proxy, comparison)
- `packages/desktop`: the Electron app, which starts and supervises the daemon and handles packaging
- `packages/app`: the app's interface, shared by the local desktop and browser builds
- `packages/server`: the local daemon, its WebSocket API, and agent lifecycle
- `packages/protocol` and `packages/client`: the wire protocol between the interface and the daemon, and the client SDK
- `packages/cli`: the daemon's command-line tool, bundled with the desktop app
- `packages/relay`: optional remote-access transport inherited from Paseo

### Common commands

```bash
npm run dev:desktop -- --byok        # Complete local desktop stack on your OpenRouter key
npm run dev                          # Local daemon only
npm run dev:app                      # Browser build of the app's interface; needs npm run dev running
npm run build:server                 # Build the daemon, CLI, and shared packages
npm run typecheck
npm run lint
npm run format
```

### Contributing

Contributions are welcome.

- [CONTRIBUTING.md](CONTRIBUTING.md): how to set up, make changes, and open a pull request
- [SUPPORT.md](SUPPORT.md): questions and help
- [SECURITY.md](SECURITY.md): reporting security issues
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): standards of behavior and how they're enforced

## License

Agent Duel is a fork of [Paseo](https://github.com/getpaseo/paseo) and includes a vendored fork of [OpenCode](https://github.com/anomalyco/opencode) in `arena-backend/`, so its licensing follows from both:

- The combined application is AGPL-3.0-or-later. See [LICENSE](LICENSE).
- New original contributions are Apache-2.0. See [LICENSE-APACHE](LICENSE-APACHE) and the [contribution licensing policy](CONTRIBUTING.md#license).
- Inherited OpenCode material in `arena-backend/` retains its MIT license and notices. See [arena-backend/LICENSE](arena-backend/LICENSE).
- Existing and third-party material retains its applicable licenses.

We plan to move the application to Apache-2.0 after rebasing onto Apache-licensed Paseo and clearing any remaining AGPL-only material.

[NOTICE](NOTICE) has the full licensing and attribution details.
