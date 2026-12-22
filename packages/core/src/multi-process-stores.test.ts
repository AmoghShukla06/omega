import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { FileAgentMailboxStore, createAgentEndpoint, createAgentMailboxSession } from "./index.js";
import { FileSharedMemoryPlanePersistence } from "./shared-memory-plane.js";
import { raceProcesses } from "./process-race.child.js";

/**
 * Separate OS processes racing on one file-backed store. The in-process queue cannot help here, so
 * these cases fail if the cross-process directory lock goes missing.
 */
const T0 = "2026-06-01T10:00:00.000Z";
const lead = createAgentEndpoint({
  id: "agent:lead",
  kind: "agent",
  agentId: "lead",
  name: "Lead",
});
const worker = (i: number) =>
  createAgentEndpoint({ id: `agent:w${i}`, kind: "subagent", agentId: `w${i}`, name: `W${i}` });

describe("file stores under real concurrent processes", () => {
  it("six mailbox worker processes claim 12 deliveries: each is handed to exactly one", async () => {
    const race = await raceProcesses({
      count: 6,
      env: {},
      setup: async (dir) => {
        const store = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
        await store.saveSession(
          createAgentMailboxSession({
            id: "s1",
            objective: "fan out",
            createdAt: T0,
            participants: [
              { endpoint: lead, role: "main" },
              ...Array.from({ length: 6 }, (_, i) => ({
                endpoint: worker(i),
                role: "worker" as const,
              })),
            ],
          }),
        );
        for (let n = 1; n <= 12; n++) {
          await store.appendDelivery({
            id: `d${n}`,
            sessionId: "s1",
            createdAt: T0,
            message: {
              id: `m${n}`,
              conversationId: "c",
              from: lead,
              to: worker(0),
              intent: "delegation",
              content: `job ${n}`,
              timestamp: T0,
            },
          });
        }
      },
      body: `
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const { FileAgentMailboxStore } = await import(pathToFileURL(path.join(process.env.OMEGA_RACE_SRC, "agent-mailbox.ts")).href);
        const i = process.env.OMEGA_RACE_INDEX;
        const me = { id: "agent:w" + i, kind: "subagent", agentId: "w" + i, name: "W" + i };
        const store = new FileAgentMailboxStore(path.join(process.env.OMEGA_RACE_DIR, "mailbox.json"));
        await gate();
        const mine = [];
        for (let k = 0; k < 20; k++) {
          const got = await store.claimNextDelivery({ sessionId: "s1" }, me, { now: "2026-06-01T10:05:00.000Z", leaseMs: 600000 });
          if (!got) break;
          mine.push(got.id);
        }
        process.stdout.write(JSON.stringify(mine));
      `,
    });
    try {
      const all = race.outputs.flatMap((o) => JSON.parse(o) as string[]);
      expect(all.sort()).toEqual(Array.from({ length: 12 }, (_, i) => `d${i + 1}`).sort());
      const stored = await new FileAgentMailboxStore(
        path.join(race.dir, "mailbox.json"),
      ).listDeliveries({ sessionId: "s1" });
      expect(stored.every((d) => d.status === "claimed" && d.attempts === 1)).toBe(true);
    } finally {
      await race.cleanup();
    }
  }, 120_000);

  it("five shared-memory processes append 6 records each and compare-and-swap one counter: no record or version is lost", async () => {
    const race = await raceProcesses({
      count: 5,
      env: {},
      setup: async (dir) => {
        const { createAgentSociety } = await import("./agent-communication.js");
        const { createSharedMemoryPlane } = await import("./shared-memory-plane.js");
        const p = createSharedMemoryPlane({
          society: createAgentSociety({
            id: "soc",
            purpose: "p",
            members: [{ endpoint: { id: "ep_w0", kind: "agent", agentId: "w0" }, role: "member" }],
            createdAt: T0,
          }),
          policy: {
            scopes: {
              private: { read: true, write: true },
              society: { read: true, write: true },
              shared: { read: true, write: true },
            },
            societyId: "soc",
            tenantId: "t",
          },
          persistence: new FileSharedMemoryPlanePersistence(path.join(dir, "plane")),
          idGen: (prefix) => `${prefix}_seed`,
        });
        await p.appendShared(
          { content: "seed", tags: ["counter"] },
          { agentId: "w0", societyId: "soc", tenantId: "t" },
        );
      },
      body: `
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const src = (f) => import(pathToFileURL(path.join(process.env.OMEGA_RACE_SRC, f)).href);
        const { createAgentSociety } = await src("agent-communication.ts");
        const { createSharedMemoryPlane, FileSharedMemoryPlanePersistence } = await src("shared-memory-plane.ts");
        const i = process.env.OMEGA_RACE_INDEX;
        const agentId = "w" + i;
        let n = 0;
        const plane = createSharedMemoryPlane({
          society: createAgentSociety({ id: "soc", purpose: "p", members: [{ endpoint: { id: "ep_w0", kind: "agent", agentId: "w0" }, role: "member" }, { endpoint: { id: "ep_" + agentId, kind: "agent", agentId }, role: "member" }], createdAt: "2026-06-01T10:00:00.000Z" }),
          policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc", tenantId: "t" },
          persistence: new FileSharedMemoryPlanePersistence(path.join(process.env.OMEGA_RACE_DIR, "plane")),
          idGen: (prefix) => prefix + "_p" + i + "_" + (++n)
        });
        const ctx = { agentId, societyId: "soc", tenantId: "t" };
        await gate();
        const versions = [];
        for (let k = 0; k < 6; k++) versions.push((await plane.appendShared({ content: "fact-" + i + "-" + k, tags: ["fact"] }, ctx)).provenance.version);
        const hits = await plane.retrieve("counter", ctx, 10);
        const seedId = hits[0].id;
        let expected = hits[0].provenance ? hits[0].provenance.version : 1;
        let won;
        for (let a = 0; a < 200 && won === undefined; a++) {
          const r = await plane.casReplace(seedId, expected, { content: "writer-" + i, tags: ["counter"] }, ctx);
          if (r && r.conflict) expected = r.actualVersion; else won = expected;
        }
        process.stdout.write(JSON.stringify({ versions, won }));
      `,
    });
    try {
      const results = race.outputs.map(
        (o) => JSON.parse(o) as { versions: number[]; won?: number },
      );
      expect(new Set(results.flatMap((r) => r.versions)).size).toBe(30);
      const wins = results.map((r) => r.won);
      expect(wins.every((w) => typeof w === "number")).toBe(true);
      expect(new Set(wins).size).toBe(5);
      const { createAgentSociety } = await import("./agent-communication.js");
      const { createSharedMemoryPlane } = await import("./shared-memory-plane.js");
      const reader = createSharedMemoryPlane({
        society: createAgentSociety({
          id: "soc",
          purpose: "p",
          members: [{ endpoint: { id: "ep_w0", kind: "agent", agentId: "w0" }, role: "member" }],
          createdAt: T0,
        }),
        policy: {
          scopes: {
            private: { read: true, write: true },
            society: { read: true, write: true },
            shared: { read: true, write: true },
          },
          societyId: "soc",
          tenantId: "t",
        },
        persistence: new FileSharedMemoryPlanePersistence(path.join(race.dir, "plane")),
      });
      const facts = await reader.retrieve(
        "fact",
        { agentId: "w0", societyId: "soc", tenantId: "t" },
        100,
      );
      expect(new Set(facts.map((f) => f.content).filter((c) => c.startsWith("fact-"))).size).toBe(
        30,
      );
    } finally {
      await race.cleanup();
    }
  }, 120_000);

  it("50 OS worker processes send, claim, and acknowledge 500 mailbox deliveries with zero drops or re-deliveries", async () => {
    const race = await raceProcesses({
      count: 50,
      env: {},
      setup: async (dir) => {
        const store = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
        await store.saveSession(
          createAgentMailboxSession({
            id: "s-50-proc",
            objective: "50-process stress",
            createdAt: T0,
            participants: [
              { endpoint: lead, role: "main" },
              ...Array.from({ length: 50 }, (_, i) => ({
                endpoint: worker(i),
                role: "worker" as const,
              })),
            ],
          }),
        );
      },
      body: `
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const { FileAgentMailboxStore } = await import(pathToFileURL(path.join(process.env.OMEGA_RACE_SRC, "agent-mailbox.ts")).href);
        const i = Number(process.env.OMEGA_RACE_INDEX);
        const me = { id: "agent:w" + i, kind: "subagent", agentId: "w" + i, name: "W" + i };
        const lead = { id: "agent:lead", kind: "agent", agentId: "lead", name: "Lead" };
        const store = new FileAgentMailboxStore(path.join(process.env.OMEGA_RACE_DIR, "mailbox.json"));
        await gate();
        for (let k = 0; k < 10; k++) {
          const id = "p" + i + "_d" + k;
          await store.appendDelivery({
            id,
            sessionId: "s-50-proc",
            createdAt: "2026-06-01T10:00:00.000Z",
            message: { id: "m_" + id, conversationId: "c", from: lead, to: me, intent: "delegation", content: id, timestamp: "2026-06-01T10:00:00.000Z" },
          });
        }
        const acked = [];
        for (;;) {
          const claimed = await store.claimNextDelivery({ sessionId: "s-50-proc", toId: me.id }, me, { now: "2026-06-01T10:05:00.000Z", leaseMs: 600000 });
          if (!claimed) break;
          await store.acknowledgeDelivery(claimed.id, { by: me, status: "handled", at: "2026-06-01T10:05:01.000Z", summary: "ok" });
          acked.push(claimed.id);
        }
        process.stdout.write(JSON.stringify(acked));
      `,
    });
    try {
      const claimed = race.outputs.flatMap((o) => JSON.parse(o) as string[]);
      expect(claimed).toHaveLength(500);
      expect(new Set(claimed).size).toBe(500);
      const stored = await new FileAgentMailboxStore(
        path.join(race.dir, "mailbox.json"),
      ).listDeliveries({ sessionId: "s-50-proc" });
      expect(stored).toHaveLength(500);
      expect(stored.map((d) => d.sequence)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
      expect(stored.every((d) => d.status === "acknowledged" && d.attempts === 1)).toBe(true);
    } finally {
      await race.cleanup();
    }
  }, 120_000);
});

interface ColdCliSample {
  readonly order: number;
  readonly opMs: number;
  readonly wallMs: number;
}

const COLD_CLI_CORE_FILES = [
  "agent-mailbox.ts",
  "agent-mailbox-wal.ts",
  "agent-mailbox-guards.ts",
  "agent-mailbox-policy.ts",
  "agent-communication.ts",
  "file-store-lock.ts",
  "id.ts",
  "own-fields.ts",
  "types.ts",
  "harness-os/runtime/jsonl-append-async.ts",
  "harness-os/runtime/jsonl-append-boundary.ts",
] as const;

function percentile95(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95));
  return Number(sorted[idx]!.toFixed(2));
}

function summarizeFirstLastDeciles(samples: readonly ColdCliSample[]): {
  readonly first10OpP95: number;
  readonly last10OpP95: number;
  readonly first10WallP95: number;
  readonly last10WallP95: number;
} {
  const ordered = [...samples].sort((left, right) => left.order - right.order);
  const decileCount = Math.max(1, Math.floor(ordered.length * 0.1));
  const first = ordered.slice(0, decileCount);
  const last = ordered.slice(-decileCount);
  return {
    first10OpP95: percentile95(first.map((item) => item.opMs)),
    last10OpP95: percentile95(last.map((item) => item.opMs)),
    first10WallP95: percentile95(first.map((item) => item.wallMs)),
    last10WallP95: percentile95(last.map((item) => item.wallMs)),
  };
}

async function runColdCliMailboxLoad(workers: number, perWorker: number, sessionId: string) {
  const workDir = await mkdtemp(path.join(tmpdir(), "omega-cold-cli-mailbox-"));
  const compiledDir = path.join(workDir, "compiled");
  const srcDir = path.dirname(fileURLToPath(import.meta.url));
  const storePath = path.join(workDir, "mailbox.json");
  try {
    await mkdir(path.join(compiledDir, "harness-os", "runtime"), { recursive: true });
    await writeFile(path.join(compiledDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    for (const rel of COLD_CLI_CORE_FILES) {
      const sourceText = await readFile(path.join(srcDir, rel), "utf8");
      const transpiled = ts.transpileModule(sourceText, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          sourceMap: false,
        },
      }).outputText;
      await writeFile(path.join(compiledDir, rel.replace(/\.ts$/, ".js")), transpiled, "utf8");
    }

    const cliScriptPath = path.join(compiledDir, "mailbox-cli-cmd.mjs");
    await writeFile(
      cliScriptPath,
      `
import { performance } from "node:perf_hooks";
import { createAgentEndpoint } from "./agent-communication.js";
import { FileAgentMailboxStore, createAgentMailboxSession } from "./agent-mailbox.js";

const [op, file, arg1, arg2, arg3] = process.argv.slice(2);
const store = new FileAgentMailboxStore(file);
const t0 = performance.now();
if (op === "open") {
  const sid = arg1;
  const workerCount = Number(arg2);
  const leadEndpoint = createAgentEndpoint({ id: "agent:lead", kind: "agent", agentId: "lead", name: "Lead" });
  const participants = [
    { endpoint: leadEndpoint, role: "main" },
    ...Array.from({ length: workerCount }, (_, index) => ({
      endpoint: createAgentEndpoint({ id: "agent:w" + index, kind: "subagent", agentId: "w" + index, name: "W" + index }),
      role: "worker",
    })),
  ];
  await store.saveSession(createAgentMailboxSession({
    id: sid,
    objective: "cold cli scalability",
    createdAt: "2026-06-01T10:00:00.000Z",
    participants,
  }));
  process.stdout.write(JSON.stringify({ ok: true, opMs: performance.now() - t0 }));
} else if (op === "send") {
  const sid = arg1;
  const id = arg2;
  const toId = arg3;
  const leadEndpoint = { id: "agent:lead", kind: "agent", agentId: "lead", name: "Lead" };
  const toEndpoint = { id: toId, kind: "subagent", agentId: toId.replace("agent:", ""), name: toId };
  const delivery = await store.appendDelivery({
    id,
    sessionId: sid,
    createdAt: "2026-06-01T10:00:00.000Z",
    message: {
      id: "msg_" + id,
      conversationId: "conv-cold-cli",
      from: leadEndpoint,
      to: toEndpoint,
      intent: "delegation",
      content: "work_" + id,
      timestamp: "2026-06-01T10:00:00.000Z",
    },
  });
  process.stdout.write(JSON.stringify({ id: delivery.id, opMs: performance.now() - t0 }));
} else if (op === "claim") {
  const sid = arg1;
  const toId = arg2;
  const claimer = { id: toId, kind: "subagent", agentId: toId.replace("agent:", ""), name: toId };
  const delivery = await store.claimNextDelivery(
    { sessionId: sid, toId },
    claimer,
    { now: "2026-06-01T10:05:00.000Z", leaseMs: 600_000 },
  );
  if (!delivery) {
    throw new Error("Expected claimable delivery for " + toId);
  }
  process.stdout.write(JSON.stringify({ id: delivery.id, opMs: performance.now() - t0 }));
} else if (op === "ack") {
  const id = arg1;
  const byId = arg2;
  const by = { id: byId, kind: "subagent", agentId: byId.replace("agent:", ""), name: byId };
  const delivery = await store.acknowledgeDelivery(id, {
    by,
    status: "handled",
    at: "2026-06-01T10:05:01.000Z",
    summary: "done",
  });
  process.stdout.write(JSON.stringify({ id: delivery.id, attempts: delivery.attempts, opMs: performance.now() - t0 }));
} else {
  throw new Error("Unknown op: " + op);
}
`,
      "utf8",
    );

    let dispatchOrder = 0;
    const failures: string[] = [];
    const runCommand = async <T extends { opMs: number }>(args: readonly string[]): Promise<T & ColdCliSample> => {
      const order = ++dispatchOrder;
      const t0 = performance.now();
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliScriptPath, ...args], {
          cwd: workDir,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("close", (code) => {
          if (code !== 0) {
            const msg = `${args[0]} exit=${code}: ${stderr.trim() || stdout.trim()}`;
            failures.push(msg);
            reject(new Error(msg));
            return;
          }
          const parsed = JSON.parse(stdout) as T;
          resolve({ ...parsed, order, opMs: parsed.opMs, wallMs: performance.now() - t0 });
        });
      });
    };

    const startedAt = performance.now();
    await runCommand(["open", storePath, sessionId, String(workers)]);

    const sendSamples: ColdCliSample[] = [];
    await Promise.all(
      Array.from({ length: workers }, async (_, w) => {
        for (let k = 0; k < perWorker; k++) {
          sendSamples.push(
            await runCommand(["send", storePath, sessionId, `cmd_${k}_${w}`, `agent:w${w}`]),
          );
        }
      }),
    );

    const claimSamples: ColdCliSample[] = [];
    const ackSamples: ColdCliSample[] = [];
    const ackedIds: string[] = [];
    await Promise.all(
      Array.from({ length: workers }, async (_, w) => {
        for (let k = 0; k < perWorker; k++) {
          const claimed = await runCommand<{ id: string; opMs: number }>([
            "claim",
            storePath,
            sessionId,
            `agent:w${w}`,
          ]);
          claimSamples.push(claimed);
          const acked = await runCommand<{ id: string; attempts: number; opMs: number }>([
            "ack",
            storePath,
            claimed.id,
            `agent:w${w}`,
          ]);
          ackSamples.push(acked);
          expect(acked.attempts).toBe(1);
          ackedIds.push(acked.id);
        }
      }),
    );

    const expectedTotal = workers * perWorker;
    expect(failures).toEqual([]);
    expect(sendSamples).toHaveLength(expectedTotal);
    expect(claimSamples).toHaveLength(expectedTotal);
    expect(ackSamples).toHaveLength(expectedTotal);
    expect(new Set(ackedIds).size).toBe(expectedTotal);

    const verifier = new FileAgentMailboxStore(storePath);
    const stored = await verifier.listDeliveries({ sessionId });
    expect(stored).toHaveLength(expectedTotal);
    expect(stored.map((item) => item.sequence)).toEqual(
      Array.from({ length: expectedTotal }, (_, i) => i + 1),
    );
    expect(stored.every((item) => item.status === "acknowledged" && item.attempts === 1)).toBe(true);

    const baseJson = JSON.parse(await readFile(storePath, "utf8")) as {
      archivedDeliveryCount?: number;
      deliveries?: unknown[];
    };
    const baseStat = await stat(storePath);
    const archiveStat = await stat(`${storePath}.archive.jsonl`);
    expect((baseJson.archivedDeliveryCount ?? 0)).toBeGreaterThan(0);
    expect((baseJson.deliveries ?? []).length).toBeLessThan(expectedTotal);
    expect(archiveStat.size).toBeGreaterThan(0);

    const send = summarizeFirstLastDeciles(sendSamples);
    const claim = summarizeFirstLastDeciles(claimSamples);
    const ack = summarizeFirstLastDeciles(ackSamples);
    // Allow bounded OS scheduling jitter on shared CI runners while still catching O(N) latency growth.
    const flatBound = (baseline: number): number => Math.max(baseline * 1.5, baseline + 25);
    expect(send.last10OpP95).toBeLessThanOrEqual(flatBound(send.first10OpP95));
    expect(claim.last10OpP95).toBeLessThanOrEqual(flatBound(claim.first10OpP95));
    expect(ack.last10OpP95).toBeLessThanOrEqual(flatBound(ack.first10OpP95));

    return {
      workers,
      perWorker,
      totalMessages: expectedTotal,
      coldProcesses: 1 + expectedTotal * 3,
      durationSec: Number(((performance.now() - startedAt) / 1000).toFixed(2)),
      baseBytes: baseStat.size,
      archiveBytes: archiveStat.size,
      activeInBase: (baseJson.deliveries ?? []).length,
      archivedCount: baseJson.archivedDeliveryCount ?? 0,
      send,
      claim,
      ack,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

describe("cold CLI one-process-per-command mailbox scalability", () => {
  it(
    "spawns one cold OS process per command across 20 senders x 20 messages and 20 claimers with O(active) base compaction and flat p95 latency",
    async () => {
      const stats = await runColdCliMailboxLoad(20, 20, "s-cold-20x20");
      console.info("[MAILBOX_COLD_CLI_20X20]", JSON.stringify(stats));
    },
    120_000,
  );

  it.runIf(process.env.OMEGA_MAILBOX_STRESS === "1")(
    "spawns one cold OS process per command across 50 senders x 40 messages (2,000 deliveries) and 50 claimers with zero failures and flat p95 latency",
    async () => {
      const stats = await runColdCliMailboxLoad(50, 40, "s-cold-50x40");
      console.info("[MAILBOX_COLD_CLI_50X40]", JSON.stringify(stats));
    },
    300_000,
  );
});
