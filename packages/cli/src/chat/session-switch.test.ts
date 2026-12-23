import { describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, type AgentSpec, type Message } from "@omega/core";
import {
  bindLiveChatSession,
  chatContinueWord,
  currentLiveChatSessionId,
  currentLiveChatSessionRef,
  formatContinueResolutionFailure,
  formatContinueWordRefusal,
  liveChatSessionRef,
  parseChatContinueFlag,
  resolveContinueTarget,
  resolveContinueWordAsTitle,
  orderResumableSessions,
  resolveLiveChatSessionRecordId,
  switchLiveChatSession,
  type ContinueSessionRow
} from "./session-switch.js";
import {
  persistBackgroundArtifacts,
  persistBackgroundTaskRecords,
  persistTranscript,
  persistWorkflowReceipt,
  restoreBackgroundArtifacts,
  restoreBackgroundTaskRecords,
  restoreTranscript,
  restoreWorkflowReceipt,
  type ChatSessionBackgroundArtifact,
  type ChatSessionBackgroundTaskRecord
} from "./session-controls.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" }
};

describe("live chat session binding", () => {
  it("binds, reads, and switches the live session; the old record id becomes a redirect alias", () => {
    const store = {};
    bindLiveChatSession(store, { sessionId: "chat-a", recordId: "rec-a" });
    expect(liveChatSessionRef(store)).toEqual({ sessionId: "chat-a", recordId: "rec-a" });
    expect(resolveLiveChatSessionRecordId(store, "rec-a")).toBe("rec-a");

    const previous = switchLiveChatSession(store, { sessionId: "chat-b", recordId: "rec-b" });
    expect(previous).toEqual({ sessionId: "chat-a", recordId: "rec-a" });
    expect(liveChatSessionRef(store)).toEqual({ sessionId: "chat-b", recordId: "rec-b" });
    // A stale (pre-switch) id redirects to the live record; unrelated ids pass through untouched.
    expect(resolveLiveChatSessionRecordId(store, "rec-a")).toBe("rec-b");
    expect(resolveLiveChatSessionRecordId(store, "rec-other")).toBe("rec-other");
  });

  it("accumulates aliases across switches and un-aliases a record that becomes live again", () => {
    const store = {};
    bindLiveChatSession(store, { sessionId: "chat-a", recordId: "rec-a" });
    switchLiveChatSession(store, { sessionId: "chat-b", recordId: "rec-b" });
    switchLiveChatSession(store, { sessionId: "chat-c", recordId: "rec-c" });
    expect(resolveLiveChatSessionRecordId(store, "rec-a")).toBe("rec-c");
    expect(resolveLiveChatSessionRecordId(store, "rec-b")).toBe("rec-c");

    // Switching BACK to a previously-aliased record makes it live again (no self-redirect loop).
    switchLiveChatSession(store, { sessionId: "chat-a", recordId: "rec-a" });
    expect(liveChatSessionRef(store)).toEqual({ sessionId: "chat-a", recordId: "rec-a" });
    expect(resolveLiveChatSessionRecordId(store, "rec-a")).toBe("rec-a");
    expect(resolveLiveChatSessionRecordId(store, "rec-b")).toBe("rec-a");
    expect(resolveLiveChatSessionRecordId(store, "rec-c")).toBe("rec-a");
  });

  it("keeps stores independent, resets aliases on re-bind, and no-ops without a binding", () => {
    const storeA = {};
    const storeB = {};
    bindLiveChatSession(storeA, { sessionId: "chat-a", recordId: "rec-a" });
    switchLiveChatSession(storeA, { sessionId: "chat-b", recordId: "rec-b" });
    // storeB never bound: everything passes through.
    expect(resolveLiveChatSessionRecordId(storeB, "rec-a")).toBe("rec-a");
    // Re-binding storeA (a fresh session over the same store) drops the old aliases.
    bindLiveChatSession(storeA, { sessionId: "chat-fresh", recordId: "rec-fresh" });
    expect(resolveLiveChatSessionRecordId(storeA, "rec-a")).toBe("rec-a");
    // Switching an unbound store simply binds the target.
    const unbound = {};
    expect(switchLiveChatSession(unbound, { sessionId: "chat-x", recordId: "rec-x" })).toBeUndefined();
    expect(liveChatSessionRef(unbound)).toEqual({ sessionId: "chat-x", recordId: "rec-x" });
  });

  it("tracks the most recently bound live session id for the exit epilogue", () => {
    const store = {};
    bindLiveChatSession(store, { sessionId: "chat-epilogue", recordId: "rec-e" });
    expect(currentLiveChatSessionId()).toBe("chat-epilogue");
    switchLiveChatSession(store, { sessionId: "chat-switched", recordId: "rec-s" });
    expect(currentLiveChatSessionId()).toBe("chat-switched");
    // Finding 32 — the epilogue needs the record id too, to refuse the "session saved" claim for
    // an ephemeral (store-create-failed) record.
    expect(currentLiveChatSessionRef()).toEqual({ sessionId: "chat-switched", recordId: "rec-s" });
  });

  it("redirects session-controls persistence from a stale record id to the live record", async () => {
    const store = new InMemoryDurableRunStore();
    const original = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "chat-a", workspaceId: "project-a" },
      metadata: { chatSessionId: "chat-a", transcript: [], projectId: "project-a" }
    });
    const target = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "chat-b", workspaceId: "project-a" },
      metadata: { chatSessionId: "chat-b", transcript: [], projectId: "project-a" }
    });
    bindLiveChatSession(store, { sessionId: "chat-a", recordId: original.id });
    switchLiveChatSession(store, { sessionId: "chat-b", recordId: target.id });

    // A checkpoint still carrying the ORIGINAL record id lands on the LIVE (switched-to) record.
    const history: Message[] = [
      { role: "user", content: "turn after switch" },
      { role: "assistant", content: "saved under the resumed id" }
    ];
    await persistTranscript(store, original.id, history);

    const records = await store.list();
    const originalAfter = records.find((record) => record.id === original.id)!;
    const targetAfter = records.find((record) => record.id === target.id)!;
    expect(restoreTranscript(originalAfter)).toEqual([]);
    expect(restoreTranscript(targetAfter)).toEqual(history);
  });

  it("scopes session-state snapshots (background lanes/artifacts, workflow receipt) to the record they belong to — never the switch target (finding 5)", async () => {
    const store = new InMemoryDurableRunStore();
    const sessionB_tasks: ChatSessionBackgroundTaskRecord[] = [{
      id: "bg-b-1",
      target: "researcher",
      task: "session B's own lane",
      status: "done",
      startedAt: "2026-07-01T00:00:00.000Z",
      carriedTurns: 1
    }];
    const sessionA = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "chat-a", workspaceId: "project-a" },
      metadata: { chatSessionId: "chat-a", transcript: [], projectId: "project-a" }
    });
    const sessionB = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "chat-b", workspaceId: "project-a" },
      metadata: {
        chatSessionId: "chat-b",
        transcript: [],
        projectId: "project-a",
        backgroundTasks: sessionB_tasks as unknown as import("@omega/core").JsonValue
      }
    });
    // Session A runs `/bg …`, then `/resume chat-b` switches the live identity to B.
    bindLiveChatSession(store, { sessionId: "chat-a", recordId: sessionA.id });
    switchLiveChatSession(store, { sessionId: "chat-b", recordId: sessionB.id });

    // A's lane settles AFTER the switch and checkpoints under A's record id. The checkpoint must
    // land on A (the record the lanes were restored from) — not overwrite B's persisted lanes.
    const aTasks: ChatSessionBackgroundTaskRecord[] = [{
      id: "bg-a-1",
      target: "reviewer",
      task: "session A's lane, settled post-switch",
      status: "done",
      startedAt: "2026-07-04T00:00:00.000Z",
      carriedTurns: 2,
      completedAt: "2026-07-04T00:01:00.000Z",
      result: "done"
    }];
    const aArtifacts: ChatSessionBackgroundArtifact[] = [{
      id: "artifact-bg-a-1",
      taskId: "bg-a-1",
      agent: "reviewer",
      scope: "read-only",
      task: "session A's lane, settled post-switch",
      result: "done",
      createdAt: "2026-07-04T00:01:00.000Z",
      carriedTurns: 2
    }];
    const aReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "direct",
      source: "classifier",
      classifier: { route: "direct", reason: "simple", signalCount: 0, signals: [] },
      execution: { modelTurn: true, taskTree: { expected: false, toolCalled: false } }
    } as unknown as Parameters<typeof persistWorkflowReceipt>[2];
    await persistBackgroundTaskRecords(store, sessionA.id, aTasks);
    await persistBackgroundArtifacts(store, sessionA.id, aArtifacts);
    await persistWorkflowReceipt(store, sessionA.id, aReceipt);

    const records = await store.list();
    const aAfter = records.find((record) => record.id === sessionA.id)!;
    const bAfter = records.find((record) => record.id === sessionB.id)!;
    // A's record received its own completed lane + artifact + receipt (resuming A shows the result)…
    expect(restoreBackgroundTaskRecords(aAfter).map((task) => task.id)).toEqual(["bg-a-1"]);
    expect(restoreBackgroundArtifacts(aAfter).map((artifact) => artifact.id)).toEqual(["artifact-bg-a-1"]);
    expect(restoreWorkflowReceipt(aAfter)).toBeDefined();
    // …and B's own persisted lanes/receipt were NOT clobbered by session A's snapshot.
    expect(restoreBackgroundTaskRecords(bAfter).map((task) => task.id)).toEqual(["bg-b-1"]);
    expect(restoreBackgroundArtifacts(bAfter)).toEqual([]);
    expect(restoreWorkflowReceipt(bAfter)).toBeUndefined();
  });
});

describe("parseChatContinueFlag", () => {
  it("detects --continue with and without a title, and never eats a following flag", () => {
    expect(parseChatContinueFlag([])).toEqual({ requested: false });
    expect(parseChatContinueFlag(["--session", "x"])).toEqual({ requested: false });
    expect(parseChatContinueFlag(["--continue"])).toEqual({ requested: true });
    expect(parseChatContinueFlag(["--continue=parser fix"])).toEqual({ requested: true, title: "parser fix" });
    expect(parseChatContinueFlag(["--continue="])).toEqual({ requested: true });
    expect(parseChatContinueFlag(["--continue", "--json"])).toEqual({ requested: true });
  });

  it("reads the word after a bare --continue as the prompt, never as a title", () => {
    expect(parseChatContinueFlag(["--continue", "fix the failing test"])).toEqual({ requested: true });
    expect(parseChatContinueFlag(["--", "--continue=not a flag"])).toEqual({ requested: false });
  });
});

describe("resolveContinueTarget", () => {
  const rows: ContinueSessionRow[] = [
    { id: "chat-new", createdAt: "2026-07-03T00:00:00.000Z", turns: 2, title: "parser fix" },
    { id: "chat-mid", createdAt: "2026-07-02T00:00:00.000Z", turns: 1, title: "Parser fix round two" },
    { id: "chat-old", createdAt: "2026-07-01T00:00:00.000Z", turns: 4 }
  ];

  it("reads the word after a bare --continue as a title, whole or in part, when one session matches or a prompt is beside it", () => {
    expect(chatContinueWord(["--json", "--continue", "parser fix"])).toBe("parser fix");
    for (const args of [["--continue"], ["--continue", "--json"], ["--continue=parser fix"], ["--continue", "--", "parser fix"], ["--", "--continue", "x"], ["parser fix", "--continue"], ["--continue", "-p", "x"], ["--continue", " "]]) {
      expect(chatContinueWord(args), args.join(" ")).toBeUndefined();
    }
    expect(chatContinueWord(["--continue", "--continue", "parser fix"])).toBe("parser fix");
    expect(chatContinueWord(["--continue", "-5 fix"])).toBe("-5 fix");
    const titled = (id: string, title?: string): ContinueSessionRow => ({ id, createdAt: "2026-01-01T00:00:00.000Z", ...(title !== undefined ? { title } : {}) }) as ContinueSessionRow;
    const rows = [titled("s1", "Parser fix"), titled("s2", "docs"), titled("s3", "docs"), titled("s4")];
    expect(resolveContinueWordAsTitle(rows, "parser fix", { atTerminal: true })).toMatchObject({ kind: "title", sessionId: "s1", notice: expect.stringContaining("Reopening session s1") });
    expect(resolveContinueWordAsTitle(rows, "parser", { atTerminal: true })).toMatchObject({ kind: "title", sessionId: "s1", notice: expect.stringContaining('"parser" matches its title "Parser fix"') });
    expect(resolveContinueWordAsTitle(rows, "fix the failing test", { atTerminal: true })).toEqual({ kind: "prompt" });
    // Without a terminal nothing is a prompt: the message names the form that is.
    const script = resolveContinueWordAsTitle(rows, "fix the failing test", { atTerminal: false });
    if (script.kind !== "refused") throw new Error("unreachable");
    expect(formatContinueWordRefusal(script, false)).toContain("no saved session in this project has that title, and without a terminal a prompt needs `--` before it. No turn ran.");
    expect(formatContinueWordRefusal(script, false)).toContain('Send it as a prompt: omega chat --continue -- "fix the failing test"');
    expect(resolveContinueWordAsTitle(rows, "parser", { atTerminal: false })).toMatchObject({ kind: "title", sessionId: "s1" });
    expect(resolveContinueWordAsTitle(rows, "docs", { atTerminal: true })).toMatchObject({ kind: "refused", reason: "ambiguous_title" });
    // With a prompt beside it the word is always a title, so a prompt never reaches a session that was not named.
    expect(resolveContinueWordAsTitle(rows, "parser", { words: "parser and tests", atTerminal: true })).toMatchObject({ kind: "title", sessionId: "s1", notice: expect.stringContaining('To send all the words as a prompt: omega chat --continue -- "parser and tests"') });
    expect(resolveContinueWordAsTitle(rows, "docs", { words: "docs and tests", atTerminal: true })).toMatchObject({ kind: "refused", reason: "ambiguous_title" });
    const gone = resolveContinueWordAsTitle(rows, "zzz", { words: "zzz do it", atTerminal: true });
    if (gone.kind !== "refused") throw new Error("unreachable");
    expect(formatContinueWordRefusal(gone, false)).toContain('--continue "zzz" found nothing: no saved session in this project has that title. No turn ran.');
    expect(formatContinueWordRefusal(gone, false)).toContain('Send all the words as a prompt to the last-active session: omega chat --continue -- "zzz do it"');
    // The keys the 1.x releases print for this refusal are still there.
    expect(JSON.parse(formatContinueWordRefusal(gone, true))).toMatchObject({ continue: { ok: false, reason: "title_not_found", requested: "zzz", candidates: expect.arrayContaining([{ id: "s1", title: "Parser fix", createdAt: "2026-01-01T00:00:00.000Z" }]), next: { resume: "omega chat --session <id>", newest: "omega chat --continue" } } });
    const byId = resolveContinueWordAsTitle(rows, "s2", { atTerminal: true });
    if (byId.kind !== "refused") throw new Error("unreachable");
    expect(formatContinueWordRefusal(byId, false)).toContain("No turn ran.\n  Reopen the session: omega chat --session s2\n");
    expect(JSON.parse(formatContinueWordRefusal(byId, true))).toMatchObject({ continue: { reason: "title_not_found", requested: "s2", candidates: expect.any(Array), next: { resume: "omega chat --session <id>", title: "omega chat --session s2" } } });
    expect(formatContinueWordRefusal(resolveContinueWordAsTitle([], "zzz", { words: "zzz do it", atTerminal: true }) as typeof gone, false)).not.toContain("Reopen");
    const several = resolveContinueWordAsTitle([titled("s1", "Parser fix"), titled("s2", "parser\u001b[2J docs")], "parser", { atTerminal: true });
    if (several.kind !== "refused") throw new Error("unreachable");
    expect(formatContinueWordRefusal(several, false)).toContain('it matches the titles of 2 saved sessions. No turn ran.\n   \u00b7 s1  "Parser fix"\n   \u00b7 s2  "parser [2J docs"\n');
    expect(JSON.parse(formatContinueWordRefusal(several, true))).toMatchObject({ continue: { ok: false, reason: "ambiguous_title", candidates: [{ id: "s1", title: "Parser fix" }, { id: "s2" }] } });
    // An unreadable session matters only when no title matches.
    expect(resolveContinueWordAsTitle(rows, "parser", { unreadable: 1, atTerminal: true })).toMatchObject({ kind: "title", sessionId: "s1" });
    expect(resolveContinueWordAsTitle(rows, "add tests", { unreadable: 1, atTerminal: true })).toMatchObject({ kind: "refused", reason: "sessions_unreadable" });
    const unread = resolveContinueWordAsTitle(undefined, "parser fix", { atTerminal: true });
    expect(unread).toMatchObject({ kind: "refused", reason: "sessions_unreadable" });
    if (unread.kind !== "refused") throw new Error("unreachable");
    // The commands it prints can be pasted: nothing in the word is expanded.
    expect(resolveContinueWordAsTitle([titled("s1", "a $(b) `c`")], "a $(b) `c`", { atTerminal: true })).toMatchObject({ notice: expect.stringContaining('--continue -- "a \\$(b) \\`c\\`"') });
    expect(formatContinueWordRefusal(unread, false)).toContain('Send it as a prompt: omega chat --continue -- "parser fix"');
    expect(JSON.parse(formatContinueWordRefusal(unread, true))).toMatchObject({ continue: { ok: false, reason: "sessions_unreadable", requested: "parser fix" } });
  });

  it("bare --continue resolves the newest session; an empty project is 'none'", () => {
    expect(resolveContinueTarget(rows)).toEqual({ kind: "resolved", sessionId: "chat-new", title: "parser fix" });
    expect(resolveContinueTarget([])).toEqual({ kind: "none" });
  });

  it("an exact title match wins case-insensitively even when a substring would be ambiguous", () => {
    expect(resolveContinueTarget(rows, "Parser Fix")).toEqual({
      kind: "resolved",
      sessionId: "chat-new",
      title: "parser fix"
    });
  });

  it("a unique substring match resolves; several matches list candidates instead of guessing", () => {
    expect(resolveContinueTarget(rows, "round two")).toEqual({
      kind: "resolved",
      sessionId: "chat-mid",
      title: "Parser fix round two"
    });
    const ambiguous = resolveContinueTarget(rows, "parser");
    expect(ambiguous.kind).toBe("ambiguous");
    if (ambiguous.kind === "ambiguous") {
      expect(ambiguous.candidates.map((row) => row.id)).toEqual(["chat-new", "chat-mid"]);
    }
  });

  it("no match lists the titled sessions so the operator can pick", () => {
    const missing = resolveContinueTarget(rows, "billing");
    expect(missing.kind).toBe("no-match");
    if (missing.kind === "no-match") {
      expect(missing.requested).toBe("billing");
      expect(missing.candidates.map((row) => row.id)).toEqual(["chat-new", "chat-mid"]);
    }
  });
});

/**
 * TUI-B04 X04 (audit PAR-01, P0). The exit line recommends `omega chat --continue`, but a launch that
 * ended before any turn (open, Ctrl-C twice) still registers a session row, and the newest row by
 * creation time won: `--continue` reopened that empty session and printed "no saved turns for chat-…".
 */
describe("resolveContinueTarget skips empty launches and follows last activity (TUI-B04 X04)", () => {
  it("an empty launch after a real session never becomes the bare --continue target", () => {
    const afterEmptyLaunch: ContinueSessionRow[] = [
      { id: "chat-empty", createdAt: "2026-10-24T10:05:00.000Z", updatedAt: "2026-10-24T10:05:00.000Z", turns: 0 },
      { id: "chat-real", createdAt: "2026-10-24T10:00:00.000Z", updatedAt: "2026-10-24T10:01:00.000Z", turns: 1 }
    ];
    expect(resolveContinueTarget(afterEmptyLaunch)).toEqual({ kind: "resolved", sessionId: "chat-real" });
  });

  it("orders by last activity, not creation: an older session continued later wins", () => {
    const continuedLater: ContinueSessionRow[] = [
      { id: "chat-created-last", createdAt: "2026-10-24T09:00:00.000Z", updatedAt: "2026-10-24T09:10:00.000Z", turns: 2 },
      { id: "chat-active-last", createdAt: "2026-10-23T09:00:00.000Z", updatedAt: "2026-10-24T11:00:00.000Z", turns: 4 }
    ];
    expect(resolveContinueTarget(continuedLater)).toEqual({ kind: "resolved", sessionId: "chat-active-last" });
  });

  it("only empty launches is 'none' — nothing to continue", () => {
    expect(resolveContinueTarget([
      { id: "chat-empty-1", createdAt: "2026-10-24T10:00:00.000Z", turns: 0 },
      { id: "chat-empty-2", createdAt: "2026-10-24T10:05:00.000Z", turns: 0 }
    ])).toEqual({ kind: "none" });
  });

  // TUI-B04 verify MEDIUM-2: a launch given only a /title, newer than the real session, used to be the
  // bare target and reopened with "no saved turns for chat-… — starting fresh under that id".
  it("bare --continue skips a session that was only given a /title; the title still reopens it", () => {
    const named: ContinueSessionRow[] = [
      { id: "chat-empty", createdAt: "2026-10-24T10:06:00.000Z", turns: 0 },
      { id: "chat-named", createdAt: "2026-10-24T10:05:00.000Z", turns: 0, title: "parser fix" },
      { id: "chat-real", createdAt: "2026-10-24T10:00:00.000Z", turns: 3 }
    ];
    expect(resolveContinueTarget(named)).toEqual({ kind: "resolved", sessionId: "chat-real" });
    expect(resolveContinueTarget(named, "parser")).toEqual({ kind: "resolved", sessionId: "chat-named", title: "parser fix" });
  });

  it("the verify repro: titled-only, real, titled-only, then bare --continue opens the real session", () => {
    const store: ContinueSessionRow[] = [
      { id: "chat-titled-1", createdAt: "2026-10-24T10:00:00.000Z", updatedAt: "2026-10-24T10:00:10.000Z", turns: 0, title: "named only" },
      { id: "chat-real", createdAt: "2026-10-24T10:01:00.000Z", updatedAt: "2026-10-24T10:02:00.000Z", turns: 1 },
      { id: "chat-titled-2", createdAt: "2026-10-24T10:03:00.000Z", updatedAt: "2026-10-24T10:03:10.000Z", turns: 0, title: "second name" }
    ];
    expect(resolveContinueTarget(store)).toEqual({ kind: "resolved", sessionId: "chat-real" });
    expect(resolveContinueTarget(store, "second name")).toEqual({ kind: "resolved", sessionId: "chat-titled-2", title: "second name" });
  });

  it("only sessions without a saved turn, titled or not, is 'none'", () => {
    expect(resolveContinueTarget([
      { id: "chat-empty", createdAt: "2026-10-24T10:00:00.000Z", turns: 0 },
      { id: "chat-named", createdAt: "2026-10-24T10:05:00.000Z", turns: 0, title: "parser fix" }
    ])).toEqual({ kind: "none" });
  });

  it("several title matches are listed most recently active first", () => {
    const ambiguous = resolveContinueTarget([
      { id: "chat-a", createdAt: "2026-10-24T08:00:00.000Z", updatedAt: "2026-10-24T12:00:00.000Z", turns: 1, title: "parser fix" },
      { id: "chat-b", createdAt: "2026-10-24T09:00:00.000Z", updatedAt: "2026-10-24T09:30:00.000Z", turns: 1, title: "parser fix" }
    ], "parser fix");
    expect(ambiguous.kind).toBe("ambiguous");
    if (ambiguous.kind === "ambiguous") {
      expect(ambiguous.candidates.map((row) => row.id)).toEqual(["chat-a", "chat-b"]);
    }
  });
});

describe("orderResumableSessions — the one order the picker, /resume <n> and --continue share (TUI-B04 X31)", () => {
  it("drops empty launches, puts the most recently active first and the current session last", () => {
    const ordered = orderResumableSessions([
      { id: "chat-current", createdAt: "2026-10-24T10:09:00.000Z", updatedAt: "2026-10-24T10:20:00.000Z", turns: 3, current: true },
      { id: "chat-empty", createdAt: "2026-10-24T10:10:00.000Z", turns: 0 },
      { id: "chat-old-active", createdAt: "2026-10-20T10:00:00.000Z", updatedAt: "2026-10-24T10:15:00.000Z", turns: 5 },
      { id: "chat-recent", createdAt: "2026-10-24T10:08:00.000Z", updatedAt: "2026-10-24T10:08:30.000Z", turns: 1 }
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["chat-old-active", "chat-recent", "chat-current"]);
  });

  it("an empty current session is left out like any empty launch", () => {
    const ordered = orderResumableSessions([
      { id: "chat-47e", createdAt: "2026-10-24T10:10:00.000Z", turns: 0, current: true },
      { id: "chat-0ca", createdAt: "2026-10-24T10:09:00.000Z", turns: 1 }
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["chat-0ca"]);
  });

  it("keeps a titled session with no turn (the picker lists it; bare --continue does not take it)", () => {
    const ordered = orderResumableSessions([
      { id: "chat-empty", createdAt: "2026-10-24T10:10:00.000Z", turns: 0 },
      { id: "chat-named", createdAt: "2026-10-24T10:09:00.000Z", turns: 0, title: "parser fix" }
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["chat-named"]);
  });

  // TUI-B04 verify MEDIUM-3: the hosted lists carry no turn count, and the remote controllers used to
  // report 0, so every untitled hosted conversation was dropped from the picker as an empty launch.
  it("keeps a row whose list gave no turn count, titled or not", () => {
    const ordered = orderResumableSessions([
      { id: "conv-untitled", createdAt: "2026-10-24T10:00:00.000Z", turns: 0, turnsUnknown: true },
      { id: "conv-titled", createdAt: "2026-10-24T09:00:00.000Z", turns: 0, turnsUnknown: true, title: "Release notes" },
      { id: "chat-empty", createdAt: "2026-10-24T11:00:00.000Z", turns: 0 }
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["conv-untitled", "conv-titled"]);
  });

  it("a row without updatedAt falls back to createdAt; ties keep a total order", () => {
    const ordered = orderResumableSessions([
      { id: "chat-b", createdAt: "2026-10-24T10:00:00.000Z", turns: 1 },
      { id: "chat-a", createdAt: "2026-10-24T10:00:00.000Z", turns: 1 },
      { id: "chat-c", createdAt: "2026-10-24T09:00:00.000Z", updatedAt: "2026-10-24T11:00:00.000Z", turns: 1 }
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["chat-c", "chat-a", "chat-b"]);
  });
});

describe("formatContinueResolutionFailure", () => {
  it("emits one structured JSON record with candidates and next actions", () => {
    const text = formatContinueResolutionFailure(
      {
        kind: "ambiguous",
        requested: "parser",
        candidates: [
          { id: "chat-new", createdAt: "2026-07-03T00:00:00.000Z", turns: 2, title: "parser fix" },
          { id: "chat-mid", createdAt: "2026-07-02T00:00:00.000Z", turns: 1, title: "Parser fix round two" }
        ]
      },
      true
    );
    const parsed = JSON.parse(text) as { continue: Record<string, unknown> };
    expect(parsed.continue).toMatchObject({
      ok: false,
      reason: "ambiguous_title",
      requested: "parser",
      candidates: [
        { id: "chat-new", title: "parser fix" },
        { id: "chat-mid", title: "Parser fix round two" }
      ],
      next: { resume: "omega chat --session <id>", newest: "omega chat --continue" }
    });
  });

  it("renders honest human copy for ambiguous and not-found titles", () => {
    const ambiguous = formatContinueResolutionFailure(
      {
        kind: "ambiguous",
        requested: "parser",
        candidates: [{ id: "chat-new", createdAt: "2026-07-03T00:00:00.000Z", turns: 2, title: "parser fix" }]
      },
      false
    );
    expect(ambiguous).toContain('--continue="parser" matches 1 session:');
    expect(ambiguous).toContain('chat-new  "parser fix"  2026-07-03');
    expect(ambiguous).toContain("pick one: omega chat --session <id> · most recently active: omega chat --continue");
    expect(ambiguous).not.toContain("newest");

    const missing = formatContinueResolutionFailure(
      { kind: "no-match", requested: "billing", candidates: [] },
      false
    );
    expect(missing).toContain('no saved session titled "billing" in this project.');
    expect(missing).toContain("(no titled sessions yet — /title names one in-session)");
  });
});
