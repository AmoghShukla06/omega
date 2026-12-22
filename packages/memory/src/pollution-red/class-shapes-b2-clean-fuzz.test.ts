/**
 * P-POLL B2 verify repair, H4: on a clean Object.prototype the own-field reads answer what `value[key]` answered before
 * B2 for every shape a caller may pass, not only plain objects: a class instance whose fields are getters on its
 * prototype (an ORM or protobuf model), an `Object.create(base)` option bag, and a mix of own and base fields. A seeded
 * fuzz drives the B2 read paths in @omega/memory (recall queries, the list identity, the tenant view's delete options,
 * ingestion's document, binding and provenance, the vendor clients' options and Supabase's connection target) with each
 * shape and hashes every outcome, refusals included, into one SHA-256 per family. The expected digests were printed by
 * this file run against c753cf487's sources (the port tip B2 builds on, before any B2 step); at 06209c326 (B2.5) the
 * listIdentity, tenantViewDelete and ingestion digests differ. Date is faked to one instant and the global fetch is a
 * recorder.
 *
 * P-POLL B2 close-out verify repair (H1): every family runs a second time with three Proxy shapes (a transparent Proxy
 * over the plain object, one over the class instance, an `Object.create` over one), as its `...Proxy` digest, printed
 * against c753cf487's sources too. At 731c11cef (the close-out head, which read every field of a Proxy as absent) the
 * Proxy digests differ; here a transparent Proxy reads as its target, as it did before B2.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElasticFetchClient } from "../backends/memory-elastic.js";
import { createQdrantFetchClient } from "../backends/memory-qdrant.js";
import { resolveSupabaseConnectionString } from "../backends/memory-supabase-pgvector.js";
import { ingestMemoryDocument } from "../ingest/index.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";

/** The digests this file printed against c753cf487's sources (P_POLL_B2_PRINT=1 prints the current ones). */
const EXPECTED: Readonly<Record<string, string>> = {
  recall: "9fbdf7bcd207516c6047cec3522db41d1baaa87c516c06d7451dc8362e05cc91",
  // T1 FIX2 (org-less ordinary callers fail closed): re-pinned to the value E2B t1digest5 received.
  listIdentity: "1d8fc097493db54cbb3b2fa4e10a2386f7f21a90c0e2061d36fd0fea58a28b8a",
  tenantViewDelete: "e9aeff918b1e1cd7a3c02fc1b4fe2f6af917834a46ffafae683aeb4cc4499258",
  ingestion: "f6f14294707cdde7d2a7aae240ed6ef74adc30cea9f0531f8796aeeda6c3aa24",
  vendorOptions: "167b69c1db66328b80dd44d3489fa3ef26a336864af945ef156351e31205a09a",
  // T1 FIX2 (org-less ordinary callers fail closed): re-pinned to the value E2B t1digest5 received.
  recallProxy: "c067d7069da5e449a518772e3c9b4bf0516b976ed6e8b5bdda9eed1684b1341c",
  // T1 FIX2 (org-less ordinary callers fail closed): re-pinned to the value E2B t1digest5 received.
  listIdentityProxy: "fa4b72638f3a343a8592cd607aecd03f76909a90654d9cf2e3de5cc0d0d06cb3",
  tenantViewDeleteProxy: "58ee02553d391ad53c7bd6757609f394b04c802aaceebdc5c3704f06fe7aa49e",
  // round 5 (NAMES-1/2/3 ingest snapshot): a Proxy document, binding or provenance is refused (snapshot-proxy);
  // re-pinned to the value the snapshot commit received. The class, base and mixed shapes (`ingestion`) read as before.
  // Round 6 (SNAP-2): ingestMemoryDocument takes the snapshot before it validates, so a Proxy document with no binding
  // or provenance is refused as snapshot-proxy where it was refused as an invalid document; re-pinned once more.
  ingestionProxy: "2dcec3ee5f840a165e1b41cf29d3085724d802c745a0c158986b56bfc14029d7",
  vendorOptionsProxy: "a7d41f1591623c78a8d718a329e9b6720f0da34b82066680add5c31fc026b195"
};

const AT = "2026-10-23T00:00:00.000Z";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const SHAPES = ["plain", "class", "base", "mixed"] as const;
/**
 * The Proxy shapes (P-POLL B2 close-out verify repair, H1): a transparent Proxy over the plain object (a reactive or
 * Immer-style object), one over the class instance (an ORM-style record), and an `Object.create` over a transparent
 * Proxy. Each family runs a second time with these, as its `...Proxy` digest.
 */
const PROXY_SHAPES = ["proxy", "proxyOverClass", "overProxy"] as const;
type Shape = (typeof SHAPES)[number] | (typeof PROXY_SHAPES)[number];
/**
 * `fields` as the caller's object: plain; a class instance whose fields are getters on its prototype; an
 * `Object.create(base)` with every field on the base; or the first half own and the rest on the base.
 */
function shaped<T extends object>(shape: Shape, fields: Record<string, unknown>): T {
  if (shape === "proxy") return new Proxy({ ...fields }, {}) as T;
  if (shape === "proxyOverClass") return new Proxy(shaped("class", fields), {}) as T;
  if (shape === "overProxy") return Object.create(new Proxy({ ...fields }, {})) as T;
  if (shape === "plain") return { ...fields } as T;
  if (shape === "class") {
    class Model {}
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(Model.prototype, key, { get: () => value, configurable: true, enumerable: false });
    }
    return new Model() as T;
  }
  if (shape === "base") return Object.create({ ...fields }) as T;
  const entries = Object.entries(fields);
  const half = Math.ceil(entries.length / 2);
  return Object.assign(Object.create(Object.fromEntries(entries.slice(half))), Object.fromEntries(entries.slice(0, half))) as T;
}
/** Some of `pool`'s fields, chosen by `rand`. */
function someOf(rand: () => number, pool: Readonly<Record<string, readonly unknown[]>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, values] of Object.entries(pool)) if (rand() < 0.55) out[field] = pick(rand, values);
  return out;
}
class Digest {
  private readonly hash = createHash("sha256");
  add(value: unknown): void {
    this.hash.update(JSON.stringify(value === undefined ? "<undefined>" : value) + "\n");
  }
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: await run() });
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
    }
  }
  hex(): string {
    return this.hash.digest("hex");
  }
}
const IDS: Readonly<Record<string, readonly string[]>> = { orgId: ["acme", "globex"], workspaceId: ["w1", "w2"], ownerId: ["ada", "bob"], agentId: ["a1", "a2"], sessionId: ["s1"] };
const SCOPES = ["global", "org", "workspace", "user", "agent", "session"] as const;

async function seededStore(rand: () => number, options?: object): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore(options as never);
  for (let index = 0; index < 8; index += 1) {
    const ids = someOf(rand, IDS);
    await store.put({ scope: pick(rand, SCOPES), content: `invoice note ${index}`, tags: [], importance: 0.5, ...ids, orgId: (ids.orgId as string | undefined) ?? "acme" } as never)
      .catch(() => undefined);
  }
  return store;
}

function familiesFor(shapes: readonly Shape[]): Record<string, () => Promise<string>> {
  return {
    async recall() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(AT));
      const rand = mulberry32(0xb2_c1);
      const digest = new Digest();
      for (let run = 0; run < 24; run += 1) {
        const store = await seededStore(rand);
        for (const shape of shapes) {
          const query = shaped(shape, { text: "invoice note", scopes: [pick(rand, SCOPES), pick(rand, SCOPES)], limit: 20, ...someOf(rand, IDS) });
          await digest.addOutcome(async () => (await store.search(query as never)).map((hit) => hit.record.content).sort());
        }
      }
      return digest.hex();
    },

    async listIdentity() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(AT));
      const rand = mulberry32(0xb2_c2);
      const digest = new Digest();
      for (let run = 0; run < 24; run += 1) {
        const store = await seededStore(rand, pick(rand, [{ tenancy: "multi-tenant" }, { tenancy: "single-org" }]));
        for (const shape of shapes) {
          const roll = rand();
          const options = roll < 0.2 ? shaped(shape, {}) : shaped(shape, { identity: roll < 0.3 ? null : shaped(shape, someOf(rand, IDS)) });
          await digest.addOutcome(async () => (await store.list(undefined, options as never)).map((record) => record.content).sort());
        }
      }
      return digest.hex();
    },

    async tenantViewDelete() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(AT));
      const rand = mulberry32(0xb2_c3);
      const digest = new Digest();
      for (let run = 0; run < 24; run += 1) {
        const store = await seededStore(rand);
        const view = createTenantScopedMemoryStore(store, { orgId: "acme", ...someOf(rand, { ownerId: ["ada"], workspaceId: ["w1"] }) });
        const ids = (await store.list()).map((record) => record.id);
        for (const shape of shapes) {
          const options = shaped(shape, someOf(rand, { allTenants: [true, false, undefined], actor: ["ops"] }));
          await digest.addOutcome(async () => {
            const removed = await view.delete(pick(rand, ids), options as never);
            return { removed, left: (await store.list()).length };
          });
        }
      }
      return digest.hex();
    },

    async ingestion() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(AT));
      const rand = mulberry32(0xb2_c4);
      const digest = new Digest();
      for (let run = 0; run < 20; run += 1) {
        for (const shape of shapes) {
          const store = new InMemoryMemoryStore();
          const binding = rand() < 0.15 ? undefined : shaped(shape, pick(rand, [{ scope: "agent", agentId: "a1" }, { scope: "workspace", workspaceId: "w1" }, { scope: "user", ownerId: "ada" }]));
          const provenance = rand() < 0.15 ? undefined : shaped(shape, { sourceUri: "file:///note.txt", channel: "upload", actor: "bob", ...someOf(rand, { extra: [{ page: 1 }], sourceUpdatedAt: ["2026-10-01T00:00:00.000Z"] }) });
          const document = shaped(shape, { id: `doc-${run}`, text: "quarterly note. invoices are due friday.", ...(binding !== undefined ? { binding } : {}), ...(provenance !== undefined ? { provenance } : {}) });
          await digest.addOutcome(async () => {
            await ingestMemoryDocument(document as never, { store });
            return (await store.list()).map((record) => ({ scope: record.scope, workspaceId: record.workspaceId ?? null, ownerId: record.ownerId ?? null, agentId: record.agentId ?? null, metadata: record.metadata ?? null }));
          });
        }
      }
      return digest.hex();
    },

    async vendorOptions() {
      const rand = mulberry32(0xb2_c5);
      const digest = new Digest();
      const seen: string[] = [];
      vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers as HeadersInit | undefined);
        seen.push(`${new URL(String(url)).host} ${headers.get("authorization") ?? "-"} ${headers.get("api-key") ?? "-"}`);
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      });
      for (let run = 0; run < 24; run += 1) {
        for (const shape of shapes) {
          const options = shaped(shape, someOf(rand, { url: ["http://es.example.invalid:9200", "http://qd.example.invalid:6333"], apiKey: ["k1"], username: ["u1"], password: ["p1"] }));
          await digest.addOutcome(async () => {
            seen.length = 0;
            await createElasticFetchClient(options as never).request("GET", "/").catch(() => undefined);
            await createQdrantFetchClient(options as never).request("GET", "/").catch(() => undefined);
            return [...seen];
          });
          const target = shaped(shape, someOf(rand, { projectRef: ["ref-1"], password: ["pw"], host: ["db.example.invalid"], port: [6543], database: ["own"], user: ["own-user"], sslmode: ["disable"] }));
          await digest.addOutcome(() => resolveSupabaseConnectionString(target as never));
        }
      }
      return digest.hex();
    }
  };
}
const families: Record<string, () => Promise<string>> = {
  ...familiesFor(SHAPES),
  ...Object.fromEntries(Object.entries(familiesFor(PROXY_SHAPES)).map(([name, family]) => [`${name}Proxy`, family]))
};

describe("P-POLL B2 verify repair H4: class, base, mixed and Proxy shapes read as before B2 on a clean prototype (@omega/memory)", () => {
  for (const [name, family] of Object.entries(families)) {
    it(`${name}: the seeded digest equals c753cf487's`, async () => {
      assertObjectPrototypeClean();
      const digest = await family();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      expect(digest).toBe(EXPECTED[name]);
      assertObjectPrototypeClean();
    });
  }
});
