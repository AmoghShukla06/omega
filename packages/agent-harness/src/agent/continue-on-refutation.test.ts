// `organs.adversarialVerify.continueOnRefutation`: an opt-in model-skeptic option that sends an
// exhausted refutation back to work (within the run's own limits) instead of delivering it. Off in
// every shipped profile; the declaration reaches the runtime wiring only when set.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE, type ModelProvider, type ModelRequest } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { buildOrgans } from "./organs.js";
import { resolveModelProvider } from "./provider.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";
import {
  alphaParityProfile,
  fullProfile,
  leanProfile,
  longHorizonProfile,
  longHorizonV2Profile,
  pythonSessionProfile,
  pythonSessionReplaceProfile,
  societyProfile,
  type OrganToggles
} from "./profiles.js";

const echo = resolveModelProvider("echo", { env: {} });
// Organ construction never reaches the network; a stub keeps it that way.
const fetchImpl = (async () => new Response("{}", { status: 200 })) as never;
// Typed `{}` so the option spreads into the organ config before its declaration exists.
const continueOnRefutation = (maxContinuations: number): {} => ({ continueOnRefutation: { maxContinuations } });

/** The worker answers "ANSWER"; the skeptic follows `verdicts`, then repeats the last. */
function probe(verdicts: readonly string[]) {
  const requests: ModelRequest[] = [];
  let skepticCalls = 0;
  const provider: ModelProvider = {
    id: "probe",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      if (request.agent.id === "harness-skeptic") {
        const verdict = verdicts[Math.min(skepticCalls, verdicts.length - 1)]!;
        skepticCalls += 1;
        return { content: verdict };
      }
      return { content: "ANSWER" };
    }
  };
  const skeptic = () => requests.filter((request) => request.agent.id === "harness-skeptic");
  return { provider, requests, skeptic, worker: () => requests.length - skeptic().length };
}

/** Every dotted path at which two JSON-like values differ; a key on one side only is reported at that key. */
function differingPaths(left: unknown, right: unknown, path = ""): string[] {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
  if (!isObject(left) || !isObject(right) || Array.isArray(left) !== Array.isArray(right)) {
    return Object.is(left, right) ? [] : [path];
  }
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  return keys.flatMap((key) => {
    const at = path === "" ? key : `${path}.${key}`;
    if (!(key in left) || !(key in right)) return [at];
    return differingPaths(left[key], right[key], at);
  });
}

/** The non-organ facts of a resolved manifest; constant across these comparisons. */
const manifestFacts = {
  approvalMode: "auto-approve",
  riskThreshold: "high",
  memoryMode: "fresh-in-memory",
  durability: "ephemeral",
  sandboxKind: "local",
  policyMode: "none",
  budgetMode: OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE
};

const task = (id: string) => ({ taskId: id, goal: "Answer ANSWER.", workdir: mkdtempSync(join(tmpdir(), `refcont-${id}-`)) });
const withSkeptic = (config: {}): OrganToggles => ({ ...leanProfile().organs, adversarialVerify: { maxRetries: 1, ...config } as OrganToggles["adversarialVerify"] });

describe("organs.adversarialVerify.continueOnRefutation", () => {
  it("is off in every shipped profile", () => {
    for (const profile of [
      fullProfile(), longHorizonProfile(), longHorizonV2Profile(), pythonSessionProfile(), pythonSessionReplaceProfile(),
      societyProfile(), alphaParityProfile(), leanProfile()
    ]) {
      const declared = profile.organs.adversarialVerify;
      if (declared !== false) expect(declared, profile.id).not.toHaveProperty("continueOnRefutation");
      const wired = buildOrgans({ organs: profile.organs, provider: echo, env: {}, fetchImpl }).adversarialVerify;
      if (wired !== undefined) expect(wired, profile.id).not.toHaveProperty("continueOnRefutation");
    }
  });

  it("reaches the runtime wiring when a profile declares it", () => {
    const wired = buildOrgans({ organs: withSkeptic(continueOnRefutation(2)), provider: echo, env: {} }).adversarialVerify;
    expect(wired).toMatchObject({ maxRetries: 1, exhaustion: "deliver_refuted", continueOnRefutation: { maxContinuations: 2 } });
  });

  it("enters the resolved organ manifest when declared, and only then", () => {
    const manifestOf = (organs: OrganToggles) => {
      const composition = createHarnessRuntimeComposition({ profile: fullProfile({ organs }) });
      return composition.createResolvedRuntimeManifest({ ...manifestFacts, runtimeOrgans: composition.buildOrgans({ provider: echo, env: {}, fetchImpl }) });
    };
    const organConfig = (organs: OrganToggles) => manifestOf(organs).organs.find((organ) => organ.id === "adversarialVerify")?.config;
    expect(organConfig(withSkeptic(continueOnRefutation(2)))).toMatchObject({ maxRetries: 1, continueOnRefutation: { maxContinuations: 2 } });
    expect(organConfig(withSkeptic({}))).toBeDefined();
    expect(organConfig(withSkeptic({}))).not.toHaveProperty("continueOnRefutation");
  });

  it("V3 contract: long-horizon-v2 plus the option differs from v2 at exactly that key, in the composition record and the organ manifest", () => {
    const base = longHorizonV2Profile();
    const skeptic = base.organs.adversarialVerify;
    if (skeptic === false || skeptic.mode === "executed_spec") throw new Error("long-horizon-v2 must ship the model skeptic");
    const v3 = longHorizonV2Profile({
      organs: { ...base.organs, adversarialVerify: { ...skeptic, continueOnRefutation: { maxContinuations: 2 } } }
    });
    const KEY = "organs.adversarialVerify.continueOnRefutation";
    // The composition record is built from the profile alone (runtime-composition.ts `profileIdentityDocument`,
    // which carries `organs` verbatim), so the profile is its whole input.
    expect(differingPaths(base, v3)).toEqual([KEY]);
    const baseComposition = createHarnessRuntimeComposition({ profile: base });
    const v3Composition = createHarnessRuntimeComposition({ profile: v3 });
    expect(differingPaths(baseComposition.provenance, v3Composition.provenance)).toEqual(["profileFingerprint"]);
    // Removing just that key from v3 gives v2's record back, so the key is the record's only difference.
    const { continueOnRefutation: _dropped, ...v3SkepticWithout } = v3.organs.adversarialVerify as typeof skeptic & { continueOnRefutation?: unknown };
    const v3Without = createHarnessRuntimeComposition({ profile: { ...v3, organs: { ...v3.organs, adversarialVerify: v3SkepticWithout } } });
    expect(v3Without.provenance.profileFingerprint).toBe(baseComposition.provenance.profileFingerprint);

    const organManifest = (composition: typeof baseComposition) => {
      const manifest = composition.createResolvedRuntimeManifest({
        ...manifestFacts,
        runtimeOrgans: composition.buildOrgans({ provider: echo, env: {}, fetchImpl })
      });
      return { ...manifest, organs: Object.fromEntries(manifest.organs.map((organ) => [organ.id, organ.config])) };
    };
    const baseManifest = organManifest(baseComposition);
    const v3Manifest = organManifest(v3Composition);
    expect(differingPaths(baseManifest, v3Manifest)).toEqual([KEY]);
    expect(v3Manifest.organs.adversarialVerify).toMatchObject({ continueOnRefutation: { maxContinuations: 2 } });
  });

  it("V3 contract: on the bench surface an attempt's sealed composition record equals v2's; the profile record, organ manifest and trace tell V3 apart", async () => {
    const base = longHorizonV2Profile();
    const skeptic = base.organs.adversarialVerify;
    if (skeptic === false || skeptic.mode === "executed_spec") throw new Error("long-horizon-v2 must ship the model skeptic");
    const v3 = longHorizonV2Profile({
      organs: { ...base.organs, adversarialVerify: { ...skeptic, continueOnRefutation: { maxContinuations: 2 } } }
    });
    // Same task id and workdir for both, so the execution id and the sandbox identity are equal; the
    // skeptic accepts at once, so the option never acts and only the composition differs.
    const workdir = mkdtempSync(join(tmpdir(), "refcont-v3-"));
    const sealed = async (profile: typeof base) => {
      const p = probe(["VERDICT: CORRECT"]);
      const result = await createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" })
        .runTask({ taskId: "refcont-v3", goal: "Answer ANSWER.", workdir });
      const attestation = result.executionCompositionAttestation;
      if (attestation === undefined || attestation.canonicality !== "canonical") throw new Error("the attempt sealed no canonical composition");
      return attestation;
    };
    const baseRecord = await sealed(base);
    const v3Record = await sealed(v3);
    // Equal on purpose: runTask attests through bench-surface-binding.ts with resolvedRuntimeSource
    // "runtime-default", so core derives the controller's organ manifest itself and records each organ only as
    // {enabled: true}. A composition-built manifest would change the bench controller's fingerprint (the
    // binding's own comment), so organ config, continueOnRefutation included, never reaches the sealed record.
    // V3 is told apart by the profile-level composition record and organ manifest (the test above) and by the
    // trace pair: exhausted (delivery continued), then continued.
    expect(differingPaths(baseRecord, v3Record)).toEqual([]);
  });

  it("on: a skeptic that refutes twice then passes keeps the task working and delivers the passing answer", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: first flaw", "VERDICT: WRONG\nFLAW: second flaw", "VERDICT: CORRECT"]);
    const profile = fullProfile({ organs: withSkeptic(continueOnRefutation(2)) });
    const result = await createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" }).runTask(task("on"));
    expect(result.status).toBe("completed");
    expect(result.verification).toMatchObject({ status: "verified" });
    expect(p.skeptic()).toHaveLength(3);
    expect(p.worker()).toBe(3);
  });

  it("on: a skeptic that always refutes stops after maxContinuations and delivers the refuted answer", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const profile = fullProfile({ organs: withSkeptic(continueOnRefutation(2)) });
    const result = await createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" }).runTask(task("bound"));
    expect(result.status).toBe("completed");
    expect(result.verification).toMatchObject({ status: "refuted" });
    expect(p.skeptic()).toHaveLength(4);
    expect(p.worker()).toBe(4);
  });

  it("off (false): the profile accepts false and a refuted answer is delivered after the repair round, with no continuation", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const profile = fullProfile({ organs: withSkeptic({ continueOnRefutation: false }) });
    const result = await createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" }).runTask(task("off-false"));
    expect(result.status).toBe("completed");
    expect(result.verification).toMatchObject({ status: "refuted" });
    expect(p.skeptic()).toHaveLength(2);
    expect(p.worker()).toBe(2);
  });

  it("off (false) reaches the runtime wiring as false, and enters the organ manifest", () => {
    const wired = buildOrgans({ organs: withSkeptic({ continueOnRefutation: false }), provider: echo, env: {} }).adversarialVerify;
    expect(wired).toMatchObject({ continueOnRefutation: false });
    const composition = createHarnessRuntimeComposition({ profile: fullProfile({ organs: withSkeptic({ continueOnRefutation: false }) }) });
    const manifest = composition.createResolvedRuntimeManifest({ ...manifestFacts, runtimeOrgans: composition.buildOrgans({ provider: echo, env: {}, fetchImpl }) });
    expect(manifest.organs.find((organ) => organ.id === "adversarialVerify")?.config).toMatchObject({ continueOnRefutation: false });
  });

  it("off ({ maxContinuations: 0 }) still works and delivers after the repair round (control)", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const profile = fullProfile({ organs: withSkeptic(continueOnRefutation(0)) });
    const result = await createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" }).runTask(task("off-zero"));
    expect(result.verification).toMatchObject({ status: "refuted" });
    expect(p.worker()).toBe(2);
  });

  it("on: the profile's turn limit still wins", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const profile = fullProfile({ maxTurns: 3, organs: withSkeptic(continueOnRefutation(5)) });
    const result = await createHarnessAgent({ profile, provider: p.provider, sandboxKind: "local" }).runTask(task("turns"));
    expect(result.verification).toMatchObject({ status: "refuted" });
    expect(p.worker()).toBe(3);
    expect(p.skeptic()).toHaveLength(3);
  });

  it("on by default: unset, core's 2 continuations follow the repair round", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const result = await createHarnessAgent({ profile: fullProfile({ organs: withSkeptic({}) }), provider: p.provider, sandboxKind: "local" }).runTask(task("default"));
    expect(result.status).toBe("completed");
    expect(result.verification).toMatchObject({ status: "refuted" });
    expect(p.skeptic()).toHaveLength(4);
    expect(p.worker()).toBe(4);
  });

  it("off ({ maxContinuations: 0 }): one repair round, then the refuted answer is delivered", async () => {
    const p = probe(["VERDICT: WRONG\nFLAW: still wrong"]);
    const result = await createHarnessAgent({ profile: fullProfile({ organs: withSkeptic(continueOnRefutation(0)) }), provider: p.provider, sandboxKind: "local" }).runTask(task("off"));
    expect(result.status).toBe("completed");
    expect(result.verification).toMatchObject({ status: "refuted" });
    expect(p.skeptic()).toHaveLength(2);
    expect(p.worker()).toBe(2);
  });
});
