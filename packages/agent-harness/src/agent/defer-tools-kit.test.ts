// toolLoading "deferred" on the route the H2H kit builds: core's AnthropicMessagesProvider with a baseUrl that is not
// Anthropic's API (the relay slot) and no toolChoiceControls, wrapped by withVendorToolChoiceNoneRecovery and
// createRetryingModelProvider, then handed to createHarnessAgent with a fullProfile. On such a route core sends deferred
// tools as plain tools unless the request asks for tool search, so the profile option did nothing there. Asking for the
// server's tool search (the first version of this option) is refused by the relay, which takes no server tool type, so the
// harness searches on its own side there: see defer-tools-client-search.test.ts. What is pinned here is the kit route's
// request 1 and that a deferred tool still runs.
//   (a) request 1 leaves the deferred built-ins out and keeps the custom tool_search, with no server tool type;
//   (b) a scripted call to a deferred tool still runs, with the same result as eager;
//   (c) eager or absent is byte-identical to before;
//   (d) a model without tool search gets plain tools: no defer_loading, no tool_search entry;
//   (e) fullProfile forwards toolLoading.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, createRetryingModelProvider, withVendorToolChoiceNoneRecovery, type ModelProvider } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, type HarnessProfile } from "./profiles.js";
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

/** The kit's provider: a relay baseUrl, no toolChoiceControls, wrapped as the kit wraps it; streaming hidden so the scripted replies are used. */
function kitProvider(fetchImpl: typeof fetch, model = "claude-sonnet-4-5"): ModelProvider {
  const inner = new AnthropicMessagesProvider({
    id: `anthropic:${model}`, model, authMode: "apiKey", token: () => "sk-ant-api03-x", baseUrl: "https://relay.example.test/slot-1", fetch: fetchImpl
  });
  const wrapped = createRetryingModelProvider(withVendorToolChoiceNoneRecovery("anthropic", inner));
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
  fullProfile({ webSearch: false, maxTurns: 6, ...(toolLoading !== undefined ? { toolLoading } : {}) });

async function firstRequest(toolLoading?: "eager" | "deferred", model?: string): Promise<Body> {
  const { fetchImpl, main } = scripted(() => undefined);
  const result = await createHarnessAgent({ profile: profile(toolLoading), provider: kitProvider(fetchImpl, model), env: {}, sandboxKind: "local" }).runTask({
    taskId: "kit-first", goal: "Reply Done.", workdir: workdir()
  });
  expect(result.status).toBe("completed");
  expect(main.length).toBeGreaterThanOrEqual(1);
  return main[0]!;
}

describe("toolLoading: deferred on the kit route", () => {
  it("(e) fullProfile forwards toolLoading", () => {
    expect(fullProfile({ toolLoading: "deferred" }).toolLoading).toBe("deferred");
    expect(fullProfile().toolLoading).toBeUndefined();
  });

  it("(a) request 1 on the kit route leaves the deferred built-ins out and keeps the custom tool_search: the relay refuses a server search tool", async () => {
    const body = await firstRequest("deferred");
    const tools = (body["tools"] ?? []) as Tool[];
    const names = tools.map((tool) => tool.name);
    console.info(`kit route, deferred, request 1 tools: ${names.join(", ")}`);
    for (const name of DEFERRED) expect(names, name).not.toContain(name);
    expect(tools.filter((tool) => typeof tool.type === "string" && String(tool.type).startsWith("tool_search_tool_"))).toHaveLength(0);
    expect(JSON.stringify(tools)).not.toContain("defer_loading");
    expect(tools.filter((tool) => tool.name === "tool_search")).toHaveLength(1);
    for (const name of CORE_LOOP) expect(names, name).toContain(name);
  });

  it("(b) a deferred tool the model calls still runs, and the run ends as it does with eager", async () => {
    const outcome = async (toolLoading: "eager" | "deferred") => {
      const dir = workdir();
      writeFileSync(join(dir, "a.txt"), "hello");
      const { fetchImpl } = scripted((turn) => (turn === 1 ? { name: "file_move", input: { from: "a.txt", to: "b.txt" } } : undefined));
      const result = await createHarnessAgent({ profile: profile(toolLoading), provider: kitProvider(fetchImpl), env: {}, sandboxKind: "local" }).runTask({
        taskId: `kit-run-${toolLoading}`, goal: "Rename a.txt to b.txt.", workdir: dir
      });
      return { status: result.status, output: result.output, toolsUsed: result.toolsUsed, toolFailures: result.toolFailures, moved: existsSync(join(dir, "b.txt")) && !existsSync(join(dir, "a.txt")) };
    };
    const off = await outcome("eager");
    const on = await outcome("deferred");
    expect(off).toMatchObject({ status: "completed", toolsUsed: ["file_move"], toolFailures: 0, moved: true });
    expect(on).toEqual(off);
  });

  it("(c) absent is byte-identical to deferred; eager sends no defer_loading and no tool search", async () => {
    const absent = await firstRequest();
    const deferred = await firstRequest("deferred");
    const eager = await firstRequest("eager");
    expect(JSON.stringify(absent)).toBe(JSON.stringify(deferred));
    expect(JSON.stringify(eager)).not.toContain("defer_loading");
    expect(JSON.stringify(eager)).not.toContain("tool_search_tool");
  });

  it("(d) a model without tool search is sent plain tools: no defer_loading, no tool_search entry", async () => {
    const body = await firstRequest("deferred", "claude-3-5-haiku-20241022");
    expect(JSON.stringify(body["tools"])).not.toContain("defer_loading");
    expect(JSON.stringify(body["tools"])).not.toContain("tool_search_tool");
  });
});
