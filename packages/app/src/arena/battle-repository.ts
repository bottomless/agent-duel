import type { ProjectGitState } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";
import { confirmDialog, type ConfirmDialogInput } from "@/utils/confirm-dialog";

interface ProjectGitInspection {
  state: ProjectGitState | null;
  error: string | null;
  untrustedRepository?: string;
}

export interface BattleRepositoryClient {
  inspectProjectGit(cwd: string): Promise<ProjectGitInspection>;
  initializeProjectGit(cwd: string): Promise<{ error: string | null }>;
  trustProjectGit(cwd: string): Promise<{ error: string | null }>;
}

/**
 * A battle freezes HEAD and cuts contestant worktrees from it, so a folder without a first
 * commit cannot host one. Ask before creating it: the commit lands in the user's history.
 * Resolves once the folder can host a battle and throws when it cannot, which keeps the
 * prompt in the composer.
 */
export async function ensureBattleRepository(input: {
  client: BattleRepositoryClient;
  cwd: string;
  confirm?: (dialog: ConfirmDialogInput) => Promise<boolean>;
}): Promise<void> {
  const confirm = input.confirm ?? confirmDialog;
  let inspected = await input.client.inspectProjectGit(input.cwd);
  if (inspected.state === null && inspected.untrustedRepository) {
    inspected = await trustRepository(input, confirm, inspected);
  }
  if (inspected.state === null) {
    throw new Error(i18n.t("battleRepository.inspectFailed", { error: inspected.error ?? "" }));
  }
  if (inspected.state === "ready") return;

  const confirmed = await confirm({
    title: i18n.t("battleRepository.title"),
    message:
      inspected.state === "not_git"
        ? i18n.t("battleRepository.notGitMessage")
        : i18n.t("battleRepository.noCommitMessage"),
    confirmLabel: i18n.t("battleRepository.confirm"),
    cancelLabel: i18n.t("common.actions.cancel"),
  });
  if (!confirmed) throw new Error(i18n.t("battleRepository.declined"));

  const initialized = await input.client.initializeProjectGit(input.cwd);
  if (initialized.error !== null) {
    throw new Error(i18n.t("battleRepository.failed", { error: initialized.error }));
  }
}

/**
 * The folder is inside a repository Git refuses: another user owns it, or its drive records no
 * owner (FAT32, exFAT). The daemon already trusts a repository at the folder itself, so this
 * one is above it, and only the user can say to trust it, as VS Code and GitHub Desktop ask.
 * Declining keeps Git's own message.
 */
async function trustRepository(
  input: { client: BattleRepositoryClient; cwd: string },
  confirm: (dialog: ConfirmDialogInput) => Promise<boolean>,
  inspected: ProjectGitInspection,
): Promise<ProjectGitInspection> {
  const confirmed = await confirm({
    title: i18n.t("battleRepository.untrustedTitle"),
    message: i18n.t("battleRepository.untrustedMessage", {
      repository: inspected.untrustedRepository,
    }),
    confirmLabel: i18n.t("battleRepository.trustConfirm"),
    cancelLabel: i18n.t("common.actions.cancel"),
  });
  if (!confirmed) return inspected;
  const trusted = await input.client.trustProjectGit(input.cwd);
  if (trusted.error !== null) {
    throw new Error(i18n.t("battleRepository.trustFailed", { error: trusted.error }));
  }
  return input.client.inspectProjectGit(input.cwd);
}
