import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { otelLogsStats } from "@omega/core";
import type { StudioModelCall } from "@omega/studio-protocol";

export interface RuntimeMetricsOptions {
  readonly worker?: () => { readonly state: string; readonly generation: number; readonly inFlight: number };
  /** Current run activity, when this process owns the Studio scheduler. */
  readonly activity?: () => { readonly running: number; readonly queued: number };
  /** This process's cgroup v2 directory (tests). Default: resolved from cgroupSelfFile under cgroupMount. */
  readonly cgroupRoot?: string;
  /** Default /proc/self/cgroup; only its unified "0::/path" line is used, so cgroup v1 reports nothing. */
  readonly cgroupSelfFile?: string;
  /** Default /sys/fs/cgroup. */
  readonly cgroupMount?: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
}

function unsigned(value: string | undefined): number | undefined {
  return value !== undefined && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

// The mount root is the host's root cgroup outside a container: always read this process's own directory.
function ownCgroup(options: RuntimeMetricsOptions): string | undefined {
  if (options.cgroupRoot !== undefined) return options.cgroupRoot;
  let self: string;
  try { self = readFileSync(options.cgroupSelfFile ?? "/proc/self/cgroup", "utf8"); } catch { return undefined; }
  const own = self.split("\n").find((line) => line.startsWith("0::"))?.slice(3);
  if (own === undefined || !own.startsWith("/") || own.split("/").includes("..")) return undefined;
  const dir = join(options.cgroupMount ?? "/sys/fs/cgroup", own);
  // Only non-root cgroups have cgroup.type: a namespaced container's "0::/" has it, the host's root cgroup does not.
  try { readFileSync(join(dir, "cgroup.type"), "utf8"); } catch { return undefined; }
  return dir;
}

function containerMetrics(root: string | undefined) {
  const read = (name: string): string | undefined => {
    if (root === undefined) return undefined;
    try { return readFileSync(join(root, name), "utf8").trim(); } catch { return undefined; }
  };
  const cpu = (read("cpu.max") ?? "").split(/\s+/);
  const quota = unsigned(cpu[0]);
  const period = unsigned(cpu[1]);
  const rows = (read("cpu.stat") ?? "").split("\n").map((line) => line.trim().split(/\s+/));
  const valid = rows.every((row) => row.length === 2 && unsigned(row[1]) !== undefined)
    && new Set(rows.map(([key]) => key)).size === rows.length;
  const seconds = (name: string): number | undefined => {
    const value = valid ? unsigned(rows.find(([key]) => key === name)?.[1]) : undefined;
    return value === undefined ? undefined : value / 1_000_000;
  };
  const values = {
    omega_container_memory_limit_bytes: unsigned(read("memory.max")),
    omega_container_memory_usage_bytes: unsigned(read("memory.current")),
    omega_container_cpu_quota_cores: cpu.length === 2 && quota !== undefined && quota > 0 && period !== undefined && period > 0 ? quota / period : undefined,
    omega_container_cpu_usage_seconds_total: seconds("usage_usec"),
    omega_container_cpu_throttled_seconds_total: seconds("throttled_usec")
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<Record<keyof typeof values, number>>;
}

type ModelTally = {
  calls: number;
  durationCount: number;
  durationSum: number;
  errors: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
};

function newModelTally(): ModelTally {
  return { calls: 0, durationCount: 0, durationSum: 0, errors: {}, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
}

function modelProvider(call: StudioModelCall): string {
  const configured = call.appliedDefaults?.provider;
  if (typeof configured === "string" && configured !== "") return configured;
  const separator = call.model.indexOf(":");
  return separator > 0 ? call.model.slice(0, separator) : "unknown";
}

function modelErrorClass(call: StudioModelCall): string | undefined {
  if (call.status === "failed") return "failed";
  if (call.refused !== undefined) return "refused";
  return undefined;
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function modelSnapshot(models: ReadonlyMap<string, ModelTally>) {
  const rows = [...models];
  return {
    omega_model_calls_total: Object.fromEntries(rows.map(([provider, value]) => [provider, value.calls])),
    omega_model_call_duration_seconds_count: Object.fromEntries(rows.map(([provider, value]) => [provider, value.durationCount])),
    omega_model_call_duration_seconds_sum: Object.fromEntries(rows.map(([provider, value]) => [provider, value.durationSum])),
    omega_model_errors_total: Object.fromEntries(rows.map(([provider, value]) => [provider, value.errors])),
    omega_model_input_tokens_total: Object.fromEntries(rows.map(([provider, value]) => [provider, value.inputTokens])),
    omega_model_output_tokens_total: Object.fromEntries(rows.map(([provider, value]) => [provider, value.outputTokens])),
    omega_model_reasoning_tokens_total: Object.fromEntries(rows.map(([provider, value]) => [provider, value.reasoningTokens])),
    omega_model_tokens_total: Object.fromEntries(rows.map(([provider, value]) => [provider, value.totalTokens]))
  };
}

export function createRuntimeMetrics(options: RuntimeMetricsOptions = {}) {
  const instance = Array.from((options.env ?? process.env).OMEGA_INSTANCE_ID || hostname()).slice(0, 128).join("");
  let count = 0;
  let seconds = 0;
  let aborted = 0;
  let success = 0;
  let error = 0;
  let other = 0;
  let exportFailures = 0;
  let requestsTotal = 0;
  let requestsInFlight = 0;
  const models = new Map<string, ModelTally>();
  return {
    exportFailed(): void { exportFailures++; },
    observeModelCall(call: StudioModelCall): void {
      const provider = modelProvider(call);
      const tally = models.get(provider) ?? newModelTally();
      models.set(provider, tally);
      tally.calls++;
      if (finiteNonnegative(call.durationMs)) {
        tally.durationCount++;
        tally.durationSum += call.durationMs / 1000;
      }
      const errorClass = modelErrorClass(call);
      if (errorClass !== undefined) tally.errors[errorClass] = (tally.errors[errorClass] ?? 0) + 1;
      const usage = call.usage;
      if (usage !== null) {
        const input = finiteNonnegative(usage.inputTokens) ? usage.inputTokens : 0;
        const output = finiteNonnegative(usage.outputTokens) ? usage.outputTokens : 0;
        const reasoning = finiteNonnegative(usage.reasoningTokens) ? usage.reasoningTokens : 0;
        const total = finiteNonnegative(usage.totalTokens) ? usage.totalTokens : input + output + reasoning;
        tally.inputTokens += input;
        tally.outputTokens += output;
        tally.reasoningTokens += reasoning;
        tally.totalTokens += total;
      }
    },
    observe(req: IncomingMessage, res: ServerResponse): void {
      let pathname: string | undefined;
      const url = Object.hasOwn(req, "url") ? req.url : undefined;
      try { pathname = new URL(url ?? "/", "http://agent-server.invalid").pathname; } catch { /* Invalid requests still count. */ }
      if (pathname === "/metrics" || pathname === "/metrics/runtime") return;
      requestsTotal++;
      requestsInFlight++;
      const started = process.hrtime.bigint();
      let committedStatus: number | undefined;
      const originalWriteHead = res.writeHead;
      const observedWriteHead = new Proxy(originalWriteHead, {
        apply(target, receiver, args) {
          const result = Reflect.apply(target, receiver, args);
          if (receiver === res && committedStatus === undefined && res.headersSent) committedStatus = res.statusCode;
          return result;
        }
      });
      res.writeHead = observedWriteHead;
      const restoreWriteHead = () => { if (res.writeHead === observedWriteHead) res.writeHead = originalWriteHead; };
      let settled = false;
      const release = () => { requestsInFlight = Math.max(0, requestsInFlight - 1); };
      res.once("finish", () => {
        if (settled) return;
        settled = true;
        restoreWriteHead();
        release();
        count++;
        seconds += Number(process.hrtime.bigint() - started) / 1_000_000_000;
        const status = committedStatus ?? res.statusCode;
        if (status >= 200 && status < 400) success++;
        else if (status >= 400 && status < 600) error++;
        else other++;
      });
      res.once("close", () => {
        restoreWriteHead();
        if (!settled) { settled = true; release(); aborted++; }
      });
    },
    snapshot() {
      const cpu = process.cpuUsage();
      const memory = process.memoryUsage();
      const worker = options.worker?.();
      const logs = otelLogsStats();
      const activity = options.activity?.();
      return {
        omega_process_cpu_user_seconds_total: cpu.user / 1_000_000,
        omega_process_cpu_system_seconds_total: cpu.system / 1_000_000,
        omega_process_resident_memory_bytes: memory.rss,
        omega_otel_logs_exported_total: logs.exported,
        omega_otel_logs_dropped_total: logs.dropped,
        omega_process_heap_used_bytes: memory.heapUsed,
        omega_process_heap_total_bytes: memory.heapTotal,
        omega_http_response_duration_seconds_count: count,
        omega_http_response_duration_seconds_sum: seconds,
        omega_http_responses_aborted_total: aborted,
        omega_http_responses_success_total: success,
        omega_http_responses_error_total: error,
        omega_http_responses_other_total: other,
        omega_http_requests_total: requestsTotal,
        omega_http_requests_in_flight: requestsInFlight,
        ...(activity === undefined ? {} : { omega_runs_in_flight: activity.running, omega_runs_queued: activity.queued }),
        ...modelSnapshot(models),
        ...(exportFailures === 0 ? {} : { omega_metrics_export_failures_total: exportFailures }),
        ...(worker === undefined ? {} : { omega_worker_up: worker.state === "ready" ? 1 : 0,
          omega_worker_starts_total: worker.generation, omega_worker_runs_in_flight: worker.inFlight }),
        ...containerMetrics(ownCgroup(options)),
        omega_instance_info: { instance }
      };
    }
  };
}

export type RuntimeMetrics = ReturnType<typeof createRuntimeMetrics>;
export type RuntimeMetricsSnapshot = ReturnType<RuntimeMetrics["snapshot"]>;

export function operatorMetricsSnapshot(snapshot: RuntimeMetricsSnapshot) {
  return {
    omega_http_requests_total: snapshot.omega_http_requests_total,
    omega_http_requests_in_flight: snapshot.omega_http_requests_in_flight,
    ...(snapshot.omega_runs_in_flight === undefined ? {} : { omega_runs_in_flight: snapshot.omega_runs_in_flight }),
    ...(snapshot.omega_runs_queued === undefined ? {} : { omega_runs_queued: snapshot.omega_runs_queued }),
    omega_model_calls_total: snapshot.omega_model_calls_total,
    omega_model_call_duration_seconds_count: snapshot.omega_model_call_duration_seconds_count,
    omega_model_call_duration_seconds_sum: snapshot.omega_model_call_duration_seconds_sum,
    omega_model_errors_total: snapshot.omega_model_errors_total,
    omega_model_input_tokens_total: snapshot.omega_model_input_tokens_total,
    omega_model_output_tokens_total: snapshot.omega_model_output_tokens_total,
    omega_model_reasoning_tokens_total: snapshot.omega_model_reasoning_tokens_total,
    omega_model_tokens_total: snapshot.omega_model_tokens_total
  };
}

export const HELP = {
  omega_process_cpu_user_seconds_total: ["counter", "Cumulative user-mode CPU seconds for the front Node process, not its child workers."],
  omega_otel_logs_exported_total: ["counter", "Structured OTLP log records acknowledged by the process's collector."],
  omega_otel_logs_dropped_total: ["counter", "Structured OTLP log records dropped after log delivery failed."],
  omega_process_cpu_system_seconds_total: ["counter", "Cumulative kernel-mode CPU seconds for the front Node process, not its child workers."],
  omega_process_resident_memory_bytes: ["gauge", "Current front-process resident memory in bytes, not container memory."],
  omega_process_heap_used_bytes: ["gauge", "Current front-process V8 heap usage in bytes."],
  omega_process_heap_total_bytes: ["gauge", "Current front-process V8 heap allocation in bytes."],
  omega_http_responses_aborted_total: ["counter", "Responses closed before completion on this front-server instance; excludes metrics scrapes."],
  omega_http_responses_success_total: ["counter", "Completed responses with committed HTTP status 200-399 on this front-server instance; excludes metrics scrapes."],
  omega_http_responses_error_total: ["counter", "Completed responses with committed HTTP status 400-599 on this front-server instance; excludes metrics scrapes."],
  omega_http_responses_other_total: ["counter", "Completed responses with committed HTTP status outside 200-599 on this front-server instance; excludes metrics scrapes."]
} as const;

export const RESOURCE_HELP = {
  omega_metrics_export_failures_total: ["counter", "Failed runtime metrics export attempts for this front-server instance; absent until the first failure."],
  omega_worker_up: ["gauge", "Whether this front server's Studio worker is ready (1), otherwise 0."],
  omega_worker_starts_total: ["counter", "Worker generation for this front server; starts including the first."],
  omega_worker_runs_in_flight: ["gauge", "Current runs in flight in this front server's Studio worker."],
  omega_container_memory_limit_bytes: ["gauge", "Container cgroup v2 memory.max limit in bytes; absent when unlimited or unavailable."],
  omega_container_memory_usage_bytes: ["gauge", "Current container cgroup v2 memory.current usage in bytes."],
  omega_container_cpu_quota_cores: ["gauge", "Container cgroup v2 cpu.max quota divided by period in cores; absent when unlimited or unavailable."],
  omega_container_cpu_usage_seconds_total: ["counter", "Cumulative container cgroup v2 CPU usage in seconds, including front process and worker when in this cgroup."],
  omega_container_cpu_throttled_seconds_total: ["counter", "Cumulative container cgroup v2 CPU throttled time in seconds."]
} as const;

export const OPERATOR_HELP = {
  omega_http_requests_total: ["counter", "HTTP requests accepted by this front-server instance; excludes metrics scrapes."],
  omega_http_requests_in_flight: ["gauge", "HTTP requests currently being handled by this front-server instance; excludes metrics scrapes."],
  omega_runs_in_flight: ["gauge", "Runs currently executing or starting on this server."],
  omega_runs_queued: ["gauge", "Runs accepted by this server and waiting for an execution slot."]
} as const;

export const MODEL_HELP = {
  omega_model_calls_total: ["counter", "Settled model calls by provider on this server; failed calls are included."],
  omega_model_call_duration_seconds: ["summary", "Reported model call latency in seconds by provider; calls without a duration are excluded."],
  omega_model_errors_total: ["counter", "Model call errors by provider and stable error class; no error text is exported."],
  omega_model_input_tokens_total: ["counter", "Input tokens reported by models, by provider."],
  omega_model_output_tokens_total: ["counter", "Output tokens reported by models, by provider."],
  omega_model_reasoning_tokens_total: ["counter", "Reasoning tokens reported by models, by provider."],
  omega_model_tokens_total: ["counter", "Total tokens reported or derived from model usage, by provider."]
} as const;

export const DURATION_HELP = "Completed front HTTP response duration in seconds; includes streaming and auth wait, excludes aborted responses and metrics scrapes; not execution latency.";

function label(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function operatorMetricsText(snapshot: RuntimeMetricsSnapshot): string {
  const lines: string[] = [];
  for (const name of Object.keys(OPERATOR_HELP) as Array<keyof typeof OPERATOR_HELP>) {
    const [type, help] = OPERATOR_HELP[name];
    const value = snapshot[name];
    if (value === undefined) continue;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${value}`);
  }
  const modelRows = (name: keyof Pick<RuntimeMetricsSnapshot, "omega_model_calls_total" | "omega_model_input_tokens_total" | "omega_model_output_tokens_total" | "omega_model_reasoning_tokens_total" | "omega_model_tokens_total">) =>
    Object.entries(snapshot[name]).map(([provider, value]) => `${name}{provider="${label(provider)}"} ${value}`);
  for (const name of ["omega_model_calls_total", "omega_model_input_tokens_total", "omega_model_output_tokens_total", "omega_model_reasoning_tokens_total", "omega_model_tokens_total"] as const) {
    const [type, help] = MODEL_HELP[name];
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...modelRows(name));
  }
  lines.push(`# HELP omega_model_call_duration_seconds ${MODEL_HELP.omega_model_call_duration_seconds[1]}`, "# TYPE omega_model_call_duration_seconds summary");
  for (const provider of Object.keys(snapshot.omega_model_call_duration_seconds_count)) {
    const escaped = label(provider);
    lines.push(`omega_model_call_duration_seconds_count{provider="${escaped}"} ${snapshot.omega_model_call_duration_seconds_count[provider]}`,
      `omega_model_call_duration_seconds_sum{provider="${escaped}"} ${snapshot.omega_model_call_duration_seconds_sum[provider]}`);
  }
  lines.push(`# HELP omega_model_errors_total ${MODEL_HELP.omega_model_errors_total[1]}`, "# TYPE omega_model_errors_total counter");
  for (const [provider, errors] of Object.entries(snapshot.omega_model_errors_total)) {
    for (const [errorClass, value] of Object.entries(errors)) {
      lines.push(`omega_model_errors_total{provider="${label(provider)}",error_class="${label(errorClass)}"} ${value}`);
    }
  }
  return lines.join("\n");
}

export function runtimeMetricsText(snapshot: RuntimeMetricsSnapshot): string {
  const lines: string[] = [];
  for (const name of Object.keys(HELP) as Array<keyof typeof HELP>) {
    const [type, help] = HELP[name];
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${snapshot[name]}`);
  }
  lines.push(`# HELP omega_http_response_duration_seconds ${DURATION_HELP}`,
    "# TYPE omega_http_response_duration_seconds summary",
    `omega_http_response_duration_seconds_count ${snapshot.omega_http_response_duration_seconds_count}`,
    `omega_http_response_duration_seconds_sum ${snapshot.omega_http_response_duration_seconds_sum}`);
  for (const name of Object.keys(RESOURCE_HELP) as Array<keyof typeof RESOURCE_HELP>) {
    const value = snapshot[name];
    if (value === undefined) continue;
    const [type, help] = RESOURCE_HELP[name];
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${value}`);
  }
  lines.push(operatorMetricsText(snapshot));
  const instance = snapshot.omega_instance_info.instance.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  lines.push("# HELP omega_instance_info Replica identifier for this front-server instance.", "# TYPE omega_instance_info gauge",
    `omega_instance_info{instance="${instance}"} 1`);
  return lines.join("\n") + "\n";
}
