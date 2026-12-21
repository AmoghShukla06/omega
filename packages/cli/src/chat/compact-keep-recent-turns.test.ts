/**
 * (keep-recent): `/compact --keep-recent <n>` keeps the last n TURNS as written, as its plain receipt
 * and the docs say ("the last 2 turns stay as written"). The memory demo ran `/compact --keep-recent 2` on five turns and
 * got "3/3 message(s) in 1 turn(s)": the flag reached core's planner as a message count.
 *
 * Driven through the real line-mode loop (`chatCommand`) with scripted input and a synthetic provider. A turn here is a
 * user row and the reply after it, so five turns are ten messages.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";

const HEADER = "Older turns (reference material):";

const text = (message: Message): string => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");

class TurnsProvider implements ModelProvider {
  readonly id = "fixture-turns";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly summaryRequests: ModelRequest[] = [];
  readonly turnRequests: ModelRequest[] = [];
  private reply(request: ModelRequest): string {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    if (request.messages.some((m) => text(m).startsWith(HEADER))) {
      this.summaryRequests.push(request);
      return "The user wrote five garnet notes about a canal survey.";
    }
    this.turnRequests.push(request);
    return "noted";
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: this.reply(request), usage: { inputTokens: 900, outputTokens: 2 } };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const content = this.reply(request);
    yield { kind: "model.stream.delta", content };
    yield { kind: "model.stream.completed", response: { content, usage: { inputTokens: 900, outputTokens: 2 } } };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

/** Five user turns, the memory demo's shape, each long enough that a fold of three of them clears the summary floor. */
const TURNS = ["garnet one", "garnet two", "garnet three", "garnet four", "garnet five"]
  .map((turn) => `${turn} ${"synthetic notes about the canal lock survey ".repeat(30).trimEnd()}`);

interface CompactJson {
  readonly status: string;
  readonly request: { readonly dryRun: boolean; readonly keepRecent: number };
  readonly plan: {
    readonly totalMessages: number;
    readonly summarizeMessages: number;
    readonly keepMessages: number;
    readonly summarizeTurns?: number;
    readonly keepTurns?: number;
    readonly totalTurns?: number;
  };
  readonly folded?: { readonly messages: number; readonly fromTurn?: number; readonly toTurn?: number };
}

const compactJsonLines = (out: string): string[] => out.split("\n").filter((line) => line.startsWith("{\"compact\""));
const compactJson = (line: string): CompactJson => (JSON.parse(line) as { compact: CompactJson }).compact;
const splitOf = (receipt: CompactJson) => ({
  summarizeMessages: receipt.plan.summarizeMessages,
  keepMessages: receipt.plan.keepMessages,
  summarizeTurns: receipt.plan.summarizeTurns,
  keepTurns: receipt.plan.keepTurns,
  folded: receipt.folded
});

describe("/compact --keep-recent <n> keeps the last n turns", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ref1281-turns-"));
    workspace = path.join(parent, "garnet-ws");
    mkdirSync(workspace);
  });
  afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

  async function run(provider: TurnsProvider, lines: readonly string[]): Promise<string> {
    const buffer: string[] = [];
    await chatCommand(["--no-tui", "--no-auto-compact", "--model", "fixture-turns", "--session", "garnet-turns"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider, isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted([...lines, "/exit"])
    });
    return buffer.join("");
  }

  it("--keep-recent 2 on five turns folds three and keeps the last two as written", async () => {
    const provider = new TurnsProvider();
    const out = await run(provider, [...TURNS, "/compact --keep-recent 2", "garnet after"]);
    expect(provider.summaryRequests.length, out).toBe(1);
    expect(out).toContain("/compact: folded 3 earlier turns into a summary; the last 2 turns stay as written.");
    // The folded transcript holds turns one to three, and the next turn sees the summary row and turns four and five whole.
    const folded = provider.summaryRequests[0]!.messages.map(text).find((t) => t.startsWith(HEADER)) ?? "";
    expect(folded).toContain("Turns folded: 3");
    for (const turn of TURNS.slice(0, 3)) expect(folded, turn.slice(0, 14)).toContain(turn);
    for (const turn of TURNS.slice(3)) expect(folded, turn.slice(0, 14)).not.toContain(turn);
    const next = provider.turnRequests.at(-1)!.messages.map(text);
    expect(next.filter((t) => t.startsWith(COMPACT_SUMMARY_HEADER)).length, out).toBe(1);
    for (const turn of TURNS.slice(0, 3)) expect(next, turn.slice(0, 14)).not.toContain(turn);
    for (const turn of TURNS.slice(3)) expect(next.filter((t) => t === turn).length, turn.slice(0, 14)).toBe(1);
  }, 60_000);

  it("--json: request.keepRecent is the number of turns asked for, and the plan keeps that many turns", async () => {
    const out = await run(new TurnsProvider(), [...TURNS, "/compact --keep-recent 2 --json"]);
    const [line] = compactJsonLines(out);
    expect(line, out).toBeDefined();
    const receipt = compactJson(line!);
    expect(receipt.status).toBe("compacted");
    expect(receipt.request).toEqual({ dryRun: false, keepRecent: 2 });
    expect(receipt.plan).toEqual(expect.objectContaining({
      totalMessages: 10, summarizeMessages: 6, keepMessages: 4, summarizeTurns: 3, keepTurns: 2, totalTurns: 5
    }));
    expect(receipt.folded).toEqual({ messages: 6, fromTurn: 1, toTurn: 3 });
  }, 60_000);

  it("--dry-run reports the split the fold makes", async () => {
    const out = await run(new TurnsProvider(), [...TURNS, "/compact --dry-run --keep-recent 2", "/compact --dry-run --keep-recent 2 --json", "/compact --keep-recent 2 --json"]);
    expect(out).toContain("/compact preview: would fold 3 earlier turns into a summary and keep the last 2 turns as written.");
    const [planned, landed] = compactJsonLines(out).map(compactJson);
    expect(planned!.status).toBe("planned");
    expect(landed!.status).toBe("compacted");
    expect(splitOf(planned!)).toEqual(splitOf(landed!));
    expect(planned!.plan.keepTurns).toBe(2);
  }, 60_000);

  it("the preview suggests keeping one more turn only when that still folds a turn", async () => {
    const out = await run(new TurnsProvider(), [...TURNS, "/compact --dry-run --keep-recent 2", "/compact --dry-run --keep-recent 3 --json", "/compact --dry-run --keep-recent 4"]);
    expect(out).toContain("Next: /compact folds it · /compact --keep-recent 3 keeps more");
    const suggested = compactJson(compactJsonLines(out)[0]!);
    expect(suggested.plan).toEqual(expect.objectContaining({ keepTurns: 3, summarizeTurns: 2 }));
    expect(out).toContain("would fold 1 earlier turn into a summary and keep the last 4 turns as written.");
    expect(out).toMatch(/Next: \/compact folds it\n/);
    expect(out).not.toContain("--keep-recent 5 keeps more");
    expect(out).not.toContain("--keep-recent 6");
  }, 60_000);

  it("--keep-recent 0 keeps no turn", async () => {
    const out = await run(new TurnsProvider(), [...TURNS, "/compact --dry-run --keep-recent 0 --json"]);
    const receipt = compactJson(compactJsonLines(out)[0]!);
    expect(receipt.request.keepRecent).toBe(0);
    expect(receipt.plan).toEqual(expect.objectContaining({ summarizeMessages: 10, keepMessages: 0, summarizeTurns: 5, keepTurns: 0 }));
  }, 60_000);

  it("asking to keep as many turns as the conversation holds, or more, folds nothing", async () => {
    const provider = new TurnsProvider();
    const out = await run(provider, [...TURNS, "/compact --keep-recent 5", "/compact --dry-run --keep-recent 6 --json"]);
    expect(provider.summaryRequests.length, out).toBe(0);
    expect(out).toMatch(/Nothing to compact \w+ - 10 message\(s\)/);
    const receipt = compactJson(compactJsonLines(out)[0]!);
    expect(receipt.status).toBe("noop");
    expect(receipt.plan).toEqual(expect.objectContaining({ summarizeMessages: 0, keepMessages: 10, keepTurns: 5 }));
  }, 60_000);

  it("after a fold, --keep-recent 2 on the two turns it kept does not fold the summary row alone", async () => {
    const provider = new TurnsProvider();
    const out = await run(provider, [...TURNS, "/compact --keep-recent 2", "/compact --dry-run --keep-recent 2 --json"]);
    expect(provider.summaryRequests.length, out).toBe(1);
    const receipt = compactJson(compactJsonLines(out)[0]!);
    expect(receipt.status).toBe("noop");
    expect(receipt.plan).toEqual(expect.objectContaining({ totalMessages: 5, summarizeMessages: 0, keepMessages: 5 }));
  }, 60_000);

  it("bare /compact keeps the split and the receipt bytes it had at BASE (the last 4 messages)", async () => {
    const provider = new TurnsProvider();
    const out = await run(provider, [...TURNS, "/compact --dry-run", "/compact --dry-run --json", "/compact --json"]);
    expect(out).toContain("/compact preview: would fold 3 earlier turns into a summary and keep the last 2 turns as written.");
    const lines = compactJsonLines(out).map((line) => line.split(workspace).join("<ws>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>"));
    expect(lines.length, out).toBe(2);
    // The preview now suggests one more turn than it keeps; BASE printed the fixed `--keep-recent 6`. Map that entry back.
    const nextKeepMore = "\"/compact --keep-recent 3\",\"/context --json\"";
    expect(lines[0]).toContain(nextKeepMore);
    lines[0] = lines[0]!.replace(nextKeepMore, "\"/compact --keep-recent 6\",\"/context --json\"");
    const sha = (value: string): string => createHash("sha256").update(value).digest("hex");
    // Recorded at BASE e427f767 (tree e5a58ca6), time and workspace masked.
    expect({ dryRun: sha(lines[0]!), landed: sha(lines[1]!) }, lines.join("\n")).toEqual({
      dryRun: "438d7ff51432f15daa0f055ce17dcd93216252738234a2cb2a764e3e69f092a5",
      landed: "a539aa279cb91175a036d52167f6fb12f5749b22026edc96088eb5fa0939c86f"
    });
    expect(compactJson(lines[0]!).request).toEqual({ dryRun: true, keepRecent: 4 });
  }, 60_000);
});
