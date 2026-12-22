// The tool calls that wait for a person, as clients see them: one concern. Such a call waits in a `tool` interrupt
// that is pending, or that a decision holds (`resolving`) until the run has taken it: clients see that row pending,
// and the run has not begun the call. A run's detail, run record, totals, trace, a node's Calls and every thread's
// status read these rows through the unified external-aware helpers below, so none of them can count a wait another
// does not.

import { isStudioToolWait, studioShownRunStatus, type StudioKnownRunStatus } from "@omega/studio-protocol";
import { publicInterruptStatus, type StudioInterruptRow, type StudioInterruptStore } from "../interrupts/interrupt-store.js";

/** Local and optional shared/external interrupt stores exposed on `state.controls.interrupts`. */
export interface StudioInterruptRowSource {
  readonly store?: {
    get?(id: string): StudioInterruptRow | undefined;
    forRun?(runId: string): readonly StudioInterruptRow[];
    list?(statuses?: readonly StudioInterruptRow["status"][]): readonly StudioInterruptRow[];
  } | undefined;
  readonly external?: {
    get?(id: string): Promise<StudioInterruptRow | undefined>;
    forRun?(runId: string): Promise<readonly StudioInterruptRow[]>;
    list?(statuses?: readonly StudioInterruptRow["status"][]): Promise<readonly StudioInterruptRow[]>;
  } | undefined;
}

const OPEN_INTERRUPT_STATUSES = ["pending", "resolving"] as const;

/** Whether this row is a tool call waiting for a person, as clients see it. */
export function isToolWaitRow(row: Pick<StudioInterruptRow, "kind" | "status">): boolean {
  return isStudioToolWait({ kind: row.kind, status: publicInterruptStatus(row) });
}

/** One run's tool calls waiting for a person, oldest first (local store only). */
export function runToolWaits(store: StudioInterruptStore, runId: string): StudioInterruptRow[] {
  return store.forRun(runId).filter(isToolWaitRow);
}

/** The runs with a tool call waiting for a person now, by id (local store only). */
export function toolWaitingRunIds(store: StudioInterruptStore): Set<string> {
  return new Set(store.list(OPEN_INTERRUPT_STATUSES).filter(isToolWaitRow).map((row) => row.runId));
}

function mergeInterruptRows(external: readonly StudioInterruptRow[], local: readonly StudioInterruptRow[]): StudioInterruptRow[] {
  if (external.length === 0) return [...local];
  if (local.length === 0) return [...external];
  const seen = new Set<string>();
  const merged: StudioInterruptRow[] = [];
  for (const row of external) {
    if (typeof row.id === "string" && row.id !== "") seen.add(row.id);
    merged.push(row);
  }
  for (const row of local) {
    if (typeof row.id === "string" && row.id !== "" && seen.has(row.id)) continue;
    merged.push(row);
  }
  return merged.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || (a.id ?? "").localeCompare(b.id ?? ""));
}

/** One interrupt row by id across the shared/external store (when configured, taking precedence) and the local SQLite store. */
export async function readInterruptRow(
  interrupts: StudioInterruptRowSource | undefined, id: string
): Promise<StudioInterruptRow | undefined> {
  if (interrupts === undefined) return undefined;
  const external = interrupts.external?.get === undefined ? undefined : await interrupts.external.get(id);
  if (external !== undefined) return external;
  return interrupts.store?.get === undefined ? undefined : interrupts.store.get(id);
}

/** All interrupt rows for one run across both the shared/external store (when configured) and the local SQLite store. */
export async function readRunInterruptRows(interrupts: StudioInterruptRowSource | undefined, runId: string): Promise<StudioInterruptRow[]> {
  if (interrupts === undefined) return [];
  const external = interrupts.external?.forRun === undefined ? [] : await interrupts.external.forRun(runId);
  const local = interrupts.store?.forRun === undefined ? [] : interrupts.store.forRun(runId);
  return mergeInterruptRows(external, local);
}

/** One run's tool calls waiting for a person across external and local interrupt stores, oldest first. */
export async function readRunToolWaits(interrupts: StudioInterruptRowSource | undefined, runId: string): Promise<StudioInterruptRow[]> {
  return (await readRunInterruptRows(interrupts, runId)).filter(isToolWaitRow);
}

/** Shown run status projected consistently from run status + external-aware tool wait rows (`resolving` -> `pending` -> `waiting`). */
export async function readShownRunStatus<S extends StudioKnownRunStatus>(
  interrupts: StudioInterruptRowSource | undefined, runId: string, status: S
): Promise<S | "waiting"> {
  if (status !== "running" && status !== "starting") return status;
  return studioShownRunStatus(status, (await readRunToolWaits(interrupts, runId)).length > 0);
}

/** All open (`pending` or `resolving`) interrupt rows across external and local interrupt stores, oldest first. */
export async function readOpenInterruptRows(interrupts: StudioInterruptRowSource | undefined): Promise<StudioInterruptRow[]> {
  if (interrupts === undefined) return [];
  const external = interrupts.external?.list === undefined ? [] : await interrupts.external.list(OPEN_INTERRUPT_STATUSES);
  const local = interrupts.store?.list === undefined ? [] : interrupts.store.list(OPEN_INTERRUPT_STATUSES);
  return mergeInterruptRows(external, local);
}

/** Run ids with a tool call waiting for a person across external and local interrupt stores: what thread and change views read. */
export async function readToolWaitingRunIds(interrupts: StudioInterruptRowSource | undefined): Promise<Set<string>> {
  return new Set((await readOpenInterruptRows(interrupts)).filter(isToolWaitRow).map((row) => row.runId));
}
