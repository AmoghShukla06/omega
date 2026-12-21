// Deferred loading of the harness's rarely-used built-in tools (`toolLoading: "deferred"`), driven through
// createHarnessAgent against a scripted Anthropic endpoint (a fake fetch, zero spend; the file tools and sandbox are real).
//   (a) with the option on, the first main-loop request sends the rarely-used built-ins with `defer_loading: true`, adds
//       the provider's tool search, and loads fewer bytes of tool definitions up front;
//   (b) a scripted run that calls a deferred tool still runs it, and ends with the same result and tool calls as the same
//       run with the option off;
//   (c) with the option absent, the request is byte-identical to deferred; eager sends every tool with no defer_loading.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type ModelProvider } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { longHorizonProfile, type HarnessProfile } from "./profiles.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = { readonly [key: string]: Json };
type Tool = { readonly name?: string; readonly type?: string; readonly defer_loading?: boolean; readonly [key: string]: Json | undefined };

const DEFERRED = ["extract_spreadsheet", "extract_pdf", "file_move", "file_delete"];
const CORE_LOOP = ["shell", "terminal_exec", "file_read", "file_write", "file_list", "edit_file", "grep", "find_files", "tool_search"];

function scripted(script: (main: number) => { name: string; input: Json } | undefined) {
  const main: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    const tools = (body["tools"] ?? []) as Tool[];
    const isMain = tools.some((tool) => tool.name === "file_read");
    if (isMain) main.push(body);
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
  return { fetchImpl, main };
}

/** Anthropic Messages on a model with tool search, sent to Anthropic's API, its streaming hidden so the scripted replies are used. */
function provider(fetchImpl: typeof fetch): ModelProvider {
  const inner = new AnthropicMessagesProvider({
    id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x", fetch: fetchImpl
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
const workdir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "harness-defer-tools-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const profile = (toolLoading?: "eager" | "deferred"): HarnessProfile =>
  longHorizonProfile({ maxTurns: 6, ...(toolLoading !== undefined ? { toolLoading } : {}) });

async function firstRequest(toolLoading?: "eager" | "deferred"): Promise<Body> {
  const { fetchImpl, main } = scripted(() => undefined);
  const result = await createHarnessAgent({ profile: profile(toolLoading), provider: provider(fetchImpl), env: {}, sandboxKind: "local" }).runTask({
    taskId: "defer-first", goal: "Reply Done.", workdir: workdir()
  });
  expect(result.status).toBe("completed");
  expect(main.length).toBeGreaterThanOrEqual(1);
  return main[0]!;
}

const loadedBytes = (body: Body): number =>
  ((body["tools"] ?? []) as Tool[]).filter((tool) => tool.defer_loading !== true).reduce((total, tool) => total + JSON.stringify(tool).length, 0);

describe("toolLoading: deferred", () => {
  it("(a) sends the rarely-used built-ins with defer_loading, adds tool search and loads fewer bytes up front", async () => {
    const eager = await firstRequest("eager");
    const deferred = await firstRequest("deferred");
    const tools = (deferred["tools"] ?? []) as Tool[];
    expect(tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name).sort()).toEqual([...DEFERRED].sort());
    expect(tools.some((tool) => tool.name === "tool_search_tool_regex")).toBe(true);
    for (const name of CORE_LOOP) {
      expect(tools.find((tool) => tool.name === name)?.defer_loading, name).toBeUndefined();
    }
    expect(((eager["tools"] ?? []) as Tool[]).some((tool) => tool.defer_loading === true)).toBe(false);
    const saved = loadedBytes(eager) - loadedBytes(deferred);
    console.info(`tool definitions loaded up front: eager ${loadedBytes(eager)} bytes, deferred ${loadedBytes(deferred)} bytes, saved ${saved} (about ${Math.round(saved / 4)} tokens)`);
    expect(saved).toBeGreaterThan(3_000);
  });

  it("(b) a deferred tool the model calls still runs, and the run ends as it does with the option off", async () => {
    const outcome = async (toolLoading: "eager" | "deferred") => {
      const dir = workdir();
      writeFileSync(join(dir, "a.txt"), "hello");
      const { fetchImpl, main } = scripted((turn) => (turn === 1 ? { name: "file_move", input: { from: "a.txt", to: "b.txt" } } : undefined));
      const result = await createHarnessAgent({ profile: profile(toolLoading), provider: provider(fetchImpl), env: {}, sandboxKind: "local" }).runTask({
        taskId: `defer-run-${toolLoading}`, goal: "Rename a.txt to b.txt.", workdir: dir
      });
      return { status: result.status, output: result.output, toolsUsed: result.toolsUsed, toolCalls: result.toolCalls, toolFailures: result.toolFailures, moved: existsSync(join(dir, "b.txt")) && !existsSync(join(dir, "a.txt")), requests: main.length };
    };
    const off = await outcome("eager");
    const on = await outcome("deferred");
    expect(off).toMatchObject({ status: "completed", toolsUsed: ["file_move"], toolFailures: 0, moved: true });
    expect(on).toEqual(off);
  });

  it("(c) with the option absent, the request is byte-identical to deferred; with eager it carries no defer_loading", async () => {
    const absent = await firstRequest();
    const deferred = await firstRequest("deferred");
    const eager = await firstRequest("eager");
    expect(JSON.stringify(absent)).toBe(JSON.stringify(deferred));
    expect(JSON.stringify(eager)).not.toContain("defer_loading");
  });

  it("deferRarelyUsedTools leaves other tools and host-supplied tools of a built-in's name alone, and does not change its input", async () => {
    const { deferRarelyUsedTools, DEFERRED_BUILT_IN_TOOLS } = await import("./defer-tools.js");
    expect([...DEFERRED_BUILT_IN_TOOLS].sort()).toEqual([...DEFERRED].sort());
    const make = (name: string) => ({ name, description: name, inputSchema: { type: "object" as const }, execute: async () => "" });
    const tools = [make("shell"), make("web_search"), make("fetch_url"), make("my_tool"), make("file_move"), make("file_delete")];
    const out = deferRarelyUsedTools(tools, ["file_move"]);
    expect(out.map((tool) => [tool.name, (tool as { deferLoading?: boolean }).deferLoading])).toEqual([
      ["shell", undefined], ["web_search", undefined], ["fetch_url", undefined], ["my_tool", undefined], ["file_move", undefined], ["file_delete", true]
    ]);
    expect("deferLoading" in tools[1]!).toBe(false);
  });
});
