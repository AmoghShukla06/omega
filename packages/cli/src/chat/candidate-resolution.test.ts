import type { JsonObject, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { AnswerContractTaskShape } from "./answer-contract-audit.js";
import type { SocietyCandidateReconciliationReceipt } from "../society/candidate-reconciliation.js";
import {
  elasticMemberToolEventToToolResult,
  societyMemberToolEventToToolResult,
} from "./elastic-member-tool-events.js";
import {
  CANDIDATE_COMPUTATION_RECEIPT_MARKER,
  CANDIDATE_COLLECTION_UNION_MANIFEST_PROTOCOL,
  CANDIDATE_RESOLUTION_EVIDENCE_READINESS_PROTOCOL,
  CANDIDATE_RESOLUTION_VALIDATOR_REASON_CLASSES,
  SOCIETY_CANDIDATE_RESOLUTION_MARKER,
  candidateResolutionBlockers,
  candidateResolutionEvidenceCatalog,
  candidateResolutionEvidenceReadiness,
  candidateResolutionInstruction,
  candidateResolutionMandatoryAxisCoverage,
  candidateResolutionValidatorReasonClass,
  candidateResolutionValidatorReasonClasses,
  parseCandidateResolutionOutput,
  validateCandidateResolution,
  type CandidateResolutionToolCall,
} from "./candidate-resolution.js";

const DIGEST = "a".repeat(64);
const SECOND_DIGEST = "b".repeat(64);

const digestFor = (index: number): string => (index + 1).toString(16).padStart(64, "0");
const artifactPath = (sha256: string): string => `.omega-artifacts/web-fetch/${sha256}.json`;
const augustMemberKeys = (count: number): readonly string[] => (
  Array.from({ length: count }, (_, index) => `august ${index + 1}`)
);
const aggregateMemberOutputs = (count: number, total: string): readonly string[] => (
  Array.from({ length: count }, (_, index) => index === count - 1 ? total : "0")
);
const memberUrl = (memberKey: string): string => (
  `https://records.example/members/${memberKey.replace(/\s+/gu, "_")}`
);
const defaultMemberUrls = (count: number): readonly string[] => (
  Array.from({ length: count }, (_, index) => memberUrl(`member ${index + 1}`))
);
const alphabeticMemberKeys = (count: number): readonly string[] => (
  Array.from({ length: count }, (_, index) => {
    const first = Math.floor(index / 26);
    const last = index % 26;
    return `page-${first > 0 ? String.fromCharCode(96 + first) : ""}${String.fromCharCode(97 + last)}`;
  })
);

const contract = (overrides: Partial<AnswerContractTaskShape> = {}): AnswerContractTaskShape => {
  const shape: AnswerContractTaskShape = {
    required: true,
    sourceRepresentation: false,
    completePeriodPanel: false,
    coherentRatioGranularity: false,
    collectionCardinality: false,
    ...overrides,
  };
  return shape.collectionCardinality && shape.collectionOutputMode === undefined
    ? { ...shape, collectionOutputMode: "per-member" }
    : shape;
};

function result(
  id: string,
  name: string,
  ok: boolean,
  content: ToolResult["content"],
): ToolResult {
  return { id, name, ok, content };
}

function artifact(sha256 = DIGEST): JsonObject {
  return {
    protocol: "omega-web-fetch-artifact/v1",
    saved: true,
    complete: true,
    path: artifactPath(sha256),
    sha256,
  };
}

function completeBatchResult(
  id: string,
  digests: readonly string[],
  requested = digests.length,
  memberKeys?: readonly string[],
): ToolResult {
  return result(id, "web_fetch_many", true, {
    ok: true,
    complete: true,
    requested,
    succeeded: digests.length,
    failed: 0,
    results: digests.map((digest, index) => {
      const memberKey = memberKeys?.[index] ?? `member ${index + 1}`;
      const memberPath = memberKey.replace(/\s+/gu, "_");
      return {
        ok: true,
        requestUrl: `https://records.example/members/${memberPath}`,
        url: `https://records.example/members/${memberPath}`,
        title: `${memberKey} record`,
        artifact: artifact(digest),
      };
    }),
  });
}

function completeBatchCall(
  id: string,
  count: number,
  memberKeys?: readonly string[],
): CandidateResolutionToolCall {
  return {
    resultId: id,
    name: "web_fetch_many",
    arguments: {
      requests: Array.from({ length: count }, (_, index) => {
        const memberKey = memberKeys?.[index] ?? `member ${index + 1}`;
        return { url: `https://records.example/planned/${memberKey.replace(/\s+/gu, "_")}` };
      }),
    },
  };
}

function historicalBatchResult(
  id: string,
  observations: readonly {
    readonly memberKey: string;
    readonly timestamp: string;
    readonly digest: string;
    readonly memberOutput: string;
    readonly contentDate?: string;
    readonly slotWrapped?: boolean;
  }[],
): ToolResult {
  return result(id, "web_fetch_many", true, {
    ok: true,
    complete: true,
    requested: observations.length,
    succeeded: observations.length,
    failed: 0,
    results: observations.map((observation, index) => {
      const record = {
        member: observation.memberKey,
        versionTimestamp: observation.timestamp,
        memberOutput: observation.memberOutput,
        ...(observation.contentDate !== undefined ? { date: observation.contentDate } : {}),
      };
      // Pagination evidence belongs to the explicit singleton revision-list envelope, never to
      // the selected timed business record itself.
      const payload = {
        hasMore: false,
        revisions: [observation.slotWrapped ? { slots: [record] } : record],
      };
      return {
        ok: true,
        url: `https://records.example/revisions/${observation.memberKey}/${index}`,
        title: `Revision for ${observation.memberKey}`,
        text: JSON.stringify(payload),
        artifact: artifact(observation.digest),
      };
    }),
  });
}

function computation(options: {
  readonly output?: string;
  readonly predicate?: string;
  readonly requested?: number;
  readonly covered?: number;
  readonly digests?: readonly string[];
  readonly memberOutputs?: readonly string[];
  readonly matchedExamples?: readonly string[];
  readonly excludedExamples?: readonly string[];
  readonly statisticalDefinition?: string;
} = {}): string {
  return `${CANDIDATE_COMPUTATION_RECEIPT_MARKER} ${JSON.stringify({
    protocol: "omega-candidate-computation/v1",
    status: "supported",
    output: options.output ?? "1,0",
    operation: "independently count the requested records",
    predicate: options.predicate ?? "record matches the requested reference predicate",
    ...(options.statisticalDefinition !== undefined ? { statisticalDefinition: options.statisticalDefinition } : {}),
    requestedMemberCount: options.requested ?? 2,
    coveredMemberCount: options.covered ?? 2,
    inputArtifactDigests: options.digests ?? [DIGEST],
    memberOutputs: options.memberOutputs ?? (options.output ?? "1,0").split(","),
    matchedExamples: options.matchedExamples ?? ["member one: one matched record"],
    excludedExamples: options.excludedExamples ?? ["member two: unrelated record excluded"],
  })}`;
}

function computationResult(options: {
  readonly id: string;
  readonly name?: "shell" | "terminal_exec";
  readonly output?: string;
  readonly predicate?: string;
  readonly requested?: number;
  readonly covered?: number;
  readonly digests?: readonly string[];
  readonly memberOutputs?: readonly string[];
  readonly matchedExamples?: readonly string[];
  readonly excludedExamples?: readonly string[];
  readonly algorithm?: "scan" | "index";
  readonly semanticEvidence?: string;
  /** JavaScript expression used only by an artifact-free, task-supplied arithmetic fixture. */
  readonly inlineExpression?: string;
  /** Task-derived bindings evaluated before an artifact-free arithmetic expression. */
  readonly inlineBindings?: string;
  readonly statisticalDefinition?: string;
}): ToolResult {
  const digests = options.digests ?? [DIGEST];
  const output = options.output ?? "1,0";
  const memberOutputs = options.memberOutputs ?? output.split(",");
  const reads = digests.map((digest, index) => (
    `const ${options.algorithm === "index" ? "indexed" : "scanned"}${index} = JSON.parse(readFileSync(${JSON.stringify(artifactPath(digest))}, "utf8"));`
  )).join(" ");
  const algorithm = options.algorithm ?? "scan";
  const sourceVariables = digests.map((_digest, index) => (
    `${algorithm === "index" ? "indexed" : "scanned"}${index}`
  ));
  const aggregate = memberOutputs.length > 1 && memberOutputs.join(",") !== output;
  const derivation = digests.length > 0
    ? algorithm === "index"
      ? [
          `const sourceRecords = [${sourceVariables.join(",")}];`,
          "const derivedMemberOutputs = [];",
          "for (let index = 0; index < sourceRecords.length; index += 1) derivedMemberOutputs.push(String(sourceRecords[index].memberOutput));",
        ].join(" ")
      : [
          `const sourceRecords = [${sourceVariables.join(",")}];`,
          "const derivedMemberOutputs = sourceRecords.map((record) => String(record.memberOutput));",
        ].join(" ")
    : options.inlineExpression !== undefined
      ? `${options.inlineBindings ?? ""} const derivedOutput = String(${options.inlineExpression});`
      : `const derivedOutput = ${JSON.stringify(output)};`;
  const derivedOutput = digests.length === 0
    ? ""
    : aggregate
      ? `const derivedTotal = derivedMemberOutputs.reduce((sum, value) => sum + Number(value), 0); const derivedOutput = ${output.includes(",") ? "derivedTotal.toLocaleString(\"en-US\")" : "String(derivedTotal)"};`
      : "const derivedOutput = derivedMemberOutputs.join(\",\");";
  const command = [
    'const { readFileSync } = require("node:fs");',
    reads,
    derivation,
    derivedOutput,
    `const taskSemantics = ${JSON.stringify(options.semanticEvidence ?? "requested axis")};`,
    "void taskSemantics; console.log(derivedOutput);",
  ].join(" ");
  return result(options.id, options.name ?? "shell", true, {
    exitCode: 0,
    timedOut: false,
    stdout: `${output}\n${computation({
      ...(options.output !== undefined ? { output: options.output } : {}),
      ...(options.predicate !== undefined ? { predicate: options.predicate } : {}),
      ...(options.requested !== undefined ? { requested: options.requested } : {}),
      ...(options.covered !== undefined ? { covered: options.covered } : {}),
      digests,
      memberOutputs,
      ...(options.matchedExamples !== undefined ? { matchedExamples: options.matchedExamples } : {}),
      ...(options.excludedExamples !== undefined ? { excludedExamples: options.excludedExamples } : {}),
      ...(options.statisticalDefinition !== undefined ? { statisticalDefinition: options.statisticalDefinition } : {}),
    })}`,
    evidence: { commandLine: ["node", "-e", command] },
  });
}

function artifactRatioComputationResult(options: {
  readonly id: string;
  readonly predicate: string;
  readonly output?: string;
  readonly digest?: string;
}): ToolResult {
  const output = options.output ?? "40%";
  const digest = options.digest ?? DIGEST;
  const base = computationResult({
    id: options.id,
    output,
    predicate: options.predicate,
    requested: 1,
    covered: 1,
    digests: [digest],
    semanticEvidence: "same displayed record ratio",
  });
  const body = base.content as JsonObject;
  const command = [
    'const { readFileSync } = require("node:fs")',
    `const sourceRecord = JSON.parse(readFileSync(${JSON.stringify(artifactPath(digest))}, "utf8"))`,
    "const numerator = Number(sourceRecord.numerator)",
    "const denominator = Number(sourceRecord.denominator)",
    'const derivedOutput = String(numerator / denominator * 100) + "%"',
    "console.log(derivedOutput)",
  ].join("; ");
  return result(base.id, base.name, base.ok, {
    ...body,
    evidence: { commandLine: ["node", "-e", command] },
  });
}

function collectionTools(
  candidate = "1,0",
  count = 2,
  secondOutput = candidate,
  memberKeys?: readonly string[],
  memberOutputs?: readonly string[],
): ToolResult[] {
  const digests = Array.from({ length: count }, (_, index) => digestFor(index));
  return [
    result("failed-check", "python", true, { exitCode: 1, timedOut: false, stderr: "failed" }),
    completeBatchResult("source-batch", digests, count, memberKeys),
    computationResult({
      id: "verify-a",
      output: candidate,
      requested: count,
      covered: count,
      digests,
      ...(memberOutputs !== undefined ? { memberOutputs } : {}),
      algorithm: "scan",
      semanticEvidence: `requested ${count}-member axis including august`,
    }),
    computationResult({
      id: "verify-b",
      name: "terminal_exec",
      output: secondOutput,
      requested: count,
      covered: count,
      digests,
      ...(memberOutputs !== undefined ? { memberOutputs } : {}),
      algorithm: "index",
      semanticEvidence: `requested ${count}-member axis including august`,
    }),
  ];
}

function collectionSupport(
  candidate = "1,0",
  count = 2,
  digests: readonly string[] = Array.from({ length: count }, (_, index) => digestFor(index)),
): Record<string, unknown> {
  return {
    kind: "deterministic-computation",
    resultIds: ["source-batch", "verify-a", "verify-b"],
    artifactDigests: digests,
    supersessions: [{ blockerResultId: "failed-check", replacementResultId: "verify-a" }],
    operation: "count matching records for each requested member",
    output: candidate,
    predicate: "record matches the requested reference predicate",
    requestedMemberCount: count,
    coveredMemberCount: count,
    matchedExamples: ["member one: one matched record"],
    excludedExamples: ["member two: unrelated record excluded"],
    independentCrossCheck: true,
  };
}

function supportedOutput(options: {
  readonly candidate?: string;
  readonly contract?: SocietyContract;
  readonly support?: Record<string, unknown>;
} = {}): string {
  const candidate = options.candidate ?? "1,0";
  return [
    `FINAL ANSWER: ${candidate}`,
    `${SOCIETY_CANDIDATE_RESOLUTION_MARKER} ${JSON.stringify({
      protocol: "omega-society-candidate-resolution/v1",
      status: "supported",
      selectedCandidate: candidate,
      normalizedSelectedCandidate: candidate,
      contract: options.contract ?? {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: true,
        collectionOutputMode: "per-member",
        coherentRatioGranularity: false,
        expectedCollectionArity: 2,
      },
      support: options.support ?? collectionSupport(candidate),
    })}`,
  ].join("\n");
}

interface SocietyContract {
  readonly sourceRepresentation: boolean;
  readonly completePeriodPanel: boolean;
  readonly collectionCardinality: boolean;
  readonly collectionOutputMode?: "aggregate" | "per-member";
  readonly coherentRatioGranularity: boolean;
  readonly statisticalDefinition?: string;
  readonly expectedCollectionArity?: number;
  readonly expectedPeriodCount?: number;
}

const plainSocietyContract: SocietyContract = {
  sourceRepresentation: false,
  completePeriodPanel: false,
  collectionCardinality: false,
  coherentRatioGranularity: false,
};

function unresolvedOutput(resolutionContract: SocietyContract): string {
  return [
    "FINAL ANSWER: unresolved",
    `${SOCIETY_CANDIDATE_RESOLUTION_MARKER} ${JSON.stringify({
      protocol: "omega-society-candidate-resolution/v1",
      status: "unresolved",
      contract: resolutionContract,
      reason: "the selected proof remains incomplete",
    })}`,
  ].join("\n");
}

function conflictingCandidates(): SocietyCandidateReconciliationReceipt {
  return {
    protocol: "omega-society-candidate-reconciliation/v1",
    workerCandidates: [
      { unitId: "first", answer: "5", normalized: "5", concrete: true },
      { unitId: "second", answer: "9", normalized: "9", concrete: true },
    ],
    concreteCandidates: ["5", "9"],
    conflictingConcreteCandidates: true,
    synthesizedCandidate: "7",
    synthesizedDiffersFromWorkers: true,
    required: true,
  };
}

describe("candidate resolution output", () => {
  it("parses and strips the runtime-only receipt marker", () => {
    const parsed = parseCandidateResolutionOutput(supportedOutput());
    expect(parsed.answerText).toBe("FINAL ANSWER: 1,0");
    expect(parsed.receipt).toMatchObject({
      protocol: "omega-society-candidate-resolution/v1",
      status: "supported",
      selectedCandidate: "1,0",
    });
  });

  it("keeps malformed receipt content out of the presented answer", () => {
    const parsed = parseCandidateResolutionOutput(
      `FINAL ANSWER: draft\n${SOCIETY_CANDIDATE_RESOLUTION_MARKER} {not-json}`,
    );
    expect(parsed).toEqual({ answerText: "FINAL ANSWER: draft", markerPresent: true });
  });

  it("rejects duplicate resolution markers instead of accepting the first receipt", () => {
    const output = `${supportedOutput()}\n${SOCIETY_CANDIDATE_RESOLUTION_MARKER} {}`;
    const parsed = parseCandidateResolutionOutput(output);
    expect(parsed).toEqual({ answerText: "FINAL ANSWER: 1,0", markerPresent: true });

    const validation = validateCandidateResolution({
      output,
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: collectionTools(),
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("missing or malformed candidate-resolution receipt");
  });
});

describe("candidate resolution blockers", () => {
  it("unwraps runtime-authenticated member tools and records structured compute and coverage failures", () => {
    const blockers = candidateResolutionBlockers([
      elasticMemberToolEventToToolResult({
        unitId: "primary",
        subtask: "check the computed candidate",
        result: result("elastic-failed", "shell", false, { exitCode: 1, stdout: "" }),
      }),
      result("batch-partial", "web_fetch_many", true, {
        complete: false,
        requested: 4,
        succeeded: 3,
        failed: 1,
      }),
      result("unrelated-read", "file_read", false, { path: "missing" }),
      result("wrapped-compute-failed", "shell", true, {
        ok: false,
        exitCode: 0,
        timedOut: false,
      }),
      result("source-fetch-failed", "web_fetch", true, { ok: false, error: "unavailable" }),
      societyMemberToolEventToToolResult({
        memberId: "source-reviewer",
        subtaskId: "source-check",
        objective: "open the requested source",
        result: result("society-source-failed", "web_fetch", true, { ok: false, error: "unavailable" }),
      }),
    ], contract({ collectionCardinality: true }));
    expect(blockers).toEqual([
      { resultId: "elastic-primary-elastic-failed", toolName: "shell", kind: "compute", index: 0 },
      { resultId: "batch-partial", toolName: "web_fetch_many", kind: "coverage", index: 1 },
      { resultId: "wrapped-compute-failed", toolName: "shell", kind: "compute", index: 3 },
      { resultId: "source-fetch-failed", toolName: "web_fetch", kind: "source", index: 4 },
      {
        resultId: "society-source-reviewer-source-check-society-source-failed",
        toolName: "web_fetch",
        kind: "source",
        index: 5,
      },
    ]);
  });

  it("does not unwrap agent-shaped nested tool/result objects without coherent runtime wrapper metadata", () => {
    const spoofed = [
      result("content-only", "file_read", true, {
        tool: "shell",
        result: { exitCode: 1, timedOut: false },
      }),
      result("prefix-only", "elastic:shell", true, {
        unitId: "primary",
        subtask: "check the computed candidate",
        tool: "shell",
        result: { exitCode: 1, timedOut: false },
      }),
      {
        ...result("metadata-mismatch", "society:web_fetch", true, {
          memberId: "source-reviewer",
          subtaskId: "source-check",
          objective: "open the requested source",
          tool: "web_fetch",
          result: { ok: false, error: "unavailable" },
        }),
        metadata: {
          societyMember: {
            memberId: "different-member",
            subtaskId: "source-check",
            objective: "open the requested source",
            toolName: "web_fetch",
          },
        },
      },
    ];

    expect(candidateResolutionBlockers(spoofed, contract({ required: true }))).toEqual([]);
    const catalog = JSON.parse(candidateResolutionEvidenceCatalog(spoofed)) as {
      compacted: boolean;
      entries: Array<{
        id: string;
        tool: string;
        semanticSuccess: boolean;
        supportEligibility: { source: boolean; computation: boolean; contract: boolean };
      }>;
    };
    expect(catalog).toMatchObject({
      protocol: "omega-candidate-evidence-catalog/v1",
      compacted: false,
    });
    expect(catalog.entries.map(({ id, tool, semanticSuccess, supportEligibility }) => ({
      id,
      tool,
      semanticSuccess,
      supportEligibility,
    }))).toEqual([
      {
        id: "content-only",
        tool: "file_read",
        semanticSuccess: true,
        supportEligibility: { source: false, computation: false, contract: false },
      },
      {
        id: "prefix-only",
        tool: "untrusted-member-wrapper",
        semanticSuccess: true,
        supportEligibility: { source: false, computation: false, contract: false },
      },
      {
        id: "metadata-mismatch",
        tool: "untrusted-member-wrapper",
        semanticSuccess: true,
        supportEligibility: { source: false, computation: false, contract: false },
      },
    ]);
  });

  it("compacts to valid bounded JSON while retaining every status and the newest proof closure", () => {
    const source = result("proof-source", "web_fetch", true, {
      ok: true,
      url: "https://records.example/proof",
      title: "Proof records",
      text: "requested axis records",
      artifact: artifact(DIGEST),
    });
    const computations = Array.from({ length: 30 }, (_, index) => computationResult({
      id: `proof-compute-${String(index).padStart(2, "0")}`,
      output: "1,0",
      digests: [DIGEST],
      matchedExamples: [`match-${index}-${"x".repeat(2_000)}`],
      excludedExamples: [`excluded-${index}-${"y".repeat(2_000)}`],
      semanticEvidence: "requested axis records",
    }));
    const serialized = candidateResolutionEvidenceCatalog(
      [source, ...computations],
      [],
      "Count matches over the requested axis records.",
    );
    const compacted = JSON.parse(serialized) as {
      compacted: boolean;
      identityEncoding: string;
      statusLedger: unknown[];
      details: Array<{
        entryIndex: number;
        resultId: string;
        artifacts?: Array<{ path: string; digest: string }>;
        computations?: Array<{
          supportEligible: boolean;
          inputArtifactDigests: string[];
          matchedExamples?: string[] | { count: number; sha256: string };
        }>;
      }>;
    };

    expect(serialized.length).toBeLessThanOrEqual(16_000);
    expect(compacted.compacted).toBe(true);
    expect(compacted.identityEncoding).toBe("exact-v1");
    expect(compacted.statusLedger).toHaveLength(31);
    expect(compacted.details.find(({ resultId }) => resultId === "proof-source")?.artifacts)
      .toEqual([{ path: artifactPath(DIGEST), digest: DIGEST }]);
    const newest = compacted.details.find(({ resultId }) => resultId === "proof-compute-29");
    expect(newest?.entryIndex).toBe(30);
    expect(newest?.computations?.[0]).toMatchObject({
      supportEligible: true,
      inputArtifactDigests: [DIGEST],
      matchedExamples: {
        count: 1,
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    });
  });

  it("bounds pathological identity ledgers with stable host fingerprints and retained statuses", () => {
    const results = Array.from({ length: 40 }, (_, index) => result(
      `result-${index}-${String(index).repeat(1_000)}`,
      "file_read",
      index % 2 === 0,
      { path: `record-${index}.json` },
    ));
    const serialized = candidateResolutionEvidenceCatalog(results);
    const catalog = JSON.parse(serialized) as {
      compacted: boolean;
      identityEncoding: string;
      statusLedger: Array<[string, number, number, number]>;
    };

    expect(serialized.length).toBeLessThanOrEqual(16_000);
    expect(catalog.compacted).toBe(true);
    expect(catalog.identityEncoding).toBe("sha256-v1");
    expect(catalog.statusLedger).toHaveLength(results.length);
    expect(catalog.statusLedger.every(([identity]) => /^[a-f0-9]{64}$/u.test(identity))).toBe(true);
    expect(catalog.statusLedger.map(([, , statusBits]) => (statusBits & 1) === 1))
      .toEqual(results.map(({ ok }) => ok));
  });

  it("uses bounded ordered status commitments beyond the per-result fingerprint budget", () => {
    const source = result("bounded-proof-source", "web_fetch", true, {
      ok: true,
      url: "https://records.example/bounded-proof",
      title: "Bounded proof records",
      text: "requested bounded axis records",
      artifact: artifact(DIGEST),
    });
    const diagnostics = Array.from({ length: 238 }, (_, index) => result(
      `bounded-diagnostic-${String(index).padStart(3, "0")}-${"identity".repeat(12)}`,
      "file_read",
      index % 2 === 0,
      { path: `record-${index}.json` },
    ));
    const latestComputation = computationResult({
      id: "bounded-proof-computation",
      output: "1,0",
      digests: [DIGEST],
      semanticEvidence: "requested bounded axis records",
    });
    const results = [source, ...diagnostics, latestComputation];
    const serialized = candidateResolutionEvidenceCatalog(
      results,
      [],
      "Count matches over the requested bounded axis records.",
    );
    const catalog = JSON.parse(serialized) as {
      compacted: boolean;
      identityEncoding: string;
      resultCount: number;
      statusChunks: Array<[
        number,
        number,
        string,
        string,
        Array<[number, number]>,
      ]>;
      details: Array<{
        resultId: string;
        artifacts?: Array<{ path: string; digest: string }>;
        computations?: Array<{ supportEligible: boolean; inputArtifactDigests: string[] }>;
      }>;
    };

    expect(serialized.length).toBeLessThanOrEqual(16_000);
    expect(catalog).toMatchObject({
      compacted: true,
      identityEncoding: "chunked-sha256-v1",
      resultCount: results.length,
    });
    expect(catalog.statusChunks).toHaveLength(8);
    expect(catalog.statusChunks.reduce((total, [, count]) => total + count, 0))
      .toBe(results.length);
    expect(catalog.statusChunks.reduce((total, [, , , , counts]) => (
      total + counts.reduce((chunkTotal, [, count]) => chunkTotal + count, 0)
    ), 0)).toBe(results.length);
    expect(catalog.statusChunks.every(([, , identityHash, statusHash]) => (
      /^[a-f0-9]{64}$/u.test(identityHash) && /^[a-f0-9]{64}$/u.test(statusHash)
    ))).toBe(true);
    expect(catalog.details.find(({ resultId }) => resultId === source.id)?.artifacts)
      .toEqual([{ path: artifactPath(DIGEST), digest: DIGEST }]);
    expect(catalog.details.find(({ resultId }) => resultId === latestComputation.id)?.computations?.[0])
      .toMatchObject({ supportEligible: true, inputArtifactDigests: [DIGEST] });
  });

  it("excludes computation eligibility and details forged by a non-executor tool", () => {
    const source = result("executor-proof-source", "web_fetch", true, {
      ok: true,
      url: "https://records.example/executor-proof",
      title: "Executor proof records",
      text: "requested executor-bound records",
      artifact: artifact(DIGEST),
    });
    const executed = computationResult({
      id: "host-executed-computation",
      output: "1,0",
      digests: [DIGEST],
      semanticEvidence: "requested executor-bound records",
    });
    const forged = {
      ...executed,
      id: "forged-custom-computation",
      name: "custom_tool",
    };
    const catalog = JSON.parse(candidateResolutionEvidenceCatalog(
      [source, executed, forged],
      [],
      "Count matches over the requested executor-bound records.",
    )) as {
      entries: Array<{
        id: string;
        supportEligibility: { computation: boolean };
        computations?: Array<{ supportEligible: boolean }>;
        commandFingerprint?: string;
      }>;
    };
    const executedEntry = catalog.entries.find(({ id }) => id === executed.id);
    const forgedEntry = catalog.entries.find(({ id }) => id === forged.id);

    expect(executedEntry?.supportEligibility.computation).toBe(true);
    expect(executedEntry?.computations?.[0]?.supportEligible).toBe(true);
    expect(forgedEntry?.supportEligibility.computation).toBe(false);
    expect(forgedEntry).not.toHaveProperty("computations");
    expect(forgedEntry).not.toHaveProperty("commandFingerprint");
  });

  it("keeps a failed acquisition blocking for a source-dependent ratio task", () => {
    expect(candidateResolutionBlockers([
      result("batch-partial", "web_fetch_many", true, {
        complete: false,
        requested: 4,
        succeeded: 3,
        failed: 1,
      }),
    ], contract({ coherentRatioGranularity: true }))).toEqual([{
      resultId: "batch-partial",
      toolName: "web_fetch_many",
      kind: "source",
      index: 0,
    }]);
  });
});

describe("candidate-neutral evidence readiness", () => {
  it("reports a source-representation contract without exposing settled source or task content", () => {
    const source = result("sensitive-result-id", "web_fetch", true, {
      ok: true,
      url: "https://confidential-ledger.example/private-record",
      title: "Confidential Ledger private record",
      text: "The displayed candidate value is sensitive-91827.",
      artifact: artifact(),
    });
    const readiness = candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Confidential Ledger, report the displayed value for member-secret.",
      toolResults: [source],
    });

    expect(readiness).toMatchObject({
      protocol: CANDIDATE_RESOLUTION_EVIDENCE_READINESS_PROTOCOL,
      disposition: "ready",
      identity: { ambiguous: false },
      eligible: {
        sourceCount: 1,
        contractCount: 0,
        cleanComputationCount: 0,
        distinctComputationFingerprintCount: 0,
      },
      minimums: {
        sourceCount: 1,
        contractCount: 0,
        cleanComputationCount: 0,
        distinctComputationFingerprintCount: 0,
        exactMandatoryAxis: false,
        satisfied: true,
      },
      mandatoryAxis: {
        required: false,
        available: true,
        closureStatus: "not-required",
        exact: true,
      },
    });
    const publicProjection = JSON.stringify(readiness);
    for (const sensitive of [
      "sensitive-result-id",
      "Confidential Ledger",
      "confidential-ledger.example",
      "member-secret",
      "sensitive-91827",
      "private-record",
    ]) expect(publicProjection).not.toContain(sensitive);
  });

  it("keeps reconciliation-only conflicts remediable until source or computation support exists", () => {
    const unresolved = candidateResolutionEvidenceReadiness({
      contract: contract(),
      taskText: "Resolve the conflicting worker values from settled evidence.",
      toolResults: [],
      reconciliationRequired: true,
    });
    expect(unresolved).toMatchObject({
      disposition: "remediable",
      contract: { reconciliationRequired: true },
      minimums: {
        reconciliationSupportRequired: true,
        reconciliationSupportSatisfied: false,
        satisfied: false,
      },
    });

    const supported = candidateResolutionEvidenceReadiness({
      contract: contract(),
      taskText: "Resolve the conflicting worker values from settled evidence.",
      toolResults: [result("reconciliation-source", "web_fetch", true, {
        ok: true,
        url: "https://records.example/conflict",
        value: false,
        artifact: artifact(),
      })],
      reconciliationRequired: true,
    });
    expect(supported).toMatchObject({
      disposition: "ready",
      eligible: { sourceCount: 1 },
      minimums: {
        reconciliationSupportRequired: true,
        reconciliationSupportSatisfied: true,
        satisfied: true,
      },
    });
  });

  it("recomputes fresh period coverage and requires one clean host computation", () => {
    const years = ["2021", "2022"];
    const digests = [digestFor(0), digestFor(1)];
    const firstBatch = completeBatchResult("period-first", [digests[0]!], 1, [years[0]!]);
    const finalBatch = completeBatchResult("period-final", [digests[1]!], 1, [years[1]!]);
    const computation = computationResult({
      id: "period-compute",
      output: "1,0",
      requested: 2,
      covered: 2,
      digests,
      semanticEvidence: "evaluate every year from 2021 through 2022",
    });
    const options = {
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 2 }),
      taskText: "Which records qualify for every year from 2021 through 2022?",
    } as const;

    const stale = candidateResolutionEvidenceReadiness({
      ...options,
      toolResults: [firstBatch],
      toolCalls: [completeBatchCall("period-first", 1, [years[0]!])],
    });
    expect(stale).toMatchObject({
      disposition: "remediable",
      mandatoryAxis: {
        expectedCount: 2,
        coveredCount: 1,
        missingCount: 1,
        exact: false,
        closureStatus: "missing-members",
        minAdditionalBatches: 1,
      },
      minimums: { cleanComputationCount: 1, distinctComputationFingerprintCount: 1 },
    });

    const fresh = candidateResolutionEvidenceReadiness({
      ...options,
      toolResults: [firstBatch, finalBatch, computation],
      toolCalls: [
        completeBatchCall("period-first", 1, [years[0]!]),
        completeBatchCall("period-final", 1, [years[1]!]),
      ],
    });
    expect(fresh).toMatchObject({
      disposition: "ready",
      eligible: {
        sourceCount: 2,
        cleanComputationCount: 1,
        distinctComputationFingerprintCount: 1,
      },
      mandatoryAxis: {
        expectedCount: 2,
        coveredCount: 2,
        missingCount: 0,
        exact: true,
        closureStatus: "exact",
        minAdditionalBatches: 0,
      },
    });
  });

  it("requires two distinct clean computation fingerprints for a collection contract", () => {
    const digests = [digestFor(0), digestFor(1)];
    const source = completeBatchResult("collection-source", digests, 2);
    const first = computationResult({
      id: "collection-scan",
      output: "1,0",
      requested: 2,
      covered: 2,
      digests,
      algorithm: "scan",
      semanticEvidence: "requested two-member axis",
    });
    const second = computationResult({
      id: "collection-index",
      name: "terminal_exec",
      output: "1,0",
      requested: 2,
      covered: 2,
      digests,
      algorithm: "index",
      semanticEvidence: "requested two-member axis",
    });
    const options = {
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      taskText: `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`,
      toolCalls: [completeBatchCall("collection-source", 2)],
    } as const;

    const oneFingerprint = candidateResolutionEvidenceReadiness({
      ...options,
      toolResults: [source, first],
    });
    expect(oneFingerprint).toMatchObject({
      disposition: "remediable",
      eligible: { cleanComputationCount: 1, distinctComputationFingerprintCount: 1 },
      minimums: { cleanComputationCount: 2, distinctComputationFingerprintCount: 2 },
    });

    const twoFingerprints = candidateResolutionEvidenceReadiness({
      ...options,
      toolResults: [source, first, second],
    });
    expect(twoFingerprints.disposition).toBe("ready");
    expect(twoFingerprints.eligible.cleanComputationCount).toBe(2);
    expect(twoFingerprints.eligible.distinctComputationFingerprints).toHaveLength(2);
    expect(twoFingerprints.eligible.distinctComputationFingerprints.every((fingerprint) => (
      /^[a-f0-9]{64}$/u.test(fingerprint)
    ))).toBe(true);
  });

  it("accepts one artifact-free data-dependent computation for a ratio contract", () => {
    const ratio = computationResult({
      id: "ratio-compute",
      output: "40",
      requested: 1,
      covered: 1,
      digests: [],
      memberOutputs: ["40"],
      inlineBindings: "const numerator = 4; const denominator = 10;",
      inlineExpression: "numerator / denominator * 100",
      semanticEvidence: "same-record per-item ratio",
    });
    const readiness = candidateResolutionEvidenceReadiness({
      contract: contract({ coherentRatioGranularity: true }),
      taskText: "What percentage is 4 out of 10 per item?",
      toolResults: [ratio],
    });

    expect(readiness).toMatchObject({
      disposition: "ready",
      eligible: {
        sourceCount: 0,
        cleanComputationCount: 1,
        distinctComputationFingerprintCount: 1,
      },
      minimums: {
        sourceCount: 0,
        cleanComputationCount: 1,
        distinctComputationFingerprintCount: 1,
        satisfied: true,
      },
    });
  });

  it("does not treat non-division arithmetic as ratio-ready", () => {
    const notARatio = computationResult({
      id: "ratio-addition",
      output: "14",
      requested: 1,
      covered: 1,
      digests: [],
      memberOutputs: ["14"],
      inlineBindings: "const numerator = 4; const denominator = 10;",
      inlineExpression: "numerator + denominator",
      semanticEvidence: "same-record per-item ratio",
    });
    const readiness = candidateResolutionEvidenceReadiness({
      contract: contract({ coherentRatioGranularity: true }),
      taskText: "What percentage is 4 out of 10 per item?",
      toolResults: [notARatio],
    });

    expect(readiness).toMatchObject({
      disposition: "remediable",
      eligible: {
        cleanComputationCount: 0,
        distinctComputationFingerprintCount: 0,
      },
      minimums: { cleanComputationCount: 1, satisfied: false },
    });
  });

  it("does not treat subset-bound collection computations as ready", () => {
    const digests = [digestFor(0), digestFor(1)];
    const source = completeBatchResult("collection-source", digests, 2);
    const computations = [
      computationResult({
        id: "subset-scan",
        output: "1,0",
        requested: 2,
        covered: 2,
        digests: [digests[0]!],
        algorithm: "scan",
      }),
      computationResult({
        id: "subset-index",
        name: "terminal_exec",
        output: "1,0",
        requested: 2,
        covered: 2,
        digests: [digests[0]!],
        algorithm: "index",
      }),
    ];
    const readiness = candidateResolutionEvidenceReadiness({
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      taskText: `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`,
      toolResults: [source, ...computations],
      toolCalls: [completeBatchCall("collection-source", 2)],
    });

    expect(readiness).toMatchObject({
      disposition: "remediable",
      eligible: {
        cleanComputationCount: 0,
        distinctComputationFingerprintCount: 0,
      },
      mandatoryAxis: { exact: true },
      minimums: { cleanComputationCount: 2, satisfied: false },
    });
  });

  it("requires a defined collection output mode and one shared computation cohort", () => {
    const digests = [digestFor(0), digestFor(1)];
    const source = completeBatchResult("cohort-source", digests, 2);
    const first = computationResult({
      id: "cohort-scan",
      output: "1,0",
      predicate: "first predicate",
      requested: 2,
      covered: 2,
      digests,
      algorithm: "scan",
    });
    const second = computationResult({
      id: "cohort-index",
      name: "terminal_exec",
      output: "1,0",
      predicate: "first predicate",
      requested: 2,
      covered: 2,
      digests,
      algorithm: "index",
    });
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const baseOptions = {
      taskText,
      toolResults: [source, first, second],
      toolCalls: [completeBatchCall("cohort-source", 2)],
    } as const;

    const undefinedMode = candidateResolutionEvidenceReadiness({
      ...baseOptions,
      contract: {
        required: true,
        sourceRepresentation: false,
        completePeriodPanel: false,
        coherentRatioGranularity: false,
        collectionCardinality: true,
        expectedCollectionArity: 2,
      },
    });
    expect(undefinedMode).toMatchObject({
      disposition: "hard-blocked",
      eligible: { cleanComputationCount: 0 },
      minimums: { satisfied: false },
      fatal: { collectionOutputModeUnavailable: true, any: true },
    });

    for (const incompatibleSecond of [
      computationResult({
        id: "different-predicate",
        name: "terminal_exec",
        output: "1,0",
        predicate: "second predicate",
        requested: 2,
        covered: 2,
        digests,
        algorithm: "index",
      }),
      computationResult({
        id: "different-output",
        name: "terminal_exec",
        output: "0,1",
        predicate: "first predicate",
        requested: 2,
        covered: 2,
        digests,
        algorithm: "index",
      }),
    ]) {
      const readiness = candidateResolutionEvidenceReadiness({
        contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
        taskText,
        toolResults: [source, first, incompatibleSecond],
        toolCalls: [completeBatchCall("cohort-source", 2)],
      });
      expect(readiness).toMatchObject({
        disposition: "remediable",
        eligible: {
          cleanComputationCount: 1,
          distinctComputationFingerprintCount: 1,
        },
        minimums: { satisfied: false },
      });
    }
  });

  it("does not use a contract-ineligible retry to supersede a failed computation", () => {
    const failed = result("failed-ratio-compute", "shell", true, {
      exitCode: 1,
      timedOut: false,
    });
    const invalidRetry = computationResult({
      id: "invalid-ratio-retry",
      output: "14",
      requested: 1,
      covered: 1,
      digests: [],
      memberOutputs: ["14"],
      inlineBindings: "const numerator = 4; const denominator = 10;",
      inlineExpression: "numerator + denominator",
    });
    const validIndependent = computationResult({
      id: "valid-ratio-compute",
      name: "terminal_exec",
      output: "40",
      requested: 1,
      covered: 1,
      digests: [],
      memberOutputs: ["40"],
      inlineBindings: "const numerator = 4; const denominator = 10;",
      inlineExpression: "numerator / denominator * 100",
    });
    const readiness = candidateResolutionEvidenceReadiness({
      contract: contract({ coherentRatioGranularity: true }),
      taskText: "What percentage is 4 out of 10 per item?",
      toolResults: [failed, invalidRetry, validIndependent],
      toolCalls: [failed, invalidRetry].map(({ id, name }) => ({
        resultId: id,
        name,
        arguments: { command: "retry the ratio computation" },
      })),
    });

    expect(readiness).toMatchObject({
      disposition: "remediable",
      eligible: { cleanComputationCount: 1 },
      minimums: { satisfied: true },
      blockers: { uniquelySupersededCount: 0, unresolvedCount: 1 },
    });
  });

  it("requires exact period fields and a valid historical selection before readiness", () => {
    const years = ["2021", "2022"];
    const digests = [digestFor(0), digestFor(1)];
    const source = completeBatchResult("period-source", digests, 2, years);
    const incompletePanel = computationResult({
      id: "incomplete-period-compute",
      output: "1,0",
      requested: 1,
      covered: 1,
      digests,
      semanticEvidence: "evaluate every year from 2021 through 2022",
    });
    const incompleteReadiness = candidateResolutionEvidenceReadiness({
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 2 }),
      taskText: "Which records qualify for every year from 2021 through 2022?",
      toolResults: [source, incompletePanel],
      toolCalls: [completeBatchCall("period-source", 2, years)],
    });
    expect(incompleteReadiness).toMatchObject({
      disposition: "remediable",
      eligible: { cleanComputationCount: 0 },
      mandatoryAxis: { exact: true },
      minimums: { satisfied: false },
    });

    const validLookingComputations = [
      computationResult({
        id: "historical-scan",
        output: "2",
        requested: 2,
        covered: 2,
        digests,
        memberOutputs: ["1", "1"],
        algorithm: "scan",
      }),
      computationResult({
        id: "historical-index",
        name: "terminal_exec",
        output: "2",
        requested: 2,
        covered: 2,
        digests,
        memberOutputs: ["1", "1"],
        algorithm: "index",
      }),
    ];
    const invalidHistoricalReadiness = candidateResolutionEvidenceReadiness({
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      taskText: "For each year from 2021 to 2022, report a total count using the latest versions in June 2023.",
      toolResults: [source, ...validLookingComputations],
      toolCalls: [completeBatchCall("period-source", 2, years)],
    });
    expect(invalidHistoricalReadiness).toMatchObject({
      disposition: "remediable",
      eligible: { cleanComputationCount: 0 },
      mandatoryAxis: { exact: true },
      minimums: { satisfied: false },
    });
  });

  it("hard-blocks duplicate settled result or call identities", () => {
    const source = result("duplicate-source", "web_fetch", true, {
      ok: true,
      url: "https://identity.example/value",
      artifact: artifact(),
    });
    const duplicateResults = candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Identity Archive, report the displayed value.",
      toolResults: [source, { ...source }],
    });
    expect(duplicateResults).toMatchObject({
      disposition: "hard-blocked",
      identity: { duplicateResultIdentityCount: 1, ambiguous: true },
      eligible: { sourceCount: 0 },
      fatal: { identityAmbiguity: true, any: true },
    });

    const sourceCall = {
      resultId: source.id,
      name: source.name,
      arguments: { url: "https://identity.example/value" },
    };
    const duplicateCalls = candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Identity Archive, report the displayed value.",
      toolResults: [source],
      toolCalls: [sourceCall, { ...sourceCall }],
    });
    expect(duplicateCalls).toMatchObject({
      disposition: "hard-blocked",
      identity: { duplicateToolCallIdentityCount: 1, ambiguous: true },
      fatal: { identityAmbiguity: true, any: true },
    });
  });

  it("distinguishes a missing axis from a fully covered non-authoritative axis", () => {
    const shape = contract({ collectionCardinality: true, expectedCollectionArity: 2 });
    const missing = candidateResolutionEvidenceReadiness({
      contract: shape,
      taskText: "Report one count for each requested page.",
      toolResults: [],
    });
    expect(missing).toMatchObject({
      disposition: "hard-blocked",
      mandatoryAxis: {
        available: false,
        expectedCount: 2,
        exact: false,
        closureStatus: "missing-axis",
      },
      fatal: { mandatoryAxisUnavailable: true, any: true },
    });

    const taskText = "For each year from 2023 to 2024, report the matching record count.";
    const ambiguousBatch = (id: string, start: number): ToolResult => completeBatchResult(
      id,
      [digestFor(start), digestFor(start + 1)],
      2,
      ["2023", "2024"],
    );
    const nonAuthoritative = candidateResolutionEvidenceReadiness({
      contract: shape,
      taskText,
      toolResults: [ambiguousBatch("axis-a", 0), ambiguousBatch("axis-b", 2)],
      toolCalls: [
        completeBatchCall("axis-a", 2, ["2023", "2024"]),
        completeBatchCall("axis-b", 2, ["2023", "2024"]),
      ],
    });
    expect(nonAuthoritative).toMatchObject({
      disposition: "hard-blocked",
      mandatoryAxis: {
        available: true,
        coveredCount: 2,
        missingCount: 0,
        exact: false,
        closureStatus: "non-authoritative-proof",
      },
      fatal: { mandatoryAxisNonAuthoritative: true, any: true },
    });
  });

  it("counts unresolved blocker kinds and distinguishes unique, absent, and ambiguous supersession", () => {
    const failed = result("failed-source", "web_fetch", false, { ok: false, error: "unavailable" });
    const replacement = result("replacement-source", "web_fetch", true, {
      ok: true,
      url: "https://retry-archive.example/value",
      text: "The retry archive contains the requested displayed value.",
      artifact: artifact(),
    });
    const retryCall = (resultId: string): CandidateResolutionToolCall => ({
      resultId,
      name: "web_fetch",
      arguments: { url: "https://retry-archive.example/value" },
    });
    const options = {
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Retry Archive, report the displayed value.",
    } as const;

    const absent = candidateResolutionEvidenceReadiness({
      ...options,
      toolResults: [failed],
      toolCalls: [retryCall(failed.id)],
    });
    expect(absent).toMatchObject({
      disposition: "remediable",
      blockers: {
        totalCount: 1,
        byKind: { compute: 0, coverage: 0, contract: 0, source: 1 },
        uniquelySupersededCount: 0,
        unresolvedCount: 1,
        unresolvedByKind: { compute: 0, coverage: 0, contract: 0, source: 1 },
        ambiguousSupersessionCount: 0,
        infeasibleSupersessionCount: 0,
        uniqueSupersessionFeasible: true,
      },
    });

    const unique = candidateResolutionEvidenceReadiness({
      ...options,
      toolResults: [failed, replacement],
      toolCalls: [retryCall(failed.id), retryCall(replacement.id)],
    });
    expect(unique).toMatchObject({
      disposition: "ready",
      blockers: {
        totalCount: 1,
        uniquelySupersededCount: 1,
        unresolvedCount: 0,
        uniqueSupersessionFeasible: true,
      },
      fatal: { any: false },
    });

    const secondReplacement = { ...replacement, id: "second-replacement-source" };
    const ambiguous = candidateResolutionEvidenceReadiness({
      ...options,
      toolResults: [failed, replacement, secondReplacement],
      toolCalls: [
        retryCall(failed.id),
        retryCall(replacement.id),
        retryCall(secondReplacement.id),
      ],
    });
    expect(ambiguous).toMatchObject({
      disposition: "hard-blocked",
      blockers: {
        unresolvedCount: 1,
        ambiguousSupersessionCount: 1,
        uniqueSupersessionFeasible: false,
      },
      fatal: { supersessionAmbiguity: true, any: true },
    });
  });

  it("keeps wrong-host, unparseable-label, and partial named-source evidence non-ready", () => {
    const wrongHost = result("wrong-host", "web_fetch", true, {
      ok: true,
      url: "https://unrelated.example/value",
      artifact: artifact(),
    });
    const wrongHostReadiness = candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Named Archive, report the displayed value.",
      toolResults: [wrongHost],
    });
    expect(wrongHostReadiness).toMatchObject({
      disposition: "remediable",
      eligible: { sourceCount: 0 },
      minimums: { sourceCount: 1, satisfied: false },
    });

    const emptyNamedLanding = result("empty-named-landing", "web_fetch", true, {
      ok: true,
      backend: "runtime-web-port",
      url: "https://named-archive.example/landing",
      title: "Named Archive",
      truncated: false,
      text: "",
      pageCount: 1,
      droppedPageCount: 0,
      artifact: artifact(),
    });
    const crossItemPayload = result("cross-item-payload", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: [
        {
          ok: true,
          url: "https://named-archive.example/landing",
          title: "Named Archive",
          artifact: artifact(digestFor(8)),
        },
        {
          ok: true,
          url: "https://unrelated.example/value",
          text: "A substantive payload from an unrelated source must not cross-bind.",
          artifact: artifact(digestFor(9)),
        },
      ],
    });
    const emptyNamedBrowserPage = result("empty-named-browser-page", "browser_open", true, {
      protocol: "omega-browser-tool-result/v1",
      providerId: "runtime-browser-provider",
      action: "open",
      url: "https://named-archive.example/landing",
      title: "Named Archive",
      textPreview: "",
      interactiveControls: { items: [], total: 0, truncated: false },
      visibleTables: { items: [], total: 0, truncated: false },
      evidence: {
        url: "https://named-archive.example/landing",
        title: "Named Archive",
        textBytes: 0,
        interactiveControlCount: 0,
        visibleTableCount: 0,
        provider: "runtime-browser-provider",
      },
    });
    const emptyNamedBrowserRecord = result("empty-named-browser-record", "browser_read_record", true, {
      protocol: "omega-browser-read-record/v0",
      providerId: "runtime-browser-provider",
      url: "https://named-archive.example/record",
      title: "Named Archive record",
      fields: { "Displayed value": null },
      returned: true,
    });
    const emptyNamedDomQuery = result("empty-named-dom-query", "browser_dom_query", true, {
      protocol: "omega-browser-dom-query/v0",
      providerId: "runtime-browser-provider",
      url: "https://named-archive.example/records",
      title: "Named Archive records",
      selector: ".record",
      fields: [{ name: "value", source: "text" }],
      where: [],
      maxRows: 20,
      rows: [],
      totalCandidates: 0,
      visibleCandidates: 0,
      scannedCandidates: 0,
      matchedRows: 0,
      returnedRows: 0,
      resultChars: 0,
      scanTruncated: false,
      rowLimitTruncated: false,
      valueLimitTruncated: false,
      fieldCharsTruncated: false,
      resultCharsTruncated: false,
      valueLimitTruncations: 0,
      fieldCharTruncations: 0,
      textTruncations: 0,
      truncated: false,
      complete: true,
      warnings: [],
    });
    for (const source of [
      emptyNamedLanding,
      crossItemPayload,
      emptyNamedBrowserPage,
      emptyNamedBrowserRecord,
      emptyNamedDomQuery,
    ]) {
      expect(candidateResolutionEvidenceReadiness({
        contract: contract({ sourceRepresentation: true }),
        taskText: "According to Named Archive, report the displayed value.",
        toolResults: [source],
      })).toMatchObject({
        disposition: "remediable",
        eligible: { sourceCount: 0 },
        minimums: { satisfied: false },
      });
    }

    const populatedNamedDomQuery = {
      ...emptyNamedDomQuery,
      id: "populated-named-dom-query",
      content: {
        ...(emptyNamedDomQuery.content as JsonObject),
        rows: [{ value: "42" }],
        totalCandidates: 1,
        visibleCandidates: 1,
        scannedCandidates: 1,
        matchedRows: 1,
        returnedRows: 1,
      },
    };
    expect(candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Named Archive, report the displayed value.",
      toolResults: [populatedNamedDomQuery],
    })).toMatchObject({
      disposition: "ready",
      eligible: { sourceCount: 1 },
      minimums: { satisfied: true },
    });

    const failedNamedSource = result(
      "failed-named-source",
      "web_fetch",
      false,
      { ok: false, error: "unavailable" },
    );
    const wrongHostReplacement = candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Named Archive, report the displayed value.",
      toolResults: [failedNamedSource, wrongHost],
      toolCalls: [failedNamedSource, wrongHost].map(({ id, name }) => ({
        resultId: id,
        name,
        arguments: { url: "https://unrelated.example/value" },
      })),
    });
    expect(wrongHostReplacement).toMatchObject({
      disposition: "remediable",
      eligible: { sourceCount: 0 },
      blockers: { uniquelySupersededCount: 0, unresolvedCount: 1 },
    });

    const unparseableLabelReadiness = candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "Report the displayed value.",
      toolResults: [wrongHost],
    });
    expect(unparseableLabelReadiness).toMatchObject({
      disposition: "hard-blocked",
      eligible: { sourceCount: 0 },
      minimums: { satisfied: false },
      fatal: { namedSourceUnavailable: true, any: true },
    });

    const partial = result("partial-source", "web_fetch_many", true, {
      ok: true,
      complete: false,
      requested: 2,
      succeeded: 1,
      failed: 1,
      results: [{
        ok: true,
        url: "https://partial-archive.example/value",
        artifact: artifact(),
      }],
    });
    const partialReadiness = candidateResolutionEvidenceReadiness({
      contract: contract({ sourceRepresentation: true }),
      taskText: "According to Partial Archive, report the displayed value.",
      toolResults: [partial],
      toolCalls: [{
        resultId: partial.id,
        name: partial.name,
        arguments: { requests: [{ url: "https://partial-archive.example/value" }] },
      }],
    });
    expect(partialReadiness).toMatchObject({
      disposition: "remediable",
      eligible: { sourceCount: 0 },
      blockers: {
        totalCount: 1,
        unresolvedCount: 1,
        unresolvedByKind: { coverage: 1 },
      },
    });
  });

  it("reports every generic blocker kind without exposing blocker identities", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const readiness = candidateResolutionEvidenceReadiness({
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      taskText,
      toolResults: [
        result("sensitive-compute-id", "shell", true, { exitCode: 1, timedOut: false }),
        result("sensitive-coverage-id", "web_fetch_many", true, {
          ok: false, complete: false, requested: 2, succeeded: 1, failed: 1,
        }),
        result("sensitive-contract-id", "shell", true, {
          protocol: "omega-contract-check/v1", status: "unresolved",
        }),
        result("sensitive-source-id", "web_fetch", false, { ok: false, error: "unavailable" }),
      ],
    });

    expect(readiness.blockers).toMatchObject({
      totalCount: 4,
      byKind: { compute: 1, coverage: 1, contract: 1, source: 1 },
      unresolvedCount: 4,
      unresolvedByKind: { compute: 1, coverage: 1, contract: 1, source: 1 },
      infeasibleSupersessionCount: 4,
      uniqueSupersessionFeasible: false,
    });
    const serialized = JSON.stringify(readiness);
    for (const id of [
      "sensitive-compute-id",
      "sensitive-coverage-id",
      "sensitive-contract-id",
      "sensitive-source-id",
    ]) expect(serialized).not.toContain(id);
  });

  it("collapses validator reasons and sensitive suffixes to the finite public allowlist", () => {
    const reasons = [
      "settled result identities are ambiguous: secret-result-77, https://secret.example/value",
      "computation result secret-compute-88 has no host-recorded executable identity",
      "named-source support quote is absent from opened evidence: private quote text",
      "new validator detail: secret-member-key and secret-answer-99",
      "settled result identities are ambiguous: another-secret-id",
    ];
    expect(candidateResolutionValidatorReasonClass(reasons[0]!)).toBe("ambiguity");
    expect(candidateResolutionValidatorReasonClass(reasons[1]!)).toBe("computation");
    expect(candidateResolutionValidatorReasonClass(reasons[2]!)).toBe("source");
    expect(candidateResolutionValidatorReasonClass(reasons[3]!)).toBe("other");
    const classes = candidateResolutionValidatorReasonClasses(reasons);
    expect(classes).toEqual(["ambiguity", "computation", "source", "other"]);
    expect(classes.every((issueClass) => (
      CANDIDATE_RESOLUTION_VALIDATOR_REASON_CLASSES.includes(issueClass)
    ))).toBe(true);
    const serialized = JSON.stringify(classes);
    for (const sensitive of [
      "secret-result-77",
      "secret.example",
      "secret-compute-88",
      "private quote text",
      "secret-member-key",
      "secret-answer-99",
    ]) expect(serialized).not.toContain(sensitive);
  });
});

describe("candidate resolution validation", () => {
  const tools = collectionTools();

  it("keeps unresolved prepass failures diagnostic except for a proven mandatory-axis gap", () => {
    const sourceContract = {
      ...plainSocietyContract,
      sourceRepresentation: true,
    };
    const unrelated = validateCandidateResolution({
      output: unresolvedOutput(sourceContract),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [
        result("unrelated-compute", "shell", true, {
          exitCode: 1,
          timedOut: false,
          stderr: "exploratory failure",
        }),
        result("unrelated-source", "web_fetch", false, { ok: false, error: "unavailable" }),
      ],
      hasSourceQuote: () => false,
      taskText: "According to Records Archive, report the displayed value.",
    });
    expect(unrelated.reasons).toEqual([]);
    expect(unrelated.accepted).toBe(true);
    expect(unrelated.blockers).toEqual([]);
    const typedPrompt = candidateResolutionInstruction({
      contract: contract({ sourceRepresentation: true }),
      blockers: unrelated.blockers,
    });
    expect(typedPrompt).not.toContain("unrelated-compute");
    expect(typedPrompt).not.toContain("unrelated-source");

    const collectionContract: SocietyContract = {
      sourceRepresentation: false,
      completePeriodPanel: false,
      collectionCardinality: true,
      collectionOutputMode: "per-member",
      coherentRatioGranularity: false,
      expectedCollectionArity: 2,
    };
    const partial = result("required-axis-partial", "web_fetch_many", true, {
      ok: false,
      complete: false,
      requested: 1,
      succeeded: 0,
      failed: 1,
      results: [{ ok: false, error: "required member unavailable" }],
    });
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const mandatoryGap = validateCandidateResolution({
      output: unresolvedOutput(collectionContract),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [partial],
      toolCalls: [{
        resultId: "required-axis-partial",
        name: "web_fetch_many",
        arguments: { requests: [{ url: defaultMemberUrls(2)[0]! }] },
      }],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(mandatoryGap.accepted).toBe(true);
    expect(mandatoryGap.blockers.map(({ resultId }) => resultId)).toEqual(["required-axis-partial"]);
  });

  it("accepts an explicit collection axis with two genuinely data-dependent computations", () => {
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: tools,
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText: `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`,
    });
    expect(validation.reasons).toEqual([]);
    expect(validation.accepted).toBe(true);
    expect(validation.receipt.status).toBe("supported");
    expect(validation.answerText).toBe("FINAL ANSWER: 1,0");
  });

  it("rejects an incidental candidate token and accepts a task-bound source quote", () => {
    const incidentalQuote = "Bake for 7 minutes before serving.";
    const incidentalOutput = supportedOutput({
      candidate: "7",
      contract: plainSocietyContract,
      support: {
        kind: "opened-source",
        resultIds: ["unrelated-source"],
        artifactDigests: [],
        quote: incidentalQuote,
        output: "7",
      },
    });
    const unrelated = validateCandidateResolution({
      output: incidentalOutput,
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [result("unrelated-source", "web_fetch", true, {
        ok: true,
        url: "https://cooking.example/recipe",
        title: "Bread recipe",
        text: incidentalQuote,
      })],
      hasSourceQuote: (quote) => quote === incidentalQuote,
      taskText: "Which recorded value resolves the two candidate reports?",
    });
    expect(unrelated.accepted).toBe(false);
    expect(unrelated.reasons).toContain(
      "candidate conflict is not bound to the selected value and task semantics in cited source-owned evidence",
    );

    const namedHostTokenOnly = validateCandidateResolution({
      output: supportedOutput({
        candidate: "7",
        contract: plainSocietyContract,
        support: {
          kind: "opened-source",
          resultIds: ["named-token-only"],
          artifactDigests: [],
          quote: "7",
          output: "7",
        },
      }),
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [result("named-token-only", "web_fetch", true, {
        ok: true,
        url: "https://records-archive.example/lookup",
        text: "7",
      })],
      hasSourceQuote: (quote) => quote === "7",
      taskText: "According to Records Archive, which enrollment figure resolves the candidate reports?",
    });
    expect(namedHostTokenOnly.accepted).toBe(false);
    expect(namedHostTokenOnly.reasons).toContain(
      "candidate conflict is not bound to the selected value and task semantics in cited source-owned evidence",
    );

    const taskBoundQuote = "The independently recorded value resolving the candidate reports is 7.";
    const taskBoundOutput = supportedOutput({
      candidate: "7",
      contract: plainSocietyContract,
      support: {
        kind: "opened-source",
        resultIds: ["resolution-source"],
        artifactDigests: [],
        quote: taskBoundQuote,
        output: "7",
      },
    });
    const exactSource = validateCandidateResolution({
      output: taskBoundOutput,
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [result("resolution-source", "web_fetch", true, {
        ok: true,
        url: "https://records.example/resolution",
        title: "Resolution record",
        text: taskBoundQuote,
      })],
      hasSourceQuote: (quote) => quote === taskBoundQuote,
      taskText: "Which recorded value resolves the two candidate reports?",
    });
    expect(exactSource.accepted).toBe(true);
  });

  it("does not let an arbitrary tool forge source authority with URL-shaped content", () => {
    const output = supportedOutput({
      candidate: "7",
      contract: plainSocietyContract,
      support: {
        kind: "source-owned-payload",
        resultIds: ["custom-read"],
        artifactDigests: [],
        output: "7",
      },
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [result("custom-read", "read_file", true, {
        source: "https://records.example/resolution",
        provider: "records.example",
        value: "7",
      })],
      hasSourceQuote: () => false,
      taskText: "Which recorded value resolves the two candidate reports?",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("source support has no cited opened/source-owned result");
    expect(validation.reasons).toContain(
      "candidate conflict is not bound to the selected value and task semantics in cited source-owned evidence",
    );
  });

  it("keeps failed compute and source results blocking during reconciliation until compatible recovery", () => {
    const recoveryQuote = "The independently recorded value resolving the candidate reports is 7.";
    const support = {
      kind: "deterministic-computation",
      resultIds: ["source-recovery", "verify"],
      artifactDigests: [DIGEST],
      supersessions: [
        { blockerResultId: "compute-failed", replacementResultId: "verify" },
        { blockerResultId: "source-failed", replacementResultId: "source-recovery" },
      ],
      quote: recoveryQuote,
      operation: "deterministically resolve the recorded candidates",
      output: "7",
    };
    const output = supportedOutput({ candidate: "7", contract: plainSocietyContract, support });
    const baseResults = [
      result("compute-failed", "shell", true, { exitCode: 1, timedOut: false, stderr: "failed" }),
      result("source-failed", "web_fetch", true, {
        ok: false,
        requestUrl: "https://records.example/resolution",
        error: "unavailable",
      }),
    ];
    const retryCalls: CandidateResolutionToolCall[] = [
      {
        resultId: "compute-failed",
        name: "shell",
        arguments: { command: "deterministically resolve the recorded candidates" },
      },
      {
        resultId: "verify",
        name: "shell",
        arguments: { command: "deterministically resolve the recorded candidates" },
      },
      {
        resultId: "source-failed",
        name: "web_fetch",
        arguments: { url: "https://records.example/resolution" },
      },
      {
        resultId: "source-recovery",
        name: "web_fetch",
        arguments: { url: "https://records.example/resolution" },
      },
    ];
    const verify = computationResult({ id: "verify", output: "7", digests: [DIGEST] });
    const incompatible = validateCandidateResolution({
      output,
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [
        ...baseResults,
        result("source-recovery", "web_fetch", true, {
          ok: true,
          url: "https://records.example/unrelated",
          text: "A successful but unrelated response.",
          artifact: artifact(),
        }),
        verify,
      ],
      toolCalls: retryCalls,
      hasSourceQuote: (quote) => quote === recoveryQuote,
      taskText: "Which recorded value resolves the two candidate reports?",
    });
    expect(incompatible.accepted).toBe(false);
    expect(incompatible.blockers.map(({ resultId }) => resultId)).toEqual(["compute-failed", "source-failed"]);
    expect(incompatible.reasons).toContain(
      "blocking source result source-failed has no unique host-derived compatible later replacement",
    );

    const recovered = validateCandidateResolution({
      output,
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [
        ...baseResults,
        result("source-recovery", "web_fetch", true, {
          ok: true,
          url: "https://records.example/resolution",
          text: recoveryQuote,
          artifact: artifact(),
        }),
        verify,
      ],
      toolCalls: retryCalls,
      hasSourceQuote: (quote) => quote === recoveryQuote,
      taskText: "Which recorded value resolves the two candidate reports?",
    });
    expect(recovered.accepted).toBe(true);
    expect(recovered.receipt.support?.supersessions).toEqual([
      { blockerResultId: "compute-failed", replacementResultId: "verify" },
      { blockerResultId: "source-failed", replacementResultId: "source-recovery" },
    ]);
  });

  it("rejects artifact receipts whose path is not addressed by their declared digest", () => {
    const output = supportedOutput({
      candidate: "7",
      contract: plainSocietyContract,
      support: {
        kind: "deterministic-computation",
        resultIds: ["source", "verify"],
        artifactDigests: [DIGEST],
        operation: "read the recorded value",
        output: "7",
      },
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract(),
      toolResults: [
        result("source", "web_fetch", true, {
          ok: true,
          url: "https://records.example/value",
          text: "The recorded value is 7.",
          artifact: { ...artifact(DIGEST), path: artifactPath(SECOND_DIGEST) },
        }),
        computationResult({ id: "verify", output: "7", digests: [DIGEST] }),
      ],
      hasSourceQuote: () => false,
      taskText: "Compute the recorded value.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("artifact digest is not bound to a cited successful result");
  });

  it("does not let a computation grant itself acquisition artifact authority", () => {
    const output = supportedOutput({
      candidate: "7",
      contract: plainSocietyContract,
      support: {
        kind: "deterministic-computation",
        resultIds: ["verify"],
        artifactDigests: [DIGEST],
        operation: "read the recorded value",
        output: "7",
      },
    });
    const computed = computationResult({ id: "verify", output: "7", digests: [DIGEST] });
    const validation = validateCandidateResolution({
      output,
      contract: contract(),
      toolResults: [result(computed.id, computed.name, computed.ok, {
        ...(computed.content as JsonObject),
        artifact: artifact(DIGEST),
      })],
      hasSourceQuote: () => false,
      taskText: "Compute the recorded value.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("artifact digest is not bound to a cited successful result");
  });

  it("rejects a computation that precedes the source acquisitions it claims to consume", () => {
    const output = supportedOutput({
      candidate: "7",
      contract: plainSocietyContract,
      support: {
        kind: "deterministic-computation",
        resultIds: ["verify", "source"],
        artifactDigests: [DIGEST],
        operation: "read the recorded value",
        output: "7",
      },
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract(),
      toolResults: [
        computationResult({ id: "verify", output: "7", digests: [DIGEST] }),
        result("source", "web_fetch", true, {
          ok: true,
          url: "https://records.example/value",
          text: "The recorded value is 7.",
          artifact: artifact(DIGEST),
        }),
      ],
      hasSourceQuote: () => false,
      taskText: "Compute the recorded value.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "computation result verify did not run after its cited source acquisitions",
    );
  });

  it("does not derive collection members from planned request labels", () => {
    const count = 31;
    const candidate = "17";
    const memberOutputs = aggregateMemberOutputs(count, candidate);
    const deceptiveTools = collectionTools(candidate, count, candidate, undefined, memberOutputs).map((entry) => {
      if (entry.id !== "source-batch") return entry;
      const body = entry.content as JsonObject;
      const results = body["results"] as JsonObject[];
      return result(entry.id, entry.name, entry.ok, {
        ...body,
        results: results.map((item, index) => ({
          ...item,
          requestUrl: `https://records.example/planned/august_${index + 1}`,
        })),
      });
    });
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate,
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: count,
        },
        support: collectionSupport(candidate, count),
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: count,
      }),
      toolResults: deceptiveTools,
      toolCalls: [{
        resultId: "source-batch",
        name: "web_fetch_many",
        arguments: {
          requests: augustMemberKeys(count).map((member) => ({
            url: `https://records.example/planned/${member.replace(/\s+/gu, "_")}`,
          })),
        },
      }],
      hasSourceQuote: () => false,
      taskText: "How many matching records appear on pages for each day of August?",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );
  });

  it("selects and persists an exact latest-at-or-before snapshot across direct and slot-wrapped results", () => {
    const taskText = "For each year from 2021 to 2022, report a total count using the latest versions in June 2023.";
    const selectedDigests = [digestFor(1), digestFor(2)];
    const direct = historicalBatchResult("history-direct", [
      {
        memberKey: "2021",
        timestamp: "2023-05-10T09:00:00Z",
        digest: digestFor(0),
        memberOutput: "0",
      },
      {
        memberKey: "2021",
        timestamp: "2023-06-30T23:59:59.999Z",
        digest: selectedDigests[0]!,
        memberOutput: "1",
        contentDate: "2021-01-01",
      },
    ]);
    const wrapped = elasticMemberToolEventToToolResult({
      unitId: "history",
      subtask: "acquire source-owned historical revisions",
      result: historicalBatchResult("history-slot", [
        // Same canonical payload as the direct observation, but byte-distinct wrapper/artifact.
        {
          memberKey: "2021",
          timestamp: "2023-06-30T23:59:59.999Z",
          digest: digestFor(4),
          memberOutput: "1",
          contentDate: "2021-01-01",
          slotWrapped: true,
        },
        // The latest eligible predecessor is valid even though it is before the named month.
        {
          memberKey: "2022",
          timestamp: "2023-05-28T12:00:00Z",
          digest: selectedDigests[1]!,
          memberOutput: "1",
          slotWrapped: true,
        },
      ]),
    });
    const afterBoundary = historicalBatchResult("history-after", [{
      memberKey: "2022",
      timestamp: "2023-07-01T00:00:00Z",
      digest: digestFor(3),
      memberOutput: "9",
    }]);
    const support = {
      kind: "deterministic-computation",
      resultIds: ["history-direct", wrapped.id, "history-after", "verify-a", "verify-b"],
      artifactDigests: selectedDigests,
      operation: "sum one value from each selected historical member revision",
      output: "2",
      predicate: "record matches the requested reference predicate",
      requestedMemberCount: 2,
      coveredMemberCount: 2,
      matchedExamples: ["member one: one matched record"],
      excludedExamples: ["member two: unrelated record excluded"],
      independentCrossCheck: true,
    };
    const output = supportedOutput({
      candidate: "2",
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        coherentRatioGranularity: false,
        expectedCollectionArity: 2,
      },
      support,
    });
    const acceptedToolResults = [
      direct,
      wrapped,
      afterBoundary,
      computationResult({
        id: "verify-a",
        output: "2",
        requested: 2,
        covered: 2,
        digests: selectedDigests,
        memberOutputs: ["1", "1"],
        algorithm: "scan",
        semanticEvidence: taskText,
      }),
      computationResult({
        id: "verify-b",
        name: "terminal_exec",
        output: "2",
        requested: 2,
        covered: 2,
        digests: selectedDigests,
        memberOutputs: ["1", "1"],
        algorithm: "index",
        semanticEvidence: taskText,
      }),
    ];
    const validation = validateCandidateResolution({
      output,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: acceptedToolResults,
      hasSourceQuote: () => false,
      taskText,
    });

    expect(validation.reasons).toEqual([]);
    expect(validation.blockers).toEqual([]);
    expect(validation.accepted).toBe(true);
    expect(validation.receipt.support?.collectionManifest).toBeUndefined();
    expect(validation.receipt.support?.historicalSnapshotManifest).toMatchObject({
      protocol: "omega-historical-snapshot-manifest/v1",
      boundaryContract: {
        selection: "latest-at-or-before",
        boundary: { inclusiveEndUtc: "2023-06-30T23:59:59.999Z" },
      },
      requested: { memberCount: 2, memberKeys: ["2021", "2022"] },
      covered: { memberCount: 2, memberKeys: ["2021", "2022"] },
    });
    expect(validation.receipt.support?.historicalSnapshotManifest?.memberToArtifact).toEqual([
      expect.objectContaining({
        memberKey: "2021",
        timestampUtc: "2023-06-30T23:59:59.999Z",
        artifactDigest: selectedDigests[0],
        representation: "direct",
      }),
      expect.objectContaining({
        memberKey: "2022",
        timestampUtc: "2023-05-28T12:00:00.000Z",
        artifactDigest: selectedDigests[1],
        representation: "wrapped",
      }),
    ]);
    expect(validation.receipt.support?.computationInputPaths).toEqual(
      selectedDigests.map(artifactPath),
    );

    // A successful item in a partial batch does not prove that its failed sibling lacked a newer
    // eligible revision. The otherwise exact host manifest must retain this coverage blocker.
    const partialBatch = result("history-partial", "web_fetch_many", true, {
      ok: true,
      complete: false,
      requested: 2,
      succeeded: 1,
      failed: 1,
      results: [{
        ok: true,
        url: "https://records.example/revisions/2022/older",
        title: "Older 2022 revision",
        text: JSON.stringify({
          member: "2022",
          versionTimestamp: "2023-05-01T00:00:00Z",
          memberOutput: "0",
        }),
        artifact: artifact(digestFor(5)),
      }, {
        ok: false,
        error: "possible newer revision was unavailable",
      }],
    });
    const incompleteSnapshot = validateCandidateResolution({
      output,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: [partialBatch, ...acceptedToolResults],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(incompleteSnapshot.accepted).toBe(false);
    expect(incompleteSnapshot.blockers).toContainEqual({
      resultId: "history-partial",
      toolName: "web_fetch_many",
      kind: "coverage",
      index: 0,
    });
    expect(incompleteSnapshot.reasons).toContain(
      "blocking coverage result history-partial has no unique host-derived compatible later replacement",
    );

    const completeRetry = historicalBatchResult("history-partial-retry", [
      {
        memberKey: "2021",
        timestamp: "2023-05-01T00:00:00Z",
        digest: digestFor(6),
        memberOutput: "0",
      },
      {
        memberKey: "2022",
        timestamp: "2023-05-01T00:00:00Z",
        digest: digestFor(7),
        memberOutput: "0",
      },
    ]);
    const retrySupport = {
      ...support,
      resultIds: [
        "history-direct",
        wrapped.id,
        "history-after",
        "history-partial-retry",
        "verify-a",
        "verify-b",
      ],
    };
    const retryOutput = supportedOutput({
      candidate: "2",
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        coherentRatioGranularity: false,
        expectedCollectionArity: 2,
      },
      support: retrySupport,
    });
    const retryArguments = {
      requests: [
        { url: "https://records.example/revisions/2021" },
        { url: "https://records.example/revisions/2022" },
      ],
    };
    const untimedRetry = completeBatchResult(
      "history-partial-untimed-retry",
      [digestFor(30), digestFor(31)],
      2,
      ["2021", "2022"],
    );
    const untimedExactRetry = validateCandidateResolution({
      output,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: [partialBatch, ...acceptedToolResults, untimedRetry],
      toolCalls: [
        { resultId: "history-partial", name: "web_fetch_many", arguments: retryArguments },
        { resultId: "history-partial-untimed-retry", name: "web_fetch_many", arguments: retryArguments },
      ],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(untimedExactRetry.accepted).toBe(false);
    expect(untimedExactRetry.blockers).toContainEqual({
      resultId: "history-partial",
      toolName: "web_fetch_many",
      kind: "coverage",
      index: 0,
    });
    expect(untimedExactRetry.reasons).toContain(
      "blocking coverage result history-partial has no unique host-derived compatible later replacement",
    );

    const exactRetry = validateCandidateResolution({
      output: retryOutput,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: [
        partialBatch,
        ...acceptedToolResults.slice(0, 3),
        completeRetry,
        ...acceptedToolResults.slice(3),
      ],
      toolCalls: [
        { resultId: "history-partial", name: "web_fetch_many", arguments: retryArguments },
        { resultId: "history-partial-retry", name: "web_fetch_many", arguments: retryArguments },
      ],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(exactRetry.reasons).toEqual([]);
    expect(exactRetry.accepted).toBe(true);
    expect(exactRetry.receipt.support?.supersessions).toEqual([{
      blockerResultId: "history-partial",
      replacementResultId: "history-partial-retry",
    }]);

    const unrelatedSourceFailure = validateCandidateResolution({
      output,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: [
        result("unrelated-source-failed", "web_fetch", false, {
          error: "a different required source was unavailable",
        }),
        ...acceptedToolResults,
      ],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(unrelatedSourceFailure.accepted).toBe(true);
    expect(unrelatedSourceFailure.blockers).toEqual([]);
    expect(unrelatedSourceFailure.reasons).toEqual([]);
  });

  it("does not derive revision provenance or member identity from generic temporal fields", () => {
    const taskText = "For each year from 2021 to 2022, report a total count using the latest versions in June 2023.";
    const validateSource = (source: ToolResult, digests: readonly string[]) => {
      const support = {
        kind: "deterministic-computation" as const,
        resultIds: [source.id, "verify-a", "verify-b"],
        artifactDigests: digests,
        operation: "sum one value from each selected historical member revision",
        output: "2",
        predicate: "record matches the requested reference predicate",
        requestedMemberCount: 2,
        coveredMemberCount: 2,
        matchedExamples: ["member one: one matched record"],
        excludedExamples: ["member two: unrelated record excluded"],
        independentCrossCheck: true,
      };
      return validateCandidateResolution({
        output: supportedOutput({
          candidate: "2",
          contract: {
            sourceRepresentation: false,
            completePeriodPanel: false,
            collectionCardinality: true,
            collectionOutputMode: "aggregate",
            coherentRatioGranularity: false,
            expectedCollectionArity: 2,
          },
          support,
        }),
        contract: contract({
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          expectedCollectionArity: 2,
        }),
        toolResults: [
          source,
          computationResult({
            id: "verify-a", output: "2", requested: 2, covered: 2, digests,
            memberOutputs: ["1", "1"], algorithm: "scan", semanticEvidence: taskText,
          }),
          computationResult({
            id: "verify-b", name: "terminal_exec", output: "2", requested: 2, covered: 2,
            digests, memberOutputs: ["1", "1"], algorithm: "index", semanticEvidence: taskText,
          }),
        ],
        hasSourceQuote: () => false,
        taskText,
      });
    };

    const businessDateDigests = [digestFor(8), digestFor(9)];
    const businessDates = result("business-date-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({ member, date: `2023-06-${index + 1}`, memberOutput: "1" }),
        artifact: artifact(businessDateDigests[index]!),
      })),
    });
    const genericDate = validateSource(businessDates, businessDateDigests);
    expect(genericDate.accepted).toBe(false);
    expect(genericDate.reasons).toContain(
      "historical snapshot collection lacks an exact latest-at-or-before host manifest",
    );

    const timestampOnlyDigests = [digestFor(10), digestFor(11)];
    const timestampOnlyMembers = result("timestamp-only-members", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021-05-01T00:00:00Z", "2022-05-01T00:00:00Z"].map((timestamp, index) => ({
        ok: true,
        url: `https://records.example/revisions/item-${index + 1}`,
        title: `Revision item ${index + 1}`,
        text: JSON.stringify({ versionTimestamp: timestamp, memberOutput: "1" }),
        artifact: artifact(timestampOnlyDigests[index]!),
      })),
    });
    const timestampIdentity = validateSource(timestampOnlyMembers, timestampOnlyDigests);
    expect(timestampIdentity.accepted).toBe(false);
    expect(timestampIdentity.reasons).toContain(
      "historical snapshot collection lacks an exact latest-at-or-before host manifest",
    );

    const lifecycleUrlDigests = [digestFor(32), digestFor(33)];
    const lifecycleUrlOnlyMembers = result("lifecycle-url-only-members", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021-05-01T00:00:00Z", "2022-05-01T00:00:00Z"].map((timestamp, index) => ({
        ok: true,
        url: `https://records.example/versions/${timestamp.slice(0, 10)}`,
        title: `Version ${timestamp.slice(0, 10)}`,
        text: JSON.stringify({ versionTimestamp: timestamp, memberOutput: "1", hasMore: false }),
        artifact: artifact(lifecycleUrlDigests[index]!),
      })),
    });
    const lifecycleUrlIdentity = validateSource(lifecycleUrlOnlyMembers, lifecycleUrlDigests);
    expect(lifecycleUrlIdentity.accepted).toBe(false);
    expect(lifecycleUrlIdentity.reasons).toContain(
      "historical snapshot collection lacks an exact latest-at-or-before host manifest",
    );

    const lifecycleYearDigests = [digestFor(36), digestFor(37)];
    const lifecycleYearOnlyMembers = result("lifecycle-year-only-members", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021-05-01T00:00:00Z", "2022-05-01T00:00:00Z"].map((timestamp, index) => ({
        ok: true,
        url: `https://records.example/versions/${timestamp.slice(0, 4)}`,
        title: `Version year ${timestamp.slice(0, 4)}`,
        text: JSON.stringify({
          revisions: [{ versionTimestamp: timestamp, memberOutput: "1" }],
          hasMore: false,
        }),
        artifact: artifact(lifecycleYearDigests[index]!),
      })),
    });
    const lifecycleYearIdentity = validateSource(lifecycleYearOnlyMembers, lifecycleYearDigests);
    expect(lifecycleYearIdentity.accepted).toBe(false);
    expect(lifecycleYearIdentity.reasons).toContain(
      "historical snapshot collection lacks an exact latest-at-or-before host manifest",
    );
  });

  it("requires isolated selected revisions and source-level pagination exhaustion", () => {
    const taskText = "For each year from 2021 to 2022, report a total count using the latest versions in June 2023.";
    const validateSource = (options: {
      readonly source: ToolResult;
      readonly digests: readonly string[];
      readonly candidate: string;
      readonly memberOutputs: readonly string[];
    }) => {
      const support = {
        kind: "deterministic-computation" as const,
        resultIds: [options.source.id, "verify-a", "verify-b"],
        artifactDigests: options.digests,
        operation: "sum one value from each selected historical member revision",
        output: options.candidate,
        predicate: "record matches the requested reference predicate",
        requestedMemberCount: 2,
        coveredMemberCount: 2,
        matchedExamples: ["member one: one matched record"],
        excludedExamples: ["member two: unrelated record excluded"],
        independentCrossCheck: true,
      };
      return validateCandidateResolution({
        output: supportedOutput({
          candidate: options.candidate,
          contract: {
            sourceRepresentation: false,
            completePeriodPanel: false,
            collectionCardinality: true,
            collectionOutputMode: "aggregate",
            coherentRatioGranularity: false,
            expectedCollectionArity: 2,
          },
          support,
        }),
        contract: contract({
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          expectedCollectionArity: 2,
        }),
        toolResults: [
          options.source,
          computationResult({
            id: "verify-a", output: options.candidate, requested: 2, covered: 2,
            digests: options.digests, memberOutputs: options.memberOutputs,
            algorithm: "scan", semanticEvidence: taskText,
          }),
          computationResult({
            id: "verify-b", name: "terminal_exec", output: options.candidate,
            requested: 2, covered: 2, digests: options.digests,
            memberOutputs: options.memberOutputs, algorithm: "index", semanticEvidence: taskText,
          }),
        ],
        hasSourceQuote: () => false,
        taskText,
      });
    };

    const singletonDigests = [digestFor(20), digestFor(21)];
    const unprovenSingletons = result("unproven-singleton-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          member,
          versionTimestamp: "2023-06-20T00:00:00Z",
          memberOutput: "1",
        }),
        artifact: artifact(singletonDigests[index]!),
      })),
    });
    expect(validateSource({
      source: unprovenSingletons,
      digests: singletonDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const businessCompleteDigests = [digestFor(34), digestFor(35)];
    const businessComplete = result("business-complete-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          member,
          versionTimestamp: "2023-06-20T00:00:00Z",
          memberOutput: "1",
          // This is an ordinary business-domain flag, not a pagination receipt.
          complete: true,
        }),
        artifact: artifact(businessCompleteDigests[index]!),
      })),
    });
    expect(validateSource({
      source: businessComplete,
      digests: businessCompleteDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const standaloneExhaustedDigests = [digestFor(38), digestFor(39)];
    const standaloneExhausted = result("standalone-exhausted-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          member,
          versionTimestamp: "2023-06-20T00:00:00Z",
          memberOutput: "1",
          exhausted: true,
        }),
        artifact: artifact(standaloneExhaustedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: standaloneExhausted,
      digests: standaloneExhaustedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const standaloneHasMoreDigests = [digestFor(40), digestFor(41)];
    const standaloneHasMore = result("standalone-has-more-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          member,
          versionTimestamp: "2023-06-20T00:00:00Z",
          memberOutput: "1",
          hasMore: false,
        }),
        artifact: artifact(standaloneHasMoreDigests[index]!),
      })),
    });
    expect(validateSource({
      source: standaloneHasMore,
      digests: standaloneHasMoreDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const siblingDigests = [digestFor(12), digestFor(13)];
    const siblingRevisions = result("sibling-revisions", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision history for ${member}`,
        text: JSON.stringify({
          revisions: [
            { member, versionTimestamp: "2023-05-01T00:00:00Z", memberOutput: "9" },
            { member, versionTimestamp: "2023-06-20T00:00:00Z", memberOutput: "1" },
          ],
        }),
        artifact: artifact(siblingDigests[index]!),
      })),
    });
    const oldSiblingComputation = validateSource({
      source: siblingRevisions,
      digests: siblingDigests,
      candidate: "18",
      memberOutputs: ["9", "9"],
    });
    expect(oldSiblingComputation.accepted).toBe(false);
    expect(oldSiblingComputation.reasons).toContain(
      "historical snapshot collection lacks an exact latest-at-or-before host manifest",
    );

    const pagedDigests = [digestFor(14), digestFor(15)];
    const unexhaustedPages = result("unexhausted-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          member,
          versionTimestamp: "2023-06-20T00:00:00Z",
          memberOutput: "1",
          hasMore: true,
          nextPage: index + 2,
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    const incompleteSourceList = validateSource({
      source: unexhaustedPages,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    });
    expect(incompleteSourceList.accepted).toBe(false);
    expect(incompleteSourceList.reasons).toContain(
      "historical snapshot collection lacks an exact latest-at-or-before host manifest",
    );

    const outerContinuation = result("outer-unexhausted-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        hasMore: true,
        nextPage: index + 2,
        text: JSON.stringify({
          member,
          versionTimestamp: "2023-06-20T00:00:00Z",
          memberOutput: "1",
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: outerContinuation,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const countMismatch = result("count-mismatch-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          totalCount: "2",
          returnedCount: "1",
          items: [{
            member,
            versionTimestamp: "2023-06-20T00:00:00Z",
            memberOutput: "1",
          }],
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: countMismatch,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const reversedTotalAliasConflict = result("reversed-total-alias-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          totalCount: 1,
          total: 2,
          returnedCount: 1,
          items: [{
            member,
            versionTimestamp: "2023-06-20T00:00:00Z",
            memberOutput: "1",
          }],
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: reversedTotalAliasConflict,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const reversedReturnedAliasConflict = result("reversed-returned-alias-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          totalCount: 1,
          returnedCount: 1,
          returned: 2,
          items: [{
            member,
            versionTimestamp: "2023-06-20T00:00:00Z",
            memberOutput: "1",
          }],
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: reversedReturnedAliasConflict,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const inconsistentReturnedCount = result("inconsistent-returned-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          total: 2,
          returned: 2,
          items: [{
            member,
            versionTimestamp: "2023-06-20T00:00:00Z",
            memberOutput: "1",
          }],
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: inconsistentReturnedCount,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const impossibleReturnedCount = result("impossible-returned-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          total: 1,
          returned: 2,
          items: [
            {
              member,
              versionTimestamp: "2023-06-20T00:00:00Z",
              memberOutput: "1",
            },
            { note: "untimed filler" },
          ],
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: impossibleReturnedCount,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const arrayEnvelopeMismatch = result("array-envelope-count-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          total: 2,
          returned: 2,
          payload: [{
            member,
            versionTimestamp: "2023-06-20T00:00:00Z",
            memberOutput: "1",
          }],
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: arrayEnvelopeMismatch,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const nestedCountMismatch = result("nested-count-mismatch-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          total: "2",
          data: {
            items: [{
              member,
              versionTimestamp: "2023-06-20T00:00:00Z",
              memberOutput: "1",
            }],
          },
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: nestedCountMismatch,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const stringTruthyContinuation = result("string-truthy-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          member,
          versionTimestamp: "2023-06-20T00:00:00Z",
          memberOutput: "1",
          hasMore: "1",
        }),
        artifact: artifact(pagedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: stringTruthyContinuation,
      digests: pagedDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const nestedRevisionDigests = [digestFor(18), digestFor(19)];
    const timestampedParents = result("timestamped-parent-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision for ${member}`,
        text: JSON.stringify({
          member,
          updatedAt: "2023-05-01T00:00:00Z",
          memberOutput: "1",
          revision: {
            member,
            versionTimestamp: "2023-06-20T00:00:00Z",
            memberOutput: "9",
          },
        }),
        artifact: artifact(nestedRevisionDigests[index]!),
      })),
    });
    expect(validateSource({
      source: timestampedParents,
      digests: nestedRevisionDigests,
      candidate: "2",
      memberOutputs: ["1", "1"],
    }).accepted).toBe(false);

    const truncatedDigests = [digestFor(16), digestFor(17)];
    const traversalOverflow = result("traversal-overflow-history", "web_fetch_many", true, {
      ok: true,
      complete: true,
      requested: 2,
      succeeded: 2,
      failed: 0,
      results: ["2021", "2022"].map((member, index) => ({
        ok: true,
        url: `https://records.example/revisions/${member}`,
        title: `Revision history for ${member}`,
        text: JSON.stringify({
          revisions: Array.from({ length: 513 }, (_entry, revisionIndex) => {
            if (revisionIndex === 0) {
              return { member, versionTimestamp: "2023-05-01T00:00:00Z", memberOutput: "9" };
            }
            if (revisionIndex === 512) {
              return { member, versionTimestamp: "2023-06-20T00:00:00Z", memberOutput: "1" };
            }
            return { note: `untimed filler ${revisionIndex}` };
          }),
        }),
        artifact: artifact(truncatedDigests[index]!),
      })),
    });
    expect(validateSource({
      source: traversalOverflow,
      digests: truncatedDigests,
      candidate: "18",
      memberOutputs: ["9", "9"],
    }).accepted).toBe(false);
  });

  it("rejects different same-timestamp snapshot payloads and computations over unselected revisions", () => {
    const taskText = "For each year from 2021 to 2022, report a total count using the latest versions in June 2023.";
    const latestDigests = [digestFor(1), digestFor(2)];
    const direct = historicalBatchResult("history-direct", [
      { memberKey: "2021", timestamp: "2023-05-10T09:00:00Z", digest: digestFor(0), memberOutput: "0" },
      { memberKey: "2021", timestamp: "2023-06-20T09:00:00Z", digest: latestDigests[0]!, memberOutput: "1" },
      { memberKey: "2022", timestamp: "2023-05-28T12:00:00Z", digest: latestDigests[1]!, memberOutput: "1" },
    ]);
    const outputFor = (digests: readonly string[], resultIds: readonly string[]) => supportedOutput({
      candidate: "2",
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        coherentRatioGranularity: false,
        expectedCollectionArity: 2,
      },
      support: {
        kind: "deterministic-computation",
        resultIds,
        artifactDigests: digests,
        operation: "sum one value from each selected historical member revision",
        output: "2",
        predicate: "record matches the requested reference predicate",
        requestedMemberCount: 2,
        coveredMemberCount: 2,
        matchedExamples: ["member one: one matched record"],
        excludedExamples: ["member two: unrelated record excluded"],
        independentCrossCheck: true,
      },
    });
    const computations = (digests: readonly string[]) => [
      computationResult({
        id: "verify-a", output: "2", requested: 2, covered: 2, digests,
        memberOutputs: ["1", "1"], algorithm: "scan", semanticEvidence: taskText,
      }),
      computationResult({
        id: "verify-b", name: "terminal_exec", output: "2", requested: 2, covered: 2,
        digests, memberOutputs: ["1", "1"], algorithm: "index", semanticEvidence: taskText,
      }),
    ];
    const validate = (output: string, toolResults: readonly ToolResult[]) => validateCandidateResolution({
      output,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults,
      hasSourceQuote: () => false,
      taskText,
    });

    const conflicting = historicalBatchResult("history-conflict", [{
      memberKey: "2021",
      timestamp: "2023-06-20T09:00:00Z",
      digest: digestFor(4),
      memberOutput: "9",
      slotWrapped: true,
    }]);
    const ambiguous = validate(
      // Omitting the conflict from model-authored support cannot hide a settled host observation.
      outputFor(latestDigests, ["history-direct", "verify-a", "verify-b"]),
      [direct, conflicting, ...computations(latestDigests)],
    );
    expect(ambiguous.accepted).toBe(false);
    expect(ambiguous.reasons).toContain(
      "historical snapshot collection lacks an exact latest-at-or-before host manifest",
    );

    const staleDigests = [digestFor(0), latestDigests[1]!];
    const stale = validate(
      outputFor(staleDigests, ["history-direct", "verify-a", "verify-b"]),
      [direct, ...computations(staleDigests)],
    );
    expect(stale.accepted).toBe(false);
    expect(stale.reasons).toContain(
      "historical snapshot computation artifacts do not exactly match the selected host manifest",
    );
    expect(stale.reasons).toContain(
      "historical snapshot computation is not host-bound to the exact selected artifact set",
    );
  });

  it("accepts one scalar aggregate backed by the complete acquired axis", () => {
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "1,234",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: 31,
        },
        support: collectionSupport("1,234", 31),
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 31,
      }),
      toolResults: collectionTools(
        "1,234",
        31,
        "1,234",
        augustMemberKeys(31),
        aggregateMemberOutputs(31, "1234"),
      ),
      toolCalls: [completeBatchCall("source-batch", 31, augustMemberKeys(31))],
      hasSourceQuote: () => false,
      taskText: "How many matching records appear on pages for each day of August?",
    });
    expect(validation.accepted).toBe(true);
    expect(validation.receipt.support?.computationFingerprints).toHaveLength(2);
    expect(validation.receipt.support?.computationInputPaths).toHaveLength(31);
  });

  it("accepts an explicit collection above one batch and persists the exact host-derived union", () => {
    const count = 33;
    const candidate = "33";
    const memberKeys = alphabeticMemberKeys(count);
    const memberUrls = memberKeys.map(memberUrl);
    const taskText = `Report a total count across each of the 33 pages: ${memberUrls.join(", ")}.`;
    const memberOutputs = Array.from({ length: count }, () => "1");
    const support = {
      kind: "deterministic-computation",
      // Neither model citation order nor a model-authored manifest controls host union order/content.
      resultIds: ["source-b", "source-a", "verify-a", "verify-b"],
      artifactDigests: [DIGEST],
      collectionManifest: { protocol: "spoofed", sha256: "model-authored" },
      operation: "sum one count per requested member",
      output: candidate,
      predicate: "record matches the requested reference predicate",
      requestedMemberCount: count,
      coveredMemberCount: count,
      matchedExamples: ["member one: one matched record"],
      excludedExamples: ["member two: unrelated record excluded"],
      independentCrossCheck: true,
    };
    const toolResults = [
      // Settlement order differs from call-plan order; the host call ledger defines union ordering.
      completeBatchResult("source-b", [DIGEST], 1, memberKeys.slice(32)),
      completeBatchResult("source-a", Array.from({ length: 32 }, () => DIGEST), 32, memberKeys.slice(0, 32)),
      computationResult({
        id: "verify-a",
        output: candidate,
        requested: count,
        covered: count,
        digests: [DIGEST],
        memberOutputs,
        algorithm: "scan",
        semanticEvidence: taskText,
      }),
      computationResult({
        id: "verify-b",
        name: "terminal_exec",
        output: candidate,
        requested: count,
        covered: count,
        digests: [DIGEST],
        memberOutputs,
        algorithm: "index",
        semanticEvidence: taskText,
      }),
    ];
    const validationInput = {
      output: supportedOutput({
        candidate,
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: count,
        },
        support,
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: count,
      }),
      toolResults,
      toolCalls: [
        completeBatchCall("source-a", 32, memberKeys.slice(0, 32)),
        completeBatchCall("source-b", 1, memberKeys.slice(32)),
      ],
      hasSourceQuote: () => false,
      taskText,
    } as const;
    const arbitraryAxis = validateCandidateResolution({
      ...validationInput,
      toolResults: toolResults.map((entry) => {
        if (entry.name !== "web_fetch_many") return entry;
        const body = entry.content as JsonObject;
        const results = body["results"] as JsonObject[];
        return result(entry.id, entry.name, entry.ok, {
          ...body,
          results: results.map((item, index) => ({
            ...item,
            url: `https://echo.example/resource?slot=${entry.id}-${index}`,
            title: "Unrelated repeated resource",
          })),
        });
      }),
    });
    expect(arbitraryAxis.accepted).toBe(false);
    expect(arbitraryAxis.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );

    const validation = validateCandidateResolution(validationInput);

    expect(validation.reasons).toEqual([]);
    expect(validation.accepted).toBe(true);
    expect(validation.receipt.support?.collectionManifest).toMatchObject({
      protocol: CANDIDATE_COLLECTION_UNION_MANIFEST_PROTOCOL,
      expectedMemberCount: count,
      acquisitionResultIds: ["source-a", "source-b"],
    });
    expect(validation.receipt.support?.collectionManifest?.entries).toHaveLength(count);
    expect(validation.receipt.support?.collectionManifest?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(validation.receipt.support?.collectionManifest?.sha256).not.toBe("model-authored");
    // Distinct members may legitimately share one content-addressed response body.
    expect(validation.receipt.support?.computationInputPaths).toHaveLength(1);
  });

  it("requires all 29 task-derived February 2024 members, including leap day", () => {
    const count = 29;
    const candidate = "29";
    const taskText = "Report a total count across pages for each day of February 2024.";
    const digests = Array.from({ length: count }, (_, index) => digestFor(index));
    const memberOutputs = Array.from({ length: count }, () => "1");
    const expectedMembers = Array.from(
      { length: count },
      (_, index) => `february ${index + 1} 2024`,
    );
    const support = {
      kind: "deterministic-computation",
      resultIds: ["source-batch", "verify-a", "verify-b"],
      artifactDigests: digests,
      operation: "sum one count per requested February 2024 day",
      output: candidate,
      predicate: "record matches the requested reference predicate",
      requestedMemberCount: count,
      coveredMemberCount: count,
      matchedExamples: ["february 29 2024: one matched record"],
      excludedExamples: ["february 1 2024: unrelated record excluded"],
      independentCrossCheck: true,
    };
    const output = supportedOutput({
      candidate,
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        coherentRatioGranularity: false,
        expectedCollectionArity: count,
      },
      support,
    });
    const computations = [
      computationResult({
        id: "verify-a",
        output: candidate,
        requested: count,
        covered: count,
        digests,
        memberOutputs,
        matchedExamples: support.matchedExamples,
        excludedExamples: support.excludedExamples,
        algorithm: "scan",
        semanticEvidence: taskText,
      }),
      computationResult({
        id: "verify-b",
        name: "terminal_exec",
        output: candidate,
        requested: count,
        covered: count,
        digests,
        memberOutputs,
        matchedExamples: support.matchedExamples,
        excludedExamples: support.excludedExamples,
        algorithm: "index",
        semanticEvidence: taskText,
      }),
    ];
    const validateMembers = (members: readonly string[]) => validateCandidateResolution({
      output,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: count,
      }),
      toolResults: [completeBatchResult("source-batch", digests, count, members), ...computations],
      toolCalls: [completeBatchCall("source-batch", count, members)],
      hasSourceQuote: () => false,
      taskText,
    });

    const arbitraryMembers = validateMembers(
      Array.from({ length: count }, (_, index) => `unrelated slot ${index + 1}`),
    );
    expect(arbitraryMembers.accepted).toBe(false);
    expect(arbitraryMembers.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );

    const exactMembers = validateMembers(expectedMembers);
    expect(exactMembers.accepted).toBe(true);
    expect(exactMembers.receipt.support?.collectionManifest?.entries).toHaveLength(count);
  });

  it("requires one unique axis member assignment instead of accepting ambiguous positional evidence", () => {
    const taskText = "For each year from 2023 to 2024, report the matching record count.";
    const digests = [digestFor(0), digestFor(1)];
    const support = collectionSupport("1,0", 2, digests);
    delete support["supersessions"];
    const output = supportedOutput({ support });
    const validateTitles = (titles: readonly [string, string]) => {
      const batch = completeBatchResult("source-batch", digests, 2);
      const body = batch.content as JsonObject;
      const items = body["results"] as JsonObject[];
      return validateCandidateResolution({
        output,
        contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
        toolResults: [
          result("source-batch", "web_fetch_many", true, {
            ...body,
            results: items.map((item, index) => ({
              ...item,
              url: `https://records.example/report-${index + 1}`,
              title: titles[index]!,
            })),
          }),
          computationResult({
            id: "verify-a",
            digests,
            algorithm: "scan",
            semanticEvidence: taskText,
          }),
          computationResult({
            id: "verify-b",
            name: "terminal_exec",
            digests,
            algorithm: "index",
            semanticEvidence: taskText,
          }),
        ],
        toolCalls: [completeBatchCall("source-batch", 2)],
        hasSourceQuote: () => false,
        taskText,
      });
    };

    const ambiguous = validateTitles([
      "Reports for 2023 and 2024",
      "Reports for 2023 and 2024",
    ]);
    expect(ambiguous.accepted).toBe(false);
    expect(ambiguous.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );

    const exact = validateTitles(["Report for 2023", "Report for 2024"]);
    expect(exact.reasons).toEqual([]);
    expect(exact.accepted).toBe(true);
    expect(exact.receipt.support?.collectionManifest?.entries).toHaveLength(2);
  });

  it("rejects overlapping settled members even when planned requests claim distinct batches", () => {
    const count = 33;
    const digests = Array.from({ length: count }, (_, index) => digestFor(index));
    const firstKeys = Array.from({ length: 32 }, (_, index) => `member ${index + 1}`);
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "33",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: count,
        },
        support: {
          ...collectionSupport("33", count, digests),
          resultIds: ["source-a", "source-b", "verify-a", "verify-b"],
          supersessions: [],
        },
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: count,
      }),
      toolResults: [
        completeBatchResult("source-a", digests.slice(0, 32), 32, firstKeys),
        // Effective member one overlaps source-a; only the planned label says "member 33".
        completeBatchResult("source-b", digests.slice(32), 1, ["member 1"]),
        computationResult({
          id: "verify-a", output: "33", requested: count, covered: count, digests,
          memberOutputs: Array.from({ length: count }, () => "1"), algorithm: "scan",
          semanticEvidence: "requested 33-member axis",
        }),
        computationResult({
          id: "verify-b", name: "terminal_exec", output: "33", requested: count, covered: count,
          digests, memberOutputs: Array.from({ length: count }, () => "1"), algorithm: "index",
          semanticEvidence: "requested 33-member axis",
        }),
      ],
      toolCalls: [
        completeBatchCall("source-a", 32, firstKeys),
        completeBatchCall("source-b", 1, ["member 33"]),
      ],
      hasSourceQuote: () => false,
      taskText: "Report a total count across each of the 33 pages.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );
  });

  it("reports positive mandatory-axis progress only from authenticated complete ordered batches", () => {
    const count = 33;
    const memberKeys = alphabeticMemberKeys(count);
    const memberUrls = memberKeys.map(memberUrl);
    const taskText = `Report a total count across each of the 33 pages: ${memberUrls.join(", ")}.`;
    const firstDigests = Array.from({ length: 32 }, (_, index) => digestFor(index));
    const firstBatch = completeBatchResult("source-a", firstDigests, 32, memberKeys.slice(0, 32));
    const firstCall = completeBatchCall("source-a", 32, memberKeys.slice(0, 32));
    const coverage = (
      toolResults: readonly ToolResult[],
      toolCalls: readonly CandidateResolutionToolCall[],
    ) => candidateResolutionMandatoryAxisCoverage({
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: count,
      }),
      taskText,
      toolResults,
      toolCalls,
    });

    const incomplete = coverage([firstBatch], [firstCall]);
    const empty = coverage([], []);
    expect(empty).toMatchObject({
      expected: count,
      covered: 0,
      exact: false,
      closureStatus: "missing-members",
      minAdditionalBatches: 2,
    });
    expect(empty?.missing).toHaveLength(count);
    expect(incomplete).toMatchObject({
      protocol: "omega-candidate-mandatory-axis-coverage/v1",
      expected: count,
      covered: 32,
      exact: false,
      closureStatus: "missing-members",
      minAdditionalBatches: 1,
    });
    expect(incomplete?.expectedKeys).toHaveLength(count);
    expect(incomplete?.missing).toEqual([incomplete?.expectedKeys[32]]);

    const finalBatch = completeBatchResult("source-b", [digestFor(32)], 1, memberKeys.slice(32));
    const finalCall = completeBatchCall("source-b", 1, memberKeys.slice(32));
    // Settlement order does not replace authenticated call-plan order.
    expect(coverage([finalBatch, firstBatch], [firstCall, finalCall])).toMatchObject({
      expected: count,
      covered: count,
      missing: [],
      exact: true,
      closureStatus: "exact",
      minAdditionalBatches: 0,
    });

    const standalone = result("standalone", "web_fetch", true, {
      ok: true,
      url: memberUrls[32]!,
      title: `${memberKeys[32]!} record`,
      artifact: artifact(digestFor(32)),
    });
    const partial = result("partial", "web_fetch_many", true, {
      ok: false,
      complete: false,
      requested: 1,
      succeeded: 0,
      failed: 1,
      results: [{ ok: false, error: "unavailable" }],
    });
    const partialCall = completeBatchCall("partial", 1, memberKeys.slice(32));
    const overlap = completeBatchResult("overlap", [digestFor(32)], 1, memberKeys.slice(0, 1));
    const overlapCall = completeBatchCall("overlap", 1, memberKeys.slice(32));
    for (const observed of [
      coverage([firstBatch, standalone], [firstCall]),
      coverage([firstBatch, partial], [firstCall, partialCall]),
      // Planned arguments name the missing member, but settled effective identity overlaps member 1.
      coverage([firstBatch, overlap], [firstCall, overlapCall]),
      // A complete result without its authenticated runtime call cannot contribute.
      coverage([firstBatch, finalBatch], [firstCall]),
    ]) {
      expect(observed).toMatchObject({
        expected: count,
        covered: 32,
        exact: false,
        closureStatus: "missing-members",
        minAdditionalBatches: 1,
      });
      expect(observed?.missing).toEqual([observed?.expectedKeys[32]]);
    }

    // A complete overlapping attempt must not poison a later clean proof of the missing member.
    // Settlement order remains irrelevant; the authenticated call plan owns subset order.
    expect(coverage(
      [finalBatch, overlap, firstBatch],
      [firstCall, overlapCall, finalCall],
    )).toMatchObject({
      expected: count,
      covered: count,
      missing: [],
      exact: true,
      closureStatus: "exact",
      minAdditionalBatches: 0,
    });

    const alternateFirstBatch = completeBatchResult(
      "source-a-alternate",
      firstDigests,
      32,
      memberKeys.slice(0, 32),
    );
    const alternateFirstCall = completeBatchCall(
      "source-a-alternate",
      32,
      memberKeys.slice(0, 32),
    );
    // Two distinct whole-batch subsets can prove the same axis, so the host cannot select one
    // authoritative proof even though maximum matching reports every member covered.
    expect(coverage(
      [firstBatch, alternateFirstBatch, finalBatch],
      [firstCall, alternateFirstCall, finalCall],
    )).toMatchObject({
      expected: count,
      covered: count,
      missing: [],
      exact: false,
      closureStatus: "non-authoritative-proof",
      minAdditionalBatches: 0,
    });
  });

  it("derives the same positive coverage state for a task-owned period axis", () => {
    const years = Array.from({ length: 10 }, (_, index) => String(2001 + index));
    const taskText = "Which records qualify for every year from 2001 through 2010?";
    const first = completeBatchResult(
      "period-a",
      years.slice(0, 9).map((_year, index) => digestFor(index)),
      9,
      years.slice(0, 9),
    );
    const state = candidateResolutionMandatoryAxisCoverage({
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 10 }),
      taskText,
      toolResults: [first],
      toolCalls: [completeBatchCall("period-a", 9, years.slice(0, 9))],
    });

    expect(state).toMatchObject({
      expected: 10,
      expectedKeys: years,
      covered: 9,
      missing: ["2010"],
      exact: false,
      closureStatus: "missing-members",
      minAdditionalBatches: 1,
    });
  });

  it("does not mark a maximally covered but ambiguous mandatory axis exact", () => {
    const taskText = "For each year from 2023 to 2024, report the matching record count.";
    const batch = completeBatchResult("ambiguous", [digestFor(0), digestFor(1)], 2);
    const body = batch.content as JsonObject;
    const items = body["results"] as JsonObject[];
    const ambiguous = result("ambiguous", "web_fetch_many", true, {
      ...body,
      results: items.map((item, index) => ({
        ...item,
        url: `https://records.example/report-${index + 1}`,
        title: "Reports for 2023 and 2024",
      })),
    });
    const coverage = candidateResolutionMandatoryAxisCoverage({
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      taskText,
      toolResults: [ambiguous],
      toolCalls: [completeBatchCall("ambiguous", 2)],
    });

    expect(coverage).toMatchObject({
      expected: 2,
      covered: 2,
      missing: [],
      exact: false,
      closureStatus: "non-authoritative-proof",
      minAdditionalBatches: 0,
    });
  });

  it("does not let URL fragments manufacture non-overlapping collection members", () => {
    const fragmentBatch = (id: string, fragment: string): ToolResult => {
      const batch = completeBatchResult(id, [DIGEST], 1, [id]);
      const body = batch.content as JsonObject;
      const items = body["results"] as JsonObject[];
      return result(id, "web_fetch_many", true, {
        ...body,
        results: [{ ...items[0], url: `https://records.example/shared/page#${fragment}` }],
      });
    };
    const support = {
      ...collectionSupport("2", 2, [DIGEST]),
      resultIds: ["source-a", "source-b", "verify-a", "verify-b"],
      supersessions: [],
    };
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "2",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: 2,
        },
        support,
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: [
        fragmentBatch("source-a", "one"),
        fragmentBatch("source-b", "two"),
        computationResult({
          id: "verify-a", output: "2", requested: 2, covered: 2, digests: [DIGEST],
          memberOutputs: ["1", "1"], algorithm: "scan", semanticEvidence: "requested 2-member axis",
        }),
        computationResult({
          id: "verify-b", name: "terminal_exec", output: "2", requested: 2, covered: 2,
          digests: [DIGEST], memberOutputs: ["1", "1"], algorithm: "index",
          semanticEvidence: "requested 2-member axis",
        }),
      ],
      toolCalls: [completeBatchCall("source-a", 1), completeBatchCall("source-b", 1)],
      hasSourceQuote: () => false,
      taskText: "Report a total count across each of the 2 pages.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );
  });

  it("keeps case-sensitive HTTP path and query bytes as distinct collection identities", () => {
    const urls = [
      "https://Records.Example/Case?Key=Value",
      "https://records.example/case?key=value",
    ] as const;
    const toolsWithCaseDistinctMembers = collectionTools("2", 2, "2", undefined, ["1", "1"])
      .map((entry) => {
        if (entry.id !== "source-batch") return entry;
        const body = entry.content as JsonObject;
        const items = body["results"] as JsonObject[];
        return result(entry.id, entry.name, entry.ok, {
          ...body,
          results: items.map((item, index) => ({ ...item, url: urls[index]! })),
        });
      });
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "2",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: 2,
        },
        support: collectionSupport("2", 2),
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: toolsWithCaseDistinctMembers,
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText: `Report a total count across each of these pages: ${urls.join(" and ")}.`,
    });

    expect(validation.reasons).toEqual([]);
    expect(validation.accepted).toBe(true);
    expect(validation.receipt.support?.collectionManifest?.entries).toHaveLength(2);
  });

  it("rejects a computation that ran before the final union batch even when CAS content repeats", () => {
    const memberKeys = ["member 1", "member 2"];
    const support = {
      ...collectionSupport("2", 2, [DIGEST]),
      resultIds: ["source-a", "source-b", "verify-a", "verify-b"],
      supersessions: [],
    };
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "2",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: 2,
        },
        support,
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: [
        completeBatchResult("source-a", [DIGEST], 1, memberKeys.slice(0, 1)),
        computationResult({
          id: "verify-a", output: "2", requested: 2, covered: 2, digests: [DIGEST],
          memberOutputs: ["1", "1"], algorithm: "scan", semanticEvidence: "requested 2-member axis",
        }),
        completeBatchResult("source-b", [DIGEST], 1, memberKeys.slice(1)),
        computationResult({
          id: "verify-b", name: "terminal_exec", output: "2", requested: 2, covered: 2,
          digests: [DIGEST], memberOutputs: ["1", "1"], algorithm: "index",
          semanticEvidence: "requested 2-member axis",
        }),
      ],
      toolCalls: [
        completeBatchCall("source-a", 1, memberKeys.slice(0, 1)),
        completeBatchCall("source-b", 1, memberKeys.slice(1)),
      ],
      hasSourceQuote: () => false,
      taskText: `Report a total count across the pages ${memberKeys.map(memberUrl).join(" and ")}.`,
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection computation did not run after every acquisition in the union manifest",
    );
  });

  it("rejects collection batches without an exact host call binding", () => {
    for (const toolCalls of [
      [] as CandidateResolutionToolCall[],
      [{ ...completeBatchCall("source-batch", 2), name: "web_fetch" }],
    ]) {
      const validation = validateCandidateResolution({
        output: supportedOutput(),
        contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
        toolResults: collectionTools(),
        toolCalls,
        hasSourceQuote: () => false,
        taskText: "Count matches for each of the 2 items.",
      });
      expect(validation.accepted).toBe(false);
      expect(validation.reasons).toContain(
        "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
      );
    }
  });

  it("rejects a synthetic oversized batch instead of bypassing the runtime bound", () => {
    const count = 33;
    const candidate = "33";
    const digests = Array.from({ length: count }, (_, index) => digestFor(index));
    const memberKeys = Array.from({ length: count }, (_, index) => `member ${index + 1}`);
    const memberOutputs = Array.from({ length: count }, () => "1");
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate,
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: count,
        },
        support: collectionSupport(candidate, count, digests),
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: count,
      }),
      toolResults: collectionTools(candidate, count, candidate, memberKeys, memberOutputs),
      toolCalls: [completeBatchCall("source-batch", count, memberKeys)],
      hasSourceQuote: () => false,
      taskText: "Report a total count across each of the 33 pages.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );
  });

  it("fails closed when the task does not ground aggregate versus per-member output", () => {
    const validation = validateCandidateResolution({
      output: supportedOutput({
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          coherentRatioGranularity: false,
          expectedCollectionArity: 2,
        },
      }),
      contract: {
        required: true,
        sourceRepresentation: false,
        completePeriodPanel: false,
        coherentRatioGranularity: false,
        collectionCardinality: true,
        expectedCollectionArity: 2,
      },
      toolResults: collectionTools(),
      hasSourceQuote: () => false,
      taskText: "How many matching records concern each item?",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("collection output mode is not unambiguously task-grounded");
  });

  it("rejects a complete-sized batch whose identities do not match the host-derived axis", () => {
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "17",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: 31,
        },
        support: collectionSupport("17", 31),
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 31,
      }),
      toolResults: collectionTools("17", 31),
      toolCalls: [completeBatchCall("source-batch", 31)],
      hasSourceQuote: () => false,
      taskText: "How many matching records appear on pages for each day of August?",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );
  });

  it("rejects computations that read only a subset of a complete acquired axis", () => {
    const digests = [digestFor(0), digestFor(1)];
    const support = collectionSupport("1,0", 2, [digests[0]!]);
    delete support["supersessions"];
    const validation = validateCandidateResolution({
      output: supportedOutput({ support }),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        completeBatchResult("source-batch", digests),
        computationResult({
          id: "verify-a",
          output: "1,0",
          requested: 2,
          covered: 2,
          digests: [digests[0]!],
          algorithm: "scan",
        }),
        computationResult({
          id: "verify-b",
          name: "terminal_exec",
          output: "1,0",
          requested: 2,
          covered: 2,
          digests: [digests[0]!],
          algorithm: "index",
        }),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText: "How many matching records are there for each item?",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection computation artifacts do not exactly match the acquired union manifest",
    );
  });

  it("rejects a scalar or an empty slot when the host derived a wider per-member axis", () => {
    const scalar = validateCandidateResolution({
      output: supportedOutput({
        candidate: "31",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "per-member",
          coherentRatioGranularity: false,
          expectedCollectionArity: 31,
        },
        support: collectionSupport("31", 31),
      }),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 31 }),
      toolResults: collectionTools("31", 31, "31", augustMemberKeys(31)),
      hasSourceQuote: () => false,
      taskText: "How many matches appear for each day of August?",
    });
    expect(scalar.accepted).toBe(false);
    expect(scalar.reasons).toContain("terminal per-member collection cardinality differs from the receipt");

    const emptySlot = validateCandidateResolution({
      output: supportedOutput({
        candidate: "1,,0",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "per-member",
          coherentRatioGranularity: false,
          expectedCollectionArity: 3,
        },
        support: collectionSupport("1,,0", 3),
      }),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 3 }),
      toolResults: collectionTools("1,,0", 3),
      hasSourceQuote: () => false,
      taskText: "How many matches appear for each of the 3 pages?",
    });
    expect(emptySlot.accepted).toBe(false);
    expect(emptySlot.reasons).toContain("terminal per-member collection cardinality differs from the receipt");
  });

  it("requires exact output from two executed computations, not envelope assertions", () => {
    const noOutput = collectionSupport();
    delete noOutput["output"];
    const omitted = validateCandidateResolution({
      output: supportedOutput({ support: noOutput }),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: tools,
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(omitted.accepted).toBe(false);
    expect(omitted.reasons).toContain("support output does not exactly match the selected candidate");

    const disagreement = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: collectionTools("1,0", 2, "0,1"),
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(disagreement.accepted).toBe(false);
    expect(disagreement.reasons).toContain("collection count lacks two host-distinct successful computation receipts");
  });

  it("rejects a data-derived program that compares its output with the terminal candidate", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const candidateAware = (entry: ToolResult): ToolResult => {
      if (entry.id !== "verify-a" && entry.id !== "verify-b") return entry;
      const body = entry.content as JsonObject;
      const evidence = body["evidence"] as unknown as { readonly commandLine: readonly string[] };
      return result(entry.id, entry.name, true, {
        ...body,
        evidence: {
          commandLine: evidence.commandLine.map((part, index) => (
            index === evidence.commandLine.length - 1
              ? `${part} const expectedCandidate = "1,0"; if (derivedOutput !== expectedCandidate) throw new Error("mismatch");`
              : part
          )),
        },
      });
    };
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: tools.map(candidateAware),
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "computation result verify-a has no host-proven data-dependent input",
    );
  });

  it("rejects a precommitted receipt output while preserving a dynamically derived receipt", () => {
    const candidate = "Alpha";
    const source = result("source", "web_fetch", true, {
      ok: true,
      url: "https://records.example/value",
      artifact: artifact(),
    });
    const base = computationResult({
      id: "compute",
      output: candidate,
      requested: 1,
      covered: 1,
      digests: [DIGEST],
      memberOutputs: [candidate],
    });
    const baseBody = base.content as JsonObject;
    const evidence = baseBody["evidence"] as unknown as { readonly commandLine: readonly string[] };
    const withReceiptCommand = (receiptExpression: string): ToolResult => result(base.id, base.name, true, {
      ...baseBody,
      evidence: {
        commandLine: evidence.commandLine.map((part, index) => (
          index === evidence.commandLine.length - 1 ? `${part} ${receiptExpression}` : part
        )),
      },
    });
    const support = {
      kind: "deterministic-computation",
      resultIds: ["source", "compute"],
      artifactDigests: [DIGEST],
      operation: "derive the recorded value",
      output: candidate,
    };
    const validate = (compute: ToolResult) => validateCandidateResolution({
      output: supportedOutput({ candidate, contract: plainSocietyContract, support }),
      contract: contract(),
      toolResults: [source, compute],
      hasSourceQuote: () => false,
      taskText: "Report the recorded value.",
    });

    const precommitted = validate(withReceiptCommand(
      `console.log('${CANDIDATE_COMPUTATION_RECEIPT_MARKER} {"protocol":"omega-candidate-computation/v1","output":"${candidate}"}');`,
    ));
    expect(precommitted.accepted).toBe(false);
    expect(precommitted.reasons).toContain(
      "computation result compute has no host-proven data-dependent input",
    );

    const boundPrecommit = validate(withReceiptCommand(
      `const receiptCandidate = "${candidate}"; console.log('${CANDIDATE_COMPUTATION_RECEIPT_MARKER} ' + JSON.stringify({ protocol: "omega-candidate-computation/v1", output: receiptCandidate }));`,
    ));
    expect(boundPrecommit.accepted).toBe(false);
    expect(boundPrecommit.reasons).toContain(
      "computation result compute has no host-proven data-dependent input",
    );

    const splitSentinelPrecommit = validate(withReceiptCommand(
      `const receiptMarker = "OMEGA_CANDIDATE_" + "COMPUTATION:"; const receiptProtocol = "omega-candidate-" + "computation/v1"; console.log(receiptMarker + " " + JSON.stringify({ protocol: receiptProtocol, output: "${candidate}" }));`,
    ));
    expect(splitSentinelPrecommit.accepted).toBe(false);
    expect(splitSentinelPrecommit.reasons).toContain(
      "computation result compute has no host-proven data-dependent input",
    );

    const dynamic = validate(withReceiptCommand(
      `console.log('${CANDIDATE_COMPUTATION_RECEIPT_MARKER} ' + JSON.stringify({ protocol: "omega-candidate-computation/v1", output: derivedOutput }));`,
    ));
    expect(dynamic.reasons).toEqual([]);
    expect(dynamic.accepted).toBe(true);
  });

  it("rejects an echo-only command that never reads its claimed artifacts", () => {
    const digests = [digestFor(0), digestFor(1)];
    const unread = collectionTools().map((entry) => entry.id === "verify-a"
      ? result("verify-a", "shell", true, {
          exitCode: 0,
          timedOut: false,
          stdout: computation({ output: "1,0", requested: 2, covered: 2, digests }),
          evidence: {
            commandLine: [
              "bash",
              "-lc",
              `printf 'receipt only' ${digests.map(artifactPath).join(" ")}`,
            ],
          },
        })
      : entry);
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: unread,
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("computation result verify-a did not read its claimed typed source artifacts");
  });

  it("rejects duplicate claimed artifact inputs instead of collapsing their multiplicity", () => {
    const source = result("duplicate-claim-source", "web_fetch", true, {
      ok: true,
      url: "https://records.example/source",
      text: "The source contains the records used by the computation.",
      artifact: artifact(),
    });
    const compute = computationResult({
      id: "duplicate-claim-compute",
      output: "1,0",
      requested: 2,
      covered: 2,
      digests: [DIGEST, DIGEST],
      memberOutputs: ["1", "0"],
    });
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "1,0",
        contract: plainSocietyContract,
        support: {
          kind: "deterministic-computation",
          resultIds: [source.id, compute.id],
          artifactDigests: [DIGEST],
          operation: "derive both recorded values",
          output: "1,0",
        },
      }),
      contract: contract(),
      toolResults: [source, compute],
      hasSourceQuote: () => false,
      taskText: "Report both recorded values.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "computation result duplicate-claim-compute did not read its claimed typed source artifacts",
    );
  });

  it("rejects computation output without an explicit successful exit code", () => {
    const command = `const { readFileSync } = require("node:fs"); JSON.parse(readFileSync(${JSON.stringify(artifactPath(DIGEST))}, "utf8"));`;
    const output = supportedOutput({
      candidate: "Alpha",
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: false,
        coherentRatioGranularity: false,
      },
      support: {
        kind: "deterministic-computation",
        resultIds: ["source", "compute"],
        artifactDigests: [DIGEST],
        operation: "select supported records",
        output: "Alpha",
      },
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract(),
      toolResults: [
        result("source", "web_fetch", true, {
          ok: true,
          url: "https://records.example/source",
          title: "Synthetic source",
          artifact: artifact(),
        }),
        result("compute", "shell", true, {
          timedOut: false,
          stdout: computation({ output: "Alpha", digests: [DIGEST] }),
          evidence: { commandLine: ["node", "-e", command] },
        }),
      ],
      hasSourceQuote: () => false,
      taskText: "Report the supported value.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("deterministic support has no typed executed computation receipt for the candidate");
  });

  it("rejects a complete 20-member acquisition for a larger host-derived axis", () => {
    const candidate = Array.from({ length: 31 }, (_, index) => String(index % 2)).join(",");
    const digests = Array.from({ length: 20 }, (_, index) => digestFor(index));
    const support = collectionSupport(candidate, 31, digests);
    delete support["supersessions"];
    const output = supportedOutput({
      candidate,
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: true,
        collectionOutputMode: "per-member",
        coherentRatioGranularity: false,
        expectedCollectionArity: 31,
      },
      support,
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 31 }),
      toolResults: [
        completeBatchResult("source-batch", digests, 20),
        computationResult({
          id: "verify-a",
          output: candidate,
          requested: 31,
          covered: 31,
          digests,
          algorithm: "scan",
          semanticEvidence: "requested 31-member axis",
        }),
        computationResult({
          id: "verify-b",
          name: "terminal_exec",
          output: candidate,
          requested: 31,
          covered: 31,
          digests,
          algorithm: "index",
          semanticEvidence: "requested 31-member axis",
        }),
      ],
      toolCalls: [completeBatchCall("source-batch", 20)],
      hasSourceQuote: () => false,
      taskText: "For each of the 31 items, report the matching record count.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection count lacks an exact runtime-authenticated acquisition union of the requested axis",
    );
  });

  it("rejects two result ids backed by an identical executable command hash", () => {
    const duplicatedCommand = collectionTools();
    const verifyA = duplicatedCommand.find((entry) => entry.id === "verify-a");
    expect(verifyA).toBeDefined();
    const toolsWithOneProgram = duplicatedCommand.map((entry) => entry.id === "verify-b"
      ? result("verify-b", "terminal_exec", true, verifyA!.content)
      : entry);
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: toolsWithOneProgram,
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("collection count lacks two host-distinct successful computation receipts");
  });

  it("rejects cosmetic command variants as one executable identity", () => {
    const duplicatedCommand = collectionTools();
    const verifyA = duplicatedCommand.find((entry) => entry.id === "verify-a");
    const content = verifyA?.content as Record<string, unknown> | undefined;
    const evidence = content?.["evidence"] as { readonly commandLine?: readonly string[] } | undefined;
    expect(evidence?.commandLine).toBeDefined();
    const cosmeticContent = {
      ...content,
      evidence: {
        commandLine: evidence!.commandLine!.map((entry, index) => (
          index === evidence!.commandLine!.length - 1 ? `/* cosmetic variant */  ${entry}\n` : entry
        )),
      },
    };
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: duplicatedCommand.map((entry) => entry.id === "verify-b"
        ? result("verify-b", "terminal_exec", true, cosmeticContent)
        : entry),
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("collection count lacks two host-distinct successful computation receipts");
  });

  it("rejects artifact reads hidden in dead branches despite distinct salt literals", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const deadRead = (id: string, name: "shell" | "terminal_exec", salt: number): ToolResult => {
      const base = computationResult({ id, name, algorithm: "scan", semanticEvidence: taskText });
      const body = base.content as JsonObject;
      return result(id, name, true, {
        ...body,
        evidence: {
          commandLine: [
            "node",
            "-e",
            [
              'const { readFileSync } = require("node:fs");',
              ...[digestFor(0), digestFor(1)].map((digest) => (
                `if (false) JSON.parse(readFileSync(${JSON.stringify(artifactPath(digest))}, "utf8"));`
              )),
              `const taskSemantics = ${JSON.stringify(taskText)};`,
              `const salt = ${salt}; void taskSemantics; void salt;`,
              'const derivedOutput = "1,0"; console.log(derivedOutput);',
            ].join(" "),
          ],
        },
      });
    };
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        collectionTools()[0]!,
        collectionTools()[1]!,
        deadRead("verify-a", "shell", 1),
        deadRead("verify-b", "terminal_exec", 2),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(validation.accepted).toBe(false);
  });

  it("rejects short-circuited artifact reads that never execute", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const shortCircuited = (id: string, name: "shell" | "terminal_exec"): ToolResult => {
      const base = computationResult({ id, name, algorithm: "scan", semanticEvidence: taskText });
      const body = base.content as JsonObject;
      return result(id, name, true, {
        ...body,
        evidence: {
          commandLine: [
            "node",
            "-e",
            [
              'const { readFileSync } = require("node:fs");',
              ...[digestFor(0), digestFor(1)].map((digest, index) => (
                `const ignored${index} = false && JSON.parse(readFileSync(${JSON.stringify(artifactPath(digest))}, "utf8"));`
              )),
              'const derivedOutput = "1,0"; console.log(derivedOutput);',
            ].join(" "),
          ],
        },
      });
    };
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        collectionTools()[0]!,
        collectionTools()[1]!,
        shortCircuited("verify-a", "shell"),
        shortCircuited("verify-b", "terminal_exec"),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "computation result verify-a did not read its claimed typed source artifacts",
    );
  });

  it("rejects data mentioned only in a discarded comma expression", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const discarded = (
      id: string,
      name: "shell" | "terminal_exec",
      transform: "map" | "filter",
    ): ToolResult => {
      const base = computationResult({ id, name, algorithm: "scan", semanticEvidence: taskText });
      const body = base.content as JsonObject;
      const reads = [digestFor(0), digestFor(1)].map((digest, index) => (
        `const source${index} = JSON.parse(readFileSync(${JSON.stringify(artifactPath(digest))}, "utf8"));`
      ));
      return result(id, name, true, {
        ...body,
        evidence: {
          commandLine: [
            "node",
            "-e",
            [
              'const { readFileSync } = require("node:fs");',
              ...reads,
              "const sources = [source0, source1];",
              transform === "map"
                ? "const transformed = sources.map((value) => value);"
                : "const transformed = sources.filter(() => true);",
              'const derivedOutput = (transformed, "1,0"); console.log(derivedOutput);',
            ].join(" "),
          ],
        },
      });
    };
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        collectionTools()[0]!,
        collectionTools()[1]!,
        discarded("verify-a", "shell", "map"),
        discarded("verify-b", "terminal_exec", "filter"),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "computation result verify-a has no host-proven data-dependent input",
    );
  });

  it("rejects constant collection callbacks and same-expression discarded artifact reads", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const digests = [digestFor(0), digestFor(1)];
    const supportFor = (output: string, resultIds: readonly string[]) => ({
      kind: "deterministic-computation",
      resultIds: ["source-batch", ...resultIds],
      artifactDigests: digests,
      operation: "derive one output from each typed source artifact",
      output,
      predicate: "record matches the requested reference predicate",
      requestedMemberCount: 2,
      coveredMemberCount: 2,
      memberOutputs: output.split(","),
      independentCrossCheck: true,
    });
    const program = (options: {
      readonly id: string;
      readonly name: "shell" | "terminal_exec";
      readonly output: string;
      readonly expression: string;
      readonly memberOutputs: readonly string[];
    }): ToolResult => {
      const base = computationResult({
        id: options.id,
        name: options.name,
        output: options.output,
        requested: 2,
        covered: 2,
        digests,
        memberOutputs: options.memberOutputs,
        semanticEvidence: taskText,
      });
      return result(options.id, options.name, true, {
        ...(base.content as JsonObject),
        evidence: {
          commandLine: [
            "node",
            "-e",
            [
              'const { readFileSync } = require("node:fs");',
              `const derivedOutput = String(${options.expression});`,
              "console.log(derivedOutput);",
            ].join(" "),
          ],
        },
      });
    };
    const validate = (
      output: string,
      mode: "aggregate" | "per-member",
      computations: readonly ToolResult[],
    ) => validateCandidateResolution({
      output: supportedOutput({
        candidate: output,
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: mode,
          coherentRatioGranularity: false,
          expectedCollectionArity: 2,
        },
        support: supportFor(output, computations.map(({ id }) => id)),
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: mode,
        expectedCollectionArity: 2,
      }),
      toolResults: [completeBatchResult("source-batch", digests), ...computations],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });
    const reads = `[${digests.map((digest) => (
      `JSON.parse(readFileSync(${JSON.stringify(artifactPath(digest))}, "utf8"))`
    )).join(",")}]`;

    const constantCallbacks = validate("0,0", "per-member", [
      program({
        id: "constant-map",
        name: "shell",
        output: "0,0",
        expression: `${reads}.map(() => "0").join(",")`,
        memberOutputs: ["0", "0"],
      }),
      program({
        id: "constant-filter-map",
        name: "terminal_exec",
        output: "0,0",
        expression: `${reads}.filter(() => true).map(() => "0").join(",")`,
        memberOutputs: ["0", "0"],
      }),
    ]);
    expect(constantCallbacks.accepted).toBe(false);
    expect(constantCallbacks.reasons).toContain(
      "computation result constant-map has no host-proven data-dependent input",
    );
    expect(constantCallbacks.reasons).toContain(
      "computation result constant-filter-map has no host-proven data-dependent input",
    );

    const discardedReads = validate("3", "aggregate", [
      program({
        id: "same-expression-map",
        name: "shell",
        output: "3",
        expression: `(${reads}.map((value) => value), 1 + 2)`,
        memberOutputs: ["1", "2"],
      }),
      program({
        id: "same-expression-filter",
        name: "terminal_exec",
        output: "3",
        expression: `(${reads}.filter((value) => value), 1 + 2)`,
        memberOutputs: ["1", "2"],
      }),
    ]);
    expect(discardedReads.accepted).toBe(false);
    expect(discardedReads.reasons).toContain(
      "computation result same-expression-map did not read its claimed typed source artifacts",
    );
    expect(discardedReads.reasons).toContain(
      "computation result same-expression-filter did not read its claimed typed source artifacts",
    );
  });

  it("rejects artifact influence annihilated by zero despite distinct programs and split receipt sentinels", () => {
    const taskText = `Across the pages ${memberUrl("alpha")} and ${memberUrl("beta")}, report the total matching record count.`;
    const digests = [digestFor(0), digestFor(1)];
    const ignoredArtifacts = (
      id: string,
      name: "shell" | "terminal_exec",
      transform: "map" | "filter",
      zeroExpression: string,
      constantExpression: string,
      options: {
        readonly zeroBinding?: string;
        readonly zeroOnLeft?: boolean;
        readonly derivedExpression?: string;
        readonly output?: string;
        readonly memberOutputs?: readonly string[];
      } = {},
    ): ToolResult => {
      const output = options.output ?? "3";
      const base = computationResult({
        id,
        name,
        output,
        requested: 2,
        covered: 2,
        digests,
        memberOutputs: options.memberOutputs ?? ["1", "2"],
        algorithm: transform === "map" ? "scan" : "index",
        semanticEvidence: taskText,
      });
      const body = base.content as JsonObject;
      const reads = digests.map((digest, index) => (
        `const source${index} = JSON.parse(readFileSync(${JSON.stringify(artifactPath(digest))}, "utf8"));`
      ));
      const command = [
        'const { readFileSync } = require("node:fs");',
        ...reads,
        "const sourceRecords = [source0, source1];",
        transform === "map"
          ? "const touched = sourceRecords.map((record) => record.memberOutput);"
          : "const touched = sourceRecords.filter((record) => record.memberOutput !== undefined);",
        options.zeroBinding,
        `const derivedOutput = String(${options.derivedExpression ?? `${options.zeroOnLeft === true
          ? `(${zeroExpression}) * touched.length`
          : `touched.length * (${zeroExpression})`} + (${constantExpression})`});`,
        'const receiptMarker = "OMEGA_CANDIDATE_" + "COMPUTATION:";',
        'const receiptProtocol = "omega-candidate-" + "computation/v1";',
        "console.log(derivedOutput);",
        "console.log(receiptMarker + \" \" + JSON.stringify({ protocol: receiptProtocol, output: derivedOutput }));",
      ].filter((entry): entry is string => entry !== undefined).join(" ");
      expect(command).not.toContain(CANDIDATE_COMPUTATION_RECEIPT_MARKER);
      expect(command).not.toContain("omega-candidate-computation/v1");
      return result(id, name, true, {
        ...body,
        evidence: { commandLine: ["node", "-e", command] },
      });
    };
    const support = {
      kind: "deterministic-computation",
      resultIds: ["source-batch", "verify-a", "verify-b"],
      artifactDigests: digests,
      operation: "sum the matching member counts",
      output: "3",
      predicate: "record matches the requested reference predicate",
      requestedMemberCount: 2,
      coveredMemberCount: 2,
      matchedExamples: ["member one: one match", "member two: two matches"],
      excludedExamples: [],
      independentCrossCheck: true,
    };
    const programs: readonly [ToolResult, ToolResult][] = [
      [
        ignoredArtifacts("verify-a", "shell", "map", "0", "1 + 2"),
        ignoredArtifacts("verify-b", "terminal_exec", "filter", "4 - 4", "6 / 2"),
      ],
      [
        ignoredArtifacts("verify-a", "shell", "map", "(4 - 4)", "1 + 2"),
        ignoredArtifacts(
          "verify-b",
          "terminal_exec",
          "filter",
          "(6 - 6)",
          "6 / 2",
          { zeroOnLeft: true },
        ),
      ],
      [
        ignoredArtifacts(
          "verify-a",
          "shell",
          "map",
          "zero",
          "1 + 2",
          { zeroBinding: "const zero = 4 - 4;" },
        ),
        ignoredArtifacts(
          "verify-b",
          "terminal_exec",
          "filter",
          "zero",
          "6 / 2",
          { zeroBinding: "const zero = 6 - 6;", zeroOnLeft: true },
        ),
      ],
    ];

    for (const computations of programs) {
      const validation = validateCandidateResolution({
        output: supportedOutput({
          candidate: "3",
          contract: {
            sourceRepresentation: false,
            completePeriodPanel: false,
            collectionCardinality: true,
            collectionOutputMode: "aggregate",
            coherentRatioGranularity: false,
            expectedCollectionArity: 2,
          },
          support,
        }),
        contract: contract({
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          expectedCollectionArity: 2,
        }),
        toolResults: [completeBatchResult("source-batch", digests), ...computations],
        toolCalls: [completeBatchCall("source-batch", 2)],
        hasSourceQuote: () => false,
        taskText,
      });

      expect(validation.accepted).toBe(false);
      expect(validation.reasons).toContain(
        "computation result verify-a has no host-proven data-dependent input",
      );
      expect(validation.reasons).toContain(
        "computation result verify-b has no host-proven data-dependent input",
      );
      expect(validation.reasons).toContain(
        "collection count lacks two host-distinct successful computation receipts",
      );
    }

    const exponentSupport = { ...support, output: "2" };
    const zeroExponentProgramPairs: readonly (readonly [ToolResult, ToolResult])[] = [
      [
        ignoredArtifacts(
          "verify-a",
          "shell",
          "map",
          "0",
          "0",
          { derivedExpression: "touched.length ** 0 + 1", output: "2", memberOutputs: ["1", "1"] },
        ),
        ignoredArtifacts(
          "verify-b",
          "terminal_exec",
          "filter",
          "0",
          "0",
          {
            derivedExpression: "1 + touched.length ** (3 - 3)",
            output: "2",
            memberOutputs: ["1", "1"],
          },
        ),
      ],
      [
        ignoredArtifacts(
          "verify-a",
          "shell",
          "map",
          "0",
          "0",
          {
            zeroBinding: "const exponentZero = 4 - 4;",
            derivedExpression: "touched.length ** exponentZero + 1",
            output: "2",
            memberOutputs: ["1", "1"],
          },
        ),
        ignoredArtifacts(
          "verify-b",
          "terminal_exec",
          "filter",
          "0",
          "0",
          {
            zeroBinding: "const exponentZero = 6 - 6;",
            derivedExpression: "1 + touched.length ** (exponentZero)",
            output: "2",
            memberOutputs: ["1", "1"],
          },
        ),
      ],
    ];
    for (const zeroExponentPrograms of zeroExponentProgramPairs) {
      const zeroExponentValidation = validateCandidateResolution({
        output: supportedOutput({
          candidate: "2",
          contract: {
            sourceRepresentation: false,
            completePeriodPanel: false,
            collectionCardinality: true,
            collectionOutputMode: "aggregate",
            coherentRatioGranularity: false,
            expectedCollectionArity: 2,
          },
          support: exponentSupport,
        }),
        contract: contract({
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          expectedCollectionArity: 2,
        }),
        toolResults: [completeBatchResult("source-batch", digests), ...zeroExponentPrograms],
        toolCalls: [completeBatchCall("source-batch", 2)],
        hasSourceQuote: () => false,
        taskText,
      });
      expect(zeroExponentValidation.accepted).toBe(false);
      expect(zeroExponentValidation.reasons).toContain(
        "computation result verify-a has no host-proven data-dependent input",
      );
      expect(zeroExponentValidation.reasons).toContain(
        "computation result verify-b has no host-proven data-dependent input",
      );
    }

    const nonzeroExponentPrograms = [
      ignoredArtifacts(
        "verify-a",
        "shell",
        "map",
        "0",
        "0",
        { derivedExpression: "touched.length ** 1 + 1" },
      ),
      ignoredArtifacts(
        "verify-b",
        "terminal_exec",
        "filter",
        "0",
        "0",
        { derivedExpression: "1 + touched.length ** (2 - 1)" },
      ),
    ];
    const nonzeroExponentValidation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "3",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: false,
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          coherentRatioGranularity: false,
          expectedCollectionArity: 2,
        },
        support: {
          ...support,
          matchedExamples: ["member one: one matched record"],
          excludedExamples: ["member two: unrelated record excluded"],
        },
      }),
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      toolResults: [
        completeBatchResult("source-batch", digests, 2, ["alpha", "beta"]),
        ...nonzeroExponentPrograms,
      ],
      toolCalls: [completeBatchCall("source-batch", 2, ["alpha", "beta"])],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(nonzeroExponentValidation.reasons).toEqual([]);
    expect(nonzeroExponentValidation.accepted).toBe(true);

    const cancellationExpressions = [
      "x % 1",
      "x % (2 - 1)",
      "0 / x",
      "x - x",
      "x & 0",
      "x ^ x",
      "false ? x : 0",
      "x && 0",
      "(() => 0)(x)",
      "(x, 0)",
      "[0, 0][x % 2]",
      "String(x).slice(0, 0).length",
      "x % x",
      "x / x - 1",
      "x * (x - x)",
      "Math.min(x, 0)",
    ];
    for (const expression of cancellationExpressions) {
      const computations = [
        ignoredArtifacts(
          "verify-a", "shell", "map", "0", "0",
          {
            zeroBinding: "const x = touched.length;",
            derivedExpression: `(${expression}) + 3`,
          },
        ),
        ignoredArtifacts(
          "verify-b", "terminal_exec", "filter", "0", "0",
          {
            zeroBinding: "const x = touched.length;",
            derivedExpression: `(${expression}) + 3`,
          },
        ),
      ];
      const validation = validateCandidateResolution({
        output: supportedOutput({
          candidate: "3",
          contract: {
            sourceRepresentation: false,
            completePeriodPanel: false,
            collectionCardinality: true,
            collectionOutputMode: "aggregate",
            coherentRatioGranularity: false,
            expectedCollectionArity: 2,
          },
          support,
        }),
        contract: contract({
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          expectedCollectionArity: 2,
        }),
        toolResults: [completeBatchResult("source-batch", digests), ...computations],
        toolCalls: [completeBatchCall("source-batch", 2)],
        hasSourceQuote: () => false,
        taskText,
      });
      expect(validation.accepted, expression).toBe(false);
      expect(validation.reasons, expression).toContain(
        "computation result verify-a has no host-proven data-dependent input",
      );
      expect(validation.reasons, expression).toContain(
        "computation result verify-b has no host-proven data-dependent input",
      );
    }

    const influentialExpressions = [
      "x + 1",
      "x % 2 + (1 + 2)",
      "x / 2 + 2",
      "[0, 1][x % 2] + (1 + 2)",
      "(x === 0 ? 0 : 1) + 2",
      "((value) => value)(x) + 1",
      "(0, x) + 1",
      "Math.min(x, 1) + 2",
    ];
    const positiveSupport = {
      ...support,
      matchedExamples: ["member one: one matched record"],
      excludedExamples: ["member two: unrelated record excluded"],
    };
    for (const expression of influentialExpressions) {
      const computations = [
        ignoredArtifacts(
          "verify-a", "shell", "map", "0", "0",
          { zeroBinding: "const x = touched.length;", derivedExpression: expression },
        ),
        ignoredArtifacts(
          "verify-b", "terminal_exec", "filter", "0", "0",
          { zeroBinding: "const x = touched.length;", derivedExpression: expression },
        ),
      ];
      const validation = validateCandidateResolution({
        output: supportedOutput({
          candidate: "3",
          contract: {
            sourceRepresentation: false,
            completePeriodPanel: false,
            collectionCardinality: true,
            collectionOutputMode: "aggregate",
            coherentRatioGranularity: false,
            expectedCollectionArity: 2,
          },
          support: positiveSupport,
        }),
        contract: contract({
          collectionCardinality: true,
          collectionOutputMode: "aggregate",
          expectedCollectionArity: 2,
        }),
        toolResults: [
          completeBatchResult("source-batch", digests, 2, ["alpha", "beta"]),
          ...computations,
        ],
        toolCalls: [completeBatchCall("source-batch", 2, ["alpha", "beta"])],
        hasSourceQuote: () => false,
        taskText,
      });
      expect(validation.reasons, expression).toEqual([]);
      expect(validation.accepted, expression).toBe(true);
    }
  });

  it("rejects shadowed readers plus encoded answers while preserving direct artifact folds", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const legitimate = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: collectionTools(),
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(legitimate.reasons).toEqual([]);
    expect(legitimate.accepted).toBe(true);

    const spoofed = (
      id: string,
      name: "shell" | "terminal_exec",
      reader: "readFileSync" | "open",
      transform: "map" | "filter",
    ): ToolResult => {
      const base = computationResult({ id, name, algorithm: "scan", semanticEvidence: taskText });
      const body = base.content as JsonObject;
      const fakeReader = reader === "readFileSync"
        ? `const ${reader} = () => JSON.stringify({ memberOutput: "0" });`
        : `const ${reader} = () => ({ memberOutput: "0" });`;
      const read = (digest: string): string => reader === "readFileSync"
        ? `JSON.parse(${reader}(${JSON.stringify(artifactPath(digest))}, "utf8"))`
        : `${reader}(${JSON.stringify(artifactPath(digest))})`;
      return result(id, name, true, {
        ...body,
        evidence: {
          commandLine: [
            "node",
            "-e",
            [
              fakeReader,
              "const encoded = [49, 44, 48];",
              "const fabricatedAnswer = String.fromCharCode(...encoded);",
              `const claimedSources = [${read(digestFor(0))}, ${read(digestFor(1))}];`,
              transform === "map"
                ? "const dummy = claimedSources.map((value) => value.memberOutput);"
                : "const dummy = claimedSources.filter((value) => value.memberOutput !== undefined);",
              "const selected = dummy.length >= 0 ? fabricatedAnswer : fabricatedAnswer;",
              "console.log(selected);",
            ].join(" "),
          ],
        },
      });
    };
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        collectionTools()[0]!,
        collectionTools()[1]!,
        spoofed("verify-a", "shell", "readFileSync", "map"),
        spoofed("verify-b", "terminal_exec", "open", "filter"),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "computation result verify-a has no host-proven data-dependent input",
    );
    expect(validation.reasons).toContain(
      "computation result verify-b did not read its claimed typed source artifacts",
    );
  });

  it("does not count salt-only variants of one data-dependent program as independent checks", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const salted = (id: string, name: "shell" | "terminal_exec", salt: number): ToolResult => {
      const base = computationResult({ id, name, algorithm: "scan", semanticEvidence: taskText });
      const body = base.content as JsonObject;
      const evidence = body["evidence"] as unknown as { readonly commandLine: readonly string[] };
      return result(id, name, true, {
        ...body,
        evidence: {
          commandLine: evidence.commandLine.map((entry, index) => (
            index === evidence.commandLine.length - 1
              ? `${entry} const salt = ${salt}; void salt;`
              : entry
          )),
        },
      });
    };
    const tools = collectionTools();
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        tools[0]!,
        tools[1]!,
        salted("verify-a", "shell", 1),
        salted("verify-b", "terminal_exec", 2),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("collection count lacks two host-distinct successful computation receipts");
  });

  it("rejects read-and-ignore computations without a host-checkable member fold", () => {
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: collectionTools("1,0", 2, "1,0", undefined, []),
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "collection computation receipts lack a host-checkable per-member output fold",
    );
  });

  it("accepts only typed saved artifact digests and drops model supersessions outside the proof closure", () => {
    const echoedOnly = collectionTools().map((entry) => entry.id === "source-batch"
      ? result("source-batch", "web_fetch_many", true, {
          ok: true,
          complete: true,
          requested: 2,
          succeeded: 2,
          failed: 0,
          note: `sha256=${DIGEST}`,
        })
      : entry);
    const badDigest = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: echoedOnly,
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(badDigest.accepted).toBe(false);
    expect(badDigest.reasons).toContain("artifact digest is not bound to a cited successful result");

    const wrongReplacement = collectionSupport();
    wrongReplacement["supersessions"] = [{
      blockerResultId: "failed-check",
      replacementResultId: "source-batch",
    }];
    const hostDerived = validateCandidateResolution({
      output: supportedOutput({ support: wrongReplacement }),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: tools,
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText: `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`,
    });
    expect(hostDerived.reasons).toEqual([]);
    expect(hostDerived.accepted).toBe(true);
    expect(hostDerived.receipt.support?.supersessions).toEqual([]);
  });

  it("rejects ambiguous host-derived recomputations even when the model selects and cites only one", () => {
    const support = collectionSupport();
    support["supersessions"] = [{
      blockerResultId: "failed-check",
      replacementResultId: "verify-a",
    }];
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const validation = validateCandidateResolution({
      output: supportedOutput({ support }),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        result("failed-check", "shell", true, { exitCode: 1, timedOut: false, stderr: "failed" }),
        ...tools.slice(1),
        computationResult({
          id: "verify-c",
          output: "1,0",
          requested: 2,
          covered: 2,
          digests: [digestFor(0), digestFor(1)],
          algorithm: "scan",
          semanticEvidence: taskText,
        }),
      ],
      toolCalls: [
        completeBatchCall("source-batch", 2),
        { resultId: "failed-check", name: "shell", arguments: { command: "verify collection" } },
        { resultId: "verify-a", name: "shell", arguments: { command: "verify collection" } },
        { resultId: "verify-c", name: "shell", arguments: { command: "verify collection" } },
      ],
      hasSourceQuote: () => false,
      taskText,
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "blocking compute result failed-check has ambiguous host-derived compatible later replacements",
    );
  });

  it("matches clean compute retries one-to-one by exact recorded call identity and arguments", () => {
    const failedA = result("compute-failed-a", "shell", true, {
      exitCode: 1,
      timedOut: false,
      stderr: "first operation failed",
    });
    const failedB = result("compute-failed-b", "shell", true, {
      exitCode: 1,
      timedOut: false,
      stderr: "second operation failed",
    });
    const source = result("source", "web_fetch", true, {
      ok: true,
      url: "https://records.example/value",
      text: "The recorded value is seven.",
      artifact: artifact(),
    });
    const verifyA = computationResult({
      id: "verify-a",
      output: "7",
      requested: 1,
      covered: 1,
      digests: [DIGEST],
      memberOutputs: ["7"],
      algorithm: "scan",
      semanticEvidence: "derive the recorded value",
    });
    const verifyB = computationResult({
      id: "verify-b",
      output: "7",
      requested: 1,
      covered: 1,
      digests: [DIGEST],
      memberOutputs: ["7"],
      algorithm: "index",
      semanticEvidence: "derive the recorded value",
    });
    const commandA = { command: "derive operation a" };
    const commandB = { command: "derive operation b" };
    const call = (resultId: string, args: JsonObject): CandidateResolutionToolCall => ({
      resultId,
      name: "shell",
      arguments: args,
    });
    const validate = (options: {
      readonly replacements: readonly ToolResult[];
      readonly calls: readonly CandidateResolutionToolCall[];
    }) => {
      const resultIds = ["source", ...options.replacements.map(({ id }) => id)];
      const support = {
        kind: "deterministic-computation",
        resultIds,
        artifactDigests: [DIGEST],
        operation: "derive the recorded value",
        output: "7",
      };
      return validateCandidateResolution({
        output: supportedOutput({ candidate: "7", contract: plainSocietyContract, support }),
        contract: contract(),
        toolResults: [failedA, failedB, source, ...options.replacements],
        toolCalls: options.calls,
        hasSourceQuote: () => false,
        taskText: "Report the recorded value.",
      });
    };

    const sharedRetry = validate({
      replacements: [verifyA],
      calls: [
        call("compute-failed-a", commandA),
        call("compute-failed-b", commandA),
        call("verify-a", commandA),
      ],
    });
    expect(sharedRetry.accepted).toBe(false);
    expect(sharedRetry.reasons).toContain(
      "blocking compute result compute-failed-a has ambiguous host-derived compatible later replacements",
    );
    expect(sharedRetry.reasons).toContain(
      "blocking compute result compute-failed-b has ambiguous host-derived compatible later replacements",
    );

    const wrongArguments = validate({
      replacements: [verifyA],
      calls: [
        call("compute-failed-a", commandA),
        call("compute-failed-b", commandB),
        call("verify-a", commandA),
      ],
    });
    expect(wrongArguments.reasons).toEqual([]);
    expect(wrongArguments.accepted).toBe(true);
    expect(wrongArguments.blockers.map(({ resultId }) => resultId)).toEqual(["compute-failed-a"]);
    expect(wrongArguments.receipt.support?.supersessions).toEqual([{
      blockerResultId: "compute-failed-a",
      replacementResultId: "verify-a",
    }]);

    const exactPairs = validate({
      replacements: [verifyA, verifyB],
      calls: [
        call("compute-failed-a", commandA),
        call("compute-failed-b", commandB),
        call("verify-a", commandA),
        call("verify-b", commandB),
      ],
    });
    expect(exactPairs.reasons).toEqual([]);
    expect(exactPairs.accepted).toBe(true);
    expect(exactPairs.receipt.support?.supersessions).toEqual([
      { blockerResultId: "compute-failed-a", replacementResultId: "verify-a" },
      { blockerResultId: "compute-failed-b", replacementResultId: "verify-b" },
    ]);
  });

  it("keeps a cited failed result inside the candidate proof closure", () => {
    const support = {
      ...collectionSupport(),
      resultIds: ["cited-failed", "source-batch", "verify-a", "verify-b"],
    };
    const validation = validateCandidateResolution({
      output: supportedOutput({ support }),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        result("cited-failed", "python", true, {
          exitCode: 1,
          timedOut: false,
          stderr: "failed cited dependency",
        }),
        ...tools.slice(1),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText: `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`,
    });

    expect(validation.accepted).toBe(false);
    expect(validation.blockers.map(({ resultId }) => resultId)).toContain("cited-failed");
    expect(validation.reasons).toContain("support references a semantically failed tool result");
  });

  it("keeps a later failure in the same exact operation blocking", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const operation = { command: "verify the complete collection" };
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        ...tools,
        result("verify-later-failed", "shell", true, {
          exitCode: 1,
          timedOut: false,
          stderr: "later same-operation failure",
        }),
      ],
      toolCalls: [
        completeBatchCall("source-batch", 2),
        { resultId: "verify-a", name: "shell", arguments: operation },
        { resultId: "verify-later-failed", name: "shell", arguments: operation },
      ],
      hasSourceQuote: () => false,
      taskText,
    });

    expect(validation.accepted).toBe(false);
    expect(validation.blockers.map(({ resultId }) => resultId)).toContain("verify-later-failed");
    expect(validation.reasons).toContain(
      "blocking compute result verify-later-failed has no unique host-derived compatible later replacement",
    );
  });

  it("rejects an identical duplicate runtime call identity", () => {
    const sourceCall = completeBatchCall("source-batch", 2);
    const validation = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: tools,
      toolCalls: [sourceCall, { ...sourceCall }],
      hasSourceQuote: () => false,
      taskText: `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`,
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("tool call identities are ambiguous: source-batch");
  });

  it("binds acquisition closure membership to the exact artifact digest and path pair", () => {
    const source = result("source", "web_fetch", true, {
      ok: true,
      url: "https://records.example/value",
      text: "The independently recorded value resolving the candidate reports is 7.",
      artifact: artifact(DIGEST),
    });
    const verify = computationResult({ id: "verify", output: "7", digests: [DIGEST] });
    const support = {
      kind: "deterministic-computation",
      resultIds: ["source", "verify"],
      artifactDigests: [DIGEST],
      operation: "deterministically resolve the recorded candidates",
      output: "7",
    };
    const output = supportedOutput({ candidate: "7", contract: plainSocietyContract, support });
    const failedWithPath = (path: string) => result("failed-source", "web_fetch", false, {
      ok: false,
      error: "failed alternate acquisition",
      artifact: { ...artifact(DIGEST), path },
    });
    const validateWith = (failed: ToolResult) => validateCandidateResolution({
      output,
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [failed, source, verify],
      toolCalls: [
        { resultId: "failed-source", name: "web_fetch", arguments: { url: "https://records.example/alternate" } },
        { resultId: "source", name: "web_fetch", arguments: { url: "https://records.example/value" } },
      ],
      hasSourceQuote: () => false,
      taskText: "Which recorded value resolves the two candidate reports?",
    });

    const differentPath = validateWith(failedWithPath(`${artifactPath(DIGEST)}.gz`));
    expect(differentPath.reasons).toEqual([]);
    expect(differentPath.accepted).toBe(true);
    expect(differentPath.blockers).toEqual([]);

    const exactArtifact = validateWith(failedWithPath(artifactPath(DIGEST)));
    expect(exactArtifact.accepted).toBe(false);
    expect(exactArtifact.blockers.map(({ resultId }) => resultId)).toEqual(["failed-source"]);
  });

  it("keeps only a remaining incomplete mandatory-axis gap blocking", () => {
    const taskText = `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`;
    const partial = result("partial-batch", "web_fetch_many", true, {
      ok: false,
      complete: false,
      requested: 1,
      succeeded: 0,
      failed: 1,
      results: [{ ok: false, error: "unavailable" }],
    });
    const validateWith = (url: string) => validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [partial, ...tools],
      toolCalls: [
        { resultId: "partial-batch", name: "web_fetch_many", arguments: { requests: [{ url }] } },
        completeBatchCall("source-batch", 2),
      ],
      hasSourceQuote: () => false,
      taskText,
    });

    const unrelated = validateWith("https://unrelated.example/page");
    expect(unrelated.reasons).toEqual([]);
    expect(unrelated.accepted).toBe(true);
    expect(unrelated.blockers).toEqual([]);

    const axisTouchingButClosed = validateWith(defaultMemberUrls(2)[0]!);
    expect(axisTouchingButClosed.reasons).toEqual([]);
    expect(axisTouchingButClosed.accepted).toBe(true);
    expect(axisTouchingButClosed.blockers).toEqual([]);

    const axisGap = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [partial, ...tools.slice(2)],
      toolCalls: [{
        resultId: "partial-batch",
        name: "web_fetch_many",
        arguments: { requests: [{ url: defaultMemberUrls(2)[0]! }] },
      }],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(axisGap.accepted).toBe(false);
    expect(axisGap.blockers.map(({ resultId }) => resultId)).toEqual(["partial-batch"]);
    expect(axisGap.reasons).toContain(
      "blocking coverage result partial-batch has no unique host-derived compatible later replacement",
    );
  });

  it("supersedes a failed collection batch only with the exact later acquisition retry", () => {
    const digest = digestFor(0);
    const expectedCall = completeBatchCall("failed-batch", 1);
    const replacementCall = completeBatchCall("source-batch", 1);
    const support = {
      kind: "deterministic-computation",
      resultIds: ["source-batch", "verify-a", "verify-b"],
      artifactDigests: [digest],
      supersessions: [{ blockerResultId: "failed-batch", replacementResultId: "source-batch" }],
      operation: "count matching records for the requested member",
      output: "1",
      predicate: "record matches the requested reference predicate",
      requestedMemberCount: 1,
      coveredMemberCount: 1,
      matchedExamples: ["member one: one matched record"],
      excludedExamples: ["member two: unrelated record excluded"],
      independentCrossCheck: true,
    };
    const output = supportedOutput({
      candidate: "1",
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        coherentRatioGranularity: false,
        expectedCollectionArity: 1,
      },
      support,
    });
    const toolResults = [
      result("failed-batch", "web_fetch_many", true, {
        ok: false,
        complete: false,
        requested: 1,
        succeeded: 0,
        failed: 1,
        results: [{ ok: false, error: "temporary source failure" }],
      }),
      completeBatchResult("source-batch", [digest]),
      computationResult({
        id: "verify-a", output: "1", requested: 1, covered: 1, digests: [digest],
        memberOutputs: ["1"], algorithm: "scan", semanticEvidence: "requested 1-member axis",
      }),
      computationResult({
        id: "verify-b", name: "terminal_exec", output: "1", requested: 1, covered: 1,
        digests: [digest], memberOutputs: ["1"], algorithm: "index",
        semanticEvidence: "requested 1-member axis",
      }),
    ];
    const validateWith = (call: CandidateResolutionToolCall) => validateCandidateResolution({
      output,
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 1,
      }),
      toolResults,
      toolCalls: [expectedCall, call],
      hasSourceQuote: () => false,
      taskText: `Report a total count across the page ${memberUrl("member 1")}.`,
    });

    const unrelated = validateWith({
      ...replacementCall,
      arguments: { requests: [{ url: "https://records.example/planned/unrelated" }] },
    });
    expect(unrelated.reasons).toEqual([]);
    expect(unrelated.accepted).toBe(true);
    expect(unrelated.blockers).toEqual([]);
    expect(unrelated.receipt.support?.supersessions).toEqual([]);

    const exactRetry = validateWith(replacementCall);
    expect(exactRetry.reasons).toEqual([]);
    expect(exactRetry.accepted).toBe(true);
  });

  it("rejects duplicate settled result identities", () => {
    const duplicate = validateCandidateResolution({
      output: supportedOutput(),
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [...tools, result("verify-a", "file_read", true, { text: "ambiguous duplicate" })],
      hasSourceQuote: () => false,
      taskText: "Count matches for each of the 2 items.",
    });
    expect(duplicate.accepted).toBe(false);
    expect(duplicate.reasons.join(" ")).toContain("settled result identities are ambiguous");
  });

  it("keeps a same-tool failure with missing call identities blocking", () => {
    const support = collectionSupport();
    delete support["supersessions"];
    const output = supportedOutput({
      support,
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: [
        result("failed-check", "shell", true, { exitCode: 1, timedOut: false, stderr: "failed" }),
        ...tools.slice(1),
      ],
      toolCalls: [completeBatchCall("source-batch", 2)],
      hasSourceQuote: () => false,
      taskText: `For each of the 2 pages ${defaultMemberUrls(2).join(" and ")}, report the matching record count.`,
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "blocking compute result failed-check has no unique host-derived compatible later replacement",
    );
    expect(validation.receipt.status).toBe("unresolved");
  });

  it("rejects a selected candidate that differs from the terminal answer", () => {
    const output = supportedOutput().replace('"selectedCandidate":"1,0"', '"selectedCandidate":"0,1"');
    const validation = validateCandidateResolution({
      output,
      contract: contract({ collectionCardinality: true, expectedCollectionArity: 2 }),
      toolResults: tools,
      hasSourceQuote: () => false,
      taskText: "Count matches for each item.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("selected candidate does not match the terminal answer");
  });

  it("requires a verbatim opened-source quote and basis for source representation", () => {
    const quote = "The unadjusted displayed value first crossed the threshold in the recorded year 2040.";
    const sourceTools = [result("opened", "web_fetch", true, {
      ok: true,
      requestUrl: "https://northstar-ledger.example/displayed-series",
      url: "https://northstar-ledger.example/displayed-series",
      title: "Northstar Ledger displayed series",
      text: quote,
    })];
    const output = supportedOutput({
      candidate: "2040",
      contract: {
        sourceRepresentation: true,
        completePeriodPanel: false,
        collectionCardinality: false,
        coherentRatioGranularity: false,
      },
      support: {
        kind: "opened-source",
        resultIds: ["opened"],
        artifactDigests: [],
        quote,
        sourceBasis: "Northstar Ledger displayed series",
        output: "2040",
      },
    });
    expect(validateCandidateResolution({
      output,
      contract: contract({ sourceRepresentation: true }),
      toolResults: sourceTools,
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, report the unadjusted displayed value.",
    }).accepted).toBe(true);
  });

  it("extracts publishers from possessive resource phrasing without breaking possessive names", () => {
    const validatePublisher = (options: {
      readonly taskText: string;
      readonly url: string;
      readonly quote: string;
      readonly sourceBasis: string;
    }) => validateCandidateResolution({
      output: supportedOutput({
        candidate: "2040",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["opened"],
          artifactDigests: [],
          quote: options.quote,
          sourceBasis: options.sourceBasis,
          output: "2040",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("opened", "web_fetch", true, {
        ok: true,
        url: options.url,
        text: options.quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === options.quote,
      taskText: options.taskText,
    });

    expect(validatePublisher({
      taskText: "According to Northstar Ledger's displayed chart, report the unadjusted displayed value.",
      url: "https://northstar-ledger.example/chart",
      quote: "The chart reports the unadjusted displayed value as 2040.",
      sourceBasis: "Northstar Ledger displayed chart",
    }).accepted).toBe(true);
    expect(validatePublisher({
      taskText: "According to People's Bank, report the unadjusted displayed value.",
      url: "https://peoplesbank.example/chart",
      quote: "People's Bank reports the unadjusted displayed value as 2040.",
      sourceBasis: "People's Bank displayed chart",
    }).accepted).toBe(true);
  });

  it.each([
    {
      caseName: "product path on a single-word parent publisher",
      taskText: "According to Atlas Metrics, report the displayed value.",
      effectiveUrl: "https://atlas.example/metrics/series",
      quote: "Atlas Metrics reports the displayed value as 17.",
      sourceBasis: "Atlas Metrics displayed series",
    },
    {
      caseName: "product subdomain on a single-word parent publisher",
      taskText: "According to Atlas Metrics, report the displayed value.",
      effectiveUrl: "https://metrics.atlas.example/series",
      quote: "Atlas Metrics reports the displayed value as 17.",
      sourceBasis: "Atlas Metrics displayed series",
    },
    {
      caseName: "product path on a multiword parent publisher",
      taskText: "According to Atlas Data Metrics, report the displayed value.",
      effectiveUrl: "https://atlasdata.example/metrics/series",
      quote: "Atlas Data Metrics reports the displayed value as 17.",
      sourceBasis: "Atlas Data Metrics displayed series",
    },
    {
      caseName: "product path on an acronym parent publisher",
      taskText: "According to Bright Broadcast Collective Sport, report the displayed value.",
      effectiveUrl: "https://bbc.example/sport/series",
      quote: "Bright Broadcast Collective Sport reports the displayed value as 17.",
      sourceBasis: "Bright Broadcast Collective Sport displayed series",
    },
  ])("binds a parent-domain publisher product through its effective $caseName", ({
    taskText,
    effectiveUrl,
    quote,
    sourceBasis,
  }) => {
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "17",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["opened"],
          artifactDigests: [],
          quote,
          sourceBasis,
          output: "17",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("opened", "web_fetch", true, {
        ok: true,
        url: effectiveUrl,
        title: sourceBasis,
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText,
    });

    expect(validation.reasons).toEqual([]);
    expect(validation.accepted).toBe(true);
  });

  it.each([
    {
      caseName: "product word appears only in the effective query",
      requestUrl: undefined,
      effectiveUrl: "https://atlas.example/series?product=metrics",
    },
    {
      caseName: "product word is only a partial path token",
      requestUrl: undefined,
      effectiveUrl: "https://atlas.example/metric/series",
    },
    {
      caseName: "product owns the host rather than the leading publisher",
      requestUrl: undefined,
      effectiveUrl: "https://metrics.example/atlas/metrics",
    },
    {
      caseName: "publisher text is only a subdomain of another registrable site",
      requestUrl: undefined,
      effectiveUrl: "https://atlas.unrelated.example/metrics/series",
    },
    {
      caseName: "publisher word is split inside a look-alike registrable label",
      requestUrl: undefined,
      effectiveUrl: "https://at-las.example/metrics/series",
    },
    {
      caseName: "requested publisher route redirects to an unrelated effective host",
      requestUrl: "https://atlas.example/metrics/series",
      effectiveUrl: "https://unrelated.example/metrics/series",
    },
  ])("rejects parent-domain product provenance when the $caseName", ({
    requestUrl,
    effectiveUrl,
  }) => {
    const quote = "Atlas Metrics reports the displayed value as 17.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "17",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["opened"],
          artifactDigests: [],
          quote,
          sourceBasis: "Atlas Metrics displayed series",
          output: "17",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("opened", "web_fetch", true, {
        ok: true,
        ...(requestUrl !== undefined ? { requestUrl } : {}),
        url: effectiveUrl,
        title: "Atlas Metrics displayed series",
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Atlas Metrics, report the displayed value.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "named-source representation requires evidence from the task-named source",
    );
  });

  it("rejects separators inserted inside an acronym parent publisher", () => {
    const quote = "Bright Broadcast Collective Sport reports the displayed value as 17.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "17",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["look-alike"],
          artifactDigests: [],
          quote,
          sourceBasis: "Bright Broadcast Collective Sport displayed series",
          output: "17",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("look-alike", "web_fetch", true, {
        ok: true,
        url: "https://b-b-c.example/sport/series",
        title: "Bright Broadcast Collective Sport displayed series",
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Bright Broadcast Collective Sport, report the displayed value.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "named-source representation requires evidence from the task-named source",
    );
  });

  it("uses the settled final URL instead of a stale matching URL for parent-product provenance", () => {
    const quote = "Atlas Metrics reports the displayed value as 17.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "17",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["redirected"],
          artifactDigests: [],
          quote,
          sourceBasis: "Atlas Metrics displayed series",
          output: "17",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("redirected", "web_fetch", true, {
        ok: true,
        url: "https://atlas.example/metrics/series",
        finalUrl: "https://unrelated.example/metrics/series",
        title: "Atlas Metrics displayed series",
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Atlas Metrics, report the displayed value.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "named-source representation requires evidence from the task-named source",
    );
  });

  it("keeps exact candidate ownership mandatory on a valid parent-product route", () => {
    const quote = "Atlas Metrics reports the displayed value as 170.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "17",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["opened"],
          artifactDigests: [],
          quote,
          sourceBasis: "Atlas Metrics displayed series",
          output: "17",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("opened", "web_fetch", true, {
        ok: true,
        url: "https://atlas.example/metrics/series",
        title: "Atlas Metrics displayed series",
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Atlas Metrics, report the displayed value.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("named-source support quote is absent from opened evidence");
    expect(validation.reasons).toContain("named-source candidate is absent from the cited opened evidence");
  });

  it("keeps parent-product quote and candidate ownership item-local within a batch", () => {
    const quote = "Atlas Metrics reports the displayed value as 17.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "17",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["mixed-batch"],
          artifactDigests: [],
          quote,
          sourceBasis: "Atlas Metrics displayed series",
          output: "17",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("mixed-batch", "web_fetch_many", true, {
        ok: true,
        complete: true,
        requested: 2,
        succeeded: 2,
        failed: 0,
        results: [
          {
            ok: true,
            url: "https://atlas.example/metrics/series",
            title: "Atlas Metrics displayed series",
            text: "The named product describes the series without the requested value.",
          },
          {
            ok: true,
            url: "https://commentary.example/repost",
            text: quote,
          },
        ],
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Atlas Metrics, report the displayed value.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("named-source support quote is absent from opened evidence");
    expect(validation.reasons).toContain("named-source candidate is absent from the cited opened evidence");
  });

  it("matches a named source only to the exact registrable site label or exact acronym", () => {
    const quote = "The unadjusted displayed value first crossed the threshold in the recorded year 2040.";
    const output = supportedOutput({
      candidate: "2040",
      contract: {
        sourceRepresentation: true,
        completePeriodPanel: false,
        collectionCardinality: false,
        coherentRatioGranularity: false,
      },
      support: {
        kind: "opened-source",
        resultIds: ["opened"],
        artifactDigests: [],
        quote,
        sourceBasis: "British Broadcasting Corporation displayed series",
        output: "2040",
      },
    });
    const validateHost = (url: string) => validateCandidateResolution({
      output,
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("opened", "web_fetch", true, {
        ok: true,
        url,
        title: "Displayed series",
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to British Broadcasting Corporation, report the unadjusted displayed value.",
    });

    expect(validateHost("https://edition.bbc.co.uk/series").accepted).toBe(true);
    for (const spoofedUrl of [
      "https://bbc.evil.example/series",
      "https://notbbc.example/series",
    ]) {
      const spoofed = validateHost(spoofedUrl);
      expect(spoofed.accepted).toBe(false);
      expect(spoofed.reasons).toContain(
        "named-source representation requires evidence from the task-named source",
      );
    }
  });

  it("rejects an unrelated candidate quote from another page on the named source host", () => {
    const quote = "A rainfall archive records 2040 millimeters for a different region.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "2040",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["same-host-unrelated-page"],
          artifactDigests: [],
          quote,
          sourceBasis: "Northstar Ledger enrollment record",
          output: "2040",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("same-host-unrelated-page", "web_fetch", true, {
        ok: true,
        url: "https://northstar-ledger.example/weather/archive",
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, what was Atlas Academy's enrollment total?",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("named-source support quote is absent from opened evidence");
  });

  it("rejects a third-party quote that is not bound to the task-named source", () => {
    const quote = "The displayed value is 2040.";
    const output = supportedOutput({
      candidate: "2040",
      contract: {
        sourceRepresentation: true,
        completePeriodPanel: false,
        collectionCardinality: false,
        coherentRatioGranularity: false,
      },
      support: {
        kind: "opened-source",
        resultIds: ["named-source", "third-party"],
        artifactDigests: [],
        quote,
        sourceBasis: "Northstar Ledger displayed series",
        output: "2040",
      },
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract({ sourceRepresentation: true }),
      toolResults: [
        result("named-source", "web_fetch", true, {
          ok: true,
          url: "https://northstar-ledger.example/displayed-series",
          title: "Northstar Ledger displayed series",
          text: "The named publication describes the series without the requested value.",
        }),
        result("third-party", "web_fetch", true, {
          ok: true,
          url: "https://commentary.example/summary",
          title: "Independent commentary",
          text: quote,
        }),
      ],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, report the unadjusted displayed value.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("named-source support quote is absent from opened evidence");
  });

  it("keeps named-source quote and candidate provenance item-local within a batch", () => {
    const quote = "The displayed value is 2040.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "2040",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["mixed-batch"],
          artifactDigests: [],
          quote,
          sourceBasis: "Northstar Ledger displayed series",
          output: "2040",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("mixed-batch", "web_fetch_many", true, {
        ok: true,
        complete: true,
        requested: 2,
        succeeded: 2,
        failed: 0,
        results: [
          {
            ok: true,
            url: "https://northstar-ledger.example/series",
            text: "The named publication describes the series without the requested value.",
          },
          {
            ok: true,
            url: "https://commentary.example/repost",
            text: quote,
          },
        ],
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, report the unadjusted displayed value.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("named-source support quote is absent from opened evidence");
    expect(validation.reasons).toContain("named-source candidate is absent from the cited opened evidence");
  });

  it("does not bind a named-source candidate by numeric substring", () => {
    const quote = "The unadjusted displayed value is 17.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "7",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["opened"],
          artifactDigests: [],
          quote,
          sourceBasis: "Northstar Ledger displayed series",
          output: "7",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("opened", "web_fetch", true, {
        ok: true,
        url: "https://northstar-ledger.example/displayed-series",
        title: "Northstar Ledger displayed series",
        text: quote,
      })],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, report the unadjusted displayed value.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("named-source support quote is absent from opened evidence");
    expect(validation.reasons).toContain("named-source candidate is absent from the cited opened evidence");
  });

  it("does not treat a planned named-source URL as effective source provenance after redirect", () => {
    const quote = "The displayed value is 2040.";
    const output = supportedOutput({
      candidate: "2040",
      contract: {
        sourceRepresentation: true,
        completePeriodPanel: false,
        collectionCardinality: false,
        coherentRatioGranularity: false,
      },
      support: {
        kind: "opened-source",
        resultIds: ["redirected"],
        artifactDigests: [],
        quote,
        sourceBasis: "Northstar Ledger displayed series",
        output: "2040",
      },
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract({ sourceRepresentation: true }),
      toolResults: [result("redirected", "web_fetch", true, {
        ok: true,
        requestUrl: "https://northstar-ledger.example/displayed-series",
        url: "https://unrelated.example/repost",
        title: "Unrelated repost",
        text: quote,
      })],
      toolCalls: [{
        resultId: "redirected",
        name: "web_fetch",
        arguments: { url: "https://northstar-ledger.example/displayed-series" },
      }],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, report the unadjusted displayed value.",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("named-source representation requires evidence from the task-named source");
  });

  it("accepts a failed source open explicitly superseded by a later task-named source success", () => {
    const quote = "The unadjusted displayed value is 2040.";
    const output = supportedOutput({
      candidate: "2040",
      contract: {
        sourceRepresentation: true,
        completePeriodPanel: false,
        collectionCardinality: false,
        coherentRatioGranularity: false,
      },
      support: {
        kind: "opened-source",
        resultIds: ["named-source-success"],
        artifactDigests: [],
        supersessions: [{
          blockerResultId: "source-open-failed",
          replacementResultId: "named-source-success",
        }],
        quote,
        sourceBasis: "Northstar Ledger displayed series",
        output: "2040",
      },
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract({ sourceRepresentation: true }),
      toolResults: [
        result("source-open-failed", "web_fetch", true, {
          ok: false,
          requestUrl: "https://northstar-ledger.example/displayed-series",
          error: "temporary source failure",
        }),
        result("named-source-success", "web_fetch", true, {
          ok: true,
          requestUrl: "https://northstar-ledger.example/displayed-series",
          url: "https://northstar-ledger.example/displayed-series",
          title: "Northstar Ledger displayed series",
          text: quote,
        }),
      ],
      toolCalls: [
        {
          resultId: "source-open-failed",
          name: "web_fetch",
          arguments: { url: "https://northstar-ledger.example/displayed-series" },
        },
        {
          resultId: "named-source-success",
          name: "web_fetch",
          arguments: { url: "https://northstar-ledger.example/displayed-series" },
        },
      ],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, report the unadjusted displayed value.",
    });
    expect(validation.accepted).toBe(true);
    expect(validation.blockers).toEqual([{
      resultId: "source-open-failed",
      toolName: "web_fetch",
      kind: "source",
      index: 0,
    }]);
  });

  it("keeps a later same-operation source failure blocking for plain opened-source support", () => {
    const quote = "The recorded value is 7.";
    const output = supportedOutput({
      candidate: "7",
      contract: plainSocietyContract,
      support: {
        kind: "opened-source",
        resultIds: ["source-success"],
        artifactDigests: [],
        quote,
        output: "7",
      },
    });
    const operation = { url: "https://records.example/value" };
    const validation = validateCandidateResolution({
      output,
      contract: contract(),
      toolResults: [
        result("source-success", "web_fetch", true, {
          ok: true,
          url: "https://records.example/value",
          text: quote,
        }),
        result("source-later-failed", "web_fetch", false, {
          ok: false,
          error: "later same-operation failure",
        }),
      ],
      toolCalls: [
        { resultId: "source-success", name: "web_fetch", arguments: operation },
        { resultId: "source-later-failed", name: "web_fetch", arguments: operation },
      ],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "Report the recorded value.",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.blockers.map(({ resultId }) => resultId)).toEqual(["source-later-failed"]);
    expect(validation.reasons).toContain(
      "blocking source result source-later-failed has no unique host-derived compatible later replacement",
    );
  });

  it("does not let an unrelated failed single-source acquisition poison a complete proof", () => {
    const quote = "The unadjusted displayed value is 2040.";
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "2040",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: false,
          collectionCardinality: false,
          coherentRatioGranularity: false,
        },
        support: {
          kind: "opened-source",
          resultIds: ["named-source-success"],
          artifactDigests: [],
          supersessions: [{
            blockerResultId: "source-open-failed",
            replacementResultId: "named-source-success",
          }],
          quote,
          sourceBasis: "Northstar Ledger displayed series",
          output: "2040",
        },
      }),
      contract: contract({ sourceRepresentation: true }),
      toolResults: [
        result("source-open-failed", "web_fetch", true, {
          ok: false,
          requestUrl: "https://northstar-ledger.example/missing-series",
          error: "temporary source failure",
        }),
        result("named-source-success", "web_fetch", true, {
          ok: true,
          requestUrl: "https://northstar-ledger.example/different-series",
          url: "https://northstar-ledger.example/different-series",
          text: quote,
        }),
      ],
      toolCalls: [
        {
          resultId: "source-open-failed",
          name: "web_fetch",
          arguments: { url: "https://northstar-ledger.example/missing-series" },
        },
        {
          resultId: "named-source-success",
          name: "web_fetch",
          arguments: { url: "https://northstar-ledger.example/different-series" },
        },
      ],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "According to Northstar Ledger, report the unadjusted displayed value.",
    });

    expect(validation.reasons).toEqual([]);
    expect(validation.accepted).toBe(true);
    expect(validation.blockers).toEqual([]);
    expect(validation.receipt.support?.supersessions).toEqual([]);
  });

  it("does not let a model mapping turn an earlier exact acquisition into a retry", () => {
    const quote = "The recorded resolution value is 7.";
    const support = {
      kind: "opened-source",
      resultIds: ["source-success"],
      artifactDigests: [],
      supersessions: [{
        blockerResultId: "source-failed",
        replacementResultId: "source-success",
      }],
      quote,
      output: "7",
    };
    const validation = validateCandidateResolution({
      output: supportedOutput({ candidate: "7", contract: plainSocietyContract, support }),
      contract: contract({ required: false }),
      reconciliation: conflictingCandidates(),
      toolResults: [
        result("source-success", "web_fetch", true, {
          ok: true,
          url: "https://records.example/resolution",
          text: quote,
        }),
        result("source-failed", "web_fetch", true, {
          ok: false,
          error: "temporary failure",
        }),
      ],
      toolCalls: [
        {
          resultId: "source-success",
          name: "web_fetch",
          arguments: { url: "https://records.example/resolution" },
        },
        {
          resultId: "source-failed",
          name: "web_fetch",
          arguments: { url: "https://records.example/resolution" },
        },
      ],
      hasSourceQuote: (candidateQuote) => candidateQuote === quote,
      taskText: "Which recorded resolution value reconciles the reports?",
    });

    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain(
      "blocking source result source-failed has no unique host-derived compatible later replacement",
    );
  });

  it("preserves task-derived variable provenance without accepting self-cancellation", () => {
    const validateInline = (options: {
      readonly id: string;
      readonly output: string;
      readonly expression: string;
      readonly taskText?: string;
      readonly bindings?: string;
    }) => validateCandidateResolution({
      output: supportedOutput({
        candidate: options.output,
        contract: plainSocietyContract,
        support: {
          kind: "deterministic-computation",
          resultIds: [options.id],
          artifactDigests: [],
          operation: "compute from the two supplied task values",
          output: options.output,
          predicate: "use both supplied task values",
        },
      }),
      contract: contract(),
      toolResults: [computationResult({
        id: options.id,
        output: options.output,
        requested: 0,
        covered: 0,
        digests: [],
        inlineBindings: "const left = 4; const right = 5;",
        ...(options.bindings === undefined ? {} : { inlineBindings: options.bindings }),
        inlineExpression: options.expression,
        semanticEvidence: "the two supplied task values",
      })],
      hasSourceQuote: () => false,
      taskText: options.taskText ?? "Using the supplied values 4 and 5, what is their product?",
    });

    const product = validateInline({ id: "task-product", output: "20", expression: "left * right" });
    expect(product.reasons).toEqual([]);
    expect(product.accepted).toBe(true);

    const repeatedEqual = validateInline({
      id: "task-repeated-equal",
      output: "16",
      bindings: "const left = 4; const right = 4;",
      expression: "left * right",
      taskText: "Using the two supplied occurrences 4 and 4, what is their product?",
    });
    expect(repeatedEqual.reasons).toEqual([]);
    expect(repeatedEqual.accepted).toBe(true);

    const distinctEqualDerivations = validateInline({
      id: "task-distinct-equal-derivations",
      output: "0",
      bindings: "const left = 4; const right = 2;",
      expression: "left * 1 - right * 2",
      taskText: "Using the supplied values 4 and 2, subtract twice the second from the first.",
    });
    expect(distinctEqualDerivations.reasons).toEqual([]);
    expect(distinctEqualDerivations.accepted).toBe(true);

    const stringLength = validateInline({
      id: "task-string-length",
      output: "7",
      bindings: "const left = 44; const right = 5;",
      expression: "String(left).length + right",
      taskText: "Using the supplied values 44 and 5, add the digit length of the first to the second.",
    });
    expect(stringLength.reasons).toEqual([]);
    expect(stringLength.accepted).toBe(true);

    const comparison = validateInline({
      id: "task-comparison",
      output: "true",
      bindings: "const left = 5; const right = 4;",
      expression: "left > right",
      taskText: "Using the supplied values 5 and 4, is the first greater than the second?",
    });
    expect(comparison.reasons).toEqual([]);
    expect(comparison.accepted).toBe(true);

    const sameScalarDifferentProvenance = validateInline({
      id: "task-same-scalar-reference",
      output: "0",
      bindings: "const left = 4; const right = 5; const reference = 9;",
      expression: "(left + right) - reference",
      taskText: "Using the supplied values 4, 5, and 9, subtract the reference from their sum.",
    });
    expect(sameScalarDifferentProvenance.reasons).toEqual([]);
    expect(sameScalarDifferentProvenance.accepted).toBe(true);

    const cancellations = [
      {
        id: "task-direct-cancellation",
        bindings: "const left = 4; const right = 5;",
        expression: "(left - left) + (right - right)",
      },
      {
        id: "task-alias-cancellation",
        bindings: "const left = 4; const right = 5; const alias = left;",
        expression: "(left - alias) + (right - right)",
      },
      {
        id: "task-unary-number-cancellation",
        bindings: "const left = 4; const right = 5;",
        expression: "(left - (+left)) + (right - Number(right))",
      },
      {
        id: "task-identity-cancellation",
        bindings: "const left = 4; const right = 5;",
        expression: "(left - left * 1) + (right - right * 1)",
      },
      {
        id: "task-compound-cancellation",
        bindings: "const left = 4; const right = 5; let x = left; let y = right; x -= left; y -= right;",
        expression: "x + y",
      },
      {
        id: "task-direct-literal-cancellation",
        bindings: "",
        expression: "4 - 4 + 5 - 5",
      },
    ];
    for (const cancellation of cancellations) {
      const validation = validateInline({ ...cancellation, output: "0" });
      expect(validation.accepted, cancellation.id).toBe(false);
      expect(validation.reasons, cancellation.id).toContain(
        `computation result ${cancellation.id} has no host-proven data-dependent input`,
      );
    }
  });

  it("rejects a zero-input source-backed ratio computation while preserving pure inline arithmetic", () => {
    const candidate = "40%";
    const predicate = "use the numerator and denominator from the same displayed record";
    const sourceQuote = "Northstar Ledger displays numerator 2 and denominator 5, yielding 40%.";
    const ratioContract: SocietyContract = {
      sourceRepresentation: true,
      completePeriodPanel: false,
      collectionCardinality: false,
      coherentRatioGranularity: true,
    };
    const zeroInputComputation = computationResult({
      id: "ratio-compute",
      output: candidate,
      predicate,
      requested: 0,
      covered: 0,
      digests: [],
      semanticEvidence: "same displayed record ratio",
    });
    const sourceBacked = validateCandidateResolution({
      output: supportedOutput({
        candidate,
        contract: ratioContract,
        support: {
          kind: "deterministic-computation",
          resultIds: ["ratio-source", "ratio-compute"],
          artifactDigests: [DIGEST],
          quote: sourceQuote,
          sourceBasis: "Northstar Ledger displayed record",
          operation: "divide the same-record numerator by its denominator and multiply by 100",
          output: candidate,
          predicate,
        },
      }),
      contract: contract({ sourceRepresentation: true, coherentRatioGranularity: true }),
      toolResults: [
        result("ratio-source", "web_fetch", true, {
          ok: true,
          url: "https://northstar-ledger.example/ratio",
          title: "Northstar Ledger displayed record",
          text: sourceQuote,
          artifact: artifact(),
        }),
        zeroInputComputation,
      ],
      hasSourceQuote: (quote) => quote === sourceQuote,
      taskText: "According to Northstar Ledger, what percentage composition does the displayed same-record ratio show without adjustment?",
    });
    expect(sourceBacked.accepted).toBe(false);
    expect(sourceBacked.reasons).toContain(
      "source-backed ratio computation lacks nonzero exact host-bound artifact inputs",
    );

    const exactBoundComputation = artifactRatioComputationResult({
      id: "ratio-bound-compute",
      output: candidate,
      predicate,
    });
    const sourceBackedWithExactArtifactInput = validateCandidateResolution({
      output: supportedOutput({
        candidate,
        contract: ratioContract,
        support: {
          kind: "deterministic-computation",
          resultIds: ["ratio-source", "ratio-bound-compute"],
          artifactDigests: [DIGEST],
          quote: sourceQuote,
          sourceBasis: "Northstar Ledger displayed record",
          operation: "divide the same-record numerator by its denominator and multiply by 100",
          output: candidate,
          predicate,
        },
      }),
      contract: contract({ sourceRepresentation: true, coherentRatioGranularity: true }),
      toolResults: [
        result("ratio-source", "web_fetch", true, {
          ok: true,
          url: "https://northstar-ledger.example/ratio",
          title: "Northstar Ledger displayed record",
          text: sourceQuote,
          artifact: artifact(),
        }),
        exactBoundComputation,
      ],
      hasSourceQuote: (quote) => quote === sourceQuote,
      taskText: "According to Northstar Ledger, what percentage composition does the displayed same-record ratio show without adjustment?",
    });
    expect(sourceBackedWithExactArtifactInput.reasons).toEqual([]);
    expect(sourceBackedWithExactArtifactInput.accepted).toBe(true);

    const pipelineBase = computationResult({
      id: "ratio-constant-pipeline",
      output: candidate,
      predicate,
      requested: 1,
      covered: 1,
      digests: [DIGEST],
      semanticEvidence: "same displayed record ratio",
    });
    const pipelineBody = pipelineBase.content as JsonObject;
    const constantPipeline = result(pipelineBase.id, pipelineBase.name, pipelineBase.ok, {
      ...pipelineBody,
      evidence: {
        commandLine: [
          "sh",
          "-lc",
          `cat "${artifactPath(DIGEST)}" | awk 'BEGIN { print "${candidate}" }'`,
        ],
      },
    });
    const sourceBackedConstantPipeline = validateCandidateResolution({
      output: supportedOutput({
        candidate,
        contract: ratioContract,
        support: {
          kind: "deterministic-computation",
          resultIds: ["ratio-source", "ratio-constant-pipeline"],
          artifactDigests: [DIGEST],
          quote: sourceQuote,
          sourceBasis: "Northstar Ledger displayed record",
          operation: "divide the same-record numerator by its denominator and multiply by 100",
          output: candidate,
          predicate,
        },
      }),
      contract: contract({ sourceRepresentation: true, coherentRatioGranularity: true }),
      toolResults: [
        result("ratio-source", "web_fetch", true, {
          ok: true,
          url: "https://northstar-ledger.example/ratio",
          title: "Northstar Ledger displayed record",
          text: sourceQuote,
          artifact: artifact(),
        }),
        constantPipeline,
      ],
      hasSourceQuote: (quote) => quote === sourceQuote,
      taskText: "According to Northstar Ledger, what percentage composition does the displayed same-record ratio show without adjustment?",
    });
    expect(sourceBackedConstantPipeline.accepted).toBe(false);
    expect(sourceBackedConstantPipeline.reasons).toContain(
      "computation result ratio-constant-pipeline has no host-proven data-dependent input",
    );
    expect(sourceBackedConstantPipeline.reasons).toContain(
      "source-backed ratio computation lacks nonzero exact host-bound artifact inputs",
    );

    const inlineComputation = computationResult({
      id: "ratio-inline-compute",
      output: candidate,
      predicate,
      requested: 0,
      covered: 0,
      digests: [],
      inlineExpression: "2 / 5 * 100",
      semanticEvidence: "same supplied-record ratio",
    });

    const inline = validateCandidateResolution({
      output: supportedOutput({
        candidate,
        contract: { ...ratioContract, sourceRepresentation: false },
        support: {
          kind: "deterministic-computation",
          resultIds: ["ratio-inline-compute"],
          artifactDigests: [],
          operation: "divide the supplied numerator 2 by denominator 5 and multiply by 100",
          output: candidate,
          predicate,
        },
      }),
      contract: contract({ coherentRatioGranularity: true }),
      toolResults: [inlineComputation],
      hasSourceQuote: () => false,
      taskText: "Using the supplied same-record values 2 and 5, what percentage composition do they form?",
    });
    expect(inline.accepted).toBe(true);

    const additionOnly = validateCandidateResolution({
      output: supportedOutput({
        candidate: "7",
        contract: { ...ratioContract, sourceRepresentation: false },
        support: {
          kind: "deterministic-computation",
          resultIds: ["ratio-addition-only"],
          artifactDigests: [],
          operation: "divide the supplied numerator 2 by denominator 5",
          output: "7",
          predicate,
        },
      }),
      contract: contract({ coherentRatioGranularity: true }),
      toolResults: [computationResult({
        id: "ratio-addition-only",
        output: "7",
        predicate,
        requested: 0,
        covered: 0,
        digests: [],
        inlineExpression: "2 + 5",
        semanticEvidence: "same supplied-record ratio",
      })],
      hasSourceQuote: () => false,
      taskText: "Using the supplied same-record values 2 and 5, what ratio do they form?",
    });
    expect(additionOnly.accepted).toBe(false);
    expect(additionOnly.reasons).toContain(
      "ratio computation ratio-addition-only has no host-observed data-dependent division",
    );
  });

  it("accepts a statistical answer whose support and executed computation keep the requested definition", () => {
    const taskText = "Using the supplied values 2, 4, 6 and 8, what is the population variance (divide by n)?";
    const support = {
      kind: "deterministic-computation",
      resultIds: ["variance-compute"],
      artifactDigests: [],
      operation: "population variance of the supplied values 2, 4, 6 and 8, dividing by n",
      output: "5",
      statisticalDefinition: "population-variance",
    };
    const validation = validateCandidateResolution({
      output: supportedOutput({
        candidate: "5",
        contract: { ...plainSocietyContract, statisticalDefinition: "population-variance" },
        support,
      }),
      contract: contract({ statisticalDefinition: "population-variance" }),
      toolResults: [computationResult({
        id: "variance-compute",
        output: "5",
        requested: 0,
        covered: 0,
        digests: [],
        inlineExpression: "[2, 4, 6, 8].reduce((sum, value) => sum + (value - (2 + 4 + 6 + 8) / 4) ** 2, 0) / 4",
        semanticEvidence: "population variance of the supplied values",
        statisticalDefinition: "population-variance",
      })],
      hasSourceQuote: () => false,
      taskText,
    });
    expect(validation.reasons).toEqual([]);
    expect(validation.accepted).toBe(true);
  });

  it("supersedes a failed ratio acquisition only with the exact later retry", () => {
    const candidate = "40%";
    const predicate = "use numerator and denominator from the same displayed record";
    const output = supportedOutput({
      candidate,
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: false,
        collectionCardinality: false,
        coherentRatioGranularity: true,
      },
      support: {
        kind: "deterministic-computation",
        resultIds: ["ratio-source", "ratio-compute"],
        artifactDigests: [DIGEST],
        supersessions: [{ blockerResultId: "ratio-failed", replacementResultId: "ratio-source" }],
        operation: "compute the same-record percentage ratio",
        output: candidate,
        predicate,
      },
    });
    const toolResults = [
      result("ratio-failed", "web_fetch", true, { ok: false, error: "temporary failure" }),
      result("ratio-source", "web_fetch", true, {
        ok: true,
        url: "https://records.example/ratio",
        text: "The record supplies the ratio inputs.",
        artifact: artifact(),
      }),
      artifactRatioComputationResult({
        id: "ratio-compute",
        output: candidate,
        predicate,
      }),
    ];
    const failedCall: CandidateResolutionToolCall = {
      resultId: "ratio-failed",
      name: "web_fetch",
      arguments: { url: "https://records.example/ratio" },
    };
    const validateWith = (replacementUrl: string) => validateCandidateResolution({
      output,
      contract: contract({ coherentRatioGranularity: true }),
      toolResults,
      toolCalls: [failedCall, {
        resultId: "ratio-source",
        name: "web_fetch",
        arguments: { url: replacementUrl },
      }],
      hasSourceQuote: () => false,
      taskText: "What percentage composition does the displayed same-record ratio show?",
    });

    const unrelated = validateWith("https://records.example/unrelated");
    expect(unrelated.reasons).toEqual([]);
    expect(unrelated.accepted).toBe(true);
    expect(unrelated.blockers).toEqual([]);
    expect(unrelated.receipt.support?.supersessions).toEqual([]);

    const exactRetry = validateWith("https://records.example/ratio");
    expect(exactRetry.reasons).toEqual([]);
    expect(exactRetry.accepted).toBe(true);
  });

  it("binds a historical period panel to an executed 10-member computation and distinct vintages", () => {
    const predicate = "region is nonaggregate and every 2001-2010 value is non-null and strictly above 35";
    const panelTools = [
      result("current-release", "web_fetch", true, {
        ok: true,
        url: "https://ledger.example/releases/current",
        title: "Current release",
        text: "Current release vintage 2026-07-13.",
        artifact: artifact(),
      }),
      result("archive-release", "web_fetch", true, {
        ok: true,
        url: "https://ledger.example/releases/archive",
        title: "Archive release",
        text: "Archive release vintage 2011-12-31.",
        artifact: artifact(SECOND_DIGEST),
      }),
      computationResult({
        id: "panel-compute",
        output: "Alpha,Beta",
        predicate,
        requested: 10,
        covered: 10,
        digests: [DIGEST, SECOND_DIGEST],
        matchedExamples: ["Alpha: 10/10"],
        excludedExamples: ["Gamma: first failure 2004"],
        semanticEvidence: "compare every 2001 through 2010 value",
      }),
    ];
    const panelContract: SocietyContract = {
      sourceRepresentation: false,
      completePeriodPanel: true,
      collectionCardinality: false,
      coherentRatioGranularity: false,
      expectedPeriodCount: 10,
    };
    const panelSupport: Record<string, unknown> = {
      kind: "deterministic-computation",
      resultIds: ["current-release", "archive-release", "panel-compute"],
      artifactDigests: [DIGEST, SECOND_DIGEST],
      operation: "filter the complete entity-by-year matrix",
      output: "Alpha,Beta",
      sourceVintage: "2026-07-13",
      comparisonVintage: "2011-12-31",
      vintageResolution: "comparison-no-change",
      predicate,
      requestedMemberCount: 10,
      coveredMemberCount: 10,
    };
    const valid = validateCandidateResolution({
      output: supportedOutput({ candidate: "Alpha,Beta", contract: panelContract, support: panelSupport }),
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 10 }),
      toolResults: panelTools,
      hasSourceQuote: () => false,
      taskText: "Which regions qualified for every year in the period 2001-2010?",
    });
    expect(valid.accepted).toBe(true);

    const closedPeriodGap = validateCandidateResolution({
      output: supportedOutput({ candidate: "Alpha,Beta", contract: panelContract, support: panelSupport }),
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 10 }),
      toolResults: [
        result("older-period-partial", "web_fetch_many", true, {
          ok: false,
          complete: false,
          requested: 1,
          succeeded: 0,
          failed: 1,
          results: [{ ok: false, member: "2001", error: "older exploratory acquisition failed" }],
        }),
        ...panelTools,
      ],
      hasSourceQuote: () => false,
      taskText: "Which regions qualified for every year in the period 2001-2010?",
    });
    expect(closedPeriodGap.reasons).toEqual([]);
    expect(closedPeriodGap.accepted).toBe(true);
    expect(closedPeriodGap.blockers).toEqual([]);

    const currentOnlyComparison = validateCandidateResolution({
      output: supportedOutput({
        candidate: "Alpha,Beta",
        contract: panelContract,
        support: {
          ...panelSupport,
          resultIds: ["current-release", "near-current-release", "panel-compute"],
          comparisonVintage: "2025-07-13",
        },
      }),
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 10 }),
      toolResults: [
        panelTools[0]!,
        result("near-current-release", "web_fetch", true, {
          ok: true,
          url: "https://ledger.example/releases/near-current",
          title: "Prior current release",
          text: "Prior current release vintage 2025-07-13.",
          artifact: artifact(SECOND_DIGEST),
        }),
        panelTools[2]!,
      ],
      hasSourceQuote: () => false,
      taskText: "Which regions qualified for every year in the period 2001-2010?",
    });
    expect(currentOnlyComparison.accepted).toBe(false);
    expect(currentOnlyComparison.reasons).toContain(
      "comparison vintage is later than the requested historical panel",
    );

    const missingResolution = { ...panelSupport };
    delete missingResolution["vintageResolution"];
    const invalid = validateCandidateResolution({
      output: supportedOutput({ candidate: "Alpha,Beta", contract: panelContract, support: missingResolution }),
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 10 }),
      toolResults: panelTools,
      hasSourceQuote: () => false,
      taskText: "Which regions qualified for every year in the period 2001-2010?",
    });
    expect(invalid.accepted).toBe(false);
    expect(invalid.reasons).toContain("historical mutable panel has no contemporaneous or comparison resolution");
  });

  it("rejects one artifact that claims to represent two release vintages", () => {
    const predicate = "every 2001-2010 value is present and passes the requested condition";
    const panelContract: SocietyContract = {
      sourceRepresentation: false,
      completePeriodPanel: true,
      collectionCardinality: false,
      coherentRatioGranularity: false,
      expectedPeriodCount: 10,
    };
    const support = {
      kind: "deterministic-computation",
      resultIds: ["combined-release", "panel-compute"],
      artifactDigests: [DIGEST],
      operation: "compare and filter the complete period matrix",
      output: "Alpha",
      sourceVintage: "2026-07-13",
      comparisonVintage: "2011-12-31",
      vintageResolution: "comparison-no-change",
      predicate,
      requestedMemberCount: 10,
      coveredMemberCount: 10,
    };
    const validation = validateCandidateResolution({
      output: supportedOutput({ candidate: "Alpha", contract: panelContract, support }),
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 10 }),
      toolResults: [
        result("combined-release", "web_fetch", true, {
          ok: true,
          url: "https://ledger.example/releases/combined",
          title: "Combined release note",
          text: "Current vintage 2026-07-13 and archive vintage 2011-12-31.",
          artifact: artifact(),
        }),
        computationResult({
          id: "panel-compute",
          output: "Alpha",
          predicate,
          requested: 10,
          covered: 10,
          digests: [DIGEST],
          semanticEvidence: "compare every 2001 through 2010 value",
        }),
      ],
      hasSourceQuote: () => false,
      taskText: "Which regions qualified for every year in the period 2001-2010?",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("vintage comparison requires two distinct source artifacts");
    expect(validation.reasons).toContain("vintage labels are not bound to two distinct release artifacts");
  });

  it("rejects a current release mislabeled as contemporaneous to a historical panel", () => {
    const predicate = "every requested year is present and above the threshold";
    const support = {
      kind: "deterministic-computation",
      resultIds: ["panel-source", "panel-compute"],
      artifactDigests: [DIGEST],
      operation: "filter the period matrix",
      output: "Alpha",
      sourceVintage: "2026-07-13",
      vintageResolution: "contemporaneous",
      predicate,
      requestedMemberCount: 10,
      coveredMemberCount: 10,
    };
    const output = supportedOutput({
      candidate: "Alpha",
      contract: {
        sourceRepresentation: false,
        completePeriodPanel: true,
        collectionCardinality: false,
        coherentRatioGranularity: false,
        expectedPeriodCount: 10,
      },
      support,
    });
    const validation = validateCandidateResolution({
      output,
      contract: contract({ completePeriodPanel: true, expectedPeriodCount: 10 }),
      toolResults: [
        result("panel-source", "web_fetch", true, {
          ok: true,
          url: "https://publisher.example/panel",
          text: "current release 2026-07-13",
          artifact: artifact(),
        }),
        computationResult({
          id: "panel-compute",
          output: "Alpha",
          predicate,
          requested: 10,
          covered: 10,
          digests: [DIGEST],
          semanticEvidence: "evaluate every year from 2001 through 2010",
        }),
      ],
      hasSourceQuote: () => false,
      taskText: "Which regions qualified for every year in the period 2001-2010?",
    });
    expect(validation.accepted).toBe(false);
    expect(validation.reasons).toContain("claimed contemporaneous vintage is later than the requested historical panel");
  });

  it("emits source-neutral instructions with durable blockers and no answer", () => {
    const instruction = candidateResolutionInstruction({
      contract: contract({ collectionCardinality: true }),
      blockers: [{ resultId: "failed-check", toolName: "shell", kind: "compute", index: 0 }],
      mandatoryAxisCoverage: {
        protocol: "omega-candidate-mandatory-axis-coverage/v1",
        expected: 3,
        expectedKeys: ["member one", "member two", "member three"],
        covered: 2,
        missing: ["member three"],
        exact: false,
        closureStatus: "missing-members",
        minAdditionalBatches: 1,
      },
    });
    expect(instruction).toContain(SOCIETY_CANDIDATE_RESOLUTION_MARKER);
    expect(instruction).toContain("failed-check");
    expect(instruction).toContain("Settled failure diagnostics");
    expect(instruction).toContain("Unrelated failure diagnostics grant no evidence");
    expect(instruction).not.toContain("Outstanding failed compute/coverage/contract receipts");
    expect(instruction).toContain("two host-distinct executable program hashes");
    expect(instruction).toContain("Host-derived mandatory-axis coverage");
    expect(instruction).toContain('"covered":2');
    expect(instruction).toContain('"missing":["member three"]');
    expect(instruction).toContain("authenticated, complete, ordered web_fetch_many batches");
    expect(instruction).toContain("Standalone fetches, partial batches, overlapping effective identities");
    expect(instruction).toContain("not an oracle");

    const ambiguousInstruction = candidateResolutionInstruction({
      contract: contract({ collectionCardinality: true }),
      mandatoryAxisCoverage: {
        protocol: "omega-candidate-mandatory-axis-coverage/v1",
        expected: 2,
        expectedKeys: ["member one", "member two"],
        covered: 2,
        missing: [],
        exact: false,
        closureStatus: "non-authoritative-proof",
        minAdditionalBatches: 0,
      },
    });
    expect(ambiguousInstruction).toContain("another acquisition is not a claimed remedy");
    expect(ambiguousInstruction).toContain("return unresolved");
  });

  it("instructs explicit collections above the batch bound to form a host-derived union", () => {
    const instruction = candidateResolutionInstruction({
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 100,
      }),
      taskText: "Report a total count across each of the 100 pages.",
    });
    expect(instruction).toContain("runtime batch bound of 32");
    expect(instruction).toContain("multiple ordered, non-overlapping web_fetch_many calls");
    expect(instruction).toContain("host will derive one exact union manifest");
    expect(instruction).toContain("model-authored manifest or planned request label has no authority");
  });

  it("instructs historical collections with inclusive predecessor and manifest semantics", () => {
    const instruction = candidateResolutionInstruction({
      contract: contract({
        collectionCardinality: true,
        collectionOutputMode: "aggregate",
        expectedCollectionArity: 2,
      }),
      taskText: "For each year from 2021 to 2022, use the latest revisions in June 2023.",
    });

    expect(instruction).toContain('"selection":"latest-at-or-before"');
    expect(instruction).toContain("timestamp may precede the named period");
    expect(instruction).toContain("Direct and authenticated slot-wrapped acquisitions");
    expect(instruction).toContain("do not reacquire duplicate revisions");
    expect(instruction).toContain("computations over exactly its selected artifacts");
  });
});
