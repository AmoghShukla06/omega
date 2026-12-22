import { execFile } from "node:child_process";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrajectDB, createTrajectDBTraceSink } from "./trajectdb.js";
import { TrajectClient } from "./trajectdb-client.js";

const execFileAsync = promisify(execFile);

describe("TrajectDB high-concurrency retention & remote egress", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  async function startMockTrajectServer(delayMs = 0): Promise<{
    url: string;
    trajectories: Map<string, Set<string>>;
    scores: Array<Record<string, unknown>>;
  }> {
    const trajectories = new Map<string, Set<string>>();
    const scores: Array<Record<string, unknown>> = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const respond = () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, unknown> = {};
          try {
            body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {
            body = {};
          }
          if (req.url?.includes("/spans")) {
            const list = Array.isArray(body.spans) ? body.spans : [body];
            for (const span of list) {
              if (!span || typeof span !== "object") continue;
              const s = span as Record<string, unknown>;
              const attrs = (s.attributes ?? {}) as Record<string, unknown>;
              const tid = String(attrs["omega.trajectory_id"] ?? s.trace_id ?? "");
              const kind = String(s.kind ?? attrs["omega.span_kind"] ?? s.name ?? "span");
              if (tid) {
                let set = trajectories.get(tid);
                if (!set) {
                  set = new Set<string>();
                  trajectories.set(tid, set);
                }
                set.add(kind);
              }
            }
          } else if (req.url?.includes("/scores")) {
            scores.push(body);
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        };
        if (delayMs > 0) setTimeout(respond, delayMs);
        else respond();
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    servers.push(srv);
    const port = (srv.address() as AddressInfo).port;
    return { url: `http://127.0.0.1:${port}`, trajectories, scores };
  }

  it("retains and exports >512 (2,048) concurrent live trajectories without evicting running runs", async () => {
    const server = await startMockTrajectServer();
    const client = new TrajectClient({ baseUrl: server.url, timeoutMs: 10_000, maxRetries: 1 });
    const db = createTrajectDB({ remoteClient: client, maxTrajectories: 512 });
    const sink = createTrajectDBTraceSink(db, { surface: "cli" });
    const N = 2_048;

    try {
      const startTime = Date.now();
      for (let i = 0; i < N; i += 1) {
        const runId = `run-${i}`;
        const traceId = `trace-${i}`;
        await sink.record({
          id: `ev-start-${i}`,
          traceId,
          runId,
          timestamp: new Date(startTime + i).toISOString(),
          kind: "run.started",
          data: { agentId: "scale-agent", input: `task-${i}` },
        });
      }
      // Every running trajectory must stay alive past maxTrajectories=512.
      expect(db.size).toBe(N);

      for (let i = 0; i < N; i += 1) {
        const runId = `run-${i}`;
        const traceId = `trace-${i}`;
        await sink.record({
          id: `ev-step-${i}`,
          traceId,
          runId,
          timestamp: new Date(startTime + N + i).toISOString(),
          kind: "tool.finished",
          data: { name: "echo", input: { i }, output: "ok" },
        });
        await sink.record({
          id: `ev-end-${i}`,
          traceId,
          runId,
          timestamp: new Date(startTime + 2 * N + i).toISOString(),
          kind: "run.finished",
          data: { status: "succeeded", output: `done-${i}` },
        });
      }

      await db.flushRemote(true);
      expect(server.trajectories.size).toBe(N);
      for (const [, kinds] of server.trajectories) {
        expect(kinds.size).toBeGreaterThanOrEqual(2);
      }
    } finally {
      client.close();
    }
  });

  it("warns once if the trace sink catches a drop instead of failing silently", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const db = createTrajectDB({ maxTrajectories: 4 });
      const badDb = Object.create(db) as typeof db;
      badDb.beginTrajectory = () => {
        throw new Error("simulated sink failure");
      };
      const sink = createTrajectDBTraceSink(badDb, { surface: "cli" });
      await sink.record({
        id: "ev-1",
        traceId: "t-1",
        runId: "r-1",
        timestamp: new Date().toISOString(),
        kind: "run.started",
        data: { agentId: "a", input: "x" },
      });
      await sink.record({
        id: "ev-2",
        traceId: "t-2",
        runId: "r-2",
        timestamp: new Date().toISOString(),
        kind: "run.started",
        data: { agentId: "a", input: "y" },
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain("Dropped trace event");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps awaited TrajectClient requests ref-ed in a one-shot Node process (no exit 13 before reply)", async () => {
    const server = await startMockTrajectServer(150);
    const distClient = path.resolve("dist/trajectdb-client.js");
    const script = `
      import { TrajectClient } from ${JSON.stringify(`file://${distClient}`)};
      const client = new TrajectClient({ baseUrl: ${JSON.stringify(server.url)}, timeoutMs: 5000, maxRetries: 0 });
      await client.putScores({ trace_id: "trace-oneshot", scores: [{ name: "quality", value: 1 }] });
      console.log("PUT_SCORES_DONE");
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        timeout: 10_000,
      },
    );
    expect(stdout).toContain("PUT_SCORES_DONE");
    expect(server.scores.length).toBe(1);
  });

  it("lets a finished Node process exit while a background export batch waits on a silent TrajectDB", async () => {
    // Accepts the connection and never answers: the batch stays in flight when the run ends.
    const sockets = new Set<Socket>();
    let connections = 0;
    const silent = http.createServer(() => {});
    silent.on("connection", (socket) => {
      connections += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    const distTrajectDB = path.resolve("dist/trajectdb.js");
    const distClient = path.resolve("dist/trajectdb-client.js");
    const script = `
      import { createTrajectDB, createTrajectDBTraceSink } from ${JSON.stringify(`file://${distTrajectDB}`)};
      import { TrajectClient } from ${JSON.stringify(`file://${distClient}`)};
      const client = new TrajectClient({ baseUrl: ${JSON.stringify(silentUrl)}, timeoutMs: 15000, maxRetries: 2 });
      const sink = createTrajectDBTraceSink(createTrajectDB({ remoteClient: client }), { surface: "cli" });
      const at = Date.now();
      await sink.record({ id: "ev-start", traceId: "trace-bg", runId: "run-bg", timestamp: new Date(at).toISOString(), kind: "run.started", data: { agentId: "a", input: "x" } });
      await sink.record({ id: "ev-step", traceId: "trace-bg", runId: "run-bg", timestamp: new Date(at + 1).toISOString(), kind: "tool.finished", data: { name: "echo", input: {}, output: "ok" } });
      await sink.record({ id: "ev-end", traceId: "trace-bg", runId: "run-bg", timestamp: new Date(at + 2).toISOString(), kind: "run.finished", data: { status: "succeeded", output: "done" } });
      // Longer than the 50 ms flush timer, so a batch is in flight when the run ends.
      await new Promise((resolve) => setTimeout(resolve, 300));
      console.log("RUN_DONE");
    `;
    try {
      const started = Date.now();
      const { stdout } = await execFileAsync(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          timeout: 10_000,
        },
      );
      expect(stdout).toContain("RUN_DONE");
      expect(connections).toBeGreaterThan(0);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });
});
