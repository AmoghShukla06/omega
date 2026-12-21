import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemorySource, type MemoryConnectorSource, type MemorySourceConnector } from "./connector-registry.js";
import { ingestChunkedDocument, ingestMemoryConversation, ingestMemoryDocument } from "./pipeline.js";
import type { MemoryChunk, MemoryConversation, MemoryDocument } from "./types.js";

/**
 * round 7 (fi-security 8adee8af, in-process SDK).
 *
 * NEW-1: a connector is handed the source copy `ingestMemorySource` takes, which is shallow (its nested values are the
 * caller's). A connector that passes that copy on to `ingestMemoryDocument` or `ingestChunkedDocument` gets it copied
 * deeply there, as any caller's object: a nested value changed after the screen, or a nested accessor, does not reach
 * the store.
 *
 * EXISTING-1: `ingestMemoryConversation` reads its conversation once, into a deep-frozen snapshot, first; an id or a
 * turn field that answers the screen one value and the writer another (after the `store.list` await) is refused or
 * stored as screened.
 *
 * Each RED stores a key (or is not refused) at cf034f86 and is refused, or stores only what was screened, here.
 * Synthetic test keys only, built by concatenation.
 */
const KID = "AKIA" + "QZ7RTW2X9YB4MKVD";
const binding = { scope: "workspace" as const, workspaceId: "w1" };
const PLAIN = "The deploy job uploads the build every night and posts a summary to the channel.";
const DECLARED = { format: "prose", formatEvidence: "declared", formatReason: "test" } as never;
const provenance = { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" };

afterEach(() => { vi.restoreAllMocks(); });

/** A store whose `list` (the first await after the screen, in every entry here) runs `afterScreen` first. */
function newStore(afterScreen: () => void = () => undefined) {
  const store = new InMemoryMemoryStore({ writeGate: false });
  const list = store.list.bind(store);
  vi.spyOn(store, "list").mockImplementation(async (...args: Parameters<typeof store.list>) => { afterScreen(); return list(...args); });
  return { store, put: vi.spyOn(store, "put") };
}
interface Caught { code?: string; details?: { blockedBy?: unknown } }
async function outcome(run: () => Promise<unknown>): Promise<Caught | undefined> {
  try { await run(); return undefined; } catch (error) {
    return { code: (error as { code?: string }).code, details: (error as { details?: { blockedBy?: unknown } }).details };
  }
}
function expectNoKey(text: string): void {
  expect(text).not.toContain(KID.slice(4, 14));
}
function callerChunk(overrides: Record<string, unknown> = {}): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text: PLAIN, headingPath: [], charStart: 0, charEnd: PLAIN.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata: {},
    ...overrides } as unknown as MemoryChunk;
}

/** The source copy a connector is handed: `canHandle` keeps it, `parse` stops the source ingest. */
async function capturedSource(source: Record<string, unknown>): Promise<MemoryDocument> {
  let captured: MemoryConnectorSource | undefined;
  const connector: MemorySourceConnector = {
    id: "capture",
    canHandle: (seen) => { captured = seen; return true; },
    parse: () => { throw new Error("stop"); }
  } as unknown as MemorySourceConnector;
  const { store } = newStore();
  await outcome(() => ingestMemorySource(source as unknown as MemoryConnectorSource, { id: "notes", binding, provenance } as never, { store, connectors: [connector] }));
  expect(captured).toBeDefined();
  return captured as unknown as MemoryDocument;
}
function documentSource(metadata: object): Record<string, unknown> {
  return { uri: "file:///notes.txt", mediaType: "text/plain", text: PLAIN, id: "notes", binding, provenance, metadata };
}
const entries = [
  ["ingestMemoryDocument", (document: MemoryDocument, store: InMemoryMemoryStore) => ingestMemoryDocument(document, { store })],
  ["ingestChunkedDocument", (document: MemoryDocument, store: InMemoryMemoryStore) => ingestChunkedDocument(document, [callerChunk()], { store }, DECLARED)]
] as const;

describe("NEW-1: a connector's source copy passed to a document entry is copied deeply there", () => {
  for (const [name, run] of entries) {
    it(`(a) nested metadata changed after the screen is not stored (${name})`, async () => {
      const nested = { note: "ok" } as Record<string, unknown>;
      const captured = await capturedSource(documentSource({ nested }));
      const { store } = newStore(() => { nested.note = KID; });
      const caught = await outcome(() => run(captured, store));
      const stored = JSON.stringify(await store.list());
      expectNoKey(stored);
      if (caught === undefined) expect(stored).toContain("\"note\":\"ok\"");
      else expect(caught.code).toBe("MEMING_WRITE_BLOCKED");
    });
    it(`(b) a nested accessor that answers the screen and later a key is refused (${name})`, async () => {
      let screened = false;
      const nested = {} as Record<string, unknown>;
      Object.defineProperty(nested, "note", { enumerable: true, configurable: true, get: () => (screened ? KID : "ok") });
      const captured = await capturedSource(documentSource({ nested }));
      const { store, put } = newStore(() => { screened = true; });
      const caught = await outcome(() => run(captured, store));
      expect(caught?.code).toBe("MEMING_WRITE_BLOCKED");
      expect(caught?.details?.blockedBy).toEqual(["snapshot-accessor"]);
      expect(put.mock.calls).toHaveLength(0);
      expectNoKey(JSON.stringify(await store.list()));
    });
    it(`(c) a nested Proxy two levels down is refused (${name})`, async () => {
      let screened = false;
      const inner = new Proxy({ note: "ok" } as Record<string, unknown>, { get: (target, key) => (key === "note" && screened ? KID : Reflect.get(target, key)) });
      const captured = await capturedSource(documentSource({ nested: { inner } }));
      const { store, put } = newStore(() => { screened = true; });
      const caught = await outcome(() => run(captured, store));
      expect(caught?.code).toBe("MEMING_WRITE_BLOCKED");
      expect(caught?.details?.blockedBy).toEqual(["snapshot-proxy"]);
      expect(put.mock.calls).toHaveLength(0);
    });
  }
  it("the source copy handed to a connector is still accepted by ingestMemorySource, and a document entry copies it into a frozen copy of its own", async () => {
    const nested = { note: "ok" };
    const captured = await capturedSource(documentSource({ nested }));
    expect(Object.isFrozen(captured)).toBe(true);
    expect(Object.isFrozen((captured as unknown as { metadata: { nested: object } }).metadata.nested)).toBe(false);
    const { store } = newStore();
    const receipt = await ingestMemoryDocument(captured, { store });
    expect(receipt.chunkCount).toBeGreaterThan(0);
    nested.note = KID;
    expectNoKey(JSON.stringify(await store.list()));
  });
});

function conversation(overrides: Record<string, unknown> = {}, turnOverrides: Record<string, unknown> = {}): MemoryConversation {
  return { conversationId: "c1", sessionId: "s1", binding, participants: [{ id: "ari", name: "Ari" }],
    turns: [{ turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: PLAIN, ...turnOverrides }], ...overrides } as unknown as MemoryConversation;
}
async function conversationOutcome(build: (afterScreen: { screened: boolean }) => MemoryConversation): Promise<{ caught: Caught | undefined; stored: string; puts: number }> {
  const flag = { screened: false };
  const { store, put } = newStore(() => { flag.screened = true; });
  const caught = await outcome(() => ingestMemoryConversation(build(flag), { store }));
  return { caught, stored: JSON.stringify(await store.list()), puts: put.mock.calls.length };
}

describe("EXISTING-1: ingestMemoryConversation reads its conversation once, into a deep-frozen snapshot, first", () => {
  for (const field of ["conversationId", "sessionId"] as const) {
    it(`an own ${field} getter that answers a key after the await is refused (snapshot-accessor)`, async () => {
      const result = await conversationOutcome((flag) => {
        const value = conversation() as unknown as Record<string, unknown>;
        Object.defineProperty(value, field, { enumerable: true, configurable: true, get: () => (flag.screened ? `c-${KID}` : "c1") });
        return value as unknown as MemoryConversation;
      });
      expect(result.caught?.code).toBe("MEMING_WRITE_BLOCKED");
      expect(result.caught?.details?.blockedBy).toEqual(["snapshot-accessor"]);
      expect(result.puts).toBe(0);
      expectNoKey(result.stored);
    });
  }
  for (const field of ["turnId", "speaker", "timestamp"] as const) {
    it(`a turn's own ${field} getter that answers a key after the await is refused (snapshot-accessor)`, async () => {
      const result = await conversationOutcome((flag) => {
        const value = conversation();
        const turn = value.turns[0] as unknown as Record<string, unknown>;
        const clean = field === "speaker" ? "ari" : field === "turnId" ? "t0" : "2026-01-01T00:00:00Z";
        Object.defineProperty(turn, field, { enumerable: true, configurable: true, get: () => (flag.screened ? `${clean}-${KID}` : clean) });
        return value;
      });
      expect(result.caught?.code).toBe("MEMING_WRITE_BLOCKED");
      expect(result.caught?.details?.blockedBy).toEqual(["snapshot-accessor"]);
      expect(result.puts).toBe(0);
      expectNoKey(result.stored);
    });
  }
  it("a conversation Proxy whose get answers a key id after the await is refused (snapshot-proxy)", async () => {
    const result = await conversationOutcome((flag) => new Proxy(conversation() as unknown as Record<string, unknown>, {
      get: (target, key) => (key === "conversationId" && flag.screened ? `c-${KID}` : Reflect.get(target, key))
    }) as unknown as MemoryConversation);
    expect(result.caught?.code).toBe("MEMING_WRITE_BLOCKED");
    expect(result.caught?.details?.blockedBy).toEqual(["snapshot-proxy"]);
    expect(result.puts).toBe(0);
  });
  it("a turns list Proxy that answers another turn after the await is refused (snapshot-proxy)", async () => {
    const result = await conversationOutcome((flag) => {
      const value = conversation() as unknown as Record<string, unknown>;
      const turns = value.turns as Record<string, unknown>[];
      const swapped = [{ ...turns[0], turnId: `t0-${KID}` }];
      value.turns = new Proxy(turns, { get: (target, key) => Reflect.get(flag.screened ? swapped : target, key) });
      return value as unknown as MemoryConversation;
    });
    expect(result.caught?.code).toBe("MEMING_WRITE_BLOCKED");
    expect(result.caught?.details?.blockedBy).toEqual(["snapshot-proxy"]);
    expect(result.puts).toBe(0);
  });
  it("a participant name changed by the store's list (after the screen) is not stored", async () => {
    const value = conversation();
    const participant = value.participants[0] as { id: string; name: string };
    const { store } = newStore(() => { participant.name = `Ari ${KID}`; });
    const caught = await outcome(() => ingestMemoryConversation(value, { store }));
    expect(caught).toBeUndefined();
    const stored = JSON.stringify(await store.list());
    expectNoKey(stored);
    expect(stored).toContain("\"name\":\"Ari\"");
  });
  it("a class instance whose prototype getter answers a key after the await stores the value read once", async () => {
    const flag = { screened: false };
    class Conversation {
      readonly sessionId = "s1"; readonly binding = binding; readonly participants = [{ id: "ari", name: "Ari" }];
      readonly turns = [{ turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: PLAIN }];
      get conversationId(): string { return flag.screened ? `c-${KID}` : "c1"; }
    }
    const { store } = newStore(() => { flag.screened = true; });
    const caught = await outcome(() => ingestMemoryConversation(new Conversation() as unknown as MemoryConversation, { store }));
    expect(caught).toBeUndefined();
    const stored = JSON.stringify(await store.list());
    expectNoKey(stored);
    expect(stored).toContain("\"conversationId\":\"c1\"");
  });
  it("a turn that is a Proxy is refused (snapshot-proxy), and so is an own accessor on a binding's tenancy field (snapshot-accessor)", async () => {
    const proxied = await conversationOutcome((flag) => {
      const value = conversation() as unknown as { turns: object[] };
      value.turns = [new Proxy(value.turns[0]!, { get: (target, key) => (key === "speaker" && flag.screened ? `ari-${KID}` : Reflect.get(target, key)) })];
      return value as unknown as MemoryConversation;
    });
    expect(proxied.caught?.details?.blockedBy).toEqual(["snapshot-proxy"]);
    expect(proxied.puts).toBe(0);
    const accessor = await conversationOutcome((flag) => {
      const value = conversation({ binding: { ...binding } }) as unknown as { binding: Record<string, unknown> };
      Object.defineProperty(value.binding, "workspaceId", { enumerable: true, configurable: true, get: () => (flag.screened ? `w1-${KID}` : "w1") });
      return value as unknown as MemoryConversation;
    });
    expect(accessor.caught?.details?.blockedBy).toEqual(["snapshot-accessor"]);
    expect(accessor.puts).toBe(0);
  });
  it("the conversation is read once: a turn field changed after the screen is not stored", async () => {
    const value = conversation();
    const turn = value.turns[0] as unknown as Record<string, unknown>;
    const { store } = newStore(() => { turn.turnId = `t0-${KID}`; });
    const caught = await outcome(() => ingestMemoryConversation(value, { store }));
    expect(caught).toBeUndefined();
    const stored = JSON.stringify(await store.list());
    expectNoKey(stored);
    expect(stored).toContain("\"turnId\":\"t0\"");
  });
});

describe("EXISTING-1 benign: ordinary conversation imports are stored as before", () => {
  const turns = [
    { turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: "Our standup moved to 9:30 on Mondays.", timestamp: "2026-01-01T09:00:00Z" },
    { turnId: "t1", turnIndex: 1, speaker: "bot", role: "assistant", content: "Noted: the standup is at 9:30 on Mondays.", start: 0 }
  ];
  const participants = [{ id: "ari", name: "Ari" }, { id: "bot", name: "Assistant" }];
  const shapes: [string, () => MemoryConversation][] = [
    ["plain", () => ({ conversationId: "c1", sessionId: "s1", binding, participants, turns }) as unknown as MemoryConversation],
    ["JSON.parse", () => JSON.parse(JSON.stringify({ conversationId: "c1", sessionId: "s1", binding, participants, turns })) as MemoryConversation],
    ["frozen (deep)", () => {
      const deep = JSON.parse(JSON.stringify({ conversationId: "c1", sessionId: "s1", binding, participants, turns })) as Record<string, unknown>;
      const freeze = (value: unknown): unknown => { if (value !== null && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); } return value; };
      return freeze(deep) as MemoryConversation;
    }],
    ["null-prototype", () => {
      const nullProto = <T extends object>(value: T): T => Object.assign(Object.create(null) as T, value);
      return nullProto({ conversationId: "c1", sessionId: "s1", binding: nullProto({ ...binding }), participants: participants.map(nullProto), turns: turns.map(nullProto) }) as unknown as MemoryConversation;
    }],
    ["class instances", () => {
      class Turn { constructor(readonly turnId: string, readonly turnIndex: number, readonly speaker: string, readonly role: string, readonly content: string) {} }
      class Conversation {
        readonly conversationId = "c1"; readonly sessionId = "s1"; readonly binding = binding; readonly participants = participants;
        readonly turns = turns.map((turn) => Object.assign(new Turn(turn.turnId, turn.turnIndex, turn.speaker, turn.role, turn.content), turn));
      }
      return new Conversation() as unknown as MemoryConversation;
    }],
    ["prototype getters", () => {
      class Conversation {
        get conversationId(): string { return "c1"; }
        get sessionId(): string { return "s1"; }
        get binding() { return binding; }
        get participants() { return participants; }
        get turns() { return turns; }
      }
      return new Conversation() as unknown as MemoryConversation;
    }]
  ];
  for (const [name, build] of shapes) {
    it(`${name}: both turns stored, nothing refused`, async () => {
      const store = new InMemoryMemoryStore({ writeGate: false });
      const receipt = await ingestMemoryConversation(build(), { store });
      expect(receipt.rawRecords).toHaveLength(2);
      const contents = (await store.list()).filter((record) => record.kind === "episodic").map((record) => record.content).sort();
      expect(contents).toEqual(turns.map((turn) => turn.content).sort());
      const source = receipt.rawRecords[0]!.metadata?.source as Record<string, unknown>;
      expect(source.conversationId).toBe("c1");
      expect(source.participants).toEqual(participants);
    });
  }
  it("a field the import does not read is not read (an unread getter runs 0 times) and does not refuse the import", async () => {
    let reads = 0;
    const turn = { turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: turns[0]!.content, receivedAt: new Date(0), extra: new Map([["k", "v"]]) };
    Object.defineProperty(turn, "audit", { enumerable: true, get: () => { reads += 1; return "unread"; } });
    const store = new InMemoryMemoryStore({ writeGate: false });
    const receipt = await ingestMemoryConversation({ conversationId: "c1", sessionId: "s1", binding: { ...binding, boundAt: new Date(0) }, importedAt: new Date(0),
      participants: [{ id: "ari", name: "Ari", joinedAt: new Date(0) }], turns: [turn] } as unknown as MemoryConversation, { store });
    expect(receipt.rawRecords).toHaveLength(1);
    expect(reads).toBe(0);
  });
  it("re-importing the same conversation reuses the raw records (snapshot or not)", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    const first = await ingestMemoryConversation(shapes[0]![1](), { store });
    const second = await ingestMemoryConversation(shapes[1]![1](), { store });
    expect(second.rawRecords.map((record) => record.id)).toEqual(first.rawRecords.map((record) => record.id));
  });
  it("2,000 turns are imported", async () => {
    const many = Array.from({ length: 2000 }, (_, index) => ({ turnId: `t${index}`, turnIndex: index, speaker: "ari", role: "user", content: `Turn ${index} talks about the weekly standup notes.` }));
    const store = new InMemoryMemoryStore({ writeGate: false });
    const receipt = await ingestMemoryConversation({ conversationId: "c1", sessionId: "s1", binding, participants, turns: many } as unknown as MemoryConversation, { store });
    expect(receipt.rawRecords).toHaveLength(2000);
  }, 60_000);
});
