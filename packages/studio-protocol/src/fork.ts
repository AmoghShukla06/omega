// Time travel over `/studio/v1`: one concern. `POST /studio/v1/runs/{runId}/fork` starts a NEW run from one of a run's
// checkpoints on the same thread, and never touches the run it came from: a replay (no patch) runs the steps after the
// checkpoint again; a fork first edits the output of a node that finished in that step (JSON Pointers inside that
// output), then routes again, so what runs next is what the edited output selects. `?dryRun=1` answers the plan and
// creates nothing. Each new run records where it came from (its lineage: parent run and checkpoint, root, fork or
// replay, the nodes edited and inherited); `POST /studio/v1/threads/{threadId}/copy` makes an independent copy of a
// thread and its runs. Nothing here imports Node or `@omega/core` at runtime.

import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { parseStudioBreakpoints, type StudioBreakpoints } from "./breakpoints.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, isJsonValue, type JsonObject, type JsonValue } from "./json.js";
import type { StudioRunState } from "./history.js";
import { parseStudioPresetRef, type StudioPresetRef, type StudioRunPreset } from "./presets.js";
import type { StudioRunView } from "./thread.js";
import type { StudioForkLoopPlan } from "./loops.js";

/** How a run came to be from another: a fork (edited), a replay (as it was) or a thread copy. */
export type StudioRunRelation = "fork" | "replay" | "copy";
/** Supported lineage relationships between a new run and its parent. */
export const STUDIO_RUN_RELATIONS: readonly StudioRunRelation[] = ["fork", "replay", "copy"];

/** A JSON Pointer edit inside the output of a node completed at the fork checkpoint. */
export interface StudioForkPatchOperation {
  readonly nodeId: string;
  readonly op: "replace" | "add" | "remove";
  /** A JSON Pointer inside the node's output; `""` replaces the whole output. */
  readonly path: string;
  readonly value?: JsonValue;
}

/** Ordered reducer contributions to declared shared channels. */
export interface StudioForkStatePatchOperation {
  /** A shared state channel the workflow declares. */
  readonly channel: string;
  /** The contribution, folded in by that channel's reducer; not a replacement of the aggregate. */
  readonly update: JsonValue;
}

/** Additive envelope; a legacy patch array still edits node outputs only. */
export interface StudioForkPatch {
  /** JSON Pointer edits to the outputs of nodes completed at the checkpoint. */
  readonly nodes?: readonly StudioForkPatchOperation[];
  /** Applied in list order, including repeated channels. */
  readonly state?: readonly StudioForkStatePatchOperation[];
}

/** A checkpoint replay or output/state-edit fork request, optionally changing settings or acknowledging code drift. */
export interface StudioForkRequest {
  /** A checkpoint of the run: after a step for a fork; initial, after a step, waiting or failed for a replay. */
  readonly checkpointId: string;
  /** Empty or absent: a replay. */
  readonly patch?: readonly StudioForkPatchOperation[] | StudioForkPatch;
  /** Why, in a few words; kept in the receipt and the lineage. */
  readonly reason?: string;
  /** "Run with the current code": required when the entry's code changed since the run (409 otherwise). */
  readonly acknowledgeDrift?: boolean;
  /**
   * On only when `true`: run a workflow graph that changed since the checkpoint was written. Independent of
   * `acknowledgeDrift`. Absent or `false`: a changed graph is refused (409).
   */
  readonly allowGraphChange?: boolean;
  /**
   * On only when `true`: run from a checkpoint written before graph fingerprints, unchecked. Independent of
   * `acknowledgeDrift`. Absent or `false`: such a checkpoint is refused (409).
   */
  readonly allowUnfingerprintedCheckpoint?: boolean;
  /** A child step's path (`["research"]`): forks start at the parent level, so any is refused (422 fork_child_level). */
  readonly ns?: readonly string[];
  /**
   * Run the new run with this setting (a run preset of the entry, presets.ts: a preset version) in place of the one the
   * parent ran with; null runs the agents as written. Absent: the parent's setting, as every fork and replay keeps it.
   * Used by "Rerun from this step" with other settings (the gear, and Try this call's tried setting); the plan's
   * `settings` says what changes.
   */
  readonly preset?: StudioPresetRef | null;
  /**
   * Bridge entries of Python LangGraph only, with `patch.state` edits: the native node the edit is written as
   * (LangGraph's `as_node`). Absent: the SDK infers it, and native LangGraph refuses when the choice is ambiguous.
   */
  readonly asNode?: string;
  /**
   * Bridge entries of Python LangGraph with a declared `checkpointer=True` subgraph only: the subgraph checkpoint namespace
   * (`node:task`, as in LangGraph's `checkpoint_ns`) that `checkpointId` belongs to. `checkpointId` is then that subgraph
   * checkpoint's own native id, as read from the thread's subgraph checkpoint list. Absent: a root checkpoint.
   */
  readonly checkpointNs?: string;
  /** Nodes of the top-level workflow to pause before or after when this fork or replay executes. */
  readonly breakpoints?: StudioBreakpoints;
}

/** What a rerun with other settings changes (present on a plan only when the request named `preset`). */
export interface StudioForkSettings {
  /** The setting the new run runs with; null: the agents as written. */
  readonly preset: StudioRunPreset | null;
  /** The setting the run it came from ran with; null: as written. */
  readonly was: StudioRunPreset | null;
  /** Agent nodes that run again with settings other than the ones they had in the run it came from. */
  readonly changedNodeIds: readonly string[];
}

/** A decision a fork keeps or asks again. */
export interface StudioForkDecision {
  /** The approval, wait or handoff gate it answers; null for a key no node names. */
  readonly nodeId: string | null;
  readonly bag: "workflowApprovals" | "workflowResumes";
  readonly key: string;
}

/** What a fork or replay will do, from the server's dry run: the lines the preview shows. */
export interface StudioForkPlan {
  readonly kind: "fork" | "replay";
  readonly runId: string;
  readonly checkpointId: string;
  /** The step as the strip numbers it (1 is the first); 0 = replay from the workflow input (the pre-execution boundary). */
  readonly step: number;
  readonly editedNodeIds: readonly string[];
  /** Taken as they were from the parent (finished at or before the checkpoint). */
  readonly inheritedNodeIds: readonly string[];
  readonly reroute: { readonly removedEdgeIds: readonly string[]; readonly addedEdgeIds: readonly string[] };
  /** What runs first now, and what ran first after the checkpoint in the parent. */
  readonly frontier: readonly string[];
  readonly wasFrontier: readonly string[];
  readonly willRun: readonly string[];
  readonly nowUnreachable: readonly string[];
  readonly inheritedDecisions: readonly StudioForkDecision[];
  /** Decisions the parent made for gates that run again: they ask again. */
  readonly droppedDecisions: readonly StudioForkDecision[];
  /** The entry's code compared with what the run executed: `warn` needs `acknowledgeDrift` (the plan says why). */
  readonly drift: { readonly status: "ok" | "warn"; readonly reason: string | null; readonly nodeIds: readonly string[]; readonly acknowledged: boolean };
  /** What a fork cannot undo (said in every preview). */
  readonly notRewound: readonly string[];
  /** Only when the request named `preset`: the setting the new run runs with and the agent nodes it changes. */
  readonly settings?: StudioForkSettings;
  /** For a graph with loop edges: each loop at the new run's start, and how many more passes may run (loops.ts). */
  readonly loops?: readonly StudioForkLoopPlan[];
  /** Present when the run uses a workflow graph that changed since the checkpoint, accepted through `allowGraphChange`. */
  readonly graphChange?: { readonly warning: string };
  /** Present when the request carried breakpoints that apply to steps this fork or replay can run. */
  readonly breakpoints?: StudioBreakpoints;
}

/** The dry-run response describing a fork or replay without creating a run. */
export interface StudioForkPreview {
  readonly plan: StudioForkPlan;
}

/** A started fork or replay: the new run (on the parent's thread) and the plan it ran. */
export interface StudioForkResult {
  readonly run: StudioRunView;
  readonly plan: StudioForkPlan;
}

/** Where a run came from; null on a run started from its entry. */
export interface StudioRunLineage {
  readonly relation: StudioRunRelation;
  readonly parentRunId: string;
  /**
   * The parent's checkpoint it started from, and its step as the strip numbers it. Both null on a copy, and on a
   * "Run again" (`POST /runs/{id}/rerun`: a replay from the turn's own input, so every step is the new run's own).
   */
  readonly parentCheckpointId: string | null;
  /** 0 = replay from the workflow input (the pre-execution boundary); null when no checkpoint was selected. */
  readonly parentStep: number | null;
  /** The first run of the chain. */
  readonly rootRunId: string;
  readonly editedNodeIds: readonly string[];
  readonly inheritedNodeIds: readonly string[];
  readonly reason: string | null;
  readonly createdAt: string;
}

/** `POST /studio/v1/threads/{threadId}/copy`: the copy, with each copied run's id and the id it was copied from. */
export interface StudioThreadCopyRequest {
  readonly name?: string;
  /**
   * Bridge threads only: fork instead of copy. The new thread holds only the runs on the ancestry of this checkpoint (a checkpoint of one of
   * the thread's own runs), as of that checkpoint. A thread that cannot fork natively, or a checkpoint that is not one of its runs', is refused.
   */
  readonly checkpointId?: string;
}

/** The warning a plan carries when the run uses a workflow graph that changed since the checkpoint and `allowGraphChange` is true. */
export const STUDIO_GRAPH_CHANGE_WARNING = "This run uses a workflow graph that changed since the checkpoint because allowGraphChange is true.";

/** Effects a fork or replay does not undo, displayed in every preview. */
export const STUDIO_NOT_REWOUND = ["sandbox files", "outside services", "memory", "model sampling"] as const;

/** Shape only; whether the checkpoint and patch fit the run is the planner's check. */
export function parseStudioForkRequest(value: unknown): StudioForkRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  if (!isJsonObject(value)) throw new StudioProtocolError("invalid_request", "fork request must be a JSON object", 400);
  const unknown = Object.keys(value).find((key) => !["checkpointId", "patch", "reason", "acknowledgeDrift", "allowGraphChange", "allowUnfingerprintedCheckpoint", "ns", "preset", "asNode", "checkpointNs", "breakpoints"].includes(key));
  if (unknown !== undefined) throw new StudioProtocolError("invalid_request", `fork request cannot set ${unknown}`, 400, { field: unknown });
  const checkpointId = ownField(value, "checkpointId"), reason = ownField(value, "reason");
  const acknowledgeDrift = ownField(value, "acknowledgeDrift"), ns = ownField(value, "ns");
  const preset = ownField(value, "preset"), patch = ownField(value, "patch"), asNode = ownField(value, "asNode");
  const checkpointNs = ownField(value, "checkpointNs");
  const rawBreakpoints = ownField(value, "breakpoints");
  const allowGraphChange = ownField(value, "allowGraphChange"), allowUnfingerprintedCheckpoint = ownField(value, "allowUnfingerprintedCheckpoint");
  for (const [field, flag] of [["allowGraphChange", allowGraphChange], ["allowUnfingerprintedCheckpoint", allowUnfingerprintedCheckpoint]] as const) {
    if (flag !== undefined && typeof flag !== "boolean") {
      throw new StudioProtocolError("invalid_request", `fork request ${field} must be true or false`, 400, { field });
    }
  }
  if (asNode !== undefined && (typeof asNode !== "string" || asNode.trim() === "" || asNode.length > 200)) {
    throw new StudioProtocolError("invalid_request", "fork request asNode must be a non-empty node name", 400, { field: "asNode" });
  }
  if (checkpointNs !== undefined && (typeof checkpointNs !== "string" || checkpointNs === "" || checkpointNs.length > 1024)) {
    throw new StudioProtocolError("invalid_request", "fork request checkpointNs must be a string of 1 to 1024 characters", 400, { field: "checkpointNs" });
  }
  if (typeof checkpointId !== "string" || checkpointId.trim() === "") {
    throw new StudioProtocolError("invalid_request", "fork request checkpointId must be a non-empty string", 400, { field: "checkpointId" });
  }
  if (reason !== undefined && (typeof reason !== "string" || reason.length > 500)) {
    throw new StudioProtocolError("invalid_request", "fork request reason must be a string of at most 500 characters", 400, { field: "reason" });
  }
  if (acknowledgeDrift !== undefined && typeof acknowledgeDrift !== "boolean") {
    throw new StudioProtocolError("invalid_request", "fork request acknowledgeDrift must be a boolean", 400, { field: "acknowledgeDrift" });
  }
  if (ns !== undefined && (!Array.isArray(ns) || !ns.every((item) => typeof item === "string" && item !== ""))) {
    throw new StudioProtocolError("invalid_request", "fork request ns must be a list of node ids", 400, { field: "ns" });
  }
  if (preset !== undefined) parseStudioPresetRef(preset);
  if (patch !== undefined) assertPatch(patch);
  const breakpoints = rawBreakpoints === undefined ? undefined : parseStudioBreakpoints(rawBreakpoints);
  // Downstream consumers may use ordinary property reads. Preserve only validated own fields,
  // with no prototype from which an absent optional field could acquire a value later.
  return Object.assign(Object.create(null), {
    checkpointId,
    ...(patch === undefined ? {} : { patch }),
    ...(reason === undefined ? {} : { reason }),
    ...(acknowledgeDrift === undefined ? {} : { acknowledgeDrift }),
    ...(allowGraphChange === undefined ? {} : { allowGraphChange }),
    ...(allowUnfingerprintedCheckpoint === undefined ? {} : { allowUnfingerprintedCheckpoint }),
    ...(ns === undefined ? {} : { ns }),
    ...(preset === undefined ? {} : { preset }),
    ...(asNode === undefined ? {} : { asNode }),
    ...(checkpointNs === undefined ? {} : { checkpointNs }),
    ...(breakpoints === undefined ? {} : { breakpoints })
  }) as StudioForkRequest;
}

function assertPatch(patch: unknown): void {
  const bad = (message: string) => new StudioProtocolError("invalid_request", message, 400, { field: "patch" });
  if (Array.isArray(patch)) {
    if (patch.length > 100) throw bad("fork request patch must have at most 100 operations");
    patch.forEach(assertOperation);
    return;
  }
  if (!isJsonObject(patch) || Object.keys(patch).some((key) => key !== "nodes" && key !== "state")) {
    throw bad("fork request patch must be an operation list or {nodes, state}");
  }
  const nodes = ownField(patch, "nodes"), state = ownField(patch, "state");
  if ((nodes !== undefined && !Array.isArray(nodes)) || (state !== undefined && !Array.isArray(state))) {
    throw bad("fork request patch nodes and state must be operation lists");
  }
  if ((nodes?.length ?? 0) + (state?.length ?? 0) > 100) throw bad("fork request patch must have at most 100 operations");
  nodes?.forEach(assertOperation);
  state?.forEach((operation, index) => {
    if (!isJsonObject(operation) || Object.keys(operation).some((key) => key !== "channel" && key !== "update")) {
      throw bad(`patch.state[${index}] must be {channel, update}`);
    }
    const channel = ownField(operation, "channel"), update = ownField(operation, "update");
    if (typeof channel !== "string" || update === undefined || !isJsonValue(update)) {
      throw bad(`patch.state[${index}] must name a channel and a JSON update`);
    }
  });
}

// This protocol is browser-safe and cannot import core's Node-specific internal helper.
function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function assertOperation(op: unknown, index: number): void {
  const field = `patch[${index}]`;
  const bad = (message: string) => new StudioProtocolError("invalid_request", `${field} ${message}`, 400, { field });
  if (!isJsonObject(op) || Object.keys(op).some((key) => !["nodeId", "op", "path", "value"].includes(key))) throw bad("must be {nodeId, op, path, value}");
  const nodeId = ownField(op, "nodeId"), kind = ownField(op, "op"), path = ownField(op, "path"), value = ownField(op, "value");
  if (typeof nodeId !== "string" || nodeId === "") throw bad("nodeId must be a node id");
  if (kind !== "replace" && kind !== "add" && kind !== "remove") throw bad("op must be replace, add or remove");
  if (typeof path !== "string" || (path !== "" && !path.startsWith("/"))) throw bad("path must be a JSON Pointer (\"\" or starting with /)");
  if (kind !== "remove" && (value === undefined || !isJsonValue(value))) throw bad("value must be JSON");
  if (kind === "remove" && value !== undefined) throw bad("remove takes no value");
}

/** Shape only. */
export function parseStudioThreadCopyRequest(value: unknown): StudioThreadCopyRequest {
  if (value === undefined || value === null) return {};
  if (!isJsonObject(value) || Object.keys(value).some((key) => key !== "name" && key !== "checkpointId")) {
    throw new StudioProtocolError("invalid_request", "thread copy request may only set name and checkpointId", 400);
  }
  if (value.checkpointId !== undefined && (typeof value.checkpointId !== "string" || !/^[\x20-\x7e]{1,200}$/.test(value.checkpointId))) {
    throw new StudioProtocolError("invalid_request", "thread copy checkpointId must be a printable single-line string of at most 200 characters", 400, { field: "checkpointId" });
  }
  if (value.name !== undefined && (typeof value.name !== "string" || value.name.trim() === "" || value.name.length > 200)) {
    throw new StudioProtocolError("invalid_request", "thread copy name must be a non-empty string of at most 200 characters", 400, { field: "name" });
  }
  return value as unknown as StudioThreadCopyRequest;
}

/**
 * `POST /studio/v1/threads/{threadId}/state` (LangGraph's update_state): write `values` as a node's output at a checkpoint
 * of the thread's newest run. The write is a NEW run on the thread, a fork that executes nothing: it stops paused at the
 * edited checkpoint, and Continue runs on from it. GET state, history and Continue see the values; a new turn with fresh
 * input starts from the conversation session, not from the edited checkpoint.
 */
export interface StudioThreadStateUpdate {
  /**
   * Declared channel keys contribute through their reducer; other keys add to the node output. At least one key. Left out
   * only when `asNode` is named and `checkpointNs` is not: the node's own output at the checkpoint is written back as it
   * is (a new checkpoint that advances the state as that node, with the same values). `values: {}` stays refused.
   */
  readonly values?: JsonObject;
  /** The node the values are written as: default, the one node that finished at the checkpoint. */
  readonly asNode?: string;
  /** A checkpoint of the newest run: default, its newest after-step checkpoint with a next step (where `asNode` finished). */
  readonly checkpointId?: string;
  /**
   * Bridge entries of Python LangGraph: the subgraph checkpoint namespace (`node:task`, as in LangGraph's
   * `checkpoint_ns`) to write in, with `asNode` a node of that subgraph. The thread's root head does not advance and
   * the next resume continues the subgraph from the written state. A namespace the thread does not currently hold is refused (422).
   * Native workflows: a direct child's namespace (the parent node that runs it): the values are written into that child at
   * `checkpointId`, one of its checkpoints, as a new run of the parent that resumes the child from the edit. Without `checkpointId`
   * the write lands on the newest writable checkpoint of the namespace, as LangGraph's update_state does (404 when it has none;
   * a map's items need `checkpointId` to pick one, 400).
   */
  readonly checkpointNs?: string;
  readonly reason?: string;
  readonly acknowledgeDrift?: boolean;
  /** On only when `true`: run a workflow graph that changed since the checkpoint. Independent of `acknowledgeDrift`. */
  readonly allowGraphChange?: boolean;
  /** On only when `true`: run from a checkpoint written before graph fingerprints. Independent of `acknowledgeDrift`. */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

/** The written state: the new paused run, the fork plan it holds, and its state (the values, and `next` still to run). */
export interface StudioThreadStateUpdateResult {
  readonly run: StudioRunView;
  readonly plan: StudioForkPlan;
  readonly state: StudioRunState;
}

/** Shape only; whether the checkpoint and node fit the run is the fork planner's check. */
export function parseStudioThreadStateUpdate(value: unknown): StudioThreadStateUpdate {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  const bad = (field: string, message: string) => new StudioProtocolError("invalid_request", `state update ${field} ${message}`, 400, { field });
  if (!isJsonObject(value)) throw new StudioProtocolError("invalid_request", "state update must be a JSON object", 400);
  const unknown = Object.keys(value).find((key) => !["values", "asNode", "checkpointId", "checkpointNs", "reason", "acknowledgeDrift", "allowGraphChange", "allowUnfingerprintedCheckpoint"].includes(key));
  if (unknown !== undefined) throw bad(unknown, "is not a field it takes");
  const values = ownField(value, "values"), reason = ownField(value, "reason"), acknowledgeDrift = ownField(value, "acknowledgeDrift");
  for (const field of ["asNode", "checkpointId", "checkpointNs"] as const) {
    const text = ownField(value, field);
    if (text !== undefined && (typeof text !== "string" || text === "")) throw bad(field, "must be a non-empty string");
  }
  const namespace = ownField(value, "checkpointNs");
  // `values` may be left out only when `asNode` names the node (its own output is written back) and no namespace is named.
  const withoutValues = !Object.hasOwn(value, "values") && typeof ownField(value, "asNode") === "string" && namespace === undefined;
  if (!withoutValues && (!isJsonObject(values) || Object.keys(values).length === 0 || Object.keys(values).length > 100)) {
    throw bad("values", "must be an object of 1 to 100 keys, or left out when only asNode is named (and no checkpointNs)");
  }
  if (typeof namespace === "string" && namespace.length > 1024) throw bad("checkpointNs", "must be at most 1024 characters");
  if (reason !== undefined && (typeof reason !== "string" || reason.length > 500)) throw bad("reason", "must be at most 500 characters");
  if (acknowledgeDrift !== undefined && typeof acknowledgeDrift !== "boolean") throw bad("acknowledgeDrift", "must be a boolean");
  for (const field of ["allowGraphChange", "allowUnfingerprintedCheckpoint"] as const) {
    const flag = ownField(value, field);
    if (flag !== undefined && typeof flag !== "boolean") throw bad(field, "must be true or false");
  }
  return value as unknown as StudioThreadStateUpdate;
}

/** One update of a seed superstep: `values`, or a Command (`command`), written as `asNode`. Exactly one of values and command. */
export interface StudioThreadSeedUpdate {
  readonly values?: JsonObject;
  readonly command?: JsonObject;
  readonly asNode: string;
}
/** One seed superstep: 1 to `STUDIO_THREAD_SEED_UPDATES_MAX` updates, applied in order and written as one native checkpoint. */
export interface StudioThreadSeedSuperstep { readonly updates: readonly StudioThreadSeedUpdate[] }

/**
 * `POST /studio/v1/threads/{threadId}/seed` (LangGraph's threads.create `supersteps`): write a Python LangGraph bridge thread's first
 * native state before any run. Each superstep is one native checkpoint; its updates are applied in order. No node executes and no
 * Omega run is created, so the thread still has no run afterwards. Only a thread with no run on an entry that proves native update_state.
 */
export interface StudioThreadSeedRequest { readonly supersteps: readonly StudioThreadSeedSuperstep[] }

/** The most supersteps one seed request may carry; `parseStudioThreadSeedRequest` refuses more with 422 invalid_request. */
export const STUDIO_THREAD_SEED_SUPERSTEPS_MAX = 256;
/** The most updates one seed superstep may carry; `parseStudioThreadSeedRequest` refuses more with 422 invalid_request. */
export const STUDIO_THREAD_SEED_UPDATES_MAX = 128;

/** Shape only (every refusal is 422 invalid_request, as the seed seam's own checks answer); whether the entry can seed is the route's check. */
export function parseStudioThreadSeedRequest(value: unknown): StudioThreadSeedRequest {
  const bad = (message: string) => new StudioProtocolError("invalid_request", `thread seed ${message}`, 422);
  if (!isJsonObject(value)) throw bad("must be a JSON object");
  if (Object.keys(value).some((key) => key !== "supersteps")) throw bad("takes only supersteps");
  const supersteps = ownField(value, "supersteps");
  if (!Array.isArray(supersteps) || supersteps.length < 1 || supersteps.length > STUDIO_THREAD_SEED_SUPERSTEPS_MAX) {
    throw bad(`supersteps must be an array of 1 to ${String(STUDIO_THREAD_SEED_SUPERSTEPS_MAX)} supersteps`);
  }
  for (const step of supersteps) {
    if (!isJsonObject(step) || Object.keys(step).some((key) => key !== "updates")) throw bad("each superstep is an object with only updates");
    const updates = ownField(step, "updates");
    if (!Array.isArray(updates) || updates.length < 1 || updates.length > STUDIO_THREAD_SEED_UPDATES_MAX) {
      throw bad(`each superstep has 1 to ${String(STUDIO_THREAD_SEED_UPDATES_MAX)} updates`);
    }
    for (const update of updates) {
      if (!isJsonObject(update) || Object.keys(update).some((key) => !["values", "command", "asNode"].includes(key))) throw bad("each update takes only values, command and asNode");
      const asNode = ownField(update, "asNode"), values = ownField(update, "values"), command = ownField(update, "command");
      if (typeof asNode !== "string" || asNode === "") throw bad("each update names asNode");
      if ((values === undefined) === (command === undefined)) throw bad("each update has either values or a command");
      if ((values !== undefined && !isJsonObject(values)) || (command !== undefined && !isJsonObject(command))) throw bad("values and command are objects");
    }
  }
  return value as unknown as StudioThreadSeedRequest;
}

/** One checkpoint of a declared subgraph that belongs to a root checkpoint's step (Python LangGraph bridge entries). */
export interface StudioSubgraphCheckpoint {
  /** The native subgraph checkpoint id (opaque). Send it as a fork's `checkpointId` with `checkpointNs`. */
  readonly checkpointId: string;
  /** The raw LangGraph checkpoint namespace (opaque to the UI). Send it as a fork's `checkpointNs`. */
  readonly checkpointNs: string;
  /** The Studio namespace segments, `name[k]`, as live status builds them. */
  readonly ns: readonly string[];
  /** The graph group id: the segment names joined by STUDIO_GRAPH_NAMESPACE_SEPARATOR. */
  readonly group: string;
  /** The subgraph node in the root graph. */
  readonly nodeId: string;
  readonly createdAt: string;
  /** The nodes next to run inside the subgraph. */
  readonly next: readonly string[];
}

/** `GET /studio/v1/threads/{threadId}/checkpoints/{checkpointId}/subgraphs`: newest first, at most 64, then `truncated`. */
export interface StudioSubgraphCheckpoints {
  readonly items: readonly StudioSubgraphCheckpoint[];
  readonly truncated: boolean;
}

export const STUDIO_SUBGRAPH_CHECKPOINTS_LIMIT = 64 as const;

/** Shape only: the response body of the subgraph checkpoint list, exactly as the schema says. */
export function parseStudioSubgraphCheckpoints(value: unknown): StudioSubgraphCheckpoints {
  const bad = (message: string) => new StudioProtocolError("invalid_request", `subgraph checkpoints ${message}`, 400);
  if (!isJsonObject(value)) throw bad("must be a JSON object");
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("items") || !keys.includes("truncated")) throw bad("must have exactly items and truncated");
  const items = ownField(value, "items"), truncated = ownField(value, "truncated");
  if (typeof truncated !== "boolean") throw bad("truncated must be a boolean");
  if (!Array.isArray(items) || items.length > STUDIO_SUBGRAPH_CHECKPOINTS_LIMIT) throw bad(`items must be a list of at most ${STUDIO_SUBGRAPH_CHECKPOINTS_LIMIT}`);
  const text = (field: unknown) => typeof field === "string" && field !== "";
  const names = (field: unknown, least: number) => Array.isArray(field) && field.length >= least && field.every(text);
  for (const entry of items) {
    if (!isJsonObject(entry)) throw bad("items must be objects");
    const expected = ["checkpointId", "checkpointNs", "ns", "group", "nodeId", "createdAt", "next"];
    const own = Object.keys(entry);
    if (own.length !== expected.length || !expected.every((key) => own.includes(key))) throw bad("items must have exactly their fields");
    if (!["checkpointId", "checkpointNs", "group", "nodeId", "createdAt"].every((key) => text(ownField(entry, key))) ||
      !names(ownField(entry, "ns"), 1) || !names(ownField(entry, "next"), 0)) throw bad("items have a malformed field");
  }
  return value as unknown as StudioSubgraphCheckpoints;
}
