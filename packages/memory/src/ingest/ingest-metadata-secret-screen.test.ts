import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemorySource } from "./connector-registry.js";
import { ingestChunkedDocument, ingestMemoryConversation, ingestMemoryDocument } from "./pipeline.js";
import { ingestMemoryFeed, type MemoryPulledSource, type MemorySourcePuller } from "./source-pull.js";
import type { MemoryConnectorParse, MemorySourceConnector } from "./connector-types.js";
import type { MemoryChunk, MemoryConversation, MemoryDocument } from "./types.js";

/**
 * (a): a whole credential in a stored string field that is not the text (title, tags, document id,
 * provenance.sourceUri with its query and fragment, participant names, feed keys and titles, caller heading paths
 * and titles, HTML headings) refuses the whole call on the default ingest path: no `put`, the store unchanged, and
 * a refusal that carries the detector class and the field class only. Synthetic test keys, built by concatenation.
 */

const KEY = "AKIA" + "QZ7RTW2X9YB4MKVD";
const FRAGMENTS = [KEY, KEY.slice(4), KEY.slice(2, 14), KEY.slice(8)];
const binding = { scope: "workspace" as const, workspaceId: "w1" };

function newStore() {
  const store = new InMemoryMemoryStore({ writeGate: false });
  const put = vi.spyOn(store, "put");
  return { store, put };
}
async function snapshot(store: InMemoryMemoryStore): Promise<string> {
  return JSON.stringify(await store.list());
}
function expectValueFree(value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value, (_k, v) => (v instanceof Error ? { message: v.message, ...v } : v));
  for (const fragment of FRAGMENTS) expect(text).not.toContain(fragment);
}
async function refusal(run: () => Promise<unknown>): Promise<{ code?: string; message: string; details?: unknown }> {
  try {
    await run();
  } catch (error) {
    const e = error as { code?: string; message: string; details?: unknown };
    return { code: e.code, message: e.message, details: e.details };
  }
  throw new Error("expected the ingest to be refused");
}
const consoleCalls: unknown[][] = [];
function watchConsole(): void {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); });
  }
}
afterEach(() => { vi.restoreAllMocks(); consoleCalls.length = 0; });

function doc(overrides: Partial<MemoryDocument> = {}): MemoryDocument {
  return {
    id: "runbook",
    text: "The deploy job uploads the build every night and posts a summary to the channel.",
    binding,
    provenance: { sourceUri: "file:///runbook.md", channel: "upload", actor: "user:ana" },
    ...overrides
  };
}

async function expectRefusedWhole(run: () => Promise<unknown>, store: InMemoryMemoryStore, put: { mock: { calls: unknown[] } }): Promise<void> {
  watchConsole();
  const before = await snapshot(store);
  const result = await refusal(run);
  expect(result.code).toBe("MEMING_WRITE_BLOCKED");
  expectValueFree(result);
  expect(put.mock.calls).toHaveLength(0);
  expect(await snapshot(store)).toBe(before);
  expectValueFree(consoleCalls);
}

describe("(a): a whole secret in a stored metadata field refuses the whole ingest", () => {
  it("document title", async () => {
    const { store, put } = newStore();
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ title: KEY }), { store }), store, put);
  });

  it("document tags (each tag)", async () => {
    const { store, put } = newStore();
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ tags: ["ops", KEY] }), { store }), store, put);
  });

  it("document id", async () => {
    const { store, put } = newStore();
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ id: `runbook-${KEY}` }), { store }), store, put);
  });

  it("provenance.sourceUri query", async () => {
    const { store, put } = newStore();
    const sourceUri = `https://bucket.example.com/build.zip?X-Amz-Credential=${KEY}%2F20260101%2Fus-east-1%2Fs3&X-Amz-Expires=60`;
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ provenance: { sourceUri, channel: "upload", actor: "user:ana" } }), { store }), store, put);
  });

  it("provenance.sourceUri fragment", async () => {
    const { store, put } = newStore();
    const sourceUri = `https://wiki.example.com/runbook#${KEY}`;
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ provenance: { sourceUri, channel: "upload", actor: "user:ana" } }), { store }), store, put);
  });

  it("conversation participant name", async () => {
    const { store, put } = newStore();
    const conversation: MemoryConversation = {
      conversationId: "c1", sessionId: "s1", binding: { scope: "session", sessionId: "tenant-session" },
      participants: [{ id: "ari", name: "Ari" }, { id: "bot", name: KEY }],
      turns: [
        { turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: "Did the nightly build pass?" },
        { turnId: "t1", turnIndex: 1, speaker: "bot", role: "assistant", content: "Yes, every job passed." }
      ]
    };
    await expectRefusedWhole(() => ingestMemoryConversation(conversation, { store }), store, put);
  });

  it("a secret in the last turn refuses the whole conversation (no earlier turn is stored)", async () => {
    const { store, put } = newStore();
    const conversation: MemoryConversation = {
      conversationId: "c2", sessionId: "s1", binding: { scope: "session", sessionId: "tenant-session" },
      participants: [{ id: "ari", name: "Ari" }],
      turns: [
        { turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: "Here is the deploy note." },
        { turnId: "t1", turnIndex: 1, speaker: "ari", role: "user", content: `It signs in with ${KEY} first.` }
      ]
    };
    await expectRefusedWhole(() => ingestMemoryConversation(conversation, { store }), store, put);
  });

  function puller(items: MemoryPulledSource[]): MemorySourcePuller {
    return { id: "docs", sourceKind: "test", async *pull() { for (const item of items) yield item; } };
  }
  const clean: MemoryPulledSource = { key: "clean", source: { uri: "file:///clean.txt", text: "The nightly build passed.", mediaType: "text/plain" } };

  it("feed key: the refused document is not stored and the feed receipt is value-free", async () => {
    const { store, put } = newStore();
    watchConsole();
    const receipt = await ingestMemoryFeed(
      puller([clean, { key: KEY, source: { uri: "file:///a.txt", text: "Release notes for the week.", mediaType: "text/plain" } }]),
      { feedId: "feed", binding, actor: "user:ana" }, { store });
    expectValueFree(receipt);
    expectValueFree(consoleCalls);
    expect(receipt.failureCount).toBe(1);
    expect(receipt.documents.filter((d) => d.error !== undefined).map((d) => d.error)).toEqual([expect.stringMatching(/refused/)]);
    expectValueFree(await snapshot(store));
    expect(put.mock.calls).toHaveLength(1);
  });

  it("feed key yielded twice: the duplicate warning withholds the key", async () => {
    const { store } = newStore();
    const secretDoc = { key: KEY, source: { uri: "file:///a.txt", text: "Release notes for the week.", mediaType: "text/plain" } };
    const receipt = await ingestMemoryFeed(puller([secretDoc, secretDoc]), { feedId: "feed", binding, actor: "user:ana" }, { store });
    expectValueFree(receipt);
    expect(receipt.warnings).toHaveLength(1);
    expect(await store.list()).toEqual([]);
  });

  it("feed title", async () => {
    const { store, put } = newStore();
    const receipt = await ingestMemoryFeed(
      puller([{ key: "a", title: KEY, source: { uri: "file:///a.txt", text: "Release notes for the week.", mediaType: "text/plain" } }]),
      { feedId: "feed", binding, actor: "user:ana" }, { store });
    expectValueFree(receipt);
    expect(receipt.failureCount).toBe(1);
    expect(put.mock.calls).toHaveLength(0);
    expect(await store.list()).toEqual([]);
  });

  const callerConnector = (parse: Partial<MemoryConnectorParse>): MemorySourceConnector => ({
    id: "caller", extensions: ["note"], mediaTypes: ["application/x-note"], canHandle: () => true,
    parse: () => ({ connectorId: "caller", sourceFormat: "note", dropped: [], warnings: [],
      segments: [{ text: "The deploy job uploads the build every night.", unit: { type: "section", ordinal: 0 } }], ...parse })
  });
  const spec = { id: "note", binding, actor: "user:ana" };

  it("caller connector headingPath", async () => {
    const { store, put } = newStore();
    const connector = callerConnector({ segments: [{ text: "The deploy job uploads the build every night.", headingPath: ["Ops", KEY], unit: { type: "section", ordinal: 0 } }] });
    await expectRefusedWhole(() => ingestMemorySource({ uri: "file:///n.note", text: "x" }, spec, { store, connectors: [connector] }), store, put);
  });

  it("caller connector title", async () => {
    const { store, put } = newStore();
    await expectRefusedWhole(() => ingestMemorySource({ uri: "file:///n.note", text: "x" }, spec, { store, connectors: [callerConnector({ title: KEY })] }), store, put);
  });

  it("caller-chunked document: a chunk headingPath", async () => {
    const { store, put } = newStore();
    const d = doc();
    const chunk: MemoryChunk = {
      id: "runbook#0", documentId: "runbook", index: 0, total: 1, text: d.text, headingPath: [KEY], charStart: 0, charEnd: d.text.length,
      tokenEstimate: 20, contentHash: "0".repeat(64), binding, provenance: d.provenance, tags: [], format: "prose", boundary: "document", rendered: false
    } as unknown as MemoryChunk;
    await expectRefusedWhole(() => ingestChunkedDocument(d, [chunk], { store }, { format: "prose", formatEvidence: "declared", formatReason: "test" } as never), store, put);
  });

  it("html <h2> heading (bytes source)", async () => {
    const { store, put } = newStore();
    const html = `<html><head><title>Ops</title></head><body><h2>${KEY}</h2><p>The deploy job uploads the build every night.</p></body></html>`;
    await expectRefusedWhole(() => ingestMemorySource({ uri: "file:///page.html", bytes: new TextEncoder().encode(html), mediaType: "text/html" }, spec, { store }), store, put);
  });

  it("html heading only visible in the bytes (entity-encoded)", async () => {
    const { store, put } = newStore();
    const encoded = [...KEY].map((c) => `&#${c.charCodeAt(0)};`).join("");
    const html = `<html><body><h2>${encoded}</h2><p>The deploy job uploads the build every night.</p></body></html>`;
    await expectRefusedWhole(() => ingestMemorySource({ uri: "file:///page.html", bytes: new TextEncoder().encode(html), mediaType: "text/html" }, spec, { store }), store, put);
  });

  it("markdown heading", async () => {
    const { store, put } = newStore();
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ text: `# ${KEY}\n\nThe deploy job uploads the build every night.`, format: "markdown" }), { store }), store, put);
  });

  it("caller metadata value", async () => {
    const { store, put } = newStore();
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ metadata: { owner: "ops", note: KEY } }), { store }), store, put);
  });

  it("redactPii: false keeps a secret refusal on for a metadata field", async () => {
    const { store, put } = newStore();
    await expectRefusedWhole(() => ingestMemoryDocument(doc({ title: KEY }), { store, writeGate: { redactPii: false } }), store, put);
  });
});

describe("(a): benign metadata is stored", () => {
  const sha = "3f2a9c1e4b7d8a6f0e5c2b1a9d8e7f6a5b4c3d2e";
  const uuid = "0b7e4c2a-9f1d-4e3b-8a6c-5d2f1e0a9b8c";
  const hex64 = "9e107d9d372bb6826bd81d3542a419d6e3f1c0b2a4d5e6f708192a3b4c5d6e7f";
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

  it.each([
    ["a title with a commit-sha-like string", { title: `Release ${sha} notes` }],
    ["tags with a UUID and a long hex id", { tags: ["ops", uuid, hex64] }],
    ["a document id with a UUID", { id: `runbook-${uuid}` }],
    ["a source URI with long hex ids in the path, query and fragment", { provenance: { sourceUri: `https://git.example.com/repo/commit/${sha}?blob=${hex64}#L${uuid}`, channel: "upload", actor: "user:ana" } }],
    ["a base64 image in prose", { text: `The logo is embedded as data:image/png;base64,${pngB64} in the page header.` }],
    ["caller metadata with hashes and versions", { metadata: { sha, version: "v2.14.3-rc.1", build: hex64 } }]
  ])("%s", async (_name, overrides) => {
    const { store, put } = newStore();
    const receipt = await ingestMemoryDocument(doc(overrides as Partial<MemoryDocument>), { store });
    expect(receipt.recordIds.length).toBeGreaterThan(0);
    expect(put.mock.calls.length).toBe(receipt.recordIds.length);
  });

  it("a conversation with ordinary participant names", async () => {
    const { store } = newStore();
    const receipt = await ingestMemoryConversation({
      conversationId: `c-${uuid}`, sessionId: "s1", binding: { scope: "session", sessionId: "tenant-session" },
      participants: [{ id: "ari", name: "Ari Okafor" }, { id: "bea", name: "Beatriz Núñez" }],
      turns: [{ turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: `Commit ${sha} shipped.` }]
    }, { store });
    expect(receipt.rawRecords).toHaveLength(1);
  });
});
