import { setPresetDecision } from "../preset-decision.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalJson, compareWorkflowRunKeys, findProviderFileReference, PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE, type BinaryPart, type ContentPart, type WorkflowRunKey, withModelDispatcher } from "@omega/core";
import { carriesMcpServers, STUDIO_MCP_SERVERS_REFUSAL, isJsonValue, parseStudioChangeFrame, STUDIO_AUTH_CHALLENGE, parseStudioEntryRunRequest, type StudioChangeRun, type StudioResumeRequest, type StudioRunListItem as StudioRunListEntry, type StudioRunView } from "@omega/studio-protocol";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import type { ServeMount, ServeMountContext } from "./types.js";
import { forwardTraceContext, receiptActor } from "./studio.js";
import { ASK_PRINCIPAL_HEADER, serveAskPrincipals } from "../ask-principal.js";
import { ranWithPreset, resolvePresetTarget } from "./assistant-target.js";
import { taskHistory } from "./a2a-history.js";
import { a2aRunMetadata, taskMetadata } from "./a2a-task-metadata.js";
import { FilePushConfigStore, handlePushConfig, listPersistedPushScopeFiles, MemoryPushConfigStore, PushConfigError, pushConfigMethods, type PersistedPushScopeMeta, type PushConfigInput, type PushConfigStore } from "./a2a-push.js";
import { createPushDispatcher } from "./a2a-push-delivery.js";
import { a2aErrorInfo, ERROR_INFO_TYPE, OMEGA_ERROR_DOMAIN, restRequest, restResponse, restStreamFrame } from "./a2a-rest.js";
import { cardSigningKey, extendedCard, requestedExtensions, signCard, warnIfEphemeralCardSigningKey } from "./a2a-card.js";
import { pushJwks } from "./a2a-push-signing.js";
import { createTaskStream } from "./a2a-task-stream.js";
import { createRunChangeFeed, type RunChangeFeed } from "./a2a-change-feed.js";

/** A run as the task list reads it: the candidate scan names no tracing project. */
type StudioRunListItem = Omit<StudioRunListEntry, "project">;

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));
// A2A 1.0 §5.7: a v1 method ignores params fields it does not define. Its known fields are copied as own properties into
// an object without a prototype before any check, so an unknown field never reaches Studio, the run input, its metadata
// or a ListTasks page token. The 0.3 methods keep refusing fields outside their list.
const v1ParamFields = new Map<string, readonly string[]>([
  ["SendMessage", ["message", "configuration", "tenant", "metadata"]],
  ["SendStreamingMessage", ["message", "configuration", "tenant", "metadata"]],
  ["GetTask", ["id", "tenant", "historyLength"]],
  ["CancelTask", ["id", "tenant", "metadata"]],
  ["SubscribeToTask", ["id", "tenant"]],
  ["ListTasks", ["tenant", "pageSize", "pageToken", "contextId", "status", "statusTimestampAfter", "historyLength", "includeArtifacts"]]
]);
const knownParams = (value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of keys) if (Object.hasOwn(value, key)) copy[key] = value[key];
  return copy;
};
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value);
class A2aFault extends Error {
  constructor(readonly status: number, readonly code: number, message: string) {
    super(message);
  }
}
// Only the fetch wrapper's explicit local refusals prove that no upstream request was dispatched.
class A2aPreDispatchFault extends A2aFault {}
const invalid = () => new A2aFault(400, -32602, "Invalid or unsupported parameters");
const missing = () => new A2aFault(404, -32001, "Entry or task not found");
// The JSON-RPC binding answers an A2A or JSON-RPC protocol error with HTTP 200 and the error in the body, as the official A2A
// SDK servers do; their clients read a typed error only from a 200 response. Host and transport refusals keep their status:
// authorization, availability and draining (-32000), the 406 of a streaming call whose Accept excludes text/event-stream, and
// the 413 and 415 refusals made before the body is parsed. The fault keeps its own status for the HTTP+JSON binding (§11.6).
const jsonRpcStatus = (fault: A2aFault): number =>
  fault.code === -32000 || (fault.code === -32600 && [406, 413, 415].includes(fault.status)) ? fault.status : 200;
// The A2A 1.0 method names. Their JSON-RPC errors carry details in error.data as an array of objects that each hold "@type"
// (§9.5); the 0.3 names keep their own error shapes.
const v1Methods: readonly string[] = ["SendMessage", "SendStreamingMessage", "GetTask", "CancelTask", "ListTasks",
  "SubscribeToTask", "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs",
  "DeleteTaskPushNotificationConfig", "GetExtendedAgentCard"];
function a2aVersion(header: string | string[] | undefined): "0.3" | "1.0" {
  if (header === undefined || header === "") return "0.3";
  const match = typeof header === "string" ? /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?$/.exec(header) : null;
  const version = match ? `${match[1]}.${match[2]}` : undefined;
  if (version !== "0.3" && version !== "1.0") throw new A2aFault(200, -32009, "A2A version is not supported");
  return version;
}
// A message may carry several parts (A2A 1.0 §4.1.4/§4.1.6); more than this many are refused before any work.
const A2A_MAX_MESSAGE_PARTS = 32;
// Names the part by position only, never by its content.
const invalidPart = (index: number) => new A2aFault(400, -32602, `Invalid or unsupported parameters: message.parts[${index}]`);
const base64 = (value: string) => value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
// A file name is at most 255 code points with no control (Cc), format or bidi (Cf), lone surrogate (Cs) or line/paragraph
// separator character. The UTF-16 length bound comes first, so an oversized name is never spread.
const fileName = (value: unknown) => value === undefined ||
  (typeof value === "string" && value.length <= 510 && [...value].length <= 255 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value));
// A declared media type is kept trimmed and lowercased (media types are case-insensitive), and the whole stored string is
// what is validated: an RFC 6838 type/subtype, then at most 8 parameters, each ";" plus at most one space plus
// name=token or name="quoted" (no control, format or line character inside the quotes), no name twice, 255 characters in
// all. No other whitespace is allowed anywhere, so no line break, tab or other space reaches a provider (lens #6489 P2).
// Its kind is decided from the type/subtype alone.
const ESSENCE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/y;
const PARAMETER = /; ?([a-z0-9!#$&^_.+-]+)=(?:[a-z0-9!#$&^_.+-]+|"[^"\\\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]*")/uy;
const mediaTypeOf = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : undefined;
const essenceOf = (mediaType: string) => mediaType.split(";")[0]!.trim();
const mediaTypeValid = (value: unknown) => {
  const mediaType = mediaTypeOf(value);
  if (mediaType === undefined || mediaType.length > 255) return false;
  ESSENCE.lastIndex = 0;
  if (!ESSENCE.test(mediaType)) return false;
  const names = new Set<string>();
  for (let at = ESSENCE.lastIndex; at < mediaType.length; at = PARAMETER.lastIndex) {
    PARAMETER.lastIndex = at;
    const name = PARAMETER.exec(mediaType)?.[1];
    if (name === undefined || names.has(name) || names.size === 8) return false;
    names.add(name);
  }
  return true;
};
const binaryType = (mimeType: unknown): BinaryPart["type"] => {
  const essence = typeof mimeType === "string" ? essenceOf(mimeType) : "";
  // An SVG can reference external URLs, so it is a generic file rather than an image.
  if (essence === "image/svg+xml") return "file";
  const type = essence.split("/")[0]!;
  return type === "image" || type === "audio" || type === "video" ? type : "file";
};
// A part that is valid but unsupported carries no content at all, so no caller can forward what it referenced.
type MessagePart = { unsupported: true } | { unsupported: false; content: ContentPart; legacy?: { input: unknown } };
const UNSUPPORTED: MessagePart = { unsupported: true };
// §4.1.6/§5.7: one content field, optional object metadata, and ignored unknown fields. Text stays text, data becomes
// JSON text content, and inline files (0.3 file.bytes, 1.0 raw) become Omega file content. A file by URL (0.3 file.uri,
// 1.0 url) is valid but unsupported: a model provider could fetch it with the deployment's credentials or network.
// A part kind with no such representation is refused by its index.
function messagePart(part: unknown, index: number, v1: boolean): MessagePart {
  if (!object(part)) throw invalidPart(index);
  // Presence (not truthiness or object shape) selects data, including false, zero, empty strings and null.
  if (["text", "data", "file", "raw", "url"].filter((key) => Object.hasOwn(part, key)).length !== 1 ||
    (Object.hasOwn(part, "metadata") && !object(part.metadata)) ||
    !fileName(part.filename) ||
    (part.mediaType !== undefined && !mediaTypeValid(part.mediaType))) throw invalidPart(index);
  const mediaType = mediaTypeOf(part.mediaType), filename = part.filename as string | undefined;
  const textual = mediaType !== undefined && !["text/plain", "application/json"].includes(essenceOf(mediaType));
  if (typeof part.text === "string" && (part.kind === "text" || (v1 && part.kind === undefined))) {
    if (textual) return UNSUPPORTED;
    return { content: { type: "text", text: part.text, ...(mediaType === undefined ? {} : { mimeType: mediaType }) },
      legacy: { input: part.text }, unsupported: false };
  }
  if (Object.hasOwn(part, "data") && (part.kind === "data" || (v1 && part.kind === undefined))) {
    if (textual) {
      // Still an invalid part when the data cannot be encoded, before it is called unsupported.
      try { JSON.stringify(part.data); } catch { throw invalidPart(index); }
      return UNSUPPORTED;
    }
    let json: string;
    // A value too deeply nested to encode is an invalid part, not a server error.
    try { json = JSON.stringify(part.data); } catch { throw invalidPart(index); }
    return remoteContent(part.data) ? UNSUPPORTED : { content: { type: "text", text: json, mimeType: "application/json" },
      legacy: { input: part.data }, unsupported: false };
  }
  const attachment = part.file;
  if (object(attachment) && (part.kind === "file" || (v1 && part.kind === undefined)) &&
    only(attachment, ["uri", "bytes", "mimeType", "name"]) &&
    fileName(attachment.name) && (v1 || (part.mediaType === undefined && part.filename === undefined)) &&
    (attachment.mimeType === undefined || mediaTypeValid(attachment.mimeType)) &&
    ((typeof attachment.uri === "string" && URL.canParse(attachment.uri) && attachment.bytes === undefined) ||
      (typeof attachment.bytes === "string" && base64(attachment.bytes) && attachment.uri === undefined))) {
    // A file by URL is unsupported: no content object is built for it.
    if (attachment.uri !== undefined) return UNSUPPORTED;
    const mimeType = mediaTypeOf(attachment.mimeType ?? mediaType), name = (attachment.name ?? filename) as string | undefined;
    return { content: { type: binaryType(mimeType), data: attachment.bytes as string,
      ...(mimeType === undefined ? {} : { mimeType }), ...(name === undefined ? {} : { filename: name }) },
    unsupported: false };
  }
  const url = Object.hasOwn(part, "url") ? part.url : undefined;
  if (v1 && part.kind === undefined && ((typeof part.raw === "string" && base64(part.raw) && url === undefined) ||
    (typeof url === "string" && URL.canParse(url) && part.raw === undefined))) {
    if (url !== undefined) return UNSUPPORTED;
    const mimeType = mediaType;
    return { content: { type: binaryType(mimeType), data: part.raw as string,
      ...(mimeType === undefined ? {} : { mimeType }), ...(filename === undefined ? {} : { filename }) },
    unsupported: false };
  }
  throw invalidPart(index);
}
const states = { queued: "submitted", running: "working", waiting: "input-required", paused: "input-required",
  succeeded: "completed", failed: "failed", refused: "rejected", interrupted: "failed", cancelled: "canceled" } as const;
const v1States = { queued: "TASK_STATE_SUBMITTED", running: "TASK_STATE_WORKING",
  waiting: "TASK_STATE_INPUT_REQUIRED", paused: "TASK_STATE_INPUT_REQUIRED", succeeded: "TASK_STATE_COMPLETED",
  failed: "TASK_STATE_FAILED", refused: "TASK_STATE_REJECTED", interrupted: "TASK_STATE_FAILED", cancelled: "TASK_STATE_CANCELED" } as const;
/** The run owner of a route: the entry that runs, plus the preset when the route id names an assistant. */
type Owner = { readonly entryId: string; readonly presetId?: string; readonly preset?: { readonly incarnation: string | undefined; readonly createdAt: string | undefined } };
// On a preset route a task belongs to that preset only: a run of the same entry under another preset, or none, is foreign.
// A run of a preset created again under the same id (another incarnation) is foreign too.
function associated(run: StudioRunView, entry: string, id: string, presetId?: string, preset?: Owner["preset"]): StudioRunView {
  if (run.id !== id || run.entryId !== entry) throw missing();
  if (presetId !== undefined && (!Object.hasOwn(run, "preset") || run.preset?.id !== presetId)) throw missing();
  if (preset !== undefined && !ranWithPreset(run as { presetIncarnation?: string; createdAt?: string }, preset)) throw missing();
  if (!Object.hasOwn(states, run.status)) throw new Error("Unknown run state");
  return run;
}
// A2A v1.0.1 §5.6.1: UTC with "Z"; an offset is normalised and an unreadable time is left out rather than invented.
function utc(value: unknown): string | undefined {
  const parts = typeof value === "string"
    ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value) : null;
  if (!parts) return undefined;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  // Calendar-checked, so an impossible date is left out rather than rolled over into another day.
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    hour > 23 || minute > 59 || second > 59) return undefined;
  // A valid Z time passes through unchanged (keeping its precision); a valid offset time is normalised.
  return parts[8] === "Z" ? value as string : new Date(value as string).toISOString();
}
// §4.1.4: an absolute URI as written: a scheme, no whitespace or control characters, only well-formed percent escapes,
// and parseable as a URL (URL.canParse alone would strip control characters and accept bad escapes).
const extensionUri = (uri: unknown) => typeof uri === "string" && /^[A-Za-z][A-Za-z0-9+.-]*:[^\s\x00-\x1f\x7f]+$/.test(uri) &&
  !/%(?![0-9A-Fa-f]{2})/.test(uri) && URL.canParse(uri);
function task(run: StudioRunView, v1: boolean, historyLength = 0) {
  const history = taskHistory(run, historyLength, v1);
  const md = taskMetadata(Object.hasOwn(run, "metadata") ? run.metadata : undefined);
  const output = typeof run.output === "string" ? { text: run.output } : { data: { output: run.output ?? null } };
  const artifacts = run.status === "succeeded" ? [{ artifactId: `${run.id}:output`,
    parts: [v1 ? output : { kind: typeof run.output === "string" ? "text" : "data", ...output }] }] : undefined;
  // Appendix A.2.1: v1 results carry no kind; §4.1.2: v1 status carries its timestamp. 0.3 keeps its own shape.
  const timestamp = v1 ? utc((run as { updatedAt?: unknown }).updatedAt) : undefined, message = statusMessage(run, v1);
  return {
    ...(v1 ? {} : { kind: "task" }), id: run.id, contextId: run.threadId ?? run.id,
    status: { state: taskState(run, v1), ...(message === undefined ? {} : { message }), ...(timestamp === undefined ? {} : { timestamp }) },
    ...(artifacts ? { artifacts } : {}), ...(history.length ? { history } : {}),
    ...(md ? { metadata: md } : {})
  };
}
// One final-byte formatter for SSE and background push: artifact precedes successful terminal status.
function streamUpdates(previous: StudioRunView | undefined, next: StudioRunView, v1: boolean): unknown[] {
  if (previous && taskState(previous, v1) === taskState(next, v1)) return [];
  const snapshot = task(next, v1), common = { taskId: next.id, contextId: snapshot.contextId,
    ...(Object.hasOwn(snapshot, "metadata") ? { metadata: snapshot.metadata } : {}) };
  const frames: unknown[] = [];
  if (next.status === "succeeded") {
    // §4.2.2: a long text output goes as chunks (artifactUpdates); one piece keeps the single snapshot frame byte for byte.
    for (const artifact of artifactUpdates(snapshot.artifacts![0]!, next.output, common)) frames.push(v1 ? { artifactUpdate: artifact } : { kind: "artifact-update", ...artifact });
  }
  const status = { ...common, status: snapshot.status };
  frames.push(v1 ? { statusUpdate: status } : { kind: "status-update", ...status, final: terminal(next) });
  return frames;
}
// ListTasks filters by v1 state; reverse mapping is many-to-one. REJECTED / AUTH_REQUIRED pick failed / waiting+paused runs, then a run read.
const v1Filter = (state: unknown) => state === "TASK_STATE_REJECTED" ? ["failed", "refused"] : state === "TASK_STATE_AUTH_REQUIRED" ? ["waiting", "paused"]
  : Object.values(v1States).includes(state as never)
    ? (Object.keys(v1States) as Array<keyof typeof v1States>).filter((key) => v1States[key] === state) : undefined;
const timestamp = (value: unknown): value is string => {
  try { return typeof value === "string" && compareWorkflowRunKeys({ id: "t", updatedAt: value }, { id: "t", updatedAt: value }) === 0; }
  catch { return false; }
};
// Page tokens carry the last visible key and an expiry, signed together with the caller, entry and every filter.
const sign = (key: Uint8Array, binding: string, payload: string) =>
  createHmac("sha256", key).update(`${binding}\n${payload}`).digest("base64url");
function pageToken(key: Uint8Array, binding: string, last: WorkflowRunKey): string {
  const payload = Buffer.from(JSON.stringify([last.updatedAt, last.id, Date.now() + 600_000])).toString("base64url");
  return `${payload}.${sign(key, binding, payload)}`;
}
function pageKey(key: Uint8Array, binding: string, token: string): WorkflowRunKey {
  const [payload = "", mac = "", ...rest] = token.split("."), expected = Buffer.from(sign(key, binding, payload));
  const given = Buffer.from(mac);
  if (rest.length || given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();
  // The signature is checked first, so only this server's own payload is ever parsed.
  const [updatedAt, id, expires] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as [string, string, number];
  if (!(Date.now() <= expires)) throw invalid();
  return { updatedAt, id };
}
// Studio `interrupted` means the executing attempt stopped (process loss), not a wait for input: it stays failed/terminal.
const terminal = (run: StudioRunView) => ["succeeded", "failed", "refused", "interrupted", "cancelled"].includes(run.status);
const unsupportedTask = () => new A2aFault(200, -32004, "Task cannot accept this message");
// Studio keeps a run's original input: an answer belongs in the current wait's server-selected resume slot,
// not request.input (which Studio refuses to replace). Never turn free text into an approval or breakpoint decision.
function taskResume(run: StudioRunView, input: unknown): StudioResumeRequest {
  const checkpoint = run.checkpoints?.at(-1);
  if (!["waiting", "paused"].includes(run.status) || run.approvals?.length || !checkpoint ||
    checkpoint.id !== run.lastCheckpointId || checkpoint.phase !== "waiting" || checkpoint.nextNodeIds.length !== 1) throw unsupportedTask();
  const waits = (run.steps ?? []).filter((step) => step.status === "waiting" && step.superstep === checkpoint.superstep &&
    checkpoint.nextNodeIds.includes(step.nodeId)).flatMap((step) => {
      const wait = step.waiting;
      if (!object(wait) || wait.kind !== "wait") return [];
      // A nested/map step lists several lifted waits under `pending`: more than one question, never answer just one.
      const count = Array.isArray(wait.pending) ? Math.max(wait.pending.length, 1) : 1;
      return Array.from({ length: count }, () => typeof wait.resumeKey === "string" && wait.resumeKey.trim() ? wait.resumeKey : step.nodeId);
    });
  if (waits.length !== 1 || !isJsonValue(input)) throw unsupportedTask();
  return { checkpointId: checkpoint.id, metadata: { workflowResumes: { [waits[0]!]: input } } };
}
type ResumeClaim = {
  input: string;
  settled: boolean;
  succeeded: boolean;
  createdAt: number;
  outcome: Promise<{ ok: true } | { ok: false; error: unknown }>;
};
// Use the front's lifetime object (or the upstream for standalone mounts), without adding a second server store.
// Retain at most 1024 claims; when at capacity, evict the oldest settled completed claim (or a settled claim
// older than the uncertain-claim TTL) so normal traffic never permanently exhausts capacity while keeping
// active/recent uncertain results latched. Only hashes, not message text, identify a claim.
const RESUME_CLAIM_TTL_MS = 15 * 60 * 1000;
const resumes = new WeakMap<object, Map<string, ResumeClaim>>();
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
function acceptsStream(header: string | undefined): boolean {
  let specificity = -1, quality = 0;
  for (const range of (header ?? "*/*").split(",")) {
    const [type, ...params] = range.toLowerCase().split(";");
    const rank = ["*/*", "text/*", "text/event-stream"].indexOf(type!.trim());
    if (rank < 0) continue;
    const q = params.map((part) => part.trim()).find((part) => part.startsWith("q="))?.slice(2) ?? "1";
    const value = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(q) ? Number(q) : 0;
    if (rank > specificity) { specificity = rank; quality = value; }
    else if (rank === specificity) quality = Math.max(quality, value);
  }
  return quality > 0;
}

const pushJwksRequest = ({ method, pathname }: { method: string; pathname: string }) =>
  (method === "GET" || method === "HEAD") && pathname === "/.well-known/jwks.json";
export const a2aMount: ServeMount = {
  name: "a2a", matches: (request) => pushJwksRequest(request) || request.pathname === "/a2a" || request.pathname.startsWith("/a2a/"),
  access: (request) => pushJwksRequest(request) ? "public" : "token", handle: handleA2a
};

// Unlike push configs, stream observations are shared across independently authorized readers of the same task.
const taskStreams = new WeakMap<object, Map<string, ReturnType<typeof createTaskStream>>>();
// One Studio change feed per front wakes its task streams; without it each stream polls with backoff.
const runChangeFeeds = new WeakMap<object, RunChangeFeed>();
const inputRequired = (run: StudioRunView) => Object.hasOwn(run, "status") && ["waiting", "paused"].includes(run.status);
function taskStream(c: ServeMountContext, owner: Owner, initial: StudioRunView) {
  const socket = c.req.socket;
  const server = socket && Object.hasOwn(socket, "server") ? (socket as typeof socket & { server?: Server }).server : undefined;
  const lifetime = server ?? (Object.hasOwn(c, "mcpContinuation") ? c.mcpContinuation : undefined) ?? c.upstream;
  let streams = taskStreams.get(lifetime);
  if (!streams) {
    streams = new Map(); taskStreams.set(lifetime, streams);
    const owned = streams;
    server?.once("close", () => { for (const stream of owned.values()) stream.close(); owned.clear(); runChangeFeeds.get(lifetime)?.close(); });
  }
  let feed = runChangeFeeds.get(lifetime);
  if (!feed) {
    const { host, port, token } = c.upstream;
    const client = new StudioClient({ baseUrl: `http://${host.includes(":") ? `[${host}]` : host}:${port}`, token,
      fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) });
    feed = createRunChangeFeed((handlers) => client.openStream("/studio/v1/changes/stream", handlers, true));
    runChangeFeeds.set(lifetime, feed);
  }
  const changeFeed = feed;
  const taskId = initial.id, key = JSON.stringify(owner.presetId === undefined ? [owner.entryId, taskId] : [owner.entryId, owner.presetId, taskId]);
  let stream = streams.get(key);
  if (!stream) {
    // No request signal, policy, actor or trace headers belong to the shared source. The producer checks
    // each subscriber's own policy; only an active allow permits this one read, and every queue gates delivery.
    const { host, port, token } = c.upstream;
    stream = createTaskStream(initial, async (signal) => {
      const client = new StudioClient({ baseUrl: `http://${host.includes(":") ? `[${host}]` : host}:${port}`, token,
        fetch: (url, init) => fetch(url, { ...init, redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) }) });
      return associated(await client.getRun(taskId), owner.entryId, taskId, owner.presetId, owner.preset);
    }, (previous, next) => ({ v1: streamUpdates(previous, next, true), legacy: streamUpdates(previous, next, false),
      contextId: (Object.hasOwn(next, "threadId") ? next.threadId : undefined) ?? next.id,
      final: terminal(next), interrupted: inputRequired(next) }),
    () => { if (streams!.get(key) === stream) streams!.delete(key); },
    { subscribeChanges: (onNotice) => changeFeed.subscribe(taskId, onNotice), changeFeedLive: () => changeFeed.live() });
    streams.set(key, stream);
  }
  return stream;
}

// One producer/dispatcher per front + full authenticated principal/tenant/entry, never per HTTP/SSE request.
const pushScopes = new WeakMap<object, Map<string, ReturnType<typeof createPushScope>>>();
/** Internal test seam: counts only, never run snapshots, principals or callback credentials. */
export function a2aPushScopeStats(lifetime: object): { scopes: number; watchers: number } {
  const scopes = pushScopes.get(lifetime);
  return { scopes: scopes?.size ?? 0, watchers: [...(scopes?.values() ?? [])].reduce((sum, scope) => sum + scope.watcherCount, 0) };
}
/** A user principal's card varies with everything about the request (own fields only, never Object.prototype's: P-POLL). */
function userPrincipal(c: ServeMountContext): boolean {
  const who = Object.hasOwn(c, "principal") ? c.principal : undefined;
  return who !== undefined && Object.hasOwn(who, "kind") && who.kind === "user";
}
function pushScope(c: ServeMountContext, entryId: string, tenant: unknown = "") {
  // Accepted HTTP sockets belong to their listening server. Standalone mount callers use upstream lifetime.
  const server = (c.req.socket as (typeof c.req.socket & { server?: Server }) | undefined)?.server;
  const lifetime = server ?? c.mcpContinuation ?? c.upstream;
  let scopes = pushScopes.get(lifetime);
  if (!scopes) {
    scopes = new Map(); pushScopes.set(lifetime, scopes);
    const owned = scopes;
    server?.once("close", () => { for (const scope of owned.values()) scope.close(); owned.clear(); });
  }
  // Own fields only (P-POLL): never Object.prototype's principal.
  const principal = (Object.hasOwn(c, "principal") ? c.principal : undefined) ?? null, key = digest([principal, tenant, entryId]);
  let scope = scopes.get(key);
  if (!scope) {
    scope = createPushScope(c, entryId, key, () => { if (scopes!.get(key) === scope) scopes!.delete(key); }, pushStoreDirs.get(lifetime), buildScopeMeta(key, entryId, tenant, principal));
    scopes.set(key, scope);
  }
  return scope;
}
const authRequiredState = { v1: "TASK_STATE_AUTH_REQUIRED", legacy: "auth-required" } as const;
const rejectedState = { v1: "TASK_STATE_REJECTED", legacy: "rejected" } as const;
// §4.1.3, §7.6: a wait step whose config sets `authRequired: true` (core copies it onto the waiting state) waits for a
// credential the client supplies out of band, not for an answer. Same current-wait rule as core: the waiting steps
// of the last checkpoint's superstep.
const authWait = (run: StudioRunView) => {
  if (!Object.hasOwn(run, "status") || !["waiting", "paused"].includes(run.status)) return undefined;
  const checkpoint = run.checkpoints?.at(-1);
  const step = (run.steps ?? []).find((candidate) => candidate.status === "waiting" &&
    (checkpoint === undefined || candidate.superstep === checkpoint.superstep) &&
    object(candidate.waiting) && candidate.waiting.authRequired === true);
  return step && object(step.waiting) ? step.waiting : undefined;
};
// §4.1.3: REJECTED is the agent deciding not to do the task. A required approval that was rejected (core marks the
// failed step `metadata.failure: "approval_rejected"`) is that decision. Any other failure stays FAILED; a refusal
// before any step never becomes a failed run (Studio answers it with HTTP 409 and stores no run).
const rejectedRun = (run: StudioRunView) => run.status === "failed" &&
  (run.steps ?? []).some((step) => step.status === "failed" &&
    object(step.metadata) && step.metadata.failure === "approval_rejected");
const taskState = (run: StudioRunView, v1: boolean) => authWait(run) ? authRequiredState[v1 ? "v1" : "legacy"]
  : rejectedRun(run) ? rejectedState[v1 ? "v1" : "legacy"] : (v1 ? v1States : states)[run.status];
// §6.3: INPUT_REQUIRED carries the agent's question: the reason of the one wait a reply can answer. Same current-wait rule
// as authWait and taskResume: the kind "wait" steps of the last checkpoint's superstep, a step's lifted waits (`pending`)
// counted one by one. An approval wait, or several waits, gets none, since answering them over A2A is refused (taskResume).
// Only the reason leaves the step, never its input, answer schema, resume key, label or metadata.
function waitQuestion(run: StudioRunView): string | undefined {
  if (!inputRequired(run) || run.approvals?.length) return undefined;
  const checkpoint = run.checkpoints?.at(-1);
  let count = 0, reason: unknown;
  for (const step of run.steps ?? []) {
    const wait = step.waiting;
    if (step.status !== "waiting" || (checkpoint !== undefined && step.superstep !== checkpoint.superstep) ||
      !object(wait) || wait.kind !== "wait") continue;
    count += Array.isArray(wait.pending) ? Math.max(wait.pending.length, 1) : 1;
    reason = wait.reason;
  }
  return count === 1 && typeof reason === "string" && reason.trim() ? reason : undefined;
}
// §7.6.1: AUTH_REQUIRED carries a status message saying what to authorize: the wait step's reason. A credential wait
// keeps that message (or none); any other input-required task carries its wait's question.
function statusMessage(run: StudioRunView, v1: boolean) {
  const auth = authWait(run), reason = auth ? auth.reason : waitQuestion(run);
  if (typeof reason !== "string" || !reason) return undefined;
  const messageId = `${run.id}:${auth ? "auth" : "input"}`;
  return v1 ? { role: "ROLE_AGENT", messageId, parts: [{ text: reason }] }
    : { kind: "message", role: "agent", messageId, taskId: run.id, contextId: run.threadId ?? run.id,
      parts: [{ kind: "text", text: reason }] };
}
// §4.2.2: a long text output travels as artifact chunks of at most this many UTF-16 units (never splitting a
// surrogate pair): the first with append false, the rest append true, the last with lastChunk true.
const ARTIFACT_CHUNK = 16_384;
function artifactChunks(text: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + ARTIFACT_CHUNK, text.length);
    const tail = text.charCodeAt(end - 1);
    if (end < text.length && tail >= 0xd800 && tail <= 0xdbff) end -= 1;
    out.push(text.slice(at, end)); at = end;
  }
  return out.length ? out : [text];
}
// The artifact updates of a succeeded run: one (append false, lastChunk true) unless its text output needs several chunks.
function artifactUpdates<A extends { readonly parts: readonly object[] }>(whole: A, output: unknown, common: object) {
  const pieces = typeof output === "string" ? artifactChunks(output) : [];
  if (pieces.length < 2) return [{ ...common, artifact: whole, append: false, lastChunk: true }];
  return pieces.map((text, index) => ({ ...common, artifact: { ...whole, parts: [{ ...whole.parts[0]!, text }] },
    append: index > 0, lastChunk: index === pieces.length - 1 }));
}
// Full RFC 3339 precision (compareWorkflowRunKeys orders newest first, so > 0 means `value` is older).
// Unparseable or missing stamps are never treated as stale.
const olderStamp = (value: unknown, than: unknown) => {
  if (typeof value !== "string" || typeof than !== "string") return false;
  try { return compareWorkflowRunKeys({ id: "t", updatedAt: value }, { id: "t", updatedAt: than }) > 0; } catch { return false; }
};
// The checkpoint a run snapshot or change notice says the run is at (own field only), or null before the first one.
const lastCheckpointOf = (value: object): string | null => {
  const id = Object.hasOwn(value, "lastCheckpointId") ? (value as { lastCheckpointId?: unknown }).lastCheckpointId : undefined;
  return typeof id === "string" ? id : null;
};
// A run store authenticates a run's status, start and end times and its checkpoint list, but not `updatedAt` (an encrypted
// store keeps it in clear, outside what it binds). So a notice is ordered against the delivered state by where each one's
// checkpoint sits in the fresh authorized read's checkpoint list (null: before the first). `updatedAt` decides only while
// neither names a checkpoint. On the same checkpoint a notice goes out only when that read shows its status and it is not
// the status already delivered there (a stale or repeated notice is dropped). A notice naming a checkpoint the list does
// not hold is dropped; a delivered checkpoint the list no longer holds is `lost` (the watcher stops).
function noticeOrder(notice: StudioChangeRun, delivered: { readonly run: StudioRunView; readonly checkpoint: string | null; readonly initial: boolean },
  fresh: StudioRunView): "newer" | "stale" | "lost" {
  const named = lastCheckpointOf(notice);
  if (named === null && delivered.checkpoint === null) return olderStamp(notice.updatedAt, delivered.run.updatedAt) ? "stale" : "newer";
  const list: unknown = Object.hasOwn(fresh, "checkpoints") ? fresh.checkpoints : undefined;
  const place = (id: string | null): number | undefined => {
    if (id === null) return -1;
    if (!Array.isArray(list)) return undefined;
    const at = list.findIndex((item: unknown) => object(item) && Object.hasOwn(item, "id") && item.id === id);
    return at < 0 ? undefined : at;
  };
  const was = place(delivered.checkpoint);
  if (was === undefined) return "lost";
  const now = place(named);
  if (now === undefined || now < was) return "stale";
  if (now > was) return "newer";
  // `delivered.run.status` is the status last delivered (or first watched) at `delivered.checkpoint`; a watcher whose
  // first delivery is still owed (`initial`, a send-time config on a finished run) has delivered nothing yet.
  return notice.status === fresh.status && (delivered.initial || notice.status !== delivered.run.status) ? "newer" : "stale";
}
function createPushScope(c: ServeMountContext, entryId: string, scopeKey: string, onEmpty: () => void, configuredStoreDir?: string, scopeMeta?: PersistedPushScopeMeta, restoredScope = false) {
  const storeDir = configuredStoreDir?.trim() || process.env.OMEGA_A2A_PUSH_STORE_DIR?.trim();
  const store: PushConfigStore = storeDir
    ? new FilePushConfigStore(`${storeDir}/scope-${createHash("sha256").update(scopeKey).digest("hex").slice(0, 24)}.json`, scopeMeta)
    : new MemoryPushConfigStore();
  const closed = new AbortController();
  // Configs outlive terminal watchers; delivery needs only their context binding, never the full run snapshot.
  const contexts = new Map<string, string>();
  let requests = 0;
  // `checkpoint`: the checkpoint of the state last delivered (or first watched), which orders later notices.
  type Watched = { run: StudioRunView; checkpoint: string | null; active: boolean; initial: boolean; tail: Promise<void> };
  const watched = new Map<string, Watched>();
  let stream: ReturnType<StudioClient["openStream"]> | undefined;
  // No request signal/headers: notifications survive the originating response and subscriber disconnects.
  const client = new StudioClient({
    baseUrl: `http://${c.upstream.host.includes(":") ? `[${c.upstream.host}]` : c.upstream.host}:${c.upstream.port}`,
    token: c.upstream.token,
    fetch: async (url, init) => {
      const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(60_000), ...(init?.signal ? [init.signal] : [])]);
      signal.throwIfAborted();
      let onAbort!: () => void;
      try {
        const decided = await new Promise<{ readonly refused?: 403 | 404 | undefined; readonly scope?: Readonly<Record<string, string>> | undefined }>((resolve, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          const pathname = new URL(String(url)).pathname;
          authorizePushScopeFetch(c, pathname, restoredScope).then(resolve, reject);
          // Restored scopes also re-check scopedCaller before every Studio read or change-feed subscribe.
          // Live scopes preserve their existing per-operation authorizeScoped / authorize behavior.
        });
        signal.throwIfAborted();
        if (decided.refused !== undefined) throw missing();
        // The caller's filter scope rides to Studio as the front's own header; a client header never passes. While a filtered
        // caller is refused above, no scope reaches here.
        const headers = new Headers(init?.headers);
        headers.delete("x-omega-thread-scope");
        headers.delete("x-omega-project-scope");
        const decidedScope = Object.hasOwn(decided, "scope") ? decided.scope : undefined;
        if (decidedScope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(decidedScope));
        return await fetch(url, { ...init, headers, redirect: "error", signal });
      } finally { signal.removeEventListener("abort", onAbort); }
    }
  });
  const stopIdle = () => {
    if (![...watched.values()].some((row) => row.active)) { stream?.close(); stream = undefined; }
  };
  const stopWatching = (taskId: string, expected?: Watched) => {
    const row = watched.get(taskId);
    if (row && (expected === undefined || row === expected)) { row.active = false; watched.delete(taskId); }
    stopIdle();
  };
  const dispatcher = createPushDispatcher({ store, now: Date.now, sleep: (ms) => delay(ms), authorize: async (taskId) => {
    try {
      const contextId = contexts.get(taskId);
      if (closed.signal.aborted || contextId === undefined || store.list(taskId).length === 0) return false;
      // Every actual attempt (including retries/queued artifacts) needs a fresh authorized, associated row.
      const fresh = associated(await client.getRun(taskId), entryId, taskId);
      if (!closed.signal.aborted && contexts.get(taskId) === contextId && store.list(taskId).length > 0 &&
        (fresh.threadId ?? fresh.id) === contextId) return true;
    } catch { /* Policy/read failures fail closed without exposing upstream errors. */ }
    stopWatching(taskId);
    return false;
  } });
  const terminalTasks = new Map<string, number>();
  const MAX_RETAINED_TERMINAL_TASKS = 64;
  const TERMINAL_RETENTION_TTL_MS = 60_000;
  const pruneTerminalTask = (taskId: string) => {
    if (watched.has(taskId)) return;
    dispatcher.prune(taskId);
    if (process.env.OMEGA_A2A_PUSH_RETAIN_TERMINAL === "1") return;
    const now = Date.now();
    terminalTasks.delete(taskId);
    terminalTasks.set(taskId, now);
    for (const [oldId, finishedAt] of [...terminalTasks.entries()]) {
      if (terminalTasks.size <= MAX_RETAINED_TERMINAL_TASKS && now - finishedAt <= TERMINAL_RETENTION_TTL_MS) break;
      terminalTasks.delete(oldId);
      if (!watched.has(oldId)) {
        try { store.pruneTask?.(oldId); } catch { /* The next write retries; delivery never fails on a checkpoint write. */ }
        contexts.delete(oldId);
      }
    }
    if (requests === 0 && contexts.size === 0) close();
  };
  const notify = (row: Watched, next: StudioRunView, initial = false) => {
    // notify captures JSON synchronously, so the dispatcher preserves this order through retries.
    const deliveries: Promise<unknown>[] = [];
    for (const frame of streamUpdates(initial ? undefined : row.run, next, true)) {
      deliveries.push(dispatcher.notify(next.id, frame).catch(() => { /* Fixed internal failure; never expose credentials/errors. */ }));
    }
    store.setTaskState?.(next.id, { checkpoint: row.checkpoint });
    if (terminal(next)) {
      stopWatching(next.id, row);
      void Promise.allSettled(deliveries).then(() => { try { store.setTaskState?.(next.id, { terminal: true }); } catch { /* The next write retries; delivery never fails on a checkpoint write. */ } pruneTerminalTask(next.id); });
    } else {
      row.run = next;
    }
  };
  const changed = (notice: StudioChangeRun) => {
    const serverRef = (c.req.socket as (typeof c.req.socket & { server?: Server }) | undefined)?.server;
    const streamLifetime = serverRef ?? (Object.hasOwn(c, "mcpContinuation") ? c.mcpContinuation : undefined) ?? c.upstream;
    const activeStreams = taskStreams.get(streamLifetime);
    if (activeStreams) {
      for (const [streamKey, activeStream] of activeStreams) {
        if (streamKey.includes(JSON.stringify(notice.id))) activeStream.notifyChange();
      }
    }
    const row = watched.get(notice.id);
    if (!row?.active) return;
    row.tail = row.tail.then(async () => {
      if (closed.signal.aborted || !row.active || store.list(notice.id).length === 0) return;
      // Notices are wakeups/state stamps, not authority: reauthorize/read this exact row on every event.
      const fresh = associated(await client.getRun(notice.id), entryId, notice.id);
      if (notice.entryId !== entryId || (notice.threadId ?? notice.id) !== (row.run.threadId ?? row.run.id) ||
        (fresh.threadId ?? fresh.id) !== (row.run.threadId ?? row.run.id) || !Object.hasOwn(states, notice.status) ||
        (notice.status === "succeeded" && fresh.status !== "succeeded")) throw missing();
      // Delete/reconfigure/shutdown can win while the authorized read is pending; never revive its stale producer.
      if (closed.signal.aborted || !row.active || watched.get(notice.id) !== row || store.list(notice.id).length === 0) return;
      // A reconcile read can run ahead of deltas queued before it: an older notice never rewinds the delivered state,
      // and the order comes from the checkpoints the store authenticates, not from its unauthenticated `updatedAt`.
      const order = noticeOrder(notice, row, fresh);
      if (order === "lost") throw missing();
      if (order === "stale") return;
      row.checkpoint = lastCheckpointOf(notice);
      notify(row, { ...fresh, status: notice.status, updatedAt: notice.updatedAt }, row.initial);
      row.initial = false;
    }).catch(() => { stopWatching(notice.id, row); });
  };
  // A reconnect snapshot may predate a watcher registered while it was in flight, so omission is only a wakeup:
  // a fresh authorized read either reconciles the task or (missing/denied/re-associated) removes the watcher.
  const reconcileAbsent = (taskId: string) => {
    const row = watched.get(taskId);
    if (!row?.active) return;
    row.tail = row.tail.then(async () => {
      if (closed.signal.aborted || !row.active || store.list(taskId).length === 0) return;
      const fresh = associated(await client.getRun(taskId), entryId, taskId);
      if ((fresh.threadId ?? fresh.id) !== (row.run.threadId ?? row.run.id) || !Object.hasOwn(states, fresh.status)) throw missing();
      if (closed.signal.aborted || !row.active || watched.get(taskId) !== row || store.list(taskId).length === 0) return;
      row.checkpoint = lastCheckpointOf(fresh);
      notify(row, fresh, row.initial);
      row.initial = false;
    }).catch(() => { stopWatching(taskId, row); });
  };
  const start = () => {
    if (stream || closed.signal.aborted || ![...watched.values()].some((row) => row.active)) return;
    // The project change feed observes waiting/continued/background runs without any A2A subscriber.
    const current = client.openStream("/studio/v1/changes/stream", { signal: closed.signal, onFrame: (frame) => {
      const change = parseStudioChangeFrame(frame);
      if (!change) return;
      if (change.kind === "studio.snapshot") {
        // Absent tasks will never send a removal delta, but a snapshot can predate a concurrent registration.
        const present = new Set(change.runs.map((run) => run.id));
        for (const id of [...watched.keys()]) if (!present.has(id)) reconcileAbsent(id);
      }
      for (const notice of change.runs) changed(notice);
      if (change.kind === "studio.changes") for (const id of change.removedRunIds) stopWatching(id);
      stopIdle();
    } }, true);
    stream = current;
    void current.done.catch(() => { /* No transport exceptions, config values or raw Studio frames escape. */ }).then(() => {
      if (stream === current) {
        stream = undefined; for (const row of watched.values()) row.active = false; watched.clear();
      }
    });
  };
  const close = () => {
    closed.abort(); stream?.close(); stream = undefined;
    for (const row of watched.values()) row.active = false;
    watched.clear(); contexts.clear(); onEmpty();
    try { store.flush?.(); } catch { /* A failed final checkpoint write never blocks shutdown. */ }
  };
  // Rebuild watchers for any tasks restored from a durable PushConfigStore across restarts.
  for (const persistedTaskId of store.allTaskIds?.() ?? []) {
    const savedState = store.getTaskState?.(persistedTaskId);
    if (savedState?.contextId) contexts.set(persistedTaskId, savedState.contextId); if (savedState?.terminal === true) continue;
    const placeholderRun = { id: persistedTaskId, entryId, status: "running", ...(savedState?.contextId ? { threadId: savedState.contextId } : {}) } as StudioRunView;
    const restoredRow: Watched = {
      run: placeholderRun,
      checkpoint: savedState?.checkpoint ?? null,
      active: true,
      initial: savedState?.checkpoint === undefined,
      tail: Promise.resolve()
    };
    watched.set(persistedTaskId, restoredRow);
    reconcileAbsent(persistedTaskId);
  }
  if (watched.size > 0) start();

  return {
    store,
    get watcherCount() { return watched.size; },
    get configTaskCount() { return store.taskCount?.() ?? 0; },
    get contextCount() { return contexts.size; },
    get generationCount() { return dispatcher.generationCount(); },
    watch(run: StudioRunView, sendTime = false) {
      if (closed.signal.aborted) return;
      warnIfEphemeralCardSigningKey("push notifications enabled");
      const known = contexts.has(run.id);
      if (!known) {
        const ctxId = run.threadId ?? run.id;
        contexts.set(run.id, ctxId);
        store.setTaskState?.(run.id, { contextId: ctxId, checkpoint: lastCheckpointOf(run) });
      }
      let row = watched.get(run.id);
      // A retained config binding also remembers prior observation: do not replay a finished task on re-registration.
      if (!row && (!terminal(run) || (sendTime && !known))) {
        // Reconcile fast completion from the source's initial snapshot, with a fresh authorized row read.
        row = { run, checkpoint: lastCheckpointOf(run), active: true, initial: sendTime && terminal(run), tail: Promise.resolve() };
        watched.set(run.id, row);
      }
      start();
    },
    remove(taskId: string) {
      if (store.list(taskId).length === 0) { stopWatching(taskId); contexts.delete(taskId); dispatcher.prune(taskId); }
      if (requests === 0 && contexts.size === 0) close();
    },
    retain() { requests++; },
    releaseEmpty() { requests--; if (requests === 0 && contexts.size === 0) close(); },
    close
  };
}
// Validate send-time configuration locally before starting work; never forward it to the project worker.
async function sendPushConfig(value: unknown, v1: boolean): Promise<PushConfigInput> {
  const store = new MemoryPushConfigStore();
  if (!object(value)) throw invalid();
  await handlePushConfig(v1 ? "CreateTaskPushNotificationConfig" : "tasks/pushNotificationConfig/set",
    v1 ? { ...value, taskId: "pending" } : { taskId: "pending", pushNotificationConfig: value },
    { store, taskVisible: async () => true });
  const { taskId: _taskId, ...config } = store.list("pending")[0]!;
  return config;
}

async function handleA2a(c: ServeMountContext): Promise<void> {
  if (pushJwksRequest(c)) {
    c.req.resume();
    // sendJson already sets the front's own `cache-control: no-store`; a second-cased copy would duplicate it.
    c.sendJson(200, pushJwks(), c.method === "HEAD", { ...c.cors });
    return;
  }
  let id: string | number | null = null;
  let rpcMethod: string | undefined;
  let restPath: string | undefined, restMethod = "";
  // Set when the request is a POST to the JSON-RPC endpoint itself, not its card or an HTTP+JSON route.
  let jsonRpc = false;
  let restQuery = new URLSearchParams(), restParams: unknown;
  // Set by the catch below for a model selection failure: HTTP+JSON answers it with its own status name and ErrorInfo (§11.6).
  let modelFailure: { name: string; info: Record<string, unknown> } | undefined;
  // The extensions this request activated (A2A extensions topic: activation is echoed in A2A-Extensions) on every answer after negotiation.
  let negotiated: Record<string, string> = {};
  // Share host fault mapping before and after SSE headers; RPC codes alone cannot retain a policy's HTTP status.
  const restHostError = (status: number, failure: Record<string, unknown>) => {
    if (modelFailure !== undefined && failure.code === -32000) {
      return { error: { code: status, status: modelFailure.name, message: failure.message, details: [modelFailure.info] } };
    }
    if (failure.code !== -32000 && ![406, 413, 415].includes(status)) return undefined;
    const names: Record<number, string> = { 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 409: "FAILED_PRECONDITION",
      406: "INVALID_ARGUMENT", 413: "RESOURCE_EXHAUSTED", 415: "INVALID_ARGUMENT", 503: "UNAVAILABLE" };
    return { error: { code: status, status: names[status] ?? "INTERNAL", message: failure.message } };
  };
  // §3.3.2: every 401 names how to authenticate.
  const challenge = (status: number): Record<string, string> => status === 401 ? { "www-authenticate": STUDIO_AUTH_CHALLENGE } : {};
  const reply = (status: number, value: unknown) => {
    if (restPath === undefined || !object(value) || value.jsonrpc !== "2.0") {
      return c.sendJson(status, value, false, { ...c.cors, ...challenge(status), ...negotiated });
    }
    const failure = object(value.error) ? value.error : undefined;
    const hostError = failure ? restHostError(status, failure) : undefined;
    if (hostError) return c.sendJson(status, hostError, false, { ...c.cors, ...challenge(status), ...negotiated }, "application/a2a+json");
    const translated = restResponse(restMethod, failure ?? value.result);
    if (translated.status === 204) {
      c.res.writeHead(204, { ...c.cors, ...negotiated });
      c.res.end();
      return;
    }
    return c.sendJson(translated.status, translated.body, false, { ...c.cors, ...challenge(status), ...negotiated }, "application/a2a+json");
  };
  const abort = new AbortController();
  let streamSignal: AbortSignal | undefined;
  let writeFrame: ((value: unknown, status?: number) => Promise<void>) | undefined;
  // A consumer that never drained within the bound gets no further frame: it cannot read one, and writing only buffers.
  let drainStalled = false;
  const disconnected = () => { if (!c.res.writableFinished) abort.abort(); };
  c.res.on("close", disconnected);
  try {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]);
    // Hooks may never settle: bound each upstream fetch and authorization check with its own 60 s window
    // rather than tying long-lived SSE streams to a single 60 s request-start deadline.
    const bounded = async <T>(work: () => Promise<T>): Promise<T> => {
      const opSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]);
      opSignal.throwIfAborted();
      let onAbort!: () => void;
      try {
        const value = await new Promise<T>((resolve, reject) => {
          onAbort = () => reject(opSignal.reason);
          opSignal.addEventListener("abort", onAbort, { once: true });
          // Both callbacks stay attached so a late rejection is always observed.
          work().then(resolve, reject);
        });
        opSignal.throwIfAborted();
        return value;
      } finally { opSignal.removeEventListener("abort", onAbort); }
    };
    const route = /^\/a2a\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?:(\/\.well-known\/agent-card\.json)|(\/v1(?:\/.*)?))?$/.exec(c.pathname);
    // A POST to the endpoint itself is a JSON-RPC call from here on, so a failure even in the scope check below answers
    // with the JSON-RPC status rule; the card and the HTTP+JSON routes keep their own statuses.
    jsonRpc = route !== null && route[2] === undefined && route[3] === undefined && c.method === "POST";
    // A caller whose access is limited by a filter is refused before any route handling, Studio call or push work.
    if (await scopedCaller(c, bounded)) throw scopeRefusal();
    if (!route) throw missing();
    const routeId = route[1]!;
    restPath = route[3]?.slice(3);
    if (restPath !== undefined) {
      restQuery = new URL((Object.hasOwn(c.req, "url") ? c.req.url : undefined) ?? c.pathname, "http://localhost").searchParams;
      // Validate the route/verb/query before consuming a body; semantic validation stays in the RPC handlers.
      const translated = restRequest(c.method, restPath, restQuery, c.method === "POST" ? {} : undefined);
      if ("error" in translated) {
        c.req.resume();
        const { status, code, message } = translated.error;
        c.sendJson(status, { error: { code: status, status: code, message } }, false,
          { ...c.cors, ...(status === 405 ? { allow: message.slice(4) } : {}) }, "application/a2a+json");
        return;
      }
      restMethod = translated.rpcMethod;
      restParams = translated.params;
    }
    const method = route[2] ? "GET" : restPath !== undefined ? c.method : "POST";
    if (c.method !== method) {
      c.req.resume();
      c.sendError(405, "method_not_allowed", `Use ${method}`, { ...c.cors, allow: method });
      return;
    }
    const authorize = (method: string, pathname: string) => bounded(() => c.authorize(method, pathname));
    const client = new StudioClient({
      baseUrl: `http://${c.upstream.host.includes(":") ? `[${c.upstream.host}]` : c.upstream.host}:${c.upstream.port}`, token: c.upstream.token,
      fetch: async (url, init) => {
        const verb = init?.method ?? "GET";
        const pathname = new URL(String(url)).pathname;
        const decision = c.authorizeScoped === undefined ? { refused: await authorize(verb, pathname), scope: undefined }
          : await bounded(() => c.authorizeScoped!(verb, pathname));
        const refused = Object.hasOwn(decision, "refused") ? decision.refused : undefined;
        if (refused !== undefined) throw new A2aPreDispatchFault(refused, -32000, "Operation not permitted");
        if (Object.hasOwn(decision, "scope") && decision.scope !== undefined) throw scopeRefusal();
        // Draining refuses every write that starts work, including resuming an existing task.
        if (verb === "POST" && (pathname === "/studio/v1/runs" || pathname === "/studio/v1/threads" ||
          /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(pathname) || /^\/studio\/v1\/runs\/[^/]+\/resume$/.test(pathname)) && c.draining()) {
          throw new A2aPreDispatchFault(503, -32000, "Server is draining");
        }
        const headers = new Headers(init?.headers), actor = receiptActor(Object.hasOwn(c, "principal") ? c.principal : undefined);
        headers.delete("x-omega-actor");
        // The caller's filter scope rides to Studio as the front's own header, as on the MCP mount; a client header never passes.
        // While the filtered-caller refusal above stands this is reached with no scope; lifting that refusal needs no change here.
        headers.delete("x-omega-thread-scope");
        headers.delete("x-omega-project-scope");
        if (Object.hasOwn(decision, "scope") && decision.scope !== undefined && decision.scope !== null) headers.set("x-omega-thread-scope", JSON.stringify(decision.scope));
        if (actor !== undefined) headers.set("x-omega-actor", actor);
        // A run this call starts carries the caller's decision on the one assistant it uses (preset-decision.ts).
        await setPresetDecision(headers, Object.hasOwn(c, "presetDecisionFor") ? c.presetDecisionFor : undefined, verb, pathname, init?.body);
        headers.delete(ASK_PRINCIPAL_HEADER);
        const askPrincipal = serveAskPrincipals.get(c.req);
        if (askPrincipal !== undefined) headers.set(ASK_PRINCIPAL_HEADER, askPrincipal);
        forwardTraceContext(headers, c.req.headers);
        // A2A v1.0 §3.2.2: a blocking send's join waits for the run to end, wait or pause. Only the caller's disconnect (or the
        // server closing its connection) ends it early; its runs:read check above and every other call keep the 60-second signal.
        // Node's fetch also ends a response whose headers or next body chunk take 300 s, so the join lifts those two limits.
        const joining = verb === "GET" && /^\/studio\/v1\/runs\/[^/]+\/join$/.test(pathname);
        if (!joining) return fetch(url, { ...init, headers, redirect: "error", signal });
        return withModelDispatcher(fetch, { idleTimeoutMs: 0 })(url, { ...init, headers, redirect: "error", signal: abort.signal });
      }
    });
    // The route id names an entry (it wins) or a preset (an assistant) of one entry; the run owner is the entry.
    type Resolved = { owner: Owner; entry: Awaited<ReturnType<StudioClient["entry"]>>; preset?: { name: string; description: string | null } };
    // A denied or unknown preset answers as an unknown entry: refusals from the preset's entry read are masked too.
    const masked = (error: unknown) => ((error instanceof A2aFault && error.code === -32000) || error instanceof StudioClientError) &&
      (error.status === 403 || error.status === 404) ? missing() : error;
    let resolution: Promise<Resolved> | undefined;
    const resolve = () => resolution ??= (async (): Promise<Resolved> => {
      try { return { owner: { entryId: routeId }, entry: await client.entry(routeId) }; } // Retain the request-local entry authorization.
      catch (error) {
        if (!(error instanceof StudioClientError && error.status === 404 && error.code === "entry_not_found")) throw error;
        const target = await resolvePresetTarget(client, routeId, (refused) => refused instanceof A2aPreDispatchFault, error);
        if (target.kind === "entry") throw error;
        const entry = await client.entry(target.entryId).catch((failure: unknown) => { throw masked(failure); });
        return { owner: { entryId: target.entryId, presetId: target.presetId, preset: { incarnation: target.incarnation, createdAt: target.createdAt } }, entry, preset: { name: target.name, description: target.description } };
      }
    })();
    // An entry route reads no entry to own a run of that entry. A run that is neither of this entry nor recorded under
    // this route id as its preset is foreign without any read; only the preset case resolves the route.
    const ownerOf = async (run: StudioRunView): Promise<Owner> => {
      if (resolution === undefined) {
        if (run.entryId === routeId) return { entryId: routeId };
        if (!Object.hasOwn(run, "preset") || run.preset?.id !== routeId) throw missing();
      }
      try { return (await resolve()).owner; } catch (error) { throw masked(error); }
    };
    const own = async (run: StudioRunView, taskId: string) => {
      if (run.id !== taskId) throw missing();
      const { entryId, presetId, preset } = await ownerOf(run);
      return associated(run, entryId, taskId, presetId, preset);
    };
    const agentCard = async (extended = false, v1 = false) => {
      const { entry, preset } = await resolve();
      const label = preset?.name ?? entry.label, about = preset?.description ?? entry.description ?? label;
      // Every card, the 0.3 extended card included, resolves the trusted origin; origin-relative only when the server has none.
      c.relativeCardHint?.();
      const endpoint = c.publicOrigin === undefined ? `/a2a/${routeId}` : new URL(`/a2a/${routeId}`, c.publicOrigin).href;
      const card = { name: label, description: about, version: "1.0",
        ...(v1 ? {} : { protocolVersion: "0.3.0", url: endpoint, preferredTransport: "JSONRPC",
          supportsAuthenticatedExtendedCard: true }),
        // §8.3.1: prefer 1.0 now that both task responses and stream frames use its wire shape; keep 0.3 available.
        supportedInterfaces: [{ url: endpoint, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
          { url: endpoint, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
          { url: `${endpoint}/v1`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }],
        defaultInputModes: ["text/plain", "application/json"],
        defaultOutputModes: ["text/plain", "application/json"],
        capabilities: { streaming: true, pushNotifications: preset === undefined, extendedAgentCard: true, ...(v1 ? {} : { stateTransitionHistory: false }),
          ...(c.a2aExtensions?.length ? { extensions: c.a2aExtensions.map((extension) => ({ ...extension })) } : {}) },
        ...(v1 ? { securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
          securityRequirements: [{ schemes: { bearer: { list: [] } } }] }
          : { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] }),
        skills: [{ id: routeId, name: label, description: about, tags: extended && !v1 ? [] : [routeId] }] };
      const details = extended ? extendedCard(card, { description: card.description,
        skills: card.skills.map((skill) => ({ ...skill, inputModes: card.defaultInputModes, outputModes: card.defaultOutputModes }))
      }) : card;
      return signCard(details, cardSigningKey());
    };
    if (route[2]) {
      c.req.resume();
      // Discovery never refuses a version (section 8.3.1): only a supported 1.0.x header selects the v1 card shape.
      let v1 = false;
      try { v1 = a2aVersion(c.req.headers["a2a-version"]) === "1.0"; } catch { v1 = false; }
      // Authorize/read and sign the final projection before considering any client cache validator.
      const body = JSON.stringify(await agentCard(false, v1));
      const etag = `"${createHash("sha256").update(body, "utf8").digest("hex")}"`;
      const headers = { ...c.cors, "cache-control": "private, max-age=300", etag, "x-content-type-options": "nosniff",
        // Custom authentication can inspect any header, not only Authorization; do not cache that selection.
        vary: userPrincipal(c) ? "*" : [c.cors.vary ?? "Origin", "A2A-Version", "Authorization"].join(", ") };
      const condition = c.req.headers["if-none-match"];
      // GET validators use weak comparison, including lists and the wildcard, although our ETag is strong.
      if (typeof condition === "string" && (condition.trim() === "*" ||
        condition.split(",").some((value) => value.trim().replace(/^W\//, "") === etag))) {
        c.res.writeHead(304, headers); c.res.end();
      } else {
        c.res.writeHead(200, { ...headers, "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(body)) });
        c.res.end(body);
      }
      return;
    }
    let request: unknown;
    const restPushConfig = restPath !== undefined && (pushConfigMethods as readonly string[]).includes(restMethod);
    if (restPath !== undefined && c.method === "GET" && !restPushConfig) {
      c.req.resume();
      request = { jsonrpc: "2.0", id: 0, method: restMethod, params: restParams };
    } else {
      const mediaType = c.req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      // Push reads/deletes must reach the adapter with undefined when bodyless, and reject supplied bodies.
      const bodyOptional = restMethod === "CancelTask" || restMethod === "SubscribeToTask" ||
        (restPushConfig && c.method !== "POST");
      if (!(mediaType === "application/json" || (restPath !== undefined && mediaType === "application/a2a+json") ||
        (bodyOptional && mediaType === undefined))) {
        throw new A2aFault(415, -32600, restPath === undefined ? "Expected application/json" : "Expected application/json or application/a2a+json");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of c.req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 200_000) throw new A2aFault(413, -32600, "Request exceeds 200,000 bytes");
        chunks.push(Buffer.from(chunk));
      }
      if (size > 0 && mediaType === undefined) throw new A2aFault(415, -32600, "Expected application/a2a+json");
      try { request = size === 0 && bodyOptional ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw new A2aFault(400, -32700, "Invalid JSON"); }
      // MCP servers come from the agent spec or server code: no part of a request may add them.
      if (carriesMcpServers(request)) throw new A2aFault(400, -32602, STUDIO_MCP_SERVERS_REFUSAL);
      if (restPath !== undefined) {
        const translated = restRequest(c.method, restPath, restQuery, request);
        if ("error" in translated) throw invalid();
        restMethod = translated.rpcMethod;
        request = { jsonrpc: "2.0", id: 0, method: translated.rpcMethod, params: translated.params };
      }
    }
    if (!object(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
      !only(request, ["jsonrpc", "id", "method", "params"]) ||
      !(typeof request.id === "string" || (typeof request.id === "number" && Number.isFinite(request.id)))) {
      throw new A2aFault(400, -32600, "Invalid JSON-RPC request; notifications and batches are unsupported");
    }
    id = request.id;
    rpcMethod = request.method;
    // A2A v1.0.1 version negotiation: an explicit A2A-Version selects one method table (empty means 0.3);
    // without the header both families keep their existing behaviour.
    const versionHeader = c.req.headers["a2a-version"];
    if (versionHeader !== undefined) {
      const version = a2aVersion(versionHeader);
      if (restPath !== undefined && version !== "1.0") {
        throw new A2aFault(200, -32009, "A2A version is not supported");
      }
      if (request.method.includes("/") !== (version === "0.3")) throw new A2aFault(200, -32601, "Method not found");
    }
    // §3.3.4/§4.6.3: a required extension the request does not declare is refused (ExtensionSupportRequiredError, §3.3.2,
    // -32008; HTTP+JSON 400 per §5.4); an optional one it does not declare, or one this agent does not support, is ignored.
    // Only declared and supported extensions activate, and they are echoed in the response's A2A-Extensions header.
    const supportedExtensions = c.a2aExtensions ?? [];
    const declaredExtensions = requestedExtensions(c.req.headers["a2a-extensions"], c.req.headers["x-a2a-extensions"],
      object(request.params) ? request.params.message : undefined);
    if (supportedExtensions.some((extension) => extension.required === true && !declaredExtensions.includes(extension.uri))) {
      throw new A2aFault(200, -32008, "A required extension was not declared by the request");
    }
    const activated = supportedExtensions.filter((extension) => declaredExtensions.includes(extension.uri)).map((extension) => extension.uri);
    if (activated.length) negotiated = { "a2a-extensions": activated.join(", ") };
    if ((pushConfigMethods as readonly string[]).includes(request.method)) {
      const scope = pushScope(c, routeId, object(request.params) && Object.hasOwn(request.params, "tenant") ? request.params.tenant ?? "" : "");
      scope.retain();
      try {
        let visible: StudioRunView | undefined;
        // True once Studio answered the run read (a run of another route, or 403/404); an authorization refusal leaves it unset.
        let answered: boolean | undefined;
        let result: unknown;
        try {
          result = await handlePushConfig(request.method, request.params, {
            store: scope.store,
            taskVisible: async (taskId) => {
              if (await authorize("GET", `/studio/v1/runs/${encodeURIComponent(taskId)}`) !== undefined) return false;
              try {
                const run = await client.getRun(taskId);
                answered = true;
                visible = associated(run, routeId, taskId);
                return true;
              } catch (error) {
                // The actual fetch reauthorizes: a policy change, unknown id or foreign entry is still masked.
                if (error instanceof A2aFault && (error.code === -32001 || error.code === -32000)) return false;
                if (error instanceof StudioClientError && (error.status === 403 || error.status === 404)) {
                  answered = true;
                  return false;
                }
                throw error;
              }
            }
          });
        } catch (error) {
          // A2A 1.0 §3.3.4: an assistant's card sets pushNotifications to false, so its route answers every push config
          // method with PushNotificationNotSupportedError. The route is resolved only for a task this route cannot see
          // after Studio answered its read, so a visible task or a refused read makes no further call. A denied or
          // unknown assistant, or any failure to resolve the route, keeps the task-not-found answer (§3.3.2).
          if (!(error instanceof PushConfigError && error.code === -32001) || visible !== undefined || answered !== true) throw error;
          let presetId: string | undefined;
          try { presetId = (await resolve()).owner.presetId; } catch { throw error; }
          if (presetId !== undefined) throw new A2aFault(400, -32003, "Push notifications are not supported");
          throw error;
        }
        if (visible) {
          if (scope.store.list(visible.id).length) scope.watch(visible);
          else scope.remove(visible.id);
        }
        reply(200, { jsonrpc: "2.0", id, result });
      } finally { scope.releaseEmpty(); }
      return;
    }
    if (["GetExtendedAgentCard", "agent/getAuthenticatedExtendedCard"].includes(request.method)) {
      if (!c.tokenAccepted) throw new A2aFault(401, -32000, "Authentication required");
      // §5.7: the v1 method ignores fields it does not define and type-checks tenant; the 0.3 method takes no field.
      if (request.params !== undefined && (!object(request.params) || (request.method === "GetExtendedAgentCard"
        ? Object.hasOwn(request.params, "tenant") && typeof request.params.tenant !== "string"
        : !only(request.params, [])))) throw invalid();
      reply(200, { jsonrpc: "2.0", id, result: await agentCard(true, request.method === "GetExtendedAgentCard") });
      return;
    }
    // ListTasks is v1 only: headerless or 1.0 (the R5 family test refuses it under 0.3); hosts without the query lack it.
    if (!["SendMessage", "GetTask", "CancelTask", "message/send", "tasks/get", "tasks/cancel", "SendStreamingMessage",
      "message/stream", "SubscribeToTask", "tasks/resubscribe", "ListTasks"].includes(request.method) ||
      (request.method === "ListTasks" && (c.a2aTaskQuery === undefined || c.a2aTaskCursorKey === undefined))) {
      throw new A2aFault(200, -32601, "Method not found");
    }
    const sendingStream = request.method === "SendStreamingMessage" || request.method === "message/stream";
    const subscribing = request.method === "SubscribeToTask" || request.method === "tasks/resubscribe";
    const streaming = sendingStream || subscribing;
    const v1 = request.method === "SendMessage" || request.method === "GetTask" || request.method === "CancelTask" ||
      request.method === "SendStreamingMessage" || request.method === "SubscribeToTask";
    if (streaming && !acceptsStream(c.req.headers.accept)) throw new A2aFault(406, -32600, "Expected Accept: text/event-stream");
    if (!object(request.params)) throw invalid();
    // A top-level contextId or taskId on a v1 send is a protocol field in the wrong place, not an extension: ignoring it
    // would start a new task where the client meant to continue one, so it is refused and named.
    if (request.method === "SendMessage" || request.method === "SendStreamingMessage") {
      const misplaced = ["contextId", "taskId"].find((key) => Object.hasOwn(request.params as object, key));
      if (misplaced !== undefined) throw new A2aFault(400, -32602, `Invalid or unsupported parameters: params.${misplaced} belongs inside message`);
    }
    const fields = v1ParamFields.get(request.method);
    const params = fields === undefined ? request.params : knownParams(request.params, fields);
    if (request.method === "ListTasks") {
      const { pageSize = 50, contextId, statusTimestampAfter, pageToken: token = "", includeArtifacts = false } = params;
      const status = Object.hasOwn(params, "status") ? params.status : undefined;
      if (!only(params, ["tenant", "pageSize", "pageToken", "contextId", "status", "statusTimestampAfter", "historyLength", "includeArtifacts"]) ||
        (Object.hasOwn(params, "tenant") && typeof params.tenant !== "string") ||
        typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        (contextId !== undefined && typeof contextId !== "string") || (status !== undefined && v1Filter(status) === undefined) ||
        (statusTimestampAfter !== undefined && !timestamp(statusTimestampAfter)) || typeof includeArtifacts !== "boolean" ||
        (params.historyLength !== undefined && !(Number.isSafeInteger(params.historyLength) && (params.historyLength as number) >= 0)) ||
        typeof token !== "string" || token.length > 4096) throw invalid();
      const who = Object.hasOwn(c, "principal") ? c.principal : undefined;
      const principal = who === undefined ? null : who.kind === "user" ? ["user", who.id] : [who.kind];
      const binding = JSON.stringify([principal, routeId, contextId ?? null, status ?? null, statusTimestampAfter ?? null, pageSize,
        includeArtifacts, params.historyLength ?? null]);
      const cursor = token ? pageKey(c.a2aTaskCursorKey!, binding, token) : undefined;
      // A policy filter on listRuns scopes tasks as it scopes the run list: by the run's thread's stamped metadata.
      const listed = c.authorizeScoped === undefined ? { refused: await authorize("GET", "/studio/v1/runs"), scope: undefined }
        : await bounded(() => c.authorizeScoped!("GET", "/studio/v1/runs"));
      const refusal = Object.hasOwn(listed, "refused") ? listed.refused : undefined, scope = Object.hasOwn(listed, "scope") ? listed.scope : undefined, inScope = c.a2aTaskInScope;
      if (refusal !== undefined) throw new A2aFault(refusal, -32000, "Operation not permitted");
      if (scope === null || (scope !== undefined && inScope === undefined)) throw new A2aFault(403, -32000, "Operation not permitted");
      // One unfiltered request-scoped pass, then one runs:read for EVERY entry candidate, and only then the client's
      // filters on the authorized set: capacity, call count and latency are the same for a hidden or an absent context.
      // The query may hold a read it cannot cancel, so the request deadline is raced here too.
      const { runs, hasMore } = await bounded(() => c.a2aTaskQuery!({ entryId: routeId, signal }))
        .catch((error: unknown) => { throw error instanceof RangeError ? invalid() : error; });
      const statuses = status === undefined ? undefined : new Set<string>(v1Filter(status)!);
      const matches = (run: StudioRunListItem) => (contextId === undefined || (run.threadId ?? run.id) === contextId) &&
        (statuses === undefined || statuses.has(run.status)) &&
        (statusTimestampAfter === undefined || compareWorkflowRunKeys(run, { id: run.id, updatedAt: statusTimestampAfter }) <= 0);
      if (hasMore || runs.length > 10_000) throw new Error("ListTasks candidate capacity exceeded");
      // Up to four runs:read checks at once; results keep the query order, and the first failure stops new checks.
      const allowed: boolean[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, runs.length) }, async () => {
        while (next < runs.length) {
          const index = next++;
          try { allowed[index] = await authorize("GET", `/studio/v1/runs/${encodeURIComponent(runs[index]!.id)}`) === undefined; }
          catch (error) { next = runs.length; throw error; }
        }
      }));
      // Keep only the page and whether one more visible task follows it; count every visible task.
      const shown: StudioRunListItem[] = [], tasks: unknown[] = [];
      let total = 0, more = false;
      // The run list carries no steps, so a wait or failure is read once to tell AUTH_REQUIRED / REJECTED from
      // INPUT_REQUIRED / FAILED. An unreadable run keeps its coarse state.
      const detail = new Map<string, string>();
      const classify = async (batch: StudioRunListItem[]) => {
        const open = batch.filter((item) => ["waiting", "paused", "failed"].includes(item.status) && !detail.has(item.id));
        let at = 0;
        await Promise.all(Array.from({ length: Math.min(4, open.length) }, async () => {
          while (at < open.length) {
            const item = open[at++]!;
            try {
              // A run that moved since the list keeps its listed (coarse) state, so state and timestamp stay one snapshot.
              const fresh = associated(await client.getRun(item.id), routeId, item.id);
              if (fresh.status === item.status) detail.set(item.id, taskState(fresh, true));
            } catch { /* coarse */ }
          }
        }));
      };
      const stateOf = (item: StudioRunListItem) => detail.get(item.id) ?? v1States[item.status as keyof typeof v1States];
      const pool: StudioRunListItem[] = [];
      for (const [index, candidate] of runs.entries()) {
        // The scope lookup may read the store (Postgres): awaited, and raced with the request deadline like the query.
        if (allowed[index] && matches(candidate) && (scope === undefined || await bounded(async () => inScope!(candidate.id, scope)))) pool.push(candidate);
      }
      const refining = typeof status === "string" && ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED", "TASK_STATE_FAILED",
        "TASK_STATE_REJECTED"].includes(status);
      if (refining) await classify(pool);
      (refining ? pool.filter((candidate) => stateOf(candidate) === status) : pool).forEach((candidate) => {
        total += 1;
        if (cursor !== undefined && compareWorkflowRunKeys(candidate, cursor) <= 0) return;
        if (shown.length < pageSize) shown.push(candidate); else more = true;
      });
      await classify(shown);
      for (const listed of shown) {
        // Artifacts need a second read: a denial, or a snapshot that no longer matches the selected one, fails masked.
        const view = includeArtifacts ? await client.getRun(listed.id).then((fresh) => fresh.id === listed.id &&
          fresh.entryId === routeId && (fresh.threadId ?? fresh.id) === (listed.threadId ?? listed.id) &&
          v1States[fresh.status as keyof typeof v1States] === v1States[listed.status as keyof typeof v1States] &&
          compareWorkflowRunKeys(fresh, listed) === 0 ? fresh : undefined, () => undefined) : listed;
        if (view === undefined) throw new Error("ListTasks selected task changed");
        if (!Object.hasOwn(v1States, view.status)) throw new Error("Unknown run state");
        const artifacts = includeArtifacts ? task(view as StudioRunView, true).artifacts : undefined;
        tasks.push({ id: view.id, contextId: view.threadId ?? view.id,
          status: { state: stateOf(view as StudioRunListItem), timestamp: view.updatedAt }, ...(artifacts ? { artifacts } : {}) });
      }
      const body = { jsonrpc: "2.0", id, result: { tasks, pageSize, totalSize: total,
        nextPageToken: more ? pageToken(c.a2aTaskCursorKey!, binding, shown.at(-1)!) : "" } };
      if (Buffer.byteLength(JSON.stringify(body)) > 4 * 1024 * 1024) throw new Error("ListTasks response exceeds 4 MiB");
      reply(200, body);
      return;
    }
    let run: StudioRunView, historyLength = 0;
    if (sendingStream || request.method === "SendMessage" || request.method === "message/send") {
      const message = params.message, config = params.configuration === undefined ? {} : params.configuration;
      // A2A v1.0.1 §3.2.2: known configuration fields are type-checked; unknown fields are ignored.
      const modes = object(config) ? config.acceptedOutputModes : undefined;
      if (!only(params, ["message", "configuration", "tenant", "metadata"]) || !object(config) ||
        (Object.hasOwn(params, "tenant") && typeof params.tenant !== "string") ||
        (Object.hasOwn(params, "metadata") && !object(params.metadata)) ||
        [config.blocking, config.returnImmediately].some((value) => value !== undefined && value !== null && typeof value !== "boolean") ||
        (config.historyLength !== undefined && config.historyLength !== null &&
          !(Number.isSafeInteger(config.historyLength) && (config.historyLength as number) >= 0)) ||
        (modes !== undefined && modes !== null && !(Array.isArray(modes) &&
          modes.every((mode) => typeof mode === "string" && mode.trim()))) ||
        // §3.2.2: unknown v1 Message fields are ignored for forward compatibility; known ones stay type-checked.
        !object(message) || (!v1 && !only(message, ["kind", "role", "messageId", "parts", "contextId", "taskId", "metadata",
          "extensions", "referenceTaskIds"])) ||
        (Object.hasOwn(message, "contextId") && !identifier(message.contextId)) ||
        (Object.hasOwn(message, "taskId") && !identifier(message.taskId)) ||
        (Object.hasOwn(message, "metadata") && !object(message.metadata)) ||
        (Object.hasOwn(message, "extensions") && !(Array.isArray(message.extensions) &&
          message.extensions.every(extensionUri))) ||
        (Object.hasOwn(message, "referenceTaskIds") && !(Array.isArray(message.referenceTaskIds) &&
          message.referenceTaskIds.every(identifier))) ||
        (v1 ? message.kind !== undefined && message.kind !== "message" : message.kind !== "message") ||
        message.role !== (v1 ? "ROLE_USER" : "user") || typeof message.messageId !== "string" || !message.messageId.trim() ||
        !Array.isArray(message.parts) || message.parts.length < 1 || message.parts.length > A2A_MAX_MESSAGE_PARTS) throw invalid();
      // Omega extension: params.configuration["omega.model"] selects this run only (see README.md).
      const model = config["omega.model"];
      if (model !== undefined && (typeof model !== "string" || !model.trim())) throw invalid();
      const meta = a2aRunMetadata(Object.hasOwn(params, "metadata") ? params.metadata : undefined);
      if (!meta.ok) throw invalid();
      const pushValues = [config.taskPushNotificationConfig, config.pushNotificationConfig]
        .filter((value) => value !== undefined && value !== null);
      // Config CRUD has no nonempty v1 tenant namespace; never create an unlistable/unrevokable callback.
      if (pushValues.length > 1 || (v1 && pushValues.length > 0 && Object.hasOwn(params, "tenant") && params.tenant !== undefined && params.tenant !== "")) throw invalid();
      const push = pushValues.length ? await sendPushConfig(pushValues[0], v1) : undefined;
      const capturePush = (view: StudioRunView) => {
        if (!push) return;
        const scope = pushScope(c, routeId, (Object.hasOwn(params, "tenant") ? params.tenant : undefined) ?? "");
        scope.store.set(view.id, push);
        scope.watch(view, true);
      };
      // §3.2.2/§3.3.2: refuse only modes that cover none of the produced types.
      if (Array.isArray(modes) && modes.length && !modes.some((mode: string) => {
        const type = mode.split(";")[0]!.trim().toLowerCase();
        return ["*/*", "text/*", "application/*", "text/plain", "application/json"].includes(type);
      })) throw new A2aFault(200, -32005, "Accepted output modes are not supported");
      historyLength = typeof config.historyLength === "number" ? config.historyLength : 0;
      const blocking = typeof config.returnImmediately === "boolean" ? !config.returnImmediately
        : typeof config.blocking === "boolean" ? config.blocking : v1;
      // A provider file belongs to the provider account: no part, task answer or metadata from a caller names one, whatever its place.
      if (findProviderFileReference([message.parts, message.metadata, params.metadata]) !== undefined) {
        throw new A2aFault(400, -32602, PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE);
      }
      const parts = (message.parts as unknown[]).map((part, index) => messagePart(part, index, v1));
      // A2A v1.0.1 §3.3.2: valid but unsupported content is distinct from malformed params.
      // The first unsupported part is named by its index only, after every part has been checked for malformed fields.
      const unsupported = parts.findIndex((part) => part.unsupported);
      if (unsupported >= 0) throw new A2aFault(200, -32005, `Content type is not supported: message.parts[${unsupported}]`);
      // A lone text or data part keeps its plain run input; several parts reach the run as ordered content parts.
      const supported = parts.flatMap((part) => part.unsupported ? [] : [part]);
      const lone = supported.length === 1 ? supported[0]!.legacy : undefined;
      let input: ReturnType<typeof parseStudioEntryRunRequest>;
      try { input = parseStudioEntryRunRequest({ entry: routeId, input: lone ? lone.input : supported.map((part) => part.content) }); }
      catch { throw invalid(); }
      if (c.draining()) throw new A2aFault(503, -32000, "Server is draining");
      const { owner: target, entry } = await resolve();
      if (entry.status !== "ready" || !entry.runnable) throw new A2aFault(409, -32000, "Entry is unavailable");
      if (target.presetId !== undefined) {
        // Push watchers are bound to an entry route; an assistant route would store a callback that never fires.
        if (push !== undefined) throw new A2aFault(400, -32003, "Push notifications are not supported");
        try { input = parseStudioEntryRunRequest({ ...input, entry: target.entryId, preset: { id: target.presetId } }); }
        catch { throw invalid(); }
      }
      const contextId = Object.hasOwn(message, "contextId") ? message.contextId as string : undefined;
      if (Object.hasOwn(message, "taskId")) {
        // §3.4.3: use the existing task, deriving its context only after the same row read/association check as GetTask.
        const taskId = message.taskId as string;
        const read = async () => own(await client.getRun(taskId).catch((error: unknown) => { throw masked(error); }), taskId);
        run = await read();
        if (contextId !== undefined && contextId !== (run.threadId ?? run.id)) throw invalid();
        const lifetime = c.mcpContinuation ?? c.upstream;
        let claims = resumes.get(lifetime);
        if (!claims) { claims = new Map(); resumes.set(lifetime, claims); }
        // Own fields only (P-POLL), as the receipt actor and status reads above do: never Object.prototype's principal or tenant.
        const key = digest([(Object.hasOwn(c, "principal") ? c.principal : undefined) ?? null,
          (Object.hasOwn(params, "tenant") ? params.tenant : undefined) ?? null, routeId, taskId, message.messageId]);
        const fingerprint = digest([run.threadId ?? run.id, input.input]);
        let claim = claims.get(key);
        if (!claim) {
          // Choose the answer, authorize the write and check draining BEFORE reserving: a refused or drained
          // attempt holds no claim, so it neither fills capacity nor blocks a later authorized retry.
          const resume = taskResume(run, input.input); // Terminal, active or non-answerable tasks are UnsupportedOperation.
          const refused = await authorize("POST", `/studio/v1/runs/${encodeURIComponent(taskId)}/resume`);
          if (refused !== undefined) throw new A2aFault(refused, -32000, "Operation not permitted");
          if (c.draining()) throw new A2aFault(503, -32000, "Server is draining");
          claim = claims.get(key); // A concurrent duplicate may have reserved while this one awaited.
          if (claim && claim.input !== fingerprint) throw invalid();
          if (!claim) {
            if (claims.size >= 1024) {
              const now = Date.now();
              for (const [oldKey, oldClaim] of claims) {
                if (oldClaim.settled && (oldClaim.succeeded || now - oldClaim.createdAt >= RESUME_CLAIM_TTL_MS)) {
                  claims.delete(oldKey);
                  if (claims.size < 1024) break;
                }
              }
              if (claims.size >= 1024) throw new A2aFault(503, -32000, "Task continuation capacity exceeded");
            }
            capturePush(run); // Save before the resume can publish a changed/terminal state.
            const newClaim: ResumeClaim = {
              input: fingerprint,
              settled: false,
              succeeded: false,
              createdAt: Date.now(),
              outcome: Promise.resolve().then(async () => {
                try {
                  await own(await client.resume(taskId, resume, { background: true }), taskId);
                  newClaim.settled = true;
                  newClaim.succeeded = true;
                  return { ok: true as const };
                } catch (error) {
                  newClaim.settled = true;
                  if (error instanceof A2aPreDispatchFault) {
                    claims!.delete(key); // Nothing was sent; a later authorized retry may reserve this messageId again.
                    return { ok: false as const, error: error.status === 403 || error.status === 404 ? missing() : error };
                  }
                  return { ok: false as const, error: error instanceof StudioClientError && error.status === 409 ? unsupportedTask() : error };
                }
              })
            };
            claim = newClaim;
            claims.set(key, claim); // Reserved synchronously after the checks; active/recent uncertain outcomes stay latched.
          }
        } else {
          if (claim.input !== fingerprint) throw invalid();
          // Replays still need current write permission; they never dispatch another resume, even at a later wait.
          const refused = await authorize("POST", `/studio/v1/runs/${encodeURIComponent(taskId)}/resume`);
          if (refused !== undefined) throw new A2aFault(refused, -32000, "Operation not permitted");
          if (c.draining()) throw new A2aFault(503, -32000, "Server is draining");
        }
        capturePush(run); // Replays can update a callback, but never dispatch another continuation.
        const pending = claim.outcome;
        const outcome = await bounded(() => pending);
        if (!outcome.ok) throw outcome.error;
        run = await read();
      } else {
        // §3.4.1/§3.4.3: context-only sends keep row-28 behavior: a NEW task on this entry's thread.
        let threadId: string;
        if (contextId === undefined) {
          const created = await client.createThread({ entryId: target.entryId });
          if (!identifier(created.id)) throw new Error("Invalid thread id");
          threadId = created.id;
        } else {
          // A context the caller may not read answers exactly like an unknown one, so a denial reveals nothing.
          const thread = await client.getThread(contextId).catch((error: unknown) => {
            throw error instanceof A2aFault && error.code === -32000 && (error.status === 403 || error.status === 404) ? missing() : error;
          });
          if (thread.id !== contextId || thread.entryId !== target.entryId) throw missing();
          threadId = contextId;
        }
        const started = await client.runOnThread(threadId, parseStudioEntryRunRequest({
          ...input,
          ...(model === undefined ? {} : { model }),
          ...(meta.metadata === undefined ? {} : {
            metadata: {
              ...(Object.hasOwn(input, "metadata") ? input.metadata : undefined),
              ...meta.metadata
            }
          })
        }), { background: true });
        if (!identifier(started.id)) throw new Error("Invalid run id");
        run = await own(await client.getRun(started.id), started.id);
        capturePush(run); // Including a fast terminal snapshot, before joining or opening subscriber SSE.
      }
      // A read denial or association mismatch must stop us before the separately authorized join.
      if (blocking && !streaming) run = await own(await client.join(run.id), run.id);
    } else {
      // History reconstructs only the successful agent output; the run view has no user input.
      const getting = request.method === "GetTask" || request.method === "tasks/get";
      const cancelling = request.method === "CancelTask" || request.method === "tasks/cancel";
      // §3.1.3/§3.1.5/§3.2.4: tenant (and a cancel's metadata) are accepted; historyLength follows the SendMessage rule.
      if (!only(params, ["id", "tenant", ...(getting ? ["historyLength"] : []), ...(cancelling ? ["metadata"] : [])]) ||
        !identifier(params.id) || (Object.hasOwn(params, "tenant") && typeof params.tenant !== "string") ||
        (Object.hasOwn(params, "metadata") && !object(params.metadata)) ||
        (getting && params.historyLength !== undefined && params.historyLength !== null &&
          !(Number.isSafeInteger(params.historyLength) && (params.historyLength as number) >= 0))) throw invalid();
      if (getting && typeof params.historyLength === "number") historyLength = params.historyLength;
      run = await own(await client.getRun(params.id), params.id);
      if (request.method === "CancelTask" || request.method === "tasks/cancel") {
        if (!["running", "queued", "waiting", "paused"].includes(run.status)) {
          throw new A2aFault(200, -32002, "Task is not cancelable");
        }
        run = await own(await client.cancel(params.id), params.id);
      }
    }
    if (streaming) {
      // Reattach only to active tasks; reject before stream authorization or SSE headers.
      if (subscribing && terminal(run)) throw new A2aFault(200, -32004, "Task is in a terminal state");
      // Snapshot transport still requires the independent runs:stream policy, before any disclosure.
      const refused = await authorize("GET", `/studio/v1/runs/${encodeURIComponent(run.id)}/stream`);
      if (refused !== undefined) throw new A2aFault(refused, -32000, "Operation not permitted");
      signal.throwIfAborted();
      // Stream lifetime is bound only to client disconnect plus an optional documented OMEGA_A2A_MAX_STREAM_MS cap.
      const rawMaxStreamMs = process.env.OMEGA_A2A_MAX_STREAM_MS;
      const parsedMaxStreamMs = rawMaxStreamMs !== undefined && rawMaxStreamMs.trim() !== "" ? Number(rawMaxStreamMs) : undefined;
      const maxStreamMs = parsedMaxStreamMs !== undefined && Number.isFinite(parsedMaxStreamMs) && parsedMaxStreamMs > 0 ? parsedMaxStreamMs : undefined;
      const maxStreamController = maxStreamMs !== undefined ? new AbortController() : undefined;
      let maxStreamTimedOut = false;
      const maxStreamTimer = maxStreamController !== undefined
        ? setTimeout(() => { maxStreamTimedOut = true; maxStreamController.abort(); }, maxStreamMs!)
        : undefined;
      maxStreamTimer?.unref?.();
      const activeStreamSignal = maxStreamController !== undefined ? AbortSignal.any([abort.signal, maxStreamController.signal]) : abort.signal;
      streamSignal = activeStreamSignal;
      const writeFrameWithSignal = async (value: unknown, status: number, writeSignal: AbortSignal) => {
        writeSignal.throwIfAborted();
        const hostError = object(value) && object(value.error) ? restHostError(status, value.error) : undefined;
        const frame = restPath === undefined ? `data: ${JSON.stringify(value)}\n\n`
          : hostError ? `data: ${JSON.stringify(hostError)}\n\n` : restStreamFrame(value);
        if (frame === undefined) throw new A2aFault(502, -32006, "Invalid agent response");
        if (!c.res.write(frame)) {
          try { await once(c.res, "drain", { signal: AbortSignal.any([writeSignal, AbortSignal.timeout(60_000)]) }); }
          catch (error) { if (!writeSignal.aborted) drainStalled = true; throw error; }
        }
      };
      writeFrame = (value, status = 200) => writeFrameWithSignal(value, status, activeStreamSignal);
      const emit = (result: unknown) => writeFrame!({ jsonrpc: "2.0", id, result });
      // §11.7 closes HTTP+JSON at interrupted states; JSON-RPC retains its nonterminal wait semantics.
      const finished = (view: StudioRunView) => terminal(view) || (restPath !== undefined && inputRequired(view));
      const subscription = finished(run) ? undefined : taskStream(c, await ownerOf(run), run).subscribe(async () => {
        const refused = await authorize("GET", `/studio/v1/runs/${encodeURIComponent(run.id)}`);
        if (refused !== undefined) throw new A2aFault(refused, -32000, "Operation not permitted");
      }, activeStreamSignal, () => { c.res.destroy(); });
      try {
        // Registration and capture are synchronous: a late subscriber's Task precedes every event after this cut.
        const snapshot = subscription?.snapshot ?? run;
        const first = task(snapshot, v1, historyLength);
        if (v1 && first.contextId !== (run.threadId ?? run.id)) throw missing();
        c.res.writeHead(200, { ...c.cors, ...negotiated, "content-type": "text/event-stream", "cache-control": "no-store" });
        await emit(v1 ? { task: first } : first);
        if (subscription && !finished(snapshot)) {
          subscription.start();
          for (let batch = await subscription.next(); batch !== undefined; batch = await subscription.next()) {
            // §4.2.1/§4.2.2: updates belong to the initial task's context, not a changed upstream association.
            if (v1 && batch.contextId !== first.contextId) throw missing();
            for (const frame of v1 ? batch.v1 : batch.legacy) await emit(frame);
            if (batch.final || (restPath !== undefined && batch.interrupted)) break;
          }
        }
        if (maxStreamTimedOut && !abort.signal.aborted && !c.res.destroyed) {
          const timeoutBody = { jsonrpc: "2.0", id, error: { code: -32000, message: "Stream maximum duration reached; resubscribe to continue" } };
          await writeFrameWithSignal(timeoutBody, 200, abort.signal);
        }
        c.res.end();
      } finally {
        if (maxStreamTimer !== undefined) clearTimeout(maxStreamTimer);
        subscription?.close();
      }
      return;
    }
    const result = task(run, v1, historyLength);
    reply(200, { jsonrpc: "2.0", id, result: request.method === "SendMessage" ? { task: result } : result });
  } catch (error) {
    c.req.resume();
    const model = error instanceof StudioClientError &&
      ((error.status === 400 && error.code === "model_unknown") || (error.status === 422 && error.code === "model_unavailable")) &&
      typeof error.details?.model === "string" ? { code: error.code, model: error.details.model,
        ...(typeof error.details.reason === "string" ? { reason: error.details.reason } : {}) } : undefined;
    // A model selection failure is HTTP 200 over JSON-RPC. Over HTTP+JSON it is HTTP 400: INVALID_ARGUMENT for an unknown
    // model (as Studio's 400), FAILED_PRECONDITION for one the deployment cannot use (Studio's 422 has no canonical code).
    const modelInfo = model === undefined ? undefined : { "@type": ERROR_INFO_TYPE,
      reason: model.code === "model_unknown" ? "MODEL_UNKNOWN" : "MODEL_UNAVAILABLE", domain: OMEGA_ERROR_DOMAIN,
      metadata: { model: model.model, ...(model.reason === undefined ? {} : { reason: model.reason }) } };
    if (modelInfo !== undefined && restPath !== undefined) {
      modelFailure = { name: modelInfo.reason === "MODEL_UNKNOWN" ? "INVALID_ARGUMENT" : "FAILED_PRECONDITION", info: modelInfo };
    }
    const fault = model ? new A2aFault(restPath === undefined ? 200 : 400, -32000, "Model selection failed")
      : error instanceof A2aFault ? error
      : error instanceof PushConfigError ? new A2aFault(error.status, error.code, error.message)
      : error instanceof StudioClientError && error.status === 404 ? missing()
      : error instanceof StudioClientError && error.status === 400 ? invalid()
      : error instanceof StudioClientError && error.status === 409 && error.code === "run_not_cancellable"
        ? new A2aFault(200, -32002, "Task is not cancelable")
      : error instanceof StudioClientError && error.status === 413
        ? new A2aFault(413, -32602, "Request exceeds upstream body limit")
      : new A2aFault(502, -32603, "Upstream operation failed");
    // A v1 method's details are an array of ErrorInfo (§9.5); a 0.3 method keeps the model object and no other data.
    const v1Error = rpcMethod !== undefined && v1Methods.includes(rpcMethod);
    const info = modelInfo ?? a2aErrorInfo(fault.code);
    const data = !v1Error ? model : info === undefined ? undefined : [info];
    const body = { jsonrpc: "2.0", id, error: { code: fault.code, message: fault.message, ...(data ? { data } : {}) } };
    if (!c.res.destroyed && !c.res.headersSent) {
      reply(jsonRpc ? jsonRpcStatus(fault) : fault.status, body);
    } else if (writeFrame && !c.res.destroyed) {
      if (!streamSignal!.aborted && !drainStalled) {
        try { await writeFrame(body, fault.status); }
        catch { /* A disconnected or expired subscriber receives no further frame. */ }
      }
      if (c.res.writableNeedDrain) c.res.destroy();
      else c.res.end();
    }
  } finally { abort.abort(); c.res.off("close", disconnected); }
}

// A remote location inside content a data part carries. A lone data part whose value is an array of Omega content parts is read as
// multimodal content, so a url in it would be fetched by the provider with the deployment's credentials or network. One rule
// for every place a part's value can become model content: inside any object that is a binary content part (image, audio, video
// or file, at any depth, including parts nested in other parts and the elements of an array under such a part), every field that
// names a location (or an object under such a field) must hold a well-formed `data:<media type>;base64,<data>` URL, and a provider
// file reference (file_id, fileId) is refused outright, whatever its value: it names an object in the deployment's own provider
// account. A field names a location when its folded key (case-folded, with `_`, `-`, `.` and spaces removed) contains url, uri,
// href, src, link or location anywhere (URLpath, imageurlv2, linkedAccount, u.r.l), the rule that held any such substring, or is a
// media url/uri key (below), or ends in uri beside a mimeType or mediaType key. A place where a location word appears does not
// count when it lies inside one of the ordinary words security, securities, maturity, maturities, curl, blink, allocation,
// relocation, dislocation, collocation or translocation (the last seven also as plurals) written as a whole word of the key (split
// at case changes, digits and any character other than a letter or digit): maxAllocation, max_allocation, imageCurl and
// contentSecurity run, while picUrl, cUrl, webLink, physicalLocation, storeLocation, maxallocation, securitylevel, secUriType, DOCurl,
// WEBlink and DBlink, where the ordinary word is only part of a word or starts right after a capital, are held. Any other value is refused: a scheme (any, compared case-insensitively),
// a `//` prefix and a relative reference are all remote references to the provider.
// A node is binary content by its `type` (Omega's own six modalities and the provider names for them, compared ignoring
// spaces and control characters and case-folding), by carrying a key only provider-shaped media has (OpenAI input_image, Gemini
// fileData / inlineData, Bedrock s3Location), by carrying any key that, case-folded with `_` and `-` removed, is an
// image/audio/video/file/document/media/pdf url or uri (image_url, imageUrl, file_uri, fileUri, mediaUrl ...) or gcsUri, or a key
// ending in uri beside a mimeType or mediaType key, or, with no type at all, by being an `image`, `audio`, `video` or `document`
// object that has a `source` (Bedrock, Anthropic). This holds for any JSON a data part carries: business JSON with such a key or
// type is held to the same rule (fail closed); JSON with a url key, none of these keys or types
// and not nested under such an object is not content and is not touched.
const BINARY_CONTENT = new Set(["image", "audio", "video", "file", "image_url", "input_image", "input_file", "input_audio", "audio_url", "video_url", "document",
  "media", "image_file", "audio_file", "input_video", "pdf", "document_url", "file_data"]);
// Keys compared case-folded with `_` and `-` removed.
const MEDIA_KEYS = new Set(["inputimage", "filedata", "inlinedata", "s3location"]);
const MEDIA_KEY_NAMES: ReadonlySet<string> = new Set([
  ...["image", "audio", "video", "file", "document", "media", "pdf"].flatMap((kind) => [`${kind}url`, `${kind}uri`]), "gcsuri"
]);
const MEDIA_TYPE_KEYS = new Set(["mimetype", "mediatype"]);
const MEDIA_WRAPPERS = new Set(["image", "audio", "video", "document"]);
const LOCATION_PARTS = ["url", "uri", "href", "src", "link", "location"];
// Ordinary words that contain a location word but never name one. Each counts only as a whole word of the key, never as part of
// one: its first letters may end the word before (picUrl, webLink, physicalLocation, storeLocation, protocolLocation), so
// picurl, weblink, maxallocation and imagecurl stay held.
const ORDINARY_WORDS = new Set(["security", "securities", "maturity", "maturities", "curl", "curls", "blink", "blinks", "allocation",
  "allocations", "relocation", "relocations", "dislocation", "dislocations", "collocation", "collocations", "translocation", "translocations"]);
// A run of capitals is one word, and keeps a plural `s` (imageURLs); every other character separates words.
const WORD = /[A-Z]+s(?![a-z])|[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;
const FOLDED_OUT = /[ ._-]/;
const keyOf = (field: string) => field.toLowerCase().replace(/[_-]/g, "");
function namesLocation(field: string, typed: boolean): boolean {
  const key = keyOf(field);
  if (MEDIA_KEY_NAMES.has(key) || (typed && key.endsWith("uri"))) return true;
  // The folded key, and where each character of the field starts in it.
  let folded = "";
  const at: number[] = [];
  for (let i = 0; i < field.length; i += 1) {
    at.push(folded.length);
    const char = field.charAt(i);
    if (!FOLDED_OUT.test(char)) folded += char.toLowerCase();
  }
  at.push(folded.length);
  const ordinary: Array<[number, number]> = [];
  for (const match of field.matchAll(WORD)) {
    // A word starting with a capital right after another capital may be the end of a run (DOCurl, WEBlink): not whole, so held.
    if (/[A-Z]/.test(match[0].charAt(0)) && /[A-Z]/.test(field.charAt(match.index - 1))) continue;
    if (ORDINARY_WORDS.has(match[0].toLowerCase())) ordinary.push([at[match.index] ?? 0, at[match.index + match[0].length] ?? 0]);
  }
  // Every place a location word appears must lie inside an ordinary word, or the field names a location (fail closed).
  return LOCATION_PARTS.some((part) => {
    for (let i = folded.indexOf(part); i >= 0; i = folded.indexOf(part, i + 1)) {
      if (!ordinary.some(([start, end]) => start <= i && i + part.length <= end)) return true;
    }
    return false;
  });
}
// Spaces and control characters are removed wherever they are (a linear pass; an unanchored trailing-run pattern backtracks).
const typeOf = (type: string) => type.replace(/[\s\u0000-\u001f]/gu, "").toLowerCase();
function inlineDataUrl(value: string): boolean {
  const text = value.replace(/^[\s\u0000-\u001f]+/u, "");
  if (!/^data:/i.test(text)) return false;
  const comma = text.indexOf(",");
  if (comma < 0) return false;
  const header = text.slice(5, comma), payload = text.slice(comma + 1);
  const bytes = /;base64$/i.exec(header);
  return bytes !== null && mediaTypeValid(header.slice(0, bytes.index)) && payload.length > 0 && base64(payload);
}
function locationRefused(value: unknown): boolean {
  if (typeof value === "string") return !inlineDataUrl(value);
  if (typeof value !== "object" || value === null) return true;
  return Object.values(value).some(locationRefused);
}
function binaryContent(node: Record<string, unknown>, keys: readonly string[]): boolean {
  const type = node.type;
  if (typeof type === "string" && BINARY_CONTENT.has(typeOf(type))) return true;
  const typed = keys.some((key) => MEDIA_TYPE_KEYS.has(key));
  return keys.some((key) => MEDIA_KEYS.has(key) || MEDIA_KEY_NAMES.has(key) || (typed && key.endsWith("uri")));
}
function remoteContent(root: unknown): boolean {
  // `inside` marks a node reached through a binary content part (a `source` object, an `image_url` object, an array element), whose
  // location fields count too. An array is transparent: its elements inherit its parent's content status. A `metadata` field is
  // excluded only from inheriting content status: a node under it that is itself binary content is still checked.
  const stack: Array<[unknown, boolean]> = [[root, false]];
  while (stack.length > 0) {
    const [node, inside] = stack.pop()!;
    if (typeof node !== "object" || node === null) continue;
    const fields = Object.entries(node);
    const keys = fields.map(([field]) => keyOf(field));
    const content = inside || (!Array.isArray(node) && binaryContent(node as Record<string, unknown>, keys));
    const typed = keys.some((key) => MEDIA_TYPE_KEYS.has(key));
    for (const [field, value] of fields) {
      if (content && (keyOf(field) === "fileid" || (namesLocation(field, typed) && locationRefused(value)))) return true;
      // A wrapper object such as Bedrock's { image: { source: ... } } is content, though it has no type.
      const wrapper = !Array.isArray(node) && MEDIA_WRAPPERS.has(field.toLowerCase()) && typeof value === "object" && value !== null &&
        !Array.isArray(value) && Object.hasOwn(value, "source");
      stack.push([value, (content || wrapper) && field !== "metadata"]);
    }
  }
  return false;
}

const SCOPE_REFUSAL = "This deployment's A2A endpoint does not serve callers whose access is limited by a filter.";
const scopeRefusal = () => new A2aPreDispatchFault(403, -32000, SCOPE_REFUSAL);
// A refused probe is not a pass: only a decision that carries no scope on every list operation leaves a caller unscoped.
async function scopedCaller(c: ServeMountContext, run: <T>(work: () => Promise<T>) => Promise<T>): Promise<boolean> {
  // getPreset has no list scope: a filter on its allow limits the caller. A refusal is not a pass and not this refusal: the
  // per-call checks keep answering it, and a denied preset still reads as an unknown one.
  if (c.decisionFilter !== undefined) {
    const read = await run(() => c.decisionFilter!({ operationId: "getPreset", resource: "assistants", action: "read", method: "GET", pathname: "/studio/v1/presets/probe" }));
    if (read.filtered === true) return true;
  }
  if (c.authorizeScoped === undefined) return false;
  // Threads, runs and assistants (a route id may name a preset): a filter on any of them limits the caller.
  for (const [method, pathname] of [["GET", "/studio/v1/threads"], ["GET", "/studio/v1/runs"],
    ["GET", "/studio/v1/entries/a2a/presets"], ["POST", "/studio/v1/presets/search"]] as const) {
    const decision = await run(() => c.authorizeScoped!(method, pathname));
    if (Object.hasOwn(decision, "scope") && decision.scope !== undefined) return true;
  }
  return false;
}

type PushScopePrincipal = NonNullable<ServeMountContext["principal"]>;

// Front-configured OMEGA_A2A_PUSH_STORE_DIR (set when startFrontServer initializes startup restore).
const pushStoreDirs = new WeakMap<object, string>();

function buildScopeMeta(scopeKey: string, entryId: string, tenant: unknown, principal: PushScopePrincipal | null): PersistedPushScopeMeta | undefined {
  return principal !== null && typeof tenant === "string" ? { scopeKey, entryId, tenant, principal } : undefined;
}

async function authorizePushScopeFetch(
  c: ServeMountContext,
  pathname: string,
  restoredScope: boolean
): Promise<{ readonly refused?: 403 | 404 | undefined; readonly scope?: Readonly<Record<string, string>> | undefined }> {
  if (restoredScope && await scopedCaller(c, (work) => work())) return { refused: 403 as const };
  if (c.authorizeScoped === undefined) return { refused: await c.authorize("GET", pathname) };
  const decision = await c.authorizeScoped("GET", pathname);
  return Object.hasOwn(decision, "scope") && decision.scope !== undefined
    ? { refused: 403 as const }
    : { refused: Object.hasOwn(decision, "refused") ? decision.refused : undefined };
}

export interface RestorePersistedA2aPushScopesOptions {
  readonly lifetime: object;
  readonly upstream: ServeMountContext["upstream"];
  /**
   * Required per-principal authorization factory. Every restored scope re-runs authorization
   * for its persisted principal on every Studio read, change-feed subscription, and delivery.
   * Returning `undefined` refuses restoration for that principal (fail-closed).
   */
  readonly authorizeFor: (principal: PushScopePrincipal) => {
    readonly authorize: ServeMountContext["authorize"];
    readonly authorizeScoped?: ServeMountContext["authorizeScoped"];
    readonly decisionFilter?: ServeMountContext["decisionFilter"];
  } | undefined;
  readonly storeDir?: string | undefined;
  readonly server?: Server | undefined;
}

/**
 * Restores persisted A2A push scopes from `OMEGA_A2A_PUSH_STORE_DIR` at server startup so
 * in-flight tasks deliver their notifications across restarts without waiting for a new request.
 * Fails closed: scopes without a valid persisted principal, with a mismatched scope key, without
 * an `authorizeFor` factory, or refused by `authorizeFor` are never restored.
 */
export function restorePersistedA2aPushScopes(options: RestorePersistedA2aPushScopesOptions): number {
  const dir = (Object.hasOwn(options, "storeDir") ? options.storeDir : undefined)?.trim() || process.env.OMEGA_A2A_PUSH_STORE_DIR?.trim();
  if (!dir) return 0;
  pushStoreDirs.set(options.lifetime, dir);
  const authorizeFor = Object.hasOwn(options, "authorizeFor") ? options.authorizeFor : undefined;
  if (typeof authorizeFor !== "function") return 0;
  const entries = listPersistedPushScopeFiles(dir);
  if (entries.length === 0) return 0;
  let restored = 0;
  for (const { meta } of entries) {
    if (digest([meta.principal, meta.tenant, meta.entryId]) !== meta.scopeKey) continue;
    let auth: ReturnType<RestorePersistedA2aPushScopesOptions["authorizeFor"]>;
    try { auth = authorizeFor(meta.principal); } catch { continue; }
    if (!auth || typeof auth.authorize !== "function") continue;
    let scopes = pushScopes.get(options.lifetime);
    if (!scopes) {
      scopes = new Map();
      pushScopes.set(options.lifetime, scopes);
      const owned = scopes;
      options.server?.once("close", () => { for (const scope of owned.values()) scope.close(); owned.clear(); });
    }
    if (scopes.has(meta.scopeKey)) continue;
    const syntheticCtx = {
      req: { socket: options.server ? { server: options.server } : {} },
      upstream: options.upstream,
      principal: meta.principal,
      authorize: auth.authorize,
      ...(auth.authorizeScoped !== undefined ? { authorizeScoped: auth.authorizeScoped } : {}),
      ...(auth.decisionFilter !== undefined ? { decisionFilter: auth.decisionFilter } : {})
    } as unknown as ServeMountContext;
    const scope = createPushScope(
      syntheticCtx,
      meta.entryId,
      meta.scopeKey,
      () => { if (scopes!.get(meta.scopeKey) === scope) scopes!.delete(meta.scopeKey); },
      dir,
      meta,
      true
    );
    if (scope.watcherCount === 0) {
      scope.close();
      continue;
    }
    scopes.set(meta.scopeKey, scope);
    restored += 1;
  }
  return restored;
}
