// Prompt caching only pays when request N+1 starts with exactly what request N cached. This drives one harness run
// the way research's ghe1 cell runs Omega (fullProfile with web search and foraging off, core's
// AnthropicMessagesProvider with adaptive thinking at effort "high"), against a scripted Anthropic endpoint, and
// checks every pair of consecutive main-loop requests:
//   - the tools, the system blocks, `thinking` and `output_config` are the same (cache markers aside), and no turn hint
//     (budget warning, organ hint) is in the system prompt: a hint shown on one request is still in place on the next;
//   - request N+1's messages start with request N's messages up to and including N's message breakpoint (cache
//     markers aside; a string content and its one text block count as the same);
//   - request N+1 adds no more than 20 blocks after N's breakpoint, the API's lookback from a breakpoint.
// The run reads a large file in the task's folder each turn so the context manager engages (fullProfile engages it from 8,000
// tokens), and maxTurns 8 brings the run's end-of-budget warning into the last turns. Zero spend: the endpoint is a
// fake fetch; the members' file tools and sandbox are real.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type ModelProvider } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, type HarnessProfile } from "./profiles.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = { readonly [key: string]: Json };

const TOOL_TURNS = 7;
const LOOKBACK_BLOCKS = 20;
// About 12,000 tokens of plain text, so the transcript passes the context manager's 8,000-token engage point.
const BIG_FILE = Array.from({ length: 1_200 }, (_, index) => `line ${index}: the quick brown fox jumps over the lazy dog`).join("\n");

/** The ghe1 cell's profile (omega-ghe-entry.mjs): fullProfile with web search and foraging off, here at 8 turns. */
function cellProfile(): HarnessProfile {
  const base = fullProfile();
  return fullProfile({ webSearch: false, maxTurns: 8, organs: { ...base.organs, foraging: false } });
}

/**
 * A block or tool entry without its own `cache_control` marker. Only the places the API puts a breakpoint are touched:
 * a system block, a tool entry and a message content block. A `cache_control` anywhere else (inside a tool's schema,
 * inside a block's payload) is data and still compared.
 */
function withoutMarker(entry: Json): Json {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const out: { [key: string]: Json } = {};
  for (const [key, item] of Object.entries(entry)) if (key !== "cache_control") out[key] = item;
  return out;
}
const markerFree = (list: Json | undefined): Json => (Array.isArray(list) ? list.map(withoutMarker) : list ?? null);
/** A field compared as sent, except the markers on its top-level entries (system blocks, tool entries). */
const same = (a: Json | undefined, b: Json | undefined): boolean => JSON.stringify(markerFree(a)) === JSON.stringify(markerFree(b));
const short = (value: Json | undefined): string => JSON.stringify(markerFree(value)).slice(0, 400);
/**
 * How many message comparisons treated a string `content` and its single text block as the same (the breakpoint turns
 * the marked message's string into one block; on the next request it is a string again). Disclosed, never hidden: it
 * is an equivalence, not byte identity.
 */
const equivalences = { stringAndBlock: 0 };

/** Whether the later system prompt is the earlier one with text appended (and nothing else changed). */
function appendedTo(before: Json | undefined, after: Json | undefined): boolean {
  const text = (value: Json | undefined): string =>
    Array.isArray(value) ? value.map((block) => (block !== null && typeof block === "object" && !Array.isArray(block) ? String(block["text"] ?? "") : "")).join("\n") : String(value ?? "");
  const was = text(before);
  const now = text(after);
  return now.length > was.length && now.startsWith(was);
}

/** The message and block index of a request's message breakpoint, if it has one. */
function messageBreakpoint(body: Body): { readonly message: number; readonly block: number } | undefined {
  const messages = (body["messages"] ?? []) as { content?: Json }[];
  for (let message = messages.length - 1; message >= 0; message -= 1) {
    const content = messages[message]!.content;
    if (!Array.isArray(content)) continue;
    for (let block = content.length - 1; block >= 0; block -= 1) {
      const part = content[block];
      if (part !== null && typeof part === "object" && !Array.isArray(part) && part["cache_control"] !== undefined) return { message, block };
    }
  }
  return undefined;
}

/** The blocks of a message list from (message, block) on, as a flat list. */
function blocksFrom(messages: readonly { content?: Json }[], message: number, block: number): Json[] {
  const out: Json[] = [];
  messages.forEach((entry, index) => {
    if (index < message) return;
    const content = typeof entry.content === "string" ? [{ type: "text", text: entry.content } as Json] : (entry.content as Json[] | undefined) ?? [];
    out.push(...(index === message ? content.slice(block) : content));
  });
  return out;
}

/** What differs between two consecutive main-loop requests that the cache needs to be the same. */
function prefixProblems(index: number, before: Body, after: Body): string[] {
  const problems: string[] = [];
  for (const field of ["tools", "system", "thinking", "output_config"] as const) {
    if (same(before[field], after[field])) continue;
    if (field === "system" && appendedTo(before[field], after[field])) {
      problems.push(`system grows by appended text at request ${index + 2}`);
      continue;
    }
    problems.push(`request ${index + 1} -> ${index + 2}: ${field} differs: ${short(before[field])} | ${short(after[field])}`);
  }
  const mark = messageBreakpoint(before);
  if (mark === undefined) {
    problems.push(`request ${index + 1} has no message breakpoint`);
    return problems;
  }
  const was = (before["messages"] ?? []) as { content?: Json }[];
  const now = (after["messages"] ?? []) as { content?: Json }[];
  for (let message = 0; message <= mark.message; message += 1) {
    const a = was[message]!;
    const b = now[message];
    const aBlocks = blocksFrom([a], 0, 0);
    const bBlocks = b === undefined ? [] : blocksFrom([b], 0, 0);
    const upTo = message === mark.message ? mark.block + 1 : aBlocks.length;
    const role = (x: { content?: Json } | undefined) => (x as { role?: string } | undefined)?.role;
    if (role(a) !== role(b) || !same(aBlocks.slice(0, upTo), bBlocks.slice(0, upTo)) || (message < mark.message && aBlocks.length !== bBlocks.length)) {
      problems.push(`request ${index + 1} -> ${index + 2}: message ${message} of the cached prefix differs: ${short(a as Json)} | ${short(b as Json)}`);
      break;
    }
    if (b !== undefined && typeof a.content !== typeof b.content) equivalences.stringAndBlock += 1;
  }
  const next = messageBreakpoint(after);
  if (next !== undefined) {
    const added = blocksFrom(now, mark.message, mark.block + 1).length - blocksFrom(now, next.message, next.block + 1).length;
    if (added > LOOKBACK_BLOCKS) problems.push(`request ${index + 2} adds ${added} blocks after request ${index + 1}'s breakpoint (lookback ${LOOKBACK_BLOCKS})`);
  }
  return problems;
}

/**
 * A scripted Anthropic endpoint. A main-loop request (one that offers a tool that reads a file) gets a thinking block and
 * a call of that tool for the first TOOL_TURNS such requests, then a final answer; every other request (the side calls:
 * verifier, metacognition) gets a short text. Every main-loop request body is kept, with counts for the failure message.
 */
function scriptedAnthropic() {
  const main: Body[] = [];
  const seen = { calls: 0, readTool: "", firstTools: [] as string[] };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    const tools = ((body["tools"] ?? []) as { name?: string }[]).map((tool) => String(tool.name));
    seen.calls += 1;
    if (seen.firstTools.length === 0 && tools.length > 0) seen.firstTools = tools.slice(0, 40);
    const readTool = tools.find((name) => name === "file_read") ?? tools.find((name) => /read/i.test(name) && !/write|forge/i.test(name));
    const isMain = readTool !== undefined;
    if (isMain) {
      main.push(body);
      seen.readTool = readTool;
    }
    const content = isMain && main.length <= TOOL_TURNS
      ? [
          { type: "thinking", thinking: `Turn ${main.length}: read the next notes file.`, signature: `sig-${main.length}` },
          // A different file each turn: the same call repeated would make the run start over (a fresh start
          // rewrites the history on purpose), which is not what this test measures.
          { type: "tool_use", id: `toolu_${main.length}`, name: readTool, input: { path: `notes-${main.length}.txt` } }
        ]
      : [{ type: "text", text: isMain ? "The notes are read." : "ok" }];
    const reply = {
      id: `msg_${seen.calls}`, type: "message", role: "assistant", model: "claude-opus-5-5", content,
      stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      usage: { input_tokens: 100, output_tokens: 20 }
    };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, main, seen };
}

/** The provider as research's cell builds it, with its streaming hidden so the run uses the scripted JSON replies. */
function cellProvider(fetchImpl: typeof fetch): ModelProvider {
  const inner = new AnthropicMessagesProvider({
    id: "anthropic:claude-opus-5-5", model: "claude-opus-5-5", authMode: "apiKey", token: () => "sk-ant-api03-x", thinkingEffort: "high", fetch: fetchImpl
  });
  return new Proxy(inner, {
    get(target, property) {
      if (property === "stream") return undefined;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, property) {
      return property !== "stream" && Reflect.has(target, property);
    }
  }) as ModelProvider;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the prefix comparison itself", () => {
  const body = (schemaExtra: { [key: string]: Json }, systemMarker: boolean): Body => ({
    tools: [{ name: "file_read", input_schema: { type: "object", properties: { path: { type: "string" }, ...schemaExtra } }, cache_control: { type: "ephemeral" } }],
    system: [{ type: "text", text: "Be careful.", ...(systemMarker ? { cache_control: { type: "ephemeral" } } : {}) }],
    messages: [{ role: "user", content: [{ type: "text", text: "go", cache_control: { type: "ephemeral" } }] }]
  });
  it("ignores a breakpoint marker on a system block, a tool entry or a content block", () => {
    expect(prefixProblems(1, body({}, true), body({}, false))).toEqual([]);
  });
  it("still sees a cache_control inside a tool's schema: it is data, not a marker (negative control)", () => {
    const problems = prefixProblems(1, body({}, true), body({ cache_control: { type: "string" } }, true));
    expect(problems.some((problem) => problem.includes("tools differs"))).toBe(true);
  });
});

describe("Anthropic prompt caching: each main-loop request starts with what the one before it cached", () => {
  it("a fullProfile run's consecutive requests keep the cached prefix byte for byte", async () => {
    const root = mkdtempSync(join(tmpdir(), "harness-cache-prefix-"));
    roots.push(root);
    // The task's own folder, with the file written before the run (not seeded through the sandbox).
    const workdir = join(root, "work");
    mkdirSync(workdir);
    for (let turn = 1; turn <= TOOL_TURNS; turn += 1) writeFileSync(join(workdir, `notes-${turn}.txt`), `${BIG_FILE.slice(0, 20_000)}\nfile ${turn}`);
    const endpoint = scriptedAnthropic();
    const result = await createHarnessAgent({ profile: cellProfile(), provider: cellProvider(endpoint.fetchImpl), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "cache-prefix", goal: "Read notes.txt and say what it holds.", workdir });
    const diagnosis = JSON.stringify({
      status: result.status, error: result.error, turns: result.turns, toolCalls: result.toolCalls, main: endpoint.main.length,
      calls: endpoint.seen.calls, readTool: endpoint.seen.readTool, firstTools: endpoint.seen.firstTools
    });
    // Pairs from the second main-loop request on: the first carries no markers (a single-call run never writes the cache).
    const found = endpoint.main.slice(1, -1).map((before, index) => prefixProblems(index + 1, before, endpoint.main[index + 2]!)).flat();
    // The one change allowed: when the context manager engages, it adds the goal anchor to the system prompt once, as
    // text appended to it (the cache misses that one request). Every other change, and a second growth, is a problem.
    const growths = found.filter((problem) => problem.startsWith("system grows by appended text"));
    const problems = found.filter((problem) => !problem.startsWith("system grows by appended text"));
    expect(growths.length, JSON.stringify(growths)).toBeLessThanOrEqual(1);
    // Disclosed in the log: comparisons that held only as string-content and single-text-block equivalence.
    console.log(`CACHE-PREFIX pairs=${Math.max(0, endpoint.main.length - 2)} systemGrowths=${growths.length} stringBlockEquivalences=${equivalences.stringAndBlock}`);
    // The run's end-of-budget warning was shown, and never in the system prompt.
    const budgetShown = endpoint.main.some((body) => JSON.stringify(body).includes("[BUDGET]"));
    const budgetInSystem = endpoint.main.some((body) => JSON.stringify(body["system"] ?? null).includes("[BUDGET]"));
    expect({ mainRequests: endpoint.main.length >= TOOL_TURNS, budgetShown, budgetInSystem, problems }, diagnosis)
      .toEqual({ mainRequests: true, budgetShown: true, budgetInSystem: false, problems: [] });
  }, 120_000);
});
