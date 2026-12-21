import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { runAgent } from "./framework.js";
import { SqliteMemoryStore } from "./sqlite.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryRecord, ModelRequest } from "./types.js";

/**
 * lv7 r2, item 1 (echo de-crowding). The cookbook-23 shape: one session, the user states facts over turns
 * (one of them changes later), the assistant confirms each turn, then the user asks about the changed fact with
 * topK 5. The assistant's confirmations restate the user's facts; they must not push the user's own record, and
 * notably the NEWER value of the changed fact, out of the five recalled records. Synthetic data only.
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
const NEWER = "Update: I have moved to Porto.";
const QUESTION = "Which city do I live in now?";

/** Twenty confirmation wordings; one conversation keeps one wording, as an assistant keeps one style. */
const WORDINGS: ReadonlyArray<(restated: string) => string> = [
  (s) => `I have noted that ${s}.`,
  (s) => `Noted: ${s}.`,
  (s) => `Got it, ${s}.`,
  (s) => `Thanks, I will remember that ${s}.`,
  (s) => `Understood: ${s}.`,
  (s) => `Okay, I have saved that ${s}.`,
  (s) => `Sure, ${s}. Noted.`,
  (s) => `All right, ${s}.`,
  (s) => `I will keep in mind that ${s}.`,
  (s) => `Great, ${s}. I have it down.`,
  (s) => `Recorded: ${s}.`,
  (s) => `Perfect, I have written down that ${s}.`,
  (s) => `Thank you for telling me ${s}.`,
  (s) => `Noted for later: ${s}.`,
  (s) => `Alright, I have it: ${s}.`,
  (s) => `Good to know that ${s}.`,
  (s) => `Saved. ${s}.`,
  (s) => `I have got that ${s}.`,
  (s) => `Makes sense, ${s}.`,
  (s) => `Thanks! ${s}, I will remember.`
];

type StoreKind = "in-memory" | "file" | "sqlite";
const STORE_KINDS: readonly StoreKind[] = ["in-memory", "file", "sqlite"];
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function openStore(kind: StoreKind, options: Record<string, unknown> = {}): Promise<MemoryStore> {
  if (kind === "in-memory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-echo-"));
  dirs.push(dir);
  if (kind === "file") return new FileMemoryStore(path.join(dir, "memory.json"), options);
  const store = await SqliteMemoryStore.open(path.join(dir, "memory.db"), options);
  closers.push(() => (store as unknown as { close?: () => void }).close?.());
  return store;
}

const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";

/** Runs the conversation and returns the contents recalled for the final question. */
async function conversation(kind: StoreKind, wording: number, options: { readonly echoes?: boolean; readonly retrieval?: Record<string, unknown> } = {}): Promise<string[]> {
  const store = await openStore(kind);
  const replies = FACTS.map(([, restated]) => WORDINGS[wording]!(restated));
  let turn = 0;
  const model = functionModel({
    id: "host",
    // The selector keeps the ranked order (its first five handles); the main turns confirm each fact in order.
    respond: (request) => (isSelection(request) ? "[m1] [m2] [m3] [m4] [m5]" : turn < replies.length ? replies[turn++]! : "answer")
  });
  const agent: AgentSpec = {
    id: "trip-assistant", name: "Trip assistant", model: "host", instructions: "Confirm each detail; answer from memory.",
    memory: {
      enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: options.echoes ?? true, topK: 5,
      ...(options.retrieval === undefined ? {} : { retrieval: options.retrieval })
    } as never
  };
  const run = { sessionId: "trip-1", userId: "traveller-1" };
  for (const [user] of FACTS) await runAgent(agent, user, { providers: [model], memory: store, run });
  const result = await runAgent(agent, QUESTION, { providers: [model], memory: store, run });
  return (result.memoriesRecalled ?? []).map((entry) => ((entry as { record?: MemoryRecord }).record ?? (entry as unknown as MemoryRecord)).content);
}

describe("echo de-crowding: the newer user value keeps its place among five recalled records", () => {
  for (const kind of STORE_KINDS) {
    it(`recalls the newer user record in 20 of 20 conversations with varied confirmation wording (${kind})`, async () => {
      const recalled: boolean[] = [];
      for (let wording = 0; wording < WORDINGS.length; wording += 1) {
        recalled.push((await conversation(kind, wording)).includes(NEWER));
      }
      expect(recalled.filter(Boolean).length).toBe(20);
    }, 120_000);
  }

  it("ranks no echo above a user record, and leaves a conversation without echoes as it was (in-memory)", async () => {
    const withEchoes = await conversation("in-memory", 0);
    expect(withEchoes.slice(0, 5).filter((content) => content.startsWith("I have noted that"))).toEqual([]);
    // Control: with no assistant records nothing is an echo, so the opt-out changes nothing.
    const plainOff = await conversation("in-memory", 0, { echoes: false, retrieval: {} });
    const plainOptOut = await conversation("in-memory", 0, { echoes: false, retrieval: { echoDemotion: false } });
    expect(plainOptOut).toEqual(plainOff);
  }, 60_000);
});

/** The records a runtime conversation writes, as the store receives them (user turn, then the assistant's echo). */
function turnRecord(content: string, role: "user" | "assistant", tenancy: Partial<MemoryRecord>) {
  return { scope: "session" as const, sessionId: "trip-1", ownerId: "traveller-1", agentId: "trip-assistant", ...tenancy,
    content, tags: ["conversation"], importance: 0.3, metadata: { runId: "run-fixed", turnRole: role } };
}

async function putConversation(store: MemoryStore, tenancy: Partial<MemoryRecord>, identity: Record<string, string>, wording = 0): Promise<void> {
  for (const [user, restated] of FACTS) {
    await store.put(turnRecord(user, "user", tenancy), { identity } as never);
    await store.put(turnRecord(WORDINGS[wording]!(restated), "assistant", tenancy), { identity } as never);
  }
}

describe("echo de-crowding compares only records the same query admits (no cross-tenant signal)", () => {
  const NOW = "2026-11-28T12:00:00.000Z";
  const search = (store: MemoryStore, tenancy: Record<string, string>, retrieval: Record<string, unknown> = {}, limit = 5) =>
    store.search({ text: QUESTION, scopes: ["session"], sessionId: tenancy.sessionId ?? "trip-1", ownerId: tenancy.ownerId ?? "traveller-1",
      agentId: "trip-assistant", ...(tenancy.orgId === undefined ? {} : { orgId: tenancy.orgId }), limit, now: NOW, retrieval } as never);

  const VARIANTS: ReadonlyArray<readonly [label: string, a: Record<string, string>, b: Record<string, string>, options: Record<string, unknown>]> = [
    ["two organizations", { orgId: "org-a" }, { orgId: "org-b" }, { tenancy: "multi-tenant" }],
    ["two owners in one organization", { orgId: "org-a", ownerId: "owner-a" }, { orgId: "org-a", ownerId: "owner-b" }, { tenancy: "multi-tenant" }],
    ["two sessions", { sessionId: "session-a" }, { sessionId: "session-b" }, {}]
  ];
  for (const kind of STORE_KINDS) {
    for (const [label, a, b, options] of VARIANTS) {
      it(`gives tenant A the same recall bytes whether or not tenant B holds the identical conversation: ${label} (${kind})`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-11-28T09:00:00.000Z"));
        const store = await openStore(kind, options);
        const identityOf = (tenancy: Record<string, string>) => ({ ...(tenancy.orgId === undefined ? {} : { orgId: tenancy.orgId }) });
        await putConversation(store, a, identityOf(a));
        const alone = JSON.stringify(await search(store, a));
        // Tenant B: the identical user facts, and echoes whose confirmation words appear nowhere in tenant A.
        await putConversation(store, b, identityOf(b), 4);
        await putConversation(store, b, identityOf(b), 0);
        const beside = JSON.stringify(await search(store, a));
        expect(beside).toBe(alone);
        const rowsB = await search(store, b);
        // Neither tenant's search returns, compares with or folds the other's records.
        expect(rowsB.every((row) => row.record.ownerId === (b.ownerId ?? "traveller-1") && row.record.sessionId === (b.sessionId ?? "trip-1"))).toBe(true);
        for (const row of rowsB) {
          const of = (row.signals as { echoDemotion?: { of?: string } } | undefined)?.echoDemotion?.of;
          if (of !== undefined) expect(rowsB.some((other) => `mem:${other.record.id}` === of)).toBe(true);
        }
        vi.useRealTimers();
      }, 60_000);
    }
  }

  it("treats an assistant record as an echo only beside a user record of the same tenancy (in-memory)", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    // Org A holds only the echo; org B holds the user record it restates. A's echo must keep its plain rank.
    await store.put(turnRecord("Noted: you live in Lisbon.", "assistant", { orgId: "org-a" }), { identity: { orgId: "org-a" } } as never);
    await store.put(turnRecord("Noted: you drive a blue hatchback.", "assistant", { orgId: "org-a" }), { identity: { orgId: "org-a" } } as never);
    await store.put(turnRecord("I live in Lisbon.", "user", { orgId: "org-b" }), { identity: { orgId: "org-b" } } as never);
    const rows = await search(store, { orgId: "org-a" });
    expect(rows.map((row) => row.record.content)).toContain("Noted: you live in Lisbon.");
    expect(rows.every((row) => (row.signals as { echoDemotion?: unknown } | undefined)?.echoDemotion === undefined)).toBe(true);
  });

  it("moves each echo whose user record is ranked below every non-echo row, and echoDemotion: false keeps the plain order (in-memory)", async () => {
    const store = new InMemoryMemoryStore({});
    await putConversation(store, {}, {});
    const optOut = await search(store, {}, { echoDemotion: false, includeDiagnostics: true }, 30);
    const on = await search(store, {}, { includeDiagnostics: true }, 30);
    const echoOf = (row: (typeof on)[number]) => (row.signals as { echoDemotion?: { of?: string } } | undefined)?.echoDemotion?.of;
    // The plain order ranks the echo of the older value first; with demotion it sits below the user records.
    expect(optOut[0]!.record.content).toBe("I have noted that you live in Lisbon.");
    expect(optOut.every((row) => echoOf(row) === undefined)).toBe(true);
    const firstEcho = on.findIndex((row) => echoOf(row) !== undefined);
    expect(firstEcho).toBeGreaterThan(0);
    expect(on.slice(firstEcho).every((row) => echoOf(row) !== undefined)).toBe(true);
    for (const row of on.filter((entry) => echoOf(entry) !== undefined)) {
      expect(row.record.metadata?.turnRole).toBe("assistant");
    }
    expect(on.slice(0, 5).map((row) => row.record.content)).not.toContain("I have noted that you live in Lisbon.");
    expect(new Set(on.map((row) => row.record.content))).toContain("I live in Lisbon.");
  });
});
