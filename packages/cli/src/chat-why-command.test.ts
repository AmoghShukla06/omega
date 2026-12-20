/**
 * chat-why-command.test.ts — falsifiable tests for S4 "/why" causal attribution command.
 *
 * Tests:
 * (1) Dominant cause: given a trace with a dominant cause, attributeRun's top-ranked candidate
 *     is that cause and the fingerprint is stable across runs (toEqual).
 * (2) Advisory rollback: the proposal is applied:false and names exactly ONE operation targeting
 *     the top candidate (fails if it enacts or proposes multiple ops).
 * (3) Rendered output: the output includes ranked candidates with scores (not hollow).
 * (4) Determinism: same trace → same ranking + same proposal fingerprint.
 * (5) No-trace guard: handler emits a clear message when no trace is available.
 * (6) JSON mode: emits a parseable JSON line with attribution + proposal.
 */

import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, attributeRun, extractMemoryReadsFromTrace, extractSkillAdapterUsesFromTrace, extractRouteDecisionsFromTrace } from "@omega/core";
import type { RunOutput, TraceEvent } from "@omega/core";
import {
  handleWhyCommand,
  runWhyAttribution,
  renderAttributionCandidates,
  renderRollbackProposalCard,
  whyCommand,
  type WhyCommandContext,
  type WhyCommandJsonOutput,
} from "./chat-why-command.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────────

/** Minimal valid RunOutput fixture. */
function makeRunOutput(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run-001",
    agentId: "agent-chat",
    sessionId: "sess-001",
    content: "The answer is 42.",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-001",
    ...overrides,
  };
}

/** Create a memory.recalled TraceEvent. */
function memoryRecalledEvent(
  id: string,
  memoryBlockId: string,
  score: number,
  contentExcerpt?: string
): TraceEvent {
  return {
    id,
    traceId: "trace-001",
    runId: "run-001",
    kind: "memory.recalled",
    timestamp: "2024-01-01T00:00:00.000Z",
    data: {
      memoryBlockId,
      scope: "workspace",
      score,
      ...(contentExcerpt !== undefined ? { contentExcerpt } : {}),
    },
  };
}

/**
 * Create a tool.finished TraceEvent for an adapter-backed tool.
 *
 * The extractor reads `tool.finished` events where `data.skillAdapter` is the adapter name
 * and `data.ok === false` signals an error result. This is the real field contract from
 * `extractSkillAdapterUsesFromTrace` in causal-attribution.ts.
 */
function toolFinishedEvent(id: string, skillAdapter: string, okResult: boolean): TraceEvent {
  return {
    id,
    traceId: "trace-001",
    runId: "run-001",
    kind: "tool.finished",
    timestamp: "2024-01-01T00:00:02.000Z",
    // `skillAdapter` is the field the extractor reads; `ok: false` signals error
    data: { skillAdapter, ok: okResult },
  };
}

/** Create a model.route.policy_applied TraceEvent. */
function routePolicyEvent(id: string, routeId: string, selectedModel: string, priorModelRef: string, nonDefault: boolean): TraceEvent {
  return {
    id,
    traceId: "trace-001",
    runId: "run-001",
    kind: "model.route.policy_applied",
    timestamp: "2024-01-01T00:00:00.500Z",
    data: { routeId, selectedModel, priorModelRef, nonDefault },
  };
}

/**
 * Build an InMemoryTraceSink pre-loaded with the given events.
 */
function makeSink(events: TraceEvent[]): InMemoryTraceSink {
  const sink = new InMemoryTraceSink();
  for (const e of events) {
    sink.record(e);
  }
  return sink;
}

// ── (1) Dominant cause + stable fingerprint ───────────────────────────────────────────────────

describe("(1) Dominant cause — top-ranked candidate is the dominant one + fingerprint stable", () => {
  it("skill adapter with ok=false outranks a medium-score memory block", () => {
    const output = makeRunOutput();
    // High-score cause: skill adapter with ok=false (score=0.85 via error path)
    // Low-score cause: memory block at retrieval score 0.3 (score=0.30)
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-abc", 0.3, "some fact"),
      toolFinishedEvent("ev-2", "search-web", false), // ok=false → errorResult=true → score=0.85
    ];
    const sink = makeSink(events);

    const { attribution } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    // Top candidate should be the skill adapter (score 0.85 > 0.30)
    expect(attribution.candidates.length).toBeGreaterThanOrEqual(1);
    const top = attribution.candidates[0];
    expect(top).toBeDefined();
    expect(top!.kind).toBe("skill_adapter");
    expect(top!.score).toBeGreaterThan(0.5);
  });

  it("fingerprint is stable: same trace inputs produce identical fingerprint across two calls", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-stable", 0.9, "critical fact"),
      routePolicyEvent("ev-2", "route-A", "gpt-4", "gpt-3.5", true),
    ];

    const sink1 = makeSink(events);
    const sink2 = makeSink(events);

    const { attribution: attr1 } = runWhyAttribution(output, sink1, "1970-01-01T00:00:00.000Z");
    const { attribution: attr2 } = runWhyAttribution(output, sink2, "1970-01-01T00:00:00.000Z");

    // Fingerprints must be byte-identical (deterministic pure function)
    expect(attr1.fingerprint).toEqual(attr2.fingerprint);
    // Candidate list must be structurally equal
    expect(attr1.candidates).toEqual(attr2.candidates);
  });

  it("non-default route outranks a default route", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      routePolicyEvent("ev-1", "route-default", "gpt-3.5", "gpt-3.5", false),
      routePolicyEvent("ev-2", "route-changed", "gpt-4", "gpt-3.5", true),
    ];
    const sink = makeSink(events);

    const { attribution } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    // non-default route (score=0.75) must rank above default route (score=0.30)
    expect(attribution.candidates.length).toBeGreaterThanOrEqual(2);
    const top = attribution.candidates[0];
    expect(top!.kind).toBe("route_decision");
    expect(top!.artifactId).toBe("route-changed");
  });
});

// ── (2) Advisory rollback: applied:false + exactly ONE operation targeting top candidate ──────

describe("(2) Advisory rollback — applied:false, single op, targets top candidate", () => {
  it("proposal.applied is always false", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      toolFinishedEvent("ev-1", "code-runner", false), // ok=false → errorResult
    ];
    const sink = makeSink(events);

    const { proposal } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    expect(proposal).toBeDefined();
    // The literal false check — proposal MUST NOT be applied
    expect(proposal!.applied).toBe(false);
  });

  it("proposal targets the top-ranked candidate by id", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      toolFinishedEvent("ev-1", "db-query", false), // ok=false → error
    ];
    const sink = makeSink(events);

    const { attribution, proposal } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    const topCandidateId = attribution.candidates[0]!.id;
    expect(proposal!.candidateId).toBe(topCandidateId);
  });

  it("proposal proposes exactly ONE operation (not multiple ops)", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-x", 0.95),
    ];
    const sink = makeSink(events);

    const { proposal } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    expect(proposal).toBeDefined();
    // The proposal object has a single `op` field (not an array) — structural check
    expect(proposal!.op).toBeDefined();
    expect(Array.isArray(proposal!.op)).toBe(false);
    // Verify it is one of the typed ops
    const validKinds = ["restore_memory", "retire_adapter", "revert_route"];
    expect(validKinds).toContain(proposal!.op.kind);
  });

  it("memory block candidate produces a restore_memory op", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-problematic", 0.99, "bad fact"),
    ];
    const sink = makeSink(events);

    const { proposal } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    expect(proposal).toBeDefined();
    expect(proposal!.op.kind).toBe("restore_memory");
    if (proposal!.op.kind === "restore_memory") {
      expect(proposal!.op.memoryBlockId).toBe("mem-problematic");
    }
  });

  it("skill adapter candidate produces a retire_adapter op", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      toolFinishedEvent("ev-1", "my-adapter", false), // ok=false → errorResult
    ];
    const sink = makeSink(events);

    const { proposal } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    expect(proposal).toBeDefined();
    expect(proposal!.op.kind).toBe("retire_adapter");
    if (proposal!.op.kind === "retire_adapter") {
      expect(proposal!.op.adapterName).toBe("my-adapter");
    }
  });

  it("route decision candidate produces a revert_route op", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      routePolicyEvent("ev-1", "route-Z", "gpt-4o", "gpt-3.5-turbo", true),
    ];
    const sink = makeSink(events);

    const { proposal } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");

    expect(proposal).toBeDefined();
    expect(proposal!.op.kind).toBe("revert_route");
    if (proposal!.op.kind === "revert_route") {
      expect(proposal!.op.routeId).toBe("route-Z");
      expect(proposal!.op.priorModelRef).toBe("gpt-3.5-turbo");
    }
  });
});

// ── (3) Rendered output includes candidates with scores (not hollow) ──────────────────────────

describe("(3) Rendered output — includes ranked candidates with scores, not hollow", () => {
  it("renderAttributionCandidates renders each candidate with score and fingerprint", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-A", 0.8, "fact A"),
      memoryRecalledEvent("ev-2", "mem-B", 0.5, "fact B"),
    ];
    const sink = makeSink(events);

    const { attribution } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");
    const rendered = renderAttributionCandidates(attribution.candidates);

    // Must not be empty/hollow
    expect(rendered.length).toBeGreaterThan(0);
    // Must include the score representation
    expect(rendered).toMatch(/score=0\.\d{2}/);
    // Must include the candidate id in "id=ca-<kind>-<hex>" format
    expect(rendered).toMatch(/id=ca-memory_block-[a-f0-9]+/);
    // Must have rank indicators [1], [2]
    expect(rendered).toMatch(/\[1\]/);
    expect(rendered).toMatch(/\[2\]/);
    // Must include candidate labels
    expect(rendered).toContain("memory:");
  });

  it("renderAttributionCandidates returns a non-placeholder message when trace is empty", () => {
    const rendered = renderAttributionCandidates([]);
    expect(rendered).toContain("no causal candidates");
    // Must not be blank
    expect(rendered.trim().length).toBeGreaterThan(0);
  });

  it("renderRollbackProposalCard labels the card as ADVISORY with applied: false", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      toolFinishedEvent("ev-1", "risky-tool", false), // ok=false → error
    ];
    const sink = makeSink(events);

    const { proposal } = runWhyAttribution(output, sink, "2024-01-01T00:00:00.000Z");
    const rendered = renderRollbackProposalCard(proposal!);

    expect(rendered).toContain("ADVISORY");
    expect(rendered).toContain("applied: false");
    expect(rendered).toContain("reversible");
    // Operation kind appears in the card
    expect(rendered).toContain("retire_adapter");
  });

  it("handleWhyCommand prose output contains ranked candidates section", async () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-Y", 0.7, "important memory"),
      toolFinishedEvent("ev-2", "api-call", true), // ok=true → no error, but still a candidate
    ];
    const sink = makeSink(events);

    const lines: string[] = [];
    const ctx: WhyCommandContext = {
      lastRunOutput: output,
      traceSink: sink,
      write: (text) => { lines.push(text); },
      attributedAt: "2024-01-01T00:00:00.000Z",
    };

    await handleWhyCommand(ctx);

    const full = lines.join("");
    expect(full).toContain("/why — causal attribution");
    expect(full).toContain("ranked candidates");
    // Score values present (not a placeholder render)
    expect(full).toMatch(/score=0\.\d{2}/);
    // Summary is present
    expect(full).toContain("summary");
  });
});

// ── (4) Determinism: same trace → same ranking + same proposal fingerprint ────────────────────

describe("(4) Determinism — same trace inputs → same ranking + same proposal fingerprint", () => {
  it("three independent runs from identical inputs produce identical attributions", () => {
    const makeEvents = (): TraceEvent[] => [
      memoryRecalledEvent("ev-1", "mem-determinism", 0.88, "deterministic fact"),
      toolFinishedEvent("ev-2", "tool-determinism", false), // ok=false → error
      routePolicyEvent("ev-3", "route-det", "gpt-4", "gpt-3", false),
    ];

    const output = makeRunOutput();
    const FIXED_AT = "1970-01-01T00:00:00.000Z";

    const run1 = runWhyAttribution(output, makeSink(makeEvents()), FIXED_AT);
    const run2 = runWhyAttribution(output, makeSink(makeEvents()), FIXED_AT);
    const run3 = runWhyAttribution(output, makeSink(makeEvents()), FIXED_AT);

    // Attribution fingerprints must all be identical
    expect(run1.attribution.fingerprint).toEqual(run2.attribution.fingerprint);
    expect(run2.attribution.fingerprint).toEqual(run3.attribution.fingerprint);

    // Candidate list must be structurally identical
    expect(run1.attribution.candidates).toEqual(run2.attribution.candidates);
    expect(run2.attribution.candidates).toEqual(run3.attribution.candidates);

    // Proposal fingerprints must be identical
    expect(run1.proposal!.fingerprint).toEqual(run2.proposal!.fingerprint);
    expect(run2.proposal!.fingerprint).toEqual(run3.proposal!.fingerprint);

    // Same top candidate id across all runs
    expect(run1.attribution.candidates[0]!.id).toEqual(run2.attribution.candidates[0]!.id);
    expect(run2.attribution.candidates[0]!.id).toEqual(run3.attribution.candidates[0]!.id);
  });

  it("different trace inputs produce different fingerprints (not a constant)", () => {
    const output = makeRunOutput();
    const FIXED_AT = "1970-01-01T00:00:00.000Z";

    const run1 = runWhyAttribution(output, makeSink([
      memoryRecalledEvent("ev-1", "mem-AAA", 0.9),
    ]), FIXED_AT);

    const run2 = runWhyAttribution(output, makeSink([
      memoryRecalledEvent("ev-1", "mem-BBB", 0.9),
    ]), FIXED_AT);

    // Different memory block ids → different candidate ids → different fingerprints
    expect(run1.attribution.fingerprint).not.toEqual(run2.attribution.fingerprint);
  });
});

// ── (5) No-trace guard ────────────────────────────────────────────────────────────────────────

describe("(5) No-trace guard — handler emits a clear message when no trace available", () => {
  it("emits a helpful message when lastRunOutput is undefined", async () => {
    const lines: string[] = [];
    const ctx: WhyCommandContext = {
      lastRunOutput: undefined,
      traceSink: undefined,
      write: (text) => { lines.push(text); },
    };

    await handleWhyCommand(ctx);

    const full = lines.join("");
    expect(full).toContain("no trace available");
    expect(full.trim().length).toBeGreaterThan(0);
  });

  it("emits JSON error when lastRunOutput is undefined and json=true", async () => {
    const lines: string[] = [];
    const ctx: WhyCommandContext = {
      lastRunOutput: undefined,
      traceSink: undefined,
      write: (text) => { lines.push(text); },
      json: true,
    };

    await handleWhyCommand(ctx);

    const full = lines.join("").trim();
    const parsed = JSON.parse(full) as { command: string; error: string };
    expect(parsed.command).toBe("why");
    expect(parsed.error).toBe("no_trace");
  });
});

// ── (6) JSON mode ─────────────────────────────────────────────────────────────────────────────

describe("(6) JSON mode — emits parseable JSON with attribution + proposal", () => {
  it("emits a single JSON line when ctx.json=true", async () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-json", 0.75, "some fact"),
      {
        id: "ev-model",
        traceId: "trace-001",
        runId: "run-001",
        kind: "model.responded",
        timestamp: "2024-01-01T00:00:01.000Z",
        data: {
          responseModel: "served-model",
          providerName: "openrouter",
          fallbackFrom: "primary-model",
          fallbackTo: "served-model",
        },
      },
    ];
    const sink = makeSink(events);

    const lines: string[] = [];
    const ctx: WhyCommandContext = {
      lastRunOutput: output,
      traceSink: sink,
      write: (text) => { lines.push(text); },
      json: true,
      attributedAt: "2024-01-01T00:00:00.000Z",
    };

    await handleWhyCommand(ctx);

    const full = lines.join("").trim();
    const parsed = JSON.parse(full) as WhyCommandJsonOutput;
    expect(parsed.command).toBe("why");
    expect(parsed.attribution).toBeDefined();
    expect(parsed.attribution.candidates.length).toBeGreaterThan(0);
    expect(parsed.proposal).toBeDefined();
    expect(parsed.proposal!.applied).toBe(false);
    expect(parsed.servedModel).toEqual({
      model: "served-model",
      provider: "openrouter",
      fallbackFrom: "primary-model",
      fallbackTo: "served-model",
    });
  });

  it("JSON output attribution fingerprint matches direct attributeRun call (byte-identical)", () => {
    const output = makeRunOutput();
    const events: TraceEvent[] = [
      memoryRecalledEvent("ev-1", "mem-fp-check", 0.6),
    ];

    // Run via handler
    const lines: string[] = [];
    const ctx: WhyCommandContext = {
      lastRunOutput: output,
      traceSink: makeSink(events),
      write: (text) => { lines.push(text); },
      json: true,
      attributedAt: "1970-01-01T00:00:00.000Z",
    };

    // Separately compute via core function directly
    const directAttrib = attributeRun({
      output,
      attributedAt: "1970-01-01T00:00:00.000Z",
      memoryReads: extractMemoryReadsFromTrace(events),
      skillAdapterUses: extractSkillAdapterUsesFromTrace(events),
      routeDecisions: extractRouteDecisionsFromTrace(events),
      traceEvents: events,
    });

    // Run handler synchronously (it's async but settles immediately for in-memory test)
    return handleWhyCommand(ctx).then(() => {
      const parsed = JSON.parse(lines.join("").trim()) as WhyCommandJsonOutput;
      expect(parsed.attribution.fingerprint).toEqual(directAttrib.fingerprint);
      expect(parsed.attribution.candidates).toEqual(directAttrib.candidates);
    });
  });
});

// ── (7) Command definition shape ─────────────────────────────────────────────────────────────

describe("(7) whyCommand definition — registry-compatible shape", () => {
  it("exports whyCommand with name=/why and alias=/blame", () => {
    expect(whyCommand.name).toBe("/why");
    expect(whyCommand.aliases).toContain("/blame");
  });

  it("whyCommand.source is builtin", () => {
    expect(whyCommand.source).toBe("builtin");
  });

  it("whyCommand accepts inline args for /why --json", () => {
    expect(whyCommand.acceptsArgs).toBe(true);
  });

  it("whyCommand.run delegates to handleWhyCommand (no-trace guard fires via run)", async () => {
    const lines: string[] = [];
    const ctx: WhyCommandContext = {
      lastRunOutput: undefined,
      traceSink: undefined,
      write: (text) => { lines.push(text); },
    };

    await whyCommand.run("/why", ctx);

    expect(lines.join("")).toContain("no trace available");
  });

  it("whyCommand.summary is non-empty", () => {
    expect(typeof whyCommand.summary).toBe("string");
    expect(whyCommand.summary.length).toBeGreaterThan(0);
  });
});
