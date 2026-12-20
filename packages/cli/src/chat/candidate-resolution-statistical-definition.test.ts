import { describe, expect, it } from "vitest";
import { answerContractTaskShape } from "./answer-contract-audit.js";
import {
  SOCIETY_CANDIDATE_RESOLUTION_MARKER,
  validateCandidateResolution,
} from "./candidate-resolution.js";

const task = "Calculate the population variance of these observations, dividing by n.";

const outputWithSupportDefinition = (statisticalDefinition: string): string => {
  const contract = answerContractTaskShape(task);
  return [
    "FINAL ANSWER: 2",
    `${SOCIETY_CANDIDATE_RESOLUTION_MARKER} ${JSON.stringify({
      protocol: "omega-society-candidate-resolution/v1",
      status: "supported",
      selectedCandidate: "2",
      normalizedSelectedCandidate: "2",
      contract,
      support: {
        kind: "deterministic-computation",
        resultIds: ["computation"],
        artifactDigests: [],
        operation: "compute the requested variance",
        output: "2",
        statisticalDefinition,
      },
    })}`,
  ].join("\n");
};

describe("candidate resolution statistical definitions", () => {
  it("rejects a sample-variance receipt for a population-variance request", () => {
    const contract = answerContractTaskShape(task);
    const validation = validateCandidateResolution({
      output: outputWithSupportDefinition("sample-variance"),
      contract,
      toolResults: [],
      hasSourceQuote: () => false,
      taskText: task,
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "statistical support does not preserve the requested definition",
    );
  });
});
