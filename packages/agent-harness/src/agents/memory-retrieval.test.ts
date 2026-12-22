// NOT_RUN in this lane. Cloud qualification required on RC1 and the lane head.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, MemoryEmbedder, MemoryEmbeddingKind, MemoryRecord, ModelRequest } from "@omega/core";
import type { CreateOmegaAgentOptions, OmegaAgentEvent, OmegaAgentMemoryOptions, OmegaAgentMemoryRetrievalOptions } from "./types.js";

// Before product imports, including undici: its TCP connector reaches this same net.Socket boundary.
const network = await vi.hoisted(async () => {
  const net = (await import("node:net")).default, dns = (await import("node:dns")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const attempts: string[] = [], undo: Array<() => void> = [];
  let controls = 0, controlling = false;
  const local = (host: unknown) => typeof host === "string" && ["localhost", "127.0.0.1", "::1"].includes(host);
  const check = (host: unknown, port: unknown) => {
    if (local(host)) return;
    const destination = `${String(host)}:${String(port ?? "dns")}`;
    if (controlling) { controls++; } else { attempts.push(destination); }
    console.error(JSON.stringify({ guard: "t1-retrieval", kind: controlling ? "refusal-control" : "refused", destination, attempts: attempts.length }));
    throw new Error("T1_EGRESS_REFUSED");
  };
  const patch = (object: object, name: string, wrap: (original: Function) => Function) => {
    const target = object as Record<string, Function>, original = target[name];
    if (!original) return;
    target[name] = wrap(original); undo.push(() => { target[name] = original; });
  };
  patch(net.Socket.prototype, "connect", (original) => function (this: unknown, ...args: unknown[]) {
    const normalized = (Array.isArray(args[0]) ? args[0] : args) as unknown[];
    const first = normalized[0] as { host?: string; port?: number; path?: string } | number | string;
    if (typeof first === "string" || (typeof first === "object" && first?.path)) throw new Error("T1_IPC_REFUSED");
    check(typeof first === "object" ? first?.host ?? "localhost" : typeof normalized[1] === "string" ? normalized[1] : "localhost", typeof first === "object" ? first?.port : first);
    return original.apply(this, args);
  });
  for (const object of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
      patch(object, name, (original) => function (this: unknown, host: unknown, ...args: unknown[]) { check(host, "dns"); return original.call(this, host, ...args); });
    }
  }
  syncBuiltinESMExports();
  return { attempts, net, dns, get controls() { return controls; },
    control(work: () => void) { controlling = true; try { work(); } finally { controlling = false; } },
    restore() { undo.reverse().forEach((restore) => restore()); syncBuiltinESMExports(); } };
});
import { defaultMemoryEmbedderSourceInstalled, setDefaultMemoryEmbedderSource } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent, createOmegaAgentMemoryGate } from "./index.js";
import { MemoryScopeStore, memoryScopePaths, resolveMemoryOptions } from "./memory.js";
import { assertRetrievalFeatureBudget, checkRetrievalFeatures, memoizedEmbedder, resolveMemoryRetrieval, searchable, STORE_OPTIONS } from "./memory-retrieval.js";
import { sessionPaths } from "./session-store.js";
import { parseStoredSession } from "./session-schema.js";
import * as workspaceIO from "./workspace.js";
import * as providerResolution from "../agent/provider.js";
import * as skillLoader from "./skills.js";

const dirs: string[] = [];
let operation = 0;
const gate = createOmegaAgentMemoryGate(["project", "other"].map((scope) => ({ scope, sessionId: "alpha", rights: ["read", "write"] as const })));
afterEach(async () => {
  setDefaultMemoryEmbedderSource(undefined); vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  expect(network.attempts).toEqual([]);
});
afterAll(() => { console.error(JSON.stringify({ guard: "t1-retrieval", controls: network.controls, attempts: network.attempts.length })); network.restore(); });
async function workspace() { const root = await realpath(await mkdtemp(path.join(tmpdir(), "t1-retrieval-"))); dirs.push(root); return root; }
const refuse = (): never => { throw new Error("corrupt"); };
const record = (id: string, content: string): MemoryRecord => ({ id, content, scope: "workspace", workspaceId: "omega-agents:project", kind: "semantic",
  importance: 0.5, tags: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", metadata: { omegaAgents: { sessionId: "alpha" } } });
const fixture = [record("fruit", "Citrus grows in orchards."), record("pet", "Canines enjoy fetching sticks.")];
const semantic = (id = "test-space-A") => ({ id, embed: vi.fn((text: string, _kind?: MemoryEmbeddingKind) => /Canines|puppy/i.test(text) ? [1, 0] : [0, 1]) });
const resolved = (embedder: MemoryEmbedder) => resolveMemoryRetrieval({ embedder })!;
const options = (extra: Partial<OmegaAgentMemoryOptions> = {}): OmegaAgentMemoryOptions => ({ scope: "project", gate, ...extra });
async function scope(root: string, extra: Partial<OmegaAgentMemoryOptions> = {}) { return MemoryScopeStore.open(root, resolveMemoryOptions(options(extra))!, "alpha"); }
type Batteries = Pick<CreateOmegaAgentOptions, "context" | "durableApprovals" | "delegation" | "handoffs" | "maxTokens" | "skills" | "mcp" | "sandbox">;
async function run(root: string, args: JsonObject, extra: Partial<OmegaAgentMemoryOptions> = {}, name = "memory_recall", batteries: Batteries = {}) {
  const seen: string[] = [], events: OmegaAgentEvent[] = [], callId = `retrieval-${++operation}`;
  const respond = vi.fn((request: ModelRequest, { call: n }: { call: number }) => {
    if (n === 1) return { toolCalls: [{ id: callId, name, arguments: args }] };
    seen.push(String(request.messages.find((m) => m.role === "tool" && m.toolCallId === callId)?.content ?? "")); return "done";
  });
  const provider = functionModel({ respond }), generate = vi.spyOn(provider, "generate");
  const handle = await createOmegaAgent({ ...batteries, provider, workspaceRoot: root, memory: options(extra), approval: () => true });
  try { for await (const event of handle.stream({ task: "use memory", sessionId: "alpha" })) events.push(event); }
  finally { await handle.close(); }
  expect(generate).toHaveBeenCalled(); expect(respond).toHaveBeenCalled(); expect(provider.calls).toBeGreaterThan(0);
  return { seen: seen[0]!, events, capabilities: handle.capabilities };
}

const validationMessage = "memory.retrieval requires only an embedder with a non-empty id and embed(), optional embedMany(), and an optional finite positive embeddingWeight";
const featureFixture = (id: string, scopeName = "project", rest: JsonObject = {}, auto = false): JsonObject => ({ ...rest, memory: { scope: scopeName, ...(auto ? { auto: true } : {}), retrieval: { embedderId: id } } });
const boundaryId = (seed = "", scopeName = "project", rest: JsonObject = {}, auto = false) => seed + "a".repeat(4096 - JSON.stringify(featureFixture(seed, scopeName, rest, auto)).length);
const combined: Batteries = { context: { compaction: true, offload: true }, durableApprovals: true,
  delegation: { subagents: [{ name: "helper", description: "inspects", instructions: "inspect" }] } };
const combinedFeatures: JsonObject = { compaction: {}, offload: {}, decisions: { delegatedApprovals: "suspend" }, delegation: { subagents: ["helper"] } };

describe("opt-in memory retrieval (T1-M1; provider-free)", () => {
  it("708 control: refuses before native socket/DNS and permits a loopback round-trip", async () => {
    const socket = new network.net.Socket();
    try { network.control(() => expect(() => socket.connect({ host: "192.0.2.1", port: 9 })).toThrow("T1_EGRESS_REFUSED")); } finally { socket.destroy(); }
    network.control(() => expect(() => network.dns.lookup("egress-control.invalid", () => {})).toThrow("T1_EGRESS_REFUSED"));
    const server = network.net.createServer((peer) => peer.end("local"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("missing address");
      const text = await new Promise<string>((resolve, reject) => {
        const client = network.net.connect(address.port, "127.0.0.1"); let data = "";
        client.on("data", (part) => { data += String(part); }); client.on("end", () => resolve(data)); client.on("error", reject);
      });
      expect(text).toBe("local"); expect(network.controls).toBe(2);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("1 default path keeps the pinned lexical fixture, memory event and session feature shape", async () => {
    expect(STORE_OPTIONS).toEqual({ embedder: null, selector: null, graph: false });
    const store = await searchable(fixture, refuse);
    const rows = await store.search({ text: "Citrus orchards", scopes: ["workspace"], workspaceId: "omega-agents:project", limit: 1 });
    expect(rows.map(({ record: row }) => [row.id, row.content])).toEqual([["fruit", fixture[0]!.content]]);
    const root = await workspace(), disk = await scope(root);
    const id = await disk.remember(fixture[0]!.content, [], "alpha", undefined);
    const result = await run(root, { query: "Citrus orchards", limit: 1 });
    expect(JSON.parse(result.seen).results.map((r: { id: string; content: string }) => [r.id, r.content])).toEqual([[id, fixture[0]!.content]]);
    expect(result.events.filter((e) => e.type === "memory")).toEqual([{ type: "memory", action: "recall", scope: "project", sessionId: "alpha", allowed: true, reason: "session alpha holds read on memory scope project", ids: [id] }]);
    const state = JSON.parse(await readFile(sessionPaths(root, "alpha").state, "utf8"));
    expect(state.config.features).toEqual({ memory: { scope: "project" } });
    expect(result.capabilities.find((c) => c.name === "shell and network tools")?.detail).toBe("No host commands, inherited environment or web lookup tool; a shell exists only as the sandboxed shell below, and pages are reached only through the browser row below. The explicitly selected model (and a configured MCP server process) may use network.");
    expect(result.capabilities.find((c) => c.name === "long-term memory")?.detail).not.toContain("embedder");
    // Entire state/capability bytes are additionally compared by the paired cloud golden driver.
  });

  it("2 uses an installed process default for semantic recall and stays lexical without one", async () => {
    const host = semantic(), source = vi.fn(() => host); setDefaultMemoryEmbedderSource(source);
    const root = await workspace(), disk = await scope(root);
    await disk.remember(fixture[0]!.content, [], "alpha", undefined);
    const id = await disk.remember(fixture[1]!.content, [], "alpha", undefined);
    expect(host.embed).not.toHaveBeenCalled(); // writes never embed
    expect((await disk.recall("puppy", 1, 2000)).map((row) => row.id)).toEqual([id]);
    await disk.recall("puppy", 1, 2000);
    // Two recalls over two records embed each record once: the scope's memo holds the default's document vectors.
    expect(host.embed.mock.calls.filter(([, kind]) => kind === "document")).toHaveLength(2);
    expect(host.embed.mock.calls.filter(([, kind]) => kind === "query")).toHaveLength(2);
    const result = await run(root, { query: "puppy", limit: 1 });
    expect(JSON.parse(result.seen).results[0].id).toBe(id);
    expect(host.embed).toHaveBeenCalledWith("puppy", "query");
    expect(source).toHaveBeenCalledOnce();
    const state = JSON.parse(await readFile(sessionPaths(root, "alpha").state, "utf8"));
    expect(state.config.features).toEqual({ memory: { scope: "project" } }); // the default never pins the session to an embedder

    setDefaultMemoryEmbedderSource(undefined);
    const lexicalRoot = await workspace(), lexical = await scope(lexicalRoot);
    const lexicalId = await lexical.remember(fixture[1]!.content, [], "alpha", undefined);
    const lexicalResult = await run(lexicalRoot, { query: "puppy", limit: 1 });
    expect(JSON.parse(lexicalResult.seen).results.map((row: { id: string }) => row.id)).not.toContain(lexicalId);
  });

  it("3 the public battery finds a zero-overlap paraphrase only with the injected leg", async () => {
    const root = await workspace(), disk = await scope(root);
    await disk.remember(fixture[0]!.content, [], "alpha", undefined);
    const pet = await disk.remember(fixture[1]!.content, [], "alpha", undefined);
    const lexical = JSON.parse((await run(root, { query: "puppy", limit: 1 })).seen).results;
    expect(lexical.map((r: { id: string }) => r.id)).not.toContain(pet);
    // The semantic arm uses its own workspace/session, never deleting or rewriting lexical history.
    const semanticRoot = await workspace(), semanticDisk = await scope(semanticRoot);
    await semanticDisk.remember(fixture[0]!.content, [], "alpha", undefined);
    const semanticPet = await semanticDisk.remember(fixture[1]!.content, [], "alpha", undefined);
    const host = semantic(), result = await run(semanticRoot, { query: "puppy", limit: 1 }, { retrieval: { embedder: host } });
    expect(JSON.parse(result.seen).results[0].id).toBe(semanticPet); expect(host.embed).toHaveBeenCalledWith("puppy", "query");
    expect(host.embed.mock.calls.some(([, kind]) => kind === "document")).toBe(true);
    expect(result.capabilities.find((c) => c.name === "long-term memory")?.detail).toContain('injected embedder "test-space-A"');
    expect(result.capabilities.find((c) => c.name === "shell and network tools")?.detail).toContain("and a configured memory embedder");
  });

  it("4 memo keeps document vectors across fresh recalls, never query vectors or cross-store vectors", async () => {
    const root = await workspace(), host = semantic(), disk = await scope(root, { retrieval: { embedder: host } });
    await disk.remember(fixture[0]!.content, [], "alpha", undefined); await disk.remember(fixture[1]!.content, [], "alpha", undefined);
    expect(host.embed).not.toHaveBeenCalled();
    await Promise.all([disk.recall("puppy", 1, 2000), disk.recall("puppy", 1, 2000)]); await disk.recall("puppy", 1, 2000);
    expect(host.embed.mock.calls.filter(([, kind]) => kind === "document")).toHaveLength(2);
    expect(host.embed.mock.calls.filter(([, kind]) => kind === "query")).toHaveLength(3);
    const second = await scope(root, { retrieval: { embedder: host } }); await second.recall("puppy", 1, 2000);
    expect(host.embed.mock.calls.filter(([, kind]) => kind === "document")).toHaveLength(4);
  });

  it("4 memo batches only misses, retries degraded entries and bounds its document LRU", async () => {
    let degraded = true;
    const host = { id: "batch", embed: vi.fn(() => [1, 0]), embedMany: vi.fn(async (texts: readonly string[], kind?: MemoryEmbeddingKind) => texts.map((text) => ({ vector: [1, 0], degraded: kind === "document" && text === "b" && degraded }))) };
    const memo = memoizedEmbedder(resolved(host).embedder, 2);
    await memo.embedMany!(["a", "b"], "document"); degraded = false;
    await memo.embedMany!(["a", "b"], "document"); await memo.embedMany!(["a", "b"], "document");
    expect(host.embedMany.mock.calls).toEqual([[["a", "b"], "document"], [["b"], "document"]]); expect(host.embed).not.toHaveBeenCalled();
    await memo.embedMany!(["c"], "document"); await memo.embedMany!(["a"], "document");
    expect(host.embedMany.mock.calls.at(-1)).toEqual([["a"], "document"]);
    await memo.embedMany!(["b"], "document"); expect(host.embedMany.mock.calls.at(-1)).toEqual([["b"], "document"]);
    const query = await memo.embedMany!(["b"], "query"); query[0]!.vector[0] = 99;
    expect(host.embedMany.mock.calls.at(-1)).toEqual([["b"], "query"]);
    const cached = await memo.embedMany!(["b"], "document"); cached[0]!.vector[0] = 99;
    expect((await memo.embedMany!(["b"], "document"))[0]!.vector).toEqual([1, 0]);
  });

  it("4 falls back to embed on a malformed batch length, preserves kinds and does not poison after throws", async () => {
    const host = { id: "fallback", embed: vi.fn(() => [1, 0]), embedMany: vi.fn(async () => []) };
    const memo = memoizedEmbedder(resolved(host).embedder, 1);
    await memo.embedMany!(["a"], "document"); expect(host.embed).toHaveBeenCalledWith("a", "document");
    await memo.embed("a", "query"); expect(host.embed).toHaveBeenCalledWith("a", "query");
    host.embedMany.mockRejectedValueOnce(new Error("private-path"));
    await expect(memo.embed("b", "document")).rejects.toMatchObject({ code: "MEMORY_EMBEDDING_FAILED" });
    await memo.embed("b", "document"); expect(host.embed).toHaveBeenCalledWith("b", "document");
  });

  it("4 captures the receiver and methods, and refuses a changed vector-space id", async () => {
    const host = { id: "stable", vector: [1, 0], embed: vi.fn(function (this: { vector: number[] }) { return this.vector; }) };
    const memo = memoizedEmbedder(resolved(host).embedder, 2), captured = host.embed;
    expect(await memo.embed("record", "document")).toEqual([1, 0]); expect(captured).toHaveBeenCalledWith("record", "document");
    host.embed = vi.fn(() => [0, 1]);
    expect(await memo.embed("query", "query")).toEqual([1, 0]); expect(host.embed).not.toHaveBeenCalled();
    host.id = "different-space"; await expect(memo.embed("query", "query")).rejects.toMatchObject({ code: "MEMORY_EMBEDDING_FAILED" });
  });

  it("5 rejects invalid options before any scripted model call without echoing values", async () => {
    const root = await workspace(), host = semantic(), respond = vi.fn(() => "never"), provider = functionModel({ respond });
    const invalid: unknown[] = [null, [], {}, { embedder: {} }, { embedder: { embed: host.embed } }, { embedder: { id: "", embed: host.embed } },
      { embedder: { id: "  ", embed: host.embed } }, { embedder: { id: "x", embed: 1 } }, { embedder: { ...host, embedMany: 1 } },
      ...[0, -1, NaN, Infinity, -Infinity, null, "1"].map((embeddingWeight) => ({ embedder: host, embeddingWeight })), { embedder: host, privatePath: root }];
    for (const retrieval of invalid) {
      await expect(createOmegaAgent({ provider, workspaceRoot: root, memory: options({ retrieval: retrieval as OmegaAgentMemoryRetrievalOptions }) })).rejects.toThrow(/^memory\.retrieval requires only/);
    }
    expect(provider.calls).toBe(0); expect(respond).not.toHaveBeenCalled(); expect(host.embed).not.toHaveBeenCalled();
    expect(resolved(host).embeddingWeight).toBe(120);
  });

  it.each([false, true])("5 SOL-01 rejects escaped and combined feature overflow before workspace, skill reads or provider resolution (auto=%s)", async (auto) => {
    const root = "/t1-not-read", scopeName = "s".repeat(64), respond = vi.fn(() => "never"), provider = functionModel({ respond });
    const generate = vi.spyOn(provider, "generate").mockRejectedValue(new Error("unexpected dispatch"));
    const workspaceRead = vi.spyOn(workspaceIO, "resolveWorkspace").mockRejectedValue(new Error("unexpected workspace"));
    const skillsRead = vi.spyOn(skillLoader, "loadSkills").mockRejectedValue(new Error("unexpected skill read"));
    const providerResolve = vi.spyOn(providerResolution, "resolveModelProvider").mockImplementation(() => { throw new Error("unexpected provider"); });
    const shell = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false, cancelled: false }));
    const cases: Array<{ batteries: Batteries; rest: JsonObject }> = [
      { batteries: {}, rest: {} }, { batteries: combined, rest: combinedFeatures },
      { batteries: { maxTokens: 100 }, rest: { budgets: {} } },
      { batteries: { handoffs: { specialists: [{ name: "target", description: "inspect", instructions: "inspect" }] } },
        rest: { handoffs: { specialists: ["target"], definition: "0".repeat(64) } } },
      { batteries: { skills: { directories: [root], use: ["selected"] } }, rest: { skills: { use: ["selected"] } } },
      { batteries: { skills: { directories: [root] } }, rest: { skills: { use: Array<string>(32).fill("x".repeat(64)) } } },
      { batteries: { mcp: { servers: [{ name: "local", command: "/never-start", readOnlyTools: ['read"\\'] }] }, durableApprovals: true },
        rest: { mcp: { servers: ["local"] }, decisions: { readOnlyTools: { local: ['read"\\'] } } } },
      { batteries: { sandbox: { backend: { kind: "test", networkDisabled: true, description: "test", run: shell }, outputDir: "out" } },
        rest: { sandbox: { backend: "test", outputDir: "out" } } }
    ];
    for (const { batteries, rest } of cases) {
      const id = boundaryId('"\\\n\u0000'.repeat(32), scopeName, rest, auto), host = semantic(id);
      const memory = options({ scope: scopeName, auto, retrieval: { embedder: host } });
      expect(JSON.stringify(featureFixture(id, scopeName, rest, auto))).toHaveLength(4096);
      expect(() => assertRetrievalFeatureBudget(resolveMemoryOptions(memory), { ...batteries, provider, workspaceRoot: root })).not.toThrow();
      host.id += "a";
      expect(JSON.stringify(featureFixture(host.id, scopeName, rest, auto))).toHaveLength(4097);
      for (const selection of [{ provider }, { model: "not-resolved" }]) {
        await expect(createOmegaAgent({ ...batteries, ...selection, workspaceRoot: root, memory })).rejects.toMatchObject({ message: validationMessage });
      }
      expect(host.embed).not.toHaveBeenCalled();
    }
    for (const id of ["a".repeat(4096), '"'.repeat(2048), "\u0000".repeat(700)]) {
      const host = semantic(id);
      expect(() => resolved(host)).toThrow(new Error(validationMessage));
      await expect(createOmegaAgent({ provider, workspaceRoot: root, memory: options({ retrieval: { embedder: host } }) })).rejects.toMatchObject({ message: validationMessage });
      expect(host.embed).not.toHaveBeenCalled();
    }
    expect(workspaceRead).not.toHaveBeenCalled(); expect(skillsRead).not.toHaveBeenCalled(); expect(providerResolve).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled(); expect(respond).not.toHaveBeenCalled(); expect(provider.calls).toBe(0); expect(shell).not.toHaveBeenCalled();
    const tooLarge = featureFixture("a".repeat(4096));
    expect(() => checkRetrievalFeatures(tooLarge, resolved(semantic()))).toThrow(new Error(validationMessage));
    expect(checkRetrievalFeatures(tooLarge)).toBe(tooLarge); // no change to the absent-retrieval path
  });

  it.each(["", '"\\\n\u0000'.repeat(32), "\u{1d11e}".repeat(32)])("9 SOL-01 accepted JSON boundary survives a named-session round trip (seed %j)", async (seed) => {
    for (const [batteries, rest, scopeName] of [[{}, {}, "project"], [combined, combinedFeatures, "s".repeat(64)]] as const) {
      const root = await workspace(), host = semantic(boundaryId(seed, scopeName, rest));
      const memory = { scope: scopeName, gate: createOmegaAgentMemoryGate([{ scope: scopeName, sessionId: "alpha", rights: ["read", "write"] }]), retrieval: { embedder: host } };
      const disk = await scope(root, memory), id = await disk.remember(fixture[1]!.content, [], "alpha", undefined);
      for (let turn = 0; turn < 2; turn++) {
        const result = await run(root, { query: "puppy", limit: 1 }, memory, "memory_recall", batteries);
        expect(JSON.parse(result.seen).results[0].id).toBe(id);
        const stored = JSON.parse(await readFile(sessionPaths(root, "alpha").state, "utf8"));
        expect(JSON.stringify(stored.config.features)).toHaveLength(4096);
        expect(parseStoredSession(stored, { maxMessages: 400, maxTodoItems: 20 }).config.features).toEqual(featureFixture(host.id, scopeName, rest));
      }
      expect(host.embed).toHaveBeenCalledWith("puppy", "query");
      expect(host.embed.mock.calls.filter(([, kind]) => kind === "document")).toHaveLength(2);
    }
  });

  it("6 recall failures disclose only a fixed code; open and writes never embed", async () => {
    const root = await workspace(), host = { id: "throws", embed: vi.fn(() => { throw Object.assign(new Error(root), { code: root, name: root }); }) };
    const disk = await scope(root, { retrieval: { embedder: host } }); await disk.remember("durable note", [], "alpha", undefined);
    expect(host.embed).not.toHaveBeenCalled();
    const result = await run(root, { query: "note" }, { retrieval: { embedder: host } });
    expect(result.seen).toContain("recall failed (MEMORY_EMBEDDING_FAILED); nothing was read or written"); expect(result.seen).not.toContain(root);
    expect(result.events.filter((e) => e.type === "memory")).toEqual([]); expect(host.embed).toHaveBeenCalled();
    const calls = host.embed.mock.calls.length; await disk.remember("another durable note", [], "alpha", undefined);
    expect(host.embed).toHaveBeenCalledTimes(calls); expect(await readFile(memoryScopePaths(root, "project").records, "utf8")).toContain("another durable note");
  });

  it("7 recall result count, 8000-character budget and record bounds remain enforced", async () => {
    const root = await workspace(), host = semantic(), retrieval = { embedder: host }, disk = await scope(root, { retrieval, maxRecordChars: 3000 });
    for (let i = 0; i < 5; i++) await disk.remember(`Canines ${i} ${"z".repeat(2900)}`, [], "alpha", undefined);
    const result = JSON.parse((await run(root, { query: "puppy" }, { retrieval, maxRecallResults: 3, maxRecordChars: 3000 })).seen).results as Array<{ content: string }>;
    expect(result).toHaveLength(3); expect(result.reduce((n, r) => n + r.content.length, 0)).toBe(8000);
    expect(result.every((r) => r.content.length <= 3000)).toBe(true);
    const limited = JSON.parse((await run(root, { query: "puppy" }, { retrieval, maxRecallResults: 2, maxRecordChars: 50 })).seen).results;
    expect(limited).toHaveLength(2); expect(limited.every((r: { content: string }) => r.content.length <= 50)).toBe(true);
    const wrote = await run(root, { content: "x".repeat(51) }, { retrieval, maxRecordChars: 50 }, "memory_remember");
    expect(wrote.seen).not.toContain('"stored":true'); expect(host.embed).toHaveBeenCalled();
  });

  it("8 two scopes do not recall or embed a sibling canary, even with the same host/id", async () => {
    const root = await workspace(), host = semantic(), retrieval = { embedder: host };
    const own = await scope(root, { retrieval }), other = await scope(root, { retrieval, scope: "other" });
    await own.remember("Canines fetch sticks", [], "alpha", undefined);
    const canary = await other.remember("SIBLING_CANARY citrus", [], "alpha", undefined);
    const recalled = await own.recall("puppy", 10, 2000);
    expect(recalled.map((r) => r.id)).not.toContain(canary); expect(JSON.stringify(host.embed.mock.calls)).not.toContain("SIBLING_CANARY");
    await other.recall("citrus", 10, 2000); expect(JSON.stringify(host.embed.mock.calls)).toContain("SIBLING_CANARY");
    expect(host.embed.mock.calls.filter(([, kind]) => kind === "document")).toHaveLength(2);
  });

  it("9 lexical sessions resume; pinned embedder A refuses B or absent retrieval without dispatch", async () => {
    const root = await workspace(); await run(root, { query: "empty" }); await run(root, { query: "empty" });
    const state = JSON.parse(await readFile(sessionPaths(root, "alpha").state, "utf8")); expect(state.config.features).toEqual({ memory: { scope: "project" } });
    const semanticRoot = await workspace(), host = semantic(); await run(semanticRoot, { query: "empty" }, { retrieval: { embedder: host } });
    const before = await readFile(sessionPaths(semanticRoot, "alpha").state, "utf8");
    expect(JSON.parse(before).config.features.memory.retrieval).toEqual({ embedderId: host.id });
    for (const extra of [{ retrieval: { embedder: semantic("B") } }, {}]) {
      const respond = vi.fn(() => "never"), provider = functionModel({ respond });
      const handle = await createOmegaAgent({ provider, workspaceRoot: semanticRoot, memory: options(extra), approval: () => true });
      try { await expect(handle.run({ task: "resume", sessionId: "alpha" })).rejects.toMatchObject({ code: "mismatch" }); }
      finally { await handle.close(); }
      expect(respond).not.toHaveBeenCalled(); expect(provider.calls).toBe(0); expect(await readFile(sessionPaths(semanticRoot, "alpha").state, "utf8")).toBe(before);
    }
    await run(semanticRoot, { query: "empty" }, { retrieval: { embedder: host, embeddingWeight: 60 } });
  });

  it("10 configured specialists still have no memory tools", async () => {
    const root = await workspace(), host = semantic(); let childCalls = 0;
    const respond = vi.fn((request: ModelRequest, { call: n }: { call: number }) => {
      if (request.agent.id !== "omega-agents-application") {
        childCalls++; expect(request.tools.map((t) => t.name)).not.toContain("memory_recall"); expect(request.tools.map((t) => t.name)).not.toContain("memory_remember"); return "child done";
      }
      return n === 1 ? { toolCalls: [{ id: "child", name: "omega_delegate", arguments: { agent: "helper", task: "inspect" } }] } : "done";
    });
    const handle = await createOmegaAgent({ provider: functionModel({ respond }), workspaceRoot: root, memory: options({ retrieval: { embedder: host } }),
      delegation: { subagents: [{ name: "helper", description: "inspects", instructions: "inspect" }] } });
    try { expect((await handle.run({ task: "delegate", sessionId: "alpha" })).status).toBe("completed"); } finally { await handle.close(); }
    expect(childCalls).toBe(1); expect(respond).toHaveBeenCalled(); expect(host.embed).not.toHaveBeenCalled();
  });

  it("11 retrieval import installs no defaults and calls no host code", async () => {
    setDefaultMemoryEmbedderSource(undefined); vi.resetModules();
    const core = await import("@omega/core"); const install = vi.spyOn(core, "setDefaultMemoryEmbedderSource");
    await import("./memory-retrieval.js");
    expect(install).not.toHaveBeenCalled(); expect(core.defaultMemoryEmbedderSourceInstalled()).toBe(false);
    expect(defaultMemoryEmbedderSourceInstalled()).toBe(false); expect(network.attempts).toEqual([]);
    // package.json and emitted public declarations are checked by the paired cloud/static receipt.
  });
});
