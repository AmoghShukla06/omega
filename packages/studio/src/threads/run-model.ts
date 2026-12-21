import { OmegaModelSelectionError, OmegaSubagentModelError, resolveSubagentModel, unknownModelMessage, validateModelSelection, type JsonObject } from "@omega/core";
import {
  STUDIO_REASONING_EFFORT_METADATA_KEY, STUDIO_SUBAGENT_MODEL_METADATA_KEY, STUDIO_TEAM_METADATA_KEY, StudioProtocolError, parseStudioSubagentModelId, parseStudioSubagentModelPolicy, studioPresetRunOf,
  type StudioEntryRunRequest, type StudioRunSubagentModel, type StudioRunView, type StudioSubagentModelPolicy
} from "@omega/studio-protocol";
import { studioKeyProviderOfModel } from "../keys/one-key.js";
import { studioConfiguredModels } from "../models/configured.js";
import { changeableAgents, studioPresetOptions } from "../presets/options.js";
import type { StudioServerState } from "../routes/route.js";

/** Freeze the selection before admission; the existing agent-clone path applies it in the worker too. */
export function withStudioRunModel(state: StudioServerState, entryId: string, request: StudioEntryRunRequest, threadModel?: string | null): StudioEntryRunRequest {
  const { reasoningEffort, subagentModelPolicy, subagentModelId, ...others } = request;
  if (Object.hasOwn(others.metadata ?? {}, STUDIO_REASONING_EFFORT_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run", `metadata.${STUDIO_REASONING_EFFORT_METADATA_KEY} is written by the server; use reasoningEffort`, 400,
      { field: `metadata.${STUDIO_REASONING_EFFORT_METADATA_KEY}`, reserved: true });
  }
  if (Object.hasOwn(others.metadata ?? {}, STUDIO_SUBAGENT_MODEL_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run",
      `metadata.${STUDIO_SUBAGENT_MODEL_METADATA_KEY} is written by the server; use subagentModelPolicy and subagentModelId`, 400,
      { field: `metadata.${STUDIO_SUBAGENT_MODEL_METADATA_KEY}`, reserved: true });
  }
  if (Object.hasOwn(others.metadata ?? {}, STUDIO_TEAM_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run", `metadata.${STUDIO_TEAM_METADATA_KEY} is written by the server; add an agent to the team with POST /studio/v1/entries/{entryId}/team`, 400,
      { field: `metadata.${STUDIO_TEAM_METADATA_KEY}`, reserved: true });
  }
  const selected = withModelSelection(state, entryId, others, threadModel);
  // The run's subagent model is checked here, before admission, and travels in its metadata to the worker
  // (runs/run-subagent-model.ts hands it to every agent run of the attempt).
  const subagentModel = studioSubagentModelSelection(state, entryId, selected.metadata,
    Object.hasOwn(request, "subagentModelPolicy") ? subagentModelPolicy : undefined, Object.hasOwn(request, "subagentModelId") ? subagentModelId : undefined);
  const withSubagent = subagentModel === undefined ? selected
    : { ...selected, metadata: { ...selected.metadata, [STUDIO_SUBAGENT_MODEL_METADATA_KEY]: subagentModel as unknown as JsonObject } };
  // Every run of the entry, a channel's included, starts here: the stored team rides in its metadata to the process that holds the code.
  const team = state.devStore.team.members(entryId);
  const withTeam = team.length === 0 ? withSubagent : { ...withSubagent, metadata: { ...withSubagent.metadata, [STUDIO_TEAM_METADATA_KEY]: team } };
  // The run's effort travels in its metadata to where the entry's code runs (runs/run-effort.ts sends it as modelSettings).
  return reasoningEffort === undefined ? withTeam
    : { ...withTeam, metadata: { ...withTeam.metadata, [STUDIO_REASONING_EFFORT_METADATA_KEY]: reasoningEffort } };
}

/**
 * The subagent model a run request asks for, checked against the entry's configured models as the per-run `model` is
 * (the same refusals, on field `subagentModelId`), or undefined when it asks for none. With a single changeable agent
 * the parent's model is the run's frozen model; without one, inherit is frozen without an effective model (core
 * resolves it per agent run), and allowed-list needs an id, since the parent's model is not known before the run.
 */
function studioSubagentModelSelection(
  state: StudioServerState, entryId: string, metadata: JsonObject | undefined, policyValue: unknown, idValue: unknown
): StudioRunSubagentModel | undefined {
  const sentPolicy = parseStudioSubagentModelPolicy(policyValue);
  const modelId = parseStudioSubagentModelId(idValue);
  if (sentPolicy === undefined && modelId === undefined) return undefined;
  if (sentPolicy?.mode === "fixed" && modelId === undefined) {
    throw new StudioProtocolError("subagent_model_invalid", "a fixed subagentModelPolicy needs a subagentModelId", 400, { field: "subagentModelId" });
  }
  if (sentPolicy?.mode === "inherit" && modelId !== undefined) {
    throw new StudioProtocolError("subagent_model_invalid", "an inherit subagentModelPolicy takes no subagentModelId", 400, { field: "subagentModelId" });
  }
  const policy: StudioSubagentModelPolicy = sentPolicy ?? { mode: "fixed" };
  const frozen = metadata !== undefined && Object.hasOwn(metadata, "studioModel") ? studioRunModelOf(metadata.studioModel)?.effective : undefined;
  const requested = modelId === undefined ? {} : { requested: modelId };
  if (frozen === undefined) {
    if (policy.mode === "inherit") return { policy, ...requested };
    if (modelId === undefined) {
      throw new StudioProtocolError("subagent_model_invalid",
        "an allowed-list subagentModelPolicy needs a subagentModelId when the entry has no single changeable agent", 400, { field: "subagentModelId" });
    }
  }
  const parentModel = frozen ?? modelId!;
  try {
    const selection = resolveSubagentModel({ policy, ...(modelId === undefined ? {} : { modelId }), parentModel,
      configured: studioConfiguredModels(state.executions.get(entryId)?.fixture) });
    if (selection === undefined) return undefined;
    return { policy, ...requested, effective: selection.effective };
  } catch (error) {
    if (error instanceof OmegaModelSelectionError) throw studioModelSelectionError(error);
    if (error instanceof OmegaSubagentModelError) {
      if (error.code === "subagent_model_not_allowed") {
        throw new StudioProtocolError("subagent_model_not_allowed", error.message, 422,
          { field: error.field, ...(error.model === undefined ? {} : { model: error.model }),
            ...(error.allowedModelIds === undefined ? {} : { allowedModelIds: [...error.allowedModelIds] }) });
      }
      throw new StudioProtocolError(error.code, error.message, 400, { field: error.field });
    }
    throw error;
  }
}

function withModelSelection(state: StudioServerState, entryId: string, request: StudioEntryRunRequest, threadModel?: string | null): StudioEntryRunRequest {
  const { model: requested, ...rest } = request;
  const thread = threadModel ?? undefined;
  if (Object.hasOwn(rest.metadata ?? {}, "studioModel")) {
    throw new StudioProtocolError("invalid_run", "metadata.studioModel is written by the server; use model", 400, { field: "metadata.studioModel", reserved: true });
  }
  const entry = state.entries.get(entryId);
  const targets = entry?.body === undefined ? [] : changeableAgents(studioPresetOptions(entry, entry.body));
  const target = targets[0];
  if (target === undefined || new Set(targets.map((agent) => agent.agentId)).size !== 1) {
    if (requested !== undefined || thread !== undefined) throw new StudioProtocolError("invalid_run", "model needs a single changeable agent; use a preset with nodes", 400, { field: "model" });
    return rest;
  }
  const preset = studioPresetRunOf(rest.metadata)?.agents[target.agentId]?.model;
  const effective = requested ?? thread ?? preset ?? target.model;
  assertStudioModel(state, entryId, effective);
  const selection = { ...(requested === undefined ? {} : { requested }), effective,
    source: requested !== undefined ? "run" : thread !== undefined ? "thread" : preset !== undefined ? "preset" : "agent", agentId: target.agentId };
  return { ...rest, metadata: { ...rest.metadata, studioModel: selection } };
}

/** Thread writes and run admission share the loaded entry's configured-model check. Null clears a thread. */
export function assertStudioModel(state: StudioServerState, entryId: string | undefined, model: string | null | undefined): void {
  if (model == null) return;
  const configured = studioConfiguredModels(entryId === undefined ? undefined : state.executions.get(entryId)?.fixture);
  // An entry on the offline `echo` stub may switch directly to a standard vendor model once that provider has a
  // credential in env or session keys, without editing omega.agent.json or restarting omega dev.
  if (model.includes(":") && configured.some((item) => item.id.toLowerCase() === "echo") && !configured.some((item) => item.id === model)) {
    const keys = state.calls?.keys;
    if (keys !== undefined) {
      const provider = studioKeyProviderOfModel(model, keys.oneKeyRoute);
      if (provider !== undefined) {
        const namesOnly = state.identity?.mode === "serve";
        if (namesOnly ? keys.heldByName(provider) : keys.ready(provider, model)) return;
      }
    }
  }
  try { validateModelSelection(model, configured); }
  catch (error) {
    if (!(error instanceof OmegaModelSelectionError)) throw error;
    throw studioModelSelectionError(error);
  }
}

function studioModelSelectionError(error: OmegaModelSelectionError): StudioProtocolError {
  const { code, field, model, hint, reason } = error;
  return code === "model_unknown"
    ? new StudioProtocolError(code, unknownModelMessage(model, hint, field), 400, { field, model })
    : new StudioProtocolError(code, error.message, 422, { field, model, reason: reason ?? "provider_unavailable" });
}

/** Historical and multi-agent runs may have no single run-level selection. Never expose the internal agent id. */
export function studioRunModelOf(value: unknown): StudioRunView["model"] {
  if (typeof value !== "object" || value === null) return undefined;
  const model = value as Record<string, unknown>;
  const { effective } = model;
  if (typeof effective !== "string") return undefined;
  const { source } = model;
  if (source !== "run" && source !== "thread" && source !== "preset" && source !== "agent") return undefined;
  const { requested } = model;
  return { ...(typeof requested === "string" ? { requested } : {}), effective, source };
}
