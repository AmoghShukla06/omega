import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The deferred browser family registers only when a Chromium executable is found on the host, so the chat's tool
// inventory differs from host to host. `chromium` forces the probe's answer for the tool-set cell below; unset, the
// host answers, as at BASE.
const browserProbe = vi.hoisted(() => ({ chromium: undefined as boolean | undefined }));
vi.mock("@omega/browser-tools-provider", async (importOriginal) => {
  const real = await importOriginal<typeof import("@omega/browser-tools-provider")>();
  return { ...real, chromiumExecutableAvailable: () => browserProbe.chromium ?? real.chromiumExecutableAvailable() };
});
import { InMemoryDurableRunStore, InMemoryMemoryStore, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { ANTI_STALE_SUMMARY_FRAMING } from "./auto-compaction.js";

// the human /compact, /compact --dry-run, automatic fold, /context and resume output speak
// in user terms. Brief: "rewrite each in user terms or drop it: what was folded (N earlier turns), what stays
// (last K turns), the size before and after in one plain clause, and how to undo or see it (/history). No
// internal names: workflow routes/modes (task-tree, elastic, auto, direct, organism, society), event names
// (context.compacted), field names (summaryUsage, input=), percentages of a window unless labelled in words.
// --json output byte-identical." Lens note: "compaction output is jargon-heavy".
const HEADER = "Older turns (reference material):";
const INTERNAL_TERMS = [
  "task-tree", "context.compacted", "summaryUsage", "summary use", "input=", "output=", "reasoning=",
  "summarize=", "keep=", "total=", "status      :", "boundary", "safety", "keep recent", "estimate    :",
  "transcript tokens", "model summary call", "→"
];
const ROUTE_AND_MODE_WORDS = /(?<![\w/-])(?:elastic|organisms?|society|societies|direct|auto)(?![\w-])/iu;

const text = (message: Message): string => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");

class FoldProvider implements ModelProvider {
  readonly id = "fixture-plain";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly summaryRequests: ModelRequest[] = [];
  constructor(private readonly summary: string, private readonly pressureTurn?: string) {}
  private reply(request: ModelRequest): string {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    if (request.messages.some((m) => text(m).startsWith(HEADER))) {
      this.summaryRequests.push(request);
      return this.summary;
    }
    return "ok";
  }
  private usage(request: ModelRequest): { inputTokens: number; outputTokens: number } {
    const last = request.messages.filter((m) => m.role === "user").at(-1);
    return { inputTokens: this.pressureTurn !== undefined && last !== undefined && text(last) === this.pressureTurn ? 60_000 : 5694, outputTokens: 2 };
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

const TURNS = ["onyx one", "onyx two", "onyx three", "onyx four"].map((turn) => `${turn} ${"synthetic notes about the lighthouse ledger ".repeat(30)}`);
const SUMMARY = "The user wrote four onyx notes about a lighthouse ledger.";

/** The screens printed after the last turn's status line, without the machine (--json) lines. */
function afterLastTurn(all: string): string {
  return all.slice(all.lastIndexOf("status: turn=")).split("\n").slice(1).filter((line) => !line.startsWith("{")).join("\n");
}

function expectPlain(block: string): void {
  for (const term of INTERNAL_TERMS) expect(block, `${term}\n${block}`).not.toContain(term);
  expect(block, block).not.toMatch(ROUTE_AND_MODE_WORDS);
}

describe("/compact, /context and resume speak in plain words", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ref1135-words-"));
    workspace = path.join(parent, "onyx-ws");
    mkdirSync(workspace);
  });
  afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

  async function run(provider: FoldProvider, lines: readonly string[], flags: readonly string[] = ["--no-auto-compact"]): Promise<string> {
    const buffer: string[] = [];
    await chatCommand(["--no-tui", ...flags, "--model", "fixture-plain", "--session", "onyx-plain"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider, isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted([...lines, "/exit"])
    });
    return buffer.join("");
  }

  it("a manual /compact says what was folded, what stays, the size before and after, and where to see it", async () => {
    const provider = new FoldProvider(SUMMARY);
    // brief: "interpret `--keep-recent <n>` as n TURNS". This cell folds 3 of 4 turns and keeps the last one, the split
    // `--keep-recent 2` made when it counted messages; `--keep-recent 1` names that split in turns.
    const all = await run(provider, [...TURNS, "/compact --keep-recent 1"]);
    expect(provider.summaryRequests.length, all).toBe(1);
    const block = afterLastTurn(all);
    expect(block).toMatch(/Compacting 3 earlier turns \(~\d+ tokens\)\.\.\./);
    expect(block).toContain("/compact: folded 3 earlier turns into a summary; the last turn stays as written.");
    expect(block).toMatch(/The conversation went from about \d+ to about \d+ tokens\./);
    expect(block).toContain(`/history shows the summary (${ANTI_STALE_SUMMARY_FRAMING}) and the turns after it.`);
    expectPlain(block);
  }, 60_000);

  it("/compact --dry-run previews the fold in plain words", async () => {
    // brief: "interpret `--keep-recent <n>` as n TURNS": the 2 turns `--keep-recent 4` kept as 4 messages.
    const all = await run(new FoldProvider(SUMMARY), [...TURNS, "/compact --dry-run --keep-recent 2"]);
    const block = afterLastTurn(all);
    expect(block).toContain("/compact preview: would fold 2 earlier turns into a summary and keep the last 2 turns as written.");
    expect(block).toMatch(/The conversation is about \d+ tokens\. Nothing was folded and no model was asked\./);
    expect(block).toContain("Next: /compact folds it · /compact --keep-recent 3 keeps more");
    expectPlain(block);
  }, 60_000);

  it("a fold that keeps nothing says why in plain words, with no token bookkeeping", async () => {
    // An automatic fold whose helper returns an empty summary: refused after the call, with its usage reported.
    const provider = new FoldProvider("", "onyx fold");
    const all = await run(provider, [...TURNS, "onyx fold"], []);
    expect(provider.summaryRequests.length, all).toBe(1);
    const block = all.slice(all.indexOf("Compacting"));
    expect(block).toContain("compact: nothing folded — the conversation stays as it was");
    expect(block).toContain("Why: the summary came back empty — try /compact again or switch model");
    expect(block).toContain("Next: /compact tries again · /context shows the conversation size");
    expectPlain(block.replace("compact: nothing folded — the conversation stays as it was", ""));
  }, 60_000);

  it("an automatic fold prints the same plain receipt", async () => {
    const provider = new FoldProvider(SUMMARY, "onyx fold");
    const all = await run(provider, [...TURNS, "onyx fold"], []);
    expect(provider.summaryRequests.length, all).toBe(1);
    const block = all.slice(all.indexOf("Compacting"));
    expect(block).toMatch(/\/compact: folded \d+ earlier turns into a summary; the last (?:turn stays|\d+ turns stay) as written\./);
    expect(block).toMatch(/The conversation went from about \d+ to about \d+ tokens\./);
    expectPlain(block.slice(0, block.indexOf("/history shows")));
  }, 60_000);

  it("/context after a fold names the summary in plain words, and the last-turn line names no route internals", async () => {
    // brief: "interpret `--keep-recent <n>` as n TURNS". This cell folds 3 of 4 turns and keeps the last one, the split
    // `--keep-recent 2` made when it counted messages; `--keep-recent 1` names that split in turns.
    const all = await run(new FoldProvider(SUMMARY), [...TURNS, "/compact --keep-recent 1", "/context"]);
    const block = all.slice(all.lastIndexOf("  context:"));
    expect(block).toContain("history          : 1 turn as written, plus a summary of 3 earlier turns · /history shows it");
    expect(block).toMatch(/last turn {8}: route: /);
    expectPlain(block.split("\n").filter((line) => /history|last turn/.test(line)).join("\n"));
  }, 60_000);

  it("/resume after a fold names no route internals", async () => {
    const all = await run(new FoldProvider(SUMMARY), [...TURNS, "/compact --keep-recent 2", "/resume onyx-plain"]);
    const block = all.slice(all.lastIndexOf("Restored "));
    expect(block, all).toContain("Restored ");
    expectPlain(block.split("\n").filter((line) => /last turn|workflow|turns/i.test(line)).join("\n"));
  }, 60_000);
});

describe("--json output keeps its bytes (pin)", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ref1135-json-"));
    workspace = path.join(parent, "onyx-ws");
    mkdirSync(workspace);
  });
  afterEach(() => {
    browserProbe.chromium = undefined;
    rmSync(parent, { recursive: true, force: true });
  });

  /** One synthetic MCP server with one tool, so the chat registers one tool more than the host's own set. */
  const mcpFixture = () => ({
    async listTools() { return [{ name: "onyx_echo", description: "echo back", inputSchema: { type: "object" as const } }]; },
    async callTool(_name: string, args: Record<string, unknown>) { return { content: [JSON.stringify(args)] }; }
  });

  async function jsonLines(provider: FoldProvider, lines: readonly string[], options: { readonly mcpTool?: boolean } = {}): Promise<string[]> {
    if (options.mcpTool === true) {
      writeFileSync(path.join(workspace, "config.json"), JSON.stringify({ mcpServers: [{ name: "onyx", command: "onyx-not-spawned" }] }), "utf8");
    }
    const buffer: string[] = [];
    await chatCommand(["--no-tui", "--no-auto-compact", "--model", "fixture-plain", "--session", "onyx-json"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider, isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted([...lines, "/exit"]),
      ...(options.mcpTool === true ? { mcpClientFactory: mcpFixture } : {})
    });
    return buffer.join("").split("\n")
      .filter((line) => line.startsWith("{\"compact\"") || line.startsWith("{\"context\""))
      .map((line) => line.split(workspace).join("<ws>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>"));
  }

  // brief: "interpret `--keep-recent <n>` as n TURNS": `--keep-recent 1` keeps the one turn `--keep-recent 2` kept as
  // 2 messages, so the fold and the /context history row are the same; the receipts differ in `request.keepRecent` (see PIN).
  const SCRIPT = [...TURNS, "/compact --dry-run --keep-recent 1 --json", "/compact --keep-recent 1 --json", "/context --json"];
  const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

  /**
   * The /context --json fields the history row reads: the turn and message counts, the latest-turn previews and their
   * source refs, and the history share of the budget. The tool inventory, MCP counts, operator state, paths and the
   * session id belong to other surfaces and stay out of the pin.
   */
  function contextHistoryRow(line: string): string {
    const context = (JSON.parse(line) as { context: Record<string, unknown> & { budget: Record<string, unknown>; sourceRefs: { kind: string }[] } }).context;
    return JSON.stringify({
      historyMessages: context["historyMessages"],
      userTurns: context["userTurns"],
      assistantTurns: context["assistantTurns"],
      lastUser: context["lastUser"],
      lastAssistant: context["lastAssistant"],
      sourceRefs: context.sourceRefs.filter((ref) => ref.kind === "session-history"),
      budget: {
        historyMessages: context.budget["historyMessages"],
        historyChars: context.budget["historyChars"],
        estimatedHistoryTokens: context.budget["estimatedHistoryTokens"]
      }
    });
  }

  /**
   * The preview's `next` suggests keeping one more turn than the plan keeps (`--keep-recent 2` here); the pins were
   * recorded when it was the fixed `--keep-recent 6`. Map that one entry back, so the pin still covers every other byte.
   */
  const NEXT_KEEP_MORE = "\"/compact --keep-recent 2\",\"/context --json\"";
  const asRecordedNext = (line: string): string => line.replace(NEXT_KEEP_MORE, "\"/compact --keep-recent 6\",\"/context --json\"");

  /** The pinned form: each /compact receipt line whole (time and workspace masked), and the /context history row. */
  function pinned(lines: readonly string[]): { dryRun: string; landed: string; contextHistory: string } {
    const [dryRun, landed, context] = lines;
    expect(dryRun).toContain(NEXT_KEEP_MORE);
    return { dryRun: sha(asRecordedNext(dryRun!)), landed: sha(landed!), contextHistory: sha(contextHistoryRow(context!)) };
  }

  // cmppin brief: "Intent to keep: /compact (and any --json the test covers) emits the SAME --json bytes with
  // cmpplain's plain-words change as without it. ... Pin ONLY those." The /context hash moved from the whole line
  // (4a70b3ef..., which held the host's tool inventory) to the history row; the two /compact receipt hashes are the
  // ones recorded at f5865e08. Recorded at e5a6cbd9 (fold tip 7c2d6226) with the time and workspace path masked.
  // SCRIPT asks for `--keep-recent 1` (turns), so the two /compact hashes moved; KEEP_RECENT_2_PIN holds the ones
  // recorded above, and the cell below checks each receipt is those bytes with `"keepRecent":2` in place of `"keepRecent":1`.
  const PIN = {
    dryRun: "8f70acc7801594d18b226393fd4e289d5f721fa55f6d7e75d28f56e508d0e44a",
    landed: "36f8fbce144201f82bdea76a16ed0ff3c8128691ceb7df8841b05d276c435774",
    contextHistory: "1c223ccdc1c2053e13e11452038d3dee6c006ee44c3e29044716d0941ba1834a"
  };
  const KEEP_RECENT_2_PIN = {
    dryRun: "1de247bdc08560ef619bf954c8b29f45b5b34255d9b3c0008798dd7d4ecc63a3",
    landed: "7c25b51321fc6af9d708982388f9840c72e67abec572422932132a73b8a66254"
  };

  it("/compact --dry-run --json, /compact --json and /context --json print the same bytes", async () => {
    const lines = await jsonLines(new FoldProvider(SUMMARY), SCRIPT);
    expect(lines.length).toBe(3);
    expect(pinned(lines), lines.join("\n")).toEqual(PIN);
    const asKeepRecent2 = (line: string): string => sha(line.replace("\"keepRecent\":1", "\"keepRecent\":2"));
    expect({ dryRun: asKeepRecent2(asRecordedNext(lines[0]!)), landed: asKeepRecent2(lines[1]!) }, lines.join("\n")).toEqual(KEEP_RECENT_2_PIN);
  }, 60_000);

  it("the --json lines carry none of the plain-word phrases the human screens print", async () => {
    const lines = await jsonLines(new FoldProvider(SUMMARY), SCRIPT);
    expect(lines.length).toBe(3);
    const phrases = ["earlier turn", "as written", "/compact: folded", "Nothing was folded", "/compact preview:", "The conversation went from", "/history shows"];
    for (const line of lines) for (const phrase of phrases) expect(line, phrase).not.toContain(phrase);
  }, 60_000);

  it("the pin holds on any tool set: browser family present or absent, with and without an extra MCP tool", async () => {
    const arms = [
      { chromium: false, mcpTool: false },
      { chromium: true, mcpTool: false },
      { chromium: false, mcpTool: true },
      { chromium: true, mcpTool: true }
    ];
    const toolTotals: number[] = [];
    for (const arm of arms) {
      rmSync(path.join(workspace, "config.json"), { force: true });
      browserProbe.chromium = arm.chromium;
      const lines = await jsonLines(new FoldProvider(SUMMARY), SCRIPT, { mcpTool: arm.mcpTool });
      expect(lines.length, JSON.stringify(arm)).toBe(3);
      const tools = (JSON.parse(lines[2]!) as { context: { tools: { total: number; mcp: number } } }).context.tools;
      expect(tools.mcp, JSON.stringify(arm)).toBe(arm.mcpTool ? 1 : 0);
      toolTotals.push(tools.total);
      expect(pinned(lines), `${JSON.stringify(arm)}\n${lines.join("\n")}`).toEqual(PIN);
    }
    // Four distinct inventories, one pin.
    expect(new Set(toolTotals).size, toolTotals.join(",")).toBe(4);
  }, 120_000);
});
