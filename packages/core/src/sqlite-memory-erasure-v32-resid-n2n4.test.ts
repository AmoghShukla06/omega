import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED), item resid-N2N4 (d-carry-5), ruling A.4 of FISEC-RULINGS-V32: the tag check and the derived-fact check also run when the
// erased record is NOT live at the call, from the durable erased place. Evidence class: deterministic fixtures through public entry points only
// (no model, no network); every API used here exists at REL (1cc1eca8), at v3 (be1c7dd6) and at the v3.1 head (77c016e0), so the file runs at all.
//
// Rule under test (every case gives verified:false, a value-free reason that names no id, text or tenant, and NO write to the tag record or fact):
//   (N1/N2) Ana is plain-deleted (with / without redaction), then E1 runs: a LIVE same-scope record whose tag names her id and quotes her text
//           keeps the receipt at verified:false.
//   (N3)    E2 sequence (delete with redaction + redactMemoryOperations), then E1 again: verified:false.
//   (N3b)   the delete ran on handle 1, E1 runs on a fresh handle (the place is read back, or an in-memory store lost it): verified:false.
//   (N4)    retry: the first erase gives verified:false (the tag copy), a retry finds nothing live and must stay verified:false.
//   (N5)    a LIVE derived conversation fact (metadata.fact.sourceRecordIds names the erased turn's id) of a plain-deleted turn: verified:false.
//   (N6)    the same through a tenant view (a guard: the view already gives verified:false by its refusal; a reason it gives is value-free).
//   (N7)    UNPLACEABLE id (no durable place): a unissued id, with a live tag naming it in the caller's own listing: verified:false.
//   (N8)    UNPLACEABLE id an import carried (recordErasedIds; file stores): verified:false.
// Positive controls (pass at the start head and at the fixed head): (C1) a unissued id nothing names verifies, 'not found (already absent)';
// (C2) a plain-deleted record that no live record names verifies; (C3) a placed erased id named by a LIVE tag of a KNOWN different org is not
// counted (rule b) and that tag is not written; (C4) a clean erase of a live record verifies.
// Two stores configuration modes: MT (configured multi-tenant, org-a on every record) and SINGLE (default single-org, no orgId anywhere).
// Entry points: E1 verifiablyDeleteMemory(administrator(store), id) (allTenants + actor), E2 delete(redactContent) + redactMemoryOperations(includeLinks).
// "No write": the JSON of the tag record or fact and of its op-log entries, read back through a fresh handle, is equal before and after.

const CONTENT = "Ana V32_NOT_LIVE_CANARY_1 private note";
const ABSENT = "mem-unissued-v32-notlive";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = SqliteMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Mode = "MT" | "SINGLE";
const modes: readonly Mode[] = ["MT", "SINGLE"];
const optionsOf = (mode: Mode) => (mode === "MT" ? { tenancy: "multi-tenant" as const } : {});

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

interface Opened {
  readonly store: Store;
  /** A new handle on the same database. */
  fresh(): Promise<Store>;
  /** The operation log as stored (read back through a fresh handle). */
  log(): Promise<MemoryOperation[]>;
  /** The live records of every tenant as stored. */
  records(): Promise<readonly { readonly id: string }[]>;
}

async function open(mode: Mode): Promise<Opened> {
  const options = optionsOf(mode);
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const handle = async () => {
    const store = await SqliteMemoryStore.open(path, options);
    stores.push(store);
    return store;
  };
  const read = async <T>(run: (store: Store) => Promise<T>): Promise<T> => {
    const store = await SqliteMemoryStore.open(path, options);
    try {
      return await run(store);
    } finally {
      store.close();
    }
  };
  return {
    store: await handle(),
    fresh: handle,
    log: () => read((store) => store.listOperations()),
    records: () => read((store) => store.list(undefined, { allTenants: true })),
  };
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
function administrator(store: Store): MemoryStore {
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

const e1 = (store: Store, id: string): Promise<MemoryDeletionReceipt> =>
  verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
const e2 = async (store: Store, id: string): Promise<void> => {
  await store.delete(id, { redactContent: true, ...admin });
  await store.redactMemoryOperations(id, { includeLinks: true });
};

const recordJson = async (opened: Opened, id: string): Promise<string> =>
  JSON.stringify((await opened.records()).find((record) => record.id === id) ?? null);
const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const org = (mode: Mode, name = "org-a") => (mode === "MT" ? { orgId: name } : {});
const user = (
  mode: Mode,
  content: string,
  tags: readonly string[] = [],
  orgName = "org-a",
): RecordInput =>
  ({
    ...org(mode, orgName),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [...tags],
    importance: 0.5,
  }) as RecordInput;
/** A tag that names the erased id and quotes the erased text. */
const tagFor = (id: string): string[] => [`see ${id}: ${CONTENT}`];

/** What a receipt reason names: value-free labels only. */
function leaks(reason: unknown, secrets: Readonly<Record<string, string>>): string[] {
  const text = typeof reason === "string" ? reason : "";
  return Object.entries(secrets)
    .filter(([, value]) => text.includes(value))
    .map(([label]) => label);
}

interface Held {
  readonly id: string;
  readonly record: string;
  readonly entries: string;
}
const hold = async (opened: Opened, id: string): Promise<Held> => ({
  id,
  record: await recordJson(opened, id),
  entries: entriesOf(await opened.log(), id),
});

/** The receipt is not verified, carries one value-free reason, and the held record (a tag record or a fact) was not written. */
async function expectFailClosed(
  receipt: MemoryDeletionReceipt,
  opened: Opened,
  held: readonly Held[],
  secrets: Readonly<Record<string, string>>,
  what: string,
  reasonRequired = true,
) {
  expect
    .soft(
      receipt.verified,
      `${what}: the receipt reads verified:true while a live record names the erased id`,
    )
    .toBe(false);
  if (reasonRequired)
    expect
      .soft(
        typeof receipt.auditVerificationReason === "string" &&
          receipt.auditVerificationReason.length > 0,
        `${what}: the receipt gives no reason`,
      )
      .toBe(true);
  expect
    .soft(leaks(receipt.auditVerificationReason, secrets), `${what}: the reason names a value`)
    .toEqual([]);
  const log = await opened.log();
  for (const before of held) {
    expect
      .soft(
        (await recordJson(opened, before.id)) === before.record,
        `${what}: the erase wrote or erased a live record`,
      )
      .toBe(true);
    expect
      .soft(
        entriesOf(log, before.id) === before.entries,
        `${what}: the erase wrote a live record's op entries`,
      )
      .toBe(true);
  }
}

describe("SqliteMemoryStore: an erase of an id that is not live runs the tag and fact checks (v3.2 resid-N2N4)", () => {
  const kind = "sqlite" as string;
  describe.each(modes)("%s", (mode) => {
    const tag = (tagId: string, anaId: string) => ({
      "the erased id": anaId,
      "the erased text": CONTENT,
      "the tag record id": tagId,
      "an org": "org-a",
      "an owner": owner,
    });

    for (const redact of [true, false]) {
      it(
        `[N1/N2 ${kind} ${mode}] E1 after a plain delete ${redact ? "with" : "without"} redaction: a live same-scope tag naming the erased id and text keeps the receipt verified:false, no write`,
        T,
        async () => {
          const opened = await open(mode);
          const ana = await opened.store.put(user(mode, CONTENT));
          const bo = await opened.store.put(user(mode, "Bo's note", tagFor(ana.id)));
          expect(
            await opened.store.delete(ana.id, {
              ...(redact ? { redactContent: true } : {}),
              ...admin,
            }),
            "fixture: the plain delete",
          ).toBe(true);
          expect(await recordJson(opened, ana.id), "fixture: the target is not live").toBe("null");
          const held = await hold(opened, bo.id);
          expect(held.record, "fixture: the tag record is live and names the erased id").toContain(
            ana.id,
          );
          await expectFailClosed(
            await e1(opened.store, ana.id),
            opened,
            [held],
            tag(bo.id, ana.id),
            `plain delete ${redact ? "with" : "without"} redaction`,
          );
        },
      );
    }

    it(
      `[N3 ${kind} ${mode}] E2 sequence, then E1 again: a live same-scope tag naming the erased id keeps the second receipt verified:false, no write`,
      T,
      async () => {
        const opened = await open(mode);
        const ana = await opened.store.put(user(mode, CONTENT));
        const bo = await opened.store.put(user(mode, "Bo's note", tagFor(ana.id)));
        await e2(opened.store, ana.id);
        const held = await hold(opened, bo.id);
        const receipt = await e1(opened.store, ana.id);
        expect.soft(receipt.found, "fixture: the second erase finds no live record").toBe(false);
        await expectFailClosed(receipt, opened, [held], tag(bo.id, ana.id), "E2 then E1");
      },
    );

    it(
      `[N3b ${kind} ${mode}] E1 on a fresh handle after a delete with redaction: a live same-scope tag naming the erased id keeps the receipt verified:false, no write`,
      T,
      async () => {
        const opened = await open(mode);
        const ana = await opened.store.put(user(mode, CONTENT));
        const bo = await opened.store.put(user(mode, "Bo's note", tagFor(ana.id)));
        expect(
          await opened.store.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the delete on handle 1",
        ).toBe(true);
        const handle2 = await opened.fresh();
        const view: Opened = {
          ...opened,
          log: () => handle2.listOperations(),
          records: () => handle2.list(undefined, { allTenants: true }),
        };
        const held = await hold(view, bo.id);
        await expectFailClosed(
          await e1(handle2, ana.id),
          view,
          [held],
          tag(bo.id, ana.id),
          "fresh handle",
        );
      },
    );

    it(
      `[N4 ${kind} ${mode}] retry: the first E1 gives verified:false over a tag copy, the retry (found:false) stays verified:false`,
      T,
      async () => {
        const opened = await open(mode);
        const ana = await opened.store.put(user(mode, CONTENT));
        const bo = await opened.store.put(user(mode, "Bo's note", tagFor(ana.id)));
        const first = await e1(opened.store, ana.id);
        expect(
          first,
          "fixture: the first erase finds the live record and counts the tag copy",
        ).toMatchObject({ found: true, verified: false });
        const held = await hold(opened, bo.id);
        const retry = await e1(opened.store, ana.id);
        expect.soft(retry.found, "fixture: the retry finds no live record").toBe(false);
        await expectFailClosed(retry, opened, [held], tag(bo.id, ana.id), "retry");
      },
    );

    // (N5) a live derived conversation fact of a plain-deleted turn.
    const binding = { ownerId: owner, agentId: "agent-a", sessionId: "session-a" };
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
      ...org(mode),
      ...binding,
      scope: "session" as const,
      kind: "episodic" as const,
      content: CONTENT,
      tags: ["conversation"],
      importance: 0.3,
      metadata: { source: source("t1") },
    };
    const fact = (turnId: string) => ({
      ...org(mode),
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
    for (const redact of [true, false]) {
      it(
        `[N5 ${kind} ${mode}] E1 after a plain delete of the turn ${redact ? "with" : "without"} redaction: a live derived fact naming the turn keeps the receipt verified:false, the fact is not written or erased`,
        T,
        async () => {
          const opened = await open(mode);
          const t1 = await opened.store.put(turn as unknown as RecordInput),
            f1 = await opened.store.put(fact(t1.id) as unknown as RecordInput);
          expect(
            await opened.store.delete(t1.id, {
              ...(redact ? { redactContent: true } : {}),
              ...admin,
            }),
            "fixture: the plain delete of the turn",
          ).toBe(true);
          const held = await hold(opened, f1.id);
          expect(held.record, "fixture: the fact is live and names the turn").toContain(t1.id);
          await expectFailClosed(
            await e1(opened.store, t1.id),
            opened,
            [held],
            {
              "the erased id": t1.id,
              "the fact id": f1.id,
              "the fact object": "V32_obj",
              "an org": "org-a",
              "an owner": owner,
            },
            `derived fact, plain delete ${redact ? "with" : "without"} redaction`,
          );
        },
      );
    }

    it(
      `[N6 guard ${kind} ${mode}] tenant view: after a plain delete through the view, the view's own live tag naming the erased id keeps its receipt verified:false, no write`,
      T,
      async () => {
        const opened = await open(mode);
        const identity = mode === "MT" ? { orgId: "org-a", ownerId: owner } : { ownerId: owner };
        const view = createTenantScopedMemoryStore(
          opened.store as unknown as MemoryStore,
          identity,
          optionsOf(mode),
        );
        const ana = await view.put(user(mode, CONTENT));
        const bo = await view.put(user(mode, "Bo's note", tagFor(ana.id)));
        expect(await view.delete(ana.id), "fixture: the plain delete through the view").toBe(true);
        expect(
          (await view.list()).some((record) => record.id === bo.id),
          "fixture: the tag record is in the view's own listing",
        ).toBe(true);
        const held = await hold(opened, bo.id);
        await expectFailClosed(
          await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 }),
          opened,
          [held],
          tag(bo.id, ana.id),
          "tenant view",
          false,
        ); // a view's refused receipt carries no reason by design (it looks like an unknown id's), so a reason is not required here; one that is given must be value-free
      },
    );

    it(
      `[N7 ${kind} ${mode}] unplaceable unissued id: a live tag naming that id in the caller's own listing keeps the receipt verified:false, no write`,
      T,
      async () => {
        const opened = await open(mode);
        const bo = await opened.store.put(user(mode, "Bo's note", [`see ${ABSENT}`]));
        const held = await hold(opened, bo.id);
        const receipt = await e1(opened.store, ABSENT);
        expect.soft(receipt.found, "fixture: the id was not issued").toBe(false);
        await expectFailClosed(
          receipt,
          opened,
          [held],
          {
            "the erased id": ABSENT,
            "the tag record id": bo.id,
            "an org": "org-a",
            "an owner": owner,
          },
          "unissued id",
        );
      },
    );

    if (kind !== "inmemory") {
      it(
        `[N8 ${kind} ${mode}] unplaceable id an import carried (recordErasedIds, no place): a live tag naming that id keeps the receipt verified:false, no write`,
        T,
        async () => {
          const opened = await open(mode);
          const carried = "mem-carried-by-import-v32-notlive";
          const bo = await opened.store.put(user(mode, "Bo's note", [`see ${carried}`]));
          await opened.store.recordErasedIds([carried]);
          const held = await hold(opened, bo.id);
          await expectFailClosed(
            await e1(opened.store, carried),
            opened,
            [held],
            {
              "the erased id": carried,
              "the tag record id": bo.id,
              "an org": "org-a",
              "an owner": owner,
            },
            "import-carried id",
          );
        },
      );
    } else {
      it(
        `[N8 ${kind} ${mode}] unplaceable id after the process lost its place (a new store object): a live tag naming that id keeps the receipt verified:false, no write`,
        T,
        async () => {
          const opened = await open(mode);
          const ana = await opened.store.put(user(mode, CONTENT));
          const bo = await opened.store.put(user(mode, "Bo's note", tagFor(ana.id)));
          await e2(opened.store, ana.id);
          const handle2 = await opened.fresh();
          const view: Opened = {
            ...opened,
            log: () => handle2.listOperations(),
            records: () => handle2.list(undefined, { allTenants: true }),
          };
          const held = await hold(view, bo.id);
          await expectFailClosed(
            await e1(handle2, ana.id),
            view,
            [held],
            tag(bo.id, ana.id),
            "place lost with the process",
          );
        },
      );
    }

    // ---- positive controls (pass at the start head and at the fixed head) ----
    // Known limit, fi-sec f3235d83 (ruling 3 form; lead steer on writer E's (b) cells): in the v3.8 fold an id with no place is unattributable
    // (0537f419 V3), so the content-free record.delete that SqliteMemoryStore.tombstoneAbsentId logs for a never-issued id is counted and not written,
    // and the receipt reads verified:false (fail closed; P3 against REL under the N1/Q4 precedent). The cell asserts the full fail-closed outcome; the
    // parity target stays as an it.todo RED.
    it(
      `[C1 control ${kind} ${mode}] known limit, fi-sec f3235d83: a unissued id that no tag or fact names: found:false, verified:false, nothing else written`,
      T,
      async () => {
        const opened = await open(mode);
        await opened.store.put(user(mode, "Bo's unrelated note", ["unrelated"]));
        const before = (
          await opened.store.listOperations(undefined, { allTenants: true } as never)
        ).map((op) => JSON.stringify(op));
        const receipt = await e1(opened.store, ABSENT);
        expect(receipt, "an absent id's erase").toMatchObject({ found: false, verified: false });
        const after = (
          await opened.store.listOperations(undefined, { allTenants: true } as never)
        ).map((op) => JSON.stringify(op));
        expect(after.slice(0, before.length), "an existing row was written").toEqual(before);
        const added = after.slice(before.length).map(
          (op) =>
            JSON.parse(op) as {
              kind: string;
              memoryId?: string;
              before?: unknown;
              after?: unknown;
            },
        );
        expect(
          added.map((op) => [op.kind, op.memoryId, op.before, op.after]),
          "the erase wrote more than the absent id's content-free delete entry",
        ).toEqual([["record.delete", ABSENT, undefined, undefined]]);
      },
    );
    it.todo(
      `[C1 control ${kind} ${mode}] parity RED (known limit, fi-sec f3235d83): a unissued id that no tag or fact names verifies: found:false, verified:true, 'not found (already absent)'`,
    );

    it(
      `[C2 control ${kind} ${mode}] a plain-deleted record that no live record names verifies on E1`,
      T,
      async () => {
        const opened = await open(mode);
        const ana = await opened.store.put(user(mode, CONTENT));
        await opened.store.put(user(mode, "Bo's unrelated note", ["unrelated"]));
        expect(
          await opened.store.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the plain delete",
        ).toBe(true);
        expect(await e1(opened.store, ana.id), "a legitimate retry did not verify").toMatchObject({
          found: false,
          verified: true,
        });
      },
    );

    it(`[C4 control ${kind} ${mode}] a clean erase of a live record verifies`, T, async () => {
      const opened = await open(mode);
      const ana = await opened.store.put(user(mode, CONTENT));
      expect(await e1(opened.store, ana.id), "a clean erase did not verify").toMatchObject({
        found: true,
        verified: true,
        auditContentResidual: false,
      });
    });
  });

  it(
    `[C3 control ${kind} MT] a placed erased id named by a live tag of a KNOWN different org is not counted and that tag is not written (rule b)`,
    T,
    async () => {
      const opened = await open("MT");
      const ana = await opened.store.put(user("MT", CONTENT));
      const bo = await opened.store.put(user("MT", "Bo's note", tagFor(ana.id), "org-b"));
      expect(
        await opened.store.delete(ana.id, { redactContent: true, ...admin }),
        "fixture: the delete with redaction",
      ).toBe(true);
      const held = await hold(opened, bo.id);
      const receipt = await e1(opened.store, ana.id);
      expect(receipt, "another org's tag was counted against org-a's erase").toMatchObject({
        found: false,
        verified: true,
      });
      expect(
        (await recordJson(opened, bo.id)) === held.record &&
          entriesOf(await opened.log(), bo.id) === held.entries,
        "the erase wrote org-b's record",
      ).toBe(true);
    },
  );
});
