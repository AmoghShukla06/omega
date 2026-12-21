import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { formatWorkflowCockpitSummaryForUser } from "./workflow-cockpit-summary.js";

// S5: the human /compact, /context, /history and /resume screens name no internal route or
// mode (the demo take showed "elastic|auto|direct|organism|society"), and /history rows show the text without raw
// markdown markers while the stored and model-facing rows keep their bytes.
const ROUTE_WORDS = ["elastic", "organism", "organisms", "society", "societies"];
const MODE_WORDS = ["direct", "auto"];
const wordPattern = (words: readonly string[]): RegExp => new RegExp(`(?<![\\w/-])(?:${words.join("|")})(?![\\w-])`, "iu");
const REPLY = "We met in **Porto** and used `cobalt` there, __twice__.";
const PLAIN_REPLY = "We met in Porto and used cobalt there, twice.";

const text = (message: Message): string => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");

class PortoProvider implements ModelProvider {
  readonly id = "fixture-porto";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly turnRequests: ModelRequest[] = [];
  private reply(request: ModelRequest): string {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    if (request.agent.id.startsWith("chat-") || request.agent.id.startsWith("harness-")) return "ok";
    this.turnRequests.push(request);
    return REPLY;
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

describe("human screens speak in user terms and /history shows plain text (S5)", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ref1135-plain-"));
    workspace = path.join(parent, "porto-ws");
    mkdirSync(workspace);
  });
  afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

  async function run(provider: PortoProvider, lines: readonly string[]): Promise<{ readonly all: string; readonly commands: string }> {
    const buffer: string[] = [];
    await chatCommand(["--no-tui", "--no-auto-compact", "--model", "fixture-porto", "--session", "porto-plain"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider, isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted([...lines, "/exit"])
    });
    const all = buffer.join("");
    // The slash-command screens follow the last turn's status line; --json lines are machine output.
    const afterTurns = all.slice(all.lastIndexOf("status: turn="));
    const commands = afterTurns.split("\n").slice(1).filter((line) => !line.startsWith("{")).join("\n");
    return { all, commands };
  }

  it("/context, /compact --dry-run and /resume name no internal route or mode", async () => {
    const { commands } = await run(new PortoProvider(), ["we went to Porto", "two", "three", "four", "/context", "/compact --dry-run", "/resume porto-plain"]);
    expect(commands).toMatch(/last turn\s*:?\s/);
    expect(commands).toContain("Restored ");
    expect(commands, commands).not.toMatch(wordPattern(ROUTE_WORDS));
    expect(commands).not.toContain("elastic|auto|direct");
    const routeLines = commands.split("\n").filter((line) => /last turn|workflow/i.test(line));
    expect(routeLines.length, commands).toBeGreaterThanOrEqual(3);
    for (const line of routeLines) expect(line, line).not.toMatch(wordPattern(MODE_WORDS));
  }, 60_000);

  it("--json receipts keep the raw route fields", async () => {
    const { all } = await run(new PortoProvider(), ["we went to Porto", "/history --json", "/resume porto-plain --json"]);
    const history = all.split("\n").find((line) => line.startsWith("{\"history\""));
    expect(history).toContain("\"control\":\"/route elastic|auto|direct|organism|society\"");
    const resume = all.split("\n").find((line) => line.startsWith("{\"resume\""));
    expect(resume).toContain("\"control\":\"/route elastic|auto|direct|organism|society\"");
  }, 60_000);

  it("/history shows a row with ** plain while --json, the model-facing rows and the stored transcript keep the bytes", async () => {
    const provider = new PortoProvider();
    const { all } = await run(provider, ["we went to **Porto**", "/history", "/history Porto", "/history --json", "next turn", "/export --json"]);
    const commands = all.split("\n").filter((line) => !line.startsWith("{")).join("\n");
    expect(commands).toContain(`assistant (turn 1): ${PLAIN_REPLY}`);
    expect(commands).toContain("user (turn 1): we went to Porto");
    const rows = commands.split("\n").filter((line) => /^\s+\d+\. (user|assistant) \(turn/.test(line));
    expect(rows.length, commands).toBeGreaterThanOrEqual(4);
    for (const row of rows) {
      expect(row).not.toContain("**");
      expect(row).not.toContain("__");
      expect(row).not.toContain("`");
    }
    const history = JSON.parse(all.split("\n").find((line) => line.startsWith("{\"history\""))!) as { history: { results: Array<{ role: string; excerpt: string; chars: number }> } };
    expect(history.history.results.map((row) => row.excerpt)).toEqual(["we went to **Porto**", REPLY]);
    expect(history.history.results[1]!.chars).toBe(REPLY.length);
    // Model-facing: the next turn's request carries the stored rows byte for byte.
    const sent = provider.turnRequests.at(-1)!.messages.map(text);
    expect(sent).toContain("we went to **Porto**");
    expect(sent).toContain(REPLY);
    expect(all).toContain(JSON.stringify(REPLY).slice(1, -1));
  }, 60_000);

  it("the last-turn line renders route lines in user terms", () => {
    const cockpit = (summary: string) => ({
      summary, inspect: "/route last --json", control: "/route elastic|auto|direct|organism|society"
    }) as Parameters<typeof formatWorkflowCockpitSummaryForUser>[0];
    for (const summary of ["route: direct (operator)", "route: elastic (classifier)", "route: auto (auto)", "route: society (continuation)", "route: organism (operator)"]) {
      const line = formatWorkflowCockpitSummaryForUser(cockpit(summary));
      expect(line, line).not.toMatch(wordPattern([...ROUTE_WORDS, ...MODE_WORDS]));
      expect(line).toContain("details=/route last --json");
    }
  });
});
