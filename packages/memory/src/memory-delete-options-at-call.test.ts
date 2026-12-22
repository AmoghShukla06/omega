// A file store's delete reads its options once, at the call, before it waits for anything (the tombstone layer's
// erase pins the document first). The copy it reads them into must answer every later read as the options would have
// answered at the call: the same tenant decision, the same actor, the same redaction and the same tenant-view mark. Each
// case below compares what the delete did, and the options the gate was handed, with the gate's own read of the
// caller's options, so a copy that reads a field another way (through a Proxy's `get` trap, from a prototype the gate
// stops at, or a field the gate never reads) fails here.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { erasureCallViaTenantView } from "./stores/memory-audit-erasure-copy.js";
import {
  FileMemoryStore,
  memoryAuditedDeleteCall,
  memoryDeleteCallMayDelete,
  type MemoryDeleteOptions,
} from "./stores/memory.js";

const seen = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock("./stores/memory-tenant-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./stores/memory-tenant-gate.js")>();
  return {
    ...actual,
    memoryAuditedDeleteCall(...args: Parameters<typeof actual.memoryAuditedDeleteCall>) {
      seen.options.push(args[0]);
      return actual.memoryAuditedDeleteCall(...args);
    },
  };
});
afterEach(() => {
  seen.options.length = 0;
});

const GUARD = Symbol.for("omega.memory.tenant-redaction-guard");
const ADA = Object.freeze({ ownerId: "ada", orgId: "globex" });
const BOB = Object.freeze({ ownerId: "bob", orgId: "globex" });

class ClassOptions {
  get identity() {
    return ADA;
  }
  get redactContent() {
    return true;
  }
}

// Each case names the options a caller passes for a delete of bob's record. None of them may delete more than the
// gate, reading those options itself, allows.
const cases: ReadonlyArray<readonly [string, () => MemoryDeleteOptions]> = [
  [
    "a Proxy whose get trap answers another owner than its target holds",
    () =>
      new Proxy(
        { identity: ADA },
        { get: (target, key) => (key === "identity" ? BOB : Reflect.get(target, key)) },
      ) as MemoryDeleteOptions,
  ],
  [
    "a Proxy whose get trap answers allTenants that its target does not hold",
    () =>
      new Proxy(
        { identity: ADA, actor: { userId: "ops" } },
        {
          get: (target, key) => (key === "allTenants" ? true : Reflect.get(target, key)),
        },
      ) as MemoryDeleteOptions,
  ],
  [
    "an identity whose own fields name ada and whose other getters throw",
    () =>
      ({
        identity: {
          ownerId: "ada",
          orgId: "globex",
          get scope() {
            throw new Error("read a field the gate never reads");
          },
        },
      }) as MemoryDeleteOptions,
  ],
  ["an identity key that holds no object", () => ({ identity: undefined }) as MemoryDeleteOptions],
  ["an identity that is a string", () => ({ identity: "bob" }) as unknown as MemoryDeleteOptions],
  ["options inherited from a class", () => new ClassOptions() as MemoryDeleteOptions],
  [
    "an own tenant-view mark whose guard denies",
    () => ({ identity: BOB, [GUARD]: () => false }) as MemoryDeleteOptions,
  ],
  [
    "an inherited tenant-view mark",
    () =>
      Object.create(
        { [GUARD]: () => true },
        { identity: { value: BOB, enumerable: true } },
      ) as MemoryDeleteOptions,
  ],
  [
    "a non-enumerable tenant-view mark",
    () =>
      Object.defineProperty({ identity: BOB }, GUARD, {
        value: () => true,
        enumerable: false,
      }) as MemoryDeleteOptions,
  ],
];

describe("a file delete's options copy answers as the caller's options do", () => {
  it.each(cases)("%s", async (_name, make) => {
    const directory = await mkdtemp(join(tmpdir(), "delete-options-at-call-"));
    try {
      const file = join(directory, "memory.json");
      const store = new FileMemoryStore(file, { selector: null, embedder: null, lexical: null });
      const ada = await store.put({
        scope: "user",
        ownerId: "ada",
        orgId: "globex",
        content: "ada's note",
        tags: [],
        importance: 0.5,
      });
      const bob = await store.put({
        scope: "user",
        ownerId: "bob",
        orgId: "globex",
        content: "bob's note",
        tags: [],
        importance: 0.5,
      });
      const raw = make();
      const expected = (() => {
        try {
          return {
            value: memoryDeleteCallMayDelete(memoryAuditedDeleteCall(raw, undefined, bob.id), bob),
          };
        } catch (error) {
          return { error: (error as Error).constructor.name };
        }
      })();
      seen.options.length = 0;
      const outcome = await store.delete(bob.id, raw).then(
        (value) => ({ value }),
        (error: unknown) => ({ error: (error as Error).constructor.name }),
      );
      expect(outcome).toEqual(expected);
      const fresh = new FileMemoryStore(file, { selector: null, embedder: null });
      expect((await fresh.list()).map((row) => row.id).sort()).toEqual(
        ("value" in outcome && outcome.value ? [ada.id] : [ada.id, bob.id]).sort(),
      );

      // What the store's gate was handed answers as the caller's options: the same call and the same tenant-view mark.
      expect(seen.options.length).toBeGreaterThan(0);
      for (const handed of [...seen.options]) {
        expect(erasureCallViaTenantView(handed)).toBe(erasureCallViaTenantView(raw));
        if ("error" in expected) continue;
        const call = memoryAuditedDeleteCall(handed as MemoryDeleteOptions, undefined, bob.id),
          first = memoryAuditedDeleteCall(raw, undefined, bob.id);
        expect({ ...call.identity }).toEqual({ ...first.identity });
        expect(call.identity === undefined).toBe(first.identity === undefined);
        expect({ ...call.actor }).toEqual({ ...first.actor });
        expect(call.acrossTenants).toBe(first.acrossTenants);
        expect((handed as MemoryDeleteOptions).redactContent).toBe(raw.redactContent);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
