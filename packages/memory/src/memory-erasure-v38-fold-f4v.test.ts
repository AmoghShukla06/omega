import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  erasureCounts,
  erasureFactCounts,
  erasureIdentityOf,
  erasurePositivelyPlaced,
  erasureTagCopyHeld,
} from "./stores/memory-audit-erasure-copy.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  type MemoryRecord,
  type MemoryStore,
} from "./stores/memory.js";

// v3.8 fold, item 6 (fi-security f3235d83 ruling 4, F4 verify side, P2 EXISTING): writer A's F4 (a)/(c) store cells, where another unproven-org
// record's entry quoting the erased text is held (byte-identical, not written), read verified:TRUE at REL, 946f9237, 521a7cdd and writer A's head. A held
// entry that holds a copy of the erased content must be COUNTED: verified:false. Control: the same held entry with none of the erased content keeps
// verified:true. Evidence class: deterministic fixtures through public entry points (put, a crafted document entry as an administrator's import of a
// crafted log would leave, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.

const TEXT = "ZZV38_F4_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
function administrator(store: MemoryStore): MemoryStore {
  return new Proxy(store, {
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
async function file(
  tenancy: "multi-tenant" | "single-org",
): Promise<{ path: string; make: () => FileMemoryStore; single: () => FileMemoryStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38-fold-f4v-"));
  dirs.push(dir);
  const at = path.join(dir, "memory.json");
  return {
    path: at,
    make: () => new FileMemoryStore(at, { tenancy, encryption: false } as never),
    single: () => new FileMemoryStore(at, { tenancy: "single-org", encryption: false } as never),
  };
}

describe("F4 verify side (v3.8 fold item 6): a held entry of another unproven-org record", () => {
  for (const [label, tenancy, orgOf] of [
    ['(a) multi-tenant store, two records with orgId ""', "multi-tenant", ""],
    ["(a) multi-tenant store, two records with no orgId", "multi-tenant", undefined],
    ["(c) single-org store, a third record carries an orgId", "single-org", undefined],
  ] as const) {
    for (const quotes of [true, false] as const) {
      it(`f4v ${quotes ? "RED" : "control"} ${label}: the held entry ${quotes ? "quotes the erased text: verified:false" : "holds none of the erased text: verified:true"}, the entry byte-identical`, async () => {
        const opened = await file(tenancy);
        const writer = opened.single();
        const r1 = await writer.put({
          ...(orgOf === undefined ? {} : { orgId: orgOf }),
          ...PLACE,
          content: `R1 ${TEXT}`,
          tags: [],
          importance: 0.5,
        } as never);
        const r2 = await writer.put({
          ...(orgOf === undefined ? {} : { orgId: orgOf }),
          ...PLACE,
          sessionId: "session-a",
          content: "R2 own note",
          tags: [],
          importance: 0.5,
        } as never);
        if (label.startsWith("(c)"))
          await writer.put({
            orgId: "org-z",
            ...PLACE,
            sessionId: "session-z",
            content: "R3 carries an organization",
            tags: [],
            importance: 0.5,
          } as never);
        const doc = JSON.parse(await readFile(opened.path, "utf8")) as {
          operations: Array<Record<string, unknown>>;
        };
        const put = doc.operations.find((op) => op["memoryId"] === r2.id)!;
        const crafted = {
          id: "memop_crafted_v38_f4v",
          kind: "record.update",
          createdAt: put["createdAt"],
          memoryId: r2.id,
          before: {
            ...(put["after"] as object),
            content: quotes ? `R2 quotes R1 ${TEXT}` : "R2 quotes nothing of R1",
          },
          after: { ...(put["after"] as object) },
        };
        doc.operations.push(crafted);
        await writeFile(opened.path, JSON.stringify(doc));
        const receipt = await verifiablyDeleteMemory(
          administrator(opened.make() as MemoryStore),
          r1.id,
          FAST,
        );
        const after = (await opened.make().listOperations({ allTenants: true } as never)).find(
          (op) => op.id === crafted.id,
        );
        expect
          .soft(JSON.stringify(after), "the other record's entry was written")
          .toBe(JSON.stringify(crafted));
        expect
          .soft(
            receipt.verified,
            quotes
              ? "verified:true while a held entry quotes the erased text"
              : "a held entry with none of the erased text does not verify",
          )
          .toBe(!quotes);
      });
    }
  }
});
