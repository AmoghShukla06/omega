// One run of a bridge entry: one concern. The run is sent to the agent process (POST /omega-bridge/v1/runs) and its
// frames become the same workflow events an Omega Agents run gives Studio, so every stream mode, the run store, cancel
// and resume work unchanged (studio/src/stream/modes/frames.ts):
//   message   -> workflow.model.stream (model.stream.delta; its text only on the local content lane): `messages`
//   update    -> workflow.step.finished for the node it names: `updates` and `tasks`
//   custom    -> studio.custom: `custom`
//   native    -> (LangGraph, content lane: the run asks for `nativeStreams`) LangGraph's own stream parts. `values` and
//                `updates` become studio.langgraph events, `messages` a workflow.model.stream (its text redacted as any
//                streamed text) with LangGraph's chunk and metadata in `metadata.langgraph` (the chunk's tool-call content tiered by
//                storedPiece: streamed tool-call args, tool_calls, reasoning kwargs, content blocks, ToolMessage fields and
//                logprobs; the lane redacts them across pieces, lane-redaction.ts), `custom` a studio.custom with
//                its namespace. On an ordinary run (not a checkpoint replay, fork, state edit or edit recovery), once
//                the first native part has arrived, its own checkpoints and step results carry `metadata.langgraphNative`
//                so `values` and `updates` give LangGraph's payloads only (frames.ts); a checkpoint just before that
//                part (the SDK's input checkpoint) waits one frame for it. A run that receives no native part keeps
//                them all unmarked. Interleaved messages each
//                stay open (one redacted answer per chunk id) until a root `values` part or the run's end completes
//                them all. Stored message metadata keeps LangGraph's position keys and ids only, response metadata no
//                token lists, and a part or piece over its size cap is stored as `{truncated: true}`
//                (frames.ts serves no frame for it; a truncated last root values part is followed by the final state).
//             With the child's `nativeStreamModes: "debug-v1"` capability the run also asks for LangGraph's own `debug` parts
//                (mode `debug`, one studio.langgraph part each; `tasks` and `checkpoints` frames are split from them by
//                type), and every event of that run carries `metadata.langgraphDebug` so Omega's own tasks, checkpoints and
//                debug shapes give no frame beside them (frames.ts).
//   interrupt -> the run waits (workflow.step.waiting, a waiting checkpoint); a resume sends the answer as `resume`
//   final     -> the run succeeds with its output; `save` is kept for the save tier
//   error     -> the run fails with its message (one line)
// Every run ends with one checkpoint whose state holds the input, the step and the thread's bridge state (`values`).
// A thread's state is written only when its run succeeded, from the revision the run started at (thread-state.ts).
// A run whose signal aborts (a cancel, the worker stopping) closes the stream, asks the process to cancel, and returns
// failed, which Studio records as cancelled.

import { randomBytes, randomUUID } from "node:crypto";
import { maskKnownSecretSpellingsInJson, validateAgainstSchema } from "@omega/core";
import type {
  AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunInput, AgentWorkflowRunOutput, AgentWorkflowStepResult, AgentWorkflowStreamEvent,
  JsonObject, JsonValue, OmegaWorkflowResumeOptions, OmegaWorkflowRunOptions
} from "@omega/core";
import { checkStudioBridgeConfigurable, checkStudioBridgeRecursionLimit, checkStudioBridgeRunOptions, STUDIO_RECURSION_LIMIT_METADATA_KEY, STUDIO_CUSTOM_EVENT_KIND, STUDIO_LANGGRAPH_EVENT_KIND, StudioProtocolError } from "@omega/studio-protocol";
import { ambientBridgeConfigurable } from "./ambient-configurable.js";
import type { BridgeClient, BridgeRollbackOutcome, BridgeThreadCopyResult } from "./client.js";
import { BridgeProtocolError, boundedLine, isCheckpointNamespace, isReplayNamespace, type BridgeDescribedEntry, type BridgeFrame, type BridgePause, type BridgePendingInterruptsResult, type BridgeRunRequest, type BridgeSeedResult, type BridgeSeedSuperstep, type BridgeTurn, type BridgeStoreOpRequest, type BridgeStoreOpResult,
  type BridgeNativeThreadState, type BridgeThreadStatesOptions, type BridgeThreadStatesResult } from "./protocol.js";
import { drawnGroupIds, SubgraphStatus } from "./subgraph-status.js";
import type { BridgeThreadState, BridgeThreadStore } from "./thread-state.js";
import { readSubgraphCheckpoints, type BridgeSubgraphCheckpointsResult } from "./subgraph-checkpoints.js";

export type BridgeRunOptions = OmegaWorkflowRunOptions & { readonly studioContentLane?: boolean; readonly studioServerAuthUser?: BridgeRunRequest["serverAuthUser"] };

/** What one bridge entry runs with: what describe said of it, its process's client and its threads. */
export interface BridgeRunContext {
  readonly entry: BridgeDescribedEntry;
  readonly client: BridgeClient;
  readonly threads: BridgeThreadStore;
  /** Values hidden from any line shown (bridge.env values, the token). */
  readonly hidden: readonly string[];
  /** The process's last output line, for a run it could not answer. */
  readonly lastLine: () => string;
}

/** The most node names, and the longest name, the agent's process accepts per side (bootstrap.py valid_interrupt_nodes). */
const BRIDGE_BREAKPOINT_NAMES_MAX = 256;
const BRIDGE_BREAKPOINT_NAME_MAX = 120;

/**
 * The steps a LangGraph bridge entry can pause at: the nodes of its described native graph (never `__start__` or
 * `__end__`). Undefined when the entry describes no such graph: it then runs as one opaque step with no pause point.
 */
export function bridgeBreakpointNodes(workflow: AgentWorkflow): ReadonlySet<string> | undefined {
  const metadata = Object.hasOwn(workflow, "metadata") ? workflow.metadata : undefined;
  if (metadata === undefined || !Object.hasOwn(metadata, "bridgeFramework") || metadata.bridgeFramework !== "langgraph") return undefined;
  const graph = Object.hasOwn(metadata, "bridgeGraph") && isObject(metadata.bridgeGraph) ? metadata.bridgeGraph : undefined;
  const listed = graph !== undefined && Object.hasOwn(graph, "nodes") && Array.isArray(graph.nodes) ? graph.nodes : [];
  const nodes = new Set(listed.flatMap((node) => isObject(node) && Object.hasOwn(node, "id") && typeof node.id === "string"
    && node.id !== "__start__" && node.id !== "__end__" ? [node.id] : []));
  return nodes.size === 0 ? undefined : nodes;
}

/**
 * A run's Studio breakpoints as LangGraph per-run `interrupt_before` / `interrupt_after` (omega-bridge/1 `interruptBefore` /
 * `interruptAfter`), checked against the entry's described native graph: its own nodes, or `*` alone for every node.
 * More than 256 names or a name over 120 characters is `invalid_breakpoint` (400); a name that is not a node (including
 * `__start__` and `__end__`) is `breakpoint_unknown_node` (422). An agent that describes no graph keeps the 409 refusal
 * (Studio refuses those before admission, runs/breakpoint-source.ts).
 */
export function bridgeBreakpointFields(workflow: AgentWorkflow, breakpoints: { readonly before?: readonly string[]; readonly after?: readonly string[] } | undefined)
  : { interruptBefore?: "*" | string[]; interruptAfter?: "*" | string[] } {
  const nodes = bridgeBreakpointNodes(workflow);
  const fields: { interruptBefore?: "*" | string[]; interruptAfter?: "*" | string[] } = {};
  const sides = (["before", "after"] as const).map((side) => {
    const listed = breakpoints !== undefined && Object.hasOwn(breakpoints, side) ? breakpoints[side] : undefined;
    return { side, key: side === "before" ? "interruptBefore" as const : "interruptAfter" as const, names: [...new Set(Array.isArray(listed) ? listed : [])] };
  }).filter(({ names }) => names.length > 0);
  // Without a described native graph the agent is one opaque step, as before.
  if (sides.length > 0 && nodes === undefined) throw new StudioProtocolError("invalid_run", "An agent behind omega-bridge/1 runs as one step, so it has no breakpoints", 409);
  // The caps on both sides first: a request the process could never take is a 400 whichever side breaks them.
  for (const { side, names } of sides) {
    if (names.length > BRIDGE_BREAKPOINT_NAMES_MAX || names.some((name) => typeof name !== "string" || name.length > BRIDGE_BREAKPOINT_NAME_MAX)) {
      throw new StudioProtocolError("invalid_breakpoint",
        `breakpoints.${side} can name at most ${BRIDGE_BREAKPOINT_NAMES_MAX} nodes of up to ${BRIDGE_BREAKPOINT_NAME_MAX} characters each`, 400,
        { reason: "breakpoint_invalid" });
    }
  }
  for (const { side, key, names } of sides) {
    if (nodes === undefined) continue;
    const unknown = names.find((name) => names.length === 1 && name === "*" ? false : !nodes.has(name));
    if (unknown !== undefined) {
      throw new StudioProtocolError("breakpoint_unknown_node", `breakpoints.${side} names ${JSON.stringify(unknown)}, which is not a node of this graph (or "*" alone)`, 422,
        { reason: "breakpoint_unknown_node", nodeId: unknown });
    }
    fields[key] = names[0] === "*" ? "*" : names;
  }
  return fields;
}

/**
 * Native root checkpoint identity and history are read for replay-capable entries and for entries that can state-edit.
 * An entry that can state-edit but not replay (checkpointReplay absent, so forks stay refused) still has a native
 * update_state, and Studio must map its root checkpoints to pin an edit.
 */
function checkpointIdentityCapable(entry: { readonly checkpointReplay?: string; readonly stateEdit?: string }): boolean {
  return entry.checkpointReplay === "idle-root-sdk-v1" || entry.stateEdit === "native-update-only-v1";
}

/**
 * Native ThreadState rows for a native LangGraph entry with root checkpoint identity. Every row goes through the secret
 * masker with this process's hidden values (bridge.env values, the token) before it leaves the adapter; when masking
 * fails the rows are withheld ("failed"), never passed on unmasked.
 */
async function readThreadStates(context: BridgeRunContext, threadId: string, limit: number, options?: BridgeThreadStatesOptions): Promise<BridgeThreadStatesResult> {
  if (!checkpointIdentityCapable(context.entry) || context.entry.framework !== "langgraph" || context.entry.state !== "native") return { status: "unsupported" };
  const result = await context.client.threadStates(context.entry.id, threadId, limit, options ?? {});
  if (result.status !== "ok") return result;
  const spellings = context.hidden.filter(value => value.length >= 4);
  try {
    const masked = spellings.length === 0 ? result.states as unknown as JsonValue
      : maskKnownSecretSpellingsInJson(result.states as unknown as JsonValue, spellings);
    const text = JSON.stringify(masked);
    if (spellings.some(value => text.includes(value))) return { status: "failed" };
    return { status: "ok", states: masked as unknown as readonly BridgeNativeThreadState[] };
  } catch { return { status: "failed" }; }
}

/** The app Studio runs the entry with (runs/executor.ts StudioWorkflowApp). */
export function bridgeApp(context: BridgeRunContext, workflow: AgentWorkflow) {
  return {
    forgetBridgeThread: (threadId: string) => context.client.forgetOutcome(threadId, context.entry.id),
    bridgeStore: (request: BridgeStoreOpRequest): Promise<BridgeStoreOpResult> => context.client.storeOp({ ...request, entryId: context.entry.id }),
    readBridgeHistory: (threadId: string, limit: number, checkpointNs?: string) => checkpointIdentityCapable(context.entry)
      ? context.client.history(context.entry.id, threadId, limit, undefined, checkpointNs) : Promise.resolve({ status: "unsupported" } as const),
    readBridgeSubgraphs: (threadId: string, checkpointId: string, depth: number) => checkpointIdentityCapable(context.entry)
      ? context.client.subgraphState(context.entry.id, threadId, checkpointId, depth) : Promise.resolve({ status: "unsupported" } as const),
    // The HEAD's pending interrupt ids need the child's own capability, not checkpointReplay.
    readBridgePendingInterrupts: (threadId: string): Promise<BridgePendingInterruptsResult> => context.entry.pendingInterrupts === "head-v1"
      ? context.client.pendingInterrupts(context.entry.id, threadId) : Promise.resolve({ status: "unsupported" } as const),
    readBridgeThreadStates: (threadId: string, limit: number, options?: BridgeThreadStatesOptions) => readThreadStates(context, threadId, limit, options),
    readBridgeSubgraphCheckpoints: (threadId: string, rootCheckpointId: string): Promise<BridgeSubgraphCheckpointsResult> =>
      context.entry.subgraphReplay === "declared-subgraph-v1" && context.entry.checkpointReplay === "idle-root-sdk-v1"
        ? readSubgraphCheckpoints(context.client, context.entry.id, threadId, rootCheckpointId) : Promise.resolve({ status: "unsupported" } as const),
    copyBridgeThread: async (source: string, target: string): Promise<BridgeThreadCopyResult> =>
      context.entry.threadCopy === "idle-full-history-v1" ? context.client.copy(context.entry.id, source, target) : { status: "unsupported" },
    // A fork has its own capability; an entry that only copies never falls back to a whole copy.
    forkBridgeThread: async (source: string, target: string, checkpointId: string): Promise<BridgeThreadCopyResult> =>
      context.entry.threadFork === "idle-root-checkpoint-v1" ? context.client.copy(context.entry.id, source, target, checkpointId) : { status: "unsupported" },
    // Native seeding shares state-edit's proven SDK/backend contract: native LangGraph with root replay and update_state.
    seedBridgeThread: async (threadId: string, supersteps: readonly BridgeSeedSuperstep[]): Promise<BridgeSeedResult> =>
      context.entry.framework === "langgraph" && context.entry.state === "native" && context.entry.checkpointReplay === "idle-root-sdk-v1"
        && context.entry.stateEdit === "native-update-only-v1" ? context.client.seed(context.entry.id, threadId, supersteps) : { status: "unsupported" },
    runWorkflow: (_workflow: unknown, input: AgentWorkflowRunInput["input"], options: BridgeRunOptions = {}) =>
      executeBridgeRun(context, workflow, input, options),
    resumeWorkflow: (_workflow: unknown, input: AgentWorkflowRunInput["input"], options: OmegaWorkflowResumeOptions & BridgeRunOptions) =>
      executeBridgeRun(context, workflow, input, options, options)
  };
}

/**
 * The name of the abort reason Studio cancels a run with for action `rollback` (the name, not the class, crosses the
 * worker boundary). A native LangGraph run on a thread, executing its first attempt, is then rolled back by its
 * process (its thread's checkpoints restored to before the run) before its stream closes; any other abort cancels.
 */
export const BRIDGE_ROLLBACK_REASON = "StudioRunRollback";
/** After an accepted rollback, how long the run's stream may take to deliver its last frame before it is closed. */
const ROLLBACK_SETTLE_MS = 5_000;

type Outcome =
  | { readonly kind: "final"; readonly output: JsonValue; readonly save: JsonValue | undefined; readonly saved: boolean }
  | { readonly kind: "interrupt"; readonly value: JsonValue; readonly pause?: BridgePause; readonly keptThreadId?: string }
  | { readonly kind: "error"; readonly message: string; readonly code?: string | null }
  | { readonly kind: "cancelled" };

export async function executeBridgeRun(
  context: BridgeRunContext, workflow: AgentWorkflow, input: AgentWorkflowRunInput["input"], options: BridgeRunOptions,
  from?: OmegaWorkflowResumeOptions
): Promise<AgentWorkflowRunOutput> {
  const metadata = Object.hasOwn(options, "metadata") ? options.metadata : undefined;
  const schema = context.entry.framework === "langgraph" ? context.entry.contextSchema : undefined;
  const multitaskStrategy = metadata !== undefined && Object.hasOwn(metadata, "multitaskStrategy") ? metadata.multitaskStrategy : undefined;
  if (metadata !== undefined && Object.hasOwn(metadata, "multitaskStrategy")
      && multitaskStrategy !== "reject" && multitaskStrategy !== "interrupt") {
    throw new StudioProtocolError("invalid_run", "multitaskStrategy must be reject or interrupt", 422);
  }
  const preset = metadata?.studioPreset;
  if (metadata !== undefined && Object.hasOwn(metadata, "studioPreset")
      && (context.entry.framework !== "langgraph" || !isObject(preset) || !isObject(preset.agents) || Object.keys(preset.agents).length > 0)) {
    throw new StudioProtocolError("invalid_run", "Configure this agent in its own process, not with a run preset", 409);
  }
  if (metadata !== undefined && ((Object.hasOwn(metadata, "configurable") && context.entry.framework !== "langgraph")
      || (Object.hasOwn(metadata, "context") && context.entry.framework !== "langgraph"))) {
    throw new StudioProtocolError("invalid_run", "This bridge supports configurable and context only for LangGraph", 409);
  }
  let recursionLimit: number | undefined;
  if (metadata !== undefined && Object.hasOwn(metadata, STUDIO_RECURSION_LIMIT_METADATA_KEY)) {
    if (context.entry.framework !== "langgraph") {
      throw new StudioProtocolError("invalid_run", "This bridge supports recursionLimit only for LangGraph", 409);
    }
    const value = metadata[STUDIO_RECURSION_LIMIT_METADATA_KEY];
    checkStudioBridgeRecursionLimit(value);
    recursionLimit = value;
  }
  let configurable: JsonObject | undefined;
  if (metadata !== undefined && Object.hasOwn(metadata, "configurable")) {
    const value = metadata.configurable;
    checkStudioBridgeConfigurable(value);
    configurable = withoutLangGraphAuthUser(value);
  }
  // Values the host copied from the request (langgraph.json http.configurable_headers) sit under the explicit ones.
  const ambient = context.entry.framework === "langgraph" ? ambientBridgeConfigurable() : undefined;
  if (ambient !== undefined) {
    const merged = { ...ambient, ...(configurable ?? {}) };
    checkStudioBridgeConfigurable(merged);
    configurable = merged;
  }
  let runContext: JsonObject | undefined;
  if (metadata !== undefined && Object.hasOwn(metadata, "context")) {
    const value = metadata.context;
    if (!isObject(value)) {
      throw new StudioProtocolError("invalid_context", "$.metadata.context must be an object", 422, { path: "$.metadata.context" });
    }
    // No declared context schema: LangGraph's pass-through, under configurable's own limits (JSON object, 64 KiB,
    // reserved keys); the host forwards it as given and does not interpret it.
    if (schema === undefined) {
      checkStudioBridgeConfigurable(value, "$.metadata.context");
      // The host reserves langgraph_auth_ for its own values, as Python's admission does.
      if (Object.keys(value).some((key) => key.startsWith("langgraph_auth_"))) {
        throw new StudioProtocolError("invalid_context", "$.metadata.context must be a JSON object of at most 64 KiB with paired Unicode surrogates and without reserved keys", 422, { path: "$.metadata.context" });
      }
    }
    const first = schema === undefined ? undefined : validateAgainstSchema(value, schema).errors[0];
    if (first !== undefined) {
      const path = "$.metadata.context" + first.path.split("/").filter(Boolean).map((part) => `.${part}`).join("");
      throw new StudioProtocolError("invalid_context", `${path} ${first.message}`, 422, { path });
    }
    runContext = value;
  }
  // LangGraph's per-run checkpoint persistence and extra stream modes, from the run's metadata (a preset or the run's own
  // durability); sent on runs, resumes and checkpoint replays alike.
  let durability: "exit" | "async" | "sync" | undefined;
  let streamModes: readonly ("debug" | "tasks" | "events")[] | undefined;
  if (metadata !== undefined && (Object.hasOwn(metadata, "durability") || Object.hasOwn(metadata, "streamModes"))) {
    if (context.entry.framework !== "langgraph") {
      throw new StudioProtocolError("invalid_run", "This bridge supports durability and streamModes only for LangGraph", 409);
    }
    checkStudioBridgeRunOptions(metadata, "$.metadata");
    if (Object.hasOwn(metadata, "durability")) durability = metadata.durability as "exit" | "async" | "sync";
    if (Object.hasOwn(metadata, "streamModes")) streamModes = metadata.streamModes as readonly ("debug" | "tasks" | "events")[];
  }
  const breakpoints = typeof options.breakpoints === "function" ? options.breakpoints() : options.breakpoints;
  const runBreakpoints = bridgeBreakpointFields(workflow, breakpoints);
  const id = randomUUID();
  const traceId = randomUUID();
  const startedAt = new Date().toISOString();
  const superstep = (from?.checkpoint.superstep ?? -1) + 1;
  const session = Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;
  // A resume of a stateless run whose pause was kept (K3b) answers on the thread that holds it: the run's own id.
  const keptBridge = from?.checkpoint.state.bridge;
  const kept = isObject(keptBridge) && Object.hasOwn(keptBridge, "keptThreadId") ? keptBridge.keptThreadId : undefined;
  const threadId = typeof session === "string" && session !== "" ? session : typeof kept === "string" && kept !== "" ? kept : null;
  const signal = Object.hasOwn(options, "signal") ? options.signal : undefined;
  if (threadId !== null) context.threads.assertActive(threadId);
  // A rollback is the process's own (LangGraph entries on a thread): ask it while the run's stream is still open, as
  // closing the stream first would cancel the run with interrupt and keep its checkpoints. Only a plain first attempt.
  const rollbackable = threadId !== null && from === undefined && context.entry.framework === "langgraph" && context.entry.state === "native"
    && metadata?.studioBridgeStateEdit === undefined;
  const streamAbort = new AbortController();
  let rollback: Promise<BridgeRollbackOutcome> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    const reason: unknown = signal?.reason;
    if (rollbackable && reason instanceof Error && reason.name === BRIDGE_ROLLBACK_REASON && rollback === undefined) {
      // A 202 comes after the process has written the run's last frame: read it (a failed restore is an error frame)
      // rather than close the stream over it. Any other answer closes the stream at once.
      rollback = context.client.rollbackOnThread(threadId!, id).then((answer) => {
        if (answer === "accepted") settleTimer = setTimeout(() => streamAbort.abort(reason), ROLLBACK_SETTLE_MS);
        else streamAbort.abort(reason);
        return answer;
      });
    } else streamAbort.abort(reason);
  };
  const tier = context.entry.state;
  const before: BridgeThreadState | undefined = threadId === null ? undefined : context.threads.read(threadId);
  // Durable identity: only a replay-capable entry on a thread is asked, and only frames it was asked for are mapped.
  const identity = threadId !== null && checkpointIdentityCapable(context.entry);
  // Marked pause frames: only an entry that describes the capability is asked (an older process refuses the replay key).
  const marked = context.entry.pauseMarker === "marked-pause-v1";
  // Live subgraph status: sent on every LangGraph run, replay and continue of an entry that describes it (an older
  // process describes nothing and is never asked), but not on an update-only state edit or its recovery, which run no node.
  const taskStatusCapable = context.entry.framework === "langgraph" && context.entry.taskStatus === "task-status-v1";
  const command = isObject(input) ? input.__omega_command__ : undefined;
  const operation = metadata?.studioBridgeStateEdit;
  const sourceBridge = from?.checkpoint.state.bridge;
  const forkKind = isObject(sourceBridge) ? sourceBridge.studioFork : undefined;
  // Studio always pins a marked edit to a mapped root checkpoint, even at the head. An ordinary native
  // Command or an explicit replay of an edit's checkpoint must not become an update-only operation.
  const editable = identity && operation !== undefined && forkKind === undefined && context.entry.framework === "langgraph" && tier === "native"
    && context.entry.stateEdit === "native-update-only-v1" && isObject(command) && Object.hasOwn(command, "update");
  // An EMPTY thread's first update (Studio marks it checkpointId null) has no source checkpoint: it is a new run whose
  // update_state runs on the empty root config with a declared as_node, as native LangGraph seeds a fresh thread.
  const freshEdit = editable && from === undefined && isObject(operation) && operation.checkpointId === null
    && typeof command.as_node === "string" && Object.keys(command).every(key => ["update", "as_node"].includes(key));
  const stateEdit = freshEdit || (editable && from !== undefined
    && typeof command.checkpoint_id === "string" && Object.keys(command).every(key => ["update", "as_node", "checkpoint_id", "checkpoint_ns"].includes(key)));
  // The first dispatch resumes the selected source checkpoint. Continue resumes a checkpoint of THIS edit:
  // it must recover the recorded native commit read-only, never submit the durable update envelope again.
  const recoveringEdit = from !== undefined && operation !== undefined && forkKind === undefined
    && (!isObject(operation) || operation.checkpointId !== from.checkpoint.id);
  const taskStatusAsked = taskStatusCapable && !stateEdit && !recoveringEdit;
  const mappedCheckpoints: AgentWorkflowCheckpoint[] = [];
  const nativeCheckpointId = from === undefined ? undefined : bridgeReplayCheckpointId(from.checkpoint, context.entry.id, threadId);
  // Identity also serves state-edit-only entries (compile-time interrupts); only a replay-capable entry may replay or fork.
  const replayCapable = identity && context.entry.checkpointReplay === "idle-root-sdk-v1";
  const replay = replayCapable && nativeCheckpointId !== undefined && !stateEdit && !recoveringEdit;
  // A Studio fork with state edits: one native update_state at the source checkpoint, then native continuation. The
  // edit (values, optional as_node) is carried by the fork's source checkpoint, never by the run's input.
  const forkEdit = forkKind === "state-edit-continue" && isObject(sourceBridge) && isObject(sourceBridge.studioForkEdit)
    ? sourceBridge.studioForkEdit : undefined;
  const editContinue = replay && forkEdit !== undefined && isObject(forkEdit.values) && context.entry.stateEditContinue === "idle-root-sdk-v1";
  // A fork of a declared subgraph's own checkpoint (planBridgeFork marks it): the replay names that checkpoint and its namespace.
  const subgraphMark = isObject(sourceBridge) ? sourceBridge.studioSubgraphFork : undefined;
  const subgraphFork = isObject(subgraphMark) && typeof subgraphMark.checkpointId === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(subgraphMark.checkpointId)
    && isReplayNamespace(subgraphMark.checkpointNs) ? { checkpointId: subgraphMark.checkpointId, checkpointNs: subgraphMark.checkpointNs } : undefined;
  if (subgraphMark !== undefined && (subgraphFork === undefined || !replay || forkKind !== "replay" || context.entry.subgraphReplay !== "declared-subgraph-v1")) {
    throw new StudioProtocolError("checkpoint_not_forkable", "This agent's process cannot replay that subgraph checkpoint", 409);
  }
  if (forkKind !== undefined && (!replayCapable || nativeCheckpointId === undefined || (from?.pauseAtStart === true && forkKind !== "replay")
    || (forkKind !== "replay" && !editContinue))) {
    throw new StudioProtocolError("checkpoint_not_forkable", "This checkpoint cannot be replayed by the agent's process", 409);
  }
  if (Object.keys(runBreakpoints).length > 0 && threadId === null) {
    throw new StudioProtocolError("invalid_run", "Per-run breakpoints need a thread", 409);
  }
  // A state edit or its recovery takes no per-run breakpoints; a run's stored ones (re-sent on Continue) apply to ordinary
  // runs, resumes and checkpoint replays (a replay pauses at them, as LangGraph's stream with interrupt_before does).
  const forwarded = recoveringEdit || stateEdit ? {} : runBreakpoints;
  const original: JsonValue = freshEdit ? {} : from === undefined ? json(input) : json(Object.hasOwn(from.checkpoint.state, "input") ? from.checkpoint.state.input : null);
  const request: BridgeRunRequest = {
    runId: id, entryId: context.entry.id, threadId, input: original,
    previous: tier === "save" ? before?.previous ?? null : null,
    history: tier === "replay" ? before?.history ?? [] : [],
    resume: from === undefined && !freshEdit ? null : json(input),
    traceparent: traceparentOf(traceId),
    contentLane: options.studioContentLane !== false,
    ...(identity ? { checkpointIdentity: true as const } : {}),
    ...(marked ? { pauseMarker: true as const } : {}),
    ...(taskStatusAsked ? { taskStatus: true as const } : {}),
    // LangGraph's own stream payloads: whole on the content lane, content-free shape only on the metadata-only lane (the child
    // sends the shape; the host stores a metadata-lane frame only if it is on the positive allowlist, `contentFree`).
    ...(context.entry.framework === "langgraph" ? { nativeStreams: true as const } : {}),
    // LangGraph's own tasks/checkpoints/debug parts: asked for by the host whenever the child advertises them.
    ...(context.entry.framework === "langgraph" && context.entry.nativeStreamModes === "debug-v1"
      && !replay && !recoveringEdit && !stateEdit ? { nativeStreamModes: ["debug"] as const } : {}),
    ...(configurable === undefined ? {} : { configurable }),
    ...(durability === undefined || recoveringEdit || stateEdit ? {} : { durability }),
    ...(streamModes === undefined || recoveringEdit || stateEdit ? {} : { streamModes }),
    ...(multitaskStrategy === "reject" || multitaskStrategy === "interrupt" ? { multitaskStrategy } : {}),
    ...(runContext === undefined ? {} : { context: runContext }),
    ...(recursionLimit === undefined ? {} : { recursionLimit }),
    ...forwarded, ...langGraphAuthUserFields(context.entry, original, options)
  };
  // A run that asked for LangGraph's debug parts: EVERY event it stores (the pre-native workflow.started and step.started,
  // the finishing events too) carries `langgraphDebug`, so Studio's tasks/checkpoints/debug frames are LangGraph's own
  // payloads only (frames.ts). Known from the request, not from the first part: the parts arrive after the first events.
  const emit = async (kind: string, fields: Partial<AgentWorkflowStreamEvent> = {}): Promise<void> => {
    const debugNative = request.nativeStreamModes !== undefined;
    await options.onEvent?.({ kind: kind as AgentWorkflowStreamEvent["kind"], timestamp: new Date().toISOString(), workflowId: workflow.id,
      workflowRunId: id, traceId, ...fields,
      ...(debugNative ? { metadata: { ...(fields.metadata ?? {}), langgraphDebug: true } } : {}) });
  };
  // Only a plain replay fork pauses at its start: an edited fork's checkpoint carries its edit marker, which Continue refuses.
  if (from !== undefined && from.pauseAtStart === true && forkKind === "replay") {
    const endedAt = new Date().toISOString(), frontier = [...from.checkpoint.nextNodeIds];
    const beforeList = Array.isArray(runBreakpoints.interruptBefore)
      ? runBreakpoints.interruptBefore
      : runBreakpoints.interruptBefore === "*"
        ? frontier
        : [];
    const matchedBefore = frontier.filter((nodeId) => beforeList.includes(nodeId));
    const pauseBefore = matchedBefore.length > 0 ? matchedBefore : frontier;
    const pausedBridge: JsonObject = isObject(sourceBridge)
      ? { ...sourceBridge, entryId: context.entry.id, state: tier }
      : { entryId: context.entry.id, state: tier };
    const pausedCheckpoint: AgentWorkflowCheckpoint = {
      id: randomUUID(),
      phase: "after_superstep",
      superstep,
      createdAt: endedAt,
      completedNodeIds: [...from.checkpoint.completedNodeIds],
      scheduledNodeIds: [...from.checkpoint.scheduledNodeIds],
      matchedEdgeIds: [...from.checkpoint.matchedEdgeIds],
      nextNodeIds: frontier,
      state: {
        ...from.checkpoint.state,
        input: original,
        bridge: pausedBridge
      }
    };
    const pause: JsonObject = {
      kind: "breakpoint",
      checkpointId: pausedCheckpoint.id,
      before: pauseBefore,
      after: [],
      nextNodeIds: frontier,
      reason: `Paused before ${pauseBefore.join(", ")}.`
    };
    const output: JsonObject = { waiting: pause };
    await emit("workflow.started", {});
    await emit("workflow.checkpointed", { checkpoint: pausedCheckpoint });
    await emit("workflow.waiting", { superstep, checkpoint: pausedCheckpoint, output, metadata: { breakpoint: pause } });
    return {
      id,
      workflowId: workflow.id,
      traceId,
      status: "waiting",
      startedAt,
      endedAt,
      supersteps: Math.max(0, ...(from.previousSteps ?? []).map((s) => s.superstep + 1)),
      output,
      steps: [...(from.previousSteps ?? [])],
      checkpoints: [...(from.previousCheckpoints ?? []), pausedCheckpoint]
    };
  }
  let outcome: Outcome | undefined;
  let began = false;
  // An ordinary run or a checkpoint replay (a fork too) streams LangGraph's own parts; an update-only state edit or edit
  // recovery sends none. Either way the checkpoints and step results stay, and keep giving `values` and `updates`.
  const nativePath = request.nativeStreams === true && !recoveringEdit && !stateEdit;
  let sawNative = false;
  const superseded = (): Partial<AgentWorkflowStreamEvent> => sawNative ? { metadata: { langgraphNative: true } } : {};
  // On the native path the SDK's input checkpoint comes before the first native part: a checkpoint that arrives before
  // any native part waits for the next frame only. It is stored marked when that frame is native, unmarked otherwise
  // (an agent process that sends no native part). Nothing else waits, so live frames are not delayed.
  const held: Array<(marked: boolean) => Promise<void>> = [];
  const markable = async (send: (marked: boolean) => Promise<void>): Promise<void> => {
    if (nativePath && !sawNative) held.push(send);
    else await send(sawNative);
  };
  const release = async (marked: boolean): Promise<void> => {
    for (const send of held.splice(0)) await send(marked);
  };
  // Task frames become `studio.subgraph` events and root step events. While a checkpoint waits for the first native part,
  // they queue behind it so the stream keeps its order.
  const subgraphStatus = taskStatusAsked ? new SubgraphStatus({
    runId: id, superstep, contentLane: request.contentLane, hidden: context.hidden, groups: drawnGroupIds(context.entry.graph),
    resumedFrom: isObject(sourceBridge) ? sourceBridge.subgraphStatus : undefined,
    ...(from === undefined ? {} : { resumedCheckpointId: from.checkpoint.id }),
    emit: (kind, fields) => {
      if (held.length === 0) return emit(kind, fields);
      held.push(() => emit(kind, fields));
      return Promise.resolve();
    }
  }) : undefined;
  // Each LangGraph message is its own redacted answer, keyed by its chunk id. Messages of parallel nodes interleave,
  // so each stays open until a root `values` part (every call of that superstep has ended) or the run's end
  // completes them all: the text a redactor holds back is released only with the rest of its own message.
  const pieces = new Map<string, JsonObject>();
  // Whether the run's last root values part was stored truncated: its final state is then stored once more, whole.
  let lastValuesTruncated = false;
  const completePieces = async (): Promise<void> => {
    for (const [id, langgraph] of [...pieces]) {
      pieces.delete(id);
      await emit("workflow.model.stream", { nodeId: "agent", nodeKind: "agent", runtimeRunId: id, modelStream: { kind: "model.stream.completed" },
        metadata: { langgraph } });
    }
  };
  const begin = async (): Promise<void> => {
    if (began) return;
    await emit("workflow.started", { metadata: { bridgeEntry: context.entry.id, bridgeState: tier } });
    await emit("workflow.step.started", { nodeId: "agent", nodeKind: "agent", superstep });
    began = true;
  };
  if (freshEdit) {
    // Run metadata is caller-supplied: a first update must find the native thread empty, or it would silently
    // update_state at an unreconciled head. Nothing is dispatched or recorded when it does not.
    const head = await context.client.history(context.entry.id, threadId!, 1);
    if (head.status === "busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy", 409,
      { refusal: "bridge_thread_busy_before_execution" });
    if (head.status !== "ok" || head.checkpoints.length > 0) throw new StudioProtocolError("invalid_run",
      "A first native state update needs a bridge thread with no native state; nothing was dispatched", 409);
  }
  if (signal?.aborted === true) streamAbort.abort(signal.reason);
  else signal?.addEventListener("abort", onAbort, { once: true });
  const stream: AsyncGenerator<BridgeFrame, { readonly status: "busy" | "unsupported" } | void> = recoveringEdit
    ? recoverStateEdit(context, threadId, stateEdit && isObject(sourceBridge) && sourceBridge.stateEdit === "native-update-only-v1"
      ? bridgeEditCheckpoint(from!.checkpoint, context.entry.id, threadId) : undefined)
    : editContinue
    ? context.client.updateAndContinue(threadId!, { entryId: context.entry.id, runId: id, checkpointId: nativeCheckpointId!,
      values: forkEdit!.values as JsonObject, ...(typeof forkEdit!.asNode === "string" ? { asNode: forkEdit!.asNode } : {}),
      traceparent: request.traceparent, contentLane: request.contentLane,
      ...(marked ? { pauseMarker: true as const } : {}),
      ...(configurable === undefined ? {} : { configurable }), ...(runContext === undefined ? {} : { context: runContext }) }, streamAbort.signal)
    : replay
    ? context.client.replay(threadId!, { entryId: context.entry.id, runId: id, checkpointId: subgraphFork?.checkpointId ?? nativeCheckpointId!,
      ...(subgraphFork === undefined ? {} : { checkpoint_ns: subgraphFork.checkpointNs }),
      traceparent: request.traceparent, contentLane: request.contentLane, checkpointIdentity: true,
      ...(marked ? { pauseMarker: true as const } : {}), ...(taskStatusAsked ? { taskStatus: true as const } : {}),
      // A replay streams LangGraph's own parts on the content lane only (the child's replay sends none on the metadata-only lane).
      ...(request.nativeStreams === true && request.contentLane ? { nativeStreams: true as const } : {}),
      ...(request.durability === undefined ? {} : { durability: request.durability }),
      ...(request.streamModes === undefined ? {} : { streamModes: request.streamModes }),
      ...(request.interruptBefore === undefined ? {} : { interruptBefore: request.interruptBefore }),
      ...(request.interruptAfter === undefined ? {} : { interruptAfter: request.interruptAfter }),
      ...(configurable === undefined ? {} : { configurable }), ...(runContext === undefined ? {} : { context: runContext }),
      ...(recursionLimit === undefined ? {} : { recursionLimit }),
      ...(request.serverAuthUser === undefined ? {} : { serverAuthUser: request.serverAuthUser }) }, streamAbort.signal, begin)
    : context.client.run(request, streamAbort.signal);
  if (!replay && !recoveringEdit && (from === undefined || stateEdit)) await begin();
  try {
    // Existing-run resumes defer their first event until child admission. A no-write busy refusal must not
    // replace the waiting record with a failed attempt. New state edits still record their refused attempt.
    let next = replay || recoveringEdit || from !== undefined ? await stream.next() : undefined;
    if (!began && next?.done === false && next.value.kind === "error" && next.value.code === "thread_busy") {
      throw new StudioProtocolError("thread_busy", "The bridge thread is busy; the waiting run was not changed", 409,
        { refusal: "bridge_thread_busy_before_execution" });
    }
    // The pause proof of a resume ran out of time before anything ran: nothing was written, so the waiting run keeps its record
    // and the same resume can be sent again, as for a busy thread.
    if (!began && !replay && next?.done === false && next.value.kind === "error" && next.value.code === "pause_proof_timeout") {
      throw new StudioProtocolError("thread_busy", "The LangGraph pause could not be checked in time; the waiting run was not changed, so the same resume can be sent again", 409,
        { refusal: "bridge_thread_busy_before_execution", code: "pause_proof_timeout" });
    }
    // A fork with an edit is not a resume: its proof ran out of time before anything was written, so the fork was not started and no run waits on it.
    if (!began && replay && next?.done === false && next.value.kind === "error" && next.value.code === "pause_proof_timeout") {
      throw new StudioProtocolError("thread_busy", "The LangGraph pause could not be checked in time; the fork was not started, so the same fork can be sent again", 409,
        { refusal: "bridge_thread_busy_before_execution", code: "pause_proof_timeout" });
    }
    // The graph refused a repeated key on a channel without a reducer before it ran anything (LangGraph's InvalidUpdateError,
    // one value per step): the waiting run is unchanged, and the refusal names command.update as the protocol parser's does.
    if (!began && next?.done === false && next.value.kind === "error" && next.value.code === "invalid_resume_command"
      && next.value.message.includes("one value per step")) {
      throw new StudioProtocolError("invalid_run",
        "command.update names a channel more than once, and a channel without a reducer takes one value per step (LangGraph's InvalidUpdateError). Name it once, or declare a reducer for it.",
        400, { field: "command.update", refusal: "bridge_command_update_repeated_key" });
    }
    if (next?.done && next.value !== undefined) {
      if (next.value.status === "busy") throw new StudioProtocolError("thread_busy", "The agent's thread is busy", 409,
        { refusal: "bridge_thread_busy_before_execution" });
      throw new StudioProtocolError("checkpoint_not_forkable", "The agent's process does not support replaying this checkpoint", 409);
    }
    await begin();
    for (;;) {
      next ??= await stream.next();
      if (next.done) break;
      const frame = next.value;
      next = undefined;
      if (frame.kind === "native" && nativePath && !sawNative) sawNative = true;
      if (frame.kind !== "checkpoint" && frame.kind !== "task") await release(sawNative);
      if (frame.kind === "message") {
        await emit("workflow.model.stream", {
          nodeId: "agent", nodeKind: "agent", modelStream: { kind: "model.stream.delta", ...(request.contentLane ? { text: frame.text } : {}) }
        });
      } else if (frame.kind === "update") {
        const now = new Date().toISOString();
        const update: AgentWorkflowStepResult = { nodeId: frame.node, kind: "agent", status: "succeeded", superstep, startedAt: now, endedAt: now, input: null, output: frame.data };
        await emit("workflow.step.finished", { nodeId: frame.node, nodeKind: "agent", step: update, ...superseded() });
      } else if (frame.kind === "custom") {
        await emit(STUDIO_CUSTOM_EVENT_KIND, { metadata: { name: frame.name, data: frame.data } });
      } else if (frame.kind === "native") {
        if (!request.contentLane && !contentFreeFrame(frame)) continue; // The metadata-only lane stores only allowlisted shape.
        if (frame.mode === "messages") {
          const langgraph = storedPiece(frame.ns, frame.data[0], frame.data[1]);
          const id = typeof frame.data[0].id === "string" && frame.data[0].id !== "" ? `langgraph:${frame.data[0].id}` : "langgraph";
          // A ToolMessage's text over the field cap is cut and marked (the artifact cap is in storedPiece).
          let text = frame.text;
          if (frame.data[0].type === "tool" && Buffer.byteLength(text, "utf8") > BRIDGE_LANGGRAPH_FIELD_MAX_BYTES && isObject(langgraph.message)) {
            text = cutUtf8(text, BRIDGE_LANGGRAPH_FIELD_MAX_BYTES);
            langgraph.message.content_truncated = true;
          }
          pieces.set(id, langgraph);
          await emit("workflow.model.stream", {
            nodeId: "agent", nodeKind: "agent", runtimeRunId: id,
            modelStream: { kind: "model.stream.delta", ...(request.contentLane ? { text } : {}) }, metadata: { langgraph }
          });
        } else if (frame.mode === "custom") {
          await emit(STUDIO_CUSTOM_EVENT_KIND, { metadata: { name: "langgraph", data: frame.data, ns: [...frame.ns] } });
        } else {
          // A root values part ends a superstep: every model call of it has ended, so its messages are complete.
          if (frame.mode === "values" && frame.ns.length === 0) await completePieces();
          const part = storedPart(frame.mode, frame.ns, frame.data as JsonValue);
          if (frame.mode === "values" && frame.ns.length === 0) lastValuesTruncated = part.truncated === true;
          await emit(STUDIO_LANGGRAPH_EVENT_KIND, { metadata: part });
        }
      } else if (frame.kind === "task") {
        await subgraphStatus?.frame(frame);
      } else if (frame.kind === "interrupt") {
        outcome = { kind: "interrupt", value: frame.value, ...(frame.pause === undefined ? {} : { pause: frame.pause }),
          // A kept stateless pause is a durable thread named by the run id (K3b): Studio links the run to it.
          ...(frame.kept === "paused" && frame.threadId !== undefined ? { keptThreadId: frame.threadId } : {}) };
        break;
      } else if (frame.kind === "final") {
        const saved = Object.hasOwn(frame, "save");
        outcome = { kind: "final", output: frame.output, save: saved ? frame.save : undefined, saved };
        break;
      } else if (frame.kind === "checkpoint") {
        if (!identity) continue;
        const mapped: AgentWorkflowCheckpoint = {
          id: randomUUID(), phase: "after_superstep", superstep, createdAt: new Date().toISOString(), completedNodeIds: [],
          scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...frame.next],
          state: { input: original, bridge: { entryId: context.entry.id, state: tier,
            ...(stateEdit ? { stateEdit: "native-update-only-v1" } : {}),
            sdkCheckpoint: { threadId: threadId!, checkpointNs: stateEdit && isObject(command) && typeof command.checkpoint_ns === "string" ? command.checkpoint_ns : "",
              checkpointId: frame.checkpointId } } }
        };
        mappedCheckpoints.push(mapped);
        await markable((marked) => emit("workflow.checkpointed", { checkpoint: mapped, ...(marked ? { metadata: { langgraphNative: true } } : {}) }));
      } else if (frame.kind === "thread") {
        // A kept stateless run's thread id. Mapping `on_completion` onto the wire route (and this id onto the run's events)
        // belongs to the gateway lane (packages/agent-server/src/serve/**); the bridge only delivers it.
      } else if (frame.kind === "cancelled") {
        outcome = { kind: "cancelled" };
        break;
      } else {
        outcome = { kind: "error", message: frame.message, code: frame.code };
        break;
      }
    }
  } catch (error) {
    if (!began && error instanceof StudioProtocolError) throw error;
    await begin();
    if (signal?.aborted === true) outcome = { kind: "cancelled" };
    else if (error instanceof BridgeProtocolError) outcome = { kind: "error", message: `The agent's process broke omega-bridge/1: ${error.message}` };
    else {
      const reason = boundedLine(error instanceof Error ? error.message : String(error), context.hidden, 120);
      const last = context.lastLine();
      outcome = { kind: "error", message: `The agent's process did not answer the run (${reason}).${last === "" ? "" : ` Last line: ${last}`}` };
    }
  } finally {
    await stream.return(undefined);
    signal?.removeEventListener("abort", onAbort);
  }
  await release(false);
  await completePieces();
  const answer = rollback === undefined ? undefined : await rollback;
  const accepted = answer === "accepted";
  if (settleTimer !== undefined) clearTimeout(settleTimer);
  if (outcome === undefined) outcome = signal?.aborted === true ? { kind: "cancelled" } : { kind: "error", message: "The agent's process ended the run without a final frame." };
  // Child runs the process never closed end with the run; the saved tree is kept on the final checkpoint.
  await subgraphStatus?.close(outcome.kind === "error" ? { kind: "error", message: boundedLine(outcome.message, context.hidden, 240) } : { kind: outcome.kind });
  const subgraphSaved = subgraphStatus?.saved();
  // The process restores whenever it accepted the rollback, whatever the run's own last frame. A run that finished
  // first was never rolled back. Unknown, as the process may still restore the thread: an accepted rollback whose
  // restore failed (checkpoint_rollback_failed; its durable restore intent is finished later), and an unknown answer
  // (thread_busy, a timeout, a network error).
  const ended = outcome.kind === "cancelled" || outcome.kind === "error";
  const restoreFailed = outcome.kind === "error" && outcome.code === "checkpoint_rollback_failed";
  const rolledBack: true | "unknown" | undefined = !ended ? undefined
    : accepted ? (restoreFailed ? "unknown" : true) : answer === "unknown" ? "unknown" : undefined;
  if (outcome.kind === "cancelled") void context.client.cancel(id);
  if (stateEdit && outcome.kind === "final" && mappedCheckpoints.length === 0) {
    outcome = { kind: "error", code: "checkpoint_identity_missing", message: "The bridge state update returned no native checkpoint identity" };
  }

  // The thread's state moves only when the turn completed.
  let written: BridgeThreadState | undefined;
  let history: readonly BridgeTurn[] = before?.history ?? [];
  let previous: JsonValue | null = before?.previous ?? null;
  if (outcome.kind === "final" && threadId !== null && !recoveringEdit) {
    const turns: readonly BridgeTurn[] = tier === "replay"
      ? [...history, { role: "user", content: original }, { role: "assistant", content: outcome.output }] : history;
    const kept: JsonValue | null = tier === "save" && outcome.saved ? outcome.save ?? null : previous;
    try {
      written = context.threads.write(threadId, before?.revision ?? 0, { state: tier, previous: kept, history: turns });
      history = written.history;
      previous = written.previous;
    } catch (error) {
      outcome = { kind: "error", message: boundedLine(error instanceof Error ? error.message : String(error), context.hidden) };
    }
  }

  // The last `values` frame of a run is the graph's real final state: when its last root values part was over the
  // size cap, the final output (the same root state, already bounded by the bridge's frame limit and kept as the
  // run's output) is stored as one more values part, whole.
  if (lastValuesTruncated && outcome.kind === "final") {
    await emit(STUDIO_LANGGRAPH_EVENT_KIND, { metadata: { mode: "values", ns: [], data: outcome.output, final: true } });
  }
  const endedAt = new Date().toISOString();
  const status: "succeeded" | "waiting" | "failed" = outcome.kind === "final" ? "succeeded" : outcome.kind === "interrupt" ? "waiting" : "failed";
  const failure = outcome.kind === "cancelled" ? "The run was cancelled." : outcome.kind === "error" ? keptPauseStatus(outcome.code) ?? boundedLine(outcome.message, context.hidden) : undefined;
  const waiting: JsonObject | undefined = outcome.kind === "interrupt" ? { kind: "interrupt", value: outcome.value } : undefined;
  const output: JsonValue = outcome.kind === "final" ? outcome.output : waiting !== undefined ? { waiting }
    : { error: failure ?? "", ...(stateEdit && outcome.kind === "error" ? { code: outcome.code ?? null } : {}), ...(rolledBack === undefined ? {} : { rolledBack }) };
  const step: AgentWorkflowStepResult = {
    nodeId: "agent", kind: "agent", status, superstep, startedAt, endedAt, input: original, output,
    ...(waiting === undefined ? {} : { waiting }),
    ...(failure === undefined ? {} : { error: failure })
  };
  const bridge: JsonObject = {
    entryId: context.entry.id, state: tier, revision: written?.revision ?? before?.revision ?? 0,
    ...(tier === "save" ? { previous } : {}),
    ...(tier === "replay" ? { history: json(history) } : {}),
    // A marked pause's decided shape (ids included); the waiting value above keeps today's shape.
    ...(outcome.kind === "interrupt" && outcome.pause !== undefined ? { pause: json(outcome.pause) } : {}),
    ...(subgraphSaved === undefined ? {} : { subgraphStatus: subgraphSaved }),
    ...(outcome.kind === "interrupt" && outcome.keptThreadId !== undefined ? { keptThreadId: outcome.keptThreadId } : {}),
    ...(stateEdit ? { stateEdit: "native-update-only-v1",
      // A code that answers before any write (a refused update, a busy thread, a pause proof that ran out of time) is a no-write outcome.
      stateEditOutcome: outcome.kind === "error" && (outcome.code === "invalid_state_update" || outcome.code === "unknown_state_node" || outcome.code === "thread_busy" || outcome.code === "pause_proof_timeout")
        ? "refused" : outcome.kind === "final" ? "committed" : "uncertain" } : {})
  };
  const edited = stateEdit && outcome.kind === "final" ? mappedCheckpoints.at(-1) : undefined;
  const nativeBridge = edited?.state.bridge;
  if (isObject(nativeBridge) && nativeBridge.sdkCheckpoint !== undefined) bridge.sdkCheckpoint = nativeBridge.sdkCheckpoint;
  const checkpoint: AgentWorkflowCheckpoint = {
    id: randomUUID(), phase: status === "succeeded" ? "finished" : status === "waiting" ? "waiting" : "failed", superstep, createdAt: endedAt,
    completedNodeIds: status === "succeeded" && edited === undefined ? ["agent"] : [], scheduledNodeIds: [], matchedEdgeIds: [],
    nextNodeIds: edited === undefined ? (status === "waiting" ? ["agent"] : []) : [...edited.nextNodeIds],
    state: { input: original, steps: [json(step)], bridge, ...(edited === undefined ? {} : { values: output }) }
  };
  await emit(status === "succeeded" ? "workflow.step.finished" : status === "waiting" ? "workflow.step.waiting" : "workflow.step.failed",
    { nodeId: "agent", nodeKind: "agent", step, ...superseded() });
  await emit("workflow.checkpointed", { checkpoint, ...superseded() });
  await emit(status === "succeeded" ? "workflow.finished" : status === "waiting" ? "workflow.waiting" : "workflow.failed", { output });
  return {
    id, workflowId: workflow.id, traceId, status, startedAt, endedAt, supersteps: superstep + 1, output,
    // After an unknown rollback the run's native checkpoints may be gone: the record offers none of them for a fork.
    steps: [...(from?.previousSteps ?? []), step],
    checkpoints: [...(from?.previousCheckpoints ?? []), ...(rolledBack === "unknown" ? [] : mappedCheckpoints), checkpoint]
  };
}

/** A stored LangGraph `values` or `updates` part over this many bytes of JSON is stored as a truncated marker. */
export const BRIDGE_LANGGRAPH_PART_MAX_BYTES = 256 * 1024;
/** A stored LangGraph model piece (its chunk shape and metadata) over this many bytes of JSON keeps its identity only. */
export const BRIDGE_LANGGRAPH_PIECE_MAX_BYTES = 16 * 1024;
// LangGraph's own position keys and the run, thread and checkpoint ids: config and configurable values are not stored.
const KEPT_MESSAGE_METADATA = new Set(["langgraph_node", "langgraph_step", "langgraph_path", "langgraph_triggers", "langgraph_checkpoint_ns",
  "checkpoint_ns", "tags", "run_id", "thread_id", "checkpoint_id"]);
// Response metadata that names the call. `logprobs` is shaped apart (storedLogprobs): values and positions, token text
// that the lane replaces with the redacted text, never `bytes`.
const KEPT_CHUNK = new Set(["type", "id", "name", "usage_metadata", "chunk_position", "bytes", "tool_names"]); // the last two are the metadata-only lane shape
const KEPT_TOOL_CALL_CHUNK = new Set(["type", "id", "name", "index", "args"]);
const KEPT_TOOL_CALL = new Set(["type", "id", "name", "args", "error"]);
const KEPT_RESPONSE_METADATA = new Set(["model_name", "model_provider", "finish_reason", "stop_reason", "system_fingerprint", "id"]);
/** A ToolMessage status is LangGraph's enum; any other value is dropped. */
const TOOL_STATUS = new Set(["success", "error"]);
/** `additional_kwargs` keys whose string value is model-written reasoning: kept, and redacted across pieces by the lane. */
const isReasoningKey = (key: string): boolean => ["reasoning", "thinking"].some((prefix) => key.startsWith(prefix)
  && [...key.slice(prefix.length)].every((char) => char === "_" || (char >= "a" && char <= "z")));
/** `additional_kwargs` keys that echo structured tool calls: kept, and body-redacted by the lane. */
const ECHO_KEYS = new Set(["tool_calls", "function_call"]);
/** A ToolMessage's `artifact` or text over this many bytes is replaced by a marker (`{ truncated: true }`, `content_truncated`). */
export const BRIDGE_LANGGRAPH_FIELD_MAX_BYTES = 8 * 1024;
/** Logprob entries (and alternatives per entry) a stored piece keeps. */
const MAX_LOGPROBS = 256;
const MAX_TOP_LOGPROBS = 20;

/** `text` cut to at most `maxBytes` UTF-8 bytes, backing up to a character boundary so a split multi-byte character is dropped whole, never broken. */
function cutUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1; // the first dropped byte continues a character: drop that character too
  return bytes.subarray(0, end).toString("utf8");
}

/** An own-property read: an inherited field of a hostile object is never data. */
const ownField = (value: JsonObject, key: string): JsonValue | undefined => Object.hasOwn(value, key) ? value[key] : undefined;

const jsonBytes = (value: JsonValue): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The visible run status of a kept stateless pause that expired (answered after 7 days) or was refused past the cap of 100. */
function keptPauseStatus(code: string | null | undefined): string | undefined {
  return code === "pause_expired" ? "deleted: pause_expired" : code === "stateless_pause_cap" ? "refused: stateless_pause_cap" : undefined;
}

const FREE_NAME_BYTES = 128;
const freeText = (value: unknown): value is string => typeof value === "string" && Buffer.byteLength(value, "utf8") <= FREE_NAME_BYTES;
const freeInt = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value);
const onlyKeys = (value: JsonObject, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));

/**
 * The metadata-only lane's positive allowlist for a `native` frame: mode, namespace, node names, steps, task and message
 * ids and statuses, byte lengths and tool names, each text at most 128 bytes. A frame with any other field, shape or type
 * is not stored (deny by default), so a child that sent content would still leak none of it.
 */
export function contentFreeFrame(frame: Extract<BridgeFrame, { kind: "native" }>): boolean {
  if (!frame.ns.every(freeText)) return false;
  const data = frame.data;
  if (frame.mode === "values" || frame.mode === "custom") return isObject(data) && onlyKeys(data, ["bytes"]) && freeInt(data.bytes);
  if (frame.mode === "updates") {
    return isObject(data) && onlyKeys(data, ["nodes"]) && Array.isArray(data.nodes) && data.nodes.every((node) => isObject(node) && onlyKeys(node, ["node", "bytes"])
      && freeText(node.node) && freeInt(node.bytes));
  }
  if (frame.mode === "messages") {
    const [chunk, meta] = frame.data as readonly [JsonObject, JsonObject];
    return frame.text === "" && onlyKeys(chunk, ["type", "id", "bytes", "tool_names"]) && freeText(chunk.type) && (chunk.id === undefined || freeText(chunk.id)) && freeInt(chunk.bytes)
      && Array.isArray(chunk.tool_names) && chunk.tool_names.every(freeText)
      && onlyKeys(meta, ["langgraph_node", "langgraph_step"]) && (meta.langgraph_node === undefined || freeText(meta.langgraph_node)) && (meta.langgraph_step === undefined || freeInt(meta.langgraph_step));
  }
  if (!isObject(data) || !onlyKeys(data, ["type", "step", "timestamp", "payload"]) || !isObject(data.payload)) return false;
  if (!(data.step === null || freeInt(data.step)) || !(data.timestamp === null || freeText(data.timestamp))) return false;
  const payload = data.payload, shaped = (name: unknown) => name === null || freeText(name);
  if (data.type === "checkpoint") {
    return onlyKeys(payload, ["step", "next", "tasks"]) && (payload.step === null || freeInt(payload.step)) && Array.isArray(payload.next) && payload.next.every(freeText)
      && Array.isArray(payload.tasks) && payload.tasks.every((task) => isObject(task) && onlyKeys(task, ["id", "name"]) && shaped(task.id) && shaped(task.name));
  }
  const status = ownField(payload, "status");
  return onlyKeys(payload, ["id", "name", "status"]) && shaped(payload.id) && shaped(payload.name) && (status === undefined || status === "ok" || status === "error");
}

function kept(value: JsonValue | undefined, keys: ReadonlySet<string>): JsonObject {
  const out: JsonObject = {};
  if (!isObject(value)) return out;
  for (const key of Object.keys(value)) if (keys.has(key)) out[key] = value[key]!;
  return out;
}

/** A `values` / `updates` part as it is stored: whole, or a truncated marker past the size cap. */
function storedPart(mode: string, ns: readonly string[], data: JsonValue): JsonObject {
  return jsonBytes(data) > BRIDGE_LANGGRAPH_PART_MAX_BYTES
    ? { mode, ns: [...ns], data: { truncated: true }, truncated: true } : { mode, ns: [...ns], data };
}

const jsonType = (value: JsonValue): string => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

/** `additional_kwargs`: reasoning strings and tool-call echoes by key; every other key as its name and JSON type only. */
function storedKwargs(value: JsonValue | undefined): JsonObject {
  const out: JsonObject = {};
  if (!isObject(value)) return out;
  for (const key of Object.keys(value)) {
    const item = value[key]!;
    out[key] = (isReasoningKey(key) && typeof item === "string") || ECHO_KEYS.has(key) ? item : { redacted: true, type: jsonType(item) };
  }
  return out;
}

/** List `content`: text blocks and `tool_use` input as sent; any other block carries its type (and id) only. */
function storedBlocks(value: JsonValue[]): JsonObject[] {
  return value.filter(isObject).map((block): JsonObject => {
    const type = typeof block.type === "string" ? block.type : "";
    const identity: JsonObject = { type };
    if (typeof block.id === "string") identity.id = block.id;
    if (type === "text" && typeof block.text === "string") return { ...identity, text: block.text, ...(typeof block.index === "number" ? { index: block.index } : {}) };
    if (type === "tool_use") {
      return { ...identity, ...(typeof block.name === "string" ? { name: block.name } : {}), ...(Object.hasOwn(block, "input") ? { input: block.input! } : {}),
        ...(typeof block.index === "number" ? { index: block.index } : {}) };
    }
    return identity;
  });
}

/** Logprobs as numbers and positions with the token strings the lane masks; `bytes` is never kept. */
function storedLogprobs(value: JsonValue | undefined): JsonObject | undefined {
  if (!isObject(value) || !Array.isArray(value.content)) return undefined;
  const entry = (item: JsonObject): JsonObject => { const token = ownField(item, "token"), logprob = ownField(item, "logprob");
    return { ...(typeof token === "string" ? { token } : {}), ...(typeof logprob === "number" ? { logprob } : {}) }; };
  return { content: value.content.filter(isObject).slice(0, MAX_LOGPROBS).map((item) => ({ ...entry(item),
    top_logprobs: (Array.isArray(item.top_logprobs) ? item.top_logprobs : []).filter(isObject).slice(0, MAX_TOP_LOGPROBS).map(entry) })) };
}

/** A model piece's LangGraph chunk and metadata as they are stored: the tiered fields of fi-security's ruling, within the size cap. */
function storedPiece(ns: readonly string[], chunk: JsonObject, metadata: JsonObject): JsonObject {
  const message = kept(chunk, KEPT_CHUNK);
  if (Object.hasOwn(chunk, "response_metadata")) {
    message.response_metadata = kept(chunk.response_metadata, KEPT_RESPONSE_METADATA);
    const logprobs = isObject(chunk.response_metadata) ? storedLogprobs(chunk.response_metadata.logprobs) : undefined;
    if (logprobs !== undefined) (message.response_metadata as JsonObject).logprobs = logprobs;
  }
  if (Object.hasOwn(chunk, "tool_call_chunks")) {
    message.tool_call_chunks = Array.isArray(chunk.tool_call_chunks) ? chunk.tool_call_chunks.filter(isObject).map((call) => {
      const out = kept(call, KEPT_TOOL_CALL_CHUNK);
      if (Object.hasOwn(out, "args") && typeof out.args !== "string") delete out.args;
      return out;
    }) : [];
  }
  for (const key of ["tool_calls", "invalid_tool_calls"] as const) {
    if (Array.isArray(chunk[key])) message[key] = (chunk[key] as JsonValue[]).filter(isObject).map((call) => kept(call, KEPT_TOOL_CALL));
  }
  if (Object.hasOwn(chunk, "additional_kwargs")) message.additional_kwargs = storedKwargs(chunk.additional_kwargs);
  if (Array.isArray(chunk.content)) message.content = storedBlocks(chunk.content);
  if (chunk.type === "tool") {
    if (typeof chunk.tool_call_id === "string") message.tool_call_id = chunk.tool_call_id;
    const status = ownField(chunk, "status");
    if (typeof status === "string" && TOOL_STATUS.has(status)) Object.defineProperty(message, "status", { value: status, enumerable: true, writable: true, configurable: true });
    if (Object.hasOwn(chunk, "artifact")) message.artifact = jsonBytes(chunk.artifact!) > BRIDGE_LANGGRAPH_FIELD_MAX_BYTES ? { truncated: true } : chunk.artifact!;
  }
  const piece: JsonObject = { ns: [...ns], message, metadata: kept(metadata, KEPT_MESSAGE_METADATA) };
  if (jsonBytes(piece) <= BRIDGE_LANGGRAPH_PIECE_MAX_BYTES) return piece;
  const identity: JsonObject = {};
  for (const key of ["type", "id"] as const) if (typeof chunk[key] === "string") identity[key] = chunk[key];
  const position: JsonObject = {};
  for (const key of ["langgraph_node", "langgraph_step"] as const) {
    const value = metadata[key];
    if ((typeof value === "string" && value.length <= 256) || typeof value === "number") position[key] = value;
  }
  return { ns: ns.every((part) => part.length <= 256) && ns.length <= 32 ? [...ns] : [], message: identity, metadata: position, truncated: true };
}

/** A durable edit checkpoint proves which native commit belongs to the interrupted operation. Never infer it from head. */
async function* recoverStateEdit(context: BridgeRunContext, threadId: string | null, edit: { readonly checkpointId: string; readonly checkpointNs: string } | undefined): AsyncGenerator<BridgeFrame> {
  const uncertain = () => new StudioProtocolError("invalid_run",
    "This native state edit has an uncertain outcome; Continue cannot replay update_state. Read native history before another edit.",
    409, { refusal: "bridge_state_edit_uncertain" });
  if (threadId === null || edit === undefined) throw uncertain();
  const { checkpointId, checkpointNs } = edit;
  // A subgraph edit committed in its own namespace: read that namespace's history (read-only), never the root's.
  const history = await context.client.history(context.entry.id, threadId, 100, undefined, checkpointNs === "" ? undefined : checkpointNs);
  if (history.status === "busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy; state edit recovery did not execute", 409,
    { refusal: "bridge_thread_busy_before_execution" });
  if (history.status !== "ok") throw uncertain();
  const committed = history.checkpoints.find(item => item.checkpoint_id === checkpointId && item.checkpoint_ns === checkpointNs);
  if (committed === undefined) throw uncertain();
  yield { kind: "checkpoint", checkpointId: committed.checkpoint_id, next: committed.next };
  yield { kind: "final", output: committed.values };
}

/** The native root checkpoint id, only when its entry and thread match the run being forked. Never infer latest. */
export function bridgeReplayCheckpointId(checkpoint: Pick<AgentWorkflowCheckpoint, "state">, entryId: string, threadId: unknown): string | undefined {
  const bridge = checkpoint.state.bridge;
  if (!isObject(bridge) || bridge.entryId !== entryId || !isObject(bridge.sdkCheckpoint)) return undefined;
  const sdk = bridge.sdkCheckpoint;
  return typeof threadId === "string" && threadId !== "" && sdk.threadId === threadId && sdk.checkpointNs === ""
    && typeof sdk.checkpointId === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(sdk.checkpointId) ? sdk.checkpointId : undefined;
}

/**
 * The native checkpoint a recorded state edit committed, in the root (`checkpointNs` "") or in one subgraph's own namespace,
 * only when its entry and thread match the run. Edit recovery reads it back; replay and fork stay root-only
 * ({@link bridgeReplayCheckpointId}).
 */
export function bridgeEditCheckpoint(checkpoint: Pick<AgentWorkflowCheckpoint, "state">, entryId: string, threadId: unknown): { readonly checkpointId: string; readonly checkpointNs: string } | undefined {
  const bridge = checkpoint.state.bridge;
  if (!isObject(bridge) || bridge.entryId !== entryId || !isObject(bridge.sdkCheckpoint)) return undefined;
  const sdk = bridge.sdkCheckpoint;
  return typeof threadId === "string" && threadId !== "" && sdk.threadId === threadId && typeof sdk.checkpointNs === "string" && isCheckpointNamespace(sdk.checkpointNs)
    && typeof sdk.checkpointId === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(sdk.checkpointId) ? { checkpointId: sdk.checkpointId, checkpointNs: sdk.checkpointNs } : undefined;
}

/** W3C trace context for a run: version 00, the run's trace id, a new parent span id, sampled. */
export function traceparentOf(traceId: string): string {
  return `00-${traceId.split("-").join("").toLowerCase()}-${randomBytes(8).toString("hex")}-01`;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function json(value: unknown): JsonValue {
  return value === undefined ? null : JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** Caller langgraph_auth_* keys (langgraph_auth_user and its derived keys): dropped; only the server's serverAuthUser sets them. */
const LANGGRAPH_AUTH_PREFIX = "langgraph_auth_";

function withoutLangGraphAuthUser(value: JsonObject): JsonObject {
  return Object.keys(value).some(key => key.startsWith(LANGGRAPH_AUTH_PREFIX))
    ? Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith(LANGGRAPH_AUTH_PREFIX))) as JsonObject : value;
}

/**
 * A LangGraph run's input without caller auth-user keys, and the live request's verified user. Only a non-explicit LangGraph
 * entry gets the user, as the bridge accepts it (rsi #5569 sdks/python/omega_bridge/bootstrap.py:156, `not explicit and
 * framework == "langgraph"`); an explicit (callable) entry describes no framework (bootstrap.py:71-73), so it gets none.
 */
function langGraphAuthUserFields(entry: BridgeDescribedEntry, input: JsonValue, options: BridgeRunOptions): Partial<BridgeRunRequest> {
  if (entry.framework !== "langgraph") return {};
  const user = Object.hasOwn(options, "studioServerAuthUser") ? options.studioServerAuthUser : undefined;
  return { ...(isObject(input) ? { input: withoutLangGraphAuthUser(input) } : {}), ...(user === undefined ? {} : { serverAuthUser: user }) };
}
