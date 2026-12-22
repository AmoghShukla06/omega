// Known issues, "Durable runs and governed processes": each test asserts what the code does today.
// Its name says what a user should expect instead, then what happens today. A test whose name
// starts with "fixed:" pins an issue that has been fixed, so the fix cannot regress.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  DurableRunController,
  InMemoryDurableRunLeaseStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  OmegaDurableTaskEpochTenancyError,
  OmegaRuntime,
  compensateOmegaDurableTaskEpoch,
  createContextLease,
  createOmegaDurableTaskMemoryWriteCompensator,
  createOmegaDurableTaskMemoryWriteStep,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type AgentSpec,
  type RunInput,
  type RunOutput
} from "@omega/core";

const agent: AgentSpec = {
  id: "reporter",
  name: "Reporter",
  instructions: "Write the nightly report.",
  model: "echo",
  tools: []
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A runtime whose run() waits until release() is called. */
function slowRuntime(): { runtime: OmegaRuntime; release: () => void } {
  let release: () => void = () => {};
  const runtime = {
    run: (_agent: AgentSpec, input: RunInput) => new Promise<RunOutput>((resolve) => {
      release = () => resolve({
        id: "run", agentId: agent.id, sessionId: input.sessionId ?? "s", content: "done", messages: [],
        toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace"
      });
    })
  } as unknown as OmegaRuntime;
  return { runtime, release: () => release() };
}

test("fixed: a lease is renewed while its run still works, so another host does not take the run", async () => {
  const store = new InMemoryDurableRunStore();
  const leases = new InMemoryDurableRunLeaseStore();
  const slow = slowRuntime();
  const hostA = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, leaseTtlMs: 300 });
  const hostB = new DurableRunController({ runtime: new OmegaRuntime(), store, leaseStore: leases, leaseTtlMs: 300 });

  const run = await hostA.submit(agent, { input: "Summarise last night's orders." });
  const working = hostA.dispatch(run.id, { workerId: "worker-a", metadata: { leaseHost: "host-a" } });

  // Host A is still working, and its heartbeat keeps the lease alive past leaseTtlMs.
  await sleep(600);
  assert.equal(await hostB.claimNext({ recoverStaleAfterMs: 0, workerId: "worker-b" }), undefined);

  slow.release();
  assert.equal((await working).status, "succeeded");
});

test("fixed: a run held by a live lease does not stop recovery of other stale runs", async () => {
  const store = new InMemoryDurableRunStore();
  const leases = new InMemoryDurableRunLeaseStore();
  const runtime = new OmegaRuntime();
  const longLease = new DurableRunController({ runtime, store, leaseStore: leases, leaseTtlMs: 60_000 });
  const shortLease = new DurableRunController({ runtime, store, leaseStore: leases, leaseTtlMs: 1 });

  const slow = await longLease.submit(agent, { input: "A long report that host A is still writing." });
  await sleep(2);
  const orphan = await shortLease.submit(agent, { input: "A report whose host died." });
  await longLease.claim(slow.id, { metadata: { leaseHost: "host-a" } });
  await shortLease.claim(orphan.id, { metadata: { leaseHost: "host-c" } });
  await sleep(50); // host C's lease has expired; host A's has not

  const recovered = await shortLease.claimNext({ recoverStaleAfterMs: 0, workerId: "worker-b" });
  assert.equal(recovered?.id, orphan.id, "the dead host's run is recovered");
  assert.equal((await store.get(slow.id))?.status, "running", "the live host's run is left alone");
});

// "A journal shared by tenants keeps their steps apart only by key".
const at = "2026-10-22T09:00:00.000Z";
const digest = { taskId: "nightly-digest", epochId: "2026-10-22" } as const;

/** One tenant's nightly digest: it remembers a note for its organization, then mails a summary. */
async function nightlyDigest(
  shared: {
    readonly memory: InMemoryMemoryStore;
    readonly journal: InMemoryOmegaDurableTaskJournalStore;
    readonly rollbackStore: InMemoryOmegaDurableTaskMemoryRollbackBundleStore;
  },
  orgId: string,
  options: { readonly epochId?: string; readonly mailFails?: boolean; readonly consolidation?: boolean } = {}
) {
  const { memory, journal, rollbackStore } = shared;
  const block = (await memory.listBlocks())[0]
    ?? await memory.createBlock({ label: "digest", content: "", scope: "agent", agentIds: ["digest-bot"] });
  const lease = createContextLease({ id: "lease-digest", issuer: { id: "lead" },
    holder: { id: "digest-bot", agentId: "digest-bot" }, refs: [{ kind: "memory", id: block.id }],
    permissions: ["write_back"], createdAt: at });
  return await runOmegaDurableTaskEpoch({
    taskId: digest.taskId, epochId: options.epochId ?? digest.epochId, journal, at,
    tenancy: { orgId },
    steps: [
      createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory, rollbackStore, lease, actorAgentId: "digest-bot", ...(options.consolidation === true ? { consolidation: {} } : {}),
        record: { scope: "agent", agentId: "digest-bot", orgId, content: `${orgId}: invoices close on the 25th.`, tags: [], importance: 0.8 } }),
      { stepId: "mail", stepKind: "activity", handler: () => {
        if (options.mailFails === true) throw new Error("mail server down");
        return { result: { mailedTo: orgId } };
      } }
    ]
  });
}

const REPO = join(import.meta.dirname, "../../../..");

const orgsOf = (records: readonly { readonly orgId?: string }[]) => records.map((record) => record.orgId ?? "(none)").sort();

test("each tenant's activity on a shared journal runs for that tenant when the epoch names its tenancy", async () => {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const charged: string[] = [];
  const charge = (orgId: string, withTenancy: boolean) => runOmegaDurableTaskEpoch({
    taskId: "nightly-charge", epochId: withTenancy ? "with-tenancy" : "without", journal, at,
    ...(withTenancy ? { tenancy: { orgId } } : {}),
    steps: [{ stepId: "charge", stepKind: "activity", handler: () => {
      charged.push(orgId);
      return { result: { chargedFor: orgId } };
    } }]
  });

  await charge("acme", false);
  const globexWithout = await charge("globex", false);
  // No tenancy: globex's step is acme's entry, replayed. globex is not charged and gets acme's result.
  assert.deepEqual([globexWithout.steps[0]!.replayed, globexWithout.steps[0]!.result], [true, { chargedFor: "acme" }]);

  await charge("acme", true);
  const globexWith = await charge("globex", true);
  assert.deepEqual([globexWith.steps[0]!.replayed, globexWith.steps[0]!.result], [false, { chargedFor: "globex" }]);
  assert.deepEqual(charged, ["acme", "acme", "globex"]);
});

test("each tenant's compute step on a shared journal keeps its own result when the epoch names its tenancy; without one, the second runs again and its result is refused", async () => {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const ran: string[] = [];
  const total = (orgId: string, withTenancy: boolean) => runOmegaDurableTaskEpoch({
    taskId: "nightly-total", epochId: withTenancy ? "with-tenancy" : "without", journal, at,
    ...(withTenancy ? { tenancy: { orgId } } : {}),
    steps: [{ stepId: "total", stepKind: "compute", handler: () => {
      ran.push(orgId);
      return { result: { totalFor: orgId } };
    } }]
  });

  await total("acme", false);
  // No tenancy: globex's compute step is not replayed. It runs, and the journal refuses its different result.
  await assert.rejects(total("globex", false), /journal transition conflict for .*: cannot replace succeeded with succeeded/);

  await total("acme", true);
  const globexWith = await total("globex", true);
  assert.deepEqual([globexWith.steps[0]!.replayed, globexWith.steps[0]!.result], [false, { totalFor: "globex" }]);
  assert.deepEqual(ran, ["acme", "globex", "acme", "globex"]);
});

test("one tenant's replay, recovery plan and compensation of a shared epoch cover its own steps when they name its tenancy", async () => {
  const shared = {
    memory: new InMemoryMemoryStore(),
    journal: new InMemoryOmegaDurableTaskJournalStore(),
    rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore()
  };
  const acme = await nightlyDigest(shared, "acme");
  const globex = await nightlyDigest(shared, "globex", { mailFails: true });
  assert.deepEqual([acme.status, globex.status], ["succeeded", "failed"]);
  // Each tenant's memory_write step had its own key and wrote its own record.
  assert.notEqual(acme.steps[0]!.idempotencyKey, globex.steps[0]!.idempotencyKey);
  assert.deepEqual(orgsOf(await shared.memory.list()), ["acme", "globex"]);

  // The epoch holds entries of two tenancies (each entry records its epoch's tenancy). Without a tenancy, replay, recovery
  // planning and compensation refuse it: none hands acme globex's steps, and nothing is undone.
  const refused = (operation: string) => (error: unknown) =>
    error instanceof OmegaDurableTaskEpochTenancyError && error.operation === operation && error.reason === "mixed" &&
    error.tenancies.map((group) => group.orgId).join() === "acme,globex";
  const compensator = createOmegaDurableTaskMemoryWriteCompensator({ memory: shared.memory, rollbackStore: shared.rollbackStore, actorAgentId: "lead" });
  await assert.rejects(replayOmegaDurableTaskEpoch({ ...digest, journal: shared.journal, at }), refused("replay"));
  await assert.rejects(planOmegaDurableTaskRecovery({ ...digest, journal: shared.journal, at }), refused("plan"));
  await assert.rejects(compensateOmegaDurableTaskEpoch({ ...digest, journal: shared.journal, at, compensate: compensator }), refused("compensate"));
  assert.deepEqual((await shared.journal.list({ ...digest, stepId: "remember" })).map((entry) => entry.status), ["succeeded", "succeeded"]);
  assert.deepEqual(orgsOf(await shared.memory.list()), ["acme", "globex"]);

  // With the tenancy, each call reads that tenant's entries only.
  const globexTenancy = { tenancy: { orgId: "globex" } };
  const replay = await replayOmegaDurableTaskEpoch({ ...digest, ...globexTenancy, journal: shared.journal, at });
  assert.deepEqual(replay.steps.map((step) => [step.stepId, step.status]).sort(), [["mail", "failed"], ["remember", "succeeded"]]);
  const plan = await planOmegaDurableTaskRecovery({ ...digest, ...globexTenancy, journal: shared.journal, at });
  assert.deepEqual([plan.decision, plan.counts.totalRecords], ["needs_compensation", 2]);
  const compensation = await compensateOmegaDurableTaskEpoch({ ...digest, ...globexTenancy, journal: shared.journal, at, compensate: compensator });
  assert.equal(compensation.compensated, 1);
  assert.deepEqual(orgsOf(await shared.memory.list()), ["acme"]);
  // acme's entries are unchanged, and its own replay reads its two succeeded steps.
  assert.deepEqual((await shared.journal.list({ ...digest, stepId: "remember" })).map((entry) => entry.status).sort(), ["compensated", "succeeded"]);
  const acmeReplay = await replayOmegaDurableTaskEpoch({ ...digest, tenancy: { orgId: "acme" }, journal: shared.journal, at });
  assert.deepEqual(acmeReplay.steps.map((step) => [step.stepId, step.status]).sort(), [["mail", "succeeded"], ["remember", "succeeded"]]);
});

test("workaround: an epochId that names the tenant keeps replay, recovery and compensation to that tenant's steps", async () => {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const acmeShared = { memory: new InMemoryMemoryStore(), journal, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore() };
  const globexShared = { memory: new InMemoryMemoryStore(), journal, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore() };
  const acmeEpoch = { taskId: digest.taskId, epochId: `${digest.epochId}/acme` };
  await nightlyDigest(acmeShared, "acme", { epochId: acmeEpoch.epochId, mailFails: true });
  await nightlyDigest(globexShared, "globex", { epochId: `${digest.epochId}/globex` });

  const replay = await replayOmegaDurableTaskEpoch({ ...acmeEpoch, journal, at });
  assert.equal(replay.steps.length, 2);
  const plan = await planOmegaDurableTaskRecovery({ ...acmeEpoch, journal, at });
  assert.deepEqual([plan.decision, plan.counts.totalRecords], ["needs_compensation", 2]);
  const compensation = await compensateOmegaDurableTaskEpoch({ ...acmeEpoch, journal, at,
    compensate: createOmegaDurableTaskMemoryWriteCompensator({ memory: acmeShared.memory, rollbackStore: acmeShared.rollbackStore, actorAgentId: "lead" }) });
  assert.equal(compensation.compensated, 1);
  assert.deepEqual([orgsOf(await acmeShared.memory.list()), orgsOf(await globexShared.memory.list())], [[], ["globex"]]);
  assert.deepEqual((await journal.list({ taskId: digest.taskId, epochId: `${digest.epochId}/globex` })).map((entry) => entry.status), ["succeeded", "succeeded"]);
});

test("compensating one tenant's own epoch undoes only its writes; on a memory store tenants share, record-scoped rollback preserves another tenant's later record", async () => {
  const shared = {
    memory: new InMemoryMemoryStore(),
    journal: new InMemoryOmegaDurableTaskJournalStore(),
    rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore()
  };
  const acmeEpoch = { taskId: digest.taskId, epochId: `${digest.epochId}/acme` };
  await nightlyDigest(shared, "acme", { epochId: acmeEpoch.epochId, mailFails: true });
  await nightlyDigest(shared, "globex", { epochId: `${digest.epochId}/globex` }); // globex writes after acme's step
  assert.deepEqual(orgsOf(await shared.memory.list()), ["acme", "globex"]);

  // acme's epoch uses record-scoped rollback, deleting only acme's written record and preserving globex's later record.
  const compensation = await compensateOmegaDurableTaskEpoch({ ...acmeEpoch, journal: shared.journal, at,
    compensate: createOmegaDurableTaskMemoryWriteCompensator({ memory: shared.memory, rollbackStore: shared.rollbackStore, actorAgentId: "lead" }) });
  assert.equal(compensation.compensated, 1);
  assert.deepEqual(orgsOf(await shared.memory.list()), ["globex"]);
  // globex's own epoch still reads as succeeded and its record remains intact.
  assert.deepEqual((await shared.journal.list({ taskId: digest.taskId, epochId: `${digest.epochId}/globex` })).map((entry) => entry.status), ["succeeded", "succeeded"]);

  // The run options page says so, for a step with or without consolidation.
  const options = readFileSync(join(REPO, "docs/public-docs/orchestration/durable-runs-options.md"), "utf8");
  for (const claim of ["A `memory_write` step's undo puts back or deletes only that step's record, with or without `consolidation`", "A step with `consolidation` is undone the same way"]) {
    assert.ok(options.includes(claim), `the options page says: ${claim}`);
  }
});

// "The durable-task tenancy check reads only the ids each side names" (appended; the lines above do not move).
import { applyOmegaDurableTaskMemoryWriteStep } from "@omega/core";

/** A memory store with one block, and a lease on it for the digest bot. */
async function tenantStore() {
  const memory = new InMemoryMemoryStore();
  const block = await memory.createBlock({ label: "digest", content: "", scope: "agent", agentIds: ["digest-bot"] });
  const lease = createContextLease({ id: "lease-digest", issuer: { id: "lead" },
    holder: { id: "digest-bot", agentId: "digest-bot" }, refs: [{ kind: "memory", id: block.id }],
    permissions: ["write_back"], createdAt: at });
  return { memory, lease, actorAgentId: "digest-bot" };
}
const noteFor = (content: string, ids: { readonly orgId: string; readonly ownerId?: string }) =>
  ({ scope: "agent" as const, agentId: "digest-bot", content, tags: [], importance: 0.8, ...ids });
const filterRefusal = (operation: string, keys: readonly string[]) => (error: unknown) =>
  error instanceof OmegaDurableTaskEpochTenancyError && error.operation === operation && error.reason === "mixed" &&
  JSON.stringify(error.tenancies) === JSON.stringify([{ orgId: "acme", ownerId: "u1", idempotencyKeys: keys }]) && error.undetermined.length === 0;

test("a step with no tenancy and no record, run under an explicit idempotencyKey without tenancy, replays the unstamped entry under that key, whichever tenant journaled it", async () => {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const charged: string[] = [];
  const charge = (orgId: string, withTenancy: boolean) => runOmegaDurableTaskEpoch({
    taskId: "nightly-charge", epochId: withTenancy ? "with-tenancy" : "without", journal, at,
    ...(withTenancy ? { tenancy: { orgId } } : {}),
    steps: [{ stepId: "charge", stepKind: "activity", idempotencyKey: `charge-${withTenancy ? "with" : "without"}`, handler: () => {
      charged.push(orgId);
      return { result: { chargedFor: orgId } };
    } }]
  });

  await charge("acme", false);
  // Neither run names a tenancy: globex's step is handed acme's entry under the key, and replays acme's result.
  const globexWithout = await charge("globex", false);
  assert.deepEqual([globexWithout.steps[0]!.replayed, globexWithout.steps[0]!.result], [true, { chargedFor: "acme" }]);

  // Workaround: with tenancy on each epoch, globex's step refuses acme's entry under the key, and its handler does not run.
  await charge("acme", true);
  await assert.rejects(charge("globex", true), (error: unknown) =>
    error instanceof OmegaDurableTaskEpochTenancyError && error.operation === "run" && error.reason === "mixed" && !error.message.includes("acme"));
  assert.deepEqual(charged, ["acme", "acme"]);
});

test("a stamp that names an owner meets the other side's memory_write record that names only the organization, and the step replays that entry", async () => {
  // u2 writes through applyOmegaDurableTaskMemoryWriteStep without metadata.tenancy: its entry is unstamped, and its
  // record names only acme. u1's epoch names {acme, u1} and runs a memory_write step whose record names only acme under the same key.
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const u2 = await tenantStore();
  await applyOmegaDurableTaskMemoryWriteStep({ ...digest, stepId: "remember", journal, at, ...u2,
    record: noteFor("u2: the board meets on Friday.", { orgId: "acme" }), idempotencyKey: "remember-acme" });
  const u1 = await tenantStore();
  const u1Run = await runOmegaDurableTaskEpoch({ ...digest, journal, at, tenancy: { orgId: "acme", ownerId: "u1" },
    steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", ...u1, idempotencyKey: "remember-acme",
      record: noteFor("u1: invoices close on the 25th.", { orgId: "acme" }) })] }); // a record that names u1 refuses that entry (KI829-R2)
  assert.deepEqual([u1Run.steps[0]!.status, u1Run.steps[0]!.replayed], ["succeeded", true]);
  assert.match(JSON.stringify(u1Run.steps[0]!.result), /u2: the board meets on Friday\./);
  assert.deepEqual(await u1.memory.list(), []);

  // The other way round: an entry stamped {acme, u2}, and a step without tenancy whose record names only acme.
  const stamped = new InMemoryOmegaDurableTaskJournalStore();
  const u2Stamped = await tenantStore();
  await runOmegaDurableTaskEpoch({ ...digest, journal: stamped, at, tenancy: { orgId: "acme", ownerId: "u2" },
    steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", ...u2Stamped, idempotencyKey: "remember-acme",
      record: noteFor("u2: the board meets on Friday.", { orgId: "acme" }) })] });
  const plain = await tenantStore();
  const plainRun = await runOmegaDurableTaskEpoch({ ...digest, journal: stamped, at,
    steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", ...plain, idempotencyKey: "remember-acme",
      record: noteFor("an acme note", { orgId: "acme" }) })] });
  assert.deepEqual([plainRun.steps[0]!.status, plainRun.steps[0]!.replayed], ["succeeded", true]);
  assert.match(JSON.stringify(plainRun.steps[0]!.result), /u2: the board meets on Friday\./);
  assert.deepEqual(await plain.memory.list(), []);
});

test("replay, plan and compensate given a tenancy that names an owner refuse a tenant's own memory_write entry whose record names only the organization", async () => {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const u1 = await tenantStore();
  const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
  const epoch = { taskId: digest.taskId, epochId: `${digest.epochId}/u1` };
  const run = await runOmegaDurableTaskEpoch({ ...epoch, journal, at, tenancy: { orgId: "acme", ownerId: "u1" },
    steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", ...u1, rollbackStore,
      record: noteFor("u1: invoices close on the 25th.", { orgId: "acme" }) })] });
  assert.equal(run.status, "succeeded");
  const key = run.steps[0]!.idempotencyKey;

  // The entry's stamp names {acme, u1}; its record names acme only, which the filter neither matches nor rules out.
  const u1Tenancy = { tenancy: { orgId: "acme", ownerId: "u1" } };
  const compensate = createOmegaDurableTaskMemoryWriteCompensator({ memory: u1.memory, rollbackStore, actorAgentId: "lead" });
  await assert.rejects(replayOmegaDurableTaskEpoch({ ...epoch, ...u1Tenancy, journal, at }), filterRefusal("replay", [key]));
  await assert.rejects(planOmegaDurableTaskRecovery({ ...epoch, ...u1Tenancy, journal, at }), filterRefusal("plan", [key]));
  await assert.rejects(compensateOmegaDurableTaskEpoch({ ...epoch, ...u1Tenancy, journal, at, compensate }), filterRefusal("compensate", [key]));
  assert.deepEqual((await journal.list(epoch)).map((entry) => entry.status), ["succeeded"]);
  assert.equal((await u1.memory.list()).length, 1);

  // Workaround: on an epoch of its own, a tenancy that names only the organization reads the entry.
  const acmeTenancy = { tenancy: { orgId: "acme" } };
  const replay = await replayOmegaDurableTaskEpoch({ ...epoch, ...acmeTenancy, journal, at });
  assert.deepEqual(replay.steps.map((step) => [step.stepId, step.status]), [["remember", "succeeded"]]);
  const compensation = await compensateOmegaDurableTaskEpoch({ ...epoch, ...acmeTenancy, journal, at, compensate });
  assert.equal(compensation.compensated, 1);
  assert.deepEqual(await u1.memory.list(), []);
});

test("the known issue names the three cases and the workaround, and cites the test of each by line", () => {
  const page = readFileSync(join(REPO, "docs/public-docs/help/known-issues.md"), "utf8");
  const start = page.indexOf("### The durable-task tenancy check reads only the ids each side names");
  assert.ok(start >= 0, "the page has the heading");
  const section = page.indexOf("\n## Durable runs and governed processes");
  assert.ok(section >= 0 && section < start && !page.slice(section + 4, start).includes("\n## "), "it sits under Durable runs and governed processes");
  const entry = page.slice(start, page.indexOf("\n### ", start + 5));
  for (const claim of ["is handed an unstamped entry under that key", "applyOmegaDurableTaskMemoryWriteStep", "refuse", "its own journal", "whatever its epoch", "packages/core/src/durable-task-epoch-tenancy.ts:313"]) {
    assert.ok(entry.includes(claim), `the entry says: ${claim}`);
  }
  const lines = readFileSync(import.meta.filename, "utf8").split("\n");
  const cited = [...entry.matchAll(/examples\/docs\/help\/known-issues\/durable-runs\.test\.ts:(\d+)/g)].map((match) => lines[Number(match[1]) - 1] ?? "");
  assert.equal(cited.length, 4, "the entry cites four tests");
  assert.match(cited[0]!, /^test\("a step with no tenancy and no record, run under an explicit idempotencyKey/);
  assert.match(cited[1]!, /^test\("a stamp that names an owner meets the other side's memory_write record/);
  assert.match(cited[2]!, /^test\("replay, plan and compensate given a tenancy that names an owner refuse/);
  assert.match(cited[3]!, /^test\("an epochId per tenant does not separate a step's explicit idempotencyKey/);
});

test("an epochId per tenant does not separate a step's explicit idempotencyKey: the step replays another epoch's entry under that key", async () => {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const charge = (orgId: string, idempotencyKey?: string) => runOmegaDurableTaskEpoch({
    taskId: "nightly-charge", epochId: `${orgId}-epoch`, journal, at,
    steps: [{ stepId: "charge", stepKind: "activity", ...(idempotencyKey !== undefined ? { idempotencyKey } : {}), handler: () => ({ result: { chargedFor: orgId } }) }]
  });

  await charge("acme", "charge");
  // Each tenant runs an epoch of its own, without tenancy: globex's step finds acme's entry under the explicit key and replays it.
  const globexExplicit = await charge("globex", "charge");
  assert.deepEqual([globexExplicit.steps[0]!.replayed, globexExplicit.steps[0]!.result], [true, { chargedFor: "acme" }]);

  // Workaround: a step's default key covers its epoch, so on the same journal the step under it runs for globex.
  const globexDefault = await charge("globex");
  assert.deepEqual([globexDefault.steps[0]!.replayed, globexDefault.steps[0]!.result], [false, { chargedFor: "globex" }]);
});

// "A memory_write step with consolidation is undone by restoring the whole memory store", fixed: its undo is record-scoped too.
test("fixed: a memory_write step with consolidation: compensating one tenant's own epoch on a memory store tenants share keeps another tenant's later record", async () => {
  const shared = {
    memory: new InMemoryMemoryStore(),
    journal: new InMemoryOmegaDurableTaskJournalStore(),
    rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore()
  };
  const acmeEpoch = { taskId: digest.taskId, epochId: `${digest.epochId}/acme` };
  await nightlyDigest(shared, "acme", { epochId: acmeEpoch.epochId, mailFails: true, consolidation: true });
  await nightlyDigest(shared, "globex", { epochId: `${digest.epochId}/globex`, consolidation: true }); // globex writes after acme's step
  assert.deepEqual(orgsOf(await shared.memory.list()), ["acme", "globex"]);

  // acme's step kept only what its write replaced (nothing), and its undo deletes acme's record alone.
  const compensation = await compensateOmegaDurableTaskEpoch({ ...acmeEpoch, journal: shared.journal, at,
    compensate: createOmegaDurableTaskMemoryWriteCompensator({ memory: shared.memory, rollbackStore: shared.rollbackStore, actorAgentId: "lead" }) });
  assert.equal(compensation.compensated, 1);
  assert.deepEqual(orgsOf(await shared.memory.list()), ["globex"]);
  assert.deepEqual((await shared.journal.list({ taskId: digest.taskId, epochId: `${digest.epochId}/globex` })).map((entry) => entry.status), ["succeeded", "succeeded"]);

  // The known issue has left the page.
  const page = readFileSync(join(REPO, "docs/public-docs/help/known-issues.md"), "utf8");
  assert.equal(page.includes("### A memory_write step with consolidation is undone by restoring the whole memory store"), false);
});
