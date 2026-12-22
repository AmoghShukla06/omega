// The shape suite's run-action pass: Continue on runs paused before the entry's output node, and resume on
// runs waiting at an approval node (the first runnable entry with a top-level approval node), each through
// its success (waiting and background) and its declared refusals.

import type { StudioShapeCall } from "./shape-runs.js";

export interface StudioShapeApprovalEntry {
  readonly entryId: string;
  /** A top-level `approval` node the entry's runs wait at. */
  readonly nodeId: string;
}

interface RunBody { readonly id?: string; readonly status?: string; readonly lastCheckpointId?: string }

const enc = encodeURIComponent;

export async function exerciseRunActions(
  call: StudioShapeCall, run: { readonly entryId: string; readonly input: unknown }, approval: StudioShapeApprovalEntry | undefined
): Promise<void> {
  const graph = (await call("GET", `/studio/v1/entries/${enc(run.entryId)}/graph`)).body as
    { outputNodeId?: string | null; entryNodeIds?: string[] } | undefined;
  const output = graph?.outputNodeId;
  if (output !== null && output !== undefined && graph?.entryNodeIds?.includes(output) !== true) {
    const paused = async () => (await call("POST", "/studio/v1/runs", {
      body: { entry: run.entryId, input: run.input, breakpoints: { before: [output] } }
    })).body as RunBody | undefined;
    const first = await paused();
    if (first?.id !== undefined) await call("POST", `/studio/v1/runs/${enc(first.id)}/continue`, { body: { checkpointId: first.lastCheckpointId } });
    const second = await paused();
    if (second?.id !== undefined) {
      await call("POST", `/studio/v1/runs/${enc(second.id)}/continue`, { headers: { prefer: "respond-async" }, body: {} });
      await call("GET", `/studio/v1/runs/${enc(second.id)}/join`);
      await call("POST", `/studio/v1/runs/${enc(second.id)}/continue`, { body: { input: "not allowed" } });
    }
    // A run control body resumes a paused run from its last checkpoint (200); on a run that ended it is refused (409).
    const third = await paused();
    if (third?.id !== undefined) {
      await call("POST", `/studio/v1/runs/${enc(third.id)}/resume`, { body: { reason: "shape suite" } });
      await call("POST", `/studio/v1/runs/${enc(third.id)}/resume`, { body: {} });
    }
  }
  await call("POST", "/studio/v1/runs/no-such-run/continue", { body: {} });
  if (approval !== undefined) {
    const waiting = async () => (await call("POST", "/studio/v1/runs", { body: { entry: approval.entryId, input: run.input } })).body as RunBody | undefined;
    const decide = (body: RunBody | undefined) => ({ checkpointId: body?.lastCheckpointId, approval: { nodeId: approval.nodeId, approved: true } });
    const first = await waiting();
    if (first?.id !== undefined) {
      await call("POST", `/studio/v1/runs/${enc(first.id)}/resume`, { body: { checkpointId: first.lastCheckpointId, approval: { nodeId: approval.nodeId, approved: false } } });
      await call("POST", `/studio/v1/runs/${enc(first.id)}/resume`, { body: decide(first) });
    }
    const second = await waiting();
    if (second?.id !== undefined) {
      await call("POST", `/studio/v1/runs/${enc(second.id)}/resume`, { body: { approval: { nodeId: approval.nodeId } } });
      await call("POST", `/studio/v1/runs/${enc(second.id)}/resume`, { headers: { prefer: "respond-async" }, body: decide(second) });
      await call("GET", `/studio/v1/runs/${enc(second.id)}/join`);
    }
  }
  await call("POST", "/studio/v1/runs/no-such-run/resume", { body: { checkpointId: "no-such-checkpoint" } });
}

/** The first runnable entry whose graph has a top-level approval node, from graphs the suite fetched. */
export function approvalEntryOf(
  graphs: ReadonlyArray<{ readonly entryId: string; readonly runnable: boolean; readonly graph: unknown }>
): StudioShapeApprovalEntry | undefined {
  for (const { entryId, runnable, graph } of graphs) {
    if (!runnable) continue;
    const nodes = (graph as { nodes?: Array<{ id: string; kind: string; parentId: string | null }> } | undefined)?.nodes ?? [];
    const node = nodes.find((item) => item.kind === "approval" && item.parentId === null);
    if (node !== undefined) return { entryId, nodeId: node.id };
  }
  return undefined;
}
