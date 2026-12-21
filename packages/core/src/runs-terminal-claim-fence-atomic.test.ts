import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DurableRunController,
  FileDurableRunStore,
  InMemoryDurableRunStore,
  SqliteDurableRunStore,
  type AgentSpec,
  type DurableRunPatch,
  type DurableRunRecord,
  type DurableRunStore,
  type OmegaRuntime,
  type RunOutput
} from "./index.js";

// finding 5: the claim check on a dispatch's terminal write is made by the store under its
// write lock, so a re-claim that lands after the controller's own read still refuses the write.

const agent: AgentSpec = { id: "fence-atomic", name: "Fence", instructions: "Work.", model: "echo" };
const CLAIM_KEY = "omegaDurableClaim";
const output: RunOutput = {
  id: "result", agentId: agent.id, sessionId: "s", content: "stale answer", messages: [],
  toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace"
};

const claimOf = (record: DurableRunRecord | undefined) =>
  (record?.metadata as Record<string, unknown> | undefined)?.[CLAIM_KEY];

/**
 * The store, except that just before the terminal update with `status` lands, another worker
 * recovers the run and re-claims it under claim "claim_other". The intercepted patch object is
 * handed on unchanged.
 */
function racingStore(inner: DurableRunStore & Required<Pick<DurableRunStore, "heartbeat">>, status: string) {
  const recover = inner as unknown as {
    recoverStale(id: string, startedAt: string | undefined, checkpoint: { status: "queued"; reason: string }, patch: DurableRunPatch): Promise<DurableRunRecord | undefined>;
    claim(id: string, patch: DurableRunPatch, expected?: string): Promise<unknown>;
  };
  let raced = false;
  return new Proxy(inner, {
    get(target, key, receiver) {
      if (key === "update") {
        return async (id: string, patch: DurableRunPatch) => {
          if (!raced && patch.status === status) {
            raced = true;
            const current = await target.get(id);
            await recover.recoverStale(id, current?.startedAt, { status: "queued", reason: "Re-claimed by another worker." }, { status: "queued" });
            await recover.claim(id, { status: "running", startedAt: "2099-01-01T00:00:00.000Z", metadata: { [CLAIM_KEY]: "claim_other" } }, "queued");
          }
          return target.update(id, patch);
        };
      }
      const value = Reflect.get(target, key, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
});

async function openStore(kind: "memory" | "file" | "sqlite") {
  if (kind === "memory") return new InMemoryDurableRunStore();
  const dir = await mkdtemp(join(tmpdir(), "omega-claim-fence-atomic-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  if (kind === "file") return new FileDurableRunStore(join(dir, "runs.json"));
  const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
  cleanup.unshift(() => store.close());
  return store;
}

describe.each(["memory", "file", "sqlite"] as const)("a dispatch's terminal write is claim-checked under the store lock (%s)", (kind) => {
  it.each([
    ["succeeded", async () => output],
    ["failed", async () => { throw new Error("stale failure"); }]
  ] as const)("a re-claim that races the %s write keeps the new claim's running record", async (status, run) => {
    const inner = await openStore(kind);
    const store = racingStore(inner as DurableRunStore & Required<Pick<DurableRunStore, "heartbeat">>, status);
    const controller = new DurableRunController({ store, runtime: { run } as unknown as OmegaRuntime, heartbeatIntervalMs: 600_000 });
    const queued = await controller.submit(agent, { input: "Work once." });

    const late = await controller.dispatch(queued.id);
    const stored = await inner.get(queued.id);
    expect({ status: stored?.status, claim: claimOf(stored), output: stored?.output, error: stored?.error ?? "", endedAt: stored?.endedAt })
      .toEqual({ status: "running", claim: "claim_other", output: undefined, error: "", endedAt: undefined });
    expect({ status: late.status, claim: claimOf(late) }).toEqual({ status: "running", claim: "claim_other" });
  });
});
