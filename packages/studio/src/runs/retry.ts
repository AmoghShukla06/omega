// "Run again": one concern. `POST /studio/v1/runs/{runId}/rerun` creates a version of a run, not a separate turn.
// Chat retry builds the input from the thread's runs and starts an attempt only on an idle thread.
// Starting a chat rerun on a busy thread returns 409 `thread_busy` even with `multitaskStrategy: "enqueue"`.
// Other runs replay their stored input on the original entry and thread (or stateless if there is no thread).
// The new run takes its policy from the body and names the original in `policy.rerunOf` and its `replay` lineage,
// with no checkpoint. It carries the original webhook and context unless the rerun sets `webhook: null`.
// The original stays inspectable beside the new run.

import { WORKFLOW_RUN_CLAIM_METADATA_KEY, type AgentWorkflowRunInput, type JsonObject, type JsonValue } from "@omega/core";
import {
  parseStudioEntryRunRequest, parseStudioRerunRequest, STUDIO_REASONING_EFFORT_METADATA_KEY, STUDIO_SUBAGENT_MODEL_METADATA_KEY, STUDIO_TEAM_METADATA_KEY, StudioProtocolError,
  studioChatTurnOf, studioReasoningEffortOf, studioSubagentModelOf
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { studioLineage } from "../lineage/lineage-store.js";
import { STUDIO_BOUND_APPROVALS } from "../interrupts/bound-approvals.js";
import { STUDIO_LANGGRAPH_ANSWERS } from "../interrupts/langgraph-pause.js";
import { assertRunPresetCurrent } from "../presets/incarnation.js";
import { studioRerunPreset } from "../presets/rerun.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { runIdOf } from "../routes/runs.js";
import { startStudioV1RunFromRequest } from "../threads/run-start.js";
import { readRunView } from "../threads/run-views.js";
import { studioRunModelOf } from "../threads/run-model.js";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { startChatTurn } from "../chat/send.js";

/** Metadata keys that carry one run's control decisions; a new run starts without them. */
const RUN_CONTROL_KEYS = ["workflowApprovals", "workflowResumes", STUDIO_LANGGRAPH_ANSWERS, STUDIO_BOUND_APPROVALS, WORKFLOW_RUN_CLAIM_METADATA_KEY, "studioModel", STUDIO_REASONING_EFFORT_METADATA_KEY,
  STUDIO_SUBAGENT_MODEL_METADATA_KEY, STUDIO_TEAM_METADATA_KEY];

async function rerun(context: StudioRouteContext): Promise<void> {
  const { state } = context;
  const runId = runIdOf(context);
  const text = await readBody(context.req, state.maxBodyBytes);
  const policy = parseStudioRerunRequest(text.length === 0 ? undefined : parseJsonBody(text));
  const view = await readRunView(state, runId);
  // Through the run store seam: with a run store URL the link (and the thread below) are in Postgres, not the SQLite file.
  const link = await state.devStore.records.threads.linkOf(runId);
  if (link === undefined || link.entryId === null) {
    throw new StudioProtocolError("invalid_run", `Run ${runId} was not started from an entry of this project; start it from its entry instead`, 409, { runId });
  }
  const seeded = state.devStore.policies.get(runId)?.seedFromThreadState === true;
  const resolved = seeded ? await state.devStore.runs.get(runId) : undefined;
  if (seeded && resolved === undefined) {
    throw new StudioProtocolError("invalid_run", `Run ${runId} has no resolved thread-state input to run again`, 409, { runId });
  }
  const stored = resolved ?? await state.devStore.runStore.index.get(runId) ?? await state.devStore.runs.get(runId);
  const input = stored?.input;
  if (input === undefined) throw new StudioProtocolError("invalid_run", `Run ${runId} has no stored input to run again`, 409, { runId });
  const current = state.executions.get(link.entryId)?.fixture.workflow;
  if (Object.hasOwn(input, "sessionId") && input.sessionId !== undefined &&
    ((stored !== undefined && isOmegaAgentWorkflow(stored.workflow)) || (current !== undefined && isOmegaAgentWorkflow(current)))) {
    throw new StudioProtocolError("invalid_run", "Omega Agents sessions are append-only; a named session cannot be replayed. Start a new thread instead", 409, { runId });
  }
  const threadId = link.threadId !== null && (await state.devStore.records.threads.get(link.threadId)) !== undefined ? link.threadId : null;
  const chatTurn = studioChatTurnOf(input.input) !== undefined;
  if (chatTurn && threadId === null) {
    throw new StudioProtocolError("invalid_run", "A Studio chat turn needs its original thread to run again", 409, { runId });
  }
  // The preset it ran with (or none), without the metadata the server wrote for it (presets/rerun.ts).
  await assertRunPresetCurrent(state, runId);
  const { metadata, preset } = studioRerunPreset(state, link.entryId, input.metadata);
  const own = { ...input, ...(metadata === undefined ? {} : { metadata }) };
  // The run's own webhook and context go with it, unless the rerun sends none (`webhook: null`).
  const original = policy.webhook === null ? undefined : state.devStore.policies.webhookOf(view.id);
  const webhook = original === undefined ? {} : {
    ...(original.webhook === null ? {} : { webhook: original.webhook }),
    ...(original.webhookContext === null ? {} : { webhookContext: original.webhookContext })
  };
  // Written once the new run's row exists (the lineage row references it): at its first event, or once it is queued.
  const lineage = studioLineage(state.devStore);
  // With a run store URL the lineage row goes through the run store seam to Postgres (runs/postgres-run-lineage.ts: no reference
  // to the run's row), where every server sharing the database reads it; its root is read there before the run starts.
  const external = state.devStore.runStoreExternal;
  const records = state.devStore.lineageRecords;
  const externalRoot = external ? await records.rootOf(view.id) : undefined;
  // With a run store URL a run's policy is a Postgres row (runs/postgres-run-policies.ts), so the stream fields are copied there.
  const remotePolicies = external ? state.devStore.records.policies : undefined;
  const recorded = (id: string) => {
    if (remotePolicies === undefined) state.devStore.policies.inheritStreamFields(view.id, id, new Date().toISOString());
    else {
      const copied = remotePolicies.inheritStreamFields(view.id, id, new Date().toISOString()).catch((error: unknown) => {
        console.warn("studio_rerun_stream_fields_failed", { runId: id, parentRunId: view.id, error: error instanceof Error ? error.name : typeof error });
      });
      state.reads.registry.track(copied);
    }
    if (externalRoot !== undefined) {
      // The run is already answered for: a lineage write that fails is a named warning (no database text), never an unhandled rejection.
      const written = records.record(id, {
        relation: "replay", parentRunId: view.id, parentCheckpointId: null, parentStep: null, rootRunId: externalRoot,
        editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: new Date().toISOString()
      }).catch((error: unknown) => {
        console.warn("studio_rerun_lineage_failed", { runId: id, parentRunId: view.id, error: error instanceof Error ? error.name : typeof error });
      });
      state.reads.registry.track(written);
      return;
    }
    return lineage.record(id, {
    relation: "replay", parentRunId: view.id, parentCheckpointId: null, parentStep: null, rootRunId: lineage.rootOf(view.id),
    editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: new Date().toISOString()
    });
  };
  const rerunBody: JsonValue = { rerunOf: view.id, ...(policy as unknown as JsonObject) };
  const start = (runInput: AgentWorkflowRunInput["input"]) => {
    const body = { ...requestOf({ ...own, input: runInput }, threadId), entry: link.entryId, preset, ...policy, ...webhook };
    return startStudioV1RunFromRequest(context, threadId, parseStudioEntryRunRequest(body), rerunBody, view.id, recorded);
  };
  if (chatTurn && threadId !== null) {
    await startChatTurn(context, threadId, { kind: "retry", runId, start: (turn) => start(turn as unknown as JsonValue) }, rerunBody);
  } else {
    await start(input.input);
  }
}

/** The run's input and identity as a new run request: its session stays, unless it was the thread's own default. */
function requestOf(input: AgentWorkflowRunInput, threadId: string | null): JsonObject {
  const model = studioRunModelOf(input.metadata?.studioModel)?.requested;
  // The effort the run asked for goes with it again, as the request field the server writes it from.
  const reasoningEffort = studioReasoningEffortOf(input.metadata);
  // So does its subagent model, as the request fields it was asked with; the server checks and freezes them again.
  const subagentModel = studioSubagentModelOf(input.metadata);
  const metadata = input.metadata === undefined ? undefined
    : Object.fromEntries(Object.entries(input.metadata).filter(([key]) => !RUN_CONTROL_KEYS.includes(key))) as JsonObject;
  return {
    input: input.input as JsonValue,
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(subagentModel === undefined ? {} : { subagentModelPolicy: subagentModel.policy as unknown as JsonObject }),
    ...(subagentModel?.requested === undefined ? {} : { subagentModelId: subagentModel.requested }),
    ...(input.sessionId === undefined || input.sessionId === threadId ? {} : { sessionId: input.sessionId }),
    ...(input.userId === undefined ? {} : { userId: input.userId }),
    ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    ...(metadata === undefined || Object.keys(metadata).length === 0 ? {} : { metadata })
  };
}

export const rerunRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/{runId}/rerun", group: "api", operationId: "rerunRun", handle: rerun }
];
