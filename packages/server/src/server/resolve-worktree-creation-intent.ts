import type { ForgeService, PullRequestCheckoutTarget } from "../services/forge-service.js";
import type { WorktreeSource } from "../utils/worktree.js";
import { parseGitHubRepoFromRemote } from "./workspace-git-metadata.js";
import { isForeignRepositoryOwner, pickPushUrlMatchingProtocol } from "../utils/checkout-git.js";

export type WorktreeCreationIntent = Exclude<
  WorktreeSource,
  { kind: "restore" | "restore-from-base" }
>;

export interface ResolveWorktreeCreationIntentInput {
  worktreeSlug?: string;
  branchName?: string;
  refName?: string;
  action?: "branch-off" | "checkout" | "detach";
  checkoutSource?: {
    kind: "change_request";
    forge?: string;
    number: number;
    projectPath?: string;
  };
  /**
   * COMPAT(githubPrNumber): legacy GitHub checkout input retained when
   * checkoutSource shipped in v0.2.0-beta.1. Remove after 2027-01-17 once the
   * supported client floor is >= v0.2.0.
   */
  githubPrNumber?: number;
}

export interface ResolveWorktreeCreationIntentDeps {
  forge: string;
  forgeService: ForgeService;
  resolveDefaultBranch: (repoRoot: string) => Promise<string>;
  /**
   * The URL this clone's own "origin" remote actually pushes to (its pushurl, if set, else
   * its url), if resolvable. A PR's head and base can share a repo (isCrossRepository: false)
   * while that repo is still not this clone's "origin" — origin may be the user's own fork.
   * Without this, the intent assumes the PR's own non-cross-repo branch lives on "origin" and
   * silently pushes a later update to a new branch there instead of the PR's real branch. It
   * also picks which protocol (ssh vs https) to push a cross-repository branch over, matching
   * whatever origin itself pushes with.
   */
  getOriginRemoteUrl?: (repoRoot: string) => Promise<string | null>;
}

export class MissingCheckoutTargetError extends Error {
  readonly action = "checkout";

  constructor() {
    super('action "checkout" requires refName or checkoutSource');
    this.name = "MissingCheckoutTargetError";
  }
}

export class UnsupportedForgeCheckoutTargetError extends Error {
  readonly forge: string;

  constructor(forge: string) {
    super(`Checkout from change request is not supported for ${forge} yet`);
    this.name = "UnsupportedForgeCheckoutTargetError";
    this.forge = forge;
  }
}

export class CheckoutSourceForgeMismatchError extends Error {
  readonly checkoutSourceForge: string;
  readonly workspaceForge: string;

  constructor(params: { checkoutSourceForge: string; workspaceForge: string }) {
    super(
      `Checkout source is for ${params.checkoutSourceForge}, but this workspace resolved to ${params.workspaceForge}`,
    );
    this.name = "CheckoutSourceForgeMismatchError";
    this.checkoutSourceForge = params.checkoutSourceForge;
    this.workspaceForge = params.workspaceForge;
  }
}

export async function resolveWorktreeCreationIntent(
  input: ResolveWorktreeCreationIntentInput,
  repoRoot: string,
  deps: ResolveWorktreeCreationIntentDeps,
): Promise<WorktreeCreationIntent> {
  if (input.action === "detach") {
    return {
      kind: "detached",
      baseRef: input.refName?.trim() || (await resolveDefaultBranch(repoRoot, deps)),
    };
  }

  if (input.action === "branch-off") {
    return {
      kind: "branch-off",
      baseBranch: input.refName?.trim() || (await resolveDefaultBranch(repoRoot, deps)),
      branchName: input.branchName ?? input.worktreeSlug ?? "worktree",
    };
  }

  if (input.action === "checkout") {
    const changeRequest = resolveInputChangeRequest(input);
    if (changeRequest) {
      assertCheckoutSourceMatchesResolvedForge(changeRequest, deps);
      return resolvePrCheckoutIntent({
        refName: input.refName,
        changeRequestNumber: changeRequest.number,
        repoRoot,
        deps,
      });
    }

    const branchName = input.refName?.trim();
    if (branchName) {
      return {
        kind: "checkout-branch",
        branchName,
      };
    }

    throw new MissingCheckoutTargetError();
  }

  const changeRequest = resolveInputChangeRequest(input);
  if (changeRequest) {
    assertCheckoutSourceMatchesResolvedForge(changeRequest, deps);
    return resolvePrCheckoutIntent({
      refName: input.refName,
      changeRequestNumber: changeRequest.number,
      repoRoot,
      deps,
    });
  }

  if (input.refName?.trim()) {
    return {
      kind: "branch-off",
      baseBranch: input.refName.trim(),
      branchName: input.branchName ?? input.worktreeSlug ?? "worktree",
    };
  }

  return {
    kind: "branch-off",
    baseBranch: await resolveDefaultBranch(repoRoot, deps),
    branchName: input.branchName ?? input.worktreeSlug ?? "worktree",
  };
}

interface PrCheckoutIntentParams {
  refName?: string;
  changeRequestNumber: number;
  repoRoot: string;
  deps: ResolveWorktreeCreationIntentDeps;
}

function resolveInputChangeRequest(
  input: ResolveWorktreeCreationIntentInput,
): { number: number; forge?: string; projectPath?: string } | null {
  if (input.checkoutSource) {
    return {
      number: input.checkoutSource.number,
      ...(input.checkoutSource.forge ? { forge: input.checkoutSource.forge } : {}),
      ...(input.checkoutSource.projectPath
        ? { projectPath: input.checkoutSource.projectPath }
        : {}),
    };
  }
  if (input.githubPrNumber !== undefined) {
    return { number: input.githubPrNumber };
  }
  return null;
}

function assertCheckoutSourceMatchesResolvedForge(
  source: { forge?: string },
  deps: ResolveWorktreeCreationIntentDeps,
): void {
  if (source.forge && source.forge !== deps.forge) {
    throw new CheckoutSourceForgeMismatchError({
      checkoutSourceForge: source.forge,
      workspaceForge: deps.forge,
    });
  }
}

async function resolvePrCheckoutIntent(
  params: PrCheckoutIntentParams,
): Promise<Extract<WorktreeCreationIntent, { kind: "checkout-change-request" }>> {
  const { deps } = params;
  const service = deps.forgeService;
  const checkoutTarget = await resolvePrCheckoutTarget(params);
  const headRef = await resolvePrHeadRef({
    refName: params.refName,
    changeRequestNumber: params.changeRequestNumber,
    checkoutTarget,
    repoRoot: params.repoRoot,
    deps,
  });

  const canCrossRepo =
    hasCheckoutRefs(checkoutTarget) || service.supportsCrossRepoCheckoutWithoutRefs === true;
  if (checkoutTarget.isCrossRepository && !canCrossRepo) {
    throw new UnsupportedForgeCheckoutTargetError(deps.forge);
  }

  // The PR can be "same-repo" from the forge's own point of view (its head and base share
  // one repo) while that repo is still not this clone's "origin" — "origin" here may be the
  // user's own fork of the repo that hosts the PR. Treat that case as cross-repository too,
  // or the branch gets tracked against an "origin" that never has it. Compare owners only,
  // not the full repo path: a rename or move keeps the same owner, and a plain push to
  // origin already reaches it there, while a genuinely different owner (such as a fork)
  // does not.
  const originUrl = (await deps.getOriginRemoteUrl?.(params.repoRoot)) ?? null;
  const originRepositoryIdentity = originUrl ? parseGitHubRepoFromRemote(originUrl) : null;
  const headRepositoryIdentity = resolveHeadRepositoryIdentity(checkoutTarget);
  const isForeignToOrigin = isForeignRepositoryOwner(
    originRepositoryIdentity,
    headRepositoryIdentity,
  );
  const treatAsCrossRepository = checkoutTarget.isCrossRepository || isForeignToOrigin;

  const baseRefName =
    checkoutTarget.baseRefName.trim() || (await resolveDefaultBranch(params.repoRoot, deps));
  const defaultRefs = service.defaultCheckoutRefs?.({
    changeRequestNumber: params.changeRequestNumber,
    headRef,
  }) ?? [{ remoteName: "origin", remoteRef: `refs/heads/${headRef}` }];
  const localBranchName = service.buildPrLocalBranchName?.({ headRef, checkoutTarget });
  const crossRepository = resolveCrossRepositoryFields(
    checkoutTarget,
    treatAsCrossRepository,
    originUrl,
  );
  const trackOriginHead = !treatAsCrossRepository && checkoutTarget.headRefKind !== "pull-ref";

  return {
    kind: "checkout-change-request",
    forge: deps.forge,
    changeRequestNumber: params.changeRequestNumber,
    headRef,
    ...crossRepository,
    baseRefName,
    checkoutRefs: checkoutTarget.checkoutRefs ?? defaultRefs,
    ...(localBranchName && localBranchName !== headRef ? { localBranchName } : {}),
    ...(trackOriginHead ? { trackOriginHead } : {}),
  };
}

function resolveCrossRepositoryFields(
  target: PullRequestCheckoutTarget,
  treatAsCrossRepository: boolean,
  originUrl: string | null,
): {
  headRepositoryOwner?: string;
  headRepository?: string;
  pushRemoteUrl?: string;
} {
  if (!treatAsCrossRepository) return {};
  const headRepositoryOwner = target.headOwnerLogin?.trim() || undefined;
  const pushRemoteUrl =
    pickPushUrlMatchingProtocol(originUrl, target.headRepositorySshUrl, target.headRepositoryUrl) ||
    undefined;
  // headRepository drives the untrusted-source gate that blocks a change request's setup
  // scripts, to protect against a fork contributor's own scripts. That risk comes from the
  // forge's own isCrossRepository flag, not from this clone's "origin" happening to be the
  // user's personal fork of the PR's repo — so only set it when the forge itself reports the
  // PR as cross-repository, or an ordinary same-repo PR blocks setup scripts that run fine on
  // main just because origin is a fork.
  const headRepository = target.isCrossRepository ? resolveHeadRepository(target) : undefined;
  return {
    ...(headRepositoryOwner ? { headRepositoryOwner } : {}),
    ...(headRepository ? { headRepository } : {}),
    ...(pushRemoteUrl ? { pushRemoteUrl } : {}),
  };
}

function resolveHeadRepositoryIdentity(target: PullRequestCheckoutTarget): string | null {
  const url = target.headRepositoryUrl ?? target.headRepositorySshUrl;
  return url ? parseGitHubRepoFromRemote(url) : null;
}

function resolveHeadRepository(target: PullRequestCheckoutTarget): string | undefined {
  const url = target.headRepositoryUrl ?? target.headRepositorySshUrl;
  if (!url) return target.headOwnerLogin?.trim() || "unknown repository";
  const path = url
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .filter(Boolean);
  const repository = path.at(-1);
  const owner = target.headOwnerLogin?.trim() || path.at(-2);
  return (owner && repository ? `${owner}/${repository}` : repository) ?? "unknown repository";
}

function hasCheckoutRefs(target: PullRequestCheckoutTarget): boolean {
  return Array.isArray(target.checkoutRefs) && target.checkoutRefs.length > 0;
}

async function resolvePrCheckoutTarget(params: {
  changeRequestNumber: number;
  repoRoot: string;
  deps: ResolveWorktreeCreationIntentDeps;
}): Promise<PullRequestCheckoutTarget> {
  return params.deps.forgeService.getPullRequestCheckoutTarget({
    cwd: params.repoRoot,
    number: params.changeRequestNumber,
  });
}

async function resolveDefaultBranch(
  repoRoot: string,
  deps: ResolveWorktreeCreationIntentDeps,
): Promise<string> {
  const baseBranch = await deps.resolveDefaultBranch(repoRoot);
  if (!baseBranch) {
    throw new Error("Unable to resolve repository default branch");
  }
  return baseBranch;
}

async function resolvePrHeadRef(params: {
  refName?: string;
  changeRequestNumber: number;
  checkoutTarget: PullRequestCheckoutTarget;
  repoRoot: string;
  deps: ResolveWorktreeCreationIntentDeps;
}): Promise<string> {
  const trimmedRefName = params.refName?.trim();
  if (trimmedRefName) {
    return trimmedRefName;
  }
  const checkoutTargetHeadRef = params.checkoutTarget.headRefName.trim();
  if (checkoutTargetHeadRef) {
    return checkoutTargetHeadRef;
  }
  return params.deps.forgeService.getPullRequestHeadRef({
    cwd: params.repoRoot,
    number: params.changeRequestNumber,
  });
}
