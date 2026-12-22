// an automatic conversation write at `user` or `agent` scope is recalled in the same owner's later
// conversations. A run that names its user keeps the run's session in `metadata.sessionId` and names a session on the
// record only at `session` scope, so the record's session does not confine it to the conversation that wrote it. Every other
// boundary withholds it with the reason code it had before: another owner, organization, workspace or agent, a
// multi-tenant store with no organization, a tenant view of another identity, and session-scope writes.
// Synthetic data only.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore } from "@omega/memory";
import { FileMemoryStore, InMemoryMemoryStore, memoryAdmissionVerdict } from "@omega/memory/stores";
import { SqliteVectorMemoryStore } from "@omega/memory/backends";
import { OmegaRuntime, ProviderRegistry, type ModelProvider } from "./index.js";
import type { MemoryStore } from "@omega/memory";
import type { AgentSpec, MemoryPolicy, MemoryQuery, MemoryRecord } from "./types.js";

const FACT = "My favourite colour is teal.";
const QUESTION = "What is my favourite colour?";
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref987-"));
  dirs.push(dir);
  return dir;
}

type StoreKind = "InMemory" | "File" | "SQLite";
type Tenancy = "single-org" | "multi-tenant";
async function openStore(kind: StoreKind, tenancy: Tenancy = "single-org"): Promise<MemoryStore> {
  if (kind === "InMemory") return new InMemoryMemoryStore({ tenancy });
  if (kind === "File")
    return new FileMemoryStore(path.join(await scratch(), "memory.json"), { tenancy });
  return SqliteVectorMemoryStore.open(path.join(await scratch(), "memory.db"), { tenancy });
}

type Who = { readonly userId?: string; readonly orgId?: string; readonly workspaceId?: string };
const OWNER: Who = { userId: "u1", orgId: "o1", workspaceId: "w1" };

function agentWith(memory: Partial<MemoryPolicy>, id = "assistant"): AgentSpec {
  return {
    id,
    name: "Assistant",
    instructions: "Answer.",
    model: "scripted",
    memory: {
      enabled: true,
      scopes: ["user"],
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

/** The gate the conversation-2 recall query applies to each conversation-1 record (`admitted` when it passes). */
function gates(records: readonly MemoryRecord[], queries: readonly MemoryQuery[]): string[] {
  const query = queries[0];
  if (query === undefined) return ["no-query"];
  return records.map((record) => {
    const verdict = memoryAdmissionVerdict(record, { ...query, text: query.text });
    return verdict.admitted ? "admitted" : verdict.gate;
  });
}

const KINDS: readonly StoreKind[] = ["InMemory", "File", "SQLite"];

describe.each(KINDS)(
  "automatic user/agent-scope writes reach the owner's later conversations (%s)",
  (kind) => {
    it("writeScope user: a fact written in conversation 1 is recalled in conversation 2 by the same owner", async () => {
      const store = await openStore(kind);
      const agent = agentWith({ scopes: ["user"], writeScope: "user" });
      const first = await converse(store, agent, "conv-1", FACT, OWNER);
      expect(first.written.map((record) => record.scope)).toEqual(["user", "user"]);
      const second = await converse(store, agent, "conv-2", QUESTION, OWNER);
      expect(second.recalled).toContain(FACT);
      expect(gates(first.written, second.queries)).toEqual(["admitted", "admitted"]);
    });

    it("scopes [user, agent]: the derived user-scope write is recalled in conversation 2", async () => {
      const store = await openStore(kind);
      const agent = agentWith({ scopes: ["user", "agent"] });
      const first = await converse(store, agent, "conv-1", FACT, OWNER);
      expect(first.written.map((record) => record.scope)).toEqual(["user", "user"]);
      const second = await converse(store, agent, "conv-2", QUESTION, OWNER);
      expect(second.recalled).toContain(FACT);
    });

    it("writeScope agent: the agent's own later conversation with the same owner recalls the fact", async () => {
      const store = await openStore(kind);
      const agent = agentWith({ scopes: ["agent"], writeScope: "agent" });
      const first = await converse(store, agent, "conv-1", FACT, OWNER);
      expect(first.written.map((record) => record.scope)).toEqual(["agent", "agent"]);
      const second = await converse(store, agent, "conv-2", QUESTION, OWNER);
      expect(second.recalled).toContain(FACT);
    });

    it("the record names no session at user scope and keeps the run's session in metadata.sessionId", async () => {
      const store = await openStore(kind);
      const first = await converse(
        store,
        agentWith({ scopes: ["user"], writeScope: "user" }),
        "conv-1",
        FACT,
        OWNER,
      );
      for (const record of first.written) {
        expect(Object.hasOwn(record, "sessionId")).toBe(false);
        expect(record).toMatchObject({
          scope: "user",
          ownerId: "u1",
          orgId: "o1",
          workspaceId: "w1",
          agentId: "assistant",
        });
        expect(record.metadata?.sessionId).toBe("conv-1");
      }
    });
  },
);

describe.each(KINDS)(
  "negatives: the fact stays withheld, with the reason code it had before (%s)",
  (kind) => {
    const policy = { scopes: ["user"], writeScope: "user" } as const;
    async function across(second: Who, secondAgent = agentWith(policy)) {
      const store = await openStore(kind);
      const first = await converse(store, agentWith(policy), "conv-1", FACT, OWNER);
      const later = await converse(store, secondAgent, "conv-2", QUESTION, second);
      return { recalled: later.recalled, gates: gates(first.written, later.queries) };
    }

    it("another owner", async () => {
      expect(await across({ ...OWNER, userId: "u2" })).toEqual({
        recalled: [],
        gates: ["tenant_identity", "tenant_identity"],
      });
    });
    it("another organization", async () => {
      expect(await across({ ...OWNER, orgId: "o2" })).toEqual({
        recalled: [],
        gates: ["tenant_identity", "tenant_identity"],
      });
    });
    it("another workspace", async () => {
      expect(await across({ ...OWNER, workspaceId: "w2" })).toEqual({
        recalled: [],
        gates: ["workspace_mismatch", "workspace_mismatch"],
      });
    });
    it("another agent reading the owner's user-scope records", async () => {
      expect(await across(OWNER, agentWith(policy, "other-agent"))).toEqual({
        recalled: [],
        gates: ["agent_mismatch", "agent_mismatch"],
      });
    });
    it("another agent where the writes are agent-scoped", async () => {
      const store = await openStore(kind);
      const agentPolicy = { scopes: ["agent"], writeScope: "agent" } as const;
      const first = await converse(store, agentWith(agentPolicy), "conv-1", FACT, OWNER);
      const later = await converse(
        store,
        agentWith(agentPolicy, "other-agent"),
        "conv-2",
        QUESTION,
        OWNER,
      );
      expect({ recalled: later.recalled, gates: gates(first.written, later.queries) }).toEqual({
        recalled: [],
        gates: ["tenant_identity", "tenant_identity"],
      });
    });
    it("session-scope automatic writes stay session-bound", async () => {
      const store = await openStore(kind);
      const agent = agentWith({ scopes: ["session", "user"] });
      const first = await converse(store, agent, "conv-1", FACT, OWNER);
      expect(first.written.map((record) => record.scope)).toEqual(["session", "session"]);
      for (const record of first.written) {
        expect(record.sessionId).toBe("conv-1");
        expect(Object.hasOwn(record.metadata ?? {}, "sessionId")).toBe(false);
      }
      const later = await converse(store, agent, "conv-2", QUESTION, OWNER);
      expect({ recalled: later.recalled, gates: gates(first.written, later.queries) }).toEqual({
        recalled: [],
        gates: ["tenant_identity", "tenant_identity"],
      });
    });
    it("a record written before this change, stamped with its session, stays session-bound", async () => {
      const store = await openStore(kind);
      const earlier = await store.put({
        scope: "user",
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
      const later = await converse(store, agentWith(policy), "conv-2", QUESTION, OWNER);
      expect({ recalled: later.recalled, gates: gates([earlier], later.queries) }).toEqual({
        recalled: [],
        gates: ["session_mismatch"],
      });
    });
    it("a multi-tenant store and a run that names no organization: nothing is written or recalled", async () => {
      const store = await openStore(kind, "multi-tenant");
      const agent = agentWith(policy);
      const noOrg = { userId: "u1", workspaceId: "w1" };
      const first = await converse(store, agent, "conv-1", FACT, noOrg);
      expect(first.written).toEqual([]);
      expect(await store.list(undefined, { allTenants: true })).toEqual([]);
      const later = await converse(store, agent, "conv-2", QUESTION, noOrg).then(
        (outcome) => outcome.recalled,
        (error: Error) => error.name,
      );
      expect(
        later === "MemoryIdentityRequiredError" ||
          later === "MemoryScopeError" ||
          (Array.isArray(later) && later.length === 0),
      ).toBe(true);
    });
    it("a tenant view of another identity", async () => {
      const store = await openStore(kind);
      const mine = createTenantScopedMemoryStore(store, {
        ownerId: "u1",
        orgId: "o1",
        workspaceId: "w1",
      });
      const theirs = createTenantScopedMemoryStore(store, {
        ownerId: "u2",
        orgId: "o1",
        workspaceId: "w1",
      });
      const first = await converse(mine, agentWith(policy), "conv-1", FACT, OWNER);
      const later = await converse(theirs, agentWith(policy), "conv-2", QUESTION, {
        ...OWNER,
        userId: "u2",
      });
      expect({ recalled: later.recalled, gates: gates(first.written, later.queries) }).toEqual({
        recalled: [],
        gates: ["tenant_identity", "tenant_identity"],
      });
    });
    it("control: the owner's own tenant view recalls the fact in conversation 2", async () => {
      const store = await openStore(kind);
      const mine = createTenantScopedMemoryStore(store, {
        ownerId: "u1",
        orgId: "o1",
        workspaceId: "w1",
      });
      await converse(mine, agentWith(policy), "conv-1", FACT, OWNER);
      expect(
        (await converse(mine, agentWith(policy), "conv-2", QUESTION, OWNER)).recalled,
      ).toContain(FACT);
    });
  },
);

describe.each(KINDS)(
  "pinned for security review: an agent-scope record and a run that names no user (%s)",
  (kind) => {
    // Round 2 (security): the automatic record carries `metadata.omegaAutomaticWrite: true`, and the admission law admits a
    // marked record that names an owner only to a query naming the same owner, so a run of the same agent that names no
    // user is withheld at `owner_mismatch`. At BASE the record's session withheld it (`session_mismatch`).
    it("the same agent, no user on the later run: withheld", async () => {
      const store = await openStore(kind);
      const agentPolicy = { scopes: ["agent"], writeScope: "agent" } as const;
      const first = await converse(store, agentWith(agentPolicy), "conv-1", FACT, OWNER);
      const later = await converse(store, agentWith(agentPolicy), "conv-2", QUESTION, {
        orgId: "o1",
        workspaceId: "w1",
      });
      expect(gates(first.written, later.queries)).toEqual(["owner_mismatch", "owner_mismatch"]);
    });
  },
);

describe.each(KINDS)("a run that names no user writes as at BASE (%s)", (kind) => {
  it("scopes [user, agent] without a user write session-bound agent records that another user's later conversation does not recall", async () => {
    const store = await openStore(kind);
    const agent = agentWith({ scopes: ["user", "agent"] });
    const first = await converse(store, agent, "conv-1", FACT, { orgId: "o1", workspaceId: "w1" });
    expect(first.written.map((record) => record.scope)).toEqual(["agent", "agent"]);
    for (const record of first.written) {
      expect(record.sessionId).toBe("conv-1");
      expect(Object.hasOwn(record.metadata ?? {}, "sessionId")).toBe(false);
    }
    const later = await converse(store, agent, "conv-2", QUESTION, { ...OWNER, userId: "u2" });
    expect({ recalled: later.recalled, gates: gates(first.written, later.queries) }).toEqual({
      recalled: [],
      gates: ["session_mismatch", "session_mismatch"],
    });
  });
});
