import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveProjectId } from "./agent-runtime.js";
import { findChatSessionRecord, openChatSessionStore, persistTranscript, restoreTranscript } from "./session-controls.js";
import {
  SESSION_IMPORTED_FROM_METADATA_KEY,
  formatSessionImportResult,
  importForeignSessions,
  importedSessionId,
  parseAntigravitySessionLog,
  parseClaudeCodeSessionLog,
  parseCodexSessionLog,
  scanForeignSessions
} from "./session-import.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-session-import-"));
  roots.push(root);
  return root;
}

const lines = (...records: readonly unknown[]): string => `${records.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`;

function claudeCodeLog(workspace: string): string {
  return lines(
    { type: "summary", summary: "Fix the retry budget", leafUuid: "l1" },
    { type: "user", sessionId: "cc-1111", cwd: workspace, timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "Why does the retry budget reset?" } },
    { type: "assistant", sessionId: "cc-1111", cwd: workspace, message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "It resets on every reconnect." }, { type: "tool_use", id: "t1", name: "Read", input: {} }] } },
    { type: "user", sessionId: "cc-1111", cwd: workspace, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] } },
    { type: "user", sessionId: "cc-1111", cwd: workspace, isMeta: true, message: { role: "user", content: "meta caveat" } },
    { type: "user", sessionId: "cc-1111", cwd: workspace, message: { role: "user", content: "<command-name>/clear</command-name>" } },
    "{not json",
    { type: "file-history-snapshot", snapshot: {} },
    { type: "user", sessionId: "cc-1111", cwd: workspace, message: { role: "user", content: [{ type: "text", text: "Keep it across reconnects." }] } },
    { type: "assistant", sessionId: "cc-1111", cwd: workspace, message: { role: "assistant", content: [{ type: "text", text: "Done: the budget now survives a reconnect." }] } }
  );
}

function codexLog(workspace: string): string {
  return lines(
    { timestamp: "2026-12-02T09:00:00.000Z", type: "session_meta", payload: { id: "cx-2222", timestamp: "2026-12-02T09:00:00.000Z", cwd: workspace, originator: "cli" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/x</cwd>\n</environment_context>" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "List the flaky tests." }] } },
    { type: "response_item", payload: { type: "reasoning", summary: [] } },
    { type: "response_item", payload: { type: "function_call", name: "shell", arguments: "{}" } },
    { type: "event_msg", payload: { type: "token_count" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Two are flaky: a.test.ts and b.test.ts." }] } },
    { type: "turn_context", payload: {} },
    { type: "something_new", payload: {} }
  );
}

function legacyCodexLog(): string {
  return lines(
    { id: "cx-legacy", timestamp: "2026-11-20T08:00:00.000Z", instructions: null },
    { record_type: "state" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Rename the helper." }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Renamed it to retryBudget." }] }
  );
}

function plantHistories(home: string, workspace: string, other: string): void {
  const ccDir = path.join(home, ".claude", "projects", workspace.replace(/[/.]/g, "-"));
  mkdirSync(ccDir, { recursive: true });
  writeFileSync(path.join(ccDir, "cc-1111.jsonl"), claudeCodeLog(workspace));
  writeFileSync(path.join(ccDir, "broken.jsonl"), "{nope\n{\"type\":\"summary\",\"summary\":\"only a summary\"}\n");
  const otherDir = path.join(home, ".claude", "projects", other.replace(/[/.]/g, "-"));
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(path.join(otherDir, "cc-3333.jsonl"), lines(
    { type: "user", sessionId: "cc-3333", cwd: other, message: { role: "user", content: "Another project" } }
  ));
  const cxDir = path.join(home, ".codex", "sessions", "2026", "12", "02");
  mkdirSync(cxDir, { recursive: true });
  // The two rollouts sort oldest first, as the real file names (which start with their date) do.
  writeFileSync(path.join(cxDir, "rollout-b-cx-2222.jsonl"), codexLog(workspace));
  writeFileSync(path.join(cxDir, "rollout-a-cx-legacy.jsonl"), legacyCodexLog());
}

describe("session import parsers", () => {
  it("keeps only the typed conversation from the first source and counts what it skipped", () => {
    const parsed = parseClaudeCodeSessionLog(claudeCodeLog("/work/app"), "/h/cc-1111.jsonl");
    expect(parsed.session).toMatchObject({ source: "claude-code", foreignId: "cc-1111", cwd: "/work/app", title: "Fix the retry budget" });
    expect(parsed.session?.messages).toEqual([
      { role: "user", content: "Why does the retry budget reset?" },
      { role: "assistant", content: "It resets on every reconnect." },
      { role: "user", content: "Keep it across reconnects." },
      { role: "assistant", content: "Done: the budget now survives a reconnect." }
    ]);
    // tool result, meta, command wrapper, broken line, unknown record type
    expect(parsed.session?.skippedRecords).toBe(5);
  });

  it("reads current and older rollouts of the second source and drops injected preambles", () => {
    const current = parseCodexSessionLog(codexLog("/work/app"), "/h/rollout-a.jsonl");
    expect(current.session).toMatchObject({ source: "codex", foreignId: "cx-2222", cwd: "/work/app", startedAt: "2026-12-02T09:00:00.000Z" });
    expect(current.session?.messages).toEqual([
      { role: "user", content: "List the flaky tests." },
      { role: "assistant", content: "Two are flaky: a.test.ts and b.test.ts." }
    ]);
    expect(current.session?.skippedRecords).toBe(6);
    const legacy = parseCodexSessionLog(legacyCodexLog(), "/h/rollout-b.jsonl");
    expect(legacy.session).toMatchObject({ foreignId: "cx-legacy", title: "Rename the helper." });
    expect(legacy.session?.messages).toHaveLength(2);
  });

  it("parses readable Antigravity transcript turns and removes wrapper metadata", () => {
    const parsed = parseAntigravitySessionLog(lines(
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-03T10:00:00Z", content: "<USER_REQUEST>Fix the parser</USER_REQUEST><ADDITIONAL_METADATA>ignore</ADDITIONAL_METADATA>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "I will inspect the parser." },
      { step_index: 2, source: "MODEL", type: "GENERIC", content: "tool output" },
      { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", content: "old context" }
    ), "/home/.gemini/antigravity-cli/brain/agy-123/.system_generated/logs/transcript_full.jsonl");
    expect(parsed.session).toMatchObject({ source: "antigravity", foreignId: "agy-123", title: "Fix the parser" });
    expect(parsed.session?.messages).toEqual([
      { role: "user", content: "Fix the parser" },
      { role: "assistant", content: "I will inspect the parser." }
    ]);
    expect(parsed.session?.skippedRecords).toBe(2);
  });

  it("refuses a log with no user turn", () => {
    expect(parseClaudeCodeSessionLog("{bad\n", "/h/x.jsonl")).toEqual({ reason: "no conversation turns" });
    expect(parseCodexSessionLog(lines({ type: "session_meta", payload: { id: "m" } }), "/h/y.jsonl")).toEqual({ reason: "no conversation turns" });
  });
});

describe("importForeignSessions", () => {
  it("lands a sample history as sessions omega chat resumes in this folder, and a re-run is idempotent", async () => {
    const root = tempRoot();
    const home = path.join(root, "home");
    const workspace = path.join(root, "app");
    const other = path.join(root, "other");
    mkdirSync(workspace, { recursive: true });
    plantHistories(home, workspace, other);
    const projectId = resolveProjectId([], workspace);

    const ccScan = scanForeignSessions("claude-code", { home });
    expect(ccScan.sessions.map((s) => s.foreignId).sort()).toEqual(["cc-1111", "cc-3333"]);
    expect(ccScan.skippedFiles).toEqual([{ file: expect.stringContaining("broken.jsonl"), reason: "no conversation turns" }]);

    const store = openChatSessionStore([], workspace);
    const cc = await importForeignSessions({ source: "claude-code", scan: ccScan, store, projectId, workspaceRoot: workspace });
    expect(cc.matched).toBe(1);
    expect(cc.otherFolders).toBe(1);
    expect(cc.landed).toEqual([expect.objectContaining({ foreignId: "cc-1111", outcome: "imported", turns: 2 })]);
    expect(formatSessionImportResult(cc, "Claude Code")).toContain("1 session from other folders left out (--all imports them too).");

    const cx = await importForeignSessions({ source: "codex", scan: scanForeignSessions("codex", { home }), store, projectId, workspaceRoot: workspace, all: true });
    expect(cx.landed.map((row) => [row.foreignId, row.outcome])).toEqual([["cx-legacy", "imported"], ["cx-2222", "imported"]]);

    // Read back through the same path `omega chat --session <id>` uses.
    const reopened = openChatSessionStore([], workspace);
    const records = await reopened.list();
    const record = findChatSessionRecord(records, importedSessionId("claude-code", "cc-1111"), projectId);
    expect(record).toBeDefined();
    expect(restoreTranscript(record!).map((m) => m.content)).toEqual([
      "Why does the retry budget reset?",
      "It resets on every reconnect.",
      "Keep it across reconnects.",
      "Done: the budget now survives a reconnect."
    ]);
    expect(record!.metadata?.[SESSION_IMPORTED_FROM_METADATA_KEY]).toMatchObject({ tool: "claude-code", foreignId: "cc-1111", messages: 4 });
    expect(findChatSessionRecord(records, importedSessionId("codex", "cx-2222"), projectId)).toBeDefined();

    const again = await importForeignSessions({ source: "claude-code", scan: scanForeignSessions("claude-code", { home }), store: reopened, projectId, workspaceRoot: workspace });
    expect(again.landed.map((row) => row.outcome)).toEqual(["already-imported"]);
    expect((await reopened.list()).filter((r) => r.metadata?.chatSessionId === importedSessionId("claude-code", "cc-1111"))).toHaveLength(1);
  });

  it("never overwrites turns the user added in Omega after importing", async () => {
    const root = tempRoot();
    const home = path.join(root, "home");
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    plantHistories(home, workspace, path.join(root, "other"));
    const projectId = resolveProjectId([], workspace);
    const store = openChatSessionStore([], workspace);
    await importForeignSessions({ source: "claude-code", scan: scanForeignSessions("claude-code", { home }), store, projectId, workspaceRoot: workspace });
    const record = findChatSessionRecord(await store.list(), importedSessionId("claude-code", "cc-1111"), projectId)!;
    const continued = [...restoreTranscript(record), { role: "user" as const, content: "one more question" }, { role: "assistant" as const, content: "answered in Omega" }];
    await persistTranscript(store, record.id, continued);
    const rerun = await importForeignSessions({ source: "claude-code", scan: scanForeignSessions("claude-code", { home }), store, projectId, workspaceRoot: workspace });
    expect(rerun.landed.map((row) => row.outcome)).toEqual(["kept-continued"]);
    const after = findChatSessionRecord(await store.list(), importedSessionId("claude-code", "cc-1111"), projectId)!;
    expect(restoreTranscript(after).at(-1)?.content).toBe("answered in Omega");
  });

  it("a dry run writes nothing, and a missing history says so", async () => {
    const root = tempRoot();
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const home = path.join(root, "home");
    plantHistories(home, workspace, path.join(root, "other"));
    const store = openChatSessionStore([], workspace);
    const dry = await importForeignSessions({ source: "codex", scan: scanForeignSessions("codex", { home }), store, projectId: "app", workspaceRoot: workspace, all: true, dryRun: true });
    expect(dry.landed.map((row) => row.outcome)).toEqual(["imported", "imported"]);
    expect(await store.list()).toEqual([]);
    const missing = scanForeignSessions("codex", { home: path.join(root, "nobody") });
    expect(missing.found).toBe(false);
    const result = await importForeignSessions({ source: "codex", scan: missing, store, projectId: "app", workspaceRoot: workspace });
    expect(formatSessionImportResult(result, "Codex")).toMatch(/^No Codex sessions found: .* does not exist\. Nothing was imported\.\n$/);
  });
});
