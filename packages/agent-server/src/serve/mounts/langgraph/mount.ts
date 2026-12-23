// The LangGraph-wire mount (gwcv2 S1; GET /ok and GET /info are public probes, see README): an unmodified LangGraph client (langgraph_sdk, @langchain/langgraph-sdk,
// RemoteGraph, agent-chat-ui) works against `omega serve` for the operations its exact allowlist names
// (translate.ts). It is a translation layer over the Studio routes: the front server admits each request as the
// Studio operation it maps to (origin policy, authentication, the auth action table with its stamps and scopes,
// per-user Idempotency-Key scoping), and this mount forwards it to Studio over the private upstream and turns
// the answer into LangGraph's shape. It adds no run semantics, no storage and no resource or action. Every other
// Studio read it makes (presets, entries, a run's thread, a run's state) is authorized as its own operation first.

import { createHash, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { STATUS_CODES, type IncomingMessage, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { carriesMcpServers, parseThreadEventId, STUDIO_DEFAULT_MAX_BODY_BYTES, STUDIO_MCP_SERVERS_REFUSAL, studioTokenFromAuthorization, threadEventId } from "@omega/studio-protocol";
import type { StudioCheckpointState, StudioEntry, StudioEntryList, StudioPreset, StudioPresetCatalog, StudioRunListItem, StudioRunListPage, StudioRunState, StudioRunView, StudioThread, StudioThreadList, StudioThreadState, StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import { forwardRequest, originalIdempotencyKeys } from "../../proxy.js";
import { ensureLangGraphRequestId } from "./request-id.js";
import { createThreadStreamReplay, createThreadStreamTranslator, fromEventStreamRequest, fromProtocolCommand, isThreadStreamWebSocketPath, noteCommandRun, protocolSse, THREAD_STREAM_UPSTREAM_QUERY, THREAD_STREAM_WEBSOCKET_REFUSAL, type ProtocolCommand, type ThreadStreamFilter } from "./thread-stream.js";
import { langgraphOpenApiDocument } from "./openapi.js";
import { forwardTraceContext, receiptActor } from "../studio.js";
import { ASK_PRINCIPAL_HEADER, serveAskPrincipals } from "../../ask-principal.js";
import type { ServeMount, ServeMountContext } from "../types.js";
import {
  fromLangGraphAssistantCount, fromLangGraphAssistantCreate, fromLangGraphAssistantPatch, fromLangGraphAssistantSearch, fromLangGraphGraphQuery, fromLangGraphLatest, fromLangGraphSubgraphsQuery, fromLangGraphVersionsQuery,
  toLangGraphGraph, toLangGraphSchemas, toLangGraphSubgraphs, fromLangGraphBatchBody, fromLangGraphCancel, fromLangGraphCancelMany, fromLangGraphHistory, fromLangGraphJoinStream, fromLangGraphThreadJoinStream, fromLangGraphRunBody, fromLangGraphRunList,
  fromLangGraphStateAt, fromLangGraphStateCheckpoint, fromLangGraphStateUpdate, fromLangGraphThreadCopy, fromLangGraphThreadCount, fromLangGraphThreadCreateSeed, fromLangGraphThreadPrune, fromLangGraphThreadSearch, fromLangGraphThreadUpdate, isLangGraphPath, LANGGRAPH_INFO, LangGraphRequestError, LANGGRAPH_ERROR_DETAILS, langgraphErrorDetail, langgraphSubjectId, langgraphFilteredRunPage, langgraphRunListPostFilter, langgraphStateUpdateRefusal, langgraphThreadSearchPostFilter, langgraphThreadSearchSelect,
  langgraphRunStatus, matchLangGraphRoute, searchLangGraphAssistants, toLangGraphAssistant, toLangGraphCheckpoint, createLangGraphFrameTranslator, toLangGraphRun, toLangGraphCreatedRun, langgraphRunLocation, toLangGraphState, toLangGraphThreadInterrupts,
  fromLangGraphCronCreate, fromLangGraphCronSearch, fromLangGraphCronUpdate, fromLangGraphStoreDelete, fromLangGraphStoreGet, fromLangGraphStoreNamespaces,
  fromLangGraphStorePut, fromLangGraphStoreSearch, toLangGraphCron, projectLangGraphCron, toLangGraphStoreItem,
  toLangGraphThread, langgraphHistoryRows, nativeCheckpointIdOf, type LangGraphAssistantSearch, type LangGraphCommand, type LangGraphErrorHint, type LangGraphPostFilter, type LangGraphThreadSeed
} from "./translate.js";

/** Whether `value` stays one URL path segment: the URL parser drops an empty one, "." and "..". */
const isPathSegment = (value: string): boolean => value !== "" && value !== "." && value !== "..";

/** The most further Studio pages one history answer reads to fill the client's limit past markers and twin rows. */
const HISTORY_EXTRA_READS = 8;
/** The Studio rows one read of an addressed checkpoint's parent asks for: enough for a twin or two and a marker. */
const PARENT_PAGE_LIMIT = 8;
/** The Studio rows one read of a history cursor's own row asks for (Studio's largest history page). */
const HISTORY_CURSOR_PAGE = 200;
/**
 * The most answered native checkpoints one history cursor lookup tries to rule out with a checkpoint read once its first page misses the
 * cursor (each costs one Studio call, wasted when it cannot rule the native out); with more, the lookup reads on as before.
 */
const HISTORY_CURSOR_RULE_OUT_READS = 1;

type Match = NonNullable<ReturnType<typeof matchLangGraphRoute>>;
type Json = Record<string, unknown>;

/** What the front's LangGraph admission read and translated for one request (only this mount reads it). */
export interface LangGraphAdmission {
  readonly match: Match;
  /** The Studio query the LangGraph body or query translates to ("" for none). */
  readonly query: string;
  /** The Studio JSON body (thread create/update, run start); absent for a Studio GET or DELETE. */
  readonly body?: Json;
  /** A run start's `assistant_id`, resolved and authorized per id by this mount before forwarding. */
  readonly assistantId?: string;
  /** The run start carries LangGraph `context` or `config.configurable`: its assistant's entry must be a Python LangGraph bridge entry. */
  readonly settings?: true;
  /** The run start's `config.recursion_limit`: placed as Studio's `metadata.recursionLimit` for a LangGraph bridge entry, dropped for every other. */
  readonly recursionLimit?: number;
  /** A run start's LangGraph `command`: the thread's waiting run is resumed with it (Studio resumeRun) instead of a new run. */
  readonly command?: LangGraphCommand;
  /** A stateless batch's `assistant_id`s, one per run in `body.runs`, each resolved and authorized per id before forwarding. */
  readonly assistantIds?: readonly string[];
  readonly search?: LangGraphAssistantSearch;
  /** A create names its entry in the BODY, so the Studio path is the entry's: the front authorizes it per id, and this mount forwards to it. */
  readonly studioPath?: string;
  /** PATCH /assistants/{id}: the config fields a new version sets, merged by the mount onto the latest version. */
  readonly patch?: Json;
  /** A bulk cancel's `thread_id` beside `run_ids`: the mount checks every id belongs to it before forwarding. */
  readonly scopeThread?: string;
  /** A thread search or run list whose LangGraph status spans several Studio statuses: filtered and paged by the mount. */
  readonly postFilter?: LangGraphPostFilter;
  /** A thread search's `select`: each LangGraph thread is projected onto these fields (and `extracted`), after the post-filter. */
  readonly threadSelect?: readonly string[];
  /** A cron search or count names an assistant: it must resolve to an entry (a preset id is refused), which filters by `entry`. */
  readonly assistantFilter?: boolean;
  /** A cron search's `select`: the mount projects each cron onto it (Studio is always asked for every field the wire maps). */
  readonly cronSelect?: readonly string[];
  /** A history request's `checkpoint.checkpoint_id`: the answer holds that checkpoint or nothing. */
  readonly checkpointId?: string;
  /** A history request's page size: Studio was asked for one row more, and `langgraphHistoryRows` trims it. */
  readonly historyLimit?: number;
  /** A thread create's `supersteps`: the thread is created as any create, then seeded (Studio seedThread) with them. */
  readonly seed?: LangGraphThreadSeed;
  /** A v3 `/commands` request: the protocol command, answered with the protocol's envelope (thread-stream.ts). */
  readonly protocol?: ProtocolCommand;
  /** A v3 `/stream/events` request: the event filter and replay cursor (thread-stream.ts). */
  readonly events?: ThreadStreamFilter;
}

/** Per request, set by the front server after admission; a request this map does not hold is a LangGraph 404. */
export const LANGGRAPH_ADMISSIONS = new WeakMap<IncomingMessage, LangGraphAdmission>();

const MAX_BODY_BYTES = 1024 * 1024;
const sha = (value: string) => createHash("sha256").update(value, "utf8").digest();
const sameToken = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));
const isDispatchToken = (token: string | undefined) => token !== undefined && token.startsWith("omega-dispatch.");

/**
 * The Authorization a LangGraph request is authenticated with. `x-api-key` (what langgraph_sdk sends) counts only as
 * the serve bearer: alone it becomes `Bearer <key>`; beside an Authorization it must carry the same token (compared
 * as digests, constant time), else the request is refused. A dispatch credential is always refused on this mount.
 */
export function langgraphCredential(headers: IncomingHttpHeaders): { readonly authorization: string | undefined } | "refused" {
  const authorization = Object.hasOwn(headers, "authorization") && typeof headers.authorization === "string" ? headers.authorization : undefined;
  const raw = Object.hasOwn(headers, "x-api-key") ? headers["x-api-key"] : undefined;
  if (Array.isArray(raw)) return "refused";
  const bearer = studioTokenFromAuthorization(authorization);
  if (isDispatchToken(bearer)) return "refused";
  if (raw === undefined) return { authorization };
  const key = raw.trim();
  if (key === "" || /\s/.test(key) || isDispatchToken(key)) return "refused";
  if (authorization === undefined) return { authorization: `Bearer ${key}` };
  return bearer !== undefined && sameToken(bearer, key) ? { authorization } : "refused";
}

/**
 * The LangGraph error body for a status: `{detail}`. With no hint it is the status text; a hint (translate.ts
 * `langgraphErrorDetail`) selects a fixed mount-authored text for a Studio error code, a path subject or a request
 * reason. It is never a header, a body value or upstream text.
 */
export function langgraphDetail(status: number, hint?: LangGraphErrorHint): { readonly detail: string } {
  return { detail: langgraphErrorDetail(status, STATUS_CODES[status] ?? "Error", hint) };
}

/** The subject a path names, most specific first (the run, else the thread, else the assistant), with its path id. */
export function langgraphSubject(params: Readonly<Record<string, string | undefined>>): Pick<LangGraphErrorHint, "kind" | "id"> {
  if (Object.hasOwn(params, "run_id")) return { kind: "run", id: params.run_id };
  if (Object.hasOwn(params, "thread_id")) return { kind: "thread", id: params.thread_id };
  if (Object.hasOwn(params, "assistant_id")) return { kind: "assistant", id: params.assistant_id };
  return {};
}

/** The deepest array/object nesting a LangGraph request body may have (Studio's body-depth limit). */
export const STUDIO_BODY_MAX_DEPTH = 512;

/**
 * Throws a 422 LangGraphRequestError when the JSON text nests arrays or objects deeper than STUDIO_BODY_MAX_DEPTH. It scans the
 * text once without recursion, skipping string contents (escaped quotes and backslashes included), so it runs before
 * JSON.parse and never echoes the text. Kept as one small function so a shared body-depth helper can replace it.
 */
export function assertJsonTextDepth(text: string): void {
  let depth = 0, inString = false, escaped = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (code === 0x5c) escaped = true;
      else if (code === 0x22) inString = false;
    } else if (code === 0x22) inString = true;
    else if (code === 0x5b || code === 0x7b) { if (++depth > STUDIO_BODY_MAX_DEPTH) throw new LangGraphRequestError("Request body is nested too deeply", 422); }
    else if ((code === 0x5d || code === 0x7d) && depth > 0) depth--;
  }
}

/** A request refused before forwarding: its status and, for a 400 or 422, the fixed reason naming the parameter. */
export interface LangGraphAdmissionRefusal { readonly refused: number; readonly reason?: string }

/** Reads and translates an allowlisted request's body and query into its Studio form; a number is the refusal status. */
export async function langgraphAdmission(req: IncomingMessage, match: Match, search: URLSearchParams,
  read: (limit: number) => Promise<Buffer | undefined>): Promise<LangGraphAdmission | LangGraphAdmissionRefusal> {
  // Only DELETE /store/items carries a body among the deletes; every other DELETE ignores whatever body it was sent.
  const reads = match.route.method === "POST" || match.route.method === "PATCH" || match.route.method === "PUT"
    || (match.route.method === "DELETE" && match.route.pattern === "/store/items");
  const raw = reads ? await read(MAX_BODY_BYTES) : undefined;
  if (!reads) req.resume();
  if (reads && raw === undefined) return { refused: 413 };
  let value: unknown;
  try {
    if (raw !== undefined && raw.length > 0) {
      const text = raw.toString("utf8");
      assertJsonTextDepth(text);
      value = JSON.parse(text);
    }
  } catch (error) { return { refused: 422, reason: error instanceof LangGraphRequestError ? error.reason : "Request body is not valid JSON" }; }
  // MCP servers come from the agent spec or server code: no part of a request may add them.
  if (carriesMcpServers(value)) return { refused: 400, reason: STUDIO_MCP_SERVERS_REFUSAL };
  try {
    switch (match.route.pattern) {
      case "/assistants/search": return { match, query: "", search: fromLangGraphAssistantSearch(value) };
      case "/assistants/count": return { match, query: "", search: fromLangGraphAssistantCount(value) };
      case "/assistants": {
        const create = fromLangGraphAssistantCreate(value);
        if (!isPathSegment(create.graphId)) return { refused: 422, reason: 'graph_id must not be empty, "." or ".."' };
        return { match, query: "", body: create.body, studioPath: `/studio/v1/entries/${encodeURIComponent(create.graphId)}/presets` };
      }
      case "/assistants/{assistant_id}": return match.route.method === "PATCH" ? { match, query: "", patch: fromLangGraphAssistantPatch(value) } : { match, query: "" };
      case "/assistants/{assistant_id}/versions": return { match, query: "", search: fromLangGraphVersionsQuery(value) };
      case "/assistants/{assistant_id}/latest": return { match, query: "", body: fromLangGraphLatest(value) };
      case "/assistants/{assistant_id}/graph": return { match, query: fromLangGraphGraphQuery(search) };
      case "/assistants/{assistant_id}/subgraphs": case "/assistants/{assistant_id}/subgraphs/{namespace}": return { match, query: fromLangGraphSubgraphsQuery(search) };
      case "/threads": {
        const create = fromLangGraphThreadCreateSeed(value);
        // The seed is sent to Studio's seed route as `{supersteps}`, read with Studio's request body limit: over it, the body is refused
        // here with the mount's own 413, before the thread is created, so no thread is left behind.
        if (create.seed !== undefined && Buffer.byteLength(JSON.stringify({ supersteps: create.seed.supersteps }), "utf8") > STUDIO_DEFAULT_MAX_BODY_BYTES) return { refused: 413 };
        return { match, query: "", body: create.body, ...(create.seed === undefined ? {} : { seed: create.seed }) };
      }
      case "/threads/count": return { match, query: "", body: fromLangGraphThreadCount(value) };
      case "/threads/prune": return { match, query: "", body: fromLangGraphThreadPrune(value) };
      case "/threads/search": {
        const postFilter = langgraphThreadSearchPostFilter(value), query = fromLangGraphThreadSearch(value), threadSelect = langgraphThreadSearchSelect(value);
        return { match, query, ...(postFilter === undefined ? {} : { postFilter }), ...(threadSelect === undefined ? {} : { threadSelect }) };
      }
      case "/threads/{thread_id}": return match.route.method === "PATCH" ? { match, query: "", body: fromLangGraphThreadUpdate(value) } : { match, query: "" };
      case "/threads/{thread_id}/state":
        return match.route.method === "POST" ? { match, query: "", body: fromLangGraphStateUpdate(value, match.params.thread_id!) } : { match, query: "" };
      case "/threads/{thread_id}/state/{checkpoint_id}": return { match, query: fromLangGraphStateAt(search, match.params.checkpoint_id!) };
      case "/threads/{thread_id}/state/checkpoint": return { match, query: fromLangGraphStateCheckpoint(value, match.params.thread_id!) };
      case "/threads/{thread_id}/copy": return { match, query: "", body: fromLangGraphThreadCopy(value) };
      case "/threads/{thread_id}/history": {
        const history = fromLangGraphHistory(value, match.params.thread_id!);
        return { match, query: "", body: history.body, ...(history.checkpointId === undefined ? {} : { checkpointId: history.checkpointId }), ...(history.limit === undefined ? {} : { historyLimit: history.limit }) };
      }
      case "/threads/{thread_id}/runs": case "/threads/{thread_id}/runs/wait": case "/threads/{thread_id}/runs/stream": {
        if (match.route.method === "GET") { const postFilter = langgraphRunListPostFilter(search); return { match, query: fromLangGraphRunList(search), ...(postFilter === undefined ? {} : { postFilter }) }; }
        const run = fromLangGraphRunBody(value, match.route.pattern.endsWith("/stream"), match.params.thread_id);
        return { match, query: run.query ?? "", body: run.body, assistantId: run.assistantId, ...(run.settings === true ? { settings: true as const } : {}), ...(run.recursionLimit === undefined ? {} : { recursionLimit: run.recursionLimit }), ...(run.command === undefined ? {} : { command: run.command }) };
      }
      case "/runs": case "/runs/wait": case "/runs/stream": {
        const run = fromLangGraphRunBody(value, match.route.pattern.endsWith("/stream"), undefined, true);
        return { match, query: run.query ?? "", body: run.body, assistantId: run.assistantId };
      }
      case "/runs/batch": {
        const batch = fromLangGraphBatchBody(value);
        return { match, query: "", body: { runs: batch.runs }, assistantIds: batch.assistantIds };
      }
      case "/runs/cancel": {
        const out = fromLangGraphCancelMany(value, search), thread = field(value, "thread_id");
        return { match, query: "", body: out, ...(Object.hasOwn(out, "runIds") && typeof thread === "string" ? { scopeThread: thread } : {}) };
      }
      case "/threads/{thread_id}/runs/{run_id}/cancel": return { match, query: fromLangGraphCancel(search) };
      case "/threads/{thread_id}/runs/{run_id}/stream": return { match, query: fromLangGraphJoinStream(search) };
      case "/threads/{thread_id}/stream": return { match, query: fromLangGraphThreadJoinStream(search) };
      case "/threads/{thread_id}/commands": {
        const command = fromProtocolCommand(value);
        // Every command carries a Studio body the front can read (it has read the request): an answer resumes (`{input: null}`, as a
        // LangGraph command start), a command answered with the error envelope starts nothing (`{}`).
        if (!("run" in command)) return { match, query: "", body: command.method === "input.respond" && "resume" in command ? { input: null } : {}, protocol: command };
        // run.start is a thread run start, translated and decided as POST /threads/{id}/runs is (the thread is created if missing).
        let run: ReturnType<typeof fromLangGraphRunBody>;
        try { run = fromLangGraphRunBody(command.run, false, match.params.thread_id); }
        catch (error) {
          if (!(error instanceof LangGraphRequestError)) throw error;
          return { match, query: "", body: {}, protocol: { id: command.id, method: command.method, error: "invalid_argument", message: error.reason ?? "run.start params are not valid" } };
        }
        return { match, query: "", body: run.body, assistantId: run.assistantId, protocol: command, ...(run.settings === true ? { settings: true as const } : {}), ...(run.recursionLimit === undefined ? {} : { recursionLimit: run.recursionLimit }) };
      }
      case "/threads/{thread_id}/stream/events": {
        const header = req.headers["last-event-id"];
        return { match, query: THREAD_STREAM_UPSTREAM_QUERY, events: fromEventStreamRequest(value, typeof header === "string" ? header : undefined) };
      }
      // A join follows a run that exists; it starts nothing, so a checkpoint is refused whatever it names (one fixed answer for the head, an earlier, another thread's and an unknown id).
      case "/threads/{thread_id}/runs/{run_id}/join":
        if (["checkpoint_id", "checkpoint"].some(key => search.has(key))) throw new LangGraphRequestError();
        return { match, query: "" };
      case "/runs/crons": case "/threads/{thread_id}/runs/crons": {
        const cron = fromLangGraphCronCreate(value, match.route.pattern !== "/runs/crons");
        return { match, query: "", body: cron.body, assistantId: cron.assistantId, ...(cron.settings === true ? { settings: true as const } : {}) };
      }
      case "/runs/crons/search": case "/runs/crons/count": {
        const cron = fromLangGraphCronSearch(value, match.route.pattern.endsWith("/search") ? "search" : "count");
        return { match, query: "", body: cron.body, ...(cron.select === undefined ? {} : { cronSelect: cron.select }),
          ...(cron.assistantId === undefined ? {} : { assistantId: cron.assistantId, assistantFilter: true }) };
      }
      case "/runs/crons/{cron_id}": {
        if (match.route.method !== "PATCH") return { match, query: "" };
        const update = fromLangGraphCronUpdate(value);
        return { match, query: "", body: update, ...(Object.hasOwn(update, "config") || Object.hasOwn(update, "context") ? { settings: true as const } : {}) };
      }
      case "/store/items":
        if (match.route.method === "PUT") return { match, query: "", body: fromLangGraphStorePut(value) };
        return { match, query: match.route.method === "GET" ? fromLangGraphStoreGet(search) : fromLangGraphStoreDelete(value) };
      case "/store/items/search": return { match, query: "", body: fromLangGraphStoreSearch(value) };
      case "/store/namespaces": return { match, query: "", body: fromLangGraphStoreNamespaces(value) };
      default: return { match, query: "" };
    }
  } catch (error) {
    if (error instanceof LangGraphRequestError) return { refused: error.status, reason: error.reason };
    throw error;
  }
}

class Refusal extends Error { constructor(readonly status: number, readonly hint: LangGraphErrorHint = {}) { super("refused"); } }

interface Answer { readonly status: number; readonly headers: IncomingHttpHeaders; readonly value: unknown }

/** Reads the whole upstream answer and parses it as JSON (undefined when it is not). */
function readAnswer(answer: IncomingMessage): Promise<Answer> {
  return new Promise(resolve => {
    const parts: Buffer[] = [];
    const finish = () => {
      let value: unknown;
      try { value = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { value = undefined; }
      resolve({ status: answer.statusCode ?? 502, headers: answer.headers, value });
    };
    answer.on("data", (chunk: Buffer) => parts.push(chunk));
    answer.once("end", finish);
    answer.once("error", () => resolve({ status: 502, headers: answer.headers, value: undefined }));
  });
}

const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
/** The one reason a run start gives for an assistant id that is not UUID-shaped and resolves to nothing (fixed: no id, no graph list). */
export const LANGGRAPH_INVALID_ASSISTANT = "Invalid assistant: must be a valid assistant UUID or a registered graph";
const HEX = "0123456789abcdefABCDEF";
/** Whether an id has the 8-4-4-4-12 hexadecimal shape of a UUID. */
function uuidShaped(id: string): boolean {
  if (id.length !== 36) return false;
  for (let index = 0; index < 36; index += 1) {
    const char = id.charAt(index);
    if (index === 8 || index === 13 || index === 18 || index === 23) { if (char !== "-") return false; } else if (!HEX.includes(char)) return false;
  }
  return true;
}
/** Studio's error code, kept only when it is a key of the fixed table: nothing else of the upstream error is read. */
function upstreamCode(value: unknown): Pick<LangGraphErrorHint, "code"> {
  const code = field(field(value, "error"), "code");
  return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) && Object.hasOwn(LANGGRAPH_ERROR_DETAILS, code) ? { code } : {};
}

/** Pipes a Studio SSE answer as LangGraph SSE: `metadata` first, every mode frame as `event: <mode>[|<ns>]`, comments kept. */
function pipeStream(answer: IncomingMessage, res: ServerResponse, runId: string | undefined, threadId: string | undefined, cors: Readonly<Record<string, string>>, lastEventId?: string | string[]): Promise<void> {
  // Studio owns the lifetime of a thread join, including runs with no frames in the selected modes.
  const thread = runId === undefined;
  res.writeHead(200, { ...cors, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
    ...(thread ? {} : { "content-location": langgraphRunLocation(threadId, runId) }) });
  if (!thread) res.write(`event: metadata\ndata: ${JSON.stringify(threadId === undefined ? { run_id: runId } : { run_id: runId, thread_id: threadId })}\n\n`);
  const cursor = thread && typeof lastEventId === "string" ? parseThreadEventId(lastEventId.trim()) : undefined;
  const translate = thread
    ? createLangGraphFrameTranslator(undefined, cursor === undefined ? null : threadEventId(cursor.runId, cursor.seq))
    : createLangGraphFrameTranslator({ runId, ...(threadId === undefined ? {} : { threadId }) });
  return new Promise(resolve => {
    let buffer = "", finished = false;
    const block = (text: string) => {
      const lines = text.split("\n");
      if (lines.every(line => line.startsWith(":"))) { if (!res.write(`${text}\n\n`)) answer.pause(); return; }
      let event = "message", id: string | undefined;
      const data: string[] = [];
      for (const line of lines) {
        const colon = line.indexOf(":");
        const name = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (name === "event") event = value;
        else if (name === "id") id = value;
        else if (name === "data") data.push(value);
      }
      const out = translate(event, data.join("\n"), id);
      if (out !== "" && !res.write(out)) answer.pause();
    };
    const onDrain = () => { if (!finished) answer.resume(); };
    res.on("drain", onDrain);
    answer.setEncoding("utf8");
    answer.on("data", (chunk: string) => {
      if (finished) return;
      buffer += chunk.replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) { const text = buffer.slice(0, end); buffer = buffer.slice(end + 2); if (text !== "") block(text); }
    });
    const done = () => {
      if (finished) return;
      finished = true;
      res.off("drain", onDrain);
      if (buffer.trim() !== "") block(buffer.trim());
      buffer = "";
      res.end(); resolve();
    };
    answer.once("end", () => done());
    answer.once("error", () => { res.off("drain", onDrain); res.destroy(); resolve(); });
    res.once("close", () => { res.off("drain", onDrain); answer.destroy(); resolve(); });
  });
}

/**
 * Pipes Studio's thread stream (the fixed modes of THREAD_STREAM_UPSTREAM_QUERY) as a v3 protocol event stream: each frame is
 * translated (createThreadStreamTranslator), held or sent by the replay decision (createThreadStreamReplay) and filtered; heartbeat
 * comments pass through. The headers go out at once (the SDKs wait for them before a run starts). The stream stays open across
 * runs, as the protocol's connection-scoped subscription does, until the client leaves or Studio's own stream ends.
 */
function pipeThreadStream(answer: IncomingMessage, res: ServerResponse, threadId: string, filter: ThreadStreamFilter, cors: Readonly<Record<string, string>>): Promise<void> {
  res.writeHead(200, { ...cors, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-accel-buffering": "no" });
  res.flushHeaders();
  const translate = createThreadStreamTranslator(threadId);
  // Backpressure: a client that does not read pauses Studio's stream (whose own per-reader cap then applies) instead of the
  // front buffering without bound.
  const replay = createThreadStreamReplay(threadId, filter, event => { if (!res.write(protocolSse(event))) answer.pause(); });
  res.on("drain", () => answer.resume());
  return new Promise(resolve => {
    let buffer = "", finished = false;
    const block = (text: string) => {
      const lines = text.split("\n");
      if (lines.every(line => line.startsWith(":"))) { if (!res.write(`${text}\n\n`)) answer.pause(); return; }
      let event = "message";
      const data: string[] = [];
      for (const line of lines) {
        const colon = line.indexOf(":");
        const name = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (name === "event") event = value;
        else if (name === "data") data.push(value);
      }
      replay(translate(event, data.join("\n")));
    };
    answer.setEncoding("utf8");
    answer.on("data", (chunk: string) => {
      if (finished) return;
      buffer += chunk.replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) { const text = buffer.slice(0, end); buffer = buffer.slice(end + 2); if (text.trim() !== "") block(text.replace(/^\n+/, "")); }
    });
    const done = () => {
      if (finished) return;
      finished = true;
      if (buffer.trim() !== "") block(buffer.trim());
      replay.close();
      res.end(); resolve();
    };
    answer.once("end", done);
    answer.once("error", () => { finished = true; res.destroy(); resolve(); });
    res.once("close", () => { finished = true; replay.close(); answer.destroy(); resolve(); });
  });
}

/**
 * The LangGraph mount: its exact paths only (translate.ts) and the root `GET /openapi.json` (HEAD too), which is open like
 * Studio's own document (same access, no token and no project auth handler) and is answered here with no upstream read.
 * The document names only the LangGraph-wire routes. GET /ok and GET /info (exact paths) are public probes too: no token, no
 * authenticate, no auth-table yes. `open` keeps the origin check and CORS headers. Every other method and path on the mount
 * keeps the token path. Registered directly above the Studio mount.
 */
export const langgraphMount: ServeMount = {
  name: "langgraph",
  matches: ({ pathname }) => isLangGraphPath(pathname),
  access: ({ method, pathname }) => method === "GET" && (pathname === "/ok" || pathname === "/info")
    || pathname === "/openapi.json" && (method === "GET" || method === "HEAD") || isThreadStreamWebSocketPath(method, pathname) ? "open" : "token",
  handle: async (context) => {
    ensureLangGraphRequestId(context.req, context.res);
    if (context.method === "GET" && (context.pathname === "/ok" || context.pathname === "/info")) { probe(context); return; }
    // A GET on the event stream path that is not the WebSocket upgrade the server took (front-server.ts `takesUpgrade`): one fixed
    // 405, the same with or without a credential (a browser WebSocket sends none), naming nothing of the deployment.
    if (isThreadStreamWebSocketPath(context.method, context.pathname)) {
      context.req.resume();
      context.sendJson(405, { detail: THREAD_STREAM_WEBSOCKET_REFUSAL }, false, { ...context.cors, allow: "POST" });
      return;
    }
    if (context.pathname === "/openapi.json" && (context.method === "GET" || context.method === "HEAD")) {
      context.req.resume();
      context.sendJson(200, langgraphOpenApiDocument(), context.method === "HEAD", { ...context.cors });
      return;
    }
    const admission = LANGGRAPH_ADMISSIONS.get(context.req);
    const fail = (status: number, hint?: LangGraphErrorHint) => { if (!context.res.headersSent) context.sendJson(status, langgraphDetail(status, hint), false, { ...context.cors }); else context.res.destroy(); };
    if (admission === undefined) { context.req.resume(); fail(404); return; }
    try { await answer(context, admission); }
    catch (error) {
      // A command the thread cannot take now (nothing waits for an answer, a busy thread, a body the run cannot apply) is the
      // protocol's error envelope; authorization, a missing thread and the server's own limits keep their HTTP status.
      const protocol = admission.protocol;
      if (protocol !== undefined && error instanceof Refusal && [400, 409, 422].includes(error.status) && !context.res.headersSent) {
        context.sendJson(200, { type: "error", id: protocol.id, error: error.status === 409 && protocol.method === "input.respond" ? "no_such_interrupt" : "invalid_argument",
          message: langgraphDetail(error.status, error.hint).detail }, false, { ...context.cors });
        return;
      }
      if (error instanceof Refusal) { fail(error.status, error.hint); return; }
      fail(502);
    }
  }
};

/** Readiness (`/ok?check_db=<n>`) is read from health() at most once per this long, so a probe storm costs one read. */
const READINESS_TTL_MS = 5_000;
const readiness = new WeakMap<object, { readonly at: number; readonly ready: boolean }>();

/** Whether the server is ready: not draining, and health says 200 (that read cached for 5 s). A throwing health or draining check, like an unready one, is `false`; nothing of it is reported. */
function ready(context: ServeMountContext): boolean {
  // A drain that has started is never ready, whatever the cache says: an orchestrator must stop routing new traffic at once.
  let draining = false;
  try { draining = context.draining(); } catch { draining = true; }
  if (draining) return false;
  const cached = readiness.get(context.health);
  const now = Date.now();
  if (cached !== undefined && now - cached.at >= 0 && now - cached.at < READINESS_TTL_MS) return cached.ready;
  let value: boolean;
  try { value = context.health().status === 200; } catch { value = false; }
  readiness.set(context.health, { at: now, ready: value });
  return value;
}

/**
 * The public probes. `/info` answers the fixed feature document. `/ok` is liveness (200 `{ok:true}` while the process serves,
 * draining included, so a drain is not killed mid-flight) unless `check_db` is a non-zero integer: then it is readiness, 200
 * only when the worker is ready and the server is not draining, else 503 `{ok:false}`. The answer never names a state, host or error.
 */
function probe(context: ServeMountContext): void {
  const headers = { ...context.cors, "cache-control": "no-store" };
  context.req.resume();
  if (context.pathname === "/info") { context.sendJson(200, LANGGRAPH_INFO, false, headers); return; }
  let check = "";
  try { check = new URL(Object.hasOwn(context.req, "url") ? context.req.url ?? "/" : "/", "http://agent-server.invalid").searchParams.get("check_db") ?? ""; } catch { /* liveness */ }
  const readinessProbe = /^[0-9]+$/.test(check) && Number(check) !== 0;
  if (readinessProbe && !ready(context)) { context.sendJson(503, { ok: false }, false, headers); return; }
  context.sendJson(200, { ok: true }, false, headers);
}

/** How long a v3 `input.respond` waits for the thread's running run to be recorded as waiting at the interrupt it answers. */
const RESPOND_SETTLE_MS = 10_000;
/** The most state reads a thread search with `select` `values` or `interrupts` has in flight at once. */
const STATE_READS_AT_ONCE = 8;
async function answer(context: ServeMountContext, admission: LangGraphAdmission): Promise<void> {
  const { match } = admission;
  const pattern = match.route.pattern, threadId = match.params.thread_id, runId = match.params.run_id;
  const requestId = ensureLangGraphRequestId(context.req, context.res);
  const subject = langgraphSubject(match.params);
  const send = (status: number, value: unknown, headers: Readonly<Record<string, string>> = {}) => context.sendJson(status, value, false, { ...context.cors, ...headers });
  /** The run id of a 2xx Studio run answer: only its own string `id`, else a 502 with no header. */
  const createdId = (view: unknown): string => { const id = field(view, "id"); if (typeof id !== "string") throw new Refusal(502); return id; };
  const noContent = () => { context.res.writeHead(204, { ...context.cors, "cache-control": "no-store", "x-content-type-options": "nosniff" }); context.res.end(); };
  if (pattern === "/ok" || pattern === "/info") { probe(context); return; }

  const host = context.upstream.host.includes(":") ? `[${context.upstream.host}]` : context.upstream.host;
  const upstreamHeaders = () => {
    const headers = new Headers({ authorization: `Bearer ${context.upstream.token}` });
    const actor = receiptActor(Object.hasOwn(context, "principal") ? context.principal : undefined);
    if (actor !== undefined) headers.set("x-omega-actor", actor);
    const askPrincipal = serveAskPrincipals.get(context.req);
    if (askPrincipal !== undefined) headers.set(ASK_PRINCIPAL_HEADER, askPrincipal);
    forwardTraceContext(headers, context.req.headers);
    headers.set("x-request-id", requestId);
    return headers;
  };
  /** One Studio call over the private upstream; the caller has authorized it as its own operation. */
  const upstreamCall = async (method: string, path: string, body?: Json, prefer?: string, scope?: Readonly<Record<string, string>>): Promise<{ status: number; value: unknown }> => {
    // An id from a request body names no Studio resource when it is empty, "." or "..": the URL parser would drop it.
    if (!path.split("?")[0]!.split("/").slice(1).every(isPathSegment)) return { status: 404, value: undefined };
    const headers = upstreamHeaders();
    if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
    if (body !== undefined) headers.set("content-type", "application/json");
    if (prefer !== undefined) headers.set("prefer", prefer);
    const response = await fetch(`http://${host}:${context.upstream.port}${path}`, {
      method, headers, redirect: "error", signal: AbortSignal.timeout(60_000), ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    let value: unknown;
    try { value = JSON.parse(text); } catch { value = undefined; }
    return { status: response.status, value };
  };
  /** One more Studio read, authorized as its own operation with this request's identity; refusals hide as 404. */
  const studio = async (path: string): Promise<{ status: number; value: unknown }> => {
    const refused = await context.authorize("GET", path.split("?")[0]!);
    if (refused !== undefined) return { status: 404, value: undefined };
    return upstreamCall("GET", path);
  };
  /**
   * One entry read for a wire route that names an entry's assistant. A LangGraph filter never matches an entry's fixed metadata, so
   * it hides the entry from the assistant routes (a 404 here) but not from the run that names it: with `resolve`, a refusal that is
   * that filter alone (the caller may read assistants, the metadata does not match) goes on to read the entry only when the caller's
   * own stamp satisfies that filter (an owner filter does: the run is stamped for the caller). Any other refusal (a policy's allow:false,
   * a malformed filter, a filter the caller's stamp does not satisfy) hides it as an unknown assistant. The entry list (`search`) keeps
   * resolving: it lists the caller's presets and never an entry.
   */
  const entryRead = async (path: string, operationId: string, action: "read" | "search", resolve: boolean): Promise<{ status: number; value: unknown; readonly filtered?: true }> => {
    const pathname = path.split("?")[0]!;
    const refused = await context.authorize("GET", pathname);
    if (refused === undefined) return upstreamCall("GET", path);
    if (!resolve || refused !== 404 || context.decisionFilter === undefined) return { status: 404, value: undefined };
    const decision = await context.decisionFilter({ operationId, resource: "entries", action, method: "GET", pathname });
    if (decision.refused !== undefined || !decision.filtered || (action === "read" && decision.stampSatisfies !== true)) return { status: 404, value: undefined };
    return { ...(await upstreamCall("GET", path)), filtered: true };
  };
  /** A preset list under the caller's own scope: the presets the caller's filter and stamps allow, read as the list route reads them. */
  const scopedRead = async (path: string): Promise<{ status: number; value: unknown }> => {
    if (context.authorizeScoped === undefined) return studio(path);
    const pathname = path.split("?")[0]!;
    const decided = await context.authorizeScoped("GET", pathname);
    const scope = Object.hasOwn(decided, "scope") ? decided.scope : undefined;
    if (decided.refused !== undefined || scope === null) return { status: 404, value: undefined };
    return upstreamCall("GET", path, undefined, undefined, scope);
  };
  /**
   * The id of the checkpoint before `checkpointId` in a thread's history as the wire lists it, or undefined (the first checkpoint, or a
   * history this caller cannot read). The history read is its own decision. On a bridge thread `nativeId` (the addressed checkpoint's
   * native id) seeds the same rule history uses: Omega's markers and the twins of the addressed checkpoint are skipped, so the parent is
   * the first distinct native checkpoint. The read is bounded (HISTORY_EXTRA_READS more pages); past that the parent is undefined.
   */
  const parentCheckpointOf = async (thread: string, checkpointId: string, nativeId?: string): Promise<string | undefined> => {
    const listed = new Set(nativeId === undefined ? [] : [nativeId]);
    let next: string | null = checkpointId;
    for (let reads = 0; next !== null && reads <= HISTORY_EXTRA_READS; reads += 1) {
      const read = await studio(`/studio/v1/threads/${encodeURIComponent(thread)}/history?${new URLSearchParams({ before: next, limit: String(PARENT_PAGE_LIMIT) })}`);
      if (read.status !== 200 || !object(read.value)) return undefined;
      const items = field(read.value, "items");
      if (!Array.isArray(items)) return undefined;
      // A bridge thread's rule (as langgraphHistoryRows applies it to a page with native rows), whatever this page holds: a row with
      // no native row is a marker unless it is neither `waiting` nor `finished`; a row of an already listed native checkpoint is a twin.
      const first: unknown = nativeId === undefined ? items[0] : items.find(item => {
        const native = nativeCheckpointIdOf(object(item) ? item : {});
        const phase = field(field(item, "checkpoint"), "phase");
        return native === undefined ? phase !== "waiting" && phase !== "finished" : !listed.has(native);
      });
      const id = field(field(first, "checkpoint"), "id");
      if (typeof id === "string") return id;
      const more = field(read.value, "before");
      next = typeof more === "string" ? more : null;
    }
    return undefined;
  };
  /**
   * The native checkpoint id of a history cursor (an Omega id) on a bridge thread, or undefined (a thread with no native rows, a cursor past
   * the bound, or a cursor shown not to be the native checkpoint of any of `answered`, the natives of the rows the page lists, so that its
   * native cannot change the page). Studio's `checkpoint` filter names a native id there, so the cursor's row is found by its Omega id in
   * the thread's history itself, read newest first with no metadata filter (the result's filter does not hide the cursor), as the same POST
   * history read the request makes (its decision), for at most HISTORY_EXTRA_READS + 1 pages of HISTORY_CURSOR_PAGE rows. Newest-first pages
   * cannot show early that the cursor is past that bound, so after a first page without it, a checkpoint read (cursorNativeOutside) may show
   * instead that its native is none of `answered` and end the lookup early, with the same page as the full read.
   * `older` holds the ids of rows the request read after the cursor.
   */
  const cursorNativeIdOf = async (thread: string, cursor: string, answered: ReadonlySet<string>, older: ReadonlySet<string>): Promise<string | undefined> => {
    const path = `/studio/v1/threads/${encodeURIComponent(thread)}/history`;
    if (await context.authorize("POST", path) !== undefined) return undefined;
    let next: string | null = null;
    for (let reads = 0; reads <= HISTORY_EXTRA_READS; reads += 1) {
      const page = await upstreamCall("POST", path, { limit: HISTORY_CURSOR_PAGE, ...(next === null ? {} : { before: next }) });
      const items = page.status === 200 ? field(page.value, "items") : undefined;
      if (!Array.isArray(items)) return undefined;
      const row = (items as readonly StudioCheckpointState[]).find(item => field(field(item, "checkpoint"), "id") === cursor);
      if (row !== undefined) return nativeCheckpointIdOf(row);
      const more = field(page.value, "before");
      if (typeof more !== "string") return undefined;
      next = more;
      // A native listed on this page (above the cursor) has its newest row above the cursor too: a checkpoint read cannot rule it out.
      if (reads === 0 && answered.size <= HISTORY_CURSOR_RULE_OUT_READS
        && !items.some(item => { const id = nativeCheckpointIdOf(object(item) ? item : {}); return id !== undefined && answered.has(id); })
        && await cursorNativeOutside(path, cursor, answered, older)) return undefined;
    }
    return undefined;
  };
  /**
   * True only when no native checkpoint in `answered` can be the cursor's. Studio's `checkpoint` filter on a bridge thread reads the native
   * rows of every item by SDK id and starts at the newest row of that native, so every row of it, and the cursor if it were one, is at or
   * below that start: a page that holds a row the request read after the cursor (`older`) but not the cursor starts below the cursor, and a
   * page that holds the cursor shows the cursor's own native. Any other answer (a refusal such as 400 past NATIVE_HISTORY_MAX_ROWS, 409 or
   * 502, a failed read, a page that starts elsewhere or lies wholly above the cursor) is false, and the lookup reads on.
   */
  const cursorNativeOutside = async (path: string, cursor: string, answered: ReadonlySet<string>, older: ReadonlySet<string>): Promise<boolean> => {
    const idOf = (item: unknown): unknown => field(field(item, "checkpoint"), "id");
    const nativeOf = (item: unknown): string | undefined => nativeCheckpointIdOf(object(item) ? item : {});
    for (const native of answered) {
      const page = await upstreamCall("POST", path, { limit: HISTORY_CURSOR_PAGE, checkpoint: { checkpoint_id: native, checkpoint_ns: "" } })
        .catch(() => undefined);
      const items = page?.status === 200 ? field(page.value, "items") : undefined;
      if (!Array.isArray(items) || items.length === 0 || nativeOf(items[0]) !== native) return false;
      const at = items.findIndex(item => idOf(item) === cursor);
      if (at >= 0) {
        const own = nativeOf(items[at]);
        // The cursor has no native row: no native can be its. Otherwise its own native is the one that matters.
        if (own === undefined) return true;
        if (answered.has(own)) return false;
        continue;
      }
      if (!items.some(item => { const id = idOf(item); return typeof id === "string" && older.has(id); })) return false;
    }
    return true;
  };
  /** The seq of a waiting run's last stored event (its raw stream's `studio.replayed`), so a resumed stream sends only what follows. */
  const lastEventOf = async (id: string): Promise<string> => {
    const path = `/studio/v1/runs/${encodeURIComponent(id)}/stream`;
    if (await context.authorize("GET", path) !== undefined) throw new Refusal(404);
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 60_000);
    try {
      const headers = upstreamHeaders();
      headers.set("accept", "text/event-stream");
      const response = await fetch(`http://${host}:${context.upstream.port}${path}`, { headers, redirect: "error", signal: abort.signal });
      if (response.status !== 200 || response.body === null) throw new Refusal(response.status === 200 ? 502 : response.status);
      const decoder = new TextDecoder();
      let text = "";
      const reader = response.body.getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        text += decoder.decode(chunk.value, { stream: true }).replace(/\r\n?/g, "\n");
        const replayed = /(?:^|\n)event: studio\.replayed\ndata: ([^\n]*)\n/.exec(text);
        if (replayed !== null) {
          const last = field(JSON.parse(replayed[1]!), "lastEventId");
          return typeof last === "string" ? last : "0";
        }
        const end = text.lastIndexOf("\n\n");
        if (end >= 0) text = text.slice(end + 1);
      }
      throw new Refusal(502);
    } finally { clearTimeout(timer); abort.abort(); }
  };
  /**
   * Resumes the path thread's waiting run with a LangGraph command (Studio resumeRun), decided as resumeRun on that run and,
   * for an `update` or a `goto`, as updateThreadState on the thread, and its answer's join or stream as joinRun or streamRun, all before
   * the resume. Nothing waiting is 409; a run of another graph than the assistant's is 409. Studio's resume keeps no
   * Idempotency-Key, so a command start that sends one is refused (422) rather than carried as if a retry were deduplicated.
   */
  const resumeWith = async (command: LangGraphCommand, entry: string | undefined, follow: "join" | "stream" | undefined): Promise<{ readonly id: string; readonly view: unknown; readonly cursor?: string }> => {
    if (Object.hasOwn(context.req.headers, "idempotency-key")) throw new Refusal(422);
    const list = await studio(`/studio/v1/threads/${encodeURIComponent(threadId!)}/runs?status=waiting&limit=1`);
    if (list.status !== 200 || !object(list.value)) throw new Refusal(list.status === 200 ? 502 : list.status);
    const waiting = (list.value as unknown as StudioRunListPage).runs[0];
    // An `input.respond` names no assistant (`entry` undefined): it answers whichever run of the thread waits.
    if (waiting === undefined || waiting.lastCheckpointId === null || (entry !== undefined && waiting.entryId !== entry)) throw new Refusal(409);
    const path = `/studio/v1/runs/${encodeURIComponent(waiting.id)}`;
    if (await context.authorize("POST", `${path}/resume`) !== undefined) throw new Refusal(404);
    if ((command.update !== undefined || command.goto !== undefined) && await context.authorize("POST", `/studio/v1/threads/${encodeURIComponent(threadId!)}/state`) !== undefined) throw new Refusal(403);
    if (follow === "join" && await context.authorize("GET", `${path}/join`) !== undefined) throw new Refusal(404);
    const cursor = follow === "stream" ? await lastEventOf(waiting.id) : undefined;
    const resumed = await upstreamCall("POST", `${path}/resume`, { checkpointId: waiting.lastCheckpointId, command: command as Json }, "respond-async");
    if (resumed.status < 200 || resumed.status >= 300 || !object(resumed.value)) throw new Refusal(resumed.status >= 200 && resumed.status < 300 ? 502 : resumed.status);
    return { id: waiting.id, view: resumed.value, ...(cursor === undefined ? {} : { cursor }) };
  };
  /** An id names an entry's implicit assistant first (as Studio's resolver does: an entry id is never shadowed), else a preset. */
  /**
   * The preset a run on this entry applies when it names none, when the caller may read both the entry's preset list and that
   * preset (the one `getPreset` decision); otherwise undefined, so the implicit assistant shows nothing of it.
   */
  const defaultPresetOf = async (catalog: unknown): Promise<StudioPreset | undefined> => {
    if (!object(catalog)) return undefined;
    const { defaultPresetId, presets } = catalog as unknown as StudioPresetCatalog;
    if (typeof defaultPresetId !== "string" || !Array.isArray(presets)) return undefined;
    const found = presets.find(candidate => candidate.id === defaultPresetId);
    return found === undefined || await context.authorize("GET", `/studio/v1/presets/${encodeURIComponent(found.id)}`) !== undefined ? undefined : found;
  };
  /**
   * A run start (thread or stateless create, wait, stream, batch) whose assistant resolves to nothing, missing or hidden alike. As in
   * LangGraph, an id shaped like a UUID answers 404 and any other id 422; the reason is fixed and depends only on the id's shape, so it
   * says nothing of whether an entry exists or is hidden, never echoes the body's id and lists no graph.
   */
  const runStartMiss = (id: string): Refusal => uuidShaped(id) ? new Refusal(404, { kind: "assistant" }) : new Refusal(422, { reason: LANGGRAPH_INVALID_ASSISTANT });
  const runStartAssistant = (id: string): ReturnType<typeof assistantOf> => assistantOf(id, false, true).catch((error: unknown) => {
    throw error instanceof Refusal && error.status === 404 ? runStartMiss(id) : error;
  });
  const assistantOf = async (id: string, withDefaults = false, resolve = false): Promise<{ readonly assistant: Json; readonly entry: string; readonly preset: { readonly id: string } | null; readonly view?: StudioEntry; readonly held?: StudioPreset }> => {
    const entry = await entryRead(`/studio/v1/entries/${encodeURIComponent(id)}`, "getEntry", "read", resolve);
    if (entry.status === 200 && object(entry.value)) {
      const value = entry.value as unknown as StudioEntry;
      // Only the routes that answer the assistant read the entry's default preset: every other route resolves the id alone,
      // so the decisions it asks the policy are the ones it asked before.
      const catalog = withDefaults && entry.filtered === undefined ? await studio(`/studio/v1/entries/${encodeURIComponent(value.id)}/presets`) : undefined;
      const defaults = catalog?.status === 200 ? await defaultPresetOf(catalog.value) : undefined;
      return { assistant: toLangGraphAssistant({ entry: value, ...(defaults === undefined ? {} : { defaults }) }), entry: value.id, preset: null, view: value };
    }
    const preset = await scopedRead(`/studio/v1/presets/${encodeURIComponent(id)}`);
    if (preset.status === 200 && object(preset.value)) {
      const value = preset.value as unknown as StudioPreset;
      return { assistant: toLangGraphAssistant({ entry: { id: value.entryId, label: value.entryId }, preset: value }), entry: value.entryId, preset: { id: value.id }, held: value };
    }
    // The id is from the request path only: a run start names its assistant in the body, which is never echoed.
    throw new Refusal(404, { kind: "assistant", ...(Object.hasOwn(match.params, "assistant_id") ? { id: match.params.assistant_id } : {}) });
  };
  /** Whether an entry is a Python LangGraph bridge entry (the only kind that takes a run's or cron's `context` and `configurable`); undefined when it cannot be read. */
  const isBridgeEntry = async (entryId: string): Promise<boolean | undefined> => {
    const read = await entryRead(`/studio/v1/entries/${encodeURIComponent(entryId)}`, "getEntry", "read", true);
    if (read.status !== 200 || !object(read.value) || field(read.value, "id") !== entryId) return undefined;
    const view = read.value as unknown as StudioEntry;
    return view.kind === "bridge" && Object.hasOwn(view, "framework") && view.framework === "langgraph";
  };
  /** A run under a thread path must be that thread's: a run of another thread is not found here. */
  const ownRun = async () => {
    const run = await studio(`/studio/v1/runs/${encodeURIComponent(runId!)}`);
    if (run.status !== 200 || field(run.value, "threadId") !== threadId) throw new Refusal(404, subject);
  };
  /** A run's final values; a failed run (or one a restart cancelled) answers LangGraph's fixed `__error__` instead. */
  const runValues = async (id: string, run?: unknown, created = false) => {
    // A stateless run this request just started has no thread whose metadata could match the caller's filter, and no one else holds
    // its id: its own caller reads its answer without a second run decision (the create was the decision).
    // Only a caller the policy lets read runs (asked as the run list, whose filter is a scope: no thread can match a filter here) skips the
    // run read; a refusal stays one.
    const own = created && context.decisionFilter !== undefined
      && (await context.decisionFilter({ operationId: "listRuns", resource: "runs", action: "search", method: "GET", pathname: "/studio/v1/runs" })).refused === undefined;
    const read = own ? (path: string) => upstreamCall("GET", path) : studio;
    const view = run ?? (await read(`/studio/v1/runs/${encodeURIComponent(id)}`)).value;
    if (object(view) && ["error"].includes(langgraphRunStatus(view as never))) return { __error__: { error: "RunError", message: "The run failed." } };
    const state = await read(`/studio/v1/runs/${encodeURIComponent(id)}/state`);
    if (state.status !== 200 || !object(state.value)) return {};
    // A Python LangGraph bridge run: the thread's native channel values, when this run is the thread's newest (the state Studio
    // keeps the native checkpoint for) and the caller may read the thread's state. Otherwise Omega's checkpoint state.
    const owner = threadId ?? field(view, "threadId");
    if (typeof owner === "string") {
      const thread = await studio(`/studio/v1/threads/${encodeURIComponent(owner)}/state`);
      if (thread.status === 200 && object(thread.value) && field(thread.value, "runId") === id) {
        const native = (thread.value as unknown as StudioThreadState).native;
        // A run that paused at interrupt() answers its channel values and, as LangGraph's wait does, `__interrupt__`: each pending interrupt's id and value.
        if (native !== undefined) return Array.isArray(native.interrupts) && native.interrupts.length > 0 ? { ...(native.values as Json), __interrupt__: native.interrupts as unknown as Json } : native.values as Json;
      }
    }
    // A LangGraph run that succeeded answers the graph's own final values, which the bridge keeps as the run's output.
    // Every other run answers Studio's node-output view. An entry this caller cannot read keeps that view too.
    const output = field(state.value, "output");
    if (object(view) && field(view, "status") === "succeeded" && typeof field(view, "entryId") === "string" && object(output)
      && await isLangGraphBridge(field(view, "entryId") as string)) return output;
    return toLangGraphState(threadId!, state.value as unknown as StudioRunState).values;
  };
  /** Whether an entry is a LangGraph bridge entry: one read of the entry, as the assistant resolution makes. */
  const isLangGraphBridge = async (entryId: string): Promise<boolean> => {
    const read = await entryRead(`/studio/v1/entries/${encodeURIComponent(entryId)}`, "getEntry", "read", true).catch(() => undefined);
    const framework = field(read?.value, "framework");
    return read !== undefined && read.status === 200 && object(read.value) && field(read.value, "id") === entryId
      && field(read.value, "kind") === "bridge" && (framework === "langgraph" || framework === "@langchain/langgraph");
  };

  /**
   * Every assistant the caller may list: each entry's implicit assistant and its presets, each read authorized. Under a LangGraph
   * filter no entry matches (an entry's metadata is fixed and empty), so the entries are left out and the presets the caller's
   * scope allows are listed from the entry list read without it.
   */
  const allAssistants = async (): Promise<Json[]> => {
    const entries = await entryRead("/studio/v1/entries", "listEntries", "search", true);
    if (entries.status !== 200 || !object(entries.value)) throw new Refusal(entries.status === 200 ? 502 : entries.status);
    const hidden = entries.filtered === true;
    const all: Json[] = [];
    for (const entry of (entries.value as unknown as StudioEntryList).entries) {
      const catalog = hidden ? await scopedRead(`/studio/v1/entries/${encodeURIComponent(entry.id)}/presets`) : await studio(`/studio/v1/entries/${encodeURIComponent(entry.id)}/presets`);
      if (!hidden) {
        const defaults = catalog.status === 200 ? await defaultPresetOf(catalog.value) : undefined;
        all.push(toLangGraphAssistant({ entry, ...(defaults === undefined ? {} : { defaults }) }));
      }
      if (catalog.status !== 200 || !object(catalog.value)) continue;
      // A preset the caller may not read (the one read decision) is an assistant with its id, graph and name only.
      const readable = Object.hasOwn(context, "presetReadable") ? context.presetReadable : undefined;
      for (const preset of (catalog.value as unknown as StudioPresetCatalog).presets) {
        all.push(readable === undefined || await readable(preset.id) ? toLangGraphAssistant({ entry, preset })
          : { assistant_id: preset.id, graph_id: preset.entryId, name: preset.name });
      }
    }
    return all;
  };
  /** A list answer: the page, with the next offset in LangGraph's header. */
  const sendAssistantPage = (all: readonly Json[], search: LangGraphAssistantSearch) => {
    const { items, next } = searchLangGraphAssistants(all, search);
    // langgraph_sdk's response_format="object" reads `next` from this header (and sends response_format to no one).
    // An allowed cross-origin page reads the header too: expose it on this list route only (x-api-key is never exposed).
    const exposed = context.cors["access-control-expose-headers"];
    const cors = exposed === undefined ? context.cors : { ...context.cors, "access-control-expose-headers": `${exposed}, x-pagination-next` };
    context.sendJson(200, items, false, { ...cors, ...(next === undefined ? {} : { "x-pagination-next": String(next) }) });
  };
  if (pattern === "/assistants/search") { sendAssistantPage(await allAssistants(), admission.search!); return; }
  const assistantId = match.params.assistant_id;
  if (pattern === "/assistants/count") { send(200, searchLangGraphAssistants(await allAssistants(), admission.search!).items.length); return; }
  if (pattern === "/assistants/{assistant_id}" && match.route.method === "GET") { send(200, (await assistantOf(assistantId!, true)).assistant); return; }
  // An assistant's subgraphs are its entry's, read as that entry's own authorized subgraph list (every level; the namespace and `recurse` choose from it here).
  if (pattern === "/assistants/{assistant_id}/subgraphs" || pattern === "/assistants/{assistant_id}/subgraphs/{namespace}") {
    const { entry } = await assistantOf(assistantId!);
    const read = await studio(`/studio/v1/entries/${encodeURIComponent(entry)}/subgraphs?recurse=true`);
    if (read.status !== 200 || !object(read.value) || !Array.isArray((read.value as { subgraphs?: unknown }).subgraphs)) throw new Refusal(read.status === 200 ? 502 : read.status);
    send(200, toLangGraphSubgraphs(read.value as never, admission.query === "recurse=true", Object.hasOwn(match.params, "namespace") ? match.params.namespace : undefined));
    return;
  }
  // An assistant's graph and schemas are its entry's, read as that entry's own authorized operations.
  if (pattern === "/assistants/{assistant_id}/graph" || pattern === "/assistants/{assistant_id}/schemas") {
    const { entry } = await assistantOf(assistantId!);
    const graph = pattern.endsWith("/graph");
    const read = await studio(`/studio/v1/entries/${encodeURIComponent(entry)}/${graph ? "graph" : "schemas"}${admission.query === "" ? "" : `?${admission.query}`}`);
    if (read.status !== 200 || !object(read.value)) throw new Refusal(read.status === 200 ? 502 : read.status);
    send(200, graph ? toLangGraphGraph(read.value as never) : toLangGraphSchemas(read.value as never));
    return;
  }
  if (pattern === "/assistants/{assistant_id}/versions") {
    const { assistant, held } = await assistantOf(assistantId!, true);
    const versions = held === undefined ? [assistant] : [...held.versions].reverse().map(item => toLangGraphAssistant({ entry: { id: held.entryId, label: held.entryId }, preset: held, version: item.version }));
    sendAssistantPage(versions, admission.search!);
    return;
  }

  if (pattern === "/threads/prune") { await prune(admission.body!.threadIds as string[]); return; }

  if (match.route.delegate !== undefined) { await delegated(context, admission, id => assistantOf(id, false, true), isBridgeEntry); return; }

  // A v3 protocol command (thread-stream.ts): one the mount cannot carry is answered with the protocol's error envelope; an
  // `input.respond` resumes the thread's waiting run as a LangGraph command does; `run.start` goes on as a thread run start.
  const protocol = admission.protocol;
  const protocolAnswer = (result: Json) => send(200, { type: "success", id: protocol!.id, result });
  if (protocol !== undefined && "error" in protocol) { send(200, { type: "error", id: protocol.id, error: protocol.error, message: protocol.message }); return; }
  if (protocol !== undefined && "resume" in protocol) {
    const command: LangGraphCommand = { resume: protocol.resume, ...(protocol.update === undefined ? {} : { update: protocol.update }), ...(protocol.goto === undefined ? {} : { goto: protocol.goto }) };
    // The interrupt reaches the stream as the run reaches it, a moment before Studio records the run as waiting: while the thread's
    // run is still running, the answer waits for that (bounded), as an answer sent right after `input.requested` must not be lost.
    // It stops when the client leaves, and backs off (100 ms doubling to 1 s), so one answer costs a few reads, not a poll storm.
    const deadline = Date.now() + RESPOND_SETTLE_MS;
    let resumed: Awaited<ReturnType<typeof resumeWith>>;
    for (let delay = 100; ; delay = Math.min(delay * 2, 1000)) {
      try { resumed = await resumeWith(command, undefined, undefined); break; }
      catch (error) {
        if (!(error instanceof Refusal) || error.status !== 409 || Date.now() + delay > deadline || context.res.destroyed) throw error;
        const running = await studio(`/studio/v1/threads/${encodeURIComponent(threadId!)}/runs?status=running,queued&limit=1`);
        if (running.status !== 200 || !Array.isArray(field(running.value, "runs")) || (field(running.value, "runs") as unknown[]).length === 0) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
        if (context.res.destroyed) throw error;
      }
    }
    noteCommandRun(threadId!, resumed.id);
    protocolAnswer({});
    return;
  }

  // Every other operation is the admitted Studio operation itself, forwarded with this request's decision.
  let body = admission.body;
  const stream = pattern.endsWith("/stream");
  // The v3 event stream reads Studio's thread stream (an SSE answer) and re-frames it (thread-stream.ts).
  const events = pattern === "/threads/{thread_id}/stream/events";
  // Only the POST run starts (runs, runs/stream, runs/wait) turn Studio's 400 into LangGraph's 422; no other sub-route does.
  const startsRun = match.route.method === "POST" && (pattern === "/threads/{thread_id}/runs" || pattern === "/threads/{thread_id}/runs/stream" || pattern === "/threads/{thread_id}/runs/wait" || pattern === "/threads/{thread_id}/commands");
  // A command's run is the thread's waiting run, resumed; `/runs/wait` then joins it and `/runs/stream` follows it from the resume.
  let followed: { readonly id: string; readonly path: string; readonly cursor?: string } | undefined;
  // A stateless start (or batch) that asked to keep its thread: its answer names the thread Studio created.
  const keeps = match.route.method === "POST" && (pattern === "/runs" || pattern === "/runs/wait" || pattern === "/runs/stream") && admission.body?.onCompletion === "keep";
  // Writes. An implicit assistant (a graph id) is read-only; a preset is authorized as its own read above, and a refusal hides as 404.
  if (pattern === "/assistants/{assistant_id}" || pattern === "/assistants/{assistant_id}/latest") {
    const { held } = await assistantOf(assistantId!);
    if (held === undefined) throw new Refusal(pattern.endsWith("/latest") ? 422 : 409);
    // Studio's preset update merges the fields into the stored version inside its own write (the store's compare-and-set), so two
    // updates that arrive together both land; the mount reads nothing to build the new version.
    if (admission.patch !== undefined) {
      const { metadata, ...config } = admission.patch as Json;
      body = { config, ...(metadata === undefined ? {} : { metadata }) };
    }
  }
  if (admission.assistantId !== undefined) {
    const assistant = await runStartAssistant(admission.assistantId);
    // `context` and `configurable` reach only a Python LangGraph bridge graph; anywhere else they would do nothing, so they are refused.
    // `recursion_limit` is placed on that graph's run and dropped for any other entry (Studio reads `recursionLimit` as free metadata there).
    if (admission.settings === true || admission.recursionLimit !== undefined) {
      const view = assistant.view ?? await entryRead(`/studio/v1/entries/${encodeURIComponent(assistant.entry)}`, "getEntry", "read", true)
        .then(read => read.status === 200 && object(read.value) && field(read.value, "id") === assistant.entry ? read.value as unknown as StudioEntry : undefined);
      // A hidden entry reads exactly as a missing assistant.
      if (view === undefined) throw runStartMiss(admission.assistantId);
      const bridge = view.kind === "bridge" && Object.hasOwn(view, "framework") && view.framework === "langgraph";
      if (admission.settings === true && !bridge) throw new Refusal(422);
      if (bridge && admission.recursionLimit !== undefined) {
        const metadata = (body?.metadata ?? {}) as Json;
        if (Object.hasOwn(metadata, "recursionLimit") && metadata.recursionLimit !== admission.recursionLimit) throw new Refusal(422);
        body = { ...body, metadata: { ...metadata, recursionLimit: admission.recursionLimit } };
      }
    }
    // The protocol's run.start on a thread whose run waits at an interrupt resumes that run with the input as its answer.
    if (protocol !== undefined && body !== undefined && body.input !== null && body.input !== undefined) {
      const waiting = await studio(`/studio/v1/threads/${encodeURIComponent(threadId!)}/runs?status=waiting&limit=1`);
      if (waiting.status === 200 && object(waiting.value) && Array.isArray(field(waiting.value, "runs")) && (field(waiting.value, "runs") as unknown[]).length > 0) {
        const resumed = await resumeWith({ resume: body.input }, assistant.entry, undefined);
        noteCommandRun(threadId!, resumed.id);
        protocolAnswer({ run_id: resumed.id });
        return;
      }
    }
    if (admission.command !== undefined) {
      const background = pattern === "/threads/{thread_id}/runs";
      const resumed = await resumeWith(admission.command, assistant.entry, background ? undefined : stream ? "stream" : "join");
      if (background) { const id = createdId(resumed.view); send(200, toLangGraphCreatedRun(await withRequest(resumed.view) as unknown as StudioRunView), { "content-location": langgraphRunLocation(threadId, id) }); return; }
      const path = `/studio/v1/runs/${encodeURIComponent(resumed.id)}/${stream ? "stream" : "join"}`;
      followed = { id: resumed.id, path, ...(resumed.cursor === undefined ? {} : { cursor: resumed.cursor }) };
      body = undefined;
    } else body = { ...body, entry: assistant.entry, preset: assistant.preset };
  }
  // A create with supersteps names its graph as the SDK does, in `metadata.graph_id` (or the body's `graph_id`): the thread is created for that
  // entry so the seed can write its native state. An entry this caller cannot read (a LangGraph owner filter hides an entry only as an assistant, so a stamped caller still resolves it), or none, leaves the thread unbound; the seed then answers
  // the reference's "created, but the state update failed" form.
  if (pattern === "/threads" && match.route.method === "POST" && admission.seed?.metadataGraphId !== undefined && body !== undefined && !Object.hasOwn(body, "entryId")) {
    const read = await entryRead(`/studio/v1/entries/${encodeURIComponent(admission.seed.metadataGraphId)}`, "getEntry", "read", true);
    if (read.status === 200 && object(read.value) && field(read.value, "id") === admission.seed.metadataGraphId) body = { ...body, entryId: admission.seed.metadataGraphId };
  }
  if (admission.assistantIds !== undefined) {
    // Each run's assistant is authorized as its own read, in order; the first refusal refuses the batch before anything starts.
    const runs = (body as { readonly runs: readonly Json[] }).runs, resolved: Json[] = [];
    for (const [index, id] of admission.assistantIds.entries()) {
      const assistant = await runStartAssistant(id);
      resolved.push({ ...runs[index], entry: assistant.entry, preset: assistant.preset });
    }
    body = { runs: resolved };
  }
  if (runId !== undefined && (pattern !== "/threads/{thread_id}/runs/{run_id}" || match.route.method === "DELETE")) await ownRun();
  // run_ids beside a thread_id are scoped to it: a run of another thread, or one this caller cannot read, refuses the
  // whole request (404) before anything is cancelled. The selector sent to Studio carries the run ids only.
  if (pattern === "/runs/cancel" && admission.scopeThread !== undefined && Array.isArray(body?.runIds)) {
    for (const id of body.runIds as string[]) {
      const run = await studio(`/studio/v1/runs/${encodeURIComponent(id)}`);
      if (run.status !== 200 || field(run.value, "threadId") !== admission.scopeThread) throw new Refusal(404);
    }
  }
  const prefer = (pattern === "/threads/{thread_id}/runs" || pattern === "/runs" || pattern === "/threads/{thread_id}/commands") && match.route.method === "POST" ? "respond-async" : null;
  const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  // A run this route starts carries the decision on the one assistant it uses, as a Studio run route does (preset-decision.ts).
  const studioTarget = followed?.path ?? admission.studioPath ?? match.studioPath;
  const presetDecision = followed !== undefined || !Object.hasOwn(context, "presetDecisionFor") || context.presetDecisionFor === undefined ? undefined
    : await context.presetDecisionFor(match.route.studioMethod, studioTarget, encoded);
  await new Promise<void>((resolve, reject) => {
    const principal = Object.hasOwn(context, "principal") ? context.principal : undefined;
    void forwardRequest(context.req, context.res, {
      ...(presetDecision === undefined ? {} : { presetDecision }),
      upstream: { ...context.upstream, path: `${studioTarget}${admission.query === "" || (followed !== undefined && !stream) ? "" : `?${admission.query}`}` },
      method: followed === undefined ? match.route.studioMethod : "GET",
      authorization: `Bearer ${context.upstream.token}`,
      headers: {
        prefer, "content-type": encoded === undefined ? null : "application/json", "content-length": encoded === undefined ? null : String(encoded.length),
        accept: stream || events ? "text/event-stream" : "application/json", "transfer-encoding": null, "x-request-id": requestId,
        // The LangGraph SDK's -1 means "replay from the start": Studio's cursor for that is no header.
        // A resumed run's stream starts after the last event it had stored before the resume.
        // The v3 event stream's cursor is its own seq (the filter's `since`): Studio's stream is always read from the start.
        ...(followed !== undefined ? { "last-event-id": followed.cursor ?? null } : events || context.req.headers["last-event-id"] === "-1" ? { "last-event-id": null } : {})
      },
      ...(principal === undefined ? {} : { actor: receiptActor(principal) }),
      ...(followed !== undefined ? {} : Object.hasOwn(context, "threadStamp") && context.threadStamp !== undefined ? { threadStamp: JSON.stringify(context.threadStamp) } : {}),
      // A resumed run's join or stream is a read: the create's thread stamp, create permission and list scope do not apply to it.
      ...(followed === undefined && Object.hasOwn(context, "threadCreate") && context.threadCreate === true ? { threadCreate: true } : {}),
      ...(followed === undefined && Object.hasOwn(context, "checkpointRead") && context.checkpointRead !== undefined ? { checkpointRead: context.checkpointRead } : {}),
      ...(followed === undefined && Object.hasOwn(context, "threadScope") && context.threadScope !== undefined ? { threadScope: JSON.stringify(context.threadScope) } : {}),
      ...(Object.hasOwn(context, "projectScope") && context.projectScope !== undefined ? { projectScope: JSON.stringify(context.projectScope) } : {}),
      body: encoded ?? Buffer.alloc(0),
      finishOnDisconnect: Object.hasOwn(context, "finishOnDisconnect") && context.finishOnDisconnect === true,
      onUnavailable: () => reject(new Refusal(502)),
      onAnswer: async (upstream) => {
        try {
          const status = upstream.statusCode ?? 502;
          if (events && status === 200) { await pipeThreadStream(upstream, context.res, threadId!, admission.events!, context.cors); return; }
          if (stream && status === 200) {
            const location = /^\/studio\/v1\/runs\/([^/?]+)$/.exec(typeof upstream.headers.location === "string" ? upstream.headers.location : "");
            const id = followed?.id ?? runId ?? (location === null ? undefined : decodeURIComponent(location[1]!));
            if (pattern === "/threads/{thread_id}/stream") {
              await pipeStream(upstream, context.res, undefined, threadId, context.cors, context.req.headers["last-event-id"]);
              return;
            }
            if (id === undefined) { upstream.resume(); throw new Refusal(502); }
            // A stateless run that keeps its thread names it, as a thread run's stream does; the run was started by this request.
            let kept: string | undefined;
            if (threadId === undefined && followed === undefined && keeps) {
              const view = await upstreamCall("GET", `/studio/v1/runs/${encodeURIComponent(id)}`).catch(() => undefined);
              const named = view === undefined ? undefined : field(view.value, "threadId");
              if (typeof named === "string") kept = named;
            }
            await pipeStream(upstream, context.res, id, threadId ?? kept, context.cors);
            return;
          }
          const { value } = await readAnswer(upstream);
          // Studio answers a state write at a checkpoint no run of the thread recorded with 404 checkpoint_not_found; the LangGraph
          // wire refuses that update body with 422, the same as any other body it cannot apply.
          const unknownCheckpointWrite = status === 404 && pattern === "/threads/{thread_id}/state" && match.route.method === "POST"
            && object(value) && object(field(value, "error")) && field(field(value, "error"), "code") === "checkpoint_not_found";
          // A refused providerFileId stays 400 on a run start: it is the one 400 that is not a body the wire cannot apply.
          const refusedFileId = status === 400 && object(value) && object(field(value, "error")) && field(field(value, "error"), "code") === "provider_file_id_not_allowed";
          // LangGraph lists nothing for a checkpoint id it does not hold; Studio's 404 for an unknown thread is not this code.
          if (status === 404 && admission.checkpointId !== undefined && pattern === "/threads/{thread_id}/history"
            && field(field(value, "error"), "code") === "checkpoint_not_found") { send(200, []); return; }
          // An update naming a node the graph does not declare: Studio's 422 carries the refusal; LangGraph answers 400 with a fixed detail.
          const unknownNode = langgraphStateUpdateRefusal(match.route.method, pattern, status, value);
          if (unknownNode !== undefined) throw new Refusal(unknownNode.status, { ...subject, reason: unknownNode.reason });
          if (status < 200 || status >= 300) throw new Refusal(status === 400 && startsRun && !refusedFileId || unknownCheckpointWrite ? 422 : status, { ...subject, ...upstreamCode(value) });
          if (protocol !== undefined) { const id = createdId(value); noteCommandRun(threadId!, id); protocolAnswer({ run_id: id }); }
          else await translateAnswer(value);
        } catch (error) { reject(error); return; }
        resolve();
      }
    }).then(resolve, reject);
  });

  /**
   * A listed run as a LangGraph run. A list item carries no cancellation policy and no request, so each run is read as its own
   * run (authorized like any read): the list then agrees with GET of the run, in its cancellation, `metadata` and `kwargs`. A run
   * this caller may not read as its own keeps the list item's fields.
   */
  async function listedRun(run: StudioRunListItem): Promise<Json> {
    return toLangGraphRun(await withRequest(run) as never);
  }
  /**
   * A run as its own read with its `request` (`?include=request`, authorized as `getRun`): the run objects Studio's start and list
   * answers build carry no request, and the default run view never does. The run itself when that read is refused or fails.
   */
  async function withRequest(run: unknown): Promise<unknown> {
    const id = field(run, "id");
    if (typeof id !== "string") return run;
    const read = await studio(`/studio/v1/runs/${encodeURIComponent(id)}?include=request`).catch(() => ({ status: 502, value: undefined }));
    return read.status === 200 && object(read.value) && field(read.value, "id") === id ? read.value : run;
  }
  /**
   * LangGraph's thread prune (`delete` strategy): each id is authorized as its own `deleteThread` first, as Studio's own prune
   * mount does, and then pruned alone with this request's scope. A refused, missing or busy id is skipped, never named.
   */
  async function prune(ids: readonly string[]): Promise<void> {
    let pruned = 0;
    for (const id of ids) {
      if (await context.authorize("DELETE", `/studio/v1/threads/${encodeURIComponent(id)}`) !== undefined) continue;
      const headers = new Headers({ authorization: `Bearer ${context.upstream.token}`, "content-type": "application/json" });
      const scope = Object.hasOwn(context, "threadScope") ? context.threadScope : undefined;
      if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
      const actor = receiptActor(Object.hasOwn(context, "principal") ? context.principal : undefined);
      if (actor !== undefined) headers.set("x-omega-actor", actor);
      forwardTraceContext(headers, context.req.headers);
      const host = context.upstream.host.includes(":") ? `[${context.upstream.host}]` : context.upstream.host;
      const response = await fetch(`http://${host}:${context.upstream.port}/studio/v1/threads/prune`, {
        method: "POST", headers, body: JSON.stringify({ threadIds: [id], strategy: "delete" }), redirect: "error", signal: AbortSignal.timeout(60_000)
      });
      if (!response.ok) throw new Refusal(response.status);
      const result: unknown = await response.json().catch(() => undefined);
      const deleted = field(result, "deleted");
      if (Array.isArray(deleted)) pruned += deleted.length;
    }
    send(200, { pruned_count: pruned });
  }
  /** The page of a list whose status the mount filters itself (translate.ts LangGraphPostFilter). */
  function paged(items: readonly Json[]): readonly Json[] {
    const filter = admission.postFilter;
    if (filter === undefined) return items;
    const status = Object.hasOwn(filter, "status") ? filter.status : undefined;
    const sort = Object.hasOwn(filter, "sort") ? filter.sort : undefined;
    return (sort === undefined ? items : sortedByStatus(items, sort.order))
      .filter(item => status === undefined || Object.hasOwn(item, "status") && item.status === status).slice(filter.offset, filter.offset + filter.limit);
  }
  /** Threads ordered by their LangGraph status word (as langgraph-api orders them); equal statuses keep creation order in either direction. */
  function sortedByStatus(items: readonly Json[], order: "asc" | "desc"): readonly Json[] {
    const text = (item: Json, key: string) => typeof item[key] === "string" ? item[key] : "";
    const creation = [...items].sort((a, b) => text(a, "created_at") < text(b, "created_at") ? -1 : text(a, "created_at") > text(b, "created_at") ? 1 : text(a, "thread_id") < text(b, "thread_id") ? -1 : 1);
    return creation.sort((a, b) => text(a, "status") === text(b, "status") ? 0 : (text(a, "status") < text(b, "status") ? -1 : 1) * (order === "asc" ? 1 : -1));
  }
  /**
   * A thread's state values as GET /threads/{id}/state reads them (the state-read decision applies) and its native interrupts: values null for a
   * refused read or a thread with no state, as langgraph-api answers, and interrupts {} for any thread without native state. Hidden equals missing.
   * `readable` is that read decision itself: false for a refused or non-200 read, which then shows nothing of the thread's state.
   */
  async function stateOf(id: string): Promise<{ values: unknown; interrupts: Json; readable: boolean }> {
    const read = await studio(`/studio/v1/threads/${encodeURIComponent(id)}/state`);
    if (read.status !== 200 || !object(read.value)) return { values: null, interrupts: {}, readable: false };
    const thread = read.value as unknown as StudioThreadState;
    return {
      values: thread.state === null || thread.state === undefined
        ? (thread.native === undefined ? null : toLangGraphState(id, null, thread.native).values)
        : toLangGraphState(id, thread.state, thread.native).values,
      interrupts: toLangGraphThreadInterrupts(thread.native), readable: true
    };
  }
  /** Each item's state read once, at most STATE_READS_AT_ONCE in flight; a read that throws gives no state for that thread only. Result order is the items' order. */
  async function boundedStates(items: readonly Json[]): Promise<Array<{ values: unknown; interrupts: Json; readable: boolean }>> {
    const out = Array.from({ length: items.length }, () => ({ values: null as unknown, interrupts: {} as Json, readable: false }));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < items.length) {
        const index = next++;
        try { out[index] = await stateOf(items[index]!.thread_id as string); } catch { /* no state for this thread */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(STATE_READS_AT_ONCE, items.length) }, worker));
    return out;
  }
  /**
   * A thread search's page projected onto its `select` (with `extracted` when the search extracted values), as LangGraph answers it.
   * Studio extracts from the list scope; each thread's `extracted` then passes the same state-read decision as its `values`: a thread whose
   * read is refused, fails or is not 200 answers the extract of a thread with no state (each alias null). One state read per thread serves both.
   */
  async function selected(listed: readonly Json[]): Promise<readonly Json[]> {
    const fields = admission.threadSelect;
    const extracting = listed.some(item => Object.hasOwn(item, "extracted"));
    const states = extracting || fields !== undefined && (fields.includes("values") || fields.includes("interrupts")) ? await boundedStates(listed) : [];
    const items = extracting ? listed.map((item, index) => gatedExtract(item, states[index]!.readable)) : listed;
    if (fields === undefined) return items;
    return items.map((item, index) => {
      const out: Json = {};
      for (const key of [...fields, "extracted"]) if (Object.hasOwn(item, key)) out[key] = item[key];
      if (fields.includes("values")) out.values = states[index]!.values;
      if (fields.includes("interrupts")) out.interrupts = states[index]!.interrupts;
      if (fields.includes("config")) out.config = { configurable: {} };
      return out;
    });
  }
  /** A listed thread's `extracted` for a state read that was refused (`readable` false): each alias null, as for a thread with no state. */
  function gatedExtract(item: Json, readable: boolean): Json {
    if (readable || !Object.hasOwn(item, "extracted")) return item;
    const extracted = item.extracted;
    const aliases = object(extracted) ? Object.keys(extracted) : [];
    return { ...item, extracted: Object.fromEntries(aliases.map(alias => [alias, null])) as Json };
  }
  /** The assistant a preset write answers: for a caller the one preset read decision refuses, its id, graph and name only. */
  async function assistantAnswer(value: Json): Promise<Json> {
    const readable = Object.hasOwn(context, "presetReadable") ? context.presetReadable : undefined;
    const entryId = field(value, "entryId") as string;
    if (readable !== undefined && !await readable(field(value, "id") as string)) return { assistant_id: field(value, "id"), graph_id: entryId, name: field(value, "name") };
    return toLangGraphAssistant({ entry: { id: entryId, label: entryId }, preset: value as unknown as StudioPreset });
  }
  /**
   * A thread create with supersteps, after the thread exists (created as any create, with its stamp and admission): seed it through Studio's
   * seedThread, decided as its own operation with this request's identity, and answer as langgraph-api does. A seed that is not applied (no
   * graph, an entry that cannot seed, a refused or failed write) is 201 `{detail}` naming the thread and nothing of the cause: the thread exists
   * and holds no state. A superstep with no updates is 400 after the create. An applied seed answers the thread with its `values` and
   * `interrupts` from one state read (`stateOf`).
   */
  async function seededThread(created: unknown, seed: LangGraphThreadSeed): Promise<void> {
    const id = field(created, "id");
    if (typeof id !== "string") throw new Refusal(502);
    const named = langgraphSubjectId(id);
    const failed = () => send(201, { detail: named === undefined ? "Thread was created, but there were problems updating the state." : `Thread ${named} was created, but there were problems updating the state.` });
    if (seed.noUpdates) { send(400, { detail: "No updates provided" }); return; }
    if (typeof field(created, "entryId") !== "string") { failed(); return; }
    const path = `/studio/v1/threads/${encodeURIComponent(id)}/seed`;
    const decided = context.authorizeScoped !== undefined ? await context.authorizeScoped("POST", path) : { refused: await context.authorize("POST", path) };
    const scope = Object.hasOwn(decided, "scope") ? decided.scope : undefined;
    if (decided.refused !== undefined || scope === null) { failed(); return; }
    const seeded = await upstreamCall("POST", path, { supersteps: seed.supersteps as unknown as Json[] }, undefined, scope).catch(() => ({ status: 502, value: undefined }));
    if (seeded.status !== 200 || !object(seeded.value)) { failed(); return; }
    const { values, interrupts } = await stateOf(id);
    send(200, { ...toLangGraphThread(seeded.value as unknown as StudioThread), values, interrupts });
  }
  async function translateAnswer(value: unknown): Promise<void> {
    if (!object(value)) throw new Refusal(502);
    switch (pattern) {
      case "/assistants": case "/assistants/{assistant_id}/latest": send(200, await assistantAnswer(value)); return;
      case "/assistants/{assistant_id}":
        if (match.route.method === "DELETE") noContent(); else send(200, await assistantAnswer(value));
        return;
      case "/threads":
        if (admission.seed !== undefined) { await seededThread(value, admission.seed); return; }
        send(200, toLangGraphThread(value as unknown as StudioThread));
        return;
      case "/threads/count": send(200, field(value, "count")); return;
      case "/threads/search": send(200, await selected(paged((value as unknown as StudioThreadList).threads.map(toLangGraphThread)))); return;
      case "/threads/{thread_id}":
        if (match.route.method === "DELETE") noContent(); else send(200, toLangGraphThread(value as unknown as StudioThread));
        return;
      case "/threads/{thread_id}/state":
        // update_state answers LangGraph's `{checkpoint}` of the new state; a read answers the state itself.
        if (match.route.method === "POST") send(200, { checkpoint: toLangGraphState(threadId!, (value as unknown as StudioThreadStateUpdateResult).state).checkpoint });
        else { const thread = value as unknown as StudioThreadState; send(200, toLangGraphState(threadId!, thread.state, thread.native)); }
        return;
      case "/threads/{thread_id}/state/{checkpoint_id}": case "/threads/{thread_id}/state/checkpoint": {
        const thread = value as unknown as StudioThreadState;
        const answer = toLangGraphState(threadId!, thread.state, thread.native);
        // A bridge thread's checkpoint names its parent, as LangGraph does: the checkpoint before it in the thread's history. The history
        // read is its own admitted read (the decision for thread history), made after the state's, and only for an answer that holds a checkpoint.
        const id = thread.native === undefined || thread.state === null ? undefined : thread.state.checkpointId;
        const parent = id === undefined || id === null ? undefined : await parentCheckpointOf(threadId!, id, nativeCheckpointIdOf(thread));
        send(200, parent === undefined ? answer : { ...answer, parent_checkpoint: { thread_id: threadId, checkpoint_ns: "", checkpoint_id: parent } }); return;
      }
      case "/threads/{thread_id}/copy": send(200, toLangGraphThread(value as unknown as StudioThread)); return;
      case "/threads/{thread_id}/history":
      {
        // History is newest first: the next row is the checkpoint before this one. A checkpoint filter keeps only that row.
        const first = value as unknown as { items: readonly StudioCheckpointState[]; before?: string | null };
        const asked = admission.historyLimit;
        const body = admission.body;
        const cursor = object(body) && typeof field(body, "before") === "string" ? field(body, "before") as string : undefined;
        const metadata = object(body) ? field(body, "metadata") : undefined;
        // Studio's page holds markers and twins the wire does not list: read further pages until the client's limit is filled or the history ends.
        let listed: ReadonlySet<string> = new Set<string>();
        let items = [...first.items], next = first.before ?? null, reads = 0;
        let rows = langgraphHistoryRows(items, asked, listed);
        const fill = async (): Promise<void> => {
          rows = langgraphHistoryRows(items, asked, listed);
          for (; asked !== undefined && admission.checkpointId === undefined && rows.length < asked && next !== null && reads < HISTORY_EXTRA_READS; reads += 1) {
            const page = await studio(`/studio/v1/threads/${encodeURIComponent(threadId!)}/history?limit=${Math.min(200, asked + 1)}&before=${encodeURIComponent(next)}`
              + (metadata === undefined ? "" : `&metadata=${encodeURIComponent(JSON.stringify(metadata))}`));
            // A failed page ends the walk for good: it is not read again when the walk goes on below.
            if (page.status !== 200 || !object(page.value) || !Array.isArray(field(page.value, "items"))) { next = null; break; }
            items = [...items, ...(field(page.value, "items") as readonly StudioCheckpointState[])];
            const more = field(page.value, "before");
            next = typeof more === "string" ? more : null;
            rows = langgraphHistoryRows(items, asked, listed);
          }
        };
        await fill();
        // A page that continues after a row (`before`) must not list that row's twins again. Only a page with native rows can hold one, and
        // the row's native changes the page only when a listed row has it: then the walk goes on with it seeded, from the rows already read
        // (the same pages and rows as a walk seeded from the start).
        if (cursor !== undefined && admission.checkpointId === undefined && first.items.some(item => nativeCheckpointIdOf(item) !== undefined)) {
          const answered = new Set(rows.map(item => nativeCheckpointIdOf(item)).filter((id): id is string => id !== undefined));
          const id = answered.size === 0 ? undefined : await cursorNativeIdOf(threadId!, cursor, answered, new Set(items.map(item => item.checkpoint.id)));
          if (id !== undefined && answered.has(id)) { listed = new Set([id]); await fill(); }
        }
        send(200, rows.map((item, index) => ({ item, parent: rows[index + 1]?.checkpoint.id ?? null }))
          .filter(({ item }) => admission.checkpointId === undefined || item.checkpoint.id === admission.checkpointId)
          .map(({ item, parent }) => toLangGraphCheckpoint(threadId!, item, parent))); return;
      }
      case "/threads/{thread_id}/runs":
        if (match.route.method === "GET") send(200, admission.postFilter === undefined ? await Promise.all((value as unknown as StudioRunListPage).runs.map(listedRun)) : await langgraphFilteredRunPage((value as unknown as StudioRunListPage).runs, admission.postFilter, listedRun));
        else send(200, toLangGraphCreatedRun(await withRequest(value) as unknown as StudioRunView), { "content-location": langgraphRunLocation(threadId, createdId(value)) });
        return;
      case "/runs": send(200, toLangGraphCreatedRun(await withRequest(value) as unknown as StudioRunView), { "content-location": langgraphRunLocation(undefined, createdId(value)) }); return;
      case "/runs/batch": send(200, await Promise.all(((value as unknown as { runs: readonly StudioRunView[] }).runs).map(async run => toLangGraphRun(await withRequest(run) as never)))); return;
      case "/runs/wait":
      case "/threads/{thread_id}/runs/wait": {
        const id = createdId(value);
        // A stateless run that keeps its thread names it and the run, as LangGraph's wait does.
        const kept = keeps ? field(value, "threadId") : undefined;
        send(200, await runValues(id, value, pattern === "/runs/wait" && kept === undefined), { "content-location": langgraphRunLocation(typeof kept === "string" ? kept : threadId, id) }); return;
      }
      case "/threads/{thread_id}/runs/{run_id}":
        if (match.route.method === "DELETE") { noContent(); return; }
        if (field(value, "threadId") !== threadId) throw new Refusal(404, subject);
        send(200, toLangGraphRun(await withRequest(value) as unknown as StudioRunView)); return;
      case "/runs/cancel": case "/threads/{thread_id}/runs/{run_id}/cancel": noContent(); return;
      case "/threads/{thread_id}/runs/{run_id}/join": send(200, await runValues(runId!, value)); return;
      default: throw new Refusal(404, subject);
    }
  }
}


/**
 * A crons or store route: the front serves these itself, so the translated request (the Studio method, path, query and body)
 * goes to that front mount, which authorizes it exactly as it would the Studio route (action table, policy scope, resource-hiding
 * 404s, Idempotency-Key scoping) and answers; its answer is read here and shaped as LangGraph's. Any refusal is LangGraph's
 * fixed `{detail}` for its status. A request's `assistant_id` is resolved (and authorized as a read of that assistant) before the hand-off.
 */
async function delegated(context: ServeMountContext, admission: LangGraphAdmission,
  assistantOf: (id: string) => Promise<{ readonly entry: string; readonly preset: { readonly id: string } | null }>,
  isBridgeEntry: (entryId: string) => Promise<boolean | undefined>): Promise<void> {
  const { route } = admission.match;
  const path = admission.match.studioPath;
  const target = (context.mounts ?? []).find(candidate => candidate.name !== "langgraph" && candidate.name !== "studio"
    && candidate.matches({ method: route.studioMethod, pathname: path, studioPage: false }));
  if (target === undefined) { context.req.resume(); throw new Refusal(404); }
  /** One request to the front mount that serves this route, answered with that mount's own authorization; nothing is sent to the caller. */
  const forward = async (method: string, pathname: string, query: string, bytes: Buffer | undefined) => {
    const request = Object.assign(Readable.from(bytes === undefined ? [] : [bytes]), {
      url: `${pathname}${query === "" ? "" : `?${query}`}`, method, headers: context.req.headers
    }) as unknown as IncomingMessage;
    const original = originalIdempotencyKeys.get(context.req);
    if (original !== undefined) originalIdempotencyKeys.set(request, original);
    let result: { readonly status: number; readonly value: unknown; readonly code?: string; readonly message?: string } | undefined;
    const { body: _unused, ...rest } = context;
    void _unused;
    await target.handle({
      ...rest, req: request, method, pathname, ...(bytes === undefined ? {} : { body: bytes }),
      sendJson: (status, value) => { result = { status, value }; },
      sendError: (status, code, message) => { result = { status, value: undefined, ...(typeof code === "string" ? { code } : {}), ...(typeof message === "string" ? { message } : {}) }; }
    });
    request.destroy();
    return result;
  };
  let body = admission.body;
  if (admission.assistantId !== undefined) {
    const assistant = await assistantOf(admission.assistantId);
    // A cron's `context` and `configurable` reach only a Python LangGraph bridge graph, as a run's do: anywhere else they are refused.
    if (admission.settings === true) {
      const bridge = await isBridgeEntry(assistant.entry);
      if (bridge === undefined) throw new Refusal(404);
      if (!bridge) throw new Refusal(422);
    }
    if (admission.assistantFilter === true) {
      if (assistant.preset !== null) throw new Refusal(422);
      body = { ...body, entry: assistant.entry };
    } else body = { ...body, entry: assistant.entry, preset: assistant.preset };
  }
  if (admission.settings === true && admission.assistantId === undefined && route.pattern === "/runs/crons/{cron_id}") {
    // An update names no assistant: the cron's own entry decides, read as the cron (a cron the caller may not read is a 404).
    const cron = await forward("GET", `/studio/v1/crons/${encodeURIComponent(admission.match.params.cron_id!)}`, "", undefined);
    const entry = cron !== undefined && cron.status === 200 ? field(cron.value, "entry") : undefined;
    if (typeof entry !== "string") throw new Refusal(404);
    const bridge = await isBridgeEntry(entry);
    if (bridge === undefined) throw new Refusal(404);
    if (!bridge) throw new Refusal(422);
  }
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  const answered = await forward(route.studioMethod, path, admission.query, bytes);
  if (answered === undefined || context.res.headersSent) throw new Refusal(502);
  const { status, value } = answered;
  // LangGraph's store answers a missing key as `null` (GET) and as a no-op (DELETE). Only the store's own "no live item" answer
  // is softened: a policy denial that hides the item stays the 404 Studio gives, and an item outside the caller's namespace scope
  // reads exactly as a missing one.
  if (route.pattern === "/store/items" && status === 404 && answered.message?.startsWith("No live item") === true) {
    if (route.method === "GET") { context.sendJson(200, null, false, { ...context.cors }); return; }
    if (route.method === "DELETE") { context.res.writeHead(204, { ...context.cors, "cache-control": "no-store", "x-content-type-options": "nosniff" }); context.res.end(); return; }
  }
  if (status < 200 || status >= 300) {
    // The code Studio refused with (kept only when it is a key of the fixed table). A Studio 400 on a cron create or update is a body
    // the wire cannot apply: LangGraph's 422, as for a run start; a refused provider file id stays 400 there too.
    const refusedCode = field(field(value, "error"), "code") ?? answered.code;
    const cronWrite = (route.pattern === "/runs/crons" || route.pattern === "/threads/{thread_id}/runs/crons" || route.pattern === "/runs/crons/{cron_id}") && route.method !== "DELETE" && !route.pattern.endsWith("/search") && !route.pattern.endsWith("/count");
    const refusedFileId = refusedCode === "provider_file_id_not_allowed";
    throw new Refusal(status === 400 && cronWrite && !refusedFileId ? 422 : status, typeof refusedCode === "string" ? upstreamCode({ error: { code: refusedCode } }) : {});
  }
  const send = (code: number, payload: unknown) => context.sendJson(code, payload, false, { ...context.cors });
  const noContent = () => { context.res.writeHead(204, { ...context.cors, "cache-control": "no-store", "x-content-type-options": "nosniff" }); context.res.end(); };
  const list = (key: string): readonly Json[] => { const items = field(value, key); return Array.isArray(items) ? items.filter(object) : []; };
  switch (route.pattern) {
    case "/runs/crons": case "/threads/{thread_id}/runs/crons": case "/runs/crons/{cron_id}":
      if (route.method === "DELETE") { send(200, {}); return; }
      if (!object(value)) throw new Refusal(502);
      send(200, toLangGraphCron(value)); return;
    case "/runs/crons/search": send(200, list("crons").map(cron => projectLangGraphCron(toLangGraphCron(cron), admission.cronSelect))); return;
    case "/runs/crons/count": {
      const count = field(value, "count");
      if (typeof count !== "number") throw new Refusal(502);
      send(200, count); return;
    }
    case "/store/items":
      if (route.method === "GET") { if (!object(value)) throw new Refusal(502); send(200, toLangGraphStoreItem(value)); return; }
      noContent(); return;
    case "/store/items/search": send(200, { items: list("items").map(item => ({ ...toLangGraphStoreItem(item), score: typeof item.score === "number" ? item.score : null })) }); return;
    case "/store/namespaces": send(200, { namespaces: Array.isArray(value) ? value : [] }); return;
    default: throw new Refusal(404);
  }
}
