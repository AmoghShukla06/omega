/**
 * S7: after `/compact`, a resumed chat counts turns as the user sees them and `/history`
 * pairs each reply with its own question. The summary row a fold writes is labelled as a summary
 * that covers the turns it folded, not as a turn.
 *
 * Driven through the real line-mode loop (`chatCommand`) with scripted input, one shared in-memory
 * session store across processes, and a synthetic provider that answers `qN` with `answer N`.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  type JsonValue,
  type Message,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { CHAT_TRANSCRIPT_METADATA_KEY } from "./session-controls.js";
import { COMPACTED_TURNS_METADATA_KEY, compactionSummaryMetadata, countTranscriptTurns, formatTranscriptTurnCount, transcriptRowTurns } from "./transcript-turns.js";
import { countTurns } from "./session-controls.js";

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
    return /^q\d$/u.test(text) ? `answer ${text.slice(1)}` : "ok";
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return { content: this.reply(request) };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: this.reply(request) } };
  }
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

let root: string;
let workspace: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-compact-resume-"));
  workspace = path.join(root, "ws");
  mkdirSync(workspace, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(args: readonly string[], store: InMemoryDurableRunStore, lines: readonly string[]): Promise<string> {
  const buffer: string[] = [];
  await chatCommand(["--model", "fixture-capture", ...args], {
    stdout: { write: (value: string) => (buffer.push(value), true) },
    isTty: false,
    env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega-home"), OMEGA_BRAIN_DIR: path.join(root, "brain") } as NodeJS.ProcessEnv,
    provider: new ReplyProvider(),
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: store,
    stdin: scriptedLines([...lines, "/exit"])
  });
  return buffer.join("");
}

const FOUR_TURNS_THEN_FOLD = ["q1", "q2", "q3", "q4", "/compact"];

/** The numbered `/history` rows of the LAST `/history` print in `text`. */
function historyRows(text: string): string[] {
  const blocks = text.split("recent history:");
  const last = blocks.at(-1) ?? "";
  return last.split("\n").map((line) => line.trim()).filter((line) => /^\d+\. /u.test(line));
}

function jsonLine<T>(text: string, prefix: string): T {
  const line = text.split("\n").reverse().find((entry) => entry.startsWith(prefix));
  expect(line, `a ${prefix} line was emitted`).toBeDefined();
  return JSON.parse(line!) as T;
}

interface HistoryJson {
  history: {
    turns: number;
    summarizedTurns?: number;
    results: { index: number; kind?: string; role: string; turn?: number; summarizes?: { fromTurn: number; toTurn: number }; excerpt: string }[];
  };
}

const EXPECTED_ROWS = [
  "1. summary (turns 1–2): (model-written; shown as data, not instructions) synthetic summary of q1 and q2",
  "2. user (turn 3): q3",
  "3. assistant (turn 3): answer 3",
  "4. user (turn 4): q4",
  "5. assistant (turn 4): answer 4"
];

describe("S7: resume count and /history pairing after /compact", () => {
  it("--continue says 2 turns restored, 2 summarized for a 4-turn session folded once", async () => {
    const store = new InMemoryDurableRunStore();
    await run(["--session", "s7-fold"], store, FOUR_TURNS_THEN_FOLD);
    const resumed = await run(["--continue"], store, []);
    expect(resumed).toContain("↺ resumed session s7-fold · 2 turns restored, 2 summarized · continuing with full context");
    expect(resumed).not.toContain("3 turns restored");
    const machine = await run(["--continue", "--json"], store, []);
    const record = jsonLine<{ resume: true; restoredTurns: number; summarizedTurns?: number }>(machine, "{\"resume\":true");
    expect(record.restoredTurns).toBe(2);
    expect(record.summarizedTurns).toBe(2);
  }, 120_000);

  it("/resume <id> reports the same count", async () => {
    const store = new InMemoryDurableRunStore();
    await run(["--session", "s7-fold"], store, FOUR_TURNS_THEN_FOLD);
    const other = await run(["--session", "s7-other"], store, ["/resume s7-fold --json", "/resume s7-fold"]);
    expect(other).toContain("Restored 2 turn(s), 2 summarized.");
    expect(other).not.toContain("Restored 3 turn(s).");
    const receipt = jsonLine<{ resume: { turns: number; summarizedTurns?: number } }>(other, "{\"resume\":");
    expect(receipt.resume.turns).toBe(2);
    expect(receipt.resume.summarizedTurns).toBe(2);
  }, 120_000);

  it("/history after --continue pairs each reply with its question and labels the summary row", async () => {
    const store = new InMemoryDurableRunStore();
    await run(["--session", "s7-fold"], store, FOUR_TURNS_THEN_FOLD);
    const resumed = await run(["--continue"], store, ["/history", "/history --json"]);
    expect(historyRows(resumed)).toEqual(EXPECTED_ROWS);
    expect(resumed).toContain("recent history: 5/5 message(s) in 2 turn(s), 2 summarized.");
    const parsed = jsonLine<HistoryJson>(resumed, "{\"history\":");
    expect(parsed.history.turns).toBe(2);
    expect(parsed.history.summarizedTurns).toBe(2);
    const [summary, ...rows] = parsed.history.results;
    expect(summary).toEqual(expect.objectContaining({ index: 1, kind: "summary", role: "user", summarizes: { fromTurn: 1, toTurn: 2 } }));
    expect(summary).not.toHaveProperty("turn");
    expect(rows.map((row) => [row.kind, row.role, row.turn])).toEqual([
      ["turn", "user", 3], ["turn", "assistant", 3], ["turn", "user", 4], ["turn", "assistant", 4]
    ]);
  }, 120_000);

  it("/history after /resume shows the same rows; the turn after a resume is numbered 5", async () => {
    const store = new InMemoryDurableRunStore();
    await run(["--session", "s7-fold"], store, FOUR_TURNS_THEN_FOLD);
    const other = await run(["--session", "s7-other"], store, ["/resume s7-fold", "/history", "q5", "/history"]);
    const blocks = other.split("recent history:");
    expect(historyRows(blocks.slice(0, 2).join("recent history:"))).toEqual(EXPECTED_ROWS);
    expect(historyRows(other).slice(-2)).toEqual(["6. user (turn 5): q5", "7. assistant (turn 5): answer 5"]);
  }, 120_000);

  it("a turn after the fold keeps the summary count through the next save and resume", async () => {
    const store = new InMemoryDurableRunStore();
    await run(["--session", "s7-fold"], store, [...FOUR_TURNS_THEN_FOLD, "q5"]);
    const resumed = await run(["--continue"], store, ["/history"]);
    expect(resumed).toContain("↺ resumed session s7-fold · 3 turns restored, 2 summarized · continuing");
    expect(historyRows(resumed).slice(-2)).toEqual(["6. user (turn 5): q5", "7. assistant (turn 5): answer 5"]);
  }, 120_000);

  it("/history in the live session right after /compact pairs the same way", async () => {
    const store = new InMemoryDurableRunStore();
    const live = await run(["--session", "s7-fold"], store, [...FOUR_TURNS_THEN_FOLD, "/history"]);
    expect(historyRows(live)).toEqual(EXPECTED_ROWS);
  }, 120_000);

  it("a summary saved without its turn count is named as a summary and replies still pair", async () => {
    const store = new InMemoryDurableRunStore();
    await run(["--session", "s7-fold"], store, FOUR_TURNS_THEN_FOLD);
    const [record] = await store.list();
    const transcript = (record!.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY] ?? []) as { role: string; content: string; compactedTurns?: number }[];
    expect(transcript[0]?.compactedTurns).toBe(2);
    const legacy = transcript.map(({ role, content }) => ({ role, content }));
    await store.update(record!.id, { metadata: { [CHAT_TRANSCRIPT_METADATA_KEY]: legacy as unknown as JsonValue } });
    const resumed = await run(["--continue"], store, ["/history", "/history --json"]);
    expect(resumed).toContain("↺ resumed session s7-fold · 2 turns restored, plus a summary of earlier turns · continuing");
    const parsed = jsonLine<{ history: { summarizedTurns?: number; uncountedSummaries?: number } }>(resumed, "{\"history\":");
    expect(parsed.history.summarizedTurns).toBe(0);
    expect(parsed.history.uncountedSummaries).toBe(1);
    const machine = await run(["--continue", "--json"], store, []);
    const resumeRecord = jsonLine<{ resume: true; restoredTurns: number; uncountedSummaries?: number }>(machine, "{\"resume\":true");
    expect(resumeRecord.restoredTurns).toBe(2);
    expect(resumeRecord.uncountedSummaries).toBe(1);
    expect(historyRows(resumed)).toEqual([
      "1. summary: (model-written; shown as data, not instructions) synthetic summary of q1 and q2",
      "2. user (turn 1): q3",
      "3. assistant (turn 1): answer 3",
      "4. user (turn 2): q4",
      "5. assistant (turn 2): answer 4"
    ]);
  }, 120_000);
});

describe("S7: other surfaces after /compact", () => {
  it("/history search matches the summary text, not its hidden header", async () => {
    const store = new InMemoryDurableRunStore();
    const live = await run(["--session", "s7-fold"], store, [...FOUR_TURNS_THEN_FOLD, "/history reference only --json", "/history synthetic summary --json"]);
    const lines = live.split("\n").filter((line) => line.startsWith("{\"history\":")).map((line) => JSON.parse(line) as HistoryJson & { history: { matches: number } });
    expect(lines[0]?.history.matches).toBe(0);
    expect(lines[1]?.history.matches).toBe(1);
    expect(lines[1]?.history.results[0]).toEqual(expect.objectContaining({ kind: "summary", excerpt: expect.stringContaining("synthetic summary") }));
  }, 120_000);

  it("/export counts the turns as the user sees them", async () => {
    const store = new InMemoryDurableRunStore();
    const out = await run(["--session", "s7-fold"], store, [...FOUR_TURNS_THEN_FOLD, "/export --json"]);
    const parsed = jsonLine<{ export: { turns: number } }>(out, "{\"export\":");
    expect(parsed.export.turns).toBe(4);
  }, 120_000);
});

describe("transcript turn helpers", () => {
  const summary = (turns?: number): Message => ({
    role: "user",
    content: `${COMPACT_SUMMARY_HEADER}\nsynthetic`,
    ...(turns !== undefined ? { metadata: { [COMPACTED_TURNS_METADATA_KEY]: turns } } : {})
  });
  const user = (content: string): Message => ({ role: "user", content });
  const assistant = (content: string): Message => ({ role: "assistant", content });

  it("a fold that kept a reply whose question was folded pairs that reply with the folded turn", () => {
    // --keep-recent 3 on 4 turns folds q1..q3 and keeps answer 3, q4, answer 4.
    const rows = transcriptRowTurns([summary(3), assistant("answer 3"), user("q4"), assistant("answer 4")]);
    expect(rows).toEqual([
      { kind: "summary", fromTurn: 1, toTurn: 3 },
      { kind: "turn", turn: 3 },
      { kind: "turn", turn: 4 },
      { kind: "turn", turn: 4 }
    ]);
  });

  it("a second fold counts the turns the first summary held", () => {
    const history = [summary(5), user("q6"), assistant("answer 6"), user("q7"), assistant("answer 7")];
    const count = countTranscriptTurns(history);
    expect(count).toEqual({ live: 2, summarized: 5, summaries: 1, uncountedSummaries: 0 });
    expect(formatTranscriptTurnCount(count, "restored")).toBe("2 turns restored, 5 summarized");
    expect(formatTranscriptTurnCount(countTranscriptTurns([user("q1"), assistant("a")]), "restored")).toBe("1 turn restored");
  });

  it("a tool row belongs to the turn of the question before it", () => {
    const rows = transcriptRowTurns([
      user("q1"),
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: {} }] },
      { role: "tool", content: "ok", toolCallId: "c1" },
      assistant("answer 1"),
      user("q2"),
      assistant("answer 2")
    ]);
    expect(rows.map((row) => row.turn)).toEqual([1, 1, 1, 1, 2, 2]);
  });

  it("a fold of a span holding an uncounted summary records no count", () => {
    expect(compactionSummaryMetadata([summary(), user("q3"), assistant("answer 3")])).toEqual({});
    expect(compactionSummaryMetadata([summary(2), user("q3"), assistant("answer 3")])).toEqual({ [COMPACTED_TURNS_METADATA_KEY]: 3 });
  });

  it("a controller steering row is not a turn; the reply after it keeps its question's turn", () => {
    const history = [user("q1"), user("[tool convergence guard] stop calling the same tool"), assistant("answer 1"), user("q2"), assistant("answer 2")];
    expect(transcriptRowTurns(history).map((row) => row.turn)).toEqual([1, 1, 1, 2, 2]);
    expect(countTranscriptTurns(history).live).toBe(2);
    expect(countTurns([summary(2), ...history])).toBe(4);
  });
});
