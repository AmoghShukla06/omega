import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord, MemorySearchResult } from "./types.js";

type PutInput = Parameters<MemoryStore["put"]>[0];
type SearchInput = Parameters<MemoryStore["search"]>[0];

/**
 * the lane lead's question: an assistant echo that arrives as a turn-neighbour candidate is demoted like a
 * direct hit. One session, the user states a fact per turn and the assistant confirms it ("Noted: ..."). Every record
 * carries `metadata.turnRole` and a producer-written `metadata.source` position (conversation, session, turn index), so
 * the search's turn stream (`retrieval.turnNeighbours`) can expand around a hit. Synthetic data only.
 */

const FACTS: ReadonlyArray<readonly [user: string, restated: string]> = [
  ["My name is Dana Whitfield.", "your name is Dana Whitfield"],
  ["I live in Lisbon.", "you live in Lisbon"],
  ["I work as a marine biologist.", "you work as a marine biologist"],
  ["My daughter is called Ines and she is seven.", "your daughter Ines is seven"],
  ["I am allergic to peanuts.", "you are allergic to peanuts"],
  ["My favourite food is grilled sardines.", "your favourite food is grilled sardines"],
  ["I drive a blue hatchback.", "you drive a blue hatchback"],
  ["My dentist appointment is on Friday at 10.", "your dentist appointment is on Friday at 10"],
  ["I play the cello in a community orchestra.", "you play the cello in a community orchestra"],
  ["My sister Maya lives in Toronto.", "your sister Maya lives in Toronto"],
  ["Update: I have moved to Porto.", "you have moved to Porto"]
];
const confirm = (restated: string): string => `Noted: ${restated}.`;
const QUESTION = "Which city do I live in today?";
const LISBON_USER = "I live in Lisbon.";
const LISBON_ECHO = confirm("you live in Lisbon");
const NAME_USER = "My name is Dana Whitfield.";
const NAME_ECHO = confirm("your name is Dana Whitfield");

const T0 = Date.parse("2026-11-28T09:00:00.000Z");

type StoreKind = "in-memory" | "file" | "sqlite";
const STORE_KINDS: readonly StoreKind[] = ["in-memory", "file", "sqlite"];
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function openStore(kind: StoreKind): Promise<MemoryStore> {
  if (kind === "in-memory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-echo-neighbour-"));
  dirs.push(dir);
  if (kind === "file") return new FileMemoryStore(path.join(dir, "memory.json"));
  const store = await SqliteMemoryStore.open(path.join(dir, "memory.db"));
  closers.push(() => (store as unknown as { close?: () => void }).close?.());
  return store;
}

/** The dialogue in turn order: user fact at turn 2i, the assistant's confirmation of it at turn 2i + 1. */
const DIALOGUE: ReadonlyArray<readonly [content: string, role: "user" | "assistant"]> =
  FACTS.flatMap(([user, restated]) => [[user, "user"] as const, [confirm(restated), "assistant"] as const]);

function turnInput(content: string, role: "user" | "assistant" | undefined, turnIndex: number): PutInput {
  return {
    scope: "session", sessionId: "trip-1", ownerId: "traveller-1", agentId: "trip-assistant",
    content, tags: ["conversation"], importance: 0.3,
    metadata: { runId: "run-1", ...(role === undefined ? {} : { turnRole: role }), source: { conversationId: "trip-1", sessionId: "trip-1", turnIndex } }
  } as PutInput;
}

/** Writes the dialogue one second apart (so `createdAt` order is turn order); `withoutRole` contents get no turnRole. */
async function write(store: MemoryStore, withoutRole: ReadonlySet<string> = new Set()): Promise<Map<string, MemoryRecord>> {
  const saved = new Map<string, MemoryRecord>();
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const [turnIndex, [content, role]] of DIALOGUE.entries()) {
    vi.setSystemTime(new Date(T0 + turnIndex * 1000));
    saved.set(content, await store.put(turnInput(content, withoutRole.has(content) ? undefined : role, turnIndex)));
  }
  vi.useRealTimers();
  return saved;
}

function search(store: MemoryStore, text: string, limit: number, retrieval: Record<string, unknown> = {}): Promise<MemorySearchResult[]> {
  return store.search({ text, scopes: ["session"], sessionId: "trip-1", ownerId: "traveller-1", agentId: "trip-assistant",
    limit, retrieval: { includeDiagnostics: true, ...retrieval } } as unknown as SearchInput);
}

const signal = (row: MemorySearchResult | undefined, key: "echoDemotion" | "turnNeighbour"): { of?: string; anchorId?: string } | undefined =>
  (row?.signals as Record<string, { of?: string; anchorId?: string } | undefined> | undefined)?.[key];
const rankOf = (rows: readonly MemorySearchResult[], content: string): number => rows.findIndex((row) => row.record.content === content);
const order = (rows: readonly MemorySearchResult[]): string[] => rows.map((row) => `${String(row.record.metadata?.turnRole)}: ${row.record.content}`);

describe("an assistant echo that arrives as a turn-neighbour candidate is demoted like a direct hit", () => {
  for (const kind of STORE_KINDS) {
    it(`direct hit: the echo is demoted and is not served again as the neighbour of the user record it restates (${kind})`, async () => {
      const store = await openStore(kind);
      const saved = await write(store);
      const lisbonUser = saved.get(LISBON_USER)!;
      for (const limit of [5, 30]) {
        const rows = await search(store, QUESTION, limit, { turnNeighbours: 1 });
        expect(rankOf(rows, LISBON_USER)).toBe(0);
        // Turn 3 (the echo) is the user record's +1 neighbour; it is not placed directly behind it.
        expect(rows[1]?.record.content).not.toBe(LISBON_ECHO);
        const echo = rows.find((row) => row.record.content === LISBON_ECHO);
        if (limit === 5) {
          expect(echo).toBeUndefined();
          continue;
        }
        expect(signal(echo, "echoDemotion")?.of).toBe(`mem:${lisbonUser.id}`);
        expect(signal(echo, "turnNeighbour")).toBeUndefined();
        // Below every ranked row that is neither an echo nor a served neighbour.
        const plainRanks = rows.flatMap((row, index) => (signal(row, "echoDemotion") === undefined && signal(row, "turnNeighbour") === undefined ? [index] : []));
        expect(plainRanks.length).toBeGreaterThan(0);
        expect(rankOf(rows, LISBON_ECHO)).toBeGreaterThan(Math.max(...plainRanks));
      }
    }, 60_000);

    it(`control: the neighbour-only candidate is an echo when it is a direct hit, and it does not match the city question (${kind})`, async () => {
      const store = await openStore(kind);
      const saved = await write(store);
      const named = await search(store, "What is my name?", 30);
      expect(signal(named.find((row) => row.record.content === NAME_ECHO), "echoDemotion")?.of).toBe(`mem:${saved.get(NAME_USER)!.id}`);
      expect(rankOf(named, NAME_ECHO)).toBeGreaterThan(rankOf(named, NAME_USER));
      // Without turn neighbours the city question ranks the Lisbon user record first and does not serve the name echo.
      const plain = await search(store, QUESTION, 5);
      expect(rankOf(plain, LISBON_USER)).toBe(0);
      expect(rankOf(plain, NAME_ECHO)).toBe(-1);
    }, 60_000);

    /*
     * KNOWN LIMIT. Expected: the name echo (turn 1), adjacent to the Lisbon user record (turn 2, rank 0), is
     * demoted like a direct hit, so it is served below every non-echo row or not served as that record's neighbour.
     * Observed with limit 5 and turnNeighbours 1, on every store kind:
     *   user: I live in Lisbon. / assistant: Noted: your name is Dana Whitfield. (turnNeighbour of rank 0, offset -1) /
     *   user: I play the cello in a community orchestra. / assistant: Noted: your dentist appointment is on Friday at 10.
     *   (turnNeighbour, offset -1) / user: My sister Maya lives in Toronto.
     * Why: echo demotion examines only the ranked rows (packages/memory/src/memory-echo-demotion.ts:124-131, `reachable`)
     * and runs before the expansion (packages/memory/src/stores/memory.ts:12247, demoteMemoryEchoCandidates inside the
     * argument of foldAndCut, which calls withTurnNeighbours at 12234-12242). The expansion then inserts a neighbour
     * with no echo check of its own (packages/memory/src/memory-turn-neighbours.ts:107-116): its only echo signal is the
     * `skip` set, which holds the ids demotion moved, so an echo that was not a ranked row is served directly behind
     * its anchor, above the lower-ranked user records. it.fails records the gap; the assertion is the expected order.
     */
    it.fails(`neighbour-only arrival: an echo adjacent to a direct hit ranks below every non-echo row (${kind})`, async () => {
      const store = await openStore(kind);
      await write(store);
      const rows = await search(store, QUESTION, 5, { turnNeighbours: 1 });
      const userFirst = [...order(rows)].sort((a, b) => Number(a.startsWith("assistant")) - Number(b.startsWith("assistant")));
      expect(order(rows)).toEqual(userFirst);
    }, 60_000);

    it(`known limit, observed: the neighbour-only echo is served behind its anchor with no echoDemotion signal (${kind})`, async () => {
      const store = await openStore(kind);
      const saved = await write(store);
      const rows = await search(store, QUESTION, 5, { turnNeighbours: 1 });
      const echo = rows.find((row) => row.record.content === NAME_ECHO);
      expect(signal(echo, "turnNeighbour")?.anchorId).toBe(saved.get(LISBON_USER)!.id);
      expect(signal(echo, "echoDemotion")).toBeUndefined();
      expect(rankOf(rows, NAME_ECHO)).toBe(rankOf(rows, LISBON_USER) + 1);
    }, 60_000);
  }
});

describe("metadata.turnRole set by caller code is read by echo demotion", () => {
  const demotedOf = async (store: MemoryStore): Promise<string | undefined> =>
    signal((await search(store, QUESTION, 30)).find((row) => row.record.content === LISBON_ECHO), "echoDemotion")?.of;

  for (const kind of STORE_KINDS) {
    it(`put: a caller-written turnRole makes the assistant record an echo of the user record (${kind})`, async () => {
      const store = await openStore(kind);
      const saved = await write(store);
      expect(saved.get(LISBON_ECHO)!.metadata?.turnRole).toBe("assistant");
      expect(await demotedOf(store)).toBe(`mem:${saved.get(LISBON_USER)!.id}`);
    }, 60_000);
  }

  for (const kind of ["in-memory", "file"] as const) {
    it(`update: a metadata patch that adds turnRole to both records makes the echo and its source (${kind})`, async () => {
      const store = await openStore(kind);
      const saved = await write(store, new Set([LISBON_USER, LISBON_ECHO]));
      // Control: without turnRole the assistant record is not an echo and the user record is not a source.
      expect(await demotedOf(store)).toBeUndefined();
      // The patch's metadata replaces the record's metadata, so the caller sends the whole object with turnRole added.
      for (const [content, role] of [[LISBON_USER, "user"], [LISBON_ECHO, "assistant"]] as const) {
        const record = saved.get(content)!;
        const updated = await store.update!(record.id, { metadata: { ...record.metadata, turnRole: role } });
        expect(updated?.metadata?.turnRole).toBe(role);
      }
      expect(await demotedOf(store)).toBe(`mem:${saved.get(LISBON_USER)!.id}`);
    }, 60_000);

    it(`importPortableState: records whose turnRole the caller set in the bundle are read as turns (${kind})`, async () => {
      // The bundle's records come from a scratch store written without turnRole on the Lisbon pair.
      const scratch = new InMemoryMemoryStore();
      const saved = await write(scratch, new Set([LISBON_USER, LISBON_ECHO]));
      const roles = new Map(DIALOGUE);
      const bundle = (withRole: boolean) => ({
        records: Array.from(saved.values(), (record) => (withRole && record.metadata?.turnRole === undefined
          ? { ...record, metadata: { ...record.metadata, turnRole: roles.get(record.content)! } } : record)),
        blocks: [], links: [], operations: []
      });
      const control = await openStore(kind);
      await (control as unknown as InMemoryMemoryStore).importPortableState(bundle(false));
      expect(await demotedOf(control)).toBeUndefined();
      const store = await openStore(kind);
      await (store as unknown as InMemoryMemoryStore).importPortableState(bundle(true));
      expect((await store.get!(saved.get(LISBON_ECHO)!.id))?.metadata?.turnRole).toBe("assistant");
      expect(await demotedOf(store)).toBe(`mem:${saved.get(LISBON_USER)!.id}`);
    }, 60_000);
  }
});
