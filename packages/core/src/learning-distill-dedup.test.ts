import { describe, expect, it, vi } from "vitest";
import {
  ContinualLearningEngine,
  InMemoryLearningStore,
  distillLearningSignal,
  isContentFreeToolLesson,
  mergeRepeatSightingMetadata,
  normalizeLessonDedupeText,
  type LearningDistillationInput,
} from "./learning.js";
import type { AgentSpec, MemoryRecord } from "./types.js";

const SYNTHETIC_AKIA = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

function makeAgent(overrides?: Partial<NonNullable<AgentSpec["learning"]>>): AgentSpec {
  return {
    id: "learning-distill-agent",
    name: "Learning Distill Agent",
    role: "assistant",
    instructions: "Follow learned rules.",
    learning: {
      mode: "automatic",
      minConfidence: 0.5,
      promoteAfter: 1,
      scopes: ["agent"],
      ...overrides,
    },
  };
}

function makeMemoryWriter(): {
  readonly records: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[];
  readonly writeMemory: (
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
  ) => Promise<MemoryRecord>;
} {
  const records: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[] = [];
  return {
    records,
    writeMemory: async (record) => {
      records.push(record);
      return {
        ...record,
        id: `mem-${records.length}`,
        createdAt: "2026-12-17T00:00:00Z",
        updatedAt: "2026-12-17T00:00:00Z",
      };
    },
  };
}

describe("ContinualLearningEngine distillation, normalized dedup, write-gate screening, and trend-key restoration", () => {
  it("skips content-free tool_success boilerplate when skipContentFreeToolSignals is enabled", async () => {
    const store = new InMemoryLearningStore();
    const writer = makeMemoryWriter();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: writer.writeMemory,
      skipContentFreeToolSignals: true,
    });
    const agent = makeAgent({ mode: "candidate" });

    expect(
      isContentFreeToolLesson({
        kind: "tool_success",
        content: "Tool get_item succeeded for arguments linked to call call_1.",
      }),
    ).toBe(true);

    const captured = await engine.captureToolResults(agent, [
      { id: "call_1", name: "get_item", ok: true, output: { ok: true } },
      { id: "call_2", name: "get_item", ok: false, error: "rate limit exceeded" },
    ]);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.content).toContain("failed with error: rate limit exceeded");
  });

  it("deduplicates lessons by normalized text (case, whitespace, trailing punctuation) and invokes optional distiller", async () => {
    const store = new InMemoryLearningStore();
    const writer = makeMemoryWriter();
    const distiller = vi.fn(async (input: LearningDistillationInput) => {
      if (input.content.includes("noise")) return null;
      return { content: "Avoid emojis in hooks." };
    });
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: writer.writeMemory,
      distiller,
    });
    const agent = makeAgent({ mode: "automatic", promoteAfter: 2 });

    expect(normalizeLessonDedupeText("  Avoid   EMOJIS in hooks!!! ")).toBe(
      "avoid emojis in hooks",
    );

    // Non-lesson dropped by distiller
    const dropped = await engine.captureSignal(agent, {
      kind: "fact",
      content: "transient noise from run 1",
      confidence: 0.9,
    });
    expect(dropped).toBeUndefined();

    // First sighting stored as approved (evidenceCount=1)
    const first = await engine.captureSignal(agent, {
      kind: "user_correction",
      content: "Avoid emojis in hooks",
      confidence: 0.8,
    });
    expect(first?.status).toBe("approved");
    expect(first?.evidenceCount).toBe(1);

    // Repeat sighting with different casing / whitespace / punctuation deduplicates and promotes
    const second = await engine.captureSignal(agent, {
      kind: "user_correction",
      content: "  AVOID   emojis in hooks!! ",
      confidence: 0.85,
    });
    expect(second?.id).toBe(first?.id);
    expect(second?.status).toBe("promoted");
    expect(writer.records).toHaveLength(1);
    expect(await store.list(agent.id)).toHaveLength(1);
  });

  it("screens taskInput and metadata through the write gate before handing them to the optional distiller", async () => {
    const store = new InMemoryLearningStore();
    const writer = makeMemoryWriter();
    const seen: LearningDistillationInput[] = [];
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: writer.writeMemory,
      distiller: async (input) => {
        seen.push(input);
        return { content: "Check webhook signatures before parsing." };
      },
    });
    const agent = makeAgent({ mode: "candidate" });

    // Secret in taskInput MUST NOT reach distiller; PII in taskInput MUST be masked.
    await engine.captureSignal(agent, {
      kind: "user_correction",
      content: "Verify webhook headers.",
      confidence: 0.8,
      taskInput: `Deploy using key ${SYNTHETIC_AKIA} for alice@example.com`,
      metadata: {
        taskInput: `Secret ${SYNTHETIC_AKIA}`,
        safeContext: "webhook-handler",
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.taskInput).toBeUndefined();
    expect(JSON.stringify(seen[0])).not.toContain(SYNTHETIC_AKIA);
    expect(seen[0]!.metadata?.safeContext).toBe("webhook-handler");

    // Non-secret taskInput with personal data reaches distiller with email masked.
    await engine.captureSignal(agent, {
      kind: "user_correction",
      content: "Always reply concisely to customer inquiries.",
      confidence: 0.85,
      taskInput: "Reply to bob.smith@example.com about billing.",
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.taskInput).toBeDefined();
    expect(seen[1]!.taskInput).not.toContain("bob.smith@example.com");
  });

  it("masks personal data and refuses secrets in lesson content BEFORE handing it to the optional distiller", async () => {
    const store = new InMemoryLearningStore();
    const seen: LearningDistillationInput[] = [];
    const agent = makeAgent({ mode: "candidate" });

    // Secret in lesson content refuses before distiller is invoked at all.
    const refused = await distillLearningSignal(
      agent,
      "agent",
      {
        kind: "fact",
        content: `Use AWS key ${SYNTHETIC_AKIA} for uploads.`,
        confidence: 0.9,
      },
      {
        store,
        distiller: async (input) => {
          seen.push(input);
          return { content: input.content };
        },
      },
    );
    expect(refused).toBeUndefined();
    expect(seen).toHaveLength(0);

    // Personal data in lesson content reaches distiller MASKED (never raw email).
    const masked = await distillLearningSignal(
      agent,
      "agent",
      {
        kind: "preference",
        content: "Send weekly digests to jane.doe@example.com on Fridays.",
        confidence: 0.9,
      },
      {
        store,
        distiller: async (input) => {
          seen.push(input);
          return { content: input.content };
        },
      },
    );
    expect(masked).toBeDefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.content).not.toContain("jane.doe@example.com");
  });

  it("restores trendGroupKey on a later clean repeat sighting and drops stale trend labels on partial sightings", async () => {
    const store = new InMemoryLearningStore();
    const writer = makeMemoryWriter();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: writer.writeMemory,
    });
    const agent = makeAgent({ mode: "automatic", promoteAfter: 4 });

    // 1. Clean sighting with valid screened trendGroupKey and trendGroupLabel
    const s1 = await engine.captureSignal(agent, {
      kind: "tool_failure",
      content: "Retry http_fetch after backoff.",
      confidence: 0.8,
      metadata: {
        trendGroupKey: "eval:http-retry",
        trendGroupLabel: "Initial HTTP Retry Trend",
      },
    });
    expect(s1?.metadata?.trendGroupKey).toBe("eval:http-retry");
    expect(s1?.metadata?.trendGroupLabel).toBe("Initial HTTP Retry Trend");

    // 2. Partial repeat sighting WITHOUT a screened trendGroupKey drops both key and stale label
    const s2 = await engine.captureSignal(agent, {
      kind: "tool_failure",
      content: "Retry http_fetch after backoff.",
      confidence: 0.82,
      metadata: {
        trendGroupKey: `tool:http_fetch:${SYNTHETIC_AKIA.toLowerCase()}`,
      },
    });
    expect(s2?.id).toBe(s1?.id);
    expect(s2?.metadata?.trendGroupKey).toBeUndefined();
    expect(s2?.metadata?.trendGroupLabel).toBeUndefined();

    // 3. Subsequent clean sighting RESTORES trendGroupKey and refreshes trendGroupLabel
    const s3 = await engine.captureSignal(agent, {
      kind: "tool_failure",
      content: "Retry http_fetch after backoff.",
      confidence: 0.85,
      metadata: {
        trendGroupKey: "eval:http-retry",
        trendGroupLabel: "Refreshed HTTP Retry Trend",
      },
    });
    expect(s3?.id).toBe(s1?.id);
    expect(s3?.metadata?.trendGroupKey).toBe("eval:http-retry");
    expect(s3?.metadata?.trendGroupLabel).toBe("Refreshed HTTP Retry Trend");

    // Direct helper verification
    const partial = mergeRepeatSightingMetadata(
      { trendGroupKey: "eval:a", trendGroupLabel: "Old Label", keep: "yes" },
      { keep: "yes" },
    );
    expect(partial.trendGroupKey).toBeUndefined();
    expect(partial.trendGroupLabel).toBeUndefined();
    const restored = mergeRepeatSightingMetadata(partial, {
      trendGroupKey: "eval:a",
      trendGroupLabel: "New Label",
    });
    expect(restored.trendGroupKey).toBe("eval:a");
    expect(restored.trendGroupLabel).toBe("New Label");
  });

  it("does not throw or promote on a clean repeat sighting of a non-promotable lesson", async () => {
    const store = new InMemoryLearningStore();
    const writer = makeMemoryWriter();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: writer.writeMemory,
    });
    const agent = makeAgent({ mode: "automatic", promoteAfter: 1 });

    const first = await engine.captureSignal(agent, {
      kind: "fact",
      content: "Keep customer account tokens out of shared logs.",
      confidence: 0.85,
      metadata: { containsTaskPrivateData: true },
    });
    expect(first?.status).toBe("candidate");
    expect(first?.evidenceCount).toBe(1);
    expect(first?.metadata?.containsTaskPrivateData).toBe(true);
    expect(first?.metadata?.promotionBlocked).toBe(true);
    expect(writer.records).toHaveLength(0);

    // Clean repeat sighting (no non-promotable flag) must NOT throw "marked non-promotable"
    // and must keep the lesson non-promotable instead of auto-promoting it.
    const repeat = await engine.captureSignal(agent, {
      kind: "fact",
      content: "  keep customer account tokens out of shared logs! ",
      confidence: 0.92,
    });
    expect(repeat?.id).toBe(first?.id);
    expect(repeat?.status).toBe("candidate");
    expect(repeat?.evidenceCount).toBe(2);
    expect(repeat?.confidence).toBe(0.92);
    expect(repeat?.metadata?.containsTaskPrivateData).toBe(true);
    expect(repeat?.metadata?.promotionBlocked).toBe(true);
    expect(writer.records).toHaveLength(0);
    expect(await store.list(agent.id)).toHaveLength(1);
  });

  it("keeps a reviewRequired candidate in the review queue on a clean repeat sighting", async () => {
    const store = new InMemoryLearningStore();
    const writer = makeMemoryWriter();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: writer.writeMemory,
    });
    const agent = makeAgent({ mode: "automatic", promoteAfter: 1 });

    const first = await engine.captureSignal(agent, {
      kind: "fact",
      content: "Verify billing refund caps before issuing credits.",
      confidence: 0.8,
      metadata: { reviewRequired: true },
    });
    expect(first?.status).toBe("candidate");
    expect(first?.evidenceCount).toBe(1);
    expect(first?.metadata?.reviewRequired).toBe(true);
    expect(writer.records).toHaveLength(0);

    // Clean repeat sighting must count evidence while keeping the lesson queued for review.
    const repeat = await engine.captureSignal(agent, {
      kind: "fact",
      content: "VERIFY billing refund caps before issuing credits...",
      confidence: 0.9,
    });
    expect(repeat?.id).toBe(first?.id);
    expect(repeat?.status).toBe("candidate");
    expect(repeat?.evidenceCount).toBe(2);
    expect(repeat?.confidence).toBe(0.9);
    expect(repeat?.metadata?.reviewRequired).toBe(true);
    expect(writer.records).toHaveLength(0);
    expect(await store.list(agent.id)).toHaveLength(1);
  });
});
