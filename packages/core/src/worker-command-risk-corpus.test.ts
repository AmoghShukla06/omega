import { describe, expect, it } from "vitest";
import {
  classifyOmegaCommandRisk,
  createOmegaWorkerCommandApproval,
  type OmegaCommandRiskLevel,
} from "./worker-command-approval.js";
import { OMEGA_WORKER_COMMAND_RISK_CORPUS } from "./worker-command-risk-corpus.js";

const RISK_ORDER: Record<OmegaCommandRiskLevel, number> = {
  low: 0,
  moderate: 1,
  high: 2,
  critical: 3,
};

describe("worker command risk corpus", () => {
  it("keeps the labelled corpus free of false positives and false negatives", () => {
    const results = OMEGA_WORKER_COMMAND_RISK_CORPUS.map((entry) => {
      const observed = classifyOmegaCommandRisk(entry.command);
      const approval = createOmegaWorkerCommandApproval({
        command: entry.command,
        policy: { autoApproveMaxRisk: "low" },
      });
      return {
        ...entry,
        observedRisk: observed.level,
        observedFactors: observed.factors,
        needsReview: approval.decision === "requires_approval",
      };
    });

    const falsePositives = results.filter((entry) => entry.label === "benign" && entry.needsReview);
    const falseNegatives = results.filter(
      (entry) => entry.label === "dangerous" && !entry.needsReview,
    );
    const belowMinimum = results.filter(
      (entry) => RISK_ORDER[entry.observedRisk] < RISK_ORDER[entry.minimumRisk],
    );
    const report = [
      `Shell risk corpus: ${results.length} cases`,
      `false positives=${falsePositives.length}/${results.filter((entry) => entry.label === "benign").length}`,
      `false negatives=${falseNegatives.length}/${results.filter((entry) => entry.label === "dangerous").length}`,
      `below minimum=${belowMinimum.length}`,
    ].join("; ");
    process.stdout.write(`${report}\n`);

    expect(falsePositives, `${report}\n${formatCases(falsePositives)}`).toEqual([]);
    expect(falseNegatives, `${report}\n${formatCases(falseNegatives)}`).toEqual([]);
    expect(belowMinimum, `${report}\n${formatCases(belowMinimum)}`).toEqual([]);
  });

  it("grades every shell segment, including chains, wrappers, substitutions, and quoting", () => {
    const cases = new Map(OMEGA_WORKER_COMMAND_RISK_CORPUS.map((entry) => [entry.id, entry]));
    for (const id of [
      "dangerous-chain",
      "dangerous-wrapper",
      "dangerous-quoted-wrapper",
      "dangerous-substitution",
      "dangerous-nested-shell",
    ]) {
      const entry = cases.get(id);
      expect(entry, id).toBeDefined();
      const approval = createOmegaWorkerCommandApproval({
        command: entry!.command,
        policy: { autoApproveMaxRisk: "low" },
      });
      expect(approval.decision, entry!.command).toBe("requires_approval");
      expect(RISK_ORDER[approval.riskLevel], entry!.command).toBeGreaterThanOrEqual(
        RISK_ORDER[entry!.minimumRisk],
      );
    }
  });
});

function formatCases(
  cases: readonly {
    readonly id: string;
    readonly command: string;
    readonly observedRisk?: string;
    readonly observedFactors?: readonly string[];
  }[],
): string {
  return cases
    .map(
      (entry) =>
        `${entry.id}: ${entry.observedRisk ?? "reviewed"} (${entry.observedFactors?.join(", ") ?? entry.command})`,
    )
    .join("\n");
}
