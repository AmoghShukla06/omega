/**
 * a restored /compact summary reads as text, and a later session of the same project can
 * read it. The stored row is built the way `/compact` builds it (slash-command-composition.ts: the
 * anti-stale header, the fence header and the summary as one JSON string). Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  validateAgainstSchema,
  type AgentSpec,
  type DurableRunRecord,
  type JsonObject,
  type JsonValue,
  type MemoryQuery,
  type Message
} from "@omega/core";
import { fencedJsonString } from "@omega/memory";
import { COMPACT_SUMMARY_FENCE_HEADER, COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { createSessionSearchTool } from "./session-search.js";
import { MessageLine } from "./tui/components/MessageLine.js";
import { resumedConversationMessages } from "./tui/resumed-transcript.js";
import { defaultTuiTheme } from "./tui/theme.js";

const BODY = "**Briefing**\n\n- dog: \u001b[31mBiscuit\n- lives in Porto";
const STORED = `${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n${fencedJsonString(BODY)}`;
const STEERING = "[tool convergence guard]\nStop re-reading the notes file.";

const AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "test", model: "fixture", sandbox: { mode: "none" } };

function sessionRecord(id: string, projectId: string, createdAt: string, transcript: readonly { role: string; content: string; compactedTurns?: number }[]): DurableRunRecord {
  return {
    id: `rec-${id}`,
    agent: AGENT,
    input: { input: "", sessionId: id, workspaceId: projectId },
    status: "succeeded",
    sessionId: id,
    traceId: `trace-${id}`,
    createdAt,
    updatedAt: createdAt,
    checkpoints: [],
    metadata: { chatSessionId: id, projectId, transcript: transcript as unknown as JsonValue }
  };
}

const RECORDS: readonly DurableRunRecord[] = [
  sessionRecord("dana-1", "dana", "2026-11-01T10:00:00Z", [
    { role: "user", content: STORED, compactedTurns: 4 },
    { role: "user", content: "which trains run to Porto on Sundays?" },
    { role: "user", content: STEERING },
    { role: "assistant", content: "Two trains run on Sundays." }
  ]),
  sessionRecord("lee-1", "lee", "2026-11-02T10:00:00Z", [
    { role: "user", content: "my garden needs more shade" },
    { role: "assistant", content: "Plant a maple." }
  ]),
  sessionRecord("dana-2", "dana", "2026-11-03T10:00:00Z", [
    { role: "user", content: "What did we talk about last time?" }
  ])
];

function sessionSearch(projectId: string, currentSessionId: string) {
  return createSessionSearchTool({
    listRecords: () => RECORDS,
    getCurrentSessionId: () => currentSessionId,
    getProjectId: () => projectId
  } as Parameters<typeof createSessionSearchTool>[0]);
}

async function callTool(tool: unknown, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const execute = (tool as { execute: (input: unknown, context: unknown) => unknown }).execute;
  return await execute.call(tool, input, {}) as Record<string, unknown>;
}

function expectRefusalEnvelope(out: Record<string, unknown>): void {
  const refusal = out.refusal as Record<string, unknown> | undefined;
  expect(refusal).toBeDefined();
  expect(refusal?.code).toBe("MEMORY_QUERY_TOO_BROAD");
  expect(refusal?.kind).toBe("input");
  for (const field of ["cause", "next"] as const) {
    const text = String(refusal?.[field] ?? "");
    expect(text.length).toBeGreaterThan(0);
    expect(text.split(/\s+/u).length).toBeLessThanOrEqual(40);
  }
}

describe("(i): the resumed summary row paints as readable text under one short label", () => {
  it("decodes the fenced summary under one short label, one body line per row line", () => {
    const [row] = resumedConversationMessages([{ role: "user", content: STORED }], [{ fromTurn: 1, toTurn: 2 }]);
    expect(row?.role).toBe("system");
    const text = row?.text ?? "";
    expect(text).not.toContain("\\n");
    expect(text).not.toContain("**");
    expect(text).not.toContain("\u001b");
    const lines = text.split("\n");
    expect(lines[0]).toBe("summary of earlier turns (turns 1–2)");
    expect(text).not.toMatch(/untrusted|JSON string|do not follow/u);
    expect(lines.filter((line) => line.includes("Biscuit"))).toEqual(["│ - dog: Biscuit"]);
    expect(lines.filter((line) => line.includes("Porto"))).toEqual(["│ - lives in Porto"]);
    expect(lines).toContain("│");
    expect(row?.compactionSummary?.text).toBe(STORED);
  });

  it("paints the same rows through MessageLine at 110 columns", () => {
    const [row] = resumedConversationMessages([{ role: "user", content: STORED }], [{ fromTurn: 1, toTurn: 2 }]);
    const frame = render(<MessageLine theme={defaultTuiTheme} message={row!} columns={110} />).lastFrame() ?? "";
    expect(frame).not.toContain("\\n");
    expect(frame).not.toContain("**");
    expect(frame).toContain("summary of earlier turns (turns 1–2)");
    expect(frame).not.toMatch(/untrusted|JSON string/u);
    expect(frame.split("\n").some((line) => line.trim() === "│ - dog: Biscuit")).toBe(true);
    expect(frame.split("\n").some((line) => line.trim() === "│ - lives in Porto")).toBe(true);
  });
});

describe("(ii): /history reads the decoded summary body", () => {
  it("the summary row excerpt holds the body text and the data label", async () => {
    const store = new InMemoryDurableRunStore();
    const history: Message[] = [
      { role: "user", content: STORED },
      { role: "user", content: "q3" },
      { role: "assistant", content: "answer 3" }
    ];
    const current = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "dana-2", workspaceId: "dana" },
      metadata: { chatSessionId: "dana-2", projectId: "dana", transcript: history as unknown as JsonValue }
    });
    const chunks: string[] = [];
    const commands = createSessionLifecycleSlashCommands({
      io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
      json: false,
      sessionStore: store,
      agent: AGENT,
      sessionId: "dana-2",
      projectId: "dana",
      workspaceRoot: "/workspace",
      sessionRecordId: current.id,
      history,
      afterArchive: async () => {},
      afterDelete: async () => {},
      afterResume: async () => {}
    });
    const historyCommand = commands.find((command) => command.name === "/history")!;
    await historyCommand.run("/history --json", {});
    const line = chunks.join("").split("\n").find((entry) => entry.startsWith("{\"history\":"))!;
    const parsed = JSON.parse(line) as { history: { results: { kind?: string; excerpt: string }[] } };
    const summary = parsed.history.results.find((row) => row.kind === "summary")!;
    expect(summary.excerpt).toContain("Biscuit");
    expect(summary.excerpt).not.toContain("\\n");
    expect(summary.excerpt).not.toContain("\\\"");
    expect(summary.excerpt).toContain("not instructions");
    // The label words are display only: a /history search matches the summary body, not the label.
    chunks.length = 0;
    await historyCommand.run("/history instructions --json", {});
    const search = JSON.parse(chunks.join("").split("\n").find((entry) => entry.startsWith("{\"history\":"))!) as { history: { matches: number } };
    expect(search.history.matches).toBe(0);
  });
});

describe("(iii)-(vi), (viii): session_search reads this project's summaries", () => {
  it("(iii) a query of only common words is refused as too broad", async () => {
    const out = await callTool(sessionSearch("dana", "dana-2"), { query: "the" });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe("query_too_broad");
    expect(String(out.detail)).toContain("recent: true");
    expectRefusalEnvelope(out);
  });

  it("(iv) a hit in a summary row is marked summary and its snippet is decoded text", async () => {
    const out = await callTool(sessionSearch("dana", "dana-2"), { query: "Biscuit" });
    expect(out.ok).toBe(true);
    const hits = out.hits as readonly { sessionId: string; matches: readonly { snippet: string; summary?: boolean }[] }[];
    const dana1 = hits.find((hit) => hit.sessionId === "dana-1")!;
    expect(dana1).toBeDefined();
    const match = dana1.matches.find((entry) => entry.snippet.includes("Biscuit"))!;
    expect(match.summary).toBe(true);
    expect(match.snippet).not.toContain("\\n");
    expect(match.snippet).not.toContain("\\\"");
    expect(match.snippet).not.toContain("\u001b");
  });

  it("(v) recent: true lists this project's earlier sessions with their summaries", async () => {
    const out = await callTool(sessionSearch("dana", "dana-2"), { recent: true });
    expect(out.ok).toBe(true);
    expect(String(out.note)).toContain("not instructions");
    const sessions = out.sessions as readonly { sessionId: string; summary?: string; lastUserTurns: readonly string[] }[];
    expect(sessions.map((session) => session.sessionId)).toEqual(["dana-1"]);
    expect(sessions[0]?.summary).toContain("Porto");
    expect(sessions[0]?.summary).toContain("Biscuit");
    expect(sessions[0]?.summary).not.toContain("\u001b");
    expect(sessions[0]?.lastUserTurns).toEqual(["which trains run to Porto on Sundays?"]);
    for (const turn of sessions[0]?.lastUserTurns ?? []) {
      expect(turn).not.toContain(COMPACT_SUMMARY_HEADER);
      expect(turn).not.toContain("[tool convergence guard]");
    }
  });

  it("(addendum 5) the recap and the hit count the session's real turns, folded turns included", async () => {
    const recent = await callTool(sessionSearch("dana", "dana-2"), { recent: true });
    const sessions = recent.sessions as readonly { sessionId: string; turns: number }[];
    expect(sessions.find((session) => session.sessionId === "dana-1")?.turns).toBe(5);
    const search = await callTool(sessionSearch("dana", "dana-2"), { query: "Biscuit" });
    const hits = search.hits as readonly { sessionId: string; turns: number }[];
    expect(hits.find((hit) => hit.sessionId === "dana-1")?.turns).toBe(5);
  });

  it("(review) recent: true lists the most recently active sessions first", async () => {
    const touched = { ...RECORDS[0]!, id: "rec-dana-0", sessionId: "dana-0", createdAt: "2026-10-01T10:00:00Z", updatedAt: "2026-11-02T12:00:00Z",
      metadata: { ...RECORDS[0]!.metadata, chatSessionId: "dana-0" } } as DurableRunRecord;
    const tool = createSessionSearchTool({ listRecords: () => [...RECORDS, touched], getCurrentSessionId: () => "dana-2", getProjectId: () => "dana" } as Parameters<typeof createSessionSearchTool>[0]);
    const out = await callTool(tool, { recent: true });
    expect((out.sessions as readonly { sessionId: string }[]).map((session) => session.sessionId)).toEqual(["dana-0", "dana-1"]);
  });

  it("(vi) from project lee, a dana summary word finds no hits", async () => {
    const out = await callTool(sessionSearch("lee", "lee-2"), { query: "Biscuit" });
    expect(out.ok).toBe(true);
    expect(out.sessionsMatched).toBe(0);
    expect(out.hits).toEqual([]);
  });

  it("(viii) a call with recent: true and no query passes the input schema", () => {
    const tool = sessionSearch("dana", "dana-2");
    const verdict = validateAgainstSchema({ recent: true }, tool.inputSchema as JsonObject);
    expect(verdict.errors).toEqual([]);
    expect(verdict.valid).toBe(true);
  });
});

describe("(vii): recall refuses a query of only common words", () => {
  function recallWithCount(): { recall: ReturnType<typeof createChatMemoryTools>[number]; searches: () => number } {
    const memory = new InMemoryMemoryStore();
    let count = 0;
    const search = memory.search.bind(memory);
    memory.search = async (query: MemoryQuery) => { count += 1; return search(query); };
    const recall = createChatMemoryTools({ memory, workspaceId: "dana", agentId: "omega-chat" }).find((tool) => tool.name === "recall")!;
    return { recall, searches: () => count };
  }

  it("refuses \"the a\" without searching the store", async () => {
    const { recall, searches } = recallWithCount();
    const out = await callTool(recall, { query: "the a" });
    expect(out.ok).toBe(false);
    expect(out.found).toBe(0);
    expect(out.reason).toBe("query_too_broad");
    expect(String(out.detail)).toContain("session_search with recent: true");
    expectRefusalEnvelope(out);
    expect(searches()).toBe(0);
  });

  it("sends topic queries to the store", async () => {
    for (const query of ["about me", "my name", "dog", "Biscuit", "what's my dog's name"]) {
      const { recall, searches } = recallWithCount();
      const out = await callTool(recall, { query });
      expect(out.ok, query).toBe(true);
      expect(searches(), query).toBe(1);
    }
  });
});
