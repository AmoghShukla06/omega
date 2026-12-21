import { validateAgainstSchema, type ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
  type SocietyCandidateResolutionReceipt,
} from "../society/candidate-reconciliation.js";
import { parseCandidateResolutionOutput } from "./candidate-resolution.js";
import {
  appendHiddenCandidateResolutionMarker,
  CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
  CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES,
  CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES,
  createCandidateResolutionSubmissionTools,
  serializeCandidateResolutionMarker,
  UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
  type CandidateResolutionRuntimeContract,
  type CandidateResolutionSubmissionSink,
  type CandidateResolutionUnresolvedReasonCode,
} from "./candidate-resolution-submission-tool.js";

const RUNTIME_CONTRACT: CandidateResolutionRuntimeContract = {
  sourceRepresentation: true,
  completePeriodPanel: true,
  collectionCardinality: true,
  collectionOutputMode: "aggregate",
  coherentRatioGranularity: true,
  expectedCollectionArity: 4,
  expectedPeriodCount: 3,
};

const UNRESOLVED_REASONS: Readonly<Record<CandidateResolutionUnresolvedReasonCode, string>> = {
  evidence_incomplete: "settled evidence is incomplete",
  evidence_conflicting: "settled evidence is conflicting",
  candidate_unsupported: "the terminal candidate is not supported by settled evidence",
};

function supportedReceipt(
  selectedCandidate = "candidate-a",
): SocietyCandidateResolutionReceipt {
  return {
    protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
    status: "supported",
    selectedCandidate,
    normalizedSelectedCandidate: selectedCandidate,
    contract: { ...RUNTIME_CONTRACT },
    support: {
      kind: "deterministic-computation",
      resultIds: ["result-a", "result-b"],
      artifactDigests: ["digest-a"],
      quote: "recorded excerpt",
      operation: "bounded transform",
      output: selectedCandidate,
      sourceBasis: "recorded payload",
      sourceVintage: "release-a",
      comparisonVintage: "release-b",
      predicate: "all requested members",
      requestedMemberCount: 4,
      coveredMemberCount: 4,
      matchedExamples: ["member-a"],
      excludedExamples: [],
      independentCrossCheck: true,
      vintageResolution: "comparison-reconciled",
    },
  };
}

function candidateInput(
  selectedCandidate = "candidate-a",
  support: NonNullable<SocietyCandidateResolutionReceipt["support"]> =
    supportedReceipt(selectedCandidate).support!,
) {
  return {
    generationToken: "turn-a",
    selectedCandidate,
    support,
  };
}

function unresolvedInput(
  reasonCode: CandidateResolutionUnresolvedReasonCode = "evidence_incomplete",
) {
  return { generationToken: "turn-a", reasonCode };
}

function makeTools(options: {
  readonly generationToken?: string | number;
  readonly contract?: CandidateResolutionRuntimeContract;
  readonly sink?: CandidateResolutionSubmissionSink;
  readonly isCurrent?: () => boolean;
} = {}) {
  const sink = options.sink ?? {};
  const tools = createCandidateResolutionSubmissionTools({
    generationToken: options.generationToken ?? "turn-a",
    runtimeContract: options.contract ?? RUNTIME_CONTRACT,
    sink,
    ...(options.isCurrent !== undefined ? { isCurrent: options.isCurrent } : {}),
  });
  return { sink, ...tools };
}

function execute(tool: ToolDefinition, input: unknown): Record<string, unknown> {
  return tool.execute(input as never, {} as never) as Record<string, unknown>;
}

function expectSchemaValid(tool: ToolDefinition, input: unknown): void {
  expect(validateAgainstSchema(input, tool.inputSchema)).toEqual({ valid: true, errors: [] });
}

function expectSchemaInvalid(tool: ToolDefinition, input: unknown): void {
  expect(validateAgainstSchema(input, tool.inputSchema).valid).toBe(false);
}

describe("candidate-resolution typed submission tools", () => {
  it("publishes two disjoint strict schemas without exposing the exact generation", () => {
    const { candidate, unresolved } = makeTools({ generationToken: 9 });
    const candidateSchema = candidate.inputSchema as Record<string, any>;
    const unresolvedSchema = unresolved.inputSchema as Record<string, any>;

    expect(CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES).toEqual([
      CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
      UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
    ]);
    expect(candidate.name).toBe(CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME);
    expect(unresolved.name).toBe(UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME);
    for (const tool of [candidate, unresolved]) {
      expect(tool.annotations).toMatchObject({
        readOnly: true,
        destructive: false,
        idempotent: false,
        openWorld: false,
        metadata: { internal: true, authoritative: false },
      });
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect((tool.inputSchema as Record<string, any>).properties.generationToken).toEqual({
        type: "integer",
        minimum: 0,
      });
      expect(JSON.stringify(tool.inputSchema)).not.toContain("9");
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"oneOf"');
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"proposal"');
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"receipt"');
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"protocol"');
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"status"');
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"contract"');
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"normalizedSelectedCandidate"');
    }

    expect(candidateSchema.required).toEqual([
      "generationToken",
      "selectedCandidate",
      "support",
    ]);
    expect(candidateSchema.properties.selectedCandidate).toEqual({
      type: "string",
      minLength: 1,
    });
    expect(candidateSchema.properties).not.toHaveProperty("reasonCode");
    expect(candidateSchema.properties.support.additionalProperties).toBe(false);
    expect(candidateSchema.properties.support.properties).not.toHaveProperty("supersessions");
    expect(candidateSchema.properties.support.properties).not.toHaveProperty(
      "computationFingerprints",
    );

    expect(unresolvedSchema.required).toEqual(["generationToken", "reasonCode"]);
    expect(unresolvedSchema.properties.reasonCode).toEqual({
      type: "string",
      enum: [...CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES],
    });
    expect(unresolvedSchema.properties).not.toHaveProperty("selectedCandidate");
    expect(unresolvedSchema.properties).not.toHaveProperty("support");
  });

  it.each([
    ["minimal support", candidateInput("candidate-minimal", {
      kind: "opened-source",
      resultIds: [],
      artifactDigests: [],
    })],
    ["full support", candidateInput()],
    // minLength accepts this value, so the structural parser must accept it too. The unchanged
    // semantic validator remains responsible for rejecting its empty normalization.
    ["whitespace candidate", candidateInput("   ")],
  ])("accepts every schema-valid candidate fixture: %s", (_label, input) => {
    const { sink, candidate } = makeTools();
    expectSchemaValid(candidate, input);
    expect(execute(candidate, input)).toMatchObject({
      ok: true,
      accepted: true,
      authoritative: false,
      code: "accepted",
    });
    expect(sink.accepted?.receipt.status).toBe("supported");
  });

  it.each(CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES)(
    "accepts schema-valid unresolved reason code %s and derives its reason",
    (reasonCode) => {
      const { sink, unresolved } = makeTools();
      const input = unresolvedInput(reasonCode);
      expectSchemaValid(unresolved, input);
      expect(execute(unresolved, input)).toMatchObject({
        ok: true,
        accepted: true,
        authoritative: false,
        code: "accepted",
      });
      expect(sink.accepted?.receipt).toEqual({
        protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
        status: "unresolved",
        contract: RUNTIME_CONTRACT,
        reason: UNRESOLVED_REASONS[reasonCode],
      });
    },
  );

  it("carries a requested statistical definition in the receipt contract and support", () => {
    const contract: CandidateResolutionRuntimeContract = {
      sourceRepresentation: false,
      completePeriodPanel: false,
      collectionCardinality: false,
      coherentRatioGranularity: false,
      statisticalDefinition: "population-variance",
    };
    const { sink, candidate } = makeTools({ contract });
    const support = {
      kind: "deterministic-computation" as const,
      resultIds: ["variance-compute"],
      artifactDigests: [],
      operation: "population variance of the supplied values",
      output: "2",
      statisticalDefinition: "population-variance",
    };
    const input = { generationToken: "turn-a", selectedCandidate: "2", support };
    expectSchemaValid(candidate, input);
    expect(execute(candidate, input)).toMatchObject({ accepted: true, code: "accepted" });
    expect(sink.accepted?.receipt.contract).toEqual(contract);
    expect(sink.accepted?.receipt.support?.statisticalDefinition).toBe("population-variance");
  });

  it("derives and clones the supported host receipt", () => {
    const { sink, candidate } = makeTools();
    const input = candidateInput();
    const out = execute(candidate, input);

    expect(out).toEqual({
      ok: true,
      accepted: true,
      authoritative: false,
      code: "accepted",
      message:
        "Candidate-resolution payload recorded for host validation; this acknowledgement does not approve the candidate.",
    });
    expect(JSON.stringify(out)).not.toContain("candidate-a");
    expect(sink.accepted).toEqual({
      generationToken: "turn-a",
      receipt: supportedReceipt(),
    });
    expect(sink.accepted?.receipt.protocol).toBe(SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL);
    expect(sink.accepted?.receipt.status).toBe("supported");
    expect(sink.accepted?.receipt.contract).toEqual(RUNTIME_CONTRACT);
    expect(sink.accepted?.receipt.contract).not.toBe(RUNTIME_CONTRACT);
    expect(sink.accepted?.receipt.normalizedSelectedCandidate).toBe("candidate-a");
    expect(sink.accepted?.receipt.support).not.toBe(input.support);
    expect(sink.accepted?.receipt.support?.resultIds).not.toBe(input.support.resultIds);
  });

  it("shares one accepted fence across candidate then unresolved tools", () => {
    const { sink, candidate, unresolved } = makeTools();
    expect(execute(candidate, candidateInput("candidate-first"))).toMatchObject({
      accepted: true,
      code: "accepted",
    });
    expect(execute(unresolved, unresolvedInput())).toEqual({
      ok: false,
      accepted: false,
      authoritative: false,
      code: "duplicate",
      message: "Candidate-resolution payload rejected because this turn already has a submission.",
    });
    expect(sink.accepted?.receipt.selectedCandidate).toBe("candidate-first");
  });

  it("shares one accepted fence across unresolved then candidate tools", () => {
    const { sink, candidate, unresolved } = makeTools();
    expect(execute(unresolved, unresolvedInput("evidence_conflicting"))).toMatchObject({
      accepted: true,
      code: "accepted",
    });
    expect(execute(candidate, candidateInput())).toMatchObject({
      accepted: false,
      code: "duplicate",
    });
    expect(sink.accepted?.receipt).toMatchObject({
      status: "unresolved",
      reason: UNRESOLVED_REASONS.evidence_conflicting,
    });
  });

  it.each([
    ["candidate", (tools: ReturnType<typeof makeTools>) => tools.candidate, {
      generationToken: 11,
      selectedCandidate: "candidate-a",
      support: supportedReceipt().support,
    }],
    ["unresolved", (tools: ReturnType<typeof makeTools>) => tools.unresolved, {
      generationToken: 11,
      reasonCode: "evidence_incomplete",
    }],
  ])("rejects stale generation tokens on the %s tool", (_label, select, input) => {
    const tools = makeTools({ generationToken: 12 });
    const tool = select(tools);
    expectSchemaValid(tool, input);
    expect(execute(tool, input)).toMatchObject({
      ok: false,
      accepted: false,
      authoritative: false,
      code: "stale_generation",
    });
    expect(tools.sink.accepted).toBeUndefined();
  });

  it.each([
    ["candidate", (tools: ReturnType<typeof makeTools>) => tools.candidate, candidateInput()],
    ["unresolved", (tools: ReturnType<typeof makeTools>) => tools.unresolved, unresolvedInput()],
  ])("rejects a retained %s tool when its lifecycle fence is stale", (_label, select, input) => {
    let current = true;
    const tools = makeTools({ isCurrent: () => current });
    current = false;
    expect(execute(select(tools), input)).toMatchObject({
      code: "stale_generation",
      accepted: false,
    });
    expect(tools.sink.accepted).toBeUndefined();
  });

  it.each([
    ["supported then unresolved", "supported", "unresolved"],
    ["unresolved then supported", "unresolved", "supported"],
  ] as const)(
    "isolates fresh attempt factories and sinks: %s",
    (_label, firstBranch, secondBranch) => {
      type Branch = "supported" | "unresolved";
      let activeBinding: "attempt-1" | "attempt-2" = "attempt-1";
      const firstSink: CandidateResolutionSubmissionSink = {};
      const secondSink: CandidateResolutionSubmissionSink = {};
      const first = makeTools({
        generationToken: "attempt-1-token",
        sink: firstSink,
        isCurrent: () => activeBinding === "attempt-1",
      });
      const second = makeTools({
        generationToken: "attempt-2-token",
        sink: secondSink,
        isCurrent: () => activeBinding === "attempt-2",
      });
      const select = (tools: ReturnType<typeof makeTools>, branch: Branch): ToolDefinition => (
        branch === "supported" ? tools.candidate : tools.unresolved
      );
      const input = (branch: Branch, generationToken: string): unknown => (
        branch === "supported"
          ? { ...candidateInput(`candidate-${generationToken}`), generationToken }
          : { ...unresolvedInput("evidence_incomplete"), generationToken }
      );
      const firstTool = select(first, firstBranch);
      const firstInput = input(firstBranch, "attempt-1-token");

      expect(execute(firstTool, firstInput)).toMatchObject({
        accepted: true,
        code: "accepted",
      });
      expect(firstSink.accepted).toMatchObject({
        generationToken: "attempt-1-token",
        receipt: { status: firstBranch },
      });

      activeBinding = "attempt-2";
      expect(execute(firstTool, firstInput)).toMatchObject({
        accepted: false,
        code: "stale_generation",
      });

      const secondTool = select(second, secondBranch);
      expect(execute(secondTool, input(secondBranch, "attempt-2-token"))).toMatchObject({
        accepted: true,
        code: "accepted",
      });
      expect(secondSink.accepted).toMatchObject({
        generationToken: "attempt-2-token",
        receipt: { status: secondBranch },
      });
      expect(secondSink).not.toBe(firstSink);
      expect(firstSink.accepted?.generationToken).toBe("attempt-1-token");
    },
  );

  it.each([
    ["non-object envelope", null],
    ["unknown envelope field", { ...candidateInput(), extra: true }],
    ["missing candidate", {
      generationToken: "turn-a",
      support: supportedReceipt().support,
    }],
    ["missing support", {
      generationToken: "turn-a",
      selectedCandidate: "candidate-a",
    }],
    ["empty candidate", candidateInput("")],
    ["wrong unresolved branch", unresolvedInput()],
    ["legacy proposal envelope", {
      generationToken: "turn-a",
      proposal: { candidate: { selectedCandidate: "candidate-a", support: supportedReceipt().support } },
    }],
    ["legacy receipt envelope", {
      generationToken: "turn-a",
      receipt: supportedReceipt(),
    }],
    ["invalid support kind", candidateInput("candidate-a", {
      kind: "untyped",
      resultIds: [],
      artifactDigests: [],
    } as never)],
    ["unknown support field", {
      ...candidateInput(),
      support: { ...supportedReceipt().support, extra: true },
    }],
    ["host-owned supersession field", {
      ...candidateInput(),
      support: {
        ...supportedReceipt().support,
        supersessions: [{ blockerResultId: "result-a", replacementResultId: "result-b" }],
      },
    }],
    ["host-owned computation fingerprint field", {
      ...candidateInput(),
      support: { ...supportedReceipt().support, computationFingerprints: ["host-only"] },
    }],
    ["fractional member count", {
      ...candidateInput(),
      support: { ...supportedReceipt().support, requestedMemberCount: 1.5 },
    }],
  ])("candidate schema and parser reject malformed input: %s", (_label, input) => {
    const { sink, candidate } = makeTools();
    expectSchemaInvalid(candidate, input);
    expect(execute(candidate, input)).toMatchObject({
      ok: false,
      accepted: false,
      authoritative: false,
      code: "malformed",
    });
    expect(sink.accepted).toBeUndefined();
  });

  it.each([
    ["non-object envelope", null],
    ["missing reason code", { generationToken: "turn-a" }],
    ["unknown reason code", { generationToken: "turn-a", reasonCode: "free_form" }],
    ["free-form reason", { generationToken: "turn-a", reason: "not enough evidence" }],
    ["unknown envelope field", { ...unresolvedInput(), extra: true }],
    ["wrong candidate branch", candidateInput()],
  ])("unresolved schema and parser reject malformed input: %s", (_label, input) => {
    const { sink, unresolved } = makeTools();
    expectSchemaInvalid(unresolved, input);
    expect(execute(unresolved, input)).toMatchObject({
      ok: false,
      accepted: false,
      authoritative: false,
      code: "malformed",
    });
    expect(sink.accepted).toBeUndefined();
  });

  it("serializes an accepted receipt into a hidden marker buffer for the existing validator", () => {
    const receipt = supportedReceipt();
    const marker = serializeCandidateResolutionMarker(receipt);
    const combined = appendHiddenCandidateResolutionMarker("FINAL ANSWER: candidate-a", receipt);

    expect(marker).toMatch(/^OMEGA_CANDIDATE_RESOLUTION: \{/u);
    expect(combined).toBe(`FINAL ANSWER: candidate-a\n${marker}`);
    const parsed = parseCandidateResolutionOutput(combined);
    expect(parsed).toMatchObject({
      answerText: "FINAL ANSWER: candidate-a",
      markerPresent: true,
      receipt: {
        protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
        status: "supported",
        selectedCandidate: "candidate-a",
        contract: RUNTIME_CONTRACT,
        support: {
          kind: "deterministic-computation",
          resultIds: ["result-a", "result-b"],
          artifactDigests: ["digest-a"],
        },
      },
    });
    expect(parsed.receipt?.support).not.toHaveProperty("supersedesResultIds");
    expect(parsed.receipt?.support).not.toHaveProperty("computationFingerprints");
    expect(parsed.receipt?.support).not.toHaveProperty("computationInputPaths");
  });

  it("rejects malformed construction and serialization inputs", () => {
    expect(() => createCandidateResolutionSubmissionTools({
      generationToken: "",
      runtimeContract: RUNTIME_CONTRACT,
      sink: {},
    })).toThrow(/generation token/u);
    expect(() => createCandidateResolutionSubmissionTools({
      generationToken: "turn-a",
      runtimeContract: { ...RUNTIME_CONTRACT, expectedPeriodCount: 0 },
      sink: {},
    })).toThrow(/runtime contract/u);
    expect(() => serializeCandidateResolutionMarker({
      ...supportedReceipt(),
      support: { kind: "opened-source", resultIds: [], artifactDigests: [] },
      extra: true,
    } as SocietyCandidateResolutionReceipt)).toThrow(/malformed/u);
  });
});
