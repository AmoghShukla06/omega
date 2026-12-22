// Append-only checkpoints on PostgresWorkflowRunStore, against real PostgreSQL (PGlite): bytes written per superstep,
// a resumed waiting run's checkpoints seen by another store while it runs, and a createTable: false schema without the
// checkpoint table. Local tool steps only; no providers or network. Set OMEGA_TEST_PGLITE to a module that exports
// PGlite, as the other Postgres store suites do; without it the suite is skipped.
import { describe, expect, it } from "vitest";
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  waitStep,
} from "./framework.js";
import { PostgresWorkflowRunStore, type PostgresQueryable } from "./postgres-workflow-run-store.js";
import {
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
  createWorkflowCheckpointer,
} from "./workflow-thread-checkpointer.js";
import type { AgentWorkflow } from "./workflow.js";

interface EmbeddedDatabase extends PostgresQueryable {
  close(): Promise<void>;
}
function isDatabase(value: unknown): value is EmbeddedDatabase {
  return (
    typeof value === "object" &&
    value !== null &&
    "query" in value &&
    typeof value.query === "function" &&
    "close" in value &&
    typeof value.close === "function"
  );
}
async function withDatabase(run: (client: PostgresQueryable) => Promise<void>): Promise<void> {
  const module: unknown = await import(process.env.OMEGA_TEST_PGLITE!);
  if (
    typeof module !== "object" ||
    module === null ||
    !("PGlite" in module) ||
    typeof module.PGlite !== "function"
  ) {
    throw new Error("OMEGA_TEST_PGLITE must export a PGlite constructor");
  }
  const PGlite = module.PGlite as new () => unknown;
  const db = new PGlite();
  if (!isDatabase(db)) throw new Error("PGlite must expose query and close");
  try {
    await run({ query: (text, values) => db.query(text, values) });
  } finally {
    await db.close();
  }
}

const payload = "a".repeat(2048);
const emit = tool({
  name: "emit_2kb",
  description: "Return a 2 KB payload.",
  inputSchema: {},
  execute: () => ({ data: payload }),
});

/** input -> n0 -> ... -> n{steps-1} -> final, each tool step returning 2 KB. */
function linear(steps: number): AgentWorkflow {
  const nodes: AgentWorkflow["nodes"] = [{ id: "input", kind: "input" }];
  const edges: AgentWorkflow["edges"] = [];
  let previous = "input";
  for (let index = 0; index < steps; index += 1) {
    nodes.push({ id: `n${index}`, kind: "tool", config: { tool: "emit_2kb", arguments: {} } });
    edges.push({ id: `${previous}-n${index}`, source: previous, target: `n${index}` });
    previous = `n${index}`;
  }
  nodes.push({ id: "final", kind: "output" });
  edges.push({ id: `${previous}-final`, source: previous, target: "final" });
  return {
    id: `linear-${steps}`,
    name: `Linear ${steps}`,
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes,
    edges,
  };
}

/** Counts the bytes of every value sent with an INSERT or UPDATE: what the store writes. */
function metered(client: PostgresQueryable): {
  readonly client: PostgresQueryable;
  bytes: () => number;
} {
  let written = 0;
  return {
    client: {
      query: (text, values) => {
        if (/^\s*(INSERT|UPDATE)/iu.test(text)) {
          for (const value of values ?? [])
            written += Buffer.byteLength(
              typeof value === "string" ? value : (JSON.stringify(value) ?? ""),
              "utf8",
            );
        }
        return client.query(text, values);
      },
    },
    bytes: () => written,
  };
}

describe.skipIf(!process.env.OMEGA_TEST_PGLITE)(
  "PostgresWorkflowRunStore append-only checkpoints (PGlite)",
  () => {
    it("writes roughly constant bytes per superstep (S=10 vs S=60) and under 10 MB for a 60-step run of 2 KB outputs", async () => {
      await withDatabase(async (client) => {
        const app = createOmega({ tools: [emit] });
        const measure = async (steps: number) => {
          const meter = metered(client);
          const store = new PostgresWorkflowRunStore({
            client: meter.client,
            table: `runs_${steps}`,
          });
          const checkpointer = createWorkflowCheckpointer({ store });
          const run = await app.runWorkflow(linear(steps), "go", {
            threadId: `t-${steps}`,
            maxSupersteps: steps + 10,
            checkpointer,
          });
          expect(run.status).toBe("succeeded");
          const stored = await store.get(run.id);
          expect(stored?.status).toBe("succeeded");
          expect(stored!.run.checkpoints.length).toBeGreaterThan(0);
          return meter.bytes();
        };
        const s10 = await measure(10);
        const s60 = await measure(60);
        expect(s60).toBeLessThan(10 * 1024 * 1024);
        expect(s60 / 60).toBeLessThan((s10 / 10) * 2);
      });
    }, 60_000);

    it("a resumed waiting run's new checkpoints are read back by another store while the run is still going", async () => {
      await withDatabase(async (client) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered!: () => void;
        const inSlow = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const slow = tool({
          name: "slow",
          description: "Run the slow step.",
          inputSchema: {},
          execute: async () => {
            entered();
            await gate;
            return { done: true };
          },
        });
        const graph = defineWorkflow({
          id: "ask-then-slow",
          name: "Ask then slow",
          outputNodeId: "final",
          steps: [
            inputStep(),
            waitStep("reply", { reason: "Waiting for a reply." }),
            toolStep("work", slow, { arguments: {} }),
            outputStep("final", { inputFrom: "nodes.reply.value" }),
          ],
        });
        const app = createOmega({ tools: [slow] });
        const store = new PostgresWorkflowRunStore({ client });
        const checkpointer = createWorkflowCheckpointer({ store });
        const waiting = await app.runWorkflow(
          graph,
          { ticket: "T-1" },
          { threadId: "T", checkpointer },
        );
        expect(waiting.status).toBe("waiting");
        const before = (await store.get(waiting.id))!.run.checkpoints.length;

        const resumed = app.runWorkflow(graph, "yes", { threadId: "T", checkpointer });
        await Promise.race([
          inSlow,
          resumed.then((run) => {
            throw new Error(`resume ended before the slow step: ${run.status}`);
          }),
        ]);
        // Another process's store: the record must show the resume's progress, not the claimed waiting record.
        const other = new PostgresWorkflowRunStore({ client });
        const mid = await other.get(waiting.id);
        expect(mid?.status).toBe("failed");
        expect(mid?.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]).toBeTypeOf("string");
        expect(mid!.run.checkpoints.length).toBeGreaterThan(before);
        const { rows } = await client.query(
          `SELECT status, record->>'status' AS record_status FROM "public"."omega_workflow_runs" WHERE id = $1`,
          [waiting.id],
        );
        expect(rows[0]?.status).toBe("failed");

        release();
        const done = await resumed;
        expect(done.status).toBe("succeeded");
        expect(done.output).toBe("yes");
        const final = await other.get(waiting.id);
        expect(final?.status).toBe("succeeded");
        expect(final?.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]).toBeUndefined();
      });
    }, 60_000);

    it("a store that never appended still clears another store's checkpoint rows on thread delete and prune", async () => {
      await withDatabase(async (client) => {
        const app = createOmega({ tools: [emit] });
        const source = new PostgresWorkflowRunStore({ client, table: "source_runs" });
        const done = await app.runWorkflow(linear(4), "go", {
          threadId: "src",
          maxSupersteps: 20,
          checkpointer: createWorkflowCheckpointer({ store: source }),
        });
        const finished = (await source.get(done.id))!;
        expect(finished.run.checkpoints.length).toBeGreaterThan(2);
        // Process A appends every checkpoint of three runs and stops before its final save, so each record stays marked.
        const writer = new PostgresWorkflowRunStore({ client, table: "shared_runs" });
        for (const [runId, threadId] of [
          ["r1", "T1"],
          ["r2", "T2"],
          ["r3", "T3"],
        ] as const) {
          let isFirst = true;
          for (const checkpoint of finished.run.checkpoints) {
            await writer.appendCheckpoint({
              workflow: finished.workflow,
              input: finished.input,
              runId,
              workflowId: finished.workflowId,
              traceId: finished.traceId,
              status: "failed",
              startedAt: finished.startedAt,
              endedAt: finished.endedAt,
              supersteps: checkpoint.superstep + 1,
              metadata: { threadId },
              checkpoint,
              maxCheckpoints: 10,
              isFirst,
            });
            isFirst = false;
          }
        }
        const rowsOf = async (runId: string) =>
          Number(
            (
              await client.query(
                `SELECT count(*)::int AS n FROM "public"."shared_runs_checkpoints" WHERE run_id = $1`,
                [runId],
              )
            ).rows[0]?.n,
          );
        expect(await rowsOf("r1")).toBe(finished.run.checkpoints.length);
        // Process B never appended on this table.
        const other = new PostgresWorkflowRunStore({ client, table: "shared_runs" });
        expect((await other.get("r2"))?.run.checkpoints.length).toBe(
          finished.run.checkpoints.length,
        );

        expect(await other.deleteByThread("T1")).toEqual({
          runs: 1,
          checkpoints: finished.run.checkpoints.length,
        });
        expect(await rowsOf("r1")).toBe(0);

        const removed = await other.pruneThread("T2", { keep: 1 });
        expect(removed).toBeGreaterThan(0);
        expect(await rowsOf("r2")).toBe(0);
        const pruned = (await other.get("r2"))!.run.checkpoints;
        expect(pruned).toHaveLength(finished.run.checkpoints.length - removed);
        expect(pruned.at(-1)?.id).toBe(finished.run.checkpoints.at(-1)!.id);

        // A whole-record save from that store drops the marker, so reads ignore the old rows; a thread delete still clears them.
        const r3 = (await other.get("r3"))!;
        await other.save({
          workflow: r3.workflow,
          input: r3.input,
          run: { ...r3.run, status: "succeeded" },
          ...(r3.metadata !== undefined ? { metadata: r3.metadata } : {}),
          createdAt: r3.createdAt,
        });
        const saved = (await other.get("r3"))!;
        expect(saved.status).toBe("succeeded");
        expect(saved.run.checkpoints.map((checkpoint) => checkpoint.id)).toEqual(
          finished.run.checkpoints.map((checkpoint) => checkpoint.id),
        );
        expect(
          await new PostgresWorkflowRunStore({ client, table: "shared_runs" }).deleteByThread("T3"),
        ).toMatchObject({ runs: 1 });
        expect(await rowsOf("r3")).toBe(0);
      });
    }, 60_000);

    it("with createTable false and no checkpoint table, checkpoints fall back to whole-record saves", async () => {
      await withDatabase(async (client) => {
        const app = createOmega({ tools: [emit] });
        // Create the run table (as a migration would), then drop the checkpoint table so only the run table exists.
        const setup = new PostgresWorkflowRunStore({ client, table: "managed_runs" });
        await setup.list();
        await client.query(`DROP TABLE IF EXISTS "public"."managed_runs_checkpoints"`);
        const store = new PostgresWorkflowRunStore({
          client,
          table: "managed_runs",
          createTable: false,
        });
        const checkpointer = createWorkflowCheckpointer({ store });
        const run = await app.runWorkflow(linear(5), "go", { maxSupersteps: 20, checkpointer });
        expect(run.status).toBe("succeeded");
        const stored = await store.get(run.id);
        expect(stored?.status).toBe("succeeded");
        expect(stored!.run.checkpoints.length).toBeGreaterThan(0);
        const { rows } = await client.query(
          `SELECT to_regclass('"public"."managed_runs_checkpoints"') IS NULL AS absent`,
        );
        expect(rows[0]?.absent).toBe(true);
      });
    }, 60_000);
    it("bounds the checkpoint table name for 63-character run tables across append, save, delete and prune", async () => {
      await withDatabase(async (client) => {
        const app = createOmega({ tools: [emit] });
        const longTable = "w".repeat(63);
        const store = new PostgresWorkflowRunStore({ client, table: longTable });
        const checkpointer = createWorkflowCheckpointer({ store });
        const run = await app.runWorkflow(linear(3), "go", {
          threadId: "long-table-thread",
          maxSupersteps: 20,
          checkpointer,
        });
        expect(run.status).toBe("succeeded");
        const loaded = await store.get(run.id);
        expect(loaded?.status).toBe("succeeded");
        expect(loaded!.run.checkpoints.length).toBeGreaterThanOrEqual(4);
        const pruned = await store.pruneThread("long-table-thread", { keep: 1 });
        expect(pruned).toBeGreaterThan(0);
        expect((await store.get(run.id))?.run.checkpoints).toHaveLength(1);
        const deleted = await store.deleteByThread("long-table-thread");
        expect(deleted).toEqual({ runs: 1, checkpoints: 1 });
        expect(await store.get(run.id)).toBeUndefined();
      });
    }, 60_000);
    it("queues checkpoint table DDL outside an open single-connection transaction that rolls back", async () => {
      await withDatabase(async (client) => {
        const app = createOmega({ tools: [emit] });
        const seedStore = new PostgresWorkflowRunStore({ client, table: "seed_ddl_runs" });
        const sample = await app.runWorkflow(linear(2), "go", {
          maxSupersteps: 10,
          checkpointer: createWorkflowCheckpointer({ store: seedStore }),
        });
        const sampleRecord = (await seedStore.get(sample.id))!;
        const store = new PostgresWorkflowRunStore({ client, table: "queued_ddl_runs" });
        let releaseSaveIf!: () => void;
        const holdSaveIf = new Promise<void>((resolve) => {
          releaseSaveIf = resolve;
        });
        let enteredSaveIf!: () => void;
        const saveIfEntered = new Promise<void>((resolve) => {
          enteredSaveIf = resolve;
        });
        const failingSave = store.saveIf("other-run", async () => {
          enteredSaveIf();
          await holdSaveIf;
          throw new Error("intentional rollback");
        });
        await saveIfEntered;
        const appendedPromise = store.appendCheckpoint({
          workflow: sampleRecord.workflow,
          input: sampleRecord.input,
          runId: "r-queued",
          workflowId: sampleRecord.workflowId,
          traceId: sampleRecord.traceId,
          status: "running",
          startedAt: sampleRecord.startedAt,
          endedAt: sampleRecord.endedAt,
          supersteps: 1,
          checkpoint: sampleRecord.run.checkpoints[0]!,
          isFirst: true,
        });
        releaseSaveIf();
        await expect(failingSave).rejects.toThrow("intentional rollback");
        const appended = await appendedPromise;
        expect(appended.run.checkpoints).toHaveLength(1);
        await store.save({
          workflow: sampleRecord.workflow,
          input: sampleRecord.input,
          run: { ...sampleRecord.run, id: "r-plain" },
        });
        expect((await store.get("r-plain"))?.id).toBe("r-plain");
      });
    }, 60_000);
    it("strips the internal delta marker even when a marked header has zero checkpoint rows", async () => {
      await withDatabase(async (client) => {
        const app = createOmega({ tools: [emit] });
        const store = new PostgresWorkflowRunStore({ client, table: "marker_runs" });
        const run = await app.runWorkflow(linear(2), "go", {
          maxSupersteps: 10,
          checkpointer: createWorkflowCheckpointer({ store }),
        });
        const saved = (await store.get(run.id))!;
        await client.query(
          `UPDATE "public"."marker_runs" SET record = record || '{"__omegaDeltaCheckpoints": true}'::jsonb WHERE id = $1`,
          [run.id],
        );
        const loaded = (await store.get(run.id)) as unknown as Record<string, unknown>;
        expect(loaded).toBeDefined();
        expect(Object.hasOwn(loaded, "__omegaDeltaCheckpoints")).toBe(false);
        expect(saved.id).toBe(run.id);
      });
    }, 60_000);
  },
);
