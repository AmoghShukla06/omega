import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  agentMailboxSnapshotToJson,
  createAgentEndpoint,
  createDelegatedWorkSession,
  createOmegaDelegatedWorkDispatchRunReceipt,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaDelegatedWorkTeamOptimizationProfile,
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  createOmegaDelegatedWorkerAdapterManifest,
  createOmegaCodeReviewReceipt,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  createOmegaWorkerPatchCapture,
  createOmegaWorkerRuntimeAdmission,
  createOmegaWorkerRuntimeContract,
  createOmegaWorktreeLease,
  evaluateOmegaDelegatedWorkDispatchRunReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  evaluateOmegaWorktreeScopeHandoff,
  evaluateOmegaWorkerRuntimeSession,
  FileAgentMailboxStore,
  FileMemoryStore,
  FileOmegaDelegatedWorkArtifactStore,
  FileOmegaDelegatedWorkerAdapterStore,
  FileOmegaWorkerRuntimeAdmissionStore,
  SqliteOmegaDelegatedWorkArtifactStore,
  isOmegaDelegatedWorkTeamOptimizationMemoryRecord,
  isOmegaDelegatedWorkTeamOptimizationProfile,
  LocalSandbox,
  type JsonObject,
  type MemoryScope,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput,
  omegaWorkerRuntimeAdmissionRecordToJson,
  runOmegaWorkerRuntimeSession,
  summarizeAgentMailboxDelivery
} from "@omega/core";
import { readStoreJson } from "../../../scripts/lib/store-text.mjs";

describe("delegated-work CLI commands", () => {
  it("saves, lists, and gets delegated-work artifacts from the local ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const artifactPath = path.join(tmp, "worktree-lease.json");
      const owner = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
      const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer" });
      const lease = createOmegaWorktreeLease({
        createdAt: "2026-06-01T11:00:00.000Z",
        owner,
        reviewer,
        paths: ["packages/core/src/delegated-work.ts"],
        rollbackRef: "rollback:cli-delegated-work"
      });
      await writeFile(artifactPath, `${JSON.stringify(lease, null, 2)}\n`, "utf8");

      const saved = await runDelegatedWorkCommand([
        "save",
        artifactPath,
        "--store",
        storePath,
        "--source",
        "cli-test",
        "--tag",
        "lease",
        "--json"
      ]);
      expect(saved).toMatchObject({
        storePath,
        record: {
          kind: "worktree_lease",
          status: "active",
          source: "cli-test",
          tags: expect.arrayContaining(["delegated-work", "worktree_lease", "lease"]),
          artifact: { protocol: "omega-worktree-lease/v0" }
        }
      });
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        records: [expect.objectContaining({ id: saved.record.id })]
      });

      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        storePath,
        "--kind",
        "worktree-lease",
        "--tag",
        "lease",
        "--json"
      ]);
      expect(listed.records).toEqual([
        expect.objectContaining({
          id: saved.record.id,
          kind: "worktree_lease",
          artifactId: lease.leaseId
        })
      ]);

      const fetched = await runDelegatedWorkCommand(["get", saved.record.id, "--store", storePath, "--json"]);
      expect(fetched).toMatchObject({
        record: {
          id: saved.record.id,
          fingerprint: saved.record.fingerprint,
          artifact: { leaseId: lease.leaseId }
        }
      });

      const released = await runDelegatedWorkCommand([
        "lease-release",
        lease.leaseId,
        "--store",
        storePath,
        "--released-at",
        "2026-06-01T11:05:00.000Z",
        "--reason",
        "merged",
        "--json"
      ]);
      expect(released).toMatchObject({
        storePath,
        record: {
          kind: "worktree_lease",
          status: "released",
          artifactId: lease.leaseId,
          artifact: {
            status: "released",
            releasedAt: "2026-06-01T11:05:00.000Z",
            metadata: {
              transition: expect.objectContaining({
                status: "released",
                reason: "merged",
                previousFingerprint: saved.record.fingerprint
              })
            }
          },
          metadata: expect.objectContaining({
            previousRecordId: saved.record.id,
            transitionStatus: "released"
          })
        }
      });
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        records: [
          expect.objectContaining({ id: saved.record.id, status: "active" }),
          expect.objectContaining({ id: released.record.id, status: "released" })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    // This case spawns real subprocesses; under full-suite parallel load it can exceed the 5s default
    // (passes in ~2.5s in isolation). A 30s ceiling removes the spurious-timeout flake without masking
    // a genuine hang.
  }, 30_000);

  it("saves, lists, and gets delegated-work artifacts from a SQLite local ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-sqlite-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.sqlite");
      const artifactPath = path.join(tmp, "worktree-lease.json");
      const owner = createAgentEndpoint({ id: "agent:sqlite-worker", kind: "agent", agentId: "sqlite-worker" });
      const reviewer = createAgentEndpoint({ id: "agent:sqlite-reviewer", kind: "agent", agentId: "sqlite-reviewer" });
      const lease = createOmegaWorktreeLease({
        createdAt: "2026-06-01T11:05:00.000Z",
        owner,
        reviewer,
        paths: ["packages/cli/src/delegated-work-artifact-command.ts"],
        rollbackRef: "rollback:cli-delegated-work-sqlite"
      });
      await writeFile(artifactPath, `${JSON.stringify(lease, null, 2)}\n`, "utf8");

      const saved = await runDelegatedWorkCommand([
        "save",
        artifactPath,
        "--store",
        storePath,
        "--source",
        "cli-sqlite-test",
        "--tag",
        "sqlite-ledger",
        "--json"
      ]);
      expect(saved).toMatchObject({
        storePath,
        record: {
          kind: "worktree_lease",
          status: "active",
          source: "cli-sqlite-test",
          tags: expect.arrayContaining(["delegated-work", "worktree_lease", "sqlite-ledger"]),
          artifact: { protocol: "omega-worktree-lease/v0" }
        }
      });

      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(storePath);
      try {
        await expect(sqliteStore.get(saved.record.id)).resolves.toMatchObject({
          id: saved.record.id,
          artifactId: lease.leaseId,
          fingerprint: saved.record.fingerprint
        });
      } finally {
        sqliteStore.close();
      }

      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        storePath,
        "--kind",
        "worktree-lease",
        "--tag",
        "sqlite-ledger",
        "--json"
      ]);
      expect(listed.records).toEqual([
        expect.objectContaining({
          id: saved.record.id,
          kind: "worktree_lease",
          artifactId: lease.leaseId
        })
      ]);

      const fetched = await runDelegatedWorkCommand(["get", saved.record.id, "--store", storePath, "--json"]);
      expect(fetched).toMatchObject({
        record: {
          id: saved.record.id,
          fingerprint: saved.record.fingerprint,
          artifact: { leaseId: lease.leaseId }
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("accepts artifact wrappers with explicit record metadata", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-wrapper-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const wrapperPath = path.join(tmp, "artifact-wrapper.json");
      const owner = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
      const lease = createOmegaWorktreeLease({
        createdAt: "2026-06-01T11:10:00.000Z",
        owner,
        paths: ["packages/cli/src/index.ts"]
      });
      await writeFile(wrapperPath, `${JSON.stringify({
        id: "delegated-wrapper-record",
        source: "wrapper",
        tags: ["wrapped"],
        artifact: lease
      }, null, 2)}\n`, "utf8");

      const saved = await runDelegatedWorkCommand(["save", wrapperPath, "--store", storePath, "--json"]);
      expect(saved.record).toMatchObject({
        id: "delegated-wrapper-record",
        source: "wrapper",
        tags: expect.arrayContaining(["wrapped"]),
        artifactId: lease.leaseId
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("persists a local subagent run and lowers it into delegated-work evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-subagent-cli-"));
    try {
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const run = await runSubagentCommand([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('private worker transcript')",
        "--task",
        "Produce delegated-work evidence from a local worker.",
        "--cwd",
        tmp,
        "--store",
        subagentStorePath,
        "--json"
      ]);
      expect(run.subagentSession).toMatchObject({
        status: "succeeded",
        result: expect.objectContaining({
          stdout: "private worker transcript"
        })
      });

      const lowered = await runDelegatedWorkCommand([
        "from-subagent",
        run.subagentSession.id,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-subagent-delegated-work",
        "--plan-id",
        "cli-subagent-plan",
        "--work-item-id",
        "cli-subagent-work-item",
        "--proof-ref",
        "proof:cli-subagent",
        "--tag",
        "subagent",
        "--json"
      ]);

      expect(lowered).toMatchObject({
        storePath: delegatedWorkStorePath,
        subagentSessionStorePath: subagentStorePath,
        record: {
          id: "cli-subagent-delegated-work",
          kind: "delegated_work_session",
          status: "succeeded",
          source: "subagent-session",
          planId: "cli-subagent-plan",
          workItemId: "cli-subagent-work-item",
          sessionId: `delegated-work-${run.subagentSession.id}`,
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-session/v0",
            runtime: expect.objectContaining({
              kind: "terminal_worker",
              subagentSessionId: run.subagentSession.id
            }),
            transcriptRefs: [`omega://subagent-sessions/${run.subagentSession.id}/replay`],
            proofReceiptRefs: ["proof:cli-subagent"]
          })
        }
      });
      expect(JSON.stringify(lowered.record)).not.toContain("private worker transcript");
      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        delegatedWorkStorePath,
        "--session-id",
        `delegated-work-${run.subagentSession.id}`,
        "--json"
      ]);
      expect(listed.records.map((record: { id: string }) => record.id)).toEqual(["cli-subagent-delegated-work"]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs the delegated-work receipt lifecycle against a SQLite local ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-receipt-sqlite-cli-"));
    try {
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const run = await runSubagentCommand([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('sqlite lifecycle private transcript')",
        "--task",
        "Produce delegated-work evidence for a SQLite receipt lifecycle.",
        "--cwd",
        tmp,
        "--store",
        subagentStorePath,
        "--json"
      ]);

      const lowered = await runDelegatedWorkCommand([
        "from-subagent",
        run.subagentSession.id,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "sqlite-lifecycle-session-record",
        "--plan-id",
        "sqlite-lifecycle-plan",
        "--work-item-id",
        "sqlite-lifecycle-work",
        "--json"
      ]);
      expect(lowered.record).toMatchObject({
        id: "sqlite-lifecycle-session-record",
        kind: "delegated_work_session",
        status: "succeeded",
        planId: "sqlite-lifecycle-plan",
        workItemId: "sqlite-lifecycle-work"
      });

      const reviewed = await runDelegatedWorkCommand([
        "review",
        lowered.record.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "sqlite-lifecycle-review-record",
        "--status",
        "approved",
        "--risk",
        "low",
        "--check",
        "--json"
      ]);
      expect(reviewed.record).toMatchObject({
        id: "sqlite-lifecycle-review-record",
        kind: "code_review_receipt",
        status: "approved",
        planId: "sqlite-lifecycle-plan",
        workItemId: "sqlite-lifecycle-work"
      });

      const merged = await runDelegatedWorkCommand([
        "merge",
        lowered.record.id,
        "--review-record-id",
        reviewed.record.id,
        "--store",
        delegatedWorkStorePath,
        "--merge-record-id",
        "sqlite-lifecycle-merge-record",
        "--check",
        "--json"
      ]);
      expect(merged.record).toMatchObject({
        id: "sqlite-lifecycle-merge-record",
        kind: "merge_reconciliation_receipt",
        status: "merged",
        planId: "sqlite-lifecycle-plan",
        workItemId: "sqlite-lifecycle-work"
      });

      const rested = await runDelegatedWorkCommand([
        "rest",
        merged.record.id,
        "--session-record-id",
        lowered.record.id,
        "--review-record-id",
        reviewed.record.id,
        "--store",
        delegatedWorkStorePath,
        "--rest-record-id",
        "sqlite-lifecycle-rest-record",
        "--discovery-ref",
        "discovery:sqlite-lifecycle",
        "--memory-ref",
        "memory:sqlite-lifecycle",
        "--check",
        "--json"
      ]);
      expect(rested.record).toMatchObject({
        id: "sqlite-lifecycle-rest-record",
        kind: "rest_cycle_consolidation",
        status: "ready",
        planId: "sqlite-lifecycle-plan",
        workItemId: "sqlite-lifecycle-work",
        artifact: expect.objectContaining({
          discoveryRefs: ["discovery:sqlite-lifecycle"],
          memoryRefs: ["memory:sqlite-lifecycle"]
        })
      });

      const patchArtifactPath = path.join(tmp, "worker-patch.json");
      const patchCapture = createOmegaWorkerPatchCapture({
        captureId: "sqlite-lifecycle-patch",
        createdAt: "2026-06-05T10:00:00.000Z",
        sessionId: lowered.record.sessionId,
        planId: "sqlite-lifecycle-plan",
        workItemId: "sqlite-lifecycle-work",
        files: [{ path: "packages/core/src/example.ts", changeKind: "modified", insertions: 5, deletions: 1 }]
      });
      await writeFile(patchArtifactPath, `${JSON.stringify(patchCapture, null, 2)}\n`, "utf8");
      const patchRecord = await runDelegatedWorkCommand([
        "save",
        patchArtifactPath,
        "--store",
        delegatedWorkStorePath,
        "--source",
        "sqlite-lifecycle-patch",
        "--tag",
        "patch",
        "--json"
      ]);
      expect(patchRecord.record).toMatchObject({
        kind: "worker_patch_capture",
        status: "captured",
        planId: "sqlite-lifecycle-plan",
        workItemId: "sqlite-lifecycle-work"
      });

      const patchGate = await runDelegatedWorkCommand([
        "patch-release-gate",
        patchRecord.record.id,
        "--review-record-id",
        reviewed.record.id,
        "--merge-record-id",
        merged.record.id,
        "--rest-record-id",
        rested.record.id,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "sqlite-lifecycle-patch-release-gate",
        "--check",
        "--json"
      ]);
      expect(patchGate.record).toMatchObject({
        id: "sqlite-lifecycle-patch-release-gate",
        kind: "code_worker_patch_release_gate",
        status: "consolidated",
        planId: "sqlite-lifecycle-plan",
        workItemId: "sqlite-lifecycle-work",
        sessionId: lowered.record.sessionId,
        artifact: expect.objectContaining({
          protocol: "omega-code-worker-patch-release-gate/v0",
          stage: "consolidated",
          requiredStages: ["reviewed", "merged", "consolidated"],
          patchRef: "omega://worker-patch-captures/sqlite-lifecycle-patch",
          history: expect.arrayContaining([
            expect.objectContaining({ kind: "record_review", receiptRef: `omega://delegated-work-artifact-records/${reviewed.record.id}` }),
            expect.objectContaining({ kind: "record_merge", receiptRef: `omega://delegated-work-artifact-records/${merged.record.id}` }),
            expect.objectContaining({ kind: "record_consolidation", receiptRef: `omega://delegated-work-artifact-records/${rested.record.id}` })
          ])
        })
      });

      const listedGates = await runDelegatedWorkCommand([
        "list",
        "--store",
        delegatedWorkStorePath,
        "--kind",
        "code-worker-patch-release-gate",
        "--json"
      ]);
      expect(listedGates.records).toEqual([
        expect.objectContaining({ id: "sqlite-lifecycle-patch-release-gate", status: "consolidated" })
      ]);

      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.list()).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({ id: "sqlite-lifecycle-session-record", kind: "delegated_work_session" }),
          expect.objectContaining({ id: "sqlite-lifecycle-review-record", kind: "code_review_receipt" }),
          expect.objectContaining({ id: "sqlite-lifecycle-merge-record", kind: "merge_reconciliation_receipt" }),
          expect.objectContaining({ id: "sqlite-lifecycle-rest-record", kind: "rest_cycle_consolidation" }),
          expect.objectContaining({ id: "sqlite-lifecycle-patch-release-gate", kind: "code_worker_patch_release_gate" })
        ]));
      } finally {
        sqliteStore.close();
      }
      expect(JSON.stringify(rested)).not.toContain("sqlite lifecycle private transcript");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("evaluates and optimizes delegated-work team evidence from a SQLite local ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-eval-sqlite-cli-"));
    try {
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const dispatchReceiptPath = path.join(tmp, "dispatch-run-receipt.json");
      const workerPoolReceiptPath = path.join(tmp, "worker-pool-receipt.json");
      const dispatchReceipt = createOmegaDelegatedWorkDispatchRunReceipt({
        receiptId: "sqlite-dispatch-run-source",
        createdAt: "2026-06-01T12:40:00.000Z",
        planId: "sqlite-team-plan",
        sessionId: "sqlite-team-session",
        dispatchPlanRecordId: "sqlite-dispatch-plan-record",
        dispatchPlanRecordRef: "omega://delegated-work-artifact-records/sqlite-dispatch-plan-record",
        deliveryIds: ["sqlite-dispatch-delivery"],
        delegatedWorkRecordIds: ["sqlite-worker-record"],
        dispatched: 1,
        processed: 1,
        acknowledged: 1,
        workers: [{
          workerId: "agent:sqlite-worker",
          deliveryIds: ["sqlite-dispatch-delivery"],
          delegatedWorkRecordIds: ["sqlite-worker-record"],
          evidenceRefs: ["proof:sqlite-dispatch"],
          exitCode: 0
        }]
      });
      const workerPoolReceipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
        receiptId: "sqlite-worker-pool-source",
        poolId: "sqlite-worker-pool",
        createdAt: "2026-06-01T12:41:00.000Z",
        supervisor: { id: "agent:main", kind: "agent" },
        planId: "sqlite-team-plan",
        sessionId: "sqlite-team-session",
        workers: [{
          workerId: "agent:sqlite-worker",
          deliveryIds: ["sqlite-worker-pool-delivery"],
          delegatedWorkRecordIds: ["sqlite-worker-record"],
          attempts: 1,
          processed: 1,
          acknowledged: 1,
          failed: 0,
          exitCode: 0
        }]
      });
      await writeFile(
        dispatchReceiptPath,
        `${JSON.stringify({ id: "sqlite-dispatch-run-record", artifact: dispatchReceipt, tags: ["dispatch-run"] }, null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        workerPoolReceiptPath,
        `${JSON.stringify({ id: "sqlite-worker-pool-record", artifact: workerPoolReceipt, tags: ["worker-pool"] }, null, 2)}\n`,
        "utf8"
      );
      await runDelegatedWorkCommand(["save", dispatchReceiptPath, "--store", delegatedWorkStorePath, "--json"]);
      await runDelegatedWorkCommand(["save", workerPoolReceiptPath, "--store", delegatedWorkStorePath, "--json"]);

      const dispatchEval = await runDelegatedWorkCommand([
        "dispatch-run-eval",
        "sqlite-dispatch-run-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-id",
        "sqlite-dispatch-run-eval",
        "--eval-record-id",
        "sqlite-dispatch-run-eval-record",
        "--minimum-score",
        "1",
        "--check",
        "--json"
      ]);
      expect(dispatchEval.record).toMatchObject({
        id: "sqlite-dispatch-run-eval-record",
        kind: "dispatch_run_eval",
        status: "passed",
        planId: "sqlite-team-plan",
        sessionId: "sqlite-team-session"
      });

      const workerPoolEval = await runDelegatedWorkCommand([
        "worker-pool-eval",
        "sqlite-worker-pool-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-id",
        "sqlite-worker-pool-eval",
        "--eval-record-id",
        "sqlite-worker-pool-eval-record",
        "--minimum-score",
        "0.9",
        "--check",
        "--json"
      ]);
      expect(workerPoolEval.record).toMatchObject({
        id: "sqlite-worker-pool-eval-record",
        kind: "worker_supervisor_pool_eval",
        status: "passed",
        planId: "sqlite-team-plan",
        sessionId: "sqlite-team-session"
      });

      const optimization = await runDelegatedWorkCommand([
        "team-optimize",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        dispatchEval.record.id,
        "--eval-record-id",
        workerPoolEval.record.id,
        "--profile-id",
        "sqlite-team-optimization",
        "--profile-record-id",
        "sqlite-team-optimization-record",
        "--json"
      ]);
      expect(optimization.record).toMatchObject({
        id: "sqlite-team-optimization-record",
        kind: "team_optimization_profile",
        artifactId: "sqlite-team-optimization",
        planId: "sqlite-team-plan",
        sessionId: "sqlite-team-session",
        artifact: expect.objectContaining({
          protocol: "omega-delegated-work-team-optimization/v0",
          dispatchRunEvals: 1,
          workerPoolEvals: 1,
          sourceEvalKinds: expect.arrayContaining(["dispatch_run_eval", "worker_supervisor_pool_eval"])
        })
      });

      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.list()).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({ id: "sqlite-dispatch-run-eval-record", kind: "dispatch_run_eval" }),
          expect.objectContaining({ id: "sqlite-worker-pool-eval-record", kind: "worker_supervisor_pool_eval" }),
          expect.objectContaining({ id: "sqlite-team-optimization-record", kind: "team_optimization_profile" })
        ]));
      } finally {
        sqliteStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs a terminal worker directly into the delegated-work ledger without leaking transcript output", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-run-cli-"));
    try {
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const run = await runDelegatedWorkCommand([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('private delegated worker transcript')",
        "--task",
        "Run a terminal worker and produce delegated-work evidence.",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-terminal-worker-delegated-work",
        "--plan-id",
        "cli-terminal-worker-plan",
        "--work-item-id",
        "cli-terminal-worker-item",
        "--proof-ref",
        "proof:cli-terminal-worker",
        "--tag",
        "direct-run",
        "--json"
      ]);

      expect(run).toMatchObject({
        storePath: delegatedWorkStorePath,
        subagentSessionStorePath: subagentStorePath,
        subagentSession: {
          status: "succeeded",
          runtime: "shell",
          replayUri: expect.stringMatching(/^omega:\/\/subagent-sessions\/subagent_session_/),
          result: expect.objectContaining({
            status: "succeeded",
            exitCode: 0,
            stdoutBytes: "private delegated worker transcript".length
          })
        },
        record: {
          id: "cli-terminal-worker-delegated-work",
          kind: "delegated_work_session",
          source: "terminal-worker",
          tags: expect.arrayContaining(["terminal-worker", "direct-run"]),
          planId: "cli-terminal-worker-plan",
          workItemId: "cli-terminal-worker-item",
          status: "succeeded",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-session/v0",
            sessionId: expect.stringMatching(/^delegated-work-subagent_session_/),
            transcriptRefs: [expect.stringMatching(/^omega:\/\/subagent-sessions\/subagent_session_.*\/replay$/)],
            proofReceiptRefs: ["proof:cli-terminal-worker"]
          })
        }
      });
      expect(JSON.stringify(run)).not.toContain("private delegated worker transcript");

      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toBe("private delegated worker transcript");

      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        delegatedWorkStorePath,
        "--source",
        "terminal-worker",
        "--tag",
        "direct-run",
        "--json"
      ]);
      expect(listed.records.map((record: { id: string }) => record.id)).toEqual(["cli-terminal-worker-delegated-work"]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs a delegated worker adapter manifest into the same delegated-work ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-adapter-cli-"));
    try {
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const manifestPath = path.join(tmp, "worker-adapter.json");
      const manifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:node-cli",
        createdAt: "2026-06-01T12:00:00.000Z",
        name: "Node CLI Worker",
        runtimeKind: "code_worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write(`adapter transcript ${input.includes('adapter task')}`));"
        ],
        taskDelivery: "stdin",
        envVarRefs: ["OMEGA_ADAPTER_TEST_TOKEN"],
        roles: ["implementer"],
        capabilityRefs: ["code_edit", "test_execution", "shell"]
      });
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const savedAdapter = await runDelegatedWorkCommand([
        "adapter-save",
        manifestPath,
        "--adapter-store",
        adapterStorePath,
        "--source",
        "cli-test",
        "--tag",
        "primary",
        "--json"
      ]);
      expect(savedAdapter).toMatchObject({
        storePath: adapterStorePath,
        record: {
          adapterId: "worker-adapter:node-cli",
          runtimeKind: "code_worker",
          source: "cli-test",
          tags: expect.arrayContaining(["delegated-worker-adapter", "worker-adapter:node-cli", "primary"]),
          summary: expect.objectContaining({
            releaseGate: "delegated_work_ready",
            reviewRequired: true
          })
        }
      });

      const listedAdapters = await runDelegatedWorkCommand([
        "adapter-list",
        "--adapter-store",
        adapterStorePath,
        "--role",
        "implementer",
        "--capability",
        "code-edit",
        "--json"
      ]);
      expect(listedAdapters.records.map((record: { id: string }) => record.id)).toEqual([savedAdapter.record.id]);

      const fetchedAdapter = await runDelegatedWorkCommand([
        "adapter-get",
        savedAdapter.record.id,
        "--adapter-store",
        adapterStorePath,
        "--json"
      ]);
      expect(fetchedAdapter.record.fingerprint).toBe(savedAdapter.record.fingerprint);

      process.env.OMEGA_ADAPTER_TEST_TOKEN = "secret-test-token";
      const run = await runDelegatedWorkCommand([
        "adapter-run",
        "--adapter-id",
        savedAdapter.record.id,
        "--adapter-store",
        adapterStorePath,
        "--task",
        "adapter task: produce delegated-work evidence through a manifest.",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-worker-adapter-delegated-work",
        "--plan-id",
        "cli-worker-adapter-plan",
        "--work-item-id",
        "cli-worker-adapter-item",
        "--proof-ref",
        "proof:cli-worker-adapter",
        "--tag",
        "adapter",
        "--json"
      ]);

      expect(run).toMatchObject({
        storePath: delegatedWorkStorePath,
        adapterStorePath,
        workerAdapterRecord: {
          id: savedAdapter.record.id,
          adapterId: "worker-adapter:node-cli"
        },
        subagentSessionStorePath: subagentStorePath,
        workerAdapter: {
          protocol: "omega-delegated-worker-adapter-manifest/v0",
          adapterId: "worker-adapter:node-cli",
          command: process.execPath
        },
        subagentSession: {
          status: "succeeded",
          runtime: "shell",
          result: expect.objectContaining({
            status: "succeeded",
            stdoutBytes: "adapter transcript true".length
          })
        },
        record: {
          id: "cli-worker-adapter-delegated-work",
          kind: "delegated_work_session",
          source: "worker-adapter",
          tags: expect.arrayContaining(["worker-adapter", "worker-adapter:node-cli", "adapter"]),
          planId: "cli-worker-adapter-plan",
          workItemId: "cli-worker-adapter-item",
          status: "succeeded",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-session/v0",
            runtime: expect.objectContaining({
              kind: "terminal_worker"
            }),
            metadata: expect.objectContaining({
              workerAdapterId: "worker-adapter:node-cli",
              workerAdapterMode: "single_command"
            }),
            proofReceiptRefs: ["proof:cli-worker-adapter"]
          })
        }
      });
      expect(JSON.stringify(run)).not.toContain("adapter transcript true");
      expect(JSON.stringify(run)).not.toContain("secret-test-token");

      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toBe("adapter transcript true");
      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.get("cli-worker-adapter-delegated-work")).resolves.toMatchObject({
          id: "cli-worker-adapter-delegated-work",
          kind: "delegated_work_session",
          status: "succeeded"
        });
      } finally {
        sqliteStore.close();
      }
    } finally {
      delete process.env.OMEGA_ADAPTER_TEST_TOKEN;
      await rm(tmp, { recursive: true, force: true });
    }
  });

	  it("routes dispatch-run workers through per-worker adapter records", async () => {
	    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-mesh-cli-"));
	    try {
	      const planPath = path.join(tmp, "worker-mesh-plan.json");
	      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
	      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
	      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
	      const memoryStorePath = path.join(tmp, "memory.json");
	      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
	      const coreManifestPath = path.join(tmp, "core-adapter.json");
	      const reviewManifestPath = path.join(tmp, "review-adapter.json");
	      const learnedPlanPath = path.join(tmp, "worker-mesh-learned-plan.json");
	      const coreManifest = createOmegaDelegatedWorkerAdapterManifest({
	        adapterId: "worker-adapter:mesh-core",
	        createdAt: "2026-06-01T12:10:00.000Z",
	        name: "Mesh Core Worker",
	        runtimeKind: "code_worker",
	        command: process.execPath,
	        args: [
	          "-e",
	          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write(`core-adapter:${input.includes('Core lane')}`));"
	        ],
	        taskDelivery: "stdin",
	        roles: ["implementer"],
	        capabilityRefs: ["code_edit", "test_execution", "shell"]
	      });
	      const reviewManifest = createOmegaDelegatedWorkerAdapterManifest({
	        adapterId: "worker-adapter:mesh-review",
	        createdAt: "2026-06-01T12:11:00.000Z",
	        name: "Mesh Review Worker",
	        runtimeKind: "code_worker",
	        command: process.execPath,
	        args: [
	          "-e",
	          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write(`review-adapter:${input.includes('Review lane')}`));"
	        ],
	        taskDelivery: "stdin",
	        roles: ["reviewer"],
	        capabilityRefs: ["code_review", "test_execution", "shell"]
	      });
	      await writeFile(coreManifestPath, `${JSON.stringify(coreManifest, null, 2)}\n`, "utf8");
	      await writeFile(reviewManifestPath, `${JSON.stringify(reviewManifest, null, 2)}\n`, "utf8");
	      await writeFile(planPath, `${JSON.stringify({
	        protocol: "omega-delegated-work-dispatch-plan/v0",
	        id: "cli-worker-mesh-plan",
	        sessionId: "cli-worker-mesh-session",
	        objective: "Route a manager dispatch run through role-specific worker adapters.",
	        from: "agent:main",
	        workItems: [
	          {
	            id: "mesh-core",
	            to: "agent:mesh-core",
	            content: "Core lane implementation task.",
	            evidenceRefs: ["proof:mesh-core"]
	          },
	          {
	            id: "mesh-review",
	            to: "agent:mesh-review",
	            content: "Review lane task.",
	            evidenceRefs: ["proof:mesh-review"]
	          }
	        ]
	      }, null, 2)}\n`, "utf8");

	      const coreAdapter = await runDelegatedWorkCommand([
	        "adapter-save",
	        coreManifestPath,
	        "--adapter-store",
	        adapterStorePath,
	        "--json"
	      ]);
	      const reviewAdapter = await runDelegatedWorkCommand([
	        "adapter-save",
	        reviewManifestPath,
	        "--adapter-store",
	        adapterStorePath,
	        "--json"
	      ]);

	      const run = await runDelegatedWorkCommand([
	        "dispatch-run",
	        planPath,
	        "--mailbox-store",
	        mailboxStorePath,
	        "--store",
	        delegatedWorkStorePath,
	        "--subagent-session-store",
	        subagentStorePath,
	        "--adapter-store",
	        adapterStorePath,
	        "--worker-adapter",
	        `agent:mesh-core=${coreAdapter.record.id}`,
	        "--worker-adapter",
	        `agent:mesh-review=${reviewAdapter.record.id}`,
	        "--cwd",
	        tmp,
	        "--json"
	      ]);

	      expect(run).toMatchObject({
	        planId: "cli-worker-mesh-plan",
	        dispatched: 2,
	        acknowledged: 2,
	        processed: 2,
	        workers: expect.arrayContaining([
	          expect.objectContaining({
	            workerId: "agent:mesh-core",
	            workerAdapterRecordId: coreAdapter.record.id,
	            exitCode: 0
	          }),
	          expect.objectContaining({
	            workerId: "agent:mesh-review",
	            workerAdapterRecordId: reviewAdapter.record.id,
	            exitCode: 0
	          })
	        ]),
	        dispatchRunRecord: expect.objectContaining({
	          kind: "dispatch_run_receipt",
	          metadata: expect.objectContaining({
	            workerAdapterRoutes: {
	              "agent:mesh-core": coreAdapter.record.id,
	              "agent:mesh-review": reviewAdapter.record.id
	            }
	          })
	        }),
	        workerRecords: expect.arrayContaining([
	          expect.objectContaining({
	            workItemId: "mesh-core",
	            source: "mailbox-worker-adapter",
	            tags: expect.arrayContaining(["worker-adapter:mesh-core"]),
	            artifact: expect.objectContaining({
	              metadata: expect.objectContaining({
	                workerAdapterId: "worker-adapter:mesh-core"
	              })
	            })
	          }),
	          expect.objectContaining({
	            workItemId: "mesh-review",
	            source: "mailbox-worker-adapter",
	            tags: expect.arrayContaining(["worker-adapter:mesh-review"]),
	            artifact: expect.objectContaining({
	              metadata: expect.objectContaining({
	                workerAdapterId: "worker-adapter:mesh-review"
	              })
	            })
	          })
	        ])
	      });
	      expect(JSON.stringify(run)).not.toContain("core-adapter:true");
	      expect(JSON.stringify(run)).not.toContain("review-adapter:true");
	      const sessionStore = await readStoreJson(subagentStorePath) as {
	        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
	      };
	      expect(sessionStore.sessions.map((session) => session.result?.stdout)).toEqual(expect.arrayContaining([
	        "core-adapter:true",
	        "review-adapter:true"
	      ]));

	      const evaluation = await runDelegatedWorkCommand([
	        "dispatch-run-eval",
	        run.dispatchRunRecord.id,
	        "--store",
	        delegatedWorkStorePath,
	        "--eval-id",
	        "cli-worker-mesh-learned-eval",
	        "--check",
	        "--json"
	      ]);
	      const optimization = await runDelegatedWorkCommand([
	        "dispatch-run-optimize",
	        "--store",
	        delegatedWorkStorePath,
	        "--eval-record-id",
	        evaluation.record.id,
	        "--profile-id",
	        "cli-worker-mesh-learned-policy",
	        "--check",
	        "--json"
	      ]);
	      expect(optimization.record.artifact.metadata.dispatchPolicy).toMatchObject({
	        source: "delegated-work-dispatch-run-optimize",
	        sourceDispatchRunRecordIds: [run.dispatchRunRecord.id],
	        workerAdapterRoutes: {
	          "agent:mesh-core": coreAdapter.record.id,
	          "agent:mesh-review": reviewAdapter.record.id
	        }
	      });
	      const memory = await runDelegatedWorkCommand([
	        "team-optimization-memory",
	        optimization.record.id,
	        "--store",
	        delegatedWorkStorePath,
	        "--memory-store",
	        memoryStorePath,
	        "--agent-id",
	        "agent:main",
	        "--json"
	      ]);
	      expect(memory.record.metadata.dispatchPolicy).toMatchObject({
	        workerAdapterRoutes: {
	          "agent:mesh-core": coreAdapter.record.id,
	          "agent:mesh-review": reviewAdapter.record.id
	        }
	      });

	      await writeFile(learnedPlanPath, `${JSON.stringify({
	        protocol: "omega-delegated-work-dispatch-plan/v0",
	        id: "cli-worker-mesh-learned-plan",
	        sessionId: "cli-worker-mesh-learned-session",
	        objective: "Reuse learned worker adapter routing from team optimization memory.",
	        from: "agent:main",
	        workItems: [
	          {
	            id: "mesh-core-learned",
	            to: "agent:mesh-core",
	            content: "Core lane implementation task.",
	            evidenceRefs: ["proof:mesh-core-learned"]
	          },
	          {
	            id: "mesh-review-learned",
	            to: "agent:mesh-review",
	            content: "Review lane task.",
	            evidenceRefs: ["proof:mesh-review-learned"]
	          }
	        ]
	      }, null, 2)}\n`, "utf8");
	      const learnedRun = await runDelegatedWorkCommand([
	        "dispatch-run",
	        learnedPlanPath,
	        "--mailbox-store",
	        mailboxStorePath,
	        "--store",
	        delegatedWorkStorePath,
	        "--subagent-session-store",
	        subagentStorePath,
	        "--adapter-store",
	        adapterStorePath,
	        "--memory-store",
	        memoryStorePath,
	        "--team-optimization-memory",
	        "latest",
	        "--cwd",
	        tmp,
	        "--json"
	      ]);
	      expect(learnedRun).toMatchObject({
	        planId: "cli-worker-mesh-learned-plan",
	        dispatched: 2,
	        acknowledged: 2,
	        processed: 2,
	        learnedDispatchPolicy: expect.objectContaining({
	          source: "memory",
	          sourceRecordId: memory.record.id,
	          profileId: "cli-worker-mesh-learned-policy",
	          appliedWorkerAdapterRoutes: {
	            "agent:mesh-core": coreAdapter.record.id,
	            "agent:mesh-review": reviewAdapter.record.id
	          }
	        }),
	        workers: expect.arrayContaining([
	          expect.objectContaining({
	            workerId: "agent:mesh-core",
	            workerAdapterRecordId: coreAdapter.record.id,
	            exitCode: 0
	          }),
	          expect.objectContaining({
	            workerId: "agent:mesh-review",
	            workerAdapterRecordId: reviewAdapter.record.id,
	            exitCode: 0
	          })
	        ]),
	        dispatchRunRecord: expect.objectContaining({
	          metadata: expect.objectContaining({
	            learnedDispatchPolicy: expect.objectContaining({
	              source: "memory",
	              sourceRecordId: memory.record.id
	            })
	          })
	        })
	      });
	    } finally {
	      await rm(tmp, { recursive: true, force: true });
	    }
	  });

  it("infers mailbox worker adapters from claimed delivery metadata", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-delivery-routed-worker-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const manifestPath = path.join(tmp, "delivery-routed-adapter.json");
      const manifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:delivery-routed",
        createdAt: "2026-06-01T12:20:00.000Z",
        name: "Delivery Routed Worker",
        runtimeKind: "code_worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('delivery-route:' + input.includes('Delivery-routed adapter task.')));"
        ],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: ["code_edit", "shell"]
      });
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const savedAdapter = await runDelegatedWorkCommand([
        "adapter-save",
        manifestPath,
        "--adapter-store",
        adapterStorePath,
        "--json"
      ]);

      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "delivery-routed-worker-session",
        objective: "Route a claimed delivery to its assigned worker adapter.",
        createdAt: "2026-06-01T12:20:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:auto-worker", kind: "subagent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "delivery-routed-worker-delivery",
        sessionId: "delivery-routed-worker-session",
        createdAt: "2026-06-01T12:21:00.000Z",
        message: {
          id: "msg_delivery_routed_worker",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:auto-worker", kind: "subagent" },
          intent: "delegation",
          taskId: "delivery-routed-work",
          content: "Delivery-routed adapter task.",
          timestamp: "2026-06-01T12:21:00.000Z",
          metadata: {
            workerAdapterRecordId: savedAdapter.record.id
          }
        },
        requiresAck: true,
        evidenceRefs: ["proof:delivery-routed"]
      });

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "delivery-routed-worker-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:auto-worker",
        "--adapter-store",
        adapterStorePath,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--json"
      ]);

      expect(run).toMatchObject({
        processed: 1,
        results: [
          expect.objectContaining({
            workerAdapterRouteSource: "delivery",
            workerAdapter: expect.objectContaining({
              adapterId: "worker-adapter:delivery-routed"
            }),
            record: expect.objectContaining({
              source: "mailbox-worker-adapter",
              workItemId: "delivery-routed-work",
              artifact: expect.objectContaining({
                metadata: expect.objectContaining({
                  workerAdapterRecordId: savedAdapter.record.id,
                  workerAdapterId: "worker-adapter:delivery-routed",
                  mailboxDeliveryId: "delivery-routed-worker-delivery"
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              id: "delivery-routed-worker-delivery",
              status: "acknowledged",
              acknowledgement: expect.objectContaining({
                metadata: expect.objectContaining({
                  workerAdapterId: "worker-adapter:delivery-routed",
                  workerAdapterRouteSource: "delivery"
                })
              })
            })
          })
        ]
      });
      expect(JSON.stringify(run)).not.toContain("delivery-route:true");
      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toBe("delivery-route:true");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs a bounded worker supervisor pool across routed mailbox workers", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const implManifestPath = path.join(tmp, "impl-adapter.json");
      const reviewManifestPath = path.join(tmp, "review-adapter.json");
      const implManifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:pool-implementer",
        createdAt: "2026-06-01T12:25:00.000Z",
        name: "Pool Implementer",
        runtimeKind: "code_worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('pool-impl:' + input.includes('Implement the pool task.')));"
        ],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: ["code_edit"]
      });
      const reviewManifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:pool-reviewer",
        createdAt: "2026-06-01T12:25:10.000Z",
        name: "Pool Reviewer",
        runtimeKind: "review_worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('pool-review:' + input.includes('Review the pool task.')));"
        ],
        taskDelivery: "stdin",
        roles: ["reviewer"],
        capabilityRefs: ["code_review"]
      });
      await writeFile(implManifestPath, `${JSON.stringify(implManifest, null, 2)}\n`, "utf8");
      await writeFile(reviewManifestPath, `${JSON.stringify(reviewManifest, null, 2)}\n`, "utf8");
      const implAdapter = await runDelegatedWorkCommand(["adapter-save", implManifestPath, "--adapter-store", adapterStorePath, "--json"]);
      const reviewAdapter = await runDelegatedWorkCommand(["adapter-save", reviewManifestPath, "--adapter-store", adapterStorePath, "--json"]);
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "worker-pool-session",
        objective: "Run a bounded worker supervisor pool.",
        createdAt: "2026-06-01T12:26:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:impl", kind: "subagent" } },
          { role: "worker", endpoint: { id: "agent:reviewer", kind: "subagent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "worker-pool-impl-delivery",
        sessionId: "worker-pool-session",
        createdAt: "2026-06-01T12:26:10.000Z",
        message: {
          id: "worker-pool-impl-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:impl", kind: "subagent" },
          intent: "delegation",
          taskId: "worker-pool-impl",
          content: "Implement the pool task.",
          timestamp: "2026-06-01T12:26:10.000Z",
          metadata: { workerAdapterRecordId: implAdapter.record.id }
        },
        requiresAck: true,
        evidenceRefs: ["proof:worker-pool-impl"]
      });
      await mailboxStore.appendDelivery({
        id: "worker-pool-review-delivery",
        sessionId: "worker-pool-session",
        createdAt: "2026-06-01T12:26:20.000Z",
        message: {
          id: "worker-pool-review-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:reviewer", kind: "subagent" },
          intent: "delegation",
          taskId: "worker-pool-review",
          content: "Review the pool task.",
          timestamp: "2026-06-01T12:26:20.000Z",
          metadata: { workerAdapterRecordId: reviewAdapter.record.id }
        },
        requiresAck: true,
        evidenceRefs: ["proof:worker-pool-review"]
      });

      const run = await runDelegatedWorkCommand([
        "worker-pool",
        "worker-pool-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker",
        "agent:impl",
        "--worker",
        "agent:reviewer",
        "--cwd",
        tmp,
        "--max-deliveries-per-worker",
        "1",
        "--parallel",
        "--json"
      ]);

      expect(run).toMatchObject({
        poolId: "worker-pool-worker_pool_session",
        sessionId: "worker-pool-session",
        workerExecutionMode: "parallel",
        workerConcurrency: 2,
        metrics: {
          workers: 2,
          readyWorkers: 2,
          processed: 2,
          acknowledged: 2,
          failedWorkers: 0,
          completionRate: 1,
          acknowledgementRate: 1
        },
        poolRecord: expect.objectContaining({
          kind: "worker_supervisor_pool_receipt",
          status: "ready",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-worker-supervisor-pool/v0",
            workers: [
              expect.objectContaining({ workerId: "agent:impl", status: "ready", processed: 1 }),
              expect.objectContaining({ workerId: "agent:reviewer", status: "ready", processed: 1 })
            ]
          })
        }),
        workerRecords: expect.arrayContaining([
          expect.objectContaining({ kind: "delegated_work_session", workItemId: "worker-pool-impl" }),
          expect.objectContaining({ kind: "delegated_work_session", workItemId: "worker-pool-review" })
        ])
      });
      expect(JSON.stringify(run)).not.toContain("pool-impl:true");
      expect(JSON.stringify(run)).not.toContain("pool-review:true");
      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions.map((session) => session.result?.stdout).sort()).toEqual(["pool-impl:true", "pool-review:true"]);
      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.list()).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({
            id: run.poolRecord.id,
            kind: "worker_supervisor_pool_receipt",
            status: "ready"
          }),
          expect.objectContaining({
            kind: "delegated_work_session",
            workItemId: "worker-pool-impl"
          }),
          expect.objectContaining({
            kind: "delegated_work_session",
            workItemId: "worker-pool-review"
          })
        ]));
      } finally {
        sqliteStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reuses learned worker-pool policy memory for adapter routes, concurrency, and retry hints", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-learned-policy-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const memoryStorePath = path.join(tmp, "memory.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const implManifestPath = path.join(tmp, "learned-impl-adapter.json");
      const reviewManifestPath = path.join(tmp, "learned-review-adapter.json");
      const implManifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:learned-pool-impl",
        createdAt: "2026-06-06T10:00:00.000Z",
        name: "Learned Pool Implementer",
        runtimeKind: "code_worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('learned-pool-impl:' + input.includes('Implement via learned pool.')));"
        ],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: ["code_edit"]
      });
      const reviewManifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:learned-pool-review",
        createdAt: "2026-06-06T10:00:10.000Z",
        name: "Learned Pool Reviewer",
        runtimeKind: "review_worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('learned-pool-review:' + input.includes('Review via learned pool.')));"
        ],
        taskDelivery: "stdin",
        roles: ["reviewer"],
        capabilityRefs: ["code_review"]
      });
      await writeFile(implManifestPath, `${JSON.stringify(implManifest, null, 2)}\n`, "utf8");
      await writeFile(reviewManifestPath, `${JSON.stringify(reviewManifest, null, 2)}\n`, "utf8");
      const implAdapter = await runDelegatedWorkCommand(["adapter-save", implManifestPath, "--adapter-store", adapterStorePath, "--json"]);
      const reviewAdapter = await runDelegatedWorkCommand(["adapter-save", reviewManifestPath, "--adapter-store", adapterStorePath, "--json"]);

      const memoryRecord = await new FileMemoryStore(memoryStorePath).put({
        kind: "procedural",
        scope: "agent",
        agentId: "agent:main",
        content: "Reuse the measured worker-pool topology for Terminal-Bench repair lanes.",
        tags: ["delegated-work", "team-optimization", "dispatch-policy", "worker-pool-policy"],
        importance: 0.9,
        metadata: {
          source: "delegated-work-team-optimization",
          profileId: "learned-worker-pool-policy",
          supervisorPoolPolicy: {
            source: "delegated-work-worker-pool-optimize",
            sourceEvalRecordIds: ["learned-worker-pool-eval-record"],
            sourceEvalIds: ["learned-worker-pool-eval"],
            sourceSupervisorPoolRecordIds: ["learned-worker-pool-source-record"],
            workerAdapterRoutes: {
              "agent:learned-impl": implAdapter.record.id,
              "agent:learned-review": reviewAdapter.record.id
            },
            workerExecutionMode: "parallel",
            workerConcurrency: 2,
            workerMaxRetries: 1,
            retryPolicy: { maxRetries: 1 }
          }
        }
      });

      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "learned-worker-pool-session",
        objective: "Run a worker pool from learned policy memory.",
        createdAt: "2026-06-06T10:01:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:learned-impl", kind: "subagent" } },
          { role: "worker", endpoint: { id: "agent:learned-review", kind: "subagent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "learned-worker-pool-impl-delivery",
        sessionId: "learned-worker-pool-session",
        createdAt: "2026-06-06T10:01:10.000Z",
        message: {
          id: "learned-worker-pool-impl-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:learned-impl", kind: "subagent" },
          intent: "delegation",
          taskId: "learned-worker-pool-impl",
          content: "Implement via learned pool.",
          timestamp: "2026-06-06T10:01:10.000Z"
        },
        requiresAck: true,
        evidenceRefs: ["proof:learned-worker-pool-impl"]
      });
      await mailboxStore.appendDelivery({
        id: "learned-worker-pool-review-delivery",
        sessionId: "learned-worker-pool-session",
        createdAt: "2026-06-06T10:01:20.000Z",
        message: {
          id: "learned-worker-pool-review-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:learned-review", kind: "subagent" },
          intent: "delegation",
          taskId: "learned-worker-pool-review",
          content: "Review via learned pool.",
          timestamp: "2026-06-06T10:01:20.000Z"
        },
        requiresAck: true,
        evidenceRefs: ["proof:learned-worker-pool-review"]
      });

      // GATE-RW-212 round 4. The only learned policy in this store came from a `needs_review`
      // profile, which the readiness gate writes as QUARANTINED memory. `latest` no longer hands
      // a policy recall refuses to a supervised pool, so reusing this one is now a DELIBERATE act
      // (`--include-quarantined`), exactly as `omega memory search` already spells it. Everything
      // this test proves about adapter routes, concurrency and retry hints is unchanged below.
      await expect(runDelegatedWorkCommand([
        "worker-pool",
        "learned-worker-pool-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--memory-store",
        memoryStorePath,
        "--team-optimization-memory",
        "latest",
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker",
        "agent:learned-impl",
        "--json"
      ])).rejects.toThrow(/No ready delegated-work team optimization memory to reuse/);

      const run = await runDelegatedWorkCommand([
        "worker-pool",
        "learned-worker-pool-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--memory-store",
        memoryStorePath,
        "--team-optimization-memory",
        "latest",
        "--include-quarantined",
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker",
        "agent:learned-impl",
        "--worker",
        "agent:learned-review",
        "--cwd",
        tmp,
        "--max-deliveries-per-worker",
        "1",
        "--json"
      ]);

      expect(run).toMatchObject({
        poolId: "worker-pool-learned_worker_pool_session",
        sessionId: "learned-worker-pool-session",
        workerExecutionMode: "parallel",
        workerConcurrency: 2,
        retryPolicy: {
          maxRetries: 1
        },
        learnedWorkerPoolPolicy: expect.objectContaining({
          source: "memory",
          sourceRecordId: memoryRecord.id,
          profileId: "learned-worker-pool-policy",
          sourceSupervisorPoolRecordIds: ["learned-worker-pool-source-record"],
          workerExecutionMode: "parallel",
          workerConcurrency: 2,
          workerMaxRetries: 1,
          appliedWorkerAdapterRoutes: {
            "agent:learned-impl": implAdapter.record.id,
            "agent:learned-review": reviewAdapter.record.id
          }
        }),
        metrics: {
          workers: 2,
          readyWorkers: 2,
          processed: 2,
          acknowledged: 2,
          failedWorkers: 0
        },
        poolRecord: expect.objectContaining({
          kind: "worker_supervisor_pool_receipt",
          status: "ready",
          metadata: expect.objectContaining({
            learnedWorkerPoolPolicy: expect.objectContaining({
              sourceRecordId: memoryRecord.id,
              workerMaxRetries: 1
            })
          }),
          artifact: expect.objectContaining({
            workerExecutionMode: "parallel",
            workerConcurrency: 2,
            workers: [
              expect.objectContaining({
                workerId: "agent:learned-impl",
                adapterRecordId: implAdapter.record.id
              }),
              expect.objectContaining({
                workerId: "agent:learned-review",
                adapterRecordId: reviewAdapter.record.id
              })
            ],
            metadata: expect.objectContaining({
              learnedWorkerPoolPolicy: expect.objectContaining({
                sourceRecordId: memoryRecord.id,
                workerMaxRetries: 1
              }),
              retryPolicy: expect.objectContaining({
                maxRetries: 1
              })
            })
          })
        })
      });
      expect(JSON.stringify(run)).not.toContain("learned-pool-impl:true");
      expect(JSON.stringify(run)).not.toContain("learned-pool-review:true");
      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions.map((session) => session.result?.stdout).sort()).toEqual([
        "learned-pool-impl:true",
        "learned-pool-review:true"
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs a bounded worker supervisor pool through the native no-UI code-worker", { timeout: 60_000 }, async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-native-code-worker-pool-cli-"));
    const provider = await startDeterministicCodeWorkerProvider();
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-pool-session",
        objective: "Run a native no-UI code-worker supervisor pool.",
        createdAt: "2026-06-03T16:10:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:native-pool-impl", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:native-pool-review", kind: "agent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "native-code-worker-pool-impl-delivery",
        sessionId: "native-code-worker-pool-session",
        createdAt: "2026-06-03T16:10:10.000Z",
        message: {
          id: "native-code-worker-pool-impl-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:native-pool-impl", kind: "agent" },
          intent: "delegation",
          taskId: "native-code-worker-pool-impl",
          content: "Implement the native code-worker pool proof.",
          timestamp: "2026-06-03T16:10:10.000Z"
        },
        requiresAck: true,
        evidenceRefs: ["proof:native-code-worker-pool-impl"]
      });
      await mailboxStore.appendDelivery({
        id: "native-code-worker-pool-review-delivery",
        sessionId: "native-code-worker-pool-session",
        createdAt: "2026-06-03T16:10:20.000Z",
        message: {
          id: "native-code-worker-pool-review-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:native-pool-review", kind: "agent" },
          intent: "delegation",
          taskId: "native-code-worker-pool-review",
          content: "Review the native code-worker pool proof.",
          timestamp: "2026-06-03T16:10:20.000Z"
        },
        requiresAck: true,
        evidenceRefs: ["proof:native-code-worker-pool-review"]
      });

      const run = await runDelegatedWorkCommand([
        "worker-pool",
        "native-code-worker-pool-session",
        "--native-code-worker",
        "--base-url",
        provider.baseUrl,
        "--model",
        "deterministic-native-worker",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--interactive-session-store",
        delegatedWorkStorePath,
        "--worker",
        "agent:native-pool-impl",
        "--worker",
        "agent:native-pool-review",
        "--max-deliveries-per-worker",
        "1",
        "--parallel",
        "--include-mailbox-context",
        "--json"
      ]);

      expect(run).toMatchObject({
        poolId: "worker-pool-native_code_worker_pool_session",
        sessionId: "native-code-worker-pool-session",
        workerExecutor: "native_code_worker",
        workerExecutionMode: "parallel",
        workerConcurrency: 2,
        metrics: {
          workers: 2,
          readyWorkers: 2,
          processed: 2,
          acknowledged: 2,
          failedWorkers: 0,
          completionRate: 1,
          acknowledgementRate: 1
        },
        workers: expect.arrayContaining([
          expect.objectContaining({
            workerId: "agent:native-pool-impl",
            executor: "native_code_worker",
            attempt: 1,
            exitCode: 0
          }),
          expect.objectContaining({
            workerId: "agent:native-pool-review",
            executor: "native_code_worker",
            attempt: 1,
            exitCode: 0
          })
        ]),
        poolRecord: expect.objectContaining({
          kind: "worker_supervisor_pool_receipt",
          status: "ready",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-worker-supervisor-pool/v0",
            metadata: expect.objectContaining({
              workerExecutor: "native_code_worker"
            }),
            workers: [
              expect.objectContaining({
                workerId: "agent:native-pool-impl",
                status: "ready",
                processed: 1,
                metadata: expect.objectContaining({ workerExecutor: "native_code_worker" })
              }),
              expect.objectContaining({
                workerId: "agent:native-pool-review",
                status: "ready",
                processed: 1,
                metadata: expect.objectContaining({ workerExecutor: "native_code_worker" })
              })
            ]
          })
        }),
        workerRecords: expect.arrayContaining([
          expect.objectContaining({
            source: "omega-cli:code-worker-chat",
            workItemId: "native-code-worker-pool-impl",
            artifact: expect.objectContaining({
              worker: expect.objectContaining({ id: "agent:native-pool-impl" }),
              runtime: expect.objectContaining({ kind: "code_worker" }),
              evidenceRefs: expect.arrayContaining(["proof:native-code-worker-pool-impl"])
            })
          }),
          expect.objectContaining({
            source: "omega-cli:code-worker-chat",
            workItemId: "native-code-worker-pool-review",
            artifact: expect.objectContaining({
              worker: expect.objectContaining({ id: "agent:native-pool-review" }),
              runtime: expect.objectContaining({ kind: "code_worker" }),
              evidenceRefs: expect.arrayContaining(["proof:native-code-worker-pool-review"])
            })
          })
        ])
      });

      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("native-code-worker-pool-session");
      expect(snapshot.summary.deliveryCount).toBe(6);
      expect(snapshot.summary.acknowledgedCount).toBe(6);
      const interactiveSessions = await new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath).list({
        kind: "interactive_worker_session"
      });
      expect(interactiveSessions).toHaveLength(2);

      const evaluation = await runDelegatedWorkCommand([
        "worker-pool-eval",
        run.poolRecord.id,
        "--store",
        delegatedWorkStorePath,
        "--minimum-score",
        "1",
        "--check",
        "--json"
      ]);
      expect(evaluation.record).toMatchObject({
        status: "passed",
        artifact: expect.objectContaining({
          score: 1,
          metrics: expect.objectContaining({
            workers: 2,
            readyWorkers: 2,
            processed: 2,
            acknowledged: 2,
            completionRate: 1,
            acknowledgementRate: 1,
            evidenceCoverageRate: 1
          })
        })
      });
      expect(provider.skepticCalls()).toBe(2);
    } finally {
      await closeTestServer(provider.server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("routes worker-pool lanes through ready worker-runtime admission records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-runtime-admission-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const contract = createOmegaWorkerRuntimeContract({
        runtimeId: "worker-runtime:admitted-pool",
        createdAt: "2026-06-01T12:27:00.000Z",
        name: "Admitted Pool Runtime",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'result',content:'admitted-runtime:'+input.includes('Use admitted runtime.'),evidenceRefs:['proof:admitted-runtime'],artifactRefs:['artifact:admitted-runtime']})+'\\n'));"
        ],
        taskDelivery: "stdin",
        capabilityRefs: ["code_edit", "shell"]
      });
      const runtimeSession = await runOmegaWorkerRuntimeSession(contract, {
        task: "Use admitted runtime.",
        sandbox: new LocalSandbox({
          mode: "local",
          root: tmp,
          inheritEnv: true
        }),
        sessionId: "worker-runtime-session:admitted-pool",
        evidenceRefs: ["proof:worker-runtime-session"]
      });
      const runtimeEval = evaluateOmegaWorkerRuntimeSession(runtimeSession, {
        evalId: "worker-runtime-eval:admitted-pool",
        evaluatedAt: "2026-06-01T12:27:10.000Z"
      });
      const runtimeAdmission = createOmegaWorkerRuntimeAdmission({
        admissionId: "worker-runtime-admission:admitted-pool",
        generatedAt: "2026-06-01T12:27:20.000Z",
        contract,
        session: runtimeSession,
        evaluation: runtimeEval,
        adapterOptions: {
          adapterId: "worker-adapter:admitted-runtime",
          roles: ["implementer"],
          capabilityRefs: ["code_edit", "shell"]
        }
      });
      expect(runtimeAdmission.ready).toBe(true);
      await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:admitted-runtime",
        admission: runtimeAdmission,
        source: "cli-test",
        tags: ["pool"]
      });
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "worker-runtime-pool-session",
        objective: "Run worker pool through an admitted runtime.",
        createdAt: "2026-06-01T12:27:30.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:admitted", kind: "subagent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "worker-runtime-pool-delivery",
        sessionId: "worker-runtime-pool-session",
        createdAt: "2026-06-01T12:27:40.000Z",
        message: {
          id: "worker-runtime-pool-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:admitted", kind: "subagent" },
          intent: "delegation",
          taskId: "worker-runtime-pool-task",
          content: "Use admitted runtime.",
          timestamp: "2026-06-01T12:27:40.000Z",
          metadata: {}
        },
        requiresAck: true,
        evidenceRefs: ["proof:worker-runtime-pool"]
      });

      const run = await runDelegatedWorkCommand([
        "worker-pool",
        "worker-runtime-pool-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker-runtime-admission-store",
        admissionStorePath,
        "--worker-runtime-admission",
        "agent:admitted=admission:admitted-runtime",
        "--worker",
        "agent:admitted",
        "--cwd",
        tmp,
        "--max-deliveries-per-worker",
        "1",
        "--json"
      ]);

      expect(run).toMatchObject({
        poolId: "worker-pool-worker_runtime_pool_session",
        workerRuntimeAdmissions: [
          expect.objectContaining({
            workerId: "agent:admitted",
            admissionRecordId: "admission:admitted-runtime",
            admissionId: "worker-runtime-admission:admitted-pool",
            runtimeId: "worker-runtime:admitted-pool",
            evalId: "worker-runtime-eval:admitted-pool",
            status: "passed",
            adapterId: "worker-adapter:admitted-runtime",
            adapterRecordId: "worker-adapter:admitted-runtime"
          })
        ],
        metrics: {
          workers: 1,
          readyWorkers: 1,
          processed: 1,
          acknowledged: 1,
          failedWorkers: 0
        },
        poolRecord: expect.objectContaining({
          artifact: expect.objectContaining({
            protocol: "omega-delegated-worker-supervisor-pool/v0",
            workers: [
              expect.objectContaining({
                workerId: "agent:admitted",
                adapterId: "worker-adapter:admitted-runtime",
                adapterRecordId: "worker-adapter:admitted-runtime",
                runtimeKind: "terminal_worker",
                roles: expect.arrayContaining(["implementer"]),
                capabilityRefs: expect.arrayContaining(["code_edit", "shell"]),
                metadata: expect.objectContaining({
                  workerRuntimeAdmissionRecordId: "admission:admitted-runtime",
                  workerRuntimeAdmissionId: "worker-runtime-admission:admitted-pool",
                  workerRuntimeId: "worker-runtime:admitted-pool",
                  workerRuntimeEvalId: "worker-runtime-eval:admitted-pool",
                  workerRuntimeAdmissionStatus: "passed"
                })
              })
            ]
          })
        })
      });
      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:admitted-runtime",
          metadata: expect.objectContaining({
            workerRuntimeAdmissionRecordId: "admission:admitted-runtime",
            workerRuntimeId: "worker-runtime:admitted-pool"
          })
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("auto-selects control-ready worker-runtime admissions for worker-pool lanes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-runtime-admission-auto-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const runtimeAdmission = await createControlReadyWorkerRuntimeAdmission(tmp, {
        runtimeId: "worker-runtime:auto-admitted-pool",
        admissionId: "worker-runtime-admission:auto-admitted-pool",
        sessionId: "worker-runtime-session:auto-admitted-pool",
        evalId: "worker-runtime-eval:auto-admitted-pool",
        adapterId: "worker-adapter:auto-admitted-pool-runtime",
        task: "Use auto selected worker pool runtime.",
        resultPrefix: "auto-pool"
      });
      await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:auto-admitted-pool-runtime",
        admission: runtimeAdmission,
        source: "cli-test",
        tags: ["auto-pool"]
      });
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "auto-worker-runtime-pool-session",
        objective: "Run worker pool through an auto-selected admitted runtime.",
        createdAt: "2026-06-01T13:31:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:auto-pool-impl", kind: "subagent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "auto-worker-runtime-pool-delivery",
        sessionId: "auto-worker-runtime-pool-session",
        createdAt: "2026-06-01T13:31:10.000Z",
        message: {
          id: "auto-worker-runtime-pool-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:auto-pool-impl", kind: "subagent" },
          intent: "delegation",
          taskId: "auto-worker-runtime-pool-task",
          content: "Use auto selected worker pool runtime.",
          timestamp: "2026-06-01T13:31:10.000Z",
          metadata: {}
        },
        requiresAck: true,
        evidenceRefs: ["proof:auto-worker-runtime-pool"]
      });

      const run = await runDelegatedWorkCommand([
        "worker-pool",
        "auto-worker-runtime-pool-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker-runtime-admission-store",
        admissionStorePath,
        "--worker-runtime-admission-auto",
        "--worker-runtime-admission-tag",
        "auto-pool",
        "--worker",
        "agent:auto-pool-impl",
        "--cwd",
        tmp,
        "--max-deliveries-per-worker",
        "1",
        "--json"
      ]);

      expect(run).toMatchObject({
        workerRuntimeAdmissions: [
          expect.objectContaining({
            workerId: "agent:auto-pool-impl",
            selection: "auto",
            admissionRecordId: "admission:auto-admitted-pool-runtime",
            admissionId: "worker-runtime-admission:auto-admitted-pool",
            runtimeId: "worker-runtime:auto-admitted-pool",
            evalId: "worker-runtime-eval:auto-admitted-pool",
            status: "passed",
            controlReady: true,
            controlAnswers: 1,
            adapterId: "worker-adapter:auto-admitted-pool-runtime",
            adapterRecordId: "worker-adapter:auto-admitted-pool-runtime"
          })
        ],
        metrics: {
          workers: 1,
          readyWorkers: 1,
          processed: 1,
          acknowledged: 1,
          failedWorkers: 0
        },
        poolRecord: expect.objectContaining({
          artifact: expect.objectContaining({
            protocol: "omega-delegated-worker-supervisor-pool/v0",
            workers: [
              expect.objectContaining({
                workerId: "agent:auto-pool-impl",
                adapterId: "worker-adapter:auto-admitted-pool-runtime",
                adapterRecordId: "worker-adapter:auto-admitted-pool-runtime",
                metadata: expect.objectContaining({
                  workerRuntimeAdmissionRecordId: "admission:auto-admitted-pool-runtime",
                  workerRuntimeAdmissionId: "worker-runtime-admission:auto-admitted-pool",
                  workerRuntimeId: "worker-runtime:auto-admitted-pool",
                  workerRuntimeEvalId: "worker-runtime-eval:auto-admitted-pool",
                  workerRuntimeAdmissionStatus: "passed",
                  workerRuntimeAdmissionSelection: "auto"
                })
              })
            ],
            metadata: expect.objectContaining({
              workerRuntimeAdmissions: [
                expect.objectContaining({
                  workerId: "agent:auto-pool-impl",
                  selection: "auto",
                  admissionRecordId: "admission:auto-admitted-pool-runtime"
                })
              ]
            })
          })
        })
      });
      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:auto-admitted-pool-runtime",
          metadata: expect.objectContaining({
            workerId: "agent:auto-pool-impl",
            workerRuntimeAdmissionRecordId: "admission:auto-admitted-pool-runtime",
            workerRuntimeAdmissionSelection: "auto",
            workerRuntimeControlReady: true,
            sourceAdmissionStore: true
          })
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("streams hosted worker-control answers through worker-pool lanes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-hosted-control-stream-cli-"));
    let server: Server | undefined;
    try {
      const mailboxStorePath = path.join(tmp, "hosted-worker-pool-mailboxes.json");
      const subagentStorePath = path.join(tmp, "hosted-worker-pool-subagents.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-worker-pool-delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      let streamRequests = 0;
      await mailboxStore.saveSession({
        id: "hosted-worker-pool-session",
        objective: "Supervise a hosted worker pool lane with streamed control.",
        createdAt: "2026-06-01T16:10:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:pool-worker", kind: "subagent" } }
        ],
        evidenceRefs: ["roadmap:hosted-worker-pool-control-stream"]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-worker-pool-work",
        sessionId: "hosted-worker-pool-session",
        createdAt: "2026-06-01T16:10:10.000Z",
        message: {
          id: "hosted-worker-pool-work-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:pool-worker", kind: "subagent" },
          intent: "delegation",
          taskId: "hosted-worker-pool-task",
          content: "Ask the supervisor for the pool answer, then finish.",
          timestamp: "2026-06-01T16:10:10.000Z"
        },
        requiresAck: true,
        evidenceRefs: ["proof:hosted-worker-pool-work"]
      });
      const workerScript = [
        "const fs=require('fs');",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "if(!control){ console.error('missing control file env'); process.exit(3); }",
        "process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'question',content:'What answer should this worker-pool lane use?',evidenceRefs:['proof:hosted-worker-pool-question']})+'\\n');",
        "const deadline=Date.now()+4000;",
        "let line='';",
        "while(Date.now()<deadline){",
        "  if(fs.existsSync(control)){ const text=fs.readFileSync(control,'utf8').trim(); if(text){ line=text.split('\\n')[0]; break; } }",
        "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);",
        "}",
        "if(!line){ console.error('no hosted worker-pool control answer'); process.exit(2); }",
        "const record=JSON.parse(line);",
        "process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'result',content:'pool lane answer read: '+record.content,evidenceRefs:['proof:hosted-worker-pool-result']})+'\\n');"
      ].join(" ");

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-worker-pool-session") {
            const snapshot = await mailboxStore.snapshot("hosted-worker-pool-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-worker-pool-session/events") {
            streamRequests += 1;
            const snapshot = await mailboxStore.snapshot("hosted-worker-pool-session");
            const afterSequence = Number(url.searchParams.get("afterSequence") ?? "0");
            const parentDeliveryId = url.searchParams.get("parentDeliveryId");
            const toId = url.searchParams.get("toId");
            const workerTurnKind = url.searchParams.get("workerTurnKind");
            const answer = snapshot.deliveries.find((delivery) =>
              delivery.sequence > afterSequence &&
              delivery.parentDeliveryId === parentDeliveryId &&
              delivery.message.to.id === toId &&
              delivery.message.metadata?.workerTurnKind === workerTurnKind
            );
            response.statusCode = 200;
            response.setHeader("content-type", "text/event-stream; charset=utf-8");
            response.setHeader("cache-control", "no-cache");
            response.write(": omega-agent-mailbox-events/v0\n\n");
            if (answer !== undefined) {
              sendTestSseEvent(response, String(answer.sequence), "agent-mailbox.delivery", {
                protocol: "omega-agent-mailbox-delivery-event/v0",
                sessionId: "hosted-worker-pool-session",
                sequence: answer.sequence,
                delivery: agentMailboxDeliveryToJson(answer),
                summary: summarizeAgentMailboxDelivery(answer)
              });
            }
            sendTestSseEvent(response, String(answer?.sequence ?? afterSequence), "done", {
              protocol: "omega-agent-mailbox-delivery-event-stream-complete/v0",
              sessionId: "hosted-worker-pool-session",
              count: answer === undefined ? 0 : 1,
              reason: answer === undefined ? "timeout" : "limit"
            });
            response.end();
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-worker-pool-session/claim") {
            const body = await readTestJson(request);
            const delivery = await mailboxStore.claimNextDelivery(
              { sessionId: "hosted-worker-pool-session", toId: "agent:pool-worker" },
              body.claimer as never,
              { ...(isRecord(body.metadata) ? { metadata: body.metadata as never } : {}) }
            );
            sendTestJson(response, 200, delivery === undefined
              ? { claimed: false }
              : { claimed: true, delivery: agentMailboxDeliveryToJson(delivery), summary: summarizeAgentMailboxDelivery(delivery) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-worker-pool-session/deliveries") {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            if (delivery.message.metadata?.workerTurnKind === "question") {
              await mailboxStore.appendDelivery({
                id: "hosted-worker-pool-answer",
                sessionId: "hosted-worker-pool-session",
                parentDeliveryId: delivery.id,
                ...(delivery.threadId !== undefined ? { threadId: delivery.threadId } : {}),
                requiresAck: true,
                message: {
                  id: "hosted-worker-pool-answer-message",
                  from: { id: "agent:main", kind: "agent" },
                  to: { id: "agent:pool-worker", kind: "subagent" },
                  intent: "response",
                  content: "use streamed pool control answer",
                  timestamp: "2026-06-01T16:10:11.000Z",
                  metadata: {
                    workerTurnKind: "answer",
                    workerControlResponderId: "hosted-pool-supervisor"
                  }
                },
                evidenceRefs: ["proof:hosted-worker-pool-answer"]
              });
            }
            sendTestJson(response, 201, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          if (method === "GET" && url.pathname === "/delegated-work-artifacts") {
            const records = await delegatedWorkStore.list();
            sendTestJson(response, 200, {
              delegatedWorkArtifacts: records.map(omegaDelegatedWorkArtifactRecordToJson),
              count: records.length
            });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          const ackMatch = url.pathname.match(/^\/agent-mailbox-deliveries\/([^/]+)\/ack$/);
          if (method === "POST" && ackMatch) {
            const delivery = await mailboxStore.acknowledgeDelivery(decodeURIComponent(ackMatch[1]!), await readTestJson(request) as never);
            sendTestJson(response, 200, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const run = await runDelegatedWorkCommand([
        "worker-pool",
        "hosted-worker-pool-session",
        "--server",
        serverUrl,
        "--worker",
        "agent:pool-worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--max-deliveries-per-worker",
        "1",
        "--parse-worker-events",
        "--worker-control-stream-server",
        "--worker-control-poll-ms",
        "10",
        "--worker-control-poll-timeout-ms",
        "3000",
        "--timeout-ms",
        "5000",
        "--json"
      ]);

      expect(streamRequests).toBe(1);
      expect(run).toMatchObject({
        serverUrl,
        sessionId: "hosted-worker-pool-session",
        metrics: {
          workers: 1,
          readyWorkers: 1,
          processed: 1,
          acknowledged: 1,
          failedWorkers: 0,
          completionRate: 1,
          acknowledgementRate: 1
        },
        poolRecord: expect.objectContaining({
          kind: "worker_supervisor_pool_receipt",
          status: "ready"
        }),
        workerRecords: [
          expect.objectContaining({
            kind: "delegated_work_session",
            status: "succeeded",
            workItemId: "hosted-worker-pool-task"
          })
        ]
      });
      const snapshot = await mailboxStore.snapshot("hosted-worker-pool-session");
      expect(snapshot.deliveries.find((delivery) => delivery.id === "hosted-worker-pool-answer")).toMatchObject({
        status: "acknowledged",
        acknowledgement: expect.objectContaining({
          status: "handled",
          metadata: expect.objectContaining({
            workerControlProtocol: "omega-worker-control-channel/v0"
          })
        })
      });
      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toContain("pool lane answer read: use streamed pool control answer");
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("retries failed worker pool deliveries as child deliveries with recovery evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-retry-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const manifestPath = path.join(tmp, "retry-adapter.json");
      const attemptPath = path.join(tmp, "retry-attempt.txt");
      const manifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:pool-retry",
        createdAt: "2026-06-01T12:27:00.000Z",
        name: "Pool Retry Worker",
        runtimeKind: "code_worker",
        command: process.execPath,
        args: [
          "-e",
          `const fs=require('fs'); const p=${JSON.stringify(attemptPath)}; if(!fs.existsSync(p)){fs.writeFileSync(p,'failed-once'); process.exit(1);} let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('pool-retry:' + input.includes('Retry this pool task.')));`
        ],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: ["code_edit"]
      });
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const savedAdapter = await runDelegatedWorkCommand(["adapter-save", manifestPath, "--adapter-store", adapterStorePath, "--json"]);
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "worker-pool-retry-session",
        objective: "Retry failed worker pool deliveries.",
        createdAt: "2026-06-01T12:27:10.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:retry", kind: "subagent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "worker-pool-retry-delivery",
        sessionId: "worker-pool-retry-session",
        createdAt: "2026-06-01T12:27:20.000Z",
        message: {
          id: "worker-pool-retry-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:retry", kind: "subagent" },
          intent: "delegation",
          taskId: "worker-pool-retry",
          content: "Retry this pool task.",
          timestamp: "2026-06-01T12:27:20.000Z",
          metadata: { workerAdapterRecordId: savedAdapter.record.id }
        },
        requiresAck: true,
        evidenceRefs: ["proof:worker-pool-retry"]
      });

      const run = await runDelegatedWorkCommand([
        "worker-pool",
        "worker-pool-retry-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker",
        "agent:retry",
        "--cwd",
        tmp,
        "--max-deliveries-per-worker",
        "1",
        "--retry-failed",
        "--max-retries",
        "1",
        "--json"
      ]);

      expect(run).toMatchObject({
        sessionId: "worker-pool-retry-session",
        retryPolicy: {
          maxRetries: 1,
          retryDeliveryIds: ["retry_worker_pool_retry_delivery_1"]
        },
        metrics: {
          workers: 1,
          readyWorkers: 1,
          failedWorkers: 0,
          retried: 1,
          dispatched: 2,
          processed: 2,
          acknowledged: 2,
          failed: 0,
          completionRate: 1,
          acknowledgementRate: 1
        },
        workers: [
          expect.objectContaining({ workerId: "agent:retry", attempt: 1, exitCode: 1 }),
          expect.objectContaining({ workerId: "agent:retry", attempt: 2, exitCode: 0 })
        ],
        poolRecord: expect.objectContaining({
          kind: "worker_supervisor_pool_receipt",
          status: "ready",
          artifact: expect.objectContaining({
            retryDeliveryIds: ["retry_worker_pool_retry_delivery_1"],
            workers: [
              expect.objectContaining({
                workerId: "agent:retry",
                status: "ready",
                attempts: 2,
                retried: 1,
                retryDeliveryIds: ["retry_worker_pool_retry_delivery_1"],
                processed: 2,
                acknowledged: 2,
                failed: 0
              })
            ]
          })
        }),
        workerRecords: [
          expect.objectContaining({ kind: "delegated_work_session", status: "failed", workItemId: "worker-pool-retry" }),
          expect.objectContaining({ kind: "delegated_work_session", status: "succeeded", workItemId: "worker-pool-retry" })
        ]
      });
      expect(JSON.stringify(run)).not.toContain("pool-retry:true");
      const mailbox = JSON.parse(await readFile(mailboxStorePath, "utf8")) as {
        readonly deliveries: readonly { readonly id: string; readonly status: string; readonly parentDeliveryId?: string; readonly metadata?: { readonly retryAttempt?: number } }[];
      };
      expect(mailbox.deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "worker-pool-retry-delivery", status: "failed" }),
        expect.objectContaining({
          id: "retry_worker_pool_retry_delivery_1",
          status: "acknowledged",
          parentDeliveryId: "worker-pool-retry-delivery",
          metadata: expect.objectContaining({ retryAttempt: 1 })
        })
      ]));
      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly status: string; readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions.map((session) => session.status)).toEqual(["failed", "succeeded"]);
      expect(sessionStore.sessions[1]?.result?.stdout).toBe("pool-retry:true");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("scores worker pool receipts through the delegated-work CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-eval-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const memoryStorePath = path.join(tmp, "memory.json");
      const learnedPlanPath = path.join(tmp, "worker-pool-learned-dispatch.json");
      const receiptPath = path.join(tmp, "worker-pool-receipt.json");
      const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
        receiptId: "cli-worker-pool-eval-source",
        poolId: "cli-worker-pool",
        createdAt: "2026-06-01T12:28:00.000Z",
        supervisor: { id: "agent:main", kind: "agent" },
        planId: "cli-worker-pool-plan",
        sessionId: "cli-worker-pool-session",
        retryDeliveryIds: ["retry_cli_worker_pool_delivery_1"],
        workers: [
          {
            workerId: "agent:retry",
            deliveryIds: ["cli-worker-pool-delivery", "retry_cli_worker_pool_delivery_1"],
            retryDeliveryIds: ["retry_cli_worker_pool_delivery_1"],
            delegatedWorkRecordIds: ["cli-worker-pool-failed-record", "cli-worker-pool-success-record"],
            adapterRecordId: "worker-adapter:retry",
            attempts: 2,
            retried: 1,
            processed: 2,
            acknowledged: 2,
            failed: 0,
            exitCode: 0
          }
        ],
        metadata: {
          retryPolicy: {
            maxRetries: 1,
            retryDeliveryIds: ["retry_cli_worker_pool_delivery_1"]
          }
        }
      });
      await writeFile(
        receiptPath,
        `${JSON.stringify({ id: "cli-worker-pool-record", artifact: receipt, tags: ["worker-pool"] }, null, 2)}\n`,
        "utf8"
      );
      const saved = await runDelegatedWorkCommand([
        "save",
        receiptPath,
        "--store",
        storePath,
        "--json"
      ]);
      const evalOutPath = path.join(tmp, ".omega", "worker-pool.eval.json");

      const evaluation = await runDelegatedWorkCommand([
        "worker-pool-eval",
        saved.record.id,
        "--store",
        storePath,
        "--eval-id",
        "cli-worker-pool-eval",
        "--eval-record-id",
        "cli-worker-pool-eval-record",
        "--minimum-score",
        "0.9",
        "--out",
        evalOutPath,
        "--check",
        "--json"
      ]);

      expect(evaluation.out).toBe(evalOutPath);
      expect(evaluation.evaluation).toMatchObject({
        protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
        evalId: "cli-worker-pool-eval"
      });
      expect(evaluation.record).toMatchObject({
        id: "cli-worker-pool-eval-record",
        kind: "worker_supervisor_pool_eval",
        status: "passed",
        artifactId: "cli-worker-pool-eval",
        planId: "cli-worker-pool-plan",
        sessionId: "cli-worker-pool-session",
        tags: expect.arrayContaining(["worker-pool-eval", "worker-supervisor-pool", "manager-dispatch"]),
        artifact: expect.objectContaining({
          protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
          receiptId: "cli-worker-pool-eval-source",
          supervisorPoolRecordId: "cli-worker-pool-record",
          score: 0.975,
          metrics: expect.objectContaining({
            workers: 1,
            dispatched: 2,
            processed: 2,
            acknowledged: 2,
            retried: 1,
            recoveredWorkers: 1,
            recoveryRate: 1
          }),
          findings: [
            expect.objectContaining({
              id: "worker_pool_retry_recovered",
              severity: "info"
            })
          ]
        })
      });
      expect(JSON.parse(await readFile(evalOutPath, "utf8"))).toMatchObject({
        protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
        evalId: "cli-worker-pool-eval",
        status: "passed",
        supervisorPoolRecordId: "cli-worker-pool-record"
      });
      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        storePath,
        "--kind",
        "worker-supervisor-pool-eval",
        "--json"
      ]);
      expect(listed.records).toEqual([
        expect.objectContaining({
          id: "cli-worker-pool-eval-record",
          kind: "worker_supervisor_pool_eval",
          artifactId: "cli-worker-pool-eval"
        })
      ]);

      const optimization = await runDelegatedWorkCommand([
        "worker-pool-optimize",
        "--store",
        storePath,
        "--eval-record-id",
        evaluation.record.id,
        "--profile-id",
        "cli-worker-pool-team-optimization",
        "--profile-record-id",
        "cli-worker-pool-team-optimization-record",
        "--check",
        "--json"
      ]);
      const memory = await runDelegatedWorkCommand([
        "team-optimization-memory",
        optimization.record.id,
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--agent-id",
        "agent:main",
        "--tag",
        "cli-worker-pool-memory",
        "--json"
      ]);

      expect(optimization.record).toMatchObject({
        id: "cli-worker-pool-team-optimization-record",
        kind: "team_optimization_profile",
        status: "needs_review",
        artifactId: "cli-worker-pool-team-optimization",
        planId: "cli-worker-pool-plan",
        sessionId: "cli-worker-pool-session",
        tags: expect.arrayContaining(["worker-pool-optimize", "worker-supervisor-pool", "team-optimization"]),
        artifact: expect.objectContaining({
          protocol: "omega-delegated-work-team-optimization/v0",
          runs: 1,
          dispatchRunEvals: 0,
          workerPoolEvals: 1,
          sourceEvalKinds: ["worker_supervisor_pool_eval"],
          averageWorkerRetryRate: 0.5,
          averageWorkerRecoveryRate: 1,
          recommendations: expect.arrayContaining([
            expect.objectContaining({
              id: "reduce_worker_pool_retry_pressure",
              focus: "routing"
            })
          ]),
          metadata: expect.objectContaining({
            supervisorPoolPolicy: expect.objectContaining({
              sourceSupervisorPoolRecordIds: ["cli-worker-pool-record"],
              workerAdapterRoutes: {
                "agent:retry": "worker-adapter:retry"
              },
              workerExecutionMode: "sequential",
              workerConcurrency: 1,
              workerMaxRetries: 1
            })
          })
        })
      });
      expect(memory).toMatchObject({
        created: true,
        record: {
          kind: "procedural",
          tags: expect.arrayContaining(["delegated-work", "team-optimization", "worker-pool-policy", "cli-worker-pool-memory"]),
          metadata: expect.objectContaining({
            source: "delegated-work-team-optimization",
            profileId: "cli-worker-pool-team-optimization",
            supervisorPoolPolicy: expect.objectContaining({
              sourceSupervisorPoolRecordIds: ["cli-worker-pool-record"],
              workerAdapterRoutes: {
                "agent:retry": "worker-adapter:retry"
              },
              workerExecutionMode: "sequential",
              workerConcurrency: 1,
              workerMaxRetries: 1
            }),
            sourceEvalKinds: ["worker_supervisor_pool_eval"],
            averageWorkerRetryRate: 0.5
          })
        }
      });

      await writeFile(learnedPlanPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-worker-pool-learned-plan",
        sessionId: "cli-worker-pool-learned-session",
        objective: "Reuse learned worker-pool routing policy.",
        from: "agent:main",
        workItems: [
          {
            id: "cli-worker-pool-learned-task",
            to: "agent:retry",
            content: "Use learned worker-pool route.",
            evidenceRefs: ["proof:worker-pool-learned"]
          }
        ]
      }, null, 2)}\n`, "utf8");
      // GATE-RW-212 round 4. This profile is `needs_review`, so the readiness gate writes it as
      // QUARANTINED memory and default recall excludes it. `latest` must not hand a dispatch the
      // one policy recall refuses; reusing it is now deliberate. The routing assertions below are
      // the original ones, unchanged.
      await expect(runDelegatedWorkCommand([
        "dispatch-plan",
        learnedPlanPath,
        "--mailbox-store",
        path.join(tmp, "agent-mailboxes-refused.json"),
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--team-optimization-memory",
        "latest",
        "--json"
      ])).rejects.toThrow(/No ready delegated-work team optimization memory to reuse/);
      await expect(runDelegatedWorkCommand([
        "dispatch-plan",
        learnedPlanPath,
        "--mailbox-store",
        path.join(tmp, "agent-mailboxes-refused.json"),
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--team-optimization-memory",
        memory.record.id,
        "--json"
      ])).rejects.toThrow(/will not be reused as a dispatch policy/);

      const learnedDispatch = await runDelegatedWorkCommand([
        "dispatch-plan",
        learnedPlanPath,
        "--mailbox-store",
        path.join(tmp, "agent-mailboxes.json"),
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--team-optimization-memory",
        "latest",
        "--include-quarantined",
        "--json"
      ]);
      expect(learnedDispatch).toMatchObject({
        learnedDispatchPolicy: expect.objectContaining({
          source: "memory",
          sourceRecordId: memory.record.id,
          profileId: "cli-worker-pool-team-optimization",
          sourceSupervisorPoolRecordIds: ["cli-worker-pool-record"],
          workerExecutionMode: "sequential",
          workerConcurrency: 1,
          workerMaxRetries: 1,
          appliedWorkerAdapterRoutes: {
            "agent:retry": "worker-adapter:retry"
          }
        }),
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            learnedDispatchPolicy: expect.objectContaining({
              source: "memory",
              sourceRecordId: memory.record.id,
              sourceSupervisorPoolRecordIds: ["cli-worker-pool-record"]
            }),
            workerAdapterRoutes: {
              "agent:retry": "worker-adapter:retry"
            }
          })
        }),
        deliveries: [
          expect.objectContaining({
            message: expect.objectContaining({
              metadata: expect.objectContaining({
                workerAdapterRecordId: "worker-adapter:retry",
                workerAdapterRouteSource: "learned_dispatch_policy",
                learnedDispatchPolicy: expect.objectContaining({
                  sourceSupervisorPoolRecordIds: ["cli-worker-pool-record"]
                })
              })
            })
          })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("quarantines an unready team policy instead of promoting it, and refuses to reuse it", async () => {
    // GATE-RW-212 / QA-0326 - "only ready policy becomes idempotent procedural memory". The
    // degraded lane is built from product commands: a failing worker -> degraded pool receipt ->
    // failed pool eval -> blocked team-optimization profile -> memory promotion.
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-unready-team-memory-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const memoryStorePath = path.join(tmp, "memory.json");
      const receiptPath = path.join(tmp, "degraded-worker-pool-receipt.json");
      const degradedReceipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
        receiptId: "degraded-worker-pool-receipt",
        poolId: "degraded-worker-pool",
        createdAt: "2026-06-01T12:40:00.000Z",
        supervisor: { id: "agent:main", kind: "agent" },
        planId: "degraded-plan",
        sessionId: "degraded-session",
        workers: [
          {
            workerId: "agent:solver",
            deliveryIds: ["degraded-delivery"],
            delegatedWorkRecordIds: ["degraded-worker-record"],
            attempts: 1,
            processed: 1,
            acknowledged: 1,
            failed: 1,
            exitCode: 1,
            evidenceRefs: ["proof:degraded-worker"]
          }
        ],
        evidenceRefs: ["omega://delegated-work-artifact-records/degraded-worker-record"]
      });
      await writeFile(
        receiptPath,
        `${JSON.stringify({ id: "degraded-worker-pool-record", artifact: degradedReceipt, tags: ["worker-pool"] }, null, 2)}\n`,
        "utf8"
      );
      const saved = await runDelegatedWorkCommand(["save", receiptPath, "--store", storePath, "--json"]);
      const evaluation = await runDelegatedWorkCommand([
        "worker-pool-eval",
        saved.record.id,
        "--store",
        storePath,
        "--eval-id",
        "degraded-worker-pool-eval",
        "--eval-record-id",
        "degraded-worker-pool-eval-record",
        "--minimum-score",
        "0.9",
        "--json"
      ]);
      expect(evaluation.record.status).toBe("failed");
      const optimization = await runDelegatedWorkCommand([
        "worker-pool-optimize",
        "--store",
        storePath,
        "--eval-record-id",
        evaluation.record.id,
        "--profile-id",
        "degraded-team-policy",
        "--json"
      ]);
      expect(optimization.record.artifact.status).toBe("blocked");

      const memory = await runDelegatedWorkCommand([
        "team-optimization-memory",
        optimization.record.id,
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--scope",
        "agent",
        "--agent-id",
        "agent:main",
        "--json"
      ]);
      // It is still written - durable, inspectable - but as QUARANTINE, not as active policy.
      expect(memory).toMatchObject({ created: true, quarantined: true, recallable: false });
      expect(memory.record.importance).toBeLessThanOrEqual(0.2);
      expect(memory.record.tags).toContain("omega-quarantined");
      expect(memory.record.metadata.omegaQuarantine).toMatchObject({ quarantined: true, status: "blocked" });
      // Automation that wanted active memory must see a refusal, not exit 0.
      await runDelegatedWorkCommand([
        "team-optimization-memory",
        optimization.record.id,
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--scope",
        "agent",
        "--agent-id",
        "agent:main",
        "--check",
        "--json"
      ], 1);
      // Idempotent either way: the second promotion creates nothing new.
      const second = await runDelegatedWorkCommand([
        "team-optimization-memory",
        optimization.record.id,
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--scope",
        "agent",
        "--agent-id",
        "agent:main",
        "--json"
      ]);
      expect(second).toMatchObject({ created: false, quarantined: true });
      expect(second.record.id).toBe(memory.record.id);
      expect(await new FileMemoryStore(memoryStorePath).list()).toHaveLength(1);

      // Default recall excludes it; only an explicit includeQuarantined query sees it.
      const store = new FileMemoryStore(memoryStorePath);
      expect(await store.search({
        text: "team policy for delegated work",
        scopes: ["agent"],
        agentId: "agent:main"
      })).toHaveLength(0);
      expect(await store.search({
        text: "team policy for delegated work",
        scopes: ["agent"],
        agentId: "agent:main",
        includeQuarantined: true
      })).toHaveLength(1);

      // An EXISTING install is the other way an unready policy reaches a store: a record written
      // by a build from before the readiness gate is ACTIVE and cannot be retro-tagged here
      // (nothing in this command may delete an operator's memory). The promotion must therefore
      // NAME it rather than report a bare "created: no" about a record recall still returns.
      // Simulated by stripping the quarantine block the older build never wrote.
      const legacyStorePath = path.join(tmp, "legacy-memory.json");
      const legacyStore = new FileMemoryStore(legacyStorePath);
      const legacyInput = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(
        optimization.record.artifact as never,
        { scope: "agent", agentId: "agent:main" }
      );
      const { omegaQuarantine, ...legacyMetadata } = legacyInput.metadata as JsonObject;
      expect(omegaQuarantine).toBeDefined();
      const legacyRecord = await legacyStore.put({
        ...legacyInput,
        importance: 0.87,
        tags: legacyInput.tags.filter((tag) => tag !== "omega-quarantined"),
        metadata: legacyMetadata
      });
      expect(legacyRecord.importance).toBe(0.87);
      // The upgraded build must not report a bare "created: no" about a record recall returns.
      const upgraded = await runDelegatedWorkCommand([
        "team-optimization-memory",
        optimization.record.id,
        "--store",
        storePath,
        "--memory-store",
        legacyStorePath,
        "--scope",
        "agent",
        "--agent-id",
        "agent:main",
        "--json"
      ]);
      expect(upgraded).toMatchObject({ created: false, quarantined: false, legacyActiveRecord: true });
      await runDelegatedWorkCommand([
        "team-optimization-memory",
        optimization.record.id,
        "--store",
        storePath,
        "--memory-store",
        legacyStorePath,
        "--scope",
        "agent",
        "--agent-id",
        "agent:main",
        "--check",
        "--json"
      ], 1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("never reuses a policy recall refuses, and prefers the ready one when both are in the store", async () => {
    // GATE-RW-212 round 4 / QA-0326. Round 3 stopped an unready profile becoming ACTIVE memory.
    // The quarantine was still INERT on the one product consumer: with a READY policy and a
    // BLOCKED one in one store, `dispatch-plan --team-optimization-memory latest` read the store
    // with a plain list() and applied the QUARANTINED record - the /usr/bin/false lane's policy -
    // while the same store's default `memory search` returned only the ready one.
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-team-policy-reuse-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const memoryStorePath = path.join(tmp, "memory.json");
      const profileFor = async (label: string, failed: number, exitCode: number): Promise<string> => {
        const receiptPath = path.join(tmp, `${label}-receipt.json`);
        const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
          receiptId: `${label}-pool-receipt`,
          poolId: `${label}-pool`,
          createdAt: "2026-06-01T12:40:00.000Z",
          supervisor: { id: "agent:main", kind: "agent" },
          planId: `${label}-plan`,
          sessionId: `${label}-session`,
          workers: [
            {
              workerId: "agent:solver",
              deliveryIds: [`${label}-delivery`],
              delegatedWorkRecordIds: [`${label}-worker-record`],
              attempts: 1,
              processed: 1,
              acknowledged: 1,
              failed,
              exitCode,
              evidenceRefs: [`proof:${label}-worker`]
            }
          ],
          evidenceRefs: [`omega://delegated-work-artifact-records/${label}-worker-record`]
        });
        await writeFile(
          receiptPath,
          `${JSON.stringify({ id: `${label}-pool-record`, artifact: receipt, tags: ["worker-pool"] }, null, 2)}\n`,
          "utf8"
        );
        const saved = await runDelegatedWorkCommand(["save", receiptPath, "--store", storePath, "--json"]);
        const evaluation = await runDelegatedWorkCommand([
          "worker-pool-eval", saved.record.id, "--store", storePath,
          "--eval-id", `${label}-eval`, "--eval-record-id", `${label}-eval-record`, "--json"
        ]);
        const optimization = await runDelegatedWorkCommand([
          "worker-pool-optimize", "--store", storePath,
          "--eval-record-id", evaluation.record.id, "--profile-id", `${label}-policy`, "--json"
        ]);
        return optimization.record.id as string;
      };
      const readyProfile = await profileFor("ready", 0, 0);
      const blockedProfile = await profileFor("blocked", 1, 1);
      const promote = async (profileRecordId: string): Promise<{ readonly record: { readonly id: string } }> =>
        runDelegatedWorkCommand([
          "team-optimization-memory", profileRecordId, "--store", storePath,
          "--memory-store", memoryStorePath, "--scope", "agent", "--agent-id", "agent:main", "--json"
        ]);
      // READY first, BLOCKED second: the quarantined record is the NEWEST row in the store.
      const readyMemory = await promote(readyProfile);
      const blockedMemory = await promote(blockedProfile);
      expect(await new FileMemoryStore(memoryStorePath).search({
        text: "team policy for delegated work", scopes: ["agent"], agentId: "agent:main"
      })).toHaveLength(1);

      const planPath = path.join(tmp, "reuse-plan.json");
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "reuse-plan",
        sessionId: "reuse-session",
        objective: "Reuse a learned team policy.",
        from: "agent:main",
        workItems: [{ id: "reuse-task", to: "agent:solver", content: "Do the work.", evidenceRefs: ["proof:reuse"] }]
      }, null, 2)}\n`, "utf8");
      const dispatch = async (lane: string, selector: string, extra: readonly string[] = []): Promise<never> =>
        runDelegatedWorkCommand([
          "dispatch-plan", planPath,
          "--mailbox-store", path.join(tmp, `${lane}-mailboxes.json`),
          "--store", path.join(tmp, `${lane}-dispatch.json`),
          "--memory-store", memoryStorePath,
          "--team-optimization-memory", selector, ...extra, "--json"
        ]) as never;

      // `latest` picks the READY record, not the newest row.
      const viaLatest = await dispatch("latest", "latest");
      expect(viaLatest).toMatchObject({
        learnedDispatchPolicy: expect.objectContaining({ source: "memory", sourceRecordId: readyMemory.record.id })
      });
      // Naming the quarantined record is not a way around the gate.
      await expect(dispatch("named", blockedMemory.record.id))
        .rejects.toThrow(/will not be reused as a dispatch policy: it is quarantined procedural memory/);
      // ... but a person may still release it deliberately, with the same word `memory search` uses.
      const released = await dispatch("released", blockedMemory.record.id, ["--include-quarantined"]);
      expect(released).toMatchObject({
        learnedDispatchPolicy: expect.objectContaining({ sourceRecordId: blockedMemory.record.id })
      });
      // Naming the ready record still works untouched.
      const viaId = await dispatch("byid", readyMemory.record.id);
      expect(viaId).toMatchObject({
        learnedDispatchPolicy: expect.objectContaining({ sourceRecordId: readyMemory.record.id })
      });

      // CONSENT HAS MORE THAN ONE SPELLING. `--team-optimization-status <non-ready>` already
      // existed - it is the only reason that flag sits on `--team-optimization-profile latest`,
      // whose store query otherwise asks for "ready". Recognising only --include-quarantined
      // would have killed a documented flag.
      const viaStatusFlag = await runDelegatedWorkCommand([
        "dispatch-plan", planPath,
        "--mailbox-store", path.join(tmp, "status-flag-mailboxes.json"),
        "--store", storePath,
        "--team-optimization-profile", "latest",
        "--team-optimization-status", "blocked",
        "--json"
      ]);
      expect(viaStatusFlag).toMatchObject({
        learnedDispatchPolicy: expect.objectContaining({ source: "profile", sourceRecordId: blockedProfile })
      });
      // ... and it is still a REFUSAL when the operator asks for ready and the profile is not.
      await expect(runDelegatedWorkCommand([
        "dispatch-plan", planPath,
        "--mailbox-store", path.join(tmp, "status-ready-mailboxes.json"),
        "--store", storePath,
        "--team-optimization-profile", blockedProfile,
        "--team-optimization-status", "ready",
        "--json"
      ])).rejects.toThrow(/will not be reused as a dispatch policy/);

      // AN EXISTING INSTALL is the other way an unready policy reaches a consumer: a record
      // written before the readiness gate is ACTIVE - no quarantine tag, no verdict - and default
      // recall returns it. A refusal that enumerated only the quarantine block would fix the fresh
      // install and leave every upgraded one open, so the recorded profile status decides too.
      const preGateStorePath = path.join(tmp, "pre-gate-memory.json");
      const preGateStore = new FileMemoryStore(preGateStorePath);
      const blockedInput = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(
        (await runDelegatedWorkCommand(["list", "--store", storePath, "--kind", "team_optimization_profile", "--json"]))
          .records.find((record: { readonly id: string }) => record.id === blockedProfile).artifact as never,
        { scope: "agent", agentId: "agent:main" }
      );
      const { omegaQuarantine, ...preGateMetadata } = blockedInput.metadata as JsonObject;
      expect(omegaQuarantine).toBeDefined();
      const preGateRecord = await preGateStore.put({
        ...blockedInput,
        importance: 0.87,
        tags: blockedInput.tags.filter((tag) => tag !== "omega-quarantined"),
        metadata: preGateMetadata
      });
      expect(preGateRecord.importance).toBe(0.87);
      expect(await preGateStore.search({
        text: "team policy for delegated work", scopes: ["agent"], agentId: "agent:main"
      })).toHaveLength(1);
      const preGateDispatch = async (lane: string, selector: string): Promise<never> =>
        runDelegatedWorkCommand([
          "dispatch-plan", planPath,
          "--mailbox-store", path.join(tmp, `${lane}-mailboxes.json`),
          "--store", path.join(tmp, `${lane}-dispatch.json`),
          "--memory-store", preGateStorePath,
          "--team-optimization-memory", selector, "--json"
        ]) as never;
      await expect(preGateDispatch("pregate-latest", "latest"))
        .rejects.toThrow(/No ready delegated-work team optimization memory to reuse/);
      await expect(preGateDispatch("pregate-named", preGateRecord.id))
        .rejects.toThrow(/was graded blocked, not ready/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("compares baseline and learned worker pool evals through the delegated-work CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-worker-pool-eval-compare-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const baselineReceiptPath = path.join(tmp, "baseline-worker-pool-receipt.json");
      const candidateReceiptPath = path.join(tmp, "candidate-worker-pool-receipt.json");
      const compareOutPath = path.join(tmp, ".omega", "worker-pool.eval.compare.json");
      const baselineReceipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
        receiptId: "baseline-worker-pool-receipt",
        poolId: "baseline-worker-pool",
        createdAt: "2026-06-01T12:31:00.000Z",
        supervisor: { id: "agent:main", kind: "agent" },
        planId: "score-loop-plan",
        sessionId: "score-loop-baseline-session",
        retryDeliveryIds: ["baseline-retry-delivery"],
        workers: [
          {
            workerId: "agent:solver",
            deliveryIds: ["baseline-delivery", "baseline-retry-delivery"],
            retryDeliveryIds: ["baseline-retry-delivery"],
            delegatedWorkRecordIds: ["baseline-worker-record"],
            attempts: 2,
            retried: 1,
            processed: 2,
            acknowledged: 2,
            failed: 0,
            exitCode: 0,
            evidenceRefs: ["proof:baseline-worker"]
          }
        ],
        evidenceRefs: ["omega://delegated-work-artifact-records/baseline-worker-record"]
      });
      const candidateReceipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
        receiptId: "learned-worker-pool-receipt",
        poolId: "learned-worker-pool",
        createdAt: "2026-06-01T12:32:00.000Z",
        supervisor: { id: "agent:main", kind: "agent" },
        planId: "score-loop-plan",
        sessionId: "score-loop-learned-session",
        workers: [
          {
            workerId: "agent:solver",
            deliveryIds: ["learned-delivery"],
            delegatedWorkRecordIds: ["learned-worker-record"],
            attempts: 1,
            processed: 1,
            acknowledged: 1,
            failed: 0,
            exitCode: 0,
            evidenceRefs: ["proof:learned-worker"]
          }
        ],
        evidenceRefs: ["omega://delegated-work-artifact-records/learned-worker-record"]
      });
      await writeFile(
        baselineReceiptPath,
        `${JSON.stringify({ id: "baseline-worker-pool-record", artifact: baselineReceipt, tags: ["worker-pool"] }, null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        candidateReceiptPath,
        `${JSON.stringify({ id: "learned-worker-pool-record", artifact: candidateReceipt, tags: ["worker-pool"] }, null, 2)}\n`,
        "utf8"
      );
      const baselineSaved = await runDelegatedWorkCommand(["save", baselineReceiptPath, "--store", storePath, "--json"]);
      const candidateSaved = await runDelegatedWorkCommand(["save", candidateReceiptPath, "--store", storePath, "--json"]);
      const baselineEval = await runDelegatedWorkCommand([
        "worker-pool-eval",
        baselineSaved.record.id,
        "--store",
        storePath,
        "--eval-id",
        "baseline-worker-pool-eval",
        "--eval-record-id",
        "baseline-worker-pool-eval-record",
        "--minimum-score",
        "0.9",
        "--check",
        "--json"
      ]);
      const candidateEval = await runDelegatedWorkCommand([
        "worker-pool-eval",
        candidateSaved.record.id,
        "--store",
        storePath,
        "--eval-id",
        "learned-worker-pool-eval",
        "--eval-record-id",
        "learned-worker-pool-eval-record",
        "--minimum-score",
        "0.9",
        "--check",
        "--json"
      ]);

      const comparison = await runDelegatedWorkCommand([
        "worker-pool-eval-compare",
        "--store",
        storePath,
        "--baseline",
        baselineEval.record.id,
        "--candidate",
        candidateEval.record.id,
        "--out",
        compareOutPath,
        "--check",
        "--json"
      ]);

      expect(comparison.out).toBe(compareOutPath);
      expect(comparison.comparison).toMatchObject({
        protocol: "omega-delegated-worker-supervisor-pool-eval-comparison/v0",
        status: "improved",
        baseline: expect.objectContaining({
          evalRecordId: "baseline-worker-pool-eval-record",
          evalId: "baseline-worker-pool-eval"
        }),
        candidate: expect.objectContaining({
          evalRecordId: "learned-worker-pool-eval-record",
          evalId: "learned-worker-pool-eval"
        }),
        deltas: expect.objectContaining({
          score: expect.any(Number),
          retryRate: expect.any(Number)
        }),
        findings: expect.arrayContaining([
          expect.objectContaining({
            id: "worker_pool_eval_score_improved",
            severity: "info"
          })
        ])
      });
      expect(comparison.comparison.deltas.score).toBeGreaterThan(0);
      expect(JSON.parse(await readFile(compareOutPath, "utf8"))).toMatchObject({
        protocol: "omega-delegated-worker-supervisor-pool-eval-comparison/v0",
        status: "improved"
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("requires improved worker-pool comparison evidence before guarded team optimization memory materialization", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-team-memory-promotion-compare-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const memoryStorePath = path.join(tmp, "memory.json");
      const improvedComparePath = path.join(tmp, "worker-pool.eval.compare.improved.json");
      const unchangedComparePath = path.join(tmp, "worker-pool.eval.compare.unchanged.json");
      const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
        receiptId: "team-memory-compare-dispatch-receipt",
        createdAt: "2026-06-01T15:10:00.000Z",
        planId: "team-memory-compare-plan",
        sessionId: "team-memory-compare-session",
        dispatchPlanRecordId: "team-memory-compare-plan-record",
        dispatchPlanRecordRef: "omega://delegated-work-artifact-records/team-memory-compare-plan-record",
        deliveryIds: ["team-memory-compare-delivery"],
        delegatedWorkRecordIds: ["team-memory-compare-worker-record"],
        dispatched: 1,
        processed: 1,
        acknowledged: 1,
        pending: 0,
        workers: [{
          workerId: "agent:solver",
          deliveryIds: ["team-memory-compare-delivery"],
          delegatedWorkRecordIds: ["team-memory-compare-worker-record"],
          exitCode: 0,
          evidenceRefs: ["proof:team-memory-compare"]
        }]
      });
      const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(receipt, {
        evalId: "team-memory-compare-dispatch-eval",
        dispatchRunRecordId: "team-memory-compare-dispatch-record",
        dispatchRunRecordRef: "omega://delegated-work-artifact-records/team-memory-compare-dispatch-record"
      });
      const profile = createOmegaDelegatedWorkTeamOptimizationProfile({
        profileId: "team-memory-compare-profile",
        evals: [evaluation],
        evidenceRefs: ["omega://delegated-work-artifact-records/team-memory-compare-dispatch-eval-record"]
      });
      await new FileOmegaDelegatedWorkArtifactStore(storePath).save({
        id: "team-memory-compare-profile-record",
        artifact: profile,
        source: "test",
        tags: ["team-optimization"]
      });
      await writeFile(improvedComparePath, `${JSON.stringify({
        protocol: "omega-delegated-worker-supervisor-pool-eval-comparison/v0",
        comparisonId: "team-memory-compare-improved",
        status: "improved",
        baseline: { evalRecordId: "baseline-worker-pool-eval-record" },
        candidate: { evalRecordId: "learned-worker-pool-eval-record" }
      }, null, 2)}\n`, "utf8");
      await writeFile(unchangedComparePath, `${JSON.stringify({
        protocol: "omega-delegated-worker-supervisor-pool-eval-comparison/v0",
        comparisonId: "team-memory-compare-unchanged",
        status: "unchanged",
        baseline: { evalRecordId: "baseline-worker-pool-eval-record" },
        candidate: { evalRecordId: "learned-worker-pool-eval-record" }
      }, null, 2)}\n`, "utf8");

      const materialized = await runDelegatedWorkCommand([
        "team-optimization-memory",
        "team-memory-compare-profile-record",
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--agent-id",
        "agent:terminal-bench-score-loop",
        "--promotion-compare",
        improvedComparePath,
        "--json"
      ]);

      expect(materialized).toMatchObject({
        created: true,
        record: {
          metadata: expect.objectContaining({
            promotionComparison: expect.objectContaining({
              source: "worker_pool_eval_compare",
              path: improvedComparePath,
              status: "improved",
              comparisonId: "team-memory-compare-improved",
              baselineEvalRecordId: "baseline-worker-pool-eval-record",
              candidateEvalRecordId: "learned-worker-pool-eval-record"
            })
          })
        }
      });
      await expect(runDelegatedWorkCommand([
        "team-optimization-memory",
        "team-memory-compare-profile-record",
        "--store",
        storePath,
        "--memory-store",
        memoryStorePath,
        "--promotion-compare",
        unchangedComparePath,
        "--json"
      ])).rejects.toThrow(/must have status improved before memory materialization: unchanged/);
      expect(await new FileMemoryStore(memoryStorePath).list()).toHaveLength(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("scores hosted worker pool receipts over HTTP", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-worker-pool-eval-cli-"));
    let server: Server | undefined;
    try {
      const delegatedWorkStorePath = path.join(tmp, "hosted-worker-pool-eval-delegated-work.json");
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
        receiptId: "remote-cli-worker-pool-receipt",
        poolId: "remote-cli-worker-pool",
        createdAt: "2026-06-01T16:30:00.000Z",
        supervisor: { id: "agent:main", kind: "agent" },
        planId: "remote-cli-worker-pool-plan",
        sessionId: "remote-cli-worker-pool-session",
        workers: [
          {
            workerId: "agent:remote-pool-worker",
            deliveryIds: ["remote-cli-worker-pool-delivery"],
            delegatedWorkRecordIds: ["remote-cli-worker-pool-worker-record"],
            attempts: 1,
            processed: 1,
            acknowledged: 1,
            failed: 0,
            exitCode: 0
          }
        ],
        evidenceRefs: ["omega://delegated-work-artifact-records/remote-cli-worker-pool-worker-record"]
      });
      await delegatedWorkStore.save({
        id: "remote-cli-worker-pool-record",
        artifact: receipt,
        source: "server-test",
        tags: ["worker-pool", "hosted"]
      });

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          const evalMatch = url.pathname.match(/^\/delegated-work-artifacts\/([^/]+)\/worker-pool-eval$/);
          if (method === "POST" && evalMatch) {
            const recordId = decodeURIComponent(evalMatch[1]!);
            const body = await readTestJson(request);
            const poolRecord = await delegatedWorkStore.get(recordId);
            if (poolRecord === undefined || poolRecord.kind !== "worker_supervisor_pool_receipt") {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            const evaluation = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(poolRecord.artifact as never, {
              ...(typeof body.evalId === "string" ? { evalId: body.evalId } : {}),
              ...(typeof body.evaluatedAt === "string" ? { evaluatedAt: body.evaluatedAt } : {}),
              supervisorPoolRecordId: poolRecord.id,
              supervisorPoolRecordRef: `omega://delegated-work-artifact-records/${poolRecord.id}`,
              ...(typeof body.minimumScore === "number" ? { minimumScore: body.minimumScore } : {})
            });
            const evalRecord = await delegatedWorkStore.save({
              ...(typeof body.evalRecordId === "string" ? { id: body.evalRecordId } : {}),
              artifact: evaluation,
              source: typeof body.source === "string" ? body.source : "worker-pool-eval",
              tags: Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : ["worker-pool-eval"]
            });
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(evalRecord) });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const evalOutPath = path.join(tmp, ".omega", "remote-worker-pool.eval.json");
      const evaluation = await runDelegatedWorkCommand([
        "worker-pool-eval",
        "remote-cli-worker-pool-record",
        "--server",
        serverUrl,
        "--eval-id",
        "remote-cli-worker-pool-eval",
        "--eval-record-id",
        "remote-cli-worker-pool-eval-record",
        "--minimum-score",
        "0.9",
        "--out",
        evalOutPath,
        "--check",
        "--json"
      ]);

      expect(evaluation).toMatchObject({
        serverUrl,
        out: evalOutPath,
        evaluation: {
          protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
          evalId: "remote-cli-worker-pool-eval"
        },
        record: {
          id: "remote-cli-worker-pool-eval-record",
          kind: "worker_supervisor_pool_eval",
          status: "passed",
          planId: "remote-cli-worker-pool-plan",
          sessionId: "remote-cli-worker-pool-session",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
            evalId: "remote-cli-worker-pool-eval",
            score: 1,
            supervisorPoolRecordId: "remote-cli-worker-pool-record",
            metrics: expect.objectContaining({
              completionRate: 1,
              acknowledgementRate: 1,
              evidenceCoverageRate: 1
            })
          })
        }
      });
      expect(JSON.parse(await readFile(evalOutPath, "utf8"))).toMatchObject({
        protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
        evalId: "remote-cli-worker-pool-eval",
        status: "passed",
        supervisorPoolRecordId: "remote-cli-worker-pool-record"
      });
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("admits code-worker adapters through mailbox, worker-pool, pool-eval, and kit evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-code-worker-admit-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const manifestPath = path.join(tmp, "code-worker-adapter.json");
      const kitPath = path.join(tmp, "code-worker-kit.json");
      await writeFile(manifestPath, `${JSON.stringify({
        adapterId: "code-worker:cli-admit",
        createdAt: "2026-06-01T12:29:00.000Z",
        name: "CLI Admit Code Worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('code-worker-admit:' + input.includes('Admit this code worker.')));"
        ],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: ["code_edit", "test_execution"]
      }, null, 2)}\n`, "utf8");

      const admitted = await runDelegatedWorkCommand([
        "code-worker-admit",
        manifestPath,
        "--task",
        "Admit this code worker.",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--session-id",
        "code-worker-admit-session",
        "--delivery-id",
        "code-worker-admit-delivery",
        "--worker",
        "agent:code-worker",
        "--adapter-record-id",
        "code-worker-admit-adapter-record",
        "--pool-record-id",
        "code-worker-admit-pool-record",
        "--eval-record-id",
        "code-worker-admit-pool-eval-record",
        "--kit-id",
        "code-worker-admit-kit",
        "--out",
        kitPath,
        "--redaction-secret",
        "code-worker-admit-secret",
        "--json"
      ]);

      expect(admitted).toMatchObject({
        adapterStorePath,
        mailboxStorePath,
        delegatedWorkStorePath,
        subagentSessionStorePath: subagentStorePath,
        adapterRecord: expect.objectContaining({
          id: "code-worker-admit-adapter-record",
          adapterId: "code-worker:cli-admit",
          runtimeKind: "code_worker",
          manifest: expect.objectContaining({
            evidenceContract: expect.objectContaining({
              expectedEvidence: expect.arrayContaining([
                "omega-delegated-work-session/v0",
                "omega-delegated-worker-supervisor-pool/v0",
                "omega-delegated-worker-supervisor-pool-eval/v0"
              ])
            })
          })
        }),
        workerRecords: [
          expect.objectContaining({
            kind: "delegated_work_session",
            status: "succeeded",
            workItemId: "code-worker-admission-code_worker_cli_admit"
          })
        ],
        poolRecord: expect.objectContaining({
          id: "code-worker-admit-pool-record",
          kind: "worker_supervisor_pool_receipt",
          status: "ready",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-worker-supervisor-pool/v0",
            metrics: expect.objectContaining({
              workers: 1,
              readyWorkers: 1,
              processed: 1,
              acknowledged: 1,
              completionRate: 1
            })
          })
        }),
        poolEvalRecord: expect.objectContaining({
          id: "code-worker-admit-pool-eval-record",
          kind: "worker_supervisor_pool_eval",
          status: "passed",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
            score: 1,
            supervisorPoolRecordId: "code-worker-admit-pool-record"
          })
        }),
        kit: expect.objectContaining({
          protocol: "omega-code-worker-adapter-kit/v0",
          kitId: "code-worker-admit-kit",
          adapterId: "code-worker:cli-admit",
          status: "passed",
          ready: true,
          evidence: expect.objectContaining({
            adapterRecordId: "code-worker-admit-adapter-record",
            workerPoolRecordId: "code-worker-admit-pool-record",
            workerPoolStatus: "ready",
            workerPoolEvalRecordId: "code-worker-admit-pool-eval-record",
            workerPoolEvalStatus: "passed"
          }),
          gates: expect.arrayContaining([
            expect.objectContaining({ id: "worker_pool_eval", status: "passed" }),
            expect.objectContaining({ id: "no_forbidden_substrings", status: "passed" })
          ])
        }),
        kitOut: kitPath
      });
      expect(JSON.stringify(admitted)).not.toContain("code-worker-admit-secret");
      expect(JSON.parse(await readFile(kitPath, "utf8"))).toMatchObject({
        protocol: "omega-code-worker-adapter-kit/v0",
        status: "passed",
        ready: true
      });
      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toBe("code-worker-admit:true");
      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.list()).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({
            id: admitted.workerRecords[0].id,
            kind: "delegated_work_session",
            status: "succeeded"
          }),
          expect.objectContaining({
            id: "code-worker-admit-pool-record",
            kind: "worker_supervisor_pool_receipt",
            status: "ready"
          }),
          expect.objectContaining({
            id: "code-worker-admit-pool-eval-record",
            kind: "worker_supervisor_pool_eval",
            status: "passed"
          })
        ]));
      } finally {
        sqliteStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  // W-019: the kit's no_forbidden_substrings gate ran LAST, after the adapter record (with the secret in its
  // args) had been saved and the worker had run, so a refused admission still left the secret on disk.
  it("refuses a code-worker manifest that carries a redaction secret before saving or running anything", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-code-worker-admit-secret-"));
    const secret = "sk-w019-manifest-secret";
    const quietDelegatedWork = async (args: string[]): Promise<{ readonly code?: number; readonly error?: unknown }> => {
      const { delegatedWork } = await import("./index.js");
      const originalWrite = process.stdout.write;
      process.stdout.write = ((): boolean => true) as typeof process.stdout.write;
      try {
        return { code: await delegatedWork(args) };
      } catch (error) {
        return { error };
      } finally {
        process.stdout.write = originalWrite;
      }
    };
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const manifestPath = path.join(tmp, "code-worker-adapter.json");
      const manifest = {
        adapterId: "code-worker:secret-in-args",
        createdAt: "2026-06-01T12:29:00.000Z",
        name: "Secret In Args Code Worker",
        command: process.execPath,
        args: ["-e", "process.stdout.write('ran')", "--api-key", secret],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: ["code_edit"]
      };
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const storeArgs = [
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath
      ];

      const fromManifest = await quietDelegatedWork([
        "code-worker-admit",
        manifestPath,
        "--task",
        "Admit this code worker.",
        ...storeArgs,
        "--redaction-secret",
        secret,
        "--json"
      ]);
      // The adapter store must not hold the secret (it did before: the record was saved first).
      expect(existsSync(adapterStorePath) ? await readFile(adapterStorePath, "utf8") : "").not.toContain(secret);
      expect(String(fromManifest.error)).toMatch(/manifest contains a redaction secret; nothing was saved/);
      expect(String(fromManifest.error)).not.toContain(secret);
      // Nothing else was written or run either: no mailbox session, no worker session, no ledger records.
      expect(existsSync(mailboxStorePath)).toBe(false);
      expect(existsSync(subagentStorePath)).toBe(false);
      expect(existsSync(delegatedWorkStorePath)).toBe(false);

      // A --forbidden-substring value is refused the same way.
      const forbidden = await quietDelegatedWork([
        "code-worker-admit",
        manifestPath,
        "--task",
        "Admit this code worker.",
        ...storeArgs,
        "--forbidden-substring",
        secret,
        "--json"
      ]);
      expect(String(forbidden.error)).toMatch(/manifest contains a redaction secret; nothing was saved/);
      expect(existsSync(adapterStorePath) ? await readFile(adapterStorePath, "utf8") : "").not.toContain(secret);

      // An adapter already in the store (saved by an earlier command) is refused before any session,
      // delivery or worker run, so the refusal costs nothing and writes nothing new.
      const adapterStore = new FileOmegaDelegatedWorkerAdapterStore(adapterStorePath);
      await adapterStore.save({
        id: "stored-secret-adapter",
        manifest: createOmegaDelegatedWorkerAdapterManifest({ ...manifest, runtimeKind: "code_worker" } as Parameters<typeof createOmegaDelegatedWorkerAdapterManifest>[0])
      });
      const fromStore = await quietDelegatedWork([
        "code-worker-admit",
        "--adapter-id",
        "stored-secret-adapter",
        "--task",
        "Admit this code worker.",
        ...storeArgs,
        "--redaction-secret",
        secret,
        "--json"
      ]);
      expect(String(fromStore.error)).toMatch(/manifest contains a redaction secret; nothing was saved/);
      expect(existsSync(mailboxStorePath)).toBe(false);
      expect(existsSync(subagentStorePath)).toBe(false);
      expect(existsSync(delegatedWorkStorePath)).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("saves and evaluates an interactive worker session from an agent-mailbox snapshot", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-interactive-worker-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "cli-interactive-worker-session",
        objective: "Coordinate bidirectional worker communication.",
        createdAt: "2026-06-01T13:03:00.000Z",
        taskId: "cli-interactive-worker-item",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent", name: "Main Agent" }, required: true },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent", name: "Interactive Worker" }, required: true }
        ],
        evidenceRefs: ["proof:cli-interactive-open"],
        metadata: {
          planId: "cli-interactive-worker-plan",
          workItemId: "cli-interactive-worker-item"
        }
      });
      await appendCliInteractiveDelivery(mailboxStore, "cli-interactive-delegation", 1, "agent:main", "agent:worker", "delegation", "delegation", "artifact:cli-interactive-input");
      await appendCliInteractiveDelivery(mailboxStore, "cli-interactive-progress", 2, "agent:worker", "agent:main", "status", "progress");
      await appendCliInteractiveDelivery(mailboxStore, "cli-interactive-question", 3, "agent:worker", "agent:main", "request", "question");
      await appendCliInteractiveDelivery(mailboxStore, "cli-interactive-answer", 4, "agent:main", "agent:worker", "response", "answer");
      await appendCliInteractiveDelivery(mailboxStore, "cli-interactive-result", 5, "agent:worker", "agent:main", "response", "result", "artifact:cli-interactive-result");

      const saved = await runDelegatedWorkCommand([
        "interactive-session-save",
        "cli-interactive-worker-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-interactive-worker-session-record",
        "--json"
      ]);

      expect(saved).toMatchObject({
        mailboxStorePath,
        storePath: delegatedWorkStorePath,
        record: {
          id: "cli-interactive-worker-session-record",
          kind: "interactive_worker_session",
          artifact: expect.objectContaining({
            protocol: "omega-interactive-worker-session/v0",
            mailboxSessionId: "cli-interactive-worker-session",
            planId: "cli-interactive-worker-plan",
            workItemId: "cli-interactive-worker-item",
            status: "ready",
            metrics: expect.objectContaining({
              workerProgressEvents: 1,
              workerQuestions: 1,
              workerResults: 1,
              unresolvedWorkerAsks: 0,
              bidirectional: true
            }),
            artifactRefs: expect.arrayContaining(["artifact:cli-interactive-result"]),
            evidenceRefs: expect.arrayContaining([
              "omega://agent-mailbox-sessions/cli-interactive-worker-session",
              "omega://agent-mailbox-deliveries/cli-interactive-result",
              "proof:cli-interactive-result"
            ])
          })
        }
      });

      const evaluation = await runDelegatedWorkCommand([
        "interactive-session-eval",
        "cli-interactive-worker-session-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-id",
        "cli-interactive-worker-session-eval",
        "--eval-record-id",
        "cli-interactive-worker-session-eval-record",
        "--check",
        "--json"
      ]);

      expect(evaluation).toMatchObject({
        storePath: delegatedWorkStorePath,
        record: {
          id: "cli-interactive-worker-session-eval-record",
          kind: "interactive_worker_session_eval",
          artifact: expect.objectContaining({
            protocol: "omega-interactive-worker-session-eval/v0",
            evalId: "cli-interactive-worker-session-eval",
            interactiveSessionRecordId: "cli-interactive-worker-session-record",
            status: "passed",
            findings: [],
            metrics: expect.objectContaining({
              workerProgressEvents: 1,
              workerQuestions: 1,
              workerResults: 1,
              unresolvedWorkerAsks: 0
            })
          })
        }
      });

      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.list({ kind: "interactive_worker_session" })).resolves.toEqual([
          expect.objectContaining({ id: "cli-interactive-worker-session-record" })
        ]);
        await expect(sqliteStore.list({ kind: "interactive_worker_session_eval" })).resolves.toEqual([
          expect.objectContaining({ id: "cli-interactive-worker-session-eval-record" })
        ]);
      } finally {
        sqliteStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("creates a capability runtime mesh plan with auto-selected admitted lanes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-runtime-mesh-plan-cli-"));
    try {
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const runtimeAdmission = await createControlReadyWorkerRuntimeAdmission(tmp, {
        runtimeId: "worker-runtime:auto-mesh-admitted",
        admissionId: "worker-runtime-admission:auto-mesh-admitted",
        sessionId: "worker-runtime-session:auto-mesh-admitted",
        evalId: "worker-runtime-eval:auto-mesh-admitted",
        adapterId: "worker-adapter:auto-mesh-runtime",
        task: "Use auto selected runtime mesh lane.",
        resultPrefix: "auto-mesh"
      });
      await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:auto-mesh-runtime",
        admission: runtimeAdmission,
        source: "cli-test",
        tags: ["mesh"]
      });

      const created = await runDelegatedWorkCommand([
        "runtime-mesh-plan",
        "--objective",
        "Coordinate persistent coding and review workers.",
        "--lane",
        "agent:mesh-impl=implementer",
        "--worker-runtime-admission-auto",
        "--worker-runtime-admission-tag",
        "mesh",
        "--worker-runtime-admission-store",
        admissionStorePath,
        "--adapter-store",
        adapterStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "runtime-mesh-plan-record",
        "--mesh-id",
        "runtime-mesh-plan",
        "--json"
      ]);

      expect(created).toMatchObject({
        storePath: delegatedWorkStorePath,
        workerRuntimeAdmissions: [
          expect.objectContaining({
            workerId: "agent:mesh-impl",
            selection: "auto",
            admissionRecordId: "admission:auto-mesh-runtime",
            adapterRecordId: "worker-adapter:auto-mesh-runtime"
          })
        ],
        record: {
          id: "runtime-mesh-plan-record",
          kind: "capability_runtime_mesh_plan",
          tags: expect.arrayContaining(["runtime-mesh-plan", "capability-runtime-mesh"]),
          artifact: expect.objectContaining({
            protocol: "omega-capability-runtime-mesh-plan/v0",
            meshId: "runtime-mesh-plan",
            status: "ready",
            metrics: expect.objectContaining({
              lanes: 1,
              admittedLanes: 1,
              autoSelectedLanes: 1,
              controlReadyLanes: 1,
              admissionCoverageRate: 1,
              controlReadinessRate: 1
            }),
            lanes: [
              expect.objectContaining({
                workerId: "agent:mesh-impl",
                status: "admitted",
                adapterId: "worker-adapter:auto-mesh-runtime",
                adapterRecordId: "worker-adapter:auto-mesh-runtime",
                workerRuntimeAdmissionRecordId: "admission:auto-mesh-runtime",
                workerRuntimeAdmissionSelection: "auto",
                workerRuntimeControlReady: true,
                evidenceRefs: expect.arrayContaining([
                  "omega://worker-runtime-admission-records/admission:auto-mesh-runtime",
                  "omega://delegated-worker-adapter-records/worker-adapter:auto-mesh-runtime"
                ])
              })
            ]
          })
        }
      });

      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        delegatedWorkStorePath,
        "--kind",
        "capability-runtime-mesh-plan",
        "--json"
      ]);
      expect(listed.records).toEqual([
        expect.objectContaining({
          id: "runtime-mesh-plan-record",
          kind: "capability_runtime_mesh_plan",
          artifactId: "runtime-mesh-plan"
        })
      ]);

      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:auto-mesh-runtime",
          metadata: expect.objectContaining({
            workerId: "agent:mesh-impl",
            workerRuntimeAdmissionRecordId: "admission:auto-mesh-runtime",
            workerRuntimeAdmissionSelection: "auto",
            workerRuntimeControlReady: true
          })
        })
      ]);

      const opened = await runDelegatedWorkCommand([
        "runtime-mesh-open",
        "runtime-mesh-plan-record",
        "--store",
        delegatedWorkStorePath,
        "--mailbox-store",
        mailboxStorePath,
        "--session-id",
        "runtime-mesh-session",
        "--json"
      ]);
      expect(opened).toMatchObject({
        storePath: delegatedWorkStorePath,
        mailboxStorePath,
        session: expect.objectContaining({
          id: "runtime-mesh-session",
          objective: "Coordinate persistent coding and review workers.",
          // Enforced now: it admits every intent the CLI's own worker turns send (review, control, event turns too).
          policy: expect.objectContaining({ allowedIntentKinds: ["delegation", "status", "request", "response", "approval", "context", "event"] }),
          participants: expect.arrayContaining([
            expect.objectContaining({
              role: "worker",
              endpoint: expect.objectContaining({ id: "agent:mesh-impl" }),
              metadata: expect.objectContaining({
                runtimeMeshLaneId: "runtime-lane-agent_mesh_impl",
                workerAdapterRecordId: "worker-adapter:auto-mesh-runtime",
                workerRuntimeAdmissionRecordId: "admission:auto-mesh-runtime"
              })
            })
          ])
        }),
        deliveries: [
          expect.objectContaining({
            sessionId: "runtime-mesh-session",
            message: expect.objectContaining({
              to: expect.objectContaining({ id: "agent:mesh-impl" }),
              metadata: expect.objectContaining({
                runtimeMeshLaneId: "runtime-lane-agent_mesh_impl",
                workerAdapterRecordId: "worker-adapter:auto-mesh-runtime",
                workerRuntimeAdmissionRecordId: "admission:auto-mesh-runtime",
                workerRuntimeAdmissionSelection: "auto",
                workerRuntimeControlReady: true
              })
            }),
            metadata: expect.objectContaining({
              runtimeMeshLaneId: "runtime-lane-agent_mesh_impl",
              workerAdapterRecordId: "worker-adapter:auto-mesh-runtime",
              workerRuntimeAdmissionRecordId: "admission:auto-mesh-runtime"
            })
          })
        ],
        workerIds: ["agent:mesh-impl"]
      });

      const workerRun = await runDelegatedWorkCommand([
        "mailbox-run",
        "runtime-mesh-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:mesh-impl",
        "--adapter-store",
        adapterStorePath,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "runtime-mesh-open-worker-record",
        "--json"
      ]);
      expect(workerRun).toMatchObject({
        processed: 1,
        results: [
          expect.objectContaining({
            workerAdapterRouteSource: "delivery",
            workerAdapter: expect.objectContaining({
              adapterId: "worker-adapter:auto-mesh-runtime"
            }),
            record: expect.objectContaining({
              id: "runtime-mesh-open-worker-record",
              source: "mailbox-worker-adapter",
              artifact: expect.objectContaining({
                metadata: expect.objectContaining({
                  workerAdapterRecordId: "worker-adapter:auto-mesh-runtime",
                  workerAdapterId: "worker-adapter:auto-mesh-runtime",
                  workerRuntimeAdmissionRecordId: "admission:auto-mesh-runtime",
                  runtimeMeshLaneId: "runtime-lane-agent_mesh_impl"
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              status: "acknowledged",
              acknowledgement: expect.objectContaining({
                metadata: expect.objectContaining({
                  workerAdapterId: "worker-adapter:auto-mesh-runtime",
                  workerAdapterRouteSource: "delivery"
                })
              })
            })
          })
        ]
      });
      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.list()).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({
            id: "runtime-mesh-plan-record",
            kind: "capability_runtime_mesh_plan",
            status: "ready"
          }),
          expect.objectContaining({
            id: "runtime-mesh-open-worker-record",
            kind: "delegated_work_session",
            status: "succeeded"
          })
        ]));
      } finally {
        sqliteStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("opens hosted capability runtime mesh plans into routed mailbox work", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-runtime-mesh-open-cli-"));
    let server: Server | undefined;
    try {
      const mailboxStorePath = path.join(tmp, "hosted-runtime-mesh-mailboxes.json");
      const subagentStorePath = path.join(tmp, "hosted-runtime-mesh-subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-runtime-mesh-delegated-work.json");
      const admissionStorePath = path.join(tmp, "hosted-runtime-mesh-admissions.json");
      const adapterStorePath = path.join(tmp, "hosted-runtime-mesh-adapters.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const runtimeAdmission = await createControlReadyWorkerRuntimeAdmission(tmp, {
        runtimeId: "worker-runtime:hosted-mesh-admitted",
        admissionId: "worker-runtime-admission:hosted-mesh-admitted",
        sessionId: "worker-runtime-session:hosted-mesh-admitted",
        evalId: "worker-runtime-eval:hosted-mesh-admitted",
        adapterId: "worker-adapter:hosted-mesh-runtime",
        task: "Use hosted selected runtime mesh lane.",
        resultPrefix: "hosted-mesh"
      });
      const admissionRecord = await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:hosted-runtime-mesh",
        admission: runtimeAdmission,
        source: "hosted-cli-test",
        tags: ["hosted-mesh"]
      });
      let admissionListRequested = false;
      let meshPlanRecordRequested = false;

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/worker-runtime-admissions") {
            admissionListRequested = true;
            sendTestJson(response, 200, { records: [omegaWorkerRuntimeAdmissionRecordToJson(admissionRecord)] });
            return;
          }
          if (method === "GET" && url.pathname === "/worker-runtime-admissions/admission%3Ahosted-runtime-mesh") {
            sendTestJson(response, 200, { record: omegaWorkerRuntimeAdmissionRecordToJson(admissionRecord) });
            return;
          }
          if (method === "GET" && url.pathname === "/delegated-work-artifacts/hosted-runtime-mesh-plan-record") {
            meshPlanRecordRequested = true;
            const record = await delegatedWorkStore.get("hosted-runtime-mesh-plan-record");
            if (record === undefined) {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-runtime-mesh-session") {
            const session = await mailboxStore.getSession("hosted-runtime-mesh-session");
            if (session === undefined) {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            const snapshot = await mailboxStore.snapshot("hosted-runtime-mesh-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes") {
            const session = await mailboxStore.saveSession(await readTestJson(request) as never);
            sendTestJson(response, 201, { agentMailbox: agentMailboxSessionToJson(session) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-runtime-mesh-session/deliveries") {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            sendTestJson(response, 201, { delivery: agentMailboxDeliveryToJson(delivery) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-runtime-mesh-session/claim") {
            const body = await readTestJson(request);
            const delivery = await mailboxStore.claimNextDelivery(
              { sessionId: "hosted-runtime-mesh-session", toId: "agent:hosted-mesh-impl" },
              body.claimer as never,
              {
                ...(typeof body.leaseMs === "number" ? { leaseMs: body.leaseMs } : {}),
                ...(isRecord(body.metadata) ? { metadata: body.metadata as never } : {})
              }
            );
            sendTestJson(response, 200, delivery === undefined
              ? { claimed: false, sessionId: "hosted-runtime-mesh-session", toId: "agent:hosted-mesh-impl" }
              : { claimed: true, delivery: agentMailboxDeliveryToJson(delivery) });
            return;
          }
          const ackMatch = url.pathname.match(/^\/agent-mailbox-deliveries\/([^/]+)\/ack$/);
          if (method === "POST" && ackMatch !== null) {
            const delivery = await mailboxStore.acknowledgeDelivery(decodeURIComponent(ackMatch[1]!), await readTestJson(request) as never);
            sendTestJson(response, 200, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const planned = await runDelegatedWorkCommand([
        "runtime-mesh-plan",
        "--objective",
        "Coordinate hosted persistent coding and review workers.",
        "--lane",
        "agent:hosted-mesh-impl=implementer",
        "--worker-runtime-admission-auto",
        "--worker-runtime-admission-tag",
        "hosted-mesh",
        "--server",
        serverUrl,
        "--adapter-store",
        adapterStorePath,
        "--record-id",
        "hosted-runtime-mesh-plan-record",
        "--mesh-id",
        "hosted-runtime-mesh",
        "--json"
      ]);
      expect(admissionListRequested).toBe(true);
      expect(planned).toMatchObject({
        serverUrl,
        workerRuntimeAdmissions: [
          expect.objectContaining({
            workerId: "agent:hosted-mesh-impl",
            selection: "auto",
            admissionRecordId: "admission:hosted-runtime-mesh",
            adapterRecordId: "worker-adapter:hosted-mesh-runtime"
          })
        ],
        record: expect.objectContaining({
          id: "hosted-runtime-mesh-plan-record",
          kind: "capability_runtime_mesh_plan"
        })
      });

      const opened = await runDelegatedWorkCommand([
        "runtime-mesh-open",
        "hosted-runtime-mesh-plan-record",
        "--server",
        serverUrl,
        "--session-id",
        "hosted-runtime-mesh-session",
        "--json"
      ]);
      expect(meshPlanRecordRequested).toBe(true);
      expect(opened).toMatchObject({
        serverUrl,
        session: expect.objectContaining({
          id: "hosted-runtime-mesh-session",
          participants: expect.arrayContaining([
            expect.objectContaining({
              role: "worker",
              endpoint: expect.objectContaining({ id: "agent:hosted-mesh-impl" }),
              metadata: expect.objectContaining({
                runtimeMeshLaneId: "runtime-lane-agent_hosted_mesh_impl",
                workerAdapterRecordId: "worker-adapter:hosted-mesh-runtime",
                workerRuntimeAdmissionRecordId: "admission:hosted-runtime-mesh"
              })
            })
          ])
        }),
        deliveries: [
          expect.objectContaining({
            message: expect.objectContaining({
              to: expect.objectContaining({ id: "agent:hosted-mesh-impl" }),
              metadata: expect.objectContaining({
                runtimeMeshLaneId: "runtime-lane-agent_hosted_mesh_impl",
                workerAdapterRecordId: "worker-adapter:hosted-mesh-runtime",
                workerRuntimeAdmissionRecordId: "admission:hosted-runtime-mesh",
                workerRuntimeAdmissionSelection: "auto",
                workerRuntimeControlReady: true
              })
            }),
            metadata: expect.objectContaining({
              workerAdapterRecordId: "worker-adapter:hosted-mesh-runtime",
              workerRuntimeAdmissionRecordId: "admission:hosted-runtime-mesh"
            })
          })
        ],
        workerIds: ["agent:hosted-mesh-impl"]
      });

      const workerRun = await runDelegatedWorkCommand([
        "mailbox-run",
        "hosted-runtime-mesh-session",
        "--server",
        serverUrl,
        "--to",
        "agent:hosted-mesh-impl",
        "--adapter-store",
        adapterStorePath,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--record-id",
        "hosted-runtime-mesh-worker-record",
        "--json"
      ]);
      expect(workerRun).toMatchObject({
        serverUrl,
        processed: 1,
        results: [
          expect.objectContaining({
            workerAdapterRouteSource: "delivery",
            workerAdapter: expect.objectContaining({
              adapterId: "worker-adapter:hosted-mesh-runtime"
            }),
            record: expect.objectContaining({
              source: "mailbox-worker-adapter",
              artifact: expect.objectContaining({
                metadata: expect.objectContaining({
                  mailboxSessionId: "hosted-runtime-mesh-session",
                  workerAdapterRecordId: "worker-adapter:hosted-mesh-runtime",
                  workerAdapterId: "worker-adapter:hosted-mesh-runtime",
                  workerRuntimeAdmissionRecordId: "admission:hosted-runtime-mesh",
                  runtimeMeshLaneId: "runtime-lane-agent_hosted_mesh_impl"
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              status: "acknowledged",
              acknowledgement: expect.objectContaining({
                metadata: expect.objectContaining({
                  workerAdapterId: "worker-adapter:hosted-mesh-runtime",
                  workerAdapterRouteSource: "delivery"
                })
              })
            })
          })
        ]
      });
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

	  it("claims mailbox work, runs a worker, writes delegated-work evidence, and acknowledges the delivery", async () => {
	    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-worker-cli-"));
	    try {
	      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
	      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
	      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
	      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-worker-session",
        objective: "Coordinate a mailbox-backed implementation worker.",
        createdAt: "2026-06-01T13:00:00.000Z",
        taskId: "mailbox-worker-task",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent", name: "Main Agent" } },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent", name: "Mailbox Worker" } }
        ],
        evidenceRefs: ["roadmap:mailbox-worker-loop"]
      });
      await mailboxStore.appendDelivery({
        id: "mailbox-worker-delivery",
        sessionId: "mailbox-worker-session",
        createdAt: "2026-06-01T13:01:00.000Z",
        threadId: "mailbox-worker-thread",
        message: {
          id: "mailbox-worker-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          taskId: "mailbox-worker-item",
          content: "Run the mailbox worker bridge and return evidence.",
          artifactRefs: ["artifact:mailbox-request"],
          timestamp: "2026-06-01T13:01:00.000Z"
        },
        evidenceRefs: ["proof:mailbox-request"]
      });

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-worker-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('private mailbox worker transcript')",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-delegated-work",
        "--plan-id",
        "cli-mailbox-worker-plan",
        "--proof-ref",
        "proof:cli-mailbox-worker",
        "--ack-at",
        "2026-06-01T13:02:00.000Z",
        "--json"
      ]);

      expect(run).toMatchObject({
        mailboxStorePath,
        delegatedWorkStorePath,
        subagentSessionStorePath: subagentStorePath,
        processed: 1,
        results: [
          expect.objectContaining({
            claimed: true,
            delivery: expect.objectContaining({
              id: "mailbox-worker-delivery",
              status: "claimed",
              message: expect.objectContaining({
                id: "mailbox-worker-message",
                taskId: "mailbox-worker-item"
              })
            }),
            subagentSession: expect.objectContaining({
              status: "succeeded",
              result: expect.objectContaining({
                stdoutBytes: "private mailbox worker transcript".length
              })
            }),
            record: expect.objectContaining({
              id: "cli-mailbox-worker-delegated-work",
              kind: "delegated_work_session",
              source: "mailbox-worker",
              planId: "cli-mailbox-worker-plan",
              workItemId: "mailbox-worker-item",
              status: "succeeded",
              artifact: expect.objectContaining({
                protocol: "omega-delegated-work-session/v0",
                artifactRefs: expect.arrayContaining(["artifact:mailbox-request"]),
                evidenceRefs: expect.arrayContaining([
                  "proof:mailbox-request",
                  "omega://agent-mailbox-deliveries/mailbox-worker-delivery"
                ]),
                metadata: expect.objectContaining({
                  mailboxSessionId: "mailbox-worker-session",
                  mailboxDeliveryId: "mailbox-worker-delivery",
                  mailboxMessageId: "mailbox-worker-message"
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              id: "mailbox-worker-delivery",
              status: "acknowledged",
              acknowledgement: expect.objectContaining({
              status: "handled",
              by: expect.objectContaining({ id: "agent:worker", kind: "subagent", agentId: "worker" }),
              evidenceRefs: ["omega://delegated-work-artifact-records/cli-mailbox-worker-delegated-work"],
              artifactRefs: [expect.stringMatching(/^omega:\/\/subagent-sessions\/subagent_session_.*\/replay$/)]
            })
            })
          })
        ]
      });
      expect(JSON.stringify(run)).not.toContain("private mailbox worker transcript");

      const mailbox = JSON.parse(await readFile(mailboxStorePath, "utf8")) as {
        readonly deliveries: readonly { readonly id: string; readonly status: string; readonly acknowledgement?: { readonly summary?: string } }[];
      };
      expect(mailbox.deliveries[0]).toMatchObject({
        id: "mailbox-worker-delivery",
        status: "acknowledged",
        acknowledgement: {
          summary: "Mailbox worker succeeded; delegated-work record cli-mailbox-worker-delegated-work."
        }
      });

      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toBe("private mailbox worker transcript");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("emits interactive worker turns from mailbox-run and evaluates the session", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-interactive-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-interactive-session",
        objective: "Run a worker and emit live session turns.",
        createdAt: "2026-06-01T13:02:00.000Z",
        taskId: "mailbox-interactive-task",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent", name: "Main Agent" }, required: true },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent", name: "Mailbox Worker" }, required: true }
        ],
        metadata: {
          planId: "cli-mailbox-interactive-plan",
          workItemId: "mailbox-interactive-item"
        }
      });
      await mailboxStore.appendDelivery({
        id: "mailbox-interactive-delivery",
        sessionId: "mailbox-interactive-session",
        createdAt: "2026-06-01T13:02:01.000Z",
        threadId: "mailbox-interactive-thread",
        message: {
          id: "mailbox-interactive-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          taskId: "mailbox-interactive-item",
          content: "Run the mailbox worker and emit typed session turns.",
          artifactRefs: ["artifact:mailbox-interactive-request"],
          timestamp: "2026-06-01T13:02:01.000Z"
        },
        evidenceRefs: ["proof:mailbox-interactive-request"]
      });

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-interactive-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('interactive worker done')",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-interactive-delegated-work",
        "--emit-interactive-turns",
        "--json"
      ]);

      expect(run.results[0]).toMatchObject({
        interactiveTurns: [
          expect.objectContaining({
            status: "acknowledged",
            parentDeliveryId: "mailbox-interactive-delivery",
            message: expect.objectContaining({
              from: expect.objectContaining({ id: "agent:worker" }),
              to: expect.objectContaining({ id: "agent:main" }),
              intent: "status",
              metadata: expect.objectContaining({ workerTurnKind: "progress" })
            })
          }),
          expect.objectContaining({
            status: "acknowledged",
            parentDeliveryId: "mailbox-interactive-delivery",
            message: expect.objectContaining({
              intent: "response",
              artifactRefs: expect.arrayContaining([expect.stringMatching(/^omega:\/\/subagent-sessions\/subagent_session_.*\/replay$/)]),
              metadata: expect.objectContaining({
                workerTurnKind: "result",
                delegatedWorkRecordId: "cli-mailbox-interactive-delegated-work"
              })
            }),
            evidenceRefs: expect.arrayContaining([
              "omega://delegated-work-artifact-records/cli-mailbox-interactive-delegated-work",
              "omega://agent-mailbox-deliveries/mailbox-interactive-delivery"
            ])
          })
        ]
      });

      const saved = await runDelegatedWorkCommand([
        "interactive-session-save",
        "mailbox-interactive-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-interactive-session-record",
        "--json"
      ]);
      expect(saved.record).toMatchObject({
        kind: "interactive_worker_session",
        artifact: expect.objectContaining({
          status: "ready",
          metrics: expect.objectContaining({
            turns: 3,
            supervisorToWorkerTurns: 1,
            workerToSupervisorTurns: 2,
            workerProgressEvents: 1,
            workerResults: 1,
            unresolvedWorkerAsks: 0,
            pendingTurns: 0,
            bidirectional: true
          })
        })
      });

      const evaluation = await runDelegatedWorkCommand([
        "interactive-session-eval",
        "cli-mailbox-interactive-session-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        "cli-mailbox-interactive-session-eval-record",
        "--check",
        "--json"
      ]);
      expect(evaluation.record).toMatchObject({
        kind: "interactive_worker_session_eval",
        status: "passed",
        artifact: expect.objectContaining({
          status: "passed",
          findings: [],
          metrics: expect.objectContaining({
            workerProgressEvents: 1,
            workerResults: 1,
            unresolvedWorkerAsks: 0,
            score: 1
          })
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("materializes worker-emitted event lines as interactive worker turns", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-worker-events-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-worker-event-session",
        objective: "Run a worker that talks back with structured event lines.",
        createdAt: "2026-06-01T13:04:00.000Z",
        taskId: "mailbox-worker-event-task",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent", name: "Main Agent" }, required: true },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent", name: "Mailbox Worker" }, required: true }
        ],
        metadata: {
          planId: "cli-mailbox-worker-event-plan",
          workItemId: "mailbox-worker-event-item"
        }
      });
      await mailboxStore.appendDelivery({
        id: "mailbox-worker-event-delivery",
        sessionId: "mailbox-worker-event-session",
        createdAt: "2026-06-01T13:04:01.000Z",
        threadId: "mailbox-worker-event-thread",
        message: {
          id: "mailbox-worker-event-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          taskId: "mailbox-worker-event-item",
          content: "Run the mailbox worker and emit structured events.",
          artifactRefs: ["artifact:mailbox-worker-event-request"],
          timestamp: "2026-06-01T13:04:01.000Z"
        },
        evidenceRefs: ["proof:mailbox-worker-event-request"]
      });

      const workerScript = [
        "const turn=(payload)=>console.log('OMEGA_TURN '+JSON.stringify(payload));",
        "turn({kind:'progress',content:'worker progress event',evidenceRefs:['proof:worker-progress'],traceRefs:['trace:worker-progress'],metadata:{phase:'implementation'}});",
        "turn({kind:'result',content:'worker result event',artifactRefs:['artifact:worker-result'],evidenceRefs:['proof:worker-result'],memoryRefs:['memory:worker-lesson']});"
      ].join("");
      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-worker-event-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-event-delegated-work",
        "--emit-interactive-turns",
        "--parse-worker-events",
        "--json"
      ]);

      expect(run.results[0]).toMatchObject({
        workerEvents: 2,
        interactiveTurns: [
          expect.objectContaining({
            message: expect.objectContaining({
              intent: "status",
              metadata: expect.objectContaining({ workerTurnKind: "progress", stage: "started" })
            })
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              intent: "status",
              content: "worker progress event",
              traceRefs: expect.arrayContaining(["trace:worker-progress"]),
              metadata: expect.objectContaining({
                workerTurnKind: "progress",
                workerEmitted: true,
                workerEventProtocol: "omega-worker-event-line/v0",
                phase: "implementation",
                delegatedWorkRecordId: "cli-mailbox-worker-event-delegated-work"
              })
            }),
            evidenceRefs: expect.arrayContaining([
              "proof:worker-progress",
              "omega://delegated-work-artifact-records/cli-mailbox-worker-event-delegated-work"
            ])
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              intent: "response",
              content: "worker result event",
              memoryRefs: expect.arrayContaining(["memory:worker-lesson"]),
              artifactRefs: expect.arrayContaining([
                "artifact:worker-result",
                expect.stringMatching(/^omega:\/\/subagent-sessions\/subagent_session_.*\/replay$/)
              ]),
              metadata: expect.objectContaining({
                workerTurnKind: "result",
                workerEmitted: true
              })
            }),
            evidenceRefs: expect.arrayContaining(["proof:worker-result"])
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              intent: "response",
              metadata: expect.objectContaining({
                workerTurnKind: "result",
                stage: "finished"
              })
            })
          })
        ]
      });

      const saved = await runDelegatedWorkCommand([
        "interactive-session-save",
        "mailbox-worker-event-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-event-session-record",
        "--json"
      ]);
      expect(saved.record).toMatchObject({
        kind: "interactive_worker_session",
        artifact: expect.objectContaining({
          status: "ready",
          metrics: expect.objectContaining({
            turns: 5,
            supervisorToWorkerTurns: 1,
            workerToSupervisorTurns: 4,
            workerProgressEvents: 2,
            workerResults: 2,
            unresolvedWorkerAsks: 0,
            pendingTurns: 0,
            bidirectional: true
          }),
          evidenceRefs: expect.arrayContaining(["proof:worker-progress", "proof:worker-result"]),
          artifactRefs: expect.arrayContaining(["artifact:worker-result"])
        })
      });

      const evaluation = await runDelegatedWorkCommand([
        "interactive-session-eval",
        "cli-mailbox-worker-event-session-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        "cli-mailbox-worker-event-session-eval-record",
        "--check",
        "--json"
      ]);
      expect(evaluation.record).toMatchObject({
        kind: "interactive_worker_session_eval",
        status: "passed",
        artifact: expect.objectContaining({
          status: "passed",
          findings: [],
          metrics: expect.objectContaining({
            workerProgressEvents: 2,
            workerResults: 2,
            unresolvedWorkerAsks: 0,
            score: 1
          })
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("streams worker-emitted event lines into the mailbox before the worker exits", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-worker-events-live-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const releasePath = path.join(tmp, "release-worker.txt");
      const closeMarkerPath = path.join(tmp, "worker-closed.txt");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-live-worker-event-session",
        objective: "Stream a worker turn before worker exit.",
        createdAt: "2026-06-01T13:04:30.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" }, required: true },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" }, required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "mailbox-live-worker-event-delivery",
        sessionId: "mailbox-live-worker-event-session",
        threadId: "mailbox-live-worker-event-thread",
        message: {
          id: "mailbox-live-worker-event-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          content: "Emit one live event, then wait for release.",
          timestamp: "2026-06-01T13:04:31.000Z"
        }
      });

      const workerScript = [
        "const fs=require('fs');",
        `const release=${JSON.stringify(releasePath)};`,
        `const closed=${JSON.stringify(closeMarkerPath)};`,
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'progress',content:'live worker event',evidenceRefs:['proof:live-worker-event']}));",
        "const wait=()=>fs.existsSync(release)?(fs.writeFileSync(closed,'closed'),console.log('worker released')):setTimeout(wait,25);",
        "wait();"
      ].join("");

      const runPromise = runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-live-worker-event-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-live-worker-event-delegated-work",
        "--parse-worker-events",
        "--json"
      ]);

      const liveDelivery = await waitForCondition(async () => {
        const snapshot = await mailboxStore.snapshot("mailbox-live-worker-event-session");
        return snapshot.deliveries.find((delivery) =>
          delivery.message.content === "live worker event" &&
          delivery.message.metadata?.workerEmitted === true
        );
      }, 2_000);
      expect(liveDelivery).toMatchObject({
        status: "acknowledged",
        parentDeliveryId: "mailbox-live-worker-event-delivery",
        message: expect.objectContaining({
          intent: "status",
          metadata: expect.objectContaining({
            workerTurnKind: "progress",
            workerEventProtocol: "omega-worker-event-line/v0",
            live: true,
            subagentSessionId: expect.stringMatching(/^subagent_session_/)
          })
        }),
        evidenceRefs: expect.arrayContaining([
          "proof:live-worker-event",
          "omega://delegated-work-artifact-records/cli-mailbox-live-worker-event-delegated-work"
        ])
      });
      expect(existsSync(closeMarkerPath)).toBe(false);

      await writeFile(releasePath, "release", "utf8");
      const run = await runPromise;
      expect(existsSync(closeMarkerPath)).toBe(true);
      expect(run.results[0]).toMatchObject({
        workerEvents: 1,
        interactiveTurns: [
          expect.objectContaining({
            message: expect.objectContaining({ content: "live worker event" })
          })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("answers live worker question events through a neutral control file", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-worker-control-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const workerControlPath = path.join(tmp, "worker-control.jsonl");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-worker-control-session",
        objective: "Answer a live worker question.",
        createdAt: "2026-06-01T13:04:45.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" }, required: true },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" }, required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "mailbox-worker-control-delivery",
        sessionId: "mailbox-worker-control-session",
        threadId: "mailbox-worker-control-thread",
        message: {
          id: "mailbox-worker-control-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          content: "Ask for missing context, read the control answer, and finish.",
          timestamp: "2026-06-01T13:04:46.000Z"
        },
        evidenceRefs: ["proof:worker-control-request"]
      });

      const workerScript = [
        "const fs=require('fs');",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "if(!control){throw new Error('missing control file env');}",
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'which shard should I use?',evidenceRefs:['proof:worker-question']}));",
        "const wait=()=>{",
        " if(fs.existsSync(control)){",
        "  const line=fs.readFileSync(control,'utf8').trim().split('\\n')[0];",
        "  const answer=JSON.parse(line).content;",
        "  console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'used answer: '+answer,artifactRefs:['artifact:worker-control-result'],evidenceRefs:['proof:worker-control-result']}));",
        " } else setTimeout(wait,25);",
        "};",
        "wait();"
      ].join("");

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-worker-control-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-control-delegated-work",
        "--parse-worker-events",
        "--worker-control-file",
        workerControlPath,
        "--worker-control-answer",
        "Use shard-seven with evidence.",
        "--timeout-ms",
        "5000",
        "--json"
      ]);

      expect(run.results[0]).toMatchObject({
        workerEvents: 2,
        interactiveTurns: [
          expect.objectContaining({
            message: expect.objectContaining({
              intent: "request",
              content: "which shard should I use?",
              metadata: expect.objectContaining({ workerTurnKind: "question", workerEmitted: true })
            })
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              intent: "response",
              content: "Use shard-seven with evidence.",
              metadata: expect.objectContaining({
                workerTurnKind: "answer",
                workerControlProtocol: "omega-worker-control-channel/v0",
                workerQuestionDeliveryId: expect.any(String)
              })
            })
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              intent: "response",
              content: "used answer: Use shard-seven with evidence.",
              metadata: expect.objectContaining({ workerTurnKind: "result", workerEmitted: true })
            })
          })
        ]
      });
      const controlRecords = (await readFile(workerControlPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as JsonObject);
      expect(controlRecords).toEqual([
        expect.objectContaining({
          protocol: "omega-worker-control-channel/v0",
          kind: "answer",
          content: "Use shard-seven with evidence.",
          workerQuestionDeliveryId: expect.any(String),
          answerDeliveryId: expect.any(String)
        })
      ]);

      const saved = await runDelegatedWorkCommand([
        "interactive-session-save",
        "mailbox-worker-control-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-control-session-record",
        "--json"
      ]);
      expect(saved.record).toMatchObject({
        kind: "interactive_worker_session",
        artifact: expect.objectContaining({
          status: "ready",
          metrics: expect.objectContaining({
            turns: 4,
            supervisorToWorkerTurns: 2,
            workerToSupervisorTurns: 2,
            workerQuestions: 1,
            supervisorResponses: 2,
            workerResults: 1,
            unresolvedWorkerAsks: 0,
            bidirectional: true
          })
        })
      });

      const evaluation = await runDelegatedWorkCommand([
        "interactive-session-eval",
        "cli-mailbox-worker-control-session-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        "cli-mailbox-worker-control-session-eval-record",
        "--check",
        "--json"
      ]);
      expect(evaluation.record).toMatchObject({
        kind: "interactive_worker_session_eval",
        status: "passed",
        artifact: expect.objectContaining({
          status: "passed",
          findings: [],
          metrics: expect.objectContaining({
            workerQuestions: 1,
            unresolvedWorkerAsks: 0
          })
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("computes live worker control answers with a supervisor responder command", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-worker-control-command-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-worker-control-command-session",
        objective: "Compute a live worker answer with a responder command.",
        createdAt: "2026-06-01T13:04:55.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" }, required: true },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" }, required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "mailbox-worker-control-command-delivery",
        sessionId: "mailbox-worker-control-command-session",
        threadId: "mailbox-worker-control-command-thread",
        message: {
          id: "mailbox-worker-control-command-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          content: "Ask the responder command for a live answer.",
          timestamp: "2026-06-01T13:04:56.000Z"
        }
      });

      // appendFile creates the JSONL file before its first record is fully published.
      // Hold that legitimate initial state open so this reader race is deterministic.
      const pendingControlPath = path.join(tmp, ".omega", "worker-control", "mailbox-worker-control-command-delivery.jsonl");
      await mkdir(path.dirname(pendingControlPath), { recursive: true });
      await writeFile(pendingControlPath, "", "utf8");

      const workerScript = [
        "const fs=require('fs');",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'which shard should I use?',evidenceRefs:['proof:dynamic-question']}));",
        "const wait=()=>{",
        " if(fs.existsSync(control)){",
        "  const published=fs.readFileSync(control,'utf8');",
        "  const newline=published.indexOf('\\n');",
        "  if(newline<0) return setTimeout(wait,25);",
        "  const answer=JSON.parse(published.slice(0,newline)).content;",
        "  console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'dynamic answer read: '+answer,evidenceRefs:['proof:dynamic-result']}));",
        " } else setTimeout(wait,25);",
        "};",
        "wait();"
      ].join("");
      const responderScript = [
        "let input='';",
        "process.stdin.on('data', chunk => input += chunk);",
        "process.stdin.on('end', () => {",
        " const payload=JSON.parse(input);",
        " const content='computed answer for '+payload.question.content;",
        " process.stdout.write(JSON.stringify({content,evidenceRefs:['proof:dynamic-responder'],artifactRefs:['artifact:dynamic-answer'],metadata:{responder:'command-policy'}}));",
        "});"
      ].join("");

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-worker-control-command-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-control-command-delegated-work",
        "--parse-worker-events",
        "--worker-control-answer-command",
        process.execPath,
        "--worker-control-answer-arg",
        "-e",
        "--worker-control-answer-arg",
        responderScript,
        "--worker-control-answer-cwd",
        tmp,
        "--timeout-ms",
        "5000",
        "--json"
      ]);

      expect(run.results[0]).toMatchObject({
        workerEvents: 2,
        interactiveTurns: [
          expect.objectContaining({
            message: expect.objectContaining({
              content: "which shard should I use?",
              metadata: expect.objectContaining({ workerTurnKind: "question" })
            })
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              content: "computed answer for which shard should I use?",
              artifactRefs: expect.arrayContaining(["artifact:dynamic-answer"]),
              metadata: expect.objectContaining({
                workerTurnKind: "answer",
                workerControlAnswerSource: "command",
                responder: "command-policy",
                workerControlAnswerCommand: process.execPath
              })
            }),
            evidenceRefs: expect.arrayContaining(["proof:dynamic-responder"])
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              content: "dynamic answer read: computed answer for which shard should I use?",
              metadata: expect.objectContaining({ workerTurnKind: "result" })
            })
          })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("uses a worker control responder profile for live worker answers", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-worker-control-profile-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const memoryStorePath = path.join(tmp, "memory.json");
      const responderProfilePath = path.join(tmp, "responder-profile.json");
      const profileControlPath = path.join(tmp, "profile-control.jsonl");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-worker-control-profile-session",
        objective: "Answer a live worker question through a reusable responder profile.",
        createdAt: "2026-06-01T13:05:05.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" }, required: true },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" }, required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "mailbox-worker-control-profile-delivery",
        sessionId: "mailbox-worker-control-profile-session",
        threadId: "mailbox-worker-control-profile-thread",
        message: {
          id: "mailbox-worker-control-profile-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          content: "Ask the configured responder profile for a live answer.",
          timestamp: "2026-06-01T13:05:06.000Z"
        }
      });

      const workerScript = [
        "const fs=require('fs');",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "if(process.env.OMEGA_WORKER_CONTROL_PROTOCOL!=='omega-worker-control-channel/v0'){throw new Error('bad control protocol');}",
        "if(!control){throw new Error('missing control file env');}",
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'which profile shard should I use?',evidenceRefs:['proof:profile-question']}));",
        "const wait=()=>{",
        " if(fs.existsSync(control)){",
        "  const answer=JSON.parse(fs.readFileSync(control,'utf8').trim().split('\\n')[0]).content;",
        "  console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'profile answer read: '+answer,evidenceRefs:['proof:profile-result']}));",
        " } else setTimeout(wait,25);",
        "};",
        "wait();"
      ].join("");
      const responderScript = [
        "let input='';",
        "process.stdin.on('data', chunk => input += chunk);",
        "process.stdin.on('end', () => {",
        " const payload=JSON.parse(input);",
        " if(payload.responderProfile.id!=='profile-responder'){throw new Error('missing profile id');}",
        " const content='profile computed answer for '+payload.question.content;",
        " process.stdout.write(JSON.stringify({content,evidenceRefs:['proof:profile-command'],artifactRefs:['artifact:profile-answer'],metadata:{runtimeResponder:'profile-command'}}));",
        "});"
      ].join("");
      await writeFile(responderProfilePath, `${JSON.stringify({
        protocol: "omega-worker-control-responder-profile/v0",
        id: "profile-responder",
        answerCommand: process.execPath,
        answerArgs: ["-e", responderScript],
        cwd: tmp,
        timeoutMs: 5000,
        controlFile: "profile-control.jsonl",
        evidenceRefs: ["proof:profile-policy"],
        artifactRefs: ["artifact:profile-policy"],
        contextRefs: ["context:profile-policy"],
        memoryRefs: ["memory:profile-policy"],
        traceRefs: ["trace:profile-policy"],
        metadata: { responder: "profile-policy" }
      }, null, 2)}\n`, "utf8");

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-worker-control-profile-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-control-profile-delegated-work",
        "--parse-worker-events",
        "--worker-control-responder-file",
        responderProfilePath,
        "--timeout-ms",
        "5000",
        "--json"
      ]);

      expect(run.results[0]).toMatchObject({
        workerEvents: 2,
        interactiveTurns: [
          expect.objectContaining({
            message: expect.objectContaining({
              content: "which profile shard should I use?",
              metadata: expect.objectContaining({ workerTurnKind: "question" })
            })
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              content: "profile computed answer for which profile shard should I use?",
              artifactRefs: expect.arrayContaining(["artifact:profile-policy", "artifact:profile-answer"]),
              contextRefs: expect.arrayContaining(["context:profile-policy"]),
              memoryRefs: expect.arrayContaining(["memory:profile-policy"]),
              traceRefs: expect.arrayContaining(["trace:profile-policy"]),
              metadata: expect.objectContaining({
                workerTurnKind: "answer",
                workerControlAnswerSource: "command",
                workerControlAnswerCommandSource: "profile",
                workerControlResponderProtocol: "omega-worker-control-responder-profile/v0",
                workerControlResponderId: "profile-responder",
                workerControlResponderFile: responderProfilePath,
                responder: "profile-policy",
                runtimeResponder: "profile-command"
              })
            }),
            evidenceRefs: expect.arrayContaining(["proof:profile-policy", "proof:profile-command"])
          }),
          expect.objectContaining({
            message: expect.objectContaining({
              content: "profile answer read: profile computed answer for which profile shard should I use?",
              metadata: expect.objectContaining({ workerTurnKind: "result" })
            })
          })
        ]
      });
      const controlRecords = (await readFile(profileControlPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as JsonObject);
      expect(controlRecords).toEqual([
        expect.objectContaining({
          protocol: "omega-worker-control-channel/v0",
          kind: "answer",
          content: "profile computed answer for which profile shard should I use?"
        })
      ]);

      const saved = await runDelegatedWorkCommand([
        "interactive-session-save",
        "mailbox-worker-control-profile-session",
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-control-profile-session-record",
        "--json"
      ]);
      expect(saved.record).toMatchObject({
        kind: "interactive_worker_session",
        artifact: expect.objectContaining({
          metrics: expect.objectContaining({
            workerQuestions: 1,
            unresolvedWorkerAsks: 0,
            responderPolicyAnswers: 1,
            uniqueResponderPolicies: 1,
            responderPolicyCoverageRate: 1,
            responderPolicyEvidenceCoverageRate: 1
          }),
          responderPolicies: [
            expect.objectContaining({
              id: "profile-responder",
              profileId: "profile-responder",
              protocol: "omega-worker-control-responder-profile/v0",
              answerTurns: 1,
              evidenceBearingAnswerTurns: 1,
              artifactBearingAnswerTurns: 1,
              answerDeliveryIds: expect.arrayContaining([expect.any(String)]),
              evidenceRefs: expect.arrayContaining(["proof:profile-policy", "proof:profile-command"]),
              artifactRefs: expect.arrayContaining(["artifact:profile-policy", "artifact:profile-answer"])
            })
          ]
        })
      });

      const evaluation = await runDelegatedWorkCommand([
        "interactive-session-eval",
        "cli-mailbox-worker-control-profile-session-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        "cli-mailbox-worker-control-profile-session-eval-record",
        "--check",
        "--json"
      ]);
      expect(evaluation.record).toMatchObject({
        kind: "interactive_worker_session_eval",
        status: "passed",
        artifact: expect.objectContaining({
          metrics: expect.objectContaining({
            responderPolicyAnswers: 1,
            uniqueResponderPolicies: 1,
            responderPolicyCoverageRate: 1,
            responderPolicyEvidenceCoverageRate: 1
          }),
          responderPolicies: [
            expect.objectContaining({
              profileId: "profile-responder",
              answerTurns: 1
            })
          ],
          findings: []
        })
      });

      const optimization = await runDelegatedWorkCommand([
        "interactive-session-optimize",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        "cli-mailbox-worker-control-profile-session-eval-record",
        "--profile-id",
        "cli-mailbox-worker-control-profile-responder-optimization",
        "--profile-record-id",
        "cli-mailbox-worker-control-profile-responder-optimization-record",
        "--check",
        "--json"
      ]);
      expect(optimization.record).toMatchObject({
        id: "cli-mailbox-worker-control-profile-responder-optimization-record",
        kind: "responder_policy_optimization_profile",
        status: "ready",
        artifact: expect.objectContaining({
          protocol: "omega-interactive-worker-responder-policy-optimization/v0",
          profileId: "cli-mailbox-worker-control-profile-responder-optimization",
          sessions: 1,
          passed: 1,
          policies: [
            expect.objectContaining({
              id: "profile-responder",
              profileId: "profile-responder",
              answerTurns: 1,
              evidenceCoverageRate: 1,
              status: "ready"
            })
          ],
          averageResponderPolicyCoverageRate: 1,
          averageResponderPolicyEvidenceCoverageRate: 1,
          recommendations: [
            expect.objectContaining({
              id: "promote_responder_policy_candidate",
              focus: "promotion"
            })
          ]
        })
      });

      const memory = await runDelegatedWorkCommand([
        "responder-policy-optimization-memory",
        optimization.record.id,
        "--store",
        delegatedWorkStorePath,
        "--memory-store",
        memoryStorePath,
        "--agent-id",
        "agent:main",
        "--tag",
        "cli-memory",
        "--metadata-json",
        "{\"sourceEval\":\"cli-profile-responder\"}",
        "--json"
      ]);
      const memoryAgain = await runDelegatedWorkCommand([
        "responder-policy-optimization-memory",
        optimization.record.id,
        "--store",
        delegatedWorkStorePath,
        "--memory-store",
        memoryStorePath,
        "--agent-id",
        "agent:main",
        "--json"
      ]);

      expect(memory).toMatchObject({
        created: true,
        memoryStorePath,
        profileRecord: expect.objectContaining({
          id: "cli-mailbox-worker-control-profile-responder-optimization-record",
          kind: "responder_policy_optimization_profile"
        }),
        record: expect.objectContaining({
          kind: "procedural",
          scope: "agent",
          agentId: "agent:main",
          tags: expect.arrayContaining([
            "delegated-work",
            "interactive-worker",
            "responder-policy",
            "responder-policy-optimization",
            "cli-memory"
          ]),
          metadata: expect.objectContaining({
            source: "interactive-worker-responder-policy-optimization",
            profileId: "cli-mailbox-worker-control-profile-responder-optimization",
            policyIds: ["profile-responder"],
            recommendationIds: ["promote_responder_policy_candidate"],
            sourceEval: "cli-profile-responder"
          })
        })
      });
      expect(memory.record.content).toContain("Interactive worker responder-policy optimization");
      expect(memoryAgain).toMatchObject({
        created: false,
        record: expect.objectContaining({ id: memory.record.id })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("processes multiple local mailbox deliveries in one bounded worker loop", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-mailbox-loop-cli-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "mailbox-worker-loop-session",
        objective: "Coordinate a bounded local worker loop.",
        createdAt: "2026-06-01T13:05:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } }
        ]
      });
      for (const item of ["one", "two"]) {
        await mailboxStore.appendDelivery({
          id: `mailbox-worker-loop-delivery-${item}`,
          sessionId: "mailbox-worker-loop-session",
          threadId: "mailbox-worker-loop-thread",
          message: {
            id: `mailbox-worker-loop-message-${item}`,
            from: { id: "agent:main", kind: "agent" },
            to: { id: "agent:worker", kind: "subagent" },
            intent: "delegation",
            taskId: `mailbox-worker-loop-item-${item}`,
            content: `Run local mailbox loop item ${item}.`,
            timestamp: "2026-06-01T13:05:10.000Z"
          },
          evidenceRefs: [`proof:mailbox-loop-${item}`]
        });
      }

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "mailbox-worker-loop-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('private loop worker transcript')",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-mailbox-worker-loop-record",
        "--max-deliveries",
        "2",
        "--json"
      ]);

      expect(run).toMatchObject({
        processed: 2,
        idlePolls: 0,
        stoppedReason: "max-deliveries",
        watch: false,
        results: [
          expect.objectContaining({
            record: expect.objectContaining({
              id: "cli-mailbox-worker-loop-record-1",
              workItemId: "mailbox-worker-loop-item-one"
            }),
            acknowledgement: expect.objectContaining({ id: "mailbox-worker-loop-delivery-one", status: "acknowledged" })
          }),
          expect.objectContaining({
            record: expect.objectContaining({
              id: "cli-mailbox-worker-loop-record-2",
              workItemId: "mailbox-worker-loop-item-two"
            }),
            acknowledgement: expect.objectContaining({ id: "mailbox-worker-loop-delivery-two", status: "acknowledged" })
          })
        ]
      });
      expect(JSON.stringify(run)).not.toContain("private loop worker transcript");

      const mailbox = JSON.parse(await readFile(mailboxStorePath, "utf8")) as {
        readonly deliveries: readonly { readonly status: string }[];
      };
      expect(mailbox.deliveries.map((delivery) => delivery.status)).toEqual(["acknowledged", "acknowledged"]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

	  it("dispatches a mission plan into mailbox work and feeds the bounded worker loop", async () => {
	    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-plan-cli-"));
	    try {
      const planPath = path.join(tmp, "dispatch-plan.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
	      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-plan",
        sessionId: "cli-dispatch-session",
        objective: "Split a mission into two worker-owned implementation tasks.",
        from: { id: "agent:main", kind: "agent", name: "Main Agent" },
        workItems: [
          {
            id: "cli-dispatch-core",
            to: { id: "agent:worker-core", kind: "subagent", name: "Core Worker" },
            content: "Implement the core side of the dispatched mission.",
            artifactRefs: ["artifact:dispatch-core"],
            evidenceRefs: ["proof:dispatch-core"]
          },
          {
            id: "cli-dispatch-review",
            to: "agent:worker-review",
            content: "Review the dispatched mission and return proof.",
            evidenceRefs: ["proof:dispatch-review"]
          }
        ]
      }, null, 2)}\n`, "utf8");

      const dispatched = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--json"
      ]);

      expect(dispatched).toMatchObject({
        planPath,
        planId: "cli-dispatch-plan",
        mailboxStorePath,
        delegatedWorkStorePath,
        dispatched: 2,
        dispatchPlanRecord: expect.objectContaining({
          kind: "dispatch_plan",
          artifactId: "cli-dispatch-plan",
          planId: "cli-dispatch-plan",
          sessionId: "cli-dispatch-session",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-dispatch-plan/v0",
            workItems: expect.arrayContaining([
              expect.objectContaining({ workItemId: "cli-dispatch-core" }),
              expect.objectContaining({ workItemId: "cli-dispatch-review" })
            ])
          })
        }),
        session: {
          id: "cli-dispatch-session",
          objective: "Split a mission into two worker-owned implementation tasks.",
          participants: expect.arrayContaining([
            expect.objectContaining({ role: "main", endpoint: expect.objectContaining({ id: "agent:main" }) }),
            expect.objectContaining({ role: "worker", endpoint: expect.objectContaining({ id: "agent:worker-core" }) }),
            expect.objectContaining({ role: "worker", endpoint: expect.objectContaining({ id: "agent:worker-review" }) })
          ])
        },
        deliveries: [
          expect.objectContaining({
            id: "delivery_cli_dispatch_session_1_cli_dispatch_core",
            status: "queued",
            message: expect.objectContaining({
              taskId: "cli-dispatch-core",
              to: expect.objectContaining({ id: "agent:worker-core" })
            })
          }),
          expect.objectContaining({
            id: "delivery_cli_dispatch_session_2_cli_dispatch_review",
            status: "queued",
            message: expect.objectContaining({
              taskId: "cli-dispatch-review",
              to: expect.objectContaining({ id: "agent:worker-review" })
            })
          })
        ]
      });
      const dispatchRecordId = dispatched.dispatchPlanRecord.id as string;
      const dispatchRecordRef = `omega://delegated-work-artifact-records/${dispatchRecordId}`;
      expect(dispatched.session.evidenceRefs).toContain(dispatchRecordRef);
      expect(dispatched.session.metadata).toMatchObject({
        dispatchPlanRecordId: dispatchRecordId,
        dispatchPlanRecordRef: dispatchRecordRef
      });
      expect(dispatched.deliveries[0]).toMatchObject({
        evidenceRefs: expect.arrayContaining([dispatchRecordRef]),
        metadata: expect.objectContaining({
          dispatchPlanRecordId: dispatchRecordId,
          dispatchPlanRecordRef: dispatchRecordRef
        }),
        message: expect.objectContaining({
          metadata: expect.objectContaining({
            dispatchPlanRecordId: dispatchRecordId,
            dispatchPlanRecordRef: dispatchRecordRef
          })
        })
      });

      const dispatchRecords = await runDelegatedWorkCommand([
        "list",
        "--store",
        delegatedWorkStorePath,
        "--kind",
        "dispatch-plan",
        "--json"
      ]);
      expect(dispatchRecords.records).toEqual([
        expect.objectContaining({
          kind: "dispatch_plan",
          artifactId: "cli-dispatch-plan",
          summary: expect.objectContaining({ workItems: 2, workers: 2 })
        })
      ]);

      const workerRun = await runDelegatedWorkCommand([
        "mailbox-run",
        "cli-dispatch-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:worker-core",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('private dispatched worker transcript')",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-dispatch-worker-record",
        "--json"
      ]);

      expect(workerRun).toMatchObject({
        processed: 1,
        stoppedReason: "max-deliveries",
        results: [
          expect.objectContaining({
            record: expect.objectContaining({
              id: "cli-dispatch-worker-record",
              workItemId: "cli-dispatch-core",
              artifact: expect.objectContaining({
                evidenceRefs: expect.arrayContaining([
                  "proof:dispatch-core",
                  dispatchRecordRef,
                  "omega://agent-mailbox-deliveries/delivery_cli_dispatch_session_1_cli_dispatch_core"
                ]),
                artifactRefs: expect.arrayContaining(["artifact:dispatch-core"]),
                metadata: expect.objectContaining({
                  dispatchPlanRecordId: dispatchRecordId,
                  dispatchPlanRecordRef: dispatchRecordRef
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              id: "delivery_cli_dispatch_session_1_cli_dispatch_core",
              status: "acknowledged"
            })
          })
        ]
      });
      expect(JSON.stringify(workerRun)).not.toContain("private dispatched worker transcript");
      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(sqliteStore.list()).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({
            id: dispatchRecordId,
            kind: "dispatch_plan",
            artifactId: "cli-dispatch-plan"
          }),
          expect.objectContaining({
            id: "cli-dispatch-worker-record",
            kind: "delegated_work_session",
            workItemId: "cli-dispatch-core"
          })
        ]));
      } finally {
        sqliteStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("blocks dispatch plans with overlapping worktree scopes unless explicitly allowed", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-plan-worktree-conflict-cli-"));
    try {
      const planPath = path.join(tmp, "dispatch-plan-conflict.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-plan-worktree-conflict",
        sessionId: "cli-dispatch-worktree-conflict-session",
        objective: "Dispatch parallel lane work with scoped worktrees.",
        from: "agent:main",
        workItems: [
          {
            id: "framework-core",
            to: "subagent:framework-worker",
            content: "Implement the framework lane.",
            metadata: {
              lane: "framework",
              worktreeScope: {
                worktreeRef: "omega://worktrees/framework-core",
                branch: "omega/framework-core",
                writeScope: ["packages/core/src/delegated-work.ts"],
                conflictPolicy: "block",
                verificationCommand: "pnpm --filter @omega/core test -- delegated-work"
              }
            }
          },
          {
            id: "framework-review",
            to: "subagent:framework-reviewer",
            content: "Review the framework lane in parallel.",
            metadata: {
              lane: "framework",
              worktreeScope: {
                worktreeRef: "omega://worktrees/framework-review",
                branch: "omega/framework-review",
                writeScope: ["packages/core/src"],
                conflictPolicy: "warn",
                verificationCommand: "pnpm --filter @omega/core test -- delegated-work"
              }
            }
          }
        ]
      }, null, 2)}\n`, "utf8");

      await expect(runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--json"
      ])).rejects.toThrow("blocking worktree scope conflicts");
      expect(existsSync(mailboxStorePath)).toBe(false);
      expect(existsSync(delegatedWorkStorePath)).toBe(false);

      const allowed = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--allow-worktree-scope-conflicts",
        "--json"
      ]);
      expect(allowed).toMatchObject({
        dispatched: 2,
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            worktreeScopeConflictEval: expect.objectContaining({
              protocol: "omega-worktree-lease-conflict-eval/v0",
              status: "blocked",
              conflicts: 1,
              blockingConflicts: 1
            })
          })
        })
      });
      expect(allowed.deliveries).toHaveLength(2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("blocks dispatch plans that overlap active stored worktree leases", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-plan-stored-lease-conflict-cli-"));
    try {
      const planPath = path.join(tmp, "dispatch-plan-existing-lease-conflict.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const artifactStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const activeLeaseRecord = await artifactStore.save(createOmegaDelegatedWorkArtifactRecord({
        id: "cli-active-framework-lease-record",
        artifact: createOmegaWorktreeLease({
          leaseId: "cli-active-framework-lease",
          createdAt: "2026-06-01T12:40:00.000Z",
          owner: { id: "subagent:active-framework", kind: "subagent", agentId: "active-framework" },
          paths: ["packages/core/src"],
          conflictPolicy: "block"
        }),
        source: "cli-test",
        tags: ["scope-gate"]
      }));
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-plan-existing-lease-conflict",
        sessionId: "cli-dispatch-existing-lease-conflict-session",
        objective: "Dispatch scoped work while checking active stored leases.",
        from: "agent:main",
        workItems: [{
          id: "framework-single-lane",
          to: "subagent:framework-worker",
          content: "Implement one framework lane.",
          metadata: {
            lane: "framework",
            worktreeScope: {
              worktreeRef: "omega://worktrees/framework-single-lane",
              branch: "omega/framework-single-lane",
              writeScope: ["packages/core/src/delegated-work.ts"],
              conflictPolicy: "warn",
              verificationCommand: "pnpm --filter @omega/core test -- delegated-work"
            }
          }
        }]
      }, null, 2)}\n`, "utf8");

      await expect(runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--json"
      ])).rejects.toThrow("blocking worktree scope conflicts");
      expect(existsSync(mailboxStorePath)).toBe(false);
      expect(JSON.parse(await readFile(delegatedWorkStorePath, "utf8"))).toMatchObject({
        records: [expect.objectContaining({ id: activeLeaseRecord.id })]
      });

      const allowed = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--allow-worktree-scope-conflicts",
        "--json"
      ]);
      expect(allowed).toMatchObject({
        dispatched: 1,
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            worktreeScopeConflictEval: expect.objectContaining({
              protocol: "omega-worktree-lease-conflict-eval/v0",
              status: "blocked",
              activeLeases: 2,
              conflicts: 1,
              blockingConflicts: 1,
              evidenceRefs: 1
            })
          })
        })
      });
      expect(allowed.deliveries).toHaveLength(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not block dispatch after a stored worktree lease is released", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-plan-released-lease-cli-"));
    try {
      const planPath = path.join(tmp, "dispatch-plan-released-lease.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const artifactStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const activeLease = createOmegaWorktreeLease({
        leaseId: "cli-released-framework-lease",
        createdAt: "2026-06-01T12:50:00.000Z",
        owner: { id: "subagent:released-framework", kind: "subagent", agentId: "released-framework" },
        paths: ["packages/core/src"],
        conflictPolicy: "block"
      });
      const activeLeaseRecord = await artifactStore.save(createOmegaDelegatedWorkArtifactRecord({
        id: "cli-released-framework-lease-active-record",
        artifact: activeLease,
        source: "cli-test",
        tags: ["scope-gate"]
      }));
      const releaseRecord = await runDelegatedWorkCommand([
        "lease-release",
        activeLease.leaseId,
        "--store",
        delegatedWorkStorePath,
        "--released-at",
        "2026-06-01T12:55:00.000Z",
        "--reason",
        "lane merged",
        "--json"
      ]);
      expect(releaseRecord).toMatchObject({
        record: {
          kind: "worktree_lease",
          status: "released",
          artifactId: activeLease.leaseId,
          metadata: expect.objectContaining({
            previousRecordId: activeLeaseRecord.id
          })
        }
      });
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-plan-released-lease",
        sessionId: "cli-dispatch-released-lease-session",
        objective: "Dispatch scoped work after a previous lane released its lease.",
        from: "agent:main",
        workItems: [{
          id: "framework-after-release",
          to: "subagent:framework-worker",
          content: "Implement one framework lane after release.",
          metadata: {
            lane: "framework",
            worktreeScope: {
              worktreeRef: "omega://worktrees/framework-after-release",
              branch: "omega/framework-after-release",
              writeScope: ["packages/core/src/delegated-work.ts"],
              conflictPolicy: "warn"
            }
          }
        }]
      }, null, 2)}\n`, "utf8");

      const dispatched = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--json"
      ]);
      expect(dispatched).toMatchObject({
        dispatched: 1,
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            worktreeScopeConflictEval: expect.objectContaining({
              protocol: "omega-worktree-lease-conflict-eval/v0",
              status: "passed",
              activeLeases: 1,
              conflicts: 0
            })
          })
        })
      });
      expect(dispatched.deliveries).toHaveLength(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dispatches admitted worker-runtime routes into durable mailbox delivery metadata", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-plan-runtime-admission-cli-"));
    try {
      const planPath = path.join(tmp, "dispatch-admitted-runtime-plan.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const contract = createOmegaWorkerRuntimeContract({
        runtimeId: "worker-runtime:dispatch-admitted",
        createdAt: "2026-06-01T12:28:00.000Z",
        name: "Dispatch Admitted Runtime",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'result',content:'dispatch-admitted:'+input.includes('Use admitted dispatch runtime.'),evidenceRefs:['proof:dispatch-admitted-runtime'],artifactRefs:['artifact:dispatch-admitted-runtime']})+'\\n'));"
        ],
        taskDelivery: "stdin",
        capabilityRefs: ["code_edit", "shell"]
      });
      const runtimeSession = await runOmegaWorkerRuntimeSession(contract, {
        task: "Use admitted dispatch runtime.",
        sandbox: new LocalSandbox({
          mode: "local",
          root: tmp,
          inheritEnv: true
        }),
        sessionId: "worker-runtime-session:dispatch-admitted",
        evidenceRefs: ["proof:dispatch-runtime-session"]
      });
      const runtimeEval = evaluateOmegaWorkerRuntimeSession(runtimeSession, {
        evalId: "worker-runtime-eval:dispatch-admitted",
        evaluatedAt: "2026-06-01T12:28:10.000Z"
      });
      const runtimeAdmission = createOmegaWorkerRuntimeAdmission({
        admissionId: "worker-runtime-admission:dispatch-admitted",
        generatedAt: "2026-06-01T12:28:20.000Z",
        contract,
        session: runtimeSession,
        evaluation: runtimeEval,
        adapterOptions: {
          adapterId: "worker-adapter:dispatch-admitted-runtime",
          roles: ["implementer"],
          capabilityRefs: ["code_edit", "shell"]
        }
      });
      expect(runtimeAdmission.ready).toBe(true);
      await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:dispatch-admitted-runtime",
        admission: runtimeAdmission,
        source: "cli-test",
        tags: ["dispatch"]
      });
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-admitted-runtime-plan",
        sessionId: "cli-dispatch-admitted-runtime-session",
        objective: "Dispatch a worker lane through an admitted runtime.",
        from: "agent:main",
        workItems: [
          {
            id: "dispatch-admitted-runtime-task",
            to: "agent:dispatch-admitted",
            content: "Use admitted dispatch runtime.",
            evidenceRefs: ["proof:dispatch-admitted-runtime-task"]
          }
        ]
      }, null, 2)}\n`, "utf8");

      const dispatched = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker-runtime-admission-store",
        admissionStorePath,
        "--worker-runtime-admission",
        "agent:dispatch-admitted=admission:dispatch-admitted-runtime",
        "--json"
      ]);

      expect(dispatched).toMatchObject({
        planId: "cli-dispatch-admitted-runtime-plan",
        dispatched: 1,
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            workerAdapterRoutes: {
              "agent:dispatch-admitted": "worker-adapter:dispatch-admitted-runtime"
            },
            workerRuntimeAdmissions: [
              expect.objectContaining({
                workerId: "agent:dispatch-admitted",
                admissionRecordId: "admission:dispatch-admitted-runtime",
                admissionId: "worker-runtime-admission:dispatch-admitted",
                runtimeId: "worker-runtime:dispatch-admitted",
                evalId: "worker-runtime-eval:dispatch-admitted",
                status: "passed",
                adapterId: "worker-adapter:dispatch-admitted-runtime",
                adapterRecordId: "worker-adapter:dispatch-admitted-runtime"
              })
            ]
          })
        }),
        deliveries: [
          expect.objectContaining({
            message: expect.objectContaining({
              to: expect.objectContaining({ id: "agent:dispatch-admitted" }),
              metadata: expect.objectContaining({
                workerAdapterRecordId: "worker-adapter:dispatch-admitted-runtime",
                workerAdapterRouteSource: "worker_runtime_admission",
                workerAdapterId: "worker-adapter:dispatch-admitted-runtime",
                workerRuntimeAdmissionRecordId: "admission:dispatch-admitted-runtime",
                workerRuntimeAdmissionId: "worker-runtime-admission:dispatch-admitted",
                workerRuntimeId: "worker-runtime:dispatch-admitted",
                workerRuntimeEvalId: "worker-runtime-eval:dispatch-admitted",
                workerRuntimeAdmissionStatus: "passed"
              })
            }),
            metadata: expect.objectContaining({
              workerAdapterRecordId: "worker-adapter:dispatch-admitted-runtime",
              workerAdapterRouteSource: "worker_runtime_admission",
              workerRuntimeAdmissionRecordId: "admission:dispatch-admitted-runtime"
            })
          })
        ]
      });
      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:dispatch-admitted-runtime",
          metadata: expect.objectContaining({
            workerRuntimeAdmissionRecordId: "admission:dispatch-admitted-runtime",
            workerRuntimeId: "worker-runtime:dispatch-admitted"
          })
        })
      ]);

      const workerRun = await runDelegatedWorkCommand([
        "mailbox-run",
        "cli-dispatch-admitted-runtime-session",
        "--mailbox-store",
        mailboxStorePath,
        "--to",
        "agent:dispatch-admitted",
        "--adapter-store",
        adapterStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--max-deliveries",
        "1",
        "--cwd",
        tmp,
        "--json"
      ]);
      expect(workerRun).toMatchObject({
        processed: 1,
        results: [
          expect.objectContaining({
            record: expect.objectContaining({
              workItemId: "dispatch-admitted-runtime-task",
              source: "mailbox-worker-adapter",
              artifact: expect.objectContaining({
                metadata: expect.objectContaining({
                  workerAdapterId: "worker-adapter:dispatch-admitted-runtime",
                  workerRuntimeAdmissionRecordId: "admission:dispatch-admitted-runtime",
                  workerRuntimeId: "worker-runtime:dispatch-admitted"
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              status: "acknowledged"
            })
          })
        ]
      });
      expect(JSON.stringify(workerRun)).not.toContain("dispatch-admitted:true");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("auto-selects control-ready worker-runtime admissions for dispatch routes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-plan-runtime-admission-auto-cli-"));
    try {
      const planPath = path.join(tmp, "dispatch-auto-admitted-runtime-plan.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const runtimeAdmission = await createControlReadyWorkerRuntimeAdmission(tmp, {
        runtimeId: "worker-runtime:auto-dispatch-admitted",
        admissionId: "worker-runtime-admission:auto-dispatch-admitted",
        sessionId: "worker-runtime-session:auto-dispatch-admitted",
        evalId: "worker-runtime-eval:auto-dispatch-admitted",
        adapterId: "worker-adapter:auto-dispatch-admitted-runtime",
        task: "Use auto selected admitted runtime.",
        resultPrefix: "auto-dispatch"
      });
      await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:auto-dispatch-admitted-runtime",
        admission: runtimeAdmission,
        source: "cli-test",
        tags: ["auto-dispatch"]
      });
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-auto-admitted-runtime-plan",
        sessionId: "cli-dispatch-auto-admitted-runtime-session",
        objective: "Dispatch a worker lane through an auto-selected admitted runtime.",
        from: "agent:main",
        workItems: [
          {
            id: "dispatch-auto-admitted-runtime-task",
            to: "agent:auto-impl",
            content: "Use auto selected admitted runtime.",
            evidenceRefs: ["proof:dispatch-auto-admitted-runtime-task"]
          }
        ]
      }, null, 2)}\n`, "utf8");

      const dispatched = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker-runtime-admission-store",
        admissionStorePath,
        "--worker-runtime-admission-auto",
        "--worker-runtime-admission-tag",
        "auto-dispatch",
        "--json"
      ]);

      expect(dispatched).toMatchObject({
        planId: "cli-dispatch-auto-admitted-runtime-plan",
        dispatched: 1,
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            workerAdapterRoutes: {
              "agent:auto-impl": "worker-adapter:auto-dispatch-admitted-runtime"
            },
            workerRuntimeAdmissions: [
              expect.objectContaining({
                workerId: "agent:auto-impl",
                selection: "auto",
                admissionRecordId: "admission:auto-dispatch-admitted-runtime",
                admissionId: "worker-runtime-admission:auto-dispatch-admitted",
                runtimeId: "worker-runtime:auto-dispatch-admitted",
                evalId: "worker-runtime-eval:auto-dispatch-admitted",
                status: "passed",
                controlReady: true,
                controlAnswers: 1,
                adapterId: "worker-adapter:auto-dispatch-admitted-runtime",
                adapterRecordId: "worker-adapter:auto-dispatch-admitted-runtime"
              })
            ]
          })
        }),
        deliveries: [
          expect.objectContaining({
            message: expect.objectContaining({
              to: expect.objectContaining({ id: "agent:auto-impl" }),
              metadata: expect.objectContaining({
                workerAdapterRecordId: "worker-adapter:auto-dispatch-admitted-runtime",
                workerAdapterRouteSource: "worker_runtime_admission",
                workerRuntimeAdmissionSelection: "auto",
                workerRuntimeAdmissionRecordId: "admission:auto-dispatch-admitted-runtime",
                workerRuntimeAdmissionId: "worker-runtime-admission:auto-dispatch-admitted",
                workerRuntimeControlReady: true,
                workerRuntimeControlAnswers: 1
              })
            }),
            metadata: expect.objectContaining({
              workerAdapterRecordId: "worker-adapter:auto-dispatch-admitted-runtime",
              workerRuntimeAdmissionSelection: "auto",
              workerRuntimeAdmissionRecordId: "admission:auto-dispatch-admitted-runtime"
            })
          })
        ]
      });
      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:auto-dispatch-admitted-runtime",
          metadata: expect.objectContaining({
            workerId: "agent:auto-impl",
            workerRuntimeAdmissionRecordId: "admission:auto-dispatch-admitted-runtime",
            workerRuntimeAdmissionSelection: "auto",
            workerRuntimeControlReady: true,
            sourceAdmissionStore: true
          })
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs dispatch-run lanes through auto-selected worker-runtime admissions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-run-runtime-admission-auto-cli-"));
    try {
      const planPath = path.join(tmp, "dispatch-run-auto-admitted-runtime-plan.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const runtimeAdmission = await createControlReadyWorkerRuntimeAdmission(tmp, {
        runtimeId: "worker-runtime:auto-dispatch-run-admitted",
        admissionId: "worker-runtime-admission:auto-dispatch-run-admitted",
        sessionId: "worker-runtime-session:auto-dispatch-run-admitted",
        evalId: "worker-runtime-eval:auto-dispatch-run-admitted",
        adapterId: "worker-adapter:auto-dispatch-run-admitted-runtime",
        task: "Use auto selected dispatch-run admitted runtime.",
        resultPrefix: "auto-dispatch-run"
      });
      await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:auto-dispatch-run-admitted-runtime",
        admission: runtimeAdmission,
        source: "cli-test",
        tags: ["auto-dispatch-run"]
      });
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-run-auto-admitted-runtime-plan",
        sessionId: "cli-dispatch-run-auto-admitted-runtime-session",
        objective: "Run a worker lane through an auto-selected admitted runtime.",
        from: "agent:main",
        workItems: [
          {
            id: "dispatch-run-auto-admitted-runtime-task",
            to: "agent:auto-run-impl",
            content: "Use auto selected dispatch-run admitted runtime.",
            evidenceRefs: ["proof:dispatch-run-auto-admitted-runtime-task"]
          }
        ]
      }, null, 2)}\n`, "utf8");

      const run = await runDelegatedWorkCommand([
        "dispatch-run",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker-runtime-admission-store",
        admissionStorePath,
        "--worker-runtime-admission-auto",
        "--worker-runtime-admission-tag",
        "auto-dispatch-run",
        "--cwd",
        tmp,
        "--json"
      ]);

      expect(run).toMatchObject({
        planId: "cli-dispatch-run-auto-admitted-runtime-plan",
        dispatched: 1,
        acknowledged: 1,
        processed: 1,
        workerRuntimeAdmissions: [
          expect.objectContaining({
            workerId: "agent:auto-run-impl",
            selection: "auto",
            admissionRecordId: "admission:auto-dispatch-run-admitted-runtime",
            admissionId: "worker-runtime-admission:auto-dispatch-run-admitted",
            runtimeId: "worker-runtime:auto-dispatch-run-admitted",
            controlReady: true,
            controlAnswers: 1
          })
        ],
        workers: [
          expect.objectContaining({
            workerId: "agent:auto-run-impl",
            workerAdapterRecordId: "worker-adapter:auto-dispatch-run-admitted-runtime",
            exitCode: 0
          })
        ],
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            workerRuntimeAdmissions: [
              expect.objectContaining({
                selection: "auto",
                admissionRecordId: "admission:auto-dispatch-run-admitted-runtime"
              })
            ]
          })
        }),
        dispatchRunRecord: expect.objectContaining({
          kind: "dispatch_run_receipt",
          metadata: expect.objectContaining({
            workerAdapterRoutes: {
              "agent:auto-run-impl": "worker-adapter:auto-dispatch-run-admitted-runtime"
            },
            workerRuntimeAdmissions: [
              expect.objectContaining({
                workerId: "agent:auto-run-impl",
                selection: "auto",
                admissionRecordId: "admission:auto-dispatch-run-admitted-runtime"
              })
            ]
          })
        }),
        workerRecords: [
          expect.objectContaining({
            kind: "delegated_work_session",
            workItemId: "dispatch-run-auto-admitted-runtime-task",
            source: "mailbox-worker-adapter",
            artifact: expect.objectContaining({
              metadata: expect.objectContaining({
                workerAdapterId: "worker-adapter:auto-dispatch-run-admitted-runtime",
                workerRuntimeAdmissionRecordId: "admission:auto-dispatch-run-admitted-runtime",
                workerRuntimeAdmissionSelection: "auto",
                workerRuntimeControlReady: true
              })
            })
          })
        ]
      });
      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:auto-dispatch-run-admitted-runtime",
          metadata: expect.objectContaining({
            workerId: "agent:auto-run-impl",
            workerRuntimeAdmissionRecordId: "admission:auto-dispatch-run-admitted-runtime",
            workerRuntimeAdmissionSelection: "auto",
            sourceAdmissionStore: true
          })
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("optimizes admitted worker-runtime routes into reusable dispatch memory", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-admission-policy-cli-"));
    try {
      const sourcePlanPath = path.join(tmp, "dispatch-admission-policy-source.json");
      const learnedPlanPath = path.join(tmp, "dispatch-admission-policy-learned.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const memoryStorePath = path.join(tmp, "memory.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const contract = createOmegaWorkerRuntimeContract({
        runtimeId: "worker-runtime:policy-admitted",
        createdAt: "2026-06-01T12:29:00.000Z",
        name: "Policy Admitted Runtime",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'result',content:'policy-admitted:'+input.includes('Use policy admitted runtime.'),evidenceRefs:['proof:policy-admitted-runtime'],artifactRefs:['artifact:policy-admitted-runtime']})+'\\n'));"
        ],
        taskDelivery: "stdin",
        capabilityRefs: ["code_edit", "shell"]
      });
      const runtimeSession = await runOmegaWorkerRuntimeSession(contract, {
        task: "Use policy admitted runtime.",
        sandbox: new LocalSandbox({
          mode: "local",
          root: tmp,
          inheritEnv: true
        }),
        sessionId: "worker-runtime-session:policy-admitted",
        evidenceRefs: ["proof:policy-runtime-session"]
      });
      const runtimeEval = evaluateOmegaWorkerRuntimeSession(runtimeSession, {
        evalId: "worker-runtime-eval:policy-admitted",
        evaluatedAt: "2026-06-01T12:29:10.000Z"
      });
      const runtimeAdmission = createOmegaWorkerRuntimeAdmission({
        admissionId: "worker-runtime-admission:policy-admitted",
        generatedAt: "2026-06-01T12:29:20.000Z",
        contract,
        session: runtimeSession,
        evaluation: runtimeEval,
        adapterOptions: {
          adapterId: "worker-adapter:policy-admitted-runtime",
          roles: ["implementer"],
          capabilityRefs: ["code_edit", "shell"]
        }
      });
      await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:policy-admitted-runtime",
        admission: runtimeAdmission,
        source: "cli-test",
        tags: ["dispatch-policy"]
      });
      await writeFile(sourcePlanPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-admission-policy-source-plan",
        sessionId: "cli-admission-policy-source-session",
        objective: "Learn an admitted worker runtime route from a completed dispatch run.",
        from: "agent:main",
        workItems: [
          {
            id: "admission-policy-source-task",
            to: "agent:policy-admitted",
            content: "Use policy admitted runtime.",
            evidenceRefs: ["proof:admission-policy-source"]
          }
        ]
      }, null, 2)}\n`, "utf8");

      const run = await runDelegatedWorkCommand([
        "dispatch-run",
        sourcePlanPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--adapter-store",
        adapterStorePath,
        "--worker-runtime-admission-store",
        admissionStorePath,
        "--worker-runtime-admission",
        "agent:policy-admitted=admission:policy-admitted-runtime",
        "--cwd",
        tmp,
        "--json"
      ]);
      expect(run).toMatchObject({
        processed: 1,
        acknowledged: 1,
        workerRuntimeAdmissions: [
          expect.objectContaining({
            workerId: "agent:policy-admitted",
            admissionRecordId: "admission:policy-admitted-runtime",
            runtimeId: "worker-runtime:policy-admitted",
            adapterRecordId: "worker-adapter:policy-admitted-runtime"
          })
        ],
        dispatchRunRecord: expect.objectContaining({
          artifact: expect.objectContaining({
            metadata: expect.objectContaining({
              workerRuntimeAdmissions: [
                expect.objectContaining({
                  admissionRecordId: "admission:policy-admitted-runtime"
                })
              ]
            })
          })
        })
      });

      const evaluation = await runDelegatedWorkCommand([
        "dispatch-run-eval",
        run.dispatchRunRecord.id,
        "--store",
        delegatedWorkStorePath,
        "--eval-id",
        "cli-admission-policy-eval",
        "--check",
        "--json"
      ]);
      const optimization = await runDelegatedWorkCommand([
        "dispatch-run-optimize",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        evaluation.record.id,
        "--profile-id",
        "cli-admission-policy-profile",
        "--check",
        "--json"
      ]);
      expect(optimization.record.artifact.metadata.dispatchPolicy).toMatchObject({
        workerAdapterRoutes: {
          "agent:policy-admitted": "worker-adapter:policy-admitted-runtime"
        },
        workerRuntimeAdmissions: [
          expect.objectContaining({
            workerId: "agent:policy-admitted",
            admissionRecordId: "admission:policy-admitted-runtime",
            admissionId: "worker-runtime-admission:policy-admitted",
            runtimeId: "worker-runtime:policy-admitted",
            evalId: "worker-runtime-eval:policy-admitted",
            adapterRecordId: "worker-adapter:policy-admitted-runtime"
          })
        ]
      });
      const memory = await runDelegatedWorkCommand([
        "team-optimization-memory",
        optimization.record.id,
        "--store",
        delegatedWorkStorePath,
        "--memory-store",
        memoryStorePath,
        "--agent-id",
        "agent:main",
        "--json"
      ]);
      expect(memory.record.metadata.dispatchPolicy).toMatchObject({
        workerRuntimeAdmissions: [
          expect.objectContaining({
            admissionRecordId: "admission:policy-admitted-runtime",
            runtimeId: "worker-runtime:policy-admitted"
          })
        ]
      });

      await writeFile(learnedPlanPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-admission-policy-learned-plan",
        sessionId: "cli-admission-policy-learned-session",
        objective: "Reuse learned admitted runtime policy on a fresh dispatch.",
        from: "agent:main",
        workItems: [
          {
            id: "admission-policy-learned-task",
            to: "agent:policy-admitted",
            content: "Use policy admitted runtime.",
            evidenceRefs: ["proof:admission-policy-learned"]
          }
        ]
      }, null, 2)}\n`, "utf8");
      const learnedDispatch = await runDelegatedWorkCommand([
        "dispatch-plan",
        learnedPlanPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--memory-store",
        memoryStorePath,
        "--team-optimization-memory",
        "latest",
        "--json"
      ]);
      expect(learnedDispatch).toMatchObject({
        learnedDispatchPolicy: expect.objectContaining({
          source: "memory",
          sourceRecordId: memory.record.id,
          appliedWorkerAdapterRoutes: {
            "agent:policy-admitted": "worker-adapter:policy-admitted-runtime"
          },
          appliedWorkerRuntimeAdmissions: [
            expect.objectContaining({
              admissionRecordId: "admission:policy-admitted-runtime",
              runtimeId: "worker-runtime:policy-admitted"
            })
          ]
        }),
        deliveries: [
          expect.objectContaining({
            message: expect.objectContaining({
              metadata: expect.objectContaining({
                workerAdapterRecordId: "worker-adapter:policy-admitted-runtime",
                workerAdapterRouteSource: "learned_dispatch_policy",
                workerRuntimeAdmissionRecordId: "admission:policy-admitted-runtime",
                workerRuntimeAdmissionId: "worker-runtime-admission:policy-admitted",
                workerRuntimeId: "worker-runtime:policy-admitted",
                workerRuntimeEvalId: "worker-runtime-eval:policy-admitted"
              })
            })
          })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dispatches hosted mission plans and persists manager evidence over HTTP", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-dispatch-plan-cli-"));
    let server: Server | undefined;
    try {
      const planPath = path.join(tmp, "hosted-dispatch-plan.json");
      const mailboxStorePath = path.join(tmp, "hosted-agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const policyReceipt = createOmegaDelegatedWorkDispatchRunReceipt({
        receiptId: "hosted-dispatch-learned-policy-source",
        createdAt: "2026-06-01T13:10:00.000Z",
        planId: "hosted-learned-policy-plan",
        sessionId: "hosted-learned-policy-session",
        deliveryIds: ["hosted-learned-policy-delivery"],
        delegatedWorkRecordIds: ["hosted-learned-policy-worker-record"],
        dispatched: 1,
        processed: 1,
        acknowledged: 1,
        pending: 0,
        workers: [
          {
            workerId: "agent:hosted-worker",
            deliveryIds: ["hosted-learned-policy-delivery"],
            delegatedWorkRecordIds: ["hosted-learned-policy-worker-record"],
            exitCode: 0
          }
        ],
        metadata: {
          workerAdapterRoutes: {
            "agent:hosted-worker": "odwa_hosted_worker_adapter"
          }
        }
      });
      const policyEval = evaluateOmegaDelegatedWorkDispatchRunReceipt(policyReceipt, {
        evalId: "hosted-dispatch-learned-policy-eval",
        dispatchRunRecordId: "hosted-dispatch-learned-policy-run-record"
      });
      const policyProfile = createOmegaDelegatedWorkTeamOptimizationProfile({
        profileId: "hosted-dispatch-learned-policy",
        createdAt: "2026-06-01T13:11:00.000Z",
        evals: [policyEval],
        metadata: {
          dispatchPolicy: {
            source: "delegated-work-team-optimization",
            sourceDispatchRunRecordIds: ["hosted-dispatch-learned-policy-run-record"],
            workerAdapterRoutes: {
              "agent:hosted-worker": "odwa_hosted_worker_adapter"
            }
          }
        }
      });
      await delegatedWorkStore.save({
        id: "hosted-dispatch-learned-policy-record",
        artifact: policyProfile,
        source: "hosted-test",
        tags: ["team-optimization"]
      });
      await delegatedWorkStore.save(createOmegaDelegatedWorkArtifactRecord({
        id: "hosted-dispatch-active-lease-record",
        artifact: createOmegaWorktreeLease({
          leaseId: "hosted-dispatch-active-lease",
          createdAt: "2026-06-01T13:12:00.000Z",
          owner: { id: "agent:hosted-memory-worker", kind: "agent", agentId: "hosted-memory-worker" },
          paths: ["packages/core/src/memory.ts"],
          conflictPolicy: "block"
        }),
        source: "hosted-test",
        tags: ["scope-gate"]
      }));
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "hosted-dispatch-plan",
        sessionId: "hosted-dispatch-session",
        objective: "Split hosted work into worker-owned tasks.",
        from: "agent:main",
        workItems: [
          {
            id: "hosted-dispatch-core",
            to: "agent:hosted-worker",
            content: "Implement hosted dispatch evidence persistence.",
            evidenceRefs: ["proof:hosted-dispatch-core"],
            metadata: {
              worktreeScope: {
                writeScope: ["packages/cli/src/delegated-work-dispatch-command.ts"],
                conflictPolicy: "block"
              }
            }
          }
        ],
        evidenceRefs: ["roadmap:hosted-dispatch"]
      }, null, 2)}\n`, "utf8");

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-dispatch-session") {
            const session = await mailboxStore.getSession("hosted-dispatch-session");
            if (session === undefined) {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            const snapshot = await mailboxStore.snapshot("hosted-dispatch-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes") {
            const session = await mailboxStore.saveSession(await readTestJson(request) as never);
            sendTestJson(response, 201, { agentMailbox: agentMailboxSessionToJson(session) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-dispatch-session/deliveries") {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            sendTestJson(response, 201, { delivery: agentMailboxDeliveryToJson(delivery) });
            return;
          }
          if (method === "GET" && url.pathname === "/delegated-work-artifacts/hosted-dispatch-learned-policy-record") {
            const record = await delegatedWorkStore.get("hosted-dispatch-learned-policy-record");
            if (record === undefined) {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          if (method === "GET" && url.pathname === "/delegated-work-artifacts") {
            const kind = url.searchParams.get("kind") ?? undefined;
            const status = url.searchParams.get("status") ?? undefined;
            const records = await delegatedWorkStore.list({
              ...(kind !== undefined ? { kind: kind as never } : {}),
              ...(status !== undefined ? { status } : {})
            });
            sendTestJson(response, 200, {
              delegatedWorkArtifacts: records.map(omegaDelegatedWorkArtifactRecordToJson),
              count: records.length
            });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const dispatched = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--server",
        serverUrl,
        "--record-id",
        "hosted-dispatch-plan-record",
        // GATE-RW-212 round 4: this hosted profile is `needs_review`, so naming it is a
        // deliberate reuse of a policy the readiness gate would not make active memory.
        "--include-quarantined",
        "--team-optimization-profile",
        "hosted-dispatch-learned-policy-record",
        "--json"
      ]);

      expect(dispatched).toMatchObject({
        planPath,
        planId: "hosted-dispatch-plan",
        serverUrl,
        dispatched: 1,
        session: expect.objectContaining({
          id: "hosted-dispatch-session",
          participants: expect.arrayContaining([
            expect.objectContaining({ role: "main", endpoint: expect.objectContaining({ id: "agent:main" }) }),
            expect.objectContaining({ role: "worker", endpoint: expect.objectContaining({ id: "agent:hosted-worker" }) })
          ])
        }),
        deliveries: [
          expect.objectContaining({
            id: "delivery_hosted_dispatch_session_1_hosted_dispatch_core",
            metadata: expect.objectContaining({
              workerAdapterRecordId: "odwa_hosted_worker_adapter",
              workerAdapterRouteSource: "learned_dispatch_policy"
            }),
            message: expect.objectContaining({
              taskId: "hosted-dispatch-core",
              metadata: expect.objectContaining({
                workerAdapterRecordId: "odwa_hosted_worker_adapter",
                workerAdapterRouteSource: "learned_dispatch_policy"
              })
            })
          })
        ],
        dispatchPlanRecord: expect.objectContaining({
          id: "hosted-dispatch-plan-record",
          kind: "dispatch_plan",
          artifactId: "hosted-dispatch-plan",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-dispatch-plan/v0",
            evidenceRefs: ["roadmap:hosted-dispatch"]
          }),
          metadata: expect.objectContaining({
            learnedDispatchPolicy: expect.objectContaining({
              source: "profile",
              sourceRecordId: "hosted-dispatch-learned-policy-record",
              appliedWorkerAdapterRoutes: {
                "agent:hosted-worker": "odwa_hosted_worker_adapter"
              }
            }),
            workerAdapterRoutes: {
              "agent:hosted-worker": "odwa_hosted_worker_adapter"
            },
            worktreeScopeConflictEval: expect.objectContaining({
              protocol: "omega-worktree-lease-conflict-eval/v0",
              status: "passed",
              activeLeases: 2,
              conflicts: 0,
              evidenceRefs: 3
            })
          })
        })
      });
      const hostedDispatchRecordRef = "omega://delegated-work-artifact-records/hosted-dispatch-plan-record";
      expect(dispatched.session).toMatchObject({
        evidenceRefs: expect.arrayContaining([hostedDispatchRecordRef]),
        metadata: expect.objectContaining({
          dispatchPlanRecordId: "hosted-dispatch-plan-record",
          dispatchPlanRecordRef: hostedDispatchRecordRef
        })
      });
      expect(dispatched.deliveries[0]).toMatchObject({
        evidenceRefs: expect.arrayContaining([hostedDispatchRecordRef]),
        metadata: expect.objectContaining({
          dispatchPlanRecordId: "hosted-dispatch-plan-record",
          dispatchPlanRecordRef: hostedDispatchRecordRef
        }),
        message: expect.objectContaining({
          metadata: expect.objectContaining({
            dispatchPlanRecordId: "hosted-dispatch-plan-record",
            dispatchPlanRecordRef: hostedDispatchRecordRef
          })
        })
      });

      await expect(delegatedWorkStore.list({ kind: "dispatch_plan" })).resolves.toEqual([
        expect.objectContaining({
          id: "hosted-dispatch-plan-record",
          planId: "hosted-dispatch-plan",
          sessionId: "hosted-dispatch-session"
        })
      ]);
    } finally {
      server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("resolves hosted worker-runtime admission routes into dispatch delivery metadata", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-runtime-admission-dispatch-cli-"));
    let server: Server | undefined;
    try {
      const planPath = path.join(tmp, "hosted-runtime-admission-plan.json");
      const mailboxStorePath = path.join(tmp, "hosted-runtime-admission-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-runtime-admission-delegated-work.json");
      const admissionStorePath = path.join(tmp, "hosted-runtime-admissions.json");
      const adapterStorePath = path.join(tmp, "hosted-runtime-admission-adapters.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const contract = createOmegaWorkerRuntimeContract({
        runtimeId: "worker-runtime:hosted-dispatch-admitted",
        createdAt: "2026-06-01T13:14:00.000Z",
        name: "Hosted Dispatch Admitted Runtime",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'result',content:'hosted-dispatch-admitted:'+input.includes('Use the hosted admitted runtime.'),evidenceRefs:['proof:hosted-dispatch-admitted-runtime'],artifactRefs:['artifact:hosted-dispatch-admitted-runtime']})+'\\n'));"
        ],
        taskDelivery: "stdin",
        capabilityRefs: ["code_edit", "shell"]
      });
      const runtimeSession = await runOmegaWorkerRuntimeSession(contract, {
        task: "Use the hosted admitted runtime.",
        sandbox: new LocalSandbox({
          mode: "local",
          root: tmp,
          inheritEnv: true
        }),
        sessionId: "worker-runtime-session:hosted-dispatch-admitted",
        evidenceRefs: ["proof:hosted-dispatch-runtime-session"]
      });
      const runtimeEval = evaluateOmegaWorkerRuntimeSession(runtimeSession, {
        evalId: "worker-runtime-eval:hosted-dispatch-admitted",
        evaluatedAt: "2026-06-01T13:14:10.000Z"
      });
      const runtimeAdmission = createOmegaWorkerRuntimeAdmission({
        admissionId: "worker-runtime-admission:hosted-dispatch-admitted",
        generatedAt: "2026-06-01T13:14:20.000Z",
        contract,
        session: runtimeSession,
        evaluation: runtimeEval,
        adapterOptions: {
          adapterId: "worker-adapter:hosted-dispatch-admitted-runtime",
          roles: ["implementer"],
          capabilityRefs: ["code_edit", "shell"]
        }
      });
      const admissionRecord = await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:hosted-dispatch-admitted-runtime",
        admission: runtimeAdmission,
        source: "hosted-cli-test",
        tags: ["hosted-dispatch"]
      });
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "hosted-runtime-admission-plan",
        sessionId: "hosted-runtime-admission-session",
        objective: "Dispatch hosted work through a server-side admitted runtime.",
        from: "agent:main",
        workItems: [
          {
            id: "hosted-runtime-admission-task",
            to: "agent:hosted-admitted",
            content: "Use the hosted admitted runtime.",
            evidenceRefs: ["proof:hosted-runtime-admission-task"]
          }
        ]
      }, null, 2)}\n`, "utf8");
      let admissionRecordRequested = false;

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/worker-runtime-admissions/admission%3Ahosted-dispatch-admitted-runtime") {
            admissionRecordRequested = true;
            sendTestJson(response, 200, { record: omegaWorkerRuntimeAdmissionRecordToJson(admissionRecord) });
            return;
          }
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-runtime-admission-session") {
            const session = await mailboxStore.getSession("hosted-runtime-admission-session");
            if (session === undefined) {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            const snapshot = await mailboxStore.snapshot("hosted-runtime-admission-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes") {
            const session = await mailboxStore.saveSession(await readTestJson(request) as never);
            sendTestJson(response, 201, { agentMailbox: agentMailboxSessionToJson(session) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-runtime-admission-session/deliveries") {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            sendTestJson(response, 201, { delivery: agentMailboxDeliveryToJson(delivery) });
            return;
          }
          if (method === "GET" && url.pathname === "/delegated-work-artifacts") {
            sendTestJson(response, 200, { delegatedWorkArtifacts: [], count: 0 });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const dispatched = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--server",
        serverUrl,
        "--adapter-store",
        adapterStorePath,
        "--record-id",
        "hosted-runtime-admission-plan-record",
        "--worker-runtime-admission",
        "agent:hosted-admitted=admission:hosted-dispatch-admitted-runtime",
        "--json"
      ]);

      expect(admissionRecordRequested).toBe(true);
      expect(dispatched).toMatchObject({
        planId: "hosted-runtime-admission-plan",
        dispatched: 1,
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            workerAdapterRoutes: {
              "agent:hosted-admitted": "worker-adapter:hosted-dispatch-admitted-runtime"
            },
            workerRuntimeAdmissions: [
              expect.objectContaining({
                workerId: "agent:hosted-admitted",
                admissionRecordId: "admission:hosted-dispatch-admitted-runtime",
                admissionId: "worker-runtime-admission:hosted-dispatch-admitted",
                runtimeId: "worker-runtime:hosted-dispatch-admitted",
                evalId: "worker-runtime-eval:hosted-dispatch-admitted",
                status: "passed",
                adapterId: "worker-adapter:hosted-dispatch-admitted-runtime",
                adapterRecordId: "worker-adapter:hosted-dispatch-admitted-runtime"
              })
            ]
          })
        }),
        deliveries: [
          expect.objectContaining({
            message: expect.objectContaining({
              metadata: expect.objectContaining({
                workerAdapterRecordId: "worker-adapter:hosted-dispatch-admitted-runtime",
                workerAdapterRouteSource: "worker_runtime_admission",
                workerRuntimeAdmissionRecordId: "admission:hosted-dispatch-admitted-runtime",
                workerRuntimeAdmissionSource: "server",
                workerRuntimeAdmissionServerUrl: serverUrl
              })
            })
          })
        ]
      });
      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:hosted-dispatch-admitted-runtime",
          metadata: expect.objectContaining({
            workerRuntimeAdmissionRecordId: "admission:hosted-dispatch-admitted-runtime",
            workerRuntimeAdmissionSource: "server",
            workerRuntimeAdmissionServerUrl: serverUrl,
            sourceAdmissionServer: true
          })
        })
      ]);
    } finally {
      server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("auto-selects hosted worker-runtime admissions for dispatch routes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-dispatch-runtime-admission-auto-cli-"));
    let server: Server | undefined;
    try {
      const planPath = path.join(tmp, "hosted-runtime-admission-auto-plan.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const runtimeAdmission = await createControlReadyWorkerRuntimeAdmission(tmp, {
        runtimeId: "worker-runtime:hosted-auto-dispatch-admitted",
        admissionId: "worker-runtime-admission:hosted-auto-dispatch-admitted",
        sessionId: "worker-runtime-session:hosted-auto-dispatch-admitted",
        evalId: "worker-runtime-eval:hosted-auto-dispatch-admitted",
        adapterId: "worker-adapter:hosted-auto-dispatch-admitted-runtime",
        task: "Use hosted auto selected admitted runtime.",
        resultPrefix: "hosted-auto-dispatch"
      });
      const admissionRecord = await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:hosted-auto-dispatch-admitted-runtime",
        admission: runtimeAdmission,
        source: "hosted-cli-test",
        tags: ["hosted-auto-dispatch"]
      });
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "hosted-runtime-admission-auto-plan",
        sessionId: "hosted-runtime-admission-auto-session",
        objective: "Dispatch hosted work through an auto-selected server-side admitted runtime.",
        from: "agent:main",
        workItems: [
          {
            id: "hosted-runtime-admission-auto-task",
            to: "agent:hosted-auto-impl",
            content: "Use hosted auto selected admitted runtime.",
            evidenceRefs: ["proof:hosted-runtime-admission-auto-task"]
          }
        ]
      }, null, 2)}\n`, "utf8");
      let listQuery: URLSearchParams | undefined;

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/worker-runtime-admissions") {
            listQuery = new URLSearchParams(url.searchParams);
            sendTestJson(response, 200, {
              count: 1,
              records: [omegaWorkerRuntimeAdmissionRecordToJson(admissionRecord)]
            });
            return;
          }
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-runtime-admission-auto-session") {
            const session = await mailboxStore.getSession("hosted-runtime-admission-auto-session");
            if (session === undefined) {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            const snapshot = await mailboxStore.snapshot("hosted-runtime-admission-auto-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes") {
            const session = await mailboxStore.saveSession(await readTestJson(request) as never);
            sendTestJson(response, 201, { agentMailbox: agentMailboxSessionToJson(session) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-runtime-admission-auto-session/deliveries") {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            sendTestJson(response, 201, { delivery: agentMailboxDeliveryToJson(delivery) });
            return;
          }
          if (method === "GET" && url.pathname === "/delegated-work-artifacts") {
            sendTestJson(response, 200, { delegatedWorkArtifacts: [], count: 0 });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const dispatched = await runDelegatedWorkCommand([
        "dispatch-plan",
        planPath,
        "--server",
        serverUrl,
        "--adapter-store",
        adapterStorePath,
        "--record-id",
        "hosted-runtime-admission-auto-plan-record",
        "--worker-runtime-admission-auto",
        "--worker-runtime-admission-tag",
        "hosted-auto-dispatch",
        "--json"
      ]);

      expect(listQuery?.get("full")).toBe("true");
      expect(listQuery?.get("ready")).toBe("true");
      expect(listQuery?.get("controlReady")).toBe("true");
      expect(listQuery?.get("minControlAnswers")).toBe("1");
      expect(listQuery?.get("role")).toBe("implementer");
      expect(listQuery?.get("capability")).toBe("code_edit");
      expect(listQuery?.get("tag")).toBe("hosted-auto-dispatch");
      expect(dispatched).toMatchObject({
        planId: "hosted-runtime-admission-auto-plan",
        dispatched: 1,
        dispatchPlanRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            workerAdapterRoutes: {
              "agent:hosted-auto-impl": "worker-adapter:hosted-auto-dispatch-admitted-runtime"
            },
            workerRuntimeAdmissions: [
              expect.objectContaining({
                workerId: "agent:hosted-auto-impl",
                selection: "auto",
                admissionRecordId: "admission:hosted-auto-dispatch-admitted-runtime",
                controlReady: true,
                controlAnswers: 1
              })
            ]
          })
        }),
        deliveries: [
          expect.objectContaining({
            message: expect.objectContaining({
              metadata: expect.objectContaining({
                workerAdapterRecordId: "worker-adapter:hosted-auto-dispatch-admitted-runtime",
                workerRuntimeAdmissionSelection: "auto",
                workerRuntimeAdmissionRecordId: "admission:hosted-auto-dispatch-admitted-runtime",
                workerRuntimeAdmissionSource: "server",
                workerRuntimeAdmissionServerUrl: serverUrl
              })
            })
          })
        ]
      });
    } finally {
      server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

	  it("runs a local dispatch plan end-to-end across worker mailboxes", async () => {
	    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-run-cli-"));
	    try {
	      const planPath = path.join(tmp, "dispatch-run-plan.json");
	      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
	      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
	      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
	      const memoryStorePath = path.join(tmp, "memory.json");
	      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-run-plan",
        sessionId: "cli-dispatch-run-session",
        objective: "Run a local manager-to-worker dispatch loop.",
        from: "agent:main",
        workItems: [
          {
            id: "dispatch-run-core",
            to: "agent:worker-core",
            content: "Implement dispatch-run core proof.",
            evidenceRefs: ["proof:dispatch-run-core"]
          },
          {
            id: "dispatch-run-review",
            to: "agent:worker-review",
            content: "Review dispatch-run core proof.",
            evidenceRefs: ["proof:dispatch-run-review"]
          }
        ],
        evidenceRefs: ["roadmap:dispatch-run"]
      }, null, 2)}\n`, "utf8");

      const run = await runDelegatedWorkCommand([
        "dispatch-run",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('private dispatch-run worker transcript')",
        "--cwd",
        tmp,
        "--json"
      ]);

      expect(run).toMatchObject({
        planPath,
        planId: "cli-dispatch-run-plan",
        sessionId: "cli-dispatch-run-session",
        dispatched: 2,
        pending: 0,
        acknowledged: 2,
        processed: 2,
        dispatchPlanRecord: expect.objectContaining({
          kind: "dispatch_plan",
          artifactId: "cli-dispatch-run-plan"
        }),
        dispatchRunRecord: expect.objectContaining({
          kind: "dispatch_run_receipt",
          status: "succeeded",
          planId: "cli-dispatch-run-plan",
          sessionId: "cli-dispatch-run-session",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-dispatch-run/v0",
            dispatched: 2,
            processed: 2,
            acknowledged: 2,
            pending: 0,
            evidenceRefs: expect.arrayContaining([
              expect.stringMatching(/^omega:\/\/delegated-work-artifact-records\//)
            ])
          })
        }),
        workers: expect.arrayContaining([
          expect.objectContaining({ workerId: "agent:worker-core", deliveryCount: 1, exitCode: 0 }),
          expect.objectContaining({ workerId: "agent:worker-review", deliveryCount: 1, exitCode: 0 })
        ]),
        workerRecords: expect.arrayContaining([
          expect.objectContaining({
            kind: "delegated_work_session",
            workItemId: "dispatch-run-core",
            artifact: expect.objectContaining({
              evidenceRefs: expect.arrayContaining([
                "proof:dispatch-run-core",
                expect.stringMatching(/^omega:\/\/delegated-work-artifact-records\//),
                "omega://agent-mailbox-deliveries/delivery_cli_dispatch_run_session_1_dispatch_run_core"
              ])
            })
          }),
          expect.objectContaining({
            kind: "delegated_work_session",
            workItemId: "dispatch-run-review",
            artifact: expect.objectContaining({
              evidenceRefs: expect.arrayContaining([
                "proof:dispatch-run-review",
                expect.stringMatching(/^omega:\/\/delegated-work-artifact-records\//),
                "omega://agent-mailbox-deliveries/delivery_cli_dispatch_run_session_2_dispatch_run_review"
              ])
            })
          })
        ])
      });
      expect(JSON.stringify(run)).not.toContain("private dispatch-run worker transcript");

      const evalOutPath = path.join(tmp, ".omega", "dispatch-run.eval.json");
      const evaluation = await runDelegatedWorkCommand([
        "dispatch-run-eval",
        run.dispatchRunRecord.id,
        "--store",
        delegatedWorkStorePath,
        "--eval-id",
        "cli-dispatch-run-eval",
        "--minimum-score",
        "1",
        "--out",
        evalOutPath,
        "--check",
        "--json"
      ]);

      expect(evaluation.out).toBe(evalOutPath);
      expect(evaluation.evaluation).toMatchObject({
        protocol: "omega-delegated-work-dispatch-run-eval/v0",
        evalId: "cli-dispatch-run-eval"
      });
      expect(evaluation.record).toMatchObject({
        kind: "dispatch_run_eval",
        status: "passed",
        artifactId: "cli-dispatch-run-eval",
        planId: "cli-dispatch-run-plan",
        sessionId: "cli-dispatch-run-session",
        tags: expect.arrayContaining(["dispatch-run-eval", "manager-dispatch"]),
        artifact: expect.objectContaining({
          protocol: "omega-delegated-work-dispatch-run-eval/v0",
          receiptId: run.dispatchRunRecord.artifact.receiptId,
          dispatchRunRecordId: run.dispatchRunRecord.id,
          score: 1,
          metrics: expect.objectContaining({
            dispatched: 2,
            processed: 2,
            acknowledged: 2,
            pending: 0,
            failed: 0,
            completionRate: 1,
            acknowledgementRate: 1,
            evidenceCoverageRate: 1
          }),
          findings: []
        })
      });
      expect(JSON.parse(await readFile(evalOutPath, "utf8"))).toMatchObject({
        protocol: "omega-delegated-work-dispatch-run-eval/v0",
        evalId: "cli-dispatch-run-eval",
        status: "passed",
        dispatchRunRecordId: run.dispatchRunRecord.id
      });
      const listedEvals = await runDelegatedWorkCommand([
        "list",
        "--store",
        delegatedWorkStorePath,
        "--kind",
        "dispatch-run-eval",
        "--json"
      ]);
      expect(listedEvals.records).toEqual([
        expect.objectContaining({
          id: evaluation.record.id,
          kind: "dispatch_run_eval",
          artifactId: "cli-dispatch-run-eval"
        })
      ]);

      const optimization = await runDelegatedWorkCommand([
        "dispatch-run-optimize",
        "--store",
        delegatedWorkStorePath,
        "--eval-record-id",
        evaluation.record.id,
        "--profile-id",
        "cli-dispatch-run-team-optimization",
        "--check",
        "--json"
      ]);

	      expect(optimization.record).toMatchObject({
	        kind: "team_optimization_profile",
	        status: "ready",
        artifactId: "cli-dispatch-run-team-optimization",
        planId: "cli-dispatch-run-plan",
        sessionId: "cli-dispatch-run-session",
        tags: expect.arrayContaining(["dispatch-run-optimize", "team-optimization", "manager-dispatch"]),
        artifact: expect.objectContaining({
          protocol: "omega-delegated-work-team-optimization/v0",
          runs: 1,
          passed: 1,
          averageScore: 1,
          averageCompletionRate: 1,
          averageAcknowledgementRate: 1,
          averageEvidenceCoverageRate: 1,
          recommendations: expect.arrayContaining([
            expect.objectContaining({
              id: "promote_dispatch_policy_candidate",
              focus: "promotion"
            })
	          ])
	        })
	      });

	      const memory = await runDelegatedWorkCommand([
	        "team-optimization-memory",
	        optimization.record.id,
	        "--store",
	        delegatedWorkStorePath,
	        "--memory-store",
	        memoryStorePath,
	        "--agent-id",
	        "agent:main",
	        "--tag",
	        "cli-memory",
	        "--metadata-json",
	        "{\"sourceEval\":\"cli-dispatch-run\"}",
	        "--json"
	      ]);
	      const memoryAgain = await runDelegatedWorkCommand([
	        "team-optimization-memory",
	        optimization.record.id,
	        "--store",
	        delegatedWorkStorePath,
	        "--memory-store",
	        memoryStorePath,
	        "--agent-id",
	        "agent:main",
	        "--tag",
	        "cli-memory",
	        "--metadata-json",
	        "{\"sourceEval\":\"cli-dispatch-run\"}",
	        "--json"
	      ]);

	      expect(memory).toMatchObject({
	        storePath: delegatedWorkStorePath,
	        memoryStorePath,
	        created: true,
	        profileRecord: { id: optimization.record.id, kind: "team_optimization_profile" },
	        record: {
	          kind: "procedural",
	          scope: "agent",
	          agentId: "agent:main",
	          tags: expect.arrayContaining(["delegated-work", "team-optimization", "cli-memory"]),
	          metadata: expect.objectContaining({
	            source: "delegated-work-team-optimization",
	            profileId: "cli-dispatch-run-team-optimization",
	            sourceEval: "cli-dispatch-run"
	          })
	        }
	      });
	      expect(memoryAgain).toMatchObject({
	        created: false,
	        record: { id: memory.record.id }
	      });
	    } finally {
	      await rm(tmp, { recursive: true, force: true });
	    }
	  });

  it("includes captured worker patch stats in local dispatch-run evals", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-run-eval-patches-cli-"));
    try {
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const store = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const patchCapture = createOmegaWorkerPatchCapture({
        captureId: "cli-dispatch-eval-patch",
        createdAt: "2026-06-01T13:10:00.000Z",
        planId: "cli-dispatch-eval-plan",
        sessionId: "cli-dispatch-eval-session",
        files: [{ path: "src/agent.ts", changeKind: "modified", insertions: 11, deletions: 3 }],
        evidenceRefs: ["proof:cli-dispatch-eval-patch"]
      });
      const patchRecord = await store.save({
        id: "cli-dispatch-eval-patch-record",
        artifact: patchCapture,
        source: "unit"
      });
      const workerSession = createDelegatedWorkSession({
        sessionId: "cli-dispatch-eval-worker-session",
        createdAt: "2026-06-01T13:09:00.000Z",
        updatedAt: "2026-06-01T13:11:00.000Z",
        status: "succeeded",
        objective: "Produce patch stats for dispatch-run eval.",
        planId: "cli-dispatch-eval-plan",
        workItemId: "cli-dispatch-eval-item",
        worker: createAgentEndpoint({ id: "agent:cli-worker", kind: "agent", agentId: "cli-worker" }),
        integrator: createAgentEndpoint({ id: "agent:cli-integrator", kind: "agent", agentId: "cli-integrator" }),
        patchRefs: [`omega://delegated-work-artifact-records/${patchRecord.id}`],
        evidenceRefs: ["proof:cli-dispatch-eval-patch"]
      });
      await store.save({
        id: "cli-dispatch-eval-worker-record",
        artifact: workerSession,
        source: "unit"
      });
      const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
        receiptId: "cli-dispatch-eval-run",
        createdAt: "2026-06-01T13:12:00.000Z",
        planId: "cli-dispatch-eval-plan",
        sessionId: "cli-dispatch-eval-session",
        dispatchPlanRecordId: "cli-dispatch-eval-plan-record",
        dispatchPlanRecordRef: "omega://delegated-work-artifact-records/cli-dispatch-eval-plan-record",
        deliveryIds: ["cli-dispatch-eval-delivery"],
        delegatedWorkRecordIds: ["cli-dispatch-eval-worker-record"],
        dispatched: 1,
        processed: 1,
        acknowledged: 1,
        workers: [{
          workerId: "agent:cli-worker",
          deliveryIds: ["cli-dispatch-eval-delivery"],
          delegatedWorkRecordIds: ["cli-dispatch-eval-worker-record"],
          evidenceRefs: ["proof:cli-dispatch-eval-patch"],
          exitCode: 0
        }]
      });
      await store.save({
        id: "cli-dispatch-eval-run-record",
        artifact: receipt,
        source: "unit"
      });

      const evaluation = await runDelegatedWorkCommand([
        "dispatch-run-eval",
        "cli-dispatch-eval-run-record",
        "--store",
        delegatedWorkStorePath,
        "--eval-id",
        "cli-dispatch-eval-with-patches",
        "--json"
      ]);

      expect(evaluation.record).toMatchObject({
        kind: "dispatch_run_eval",
        status: "passed",
        artifact: expect.objectContaining({
          metrics: expect.objectContaining({
            patchCaptures: 1,
            patchFilesChanged: 1,
            patchInsertions: 11,
            patchDeletions: 3,
            patchCaptureRate: 1
          }),
          evidenceRefs: expect.arrayContaining([
            "omega://worker-patch-captures/cli-dispatch-eval-patch",
            "proof:cli-dispatch-eval-patch"
          ])
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs dispatch-run lanes through the native no-UI code-worker", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-native-code-worker-dispatch-"));
    const provider = await startDeterministicCodeWorkerProvider();
    try {
      const planPath = path.join(tmp, "native-code-worker-dispatch-plan.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-native-code-worker-dispatch-plan",
        sessionId: "cli-native-code-worker-dispatch-session",
        objective: "Run implementation and review lanes through the native no-UI code-worker.",
        from: "agent:main",
        workItems: [
          {
            id: "native-code-worker-impl",
            to: "agent:native-code-worker-impl",
            content: "Implement the native code-worker dispatch proof.",
            evidenceRefs: ["proof:native-code-worker-impl"]
          },
          {
            id: "native-code-worker-review",
            to: "agent:native-code-worker-review",
            content: "Review the native code-worker dispatch proof.",
            evidenceRefs: ["proof:native-code-worker-review"]
          }
        ],
        evidenceRefs: ["roadmap:native-code-worker-dispatch"]
      }, null, 2)}\n`, "utf8");

      const run = await runDelegatedWorkCommand([
        "dispatch-run",
        planPath,
        "--native-code-worker",
        "--base-url",
        provider.baseUrl,
        "--model",
        "deterministic-native-worker",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--interactive-session-store",
        delegatedWorkStorePath,
        "--include-mailbox-context",
        "--json"
      ]);

      expect(run).toMatchObject({
        planId: "cli-native-code-worker-dispatch-plan",
        sessionId: "cli-native-code-worker-dispatch-session",
        dispatched: 2,
        acknowledged: 2,
        pending: 0,
        processed: 2,
        workerExecutor: "native_code_worker",
        workers: expect.arrayContaining([
          expect.objectContaining({
            workerId: "agent:native-code-worker-impl",
            deliveryCount: 1,
            executor: "native_code_worker",
            exitCode: 0
          }),
          expect.objectContaining({
            workerId: "agent:native-code-worker-review",
            deliveryCount: 1,
            executor: "native_code_worker",
            exitCode: 0
          })
        ]),
        dispatchRunRecord: expect.objectContaining({
          kind: "dispatch_run_receipt",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-dispatch-run/v0",
            dispatched: 2,
            processed: 2,
            acknowledged: 2,
            pending: 0,
            metadata: expect.objectContaining({
              workerExecutor: "native_code_worker"
            })
          })
        }),
        mailboxSummary: expect.objectContaining({
          deliveryCount: 2,
          acknowledgedCount: 2
        }),
        mailboxTranscriptSummary: expect.objectContaining({
          deliveryCount: 6,
          acknowledgedCount: 6
        }),
        workerRecords: expect.arrayContaining([
          expect.objectContaining({
            source: "omega-cli:code-worker-chat",
            workItemId: "native-code-worker-impl",
            tags: expect.arrayContaining(["code-worker", "no-ui-prototype"]),
            artifact: expect.objectContaining({
              worker: expect.objectContaining({ id: "agent:native-code-worker-impl" }),
              runtime: expect.objectContaining({ kind: "code_worker" }),
              evidenceRefs: expect.arrayContaining([
                "proof:native-code-worker-impl"
              ])
            })
          }),
          expect.objectContaining({
            source: "omega-cli:code-worker-chat",
            workItemId: "native-code-worker-review",
            tags: expect.arrayContaining(["code-worker", "no-ui-prototype"]),
            artifact: expect.objectContaining({
              worker: expect.objectContaining({ id: "agent:native-code-worker-review" }),
              runtime: expect.objectContaining({ kind: "code_worker" }),
              evidenceRefs: expect.arrayContaining([
                "proof:native-code-worker-review"
              ])
            })
          })
        ])
      });

      const interactiveSessions = await new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath).list({
        kind: "interactive_worker_session"
      });
      expect(interactiveSessions).toHaveLength(2);
      expect(interactiveSessions.map((record) => record.sessionId)).toEqual([
        "cli-native-code-worker-dispatch-session",
        "cli-native-code-worker-dispatch-session"
      ]);

      const evaluation = await runDelegatedWorkCommand([
        "dispatch-run-eval",
        run.dispatchRunRecord.id,
        "--store",
        delegatedWorkStorePath,
        "--minimum-score",
        "1",
        "--check",
        "--json"
      ]);
      expect(evaluation.record).toMatchObject({
        status: "passed",
        artifact: expect.objectContaining({
          score: 1,
          metrics: expect.objectContaining({
            dispatched: 2,
            processed: 2,
            acknowledged: 2,
            pending: 0,
            evidenceCoverageRate: 1
          })
        })
      });
      expect(provider.skepticCalls()).toBe(2);
    } finally {
      await closeTestServer(provider.server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs local dispatch worker lanes with bounded parallelism", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-dispatch-run-parallel-cli-"));
    try {
      const planPath = path.join(tmp, "dispatch-run-parallel-plan.json");
      const timelinePath = path.join(tmp, "parallel-timeline.log");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      await writeFile(planPath, `${JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "cli-dispatch-run-parallel-plan",
        sessionId: "cli-dispatch-run-parallel-session",
        objective: "Run independent worker lanes concurrently.",
        from: "agent:main",
        workItems: [
          {
            id: "parallel-core",
            to: "agent:parallel-core",
            content: "Implement the parallel core lane.",
            evidenceRefs: ["proof:parallel-core"]
          },
          {
            id: "parallel-review",
            to: "agent:parallel-review",
            content: "Review the parallel core lane.",
            evidenceRefs: ["proof:parallel-review"]
          }
        ]
      }, null, 2)}\n`, "utf8");

      const run = await runDelegatedWorkCommand([
        "dispatch-run",
        planPath,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedWorkStorePath,
        "--subagent-session-store",
        subagentStorePath,
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "const fs=require('fs'); const timeline=process.env.OMEGA_PARALLEL_TIMELINE; const start=Date.now(); fs.appendFileSync(timeline, 'start ' + process.pid + ' ' + start + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350); const end=Date.now(); fs.appendFileSync(timeline, 'end ' + process.pid + ' ' + end + '\\n'); process.stdout.write('private parallel dispatch worker transcript');",
        "--env",
        `OMEGA_PARALLEL_TIMELINE=${timelinePath}`,
        "--cwd",
        tmp,
        "--parallel",
        "--concurrency",
        "2",
        "--json"
      ]);

      expect(run).toMatchObject({
        planId: "cli-dispatch-run-parallel-plan",
        dispatched: 2,
        pending: 0,
        acknowledged: 2,
        processed: 2,
        workerExecutionMode: "parallel",
        workerConcurrency: 2,
        dispatchRunRecord: expect.objectContaining({
          kind: "dispatch_run_receipt",
          metadata: expect.objectContaining({
            workerExecutionMode: "parallel",
            workerConcurrency: 2
          }),
          artifact: expect.objectContaining({
            metadata: expect.objectContaining({
              workerExecutionMode: "parallel",
              workerConcurrency: 2
            })
          })
        }),
        workers: expect.arrayContaining([
          expect.objectContaining({ workerId: "agent:parallel-core", deliveryCount: 1, exitCode: 0 }),
          expect.objectContaining({ workerId: "agent:parallel-review", deliveryCount: 1, exitCode: 0 })
        ])
      });
      expect(JSON.stringify(run)).not.toContain("private parallel dispatch worker transcript");

      const timeline = (await readFile(timelinePath, "utf8")).trim().split("\n");
      const starts = timeline
        .filter((line) => line.startsWith("start "))
        .map((line) => Number(line.split(" ")[2]));
      const ends = timeline
        .filter((line) => line.startsWith("end "))
        .map((line) => Number(line.split(" ")[2]));
      expect(starts).toHaveLength(2);
      expect(ends).toHaveLength(2);
      expect(Math.max(...starts)).toBeLessThan(Math.min(...ends));
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

	  it("scores and optimizes hosted dispatch-run records over HTTP", async () => {
	    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-dispatch-run-eval-cli-"));
	    let server: Server | undefined;
	    try {
	      const delegatedWorkStorePath = path.join(tmp, "hosted-dispatch-run-eval-delegated-work.json");
	      const memoryStorePath = path.join(tmp, "hosted-dispatch-run-eval-memory.json");
	      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
	      const memoryStore = new FileMemoryStore(memoryStorePath);
      const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
        receiptId: "remote-cli-dispatch-run-receipt",
        createdAt: "2026-06-01T14:20:00.000Z",
        planId: "remote-cli-dispatch-plan",
        sessionId: "remote-cli-dispatch-session",
        dispatchPlanRecordId: "remote-cli-dispatch-plan-record",
        dispatchPlanRecordRef: "omega://delegated-work-artifact-records/remote-cli-dispatch-plan-record",
        deliveryIds: ["remote-cli-dispatch-delivery"],
        delegatedWorkRecordIds: ["remote-cli-worker-record"],
        dispatched: 1,
        processed: 1,
        acknowledged: 1,
        pending: 0,
        workers: [{
          workerId: "agent:remote-cli-worker",
          deliveryIds: ["remote-cli-dispatch-delivery"],
          delegatedWorkRecordIds: ["remote-cli-worker-record"],
          exitCode: 0
        }]
      });
      await delegatedWorkStore.save({
        id: "remote-cli-dispatch-run-record",
        artifact: receipt,
        source: "server-test",
        tags: ["dispatch-run", "hosted"]
      });

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          const evalMatch = url.pathname.match(/^\/delegated-work-artifacts\/([^/]+)\/dispatch-run-eval$/);
          if (method === "POST" && evalMatch) {
            const recordId = decodeURIComponent(evalMatch[1]!);
            const body = await readTestJson(request);
            const dispatchRunRecord = await delegatedWorkStore.get(recordId);
            if (dispatchRunRecord === undefined || dispatchRunRecord.kind !== "dispatch_run_receipt") {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(dispatchRunRecord.artifact as never, {
              ...(typeof body.evalId === "string" ? { evalId: body.evalId } : {}),
              ...(typeof body.evaluatedAt === "string" ? { evaluatedAt: body.evaluatedAt } : {}),
              dispatchRunRecordId: dispatchRunRecord.id,
              dispatchRunRecordRef: `omega://delegated-work-artifact-records/${dispatchRunRecord.id}`,
              ...(typeof body.minimumScore === "number" ? { minimumScore: body.minimumScore } : {})
            });
            const evalRecord = await delegatedWorkStore.save({
              ...(typeof body.evalRecordId === "string" ? { id: body.evalRecordId } : {}),
              artifact: evaluation,
              source: typeof body.source === "string" ? body.source : "dispatch-run-eval",
              tags: Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : ["dispatch-run-eval"]
            });
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(evalRecord) });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-team-optimizations") {
            const body = await readTestJson(request);
            const evalRecordIds = Array.isArray(body.evalRecordIds)
              ? body.evalRecordIds.filter((item): item is string => typeof item === "string")
              : [];
            const evalRecords = [];
            for (const evalRecordId of evalRecordIds) {
              const record = await delegatedWorkStore.get(evalRecordId);
              if (record !== undefined) {
                evalRecords.push(record);
              }
            }
            const profile = createOmegaDelegatedWorkTeamOptimizationProfile({
              ...(typeof body.profileId === "string" ? { profileId: body.profileId } : {}),
              evals: evalRecords.map((record) => record.artifact as never),
              evidenceRefs: evalRecords.map((record) => `omega://delegated-work-artifact-records/${record.id}`)
            });
            const profileRecord = await delegatedWorkStore.save({
              ...(typeof body.profileRecordId === "string" ? { id: body.profileRecordId } : {}),
              artifact: profile,
              source: typeof body.source === "string" ? body.source : "team-optimization",
              tags: Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : ["team-optimization"]
            });
	            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(profileRecord) });
	            return;
	          }
	          const memoryMatch = url.pathname.match(/^\/delegated-work-artifacts\/([^/]+)\/memory$/);
	          if (method === "POST" && memoryMatch) {
	            const recordId = decodeURIComponent(memoryMatch[1]!);
	            const body = await readTestJson(request);
	            const profileRecord = await delegatedWorkStore.get(recordId);
	            const profile = profileRecord?.artifact;
	            if (profileRecord === undefined || !isOmegaDelegatedWorkTeamOptimizationProfile(profile)) {
	              sendTestJson(response, 404, { error: "not_found" });
	              return;
	            }
	            const existing = (await memoryStore.list()).find((record) =>
	              isOmegaDelegatedWorkTeamOptimizationMemoryRecord(record, profile)
	            );
	            const record = existing ?? await memoryStore.put(omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(
	              profile,
	              {
	                ...(typeof body.scope === "string" ? { scope: body.scope as MemoryScope } : {}),
	                ...(typeof body.ownerId === "string" ? { ownerId: body.ownerId } : {}),
	                ...(typeof body.workspaceId === "string" ? { workspaceId: body.workspaceId } : {}),
	                ...(typeof body.agentId === "string" ? { agentId: body.agentId } : {}),
	                ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
	                ...(Array.isArray(body.tags) ? { tags: body.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
	                ...(isRecord(body.metadata) ? { metadata: body.metadata as JsonObject } : {})
	              }
	            ));
	            sendTestJson(response, 200, {
	              created: existing === undefined,
	              record,
	              delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(profileRecord)
	            });
	            return;
	          }
	          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const evalOutPath = path.join(tmp, ".omega", "remote-dispatch-run.eval.json");
      const evaluation = await runDelegatedWorkCommand([
        "dispatch-run-eval",
        "remote-cli-dispatch-run-record",
        "--server",
        serverUrl,
        "--eval-id",
        "remote-cli-dispatch-run-eval",
        "--eval-record-id",
        "remote-cli-dispatch-run-eval-record",
        "--minimum-score",
        "1",
        "--out",
        evalOutPath,
        "--check",
        "--json"
      ]);

      expect(evaluation).toMatchObject({
        serverUrl,
        out: evalOutPath,
        evaluation: {
          protocol: "omega-delegated-work-dispatch-run-eval/v0",
          evalId: "remote-cli-dispatch-run-eval"
        },
        record: {
          id: "remote-cli-dispatch-run-eval-record",
          kind: "dispatch_run_eval",
          status: "passed",
          planId: "remote-cli-dispatch-plan",
          sessionId: "remote-cli-dispatch-session",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-dispatch-run-eval/v0",
            evalId: "remote-cli-dispatch-run-eval",
            score: 1,
            dispatchRunRecordId: "remote-cli-dispatch-run-record"
          })
        }
      });
      expect(JSON.parse(await readFile(evalOutPath, "utf8"))).toMatchObject({
        protocol: "omega-delegated-work-dispatch-run-eval/v0",
        evalId: "remote-cli-dispatch-run-eval",
        status: "passed",
        dispatchRunRecordId: "remote-cli-dispatch-run-record"
      });

      const optimization = await runDelegatedWorkCommand([
        "dispatch-run-optimize",
        "--server",
        serverUrl,
        "--eval-record-id",
        evaluation.record.id,
        "--profile-id",
        "remote-cli-team-optimization",
        "--profile-record-id",
        "remote-cli-team-optimization-record",
        "--check",
        "--json"
      ]);

      expect(optimization).toMatchObject({
        serverUrl,
        record: {
          id: "remote-cli-team-optimization-record",
          kind: "team_optimization_profile",
          status: "ready",
          planId: "remote-cli-dispatch-plan",
          sessionId: "remote-cli-dispatch-session",
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-team-optimization/v0",
            profileId: "remote-cli-team-optimization",
            runs: 1,
            passed: 1,
            averageScore: 1
	          })
	        }
	      });

	      const memory = await runDelegatedWorkCommand([
	        "team-optimization-memory",
	        optimization.record.id,
	        "--server",
	        serverUrl,
	        "--agent-id",
	        "agent:remote-main",
	        "--tag",
	        "remote-memory",
	        "--metadata-json",
	        "{\"sourceEval\":\"remote-cli\"}",
	        "--json"
	      ]);

	      expect(memory).toMatchObject({
	        serverUrl,
	        created: true,
	        record: {
	          kind: "procedural",
	          scope: "agent",
	          agentId: "agent:remote-main",
	          tags: expect.arrayContaining(["delegated-work", "team-optimization", "remote-memory"]),
	          metadata: expect.objectContaining({
	            source: "delegated-work-team-optimization",
	            profileId: "remote-cli-team-optimization",
	            sourceEval: "remote-cli"
	          })
	        },
	        delegatedWorkArtifact: {
	          id: optimization.record.id,
	          kind: "team_optimization_profile"
	        }
	      });
	    } finally {
	      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("claims hosted mailbox work over HTTP, infers the assigned adapter, and returns delegated-work evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-mailbox-worker-cli-"));
    let server: Server | undefined;
    try {
      const mailboxStorePath = path.join(tmp, "hosted-agent-mailboxes.json");
      const subagentStorePath = path.join(tmp, "hosted-subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-delegated-work.json");
      const adapterStorePath = path.join(tmp, "hosted-delegated-worker-adapters.json");
      const manifestPath = path.join(tmp, "hosted-mailbox-adapter.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const manifest = createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:hosted-mailbox",
        createdAt: "2026-06-01T13:02:30.000Z",
        name: "Hosted Mailbox Worker Adapter",
        runtimeKind: "code_worker",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('hosted-adapter:' + input.includes('Run the hosted mailbox worker bridge and return evidence.')));"
        ],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: ["code_edit", "shell"]
      });
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const savedAdapter = await runDelegatedWorkCommand([
        "adapter-save",
        manifestPath,
        "--adapter-store",
        adapterStorePath,
        "--json"
      ]);
      await mailboxStore.saveSession({
        id: "hosted-mailbox-worker-session",
        objective: "Coordinate a hosted mailbox-backed worker.",
        createdAt: "2026-06-01T13:03:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } }
        ],
        evidenceRefs: ["roadmap:hosted-mailbox-worker-loop"]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-mailbox-worker-delivery",
        sessionId: "hosted-mailbox-worker-session",
        createdAt: "2026-06-01T13:03:10.000Z",
        threadId: "hosted-mailbox-worker-thread",
        message: {
          id: "hosted-mailbox-worker-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          taskId: "hosted-mailbox-worker-item",
          content: "Run the hosted mailbox worker bridge and return evidence.",
          artifactRefs: ["artifact:hosted-mailbox-request"],
          timestamp: "2026-06-01T13:03:10.000Z",
          metadata: {
            workerAdapterRecordId: savedAdapter.record.id,
            workerAdapterRouteSource: "learned_dispatch_policy"
          }
        },
        evidenceRefs: ["proof:hosted-mailbox-request"]
      });

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-mailbox-worker-session") {
            const snapshot = await mailboxStore.snapshot("hosted-mailbox-worker-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-mailbox-worker-session/claim") {
            const body = await readTestJson(request);
            const to = typeof body.to === "string" ? body.to : "agent:worker";
            const delivery = await mailboxStore.claimNextDelivery(
              { sessionId: "hosted-mailbox-worker-session", toId: to },
              body.claimer as never,
              {
                ...(typeof body.leaseMs === "number" ? { leaseMs: body.leaseMs } : {}),
                ...(isRecord(body.metadata) ? { metadata: body.metadata as never } : {})
              }
            );
            sendTestJson(response, 200, delivery === undefined
              ? { claimed: false, sessionId: "hosted-mailbox-worker-session", toId: to }
              : {
                  claimed: true,
                  delivery: agentMailboxDeliveryToJson(delivery),
                  summary: summarizeAgentMailboxDelivery(delivery)
                });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailbox-deliveries/hosted-mailbox-worker-delivery/ack") {
            const delivery = await mailboxStore.acknowledgeDelivery("hosted-mailbox-worker-delivery", await readTestJson(request) as never);
            sendTestJson(response, 200, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "hosted-mailbox-worker-session",
        "--server",
        serverUrl,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--adapter-store",
        adapterStorePath,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--record-id",
        "cli-hosted-mailbox-worker-delegated-work",
        "--plan-id",
        "cli-hosted-mailbox-worker-plan",
        "--proof-ref",
        "proof:cli-hosted-mailbox-worker",
        "--ack-at",
        "2026-06-01T13:04:00.000Z",
        "--watch",
        "--max-idle-polls",
        "1",
        "--poll-ms",
        "0",
        "--json"
      ]);

      expect(run).toMatchObject({
        serverUrl,
        subagentSessionStorePath: subagentStorePath,
        processed: 1,
        watch: true,
        idlePolls: 1,
        stoppedReason: "max-idle-polls",
        results: [
          expect.objectContaining({
            claimed: true,
            delivery: expect.objectContaining({
              id: "hosted-mailbox-worker-delivery",
              status: "claimed"
            }),
            subagentSession: expect.objectContaining({
              status: "succeeded",
              result: expect.objectContaining({
                stdoutBytes: "hosted-adapter:true".length
              })
            }),
            record: expect.objectContaining({
              id: "cli-hosted-mailbox-worker-delegated-work-1",
              kind: "delegated_work_session",
              source: "mailbox-worker-adapter",
              planId: "cli-hosted-mailbox-worker-plan",
              workItemId: "hosted-mailbox-worker-item",
              status: "succeeded",
              tags: expect.arrayContaining(["worker-adapter:hosted-mailbox"]),
              artifact: expect.objectContaining({
                protocol: "omega-delegated-work-session/v0",
                artifactRefs: expect.arrayContaining(["artifact:hosted-mailbox-request"]),
                evidenceRefs: expect.arrayContaining([
                  "proof:hosted-mailbox-request",
                  "omega://agent-mailbox-deliveries/hosted-mailbox-worker-delivery"
                ]),
                metadata: expect.objectContaining({
                  mailboxSessionId: "hosted-mailbox-worker-session",
                  mailboxDeliveryId: "hosted-mailbox-worker-delivery",
                  mailboxMessageId: "hosted-mailbox-worker-message",
                  workerAdapterRecordId: savedAdapter.record.id,
                  workerAdapterId: "worker-adapter:hosted-mailbox"
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              id: "hosted-mailbox-worker-delivery",
              status: "acknowledged",
              acknowledgement: expect.objectContaining({
                status: "handled",
                evidenceRefs: ["omega://delegated-work-artifact-records/cli-hosted-mailbox-worker-delegated-work-1"],
                artifactRefs: [expect.stringMatching(/^omega:\/\/subagent-sessions\/subagent_session_.*\/replay$/)],
                metadata: expect.objectContaining({
                  workerAdapterId: "worker-adapter:hosted-mailbox",
                  workerAdapterRouteSource: "delivery"
                })
              })
            })
          })
        ]
      });
      expect(run.results[0]).toMatchObject({
        workerAdapterRouteSource: "delivery",
        workerAdapter: expect.objectContaining({
          adapterId: "worker-adapter:hosted-mailbox"
        })
      });
      expect(JSON.stringify(run)).not.toContain("hosted-adapter:true");

      const delegatedWorkStoreJson = JSON.parse(await readFile(delegatedWorkStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string }[];
      };
      expect(delegatedWorkStoreJson.records).toEqual([
        expect.objectContaining({ id: "cli-hosted-mailbox-worker-delegated-work-1" })
      ]);

      const mailbox = JSON.parse(await readFile(mailboxStorePath, "utf8")) as {
        readonly deliveries: readonly { readonly id: string; readonly status: string; readonly acknowledgement?: { readonly metadata?: { readonly transport?: string } } }[];
      };
      expect(mailbox.deliveries[0]).toMatchObject({
        id: "hosted-mailbox-worker-delivery",
        status: "acknowledged",
        acknowledgement: {
          metadata: {
            transport: "server"
          }
        }
      });

      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toBe("hosted-adapter:true");
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("materializes hosted admitted runtime adapters from delivery admission metadata", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-admission-mailbox-worker-cli-"));
    let server: Server | undefined;
    try {
      const mailboxStorePath = path.join(tmp, "hosted-admission-mailboxes.json");
      const subagentStorePath = path.join(tmp, "hosted-admission-subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-admission-delegated-work.json");
      const admissionStorePath = path.join(tmp, "hosted-admission-roster.json");
      const adapterStorePath = path.join(tmp, "hosted-admission-worker-adapters.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const contract = createOmegaWorkerRuntimeContract({
        runtimeId: "worker-runtime:hosted-mailbox-admitted",
        createdAt: "2026-06-01T13:16:00.000Z",
        name: "Hosted Mailbox Admitted Runtime",
        command: process.execPath,
        args: [
          "-e",
          "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => process.stdout.write('hosted-admitted-adapter:' + input.includes('Run through the hosted admitted runtime.')));"
        ],
        taskDelivery: "stdin",
        capabilityRefs: ["code_edit", "shell"]
      });
      const runtimeSession = await runOmegaWorkerRuntimeSession(contract, {
        task: "Run through the hosted admitted runtime.",
        sandbox: new LocalSandbox({
          mode: "local",
          root: tmp,
          inheritEnv: true
        }),
        sessionId: "worker-runtime-session:hosted-mailbox-admitted",
        evidenceRefs: ["proof:hosted-mailbox-admission-session"]
      });
      const runtimeEval = evaluateOmegaWorkerRuntimeSession(runtimeSession, {
        evalId: "worker-runtime-eval:hosted-mailbox-admitted",
        evaluatedAt: "2026-06-01T13:16:10.000Z"
      });
      const runtimeAdmission = createOmegaWorkerRuntimeAdmission({
        admissionId: "worker-runtime-admission:hosted-mailbox-admitted",
        generatedAt: "2026-06-01T13:16:20.000Z",
        contract,
        session: runtimeSession,
        evaluation: runtimeEval,
        adapterOptions: {
          adapterId: "worker-adapter:hosted-mailbox-admitted-runtime",
          roles: ["implementer"],
          capabilityRefs: ["code_edit", "shell"]
        }
      });
      const admissionRecord = await new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath).save({
        id: "admission:hosted-mailbox-admitted-runtime",
        admission: runtimeAdmission,
        source: "hosted-cli-test",
        tags: ["hosted-mailbox"]
      });
      await mailboxStore.saveSession({
        id: "hosted-admission-mailbox-session",
        objective: "Run a hosted worker from server-side admission metadata.",
        createdAt: "2026-06-01T13:17:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-admission-mailbox-delivery",
        sessionId: "hosted-admission-mailbox-session",
        createdAt: "2026-06-01T13:17:10.000Z",
        message: {
          id: "hosted-admission-mailbox-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          taskId: "hosted-admission-mailbox-item",
          content: "Run through the hosted admitted runtime.",
          timestamp: "2026-06-01T13:17:10.000Z",
          metadata: {
            workerAdapterRecordId: "worker-adapter:hosted-mailbox-admitted-runtime",
            workerAdapterRouteSource: "worker_runtime_admission",
            workerRuntimeAdmissionRecordId: "admission:hosted-mailbox-admitted-runtime",
            workerRuntimeAdmissionSource: "server"
          }
        },
        evidenceRefs: ["proof:hosted-admission-mailbox-request"]
      });
      let admissionRecordRequested = false;

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/worker-runtime-admissions/admission%3Ahosted-mailbox-admitted-runtime") {
            admissionRecordRequested = true;
            sendTestJson(response, 200, { record: omegaWorkerRuntimeAdmissionRecordToJson(admissionRecord) });
            return;
          }
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-admission-mailbox-session") {
            const snapshot = await mailboxStore.snapshot("hosted-admission-mailbox-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-admission-mailbox-session/claim") {
            const body = await readTestJson(request);
            const delivery = await mailboxStore.claimNextDelivery(
              { sessionId: "hosted-admission-mailbox-session", toId: "agent:worker" },
              body.claimer as never,
              {
                ...(typeof body.leaseMs === "number" ? { leaseMs: body.leaseMs } : {}),
                ...(isRecord(body.metadata) ? { metadata: body.metadata as never } : {})
              }
            );
            sendTestJson(response, 200, delivery === undefined
              ? { claimed: false, sessionId: "hosted-admission-mailbox-session", toId: "agent:worker" }
              : {
                  claimed: true,
                  delivery: agentMailboxDeliveryToJson(delivery),
                  summary: summarizeAgentMailboxDelivery(delivery)
                });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailbox-deliveries/hosted-admission-mailbox-delivery/ack") {
            const delivery = await mailboxStore.acknowledgeDelivery("hosted-admission-mailbox-delivery", await readTestJson(request) as never);
            sendTestJson(response, 200, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "hosted-admission-mailbox-session",
        "--server",
        serverUrl,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--adapter-store",
        adapterStorePath,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--record-id",
        "cli-hosted-admission-mailbox-delegated-work",
        "--max-deliveries",
        "1",
        "--json"
      ]);

      expect(admissionRecordRequested).toBe(true);
      expect(run).toMatchObject({
        processed: 1,
        results: [
          expect.objectContaining({
            workerAdapterRouteSource: "delivery",
            workerAdapter: expect.objectContaining({
              adapterId: "worker-adapter:hosted-mailbox-admitted-runtime"
            }),
            record: expect.objectContaining({
              source: "mailbox-worker-adapter",
              artifact: expect.objectContaining({
                metadata: expect.objectContaining({
                  workerRuntimeAdmissionRecordId: "admission:hosted-mailbox-admitted-runtime",
                  workerRuntimeId: "worker-runtime:hosted-mailbox-admitted"
                })
              })
            }),
            acknowledgement: expect.objectContaining({
              status: "acknowledged"
            })
          })
        ]
      });
      const adapterStore = JSON.parse(await readFile(adapterStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[];
      };
      expect(adapterStore.records).toEqual([
        expect.objectContaining({
          id: "worker-adapter:hosted-mailbox-admitted-runtime",
          metadata: expect.objectContaining({
            workerRuntimeAdmissionRecordId: "admission:hosted-mailbox-admitted-runtime",
            workerRuntimeAdmissionSource: "server",
            workerRuntimeAdmissionServerUrl: serverUrl,
            sourceAdmissionServer: true
          })
        })
      ]);
      const sessionStore = await readStoreJson(subagentStorePath) as {
        readonly sessions: readonly { readonly result?: { readonly stdout?: string } }[];
      };
      expect(sessionStore.sessions[0]?.result?.stdout).toBe("hosted-admitted-adapter:true");
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("polls hosted worker-control answers into a running worker control file", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-control-poll-cli-"));
    let server: Server | undefined;
    try {
      const mailboxStorePath = path.join(tmp, "hosted-control-mailboxes.json");
      const subagentStorePath = path.join(tmp, "hosted-control-subagents.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-control-delegated-work.json");
      const controlFilePath = path.join(tmp, "hosted-control.jsonl");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      await mailboxStore.saveSession({
        id: "hosted-control-session",
        objective: "Let a hosted worker ask a live question and consume the answer.",
        createdAt: "2026-06-01T15:30:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } }
        ],
        evidenceRefs: ["roadmap:hosted-control-polling"]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-control-work",
        sessionId: "hosted-control-session",
        createdAt: "2026-06-01T15:30:10.000Z",
        message: {
          id: "hosted-control-work-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          content: "Ask for hosted control before finishing.",
          timestamp: "2026-06-01T15:30:10.000Z"
        },
        evidenceRefs: ["proof:hosted-control-work"]
      });
      const workerScript = [
        "const fs=require('fs');",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "if(!control){ console.error('missing control file env'); process.exit(3); }",
        "process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'question',content:'Which hosted control answer should I use?',evidenceRefs:['proof:hosted-control-question']})+'\\n');",
        "const deadline=Date.now()+4000;",
        "let line='';",
        "while(Date.now()<deadline){",
        "  if(fs.existsSync(control)){ const text=fs.readFileSync(control,'utf8').trim(); if(text){ line=text.split('\\n')[0]; break; } }",
        "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);",
        "}",
        "if(!line){ console.error('no hosted control answer'); process.exit(2); }",
        "const record=JSON.parse(line);",
        "process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'result',content:'hosted answer read: '+record.content,evidenceRefs:['proof:hosted-control-result']})+'\\n');"
      ].join(" ");

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-control-session") {
            const snapshot = await mailboxStore.snapshot("hosted-control-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-control-session/claim") {
            const body = await readTestJson(request);
            const delivery = await mailboxStore.claimNextDelivery(
              { sessionId: "hosted-control-session", toId: "agent:worker" },
              body.claimer as never,
              { ...(isRecord(body.metadata) ? { metadata: body.metadata as never } : {}) }
            );
            sendTestJson(response, 200, delivery === undefined
              ? { claimed: false }
              : { claimed: true, delivery: agentMailboxDeliveryToJson(delivery), summary: summarizeAgentMailboxDelivery(delivery) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-control-session/deliveries") {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            if (delivery.message.metadata?.workerTurnKind === "question") {
              await mailboxStore.appendDelivery({
                id: "hosted-control-answer",
                sessionId: "hosted-control-session",
                parentDeliveryId: delivery.id,
                ...(delivery.threadId !== undefined ? { threadId: delivery.threadId } : {}),
                message: {
                  id: "hosted-control-answer-message",
                  from: { id: "agent:main", kind: "agent" },
                  to: { id: "agent:worker", kind: "subagent" },
                  intent: "response",
                  content: "use hosted control answer",
                  timestamp: "2026-06-01T15:30:11.000Z",
                  metadata: {
                    workerTurnKind: "answer",
                    workerControlResponderProtocol: "omega-worker-control-responder-profile/v0",
                    workerControlResponderId: "hosted-main-control"
                  }
                },
                evidenceRefs: ["proof:hosted-control-answer"]
              });
            }
            sendTestJson(response, 201, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          const ackMatch = url.pathname.match(/^\/agent-mailbox-deliveries\/([^/]+)\/ack$/);
          if (method === "POST" && ackMatch) {
            const delivery = await mailboxStore.acknowledgeDelivery(decodeURIComponent(ackMatch[1]!), await readTestJson(request) as never);
            sendTestJson(response, 200, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "hosted-control-session",
        "--server",
        serverUrl,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--record-id",
        "hosted-control-delegated-work",
        "--parse-worker-events",
        "--worker-control-file",
        controlFilePath,
        "--worker-control-poll-server",
        "--worker-control-poll-ms",
        "10",
        "--worker-control-poll-timeout-ms",
        "3000",
        "--timeout-ms",
        "5000",
        "--json"
      ]);

      expect(run).toMatchObject({
        serverUrl,
        processed: 1,
        results: [
          expect.objectContaining({
            workerEvents: 2,
            record: expect.objectContaining({
              id: "hosted-control-delegated-work",
              kind: "delegated_work_session",
              status: "succeeded"
            }),
            interactiveTurns: expect.arrayContaining([
              expect.objectContaining({
                message: expect.objectContaining({
                  content: "Which hosted control answer should I use?",
                  metadata: expect.objectContaining({ workerTurnKind: "question" })
                })
              }),
              expect.objectContaining({
                id: "hosted-control-answer",
                status: "acknowledged",
                message: expect.objectContaining({
                  content: "use hosted control answer",
                  metadata: expect.objectContaining({
                    workerTurnKind: "answer",
                    workerControlResponderId: "hosted-main-control"
                  })
                })
              }),
              expect.objectContaining({
                message: expect.objectContaining({
                  content: "hosted answer read: use hosted control answer",
                  metadata: expect.objectContaining({ workerTurnKind: "result" })
                })
              })
            ])
          })
        ]
      });
      const controlRecords = (await readFile(controlFilePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as JsonObject);
      expect(controlRecords).toEqual([
        expect.objectContaining({
          protocol: "omega-worker-control-channel/v0",
          kind: "answer",
          transport: "server",
          content: "use hosted control answer",
          answerDeliveryId: "hosted-control-answer"
        })
      ]);
      const snapshot = await mailboxStore.snapshot("hosted-control-session");
      expect(snapshot.deliveries.find((delivery) => delivery.id === "hosted-control-answer")).toMatchObject({
        status: "acknowledged",
        acknowledgement: expect.objectContaining({
          status: "handled",
          metadata: expect.objectContaining({
            workerControlProtocol: "omega-worker-control-channel/v0",
            workerControlFile: controlFilePath
          })
        })
      });
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("streams hosted worker-control answers into a running worker control file", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-control-stream-cli-"));
    let server: Server | undefined;
    try {
      const mailboxStorePath = path.join(tmp, "hosted-control-stream-mailboxes.json");
      const subagentStorePath = path.join(tmp, "hosted-control-stream-subagents.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-control-stream-delegated-work.json");
      const controlFilePath = path.join(tmp, "hosted-control-stream.jsonl");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      let streamRequests = 0;
      await mailboxStore.saveSession({
        id: "hosted-control-stream-session",
        objective: "Let a hosted worker ask a live question and consume the streamed answer.",
        createdAt: "2026-06-01T15:40:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } }
        ],
        evidenceRefs: ["roadmap:hosted-control-streaming"]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-control-stream-work",
        sessionId: "hosted-control-stream-session",
        createdAt: "2026-06-01T15:40:10.000Z",
        message: {
          id: "hosted-control-stream-work-message",
          from: { id: "agent:main", kind: "agent" },
          to: { id: "agent:worker", kind: "subagent" },
          intent: "delegation",
          content: "Ask for streamed hosted control before finishing.",
          timestamp: "2026-06-01T15:40:10.000Z"
        },
        evidenceRefs: ["proof:hosted-control-stream-work"]
      });
      const workerScript = [
        "const fs=require('fs');",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "if(!control){ console.error('missing control file env'); process.exit(3); }",
        "process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'question',content:'Which streamed hosted control answer should I use?',evidenceRefs:['proof:hosted-control-stream-question']})+'\\n');",
        "const deadline=Date.now()+4000;",
        "let line='';",
        "while(Date.now()<deadline){",
        "  if(fs.existsSync(control)){ const text=fs.readFileSync(control,'utf8').trim(); if(text){ line=text.split('\\n')[0]; break; } }",
        "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);",
        "}",
        "if(!line){ console.error('no streamed hosted control answer'); process.exit(2); }",
        "const record=JSON.parse(line);",
        "process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'result',content:'streamed hosted answer read: '+record.content,evidenceRefs:['proof:hosted-control-stream-result']})+'\\n');"
      ].join(" ");

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-control-stream-session") {
            const snapshot = await mailboxStore.snapshot("hosted-control-stream-session");
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          if (method === "GET" && url.pathname === "/agent-mailboxes/hosted-control-stream-session/events") {
            streamRequests += 1;
            const snapshot = await mailboxStore.snapshot("hosted-control-stream-session");
            const afterSequence = Number(url.searchParams.get("afterSequence") ?? "0");
            const parentDeliveryId = url.searchParams.get("parentDeliveryId");
            const toId = url.searchParams.get("toId");
            const workerTurnKind = url.searchParams.get("workerTurnKind");
            const answer = snapshot.deliveries.find((delivery) =>
              delivery.sequence > afterSequence &&
              delivery.parentDeliveryId === parentDeliveryId &&
              delivery.message.to.id === toId &&
              delivery.message.metadata?.workerTurnKind === workerTurnKind
            );
            response.statusCode = 200;
            response.setHeader("content-type", "text/event-stream; charset=utf-8");
            response.setHeader("cache-control", "no-cache");
            response.write(": omega-agent-mailbox-events/v0\n\n");
            if (answer !== undefined) {
              sendTestSseEvent(response, String(answer.sequence), "agent-mailbox.delivery", {
                protocol: "omega-agent-mailbox-delivery-event/v0",
                sessionId: "hosted-control-stream-session",
                sequence: answer.sequence,
                delivery: agentMailboxDeliveryToJson(answer),
                summary: summarizeAgentMailboxDelivery(answer)
              });
            }
            sendTestSseEvent(response, String(answer?.sequence ?? afterSequence), "done", {
              protocol: "omega-agent-mailbox-delivery-event-stream-complete/v0",
              sessionId: "hosted-control-stream-session",
              count: answer === undefined ? 0 : 1,
              reason: answer === undefined ? "timeout" : "limit"
            });
            response.end();
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-control-stream-session/claim") {
            const body = await readTestJson(request);
            const delivery = await mailboxStore.claimNextDelivery(
              { sessionId: "hosted-control-stream-session", toId: "agent:worker" },
              body.claimer as never,
              { ...(isRecord(body.metadata) ? { metadata: body.metadata as never } : {}) }
            );
            sendTestJson(response, 200, delivery === undefined
              ? { claimed: false }
              : { claimed: true, delivery: agentMailboxDeliveryToJson(delivery), summary: summarizeAgentMailboxDelivery(delivery) });
            return;
          }
          if (method === "POST" && url.pathname === "/agent-mailboxes/hosted-control-stream-session/deliveries") {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            if (delivery.message.metadata?.workerTurnKind === "question") {
              await mailboxStore.appendDelivery({
                id: "hosted-control-stream-answer",
                sessionId: "hosted-control-stream-session",
                parentDeliveryId: delivery.id,
                ...(delivery.threadId !== undefined ? { threadId: delivery.threadId } : {}),
                requiresAck: true,
                message: {
                  id: "hosted-control-stream-answer-message",
                  from: { id: "agent:main", kind: "agent" },
                  to: { id: "agent:worker", kind: "subagent" },
                  intent: "response",
                  content: "use streamed hosted control answer",
                  timestamp: "2026-06-01T15:40:11.000Z",
                  metadata: {
                    workerTurnKind: "answer",
                    workerControlResponderProtocol: "omega-worker-control-responder-profile/v0",
                    workerControlResponderId: "hosted-main-stream-control"
                  }
                },
                evidenceRefs: ["proof:hosted-control-stream-answer"]
              });
            }
            sendTestJson(response, 201, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const record = await delegatedWorkStore.save(await readTestJson(request) as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          const ackMatch = url.pathname.match(/^\/agent-mailbox-deliveries\/([^/]+)\/ack$/);
          if (method === "POST" && ackMatch) {
            const delivery = await mailboxStore.acknowledgeDelivery(decodeURIComponent(ackMatch[1]!), await readTestJson(request) as never);
            sendTestJson(response, 200, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const run = await runDelegatedWorkCommand([
        "mailbox-run",
        "hosted-control-stream-session",
        "--server",
        serverUrl,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        workerScript,
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--record-id",
        "hosted-control-stream-delegated-work",
        "--parse-worker-events",
        "--worker-control-file",
        controlFilePath,
        "--worker-control-stream-server",
        "--worker-control-poll-ms",
        "10",
        "--worker-control-poll-timeout-ms",
        "3000",
        "--timeout-ms",
        "5000",
        "--json"
      ]);

      expect(streamRequests).toBe(1);
      expect(run).toMatchObject({
        serverUrl,
        processed: 1,
        results: [
          expect.objectContaining({
            workerEvents: 2,
            record: expect.objectContaining({
              id: "hosted-control-stream-delegated-work",
              kind: "delegated_work_session",
              status: "succeeded"
            }),
            interactiveTurns: expect.arrayContaining([
              expect.objectContaining({
                message: expect.objectContaining({
                  content: "Which streamed hosted control answer should I use?",
                  metadata: expect.objectContaining({ workerTurnKind: "question" })
                })
              }),
              expect.objectContaining({
                id: "hosted-control-stream-answer",
                status: "acknowledged",
                message: expect.objectContaining({
                  content: "use streamed hosted control answer",
                  metadata: expect.objectContaining({
                    workerTurnKind: "answer",
                    workerControlResponderId: "hosted-main-stream-control"
                  })
                })
              }),
              expect.objectContaining({
                message: expect.objectContaining({
                  content: "streamed hosted answer read: use streamed hosted control answer",
                  metadata: expect.objectContaining({ workerTurnKind: "result" })
                })
              })
            ])
          })
        ]
      });
      const controlRecords = (await readFile(controlFilePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as JsonObject);
      expect(controlRecords).toEqual([
        expect.objectContaining({
          protocol: "omega-worker-control-channel/v0",
          kind: "answer",
          transport: "server",
          content: "use streamed hosted control answer",
          answerDeliveryId: "hosted-control-stream-answer"
        })
      ]);
      const snapshot = await mailboxStore.snapshot("hosted-control-stream-session");
      expect(snapshot.deliveries.find((delivery) => delivery.id === "hosted-control-stream-answer")).toMatchObject({
        status: "acknowledged",
        acknowledgement: expect.objectContaining({
          status: "handled",
          metadata: expect.objectContaining({
            workerControlProtocol: "omega-worker-control-channel/v0",
            workerControlFile: controlFilePath
          })
        })
      });
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("sends, snapshots, scores, and optimizes hosted interactive worker sessions over HTTP", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-hosted-interactive-cli-"));
    let server: Server | undefined;
    try {
      const mailboxStorePath = path.join(tmp, "hosted-interactive-mailboxes.json");
      const delegatedWorkStorePath = path.join(tmp, "hosted-interactive-delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedWorkStore = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      await mailboxStore.saveSession({
        id: "hosted-interactive-session",
        objective: "Coordinate hosted live worker questions and answers.",
        createdAt: "2026-06-01T15:00:00.000Z",
        participants: [
          { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
          { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } }
        ],
        evidenceRefs: ["roadmap:hosted-interactive-worker-session"]
      });

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          const mailboxMatch = url.pathname.match(/^\/agent-mailboxes\/([^/]+)$/);
          if (method === "GET" && mailboxMatch) {
            const snapshot = await mailboxStore.snapshot(decodeURIComponent(mailboxMatch[1]!));
            sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
            return;
          }
          const deliveriesMatch = url.pathname.match(/^\/agent-mailboxes\/([^/]+)\/deliveries$/);
          if (method === "POST" && deliveriesMatch) {
            const delivery = await mailboxStore.appendDelivery(await readTestJson(request) as never);
            sendTestJson(response, 201, {
              delivery: agentMailboxDeliveryToJson(delivery),
              summary: summarizeAgentMailboxDelivery(delivery)
            });
            return;
          }
          if (method === "POST" && url.pathname === "/delegated-work-artifacts") {
            const body = await readTestJson(request);
            const recordInput = isRecord(body.record) ? body.record : body;
            const record = await delegatedWorkStore.save(recordInput as never);
            sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          const artifactMatch = url.pathname.match(/^\/delegated-work-artifacts\/([^/]+)$/);
          if (method === "GET" && artifactMatch) {
            const record = await delegatedWorkStore.get(decodeURIComponent(artifactMatch[1]!));
            if (record === undefined) {
              sendTestJson(response, 404, { error: "delegated_work_artifact_not_found" });
              return;
            }
            sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      const question = await runDelegatedWorkCommand([
        "interactive-session-send",
        "hosted-interactive-session",
        "--server",
        serverUrl,
        "--from",
        "agent:worker",
        "--from-kind",
        "subagent",
        "--to",
        "agent:main",
        "--kind",
        "question",
        "--content",
        "Which implementation shard should I take?",
        "--delivery-id",
        "hosted-interactive-question",
        "--evidence-ref",
        "proof:hosted-question",
        "--no-ack",
        "--json"
      ]);
      const answer = await runDelegatedWorkCommand([
        "interactive-session-send",
        "hosted-interactive-session",
        "--server",
        serverUrl,
        "--from",
        "agent:main",
        "--to",
        "agent:worker",
        "--to-kind",
        "subagent",
        "--kind",
        "answer",
        "--content",
        "Take the hosted interactive-session CLI shard and attach proof.",
        "--parent-delivery-id",
        "hosted-interactive-question",
        "--delivery-id",
        "hosted-interactive-answer",
        "--message-metadata-json",
        "{\"workerControlResponderProtocol\":\"omega-worker-control-responder-profile/v0\",\"workerControlResponderId\":\"hosted-responder\"}",
        "--evidence-ref",
        "proof:hosted-answer",
        "--artifact-ref",
        "artifact:hosted-answer",
        "--no-ack",
        "--json"
      ]);
      const result = await runDelegatedWorkCommand([
        "interactive-session-send",
        "hosted-interactive-session",
        "--server",
        serverUrl,
        "--from",
        "agent:worker",
        "--from-kind",
        "subagent",
        "--to",
        "agent:main",
        "--kind",
        "result",
        "--content",
        "Hosted interactive-session CLI shard completed with proof.",
        "--delivery-id",
        "hosted-interactive-result",
        "--evidence-ref",
        "proof:hosted-result",
        "--artifact-ref",
        "artifact:hosted-result",
        "--no-ack",
        "--json"
      ]);
      const saved = await runDelegatedWorkCommand([
        "interactive-session-save",
        "hosted-interactive-session",
        "--server",
        serverUrl,
        "--record-id",
        "hosted-interactive-session-record",
        "--main",
        "agent:main",
        "--worker",
        "agent:worker",
        "--json"
      ]);
      const evaluation = await runDelegatedWorkCommand([
        "interactive-session-eval",
        "hosted-interactive-session-record",
        "--server",
        serverUrl,
        "--eval-record-id",
        "hosted-interactive-session-eval-record",
        "--check",
        "--json"
      ]);
      const optimization = await runDelegatedWorkCommand([
        "interactive-session-optimize",
        "--server",
        serverUrl,
        "--eval-record-id",
        "hosted-interactive-session-eval-record",
        "--profile-id",
        "hosted-interactive-responder-optimization",
        "--profile-record-id",
        "hosted-interactive-responder-optimization-record",
        "--check",
        "--json"
      ]);

      expect(question).toMatchObject({
        serverUrl,
        delivery: {
          id: "hosted-interactive-question",
          message: expect.objectContaining({
            metadata: expect.objectContaining({ workerTurnKind: "question" })
          })
        }
      });
      expect(answer).toMatchObject({
        serverUrl,
        delivery: {
          id: "hosted-interactive-answer",
          parentDeliveryId: "hosted-interactive-question",
          evidenceRefs: ["proof:hosted-answer"],
          message: expect.objectContaining({
            artifactRefs: ["artifact:hosted-answer"],
            metadata: expect.objectContaining({
              workerTurnKind: "answer",
              workerControlResponderProtocol: "omega-worker-control-responder-profile/v0",
              workerControlResponderId: "hosted-responder"
            })
          })
        }
      });
      expect(result).toMatchObject({
        serverUrl,
        delivery: {
          id: "hosted-interactive-result",
          message: expect.objectContaining({
            metadata: expect.objectContaining({ workerTurnKind: "result" })
          }),
          evidenceRefs: ["proof:hosted-result"]
        }
      });
      expect(saved).toMatchObject({
        serverUrl,
        record: {
          id: "hosted-interactive-session-record",
          kind: "interactive_worker_session",
          artifact: expect.objectContaining({
            metrics: expect.objectContaining({
              workerQuestions: 1,
              supervisorResponses: 1,
              workerResults: 1,
              unresolvedWorkerAsks: 0,
              responderPolicyAnswers: 1,
              responderPolicyCoverageRate: 1
            }),
            responderPolicies: [
              expect.objectContaining({
                id: "hosted-responder",
                answerTurns: 1,
                evidenceRefs: ["proof:hosted-answer"],
                artifactRefs: ["artifact:hosted-answer"]
              })
            ]
          })
        }
      });
      expect(evaluation).toMatchObject({
        serverUrl,
        record: {
          id: "hosted-interactive-session-eval-record",
          kind: "interactive_worker_session_eval",
          status: "passed",
          artifact: expect.objectContaining({
            metrics: expect.objectContaining({
              responderPolicyAnswers: 1,
              responderPolicyCoverageRate: 1,
              responderPolicyEvidenceCoverageRate: 1
            }),
            findings: []
          })
        }
      });
      expect(optimization).toMatchObject({
        serverUrl,
        record: {
          id: "hosted-interactive-responder-optimization-record",
          kind: "responder_policy_optimization_profile",
          status: "ready",
          artifact: expect.objectContaining({
            profileId: "hosted-interactive-responder-optimization",
            policies: [
              expect.objectContaining({
                id: "hosted-responder",
                status: "ready"
              })
            ],
            recommendations: [
              expect.objectContaining({
                id: "promote_responder_policy_candidate",
                focus: "promotion"
              })
            ]
          })
        }
      });
      const persisted = JSON.parse(await readFile(delegatedWorkStorePath, "utf8")) as {
        readonly records: readonly { readonly id: string; readonly kind: string }[];
      };
      expect(persisted.records.map((record) => [record.id, record.kind])).toEqual([
        ["hosted-interactive-session-record", "interactive_worker_session"],
        ["hosted-interactive-session-eval-record", "interactive_worker_session_eval"],
        ["hosted-interactive-responder-optimization-record", "responder_policy_optimization_profile"]
      ]);
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("creates approved and blocking code-review receipts for delegated worker sessions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-review-cli-"));
    try {
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const run = await runDelegatedWorkCommand([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('review target transcript')",
        "--task",
        "Produce a delegated-work session for review.",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-review-target",
        "--plan-id",
        "cli-review-plan",
        "--work-item-id",
        "cli-review-item",
        "--json"
      ]);

      const approved = await runDelegatedWorkCommand([
        "review",
        run.record.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "cli-approved-review",
        "--reviewer-id",
        "agent:reviewer",
        "--reviewer-name",
        "Reviewer",
        "--status",
        "approved",
        "--risk",
        "low",
        "--review-command",
        "pnpm --filter @omega/cli exec vitest run src/delegated-work-command.test.ts",
        "--review-command-status",
        "passed",
        "--patch-ref",
        "omega://delegated-work-artifact-records/cli-approved-patch",
        "--proof-ref",
        "proof:cli-approved-review",
        "--tag",
        "reviewed",
        "--json"
      ]);

      expect(approved).toMatchObject({
        storePath: delegatedWorkStorePath,
        record: {
          id: "cli-approved-review",
          kind: "code_review_receipt",
          source: "code-review",
          tags: expect.arrayContaining(["review", "reviewed"]),
          status: "approved",
          planId: "cli-review-plan",
          workItemId: "cli-review-item",
          sessionId: run.record.sessionId,
          artifact: expect.objectContaining({
            protocol: "omega-code-review-receipt/v0",
            sessionId: run.record.sessionId,
            status: "approved",
            risk: "low",
            patchRefs: ["omega://delegated-work-artifact-records/cli-approved-patch"],
            proofReceiptRefs: ["proof:cli-approved-review"],
            commands: [expect.objectContaining({
              status: "passed"
            })]
          })
        }
      });

      const blocked = await runDelegatedWorkCommand([
        "review",
        run.record.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "cli-blocking-review",
        "--reviewer-id",
        "agent:reviewer",
        "--finding",
        "blocking: Missing regression coverage.",
        "--required-change",
        "Add a focused regression test.",
        "--review-command",
        "pnpm test",
        "--review-command-status",
        "failed",
        "--patch-ref",
        "omega://delegated-work-artifact-records/cli-blocked-patch",
        "--check",
        "--json"
      ], 1);

      expect(blocked).toMatchObject({
        record: {
          id: "cli-blocking-review",
          kind: "code_review_receipt",
          status: "changes_requested",
          planId: "cli-review-plan",
          workItemId: "cli-review-item",
          sessionId: run.record.sessionId,
          artifact: expect.objectContaining({
            protocol: "omega-code-review-receipt/v0",
            status: "changes_requested",
            risk: "critical",
            patchRefs: ["omega://delegated-work-artifact-records/cli-blocked-patch"],
            requiredChanges: expect.arrayContaining([
              "Add a focused regression test.",
              "Missing regression coverage."
            ]),
            findings: [expect.objectContaining({
              severity: "blocking",
              summary: "Missing regression coverage."
            })],
            commands: [expect.objectContaining({
              status: "failed"
            })]
          })
        }
      });
      expect(JSON.stringify(approved)).not.toContain("review target transcript");
      expect(JSON.stringify(blocked)).not.toContain("review target transcript");

      const merged = await runDelegatedWorkCommand([
        "merge",
        run.record.id,
        "--review-record-id",
        approved.record.id,
        "--store",
        delegatedWorkStorePath,
        "--merge-record-id",
        "cli-merged-review-target",
        "--integrator-id",
        "agent:integrator",
        "--merge-command",
        "pnpm --filter @omega/cli exec vitest run src/delegated-work-command.test.ts",
        "--merge-command-status",
        "passed",
        "--rollback-ref",
        "rollback:cli-merged-review-target",
        "--follow-up-work-item-id",
        "cli-review-follow-up",
        "--json"
      ]);

      expect(merged).toMatchObject({
        record: {
          id: "cli-merged-review-target",
          kind: "merge_reconciliation_receipt",
          source: "merge-reconciliation",
          tags: expect.arrayContaining(["merge"]),
          status: "merged",
          sessionId: run.record.sessionId,
          artifact: expect.objectContaining({
            protocol: "omega-merge-reconciliation-receipt/v0",
            status: "merged",
            sessionIds: [run.record.sessionId],
            reviewReceiptIds: [approved.record.artifact.receiptId],
            acceptedArtifactRefs: [`omega://delegated-work-artifact-records/${run.record.id}`],
            acceptedPatchRefs: ["omega://delegated-work-artifact-records/cli-approved-patch"],
            rejectedPatchRefs: [],
            rollbackRefs: ["rollback:cli-merged-review-target"],
            followUpWorkItemIds: ["cli-review-follow-up"],
            commands: [expect.objectContaining({
              status: "passed"
            })]
          })
        }
      });

      const blockedMerge = await runDelegatedWorkCommand([
        "merge",
        run.record.id,
        "--review-record-id",
        blocked.record.id,
        "--store",
        delegatedWorkStorePath,
        "--merge-record-id",
        "cli-blocked-merge",
        "--check",
        "--json"
      ], 1);

      expect(blockedMerge).toMatchObject({
        record: {
          id: "cli-blocked-merge",
          kind: "merge_reconciliation_receipt",
          status: "blocked",
          sessionId: run.record.sessionId,
          artifact: expect.objectContaining({
            protocol: "omega-merge-reconciliation-receipt/v0",
            status: "blocked",
            sessionIds: [run.record.sessionId],
            reviewReceiptIds: [blocked.record.artifact.receiptId],
            acceptedArtifactRefs: [`omega://delegated-work-artifact-records/${run.record.id}`],
            acceptedPatchRefs: [],
            rejectedPatchRefs: ["omega://delegated-work-artifact-records/cli-blocked-patch"]
          })
        }
      });
      expect(JSON.stringify(merged)).not.toContain("review target transcript");
      expect(JSON.stringify(blockedMerge)).not.toContain("review target transcript");

      const rested = await runDelegatedWorkCommand([
        "rest",
        merged.record.id,
        "--session-record-id",
        run.record.id,
        "--review-record-id",
        approved.record.id,
        "--store",
        delegatedWorkStorePath,
        "--rest-record-id",
        "cli-ready-rest-cycle",
        "--discovery-ref",
        "discovery:cli-review-loop",
        "--learning-artifact-ref",
        "learning:cli-review-loop",
        "--memory-ref",
        "memory:cli-review-loop",
        "--context-pack-ref",
        "context:cli-review-loop",
        "--next-work-item-id",
        "cli-next-worker-loop",
        "--check",
        "--json"
      ]);

      expect(rested).toMatchObject({
        record: {
          id: "cli-ready-rest-cycle",
          kind: "rest_cycle_consolidation",
          source: "rest-cycle",
          tags: expect.arrayContaining(["rest"]),
          status: "ready",
          sessionId: run.record.sessionId,
          artifact: expect.objectContaining({
            protocol: "omega-rest-cycle-consolidation/v0",
            status: "ready",
            sessionIds: [run.record.sessionId],
            reviewReceiptIds: [approved.record.artifact.receiptId],
            mergeReceiptIds: [merged.record.artifact.receiptId],
            archivedTranscriptRefs: [expect.stringMatching(/^omega:\/\/subagent-sessions\/subagent_session_.*\/replay$/)],
            discoveryRefs: ["discovery:cli-review-loop"],
            learningArtifactRefs: ["learning:cli-review-loop"],
            memoryRefs: ["memory:cli-review-loop"],
            contextPackRefs: ["context:cli-review-loop"],
            nextWorkItemIds: ["cli-next-worker-loop"]
          })
        }
      });

      const blockedRest = await runDelegatedWorkCommand([
        "rest",
        blockedMerge.record.id,
        "--session-record-id",
        run.record.id,
        "--review-record-id",
        blocked.record.id,
        "--store",
        delegatedWorkStorePath,
        "--rest-record-id",
        "cli-blocked-rest-cycle",
        "--check",
        "--json"
      ], 1);

      expect(blockedRest).toMatchObject({
        record: {
          id: "cli-blocked-rest-cycle",
          kind: "rest_cycle_consolidation",
          status: "blocked",
          sessionId: run.record.sessionId,
          artifact: expect.objectContaining({
            protocol: "omega-rest-cycle-consolidation/v0",
            status: "blocked",
            sessionIds: [run.record.sessionId],
            reviewReceiptIds: [blocked.record.artifact.receiptId],
            mergeReceiptIds: [blockedMerge.record.artifact.receiptId]
          })
        }
      });
      expect(JSON.stringify(rested)).not.toContain("review target transcript");
      expect(JSON.stringify(blockedRest)).not.toContain("review target transcript");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  // W-011: a command that did not run (--no-run-commands) given without a status must not be receipted as
  // "passed" (`--review-command false` used to read as a passing check).
  it("with --no-run-commands, a review or merge command given without a status is recorded as not_run, not passed", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-review-not-run-cli-"));
    try {
      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const run = await runDelegatedWorkCommand([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "process.stdout.write('not-run review target')",
        "--task",
        "Produce a delegated-work session for review.",
        "--cwd",
        tmp,
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        delegatedWorkStorePath,
        "--record-id",
        "cli-not-run-review-target",
        "--json"
      ]);

      const unstated = await runDelegatedWorkCommand([
        "review",
        run.record.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "cli-not-run-review",
        "--no-run-commands",
        "--review-command",
        "false",
        "--json"
      ]);
      expect(unstated.record.artifact.commands).toEqual([expect.objectContaining({ cmd: "false", status: "not_run" })]);
      // Approval still depends only on failed commands and blocking findings.
      expect(unstated.record.status).toBe("approved");

      const partlyStated = await runDelegatedWorkCommand([
        "review",
        run.record.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "cli-partly-stated-review",
        "--no-run-commands",
        "--review-command",
        "pnpm test",
        "--review-command",
        "false",
        "--review-command-status",
        "passed",
        "--json"
      ]);
      expect(partlyStated.record.artifact.commands).toEqual([
        expect.objectContaining({ cmd: "pnpm test", status: "passed" }),
        expect.objectContaining({ cmd: "false", status: "not_run" })
      ]);

      const merged = await runDelegatedWorkCommand([
        "merge",
        run.record.id,
        "--review-record-id",
        unstated.record.id,
        "--store",
        delegatedWorkStorePath,
        "--merge-record-id",
        "cli-not-run-merge",
        "--no-run-commands",
        "--merge-command",
        "false",
        "--json"
      ]);
      expect(merged.record.artifact.commands).toEqual([expect.objectContaining({ cmd: "false", status: "not_run" })]);
      expect(merged.record.status).toBe("merged");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("requires passing worktree scope handoff evals before review and merge acceptance", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-scope-review-gate-cli-"));
    try {
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.json");
      const store = new FileOmegaDelegatedWorkArtifactStore(delegatedWorkStorePath);
      const session = createDelegatedWorkSession({
        sessionId: "scope-gate-session",
        createdAt: "2026-06-06T10:00:00.000Z",
        updatedAt: "2026-06-06T10:01:00.000Z",
        status: "succeeded",
        objective: "Review a scoped worker handoff.",
        planId: "scope-gate-plan",
        workItemId: "scope-gate-item",
        worker: { id: "agent:scope-worker", kind: "agent", agentId: "scope-worker" },
        integrator: { id: "agent:scope-integrator", kind: "agent", agentId: "scope-integrator" },
        reviewer: { id: "agent:scope-reviewer", kind: "agent", agentId: "scope-reviewer" }
      });
      const sessionRecord = await store.save({
        id: "scope-gate-session-record",
        artifact: session,
        source: "scope-gate-test",
        tags: ["session"]
      });
      const passingPatch = createOmegaWorkerPatchCapture({
        captureId: "scope-gate-passing-patch",
        createdAt: "2026-06-06T10:02:00.000Z",
        sessionId: session.sessionId,
        planId: "scope-gate-plan",
        workItemId: "scope-gate-item",
        files: [{ path: "packages/core/src/delegated-work.ts", changeKind: "modified", insertions: 2, deletions: 1 }]
      });
      const passingEvalRecord = await store.save({
        id: "scope-gate-passing-eval-record",
        artifact: evaluateOmegaWorktreeScopeHandoff({
          evalId: "scope-gate-passing-eval",
          evaluatedAt: "2026-06-06T10:03:00.000Z",
          patchCapture: passingPatch,
          writeScope: ["packages/core/src/delegated-work.ts"],
          forbiddenScope: [".omega/**", "packages/bench/**"]
        }),
        source: "scope-gate-test",
        tags: ["scope-gate"]
      });
      const blockedPatch = createOmegaWorkerPatchCapture({
        captureId: "scope-gate-blocked-patch",
        createdAt: "2026-06-06T10:04:00.000Z",
        sessionId: session.sessionId,
        planId: "scope-gate-plan",
        workItemId: "scope-gate-item",
        files: [{ path: ".omega/private-run/result.json", changeKind: "added", insertions: 1, deletions: 0 }]
      });
      const blockedEvalRecord = await store.save({
        id: "scope-gate-blocked-eval-record",
        artifact: evaluateOmegaWorktreeScopeHandoff({
          evalId: "scope-gate-blocked-eval",
          evaluatedAt: "2026-06-06T10:05:00.000Z",
          patchCapture: blockedPatch,
          writeScope: ["packages/core/src/delegated-work.ts"],
          forbiddenScope: [".omega/**", "packages/bench/**"]
        }),
        source: "scope-gate-test",
        tags: ["scope-gate"]
      });

      await expect(runDelegatedWorkCommand([
        "review",
        sessionRecord.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "scope-gate-missing-review",
        "--status",
        "approved",
        "--require-worktree-scope-handoff-eval",
        "--json"
      ])).rejects.toThrow("requires at least one passing worktree scope handoff eval record");

      await expect(runDelegatedWorkCommand([
        "review",
        sessionRecord.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "scope-gate-blocked-review",
        "--status",
        "approved",
        "--worktree-scope-handoff-eval-record-id",
        blockedEvalRecord.id,
        "--json"
      ])).rejects.toThrow("requires a passing eval");

      const reviewed = await runDelegatedWorkCommand([
        "review",
        sessionRecord.id,
        "--store",
        delegatedWorkStorePath,
        "--review-record-id",
        "scope-gate-approved-review",
        "--status",
        "approved",
        "--risk",
        "low",
        "--worktree-scope-handoff-eval-record-id",
        passingEvalRecord.id,
        "--require-worktree-scope-handoff-eval",
        "--json"
      ]);
      const passingEvalRef = `omega://delegated-work-artifact-records/${passingEvalRecord.id}`;
      expect(reviewed).toMatchObject({
        record: {
          id: "scope-gate-approved-review",
          kind: "code_review_receipt",
          status: "approved",
          planId: "scope-gate-plan",
          workItemId: "scope-gate-item",
          artifact: expect.objectContaining({
            artifactRefs: expect.arrayContaining([passingEvalRef]),
            evidenceRefs: expect.arrayContaining([passingEvalRef]),
            metadata: expect.objectContaining({
              worktreeScopeHandoffEvalRecordIds: [passingEvalRecord.id]
            })
          })
        }
      });

      await expect(runDelegatedWorkCommand([
        "merge",
        sessionRecord.id,
        "--review-record-id",
        reviewed.record.id,
        "--store",
        delegatedWorkStorePath,
        "--merge-record-id",
        "scope-gate-blocked-merge",
        "--worktree-scope-handoff-eval-record-id",
        blockedEvalRecord.id,
        "--json"
      ])).rejects.toThrow("requires a passing eval");

      const merged = await runDelegatedWorkCommand([
        "merge",
        sessionRecord.id,
        "--review-record-id",
        reviewed.record.id,
        "--store",
        delegatedWorkStorePath,
        "--merge-record-id",
        "scope-gate-merged",
        "--worktree-scope-handoff-eval-record-id",
        passingEvalRecord.id,
        "--require-worktree-scope-handoff-eval",
        "--json"
      ]);
      expect(merged).toMatchObject({
        record: {
          id: "scope-gate-merged",
          kind: "merge_reconciliation_receipt",
          status: "merged",
          planId: "scope-gate-plan",
          workItemId: "scope-gate-item",
          artifact: expect.objectContaining({
            evidenceRefs: expect.arrayContaining([passingEvalRef]),
            metadata: expect.objectContaining({
              worktreeScopeHandoffEvalRecordIds: [passingEvalRecord.id]
            })
          })
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("creates hosted code-review and merge receipts through delegated-work lifecycle routes", async () => {
    const patchRef = "omega://delegated-work-artifact-records/hosted-cli-patch";
    const workerPatchRef = "omega://worker-patch-captures/hosted-cli-patch";
    const session = createDelegatedWorkSession({
      sessionId: "hosted-cli-review-session",
      createdAt: "2026-06-04T14:00:00.000Z",
      updatedAt: "2026-06-04T14:01:00.000Z",
      status: "succeeded",
      objective: "Review a hosted delegated work session from the CLI.",
      planId: "hosted-cli-plan",
      workItemId: "hosted-cli-work",
      worker: { id: "agent:hosted-worker", kind: "agent", agentId: "hosted-worker" },
      integrator: { id: "agent:hosted-integrator", kind: "agent", agentId: "hosted-integrator" },
      reviewer: { id: "agent:hosted-reviewer", kind: "agent", agentId: "hosted-reviewer" },
      patchRefs: [patchRef],
      evidenceRefs: [patchRef]
    });
    const patchRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "hosted-cli-patch",
      artifact: createOmegaWorkerPatchCapture({
        captureId: "hosted-cli-patch",
        createdAt: "2026-06-04T14:01:30.000Z",
        sessionId: session.sessionId,
        planId: "hosted-cli-plan",
        workItemId: "hosted-cli-work",
        files: [{ path: "packages/core/src/hosted.ts", changeKind: "modified", insertions: 3, deletions: 0 }]
      }),
      source: "hosted-test",
      tags: ["patch"]
    });
    const reviewReceipt = createOmegaCodeReviewReceipt({
      session,
      receiptId: "hosted-cli-review",
      reviewedAt: "2026-06-04T14:02:00.000Z",
      status: "approved",
      risk: "low",
      patchRefs: [patchRef],
      commands: [{ cmd: "pnpm test", status: "passed", artifactRefs: [] }]
    });
    const reviewRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "hosted-cli-review-record",
      artifact: reviewReceipt,
      source: "hosted-test",
      tags: ["review"]
    });
    const mergeReceipt = createOmegaMergeReconciliationReceipt({
      sessions: [session],
      reviews: [reviewReceipt],
      integrator: { id: "agent:hosted-integrator", kind: "agent", agentId: "hosted-integrator" },
      receiptId: "hosted-cli-merge",
      reconciledAt: "2026-06-04T14:03:00.000Z",
      status: "merged",
      acceptedPatchRefs: [patchRef],
      commands: [{ cmd: "pnpm test", status: "passed", artifactRefs: [] }]
    });
    const mergeRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "hosted-cli-merge-record",
      artifact: mergeReceipt,
      source: "hosted-test",
      tags: ["merge"]
    });
    const restRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "hosted-cli-rest-record",
      artifact: createOmegaRestCycleConsolidation({
        receiptId: "hosted-cli-rest",
        consolidatedAt: "2026-06-04T14:04:00.000Z",
        status: "ready",
        sessions: [session],
        reviews: [reviewReceipt],
        merges: [mergeReceipt],
        learningArtifactRefs: ["learning:hosted-cli"],
        memoryRefs: ["memory:hosted-cli"]
      }),
      source: "hosted-test",
      tags: ["rest"]
    });
    let server: Server | undefined;
    let reviewBody: Record<string, unknown> | undefined;
    let mergeBody: Record<string, unknown> | undefined;
    let restBody: Record<string, unknown> | undefined;
    let patchGateBody: Record<string, unknown> | undefined;
    try {
      server = createServer(async (request, response) => {
        if (request.method === "GET" && request.url === "/delegated-work-artifacts/hosted-cli-patch") {
          sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(patchRecord) });
          return;
        }
        if (request.method === "GET" && request.url === "/delegated-work-artifacts/hosted-cli-review-record") {
          sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(reviewRecord) });
          return;
        }
        if (request.method === "GET" && request.url === "/delegated-work-artifacts/hosted-cli-merge-record") {
          sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(mergeRecord) });
          return;
        }
        if (request.method === "GET" && request.url === "/delegated-work-artifacts/hosted-cli-rest-record") {
          sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(restRecord) });
          return;
        }
        if (request.method === "POST" && request.url === "/delegated-work-artifacts") {
          patchGateBody = await readTestJson(request);
          const savedGateRecord = createOmegaDelegatedWorkArtifactRecord({
            id: typeof patchGateBody.id === "string" ? patchGateBody.id : "hosted-cli-patch-release-gate",
            artifact: patchGateBody.artifact as never,
            source: typeof patchGateBody.source === "string" ? patchGateBody.source : "hosted-test",
            tags: Array.isArray(patchGateBody.tags) ? patchGateBody.tags.filter((value): value is string => typeof value === "string") : []
          });
          sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(savedGateRecord) });
          return;
        }
        if (request.method === "POST" && request.url === "/delegated-work-artifacts/hosted-cli-session-record/review") {
          reviewBody = await readTestJson(request);
          sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(reviewRecord) });
          return;
        }
        if (request.method === "POST" && request.url === "/delegated-work-artifacts/hosted-cli-session-record/merge") {
          mergeBody = await readTestJson(request);
          sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(mergeRecord) });
          return;
        }
        if (request.method === "POST" && request.url === "/delegated-work-artifacts/hosted-cli-merge-record/rest") {
          restBody = await readTestJson(request);
          sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(restRecord) });
          return;
        }
        sendTestJson(response, 404, { error: "not_found" });
      });
      const serverUrl = await listenTestServer(server);

      const reviewed = await runDelegatedWorkCommand([
        "review",
        "hosted-cli-session-record",
        "--server",
        serverUrl,
        "--review-record-id",
        "hosted-cli-review-record",
        "--reviewer-id",
        "agent:hosted-reviewer",
        "--status",
        "approved",
        "--risk",
        "low",
        "--patch-ref",
        patchRef,
        "--review-command",
        "pnpm test",
        "--review-command-status",
        "passed",
        "--check",
        "--json"
      ]);

      expect(reviewed).toMatchObject({
        serverUrl,
        record: {
          id: "hosted-cli-review-record",
          kind: "code_review_receipt",
          status: "approved"
        }
      });
      expect(reviewBody).toMatchObject({
        reviewRecordId: "hosted-cli-review-record",
        reviewerId: "agent:hosted-reviewer",
        reviewerKind: "agent",
        status: "approved",
        risk: "low",
        patchRefs: [patchRef],
        reviewCommands: [expect.objectContaining({ cmd: "pnpm test", status: "passed" })]
      });

      const merged = await runDelegatedWorkCommand([
        "merge",
        "hosted-cli-session-record",
        "--server",
        serverUrl,
        "--review-record-id",
        "hosted-cli-review-record",
        "--merge-record-id",
        "hosted-cli-merge-record",
        "--status",
        "merged",
        "--accepted-patch-ref",
        patchRef,
        "--merge-command",
        "pnpm test",
        "--merge-command-status",
        "passed",
        "--check",
        "--json"
      ]);

      expect(merged).toMatchObject({
        serverUrl,
        record: {
          id: "hosted-cli-merge-record",
          kind: "merge_reconciliation_receipt",
          status: "merged"
        }
      });
      expect(mergeBody).toMatchObject({
        mergeRecordId: "hosted-cli-merge-record",
        integratorKind: "agent",
        status: "merged",
        reviewRecordIds: ["hosted-cli-review-record"],
        acceptedPatchRefs: [patchRef],
        mergeCommands: [expect.objectContaining({ cmd: "pnpm test", status: "passed" })]
      });

      const rested = await runDelegatedWorkCommand([
        "rest",
        "hosted-cli-merge-record",
        "--server",
        serverUrl,
        "--session-record-id",
        "hosted-cli-session-record",
        "--review-record-id",
        "hosted-cli-review-record",
        "--rest-record-id",
        "hosted-cli-rest-record",
        "--learning-artifact-ref",
        "learning:hosted-cli",
        "--memory-ref",
        "memory:hosted-cli",
        "--check",
        "--json"
      ]);

      expect(rested).toMatchObject({
        serverUrl,
        record: {
          id: "hosted-cli-rest-record",
          kind: "rest_cycle_consolidation",
          status: "ready"
        }
      });
      expect(restBody).toMatchObject({
        recordId: "hosted-cli-rest-record",
        sessionRecordIds: ["hosted-cli-session-record"],
        reviewRecordIds: ["hosted-cli-review-record"],
        learningArtifactRefs: ["learning:hosted-cli"],
        memoryRefs: ["memory:hosted-cli"]
      });

      const gated = await runDelegatedWorkCommand([
        "patch-release-gate",
        "hosted-cli-patch",
        "--server",
        serverUrl,
        "--review-record-id",
        "hosted-cli-review-record",
        "--merge-record-id",
        "hosted-cli-merge-record",
        "--rest-record-id",
        "hosted-cli-rest-record",
        "--record-id",
        "hosted-cli-patch-release-gate",
        "--check",
        "--json"
      ]);

      expect(gated).toMatchObject({
        serverUrl,
        record: {
          id: "hosted-cli-patch-release-gate",
          kind: "code_worker_patch_release_gate",
          status: "consolidated",
          planId: "hosted-cli-plan",
          workItemId: "hosted-cli-work",
          artifact: expect.objectContaining({
            protocol: "omega-code-worker-patch-release-gate/v0",
            stage: "consolidated",
            patchRef: workerPatchRef,
            history: expect.arrayContaining([
              expect.objectContaining({ kind: "record_review", receiptRef: "omega://delegated-work-artifact-records/hosted-cli-review-record" }),
              expect.objectContaining({ kind: "record_merge", receiptRef: "omega://delegated-work-artifact-records/hosted-cli-merge-record" }),
              expect.objectContaining({ kind: "record_consolidation", receiptRef: "omega://delegated-work-artifact-records/hosted-cli-rest-record" })
            ])
          })
        }
      });
      expect(patchGateBody).toMatchObject({
        id: "hosted-cli-patch-release-gate",
        source: "patch-release-gate",
        tags: ["patch-release-gate"],
        artifact: expect.objectContaining({
          protocol: "omega-code-worker-patch-release-gate/v0",
          stage: "consolidated",
          patchRef: workerPatchRef
        })
      });
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
    }
  });
});

function runGitInTest(cwd: string, gitArgs: readonly string[]): Promise<{ exitCode: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...gitArgs], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout }));
  });
}

async function initGitRepoForTest(cwd: string): Promise<void> {
  await runGitInTest(cwd, ["init", "-q", "-b", "main"]);
  await runGitInTest(cwd, ["config", "user.email", "omega-test@example.com"]);
  await runGitInTest(cwd, ["config", "user.name", "Omega Test"]);
  await runGitInTest(cwd, ["config", "commit.gpgsign", "false"]);
}

describe("delegated-work patch capture", () => {
  it("--max-diff-bytes 40 keeps diff text up to the cap and reports the bytes actually kept (SURF-10)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-cap-cli-"));
    try {
      await initGitRepoForTest(tmp);
      await writeFile(path.join(tmp, "keep.ts"), "export const keep = 1;\n", "utf8");
      await runGitInTest(tmp, ["add", "-A"]);
      await runGitInTest(tmp, ["commit", "-q", "-m", "base"]);
      await writeFile(path.join(tmp, "keep.ts"), `export const keep = 2;\n${"// pad\n".repeat(80)}`, "utf8");
      const captured = await runDelegatedWorkCommand([
        "patch-capture", "--workspace", tmp, "--store", path.join(tmp, "dw.json"),
        "--max-diff-bytes", "40", "--json"
      ]);
      expect(captured.capture.diffTruncated).toBe(true);
      expect(captured.capture.diff.startsWith("diff --git a/keep.ts")).toBe(true);
      expect(captured.capture.diffByteLength).toBe(Buffer.byteLength(captured.capture.diff, "utf8"));
      expect(captured.capture.diffByteLength).toBeLessThanOrEqual(40);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("captures a real worker patch from a git working tree and stores it in the ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-capture-cli-"));
    try {
      await initGitRepoForTest(tmp);
      // Base commit: one tracked file.
      await writeFile(path.join(tmp, "keep.ts"), "export const keep = 1;\n", "utf8");
      await writeFile(path.join(tmp, "remove.ts"), "export const remove = 1;\n", "utf8");
      await runGitInTest(tmp, ["add", "-A"]);
      await runGitInTest(tmp, ["commit", "-q", "-m", "base"]);

      // Worker-style mutations: modify a tracked file, add an untracked file, delete a tracked file.
      await writeFile(path.join(tmp, "keep.ts"), "export const keep = 2;\nexport const extra = 3;\n", "utf8");
      await writeFile(path.join(tmp, "added.ts"), "export const added = 1;\n", "utf8");
      await rm(path.join(tmp, "remove.ts"));

      const storePath = path.join(tmp, "delegated-work.json");
      const captured = await runDelegatedWorkCommand([
        "patch-capture",
        "--workspace",
        tmp,
        "--workspace-ref",
        "omega://worktree/test-lane",
        "--session-id",
        "delegated-work-test-session",
        "--store",
        storePath,
        "--record-id",
        "cli-patch-capture-record",
        "--tag",
        "patch-test",
        "--json"
      ]);

      expect(captured.capture).toMatchObject({
        protocol: "omega-worker-patch-capture/v0",
        method: "git-working-tree",
        status: "captured",
        sessionId: "delegated-work-test-session",
        workspaceRef: "omega://worktree/test-lane"
      });
      const files = captured.capture.files as { path: string; changeKind: string; insertions: number; deletions: number }[];
      const byPath = new Map(files.map((file) => [file.path, file]));
      expect(byPath.get("keep.ts")).toMatchObject({ changeKind: "modified" });
      expect(byPath.get("added.ts")).toMatchObject({ changeKind: "added" });
      expect(byPath.get("remove.ts")).toMatchObject({ changeKind: "deleted" });
      expect(captured.capture.stats.filesChanged).toBe(3);
      expect(captured.capture.stats.added).toBe(1);
      expect(captured.capture.stats.deleted).toBe(1);
      expect(captured.capture.stats.insertions).toBeGreaterThan(0);
      expect(typeof captured.capture.diff).toBe("string");
      expect(captured.capture.diff).toContain("keep.ts");

      expect(captured.record).toMatchObject({
        id: "cli-patch-capture-record",
        kind: "worker_patch_capture",
        sessionId: "delegated-work-test-session",
        tags: expect.arrayContaining(["worker-patch-capture", "patch-test"])
      });

      // The capture is queryable from the ledger as its own kind.
      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        storePath,
        "--kind",
        "worker_patch_capture",
        "--json"
      ]);
      expect(listed.records.map((record: { id: string }) => record.id)).toContain("cli-patch-capture-record");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("persists patch and run evidence in a SQLite delegated-work ledger", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-sqlite-cli-"));
    try {
      await initGitRepoForTest(tmp);
      await writeFile(path.join(tmp, "seed.ts"), "export const seed = 1;\n", "utf8");
      await runGitInTest(tmp, ["add", "-A"]);
      await runGitInTest(tmp, ["commit", "-q", "-m", "base"]);
      await writeFile(path.join(tmp, "seed.ts"), "export const seed = 2;\nexport const extra = 3;\n", "utf8");

      const storePath = path.join(tmp, "delegated-work.sqlite");
      const captured = await runDelegatedWorkCommand([
        "patch-capture",
        "--workspace",
        tmp,
        "--store",
        storePath,
        "--record-id",
        "sqlite-patch-capture-record",
        "--json"
      ]);
      expect(captured.record).toMatchObject({
        id: "sqlite-patch-capture-record",
        kind: "worker_patch_capture",
        status: "captured"
      });

      const compared = await runDelegatedWorkCommand([
        "patch-compare",
        "sqlite-patch-capture-record",
        "sqlite-patch-capture-record",
        "--store",
        storePath,
        "--comparison-id",
        "sqlite-patch-comparison",
        "--record-id",
        "sqlite-patch-comparison-record",
        "--json"
      ]);
      expect(compared.record).toMatchObject({
        id: "sqlite-patch-comparison-record",
        kind: "worker_patch_comparison",
        status: "identical"
      });

      const evaluated = await runDelegatedWorkCommand([
        "patch-policy-eval",
        "sqlite-patch-capture-record",
        "--store",
        storePath,
        "--eval-id",
        "sqlite-patch-policy-eval",
        "--record-id",
        "sqlite-patch-policy-eval-record",
        "--max-insertions",
        "999",
        "--json"
      ]);
      expect(evaluated.record).toMatchObject({
        id: "sqlite-patch-policy-eval-record",
        kind: "worker_patch_policy_eval",
        status: "passed"
      });

      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const run = await runDelegatedWorkCommand([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "require('fs').writeFileSync('worker-sqlite-output.ts','export const built = 1;\\n')",
        "--task",
        "Build a file and persist patch evidence in SQLite.",
        "--cwd",
        tmp,
        "--capture-patch",
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        storePath,
        "--json"
      ]);
      expect(run.patchCapture).toMatchObject({
        kind: "worker_patch_capture",
        status: "captured"
      });
      const runPatchRecordRef = `omega://delegated-work-artifact-records/${run.patchCapture.id}`;
      expect(run.record.artifact.patchRefs).toContain(runPatchRecordRef);

      const sqliteStore = await SqliteOmegaDelegatedWorkArtifactStore.open(storePath);
      try {
        const records = await sqliteStore.list();
        expect(records.map((record) => record.id)).toEqual(expect.arrayContaining([
          "sqlite-patch-capture-record",
          "sqlite-patch-comparison-record",
          "sqlite-patch-policy-eval-record",
          run.patchCapture.id,
          run.record.id
        ]));
      } finally {
        sqliteStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("compares stored worker patch captures and persists rollback comparison evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-compare-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
      await store.save({
        id: "patch-base-record",
        artifact: createOmegaWorkerPatchCapture({
          captureId: "patch-base",
          createdAt: "2026-06-01T11:00:00.000Z",
          method: "supplied",
          sessionId: "delegated-work-test-session",
          files: [{ path: "src/a.ts", changeKind: "modified", insertions: 2, deletions: 1 }]
        })
      });
      await store.save({
        id: "patch-candidate-record",
        artifact: createOmegaWorkerPatchCapture({
          captureId: "patch-candidate",
          createdAt: "2026-06-01T11:05:00.000Z",
          method: "supplied",
          sessionId: "delegated-work-test-session",
          files: [{ path: "src/b.ts", changeKind: "added", insertions: 5, deletions: 0 }]
        })
      });

      const compared = await runDelegatedWorkCommand([
        "patch-compare",
        "patch-base-record",
        "patch-candidate-record",
        "--store",
        storePath,
        "--comparison-id",
        "cli-patch-comparison",
        "--record-id",
        "cli-patch-comparison-record",
        "--tag",
        "rollback-review",
        "--json"
      ]);

      expect(compared.comparison).toMatchObject({
        protocol: "omega-worker-patch-comparison/v0",
        comparisonId: "cli-patch-comparison",
        status: "compatible",
        baseCaptureId: "patch-base",
        candidateCaptureId: "patch-candidate",
        metrics: {
          baseFiles: 1,
          candidateFiles: 1,
          commonFiles: 0,
          baseOnlyFiles: 1,
          candidateOnlyFiles: 1,
          divergentFiles: 0
        }
      });
      expect(compared.comparison.evidenceRefs).toEqual([
        "omega://worker-patch-captures/patch-base",
        "omega://worker-patch-captures/patch-candidate",
        "omega://delegated-work-artifact-records/patch-base-record",
        "omega://delegated-work-artifact-records/patch-candidate-record"
      ]);
      expect(compared.record).toMatchObject({
        id: "cli-patch-comparison-record",
        kind: "worker_patch_comparison",
        status: "compatible",
        tags: expect.arrayContaining(["worker-patch-comparison", "rollback", "rollback-review"])
      });

      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        storePath,
        "--kind",
        "worker_patch_comparison",
        "--json"
      ]);
      expect(listed.records.map((record: { id: string }) => record.id)).toContain("cli-patch-comparison-record");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns a non-zero check status when stored worker patch captures diverge", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-compare-check-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
      await store.save({
        id: "patch-base-record",
        artifact: createOmegaWorkerPatchCapture({
          captureId: "patch-base",
          method: "supplied",
          files: [{ path: "src/conflict.ts", changeKind: "modified", insertions: 1, deletions: 0 }]
        })
      });
      await store.save({
        id: "patch-candidate-record",
        artifact: createOmegaWorkerPatchCapture({
          captureId: "patch-candidate",
          method: "supplied",
          files: [{ path: "src/conflict.ts", changeKind: "modified", insertions: 3, deletions: 0 }]
        })
      });

      const compared = await runDelegatedWorkCommand([
        "patch-compare",
        "--base",
        "patch-base-record",
        "--candidate",
        "patch-candidate-record",
        "--store",
        storePath,
        "--record-id",
        "cli-diverged-patch-comparison-record",
        "--check",
        "--json"
      ], 1);

      expect(compared.comparison).toMatchObject({
        status: "diverged",
        metrics: {
          commonFiles: 1,
          divergentFiles: 1,
          insertionDelta: 2
        },
        files: [expect.objectContaining({ path: "src/conflict.ts", status: "changed" })]
      });
      expect(compared.record).toMatchObject({
        id: "cli-diverged-patch-comparison-record",
        kind: "worker_patch_comparison",
        status: "diverged"
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  // OMEGA-QA-056: two captures with the same changed path and the same +1/-0
  // counts but DIFFERENT added text reported status=identical and passed --check.
  it("fails --check when two captures change the same file with different patch content", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-compare-content-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
      const capture = (added: string) => createOmegaWorkerPatchCapture({
        method: "supplied",
        files: [{ path: "feature.txt", changeKind: "modified", insertions: 1, deletions: 1 }],
        diff: [
          "diff --git a/feature.txt b/feature.txt",
          "index df967b9..20f2c67 100644",
          "--- a/feature.txt",
          "+++ b/feature.txt",
          "@@ -1 +1 @@",
          "-base line",
          `+${added}`
        ].join("\n")
      });
      await store.save({ id: "patch-content-base", artifact: capture("candidate A adds an alpha implementation") });
      await store.save({ id: "patch-content-candidate", artifact: capture("candidate B adds a beta implementation!!") });

      const compared = await runDelegatedWorkCommand([
        "patch-compare",
        "patch-content-base",
        "patch-content-candidate",
        "--store",
        storePath,
        "--no-store",
        "--check",
        "--json"
      ], 1);

      expect(compared.comparison).toMatchObject({
        status: "diverged",
        metrics: {
          commonFiles: 1,
          identicalFiles: 0,
          divergentFiles: 1,
          contentDivergentFiles: 1,
          insertionDelta: 0,
          deletionDelta: 0
        },
        files: [expect.objectContaining({ path: "feature.txt", status: "changed", content: "different" })]
      });

      // Same command, same bodies on both sides: back to identical and exit 0.
      await store.save({ id: "patch-content-twin", artifact: capture("candidate A adds an alpha implementation") });
      const same = await runDelegatedWorkCommand([
        "patch-compare",
        "patch-content-base",
        "patch-content-twin",
        "--store",
        storePath,
        "--no-store",
        "--check",
        "--json"
      ], 0);
      expect(same.comparison.status).toBe("identical");
      expect(same.comparison.metrics.contentVerifiedFiles).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  // A gate cannot be satisfied by absence of evidence: captures with no stored
  // diff body may not pass an equality --check.
  it("fails --check when a common file carries no comparable diff body", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-compare-unverified-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
      for (const id of ["patch-nodiff-base", "patch-nodiff-candidate"]) {
        await store.save({
          id,
          artifact: createOmegaWorkerPatchCapture({
            method: "supplied",
            files: [{ path: "feature.txt", changeKind: "modified", insertions: 1, deletions: 1 }]
          })
        });
      }

      const compared = await runDelegatedWorkCommand([
        "patch-compare",
        "patch-nodiff-base",
        "patch-nodiff-candidate",
        "--store",
        storePath,
        "--no-store",
        "--check",
        "--json"
      ], 1);
      expect(compared.comparison.status).toBe("compatible");
      expect(compared.comparison.metrics.contentUnverifiedFiles).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("evaluates stored worker patch captures against patch risk policy thresholds", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-policy-eval-cli-"));
    try {
      const storePath = path.join(tmp, "delegated-work.json");
      const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
      await store.save({
        id: "patch-risk-record",
        artifact: createOmegaWorkerPatchCapture({
          captureId: "patch-risk-capture",
          method: "supplied",
          sessionId: "delegated-work-test-session",
          files: [
            { path: ".env.production", changeKind: "modified", insertions: 1, deletions: 0 },
            { path: "src/large.ts", changeKind: "modified", insertions: 50, deletions: 0 }
          ]
        })
      });

      const evaluated = await runDelegatedWorkCommand([
        "patch-policy-eval",
        "patch-risk-record",
        "--store",
        storePath,
        "--eval-id",
        "cli-patch-policy-eval",
        "--record-id",
        "cli-patch-policy-eval-record",
        "--max-insertions",
        "10",
        "--protected-path",
        ".env*",
        "--check",
        "--json"
      ], 1);

      expect(evaluated.policyEval).toMatchObject({
        protocol: "omega-worker-patch-policy-eval/v0",
        evalId: "cli-patch-policy-eval",
        status: "blocked",
        riskLevel: "critical",
        captureId: "patch-risk-capture",
        metrics: {
          filesChanged: 2,
          insertions: 51,
          protectedPathHits: 1
        }
      });
      expect(evaluated.policyEval.findings.map((finding: { kind: string }) => finding.kind)).toEqual(expect.arrayContaining([
        "insertions_threshold",
        "protected_path_changed",
        "risk_level_threshold"
      ]));
      expect(evaluated.record).toMatchObject({
        id: "cli-patch-policy-eval-record",
        kind: "worker_patch_policy_eval",
        status: "blocked",
        tags: expect.arrayContaining(["worker-patch-policy-eval", "patch-risk"])
      });

      const listed = await runDelegatedWorkCommand([
        "list",
        "--store",
        storePath,
        "--kind",
        "worker_patch_policy_eval",
        "--json"
      ]);
      expect(listed.records.map((record: { id: string }) => record.id)).toContain("cli-patch-policy-eval-record");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("evaluates hosted worker patch captures and saves patch-policy evidence remotely", async () => {
    const patch = createOmegaWorkerPatchCapture({
      captureId: "hosted-patch-policy-capture",
      method: "supplied",
      sessionId: "hosted-patch-policy-session",
      files: [{ path: "src/hosted.ts", changeKind: "modified", insertions: 3, deletions: 0 }]
    });
    const patchRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "hosted-patch-policy-record",
      artifact: patch,
      source: "hosted-test"
    });
    let savedBody: Record<string, unknown> | undefined;
    let server: Server | undefined;
    try {
      server = createServer(async (request, response) => {
        if (request.method === "GET" && request.url === "/delegated-work-artifacts/hosted-patch-policy-record") {
          sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(patchRecord) });
          return;
        }
        if (request.method === "POST" && request.url === "/delegated-work-artifacts") {
          savedBody = await readTestJson(request);
          const body = savedBody as {
            readonly id?: string;
            readonly artifact?: unknown;
            readonly source?: string;
            readonly tags?: readonly string[];
          };
          const savedRecord = createOmegaDelegatedWorkArtifactRecord({
            id: body.id ?? "hosted-patch-policy-eval-record",
            artifact: body.artifact!,
            source: body.source ?? "hosted-test",
            ...(body.tags !== undefined ? { tags: body.tags } : {})
          });
          sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(savedRecord) });
          return;
        }
        sendTestJson(response, 404, { error: "not_found" });
      });
      const serverUrl = await listenTestServer(server);

      const evaluated = await runDelegatedWorkCommand([
        "patch-policy-eval",
        "hosted-patch-policy-record",
        "--server",
        serverUrl,
        "--eval-id",
        "hosted-patch-policy-eval",
        "--record-id",
        "hosted-patch-policy-eval-record",
        "--max-insertions",
        "10",
        "--check",
        "--json"
      ]);

      expect(evaluated).toMatchObject({
        serverUrl,
        policyEval: {
          protocol: "omega-worker-patch-policy-eval/v0",
          evalId: "hosted-patch-policy-eval",
          status: "passed",
          captureId: "hosted-patch-policy-capture"
        },
        record: {
          id: "hosted-patch-policy-eval-record",
          kind: "worker_patch_policy_eval",
          status: "passed"
        }
      });
      expect(savedBody).toMatchObject({
        id: "hosted-patch-policy-eval-record",
        source: "omega-cli:delegated-work-patch-policy-eval",
        tags: expect.arrayContaining(["worker-patch-policy-eval", "patch-risk"]),
        artifact: expect.objectContaining({
          protocol: "omega-worker-patch-policy-eval/v0",
          evalId: "hosted-patch-policy-eval",
          metadata: expect.objectContaining({
            patchRecordId: "hosted-patch-policy-record",
            sessionId: "hosted-patch-policy-session"
          })
        })
      });
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
    }
  });

  it("captures unicode-named files without double-counting (real git)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-capture-unicode-cli-"));
    try {
      await initGitRepoForTest(tmp);
      // CJK names are NFC-stable (no combining marks) so this is not macOS-normalization-flaky.
      await writeFile(path.join(tmp, "日本.ts"), "export const a = 1;\n", "utf8");
      await runGitInTest(tmp, ["add", "-A"]);
      await runGitInTest(tmp, ["commit", "-q", "-m", "base"]);
      await writeFile(path.join(tmp, "日本.ts"), "export const a = 2;\nexport const b = 3;\n", "utf8");
      await writeFile(path.join(tmp, "数据.ts"), "export const c = 1;\n", "utf8");

      const captured = await runDelegatedWorkCommand([
        "patch-capture",
        "--workspace",
        tmp,
        "--no-store",
        "--json"
      ]);
      const files = captured.capture.files as { path: string }[];
      const paths = files.map((file) => file.path);
      expect(captured.capture.stats.filesChanged).toBe(2);
      expect(files).toHaveLength(2);
      expect(paths).toContain("日本.ts");
      expect(paths).toContain("数据.ts");
      // No octal-mangled phantom duplicate records.
      expect(paths.some((file) => file.includes("\\3") || file.includes("\\346"))).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reports an empty capture when the worker made no changes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-patch-capture-empty-cli-"));
    try {
      await initGitRepoForTest(tmp);
      await writeFile(path.join(tmp, "keep.ts"), "export const keep = 1;\n", "utf8");
      await runGitInTest(tmp, ["add", "-A"]);
      await runGitInTest(tmp, ["commit", "-q", "-m", "base"]);

      const captured = await runDelegatedWorkCommand([
        "patch-capture",
        "--workspace",
        tmp,
        "--no-store",
        "--json"
      ]);
      expect(captured.capture.status).toBe("empty");
      expect(captured.capture.stats.filesChanged).toBe(0);
      expect(captured.record).toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("captures a worker patch during delegated-work run and threads patchRefs into the session", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-run-capture-patch-cli-"));
    try {
      await initGitRepoForTest(tmp);
      await writeFile(path.join(tmp, "seed.ts"), "export const seed = 1;\n", "utf8");
      await runGitInTest(tmp, ["add", "-A"]);
      await runGitInTest(tmp, ["commit", "-q", "-m", "base"]);

      const subagentStorePath = path.join(tmp, "subagent-sessions.json");
      const storePath = path.join(tmp, "delegated-work.json");
      // The worker writes a new file into its workspace (a real file mutation).
      const run = await runDelegatedWorkCommand([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        "require('fs').writeFileSync('worker-output.ts','export const built = 1;\\n')",
        "--task",
        "Build a file and produce a captured patch.",
        "--cwd",
        tmp,
        "--capture-patch",
        "--subagent-session-store",
        subagentStorePath,
        "--store",
        storePath,
        "--json"
      ]);

      expect(run.subagentSession.status).toBe("succeeded");
      expect(run.patchCapture).toMatchObject({
        kind: "worker_patch_capture",
        status: "captured"
      });
      const patchRecordRef = `omega://delegated-work-artifact-records/${run.patchCapture.id}`;
      expect(run.record.artifact.patchRefs).toContain(patchRecordRef);
      expect(run.record.artifact.evidenceRefs).toContain(patchRecordRef);

      // The patch capture record exists in the same ledger and names the worker's new file.
      const fetched = await runDelegatedWorkCommand(["get", run.patchCapture.id, "--store", storePath, "--json"]);
      const fetchedFiles = fetched.record.artifact.files as { path: string }[];
      expect(fetchedFiles.some((file) => file.path === "worker-output.ts")).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runDelegatedWorkCommand(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const { delegatedWork } = await import("./index.js");
    const code = await delegatedWork(args);
    expect(code, chunks.join("")).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function waitForCondition<T>(read: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition was not met within ${timeoutMs}ms.`);
}

async function runSubagentCommand(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const { subagent } = await import("./index.js");
    const code = await subagent(args);
    expect(code).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function appendCliInteractiveDelivery(
  store: FileAgentMailboxStore,
  id: string,
  sequence: number,
  from: string,
  to: string,
  intent: "delegation" | "status" | "request" | "response",
  kind: string,
  artifactRef?: string
): Promise<void> {
  const delivery = await store.appendDelivery({
    id,
    sessionId: "cli-interactive-worker-session",
    sequence,
    threadId: "thread:cli-interactive-worker",
    message: {
      id: `msg-${id}`,
      from: { id: from, kind: from.startsWith("agent:worker") ? "subagent" : "agent" },
      to: { id: to, kind: to.startsWith("agent:worker") ? "subagent" : "agent" },
      intent,
      content: `${kind} turn`,
      artifactRefs: artifactRef !== undefined ? [artifactRef] : [],
      timestamp: `2026-06-01T13:03:0${sequence}.000Z`,
      metadata: { workerTurnKind: kind }
    },
    requiresAck: true,
    evidenceRefs: [`proof:${id}`]
  });
  await store.acknowledgeDelivery(delivery.id, {
    by: { id: to, kind: to.startsWith("agent:worker") ? "subagent" : "agent" },
    status: "handled",
    evidenceRefs: [`proof:ack:${id}`]
  });
}

async function createControlReadyWorkerRuntimeAdmission(
  root: string,
  input: {
    readonly runtimeId: string;
    readonly admissionId: string;
    readonly sessionId: string;
    readonly evalId: string;
    readonly adapterId: string;
    readonly task: string;
    readonly resultPrefix: string;
  }
) {
  const controlFilePath = `.omega/worker-control/${input.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`;
  const contract = createOmegaWorkerRuntimeContract({
    runtimeId: input.runtimeId,
    createdAt: "2026-06-01T13:30:00.000Z",
    name: "Control Ready Auto Admission Runtime",
    command: process.execPath,
    args: [
      "-e",
      [
        "const fs=require('fs');",
        "const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));",
        "process.stdin.on('data', () => {});",
        "process.stdin.on('end', async () => {",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'Need supervisor route?',evidenceRefs:['proof:auto-admission-question']}));",
        "let answer='';",
        `if(!control){ console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:${JSON.stringify(input.resultPrefix)}+':no-control',evidenceRefs:['proof:auto-admission-result'],artifactRefs:['artifact:auto-admission-result']})); return; }`,
        "for(let i=0;i<80;i++){",
        "if(fs.existsSync(control)){",
        "const text=fs.readFileSync(control,'utf8').trim();",
        "if(text){ const lines=text.split(/\\r?\\n/).filter(Boolean); answer=JSON.parse(lines[lines.length-1]).content; break; }",
        "}",
        "await sleep(25);",
        "}",
        `console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:${JSON.stringify(input.resultPrefix)}+':'+answer,evidenceRefs:['proof:auto-admission-result'],artifactRefs:['artifact:auto-admission-result']}));`,
        "});"
      ].join("")
    ],
    taskDelivery: "stdin",
    capabilityRefs: ["code_edit", "shell"]
  });
  const session = await runOmegaWorkerRuntimeSession(contract, {
    task: input.task,
    sandbox: new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: true
    }),
    sessionId: input.sessionId,
    controlFilePath,
    supervisorAnswers: [
      {
        content: "approved-auto-route",
        evidenceRefs: ["proof:auto-admission-answer"]
      }
    ],
    evidenceRefs: ["proof:auto-admission-session"]
  });
  const evaluation = evaluateOmegaWorkerRuntimeSession(session, {
    evalId: input.evalId,
    evaluatedAt: "2026-06-01T13:30:10.000Z",
    minimumScore: 0.9,
    requireControlAnswer: true,
    requireAnsweredQuestions: true
  });
  return createOmegaWorkerRuntimeAdmission({
    admissionId: input.admissionId,
    generatedAt: "2026-06-01T13:30:20.000Z",
    contract,
    session,
    evaluation,
    adapterOptions: {
      adapterId: input.adapterId,
      roles: ["implementer"],
      capabilityRefs: ["code_edit", "shell"]
    }
  });
}

async function listenTestServer(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function closeTestServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function startDeterministicCodeWorkerProvider(): Promise<{
  readonly server: Server;
  readonly baseUrl: string;
  skepticCalls(): number;
}> {
  let skepticCalls = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      sendTestJson(response, 404, { error: "not_found" });
      return;
    }
    const body = await readTestJson(request);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const latest = messages.at(-1);
    const prompt = latest && typeof latest === "object" && latest !== null && typeof (latest as { content?: unknown }).content === "string"
      ? (latest as { content: string }).content
      : "";
    const content = prompt.includes("You are an ADVERSARIAL VERIFIER")
      ? (skepticCalls += 1, "VERDICT: CORRECT")
      : "Deterministic native code-worker fixture completed the assigned task.";
    if (body.stream === true) {
      response.statusCode = 200;
      response.setHeader("content-type", "text/event-stream");
      response.end([
        `data: ${JSON.stringify({
          id: "deterministic-code-worker-fixture",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }]
        })}`,
        "data: [DONE]",
        ""
      ].join("\n\n"));
      return;
    }
    sendTestJson(response, 200, {
      id: "deterministic-code-worker-fixture",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }]
    });
  });
  return {
    server,
    baseUrl: `${await listenTestServer(server)}/v1`,
    skepticCalls: () => skepticCalls
  };
}

async function readTestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) {
    return {};
  }
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) {
    throw new Error("Expected JSON object request body.");
  }
  return parsed;
}

function sendTestJson(response: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json");
  response.end(`${JSON.stringify(body)}\n`);
}

function sendTestSseEvent(response: ServerResponse, id: string, event: string, body: Record<string, unknown>): void {
  response.write(`id: ${id}\n`);
  response.write(`event: ${event}\n`);
  response.write(`data: ${JSON.stringify(body)}\n\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
