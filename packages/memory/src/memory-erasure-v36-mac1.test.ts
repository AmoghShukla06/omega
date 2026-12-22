import { mkdtemp, rm } from "node:fs/promises";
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
import {
  MEMORY_ERASED_AUDIT_RESIDUAL_REASON,
  MEMORY_ERASED_TAG_COPY_REASON,
} from "./stores/memory-audit-erasure-copy.js";

// v3.6 (RED), item "mac1" = P2 bar4-C2 (b), a regression vs REL (review #17900, RESULT-v35 item 2; fi-security: fixed, not disclosed).
// On a keyed File store the v3.4/v3.5 verify compares the keyed MAC of the erased content only against the OWN string values of an object that
// names the erased id (memory-audit-erasure.ts erasureNamedMacCopy). A same-org peer in ANOTHER scope whose metadata holds
// {memoryId: X, notes: [S]} (S in an array element) or {memoryId: X, extra: {text: S}} (S a sub-object's own string value) keeps the erased
// id and text, and the receipt reads verified:true (REL: verified:false). Required: the strings ONE level below the naming object are compared by
// the keyed MAC too, counting only (verified:false, a fixed value-free reason, ruling A.3) and writing nothing to the peer (ruling A.1), on the live
// erase and on the retry / fresh-handle / E2-then-E1 / crash-then-retry verify where the durable place holds the v3.5 kept MAC.
// Controls: an id-only naming object and a naming object with unrelated nested text verify (no false positive); a nested copy in a KNOWN
// DIFFERENT organization is not counted (ruling A (b)); unkeyed stores (File plain, InMemory) are unchanged: no unkeyed hash, so the nested copy
// is not counted there and the peer is not written.
// Evidence class: deterministic fixtures through public entry points (no model, no network). Synthetic canary only.

const SECRET = "Ana ZZV36_MAC1_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FILE_ERASURE_INCOMPLETE_REASON =
  "File erasure is incomplete: associated audit payload remains on disk."; // the File store's fixed reason (memory-audit-erasure.ts:19, unexported)
const FIXED_REASONS: readonly string[] = [
  MEMORY_ERASED_AUDIT_RESIDUAL_REASON,
  MEMORY_ERASED_TAG_COPY_REASON,
  FILE_ERASURE_INCOMPLETE_REASON,
];
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "file-keyed" | "file-plain" | "inmemory";
type Mode = "MT" | "SINGLE";
type Shape = "notes-array" | "extra-object";
type Control = "id-only" | "unrelated-text";
type Holder = "same-owner-agent-scope" | "other-owner-user-scope" | "other-org";
type Path = "live" | "fresh-handle" | "same-handle-retry" | "e2-then-e1" | "crash-then-retry";
const modes: readonly Mode[] = ["MT", "SINGLE"];
const shapes: readonly Shape[] = ["notes-array", "extra-object"];
const holders: readonly Holder[] = ["same-owner-agent-scope", "other-owner-user-scope"];
const paths: readonly Path[] = [
  "live",
  "fresh-handle",
  "same-handle-retry",
  "e2-then-e1",
  "crash-then-retry",
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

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

const recordOf = (
  mode: Mode,
  orgId: string,
  ownerId: string,
  agent: boolean,
  content: string,
  metadata?: Record<string, unknown>,
): RecordInput =>
  ({
    ...(mode === "MT" ? { orgId } : {}),
    ownerId,
    ...(agent ? { agentId: "agent-a" } : {}),
    scope: agent ? "agent" : "user",
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;
const nestedOf = (shape: Shape | Control, id: string): Record<string, unknown> =>
  shape === "notes-array"
    ? { memoryId: id, notes: [SECRET] }
    : shape === "extra-object"
      ? { memoryId: id, extra: { text: SECRET } }
      : shape === "id-only"
        ? { memoryId: id }
        : { memoryId: id, notes: ["Cy unrelated remark"], extra: { text: "Cy unrelated remark" } };

interface Fixture {
  readonly anaId: string;
  readonly peerId: string;
  readonly boId: string;
  handle(): Store;
}

async function fixture(
  kind: Kind,
  mode: Mode,
  holder: Holder,
  shape: Shape | Control,
): Promise<Fixture> {
  const options = mode === "MT" ? { tenancy: "multi-tenant" as const } : {};
  let handle: () => Store;
  if (kind === "inmemory") {
    const only = new InMemoryMemoryStore(options);
    handle = () => only;
  } else {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36mac1-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    handle = () =>
      new FileMemoryStore(
        file,
        kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
      );
  }
  const store = handle();
  const ana = await store.put(recordOf(mode, "org-a", "owner-a", false, SECRET));
  const bo = await store.put(recordOf(mode, "org-a", "owner-a", false, "Bo unrelated note"));
  const metadata = nestedOf(shape, ana.id);
  const peer = await store.put(
    holder === "same-owner-agent-scope"
      ? recordOf(mode, "org-a", "owner-a", true, "Cy quotes Ana", metadata)
      : holder === "other-owner-user-scope"
        ? recordOf(mode, "org-a", "owner-b", false, "Cy quotes Ana", metadata)
        : recordOf(mode, "org-b", "owner-b", false, "Cy quotes Ana", metadata),
  );
  return { anaId: ana.id, peerId: peer.id, boId: bo.id, handle };
}

/** The stored JSON of the peer's record and of its op-log entries, read through a fresh handle (the same store for InMemory). */
async function peerBytes(fx: Fixture): Promise<string> {
  const h = fx.handle();
  const record =
    (await h.list(undefined, { allTenants: true })).find((r) => r.id === fx.peerId) ?? null;
  const entries = (await h.listOperations()).filter(
    (op: MemoryOperation) => op.memoryId === fx.peerId,
  );
  return JSON.stringify({ record, entries });
}

interface Run {
  readonly first?: MemoryDeletionReceipt;
  readonly receipt: MemoryDeletionReceipt;
  readonly before: string;
  readonly after: string;
}

/** `live`: one erase of Ana. Otherwise erase Ana once, reach the record-gone state by `p`, then run the documented verify entry (the same erase call) again. */
async function run(fx: Fixture, p: Path): Promise<Run> {
  const h1 = fx.handle();
  const before = await peerBytes(fx);
  if (p === "live") {
    const receipt = await verifiablyDeleteMemory(administrator(h1), fx.anaId, {
      verifyAttempts: 1,
    });
    return { receipt, before, after: await peerBytes(fx) };
  }
  let first: MemoryDeletionReceipt | undefined;
  if (p === "crash-then-retry")
    await h1.delete(fx.anaId, { redactContent: true, ...admin }); // the store delete landed, the process died before the scrub and verify
  else first = await verifiablyDeleteMemory(administrator(h1), fx.anaId, { verifyAttempts: 1 });
  let h2 = p === "same-handle-retry" || p === "e2-then-e1" ? h1 : fx.handle();
  if (p === "e2-then-e1") {
    await verifiablyDeleteMemory(administrator(h1), fx.boId, { verifyAttempts: 1 });
    h2 = h1;
  }
  const receipt = await verifiablyDeleteMemory(administrator(h2), fx.anaId, { verifyAttempts: 1 });
  return { ...(first === undefined ? {} : { first }), receipt, before, after: await peerBytes(fx) };
}

describe("v3.6 mac1 (bar4-C2 (b)): keyed File store, a same-org other-scope peer holding the erased text ONE level below an object naming the erased id", () => {
  for (const p of paths)
    for (const mode of modes)
      for (const holder of holders)
        for (const shape of shapes) {
          it(`mac1 file-keyed ${p} ${mode} ${holder} ${shape}: the verify counts the nested keyed copy (verified:false, fixed reason) and writes nothing to it`, async () => {
            const fx = await fixture("file-keyed", mode, holder, shape);
            const r = await run(fx, p);
            if (p === "live")
              expect(r.receipt.found, "fixture: the erased record was found").toBe(true);
            if (r.first !== undefined)
              expect(r.first.found, "fixture: the erased record was found on the first erase").toBe(
                true,
              );
            if (r.first !== undefined)
              expect
                .soft(
                  r.first.verified,
                  "the first erase read verified:true while the peer keeps the id and the nested text",
                )
                .toBe(false);
            expect
              .soft(
                r.receipt.verified,
                "verified:true while a same-org other-scope peer keeps the erased id and, one level below, the keyed text",
              )
              .toBe(false);
            expect
              .soft(FIXED_REASONS, "the receipt carries a fixed value-free reason")
              .toContain(r.receipt.auditVerificationReason);
            expect
              .soft(
                JSON.stringify(r.receipt).includes(SECRET),
                "the receipt discloses the erased text",
              )
              .toBe(false);
            expect.soft(r.after, "the other-scope peer was written (ruling A.1)").toBe(r.before);
            expect
              .soft(
                r.after.includes(fx.anaId) && r.after.includes(SECRET),
                "fixture: the peer still holds the id and the nested text",
              )
              .toBe(true);
          });
        }
});

describe("v3.6 mac1 controls: no false positive, a known different organization, and unkeyed stores", () => {
  for (const p of ["live", "fresh-handle", "same-handle-retry"] as const)
    for (const mode of modes)
      for (const control of ["id-only", "unrelated-text"] as const) {
        it(`mac1 control file-keyed ${p} ${mode} other-owner-user-scope ${control}: a naming object without the erased text verifies`, async () => {
          const fx = await fixture("file-keyed", mode, "other-owner-user-scope", control);
          const r = await run(fx, p);
          if (r.first !== undefined) expect(r.first.verified).toBe(true);
          expect(r.receipt.verified).toBe(true);
          expect(r.after).toBe(r.before);
        });
      }
  for (const p of ["live", "fresh-handle", "same-handle-retry"] as const)
    for (const shape of shapes) {
      it(`mac1 control file-keyed ${p} MT other-org ${shape}: a nested copy in a KNOWN DIFFERENT organization is not counted (ruling A (b))`, async () => {
        const fx = await fixture("file-keyed", "MT", "other-org", shape);
        const r = await run(fx, p);
        if (r.first !== undefined) expect(r.first.verified).toBe(true);
        expect(r.receipt.verified).toBe(true);
        expect(r.after).toBe(r.before);
      });
    }
  for (const kind of ["file-plain", "inmemory"] as const)
    for (const mode of modes)
      for (const shape of shapes) {
        it(`mac1 control ${kind} live ${mode} other-owner-user-scope ${shape}: unchanged on an unkeyed store (no unkeyed hash, not counted, not written)`, async () => {
          const fx = await fixture(kind, mode, "other-owner-user-scope", shape);
          const r = await run(fx, "live");
          expect(r.receipt.found).toBe(true);
          expect(r.receipt.verified).toBe(true);
          expect(r.after).toBe(r.before);
        });
      }
});
