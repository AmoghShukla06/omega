import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED agent, item: single-org positive control) on SqliteMemoryStore. The cases of
// packages/memory/src/memory-erasure-v32-positive-control.test.ts: tenancy "single-org", no orgId anywhere, a live org-less same-scope record
// whose op entry names the erased id (an edge sourceId) or holds its text is scrubbed and the receipt verifies true; a clean erase verifies true;
// a same-scope org-less derived fact is erased. They pass at the start head and must keep passing when the verify side fails closed.
// Evidence class: deterministic fixtures through public entry points (no model, no network); the byte check reads the database file with
// node:sqlite (every table except the live records, which keep their bodies: SqliteMemoryStore has no record update). Messages are value-free.

const CONTENT = "Ana V32_POSITIVE_CONTROL_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const SINGLE = { tenancy: "single-org" as const };
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];
const T = { timeout: 60_000 };

const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed by the test */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open() {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-pc-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const store = await SqliteMemoryStore.open(path, SINGLE);
  stores.push(store);
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, SINGLE);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  const bytes = (): string => {
    const db = new DatabaseSync(path);
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      )
        .map((row) => row.name)
        .filter((name) => name !== "omega_memory" && !name.startsWith("omega_memory_fts"));
      return tables
        .map((name) =>
          JSON.stringify(
            db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
            (_key, value: unknown) =>
              value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value,
          ),
        )
        .join("\n");
    } finally {
      db.close();
    }
  };
  return { store, log, bytes };
}

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}

async function erase(
  entry: Entry,
  store: SqliteMemoryStore,
  id: string,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    true,
  );
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveOf = async (store: SqliteMemoryStore, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
const userRecord = (
  content: string,
  metadata?: Record<string, unknown>,
): Parameters<MemoryStore["put"]>[0] =>
  ({
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<MemoryStore["put"]>[0];

type Peer =
  | "names the erased id (an edge sourceId in its metadata)"
  | "holds the erased text (a quote that names the id)";
const peers: readonly Peer[] = [
  "names the erased id (an edge sourceId in its metadata)",
  "holds the erased text (a quote that names the id)",
];
const referencing = (peer: Peer, id: string) =>
  peer.startsWith("names")
    ? { edge: { sourceId: id, kind: "supports" } }
    : { quote: { memoryId: id, field: "content", text: CONTENT } };

describe("v32 positive control, SqliteMemoryStore, tenancy single-org, no orgId anywhere", () => {
  for (const entry of entries) {
    for (const peer of peers) {
      it(
        `v32 positive control sqlite ${entry}: a live org-less same-scope record that ${peer} is scrubbed, and the receipt verifies true`,
        T,
        async () => {
          const opened = await open();
          const ana = await opened.store.put(userRecord(CONTENT));
          const other = await opened.store.put(
            userRecord("Bo notes something about Ana", referencing(peer, ana.id)),
          );
          for (const record of [ana, other])
            expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain(
              "orgId",
            );
          expect(await liveOf(opened.store, other.id), "fixture: the peer is live").toContain(
            other.id,
          );
          const before = entriesOf(await opened.log(), other.id);
          expect(
            before.includes(ana.id) || before.includes(CONTENT),
            "fixture: the peer's entry names the erased id or holds its text",
          ).toBe(true);

          const receipt = await erase(entry, opened.store, ana.id);
          const after = entriesOf(await opened.log(), other.id);
          if (peer.startsWith("names"))
            expect
              .soft(
                after.includes(ana.id),
                "the erase left the erased id in a live same-scope org-less record's entry",
              )
              .toBe(false);
          expect
            .soft(
              after.includes(CONTENT),
              "the erase left the erased text in a live same-scope org-less record's entry",
            )
            .toBe(false);
          expect
            .soft(
              after !== before,
              "the erase did not write the peer's entry (a scrub replaces it)",
            )
            .toBe(true);
          expect
            .soft(
              opened.bytes().includes(CONTENT),
              "a database row outside the live records still holds the erased text",
            )
            .toBe(false);
          if (receipt !== undefined)
            expect
              .soft(receipt, "the receipt does not read verified:true after a complete erase")
              .toMatchObject({ found: true, verified: true, auditContentResidual: false });
        },
      );
    }

    it(
      `v32 positive control sqlite ${entry}: a clean erase of the only record verifies true and leaves no erased text`,
      T,
      async () => {
        const opened = await open();
        const ana = await opened.store.put(userRecord(CONTENT));
        const receipt = await erase(entry, opened.store, ana.id);
        expect
          .soft(await liveOf(opened.store, ana.id), "the erased record is still live")
          .toBe("[]");
        expect
          .soft(
            opened.bytes().includes(CONTENT),
            "a database row outside the live records still holds the erased text",
          )
          .toBe(false);
        if (receipt !== undefined)
          expect.soft(receipt, "a clean erase did not verify").toMatchObject({
            found: true,
            deleted: true,
            verified: true,
            auditContentResidual: false,
            physicalResidual: false,
          });
      },
    );
  }

  const binding = { agentId: "agent-a", sessionId: "session-a" };
  const source = (turnId: string) => ({
    version: "omega-conversation-raw/v1",
    conversationId: "conv-1",
    sessionId: binding.sessionId,
    turnIndex: 0,
    turnId,
    speaker: "ana",
    role: "user",
    coordinateSystem: "stored-record",
    originalSpan: { start: 0, end: 30 },
    participants: [{ id: "ana", name: "Ana" }],
  });
  const turn = {
    ...binding,
    scope: "session" as const,
    kind: "episodic" as const,
    content: CONTENT,
    tags: ["conversation"],
    importance: 0.3,
    metadata: { source: source("t1") },
  };
  const fact = (turnId: string) => ({
    ...binding,
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: source("t1"),
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "V32_obj"]),
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation: "shared",
        object: "V32_obj",
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: [turnId],
        sourceTurnIds: ["t1"],
        sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" }],
        participants: [{ id: "ana", name: "Ana" }],
      },
    },
  });
  it(
    "v32 positive control sqlite E1 verifiablyDeleteMemory: a same-scope org-less derived fact of the erased turn is erased, and the receipt verifies true",
    T,
    async () => {
      const opened = await open();
      const t1 = await opened.store.put(turn),
        f1 = await opened.store.put(fact(t1.id));
      for (const record of [t1, f1])
        expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain("orgId");
      const receipt = await erase("E1 verifiablyDeleteMemory", opened.store, t1.id);
      expect
        .soft(
          (await liveOf(opened.store, f1.id)) === "[]",
          "the same-scope org-less derived fact survived the erase",
        )
        .toBe(true);
      expect
        .soft(receipt, "the receipt did not verify")
        .toMatchObject({ found: true, verified: true });
    },
  );
});
