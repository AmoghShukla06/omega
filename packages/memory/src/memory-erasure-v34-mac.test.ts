import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.4 (RED), item "mac" = P2 bar4-C2 / bar2-C3 (REVIEW-17722): on a keyed store the cross-scope copy check compares a keyed MAC only
// for an {id, content} object (memory-audit-erasure.ts:162, memory-audit-erasure-copy.ts:67). A live peer of the SAME owner in ANOTHER scope kind
// (erased record user-scope, peer agent-scope, or the reverse) whose metadata holds {memoryId: <erased id>, text: <erased text>} (or
// {memoryId, field: "content", text}) keeps the id and the text, and the receipt reads verified:true. Required at the fixed head on the keyed
// File store (the default): NEVER verified:true while the peer still holds the id or the text, AND the other-scope peer is NOT written (its record
// and op-log entries are byte-identical: a cross-scope write is the forbidden P1-1; ruling A.1 keeps writes positive-placement only). So the fix
// counts the copy (verified:false, a fixed value-free reason, ruling A.3). Controls: a peer that holds nothing of the erased record verifies.
// Evidence (no assertion): REL/base behaviour per kind (InMemory, File keyed, File plain); on unkeyed stores a cross-scope copy is not counted by
// design (no MAC, ruling 53fc2a45). Evidence class: deterministic fixtures through public entry points (no model, no network).

const SECRET = "Ana ZZV34_MAC_SYNTH_CANARY private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
type Mode = "MT" | "SINGLE";
type Scope = "user" | "agent";
type Shape = "flat" | "quote" | "field";
const modes: readonly Mode[] = ["MT", "SINGLE"];
const pairs: readonly (readonly [Scope, Scope])[] = [
  ["user", "agent"],
  ["agent", "user"],
];
const shapes: readonly Shape[] = ["flat", "quote", "field"];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  log(): Promise<MemoryOperation[]>;
  records(): Promise<readonly { readonly id: string }[]>;
}

async function open(kind: Kind, mode: Mode): Promise<Opened> {
  const options = mode === "MT" ? { tenancy: "multi-tenant" as const } : {};
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return {
      store,
      log: () => store.listOperations(),
      records: () => store.list(undefined, { allTenants: true }),
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v34mac-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
    );
  return {
    store: handle(),
    log: () => handle().listOperations(),
    records: () => handle().list(undefined, { allTenants: true }),
  };
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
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

const org = (mode: Mode) => (mode === "MT" ? { orgId: "org-a" } : {});
const placed = (mode: Mode, scope: Scope) => ({
  ...org(mode),
  ownerId: owner,
  ...(scope === "agent" ? { agentId: "agent-a" } : {}),
});
const recordOf = (
  mode: Mode,
  scope: Scope,
  content: string,
  metadata?: Record<string, unknown>,
): RecordInput =>
  ({
    ...placed(mode, scope),
    scope,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;
const quoteOf = (shape: Shape, id: string): Record<string, unknown> =>
  shape === "flat"
    ? { memoryId: id, text: SECRET }
    : shape === "quote"
      ? { quote: { memoryId: id, text: SECRET } }
      : { quote: { memoryId: id, field: "content", text: SECRET } };

/** The stored JSON of the peer's record and of its op-log entries (read back through a fresh handle on a file). */
async function peerBytes(
  opened: Opened,
  id: string,
): Promise<{ readonly record: string; readonly entries: string }> {
  return {
    record: JSON.stringify((await opened.records()).find((record) => record.id === id) ?? null),
    entries: JSON.stringify((await opened.log()).filter((op) => op.memoryId === id)),
  };
}

interface Run {
  readonly receipt: MemoryDeletionReceipt;
  readonly before: { record: string; entries: string };
  readonly after: { record: string; entries: string };
  readonly anaId: string;
}

async function erase(
  kind: Kind,
  mode: Mode,
  [erased, other]: readonly [Scope, Scope],
  shape: Shape | "none",
  via: "E1" | "view",
): Promise<Run> {
  const opened = await open(kind, mode);
  const ana = await opened.store.put(recordOf(mode, erased, SECRET));
  const peer = await opened.store.put(
    recordOf(
      mode,
      other,
      "Bo quotes Ana",
      shape === "none" ? { note: "nothing of Ana" } : quoteOf(shape, ana.id),
    ),
  );
  const before = await peerBytes(opened, peer.id);
  const target =
    via === "E1"
      ? administrator(opened.store)
      : createTenantScopedMemoryStore(
          opened.store as MemoryStore,
          placed(mode, erased),
          mode === "MT" ? { tenancy: "multi-tenant" } : undefined,
        );
  const receipt = await verifiablyDeleteMemory(target, ana.id, { verifyAttempts: 1 });
  return { receipt, before, after: await peerBytes(opened, peer.id), anaId: ana.id };
}

const holds = (bytes: { record: string; entries: string }, id: string): boolean =>
  [bytes.record, bytes.entries].some((text) => text.includes(id) || text.includes(SECRET));

describe("v3.4 mac (bar4-C2): keyed File store, a same-owner peer of another scope kind holding {memoryId, text} of the erased record", () => {
  for (const mode of modes)
    for (const pair of pairs)
      for (const shape of shapes)
        for (const via of ["E1", "view"] as const) {
          it(`mac file-keyed ${mode} erased ${pair[0]} peer ${pair[1]} ${shape} ${via}: never verified:true while the id or text is left, and the peer is not written`, async () => {
            const run = await erase("file-keyed", mode, pair, shape, via);
            expect(run.receipt.found, "fixture: the erased record was found").toBe(true);
            expect
              .soft(
                run.after.record,
                "the other-scope peer's record was written (a cross-scope write, P1-1)",
              )
              .toBe(run.before.record);
            expect
              .soft(
                run.after.entries,
                "the other-scope peer's op-log entries were written (a cross-scope write, P1-1)",
              )
              .toBe(run.before.entries);
            if (holds(run.after, run.anaId))
              expect
                .soft(
                  run.receipt.verified,
                  "verified:true while the other-scope peer keeps the erased id and text",
                )
                .not.toBe(true);
          });
        }
  for (const mode of modes) {
    it(`mac control file-keyed ${mode}: a same-owner other-scope peer that holds nothing of the erased record verifies`, async () => {
      const run = await erase("file-keyed", mode, ["user", "agent"], "none", "E1");
      expect(run.receipt.verified).toBe(true);
      expect(run.after).toEqual(run.before);
    });
  }
});

describe("v3.4 mac evidence (no assertion): behaviour per kind for a cross-scope {memoryId, text} copy", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const mode of modes) {
      it(`mac evidence ${kind} ${mode}`, async () => {
        const run = await erase(kind, mode, ["user", "agent"], "quote", "E1");
        const written =
          run.after.record !== run.before.record || run.after.entries !== run.before.entries;
        console.log(
          `MAC-EVIDENCE kind=${kind} mode=${mode} verified=${String(run.receipt.verified)} peerWritten=${String(written)} peerHoldsIdOrText=${String(holds(run.after, run.anaId))}`,
        );
      });
    }
});
