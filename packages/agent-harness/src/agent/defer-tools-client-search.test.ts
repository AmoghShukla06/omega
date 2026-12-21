// A CLIENT-side tool search for toolLoading "deferred": on a route that refuses server tools (the H2H kit's relay slot) and
// on Chat Completions, the deferred built-ins stay out of `tools` until the model finds them with the one custom
// `tool_search` tool; the request after the search carries their definitions, appended after the base tools and kept for
// the rest of the run. A direct Anthropic route keeps the server search.
//   (a) request 1 on the kit route carries no server tool type and exactly one custom tool_search;
//   (b) a deferred tool found through tool_search then runs, on the kit route and on Chat Completions;
//   (c) a relay-shaped validator (rules R1-R4 of the relay) accepts every request of a scripted run;
//   (d) absent is the deferred request; eager keeps the full tool list, with no defer_loading and no tool_search_tool;
//   (e) a direct-Anthropic route still uses the server mode.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, createRetryingModelProvider, withVendorToolChoiceNoneRecovery, type ModelProvider } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, type HarnessProfile } from "./profiles.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = { readonly [key: string]: Json };
type Tool = { readonly name?: string; readonly type?: string; readonly defer_loading?: boolean; readonly [key: string]: Json | undefined };

const DEFERRED = ["extract_spreadsheet", "extract_pdf", "file_move", "file_delete"];
type Call = { readonly name: string; readonly input: Json };

const roots: string[] = [];
const workdir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "harness-client-search-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const profile = (toolLoading?: "eager" | "deferred"): HarnessProfile =>
  fullProfile({ webSearch: false, maxTurns: 8, ...(toolLoading !== undefined ? { toolLoading } : {}) });

/**
 * The relay's rules, as fi-infra reported them: R1 `defer_loading` on a custom tool passes; R2 a tool whose `type` is not
 * absent or "custom" is refused; R3 a top-level `deferred_tools` is refused; R4 a `tool_reference` block must name one
 * tool definition present in the same request. A request that breaks one is answered 402.
 */
function relayRefusal(body: Body): string | undefined {
  if (Object.hasOwn(body, "deferred_tools")) return "deferred_tools";
  const tools = (body["tools"] ?? []) as Tool[];
  const names = new Set(tools.map((tool) => tool.name));
  for (const tool of tools) if (tool.type !== undefined && tool.type !== "custom") return `tool type ${String(tool.type)}`;
  const references: string[] = [];
  const walk = (value: Json | undefined): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      if (value["type"] === "tool_reference") references.push(String(value["tool_name"]));
      Object.values(value).forEach(walk);
    }
  };
  walk(body["messages"]);
  for (const name of references) if (!names.has(name)) return `tool_reference ${name} not in the request`;
  return undefined;
}

function anthropicScript(script: (main: number) => Call | undefined, validate: boolean) {
  const main: Body[] = [];
  const refused: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    const tools = (body["tools"] ?? []) as Tool[];
    const isMain = tools.some((tool) => tool.name === "file_read");
    if (isMain) main.push(body);
    const problem = validate ? relayRefusal(body) : undefined;
    if (problem !== undefined) {
      refused.push(problem);
      return new Response(JSON.stringify({ error: { message: problem } }), { status: 402, headers: { "content-type": "application/json" } });
    }
    const call = isMain ? script(main.length) : undefined;
    const content = call !== undefined
      ? [{ type: "tool_use", id: `toolu_${main.length}`, name: call.name, input: call.input }]
      : [{ type: "text", text: isMain ? "Done." : "ok" }];
    const reply = {
      id: `msg_${main.length}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content,
      stop_reason: call !== undefined ? "tool_use" : "end_turn", usage: { input_tokens: 100, output_tokens: 20 }
    };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, main, refused };
}

function anthropic(fetchImpl: typeof fetch, baseUrl: string | undefined): ModelProvider {
  const inner = new AnthropicMessagesProvider({
    id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x", fetch: fetchImpl,
    ...(baseUrl !== undefined ? { baseUrl } : {})
  });
  return hideStream(createRetryingModelProvider(withVendorToolChoiceNoneRecovery("anthropic", inner)));
}

/** Streaming hidden, so the scripted non-streaming replies are used. */
function hideStream(wrapped: ModelProvider): ModelProvider {
  return new Proxy(wrapped, {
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
const kitProvider = (fetchImpl: typeof fetch): ModelProvider => anthropic(fetchImpl, "https://relay.example.test/slot-1");

function chatScript(script: (main: number) => Call | undefined) {
  const main: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    const names = ((body["tools"] ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name);
    const isMain = names.includes("file_read");
    if (isMain) main.push(body);
    const call = isMain ? script(main.length) : undefined;
    const message = call !== undefined
      ? { role: "assistant", content: null, tool_calls: [{ id: `call_${main.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } }] }
      : { role: "assistant", content: isMain ? "Done." : "ok" };
    const reply = { id: `cmpl_${main.length}`, object: "chat.completion", model: "gpt-fixture", choices: [{ index: 0, message, finish_reason: call !== undefined ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, main };
}
const chatProvider = (fetchImpl: typeof fetch): ModelProvider => hideStream(
  new ChatCompletionsCompatibleProvider({ id: "host", model: "gpt-fixture", baseUrl: "https://fixture.invalid/v1", apiKey: "sk-fixture-key", fetch: fetchImpl })
);

const toolNames = (body: Body, chat = false): string[] =>
  ((body["tools"] ?? []) as Tool[]).map((tool) => String(chat ? (tool as { function?: { name?: string } }).function?.name : tool.name));

const SEARCH_THEN_MOVE = (turn: number): Call | undefined =>
  turn === 1 ? { name: "tool_search", input: { query: "move" } }
    : turn === 2 ? { name: "file_move", input: { from: "a.txt", to: "b.txt" } }
      : undefined;

describe("toolLoading: deferred, client-side tool search", () => {
  it("(a) request 1 on the kit route carries no server tool type, no defer_loading, one custom tool_search, and none of the deferred built-ins", async () => {
    const { fetchImpl, main } = anthropicScript(() => undefined, true);
    const result = await createHarnessAgent({ profile: profile("deferred"), provider: kitProvider(fetchImpl), env: {}, sandboxKind: "local" }).runTask({ taskId: "client-a", goal: "Reply Done.", workdir: workdir() });
    expect(result.status).toBe("completed");
    const tools = (main[0]!["tools"] ?? []) as Tool[];
    expect(tools.filter((tool) => typeof tool.type === "string" && tool.type !== "custom")).toEqual([]);
    expect(JSON.stringify(tools)).not.toContain("defer_loading");
    expect(tools.filter((tool) => tool.name === "tool_search")).toHaveLength(1);
    for (const name of DEFERRED) expect(tools.map((tool) => tool.name), name).not.toContain(name);
    expect(Object.hasOwn(main[0]!, "deferred_tools")).toBe(false);
  });

  it("(b) a deferred tool found through tool_search then runs, on the kit route and on Chat Completions; the next request carries its definition, appended after the base tools", async () => {
    const outcome = async (route: "kit" | "chat") => {
      const dir = workdir();
      writeFileSync(join(dir, "a.txt"), "hello");
      const scripted = route === "kit" ? anthropicScript(SEARCH_THEN_MOVE, false) : chatScript(SEARCH_THEN_MOVE);
      const provider = route === "kit" ? kitProvider(scripted.fetchImpl) : chatProvider(scripted.fetchImpl);
      const result = await createHarnessAgent({ profile: profile("deferred"), provider, env: {}, sandboxKind: "local" }).runTask({ taskId: `client-b-${route}`, goal: "Rename a.txt to b.txt.", workdir: dir });
      console.error('DBG', route, scripted.main.length, result.status, JSON.stringify(result.toolsUsed), JSON.stringify(result).slice(0,600));
      const chat = route === "chat";
      const first = toolNames(scripted.main[0]!, chat);
      const second = toolNames(scripted.main[1]!, chat);
      expect(first).not.toContain("file_move");
      expect(second).toContain("file_move");
      expect(second.slice(0, first.length)).toEqual(first); // append-only: the cache prefix only grows
      const appended = second.slice(first.length);
      expect(appended).toContain("file_move");
      for (const name of appended) expect(DEFERRED, name).toContain(name); // only tools the search listed come in, and only deferred ones
      return { status: result.status, toolsUsed: result.toolsUsed, toolFailures: result.toolFailures, moved: existsSync(join(dir, "b.txt")) && !existsSync(join(dir, "a.txt")) };
    };
    for (const route of ["kit", "chat"] as const) {
      expect(await outcome(route), route).toMatchObject({ status: "completed", toolsUsed: ["tool_search", "file_move"], toolFailures: 0, moved: true });
    }
  });

  it("(c) a relay-shaped validator (R1-R4) accepts every request of a scripted run", async () => {
    const dir = workdir();
    writeFileSync(join(dir, "a.txt"), "hello");
    const { fetchImpl, main, refused } = anthropicScript(SEARCH_THEN_MOVE, true);
    const result = await createHarnessAgent({ profile: profile("deferred"), provider: kitProvider(fetchImpl), env: {}, sandboxKind: "local" }).runTask({ taskId: "client-c", goal: "Rename a.txt to b.txt.", workdir: dir });
    expect(refused).toEqual([]);
    expect(result.status).toBe("completed");
    expect(main.length).toBeGreaterThanOrEqual(3);
  });

  it("(d) absent sends the deferred request; eager sends no defer_loading, no tool search tool type, and every built-in", async () => {
    const names = async (toolLoading?: "eager" | "deferred") => {
      const { fetchImpl, main } = anthropicScript(() => undefined, true);
      await createHarnessAgent({ profile: profile(toolLoading), provider: kitProvider(fetchImpl), env: {}, sandboxKind: "local" }).runTask({ taskId: "client-d", goal: "Reply Done.", workdir: workdir() });
      return main[0]!;
    };
    const absent = await names();
    const eager = await names("eager");
    expect(JSON.stringify(absent)).toBe(JSON.stringify(await names("deferred")));
    expect(JSON.stringify(eager)).not.toContain("defer_loading");
    expect(JSON.stringify(eager)).not.toContain("tool_search_tool");
    const present = toolNames(eager);
    for (const name of DEFERRED) expect(present, name).toContain(name);
  });

  it("(e) a direct Anthropic route still uses the server search: defer_loading on the deferred built-ins and one server tool_search tool", async () => {
    const { fetchImpl, main } = anthropicScript(() => undefined, false);
    await createHarnessAgent({ profile: profile("deferred"), provider: anthropic(fetchImpl, undefined), env: {}, sandboxKind: "local" }).runTask({ taskId: "client-e", goal: "Reply Done.", workdir: workdir() });
    const tools = (main[0]!["tools"] ?? []) as Tool[];
    expect(tools.filter((tool) => typeof tool.type === "string" && String(tool.type).startsWith("tool_search_tool_"))).toHaveLength(1);
    expect(tools.filter((tool) => tool.defer_loading === true).length).toBeGreaterThanOrEqual(4);
  });
});
