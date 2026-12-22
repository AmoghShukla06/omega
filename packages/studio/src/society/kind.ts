// Entry kind `society`: a `defineStudioEntry({ kind: "society", run })` closure. Studio runs it as a workflow of its
// own making, so every run, thread, cancel, durable log and stream of a workflow entry works for it as is:
//
//   input -> society (tool step: runs the entry's `run` with the run's input) -> result
//
// The society step's tool gives `run` a `runSociety` that watches the society tree (watch.ts) and sends each frame to
// the run's `custom` stream as `omega.society`; its output says how the society ended (StudioSocietyResult). The
// run's input must be a JSON object (the manifest's `inputSchema` gives the form).

import { AsyncResource } from "node:async_hooks";
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, type JsonObject, type JsonValue } from "@omega/core";
import {
  emitStudioCustom, isStudioEntryDefinition, STUDIO_SOCIETY_ENTRY_KIND, STUDIO_SOCIETY_EVENT_NAME, STUDIO_SOCIETY_PROTOCOL,
  type StudioSocietyEntryDefinition, type StudioSocietyFrame, type StudioSocietyResult
} from "@omega/studio-protocol";
import type { SocietyTreeResult } from "@omega/core";
import type { StudioEntryKind } from "../project/kinds/kind.js";
import { parseDeclaredGraph } from "../project/kinds/workflow.js";
import { toolDeclaration } from "../project/types.js";
import { endStudioSocieties, StudioSocietyWatch } from "./watch.js";

/** The tool the society step calls. */
export const STUDIO_SOCIETY_TOOL = "omega_society";
/** The society step's node id in the workflow Studio makes for a society entry. */
export const STUDIO_SOCIETY_STEP = "society";

export const societyEntryKind: StudioEntryKind = {
  kind: STUDIO_SOCIETY_ENTRY_KIND,
  matches: (value) => isStudioEntryDefinition(value, STUDIO_SOCIETY_ENTRY_KIND),
  load(value, context) {
    const definition = value as StudioSocietyEntryDefinition;
    const name = definition.name ?? "Society";
    const runSociety = societyTool(definition);
    const made = defineWorkflow({
      id: "society",
      name,
      ...(definition.description === undefined ? {} : { description: definition.description }),
      steps: [inputStep("input"), toolStep(STUDIO_SOCIETY_STEP, runSociety, { label: name }), outputStep("result")]
    });
    const workflow = parseDeclaredGraph(made.workflow, context.where);
    const app = createOmega({ trace: new InMemoryTraceSink() });
    return { workflow, agents: [], tools: [toolDeclaration(runSociety)], fixture: { workflow, app, definition: made } };
  }
};

function societyTool(definition: StudioSocietyEntryDefinition) {
  return tool({
    name: STUDIO_SOCIETY_TOOL,
    description: "Runs the entry's society tree on the run's input and returns how it ended.",
    inputSchema: { type: "object" },
    execute: async (args: JsonObject, context) => {
      const { callId, ...input } = args;
      const watch = new StudioSocietyWatch({
        prefix: `${context.runId}:${typeof callId === "string" ? callId : "society"}`,
        runId: context.runId,
        signal: context.signal,
        // A control's event is emitted from the request that sent it, so the sink keeps this step's run context.
        emit: AsyncResource.bind((frame: StudioSocietyFrame) => { emitStudioCustom(STUDIO_SOCIETY_EVENT_NAME, frame as unknown as JsonValue); })
      });
      try {
        const result = await definition.run(input, {
          runSociety: (charter, candidates, policy, options) => watch.run(charter, candidates, policy, options),
          signal: context.signal
        });
        return studioSocietyResult(result, watch.seen(result)) as unknown as JsonValue;
      } finally {
        endStudioSocieties(context.runId);
      }
    }
  });
}

/** How the society ended, as the society step's output. */
export function studioSocietyResult(result: SocietyTreeResult, society: string | undefined): StudioSocietyResult {
  return {
    protocol: STUDIO_SOCIETY_PROTOCOL,
    society: society ?? "unwatched",
    runId: result.runId,
    rootNodeId: result.rootNode.id,
    succeeded: result.rootResult.succeeded,
    reason: result.rootResult.terminationReason,
    mergedArtifact: result.rootResult.mergedArtifact,
    events: result.events.length,
    metrics: { ...result.metrics }
  };
}
