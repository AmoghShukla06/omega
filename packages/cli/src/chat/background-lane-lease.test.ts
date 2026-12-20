import { describe, expect, it } from "vitest";
import {
  backgroundLaneLeaseIsLive,
  createBackgroundLaneLease,
  parseBackgroundLaneLease,
  renewBackgroundLaneLease,
} from "./background-lane-lease.js";
import { backgroundTaskFromRecord } from "./background-tasks.js";

describe("background lane leases", () => {
  it("creates and renews a process-owned lease", () => {
    const lease = createBackgroundLaneLease(1_000, 123, "lease-a", 100);
    expect(lease).toEqual({ pid: 123, leaseId: "lease-a", expiresAt: new Date(1_100).toISOString() });
    const renewed = renewBackgroundLaneLease(lease, 2_000, 500);
    expect(renewed).toEqual({ pid: 123, leaseId: "lease-a", expiresAt: new Date(2_500).toISOString() });
  });

  it("keeps a live owner running but makes expired or dead owners resumable", () => {
    const lease = createBackgroundLaneLease(1_000, 123, "lease-a", 100);
    expect(backgroundLaneLeaseIsLive(lease, 1_050, () => true)).toBe(true);
    expect(backgroundLaneLeaseIsLive(lease, 1_100, () => true)).toBe(false);
    expect(backgroundLaneLeaseIsLive(lease, 1_050, () => false)).toBe(false);
  });

  it("keeps a running record owned by a live process instead of making it stale", () => {
    const base = {
      id: "bg-1",
      target: "researcher",
      task: "inspect",
      status: "running" as const,
      startedAt: new Date(1_000).toISOString(),
      carriedTurns: 0,
    };
    expect(backgroundTaskFromRecord({ ...base, laneLease: createBackgroundLaneLease(Date.now(), process.pid, "live", 60_000) }).status)
      .toBe("running");
    expect(backgroundTaskFromRecord({ ...base, laneLease: createBackgroundLaneLease(Date.now() - 60_000, process.pid, "expired", 1) }).status)
      .toBe("stale");
  });

  it("rejects malformed persisted claims", () => {
    const expiresAt = new Date(10_000).toISOString();
    expect(parseBackgroundLaneLease({ pid: 123, leaseId: "lease-a", expiresAt: "not a date" })).toBeUndefined();
    expect(parseBackgroundLaneLease({ pid: 0, leaseId: "lease-a", expiresAt })).toBeUndefined();
    const persisted = { pid: 123, leaseId: "lease-a", expiresAt };
    expect(parseBackgroundLaneLease(persisted)).toEqual(parseBackgroundLaneLease(JSON.parse(JSON.stringify(persisted))));
  });
});
