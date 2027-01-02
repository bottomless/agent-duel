import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";

const viewerQuery =
  'query { viewer { login } repository(owner:"bottomless", name:"agent-duel") { viewerHasStarred } }';
const eligible = z.object({
  data: z.object({
    viewer: z.object({ login: z.string().min(1) }),
    repository: z.object({ viewerHasStarred: z.literal(false) }),
  }),
});

async function runGh(args: string[]): Promise<string> {
  // Use the local CLI login, never a workspace or automation token.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_HOST: "github.com",
  };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_DEBUG;
  const { stdout } = await promisify(execFile)("gh", ["api", "--hostname", "github.com", ...args], {
    cwd: homedir(),
    env,
    timeout: 6000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
  });
  return stdout;
}

export function createGitHubStar(run = runGh) {
  async function check(): Promise<string | null> {
    try {
      const output = await run(["--include", "graphql", "-f", "query=" + viewerQuery]);
      const [headers, body] = output.split(/\r?\n\r?\n/);
      // A successful read alone doesn't prove write access. Skip unknown scopes.
      const scopes = headers.match(/^x-oauth-scopes: *(.+)$/im)?.[1].split(/,\s*/);
      if (!scopes?.some((scope) => scope === "repo" || scope === "public_repo")) return null;
      return eligible.parse(JSON.parse(body)).data.viewer.login;
    } catch {
      // Missing gh, offline, signed out or already starred: keep the ordinary thank-you.
      return null;
    }
  }
  return {
    check,
    async add(login: string): Promise<boolean> {
      if (!login || (await check()) !== login) return false;
      try {
        await run(["--method", "PUT", "user/starred/bottomless/agent-duel"]);
        return true;
      } catch {
        return false;
      }
    },
  };
}
