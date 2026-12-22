import { describe, expect, it } from "vitest";
import {
  contractFindingAfter,
  contractVerificationMetadata,
  workedSinceFailedCheck,
} from "./contract-verification-report.js";

const outcome = (verdict: "pass" | "fail" | "abstain", counterexamples: string[] = []) => ({
  verdict,
  counterexamples,
  summary: "",
  modelCalls: 1,
  probeCalls: 0,
});

describe("the contract check's report on the run", () => {
  it("is absent when no check ran", () => {
    expect(contractVerificationMetadata(undefined, 3)).toEqual({});
  });

  it("keeps a failure through a later check that gave no judgement, and says the work moved on", () => {
    const failed = contractFindingAfter(undefined, outcome("fail", ["npm test exits 1"]), 2);
    expect(workedSinceFailedCheck(failed, 2)).toBe(false);
    const later = contractFindingAfter(failed, outcome("abstain"), 4);
    expect(contractVerificationMetadata(later, 4)).toEqual({
      contractVerification: {
        verdict: "failed",
        counterexamples: ["npm test exits 1"],
        workedSinceCheck: true,
      },
    });
  });

  it("is replaced by a later pass", () => {
    const failed = contractFindingAfter(undefined, outcome("fail", ["x"]), 1);
    expect(
      contractVerificationMetadata(contractFindingAfter(failed, outcome("pass"), 2), 2),
    ).toEqual({
      contractVerification: { verdict: "passed" },
    });
  });

  it("masks a credential the checker quoted", () => {
    const key = ["sk", "ant", "api03", "x".repeat(60)].join("-");
    const failed = contractFindingAfter(undefined, outcome("fail", [`the log shows ${key}`]), 1);
    expect(failed.counterexamples[0]).toContain("the log shows");
    expect(failed.counterexamples[0]).not.toContain(key);
  });
});
