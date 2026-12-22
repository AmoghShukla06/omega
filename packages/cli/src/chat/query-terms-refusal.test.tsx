/**
 * refusal envelope spec r3: the too-broad lookup refusal of `session_search` and `recall` carries the envelope
 * fields, is scrubbed and stripped of terminal sequences, shows as a neutral refusal card, and is not counted as a failed
 * call. Only Omega's own envelope marks a refusal: tool text that merely says "refused" stays a failure.
 */
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { InMemoryMemoryStore, type DurableRunRecord, type ToolResult } from "@omega/core";
import { createChatMemoryTools } from "./memory-tools.js";
import { isTooBroadQuery, localRefusal, MEMORY_QUERY_TOO_BROAD } from "./query-terms.js";
import { createSessionSearchTool } from "./session-search.js";
import { MessageLine } from "./tui/components/MessageLine.js";
import { applyTuiEvent, initialTuiState } from "./tui/state.js";
import { defaultTuiTheme } from "./tui/theme.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";
import { deriveToolResultState } from "./tui/tool-result-status.js";

// A synthetic key-shaped value, built from parts at test time so the source holds no key-shaped literal.
const FAKE_KEY = ["sk", "test" + "0123456789abc" + "defABCDEF0123"].join("-");
const KINDS = ["policy", "setup", "trust", "limit", "auth", "input"];

function expectEnvelope(value: unknown): Record<string, unknown> {
  const refusal = value as Record<string, unknown>;
  expect(refusal.code).toBe(MEMORY_QUERY_TOO_BROAD);
  expect(String(refusal.code)).toMatch(/^MEMORY_[A-Z0-9_]+$/u);
  expect(refusal.kind).toBe("input");
  expect(KINDS).toContain(refusal.kind);
  expect(refusal.docs).toBe("https://docs.futureagi.com/docs/omega/chat/sessions-and-context");
  expect(refusal.retryable).toBe(false);
  for (const field of ["cause", "next"] as const) {
    const text = String(refusal[field]);
    expect(text.length).toBeGreaterThan(0);
    expect(text.split(/\s+/u).length).toBeLessThanOrEqual(40);
    expect(text).not.toMatch(/OME-|lane\/|\/home\/|\/Users\/|\u001b/u);
  }
  return refusal;
}

async function execute(tool: unknown, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const run = (tool as { execute: (input: unknown, context: unknown) => unknown }).execute;
  return await run.call(tool, input, {}) as Record<string, unknown>;
}

function settle(result: ToolResult): { state: string; frame: string } {
  const state = deriveToolResultState(result);
  const summary = summarizeToolResult(result.name, result.content, result.ok !== false);
  const tool = { id: result.id, name: result.name, state, ...previewToolResult(result, summary), ...(summary !== undefined ? { summary } : {}) };
  let app = initialTuiState({ model: "echo", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" });
  app = applyTuiEvent(app, { type: "tool", tool });
  app = applyTuiEvent(app, { type: "streamEnd" });
  const view = render(<MessageLine theme={defaultTuiTheme} message={app.messages[0]!} columns={60} />);
  const frame = view.lastFrame() ?? "";
  view.unmount();
  return { state, frame };
}

const NO_RECORDS: readonly DurableRunRecord[] = [];

describe("refusal envelope: one test per refusal path", () => {
  it("session_search with a common-word query", async () => {
    const out = await execute(createSessionSearchTool({ listRecords: () => NO_RECORDS }), { query: "the a" });
    expect(out.ok).toBe(false);
    expectEnvelope(out.refusal);
  });

  it("recall with a common-word query", async () => {
    const recall = createChatMemoryTools({ memory: new InMemoryMemoryStore(), workspaceId: "w", agentId: "a" }).find((tool) => tool.name === "recall")!;
    const out = await execute(recall, { query: "of the" });
    expect(out.ok).toBe(false);
    expect(out.found).toBe(0);
    expectEnvelope(out.refusal);
  });

  it("the guard covers one character and the closed set only", () => {
    expect(isTooBroadQuery("x")).toBe(true);
    expect(isTooBroadQuery("Is it THIS or that")).toBe(true);
    for (const query of ["about me", "my name", "dog", "Biscuit", "what's my dog's name", ""]) expect(isTooBroadQuery(query), query).toBe(false);
  });
});

describe("refusal envelope: scrubbed and plain", () => {
  it("masks a key-bearing URL and strips terminal sequences from cause and next", () => {
    const refusal = localRefusal({
      kind: "input",
      code: "MEMORY_PROBE",
      cause: `The page https://api.example.test/v1?api_key=${FAKE_KEY} was \u001b[31mrefused.`,
      next: "Retry \u001b]0;title\u0007later."
    });
    expect(refusal.cause).not.toContain(FAKE_KEY);
    expect(refusal.cause).toContain("api_key=[redacted]");
    expect(refusal.cause).not.toContain("\u001b");
    expect(refusal.next).not.toMatch(/\u001b|\u0007/u);
    expect(refusal).not.toHaveProperty("docs");
    expect(refusal).not.toHaveProperty("retryable");
  });
});

describe("refusal envelope: counted as refused, not failed", () => {
  it("a refused lookup settles as a completed call on a neutral card with cause, next and code", async () => {
    for (const [name, content] of [
      ["session_search", await execute(createSessionSearchTool({ listRecords: () => NO_RECORDS }), { query: "the" })],
      ["recall", await execute(createChatMemoryTools({ memory: new InMemoryMemoryStore(), workspaceId: "w", agentId: "a" }).find((tool) => tool.name === "recall")!, { query: "a" })]
    ] as const) {
      const { state, frame } = settle({ id: `r-${name}`, name, ok: true, content: content as ToolResult["content"] });
      expect(state, name).toBe("ok");
      expect(frame, name).not.toContain("✗");
      expect(frame, name).toContain("○");
      const flat = frame.replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ");
      expect(flat, name).toContain("The query has only common words");
      expect(flat, name).toContain("Next: Name a topic word");
      expect(flat, name).toContain(MEMORY_QUERY_TOO_BROAD);
    }
  });

  it("negative: tool text that says refused, without Omega's envelope reason, stays a failure", () => {
    const providerText: ToolResult = { id: "n1", name: "recall", ok: true, content: { ok: false, error: "the provider refused the request" } };
    const otherReason: ToolResult = { id: "n2", name: "session_search", ok: true, content: { ok: false, reason: "refused", detail: "refused by upstream" } };
    expect(deriveToolResultState(providerText)).toBe("failed");
    expect(deriveToolResultState(otherReason)).toBe("failed");
    expect(settle(otherReason).frame).toContain("✗");
  });
});
