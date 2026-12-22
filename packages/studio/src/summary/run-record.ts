// A run's record (omega.run-record/v1) on omega serve's answers: one concern. The run routes (`GET /studio/v1/runs`, a
// thread's run list, `GET /studio/v1/runs/{runId}`) and every answer that returns a run's view (a run start, a join, a
// cancel, a command) carry `runRecord`, derived by studio-protocol's deriveRunRecord from what the totals route reads too:
// the run's view with the status every view shows, its event log (the core record's events for a run with no log) and its
// interrupt rows, with its turn on its thread. Nothing here works out a figure of its own.

import type { JsonObject } from "@omega/core";
import {
  deriveRunRecord, studioShownRunStatus, type RunRecordControl, type RunRecordInterrupt, type RunRecordV1, type StudioRunListItem, type StudioRunView
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "../threads/run-views.js";
import { isToolWaitRow, readRunInterruptRows } from "../calls/tool-waits.js";
import { publicInterruptStatus } from "../interrupts/interrupt-store.js";

/** The most rows of one list page whose records are read at once. */
const LIST_READS_AT_ONCE = 8;

async function eventsOf(state: StudioServerState, runId: string): Promise<ReadonlyArray<{ readonly seq: number; readonly event: JsonObject }>> {
  const logged = await state.devStore.runStore.events.list(runId);
  if (logged.length > 0) return logged;
  const record = (await state.devStore.runs.get(runId)) ?? (await state.reads.legacy?.get(runId));
  return (record?.streamEvents ?? []).map((event, index) => ({ seq: index + 1, event }));
}

/** The record of the run this view shows. */
export async function studioRunRecord(state: StudioServerState, view: StudioRunView): Promise<RunRecordV1> {
  const rows = await readRunInterruptRows(state.controls?.interrupts, view.id);
  const status = studioShownRunStatus(view.status, rows.some(isToolWaitRow));
  const interrupts: RunRecordInterrupt[] = rows.map((row) => ({
    kind: row.kind, status: publicInterruptStatus(row), createdAt: row.createdAt,
    ...(row.tool?.callId === undefined ? {} : { callId: row.tool.callId }),
    resolution: row.resolution === null ? null : { decision: row.resolution.decision, actor: row.resolution.actor, resolvedAt: row.resolution.resolvedAt }
  }));
  const turn = view.threadId === null ? -1 : (await state.devStore.records.threads.runsOf(view.threadId)).indexOf(view.id);
  const { runRecord: _previous, ...run } = view;
  const control = view.status === "cancelled" ? await stoppedByOf(state, view.id) : undefined; return deriveRunRecord({ ...run, status }, await eventsOf(state, view.id), { interrupts, ...(turn < 0 ? {} : { turnIndex: turn + 1 }), ...(control === undefined ? {} : { control }) });
}

/**
 * The view with its record. A record that cannot be read (the run was deleted between the two reads) leaves the view as
 * it was: the answer the route gives does not fail on its record.
 */
export async function withStudioRunRecord<V extends StudioRunView>(state: StudioServerState, view: V): Promise<V> {
  try {
    return { ...view, runRecord: await studioRunRecord(state, view) };
  } catch {
    return view;
  }
}

/** A run's view read with its record: what a run's answer carries. */
export async function readRunViewWithRecord(state: StudioServerState, runId: string): Promise<StudioRunView> {
  return await withStudioRunRecord(state, await readRunView(state, runId));
}

/** One list page's rows, each with its run's record (the same one the run's detail carries), read a few at a time. */
export async function withStudioRunRecords<R extends StudioRunListItem>(state: StudioServerState, rows: readonly R[]): Promise<R[]> {
  const out: R[] = new Array(rows.length);
  let next = 0;
  const work = async () => {
    for (let index = next++; index < rows.length; index = next++) {
      const row = rows[index]!;
      try {
        out[index] = { ...row, runRecord: await studioRunRecord(state, await readRunView(state, row.id)) };
      } catch {
        out[index] = row;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIST_READS_AT_ONCE, rows.length) }, work));
  return out;
}

/**
 * Who stopped the run, as its policy stored it when it was cancelled (runs/cancel.ts), read where the run's view reads its
 * policy (threads/run-views.ts withLink). A run cancelled with no stopper stored has none, and its record names one as before.
 */
async function stoppedByOf(state: StudioServerState, runId: string): Promise<RunRecordControl | undefined> {
  const remote = state.devStore.runStoreExternal ? state.devStore.records.policies : undefined;
  return remote === undefined ? state.devStore.policies.stoppedBy(runId) : await remote.stoppedBy(runId);
}
