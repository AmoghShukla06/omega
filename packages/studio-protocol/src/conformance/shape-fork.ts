// The shape suite's time-travel pass: on a run of the runnable entry (on a new thread), a dry-run replay, a replay
// (waiting and background), a copy of the thread, and each declared refusal: a bad body, a missing run or thread, and a
// checkpoint that does not fit (a replay from where the run finished); and a thread state write with its refusals.

import type { StudioShapeCall } from "./shape-runs.js";

interface RunBody {
  readonly id?: string;
  readonly checkpoints?: ReadonlyArray<{ readonly id: string; readonly phase: string }>;
}

const enc = encodeURIComponent;

export async function exerciseFork(call: StudioShapeCall, run: { readonly entryId: string; readonly input: unknown }, maxBodyBytes?: number): Promise<string[]> {
  const notApplicable: string[] = ["seedThread 200", "seedThread 502"];
  const threadId = ((await call("POST", "/studio/v1/threads", { body: { entryId: run.entryId, name: "shape suite fork" } })).body as RunBody | undefined)?.id;
  await call("POST", "/studio/v1/runs/no-such-run/fork", { body: { checkpointId: "no-such-checkpoint" } });
  await call("POST", "/studio/v1/threads/no-such-thread/copy", { body: {} });
  await call("POST", "/studio/v1/threads/no-such-thread/state", { body: { values: { shape: 1 } } });
  await call("POST", "/studio/v1/threads/no-such-thread/seed", { body: { supersteps: [{ updates: [{ values: { shape: 1 } }] }] } });
  if (threadId === undefined) { notApplicable.push("copyThread 422", "seedThread 400", "seedThread 413", "seedThread 422"); return notApplicable; }
  const seedOf = `/studio/v1/threads/${enc(threadId)}/seed`;
  await call("POST", seedOf, { body: "{" });
  if (maxBodyBytes !== undefined) await call("POST", seedOf, { body: " ".repeat(maxBodyBytes + 1) });
  else notApplicable.push("seedThread 413");
  await call("POST", seedOf, { body: {} });
  const stateOf = `/studio/v1/threads/${enc(threadId)}/state`;
  await call("POST", `/studio/v1/threads/${enc(threadId)}/copy`, { body: { name: "" } });
  // Before its first run the thread has no state to write (409); a bad body is a 400.
  await call("POST", stateOf, { body: { values: { shape: 1 } } });
  await call("POST", stateOf, { body: { bogus: true } });
  const parent = (await call("POST", `/studio/v1/threads/${enc(threadId)}/runs`, { body: { input: run.input } })).body as RunBody | undefined;
  const checkpoints = parent?.checkpoints ?? [];
  const replayable = checkpoints.find((item) => item.phase !== "finished");
  const finished = checkpoints.find((item) => item.phase === "finished");
  if (parent?.id !== undefined) {
    const fork = `/studio/v1/runs/${enc(parent.id)}/fork`;
    await call("POST", fork, { body: { bogus: true } });
    if (finished !== undefined) await call("POST", fork, { body: { checkpointId: finished.id } });
    if (replayable !== undefined) {
      await call("POST", `${fork}?dryRun=1`, { body: { checkpointId: replayable.id } });
      await call("POST", fork, { body: { checkpointId: replayable.id, reason: "shape suite" } });
      const background = ((await call("POST", fork, { headers: { prefer: "respond-async" }, body: { checkpointId: replayable.id } })).body as
        { run?: RunBody } | undefined)?.run?.id;
      if (background !== undefined) await call("GET", `/studio/v1/runs/${enc(background)}/join`);
    }
    // A state write at a checkpoint no run has (404, as the read answers) and as a node that did not finish there (422), then one at
    // its newest writable checkpoint (201: a paused run).
    await call("POST", stateOf, { body: { values: { shape: 1 }, checkpointId: "no-such-checkpoint" } });
    await call("POST", stateOf, { body: { values: { shape: 1 }, asNode: "no-such-node" } });
    await call("POST", stateOf, { body: { values: { shapeSuite: "state update" }, reason: "shape suite" } });
  }
  const badCopyCp = await call("POST", `/studio/v1/threads/${enc(threadId)}/copy`, { body: { checkpointId: "no-such-checkpoint" } });
  if (badCopyCp.status !== 422) notApplicable.push("copyThread 422");
  await call("POST", `/studio/v1/threads/${enc(threadId)}/copy`, { body: { name: "shape suite copy" } });
  return notApplicable;
}
