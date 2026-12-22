// The LangGraph-wire translation tables (gwcv2 S1): pure and table-driven. A LangGraph request becomes a Studio operation
// (its operationId, method, path and body) and a Studio answer becomes LangGraph's shape. No run semantics and no storage:
// a field Studio does not hold is omitted, never invented. Fidelity limits (README of this folder): `values` is Omega's
// checkpoint state (node outputs), not LangGraph channel values; there is no `timeout` run status in Studio.

import { addChunk, completeOf, newChunkState, partialOf, type ChunkState } from "./ai-chunk.js";
import { isStudioBridgeRecursionLimit, STUDIO_GRAPH_NAMESPACE_SEPARATOR, STUDIO_THREAD_EXTRACT_LIMIT, STUDIO_THREAD_SEED_SUPERSTEPS_MAX, STUDIO_THREAD_SEED_UPDATES_MAX } from "@omega/studio-protocol";
import type { StudioEntry, StudioPreset, StudioRunState, StudioRunView, StudioThread, StudioCheckpointState, StudioEntrySchemas, StudioLangGraphThreadState } from "@omega/studio-protocol";

/**
 * A LangGraph request this mount refuses before forwarding; answered with `{detail: reason}`.
 * Thread join errors quote a bounded sample of the requested stream modes.
 */
export class LangGraphRequestError extends Error {
  constructor(readonly reason: string = "Invalid LangGraph request", readonly status: 400 | 404 | 422 = 422) { super("Invalid LangGraph request"); }
}

/**
 * The fixed LangGraph-style `detail` for a Studio error code. Every text is authored here: the mount never forwards a
 * Studio `message`, a header or a body value. A text with `{id}` takes an id from the request path (see `langgraphSubjectId`).
 */
export const LANGGRAPH_ERROR_DETAILS: Readonly<Record<string, string>> = Object.freeze({
  thread_busy: "Thread is busy with a run. Wait for it to finish or choose a different multitask strategy.",
  thread_exists: "Thread already exists.",
  run_not_cancellable: "Run is not cancellable.",
  agent_messages_before_answer: "Cannot edit agent messages at a checkpoint before the agent answered. Call updateState with the message id and type from getState, without asNode or checkpoint.",
  idempotency_conflict: "Idempotency key was already used with a different request.",
  idempotency_in_flight: "A request with this idempotency key is still in progress.",
  idempotency_in_progress: "A request with this idempotency key is still in progress.",
  idempotency_key_reused: "Idempotency key was already used with a different request.",
  // One text for every Studio webhook refusal (a run start's seven sentences and a cron create's): true whichever one applies.
  webhook_unavailable: "This deployment cannot deliver the webhook this request names; send it again with \"webhook\": null."
});
const SUBJECT_NAMES = Object.freeze({ thread: "Thread", run: "Run", assistant: "Assistant" });
/** An id from the request path is echoed only when it is at most 256 characters with no control or format characters (bidi, zero-width). */
export function langgraphSubjectId(id: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  return id === undefined || id === "" || id.length > 256 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u.test(id) ? undefined : id;
}
/** What the mount knows about one refusal: the Studio error code (kept only when it is a table key), the path subject, or a request reason. */
export interface LangGraphErrorHint {
  readonly code?: string | undefined;
  readonly kind?: "thread" | "run" | "assistant" | undefined;
  readonly id?: string | undefined;
  readonly reason?: string | undefined;
}
/** The `detail` for a status and hint; no hint, an unknown code or an unusable id falls back to the status text. */
export function langgraphErrorDetail(status: number, statusText: string, hint: LangGraphErrorHint = {}): string {
  if ((status === 400 || status === 422) && hint.reason !== undefined) return hint.reason;
  // A hidden authorization and a real miss both end here with the same path subject, so they read alike.
  if (status === 404 && hint.kind !== undefined) {
    const id = langgraphSubjectId(hint.id);
    return id === undefined ? `${SUBJECT_NAMES[hint.kind]} not found` : `${SUBJECT_NAMES[hint.kind]} ${id} not found`;
  }
  if (hint.code !== undefined && Object.hasOwn(LANGGRAPH_ERROR_DETAILS, hint.code) && (status === 409 || status === 422)) return LANGGRAPH_ERROR_DETAILS[hint.code]!;
  return statusText;
}

/** The fixed `detail` of a state update naming a node the graph does not declare. LangGraph names the node; this mount never echoes a request value. */
export const LANGGRAPH_UNKNOWN_NODE_DETAIL = "Node does not exist";
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * The 400 a Studio 422 becomes on POST `/threads/{thread_id}/state` when its `error.details.refusal` is exactly
 * `"unknown_state_node"` (LangGraph answers 400 for an unknown `as_node`). Any other status, route, method or refusal is
 * undefined: the status stays Studio's. Only own properties are read, and no message text is matched.
 */
export function langgraphStateUpdateRefusal(method: string, pattern: string, status: number, value: unknown): { readonly status: 400; readonly reason: string } | undefined {
  if (method !== "POST" || pattern !== "/threads/{thread_id}/state" || status !== 422 || !isRecord(value)) return undefined;
  const error = Object.hasOwn(value, "error") ? value.error : undefined;
  const details = isRecord(error) && Object.hasOwn(error, "details") ? error.details : undefined;
  const refusal = isRecord(details) && Object.hasOwn(details, "refusal") ? details.refusal : undefined;
  return refusal === "unknown_state_node" ? { status: 400, reason: LANGGRAPH_UNKNOWN_NODE_DETAIL } : undefined;
}

/** One allowlisted LangGraph operation and the existing Studio operation that authorizes and serves it. */
export interface LangGraphRoute {
  readonly method: string;
  /** The LangGraph path, `{name}` for one id segment. */
  readonly pattern: string;
  readonly operationId: string;
  readonly studioMethod: string;
  /** The Studio path; its `{thread_id}`/`{run_id}`/`{assistant_id}`/`{cron_id}` come from the LangGraph path only. */
  readonly studioPath: string;
  /**
   * Set for a route the front serves itself (crons, the keyed store) rather than Studio: the mount hands the translated
   * request to that front mount, which authorizes it exactly as it would the Studio route.
   */
  readonly delegate?: "crons" | "store";
}

const route = (method: string, pattern: string, operationId: string, studioMethod: string, studioPath: string, delegate?: "crons" | "store"): LangGraphRoute =>
  ({ method, pattern, operationId, studioMethod, studioPath, ...(delegate === undefined ? {} : { delegate }) });
const CRONS = "/studio/v1/crons";
const STORE = "/studio/v1/store";
const RUN = "/studio/v1/runs/{run_id}";

/** The exact S1 allowlist; anything else under these prefixes is a LangGraph 404. */
export const LANGGRAPH_ROUTES: readonly LangGraphRoute[] = [
  route("GET", "/ok", "getInfo", "GET", "/studio/v1/info"),
  route("GET", "/info", "getInfo", "GET", "/studio/v1/info"),
  route("POST", "/assistants/search", "listEntries", "GET", "/studio/v1/entries"),
  route("GET", "/assistants/{assistant_id}", "getPreset", "GET", "/studio/v1/presets/{assistant_id}"),
  route("GET", "/assistants/{assistant_id}/graph", "getEntryGraph", "GET", "/studio/v1/entries/{assistant_id}/graph"),
  route("GET", "/assistants/{assistant_id}/schemas", "getEntrySchemas", "GET", "/studio/v1/entries/{assistant_id}/schemas"),
  route("GET", "/assistants/{assistant_id}/subgraphs", "getEntrySubgraphs", "GET", "/studio/v1/entries/{assistant_id}/subgraphs"),
  route("GET", "/assistants/{assistant_id}/subgraphs/{namespace}", "getEntrySubgraph", "GET", "/studio/v1/entries/{assistant_id}/subgraphs/{namespace}"),
  route("POST", "/assistants/count", "listEntries", "GET", "/studio/v1/entries"),
  route("POST", "/assistants/{assistant_id}/versions", "getPreset", "GET", "/studio/v1/presets/{assistant_id}"),
  route("POST", "/assistants/{assistant_id}/latest", "activatePresetVersion", "POST", "/studio/v1/presets/{assistant_id}/activate"),
  route("POST", "/assistants", "createPreset", "POST", "/studio/v1/entries/{graph_id}/presets"),
  route("PATCH", "/assistants/{assistant_id}", "updatePreset", "PATCH", "/studio/v1/presets/{assistant_id}"),
  route("DELETE", "/assistants/{assistant_id}", "deletePreset", "DELETE", "/studio/v1/presets/{assistant_id}"),
  route("POST", "/threads", "createThread", "POST", "/studio/v1/threads"),
  route("POST", "/threads/search", "listThreads", "GET", "/studio/v1/threads"),
  route("POST", "/threads/count", "countThreads", "POST", "/studio/v1/threads/count"),
  route("POST", "/threads/prune", "pruneThreads", "POST", "/studio/v1/threads/prune"),
  route("GET", "/threads/{thread_id}", "getThread", "GET", "/studio/v1/threads/{thread_id}"),
  route("PATCH", "/threads/{thread_id}", "updateThread", "PATCH", "/studio/v1/threads/{thread_id}"),
  route("DELETE", "/threads/{thread_id}", "deleteThread", "DELETE", "/studio/v1/threads/{thread_id}"),
  route("GET", "/threads/{thread_id}/state", "getThreadState", "GET", "/studio/v1/threads/{thread_id}/state"),
  route("POST", "/threads/{thread_id}/state", "updateThreadState", "POST", "/studio/v1/threads/{thread_id}/state"),
  route("GET", "/threads/{thread_id}/state/{checkpoint_id}", "getThreadState", "GET", "/studio/v1/threads/{thread_id}/state"),
  route("POST", "/threads/{thread_id}/state/checkpoint", "getThreadState", "GET", "/studio/v1/threads/{thread_id}/state"),
  route("POST", "/threads/{thread_id}/copy", "copyThread", "POST", "/studio/v1/threads/{thread_id}/copy"),
  route("POST", "/threads/{thread_id}/history", "queryThreadHistory", "POST", "/studio/v1/threads/{thread_id}/history"),
  route("POST", "/threads/{thread_id}/runs", "createThreadRun", "POST", "/studio/v1/threads/{thread_id}/runs"),
  route("POST", "/runs", "createRun", "POST", "/studio/v1/runs"),
  route("POST", "/runs/wait", "createRun", "POST", "/studio/v1/runs"),
  route("POST", "/runs/stream", "createRunStream", "POST", "/studio/v1/runs/stream"),
  route("POST", "/runs/batch", "createRunBatch", "POST", "/studio/v1/runs/batch"),
  route("POST", "/threads/{thread_id}/runs/wait", "createThreadRun", "POST", "/studio/v1/threads/{thread_id}/runs"),
  route("POST", "/threads/{thread_id}/runs/stream", "createThreadRunStream", "POST", "/studio/v1/threads/{thread_id}/runs/stream"),
  route("GET", "/threads/{thread_id}/runs", "listThreadRuns", "GET", "/studio/v1/threads/{thread_id}/runs"),
  route("GET", "/threads/{thread_id}/runs/{run_id}", "getRun", "GET", RUN),
  route("DELETE", "/threads/{thread_id}/runs/{run_id}", "deleteRun", "DELETE", RUN),
  route("POST", "/threads/{thread_id}/runs/{run_id}/cancel", "cancelRun", "POST", `${RUN}/cancel`),
  route("POST", "/runs/cancel", "cancelRuns", "POST", "/studio/v1/runs/cancel"),
  route("GET", "/threads/{thread_id}/runs/{run_id}/join", "joinRun", "GET", `${RUN}/join`),
  route("GET", "/threads/{thread_id}/runs/{run_id}/stream", "streamRun", "GET", `${RUN}/stream`),
  route("GET", "/threads/{thread_id}/stream", "streamThread", "GET", "/studio/v1/threads/{thread_id}/stream"),
  // The v3 thread-stream protocol over SSE (thread-stream.ts): a command is decided as the thread run it starts or resumes, an
  // event stream as the thread stream it reads.
  route("POST", "/threads/{thread_id}/commands", "createThreadRun", "POST", "/studio/v1/threads/{thread_id}/runs"),
  route("POST", "/threads/{thread_id}/stream/events", "streamThread", "GET", "/studio/v1/threads/{thread_id}/stream"),
  // Crons and the store, served by the front's own mounts (see `delegate`).
  route("POST", "/runs/crons", "createCron", "POST", CRONS, "crons"),
  route("POST", "/threads/{thread_id}/runs/crons", "createThreadCron", "POST", "/studio/v1/threads/{thread_id}/crons", "crons"),
  route("POST", "/runs/crons/search", "listCrons", "POST", `${CRONS}/search`, "crons"),
  route("POST", "/runs/crons/count", "listCrons", "POST", `${CRONS}/count`, "crons"),
  route("PATCH", "/runs/crons/{cron_id}", "updateCron", "PATCH", `${CRONS}/{cron_id}`, "crons"),
  route("DELETE", "/runs/crons/{cron_id}", "deleteCron", "DELETE", `${CRONS}/{cron_id}`, "crons"),
  route("PUT", "/store/items", "putStoreItem", "PUT", `${STORE}/items`, "store"),
  route("GET", "/store/items", "getStoreItem", "GET", `${STORE}/items`, "store"),
  route("DELETE", "/store/items", "deleteStoreItem", "DELETE", `${STORE}/items`, "store"),
  route("POST", "/store/items/search", "searchStoreItems", "POST", `${STORE}/items/search`, "store"),
  route("POST", "/store/namespaces", "listStoreNamespaces", "POST", `${STORE}/namespaces`, "store")
];

/** Whether a path is in the LangGraph namespace this mount owns (its exact routes, `/openapi.json`, or an unknown path under their prefixes). */
export function isLangGraphPath(pathname: string): boolean {
  return pathname === "/ok" || pathname === "/info" || pathname === "/openapi.json" || /^\/(threads|assistants|runs|store)(\/|$)/.test(pathname);
}

/** The allowlisted route a request names, with its path ids (decoded) and the Studio path they fill. */
export function matchLangGraphRoute(method: string, pathname: string):
  { readonly route: LangGraphRoute; readonly params: Readonly<Record<string, string>>; readonly studioPath: string } | undefined {
  const parts = pathname.split("/");
  for (const candidate of LANGGRAPH_ROUTES) {
    const template = candidate.pattern.split("/");
    if (candidate.method !== method || template.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let index = 0; ok && index < template.length; index++) {
      const name = /^\{(.+)\}$/.exec(template[index]!)?.[1];
      if (name === undefined) { ok = template[index] === parts[index]; continue; }
      try { params[name] = decodeURIComponent(parts[index]!); } catch { ok = false; }
      ok &&= params[name] !== "" && !(name === "thread_id" && ["search"].includes(params[name]!));
    }
    if (!ok) continue;
    const studioPath = candidate.studioPath.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(params[name] ?? name));
    return { route: candidate, params, studioPath };
  }
  return undefined;
}

type Json = Record<string, unknown>;
const own = (value: Json, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
/** Absent, null, false or empty: a field slice 1 does not carry is accepted only in this form. */
/** True for an absent or all-empty value; walks with an explicit stack so a deep caller value cannot overflow the call stack. */
function empty(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined || item === null || item === false || (Array.isArray(item) && item.length === 0)) continue;
    if (isObject(item)) { pending.push(...Object.values(item)); continue; }
    return false;
  }
  return true;
}
function body(value: unknown, known: readonly string[]): Json {
  if (!isObject(value) || Object.keys(value).some(key => !known.includes(key))) throw new LangGraphRequestError("Request body must be a JSON object with supported fields only");
  return value;
}
// `key` goes into the reason shown to the caller: pass a source literal, never a request-body key.
function copy(out: Json, from: Json, key: string, to: string, check: (value: unknown) => boolean, map = (value: unknown) => value): void {
  const value = own(from, key);
  if (value === undefined || value === null) return;
  if (!check(value)) throw new LangGraphRequestError(`${key} has an unsupported value`);
  out[to] = map(value);
}
const string = (value: unknown) => typeof value === "string" && value !== "";
const oneOf = (...values: string[]) => (value: unknown) => typeof value === "string" && values.includes(value);
const strings = (value: unknown) => Array.isArray(value) && value.every(string);

/** LangGraph stream modes and the Studio mode each reads. `messages-tuple` reads Studio's own `messages-tuple` mode (the pair). */
const STREAM_MODES: Readonly<Record<string, string>> = {
  values: "values", updates: "updates", messages: "messages", "messages-tuple": "messages-tuple", custom: "custom", debug: "debug",
  events: "events", tasks: "tasks", checkpoints: "checkpoints"
};

/** The Studio `streamMode`/`subgraphs` query for LangGraph's `stream_mode` (default values) and `stream_subgraphs` (default false). */
export function langgraphStreamQuery(modes: unknown, subgraphs: unknown): string {
  const list = modes === undefined || modes === null ? ["values"] : typeof modes === "string" ? [modes] : modes;
  if (!Array.isArray(list) || list.some(mode => typeof mode !== "string" || !Object.hasOwn(STREAM_MODES, mode))) throw new LangGraphRequestError("stream_mode must be a list of known modes");
  const studio = [...new Set((list.length === 0 ? ["values"] : list).map(mode => STREAM_MODES[mode as string]!))];
  if (subgraphs !== undefined && subgraphs !== null && typeof subgraphs !== "boolean") throw new LangGraphRequestError("stream_subgraphs must be a boolean");
  return new URLSearchParams({ streamMode: studio.join(","), subgraphs: String(subgraphs === true) }).toString();
}

const RUN_KEYS = ["assistant_id", "input", "metadata", "multitask_strategy", "if_not_exists", "interrupt_before", "interrupt_after", "webhook",
  "on_disconnect", "after_seconds", "durability", "stream_mode", "stream_subgraphs", "stream_resumable", "config", "context", "command",
  "checkpoint", "checkpoint_id", "checkpoint_during", "feedback_keys", "langsmith_tracer", "kwargs"];
/** Not carried by this server; accepted only empty. `checkpoint` and `checkpoint_id` are carried (see checkpointIdOf). */
const LATER = ["checkpoint_during", "feedback_keys", "langsmith_tracer", "kwargs"];
/**
 * A run's `checkpoint_id` or `checkpoint` ({checkpoint_id, checkpoint_ns?, thread_id?, checkpoint_map?}) as Studio's `checkpointId`.
 * Refused: a non-empty `checkpoint_ns` or `checkpoint_map`, a `checkpoint.thread_id` other than the path's, two different ids,
 * an unknown key, and an id that is not a 1 to 200 code point string. The id is never authorized on its own: Studio resolves it
 * only in the PATH thread's runs.
 */
function checkpointIdOf(request: Json, threadId: string | undefined): string | undefined {
  const flat = own(request, "checkpoint_id"), nested = own(request, "checkpoint");
  let inner: unknown;
  if (nested !== undefined && nested !== null) {
    if (!isObject(nested) || Object.keys(nested).some(key => !["checkpoint_id", "checkpoint_ns", "thread_id", "checkpoint_map"].includes(key))) throw new LangGraphRequestError();
    const ns = own(nested, "checkpoint_ns");
    if ((ns !== undefined && ns !== null && ns !== "") || !empty(own(nested, "checkpoint_map"))) throw new LangGraphRequestError();
    const owner = own(nested, "thread_id");
    if (owner !== undefined && owner !== null && owner !== threadId) throw new LangGraphRequestError();
    inner = own(nested, "checkpoint_id");
  }
  const ids = [flat, inner].filter(id => id !== undefined && id !== null);
  if (ids.some(id => typeof id !== "string" || id === "" || [...id].length > 200) || (ids.length === 2 && ids[0] !== ids[1])) throw new LangGraphRequestError();
  return ids[0] as string | undefined;
}

/** The LangGraph `config` keys a client sends: only `configurable` and `recursion_limit` have Studio carriers; the rest are validated and dropped. */
const CONFIG_KEYS = ["configurable", "tags", "recursion_limit", "run_name", "metadata"];
/** A `configurable` entry the SDKs echo by default: dropped when it says nothing (`thread_id` only when it is the path's thread). */
const CONFIGURABLE_ECHO = ["thread_id", "checkpoint_id", "checkpoint_ns"];

/**
 * A run's LangGraph `context` and `config` as Studio's run metadata, and the `recursion_limit` for the mount to place.
 * `context` and `config.configurable` become Studio's `metadata.context` and `metadata.configurable`, which Studio hands a
 * Python LangGraph bridge entry as the graph's runtime context and configurable (the mount refuses any other entry).
 * `tags`, `run_name` and `config.metadata` are validated and dropped: carrying `config.metadata` would set Studio's own
 * metadata keys by a second path. The echo an unmodified RemoteGraph sends (`configurable.thread_id` equal to the path's
 * thread, empty `checkpoint_id` and `checkpoint_ns`) is dropped; a foreign thread id or a checkpoint is refused.
 * A setting the request's own metadata already names is refused rather than one silently replacing the other.
 */
function runConfig(request: Json, out: Json | undefined, threadId: string | undefined): { readonly settings: boolean; readonly recursionLimit?: number } {
  const config = own(request, "config"), context = own(request, "context");
  if (config !== undefined && config !== null && !isObject(config)) throw new LangGraphRequestError();
  let recursionLimit: number | undefined;
  let configurable: unknown;
  if (isObject(config)) {
    if (Object.keys(config).some(key => !CONFIG_KEYS.includes(key))) throw new LangGraphRequestError();
    const tags = own(config, "tags"), metadata = own(config, "metadata"), runName = own(config, "run_name"), limit = own(config, "recursion_limit");
    if ((tags !== undefined && tags !== null && !strings(tags)) || (metadata !== undefined && metadata !== null && !isObject(metadata))
      || (runName !== undefined && runName !== null && !string(runName))) throw new LangGraphRequestError();
    if (limit !== undefined && limit !== null) {
      if (!isStudioBridgeRecursionLimit(limit)) throw new LangGraphRequestError();
      recursionLimit = limit;
    }
    configurable = own(config, "configurable");
  }
  const settings: Json = {};
  if (context !== undefined && context !== null) {
    if (!isObject(context)) throw new LangGraphRequestError();
    if (Object.keys(context).length > 0) settings.context = context;
  }
  if (configurable !== undefined && configurable !== null) {
    if (!isObject(configurable)) throw new LangGraphRequestError();
    const rest: Json = {};
    for (const [key, value] of Object.entries(configurable)) {
      // Assigning `__proto__` on a plain object sets its prototype instead of adding a key, which would drop the entry without a word.
      if (key === "__proto__") throw new LangGraphRequestError();
      if (!CONFIGURABLE_ECHO.includes(key)) rest[key] = value;
      else if (key === "thread_id" ? value !== undefined && value !== null && (!string(value) || value !== threadId) : value !== null && value !== "" && value !== undefined) {
        throw new LangGraphRequestError();
      }
    }
    if (Object.keys(rest).length > 0) settings.configurable = rest;
  }
  if (Object.keys(settings).length > 0) {
    if (out === undefined) throw new LangGraphRequestError();
    const metadata = (out.metadata ?? {}) as Json;
    if (Object.keys(settings).some(key => Object.hasOwn(metadata, key))) throw new LangGraphRequestError();
    out.metadata = { ...metadata, ...settings };
  }
  return { settings: Object.keys(settings).length > 0, ...(recursionLimit === undefined ? {} : { recursionLimit }) };
}

/** A LangGraph `Command` as Studio's resumeRun `command` (studio-protocol StudioLangGraphCommand): what the thread's waiting run resumes with. */
export interface LangGraphCommand { readonly resume?: unknown; readonly update?: Json | readonly LangGraphUpdatePair[]; readonly goto?: LangGraphGoto | readonly LangGraphGoto[] }

/**
 * The Studio operations a run start with a command reads, authorizes and calls, each decided as its own operation with the
 * request's identity: the thread's waiting run, its resume, the state write an `update` is (as on resolveInterrupt), and the
 * join or stream that answers `/runs/wait` or `/runs/stream`.
 */
export const LANGGRAPH_COMMAND_OPERATIONS = [
  { operationId: "listThreadRuns", method: "GET", path: "/studio/v1/threads/{thread_id}/runs" },
  { operationId: "resumeRun", method: "POST", path: `${RUN}/resume` },
  { operationId: "updateThreadState", method: "POST", path: "/studio/v1/threads/{thread_id}/state" },
  { operationId: "joinRun", method: "GET", path: `${RUN}/join` },
  { operationId: "streamRun", method: "GET", path: `${RUN}/stream` }
] as const;

/** Fields a run start with a command may carry: the stream options (a resumed run streams detached, so on_disconnect is `continue`). */
const COMMAND_RUN_KEYS = ["assistant_id", "command", "config", "input", "stream_mode", "stream_subgraphs", "stream_resumable", "on_disconnect", "if_not_exists"];

/**
 * LangGraph's `command` (absent when empty). `goto` names nodes or Sends (`{node, input}`, or `{node, arg}` as langgraph's Send reads,
 * carried as Studio's `{node, input}`), and `update` is an object of channels or `[key, value]` pairs (at most 100), carried as written;
 * Studio and the entry judge them. `graph` (Command.PARENT) has no Studio carrier, so it is refused, not dropped.
 */
function fromLangGraphCommand(value: unknown): LangGraphCommand | undefined {
  if (value === undefined || value === null) return undefined;
  // `lg_name: "Command"` is the tag @langchain/langgraph's RemoteGraph adds to every command it sends; it carries nothing.
  if (!isObject(value) || Object.keys(value).some(key => !["resume", "update", "goto", "graph", "lg_name"].includes(key)) || !empty(own(value, "graph"))
    || (own(value, "lg_name") !== undefined && own(value, "lg_name") !== null && own(value, "lg_name") !== "Command")) {
    throw new LangGraphRequestError();
  }
  const out: { resume?: unknown; update?: Json | readonly LangGraphUpdatePair[]; goto?: LangGraphGoto | readonly LangGraphGoto[] } = {};
  const resume = own(value, "resume"), update = own(value, "update"), goto = own(value, "goto");
  if (resume !== undefined && resume !== null) out.resume = resume;
  if (update !== undefined && update !== null) {
    if (!isObject(update) && !isUpdatePairs(update)) throw new LangGraphRequestError();
    if (isObject(update) ? Object.keys(update).length > 0 : (update as readonly LangGraphUpdatePair[]).length > 0) out.update = update as Json | readonly LangGraphUpdatePair[];
  }
  // Python's RemoteGraph sends `goto: []` beside every resume or update: an empty list names no node, like an empty update.
  if (goto !== undefined && goto !== null && !(Array.isArray(goto) && goto.length === 0)) {
    const targets = langgraphGoto(goto); if (targets === undefined) throw new LangGraphRequestError();
    out.goto = targets;
  }
  // LangGraph itself reads `resume=None` as "no resume" (a Command that only says None resumes nothing), so a body whose only
  // content is a null resume is not a resume: refused, rather than answered by starting a new run on a waiting thread.
  if (Object.keys(out).length === 0 && resume === null) throw new LangGraphRequestError();
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * A LangGraph run body as a Studio thread-run body; `assistant_id` is resolved separately (it is authorized per id).
 * With a non-empty `command`, the run resumes the thread's waiting run instead (`command`; no input and no run options).
 * A `stateless` run (POST /runs*) also takes `on_completion`: `delete` (the default) is Studio's behaviour, a stateless run keeps
 * no thread; `keep` is Studio's `onCompletion: "keep"`, a run on a new thread created with it (decided as a thread create).
 * `settings` is set when the body carries a non-empty `context` or `config.configurable`: the mount then requires the
 * assistant's entry to be a Python LangGraph bridge entry.
 */
export function fromLangGraphRunBody(value: unknown, stream: boolean, threadId?: string, stateless = false):
  { readonly assistantId: string; readonly body: Json; readonly query?: string; readonly settings?: true; readonly recursionLimit?: number; readonly command?: LangGraphCommand } {
  const request = body(value, stateless ? [...RUN_KEYS, "on_completion"] : RUN_KEYS);
  const completion = stateless ? own(request, "on_completion") : undefined;
  if (completion !== undefined && completion !== null && completion !== "delete" && completion !== "keep") throw new LangGraphRequestError();
  const assistantId = own(request, "assistant_id");
  const command = fromLangGraphCommand(own(request, "command"));
  if (command !== undefined) {
    const input = own(request, "input"), onDisconnect = own(request, "on_disconnect"), ifNotExists = own(request, "if_not_exists");
    // RemoteGraph always sends `if_not_exists: "create"`; a resume needs the thread's waiting run, so a missing thread is a conflict either way.
    if (!string(assistantId) || (input !== undefined && input !== null) || ![undefined, null, "continue"].includes(onDisconnect as string)
      || (ifNotExists !== undefined && ifNotExists !== null && !oneOf("create", "reject")(ifNotExists))
      || Object.keys(request).some(key => !COMMAND_RUN_KEYS.includes(key) && !empty(own(request, key)))) throw new LangGraphRequestError();
    // The config an unmodified RemoteGraph sends beside a resume is validated; the waiting run keeps the settings it started with,
    // so its recursion_limit is dropped and a configurable or context that would change them is refused.
    if (runConfig(request, undefined, threadId).settings) throw new LangGraphRequestError();
    const query = stream ? langgraphStreamQuery(own(request, "stream_mode"), own(request, "stream_subgraphs")) : undefined;
    return { assistantId: assistantId as string, body: { input: null }, command, ...(query === undefined ? {} : { query }) };
  }
  if (!string(assistantId)) throw new LangGraphRequestError("assistant_id is required");
  if (LATER.some(key => !empty(own(request, key)))) throw new LangGraphRequestError("Request has an unsupported field");
  const out: Json = { input: own(request, "input") ?? null };
  copy(out, request, "metadata", "metadata", isObject);
  const config = runConfig(request, out, threadId);
  const checkpointId = checkpointIdOf(request, threadId);
  if (checkpointId !== undefined) out.checkpointId = checkpointId;
  copy(out, request, "multitask_strategy", "multitaskStrategy", oneOf("reject", "enqueue", "interrupt", "rollback"));
  // `if_not_exists` is about the path's thread: a stateless run has none (Studio refuses the field there), and RemoteGraph sends "create" on every run.
  if (stateless) { const ifNotExists = own(request, "if_not_exists"); if (ifNotExists !== undefined && ifNotExists !== null && !oneOf("create", "reject")(ifNotExists)) throw new LangGraphRequestError(); }
  else copy(out, request, "if_not_exists", "ifNotExists", oneOf("create", "reject"));
  const before = own(request, "interrupt_before"), after = own(request, "interrupt_after");
  if ((before !== undefined && before !== null && !strings(before)) || (after !== undefined && after !== null && !strings(after))) throw new LangGraphRequestError("interrupt_before and interrupt_after must be lists of node names");
  if (strings(before) || strings(after)) out.breakpoints = { ...(strings(before) ? { before } : {}), ...(strings(after) ? { after } : {}) };
  if (completion === "keep") out.onCompletion = "keep";
  copy(out, request, "webhook", "webhook", string);
  copy(out, request, "on_disconnect", "onDisconnect", oneOf("cancel", "continue"));
  copy(out, request, "after_seconds", "afterSeconds", value => Number.isInteger(value) && (value as number) >= 0);
  copy(out, request, "durability", "durability", oneOf("sync", "exit", "async"));
  const query = stream ? langgraphStreamQuery(own(request, "stream_mode"), own(request, "stream_subgraphs")) : undefined;
  return { assistantId: assistantId as string, ...(config.settings ? { settings: true as const } : {}), ...(config.recursionLimit === undefined ? {} : { recursionLimit: config.recursionLimit }), body: out, ...(query === undefined ? {} : { query }) };
}

/** POST /runs/batch: a JSON array of 1 to 100 stateless run bodies as Studio's `{runs}`, with each run's `assistant_id` listed for per-id authorization. */
export function fromLangGraphBatchBody(value: unknown): { readonly runs: readonly Json[]; readonly assistantIds: readonly string[] } {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw new LangGraphRequestError();
  const items = value.map(item => fromLangGraphRunBody(item, false, undefined, true));
  return { runs: items.map(item => item.body), assistantIds: items.map(item => item.assistantId) };
}

/**
 * The supersteps of a `threads.create`, ready for Studio's seed route, and the graph the thread is created for. `noUpdates`: a superstep
 * with no updates, which the reference answers 400 after the thread is created. `graphId`: the body `graph_id` else `metadata.graph_id`,
 * the form the SDK sends.
 */
export interface LangGraphThreadSeed {
  readonly supersteps: readonly Json[];
  readonly noUpdates: boolean;
  readonly metadataGraphId?: string;
}

function fromLangGraphSupersteps(value: unknown): { readonly supersteps: readonly Json[]; readonly noUpdates: boolean } | undefined {
  if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) return undefined;
  if (!Array.isArray(value)) throw new LangGraphRequestError("supersteps has an unsupported value");
  // Studio's seed route refuses more than these (the reference has no cap): refuse here, before the thread is created, so no thread is left behind.
  if (value.length > STUDIO_THREAD_SEED_SUPERSTEPS_MAX) throw new LangGraphRequestError("supersteps has an unsupported value");
  let noUpdates = false;
  const supersteps = value.map((step: unknown): Json => {
    if (!isObject(step) || !Array.isArray(own(step, "updates"))) throw new LangGraphRequestError("supersteps has an unsupported value");
    const updates = own(step, "updates") as unknown[];
    if (updates.length > STUDIO_THREAD_SEED_UPDATES_MAX) throw new LangGraphRequestError("supersteps has an unsupported value");
    if (updates.length === 0) { noUpdates = true; return { updates: [] }; }
    return { updates: updates.map((update: unknown): Json => {
      // The reference answers a command update with 500; this server refuses it (422) before the thread is created.
      if (!isObject(update) || !string(own(update, "as_node")) || !empty(own(update, "command")) || !isObject(own(update, "values"))) {
        throw new LangGraphRequestError("supersteps has an unsupported value");
      }
      return { values: own(update, "values"), asNode: own(update, "as_node") };
    }) };
  });
  return { supersteps, noUpdates };
}

/** POST /threads as a Studio thread create, and the supersteps it asks to seed. */
export function fromLangGraphThreadCreateSeed(value: unknown): { readonly body: Json; readonly seed?: LangGraphThreadSeed } {
  const request = body(value ?? {}, ["thread_id", "metadata", "if_exists", "graph_id", "ttl", "supersteps"]);
  const seeded = fromLangGraphSupersteps(own(request, "supersteps"));
  const out: Json = {};
  copy(out, request, "thread_id", "threadId", string);
  copy(out, request, "metadata", "metadata", isObject);
  copy(out, request, "if_exists", "ifExists", oneOf("raise", "do_nothing"));
  copy(out, request, "graph_id", "entryId", string);
  copy(out, request, "ttl", "ttl", ttl => isObject(ttl) && (own(ttl, "strategy") ?? "delete") === "delete" && Number.isInteger(own(ttl, "ttl")),
    ttl => ({ strategy: "delete", ttlMinutes: (ttl as Json).ttl }));
  if (seeded === undefined) return { body: out };
  const metadata = own(out, "metadata");
  const named = isObject(metadata) ? own(metadata, "graph_id") : undefined;
  return { body: out, seed: { ...seeded, ...(string(named) ? { metadataGraphId: named as string } : {}) } };
}

/** POST /threads as a Studio thread create. */
export function fromLangGraphThreadCreate(value: unknown): Json {
  return fromLangGraphThreadCreateSeed(value).body;
}

/** PATCH /threads/{id}: LangGraph merges the given metadata into the thread's, so Studio is asked to merge it too. */
export function fromLangGraphThreadUpdate(value: unknown): Json {
  const out: Json = {}, request = body(value ?? {}, ["metadata", "ttl"]);
  copy(out, request, "metadata", "metadata", isObject);
  if (Object.hasOwn(out, "metadata")) out.merge = true;
  copy(out, request, "ttl", "ttl", ttl => isObject(ttl) && (own(ttl, "strategy") ?? "delete") === "delete" && Number.isInteger(own(ttl, "ttl")),
    ttl => ({ strategy: "delete", ttlMinutes: (ttl as Json).ttl }));
  return out;
}

const THREAD_SORTS: Readonly<Record<string, string>> = { created_at: "createdAt", updated_at: "updatedAt", thread_id: "id" };
/**
 * The thread fields a thread search may `select`: the keys toLangGraphThread emits, and `values` (the thread's GET state values, read
 * by the mount for each thread of the final page), `interrupts` (read with `values`, from the same state read) and `config` (a constant).
 * langgraph_sdk's `context` is refused with the same fixed reason, as langgraph-api refuses it.
 */
export const LANGGRAPH_THREAD_SELECT_FIELDS: readonly string[] = Object.freeze(["thread_id", "created_at", "updated_at", "metadata", "status", "values", "interrupts", "config"]);
/** POST /threads/search's `select`, checked: the distinct selected fields, or undefined when absent or empty (the whole thread). */
export function langgraphThreadSearchSelect(value: unknown): readonly string[] | undefined {
  const request = body(value ?? {}, ["metadata", "values", "ids", "status", "limit", "offset", "sort_by", "sort_order", "select", "extract"]);
  const out: Json = {};
  copy(out, request, "select", "select", select => Array.isArray(select) && select.every(oneOf(...LANGGRAPH_THREAD_SELECT_FIELDS)), select => [...new Set(select as string[])]);
  const selected = Object.hasOwn(out, "select") ? out.select as string[] : undefined;
  return selected === undefined || selected.length === 0 ? undefined : selected;
}
const SEARCH_STATUS: Readonly<Record<string, string>> = { idle: "idle", busy: "busy", interrupted: "waiting", error: "error" };
/**
 * A status whose LangGraph meaning spans several Studio statuses (a thread shown `interrupted` is Studio `waiting` or `paused`;
 * `error` is Studio `interrupted` or `error`; a run shown `error` or `interrupted` includes restart-cancelled and cancelled runs).
 * Studio filters by one status, so the mount scans one Studio page (at most 200) and filters and pages by the LangGraph status.
 * A run list with `limit` 0 (an empty page, which Studio's list does not take) has no status and is paged the same way.
 */
export interface LangGraphPostFilter {
  readonly status?: string; readonly offset: number; readonly limit: number;
  /** A thread search sorted by `status`: the mount orders the scanned page by the LangGraph status word, then filters and pages it. */
  readonly sort?: { readonly by: "status"; readonly order: "asc" | "desc" };
}
const SCAN_LIMIT = "200";
const AMBIGUOUS_THREAD_STATUS = ["interrupted", "error"];
/** The LangGraph status filter and page of a thread search the mount applies itself, or undefined when Studio can filter it. */
export function langgraphThreadSearchPostFilter(value: unknown): LangGraphPostFilter | undefined {
  const request = body(value ?? {}, ["metadata", "values", "ids", "status", "limit", "offset", "sort_by", "sort_order", "select", "extract"]);
  const status = own(request, "status"), limit = own(request, "limit"), offset = own(request, "offset");
  const byStatus = own(request, "sort_by") === "status", order = own(request, "sort_order");
  const filtered = typeof status === "string" && (AMBIGUOUS_THREAD_STATUS.includes(status) || byStatus && Object.hasOwn(SEARCH_STATUS, status));
  if (!filtered && !byStatus) return undefined;
  // LangGraph orders any sort descending when no order is given (an unsupported order is refused later, by the query).
  return {
    ...(filtered ? { status } : {}), offset: typeof offset === "number" ? offset : 0, limit: typeof limit === "number" ? limit : 10,
    ...(byStatus ? { sort: { by: "status" as const, order: order === "asc" ? "asc" as const : "desc" as const } } : {})
  };
}

/** Studio's dot-path limits (studio-protocol thread.ts parseExtract: 1-256 characters, 1-32 nonempty parts). */
const EXTRACT_PATH_MAX_CHARS = 256;
const EXTRACT_PATH_MAX_PARTS = 32;
/** Longest array index Studio reads (studio thread-values arrayIndex). */
const EXTRACT_INDEX_MAX_DIGITS = 15;
const ALIAS_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
const DIGITS = "0123456789";
const EXTRACT_PATH_REASON = "extract has a path that is not a values path";

/**
 * A LangGraph `extract` path as the dot path Studio reads in a thread's state values: only `values.` paths (keys, and
 * non-negative `[n]` indexes after a key, which become `.n`); any other root, bare `values`, a negative or non-integer
 * index, or an empty segment is refused. Checked character by character: caller text is never matched by a RegExp.
 */
export function fromLangGraphExtractPath(path: unknown): string {
  if (typeof path !== "string" || !path.startsWith("values.")) throw new LangGraphRequestError(EXTRACT_PATH_REASON);
  const parts: string[] = [];
  for (const segment of path.slice("values.".length).split(".")) {
    const open = segment.indexOf("[");
    const key = open < 0 ? segment : segment.slice(0, open);
    if (key === "" || key.includes("]")) throw new LangGraphRequestError(EXTRACT_PATH_REASON);
    parts.push(key);
    let rest = open < 0 ? "" : segment.slice(open);
    while (rest !== "") {
      const close = rest.indexOf("]");
      const index = close < 0 || rest[0] !== "[" ? "" : rest.slice(1, close);
      if (index === "" || index.length > EXTRACT_INDEX_MAX_DIGITS || (index.length > 1 && index[0] === "0")
        || !Array.from(index).every(char => DIGITS.includes(char))) throw new LangGraphRequestError(EXTRACT_PATH_REASON);
      parts.push(index);
      rest = rest.slice(close + 1);
    }
  }
  const joined = parts.join(".");
  if (parts.length > EXTRACT_PATH_MAX_PARTS || joined.length > EXTRACT_PATH_MAX_CHARS) throw new LangGraphRequestError(EXTRACT_PATH_REASON);
  return joined;
}

/** A search's `extract` as Studio's `{alias: path}`; undefined when absent or empty (a no-op, as before). */
function fromLangGraphExtract(value: unknown): Json | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new LangGraphRequestError("extract must be an object of aliases and values paths");
  const aliases = Object.keys(value);
  if (aliases.length === 0) return undefined;
  if (aliases.length > STUDIO_THREAD_EXTRACT_LIMIT) throw new LangGraphRequestError("extract has too many aliases");
  const out: Json = {};
  for (const alias of aliases) {
    if (alias.length < 1 || alias.length > 64 || !Array.from(alias).every(char => ALIAS_CHARS.includes(char))) throw new LangGraphRequestError("extract has an alias that is not allowed");
    // defineProperty, not assignment: an alias named `__proto__` must stay an own key, not hit the prototype setter.
    Object.defineProperty(out, alias, { value: fromLangGraphExtractPath(own(value as Json, alias)), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** POST /threads/search as the Studio thread list query (ids stay inside Studio's scoped list). */
export function fromLangGraphThreadSearch(value: unknown): string {
  const request = body(value ?? {}, ["metadata", "values", "ids", "status", "limit", "offset", "sort_by", "sort_order", "select", "extract"]);
  if (!empty(own(request, "values"))) throw new LangGraphRequestError("values and select are not supported");
  // `select` is applied by the mount to each LangGraph thread (after its status post-filter); Studio's own thread select is not used.
  langgraphThreadSearchSelect(value);
  const query: Json = {};
  const extract = fromLangGraphExtract(own(request, "extract"));
  if (extract !== undefined) query.extract = JSON.stringify(extract);
  copy(query, request, "metadata", "metadata", isObject, metadata => JSON.stringify(metadata));
  copy(query, request, "ids", "ids", ids => strings(ids) && (ids as string[]).length > 0, ids => (ids as string[]).join(","));
  copy(query, request, "status", "status", oneOf(...Object.keys(SEARCH_STATUS)), status => SEARCH_STATUS[status as string]);
  copy(query, request, "limit", "limit", limit => Number.isInteger(limit) && (limit as number) > 0, String);
  copy(query, request, "offset", "offset", offset => Number.isInteger(offset) && (offset as number) >= 0, String);
  if (langgraphThreadSearchPostFilter(value) !== undefined) { delete query.status; delete query.offset; query.limit = SCAN_LIMIT; }
  copy(query, request, "sort_by", "sort", oneOf(...Object.keys(THREAD_SORTS), "status"), sort => THREAD_SORTS[sort as string]);
  copy(query, request, "sort_order", "order", oneOf("asc", "desc"));
  // A status sort is the mount's (Studio's status words map many-to-one onto LangGraph's): Studio reads its default page.
  if (own(request, "sort_by") === "status") { delete query.sort; delete query.order; }
  // LangGraph orders a thread_id sort descending when no order is given; Studio's `id` sort defaults to ascending.
  if (query.sort === "id" && !Object.hasOwn(query, "order")) query.order = "desc";
  return new URLSearchParams(query as Record<string, string>).toString();
}

/**
 * POST /threads/count as the Studio count body. Studio counts one status, so a LangGraph status that spans several
 * (`interrupted`, `error`) and `values` are refused; ids are not accepted (the SDK sends none).
 */
export function fromLangGraphThreadCount(value: unknown): Json {
  const request = body(value ?? {}, ["metadata", "values", "status"]);
  if (!empty(own(request, "values"))) throw new LangGraphRequestError();
  const out: Json = {};
  copy(out, request, "metadata", "metadata", isObject);
  copy(out, request, "status", "status", oneOf("idle", "busy"));
  return out;
}

/** POST /threads/prune as the Studio prune body: `delete` only (Omega keeps no per-thread checkpoint trimming), distinct ids. */
export function fromLangGraphThreadPrune(value: unknown): { readonly threadIds: readonly string[]; readonly strategy: "delete" } {
  const request = body(value, ["thread_ids", "strategy"]);
  const ids = own(request, "thread_ids");
  if (!strings(ids) || (ids as string[]).length === 0 || (ids as string[]).length > 100 || new Set(ids as string[]).size !== (ids as string[]).length) throw new LangGraphRequestError();
  if ((own(request, "strategy") ?? "delete") !== "delete") throw new LangGraphRequestError();
  return { threadIds: ids as string[], strategy: "delete" };
}

/** The Studio history body a LangGraph history body maps to, and the checkpoint id the answer must equal (exact match) when one was sent. */
export interface LangGraphHistoryQuery {
  readonly body: Json;
  readonly checkpointId?: string;
  /** The page size the client asked for; Studio is asked for one more, because the mount can drop one run marker (see `langgraphHistoryRows`). */
  readonly limit?: number;
}

const CHECKPOINT_KEYS = ["checkpoint_id", "checkpoint_ns", "checkpoint_map", "thread_id"];
const nullish = (value: unknown) => value === undefined || value === null;

/**
 * POST /threads/{id}/history as the body of Studio's thread history query (`before` is a checkpoint id within the path's
 * thread). `metadata` is sent whole (a `{}` or null is no filter; null values inside are kept). `checkpoint` must be the
 * root namespace of the path's thread; its id is sent as Studio's inclusive start with `limit` 1 and returned as
 * `checkpointId`, which the mount's answer must equal (LangGraph lists one checkpoint for a `checkpoint_id`).
 */
export function fromLangGraphHistory(value: unknown, threadId: string): LangGraphHistoryQuery {
  const request = body(value ?? {}, ["limit", "before", "metadata", "checkpoint"]);
  const out: Json = {};
  copy(out, request, "limit", "limit", limit => Number.isInteger(limit) && (limit as number) > 0);
  const before = own(request, "before");
  // A checkpoint id, a config (`{configurable: {checkpoint_id}}`), or the flat checkpoint langgraph_sdk's `before` type names.
  const id = typeof before === "string" ? before : isObject(before) && isObject(own(before, "configurable")) ? own(own(before, "configurable") as Json, "checkpoint_id")
    : isObject(before) ? configCheckpoint(before, threadId) : before;
  if (!nullish(id)) { if (!string(id)) throw new LangGraphRequestError(); out.before = id; }
  const metadata = own(request, "metadata");
  if (!nullish(metadata)) {
    if (!isObject(metadata)) throw new LangGraphRequestError();
    if (Object.keys(metadata).length > 0) out.metadata = metadata;
  }
  const checkpoint = own(request, "checkpoint");
  let checkpointId: string | undefined;
  const asked = typeof out.limit === "number" ? out.limit : undefined;
  if (asked !== undefined && asked < STUDIO_HISTORY_MAX_LIMIT) out.limit = asked + 1;
  if (!nullish(checkpoint)) {
    if (!isObject(checkpoint) || Object.keys(checkpoint).some(key => !CHECKPOINT_KEYS.includes(key))) throw new LangGraphRequestError();
    const ns = own(checkpoint, "checkpoint_ns"), map = own(checkpoint, "checkpoint_map"), thread = own(checkpoint, "thread_id"), selected = own(checkpoint, "checkpoint_id");
    if (!nullish(ns) && ns !== "") throw new LangGraphRequestError();
    if (!nullish(map) && !(isObject(map) && Object.keys(map).length === 0)) throw new LangGraphRequestError();
    if (!nullish(thread) && thread !== threadId) throw new LangGraphRequestError();
    if (!nullish(selected)) {
      if (!string(selected) || out.before !== undefined) throw new LangGraphRequestError();
      checkpointId = selected as string;
      out.checkpoint = { checkpoint_id: checkpointId, checkpoint_ns: "" };
      out.limit = 1;
    }
  }
  return { body: out, ...(checkpointId === undefined ? {} : { checkpointId }), ...(asked === undefined || checkpointId !== undefined ? {} : { limit: asked }) };
}

const STUDIO_HISTORY_MAX_LIMIT = 200;

/**
 * The history rows a LangGraph client sees. A Python bridge thread's Studio history holds, beside the graph's own checkpoints (the
 * rows with `native`), one Omega marker per run with no graph state of its own: `waiting` (the run paused) and `finished`. LangGraph
 * has no such row, and a client that reads the newest row as the thread's current state (agent-chat-ui does) would read Omega's
 * node-output view (`bridge`, `input`), not the graph's channels. When the page holds a graph row the markers are dropped; a thread
 * with no graph rows (a TypeScript entry) keeps every row. `limit` trims the extra row Studio was asked for.
 */
export function langgraphHistoryRows<T extends { readonly native?: unknown; readonly checkpoint: { readonly phase?: string } }>(items: readonly T[], limit?: number,
  listed: ReadonlySet<string> = new Set()): T[] {
  const bridge = items.some(item => item.native !== undefined);
  const kept = bridge ? items.filter(item => item.native !== undefined || (item.checkpoint.phase !== "waiting" && item.checkpoint.phase !== "finished")) : [...items];
  // One native checkpoint is one LangGraph checkpoint: Studio's several rows for it (update_state's `after_superstep` and `finished`, a step a
  // resume records again) answer once, by the newest row, and a page that continues after a listed row never lists that row's twins.
  const seen = new Set(listed);
  const rows = kept.filter(item => {
    const id = nativeCheckpointIdOf(item);
    if (id === undefined) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return limit === undefined ? rows : rows.slice(0, limit);
}

/** The LangGraph checkpoint id of a history item's native row (a bridge thread's item); undefined for an item with none. */
export function nativeCheckpointIdOf(item: { readonly native?: unknown }): string | undefined {
  const checkpoint = isObject(item.native) ? own(item.native, "checkpoint") : undefined;
  const id = isObject(checkpoint) ? own(checkpoint, "checkpoint_id") : undefined;
  return typeof id === "string" ? id : undefined;
}

/**
 * A LangGraph checkpoint config as a Studio checkpoint id: the root namespace of this thread only, or with `namespaced` (update_state) a subgraph `checkpoint_ns` too (another
 * thread's id or a `checkpoint_map` is refused). A config without `checkpoint_id` names the head: undefined.
 */
function configCheckpoint(value: unknown, threadId: string, namespaced = false): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value) || Object.keys(value).some(key => !["thread_id", "checkpoint_ns", "checkpoint_id", "checkpoint_map"].includes(key))) throw new LangGraphRequestError();
  const thread = own(value, "thread_id"), namespace = own(value, "checkpoint_ns"), id = own(value, "checkpoint_id");
  if ((thread !== undefined && thread !== null && thread !== threadId) || !(namespace === undefined || namespace === null || namespace === "" || (namespaced && stateUpdateNamespace(value) !== undefined)) || !empty(own(value, "checkpoint_map"))) {
    throw new LangGraphRequestError();
  }
  if (id === undefined || id === null) return undefined;
  if (typeof id !== "string" || id === "") throw new LangGraphRequestError();
  return id;
}

/**
 * POST /threads/{id}/state (update_state) as a Studio thread state update: `values` is an object of 1 to 100 keys, or null
 * with a non-empty `as_node` (the node's own output is written back as a new checkpoint; no `values` key is forwarded);
 * `checkpoint` and `checkpoint_id` must agree.
 */
export function fromLangGraphStateUpdate(value: unknown, threadId: string): Json {
  const request = body(value, ["values", "as_node", "checkpoint", "checkpoint_id"]);
  const values = own(request, "values"), direct = own(request, "checkpoint_id");
  const asNode = own(request, "as_node");
  const writesNoValues = values === null && typeof asNode === "string" && asNode !== "";
  if (!writesNoValues && (!isObject(values) || Object.keys(values).length === 0 || Object.keys(values).length > 100)) throw new LangGraphRequestError();
  if (direct !== undefined && direct !== null && !string(direct)) throw new LangGraphRequestError();
  const named = configCheckpoint(own(request, "checkpoint"), threadId, true), namespace = stateUpdateNamespace(own(request, "checkpoint"));
  if (typeof direct === "string" && named !== undefined && direct !== named) throw new LangGraphRequestError();
  if (writesNoValues && namespace !== undefined) throw new LangGraphRequestError(); const out: Json = writesNoValues ? {} : { values };
  copy(out, request, "as_node", "asNode", string);
  const id = named ?? (typeof direct === "string" ? direct : undefined);
  if (id !== undefined) out.checkpointId = id; if (namespace !== undefined) out.checkpointNs = namespace;
  return out;
}

/** GET /threads/{id}/state/{checkpoint_id}: the Studio state query. `subgraphs` is accepted; Studio's state carries no subgraph tasks either way. */
export function fromLangGraphStateAt(params: URLSearchParams, checkpointId: string): string {
  const subgraphs = params.get("subgraphs");
  if ([...params.keys()].some(key => key !== "subgraphs") || params.getAll("subgraphs").length > 1 || (subgraphs !== null && !["true", "false", "1", "0", ""].includes(subgraphs))) {
    throw new LangGraphRequestError();
  }
  return new URLSearchParams({ checkpointId }).toString();
}

/** POST /threads/{id}/state/checkpoint's `{checkpoint, subgraphs}` as the Studio state query; the checkpoint must name an id. */
export function fromLangGraphStateCheckpoint(value: unknown, threadId: string): string {
  const request = body(value, ["checkpoint", "subgraphs"]);
  const subgraphs = own(request, "subgraphs"), id = configCheckpoint(own(request, "checkpoint"), threadId);
  if (id === undefined || (subgraphs !== undefined && subgraphs !== null && typeof subgraphs !== "boolean")) throw new LangGraphRequestError();
  return new URLSearchParams({ checkpointId: id }).toString();
}

/** POST /threads/{id}/copy takes no fields (LangGraph's copy has none); Studio's copy takes an optional name, which is not carried. */
export function fromLangGraphThreadCopy(value: unknown): Json {
  if (value !== undefined && value !== null && !(isObject(value) && Object.keys(value).length === 0)) throw new LangGraphRequestError();
  return {};
}

const LIST_STATUS: Readonly<Record<string, string>> = {
  pending: "queued", running: "running", success: "succeeded", error: "failed,interrupted,cancelled", interrupted: "waiting,paused,cancelled"
};
/** The LangGraph status filter and page of a run list the mount applies itself (`error` and `interrupted` also read the cancellation reason). */
export function langgraphRunListPostFilter(params: URLSearchParams): LangGraphPostFilter | undefined {
  const status = params.get("status");
  const limit = runPageInteger(params.get("limit"), 10, RUN_PAGE_MAX), offset = runPageInteger(params.get("offset"), 0, RUN_PAGE_MAX);
  if (status === "error" || status === "interrupted") return { status, offset, limit };
  return limit === 0 ? { offset, limit } : undefined;
}
const RUN_PAGE_MAX = 200;
/**
 * A run list's `limit` or `offset` query value as a whole number from 0 to `max` (a fraction is truncated, a number outside
 * the range is clamped). The text is parsed with `Number()`, so `0x10`, `0b11` and `1e3` count as numeric and are clamped;
 * a missing, empty or non-numeric value (`abc`) and `NaN` or `Infinity` give the default.
 */
function runPageInteger(text: string | null, fallback: number, max: number): number {
  const value = text === null || text.trim() === "" ? Number.NaN : Number(text);
  return Number.isFinite(value) ? Math.min(max, Math.max(0, Math.trunc(value))) : fallback;
}
/** GET /threads/{id}/runs' `limit`, `offset` and `status` as the Studio thread run list query. */
export function fromLangGraphRunList(params: URLSearchParams): string {
  const query: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of params) {
    if (key !== "limit" && key !== "offset" && key !== "status" && key !== "select") throw new LangGraphRequestError("Unsupported query parameter");
    if (Object.hasOwn(query, key)) throw new LangGraphRequestError("Query parameters must not repeat");
    if (key === "select") continue;
    if (key === "status") { if (!Object.hasOwn(LIST_STATUS, value)) throw new LangGraphRequestError("status is not a known run status"); query.status = LIST_STATUS[value]!; continue; }
    // limit is 0..200 (0 is paged by the mount); offset is a whole number Studio pages by, so it is not capped at 200 here.
    query[key] = String(key === "limit" ? runPageInteger(value, 10, RUN_PAGE_MAX) : runPageInteger(value, 0, Number.MAX_SAFE_INTEGER));
  }
  if (langgraphRunListPostFilter(params) !== undefined) { delete query.offset; query.limit = SCAN_LIMIT; }
  return new URLSearchParams(query).toString();
}

/** The cancel `action` query (default interrupt); `wait` is the only other key accepted. */
function cancelAction(params: URLSearchParams): string {
  const action = params.get("action") ?? "interrupt";
  if ([...params.keys()].some(key => key !== "action" && key !== "wait") || params.getAll("action").length > 1 || !["interrupt", "rollback"].includes(action)) {
    throw new LangGraphRequestError("action must be interrupt or rollback");
  }
  return action;
}

/**
 * POST /threads/{id}/runs/{run}/cancel's `action` (default interrupt) and `wait` as Studio's. `wait` is `1`/`0` (langgraph_sdk sends
 * these) or `true`/`false`, at most once, and travels as Studio's `wait=true|false`: `wait=false` answers once the run is signalled,
 * before it settles. Without `wait` Studio's own default (answer after the cancel settles) applies.
 */
export function fromLangGraphCancel(params: URLSearchParams): string {
  const action = cancelAction(params);
  const waits = params.getAll("wait");
  if (waits.length > 1 || (waits.length === 1 && !["1", "0", "true", "false"].includes(waits[0]!))) {
    throw new LangGraphRequestError("wait must be given once, as true or false");
  }
  return new URLSearchParams({ action, ...(waits.length === 1 ? { wait: waits[0] === "1" || waits[0] === "true" ? "true" : "false" } : {}) }).toString();
}

/**
 * `POST /runs/cancel` (langgraph_sdk `runs.cancel_many`) as Studio's `cancelRuns` body. Body keys: `thread_id`, `run_ids`,
 * `status` (null reads as absent); query: `action` (interrupt | rollback, default interrupt, at most once) and `wait`. Unlike a
 * single cancel, `wait` is neither checked (any value, any number of times) nor carried: `cancelRuns` takes none. `run_ids` (with or without `thread_id`, which the mount then uses to scope them) becomes `{runIds, action}`;
 * `thread_id` + `status` (pending | running | all) becomes `{threadId, status, action}`. Refused with 422: any other key,
 * `status` without `thread_id` (Studio has no cross-thread selector and none is invented), a bare `thread_id` (what it
 * selects was not verifiable against a pinned langgraph-api release), `run_ids` together with `status`, and what Studio's
 * parser refuses (0 or more than 100 ids, blank or duplicate ids).
 */
export function fromLangGraphCancelMany(value: unknown, params: URLSearchParams): Json {
  const request = body(value, ["thread_id", "run_ids", "status"]);
  const action = cancelAction(params);
  const threadId = own(request, "thread_id") ?? undefined, runIds = own(request, "run_ids") ?? undefined, status = own(request, "status") ?? undefined;
  if (threadId !== undefined && (typeof threadId !== "string" || threadId.trim() === "")) throw new LangGraphRequestError();
  if (runIds !== undefined) {
    if (status !== undefined) throw new LangGraphRequestError();
    if (!Array.isArray(runIds) || runIds.length < 1 || runIds.length > 100 || runIds.some(id => typeof id !== "string" || id.trim() === "" || /[\uD800-\uDFFF]/u.test(id)) || new Set(runIds).size !== runIds.length) {
      throw new LangGraphRequestError();
    }
    return { runIds, action };
  }
  if (threadId === undefined) throw new LangGraphRequestError();
  if (status !== "pending" && status !== "running" && status !== "all") throw new LangGraphRequestError();
  return { threadId, status, action };
}

/** A join stream's `stream_mode` (repeatable) and `stream_subgraphs` query as Studio's stream query. */
export function fromLangGraphJoinStream(params: URLSearchParams): string {
  if ([...params.keys()].some(key => !["stream_mode", "stream_subgraphs", "cancel_on_disconnect"].includes(key))) throw new LangGraphRequestError("Unsupported query parameter");
  // langgraph_sdk sends `stream_mode=` (None) and `cancel_on_disconnect=false`; the JS SDK sends `cancel_on_disconnect=0`.
  const modes = params.getAll("stream_mode").filter(mode => mode !== "");
  const subgraphs = params.get("stream_subgraphs");
  if (subgraphs !== null && !["true", "false", "1", "0", ""].includes(subgraphs)) throw new LangGraphRequestError("stream_subgraphs must be a boolean");
  if (!["false", "0", "", null].includes(params.get("cancel_on_disconnect"))) throw new LangGraphRequestError("cancel_on_disconnect is not supported");
  return langgraphStreamQuery(modes.length === 0 ? undefined : modes, subgraphs === "true" || subgraphs === "1");
}

const THREAD_MODE_CHOICES = [...Object.keys(STREAM_MODES), "run_modes", "lifecycle", "state_update"];

/** The JS SDK sends repeated `stream_mode` and comma-delimited `stream_modes` in the same join. */
export function fromLangGraphThreadJoinStream(params: URLSearchParams): string {
  if ([...params.keys()].some(key => !["stream_mode", "stream_modes", "stream_subgraphs", "cancel_on_disconnect"].includes(key))) throw new LangGraphRequestError();
  const singular = new Set<string>(), plural = new Set<string>();
  const unsupported = new Map<string, Set<string>>();
  for (const [param, value] of params) {
    if (param !== "stream_mode" && param !== "stream_modes") continue;
    if (param === "stream_mode" && value === "") continue;
    const selected = param === "stream_mode" ? singular : plural;
    for (const mode of param === "stream_mode" ? [value] : value.split(",")) {
      selected.add(mode);
      if (!THREAD_MODE_CHOICES.includes(mode)) {
        const sources = unsupported.get(mode) ?? new Set<string>();
        sources.add(param);
        unsupported.set(mode, sources);
      }
    }
  }
  const quote = (mode: string) => JSON.stringify([...mode].slice(0, 64).join(""));
  if (unsupported.size) {
    const sample = [...unsupported].slice(0, 5).map(([mode, sources]) => `${quote(mode)} in ${[...sources].join(" and ")}`);
    const more = unsupported.size > sample.length ? ` and ${unsupported.size - sample.length} more` : "";
    throw new LangGraphRequestError(`Unsupported stream mode${unsupported.size === 1 ? "" : "s"} ${sample.join(", ")}${more}. Accepted: ${THREAD_MODE_CHOICES.join(", ")}. Retry with stream_mode=values, or omit both mode parameters to use the default, values.`);
  }
  if (singular.size && plural.size && (singular.size !== plural.size || [...singular].some(mode => !plural.has(mode)))) {
    throw new LangGraphRequestError(`stream_mode selects ${[...singular].map(quote).join(", ")} and stream_modes selects ${[...plural].map(quote).join(", ")}; send the modes in one of the two parameters, or the same modes in both.`);
  }
  const modes = [...singular, ...plural].flatMap(mode =>
    mode === "run_modes" ? ["values", "messages-tuple"]
      : mode === "lifecycle" ? ["events"]
        : mode === "state_update" ? ["updates"]
          : [mode]
  );
  const subgraphs = params.get("stream_subgraphs"), cancel = params.get("cancel_on_disconnect");
  if (subgraphs !== null && !["true", "false", "1", "0", ""].includes(subgraphs)) throw new LangGraphRequestError();
  if (cancel !== null && !["true", "false", "1", "0", ""].includes(cancel)) throw new LangGraphRequestError();
  const query = new URLSearchParams(langgraphStreamQuery(modes, subgraphs === "true" || subgraphs === "1"));
  query.set("untilIdle", "afterLive");
  if (cancel === "true" || cancel === "1") query.set("cancelOnDisconnect", "true");
  return query.toString();
}

const ASSISTANT_SORTS = ["assistant_id", "graph_id", "name", "created_at", "updated_at"];
/** POST /assistants/search: the filter the mount applies over the authorized entries and their presets. */
export interface LangGraphAssistantSearch {
  readonly graphId?: string; readonly name?: string; readonly metadata: Json; readonly limit: number; readonly offset: number;
  readonly sortBy?: string; readonly sortOrder: "asc" | "desc";
  /** The fields each assistant is projected onto, after sorting and paging; absent means all of them. */
  readonly select?: readonly string[];
}
/** The keys toLangGraphAssistant emits, which are the fields langgraph_sdk's AssistantSelectField names. */
const ASSISTANT_FIELDS = ["assistant_id", "graph_id", "name", "description", "config", "context", "metadata", "version", "created_at", "updated_at"];
/** POST /assistants/search's body (graph_id, name, metadata, limit default 10, offset, sort_by, sort_order). */
export function fromLangGraphAssistantSearch(value: unknown): LangGraphAssistantSearch {
  const request = body(value ?? {}, ["graph_id", "name", "metadata", "limit", "offset", "sort_by", "sort_order", "select"]);
  const out: Json = { metadata: {}, limit: 10, offset: 0, sortOrder: "asc" };
  copy(out, request, "select", "select", select => Array.isArray(select) && select.every(oneOf(...ASSISTANT_FIELDS)), select => [...new Set(select as string[])]);
  if (Array.isArray(out.select) && out.select.length === 0) delete out.select;
  copy(out, request, "graph_id", "graphId", string);
  copy(out, request, "name", "name", string);
  copy(out, request, "metadata", "metadata", isObject);
  copy(out, request, "limit", "limit", limit => Number.isInteger(limit) && (limit as number) > 0 && (limit as number) <= 1000);
  copy(out, request, "offset", "offset", offset => Number.isInteger(offset) && (offset as number) >= 0);
  copy(out, request, "sort_by", "sortBy", oneOf(...ASSISTANT_SORTS));
  copy(out, request, "sort_order", "sortOrder", oneOf("asc", "desc"));
  return out as unknown as LangGraphAssistantSearch;
}

/**
 * The page of LangGraph assistants a search answers: filtered, sorted (stable), paged, then projected onto `select` (so
 * a sort on an unselected field still sorts). `next` is the offset of the next page, present only while rows remain.
 */
export function searchLangGraphAssistants(assistants: readonly Json[], search: LangGraphAssistantSearch): { readonly items: Json[]; readonly next?: number } {
  const metadataMatches = (assistant: Json) => Object.entries(search.metadata)
    .every(([key, value]) => JSON.stringify((own(assistant, "metadata") as Json | undefined)?.[key]) === JSON.stringify(value));
  const kept = assistants.filter(assistant => (search.graphId === undefined || assistant.graph_id === search.graphId) &&
    (search.name === undefined || String(assistant.name ?? "").toLowerCase().includes(search.name.toLowerCase())) && metadataMatches(assistant));
  if (search.sortBy !== undefined) {
    const key = search.sortBy, sign = search.sortOrder === "desc" ? -1 : 1;
    kept.sort((a, b) => sign * String(a[key] ?? "").localeCompare(String(b[key] ?? "")));
  }
  const end = search.offset + search.limit;
  const page = kept.slice(search.offset, end).map(assistant => {
    if (search.select === undefined) return assistant;
    const projected: Json = {};
    for (const field of search.select) if (Object.hasOwn(assistant, field)) projected[field] = assistant[field];
    return projected;
  });
  return end < kept.length ? { items: page, next: end } : { items: page };
}

/** POST /assistants/count: the search filters (graph_id, name, metadata) with no page. */
export function fromLangGraphAssistantCount(value: unknown): LangGraphAssistantSearch {
  const request = body(value ?? {}, ["graph_id", "name", "metadata"]);
  return { ...fromLangGraphAssistantSearch(request), limit: Infinity };
}

/** A LangGraph `config` (only `configurable`), `context` and `metadata` as the Studio preset config they set; other config keys are refused. */
function presetConfig(request: Json): Json {
  const config = own(request, "config");
  if (config !== undefined && config !== null && (!isObject(config) || Object.entries(config).some(([key, value]) => key !== "configurable" && !empty(value)))) throw new LangGraphRequestError();
  const out: Json = {};
  const configurable = isObject(config) ? own(config, "configurable") : undefined;
  if (!empty(configurable)) { if (!isObject(configurable)) throw new LangGraphRequestError(); out.configurable = configurable; }
  for (const key of ["context", "metadata"]) {
    const value = own(request, key);
    if (value === undefined || value === null) continue;
    if (!isObject(value)) throw new LangGraphRequestError();
    if (!empty(value) || key === "metadata") out[key] = value;
  }
  return out;
}

/**
 * POST /assistants as a Studio preset create on the entry `graph_id` names. A client-chosen `assistant_id` is Studio's `id`;
 * `if_exists` ("raise" | "do_nothing") is Studio's `ifExists` only beside an `assistant_id` (Studio refuses it alone, LangGraph allows it).
 */
export function fromLangGraphAssistantCreate(value: unknown): { readonly graphId: string; readonly body: Json } {
  const request = body(value, ["graph_id", "assistant_id", "config", "context", "metadata", "name", "description", "if_exists"]);
  const graphId = own(request, "graph_id"), ifExists = own(request, "if_exists"), assistantId = own(request, "assistant_id");
  const given = (field: unknown) => field !== undefined && field !== null;
  if (!string(graphId) || (given(assistantId) && !string(assistantId)) || (given(ifExists) && ifExists !== "raise" && ifExists !== "do_nothing")) throw new LangGraphRequestError();
  const out: Json = { name: own(request, "name") ?? graphId, config: presetConfig(request) };
  if (!string(out.name)) throw new LangGraphRequestError();
  copy(out, request, "description", "description", string);
  if (given(assistantId)) { out.id = assistantId; if (given(ifExists)) out.ifExists = ifExists; }
  return { graphId: graphId as string, body: out };
}

/** PATCH /assistants/{id}: the config fields and metadata Studio's preset update merges onto the active version. A name, description or graph change is refused. */
export function fromLangGraphAssistantPatch(value: unknown): Json {
  const request = body(value ?? {}, ["graph_id", "config", "context", "metadata", "name", "description"]);
  if (["graph_id", "name", "description"].some(key => !empty(own(request, key)))) throw new LangGraphRequestError();
  return presetConfig(request);
}

/** POST /assistants/{id}/versions: filters (`metadata`, `limit` default 10, `offset`). */
export function fromLangGraphVersionsQuery(value: unknown): LangGraphAssistantSearch {
  const request = body(value ?? {}, ["metadata", "limit", "offset"]);
  return fromLangGraphAssistantSearch(request);
}

/** POST /assistants/{id}/latest's `version` as Studio's activate body. */
export function fromLangGraphLatest(value: unknown): Json {
  const request = body(value, ["version"]);
  const version = own(request, "version");
  if (!Number.isInteger(version) || (version as number) < 1) throw new LangGraphRequestError();
  return { version };
}

/** GET /assistants/{id}/graph's `xray` (true, false or a depth) as Studio's query; anything else is refused. */
export function fromLangGraphGraphQuery(params: URLSearchParams): string {
  if ([...params.keys()].some(key => key !== "xray") || params.getAll("xray").length > 1) throw new LangGraphRequestError();
  const xray = params.get("xray");
  if (xray !== null && !/^(true|false|0|[1-9][0-9]?)$/.test(xray)) throw new LangGraphRequestError();
  return xray === null ? "" : new URLSearchParams({ xray }).toString();
}

/** GET /assistants/{id}/subgraphs[/{namespace}]'s `recurse` (true or false, either case) as the query the handler reads; anything else is refused. */
export function fromLangGraphSubgraphsQuery(params: URLSearchParams): string {
  if ([...params.keys()].some(key => key !== "recurse") || params.getAll("recurse").length > 1) throw new LangGraphRequestError();
  const recurse = params.get("recurse");
  if (recurse !== null && !["true", "True", "false", "False"].includes(recurse)) throw new LangGraphRequestError();
  return new URLSearchParams({ recurse: String(recurse === "true" || recurse === "True") }).toString();
}

/**
 * Studio's subgraph list (every level, in walk order) as LangGraph's `{namespace: schemas}`: namespaces join with `|` as
 * LangGraph's do, each value is the five schemas (null where the entry described none: never invented). `namespace` picks
 * exactly that subgraph, as Pregel.get_subgraphs does (a nested one needs `recurse`); without it, the direct children, or
 * every level with `recurse`. A namespace that names nothing answers `{}`, as LangGraph's does.
 */
export function toLangGraphSubgraphs(document: { readonly subgraphs: readonly { readonly namespace: string; readonly parentNamespace: string | null;
  readonly schemas: Readonly<Record<"input" | "output" | "state" | "config" | "context", { readonly schema: unknown } | null>> }[] },
  recurse: boolean, namespace?: string): Json {
  const key = (namespace: string) => namespace.replaceAll(STUDIO_GRAPH_NAMESPACE_SEPARATOR, "|");
  const chosen = namespace === undefined
    ? document.subgraphs.filter(item => recurse || item.parentNamespace === null)
    : document.subgraphs.filter(item => key(item.namespace) === namespace && (recurse || item.parentNamespace === null));
  const out: Json = Object.create(null) as Json;
  for (const item of chosen) {
    const slot = (name: "input" | "output" | "state" | "config" | "context") => item.schemas[name]?.schema ?? null;
    out[key(item.namespace)] = {
      input_schema: slot("input"), output_schema: slot("output"), state_schema: slot("state"), config_schema: slot("config"), context_schema: slot("context")
    };
  }
  return out;
}

interface GraphNodeShape {
  readonly id: string; readonly label: string | null; readonly kind: string;
  readonly localId?: string; readonly parentId?: string | null; readonly subgraph?: { readonly expanded?: boolean } | null;
}
interface GraphEdgeShape { readonly source: string; readonly target: string; readonly kind: string | null; readonly label: string | null }

/**
 * A Python LangGraph entry's expanded subgraphs as LangGraph's get_graph(xray) draws them: the container node and its child graph's
 * `__start__` and `__end__` are gone, and the edges into and out of the container meet the child graph's first and last node
 * (langchain-core's trim_first_node and trim_last_node, then extend). Like there, a child start or end is trimmed only when
 * exactly one node follows it or precedes it; otherwise it stays and the container's edges meet it. A container without both a
 * child start and a child end (an Omega workflow's expanded child graph has its own entry and output nodes) is left as it is.
 */
function flattenExpandedSubgraphs(nodes: readonly GraphNodeShape[], edges: readonly GraphEdgeShape[]): { nodes: GraphNodeShape[]; edges: GraphEdgeShape[] } {
  let keptNodes = [...nodes], keptEdges = [...edges];
  for (const container of nodes) {
    if (container.subgraph === null || container.subgraph === undefined || container.subgraph.expanded !== true) continue;
    const children = keptNodes.filter(node => node.parentId === container.id);
    const start = children.find(node => node.localId === "__start__"), end = children.find(node => node.localId === "__end__");
    if (start === undefined || end === undefined || children.length <= 2) continue;
    const entries = keptEdges.filter(edge => edge.source === start.id).map(edge => edge.target);
    const exits = keptEdges.filter(edge => edge.target === end.id).map(edge => edge.source);
    const trimStart = new Set(entries).size === 1, trimEnd = new Set(exits).size === 1;
    const first = trimStart ? [...new Set(entries)] : [start.id], last = trimEnd ? [...new Set(exits)] : [end.id];
    const dropped = new Set([container.id, ...(trimStart ? [start.id] : []), ...(trimEnd ? [end.id] : [])]);
    const rewired: GraphEdgeShape[] = [];
    for (const edge of keptEdges) {
      if (trimStart && edge.source === start.id || trimEnd && edge.target === end.id) continue;
      if (edge.target === container.id) { for (const target of first) rewired.push({ ...edge, target }); continue; }
      if (edge.source === container.id) { for (const source of last) rewired.push({ ...edge, source }); continue; }
      rewired.push(edge);
    }
    keptNodes = keptNodes.filter(node => !dropped.has(node.id));
    keptEdges = rewired;
  }
  return { nodes: keptNodes, edges: keptEdges };
}

/**
 * A Studio graph document as LangGraph's drawable graph. Node `type` is `runnable`, with Studio's kind in metadata. A Python
 * LangGraph entry's document (`kind` "bridge") is drawn as langgraph-api draws get_graph: expanded subgraphs flattened, and
 * `conditional` only on a conditional edge (to_json sets it only when true). An Omega workflow's graph keeps `conditional` on every edge.
 */
export function toLangGraphGraph(document: { readonly kind?: string; readonly nodes: readonly GraphNodeShape[]; readonly edges: readonly GraphEdgeShape[] }): Json {
  const bridge = document.kind === "bridge";
  const drawn = bridge ? flattenExpandedSubgraphs(document.nodes, document.edges) : { nodes: document.nodes, edges: document.edges };
  return {
    nodes: drawn.nodes.map(node => ({ id: node.id, type: "runnable", data: { name: node.label ?? node.id }, metadata: { kind: node.kind } })),
    edges: drawn.edges.map(edge => ({
      source: edge.source, target: edge.target, ...(edge.label === null ? {} : { data: edge.label }),
      ...(bridge ? (edge.kind === "conditional" ? { conditional: true } : {}) : { conditional: edge.kind === "conditional" })
    }))
  };
}

/** A Studio entry's declared schemas as LangGraph's `{graph_id, *_schema}`; null where Studio declares none (a schema is never invented). */
export function toLangGraphSchemas(schemas: Pick<StudioEntrySchemas, "entryId" | "input" | "output" | "state" | "config" | "context">): Json {
  const declared = (name: "input" | "output" | "state" | "config" | "context"): Json | null => {
    const held = own(schemas as unknown as Json, name);
    return isObject(held) && isObject(own(held, "schema")) ? own(held, "schema") as Json : null;
  };
  return {
    graph_id: schemas.entryId, input_schema: declared("input"), output_schema: declared("output"),
    state_schema: declared("state"), config_schema: declared("config"), context_schema: declared("context")
  };
}

/** The `/info` answer: which LangGraph features this mount serves, so clients can branch. */
export const LANGGRAPH_INFO = Object.freeze({
  version: "omega-langgraph-wire/1",
  flags: Object.freeze({
    assistants: true, crons: true, langsmith: false, store: true, thread_ttl: true, update_state: true, thread_copy: true, a2a: false, mcp: false,
    // Run settings this mount carries: context and configurable reach Python LangGraph bridge entries only; recursion_limit is placed there too and dropped elsewhere.
    run_context: true, run_configurable: true, run_recursion_limit: true, run_command: true, run_checkpoint: true,
    // Durability `async` reaches Python LangGraph bridge entries only, which then save checkpoints in the background; any other entry saves each checkpoint as it happens (as `sync`).
    run_durability_async: true
  }),
  /** Request fields this server refuses (422) instead of ignoring. */
  unsupported: Object.freeze([])
});

const RUN_STATUS: Readonly<Record<string, string>> = {
  queued: "pending", running: "running", succeeded: "success", failed: "error", waiting: "interrupted", paused: "interrupted", interrupted: "error"
};
/** Studio run status → LangGraph's. A user or multitask cancel is `interrupted`; a cancel by a Studio restart is `error`. */
export function langgraphRunStatus(run: { readonly status: string; readonly policy?: { readonly cancellationReason?: string } | undefined }): string {
  if (run.status !== "cancelled") return Object.hasOwn(RUN_STATUS, run.status) ? RUN_STATUS[run.status]! : "error";
  const reason = run.policy !== undefined && Object.hasOwn(run.policy, "cancellationReason") ? run.policy.cancellationReason : undefined;
  return reason === undefined || reason === "interrupted" ? "interrupted" : "error";
}
const THREAD_STATUS: Readonly<Record<string, string>> = { idle: "idle", busy: "busy", waiting: "interrupted", paused: "interrupted", interrupted: "error", error: "error" };
/** Studio thread status → LangGraph's (idle | busy | interrupted | error). */
export function langgraphThreadStatus(status: StudioThread["status"]): string {
  return THREAD_STATUS[status] ?? "error";
}

/**
 * A thread's LangGraph status. Studio shows a thread whose run waits at a Python graph's own `interrupt()` as `interrupted`
 * (shown-status.ts), the word LangGraph uses for it; the same Studio word on a thread with no such run is a run a restart cut off, `error`.
 */
function langgraphShownThreadStatus(thread: Pick<StudioThread, "status" | "runs">): string {
  if (thread.status === "interrupted" && Array.isArray(thread.runs) && thread.runs.some(run => Object.hasOwn(run, "status") && run.status === "waiting" && Object.hasOwn(run, "nativeInterrupt") && run.nativeInterrupt === true)) return "interrupted";
  return langgraphThreadStatus(thread.status);
}

/** A Studio thread as a LangGraph thread. `values` is omitted (S1): it is on GET /threads/{id}/state. `extracted` is copied when a search asked for it. */
export function toLangGraphThread(thread: StudioThread): Json {
  return {
    thread_id: thread.id, created_at: thread.createdAt, updated_at: thread.updatedAt, metadata: thread.metadata, status: langgraphShownThreadStatus(thread),
    ...(Object.hasOwn(thread, "extracted") && thread.extracted !== undefined ? { extracted: thread.extracted as Json } : {})
  };
}

/**
 * The metadata keys Studio's run request holds for something other than the caller's own metadata: `context`, `configurable` and
 * `recursionLimit` carry the run's LangGraph settings (see `runConfig`), `durability` the run's persistence mode. A run's LangGraph
 * `metadata` leaves them out; `configurable` and `context` are not sent back at all (they may hold credentials).
 */
const RUN_SETTING_KEYS: readonly string[] = ["context", "configurable", "recursionLimit", "durability"];
/** The run metadata keys the server answers itself (`graph_id`, `assistant_id`) or never sends (`created_by`): a caller's own key of that name is dropped. */
const RUN_RESERVED_METADATA_KEYS: readonly string[] = ["graph_id", "assistant_id", "created_by"];

/**
 * A Studio run (view or list item) as a LangGraph run; the assistant is the preset it used, else its entry. `metadata` and `kwargs`
 * carry what Studio keeps of the run's request (`request`, a run view's): `metadata` is the graph and assistant ids over the
 * caller's own keys, `kwargs` the run's `input`, its `config.recursion_limit` and its `durability`. What Studio does not keep
 * (`command`, `config.configurable`, `context`, `stream_mode`, `interrupt_before` and `interrupt_after`, `webhook`, `feedback_keys`,
 * `cancel_reason`, `priority`, `created_by`) is not sent; see test/langgraph-sdk-conformance.md.
 */
export function toLangGraphRun(run: Pick<StudioRunView, "id" | "threadId" | "entryId" | "status" | "createdAt" | "updatedAt"> & Partial<StudioRunView>): Json {
  const preset = Object.hasOwn(run, "preset") ? run.preset : undefined;
  const policy = Object.hasOwn(run, "policy") ? run.policy : undefined;
  const request = Object.hasOwn(run, "request") ? run.request : undefined;
  const assistantId = preset?.id ?? run.entryId;
  const own: Json = {};
  for (const [key, value] of Object.entries(request?.metadata ?? {})) {
    if (!RUN_SETTING_KEYS.includes(key) && !RUN_RESERVED_METADATA_KEYS.includes(key)) Object.defineProperty(own, key, { value, enumerable: true, writable: true, configurable: true });
  }
  const recursionLimit = request?.metadata !== undefined && Object.hasOwn(request.metadata, "recursionLimit") ? request.metadata.recursionLimit : undefined;
  const kwargs: Json = {
    ...(request !== undefined && Object.hasOwn(request, "input") && request.input !== undefined ? { input: request.input as Json } : {}),
    ...(typeof recursionLimit === "number" ? { config: { recursion_limit: recursionLimit } } : {}),
    ...(policy === undefined ? {} : { durability: policy.durability })
  };
  // A run with a recorded request answers that request's keys (core's own record metadata, the resume lineage and trace ids, is Omega's, not
  // LangGraph's); a run with none answers the record metadata it has, as before.
  const metadata: Json | undefined = request !== undefined
    ? { ...(run.entryId === null ? {} : { graph_id: run.entryId }), ...(assistantId === null ? {} : { assistant_id: assistantId }), ...own }
    : Object.hasOwn(run, "metadata") && run.metadata !== undefined ? run.metadata : undefined;
  return {
    run_id: run.id, thread_id: run.threadId, assistant_id: assistantId, status: langgraphRunStatus({ status: run.status, policy }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(request === undefined ? {} : { kwargs }),
    created_at: run.createdAt, updated_at: run.updatedAt,
    ...(policy?.multitaskStrategy === undefined || policy.multitaskStrategy === null ? {} : { multitask_strategy: policy.multitaskStrategy })
  };
}

/**
 * A run just created, as the LangGraph run its create answer carries. LangGraph Platform answers a create with the run
 * `pending`; Studio answers at the run's first event, so a `queued` or `running` run is answered `pending` here. Any other
 * status maps as in {@link toLangGraphRun}, which GET run and the run list keep using unchanged.
 */
export function toLangGraphCreatedRun(run: Parameters<typeof toLangGraphRun>[0]): Json {
  const body = toLangGraphRun(run);
  return run.status === "queued" || run.status === "running" ? { ...body, status: "pending" } : body;
}

/**
 * The `Content-Location` of a run: `/threads/{thread_id}/runs/{run_id}` (`/runs/{run_id}` for a stateless run), which the
 * LangGraph SDKs read to fire `on_run_created`. The stream, create and wait answers all use these bytes.
 */
export function langgraphRunLocation(threadId: string | undefined, runId: string): string {
  return threadId === undefined ? `/runs/${encodeURIComponent(runId)}` : `/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}`;
}

/**
 * An entry's implicit assistant (assistant_id == graph_id), or a version of one of its presets (default: the active one).
 * `defaults` is the entry's default preset, which a run that names none applies: the implicit assistant shows its active
 * version's `configurable` and `context`, and nothing else of it (its name, id and metadata stay the entry's own).
 */
export function toLangGraphAssistant({ entry, preset, version, defaults }: {
  readonly entry: Pick<StudioEntry, "id" | "label">; readonly preset?: StudioPreset; readonly version?: number; readonly defaults?: StudioPreset
}): Json {
  if (preset === undefined) {
    const applied = defaults === undefined || !Object.hasOwn(defaults, "versions") ? undefined : defaults.versions.find(candidate => candidate.version === defaults.activeVersion)?.config;
    return { assistant_id: entry.id, graph_id: entry.id, name: entry.label, config: { configurable: applied?.configurable ?? {} }, context: applied?.context ?? {}, metadata: {}, version: 1 };
  }
  const number = version ?? preset.activeVersion;
  const held = Object.hasOwn(preset, "versions") ? preset.versions.find(candidate => candidate.version === number) : undefined;
  const config = held?.config;
  return {
    assistant_id: preset.id, graph_id: preset.entryId, name: preset.name, ...(preset.description === null ? {} : { description: preset.description }),
    config: { configurable: config?.configurable ?? {} }, context: config?.context ?? {}, metadata: config?.metadata ?? {},
    version: number, created_at: held?.createdAt ?? preset.createdAt, updated_at: preset.updatedAt
  };
}

function wireInterrupt(interrupt: StudioLangGraphThreadState["interrupts"][number]): Json {
  return { value: interrupt.value, id: interrupt.id };
}

/** A thread search's `interrupts` answer: {task id: its interrupts} for each native task that has some; {} for no native state. */
export function toLangGraphThreadInterrupts(native: StudioLangGraphThreadState | undefined): Json {
  const out: Json = {};
  // An own property per task id, not assignment: a task id `__proto__` stays a key of the answer instead of setting its prototype.
  for (const task of native?.tasks ?? []) {
    if (task.interrupts.length > 0) Object.defineProperty(out, task.id, { value: task.interrupts.map(wireInterrupt), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function wireTask(task: StudioLangGraphThreadState["tasks"][number]): Json {
  const { id, name, path, error, interrupts, result } = task;
  return { id, name, path, error, interrupts: interrupts.map(wireInterrupt), checkpoint: null, state: null, result };
}

/**
 * The native ThreadState fields the wire sends for a Python LangGraph bridge thread: `values`, `next`, `tasks`, `interrupts`
 * and a `metadata` of only `source`, `step` and `parents` (plus `run_id`). Native checkpoint refs are never sent: Omega's
 * checkpoint id stays the one the client can send back as a cursor, so a subgraph task's own checkpoint ref is sent as null.
 */
function nativeFields(native: StudioLangGraphThreadState, runId: string | null): Json {
  const { source, step, parents } = native.metadata;
  return {
    values: native.values, next: native.next, tasks: native.tasks.map(wireTask), interrupts: native.interrupts.map(wireInterrupt),
    metadata: { ...(source === undefined ? {} : { source }), ...(step === undefined ? {} : { step }), ...(parents === undefined ? {} : { parents }), ...(runId === null ? {} : { run_id: runId }) }
  };
}

/**
 * A run's state as a LangGraph thread state. `values` is Omega's checkpoint state (node outputs), not LangGraph channels,
 * unless `native` (a bridge thread's `StudioThreadState.native`) is given: then its values, next, tasks, interrupts and metadata are sent. A
 * thread with no run that a seed wrote (`state` null, `native` given) answers from the native state alone.
 */
export function toLangGraphState(threadId: string, state: StudioRunState | null, native?: StudioLangGraphThreadState): Json {
  const checkpoint = { thread_id: threadId, checkpoint_ns: "", checkpoint_id: state?.checkpointId ?? null };
  if (native !== undefined) return { ...nativeFields(native, state === null ? null : state.runId), checkpoint, parent_checkpoint: null };
  return {
    values: state?.values ?? {}, next: state?.next ?? [], tasks: [],
    checkpoint,
    metadata: state === null ? {} : { ...(state.superstep === null || state.superstep === undefined ? {} : { step: state.superstep }), run_id: state.runId },
    parent_checkpoint: null
  };
}

/**
 * One history checkpoint as a LangGraph thread state. An item with `native` (a bridge thread) answers from it. `parentId` is the
 * Omega id of the previous checkpoint when the page holds it; it is used for a bridge item only, a native-less item keeps a null parent.
 */
export function toLangGraphCheckpoint(threadId: string, item: StudioCheckpointState, parentId: string | null = null): Json {
  const checkpoint = item.checkpoint;
  const ref = { thread_id: threadId, checkpoint_ns: "", checkpoint_id: checkpoint.id };
  if (item.native !== undefined) {
    return {
      ...nativeFields(item.native, item.runId), checkpoint: ref, created_at: checkpoint.createdAt,
      parent_checkpoint: parentId === null ? null : { thread_id: threadId, checkpoint_ns: "", checkpoint_id: parentId }
    };
  }
  return {
    values: checkpoint.state, next: checkpoint.nextNodeIds, tasks: [],
    checkpoint: ref,
    metadata: { ...(checkpoint.superstep === null || checkpoint.superstep === undefined ? {} : { step: checkpoint.superstep }), run_id: item.runId }, created_at: checkpoint.createdAt, parent_checkpoint: null
  };
}

/** What a stream frame's LangGraph shape needs from its run: the run id (task ids, event run ids) and the thread (checkpoint configs). */
export interface LangGraphFrameContext { readonly runId: string; readonly threadId?: string | undefined }

const RESHAPED_MODES: ReadonlySet<string> = new Set(["custom", "tasks", "checkpoints", "debug", "events"]);

const numberOf = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The fixed text of every wire frame that reports a failed step or run. */
const RUN_FAILED_MESSAGE = "The run failed.";

/**
 * The only error class names a wire frame may carry. A failed step's stored text names its class before the first colon
 * (`TypeError: ...`); that name is sent when it is exactly one of these, and every other text is sent as "RunError".
 */
export const LANGGRAPH_ERROR_CLASSES: readonly string[] = Object.freeze([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "AbortError", "TimeoutError", "ValueError", "KeyError", "RuntimeError"
]);

/** A class name from LANGGRAPH_ERROR_CLASSES read off the start of a stored error text, else "RunError"; no other part of the text is used. */
function errorClassOf(error: unknown): string {
  const name = typeof error === "string" ? /^([A-Za-z]{1,40})(?::|$)/.exec(error)?.[1] : undefined;
  return name !== undefined && LANGGRAPH_ERROR_CLASSES.includes(name) ? name : "RunError";
}

/**
 * A Studio `tasks` datum as LangGraph's TaskPayload (started) or TaskResultPayload (finished, failed); a retry and a waiting step
 * give none (a result for a paused step would be replaced by a second one for the same id on resume; the pause is carried by
 * `values`/`__interrupt__` and the run status). A failed step carries only `error` (a class name from LANGGRAPH_ERROR_CLASSES, else
 * "RunError") and the fixed `message`; the stored error text never reaches a frame.
 */
function langgraphTask(work: Json, context: LangGraphFrameContext): Json | undefined {
  const nodeId = own(work, "nodeId"), phase = own(work, "phase");
  if (!string(nodeId)) return undefined;
  // Not a LangGraph uuid: stable, so a start and its result share it.
  const id = `${context.runId}:${numberOf(own(work, "superstep")) ?? ""}:${nodeId}:${numberOf(own(work, "attempt")) ?? ""}`;
  if (phase === "started") return { id, name: nodeId, input: null, triggers: [] };
  if (phase !== "finished" && phase !== "failed") return undefined;
  const error = own(work, "error");
  const failed = phase === "failed" || string(error);
  return { id, name: nodeId, error: failed ? errorClassOf(error) : null, ...(failed ? { message: RUN_FAILED_MESSAGE } : {}), interrupts: [],
    result: phase === "finished" && own(work, "status") === "succeeded" ? [[nodeId, own(work, "output") ?? null]] : [] };
}

/** A Studio checkpoint (id, superstep, next, values) as LangGraph's CheckpointPayload; null ids and supersteps are omitted. */
function langgraphCheckpoint(checkpointId: unknown, superstep: unknown, next: unknown, values: unknown, ns: unknown, context: LangGraphFrameContext): Json {
  const step = numberOf(superstep);
  return {
    config: { configurable: { ...(context.threadId === undefined ? {} : { thread_id: context.threadId }), checkpoint_ns: Array.isArray(ns) ? ns.join("|") : "", ...(string(checkpointId) ? { checkpoint_id: checkpointId } : {}) } },
    metadata: { source: "loop", ...(step === undefined ? {} : { step }), run_id: context.runId },
    values: values ?? {}, next: Array.isArray(next) ? next : [], parent_config: null, tasks: []
  };
}

/** Whether a checkpoints datum is a Python LangGraph bridge's own checkpoint part (native `config` and `metadata`), not an Omega checkpoint. */
function isNativeCheckpoint(payload: Json): boolean {
  return isObject(own(payload, "config")) && isObject(own(payload, "metadata")) && !Object.hasOwn(payload, "checkpointId");
}

/** A native config's identity as `{thread_id, checkpoint_ns}`: the native checkpoint id stays off the wire (Omega's is the id a client can send back). */
function nativeRef(config: unknown): Json | null {
  if (!isObject(config)) return null;
  const configurable = own(config, "configurable");
  if (!isObject(configurable)) return null;
  const thread = own(configurable, "thread_id"), ns = own(configurable, "checkpoint_ns");
  return { ...(string(thread) ? { thread_id: thread } : {}), checkpoint_ns: typeof ns === "string" ? ns : "" };
}

/** A native task as the wire sends it: LangGraph's own task fields, its `state` config reduced to the thread and namespace (a subgraph task's native checkpoint ids stay off the wire). */
function nativeTask(task: unknown): Json | undefined {
  if (!isObject(task)) return undefined;
  const out: Json = {};
  for (const key of ["id", "name", "path", "error", "interrupts", "result"]) if (Object.hasOwn(task, key)) out[key] = task[key];
  const state = nativeRef(own(task, "state"));
  out.state = state === null ? null : { configurable: state };
  return out;
}

/**
 * A Python bridge run's checkpoint as LangGraph's CheckpointPayload: its own `metadata` (`source`, `step`, `parents`, plus `run_id`),
 * `values`, `next` and `tasks`. The stream's thread names `config`; no native checkpoint id is sent, on `config`, `parent_config` or a task.
 */
function langgraphNativeCheckpoint(payload: Json, context: LangGraphFrameContext): Json {
  const metadata = own(payload, "metadata") as Json;
  const kept: Json = {};
  for (const key of ["source", "step", "parents"]) if (Object.hasOwn(metadata, key)) kept[key] = metadata[key];
  const ref = nativeRef(own(payload, "config"));
  const parent = nativeRef(own(payload, "parent_config"));
  const configurable = (identity: Json | null): Json => ({ configurable: { ...(context.threadId === undefined ? {} : { thread_id: context.threadId }), checkpoint_ns: identity === null ? "" : identity.checkpoint_ns } });
  const tasks = own(payload, "tasks");
  return {
    config: configurable(ref), metadata: { ...kept, run_id: context.runId }, values: own(payload, "values") ?? {},
    next: Array.isArray(own(payload, "next")) ? own(payload, "next") : [], parent_config: parent === null ? null : configurable(parent),
    tasks: Array.isArray(tasks) ? tasks.map(nativeTask).filter(task => task !== undefined) : []
  };
}

/** The bridge message fields a model chunk copies; any other stored field stays off the wire. */
const CHUNK_FIELDS = ["type", "id", "name", "tool_call_chunks"] as const;

/** A stored model piece's chunk: the bridge's own (its text as content) or an AIMessageChunk of the piece's text. */
function langgraphChunk(event: Json, text: string | undefined): Json {
  const metadata = own(event, "metadata"), bridge = isObject(metadata) ? own(metadata, "langgraph") : undefined;
  const message = isObject(bridge) ? own(bridge, "message") : undefined;
  if (isObject(message)) {
    const picked: Json = {};
    for (const key of CHUNK_FIELDS) { const value = own(message, key); if (value !== undefined) picked[key] = value; }
    return { ...picked, content: text ?? "" };
  }
  const call = own(event, "runtimeRunId");
  return { type: "AIMessageChunk", content: text ?? "", ...(string(call) ? { id: call } : {}) };
}

/**
 * A stored event as an astream_events v2 record. Only these kinds map (step start and finish, a model delta, a custom event);
 * every other kind is dropped, and only the fields named here are copied: no other stored field reaches the wire.
 */
function langgraphEvent(event: Json, context: LangGraphFrameContext): Json | undefined {
  const kind = own(event, "kind"), nodeId = own(event, "nodeId");
  const base = { tags: [] as string[], parent_ids: [] as string[] };
  if (kind === "workflow.step.started" && string(nodeId)) {
    const step = numberOf(own(event, "superstep"));
    return { event: "on_chain_start", name: nodeId, run_id: context.runId, ...base, metadata: step === undefined ? {} : { langgraph_step: step }, data: { input: null } };
  }
  if (kind === "workflow.step.finished" && string(nodeId)) {
    const step = own(event, "step");
    if (isObject(step) && own(step, "status") !== "succeeded") return undefined;
    const step2 = numberOf(own(event, "superstep"));
    return { event: "on_chain_end", name: nodeId, run_id: context.runId, ...base, metadata: step2 === undefined ? {} : { langgraph_step: step2 },
      data: { output: (isObject(step) ? own(step, "output") : undefined) ?? own(event, "output") ?? null } };
  }
  if (kind === "workflow.model.stream") {
    const stream = own(event, "modelStream");
    if (!isObject(stream) || own(stream, "kind") === "model.stream.retracted" || (own(stream, "kind") !== "model.stream.delta" && !string(own(stream, "text")))) return undefined;
    const text = own(stream, "text"), model = own(event, "model"), call = own(event, "runtimeRunId"), turn = numberOf(own(event, "turn"));
    return { event: "on_chat_model_stream", name: string(model) ? model : "model", run_id: string(call) ? call : context.runId, ...base,
      metadata: { ...(string(nodeId) ? { langgraph_node: nodeId } : {}), ...(turn === undefined ? {} : { langgraph_step: turn }) },
      data: { chunk: langgraphChunk(event, typeof text === "string" ? text : undefined) } };
  }
  if (kind === "studio.custom") {
    const metadata = own(event, "metadata"), name = isObject(metadata) ? own(metadata, "name") : undefined;
    if (!string(name)) return undefined;
    return { event: "on_custom_event", name, run_id: context.runId, ...base, metadata: {}, data: isObject(metadata) ? own(metadata, "data") ?? null : null };
  }
  return undefined;
}

/** What `reshape` returns to leave a datum as Studio sent it; a plain `null` is a real LangGraph value (a null stream writer value). */
const PASS_THROUGH = Symbol("pass-through");

/**
 * The LangGraph shape of one non-values stream datum, `undefined` to drop it, or `PASS_THROUGH` to leave it as Studio sent it (a mode
 * this does not reshape). `custom` from a bridge graph's stream writer (`name: "langgraph"`) is the raw value; any other name stays
 * `{name, data}`. Ids and checkpoint configs come from `context`.
 */
function reshape(mode: string, payload: unknown, ns: unknown, context: LangGraphFrameContext): unknown {
  if (!isObject(payload)) return PASS_THROUGH;
  switch (mode) {
    case "custom": return own(payload, "name") === "langgraph" ? own(payload, "data") ?? null : PASS_THROUGH;
    // A Python LangGraph bridge sends LangGraph's own task and debug payloads (a task named by `name`, a debug datum with a `payload`): they are already the wire shape.
    case "tasks": return !string(own(payload, "nodeId")) && string(own(payload, "name")) ? PASS_THROUGH : langgraphTask(payload, context);
    case "checkpoints": return isNativeCheckpoint(payload) ? langgraphNativeCheckpoint(payload, context) : langgraphCheckpoint(own(payload, "checkpointId"), own(payload, "superstep"), own(payload, "next"), own(payload, "values"), ns, context);
    case "events": return langgraphEvent(payload, context);
    case "debug": {
      const type = own(payload, "type");
      if (isObject(own(payload, "payload")) && !Object.hasOwn(payload, "checkpoint") && !Object.hasOwn(payload, "nodeId")) {
        // A bridge run's own debug part is already the wire shape; a checkpoint part gains `checkpoint` and `parent_checkpoint`
        // from its own configs (thread and namespace only: its configs hold the native checkpoint id, which is not re-sent).
        const inner = own(payload, "payload") as Json;
        if (type !== "checkpoint" || !isObject(own(inner, "config"))) return PASS_THROUGH;
        // config, parent_config and each task's state keep the thread and namespace only: the native checkpoint id and checkpoint_map stay off the wire.
        const tasks = own(inner, "tasks");
        const refs = { checkpoint: nativeRef(own(inner, "config")), parent_checkpoint: nativeRef(own(inner, "parent_config")) };
        const configOf = (ref: Json | null): Json | null => ref === null ? null : { configurable: ref };
        return { ...payload, payload: { ...inner, config: configOf(refs.checkpoint),
          ...(Object.hasOwn(inner, "parent_config") ? { parent_config: configOf(refs.parent_checkpoint) } : {}),
          ...(Array.isArray(tasks) ? { tasks: tasks.map(nativeTask).filter(task => task !== undefined) } : {}), ...refs } };
      }
      if (type === "checkpoint") {
        const checkpoint = own(payload, "checkpoint");
        if (!isObject(checkpoint)) return undefined;
        const step = numberOf(own(checkpoint, "superstep"));
        const shaped = langgraphCheckpoint(own(checkpoint, "id"), own(checkpoint, "superstep"), own(checkpoint, "nextNodeIds"), own(checkpoint, "state"), ns, context);
        return { type, ...(step === undefined ? {} : { step }), payload: { ...shaped, checkpoint: (shaped.config as Json).configurable, parent_checkpoint: null } };
      }
      if (type === "task" || type === "task_result") {
        const task = langgraphTask(payload, context);
        if (task === undefined) return undefined;
        const event = own(payload, "event"), timestamp = isObject(event) ? own(event, "timestamp") : undefined, step = numberOf(own(payload, "superstep"));
        return { type, ...(step === undefined ? {} : { step }), ...(string(timestamp) ? { timestamp } : {}), payload: task };
      }
      return undefined;
    }
    default: return PASS_THROUGH;
  }
}

const sse = (id: string | undefined, name: string, data: unknown) => `${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data ?? null)}\n\n`;

/**
 * A translator of one stream's Studio SSE frames into LangGraph SSE text ("" to drop a frame): mode frames keep their id;
 * `studio.end` becomes an error frame when the run failed and nothing otherwise (no closing frame). It owns the per-stream state a Studio `messages` piece needs: LangGraph's
 * `messages` mode sends `messages/metadata` once per message id, then `messages/partial` with the content accumulated so
 * far (and `messages/complete` for a whole bridge message). A retracted piece sends nothing and restarts its id's
 * accumulation. With a `context`, `custom`, `tasks`, `checkpoints`, `debug` and `events` data take LangGraph's shapes (see the README); without
 * one they pass through as Studio sent them. `messages-tuple` stays `event: messages` with the pair. The SSE `id:` rides the partial or complete frame only.
 * A stream resumed with Last-Event-ID accumulates from the resume point only.
 */
export function createLangGraphFrameTranslator(context?: LangGraphFrameContext, threadCursor?: string | null): (event: string, data: string, id: string | undefined) => string {
  let lastThreadId = threadCursor;
  const projected = (out: string, id: string | undefined) => {
    if (lastThreadId !== undefined && id !== undefined && out !== "") lastThreadId = id;
    return out;
  };
  const accumulated = new Map<string, string>();
  const chunks = new Map<string, ChunkState>();
  const announced = new Set<string>();
  return (event, data, id) => {
    let value: unknown;
    try { value = JSON.parse(data); } catch { return ""; }
    if (event === "studio.replayed") {
      const threadId = isObject(value) ? own(value, "threadId") : undefined;
      return lastThreadId !== undefined && typeof threadId === "string"
        ? sse(undefined, event, { kind: event, runId: null, threadId, lastEventId: lastThreadId }) : "";
    }
    if (event === "studio.error") {
      return `event: error\ndata: ${JSON.stringify({ error: "RunError", message: "The run stream failed." })}\n\n`;
    }
    // langgraph-api sends no closing frame: a stream ends when it closes, after a failed run's error frame.
    if (event === "studio.end") {
      const failed = isObject(value) && own(value, "status") === "failed";
      return failed ? `event: error\ndata: ${JSON.stringify({ error: "RunError", message: RUN_FAILED_MESSAGE })}\n\n` : "";
    }
    if (!isObject(value) || !Object.hasOwn(value, "mode")) return "";
    const ns = own(value, "ns");
    const payload = own(value, "data");
    const suffix = Array.isArray(ns) && ns.length > 0 ? `|${ns.join("|")}` : "";
    // Studio's `messages-tuple` frame already carries the pair; LangGraph names that stream `messages`.
    const name = `${event === "messages-tuple" ? "messages" : event}${suffix}`;
    if (event === "messages" && isObject(payload)) return projected(messagesFrames(payload, suffix, id, accumulated, announced, chunks), id);
    if (context !== undefined && RESHAPED_MODES.has(event)) {
      const shaped = reshape(event, payload, ns, context);
      if (shaped === undefined) return "";
      if (shaped !== PASS_THROUGH) return sse(id, name, shaped);
    }
    const mapped = event === "values" && isObject(payload) && Object.hasOwn(payload, "values") ? payload.values : payload;
    return projected(sse(id, name, mapped), id);
  };
}

function messagesFrames(piece: Json, suffix: string, id: string | undefined, accumulated: Map<string, string>, announced: Set<string>, chunks: Map<string, ChunkState>): string {
  const nodeId = own(piece, "nodeId"), turn = own(piece, "turn"), model = own(piece, "model");
  const message = own(piece, "message");
  const bridge = isObject(message) ? message : undefined;
  const callId = own(piece, "callId");
  const key = (bridge !== undefined && string(own(bridge, "id")) ? own(bridge, "id") : string(callId) ? callId : `omega-${string(nodeId) ? nodeId : ""}-${typeof turn === "number" ? turn : 0}`) as string;
  if (own(piece, "retracted") === true) { accumulated.set(key, ""); chunks.delete(key); return ""; }
  let out = "";
  if (!announced.has(key)) {
    announced.add(key);
    const given = own(piece, "metadata");
    const metadata = isObject(given) ? given : {
      ...(string(nodeId) ? { langgraph_node: nodeId } : {}), ...(string(model) ? { ls_model_name: model } : {}), ...(typeof turn === "number" ? { langgraph_step: turn } : {})
    };
    out += sse(undefined, `messages/metadata${suffix}`, { [key]: { metadata } });
  }
  const text = typeof own(piece, "text") === "string" ? own(piece, "text") as string : "";
  const type = bridge !== undefined ? own(bridge, "type") : undefined;
  if (bridge !== undefined && typeof type === "string" && !type.endsWith("Chunk")) {
    // A whole message: LangGraph's own fields for it, from an allowlist, with the accepted text (or the block list) as its content.
    accumulated.set(key, text);
    const blocks = own(bridge, "content");
    return out + sse(id, `messages/complete${suffix}`, [completeOf(bridge, key, type, Array.isArray(blocks) ? blocks : text)]);
  }
  const content = `${accumulated.get(key) ?? ""}${text}`;
  accumulated.set(key, content);
  if (bridge !== undefined) {
    // A chunk of a bridge message: the sum of its chunks so far, with its tool calls, as langgraph-api sends it.
    let state = chunks.get(key);
    if (state === undefined) { state = newChunkState(key); chunks.set(key, state); }
    addChunk(state, bridge, text);
    return out + sse(id, `messages/partial${suffix}`, [partialOf(state)]);
  }
  return out + sse(id, `messages/partial${suffix}`, [{ type: "ai", content, id: key }]);
}

/** One Studio SSE frame as LangGraph SSE text ("" to drop it), with no state between frames; a stream uses {@link createLangGraphFrameTranslator}. */
export function toLangGraphFrame(event: string, data: string, id: string | undefined): string {
  return createLangGraphFrameTranslator()(event, data, id);
}


// ── Crons and the store  ───────────────────────────────────────────────────────────────────

/** The LangGraph cron body fields this server carries; the rest of LangGraph's are accepted only empty (or refused, noted per field). */
const CRON_CREATE_KEYS = ["assistant_id", "schedule", "timezone", "input", "metadata", "webhook", "multitask_strategy", "durability", "on_run_completed",
  "enabled", "end_time", "config", "context", "checkpoint_during", "interrupt_before", "interrupt_after", "stream_mode", "stream_subgraphs", "stream_resumable"];
/** Fields Studio's cron does not hold: accepted only absent, null, false or empty. */
const CRON_NOT_CARRIED = ["checkpoint_during", "interrupt_before", "interrupt_after", "stream_mode", "stream_subgraphs", "stream_resumable"];

/** A cron's `end_time` as Studio's ISO `endTime`: a string Studio's own parser accepts, or absent (null). */
function cronEndTime(request: Json): string | null | undefined {
  const endTime = own(request, "end_time");
  if (endTime === undefined) return undefined;
  if (endTime === null) return null;
  if (!string(endTime) || Number.isNaN(Date.parse(endTime as string))) throw new LangGraphRequestError();
  return endTime as string;
}

/**
 * A cron's LangGraph `config` and `context` as Studio's cron `config` (only `configurable`) and `context`, checked as a run body's are:
 * `tags`, `run_name` and `config.metadata` are validated and dropped, a foreign thread id or checkpoint in `configurable` is refused,
 * and a `recursion_limit` is refused (a cron has no carrier for it). `settings` is set when either is non-empty: the entry must then be a
 * Python LangGraph bridge entry, as for a run.
 */
function cronSettings(request: Json): { readonly config?: Json; readonly context?: Json; readonly settings: boolean } {
  const scratch: Json = {};
  const checked = runConfig(request, scratch, undefined);
  if (checked.recursionLimit !== undefined) throw new LangGraphRequestError();
  const metadata = (scratch.metadata ?? {}) as Json;
  const configurable = own(metadata, "configurable"), context = own(metadata, "context");
  return {
    settings: checked.settings,
    ...(isObject(configurable) ? { config: { configurable } } : {}), ...(isObject(context) ? { context } : {})
  };
}

/**
 * POST /runs/crons and POST /threads/{id}/runs/crons as a Studio cron create. `assistant_id` is returned apart: the mount resolves
 * it to Studio's `entry` and `preset` per id. `on_run_completed` (stateless crons only) starts each firing on a new thread, as Studio's
 * `newThread`; `enabled: false` creates the cron paused; `end_time` is Studio's `endTime`; `config.configurable` and `context` are carried
 * (`settings`: the mount requires a Python LangGraph bridge entry); `input` defaults to null.
 */
export function fromLangGraphCronCreate(value: unknown, onThread: boolean): { readonly assistantId: string; readonly body: Json; readonly settings?: true } {
  const request = body(value, CRON_CREATE_KEYS);
  const assistantId = own(request, "assistant_id");
  if (!string(assistantId) || !string(own(request, "schedule")) || CRON_NOT_CARRIED.some(key => !empty(own(request, key)))) throw new LangGraphRequestError();
  const enabled = own(request, "enabled");
  if (enabled !== undefined && enabled !== null && typeof enabled !== "boolean") throw new LangGraphRequestError();
  const out: Json = { schedule: own(request, "schedule"), input: own(request, "input") ?? null };
  if (enabled === false) out.paused = true;
  const endTime = cronEndTime(request);
  if (typeof endTime === "string") out.endTime = endTime;
  const carried = cronSettings(request);
  if (carried.config !== undefined) out.config = carried.config;
  if (carried.context !== undefined) out.context = carried.context;
  copy(out, request, "timezone", "timezone", string);
  copy(out, request, "metadata", "metadata", isObject);
  copy(out, request, "webhook", "webhook", string);
  copy(out, request, "multitask_strategy", "multitaskStrategy", oneOf("reject", "enqueue", "interrupt", "rollback"));
  copy(out, request, "durability", "durability", oneOf("sync", "exit", "async"));
  const completed = own(request, "on_run_completed");
  if (completed !== undefined && completed !== null) {
    if (onThread || (completed !== "keep" && completed !== "delete")) throw new LangGraphRequestError();
    out.newThread = true;
    out.onRunCompleted = completed;
  }
  return { assistantId: assistantId as string, body: out, ...(carried.settings ? { settings: true as const } : {}) };
}

/** The LangGraph cron fields a search `select` may name and this server carries (`toLangGraphCron` maps each). */
const CRON_SELECT_FIELDS = ["cron_id", "assistant_id", "thread_id", "end_time", "schedule", "timezone", "created_at", "updated_at", "next_run_date",
  "metadata", "on_run_completed", "enabled"];
/** SDK `CronSelectField` names this server does not carry: the run's payload and the owning user. */
const CRON_SELECT_NOT_CARRIED = ["payload", "user_id", "now"];
/** What a cron search asks Studio for: every view field `toLangGraphCron` maps, plus `metadata` and `updatedAt`. */
const STUDIO_CRON_SELECT = Object.freeze(["id", "entry", "threadId", "schedule", "timezone", "endTime", "createdAt", "updatedAt", "nextRunAt", "paused", "onRunCompleted", "metadata"]);
const CRON_SORTS: Readonly<Record<string, string>> = { created_at: "createdAt", next_run_date: "nextRunAt" };

/**
 * POST /runs/crons/search (`mode: "search"`) or /count as the Studio filter body. `assistant_id` is returned apart (the mount resolves it
 * to an entry, and refuses a preset id: the cron view cannot tell presets of one entry apart); `thread_id` and `enabled` (the
 * negation of `paused`) pass; `sort_by` takes created_at or next_run_date; `limit` is 1 to 100 (default 10).
 */
export function fromLangGraphCronSearch(value: unknown, mode: "search" | "count"): { readonly assistantId?: string; readonly body: Json; readonly select?: readonly string[] } {
  const request = body(value ?? {}, mode === "search"
    ? ["assistant_id", "thread_id", "enabled", "limit", "offset", "sort_by", "sort_order", "select"] : ["assistant_id", "thread_id"]);
  const named = own(request, "select");
  // A field Omega does not carry is refused with a named reason; a list that names only carried fields is applied by the mount.
  let select: string[] | undefined;
  if (!empty(named)) {
    if (!Array.isArray(named) || !named.every(field => typeof field === "string")) throw new LangGraphRequestError();
    const missing = (named as string[]).find(field => !CRON_SELECT_FIELDS.includes(field));
    if (missing !== undefined) throw new LangGraphRequestError(CRON_SELECT_NOT_CARRIED.includes(missing)
      ? `select names ${missing}, a field this server does not carry on a cron.` : "select names a field a cron does not have.");
    select = [...new Set(named as string[])];
  }
  const out: Json = {};
  if (mode === "search") out.select = STUDIO_CRON_SELECT;
  copy(out, request, "thread_id", "threadId", string);
  copy(out, request, "enabled", "paused", value => typeof value === "boolean", enabled => !enabled);
  if (mode === "search") {
    copy(out, request, "limit", "limit", limit => Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 100);
    copy(out, request, "offset", "offset", offset => Number.isInteger(offset) && (offset as number) >= 0);
    copy(out, request, "sort_by", "sortBy", oneOf(...Object.keys(CRON_SORTS)), sort => CRON_SORTS[sort as string]);
    copy(out, request, "sort_order", "sortOrder", oneOf("asc", "desc"));
  }
  const assistantId = own(request, "assistant_id");
  if (assistantId !== undefined && assistantId !== null && !string(assistantId)) throw new LangGraphRequestError();
  return { ...(typeof assistantId === "string" ? { assistantId } : {}), body: out, ...(select === undefined ? {} : { select }) };
}

/**
 * PATCH /runs/crons/{id} as a Studio cron update: schedule, timezone, input, metadata, `enabled` as `paused` (negated), `end_time` as
 * `endTime` (null is LangGraph's "unchanged"), and `config.configurable` and `context` (the mount requires the cron's entry to be a
 * Python LangGraph bridge entry when either is set). Any other LangGraph field (webhook, on_run_completed, interrupts) is accepted
 * only empty; an update that changes nothing is refused.
 */
export function fromLangGraphCronUpdate(value: unknown): Json {
  const request = body(value, ["schedule", "timezone", "input", "metadata", "enabled", "webhook", "on_run_completed", "end_time", "config", "context",
    "interrupt_before", "interrupt_after", "stream_mode", "stream_subgraphs", "stream_resumable", "checkpoint_during", "multitask_strategy", "durability"]);
  if (["webhook", "on_run_completed", "multitask_strategy", "durability", ...CRON_NOT_CARRIED].some(key => !empty(own(request, key)))) throw new LangGraphRequestError();
  const out: Json = {};
  copy(out, request, "schedule", "schedule", string);
  copy(out, request, "timezone", "timezone", string);
  if (Object.hasOwn(request, "input") && request.input !== null) out.input = request.input;
  copy(out, request, "metadata", "metadata", isObject);
  copy(out, request, "enabled", "paused", value => typeof value === "boolean", enabled => !enabled);
  const endTime = cronEndTime(request);
  if (typeof endTime === "string") out.endTime = endTime;
  const carried = cronSettings(request);
  if (carried.config !== undefined) out.config = carried.config;
  if (carried.context !== undefined) out.context = carried.context;
  if (Object.keys(out).length === 0) throw new LangGraphRequestError();
  return out;
}

/**
 * A Studio cron view as a LangGraph cron. The view never holds the run's input, so `payload` is omitted. `metadata` and `updated_at` come
 * from a search (its select names them); an answer that lacks them gives `updated_at` as `created_at` and no `metadata`.
 * `end_time` is null when the cron has none, as the reference sends it.
 */
export function toLangGraphCron(view: Json): Json {
  const text = (key: string) => { const value = own(view, key); return typeof value === "string" ? value : undefined; };
  const metadata = own(view, "metadata");
  return {
    cron_id: text("id"), assistant_id: text("entry"), thread_id: own(view, "threadId") ?? null, schedule: text("schedule"),
    ...(text("timezone") === undefined ? {} : { timezone: text("timezone") }),
    end_time: text("endTime") ?? null,
    ...(text("createdAt") === undefined ? {} : { created_at: text("createdAt"), updated_at: text("updatedAt") ?? text("createdAt") }),
    ...(isObject(metadata) ? { metadata } : {}),
    next_run_date: own(view, "nextRunAt") ?? null, enabled: own(view, "paused") !== true,
    // Only a stateless cron that starts each firing on a new thread carries this; never invented for a thread cron.
    ...(own(view, "onRunCompleted") === "keep" || own(view, "onRunCompleted") === "delete" ? { on_run_completed: own(view, "onRunCompleted") } : {})
  };
}

/** A cron projected onto a search's `select` (a field the cron lacks is left out). */
export function projectLangGraphCron(cron: Json, select: readonly string[] | undefined): Json {
  if (select === undefined) return cron;
  const out: Json = {};
  for (const field of select) if (Object.hasOwn(cron, field)) out[field] = cron[field];
  return out;
}

/** LangGraph's dotted store namespace query value (`a.b`) as the JSON array Studio's store reads. */
function namespaceQuery(value: unknown): string {
  if (!string(value)) throw new LangGraphRequestError();
  return JSON.stringify((value as string).split("."));
}
const namespaceArray = (value: unknown) => Array.isArray(value) && value.length <= 8 && value.every(string);

/** GET /store/items?namespace=a.b&key=k[&refresh_ttl=] as Studio's store query. */
export function fromLangGraphStoreGet(params: URLSearchParams): string {
  if ([...params.keys()].some(key => !["namespace", "key", "refresh_ttl"].includes(key)) || params.getAll("namespace").length !== 1 || params.getAll("key").length !== 1) {
    throw new LangGraphRequestError();
  }
  const refresh = params.get("refresh_ttl");
  if (refresh !== null && !["true", "false"].includes(refresh)) throw new LangGraphRequestError();
  return new URLSearchParams({ namespace: namespaceQuery(params.get("namespace")), key: params.get("key")!, ...(refresh === null ? {} : { refresh_ttl: refresh }) }).toString();
}

/** DELETE /store/items' body `{namespace, key}` as Studio's store query. */
export function fromLangGraphStoreDelete(value: unknown): string {
  const request = body(value, ["namespace", "key"]);
  const namespace = own(request, "namespace");
  if (!namespaceArray(namespace) || !string(own(request, "key"))) throw new LangGraphRequestError();
  return new URLSearchParams({ namespace: JSON.stringify(namespace), key: own(request, "key") as string }).toString();
}

/** PUT /store/items' body as Studio's: `ttl` (minutes, may be fractional) becomes whole `ttlSeconds`; `index` passes (null, false or field names). */
export function fromLangGraphStorePut(value: unknown): Json {
  const request = body(value, ["namespace", "key", "value", "index", "ttl"]);
  if (!namespaceArray(own(request, "namespace")) || !string(own(request, "key")) || !isObject(own(request, "value"))) throw new LangGraphRequestError();
  const out: Json = { namespace: own(request, "namespace"), key: own(request, "key"), value: own(request, "value") };
  const index = own(request, "index");
  if (index !== undefined && index !== null) { if (index !== false && !strings(index)) throw new LangGraphRequestError(); out.index = index; }
  copy(out, request, "ttl", "ttlSeconds", ttl => typeof ttl === "number" && Number.isFinite(ttl) && ttl > 0 && Math.round(ttl * 60) <= 31_536_000,
    ttl => Math.max(1, Math.round((ttl as number) * 60)));
  return out;
}

/** POST /store/items/search's body as Studio's: `namespace_prefix`, `filter`, `query`, `limit`, `offset` and `refresh_ttl` carry over by name. */
export function fromLangGraphStoreSearch(value: unknown): Json {
  const request = body(value ?? {}, ["namespace_prefix", "filter", "query", "limit", "offset", "refresh_ttl"]);
  const out: Json = {};
  const prefix = own(request, "namespace_prefix");
  out.namespace_prefix = prefix === undefined || prefix === null ? [] : prefix;
  if (!namespaceArray(out.namespace_prefix)) throw new LangGraphRequestError();
  copy(out, request, "filter", "filter", isObject);
  copy(out, request, "query", "query", value => typeof value === "string");
  copy(out, request, "limit", "limit", limit => Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 100);
  copy(out, request, "offset", "offset", offset => Number.isInteger(offset) && (offset as number) >= 0);
  copy(out, request, "refresh_ttl", "refresh_ttl", value => typeof value === "boolean");
  return out;
}

/** POST /store/namespaces' body as Studio's (`prefix`, `suffix`, `max_depth`, `limit`, `offset`). */
export function fromLangGraphStoreNamespaces(value: unknown): Json {
  const request = body(value ?? {}, ["prefix", "suffix", "max_depth", "limit", "offset"]);
  const out: Json = {};
  for (const key of ["prefix", "suffix"]) copy(out, request, key, key, namespaceArray);
  copy(out, request, "max_depth", "max_depth", depth => Number.isInteger(depth) && (depth as number) >= 1 && (depth as number) <= 8);
  copy(out, request, "limit", "limit", limit => Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 100);
  copy(out, request, "offset", "offset", offset => Number.isInteger(offset) && (offset as number) >= 0);
  return out;
}

/** A Studio store item as LangGraph's Item: its expiry is not part of the shape. */
export function toLangGraphStoreItem(item: Json): Json {
  return { namespace: own(item, "namespace"), key: own(item, "key"), value: own(item, "value"), created_at: own(item, "created_at") ?? null, updated_at: own(item, "updated_at") ?? null };
}

/** A LangGraph Send as Studio carries it: run `node` next with `input` as its state. */
export interface LangGraphSend { readonly node: string; readonly input: unknown }
/** One `goto` target: a node name or a Send. */
export type LangGraphGoto = string | LangGraphSend;
/** One `[key, value]` update pair, as LangGraph's `(key, value)` tuple reads in JSON. */
export type LangGraphUpdatePair = readonly [string, unknown];
/** The most update pairs a command carries: Studio's run command names at most 100 state channels. */
const COMMAND_UPDATE_PAIRS_MAX = 100;

/** An update as `[key, value]` pairs: at most 100 two-item lists, each with a non-empty key. */
function isUpdatePairs(value: unknown): value is readonly LangGraphUpdatePair[] {
  return Array.isArray(value) && value.length <= COMMAND_UPDATE_PAIRS_MAX
    && value.every(pair => Array.isArray(pair) && pair.length === 2 && string(pair[0]));
}

/**
 * A goto target as Studio's: a node name, or a Send written `{node, input}` (langgraph_sdk's Send) or `{node, arg}` (langgraph's
 * Send object) as `{node, input}`. Undefined for anything else: an empty name, a Send with both or neither of `input` and `arg`,
 * or another key.
 */
function gotoTarget(value: unknown): LangGraphGoto | undefined {
  if (string(value)) return value as string;
  if (!isObject(value) || !string(own(value, "node"))) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !(keys.includes("input") || keys.includes("arg"))) return undefined;
  return { node: own(value, "node") as string, input: own(value, keys.includes("input") ? "input" : "arg") ?? null };
}

/** A command's `goto` (a target, or a non-empty list of them) as Studio's; undefined when any target is not one. */
function langgraphGoto(value: unknown): LangGraphGoto | readonly LangGraphGoto[] | undefined {
  if (!Array.isArray(value)) return gotoTarget(value);
  const targets = value.map(gotoTarget);
  return targets.length > 0 && targets.every(target => target !== undefined) ? targets as LangGraphGoto[] : undefined;
}

/**
 * The subgraph namespace of an update_state checkpoint config: a non-empty `checkpoint_ns` of at most 1024 characters (Studio's
 * `checkpointNs` bound); undefined for the root namespace, and for a value that is not one.
 */
function stateUpdateNamespace(value: unknown): string | undefined {
  const namespace = isObject(value) ? own(value, "checkpoint_ns") : undefined;
  return typeof namespace === "string" && namespace !== "" && namespace.length <= 1024 ? namespace : undefined;
}

// Declared last so the lines above keep their numbers (docs cite them).
/** The fewest listed runs a filtered run list reads in its first round (see langgraphFilteredRunPage). */
export const RUN_PAGE_READ_CHUNK = 25;
/** How much larger each later round's floor is than the one before (25, 100, 400): a status no row has reads 200 rows in 3 rounds, not 8. */
const RUN_PAGE_READ_GROWTH = 4;
/**
 * The page of a run list whose status the mount filters itself (langgraphRunListPostFilter), reading the listed rows in order
 * and only until the page is full. A row's LangGraph status is the status its own read answers (`read`), as when every row is
 * read at once, so the page is the same: the rows whose read has `filter.status`, in list order, from `offset` up to
 * `offset + limit`. A filter with no status (a run list has one only with `limit` 0) keeps every row read.
 *
 * - A page with `limit` 0 reads no row.
 * - Rows are read in rounds, each round at once: what the page still needs, and at least RUN_PAGE_READ_CHUNK rows in the
 *   first round, then RUN_PAGE_READ_GROWTH times the previous floor (25, 100, 400).
 * - Rows after the round that fills the page are never read, so a thread with no more than RUN_PAGE_READ_CHUNK (or
 *   `offset + limit`) listed rows reads them all, and a status no row has reads every row.
 * - A run list is never sorted by the mount: a filter with `sort` (a thread search's) is refused.
 */
export async function langgraphFilteredRunPage<R>(rows: readonly R[], filter: LangGraphPostFilter, read: (row: R) => Promise<Json>): Promise<readonly Json[]> {
  if (Object.hasOwn(filter, "sort") && filter.sort !== undefined) throw new TypeError("A run list page is not sorted");
  if (filter.limit <= 0) return [];
  const status = Object.hasOwn(filter, "status") ? filter.status : undefined;
  const need = filter.offset + filter.limit;
  const matched: Json[] = [];
  for (let next = 0, floor = RUN_PAGE_READ_CHUNK; next < rows.length && matched.length < need; floor *= RUN_PAGE_READ_GROWTH) {
    const round = rows.slice(next, next + Math.max(need - matched.length, floor));
    next += round.length;
    for (const item of await Promise.all(round.map(read))) {
      if (status === undefined || Object.hasOwn(item, "status") && item.status === status) matched.push(item);
    }
  }
  return matched.slice(filter.offset, need);
}
