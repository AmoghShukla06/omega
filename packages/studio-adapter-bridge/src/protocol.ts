// The omega-bridge/1 protocol: one concern, its types and the validator for what an agent process sends. An agent
// that is not Omega's own runs in a process of its own and answers four routes on 127.0.0.1 (describe, runs, a run's
// cancel, health) and optional thread operations (forget; POST threads/{sourceThreadId}/copy with entryId/targetThreadId).
// Every request carries `Authorization: Bearer $OMEGA_BRIDGE_TOKEN`. A run answers with text/event-stream. Unknown fields and
// unknown frame kinds are ignored, so either side can add to the protocol without breaking the other. A line the
// process wrote (an import error, its last output line) is shown as ONE line of at most BRIDGE_LINE_MAX characters.

import type { JsonObject, JsonValue } from "@omega/core";
import { BRIDGE_GROUP_SCHEMAS_BYTES_MAX, bridgeGroupSchemas, bridgeSchemas, schemasProblem, type BridgeEntrySchemas, type BridgeGroupSchemas } from "./schemas.js";

export const BRIDGE_PROTOCOL = "omega-bridge/1" as const;

/** The routes an agent process answers. */
export const BRIDGE_DESCRIBE_ROUTE = "/omega-bridge/v1/describe";
export const BRIDGE_RUNS_ROUTE = "/omega-bridge/v1/runs";
export const BRIDGE_HEALTH_ROUTE = "/omega-bridge/v1/health";
/** One path segment. The URL parser drops an empty id, "." and "..", so the request would go to a parent route: they are refused. */
function segment(id: string): string {
  if (id === "" || id === "." || id === "..") throw new BridgeProtocolError('An id in a request path must not be empty, "." or "..".');
  return encodeURIComponent(id);
}
export function bridgeCancelRoute(runId: string): string { return `${BRIDGE_RUNS_ROUTE}/${segment(runId)}/cancel`; }
/** Optional DELETE with BridgeForgetRequest: forget only that entry's thread state. A 404 or 405 means it keeps none. */
export function bridgeThreadRoute(threadId: string): string { return `/omega-bridge/v1/threads/${segment(threadId)}`; }
export function bridgeHistoryRoute(threadId: string): string { return `${bridgeThreadRoute(threadId)}/history`; }
export function bridgeSubgraphsRoute(threadId: string): string { return `${bridgeThreadRoute(threadId)}/subgraphs`; }
export function bridgeReplayRoute(threadId: string): string { return `${bridgeThreadRoute(threadId)}/replay`; }
/** POST {entryId, supersteps}: seed an EMPTY thread natively (LangGraph threads.create supersteps); not a run. */
export function bridgeSeedRoute(threadId: string): string { return `${bridgeThreadRoute(threadId)}/seed`; }
/**
 * POST the cancel of one run on its thread. `rollback` (LangGraph entries on a thread only) restores the thread's
 * checkpoints, pending writes and interrupt markers to before the run; `wait=true` answers once the run has settled.
 */
export function bridgeThreadCancelRoute(threadId: string, runId: string, action: "interrupt" | "rollback", wait: boolean): string {
  return `${bridgeThreadRoute(threadId)}/runs/${segment(runId)}/cancel?action=${action}&wait=${String(wait)}`;
}

export const BRIDGE_STORE_SEARCH_ROUTE = "/omega-bridge/v1/store/search";
export interface BridgeStoreSearchRequest {
  readonly entryId: string;
  /** Empty means all namespaces in this entry; at most 16 printable components of 128 characters, without dots. */
  readonly namespacePrefix: readonly string[];
  /** Native Store JSON filter, sent as compact UTF-8 with at most 64 KiB on the wire; omitted means unfiltered. */
  readonly filter?: JsonObject;
  readonly limit: number; // 1..100
  readonly offset: number; // 0..10000
}
export interface BridgeStoreItem {
  readonly namespace: readonly string[];
  readonly key: string;
  readonly value: JsonObject;
}
export type BridgeStoreSearchResult = { readonly status: "ok"; readonly items: readonly BridgeStoreItem[] }
  | { readonly status: "unsupported" | "too-large" | "invalid" | "failed" };
export function isStoreSearchRequest(value: unknown): value is BridgeStoreSearchRequest {
  try {
    const body = record(value);
    if (body === undefined || !["entryId", "namespacePrefix", "limit", "offset"].every(key => Object.hasOwn(body, key))
      || Reflect.ownKeys(body).some(key => !["entryId", "namespacePrefix", "filter", "limit", "offset"].includes(String(key)))) return false;
    const { entryId, namespacePrefix, limit, offset } = body;
    return typeof entryId === "string" && isEntryName(entryId) && Array.isArray(namespacePrefix) && namespacePrefix.length <= 16
      && Array.from(namespacePrefix).every(part => typeof part === "string" && [...part].length >= 1 && [...part].length <= 128 && !part.includes(".") && !/[\p{C}\p{Z}]/u.test(part.replaceAll(" ", "")))
      && typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 100
      && typeof offset === "number" && Number.isInteger(offset) && offset >= 0 && offset <= 10000
      && (!Object.hasOwn(body, "filter") || (record(body.filter) !== undefined && boundedStoreFilter(body.filter)));
  } catch { return false; }
}
/** Validate and charge compact JSON bytes together, before any stringify. Shared
 * branches are charged on EACH occurrence, exactly as they serialize; the byte
 * budget therefore also bounds traversal work instead of expanding a JSON DAG.
 */
function boundedStoreFilter(value: unknown): boolean {
  let remaining = 65536;
  const seen = new Set<object>();
  function take(bytes: number): boolean { remaining -= bytes; return remaining >= 0; }
  function string(text: string): boolean {
    if (!take(2)) return false; // Quotes. Do not encode a whole oversized string.
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      let bytes: number;
      if (code === 0x22 || code === 0x5c || [8, 9, 10, 12, 13].includes(code)) bytes = 2;
      else if (code < 0x20) bytes = 6;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length
        && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) { bytes = 4; index++; }
      else if (code >= 0xd800 && code <= 0xdfff) bytes = 6; // JSON.stringify escapes lone surrogates.
      else bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
      if (!take(bytes)) return false;
    }
    return true;
  }
  function visit(item: unknown): boolean {
    if (item === null) return take(4);
    if (typeof item === "string") return string(item);
    if (typeof item === "boolean") return take(item ? 4 : 5);
    if (typeof item === "number") return Number.isFinite(item) && take(JSON.stringify(item).length);
    if (typeof item !== "object" || seen.has(item) || !take(2)) return false;
    const array = Array.isArray(item);
    if (!array && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return false;
    // Check array length BEFORE ownKeys: even a sparse array can have millions
    // of indices. Each element costs at least one byte, plus its separator.
    if (array && item.length > Math.floor((remaining + 1) / 2)) return false;
    // JavaScript has no bounded own-key iterator. Cap enumerable object keys
    // before also collecting symbols/non-enumerables for strict JSON validation.
    // An empty key, colon, minimal value and separator cost at least five bytes.
    if (!array && Object.keys(item).length > Math.floor((remaining + 1) / 5)) return false;
    const keys = Reflect.ownKeys(item);
    if (keys.length > remaining + (array ? 1 : 0)) return false;
    if (array && keys.length !== item.length + 1) return false;
    seen.add(item);
    let count = 0;
    if (array) {
      for (let index = 0; index < item.length; index++) {
        if (!Object.hasOwn(item, index) || (index > 0 && !take(1)) || !visit(item[index])) return false;
      }
    } else {
      for (const key of keys) {
        if (typeof key !== "string" || !Object.prototype.propertyIsEnumerable.call(item, key)
          || (count++ > 0 && !take(1)) || !string(key) || !take(1)
          || !visit((item as Record<string, unknown>)[key])) return false;
      }
    }
    seen.delete(item);
    return true;
  }
  return visit(value);
}

export function parseStoreSearch(value: unknown, request: BridgeStoreSearchRequest): BridgeStoreSearchResult {
  const invalid = { status: "invalid" } as const;
  try {
    const body = historyRecord(value, ["entryId", "items"]);
    if (!isStoreSearchRequest(request) || body === undefined || body.entryId !== request.entryId
      || !Array.isArray(body.items) || body.items.length > request.limit) return invalid;
    const items: BridgeStoreItem[] = [];
    for (const raw of Array.from(body.items)) {
      const item = historyRecord(raw, ["namespace", "key", "value"]);
      const namespace = item === undefined ? undefined : field(item, "namespace");
      if (item === undefined || !Array.isArray(namespace) || !Array.from(namespace).every(part => typeof part === "string")
        || request.namespacePrefix.some((part, index) => namespace[index] !== part)
        || typeof item.key !== "string" || record(item.value) === undefined || !historyJson(item.value)) return invalid;
      items.push({ namespace: [...namespace] as string[], key: item.key, value: item.value as JsonObject });
    }
    return { status: "ok", items };
  } catch { return invalid; }
}

/** Read-only namespace listing of a bridge-owned entry Store (LangGraph `store.list_namespaces`). */
export const BRIDGE_STORE_NAMESPACES_ROUTE = "/omega-bridge/v1/store/namespaces";
/** Read-only single-item get of a bridge-owned entry Store (LangGraph `store.get_item`); 404 store_item_not_found when absent. */
export const BRIDGE_STORE_ITEM_ROUTE = "/omega-bridge/v1/store/item";
export interface BridgeStoreNamespacesRequest {
  readonly entryId: string;
  /** Native match conditions; each at most 16 components under the search prefix rules (`*` is the SDK's wildcard). */
  readonly prefix?: readonly string[];
  readonly suffix?: readonly string[];
  readonly maxDepth?: number; // 1..16
  readonly limit: number; // 1..100
  readonly offset: number; // 0..10000
}
export type BridgeStoreNamespacesResult = { readonly status: "ok"; readonly namespaces: readonly (readonly string[])[] }
  | { readonly status: "unsupported" | "too-large" | "invalid" | "failed" };
export interface BridgeStoreItemRequest {
  readonly entryId: string;
  /** 1..16 components under the search prefix rules. */
  readonly namespace: readonly string[];
  readonly key: string; // at most 1024 code points (as the child counts); empty is a native key
}
export type BridgeStoreItemResult = { readonly status: "ok"; readonly item: BridgeStoreItem }
  | { readonly status: "not-found" | "unsupported" | "too-large" | "invalid" | "failed" };

function storeComponents(value: unknown, least: number): value is readonly string[] {
  return Array.isArray(value) && value.length >= least && value.length <= 16
    && Array.from(value).every(part => typeof part === "string" && [...part].length >= 1 && [...part].length <= 128 && !part.includes(".") && !/[\p{C}\p{Z}]/u.test(part.replaceAll(" ", "")));
}
export function isStoreNamespacesRequest(value: unknown): value is BridgeStoreNamespacesRequest {
  try {
    const body = record(value);
    if (body === undefined || !["entryId", "limit", "offset"].every(key => Object.hasOwn(body, key))
      || Reflect.ownKeys(body).some(key => !["entryId", "prefix", "suffix", "maxDepth", "limit", "offset"].includes(String(key)))) return false;
    const { entryId, limit, offset } = body;
    return typeof entryId === "string" && isEntryName(entryId)
      && (["prefix", "suffix"] as const).every(name => !Object.hasOwn(body, name) || storeComponents(body[name], 0))
      && (!Object.hasOwn(body, "maxDepth") || (typeof body.maxDepth === "number" && Number.isInteger(body.maxDepth) && body.maxDepth >= 1 && body.maxDepth <= 16))
      && typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 100
      && typeof offset === "number" && Number.isInteger(offset) && offset >= 0 && offset <= 10000;
  } catch { return false; }
}
export function isStoreItemRequest(value: unknown): value is BridgeStoreItemRequest {
  try {
    const body = historyRecord(value, ["entryId", "namespace", "key"]);
    return body !== undefined && typeof body.entryId === "string" && isEntryName(body.entryId)
      && storeComponents(field(body, "namespace"), 1) && typeof body.key === "string" && [...body.key].length <= 1024;
  } catch { return false; }
}
export function parseStoreNamespaces(value: unknown, request: BridgeStoreNamespacesRequest): BridgeStoreNamespacesResult {
  const invalid = { status: "invalid" } as const;
  try {
    const body = historyRecord(value, ["entryId", "namespaces"]);
    if (!isStoreNamespacesRequest(request) || body === undefined || body.entryId !== request.entryId
      || !Array.isArray(body.namespaces) || body.namespaces.length > request.limit) return invalid;
    const namespaces: string[][] = [];
    const prefix = request.prefix ?? [], suffix = request.suffix ?? [], depth = request.maxDepth;
    for (const namespace of Array.from(body.namespaces as unknown[])) {
      if (!Array.isArray(namespace) || namespace.length === 0 || !Array.from(namespace).every(part => typeof part === "string")) return invalid;
      const parts = [...namespace] as string[];
      if (!namespaceMatches(parts, prefix, suffix, depth)) return invalid;
      namespaces.push(parts);
    }
    return { status: "ok", namespaces };
  } catch { return invalid; }
}
export function parseStoreItem(value: unknown, request: BridgeStoreItemRequest): BridgeStoreItemResult {
  const invalid = { status: "invalid" } as const;
  try {
    const body = historyRecord(value, ["entryId", "item"]);
    const item = body === undefined ? undefined : historyRecord(body.item, ["namespace", "key", "value"]);
    const namespace = item === undefined ? undefined : field(item, "namespace");
    if (!isStoreItemRequest(request) || body === undefined || body.entryId !== request.entryId || item === undefined
      || !Array.isArray(namespace) || namespace.length !== request.namespace.length
      || request.namespace.some((part, index) => namespace[index] !== part) || item.key !== request.key
      || record(item.value) === undefined || !historyJson(item.value)) return invalid;
    return { status: "ok", item: { namespace: [...request.namespace], key: request.key, value: item.value as JsonObject } };
  } catch { return invalid; }
}

/**
 * One HTTP-store operation on the entry's OWN Store, the store its runs are given (put, get, delete, search, namespaces).
 * The child opens it as for a run, so the entry's store.ttl and store.index (its own embedder) apply.
 * Labels follow the search prefix rules (no "."); `ttl` is native minutes; a store with no `store.ttl` still keeps a per-item ttl.
 */
export const BRIDGE_STORE_OP_ROUTE = "/omega-bridge/v1/store/op";
export type BridgeStoreOpRequest =
  | { readonly op: "put"; readonly namespace: readonly string[]; readonly key: string; readonly value: JsonObject;
      readonly ttl?: number | null; readonly index?: false | readonly string[] }
  | { readonly op: "get"; readonly namespace: readonly string[]; readonly key: string; readonly refreshTtl?: boolean }
  | { readonly op: "delete"; readonly namespace: readonly string[]; readonly key: string }
  | { readonly op: "search"; readonly namespacePrefix: readonly string[]; readonly limit: number; readonly offset: number;
      readonly filter?: JsonObject; readonly query?: string; readonly refreshTtl?: boolean }
  | { readonly op: "namespaces"; readonly limit: number; readonly offset: number;
      readonly prefix?: readonly string[]; readonly suffix?: readonly string[]; readonly maxDepth?: number };
/** An entry Store item with its native timestamps; `expiresAt` is epoch milliseconds or null (no expiry). */
export interface BridgeStoreOpItem {
  readonly namespace: readonly string[];
  readonly key: string;
  readonly value: JsonObject;
  readonly created_at: string | null;
  readonly updated_at: string | null;
  readonly expiresAt: number | null;
  readonly score?: number | null;
}
export type BridgeStoreOpReply =
  | { readonly op: "put" | "get"; readonly item: BridgeStoreOpItem }
  | { readonly op: "delete"; readonly deleted: boolean }
  | { readonly op: "search"; readonly mode: "semantic" | "list"; readonly items: readonly BridgeStoreOpItem[] }
  | { readonly op: "namespaces"; readonly namespaces: readonly (readonly string[])[] };
/** `refused` carries the child's payload-free code (for example store_value_unsupported); `invalid` is a malformed request. */
export type BridgeStoreOpResult = { readonly status: "ok"; readonly reply: BridgeStoreOpReply }
  | { readonly status: "refused"; readonly code: string }
  | { readonly status: "not-found" | "unsupported" | "too-large" | "invalid" | "timeout" | "failed" };

const STORE_OP_FIELDS: Readonly<Record<BridgeStoreOpRequest["op"], readonly string[]>> = {
  put: ["namespace", "key", "value", "ttl", "index"], get: ["namespace", "key", "refreshTtl"], delete: ["namespace", "key"],
  search: ["namespacePrefix", "limit", "offset", "filter", "query", "refreshTtl"], namespaces: ["limit", "offset", "prefix", "suffix", "maxDepth"]
};
/** Structural check of an entry-bound store operation; the child validates every bound again. */
export function isStoreOpRequest(value: unknown): value is BridgeStoreOpRequest & { readonly entryId: string } {
  try {
    const body = record(value);
    const op = body === undefined ? undefined : field(body, "op");
    if (body === undefined || typeof op !== "string" || !Object.hasOwn(STORE_OP_FIELDS, op)) return false;
    const allowed = STORE_OP_FIELDS[op as BridgeStoreOpRequest["op"]];
    if (Reflect.ownKeys(body).some(key => key !== "entryId" && key !== "op" && !allowed.includes(String(key)))) return false;
    const entryId = field(body, "entryId");
    return typeof entryId === "string" && isEntryName(entryId)
      && (!Object.hasOwn(body, "namespace") || storeComponents(field(body, "namespace"), 1))
      && (!Object.hasOwn(body, "namespacePrefix") || storeComponents(body.namespacePrefix, 0))
      && (["prefix", "suffix"] as const).every(name => !Object.hasOwn(body, name) || storeComponents(body[name], 0))
      && (!Object.hasOwn(body, "key") || (typeof body.key === "string" && [...body.key].length >= 1 && [...body.key].length <= 1024))
      && (!Object.hasOwn(body, "value") || (record(body.value) !== undefined && historyJson(body.value)))
      && (!Object.hasOwn(body, "filter") || (record(body.filter) !== undefined && historyJson(body.filter)));
  } catch { return false; }
}
/** Reply labels are whatever the native Store accepted from graph code: nonempty strings only. */
function storeReplyLabels(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length >= 1 && Array.from(value as unknown[]).every(part => typeof part === "string");
}
function storeOpItem(value: unknown, score: boolean): BridgeStoreOpItem | undefined {
  const item = historyRecord(value, ["namespace", "key", "value", "created_at", "updated_at", "expires_at", ...(score ? ["score"] : [])]);
  if (item === undefined) return undefined;
  const namespace = field(item, "namespace"), stamp = (raw: unknown) => raw === null || typeof raw === "string";
  const expires = field(item, "expires_at"), rank = score ? field(item, "score") : undefined;
  if (!storeReplyLabels(namespace) || typeof item.key !== "string" || record(item.value) === undefined || !historyJson(item.value)
    || !stamp(field(item, "created_at")) || !stamp(field(item, "updated_at"))
    || !(expires === null || (typeof expires === "number" && Number.isSafeInteger(expires)))
    || (score && !(rank === null || (typeof rank === "number" && Number.isFinite(rank))))) return undefined;
  return { namespace: [...namespace], key: item.key, value: item.value as JsonObject,
    created_at: field(item, "created_at") as string | null, updated_at: field(item, "updated_at") as string | null,
    expiresAt: expires as number | null, ...(score ? { score: rank as number | null } : {}) };
}
/**
 * Whether one listed namespace satisfies the request's native match conditions: `*` matches any one component and
 * maxDepth truncates, so a condition may extend past it. Only a namespace at maxDepth can be truncated; a shorter one
 * is complete and gets the no-depth checks.
 */
function namespaceMatches(parts: readonly string[], prefix: readonly string[], suffix: readonly string[], depth: number | undefined): boolean {
  const matches = (path: readonly string[], at: (index: number) => number) =>
    path.every((part, index) => at(index) < 0 || at(index) >= parts.length || part === "*" || parts[at(index)] === part);
  const complete = depth === undefined || parts.length < depth;
  return !((depth !== undefined && parts.length > depth) || (complete && parts.length < prefix.length)
    || !matches(prefix, index => index)
    || (complete && (parts.length < suffix.length || !matches(suffix, index => parts.length - suffix.length + index))));
}

/** Validate a child's store-operation reply against the operation that was sent. */
export function parseStoreOp(value: unknown, request: BridgeStoreOpRequest & { readonly entryId: string }): BridgeStoreOpResult {
  const invalid = { status: "invalid" } as const;
  try {
    const body = historyRecord(value, ["entryId", "result"]);
    const result = body === undefined ? undefined : record(body.result);
    if (body === undefined || result === undefined || body.entryId !== request.entryId) return invalid;
    if (request.op === "put" || request.op === "get") {
      const item = historyRecord(result, ["item"]) === undefined ? undefined : storeOpItem(result.item, false);
      if (item === undefined || item.key !== request.key || item.namespace.length !== request.namespace.length
        || request.namespace.some((part, index) => item.namespace[index] !== part)) return invalid;
      return { status: "ok", reply: { op: request.op, item } };
    }
    if (request.op === "delete") {
      return historyRecord(result, ["deleted"]) !== undefined && typeof result.deleted === "boolean"
        ? { status: "ok", reply: { op: "delete", deleted: result.deleted } } : invalid;
    }
    if (request.op === "search") {
      if (historyRecord(result, ["mode", "items"]) === undefined || (result.mode !== "semantic" && result.mode !== "list")
        || !Array.isArray(result.items) || result.items.length > request.limit) return invalid;
      const items = Array.from(result.items as unknown[]).map(raw => storeOpItem(raw, true));
      const prefix = request.namespacePrefix;
      if (items.some(item => item === undefined || prefix.some((part, index) => item.namespace[index] !== part))) return invalid;
      return { status: "ok", reply: { op: "search", mode: result.mode, items: items as BridgeStoreOpItem[] } };
    }
    if (historyRecord(result, ["namespaces"]) === undefined || !Array.isArray(result.namespaces)
      || result.namespaces.length > request.limit
      || !Array.from(result.namespaces as unknown[]).every(namespace => storeReplyLabels(namespace)
        && namespaceMatches(namespace, request.prefix ?? [], request.suffix ?? [], request.maxDepth))) return invalid;
    return { status: "ok", reply: { op: "namespaces", namespaces: (result.namespaces as string[][]).map(namespace => [...namespace]) } };
  } catch { return invalid; }
}

/** The variables the process is started with, beside the ones the project names. */
export const BRIDGE_PORT_VARIABLE = "OMEGA_BRIDGE_PORT";
export const BRIDGE_TOKEN_VARIABLE = "OMEGA_BRIDGE_TOKEN";
export const BRIDGE_DATA_VARIABLE = "OMEGA_BRIDGE_DATA";
/** `omega dev --debug-port` / `--wait-for-client`: read by the Python bootstrap before it scrubs OMEGA_* variables. */
export const BRIDGE_DEBUG_PORT_VARIABLE = "OMEGA_BRIDGE_DEBUG_PORT";
export const BRIDGE_DEBUG_WAIT_VARIABLE = "OMEGA_BRIDGE_DEBUG_WAIT";
/** Set to "1" by the host when the child runs hosted or under its own identity: `checkpointer.serde.pickle_fallback` is refused and serde modules must live in the project. */
export const BRIDGE_SERDE_RESTRICTED_VARIABLE = "OMEGA_BRIDGE_SERDE_RESTRICTED";
export const BRIDGE_PROTOCOL_VARIABLE = "OMEGA_BRIDGE_PROTOCOL";

/** The longest line of the process's own output (or of an error it reports) that is shown anywhere. */
export const BRIDGE_LINE_MAX = 300;
/** At most this many entries come from one process. */
export const BRIDGE_ENTRIES_MAX = 64;

/** How a thread keeps its state between runs (ANY-HARNESS B.2). */
export type BridgeStateTier = "native" | "save" | "replay";
export const BRIDGE_STATE_TIERS: readonly BridgeStateTier[] = Object.freeze(["native", "save", "replay"] as const);

/** The frames an entry says it streams; a frame of another kind may still come and is mapped the same way. */
export type BridgeStreamKind = "message" | "update" | "custom";

export interface BridgeLoadError {
  readonly code: string;
  /** One line, at most BRIDGE_LINE_MAX characters. */
  readonly message: string;
  readonly hint: string | null;
}

export interface BridgeDescribedEntry {
  readonly id: string;
  readonly label: string;
  /** The framework package, as the project's lockfile spells it (identification only). */
  readonly framework: string | null;
  /** The graph's own description (a langgraph.json { "path", "description" } graph object), at most 4096 characters. */
  readonly description?: string;
  readonly inputSchema?: JsonObject;
  /** Opt-in run context schema; currently supported only for LangGraph. */
  readonly contextSchema?: JsonObject;
  /** The framework's own JSON schemas (LangGraph: input, output, state, config), each at most BRIDGE_SCHEMA_BYTES_MAX. */
  readonly schemas?: BridgeEntrySchemas;
  readonly graph?: JsonObject;
  readonly state: BridgeStateTier;
  readonly streams: readonly BridgeStreamKind[];
  readonly interrupts: boolean;
  /** Variable names the entry reads (never values). */
  readonly requiredEnv: readonly string[];
  readonly optionalEnv?: readonly string[];
  /** Optional child capability; absent means native thread copying is unsupported. */
  readonly threadCopy?: "idle-full-history-v1";
  /** Optional child capability, separate from threadCopy: a new thread holding one root checkpoint and its parent ancestry. */
  readonly threadFork?: "idle-root-checkpoint-v1";
  /** Optional child capability for native history and idle, root SDK checkpoint replay. */
  readonly checkpointReplay?: "idle-root-sdk-v1";
  /** Optional: replay may name `checkpoint_ns`, a declared subgraph's own checkpointer=True checkpoint (requires checkpointReplay). */
  readonly subgraphReplay?: "declared-subgraph-v1";
  /** Optional idle-root update_state followed by native continuation in one reservation. */
  readonly stateEditContinue?: "idle-root-sdk-v1";
  /** Explicit LangGraph/owned-saver update_state envelope: commits native state without executing nodes. */
  readonly stateEdit?: "native-update-only-v1";
  /** Optional child capability: the interrupt ids pending at a thread's native HEAD can be read (`POST /pending-interrupts`). */
  readonly pendingInterrupts?: "head-v1";
  /** Optional child capability: run and replay requests may ask for marked interrupt frames (`pauseMarker`). */
  readonly pauseMarker?: "marked-pause-v1";
  /** Optional child capability: a resume's LangGraph Command takes goto Send `{node, input}` targets and update
   * `[key, value]` pairs. Any other described value reads as absent. */
  readonly commandInput?: "send-pairs-v1";
  /** Optional child capability: a run may ask for LangGraph's own `debug` parts as native frames (`nativeStreamModes`). */
  readonly nativeStreamModes?: "debug-v1";
  /**
   * Python langgraph.json build metadata (dependencies, base_image, dockerfile_lines, ui, ...), validated by the child and
   * carried through untouched: nothing here changes how the entry runs, and `omega deploy` owns applying it.
   */
  readonly build?: JsonObject;
  /** Optional child capability: run and replay requests may ask for live `task` frames (`taskStatus`). */
  readonly taskStatus?: "task-status-v1";
  /** The entry did not load in the process (an import error): it is listed, never run. */
  readonly loadError?: BridgeLoadError;
}

export interface BridgeDescription {
  readonly protocol: typeof BRIDGE_PROTOCOL;
  readonly agent: { readonly language: string; readonly version: string | null };
  readonly entries: readonly BridgeDescribedEntry[];
}

/** Display-only root graph. Runnable code, node config and SDK metadata never cross this boundary. */
export type BridgeTopology = {
  schema: "langgraph-root/1";
  nodes: { id: string; label: string }[];
  edges: { source: string; target: string; conditional: boolean; label: string | null }[];
  /** Optional: compiled subgraph nodes' own root graphs, ids qualified `parent:child` (LangGraph's xray ids). */
  groups?: BridgeTopologyGroup[];
};

/** One compiled subgraph node: `id` is a node of the containing graph; every node id is prefixed `${id}:`. */
export type BridgeTopologyGroup = {
  id: string;
  nodes: BridgeTopology["nodes"];
  edges: BridgeTopology["edges"];
  /** Optional: the compiled subgraph's own input, output, state, config and context schemas, as the framework renders them. */
  schemas?: BridgeGroupSchemas;
  groups?: BridgeTopologyGroup[];
};

/** Sanitize optional topology without rejecting an otherwise runnable entry; never keep a partial graph. */
export function bridgeTopology(value: unknown): BridgeTopology | undefined {
  const graph = record(value);
  if (graph === undefined || field(graph, "schema") !== "langgraph-root/1") return undefined;
  // The root graph alone keeps its 256-node / 1024-edge bound; the whole picture with its nested groups, 2048 / 8192.
  const budget = { nodes: 2048, edges: 8192, schemaBytes: { bytes: BRIDGE_GROUP_SCHEMAS_BYTES_MAX }, ids: new Set<string>() };
  const root = topologyGraph(graph, "", budget);
  if (root === undefined || root.nodes.length > 256 || root.edges.length > 1024) return undefined;
  if (field(graph, "groups") === undefined) return { schema: "langgraph-root/1", nodes: root.nodes, edges: root.edges };
  const groups = topologyGroups(field(graph, "groups"), root.ids, 1, budget);
  return groups === undefined ? undefined : { schema: "langgraph-root/1", nodes: root.nodes, edges: root.edges, groups };
}

/** The whole picture's remaining size, and every node id seen so far: a qualified id appears once in it. */
type TopologyBudget = { nodes: number; edges: number; readonly schemaBytes: { bytes: number }; readonly ids: Set<string> };

/** Nested groups up to depth 8, counted against the whole picture's 2048-node / 8192-edge budget. */
function topologyGroups(value: unknown, parentIds: ReadonlySet<string>, depth: number,
  budget: TopologyBudget): BridgeTopologyGroup[] | undefined {
  if (depth > 8 || !Array.isArray(value) || value.length === 0) return undefined;
  const groups: BridgeTopologyGroup[] = [], seen = new Set<string>();
  for (const raw of value) {
    const group = record(raw), id = group === undefined ? undefined : field(group, "id");
    if (typeof id !== "string" || !parentIds.has(id) || seen.has(id) || id === "__start__" || id === "__end__"
      || id.endsWith(":__start__") || id.endsWith(":__end__")) return undefined;
    seen.add(id);
    const graph = topologyGraph(group!, `${id}:`, budget);
    if (graph === undefined) return undefined;
    const described = Object.hasOwn(group!, "schemas") ? bridgeGroupSchemas(field(group!, "schemas"), budget.schemaBytes) : undefined;
    const base = { id, nodes: graph.nodes, edges: graph.edges, ...(described === undefined ? {} : { schemas: described }) };
    const nested = field(group!, "groups");
    if (nested === undefined) { groups.push(base); continue; }
    const inner = topologyGroups(nested, graph.ids, depth + 1, budget);
    if (inner === undefined) return undefined;
    groups.push({ ...base, groups: inner });
  }
  return groups;
}

/** One graph's nodes and edges; every node id carries `prefix`, and every node is reachable from `${prefix}__start__`. */
function topologyGraph(graph: Readonly<Record<string, unknown>>, prefix: string, budget: TopologyBudget):
  { nodes: BridgeTopology["nodes"]; edges: BridgeTopology["edges"]; ids: Set<string> } | undefined {
  const rawNodes = field(graph, "nodes"), rawEdges = field(graph, "edges");
  if (!Array.isArray(rawNodes) || rawNodes.length === 0 || !Array.isArray(rawEdges)) return undefined;
  budget.nodes -= rawNodes.length; budget.edges -= rawEdges.length;
  if (budget.nodes < 0 || budget.edges < 0) return undefined;
  const nodes: BridgeTopology["nodes"] = [], edges: BridgeTopology["edges"] = [], ids = new Set<string>();
  const text = (value: unknown, fallback: string): string => {
    if (typeof value !== "string") return fallback;
    const clean = value.replace(/[\p{C}\p{Z}]/gu, " ").replace(/ +/g, " ").trim();
    let kept = "";
    for (const char of clean) { if (kept.length + char.length > 120) break; kept += char; }
    return kept || fallback;
  };
  for (const raw of rawNodes) {
    const node = record(raw), id = node === undefined ? undefined : field(node, "id");
    if (typeof id !== "string" || id.trim() === "" || id.length > 120 || /[\p{C}\p{Z}]/u.test(id.replaceAll(" ", "")) || ids.has(id)
      || !id.startsWith(prefix) || id.length === prefix.length || budget.ids.has(id)) return undefined;
    ids.add(id); budget.ids.add(id);
    nodes.push({ id, label: text(field(node!, "label"), id) });
  }
  for (const raw of rawEdges) {
    const edge = record(raw);
    if (edge === undefined) return undefined;
    const source = field(edge, "source"), target = field(edge, "target"), conditional = field(edge, "conditional"), label = field(edge, "label");
    if (typeof source !== "string" || typeof target !== "string" || !ids.has(source) || !ids.has(target) || typeof conditional !== "boolean") return undefined;
    edges.push({ source, target, conditional, label: conditional ? text(label, target) : typeof label === "string" ? text(label, target) : null });
  }
  // A disconnected component or orphan is never drawn as a partial picture: every node is reachable from the start.
  const start = `${prefix}__start__`;
  if (!ids.has(start)) return undefined;
  const reached = new Set([start]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { source, target } of edges) if (reached.has(source) && !reached.has(target)) { reached.add(target); grew = true; }
  }
  return reached.size === ids.size ? { nodes, edges, ids } : undefined;
}

/** One turn of a thread's transcript, as the replay tier sends it back. */
export interface BridgeTurn {
  readonly role: "user" | "assistant";
  readonly content: JsonValue;
}

/** DELETE /omega-bridge/v1/threads/{threadId}: the entry whose native state is being removed.
 * Omit the body only for legacy catalog-wide forget semantics (single-entry peers are unchanged).
 */
export interface BridgeForgetRequest {
  readonly entryId: string;
}

/**
 * The authenticated caller of a run, for a Python LangGraph entry: the graph reads it as LangGraph Platform's
 * `langgraph_auth_user`, `langgraph_auth_user_id` and `langgraph_auth_permissions`. Server-only: the bridge reads it only
 * when the host sends it. The serve host (gateway S6) builds it from the authenticated principal; local Studio sends
 * none, and a run with no request carries no identity. It never comes from `input` or `configurable` (the child refuses
 * `langgraph_auth_` keys there).
 * The child bounds it (identity 1-256 characters, at most 64 permissions of 1-128 characters without whitespace, no
 * control or format characters) and drops the whole identity when it does not fit; it never stores it.
 */
export interface BridgeServerAuthUser {
  readonly identity: string;
  readonly permissions: readonly string[];
  readonly display?: { readonly name?: string; readonly email?: string };
}

/** POST /omega-bridge/v1/runs. */
export interface BridgeRunRequest {
  readonly runId: string;
  readonly entryId: string;
  /** The thread the run belongs to; null for a run on no thread. */
  readonly threadId: string | null;
  /** Python child admission per (entryId, threadId): reject (default), interrupt, enqueue, or LangGraph rollback.
   * Enqueue: FIFO, at most 64 waiting runs per entry/thread; a waiter stays queued while its client is
   * connected and an earlier run is active, and leaves the queue if the client disconnects; 409
   * thread_queue_full past the bound. Process-local, not a durable job queue.
   * Rollback: cancel one same-entry run, await cleanup and event-loop shutdown,
   * then restore its pre-run SQLite checkpoints, pending writes and interrupt markers
   * before starting the replacement. The thread cancel action=rollback uses the
   * same restoration; cancelled-run checkpoints are removed, not retained as a fork.
   * Store/external side effects are not undone. Busy queues refuse.
   */
  readonly multitaskStrategy?: "reject" | "interrupt" | "enqueue" | "rollback";
  readonly input: JsonValue;
  /** Validated context only; never RunnableConfig or checkpoint controls. */
  readonly context?: JsonObject;
  /** LangGraph per-run breakpoints: native node names, or "*" for every node; this run only, on a thread. */
  readonly interruptBefore?: "*" | readonly string[];
  readonly interruptAfter?: "*" | readonly string[];
  /** LangGraph per-run checkpoint persistence; omitted means sync. */
  readonly durability?: "exit" | "async" | "sync";
  /** Extra LangGraph streams: debug/tasks are updates; events is a native v2 langgraph.events custom frame. */
  readonly streamModes?: readonly ("debug" | "tasks" | "events")[];
  /** LangGraph only, on the content lane: also send LangGraph's own stream parts as `native` frames (BridgeNativeFrame). */
  readonly nativeStreams?: true;
  /** With nativeStreams, on an entry that describes nativeStreamModes "debug-v1": also send the SDK's `debug` parts. */
  readonly nativeStreamModes?: readonly ["debug"];
  /** LangGraph user settings, at most 64 KiB compact UTF-8 JSON; no checkpoint keys, `langgraph_auth_` keys or __-prefixed keys. */
  readonly configurable?: JsonObject;
  /** The authenticated caller, for this invocation only (see BridgeServerAuthUser). Omitted: the graph sees no auth keys. */
  readonly serverAuthUser?: BridgeServerAuthUser;
  /** LangGraph per-run recursion_limit: an integer from 1 to 2147483647, for this invocation (start, resume or replay)
   * only; omitted keeps LangGraph's own default. Exceeding it fails the run with GraphRecursionError (code recursion_limit). */
  readonly recursionLimit?: number;
  /** The save tier: what the previous run's final frame saved. */
  readonly previous: JsonValue | null;
  /** The replay tier: the thread's transcript so far. */
  readonly history: readonly BridgeTurn[];
  /** A run that continues an interrupt: the answer to it. */
  readonly resume: JsonValue | null;
  /** Asks a replay-capable entry, on a thread, for a `checkpoint` frame per root SDK checkpoint it persists. */
  readonly checkpointIdentity?: true;
  /** Asks for marked interrupt frames (`pause`: interrupt | interrupts | breakpoint, interrupt ids always listed).
   * Send only to an entry that describes pauseMarker "marked-pause-v1". */
  readonly pauseMarker?: true;
  /**
   * LangGraph's runs `on_completion` for a run with no thread (`threadId` null). "delete", the default and the native
   * default, removes the run's temporary thread when it ends, and an interrupt in such a run keeps its pause
   * (frame `kept: "paused"` plus `threadId`, the run id: a resumable thread; 100 per deployment, 7 days; `stateless_pause_cap` past the cap). "keep" keeps the temporary thread as a durable thread named by the run id: the first
   * frame is `{kind: "thread", threadId}`, the terminal frame (final, interrupt or error) carries the same `threadId`,
   * an interrupt is a normal pause, and a later run with `threadId` set to that id resumes it. Any other value is a
   * 400 and writes nothing. A run that already names a thread is unchanged by either value.
   */
  readonly onCompletion?: "delete" | "keep";
  /** Asks for `task` frames (live subgraph status), only to an entry that describes taskStatus "task-status-v1". */
  readonly taskStatus?: true;
  /** W3C trace context of the Omega run, so the agent's own spans can be its children. */
  readonly traceparent: string;
  /** False when calls' content is kept nowhere: the process should not send message text. */
  readonly contentLane: boolean;
}

export interface BridgeCheckpoint {
  readonly checkpoint_id: string;
  readonly parent_checkpoint_id: string | null;
  readonly checkpoint_ns: string;
  readonly next: readonly string[];
  readonly values: JsonValue;
  /** Only on a history read that asked for anchors (declared child namespace): the ROOT checkpoint its subgraph ran from. */
  readonly root_checkpoint_id?: string;
  /** Only with `root_checkpoint_id`: when the SDK wrote the subgraph checkpoint. */
  readonly created_at?: string;
}
/** A declared child graph a ROOT checkpoint's task runs: its node name and its persisted LangGraph namespace. */
export interface BridgeChildNamespace { readonly name: string; readonly checkpoint_ns: string }
export type BridgeChildrenResult = { readonly status: "ok"; readonly children: readonly BridgeChildNamespace[] }
  | { readonly status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };
export type BridgeHistoryResult = { readonly status: "ok"; readonly checkpoints: readonly BridgeCheckpoint[] }
  | { readonly status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };
/** One declared child graph's state under a root checkpoint, as native get_state(subgraphs=True).tasks[].state nests it. */
export interface BridgeSubgraphState {
  readonly node: string;
  /** The SDK checkpoint namespace of the child (`node:task`, nested levels joined with `|`). */
  readonly namespace: string;
  readonly checkpoint_id: string;
  readonly parent_checkpoint_id: string | null;
  readonly next: readonly string[];
  readonly values: JsonValue;
  /** The child's own tasks as a ThreadState row carries them (each with its interrupts), its interrupts, its allow-listed metadata and when the SDK wrote it. */
  readonly tasks: readonly BridgeThreadStateTask[];
  readonly interrupts: readonly BridgeThreadStateInterrupt[];
  readonly metadata: BridgeThreadStateMetadata;
  readonly created_at: string | null;
  readonly subgraphs: readonly BridgeSubgraphState[];
  /** The child has declared children of its own below the requested depth. */
  readonly cut: boolean;
}
export type BridgeSubgraphStateResult = { readonly status: "ok"; readonly subgraphs: readonly BridgeSubgraphState[] }
  | { readonly status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };
/** The deepest nesting one read may ask for. */
export const BRIDGE_SUBGRAPH_DEPTH_MAX = 8;

/** The route that answers the interrupt ids pending at a thread's native HEAD: POST {entryId, thread_id}. */
export const BRIDGE_PENDING_INTERRUPTS_ROUTE = "/omega-bridge/v1/pending-interrupts";
/** The most interrupt ids one pending-interrupts answer may carry. */
export const BRIDGE_PENDING_INTERRUPTS_MAX = 64;
export type BridgePendingInterruptsResult = { readonly checkpointId: string | null; readonly interruptIds: readonly string[] }
  | { readonly status: "unsupported" | "busy" | "invalid" | "failed" };
/** Exact own-field reply: `{checkpoint_id: string | null, interrupts: [{id: string}]}`, at most 64 ids; anything else is invalid. */
export function parsePendingInterrupts(value: unknown): BridgePendingInterruptsResult {
  const invalid = { status: "invalid" } as const;
  const body = historyRecord(value, ["checkpoint_id", "interrupts"]);
  if (body === undefined) return invalid;
  const checkpointId = body.checkpoint_id;
  if (checkpointId !== null && (typeof checkpointId !== "string" || checkpointId === "")) return invalid;
  const rows = body.interrupts;
  if (!Array.isArray(rows) || rows.length > BRIDGE_PENDING_INTERRUPTS_MAX) return invalid;
  const interruptIds: string[] = [];
  for (const raw of Array.from(rows)) {
    const row = historyRecord(raw, ["id"]);
    if (row === undefined || typeof row.id !== "string") return invalid;
    interruptIds.push(row.id);
  }
  return { checkpointId, interruptIds };
}

/** A checkpoint reference in a native ThreadState row (langgraph_sdk Checkpoint). */
export interface BridgeThreadStateCheckpoint {
  readonly thread_id: string;
  readonly checkpoint_ns: string;
  readonly checkpoint_id: string | null;
  readonly checkpoint_map: JsonObject | null;
}
export interface BridgeThreadStateInterrupt { readonly value: JsonValue; readonly id: string }
/** Only the closed allowlist of sdks/python/omega_bridge/metadata_policy.py; any other key makes the row invalid. */
export interface BridgeThreadStateMetadata {
  readonly source?: "input" | "loop" | "update" | "fork";
  readonly step?: number;
  readonly parents?: Readonly<Record<string, string>>;
}
export const BRIDGE_THREAD_STATE_METADATA_KEYS = ["source", "step", "parents"] as const;
export interface BridgeThreadStateTask {
  readonly id: string;
  readonly name: string;
  readonly path: readonly JsonValue[];
  readonly error: string | null;
  readonly interrupts: readonly BridgeThreadStateInterrupt[];
  /** A subgraph task's own checkpoint config, or null. */
  readonly checkpoint: BridgeThreadStateCheckpoint | null;
  /** Nested subgraph state is not read at the root: always null here. */
  readonly state: null;
  readonly result: JsonValue | null;
}
/** One root checkpoint as a native LangGraph ThreadState (snake_case, as langgraph_sdk has it). */
export interface BridgeNativeThreadState {
  readonly values: JsonValue;
  readonly next: readonly string[];
  readonly checkpoint: BridgeThreadStateCheckpoint & { readonly checkpoint_ns: ""; readonly checkpoint_id: string };
  readonly metadata: BridgeThreadStateMetadata;
  readonly created_at: string | null;
  readonly parent_checkpoint: (BridgeThreadStateCheckpoint & { readonly checkpoint_ns: ""; readonly checkpoint_id: string }) | null;
  readonly tasks: readonly BridgeThreadStateTask[];
  readonly interrupts: readonly BridgeThreadStateInterrupt[];
}
export type BridgeThreadStatesResult = { readonly status: "ok"; readonly states: readonly BridgeNativeThreadState[] }
  | { readonly status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };
/** Where a ThreadState read starts: one exact root checkpoint (inclusive), or strictly before one. Not both. */
export interface BridgeThreadStatesOptions {
  readonly checkpointId?: string;
  readonly before?: string;
}
/** The SDK checkpoint id bound the child accepts for checkpoint_id/before (bootstrap.py history). */
export function isBridgeCheckpointId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
}

/** The most supersteps, and updates per superstep, one seed may carry (LangGraph Platform threads.create). */
export const BRIDGE_SEED_SUPERSTEPS_MAX = 256;
export const BRIDGE_SEED_UPDATES_MAX = 128;
/** The most bytes one seed body may carry: 128 updates of up to 1 MiB each, capped at a hard 64 MiB. */
export const BRIDGE_SEED_BODY_MAX = 64 * 1048576;
/** One native update: values (or a Command's update/goto) written as the output of the declared node as_node. */
export interface BridgeSeedUpdate {
  readonly values?: JsonObject;
  readonly command?: JsonObject;
  readonly as_node: string;
}
export interface BridgeSeedSuperstep { readonly updates: readonly BridgeSeedUpdate[] }
/** ambiguous: the child may have written and its rollback is unconfirmed; delete the bridge thread. */
export type BridgeSeedResult = { readonly status: "seeded"; readonly checkpointId: string; readonly next: readonly string[]; readonly values: JsonValue }
  | { readonly status: "busy" | "not_empty" | "unsupported" | "invalid" | "too_large" | "ambiguous" };
/** The thread id belongs only in the replay URL, never in this body. */
export interface BridgeReplayRequest {
  readonly entryId: string;
  readonly runId: string;
  readonly checkpointId: string;
  /** Replay a declared subgraph's own checkpoint (root when absent); only for entries describing subgraphReplay. */
  readonly checkpoint_ns?: string;
  /** Per-replay LangGraph user settings; the same restrictions as BridgeRunRequest.configurable. */
  readonly configurable?: JsonObject;
  /** The authenticated caller, as for BridgeRunRequest.serverAuthUser. */
  readonly serverAuthUser?: BridgeServerAuthUser;
  /** Per-replay LangGraph recursion_limit, as for BridgeRunRequest.recursionLimit. */
  readonly recursionLimit?: number;
  /** Validated runtime context, as for an ordinary run; never checkpoint controls. */
  readonly context?: JsonObject;
  /** Requests a checkpoint frame per persisted root SDK checkpoint on the replayed branch. */
  readonly checkpointIdentity?: true;
  /** Asks for marked interrupt frames, as for an ordinary run (only when the entry describes pauseMarker). */
  readonly pauseMarker?: true;
  /** The per-run options of an ordinary run, with its rules and values (BridgeRunRequest): LangGraph only. */
  readonly durability?: "exit" | "async" | "sync";
  readonly streamModes?: readonly ("debug" | "tasks" | "events")[];
  /** Per-replay breakpoints: native node names, or "*"; the replay pauses like a run (a resumable pause) at them. */
  readonly interruptBefore?: "*" | readonly string[];
  readonly interruptAfter?: "*" | readonly string[];
  /** LangGraph only, on the content lane: also send LangGraph's own stream parts as `native` frames, as for a run. */
  readonly nativeStreams?: true;
  /** Asks for `task` frames, as for an ordinary run (only when the entry describes taskStatus). */
  readonly taskStatus?: true;
  readonly traceparent: string;
  readonly contentLane: boolean;
}

/** updateAndContinue sends a runs envelope; the thread id is supplied separately.
 * values contains ONLY caller-changed channels. Native reducers apply once; do
 * not forward a full snapshot or a whole node output as an edited state patch.
 */
export interface BridgeStateEditContinueRequest extends BridgeReplayRequest {
  readonly values: JsonObject;
  /** A real native node name, including "agent"; omit for SDK inference. */
  readonly asNode?: string;
  readonly context?: JsonObject;
}

/** Root, or bounded printable SDK node:task components. Declaration/existence is checked by the child. */
export function isCheckpointNamespace(value: unknown): value is string {
  return typeof value === "string" && value.length <= 2048 && [...value].length <= 1024 && !/[\p{C}\p{Z}]/u.test(value.replaceAll(" ", ""))
    && (value === "" || value.split("|").every(part => part.indexOf(":") > 0 && part.indexOf(":") < part.length - 1));
}

/** A replay namespace: pipe-separated bare declared-subgraph names, a checkpointer=True child's own (never `name:task`). */
export function isReplayNamespace(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\p{C}\p{Z}]/u.test(value.replaceAll(" ", ""))
    && value.split("|").every(part => part.length > 0 && !part.includes(":"));
}

/** Exact own-field history in the requested namespace, retaining the child's newest-first order. */
export function parseHistory(value: unknown, entryId: string, threadId: string, limit: number, namespace: string = "", anchors: boolean = false): BridgeHistoryResult {
  const invalid = { status: "invalid" } as const;
  const body = historyRecord(value, ["entryId", "threadId", "checkpoints"]);
  if (!isCheckpointNamespace(namespace) || !Number.isInteger(limit) || limit < 1 || limit > 100 || body === undefined || body.entryId !== entryId || body.threadId !== threadId
    || !Array.isArray(body.checkpoints) || body.checkpoints.length > limit) return invalid;
  const checkpoints: BridgeCheckpoint[] = [];
  for (const value of body.checkpoints) {
    const item = historyRecord(value, anchors ? ["checkpoint_id", "parent_checkpoint_id", "checkpoint_ns", "next", "values", "root_checkpoint_id", "created_at"]
      : ["checkpoint_id", "parent_checkpoint_id", "checkpoint_ns", "next", "values"]);
    if (item === undefined) return invalid;
    const { checkpoint_id, parent_checkpoint_id, checkpoint_ns, next, values, root_checkpoint_id, created_at } = item;
    if (anchors && (typeof root_checkpoint_id !== "string" || root_checkpoint_id === "" || typeof created_at !== "string" || created_at === "")) return invalid;
    if (typeof checkpoint_id !== "string" || checkpoint_id.length === 0 || (parent_checkpoint_id !== null && typeof parent_checkpoint_id !== "string")
      || checkpoint_ns !== namespace || !Array.isArray(next) || !Array.from(next).every((node: unknown) => typeof node === "string") || !historyJson(values)) return invalid;
    checkpoints.push({ checkpoint_id, parent_checkpoint_id, checkpoint_ns, next: [...next], values,
      ...(anchors ? { root_checkpoint_id: root_checkpoint_id as string, created_at: created_at as string } : {}) });
  }
  return { status: "ok", checkpoints };
}

/** Exact own-field child states of one root checkpoint, nested to at most `depth` levels. */
export function parseSubgraphState(value: unknown, entryId: string, threadId: string, checkpointId: string, depth: number): BridgeSubgraphStateResult {
  const invalid = { status: "invalid" } as const;
  const body = historyRecord(value, ["entryId", "threadId", "checkpointId", "subgraphs"]);
  if (!Number.isInteger(depth) || depth < 1 || depth > BRIDGE_SUBGRAPH_DEPTH_MAX || body === undefined || body.entryId !== entryId
    || body.threadId !== threadId || body.checkpointId !== checkpointId) return invalid;
  const parse = (items: unknown, remaining: number): BridgeSubgraphState[] | undefined => {
    if (!Array.isArray(items)) return undefined;
    const found: BridgeSubgraphState[] = [];
    for (const raw of items as unknown[]) {
      const item = historyRecord(raw, ["node", "namespace", "checkpoint_id", "parent_checkpoint_id", "next", "values", "tasks", "interrupts", "metadata", "created_at", "subgraphs", "cut"]);
      if (item === undefined) return undefined;
      const { node, checkpoint_id, parent_checkpoint_id, next, values, tasks, interrupts, metadata, created_at, subgraphs, cut } = item;
      const namespace = field(item, "namespace");
      if (typeof node !== "string" || node === "" || typeof namespace !== "string" || namespace === "" || !isCheckpointNamespace(namespace)
        || namespace.split("|").at(-1)!.split(":")[0] !== node || typeof checkpoint_id !== "string" || checkpoint_id === ""
        || (parent_checkpoint_id !== null && typeof parent_checkpoint_id !== "string") || typeof cut !== "boolean"
        || !Array.isArray(next) || !Array.from(next).every((name: unknown) => typeof name === "string") || !historyJson(values)
        || !historyJson(tasks) || !historyJson(interrupts) || !historyJson(metadata)
        || (created_at !== null && typeof created_at !== "string")) return undefined;
      const childTasks = threadStateTasks(tasks);
      const childInterrupts = threadStateInterrupts(interrupts);
      const childMetadata = threadStateMetadata(metadata);
      if (childTasks === undefined || childInterrupts === undefined || childMetadata === undefined) return undefined;
      const nested = remaining > 1 ? parse(subgraphs, remaining - 1) : Array.isArray(subgraphs) && subgraphs.length === 0 ? [] : undefined;
      if (nested === undefined) return undefined;
      found.push({ node, namespace, checkpoint_id, parent_checkpoint_id, next: [...next], values, tasks: childTasks, interrupts: childInterrupts,
        metadata: childMetadata, created_at, subgraphs: nested, cut });
    }
    return found;
  };
  const subgraphs = parse(body.subgraphs, depth);
  return subgraphs === undefined ? invalid : { status: "ok", subgraphs };
}

/** Exact ThreadState rows (POST /history with snapshot), root namespace of this thread, newest first. */
export function parseThreadStates(value: unknown, entryId: string, threadId: string, limit: number): BridgeThreadStatesResult {
  const invalid = { status: "invalid" } as const;
  const body = historyRecord(value, ["entryId", "threadId", "checkpoints"]);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || body === undefined || body.entryId !== entryId || body.threadId !== threadId
    || !Array.isArray(body.checkpoints) || body.checkpoints.length > limit) return invalid;
  const states: BridgeNativeThreadState[] = [];
  for (const item of body.checkpoints) {
    const state = threadStateRow(item, threadId);
    if (state === undefined) return invalid;
    states.push(state);
  }
  return { status: "ok", states };
}

function threadStateRow(value: unknown, threadId: string): BridgeNativeThreadState | undefined {
  const row = historyRecord(value, ["values", "next", "checkpoint", "metadata", "created_at", "parent_checkpoint", "tasks", "interrupts"]);
  if (row === undefined || !historyJson(value)) return undefined;
  const root = (item: unknown) => {
    const checkpoint = threadStateCheckpoint(item);
    return checkpoint !== undefined && checkpoint.thread_id === threadId && checkpoint.checkpoint_ns === "" && checkpoint.checkpoint_map === null
      && typeof checkpoint.checkpoint_id === "string" && checkpoint.checkpoint_id !== "" ? checkpoint : undefined;
  };
  const checkpoint = root(row.checkpoint);
  const parent = row.parent_checkpoint === null ? null : root(row.parent_checkpoint);
  const interrupts = threadStateInterrupts(row.interrupts);
  const metadata = threadStateMetadata(row.metadata);
  const tasks = threadStateTasks(row.tasks);
  if (checkpoint === undefined || parent === undefined || interrupts === undefined || metadata === undefined || tasks === undefined
    || !Array.isArray(row.next) || !row.next.every((node: unknown) => typeof node === "string")
    || (row.created_at !== null && typeof row.created_at !== "string")) return undefined;
  return { values: row.values as JsonValue, next: [...row.next] as string[], checkpoint: checkpoint as BridgeNativeThreadState["checkpoint"],
    metadata, created_at: row.created_at as string | null,
    parent_checkpoint: parent as BridgeNativeThreadState["parent_checkpoint"], tasks, interrupts };
}

/** The allow-listed metadata of one checkpoint: only `source`, `step` and `parents`, each well formed; anything else refuses. */
function threadStateMetadata(value: unknown): BridgeThreadStateMetadata | undefined {
  const metadata = record(value);
  if (metadata === undefined
    || !Object.keys(metadata).every(key => (BRIDGE_THREAD_STATE_METADATA_KEYS as readonly string[]).includes(key))
    || (Object.hasOwn(metadata, "source") && !["input", "loop", "update", "fork"].includes(metadata.source as string))
    || (Object.hasOwn(metadata, "step") && !Number.isInteger(metadata.step))
    || (Object.hasOwn(metadata, "parents") && !(record(metadata.parents) !== undefined
      && Object.values(metadata.parents as object).every(item => typeof item === "string")))) return undefined;
  return metadata as BridgeThreadStateMetadata;
}

/** The tasks of one checkpoint as a ThreadState row carries them: exact keys, a null `state`, and each task's own interrupts. */
function threadStateTasks(value: unknown): BridgeThreadStateTask[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tasks: BridgeThreadStateTask[] = [];
  for (const item of value) {
    const task = historyRecord(item, ["id", "name", "path", "error", "interrupts", "checkpoint", "state", "result"]);
    const taskInterrupts = task === undefined ? undefined : threadStateInterrupts(task.interrupts);
    const taskCheckpoint = task === undefined || task.checkpoint === null ? null : threadStateCheckpoint(task.checkpoint);
    if (task === undefined || taskInterrupts === undefined || taskCheckpoint === undefined || typeof task.id !== "string"
      || typeof task.name !== "string" || !Array.isArray(task.path) || (task.error !== null && typeof task.error !== "string")
      || task.state !== null) return undefined;
    tasks.push({ id: task.id, name: task.name, path: [...task.path] as JsonValue[], error: task.error as string | null,
      interrupts: taskInterrupts, checkpoint: taskCheckpoint, state: null, result: task.result as JsonValue | null });
  }
  return tasks;
}

function threadStateCheckpoint(value: unknown): BridgeThreadStateCheckpoint | undefined {
  const item = historyRecord(value, ["thread_id", "checkpoint_ns", "checkpoint_id", "checkpoint_map"]);
  return item !== undefined && typeof item.thread_id === "string" && isCheckpointNamespace(item.checkpoint_ns)
    && (item.checkpoint_id === null || typeof item.checkpoint_id === "string")
    && (item.checkpoint_map === null || record(item.checkpoint_map) !== undefined) ? item as unknown as BridgeThreadStateCheckpoint : undefined;
}

function threadStateInterrupts(value: unknown): BridgeThreadStateInterrupt[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: BridgeThreadStateInterrupt[] = [];
  for (const entry of value) {
    const item = historyRecord(entry, ["value", "id"]);
    if (item === undefined || typeof item.id !== "string") return undefined;
    items.push({ value: item.value as JsonValue, id: item.id });
  }
  return items;
}

/** The `childrenOf` answer of the history route: the usual envelope with no checkpoints and exactly the named children. */
export function parseChildren(value: unknown, entryId: string, threadId: string): BridgeChildrenResult {
  const invalid = { status: "invalid" } as const;
  const body = historyRecord(value, ["entryId", "threadId", "checkpoints", "children"]);
  if (body === undefined || body.entryId !== entryId || body.threadId !== threadId || !Array.isArray(body.checkpoints) || body.checkpoints.length !== 0
    || !Array.isArray(body.children) || body.children.length > 100) return invalid;
  const children: BridgeChildNamespace[] = [];
  for (const value of body.children) {
    const item = historyRecord(value, ["name", "checkpoint_ns"]);
    if (item === undefined || typeof item.name !== "string" || item.name === "" || typeof item.checkpoint_ns !== "string"
      || item.checkpoint_ns === "" || !isCheckpointNamespace(item.checkpoint_ns)) return invalid;
    children.push({ name: item.name, checkpoint_ns: item.checkpoint_ns });
  }
  return { status: "ok", children };
}

function historyRecord(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
  const body = record(value);
  return body !== undefined && Reflect.ownKeys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key)) ? body : undefined;
}
function historyJson(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || seen.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  if (Reflect.ownKeys(value).length !== (Array.isArray(value) ? value.length + 1 : Object.keys(value).length)) return false;
  seen.add(value);
  const valid = (Array.isArray(value) ? Array.from(value) : Object.values(value)).every((item: unknown) => historyJson(item, seen));
  seen.delete(value);
  return valid;
}

export type BridgeFrame =
  | { readonly kind: "message"; readonly text: string; readonly namespace?: readonly string[] }
  | { readonly kind: "update"; readonly node: string; readonly data: JsonValue }
  | { readonly kind: "custom"; readonly name: string; readonly data: JsonValue }
  | BridgeNativeFrame
  | BridgeTaskFrame
  | { readonly kind: "interrupt"; readonly value: JsonValue; readonly pause?: BridgePause; readonly threadId?: string; readonly kept?: "paused" }
  | { readonly kind: "final"; readonly output: JsonValue; readonly save?: JsonValue; readonly threadId?: string }
  /** A kept stateless run's thread id (`onCompletion: "keep"`), the first frame of the run. */
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "checkpoint"; readonly checkpointId: string; readonly next: readonly string[] }
  | { readonly kind: "cancelled" }
  | { readonly kind: "error"; readonly message: string; readonly code: string | null; readonly threadId?: string };

/** The LangGraph stream modes a `native` frame carries. */
export type BridgeNativeMode = "values" | "updates" | "messages" | "custom" | "debug";
/**
 * One part of LangGraph's own stream, sent when the run asked for `nativeStreams` on the content lane: its mode, the
 * SDK's namespace (`["review:<task id>"]` for a subgraph; `[]` for the root graph) and its payload as LangGraph emitted it.
 * A `messages` part's data is `[chunk, metadata]` with the chunk's text apart, in `text`, and not in the chunk.
 */
export type BridgeNativeFrame =
  | { readonly kind: "native"; readonly mode: "values" | "updates" | "custom"; readonly ns: readonly string[]; readonly data: JsonValue }
  | { readonly kind: "native"; readonly mode: "messages"; readonly ns: readonly string[]; readonly text: string; readonly data: readonly [JsonObject, JsonObject] }
  | { readonly kind: "native"; readonly mode: "debug"; readonly ns: readonly string[]; readonly data: BridgeDebugPart };

/** One part of LangGraph's own `debug` stream (already masked by the child): a checkpoint, a task or a task result. */
export interface BridgeDebugPart {
  readonly type: "checkpoint" | "task" | "task_result";
  readonly step: JsonValue;
  readonly timestamp: JsonValue;
  readonly payload: JsonObject;
}

/** The deepest namespace a `task` frame may carry (the deepest drawn group). */
export const BRIDGE_TASK_NAMESPACE_DEPTH = 8;
/**
 * One LangGraph task starting or ending, sent when the run asked for `taskStatus` (and the entry described it): the SDK's
 * namespace (`["review:<task id>"]`, `[]` for the root graph), the task's id and node name, its per-namespace tick
 * (`step`) and, on `start`, its Send index (`index`, 0 for a plain node call). A `result` names its `status`, whether
 * the task `wrote` (an updates part was seen), `cached` when a resume re-applied saved writes, and, only on the content
 * lane, a bounded `error`. Never a task's input or result. Best effort: a frame that breaks these rules is dropped
 * by {@link parseFrame}, not a protocol error.
 */
export type BridgeTaskFrame =
  | { readonly kind: "task"; readonly phase: "start"; readonly ns: readonly string[]; readonly id: string; readonly name: string;
      readonly step: number; readonly index: number }
  | { readonly kind: "task"; readonly phase: "result"; readonly ns: readonly string[]; readonly id: string; readonly name: string;
      readonly step: number; readonly status: "succeeded" | "failed" | "waiting" | "cancelled"; readonly wrote: boolean;
      readonly cached?: true; readonly error?: string };

/** One pending native interrupt: its framework id and its value, verbatim. */
export interface BridgeInterruptEntry {
  readonly id: string;
  readonly value: JsonValue;
  /** The JSON Schema the interrupt declared for its answer (native `interrupt(value, response_schema=...)`), when it did. */
  readonly responseSchema?: JsonObject;
}

/**
 * The shape a marked interrupt frame named (`pause`, sent when the run asked for `pauseMarker`): one or several native
 * interrupts, each with its id, or a static / per-run breakpoint. The process decides it from what it observed, so an
 * interrupt value shaped like a list of {id, value} or like {breakpoint, node} is still one interrupt.
 */
export type BridgePause =
  | { readonly kind: "interrupt" | "interrupts"; readonly interrupts: readonly BridgeInterruptEntry[] }
  | {
    readonly kind: "breakpoint"; readonly breakpoint: "before" | "after"; readonly node: string;
    /** The SDK namespace of the graph that paused (`name:task` or a bare `name` per segment), `[]` at the root. Present only when the frame carried it. */
    readonly ns?: readonly string[];
    /** Every node of that superstep the breakpoint matched, in name order, including `node`. Present only when the frame carried it. */
    readonly nodes?: readonly string[];
  };

/** What the process sent does not follow omega-bridge/1. The message is one line and names what is wrong. */
export class BridgeProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeProtocolError";
  }
}

/** Reads GET /omega-bridge/v1/describe. Throws BridgeProtocolError, naming the first problem. */
export function parseDescription(value: unknown): BridgeDescription {
  const body = record(value);
  if (body === undefined) throw new BridgeProtocolError("describe did not answer with a JSON object");
  if (field(body, "protocol") !== BRIDGE_PROTOCOL) {
    throw new BridgeProtocolError(`describe says protocol ${boundedLine(String(field(body, "protocol")), [], 40)}; this omega speaks ${BRIDGE_PROTOCOL}`);
  }
  const agent = record(field(body, "agent"));
  const language = agent === undefined ? undefined : field(agent, "language");
  const version = agent === undefined ? undefined : field(agent, "version");
  const entries = field(body, "entries");
  if (!Array.isArray(entries)) throw new BridgeProtocolError("describe has no entries list");
  if (entries.length > BRIDGE_ENTRIES_MAX) throw new BridgeProtocolError(`describe lists ${entries.length} entries; at most ${BRIDGE_ENTRIES_MAX}`);
  const seen = new Set<string>();
  const parsed = entries.map((item: unknown, index: number): BridgeDescribedEntry => {
    const entry = parseDescribedEntry(item, index);
    if (seen.has(entry.id)) throw new BridgeProtocolError(`describe lists entry ${entry.id} twice`);
    seen.add(entry.id);
    return entry;
  });
  return {
    protocol: BRIDGE_PROTOCOL,
    agent: {
      language: typeof language === "string" && language.trim() !== "" ? boundedLine(language, [], 40) : "unknown",
      version: typeof version === "string" && version.trim() !== "" ? boundedLine(version, [], 40) : null
    },
    entries: parsed
  };
}

/** The most JSON characters one entry's `build` may carry: the child's largest field (256 dockerfile_lines of 4096 characters) plus the other keys' caps, in 1.25 MiB. */
export const BRIDGE_BUILD_MAX_CHARS = 1_310_720;

function parseDescribedEntry(value: unknown, index: number): BridgeDescribedEntry {
  const where = `describe entries[${index}]`;
  const entry = record(value);
  if (entry === undefined) throw new BridgeProtocolError(`${where} is not an object`);
  const id = field(entry, "id");
  if (typeof id !== "string" || !isEntryName(id)) {
    throw new BridgeProtocolError(`${where} needs an id of letters, digits, '_', '.' or '-' (at most 64, starting with a letter or digit)`);
  }
  const label = field(entry, "label");
  if (label !== undefined && (typeof label !== "string" || label.trim() === "")) throw new BridgeProtocolError(`${where} (${id}) has a label that is not text`);
  const framework = field(entry, "framework");
  if (framework !== undefined && framework !== null && typeof framework !== "string") throw new BridgeProtocolError(`${where} (${id}) has a framework that is not text`);
  const description = field(entry, "description");
  if (Object.hasOwn(entry, "description") && (typeof description !== "string" || description.trim() === "" || description.length > 4096)) {
    throw new BridgeProtocolError(`${where} (${id}) has a description that is not text of at most 4096 characters`);
  }
  const inputSchema = field(entry, "inputSchema");
  if (inputSchema !== undefined && record(inputSchema) === undefined) throw new BridgeProtocolError(`${where} (${id}) has an inputSchema that is not an object`);
  const contextSchema = field(entry, "contextSchema");
  if (Object.hasOwn(entry, "contextSchema") && record(contextSchema) === undefined) {
    throw new BridgeProtocolError(`${where} (${id}) has a contextSchema that is not an object`);
  }
  const schemas = field(entry, "schemas");
  const schemasRefused = Object.hasOwn(entry, "schemas") ? schemasProblem(schemas) : undefined;
  if (schemasRefused !== undefined) throw new BridgeProtocolError(`${where} (${id}) has ${schemasRefused}`);
  const graph = field(entry, "graph");
  if (graph !== undefined && record(graph) === undefined) throw new BridgeProtocolError(`${where} (${id}) has a graph that is not an object`);
  const state = field(entry, "state") ?? "replay";
  if (typeof state !== "string" || !(BRIDGE_STATE_TIERS as readonly string[]).includes(state)) {
    throw new BridgeProtocolError(`${where} (${id}) has state ${boundedLine(String(state), [], 40)}; it must be native, save or replay`);
  }
  const streams = field(entry, "streams") ?? [];
  if (!Array.isArray(streams) || streams.some((item: unknown) => typeof item !== "string")) throw new BridgeProtocolError(`${where} (${id}) has streams that are not a list of names`);
  const interrupts = field(entry, "interrupts") ?? false;
  if (typeof interrupts !== "boolean") throw new BridgeProtocolError(`${where} (${id}) has interrupts that is not true or false`);
  const requiredEnv = field(entry, "requiredEnv") ?? [];
  if (!Array.isArray(requiredEnv) || requiredEnv.some((item: unknown) => typeof item !== "string" || !isVariableName(item))) {
    throw new BridgeProtocolError(`${where} (${id}) has requiredEnv that is not a list of variable names`);
  }
  const optionalEnv = field(entry, "optionalEnv");
  if (optionalEnv !== undefined && (!Array.isArray(optionalEnv) || optionalEnv.some((item: unknown) => typeof item !== "string" || !isVariableName(item) || /^(FI_|OMEGA_|PYTHON)/i.test(item)))) {
    throw new BridgeProtocolError(`${where} (${id}) has optionalEnv that is not a list of permitted variable names`);
  }
  const threadCopy = field(entry, "threadCopy");
  if (Object.hasOwn(entry, "threadCopy") && threadCopy !== "idle-full-history-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported threadCopy capability`);
  }
  const threadFork = field(entry, "threadFork");
  if (Object.hasOwn(entry, "threadFork") && threadFork !== "idle-root-checkpoint-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported threadFork capability`);
  }
  const checkpointReplay = field(entry, "checkpointReplay");
  if (Object.hasOwn(entry, "checkpointReplay") && checkpointReplay !== "idle-root-sdk-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported checkpointReplay capability`);
  }
  const subgraphReplay = field(entry, "subgraphReplay");
  if (Object.hasOwn(entry, "subgraphReplay") && subgraphReplay !== "declared-subgraph-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported subgraphReplay capability`);
  }
  const stateEditContinue = field(entry, "stateEditContinue");
  if (Object.hasOwn(entry, "stateEditContinue") && stateEditContinue !== "idle-root-sdk-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported stateEditContinue capability`);
  }
  const stateEdit = field(entry, "stateEdit");
  if (Object.hasOwn(entry, "stateEdit") && stateEdit !== "native-update-only-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported stateEdit capability`);
  }
  const pauseMarker = field(entry, "pauseMarker");
  if (Object.hasOwn(entry, "pauseMarker") && pauseMarker !== "marked-pause-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported pauseMarker capability`);
  }
  const pendingInterrupts = field(entry, "pendingInterrupts");
  if (Object.hasOwn(entry, "pendingInterrupts") && pendingInterrupts !== "head-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported pendingInterrupts capability`);
  }
  const commandInput = field(entry, "commandInput") === "send-pairs-v1" ? "send-pairs-v1" as const : undefined;
  // Older and newer children differ: an unknown value is "not advertised", never an error.
  const nativeStreamModes = field(entry, "nativeStreamModes");
  const build = field(entry, "build");
  if (Object.hasOwn(entry, "build") && record(build) === undefined) {
    throw new BridgeProtocolError(`${where} (${id}) has build metadata that is not an object`);
  }
  // The size check is this entry's own: one oversized build marks that entry unloadable (listed, never run) and leaves
  // every other entry of the describe alone. The cap is what the child's per-field caps can produce (registry.py
  // _build_metadata: dockerfile_lines up to 256 x 4096 characters is the largest field), not a tighter number.
  const buildTooLarge = Object.hasOwn(entry, "build") && JSON.stringify(build).length > BRIDGE_BUILD_MAX_CHARS;
  const taskStatus = field(entry, "taskStatus");
  if (Object.hasOwn(entry, "taskStatus") && taskStatus !== "task-status-v1") {
    throw new BridgeProtocolError(`${where} (${id}) has an unsupported taskStatus capability`);
  }
  const loadError = buildTooLarge
    ? { code: "build_too_large", message: "This entry's langgraph.json build metadata is larger than the bridge accepts.", hint: "Shorten dockerfile_lines, ui_config or the other build keys." }
    : field(entry, "loadError");
  return {
    id,
    label: typeof label === "string" ? boundedLine(label, [], 120) : id,
    framework: typeof framework === "string" && framework.trim() !== "" ? boundedLine(framework, [], 120) : null,
    ...(typeof description === "string" ? { description } : {}),
    ...(inputSchema === undefined ? {} : { inputSchema: inputSchema as JsonObject }),
    ...(contextSchema === undefined ? {} : { contextSchema: contextSchema as JsonObject }),
    ...(Object.hasOwn(entry, "schemas") ? { schemas: bridgeSchemas(schemas)! } : {}),
    ...(graph === undefined ? {} : { graph: graph as JsonObject }),
    state: state as BridgeStateTier,
    streams: (streams as string[]).filter((item): item is BridgeStreamKind => item === "message" || item === "update" || item === "custom"),
    interrupts,
    requiredEnv: [...(requiredEnv as string[])],
    ...(optionalEnv === undefined ? {} : { optionalEnv: [...optionalEnv as string[]] }),
    ...(threadCopy === undefined ? {} : { threadCopy: "idle-full-history-v1" as const }),
    ...(threadFork === undefined ? {} : { threadFork: "idle-root-checkpoint-v1" as const }),
    ...(checkpointReplay === undefined ? {} : { checkpointReplay: "idle-root-sdk-v1" as const }),
    ...(subgraphReplay === undefined || checkpointReplay === undefined ? {} : { subgraphReplay: "declared-subgraph-v1" as const }),
    ...(stateEditContinue === undefined ? {} : { stateEditContinue: "idle-root-sdk-v1" as const }),
    ...(stateEdit === undefined ? {} : { stateEdit: "native-update-only-v1" as const }),
    ...(nativeStreamModes === "debug-v1" ? { nativeStreamModes: "debug-v1" as const } : {}),
    ...(pauseMarker === undefined ? {} : { pauseMarker: "marked-pause-v1" as const }),
    ...(pendingInterrupts === undefined ? {} : { pendingInterrupts: "head-v1" as const }),
    ...(commandInput === undefined ? {} : { commandInput }),
    ...(build === undefined || buildTooLarge ? {} : { build: build as JsonObject }),
    ...(taskStatus === undefined ? {} : { taskStatus: "task-status-v1" as const }),
    ...(loadError === undefined || loadError === null ? {} : { loadError: parseLoadError(loadError, `${where} (${id})`) })
  };
}

function parseLoadError(value: unknown, where: string): BridgeLoadError {
  const error = record(value);
  const message = error === undefined ? undefined : field(error, "message");
  if (error === undefined || typeof message !== "string" || message.trim() === "") throw new BridgeProtocolError(`${where} has a loadError without a message`);
  const code = field(error, "code");
  const hint = field(error, "hint");
  return {
    code: typeof code === "string" && code.trim() !== "" ? boundedLine(code, [], 40) : "module_failed",
    message: boundedLine(message),
    hint: typeof hint === "string" && hint.trim() !== "" ? boundedLine(hint) : null
  };
}

const TASK_STATUSES: readonly string[] = ["succeeded", "failed", "waiting", "cancelled"];
const printable = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max
  && !/[\p{C}\p{Z}]/u.test(value.replaceAll(" ", ""));

/** A `task` frame, or undefined for any violation: live status is best effort and must never fail a run. */
function parseTaskFrame(body: Readonly<Record<string, unknown>> | undefined): BridgeTaskFrame | undefined {
  if (body === undefined) return undefined;
  const ns = field(body, "ns"), phase = field(body, "phase"), id = field(body, "id"), name = field(body, "name"), step = field(body, "step");
  if (!Array.isArray(ns) || ns.length > BRIDGE_TASK_NAMESPACE_DEPTH
    || !Array.from(ns).every((part: unknown) => typeof part === "string" && part.length > 0 && !part.includes("|"))
    || !isCheckpointNamespace(ns.join("|"))) return undefined;
  if (!printable(id, 128) || !printable(name, 128) || name.includes(":") || name.includes("|")) return undefined;
  if (typeof step !== "number" || !Number.isInteger(step) || step < 0) return undefined;
  if (phase === "start") {
    const index = Object.hasOwn(body, "index") ? field(body, "index") : 0;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
    return { kind: "task", phase, ns: [...ns] as string[], id, name, step, index };
  }
  if (phase !== "result") return undefined;
  const status = field(body, "status"), wrote = field(body, "wrote"), cached = field(body, "cached"), error = field(body, "error");
  if (typeof status !== "string" || !TASK_STATUSES.includes(status) || typeof wrote !== "boolean") return undefined;
  if (cached !== undefined && cached !== true) return undefined;
  if (error !== undefined && (typeof error !== "string" || error.length > 240 || status !== "failed")) return undefined;
  return { kind: "task", phase, ns: [...ns] as string[], id, name, step, status: status as "succeeded" | "failed" | "waiting" | "cancelled",
    wrote, ...(cached === true ? { cached: true as const } : {}), ...(error === undefined ? {} : { error }) };
}

/**
 * One frame of a run's event stream: `kind` is the SSE event name, `data` its parsed JSON. Undefined for a kind this
 * omega does not know (ignored); a known kind with the wrong fields throws BridgeProtocolError.
 */
/** A kept stateless run's terminal frame names its thread; the id is a plain bounded token. */
export const BRIDGE_THREAD_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
/** The same rule as BRIDGE_THREAD_ID_PATTERN by character code, so no RegExp method that can be replaced decides an identifier. */
export function isBridgeThreadId(value: string): boolean {
  if (value.length < 1 || value.length > 200) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const plain = (code >= 48 && code <= 58) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 46 || code === 95 || code === 45;
    if (!plain) return false;
  }
  return true;
}

export function parseFrame(kind: string, data: unknown): BridgeFrame | undefined {
  const frame = parseFrameBody(kind, data);
  if (frame === undefined || (frame.kind !== "final" && frame.kind !== "interrupt" && frame.kind !== "error")) return frame;
  const body = record(data);
  const threadId = body === undefined || !Object.hasOwn(body, "threadId") ? undefined : field(body, "threadId");
  const kept = body === undefined || !Object.hasOwn(body, "kept") ? undefined : field(body, "kept");
  if (kept !== undefined && (kept !== "paused" || frame.kind !== "interrupt")) throw new BridgeProtocolError(`a ${kind} frame has a kept marker other than "paused"`);
  if (threadId === undefined) return frame;
  if (typeof threadId !== "string" || !isBridgeThreadId(threadId)) throw new BridgeProtocolError(`a ${kind} frame has a thread id that is not a plain token`);
  return { ...frame, threadId, ...(kept === undefined ? {} : { kept: "paused" as const }) };
}

const BREAKPOINT_NODES_MAX = 256;
const BREAKPOINT_NODE_MAX = 120;

/**
 * `ns` and `nodes` of a marked breakpoint frame. They are display fields: a wrong type (not an array, or an entry that is not
 * a string) is a protocol error, but a well-typed value that fails a bound or the naming rules (UTF-16 code units, as
 * `String.length` counts them) drops BOTH fields, so the pause stays and falls back to `value.node`.
 */
function breakpointPathFields(body: Readonly<Record<string, unknown>>, node: string, fail: (what: string) => never):
  { readonly ns?: readonly string[]; readonly nodes?: readonly string[] } {
  const hasNs = Object.hasOwn(body, "ns"), hasNodes = Object.hasOwn(body, "nodes");
  if (!hasNs && !hasNodes) return {};
  const parts: unknown[] | undefined = hasNs ? (Array.isArray(field(body, "ns")) ? Array.from(field(body, "ns") as unknown[]) : undefined) : [];
  if (parts === undefined || !parts.every((part) => typeof part === "string")) return fail("is a breakpoint with an invalid ns");
  const names: unknown[] | undefined = hasNodes ? (Array.isArray(field(body, "nodes")) ? Array.from(field(body, "nodes") as unknown[]) : undefined) : [];
  if (names === undefined || !names.every((name) => typeof name === "string")) return fail("is a breakpoint with invalid nodes");
  const segments = parts as string[], listed = names as string[];
  const nsFits = segments.every((part) => part.length > 0 && !part.includes("|")
      && !/[\p{C}\p{Z}]/u.test(part.replaceAll(" ", ""))
      && (!part.includes(":") || (part.indexOf(":") > 0 && part.indexOf(":") < part.length - 1)))
    && segments.join("|").length <= 2048;
  const nodesFit = !hasNodes || (listed.length >= 1 && listed.length <= BREAKPOINT_NODES_MAX
    && listed.every((name) => name !== "" && name.length <= BREAKPOINT_NODE_MAX)
    && new Set(listed).size === listed.length && listed.includes(node));
  if (!nsFits || !nodesFit) return {};
  return { ...(hasNs ? { ns: segments } : {}), ...(hasNodes ? { nodes: listed } : {}) };
}

function parseFrameBody(kind: string, data: unknown): BridgeFrame | undefined {
  const body = record(data);
  const fail = (what: string): never => { throw new BridgeProtocolError(`a ${kind} frame ${what}`); };
  switch (kind) {
    case "message": {
      const text = body === undefined ? undefined : field(body, "text");
      if (typeof text !== "string") return fail("has no text");
      if (body !== undefined && Object.hasOwn(body, "namespace")) {
        const namespace = field(body, "namespace");
        if (!Array.isArray(namespace) || !Array.from(namespace).every((part: unknown) =>
          typeof part === "string" && part.length > 0 && !part.includes("|"))
          || !isCheckpointNamespace(namespace.join("|"))) return fail("has an invalid namespace");
        return { kind: "message", text, namespace: [...namespace] };
      }
      return { kind: "message", text };
    }
    case "update": {
      if (body === undefined) return fail("is not an object");
      const node = field(body, "node");
      if (node !== undefined && (typeof node !== "string" || !isEntryName(node))) return fail("names a node that is not a plain name");
      return { kind: "update", node: typeof node === "string" ? node : "agent", data: jsonOf(field(body, "data")) };
    }
    case "custom": {
      const name = body === undefined ? undefined : field(body, "name");
      if (typeof name !== "string" || name.trim() === "") return fail("has no name");
      return { kind: "custom", name: boundedLine(name, [], 120), data: jsonOf(body === undefined ? undefined : field(body, "data")) };
    }
    case "native": {
      if (body === undefined || Object.keys(body).some((key) => !["mode", "ns", "data", "text"].includes(key)) || !Object.hasOwn(body, "data")) {
        return fail("is not exactly a mode, a namespace and data");
      }
      const mode = field(body, "mode");
      const ns = field(body, "ns");
      if (mode !== "values" && mode !== "updates" && mode !== "messages" && mode !== "custom" && mode !== "debug") return fail("has an unknown mode");
      if (!Array.isArray(ns) || !Array.from(ns).every((part: unknown) => typeof part === "string" && part.length > 0 && !part.includes("|"))
        || !isCheckpointNamespace(ns.join("|"))) return fail("has an invalid namespace");
      const data = jsonOf(field(body, "data"));
      if (mode === "debug") {
        const part = isPlainObject(data) ? data : undefined;
        if (Object.hasOwn(body, "text")) return fail("has text outside messages");
        if (part === undefined || Object.keys(part).length !== 4 || !["type", "step", "timestamp", "payload"].every((key) => Object.hasOwn(part, key))
          || (part.type !== "checkpoint" && part.type !== "task" && part.type !== "task_result") || !isPlainObject(part.payload)) {
          return fail("is not a debug checkpoint, task or task result");
        }
        return { kind: "native", mode, ns: [...ns] as string[], data: part as unknown as BridgeDebugPart };
      }
      if (mode !== "messages") {
        if (Object.hasOwn(body, "text")) return fail("has text outside messages");
        return { kind: "native", mode, ns: [...ns] as string[], data };
      }
      const text = field(body, "text");
      if (typeof text !== "string" || !Array.isArray(data) || data.length !== 2 || !isPlainObject(data[0]) || !isPlainObject(data[1])) {
        return fail("is not a message chunk, its metadata and its text");
      }
      return { kind: "native", mode, ns: [...ns] as string[], text, data: [data[0], data[1]] };
    }
    case "task": return parseTaskFrame(body);
    case "cancelled":
      if (body === undefined) return fail("is not an object");
      return { kind: "cancelled" };
    case "interrupt": {
      if (body === undefined) return fail("is not an object");
      const value = jsonOf(field(body, "value"));
      // Unmarked (an older process): today's frame, its value as sent.
      if (!Object.hasOwn(body, "pause")) return { kind: "interrupt", value };
      const pause = field(body, "pause");
      if (pause === "breakpoint") {
        if (Object.hasOwn(body, "responseSchemas")) return fail("is a breakpoint that carries responseSchemas");
        const point = record(value);
        const when = point === undefined ? undefined : field(point, "breakpoint");
        const node = point === undefined ? undefined : field(point, "node");
        if (point === undefined || Object.keys(point).sort().join() !== "breakpoint,node" || (when !== "before" && when !== "after")
          || typeof node !== "string" || node === "") return fail("is a breakpoint that is not exactly {breakpoint, node}");
        return { kind: "interrupt", value, pause: { kind: "breakpoint", breakpoint: when, node, ...breakpointPathFields(body, node, fail) } };
      }
      if (pause !== "interrupt" && pause !== "interrupts") return fail("has an unknown pause marker");
      if (Object.hasOwn(body, "ns") || Object.hasOwn(body, "nodes")) return fail(`is marked ${pause} but carries ns or nodes`);
      const listed: unknown[] = Array.isArray(value) ? Array.from(value as unknown[]) : [];
      const interrupts = listed.map((item): BridgeInterruptEntry | undefined => {
        const entry = record(item);
        const id = entry === undefined ? undefined : field(entry, "id");
        return entry === undefined || Object.keys(entry).sort().join() !== "id,value" || typeof id !== "string" || id === ""
          ? undefined : { id, value: jsonOf(field(entry, "value")) };
      });
      if (!Array.isArray(value) || interrupts.some((entry) => entry === undefined)
        || (pause === "interrupt" ? interrupts.length !== 1 : interrupts.length < 2)
        || new Set(interrupts.map((entry) => entry!.id)).size !== interrupts.length) {
        return fail(`is marked ${pause} but does not list ${pause === "interrupt" ? "exactly one" : "two or more"} distinct {id, value} entries`);
      }
      let entries = interrupts as BridgeInterruptEntry[];
      if (Object.hasOwn(body, "responseSchemas")) {
        // {interrupt id: JSON Schema object}, only ids listed in this frame; anything else fails closed.
        const schemas = record(field(body, "responseSchemas"));
        const listedIds = new Set(entries.map((entry) => entry.id));
        if (schemas === undefined || !Object.entries(schemas).every(([id, schema]) => listedIds.has(id) && isPlainObject(schema))) {
          return fail("has responseSchemas that are not JSON Schema objects keyed by the listed interrupt ids");
        }
        entries = entries.map((entry) => (Object.hasOwn(schemas, entry.id) ? { ...entry, responseSchema: schemas[entry.id] as JsonObject } : entry));
      }
      // The waiting value keeps today's shape: one interrupt's own value, or the list of several.
      return { kind: "interrupt", value: pause === "interrupt" ? entries[0]!.value : value, pause: { kind: pause, interrupts: entries } };
    }
    case "final": {
      if (body === undefined) return fail("is not an object");
      const save = Object.hasOwn(body, "save") ? { save: jsonOf(field(body, "save")) } : {};
      return { kind: "final", output: jsonOf(field(body, "output")), ...save };
    }
    case "checkpoint": {
      if (body === undefined || Object.keys(body).sort().join() !== "checkpointId,next") return fail("is not exactly a checkpoint id and next nodes");
      const id = field(body, "checkpointId");
      const next = field(body, "next");
      if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(id)) return fail("has no SDK checkpoint id");
      // Native node names verbatim: bounded printable text, no count cap (the stream's line limit bounds the frame).
      if (!Array.isArray(next) || !next.every((node) => typeof node === "string" && /^[^\p{Cc}]{1,200}$/u.test(node))) {
        return fail("names next nodes that are not bounded printable text");
      }
      return { kind: "checkpoint", checkpointId: id, next: [...next] as string[] };
    }
    case "error": {
      const message = body === undefined ? undefined : field(body, "message");
      if (typeof message !== "string" || message.trim() === "") return fail("has no message");
      const code = body === undefined ? undefined : field(body, "code");
      return { kind: "error", message: boundedLine(message), code: typeof code === "string" && code.trim() !== "" ? boundedLine(code, [], 40) : null };
    }
    default:
      return undefined;
  }
}

/**
 * The first non-empty line of `text`, as ONE line of at most `max` characters: control characters become spaces, runs
 * of spaces become one, and each of `hidden` (values the process was given) becomes `[hidden]`.
 */
export function boundedLine(text: string, hidden: readonly string[] = [], max: number = BRIDGE_LINE_MAX): string {
  const lines = text.split("\n");
  const first = lines.find((line: string): boolean => line.trim() !== "") ?? "";
  return shortened(first, hidden, max);
}

/** The last non-empty line of `text` (a process's output), bounded as boundedLine bounds a line. */
export function lastBoundedLine(text: string, hidden: readonly string[] = [], max: number = BRIDGE_LINE_MAX): string {
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.trim() !== "") return shortened(line, hidden, max);
  }
  return "";
}

function shortened(line: string, hidden: readonly string[], max: number): string {
  let kept = line;
  for (const value of hidden) {
    if (value.length >= 4) kept = kept.split(value).join("[hidden]");
  }
  let out = "";
  let space = false;
  for (const char of kept) {
    const code = char.codePointAt(0) ?? 0;
    const blank = code < 0x20 || code === 0x7f || char === " ";
    if (blank) { space = out !== ""; continue; }
    if (space) out += " ";
    space = false;
    out += char;
  }
  return out.length <= max ? out : `${out.slice(0, Math.max(0, max - 1))}…`;
}

/** An entry id: 1 to 64 letters, digits, `_`, `.` or `-`, starting with a letter or digit (STUDIO_ENTRY_ID_PATTERN's form). */
export function isEntryName(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const alnum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (index === 0 ? !alnum : !(alnum || code === 95 || code === 46 || code === 45)) return false;
  }
  return true;
}

/** A variable name: a letter or `_`, then letters, digits or `_`, at most 128. */
export function isVariableName(value: string): boolean {
  if (value.length === 0 || value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (!(letter || (index > 0 && code >= 48 && code <= 57))) return false;
  }
  return true;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
}

/** An own field only: a value the process sent never reads through Object.prototype. */
function field(value: Readonly<Record<string, unknown>>, name: string): unknown {
  return Object.hasOwn(value, name) ? value[name] : undefined;
}

function jsonOf(value: unknown): JsonValue {
  return value === undefined ? null : value as JsonValue;
}

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
