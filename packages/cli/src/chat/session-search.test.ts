import { describe, expect, it } from "vitest";
import type { AgentSpec, DurableRunRecord, JsonValue } from "@omega/core";
import {
  createSessionSearchTool,
  searchChatSessions,
  sessionSearchRefs,
  SESSION_SEARCH_PROTOCOL,
  transcriptPeekLines
} from "./session-search.js";
import { TURN_INTERRUPTED_NO_REPLY_MARKER } from "./turn-history-markers.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" }
};

interface RecordFixture {
  readonly recordId: string;
  readonly sessionId?: string;
  readonly createdAt: string;
  readonly projectId?: string;
  readonly title?: string;
  readonly transcript?: readonly { readonly role: string; readonly content: string }[];
  readonly extraMetadata?: Record<string, JsonValue>;
}

function record(fixture: RecordFixture): DurableRunRecord {
  return {
    id: fixture.recordId,
    agent: AGENT,
    input: { input: "", sessionId: fixture.sessionId ?? "none", workspaceId: fixture.projectId ?? "proj" },
    status: "succeeded",
    sessionId: fixture.sessionId ?? "none",
    traceId: `trace-${fixture.recordId}`,
    createdAt: fixture.createdAt,
    updatedAt: fixture.createdAt,
    checkpoints: [],
    metadata: {
      ...(fixture.sessionId !== undefined ? { chatSessionId: fixture.sessionId } : {}),
      ...(fixture.transcript !== undefined ? { transcript: fixture.transcript as unknown as JsonValue } : {}),
      ...(fixture.title !== undefined ? { sessionTitle: fixture.title } : {}),
      projectId: fixture.projectId ?? "proj",
      ...(fixture.extraMetadata ?? {})
    }
  };
}

const RECORDS: readonly DurableRunRecord[] = [
  record({
    recordId: "rec-new",
    sessionId: "chat-parser-fix",
    createdAt: "2026-07-03T10:00:00Z",
    title: "Parser overhaul",
    transcript: [
      { role: "user", content: "please fix the tokenizer bug in the parser" },
      { role: "assistant", content: "done — the parser now handles nested quotes" }
    ]
  }),
  record({
    recordId: "rec-old",
    sessionId: "chat-billing",
    createdAt: "2026-07-01T10:00:00Z",
    transcript: [
      { role: "user", content: "wire the billing poller" },
      { role: "assistant", content: "billing poller wired with receipts" }
    ]
  }),
  record({
    recordId: "rec-not-chat",
    createdAt: "2026-07-02T10:00:00Z",
    transcript: [{ role: "user", content: "parser text in a non-chat record" }]
  })
];

describe("searchChatSessions (pure)", () => {
  it("matches by transcript content with a snippet, message index, turn and role", () => {
    const result = searchChatSessions(RECORDS, "tokenizer", { currentSessionId: "chat-billing" });
    expect(result.sessionsSearched).toBe(2); // the non-chat record is not a session
    expect(result.sessionsMatched).toBe(1);
    expect(result.hits).toHaveLength(1);
    const hit = result.hits[0]!;
    expect(hit.sessionId).toBe("chat-parser-fix");
    expect(hit.recordId).toBe("rec-new");
    expect(hit.current).toBe(false);
    expect(hit.matches[0]).toMatchObject({
      field: "content",
      messageIndex: 1,
      turn: 1,
      role: "user"
    });
    expect(hit.matches[0]!.snippet).toContain("tokenizer");
  });

  it("matches by session id and by title, newest session first", () => {
    const byId = searchChatSessions(RECORDS, "billing");
    expect(byId.hits[0]!.sessionId).toBe("chat-billing");
    expect(byId.hits[0]!.matches.some((m) => m.field === "id")).toBe(true);

    const byTitle = searchChatSessions(RECORDS, "overhaul");
    expect(byTitle.hits[0]!.title).toBe("Parser overhaul");
    expect(byTitle.hits[0]!.matches.some((m) => m.field === "title")).toBe(true);

    const both = searchChatSessions(RECORDS, "chat-");
    expect(both.hits.map((h) => h.sessionId)).toEqual(["chat-parser-fix", "chat-billing"]);
  });

  it("marks the live (post-switch) session current and counts turns", () => {
    const result = searchChatSessions(RECORDS, "parser", { currentSessionId: "chat-parser-fix" });
    const hit = result.hits.find((h) => h.sessionId === "chat-parser-fix");
    expect(hit?.current).toBe(true);
    expect(hit?.turns).toBe(1);
  });

  it("skips saved turn markers and numbers a hit by turn, not by row", () => {
    const withMarker = record({
      recordId: "rec-marker",
      sessionId: "chat-marker",
      createdAt: "2026-07-04T10:00:00Z",
      transcript: [
        { role: "user", content: "deploy the canary" },
        { role: "system", content: TURN_INTERRUPTED_NO_REPLY_MARKER },
        { role: "user", content: "deploy the canary" },
        { role: "assistant", content: "canary deployed" },
        { role: "user", content: "now roll back the zebra flag" }
      ]
    });
    expect(searchChatSessions([withMarker], "got no reply").hits).toHaveLength(0);
    const hit = searchChatSessions([withMarker], "zebra").hits[0]!;
    expect(hit.turns).toBe(3);
    expect(hit.matches[0]).toMatchObject({ field: "content", messageIndex: 4, turn: 3, role: "user" });
  });

  it("a blank query matches nothing (search, not listing)", () => {
    const result = searchChatSessions(RECORDS, "   ");
    expect(result.hits).toHaveLength(0);
    expect(result.sessionsMatched).toBe(0);
    expect(result.sessionsSearched).toBe(2);
  });

  it("restricts to a project when projectId is given", () => {
    const other = record({
      recordId: "rec-other-proj",
      sessionId: "chat-other",
      createdAt: "2026-07-04T10:00:00Z",
      projectId: "elsewhere",
      transcript: [{ role: "user", content: "parser here too" }]
    });
    const result = searchChatSessions([...RECORDS, other], "parser", { projectId: "proj" });
    expect(result.hits.map((h) => h.sessionId)).not.toContain("chat-other");
    const unfiltered = searchChatSessions([...RECORDS, other], "parser");
    expect(unfiltered.hits.map((h) => h.sessionId)).toContain("chat-other");
  });

  it("caps sessions (truncated) and per-session matches (totalMatches keeps the full count)", () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      record({
        recordId: `rec-${i}`,
        sessionId: `chat-common-${i}`,
        createdAt: `2026-07-0${i + 1}T10:00:00Z`,
        transcript: Array.from({ length: 6 }, (_, j) => ({ role: j % 2 === 0 ? "user" : "assistant", content: `common needle line ${j}` }))
      }));
    const result = searchChatSessions(many, "needle", { maxSessions: 2, maxMatchesPerSession: 3 });
    expect(result.sessionsMatched).toBe(5);
    expect(result.hits).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.hits[0]!.matches).toHaveLength(3);
    expect(result.hits[0]!.totalMatches).toBe(6);
  });
});

describe("sessionSearchRefs (durable proof refs)", () => {
  it("collects task-tree receipt ids, artifact ids, merge receipt ids and workflow presence", () => {
    const rich = record({
      recordId: "rec-rich",
      sessionId: "chat-rich",
      createdAt: "2026-07-02T10:00:00Z",
      transcript: [{ role: "user", content: "rich session" }],
      extraMetadata: {
        taskTreeReceipts: [{ id: "task-tree-turn-1-run-a-result-0" }, { id: "task-tree-turn-2-run-b-result-0" }] as unknown as JsonValue,
        backgroundArtifacts: [
          { id: "artifact-1", mergeReceipts: [{ id: "merge-1" }, { id: "merge-2" }] },
          { id: "artifact-2" }
        ] as unknown as JsonValue,
        workflowReceipt: { protocol: "omega-chat-workflow-turn-receipt/v0" } as unknown as JsonValue
      }
    });
    const refs = sessionSearchRefs(rich);
    expect(refs.taskTreeReceiptIds).toEqual(["task-tree-turn-1-run-a-result-0", "task-tree-turn-2-run-b-result-0"]);
    expect(refs.artifactIds).toEqual(["artifact-1", "artifact-2"]);
    expect(refs.mergeReceiptIds).toEqual(["merge-1", "merge-2"]);
    expect(refs.workflowReceipt).toBe(true);
  });

  it("returns empty refs (and false workflow) for a bare session, ignoring malformed entries", () => {
    const bare = record({
      recordId: "rec-bare",
      sessionId: "chat-bare",
      createdAt: "2026-07-02T10:00:00Z",
      extraMetadata: {
        taskTreeReceipts: ["not-an-object", { noId: true }] as unknown as JsonValue,
        workflowReceipt: { protocol: "some-other/v9" } as unknown as JsonValue
      }
    });
    const refs = sessionSearchRefs(bare);
    expect(refs.taskTreeReceiptIds).toEqual([]);
    expect(refs.artifactIds).toEqual([]);
    expect(refs.mergeReceiptIds).toEqual([]);
    expect(refs.workflowReceipt).toBe(false);
  });

  it("hits carry their record's refs", () => {
    const withRefs = record({
      recordId: "rec-refs",
      sessionId: "chat-refs",
      createdAt: "2026-07-02T10:00:00Z",
      transcript: [{ role: "user", content: "needle" }],
      extraMetadata: { backgroundArtifacts: [{ id: "artifact-9" }] as unknown as JsonValue }
    });
    const result = searchChatSessions([withRefs], "needle");
    expect(result.hits[0]!.refs.artifactIds).toEqual(["artifact-9"]);
  });
});

describe("transcriptPeekLines (pure)", () => {
  it("returns the LAST lines with speaker prefixes and continuation indent", () => {
    const lines = transcriptPeekLines([
      { role: "user", text: "first question" },
      { role: "assistant", text: "line one\nline two" },
      { role: "user", text: "second question" },
      { role: "assistant", text: "final answer" }
    ], 4);
    expect(lines).toEqual([
      "omega › line one",
      "  line two",
      "you › second question",
      "omega › final answer"
    ]);
  });

  it("drops blank lines, truncates long lines and defaults to 6 lines", () => {
    const long = "x".repeat(200);
    const lines = transcriptPeekLines([
      { role: "user", text: `a\n\n${long}` },
      ...Array.from({ length: 8 }, (_, i) => ({ role: "assistant", text: `reply ${i}` }))
    ]);
    expect(lines).toHaveLength(6);
    expect(lines.every((line) => line.length <= 76)).toBe(true);
    expect(lines[5]).toBe("omega › reply 7");
  });

  it("returns [] for an empty transcript and prefixes unknown roles honestly", () => {
    expect(transcriptPeekLines([])).toEqual([]);
    expect(transcriptPeekLines([{ role: "system", text: "note" }])).toEqual(["system › note"]);
  });
});

describe("createSessionSearchTool (governed agent tool)", () => {
  it("is governed truthfully: read-only, low risk, never needs approval", () => {
    const tool = createSessionSearchTool({ listRecords: () => RECORDS });
    expect(tool.name).toBe("session_search");
    expect(tool.annotations?.readOnly).toBe(true);
    expect(tool.annotations?.destructive).toBe(false);
    expect(tool.annotations?.risk).toBe("low");
    expect(tool.annotations?.approval?.mode).toBe("never");
  });

  it("returns hits with refs plus resume guidance", async () => {
    const tool = createSessionSearchTool({
      listRecords: () => RECORDS,
      getCurrentSessionId: () => "chat-parser-fix"
    });
    const out = await tool.execute({ query: "parser" }, {} as never) as Record<string, unknown>;
    expect(out.protocol).toBe(SESSION_SEARCH_PROTOCOL);
    expect(out.ok).toBe(true);
    expect(out.sessionsSearched).toBe(2);
    const hits = out.hits as readonly Record<string, unknown>[];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.sessionId).toBe("chat-parser-fix");
    expect(hits[0]!.current).toBe(true);
    expect(hits[0]!.refs).toBeDefined();
    expect((out.next as Record<string, unknown>).resume).toBe("/resume <sessionId>");
  });

  it("rejects an empty query without touching the store", async () => {
    let listed = 0;
    const tool = createSessionSearchTool({ listRecords: () => { listed += 1; return RECORDS; } });
    const out = await tool.execute({ query: "  " }, {} as never) as Record<string, unknown>;
    expect(out.ok).toBe(false);
    expect(out.reason).toBe("empty_query");
    expect(listed).toBe(0);
  });

  it("reports a failing store honestly instead of throwing", async () => {
    const tool = createSessionSearchTool({
      listRecords: () => { throw new Error("store locked"); }
    });
    const out = await tool.execute({ query: "parser" }, {} as never) as Record<string, unknown>;
    expect(out.ok).toBe(false);
    expect(out.reason).toBe("store_unavailable");
    expect(String(out.detail)).toContain("store locked");
  });

  it("clamps the limit and flags truncation", async () => {
    const many = Array.from({ length: 4 }, (_, i) =>
      record({
        recordId: `rec-l${i}`,
        sessionId: `chat-limit-${i}`,
        createdAt: `2026-07-0${i + 1}T10:00:00Z`,
        transcript: [{ role: "user", content: "needle" }]
      }));
    const tool = createSessionSearchTool({ listRecords: () => many });
    const out = await tool.execute({ query: "needle", limit: 1 }, {} as never) as Record<string, unknown>;
    expect((out.hits as unknown[]).length).toBe(1);
    expect(out.truncated).toBe(true);
    expect(out.sessionsMatched).toBe(4);
    const wide = await tool.execute({ query: "needle", limit: 999 }, {} as never) as Record<string, unknown>;
    expect((wide.hits as unknown[]).length).toBe(4);
  });
});
