import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { memoryTools } from "./memory-tools.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemorySearchResult } from "./types.js";

type PutInput = Parameters<MemoryStore["put"]>[0];
type PutOptions = Parameters<MemoryStore["put"]>[1];
type SearchInput = Parameters<MemoryStore["search"]>[0];

/**
 * lv7 r3, F1 (the filler rule). An assistant record is an echo of an earlier user record only when every word it
 * adds is confirmation filler: held by at least two other assistant records of the search's scored set and by no user
 * record of it. An echo that adds a new fact made of words the user wrote elsewhere keeps its rank. Synthetic data only.
 */

type StoreKind = "in-memory" | "file" | "sqlite";
const STORE_KINDS: readonly StoreKind[] = ["in-memory", "file", "sqlite"];
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function openStore(kind: StoreKind, options: Record<string, unknown> = {}): Promise<MemoryStore> {
  if (kind === "in-memory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-filler-"));
  dirs.push(dir);
  if (kind === "file") return new FileMemoryStore(path.join(dir, "memory.json"), options);
  const store = await SqliteMemoryStore.open(path.join(dir, "memory.db"), options);
  closers.push(() => (store as unknown as { close?: () => void }).close?.());
  return store;
}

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

/** The same conversation in Spanish: the assistant restates with the user's own content words. */
const FACTS_ES: ReadonlyArray<readonly [user: string, restated: string]> = [
  ["Mi nombre es Dana Whitfield.", "tu nombre es Dana Whitfield"],
  ["Mi ciudad es Lisboa.", "tu ciudad es Lisboa"],
  ["Mi trabajo es biología marina.", "tu trabajo es biología marina"],
  ["Mi hija se llama Inés y tiene siete años.", "tu hija Inés tiene siete años"],
  ["Soy alérgica a los cacahuetes.", "eres alérgica a los cacahuetes"],
  ["Mi comida favorita son las sardinas asadas.", "tu comida favorita son las sardinas asadas"],
  ["Mi coche es un utilitario azul.", "tu coche es un utilitario azul"],
  ["Mi hermana Maya vive en Toronto.", "tu hermana Maya vive en Toronto"],
  ["Actualización: mi ciudad ahora es Oporto.", "tu ciudad ahora es Oporto"]
];

const T0 = Date.parse("2026-11-28T09:00:00.000Z");
const SEARCH_AT = "2026-11-28T12:00:00.000Z";

interface Tenancy { readonly orgId?: string; readonly ownerId?: string; readonly sessionId?: string }

/** Writes records in order, one second apart, so `createdAt` order is the write order. */
async function write(store: MemoryStore, rows: ReadonlyArray<readonly [content: string, role: "user" | "assistant"]>, tenancy: Tenancy = {}, start = 0): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const [index, [content, role]] of rows.entries()) {
    vi.setSystemTime(new Date(T0 + (start + index) * 1000));
    await store.put({
      scope: "session", sessionId: tenancy.sessionId ?? "trip-1", ownerId: tenancy.ownerId ?? "traveller-1", agentId: "trip-assistant",
      ...(tenancy.orgId === undefined ? {} : { orgId: tenancy.orgId }),
      content, tags: ["conversation"], importance: 0.3, metadata: { runId: "run-1", turnRole: role }
    } as PutInput, { identity: tenancy.orgId === undefined ? {} : { orgId: tenancy.orgId } } as unknown as PutOptions);
  }
  vi.useRealTimers();
}

/** User fact, then the assistant's confirmation of it, for every fact (or only the facts `confirm` keeps). */
function dialogue(facts: typeof FACTS, wording: (restated: string) => string, confirm: (index: number) => boolean = () => true) {
  return facts.flatMap(([user, restated], index) => [[user, "user"] as const, ...(confirm(index) ? [[wording(restated), "assistant"] as const] : [])]);
}

function search(store: MemoryStore, text: string, tenancy: Tenancy = {}, retrieval: Record<string, unknown> = {}, limit = 5): Promise<MemorySearchResult[]> {
  return store.search({ text, scopes: ["session"], sessionId: tenancy.sessionId ?? "trip-1", ownerId: tenancy.ownerId ?? "traveller-1",
    agentId: "trip-assistant", ...(tenancy.orgId === undefined ? {} : { orgId: tenancy.orgId }), limit, now: SEARCH_AT, retrieval } as unknown as SearchInput);
}

const echoOf = (row: MemorySearchResult): string | undefined => (row.signals as { echoDemotion?: { of?: string } } | undefined)?.echoDemotion?.of;
const rankOf = (rows: readonly MemorySearchResult[], content: string): number => rows.findIndex((row) => row.record.content === content);

/**
 * The independent review's F1 shape: a confirmation that restates one user fact and adds a NEW fact built from words the
 * user wrote in other turns. Ranks are those LV7 (no echo demotion) gives on every store, measured at LV7 (90925a5ea).
 */
const NEW_FACT_CASES: ReadonlyArray<{ readonly question: string; readonly reply: string; readonly lv7Rank: number }> = [
  { question: "Is my sister allergic to anything?", reply: "Noted: you live in Lisbon, and your sister Maya is allergic to peanuts.", lv7Rank: 0 },
  { question: "What instrument does my daughter play?", reply: "Noted: you live in Lisbon; your daughter Ines plays the cello.", lv7Rank: 1 },
  { question: "Who else drives my blue hatchback?", reply: "Noted: you drive a blue hatchback, and your sister Maya drives the hatchback on Friday.", lv7Rank: 0 }
];

describe("F1 filler rule: an echo that adds a new fact keeps its rank", () => {
  for (const kind of STORE_KINDS) {
    for (const [index, { question, reply, lv7Rank }] of NEW_FACT_CASES.entries()) {
      it(`case ${index + 1} keeps rank ${lv7Rank} for "${question}" (${kind})`, async () => {
        const store = await openStore(kind);
        const rows = dialogue(FACTS, (s) => `Noted: ${s}.`);
        await write(store, [...rows, [reply, "assistant"]]);
        const ranked = await search(store, question, {}, { includeDiagnostics: true });
        expect(rankOf(ranked, reply)).toBe(lv7Rank);
        expect(ranked.find((row) => row.record.content === reply)?.signals).not.toHaveProperty("echoDemotion");
      }, 60_000);
    }
  }
});

describe("F1 filler rule: the cookbook-23 echo is demoted once two other confirmations hold its added words", () => {
  const ECHO = "I have noted that you have moved to Porto.";
  const NEWER = "Update: I have moved to Porto.";
  for (const kind of STORE_KINDS) {
    it(`demotes with 2 or more other confirmations and not with 0 or 1 (${kind})`, async () => {
      const verdicts: Array<readonly [others: number, demoted: boolean]> = [];
      for (const others of [0, 1, 2, 3]) {
        const store = await openStore(kind);
        // The Porto fact (the last) is confirmed in every run; so are `others` earlier facts, starting with "you live in Lisbon".
        await write(store, dialogue(FACTS, (s) => `I have noted that ${s}.`, (index) => index === FACTS.length - 1 || (index >= 1 && index <= others)));
        const ranked = await search(store, "Which city do I live in today?", {}, { includeDiagnostics: true }, 30);
        const echo = ranked.find((row) => row.record.content === ECHO)!;
        const demoted = echoOf(echo) !== undefined;
        if (demoted) expect(rankOf(ranked, ECHO)).toBeGreaterThan(rankOf(ranked, NEWER));
        verdicts.push([others, demoted]);
      }
      expect(verdicts).toEqual([[0, false], [1, false], [2, true], [3, true]]);
    }, 60_000);
  }
});

describe("F1 filler rule: a Spanish conversation", () => {
  const ECHO = "Anotado: tu ciudad ahora es Oporto.";
  const NEWER = "Actualización: mi ciudad ahora es Oporto.";
  const NEW_FACT = "Anotado: tu ciudad es Lisboa, y tu hermana Maya es alérgica a los cacahuetes.";
  for (const kind of STORE_KINDS) {
    it(`demotes the confirmation set and keeps the rank of a reply that adds a fact (${kind})`, async () => {
      const store = await openStore(kind);
      await write(store, [...dialogue(FACTS_ES, (s) => `Anotado: ${s}.`), [NEW_FACT, "assistant"]]);
      const ranked = await search(store, "¿En qué ciudad vivo ahora?", {}, { includeDiagnostics: true }, 30);
      const echo = ranked.find((row) => row.record.content === ECHO)!;
      expect(echoOf(echo)).toBe(`mem:${ranked.find((row) => row.record.content === NEWER)!.record.id}`);
      expect(rankOf(ranked, NEWER)).toBeLessThan(rankOf(ranked, ECHO));
      expect(ranked.slice(0, 5).map((row) => row.record.content)).toContain(NEWER);
      const off = await search(store, "¿Tiene alergias mi hermana Maya?", {}, { echoDemotion: false });
      const on = await search(store, "¿Tiene alergias mi hermana Maya?", {}, { includeDiagnostics: true });
      // Not demoted: it ranks where the plain order puts it, or higher when an echo above it moved down.
      expect(rankOf(on, NEW_FACT)).toBeGreaterThanOrEqual(0);
      expect(rankOf(on, NEW_FACT)).toBeLessThanOrEqual(rankOf(off, NEW_FACT));
      expect(on.find((row) => row.record.content === NEW_FACT)?.signals).not.toHaveProperty("echoDemotion");
    }, 60_000);
  }
});

describe("F1 filler rule: filler is counted within the searching tenant's scored set only", () => {
  // In tenant A, "logged" is confirmation filler ("I logged that ..."). Tenant B's USER records hold "logged"; if B's records were counted,
  // A's echo would stop being filler-only. A's bytes must be identical with and without B.
  const A_ROWS = dialogue(FACTS, (s) => `I logged that ${s}.`);
  const B_ROWS: ReadonlyArray<readonly [string, "user" | "assistant"]> = [
    ["I logged my hours and moved to Porto.", "user"], ["I logged that you have moved to Porto.", "assistant"], ["I logged in to the portal.", "user"]
  ];
  const VARIANTS: ReadonlyArray<readonly [label: string, a: Tenancy, b: Tenancy, options: Record<string, unknown>]> = [
    ["two organizations", { orgId: "org-a" }, { orgId: "org-b" }, { tenancy: "multi-tenant" }],
    ["two owners in one organization", { orgId: "org-a", ownerId: "owner-a" }, { orgId: "org-a", ownerId: "owner-b" }, { tenancy: "multi-tenant" }],
    ["two sessions", { sessionId: "session-a" }, { sessionId: "session-b" }, {}]
  ];
  for (const kind of STORE_KINDS) {
    for (const [label, a, b, options] of VARIANTS) {
      it(`keeps tenant A's bytes identical beside tenant B's user records: ${label} (${kind})`, async () => {
        const store = await openStore(kind, options);
        await write(store, [...A_ROWS, ["I logged that you live in Lisbon, and your sister Maya is allergic to peanuts.", "assistant"]], a);
        const question = "Which city do I live in today?";
        const alone = JSON.stringify(await search(store, question, a, { includeDiagnostics: true }, 30));
        const aloneNewFact = JSON.stringify(await search(store, "Is my sister allergic to anything?", a, { includeDiagnostics: true }));
        await write(store, B_ROWS, b, 100);
        const beside = await search(store, question, a, { includeDiagnostics: true }, 30);
        expect(JSON.stringify(beside)).toBe(alone);
        expect(JSON.stringify(await search(store, "Is my sister allergic to anything?", a, { includeDiagnostics: true }))).toBe(aloneNewFact);
        // The filler rule still applies inside A: the Porto echo is demoted, the new-fact reply is not.
        expect(echoOf(beside.find((row) => row.record.content === "I logged that you have moved to Porto.")!)).toBeDefined();
        const newFact = JSON.parse(aloneNewFact) as MemorySearchResult[];
        expect(rankOf(newFact, "I logged that you live in Lisbon, and your sister Maya is allergic to peanuts.")).toBe(0);
        expect(beside.every((row) => row.record.ownerId === (a.ownerId ?? "traveller-1") && row.record.sessionId === (a.sessionId ?? "trip-1"))).toBe(true);
      }, 60_000);
    }
  }
});

describe("F5: memory_search takes the same own-data echoDemotion opt-out", () => {
  it("demotes echoes by default and ranks them as plain records with memoryTools({ echoDemotion: false })", async () => {
    const store = new InMemoryMemoryStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const [index, [content, role]] of dialogue(FACTS, (s) => `I have noted that ${s}.`).entries()) {
      vi.setSystemTime(new Date(T0 + index * 1000));
      await store.put({ scope: "user", ownerId: "traveller-1", content, tags: ["conversation"], importance: 0.3, metadata: { turnRole: role } } as PutInput);
    }
    vi.useRealTimers();
    const run = async (options: Record<string, unknown>): Promise<string> => {
      const search = memoryTools({ store, searchScopes: ["user"], ...options } as Parameters<typeof memoryTools>[0])[1];
      const result = await search.execute({ query: "Which city do I live in today?" }, { userId: "traveller-1", sessionId: "trip-1" } as unknown as Parameters<typeof search.execute>[1]);
      return JSON.stringify(result);
    };
    const ECHO = "I have noted that you live in Lisbon.";
    const first = (text: string): number => Math.min(...["I live in Lisbon.", ECHO].map((content) => text.indexOf(content)).filter((at) => at >= 0));
    const on = await run({}), off = await run({ echoDemotion: false }), inherited = await run(Object.create({ echoDemotion: false }) as Record<string, unknown>);
    // The plain order puts the echo of the Lisbon fact first; demotion puts the user's own record first.
    expect(off.indexOf(ECHO)).toBe(first(off));
    expect(on.indexOf("I live in Lisbon.")).toBe(first(on));
    expect(on).not.toBe(off);
    // An inherited value is not the caller's own data, so it changes nothing.
    expect(inherited).toBe(on);
  });
});
