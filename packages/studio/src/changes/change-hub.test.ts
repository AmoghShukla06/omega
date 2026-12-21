// The change hub on its own, with fake sources (no server, no store): a listener gets a snapshot read after it
// asked, then one numbered change per difference and none for a read that changed nothing; the store's signature
// moving wakes it; a read that fails is tried again at the next poll though nothing moved; the last listener leaving
// stops the timers and the watch, and the next one starts from a fresh read.
import { describe, expect, it } from "vitest";
import { EMPTY_STUDIO_PROJECT_STATE, type StudioChangeDelta, type StudioInterrupt, type StudioProjectState } from "@omega/studio-protocol";
import { StudioChangeHub, type StudioChangeSources } from "./change-hub.js";

const run = (id: string, status: "running" | "succeeded") => ({
  id, threadId: null, entryId: null, status, toolCallWaiting: false, attempt: 1, lastCheckpointId: null, updatedAt: "2026-10-15T00:00:00.000Z"
});
const project = (runs: ReturnType<typeof run>[]): StudioProjectState =>
  ({ ...EMPTY_STUDIO_PROJECT_STATE, runs: Object.fromEntries(runs.map((item) => [item.id, item])) });

function fakes() {
  const state = { project: EMPTY_STUDIO_PROJECT_STATE, signature: "0", reads: 0, fail: 0, watching: 0, wake: () => undefined as void };
  const sources: StudioChangeSources = {
    read: async () => {
      state.reads += 1;
      if (state.fail > 0) { state.fail -= 1; throw new Error("database is locked"); }
      return state.project;
    },
    signature: () => state.signature,
    settled: () => undefined,
    recover: () => undefined,
    watch: (wake) => { state.watching += 1; state.wake = wake; return () => { state.watching -= 1; }; }
  };
  return { state, hub: new StudioChangeHub(sources, 10, 1_000) };
}

const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };

describe("the change hub", () => {
  it("a snapshot read after the listener asked, then one numbered change per difference; the signature wakes it", async () => {
    const { state, hub } = fakes();
    state.project = project([run("a", "running")]);
    const deltas: StudioChangeDelta[] = [];
    const subscription = await hub.open((delta) => deltas.push(delta));
    expect(subscription.snapshot).toMatchObject({ kind: "studio.snapshot", seq: 0, epoch: hub.epoch, runs: [run("a", "running")] });
    expect(state.watching).toBe(1);
    state.wake();
    await until(() => state.reads >= 2);
    expect(deltas, "a read that changed nothing is no change").toEqual([]);
    state.project = project([run("a", "succeeded"), run("b", "running")]);
    state.signature = "1";
    await until(() => deltas.length > 0);
    expect(deltas.map((delta) => [delta.seq, delta.runs.map((item) => `${item.id}:${item.status}`)])).toEqual([[1, ["a:succeeded", "b:running"]]]);
    subscription.close();
    expect(state.watching).toBe(0);
  });

  it("a read that fails is tried again at the next poll although nothing moved; a first read that fails refuses the listener", async () => {
    const { state, hub } = fakes();
    state.fail = 1;
    await expect(hub.open(() => undefined)).rejects.toThrow("database is locked");
    expect(state.watching, "the refused listener left: nothing watches").toBe(0);
    const deltas: StudioChangeDelta[] = [];
    const subscription = await hub.open((delta) => deltas.push(delta));
    state.project = project([run("a", "running")]);
    state.fail = 1;
    state.signature = "1";
    await until(() => deltas.length > 0);
    expect(state.reads, "the failed read and the one after it").toBeGreaterThanOrEqual(4);
    expect(deltas.map((delta) => delta.runs.map((item) => item.id))).toEqual([["a"]]);
    subscription.close();
  });

  it("the next listener after the last one left starts from a fresh read, numbered on from the same epoch", async () => {
    const { state, hub } = fakes();
    const first = await hub.open(() => undefined);
    state.project = project([run("a", "running")]);
    state.wake();
    await until(() => state.reads >= 2);
    first.close();
    state.project = project([run("a", "succeeded")]);
    const second = await hub.open(() => undefined);
    expect(second.snapshot.runs).toEqual([run("a", "succeeded")]);
    expect(second.snapshot.epoch).toBe(first.snapshot.epoch);
    expect(second.snapshot.seq).toBeGreaterThanOrEqual(first.snapshot.seq);
    second.close();
  });

  it("awaits async settled interrupt lookups so deltas keep resolved details and retries transient lookup failures", async () => {
    const pending: StudioInterrupt = {
      id: "int_ext_1",
      runId: "run_1",
      threadId: "thread_1",
      entryId: "entry_1",
      workflowId: "wf_1",
      kind: "tool",
      nodeId: "agent",
      label: "write_file",
      key: "call_1",
      checkpointId: "cp_1",
      reason: "Approve write",
      input: null,
      answerSchema: null,
      breakpoint: null,
      expiresAt: null,
      since: "2026-12-18T00:00:00.000Z",
      decisions: ["approve", "reject", "respond"],
      status: "pending",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      resolution: null
    };
    const resolved: StudioInterrupt = {
      ...pending,
      status: "resolved",
      updatedAt: "2026-12-18T00:00:05.000Z",
      resolution: {
        decision: "approve",
        reason: "Looks good",
        answer: null,
        actor: "reviewer",
        resolvedAt: "2026-12-18T00:00:05.000Z",
        receiptId: "receipt_1"
      }
    };
    const gone: StudioInterrupt = { ...pending, id: "int_gone" };

    let current: StudioProjectState = {
      ...EMPTY_STUDIO_PROJECT_STATE,
      interrupts: { [pending.id]: pending, [gone.id]: gone }
    };
    let signature = "0";
    let failSettled = 1;
    const sources: StudioChangeSources = {
      read: async () => current,
      signature: () => signature,
      settled: async (id) => {
        if (failSettled > 0) {
          failSettled -= 1;
          throw new Error("transient external lookup failure");
        }
        return id === resolved.id ? resolved : undefined;
      },
      recover: () => undefined,
      watch: () => () => undefined
    };

    const hub = new StudioChangeHub(sources, 10, 1_000);
    const deltas: StudioChangeDelta[] = [];
    const subscription = await hub.open((delta) => deltas.push(delta));
    expect(subscription.snapshot.interrupts.map((item) => item.id).sort()).toEqual(["int_ext_1", "int_gone"]);

    current = EMPTY_STUDIO_PROJECT_STATE;
    signature = "1";
    await until(() => deltas.length > 0);

    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.interrupts).toEqual([resolved]);
    expect(deltas[0]?.removedInterruptIds).toEqual(["int_gone"]);
    subscription.close();
  });
});
