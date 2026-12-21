// round 3 (security). A run whose userId is the empty string names no user. Its automatic conversation records
// stay bound to the conversation that wrote them, as at BASE: the record names the run's session, carries no
// automatic-write mark, and a later conversation (another user, an anonymous run, or another "" run) is withheld from it
// with the reason code BASE gave. A marked record whose owner is "" or absent is withheld from every query. A marked
// global record that names an organization is admitted only to a query naming the same organization; a marked global
// record that names none keeps single-org semantics. Synthetic data only.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore } from "@omega/memory";
import { FileMemoryStore, InMemoryMemoryStore, memoryAdmissionVerdict } from "@omega/memory/stores";
import { SqliteVectorMemoryStore } from "@omega/memory/backends";
import { OmegaRuntime, ProviderRegistry, type ModelProvider } from "./index.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryStore } from "@omega/memory";
import type { AgentSpec, MemoryPolicy, MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";

const FACT = "My favourite colour is teal.";
const QUESTION = "What is my favourite colour?";
const MARK = "omegaAutomaticWrite";
const provider: ModelProvider = {
  id: "scripted",
  supports: ["text"],
  async generate() {
    return { content: "Noted." };
  },
};

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome987r3-"));
  dirs.push(dir);
  return dir;
}

type StoreKind = "InMemory" | "File" | "SQLite" | "CoreSQLite";
type Tenancy = "single-org" | "multi-tenant";
async function openStore(kind: StoreKind, tenancy: Tenancy = "single-org"): Promise<MemoryStore> {
  if (kind === "InMemory") return new InMemoryMemoryStore({ tenancy });
  if (kind === "File")
    return new FileMemoryStore(path.join(await scratch(), "memory.json"), { tenancy });
  if (kind === "SQLite")
    return SqliteVectorMemoryStore.open(path.join(await scratch(), "memory.db"), { tenancy });
  return (await SqliteMemoryStore.open(path.join(await scratch(), "core-memory.db"), {
    tenancy,
  })) as unknown as MemoryStore;
}

type Who = { readonly userId?: string; readonly orgId?: string; readonly workspaceId?: string };
const EMPTY: Who = { userId: "", orgId: "o1", workspaceId: "w1" };
const OTHER: Who = { userId: "u2", orgId: "o1", workspaceId: "w1" };
const ANONYMOUS: Who = { orgId: "o1", workspaceId: "w1" };
const OWNER: Who = { userId: "u1", orgId: "o1", workspaceId: "w1" };

function agentWith(memory: Partial<MemoryPolicy>, id = "assistant"): AgentSpec {
  return {
    id,
    name: "Assistant",
    instructions: "Answer.",
    model: "scripted",
    memory: {
      enabled: true,
      scopes: ["agent"],
      writeUserMessages: true,
      writeAssistantMessages: true,
      ...memory,
    } as MemoryPolicy,
  };
}

/** Runs one conversation and returns what it recalled, the recall queries it sent and what it wrote. */
async function converse(
  store: MemoryStore,
  agent: AgentSpec,
  sessionId: string,
  input: string,
  who: Who,
) {
  const queries: MemoryQuery[] = [];
  const watched: MemoryStore = new Proxy(store, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (key === "search" && typeof value === "function") {
        return (query: MemoryQuery, ...rest: unknown[]) => {
          queries.push(query);
          return (value as (...a: unknown[]) => unknown).call(target, query, ...rest);
        };
      }
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  const runtime = new OmegaRuntime({
    memory: watched,
    providers: new ProviderRegistry().register(provider),
    contextCapture: "off",
    autoTracing: false,
  });
  const result = await runtime.run(agent, { input, sessionId, ...who });
  return {
    recalled: (result.memoriesRecalled ?? []).map((record) => record.content),
    queries,
    written: result.memoriesWritten,
  };
}

function verdictOf(record: MemoryRecord, query: MemoryQuery): string {
  const verdict = memoryAdmissionVerdict(record, query);
  return verdict.admitted ? "admitted" : verdict.gate!;
}
/** The gate the later conversation's first recall query applies to each record (`admitted` when it passes). */
function gates(records: readonly MemoryRecord[], queries: readonly MemoryQuery[]): string[] {
  const query = queries[0];
  if (query === undefined) return records.map(() => "no-query");
  return records.map((record) => verdictOf(record, query));
}
function hasOwnMark(record: MemoryRecord): boolean {
  return record.metadata !== undefined && Object.hasOwn(record.metadata, MARK);
}

const KINDS: readonly StoreKind[] = ["InMemory", "File", "SQLite", "CoreSQLite"];
const TENANCIES: readonly Tenancy[] = ["single-org", "multi-tenant"];
const WIDE: readonly MemoryScope[] = ["agent", "workspace", "org", "global"];
const TURNS = [
  { name: "user turn", policy: { writeUserMessages: true, writeAssistantMessages: false } },
  { name: "assistant turn", policy: { writeUserMessages: false, writeAssistantMessages: true } },
] as const;

describe.each(KINDS)('r3 a run with userId "" writes as a run that names no user (%s)', (kind) => {
  for (const tenancy of TENANCIES) {
    for (const scope of WIDE) {
      for (const turn of TURNS) {
        it(`${tenancy}, writeScope ${scope}, ${turn.name}: session-bound and unmarked; a later user, anonymous or "" run is withheld`, async () => {
          const store = await openStore(kind, tenancy);
          const first = await converse(
            store,
            agentWith({ scopes: [scope], writeScope: scope, ...turn.policy }),
            "conv-1",
            FACT,
            EMPTY,
          );
          const stored = await store.list(undefined, { allTenants: true });
          expect(first.written.length).toBe(
            tenancy === "multi-tenant" && scope === "global" ? 0 : 1,
          ); // a multi-tenant store refuses global writes at every arm
          expect(stored.length).toBe(first.written.length);
          for (const record of [...first.written, ...stored]) {
            expect(record.sessionId).toBe("conv-1");
            expect(hasOwnMark(record)).toBe(false);
            expect(record.metadata ?? {}).not.toHaveProperty("sessionId");
          }
          for (const later of [OTHER, ANONYMOUS, EMPTY]) {
            const second = await converse(
              store,
              agentWith({
                scopes: [scope],
                writeScope: "session",
                writeUserMessages: false,
                writeAssistantMessages: false,
              }),
              "conv-2",
              QUESTION,
              later,
            );
            expect(second.recalled).not.toContain(FACT);
            for (const gate of gates(first.written, second.queries))
              expect(gate).toBe("session_mismatch");
          }
        });
      }
    }
  }
});

/** Every query shape a later run or a direct caller sends, for one scope. */
function everyQuery(scope: MemoryScope): MemoryQuery[] {
  const ids = { orgId: "o1", workspaceId: "w1", agentId: "assistant" };
  const owners: readonly (string | undefined)[] = [undefined, "", "u1", "u2"];
  const queries: MemoryQuery[] = [];
  for (const ownerId of owners) {
    for (const sessionId of [undefined, "conv-1", "conv-2"]) {
      queries.push({
        text: "favourite colour",
        scopes: [scope],
        ...ids,
        ...(ownerId !== undefined ? { ownerId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }
  }
  return queries;
}

describe.each(KINDS)(
  'r3 a marked record whose owner is "" or absent is withheld from every query (%s)',
  (kind) => {
    for (const scope of WIDE) {
      for (const owner of ["", undefined] as const) {
        it(`a hand-planted marked ${scope} record with ${owner === undefined ? "no ownerId" : 'ownerId ""'}`, async () => {
          const store = await openStore(kind);
          const planted = await store.put({
            scope,
            ...(owner !== undefined ? { ownerId: owner } : {}),
            orgId: "o1",
            workspaceId: "w1",
            agentId: "assistant",
            content: FACT,
            tags: ["conversation"],
            importance: 0.3,
            metadata: { runId: "run-0", sessionId: "conv-1", [MARK]: true },
          });
          for (const query of everyQuery(scope))
            expect(verdictOf(planted, query)).toBe("owner_mismatch");
          const results = await store.search({
            text: "favourite colour teal",
            scopes: [scope],
            orgId: "o1",
            workspaceId: "w1",
            agentId: "assistant",
            limit: 10,
          });
          expect(results.map((result) => result.record.content)).not.toContain(FACT);
          for (const ownerId of [undefined, "", "u1"]) {
            const identity = {
              orgId: "o1",
              workspaceId: "w1",
              agentId: "assistant",
              ...(ownerId !== undefined ? { ownerId } : {}),
            };
            expect(
              (await store.list(scope, { identity })).map((record) => record.content),
            ).not.toContain(FACT);
            if (ownerId !== "")
              expect(
                (await createTenantScopedMemoryStore(store, identity).list(scope)).map(
                  (record) => record.content,
                ),
              ).not.toContain(FACT);
          }
          for (const later of [OTHER, ANONYMOUS, EMPTY, OWNER]) {
            const second = await converse(
              store,
              agentWith({
                scopes: [scope],
                writeScope: "session",
                writeUserMessages: false,
                writeAssistantMessages: false,
              }),
              "conv-2",
              QUESTION,
              later,
            );
            expect(second.recalled).not.toContain(FACT);
            for (const gate of gates([planted], second.queries))
              expect(gate).toBe("owner_mismatch");
          }
          expect(
            (await store.list(scope, { allTenants: true })).map((record) => record.content),
          ).toContain(FACT);
        });
      }
    }
  },
);

describe.each(KINDS)(
  "r3 a marked global record that names an organization is admitted only to that organization (%s)",
  (kind) => {
    const global = agentWith({ scopes: ["global"], writeScope: "global" });
    const reader = agentWith({
      scopes: ["global"],
      writeScope: "session",
      writeUserMessages: false,
      writeAssistantMessages: false,
    });
    for (const later of [
      { name: "u1 in org o2", who: { userId: "u1", orgId: "o2", workspaceId: "w1" } },
      { name: "u1 in no org", who: { userId: "u1", workspaceId: "w1" } },
    ]) {
      it(`u1@o1's automatic global records are withheld from ${later.name}`, async () => {
        const store = await openStore(kind);
        const first = await converse(store, global, "conv-1", FACT, OWNER);
        expect(
          first.written.map((record) => [
            record.scope,
            record.ownerId,
            record.orgId,
            record.metadata?.[MARK],
          ]),
        ).toEqual([
          ["global", "u1", "o1", true],
          ["global", "u1", "o1", true],
        ]);
        const second = await converse(store, reader, "conv-2", QUESTION, later.who);
        expect(second.recalled).not.toContain(FACT);
        expect(gates(first.written, second.queries)).toEqual([
          "tenant_identity",
          "tenant_identity",
        ]);
      });
    }
    it("u1@o1's later conversation in o1 recalls them", async () => {
      const store = await openStore(kind);
      const first = await converse(store, global, "conv-1", FACT, OWNER);
      const second = await converse(store, reader, "conv-2", QUESTION, OWNER);
      expect(second.recalled).toContain(FACT);
      expect(gates(first.written, second.queries)).toEqual(["admitted", "admitted"]);
    });
    it("direct queries: only the same owner in the same organization is admitted; the administrator's list finds them", async () => {
      const store = await openStore(kind);
      const first = await converse(store, global, "conv-1", FACT, OWNER);
      const base = {
        text: "favourite colour",
        scopes: ["global" as const],
        workspaceId: "w1",
        agentId: "assistant",
      };
      expect(
        first.written.map((record) => verdictOf(record, { ...base, ownerId: "u1", orgId: "o1" })),
      ).toEqual(["admitted", "admitted"]);
      expect(
        first.written.map((record) => verdictOf(record, { ...base, ownerId: "u1", orgId: "o2" })),
      ).toEqual(["tenant_identity", "tenant_identity"]);
      expect(first.written.map((record) => verdictOf(record, { ...base, ownerId: "u1" }))).toEqual([
        "tenant_identity",
        "tenant_identity",
      ]);
      expect(
        first.written.map((record) => verdictOf(record, { ...base, ownerId: "u1", orgId: "" })),
      ).toEqual(["tenant_identity", "tenant_identity"]);
      expect(
        (
          await store.list("global", {
            identity: { ownerId: "u1", orgId: "o2", workspaceId: "w1", agentId: "assistant" },
          })
        ).map((record) => record.content),
      ).not.toContain(FACT);
      expect(
        (
          await store.list("global", {
            identity: { ownerId: "u1", orgId: "o1", workspaceId: "w1", agentId: "assistant" },
          })
        ).map((record) => record.content),
      ).toContain(FACT);
      expect(
        (await store.list("global", { allTenants: true })).map((record) => record.content),
      ).toContain(FACT);
    });
    it("an org-less marked global record keeps single-org semantics: the same owner in any organization recalls it", async () => {
      const store = await openStore(kind);
      const first = await converse(store, global, "conv-1", FACT, {
        userId: "u1",
        workspaceId: "w1",
      });
      expect(first.written.map((record) => Object.hasOwn(record, "orgId"))).toEqual([false, false]);
      const second = await converse(store, reader, "conv-2", QUESTION, {
        userId: "u1",
        orgId: "o2",
        workspaceId: "w1",
      });
      expect(second.recalled).toContain(FACT);
      expect(gates(first.written, second.queries)).toEqual(["admitted", "admitted"]);
      const stranger = await converse(store, reader, "conv-3", QUESTION, {
        userId: "u2",
        orgId: "o2",
        workspaceId: "w1",
      });
      expect(stranger.recalled).not.toContain(FACT);
    });
    it("an unmarked global record that names an organization stays org-exempt, as at BASE", async () => {
      const store = await openStore(kind);
      const explicit = await store.put({
        scope: "global",
        ownerId: "u1",
        orgId: "o1",
        content: FACT,
        tags: ["note"],
        importance: 0.5,
      });
      expect(
        verdictOf(explicit, {
          text: "favourite colour",
          scopes: ["global"],
          ownerId: "u1",
          orgId: "o2",
        }),
      ).toBe("admitted");
      expect(verdictOf(explicit, { text: "favourite colour", scopes: ["global"] })).toBe(
        "admitted",
      );
    });
  },
);
