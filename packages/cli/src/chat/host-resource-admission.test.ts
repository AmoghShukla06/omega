import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createHostResourceAdmission } from "./host-resource-admission.js";

const scratch: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function lockPath(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "omega-host-admission-"));
  scratch.push(directory);
  return path.join(directory, "admission.json");
}

const healthyMetrics = () => ({ parallelism: 4, load1: 0, freeMemoryRatio: 0.8 });

describe("createHostResourceAdmission", () => {
  it("queues work at the shared active-lane cap and releases it", async () => {
    const lock = lockPath();
    const first = createHostResourceAdmission({
      lockPath: lock,
      maxConcurrent: 1,
      metrics: healthyMetrics,
    });
    const second = createHostResourceAdmission({
      lockPath: lock,
      maxConcurrent: 1,
      metrics: healthyMetrics,
      pollMs: 25,
    });
    const firstLease = await first.acquire("background-lane");
    expect(firstLease).toBeDefined();

    let settled = false;
    const secondLease = second.acquire("task-tree-child").then((lease) => {
      settled = true;
      return lease;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);

    await firstLease!.release();
    await expect(secondLease).resolves.toBeDefined();
    await (await secondLease)!.release();
  });

  it("waits for free memory and reports a visible reason", async () => {
    const lock = lockPath();
    let freeMemoryRatio = 0.1;
    const waits: string[] = [];
    const admission = createHostResourceAdmission({
      lockPath: lock,
      maxConcurrent: 2,
      minFreeMemoryRatio: 0.2,
      metrics: () => ({ parallelism: 4, load1: 0, freeMemoryRatio }),
      pollMs: 25,
      onWait: (wait) => waits.push(wait.reason),
    });
    const leasePromise = admission.acquire("society-member");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(waits).toContain("free-memory");
    freeMemoryRatio = 0.8;
    await expect(leasePromise).resolves.toBeDefined();
    await (await leasePromise)!.release();
  });

  it("cancels a queued request without taking a lease", async () => {
    const lock = lockPath();
    const controller = new AbortController();
    const admission = createHostResourceAdmission({
      lockPath: lock,
      maxConcurrent: 1,
      metrics: healthyMetrics,
    });
    const lease = await admission.acquire("background-lane");
    const pending = admission.acquire("society-member", { signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
    await lease!.release();
  });
});
