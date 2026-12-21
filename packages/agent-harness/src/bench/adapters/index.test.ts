import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  getObservedExecutedSpecAcceptance,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunOutput
} from "@omega/core";
import { createHarnessAgent } from "../../agent/create-harness-agent.js";
import {
  alphaParityReceiptToJson,
  assertAlphaParityReceipt,
  assertAlphaParityReleaseAttemptReceipt,
  claimAlphaParityReleaseAttempt,
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseAgent,
  isAlphaParityReceipt
} from "../../agent/alpha-parity-receipt.js";
import { alphaParityProfile } from "../../agent/profiles.js";
import {
  OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
} from "../../agent/runtime-composition.js";
import {
  OMEGA_HARNESS_DIRECT_VERIFIER_IMAGE,
  createWiredBench
} from "./index.js";

const tempRoots: string[] = [];
const dockerLive = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 &&
  spawnSync("docker", ["image", "inspect", OMEGA_HARNESS_DIRECT_VERIFIER_IMAGE], {
    stdio: "ignore"
  }).status === 0;

function liveVerifierContainerIds(): readonly string[] {
  const result = spawnSync(
    "docker",
    ["ps", "--all", "--quiet", "--filter", "label=com.futureagi.omega.executed-verifier"],
    { encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error(`unable to inspect executed verifier residue: ${result.stderr || result.stdout}`);
  }
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean).sort();
}

function liveDockerContainerIds(): readonly string[] {
  const result = spawnSync("docker", ["ps", "--all", "--quiet"], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`unable to inspect Docker container set: ${result.stderr || result.stdout}`);
  }
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean).sort();
}

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function alphaVerifierProvider(requests: ModelRequest[]): ModelProvider {
  const mechanism = "Run `cat` with input `unchanged`; it must output `unchanged`.";
  return {
    id: "adapter-alpha-verifier",
    supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      const extraction = request.messages.some(
        (message) => typeof message.content === "string" &&
          message.content.includes("verification-contract extractor")
      );
      if (extraction) {
        return {
          content: JSON.stringify({
            deliverables: [],
            statedCheck: null,
            properties: [{
              kind: "io_example",
              driver: "cat",
              input: "unchanged",
              expectedOutput: "unchanged"
            }],
            requiredMechanisms: [mechanism],
            mechanismGroundings: [{ mechanism, check: { kind: "property", index: 0 } }],
            sizeLimits: []
          })
        };
      }
      return { content: "unchanged" };
    }
  };
}

describe.sequential("benchmark adapter verifier isolation policy", () => {
  it.each([
    ["smoke"],
    ["coding-local"],
    ["toolcall"],
    ["tb2"]
  ])(
    "makes %s fail closed when isolated executed verification is unavailable",
    (benchId) => {
      const harness = createWiredBench(benchId).harness;
      expect(harness.executedVerificationIsolationPolicy).toBe("block");
      expect(harness.executedVerifierSandboxFor).toBeTypeOf("function");
      expect(harness).not.toHaveProperty("executedVerifierImplementationId");
    }
  );

  it.skipIf(!dockerLive)(
    "runs a supported smoke alpha task through a real isolated executed verifier",
    async () => {
      const wired = createWiredBench("smoke");
      const descriptor = (await wired.adapter.listTasks({ taskIds: ["executed-cat"] }))[0]!;
      const root = tempRoot("harness-adapter-alpha-smoke-");
      const prepared = await wired.adapter.prepare(descriptor, {
        runId: "adapter-alpha-smoke",
        trialIndex: 0,
        workdirRoot: root
      });
      const traceFile = join(root, "trace.jsonl");
      const requests: ModelRequest[] = [];
      const verifierContainersBefore = liveVerifierContainerIds();
      const dockerContainersBefore = liveDockerContainerIds();
      const releaseAttempt = createAlphaParityReleaseAttempt("smoke");
      const harness = createAlphaParityReleaseAgent({
        releaseAttempt,
        provider: alphaVerifierProvider(requests),
      });
      expect(harness.composition.executedVerification.verifierImplementationId).toBe(
        OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      );
      const result = await harness.runTask({
        ...prepared.input,
        metadata: { benchId: "smoke", traceFile }
      });

      expect(result.status, JSON.stringify(result)).toBe("completed");
      expect(result.preflight).toBeUndefined();
      const trace = readFileSync(traceFile, "utf8");
      expect(result.alphaParityReceipt).toBeDefined();
      assertAlphaParityReceipt(result.alphaParityReceipt);
      claimAlphaParityReleaseAttempt(releaseAttempt, "observation");
      expect(assertAlphaParityReleaseAttemptReceipt(
        releaseAttempt,
        result.alphaParityReceipt,
      )).toBe(result.alphaParityReceipt.release);
      const otherAttempt = createAlphaParityReleaseAttempt("smoke");
      claimAlphaParityReleaseAttempt(otherAttempt, "agent");
      claimAlphaParityReleaseAttempt(otherAttempt, "observation");
      expect(() => assertAlphaParityReleaseAttemptReceipt(
        otherAttempt,
        result.alphaParityReceipt!,
      )).toThrow("not bound to this release attempt");
      expect(isAlphaParityReceipt(result.alphaParityReceipt)).toBe(true);
      const archivedReceipt = JSON.parse(alphaParityReceiptToJson(result.alphaParityReceipt));
      const copiedReceipt = Object.assign({}, result.alphaParityReceipt, {
        [Object.getOwnPropertySymbols(result.alphaParityReceipt)[0]!]: true
      });
      expect(isAlphaParityReceipt(archivedReceipt)).toBe(false);
      expect(isAlphaParityReceipt(copiedReceipt)).toBe(false);
      expect(result.alphaParityReceipt!.verifier.isolation).toMatchObject({
        implementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION,
        containerId: result.alphaParityReceipt!.verifier.cleanup.identity
      });
      expect(result.alphaParityReceipt!.verifier.isolation.imageId).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(result.alphaParityReceipt!.verifier.isolation.containerId).toMatch(/^[a-f0-9]{64}$/);
      expect(result.alphaParityReceipt!.verifier.isolation.attemptNonce).toBe(
        result.alphaParityReceipt!.verifier.attemptId
      );
      expect(result.alphaParityReceipt!.verifier.isolation.labels).toMatchObject({
        "com.futureagi.omega.executed-verifier": "true",
        "com.futureagi.omega.executed-verifier-attempt": result.alphaParityReceipt!.verifier.attemptId,
        "com.futureagi.omega.executed-verifier-container":
          result.alphaParityReceipt!.verifier.isolation.containerNonce
      });
      expect(result.alphaParityReceipt!.verifier.isolation.workspaceBindHash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.alphaParityReceipt!.verifier.cleanup).toMatchObject({
        identity: result.alphaParityReceipt!.verifier.isolation.containerId,
        outcome: "completed"
      });
      const exactOutput = result.transcriptRef as RunOutput;
      const coreObservation = getObservedExecutedSpecAcceptance(exactOutput);
      expect(coreObservation).toBeDefined();
      expect(Object.isFrozen(coreObservation)).toBe(true);
      expect(getObservedExecutedSpecAcceptance({ ...exactOutput })).toBeUndefined();
      expect(getObservedExecutedSpecAcceptance(
        JSON.parse(JSON.stringify(exactOutput)) as RunOutput
      )).toBeUndefined();
      expect(requests.length).toBeGreaterThanOrEqual(2);
      expect(trace).toContain('"verifierMode":"executed_spec"');
      expect(trace).toContain('"status":"verified"');
      expect(trace).not.toContain('"verificationStatus":"unavailable"');
      expect(liveVerifierContainerIds()).toEqual(verifierContainersBefore);
      expect(liveDockerContainerIds()).toEqual(dockerContainersBefore);
      const reused = await harness.runTask({
        ...prepared.input,
        metadata: { benchId: "smoke", traceFile }
      });
      expect(reused.status).toBe("failed");
      expect(reused.error).toContain("single-use");
    },
    60_000
  );

  it("rejects a smoke workspace containing task-private fixtures before model work", async () => {
    const wired = createWiredBench("smoke");
    const descriptor = (await wired.adapter.listTasks({ taskIds: ["executed-cat"] }))[0]!;
    const root = tempRoot("harness-adapter-alpha-private-fixture-");
    const prepared = await wired.adapter.prepare(descriptor, {
      runId: "adapter-alpha-private-fixture",
      trialIndex: 0,
      workdirRoot: root
    });
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "hidden-check.txt"), "private\n");
    mkdirSync(join(root, "solution"), { recursive: true });
    writeFileSync(join(root, "solution", "reference.txt"), "private\n");
    let modelCalls = 0;

    const result = await createHarnessAgent({
      profile: alphaParityProfile(),
      provider: {
        id: "private-fixture-no-model",
        supports: ["text"],
        async generate() {
          modelCalls += 1;
          return { content: "must not run" };
        }
      },
      ...wired.harness,
      sandboxKind: "local"
    }).runTask({
      ...prepared.input,
      metadata: { benchId: "smoke" }
    });

    expect(result.preflight?.reason).toBe("smoke-workspace-not-pristine");
    expect(result.turns).toBe(0);
    expect(modelCalls).toBe(0);
  });

  it("returns a typed unsupported-shape preflight before coding model work", async () => {
    const wired = createWiredBench("coding-local");
    const descriptor = (await wired.adapter.listTasks({ limit: 1 }))[0]!;
    const root = tempRoot("harness-adapter-alpha-unsupported-");
    const prepared = await wired.adapter.prepare(descriptor, {
      runId: "adapter-alpha-unsupported",
      trialIndex: 0,
      workdirRoot: root
    });
    let modelCalls = 0;
    const provider: ModelProvider = {
      id: "unsupported-shape-no-model",
      supports: ["text"],
      async generate() {
        modelCalls += 1;
        return { content: "must not run" };
      }
    };

    const result = await createHarnessAgent({
      profile: alphaParityProfile(),
      provider,
      ...wired.harness,
      sandboxKind: "local"
    }).runTask({
      ...prepared.input,
      metadata: { benchId: "coding-local" }
    });

    expect(result.status).toBe("failed");
    expect(result.preflight).toEqual({
      stage: "executed_verification",
      status: "inconclusive",
      code: "omega-agent-harness-executed-verification-preflight/v1",
      reason: "coding-local-verifier-shape-unsupported"
    });
    expect(result.turns).toBe(0);
    expect(modelCalls).toBe(0);
  });
});
