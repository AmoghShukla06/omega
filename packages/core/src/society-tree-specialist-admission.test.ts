import { afterEach, describe, expect, it, vi } from "vitest";
import { runSocietyTree, createMockDecompositionProvider, type Charter } from "./society-tree.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { InMemorySpecialistRegistry } from "./specialist-admission.js";

const NOW = "2026-10-02T00:00:00.000Z";
const candidates = [
  { id: "a", name: "A", capabilities: "research explore" },
  { id: "b", name: "B", capabilities: "implement" },
  { id: "c", name: "C", capabilities: "review" },
];
const charter: Charter = { goal: "Inspect independent evidence", successCriteria: ["done"],
  budget: { steps: 4, depthRemaining: 2 }, authorityScope: ["inspect"] };
const lanes = [
  { id: "inspect", objective: "Inspect evidence", role: "explore" as const, dependsOn: [], successCriterion: "inspected" },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** The root's own lane returns nothing, so the root struggles and grows an add-specialist helper. */
function strugglingRoot(helperArtifact: string) {
  return {
    decompositionProvider: createMockDecompositionProvider(lanes),
    maxPeerRounds: 0,
    workerExecutor: async ({ societyId }: { readonly societyId: string }) => societyId === "root" ? "" : helperArtifact,
  };
}

afterEach(() => vi.useRealTimers());

describe("runSocietyTree specialist admission: cancellation and deadline", () => {
  it.each(["proofChecks", "execute"] as const)("cancels a pending %s promptly with no late ledger or registry write", async (phase) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const started = deferred<void>();
    const released = deferred<void>();
    const ledger = createPromotionLedger(() => NOW);
    const registry = new InMemorySpecialistRegistry();
    let proofSignal: AbortSignal | undefined;
    const run = runSocietyTree(charter, candidates, { societyId: "root" }, {
      signal: controller.signal,
      runtimeOptions: strugglingRoot("helper evidence"),
      specialistAdmission: { ledger, registry,
        proofChecks: async (context) => {
          proofSignal = context.signal;
          if (phase === "proofChecks") { started.resolve(); await released.promise; }
          return [{ id: "duty", command: "check" }];
        },
        execute: async () => {
          if (phase === "execute") { started.resolve(); await released.promise; }
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
    });
    await started.promise;
    const outcome = run.then(() => "resolved", (error: Error) => error.name);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([outcome, Promise.resolve("still pending")])).toBe("AbortError");
    expect(proofSignal?.aborted).toBe(true);
    // The proof work finishing after the abort must not admit anything.
    released.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.list()).toEqual([]);
    expect(registry.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["proofChecks", "execute"] as const)("bounds a pending %s by the tree deadline and drops the unadmitted helper", async (phase) => {
    vi.useFakeTimers();
    const started = deferred<void>();
    const released = deferred<void>();
    const ledger = createPromotionLedger(() => NOW);
    const registry = new InMemorySpecialistRegistry();
    const run = runSocietyTree(charter, candidates, { societyId: "root" }, {
      maxWallClockMs: 100,
      runtimeOptions: strugglingRoot("helper evidence"),
      specialistAdmission: { ledger, registry,
        proofChecks: async () => {
          if (phase === "proofChecks") { started.resolve(); await released.promise; }
          return [{ id: "duty", command: "check" }];
        },
        execute: async () => {
          if (phase === "execute") { started.resolve(); await released.promise; }
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
    });
    await started.promise;
    let settled = false;
    void run.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    const result = await run;
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("maxWallClockMs:100");
    expect(result.rootNode.subSocieties).toEqual([]);
    expect(result.rootNode.members.map((member) => member.endpoint.id))
      .toEqual(result.rootNode.base.members.map((member) => member.endpoint.id));
    expect(result.rootResult.mergedArtifact).not.toContain("helper evidence");
    released.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.list()).toEqual([]);
    expect(registry.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("runSocietyTree specialist admission: refusal", () => {
  it("a budget spent by the helper's own work refuses the helper and keeps the rest of the run", async () => {
    const ledger = createPromotionLedger(() => NOW);
    const registry = new InMemorySpecialistRegistry();
    let spent = false;
    const execute = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }));
    const { workerExecutor, ...struggling } = strugglingRoot("helper evidence");
    const result = await runSocietyTree(charter, candidates, { societyId: "root" }, {
      getWorkBlockReason: () => spent ? "budget spent" : undefined,
      runtimeOptions: { ...struggling, workerExecutor: async (input) => {
        if (input.societyId !== "root") spent = true;
        return workerExecutor(input);
      } },
      specialistAdmission: { ledger, registry, proofChecks: () => [{ id: "duty", command: "check" }], execute },
    });
    expect(result.rootResult.terminationReason).toBe("terminated: budget spent");
    const refusal = result.events.find((event) => event.metadata?.["trigger"] === "specialist-admission");
    expect(refusal?.metadata).toMatchObject({ admitted: false, reason: "refused: budget spent" });
    expect(execute).not.toHaveBeenCalled();
    expect(registry.list()).toEqual([]);
  });

  it("removes a refused helper from the returned topology and keeps the refusal on the event and ledger", async () => {
    const ledger = createPromotionLedger(() => NOW);
    const registry = new InMemorySpecialistRegistry();
    const result = await runSocietyTree(charter, candidates, { societyId: "root" }, {
      runtimeOptions: strugglingRoot("refused artifact"),
      specialistAdmission: { ledger, registry, proofChecks: () => [{ id: "duty", command: "check" }],
        execute: async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false }) },
    });
    expect(result.rootNode.subSocieties).toEqual([]);
    expect(result.rootNode.members.map((member) => member.endpoint.id))
      .toEqual(result.rootNode.base.members.map((member) => member.endpoint.id));
    expect(result.rootResult.subResults.size).toBe(0);
    expect(result.rootResult.mergedArtifact).not.toContain("refused artifact");
    const refusal = result.events.find((event) => event.metadata?.["trigger"] === "specialist-admission");
    expect(refusal?.metadata).toMatchObject({ admitted: false, decisionId: expect.any(String) });
    expect(refusal?.metadata?.["reason"]).toMatch(/^refused:/);
    expect(ledger.list()).toHaveLength(1);
    expect(registry.list()).toEqual([]);
  });
});
