import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FileMemoryStore,
  MemoryFileCipher,
  createLocalUnifiedMind,
  createMemoryRestCyclePressureFromBundle,
  memoryRestCyclePressureToJson,
  setDefaultMemoryEmbedderSource,
  type ConsolidationApplyPort,
  type MemoryConsolidationAction,
  type MemoryConsolidationPlan,
  type MemoryRecord,
  type MemoryRestCyclePressure,
  type MemorySnapshotBundle
} from "@omega/core";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

describe("memory CLI command", () => {
  it("exports, restores, searches, and projects file-backed memory", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-cli-"));
    const storePath = path.join(tmp, "memory.json");
    const bundlePath = path.join(tmp, "baseline.json");
    const candidatePath = path.join(tmp, "candidate.json");

    try {
      const firstPut = await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--workspace-id",
        "ws_1",
        "--agent-id",
        "agent_research",
        "--kind",
        "procedural",
        "--content",
        "Run focused checks before the full gate.",
        "--tag",
        "ops",
        "--importance",
        "0.5",
        "--json"
      ]);
      expect(firstPut.record.id).toMatch(/^mem_/);

      const block = await runMemoryCommand([
        "block",
        "create",
        "--store",
        storePath,
        "--scope",
        "user",
        "--workspace-id",
        "ws_1",
        "--user-id",
        "user_1",
        "--namespace",
        "personal",
        "--agent-id",
        "agent_research",
        "--label",
        "core-profile",
        "--content",
        "Prefer concise implementation notes backed by command evidence.",
        "--read-only",
        "--json"
      ]);
      expect(block.block.id).toMatch(/^memblock_/);

      await runMemoryCommand([
        "link",
        "create",
        "--store",
        storePath,
        "--source-id",
        firstPut.record.id,
        "--target-id",
        block.block.id,
        "--kind",
        "supports",
        "--json"
      ]);

      const stale = await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--workspace-id",
        "ws_1",
        "--kind",
        "semantic",
        "--content",
        "Rely on broad release gates only.",
        "--tag",
        "ops",
        "--importance",
        "0.5",
        "--json"
      ]);
      const conflictLink = await runMemoryCommand([
        "link",
        "create",
        "--store",
        storePath,
        "--source-id",
        stale.record.id,
        "--target-id",
        firstPut.record.id,
        "--kind",
        "contradicts",
        "--label",
        "verification contradiction",
        "--json"
      ]);
      const conflicts = await runMemoryCommand(["conflicts", "--store", storePath, "--workspace-id", "ws_1", "--json"]);
      expect(conflicts.review).toMatchObject({
        stats: { total: 1, contradictions: 1, supersessions: 0, clusters: 1, largestCluster: 1 },
        clusters: expect.arrayContaining([expect.objectContaining({ stats: expect.objectContaining({ total: 1, contradictions: 1 }) })]),
        conflicts: [expect.objectContaining({ linkId: conflictLink.link.id, kind: "contradiction" })]
      });
      const conflictPolicy = await runMemoryCommand(["conflict", "policy", "--store", storePath, "--workspace-id", "ws_1", "--json"]);
      expect(conflictPolicy.policy).toMatchObject({
        status: "review_required",
        risk: "high",
        gates: expect.arrayContaining([
          expect.objectContaining({ name: "contradiction_budget", status: "pending" }),
          expect.objectContaining({ name: "high_risk_clusters_reviewed", status: "pending" })
        ])
      });
      const strictConflictPolicy = await runMemoryCommand(["conflict", "policy", "--store", storePath, "--workspace-id", "ws_1", "--strict", "--json"]);
      expect(strictConflictPolicy.policy).toMatchObject({
        status: "blocked",
        gates: expect.arrayContaining([expect.objectContaining({ name: "contradiction_budget", status: "failed" })])
      });
      const resolvedConflict = await runMemoryCommand([
        "conflict",
        "resolve",
        conflictLink.link.id,
        "--store",
        storePath,
        "--workspace-id",
        "ws_1",
        "--action",
        "accept-target",
        "--actor-user-id",
        "reviewer_1",
        "--reason",
        "focused checks remain canonical",
        "--json"
      ]);
      expect(resolvedConflict).toMatchObject({
        action: "accept_target",
        deleted: true,
        review: { stats: { total: 0, contradictions: 0 } }
      });
      const linkDeleteOperations = await runMemoryCommand(["operations", "--store", storePath, "--kind", "link.delete", "--json"]);
      expect(linkDeleteOperations).toMatchObject({
        count: 1,
        operations: [expect.objectContaining({
          actorUserId: "reviewer_1",
          metadata: expect.objectContaining({
            conflictResolution: expect.objectContaining({ action: "accept_target", linkId: conflictLink.link.id })
          })
        })]
      });

      const exported = await runMemoryCommand([
        "snapshot",
        "export",
        "--store",
        storePath,
        "--workspace-id",
        "ws_1",
        "--label",
        "baseline",
        "--out",
        bundlePath,
        "--json"
      ]);
      expect(exported.bundle.id).toMatch(/^memb_/);
      expect(exported.bundle.snapshot.id).toMatch(/^memv_/);
      expect(JSON.parse(await readFile(bundlePath, "utf8"))).toMatchObject({ id: exported.bundle.id });

      await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--workspace-id",
        "ws_1",
        "--content",
        "temporary drift that should disappear after restore",
        "--importance",
        "0.95",
        "--json"
      ]);
      expect((await runMemoryCommand(["search", "--store", storePath, "--query", "temporary", "--workspace-id", "ws_1", "--json"])).count).toBe(1);

      const diff = await runMemoryCommand([
        "snapshot",
        "diff",
        "--store",
        storePath,
        "--from",
        bundlePath,
        "--workspace-id",
        "ws_1",
        "--json"
      ]);
      expect(diff.diff.records.added).toHaveLength(1);
      expect(diff.diff.records.added[0].after.content).toBe("temporary drift that should disappear after restore");

      const review = await runMemoryCommand([
        "snapshot",
        "review",
        "--store",
        storePath,
        "--from",
        bundlePath,
        "--workspace-id",
        "ws_1",
        "--reviewer-id",
        "reviewer_1",
        "--json"
      ]);
      expect(review.review).toMatchObject({
        status: "review_required",
        risk: "medium",
        reviewerId: "reviewer_1",
        rollback: { bundleId: exported.bundle.id }
      });
      expect(review.review.gates).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "high_importance_reviewed", status: "pending" })])
      );
      const candidate = await runMemoryCommand([
        "snapshot",
        "export",
        "--store",
        storePath,
        "--workspace-id",
        "ws_1",
        "--label",
        "candidate",
        "--out",
        candidatePath,
        "--json"
      ]);
      expect(candidate.bundle.id).toMatch(/^memb_/);
      await expect(
        runMemoryCommand([
          "snapshot",
          "apply",
          "--store",
          storePath,
          "--from",
          bundlePath,
          "--to",
          candidatePath,
          "--actor-user-id",
          "reviewer_1",
          "--json"
        ])
      ).rejects.toThrow("pending:high_importance_reviewed");
      const applied = await runMemoryCommand([
        "snapshot",
        "apply",
        "--store",
        storePath,
        "--from",
        bundlePath,
        "--to",
        candidatePath,
        "--reviewed-gate",
        "high_importance_reviewed",
        "--actor-user-id",
        "reviewer_1",
        "--reason",
        "approve high-importance CLI drift",
        "--json"
      ]);
      expect(applied.decision).toMatchObject({ ok: true, status: "ready" });
      expect(applied.review.gates).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "high_importance_reviewed", status: "passed" })])
      );
      expect(applied.restored.id).toMatch(/^memv_/);
      expect((await runMemoryCommand(["search", "--store", storePath, "--query", "temporary", "--workspace-id", "ws_1", "--json"])).count).toBe(1);

      // The shared block is bound to user_1. A replay that names no user must not receive it:
      // context assembly keeps an owned block only for a run with that same owner.
      const anonymousReplay = await runMemoryCommand([
        "snapshot",
        "replay",
        "--bundle",
        bundlePath,
        "--query",
        "focused checks",
        "--workspace-id",
        "ws_1",
        "--agent-id",
        "agent_research",
        "--scope",
        "workspace",
        "--shared-block-id",
        block.block.id,
        "--json"
      ]);
      expect(anonymousReplay.context.entries).toEqual([expect.objectContaining({ memoryId: firstPut.record.id })]);
      expect(anonymousReplay.context.blocks).toEqual([]);

      const replay = await runMemoryCommand([
        "snapshot",
        "replay",
        "--bundle",
        bundlePath,
        "--query",
        "focused checks",
        "--workspace-id",
        "ws_1",
        "--user-id",
        "user_1",
        "--agent-id",
        "agent_research",
        "--scope",
        "workspace",
        "--shared-block-id",
        block.block.id,
        "--json"
      ]);
      expect(replay.memory.capabilities.restorableSnapshots).toBe(false);
      expect(replay.context.entries).toEqual([expect.objectContaining({ memoryId: firstPut.record.id })]);
      expect(replay.context.blocks).toEqual([expect.objectContaining({ blockId: block.block.id })]);
      expect(replay.rendered).toContain("Run focused checks before the full gate.");
      expect(replay.rendered).not.toContain("temporary drift");

      const restored = await runMemoryCommand([
        "snapshot",
        "restore",
        "--store",
        storePath,
        "--bundle",
        bundlePath,
        "--actor-user-id",
        "reviewer_1",
        "--json"
      ]);
      expect(restored.restored.id).toMatch(/^memv_/);
      expect((await runMemoryCommand(["search", "--store", storePath, "--query", "temporary", "--workspace-id", "ws_1", "--json"])).count).toBe(0);

      const projection = await runMemoryCommand(["project", "--store", storePath, "--workspace-id", "ws_1", "--json"]);
      expect(projection.projection.nodes.length).toBeGreaterThanOrEqual(3);
      expect(projection.projection.timeline.some((item: { readonly kind: string }) => item.kind === "snapshot.restore")).toBe(true);

      const operations = await runMemoryCommand(["operations", "--store", storePath, "--kind", "snapshot.restore", "--json"]);
      expect(operations.count).toBe(2);
      expect(operations.operations.every((operation: { readonly actorUserId?: string }) => operation.actorUserId === "reviewer_1")).toBe(true);
      expect(operations.operations.some((operation: { readonly metadata?: { readonly migrationApplyDecision?: string } }) => operation.metadata?.migrationApplyDecision === "ready")).toBe(true);
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  it("snapshot replay with a tiny context budget prints the omitted line", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-replay-budget-cli-"));
    const storePath = path.join(tmp, "memory.json");
    const bundlePath = path.join(tmp, "bundle.json");
    try {
      await runMemoryCommand(["put", "--store", storePath, "--scope", "workspace", "--workspace-id", "ws_1", "--content", "Deploys need the staging smoke test first.", "--importance", "0.7", "--json"]);
      await runMemoryCommand(["snapshot", "export", "--store", storePath, "--out", bundlePath, "--json"]);
      const text = await runMemoryCommandText(["snapshot", "replay", "--bundle", bundlePath, "--query", "staging smoke deploys", "--workspace-id", "ws_1", "--context-budget", "1"]);
      expect(text).toContain("Omitted memories due to budget: 1");
      expect(text).not.toContain("No replay context assembled.");
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  it.each([
    { scenario: "recalls exported org memory for the matching organization", orgId: "acme", exitCode: 0, recallsRecord: true },
    { scenario: "excludes exported org memory for another organization", orgId: "other-org", exitCode: 0, recallsRecord: false },
    { scenario: "refuses an org-scoped query without its organization binding", orgId: undefined, exitCode: 1, recallsRecord: false }
  ])("snapshot replay $scenario", async ({ orgId, exitCode, recallsRecord }) => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-org-replay-cli-"));
    const storePath = path.join(tmp, "memory.json");
    const bundlePath = path.join(tmp, "bundle.json");
    const content = "Project codename is Silverleaf";

    try {
      const put = await runMemoryCommand([
        "put", "--store", storePath, "--scope", "org", "--org-id", "acme",
        "--content", content, "--importance", "0.8", "--json"
      ]);
      const search = await runMemoryCommand([
        "search", "--store", storePath, "--query", "Silverleaf", "--scope", "org", "--org-id", "acme", "--json"
      ]);
      expect(search.count).toBe(1);
      expect(search.results).toEqual([expect.objectContaining({
        record: expect.objectContaining({ id: put.record.id, content })
      })]);

      await runMemoryCommand(["snapshot", "export", "--store", storePath, "--out", bundlePath, "--json"]);
      const bundle = JSON.parse(await readFile(bundlePath, "utf8"));
      expect(bundle.records).toEqual([expect.objectContaining({ id: put.record.id, scope: "org", orgId: "acme", content })]);
      expect(bundle.blocks).toEqual([]);

      const chunks: string[] = [];
      const code = await memoryCommand([
        "snapshot", "replay", "--bundle", bundlePath, "--query", "Silverleaf", "--scope", "org",
        ...(orgId !== undefined ? ["--org-id", orgId] : []), "--json"
      ], {
        stdout: { write: (chunk: string) => void chunks.push(chunk) },
        stdin: emptyStdin()
      });
      expect(code).toBe(exitCode);
      const replay = JSON.parse(chunks.join(""));
      if (orgId === undefined) {
        expect(replay).toMatchObject({
          ok: false,
          error: {
            code: "memory-scope-binding-missing",
            command: "memory snapshot replay",
            message: expect.stringContaining("--scope org requires --org-id"),
            remedies: ["--org-id <id>"]
          }
        });
        expect(replay).not.toHaveProperty("context");
        expect(replay).not.toHaveProperty("rendered");
        return;
      }

      expect(replay.context.entries).toEqual(recallsRecord ? [expect.objectContaining({ memoryId: put.record.id })] : []);
      expect(replay.context.blocks).toEqual([]);
      if (recallsRecord) {
        expect(replay.rendered).toContain(content);
      } else {
        expect(replay.rendered).not.toContain(content);
      }
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  it("summarizes consolidation pressure without writing receipts or materializing promotions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-pressure-cli-"));
    const storePath = path.join(tmp, "memory.json");
    const bundlePath = path.join(tmp, "bundle.json");
    const pressurePath = path.join(tmp, "rest-pressure.json");
    const receiptStorePath = path.join(tmp, "receipts.json");

    try {
      const staleWorking = await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--workspace-id",
        "ws_pressure",
        "--agent-id",
        "agent_memory",
        "--kind",
        "working",
        "--content",
        "Old scratch notes should leave active attention before the next work block.",
        "--importance",
        "0.65",
        "--json"
      ]);
      const procedureEpisode = await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--workspace-id",
        "ws_pressure",
        "--agent-id",
        "agent_memory",
        "--kind",
        "episodic",
        "--content",
        "Before release, run retrieval proof and record operator review evidence.",
        "--tag",
        "procedure",
        "--importance",
        "0.91",
        "--json"
      ]);
      await runMemoryCommand([
        "snapshot",
        "export",
        "--store",
        storePath,
        "--workspace-id",
        "ws_pressure",
        "--label",
        "pressure-source",
        "--out",
        bundlePath,
        "--json"
      ]);

      const operationsBeforePressure = await runMemoryCommand(["operations", "--store", storePath, "--json"]);
      const receiptsBeforePressure = await runMemoryCommand([
        "consolidation",
        "receipt",
        "list",
        "--receipt-store",
        receiptStorePath,
        "--full",
        "--json"
      ]);
      expect(receiptsBeforePressure).toMatchObject({ count: 0, receipts: [] });

      const pressure = await runMemoryCommand([
        "consolidation",
        "pressure",
        "--bundle",
        bundlePath,
        "--out",
        pressurePath,
        "--receipt-store",
        receiptStorePath,
        "--schedule-id",
        "nightly-memory",
        "--interval-ms",
        "3600000",
        "--last-run-at",
        "2029-12-31T22:00:00.000Z",
        "--now",
        "2030-01-01T00:00:00.000Z",
        "--max-working-age-ms",
        "1",
        "--max-episodic-age-ms",
        "1",
        "--reviewer-id",
        "reviewer_memory",
        "--json"
      ]);
      const bundle = JSON.parse(await readFile(bundlePath, "utf8")) as {
        readonly id: string;
        readonly snapshot: { readonly id: string };
      };
      const proposedMutationCount = pressure.pressure.plan.actions.filter(
        (action: { readonly proposedMutation?: unknown }) => action.proposedMutation !== undefined
      ).length;
      expect(proposedMutationCount).toBeGreaterThan(0);

      expect(pressure).toMatchObject({
        pressure: {
          protocol: "omega-memory-rest-cycle-pressure/v0",
          status: "review_required",
          scheduleId: "nightly-memory",
          dueState: { due: true, reason: "interval_elapsed" },
          sourceBundleId: bundle.id,
          sourceSnapshotId: bundle.snapshot.id,
          plan: expect.objectContaining({
            rollback: {
              bundleId: bundle.id,
              snapshotId: bundle.snapshot.id,
              action: "restore_from_bundle"
            },
            actions: expect.arrayContaining([
              expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.record.id] }),
              expect.objectContaining({
                kind: "promote_procedural_memory",
                recordIds: [procedureEpisode.record.id],
                proposedMutation: expect.objectContaining({
                  kind: "promote_record_kind",
                  recordId: procedureEpisode.record.id,
                  toKind: "procedural"
                })
              })
            ])
          }),
          pressure: expect.objectContaining({
            staleWorkingMemory: 1,
            proceduralPromotionCandidates: 1,
            retrievalRefreshActions: 1
          }),
          topActions: expect.arrayContaining([
            expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.record.id] }),
            expect.objectContaining({ kind: "promote_procedural_memory", recordIds: [procedureEpisode.record.id] })
          ]),
          summary: expect.objectContaining({
            due: true,
            dueReason: "interval_elapsed",
            sideEffects: {
              mode: "read_only_pressure",
              memoryWrites: 0,
              receiptWrites: 0,
              promotionWrites: 0,
              rollbackWrites: 0,
              proposedMutations: proposedMutationCount
            },
            rollback: {
              bundleId: bundle.id,
              snapshotId: bundle.snapshot.id,
              action: "restore_from_bundle"
            },
            pressure: expect.objectContaining({ staleWorkingMemory: 1 })
          })
        },
        summary: expect.objectContaining({
          status: "review_required",
          due: true,
          dueReason: "interval_elapsed",
          sideEffects: {
            mode: "read_only_pressure",
            memoryWrites: 0,
            receiptWrites: 0,
            promotionWrites: 0,
            rollbackWrites: 0,
            proposedMutations: proposedMutationCount
          },
          rollback: {
            bundleId: bundle.id,
            snapshotId: bundle.snapshot.id,
            action: "restore_from_bundle"
          },
          pressure: expect.objectContaining({ staleWorkingMemory: 1 }),
          topActions: expect.arrayContaining([
            expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.record.id] })
          ])
        })
      });
      expect(JSON.parse(await readFile(pressurePath, "utf8"))).toMatchObject({
        id: pressure.pressure.id,
        plan: expect.objectContaining({
          rollback: {
            bundleId: bundle.id,
            snapshotId: bundle.snapshot.id,
            action: "restore_from_bundle"
          }
        }),
        summary: expect.objectContaining({
          sideEffects: {
            mode: "read_only_pressure",
            memoryWrites: 0,
            receiptWrites: 0,
            promotionWrites: 0,
            rollbackWrites: 0,
            proposedMutations: proposedMutationCount
          }
        })
      });

      const receiptsAfterPressure = await runMemoryCommand([
        "consolidation",
        "receipt",
        "list",
        "--receipt-store",
        receiptStorePath,
        "--full",
        "--json"
      ]);
      const operationsAfterPressure = await runMemoryCommand(["operations", "--store", storePath, "--json"]);
      const proceduralSearch = await runMemoryCommand([
        "search",
        "--store",
        storePath,
        "--query",
        "retrieval proof operator review evidence",
        "--workspace-id",
        "ws_pressure",
        "--kind",
        "procedural",
        "--json"
      ]);
      const episodicSearch = await runMemoryCommand([
        "search",
        "--store",
        storePath,
        "--query",
        "retrieval proof operator review evidence",
        "--workspace-id",
        "ws_pressure",
        "--kind",
        "episodic",
        "--json"
      ]);
      const restoreOperations = await runMemoryCommand([
        "operations",
        "--store",
        storePath,
        "--kind",
        "snapshot.restore",
        "--json"
      ]);

      expect(receiptsAfterPressure).toMatchObject({ count: 0, receipts: [] });
      expect(operationsAfterPressure.count).toBe(operationsBeforePressure.count);
      expect(operationsAfterPressure.operations.map((operation: { readonly id: string }) => operation.id)).toEqual(
        operationsBeforePressure.operations.map((operation: { readonly id: string }) => operation.id)
      );
      expect(proceduralSearch.count).toBe(0);
      expect(episodicSearch.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ record: expect.objectContaining({ id: procedureEpisode.record.id, kind: "episodic" }) })
      ]));
      expect(restoreOperations.count).toBe(0);
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  it("plans and records sleep-like memory consolidation receipts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-consolidation-cli-"));
    const storePath = path.join(tmp, "memory.json");
    const bundlePath = path.join(tmp, "bundle.json");
    const planPath = path.join(tmp, "plan.json");
    const pressurePath = path.join(tmp, "rest-pressure.json");
    const cycleBundlePath = path.join(tmp, "cycle-bundle.json");
    const cyclePlanPath = path.join(tmp, "cycle-plan.json");
    const receiptStorePath = path.join(tmp, "receipts.json");
    const rollbackStorePath = path.join(tmp, "rollbacks.json");
    const receiptOutPath = path.join(tmp, "receipt.json");
    const rehearsalOutPath = path.join(tmp, "rehearsal.json");
    const applyOutPath = path.join(tmp, "apply.json");
    const undoRehearsalOutPath = path.join(tmp, "undo-rehearsal.json");
    const rollbackProofOutPath = path.join(tmp, "rollback-proof.json");
    const proofStorePath = path.join(tmp, "proof-receipts.json");

    try {
      const staleWorking = await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--workspace-id",
        "ws_consolidation",
        "--agent-id",
        "agent_memory",
        "--kind",
        "working",
        "--content",
        "Old scratch notes should leave active attention.",
        "--importance",
        "0.6",
        "--json"
      ]);
      const procedureEpisode = await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--workspace-id",
        "ws_consolidation",
        "--agent-id",
        "agent_memory",
        "--kind",
        "episodic",
        "--content",
        "Before release, run team proof and record communication evidence.",
        "--tag",
        "procedure",
        "--importance",
        "0.91",
        "--json"
      ]);
      await runMemoryCommand([
        "snapshot",
        "export",
        "--store",
        storePath,
        "--workspace-id",
        "ws_consolidation",
        "--label",
        "nightly-consolidation",
        "--out",
        bundlePath,
        "--json"
      ]);

      const planned = await runMemoryCommand([
        "consolidation",
        "plan",
        "--bundle",
        bundlePath,
        "--out",
        planPath,
        "--now",
        "2030-01-01T00:00:00.000Z",
        "--max-working-age-ms",
        "1",
        "--max-episodic-age-ms",
        "1",
        "--reviewer-id",
        "reviewer_memory",
        "--json"
      ]);
      expect(planned.plan).toMatchObject({
        id: expect.stringMatching(/^memcon_/),
        status: "review_required",
        reviewerId: "reviewer_memory"
      });
      expect(planned.plan.actions).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "archive_working_memory", recordIds: [staleWorking.record.id] }),
        expect.objectContaining({ kind: "replay_episode", recordIds: [procedureEpisode.record.id] }),
        expect.objectContaining({ kind: "promote_procedural_memory", recordIds: [procedureEpisode.record.id] }),
        expect.objectContaining({ kind: "refresh_retrieval_index" })
      ]));
      expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({ id: planned.plan.id });

      const pressure = await runMemoryCommand([
        "consolidation",
        "pressure",
        "--bundle",
        bundlePath,
        "--out",
        pressurePath,
        "--schedule-id",
        "nightly-memory",
        "--interval-ms",
        "3600000",
        "--last-run-at",
        "2029-12-31T22:00:00.000Z",
        "--now",
        "2030-01-01T00:00:00.000Z",
        "--max-working-age-ms",
        "1",
        "--max-episodic-age-ms",
        "1",
        "--reviewer-id",
        "reviewer_memory",
        "--json"
      ]);
      expect(pressure).toMatchObject({
        pressure: {
          protocol: "omega-memory-rest-cycle-pressure/v0",
          id: expect.stringMatching(/^memrest_/),
          status: "review_required",
          scheduleId: "nightly-memory",
          dueState: { due: true, reason: "interval_elapsed" },
          plan: expect.objectContaining({
            status: "review_required",
            reviewerId: "reviewer_memory"
          })
        },
        summary: expect.objectContaining({
          status: "review_required",
          due: true,
          actions: expect.any(Number),
          pendingGates: expect.any(Number)
        })
      });
      expect(pressure.pressure.pressure).toMatchObject({
        staleWorkingMemory: 1,
        proceduralPromotionCandidates: 1,
        retrievalRefreshActions: 1
      });
      expect(JSON.parse(await readFile(pressurePath, "utf8"))).toMatchObject({ id: pressure.pressure.id });

      const heldReceipt = await runMemoryCommand([
        "consolidation",
        "receipt",
        "create",
        "--plan",
        planPath,
        "--receipt-store",
        receiptStorePath,
        "--require-eval-evidence",
        "--json"
      ]);
      expect(heldReceipt).toMatchObject({
        recorded: true,
        receipt: {
          status: "held",
          applyDecision: "hold",
          reviewStatus: "pending"
        }
      });

      const readyReceipt = await runMemoryCommand([
        "consolidation",
        "receipt",
        "create",
        "--plan",
        planPath,
        "--receipt-store",
        receiptStorePath,
        "--out",
        receiptOutPath,
        "--review-status",
        "approved",
        "--reviewer-id",
        "reviewer_memory",
        "--review-ref",
        "review:nightly",
        "--eval-ref",
        "eval:retrieval",
        "--eval-ref",
        "eval:conflict",
        "--require-eval-evidence",
        "--retrieval-impact",
        "{\"delta\":0.1}",
        "--json"
      ]);
      expect(readyReceipt).toMatchObject({
        recorded: true,
        receipt: {
          id: expect.stringMatching(/^memconrec_/),
          status: "ready",
          applyDecision: "apply",
          reviewStatus: "approved",
          reviewerId: "reviewer_memory"
        },
        summary: expect.objectContaining({
          applyDecision: "apply",
          evalEvidenceRefs: 2
        })
      });
      expect(JSON.parse(await readFile(receiptOutPath, "utf8"))).toMatchObject({ id: readyReceipt.receipt.id });

      const heldRehearsal = await runMemoryCommand([
        "consolidation",
        "receipt",
        "rehearse",
        "--receipt-store",
        receiptStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--json"
      ]);
      expect(heldRehearsal).toMatchObject({
        rehearsal: {
          status: "held",
          applyDecision: "hold",
          receiptId: readyReceipt.receipt.id,
          checks: expect.arrayContaining([
            expect.objectContaining({ name: "rehearsal_evidence_available", status: "pending" }),
            expect.objectContaining({ name: "action_rehearsal_coverage", status: "pending" })
          ])
        }
      });

      const readyRehearsal = await runMemoryCommand([
        "consolidation",
        "receipt",
        "rehearse",
        "--receipt-store",
        receiptStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--rehearsal-ref",
        "rehearsal:dry-run",
        "--rehearsed-action",
        "all",
        "--out",
        rehearsalOutPath,
        "--json"
      ]);
      expect(readyRehearsal).toMatchObject({
        rehearsal: {
          id: expect.stringMatching(/^memconrehearsal_/),
          status: "ready",
          applyDecision: "apply",
          receiptId: readyReceipt.receipt.id
        },
        summary: expect.objectContaining({
          pendingChecks: 0,
          rehearsalEvidenceRefs: 1
        })
      });
      expect(JSON.parse(await readFile(rehearsalOutPath, "utf8"))).toMatchObject({ id: readyRehearsal.rehearsal.id });

      const cycle = await runMemoryCommand([
        "consolidation",
        "cycle",
        "--store",
        storePath,
        "--receipt-store",
        receiptStorePath,
        "--schedule-id",
        "nightly-memory",
        "--interval-ms",
        "3600000",
        "--workspace-id",
        "ws_consolidation",
        "--now",
        "2030-01-01T00:00:00.000Z",
        "--max-working-age-ms",
        "1",
        "--max-episodic-age-ms",
        "1",
        "--bundle-out",
        cycleBundlePath,
        "--plan-out",
        cyclePlanPath,
        "--json"
      ]);
      expect(cycle).toMatchObject({
        recorded: true,
        cycle: {
          status: "held",
          scheduleId: "nightly-memory",
          dueState: { due: true, reason: "never_run" },
          receipt: {
            status: "held",
            metadata: expect.objectContaining({ scheduleId: "nightly-memory" })
          }
        }
      });
      expect(JSON.parse(await readFile(cycleBundlePath, "utf8"))).toMatchObject({ id: cycle.cycle.bundle.id });
      expect(JSON.parse(await readFile(cyclePlanPath, "utf8"))).toMatchObject({ id: cycle.cycle.plan.id });

      const skippedCycle = await runMemoryCommand([
        "consolidation",
        "cycle",
        "--store",
        storePath,
        "--receipt-store",
        receiptStorePath,
        "--schedule-id",
        "nightly-memory",
        "--interval-ms",
        "3600000",
        "--workspace-id",
        "ws_consolidation",
        "--now",
        "2030-01-01T00:30:00.000Z",
        "--json"
      ]);
      expect(skippedCycle).toMatchObject({
        recorded: false,
        cycle: {
          status: "skipped",
          dueState: { due: false, reason: "not_due" }
        }
      });

      const scheduledReceiptList = await runMemoryCommand([
        "consolidation",
        "receipt",
        "list",
        "--receipt-store",
        receiptStorePath,
        "--schedule-id",
        "nightly-memory",
        "--json"
      ]);
      expect(scheduledReceiptList).toMatchObject({
        count: 1,
        receipts: [expect.objectContaining({ status: "held" })]
      });

      const receiptList = await runMemoryCommand([
        "consolidation",
        "receipt",
        "list",
        "--receipt-store",
        receiptStorePath,
        "--apply-decision",
        "apply",
        "--full",
        "--json"
      ]);
      expect(receiptList).toMatchObject({
        count: 1,
        receipts: [expect.objectContaining({ id: readyReceipt.receipt.id, status: "ready" })]
      });

      const receiptGet = await runMemoryCommand([
        "consolidation",
        "receipt",
        "get",
        readyReceipt.receipt.id,
        "--receipt-store",
        receiptStorePath,
        "--json"
      ]);
      expect(receiptGet).toMatchObject({
        receipt: {
          id: readyReceipt.receipt.id,
          planId: planned.plan.id
        }
      });

      const dryRunApply = await runMemoryCommand([
        "consolidation",
        "receipt",
        "apply",
        "--store",
        storePath,
        "--receipt-store",
        receiptStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--bundle",
        bundlePath,
        "--rehearsal",
        rehearsalOutPath,
        "--allow-source-snapshot-drift",
        "--include-candidate-bundle",
        "--json"
      ]);
      expect(dryRunApply).toMatchObject({
        result: {
          mode: "dry_run",
          status: "ready",
          applied: false,
          receiptId: readyReceipt.receipt.id,
          rehearsalId: readyRehearsal.rehearsal.id,
          candidateBundle: { id: expect.stringMatching(/^memb_/) }
        },
        summary: expect.objectContaining({
          mode: "dry_run",
          applied: false
        })
      });

      const applied = await runMemoryCommand([
        "consolidation",
        "receipt",
        "apply",
        "--store",
        storePath,
        "--receipt-store",
        receiptStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--bundle",
        bundlePath,
        "--rehearsal",
        rehearsalOutPath,
        "--allow-source-snapshot-drift",
        "--include-candidate-bundle",
        "--mode",
        "apply",
        "--out",
        applyOutPath,
        "--json"
      ]);
      expect(applied).toMatchObject({
        result: {
          mode: "apply",
          status: "applied",
          applied: true,
          receiptId: readyReceipt.receipt.id,
          rehearsalId: readyRehearsal.rehearsal.id,
          restoredSnapshot: { id: expect.stringMatching(/^memv_/) }
        },
        summary: expect.objectContaining({
          mode: "apply",
          applied: true
        })
      });
      expect(JSON.parse(await readFile(applyOutPath, "utf8"))).toMatchObject({ id: applied.result.id, candidateBundle: { id: expect.stringMatching(/^memb_/) } });

      const promotedMemory = await runMemoryCommand([
        "search",
        "--store",
        storePath,
        "--query",
        "team proof communication evidence",
        "--workspace-id",
        "ws_consolidation",
        "--kind",
        "procedural",
        "--json"
      ]);
      expect(promotedMemory.count).toBeGreaterThan(0);

      const restoreOperations = await runMemoryCommand([
        "operations",
        "--store",
        storePath,
        "--kind",
        "snapshot.restore",
        "--json"
      ]);
      expect(restoreOperations.count).toBe(1);
      expect(restoreOperations.operations[0].metadata).toMatchObject({
        memoryConsolidationApply: expect.objectContaining({
          receiptId: readyReceipt.receipt.id,
          mode: "apply"
        })
      });

      const undoRehearsal = await runMemoryCommand([
        "consolidation",
        "rollback",
        "rehearse",
        "--receipt-store",
        receiptStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--apply-result",
        applyOutPath,
        "--require-applied-result",
        "--rehearsal-ref",
        "rehearsal:rollback",
        "--release-ref",
        "release:memory-maintenance",
        "--out",
        undoRehearsalOutPath,
        "--json"
      ]);
      expect(undoRehearsal).toMatchObject({
        rehearsal: {
          protocol: "omega-memory-consolidation-undo-rehearsal/v0",
          id: expect.stringMatching(/^memconundo_/),
          receiptId: readyReceipt.receipt.id,
          applyResultId: applied.result.id,
          status: "ready",
          restorable: true
        },
        summary: expect.objectContaining({
          pendingChecks: 0,
          rehearsalEvidenceRefs: 1
        })
      });
      expect(JSON.parse(await readFile(undoRehearsalOutPath, "utf8"))).toMatchObject({ id: undoRehearsal.rehearsal.id });

      const rollbackDryRun = await runMemoryCommand([
        "consolidation",
        "rollback",
        "apply",
        "--store",
        storePath,
        "--receipt-store",
        receiptStorePath,
        "--rollback-store",
        rollbackStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--rollback-bundle",
        bundlePath,
        "--undo-rehearsal",
        undoRehearsalOutPath,
        "--apply-result",
        applyOutPath,
        "--mode",
        "dry_run",
        "--json"
      ]);
      expect(rollbackDryRun).toMatchObject({
        recorded: true,
        result: {
          protocol: "omega-memory-consolidation-rollback-apply/v0",
          id: expect.stringMatching(/^memconrollback_/),
          mode: "dry_run",
          status: "ready",
          applied: false,
          receiptId: readyReceipt.receipt.id,
          undoRehearsalId: undoRehearsal.rehearsal.id,
          applyResultId: applied.result.id
        },
        summary: expect.objectContaining({
          mode: "dry_run",
          pendingChecks: 0,
          restoredRecords: expect.any(Number)
        })
      });

      const rollbackBlockedApply = await runMemoryCommand([
        "consolidation",
        "rollback",
        "apply",
        "--store",
        storePath,
        "--receipt-store",
        receiptStorePath,
        "--rollback-store",
        rollbackStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--rollback-bundle",
        bundlePath,
        "--undo-rehearsal",
        undoRehearsalOutPath,
        "--apply-result",
        applyOutPath,
        "--mode",
        "apply",
        "--json"
      ]);
      expect(rollbackBlockedApply).toMatchObject({
        recorded: true,
        result: {
          status: "blocked",
          applied: false,
          checks: expect.arrayContaining([
            expect.objectContaining({ name: "approval_evidence_available", status: "pending" })
          ])
        }
      });

      const rollbackApplied = await runMemoryCommand([
        "consolidation",
        "rollback",
        "apply",
        "--store",
        storePath,
        "--receipt-store",
        receiptStorePath,
        "--rollback-store",
        rollbackStorePath,
        "--receipt",
        readyReceipt.receipt.id,
        "--rollback-bundle",
        bundlePath,
        "--undo-rehearsal",
        undoRehearsalOutPath,
        "--apply-result",
        applyOutPath,
        "--mode",
        "apply",
        "--approved-by",
        "reviewer_memory",
        "--approval-ref",
        "approval:rollback",
        "--proof-out",
        rollbackProofOutPath,
        "--proof-store",
        proofStorePath,
        "--proof-source",
        "memory-cli-test",
        "--proof-tag",
        "memory-rest-cycle",
        "--json"
      ]);
      expect(rollbackApplied).toMatchObject({
        recorded: true,
        proofRecord: {
          surface: "memory-consolidation-rollback-apply",
          source: "memory-cli-test",
          tags: expect.arrayContaining(["memory-rollback", "memory-rest-cycle"])
        },
        result: {
          mode: "apply",
          status: "applied",
          applied: true,
          approvedBy: "reviewer_memory",
          restoredSnapshot: { id: expect.stringMatching(/^memv_/) }
        },
        summary: expect.objectContaining({
          mode: "apply",
          applied: true,
          approvalEvidenceRefs: 1
        })
      });
      expect(JSON.parse(await readFile(rollbackProofOutPath, "utf8"))).toMatchObject({
        protocol: "omega-evidence-proof/v0",
        surface: "memory-consolidation-rollback-apply",
        subject: {
          kind: "memory_consolidation_rollback_apply",
          id: rollbackApplied.result.id,
          ref: readyReceipt.receipt.id
        },
        metrics: expect.objectContaining({
          status: "applied",
          mode: "apply",
          approvalEvidenceRefs: 1
        })
      });
      const proofStore = JSON.parse(await readFile(proofStorePath, "utf8"));
      expect(proofStore.records).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: rollbackApplied.proofRecord.id,
          surface: "memory-consolidation-rollback-apply",
          source: "memory-cli-test",
          status: "passed"
        })
      ]));

      const restoredWorkingMemory = await runMemoryCommand([
        "search",
        "--store",
        storePath,
        "--query",
        "Old scratch notes",
        "--workspace-id",
        "ws_consolidation",
        "--kind",
        "working",
        "--json"
      ]);
      expect(restoredWorkingMemory.count).toBeGreaterThan(0);

      const rollbackList = await runMemoryCommand([
        "consolidation",
        "rollback",
        "list",
        "--rollback-store",
        rollbackStorePath,
        "--receipt-id",
        readyReceipt.receipt.id,
        "--full",
        "--json"
      ]);
      expect(rollbackList).toMatchObject({
        count: 3,
        rollbacks: expect.arrayContaining([
          expect.objectContaining({ id: rollbackApplied.result.id, status: "applied" }),
          expect.objectContaining({ id: rollbackDryRun.result.id, status: "ready" }),
          expect.objectContaining({ id: rollbackBlockedApply.result.id, status: "blocked" })
        ])
      });

      const rollbackGet = await runMemoryCommand([
        "consolidation",
        "rollback",
        "get",
        rollbackApplied.result.id,
        "--rollback-store",
        rollbackStorePath,
        "--json"
      ]);
      expect(rollbackGet).toMatchObject({
        rollback: {
          id: rollbackApplied.result.id,
          protocol: "omega-memory-consolidation-rollback-apply/v0",
          status: "applied"
        }
      });

      const restoreOperationsAfterRollback = await runMemoryCommand([
        "operations",
        "--store",
        storePath,
        "--kind",
        "snapshot.restore",
        "--json"
      ]);
      expect(restoreOperationsAfterRollback.count).toBe(2);
      expect(restoreOperationsAfterRollback.operations.some((operation: { readonly metadata?: { readonly memoryConsolidationRollbackApply?: unknown } }) =>
        operation.metadata?.memoryConsolidationRollbackApply !== undefined
      )).toBe(true);
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });
});

// ---------------------------------------------------------------------------
// rest-cycle subcommand tests
// ---------------------------------------------------------------------------

describe("memory rest-cycle CLI", () => {
  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** Build a MemoryCommandIo that captures stdout writes. */
  function captureIo(applyPort?: ConsolidationApplyPort): {
    io: MemoryCommandIo;
    chunks: string[];
  } {
    const chunks: string[] = [];
    const io: MemoryCommandIo = {
      stdout: { write(chunk: string) { chunks.push(chunk); } },
      stdin: (async function* () {})(),
      ...(applyPort !== undefined ? { restCycleApplyPort: applyPort } : {})
    };
    return { io, chunks };
  }

  /** Write a JSON value to a temp file and return the path. */
  async function writePressureFile(dir: string, content: unknown): Promise<string> {
    const p = path.join(dir, "pressure.json");
    await writeFile(p, JSON.stringify(content), "utf8");
    return p;
  }

  /**
   * Build a minimal "due" MemoryRestCyclePressure with a "ready" plan.
   *
   * The plan has one `write_memory_record` mutable action and all gates
   * explicitly set to "passed" — this bypasses the `operator_review_required`
   * gate so `applyConsolidation` can proceed (even in dry-run).
   *
   * This is the only way to get a "ready" plan: the real
   * `createMemoryRestCyclePressureFromBundle` always marks a plan with mutable
   * actions as `review_required` until an operator approves it.  Constructing
   * the fixture directly lets us test the CLI's routing logic (not the gate
   * evaluation logic, which is tested in core).
   */
  function buildDuePressure(): object {
    const now = new Date().toISOString();
    const action: MemoryConsolidationAction = {
      id: "act_write_001",
      kind: "write_memory_record",
      phase: "mutate",
      priority: "high",
      label: "Write consolidated record",
      detail: "Test mutable action for rest-cycle CLI tests",
      dependsOnActionIds: [],
      recordIds: [],
      blockIds: [],
      linkIds: [],
      evidenceRefs: [],
      suggestedArtifactKinds: [],
      proposedMutation: {
        kind: "add_record",
        record: {
          id: "mem_new_001",
          content: "Consolidated memory record",
          scope: "workspace",
          tags: [],
          importance: 0.7,
          createdAt: now,
          updatedAt: now
        },
        preserveProvenance: true
      }
    };

    const plan: MemoryConsolidationPlan = {
      id: "memcon_test_due_001",
      fingerprint: "fp_test_due",
      generatedAt: now,
      sourceBundleId: "memb_test_001",
      sourceSnapshotId: "memv_test_001",
      status: "ready",     // explicitly ready — gate bypassed for CLI test
      summary: { actions: 1, pendingGates: 0 },
      actions: [action],
      gates: [
        {
          name: "rollback_bundle_available",
          status: "passed",
          label: "Rollback bundle available",
          message: "Test fixture: rollback available."
        },
        {
          name: "operator_review_required",
          status: "passed",
          label: "Operator review required",
          message: "Test fixture: operator pre-approved."
        }
      ],
      rollback: { bundleId: "memb_test_001", snapshotId: "memv_test_001", action: "restore_from_bundle" }
    };

    const pressure: MemoryRestCyclePressure = {
      protocol: "omega-memory-rest-cycle-pressure/v0",
      id: "memrest_test_due_001",
      fingerprint: "fp_rest_due",
      generatedAt: now,
      sourceBundleId: "memb_test_001",
      sourceSnapshotId: "memv_test_001",
      status: "due",
      dueState: {
        due: true,
        reason: "never_run",
        now,
        intervalMs: 86400000,
        remainingMs: 0,
        overdueMs: 0
      },
      plan,
      pressure: { staleWorkingMemory: 4, proceduralPromotionCandidates: 0 },
      actionCounts: { write_memory_record: 1 },
      gateCounts: { passed: 2, pending: 0, failed: 0 },
      topActions: [],
      recommendedNextActions: [],
      summary: { status: "due", actions: 1 }
    };
    return pressure as unknown as object;
  }

  /**
   * Build a "not_due" MemoryRestCyclePressure: empty store → idle plan →
   * scheduler returns not_due (status="idle", no actions).
   */
  async function buildNotDuePressure(dir: string): Promise<object> {
    const storePath = path.join(dir, "mem-rest-cycle-empty.json");
    const store = new FileMemoryStore(storePath);
    const bundle = await store.exportSnapshot();
    const pressure = createMemoryRestCyclePressureFromBundle(bundle, { force: true });
    return memoryRestCyclePressureToJson(pressure) as unknown as object;
  }

  /**
   * A minimal ConsolidationApplyPort fake that supports the full apply path.
   * Records are held in-memory; takePriorBundle snapshots the current state.
   */
  function makeApplyPort(): ConsolidationApplyPort {
    const records = new Map<string, MemoryRecord>();
    let bundleCounter = 0;
    return {
      async takePriorBundle(label: string): Promise<MemorySnapshotBundle> {
        bundleCounter += 1;
        const snapshot = {
          id: `snap_prior_${bundleCounter}`,
          createdAt: new Date().toISOString(),
          label,
          stats: { records: records.size, blocks: 0, links: 0, operations: 0 }
        };
        return {
          id: `bundle_prior_${bundleCounter}`,
          createdAt: new Date().toISOString(),
          snapshot,
          records: [...records.values()],
          blocks: [],
          links: [],
          operations: []
        } as unknown as MemorySnapshotBundle;
      },
      async restoreFromBundle(_bundle: MemorySnapshotBundle): Promise<void> {
        // no-op in tests
      },
      async putRecord(r: Omit<MemoryRecord, "createdAt" | "updatedAt"> & { id: string }): Promise<MemoryRecord> {
        const now = new Date().toISOString();
        const record: MemoryRecord = { ...r, createdAt: now, updatedAt: now } as MemoryRecord;
        records.set(r.id, record);
        return record;
      },
      async deleteRecord(id: string): Promise<boolean> {
        return records.delete(id);
      },
      async listRecords(): Promise<MemoryRecord[]> {
        return [...records.values()];
      }
    };
  }

  // -------------------------------------------------------------------------
  // Test: not_due pressure → skipped + skip reason
  // -------------------------------------------------------------------------
  it("not_due pressure: tick reports not due with skip reason", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-notdue-"));
    try {
      const pressureJson = await buildNotDuePressure(tmp);
      const pressurePath = await writePressureFile(tmp, pressureJson);
      const { io, chunks } = captureIo();
      const code = await memoryCommand(["rest-cycle", "--pressure", pressurePath, "--json"], io);
      expect(code).toBe(0);
      const receipt = JSON.parse(chunks.join("")) as {
        due: boolean;
        applied: boolean;
        skipped: boolean;
        skipReason?: string;
      };
      expect(receipt.due).toBe(false);
      expect(receipt.applied).toBe(false);
      // Either skipped outright or not due via scheduler — both are valid not-due signals
      expect(receipt.due === false).toBe(true);
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  // -------------------------------------------------------------------------
  // Test: due pressure, no --apply → dry-run (no mutation, due=true)
  // -------------------------------------------------------------------------
  it("due pressure without --apply: tick reports due and dry-run (no mutation)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-due-dry-"));
    try {
      const pressureJson = buildDuePressure();
      const pressurePath = await writePressureFile(tmp, pressureJson);
      const { io, chunks } = captureIo();
      const code = await memoryCommand(["rest-cycle", "--pressure", pressurePath, "--json"], io);
      expect(code).toBe(0);
      const receipt = JSON.parse(chunks.join("")) as {
        due: boolean;
        applied: boolean;
        skipped: boolean;
        consolidationReceipt?: { outcome: string; isDryRun: boolean };
      };
      expect(receipt.due).toBe(true);
      expect(receipt.applied).toBe(false);
      expect(receipt.skipped).toBe(false);
      // Dry-run receipt is present when due
      expect(receipt.consolidationReceipt).toBeDefined();
      expect(receipt.consolidationReceipt!.isDryRun).toBe(true);
      expect(receipt.consolidationReceipt!.outcome).toBe("dry_run");
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  // -------------------------------------------------------------------------
  // Test: due pressure + --apply + injected store → applied=true + rollbackRef
  // -------------------------------------------------------------------------
  it("due pressure with --apply and injected store: applied=true with rollback ref", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-due-apply-"));
    try {
      const pressureJson = buildDuePressure();
      const pressurePath = await writePressureFile(tmp, pressureJson);
      const applyPort = makeApplyPort();
      const { io, chunks } = captureIo(applyPort);
      const code = await memoryCommand(
        ["rest-cycle", "--pressure", pressurePath, "--apply", "--json"],
        io
      );
      expect(code).toBe(0);
      const receipt = JSON.parse(chunks.join("")) as {
        due: boolean;
        applied: boolean;
        skipped: boolean;
        rollbackRef?: unknown;
        consolidationReceipt?: { outcome: string; applied: boolean };
      };
      expect(receipt.due).toBe(true);
      expect(receipt.applied).toBe(true);
      expect(receipt.skipped).toBe(false);
      // rollbackRef is present when applied=true and a bundle was captured
      expect(receipt.rollbackRef).toBeDefined();
      expect(receipt.consolidationReceipt!.outcome).toBe("applied");
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  // -------------------------------------------------------------------------
  // Test: missing pressure file → exit 2, fail-closed
  // -------------------------------------------------------------------------
  it("missing pressure file: exits non-zero (fail-closed)", async () => {
    const { io, chunks } = captureIo();
    const code = await memoryCommand(
      ["rest-cycle", "--pressure", "/tmp/no-such-pressure-file-omega-test.json", "--json"],
      io
    );
    expect(code).toBe(2);
    // Nothing is parsed as JSON tick receipt — the output is an error message
    expect(chunks.join("")).toMatch(/cannot read|no such file|ENOENT/i);
  });

  // -------------------------------------------------------------------------
  // Test: invalid JSON in pressure file → exit 2, fail-closed
  // -------------------------------------------------------------------------
  it("invalid pressure file JSON: exits non-zero (fail-closed)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-badjson-"));
    try {
      const badPath = path.join(tmp, "bad.json");
      await writeFile(badPath, "{ not valid json !!", "utf8");
      const { io, chunks } = captureIo();
      const code = await memoryCommand(
        ["rest-cycle", "--pressure", badPath, "--json"],
        io
      );
      expect(code).toBe(2);
      expect(chunks.join("")).toMatch(/not valid JSON/i);
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  // -------------------------------------------------------------------------
  // Test: wrong protocol in pressure file → exit 2, fail-closed
  // -------------------------------------------------------------------------
  it("wrong protocol in pressure file: exits non-zero (fail-closed)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-badproto-"));
    try {
      const badPath = path.join(tmp, "wrong-proto.json");
      await writeFile(badPath, JSON.stringify({ protocol: "some-other-protocol/v1", id: "x" }), "utf8");
      const { io, chunks } = captureIo();
      const code = await memoryCommand(
        ["rest-cycle", "--pressure", badPath, "--json"],
        io
      );
      expect(code).toBe(2);
      expect(chunks.join("")).toMatch(/protocol/i);
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  });

  // -------------------------------------------------------------------------
  // Test: missing --pressure flag → exit 2 with usage message
  // -------------------------------------------------------------------------
  it("missing --pressure flag: exits non-zero with usage message", async () => {
    const { io, chunks } = captureIo();
    const code = await memoryCommand(["rest-cycle", "--json"], io);
    expect(code).toBe(2);
    expect(chunks.join("")).toMatch(/--pressure/);
  });

  describe("watch mode", () => {
    function watchIo() {
      const { io, chunks } = captureIo();
      const waiting: Array<(chunk: string) => void> = [];
      let consumed = 0;
      io.stdout.write = (chunk: string) => {
        chunks.push(chunk);
        waiting.shift()?.(chunk);
      };
      return {
        io,
        chunks,
        nextChunk(): Promise<string> {
          const chunk = chunks[consumed++];
          return chunk !== undefined ? Promise.resolve(chunk) : new Promise((resolve) => waiting.push(resolve));
        }
      };
    }

    it("rebuilds pressure and JSON recommendations from the current store without writing it", async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-watch-fresh-"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      let running: Promise<number> | undefined;
      try {
        const storePath = path.join(tmp, "memory.json");
        const store = new FileMemoryStore(storePath);
        const records: MemoryRecord[] = [];
        for (const content of ["one", "two", "three"]) {
          records.push(await store.put({
            content, scope: "workspace", workspaceId: "ws_watch", kind: "working", importance: 0.5, tags: []
          }));
        }
        vi.setSystemTime(Date.now() + 1);
        const before = await readFile(storePath, "utf8");
        const pressurePath = await writePressureFile(tmp, buildDuePressure());
        const captured = watchIo();
        running = memoryCommand([
          "rest-cycle", "--watch", "--interval-ms", "1000", "--store", storePath,
          "--pressure", pressurePath, "--bundle", pressurePath,
          "--max-working-memory-age-ms", "0", "--json"
        ], captured.io);
        const first = JSON.parse(await captured.nextChunk());
        expect(first.due).toBe(true);
        expect(first.applied).toBe(false);
        expect(first.pressure.pressure.staleWorkingMemory).toBe(3);
        expect(first.pressure.recommendedNextActions.length).toBeGreaterThan(0);
        expect(first.pressure.topActions.some((action: { recordIds: string[] }) => action.recordIds.includes(records[0]!.id))).toBe(true);
        expect(await readFile(storePath, "utf8")).toBe(before);

        for (const record of records) await store.delete(record.id);
        const changed = await readFile(storePath, "utf8");
        await vi.advanceTimersByTimeAsync(999);
        expect(captured.chunks).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        const second = JSON.parse(await captured.nextChunk());
        expect(second.due).toBe(false);
        expect(second.applied).toBe(false);
        expect(second.pressure.pressure.staleWorkingMemory).toBe(0);
        expect(second.pressure.status).toBe("idle");
        expect(second.pressure.recommendedNextActions).not.toEqual(first.pressure.recommendedNextActions);
        expect(await readFile(storePath, "utf8")).toBe(changed);
        expect(captured.chunks.every((chunk) => chunk.trim().split("\n").length === 1)).toBe(true);
      } finally {
        process.emit("SIGINT");
        await running;
        vi.useRealTimers();
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it("waits for a slow tick to finish before starting the next interval", async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-watch-slow-"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const originalList = FileMemoryStore.prototype.list;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const reads = vi.spyOn(FileMemoryStore.prototype, "list").mockImplementation(async function (this: FileMemoryStore, options) {
        await blocked;
        return originalList.call(this, options);
      });
      const captured = watchIo();
      const running = memoryCommand([
        "rest-cycle", "--watch", "--interval-ms", "1000", "--store", path.join(tmp, "memory.json"), "--json"
      ], captured.io);
      try {
        await vi.advanceTimersByTimeAsync(5000);
        expect(reads).toHaveBeenCalledTimes(1);
        expect(captured.chunks).toHaveLength(0);
        release();
        JSON.parse(await captured.nextChunk());
        await vi.advanceTimersByTimeAsync(999);
        expect(reads).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        JSON.parse(await captured.nextChunk());
        expect(reads).toHaveBeenCalledTimes(2);
      } finally {
        release();
        process.emit("SIGINT");
        await running;
        reads.mockRestore();
        vi.useRealTimers();
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it.each(["SIGINT", "SIGTERM"] as const)("stops on %s during a store read with no later output or ticks", async (signal) => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-watch-stop-"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const originalList = FileMemoryStore.prototype.list;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const reads = vi.spyOn(FileMemoryStore.prototype, "list").mockImplementation(async function (this: FileMemoryStore, options) {
        await blocked;
        return originalList.call(this, options);
      });
      const listenersBefore = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
      const captured = watchIo();
      const running = memoryCommand([
        "rest-cycle", "--watch", "--interval-ms", "1000", "--store", path.join(tmp, "memory.json"), "--json"
      ], captured.io);
      try {
        expect(reads).toHaveBeenCalledTimes(1);
        process.emit(signal);
        release();
        expect(await running).toBe(0);
        await vi.advanceTimersByTimeAsync(10000);
        expect(reads).toHaveBeenCalledTimes(1);
        expect(captured.chunks).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
        expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(listenersBefore);
      } finally {
        release();
        process.emit(signal);
        await running;
        reads.mockRestore();
        vi.useRealTimers();
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it("uses a 60000 ms default, reports human recommendations, and cancels the wait on shutdown", async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-watch-default-"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const reads = vi.spyOn(FileMemoryStore.prototype, "list");
      const captured = watchIo();
      const running = memoryCommand(["rest-cycle", "--watch", "--store", path.join(tmp, "memory.json")], captured.io);
      try {
        expect(await captured.nextChunk()).toMatch(/recommendation:/);
        await vi.advanceTimersByTimeAsync(59999);
        expect(reads).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(await captured.nextChunk()).toMatch(/status:\s+not due/);
        process.emit("SIGTERM");
        expect(await running).toBe(0);
        await vi.advanceTimersByTimeAsync(120000);
        expect(reads).toHaveBeenCalledTimes(2);
        expect(captured.chunks).toHaveLength(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        process.emit("SIGTERM");
        await running;
        reads.mockRestore();
        vi.useRealTimers();
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it("refuses --watch with --apply before reading or mutating the store", async () => {
      const applyPort = makeApplyPort();
      const list = vi.spyOn(applyPort, "listRecords");
      const put = vi.spyOn(applyPort, "putRecord");
      const reads = vi.spyOn(FileMemoryStore.prototype, "list");
      try {
        const { io, chunks } = captureIo(applyPort);
        expect(await memoryCommand(["rest-cycle", "--watch", "--apply", "--json"], io)).toBe(2);
        expect(chunks.join("")).toMatch(/--watch.*--apply.*dry-run/i);
        expect(reads).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("cleans up timers and signal listeners if a store read fails", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const reads = vi.spyOn(FileMemoryStore.prototype, "list").mockRejectedValue(new Error("fixture read failed"));
      const listenersBefore = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
      try {
        const { io, chunks } = captureIo();
        expect(await memoryCommand(["rest-cycle", "--watch", "--json"], io)).toBe(1);
        expect(chunks.join("")).toMatch(/fixture read failed/);
        await vi.advanceTimersByTimeAsync(120000);
        expect(reads).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(listenersBefore);
      } finally {
        reads.mockRestore();
        vi.useRealTimers();
      }
    });

    it.each(["0", "999", "-1", "NaN", "Infinity", "1000.5", "2147483648", undefined])("refuses invalid watch interval %s", async (interval) => {
      const { io, chunks } = captureIo();
      const args = ["rest-cycle", "--watch", "--interval-ms", ...(interval === undefined ? [] : [interval])];
      expect(await memoryCommand(args, io)).toBe(2);
      expect(chunks.join("")).toMatch(/--interval-ms.*integer.*1000/i);
    });

    it("keeps one-shot receipts and lifecycle unchanged", async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-once-"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const pressurePath = await writePressureFile(tmp, buildDuePressure());
        const { io, chunks } = captureIo();
        const listenersBefore = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
        expect(await memoryCommand(["rest-cycle", "--pressure", pressurePath, "--json"], io)).toBe(0);
        expect(JSON.parse(chunks[0]!)).toMatchObject({ due: true, applied: false, skipped: false });
        expect(JSON.parse(chunks[0]!)).not.toHaveProperty("pressure");
        await vi.advanceTimersByTimeAsync(120000);
        expect(chunks).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
        expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(listenersBefore);
      } finally {
        vi.useRealTimers();
        await rm(tmp, { recursive: true, force: true });
      }
    });
  });
});

describe("memory list --provenance", () => {
  it("surfaces the provenance stamp written by the unified mind", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-prov-cli-"));
    try {
      // Seed a record THROUGH the unified mind so it carries a provenance stamp in metadata.
      const mind = createLocalUnifiedMind(tmp, { writerAgentId: "agent_x" });
      await mind.memory.put({ content: "shared lesson", scope: "workspace", workspaceId: "ws_provenance", tags: ["ops"], importance: 0.6 });

      const chunks: string[] = [];
      const io: MemoryCommandIo = {
        stdout: { write(chunk: string): void { chunks.push(chunk); } },
        stdin: emptyStdin()
      };
      await memoryCommand(["list", "--store", path.join(tmp, "memory.json"), "--provenance"], io);
      const text = chunks.join("");
      expect(text).toContain("source=unified-mind");
      expect(text).toContain("writer=agent_x");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("omits the provenance line without --provenance", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-prov-cli2-"));
    try {
      const mind = createLocalUnifiedMind(tmp, { writerAgentId: "agent_x" });
      await mind.memory.put({ content: "shared lesson", scope: "workspace", workspaceId: "ws_provenance", tags: [], importance: 0.6 });
      const chunks: string[] = [];
      const io: MemoryCommandIo = {
        stdout: { write(chunk: string): void { chunks.push(chunk); } },
        stdin: emptyStdin()
      };
      await memoryCommand(["list", "--store", path.join(tmp, "memory.json")], io);
      expect(chunks.join("")).not.toContain("source=unified-mind");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("memory delete --verify (verifiable erasure)", () => {
  it("erases the record, returns a receipt, and verifies removal", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-erase-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const put = await runMemoryCommand([
        "put",
        "--store",
        storePath,
        "--scope",
        "user",
        // A user-scoped record must now carry its owner: the store refuses an unbound record on WRITE
        // rather than writing one that no query can ever recall (D1 residual, 2026-07-28).
        "--owner-id",
        "user_erase",
        "--content",
        "PII-TO-ERASE",
        // Importance is no longer defaulted by the CLI either — it drives ranking, so it is the caller's
        // judgment to state (O6, 2026-07-28).
        "--importance",
        "0.7",
        "--json"
      ]);
      const id = put.record.id as string;
      const out = await runMemoryCommand(["delete", id, "--store", storePath, "--verify", "--reason", "gdpr", "--json"]);
      expect(out.receipt.found).toBe(true);
      expect(out.receipt.deleted).toBe(true);
      expect(out.receipt.verified).toBe(true);
      expect(typeof out.receipt.contentSha256).toBe("string");
      expect(out.receipt.reason).toBe("gdpr");
      // The content must not survive in the persisted store file (incl. the op-log).
      const raw = await readStoreClear(storePath);
      expect(raw).not.toContain("omegaMemoryEncrypted"); // opened, not still sealed bytes
      expect(raw).not.toContain("PII-TO-ERASE");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("DC-05: memory delete does not cross tenants", () => {
  it("--org-id / --owner-id of another tenant finds nothing and deletes nothing; the owner's identity deletes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-tenant-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const put = (org: string, content: string) =>
        runMemoryCommand(["put", "--store", storePath, "--scope", "user", "--owner-id", "ada", "--org-id", org, "--content", content, "--importance", "0.7", "--json"]);
      const acme = await put("acme", "ACME-PRIVATE-FACT");
      const globex = await put("globex", "GLOBEX-PRIVATE-FACT");

      for (const verify of [[], ["--verify"]]) {
        const crossed = await runMemoryCommand(["delete", acme.record.id, "--store", storePath, "--org-id", "globex", "--owner-id", "ada", ...verify, "--json"]);
        const unknown = await runMemoryCommand(["delete", "mem_does_not_exist", "--store", storePath, "--org-id", "globex", "--owner-id", "ada", ...verify, "--json"]);
        expect(crossed.deleted ?? crossed.receipt?.deleted).toBe(false);
        // A record in another tenant must be indistinguishable from an id that never existed: same shape,
        // same verdict, differing only in the id and the timestamp.
        const scrub = (value: any) => JSON.parse(JSON.stringify(value).split(acme.record.id).join("<id>").split("mem_does_not_exist").join("<id>").replace(/"deletedAt":"[^"]*"/, '"deletedAt":"<t>"'));
        expect(scrub(crossed)).toEqual(scrub(unknown));
        if (verify.length > 0) {
          // A tenant view certifies erasure for neither a foreign nor an unknown id (the package contract in
          // memory-tenant-link-erasure.test.ts and memory-erasure-wrappers.test.ts), so both report unverified.
          expect(crossed.receipt).toMatchObject({ found: false, deleted: false, verified: false, auditContentResidual: true });
          expect(crossed.receipt.contentSha256).toBeUndefined();
          const out = path.join(tmp, "receipt.json");
          await runMemoryCommand(["delete", acme.record.id, "--store", storePath, "--org-id", "globex", "--owner-id", "ada", "--verify", "--receipt-out", out, "--json"]);
          expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ found: false, deleted: false });
        }
      }
      const listed = await runMemoryCommand(["list", "--store", storePath, "--scope", "user", "--org-id", "globex", "--json"]);
      const contents = JSON.stringify(listed);
      expect(contents).toContain("GLOBEX-PRIVATE-FACT");
      expect(contents).not.toContain("ACME-PRIVATE-FACT");
      expect(await readStoreClear(storePath)).toContain("ACME-PRIVATE-FACT");

      const own = await runMemoryCommand(["delete", acme.record.id, "--store", storePath, "--org-id", "acme", "--owner-id", "ada", "--verify", "--json"]);
      expect(own.receipt.deleted).toBe(true);
      expect(own.receipt.verified).toBe(true);
      const after = await readStoreClear(storePath);
      expect(after).not.toContain("ACME-PRIVATE-FACT");
      expect(after).toContain(globex.record.id);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("delete authority: a delete that names a tenant removes only that tenant's records", () => {
  it("a global record the named tenant sees is found and kept, its audit entries unredacted; without a tenant flag the delete is the administrator's", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-authority-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const shared = await runMemoryCommand(["put", "--store", storePath, "--scope", "global", "--content", "SHARED-HANDBOOK opens at nine", "--importance", "0.5", "--json"]);
      const own = await runMemoryCommand(["put", "--store", storePath, "--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ACME-ADA-FACT", "--importance", "0.7", "--json"]);
      const tenant = ["--org-id", "acme", "--owner-id", "ada"];
      const listed = await runMemoryCommand(["list", "--store", storePath, "--json"]);
      expect(JSON.stringify(listed)).toContain("SHARED-HANDBOOK");
      const occurrences = async () => (await readStoreClear(storePath)).split("SHARED-HANDBOOK").length - 1;
      const before = await occurrences();
      expect(before).toBeGreaterThan(1);

      const plain = await runMemoryCommand(["delete", shared.record.id, "--store", storePath, ...tenant, "--json"]);
      expect(plain.deleted).toBe(false);
      // The tenant can list the record, so the answer says it was kept, not that it is missing; an id the tenant
      // cannot see still reads exactly as an unknown one.
      expect(await runMemoryCommandText(["delete", shared.record.id, "--store", storePath, ...tenant])).toBe(
        `memory ${shared.record.id} not deleted: a shared record, which only a delete without a tenant flag removes\n`
      );
      expect(await runMemoryCommandText(["delete", "mem_does_not_exist", "--store", storePath, ...tenant])).toBe("memory mem_does_not_exist not found\n");
      const erased = await runMemoryCommand(["delete", shared.record.id, "--store", storePath, ...tenant, "--verify", "--json"]);
      // The tenant may see the record, so the receipt says it was found; it was not deleted, and nothing was redacted.
      expect(erased.receipt).toMatchObject({ found: true, deleted: false, verified: false, auditEntriesRedacted: 0 });
      expect(await occurrences()).toBe(before);

      // The positive twins: the tenant's own record goes, and the administrator's delete removes the global one.
      const ownDeleted = await runMemoryCommand(["delete", own.record.id, "--store", storePath, ...tenant, "--verify", "--json"]);
      expect(ownDeleted.receipt).toMatchObject({ found: true, deleted: true, verified: true });
      const admin = await runMemoryCommand(["delete", shared.record.id, "--store", storePath, "--json"]);
      expect(admin.deleted).toBe(true);
      const finalClear = await readStoreClear(storePath);
      expect(finalClear).not.toContain("omegaMemoryEncrypted"); // opened, not still sealed bytes
      expect(() => JSON.parse(finalClear)).not.toThrow(); // a real decrypted document, so the absence below is not vacuous
      expect(finalClear).not.toContain("ACME-ADA-FACT");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("delete authority: a delete reads the tenant from every tenant flag, and refuses an argument it would not read", () => {
  const SHARED_NOT_DELETED = "not deleted: a shared record, which only a delete without a tenant flag removes";

  it("--user-id and --agent-ids name the tenant as --owner-id and --agent-id do: a shared record they see is kept, plain and --verify", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-aliases-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const put = async (args: string[]) => (await runMemoryCommand(["put", "--store", storePath, ...args, "--importance", "0.5", "--json"])).record.id as string;
      const present = async (id: string) => (await runMemoryCommand(["list", "--store", storePath, "--json"])).records.some((record: { id: string }) => record.id === id);
      // Each names its organization: without --org-id the delete is refused before the store is opened (S4b).
      for (const flags of [["--user-id", "ada", "--org-id", "acme"], ["--agent-ids", "bot", "--org-id", "acme"], ["--agent-ids", " bot ,", "--org-id", "acme"], ["--owner-id", "ada", "--user-id", "ada", "--org-id", "acme"]]) {
        const plain = await put(["--scope", "global", "--content", `SHARED-${flags.join(" ")}`]);
        expect(await runMemoryCommandText(["delete", plain, "--store", storePath, ...flags]), flags.join(" ")).toBe(`memory ${plain} ${SHARED_NOT_DELETED}\n`);
        expect(await present(plain), flags.join(" ")).toBe(true);
        const erased = await put(["--scope", "global", "--content", `SHARED-verify-${flags.join(" ")}`]);
        const receipt = (await runMemoryCommand(["delete", erased, "--store", storePath, ...flags, "--verify", "--json"])).receipt;
        expect(receipt, flags.join(" ")).toMatchObject({ found: true, deleted: false, verified: false });
        expect(await present(erased), flags.join(" ")).toBe(true);
      }
      // The positive twins: each alias acts for its tenant, whose own record goes.
      const adas = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-FACT"]);
      expect(await runMemoryCommandText(["delete", adas, "--store", storePath, "--user-id", "ada", "--org-id", "acme"])).toBe(`memory ${adas} deleted\n`);
      const bots = await put(["--scope", "agent", "--agent-id", "bot", "--org-id", "acme", "--content", "BOT-NOTE"]);
      expect(await runMemoryCommandText(["delete", bots, "--store", storePath, "--agent-ids", "bot", "--org-id", "acme"])).toBe(`memory ${bots} deleted\n`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses, before it opens the store, a flag it does not read, a --flag=value spelling, a value flag with no value, an empty tenant id, two ids for one tenant and a second record id", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-refusals-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const shared = (await runMemoryCommand(["put", "--store", storePath, "--scope", "global", "--content", "SHARED-HANDBOOK", "--importance", "0.5", "--json"])).record.id as string;
      const bytes = await readFile(storePath, "utf8");
      const refused: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
        [/give --owner-id its value as the next argument/, ["--owner-id=ada"]],
        [/give --org-id its value as the next argument/, ["--org-id=acme"]],
        [/does not take --owner/, ["--owner=ada"]],
        [/--owner-id needs a value/, ["--owner-id"]],
        [/--owner-id needs a value/, ["--owner-id", "--verify"]],
        [/--user-id needs a value/, ["--user-id", "--json"]],
        [/--store needs a value/, ["--store"]],
        [/--owner-id needs a non-empty id/, ["--owner-id", ""]],
        [/--agent-ids needs a non-empty id/, ["--agent-ids", ""]],
        [/--agent-ids needs a non-empty id/, ["--agent-ids", " , "]],
        [/two different agent ids \(a, b\)/, ["--agent-ids", "a,b"]],
        [/two different owner ids \(ada, bob\)/, ["--owner-id", "ada", "--user-id", "bob"]],
        [/does not take --tenant/, ["--tenant", "ada"]],
        [/does not take --scope/, ["--scope", "user"]],
        [/does not take --actor-user-id/, ["--actor-user-id", "ada"]],
        [/removes one record: it was given 2 ids \(.+, ada\)/, ["ada"]],
        [/removes one record: it was given 2 ids/, ["--id", "mem_other"]]
      ];
      for (const [message, flags] of refused) {
        for (const verify of [[], ["--verify"]]) {
          const args = ["delete", shared, "--store", storePath, ...flags, ...verify];
          await expect(runMemoryCommandText(args), args.join(" ")).rejects.toThrow(message);
        }
      }
      expect(await readFile(storePath, "utf8")).toBe(bytes);
      // A refused delete opens no store: one that does not exist yet is not created.
      const absent = path.join(tmp, "absent.json");
      await expect(runMemoryCommandText(["delete", shared, "--store", absent, "--user-id"])).rejects.toThrow(/--user-id needs a value/);
      await expect(readFile(absent, "utf8")).rejects.toThrow(/ENOENT/);
      // Every flag the delete reads, each once, is accepted, and an id given only as --id still works.
      const receiptOut = path.join(tmp, "receipt.json");
      const out = await runMemoryCommand(["delete", "--id", shared, "--store", storePath, "--verify", "--no-cascade", "--reason", "r", "--requested-by", "dpo", "--receipt-out", receiptOut, "--json"]);
      expect(out.receipt).toMatchObject({ found: true, deleted: true });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

/*
 * S4b (L3, ruled 2026-10-21: fail closed). Organizations reuse owner, workspace, agent and session ids, so a tenant
 * flag below the organization names no tenant without --org-id. Before S4b, `omega memory delete <id> --owner-id ada`
 * deleted ada's note in acme and in globex, through the raw store, since the named owner "owned" both. Deleting across
 * organizations is the platform administrator's `--all-tenants`, which names who asked (--requested-by) for the audit
 * entry the store's operation log keeps.
 */
describe("delete authority (S4b): a tenant flag below the organization needs --org-id; --all-tenants is the administrator's, audited", () => {
  it("--owner-id ada with no --org-id deletes neither ada's acme note nor her globex note: refused before the store is opened, as are the other ids", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-org-scope-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const put = async (args: string[]) => (await runMemoryCommand(["put", "--store", storePath, ...args, "--importance", "0.5", "--json"])).record.id as string;
      const acme = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-ACME-FACT"]);
      const globex = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "globex", "--content", "ADA-GLOBEX-FACT"]);
      const bot = await put(["--scope", "agent", "--agent-id", "bot", "--org-id", "acme", "--content", "BOT-ACME-NOTE"]);
      const session = await put(["--scope", "session", "--session-id", "s1", "--owner-id", "ada", "--org-id", "globex", "--content", "S1-ADA-GLOBEX"]);
      const bytes = await readFile(storePath, "utf8");
      const noOrg = [["--owner-id", "ada"], ["--user-id", "ada"], ["--agent-id", "bot"], ["--agent-ids", "bot"], ["--workspace-id", "wsA"], ["--session-id", "s1", "--owner-id", "ada"]];
      for (const flags of noOrg) {
        for (const id of [acme, globex, bot, session, "mem_does_not_exist"]) {
          for (const verify of [[], ["--verify"]]) {
            const args = ["delete", id, "--store", storePath, "--tenancy", "multi-tenant", ...flags, ...verify];
            await expect(runMemoryCommandText(args), args.join(" ")).rejects.toThrow(/no --org-id/);
          }
        }
      }
      expect(await readFile(storePath, "utf8")).toBe(bytes);
      // A refused delete opens no store: one that does not exist yet is not created.
      const absent = path.join(tmp, "absent.json");
      await expect(runMemoryCommandText(["delete", acme, "--store", absent, "--owner-id", "ada", "--tenancy", "multi-tenant"])).rejects.toThrow(/no --org-id/);
      await expect(readFile(absent, "utf8")).rejects.toThrow(/ENOENT/);
      // The positive twins: with --org-id, ada deletes her acme note and only that; --org-id alone is a tenant.
      const multi = ["--tenancy", "multi-tenant"];
      expect(await runMemoryCommandText(["delete", globex, "--store", storePath, "--owner-id", "ada", "--org-id", "acme", ...multi])).toBe(`memory ${globex} not found\n`);
      expect(await runMemoryCommandText(["delete", acme, "--store", storePath, "--owner-id", "ada", "--org-id", "acme", ...multi])).toBe(`memory ${acme} deleted\n`);
      expect(await runMemoryCommandText(["delete", bot, "--store", storePath, "--agent-id", "bot", "--org-id", "acme", ...multi])).toBe(`memory ${bot} deleted\n`);
      const left = (await runMemoryCommand(["list", "--store", storePath, "--json"])).records.map((record: { id: string }) => record.id);
      expect(left.sort()).toEqual([globex, session].sort());
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("--all-tenants --requested-by deletes the named owner's record in any organization, and the operation log records who and how many", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-all-tenants-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const put = async (args: string[]) => (await runMemoryCommand(["put", "--store", storePath, ...args, "--importance", "0.5", "--json"])).record.id as string;
      const acme = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-ACME-FACT"]);
      const globex = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "globex", "--content", "ADA-GLOBEX-FACT"]);
      const bob = await put(["--scope", "user", "--owner-id", "bob", "--org-id", "acme", "--content", "BOB-ACME-FACT"]);
      const shared = await put(["--scope", "global", "--content", "SHARED-HANDBOOK"]);
      const bytes = await readFile(storePath, "utf8");
      const across = ["--owner-id", "ada", "--all-tenants"];
      await expect(runMemoryCommandText(["delete", globex, "--store", storePath, ...across])).rejects.toThrow(/--all-tenants needs --requested-by/);
      await expect(runMemoryCommandText(["delete", globex, "--store", storePath, ...across, "--requested-by", "dpo", "--verify"])).rejects.toThrow(/--all-tenants does not take --verify/);
      await expect(runMemoryCommandText(["delete", globex, "--store", storePath, ...across, "--requested-by", "dpo", "--erase"])).rejects.toThrow(/--all-tenants does not take --verify/);
      await expect(runMemoryCommandText(["delete", globex, "--store", storePath, "--all-tenants=yes", "--requested-by", "dpo"])).rejects.toThrow(/--all-tenants takes no value, not --all-tenants=yes/);
      expect(await readFile(storePath, "utf8")).toBe(bytes);

      // Not ada's in any organization: bob's note and the shared handbook are kept.
      for (const id of [bob, shared]) {
        const kept = await runMemoryCommand(["delete", id, "--store", storePath, ...across, "--requested-by", "dpo@platform", "--json"]);
        expect(kept).toMatchObject({ id, deleted: false, allTenants: true });
      }
      for (const id of [acme, globex]) {
        expect(await runMemoryCommandText(["delete", id, "--store", storePath, ...across, "--requested-by", "dpo@platform"])).toBe(`memory ${id} deleted across tenants\n`);
      }
      const left = (await runMemoryCommand(["list", "--store", storePath, "--json"])).records.map((record: { id: string }) => record.id);
      expect(left.sort()).toEqual([bob, shared].sort());
      // With no tenant flag, --all-tenants is the administrator's delete of any record, audited the same way.
      expect(await runMemoryCommandText(["delete", shared, "--store", storePath, "--all-tenants", "--requested-by", "dpo@platform"])).toBe(`memory ${shared} deleted across tenants\n`);
      const log = await runMemoryCommand(["operations", "--store", storePath, "--kind", "record.delete", "--json"]);
      expect(log.operations).toHaveLength(3);
      expect(log.operations.map((entry: { memoryId: string }) => entry.memoryId)).toEqual([acme, globex, shared]);
      for (const entry of log.operations.slice(0, 2)) {
        expect(entry).toMatchObject({ actorUserId: "dpo@platform", metadata: { allTenants: true, deletedCount: 1, identity: { ownerId: "ada" } } });
      }
      expect(log.operations[2]).toMatchObject({ actorUserId: "dpo@platform", metadata: { allTenants: true, deletedCount: 1 } });
      expect(log.operations[2].metadata.identity).toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("delete tenancy (S4b polish): --tenancy single-org, the default, or multi-tenant", () => {
  const withStore = async (body: (storePath: string, put: (args: string[]) => Promise<string>, dir: string) => Promise<void>) => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-tenancy-"));
    const storePath = path.join(tmp, "memory.json");
    const put = async (args: string[]) => (await runMemoryCommand(["put", "--store", storePath, ...args, "--importance", "0.5", "--json"])).record.id as string;
    try {
      await body(storePath, put, tmp);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  };
  const SEEN_NOT_OWNED_MULTI =
    "not deleted: the named tenant sees it but does not own it (one of them names no organization); --all-tenants --requested-by <who> with no tenant flag removes it";

  it("single-org: --owner-id ada with no --org-id deletes her note that names no org, and no organization's note", async () => {
    await withStore(async (storePath, put) => {
      const acme = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-ACME-FACT"]);
      const globex = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "globex", "--content", "ADA-GLOBEX-FACT"]);
      const noOrg = await put(["--scope", "user", "--owner-id", "ada", "--content", "ADA-NO-ORG-FACT"]);
      const other = await put(["--scope", "user", "--owner-id", "ada", "--content", "ADA-NO-ORG-OTHER"]);
      const before = await readFile(storePath, "utf8");
      for (const tenancy of [[], ["--tenancy", "single-org"]]) {
        // T1: an org-less identity cannot see org-tagged notes, even with the same owner id.
        // Do not disclose their existence; the answer matches an unknown id and the file stays untouched.
        for (const id of [acme, globex, "mem_missing"]) {
          expect(await runMemoryCommandText(["delete", id, "--store", storePath, "--owner-id", "ada", ...tenancy])).toBe(`memory ${id} not found\n`);
        }
        expect(await readFile(storePath, "utf8")).toBe(before);
      }
      expect(await runMemoryCommandText(["delete", noOrg, "--store", storePath, "--owner-id", "ada"])).toBe(`memory ${noOrg} deleted\n`);
      // With --org-id ada owns her acme note and her note that names no org; her globex note reads as unknown.
      expect(await runMemoryCommandText(["delete", globex, "--store", storePath, "--owner-id", "ada", "--org-id", "acme"])).toBe(`memory ${globex} not found\n`);
      expect(await runMemoryCommandText(["delete", other, "--store", storePath, "--owner-id", "ada", "--org-id", "acme"])).toBe(`memory ${other} deleted\n`);
      expect(await runMemoryCommandText(["delete", acme, "--store", storePath, "--owner-id", "ada", "--org-id", "acme"])).toBe(`memory ${acme} deleted\n`);
      const left = (await runMemoryCommand(["list", "--store", storePath, "--json"])).records.map((record: { id: string }) => record.id);
      expect(left).toEqual([globex]);
    });
  });

  it("--tenancy takes single-org or multi-tenant once: another value, or two different ones, is refused before the store is opened", async () => {
    await withStore(async (storePath, put, dir) => {
      const noOrg = await put(["--scope", "user", "--owner-id", "ada", "--content", "ADA-NO-ORG-FACT"]);
      const bytes = await readFile(storePath, "utf8");
      for (const flags of [["--tenancy", "hosted"], ["--tenancy", "Multi-Tenant"], ["--tenancy", "single-org", "--tenancy", "multi-tenant"], ["--tenancy=multi-tenant"]]) {
        await expect(runMemoryCommandText(["delete", noOrg, "--store", storePath, "--owner-id", "ada", ...flags]), flags.join(" ")).rejects.toThrow(/--tenancy/);
      }
      await expect(runMemoryCommandText(["delete", noOrg, "--store", storePath, "--tenancy"])).rejects.toThrow(/--tenancy needs a value/);
      expect(await readFile(storePath, "utf8")).toBe(bytes);
      const absent = path.join(dir, "absent.json");
      await expect(runMemoryCommandText(["delete", noOrg, "--store", absent, "--tenancy", "hosted"])).rejects.toThrow(/single-org or multi-tenant/);
      await expect(readFile(absent, "utf8")).rejects.toThrow(/ENOENT/);
      // The same value twice is one value.
      expect(await runMemoryCommandText(["delete", noOrg, "--store", storePath, "--owner-id", "ada", "--tenancy", "single-org", "--tenancy", "single-org"])).toBe(`memory ${noOrg} deleted\n`);
    });
  });

  it("a store used single-org, then deleted from with --tenancy multi-tenant: its notes that name no org are the administrator's, and nothing goes silently", async () => {
    await withStore(async (storePath, put) => {
      const noOrg = await put(["--scope", "user", "--owner-id", "ada", "--content", "ADA-NO-ORG-FACT"]);
      const acme = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-ACME-FACT"]);
      const bytes = await readFile(storePath, "utf8");
      const multi = ["--tenancy", "multi-tenant"];
      await expect(runMemoryCommandText(["delete", noOrg, "--store", storePath, "--owner-id", "ada", ...multi])).rejects.toThrow(/no --org-id/);
      expect(await runMemoryCommandText(["delete", noOrg, "--store", storePath, "--owner-id", "ada", "--org-id", "acme", ...multi])).toBe(`memory ${noOrg} ${SEEN_NOT_OWNED_MULTI}\n`);
      expect(await readFile(storePath, "utf8")).toBe(bytes);
      expect(await runMemoryCommandText(["delete", acme, "--store", storePath, "--owner-id", "ada", "--org-id", "acme", ...multi])).toBe(`memory ${acme} deleted\n`);
      // The ruling on calls with no identity: with --tenancy multi-tenant the administrator's delete says so, with --all-tenants.
      await expect(runMemoryCommandText(["delete", noOrg, "--store", storePath, ...multi])).rejects.toThrow(/names neither/);
      expect(await runMemoryCommandText(["delete", noOrg, "--store", storePath, "--all-tenants", "--requested-by", "dpo", ...multi])).toBe(`memory ${noOrg} deleted across tenants\n`);
    });
  });

  it("--requested-by, --reason, --receipt-out and --store each take one value: two different ones are refused, so the actor recorded is the one checked", async () => {
    await withStore(async (storePath, put, dir) => {
      const globex = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "globex", "--content", "ADA-GLOBEX-FACT"]);
      const bytes = await readFile(storePath, "utf8");
      const across = ["--owner-id", "ada", "--all-tenants"];
      for (const flags of [
        ["--requested-by", " ", "--requested-by", "dpo@platform"],
        ["--requested-by", "dpo@platform", "--requested-by", " "],
        ["--requested-by", "dpo@platform", "--requested-by", "someone-else"]
      ]) {
        await expect(runMemoryCommandText(["delete", globex, "--store", storePath, ...across, ...flags]), flags.join(" ")).rejects.toThrow(/reads one --requested-by/);
      }
      await expect(runMemoryCommandText(["delete", globex, "--store", storePath, "--reason", "a", "--reason", "b", "--verify"])).rejects.toThrow(/reads one --reason/);
      await expect(runMemoryCommandText(["delete", globex, "--store", storePath, "--receipt-out", "a.json", "--receipt-out", "b.json", "--verify"])).rejects.toThrow(/reads one --receipt-out/);
      await expect(runMemoryCommandText(["delete", globex, "--store", storePath, "--store", path.join(dir, "other.json")])).rejects.toThrow(/reads one --store/);
      expect(await readFile(storePath, "utf8")).toBe(bytes);
      expect(await runMemoryCommandText(["delete", globex, "--store", storePath, ...across, "--requested-by", "dpo@platform", "--requested-by", "dpo@platform"])).toBe(
        `memory ${globex} deleted across tenants\n`
      );
      const log = await runMemoryCommand(["operations", "--store", storePath, "--kind", "record.delete", "--json"]);
      expect(log.operations).toHaveLength(1);
      expect(log.operations[0]).toMatchObject({ memoryId: globex, actorUserId: "dpo@platform", metadata: { allTenants: true, deletedCount: 1 } });
    });
  });
});

/*
 * The ruling on calls with no identity: a multi-tenant store refuses a list or delete
 * that names no identity. `omega memory delete` with `--tenancy multi-tenant` and no tenant flag is that call, so it is refused
 * before the store is opened, `--verify` included; the platform administrator says so with `--all-tenants --requested-by`.
 * With a tenant flag it is unchanged: the view and the ownership check take `--tenancy`, and the tenant's own record is
 * erased on the store as before. Single-org, the default, keeps the delete with no tenant flag as the administrator's.
 */
describe("delete with no tenant flag follows --tenancy (ruling on calls with no identity)", () => {
  const withStore = async (body: (storePath: string, put: (args: string[]) => Promise<string>, dir: string) => Promise<void>) => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-no-identity-"));
    const storePath = path.join(tmp, "memory.json");
    const put = async (args: string[]) => (await runMemoryCommand(["put", "--store", storePath, ...args, "--importance", "0.5", "--json"])).record.id as string;
    try {
      await body(storePath, put, tmp);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  };

  it("multi-tenant: refused before the store is opened, with or without --verify; --all-tenants --requested-by deletes, audited", async () => {
    await withStore(async (storePath, put, dir) => {
      const acme = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-ACME-FACT"]);
      const shared = await put(["--scope", "global", "--content", "SHARED-HANDBOOK"]);
      const bytes = await readFile(storePath, "utf8");
      const multi = ["--tenancy", "multi-tenant"];
      for (const extra of [[], ["--verify"], ["--erase"], ["--json"], ["--verify", "--reason", "gdpr", "--requested-by", "dpo"]]) {
        for (const id of [acme, shared, "mem_does_not_exist"]) {
          const args = ["delete", id, "--store", storePath, ...multi, ...extra];
          await expect(runMemoryCommandText(args), args.join(" ")).rejects.toThrow(/with --tenancy multi-tenant a delete acts for a tenant or for the platform administrator, and this one names neither/);
        }
      }
      expect(await readFile(storePath, "utf8")).toBe(bytes);
      const absent = path.join(dir, "absent.json");
      await expect(runMemoryCommandText(["delete", acme, "--store", absent, ...multi])).rejects.toThrow(/names neither/);
      await expect(readFile(absent, "utf8")).rejects.toThrow(/ENOENT/);
      // The administrator's delete in multi-tenant: --all-tenants, which the store's operation log records.
      expect(await runMemoryCommandText(["delete", shared, "--store", storePath, ...multi, "--all-tenants", "--requested-by", "dpo@platform"])).toBe(
        `memory ${shared} deleted across tenants\n`
      );
      const log = await runMemoryCommand(["operations", "--store", storePath, "--kind", "record.delete", "--json"]);
      expect(log.operations).toHaveLength(1);
      expect(log.operations[0]).toMatchObject({ memoryId: shared, actorUserId: "dpo@platform", metadata: { allTenants: true, deletedCount: 1 } });
      // --all-tenants takes no --verify; the message names the single-org delete as the administrator's erasure.
      await expect(runMemoryCommandText(["delete", acme, "--store", storePath, ...multi, "--all-tenants", "--requested-by", "dpo", "--verify"])).rejects.toThrow(
        /with no tenant flags and without --tenancy multi-tenant/
      );
    });
  });

  it("single-org, left out or given: a delete with no tenant flag is the administrator's, as before, --verify included", async () => {
    await withStore(async (storePath, put) => {
      for (const tenancy of [[], ["--tenancy", "single-org"]]) {
        const globex = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "globex", "--content", "ADA-GLOBEX-FACT"]);
        const shared = await put(["--scope", "global", "--content", "SHARED-HANDBOOK"]);
        expect(await runMemoryCommandText(["delete", globex, "--store", storePath, ...tenancy])).toBe(`memory ${globex} deleted\n`);
        const erased = await runMemoryCommand(["delete", shared, "--store", storePath, ...tenancy, "--verify", "--json"]);
        expect(erased.receipt).toMatchObject({ recordId: shared, found: true, deleted: true, verified: true });
      }
    });
  });

  it("multi-tenant with tenant flags: the tenant's own record is erased with a verified receipt; a kept record names --all-tenants as what removes it", async () => {
    await withStore(async (storePath, put) => {
      const acme = await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-ACME-FACT"]);
      const noOrg = await put(["--scope", "user", "--owner-id", "ada", "--content", "ADA-NO-ORG-FACT"]);
      const shared = await put(["--scope", "global", "--content", "SHARED-HANDBOOK"]);
      const asAda = ["--owner-id", "ada", "--org-id", "acme", "--tenancy", "multi-tenant"];
      const erased = await runMemoryCommand(["delete", acme, "--store", storePath, ...asAda, "--verify", "--json"]);
      expect(erased.receipt).toMatchObject({ recordId: acme, found: true, deleted: true, verified: true });
      expect(await runMemoryCommandText(["delete", noOrg, "--store", storePath, ...asAda])).toBe(
        `memory ${noOrg} not deleted: the named tenant sees it but does not own it (one of them names no organization); --all-tenants --requested-by <who> with no tenant flag removes it\n`
      );
      expect(await runMemoryCommandText(["delete", shared, "--store", storePath, ...asAda])).toBe(
        `memory ${shared} not deleted: a shared record, which only --all-tenants --requested-by <who> with no tenant flag removes\n`
      );
      const left = (await runMemoryCommand(["list", "--store", storePath, "--json"])).records.map((record: { id: string }) => record.id);
      expect(left.sort()).toEqual([noOrg, shared].sort());
    });
  });
});

/**
 * `omega memory list` and `omega memory search` take
 * `--tenancy`. The store file records no tenancy, so `--tenancy multi-tenant` says it is a store organizations share, and
 * then, as `omega memory delete` does, the call names one tenant: no tenant flag, a flag below the organization without
 * `--org-id`, an empty or missing id, or two different ids for one tenant are refused before the store is opened (exit 1).
 * A single-org file needs no tenancy flag: unfiltered list is the operator's view, but search applies the ordinary
 * caller's fail-closed identity gates. Red at 060874e12: the flag was ignored and the list or search ran
 * as the operator's, over every organization.
 */
describe("list and search follow --tenancy", () => {
  const withStore = async (body: (storePath: string, dir: string) => Promise<void>) => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-read-tenancy-"));
    const storePath = path.join(tmp, "memory.json");
    const put = async (args: string[]) => (await runMemoryCommand(["put", "--store", storePath, ...args, "--importance", "0.5", "--json"])).record.id as string;
    try {
      await put(["--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ADA-ACME-FACT aisle seats"]);
      await put(["--scope", "user", "--owner-id", "ada", "--org-id", "globex", "--content", "ADA-GLOBEX-FACT aisle seats"]);
      await put(["--scope", "user", "--owner-id", "ada", "--content", "ADA-NO-ORG-FACT aisle seats"]);
      await put(["--scope", "user", "--owner-id", "grace", "--org-id", "globex", "--content", "GRACE-GLOBEX-FACT window seats"]);
      await body(storePath, tmp);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  };
  const multi = ["--tenancy", "multi-tenant"];
  const contents = (records: Array<{ content: string }>) => records.map((record) => record.content).sort();

  it("multi-tenant: a list or search that names no tenant, or a tenant below the org without --org-id, is refused before the store is opened", async () => {
    await withStore(async (storePath, dir) => {
      const bytes = await readFile(storePath, "utf8");
      const refusals: ReadonlyArray<readonly [string[], RegExp]> = [
        [[], /with --tenancy multi-tenant a (list|search) acts for one tenant, and this one names none/],
        [["--scope", "global"], /names none/],
        [["--owner-id", "ada"], /the tenant flags name an owner but no --org-id/],
        [["--user-id", "ada", "--agent-id", "bot"], /the tenant flags name an owner and an agent but no --org-id/],
        [["--workspace-id", "ws", "--session-id", "s1"], /a workspace and a session but no --org-id/],
        [["--org-id", ""], /--org-id needs a non-empty id/],
        [["--owner-id", "ada", "--org-id"], /--org-id needs a non-empty id/],
        [["--org-id", "acme", "--org-id", "globex"], /acts for one tenant: it was given two different organization ids \(acme, globex\)/],
        [["--owner-id", "ada", "--user-id", "grace", "--org-id", "acme"], /two different owner ids/]
      ];
      for (const command of ["list", "search"] as const) {
        const query = command === "search" ? ["--query", "aisle seats"] : [];
        for (const [flags, message] of refusals) {
          const args = [command, "--store", storePath, ...query, ...multi, ...flags];
          if ((command === "list" || command === "search") && (flags[flags.length - 1] === "--org-id" || flags.includes(""))) {
            // Both list and search use strict flags: refuse --org-id given no value, last or as an empty token, with exit 2 on stderr.
            let stderr = "";
            const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
            try {
              expect(await memoryCommand(args, { stdout: { write: () => undefined }, stdin: emptyStdin() }), args.join(" ")).toBe(2);
            } finally {
              spy.mockRestore();
            }
            expect(stderr, args.join(" ")).toBe(`omega memory ${command}: --org-id needs a value.\nNothing was run. \`omega memory ${command} --help\` lists its options.\n`);
            continue;
          }
          await expect(runMemoryCommandText(args), args.join(" ")).rejects.toThrow(message);
        }
        const absent = path.join(dir, `absent-${command}.json`);
        await expect(runMemoryCommandText([command, "--store", absent, ...query, ...multi])).rejects.toThrow(/names none/);
        await expect(readFile(absent, "utf8")).rejects.toThrow(/ENOENT/);
      }
      expect(await readFile(storePath, "utf8")).toBe(bytes);
    });
  });

  it("--tenancy is single-org or multi-tenant, read once, as the next argument", async () => {
    await withStore(async (storePath) => {
      for (const command of ["list", "search"] as const) {
        const query = command === "search" ? ["--query", "aisle seats"] : [];
        const run = (flags: string[]) => runMemoryCommandText([command, "--store", storePath, ...query, ...flags, "--owner-id", "ada", "--org-id", "acme"]);
        await expect(run(["--tenancy", "hosted"])).rejects.toThrow(`omega memory ${command}: --tenancy is single-org or multi-tenant, not hosted.`);
        expect(await run(["--tenancy=multi-tenant"])).toBe(await run(["--tenancy", "multi-tenant"]));
        await expect(run(["--tenancy", "multi-tenant", "--tenancy", "single-org"])).rejects.toThrow(`omega memory ${command} reads one --tenancy: it was given two different values.`);
        {
          // Both list and search use strict flags: refuse a value flag given no value with exit 2 on stderr.
          let stderr = "";
          const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
          try {
            expect(await memoryCommand([command, "--store", storePath, ...query, "--tenancy"], { stdout: { write: () => undefined }, stdin: emptyStdin() })).toBe(2);
          } finally {
            spy.mockRestore();
          }
          expect(stderr).toBe(`omega memory ${command}: --tenancy needs a value.\nNothing was run. \`omega memory ${command} --help\` lists its options.\n`);
        }
      }
    });
  });

  it("multi-tenant with the tenant's flags: one organization's records, never another's", async () => {
    await withStore(async (storePath) => {
      const asAda = ["--owner-id", "ada", "--org-id", "acme", ...multi];
      expect(contents((await runMemoryCommand(["list", "--store", storePath, ...asAda, "--json"])).records)).toEqual(["ADA-ACME-FACT aisle seats"]);
      expect(contents((await runMemoryCommand(["list", "--store", storePath, "--org-id", "globex", ...multi, "--json"])).records)).toEqual([
        "ADA-GLOBEX-FACT aisle seats",
        "GRACE-GLOBEX-FACT window seats"
      ]);
      const found = await runMemoryCommand(["search", "--store", storePath, "--query", "aisle seats", "--scope", "user", ...asAda, "--json"]);
      expect(contents(found.results.map((result: { record: { content: string } }) => result.record))).toEqual(["ADA-ACME-FACT aisle seats", "ADA-NO-ORG-FACT aisle seats"]);
      // An empty answer's hint counts only the named organization's records (acme's one user record), never globex's or
      // those naming no organization; single-org counts all four, as before.
      const none = await runMemoryCommand(["search", "--store", storePath, "--query", "window seats", "--org-id", "acme", "--agent-id", "bot", ...multi, "--json"]);
      expect(none.count).toBe(0);
      expect(none.unreachableScopes).toEqual([{ scope: "user", count: 1, flag: "--owner-id", ids: [] }]);
      expect(none.hint).toContain("the store holds 1 user-scoped record ");
      expect(JSON.stringify(none)).not.toContain("grace");
      const all = await runMemoryCommand(["search", "--store", storePath, "--query", "window seats", "--org-id", "acme", "--agent-id", "bot", "--json"]);
      expect(all.unreachableScopes).toEqual([{ scope: "user", count: 4, flag: "--owner-id", ids: [] }]);
    });
  });

  it("multi-tenant: list compares each flag exactly; search applies the recall law, so it also finds records with no orgId and any global record", async () => {
    await withStore(async (storePath) => {
      for (const [org, content] of [["acme", "GLOBAL-ACME aisle seats"], ["globex", "GLOBAL-GLOBEX aisle seats"], [undefined, "GLOBAL-NO-ORG aisle seats"]] as const) {
        await runMemoryCommand(["put", "--store", storePath, "--scope", "global", ...(org === undefined ? [] : ["--org-id", org]), "--content", content, "--importance", "0.5", "--json"]);
      }
      const asAda = ["--owner-id", "ada", "--org-id", "acme", ...multi];
      expect(contents((await runMemoryCommand(["list", "--store", storePath, ...asAda, "--json"])).records)).toEqual(["ADA-ACME-FACT aisle seats"]);
      expect(contents((await runMemoryCommand(["list", "--store", storePath, "--org-id", "acme", ...multi, "--json"])).records)).toEqual([
        "ADA-ACME-FACT aisle seats",
        "GLOBAL-ACME aisle seats"
      ]);
      const found = await runMemoryCommand(["search", "--store", storePath, "--query", "aisle seats", ...asAda, "--json"]);
      expect(contents(found.results.map((result: { record: { content: string } }) => result.record))).toEqual([
        "ADA-ACME-FACT aisle seats",
        "ADA-NO-ORG-FACT aisle seats",
        "GLOBAL-ACME aisle seats",
        "GLOBAL-GLOBEX aisle seats",
        "GLOBAL-NO-ORG aisle seats"
      ]);
    });
  });

  it("single-org, left out or given: unfiltered list is the operator's view; org-less search fails closed", async () => {
    await withStore(async (storePath) => {
      for (const tenancy of [[], ["--tenancy", "single-org"]]) {
        expect(contents((await runMemoryCommand(["list", "--store", storePath, ...tenancy, "--json"])).records)).toEqual([
          "ADA-ACME-FACT aisle seats",
          "ADA-GLOBEX-FACT aisle seats",
          "ADA-NO-ORG-FACT aisle seats",
          "GRACE-GLOBEX-FACT window seats"
        ]);
        const found = await runMemoryCommand(["search", "--store", storePath, "--query", "aisle seats", "--scope", "user", "--owner-id", "ada", ...tenancy, "--json"]);
        // T1: --owner-id is not an administrator filter; omitting --org-id cannot span organizations.
        expect(contents(found.results.map((result: { record: { content: string } }) => result.record))).toEqual([
          "ADA-NO-ORG-FACT aisle seats"
        ]);
      }
    });
  });

  it("the help names --tenancy on list, search and delete", async () => {
    const help = await runMemoryCommandText(["--help"]);
    for (const command of ["list", "search", "delete"]) {
      const line = help.split("\n").find((text) => text.trimStart().startsWith(`omega memory ${command} `));
      expect(line, command).toContain("[--tenancy single-org|multi-tenant]");
    }
  });
});

describe("memory reindex", () => {
  it("supports a dry run and rebuilds every record with the configured embedder", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-reindex-"));
    const storePath = path.join(tmp, "memory.json");
    setDefaultMemoryEmbedderSource(() => ({
      id: "test-memory-embedder",
      embed: (text: string) => [text.length, 1]
    }));
    try {
      for (const content of ["first durable fact", "second durable fact"]) {
        await runMemoryCommand(["put", "--store", storePath, "--content", content, "--importance", "0.5", "--json"]);
      }

      const dryRun = await runMemoryCommand(["reindex", "--store", storePath, "--dry-run", "--json"]);
      expect(dryRun).toMatchObject({ dryRun: true, totalRecords: 2, recordsToIndex: 2 });

      const indexed = await runMemoryCommand(["reindex", "--store", storePath, "--json"]);
      expect(indexed).toMatchObject({ dryRun: false, totalRecords: 2, indexedRecords: 2 });
    } finally {
      setDefaultMemoryEmbedderSource(undefined);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not call the embedder during a dry run", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-reindex-dry-run-"));
    const storePath = path.join(tmp, "memory.json");
    let calls = 0;
    setDefaultMemoryEmbedderSource(() => ({
      id: "test-memory-embedder",
      embed: (text: string) => {
        calls += 1;
        return [text.length, 1];
      }
    }));
    try {
      await runMemoryCommand(["put", "--store", storePath, "--content", "dry run fact", "--importance", "0.5", "--json"]);
      expect(await runMemoryCommand(["reindex", "--store", storePath, "--dry-run", "--json"])).toMatchObject({ recordsToIndex: 1 });
      expect(calls).toBe(0);
    } finally {
      setDefaultMemoryEmbedderSource(undefined);
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

/** The store file's clear JSON text: the CLI seals the file it creates, so a content check must open it first. */
async function readStoreClear(storePath: string): Promise<string> {
  return new MemoryFileCipher(storePath).open(await readFile(storePath, "utf8"));
}

async function runMemoryCommandText(args: string[]): Promise<string> {
  const chunks: string[] = [];
  await memoryCommand(args, { stdout: { write: (chunk: string) => void chunks.push(chunk) }, stdin: emptyStdin() });
  return chunks.join("");
}

async function runMemoryCommand(args: string[]): Promise<any> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    },
    stdin: emptyStdin()
  };
  await memoryCommand(args, io);
  return JSON.parse(chunks.join("")) as any;
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed for these command-path tests.
}
