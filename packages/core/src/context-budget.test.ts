import { describe, expect, it } from "vitest";
import {
  estimateContextTokens,
  estimatePromptOverheadTokens,
  planContextCompaction,
  partitionForOrganizedCompaction,
  assembleOrganizedContext,
  isPinnedSummaryMessage,
  ORGANIZED_COMPACTION_SUMMARY_HEADER,
  ORGANIZED_COMPACTION_PINNED_METADATA_KEY,
  type Message
} from "./index.js";

const msg = (role: Message["role"], content: string): Message => ({ role, content });
const convo = (n: number): Message[] =>
  Array.from({ length: n }, (_, i) => (i % 2 === 0 ? msg("user", `q${i} ${"x".repeat(40)}`) : msg("assistant", `a${i} ${"y".repeat(40)}`)));
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("context-budget governor", () => {
  it("estimates tokens roughly as chars/4 + per-message overhead", () => {
    const m = [msg("user", "x".repeat(400))];
    const est = estimateContextTokens(m); // ~100 + overhead
    expect(est).toBeGreaterThan(95);
    expect(est).toBeLessThan(120);
  });

  it("estimates inline images from their dimensions, not their base64 length", () => {
    const image: Message = { role: "user", content: [{ type: "image", mimeType: "image/png", data: PIXEL }] };
    const padded: Message = { role: "user", content: [{ type: "image", mimeType: "image/png", data: `${PIXEL}${"A".repeat(100_000)}` }] };
    const textOnly = estimateContextTokens([msg("user", "image")]);
    const imageEstimate = estimateContextTokens([image]);
    expect(imageEstimate).toBeGreaterThan(textOnly + 1_000);
    expect(estimateContextTokens([padded])).toBe(imageEstimate);
  });

  it("under budget + not forced → keep everything, nothing to summarize", () => {
    const messages = convo(4);
    const plan = planContextCompaction(messages, { maxTokens: 100000 });
    expect(plan.overBudget).toBe(false);
    expect(plan.toSummarize).toEqual([]);
    expect(plan.keep).toHaveLength(4);
  });

  it("over budget → keep the most recent N, summarize the older span", () => {
    const messages = convo(20);
    const plan = planContextCompaction(messages, { maxTokens: 50, keepRecent: 6 }); // tiny budget => over
    expect(plan.overBudget).toBe(true);
    expect(plan.keep).toHaveLength(6);
    expect(plan.toSummarize).toHaveLength(14);
    // the kept messages are the LAST six (recency preserved)
    expect(plan.keep[plan.keep.length - 1]).toBe(messages[messages.length - 1]);
    expect(plan.toSummarize[0]).toBe(messages[0]);
  });

  it("force compacts even when under budget", () => {
    const messages = convo(20);
    const plan = planContextCompaction(messages, { maxTokens: 1_000_000, keepRecent: 4, force: true });
    expect(plan.overBudget).toBe(true);
    expect(plan.keep).toHaveLength(4);
    expect(plan.toSummarize).toHaveLength(16);
  });

  it("never splits when there are too few messages to compact", () => {
    const messages = convo(4);
    const plan = planContextCompaction(messages, { maxTokens: 1, keepRecent: 6, force: true });
    expect(plan.toSummarize).toEqual([]); // 4 <= keepRecent(6) → nothing to summarize
    expect(plan.keep).toHaveLength(4);
  });
});

describe("organized compaction helpers", () => {
  it("partitions into [anchor] + [toSummarize] + [recent], preserving the leading anchor", () => {
    const messages: Message[] = [
      msg("system", "you are a careful agent"),
      msg("developer", "constraints: be terse"),
      ...convo(10) // 10 user/assistant body messages
    ];
    const { anchor, toSummarize, recent } = partitionForOrganizedCompaction(messages, 4);
    expect(anchor.map((m) => m.role)).toEqual(["system", "developer"]);
    expect(recent).toHaveLength(4);
    expect(toSummarize).toHaveLength(6); // 10 body - 4 recent
    // recency preserved: last recent message is the last input message
    expect(recent[recent.length - 1]).toBe(messages[messages.length - 1]);
    // the anchor is never summarized
    expect(toSummarize.some((m) => m.role === "system" || m.role === "developer")).toBe(false);
  });

  it("partition with no anchor yields empty anchor block", () => {
    const messages = convo(6);
    const { anchor, toSummarize, recent } = partitionForOrganizedCompaction(messages, 2);
    expect(anchor).toEqual([]);
    expect(recent).toHaveLength(2);
    expect(toSummarize).toHaveLength(4);
  });

  it("partition leaves toSummarize empty when body fits inside keepRecent", () => {
    const messages: Message[] = [msg("system", "sys"), ...convo(3)];
    const { toSummarize, recent } = partitionForOrganizedCompaction(messages, 8);
    expect(toSummarize).toEqual([]);
    expect(recent).toHaveLength(3);
  });

  it("assembles [anchor] + [PROGRESS SUMMARY user message] + [recent]", () => {
    const anchor: Message[] = [msg("system", "sys prompt")];
    const recent = convo(3);
    const out = assembleOrganizedContext({
      anchor,
      progressSummary: "did X; verified Y; next Z",
      recent
    });
    expect(out).toHaveLength(1 + 1 + 3);
    expect(out[0]!.role).toBe("system");
    expect(out[1]!.role).toBe("user"); // summary survives the next anchor-strip
    expect(out[1]!.content).toContain(ORGANIZED_COMPACTION_SUMMARY_HEADER);
    expect(out[1]!.content).toContain("did X; verified Y; next Z");
    expect(out[out.length - 1]).toBe(recent[recent.length - 1]);
  });

  it("includes durable-memory pointers when supplied", () => {
    const out = assembleOrganizedContext({
      anchor: [],
      progressSummary: "summary",
      recent: convo(2),
      memoryPointers: ["mem://abc", "mem://def"]
    });
    expect(out[0]!.content).toContain("DURABLE MEMORY");
    expect(out[0]!.content).toContain("mem://abc");
    expect(out[0]!.content).toContain("mem://def");
  });

  it("stamps the pin metadata flag on the summary so a downstream ingest gate keeps it", () => {
    const out = assembleOrganizedContext({
      anchor: [msg("system", "sys")],
      progressSummary: "did X; verified Y",
      recent: convo(2)
    });
    const summary = out[1]!;
    // The summary carries the pin flag and is recognized by the detector...
    expect(summary.metadata?.[ORGANIZED_COMPACTION_PINNED_METADATA_KEY]).toBe(true);
    expect(isPinnedSummaryMessage(summary)).toBe(true);
    // ...while the recent raw turns are NOT pinned (only the distilled trace is).
    expect(isPinnedSummaryMessage(out[out.length - 1]!)).toBe(false);
  });

  it("degrades to [anchor] + [recent] (no empty summary message) when the summary is blank", () => {
    const anchor: Message[] = [msg("system", "sys")];
    const recent = convo(2);
    const out = assembleOrganizedContext({ anchor, progressSummary: "   ", recent });
    expect(out).toHaveLength(1 + 2); // no summary message injected
    expect(out.every((m) => typeof m.content !== "string" || !m.content.includes(ORGANIZED_COMPACTION_SUMMARY_HEADER))).toBe(true);
  });

  it("counts assistant tool_call ARGUMENTS in the token estimate (not just content)", () => {
    const withArgs: Message = { role: "assistant", content: "ok", toolCalls: [{ id: "1", name: "make_patch", arguments: { patch: "z".repeat(4000) } }] };
    const withoutArgs: Message = { role: "assistant", content: "ok" };
    // The 4000-char diff in the tool args must dominate the estimate; ignoring it would undercount ~1000 tokens.
    expect(estimateContextTokens([withArgs])).toBeGreaterThan(estimateContextTokens([withoutArgs]) + 900);
  });

  it("pin-aware partition pulls a leading prior summary out as priorSummary (not re-summarized)", () => {
    const pinned: Message = { role: "user", content: "[PROGRESS SUMMARY]\n old facts", metadata: { [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true } };
    const messages: Message[] = [msg("system", "sys"), pinned, ...convo(20)];
    const p = partitionForOrganizedCompaction(messages, 4);
    expect(p.priorSummary).toBe(pinned);
    // the prior summary is NOT buried in toSummarize (would cause summary-of-summary decay)
    expect(p.toSummarize.some((m) => isPinnedSummaryMessage(m))).toBe(false);
  });

  it("tool-unit safe: recent never starts on an orphaned tool result", () => {
    // ...assistant(tool_use) | tool result at the naive split boundary → boundary walks back.
    const base = convo(10);
    const assistantToolUse: Message = { role: "assistant", content: "calling", toolCalls: [{ id: "t1", name: "run", arguments: {} }] };
    const toolResult: Message = { role: "tool", content: "result", toolCallId: "t1" } as Message;
    const messages: Message[] = [msg("system", "sys"), ...base, assistantToolUse, toolResult, ...convo(2)];
    const p = partitionForOrganizedCompaction(messages, 3); // keepRecent smaller than the tail
    // recent must not begin with a tool-role message whose tool_use was summarized away
    expect(p.recent[0]!.role).not.toBe("tool");
  });
});

describe("estimatePromptOverheadTokens — the non-transcript prompt the model also reads", () => {
  it("counts instructions chars at the chars/4 heuristic", () => {
    expect(estimatePromptOverheadTokens({ instructions: "x".repeat(4000) })).toBe(1000);
  });

  it("counts serialized tool schemas", () => {
    const tool = { name: "make_patch", description: "d".repeat(1000), parameters: { type: "object" } };
    const est = estimatePromptOverheadTokens({ tools: [tool, tool] });
    expect(est).toBeGreaterThan(500); // two ~1k-char schemas ≈ >500 tokens
  });

  it("instructions + tools compose; empty input is 0", () => {
    expect(estimatePromptOverheadTokens({})).toBe(0);
    const both = estimatePromptOverheadTokens({ instructions: "i".repeat(400), tools: [{ n: "t" }] });
    expect(both).toBeGreaterThan(estimatePromptOverheadTokens({ instructions: "i".repeat(400) }));
  });

  it("fail-soft: an unstringifiable (circular) tool schema contributes a fixed cost, never throws", () => {
    const circular: Record<string, unknown> = { name: "weird" };
    circular["self"] = circular;
    const est = estimatePromptOverheadTokens({ tools: [circular] });
    expect(est).toBeGreaterThan(0);
    expect(Number.isFinite(est)).toBe(true);
  });
});
