/**
 * the full-screen TUI's resume notice counts turns the way `--no-tui` and `/history` do
 * (transcript-turns.ts, S7). A 4-turn chat folded once by `/compact` and then resumed said
 * "5 messages restored." (the summary line plus two questions and two replies); the line-mode resume
 * says "2 turns restored, 2 summarized".
 *
 * Driven through the real controller (`createLiveTuiController`, no terminal): four turns and a
 * `/compact` in one controller, then a resume in a fresh controller on the same in-memory session
 * store, with a synthetic provider that answers `qN` with `answer N`.
 *
 * The restored summary is a summary row (`summary (turns 1–2)`, a muted system block holding the
 * decoded summary text; its raw text is the stored text), not a user turn: in the resume repaint, in the
 * picker reload (`loadSessionTranscript`) and in the transcript pager built from it.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import { COMPACT_SUMMARY_HEADER } from "../auto-compaction.js";
import { CHAT_TRANSCRIPT_METADATA_KEY } from "../session-controls.js";
import { createLiveTuiController } from "./live-controller.js";
import { formatTranscriptTurnCount, resumedTurnCount } from "../transcript-turns.js";
import { buildTranscriptEntries } from "./transcript-source.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

function lastUserText(request: ModelRequest): string {
  const last = request.messages.filter((m) => m.role === "user").at(-1);
  return typeof last?.content === "string" ? last.content : "";
}

class ReplyProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  private reply(request: ModelRequest): string {
    const text = lastUserText(request);
    if (text.startsWith("Summarize the conversation so far")) return "synthetic summary of q1 and q2";
    // q1 and q2 carry long answers so the fold of turns 1–2 shrinks the transcript (S5 keeps the turns otherwise).
    if (/^q[12]$/u.test(text)) return `answer ${text.slice(1)} ${"synthetic detail from the earlier turn ".repeat(12)}`;
    return /^q\d+$/u.test(text) ? `answer ${text.slice(1)}` : "ok";
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return { content: this.reply(request) };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: this.reply(request) } };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
  return { handlers, messages, status };
}

const settled = (status: readonly Partial<TuiStatus>[]): number => status.filter((frame) => frame.settledTurn === true).length;

let root: string;
let workspace: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-tui-resume-notice-"));
  workspace = path.join(root, "ws");
  mkdirSync(workspace, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function controllerFor(store: InMemoryDurableRunStore, sessionArgs: readonly string[]) {
  return createLiveTuiController({
    io: {
      provider: new ReplyProvider(),
      memory: new InMemoryMemoryStore(),
      sessionStore: store,
      workspace,
      env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega-home"), OMEGA_BRAIN_DIR: path.join(root, "brain") } as NodeJS.ProcessEnv
    },
    args: ["--model", "fixture-capture", "--brain-dir", path.join(root, "brain"), "--no-society-auto", ...sessionArgs],
    workspaceRoot: workspace
  });
}

/** `turns` turns (four by default) in a fresh TUI session, then `/compact` when `fold` is set; resolves once the store holds it. */
async function seedSession(store: InMemoryDurableRunStore, sessionId: string, fold: boolean, turns = 4): Promise<void> {
  const c = collector();
  const controller = controllerFor(store, ["--session", sessionId]);
  await controller.start(c.handlers);
  for (const [index, question] of Array.from({ length: turns }, (_, i) => `q${i + 1}`).entries()) {
    controller.submit(question);
    await vi.waitFor(() => expect(settled(c.status)).toBeGreaterThanOrEqual(index + 1), { timeout: 20_000 });
  }
  const transcriptText = async (): Promise<string> => JSON.stringify((await store.list()).map((record) => record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY] ?? []));
  await vi.waitFor(async () => expect(await transcriptText()).toContain(`answer ${turns}`), { timeout: 20_000 });
  if (fold) {
    controller.dispatchSlash!("/compact");
    await vi.waitFor(async () => expect(await transcriptText()).toContain(COMPACT_SUMMARY_HEADER), { timeout: 20_000 });
  }
  controller.stop();
  await controller.shutdown?.();
}

/**
 * The resume notice a fresh controller paints for `sessionId`. `omega chat --continue` resolves to
 * `--session <id>` before the TUI starts (chat-command.ts), so the controller is given the id.
 */
async function resumeNotice(store: InMemoryDurableRunStore, sessionId: string): Promise<{ notice: string; painted: string[] }> {
  const c = collector();
  const controller = controllerFor(store, ["--session", sessionId]);
  await controller.start(c.handlers);
  await vi.waitFor(() => expect(c.messages.some((m) => m.role === "system" && m.text.startsWith("↺ resumed"))).toBe(true), { timeout: 20_000 });
  const notice = c.messages.find((m) => m.role === "system" && m.text.startsWith("↺ resumed"))!.text;
  const painted = c.messages.map((m) => `${m.role}:${m.text}`);
  controller.stop();
  await controller.shutdown?.();
  return { notice, painted };
}

/** The stored summary row's content, read from the session record as persisted. */
async function storedSummaryText(store: InMemoryDurableRunStore): Promise<string> {
  const record = (await store.list()).find((item) => Array.isArray(item.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]));
  const transcript = (record!.metadata![CHAT_TRANSCRIPT_METADATA_KEY] ?? []) as { role: string; content: string }[];
  const summary = transcript.find((row) => row.content.trimStart().startsWith(COMPACT_SUMMARY_HEADER));
  expect(summary?.role).toBe("user");
  return summary!.content;
}

const isSummaryText = (text: string): boolean => text.includes(COMPACT_SUMMARY_HEADER);

describe("the restored /compact summary is a summary row, not a user turn", () => {
  it("the resume repaint shows summary (turns 1–2) with the decoded summary text", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "s1102-row", true);
    const stored = await storedSummaryText(store);
    const { painted } = await resumeNotice(store, "s1102-row");
    expect(painted.filter((row) => row.startsWith("user:") && isSummaryText(row))).toEqual([]);
    expect(painted).toContain("system:summary of earlier turns (turns 1–2)\n│ synthetic summary of q1 and q2");
    expect(painted.some((row) => row.includes(stored))).toBe(false);
  }, 120_000);

  it("the picker reload and the transcript pager label the summary row and count it as no user turn", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "s1102-pager", true);
    const stored = await storedSummaryText(store);
    const c = collector();
    const controller = controllerFor(store, ["--session", "s1102-pager"]);
    await controller.start(c.handlers);
    await vi.waitFor(() => expect(c.messages.some((m) => m.role === "system" && m.text.startsWith("↺ resumed"))).toBe(true), { timeout: 20_000 });
    const reloaded = await controller.loadSessionTranscript!("s1102-pager");
    controller.stop();
    await controller.shutdown?.();
    expect(reloaded.map((m) => `${m.role}:${m.text}`)).toEqual([
      "system:summary of earlier turns (turns 1–2)\n│ synthetic summary of q1 and q2",
      "user:q3", "assistant:answer 3", "user:q4", "assistant:answer 4"
    ]);
    // The picker resume notice counts these rows as turns: the summary row adds the two it folded.
    expect(reloaded[0]?.compactionSummary?.turns).toBe(2);
    expect(formatTranscriptTurnCount(resumedTurnCount(reloaded), "restored")).toBe("2 turns restored, 2 summarized");
    // The transcript pager over a cleared screen: every row comes from the record.
    const fromRecord = buildTranscriptEntries([], reloaded);
    expect(fromRecord.entries.map((entry) => [entry.role, entry.title, entry.rawText])).toEqual([
      ["system", "summary (turns 1–2)", stored],
      ["user", "user", "q3"], ["assistant", "assistant", "answer 3"], ["user", "user", "q4"], ["assistant", "assistant", "answer 4"]
    ]);
    // Over the resume repaint itself: the summary shows once, from the record.
    const overRepaint = buildTranscriptEntries(c.messages, reloaded);
    const summaryEntries = overRepaint.entries.filter((entry) => isSummaryText(entry.rawText));
    expect(summaryEntries.map((entry) => [entry.role, entry.title, entry.rawText, entry.source])).toEqual([
      ["system", "summary (turns 1–2)", stored, "record"]
    ]);
    expect(overRepaint.entries.filter((entry) => entry.role === "user").map((entry) => entry.rawText)).toEqual(["q3", "q4"]);
  }, 120_000);
});

describe("the TUI resume notice counts turns after /compact", () => {
  it("a 4-turn chat folded by /compact resumes with 2 turns restored, 2 summarized", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "s1102-fold", true);
    const { notice, painted } = await resumeNotice(store, "s1102-fold");
    expect(notice).toBe("↺ resumed s1102-fold — 2 turns restored, 2 summarized.");
    expect(notice).not.toContain("messages restored");
    // The repaint itself: the summary line, then the two turns the fold kept.
    expect(painted.filter((row) => row.startsWith("user:") || row.startsWith("assistant:"))).toEqual([
      "user:q3", "assistant:answer 3", "user:q4", "assistant:answer 4"
    ]);
  }, 120_000);

  it("/status in the resumed session counts the folded turns, not the summary row", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "s1102-status", true);
    const c = collector();
    const controller = controllerFor(store, ["--session", "s1102-status"]);
    await controller.start(c.handlers);
    await vi.waitFor(() => expect(c.messages.some((m) => m.role === "system" && m.text.startsWith("↺ resumed"))).toBe(true), { timeout: 20_000 });
    controller.dispatchSlash!("/status");
    await vi.waitFor(() => expect(c.messages.some((m) => m.text.includes("turns this session:"))).toBe(true), { timeout: 20_000 });
    const line = c.messages.map((m) => m.text).join("\n").split("\n").find((row) => row.includes("turns this session:"))!;
    expect(line.trim()).toMatch(/^turns this session: 4 · /u);
    controller.stop();
    await controller.shutdown?.();
  }, 120_000);

  it("a 4-turn chat with no fold resumes with 4 turns restored", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "s1102-plain", false);
    const { notice } = await resumeNotice(store, "s1102-plain");
    expect(notice).toBe("↺ resumed s1102-plain — 4 turns restored.");
  }, 120_000);

  it("a summary saved without its turn count (an older build) is named, not counted", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "s1102-legacy", true);
    const record = (await store.list()).find((item) => Array.isArray(item.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]));
    const transcript = (record!.metadata![CHAT_TRANSCRIPT_METADATA_KEY] ?? []) as { role: string; content: string; compactedTurns?: number }[];
    expect(transcript[0]?.compactedTurns).toBe(2);
    const legacy = transcript.map(({ role, content }) => ({ role, content }));
    await store.update(record!.id, { metadata: { [CHAT_TRANSCRIPT_METADATA_KEY]: legacy as unknown as JsonValue } });
    const { notice } = await resumeNotice(store, "s1102-legacy");
    expect(notice).toBe("↺ resumed s1102-legacy — 2 turns restored, plus a summary of earlier turns.");
  }, 120_000);

  it("a resume whose repaint is cut to its tail counts turns and names the painted rows", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "s1102-long", false, 11);
    const { notice } = await resumeNotice(store, "s1102-long");
    // S5 brief: "/compact, its receipt line and the resume line count TURNS ... not messages, in human output".
    expect(notice).toBe("↺ resumed s1102-long — 11 turns restored; showing the last 10 of 11 turns; /history has all of them.");
  }, 180_000);
});
