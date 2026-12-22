import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemorySnapshotBundle,
  createTenantScopedMemoryStore,
  FileMemoryStore,
  type MemoryStore,
  type MemoryTenancy,
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

// v3.8 writer H10 (#19183), fi-security H9 ruling 3 (FISEC-H9-RULINGS-1-3): the entries a store logs carry the organization of the record they
// log, stamped store-side at log time and held beside the entry (a file store's document key `loggedEntryOrgs`, SqliteMemoryStore's `logged_org`
// column; the entry's bytes stay as they were). An undo by restore of the SAME record is then provable, so the erase of the restored record redacts its
// own earlier entries (the release lifecycle suite's same-owner control, memory-tenant-redaction-lifecycle.test.ts:51). A LEGACY log, written before
// the stamp, keeps the N1 known limit (fi-sec f3235d83 #3) in its full fail-closed form: nothing is redacted and the foreign delete audit entry
// stays byte for byte. Columns are in the H10 RESULT (REL 1cc1eca8 | H8 e4d0a14a | H9 aafad928 | H10). Synthetic data only.

const first = { ownerId: "zzh10-former-owner", orgId: "zzh10-former-org" };
const CANARY = "zzh10 synthetic foreign delete audit content";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

/** Drop every stamp, as a log written before the stamp holds none: the file document's key, or the SQLite column. */
async function legacy(kind: string, file: string): Promise<void> {
  if (kind === "file") {
    const document = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    expect(
      Object.hasOwn(document, "loggedEntryOrgs"),
      "fixture: the store stamped its entries",
    ).toBe(true);
    delete document.loggedEntryOrgs;
    await writeFile(file, `${JSON.stringify(document, null, 2)}\n`);
    return;
  }
  const db = new DatabaseSync(file);
  try {
    expect(
      Number(
        (
          db
            .prepare(
              "SELECT count(*) AS n FROM omega_memory_operations WHERE logged_org IS NOT NULL",
            )
            .get() as { n: number }
        ).n,
      ),
      "fixture: the store stamped its entries",
    ).toBeGreaterThan(0);
    db.prepare("UPDATE omega_memory_operations SET logged_org = NULL").run();
  } finally {
    db.close();
  }
}

for (const kind of ["file", "sqlite"] as const)
  for (const tenancy of ["single-org", "multi-tenant"] satisfies MemoryTenancy[]) {
    describe(`H10 ruling 3 ${kind} ${tenancy}: the restored same-owner record's own earlier entries`, () => {
      for (const shape of ["stamped", "legacy"] as const) {
        it(`h10 r3 ${shape === "stamped" ? "RED stamped log: the erase redacts the record's own earlier entries (count > 0)" : "control legacy log (known limit, fi-sec f3235d83 #3): nothing redacted, the foreign delete audit entry byte for byte"}`, async () => {
          const dir = await mkdtemp(path.join(tmpdir(), "omega-h10-logged-org-"));
          const file = path.join(dir, kind === "sqlite" ? "memory.db" : "memory.json");
          const make = async () =>
            kind === "file"
              ? new FileMemoryStore(file, { tenancy, encryption: false })
              : await SqliteMemoryStore.open(file, { tenancy });
          const store = await make();
          cleanup.push(async () => {
            if (store instanceof SqliteMemoryStore) store.close();
            await rm(dir, { recursive: true, force: true });
          });
          const view = createTenantScopedMemoryStore(store as MemoryStore, first, { tenancy });
          const original = await view.put({
            ...first,
            scope: "user",
            content: "zzh10 synthetic original history",
            tags: [],
            importance: 0.5,
          });
          expect(await view.delete(original.id)).toBe(true);
          await store.restoreSnapshot(
            createMemorySnapshotBundle({
              ...(await store.exportSnapshot()),
              records: [{ ...original, ...first, content: CANARY }],
            }),
            { allowOrgRehome: true },
          );
          const restored = await store.exportSnapshot();
          expect(
            await view.delete(original.id, {
              actor: { userId: "zzh10-foreign-writer", metadata: { note: CANARY } },
            }),
          ).toBe(true);
          const foreignAudit = (await store.listOperations()).find(
            (op) => op.actorUserId === "zzh10-foreign-writer",
          )!;
          await store.restoreSnapshot(restored, { allowOrgRehome: true });
          if (shape === "legacy") await legacy(kind, file);
          const erasing = shape === "legacy" && kind === "file" ? await make() : store;
          const erasingView = createTenantScopedMemoryStore(erasing as MemoryStore, first, {
            tenancy,
          });
          const redacted = await (
            erasingView as MemoryStore & { redactMemoryOperations(id: string): Promise<number> }
          ).redactMemoryOperations(original.id);
          if (shape === "stamped") expect(redacted).toBeGreaterThan(0);
          else {
            expect(redacted).toBe(0);
            expect(
              (await erasing.listOperations()).find((op) => op.id === foreignAudit.id),
            ).toEqual(foreignAudit);
          }
        });
      }
    });
  }
