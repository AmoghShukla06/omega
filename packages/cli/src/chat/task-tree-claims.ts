import {
  activeOmegaWorktreeLeaseRecords,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaWorktreeLease,
  evaluateOmegaWorktreeLeaseConflicts,
  FileOmegaDelegatedWorkArtifactStore,
  isOmegaWorktreeLease,
  latestOmegaWorktreeLeaseRecords,
  transitionOmegaWorktreeLease,
  type OmegaWorktreeLease,
} from "@omega/core";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import type { ChatBackgroundTaskOrigin } from "./background-task-origin.js";

const CLAIM_TTL_MS = 30 * 60 * 1000;
// A held lease is renewed once less than half its TTL is left, checked this often while lanes run.
const CLAIM_REFRESH_MS = 5 * 60 * 1000;
const CLAIM_SOURCE = "omega-chat:task-tree-claims";

export interface TaskTreeClaimSummary {
  readonly paths: readonly string[];
  readonly resources: readonly string[];
  readonly leaseIds: readonly string[];
  readonly expiredLeaseIds: readonly string[];
  readonly conflicts: readonly {
    readonly leaseId: string;
    readonly ownerId: string;
    readonly overlappingPaths: readonly string[];
    readonly summary: string;
  }[];
}

export interface TaskTreeClaimAdmission {
  readonly ok: boolean;
  readonly reason?: string;
  readonly claim?: TaskTreeClaimSummary;
}

export interface TaskTreeClaimCoordinator {
  admit(origin: ChatBackgroundTaskOrigin | undefined): Promise<TaskTreeClaimAdmission>;
  /** The lane `taskId` started under `claim`: its leases stay held (and renewed) while it runs. */
  hold?(claim: TaskTreeClaimSummary, taskId: string): void;
  /** Give the claim's leases back, for a lane that did not start after admission. */
  release?(claim: TaskTreeClaimSummary, reason: string): Promise<void>;
}

export interface TaskTreeClaimsSnapshot {
  readonly active: readonly OmegaWorktreeLease[];
  readonly latest: readonly OmegaWorktreeLease[];
  readonly expired: readonly OmegaWorktreeLease[];
}

export function taskTreeNodeClaims(node: Pick<ChatTaskPlanNode, "writeScope" | "resourceClaims">): {
  readonly paths: readonly string[];
  readonly resources: readonly string[];
} {
  return {
    paths: unique(node.writeScope ?? []),
    resources: unique(node.resourceClaims ?? []),
  };
}

/**
 * Admits task-tree lanes against the workspace's path and resource leases. A lease is held while its lane
 * runs (`laneRunning`), renewed before its TTL runs out, and released once the lane settles or is
 * cancelled, so a dependent node that writes the same files can start right after.
 */
export function createTaskTreeClaimCoordinator(
  workspaceRoot: string | undefined,
  options: { readonly laneRunning?: (taskId: string) => boolean } = {},
): TaskTreeClaimCoordinator | undefined {
  if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) return undefined;
  const storePath = `${workspaceRoot}/.omega/delegated-work.json`;
  const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
  const held = new Map<string, string>(); // lease id -> lane task id
  let refreshTimer: ReturnType<typeof setInterval> | undefined;

  const latestActive = async (leaseId: string) => {
    const records = latestOmegaWorktreeLeaseRecords(await store.list({ kind: "worktree_lease" }));
    const record = records.find(
      (candidate) =>
        isOmegaWorktreeLease(candidate.artifact) && candidate.artifact.leaseId === leaseId,
    );
    return record !== undefined &&
      isOmegaWorktreeLease(record.artifact) &&
      record.artifact.status === "active"
      ? { record, lease: record.artifact }
      : undefined;
  };
  const releaseLease = async (leaseId: string, reason: string): Promise<void> => {
    held.delete(leaseId);
    const current = await latestActive(leaseId);
    if (current === undefined) return;
    await store.save(
      createOmegaDelegatedWorkArtifactRecord({
        artifact: transitionOmegaWorktreeLease({
          lease: current.lease,
          status: "released",
          reason,
        }),
        source: CLAIM_SOURCE,
        metadata: { previousRecordId: current.record.id, reason },
      }),
    );
  };
  // Release the leases of lanes that ended; renew the ones still running before they expire.
  const refreshHeld = async (now: number): Promise<void> => {
    for (const [leaseId, taskId] of [...held]) {
      if (options.laneRunning?.(taskId) !== true) {
        await releaseLease(leaseId, "task-tree lane settled");
        continue;
      }
      const current = await latestActive(leaseId);
      if (current === undefined) {
        held.delete(leaseId);
        continue;
      }
      const expiresAt =
        current.lease.expiresAt === undefined
          ? Number.POSITIVE_INFINITY
          : Date.parse(current.lease.expiresAt);
      if (expiresAt - now > CLAIM_TTL_MS / 2) continue;
      const { protocol: _protocol, fingerprint: _fingerprint, ...lease } = current.lease;
      await store.save(
        createOmegaDelegatedWorkArtifactRecord({
          artifact: createOmegaWorktreeLease({
            ...lease,
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + CLAIM_TTL_MS).toISOString(),
          }),
          source: CLAIM_SOURCE,
          metadata: { previousRecordId: current.record.id, reason: "task-tree lane still running" },
        }),
      );
    }
    if (held.size === 0 && refreshTimer !== undefined) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
  };

  return {
    hold(claim, taskId) {
      for (const leaseId of claim.leaseIds) held.set(leaseId, taskId);
      if (refreshTimer === undefined && held.size > 0) {
        refreshTimer = setInterval(() => {
          void refreshHeld(Date.now()).catch(() => undefined);
        }, CLAIM_REFRESH_MS);
        refreshTimer.unref?.();
      }
    },
    async release(claim, reason) {
      for (const leaseId of claim.leaseIds) await releaseLease(leaseId, reason);
    },
    async admit(origin) {
      if (origin === undefined) return { ok: true };
      const claims = taskTreeNodeClaims(origin.node);
      if (claims.paths.length === 0 && claims.resources.length === 0) return { ok: true };

      const now = Date.now();
      await refreshHeld(now);
      const records = await store.list({ kind: "worktree_lease" });
      const latest = latestOmegaWorktreeLeaseRecords(records);
      const expiredLeaseIds: string[] = [];
      const current: OmegaWorktreeLease[] = [];
      for (const record of latest) {
        if (!isOmegaWorktreeLease(record.artifact)) continue;
        const lease = record.artifact;
        if (
          lease.status === "active" &&
          lease.expiresAt !== undefined &&
          Date.parse(lease.expiresAt) <= now
        ) {
          expiredLeaseIds.push(lease.leaseId);
          await store.save(
            createOmegaDelegatedWorkArtifactRecord({
              artifact: transitionOmegaWorktreeLease({
                lease,
                status: "expired",
                transitionedAt: new Date(now).toISOString(),
                reason: "task-tree claim lease expired",
              }),
              source: CLAIM_SOURCE,
              metadata: { previousRecordId: record.id, reason: "task-tree claim lease expired" },
            }),
          );
          continue;
        }
        if (lease.status === "active") current.push(lease);
      }

      const leaseIdPrefix = `task-tree-claim-${stableId(`${origin.rootTask}\n${origin.node.id}`)}`;
      const paths = [
        ...claims.paths,
        ...claims.resources.map((resource) => `resource:${resource}`),
      ];
      const existing = current.find(
        (lease) => lease.leaseId.startsWith(leaseIdPrefix) && samePaths(lease.paths, paths),
      );
      const candidate =
        existing ??
        createOmegaWorktreeLease({
          leaseId: `${leaseIdPrefix}-${stableId(paths.join("\n"))}`,
          owner: { id: `task-tree:${origin.node.id}`, kind: "workflow_node" },
          paths,
          branch: `task-tree/${stableId(origin.rootTask).slice(0, 16)}`,
          conflictPolicy: "block",
          expiresAt: new Date(now + CLAIM_TTL_MS).toISOString(),
          metadata: {
            source: CLAIM_SOURCE,
            rootTask: origin.rootTask,
            nodeId: origin.node.id,
            resources: [...claims.resources],
          },
        });
      const evaluation = evaluateOmegaWorktreeLeaseConflicts([
        ...current.filter((lease) => lease.leaseId !== candidate.leaseId),
        candidate,
      ]);
      const conflicts = evaluation.conflicts
        .filter(
          (conflict) =>
            conflict.rightLeaseId === candidate.leaseId ||
            conflict.leftLeaseId === candidate.leaseId,
        )
        .map((conflict) => ({
          leaseId:
            conflict.leftLeaseId === candidate.leaseId
              ? conflict.rightLeaseId
              : conflict.leftLeaseId,
          ownerId:
            conflict.leftLeaseId === candidate.leaseId
              ? conflict.rightOwnerId
              : conflict.leftOwnerId,
          overlappingPaths: conflict.overlappingPaths,
          summary: conflict.summary,
        }));
      const claim: TaskTreeClaimSummary = {
        paths: claims.paths,
        resources: claims.resources,
        leaseIds: [candidate.leaseId],
        expiredLeaseIds,
        conflicts,
      };
      if (conflicts.length > 0) {
        return {
          ok: false,
          reason: `claim_conflict: ${conflicts.map((conflict) => conflict.summary).join("; ")}`,
          claim,
        };
      }
      if (existing === undefined) {
        await store.save(
          createOmegaDelegatedWorkArtifactRecord({
            artifact: candidate,
            source: CLAIM_SOURCE,
            tags: [
              "task-tree-claim",
              ...claims.resources.map((resource) => `resource:${resource}`),
            ],
            metadata: { rootTask: origin.rootTask, nodeId: origin.node.id },
          }),
        );
      }
      return { ok: true, claim };
    },
  };
}

export async function loadTaskTreeClaims(workspaceRoot: string): Promise<TaskTreeClaimsSnapshot> {
  const store = new FileOmegaDelegatedWorkArtifactStore(
    `${workspaceRoot}/.omega/delegated-work.json`,
  );
  const records = await store.list({ kind: "worktree_lease" });
  const latest = latestOmegaWorktreeLeaseRecords(records).flatMap((record) =>
    isOmegaWorktreeLease(record.artifact) ? [record.artifact] : [],
  );
  const now = Date.now();
  return {
    latest,
    active: activeOmegaWorktreeLeaseRecords(records).flatMap((record) =>
      isOmegaWorktreeLease(record.artifact) && !isExpired(record.artifact, now)
        ? [record.artifact]
        : [],
    ),
    expired: latest.filter((lease) => lease.status === "expired" || isExpired(lease, now)),
  };
}

function isExpired(lease: OmegaWorktreeLease, now: number): boolean {
  return (
    lease.status === "expired" ||
    (lease.expiresAt !== undefined && Date.parse(lease.expiresAt) <= now)
  );
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, 16);
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path) => right.includes(path));
}

function stableId(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
