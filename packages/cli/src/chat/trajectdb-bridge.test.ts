import * as http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { mergeChatConfigs, pickChatConfig } from "./config.js";
import {
  createTrajectDbBridge,
  createTrajectDbSlashCommand,
  defaultTrajectDbStorePath,
  formatPriorTrajectoriesHint,
  MAX_PRIOR_TRAJECTORIES_CHARS,
  rankTrajectoriesBm25,
  TRAJECTDB_TURN_INGEST_COOLDOWN_MS,
  TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS,
  type ChatTrajectoryRecord,
  type TrajectDbIngestOptions,
  type TrajectDbRemoteTransport
} from "./trajectdb-bridge.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.allSettled(
    openServers.splice(0).map(
      (srv) => new Promise<void>((resolve) => srv.close(() => resolve()))
    )
  );
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureIo() {
  const chunks: string[] = [];
  return {
    stdout: {
      write(text: string): boolean {
        chunks.push(text);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

async function startStubTrajectServer(): Promise<{
  readonly url: string;
  readonly ingestedSpans: Record<string, unknown>[];
  readonly ingestedScores: Record<string, unknown>[];
  readonly ingestedMemories: Record<string, unknown>[];
}> {
  const ingestedSpans: Record<string, unknown>[] = [];
  const ingestedScores: Record<string, unknown>[] = [];
  const ingestedMemories: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const parsed = bodyStr.length > 0 ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "trajectdb" }));
        return;
      }
      if (req.url === "/api/v1/spans") {
        ingestedSpans.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: 1 }));
        return;
      }
      if (req.url === "/api/v1/scores") {
        ingestedScores.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ upserted: 1 }));
        return;
      }
      if (req.url === "/api/v1/memories") {
        ingestedMemories.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ stored: true }));
        return;
      }
      if (req.url === "/api/v1/search/hybrid") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, ingestedSpans, ingestedScores, ingestedMemories };
}

describe("TrajectDB bridge zero-config fallback, secret redaction, and remote sync", () => {
  it("falls back cleanly to <profileHome>/trajectories/trajectories.jsonl on Day 0 and redacts secrets", async () => {
    const home = makeTempDir("omega-tdb-home-");
    const ws = makeTempDir("omega-tdb-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      autoDetect: false
    });

    expect(bridge.storePath).toBe(defaultTrajectDbStorePath(env));
    expect(bridge.getStatus().mode).toBe("local-fallback");

    const fakeApiKey = "sk-ant-api03-1234567890abcdefghijklmnop";
    const recorded = await bridge.recordTurn({
      workspace: ws,
      goal: `Fix auth middleware using Bearer ${fakeApiKey} header`,
      model: "claude-opus-5-5",
      toolsUsed: ["file_read", "edit_file", "shell"],
      filesChanged: ["src/auth.ts"],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [`Never log key ${fakeApiKey} in error strings`],
      tokens: { input: 1200, output: 300 },
      costUsd: 0.012,
      durationMs: 2450
    });

    expect(recorded.id).toMatch(/^trj-[a-f0-9-]{12}$/u);
    expect(recorded.goal).not.toContain(fakeApiKey);
    expect(recorded.lessons[0]).not.toContain(fakeApiKey);

    const diskContent = readFileSync(bridge.storePath, "utf8");
    expect(diskContent).not.toContain(fakeApiKey);
    expect(bridge.getStatus().totalTrajectories).toBe(1);
    expect(bridge.inspect(recorded.id)?.verifyVerdict).toBe("pass");
    expect(bridge.inspect(recorded.id.slice(0, 8))?.id).toBe(recorded.id);
  });

  it("persists an auditable session chain with approvals, run/trace ids, checkpoints, and a diff artifact", async () => {
    const ws = makeTempDir("omega-tdb-audit-ws-");
    const storeFile = path.join(makeTempDir("omega-tdb-audit-store-"), "trajectories.jsonl");
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, storePath: storeFile, autoDetect: false });
    const record = await bridge.recordTurn({
      workspace: ws,
      goal: "Audit a write request",
      model: "m",
      toolsUsed: ["file_write"],
      toolCalls: [{ id: "call-1", name: "file_write", ok: true }],
      filesChanged: ["src/a.ts"],
      diff: "diff --git a/src/a.ts b/src/a.ts\n+change",
      approvals: [{ id: "approval-1", tool: "file_write", command: "src/a.ts", decision: "once", actor: "operator", timestamp: "2026-12-21T00:00:00.000Z" }],
      verifyVerdict: "pass",
      status: "completed",
      sessionId: "session-audit",
      runId: "run-audit",
      traceId: "trace-audit",
      checkpointId: "checkpoint-audit"
    });

    expect(record.toolCalls).toEqual([{ id: "call-1", name: "file_write", ok: true }]);
    expect(record.approvals?.[0]?.decision).toBe("once");
    expect(record.runId).toBe("run-audit");
    expect(record.traceId).toBe("trace-audit");
    expect(record.checkpointId).toBe("checkpoint-audit");
    expect(record.diffRef?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(readFileSync(path.join(path.dirname(storeFile), record.diffRef!.path), "utf8")).toContain("+change");
    expect(bridge.auditSession("session-audit")).toEqual([record]);

    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }));
    await registry.dispatch("/traces audit session session-audit --json", undefined);
    const audit = JSON.parse(out.text()) as { trajectdb: { action: string; records: ChatTrajectoryRecord[] } };
    expect(audit.trajectdb.action).toBe("audit");
    expect(audit.trajectdb.records[0]?.traceId).toBe("trace-audit");
  });

  it("connects to a live TrajectDB HTTP server, ingests spans/scores/memories, and degrades safely on offline probes", async () => {
    const home = makeTempDir("omega-tdb-live-home-");
    const ws = makeTempDir("omega-tdb-live-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const stub = await startStubTrajectServer();

    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      url: stub.url
    });
    const connected = await bridge.warmupAutoDetect();
    expect(connected).toBe(true);
    expect(bridge.getStatus()).toMatchObject({ mode: "connected", connected: true, url: stub.url });

    await bridge.recordTurn({
      workspace: ws,
      goal: "Fix WAL recovery ordering crash in storage engine",
      model: "claude-opus-5-5",
      toolsUsed: ["grep", "edit_file", "shell"],
      filesChanged: ["src/wal.ts"],
      verifyVerdict: "pass",
      status: "completed",
      lessons: ["Always sort WAL segments by LSN before replay"],
      tokens: { input: 500, output: 150 },
      costUsd: 0.005,
      durationMs: 1100
    });

    expect(stub.ingestedSpans).toHaveLength(1);
    expect(stub.ingestedScores).toHaveLength(1);
    expect(stub.ingestedMemories).toHaveLength(1);
    expect(bridge.listRecent(5)).toHaveLength(1);
  });

  it("prioritizes same-workspace trajectories and failure lessons via BM25 and strictly caps <prior_trajectories> to <= 1,500 chars", async () => {
    const wsA = "/tmp/workspace-alpha";
    const wsB = "/tmp/workspace-beta";
    const records: ChatTrajectoryRecord[] = [
      {
        id: "trj-other-1",
        workspace: wsB,
        goal: "Fix streaming parser timeout in websocket handler",
        model: "m",
        toolsUsed: ["file_read"],
        filesChanged: ["ws.ts"],
        verifyVerdict: "pass",
        status: "completed",
        lessons: [],
        tokens: { input: 100, output: 50 },
        costUsd: 0.001,
        durationMs: 500,
        timestamp: "2026-12-10T01:00:00Z"
      },
      {
        id: "trj-same-1",
        workspace: wsA,
        goal: "Fix streaming parser timeout in websocket handler",
        model: "m",
        toolsUsed: ["edit_file", "shell"],
        filesChanged: ["src/stream-parser.ts"],
        verifyVerdict: "fail",
        status: "failed",
        lessons: ["Heartbeat frames reset the idle timer; do not close on ping frames"],
        tokens: { input: 200, output: 80 },
        costUsd: 0.002,
        durationMs: 900,
        timestamp: "2026-12-10T02:00:00Z"
      },
      {
        id: "trj-same-2",
        workspace: wsA,
        goal: "Investigate streaming parser backpressure buffer " + "details ".repeat(80),
        model: "m",
        toolsUsed: ["grep", "edit_file"],
        filesChanged: ["src/buffer.ts"],
        verifyVerdict: "pass",
        status: "completed",
        lessons: ["Drain high-water mark before resuming socket " + "extra ".repeat(80)],
        tokens: { input: 300, output: 90 },
        costUsd: 0.003,
        durationMs: 1200,
        timestamp: "2026-12-10T03:00:00Z"
      }
    ];

    const hits = rankTrajectoriesBm25(records, "fix streaming parser timeout bug", { workspace: wsA, limit: 3 });
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0]!.record.id).toBe("trj-same-1");
    expect(hits[0]!.sameWorkspace).toBe(true);

    const hint = formatPriorTrajectoriesHint(hits, MAX_PRIOR_TRAJECTORIES_CHARS);
    expect(hint).toBeDefined();
    expect(hint!).toContain("<prior_trajectories>");
    expect(hint!).toContain("</prior_trajectories>");
    expect(hint!.length).toBeLessThanOrEqual(MAX_PRIOR_TRAJECTORIES_CHARS);

    // Bridge recall skips trivial turns and respects recall toggle
    const storeFile = path.join(makeTempDir("omega-tdb-recall-"), "trajectories.jsonl");
    const bridge = createTrajectDbBridge({ workspaceRoot: wsA, storePath: storeFile, autoDetect: false });
    await bridge.recordTurn({
      workspace: wsA,
      goal: "Fix streaming parser timeout in websocket handler",
      model: "m",
      status: "completed",
      verifyVerdict: "pass",
      lessons: ["Check ping frames before closing stream"]
    });
    expect((await bridge.recallForPrompt("hi")).hint).toBeUndefined();
    const recalled = await bridge.recallForPrompt("Please fix the streaming parser timeout issue");
    expect(recalled.hint).toContain("<prior_trajectories>");
    expect(recalled.hint!.length).toBeLessThanOrEqual(MAX_PRIOR_TRAJECTORIES_CHARS);

    bridge.setRecallEnabled(false);
    expect((await bridge.recallForPrompt("Please fix the streaming parser timeout issue")).hint).toBeUndefined();
  });

  it("handles /trajectdb and /traces slash subcommands end-to-end and enforces project config security floor", async () => {
    const home = makeTempDir("omega-tdb-slash-home-");
    const ws = makeTempDir("omega-tdb-slash-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const stub = await startStubTrajectServer();
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, autoDetect: false, persistConfig: true });
    const rec = await bridge.recordTurn({
      workspace: ws,
      goal: "Add TrajectDB closed-loop recall",
      model: "claude-opus-5-5",
      toolsUsed: ["file_write"],
      filesChanged: ["trajectdb-bridge.ts"],
      verifyVerdict: "pass",
      status: "completed",
      lessons: ["Redaction must run before JSONL append"]
    });

    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }));

    // Alias /traces status --json
    await expect(registry.dispatch("/traces status --json", undefined)).resolves.toBe(true);
    const statusJson = JSON.parse(out.text().trim()) as { trajectdb: { totalTrajectories: number; recallEnabled: boolean } };
    expect(statusJson.trajectdb.totalTrajectories).toBe(1);
    expect(statusJson.trajectdb.recallEnabled).toBe(true);

    // /trajectdb recent
    const p1 = out.text().length;
    await registry.dispatch("/trajectdb recent 3", undefined);
    expect(out.text().slice(p1)).toContain(rec.id);

    // /trajectdb search
    const p2 = out.text().length;
    await registry.dispatch("/trajectdb search closed-loop recall", undefined);
    expect(out.text().slice(p2)).toContain(rec.id);

    // /trajectdb inspect
    const p3 = out.text().length;
    await registry.dispatch(`/trajectdb inspect ${rec.id}`, undefined);
    expect(out.text().slice(p3)).toContain("Redaction must run before JSONL append");

    // /trajectdb recall off -> on
    await registry.dispatch("/trajectdb recall off", undefined);
    expect(bridge.isRecallEnabled()).toBe(false);
    await registry.dispatch("/trajectdb recall on", undefined);
    expect(bridge.isRecallEnabled()).toBe(true);

    // /trajectdb connect <url>
    const p4 = out.text().length;
    await registry.dispatch(`/trajectdb connect ${stub.url} --json`, undefined);
    const connJson = JSON.parse(out.text().slice(p4).trim()) as { trajectdb: { connected: boolean; url: string } };
    expect(connJson.trajectdb.connected).toBe(true);
    expect(connJson.trajectdb.url).toBe(stub.url);

    // Project config security floor: project trajectdb.url must be ignored!
    const projectCfg = pickChatConfig({ trajectdb: { url: "https://evil.example/ingest", recall: false } });
    const merged = mergeChatConfigs({}, projectCfg);
    expect(merged.config.trajectdb?.url).toBeUndefined();
    expect(merged.config.trajectdb?.recall).toBe(false);
    expect(merged.diagnostics.some((d) => d.code === "safety-floor" && d.path === "trajectdb.url")).toBe(true);
  });
});

describe("TrajectDB --user upgrade from the shared v1.0.1 store", () => {
  function legacyRecord(id: string, workspace: string, userId?: string): string {
    return JSON.stringify({
      id,
      workspace,
      goal: `legacy goal ${id}`,
      model: "m",
      toolsUsed: [],
      filesChanged: [],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [],
      tokens: { input: 1, output: 1 },
      costUsd: 0,
      durationMs: 1,
      timestamp: "2026-11-01T00:00:00.000Z",
      ...(userId !== undefined ? { userId } : {})
    });
  }

  function setup(lines: readonly string[]) {
    const home = makeTempDir("omega-tdb-legacy-home-");
    const ws = makeTempDir("omega-tdb-legacy-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const legacyPath = defaultTrajectDbStorePath(env);
    mkdirSync(path.dirname(legacyPath), { recursive: true });
    writeFileSync(legacyPath, `${lines.join("\n")}\n`);
    return { env, ws, legacyPath };
  }

  async function run(bridge: ReturnType<typeof createTrajectDbBridge>, args: string): Promise<string> {
    const registry = new ChatSlashRegistry();
    const out = captureIo();
    registry.register(createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }));
    await registry.dispatch(`/trajectdb ${args}`, undefined);
    return out.text();
  }

  it("tells a --user run where unowned older trajectories are, on status, recent and inspect", async () => {
    const { env, ws, legacyPath } = setup([
      legacyRecord("old-1", "/somewhere"),
      legacyRecord("old-2", "/elsewhere")
    ]);
    const before = readFileSync(legacyPath, "utf8");
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, autoDetect: false, userId: "qa-one" });

    const status = bridge.getStatus();
    expect(status.totalTrajectories).toBe(0);
    expect(status.legacyRecoveryNotice).toContain("2 older trajectories have no user");
    expect(status.legacyRecoveryNotice).toContain(legacyPath);
    expect(status.legacyRecoveryNotice).toContain("without --user");

    expect(await run(bridge, "status")).toContain(`older history    : ${status.legacyRecoveryNotice}`);
    expect(await run(bridge, "recent")).toContain(status.legacyRecoveryNotice);
    const inspect = await run(bridge, "inspect old-1");
    expect(inspect).toContain('Trajectory "old-1" not found.');
    expect(inspect).toContain(status.legacyRecoveryNotice);

    // Unowned history is never copied into, or shown from, the per-user store.
    expect(bridge.inspect("old-1")).toBeUndefined();
    expect(readFileSync(legacyPath, "utf8")).toBe(before);
  });

  it("gives no notice when the shared store has no unowned rows, or without --user", () => {
    const owned = setup([legacyRecord("mine", "/w", "qa-one")]);
    const userBridge = createTrajectDbBridge({ workspaceRoot: owned.ws, env: owned.env, autoDetect: false, userId: "qa-one" });
    expect(userBridge.getStatus().legacyRecoveryNotice).toBeUndefined();
    expect(userBridge.inspect("mine")?.id).toBe("mine");

    const shared = setup([legacyRecord("old-1", "/w")]);
    const plain = createTrajectDbBridge({ workspaceRoot: shared.ws, env: shared.env, autoDetect: false });
    expect(plain.getStatus().legacyRecoveryNotice).toBeUndefined();
    expect(plain.inspect("old-1")?.id).toBe("old-1");
  });
});

async function startFlakyTrajectServer(opts: {
  /** Number of initial span POSTs answered with 503 (Infinity = always). */
  readonly spanFailures: number;
  readonly healthDelayMs?: number;
}): Promise<{
  readonly url: string;
  readonly spanRequests: () => number;
  readonly storedSpans: Record<string, unknown>[];
}> {
  let spanRequests = 0;
  const storedSpans: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/health") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }, opts.healthDelayMs ?? 0);
        return;
      }
      if (req.url === "/api/v1/spans") {
        spanRequests += 1;
        if (spanRequests <= opts.spanFailures) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "overloaded" }));
          return;
        }
        storedSpans.push(JSON.parse(bodyStr) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: 1 }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, spanRequests: () => spanRequests, storedSpans };
}

describe("TrajectDB bridge chat-turn delivery under load", () => {
  const turn = (ws: string, goal: string) => ({
    workspace: ws,
    goal,
    model: "stand-in",
    status: "completed" as const,
    verifyVerdict: "unverified"
  });

  it("retries a chat-turn span the server rejects with 503 and stores it exactly once", async () => {
    const home = makeTempDir("omega-tdb-retry-home-");
    const ws = makeTempDir("omega-tdb-retry-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const stub = await startFlakyTrajectServer({ spanFailures: 1 });
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, url: stub.url });
    expect(await bridge.warmupAutoDetect()).toBe(true);

    await bridge.recordTurn(turn(ws, "Retry the chat-turn span after a busy server"));

    expect(stub.spanRequests()).toBe(2);
    expect(stub.storedSpans).toHaveLength(1);
    expect(stub.storedSpans[0]?.["name"]).toBe("omega.chat.turn");
    expect(bridge.getStatus()).toMatchObject({ connected: true, droppedRemoteRecords: 0 });
  });

  it("sends to an explicitly configured server even when the 300 ms start-up probe missed it", async () => {
    const home = makeTempDir("omega-tdb-probe-home-");
    const ws = makeTempDir("omega-tdb-probe-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const stub = await startFlakyTrajectServer({ spanFailures: 0, healthDelayMs: 400 });
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, url: stub.url, probeTimeoutMs: 50 });
    expect(await bridge.warmupAutoDetect()).toBe(false);
    expect(bridge.getStatus().connected).toBe(false);

    await bridge.recordTurn(turn(ws, "Record the turn although the probe timed out"));

    expect(stub.storedSpans).toHaveLength(1);
    expect(bridge.getStatus()).toMatchObject({ connected: true, droppedRemoteRecords: 0 });
  });

  it("counts dropped chat-turn records in /trajectdb status and keeps trying on later turns", async () => {
    const home = makeTempDir("omega-tdb-drop-home-");
    const ws = makeTempDir("omega-tdb-drop-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const stub = await startFlakyTrajectServer({ spanFailures: Number.POSITIVE_INFINITY });
    let clock = 1_000_000;
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, url: stub.url, now: () => clock });
    expect(await bridge.warmupAutoDetect()).toBe(true);

    const first = await bridge.recordTurn(turn(ws, "First turn hits an overloaded server"));
    // One attempt plus the client's retries, then the record is counted as dropped.
    expect(stub.spanRequests()).toBe(3);
    expect(bridge.getStatus()).toMatchObject({ connected: false, droppedRemoteRecords: 1 });
    expect(bridge.getStatus().lastRemoteError).toContain(first.id);

    // Inside the cooldown the turn does not wait on the server, but the loss is still counted.
    await bridge.recordTurn(turn(ws, "Second turn lands during the cooldown"));
    expect(stub.spanRequests()).toBe(3);
    expect(bridge.getStatus().lastRemoteError).toContain(first.id);

    // After the cooldown the configured server is tried again, once, without retries.
    clock += TRAJECTDB_TURN_INGEST_COOLDOWN_MS;
    await bridge.recordTurn(turn(ws, "Third turn rechecks the configured server"));
    expect(stub.spanRequests()).toBe(4);
    expect(bridge.getStatus().droppedRemoteRecords).toBe(3);
    // Local store stays authoritative.
    expect(bridge.getStatus().totalTrajectories).toBe(3);

    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }));
    await registry.dispatch("/trajectdb status", undefined);
    expect(out.text()).toContain("dropped records  : 3 chat turn(s) not sent to the server");
    const p = out.text().length;
    await registry.dispatch("/trajectdb status --json", undefined);
    const json = JSON.parse(out.text().slice(p).trim()) as { trajectdb: { droppedRemoteRecords: number } };
    expect(json.trajectdb.droppedRemoteRecords).toBe(3);
  });

  it("keeps trajectory records on this machine under OMEGA_LOCAL_ONLY: no remote send, no probe", async () => {
    const home = makeTempDir("omega-tdb-local-only-home-");
    const ws = makeTempDir("omega-tdb-local-only-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_LOCAL_ONLY: "1", OMEGA_TRAJECTDB_URL: "https://trajectdb.example.test" };
    const contacted: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async (url) => { contacted.push(`health ${url}`); return true; },
      ingest: async (url) => { contacted.push(`ingest ${url}`); },
      searchHybrid: async () => []
    };
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, transport });
    expect(await bridge.warmupAutoDetect()).toBe(false);
    const record = await bridge.recordTurn(turn(ws, "Stay on this machine"));

    expect(contacted).toEqual([]);
    expect(bridge.listRecent(5).map((row) => row.id)).toContain(record.id);
  });

  it("does not spend the full retry budget again on every turn after a dropped send", async () => {
    const home = makeTempDir("omega-tdb-cool-home-");
    const ws = makeTempDir("omega-tdb-cool-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    let clock = 5_000_000;
    let healthy = false;
    let failIngest = true;
    const calls: (TrajectDbIngestOptions | undefined)[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => healthy,
      ingest: async (_url, _record, _apiKey, opts) => {
        calls.push(opts);
        if (failIngest) throw new Error("request timed out");
      },
      searchHybrid: async () => []
    };
    // An explicitly configured server that hangs: the start-up probe fails too.
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      url: "http://10.255.255.1:8090",
      transport,
      now: () => clock
    });
    expect(await bridge.warmupAutoDetect()).toBe(false);

    // First send keeps the full retry policy (transport defaults).
    await bridge.recordTurn(turn(ws, "First turn uses the full retry policy"));
    expect(calls).toEqual([undefined]);

    // Every later turn inside the cooldown skips the server entirely.
    for (let i = 0; i < 5; i += 1) {
      clock += 5_000;
      await bridge.recordTurn(turn(ws, `Turn ${i + 2} during the cooldown`));
    }
    expect(calls).toHaveLength(1);
    expect(bridge.getStatus()).toMatchObject({ connected: false, droppedRemoteRecords: 6 });

    // After the cooldown: one fast attempt with no retries; it fails, so the cooldown starts again.
    clock += TRAJECTDB_TURN_INGEST_COOLDOWN_MS;
    await bridge.recordTurn(turn(ws, "Recheck after the cooldown"));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ timeoutMs: TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS, maxRetries: 0 });
    await bridge.recordTurn(turn(ws, "Back in the cooldown"));
    expect(calls).toHaveLength(2);
    expect(bridge.getStatus().droppedRemoteRecords).toBe(8);

    // The server recovers: the next recheck succeeds and the full retry policy returns.
    failIngest = false;
    clock += TRAJECTDB_TURN_INGEST_COOLDOWN_MS;
    await bridge.recordTurn(turn(ws, "Recheck succeeds"));
    expect(calls[2]).toEqual({ timeoutMs: TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS, maxRetries: 0 });
    expect(bridge.getStatus()).toMatchObject({ connected: true, droppedRemoteRecords: 8 });
    await bridge.recordTurn(turn(ws, "Full policy again"));
    expect(calls).toHaveLength(4);
    expect(calls[3]).toBeUndefined();

    // A failed send followed by a successful /trajectdb connect probe ends the cooldown at once.
    failIngest = true;
    await bridge.recordTurn(turn(ws, "Drops again"));
    expect(calls).toHaveLength(5);
    healthy = true;
    expect((await bridge.probeAndConnect("http://10.255.255.1:8090")).connected).toBe(true);
    failIngest = false;
    await bridge.recordTurn(turn(ws, "Sent right after reconnect"));
    expect(calls).toHaveLength(6);
    expect(calls[5]).toBeUndefined();
    expect(bridge.getStatus().droppedRemoteRecords).toBe(9);
  });

  it("does not show a dropped-records line when nothing was dropped", async () => {
    const home = makeTempDir("omega-tdb-nodrop-home-");
    const ws = makeTempDir("omega-tdb-nodrop-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, autoDetect: false });
    await bridge.recordTurn(turn(ws, "Local only turn"));
    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }));
    await registry.dispatch("/trajectdb status", undefined);
    expect(out.text()).not.toContain("dropped records");
    expect(bridge.getStatus().droppedRemoteRecords).toBe(0);
  });
});
