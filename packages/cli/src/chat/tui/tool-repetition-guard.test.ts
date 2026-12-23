import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_REPETITION_PROTOCOL,
  type Message,
  type ToolRepetitionDecision,
} from "@omega/core";
import {
  computeCoverageAdvisoryPolicy,
  isRetrievalDeadlineEnforced,
  resolveMaxToolCallsPerTurn,
  resolveToolRepetitionGuardMode,
  shouldDeliverToolRepetitionNotice,
  sourceDiversityContinuationPolicy,
  toolCallCapStopReceipt,
  toolRepetitionGuardResponse,
  toolRepetitionVisibleReceipt,
} from "./tool-repetition-guard.js";

const finalizeDecision: ToolRepetitionDecision = {
  protocol: OMEGA_TOOL_REPETITION_PROTOCOL,
  action: "finalize",
  notices: [],
  reason: "post_artifact_compute_retrieval_convergence",
  finalizationBasis: "retrieval_deadline",
  rollingCallCount: 16,
  postComputeRetrievals: 8,
  materialComputeObserved: false,
  artifactComputeObserved: false,
};

const artifactComputeDecision: ToolRepetitionDecision = {
  protocol: OMEGA_TOOL_REPETITION_PROTOCOL,
  action: "continue",
  notices: [{
    protocol: OMEGA_TOOL_REPETITION_PROTOCOL,
    kind: "post_artifact_compute_convergence",
    level: "advisory",
    count: 0,
    threshold: 0,
    modelInstruction: "check coverage",
  }],
  rollingCallCount: 2,
  postComputeRetrievals: 0,
  materialComputeObserved: true,
  artifactComputeObserved: true,
};

describe("tool repetition guard policy", () => {
  it.each([
    [undefined, "enforce"],
    ["", "enforce"],
    ["unexpected", "enforce"],
    ["0", "off"],
    [" FALSE ", "off"],
    ["Off", "off"],
    [" advisory ", "advisory"],
  ] as const)("resolves %j to %s", (value, expected) => {
    expect(resolveToolRepetitionGuardMode(value)).toBe(expected);
  });

  it.each([
    [undefined, 32],
    ["", 32],
    ["not-a-number", 32],
    ["0", 1],
    ["-9", 1],
    ["17.9", 17],
    ["256", 256],
    ["999", 256],
  ] as const)("resolves enforce-mode max tool calls %j to %s", (value, expected) => {
    expect(resolveMaxToolCallsPerTurn("enforce", value)).toBe(expected);
  });

  it("leaves off and advisory modes uncapped even when an override is present", () => {
    expect(resolveMaxToolCallsPerTurn("off", "12")).toBeUndefined();
    expect(resolveMaxToolCallsPerTurn("advisory", "12")).toBeUndefined();
  });

  it("explains how to resume after a tool-call cap", () => {
    expect(toolCallCapStopReceipt(32)).toBe(
      "Tool-call limit reached (32 calls); the turn stopped with partial work. Type /continue to resume with a fresh tool budget.",
    );
  });

  it("enforces finalization only in enforce mode while preserving injected messages", () => {
    const messages: Message[] = [{ role: "user", content: "synthesize now" }];
    expect(toolRepetitionGuardResponse("enforce", finalizeDecision, messages)).toEqual({
      action: "finalize",
      reason: "post_artifact_compute_retrieval_convergence",
      finalizationBasis: "retrieval_deadline",
      messages,
    });
    expect(toolRepetitionGuardResponse("advisory", finalizeDecision, messages)).toBe(messages);
    expect(toolRepetitionGuardResponse("off", undefined, messages)).toBe(messages);
    expect(toolRepetitionGuardResponse("advisory", finalizeDecision, [])).toBeUndefined();
  });

  it.each([
    [false, false, "none"],
    [false, true, "none"],
    [true, false, "continue"],
    [true, true, "warn"],
  ] as const)(
    "resolves source-diversity singleSource=%s deadline=%s to %s",
    (singleSource, deadline, expected) => {
      expect(sourceDiversityContinuationPolicy(singleSource, deadline)).toBe(expected);
    },
  );

  it("distinguishes an enforced retrieval deadline from advisory observation", () => {
    expect(isRetrievalDeadlineEnforced("enforce", finalizeDecision)).toBe(true);
    expect(isRetrievalDeadlineEnforced("advisory", finalizeDecision)).toBe(false);
    expect(isRetrievalDeadlineEnforced("off", finalizeDecision)).toBe(false);
    expect(isRetrievalDeadlineEnforced("enforce", undefined)).toBe(false);
  });

  it("injects one compute-coverage advisory without duplicating the artifact count-0 notice", () => {
    expect(computeCoverageAdvisoryPolicy("off", true, true, false, undefined)).toBe("none");
    expect(computeCoverageAdvisoryPolicy("advisory", false, true, false, undefined)).toBe("none");
    expect(computeCoverageAdvisoryPolicy("advisory", true, false, false, undefined)).toBe("none");
    expect(computeCoverageAdvisoryPolicy("advisory", true, true, true, undefined)).toBe("none");
    expect(computeCoverageAdvisoryPolicy("advisory", true, true, false, undefined)).toBe("inject");
    expect(computeCoverageAdvisoryPolicy("enforce", true, true, false, undefined)).toBe("inject");
    expect(computeCoverageAdvisoryPolicy("advisory", true, true, false, artifactComputeDecision))
      .toBe("covered_by_artifact_notice");
    expect(computeCoverageAdvisoryPolicy("enforce", true, true, false, artifactComputeDecision))
      .toBe("covered_by_artifact_notice");
    expect(computeCoverageAdvisoryPolicy("enforce", false, false, false, artifactComputeDecision))
      .toBe("covered_by_artifact_notice");
  });

  it("suppresses only a later duplicate count-0 checklist", () => {
    const countZero = artifactComputeDecision.notices[0]!;
    expect(shouldDeliverToolRepetitionNotice(false, countZero)).toBe(true);
    expect(shouldDeliverToolRepetitionNotice(true, countZero)).toBe(false);
    for (const count of [3, 5, 8]) {
      expect(shouldDeliverToolRepetitionNotice(true, { ...countZero, count, threshold: count })).toBe(true);
    }
    expect(shouldDeliverToolRepetitionNotice(true, {
      ...countZero,
      kind: "cross_tool_resource_repetition",
    })).toBe(true);
  });

  it("renders payload-free receipts for search and exact-call stagnation", () => {
    const base = {
      protocol: OMEGA_TOOL_REPETITION_PROTOCOL,
      level: "advisory" as const,
      count: 3,
      threshold: 3,
      modelInstruction: "private model guidance",
    };
    expect(toolRepetitionVisibleReceipt({
      ...base,
      kind: "search_candidate_backlog",
    })).toContain("3 candidate-bearing searches");
    expect(toolRepetitionVisibleReceipt({
      ...base,
      kind: "search_candidate_stagnation",
      signatureHash: "a".repeat(64),
    })).toContain("added no new candidate URLs");
    expect(toolRepetitionVisibleReceipt({
      ...base,
      kind: "same_call_stagnation",
      signatureHash: "b".repeat(64),
    })).toContain("finalization or a genuinely different strategy");
    expect(JSON.stringify([
      toolRepetitionVisibleReceipt({ ...base, kind: "search_candidate_backlog" }),
      toolRepetitionVisibleReceipt({
        ...base,
        kind: "search_candidate_stagnation",
        signatureHash: "a".repeat(64),
      }),
      toolRepetitionVisibleReceipt({
        ...base,
        kind: "same_call_stagnation",
        signatureHash: "b".repeat(64),
      }),
    ])).not.toContain("private model guidance");
    expect(JSON.stringify([
      toolRepetitionVisibleReceipt({
        ...base,
        kind: "same_call_stagnation",
        signatureHash: "b".repeat(64),
      }),
    ])).not.toContain("b".repeat(64));
  });
});
