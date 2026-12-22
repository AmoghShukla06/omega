// `/studio/v1` local experiments: start one (dataset × preset; 202, it runs in the background), list them
// (newest first, optionally of one dataset or entry), read one with every row's result and the run it
// links to, and compare one with a baseline experiment (compare.ts).

import { parseStudioDatasetName, parseStudioExperimentCreate, STUDIO_EXPERIMENTS_PROTOCOL, StudioProtocolError, type StudioExperimentDeleted } from "@omega/studio-protocol";
import { decodePathSegment, drainRequest, parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioThreadScope } from "../threads/thread-stamp.js";
import { studioPresetDecisions } from "../presets/decision.js";
import { compareStudioExperiments } from "./compare.js";
import { importLocalStudioExperiment } from "./import.js";
import { cancelStudioExperiment, startStudioExperiment } from "./runner.js";
import { studioExperiments } from "./store.js";

async function start(context: StudioRouteContext): Promise<void> {
  const request = parseStudioExperimentCreate(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const experiment = startStudioExperiment(context.state, request, studioThreadScope(context), studioPresetDecisions(context));
  context.reply.json(202, experiment, { location: `/studio/v1/experiments/${encodeURIComponent(experiment.id)}` });
}

async function importLocal(context: StudioRouteContext): Promise<void> {
  const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
  const { experiment, created } = importLocalStudioExperiment(context.state, body, studioThreadScope(context));
  context.reply.json(created ? 201 : 200, experiment, { location: `/studio/v1/experiments/${encodeURIComponent(experiment.id)}` });
}

function list(context: StudioRouteContext): void {
  const params = context.url.searchParams;
  const unknown = [...params.keys()].filter((key) => key !== "dataset" && key !== "entry");
  if (unknown.length > 0) throw new StudioProtocolError("invalid_request", `experiment lists take only dataset and entry, not ${unknown.join(", ")}`, 400);
  const dataset = params.get("dataset");
  const entryId = params.get("entry");
  context.reply.json(200, studioExperiments(context.state.devStore).list(studioThreadScope(context), {
    ...(dataset === null ? {} : { dataset: parseStudioDatasetName(dataset, "dataset") }), ...(entryId === null ? {} : { entryId })
  }));
}

export const experimentRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/experiments", group: "api", operationId: "startExperiment", handle: start },
  { method: "POST", path: "/studio/v1/experiments/import", group: "api", operationId: "importExperiment", handle: importLocal },
  { method: "GET", path: "/studio/v1/experiments", group: "api", operationId: "listExperiments", handle: list },
  {
    method: "GET", path: "/studio/v1/experiments/{experimentId}", group: "api", operationId: "getExperiment",
    handle: (context) => {
      const id = decodePathSegment(context.params.experimentId ?? "", "experiment id");
      context.reply.json(200, studioExperiments(context.state.devStore).get(id, studioThreadScope(context)));
    }
  },
  { method: "GET", path: "/studio/v1/experiments/{experimentId}/compare", group: "api", operationId: "compareExperiments", handle: compare },
  { method: "POST", path: "/studio/v1/experiments/{experimentId}/cancel", group: "api", operationId: "cancelExperiment", handle: cancel },
  { method: "DELETE", path: "/studio/v1/experiments/{experimentId}", group: "api", operationId: "deleteExperiment", handle: remove }
];

async function cancel(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const id = decodePathSegment(context.params.experimentId ?? "", "experiment id");
  context.reply.json(200, await cancelStudioExperiment(context.state, id, studioThreadScope(context)));
}

async function remove(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const id = decodePathSegment(context.params.experimentId ?? "", "experiment id");
  studioExperiments(context.state.devStore).delete(id, studioThreadScope(context));
  const result: StudioExperimentDeleted = { protocol: STUDIO_EXPERIMENTS_PROTOCOL, experimentId: id, deleted: true };
  context.reply.json(200, result);
}

async function compare(context: StudioRouteContext): Promise<void> {
  const id = decodePathSegment(context.params.experimentId ?? "", "experiment id");
  const params = context.url.searchParams;
  const unknown = [...params.keys()].filter((key) => key !== "baseline");
  if (unknown.length > 0) throw new StudioProtocolError("invalid_request", `compare takes only baseline, not ${unknown.join(", ")}`, 400);
  const baseline = params.get("baseline");
  if (baseline === null || baseline === "") throw new StudioProtocolError("invalid_request", "Name the experiment to compare with: ?baseline=<id>", 400);
  context.reply.json(200, await compareStudioExperiments(context.state, id, baseline, studioThreadScope(context)));
}
