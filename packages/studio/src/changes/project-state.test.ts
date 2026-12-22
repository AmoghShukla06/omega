// Regression coverage for external-aware and local SQLite settled interrupt lookups in project change deltas.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioChangeDelta, StudioInterruptResolution } from "@omega/studio-protocol";
import {
  setupInterruptSchema,
  StudioInterruptStore,
  type StudioInterruptRow,
} from "../interrupts/interrupt-store.js";
import { StudioInterrupts } from "../interrupts/interrupts.js";
import type { StudioServerState } from "../routes/route.js";
import type { PostgresStudioInterruptStore } from "../runs/postgres-interrupts.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioChangeHub } from "./change-hub.js";
import { settledInterrupt } from "./project-state.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const AT = "2026-12-18T00:00:00.000Z";
const RESOLVED_AT = "2026-12-18T00:00:05.000Z";

function makeProjection(runId: string, key = "call_1") {
  return {
    runId,
    workflowId: "wf_1",
    kind: "tool" as const,
    nodeId: "agent",
    label: "write_file",
    key,
    checkpointId: "cp_1",
    reason: "Approve write_file",
    input: { path: "notes.txt" },
    answerSchema: null,
    breakpoint: null,
    tool: null,
    expiresAt: null,
    since: AT,
  };
}

function makeResolution(decision: "approve" | "reject" = "approve"): StudioInterruptResolution {
  return {
    decision,
    reason: "Approved by reviewer",
    answer: null,
    actor: "reviewer",
    resolvedAt: RESOLVED_AT,
    receiptId: "receipt_1",
  };
}

async function openHarness(options: { external: boolean }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-project-state-"));
  const localPath = path.join(dir, "local.sqlite");
  const devStore = await StudioDevStore.open({ location: localPath });
  setupInterruptSchema(devStore.db);
  const externalDb = options.external
    ? new DatabaseSync(path.join(dir, "external.sqlite"))
    : undefined;
  if (externalDb !== undefined) setupInterruptSchema(externalDb);
  const externalBacking =
    externalDb === undefined ? undefined : new StudioInterruptStore(externalDb);

  const externalStore =
    externalBacking === undefined
      ? undefined
      : ({
          get: async (id: string) => externalBacking.get(id),
          forRun: async (runId: string) => externalBacking.forRun(runId),
          list: async (statuses?: readonly StudioInterruptRow["status"][]) =>
            externalBacking.list(statuses),
          upsert: async (projection: Parameters<StudioInterruptStore["upsert"]>[0], at: string) =>
            externalBacking.upsert(projection, at),
          resolve: async (id: string, resolution: StudioInterruptResolution) =>
            externalBacking.resolve(id, resolution),
          withdraw: async (runId: string, keep: ReadonlySet<string>, at: string) =>
            externalBacking.withdraw(runId, keep, at),
          waitingRuns: async () => [],
          runsWithOpenRows: async () => externalBacking.runsWithOpenRows(),
          changeSignature: async () => externalBacking.changeSignature(),
        } as unknown as PostgresStudioInterruptStore);

  const interrupts = new StudioInterrupts({
    db: devStore.db,
    runs: devStore.runs,
    index: devStore.runStore.index,
    clock: () => AT,
    link: () => ({ threadId: "thread_local", entryId: "entry_local" }),
    ...(externalStore === undefined
      ? {}
      : {
          external: externalStore,
          linkOf: async () => ({ threadId: "thread_external", entryId: "entry_external" }),
        }),
  });

  // Avoid syncing empty runs so the test drives interrupt state transitions deterministically.
  interrupts.syncAll = async () => undefined;

  const state = {
    devStore,
    controls: {
      interrupts,
      recover: async () => undefined,
      watch: () => () => undefined,
    },
    reads: {
      runs: devStore.runs,
      index: devStore.runStore.index,
      registry: {
        active: new Map(),
        onTouch: () => () => undefined,
      },
    },
  } as unknown as StudioServerState;

  cleanups.push(async () => {
    externalDb?.close();
    devStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  return { state, interrupts, externalBacking, externalDb };
}

describe("project-state settledInterrupt", () => {
  it("preserves resolved and withdrawn external interrupt details in project change deltas when local SQLite has 0 rows", async () => {
    const { state, interrupts, externalBacking, externalDb } = await openHarness({
      external: true,
    });
    expect(externalBacking).toBeDefined();
    expect(externalDb).toBeDefined();

    const upsertedResolved = externalBacking!.upsert(
      makeProjection("run_ext_1", "call_resolved"),
      AT,
    );
    const upsertedWithdrawn = externalBacking!.upsert(
      makeProjection("run_ext_2", "call_withdrawn"),
      AT,
    );
    expect(interrupts.store.list()).toEqual([]);

    const hub = studioChangeHub(state);
    const deltas: StudioChangeDelta[] = [];
    const subscription = await hub.open((delta) => deltas.push(delta));
    cleanups.push(() => subscription.close());

    expect(subscription.snapshot.interrupts.map((item) => item.id).sort()).toEqual(
      [upsertedResolved.id, upsertedWithdrawn.id].sort(),
    );

    const resolution = makeResolution("approve");
    externalBacking!.resolve(upsertedResolved.id, resolution);
    externalBacking!.withdraw("run_ext_2", new Set(), RESOLVED_AT);
    expect(interrupts.store.list(), "local SQLite still holds 0 interrupt rows").toEqual([]);

    const settledOne = await settledInterrupt(state, upsertedResolved.id);
    expect(settledOne).toMatchObject({
      id: upsertedResolved.id,
      runId: "run_ext_1",
      threadId: "thread_external",
      entryId: "entry_external",
      status: "resolved",
      resolution,
    });

    hub.wake();
    await expect.poll(() => deltas.length, { timeout: 2_000, interval: 10 }).toBeGreaterThan(0);

    const delta = deltas[0]!;
    expect(delta.removedInterruptIds).toEqual([]);
    const byId = Object.fromEntries(delta.interrupts.map((item) => [item.id, item]));
    expect(byId[upsertedResolved.id]).toMatchObject({
      id: upsertedResolved.id,
      threadId: "thread_external",
      entryId: "entry_external",
      status: "resolved",
      resolution,
    });
    expect(byId[upsertedWithdrawn.id]).toMatchObject({
      id: upsertedWithdrawn.id,
      threadId: "thread_external",
      entryId: "entry_external",
      status: "withdrawn",
    });

    // External precedence: an external row still in resolving (publicly pending) must not fall back to a stale local resolved row.
    const upsertedResolving = externalBacking!.upsert(
      makeProjection("run_ext_3", "call_resolving"),
      AT,
    );
    const claimed = externalDb!
      .prepare(
        "UPDATE studio_interrupts SET status = 'resolving', claim_id = 'claim_1' WHERE id = ?",
      )
      .run(upsertedResolving.id);
    expect(claimed.changes).toBe(1);

    const localMirror = interrupts.store.upsert(makeProjection("run_ext_3", "call_resolving"), AT);
    expect(localMirror.id).toBe(upsertedResolving.id);
    interrupts.store.resolve(localMirror.id, resolution);
    expect(await settledInterrupt(state, upsertedResolving.id)).toBeUndefined();
  });

  it("preserves resolved local SQLite interrupt details in project change deltas when no external store is configured", async () => {
    const { state, interrupts } = await openHarness({ external: false });
    const upserted = interrupts.store.upsert(makeProjection("run_local_1", "call_local"), AT);

    const hub = studioChangeHub(state);
    const deltas: StudioChangeDelta[] = [];
    const subscription = await hub.open((delta) => deltas.push(delta));
    cleanups.push(() => subscription.close());

    expect(subscription.snapshot.interrupts.map((item) => item.id)).toEqual([upserted.id]);

    const resolution = makeResolution("reject");
    interrupts.store.resolve(upserted.id, resolution);

    expect(await settledInterrupt(state, upserted.id)).toMatchObject({
      id: upserted.id,
      runId: "run_local_1",
      threadId: "thread_local",
      entryId: "entry_local",
      status: "resolved",
      resolution,
    });

    hub.wake();
    await expect.poll(() => deltas.length, { timeout: 2_000, interval: 10 }).toBeGreaterThan(0);

    expect(deltas[0]?.removedInterruptIds).toEqual([]);
    expect(deltas[0]?.interrupts).toEqual([
      expect.objectContaining({
        id: upserted.id,
        threadId: "thread_local",
        entryId: "entry_local",
        status: "resolved",
        resolution,
      }),
    ]);
  });
});
