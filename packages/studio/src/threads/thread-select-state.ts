// What a thread list's `select` of `values` and `interrupts` reads: a thread's current state head and its pending interrupts.
// The head rule is thread-head.ts's, the one GET /studio/v1/threads/{id}/state uses, so the two never disagree.

import { readInterruptView } from "../interrupts/read-view.js";
import type { JsonObject } from "@omega/core";
import type { StudioInterrupt, StudioThread } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { runState } from "./history-view.js";
import { priorFor } from "./thread-messages.js";
import { threadHead } from "./thread-head.js";
import { readOpenInterruptRows } from "../calls/tool-waits.js";
import { runInThreadScope, runInThreadScopeOnSeam } from "./run-views.js";

/** A thread's current state values (null before any run), as getThreadState shows them. */
export async function selectedThreadValues(state: StudioServerState, threadId: string): Promise<JsonObject | null> {
  const head = await threadHead(state, threadId);
  return head === undefined ? null : runState(head.view, await priorFor(state, head.view)).values;
}

/**
 * The page's threads with the `values` and/or `interrupts` the caller selected; other threads fields are untouched.
 * Values are read one page thread at a time. A run that cannot be read fails the whole list with that error, where
 * GET /studio/v1/threads/{id}/state fails only for its own thread.
 */
export async function withSelectedState(
  state: StudioServerState, page: readonly StudioThread[], select: readonly string[], scope: Readonly<Record<string, string>> | undefined
): Promise<StudioThread[]> {
  const wantValues = select.includes("values"), wantInterrupts = select.includes("interrupts");
  const pending = new Map<string, StudioInterrupt[]>();
  if (wantInterrupts) {
    const { interrupts } = state.controls;
    state.controls.recover(); // As listInterrupts does: once per list, never per thread.
    await interrupts.syncAll();
    const onPage = new Set(page.map((thread) => thread.id));
    for (const row of await readOpenInterruptRows(interrupts)) {
      const view = interrupts.external === undefined ? interrupts.view(row) : await interrupts.viewRow(row);
      // Only the pages' threads, and only an interrupt whose run is inside the caller's scope, as listInterrupts requires.
      const inScope = state.devStore.runStoreExternal ? await runInThreadScopeOnSeam(state, row.runId, scope) : runInThreadScope(state, row.runId, scope);
      if (view.status !== "pending" || view.threadId === null || !onPage.has(view.threadId) || !inScope) continue;
      const projected = state.calls.contentLane !== "off" ? view : await readInterruptView(state, view);
      const items = pending.get(view.threadId);
      if (items === undefined) pending.set(view.threadId, [projected]); else items.push(projected);
    }
  }
  const out: StudioThread[] = [];
  for (const thread of page) {
    out.push({
      ...thread,
      ...(wantValues ? { values: await selectedThreadValues(state, thread.id) } : {}),
      ...(wantInterrupts ? { interrupts: pending.get(thread.id) ?? [] } : {})
    });
  }
  return out;
}
