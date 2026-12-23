import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  createTerminalBenchScheduledRunPlan,
  SqliteTerminalBenchRepairRunStore,
  SqliteTerminalBenchScheduledRunRecordStore,
  type TerminalBenchFailureCategory,
  type TerminalBenchRepairRunResult,
  type TerminalBenchRepairRunStatus
} from "./index.js";
import { runTuiCorpus } from "./tui-corpus-runner.js";

describe("SQLite Terminal-Bench run stores", () => {
  it("omega_terminal_bench_repair_runs: same-millisecond lists, limits and latest keep creation order after updates", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-10-05T12:00:00.000Z");
    const store = await SqliteTerminalBenchRepairRunStore.open(":memory:");
    try {
      const first = await store.save({ result: repairResult({ id: "z-first", status: "passed" }) });
      const second = await store.save({ result: repairResult({ id: "a-second", status: "passed" }) });
      expect([first.createdAt, second.createdAt]).toEqual([
        "2026-10-05T12:00:00.000Z", "2026-10-05T12:00:00.000Z"
      ]);
      expect((await store.list()).map((record) => record.id)).toEqual([first.id, second.id]);
      expect((await store.list({ taskId: "task-a", limit: 1 })).map((record) => record.id)).toEqual([second.id]);
      await store.save({ result: first.result, metadata: { updated: true } });
      expect((await store.latest())?.id).toBe(second.id);
      expect((await store.list()).map((record) => record.id)).toEqual([first.id, second.id]);
    } finally {
      store.close();
      vi.useRealTimers();
    }
  });

  it("persists repair runs across reopen and applies filters", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-tb-sqlite-repairs-"));
    const dbPath = path.join(tmp, "terminal-bench-runs.sqlite");

    try {
      const store = await SqliteTerminalBenchRepairRunStore.open(dbPath);
      let failedRecordId: string;
      try {
        const failed = await store.save({
          providerId: "noop-terminal",
          sandboxMode: "local",
          result: repairResult({
            id: "tb_repair_failed",
            status: "failed",
            branchId: "main",
            failureCategory: "missing_artifact"
          })
        });
        failedRecordId = failed.id;

        await store.save({
          providerId: "write-answer",
          sandboxMode: "local",
          result: repairResult({
            id: "tb_repair_resumed",
            status: "passed",
            branchId: "fix-answer",
            parentRunId: failed.id,
            resumeFromRunId: failed.id,
            inheritedSteps: 5,
            iterationsCompleted: 2
          })
        });
      } finally {
        store.close();
      }

      const reloaded = await SqliteTerminalBenchRepairRunStore.open(dbPath);
      try {
        await expect(reloaded.get("tb_repair_resumed")).resolves.toMatchObject({
          id: "tb_repair_resumed",
          taskId: "task-a",
          status: "passed",
          branchId: "fix-answer",
          parentRunId: failedRecordId,
          inheritedSteps: 5,
          providerId: "write-answer",
          sandboxMode: "local"
        });
        await expect(reloaded.list({ taskId: "task-a" })).resolves.toHaveLength(2);
        await expect(reloaded.latest({ taskId: "task-a" })).resolves.toMatchObject({ id: "tb_repair_resumed" });
        await expect(reloaded.list({ failureCategory: "missing_artifact" })).resolves.toEqual([
          expect.objectContaining({
            id: "tb_repair_failed",
            failureAnalysis: expect.objectContaining({ primaryCategory: "missing_artifact" })
          })
        ]);
        await expect(reloaded.list({ branchId: "main", status: "failed", limit: 1 })).resolves.toEqual([
          expect.objectContaining({ id: "tb_repair_failed" })
        ]);
      } finally {
        reloaded.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("persists scheduled run records across reopen and applies filters", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-tb-sqlite-scheduled-"));
    const dbPath = path.join(tmp, "terminal-bench-runs.sqlite");
    const completedPlan = createTerminalBenchScheduledRunPlan({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      lastRunAt: "2026-05-24T00:00:00.000Z",
      runId: "scheduled-completed",
      outputDir: ".omega/bench-runs"
    });
    const failedPlan = createTerminalBenchScheduledRunPlan({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-27T00:00:00.000Z",
      lastRunAt: "2026-05-25T00:00:00.000Z",
      runId: "scheduled-failed",
      outputDir: ".omega/bench-runs"
    });

    try {
      const store = await SqliteTerminalBenchScheduledRunRecordStore.open(dbPath);
      try {
        await store.save({ plan: completedPlan, status: "planned", metadata: { source: "sqlite-test" } });
        await store.save({
          plan: completedPlan,
          status: "completed",
          startedAt: "2026-05-26T00:01:00.000Z",
          endedAt: "2026-05-26T00:30:00.000Z",
          exitCode: 0,
          metadata: { source: "sqlite-test" }
        });
        await store.save({
          plan: failedPlan,
          status: "failed",
          startedAt: "2026-05-27T00:01:00.000Z",
          endedAt: "2026-05-27T00:05:00.000Z",
          exitCode: 2,
          error: "benchmark command failed"
        });
      } finally {
        store.close();
      }

      const reloaded = await SqliteTerminalBenchScheduledRunRecordStore.open(dbPath);
      try {
        await expect(reloaded.get(`${completedPlan.scheduleId}-${completedPlan.runId}`)).resolves.toMatchObject({
          scheduleId: "nightly-public-subset",
          runId: "scheduled-completed",
          status: "completed",
          exitCode: 0,
          startedAt: "2026-05-26T00:01:00.000Z"
        });
        await expect(reloaded.list({ status: "completed" })).resolves.toEqual([
          expect.objectContaining({ runId: "scheduled-completed" })
        ]);
        await expect(reloaded.list({ scheduleId: "nightly-public-subset", due: true })).resolves.toHaveLength(2);
        await expect(reloaded.latest({ scheduleId: "nightly-public-subset" })).resolves.toMatchObject({
          runId: "scheduled-failed",
          status: "failed",
          error: "benchmark command failed"
        });
      } finally {
        reloaded.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reports a full disk, also when SQLite already ended the transaction itself", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-tb-sqlite-full-"));
    const repairs = await SqliteTerminalBenchRepairRunStore.open(path.join(tmp, "repairs.sqlite"));
    const scheduled = await SqliteTerminalBenchScheduledRunRecordStore.open(path.join(tmp, "scheduled.sqlite"));
    const { exec } = DatabaseSync.prototype;
    const failure = Object.assign(new Error("database or disk is full"), { errcode: 13 });
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!sql.startsWith("COMMIT")) return exec.call(this, sql);
      exec.call(this, "ROLLBACK;");
      throw failure;
    });
    try {
      await expect(repairs.save({ result: repairResult({ id: "full", status: "passed" }) })).rejects.toBe(failure);
      const plan = createTerminalBenchScheduledRunPlan({
        scheduleId: "nightly", presetId: "public-subset", agent: "omega-terminal-agent", model: "futureagi/omega-terminal",
        now: "2026-05-26T00:00:00.000Z", lastRunAt: "2026-05-24T00:00:00.000Z", runId: "full", outputDir: ".omega/bench-runs"
      });
      await expect(scheduled.save({ plan, status: "planned" })).rejects.toBe(failure);
      const corpusPath = path.join(tmp, "corpus.json");
      await writeFile(corpusPath, JSON.stringify([{ id: "one", prompt: "wait" }]));
      await expect(runTuiCorpus({
        corpusPath, statePath: path.join(tmp, "corpus.sqlite"), runner: async () => ({ status: "deferred" })
      })).rejects.toBe(failure);
    } finally {
      spy.mockRestore();
      repairs.close();
      scheduled.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function repairResult(options: {
  readonly id: string;
  readonly status: TerminalBenchRepairRunStatus;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly inheritedSteps?: number;
  readonly iterationsCompleted?: number;
  readonly failureCategory?: TerminalBenchFailureCategory;
}): TerminalBenchRepairRunResult {
  return {
    id: options.id,
    taskId: "task-a",
    status: options.status,
    ...(options.branchId !== undefined ? { branchId: options.branchId } : {}),
    ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
    ...(options.resumeFromRunId !== undefined ? { resumeFromRunId: options.resumeFromRunId } : {}),
    inheritedSteps: options.inheritedSteps ?? 0,
    startedAt: "2026-05-26T00:00:00.000Z",
    endedAt: "2026-05-26T00:01:00.000Z",
    durationMs: 60_000,
    iterationsCompleted: options.iterationsCompleted ?? 1,
    steps: [],
    ...(options.failureCategory !== undefined ? { failureAnalysis: failureAnalysis(options.failureCategory) } : {})
  };
}

function failureAnalysis(category: TerminalBenchFailureCategory): TerminalBenchRepairRunResult["failureAnalysis"] {
  return {
    generatedAt: "2026-05-26T00:01:00.000Z",
    primaryCategory: category,
    findings: [
      {
        id: `finding-${category}`,
        category,
        severity: "warning",
        message: "Representative persisted failure finding.",
        remediation: "Use the persisted finding to seed the next repair attempt.",
        evidencePreview: "bounded evidence"
      }
    ],
    learningSignals: [
      {
        id: `signal-${category}`,
        category,
        lesson: "Preserve failed repair evidence for replay and targeted learning.",
        evidenceRefs: [`finding-${category}`],
        promotionAllowed: false,
        reviewRequired: true,
        suggestedScope: "procedural-review",
        blockedPromotionTags: ["terminal-bench-failure"]
      }
    ]
  };
}
