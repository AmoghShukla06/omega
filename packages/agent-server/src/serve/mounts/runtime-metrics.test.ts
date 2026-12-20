import { createHash } from "node:crypto";
import { createServer, get, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthRequest } from "../auth/actions.js";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { createRuntimeMetrics } from "../runtime-metrics.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { SERVE_MOUNTS, type ServeMount } from "./index.js";

// Synthetic loopback fixture only: no worker, provider, container or external service.
const TOKEN = Buffer.alloc(32, 17).toString("base64url");
const PRIVATE = Buffer.alloc(32, 18).toString("base64url");
const DETAIL = "fixture-runtime-run-id-prompt-payload-provider-error";
const ORIGIN = "https://allowed.example";
const COUNT = "omega_http_response_duration_seconds_count";
const SUM = "omega_http_response_duration_seconds_sum";
const ABORTED = "omega_http_responses_aborted_total";
const SUCCESS = "omega_http_responses_success_total";
const ERROR = "omega_http_responses_error_total";
const OTHER = "omega_http_responses_other_total";
const LOGS_EXPORTED = "omega_otel_logs_exported_total";
const LOGS_DROPPED = "omega_otel_logs_dropped_total";
const USER = "omega_process_cpu_user_seconds_total";
const SYSTEM = "omega_process_cpu_system_seconds_total";
const RSS = "omega_process_resident_memory_bytes";
const HEAP_USED = "omega_process_heap_used_bytes";
const HEAP_TOTAL = "omega_process_heap_total_bytes";
const REQUESTS = "omega_http_requests_total";
const REQUESTS_IN_FLIGHT = "omega_http_requests_in_flight";
const MODEL_MAPS = ["omega_model_calls_total", "omega_model_call_duration_seconds_count", "omega_model_call_duration_seconds_sum",
  "omega_model_errors_total", "omega_model_input_tokens_total", "omega_model_output_tokens_total", "omega_model_reasoning_tokens_total", "omega_model_tokens_total"] as const;
const OPERATOR_NAMES = [REQUESTS, REQUESTS_IN_FLIGHT, ...MODEL_MAPS, "omega_runs_in_flight", "omega_runs_queued", "omega_model_call_duration_seconds", "omega_model_errors_total"] as const;
const NAMES = [USER, SYSTEM, RSS, HEAP_USED, HEAP_TOTAL, COUNT, SUM, ABORTED, SUCCESS, ERROR, OTHER, LOGS_EXPORTED, LOGS_DROPPED] as const;
const NUMERIC_NAMES = [...NAMES, REQUESTS, REQUESTS_IN_FLIGHT] as const;
const ALL_NAMES = [...NUMERIC_NAMES, ...MODEL_MAPS] as const;
// Slice 3 is independently asserted in container-metrics.test.ts; keep these checks exact for slices 1-2.
const RESOURCE_NAMES = ["omega_instance_info", "omega_container_memory_limit_bytes", "omega_container_memory_usage_bytes",
  "omega_container_cpu_quota_cores", "omega_container_cpu_usage_seconds_total", "omega_container_cpu_throttled_seconds_total"];
const EMPTY_OPERATOR = { omega_http_requests_total: 0, omega_http_requests_in_flight: 0,
  omega_model_calls_total: {}, omega_model_call_duration_seconds_count: {}, omega_model_call_duration_seconds_sum: {}, omega_model_errors_total: {},
  omega_model_input_tokens_total: {}, omega_model_output_tokens_total: {}, omega_model_reasoning_tokens_total: {}, omega_model_tokens_total: {} };
type RuntimeStats = Record<(typeof NUMERIC_NAMES)[number], number> & Record<(typeof MODEL_MAPS)[number], Record<string, number>>;
type Reply = { status: number; headers: IncomingHttpHeaders; body: string };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// Resolve only after the body ends, not when headers arrive. Each request uses a
// separate loopback connection so cleanup does not depend on a fetch connection pool.
function exchange(url: string, pathname: string, method = "GET", headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(`${url}${pathname}`, {
      method, agent: false, headers: { authorization: `Bearer ${TOKEN}`, ...headers }
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end();
  });
}

function expectOwnedHeaders(reply: Reply) {
  expect(reply.headers["cache-control"]).toBe("no-store");
  expect(reply.headers["x-content-type-options"]).toBe("nosniff");
}

function expectNoDetails(body: string) {
  for (const value of [TOKEN, PRIVATE, DETAIL]) expect(body).not.toContain(value);
}

function expectStats(stats: RuntimeStats) {
  expect(Object.keys(stats).filter((name) => !RESOURCE_NAMES.includes(name)).sort()).toEqual([...ALL_NAMES].sort());
  for (const name of NUMERIC_NAMES) {
    expect(typeof stats[name]).toBe("number");
    expect(Number.isFinite(stats[name])).toBe(true);
    expect(stats[name]).toBeGreaterThanOrEqual(0);
  }
  for (const name of MODEL_MAPS) {
    expect(typeof stats[name]).toBe("object");
    for (const value of Object.values(stats[name] as Record<string, unknown>)) expect(value).toBeDefined();
  }
  expect(Number.isInteger(stats[COUNT])).toBe(true);
  expect(Number.isInteger(stats[ABORTED])).toBe(true);
  for (const name of [SUCCESS, ERROR, OTHER] as const) expect(Number.isInteger(stats[name])).toBe(true);
  expect(stats[SUCCESS] + stats[ERROR] + stats[OTHER]).toBe(stats[COUNT]);
}

function expectHttp(stats: RuntimeStats, count: number, aborted = 0) {
  expect(stats[COUNT]).toBe(count);
  expect(stats[ABORTED]).toBe(aborted);
  if (count === 0) expect(stats[SUM]).toBe(0);
}

async function serve(options: Partial<Pick<FrontServerOptions, "auth" | "authenticate" | "mounts" | "runtimeMetrics" | "activity">> = {}) {
  const seen: string[] = [];
  const state = { status: 200, draining: false };
  const upstream = createServer((req, res) => {
    seen.push(req.url ?? "/");
    req.resume();
    const status = req.url === "/studio/v1/runs/stats" ? state.status : 404;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { runs: { succeeded: 0, failed: 0, waiting: 0, running: 0, paused: 0, interrupted: 0, cancelled: 0, queued: 0 }, lifecycle: { count: 0, sumSeconds: 0 }, queue: { pending: 0, running: 0 } } : { error: DETAIL }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  let upstreamClosed = false;
  const closeUpstream = async () => {
    if (upstreamClosed) return;
    upstreamClosed = true;
    await new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); });
  };
  cleanups.push(closeUpstream);
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    origins: new ServeOriginPolicy([ORIGIN]), studioPage: false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => state.draining, ...options
  });
  let frontClosed = false;
  const closeFront = async () => {
    if (frontClosed) return;
    frontClosed = true;
    await front.close(100);
  };
  cleanups.push(closeFront);
  const url = `http://127.0.0.1:${front.port}`;
  const send = (pathname: string, method = "GET", headers: Record<string, string> = {}) => exchange(url, pathname, method, headers);
  const runtime = async () => {
    const reply = await send("/metrics/runtime", "GET", { accept: "application/json" });
    // This assertion is deliberately before JSON parsing: BASE must collect and
    // fail on the missing route's HTTP status, not a new-module import or parse error.
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toContain("application/json");
    const stats = JSON.parse(reply.body) as RuntimeStats;
    expectStats(stats);
    return stats;
  };
  return { url, send, runtime, seen, state, closeUpstream, closeFront };
}

function streamFixture() {
  const entered = deferred<{ res: ServerResponse; at: bigint }>();
  const closed = deferred<void>();
  const finished = deferred<void>();
  const state = { finished: false };
  const mount: ServeMount = {
    name: "runtime-metrics-stream-fixture",
    matches: ({ pathname }) => pathname === "/fixture/stream",
    access: () => "public",
    handle({ req, res }) {
      const at = process.hrtime.bigint();
      req.resume();
      res.once("close", () => closed.resolve(undefined));
      res.once("finish", () => { state.finished = true; finished.resolve(undefined); });
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first\n");
      entered.resolve({ res, at });
      // The handler returns with an open response. Only the test releases it.
    }
  };
  return { mount, entered, closed, finished, state };
}

describe("front runtime metrics over real HTTP", () => {
  it("includes stable operator metrics without process-local resource fields", async () => {
    const f = await serve();
    const health = await f.send("/health", "GET", { authorization: "" });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: "ok", worker: "ready", deployment: null });
    const retained = await f.send("/metrics", "GET", { accept: "application/json" });
    expect(retained.status).toBe(200);
    expect(JSON.parse(retained.body)).toEqual({
      omega_runs_retained: { succeeded: 0, failed: 0, waiting: 0, running: 0, paused: 0, interrupted: 0, cancelled: 0, queued: 0 },
      omega_run_queue_depth: 0, omega_run_errors_retained: 0,
      omega_run_lifecycle_seconds_count: 0, omega_run_lifecycle_seconds_sum: 0, omega_runs_pending: 0, omega_runs_running: 0, ...EMPTY_OPERATOR
    });
    expectOwnedHeaders(retained);
    const text = await f.send("/metrics", "GET", { accept: "application/json;q=0, text/plain" });
    expect(text.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(text.body).toContain("# TYPE omega_runs_retained gauge\n");
    expect(text.body).not.toContain("omega_process_");
    expect(text.body).toContain("# TYPE omega_http_requests_total counter\n");
    expect(text.body).toContain("# TYPE omega_model_calls_total counter\n");
    expect(f.seen).toEqual(["/studio/v1/runs/stats", "/studio/v1/runs/stats"]);
  });

  it("records provider call counts, latency, errors and token totals without exporting model text", async () => {
    const metrics = createRuntimeMetrics();
    const f = await serve({ runtimeMetrics: metrics });
    metrics.observeModelCall({ model: "anthropic:claude", turn: 0, startedAt: null, durationMs: 1500,
      usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 }, costUsd: null, toolCalls: [], content: null } as never);
    metrics.observeModelCall({ model: "anthropic:claude", turn: 1, startedAt: null, durationMs: null,
      usage: null, costUsd: null, toolCalls: [], content: null, status: "failed" } as never);
    const stats = await f.runtime();
    expect(stats.omega_model_calls_total).toEqual({ anthropic: 2 });
    expect(stats.omega_model_call_duration_seconds_count).toEqual({ anthropic: 1 });
    expect(stats.omega_model_call_duration_seconds_sum).toEqual({ anthropic: 1.5 });
    expect(stats.omega_model_errors_total).toEqual({ anthropic: { failed: 1 } });
    expect(stats.omega_model_input_tokens_total).toEqual({ anthropic: 4 });
    expect(stats.omega_model_output_tokens_total).toEqual({ anthropic: 3 });
    expect(stats.omega_model_tokens_total).toEqual({ anthropic: 7 });
    const text = (await f.send("/metrics/runtime", "GET", { accept: "text/plain" })).body;
    expect(text).toContain('omega_model_calls_total{provider="anthropic"} 2');
    expect(text).toContain('omega_model_errors_total{provider="anthropic",error_class="failed"} 1');
    expect(text).not.toContain("claude");
  });

  it("serves runtime metrics without snapshot reads even when the private backend is unavailable", async () => {
    const f = await serve();
    f.state.status = 503;
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual([]);
    const retained = await f.send("/metrics");
    expect(retained.status).toBe(502);
    expect(JSON.parse(retained.body)).toEqual({ error: { code: "metrics_unavailable", message: "Metrics snapshot is unavailable." } });
    expect(f.seen).toEqual(["/studio/v1/runs/stats"]);
    await f.closeUpstream();
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual(["/studio/v1/runs/stats"]);
  });

  it("reports actual front-process CPU seconds and memory bytes as finite flat JSON", async () => {
    const f = await serve();
    const actualMemoryUsage = process.memoryUsage.bind(process);
    const samples: ReturnType<typeof process.memoryUsage>[] = [];
    // A pass-through observer, not fabricated OS values. Memory is not monotonic
    // across GC, so matching the actual sampled tuple is safer than min/max bounds.
    const memorySpy = vi.spyOn(process, "memoryUsage").mockImplementation(() => {
      const sample = actualMemoryUsage();
      samples.push(sample);
      return sample;
    });
    try {
      let previous: RuntimeStats | undefined;
      for (let index = 0; index < 2; index++) {
        samples.length = 0;
        const before = process.cpuUsage();
        const stats = await f.runtime();
        const after = process.cpuUsage();
        expect(stats[USER]).toBeGreaterThanOrEqual(before.user / 1_000_000);
        expect(stats[USER]).toBeLessThanOrEqual(after.user / 1_000_000);
        expect(stats[SYSTEM]).toBeGreaterThanOrEqual(before.system / 1_000_000);
        expect(stats[SYSTEM]).toBeLessThanOrEqual(after.system / 1_000_000);
        expect(samples.some((sample) => sample.rss === stats[RSS] && sample.heapUsed === stats[HEAP_USED] && sample.heapTotal === stats[HEAP_TOTAL])).toBe(true);
        for (const name of [RSS, HEAP_USED, HEAP_TOTAL] as const) {
          expect(Number.isInteger(stats[name])).toBe(true);
          expect(stats[name]).toBeGreaterThan(0);
        }
        expect(stats[HEAP_USED]).toBeLessThanOrEqual(stats[HEAP_TOTAL]);
        if (previous !== undefined) {
          expect(stats[USER]).toBeGreaterThanOrEqual(previous[USER]);
          expect(stats[SYSTEM]).toBeGreaterThanOrEqual(previous[SYSTEM]);
        }
        expectHttp(stats, 0);
        previous = stats;
      }
    } finally { memorySpy.mockRestore(); }
    expect(f.seen).toEqual([]);
  });

  it("exports unlabelled Prometheus counters, memory gauges and a quantile-free duration summary", async () => {
    const f = await serve();
    const reply = await f.send("/metrics/runtime?format=prometheus");
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    expectOwnedHeaders(reply);
    const types = {
      [USER]: "counter", [SYSTEM]: "counter", [RSS]: "gauge", [HEAP_USED]: "gauge", [HEAP_TOTAL]: "gauge",
      omega_http_response_duration_seconds: "summary", [ABORTED]: "counter",
      [SUCCESS]: "counter", [ERROR]: "counter", [OTHER]: "counter"
    };
    const legacyBody = reply.body.split("\n").filter((line) => ![...RESOURCE_NAMES, ...OPERATOR_NAMES].some((name) =>
      line.startsWith(`${name} `) || line.startsWith(`${name}{`) || line.startsWith(`# HELP ${name} `) || line.startsWith(`# TYPE ${name} `))).join("\n");
    for (const [name, type] of Object.entries(types)) {
      expect(legacyBody).toContain(`# HELP ${name} `);
      expect(legacyBody).toContain(`# TYPE ${name} ${type}\n`);
    }
    expect(legacyBody.split("\n").filter((line) => line.startsWith("# TYPE ")).sort())
      .toEqual(Object.entries(types).map(([name, type]) => `# TYPE ${name} ${type}`).sort());
    const samples = legacyBody.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(samples.map((line) => line.split(" ")[0]).sort()).toEqual([...NAMES].sort());
    for (const line of samples) {
      expect(line).toMatch(/^omega_[a-z_]+ [0-9.eE+\-]+$/);
      const value = Number(line.split(" ")[1]);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(legacyBody).toContain(`${COUNT} 0\n`);
    expect(legacyBody).toContain(`${SUM} 0\n`);
    expect(legacyBody).toContain(`${ABORTED} 0\n`);
    expect(reply.body.endsWith("\n")).toBe(true);
    for (const forbidden of ["{", "}", "NaN", "Infinity", "/metrics", "omega_runs_retained"]) expect(legacyBody).not.toContain(forbidden);
    expectNoDetails(reply.body);
    expect(f.seen).toEqual([]);
  });

  it("selects JSON only for an explicit positive-quality application/json media type", async () => {
    const f = await serve();
    for (const accept of ["", "*/*", "application/*", "application/problem+json", "application/json;q=0, text/plain", "application/json;q=invalid"]) {
      const reply = await f.send("/metrics/runtime", "GET", { accept });
      expect(reply.status).toBe(200);
      expect(reply.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(reply.body).toContain(`# TYPE ${USER} counter\n`);
    }
    for (const accept of ["application/json", "text/plain, application/json; q=0.5", "APPLICATION/JSON; Q=1"]) {
      const reply = await f.send("/metrics/runtime", "GET", { accept });
      expect(reply.status).toBe(200);
      expect(reply.headers["content-type"]).toContain("application/json");
      expectStats(JSON.parse(reply.body) as RuntimeStats);
    }
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual([]);
  });

  it("requires the deployment token and rejects blocked origins without exposing runtime stats", async () => {
    const f = await serve();
    for (const authorization of ["", "Bearer wrong"]) {
      const reply = await f.send("/metrics/runtime", "GET", { authorization, origin: ORIGIN });
      expect(reply.status).toBe(401);
      expect(reply.headers["www-authenticate"]).toContain("Bearer");
      expect(reply.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expectOwnedHeaders(reply);
      expectNoDetails(reply.body);
      for (const name of NAMES) expect(reply.body).not.toContain(name);
    }
    const blocked = await f.send("/metrics/runtime", "GET", { origin: "https://blocked.example" });
    expect(blocked.status).toBe(403);
    expect(blocked.headers["access-control-allow-origin"]).toBeUndefined();
    expectOwnedHeaders(blocked);
    for (const name of NAMES) expect(blocked.body).not.toContain(name);
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual([]);
  });

  it.each([403, 404] as const)("enforces getMetrics metrics:read authority with redacted %s refusals", async (status) => {
    const asked: ServeAuthRequest[] = [];
    let allowed = false;
    const f = await serve({ auth: {
      "metrics:read": (identity) => {
        asked.push(identity);
        return allowed ? { allow: true } : { allow: false, status, reason: DETAIL };
      },
      "runs:search": () => { throw new Error("runtime metrics must not authorize a run listing"); }
    } });
    for (const method of ["GET", "HEAD"]) {
      const reply = await f.send("/metrics/runtime?format=prometheus", method, { origin: ORIGIN });
      expect(reply.status).toBe(status);
      expect(reply.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expectOwnedHeaders(reply);
      expectNoDetails(reply.body);
      for (const name of NAMES) expect(reply.body).not.toContain(name);
      if (method === "HEAD") expect(reply.body).toBe("");
    }
    expect(asked).toEqual(["GET", "HEAD"].map((method) => ({
      operationId: "getMetrics", resource: "metrics", action: "read", method,
      pathname: "/metrics/runtime", principal: { kind: "token" }
    })));
    allowed = true;
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual([]);
  });

  it("uses custom authentication identity and never falls back to a valid deployment token", async () => {
    const asked: ServeAuthRequest[] = [];
    const authenticated: string[] = [];
    let mode: "allow" | "deny" | "throw" = "allow";
    const principal = { kind: "user" as const, id: "fixture-metrics-reader", attributes: { role: "observer" } };
    const f = await serve({
      authenticate: ({ method, pathname }) => {
        authenticated.push(`${method} ${pathname}`);
        if (mode === "throw") throw new Error(DETAIL);
        return mode === "allow" ? principal : null;
      },
      auth: { "metrics:read": (identity) => { asked.push(identity); return { allow: true }; } }
    });
    for (const method of ["GET", "HEAD"]) {
      const reply = await f.send("/metrics/runtime", method, { authorization: "Bearer custom-fixture-identity" });
      expect(reply.status).toBe(200);
    }
    expect(asked).toEqual(["GET", "HEAD"].map((method) => ({
      operationId: "getMetrics", resource: "metrics", action: "read", method, pathname: "/metrics/runtime", principal
    })));
    for (const rejectedMode of ["deny", "throw"] as const) {
      mode = rejectedMode;
      const reply = await f.send("/metrics/runtime", "GET", { origin: ORIGIN });
      expect(reply.status).toBe(401);
      expect(reply.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expectOwnedHeaders(reply);
      expectNoDetails(reply.body);
      for (const name of NAMES) expect(reply.body).not.toContain(name);
    }
    expect(asked).toHaveLength(2);
    expect(authenticated).toEqual(["GET /metrics/runtime", "HEAD /metrics/runtime", "GET /metrics/runtime", "GET /metrics/runtime"]);
    mode = "allow";
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual([]);
  });

  it("redacts authorization hook exceptions instead of exposing provider errors or process stats", async () => {
    let fail = false;
    const f = await serve({ auth: { "metrics:read": () => {
      if (fail) throw new Error(DETAIL);
      return { allow: true };
    } } });
    expectHttp(await f.runtime(), 0);
    fail = true;
    const reply = await f.send("/metrics/runtime", "GET", { origin: ORIGIN });
    expect(reply.status).toBeGreaterThanOrEqual(500);
    expect(reply.status).toBeLessThan(600);
    expectOwnedHeaders(reply);
    expect(reply.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expectNoDetails(reply.body);
    for (const name of NAMES) expect(reply.body).not.toContain(name);
    expect(f.seen).toEqual([]);
  });

  it("preserves live HEAD metadata, CORS, no-store and nosniff during drain", async () => {
    const f = await serve();
    f.state.draining = true;
    for (const accept of ["text/plain", "application/json"]) {
      const full = await f.send("/metrics/runtime", "GET", { accept, origin: ORIGIN });
      expect(full.status).toBe(200);
      expect(full.headers["content-length"]).toBe(String(Buffer.byteLength(full.body)));
      const head = await f.send("/metrics/runtime", "HEAD", { accept, origin: ORIGIN });
      expect(head.status).toBe(200);
      expect(head.body).toBe("");
      expect(head.headers["content-type"]).toBe(full.headers["content-type"]);
      // A fresh process sample may have a different serialized length than GET.
      expect(String(head.headers["content-length"])).toMatch(/^[1-9][0-9]*$/);
      for (const reply of [full, head]) {
        expectOwnedHeaders(reply);
        expect(reply.headers["access-control-allow-origin"]).toBe(ORIGIN);
        expect(String(reply.headers.vary).toLowerCase()).toContain("origin");
        expect(String(reply.headers.vary).toLowerCase()).toContain("accept");
      }
    }
    const preflight = await f.send("/metrics/runtime", "OPTIONS", { authorization: "", origin: ORIGIN, "access-control-request-method": "GET" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual([]);
  });

  it("rejects unsupported runtime methods with 405 and Allow before reading the backend", async () => {
    const f = await serve();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const reply = await f.send("/metrics/runtime", method, { origin: ORIGIN });
      expect(reply.status).toBe(405);
      expect(reply.headers.allow).toBe("GET, HEAD");
      expect(reply.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expectOwnedHeaders(reply);
      expectNoDetails(reply.body);
      for (const name of NAMES) expect(reply.body).not.toContain(name);
    }
    expectHttp(await f.runtime(), 0);
    expect(f.seen).toEqual([]);
  });

  it("counts completed health responses and authentication, origin and action refusals", async () => {
    const f = await serve({ auth: { "runs:search": () => ({ allow: false, status: 403, reason: "fixture denial" }) } });
    expectHttp(await f.runtime(), 0);
    const cases: Array<{ pathname: string; method: string; headers: Record<string, string>; status: number }> = [
      { pathname: "/health", method: "GET", headers: { authorization: "" }, status: 200 },
      { pathname: "/health", method: "HEAD", headers: { authorization: "" }, status: 200 },
      { pathname: "/studio/v1/runs", method: "GET", headers: { authorization: "" }, status: 401 },
      { pathname: "/studio/v1/runs", method: "GET", headers: { origin: "https://blocked.example" }, status: 403 },
      { pathname: "/studio/v1/runs", method: "GET", headers: {}, status: 403 }
    ];
    let previousSum = 0;
    for (const [index, item] of cases.entries()) {
      expect((await f.send(item.pathname, item.method, item.headers)).status).toBe(item.status);
      const stats = await f.runtime();
      expectHttp(stats, index + 1);
      expect(stats[SUM]).toBeGreaterThan(previousSum);
      previousSum = stats[SUM];
    }
    expect(f.seen).toEqual([]);
  });

  it("excludes both exact metrics paths with queries and refusals but counts near-miss paths", async () => {
    let denied = false;
    const f = await serve({ auth: { "metrics:read": () => denied
      ? { allow: false, status: 404, reason: DETAIL } : { allow: true } } });
    expectHttp(await f.runtime(), 0);
    for (const pathname of ["/metrics", "/metrics/runtime"]) {
      for (const suffix of ["", "?format=prometheus"]) {
        for (const method of ["GET", "HEAD"]) expect((await f.send(`${pathname}${suffix}`, method)).status).toBe(200);
        expect((await f.send(`${pathname}${suffix}`, "GET", { authorization: "" })).status).toBe(401);
        expect((await f.send(`${pathname}${suffix}`, "GET", { origin: "https://blocked.example" })).status).toBe(403);
        expect((await f.send(`${pathname}${suffix}`, "POST")).status).toBe(405);
        denied = true;
        expect((await f.send(`${pathname}${suffix}`)).status).toBe(404);
        denied = false;
      }
    }
    for (let index = 0; index < 3; index++) expectHttp(await f.runtime(), 0);
    const nearMisses = ["/metrics/", "/metrics/runtime/", "/metrics/runtime-extra", "/metrics-extra"];
    for (const [index, pathname] of nearMisses.entries()) {
      expect((await f.send(`${pathname}?runId=${DETAIL}`)).status).toBe(404);
      expectHttp(await f.runtime(), index + 1);
    }
    const stats = await f.runtime();
    expect(stats[SUM]).toBeGreaterThan(0);
    expectNoDetails(JSON.stringify(stats));
  });

  it("isolates two front servers and resets HTTP meters on replacement without resetting process CPU", async () => {
    const first = await serve();
    const second = await serve();
    expectHttp(await first.runtime(), 0);
    expectHttp(await second.runtime(), 0);
    expect((await first.send("/health")).status).toBe(200);
    const firstStats = await first.runtime();
    expectHttp(firstStats, 1);
    expectHttp(await second.runtime(), 0);
    for (let index = 0; index < 2; index++) expect((await second.send("/health")).status).toBe(200);
    expectHttp(await second.runtime(), 2);
    expectHttp(await first.runtime(), 1);
    await first.closeFront();
    const before = process.cpuUsage();
    const replacement = await serve();
    const replacementStats = await replacement.runtime();
    expectHttp(replacementStats, 0);
    expect(replacementStats[USER]).toBeGreaterThanOrEqual(before.user / 1_000_000);
    expect(replacementStats[SYSTEM]).toBeGreaterThanOrEqual(before.system / 1_000_000);
    expect(replacementStats[USER]).toBeGreaterThanOrEqual(firstStats[USER]);
    expect(replacementStats[SYSTEM]).toBeGreaterThanOrEqual(firstStats[SYSTEM]);
    expectHttp(await second.runtime(), 2);
  });

  it("includes asynchronous authentication wait in request-to-finish duration", async () => {
    const authenticating = deferred<bigint>();
    const release = deferred<void>();
    const mount: ServeMount = {
      name: "runtime-metrics-auth-wait-fixture",
      matches: ({ pathname }) => pathname === "/fixture/authorized",
      access: () => "token",
      handle({ req, sendJson }) { req.resume(); sendJson(200, { ok: true }); }
    };
    const f = await serve({
      mounts: [mount, ...SERVE_MOUNTS],
      authenticate: async ({ pathname }) => {
        if (pathname === "/fixture/authorized") {
          authenticating.resolve(process.hrtime.bigint());
          await release.promise;
        }
        return { kind: "user", id: "fixture-duration-reader" };
      }
    });
    expectHttp(await f.runtime(), 0);
    const started = process.hrtime.bigint();
    const pending = f.send("/fixture/authorized");
    void pending.catch(() => {});
    const at = await authenticating.promise;
    try {
      expectHttp(await f.runtime(), 0);
      const beforeRelease = process.hrtime.bigint();
      release.resolve(undefined);
      expect((await pending).status).toBe(200);
      const ended = process.hrtime.bigint();
      const stats = await f.runtime();
      expectHttp(stats, 1);
      expect(stats[SUM]).toBeGreaterThanOrEqual(Number(beforeRelease - at) / 1_000_000_000);
      expect(stats[SUM]).toBeLessThanOrEqual(Number(ended - started) / 1_000_000_000);
    } finally {
      release.resolve(undefined);
      await pending.catch(() => {});
    }
  });

  it("times an open streamed response until finish using a monotonic clock, not headers or handler return", async () => {
    const stream = streamFixture();
    const f = await serve({ mounts: [stream.mount, ...SERVE_MOUNTS] });
    expectHttp(await f.runtime(), 0);
    // Freezing wall time catches Date.now-based durations without sleeps or a
    // fabricated monotonic clock; all elapsed bounds below use actual hrtime.
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(0);
    const started = process.hrtime.bigint();
    const pending = f.send("/fixture/stream");
    void pending.catch(() => {});
    const { res, at } = await stream.entered.promise;
    try {
      expectHttp(await f.runtime(), 0);
      expectHttp(await f.runtime(), 0);
      expect(stream.state.finished).toBe(false);
      const beforeRelease = process.hrtime.bigint();
      res.end("last\n");
      const reply = await pending;
      const ended = process.hrtime.bigint();
      await stream.finished.promise;
      expect(reply.status).toBe(200);
      expect(reply.body).toBe("first\nlast\n");
      const stats = await f.runtime();
      expectHttp(stats, 1);
      expect(stats[SUM]).toBeGreaterThanOrEqual(Number(beforeRelease - at) / 1_000_000_000);
      expect(stats[SUM]).toBeLessThanOrEqual(Number(ended - started) / 1_000_000_000);
      // The normal close following finish must not count as an abort or completion twice.
      await stream.closed.promise;
      const again = await f.runtime();
      expectHttp(again, 1);
      expect(again[SUM]).toBe(stats[SUM]);
    } finally {
      wallClock.mockRestore();
      res.destroy();
      await pending.catch(() => {});
    }
  });

  it("counts an aborted stream once and never includes it in completed count or duration", async () => {
    const stream = streamFixture();
    const f = await serve({ mounts: [stream.mount, ...SERVE_MOUNTS] });
    const peer = await serve();
    expectHttp(await f.runtime(), 0);
    expectHttp(await peer.runtime(), 0);
    const client = get(`${f.url}/fixture/stream`, { agent: false });
    client.on("error", () => {});
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      client.once("response", resolve);
      client.once("error", reject);
    });
    response.on("error", () => {});
    response.resume();
    const { res } = await stream.entered.promise;
    try {
      expect(response.statusCode).toBe(200);
      expectHttp(await f.runtime(), 0);
      response.destroy();
      client.destroy();
      await stream.closed.promise;
      expect(stream.state.finished).toBe(false);
      expectHttp(await f.runtime(), 0, 1);
      expectHttp(await peer.runtime(), 0);
      response.destroy();
      client.destroy();
      res.destroy();
      expectHttp(await f.runtime(), 0, 1);
      expect((await f.send("/health")).status).toBe(200);
      const stats = await f.runtime();
      expectHttp(stats, 1, 1);
      expect(stats[SUM]).toBeGreaterThan(0);
    } finally {
      response.destroy();
      client.destroy();
      res.destroy();
    }
  });
});
