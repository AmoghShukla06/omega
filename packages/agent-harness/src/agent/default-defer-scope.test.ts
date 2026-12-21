// The default deferral covers exactly four rarely-used built-in tools (extract_pdf, extract_spreadsheet, file_delete,
// file_move). `fetch_url` and `web_search` stay loaded on the first request, with web search off and with it on.
// Fixture provider only, never live inference.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type ModelProvider } from "@omega/core";
import { fullProfile, longHorizonProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessAgent } from "./create-harness-agent.js";

type Body = { readonly [key: string]: unknown };
type Tool = { readonly name?: string; readonly type?: string; readonly defer_loading?: boolean };

const FOUR = ["extract_pdf", "extract_spreadsheet", "file_delete", "file_move"];

const roots: string[] = [];
const workdir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "harness-defer-scope-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function route() {
  const main: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    if (((body["tools"] ?? []) as Tool[]).some((tool) => tool.name === "file_read")) main.push(body);
    return Response.json({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 20 } });
  }) as unknown as typeof fetch;
  const inner = new AnthropicMessagesProvider({ id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x", fetch: fetchImpl });
  const provider = new Proxy(inner, {
    get(target, property) {
      if (property === "stream") return undefined;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has: (target, property) => property !== "stream" && Reflect.has(target, property)
  }) as ModelProvider;
  return { main, provider };
}

async function firstTools(profile: HarnessProfile): Promise<Tool[]> {
  const { main, provider } = route();
  const result = await createHarnessAgent({ profile, provider, env: {}, sandboxKind: "local" }).runTask({ taskId: "defer-scope", goal: "Reply Done.", workdir: workdir() });
  expect(result.status).toBe("completed");
  return (main[0]!["tools"] ?? []) as Tool[];
}

const deferredNames = (tools: Tool[]): string[] => tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name ?? "").sort();
const find = (tools: Tool[], name: string): Tool | undefined => tools.find((tool) => tool.name === name);

describe("default deferral scope", () => {
  it("with web search off, defers exactly the four tools and keeps fetch_url loaded", async () => {
    const tools = await firstTools(fullProfile({ webSearch: false, maxTurns: 4 }));
    expect(deferredNames(tools)).toEqual(FOUR);
    expect(find(tools, "fetch_url")).toBeDefined();
    expect(find(tools, "fetch_url")?.defer_loading).toBeUndefined();
    expect(find(tools, "web_search")).toBeUndefined();
  });

  it("with web search on, defers exactly the four tools and keeps web_search and fetch_url loaded", async () => {
    const tools = await firstTools(fullProfile({ webSearch: true, maxTurns: 4 }));
    expect(deferredNames(tools)).toEqual(FOUR);
    for (const name of ["web_search", "fetch_url"]) {
      expect(find(tools, name), name).toBeDefined();
      expect(find(tools, name)?.defer_loading, name).toBeUndefined();
    }
  });

  it("the long-horizon profile defers the same four tools", async () => {
    const tools = await firstTools(longHorizonProfile({ maxTurns: 4 }));
    expect(deferredNames(tools)).toEqual(FOUR);
    for (const name of ["web_search", "fetch_url"]) expect(find(tools, name)?.defer_loading, name).toBeUndefined();
  });
});
