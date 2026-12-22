// What a fork or replay of a run will do: one concern, reads only. The parent run is read as `/studio/v1` reports it
// (its steps and checkpoints) with the graph and input it executed (core's record, else Studio's index row). The
// entry's declarations now are checked first: a checkpoint relying on a node that no longer exists is refused (409
// checkpoint_not_forkable, naming it), and a changed declaration needs "Run with the current code" (409
// drift_not_acknowledged) before the new run executes it. A change inside a function is not a declaration: the new run
// executes the code as it is now, as every fork and replay does. Then core's pure planner (`planWorkflowFork`) decides the rest; its refusals become
// 422s naming the step or node to use instead. A fork or replay is a person's run, never a row of the experiment its
// parent was: the parent's `studioExperiment` tag (the experiment runner's alone) is left out of the new run's input,
// so its tool calls ask first as any person's do (a test's run approves them all: tool-approvals/registry.ts). The
// rest of the parent's metadata stays: its settings (`studioPreset`, `configurable`) and the decisions core carries over,
// unless the request names a `preset`: then the new run runs with that setting instead (fork-settings.ts, the one path
// for "Rerun from this step" with other settings, from the gear and from Try this call alike), and the plan's `settings`
// names the agent nodes it changes. The parent's server-written setting keys give way to that setting's, resolved as a
// run start resolves them (presets/resolve.ts). The named setting stands alone, so whoever names one carries what should
// stay: Try this call writes the setting the parent ran with plus what was tried (`studioTriedSettingConfig`, from
// `GET .../calls/{callId}/try`).

import {
  planWorkflowFork, planWorkflowForkAsync, WorkflowForkError, WorkflowGraphChangedError, type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type JsonObject, type WorkflowForkPlan
} from "@omega/core";
import {
  isJsonObject, STUDIO_EXPERIMENT_METADATA_KEY, STUDIO_GRAPH_CHANGE_WARNING, STUDIO_NOT_REWOUND, StudioProtocolError, studioPresetRunOf, type StudioBreakpoints, type StudioForkPlan, type StudioForkRequest, type StudioRunView
} from "@omega/studio-protocol";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import type { IncomingMessage } from "node:http";
import { assertLiveBreakpoints } from "../breakpoints/live-breakpoints.js";
import { ownField } from "../own-fields.js";
import { computeRunDrift } from "../drift/compare.js";
import { studioForkSettings } from "./fork-settings.js";
import { studioPresetReadable, type StudioPresetDecision } from "../presets/decision.js";
import { planBridgeFork } from "./bridge-fork-plan.js";
import { resolveSubgraphFork } from "./subgraph-checkpoints.js";
import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioServerState } from "../routes/route.js";
import { readPlanningRunView } from "../threads/run-views.js";

/** A planned fork or replay, ready to start: the core plan, its public form, and where the new run goes. */
export interface StudioPlannedFork {
  readonly parent: StudioRunView;
  readonly entryId: string;
  readonly threadId: string | null;
  readonly execution: StudioExecutionContext;
  readonly core: WorkflowForkPlan;
  readonly plan: StudioForkPlan;
  /** The request's allowUnfingerprintedCheckpoint, carried only when it is true: the run starts from a checkpoint written before graph fingerprints. */
  readonly allowUnfingerprintedCheckpoint?: true;
  /** Validated breakpoints requested for the forked/replayed run. */
  readonly breakpoints?: StudioBreakpoints;
}

/** Who accepted a changed graph: Studio's page (the request has an origin header) or a caller holding the token. */
export function graphChangeActor(req: IncomingMessage): "studio_page" | "studio_token" {
  return typeof req.headers.origin === "string" ? "studio_page" : "studio_token";
}

/** The marker a run started under an accepted changed graph carries in its input metadata; a fork of it starts without it. */
const GRAPH_CHANGE_ACCEPTED_KEY = "graphChangeAccepted";

const STATUS: Partial<Record<WorkflowForkError["code"], number>> = { checkpoint_not_forkable: 409 };

/** One direct child of the run to fork instead of the run itself: the parent node, the map item, and the parent checkpoint that recorded it. */
export interface StudioChildForkTarget {
  readonly nodeId: string;
  readonly itemIndex?: number;
  readonly parentCheckpointId: string;
  /** The next child down, inside this one: a write below a direct child names each level. */
  readonly child?: StudioChildForkTarget;
}

/**
 * Plans a fork or replay of `runId` (404 when no store knows it). Throws a StudioProtocolError when it cannot. With
 * `child`, `request.checkpointId` is one of that child's checkpoints and core plans the child fork (the state route's
 * write into a subgraph); drift is checked at the parent checkpoint that recorded the child.
 */
export async function planStudioFork(
  state: StudioServerState, runId: string, request: StudioForkRequest, child?: StudioChildForkTarget, scope?: Readonly<Record<string, string>>,
  by: "studio_page" | "studio_token" = "studio_token", decisions?: readonly StudioPresetDecision[]
): Promise<StudioPlannedFork> {
  const parent = await readPlanningRunView(state, runId);
  const entryId = parent.entryId;
  if (entryId === null) {
    throw new StudioProtocolError("checkpoint_not_forkable", `Can't fork: Studio does not know which entry run ${runId} belongs to`, 409, { runId });
  }
  if (state.entries.get(entryId)?.kind === "omega-agent") {
    throw new StudioProtocolError("checkpoint_not_forkable", "Omega Agents sessions are append-only; start a new thread instead", 409, { runId });
  }
  // Native replay is opt-in per entry; the default bridge contract remains append-only.
  const bridge = state.entries.get(entryId)?.kind === BRIDGE_ENTRY_KIND;
  if (bridge && state.entries.get(entryId)?.body?.workflow?.metadata?.bridgeCheckpointReplay !== "idle-root-sdk-v1") {
    throw new StudioProtocolError("checkpoint_not_forkable", "This agent's threads are append-only: its thread state lives with its own process. Start a new thread instead", 409, { runId });
  }
  const execution = state.executions.get(entryId);
  if (execution === undefined) {
    throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(entryId)} cannot run here, so its runs cannot be forked`, 409, { entryId });
  }
  if (request.ns !== undefined && request.ns.length > 0) throw childLevel(parent, request.ns[0]!);
  const stored = await state.devStore.runs.get(runId);
  const indexed = await state.devStore.runStore.index.get(runId);
  const ranOn = stored?.workflow ?? indexed?.workflow;
  const ran = stored?.input ?? indexed?.input;
  const input = ran === undefined ? undefined : personsInput(ran);
  if (ranOn === undefined || input === undefined) {
    throw new StudioProtocolError("checkpoint_not_forkable", `Can't fork: Studio does not hold the graph and input run ${runId} executed`, 409, { runId });
  }
  // Native nodes are not declarations in the bridge's envelope. The SDK owns their routing/validation.
  const drift = bridge ? undefined : computeRunDrift({
    runId, entryId, ranOn, recorded: await state.devStore.graphRecords.get(runId), current: state.entries.get(entryId), checkpoints: parent.checkpoints
  });
  const driftAt = child === undefined ? request.checkpointId : child.parentCheckpointId;
  const at = drift?.checkpoints.find((item) => item.checkpointId === driftAt);
  if (at?.forkable === "blocked") {
    throw new StudioProtocolError("checkpoint_not_forkable", at.reason ?? "Can't fork from this checkpoint", 409,
      { checkpointId: request.checkpointId, nodeIds: [...at.nodes] });
  }
  const warn = at?.forkable === "warn";
  if (warn && request.acknowledgeDrift !== true) {
    throw new StudioProtocolError("drift_not_acknowledged",
      `${at.reason ?? "Code changed since this run"}: the new run would execute the current code. Confirm "Run with the current code" (acknowledgeDrift); a changed workflow graph also needs allowGraphChange.`,
      409, { checkpointId: request.checkpointId, nodeIds: [...at.nodes], reason: at.reason });
  }
  // A fork naming `checkpointNs` starts from a declared subgraph's own checkpoint: it is resolved to its ROOT checkpoint here.
  const subgraph = request.checkpointNs === undefined ? undefined : await resolveSubgraphFork(state, parent, entryId, bridge, request.checkpointId, request.checkpointNs);
  const allowGraphChange = ownField(request, "allowGraphChange") === true;
  const allowUnfingerprinted = ownField(request, "allowUnfingerprintedCheckpoint") === true;
  let core: WorkflowForkPlan;
  try {
    const forkRequest = {
      source: { workflow: ranOn, input, steps: parent.steps, checkpoints: parent.checkpoints as readonly AgentWorkflowCheckpoint[] },
      workflow: execution.fixture.workflow, checkpointId: request.checkpointId, ...(allowGraphChange ? { allowGraphChange: true } : {}), ...(request.patch === undefined ? {} : { patch: request.patch }),
      ...(child === undefined ? {} : { child: childAddress(child) })
    };
    // A fork below a direct child reads the deeper checkpoints from the child checkpoint store.
    core = bridge ? planBridgeFork(parent, input, subgraph === undefined ? request : { ...request, checkpointId: subgraph.rootCheckpointId },
      state.entries.get(entryId)?.body?.workflow?.metadata?.bridgeStateEditContinue === "idle-root-sdk-v1", subgraph?.fork)
      : child?.child === undefined ? planWorkflowFork(forkRequest)
        : await planWorkflowForkAsync({ ...forkRequest, childCheckpoints: state.devStore.childCheckpoints });
  } catch (error) {
    if (error instanceof WorkflowForkError) throw new StudioProtocolError(error.code, error.message, STATUS[error.code] ?? 422, { ...error.details });
    if (error instanceof WorkflowGraphChangedError) throw new StudioProtocolError("checkpoint_not_forkable", "Can't fork: the workflow graph changed since this checkpoint was written.", 409, { checkpointId: request.checkpointId, refusal: error.code });
    throw error;
  }
  // An edit of the workflow's input step is a changed input: the steps after it read the run's input, so the new run takes it.
  if (!bridge && child === undefined) core = withEditedInput(execution.fixture.workflow, core);
  // The switch is accepted only when the planned checkpoint's own fingerprint differs from the parent checkpoint's.
  const parentCheckpoint = parent.checkpoints.find((item) => item.id === core.fromCheckpointId) as { readonly graphFingerprint?: unknown } | undefined;
  const plannedPrint: unknown = ownField(core.checkpoint, "graphFingerprint");
  const parentPrint: unknown = parentCheckpoint === undefined ? undefined : ownField(parentCheckpoint, "graphFingerprint");
  const accepted = allowGraphChange && typeof plannedPrint === "string" && plannedPrint !== parentPrint;
  if (accepted) {
    core = { ...core, input: { ...core.input, metadata: { ...core.input.metadata, graphChangeAccepted: { by, at: new Date().toISOString() } } } };
  }
  const requestedBreakpoints = ownField(request, "breakpoints");
  if (requestedBreakpoints !== undefined) assertLiveBreakpoints(execution.fixture.workflow, requestedBreakpoints);
  // Edited bridge forks run via updateAndContinue, which rejects per-run breakpoints and never pauses at start.
  const effectiveBreakpoints = isEditedBridgeFork(bridge, core.checkpoint) ? undefined : requestedBreakpoints;
  const plannedBreakpoints: StudioBreakpoints | undefined = effectiveBreakpoints === undefined ? undefined : (() => {
    const before = (effectiveBreakpoints.before ?? []).filter((id) => bridge || core.willRun.includes(id));
    const after = (effectiveBreakpoints.after ?? []).filter((id) => bridge || core.willRun.includes(id));
    return before.length === 0 && after.length === 0 ? undefined : { ...(before.length > 0 ? { before } : {}), ...(after.length > 0 ? { after } : {}) };
  })();
  const plan: StudioForkPlan = {
    kind: core.kind, runId, checkpointId: core.fromCheckpointId, step: core.step, editedNodeIds: [...core.editedNodeIds],
    inheritedNodeIds: [...core.inheritedNodeIds], reroute: { removedEdgeIds: [...core.reroute.removedEdgeIds], addedEdgeIds: [...core.reroute.addedEdgeIds] },
    frontier: [...core.frontier], wasFrontier: [...core.wasFrontier], willRun: [...core.willRun], nowUnreachable: [...core.nowUnreachable],
    inheritedDecisions: [...core.inheritedDecisions], droppedDecisions: [...core.droppedDecisions],
    drift: {
      status: warn ? "warn" : "ok", reason: warn ? at.reason : null, nodeIds: warn ? [...at.nodes] : [], acknowledged: warn && request.acknowledgeDrift === true
    },
    notRewound: [...STUDIO_NOT_REWOUND],
    ...(accepted ? { graphChange: { warning: STUDIO_GRAPH_CHANGE_WARNING } } : {}),
    // A graph with loop edges: each loop's pass at the new run's start and how many more passes may run.
    ...(core.loops === undefined ? {} : { loops: core.loops.map((loop) => ({ ...loop })) }),
    ...(plannedBreakpoints === undefined ? {} : { breakpoints: plannedBreakpoints })
  };
  const carried = {
    ...(allowUnfingerprinted ? { allowUnfingerprintedCheckpoint: true as const } : {}),
    ...(effectiveBreakpoints === undefined ? {} : { breakpoints: effectiveBreakpoints })
  };
  if (request.preset === undefined) {
    // The fork keeps the preset its parent ran with, so it passes the decision a run start does on that one (a rerun's rule): a preset
    // the caller may not read, or that is outside their scope, answers as an unknown id and nothing starts.
    const kept = decisions === undefined ? undefined : studioPresetRunOf(core.input.metadata)?.id;
    if (kept !== undefined && !(studioPresetReadable(true, decisions, kept) && state.devStore.presets.covered(kept, scope))) {
      throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(kept)}`, 404, { presetId: kept });
    }
    return { parent, entryId, threadId: parent.threadId, execution, core, plan, ...carried };
  }
  const settled = studioForkSettings(state, entryId, core, request.preset, scope, decisions);
  return { parent, entryId, threadId: parent.threadId, execution, core: { ...core, input: settled.input }, plan: { ...plan, settings: settled.settings }, ...carried };
}

/**
 * A fork that edits the workflow's input step (kind `input`) starts with that step's new output as its input, in the new
 * run's input and in the checkpoint it resumes from: the steps after it read the run's input (an agent's message), not
 * the input step's output. Only an input step that passes the run input through is carried: one with no `config.inputFrom`,
 * or `config.input` of its own (core's `resolveNodeInput`), as core's `editedEntryInput` decides. A step with
 * its own input outputs something else (`inputFrom: "input.order"` outputs the bare order), so its edit stays that
 * step's output and the run input is kept. When several such steps are edited, the first in patch order
 * (`core.editedNodeIds`) wins, the one core picks. Any other fork keeps the parent's input.
 */
export function withEditedInput(
  workflow: { readonly nodes: readonly { readonly id: string; readonly kind: string; readonly config?: unknown }[] }, core: WorkflowForkPlan
): WorkflowForkPlan {
  const inputIds = new Set(workflow.nodes.filter((node) => node.kind === "input" && passesRunInputThrough(node)).map((node) => node.id));
  const edited = core.editedNodeIds.find((id) => inputIds.has(id));
  if (edited === undefined) return core;
  const nodes: unknown = ownField(core.checkpoint.state, "nodes");
  const value = nodes !== null && typeof nodes === "object" && !Array.isArray(nodes) && Object.hasOwn(nodes, edited) ? (nodes as JsonObject)[edited] : undefined;
  if (value === undefined) return core;
  const checkpoint: AgentWorkflowCheckpoint = Object.hasOwn(core.checkpoint.state, "input")
    ? { ...core.checkpoint, state: { ...core.checkpoint.state, input: value } } : core.checkpoint;
  return {
    ...core, checkpoint, input: { ...core.input, input: value } as AgentWorkflowRunInput,
    previousCheckpoints: core.previousCheckpoints.map((item) => item === core.checkpoint ? checkpoint : item)
  };
}

/**
 * Whether an input step's output is the run input: no `config.inputFrom` or `config.input` of its own. A `reduce` does
 * not count (core's rule): it joins matched incoming edges' outputs, and the workflow's entry input step has none.
 */
function passesRunInputThrough(node: { readonly config?: unknown }): boolean {
  const config: unknown = ownField(node, "config");
  const own = config !== null && typeof config === "object" ? config : {};
  return typeof ownField(own, "inputFrom") !== "string" && ownField(own, "input") === undefined;
}

/** The address core plans a child fork from: each level's node, map item and the parent checkpoint that recorded it. */
function childAddress(target: StudioChildForkTarget): { nodeId: string; itemIndex?: number; parentCheckpointId: string; child?: ReturnType<typeof childAddress> } {
  return {
    nodeId: target.nodeId, ...(target.itemIndex === undefined ? {} : { itemIndex: target.itemIndex }), parentCheckpointId: target.parentCheckpointId,
    ...(target.child === undefined ? {} : { child: childAddress(target.child) })
  };
}

/** The parent's input as a person's new run takes it: without the experiment runner's tag (a test's run). */
export function personsInput(input: AgentWorkflowRunInput): AgentWorkflowRunInput {
  if (input.metadata === undefined || !(STUDIO_EXPERIMENT_METADATA_KEY in input.metadata || GRAPH_CHANGE_ACCEPTED_KEY in input.metadata)) return input;
  const { [STUDIO_EXPERIMENT_METADATA_KEY]: _test, [GRAPH_CHANGE_ACCEPTED_KEY]: _accepted, ...metadata } = input.metadata;
  return { ...input, metadata: metadata as JsonObject };
}

// A child step's path: forks start at the parent level, naming the parent step to fork instead. Studio holds a child
// run only as the parent's step records it (its id and status, and its checkpoint while it waits or failed), so the
// words promise nothing about reading the child's own steps.
function childLevel(parent: StudioRunView, nodeId: string): StudioProtocolError {
  const finished = [...parent.steps].reverse().find((step) => step.nodeId === nodeId && step.status === "succeeded");
  const at = finished === undefined ? "" : ` at step ${finished.superstep + 1}`;
  return new StudioProtocolError("fork_child_level",
    `Forks start at the parent level: \`${nodeId}\` runs a child workflow inside this run, and Studio forks only the parent's steps. ` +
    `Edit \`${nodeId}\`'s output${at} or replay the parent from the step before it instead.`, 422,
    { nodeId, ...(finished === undefined ? {} : { step: finished.superstep + 1 }) });
}

/** True when a bridge fork carries a state edit (`updateAndContinue`), which cannot honour per-run breakpoints. */
function isEditedBridgeFork(bridge: boolean, checkpoint: AgentWorkflowCheckpoint): boolean {
  if (!bridge) return false;
  const meta = ownField(checkpoint.state, "bridge");
  return isJsonObject(meta) && ownField(meta, "studioFork") === "state-edit-continue";
}
