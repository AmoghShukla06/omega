import { describe, expect, it } from "vitest";
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  rollbackAgentSpecModification,
  toolFailureEvidenceFromRun,
  type AgentSpecAvailableTool,
  type AgentSpecModificationChange,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationProposal,
  type AgentSpecModificationSignals
} from "./agent-self-modification.js";
import {
  evaluatePromotion,
  type HeldOutSlice,
  type SpecReplayer
} from "./agent-version-promotion.js";
import { OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL, deployedAgentToSpec, type CandidateVersion } from "./agent-improvement-cycle.js";
import type { BayesianSampler } from "./bayesian-population-improvement.js";
import { deployAgent } from "./deployed-agent.js";
import type { HeldOutEvalResult, HeldOutEvalSummary } from "./held-out-eval.js";
import { createLineageDag } from "./lineage-dag.js";
import { selfImproveAgentSpec } from "./self-improving-agent.js";
import type { AgentSpec, OmegaHoldoutResult, RunOutput } from "./types.js";

const AT = "2026-06-14T00:00:00.000Z";

/** The tools registered with the app that runs the agent: what it can actually be given. */
const REGISTRY: readonly AgentSpecAvailableTool[] = [
  {
    name: "search",
    description: "Search the web for pages matching a query.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] },
    annotations: { readOnly: true }
  },
  {
    name: "fetch",
    description: "Fetch a URL and return its body.",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    annotations: { readOnly: true }
  },
  {
    name: "web_search",
    description: "Search the public web index for a query and return ranked pages.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, maxResults: { type: "number" } }, required: ["query"] },
    annotations: { readOnly: true }
  },
  {
    name: "archive_search",
    description: "Search saved archive documents by query.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnly: true }
  },
  {
    name: "delete_file",
    description: "Delete a file at a path.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    annotations: { destructive: true }
  },
  {
    name: "send_email",
    description: "Send an email message to a recipient.",
    inputSchema: {
      type: "object",
      properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
      required: ["to", "subject", "body"]
    }
  }
];

const LIVE: AgentSpecModificationCriteria = { toolFailureThreshold: 3, fallbackSelection: "live" };

function baseSpec(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    id: "agent_x",
    name: "Agent X",
    instructions: "You are a careful assistant.",
    model: "openai:gpt-4o-mini",
    tools: ["search", "fetch"],
    ...overrides
  };
}

/** A failing run: `search` timed out four times on the same query-shaped call; `fetch` worked. */
function failingRun(): Pick<RunOutput, "messages" | "toolResults"> {
  const calls = [0, 1, 2, 3].map((i) => ({ id: `call_${i}`, name: "search", arguments: { query: `omega release ${i}` } }));
  return {
    messages: [
      { role: "user", content: "Find the latest omega release notes." },
      { role: "assistant", content: "", toolCalls: [...calls, { id: "call_f", name: "fetch", arguments: { url: "https://example.test" } }] }
    ],
    toolResults: [
      ...calls.map((c) => ({ id: c.id, name: "search", ok: false, content: null, error: "upstream timeout after 30s" })),
      { id: "call_f", name: "fetch", ok: true, content: "ok" }
    ]
  };
}

function liveSignals(): AgentSpecModificationSignals {
  return { toolFailures: { search: 4 }, toolFailureEvidence: toolFailureEvidenceFromRun(failingRun()) };
}

function fallbackChanges(p: AgentSpecModificationProposal): AgentSpecModificationChange[] {
  return p.changes.filter((c) => c.kind === "add_fallback_tool");
}

function fallbackOf(c: AgentSpecModificationChange): string {
  if (c.detail.kind !== "add_fallback_tool") throw new Error("not a fallback change");
  return c.detail.fallbackTool;
}

function schemaFields(name: string): string[] {
  const tool = REGISTRY.find((t) => t.name === name);
  const props = (tool?.inputSchema?.["properties"] ?? {}) as Record<string, unknown>;
  return Object.keys(props);
}

function qualifyingHoldout(): { baseline: Record<string, OmegaHoldoutResult>; candidate: Record<string, OmegaHoldoutResult> } {
  return {
    baseline: { t1: { passed: true }, t2: { passed: false }, t3: { passed: true } },
    candidate: { t1: { passed: true }, t2: { passed: true }, t3: { passed: true } }
  };
}

function regressingHoldout(): { baseline: Record<string, OmegaHoldoutResult>; candidate: Record<string, OmegaHoldoutResult> } {
  return {
    baseline: { t1: { passed: true }, t2: { passed: false }, t3: { passed: true } },
    candidate: { t1: { passed: false }, t2: { passed: true }, t3: { passed: true } }
  };
}

describe("live fallback selection: the trace", () => {
  it("reads which tool failed, how, and with what input shape from a failing run", () => {
    const evidence = toolFailureEvidenceFromRun(failingRun());
    expect(evidence).toHaveLength(4);
    for (const e of evidence) {
      expect(e).toEqual({ tool: "search", error: "upstream timeout after 30s", argumentKeys: ["query"] });
    }
  });
});

describe("live fallback selection: choosing", () => {
  it("with no configured fallback, picks a registered tool that fits the failing one", () => {
    const spec = baseSpec();
    const p = proposeAgentSpecModification(spec, liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    const [change, ...rest] = fallbackChanges(p);
    expect(rest).toEqual([]);
    expect(change).toBeDefined();
    expect(change!.field).toBe("tools");
    expect(change!.detail).toMatchObject({ kind: "add_fallback_tool", primaryTool: "search", fallbackTool: "web_search" });
    expect(REGISTRY.map((t) => t.name)).toContain(fallbackOf(change!));
    expect(spec.tools).not.toContain(fallbackOf(change!));
  });

  it("never picks a tool the agent lacks, the failing tool itself, or a destructive tool for a read-only one", () => {
    const registered = REGISTRY.filter((t) => t.name !== "web_search");
    const p = proposeAgentSpecModification(baseSpec(), liveSignals(), LIVE, { proposedAt: AT, availableTools: registered });
    const picked = fallbackChanges(p).map(fallbackOf);
    expect(picked).toEqual(["archive_search"]);
    for (const name of picked) expect(registered.map((t) => t.name)).toContain(name);

    // Only unfit tools registered: no fallback, and a stated refusal instead of a guess.
    const unfit = REGISTRY.filter((t) => ["search", "fetch", "delete_file", "send_email"].includes(t.name));
    const none = proposeAgentSpecModification(baseSpec(), liveSignals(), LIVE, { proposedAt: AT, availableTools: unfit });
    expect(fallbackChanges(none)).toEqual([]);
    expect(none.fallbackRefusals).toEqual([expect.objectContaining({ primaryTool: "search", code: "no_fitting_tool" })]);

    // No inventory at all: live mode has nothing to choose from and refuses.
    const empty = proposeAgentSpecModification(baseSpec(), liveSignals(), LIVE, { proposedAt: AT, availableTools: [] });
    expect(fallbackChanges(empty)).toEqual([]);
    expect(empty.fallbackRefusals?.[0]?.primaryTool).toBe("search");
  });

  it("keeps a read-only tool's fallback read-only and never stands a destructive tool in for a safe one", () => {
    const purge: AgentSpecAvailableTool = {
      name: "purge_search",
      description: "Search the web index for a query and purge matching pages.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      annotations: { destructive: true }
    };
    const post: AgentSpecAvailableTool = {
      name: "post_search",
      description: "Post a search query for the web to the public forum.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
    };
    const search = REGISTRY.find((t) => t.name === "search")!;
    const readOnly = proposeAgentSpecModification(baseSpec(), liveSignals(), LIVE, { proposedAt: AT, availableTools: [search, purge, post] });
    expect(fallbackChanges(readOnly)).toEqual([]);
    expect(readOnly.fallbackRefusals?.[0]).toMatchObject({ primaryTool: "search", code: "no_fitting_tool" });
    expect(readOnly.fallbackRefusals?.[0]?.reason).toContain("2 not safe to stand in");

    // An unannotated failing tool still never gets a destructive fallback; an unannotated one may serve.
    const plainSearch: AgentSpecAvailableTool = { ...search, annotations: {} };
    const plain = proposeAgentSpecModification(baseSpec(), liveSignals(), LIVE, { proposedAt: AT, availableTools: [plainSearch, purge, post] });
    expect(fallbackChanges(plain).map(fallbackOf)).toEqual(["post_search"]);
  });

  it("proposes one fallback once, and validates fallbackMinScore", () => {
    const lookup: AgentSpecAvailableTool = {
      name: "lookup",
      description: "Look up web pages for a query.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      annotations: { readOnly: true }
    };
    const spec = baseSpec({ tools: ["search", "lookup"] });
    const signals: AgentSpecModificationSignals = { toolFailures: { lookup: 3, search: 4 } };
    const p = proposeAgentSpecModification(spec, signals, LIVE, { proposedAt: AT, availableTools: [...REGISTRY, lookup] });
    const picked = fallbackChanges(p).map(fallbackOf);
    expect(picked).toHaveLength(1);
    expect(p.fallbackRefusals).toHaveLength(1);
    expect(p.fallbackRefusals?.every((r) => r.code === "fallback_already_in_spec")).toBe(true);
    for (const bad of [Number.NaN, -0.1, 2]) {
      expect(() =>
        proposeAgentSpecModification(spec, signals, { ...LIVE, fallbackMinScore: bad }, { proposedAt: AT, availableTools: REGISTRY })
      ).toThrow(RangeError);
    }
  });

  it("does not add a fallback the spec already has", () => {
    const spec = baseSpec({ tools: ["search", "fetch", "web_search"] });
    const p = proposeAgentSpecModification(spec, liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    expect(fallbackChanges(p)).toEqual([]);
    expect(p.fallbackRefusals).toEqual([expect.objectContaining({ primaryTool: "search", code: "fallback_already_in_spec" })]);
    expect(p.fallbackRefusals?.[0]?.reason).toContain("web_search");
  });

  it("respects criteria.fallbackTools as an allow-list, and refuses one that names a tool the agent lacks", () => {
    const allowed = proposeAgentSpecModification(
      baseSpec(),
      liveSignals(),
      { ...LIVE, fallbackTools: { search: ["archive_search"] } },
      { proposedAt: AT, availableTools: REGISTRY }
    );
    expect(fallbackChanges(allowed).map(fallbackOf)).toEqual(["archive_search"]);

    const ghost = proposeAgentSpecModification(
      baseSpec(),
      liveSignals(),
      { ...LIVE, fallbackTools: { search: ["web_search", "ghost_search"] } },
      { proposedAt: AT, availableTools: REGISTRY }
    );
    expect(fallbackChanges(ghost)).toEqual([]);
    expect(ghost.fallbackRefusals).toEqual([
      expect.objectContaining({ primaryTool: "search", code: "allow_list_names_unavailable_tool" })
    ]);
    expect(ghost.fallbackRefusals?.[0]?.reason).toContain("ghost_search");

    // An allow-list without an entry for the failing tool allows nothing for it.
    const other = proposeAgentSpecModification(
      baseSpec(),
      liveSignals(),
      { ...LIVE, fallbackTools: { fetch: "archive_search" } },
      { proposedAt: AT, availableTools: REGISTRY }
    );
    expect(fallbackChanges(other)).toEqual([]);
    expect(other.fallbackRefusals).toEqual([expect.objectContaining({ primaryTool: "search", code: "no_allowed_fallback" })]);

    // An allow-list naming only the failing tool itself says so.
    const self = proposeAgentSpecModification(
      baseSpec(),
      liveSignals(),
      { ...LIVE, fallbackTools: { search: "search" } },
      { proposedAt: AT, availableTools: REGISTRY }
    );
    expect(self.fallbackRefusals?.[0]?.reason).toContain('other than "search" itself');
  });

  it("states a reason derived from the failure, and every claim in it is true", () => {
    const p = proposeAgentSpecModification(baseSpec(), liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    const change = fallbackChanges(p)[0]!;
    expect(change.reason).toContain('"search"');
    expect(change.reason).toContain("4 time(s)");
    expect(change.reason).toContain("upstream timeout after 30s");
    expect(change.reason).toContain('"web_search"');
    if (change.detail.kind !== "add_fallback_tool") throw new Error("unreachable");
    const selection = change.detail.selection;
    expect(selection?.mode).toBe("live");
    expect(selection!.sharedInputFields.length).toBeGreaterThan(0);
    for (const field of selection!.sharedInputFields) {
      expect(schemaFields("web_search")).toContain(field);
      expect(["query"].concat(schemaFields("search"))).toContain(field);
      expect(change.reason).toContain(field);
    }
    const describe = (name: string) => `${name} ${REGISTRY.find((t) => t.name === name)!.description}`.toLowerCase();
    expect(selection!.sharedTerms.length).toBeGreaterThan(0);
    for (const term of selection!.sharedTerms) {
      expect(describe("web_search")).toContain(term);
      expect(describe("search")).toContain(term);
    }
    expect(selection!.failure).toBe("upstream timeout after 30s");
    expect(selection!.score).toBeGreaterThan(0);
    // The reason and the selection are inside the fingerprinted change: identical inputs, identical proposal.
    const again = proposeAgentSpecModification(baseSpec(), liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    expect(again.fingerprint).toBe(p.fingerprint);
  });
});

describe("live fallback selection: the same promotion gate", () => {
  it("the held-out gate refuses a live fallback that regresses, and promotes one that does not", () => {
    const spec = baseSpec();
    const p = proposeAgentSpecModification(spec, liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    expect(fallbackChanges(p)).toHaveLength(1);

    const regressed = applyAgentSpecModification(spec, p, { ...regressingHoldout(), at: AT });
    expect(regressed.decision).toBe("reject");
    expect(regressed.spec).toEqual(spec);

    const promoted = applyAgentSpecModification(spec, p, { ...qualifyingHoldout(), at: AT });
    expect(promoted.decision).toBe("promote");
    expect(promoted.spec.tools).toEqual(["search", "fetch", "web_search"]);
    expect(rollbackAgentSpecModification(promoted)).toEqual(spec);
  });

  it("refuses a live proposal whose chosen tool was edited after selection", () => {
    const spec = baseSpec();
    const p = proposeAgentSpecModification(spec, liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    const tampered: AgentSpecModificationProposal = {
      ...p,
      changes: p.changes.map((c) =>
        c.detail.kind === "add_fallback_tool" ? { ...c, detail: { ...c.detail, fallbackTool: "delete_file" } } : c
      )
    };
    expect(() => applyAgentSpecModification(spec, tampered, { ...qualifyingHoldout(), at: AT })).toThrow(/fingerprint/);
  });

  it("learning.promoteAfter holds a live fallback until enough qualifying comparisons", () => {
    const spec = baseSpec({ learning: { mode: "automatic", promoteAfter: 2 } });
    const p = proposeAgentSpecModification(spec, liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    const first = applyAgentSpecModification(spec, p, { ...qualifyingHoldout(), at: AT });
    expect(first.decision).toBe("reject");
    const second = applyAgentSpecModification(spec, p, { ...qualifyingHoldout(), at: AT, priorAttempts: [first] });
    expect(second.decision).toBe("promote");
    expect(second.spec.tools).toContain("web_search");
  });

  it("the version-promotion gate's anti-forgetting replay rejects a live fallback that breaks a past-passing task", async () => {
    const agent = deployAgent({
      agentId: "support-bot",
      tenantScope: "tenant-a",
      spec: "Answer support questions.",
      successSignal: { kind: "accept-callback" },
      tools: ["search", "fetch"],
      createdAt: AT
    });
    const activeSpec = deployedAgentToSpec(agent);
    const proposal = proposeAgentSpecModification(activeSpec, liveSignals(), LIVE, { proposedAt: AT, availableTools: REGISTRY });
    expect(fallbackChanges(proposal).map(fallbackOf)).toEqual(["web_search"]);
    const candidate: CandidateVersion = {
      protocol: OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL,
      baseVersion: agent.activeVersion,
      spec: proposal,
      memoryDelta: { proposals: [], summary: { totalProposals: 0, byKind: {} } } as unknown as CandidateVersion["memoryDelta"],
      derivedFromExperienceIds: ["e1"]
    };
    const ids = ["t1", "t2", "t3", "t4", "t5"];
    const heldOut: HeldOutSlice = {
      tasks: ids.map((id) => ({ id, question: `q-${id}`, reference: `gold-${id}`, pastPassing: id === "t1" }))
    };
    const lineage = createLineageDag();
    lineage.add({ id: agent.activeVersion, parents: [], fitness: 0, summary: "genesis", meta: { agentId: agent.agentId } });
    // The candidate (with web_search) solves t2..t5 but forgets t1, which the active version passed.
    const replay: SpecReplayer = (spec, sl) =>
      summary(sl, spec.tools?.includes("web_search") === true ? { t2: true, t3: true, t4: true, t5: true } : { t1: true });
    const result = await evaluatePromotion({
      agent,
      candidate,
      heldOut,
      deps: { replay, sampler: new SeededSampler(7), lineage, posteriorDraws: 2048, at: AT }
    });
    expect(result.decision).toBe("reject");
    expect(result.evidence.stage).toBe("anti-forgetting");
    expect(result.lineageNode).toBeUndefined();
    expect(lineage.nodes()).toHaveLength(1);

    // The same gate promotes the same live fallback when it keeps t1 and robustly wins the rest.
    const keeps: SpecReplayer = (spec, sl) =>
      summary(sl, spec.tools?.includes("web_search") === true ? { t1: true, t2: true, t3: true, t4: true, t5: true } : { t1: true });
    const promoted = await evaluatePromotion({
      agent,
      candidate,
      heldOut,
      deps: { replay: keeps, sampler: new SeededSampler(7), lineage, posteriorDraws: 2048, at: AT }
    });
    expect(promoted.decision).toBe("promote");
    expect(JSON.stringify(promoted.lineageNode?.meta)).toContain("web_search");
  });
});

describe("live fallback selection: selfImproveAgentSpec", () => {
  it("forwards the registered tools, and the gate still decides", () => {
    const spec = baseSpec();
    const input = { spec, signals: liveSignals(), criteria: LIVE, proposedAt: AT, availableTools: REGISTRY };
    const promoted = selfImproveAgentSpec({ ...input, gateInput: { ...qualifyingHoldout(), at: AT } });
    expect(promoted.improvedSpec?.tools).toEqual(["search", "fetch", "web_search"]);
    const rejected = selfImproveAgentSpec({ ...input, gateInput: { ...regressingHoldout(), at: AT } });
    expect(rejected.applied?.decision).toBe("reject");
    expect(rejected.improvedSpec).toBeUndefined();
  });
});

describe("configured fallback behaviour is unchanged", () => {
  const CONFIGURED: AgentSpecModificationCriteria = {
    toolFailureThreshold: 3,
    fallbackTools: { search: "search_fallback", fetch: "fetch_fallback" },
    failFastThreshold: 5
  };

  it("keeps the exact configured proposal (fingerprint pinned at the base commit)", () => {
    const p = proposeAgentSpecModification(baseSpec(), { toolFailures: { search: 4, fetch: 1 } }, CONFIGURED, { proposedAt: AT });
    expect(p.fingerprint).toBe("d9f91f8639a111c6fd3766eff37aabf9398df30482c3028768f32741356a594e");
    expect(p.changes).toEqual([
      {
        kind: "add_fallback_tool",
        field: "tools",
        reason: 'Tool "search" failed 4 time(s) (≥ 3); adding fallback tool "search_fallback".',
        observed: 4,
        threshold: 3,
        detail: { kind: "add_fallback_tool", primaryTool: "search", fallbackTool: "search_fallback" }
      }
    ]);
    expect(p.fallbackRefusals).toBeUndefined();
  });

  it("ignores the tool inventory and the failure trace unless live selection is opted into", () => {
    const plain = proposeAgentSpecModification(baseSpec(), { toolFailures: { search: 4, fetch: 1 } }, CONFIGURED, { proposedAt: AT });
    const withInventory = proposeAgentSpecModification(
      baseSpec(),
      { toolFailures: { search: 4, fetch: 1 }, toolFailureEvidence: toolFailureEvidenceFromRun(failingRun()) },
      { ...CONFIGURED, fallbackSelection: "configured" },
      { proposedAt: AT, availableTools: REGISTRY }
    );
    expect(withInventory.changes).toEqual(plain.changes);
    expect(withInventory.fingerprint).toBe(plain.fingerprint);
    // Without fallbackTools, configured mode still proposes no fallback even when tools are registered.
    const none = proposeAgentSpecModification(baseSpec(), { toolFailures: { search: 4 } }, { toolFailureThreshold: 3 }, {
      proposedAt: AT,
      availableTools: REGISTRY
    });
    expect(none.changes).toEqual([]);
  });
});

class SeededSampler implements BayesianSampler {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  uniform(): number {
    this.state = (Math.imul(this.state, 1_664_525) + 1_013_904_223) >>> 0;
    return (this.state + 1) / 4_294_967_297;
  }
}

function summary(sl: HeldOutSlice, verdicts: Readonly<Record<string, boolean>>): HeldOutEvalSummary {
  const results: HeldOutEvalResult[] = sl.tasks.map((t) => ({ id: t.id, proven: verdicts[t.id] ?? false, answer: "", evidence: "" }));
  const passed = results.filter((r) => r.proven).length;
  return {
    total: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    byLevel: {},
    calibration: { meanConfidencePass: null, meanConfidenceFail: null, n: 0 },
    results
  };
}
