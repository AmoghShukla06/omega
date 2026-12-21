import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  FileDurableRunStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  WorkQueueError,
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  defineHarness,
  defineTool,
  runAgent,
  runDueOmegaDurableTaskSchedules,
  type AgentWorkflow
} from "./index.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: the orchestration modules on every vendor the machine can reach (skipped by name without a key; a
 * billed vendor also needs OMEGA_LIVE_MATRIX=1). Each scenario asserts what Omega must do, never the
 * model's wording: a workflow's agent step runs a tool and parks at an approval, then resumes; a durable
 * run submitted to a file store is run by a worker and read back by a second store handle; a queued job
 * is leased, run by an agent and settled once through a tool; a governed process meters real model usage and is killed by its token budget.
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[orchestration-modules.live] ${liveMatrixSummary(matrix)}`);
const TIMEOUT = 240_000;

const codeTool = (seen: string[]) =>
  defineTool({
    name: "get_launch_code",
    description: "Returns the launch code for a mission name.",
    inputSchema: { type: "object", properties: { mission: { type: "string" } }, required: ["mission"] },
    execute(input) {
      seen.push(String(input.mission));
      return { code: "ORBIT-7731" };
    }
  });

// The default local model (qwen2.5:0.5b) is too small to choose a tool on its own; every scenario here runs
// on a local server only when OMEGA_LIVE_MODEL_OLLAMA names a larger model (qwen2.5:3b passes them).
const tinyLocal = (vendor: { vendor: string }) => vendor.vendor === "ollama" && !process.env.OMEGA_LIVE_MODEL_OLLAMA;

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it.skipIf(tinyLocal(vendor))("workflow: an agent step runs a tool, parks at approval, and resumes to the output", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: 4 });
      const seen: string[] = [];
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        tools: new ToolRegistry().register(codeTool(seen))
      });
      const agent = {
        id: "briefer",
        name: "Briefer",
        model: model.id,
        instructions: "You do not know any launch code. You must call the get_launch_code tool with the mission named in the input and reply with exactly the code it returns; never answer without calling it."
      };
      const workflow: AgentWorkflow = {
        id: "brief-flow",
        name: "Brief flow",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          { id: "brief", kind: "agent", config: { agentId: "briefer" } },
          { id: "gate", kind: "approval", config: { approvalId: "send", reason: "Send the briefing?" } },
          { id: "final", kind: "output", config: { inputFrom: "nodes.brief.content" } }
        ],
        edges: [
          { id: "a", source: "input", target: "brief" },
          { id: "b", source: "brief", target: "gate" },
          { id: "c", source: "gate", target: "final" }
        ]
      };
      const runner = new AgentWorkflowRunner({ runtime, agents: [agent] });
      const first = await runner.run(workflow, { input: "Mission: apollo" });
      expect(first.status).toBe("waiting");
      expect(seen.length).toBeGreaterThanOrEqual(1);
      const callsAtPark = model.calls;
      const resumed = await runner.resume(
        workflow,
        { input: "Mission: apollo", metadata: { workflowApprovals: { send: { approved: true } } } },
        { checkpoint: first.checkpoints.at(-1)!, previousSteps: first.steps, previousCheckpoints: first.checkpoints }
      );
      expect(resumed.status).toBe("succeeded");
      expect(String(JSON.stringify(resumed.output))).toContain("ORBIT-7731");
      expect(model.calls).toBe(callsAtPark); // the completed agent step is not re-run on resume
    });

    it.skipIf(tinyLocal(vendor))("durable run: submit writes only the store; a worker runs it; a second store handle reads it", { timeout: TIMEOUT }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omega-mh-durable-"));
      try {
        const model = vendor.createModel({ maxCalls: 4 });
        const seen: string[] = [];
        const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(codeTool(seen)) });
        const storePath = join(dir, "runs.json");
        const controller = new DurableRunController({ runtime, store: new FileDurableRunStore(storePath) });
        const agent = { id: "coder", name: "Coder", model: model.id, instructions: "You do not know any launch code. You must call the get_launch_code tool with mission 'luna' and reply with exactly the code it returns; never answer without calling it." };
        const queued = await controller.submit(agent, { input: "Mission: luna. Use the get_launch_code tool for this mission and tell me the code." });
        expect(queued.status).toBe("queued");
        expect(model.calls).toBe(0);
        const result = await new DurableRunWorker({ controller, workerId: "w1" }).run();
        expect(result.dispatched).toBe(1);
        expect(result.runs[0]?.status).toBe("succeeded");
        expect(seen.length).toBeGreaterThanOrEqual(1);
        const stored = await new FileDurableRunStore(storePath).get(queued.id);
        expect(stored?.status).toBe("succeeded");
        expect(JSON.stringify(stored?.output)).toContain("ORBIT-7731");
        // a second worker finds nothing left to run
        expect((await new DurableRunWorker({ controller, workerId: "w2" }).run()).dispatched).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(tinyLocal(vendor))("durable run: a worker killed after it claimed the run is recovered by a second worker, which runs the real model once", { timeout: TIMEOUT }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omega-mh-crash-"));
      try {
        const here = dirname(fileURLToPath(import.meta.url));
        const storePath = join(dir, "runs.json");
        const model = vendor.createModel({ maxCalls: 2 });
        const controller = new DurableRunController({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }), store: new FileDurableRunStore(storePath) });
        const agent = { id: "crashy", name: "Crashy", model: model.id, instructions: "Answer with one word only." };
        const queued = await controller.submit(agent, { input: "What is the capital of France?" });
        // A separate process claims the run and is killed before it settles anything, as a crashed worker is.
        const killer = `const m = await import(${JSON.stringify(pathToFileURL(join(here, "index.ts")).href)});
          const c = new m.DurableRunController({ runtime: new m.OmegaRuntime(), store: new m.FileDurableRunStore(process.env.STORE) });
          await c.claim(process.env.RUN, { workerId: "doomed" }); process.kill(process.pid, "SIGKILL");`;
        const dead = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", killer], { cwd: resolve(here, ".."), env: { ...process.env, STORE: storePath, RUN: queued.id } });
        expect(dead.signal).toBe("SIGKILL");
        expect((await controller.store.get(queued.id))?.status).toBe("running");
        expect(model.calls).toBe(0);
        await new Promise((done) => setTimeout(done, 25));
        const rescued = await new DurableRunWorker({ controller, workerId: "rescuer", recoverStaleAfterMs: 10 }).runOnce();
        expect(rescued?.status).toBe("succeeded");
        expect(rescued?.metadata?.recoveredByWorkerId).toBe("rescuer");
        expect(String(rescued?.output?.content)).toMatch(/paris/i);
        const callsAfter = model.calls;
        expect(callsAfter).toBeGreaterThanOrEqual(1);
        expect(await new DurableRunWorker({ controller, workerId: "again", recoverStaleAfterMs: 10 }).runOnce()).toBeUndefined();
        expect(model.calls).toBe(callsAfter); // the finished run is not recovered or run again
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(tinyLocal(vendor))("schedule: a due schedule queues one durable run, the worker runs it on the real model, and a repeated tick queues nothing", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: 2 });
      const store = new FileDurableRunStore(join(mkdtempSync(join(tmpdir(), "omega-mh-sched-")), "runs.json"));
      try {
        const controller = new DurableRunController({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }), store });
        const agent = { id: "digest", name: "Digest", model: model.id, instructions: "Answer with one word only." };
        const queue = new DurableRunDueTaskScheduler({ controller, resolveRun: () => ({ agent, input: { input: "What is the capital of Japan?" } }) });
        const schedules = [{ scheduleId: "daily-digest", taskId: "digest", cadence: "daily" as const, lastRunAt: "2026-09-01T00:00:00.000Z" }];
        const early = await runDueOmegaDurableTaskSchedules({ now: "2026-09-01T23:59:59.999Z", schedules, queue });
        expect(early.counts).toMatchObject({ due: 0, queued: 0 });
        expect(model.calls).toBe(0);
        const due = await runDueOmegaDurableTaskSchedules({ now: "2026-09-02T00:00:00.000Z", schedules, queue });
        expect(due.counts).toMatchObject({ due: 1, queued: 1 });
        expect(model.calls).toBe(0); // queueing a due run does not call the model
        const ran = await new DurableRunWorker({ controller, workerId: "cron" }).run();
        expect(ran.dispatched).toBe(1);
        expect(ran.runs[0]?.status).toBe("succeeded");
        expect(String(ran.runs[0]?.output?.content)).toMatch(/tokyo/i);
        const again = await runDueOmegaDurableTaskSchedules({ now: "2026-09-02T00:00:00.000Z", schedules, queue });
        expect(again.counts).toMatchObject({ queued: 0, alreadyQueued: 1 });
        expect(await store.list()).toHaveLength(1);
      } finally {
        rmSync(dirname(store["filePath"] as string), { recursive: true, force: true });
      }
    });

    it.skipIf(tinyLocal(vendor))("queue: an agent settles a leased job through a tool exactly once; a restart and a duplicate enqueue agree", { timeout: TIMEOUT }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omega-mh-queue-"));
      try {
        const model = vendor.createModel({ maxCalls: 4 });
        const filePath = join(dir, "q.jsonl");
        const queue = createWorkQueue({ filePath });
        const job = { tenantId: "acme", idempotencyKey: "ticket-9", kind: "triage", payload: { text: "I was charged twice for one order." } };
        expect(queue.enqueue(job).deduped).toBe(false);
        expect(queue.enqueue(job).deduped).toBe(true);
        const lease = queue.lease("worker-1")!;
        expect(lease.item.payload).toEqual(job.payload);
        const settled: string[] = [];
        const refused: string[] = [];
        const completeTicket = defineTool({
          name: "complete_ticket",
          description: "Marks the ticket as handled. Call it once, after you have read the ticket.",
          inputSchema: { type: "object", properties: { category: { type: "string" } }, required: ["category"] },
          execute(input) {
            try {
              queue.complete(lease.leaseId);
              settled.push(String(input.category));
              return { ok: true };
            } catch (error) {
              refused.push(error instanceof WorkQueueError ? error.code : "other");
              return { ok: false, error: "the lease is no longer valid; the ticket was already handled" };
            }
          }
        });
        await runAgent(
          { name: "Triage", instructions: "You must call the complete_ticket tool exactly once with the category of the ticket (billing, shipping or other), then reply done. Never reply without calling it.", model: model.id, tools: ["complete_ticket"] },
          // The ticket alone reads like a customer message a model may simply answer; the turn says what to do with it.
          `Ticket: ${String((lease.item.payload as { text: string }).text)}\n\nHandle this ticket now: call complete_ticket with its category.`,
          { providers: [model], tools: [completeTicket] }
        );
        expect(settled.length).toBeGreaterThanOrEqual(1);
        expect(queue.get(lease.item.id)?.state).toBe("done");
        // However often the model called the tool, the item was settled once: later calls met a stale lease.
        expect(queue.listEvents().filter((event) => event.type === "completed")).toHaveLength(1);
        expect(refused.length).toBe(settled.length > 0 ? refused.length : 0);
        expect(() => queue.complete(lease.leaseId)).toThrow(WorkQueueError);
        queue.close?.();
        const reopened = createWorkQueue({ filePath });
        expect(reopened.get(lease.item.id)?.state).toBe("done");
        expect(reopened.lease("worker-2")).toBeUndefined();
        expect(reopened.enqueue(job).deduped).toBe(true); // still one effect after a restart
        reopened.close?.();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(tinyLocal(vendor))("queue: a job one handle enqueued is leased by another handle on the same SQLite log, run by the model and settled once", { timeout: TIMEOUT }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omega-mh-queue2-"));
      try {
        const model = vendor.createModel({ maxCalls: 4 });
        const databasePath = join(dir, "q.sqlite");
        const open = () => createWorkQueue({ eventStore: createWorkQueueSqliteEventStore({ databasePath }) });
        const worker = open(); // opened before the producer wrote anything
        const producer = open();
        const job = { idempotencyKey: "ticket-12", kind: "triage", payload: { text: "I was charged twice for one order." } };
        producer.enqueue(job);
        const lease = worker.lease("worker-1")!;
        expect(lease?.item.idempotencyKey).toBe("ticket-12");
        expect(producer.lease("worker-2")).toBeUndefined(); // the producer sees the job taken
        const categories: string[] = [];
        const completeTicket = defineTool({
          name: "complete_ticket",
          description: "Marks the ticket as handled. Call it once, after you have read the ticket.",
          inputSchema: { type: "object", properties: { category: { type: "string" } }, required: ["category"] },
          execute(input) {
            categories.push(String(input.category));
            try { worker.complete(lease.leaseId); return { ok: true }; } catch { return { ok: false, error: "already handled" }; }
          }
        });
        await runAgent(
          { name: "Triage", instructions: "You must call the complete_ticket tool exactly once with the category of the ticket (billing, shipping or other), then reply done. Never reply without calling it.", model: model.id, tools: ["complete_ticket"] },
          String((lease.item.payload as { text: string }).text),
          { providers: [model], tools: [completeTicket] }
        );
        expect(categories.length).toBeGreaterThanOrEqual(1);
        producer.refresh();
        expect(producer.get(lease.item.id)?.state).toBe("done");
        expect(producer.listEvents().filter((event) => event.type === "completed")).toHaveLength(1);
        expect(producer.enqueue(job).deduped).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(tinyLocal(vendor))("governed process: real model usage lands in the record, a receipt and a promotion; a token budget kills it", { timeout: TIMEOUT }, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-mh-gov-")));
      mkdirSync(join(root, "sandboxes"));
      const harness = await defineHarness({ name: "mh-desk", rootDir: join(root, "state"), sandboxOptions: { baseDir: join(root, "sandboxes") }, sandbox: "local" }).start();
      try {
        const model = vendor.createModel({ maxCalls: 4 });
        const agentStep = async (ctx: { recordSpend(spend: { tokens: number }): unknown }) => {
          const answer = await runAgent({ name: "Geo", instructions: "Answer with one word only.", model: model.id, tools: [] }, "What is the capital of France?", { providers: [model] });
          const usage = answer.usage;
          const tokens = usage?.totalTokens ?? (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
          expect(tokens, "the vendor must report token usage for the governed process to meter").toBeGreaterThan(0);
          ctx.recordSpend({ tokens });
          return { answer, tokens };
        };
        let recorded = 0;
        const ok = await harness
          .defineAgentProcess({
            name: "metered-writer",
            duty: "answer once and write a file",
            budget: { maxTokens: 1_000_000 },
            main: async (ctx) => {
              const { answer, tokens } = await agentStep(ctx);
              recorded = tokens;
              const word = String(answer.content).replace(/[^A-Za-z]/g, "") || "none";
              await ctx.exec({ command: process.execPath, args: ["-e", `require('fs').writeFileSync('answer.txt', ${JSON.stringify(word)})`] });
              const receipt = await ctx.verify([process.execPath, "-e", "process.exit(require('fs').readFileSync('answer.txt','utf8').length>0?0:1)"]);
              return { check: receipt.status };
            }
          })
          .start();
        expect(ok.record.status).toBe("stopped"); // a process that returns normally ends stopped
        expect(ok.value).toEqual({ check: "passed" });
        expect(ok.record.spend.tokens).toBe(recorded);
        expect(ok.promotions.length).toBeGreaterThan(0);

        const capped = await harness
          .defineAgentProcess({ name: "capped", budget: { maxTokens: 1 }, policy: { killOnBudgetExceeded: true }, main: async (ctx) => { await agentStep(ctx); } })
          .start();
        expect(capped.record.status).toBe("killed");
        expect((capped.error as { code?: string } | undefined)?.code).toBe("budget_exceeded");
      } finally {
        await harness.stop();
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
