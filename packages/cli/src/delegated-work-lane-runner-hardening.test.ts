import { describe, expect, it } from "vitest";
import { runDelegatedWorkWorkerPoolJobs, type DelegatedWorkWorkerPoolJob } from "./delegated-work-lane-runner.js";

/**
 * The lane runner when a worker crashes (its run throws), is killed (a signal exit code) or hangs, plus the
 * invariants over any mix: each job runs once, results keep job order, concurrency is never exceeded.
 */
const job = (workerId: string, attempt = 1): DelegatedWorkWorkerPoolJob => ({ workerId, runArgs: [workerId], attempt, executor: "delegated_work_mailbox" });

describe("delegated-work lane runner under crashing, killed and hung workers", () => {
  it("a worker whose run throws is recorded as a failed run with its error; the other lanes' runs are kept", async () => {
    const result = await runDelegatedWorkWorkerPoolJobs([job("a"), job("b"), job("c")], {
      concurrency: 2,
      continueOnFailure: true,
      executeJob: async (j) => {
        if (j.workerId === "b") throw new Error("mailbox file is corrupt");
        await new Promise((r) => setTimeout(r, 5));
        return 0;
      }
    });
    expect(result.failure).toBe(true);
    expect(result.workerRuns).toEqual([
      { workerId: "a", attempt: 1, executor: "delegated_work_mailbox", exitCode: 0 },
      { workerId: "b", attempt: 1, executor: "delegated_work_mailbox", exitCode: 1, error: "mailbox file is corrupt" },
      { workerId: "c", attempt: 1, executor: "delegated_work_mailbox", exitCode: 0 }
    ]);
  });

  it("a crash without continue-on-failure stops new lanes but waits for the runs already started", async () => {
    const finished: string[] = [];
    const result = await runDelegatedWorkWorkerPoolJobs([job("slow"), job("crash"), job("never")], {
      concurrency: 2,
      continueOnFailure: false,
      executeJob: async (j) => {
        if (j.workerId === "crash") throw new Error("boom");
        await new Promise((r) => setTimeout(r, 20));
        finished.push(j.workerId);
        return 0;
      }
    });
    expect(finished).toEqual(["slow"]);
    expect(result.workerRuns.map((r) => [r.workerId, r.exitCode])).toEqual([["slow", 0], ["crash", 1]]);
    expect(result.failure).toBe(true);
  });

  it("a crash after a failure that lets the queue go on still stops new lanes, and the failure is kept", async () => {
    const result = await runDelegatedWorkWorkerPoolJobs([job("crash"), job("never")], {
      concurrency: 1,
      continueOnFailure: false,
      executeJob: async (_job, onDeliveryFailed) => {
        onDeliveryFailed({ stops: false, lasts: true });
        throw new Error("boom");
      }
    });
    expect(result.workerRuns.map((r) => [r.workerId, r.exitCode])).toEqual([["crash", 1]]);
    expect(result.lastingFailures).toEqual(["crash"]);
  });

  it("a non-Error throw is still recorded, as text", async () => {
    const result = await runDelegatedWorkWorkerPoolJobs([job("x")], {
      concurrency: 1,
      continueOnFailure: false,
      executeJob: async () => { throw "killed by SIGKILL"; }
    });
    expect(result.workerRuns).toEqual([{ workerId: "x", attempt: 1, executor: "delegated_work_mailbox", exitCode: 1, error: "killed by SIGKILL" }]);
  });

  it("a killed worker (signal exit code) is a failure, recorded with its code", async () => {
    const result = await runDelegatedWorkWorkerPoolJobs([job("k"), job("ok")], {
      concurrency: 1,
      continueOnFailure: true,
      executeJob: async (j) => (j.workerId === "k" ? 137 : 0)
    });
    expect(result.failure).toBe(true);
    expect(result.workerRuns.map((r) => r.exitCode)).toEqual([137, 0]);
  });

  it("a hung worker does not stop the other lane from draining the queue", async () => {
    let release!: () => void;
    const hung = new Promise<number>((resolve) => { release = () => resolve(0); });
    const done: string[] = [];
    const running = runDelegatedWorkWorkerPoolJobs([job("hang"), job("b"), job("c"), job("d")], {
      concurrency: 2,
      continueOnFailure: false,
      executeJob: async (j) => {
        if (j.workerId === "hang") return hung;
        done.push(j.workerId);
        return 0;
      }
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toEqual(["b", "c", "d"]);
    release();
    const result = await running;
    expect(result.workerRuns.map((r) => r.workerId)).toEqual(["hang", "b", "c", "d"]);
    expect(result.failure).toBe(false);
  });

  it("property: each job runs once, results keep job order, concurrency is never exceeded", async () => {
    let seed = 11;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 60; round += 1) {
      const count = 1 + Math.floor(rand() * 8);
      const concurrency = Math.floor(rand() * 5) - 1; // -1..3: a non-positive value runs one lane
      const continueOnFailure = rand() < 0.5;
      const outcomes = Array.from({ length: count }, () => (rand() < 0.2 ? "throw" : rand() < 0.2 ? 2 : 0));
      const runs = new Map<string, number>();
      let active = 0;
      let peak = 0;
      const result = await runDelegatedWorkWorkerPoolJobs(outcomes.map((_, i) => job(`w${i}`)), {
        concurrency,
        continueOnFailure,
        executeJob: async (j) => {
          runs.set(j.workerId, (runs.get(j.workerId) ?? 0) + 1);
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, Math.floor(rand() * 3)));
          active -= 1;
          const outcome = outcomes[Number(j.workerId.slice(1))]!;
          if (outcome === "throw") throw new Error("crash");
          return outcome;
        }
      });
      expect([...runs.values()].every((n) => n === 1)).toBe(true);
      expect(peak).toBeLessThanOrEqual(Math.max(1, concurrency));
      const order = result.workerRuns.map((r) => Number(String(r.workerId).slice(1)));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(result.workerRuns).toHaveLength(runs.size);
      const failed = outcomes.some((o, i) => o !== 0 && runs.has(`w${i}`));
      expect(result.failure).toBe(failed);
      if (continueOnFailure) expect(runs.size).toBe(count);
    }
  });
});
