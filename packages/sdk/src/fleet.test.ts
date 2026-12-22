import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  Client,
  FleetClient,
  FleetClientError,
  connect,
  createFleetClient,
  isFleetClientError
} from "./index.js";

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly json?: unknown;
}

const TEST_HEX_KEY = "aa".repeat(16);
const ROTATED_HEX_KEY = "bb".repeat(16);

function verifySignedWebhookV1(
  secret: string,
  timestamp: string,
  triggerId: string,
  eventId: string,
  rawBody: string
): string {
  const keyBuf =
    secret.length > 0 && secret.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(secret)
      ? Buffer.from(secret, "hex")
      : Buffer.from(secret, "utf8");
  const bodyHash = createHash("sha256").update(Buffer.from(rawBody, "utf8")).digest("hex");
  const hmac = createHmac("sha256", keyBuf);
  for (const field of ["signed-webhook-v1", timestamp, triggerId, eventId, bodyHash]) {
    const bytes = Buffer.from(field, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.byteLength, 0);
    hmac.update(len);
    hmac.update(bytes);
  }
  return hmac.digest("hex");
}

describe("FleetClient (real local HTTP/SSE server)", () => {
  let server: http.Server;
  let baseUrl = "";
  const requests: RecordedRequest[] = [];
  const pollCounts = new Map<string, number>();
  const retryCounts = new Map<string, number>();
  let streamDropOnce = true;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const fullUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = fullUrl.pathname;
      const query: Record<string, string> = {};
      fullUrl.searchParams.forEach((v, k) => {
        query[k] = v;
      });
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown;
        try {
          parsed = rawBody.length > 0 ? JSON.parse(rawBody) : undefined;
        } catch {
          parsed = undefined;
        }
        requests.push({
          method: req.method ?? "GET",
          path: pathname,
          query,
          headers: req.headers,
          rawBody,
          json: parsed
        });

        const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}): void => {
          res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
          res.end(JSON.stringify(body));
        };

        // Redirect test
        if (pathname === "/os/agents/redirect-me") {
          res.writeHead(302, { location: "https://example.invalid/redirected" });
          res.end();
          return;
        }

        // Secret leak error test
        if (pathname === "/os/agents/echo-secret") {
          const auth = String(req.headers.authorization ?? "");
          const leaked = auth.replace(/^Bearer\s+/i, "");
          sendJson(401, {
            error: {
              code: "unauthorized",
              message: `Bad credential ${leaked} and encoded ${encodeURIComponent(leaked)}`,
              details: { token: leaked }
            }
          });
          return;
        }

        // Transient retry tests
        if (pathname === "/os/agents/flaky-read" && req.method === "GET") {
          const n = (retryCounts.get("flaky-read") ?? 0) + 1;
          retryCounts.set("flaky-read", n);
          if (n <= 2) {
            sendJson(503, { error: { code: "unavailable", message: "try again" } });
            return;
          }
          sendJson(200, { agent: { id: "flaky-read", name: "flaky-read", status: "ready" } });
          return;
        }

        if (pathname === "/os/agents/flaky-run/runs" && req.method === "POST") {
          const key = String(req.headers["idempotency-key"] ?? "none");
          const bucket = `flaky-run:${key}`;
          const n = (retryCounts.get(bucket) ?? 0) + 1;
          retryCounts.set(bucket, n);
          if (n === 1) {
            sendJson(429, { error: { code: "rate_limited", message: "slow down" } }, { "retry-after": "0" });
            return;
          }
          sendJson(200, { run: { id: "run_retry_ok", status: "succeeded", output: "retried-ok" } });
          return;
        }

        // OS agents
        if (pathname === "/os/agents" && req.method === "GET") {
          sendJson(200, {
            agents: [
              { id: "ag_triage", name: "triage-bot", status: "ready", version: 3 },
              { id: "ag_ops", name: "ops-bot", status: "paused", version: 1 }
            ]
          });
          return;
        }
        if (pathname === "/os/agents" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(201, { agent: { id: "ag_md_1", name: body.name ?? "md-agent", markdown: body.markdown, status: "draft" } });
          return;
        }
        if (pathname === "/os/agents/triage-bot" && req.method === "GET") {
          sendJson(200, { agent: { id: "ag_triage", name: "triage-bot", status: "ready", version: 3 } });
          return;
        }
        if (pathname === "/os/agents/triage-bot/deploy" && req.method === "POST") {
          sendJson(200, { agent: { id: "ag_triage", name: "triage-bot", status: "running", version: 4 } });
          return;
        }
        if (pathname === "/os/agents/triage-bot/pause" && req.method === "POST") {
          sendJson(200, { status: "paused", agent: "triage-bot" });
          return;
        }
        if (pathname === "/os/agents/triage-bot/resume" && req.method === "POST") {
          sendJson(200, { status: "running", agent: "triage-bot" });
          return;
        }
        if (pathname === "/os/agents/triage-bot" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "triage-bot" });
          return;
        }

        // OS runs + polling + SSE streaming
        if (pathname === "/os/agents/triage-bot/runs" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          if (body.input === "wait-approval") {
            sendJson(202, { run: { id: "run_wait_ap", status: "running" } });
            return;
          }
          if (body.input === "stream-me") {
            sendJson(202, { run: { id: "run_stream_1", status: "running" } });
            return;
          }
          sendJson(202, { run: { id: "run_poll_1", status: "running", title: body.title } });
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs" && req.method === "GET") {
          sendJson(200, { runs: [{ id: "run_poll_1", agent: "triage-bot", status: "succeeded" }] });
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs/run_poll_1" && req.method === "GET") {
          const c = (pollCounts.get("run_poll_1") ?? 0) + 1;
          pollCounts.set("run_poll_1", c);
          if (c < 2) {
            sendJson(200, { run: { id: "run_poll_1", status: "running" } });
          } else {
            sendJson(200, { run: { id: "run_poll_1", status: "succeeded", output: "all clear", costUsd: 0.012 } });
          }
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs/run_wait_ap" && req.method === "GET") {
          sendJson(200, { run: { id: "run_wait_ap", status: "waiting_approval", phase: "waiting_approval" } });
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs/run_stream_1/events" && req.method === "GET") {
          const lastId = req.headers["last-event-id"];
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive"
          });
          if (lastId === "ev_1") {
            res.write(`id: ev_2\nevent: token\ndata: ${JSON.stringify({ type: "token", text: " world" })}\n\n`);
            res.write(`id: ev_3\nevent: done\ndata: ${JSON.stringify({ type: "done", status: "succeeded" })}\n\n`);
            res.end();
            return;
          }
          res.write(`: heartbeat\n\n`);
          res.write(`id: ev_1\nevent: token\ndata: ${JSON.stringify({ type: "token", text: "hello" })}\n\n`);
          if (query.drop === "1" && streamDropOnce) {
            streamDropOnce = false;
            res.destroy();
            return;
          }
          setTimeout(() => {
            if (!res.writableEnded) {
              res.write(`id: ev_2\nevent: token\ndata: ${JSON.stringify({ type: "token", text: " world" })}\n\n`);
              res.write(`id: ev_3\nevent: run.completed\ndata: ${JSON.stringify({ type: "run.completed", status: "succeeded" })}\n\n`);
              res.end();
            }
          }, 20);
          return;
        }

        // Workspace workforce agents
        if (pathname === "/workspace/workforce" && req.method === "GET") {
          sendJson(200, {
            agents: [{ id: "wf_1", name: "billing-reviewer", role: "Billing", purpose: "Audit invoices", status: "ready" }]
          });
          return;
        }
        if (pathname === "/workspace/workforce/agents" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(201, {
            agent: { id: "wf_new", name: body.name, role: body.role, purpose: body.purpose, responsibilities: body.responsibilities, modelId: body.modelId, status: "ready" }
          });
          return;
        }
        if (pathname === "/workspace/workforce/agents/wf_1" && req.method === "GET") {
          sendJson(200, { agent: { id: "wf_1", name: "billing-reviewer", status: "ready" } });
          return;
        }
        if (pathname === "/workspace/workforce/agents/wf_1/control" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(200, { agent: { id: "wf_1", name: "billing-reviewer", status: body.action === "pause" ? "paused" : "running" }, status: body.action === "pause" ? "paused" : "running" });
          return;
        }
        if (pathname === "/workspace/workforce/agents/wf_1" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "wf_1" });
          return;
        }

        // Workspace conversations, observations, fork, pause/resume
        if (pathname === "/workspace/conversations" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(201, { conversation: { id: "conv_1", agentId: body.agentId, title: body.title ?? "Untitled", status: "done", output: "ws-done" } });
          return;
        }
        if (pathname === "/workspace/conversations" && req.method === "GET") {
          sendJson(200, { conversations: [{ id: "conv_1", status: "done", title: "Weekly audit" }] });
          return;
        }
        if (pathname === "/workspace/conversations/conv_1" && req.method === "GET") {
          sendJson(200, {
            conversation: {
              id: "conv_1",
              status: "done",
              messages: [
                { id: "msg_1", role: "user", content: "step 1" },
                { id: "msg_2", role: "assistant", content: "step 2" },
                { id: "msg_3", role: "assistant", content: "step 3" }
              ]
            }
          });
          return;
        }
        if (pathname === "/workspace/conversations/conv_1/observations" && req.method === "GET") {
          sendJson(200, {
            observations: [
              { id: "obs_1", seq: 1, type: "tool.call", message: "stripe.refunds.list", timestamp: "2026-12-03T00:00:00Z" }
            ]
          });
          return;
        }
        if (pathname === "/workspace/conversations/conv_1/fork" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(201, { conversation: { id: "conv_fork_2", status: "active", forkedFromMessageId: body.upToMessageId } });
          return;
        }
        if (pathname === "/workspace/conversations/conv_1/pause" && req.method === "POST") {
          sendJson(200, { status: "paused" });
          return;
        }
        if (pathname === "/workspace/conversations/conv_1/resume" && req.method === "POST") {
          sendJson(200, { status: "active" });
          return;
        }

        // OS processes
        if (pathname === "/os/processes/proc_1/events" && req.method === "GET") {
          sendJson(200, { events: [{ id: "pe_1", seq: 1, type: "process.started", message: "booted" }] });
          return;
        }
        if (pathname === "/os/processes/proc_1/pause" && req.method === "POST") {
          sendJson(200, { status: "paused" });
          return;
        }
        if (pathname === "/os/processes/proc_1/resume" && req.method === "POST") {
          sendJson(200, { status: "running" });
          return;
        }

        // Approvals
        if (pathname === "/workspace/approvals" && req.method === "GET") {
          sendJson(200, {
            approvals: [{ id: "ap_1", conversationId: "conv_1", status: "pending", tool: "stripe.refund", arguments: { amount: 120 } }]
          });
          return;
        }
        if (pathname === "/workspace/approvals/ap_1" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(200, { approvalId: "ap_1", decision: body.decision, status: body.decision === "approve" ? "approved" : "denied", duplicate: false, at: "2026-12-03T00:01:00Z" });
          return;
        }

        // Triggers (signed-webhook-v1)
        if (pathname === "/workspace/triggers" && req.method === "GET") {
          sendJson(200, { triggers: [{ id: "trg_1", agentId: "wf_1", enabled: true }] });
          return;
        }
        if (pathname === "/workspace/triggers" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(201, { trigger: { id: "trg_1", agentId: body.agentId, secret: TEST_HEX_KEY, enabled: true } });
          return;
        }
        if (pathname === "/workspace/triggers/trg_1" && req.method === "GET") {
          sendJson(200, { trigger: { id: "trg_1", agentId: "wf_1", enabled: true } });
          return;
        }
        if (pathname === "/workspace/triggers/trg_1/events" && req.method === "POST") {
          const evId = String(req.headers["x-omega-event-id"] ?? "");
          const ts = String(req.headers["x-omega-timestamp"] ?? "");
          const sig = String(req.headers["x-omega-trigger-signature"] ?? "");
          const signingKey = query.secretMode === "utf8" ? "plain-webhook-key" : TEST_HEX_KEY;
          const expected = verifySignedWebhookV1(signingKey, ts, "trg_1", evId, rawBody);
          if (sig !== expected) {
            sendJson(401, { error: { code: "invalid_signature", message: `Bad sig for secret ${signingKey}` } });
            return;
          }
          sendJson(201, { receipt: { id: "rcpt_1", triggerId: "trg_1", eventId: evId, runId: "conv_trg_1", status: "accepted" } });
          return;
        }
        if (pathname === "/workspace/triggers/trg_1/receipts" && req.method === "GET") {
          sendJson(200, { receipts: [{ id: "rcpt_1", triggerId: "trg_1", eventId: "ev_1", status: "accepted" }] });
          return;
        }
        if (pathname === "/workspace/triggers/trg_1/rotate" && req.method === "POST") {
          sendJson(200, { trigger: { id: "trg_1", secret: ROTATED_HEX_KEY, rotatedAt: "2026-12-03T00:02:00Z" } });
          return;
        }
        if (pathname === "/workspace/triggers/trg_1/previous-secret" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "trg_1" });
          return;
        }
        if (pathname === "/workspace/triggers/trg_1" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "trg_1" });
          return;
        }

        // Schedules
        if (pathname === "/workspace/schedules" && req.method === "GET") {
          sendJson(200, { schedules: [{ id: "sch_1", title: "Daily brief", prompt: "Summarize", cadence: { kind: "cron", expr: "0 9 * * *" }, enabled: true }] });
          return;
        }
        if (pathname === "/workspace/schedules" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(201, { schedule: { id: "sch_2", title: body.title ?? "New", prompt: body.prompt, cadence: body.cadence, enabled: true }, duplicate: false });
          return;
        }
        if (pathname === "/workspace/schedules/sch_1" && req.method === "GET") {
          sendJson(200, {
            schedule: { id: "sch_1", title: "Daily brief", enabled: true },
            runs: [{ id: "srun_1", scheduleId: "sch_1", status: "fired", conversationId: "conv_sch_1" }]
          });
          return;
        }
        if (pathname === "/workspace/schedules/sch_1" && req.method === "PATCH") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(200, { schedule: { id: "sch_1", title: body.title ?? "Daily brief", enabled: body.enabled ?? true } });
          return;
        }
        if (pathname === "/workspace/schedules/sch_1/run" && req.method === "POST") {
          sendJson(200, {
            schedule: { id: "sch_1", enabled: true },
            run: { id: "srun_now", scheduleId: "sch_1", status: "fired", conversationId: "conv_now" },
            duplicate: false
          });
          return;
        }
        if (pathname === "/workspace/schedules/sch_1" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "sch_1" });
          return;
        }

        // Cost caps / budgets (live hosted patch/v1 contract)
        if (pathname === "/workspace/cost-caps" && req.method === "GET") {
          sendJson(200, {
            revision: "rev_42",
            caps: [
              { capId: "cap_daily", label: "Daily workspace cap", scope: "daily", limit: 25_000_000, spent: 4_200_000 },
              { capId: "cap_run", label: "Per-run cap", scope: "per_run", limit: 5_000_000, spent: 0 }
            ]
          });
          return;
        }
        if (pathname === "/workspace/cost-caps" && req.method === "PATCH") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          if (body.schema !== "omega-ee/cost-caps-patch/v1") {
            sendJson(400, { error: { code: "invalid_schema", message: "Expected omega-ee/cost-caps-patch/v1" } });
            return;
          }
          const changes = (body.changes as Array<{ capId: string; limit: number | null }>) ?? [];
          sendJson(200, {
            revision: "rev_43",
            caps: changes.map((c) => ({ capId: c.capId, limit: c.limit }))
          });
          return;
        }

        // Studio mode routes
        if (pathname === "/studio/v1/assistants" && req.method === "GET") {
          sendJson(200, { presets: [{ id: "asst_1", name: "studio-agent", entryId: "main" }] });
          return;
        }
        if (pathname === "/studio/v1/runs/srun_1/checkpoints" && req.method === "GET") {
          sendJson(200, {
            checkpoints: [
              { checkpointId: "cp_1", superstep: 1 },
              { checkpointId: "cp_2", superstep: 2 }
            ]
          });
          return;
        }
        if (pathname === "/studio/v1/runs/srun_1/fork" && req.method === "POST") {
          const body = (parsed ?? {}) as Record<string, unknown>;
          sendJson(201, { run: { id: "srun_forked", status: "succeeded", checkpointId: body.checkpointId } });
          return;
        }

        sendJson(404, { error: { code: "not_found", message: `No route for ${req.method} ${pathname}` } });
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("supports agent lifecycle across OS and Workspace surfaces", async () => {
    const fleet = createFleetClient({ url: baseUrl, apiKey: "test-key-123", retryBaseDelayMs: 5 });

    const osAgents = await fleet.list();
    expect(osAgents.map((a) => a.name)).toEqual(["triage-bot", "ops-bot"]);

    const wsAgents = await fleet.list({ surface: "workspace" });
    expect(wsAgents[0]?.id).toBe("wf_1");

    const one = await fleet.get("triage-bot");
    expect(one.version).toBe(3);

    const mdCreated = await fleet.create({ markdown: "---\nname: md-agent\n---\nHello", name: "md-agent" });
    expect(mdCreated.id).toBe("ag_md_1");

    const wfCreated = await fleet.create({
      name: "invoice-bot",
      role: "Finance",
      purpose: "Check invoices",
      responsibilities: ["Verify totals", "Flag duplicates"],
      modelId: "gpt-4o-mini"
    });
    expect(wfCreated.id).toBe("wf_new");
    expect(wfCreated.responsibilities).toEqual(["Verify totals", "Flag duplicates"]);

    const deployedOs = await fleet.deploy("triage-bot");
    expect(deployedOs.status).toBe("running");

    const deployedWs = await fleet.deploy("wf_1", { surface: "workspace" });
    expect(deployedWs.status).toBe("running");

    const delOs = await fleet.delete("triage-bot");
    expect(delOs.deleted).toBe(true);
    const delWs = await fleet.delete("wf_1", { surface: "workspace" });
    expect(delWs.deleted).toBe(true);
  });

  it("invokes sync (polling until terminal or waiting_approval), async, and workspace surface", async () => {
    const fleet = new FleetClient({ url: baseUrl, token: "test-key-123", retryBaseDelayMs: 5 });

    const synced = await fleet.invoke("triage-bot", "check tickets", { pollIntervalMs: 10, idempotencyKey: true });
    expect(synced.id).toBe("run_poll_1");
    expect(synced.status).toBe("succeeded");
    expect(synced.output).toBe("all clear");

    const waiting = await fleet.invoke("triage-bot", "wait-approval", { pollIntervalMs: 10 });
    expect(waiting.status).toBe("waiting_approval");

    const asyncRun = await fleet.invoke("triage-bot", "fire and forget", { async: true, title: "BG task" });
    expect(asyncRun.status).toBe("running");

    const wsRun = await fleet.invoke("wf_1", "audit Q4", { surface: "workspace", title: "Q4 Audit" });
    expect(wsRun.id).toBe("conv_1");
    expect(wsRun.status).toBe("done");
  });

  it("streams SSE events with Last-Event-ID resume and AbortSignal cancellation", async () => {
    const fleet = createFleetClient({ url: baseUrl, apiKey: "test-key-123" });

    const events = [];
    const stream = fleet.stream("triage-bot", "stream-me");
    for await (const ev of stream) {
      events.push(ev);
    }
    expect(stream.runId()).toBe("run_stream_1");
    expect(stream.lastEventId()).toBe("ev_3");
    expect(events.map((e) => e.text).filter(Boolean).join("")).toBe("hello world");
    expect(events.at(-1)?.terminal).toBe(true);

    // Resume from ev_1 directly
    const resumed = [];
    for await (const ev of fleet.stream("triage-bot", "", { runId: "run_stream_1", lastEventId: "ev_1" })) {
      resumed.push(ev);
    }
    expect(resumed.map((e) => e.id)).toEqual(["ev_2", "ev_3"]);

    // Abort mid-stream
    const ac = new AbortController();
    const partial = [];
    for await (const ev of fleet.stream("triage-bot", "stream-me", { signal: ac.signal })) {
      partial.push(ev);
      ac.abort();
    }
    expect(partial).toHaveLength(1);
    expect(partial[0]?.id).toBe("ev_1");
  });

  it("supports runs, getRun, logs, rewind/fork (workspace step resolution & studio), approvals, and pause/resume", async () => {
    const fleet = createFleetClient({ url: baseUrl, apiKey: "test-key-123" });

    const agentRuns = await fleet.runs("triage-bot");
    expect(agentRuns[0]?.id).toBe("run_poll_1");
    const wsRuns = await fleet.runs();
    expect(wsRuns[0]?.id).toBe("conv_1");

    const runDetail = await fleet.getRun("conv_1");
    expect(runDetail.messages).toHaveLength(3);

    const wsLogs = await fleet.logs("conv_1");
    expect(wsLogs[0]?.type).toBe("tool.call");
    const procLogs = await fleet.logs("proc_1", { surface: "os" });
    expect(procLogs[0]?.type).toBe("process.started");

    // Rewind by 1-based step number resolves msg_2 from GET /workspace/conversations/conv_1
    const rewound = await fleet.rewind("conv_1", { step: 2, idempotencyKey: "rw-key-1" });
    expect(rewound.runId).toBe("conv_fork_2");
    expect(rewound.upToMessageId).toBe("msg_2");

    // Fork in Studio mode resolves checkpointId cp_2
    const studioFleet = createFleetClient({ url: baseUrl, apiKey: "test-key-123", mode: "studio" });
    const studioAgents = await studioFleet.list();
    expect(studioAgents[0]?.name).toBe("studio-agent");
    const studioFork = await studioFleet.fork("srun_1", { step: 2 });
    expect(studioFork.runId).toBe("srun_forked");
    expect(studioFork.checkpointId).toBe("cp_2");

    // Approvals
    const pending = await fleet.approvals({ conversationId: "conv_1" });
    expect(pending[0]?.id).toBe("ap_1");
    const approved = await fleet.approve("ap_1", { reason: "looks good", arguments: { amount: 100 }, idempotencyKey: "ap-key-1" });
    expect(approved.decision).toBe("approve");
    const rejected = await fleet.reject("ap_1", { reason: "too high" });
    expect(rejected.decision).toBe("deny");

    // Pause / Resume across agent (OS + workspace), run, and process
    expect((await fleet.pause("triage-bot")).status).toBe("paused");
    expect((await fleet.resume("triage-bot")).status).toBe("running");
    expect((await fleet.pause("wf_1", { surface: "workspace", reason: "maintenance" })).status).toBe("paused");
    expect((await fleet.resume("wf_1", { surface: "workspace" })).status).toBe("running");
    expect((await fleet.pause("conv_1", { targetKind: "run" })).status).toBe("paused");
    expect((await fleet.resume("conv_1", { targetKind: "run" })).status).toBe("active");
    expect((await fleet.pause("proc_1", { targetKind: "process" })).status).toBe("paused");
    expect((await fleet.resume("proc_1", { targetKind: "process" })).status).toBe("running");
  });

  it("supports triggers with signed-webhook-v1 HMAC-SHA256, schedules, and budgets (cost-caps-patch/v1)", async () => {
    const fleet = createFleetClient({ url: baseUrl, apiKey: "test-key-123" });

    // Triggers
    const createdTrg = await fleet.triggers.create("wf_1");
    expect(createdTrg.id).toBe("trg_1");
    const listedTrgs = await fleet.triggers.list("wf_1");
    expect(listedTrgs).toHaveLength(1);
    const fetchedTrg = await fleet.triggers.get("trg_1");
    expect(fetchedTrg.id).toBe("trg_1");

    const receipt = await fleet.triggers.fire(
      "trg_1",
      { ticketId: "T-42", priority: "high" },
      { secret: TEST_HEX_KEY, eventId: "evt_001", timestamp: 1733184000 }
    );
    expect(receipt.id).toBe("rcpt_1");
    expect(receipt.runId).toBe("conv_trg_1");
    const fireReq = requests.find((r) => r.path === "/workspace/triggers/trg_1/events");
    expect(fireReq?.headers.authorization).toBeUndefined();
    expect(fireReq?.headers["x-omega-event-id"]).toBe("evt_001");
    expect(fireReq?.headers["x-omega-timestamp"]).toBe("1733184000");

    expect((await fleet.triggers.receipts("trg_1"))[0]?.id).toBe("rcpt_1");
    const rotated = await fleet.triggers.rotate("trg_1", { previousSecretGraceSeconds: 300 });
    expect(rotated.secret).toBe(ROTATED_HEX_KEY);
    expect((await fleet.triggers.deletePreviousSecret("trg_1")).deleted).toBe(true);
    expect((await fleet.triggers.delete("trg_1")).deleted).toBe(true);

    // Schedules
    expect((await fleet.schedules.list())[0]?.id).toBe("sch_1");
    const createdSch = await fleet.schedules.create({ prompt: "Check SLOs", cadence: "0 * * * *", title: "Hourly" });
    expect(createdSch.id).toBe("sch_2");
    const gotSch = await fleet.schedules.get("sch_1");
    expect(gotSch.runs?.[0]?.id).toBe("srun_1");
    const updatedSch = await fleet.schedules.update("sch_1", { enabled: false });
    expect(updatedSch.enabled).toBe(false);
    const ranNow = await fleet.schedules.runNow("sch_1", { idempotencyKey: "run-now-1" });
    expect(ranNow.conversationId).toBe("conv_now");
    expect((await fleet.schedules.delete("sch_1")).deleted).toBe(true);

    // Budgets: direct cost-caps-patch/v1 AND friendly USD auto-translation
    const budget = await fleet.budgets.get();
    expect(budget.revision).toBe("rev_42");
    expect(budget.caps?.[0]?.limitUsd).toBe(25);

    const updatedStructured = await fleet.budgets.set({
      changes: [{ capId: "cap_daily", limit: 50_000_000 }]
    });
    expect(updatedStructured.revision).toBe("rev_43");
    expect(updatedStructured.caps?.[0]?.limitUsd).toBe(50);

    const updatedFriendly = await fleet.budgets.set({ dailyLimitUsd: 75 });
    expect(updatedFriendly.revision).toBe("rev_43");
    expect(updatedFriendly.caps?.[0]?.limitUsd).toBe(75);
  });

  it("retries idempotent GET and keyed POST, does NOT retry unkeyed POST, refuses redirects, and redacts secrets", async () => {
    const secretToken = "sk-fleet-super-secret-value/99";
    const fleet = createFleetClient({ url: baseUrl, apiKey: secretToken, maxRetries: 2, retryBaseDelayMs: 5 });

    // GET retries twice and succeeds on 3rd attempt
    const flaky = await fleet.get("flaky-read");
    expect(flaky.id).toBe("flaky-read");

    // Keyed POST retries on 429 and succeeds
    const keyed = await fleet.invoke("flaky-run", "hi", { async: true, idempotencyKey: "idem-retry-1" });
    expect(keyed.id).toBe("run_retry_ok");

    // Unkeyed POST does NOT retry on 429
    await expect(fleet.invoke("flaky-run", "hi", { async: true })).rejects.toMatchObject({
      status: 429,
      code: "rate_limited"
    });

    // Redirect refused
    await expect(fleet.get("redirect-me")).rejects.toMatchObject({
      status: 302,
      code: "redirect_refused"
    });

    // Secret redaction in error message and details
    let caught: unknown;
    try {
      await fleet.get("echo-secret");
    } catch (err) {
      caught = err;
    }
    expect(isFleetClientError(caught, "unauthorized")).toBe(true);
    const fleetErr = caught as FleetClientError;
    expect(fleetErr.message).not.toContain(secretToken);
    expect(fleetErr.message).not.toContain(encodeURIComponent(secretToken));
    expect(fleetErr.message).toContain("[redacted]");
    expect(JSON.stringify(fleetErr.details)).not.toContain(secretToken);

    // Webhook secret redaction when signature is rejected
    const badSecret = "wrong-webhook-secret-xyz";
    let hookErr: unknown;
    try {
      await fleet.triggers.fire("trg_1", { hello: 1 }, { secret: badSecret });
    } catch (err) {
      hookErr = err;
    }
    expect(isFleetClientError(hookErr)).toBe(true);
    expect((hookErr as Error).message).not.toContain(badSecret);
  });

  it("wires .fleet onto connect() and Client", async () => {
    const remote = connect(baseUrl, { token: "test-key-123" });
    expect(remote.fleet).toBeInstanceOf(FleetClient);
    const listFromConnect = await remote.fleet.list();
    expect(listFromConnect).toHaveLength(2);

    const client = new Client({ apiUrl: baseUrl, apiKey: "test-key-123" });
    expect(client.fleet).toBeInstanceOf(FleetClient);
    const listFromClient = await client.fleet.list();
    expect(listFromClient).toHaveLength(2);
  });
});

describe("FleetClient 403 route_not_in_manifest fallback", () => {
  async function startManifestServer(
    osResponse: { readonly status: number; readonly contentType?: string; readonly body: string }
  ): Promise<{ readonly url: string; readonly requests: string[]; readonly close: () => Promise<void> }> {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      const pathOnly = (req.url ?? "/").split("?")[0] ?? "/";
      requests.push(`${req.method} ${pathOnly}`);
      if (pathOnly.startsWith("/os/")) {
        res.writeHead(osResponse.status, { "content-type": osResponse.contentType ?? "application/json" });
        res.end(osResponse.body);
        return;
      }
      if (pathOnly === "/workspace/workforce") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ agents: [{ id: "ag_ws_1", name: "sdk-fallback-agent", status: "active" }] }));
        return;
      }
      if (pathOnly === "/workspace/conversations/run_1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('id: ev_fb\nevent: done\ndata: {"status":"succeeded"}\n\n');
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    return {
      url: `http://127.0.0.1:${addr.port}`,
      requests,
      close: () => new Promise<void>((resolve) => server.close(() => resolve()))
    };
  }

  it("falls back on 403 route_not_in_manifest (JSON + SSE stream) and preserves 404/405/501 fallback", async () => {
    for (const osResponse of [
      { status: 403, body: JSON.stringify({ error: { code: "route_not_in_manifest", message: "denied" } }) },
      { status: 403, body: JSON.stringify({ code: "route_not_in_manifest", message: "denied" }) },
      { status: 403, body: JSON.stringify({ error: "route_not_allowed", reason: "route_not_in_manifest" }) },
      { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "missing" } }) },
      { status: 405, body: JSON.stringify({ error: { code: "method_not_allowed", message: "no" } }) },
      { status: 501, body: JSON.stringify({ error: { code: "not_implemented", message: "no" } }) }
    ]) {
      const srv = await startManifestServer(osResponse);
      try {
        const fleet = new FleetClient({ url: srv.url, apiKey: "test-key" });
        const agents = await fleet.list();
        expect(agents[0]?.name).toBe("sdk-fallback-agent");
        expect(srv.requests).toEqual(["GET /os/agents", "GET /workspace/workforce"]);
      } finally {
        await srv.close();
      }
    }

    const streamSrv = await startManifestServer({
      status: 403,
      body: JSON.stringify({ error: { code: "route_not_in_manifest", message: "denied" } })
    });
    try {
      const fleet = new FleetClient({ url: streamSrv.url, apiKey: "test-key" });
      const events = [];
      for await (const ev of fleet.stream("agent-1", "", { runId: "run_1" })) events.push(ev);
      expect(events).toHaveLength(1);
      expect(events[0]?.id).toBe("ev_fb");
      expect(streamSrv.requests).toEqual([
        "GET /os/agents/agent-1/runs/run_1/events",
        "GET /workspace/conversations/run_1/events"
      ]);
    } finally {
      await streamSrv.close();
    }
  });

  it("fails closed without fallback on genuine RBAC/auth 403 or non-JSON 403", async () => {
    for (const osResponse of [
      { status: 403, body: JSON.stringify({ error: { code: "forbidden", message: "Access denied" } }) },
      { status: 403, body: JSON.stringify({ error: { code: "org_not_permitted", message: "Org denied" } }) },
      { status: 403, body: JSON.stringify({ error: { code: "insufficient_scope", message: "Missing scope" } }) },
      { status: 403, body: JSON.stringify({ error: { code: "unauthorized", message: "Unauthorized" } }) },
      { status: 403, body: JSON.stringify({ error: { code: "forbidden", message: "route_not_in_manifest" } }) },
      { status: 403, contentType: "text/plain", body: "route_not_in_manifest" }
    ]) {
      const srv = await startManifestServer(osResponse);
      try {
        const fleet = new FleetClient({ url: srv.url, apiKey: "test-key" });
        await expect(fleet.list()).rejects.toMatchObject({ status: 403 });
        expect(srv.requests).toEqual(["GET /os/agents"]);
      } finally {
        await srv.close();
      }
    }

    const streamSrv = await startManifestServer({
      status: 403,
      body: JSON.stringify({ error: { code: "insufficient_scope", message: "Missing scope" } })
    });
    try {
      const fleet = new FleetClient({ url: streamSrv.url, apiKey: "test-key" });
      await expect(async () => {
        for await (const _ev of fleet.stream("agent-1", "", { runId: "run_1" })) {
          // should reject before yielding
        }
      }).rejects.toMatchObject({ status: 403, code: "insufficient_scope" });
      expect(streamSrv.requests).toEqual(["GET /os/agents/agent-1/runs/run_1/events"]);
    } finally {
      await streamSrv.close();
    }
  });
});
