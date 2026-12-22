import { compactionOption } from "./context.js";
import { createHash } from "node:crypto";
import { DEFAULT_EMBEDDING_WEIGHT, InMemoryMemoryStore, type MemoryEmbedder, type MemoryEmbedding,
  type JsonObject, type MemoryEmbeddingKind, type MemoryRecord } from "@omega/core";
import type { OmegaAgentSessionErrorCode } from "./session-errors.js";
import { SKILL_LIMITS } from "./skills.js";
import type { CreateOmegaAgentOptions, OmegaAgentMemoryRetrievalOptions } from "./types.js";

type Refuse = (code: OmegaAgentSessionErrorCode, problem: string) => never;
/**
 * The search options of the store that writes the scope: no embedder, selector or graph; core's default lexical leg.
 * Semantic recall (an explicit `memory.retrieval` or the process default) is passed to {@link searchable} by the
 * scope store, always through its {@link memoizedEmbedder}, so a recall never re-embeds the whole scope.
 */
export const STORE_OPTIONS = { embedder: null, selector: null, graph: false } as const;
export interface ResolvedMemoryRetrieval {
  readonly embedder: MemoryEmbedder & { readonly id: string };
  readonly embeddingWeight: number;
}

const INVALID_RETRIEVAL = "memory.retrieval requires only an embedder with a non-empty id and embed(), optional embedMany(), and an optional finite positive embeddingWeight";
// Match session-schema's config.features bound: JSON characters (including escaping), not raw id length.
function assertFeatureBudget(features: JsonObject): void {
  if (JSON.stringify(features).length > 4096) throw new Error(INVALID_RETRIEVAL);
}

/** Validate before provider resolution; never echo host values or errors into the refusal. */
export function resolveMemoryRetrieval(options: OmegaAgentMemoryRetrievalOptions | undefined): ResolvedMemoryRetrieval | undefined {
  if (options === undefined) return undefined;
  try {
    if (options === null || typeof options !== "object" || Array.isArray(options)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(options)) || !Object.hasOwn(options, "embedder")
      || Reflect.ownKeys(options).some((key) => key !== "embedder" && key !== "embeddingWeight")) throw new Error();
    const host = options.embedder, weight = options.embeddingWeight ?? DEFAULT_EMBEDDING_WEIGHT;
    if (host === null || typeof host !== "object" || Array.isArray(host)) throw new Error();
    const id = host.id, embed = host.embed, embedMany = host.embedMany;
    if (typeof id !== "string" || !id.trim() || typeof embed !== "function"
      || (embedMany !== undefined && typeof embedMany !== "function")
      || (options.embeddingWeight !== undefined && typeof options.embeddingWeight !== "number")
      || !Number.isFinite(weight) || weight <= 0) throw new Error();
    // Even the smallest valid scope must fit; create-time preflight accounts for the actual batteries.
    assertFeatureBudget({ memory: { scope: "x", retrieval: { embedderId: id } } });
    const checkIdentity = () => { if (host.id !== id) throw new Error(); };
    // Capture methods and id once, preserving host `this`; changing the vector space requires a new handle.
    const embedder = Object.freeze({ id,
      async embed(text: string, kind?: MemoryEmbeddingKind) {
        checkIdentity(); const vector = await embed.call(host, text, kind); checkIdentity(); return vector;
      },
      ...(embedMany ? { async embedMany(texts: readonly string[], kind?: MemoryEmbeddingKind) {
        checkIdentity(); const vectors = await embedMany.call(host, texts, kind); checkIdentity(); return vectors;
      } } : {}) });
    return Object.freeze({ embedder, embeddingWeight: weight });
  } catch {
    throw new Error(INVALID_RETRIEVAL);
  }
}

/** Session identity, not run policy: the weight and cache size may change between runs. */
export function retrievalIdentity(retrieval: ResolvedMemoryRetrieval): { embedderId: string } {
  return { embedderId: retrieval.embedder.id };
}

/**
 * Preflight the combined session-feature budget before any workspace/skill read or provider resolution.
 * Mirror only persisted identity (never commands, credentials or policy thresholds). Unknown auto-loaded
 * skill names reserve the loader's maximum, 32 names of 64 characters; explicit use needs no reserve.
 * The raw sandbox output path is an upper bound: its resolver only removes redundant slashes.
 */
export function assertRetrievalFeatureBudget(memory: { readonly scope: string; readonly auto?: boolean; readonly retrieval?: ResolvedMemoryRetrieval } | undefined,
  options: CreateOmegaAgentOptions): void {
  if (!memory?.retrieval) return;
  try {
    const { context, delegation, handoffs, skills, mcp, sandbox, durableApprovals } = options;
    assertFeatureBudget({
      ...(options.maxTokens !== undefined || options.maxUsd !== undefined ? { budgets: {} } : {}),
      ...(handoffs ? { handoffs: { specialists: handoffs.specialists.map((s) => s.name), definition: "0".repeat(64) } } : {}),
      ...(compactionOption(context) ? { compaction: {} } : {}), ...(context?.offload ? { offload: {} } : {}),
      memory: { scope: memory.scope, ...(memory.auto === true ? { auto: true } : {}), retrieval: retrievalIdentity(memory.retrieval) },
      ...(delegation ? { delegation: { subagents: delegation.subagents.map((s) => s.name) } } : {}),
      ...(skills ? { skills: { use: [...(skills.use ?? Array<string>(SKILL_LIMITS.maxSkills).fill("x".repeat(64)))] } } : {}),
      ...(mcp ? { mcp: { servers: mcp.servers.map((s) => s.name) } } : {}),
      ...(sandbox ? { sandbox: { backend: sandbox.backend.kind, outputDir: sandbox.outputDir } } : {}),
      ...(durableApprovals === true ? { decisions: {
        ...(mcp ? { readOnlyTools: Object.fromEntries(mcp.servers.map((s) => [s.name, [...(s.readOnlyTools ?? [])].sort()])) } : {}),
        ...(delegation && options.delegatedApprovals !== "deny" ? { delegatedApprovals: "suspend" } : {})
      } } : {})
    });
  } catch { throw new Error(INVALID_RETRIEVAL); }
}

/** Check the actual snapshot too: no later identity normalization/change may persist an oversized feature. */
export function checkRetrievalFeatures(features: JsonObject | undefined, retrieval?: ResolvedMemoryRetrieval): JsonObject | undefined {
  if (retrieval) {
    try { if (!features) throw new Error(); assertFeatureBudget(features); }
    catch { throw new Error(INVALID_RETRIEVAL); }
  }
  return features;
}

/**
 * One scope-store owns one document-only LRU. Query vectors are never retained. A fresh search store
 * still reads disk on every recall; this memo holds vectors, never records or recall results.
 * Serial document batches coalesce concurrent cold recalls without an unbounded in-flight cache.
 */
export function memoizedEmbedder(host: ResolvedMemoryRetrieval["embedder"], maxRecords: number): ResolvedMemoryRetrieval["embedder"] {
  const documents = new Map<string, number[]>();
  let tail: Promise<unknown> = Promise.resolve();
  const keyOf = (text: string, kind: MemoryEmbeddingKind) =>
    `${host.id}\u0000${kind}\u0000${createHash("sha256").update(text).digest("hex")}`;
  const copy = (value: MemoryEmbedding): MemoryEmbedding => ({ vector: [...value.vector], ...(value.degraded === undefined ? {} : { degraded: value.degraded }) });
  async function embedUncached(texts: readonly string[], kind?: MemoryEmbeddingKind): Promise<readonly MemoryEmbedding[]> {
    try {
      const batch = host.embedMany ? await host.embedMany(texts, kind) : undefined;
      let values: readonly MemoryEmbedding[];
      if (Array.isArray(batch) && batch.length === texts.length) values = batch;
      else {
        const fallback: MemoryEmbedding[] = [];
        for (const text of texts) fallback.push({ vector: await host.embed(text, kind) });
        values = fallback;
      }
      return Array.from(values, (value) => {
        if (!value || !Array.isArray(value.vector) || [...value.vector].some((n) => typeof n !== "number" || !Number.isFinite(n))) throw new Error();
        return copy(value);
      });
    } catch {
      // Host errors may carry file paths in message, name or code. Never pass those to memory's errorCode.
      throw Object.assign(new Error("Memory embedding failed"), { code: "MEMORY_EMBEDDING_FAILED" });
    }
  }
  async function documentBatch(texts: readonly string[]): Promise<readonly MemoryEmbedding[]> {
    const keys = texts.map((text) => keyOf(text, "document"));
    const found = new Map<string, MemoryEmbedding>(), misses = new Map<string, string>();
    keys.forEach((key, i) => {
      const vector = documents.get(key);
      if (vector !== undefined) {
        documents.delete(key); documents.set(key, vector);
        found.set(key, { vector });
      } else { misses.set(key, texts[i]!); }
    });
    if (misses.size > 0) {
      const values = await embedUncached([...misses.values()], "document");
      [...misses.keys()].forEach((key, i) => {
        const value = values[i]!; found.set(key, value);
        if (value.degraded === true) return;
        documents.set(key, [...value.vector]);
        while (documents.size > maxRecords) documents.delete(documents.keys().next().value!);
      });
    }
    return keys.map((key) => copy(found.get(key)!));
  }
  const embedMany = (texts: readonly string[], kind?: MemoryEmbeddingKind): Promise<readonly MemoryEmbedding[]> => {
    if (texts.length === 0) return Promise.resolve([]);
    if (kind !== "document") return embedUncached(texts, kind);
    // Snapshot caller-owned arrays before waiting for an earlier document batch.
    const held = [...texts], result = tail.then(() => documentBatch(held));
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  return Object.freeze({ id: host.id, embedMany,
    async embed(text: string, kind?: MemoryEmbeddingKind) { return (await embedMany([text], kind))[0]!.vector; } });
}

/** A read-only search over exactly the records one loadRecords read returned, ranked as the scope's store ranks. */
export async function searchable(records: readonly MemoryRecord[], refuse: Refuse, retrieval?: ResolvedMemoryRetrieval): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore(retrieval ? { ...STORE_OPTIONS, ...retrieval } : STORE_OPTIONS);
  // Validates every record again (core's write guard) and refuses a repeated id; changes nothing on disk.
  try { await store.importPortableState({ records, blocks: [], links: [], operations: [] }); }
  catch (error) { refuse("corrupt", `its records cannot be loaded (${error instanceof Error ? error.message : String(error)})`); }
  return store;
}
