import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { ANTI_STALE_SUMMARY_FRAMING } from "./auto-compaction.js";

// S5: a span too short to shrink gets no summary call, and /compact counts turns.
// Brief: "before the summary model call, if the folded span's estimated tokens are below a floor where a
// summary cannot meaningfully shrink it ... keep the turns and print '/compact: kept the turns: N turns
// (~X tokens) are too short to summarize' with NO model call (manual and automatic)" and "/compact, its
// receipt line and the resume line count TURNS (a user turn plus its replies), not messages, in human
// output; --json keeps its fields (add a turns count if absent)". The lens note: a 5.6k-token summary call
// to save ~22 tokens, and "turns vs messages mixed (6 vs 12)".
const HEADER = "Older turns (reference material):";
const SUMMARY_ROW = "[Earlier conversation summary";
/** The floor the fix states: the summary request's own overhead, in estimated tokens. */
const FLOOR_TOKENS = 197;

const text = (message: Message): string => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");

class SummaryProvider implements ModelProvider {
  readonly id = "fixture-short";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly summaryRequests: ModelRequest[] = [];
  readonly turnRequests: ModelRequest[] = [];
  constructor(private readonly summary: string, private readonly pressureTurn?: string) {}
  private reply(request: ModelRequest): string {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    if (request.messages.some((m) => text(m).startsWith(HEADER))) {
      this.summaryRequests.push(request);
      return this.summary;
    }
    if (request.agent.id.startsWith("chat-") || request.agent.id.startsWith("harness-")) return "ok";
    this.turnRequests.push(request);
    return "ok";
  }
  private usage(request: ModelRequest): { inputTokens: number; outputTokens: number } {
    const last = request.messages.filter((m) => m.role === "user").at(-1);
    return { inputTokens: this.pressureTurn !== undefined && last !== undefined && text(last) === this.pressureTurn ? 60_000 : 16, outputTokens: 2 };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: this.reply(request), usage: this.usage(request) };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const content = this.reply(request);
    yield { kind: "model.stream.delta", content };
    yield { kind: "model.stream.completed", response: { content, usage: this.usage(request) } };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

const SHORT_TURNS = ["cobalt one", "cobalt two", "cobalt three", "cobalt four"];
const LONG_TURNS = SHORT_TURNS.map((turn) => `${turn} ${"synthetic detail about the harbour survey ".repeat(30)}`);
const SHORT_SUMMARY = "The user listed four cobalt notes about a harbour survey.";
const TOO_SHORT = /\/compact: kept the turns: (\d+) turns \(~(\d+) tokens\) are too short to summarize/;

interface CompactJson {
  readonly status: string;
  readonly reason?: string;
  readonly boundary?: unknown;
  readonly folded?: { readonly messages: number; readonly fromTurn?: number; readonly toTurn?: number };
  readonly result?: { readonly summaryChars: number; readonly transcriptMessages: number };
  readonly plan: Record<string, unknown>;
  readonly safety: { readonly modelSummaryCall: boolean; readonly writesTranscript: boolean };
  readonly [key: string]: unknown;
}

const compactJson = (out: string): CompactJson => {
  const line = out.split("\n").find((l) => l.startsWith("{\"compact\""));
  expect(line, out).toBeDefined();
  return (JSON.parse(line!) as { compact: CompactJson }).compact;
};

// brief: "interpret `--keep-recent <n>` as n TURNS". These cells fold 3 of 4 turns and keep the last one, the split
// `--keep-recent 2` made when it counted messages (2 rows: the last question and its reply); `--keep-recent 1` names that split in turns.
describe("/compact keeps a span too short to summarize, and counts turns (S5)", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ref1135-short-"));
    workspace = path.join(parent, "cobalt-ws");
    mkdirSync(workspace);
  });
  afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

  async function run(provider: SummaryProvider, lines: readonly string[], flags: readonly string[] = ["--no-auto-compact"]): Promise<string> {
    const buffer: string[] = [];
    await chatCommand(["--no-tui", ...flags, "--model", "fixture-short", "--session", "cobalt-short"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider, isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted([...lines, "/exit"])
    });
    return buffer.join("");
  }

  it("a 3-turn span keeps the turns with no summary call and prints one line", async () => {
    const provider = new SummaryProvider(SHORT_SUMMARY);
    const out = await run(provider, [...SHORT_TURNS, "/compact --keep-recent 1", "cobalt after"]);
    expect(provider.summaryRequests.length, out).toBe(0);
    const kept = TOO_SHORT.exec(out);
    expect(kept, out).not.toBeNull();
    expect(kept![1]).toBe("3");
    expect(Number(kept![2])).toBeGreaterThan(0);
    expect(Number(kept![2])).toBeLessThan(FLOOR_TOKENS);
    expect(out).not.toContain("Compacting");
    expect(out).not.toMatch(/compacted \d+ turns? into a summary/);
    expect(out).not.toContain("would not be shorter");
    // The next turn sees every original turn and no summary row.
    const next = provider.turnRequests.at(-1)!.messages.map(text);
    expect(next.some((t) => t.startsWith(SUMMARY_ROW)), out).toBe(false);
    for (const turn of SHORT_TURNS) expect(next.filter((t) => t === turn).length, turn).toBe(1);
  }, 60_000);

  it("--json on a span too short: a refusal with no model call, the same fields, and a turns count", async () => {
    const provider = new SummaryProvider(SHORT_SUMMARY);
    const out = await run(provider, [...SHORT_TURNS, "/compact --keep-recent 1 --json"]);
    expect(provider.summaryRequests.length, out).toBe(0);
    const receipt = compactJson(out);
    expect(Object.keys(receipt)).toEqual(expect.arrayContaining(["protocol", "generatedAt", "status", "reason", "request", "session", "runtime", "plan", "safety", "next"]));
    expect(receipt.status).toBe("refused");
    expect(receipt.reason).toBe("the turns to fold are too short to summarize");
    expect(receipt.boundary).toBeUndefined();
    expect(receipt.folded).toBeUndefined();
    expect(receipt.safety).toEqual(expect.objectContaining({ modelSummaryCall: false, writesTranscript: false }));
    expect(receipt.plan).toEqual(expect.objectContaining({
      totalMessages: 8, summarizeMessages: 6, keepMessages: 2, overBudget: true,
      summarizeTurns: 3, keepTurns: 1, totalTurns: 4
    }));
  }, 60_000);

  it("an automatic fold of a 3-turn span keeps the turns with no summary call", async () => {
    const provider = new SummaryProvider(SHORT_SUMMARY, "cobalt fold");
    const out = await run(provider, [...SHORT_TURNS, "cobalt fold", "cobalt after"], []);
    expect(out, out).toMatch(/auto-compact/i);
    expect(provider.summaryRequests.length, out).toBe(0);
    const kept = TOO_SHORT.exec(out);
    expect(kept, out).not.toBeNull();
    expect(kept![1]).toBe("3");
    const next = provider.turnRequests.at(-1)!.messages.map(text);
    expect(next.some((t) => t.startsWith(SUMMARY_ROW)), out).toBe(false);
    for (const turn of SHORT_TURNS) expect(next.filter((t) => t === turn).length, turn).toBe(1);
  }, 60_000);

  it("an automatic fold behind a tiny first turn keeps fewer recent turns instead of folding nothing", async () => {
    // Large recent turns after a short greeting: the default split (last 4 messages) leaves only the greeting to fold.
    const [bigA, bigB] = [LONG_TURNS[0]!.trimEnd(), `cobalt fold ${"synthetic detail about the harbour survey ".repeat(30)}`.trimEnd()];
    const provider = new SummaryProvider(SHORT_SUMMARY, bigB);
    const out = await run(provider, ["hi there", bigA, bigB, "cobalt after"], []);
    expect(out, out).toMatch(/auto-compact/i);
    expect(out).not.toContain("too short to summarize");
    expect(provider.summaryRequests.length, out).toBe(1);
    const folded = provider.summaryRequests[0]!.messages.map(text).find((t) => t.startsWith(HEADER)) ?? "";
    expect(folded).toContain("hi there");
    expect(folded).toContain(bigA);
    expect(folded).not.toContain(bigB);
    const next = provider.turnRequests.at(-1)!.messages.map(text);
    expect(next.some((t) => t.startsWith(SUMMARY_ROW)), out).toBe(true);
    expect(next.filter((t) => t === bigB).length).toBe(1);
  }, 60_000);

  it("a bare manual /compact, and its preview, use the same split as the automatic fold", async () => {
    const [bigA, bigB] = [LONG_TURNS[0]!.trimEnd(), LONG_TURNS[1]!.trimEnd()];
    const provider = new SummaryProvider(SHORT_SUMMARY);
    const out = await run(provider, ["hi there", bigA, bigB, "/compact --dry-run", "/compact", "cobalt after"]);
    expect(out).toContain("/compact preview: would fold 2 earlier turns into a summary and keep the last turn as written.");
    expect(out).not.toContain("too short to summarize");
    expect(provider.summaryRequests.length, out).toBe(1);
    const folded = provider.summaryRequests[0]!.messages.map(text).find((t) => t.startsWith(HEADER)) ?? "";
    expect(folded).toContain("hi there");
    expect(folded).toContain(bigA);
    expect(folded).not.toContain(bigB);
  }, 60_000);

  it("a long span compacts, and the human output counts turns", async () => {
    const provider = new SummaryProvider(SHORT_SUMMARY);
    const out = await run(provider, [...LONG_TURNS, "/compact --keep-recent 1", "cobalt after"]);
    expect(provider.summaryRequests.length, out).toBe(1);
    expect(out).not.toContain("too short to summarize");
    // brief: "what was folded (N earlier turns), what stays (last K turns), the size before and after in one
    // plain clause, and how to undo or see it (/history)".
    const folded = /\/compact: folded (\d+) earlier turns into a summary[^\n]*\n {2}The conversation went from about (\d+) to about (\d+) tokens\./.exec(out);
    expect(folded, out).not.toBeNull();
    expect(folded![1]).toBe("3");
    expect(Number(folded![2])).toBeGreaterThan(Number(folded![3]));
    expect(out).toMatch(/Compacting 3 earlier turns \(~\d+ tokens\)\.\.\./);
    expect(out).toContain("/compact: folded 3 earlier turns into a summary; the last turn stays as written.");
    // The /compact block names turns, not messages.
    const block = out.slice(out.indexOf("Compacting"), out.indexOf("/history shows", out.indexOf("Compacting")));
    expect(
      block
        .replace(ANTI_STALE_SUMMARY_FRAMING, "")
        .replace("(Transcript messages only; status bar ctx% also counts system prompt & tools.)", ""),
      block
    ).not.toMatch(/messages?\b|message\(s\)/);
    const next = provider.turnRequests.at(-1)!.messages.map(text);
    expect(next.some((t) => t.startsWith(SUMMARY_ROW)), out).toBe(true);
  }, 60_000);

  it("--json on a landed fold keeps its message fields and adds the turns count", async () => {
    const provider = new SummaryProvider(SHORT_SUMMARY);
    const out = await run(provider, [...LONG_TURNS, "/compact --keep-recent 1 --json"]);
    const receipt = compactJson(out);
    expect(receipt.status).toBe("compacted");
    expect(receipt.plan).toEqual(expect.objectContaining({
      totalMessages: 8, summarizeMessages: 6, keepMessages: 2,
      summarizeTurns: 3, keepTurns: 1, totalTurns: 4
    }));
    expect(receipt.folded).toEqual({ messages: 6, fromTurn: 1, toTurn: 3 });
    expect(receipt.result).toEqual(expect.objectContaining({ transcriptMessages: 3 }));
    expect(receipt.safety).toEqual(expect.objectContaining({ modelSummaryCall: true, writesTranscript: true }));
  }, 60_000);
});
