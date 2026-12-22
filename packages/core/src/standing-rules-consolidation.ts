import { DreamingEngine, type DreamCycleOptions, type DreamReceipt } from "@omega/memory/dreaming";
import { admittedMemoryRecords, type MemoryStore } from "@omega/memory/stores";
import type { MemoryRecord, MemoryScope } from "./types.js";

/** Tags marking a memory record as a standing rule that should surface across topics without keyword overlap. */
export const STANDING_RULE_TAGS: ReadonlySet<string> = new Set(["learned", "standing-rule"]);

/** Options for opt-in periodic consolidation during context assembly or standalone calls. */
export interface AutoConsolidateOptions {
  /** Minimum total record count required before running a consolidation cycle. @default 12 */
  readonly minRecords?: number;
  /** Minimum elapsed milliseconds between automatic consolidation runs per store. @default 60_000 */
  readonly minIntervalMs?: number;
  /** Optional clock returning epoch milliseconds (for deterministic testing). */
  readonly nowMs?: () => number;
  /** Optional DreamCycleOptions forwarded to DreamingEngine.runDreamCycle. */
  readonly dreamOptions?: DreamCycleOptions;
}

const lastConsolidationByStore = new WeakMap<object, number>();

/**
 * List admitted standing/learned rules (`tags` containing `"learned"` or `"standing-rule"`) across the
 * given scopes without requiring keyword overlap with the turn's query text.
 */
export async function listLearnedStandingRules(
  memory: Pick<MemoryStore, "list">,
  scopes: readonly MemoryScope[],
  identity: {
    readonly agentId?: string;
    readonly ownerId?: string;
    readonly orgId?: string;
    readonly workspaceId?: string;
    readonly sessionId?: string;
  },
  queryText: string,
): Promise<MemoryRecord[]> {
  const listed = await Promise.all(
    scopes.map((scope) => memory.list(scope, { identity }).catch(() => [] as MemoryRecord[])),
  );
  const seen = new Set<string>();
  const unique = listed.flat().filter((record) => {
    if (seen.has(record.id)) return false;
    seen.add(record.id);
    return true;
  });
  const admitted = admittedMemoryRecords(unique, {
    text: queryText,
    scopes: [...scopes],
    ...identity,
  });
  return admitted
    .filter(
      (record) =>
        Array.isArray(record.tags) && record.tags.some((tag) => STANDING_RULE_TAGS.has(tag)),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * Run a bounded, non-destructive DreamingEngine consolidation cycle when a store meets the configured
 * record-count threshold and cooldown interval. Counts records across the store via an unscoped
 * `memory.list()` (spanning all tenants in that store); callers in multi-tenant environments should
 * only opt in on tenant-scoped stores. Returns the DreamReceipt when a cycle ran, else `undefined`.
 */
export async function maybeRunMemoryConsolidation(
  memory: MemoryStore,
  options: AutoConsolidateOptions = {},
): Promise<DreamReceipt | undefined> {
  const minRecords = options.minRecords ?? 12;
  const minIntervalMs = options.minIntervalMs ?? 60_000;
  const now = (options.nowMs ?? Date.now)();
  const lastRun = lastConsolidationByStore.get(memory);
  if (lastRun !== undefined && now - lastRun < minIntervalMs) {
    return undefined;
  }
  const all = await memory.list();
  if (all.length < minRecords) {
    return undefined;
  }
  lastConsolidationByStore.set(memory, now);
  const engine = new DreamingEngine({ store: memory });
  return engine.runDreamCycle(options.dreamOptions ?? {});
}
