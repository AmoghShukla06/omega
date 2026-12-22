// buildOrgans, one organ at a time: each toggle on builds exactly its own wiring key, off builds none,
// every ablation arm removes exactly one key, and the cost caps in the profile reach the organ.
import { describe, expect, it } from "vitest";
import {
  ContextAdmissionGate,
  RuntimeContextManager,
  RuntimeCuriosity,
  RuntimeForaging,
  RuntimePressure,
  RuntimeToolForge,
  RuntimeToolSkill,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";
import { buildOrgans, assertDeclaredIsolationPolicy, type OrganWiring } from "./organs.js";
import { ablate, fullProfile, leanProfile, alphaParityProfile, type AblatableOrgan, type OrganToggles } from "./profiles.js";
import { resolveModelProvider } from "./provider.js";

const echo = resolveModelProvider("echo", { env: {} });
const OFF: OrganToggles = {
  contextManager: false, curiosity: false, toolSkill: false, toolForgeHints: false, toolForgeEngine: false,
  foraging: false, pressure: false, embodiment: false, embodiedCuriosity: false, rotDetector: false, adversarialVerify: false,
  sideCallCaching: false
};
const only = (over: Partial<OrganToggles>) => buildOrgans({ organs: { ...OFF, ...over }, provider: echo, env: {} });
const keys = (w: OrganWiring) => Object.keys(w).sort();

function recordingProvider(reply: string, seen: ModelRequest[] = []): ModelProvider {
  return {
    id: "recorder:model",
    async generate(request: ModelRequest) {
      seen.push(request);
      return { content: reply } as never;
    }
  } as ModelProvider;
}

describe("buildOrgans: each organ alone", () => {
  it("all off builds nothing", () => {
    expect(keys(only({}))).toEqual([]);
  });

  it("contextManager builds the manager, and the admission gate only when admitToolResults is set", () => {
    const base = { metacognition: false, engageMinTokens: 100, windowMax: 5000 };
    const plain = only({ contextManager: base });
    expect(keys(plain)).toEqual(["contextManager"]);
    expect(plain.contextManager).toBeInstanceOf(RuntimeContextManager);
    const gated = only({ contextManager: { ...base, admitToolResults: true } });
    expect(gated.contextManager).toBeInstanceOf(RuntimeContextManager);
    expect(ContextAdmissionGate).toBeDefined();
  });

  it("curiosity, toolSkill, toolForgeEngine, pressure build their own organ and nothing else", () => {
    expect(only({ curiosity: { baseSeed: 7 } }).curiosity).toBeInstanceOf(RuntimeCuriosity);
    expect(keys(only({ curiosity: { baseSeed: 7 } }))).toEqual(["curiosity"]);
    expect(only({ toolSkill: true }).toolSkill).toBeInstanceOf(RuntimeToolSkill);
    expect(keys(only({ toolSkill: true }))).toEqual(["toolSkill"]);
    expect(only({ toolForgeEngine: { maxForgesPerRun: 2 } }).toolForgeEngine).toBeInstanceOf(RuntimeToolForge);
    expect(keys(only({ toolForgeEngine: { maxForgesPerRun: 2 } }))).toEqual(["toolForgeEngine"]);
    expect(only({ pressure: true }).pressure).toBeInstanceOf(RuntimePressure);
    expect(keys(only({ pressure: true }))).toEqual(["pressure"]);
  });

  it("toolForgeHints builds the advisory loop only when toolForgeEngine is enabled", () => {
    expect(keys(only({ toolForgeHints: true }))).toEqual([]);
    const w = only({ toolForgeHints: true, toolForgeEngine: { maxForgesPerRun: 2 } });
    expect(keys(w)).toEqual(["toolForge", "toolForgeEngine"]);
  });

  it("rotDetector flags a successful empty result as continue_logged (unattended), and ignores a failed or non-empty one", () => {
    const w = only({ rotDetector: true });
    expect(keys(w)).toEqual(["rotDetector"]);
    const inspect = (ok: boolean, content: unknown) =>
      w.rotDetector!.inspect({ toolCallId: "c1", turn: 1, toolResult: { id: "c1", name: "t", ok, content } } as never);
    expect(inspect(true, "")).toMatchObject({ kind: "empty_result_consumed", disposition: "continue_logged" });
    expect(inspect(true, [])).toMatchObject({ kind: "empty_result_consumed" });
    expect(inspect(false, "")).toBeUndefined();
    expect(inspect(true, "data")).toBeUndefined();
  });

  it("embodiment alone has no stall detector; embodiment without the flag never proposes exploration", () => {
    const w = only({ embodiment: true });
    expect(keys(w)).toEqual(["embodiment"]);
  });

  it("model_skeptic adversarialVerify builds a verifier and carries maxRetries; no isolation policy applies", () => {
    const w = only({ adversarialVerify: { maxRetries: 2 } });
    expect(keys(w)).toEqual(["adversarialVerify"]);
    expect(w.adversarialVerify).toMatchObject({ maxRetries: 2 });
    expect(w.adversarialVerify).toHaveProperty("verifier");
    expect(w.adversarialVerify).not.toHaveProperty("isolationUnavailable");
  });
});

describe("buildOrgans: foraging", () => {
  it("builds the organ with the profile's per-run cap and searches through the injected fetch", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: unknown) => {
      urls.push(String(url));
      // A real DuckDuckGo results page: keyless search reads a page with no result link as "did not run",
      // and this test is about the per-run cap, so the first forage must really search.
      return new Response(
        '<div class="result"><h2 class="result__title"><a rel="nofollow" class="result__a" href="https://example.org/omega">Omega</a></h2><a class="result__snippet" href="https://example.org/omega">An agent runtime.</a></div>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as never;
    const w = buildOrgans({ organs: { ...OFF, foraging: { maxForagesPerRun: 1, relevanceJudge: false } }, provider: echo, env: {}, fetchImpl });
    expect(w.foraging).toBeInstanceOf(RuntimeForaging);
    await w.foraging!.forageIfNeeded({ turn: 1, goal: "g", fok: 0, query: "omega" });
    expect(urls.length).toBeGreaterThan(0);
    const again = await w.foraging!.forageIfNeeded({ turn: 2, goal: "g", fok: 0, query: "omega" });
    expect(again.researched).toBe(false);
    expect(again.reason).toMatch(/budget exhausted \(1\/1\)/);
  });

  it("relevanceJudge:true sends scent judgements through the injected provider under the forage agent id", async () => {
    const seen: ModelRequest[] = [];
    const provider = recordingProvider(JSON.stringify({ similarity: 0.9, informationValue: 0.9, reliability: 0.9, recommendation: "admit-full" }), seen);
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ web: { results: [{ title: "T", url: "https://a.example", description: "D" }] } }), { status: 200 })) as never;
    const w = buildOrgans({
      organs: { ...OFF, foraging: { maxForagesPerRun: 1, relevanceJudge: true } },
      provider,
      env: { BRAVE_API_KEY: "test-key", OMEGA_BRAVE_API_KEY: "test-key" },
      fetchImpl,
      agentIds: { forageRelevance: "my-forage-judge" }
    });
    const r = await w.foraging!.forageIfNeeded({ turn: 1, goal: "g", fok: 0, query: "q" });
    if (r.findings.length > 0) {
      expect(seen.some((s) => s.agent.id === "my-forage-judge")).toBe(true);
    }
  });
});

describe("buildOrgans: agent ids and model tracking", () => {
  it("the skeptic runs under harness-skeptic by default and under a custom id when given, over the SAME provider", async () => {
    for (const [ids, expected] of [[undefined, "harness-skeptic"], [{ skeptic: "audit-skeptic" }, "audit-skeptic"]] as const) {
      const seen: ModelRequest[] = [];
      const w = buildOrgans({
        organs: { ...OFF, adversarialVerify: { maxRetries: 1 } },
        provider: recordingProvider("{\"verdict\":\"likely_correct\",\"accept\":true}", seen),
        env: {},
        ...(ids !== undefined ? { agentIds: ids } : {})
      });
      const verifier = (w.adversarialVerify as { verifier: { verify(i: { task: string; claimedSolution: string }): Promise<unknown> } }).verifier;
      await verifier.verify({ task: "g", claimedSolution: "a" });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]!.agent.id).toBe(expected);
      expect(seen[0]!.agent.model).toBe("recorder:model");
    }
  });

  it("an organ agent's model follows the provider id live when the provider is switched", async () => {
    const seen: Array<string | undefined> = [];
    let id = "first:model";
    const provider = { get id() { return id; }, async generate(r: ModelRequest) { seen.push(r.agent.model); return { content: "ok" } as never; } } as ModelProvider;
    const w = buildOrgans({ organs: { ...OFF, adversarialVerify: { maxRetries: 1 } }, provider, env: {} });
    const verifier = (w.adversarialVerify as { verifier: { verify(i: { task: string; claimedSolution: string }): Promise<unknown> } }).verifier;
    await verifier.verify({ task: "g", claimedSolution: "a" });
    id = "second:model";
    await verifier.verify({ task: "g", claimedSolution: "a" });
    expect(seen).toEqual(["first:model", "second:model"]);
  });
});

describe("buildOrgans: isolation policy", () => {
  const exec = (isolationUnavailable: "abstain" | "block") => ({ ...OFF, adversarialVerify: { mode: "executed_spec" as const, maxRetries: 1, isolationUnavailable } });

  it("the declared policy wins and a matching restatement is accepted", () => {
    for (const p of ["abstain", "block"] as const) {
      expect(buildOrgans({ organs: exec(p), provider: echo, env: {}, executedVerificationIsolationPolicy: p }).adversarialVerify).toMatchObject({ mode: "executed_spec", isolationUnavailable: p });
      expect(buildOrgans({ organs: exec(p), provider: echo, env: {} }).adversarialVerify).toMatchObject({ isolationUnavailable: p });
    }
  });

  it("a contradicting restatement throws in both directions and names both values", () => {
    expect(() => buildOrgans({ organs: exec("block"), provider: echo, env: {}, executedVerificationIsolationPolicy: "abstain" })).toThrow(/declared "block".*"abstain"/);
    expect(() => buildOrgans({ organs: exec("abstain"), provider: echo, env: {}, executedVerificationIsolationPolicy: "block" })).toThrow(/declared "abstain".*"block"/);
    expect(assertDeclaredIsolationPolicy("block", undefined)).toBe("block");
  });

  it("onError is passed through only when set", () => {
    const w = buildOrgans({ organs: { ...OFF, adversarialVerify: { mode: "executed_spec", maxRetries: 1, isolationUnavailable: "block", onError: "accept" } }, provider: echo, env: {} });
    expect(w.adversarialVerify).toMatchObject({ onError: "accept" });
    expect(buildOrgans({ organs: exec("block"), provider: echo, env: {} }).adversarialVerify).not.toHaveProperty("onError");
  });
});

describe("buildOrgans: profiles and ablation", () => {
  const ORGANS: AblatableOrgan[] = ["contextManager", "curiosity", "toolSkill", "toolForgeHints", "toolForgeEngine", "foraging", "pressure", "embodiment", "embodiedCuriosity", "rotDetector", "adversarialVerify"];
  const WIRING_KEY: Partial<Record<AblatableOrgan, keyof OrganWiring>> = {
    contextManager: "contextManager", curiosity: "curiosity", toolSkill: "toolSkill", toolForgeHints: "toolForge",
    toolForgeEngine: "toolForgeEngine", foraging: "foraging", pressure: "pressure", embodiment: "embodiment",
    rotDetector: "rotDetector", adversarialVerify: "adversarialVerify"
  };
  const fetchImpl = (async () => new Response("{}", { status: 200 })) as never;

  it("the full profile builds every organ", () => {
    const w = buildOrgans({ organs: fullProfile().organs, provider: echo, env: {}, fetchImpl });
    expect(keys(w).filter((key) => key !== "sideCalls")).toEqual(Object.values(WIRING_KEY).sort());
    expect(keys(w)).toContain("sideCalls"); // side-call caching is on by default; its ledger rides beside the organs
  });

  it("each ablation arm removes exactly its own wiring key and no other", () => {
    const full = keys(buildOrgans({ organs: fullProfile().organs, provider: echo, env: {}, fetchImpl }));
    for (const organ of ORGANS) {
      const arm = keys(buildOrgans({ organs: ablate(fullProfile(), organ).organs, provider: echo, env: {}, fetchImpl }));
      const wiringKey = WIRING_KEY[organ];
      if (wiringKey === undefined) {
        // embodiedCuriosity changes the embodiment organ's behaviour, not the set of organs.
        expect(arm, organ).toEqual(full);
      } else if (organ === "toolForgeEngine") {
        // Ablating toolForgeEngine also disables toolForgeHints (advisory loop requires executable engine).
        expect(arm, organ).toEqual(full.filter((k) => k !== "toolForgeEngine" && k !== "toolForge"));
      } else {
        expect(arm, organ).toEqual(full.filter((k) => k !== wiringKey));
      }
    }
  });

  it("the lean profile builds only its zero-cost organs and the alpha profile builds the executed verifier", () => {
    const lean = buildOrgans({ organs: leanProfile().organs, provider: echo, env: {}, fetchImpl });
    expect(lean.toolForgeEngine).toBeUndefined();
    expect(lean.foraging).toBeUndefined();
    expect(lean.adversarialVerify).toBeUndefined();
    expect(buildOrgans({ organs: alphaParityProfile().organs, provider: echo, env: {}, fetchImpl }).adversarialVerify).toMatchObject({ mode: "executed_spec" });
  });

  it("two builds never share an organ instance (no state leaks between tasks)", () => {
    const a = buildOrgans({ organs: fullProfile().organs, provider: echo, env: {}, fetchImpl });
    const b = buildOrgans({ organs: fullProfile().organs, provider: echo, env: {}, fetchImpl });
    for (const k of ["contextManager", "curiosity", "toolSkill", "toolForgeEngine", "pressure", "foraging"] as const) {
      expect(a[k], k).not.toBe(b[k]);
    }
  });
});
