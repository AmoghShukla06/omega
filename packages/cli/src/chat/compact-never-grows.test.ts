import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";

// S5: a manual /compact keeps the turns when the summary would make the transcript bigger.
// The demo take printed "~486 → ~503 transcript tokens": the fold grew the transcript. The summary request
// asks for a summary shorter than the folded turns, and a fold that would not shrink the transcript is kept out.
const HEADER = "Older turns (reference material):";
const SUMMARY_ROW = "[Earlier conversation summary";

const text = (message: Message): string => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");

class SummaryProvider implements ModelProvider {
  readonly id = "fixture-grow";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly summaryRequests: ModelRequest[] = [];
  readonly turnRequests: ModelRequest[] = [];
  constructor(private readonly summary: string) {}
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
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: this.reply(request), usage: { inputTokens: 16, outputTokens: 2 } };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const content = this.reply(request);
    yield { kind: "model.stream.delta", content };
    yield { kind: "model.stream.completed", response: { content, usage: { inputTokens: 16, outputTokens: 2 } } };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

const SHORT_TURNS = ["cobalt one", "cobalt two", "cobalt three", "cobalt four"];
// S5 brief: "the existing after-call 'would not be shorter' path stays for larger spans": these turns are
// padded past the floor (the summary request's own overhead), so the summary call is made and comes back longer.
const MID_TURNS = SHORT_TURNS.map((turn) => `${turn} ${"synthetic harbour note ".repeat(12).trimEnd()}`);
const LONG_TURNS = SHORT_TURNS.map((turn) => `${turn} ${"synthetic detail about the harbour survey ".repeat(30)}`);
const LONG_SUMMARY = "synthetic summary padding ".repeat(400);
const SHORT_SUMMARY = "The user listed four cobalt notes about a harbour survey.";

// brief: "interpret `--keep-recent <n>` as n TURNS". These cells fold 3 of 4 turns and keep the last one, the split
// `--keep-recent 2` made when it counted messages (2 rows: the last question and its reply); `--keep-recent 1` names that split in turns.
describe("/compact does not grow the transcript (S5)", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ref1135-grow-"));
    workspace = path.join(parent, "cobalt-ws");
    mkdirSync(workspace);
  });
  afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

  async function run(provider: SummaryProvider, lines: readonly string[]): Promise<string> {
    const buffer: string[] = [];
    await chatCommand(["--no-tui", "--no-auto-compact", "--model", "fixture-grow", "--session", "cobalt-grow"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider, isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted([...lines, "/exit"])
    });
    return buffer.join("");
  }

  it("a short conversation whose summary is longer keeps the turns and prints one line", async () => {
    const provider = new SummaryProvider(LONG_SUMMARY);
    const out = await run(provider, [...MID_TURNS, "/compact --keep-recent 1", "cobalt after", "/history --json"]);
    expect(provider.summaryRequests.length, out).toBe(1);
    const kept = /\/compact: kept the turns: a summary of (\d+) turns would not be shorter \(~(\d+) vs ~(\d+) tokens\)/.exec(out);
    expect(kept, out).not.toBeNull();
    expect(kept![1]).toBe("3");
    expect(Number(kept![2])).toBeGreaterThanOrEqual(Number(kept![3]));
    expect(out).not.toMatch(/compacted \d+ turns? into a summary/);
    expect(out).not.toContain("status      : compacted");
    // The next turn sees every original turn and no summary row.
    const next = provider.turnRequests.at(-1)!.messages.map(text);
    expect(next.some((t) => t.startsWith(SUMMARY_ROW)), out).toBe(false);
    for (const turn of MID_TURNS) expect(next.filter((t) => t === turn).length, turn).toBe(1);
    const history = JSON.parse(out.split("\n").find((line) => line.startsWith("{\"history\""))!) as { history: { messages: number; results: Array<{ kind: string }> } };
    expect(history.history.messages).toBe(10);
    expect(history.history.results.some((row) => row.kind === "summary")).toBe(false);
  }, 60_000);

  it("--json on a fold that would not shrink reports a refusal that wrote nothing", async () => {
    const provider = new SummaryProvider(LONG_SUMMARY);
    const out = await run(provider, [...MID_TURNS, "/compact --keep-recent 1 --json"]);
    const line = out.split("\n").find((l) => l.startsWith("{\"compact\""));
    expect(line, out).toBeDefined();
    const receipt = (JSON.parse(line!) as { compact: { status: string; reason?: string; boundary?: unknown; safety: { writesTranscript: boolean } } }).compact;
    expect(receipt.status).toBe("refused");
    expect(receipt.reason).toBe("the summary would not reduce the estimated transcript tokens");
    expect(receipt.boundary).toBeUndefined();
    expect(receipt.safety.writesTranscript).toBe(false);
  }, 60_000);

  it("a long conversation whose summary is shorter folds it and prints the shrink", async () => {
    const provider = new SummaryProvider(SHORT_SUMMARY);
    const out = await run(provider, [...LONG_TURNS, "/compact --keep-recent 1", "cobalt after"]);
    // brief: "the size before and after in one plain clause".
    const folded = /\/compact: folded (\d+) earlier turns into a summary[^\n]*\n {2}The conversation went from about (\d+) to about (\d+) tokens\./.exec(out);
    expect(folded, out).not.toBeNull();
    expect(folded![1]).toBe("3");
    expect(Number(folded![2])).toBeGreaterThan(Number(folded![3]));
    expect(out).not.toContain("kept the turns");
    const next = provider.turnRequests.at(-1)!.messages.map(text);
    expect(next.some((t) => t.startsWith(SUMMARY_ROW)), out).toBe(true);
  }, 60_000);

  it("the summary request asks for a summary shorter than the folded turns, with a token target", async () => {
    const provider = new SummaryProvider(SHORT_SUMMARY);
    const out = await run(provider, [...LONG_TURNS, "/compact --keep-recent 1"]);
    expect(provider.summaryRequests.length, out).toBe(1);
    const prompt = provider.summaryRequests[0]!.messages.map(text).join("\n");
    const target = /folded turns come to about (\d+) tokens; keep the summary under about (\d+) tokens/.exec(prompt);
    expect(target, prompt.slice(-800)).not.toBeNull();
    expect(Number(target![2])).toBeLessThan(Number(target![1]));
    expect(Number(target![2])).toBeGreaterThan(0);
  }, 60_000);
});
