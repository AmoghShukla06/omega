import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { FileMemoryStore, type MemoryOperation, type MemoryStore } from "./stores/memory.js";
import {
  MEMORY_ERASED_AUDIT_RESIDUAL_REASON,
  MEMORY_ERASED_TAG_COPY_REASON,
} from "./stores/memory-audit-erasure-copy.js";

// v3.5 (RED), item 1 = P2 bar4-C2 (a) (RESULT-v34 item 5, ruled must-FIX): on a keyed File store the v3.4 verify counts an object that
// names the erased id and holds a text with the erased content's keyed MAC, but the MAC (copy.mac) is computed only while the record is live
// (memory-audit-erasure-copy.ts captureErasureCopyScope). When the record is already gone (a fresh store handle on the same file, a retry of the
// same erase, another erase E2 then the E1 retry, a crash after the delete then a retry) the copy scope is the durable place only, with no MAC,
// so a cross-scope keyed copy is not counted and the receipt reads verified:true: a regression vs REL on File keyed stores. Required: the retry
// or fresh-handle verify counts the copy (verified:false, a fixed value-free reason, ruling A.3) and writes nothing to the copy (ruling A.1).
// Controls: a fresh-handle retry with no copy verifies, and a copy held in a KNOWN DIFFERENT organization is not counted (ruling A (b)).
// Evidence class: deterministic fixtures through public entry points (no model, no network). Synthetic canary only.

const SECRET = "Ana ZZV35_MAC_RETRY_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FILE_ERASURE_INCOMPLETE_REASON =
  "File erasure is incomplete: associated audit payload remains on disk."; // the File store's fixed reason (memory-audit-erasure.ts:19, unexported)
const FIXED_REASONS: readonly string[] = [
  MEMORY_ERASED_AUDIT_RESIDUAL_REASON,
  MEMORY_ERASED_TAG_COPY_REASON,
  FILE_ERASURE_INCOMPLETE_REASON,
];
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Mode = "MT" | "SINGLE";
type Shape = "flat" | "quote" | "field" | "source";
type Holder = "same-owner-agent-scope" | "other-owner-user-scope";
type Path = "fresh-handle" | "same-handle-retry" | "e2-then-e1" | "crash-then-retry";
const modes: readonly Mode[] = ["MT", "SINGLE"];
const shapes: readonly Shape[] = ["flat", "quote", "field", "source"];
const holders: readonly Holder[] = ["same-owner-agent-scope", "other-owner-user-scope"];
const paths: readonly Path[] = [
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
function administrator(store: FileMemoryStore): MemoryStore {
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
const quoteOf = (shape: Shape, id: string): Record<string, unknown> =>
  shape === "flat"
    ? { memoryId: id, text: SECRET }
    : shape === "quote"
      ? { quote: { memoryId: id, text: SECRET } }
      : shape === "field"
        ? { quote: { memoryId: id, field: "content", text: SECRET } }
        : { citation: { sourceId: id, excerpt: SECRET } };

interface Fixture {
  readonly file: string;
  readonly anaId: string;
  readonly peerId: string;
  readonly boId: string;
  handle(): FileMemoryStore;
}

async function fixture(
  mode: Mode,
  holder: Holder | "other-org",
  shape: Shape | "none",
): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v35mac-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(file, mode === "MT" ? { tenancy: "multi-tenant" as const } : {});
  const store = handle();
  const ana = await store.put(recordOf(mode, "org-a", "owner-a", false, SECRET));
  const bo = await store.put(recordOf(mode, "org-a", "owner-a", false, "Bo unrelated note"));
  const metadata = shape === "none" ? { note: "nothing of Ana" } : quoteOf(shape, ana.id);
  const peer = await store.put(
    holder === "same-owner-agent-scope"
      ? recordOf(mode, "org-a", "owner-a", true, "Cy quotes Ana", metadata)
      : holder === "other-owner-user-scope"
        ? recordOf(mode, "org-a", "owner-b", false, "Cy quotes Ana", metadata)
        : recordOf(mode, "org-b", "owner-b", false, "Cy quotes Ana", metadata),
  );
  return { file, anaId: ana.id, peerId: peer.id, boId: bo.id, handle };
}

/** The stored JSON of the peer's record and of its op-log entries, read through a fresh handle. */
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
  readonly retry: MemoryDeletionReceipt;
  readonly before: string;
  readonly after: string;
  readonly fileBefore: string;
  readonly fileAfter: string;
}

/** Erase Ana once (live), then reach the record-gone state by `p`, then run the documented verify entry (the same erase call) again. */
async function run(fx: Fixture, p: Path): Promise<Run> {
  const h1 = fx.handle();
  let first: MemoryDeletionReceipt | undefined;
  if (p === "crash-then-retry")
    await h1.delete(fx.anaId, { redactContent: true, ...admin }); // the store delete landed, the process died before the scrub and verify
  else first = await verifiablyDeleteMemory(administrator(h1), fx.anaId, { verifyAttempts: 1 });
  let h2 = p === "same-handle-retry" || p === "e2-then-e1" ? h1 : fx.handle();
  if (p === "e2-then-e1") {
    await verifiablyDeleteMemory(administrator(h1), fx.boId, { verifyAttempts: 1 });
    h2 = h1;
  }
  const before = await peerBytes(fx),
    fileBefore = await readFile(fx.file, "utf8");
  const retry = await verifiablyDeleteMemory(administrator(h2), fx.anaId, { verifyAttempts: 1 });
  return {
    ...(first === undefined ? {} : { first }),
    retry,
    before,
    after: await peerBytes(fx),
    fileBefore,
    fileAfter: await readFile(fx.file, "utf8"),
  };
}

describe("v3.5 mac retry (bar4-C2 (a)): keyed File store, a cross-scope copy {erased id, erased text} after the erased record is gone", () => {
  for (const p of paths)
    for (const mode of modes)
      for (const holder of holders)
        for (const shape of shapes) {
          it(`mac-retry ${p} ${mode} ${holder} ${shape}: the retry verify counts the keyed copy (verified:false, fixed reason) and writes nothing to it`, async () => {
            const fx = await fixture(mode, holder, shape);
            const r = await run(fx, p);
            if (r.first !== undefined)
              expect(r.first.found, "fixture: the erased record was found on the first erase").toBe(
                true,
              );
            expect
              .soft(
                r.retry.verified,
                "verified:true on a retry or fresh-handle verify while a cross-scope copy keeps the erased id and keyed text",
              )
              .toBe(false);
            expect
              .soft(FIXED_REASONS, "the retry receipt carries a fixed value-free reason")
              .toContain(r.retry.auditVerificationReason);
            expect
              .soft(
                JSON.stringify(r.retry).includes(SECRET),
                "the receipt discloses the erased text",
              )
              .toBe(false);
            expect.soft(r.after, "the cross-scope copy was written (ruling A.1)").toBe(r.before);
            expect
              .soft(
                r.after.includes(fx.anaId) && r.after.includes(SECRET),
                "fixture: the copy still holds the id and the text",
              )
              .toBe(true);
          });
        }
  for (const p of ["fresh-handle", "same-handle-retry", "e2-then-e1"] as const)
    for (const mode of modes) {
      it(`mac-retry control ${p} ${mode}: no cross-scope copy, the retry verifies (no false positive)`, async () => {
        const fx = await fixture(mode, "same-owner-agent-scope", "none");
        const r = await run(fx, p);
        expect(r.first?.verified).toBe(true);
        expect(r.retry.verified).toBe(true);
        expect(r.after).toBe(r.before);
      });
    }
  for (const p of ["fresh-handle", "same-handle-retry"] as const)
    for (const shape of ["flat", "quote"] as const) {
      it(`mac-retry control ${p} MT other-org ${shape}: a copy in a KNOWN DIFFERENT organization is not counted (ruling A (b))`, async () => {
        const fx = await fixture("MT", "other-org", shape);
        const r = await run(fx, p);
        expect(r.first?.verified).toBe(true);
        expect(r.retry.verified).toBe(true);
        expect(r.after).toBe(r.before);
      });
    }
  it("mac-retry evidence (no assertion): file bytes on a fresh-handle retry", async () => {
    const fx = await fixture("SINGLE", "same-owner-agent-scope", "flat");
    const r = await run(fx, "fresh-handle");
    console.log(
      `MAC-RETRY-EVIDENCE first=${String(r.first?.verified)} retry=${String(r.retry.verified)} reason=${String(r.retry.auditVerificationReason)} fileUnchanged=${String(r.fileBefore === r.fileAfter)}`,
    );
  });
});
