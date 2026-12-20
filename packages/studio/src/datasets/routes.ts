// `/studio/v1` local datasets: every dataset, one dataset with its rows, a new row (a step of a run, that step's turn
// as the person edited it, or an input and output written by hand; the dataset is made when it is new), the row a
// step would make (so it can be edited first; nothing is written), editing a row in place, removing a row, and
// deleting a dataset. The files are the developer's: Studio reads them whole on every request and appends rows
// without rewriting the others, each written as the response shows it (manifest env values redacted). Rows carry no
// revision: of two edits of one row, the last one wins.

import {
  parseStudioDatasetBulk, parseStudioDatasetName, parseStudioDatasetRowRequest, parseStudioDatasetRowUpdate, parseStudioDatasetVersion, StudioProtocolError, STUDIO_DATASET_BULK_CONTENT_TYPES,
  STUDIO_DATASETS_PROTOCOL,
  type StudioDatasetBulkFormat, type StudioDatasetDeleted, type StudioDatasetRowEdit, type StudioDatasetRowAdded, type StudioDatasetRowDeleted,
  type StudioDatasetRowPreview, type StudioDatasetRowsAdded, type StudioDatasetRowUpdated
} from "@omega/studio-protocol";
import { decodePathSegment, drainRequest, parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { datasetRowFromStep } from "./from-step.js";
import { redactDatasetRow, redactJson } from "./redact-row.js";
import { studioThreadScope, studioThreadStamp } from "../threads/thread-stamp.js";
import { studioExperiments } from "../experiments/store.js";
import { studioDatasetStore, type StudioDatasetRowInput } from "./store.js";
import type { StudioWriteAnswerMatch } from "../idempotency/write-keys.js";
import { likePattern } from "../projects/run-projects.js";

const nameOf = (context: StudioRouteContext) => parseStudioDatasetName(decodePathSegment(context.params.datasetName ?? "", "dataset name"), "dataset name");
const timestamp = () => new Date().toISOString();

/**
 * Who writes (omega serve): the front's scope for the caller and the stamp its decision gives a dataset this write creates.
 * Both come from the authenticated front's headers, never the body; one that cannot be validated refuses before anything is written.
 */
const datasetAccess = (context: StudioRouteContext) => ({ scope: studioThreadScope(context), stamp: studioThreadStamp(context) });

async function addRow(context: StudioRouteContext): Promise<void> {
  const name = nameOf(context);
  const access = datasetAccess(context);
  const request = parseStudioDatasetRowRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const split = request.split === undefined ? {} : { split: request.split };
  const row = "step" in request ? { ...editedRow(await datasetRowFromStep(context.state, request.step, access.scope), request.edited), ...split }
    : { input: request.input, output: request.output ?? null, source: null, ...split };
  // The file is written as the response shows it: never a manifest env value in the clear.
  const added = await studioDatasetStore(context.state.devStore).add(name, redactDatasetRow(row, context.reply.redact), timestamp(), access);
  const result: StudioDatasetRowAdded = { protocol: STUDIO_DATASETS_PROTOCOL, dataset: name, row: added.row, rows: added.rows };
  context.reply.json(201, result, { location: `/studio/v1/datasets/${encodeURIComponent(name)}` });
}

/** The format a bulk request's `Content-Type` names: 415 for any other. */
function bulkFormat(header: string | undefined): StudioDatasetBulkFormat {
  const type = (header ?? "").split(";")[0]!.trim().toLowerCase();
  if (type === STUDIO_DATASET_BULK_CONTENT_TYPES.csv) return "csv";
  if (type === STUDIO_DATASET_BULK_CONTENT_TYPES.jsonl || type === "application/jsonl") return "jsonl";
  throw new StudioProtocolError("unsupported_media_type",
    `Send the rows as ${STUDIO_DATASET_BULK_CONTENT_TYPES.jsonl} (one JSON object per line) or ${STUDIO_DATASET_BULK_CONTENT_TYPES.csv} (a header row, then one row per line)`, 415);
}

/** Many rows from JSON Lines or CSV, all or nothing, each written as the response shows it. */
async function addRows(context: StudioRouteContext): Promise<void> {
  const name = nameOf(context);
  const access = datasetAccess(context);
  let format: StudioDatasetBulkFormat;
  try { format = bulkFormat(context.req.headers["content-type"]); }
  catch (error) { await drainRequest(context.req); throw error; }
  const parsed = parseStudioDatasetBulk(await readBody(context.req, context.state.maxBodyBytes), format);
  const redact = context.reply.redact;
  const rows = parsed.map((row) => ({
    input: redactJson(row.input, redact), output: row.output === undefined ? null : redactJson(row.output, redact), source: null,
    ...(row.split === undefined ? {} : { split: row.split })
  }));
  const added = await studioDatasetStore(context.state.devStore).addMany(name, rows, timestamp(), access, context.markDatasetAppend);
  const result: StudioDatasetRowsAdded = { protocol: STUDIO_DATASETS_PROTOCOL, dataset: name, added: added.added, rows: added.rows, replayed: false };
  context.reply.json(201, result, { location: `/studio/v1/datasets/${encodeURIComponent(name)}` });
}

/** The step's turn, or what the person made of it before keeping it: still kept from that step. */
function editedRow(row: StudioDatasetRowInput, edited: StudioDatasetRowEdit | undefined): StudioDatasetRowInput {
  return edited === undefined ? row : { input: edited.input, output: edited.output ?? null, source: row.source };
}

async function previewRow(context: StudioRouteContext): Promise<void> {
  const scope = studioThreadScope(context);
  const runId = decodePathSegment(context.params.runId ?? "", "run id");
  const params = context.url.searchParams;
  const unknown = [...params.keys()].filter((key) => key !== "nodeId" && key !== "superstep");
  if (unknown.length > 0) throw badQuery(`A test row preview takes only nodeId and superstep, not ${unknown.join(", ")}`, unknown[0]!);
  const nodeId = params.get("nodeId");
  if (nodeId === null || nodeId === "" || params.getAll("nodeId").length > 1) throw badQuery("nodeId must name the step's node, once", "nodeId");
  const superstepText = params.get("superstep");
  if (params.getAll("superstep").length > 1 || (superstepText !== null && !/^(0|[1-9][0-9]{0,15})$/.test(superstepText))
    || (superstepText !== null && !Number.isSafeInteger(Number(superstepText)))) {
    throw badQuery("superstep must be a whole number of at least 0", "superstep");
  }
  const row = redactDatasetRow(
    await datasetRowFromStep(context.state, { runId, nodeId, ...(superstepText === null ? {} : { superstep: Number(superstepText) }) }, scope),
    context.reply.redact
  );
  const result: StudioDatasetRowPreview = { protocol: STUDIO_DATASETS_PROTOCOL, input: row.input, output: row.output, source: row.source! };
  context.reply.json(200, result);
}

async function updateRow(context: StudioRouteContext): Promise<void> {
  const name = nameOf(context);
  const scope = studioThreadScope(context);
  const rowId = decodePathSegment(context.params.rowId ?? "", "row id");
  const update = parseStudioDatasetRowUpdate(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const redact = context.reply.redact;
  // Written as the response shows it, like a new row: never a manifest env value in the clear.
  const change = {
    ...(Object.hasOwn(update, "input") ? { input: redactJson(update.input!, redact) } : {}),
    ...(Object.hasOwn(update, "output") ? { output: update.output === null || update.output === undefined ? null : redactJson(update.output, redact) } : {}),
    ...(Object.hasOwn(update, "split") ? { split: update.split ?? null } : {})
  };
  const updated = await studioDatasetStore(context.state.devStore).update(name, rowId, change, scope);
  const result: StudioDatasetRowUpdated = { protocol: STUDIO_DATASETS_PROTOCOL, dataset: name, row: updated.row, rows: updated.rows };
  context.reply.json(200, result);
}

const badQuery = (message: string, field: string) => new StudioProtocolError("invalid_request", message, 400, { field });

async function deleteRow(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const name = nameOf(context);
  const rowId = decodePathSegment(context.params.rowId ?? "", "row id");
  const rows = await studioDatasetStore(context.state.devStore).delete(name, rowId, studioThreadScope(context));
  const result: StudioDatasetRowDeleted = { protocol: STUDIO_DATASETS_PROTOCOL, dataset: name, rowId, rows };
  context.reply.json(200, result);
}

async function deleteDataset(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const name = nameOf(context);
  const scope = studioThreadScope(context);
  const datasets = studioDatasetStore(context.state.devStore);
  const referencing = studioExperiments(context.state.devStore).list(scope, { dataset: name }).experiments;
  const retainVersions = new Set<number>();
  for (const exp of referencing) {
    if (exp.datasetVersion !== undefined) retainVersions.add(exp.datasetVersion);
  }
  // The answers go before the file, so a failure in between leaves the dataset for a retry to delete (and purge) again; rows a
  // bulk add appended in between are read under the file's lock as it is deleted, and their answers go after it.
  const before = await datasets.rowIds(name, scope);
  await removeBulkAnswers(context, name, before);
  const { rows, rowIds } = await datasets.removeWithIds(name, scope, retainVersions.size > 0 ? { retainVersions } : undefined);
  await removeBulkAnswers(context, name, new Set([...rowIds].filter((id) => !before.has(id))));
  const result: StudioDatasetDeleted = { protocol: STUDIO_DATASETS_PROTOCOL, dataset: name, rows };
  context.reply.json(200, result);
}

/**
 * The stored answers of this dataset's keyed bulk adds (each carries the rows it added) go with it: each key stays with its status and
 * fingerprint, so a replay is refused (idempotency/write-keys.ts answerRemoved) and adds nothing again. An answer is this dataset's
 * when it names the dataset and one of the rows the deleted file held, so the same name in another scope keeps its answers. On the
 * SQLite file, and on a run store URL in that database too (where keyed answers are kept there).
 */
async function removeBulkAnswers(context: StudioRouteContext, name: string, rowIds: ReadonlySet<string>): Promise<void> {
  if (rowIds.size === 0) return;
  const match = datasetBulkAnswers(name, rowIds);
  context.state.controls.keys.removeAnswers(match);
  const { devStore } = context.state;
  if (devStore.runStoreExternal) await devStore.records.writeKeys.removeAnswers?.(match);
}

/** The stored answers of keyed bulk adds to the dataset `name` that added one of these rows (removeBulkAnswers). */
export function datasetBulkAnswers(name: string, rowIds: ReadonlySet<string>): StudioWriteAnswerMatch {
  return {
    like: [`%${likePattern(`"protocol":${JSON.stringify(STUDIO_DATASETS_PROTOCOL)}`)}%`, `%${likePattern(`"dataset":${JSON.stringify(name)}`)}%`, `%${likePattern(`"added":[`)}%`],
    matches: (bodyJson) => isBulkAnswerOf(bodyJson, name, rowIds)
  };
}

/** Whether a stored answer is a bulk add's (`{ protocol, dataset, added, rows }`) to this dataset that added one of these rows. */
function isBulkAnswerOf(bodyJson: string, name: string, rowIds: ReadonlySet<string>): boolean {
  let answer: unknown;
  try { answer = JSON.parse(bodyJson); } catch { return false; }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return false;
  const fields = answer as Record<string, unknown>;
  if (!Object.hasOwn(fields, "protocol") || fields.protocol !== STUDIO_DATASETS_PROTOCOL) return false;
  if (!Object.hasOwn(fields, "dataset") || fields.dataset !== name) return false;
  const added = Object.hasOwn(fields, "added") ? fields.added : undefined;
  return Array.isArray(added) && added.some((row: unknown) => typeof row === "object" && row !== null && Object.hasOwn(row, "id")
    && typeof (row as Record<string, unknown>).id === "string" && rowIds.has((row as Record<string, string>).id!));
}

export const datasetRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/datasets", group: "api", operationId: "listDatasets",
    handle: async (context) => context.reply.json(200, await studioDatasetStore(context.state.devStore).list(studioThreadScope(context)))
  },
  {
    method: "GET", path: "/studio/v1/datasets/{datasetName}", group: "api", operationId: "getDataset",
    handle: async (context) => context.reply.json(200, await studioDatasetStore(context.state.devStore).get(nameOf(context), studioThreadScope(context)))
  },
  {
    method: "GET", path: "/studio/v1/datasets/{datasetName}/versions", group: "api", operationId: "listDatasetVersions",
    handle: async (context) => context.reply.json(200, await studioDatasetStore(context.state.devStore).listVersions(nameOf(context), studioThreadScope(context)))
  },
  {
    method: "GET", path: "/studio/v1/datasets/{datasetName}/versions/{version}", group: "api", operationId: "getDatasetVersion",
    handle: async (context) => {
      const name = nameOf(context);
      const version = parseStudioDatasetVersion(decodePathSegment(context.params.version ?? "", "version"), "version");
      context.reply.json(200, await studioDatasetStore(context.state.devStore).getVersion(name, version, studioThreadScope(context)));
    }
  },
  { method: "DELETE", path: "/studio/v1/datasets/{datasetName}", group: "api", operationId: "deleteDataset", handle: deleteDataset },
  { method: "POST", path: "/studio/v1/datasets/{datasetName}/rows", group: "api", operationId: "addDatasetRow", handle: addRow },
  { method: "POST", path: "/studio/v1/datasets/{datasetName}/rows:bulk", group: "api", operationId: "addDatasetRows", handle: addRows },
  { method: "PATCH", path: "/studio/v1/datasets/{datasetName}/rows/{rowId}", group: "api", operationId: "updateDatasetRow", handle: updateRow },
  { method: "DELETE", path: "/studio/v1/datasets/{datasetName}/rows/{rowId}", group: "api", operationId: "deleteDatasetRow", handle: deleteRow },
  { method: "GET", path: "/studio/v1/runs/{runId}/test-row", group: "api", operationId: "previewDatasetRow", handle: previewRow }
];
