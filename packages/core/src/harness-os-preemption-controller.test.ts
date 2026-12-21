// The preemption controller acts on the P-4 law (F-L10-01 step 6): it asks `selectPreemption`, moves the
// victim to a resumable `paused` (which unwinds a governed `main` running it), and defers the victim's
// lease so its work goes back to the queue without spending a retry.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { createPreemptionController, PROCESS_PREEMPTED_METADATA_KEY } from "./harness-os-runtime.js";
import { defineHarness, HarnessSdkError, type AgentProcessResult, type HarnessHandle } from "./harness-os-sdk.js";

const SLEEPER = 'require("fs").writeFileSync("child.pid", String(process.pid)); setTimeout(() => {}, 30000);';
const dirs: string[] = [];
const pids: number[] = [];
const harnesses: HarnessHandle[] = [];
afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const harness of harnesses.splice(0)) await harness.stop();
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(read: () => T | undefined, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(10);
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function harnessWithLowWorker() {
  const baseDir = mkdtempSync(path.join(tmpdir(), "omega-preempt-ctl-"));
  dirs.push(baseDir);
  const harness = await defineHarness({ name: "preempt-ctl", sandboxOptions: { baseDir }, sandbox: "local" }).start();
  harnesses.push(harness);
  let workspaceDir: string | undefined;
  const started = harness
    .defineAgentProcess({
      name: "low-worker",
      main: async (ctx) => {
        workspaceDir = ctx.workspace.rootDir;
        await ctx.exec({ command: process.execPath, args: ["-e", SLEEPER], timeoutMs: 60_000 });
        return "finished";
      }
    })
    .start();
  const pid = await waitFor(() => {
    const file = workspaceDir === undefined ? undefined : path.join(workspaceDir, "child.pid");
    return file !== undefined && existsSync(file) ? Number(readFileSync(file, "utf8")) : undefined;
  });
  pids.push(pid);
  const processId = harness.os.processes.listProcesses({ status: "running" })[0]!.ref.id;
  const queue = harness.os.workQueue;
  queue.enqueue({ idempotencyKey: "nightly-reindex", kind: "job", payload: {}, priority: "low", processId }, { now: 1_000 });
  const lease = queue.lease("worker-1", { now: 1_000 })!;
  return { harness, queue, started, pid, processId, lease };
}

describe("createPreemptionController", () => {
  it("reclaims the low slot: the victim's main and child end, its process is paused and its lease is deferred", async () => {
    const { harness, queue, started, pid, processId, lease } = await harnessWithLowWorker();
    queue.enqueue({ idempotencyKey: "page-oncall", kind: "job", payload: {}, priority: "critical" }, { now: 2_000 });
    const controller = createPreemptionController({
      processes: harness.os.processes,
      queue,
      thresholds: { starvationMs: 500 },
      now: () => 3_000
    });
    const t0 = Date.now();
    const outcome = controller.tick();
    expect(outcome?.decision.preemptProcessId).toBe(processId);
    expect(outcome?.process.status).toBe("paused");
    const result = (await Promise.race([started, sleep(1_500).then(() => "pending" as const)])) as AgentProcessResult | "pending";
    expect(result).not.toBe("pending");
    expect(Date.now() - t0).toBeLessThan(1_000);
    await waitFor(() => (alive(pid) ? undefined : true), Math.max(0, 1_000 - (Date.now() - t0)));
    expect(alive(pid)).toBe(false);
    expect(((result as AgentProcessResult).error as HarnessSdkError).code).toBe("preempted");
    const record = harness.os.processes.getProcess(processId)!;
    expect(record.status).toBe("paused");
    expect(record.events.at(-1)?.metadata?.[PROCESS_PREEMPTED_METADATA_KEY]).toBe(true);
    const victimItem = queue.get(lease.item.id)!;
    expect(victimItem.state).toBe("queued");
    expect(victimItem.attempts).toBe(0);
    expect(queue.lease("worker-2", { now: 3_000 })?.item.idempotencyKey).toBe("page-oncall");
  });

  it("does nothing when no queued item has starved past the threshold", async () => {
    const { harness, queue, processId, lease } = await harnessWithLowWorker();
    queue.enqueue({ idempotencyKey: "page-oncall", kind: "job", payload: {}, priority: "critical" }, { now: 2_900 });
    const controller = createPreemptionController({
      processes: harness.os.processes,
      queue,
      thresholds: { starvationMs: 500 },
      now: () => 3_000
    });
    expect(controller.tick()).toBeNull();
    expect(harness.os.processes.getProcess(processId)?.status).toBe("running");
    expect(queue.get(lease.item.id)?.state).toBe("leased");
  });
});
