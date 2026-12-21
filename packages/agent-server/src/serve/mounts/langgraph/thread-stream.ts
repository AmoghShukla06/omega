// The LangGraph SDK v3 thread-centric stream protocol over SSE: `POST /threads/{id}/commands` and
// `POST /threads/{id}/stream/events`, as `@langchain/langgraph-sdk` 1.17.0 and `langgraph_sdk` 0.4.14 speak it (wire shapes:
// `@langchain/protocol` 0.0.21). The protocol rides the existing run engine: a command becomes the same Studio run start or
// resume the LangGraph run routes make, and an event stream is Studio's thread stream (the one `GET /threads/{id}/stream` reads)
// translated by the v1/v2 frame translator and then re-framed as protocol events. Nothing here keeps a second run engine; the
// only state is the per-connection translation and a bounded map of the runs a command started (see `deliverable`).
// The WebSocket transport is a GET upgrade on the event stream path (thread-stream-ws.ts), re-issued as these routes.
import { createLangGraphFrameTranslator, LangGraphRequestError } from "./translate.js";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: Json, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;
const text = (value: unknown): value is string => typeof value === "string" && value !== "";

/** The protocol's channels (`Channel` in @langchain/protocol), plus `custom:<name>`. */
export const THREAD_STREAM_CHANNELS: ReadonlySet<string> = new Set(["values", "updates", "messages", "tools", "lifecycle", "input", "checkpoints", "tasks", "custom"]);
/**
 * The Studio thread stream every event stream reads: one fixed set of modes, whatever the filter, so a protocol event has the same
 * `seq` and `event_id` on every connection (the filter is applied after numbering).
 */
export const THREAD_STREAM_UPSTREAM_QUERY = new URLSearchParams({ streamMode: "values,updates,messages-tuple,custom,tasks,checkpoints", subgraphs: "true" }).toString();
/** The 405 of a GET on the event stream path that is not the WebSocket upgrade (or reaches a server on Node.js before 22.21). */
export const THREAD_STREAM_WEBSOCKET_REFUSAL = "A GET on this path opens the WebSocket transport of the LangGraph thread stream protocol only as a WebSocket upgrade (served on Node.js 22.21 or later); the SSE transport is POST /threads/{thread_id}/commands and POST /threads/{thread_id}/stream/events.";
/** `GET` on the event stream path that reaches the mount (an upgrade the server took never does) is answered with the 405 above. */
export const isThreadStreamWebSocketPath = (method: string, pathname: string): boolean => method === "GET" && /^\/threads\/[^/]+\/stream\/events$/.test(pathname);

/** A protocol command as the mount carries it: `run.start` and `input.respond` start or resume a run; anything else is answered as an error. */
export type ProtocolCommand =
  | { readonly id: number; readonly method: "run.start"; readonly run: Json }
  | { readonly id: number; readonly method: "input.respond"; readonly resume: unknown; readonly update?: Json; readonly goto?: string | readonly string[]; readonly interruptIds: readonly string[] }
  | { readonly id: number; readonly method: string; readonly error: "unknown_command" | "invalid_argument" | "not_supported"; readonly message: string };

// `multitaskStrategy` rides beside `multitask_strategy` in what @langchain/langgraph-sdk 1.17.0 sends (`withMultitaskStrategy`).
const RUN_START_KEYS = ["assistant_id", "input", "config", "metadata", "langsmith_tracer", "multitask_strategy", "multitaskStrategy", "context"];
/** A LangGraph interrupt id (32 hex): an answer that names one resumes that interrupt by id (a map), never another one. */
const LANGGRAPH_INTERRUPT_ID = /^[0-9a-f]{32}$/;
const RESPOND_KEYS = ["namespace", "interrupt_id", "response", "update", "goto", "config", "metadata", "strict_resume"];

/**
 * A `/commands` body as a {@link ProtocolCommand}. A body that is not a command (no integer `id` or no `method`) is a 422; a
 * command the mount cannot carry keeps its id and is answered with the protocol's error envelope.
 * - `run.start` becomes a LangGraph thread run body (`if_not_exists: "create"`: the protocol creates the thread on its first
 *   run); `langsmith_tracer` is accepted and not used.
 * - `input.respond` (one interrupt, or `responses` for several at one checkpoint) becomes a LangGraph `Command(resume=...)`:
 *   the answer alone for one interrupt, a map of interrupt id to answer for several; `update` and `goto` ride along.
 */
export function fromProtocolCommand(value: unknown): ProtocolCommand {
  if (!isObject(value) || !Number.isSafeInteger(own(value, "id")) || (own(value, "id") as number) < 0 || !text(own(value, "method"))) {
    throw new LangGraphRequestError("Request body is not a protocol command", 422);
  }
  const id = own(value, "id") as number, method = own(value, "method") as string;
  const params = own(value, "params") ?? {};
  const invalid = (message: string): ProtocolCommand => ({ id, method, error: "invalid_argument", message });
  if (method === "run.start") {
    if (!isObject(params)) return invalid("run.start params must be an object");
    if (!text(own(params, "assistant_id"))) return invalid("run.start needs assistant_id");
    if (Object.keys(params).some(key => !RUN_START_KEYS.includes(key))) return invalid("run.start has a field this server does not carry");
    const run: Json = { assistant_id: own(params, "assistant_id"), input: own(params, "input") ?? null, if_not_exists: "create" };
    for (const key of ["config", "metadata", "multitask_strategy", "context"]) if (own(params, key) !== undefined && own(params, key) !== null) run[key] = own(params, key);
    if (run.multitask_strategy === undefined && own(params, "multitaskStrategy") !== undefined && own(params, "multitaskStrategy") !== null) run.multitask_strategy = own(params, "multitaskStrategy");
    return { id, method, run };
  }
  if (method === "input.respond") {
    if (!isObject(params) || Object.keys(params).some(key => key !== "responses" && !RESPOND_KEYS.includes(key))) return invalid("input.respond params must be one response or a responses list");
    const update = own(params, "update"), goto = own(params, "goto");
    if (update !== undefined && update !== null && !isObject(update)) return invalid("input.respond update must be an object");
    if (goto !== undefined && goto !== null && !text(goto) && !(Array.isArray(goto) && goto.every(text))) return invalid("input.respond goto must name nodes");
    const extra = { ...(isObject(update) && Object.keys(update).length > 0 ? { update } : {}), ...(text(goto) || Array.isArray(goto) && goto.length > 0 ? { goto: goto as string | string[] } : {}) };
    const responses = own(params, "responses");
    if (responses !== undefined) {
      if (!Array.isArray(responses) || responses.length === 0 || responses.some(entry => !isObject(entry) || !text(own(entry, "interrupt_id")) || !Object.hasOwn(entry, "response"))) {
        return invalid("input.respond responses must list interrupt_id and response");
      }
      const ids = responses.map(entry => own(entry as Json, "interrupt_id") as string);
      return { id, method, resume: Object.fromEntries(responses.map(entry => [own(entry as Json, "interrupt_id") as string, own(entry as Json, "response")])), ...extra, interruptIds: ids };
    }
    if (!Object.hasOwn(params, "response")) return invalid("input.respond needs response");
    const response = own(params, "response"), interruptId = own(params, "interrupt_id");
    if (response === null || response === undefined) return invalid("input.respond response must not be null");
    if (interruptId !== undefined && interruptId !== null && !text(interruptId)) return invalid("input.respond interrupt_id must be a string");
    // A LangGraph interrupt is answered by its id (Command(resume={id: answer})): with several pending it picks that one, and an id
    // already answered is refused rather than taken as the answer to the next interrupt. Other ids (an Omega step's) answer the run's one wait.
    if (text(interruptId) && LANGGRAPH_INTERRUPT_ID.test(interruptId)) return { id, method, resume: { [interruptId]: response }, ...extra, interruptIds: [interruptId] };
    return { id, method, resume: response, ...extra, interruptIds: text(interruptId) ? [interruptId] : [] };
  }
  if (["subscription.subscribe", "subscription.unsubscribe", "subscription.reconnect"].includes(method)) {
    return { id, method, error: "unknown_command", message: "Subscriptions are connection-scoped over SSE: open POST /threads/{thread_id}/stream/events with the filter" };
  }
  if (["agent.getTree", "input.inject", "state.get", "state.listCheckpoints", "state.fork"].includes(method)) {
    return { id, method, error: "not_supported", message: `${method} is not supported by this server yet` };
  }
  return { id, method, error: "unknown_command", message: "Unknown command" };
}

/** An event stream's filter (`EventStreamRequest`) and its replay cursor. */
export interface ThreadStreamFilter {
  readonly channels: readonly string[];
  readonly namespaces?: readonly (readonly string[])[];
  readonly depth?: number;
  /** Replay the events after this seq (exclusive), then go live; absent: the thread's current run, then live. */
  readonly since?: number;
}

/** A `/stream/events` body as a {@link ThreadStreamFilter}; the `Last-Event-ID` header is the same cursor as `since` (the body wins). Anything else is a 422. */
export function fromEventStreamRequest(value: unknown, lastEventId: string | undefined): ThreadStreamFilter {
  if (!isObject(value)) throw new LangGraphRequestError("The event stream request must be an object", 422);
  const channels = own(value, "channels"), namespaces = own(value, "namespaces"), depth = own(value, "depth"), since = own(value, "since");
  if (!Array.isArray(channels) || !channels.every(channel => text(channel) && (THREAD_STREAM_CHANNELS.has(channel) || /^custom:.+/.test(channel)))) {
    throw new LangGraphRequestError("channels must be a list of protocol channels", 422);
  }
  if (namespaces !== undefined && namespaces !== null && !(Array.isArray(namespaces) && namespaces.every(ns => Array.isArray(ns) && ns.every(segment => typeof segment === "string")))) {
    throw new LangGraphRequestError("namespaces must be a list of namespaces", 422);
  }
  if (depth !== undefined && depth !== null && !(Number.isSafeInteger(depth) && (depth as number) >= 0)) throw new LangGraphRequestError("depth must be a non-negative integer", 422);
  if (since !== undefined && since !== null && !(Number.isSafeInteger(since) && (since as number) >= 0)) throw new LangGraphRequestError("since must be a non-negative integer", 422);
  let cursor = typeof since === "number" ? since : undefined;
  if (cursor === undefined && lastEventId !== undefined && lastEventId.trim() !== "") {
    if (!/^[0-9]{1,16}$/.test(lastEventId.trim()) || !Number.isSafeInteger(Number(lastEventId.trim()))) throw new LangGraphRequestError("Last-Event-ID must be an event seq", 422);
    cursor = Number(lastEventId.trim());
  }
  return {
    channels: channels as string[],
    ...(Array.isArray(namespaces) ? { namespaces: namespaces as string[][] } : {}),
    ...(typeof depth === "number" ? { depth } : {}),
    ...(cursor === undefined ? {} : { since: cursor })
  };
}

/** One protocol event (`Event` in @langchain/protocol). */
export interface ProtocolEvent {
  readonly type: "event";
  readonly method: string;
  readonly params: { readonly namespace: readonly string[]; readonly timestamp: number; readonly node?: string; readonly data: unknown };
  readonly seq: number;
  readonly event_id: string;
}

/** The channel an event is filtered by. */
function channelOf(event: ProtocolEvent): string {
  return event.method === "input.requested" || event.method === "input.answered" ? "input" : event.method;
}

/**
 * Whether an event passes a filter: its channel is named (`custom` also by `custom:<name>`), and its namespace starts with one of
 * the filter's namespaces (each segment compared before any `:<task id>`), at most `depth` levels below it.
 */
export function matchesThreadStreamFilter(event: ProtocolEvent, filter: ThreadStreamFilter): boolean {
  const channel = channelOf(event);
  const name = channel === "custom" && isObject(event.params.data) ? own(event.params.data, "name") : undefined;
  if (!filter.channels.includes(channel) && !(text(name) && filter.channels.includes(`custom:${name}`))) return false;
  // As the SDKs match (`isPrefixMatch` / `is_prefix_match`): no namespaces matches every namespace, whatever the depth; a prefix
  // segment with a `:<task id>` matches that segment exactly, one without matches the event's segment before its `:`.
  if (filter.namespaces === undefined || filter.namespaces.length === 0) return true;
  const ns = event.params.namespace;
  const same = (part: string, actual: string) => part === actual || (!part.includes(":") && actual.split(":")[0] === part);
  return filter.namespaces.some(prefix => prefix.length <= ns.length && prefix.every((part, index) => same(part, ns[index]!))
    && (filter.depth === undefined || ns.length - prefix.length <= filter.depth));
}

/** One event as an SSE block: its seq is the SSE id (a browser EventSource resumes with it), its JSON the data. */
export const protocolSse = (event: ProtocolEvent): string => `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;

/** The root lifecycle status a Studio run end reports: a cancel (and a cancel by a restart) is `failed` naming it. */
function lifecycleOf(status: unknown): { readonly event: "completed" | "interrupted" | "failed"; readonly error?: string } {
  if (status === "succeeded") return { event: "completed" };
  if (status === "waiting" || status === "paused") return { event: "interrupted" };
  if (status === "cancelled" || status === "interrupted") return { event: "failed", error: "The run was cancelled." };
  return { event: "failed", error: "The run failed." };
}

// A thread-wide seq from Studio's per-run ids: the run's order on the thread, then its own event seq, then the place of the protocol
// event among those that event made. The same Studio frames give the same numbers on every connection, live or replayed.
// 2^21 runs per thread, 2^24 Studio events per run and 256 protocol events per Studio event stay inside Number.MAX_SAFE_INTEGER.
// A run's end takes the last slot after its last event: a pause the next to last, a final end the last, so a pause then a cancel
// (two ends with no event between) get two increasing seqs.
const RUN_SPAN = 2 ** 32, EVENT_SPAN = 256, LAST_IN_EVENT = EVENT_SPAN - 1;

/** What one Studio frame became: protocol events, and whether the frame marked the end of Studio's stored part (`studio.replayed`). */
export interface ThreadStreamFrame { readonly events: readonly ProtocolEvent[]; readonly replayed?: true; readonly runId?: string }

interface OpenMessage { readonly id: string; readonly namespace: readonly string[]; readonly node?: string; readonly text: string }

/**
 * A translator of one Studio thread stream (the fixed modes of {@link THREAD_STREAM_UPSTREAM_QUERY}) into protocol events. Each
 * Studio mode frame goes through the v1/v2 translator of its run (`createLangGraphFrameTranslator`, so values, updates, custom,
 * tasks and checkpoints keep the LangGraph shapes the run routes send) and is re-framed:
 * - `values` → `values`; `updates` → one `updates` per node, and a graph's `__interrupt__` → `input.requested` per interrupt
 *   (`interrupt_id`, `payload`, and `value`, which langgraph_sdk reads);
 * - `messages` (the `(chunk, metadata)` pair) → `message-start`, `content-block-start`, `content-block-delta` (text) and, when the
 *   node's update, a new message or the run's end closes it, `content-block-finish` and `message-finish`;
 * - `custom` → `{payload}` (`name` kept when the writer named it), `tasks` as sent, `checkpoints` → `{id, parent_id?, step, source}`;
 * - the run's first frame → `lifecycle` `started`; `studio.end` → `completed`, `interrupted` (a pause) or `failed` (a failure or a
 *   cancel, with `error`); `studio.error` → `failed`.
 */
export function createThreadStreamTranslator(threadId: string, now: () => number = Date.now): (event: string, data: string) => ThreadStreamFrame {
  const runs = new Map<string, { readonly ordinal: number; last: number; readonly translate: ReturnType<typeof createLangGraphFrameTranslator>; readonly counters: Map<number, number>; readonly messages: Map<string, OpenMessage>;
    readonly asked: Set<string>; readonly waiting: Map<string, unknown> }>();
  const runOf = (runId: string) => {
    let run = runs.get(runId);
    if (run === undefined) {
      run = { ordinal: runs.size + 1, last: 0, translate: createLangGraphFrameTranslator({ runId, threadId }), counters: new Map(), messages: new Map(), asked: new Set(), waiting: new Map() };
      runs.set(runId, run);
    }
    return run;
  };
  const make = (method: string, namespace: readonly string[], data: unknown, seq: number, eventId: string, node?: string): ProtocolEvent =>
    ({ type: "event", method, params: { namespace: [...namespace], timestamp: now(), ...(node === undefined ? {} : { node }), data }, seq, event_id: eventId });
  return (event, data) => {
    if (event === "studio.replayed") return { events: [], replayed: true };
    let value: unknown;
    try { value = JSON.parse(data); } catch { return { events: [] }; }
    if (!isObject(value) || !text(own(value, "runId"))) return { events: [] };
    const runId = own(value, "runId") as string;
    const fresh = !runs.has(runId);
    const run = runOf(runId);
    const base = run.ordinal * RUN_SPAN;
    const out: ProtocolEvent[] = [];
    if (fresh) out.push(make("lifecycle", [], { event: "started" }, base, `${runId}:started`));
    // Closes the run's open messages (all, or those of one namespace), each event numbered by `alloc`.
    const closeMessages = (alloc: () => { readonly seq: number; readonly id: string }, namespace?: readonly string[], node?: string) => {
      for (const [key, message] of [...run.messages]) {
        if (namespace !== undefined && (message.namespace.join("|") !== namespace.join("|") || message.node !== node)) continue;
        run.messages.delete(key);
        for (const payload of [{ event: "content-block-finish", id: message.id, index: 0, content: { type: "text", text: message.text } }, { event: "message-finish", id: message.id }]) {
          const { seq, id } = alloc();
          out.push(make("messages", message.namespace, payload, seq, id, message.node));
        }
      }
    };
    if (event === "studio.end" || event === "studio.error") {
      const status = event === "studio.error" ? lifecycleOf("failed") : lifecycleOf(own(value, "status"));
      const end = base + (run.last + 1) * EVENT_SPAN;
      // A run that pauses at an Omega step's interrupt (no LangGraph `__interrupt__` update) asks for its answer here, before the
      // lifecycle event, from the waiting steps its last values named.
      const asks = status.event === "interrupted" ? [...run.waiting].filter(([id]) => !run.asked.has(id)) : [];
      const slot = status.event === "interrupted" ? LAST_IN_EVENT - 1 : LAST_IN_EVENT;
      let k = Math.max(0, slot - 2 * run.messages.size - asks.length);
      const allocEnd = () => { const at = k++; return { seq: end + at, id: `${runId}:${run.last}:close:${at}` }; };
      closeMessages(allocEnd);
      for (const [interruptId, interruptValue] of asks) {
        run.asked.add(interruptId);
        const { seq, id } = allocEnd();
        out.push(make("input.requested", [], { interrupt_id: interruptId, payload: interruptValue ?? null, value: interruptValue ?? null }, seq, id));
      }
      run.waiting.clear();
      out.push(make("lifecycle", [], { event: status.event, ...(status.error === undefined ? {} : { error: status.error }) }, end + slot, `${runId}:${run.last}:${event === "studio.error" ? "error" : String(own(value, "status"))}`));
      return { events: out, runId };
    }
    if (!Object.hasOwn(value, "mode") || !Number.isSafeInteger(own(value, "seq"))) return { events: out, runId };
    const studioSeq = own(value, "seq") as number;
    run.last = Math.max(run.last, studioSeq);
    const eventBase = base + (studioSeq + 1) * EVENT_SPAN;
    const next = () => { const k = run.counters.get(studioSeq) ?? 0; run.counters.set(studioSeq, k + 1); if (run.counters.size > 64) run.counters.delete(run.counters.keys().next().value!); return Math.min(k, LAST_IN_EVENT - 2); };
    const alloc = () => { const k = next(); return { seq: eventBase + k, id: `${runId}:${studioSeq}:${k}` }; };
    const emit = (method: string, namespace: readonly string[], payload: unknown, node?: string) => {
      const { seq, id } = alloc();
      out.push(make(method, namespace, payload, seq, id, node));
    };
    const translated = run.translate(event, data, undefined);
    for (const block of translated.split("\n\n")) {
      if (block === "") continue;
      let name = "", body = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) name = line.slice(7);
        else if (line.startsWith("data: ")) body = line.slice(6);
      }
      let payload: unknown;
      try { payload = JSON.parse(body); } catch { continue; }
      const [mode = "", ...segments] = name.split("|");
      const namespace = segments;
      switch (mode) {
        case "values": {
          // An Omega run's values list its steps; a step waiting at an interrupt is remembered until the run pauses.
          const steps = namespace.length === 0 && isObject(payload) ? own(payload, "steps") : undefined;
          if (Array.isArray(steps)) {
            for (const step of steps) {
              const waiting = isObject(step) && own(step, "status") === "waiting" ? own(step, "waiting") : undefined;
              if (!isObject(waiting) || own(waiting, "kind") !== "interrupt") continue;
              run.waiting.set(`${runId}:${String(own(step as Json, "nodeId") ?? "step")}:${String(own(step as Json, "superstep") ?? 0)}`, own(waiting, "value"));
            }
          }
          emit("values", namespace, payload);
          break;
        }
        case "updates": {
          if (!isObject(payload)) break;
          for (const [node, update] of Object.entries(payload)) {
            if (node === "__interrupt__") {
              const items = Array.isArray(update) ? update : [update];
              items.forEach((item, index) => {
                const interruptValue = isObject(item) && Object.hasOwn(item, "value") ? own(item, "value") : item;
                const interruptId = isObject(item) && text(own(item, "id")) ? own(item, "id") as string : `${runId}:${studioSeq}:${index}`;
                run.asked.add(interruptId);
                emit("input.requested", namespace, { interrupt_id: interruptId, payload: interruptValue ?? null, value: interruptValue ?? null });
              });
              continue;
            }
            closeMessages(alloc, namespace, node);
            emit("updates", namespace, { node, values: isObject(update) ? update : { value: update ?? null } }, node);
          }
          break;
        }
        case "messages": {
          if (!Array.isArray(payload) || !isObject(payload[0])) break;
          const chunk = payload[0], metadata = isObject(payload[1]) ? payload[1] : {};
          const node = text(own(metadata, "langgraph_node")) ? own(metadata, "langgraph_node") as string : undefined;
          const id = text(own(chunk, "id")) ? own(chunk, "id") as string : `${runId}:${studioSeq}`;
          const content = own(chunk, "content");
          const piece = typeof content === "string" ? content : Array.isArray(content)
            ? content.map(block => isObject(block) && typeof own(block, "text") === "string" ? own(block, "text") as string : "").join("") : "";
          const kind = typeof own(chunk, "type") === "string" ? own(chunk, "type") as string : "AIMessageChunk";
          const role = /^(human|HumanMessage)/.test(kind) ? "human" : /^(system|SystemMessage)/.test(kind) ? "system" : "ai";
          let open = run.messages.get(id);
          if (open === undefined) {
            // One message at a time per namespace and node, as the protocol says: a new one closes the one before it.
            closeMessages(alloc, namespace, node);
            emit("messages", namespace, { event: "message-start", role, id }, node);
            emit("messages", namespace, { event: "content-block-start", id, index: 0, content: { type: "text", text: "" } }, node);
            open = { id, namespace, ...(node === undefined ? {} : { node }), text: "" };
          }
          if (piece !== "") emit("messages", namespace, { event: "content-block-delta", id, index: 0, delta: { type: "text-delta", text: piece } }, node);
          run.messages.set(id, { ...open, text: open.text + piece });
          if (!kind.endsWith("Chunk") || own(chunk, "chunk_position") === "last") {
            const whole = run.messages.get(id)!;
            run.messages.delete(id);
            emit("messages", namespace, { event: "content-block-finish", id, index: 0, content: { type: "text", text: whole.text } }, node);
            emit("messages", namespace, { event: "message-finish", id }, node);
          }
          break;
        }
        case "custom": emit("custom", namespace, isObject(payload) && text(own(payload, "name")) && Object.hasOwn(payload, "data") ? { name: own(payload, "name"), payload: own(payload, "data") } : { payload: payload ?? null }); break;
        case "tasks": emit("tasks", namespace, payload ?? null); break;
        case "checkpoints": {
          const metadata = isObject(payload) && isObject(own(payload, "metadata")) ? own(payload, "metadata") as Json : {};
          const step = typeof own(metadata, "step") === "number" ? own(metadata, "step") as number : 0;
          const source = ["input", "loop", "update", "fork"].includes(own(metadata, "source") as string) ? own(metadata, "source") : "loop";
          const config = isObject(payload) && isObject(own(payload, "config")) ? own(payload, "config") as Json : {};
          const configurable = isObject(own(config, "configurable")) ? own(config, "configurable") as Json : {};
          const id = text(own(configurable, "checkpoint_id")) ? own(configurable, "checkpoint_id") as string : `${runId}:${String(step)}`;
          emit("checkpoints", namespace, { id, step, source });
          break;
        }
        default: break;
      }
    }
    return { events: out, runId };
  };
}

/** The root terminal events a client can wait on: a run that ends `completed` or `failed` (an interrupt is resumed later). */
export const isRootTerminal = (event: ProtocolEvent): boolean => event.method === "lifecycle" && event.params.namespace.length === 0
  && isObject(event.params.data) && (own(event.params.data, "event") === "completed" || own(event.params.data, "event") === "failed");
const isRootLifecycle = (event: ProtocolEvent, name: string): boolean => event.method === "lifecycle" && event.params.namespace.length === 0
  && isObject(event.params.data) && own(event.params.data, "event") === name;

/**
 * The run a command started or resumed on a thread, per server process, so a stream opened right after the command (the SDKs open
 * their streams once `run.start` answers) still receives a run that already ended. Bounded: the oldest entries go first.
 */
const COMMAND_RUNS_KEPT = 10_000;
/** How long after a run's end first reached a stream another stream with no cursor still replays it (the SDKs rotate streams). */
const DELIVERED_GRACE_MS = 10_000;
const commandRuns = new Map<string, { readonly runId: string; deliveredAt?: number }>();

/** Records the run a command started or resumed on a thread. */
export function noteCommandRun(threadId: string, runId: string): void {
  commandRuns.delete(threadId);
  commandRuns.set(threadId, { runId });
  while (commandRuns.size > COMMAND_RUNS_KEPT) commandRuns.delete(commandRuns.keys().next().value!);
}

/** Whether a finished run is still the current run a stream with no cursor replays: the run a command named, not long after it first ended on a stream. */
function deliverable(threadId: string, runId: string, now: number): boolean {
  const entry = commandRuns.get(threadId);
  return entry !== undefined && entry.runId === runId && (entry.deliveredAt === undefined || now - entry.deliveredAt < DELIVERED_GRACE_MS);
}
function delivered(threadId: string, runId: string, now: number): void {
  const entry = commandRuns.get(threadId);
  if (entry !== undefined && entry.runId === runId && entry.deliveredAt === undefined) entry.deliveredAt = now;
}

/** How long the replay waits, after Studio's stored part, for the latest run's next frame to show whether it still runs. */
const SETTLE_MS = 300;

/**
 * The per-connection replay decision over translated frames. With `since`, every event after it is sent, stored or live. With no
 * cursor, Studio's stored part (everything before `studio.replayed`) is held, and only the thread's latest run is sent from it:
 * when it has not ended, or it is the run a command just started (see {@link deliverable}); an earlier finished run is never
 * re-sent, so a stream opened before the next `run.start` does not end on the previous run. Studio may send a finished run's end
 * just after `studio.replayed`, so the latest run stays held until its next frame or {@link SETTLE_MS}: an end decides as above, any
 * other frame (or the wait) shows a run that still runs, and its events are sent. Live events of other runs always pass.
 */
export function createThreadStreamReplay(threadId: string, filter: ThreadStreamFilter, write: (event: ProtocolEvent) => void, now: () => number = Date.now): ((frame: ThreadStreamFrame) => void) & { close(): void } {
  let phase: "replay" | "settle" | "live" = filter.since === undefined ? "replay" : "live";
  let held: ProtocolEvent[] = [], heldRun: string | undefined, heldEnded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (event: ProtocolEvent, runId: string | undefined) => {
    if (filter.since !== undefined && event.seq <= filter.since) return;
    if (runId !== undefined && isRootTerminal(event)) delivered(threadId, runId, now());
    if (matchesThreadStreamFilter(event, filter)) write(event);
  };
  const settle = (sendHeld: boolean) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    phase = "live";
    if (sendHeld) for (const event of held) send(event, heldRun);
    held = [];
  };
  const hold = (frame: ThreadStreamFrame) => {
    for (const event of frame.events) {
      if (isRootLifecycle(event, "started") && frame.runId !== heldRun) { held = []; heldRun = frame.runId; heldEnded = false; }
      if (frame.runId !== heldRun) continue;
      held.push(event);
      if (isRootTerminal(event)) heldEnded = true;
      else if (isRootLifecycle(event, "interrupted")) heldEnded = false;
    }
  };
  const replay = (frame: ThreadStreamFrame) => {
    if (phase === "live") { for (const event of frame.events) send(event, frame.runId); return; }
    if (frame.replayed === true) {
      if (phase !== "replay") return;
      if (heldRun === undefined || heldEnded) { settle(heldRun !== undefined && deliverable(threadId, heldRun, now())); return; }
      phase = "settle";
      timer = setTimeout(() => settle(true), SETTLE_MS);
      timer.unref?.();
      return;
    }
    if (phase === "replay") { hold(frame); return; }
    // Settling: the latest run's next frame decides; another run's frame is live.
    if (frame.runId !== heldRun) { for (const event of frame.events) send(event, frame.runId); return; }
    const ends = frame.events.some(isRootTerminal);
    hold(frame);
    settle(!ends || deliverable(threadId, heldRun!, now()));
  };
  return Object.assign(replay, { close: () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; } });
}
