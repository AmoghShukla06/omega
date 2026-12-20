import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";

const TOKEN = Buffer.alloc(32, 3).toString("base64url");
const PRIVATE = Buffer.alloc(32, 4).toString("base64url");
const DETAIL = "fixture-run-thread-entry-prompt-output-error";
const STATUSES = ["succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued"] as const;
const ZERO = Object.fromEntries(STATUSES.map((status) => [status, 0]));
const EMPTY_OPERATOR = { omega_http_requests_total: 0, omega_http_requests_in_flight: 0,
  omega_model_calls_total: {}, omega_model_call_duration_seconds_count: {}, omega_model_call_duration_seconds_sum: {}, omega_model_errors_total: {},
  omega_model_input_tokens_total: {}, omega_model_output_tokens_total: {}, omega_model_reasoning_tokens_total: {}, omega_model_tokens_total: {} };
const START = "2026-01-01T00:00:00.000Z";
const END = "2026-01-01T00:00:02.500Z";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/** What `GET /studio/v1/runs/stats` answers for these rows: the aggregate rule (terminal runs with a valid interval count in the lifecycle). */
function statsOf(rows: Array<ReturnType<typeof row>>, workers: Record<string, unknown> | undefined = WORKERS) {
  const runs = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<string, number>;
  let count = 0, sumSeconds = 0;
  for (const run of rows) {
    runs[run.status]++;
    if (["succeeded", "failed", "cancelled"].includes(run.status)) {
      const seconds = (Date.parse(String(run.updatedAt)) - Date.parse(String(run.createdAt))) / 1000;
      if (Number.isFinite(seconds) && seconds >= 0) { count++; sumSeconds += seconds; }
    }
  }
  return { runs, lifecycle: { count, sumSeconds }, queue: { pending: runs.queued, running: runs.running }, ...(workers === undefined ? {} : { workers }) };
}
const WORKERS = { max: 2, active: 1, available: 1 };

function row(status: string, createdAt: unknown = START, updatedAt: unknown = END) {
  return { status, createdAt, updatedAt, id: DETAIL, threadId: DETAIL, entryId: DETAIL,
    prompt: DETAIL, output: DETAIL, error: DETAIL };
}

async function serve(auth: ServeAuthHandlers = {}) {
  const seen: Array<{ method: string; path: string; host: string | undefined; authorization: string | undefined }> = [];
  const state = { body: { runs: [] } as unknown, stats: undefined as unknown, workers: WORKERS as Record<string, unknown> | undefined, raw: undefined as string | undefined, status: 200,
    headers: {} as Record<string, string>, hanging: false, streaming: false, draining: false, closed: 0 };
  const upstream = createServer((req, res) => {
    seen.push({ method: req.method ?? "GET", path: req.url ?? "/", host: req.headers.host, authorization: req.headers.authorization });
    req.resume();
    res.once("close", () => { state.closed++; });
    if (state.hanging) return;
    if ((req.url !== "/studio/v1/runs" && req.url !== "/studio/v1/runs/stats") || req.method !== "GET") { res.writeHead(404); res.end(); return; }
    res.writeHead(state.status, { "content-type": "application/json", ...state.headers });
    const rows = (state.body as { runs?: Array<ReturnType<typeof row>> }).runs ?? [];
    const body = state.raw ?? JSON.stringify(req.url === "/studio/v1/runs" ? state.body : state.stats ?? statsOf(rows, state.workers));
    if (state.streaming) res.write(body.slice(0, 1024));
    res.end(state.streaming ? body.slice(1024) : body);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const port = (upstream.address() as AddressInfo).port;
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: PRIVATE }, auth, studioPage: false,
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}`;
  const scrape = (headers: Record<string, string> = {}, method = "GET", suffix = "") => fetch(`${url}/metrics${suffix}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...headers }
  });
  const json = async () => {
    const response = await scrape({ accept: "application/json" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    return response.json();
  };
  return { seen, state, url, port, scrape, json };
}

const unavailable = { error: { code: "metrics_unavailable", message: "Metrics snapshot is unavailable." } };
async function expectUnavailable(response: Response) {
  expect(response.status).toBe(502);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.json()).toEqual(unavailable);
}

describe("deployment metrics over real HTTP", () => {
  it("requires the deployment token before any upstream read and admits the registered route", async () => {
    const f = await serve();
    for (const authorization of ["", "Bearer wrong"]) {
      const response = await f.scrape({ authorization });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("Bearer");
    }
    expect(f.seen).toEqual([]);
    expect((await f.scrape()).status).toBe(200);
    expect(f.seen).toHaveLength(1);
  });

  it.each([403, 404] as const)("enforces metrics:read %s before upstream access, then allows the same route", async (status) => {
    const asked: ServeAuthRequest[] = [];
    let allowed = false;
    const f = await serve({ "metrics:read": (request) => {
      asked.push(request);
      return allowed ? { allow: true } : { allow: false, status, reason: PRIVATE };
    } });
    const response = await f.scrape({ origin: "https://allowed.example" });
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain(PRIVATE);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    expect(asked).toEqual([{ operationId: "getMetrics", resource: "metrics", action: "read", method: "GET", pathname: "/metrics", principal: { kind: "token" } }]);
    expect(f.seen).toEqual([]);
    allowed = true;
    expect((await f.scrape()).status).toBe(200);
    expect(f.seen).toHaveLength(1);
  });

  it("uses the front's GET and HEAD identity and only the metrics permission with private upstream credentials", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ "metrics:read": (request) => { asked.push(request); return { allow: true }; },
      "runs:search": () => { throw new Error("must not authorize an unrelated Studio operation"); } });
    for (const method of ["GET", "HEAD"]) {
      expect((await f.scrape({ host: "untrusted.example", authorization: `Bearer ${TOKEN}` }, method)).status).toBe(200);
    }
    expect(asked).toEqual(["GET", "HEAD"].map((method) => ({ operationId: "getMetrics", resource: "metrics", action: "read",
      method, pathname: "/metrics", principal: { kind: "token" } })));
    expect(f.seen).toEqual([0, 1].map(() => ({ method: "GET", path: "/studio/v1/runs/stats", host: `127.0.0.1:${f.port}`, authorization: `Bearer ${PRIVATE}` })));
  });

  it("exports exact retained status gauges, queued-only depth, failed-only errors and valid terminal lifecycle seconds as JSON", async () => {
    const f = await serve();
    f.state.body = { runs: [...STATUSES.map((status) => row(status)), row("succeeded", START, START),
      row("failed", "not-a-date"), row("cancelled", END, START), row("succeeded", null),
      row("failed", START, "Infinity"), row("running", START, "2030-01-01T00:00:00.000Z")] };
    const metrics = await f.json();
    expect(metrics).toEqual({ omega_runs_retained: { succeeded: 3, failed: 3, waiting: 1, running: 2, paused: 1, interrupted: 1, cancelled: 2, queued: 1 },
      omega_run_queue_depth: 1, omega_run_errors_retained: 3, omega_run_lifecycle_seconds_count: 4, omega_run_lifecycle_seconds_sum: 7.5,
      omega_runs_pending: 1, omega_runs_running: 2, omega_workers: WORKERS, ...EMPTY_OPERATOR });
    const text = JSON.stringify(metrics);
    for (const forbidden of [DETAIL, TOKEN, PRIVATE, "NaN", "Infinity", "threadId", "entryId", "prompt", "output"]) expect(text).not.toContain(forbidden);
  });

  it("defaults to stable Prometheus gauges with HELP, TYPE, fixed status labels and a final newline", async () => {
    const f = await serve(); f.state.body = { runs: [row("failed")] };
    const response = await f.scrape();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await response.text();
    const names = ["omega_runs_retained", "omega_run_queue_depth", "omega_run_errors_retained", "omega_run_lifecycle_seconds_count", "omega_run_lifecycle_seconds_sum",
      "omega_runs_pending", "omega_runs_running", "omega_workers_max", "omega_workers_active", "omega_workers_available"];
    for (const name of names) {
      expect(text).toContain(`# HELP ${name} `);
      expect(text).toContain(`# TYPE ${name} gauge\n`);
    }
    expect(text).toContain('omega_runs_retained{status="failed"} 1\n');
    expect(text).toContain("omega_run_lifecycle_seconds_sum 2.5\n");
    expect(text).toContain("omega_run_lifecycle_seconds_count 1\n");
    for (const line of ["omega_runs_pending 0", "omega_runs_running 0", "omega_workers_max 2", "omega_workers_active 1", "omega_workers_available 1"]) expect(text).toContain(`${line}\n`);
    expect(text.match(/\{[^}]+\}/g)?.sort()).toEqual(STATUSES.map((status) => `{status="${status}"}`).sort());
    expect(text.endsWith("\n")).toBe(true);
    for (const forbidden of [DETAIL, TOKEN, PRIVATE, "NaN", "Infinity", " counter", " histogram"]) expect(text).not.toContain(forbidden);
    expect(await (await f.scrape({ accept: "application/json;q=0, text/plain" })).text()).toBe(text);
    expect((await f.scrape({ accept: "text/plain, application/json; q=0.5" })).headers.get("content-type")).toContain("application/json");
  });

  it("reads every current snapshot without sampling or cross-server state, including deletions", async () => {
    const f = await serve(); const g = await serve();
    f.state.body = { runs: Array.from({ length: 1200 }, () => row("queued")) };
    expect((await f.json()).omega_run_queue_depth).toBe(1200);
    expect((await g.json()).omega_run_queue_depth).toBe(0);
    f.state.body = { runs: [row("succeeded")] };
    expect(await f.json()).toEqual({ omega_runs_retained: { ...ZERO, succeeded: 1 }, omega_run_queue_depth: 0,
      omega_run_errors_retained: 0, omega_run_lifecycle_seconds_count: 1, omega_run_lifecycle_seconds_sum: 2.5,
      omega_runs_pending: 0, omega_runs_running: 0, omega_workers: WORKERS, ...EMPTY_OPERATOR });
    f.state.body = { runs: [] };
    expect((await f.json()).omega_runs_retained).toEqual(ZERO);
    expect(f.seen).toHaveLength(3);
  });

  it("represents empty or invalid-only lifecycle samples as zero count and sum, never fabricated duration", async () => {
    const f = await serve();
    expect(await f.json()).toEqual({ omega_runs_retained: ZERO, omega_run_queue_depth: 0, omega_run_errors_retained: 0,
      omega_run_lifecycle_seconds_count: 0, omega_run_lifecycle_seconds_sum: 0, omega_runs_pending: 0, omega_runs_running: 0, omega_workers: WORKERS, ...EMPTY_OPERATOR });
    f.state.body = { runs: [row("succeeded", "bad"), row("failed", END, START), row("cancelled", START, null),
      row("waiting"), row("paused"), row("interrupted"), row("queued"), row("running")] };
    expect(await f.json()).toMatchObject({ omega_run_lifecycle_seconds_count: 0, omega_run_lifecycle_seconds_sum: 0 });
  });

  it("preserves HEAD, CORS, no-store and nosniff while allowing read-only scrapes during drain", async () => {
    const f = await serve(); f.state.draining = true;
    for (const accept of ["text/plain", "application/json"]) {
      const headers = { accept, origin: "https://allowed.example" };
      const full = await f.scrape(headers);
      expect(full.status).toBe(200);
      const length = Buffer.byteLength(await full.text());
      const head = await f.scrape(headers, "HEAD");
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect(head.headers.get("content-length")).toBe(String(length));
      expect(head.headers.get("cache-control")).toBe("no-store");
      expect(head.headers.get("x-content-type-options")).toBe("nosniff");
      expect(head.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
      expect(head.headers.get("vary")?.toLowerCase()).toContain("origin");
    }
    expect(f.seen.every((request) => request.method === "GET")).toBe(true);
    const before = f.seen.length;
    expect((await f.scrape({ origin: "https://blocked.example" })).status).toBe(403);
    expect((await f.scrape({ origin: "https://allowed.example", "access-control-request-method": "GET" }, "OPTIONS")).status).toBe(204);
    expect(f.seen).toHaveLength(before);
  });

  it("refuses unsupported methods with 405 and Allow without reading the snapshot", async () => {
    const f = await serve();
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await f.scrape({ origin: "https://allowed.example" }, method);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
      expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    }
    expect(f.seen).toEqual([]);
    expect((await f.scrape()).status).toBe(200);
  });

  it.each([
    ["invalid JSON", "{"], ["null payload", "null"], ["missing runs", "{}"], ["non-object runs", '{"runs":[],"lifecycle":{"count":0,"sumSeconds":0},"queue":{"pending":0,"running":0}}'],
    ["unknown status key", JSON.stringify({ ...statsOf([]), runs: { ...ZERO, [DETAIL]: 1 } })],
    ["missing status key", JSON.stringify({ ...statsOf([]), runs: { queued: 1 } })],
    ["negative count", JSON.stringify({ ...statsOf([]), runs: { ...ZERO, failed: -1 } })],
    ["fractional count", JSON.stringify({ ...statsOf([]), queue: { pending: 0.5, running: 0 } })],
    ["non-finite lifecycle sum", '{"runs":{"succeeded":0,"failed":0,"waiting":0,"running":0,"paused":0,"interrupted":0,"cancelled":0,"queued":0},"lifecycle":{"count":0,"sumSeconds":1e999},"queue":{"pending":0,"running":0}}'],
    ["workers with a string", JSON.stringify({ ...statsOf([]), workers: { max: "2", active: 0, available: 0 } })]
  ])("rejects %s with a static error instead of partial counts", async (_name, raw) => {
    const f = await serve(); f.state.raw = raw;
    await expectUnavailable(await f.scrape());
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/runs/stats"]);
  });

  it.each(["declared", "streamed"])("bounds %s upstream body bytes and never returns a sampled snapshot", async (mode) => {
    const f = await serve();
    if (mode === "declared") f.state.headers = { "content-length": String(64 * 1024 + 1) };
    else { f.state.raw = " ".repeat(64 * 1024) + JSON.stringify(statsOf([row("failed")])); f.state.streaming = true; }
    await expectUnavailable(await f.scrape());
    expect(f.seen).toHaveLength(1);
  });

  it.each([500, 302])("redacts upstream %s and never follows redirects", async (status) => {
    const f = await serve(); f.state.status = status;
    f.state.body = { error: PRIVATE, detail: DETAIL }; f.state.headers = { location: `${f.url}/redirect-must-not-be-followed` };
    const response = await f.scrape({ origin: "https://allowed.example" });
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    await expectUnavailable(response);
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/runs/stats"]);
  });

  it("bounds upstream wait with a static error and closes the pending read", async () => {
    const f = await serve(); f.state.hanging = true;
    await expectUnavailable(await f.scrape());
    expect(f.seen).toHaveLength(1);
    await expect.poll(() => f.state.closed, { timeout: 2000 }).toBe(1);
  }, 12_000);

  it("cancels the private snapshot read when the scrape client disconnects", async () => {
    const f = await serve(); f.state.hanging = true;
    const request = get(`${f.url}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
    request.on("error", () => {});
    try {
      await expect.poll(() => f.seen.map((item) => item.path), { timeout: 2000 }).toEqual(["/studio/v1/runs/stats"]);
      request.destroy();
      await expect.poll(() => f.state.closed, { timeout: 2000 }).toBe(1);
    } finally { request.destroy(); }
  });

  it("scrapes 20,000 retained runs (a /studio/v1/runs body far over 4 MiB) from the stats route alone", async () => {
    const f = await serve();
    f.state.body = { runs: Array.from({ length: 20_000 }, (_, index) => row(index % 4 === 0 ? "failed" : "succeeded")) };
    expect(JSON.stringify(f.state.body).length).toBeGreaterThan(4 * 1024 * 1024);
    const metrics = await f.json();
    expect(metrics.omega_runs_retained).toEqual({ ...ZERO, failed: 5000, succeeded: 15_000 });
    expect(metrics.omega_run_lifecycle_seconds_count).toBe(20_000);
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/runs/stats"]);
  });

  it("exports pending and running runs and the worker capacity; an unlimited server omits max and available", async () => {
    const f = await serve();
    f.state.body = { runs: [row("queued"), row("queued"), row("running")] };
    f.state.workers = { max: 4, active: 3, available: 1 };
    expect(await f.json()).toMatchObject({ omega_runs_pending: 2, omega_runs_running: 1, omega_workers: { max: 4, active: 3, available: 1 } });
    f.state.workers = { max: null, active: 3, available: null };
    const text = await (await f.scrape()).text();
    expect(text).toContain("omega_runs_pending 2\n");
    expect(text).toContain("omega_workers_active 3\n");
    expect(text).not.toContain("omega_workers_max");
    expect(text).not.toContain("omega_workers_available");
    expect(await f.json()).toMatchObject({ omega_workers: { max: null, active: 3, available: null } });
  });

  it("takes ?format=json|prometheus over Accept, on /metrics and /metrics/runtime, and refuses any other query", async () => {
    const f = await serve();
    const json = await f.scrape({ accept: "text/plain" }, "GET", "?format=json");
    expect(json.headers.get("content-type")).toContain("application/json");
    const prometheus = await f.scrape({ accept: "application/json" }, "GET", "?format=prometheus");
    expect(prometheus.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    for (const suffix of ["?format=xml", "?format=json&format=prometheus", "?format="]) {
      const response = await f.scrape({}, "GET", suffix);
      expect(response.status, suffix).toBe(400);
      expect((await response.json()).error.code).toBe("invalid_request");
    }
    expect((await fetch(`${f.url}/metrics/runtime?format=prometheus`, { headers: { authorization: `Bearer ${TOKEN}`, accept: "application/json" } })).headers.get("content-type")).toContain("text/plain");
    expect((await fetch(`${f.url}/metrics/runtime?format=xml`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(400);
  });

  it("ignores every query parameter but format, as LangGraph's /metrics does (Prometheus params and cache-busters keep working)", async () => {
    const f = await serve();
    for (const suffix of ["?foo=1", "?limit=1&token=ignored", "?_=1700000000", "?format=json&limit=1"]) {
      const response = await f.scrape({}, "GET", suffix);
      expect(response.status, suffix).toBe(200);
    }
    expect((await f.scrape({}, "GET", "?format=json&limit=1")).headers.get("content-type")).toContain("application/json");
    expect((await fetch(`${f.url}/metrics/runtime?bogus=1`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    expect((await f.scrape({}, "GET", "?x=1&format=xml")).status).toBe(400);
  });

  it("CONTROL: leaves health, MCP ping and Studio run listing unchanged", async () => {
    const f = await serve();
    const health = await fetch(`${f.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", worker: "ready", deployment: null });
    const ping = await fetch(`${f.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    expect(ping.status).toBe(200);
    expect((await ping.json()).result).toEqual({});
    const runs = await fetch(`${f.url}/studio/v1/runs`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(runs.status).toBe(200);
    expect(await runs.json()).toEqual({ runs: [] });
  });

  it("scrapes an observed completed run from a real startAgentServer deterministic fixture", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-metrics-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite") });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
    const run = await client.run({ entry: "greet", input: "Metrics" });
    expect(run.status).toBe("succeeded");
    const listed = (await client.listRuns()).runs;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(run.id);
    const response = await fetch(`${server.url}/metrics`, { headers: { authorization: `Bearer ${TOKEN}`, accept: "application/json" } });
    expect(response.status).toBe(200);
    const metrics = await response.json();
    expect(metrics).toMatchObject({ omega_runs_retained: { ...ZERO, succeeded: 1 }, omega_run_queue_depth: 0, omega_run_errors_retained: 0,
      omega_run_lifecycle_seconds_count: 1, omega_run_lifecycle_seconds_sum: (Date.parse(listed[0]!.updatedAt) - Date.parse(listed[0]!.createdAt)) / 1000,
      omega_runs_pending: 0, omega_runs_running: 0, omega_workers: { max: null, active: 0, available: null } });
    expect(metrics.omega_http_requests_total).toBeGreaterThan(0);
    expect(metrics.omega_model_calls_total).toEqual({});
  });
});
