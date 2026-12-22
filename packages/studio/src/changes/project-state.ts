// What the project change stream tells: one concern. The whole project as the server reads it now, from the same
// functions `/studio/v1` answers with: each run's status as `GET /runs/{runId}` reports it (`runSummaries`), each
// thread as `GET /threads` reports it (`threadView`, its runs in start order), the pending interrupts as
// `GET /interrupts` lists them, and the tool calls waiting for a person from one helper (calls/tool-waits.ts). So the
// stream says what the endpoints say, by construction. The signature is cheap (light columns only) and moves whenever
// any of those records does; the change hub reads the project again only when it moves.

import { studioProjectState, type StudioChangeRun, type StudioInterrupt, type StudioProjectState } from "@omega/studio-protocol";
import { readInterruptRow, readOpenInterruptRows, readToolWaitingRunIds } from "../calls/tool-waits.js";
import { publicInterruptStatus } from "../interrupts/interrupt-store.js";
import type { StudioServerState } from "../routes/route.js";
import { runSummaries } from "../threads/run-views.js";
import { threadView } from "../threads/thread-views.js";

/**
 * The project as the server reads it now: a run whose owner is gone is marked interrupted and the tool calls nobody
 * waits on are withdrawn first, then the interrupt rows are brought up to date with the runs.
 */
export async function readStudioProjectState(state: StudioServerState): Promise<StudioProjectState> {
  const { interrupts } = state.controls;
  await state.controls.recover();
  await interrupts.syncAll();
  const summaries = await runSummaries(state);
  const waits = await readToolWaitingRunIds(interrupts);
  const attempts = await state.devStore.runStore.index.attempts();
  const links = state.devStore.threads.links();
  const linkOf = new Map(links.map((link) => [link.runId, link]));
  const runsOf = new Map<string, string[]>();
  for (const link of links) if (link.threadId !== null) runsOf.set(link.threadId, [...(runsOf.get(link.threadId) ?? []), link.runId]);
  const runs: StudioChangeRun[] = [...summaries.values()].map((summary) => {
    const link = linkOf.get(summary.id);
    return {
      id: summary.id, threadId: link?.threadId ?? null, entryId: link?.entryId ?? null, status: summary.status, toolCallWaiting: waits.has(summary.id),
      attempt: attempts.get(summary.id) ?? 0, lastCheckpointId: summary.lastCheckpointId ?? null, updatedAt: summary.updatedAt
    };
  });
  const lineage = await state.devStore.lineageRecords.all();
  const threads = state.devStore.threads.list().map((row) => threadView(row, runsOf.get(row.id) ?? [], summaries, waits, lineage));
  const openRows = await readOpenInterruptRows(interrupts);
  const pending = interrupts.external === undefined
    ? openRows.map((row) => interrupts.view(row))
    : await Promise.all(openRows.map((row) => interrupts.viewRow(row)));
  return studioProjectState({ runs, threads, interrupts: pending });
}

/** One string that moves whenever a run's lifecycle, a waiting interrupt, a thread or a run link does. */
export async function studioChangeSignature(state: StudioServerState): Promise<string> {
  const { interrupts } = state.controls;
  const interruptSig = interrupts.external === undefined
    ? interrupts.store.changeSignature()
    : `${await interrupts.external.changeSignature()}|${interrupts.store.changeSignature()}`;
  return [
    await state.devStore.runStore.index.changeSignature(), interruptSig, state.devStore.threads.changeSignature()
  ].join("|");
}

/** An interrupt that stopped waiting, as its record says now (resolved or withdrawn), or undefined when it is gone. */
export async function settledInterrupt(state: StudioServerState, id: string): Promise<StudioInterrupt | undefined> {
  const { interrupts } = state.controls;
  const row = await readInterruptRow(interrupts, id);
  if (row === undefined || publicInterruptStatus(row) === "pending") return undefined;
  return interrupts.external === undefined ? interrupts.view(row) : await interrupts.viewRow(row);
}
