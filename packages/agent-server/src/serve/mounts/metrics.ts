// Run counts and worker capacity from Studio's run stats, and process-local meters. No per-run data leaves this mount.
// The answer Studio gives (and so what this mount reads and exports) is fixed-size at any history size; Studio still lists the
// authorized runs in process to count them on each scrape, so its CPU and memory per scrape grow with the retained runs.
import { get, type ClientRequest, type IncomingMessage } from "node:http";
import { parseStudioRunStats, STUDIO_RUN_STATS_STATUSES, type StudioRunStats } from "@omega/studio-protocol";
import type { ServeMount, ServeMountContext } from "./types.js";
import { operatorMetricsSnapshot, operatorMetricsText, runtimeMetricsText, type RuntimeMetricsSnapshot } from "../runtime-metrics.js";

const STATUSES = STUDIO_RUN_STATS_STATUSES;
// The stats answer is fixed-size (a few hundred bytes); anything near this is not it.
const MAX_BYTES = 64 * 1024;
const WAIT_MS = 5000;
const HELP = {
  omega_runs_retained: "Retained runs in the current snapshot by status (not lifetime totals).",
  omega_run_queue_depth: "Retained runs whose current status is queued.",
  omega_run_errors_retained: "Retained runs whose current status is failed (not lifetime errors).",
  omega_run_lifecycle_seconds_count: "Retained succeeded, failed or cancelled runs with a valid lifecycle interval.",
  omega_run_lifecycle_seconds_sum: "Sum of retained terminal createdAt-to-updatedAt lifecycle seconds, including queueing and pauses; not execution latency.",
  omega_runs_pending: "Runs waiting to start (status queued).",
  omega_runs_running: "Runs executing (status running).",
  omega_workers_max: "Most runs this server executes at once (--max-concurrent-runs); absent when unlimited.",
  omega_workers_active: "Runs executing or starting on this server now.",
  omega_workers_available: "Run slots free now (max minus active, at least 0); absent when unlimited."
} as const;

/**
 * The retained-run gauges: the eight statuses every scrape shows, zeros included, and `refused` when a run has it. A server older than
 * the refused status sends no such count, which the stats reader takes as 0; a scrape then shows the same eight labels.
 */
function retainedOf(runs: StudioRunStats["runs"]): Partial<StudioRunStats["runs"]> {
  if (runs.refused !== 0) return runs;
  const { refused: _none, ...eight } = runs;
  return eight;
}

/** The metrics of one scrape, in the JSON answer's shape. */
function metricsOf(stats: StudioRunStats, runtime?: RuntimeMetricsSnapshot) {
  return { omega_runs_retained: retainedOf(stats.runs), omega_run_queue_depth: stats.runs.queued, omega_run_errors_retained: stats.runs.failed,
    omega_run_lifecycle_seconds_count: stats.lifecycle.count, omega_run_lifecycle_seconds_sum: stats.lifecycle.sumSeconds,
    omega_runs_pending: stats.queue.pending, omega_runs_running: stats.queue.running,
    ...(stats.workers === undefined ? {} : { omega_workers: stats.workers }),
    ...(runtime === undefined ? {} : operatorMetricsSnapshot(runtime)) };
}
type Snapshot = ReturnType<typeof metricsOf>;

async function readSnapshot(c: ServeMountContext): Promise<Snapshot> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, WAIT_MS);
  c.res.once("close", abort);
  let request: ClientRequest | undefined;
  try {
    if (c.res.destroyed) throw new Error("Client closed");
    // Fixed private backend and path: no inbound host, query, credentials or redirects.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      request = get({ host: c.upstream.host, port: c.upstream.port, path: "/studio/v1/runs/stats", signal: controller.signal,
        headers: { authorization: `Bearer ${c.upstream.token}`, accept: "application/json" } }, resolve);
      request.once("error", reject);
    });
    if (response.statusCode !== 200 || Number(response.headers["content-length"] ?? 0) > MAX_BYTES) throw new Error("Unavailable snapshot");
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_BYTES) throw new Error("Snapshot too large");
      chunks.push(bytes);
    }
    const runtime = c.runtimeMetrics?.();
    return metricsOf(parseStudioRunStats(JSON.parse(Buffer.concat(chunks, size).toString("utf8"))), runtime);
  } finally {
    clearTimeout(timer);
    c.res.off("close", abort);
    request?.destroy();
  }
}

function prometheus(snapshot: Snapshot): string {
  const lines: string[] = [];
  const workers = Object.hasOwn(snapshot, "omega_workers") ? snapshot.omega_workers : undefined;
  const worker = { omega_workers_max: workers?.max, omega_workers_active: workers?.active, omega_workers_available: workers?.available };
  for (const name of Object.keys(HELP) as Array<keyof typeof HELP>) {
    // An unlimited server has no max or available worker count: those gauges are left out, never faked.
    if (name.startsWith("omega_workers_") && (worker[name as keyof typeof worker] ?? null) === null) continue;
    lines.push(`# HELP ${name} ${HELP[name]}`, `# TYPE ${name} gauge`);
    if (name === "omega_runs_retained") {
      for (const status of STATUSES) {
        const value = snapshot[name][status];
        if (value !== undefined) lines.push(`${name}{status="${status}"} ${value}`);
      }
    } else if (name.startsWith("omega_workers_")) lines.push(`${name} ${worker[name as keyof typeof worker]}`);
    else lines.push(`${name} ${snapshot[name as Exclude<keyof typeof HELP, keyof typeof worker | "omega_runs_retained">]}`);
  }
  if (Object.hasOwn(snapshot, "omega_http_requests_total")) lines.push(operatorMetricsText(snapshot as unknown as RuntimeMetricsSnapshot));
  return lines.join("\n") + "\n";
}

/**
 * `?format=json|prometheus` (LangGraph's): the only query parameter read. Every other parameter is ignored, as LangGraph's
 * does, so a Prometheus scrape config's `params` or a cache-buster keeps working. A repeated, empty or other `format` is refused.
 */
function formatOf(url: string | undefined): "json" | "prometheus" | undefined | "invalid" {
  const params = new URL(url ?? "/", "http://metrics.invalid").searchParams;
  if (!params.has("format")) return undefined;
  const formats = params.getAll("format");
  const format = formats[0];
  return formats.length === 1 && (format === "json" || format === "prometheus") ? format : "invalid";
}

function wantsJson(accept: string): boolean {
  return accept.split(",").some((part) => {
    const [type, ...parameters] = part.toLowerCase().split(";").map((item) => item.trim());
    const quality = parameters.find((item) => item.startsWith("q="));
    return type === "application/json" && (quality === undefined || Number(quality.slice(2)) > 0);
  });
}

export const metricsMount: ServeMount = {
  name: "metrics",
  matches: ({ pathname }) => pathname === "/metrics" || pathname === "/metrics/runtime",
  access: () => "token",
  async handle(c) {
    c.req.resume();
    const headers = { ...c.cors, vary: [c.cors.vary, "accept"].filter(Boolean).join(", ") };
    if (c.method !== "GET" && c.method !== "HEAD") {
      c.sendError(405, "method_not_allowed", "Metrics supports GET and HEAD only.", { ...headers, allow: "GET, HEAD" });
      return;
    }
    try {
      const denied = await c.authorizeAction({ operationId: "getMetrics", resource: "metrics", action: "read" });
      if (denied !== undefined) {
        c.sendError(denied, denied === 404 ? "not_found" : "forbidden", "Metrics access denied.", headers);
        return;
      }
      const format = formatOf(Object.hasOwn(c.req, "url") ? c.req.url : undefined);
      if (format === "invalid") {
        c.sendError(400, "invalid_request", "format must be json or prometheus.", headers);
        return;
      }
      const json = format === undefined ? wantsJson(c.req.headers.accept ?? "") : format === "json";
      if (c.pathname === "/metrics/runtime") {
        if (c.res.destroyed) return;
        const snapshot = c.runtimeMetrics?.();
        if (snapshot === undefined) throw new Error("Runtime metrics unavailable");
        if (json) c.sendJson(200, snapshot, c.method === "HEAD", headers);
        else {
          const body = runtimeMetricsText(snapshot);
          c.res.writeHead(200, { ...headers, "cache-control": "no-store", "x-content-type-options": "nosniff",
            "content-type": "text/plain; version=0.0.4; charset=utf-8", "content-length": String(Buffer.byteLength(body)) });
          c.res.end(c.method === "HEAD" ? undefined : body);
        }
        return;
      }
      // Draining permits this read; never create, resume or otherwise start work.
      const snapshot = await readSnapshot(c);
      if (c.res.destroyed) return;
      if (json) c.sendJson(200, snapshot, c.method === "HEAD", headers);
      else {
        const body = prometheus(snapshot);
        c.res.writeHead(200, { ...headers, "cache-control": "no-store", "x-content-type-options": "nosniff",
          "content-type": "text/plain; version=0.0.4; charset=utf-8", "content-length": String(Buffer.byteLength(body)) });
        c.res.end(c.method === "HEAD" ? undefined : body);
      }
    } catch {
      if (!c.res.destroyed && !c.res.headersSent) c.sendError(502, "metrics_unavailable", "Metrics snapshot is unavailable.", headers);
    }
  }
};
