import { describe, expect, it } from "vitest";
import {
  hourlyComputeRateUsd,
  SandboxMeteringLedger,
  SEALED_SANDBOX_PRICING
} from "./warm-pool.js";

describe("hosted sandbox metering matches the published price (2 vCPU / 4 GiB active + paused)", () => {
  it("bills 2 vCPU / 4 GiB for 1 active hour at $0.156 (vCPU + RAM) and 1 paused hour at $0.00", () => {
    expect(SEALED_SANDBOX_PRICING.cpuPerVcpuHourUsd).toBe(0.048);
    expect(SEALED_SANDBOX_PRICING.ramPerGibHourUsd).toBe(0.015);
    expect(SEALED_SANDBOX_PRICING.pausedComputePerHourUsd).toBe(0);
    expect(hourlyComputeRateUsd({ vcpu: 2, memoryGib: 4 })).toBeCloseTo(0.156, 8);

    const ledger = new SandboxMeteringLedger("sbx-ref1612", { vcpu: 2, memoryGib: 4 });
    ledger.markBootSucceeded(1000);
    ledger.pause(4600); // 3600s active = 1 hour -> 2 x $0.048 + 4 x $0.015 = $0.156
    ledger.terminate(8200); // 3600s paused = 1 hour -> $0.00

    const summary = ledger.summary(8200);
    expect(summary.activeSeconds).toBe(3600);
    expect(summary.pausedSeconds).toBe(3600);
    const [active, paused] = summary.segments;
    expect(active?.state).toBe("active");
    expect(active?.costUsd).toBeCloseTo(0.156, 6);
    expect(paused?.state).toBe("paused");
    expect(paused?.costUsd).toBe(0);
    expect(summary.computeCostUsd).toBeCloseTo(0.156, 6);
    expect(summary.totalCostUsd).toBeCloseTo(0.156, 6);
    expect(summary.overlapViolations).toBe(0);
  });
});
