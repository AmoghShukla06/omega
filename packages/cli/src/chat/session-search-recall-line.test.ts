import type { AgentSpec, DurableRunRecord, JsonValue, MemoryRecord, RunOutput, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createSessionSearchTool, type SessionSearchToolInput } from "./session-search.js";
import { formatTuiRecallSourcesLine } from "./session-search-recall-line.js";
import { renderSuccessfulTurnOutput } from "./turn-output.js";

/**
 * chat S6, line mode: the recall card after a turn counts the memories recalled AND the earlier sessions
 * the turn's session_search calls returned, naming session search once. A turn with memory recall only prints the
 * memory card byte for byte. The tool results are the real session_search answers over synthetic sessions.
 */

const PROJECT = "recall-line";
const AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "synthetic", model: "fixture", sandbox: { mode: "none" } };

function session(id: string, at: string, turns: readonly string[]): DurableRunRecord {
  const transcript = turns.flatMap((text) => [{ role: "user", content: text }, { role: "assistant", content: `Noted: ${text}` }]);
  return {
    id: `rec-${id}`, agent: AGENT, input: { input: "", sessionId: id, workspaceId: PROJECT }, status: "succeeded",
    sessionId: id, traceId: `trace-${id}`, createdAt: at, updatedAt: at, checkpoints: [],
    metadata: { chatSessionId: id, projectId: PROJECT, transcript: transcript as unknown as JsonValue },
  };
}

const RECORDS = [
  session("kiln-a", "2026-11-20T10:00:00Z", ["Plan the kiln schedule for the glaze firing.", "Order the celadon glaze."]),
  session("kiln-b", "2026-11-21T10:00:00Z", ["Repair the kiln shelf before the open-studio date."]),
  session("live", "2026-11-22T10:00:00Z", ["Which kiln notes do we have?"]),
];

async function sessionSearch(id: string, input: SessionSearchToolInput): Promise<ToolResult> {
  const tool = createSessionSearchTool({ listRecords: () => RECORDS, getCurrentSessionId: () => "live", getProjectId: () => PROJECT });
  const content = await tool.execute(input, {} as Parameters<typeof tool.execute>[1]);
  return { id, name: "session_search", ok: true, content };
}

function memory(id: string, content: string): MemoryRecord {
  return {
    id, scope: "workspace", kind: "semantic", content, tags: ["project"], importance: 0.8,
    createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z",
  };
}

function render(overrides: Partial<RunOutput>): string {
  const buffer: string[] = [];
  renderSuccessfulTurnOutput({
    io: { stdout: { write: (value: string) => { buffer.push(value); return true; } }, color: false },
    json: false, isTty: false, turnRich: false, turnLiveStream: false, streamed: "", turn: 2, line: "What did we talk about last time?",
    events: [], content: "assistant reply", toolCalls: [], attempt: 1, sessionCost: { priced: true, usd: 0 },
    run: {
      id: "run-1", agentId: "omega-chat", sessionId: "live", content: "assistant reply", messages: [], toolResults: [],
      learningItems: [], memoriesWritten: [], traceId: "trace-1", ...overrides,
    },
  });
  return buffer.join("");
}

const recallLines = (text: string) => text.split("\n").filter((line) => line.startsWith("  ↺"));

describe("chat S6: the line-mode recall card counts memories and session-search hits", () => {
  it("a turn with 1 recalled memory and session_search over 2 earlier sessions prints both counts", async () => {
    const text = render({ memoriesRecalled: [memory("m1", "The user runs a pottery studio.")], toolResults: [await sessionSearch("s1", { recent: true })] });
    const lines = recallLines(text);
    expect(lines[0]).toBe("  ↺ recalled 1 memory item for this project · session search found 2 earlier sessions [/memory]");
    expect(lines[1]).toMatch(/^ {2}↺ recalled: "The user runs a pottery studio\." \(.*\) \[\/why\]$/u);
    expect(lines).toHaveLength(2);
  });

  it("a turn with memory recall only prints the memory card byte for byte", () => {
    const text = render({ memoriesRecalled: [memory("m1", "The user runs a pottery studio."), memory("m2", "The studio opens on Saturdays.")] });
    expect(recallLines(text)[0]).toBe("  ↺ recalled 2 memory items for this project [/memory]");
    expect(text).not.toContain("session search");
  });

  it("counts distinct earlier sessions across calls and leaves out the live session", async () => {
    const text = render({ toolResults: [await sessionSearch("s1", { query: "kiln" }), await sessionSearch("s2", { query: "glaze" })] });
    expect(recallLines(text)).toEqual(["  ↺ session search found 2 earlier sessions"]);
  });

  it("names session search once when it found no earlier session", async () => {
    const text = render({ memoriesRecalled: [memory("m1", "The user runs a pottery studio.")], toolResults: [await sessionSearch("s1", { query: "zz-unmatched-topic" })] });
    expect(recallLines(text)[0]).toBe("  ↺ recalled 1 memory item for this project · session search found no earlier session [/memory]");
  });

  it("reports a verified playbook outcome on the existing recall line", () => {
    expect(formatTuiRecallSourcesLine(0, undefined, [
      { name: "deploy-worker-canary", outcome: "helped" },
      { name: "restart-worker", outcome: "failed" }
    ])).toBe("◇ used playbook deploy-worker-canary · helped · used playbook restart-worker · failed");
  });
});
