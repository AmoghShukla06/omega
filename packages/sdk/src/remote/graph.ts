import type { JsonObject, JsonValue } from "@omega/core";
import { RemoteAgentError } from "./errors.js";
import { Client, historyMetadata, idSegment, withoutBridgeBookkeeping } from "./client.js";
import { interruptItem, recursionLimit, recursionMessage } from "./runs-langgraph.js";
import type {
  RemoteClientLike, RemoteAssistantRef, RemoteAssistantSubgraphs, RemoteAssistantSubgraphsOptions, RemoteCheckpointState,
  RemoteFetch, RemoteGraphDocument, RemotePage, RemoteRunOptions, RemoteRunCommand, RemoteRunRequest, RemoteStreamMode, RemoteStreamPart
} from "./types.js";

/** The resume switches `updateState` takes as its fourth argument; each is sent only when it is `true`. */
export interface RemoteGraphUpdateStateOptions {
  /** Writes with the workflow graph as it is when it changed since the checkpoint. */
  readonly allowGraphChange?: boolean;
  /** Writes from a checkpoint that records no graph fingerprint. */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

/** Per-call config for a remote graph: thread selection, an abort signal and run metadata. `configurable.checkpoint_id` is refused except by `updateState`. */
export interface RemoteGraphConfig {
  readonly configurable?: { readonly thread_id?: string; readonly checkpoint_id?: string | null; readonly run_id?: string };
  readonly signal?: AbortSignal;
  readonly metadata?: JsonObject;
  /** Model override forwarded to each run; per-call config overrides defaults. */
  readonly model?: string;
  /**
   * LangGraph's `recursionLimit`, a positive integer, forwarded as the run's `metadata.recursionLimit` (the server applies it
   * to a LangGraph entry). `tags` and `context` are not accepted: they are refused by name before any request.
   */
  readonly recursionLimit?: number;
}
/** Options for `remoteGraph`: a fixed entry or an assistant preset, and default config merged into every call. */
export interface RemoteGraphOptions {
  readonly entry?: string;
  readonly assistant?: RemoteAssistantRef | string;
  readonly config?: RemoteGraphConfig;
  /**
   * LangGraph's `graphId`: an assistant of that id when the server has one, else the entry (graph) of that name, looked up
   * once on the first call. Name the graph once: `graphId`, or `entry`/`assistant`.
   */
  readonly graphId?: string;
  /** The graph's name, as LangGraph's RemoteGraph `name` (default: the graphId, else `RemoteGraph`). */
  readonly name?: string;
}
/**
 * `remoteGraph(options)`: LangGraph's `new RemoteGraph({ graphId, url, apiKey, headers, client, config, name })`. Without a
 * `client`, one is built as `new Client({ apiUrl: url, apiKey, defaultHeaders: headers })` is: `url` defaults to
 * `http://localhost:8080` and `apiKey` to `OMEGA_API_KEY`. `distributedTracing` is refused: the server sends no LangSmith traces.
 */
export interface RemoteGraphConnectOptions extends RemoteGraphOptions {
  readonly url?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly client?: RemoteClientLike<JsonObject>;
  /** The fetch the built client sends with (default: the global `fetch`); not used with `client`. */
  readonly fetch?: RemoteFetch;
  readonly distributedTracing?: never;
}
/**
 * LangGraph's Command as `invoke` and `stream` take it: `{ resume }`, or LangGraph's `Command` instance, whose fields are
 * typed `unknown` as LangGraph's default `Command` has them. `resume`, `update` and `goto` (a node, a Send, or a list of
 * them) resume the thread's waiting run, as `runs.wait` and `runs.stream` take them; `graph` is refused before any request.
 */
export interface RemoteGraphCommand {
  readonly resume?: unknown;
  readonly update?: unknown;
  readonly goto?: unknown;
  readonly graph?: unknown;
}
/**
 * What `invoke` returns when the run is waiting, with the run id under `runId` (the Python client names it `run_id`).
 * `__interrupt__` is the run's pending interrupts, each `{ value, id }` as LangGraph's: `value` is the interrupt's payload (the
 * interrupts record's `input`) and `id` its /studio/v1/interrupts id; the Omega record's other fields are not carried. A run
 * the list holds no interrupt for gives its approvals, else its pause as a one-item list in the same shape, else an empty list.
 */
export interface RemoteGraphInterrupt {
  readonly __interrupt__: readonly JsonObject[];
  readonly runId: string;
}
/** A node that waits: LangGraph's PregelTask shape, holding the node's pending interrupts. */
export interface RemoteGraphTask {
  readonly id: string;
  readonly name: string;
  readonly path: readonly never[];
  readonly error: null;
  readonly interrupts: readonly JsonObject[];
  readonly state: null;
}
/**
 * A thread's latest state in graph shape. `metadata` holds `run_id` and `status`; `tasks` has one task per node that waits
 * (its pending interrupts, each with `id` and `value`), and is empty otherwise; `createdAt` is null.
 * @typeParam S - The graph's state type, which `values` holds (default `JsonObject`).
 */
export interface RemoteGraphState<S extends JsonObject = JsonObject> {
  readonly values: S | null;
  readonly next: readonly string[];
  readonly config: RemoteGraphConfig;
  readonly metadata: JsonObject;
  readonly tasks: readonly RemoteGraphTask[];
  /** The checkpoint's creation time, from the `langgraph` view of the server's state answer when it sends one; null otherwise. */
  readonly createdAt: string | null;
  /** The parent checkpoint as a config, from the `langgraph` view of the server's state answer when it sends one; null otherwise. */
  readonly parentConfig?: RemoteGraphConfig | null;
}
/**
 * Options of `RemoteGraph.stream`. `frameView: "langgraph"` yields LangGraph's parts (`metadata` first, `end` last, each mode
 * frame as `{ event, data }` with the payload itself as `data`); the default `"omega"` keeps the server's frames. `subgraphs: false`
 * leaves nested graphs' frames out; unlike LangGraph's (default false), nested frames are included when it is not given.
 */
export interface RemoteGraphStreamOptions {
  readonly streamMode?: RemoteStreamMode | readonly RemoteStreamMode[];
  readonly frameView?: "omega" | "langgraph";
  readonly subgraphs?: boolean;
}

/**
 * Options of `getStateHistory`, as @langchain/langgraph's RemoteGraph takes them. `limit` defaults to 10. `before` is a
 * cursor (a checkpoint id) or a config naming one, `{ configurable: { checkpoint_id } }`: the page starts after that
 * checkpoint. `filter` is a JSON object every item's metadata must match (sent as the metadata filter).
 */
export interface RemoteGraphHistoryOptions {
  readonly limit?: number;
  readonly before?: string | { readonly configurable?: { readonly checkpoint_id?: string | null } };
  readonly filter?: JsonObject;
}

/** A history item as remoteGraph answers it: no `native` view, and the checkpoint state without Omega's bridge bookkeeping (the SDK checkpoint's id). */
function withoutNativeIds(item: RemoteCheckpointState): RemoteCheckpointState {
  const { native: _native, ...rest } = item as RemoteCheckpointState & { native?: unknown };
  const checkpoint = rest.checkpoint as { state?: unknown };
  if (typeof checkpoint !== "object" || checkpoint === null || !Object.hasOwn(checkpoint, "state")) return rest;
  return { ...rest, checkpoint: { ...rest.checkpoint, state: withoutBridgeBookkeeping(checkpoint.state) as never } };
}

/** A state view's metadata without `parents`, LangGraph's own checkpoint ids of the parents. */
function withoutParents(metadata: unknown): unknown {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata) || !Object.hasOwn(metadata, "parents")) return metadata;
  const { parents: _parents, ...rest } = metadata as Record<string, unknown>;
  return rest;
}

/** What `getStateHistory` returns: awaitable for the page of raw checkpoints (as before), and async iterable over them. */
export type RemoteGraphHistory = Promise<readonly RemoteCheckpointState[]> & AsyncIterable<RemoteCheckpointState>;
/**
 * A graph-shaped view of a deployment's runs and thread state, returned by `remoteGraph`.
 * @typeParam S - The graph's state type, which `getState` and `values` frames hold (default `JsonObject`).
 */
export interface RemoteGraph<S extends JsonObject = JsonObject> {
  /** The graph's name: `options.name`, else the `graphId`, else `RemoteGraph`. */
  readonly name: string;
  /**
   * Runs the input and resolves to the run's output, or its interrupt when it waits. A LangGraph Command (`{ resume }`, or
   * LangGraph's `Command` instance) resumes the thread named by `configurable.thread_id` instead: it answers that thread's
   * waiting interrupt through `client.runs.wait`, and the resumed run is waited for. An object input with an own `resume` is
   * read as a Command. Refused before any request: no thread id, `update`, `goto` and `graph` (with the client's messages),
   * and a Command beside other input keys. The waiting run keeps its own entry, assistant, model and metadata.
   */
  invoke(input: JsonValue | RemoteGraphCommand, config?: RemoteGraphConfig): Promise<JsonValue | RemoteGraphInterrupt>;
  /**
   * Sequential invokes in input order. Config arrays must match inputs before any request; nothing is retried. A Command
   * input is refused before any request: a Command answers one thread's waiting interrupt and is not deduplicated across
   * retries, so it is sent with invoke or stream.
   */
  batch(inputs: JsonValue[], config?: RemoteGraphConfig | RemoteGraphConfig[],
    options?: { readonly returnExceptions?: false }): Promise<(JsonValue | RemoteGraphInterrupt)[]>;
  /** With returnExceptions, each RemoteAgentError occupies its input's slot instead of stopping the batch. */
  batch(inputs: JsonValue[], config?: RemoteGraphConfig | RemoteGraphConfig[],
    options?: { readonly returnExceptions?: boolean }): Promise<(JsonValue | RemoteGraphInterrupt | RemoteAgentError)[]>;
  /** Streams the run; a Command input resumes the thread as `invoke` does, and the resumed run is streamed. */
  stream(input: JsonValue | RemoteGraphCommand, config?: RemoteGraphConfig, options?: RemoteGraphStreamOptions): AsyncIterable<RemoteStreamPart<S>>;
  getState(config?: RemoteGraphConfig): Promise<RemoteGraphState<S>>;
  /**
   * One page of raw checkpoints, newest first; use client.threads.history for its continuation cursor. The result is awaitable
   * (an array) and async iterable (`for await (const checkpoint of graph.getStateHistory(config))`), as LangGraph's is.
   */
  getStateHistory(config?: RemoteGraphConfig, options?: RemoteGraphHistoryOptions): RemoteGraphHistory;
  /** Writes `values` as `asNode`'s output at the thread's newest (or `checkpoint_id`) checkpoint, as a new paused run; resolves to its config. */
  updateState(config: RemoteGraphConfig, values: JsonObject, asNode?: string, options?: RemoteGraphUpdateStateOptions): Promise<RemoteGraphConfig>;
  /**
   * The entry's graph document (`studio-graph/1`: nodes, edges, issues) exactly as the server returns it; unlike
   * LangGraph's getGraph, it is not mapped to a Graph object. `xray` opens nested graphs that many levels deep (`true`
   * is 1). The entry is the graph's own, else its assistant's, looked up once per graph object (a failed lookup is
   * not kept). Only `options.signal` stops the requests. Refusals throw RemoteAgentError; nothing is retried.
   */
  getGraph(config?: RemoteGraphConfig, options?: { readonly xray?: boolean | number; readonly signal?: AbortSignal }): Promise<RemoteGraphDocument>;
  /** LangGraph's `getGraphAsync`: the same as `getGraph` (the document is not a drawable Graph object). */
  getGraphAsync(config?: RemoteGraphConfig, options?: { readonly xray?: boolean | number; readonly signal?: AbortSignal }): Promise<RemoteGraphDocument>;
  /**
   * LangGraph's `getSubgraphs`, for an assistant: `client.assistants.getSubgraphs` of the graph's assistant. A graph built
   * from an entry alone has no assistant and is refused by name.
   */
  getSubgraphs(options?: RemoteAssistantSubgraphsOptions): Promise<RemoteAssistantSubgraphs>;
  withConfig(config: RemoteGraphConfig): RemoteGraph<S>;
}

function merge(base: RemoteGraphConfig, extra: RemoteGraphConfig = {}): RemoteGraphConfig {
  return {
    ...base, ...extra, configurable: { ...base.configurable, ...extra.configurable },
    ...(base.metadata === undefined && extra.metadata === undefined ? {} : { metadata: { ...base.metadata, ...extra.metadata } })
  };
}
/**
 * Config keys the server has no field for are refused by name and not dropped. `recursionLimit` becomes `metadata.recursionLimit`.
 * Reads own keys only, once each.
 */
function checked(config: RemoteGraphConfig): RemoteGraphConfig {
  for (const key of ["tags", "context"]) {
    if (Object.hasOwn(config, key) && (config as Record<string, unknown>)[key] !== undefined) {
      throw invalid(`config.${key} is not supported: the server has no field for it, so it is refused instead of dropped.`);
    }
  }
  if (!Object.hasOwn(config, "recursionLimit") || config.recursionLimit === undefined) return config;
  const limit = config.recursionLimit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) throw invalid("config.recursionLimit must be a positive integer.");
  const { recursionLimit: _moved, ...rest } = config;
  return { ...rest, metadata: { ...config.metadata, recursionLimit: limit } };
}
function threadOf(config: RemoteGraphConfig): string {
  const thread = config.configurable?.thread_id;
  if (typeof thread !== "string" || thread.trim() === "") {
    throw new RemoteAgentError(null, "invalid_request", "State and history require configurable.thread_id.");
  }
  return thread;
}

const invalid = (message: string): RemoteAgentError => new RemoteAgentError(null, "invalid_request", message);
const isLangGraphCommand = (input: object): boolean =>
  Object.hasOwn(input, "lg_name") && (input as { readonly lg_name?: unknown }).lg_name === "Command";
/** Whether an input is a Command: LangGraph's Command instance, or a non-array object with an own `resume`. Reads no field. */
function isCommand(input: unknown): boolean {
  return typeof input === "object" && input !== null && !Array.isArray(input) && (isLangGraphCommand(input) || Object.hasOwn(input, "resume"));
}
/**
 * A Command input's fields, each read once. LangGraph's Command instance gives its own resume, update, goto and graph, an
 * undefined field or an empty goto counting as absent (its other fields are not Command options). Any other object gives
 * every own key: resume, update, goto and graph are the Command's, and the rest are other input.
 */
function commandFields(input: object): { readonly fields: Record<string, unknown>; readonly others: readonly string[] } {
  const source = input as Record<PropertyKey, unknown>;
  const fields: Record<string, unknown> = {};
  if (isLangGraphCommand(input)) {
    for (const key of ["resume", "update", "goto", "graph"]) {
      const value = Object.hasOwn(input, key) ? source[key] : undefined;
      if (value !== undefined && !(key === "goto" && Array.isArray(value) && value.length === 0)) fields[key] = value;
    }
    return { fields, others: [] };
  }
  const others: string[] = [];
  for (const key of Reflect.ownKeys(input)) {
    if (key === "resume" || key === "update" || key === "goto" || key === "graph") fields[key] = source[key];
    else others.push(String(key));
  }
  return { fields, others };
}
/** Batch inputs are new runs; a Command among them is refused before any request. */
function refuseBatchCommands(inputs: readonly unknown[]): void {
  const index = inputs.findIndex(isCommand);
  if (index !== -1) {
    throw invalid(`batch input ${index} is a Command: batch starts a new run for each input, and a Command answers one thread's ` +
      "waiting interrupt and is not deduplicated across retries. Resume the thread with invoke or stream.");
  }
}

/**
 * A graph-shaped facade over connect(); no new transport, and state is written only as a new run on the thread.
 * @typeParam S - The graph's state type, taken from the client: `remoteGraph(connect<State>(url, { token }))`.
 */
export function remoteGraph<S extends JsonObject = JsonObject>(client: RemoteClientLike<S>, options?: RemoteGraphOptions): RemoteGraph<S>;
/** LangGraph's `new RemoteGraph({ graphId, url, apiKey, headers, client, config, name })`; see {@link RemoteGraphConnectOptions}. */
export function remoteGraph<S extends JsonObject = JsonObject>(options: RemoteGraphConnectOptions): RemoteGraph<S>;
export function remoteGraph<S extends JsonObject = JsonObject>(first: RemoteClientLike<S> | RemoteGraphConnectOptions, second: RemoteGraphOptions = {}): RemoteGraph<S> {
  if (!isClient<S>(first)) {
    const given = first as RemoteGraphConnectOptions;
    if ((given as { distributedTracing?: unknown }).distributedTracing) throw invalid("distributedTracing is not supported: the server sends no LangSmith traces.");
    // Own properties only: an inherited url or apiKey is not read.
    const read = (key: "client" | "url" | "apiKey" | "headers" | "fetch") => (Object.hasOwn(given, key) ? given[key] : undefined);
    const own = read("client") as RemoteClientLike<S> | undefined, url = read("url") as string | undefined, apiKey = read("apiKey") as string | undefined;
    const headers = read("headers") as Record<string, string> | undefined, fetch = read("fetch") as typeof globalThis.fetch | undefined;
    const graphOptions: Record<string, unknown> = { ...given };
    for (const key of ["client", "url", "apiKey", "headers", "fetch"]) delete graphOptions[key];
    if (own !== undefined && (url !== undefined || apiKey !== undefined || headers !== undefined || fetch !== undefined)) {
      throw invalid("url, apiKey, headers and fetch build a client: pass them or a client, not both.");
    }
    const built = own ?? new Client({
      ...(url === undefined ? {} : { apiUrl: url }), ...(apiKey === undefined ? {} : { apiKey }),
      ...(headers === undefined ? {} : { defaultHeaders: headers }), ...(fetch === undefined ? {} : { callerOptions: { fetch } })
    });
    return remoteGraph(built as unknown as RemoteClientLike<S>, graphOptions as RemoteGraphOptions);
  }
  const client = first;
  const options = second;
  if (options.graphId !== undefined && (options.entry !== undefined || options.assistant !== undefined || options.graphId === "")) {
    throw invalid("Name the graph once: a non-empty graphId, or entry/assistant.");
  }
  const defaults = checked(merge(options.config ?? {}));
  let preset = typeof options.assistant === "string" ? { id: options.assistant } : options.assistant;
  let graphEntry = options.entry;
  // A graphId names an assistant or an entry: ask the server once (an assistant of that id, else the entry of that name).
  let resolving: Promise<void> | undefined;
  const resolveGraphId = (signal?: AbortSignal): Promise<void> => {
    const id = options.graphId;
    if (id === undefined) return Promise.resolve();
    resolving ??= (async () => {
      try {
        const found = await client.request<{ entryId?: unknown }>("GET", `/studio/v1/presets/${idSegment(id, "graphId")}`, signal === undefined ? {} : { signal });
        preset = { id };
        graphEntry = typeof found?.entryId === "string" ? found.entryId : undefined;
      } catch (error) {
        if (!(error instanceof RemoteAgentError) || error.status !== 404) throw error;
        graphEntry = id;
      }
    })().catch((error: unknown) => { resolving = undefined; throw error; });
    return resolving;
  };
  const name = options.name ?? options.graphId ?? "RemoteGraph";
  const configured = (config?: RemoteGraphConfig): RemoteGraphConfig => {
    const merged = checked(merge(defaults, config === undefined ? config : checked(config)));
    if (merged.configurable?.checkpoint_id != null) {
      throw new RemoteAgentError(null, "invalid_request", "checkpoint_id selection is not supported; use history's before cursor.");
    }
    return merged;
  };
  const request = async (input: JsonValue, config: RemoteGraphConfig): Promise<RemoteRunRequest> => {
    await resolveGraphId(config.signal);
    // The lookup honors the caller's signal; assistants.get has no signal parameter.
    const entry = options.graphId !== undefined ? graphEntry : options.entry ?? (preset === undefined ? undefined : (await client.request<{ entryId: string }>(
      "GET", `/studio/v1/presets/${idSegment(preset.id, "assistant id")}`, config.signal === undefined ? {} : { signal: config.signal })).entryId);
    return {
      input, ...(entry === undefined ? {} : { entry }), ...(preset === undefined ? {} : { preset }),
      ...(config.model === undefined ? {} : { model: config.model }),
      ...(config.metadata === undefined ? {} : { metadata: config.metadata })
    };
  };
  const runOptions = (config: RemoteGraphConfig): RemoteRunOptions => ({
    ...(config.configurable?.thread_id === undefined ? {} : { threadId: config.configurable.thread_id }),
    ...(config.signal === undefined ? {} : { signal: config.signal })
  });
  // A Command resumes the config's thread through the client, which refuses graph (Command.PARENT) before any request.
  const resumeOf = (input: object, config: RemoteGraphConfig): { readonly command: RemoteRunCommand; readonly options: RemoteRunOptions } => {
    const { fields, others } = commandFields(input);
    const keys = Object.keys(fields);
    if (others.length > 0) {
      throw invalid(`Send input or a Command, not both: an input with resume is read as a Command, and this one also has ${others.join(", ")}. ` +
        "To start a run with this input, call client.runs.wait or client.runs.stream.");
    }
    const thread = config.configurable?.thread_id;
    if ((typeof thread !== "string" || thread.trim() === "") && keys.length > 0 && !keys.includes("graph")) {
      throw invalid("A Command resumes the thread named by configurable.thread_id: supply one.");
    }
    return { command: fields as RemoteRunCommand, options: runOptions(config) };
  };
  const invoke = async (input: JsonValue | RemoteGraphCommand, config?: RemoteGraphConfig): Promise<JsonValue | RemoteGraphInterrupt> => {
    const effective = configured(config);
    let run;
    if (isCommand(input)) {
      const { command, options: resumeOptions } = resumeOf(input as object, effective);
      run = await client.runs.wait({ command }, resumeOptions);
    } else {
      run = await client.runs.wait(await request(input as JsonValue, effective), runOptions(effective));
    }
    if (run.status === "succeeded") return run.output;
    if (run.status === "waiting") return { __interrupt__: await interruptOf(run, client, effective.signal), runId: run.id };
    const recursion = run.status === "failed" ? recursionLimit(run) : undefined;
    if (recursion !== undefined) throw new RemoteAgentError(null, "recursion_limit", recursionMessage(recursion.limit), { runId: run.id, status: run.status });
    throw new RemoteAgentError(null, "run_not_succeeded", "The remote graph run did not succeed.", { runId: run.id, status: run.status });
  };
  function batch(inputs: JsonValue[], config?: RemoteGraphConfig | RemoteGraphConfig[],
    batchOptions?: { readonly returnExceptions?: false }): Promise<(JsonValue | RemoteGraphInterrupt)[]>;
  function batch(inputs: JsonValue[], config?: RemoteGraphConfig | RemoteGraphConfig[],
    batchOptions?: { readonly returnExceptions?: boolean }): Promise<(JsonValue | RemoteGraphInterrupt | RemoteAgentError)[]>;
  async function batch(inputs: JsonValue[], config?: RemoteGraphConfig | RemoteGraphConfig[],
    batchOptions: { readonly returnExceptions?: boolean } = {}): Promise<(JsonValue | RemoteGraphInterrupt | RemoteAgentError)[]> {
    if (Array.isArray(config) && config.length !== inputs.length) {
      throw new RemoteAgentError(null, "invalid_request", "Supply one config per input or a single config for the whole batch.");
    }
    refuseBatchCommands(inputs);
    const results: (JsonValue | RemoteGraphInterrupt | RemoteAgentError)[] = [];
    for (const [index, input] of inputs.entries()) {
      try {
        results.push(await invoke(input, Array.isArray(config) ? config[index] : config));
      } catch (error) {
        if (!batchOptions.returnExceptions || !(error instanceof RemoteAgentError)) throw error;
        results.push(error);
      }
    }
    return results;
  }
  const getGraph: RemoteGraph<S>["getGraph"] = async (_config, graphOptions = {}) => {
    const xray = graphOptions.xray === undefined || typeof graphOptions.xray === "boolean" ? Number(graphOptions.xray === true) : graphOptions.xray;
    if (typeof xray !== "number" || !Number.isInteger(xray) || xray < 0) {
      throw new RemoteAgentError(null, "invalid_request", "Supply xray as a boolean or an integer of 0 or more.");
    }
    const signal = graphOptions.signal === undefined ? {} : { signal: graphOptions.signal };
    await resolveGraphId(graphOptions.signal);
    if (graphEntry === undefined) {
      if (preset === undefined) throw new RemoteAgentError(null, "invalid_request", "Name an entry or an assistant to read its graph.");
      const found = await client.request<unknown>("GET", `/studio/v1/presets/${idSegment(preset.id, "assistant id")}`, signal);
      const entryId = typeof found === "object" && found !== null && Object.hasOwn(found, "entryId")
        ? (found as { readonly entryId: unknown }).entryId : undefined;
      if (typeof entryId !== "string" || entryId === "") {
        throw new RemoteAgentError(null, "invalid_response", "The assistant's answer has no entryId to read a graph from.");
      }
      graphEntry = entryId;
    }
    return client.graph(graphEntry, { xray, ...signal });
  };
  return {
    name,
    invoke,
    batch,
    getGraph,
    getGraphAsync: getGraph,
    async getSubgraphs(subgraphOptions) {
      await resolveGraphId(subgraphOptions?.signal);
      if (preset === undefined) {
        throw invalid("getSubgraphs reads an assistant's subgraphs: this graph has none. Build it with an assistant or a graphId that names one.");
      }
      return client.assistants.getSubgraphs(preset.id, subgraphOptions);
    },
    async *stream(input, config, streamOptions = {}) {
      const effective = configured(config);
      const streamMode = streamOptions.streamMode ?? "values";
      const frameView = Object.hasOwn(streamOptions, "frameView") ? streamOptions.frameView : undefined;
      const subgraphs = Object.hasOwn(streamOptions, "subgraphs") ? streamOptions.subgraphs : undefined;
      if (frameView !== undefined && frameView !== "omega" && frameView !== "langgraph") throw invalid('frameView is "omega" or "langgraph".');
      if (subgraphs !== undefined && typeof subgraphs !== "boolean") throw invalid("subgraphs must be true or false.");
      const extra = { streamMode, ...(frameView === undefined ? {} : { frameView }), ...(subgraphs === undefined ? {} : { subgraphs }) };
      let stream;
      if (isCommand(input)) {
        const { command, options: resumeOptions } = resumeOf(input as object, effective);
        stream = await client.runs.stream({ command }, { ...resumeOptions, ...extra });
      } else {
        stream = await client.runs.stream(await request(input as JsonValue, effective), { ...runOptions(effective), ...extra });
      }
      try { yield* stream; } finally { stream.close(); }
    },
    async getState(config) {
      const threadId = threadOf(configured(config));
      const answer = await client.threads.state(threadId);
      const { state, runId } = answer;
      const tasks = state?.status === "waiting" && typeof runId === "string"
        ? tasksOf(await pendingRecords(client, runId, configured(config).signal)) : [];
      // The `langgraph` key of the answer is the state-view line's: ThreadState-shaped, read for the fields below only when well formed.
      const view = Object.hasOwn(answer, "langgraph") ? (answer as { langgraph?: unknown }).langgraph : undefined;
      const field = (key: string): unknown => (typeof view === "object" && view !== null && Object.hasOwn(view, key) ? (view as Record<string, unknown>)[key] : undefined);
      const parent = field("parent_checkpoint");
      const parentId = typeof parent === "object" && parent !== null && Object.hasOwn(parent, "checkpoint_id") ? (parent as { checkpoint_id?: unknown }).checkpoint_id : undefined;
      // The view's metadata without `parents`: those are LangGraph's own checkpoint ids.
      const viewMetadata = withoutParents(field("metadata"));
      const created = field("created_at");
      return {
        values: state?.values == null ? null : withoutBridgeBookkeeping(state.values) as typeof state.values, next: state?.next ?? [],
        config: { configurable: {
          thread_id: threadId, ...(state?.checkpointId == null ? {} : { checkpoint_id: state.checkpointId })
        } },
        metadata: {
          ...(typeof viewMetadata === "object" && viewMetadata !== null && !Array.isArray(viewMetadata) ? viewMetadata as JsonObject : {}),
          run_id: runId ?? null, status: state?.status ?? null
        },
        tasks, createdAt: typeof created === "string" ? created : null,
        parentConfig: typeof parentId === "string" && parentId !== "" ? { configurable: { thread_id: threadId, checkpoint_id: parentId } } : null
      };
    },
    getStateHistory(config, page) {
      const page$ = (async (): Promise<readonly RemoteCheckpointState[]> => {
        const effective = configured(config);
        const read = (key: "limit" | "before" | "filter"): unknown => (page !== undefined && Object.hasOwn(page, key) ? page[key] : undefined);
        const limit = read("limit"), before = read("before"), filter = read("filter");
        let cursor: string | undefined;
        if (typeof before === "string") cursor = before;
        else if (before !== undefined) {
          const configurable = typeof before === "object" && before !== null && Object.hasOwn(before, "configurable")
            ? (before as { configurable?: unknown }).configurable : undefined;
          const id = typeof configurable === "object" && configurable !== null && Object.hasOwn(configurable, "checkpoint_id")
            ? (configurable as { checkpoint_id?: unknown }).checkpoint_id : undefined;
          if (typeof id !== "string" || id === "") throw invalid("before is a cursor string or a config with configurable.checkpoint_id.");
          cursor = id;
        }
        if (filter !== undefined && (typeof filter !== "object" || filter === null || Array.isArray(filter))) throw invalid("filter is a JSON object.");
        const threadId = threadOf(effective);
        // The raw history page (`items`), read by path: the LangGraph-compatible client answers its own threads.getHistory as a list of ThreadState items.
        const params = new URLSearchParams({ limit: String(limit ?? 10) });
        if (cursor !== undefined) params.set("before", cursor);
        const metadata = historyMetadata(filter);
        if (metadata !== undefined) params.set("metadata", metadata);
        const answer = await client.request<{ readonly items?: readonly RemoteCheckpointState[] }>("GET", `/studio/v1/threads/${idSegment(threadId, "thread_id")}/history?${params.toString()}`,
          effective.signal === undefined ? undefined : { signal: effective.signal });
        // Omega's checkpoint ids only: an item's `native` view carries LangGraph's own, and the checkpoint state's bridge bookkeeping holds the SDK checkpoint's.
        return (answer.items ?? []).map(withoutNativeIds);
      })();
      Object.defineProperty(page$, Symbol.asyncIterator, { value: async function* () { yield* await page$; } });
      return page$ as RemoteGraphHistory;
    },
    async updateState(config, values, asNode, options) {
      const effective = checked(merge(defaults, config === undefined ? config : checked(config)));
      const threadId = threadOf(effective);
      const keys = typeof values === "object" && values !== null && !Array.isArray(values) ? Object.keys(values).length : 0;
      if (keys === 0 || keys > 100) throw new RemoteAgentError(null, "invalid_request", "updateState takes values as an object of 1 to 100 keys.");
      const checkpointId = effective.configurable?.checkpoint_id;
      const { run, state } = await client.threads.updateState(threadId, values, {
        ...(asNode === undefined ? {} : { asNode }), ...(checkpointId == null ? {} : { checkpointId }),
        ...(options?.allowGraphChange === true ? { allowGraphChange: true } : {}),
        ...(options?.allowUnfingerprintedCheckpoint === true ? { allowUnfingerprintedCheckpoint: true } : {}),
        ...(effective.signal === undefined ? {} : { signal: effective.signal })
      });
      return { configurable: {
        thread_id: threadId, checkpoint_id: state?.checkpointId ?? null, run_id: run.id
      } };
    },
    withConfig(config) { return remoteGraph(client, { ...options, config: merge(defaults, checked(config)) }); }
  };
}

const isClient = <S extends JsonObject>(value: unknown): value is RemoteClientLike<S> =>
  typeof value === "object" && value !== null && typeof (value as { request?: unknown }).request === "function" &&
  typeof (value as { runs?: unknown }).runs === "object";

/** The run's pending interrupt records, from GET /studio/v1/interrupts: a wait step's interrupt is there, not on the run record. */
async function pendingRecords(client: RemoteClientLike<JsonObject> | RemoteClientLike<never>, runId: string, signal?: AbortSignal): Promise<JsonObject[]> {
  const listing = await (client as RemoteClientLike<JsonObject>).interrupts.list({ status: "pending", runId, ...(signal === undefined ? {} : { signal }) } as never);
  const records: unknown = Object.hasOwn(listing, "interrupts") ? listing.interrupts : undefined;
  return Array.isArray(records) ? (records as JsonObject[]).filter((record) => typeof record === "object" && record !== null) : [];
}

/** One task per node that waits, holding that node's interrupts as `{ value, id }` (LangGraph's PregelTask shape). */
function tasksOf(records: readonly JsonObject[]): RemoteGraphTask[] {
  const byNode = new Map<string, JsonObject[]>();
  for (const record of records) {
    const node = typeof record.nodeId === "string" ? record.nodeId : "";
    byNode.set(node, [...(byNode.get(node) ?? []), interruptItem(record)]);
  }
  return [...byNode].map(([node, items]) => ({ id: String(items[0]?.id ?? ""), name: node, path: [], error: null, interrupts: items, state: null }));
}

/** A run's own approval or pause object as `{ value, id }`, for a server whose interrupts list holds no row for it. */
function ownItem(own: JsonObject): JsonObject {
  const id = [own.id, own.approvalId, own.key].find((candidate) => typeof candidate === "string");
  return { value: Object.hasOwn(own, "input") ? (own.input ?? null) : null, id: id ?? null };
}

/**
 * A waiting run's interrupt: the run's pending interrupts from /studio/v1/interrupts, each `{ value, id }` as LangGraph's (the
 * interrupt's payload and its interrupts-list id). When the list holds none (or cannot be read), the run's own approvals, else
 * its own pause object, shaped the same way, else nothing.
 */
async function interruptOf(run: object, client: RemoteClientLike<never> | RemoteClientLike<JsonObject>, signal?: AbortSignal): Promise<JsonObject[]> {
  const id = Object.hasOwn(run, "id") ? (run as { id?: unknown }).id : undefined;
  if (typeof id === "string" && id !== "") {
    try {
      const listed = await pendingRecords(client, id, signal);
      if (listed.length > 0) return listed.map(interruptItem);
    } catch (error) {
      if (!(error instanceof RemoteAgentError) || signal?.aborted === true) throw error;
    }
  }
  const approvals = Object.hasOwn(run, "approvals") ? (run as { approvals?: unknown }).approvals : undefined;
  if (Array.isArray(approvals) && approvals.length > 0) return (approvals as JsonObject[]).map(ownItem);
  const pause = Object.hasOwn(run, "pause") ? (run as { pause?: unknown }).pause : undefined;
  if (pause !== null && typeof pause === "object" && !Array.isArray(pause)) return [ownItem(pause as JsonObject)];
  return [];
}
