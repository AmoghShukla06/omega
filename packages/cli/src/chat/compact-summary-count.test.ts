import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { COMPACTED_TURNS_METADATA_KEY } from "./transcript-turns.js";

// item 2 (compact-count). The memory-journey demo ran "/compact --keep-recent 2" and its summary said
// "the user shared 1 message(s)": the summarizer request packs every folded turn into ONE pinned user message, so a
// summarizer that counts request messages sees 1. The request names the number of turns it folds, counted the way
// transcript-turns.ts counts them (the same number the summary row records), so a summary can report it.
const HEADER = "Older turns (reference material):";
// Each turn is long enough that the one-line summary is shorter than the turns it folds (S5 keeps the turns otherwise).
const TURNS = ["cobalt one", "cobalt two", "cobalt three", "cobalt four"].map((turn) => `${turn} ${"synthetic cobalt survey note ".repeat(12)}`);

const text = (message: Message): string => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");

class CountProvider implements ModelProvider {
  readonly id = "fixture-count";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly summaryRequests: ModelRequest[] = [];
  readonly turnRequests: ModelRequest[] = [];
  private reply(request: ModelRequest): string {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    if (request.messages.some((m) => text(m).startsWith(HEADER))) {
      this.summaryRequests.push(request);
      return "Synthetic summary of the cobalt turns.";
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

describe("/compact summary request carries the folded turn count", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ref1135-count-"));
    workspace = path.join(parent, "cobalt-ws");
    mkdirSync(workspace);
  });
  afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

  it("/compact --keep-recent 2 names the folded turns, matching the summary row's recorded count", async () => {
    const provider = new CountProvider();
    const buffer: string[] = [];
    await chatCommand(["--no-tui", "--no-auto-compact", "--model", "fixture-count", "--session", "cobalt-count"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider, isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted([...TURNS, "/compact --keep-recent 2", "cobalt after", "/exit"])
    });
    const out = buffer.join("");
    expect(provider.summaryRequests.length, out).toBe(1);

    const transcript = provider.summaryRequests[0]!.messages.map(text).filter((t) => t.startsWith(HEADER));
    expect(transcript.length, out).toBe(1);
    // Turns folded: the user rows in the rendered span (each folded turn opens with one).
    const foldedUserRows = transcript[0]!.split("\n").filter((line) => line.startsWith("[user] cobalt")).length;
    expect(foldedUserRows).toBeGreaterThan(1);
    const named = /^Turns folded: (\d+)$/m.exec(transcript[0]!);
    expect(named?.[1], transcript[0]).toBe(String(foldedUserRows));

    // The summary row the fold wrote records the same count.
    const summaryRow = provider.turnRequests.at(-1)!.messages.find((m) => text(m).startsWith("[Earlier conversation summary"));
    expect(summaryRow, out).toBeDefined();
    expect(summaryRow!.metadata?.[COMPACTED_TURNS_METADATA_KEY]).toBe(foldedUserRows);
  }, 60_000);
});
