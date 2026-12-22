import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.2 (RED agent, item: single-org positive control). Evidence class: deterministic fixtures through public entry points only (no model,
// no network). Every API used here exists at REL (1cc1eca8), at v3 (be1c7dd6) and at the v3.1 head, so the same file runs at all of them.
//
// These cases are POSITIVE CONTROLS: they pass at the start head (77c016e0) and must keep passing after the verify side fails closed (fi-security
// ruling A). The fail-closed verify counts an unscrubbed entry; it must not stop the erase from scrubbing a live same-scope record in a store
// set up for one tenant. Setup: tenancy "single-org" configured, no orgId on any record, parked record or logged snapshot. Then:
//   - a live org-less same-scope record whose op entry names the erased id (an edge sourceId in its metadata) is scrubbed (written), receipt verified:true;
//   - a live org-less same-scope record whose op entry holds the erased text (a quote that names the id) is scrubbed, receipt verified:true;
//   - a clean erase with nothing else in the store verifies true;
//   - a same-scope org-less derived conversation fact is erased by E1 and the receipt verifies.
// Entry points: E1 verifiablyDeleteMemory(administrator(store), id) and E2 store.delete(id, { redactContent, allTenants }) followed by
// store.redactMemoryOperations(id, { includeLinks: true }) (E2 returns no receipt, so the check is the entry itself). Messages are value-free.

const CONTENT = "Ana V32_POSITIVE_CONTROL_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];
const SINGLE = { tenancy: "single-org" as const };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  log(): Promise<MemoryOperation[]>;
  /** The stored op log and document (with the live `records` list when `withRecords`), as text; raw sealed bytes too on a keyed file. */
  bytes(withRecords?: boolean): Promise<string>;
}

async function open(kind: Kind): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(SINGLE);
    return {
      store,
      log: () => store.listOperations(),
      bytes: async (withRecords = false) =>
        JSON.stringify(await store.listOperations()) +
        (withRecords ? JSON.stringify(await store.list(undefined, { allTenants: true })) : ""),
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-pc-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...SINGLE, encryption: false as const } : { ...SINGLE },
    );
  const store = handle();
  const bytes = async (withRecords = false): Promise<string> => {
    let text = JSON.stringify(await handle().listOperations());
    for (const name of await readdir(dir)) {
      const raw = await readFile(path.join(dir, name), "utf8");
      if (name !== "memory.json" || kind === "file-keyed" || withRecords) {
        text += raw;
        continue;
      }
      const { records: _live, ...rest } = JSON.parse(raw) as Record<string, unknown>;
      text += JSON.stringify(rest);
    }
    return text;
  };
  return { store, log: () => handle().listOperations(), bytes };
}

function administrator(store: Store): MemoryStore {
  return new Proxy(store as MemoryStore, {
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
  store: Store,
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
const liveOf = async (store: Store, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
const userRecord = (content: string, metadata?: Record<string, unknown>): RecordInput =>
  ({
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;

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

/** The erased record and one live org-less same-scope peer; the peer is updated to a clean metadata so the id and the text sit in its op entries only. */
async function seed(store: Store, peer: Peer) {
  const ana = await store.put(userRecord(CONTENT));
  const other = await store.put(
    userRecord("Bo notes something about Ana", referencing(peer, ana.id)),
  );
  await store.update(other.id, { metadata: { plain: true } }, { ...admin });
  return { ana, other };
}

describe.each(kinds)(
  "v32 positive control, %s store, tenancy single-org, no orgId anywhere",
  (kind) => {
    for (const entry of entries) {
      for (const peer of peers) {
        it(`v32 positive control ${kind} ${entry}: a live org-less same-scope record that ${peer} is scrubbed, and the receipt verifies true`, async () => {
          const opened = await open(kind);
          const { ana, other } = await seed(opened.store, peer);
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
              (await opened.bytes(true)).includes(CONTENT),
              "the stored op log or document still holds the erased text",
            )
            .toBe(false);
          if (receipt !== undefined)
            expect
              .soft(receipt, "the receipt does not read verified:true after a complete erase")
              .toMatchObject({ found: true, verified: true, auditContentResidual: false });
        });
      }

      it(`v32 positive control ${kind} ${entry}: a clean erase of the only record verifies true and leaves no erased text`, async () => {
        const opened = await open(kind);
        const ana = await opened.store.put(userRecord(CONTENT));
        const receipt = await erase(entry, opened.store, ana.id);
        expect
          .soft(await liveOf(opened.store, ana.id), "the erased record is still live")
          .toBe("[]");
        expect
          .soft(
            (await opened.bytes(true)).includes(CONTENT),
            "the stored op log or document still holds the erased text",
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
      });
    }

    // A same-scope org-less derived conversation fact (P1-10) is erased with its turn in a single-org store (E1 only: E2 has no fact erase by design).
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
    it(`v32 positive control ${kind} E1 verifiablyDeleteMemory: a same-scope org-less derived fact of the erased turn is erased, and the receipt verifies true`, async () => {
      const opened = await open(kind);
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
    });
  },
);
