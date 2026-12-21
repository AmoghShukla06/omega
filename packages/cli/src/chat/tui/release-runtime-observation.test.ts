import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRetryingModelProvider,
  modelProviderHttpError,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import {
  createAlphaParityOfficialGraderHandoffRecorder,
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseRecorder,
  createAlphaParityRuntimeComposition,
  type AlphaParityExecutionAttestation,
  type AlphaParityOfficialGraderHandoff,
  type AlphaParityOfficialHarborRuntimeReference,
  OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
} from "@omega/agent-harness/agent";
import {
  TuiReleaseRuntimeObservationLedger,
  instrumentTuiReleaseProviderOperations,
  isTrustedTuiReleaseRuntimeObservation,
  isTuiReleaseRuntimeObservationBoundToExecutionAttestation,
  isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff,
  type TuiConfiguredProviderRoute,
} from "./release-runtime-observation.js";

const GOOGLE_OPENAI_COMPAT_BAD_KEY_BODY = '[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]';
const GOOGLE_OPENAI_COMPAT_NO_KEY_BODY = '[{"error":{"code":400,"message":"Missing or invalid Authorization header.","status":"INVALID_ARGUMENT"}}]';

const {
  consumedOfficialHarborRuntimeReferences,
  hostIssuedOfficialHarborRuntimeReferences,
  observedExecutionAcceptances
} = vi.hoisted(() => ({
  consumedOfficialHarborRuntimeReferences: new WeakSet<object>(),
  hostIssuedOfficialHarborRuntimeReferences: new WeakSet<object>(),
  observedExecutionAcceptances: new WeakMap<object, unknown>(),
}));

vi.mock("@omega/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/core")>()),
  getObservedExecutedSpecAcceptance: (output: object) => observedExecutionAcceptances.get(output),
}));
vi.mock("@omega/bench", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/bench")>()),
  consumeTerminalBenchOfficialHarborRuntimeReference: (
    reference: unknown,
    expected: { readonly taskId: string; readonly taskBindingSha256: string },
  ) => {
    if (
      reference === null ||
      typeof reference !== "object" ||
      !hostIssuedOfficialHarborRuntimeReferences.has(reference)
    ) {
      throw new Error(
        "Official Harbor runtime reference was not issued by a live host capability in this process.",
      );
    }
    if (consumedOfficialHarborRuntimeReferences.has(reference)) {
      throw new Error("Official Harbor runtime reference is single-use for completion handoff.");
    }
    const runtime = reference as {
      readonly taskId?: unknown;
      readonly taskBindingSha256?: unknown;
    };
    if (
      runtime.taskId !== expected.taskId ||
      runtime.taskBindingSha256 !== expected.taskBindingSha256
    ) {
      throw new Error("Official Harbor runtime reference belongs to another release task.");
    }
    consumedOfficialHarborRuntimeReferences.add(reference);
    return reference;
  },
}));

const OBSERVED_VERIFIER_IMAGE_ID = `sha256:${"a".repeat(64)}`;
const OBSERVED_CONTAINER_ID = "b".repeat(64);
const OFFICIAL_TASK_ID = "terminal-bench-2-1-observation-test";
const OFFICIAL_TASK_BINDING_SHA256 = "d".repeat(64);
let officialHarborRuntimeSequence = 0;

afterEach(() => {
  vi.unstubAllEnvs();
});

function route(): TuiConfiguredProviderRoute {
  return {
    backend: "openai",
    provider: "openai",
    providerId: "gpt-5.6-terra",
    model: "gpt-5.6-terra",
    reasoningEffort: "xhigh",
    authMode: "oauth",
    oauthAccountBinding: `sha256:${"a".repeat(64)}`,
  };
}

function request(agentId = "test"): ModelRequest {
  return {
    agent: { id: agentId, name: agentId, instructions: "test", model: "gpt-5.6-terra" },
    messages: [{ role: "user", content: "test" }],
    tools: [],
    modalities: ["text"],
    reasoningEffort: "xhigh",
  };
}

function issuedExecutionAttestation(emptyRequirementEvidence = false): {
  readonly ledger: TuiReleaseRuntimeObservationLedger;
  readonly attestation: AlphaParityExecutionAttestation;
} {
  const releaseAttempt = createAlphaParityReleaseAttempt("smoke");
  const ledger = new TuiReleaseRuntimeObservationLedger({
    route,
    mainAgentId: "test",
    testOnly: false,
    releaseAttempt,
  });
  const composition = createAlphaParityRuntimeComposition().reference;
  const recorder = createAlphaParityReleaseRecorder({ releaseAttempt, composition });
  const output = Object.freeze({
    id: "runtime-observed-smoke-run",
    traceId: "runtime-observed-smoke-trace",
    content: "completed",
  });
  const attemptNonce = "runtime-observed-smoke-attempt";
  const containerNonce = "runtime-observed-smoke-container";
  observedExecutionAcceptances.set(output, Object.freeze({
    runId: output.id,
    traceId: output.traceId,
    runStartedAtMs: 10,
    acceptedAtMs: 40,
    runCompletedAtMs: 50,
    requirementEvidence: emptyRequirementEvidence
      ? Object.freeze([])
      : Object.freeze([Object.freeze({
          requirement: "Reference behavior is available only to the official grader.",
          status: "unverified" as const,
        })]),
    attempt: Object.freeze({
      startedAtMs: 20,
      operations: Object.freeze({ count: 1, commandCount: 1, failedCount: 0 }),
      docker: Object.freeze({
        implementationId: composition.executedVerification.verifierImplementationId,
        attemptNonce,
        completedAtMs: 30,
        containers: Object.freeze([Object.freeze({
          containerId: OBSERVED_CONTAINER_ID,
          imageId: OBSERVED_VERIFIER_IMAGE_ID,
          attemptNonce,
          containerNonce,
          labels: Object.freeze({
            "com.futureagi.omega.executed-verifier": "true",
            "com.futureagi.omega.executed-verifier-attempt": attemptNonce,
            "com.futureagi.omega.executed-verifier-container": containerNonce,
          }),
          workspaceBindHash: "e".repeat(64),
          cleanupIdentity: OBSERVED_CONTAINER_ID,
          cleanupCompletedAtMs: 30,
        })]),
      }),
    }),
  }));

  const completion = recorder.recordCompletedRunCompletion(output as never);
  if (completion.kind !== "executed-unverified") {
    throw new Error(
      `expected an execution attestation, received ${completion.kind}${
        completion.kind === "withheld" ? ` [${completion.failureCode}]` : ""
      }`,
    );
  }
  return { ledger, attestation: completion.attestation };
}

function officialHarborRuntimeReference(): AlphaParityOfficialHarborRuntimeReference {
  officialHarborRuntimeSequence += 1;
  const suffix = String(officialHarborRuntimeSequence);
  const body = {
    protocol: OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    trialName: `official-observation-trial-${suffix}`,
    taskId: OFFICIAL_TASK_ID,
    taskBindingSha256: OFFICIAL_TASK_BINDING_SHA256,
    containerId: createHash("sha256").update(`container:${suffix}`).digest("hex"),
    containerName: `harbor-main-${suffix}`,
    imageId: `sha256:${createHash("sha256").update(`image:${suffix}`).digest("hex")}`,
    composeProject: `harbor-project-${suffix}`,
    composeService: "main" as const,
    networkMode: `harbor-network-${suffix}`,
    dockerExecutableSha256: createHash("sha256").update(`docker:${suffix}`).digest("hex"),
  };
  const runtimeBindingSha256 = createHash("sha256").update([
    body.protocol,
    body.trialName,
    body.taskId,
    body.taskBindingSha256,
    body.containerId,
    body.containerName,
    body.imageId,
    body.composeProject,
    body.composeService,
    body.networkMode,
    body.dockerExecutableSha256,
  ].join("\0"), "utf8").digest("hex");
  return Object.freeze({ ...body, runtimeBindingSha256 });
}

function hostIssuedOfficialHarborRuntimeReference():
  AlphaParityOfficialHarborRuntimeReference {
  const reference = officialHarborRuntimeReference();
  hostIssuedOfficialHarborRuntimeReferences.add(reference);
  return reference;
}

function issuedOfficialGraderHandoff(): {
  readonly ledger: TuiReleaseRuntimeObservationLedger;
  readonly handoff: AlphaParityOfficialGraderHandoff;
  readonly runtime: AlphaParityOfficialHarborRuntimeReference;
} {
  vi.stubEnv("TUI_SIM_RELEASE_TASK_ID", OFFICIAL_TASK_ID);
  vi.stubEnv("TUI_SIM_RELEASE_TASK_BINDING_SHA256", OFFICIAL_TASK_BINDING_SHA256);
  const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
  const ledger = new TuiReleaseRuntimeObservationLedger({
    route,
    mainAgentId: "test",
    testOnly: false,
    releaseAttempt,
  });
  const runtime = hostIssuedOfficialHarborRuntimeReference();
  const recorder = createAlphaParityOfficialGraderHandoffRecorder({
    releaseAttempt,
    composition: createAlphaParityRuntimeComposition().reference,
    officialHarborRuntime: runtime,
  });
  const runId = `official-observation-run-${officialHarborRuntimeSequence}`;
  const handoff = recorder.recordCompletedRun(Object.freeze({
    id: runId,
    traceId: `${runId}-trace`,
    content: "completed",
    metadata: Object.freeze({
      adversarialVerification: Object.freeze({
        status: "deferred_to_official_grader",
        authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "not-run",
        capability: "isolated_source_dependencies",
      }),
    }),
  }) as never);
  if (handoff === undefined) {
    throw new Error(`expected an official grader handoff [${recorder.getLastFailureCode() ?? "unknown"}]`);
  }
  return { ledger, handoff, runtime };
}

describe("TuiReleaseRuntimeObservationLedger", () => {
  it("rejects a second benchmark trial before it can produce another controller run", () => {
    const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: false });

    expect(ledger.beginBenchmarkTrial()).toBe(1);
    expect(() => ledger.beginBenchmarkTrial()).toThrow("exactly one benchmark trial");
    expect(ledger.snapshot().benchmarkTrials).toBe(1);
  });

  it("rejects runtime and provider activity before the single benchmark trial starts", async () => {
    const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: false });
    const provider = instrumentTuiReleaseProviderOperations({
      id: "gpt-5.6-terra",
      supports: ["text"],
      async generate() {
        return { content: "unreachable" };
      },
    }, ledger);

    expect(() => ledger.beginRuntimeRun()).toThrow("require the benchmark trial");
    await expect(provider.generate(request())).rejects.toThrow("require the benchmark trial");
    expect(ledger.snapshot().providerOperations.attemptCount).toBe(0);
  });

  it("keeps the provider's route declaration (copyProviderCapabilities), so the chat prices a release-mode turn by its route (MA-N6-b, re-check L-3)", () => {
    const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: false });
    const declared = { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" };
    const provider = instrumentTuiReleaseProviderOperations({
      id: "gpt-5.6-terra",
      supports: ["text"],
      route: declared,
      async generate() {
        return { content: "unreachable" };
      },
    }, ledger);

    expect(provider.route).toBe(declared);
  });

  it("records every physical retry attempt and preserves model-visible replay semantics", async () => {
    let now = 10;
    let attempts = 0;
    const ledger = new TuiReleaseRuntimeObservationLedger({
      route,
      mainAgentId: "test",
      testOnly: false,
      monotonicNowMs: () => now,
    });
    ledger.beginBenchmarkTrial();
    const physical: ModelProvider = {
      id: "gpt-5.6-terra",
      supports: ["text"],
      generate: async () => ({ content: "unused" }),
      async *stream(): AsyncIterable<ModelStreamEvent> {
        attempts += 1;
        if (attempts === 1) {
          now = 50;
          throw Object.assign(new Error("hidden transport detail"), {
            code: "ECONNRESET",
            replaySafe: true,
          });
        }
        yield { kind: "model.stream.started" };
        now = 100;
        yield { kind: "model.stream.delta", content: "visible" };
        now = 120;
        yield { kind: "model.stream.completed", response: { content: "visible" } };
      },
    };
    const observedPhysical = instrumentTuiReleaseProviderOperations(physical, ledger);
    const retrying = createRetryingModelProvider(observedPhysical, {
      maxRetries: 1,
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: async () => undefined,
    });

    for await (const _event of retrying.stream!(request())) {
      // Drain the same physical stream boundary the runtime consumes.
    }
    const observation = ledger.snapshot();

    expect(attempts).toBe(2);
    expect(observation.providerOperations).toMatchObject({
      attemptCount: 2,
      successfulAttemptCount: 1,
      promotionalSuccessfulAttemptCount: 1,
      attempts: [
        {
          attemptIndex: 1,
          startedMonotonicMs: 10,
          endedMonotonicMs: 50,
          durationMs: 40,
          outcome: { status: "failure", failureClass: "transport", modelVisibleOutput: false },
        },
        {
          attemptIndex: 2,
          startedMonotonicMs: 50,
          endedMonotonicMs: 120,
          durationMs: 70,
          outcome: { status: "success", modelVisibleOutput: true },
        },
      ],
    });
    expect(observation.providerOperations.attempts.map((attempt) => ({
      operationIndex: attempt.operationIndex,
      attemptInOperation: attempt.attemptInOperation,
    }))).toEqual([
      { operationIndex: 1, attemptInOperation: 1 },
      { operationIndex: 1, attemptInOperation: 2 },
    ]);
    expect(JSON.stringify(observation)).not.toContain("hidden transport detail");
  });

  it.each(["API_KEY_INVALID", "API_KEY_EXPIRED"] as const)(
    "classifies Google's %s response as authentication",
    async (reason) => {
      const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: true });
      ledger.beginBenchmarkTrial();
      const provider = instrumentTuiReleaseProviderOperations({
        id: "gpt-5.6-terra",
        supports: ["text"],
        async generate() {
          throw Object.assign(new Error("400 INVALID_ARGUMENT"), {
            status: 400,
            details: [{ reason }],
          });
        },
      }, ledger);

      await expect(provider.generate(request())).rejects.toThrow("400 INVALID_ARGUMENT");
      expect(ledger.snapshot().providerOperations.attempts[0]?.outcome).toMatchObject({
        status: "failure",
        failureClass: "authentication",
      });
    },
  );

  describe("Google's OpenAI-compatible bad-key 400", () => {
    // The endpoint sends these bodies with no API_KEY_INVALID reason; the error is built as the provider builds it.
    const httpError = (body: string) => modelProviderHttpError("gemini-3-flash", new Response(body, { status: 400 }));
    const badKeyError = () => httpError(GOOGLE_OPENAI_COMPAT_BAD_KEY_BODY);

    it.each([
      ["a bad or empty key", GOOGLE_OPENAI_COMPAT_BAD_KEY_BODY, "Please pass a valid API key"],
      ["no key", GOOGLE_OPENAI_COMPAT_NO_KEY_BODY, "Missing or invalid Authorization header"],
    ])("classifies the non-streaming response for %s as authentication", async (_label, body, text) => {
      const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: true });
      ledger.beginBenchmarkTrial();
      const provider = instrumentTuiReleaseProviderOperations({
        id: "gemini-3-flash",
        supports: ["text"],
        async generate() {
          throw await httpError(body);
        },
      }, ledger);

      await expect(provider.generate(request())).rejects.toThrow(text);
      expect(ledger.snapshot().providerOperations.attempts[0]?.outcome).toMatchObject({
        status: "failure",
        failureClass: "authentication",
      });
    });

    it("classifies the streaming response as authentication", async () => {
      const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: true });
      ledger.beginBenchmarkTrial();
      const provider = instrumentTuiReleaseProviderOperations({
        id: "gemini-3-flash",
        supports: ["text"],
        async generate() {
          return { content: "unused" };
        },
        async *stream(): AsyncIterable<ModelStreamEvent> {
          throw await badKeyError();
        },
      }, ledger);

      await expect((async () => {
        for await (const _event of provider.stream!(request())) {
          // Drain the stream so the failure reaches the ledger.
        }
      })()).rejects.toThrow("Please pass a valid API key");
      expect(ledger.snapshot().providerOperations.attempts[0]?.outcome).toMatchObject({
        status: "failure",
        failureClass: "authentication",
      });
    });

    it("keeps another provider's 400 without the key phrase as a provider failure", async () => {
      const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: true });
      ledger.beginBenchmarkTrial();
      const provider = instrumentTuiReleaseProviderOperations({
        id: "gpt-5.6-terra",
        supports: ["text"],
        async generate() {
          throw await modelProviderHttpError("gpt-5.6-terra", new Response(
            '{"error":{"message":"Invalid value for model","type":"invalid_request_error"}}',
            { status: 400 },
          ));
        },
      }, ledger);

      await expect(provider.generate(request())).rejects.toThrow("Invalid value for model");
      expect(ledger.snapshot().providerOperations.attempts[0]?.outcome).toMatchObject({
        status: "failure",
        failureClass: "provider",
      });
    });
  });

  it("keeps a plain 400 provider response as a provider failure", async () => {
    const ledger = new TuiReleaseRuntimeObservationLedger({ route, mainAgentId: "test", testOnly: true });
    ledger.beginBenchmarkTrial();
    const provider = instrumentTuiReleaseProviderOperations({
      id: "gpt-5.6-terra",
      supports: ["text"],
      async generate() {
        throw Object.assign(new Error("400 INVALID_ARGUMENT"), { status: 400 });
      },
    }, ledger);

    await expect(provider.generate(request())).rejects.toThrow("400 INVALID_ARGUMENT");
    expect(ledger.snapshot().providerOperations.attempts[0]?.outcome).toMatchObject({
      status: "failure",
      failureClass: "provider",
    });
  });

  it("accounts organ calls without binding them to completed main turns", async () => {
    let now = 10;
    const ledger = new TuiReleaseRuntimeObservationLedger({
      route,
      mainAgentId: "test",
      testOnly: false,
      monotonicNowMs: () => now,
    });
    ledger.beginBenchmarkTrial();
    const runtimeRun = ledger.beginRuntimeRun();
    const provider = instrumentTuiReleaseProviderOperations({
      id: "gpt-5.6-terra",
      supports: ["text"],
      async generate() {
        now += 10;
        return { content: "visible" };
      },
    }, ledger);

    await provider.generate(request());
    ledger.recordCompletedModelTurn(runtimeRun, 0);
    await provider.generate(request("harness-metacognition"));

    const observation = ledger.snapshot();
    expect(observation).toMatchObject({
      completedModelTurns: 1,
      maxCompletedModelTurnIndex: 1,
      providerOperations: {
        attemptCount: 2,
        successfulAttemptCount: 2,
        attempts: [
          { role: "main-turn", modelTurnIndex: 1 },
          { role: "organ" },
        ],
      },
    });
    expect(observation.providerOperations.attempts[1]).not.toHaveProperty("modelTurnIndex");
  });

  it("binds the immutable route at operation start even when live configuration changes mid-run", async () => {
    let liveRoute = route();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const ledger = new TuiReleaseRuntimeObservationLedger({
      route: () => liveRoute,
      mainAgentId: "test",
      testOnly: false,
      monotonicNowMs: () => 1,
    });
    ledger.beginBenchmarkTrial();
    const provider = instrumentTuiReleaseProviderOperations({
      id: "gpt-5.6-terra",
      supports: ["text"],
      async generate() {
        await pending;
        return { content: "done" };
      },
    }, ledger);

    const operation = provider.generate(request());
    const { oauthAccountBinding: _binding, ...routeWithoutBinding } = route();
    liveRoute = {
      ...routeWithoutBinding,
      backend: "anthropic",
      provider: "anthropic",
      providerId: "claude",
      model: "claude",
      reasoningEffort: "low",
      authMode: "apiKey",
    };
    finish();
    await operation;

    expect(ledger.snapshot().providerOperations.attempts[0]?.configured).toEqual(route());
  });

  it("reports observed turns and a terminal operation beyond the normal cap without accepting supplied maxima", () => {
    let now = 0;
    const ledger = new TuiReleaseRuntimeObservationLedger({
      route,
      mainAgentId: "test",
      testOnly: true,
      monotonicNowMs: () => now,
    });
    ledger.beginBenchmarkTrial();
    const run = ledger.beginRuntimeRun();
    for (let turn = 0; turn < 18; turn += 1) ledger.recordCompletedModelTurn(run, turn);
    ledger.recordToolPlan(run, [{ id: "slow-terminal", name: "terminal_exec", arguments: {} }]);
    now = 60_001;
    ledger.recordCompletedTool(run, { id: "slow-terminal", name: "terminal_exec" });

    expect(ledger.snapshot()).toMatchObject({
      completedModelTurns: 18,
      maxCompletedModelTurnIndex: 18,
      completedToolOperations: 1,
      maxCompletedToolDurationMs: 60_001,
      completedTerminalToolOperations: 1,
      maxCompletedTerminalToolDurationMs: 60_001,
      completedProviderOperations: 0,
      maxCompletedProviderOperationDurationMs: 0,
    });
  });

  it("binds a runtime-issued execution attestation without changing the strict receipt path", () => {
    const { ledger, attestation } = issuedExecutionAttestation();

    ledger.bindCompletedExecutionAttestation(attestation);
    const observation = ledger.snapshot();

    expect(observation.receiptBinding).toBeUndefined();
    expect(observation.executionAttestationBinding).toEqual({
      protocol: "omega-tui-release-execution-attestation-binding/v1",
      releaseProtocol: attestation.release.protocol,
      releaseTarget: attestation.release.target,
      releaseAttemptId: attestation.release.attemptId,
      releaseTaskBindingSha256: attestation.release.taskBindingSha256,
      runId: attestation.run.runId,
      taskId: attestation.run.taskId,
      taskAttemptId: attestation.run.taskAttemptId,
      executionFingerprint: attestation.executionFingerprint,
    });
    expect(isTrustedTuiReleaseRuntimeObservation(observation)).toBe(true);
    expect(isTuiReleaseRuntimeObservationBoundToExecutionAttestation(observation, attestation)).toBe(true);
  });

  it("binds the exact runtime-issued identity when no public requirement records were emitted", () => {
    const { ledger, attestation } = issuedExecutionAttestation(true);

    expect(attestation.verifier.result).toMatchObject({
      status: "unverified",
      withheldReason: "no_public_requirement_evidence",
      requirementEvidence: [],
    });
    ledger.bindCompletedExecutionAttestation(attestation);
    const observation = ledger.snapshot();
    expect(isTrustedTuiReleaseRuntimeObservation(observation)).toBe(true);
    expect(isTuiReleaseRuntimeObservationBoundToExecutionAttestation(observation, attestation)).toBe(true);
  });

  it("rejects forged and copied execution attestations while retaining only the exact issued identity", () => {
    const { ledger, attestation } = issuedExecutionAttestation();
    const copied = { ...attestation } as AlphaParityExecutionAttestation;
    const archived = JSON.parse(JSON.stringify(attestation)) as AlphaParityExecutionAttestation;

    expect(() => ledger.bindCompletedExecutionAttestation(copied)).toThrow("exact attestation issued");
    expect(() => ledger.bindCompletedExecutionAttestation(archived)).toThrow("exact attestation issued");

    ledger.bindCompletedExecutionAttestation(attestation);
    const observation = ledger.snapshot();
    expect(isTuiReleaseRuntimeObservationBoundToExecutionAttestation(observation, copied)).toBe(false);
    expect(isTuiReleaseRuntimeObservationBoundToExecutionAttestation(observation, archived)).toBe(false);
  });

  it("rejects an execution attestation issued for another release attempt", () => {
    const issued = issuedExecutionAttestation();
    const otherLedger = new TuiReleaseRuntimeObservationLedger({
      route,
      mainAgentId: "test",
      testOnly: false,
      releaseAttempt: createAlphaParityReleaseAttempt("smoke"),
    });

    expect(() => otherLedger.bindCompletedExecutionAttestation(issued.attestation))
      .toThrow("not bound to this release attempt");

    issued.ledger.bindCompletedExecutionAttestation(issued.attestation);
    expect(isTuiReleaseRuntimeObservationBoundToExecutionAttestation(
      issued.ledger.snapshot(),
      issued.attestation,
    )).toBe(true);
  });

  it("binds and snapshots the exact runtime-issued official grader handoff", () => {
    const { ledger, handoff, runtime } = issuedOfficialGraderHandoff();

    ledger.bindCompletedOfficialGraderHandoff(handoff);
    const observation = ledger.snapshot();

    expect(observation.receiptBinding).toBeUndefined();
    expect(observation.executionAttestationBinding).toBeUndefined();
    expect(observation.officialGraderHandoffBinding).toEqual({
      protocol: "omega-tui-release-official-grader-handoff-binding/v1",
      releaseProtocol: handoff.release.protocol,
      releaseTarget: handoff.release.target,
      releaseAttemptId: handoff.release.attemptId,
      releaseTaskBindingSha256: handoff.release.taskBindingSha256,
      runId: handoff.run.runId,
      taskId: handoff.run.taskId,
      taskAttemptId: handoff.run.taskAttemptId,
      handoffFingerprint: handoff.handoffFingerprint,
      trialName: runtime.trialName,
      runtimeBindingSha256: runtime.runtimeBindingSha256,
    });
    expect(isTrustedTuiReleaseRuntimeObservation(observation)).toBe(true);
    expect(isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff(
      observation,
      handoff,
    )).toBe(true);
  });

  it("rejects forged, copied, archived, and wrong-release official grader handoffs", () => {
    const issued = issuedOfficialGraderHandoff();
    const copied = Object.freeze({ ...issued.handoff }) as AlphaParityOfficialGraderHandoff;
    const forged = Object.freeze({
      ...issued.handoff,
      handoffFingerprint: "f".repeat(64),
    }) as AlphaParityOfficialGraderHandoff;
    const archived = JSON.parse(JSON.stringify(issued.handoff)) as AlphaParityOfficialGraderHandoff;

    expect(() => issued.ledger.bindCompletedOfficialGraderHandoff(copied))
      .toThrow("exact handoff issued");
    expect(() => issued.ledger.bindCompletedOfficialGraderHandoff(forged))
      .toThrow("exact handoff issued");
    expect(() => issued.ledger.bindCompletedOfficialGraderHandoff(archived))
      .toThrow("exact handoff issued");

    const otherAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
    const otherLedger = new TuiReleaseRuntimeObservationLedger({
      route,
      mainAgentId: "test",
      testOnly: false,
      releaseAttempt: otherAttempt,
    });
    expect(() => otherLedger.bindCompletedOfficialGraderHandoff(issued.handoff))
      .toThrow("not bound to this release attempt");

    issued.ledger.bindCompletedOfficialGraderHandoff(issued.handoff);
    expect(isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff(
      issued.ledger.snapshot(),
      issued.handoff,
    )).toBe(true);
  });

  it("cannot manufacture a trusted handoff from an archival Harbor runtime reference", () => {
    vi.stubEnv("TUI_SIM_RELEASE_TASK_ID", OFFICIAL_TASK_ID);
    vi.stubEnv("TUI_SIM_RELEASE_TASK_BINDING_SHA256", OFFICIAL_TASK_BINDING_SHA256);
    const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
    const ledger = new TuiReleaseRuntimeObservationLedger({
      route,
      mainAgentId: "test",
      testOnly: false,
      releaseAttempt,
    });
    const manufactured = Object.freeze(JSON.parse(JSON.stringify(
      officialHarborRuntimeReference(),
    ))) as AlphaParityOfficialHarborRuntimeReference;

    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt,
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime: manufactured,
    })).toThrow("not issued by a live host capability");
    expect(() => ledger.snapshot()).toThrow(
      "must bind exactly one completed receipt, execution attestation, or official grader handoff",
    );
  });

  it("requires exactly one release evidence kind and rejects a second binding", () => {
    const issued = issuedOfficialGraderHandoff();
    const attested = issuedExecutionAttestation();

    expect(() => issued.ledger.snapshot()).toThrow(
      "must bind exactly one completed receipt, execution attestation, or official grader handoff",
    );
    issued.ledger.bindCompletedOfficialGraderHandoff(issued.handoff);
    expect(() => issued.ledger.bindCompletedOfficialGraderHandoff(issued.handoff))
      .toThrow("already bound to completed execution evidence");
    expect(() => issued.ledger.bindCompletedExecutionAttestation(attested.attestation))
      .toThrow("already bound to completed execution evidence");
    expect(issued.ledger.snapshot().officialGraderHandoffBinding).toBeDefined();
  });

  it("trusts only the exact observation and handoff identities captured at snapshot", () => {
    const { ledger, handoff } = issuedOfficialGraderHandoff();
    const copiedHandoff = Object.freeze({ ...handoff }) as AlphaParityOfficialGraderHandoff;
    ledger.bindCompletedOfficialGraderHandoff(handoff);
    const observation = ledger.snapshot();
    const copiedObservation = { ...observation };
    const archivedObservation = JSON.parse(JSON.stringify(observation));

    expect(isTrustedTuiReleaseRuntimeObservation(observation)).toBe(true);
    expect(isTrustedTuiReleaseRuntimeObservation(copiedObservation)).toBe(false);
    expect(isTrustedTuiReleaseRuntimeObservation(archivedObservation)).toBe(false);
    expect(isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff(
      observation,
      handoff,
    )).toBe(true);
    expect(isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff(
      observation,
      copiedHandoff,
    )).toBe(false);
    expect(isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff(
      copiedObservation as never,
      handoff,
    )).toBe(false);
  });
});
