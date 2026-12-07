import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

import { normalizePathForIdentity } from "../../utils/path.js";
import { runGitCommand, runWithGitCommandPriority } from "../../utils/run-git-command.js";
import { fallbackStatePath } from "../../utils/local-state-fallback.js";
import { isPaseoOwnedWorktreeCwd, type WorktreeSeedFn } from "../../utils/worktree.js";
import type {
  ArenaEnvironmentStatus,
  ArenaEnvironmentTrim,
} from "@getpaseo/protocol/arena/rpc-schemas";
import {
  DEFAULT_WORKTREE_RETENTION,
  type ArchiveWorkspaceResponseMessage,
} from "@getpaseo/protocol/messages";
import type { ArenaCheckoutCleanupSource } from "../agent/agent-sdk-types.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import {
  captureCodeSnapshot,
  CodeSnapshotError,
  SNAPSHOT_LIMIT_MEGABYTES,
  snapshotChangedMegabytes,
  releaseCodeSnapshot,
  restoreCodeSnapshot,
  verifyCodeSnapshotCheckout,
  parseCodeSnapshot,
} from "./code-snapshot.js";
import { workspaceAccess } from "./workspace-access.js";

/**
 * Below this much free space on a project's volume, only the latest chat on that volume keeps its
 * battle environments, whatever the limit says: they can be built again, and a full disk fails the
 * git writes every battle and vote depends on.
 */
export const LOW_DISK_BYTES = 10_000_000_000;
/**
 * A trim reads every chat's battle history and lists processes, and the sweep is scheduled on
 * every bit of activity, so it trims at most this often unless the limit changed. A sweep inside
 * the interval defers its trim to the end of it rather than dropping it.
 */
const ENVIRONMENT_TRIM_INTERVAL_MS = 60_000;

export interface WorkspaceParent {
  root: string;
  sourceRepoRoot: string;
  workspaces: PersistedWorkspaceRecord[];
}

export function groupWorkspaceParents(workspaces: PersistedWorkspaceRecord[]): WorkspaceParent[] {
  const groups = new Map<string, WorkspaceParent>();
  for (const workspace of workspaces) {
    if (!workspace.isPaseoOwnedWorktree || !workspace.worktreeRoot || !workspace.mainRepoRoot)
      continue;
    const root = normalizePathForIdentity(workspace.worktreeRoot);
    if (root === normalizePathForIdentity(workspace.mainRepoRoot)) continue;
    const group = groups.get(root) ?? {
      root,
      sourceRepoRoot: workspace.mainRepoRoot,
      workspaces: [],
    };
    group.workspaces.push(workspace);
    groups.set(root, group);
  }
  return [...groups.values()];
}

export type ArchiveKeptWorktree = NonNullable<
  ArchiveWorkspaceResponseMessage["payload"]["worktreeKept"]
>;

/** Why archive kept a worktree's directory, as a code the app words in the user's language. */
export function describeArchiveKeptWorktree(error: unknown): ArchiveKeptWorktree {
  if (!(error instanceof CodeSnapshotError)) return { reason: "failed" };
  switch (error.code) {
    case "too-large":
      return {
        reason: "too_large",
        ...(error.changedBytes !== undefined
          ? { changedMegabytes: snapshotChangedMegabytes(error.changedBytes) }
          : {}),
        limitMegabytes: SNAPSHOT_LIMIT_MEGABYTES,
      };
    case "unsupported-state":
      return { reason: "unsupported_state" };
    case "unstable-source":
      return { reason: "changed_during_save" };
    case "in-use":
      return { reason: "in_use" };
    default:
      return { reason: "failed" };
  }
}

/** Whether archive saves this workspace's code (`preserveForArchive`): an app-owned worktree. */
export function archiveKeepsWorkspaceWork(workspace: PersistedWorkspaceRecord): boolean {
  return groupWorkspaceParents([workspace]).length === 1;
}

interface CleanupManifest {
  version: 1;
  root: string;
  sourceRepoRoot: string;
  trashPath: string;
  snapshot: Awaited<ReturnType<typeof captureCodeSnapshot>>;
}

/** Code an archive saved before it removes a worktree; see `preserveForArchive`. */
export interface ArchivePreservation {
  /** Call once the removal is over, whether or not the directory went. */
  finish(): Promise<void>;
}

interface CleanupDeps {
  paseoHome: string;
  worktreesRoot?: string;
  registry: WorkspaceRegistry;
  logger: Logger;
  openSource(cwd: string): Promise<ArenaCheckoutCleanupSource | null>;
  isProtected(parent: WorkspaceParent): Promise<boolean>;
  stopTerminals(parent: WorkspaceParent): Promise<void>;
  seedIgnoredContent?: WorktreeSeedFn;
  /** How many chats keep their battle environments; `null` keeps every chat's. */
  environmentRetention?(): number | null;
  /** How many worktrees made with New worktree keep their files; `null` keeps them all. */
  worktreeRetention?(): number | null;
  /** Free bytes on the volume holding `path`, or null when unknown. */
  freeBytes?(path: string): Promise<number | null>;
  /** Delete a workspace's stored agents and their timelines, before its record goes. */
  deleteWorkspaceAgents?(workspaceId: string): Promise<void>;
}

export class WorkspaceCleanupService {
  private pending: NodeJS.Immediate | null = null;
  private running: Promise<void> | null = null;
  private closed = false;
  private readonly restoring = new Set<string>();
  private lastEnvironmentTrim = 0;
  private deferredTrim: NodeJS.Timeout | null = null;
  private sweepAgain = false;

  constructor(private readonly deps: CleanupDeps) {}

  async initialize(): Promise<void> {
    const parents = groupWorkspaceParents(await this.deps.registry.listAll());
    for (const parent of parents) {
      if (parent.workspaces.some((workspace) => workspace.cleanup))
        workspaceAccess.retain(parent.root);
    }
    this.running = this.recoverInterrupted(parents).finally(() => {
      this.running = null;
      this.schedule();
    });
  }

  private async recoverInterrupted(parents: WorkspaceParent[]): Promise<void> {
    for (const parent of parents) {
      const cleanup = parent.workspaces.find((workspace) => workspace.cleanup)?.cleanup;
      if (!cleanup) continue;
      workspaceAccess.retain(parent.root);
      try {
        const present = await pathExists(parent.root);
        if (cleanup.phase === "cleaning" && present) {
          // A crash before rename leaves the original authoritative. Never delete it on recovery.
          await this.releaseBackend(parent);
          await this.setPhase(parent, undefined);
          workspaceAccess.release(parent.root);
        } else if (cleanup.phase === "cleaning") {
          await this.readManifest(cleanup.snapshotId, parent);
          await this.setPhase(parent, { snapshotId: cleanup.snapshotId, phase: "cleaned" });
        }
        const manifest = await this.readManifest(cleanup.snapshotId, parent).catch(() => null);
        if (manifest) await fs.rm(manifest.trashPath, { recursive: true, force: true });
      } catch (err) {
        this.deps.logger.warn({ err, root: parent.root }, "Workspace cleanup recovery needs retry");
      }
    }
  }

  schedule(): void {
    if (this.closed || this.pending || this.running) return;
    this.pending = setImmediate(() => {
      this.pending = null;
      this.running = runWithGitCommandPriority("normal", () => this.sweep())
        .catch((err) => this.deps.logger.warn({ err }, "Workspace cleanup failed"))
        .finally(() => {
          this.running = null;
          if (!this.sweepAgain) return;
          this.sweepAgain = false;
          this.schedule();
        });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.pending) clearImmediate(this.pending);
    this.pending = null;
    this.cancelDeferredTrim();
    await this.running;
  }

  /** Sweep again now, trimming environments even if a trim ran recently: a limit changed. */
  retentionChanged(): void {
    this.lastEnvironmentTrim = 0;
    // A sweep in progress may already have read the old limits; another follows it.
    if (this.running) this.sweepAgain = true;
    this.schedule();
  }

  private async sweep(): Promise<void> {
    await this.sweepParents();
    await this.sweepEnvironments();
  }

  private async sweepEnvironments(): Promise<void> {
    if (this.closed) return;
    const wait = this.lastEnvironmentTrim + ENVIRONMENT_TRIM_INTERVAL_MS - Date.now();
    if (wait > 0) {
      // A battle's last event often lands inside the interval, and nothing may follow it.
      this.deferTrim(wait);
      return;
    }
    // This trim sees everything a deferred one would have.
    this.cancelDeferredTrim();
    this.lastEnvironmentTrim = Date.now();
    const limit = this.deps.environmentRetention?.() ?? null;
    // A daemon without the Arena backend has no environments to trim.
    if (limit !== null && (await this.trimThroughBackend(limit)) === "unavailable") return;
    // A full volume is freed only by the chats whose environments are on it.
    for (const { location, freeBytes } of await this.lowVolumes()) {
      this.deps.logger.info(
        { location, freeBytes, limit },
        "Disk is low; only the latest chat on it keeps its battle environments",
      );
      if ((await this.trimThroughBackend(1, location)) === "unavailable") return;
    }
    await this.removeOrphanPools();
  }

  /**
   * Delete battle worktree pools no Arena home owns: left by a home that is gone, or carried along
   * when a checkout was moved or copied. It runs whatever the retention limit, which only counts
   * chats a store knows. A failure is logged and retried at the next trim.
   */
  private async removeOrphanPools(): Promise<number> {
    try {
      const checkouts = await this.orphanSweepCheckouts();
      const [anchor] = await this.projectRoots();
      if (!anchor || checkouts.length === 0) return 0;
      const source = await this.deps.openSource(anchor);
      if (!source) return 0;
      try {
        const removed = await source.removeOrphanPools(checkouts);
        if (removed > 0)
          this.deps.logger.info({ removed }, "Removed orphaned battle worktree pools");
        return removed;
      } finally {
        await source.close();
      }
    } catch (err) {
      this.deps.logger.warn({ err }, "Orphaned battle worktree pool sweep failed");
      return 0;
    }
  }

  /**
   * Every checkout an open workspace names that exists: a project's root and each worktree, since
   * a chat's pools sit inside the checkout it runs in, a New worktree's inside that worktree.
   */
  private async orphanSweepCheckouts(): Promise<string[]> {
    const checkouts: string[] = [];
    for (const workspace of await this.deps.registry.listAll()) {
      if (workspace.archivedAt || workspace.cleanup) continue;
      for (const root of [workspace.mainRepoRoot, workspace.worktreeRoot, workspace.cwd]) {
        if (!root || checkouts.includes(root)) continue;
        if (await pathExists(root).catch(() => false)) checkouts.push(root);
      }
    }
    return checkouts;
  }

  private deferTrim(wait: number): void {
    if (this.closed || this.deferredTrim) return;
    this.deferredTrim = setTimeout(() => {
      this.deferredTrim = null;
      // A sweep in progress may have passed its trim already; another follows it.
      if (this.running) this.sweepAgain = true;
      this.schedule();
    }, wait);
    this.deferredTrim.unref();
  }

  private cancelDeferredTrim(): void {
    if (this.deferredTrim) clearTimeout(this.deferredTrim);
    this.deferredTrim = null;
  }

  /** Free space where battle environments live, for the Storage settings. */
  async environmentStatus(): Promise<ArenaEnvironmentStatus> {
    return { freeBytes: await this.lowestFreeBytes(), lowDiskBytes: LOW_DISK_BYTES };
  }

  /**
   * The least free space on the volumes the open projects' battle environments live on, the one a
   * battle can run out of.
   */
  private async lowestFreeBytes(): Promise<number | null> {
    let lowest: number | null = null;
    for (const location of await this.environmentLocations()) {
      const free = await this.freeBytesAt(location);
      if (free !== null && (lowest === null || free < lowest)) lowest = free;
    }
    return lowest;
  }

  /**
   * The latest open project's environment location on each volume with less than
   * `LOW_DISK_BYTES` free.
   */
  private async lowVolumes(): Promise<Array<{ location: string; freeBytes: number }>> {
    const devices = new Set<number>();
    const low: Array<{ location: string; freeBytes: number }> = [];
    for (const location of await this.environmentLocations()) {
      const freeBytes = await this.freeBytesAt(location);
      if (freeBytes === null || freeBytes >= LOW_DISK_BYTES) continue;
      const device = await fs.stat(location).then(
        (stats) => stats.dev,
        () => null,
      );
      if (device !== null && devices.has(device)) continue;
      if (device !== null) devices.add(device);
      low.push({ location, freeBytes });
    }
    return low;
  }

  /**
   * Where the open projects' battle environments live, most recently active first: inside the
   * project, or for a OneDrive checkout under `%LOCALAPPDATA%` (`local-state-fallback.ts`), which
   * can be another volume.
   */
  private async environmentLocations(): Promise<string[]> {
    const locations: string[] = [];
    for (const root of await this.projectRoots()) {
      const state = await fallbackStatePath(root);
      // The record's directory, which exists before the backend creates `.agent-duel` in it.
      const location = state ? dirname(state) : root;
      if (!locations.includes(location)) locations.push(location);
    }
    return locations;
  }

  private async freeBytesAt(path: string): Promise<number | null> {
    if (this.deps.freeBytes) return this.deps.freeBytes(path);
    return fs.statfs(path).then(
      (stats) => stats.bavail * stats.bsize,
      () => null,
    );
  }

  /**
   * Release idle chats' battle environments past the `keep` most recently active. The backend
   * covers every chat, so any existing workspace's checkout can carry the request.
   */
  async trimEnvironments(keep: number): Promise<ArenaEnvironmentTrim> {
    const trimmed = await this.trimThroughBackend(keep);
    if (trimmed === "unavailable") throw new Error("The Agent Duel backend is unavailable");
    await this.removeOrphanPools();
    return trimmed;
  }

  /** `unavailable` when no backend serves Arena, as in a daemon running without it. */
  private async trimThroughBackend(
    keep: number,
    volumeOf?: string,
  ): Promise<ArenaEnvironmentTrim | "unavailable"> {
    const [anchor] = await this.projectRoots();
    if (!anchor) return { chats: 0, released: 0, kept: 0 };
    const source = await this.deps.openSource(anchor);
    if (!source) return "unavailable";
    try {
      return await source.trimEnvironments(keep, volumeOf);
    } finally {
      await source.close();
    }
  }

  /** The open workspaces' project roots that exist, most recently active first. */
  private async projectRoots(): Promise<string[]> {
    const workspaces = (await this.deps.registry.listAll())
      .filter((workspace) => !workspace.archivedAt && !workspace.cleanup)
      .sort((left, right) =>
        (right.lastChatActivityAt ?? right.createdAt).localeCompare(
          left.lastChatActivityAt ?? left.createdAt,
        ),
      );
    const roots: string[] = [];
    for (const workspace of workspaces) {
      const root = workspace.mainRepoRoot ?? workspace.worktreeRoot ?? workspace.cwd;
      if (roots.includes(root) || !(await pathExists(root).catch(() => false))) continue;
      roots.push(root);
    }
    return roots;
  }

  private async sweepParents(): Promise<void> {
    const parents = groupWorkspaceParents(await this.deps.registry.listAll());
    const materialized: WorkspaceParent[] = [];
    for (const parent of parents) {
      if (await pathExists(parent.root)) materialized.push(parent);
    }
    const limit = this.deps.worktreeRetention
      ? this.deps.worktreeRetention()
      : DEFAULT_WORKTREE_RETENTION;
    if (limit === null) return;
    let excess = materialized.length - limit;
    if (excess <= 0) return;
    const candidates: Array<{ parent: WorkspaceParent; activity: number }> = [];
    for (const parent of materialized) {
      if (this.closed) return;
      if (
        parent.workspaces.some((workspace) => workspace.pinnedAt || workspace.cleanup) ||
        (await this.deps.isProtected(parent))
      )
        continue;
      const source = await this.deps.openSource(parent.sourceRepoRoot);
      if (!source) continue;
      try {
        const state = await source.inspect(parent.root);
        if (!state.eligible) continue;
        const activity = Math.max(
          Date.parse(state.lastActivityAt ?? "") || 0,
          ...parent.workspaces.map(
            (workspace) => Date.parse(workspace.lastChatActivityAt ?? workspace.createdAt) || 0,
          ),
        );
        candidates.push({ parent, activity });
      } catch (err) {
        this.deps.logger.debug(
          { err, root: parent.root },
          "Skipping unavailable cleanup candidate",
        );
      } finally {
        await source.close();
      }
    }
    candidates.sort(
      (left, right) =>
        left.activity - right.activity || left.parent.root.localeCompare(right.parent.root),
    );
    for (const { parent } of candidates) {
      if (this.closed || excess <= 0) break;
      if (await this.evict(parent)) excess--;
    }
  }

  private async evict(candidate: WorkspaceParent): Promise<boolean> {
    const parent = groupWorkspaceParents(await this.deps.registry.listAll()).find(
      (item) => item.root === candidate.root,
    );
    if (!parent || parent.workspaces.some((workspace) => workspace.pinnedAt || workspace.cleanup))
      return false;
    if ((await this.deps.isProtected(parent)) || !workspaceAccess.claim(parent.root)) return false;
    const snapshotId = createHash("sha256").update(parent.root).digest("hex");
    let removed = false;
    let source: ArenaCheckoutCleanupSource | null = null;
    try {
      // Claim first, then recheck: no prompt or terminal can start between this check and rename.
      if (await this.deps.isProtected(parent)) return false;
      const ownership = await isPaseoOwnedWorktreeCwd(parent.root, {
        paseoHome: this.deps.paseoHome,
        worktreesRoot: this.deps.worktreesRoot,
      });
      if (
        !ownership.allowed ||
        normalizePathForIdentity(ownership.worktreePath ?? "") !== parent.root
      )
        return false;
      source = await this.deps.openSource(parent.sourceRepoRoot);
      if (!source) return false;
      await this.setPhase(parent, { snapshotId, phase: "cleaning" });
      await source.prepare(parent.root);
      await this.deps.stopTerminals(parent);
      const snapshot = await captureCodeSnapshot({
        worktreeRoot: parent.root,
        sourceRepoRoot: parent.sourceRepoRoot,
        snapshotId,
      });
      const manifest: CleanupManifest = {
        version: 1,
        root: parent.root,
        sourceRepoRoot: parent.sourceRepoRoot,
        snapshot,
        trashPath: join(dirname(parent.root), ".trash", `workspace-${snapshotId}`),
      };
      await writeJsonFileAtomic(this.manifestPath(snapshotId), manifest);
      await this.readManifest(snapshotId, parent);
      await verifyCodeSnapshotCheckout({
        worktreeRoot: parent.root,
        sourceRepoRoot: parent.sourceRepoRoot,
        snapshot,
      });
      if (await this.deps.isProtected(parent))
        throw new Error("Workspace became protected during cleanup");
      await fs.mkdir(dirname(manifest.trashPath), { recursive: true });
      if (await pathExists(manifest.trashPath))
        throw new Error("Previous workspace trash still exists");
      await fs.rename(parent.root, manifest.trashPath);
      removed = true;
      await this.setPhase(parent, { snapshotId, phase: "cleaned" });
      // The original path is gone before expensive recursive removal begins.
      await runGitCommand(["worktree", "prune"], { cwd: parent.sourceRepoRoot });
      await fs.rm(manifest.trashPath, { recursive: true, force: true });
      return true;
    } catch (err) {
      this.deps.logger.warn(
        { err, root: parent.root },
        "Workspace cleanup skipped; snapshot retained",
      );
      if (!removed) {
        try {
          if (source) await source.release(parent.root);
          await this.setPhase(parent, undefined);
        } catch (releaseError) {
          this.deps.logger.warn(
            { err: releaseError, root: parent.root },
            "Workspace cleanup claim retained for recovery",
          );
          return false;
        }
      }
      return removed;
    } finally {
      await source?.close();
      const current = await this.deps.registry.get(parent.workspaces[0].workspaceId);
      if (!current?.cleanup) workspaceAccess.release(parent.root);
    }
  }

  /**
   * Save an app-owned worktree's code before archive removes it. Paseo's restore rebuilds an
   * archived worktree from the branch in its workspace record, and an Arena New worktree records
   * none: it starts detached, and a branch made later in it ("Create branch here", or an agent's
   * `git switch -c`) is not recorded until the record is next refreshed. Even with a branch,
   * Paseo's restore drops the uncommitted files. The snapshot keeps the commits and the files, and
   * the workspace then reads as cleaned up: Restore files brings the code back at the same path,
   * on its branch when it can, as it does after eviction. Returns null when the worktree is not
   * one this service owns. Throws when the code cannot be saved; archive then keeps the directory.
   */
  async preserveForArchive(worktreeRoot: string): Promise<ArchivePreservation | null> {
    const root = normalizePathForIdentity(worktreeRoot);
    const parent = groupWorkspaceParents(await this.deps.registry.listAll()).find(
      (item) => item.root === root,
    );
    if (!parent || parent.workspaces.some((workspace) => workspace.cleanup)) return null;
    if (!workspaceAccess.claim(parent.root))
      throw new CodeSnapshotError("in-use", "Workspace files are in use");
    const snapshotId = createHash("sha256").update(parent.root).digest("hex");
    const keep = async () => {
      await this.setPhase(parent, undefined);
      workspaceAccess.release(parent.root);
    };
    try {
      // A crash from here on is finished by `recoverInterrupted`, as an interrupted eviction is.
      await this.setPhase(parent, { snapshotId, phase: "cleaning" });
      const snapshot = await captureCodeSnapshot({
        worktreeRoot: parent.root,
        sourceRepoRoot: parent.sourceRepoRoot,
        snapshotId,
      });
      await writeJsonFileAtomic(this.manifestPath(snapshotId), {
        version: 1,
        root: parent.root,
        sourceRepoRoot: parent.sourceRepoRoot,
        snapshot,
        trashPath: join(dirname(parent.root), ".trash", `workspace-${snapshotId}`),
      } satisfies CleanupManifest);
      await this.readManifest(snapshotId, parent);
    } catch (err) {
      await keep().catch((releaseError) =>
        this.deps.logger.warn(
          { err: releaseError, root: parent.root },
          "Workspace archive snapshot claim retained for recovery",
        ),
      );
      throw err;
    }
    return {
      finish: async () => {
        if (await pathExists(parent.root)) await keep();
        else await this.setPhase(parent, { snapshotId, phase: "cleaned" });
      },
    };
  }

  /**
   * Drop the snapshots of a removed project's cleaned-up workspaces, and their archived records and
   * agents.
   * Nothing can restore them any more (a project added again gets a new id), and their refs would
   * keep every saved file in the repository's object store. The records go too: with no directory
   * and no saved code, a record that something re-linked later would restore to the base commit.
   */
  async releaseProjectSnapshots(projectId: string): Promise<void> {
    const parents = groupWorkspaceParents(await this.deps.registry.listAll()).filter((parent) =>
      parent.workspaces.some(
        (workspace) => workspace.projectId === projectId && workspace.cleanup?.phase === "cleaned",
      ),
    );
    for (const parent of parents) {
      const snapshotId = parent.workspaces.find((workspace) => workspace.cleanup)?.cleanup
        ?.snapshotId;
      if (!snapshotId || (await pathExists(parent.root))) continue;
      // Records first, release last: a failure on the way then leaves a record that still has its
      // snapshot, never a record whose snapshot is gone (that one would restore to the base commit).
      // The snapshot belongs to every record on this root, so it goes only once no record of
      // another project still uses it.
      try {
        for (const workspace of parent.workspaces) {
          if (workspace.projectId !== projectId || !workspace.archivedAt) continue;
          await this.deps.deleteWorkspaceAgents?.(workspace.workspaceId);
          await this.deps.registry.remove(workspace.workspaceId);
        }
        const stillUsed = (await this.deps.registry.listAll()).some(
          (record) => record.cleanup?.snapshotId === snapshotId,
        );
        if (!stillUsed) {
          await this.releaseSnapshot(parent.sourceRepoRoot, snapshotId);
          workspaceAccess.release(parent.root);
        }
      } catch (err) {
        this.deps.logger.warn({ err, root: parent.root }, "Workspace snapshot release failed");
      }
    }
  }

  /** Drop a removed workspace record's snapshot when no other record still uses it. */
  async releaseRemovedWorkspaceSnapshot(workspace: PersistedWorkspaceRecord): Promise<void> {
    const snapshotId = workspace.cleanup?.snapshotId;
    if (!snapshotId || !workspace.mainRepoRoot) return;
    const records = await this.deps.registry.listAll();
    if (records.some((record) => record.cleanup?.snapshotId === snapshotId)) return;
    try {
      await this.releaseSnapshot(workspace.mainRepoRoot, snapshotId);
      if (workspace.worktreeRoot) workspaceAccess.release(workspace.worktreeRoot);
    } catch (err) {
      this.deps.logger.warn(
        { err, workspaceId: workspace.workspaceId },
        "Workspace snapshot release failed",
      );
    }
  }

  private async releaseSnapshot(sourceRepoRoot: string, snapshotId: string): Promise<void> {
    if (await pathExists(sourceRepoRoot)) await releaseCodeSnapshot({ sourceRepoRoot, snapshotId });
    await fs.rm(this.manifestPath(snapshotId), { force: true });
  }

  async restore(workspaceId: string): Promise<void> {
    const workspace = await this.deps.registry.get(workspaceId);
    if (!workspace?.cleanup) throw new Error("This workspace has no cleanup snapshot");
    const parent = groupWorkspaceParents(await this.deps.registry.listAll()).find((item) =>
      item.workspaces.some((record) => record.workspaceId === workspaceId),
    );
    if (!parent) throw new Error("Workspace placement is unavailable");
    if (this.restoring.has(parent.root) || workspace.cleanup.phase === "cleaning")
      throw new Error("Workspace cleanup is still in progress");
    this.restoring.add(parent.root);
    try {
      const manifest = await this.readManifest(workspace.cleanup.snapshotId, parent);
      const wasRestoring = workspace.cleanup.phase === "restoring";
      await this.setPhase(parent, { snapshotId: workspace.cleanup.snapshotId, phase: "restoring" });
      let branch: string | null = null;
      if (wasRestoring && (await pathExists(parent.root))) {
        await verifyCodeSnapshotCheckout({
          worktreeRoot: parent.root,
          sourceRepoRoot: parent.sourceRepoRoot,
          snapshot: manifest.snapshot,
        });
      } else {
        ({ branch } = await restoreCodeSnapshot({
          worktreeRoot: parent.root,
          sourceRepoRoot: parent.sourceRepoRoot,
          snapshot: manifest.snapshot,
        }));
      }
      for (const record of parent.workspaces) {
        if (!(await fs.stat(record.cwd)).isDirectory())
          throw new Error(`Restored project directory is missing: ${record.cwd}`);
      }
      // Snapshots hold tracked content only, so the dependencies and local
      // configuration a new worktree is seeded with are cloned back here
      // rather than stored. Seeding reports its own failures and never throws;
      // a workspace that returns without them is still restored.
      await this.deps.seedIgnoredContent?.({
        sourceCwd: parent.sourceRepoRoot,
        worktreePath: parent.root,
      });
      await this.releaseBackend(parent);
      for (const record of parent.workspaces) {
        await this.deps.registry.update(record.workspaceId, (current) => ({
          ...current,
          branch,
          cleanup: undefined,
        }));
      }
      workspaceAccess.release(parent.root);
      // The code is back in the worktree; a later cleanup or archive takes a new snapshot.
      await this.releaseSnapshot(parent.sourceRepoRoot, workspace.cleanup.snapshotId).catch((err) =>
        this.deps.logger.warn({ err, root: parent.root }, "Workspace snapshot release failed"),
      );
    } finally {
      this.restoring.delete(parent.root);
    }
  }

  private async releaseBackend(parent: WorkspaceParent): Promise<void> {
    const source = await this.deps.openSource(parent.sourceRepoRoot);
    if (!source) throw new Error("Arena backend is unavailable; workspace remains protected");
    try {
      await source.release(parent.root);
    } finally {
      await source.close();
    }
  }

  private async setPhase(
    parent: WorkspaceParent,
    cleanup: PersistedWorkspaceRecord["cleanup"],
  ): Promise<void> {
    for (const workspace of parent.workspaces) {
      await this.deps.registry.update(workspace.workspaceId, (record) => ({ ...record, cleanup }));
    }
  }

  private manifestPath(snapshotId: string): string {
    if (!/^[a-f0-9]{64}$/.test(snapshotId)) throw new Error("Invalid workspace snapshot ID");
    return join(this.deps.paseoHome, "workspace-snapshots", `${snapshotId}.json`);
  }

  private async readManifest(
    snapshotId: string,
    parent: WorkspaceParent,
  ): Promise<CleanupManifest> {
    const data: unknown = JSON.parse(await fs.readFile(this.manifestPath(snapshotId), "utf8"));
    const envelope = z
      .object({
        version: z.literal(1),
        root: z.string(),
        sourceRepoRoot: z.string(),
        trashPath: z.string(),
        snapshot: z.object({}).passthrough(),
      })
      .parse(data);
    if (
      envelope.root !== parent.root ||
      envelope.sourceRepoRoot !== parent.sourceRepoRoot ||
      envelope.trashPath !== join(dirname(parent.root), ".trash", `workspace-${snapshotId}`)
    ) {
      throw new Error("Workspace snapshot placement does not match the workspace");
    }
    const snapshot = parseCodeSnapshot(envelope.snapshot);
    if (
      snapshot.snapshotId !== snapshotId ||
      snapshot.worktreeRoot !== parent.root ||
      snapshot.sourceRepoRoot !== parent.sourceRepoRoot
    )
      throw new Error("Snapshot code belongs to a different workspace");
    return { ...envelope, snapshot };
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
