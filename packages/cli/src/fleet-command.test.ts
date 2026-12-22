import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fleetCommand, type FleetCommandIo } from "./fleet-command.js";

const CLI_TEST_HEX_KEY = "aa".repeat(16);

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

function captureIo(env: Record<string, string | undefined> = {}): {
  readonly io: FleetCommandIo;
  readonly stdout: () => string;
  readonly stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (chunk: string | Uint8Array) => ((out += chunk.toString()), true) },
      stderr: { write: (chunk: string | Uint8Array) => ((err += chunk.toString()), true) },
      env
    },
    stdout: () => out,
    stderr: () => err
  };
}

describe("omega fleet CLI (real local HTTP/SSE server)", () => {
  let server: http.Server;
  let baseUrl = "";
  let scratchDir = "";
  let pollCount = 0;
  const hits: string[] = [];

  beforeAll(async () => {
    scratchDir = mkdtempSync(path.join(tmpdir(), "omega-fleet-cli-"));
    server = http.createServer((req, res) => {
      const fullUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = fullUrl.pathname;
      hits.push(`${req.method ?? "GET"} ${pathname}`);
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let parsed: Record<string, unknown> = {};
        try {
          if (rawBody.length > 0) parsed = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        const sendJson = (status: number, body: unknown): void => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };

        if (pathname === "/os/agents/secret-leak" && req.method === "GET") {
          const tok = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
          sendJson(401, { error: { message: `Rejected credential ${tok}` } });
          return;
        }
        if (pathname === "/os/agents" && req.method === "GET") {
          sendJson(200, { agents: [{ id: "ag_1", name: "triage-bot", status: "ready", role: "Support" }] });
          return;
        }
        if (pathname === "/os/agents" && req.method === "POST") {
          sendJson(201, { agent: { id: "ag_md", name: parsed.name ?? "md-bot", status: "draft" } });
          return;
        }
        if (pathname === "/os/agents/triage-bot" && req.method === "GET") {
          sendJson(200, { agent: { id: "ag_1", name: "triage-bot", status: "ready", role: "Support" } });
          return;
        }
        if (pathname === "/os/agents/triage-bot/deploy" && req.method === "POST") {
          sendJson(200, { agent: { id: "ag_1", name: "triage-bot", status: "running" } });
          return;
        }
        if (pathname === "/os/agents/triage-bot/pause" && req.method === "POST") {
          sendJson(200, { status: "paused" });
          return;
        }
        if (pathname === "/os/agents/triage-bot/resume" && req.method === "POST") {
          sendJson(200, { status: "running" });
          return;
        }
        if (pathname === "/os/agents/triage-bot" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "triage-bot" });
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs" && req.method === "POST") {
          if (parsed.input === "stream-now") {
            sendJson(202, { run: { id: "run_sse", status: "running" } });
            return;
          }
          sendJson(202, { run: { id: "run_sync", status: "running" } });
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs" && req.method === "GET") {
          sendJson(200, { runs: [{ id: "run_sync", agent: "triage-bot", status: "succeeded", title: "Triage" }] });
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs/run_sync" && req.method === "GET") {
          pollCount += 1;
          sendJson(200, {
            run: pollCount >= 2 ? { id: "run_sync", status: "succeeded", output: "Done via sync poll" } : { id: "run_sync", status: "running" }
          });
          return;
        }
        if (pathname === "/os/agents/triage-bot/runs/run_sse/events" && req.method === "GET") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write(`id: 1\nevent: token\ndata: ${JSON.stringify({ type: "token", text: "chunk-A " })}\n\n`);
          res.write(`id: 2\nevent: token\ndata: ${JSON.stringify({ type: "token", text: "chunk-B" })}\n\n`);
          res.write(`id: 3\nevent: done\ndata: ${JSON.stringify({ type: "done", status: "succeeded" })}\n\n`);
          res.end();
          return;
        }
        if (pathname === "/workspace/workforce/agents" && req.method === "POST") {
          sendJson(201, { agent: { id: "wf_created", name: parsed.name, role: parsed.role, status: "ready" } });
          return;
        }
        if (pathname === "/workspace/conversations" && req.method === "POST") {
          sendJson(201, { conversation: { id: "conv_ws", status: "done", output: "Workspace ok" } });
          return;
        }
        if (pathname === "/workspace/conversations/conv_ws" && req.method === "GET") {
          sendJson(200, {
            conversation: {
              id: "conv_ws",
              status: "done",
              messages: [
                { id: "m1", role: "user", content: "one" },
                { id: "m2", role: "assistant", content: "two" }
              ]
            }
          });
          return;
        }
        if (pathname === "/workspace/conversations/conv_ws/observations" && req.method === "GET") {
          sendJson(200, { observations: [{ id: "obs_1", type: "step", message: "Checked invoice", timestamp: "2026-12-03T00:00:00Z" }] });
          return;
        }
        if (pathname === "/workspace/conversations/conv_ws/fork" && req.method === "POST") {
          sendJson(201, { conversation: { id: "conv_forked", status: "active", upToMessageId: parsed.upToMessageId } });
          return;
        }
        if (pathname === "/workspace/conversations/conv_ws/pause" && req.method === "POST") {
          sendJson(200, { status: "paused" });
          return;
        }
        if (pathname === "/workspace/conversations/conv_ws/resume" && req.method === "POST") {
          sendJson(200, { status: "active" });
          return;
        }
        if (pathname === "/workspace/approvals" && req.method === "GET") {
          sendJson(200, { approvals: [{ id: "ap_42", conversationId: "conv_ws", status: "pending", tool: "stripe.refund" }] });
          return;
        }
        if (pathname === "/workspace/approvals/ap_42" && req.method === "POST") {
          sendJson(200, { approvalId: "ap_42", decision: parsed.decision, reason: parsed.reason, arguments: parsed.arguments });
          return;
        }
        if (pathname === "/workspace/triggers" && req.method === "GET") {
          sendJson(200, { triggers: [{ id: "trg_cli", agentId: "wf_created" }] });
          return;
        }
        if (pathname === "/workspace/triggers" && req.method === "POST") {
          sendJson(201, { trigger: { id: "trg_cli", agentId: parsed.agentId } });
          return;
        }
        if (pathname === "/workspace/triggers/trg_cli/events" && req.method === "POST") {
          const evId = String(req.headers["x-omega-event-id"] ?? "");
          const ts = String(req.headers["x-omega-timestamp"] ?? "");
          const sig = String(req.headers["x-omega-trigger-signature"] ?? "");
          const expected = verifySignedWebhookV1(CLI_TEST_HEX_KEY, ts, "trg_cli", evId, rawBody);
          if (sig !== expected) {
            sendJson(401, { error: { message: "bad signature" } });
            return;
          }
          sendJson(201, { receipt: { id: "rcpt_cli", triggerId: "trg_cli", eventId: evId, status: "accepted" } });
          return;
        }
        if (pathname === "/workspace/triggers/trg_cli/receipts" && req.method === "GET") {
          sendJson(200, { receipts: [{ id: "rcpt_cli", eventId: "ev_cli", status: "accepted" }] });
          return;
        }
        if (pathname === "/workspace/triggers/trg_cli/rotate" && req.method === "POST") {
          sendJson(200, { trigger: { id: "trg_cli", secret: "rotated_hex" } });
          return;
        }
        if (pathname === "/workspace/triggers/trg_cli" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "trg_cli" });
          return;
        }
        if (pathname === "/workspace/schedules" && req.method === "GET") {
          sendJson(200, { schedules: [{ id: "sch_cli", title: "Nightly", enabled: true }] });
          return;
        }
        if (pathname === "/workspace/schedules" && req.method === "POST") {
          sendJson(201, { schedule: { id: "sch_new", title: parsed.title ?? "Created", enabled: parsed.enabled ?? true } });
          return;
        }
        if (pathname === "/workspace/schedules/sch_cli/run" && req.method === "POST") {
          sendJson(200, { run: { id: "srun_cli", status: "fired" } });
          return;
        }
        if (pathname === "/workspace/schedules/sch_cli" && req.method === "DELETE") {
          sendJson(200, { deleted: true, id: "sch_cli" });
          return;
        }
        if (pathname === "/workspace/cost-caps" && req.method === "GET") {
          sendJson(200, { revision: "rev_10", caps: [{ capId: "cap_daily", scope: "daily", limit: 10_000_000 }] });
          return;
        }
        if (pathname === "/workspace/cost-caps" && req.method === "PATCH") {
          if (parsed.schema !== "omega-ee/cost-caps-patch/v1") {
            sendJson(400, { error: { message: "schema required" } });
            return;
          }
          sendJson(200, { revision: "rev_11", caps: parsed.changes });
          return;
        }
        sendJson(404, { error: { message: `not found: ${pathname}` } });
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(scratchDir, { recursive: true, force: true });
  });

  it("prints help for root and subcommands without touching network", async () => {
    const root = captureIo();
    expect(await fleetCommand(["--help"], root.io)).toBe(0);
    expect(root.stdout()).toContain("omega fleet invoke");
    expect(root.stdout()).toContain("omega fleet trigger fire");

    const sub = captureIo();
    expect(await fleetCommand(["invoke", "--help"], sub.io)).toBe(0);
    expect(sub.stdout()).toContain("omega fleet invoke");

    const grp = captureIo();
    expect(await fleetCommand(["trigger", "--help"], grp.io)).toBe(0);
    expect(grp.stdout()).toContain("omega fleet trigger list");
  });

  it("runs list, get/inspect, create (markdown & workforce), deploy, and delete", async () => {
    const tokenFile = path.join(scratchDir, "token.txt");
    writeFileSync(tokenFile, "file-secret-token\n", "utf8");
    const mdFile = path.join(scratchDir, "agent.md");
    writeFileSync(mdFile, "---\nname: md-bot\n---\nHello\n", "utf8");

    const listed = captureIo();
    expect(await fleetCommand(["list", "--url", baseUrl, "--token-file", tokenFile, "--json"], listed.io)).toBe(0);
    expect(JSON.parse(listed.stdout())[0].name).toBe("triage-bot");

    const inspected = captureIo();
    expect(await fleetCommand(["inspect", "triage-bot", "--url", baseUrl, "--api-key", "k1"], inspected.io)).toBe(0);
    expect(inspected.stdout()).toContain("Agent: triage-bot");

    const createdMd = captureIo();
    expect(await fleetCommand(["create", "--markdown", mdFile, "--name", "md-bot", "--url", baseUrl, "--api-key", "k1", "--json"], createdMd.io)).toBe(0);
    expect(JSON.parse(createdMd.stdout()).id).toBe("ag_md");

    const createdWf = captureIo();
    expect(
      await fleetCommand(
        ["create", "--name", "invoice-bot", "--role", "Finance", "--purpose", "Audit", "--responsibility", "Verify totals", "--url", baseUrl, "--api-key", "k1", "--json"],
        createdWf.io
      )
    ).toBe(0);
    expect(JSON.parse(createdWf.stdout()).id).toBe("wf_created");

    const deployed = captureIo();
    expect(await fleetCommand(["deploy", "triage-bot", "--url", baseUrl, "--api-key", "k1"], deployed.io)).toBe(0);
    expect(deployed.stdout()).toContain("Deployed triage-bot");

    const deleted = captureIo();
    expect(await fleetCommand(["delete", "triage-bot", "--url", baseUrl, "--api-key", "k1", "--json"], deleted.io)).toBe(0);
    expect(JSON.parse(deleted.stdout()).deleted).toBe(true);
  });

  it("invokes sync, --async, --stream SSE, and --workspace", async () => {
    const env = { OMEGA_CONSOLE_URL: baseUrl, OMEGA_API_KEY: "env-key-1" };

    const synced = captureIo(env);
    expect(await fleetCommand(["invoke", "triage-bot", "--input", "check status", "--json"], synced.io)).toBe(0);
    expect(JSON.parse(synced.stdout()).output).toBe("Done via sync poll");

    const asyncRes = captureIo(env);
    expect(await fleetCommand(["invoke", "triage-bot", "background prompt", "--async", "--json"], asyncRes.io)).toBe(0);
    expect(JSON.parse(asyncRes.stdout()).id).toBe("run_sync");

    const streamed = captureIo(env);
    expect(await fleetCommand(["invoke", "triage-bot", "--input", "stream-now", "--stream"], streamed.io)).toBe(0);
    expect(streamed.stdout()).toContain("chunk-A chunk-B");

    const wsRes = captureIo(env);
    expect(await fleetCommand(["invoke", "wf_created", "audit", "--workspace", "--json"], wsRes.io)).toBe(0);
    expect(JSON.parse(wsRes.stdout()).id).toBe("conv_ws");
  });

  it("runs runs, logs, rewind, fork, approvals, approve, reject, pause, and resume", async () => {
    const conn = ["--url", baseUrl, "--api-key", "k1"];

    const runsRes = captureIo();
    expect(await fleetCommand(["runs", "triage-bot", ...conn, "--json"], runsRes.io)).toBe(0);
    expect(JSON.parse(runsRes.stdout())[0].id).toBe("run_sync");

    const logsRes = captureIo();
    expect(await fleetCommand(["logs", "conv_ws", ...conn], logsRes.io)).toBe(0);
    expect(logsRes.stdout()).toContain("Checked invoice");

    const rwRes = captureIo();
    expect(await fleetCommand(["rewind", "conv_ws", "--step", "2", ...conn, "--json"], rwRes.io)).toBe(0);
    expect(JSON.parse(rwRes.stdout()).conversation.upToMessageId).toBe("m2");

    const forkRes = captureIo();
    expect(await fleetCommand(["fork", "conv_ws", "--step", "m1", ...conn, "--json"], forkRes.io)).toBe(0);
    expect(JSON.parse(forkRes.stdout()).conversation.upToMessageId).toBe("m1");

    const apList = captureIo();
    expect(await fleetCommand(["approvals", "--conversation", "conv_ws", ...conn, "--json"], apList.io)).toBe(0);
    expect(JSON.parse(apList.stdout())[0].id).toBe("ap_42");

    const apNestedList = captureIo();
    expect(await fleetCommand(["approvals", "list", "--conversation", "conv_ws", ...conn, "--json"], apNestedList.io)).toBe(0);
    expect(JSON.parse(apNestedList.stdout())[0].id).toBe("ap_42");

    // AC1/AC3: nested `omega fleet approvals approve|reject|deny <id>`, bogus actions, and
    // extra positionals on `fleet list` exit 2 with a usage hint and send ZERO HTTP requests.
    const hitsBeforeBadForms = hits.length;
    const nestedApproved = captureIo();
    expect(await fleetCommand(["approvals", "approve", "ap_42", ...conn], nestedApproved.io)).toBe(2);
    expect(nestedApproved.stderr()).toContain("omega fleet approve <approvalId>");

    const nestedRejected = captureIo();
    expect(await fleetCommand(["approvals", "reject", "ap_42", ...conn], nestedRejected.io)).toBe(2);
    expect(nestedRejected.stderr()).toContain("omega fleet reject <approvalId>");

    const nestedDenied = captureIo();
    expect(await fleetCommand(["approvals", "deny", "ap_42", ...conn], nestedDenied.io)).toBe(2);
    expect(nestedDenied.stderr()).toContain("omega fleet reject <approvalId>");

    const nestedBogus = captureIo();
    expect(await fleetCommand(["approvals", "bogus", ...conn], nestedBogus.io)).toBe(2);
    expect(nestedBogus.stderr()).toContain('Unknown approvals action "bogus"');

    const extraListArg = captureIo();
    expect(await fleetCommand(["list", "extra-arg", ...conn], extraListArg.io)).toBe(2);
    expect(extraListArg.stderr()).toContain('Unexpected argument "extra-arg"');
    expect(hits.length).toBe(hitsBeforeBadForms);

    const approved = captureIo();
    expect(await fleetCommand(["approve", "ap_42", "--reason", "ok", "--edit", '{"amount":50}', ...conn, "--json"], approved.io)).toBe(0);
    expect(JSON.parse(approved.stdout()).arguments).toEqual({ amount: 50 });

    const rejected = captureIo();
    expect(await fleetCommand(["reject", "ap_42", "--reason", "denied", ...conn, "--json"], rejected.io)).toBe(0);
    expect(JSON.parse(rejected.stdout()).decision).toBe("deny");

    expect(await fleetCommand(["pause", "triage-bot", ...conn], captureIo().io)).toBe(0);
    expect(await fleetCommand(["resume", "triage-bot", ...conn], captureIo().io)).toBe(0);
    expect(await fleetCommand(["pause", "conv_ws", "--run", "--reason", "hold", ...conn], captureIo().io)).toBe(0);
    expect(await fleetCommand(["resume", "conv_ws", "--run", ...conn], captureIo().io)).toBe(0);
  });

  it("runs trigger, schedule, and budget subcommands and redacts secrets on error", async () => {
    const conn = ["--url", baseUrl, "--api-key", "k1"];

    // Triggers
    expect(await fleetCommand(["trigger", "list", ...conn, "--json"], captureIo().io)).toBe(0);
    expect(await fleetCommand(["trigger", "create", "wf_created", ...conn, "--json"], captureIo().io)).toBe(0);

    const fired = captureIo();
    expect(
      await fleetCommand(
        [
          "trigger",
          "fire",
          "trg_cli",
          "--secret",
          CLI_TEST_HEX_KEY,
          "--payload",
          '{"event":"ping"}',
          "--event-id",
          "ev_cli",
          "--timestamp",
          "1733184000",
          "--url",
          baseUrl,
          "--json"
        ],
        fired.io
      )
    ).toBe(0);
    expect(JSON.parse(fired.stdout()).id).toBe("rcpt_cli");
    expect(await fleetCommand(["trigger", "receipts", "trg_cli", ...conn], captureIo().io)).toBe(0);
    expect(await fleetCommand(["trigger", "rotate", "trg_cli", "--grace-seconds", "60", ...conn], captureIo().io)).toBe(0);
    expect(await fleetCommand(["trigger", "delete", "trg_cli", ...conn], captureIo().io)).toBe(0);

    // Schedules
    expect(await fleetCommand(["schedule", "list", ...conn], captureIo().io)).toBe(0);
    const createdSch = captureIo();
    expect(await fleetCommand(["schedule", "create", "--prompt", "Report", "--cadence", "0 9 * * *", "--title", "AM", ...conn, "--json"], createdSch.io)).toBe(0);
    expect(JSON.parse(createdSch.stdout()).id).toBe("sch_new");
    expect(await fleetCommand(["schedule", "run", "sch_cli", ...conn], captureIo().io)).toBe(0);
    expect(await fleetCommand(["schedule", "delete", "sch_cli", ...conn], captureIo().io)).toBe(0);

    // Budgets
    const gotBudget = captureIo();
    expect(await fleetCommand(["budget", "get", ...conn], gotBudget.io)).toBe(0);
    expect(gotBudget.stdout()).toContain("cap_daily: limit=$10.00");

    const setBudget = captureIo();
    expect(await fleetCommand(["budget", "set", "--daily-usd", "25", ...conn, "--json"], setBudget.io)).toBe(0);
    expect(JSON.parse(setBudget.stdout()).revision).toBe("rev_11");

    // Secret redaction on error
    const secret = "sk-cli-secret-should-never-echo";
    const errCap = captureIo();
    expect(await fleetCommand(["get", "secret-leak", "--url", baseUrl, "--api-key", secret], errCap.io)).toBe(1);
    expect(errCap.stderr()).not.toContain(secret);
    expect(errCap.stderr()).toContain("[redacted]");
  });
});

describe("fleet CLI 403 route_not_in_manifest fallback", () => {
  async function startRouteManifestServer(
    osResponse: { readonly status: number; readonly contentType?: string; readonly body: string }
  ): Promise<{ readonly url: string; readonly requests: string[]; readonly close: () => Promise<void> }> {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      const pathOnly = (req.url ?? "/").split("?")[0] ?? "/";
      requests.push(`${req.method} ${pathOnly}`);
      if (pathOnly === "/os/agents") {
        res.writeHead(osResponse.status, { "content-type": osResponse.contentType ?? "application/json" });
        res.end(osResponse.body);
        return;
      }
      if (pathOnly === "/workspace/workforce") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ agents: [{ id: "ag_ws_1", name: "fallback-agent", status: "active" }] }));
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

  it("falls back from /os to /workspace on 403 route_not_in_manifest (nested or flat JSON) and on 404/405/501", async () => {
    for (const osResponse of [
      { status: 403, body: JSON.stringify({ error: { code: "route_not_in_manifest", message: "denied" } }) },
      { status: 403, body: JSON.stringify({ code: "route_not_in_manifest", message: "denied" }) },
      { status: 403, body: JSON.stringify({ error: "route_not_allowed", reason: "route_not_in_manifest" }) },
      { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "missing" } }) },
      { status: 405, body: JSON.stringify({ error: { code: "method_not_allowed", message: "no" } }) },
      { status: 501, body: JSON.stringify({ error: { code: "not_implemented", message: "no" } }) }
    ]) {
      const srv = await startRouteManifestServer(osResponse);
      try {
        const cap = captureIo();
        const code = await fleetCommand(["list", "--url", srv.url, "--api-key", "test-key", "--json"], cap.io);
        expect(code).toBe(0);
        expect(JSON.parse(cap.stdout())[0].name).toBe("fallback-agent");
        expect(srv.requests).toEqual(["GET /os/agents", "GET /workspace/workforce"]);
      } finally {
        await srv.close();
      }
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
      const srv = await startRouteManifestServer(osResponse);
      try {
        const cap = captureIo();
        const code = await fleetCommand(["list", "--url", srv.url, "--api-key", "test-key"], cap.io);
        expect(code).toBe(1);
        expect(srv.requests).toEqual(["GET /os/agents"]);
      } finally {
        await srv.close();
      }
    }
  });
});
