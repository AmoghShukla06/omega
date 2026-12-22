// `POST /studio/v1/threads/import` (omega dev and omega serve): one concern. A thread read from another Studio
// server becomes a new local thread on one of this project's entries. Each source run is saved as a core run record
// (through the run store, whichever it is) holding its checkpoints exactly as read, with no steps; then, in one
// transaction, the thread and a link per run. No run index row and no lineage, as a copied run Studio never indexed:
// history, state and the run views read the core record. Imported runs carry no steps, so the thread can be read and
// continued but not forked step by step. Should the transaction fail after the records were saved, those records
// belong to no thread (GET /studio/v1/runs lists them) and nothing else changed.

import { createId, type AgentWorkflowCheckpoint, type JsonObject, type WorkflowRunCreate } from "@omega/core";
import {
  parseStudioThreadImportRequest, STUDIO_THREAD_IMPORT_MAX_BYTES, StudioProtocolError, type StudioThreadImportRequest
} from "@omega/studio-protocol";
import { BRIDGE_ENTRY_KIND, isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { readToolWaitingRunIds } from "../calls/tool-waits.js";
import { parseJsonBody, readBody } from "../http/body.js";
import { loadedEntry } from "../routes/entry-lookup.js";
import type { StudioRouteContext } from "../routes/route.js";
import { sqliteTransaction } from "../store/sqlite.js";
import { stampedMetadata, studioThreadStamp } from "../threads/thread-stamp.js";
import { runSummaries } from "../threads/run-views.js";
import { threadView } from "../threads/thread-views.js";

export async function importStudioThread(context: StudioRouteContext): Promise<void> {
  const { reply, state } = context;
  const request = parseStudioThreadImportRequest(parseJsonBody(await importBody(context)));
  // Under omega serve the front's decision stamps the importer; a stamp that cannot be read refuses before any record is written.
  const stamp = studioThreadStamp(context);
  const entry = state.entries.get(request.entryId);
  if (entry === undefined) {
    throw new StudioProtocolError("entry_not_found",
      `This project has no entry named ${JSON.stringify(request.entryId)}. Open the thread in the project it was deployed from.`, 404, { entryId: request.entryId });
  }
  loadedEntry(entry);
  const workflow = state.executions.get(entry.id)?.fixture.workflow;
  if (entry.kind === BRIDGE_ENTRY_KIND || entry.kind === "omega-agent" || (workflow !== undefined && (isBridgeWorkflow(workflow) || isOmegaAgentWorkflow(workflow)))) {
    throw new StudioProtocolError("checkpoint_not_forkable", "This agent keeps its threads in its own process, so they can't be imported.", 409,
      { entryId: entry.id });
  }
  if (workflow === undefined) {
    throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(entry.id)} can't run here, so it can't hold an imported thread.`, 409, { entryId: entry.id });
  }
  const threadId = createId("thread");
  const runIds: string[] = [];
  for (const run of request.runs) {
    const record = importedRecord(workflow, threadId, request, run);
    await state.devStore.runs.save(record);
    runIds.push(record.run.id);
  }
  const at = new Date().toISOString();
  if (state.devStore.runStoreExternal) {
    // A run store URL: the thread and its run links go to the run store (Postgres) in one transaction, where every route reads them.
    const { threads } = state.devStore.records;
    await threads.createWithLinks({
      id: threadId, entryId: entry.id, name: request.name ?? request.source.threadId, metadata: stampedMetadata({}, stamp), model: null, createdAt: at, updatedAt: at
    }, runIds.map((runId) => ({ runId, threadId, entryId: entry.id, createdAt: at })));
    const stored = await threads.get(threadId);
    if (stored === undefined) throw new Error("The imported thread was not stored");
    reply.json(201, threadView(stored, await threads.runsOf(threadId), await runSummaries(state),
      await readToolWaitingRunIds(state.controls?.interrupts), await state.devStore.lineageRecords.all()),
    { location: `/studio/v1/threads/${encodeURIComponent(threadId)}` });
    return;
  }
  sqliteTransaction(state.devStore.sqlite, () => {
    state.devStore.threads.create({
      id: threadId, entryId: entry.id, name: request.name ?? request.source.threadId, metadata: stampedMetadata({}, stamp), model: null, createdAt: at, updatedAt: at
    });
    for (const runId of runIds) state.devStore.threads.link({ runId, threadId, entryId: entry.id, createdAt: at });
  });
  const thread = state.devStore.threads.get(threadId)!;
  reply.json(201, threadView(thread, state.devStore.threads.runsOf(threadId), await runSummaries(state),
    await readToolWaitingRunIds(state.controls?.interrupts), await state.devStore.lineageRecords.all()),
  { location: `/studio/v1/threads/${encodeURIComponent(threadId)}` });
}

async function importBody(context: StudioRouteContext): Promise<string> { return readThreadImportBody(context.req); }

/** The body, read with the import's own cap (a whole thread's history is larger than other bodies); also used by a keyed write. */
export async function readThreadImportBody(req: StudioRouteContext["req"]): Promise<string> {
  try { return await readBody(req, STUDIO_THREAD_IMPORT_MAX_BYTES); }
  catch (error) {
    if (error instanceof StudioProtocolError && error.code === "body_too_large") {
      throw new StudioProtocolError("body_too_large", "The thread's history is larger than 2 MB, so it can't be imported.", 413);
    }
    throw error;
  }
}

/** Core's record of one source run: its checkpoints as given, no steps, failed when its last checkpoint failed. */
function importedRecord(
  workflow: WorkflowRunCreate["workflow"], threadId: string, request: StudioThreadImportRequest, run: StudioThreadImportRequest["runs"][number]
): WorkflowRunCreate {
  const first = run.checkpoints[0]!, last = run.checkpoints.at(-1)!;
  const importedFrom: JsonObject = { url: request.source.url, threadId: request.source.threadId, runId: run.runId };
  return {
    workflow, input: { input: null, sessionId: threadId }, streamEvents: [], metadata: { importedFrom },
    run: {
      id: createId("workflow_run"), workflowId: workflow.id, traceId: createId("trace"), status: last.phase === "failed" ? "failed" : "succeeded",
      startedAt: first.createdAt, endedAt: last.createdAt, supersteps: Math.max(0, ...run.checkpoints.map((item) => item.superstep + 1)),
      output: last.state, steps: [], checkpoints: run.checkpoints.map((item) => ({ ...item }) as AgentWorkflowCheckpoint)
    }
  };
}
