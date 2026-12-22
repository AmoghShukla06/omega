// A store's delete reads its options once, at the call, before it waits for anything (the tombstone layer's
// erase pins the document first). The copy it reads them into must answer every later read as the options would have
// answered at the call: the same tenant decision, the same actor, the same redaction and the same tenant-view mark. Each
// case below compares what the delete did, and the options the gate was handed, with the gate's own read of the
// caller's options, so a copy that reads a field another way (through a Proxy's `get` trap, from a prototype the gate
// stops at, or a field the gate never reads) fails here. The second table holds the reads that throw: each surfaces only
// where the store would have read that field, so the gate refuses first and a field the store never reads fails nothing.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { erasureCallViaTenantView } from "./stores/memory-audit-erasure-copy.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  memoryAuditedDeleteCall,
  memoryDeleteCallMayDelete,
  type MemoryDeleteOptions,
  type MemoryTenancy,
} from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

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

type StoreKind = "in-memory" | "file";
const NO_RECALL = { selector: null, embedder: null, lexical: null } as const;

/** Runs `use` on a store holding one record of ada's and one of bob's; `left` says whose records a fresh look finds. */
async function withStore(
  kind: StoreKind,
  tenancy: MemoryTenancy,
  use: (
    store: FileMemoryStore | InMemoryMemoryStore,
    bob: MemoryRecord,
    left: () => Promise<string[]>,
  ) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "delete-options-at-call-"));
  try {
    const file = join(directory, "memory.json");
    const open = () => new FileMemoryStore(file, { ...NO_RECALL, tenancy });
    const store = kind === "file" ? open() : new InMemoryMemoryStore({ ...NO_RECALL, tenancy });
    const put = ({ ownerId, orgId }: typeof ADA | typeof BOB) =>
      store.put({
        scope: "user",
        ownerId,
        orgId,
        content: `${ownerId}'s note`,
        tags: [],
        importance: 0.5,
      });
    await put(ADA);
    const bob = await put(BOB);
    await use(store, bob, async () => {
      const rows = await (kind === "file" ? open() : store).list(undefined, { allTenants: true });
      return rows.map((row) => row.ownerId ?? "").sort();
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe.each(["in-memory", "file"] as const)(
  "%s: a delete's options copy answers as the caller's options do",
  (kind) => {
    it.each(cases)("%s", async (_name, make) => {
      await withStore(kind, "single-org", async (store, bob, left) => {
        const raw = make();
        const expected = (() => {
          try {
            return {
              value: memoryDeleteCallMayDelete(
                memoryAuditedDeleteCall(raw, undefined, bob.id),
                bob,
              ),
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
        expect(await left()).toEqual(
          "value" in outcome && outcome.value ? ["ada"] : ["ada", "bob"],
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
      });
    });
  },
);

class ReadError extends Error {}

/** `base` with a getter for each of `fields` that throws a ReadError naming the field. */
function throwing(base: object, ...fields: string[]): MemoryDeleteOptions {
  const options = { ...base };
  for (const field of fields) {
    Object.defineProperty(options, field, {
      enumerable: true,
      get() {
        throw new ReadError(`read ${field}`);
      },
    });
  }
  return options as MemoryDeleteOptions;
}

const WAIT_FIELDS = ["redactContent", "signal", "lockTimeoutMs"];
const kept = (answer: unknown) => ({ answer, left: ["ada", "bob"] });
const erased = (answer: unknown) => ({ answer, left: ["ada"] });
type Outcome = ReturnType<typeof kept>;

// What each store answers when a field of the caller's options throws. `file` is left out where both stores answer alike.
const throwingCases: ReadonlyArray<
  readonly [string, MemoryTenancy, () => MemoryDeleteOptions, Outcome, Outcome?]
> = [
  [
    "an allowed delete whose signal throws",
    "single-org",
    () => throwing({ identity: BOB }, "signal"),
    erased(true),
    kept("read signal"),
  ],
  [
    "an allowed delete whose lockTimeoutMs throws",
    "multi-tenant",
    () => throwing({ identity: BOB }, "lockTimeoutMs"),
    erased(true),
    kept("read lockTimeoutMs"),
  ],
  [
    // The in-memory store removes the record before it reads redactContent; the file store reads it first.
    "an allowed delete whose redactContent throws",
    "single-org",
    () => throwing({ identity: BOB }, "redactContent"),
    erased("read redactContent"),
    kept("read redactContent"),
  ],
  [
    "another owner's delete whose signal throws",
    "single-org",
    () => throwing({ identity: ADA }, "signal"),
    kept(false),
    kept("read signal"),
  ],
  [
    "another owner's delete whose redactContent, signal and lockTimeoutMs throw",
    "multi-tenant",
    () => throwing({ identity: ADA }, ...WAIT_FIELDS),
    kept("read redactContent"),
  ],
  [
    "no identity, and every field after the gate throws",
    "multi-tenant",
    () => throwing({}, ...WAIT_FIELDS),
    kept("MemoryIdentityRequiredError"),
  ],
  [
    "an owner with no organization, and every field after the gate throws",
    "multi-tenant",
    () => throwing({ identity: { ownerId: "bob" } }, ...WAIT_FIELDS),
    kept("MemoryScopeError"),
  ],
  [
    "allTenants that is no boolean, and every other field throws",
    "single-org",
    () => throwing({ allTenants: "yes" }, "identity", "actor", ...WAIT_FIELDS),
    kept("MemoryScopeError"),
  ],
  [
    "allTenants that is no boolean, and an identity field throws",
    "single-org",
    () =>
      ({ allTenants: "yes", identity: throwing({}, "ownerId") }) as unknown as MemoryDeleteOptions,
    kept("MemoryScopeError"),
  ],
  [
    "allTenants with no named actor, and every field after the gate throws",
    "multi-tenant",
    () => throwing({ allTenants: true, actor: {} }, ...WAIT_FIELDS),
    kept("MemoryScopeError"),
  ],
  [
    "every field throws",
    "single-org",
    () => throwing({}, "actor", "identity", "allTenants", ...WAIT_FIELDS),
    kept("read allTenants"),
  ],
  [
    "the actor and the identity throw",
    "single-org",
    () => throwing({}, "actor", "identity"),
    kept("read identity"),
  ],
  [
    "the actor and an identity field throw",
    "single-org",
    () => throwing({ identity: throwing({ ownerId: "bob" }, "orgId") }, "actor"),
    kept("read orgId"),
  ],
  [
    "an actor id that is no string, and the actor's next field throws",
    "single-org",
    () => throwing({ identity: BOB, actor: throwing({ agentId: 42 }, "userId") }, "signal"),
    kept("TypeError"),
  ],
  [
    "a Proxy that reports no property of an identity, and allTenants is no boolean",
    "single-org",
    () =>
      new Proxy({ allTenants: "yes", identity: BOB } as unknown as MemoryDeleteOptions, {
        getOwnPropertyDescriptor(target, key) {
          if (key === "identity") throw new ReadError("read identity");
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }),
    kept("MemoryScopeError"),
  ],
];

describe.each(["in-memory", "file"] as const)(
  "%s: a field that throws fails a delete only where the store reads it",
  (kind) => {
    for (const [name, tenancy, make, inMemory, file = inMemory] of throwingCases) {
      it(`${name} (${tenancy})`, async () => {
        await withStore(kind, tenancy, async (store, bob, left) => {
          const answer: unknown = await store
            .delete(bob.id, make())
            .catch((error: Error) =>
              error instanceof ReadError ? error.message : error.constructor.name,
            );
          expect({ answer, left: await left() }).toEqual(kind === "file" ? file : inMemory);
        });
      });
    }
  },
);

it("an in-memory delete never reads the lock options it does not use", async () => {
  await withStore("in-memory", "single-org", async (store, bob) => {
    const read: PropertyKey[] = [];
    const options = {
      identity: BOB,
      get signal() {
        read.push("signal");
        return undefined;
      },
      get lockTimeoutMs() {
        read.push("lockTimeoutMs");
        return undefined;
      },
    } as MemoryDeleteOptions;
    expect(await store.delete(bob.id, options)).toBe(true);
    expect(read).toEqual([]);
  });
});
