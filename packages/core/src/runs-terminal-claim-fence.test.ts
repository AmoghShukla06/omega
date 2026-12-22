import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// finding 5: without a lease store, a worker whose claim was superseded (the run was
// recovered as stale and re-claimed by another worker under a new claim token while the first
// runtime.run was still in flight) must not complete or fail the run the new holder owns.

const agent: AgentSpec = { id: "fence", name: "Fence", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const epoch = Date.parse("2026-06-01T00:00:00Z");
const CLAIM_KEY = "omegaDurableClaim";
// Large enough that neither worker's real-time heartbeat fires during the test.
const recoverStaleAfterMs = 600_000;

type Reply = { content: string } | Error;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A scripted provider whose every call blocks until the test releases it with a reply. */
function scriptedProvider() {
  const calls: { started: ReturnType<typeof deferred<void>>; reply: ReturnType<typeof deferred<Reply>> }[] = [];
  const slot = (index: number) => {
    while (calls.length <= index) calls.push({ started: deferred<void>(), reply: deferred<Reply>() });
    return calls[index]!;
  };
  let next = 0;
  const generate: ModelProvider["generate"] = async () => {
    const call = slot(next++);
    call.started.resolve();
    const reply = await call.reply.promise;
    if (reply instanceof Error) throw reply;
    return { content: reply.content };
  };
  return {
    generate,
    started: (index: number) => slot(index).started.promise,
    release: (index: number, reply: Reply) => slot(index).reply.resolve(reply),
    get count() { return next; }
  };
}

function worker(store: runs.DurableRunStore, generate: ModelProvider["generate"]) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    trace,
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
    tools: new ToolRegistry()
  });
  return new runs.DurableRunController({ store, runtime, trace, heartbeatIntervalMs: 600_000 });
}

const claimOf = (record: runs.DurableRunRecord | undefined) =>
  (record?.metadata as Record<string, unknown> | undefined)?.[CLAIM_KEY];

describe.each(["memory", "file"] as const)("terminal writes are fenced by the claim token without a lease store (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-claim-fence-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function staleHolderScenario() {
    const model = scriptedProvider();
    const a = worker(reopen(), model.generate);
    const b = worker(reopen(), model.generate);
    const queued = await a.submit(agent, { input: "Answer once." });

    // Worker A claims and its runtime call is in flight.
    const dispatchA = a.dispatch(queued.id).then((record) => record, (error: unknown) => error);
    await model.started(0);
    const claimedByA = await reopen().get(queued.id);
    expect(claimedByA?.status).toBe("running");
    const tokenA = claimOf(claimedByA);
    expect(typeof tokenA).toBe("string");

    // A looks stale; worker B recovers the run and re-claims it under a new claim token.
    vi.setSystemTime(epoch + recoverStaleAfterMs + 1);
    const dispatchB = b.dispatchNext({ recoverStaleAfterMs }).then((record) => record, (error: unknown) => error);
    await model.started(1);
    const claimedByB = await reopen().get(queued.id);
    expect(claimedByB?.status).toBe("running");
    const tokenB = claimOf(claimedByB);
    expect(typeof tokenB).toBe("string");
    expect(tokenB).not.toBe(tokenA);
    expect(claimedByB?.startedAt).not.toBe(claimedByA?.startedAt);

    return { model, id: queued.id, dispatchA, dispatchB, tokenB, claimedByB: claimedByB! };
  }

  it("a superseded holder's late success does not complete the new holder's run", async () => {
    const { model, id, dispatchA, dispatchB, tokenB, claimedByB } = await staleHolderScenario();

    // A's runtime resolves late, after B took over.
    model.release(0, { content: "stale answer from A" });
    const lateA = await dispatchA;
    const afterA = await reopen().get(id);
    expect({ status: afterA?.status, output: afterA?.output?.content, claim: claimOf(afterA), startedAt: afterA?.startedAt })
      .toEqual({ status: "running", output: undefined, claim: tokenB, startedAt: claimedByB.startedAt });
    expect((lateA as runs.DurableRunRecord | undefined)?.output?.content).not.toBe("stale answer from A");

    // B's own result is the one that stands.
    model.release(1, { content: "answer from B" });
    expect(await dispatchB).toMatchObject({ id, status: "succeeded", output: { content: "answer from B" } });
    const final = await reopen().get(id);
    expect({ status: final?.status, output: final?.output?.content, claim: claimOf(final) })
      .toEqual({ status: "succeeded", output: "answer from B", claim: tokenB });
    expect(model.count).toBe(2);
  });

  it("a superseded holder's late failure does not fail the new holder's run", async () => {
    const { model, id, dispatchA, dispatchB, tokenB, claimedByB } = await staleHolderScenario();

    // A's runtime rejects late (no retry policy: the plain fail path), after B took over.
    model.release(0, new Error("stale failure from A"));
    const lateA = await dispatchA;
    const afterA = await reopen().get(id);
    expect({ status: afterA?.status, error: afterA?.error ?? "", endedAt: afterA?.endedAt, claim: claimOf(afterA), startedAt: afterA?.startedAt })
      .toEqual({ status: "running", error: "", endedAt: undefined, claim: tokenB, startedAt: claimedByB.startedAt });
    expect((lateA as runs.DurableRunRecord | undefined)?.error).not.toBe("stale failure from A");

    // B's own result is the one that stands.
    model.release(1, { content: "answer from B" });
    expect(await dispatchB).toMatchObject({ id, status: "succeeded", output: { content: "answer from B" } });
    const final = await reopen().get(id);
    expect({ status: final?.status, output: final?.output?.content, claim: claimOf(final) })
      .toEqual({ status: "succeeded", output: "answer from B", claim: tokenB });
    expect(model.count).toBe(2);
  });
});
