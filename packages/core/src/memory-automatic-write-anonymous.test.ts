// round 2 (security): an automatic conversation record that names its owner is admitted only to a query that
// names the same owner. A run that names no user, or names another user, is withheld from a named user's automatic
// agent, workspace, org and global records (gate `owner_mismatch`). The same user's later conversation still recalls
// them. Explicit agent-scope writes and records stamped with a session keep the admission they had at BASE, and a
// caller-written record that carries the automatic mark itself is admitted to no query its unmarked twin is not.
// Synthetic data only.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore } from "@omega/memory";
import { FileMemoryStore, InMemoryMemoryStore, memoryAdmissionVerdict } from "@omega/memory/stores";
import { SqliteVectorMemoryStore } from "@omega/memory/backends";
import type { ConversationFactInput, ConversationFactWriter } from "@omega/memory/ingest";
import { OmegaRuntime, ProviderRegistry, type ModelProvider } from "./index.js";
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome987r2-"));
  dirs.push(dir);
  return dir;
}

type StoreKind = "InMemory" | "File" | "SQLite";
async function openStore(kind: StoreKind): Promise<MemoryStore> {
  if (kind === "InMemory") return new InMemoryMemoryStore();
  if (kind === "File") return new FileMemoryStore(path.join(await scratch(), "memory.json"));
  return SqliteVectorMemoryStore.open(path.join(await scratch(), "memory.db"));
}

type Who = { readonly userId?: string; readonly orgId?: string; readonly workspaceId?: string };
const OWNER: Who = { userId: "u1", orgId: "o1", workspaceId: "w1" };
const ANONYMOUS: Who = { orgId: "o1", workspaceId: "w1" };
const OTHER: Who = { ...OWNER, userId: "u2" };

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
  factWriter?: ConversationFactWriter,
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
    ...(factWriter !== undefined
      ? { conversationFactWriter: factWriter, conversationFactTimeoutMs: 1000 }
      : {}),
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
  if (query === undefined) return ["no-query"];
  return records.map((record) => verdictOf(record, query));
}

const KINDS: readonly StoreKind[] = ["InMemory", "File", "SQLite"];
const WIDE: readonly MemoryScope[] = ["agent", "workspace", "org", "global"];
const ANONYMOUS_SCOPES: readonly (readonly MemoryScope[])[] = [["agent"], ["agent", "workspace"]];

/** A named user's conversation 1 writes automatic records at `scope`; conversation 2 by `later` recalls with `recallScopes`. */
async function across(
  kind: StoreKind,
  scope: MemoryScope,
  later: Who,
  recallScopes: readonly MemoryScope[] = [scope],
) {
  const store = await openStore(kind);
  const first = await converse(
    store,
    agentWith({ scopes: [scope], writeScope: scope }),
    "conv-1",
    FACT,
    OWNER,
  );
  const scopes = [...new Set([...recallScopes, scope])];
  const second = await converse(
    store,
    agentWith({ scopes, writeScope: "session" }),
    "conv-2",
    QUESTION,
    later,
  );
  return { store, first, second, gates: gates(first.written, second.queries) };
}

describe.each(KINDS)(
  "r2 a named user's automatic records are withheld from a run that names no user (%s)",
  (kind) => {
    for (const scope of WIDE) {
      for (const base of ANONYMOUS_SCOPES) {
        it(`anonymous [${base.join(", ")}] run vs automatic ${scope} records: withheld`, async () => {
          const { first, second, gates: seen } = await across(kind, scope, ANONYMOUS, base);
          expect(first.written.map((record) => record.scope)).toEqual([scope, scope]);
          expect(second.recalled).not.toContain(FACT);
          expect(seen.filter((gate) => gate === "admitted")).toEqual([]);
        });
      }
      it(`another named user vs automatic ${scope} records: withheld`, async () => {
        const { second, gates: seen } = await across(kind, scope, OTHER);
        expect(second.recalled).not.toContain(FACT);
        expect(seen.filter((gate) => gate === "admitted")).toEqual([]);
      });
      it(`the same named user in a later conversation recalls automatic ${scope} records`, async () => {
        const { second, gates: seen } = await across(kind, scope, OWNER);
        expect(second.recalled).toContain(FACT);
        expect(seen).toEqual(["admitted", "admitted"]);
      });
    }

    it("an owner-less query and an owner-less list in the same org and workspace withhold them; the administrator's list does not", async () => {
      for (const scope of WIDE) {
        const store = await openStore(kind);
        const first = await converse(
          store,
          agentWith({ scopes: [scope], writeScope: scope }),
          "conv-1",
          FACT,
          OWNER,
        );
        const ids = { orgId: "o1", workspaceId: "w1", agentId: "assistant" };
        const results = await store.search({
          text: "favourite colour teal",
          scopes: [scope],
          ...ids,
          limit: 10,
        });
        expect(results.map((result) => result.record.content)).not.toContain(FACT);
        expect(
          first.written.map((record) =>
            verdictOf(record, { text: "favourite colour", scopes: [scope], ...ids }),
          ),
        ).not.toContain("admitted");
        expect(
          (await store.list(scope, { identity: ids })).map((record) => record.content),
        ).not.toContain(FACT);
        expect(
          (await createTenantScopedMemoryStore(store, ids).list(scope)).map(
            (record) => record.content,
          ),
        ).not.toContain(FACT);
        expect(
          (await store.list(scope, { allTenants: true })).map((record) => record.content),
        ).toContain(FACT);
        expect(
          (await store.list(scope, { identity: { ...ids, ownerId: "u1" } })).map(
            (record) => record.content,
          ),
        ).toContain(FACT);
      }
    });
  },
);

describe.each(KINDS)("r2 the reason code: owner_mismatch (%s)", (kind) => {
  for (const scope of WIDE) {
    it(`anonymous run and another user vs automatic ${scope} records`, async () => {
      expect((await across(kind, scope, ANONYMOUS, ["agent", "workspace"])).gates).toEqual([
        "owner_mismatch",
        "owner_mismatch",
      ]);
      expect((await across(kind, scope, OTHER)).gates).toEqual([
        "owner_mismatch",
        "owner_mismatch",
      ]);
    });
  }
  it("the automatic records carry the mark; session-bound writes and runs without a user do not", async () => {
    const store = await openStore(kind);
    const owned = await converse(
      store,
      agentWith({ scopes: ["agent"], writeScope: "agent" }),
      "conv-1",
      FACT,
      OWNER,
    );
    expect(owned.written.map((record) => record.metadata?.[MARK])).toEqual([true, true]);
    const session = await converse(
      store,
      agentWith({ scopes: ["session"], writeScope: "session" }),
      "conv-2",
      FACT,
      OWNER,
    );
    expect(session.written.map((record) => Object.hasOwn(record.metadata ?? {}, MARK))).toEqual([
      false,
      false,
    ]);
    const anonymous = await converse(
      store,
      agentWith({ scopes: ["agent"], writeScope: "agent" }),
      "conv-3",
      FACT,
      ANONYMOUS,
    );
    expect(anonymous.written.map((record) => Object.hasOwn(record.metadata ?? {}, MARK))).toEqual([
      false,
      false,
    ]);
  });
});

describe.each(KINDS)("r2 BASE semantics kept (%s)", (kind) => {
  const later = {
    text: "favourite colour",
    scopes: ["agent" as const],
    orgId: "o1",
    workspaceId: "w1",
    agentId: "assistant",
    sessionId: "conv-2",
  };
  it("an explicit agent-scope record that names an owner is admitted to an anonymous run, as at BASE", async () => {
    const store = await openStore(kind);
    const explicit = await store.put({
      scope: "agent",
      ownerId: "u1",
      orgId: "o1",
      workspaceId: "w1",
      agentId: "assistant",
      content: FACT,
      tags: ["note"],
      importance: 0.5,
    });
    const second = await converse(
      store,
      agentWith({ scopes: ["agent"], writeScope: "session" }),
      "conv-2",
      QUESTION,
      ANONYMOUS,
    );
    expect(second.recalled).toContain(FACT);
    expect(gates([explicit], second.queries)).toEqual(["admitted"]);
  });
  it("a record stamped with its session keeps its BASE admission: its own session admits an anonymous query, another withholds it", async () => {
    const store = await openStore(kind);
    const stamped = await store.put({
      scope: "agent",
      ownerId: "u1",
      orgId: "o1",
      workspaceId: "w1",
      agentId: "assistant",
      sessionId: "conv-0",
      content: FACT,
      tags: ["conversation"],
      importance: 0.3,
      metadata: { runId: "run-0" },
    });
    expect(verdictOf(stamped, { ...later, sessionId: "conv-0" })).toBe("admitted");
    expect(verdictOf(stamped, later)).toBe("session_mismatch");
    expect(verdictOf(stamped, { ...later, ownerId: "u2" })).toBe("owner_mismatch");
  });
  it("a run that names no user writes session-bound, unmarked records, as at BASE", async () => {
    const store = await openStore(kind);
    const first = await converse(
      store,
      agentWith({ scopes: ["agent"], writeScope: "agent" }),
      "conv-1",
      FACT,
      ANONYMOUS,
    );
    for (const record of first.written) {
      expect(record.sessionId).toBe("conv-1");
      expect(record.metadata ?? {}).not.toHaveProperty(MARK);
    }
  });
});

describe.each(KINDS)(
  "r2 a caller-written record that forges the mark gains nothing (%s)",
  (kind) => {
    const queries: readonly MemoryQuery[] = [
      {
        text: "favourite colour",
        scopes: ["agent", "workspace", "org", "global"],
        orgId: "o1",
        workspaceId: "w1",
        agentId: "assistant",
      },
      {
        text: "favourite colour",
        scopes: ["agent", "workspace", "org", "global"],
        ownerId: "u1",
        orgId: "o1",
        workspaceId: "w1",
        agentId: "assistant",
      },
      {
        text: "favourite colour",
        scopes: ["agent", "workspace", "org", "global"],
        ownerId: "u2",
        orgId: "o1",
        workspaceId: "w1",
        agentId: "assistant",
      },
      {
        text: "favourite colour",
        scopes: ["agent", "workspace", "org", "global"],
        ownerId: "u1",
        orgId: "o2",
        workspaceId: "w1",
        agentId: "assistant",
      },
    ];
    const marks: readonly (boolean | string | number | { readonly value: boolean })[] = [
      true,
      "true",
      1,
      false,
      { value: true },
    ];
    it("each forged mark is admitted to a subset of the queries that admit its unmarked twin", async () => {
      const store = await openStore(kind);
      for (const scope of WIDE) {
        for (const owner of [undefined, "u1"]) {
          const binding = {
            scope,
            ...(owner !== undefined ? { ownerId: owner } : {}),
            orgId: "o1",
            workspaceId: "w1",
            agentId: "assistant",
          };
          const twin = await store.put({
            ...binding,
            content: `${FACT} ${scope}`,
            tags: ["note"],
            importance: 0.5,
          });
          for (const mark of marks) {
            const forged = await store.put({
              ...binding,
              content: `${FACT} ${scope}`,
              tags: ["note"],
              importance: 0.5,
              metadata: { [MARK]: mark },
            });
            for (const query of queries) {
              if (verdictOf(forged, query) === "admitted")
                expect(verdictOf(twin, query)).toBe("admitted");
            }
          }
        }
      }
    });
    it("a query that carries the mark itself reaches nothing more", async () => {
      const store = await openStore(kind);
      const first = await converse(
        store,
        agentWith({ scopes: ["agent"], writeScope: "agent" }),
        "conv-1",
        FACT,
        OWNER,
      );
      const forgedQuery = {
        text: "favourite colour",
        scopes: ["agent" as const],
        orgId: "o1",
        workspaceId: "w1",
        agentId: "assistant",
        [MARK]: true,
        metadata: { [MARK]: true },
      } as unknown as MemoryQuery;
      expect(first.written.map((record) => verdictOf(record, forgedQuery))).not.toContain(
        "admitted",
      );
    });
  },
);

describe.each(["InMemory", "File"] as const)(
  "r2 a consolidation write and an update keep the mark (%s)",
  (kind) => {
    it("a consolidation that drops the mark from the metadata leaves the record marked and withheld from an anonymous query", async () => {
      const store = (await openStore(kind)) as unknown as InMemoryMemoryStore;
      const first = await converse(
        store,
        agentWith({ scopes: ["agent"], writeScope: "agent" }),
        "conv-1",
        FACT,
        OWNER,
      );
      const record = first.written[0]!;
      const saved = await store.applyConsolidationWrite({
        ...record,
        kind: "semantic",
        metadata: { runId: "rewritten" },
      });
      expect(saved.metadata?.[MARK]).toBe(true);
      expect(
        verdictOf(saved, {
          text: "favourite colour",
          scopes: ["agent"],
          orgId: "o1",
          workspaceId: "w1",
          agentId: "assistant",
        }),
      ).toBe("owner_mismatch");
      const { metadata: _dropped, ...bare } = record;
      const stripped = await store.applyConsolidationWrite({ ...bare, kind: "semantic" });
      expect(stripped.metadata?.[MARK]).toBe(true);
    });
    it("an update that replaces the metadata leaves the record marked and withheld from an anonymous query", async () => {
      const store = (await openStore(kind)) as unknown as InMemoryMemoryStore;
      const first = await converse(
        store,
        agentWith({ scopes: ["agent"], writeScope: "agent" }),
        "conv-1",
        FACT,
        OWNER,
      );
      const updated = await store.update(first.written[0]!.id, {
        metadata: { runId: "rewritten" },
      });
      expect(updated?.metadata).toMatchObject({ runId: "rewritten", [MARK]: true });
      expect(
        verdictOf(updated!, {
          text: "favourite colour",
          scopes: ["agent"],
          orgId: "o1",
          workspaceId: "w1",
          agentId: "assistant",
        }),
      ).toBe("owner_mismatch");
    });
  },
);

function teal(input: ConversationFactInput): unknown {
  const user = input.sources.find((s) => s.role === "user")!;
  return {
    facts: [
      {
        subject: "user",
        relation: "favourite_colour",
        object: "teal",
        content: "The user's favourite colour is teal.",
        kind: "preference",
        assertionStatus: "asserted",
        negated: false,
        event: false,
        supports: [
          { recordId: user.recordId, start: user.start, end: user.end, quote: user.content },
        ],
      },
    ],
  };
}

describe.each(KINDS)(
  "r2 derived conversation facts of a named user's agent-scope write (%s)",
  (kind) => {
    it("carry the mark and are withheld from an anonymous query and another user, admitted to the same user", async () => {
      const store = await openStore(kind);
      const writer: ConversationFactWriter = async (input) =>
        teal(input) as Awaited<ReturnType<ConversationFactWriter>>;
      await converse(
        store,
        agentWith({ scopes: ["agent"], writeScope: "agent" }),
        "conv-1",
        FACT,
        OWNER,
        writer,
      );
      const facts = (await store.list(undefined, { allTenants: true })).filter(
        (record) => record.metadata?.fact !== undefined,
      );
      expect(facts.map((record) => [record.scope, record.ownerId])).toEqual([["agent", "u1"]]);
      const later = {
        text: "favourite colour",
        scopes: ["agent" as const],
        orgId: "o1",
        workspaceId: "w1",
        agentId: "assistant",
        sessionId: "conv-2",
      };
      expect(facts.map((record) => verdictOf(record, later))).toEqual(["owner_mismatch"]);
      expect(facts.map((record) => verdictOf(record, { ...later, ownerId: "u2" }))).toEqual([
        "owner_mismatch",
      ]);
      expect(facts.map((record) => verdictOf(record, { ...later, ownerId: "u1" }))).toEqual([
        "admitted",
      ]);
    });
  },
);
