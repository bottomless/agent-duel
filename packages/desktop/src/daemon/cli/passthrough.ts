import { pathToFileURL } from "node:url";
import { resolvePassthroughCliEntrypoint } from "./entrypoints.js";

const DESKTOP_CLI_ENV = "PASEO_DESKTOP_CLI";
// Launch arguments added by the OS or an installer, not CLI input. The Windows installer reopens the
// app with --updated after an in-app update; treating it as CLI input would exit the relaunch at once.
// Chromium switches (the Wayland, GPU and IME ones Linux users pass) are launch arguments too.
const IGNORED_ARG_PREFIXES = [
  "-psn_",
  "--class=",
  "--no-sandbox",
  "--remote-debugging-port=",
  "--updated",
  "--ozone-platform",
  "--enable-features=",
  "--disable-features=",
  "--disable-gpu",
  "--use-gl=",
  "--enable-wayland-ime",
  "--wayland-text-input-version=",
  "--password-store=",
  "--gtk-version=",
  "--force-device-scale-factor=",
  "--use-angle=",
];

export type PassthroughCliRunner = (argv: string[]) => Promise<number>;

export function parsePassthroughCliArgs(input: {
  argv: string[];
  isDefaultApp: boolean;
  forceCli: boolean;
}): string[] | null {
  const startIndex = input.isDefaultApp ? 2 : 1;
  const effective: string[] = [];

  // Launch switches only come before the CLI command. Once the command or "--" is reached, every
  // remaining argument belongs to the CLI, so a prompt such as "--disable-gpu causes a black screen"
  // is never stripped.
  let inCliArgs = false;
  for (const arg of input.argv.slice(startIndex)) {
    if (!inCliArgs && IGNORED_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
      continue;
    }
    inCliArgs = true;
    effective.push(arg);
  }

  if (input.forceCli) {
    return effective;
  }

  return effective.length > 0 ? effective : null;
}

export function parsePassthroughCliArgsFromArgv(argv: string[]): string[] | null {
  return parsePassthroughCliArgs({
    argv,
    isDefaultApp: process.defaultApp,
    forceCli: process.env[DESKTOP_CLI_ENV] === "1",
  });
}

async function importPassthroughCliRunner(): Promise<PassthroughCliRunner> {
  const entrypoint = resolvePassthroughCliEntrypoint();
  const imported = (await import(pathToFileURL(entrypoint).href)) as {
    runCli?: unknown;
  };
  if (typeof imported.runCli !== "function") {
    throw new Error(`Passthrough CLI entrypoint did not export runCli: ${entrypoint}`);
  }
  return imported.runCli as PassthroughCliRunner;
}

export async function runPassthroughCli(
  args: string[],
  options: { runCli?: PassthroughCliRunner } = {},
): Promise<number> {
  const runCli = options.runCli ?? (await importPassthroughCliRunner());
  return await runCli(args);
}
