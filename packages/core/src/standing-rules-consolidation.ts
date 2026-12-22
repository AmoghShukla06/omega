import { DreamingEngine, type DreamCycleOptions, type DreamReceipt } from "@omega/memory/dreaming";
import { extractPlaybookFromRecord } from "@omega/memory/living";
import { supersededMemoryIds } from "@omega/memory/machinery";
import { admittedMemoryRecords, type MemoryStore } from "@omega/memory/stores";
import type { MemoryKind, MemoryRecord, MemoryScope } from "./types.js";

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

/** The ids a run reads memory as. */
type MemoryIdentity = {
  readonly agentId?: string;
  readonly ownerId?: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
};

/**
 * The admitted records across the scopes that still stand, the newest first: a record another admitted record replaces
 * (of any kind) and a playbook its recorded outcomes retired are left out.
 */
async function standingRecords(memory: Pick<MemoryStore, "list">, scopes: readonly MemoryScope[], identity: MemoryIdentity, queryText: string): Promise<MemoryRecord[]> {
  const listed = await Promise.all(
    scopes.map((scope) => memory.list(scope, { identity }).catch(() => [] as MemoryRecord[])),
  );
  const seen = new Set<string>();
  const unique = listed.flat().filter((record) => {
    if (seen.has(record.id)) return false;
    seen.add(record.id);
    return true;
  });
  const admitted = admittedMemoryRecords(unique, { text: queryText, scopes: [...scopes], ...identity });
  const replaced = supersededMemoryIds(admitted);
  return admitted
    .filter((record) => !replaced.has(record.id) && !isRetiredPlaybook(record))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** A playbook its recorded outcomes demoted or archived. It stays in the store and out of automatic recall. */
export function isRetiredPlaybook(record: MemoryRecord): boolean {
  const status = extractPlaybookFromRecord(record)?.status;
  return status === "demoted" || status === "archived";
}

/**
 * List admitted standing/learned rules (`tags` containing `"learned"` or `"standing-rule"`) across the
 * given scopes without requiring keyword overlap with the turn's query text.
 */
export async function listLearnedStandingRules(
  memory: Pick<MemoryStore, "list">,
  scopes: readonly MemoryScope[],
  identity: MemoryIdentity,
  queryText: string,
): Promise<MemoryRecord[]> {
  return (await standingRecords(memory, scopes, identity, queryText)).filter(
    (record) => Array.isArray(record.tags) && record.tags.some((tag) => STANDING_RULE_TAGS.has(tag)),
  );
}

/** The most records `memory.alwaysKinds` adds to one context pack (the newest first). */
const ALWAYS_KIND_RECORDS_MAX = 8;

/**
 * List admitted records of policy-selected kinds without scoring them against the current query.
 * This is the opt-in escape hatch for small standing-rule/procedure sets that must be present on
 * unrelated turns. The store's tenant list and the normal admission predicate still gate every row.
 * A record another one replaces is left out. At most 8 rows are returned, the newest first, so a growing
 * store cannot fill every prompt with them.
 */
export async function listAlwaysKindRecords(
  memory: Pick<MemoryStore, "list">,
  scopes: readonly MemoryScope[],
  kinds: readonly MemoryKind[],
  identity: MemoryIdentity,
  queryText: string,
): Promise<MemoryRecord[]> {
  if (kinds.length === 0) return [];
  return (await standingRecords(memory, scopes, identity, queryText))
    .filter((record) => record.kind !== undefined && kinds.includes(record.kind))
    .slice(0, ALWAYS_KIND_RECORDS_MAX);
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
