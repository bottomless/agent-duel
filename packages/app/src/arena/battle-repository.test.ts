import { describe, expect, it } from "vitest";
import type { ProjectGitState } from "@getpaseo/protocol/messages";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";
import { type BattleRepositoryClient, ensureBattleRepository } from "./battle-repository";

function createClient(input: {
  state: ProjectGitState | null;
  inspectError?: string;
  initializeError?: string;
}) {
  const calls: string[] = [];
  const client: BattleRepositoryClient = {
    async inspectProjectGit(cwd) {
      calls.push(`inspect:${cwd}`);
      return { state: input.state, error: input.inspectError ?? null };
    },
    async initializeProjectGit(cwd) {
      calls.push(`initialize:${cwd}`);
      return { error: input.initializeError ?? null };
    },
    async trustProjectGit(cwd) {
      calls.push(`trust:${cwd}`);
      return { error: null };
    },
  };
  return { client, calls };
}

// Git refuses the repository above the folder until the user trusts it.
function createUntrustedClient(trustError?: string) {
  const calls: string[] = [];
  let trusted = false;
  const refusal =
    "Git can't open this folder. fatal: detected dubious ownership in repository at 'F:/monorepo'";
  const client: BattleRepositoryClient = {
    async inspectProjectGit(cwd) {
      calls.push(`inspect:${cwd}`);
      return trusted
        ? { state: "ready", error: null }
        : { state: null, error: refusal, untrustedRepository: "F:/monorepo" };
    },
    async initializeProjectGit(cwd) {
      calls.push(`initialize:${cwd}`);
      return { error: null };
    },
    async trustProjectGit(cwd) {
      calls.push(`trust:${cwd}`);
      if (trustError) return { error: trustError };
      trusted = true;
      return { error: null };
    },
  };
  return { client, calls };
}

function recordConfirm(answer: boolean) {
  const dialogs: ConfirmDialogInput[] = [];
  return {
    dialogs,
    confirm: async (dialog: ConfirmDialogInput) => {
      dialogs.push(dialog);
      return answer;
    },
  };
}

describe("ensureBattleRepository", () => {
  it("does not ask when the folder already has a commit", async () => {
    const { client, calls } = createClient({ state: "ready" });
    const { dialogs, confirm } = recordConfirm(true);

    await ensureBattleRepository({ client, cwd: "/repo", confirm });

    expect(calls).toEqual(["inspect:/repo"]);
    expect(dialogs).toEqual([]);
  });

  it.each([
    ["not_git", "Agent Duel will add a Git repository here (a .git folder) with one empty commit."],
    ["no_commit", "This repository has no commits yet, so Agent Duel will add one empty commit."],
  ] as const)("asks before creating the first commit for %s", async (state, action) => {
    const { client, calls } = createClient({ state });
    const { dialogs, confirm } = recordConfirm(true);

    await ensureBattleRepository({ client, cwd: "/folder", confirm });

    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toMatchObject({
      title: "Agent Duel needs a commit",
      confirmLabel: "Create commit",
      cancelLabel: "Cancel",
    });
    // Says why a battle needs the commit, what happens to the folder, and that files stay as they are.
    expect(dialogs[0]?.message).toContain("Each agent works in its own copy of this folder");
    expect(dialogs[0]?.message).toContain(action);
    expect(dialogs[0]?.message).toContain("Your files stay as they are and aren't committed.");
    expect(calls).toEqual(["inspect:/folder", "initialize:/folder"]);
  });

  it("refuses the battle without touching the folder when the user cancels", async () => {
    const { client, calls } = createClient({ state: "not_git" });
    const { confirm } = recordConfirm(false);

    await expect(ensureBattleRepository({ client, cwd: "/folder", confirm })).rejects.toThrow(
      /^A battle needs a Git commit\.$/,
    );
    expect(calls).toEqual(["inspect:/folder"]);
  });

  it("reports a failed initialization", async () => {
    const { client } = createClient({ state: "no_commit", initializeError: "disk full" });
    const { confirm } = recordConfirm(true);

    await expect(ensureBattleRepository({ client, cwd: "/folder", confirm })).rejects.toThrow(
      "Could not create the first commit: disk full",
    );
  });

  it("reports a failed inspection without asking", async () => {
    const { client } = createClient({ state: null, inspectError: "no such directory" });
    const { dialogs, confirm } = recordConfirm(true);

    await expect(ensureBattleRepository({ client, cwd: "/gone", confirm })).rejects.toThrow(
      "Could not check the folder's Git state: no such directory",
    );
    expect(dialogs).toEqual([]);
  });

  it("asks to trust a repository Git refuses above the folder, then goes on", async () => {
    const { client, calls } = createUntrustedClient();
    const { dialogs, confirm } = recordConfirm(true);

    await ensureBattleRepository({ client, cwd: "F:/monorepo/app", confirm });

    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toMatchObject({
      title: "Git doesn't trust this repository",
      confirmLabel: "Trust repository",
      cancelLabel: "Cancel",
    });
    // Names the repository it will trust, which is not the folder the user opened.
    expect(dialogs[0]?.message).toContain("inside the repository F:/monorepo.");
    expect(dialogs[0]?.message).toContain("safe.directory");
    expect(calls).toEqual([
      "inspect:F:/monorepo/app",
      "trust:F:/monorepo/app",
      "inspect:F:/monorepo/app",
    ]);
  });

  it("keeps Git's reason and trusts nothing when the user cancels", async () => {
    const { client, calls } = createUntrustedClient();
    const { confirm } = recordConfirm(false);

    await expect(
      ensureBattleRepository({ client, cwd: "F:/monorepo/app", confirm }),
    ).rejects.toThrow("Could not check the folder's Git state: Git can't open this folder.");
    expect(calls).toEqual(["inspect:F:/monorepo/app"]);
  });

  it("reports a failed trust", async () => {
    const { client } = createUntrustedClient("could not lock config file");
    const { confirm } = recordConfirm(true);

    await expect(
      ensureBattleRepository({ client, cwd: "F:/monorepo/app", confirm }),
    ).rejects.toThrow("Could not trust the repository: could not lock config file");
  });
});
