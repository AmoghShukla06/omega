import type { MemoryRecord, MemoryScope } from "../types.js";

/** Internal symbol implemented by built-in stores for indexed live-record lookup. */
export const MEMORY_FIND_LIVE_SYMBOL = Symbol.for("omega.memory.findLive");

export type MemoryBoundedLiveOrder = "asc" | "desc";

export interface MemoryBoundedLiveQuery {
  readonly scope?: MemoryScope;
  readonly sessionId?: string;
  readonly content?: string;
  readonly trimmedContent?: string;
  readonly hasSessionDigest?: boolean;
  readonly ids?: readonly string[];
  readonly identity?: {
    readonly ownerId?: string;
    readonly orgId?: string;
    readonly workspaceId?: string;
    readonly agentId?: string;
    readonly sessionId?: string;
  };
  readonly allTenants?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly order?: MemoryBoundedLiveOrder;
}

export interface MemoryBoundedLivePageWindow {
  readonly limit: number | undefined;
  readonly offset: number;
  readonly order: MemoryBoundedLiveOrder;
}

function ownValue(target: object, key: string): unknown {
  if (!Object.hasOwn(target, key)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc === undefined || !Object.hasOwn(desc, "value")) return undefined;
  return desc.value;
}

/** Attaches the internal findLive symbol with a null-prototype descriptor so Object.prototype accessors cannot break defineProperty. */
export function defineFindLiveProperty(
  target: object,
  handler: (query: MemoryBoundedLiveQuery) => Promise<MemoryRecord[]>,
): void {
  Object.defineProperty(
    target,
    MEMORY_FIND_LIVE_SYMBOL,
    Object.assign(Object.create(null), {
      value: handler,
      configurable: true,
    }),
  );
}

export function validateBoundedLivePageOptions(query: object): MemoryBoundedLivePageWindow {
  const limit = ownValue(query, "limit");
  if (
    limit !== undefined &&
    (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0)
  ) {
    throw new TypeError("A memory findLive takes limit as a positive integer.");
  }
  const offset = ownValue(query, "offset");
  if (
    offset !== undefined &&
    (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
  ) {
    throw new TypeError("A memory findLive takes offset as a non-negative integer.");
  }
  const order = ownValue(query, "order");
  if (order !== undefined && order !== "asc" && order !== "desc") {
    throw new TypeError("A memory findLive takes order as 'asc' or 'desc'.");
  }
  return {
    limit: limit as number | undefined,
    offset: (offset as number | undefined) ?? 0,
    order: (order as MemoryBoundedLiveOrder | undefined) ?? "asc",
  };
}

export function applyBoundedLiveWindow<T>(
  records: readonly T[],
  page: MemoryBoundedLivePageWindow,
): T[] {
  const ordered = page.order === "desc" ? [...records].reverse() : records;
  if (page.limit !== undefined) {
    return ordered.slice(page.offset, page.offset + page.limit);
  }
  if (page.offset > 0) {
    return ordered.slice(page.offset);
  }
  return page.order === "desc" ? (ordered as T[]) : [...ordered];
}

/**
 * Reads all matching live records in one atomic snapshot via the store's internal `findLive` capability
 * (no `limit`, no `offset` paging, no awaits between pages, and a single scan). Returns `undefined` when
 * the store does not implement `findLive` so callers can fall back to `store.list`.
 */
export async function findAllLiveSingleSnapshot(
  store: object,
  query: Omit<MemoryBoundedLiveQuery, "limit" | "offset" | "order">,
  options?: { readonly signal?: AbortSignal },
): Promise<MemoryRecord[] | undefined> {
  const findLive = (store as unknown as Record<symbol, unknown>)[MEMORY_FIND_LIVE_SYMBOL];
  if (typeof findLive !== "function") return undefined;
  options?.signal?.throwIfAborted();
  return await (findLive as (q: MemoryBoundedLiveQuery) => Promise<MemoryRecord[]>).call(store, {
    ...query,
  });
}
