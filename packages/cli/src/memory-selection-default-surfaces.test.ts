import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmega, InMemoryTraceSink, type AgentSpec, type MemoryQuery, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { FileMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { setDefaultMemorySelectorSource } from "@omega/memory/machinery";
import { memoryCommand } from "./memory-command.js";
import { createWebChatServer } from "./web-command.js";

const identity = { workspaceId: "w", userId: "u", orgId: "o", sessionId: "s" };
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", orgId: "o", limit: 2 };
const directories: string[] = [];
afterEach(async () => {
  setDefaultMemorySelectorSource(undefined);
  vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function seed(store: MemoryStore, count = 12) {
  for (let index = 0; index < count; index += 1) await store.put({
    scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5
  });
  return store;
}
const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";
function spec(setting?: boolean): AgentSpec {
  return { id: "recall-agent", name: "Recall fixture", model: "host", instructions: "Answer from memory.",
    memory: { enabled: true, scopes: ["workspace"], topK: 2,
      ...(setting === undefined ? {} : { retrieval: { answerTimeSelection: setting } }) } };
}
function fixture(store: MemoryStore, setting?: boolean) {
  const trace = new InMemoryTraceSink();
  const host = functionModel({ id: "host", respond: (request) => isSelection(request) ? { content: "[m12] [m1]" } : "answer" });
  const agent = spec(setting);
  const app = createOmega({ providers: [host], memory: store, trace, agents: [agent], defaultAgent: agent.id });
  return { app };
}

// CLI owns these cross-surface checks: core tests must not import its dependent package's internals.
describe("direct surfaces stay default-off and byte-identical", () => {
  it("pins reviewed CLI search and web lookup source bytes", async () => {
    // Guards one behaviour: CLI `memory search` and the web GET /api/memory lookup run without answer-time selection.
    // Reviewed on the tree: memorySearch calls store.search(queryInput) with one argument (in multi-tenant
    // tenancy, the memoryCallerQuery copy of it) and no selection; the `search` dispatch only adds the
    // selector aliases; GET /api/memory calls handleMemory -> memory.list(). The pin hashes those four spans, cut by
    // their own opening line and closing brace, so an edit elsewhere in either file (another subcommand, an import)
    // leaves it green, while an edit to a span fails here and the span is reviewed again and re-pinned.
    // brief: "Narrow the pin to the bytes the test means to guard (the reviewed search and lookup functions:
    // extract their source text by function boundaries, hash only that)". The whole-file sha it replaces was stale.
    // The integration cases below enforce that neither surface invokes the configured selector.
    const span = (file: string, text: string, opener: string): string => {
      const start = text.indexOf(opener);
      expect(start, `${file}: ${opener}`).toBeGreaterThanOrEqual(0);
      expect(text.indexOf(opener, start + 1), `${file}: ${opener} opens one span`).toBe(-1);
      const indent = text.slice(text.lastIndexOf("\n", start) + 1, start);
      const close = text.indexOf(`\n${indent}}\n`, start);
      expect(close, `${file}: ${opener} closes`).toBeGreaterThan(start);
      return text.slice(start, close + indent.length + 3);
    };
    const pinned: Record<string, string> = {
      "memory-command.ts: if (command === \"search\") {": "39dca63d4ffa09a390754df5859a3ef7d9d43f6cbc3c939c0fa0e89f41725af7",
      "memory-command.ts: async function memorySearch(": "452850804936744244bc5a0a99019c2b7d69f95c81d4f2553c542ec998a792c4",
      "web-command.ts: if (req.method === \"GET\" && url.pathname === \"/api/memory\") {": "681281945011b892689a21f5d70822c38c2dbe9f371b08c8abc652169f589ee1",
      "web-command.ts: async function handleMemory(": "952c52f83702365afc06eca634c062b4bff55116ce4d19de9cb0240bbe8572b1"
    };
    const actual: Record<string, string> = {};
    for (const file of ["memory-command.ts", "web-command.ts"]) {
      const text = (await readFile(new URL(`./${file}`, import.meta.url))).toString("utf8");
      expect(text, file).not.toMatch(/answerTimeSelection|MemorySelector|memory-selection|omega-memory-selector/);
      for (const key of Object.keys(pinned).filter((name) => name.startsWith(`${file}: `))) {
        actual[key] = createHash("sha256").update(span(file, text, key.slice(file.length + 2))).digest("hex");
      }
    }
    expect(actual).toEqual(pinned);
  });

  it.each([false, true])("CLI search and GET /api/memory keep their bytes with setting %s", async (setting) => {
    // Cross-surface integration fixtures: only fake providers and loopback HTTP; no vendor resolution.
    // Imports are collected above so cold module transformation does not consume the first case's timeout.
    const directory = await mkdtemp(join(tmpdir(), "agent-recall-surfaces-")); directories.push(directory);
    const storePath = join(directory, "memory.json");
    const select = vi.fn(async () => ({ text: "[m12] [m1]" }));
    setDefaultMemorySelectorSource(() => ({ select }));
    const store = await seed(new FileMemoryStore(storePath, { embedder: null, lexical: false }));
    const cli = async () => {
      const chunks: string[] = [];
      expect(await memoryCommand(["search", "--store", storePath, "--query", query.text, "--scope", "workspace", "--workspace-id", "w", "--org-id", "o", "--limit", "2", "--json"],
        { stdout: { write: (chunk: string) => { chunks.push(chunk); } }, stdin: (async function* () {})() })).toBe(0);
      return chunks.join("");
    };
    const before = await cli();
    const { app } = fixture(store, setting); await app.run(query.text, identity);
    expect(await cli()).toBe(before);
    const provider = functionModel({ id: "host", respond: () => { throw new Error("lookup must never call a provider"); } });
    const pages: string[] = []; const html: string[] = [];
    for (const agentSpec of [spec(), spec(setting)]) {
      const server = await createWebChatServer({ provider, memory: store, agentSpec, toolSelection: "none", workspace: directory, env: {} });
      try {
        const response = await fetch(`${server.url}/api/memory`, { headers: { cookie: server.cookie } }); expect(response.status).toBe(200); pages.push(await response.text());
        html.push(await (await fetch(`${server.url}/`)).text());
      } finally { await server.close(); }
    }
    expect(pages[1]).toBe(pages[0]);
    // GET / sends a fresh Content-Security-Policy nonce with each page, so the two pages compare with it normalised.
    const withoutNonce = (page: string | undefined): string | undefined => page?.replace(/ nonce="[A-Za-z0-9+/=]+"/g, ' nonce="<nonce>"').replace(/const API_PREFIX = "\/api\/s\/[A-Za-z0-9_-]+";/g, 'const API_PREFIX = "/api/s/<prefix>";');
    expect(withoutNonce(html[1])).toBe(withoutNonce(html[0]));
    expect(provider.calls).toBe(0); expect(select).not.toHaveBeenCalled();
  });
});
