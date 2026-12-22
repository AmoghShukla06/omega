import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import type { DurableRunLease } from "./runs-lease-fencing.js";
import { DurableRunPausedError, durableRunPauseRequested } from "./runs-pause.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// one controller dispatches a run, the run goes stale, and the SAME controller recovers
// and re-claims it under a newer lease. The older dispatch finishes last. Its outcome write must
// use the lease it captured at its own claim: it writes nothing, releases nothing and leaves the
// newer claim's held entry and runtime call alone.

const agent: AgentSpec = { id: "reclaim", name: "Reclaim", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const epoch = Date.parse("2026-06-01T00:00:00Z");
const CLAIM_KEY = "omegaDurableClaim";
// Large enough that no real-time heartbeat fires during a test (dispatchNext uses a third of it).
const recoverStaleAfterMs = 600_000;
// Below recoverStaleAfterMs, so the older claim's lease has expired by the time of the re-claim.
const leaseTtlMs = 300_000;
const outcomeKinds = ["run.finished", "run.failed", "run.cancelled", "run.paused"];

type Reply = { content: string } | Error;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A scripted provider whose every call blocks while the test holds its reply; a call may run a hook first. */
function scriptedProvider() {
  const calls: {
    started: ReturnType<typeof deferred<void>>;
    reply: ReturnType<typeof deferred<Reply>>;
    hook?: () => Promise<void>;
  }[] = [];
  const slot = (index: number) => {
    while (calls.length <= index) calls.push({ started: deferred<void>(), reply: deferred<Reply>() });
    return calls[index]!;
  };
  let next = 0;
  const generate: ModelProvider["generate"] = async () => {
    const call = slot(next++);
    call.started.resolve();
    await call.hook?.();
    const reply = await call.reply.promise;
    if (reply instanceof Error) throw reply;
    return { content: reply.content };
  };
  return {
    generate,
    started: (index: number) => slot(index).started.promise,
    release: (index: number, reply: Reply) => slot(index).reply.resolve(reply),
    beforeReply: (index: number, hook: () => Promise<void>) => { slot(index).hook = hook; },
    get count() { return next; }
  };
}

// The caller signal is process-local: a store that persists runs keeps none, so only the dispatch
// that took it from submit() is stopped by it.
class SignalFreeStore extends runs.InMemoryDurableRunStore {
  override async create(run: runs.DurableRunCreate): Promise<runs.DurableRunRecord> {
    const { signal: _signal, ...input } = run.input;
    return super.create({ ...run, input });
  }
}

const claimOf = (record: runs.DurableRunRecord | undefined) =>
  (record?.metadata as Record<string, unknown> | undefined)?.[CLAIM_KEY];

// White-box: the controller's map of leases it wrote at claim (helper as in runs-fencing.test.ts).
const heldLeases = (controller: runs.DurableRunController) =>
  (controller as unknown as { heldLeases: Map<string, DurableRunLease> }).heldLeases;

function harness() {
  const model = scriptedProvider();
  const store = new SignalFreeStore();
  const leases = new runs.InMemoryDurableRunLeaseStore();
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    trace: new InMemoryTraceSink(),
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate: model.generate }),
    tools: new ToolRegistry()
  });
  // The abort signal each runtime call receives, in call order.
  const signals: (AbortSignal | undefined)[] = [];
  const run = runtime.run.bind(runtime);
  runtime.run = (runAgent, input, options) => {
    signals.push(input.signal);
    return run(runAgent, input, options);
  };
  const controller = new runs.DurableRunController({
    store, runtime, trace, leaseStore: leases, leaseTtlMs, heartbeatIntervalMs: 600_000
  });
  return { model, store, leases, trace, signals, controller };
}

type Harness = ReturnType<typeof harness>;
type Settled = { value: runs.DurableRunRecord | undefined } | { error: unknown };
const settle = (work: Promise<runs.DurableRunRecord | undefined>): Promise<Settled> =>
  work.then((value) => ({ value }), (error: unknown) => ({ error }));

interface Reclaim {
  readonly id: string;
  readonly older: Promise<Settled>;
  readonly newer: Promise<Settled>;
  readonly newerToken: string;
  readonly newerClaim: runs.DurableRunRecord;
}

/**
 * The older dispatch claims and its runtime call 0 is in flight; Date moves past the stale threshold
 * and the lease's expiry; the same controller recovers and re-claims the run, and call 1 starts.
 */
async function reclaimOnOneController(h: Harness, options: {
  readonly submit?: runs.DurableRunSubmitOptions;
  readonly signal?: AbortSignal;
  readonly whileOlderRuns?: (id: string) => Promise<void>;
  readonly advance?: (ms: number) => void;
} = {}): Promise<Reclaim> {
  const advance = options.advance ?? ((ms: number) => vi.setSystemTime(new Date().getTime() + ms));
  const queued = await h.controller.submit(agent, {
    input: "Answer once.",
    ...(options.signal !== undefined ? { signal: options.signal } : {})
  }, options.submit ?? {});
  const older = settle(h.controller.dispatch(queued.id));
  await h.model.started(0);
  const olderClaim = await h.store.get(queued.id);
  const olderLease = await h.leases.readLease(queued.id);
  expect(olderClaim?.status).toBe("running");
  expect(typeof olderLease?.fenceToken).toBe("string");
  await options.whileOlderRuns?.(queued.id);

  advance(recoverStaleAfterMs + 1);
  expect(new Date().getTime()).toBeGreaterThan(Date.parse(olderLease!.expiresAt));
  const newer = settle(h.controller.dispatchNext({ recoverStaleAfterMs }));
  await h.model.started(1);
  const newerClaim = await h.store.get(queued.id);
  const newerLease = await h.leases.readLease(queued.id);
  expect(newerClaim?.status).toBe("running");
  expect(claimOf(newerClaim)).not.toBe(claimOf(olderClaim));
  expect(newerClaim?.startedAt).not.toBe(olderClaim?.startedAt);
  expect(typeof newerLease?.fenceToken).toBe("string");
  expect(newerLease?.fenceToken).not.toBe(olderLease?.fenceToken);
  expect(heldLeases(h.controller).get(queued.id)?.fenceToken).toBe(newerLease?.fenceToken);
  return { id: queued.id, older, newer, newerToken: newerLease!.fenceToken, newerClaim: newerClaim! };
}

/** After the older dispatch settled: the newer claim's lease, held entry, record and runtime call are intact. */
async function expectNewerClaimIntact(h: Harness, r: Reclaim, older: Settled): Promise<void> {
  expect((await h.leases.readLease(r.id))?.fenceToken).toBe(r.newerToken);
  expect(heldLeases(h.controller).get(r.id)?.fenceToken).toBe(r.newerToken);
  const record = await h.store.get(r.id);
  expect({
    status: record?.status, claim: claimOf(record), startedAt: record?.startedAt,
    output: record?.output, error: record?.error ?? "", endedAt: record?.endedAt
  }).toEqual({
    status: "running", claim: claimOf(r.newerClaim), startedAt: r.newerClaim.startedAt,
    output: undefined, error: "", endedAt: undefined
  });
  expect(h.signals).toHaveLength(2);
  expect(h.signals[1]?.aborted).toBe(false);
  expect(h.trace.events.filter((event) => outcomeKinds.includes(event.kind)).map((event) => event.kind)).toEqual([]);
  expect(older).toEqual({ value: expect.objectContaining({ id: r.id, status: "running" }) });
}

/** The newer dispatch finishes with its own answer and its own write releases the lease. */
async function expectNewerFinishes(h: Harness, r: Reclaim): Promise<void> {
  h.model.release(1, { content: "answer from the newer claim" });
  expect(await r.newer).toEqual({
    value: expect.objectContaining({ id: r.id, status: "succeeded", output: expect.objectContaining({ content: "answer from the newer claim" }) })
  });
  const final = await h.store.get(r.id);
  expect({ status: final?.status, output: final?.output?.content, claim: claimOf(final) })
    .toEqual({ status: "succeeded", output: "answer from the newer claim", claim: claimOf(r.newerClaim) });
  expect(await h.leases.readLease(r.id)).toBeUndefined();
  expect(heldLeases(h.controller).size).toBe(0);
  expect(h.model.count).toBe(2);
}

describe("an older dispatch that finishes after a same-controller re-claim keeps the newer claim's lease", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("(a) the older call resolves: its completion releases nothing of the newer claim", async () => {
    const h = harness();
    const r = await reclaimOnOneController(h);
    h.model.release(0, { content: "late answer from the older claim" });
    await expectNewerClaimIntact(h, r, await r.older);
    await expectNewerFinishes(h, r);
  });

  it("(b) the older call rejects with no retry option: its failure releases nothing of the newer claim", async () => {
    const h = harness();
    const r = await reclaimOnOneController(h);
    h.model.release(0, new Error("late failure from the older claim"));
    await expectNewerClaimIntact(h, r, await r.older);
    await expectNewerFinishes(h, r);
  });

  it("(c) the older dispatch's caller signal aborts after the re-claim: its cancel releases nothing of the newer claim", async () => {
    const h = harness();
    const caller = new AbortController();
    const r = await reclaimOnOneController(h, { signal: caller.signal });
    caller.abort();
    const older = await r.older;
    expect(h.signals[0]?.aborted).toBe(true);
    h.model.release(0, { content: "ignored answer from the aborted older call" });
    await expectNewerClaimIntact(h, r, older);
    await expectNewerFinishes(h, r);
  });

  it("(d) the older dispatch passes its deadline after the re-claim: its deadline failure releases nothing of the newer claim", async () => {
    // The deadline is a setTimeout (runs-supervision.ts): fake it too, and move the clock with it.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(epoch);
    const maxDurationMs = 900_000;
    const h = harness();
    // The older deadline is due at epoch + maxDurationMs, the newer one at the re-claim + maxDurationMs.
    const r = await reclaimOnOneController(h, { submit: { maxDurationMs }, advance: (ms) => vi.advanceTimersByTime(ms) });
    vi.advanceTimersByTime(maxDurationMs - (recoverStaleAfterMs + 1));
    const older = await r.older;
    expect(h.signals[0]?.aborted).toBe(true);
    h.model.release(0, { content: "ignored answer from the older call past its deadline" });
    await expectNewerClaimIntact(h, r, older);
    await expectNewerFinishes(h, r);
  });

  // A pause request is bound to the claim's startedAt (runs.ts pauseRequestedFor), so the older
  // dispatch's probe answers true only before the re-claim. The probe fires then; the older call
  // returns or throws after the re-claim, and the controller writes the honoured pause.
  async function pauseHonouredBeforeReclaim(h: Harness): Promise<Reclaim> {
    const check = deferred<void>();
    const checked = deferred<boolean>();
    h.model.beforeReply(0, async () => {
      await check.promise;
      checked.resolve(await durableRunPauseRequested());
    });
    return reclaimOnOneController(h, {
      whileOlderRuns: async (id) => {
        const requested = await h.controller.pause(id, "Pause the older claim.");
        expect(requested.status).toBe("running");
        check.resolve();
        expect(await checked.promise).toBe(true);
      }
    });
  }

  it("(e1) the older call honoured a pause and returns: its pause write releases nothing of the newer claim", async () => {
    const h = harness();
    const r = await pauseHonouredBeforeReclaim(h);
    h.model.release(0, { content: "answer from the older call that honoured a pause" });
    await expectNewerClaimIntact(h, r, await r.older);
    await expectNewerFinishes(h, r);
  });

  it("(e2) the older call honoured a pause and throws: its pause write releases nothing of the newer claim", async () => {
    const h = harness();
    const r = await pauseHonouredBeforeReclaim(h);
    h.model.release(0, new DurableRunPausedError([], "next-step"));
    await expectNewerClaimIntact(h, r, await r.older);
    await expectNewerFinishes(h, r);
  });
});
