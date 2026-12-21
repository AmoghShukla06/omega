# Export traces and runtime metrics
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/export-traces-and-metrics.ts applies-to=sdk -->

Send a deployed agent's run traces, structured logs and front-server runtime readings to your own OpenTelemetry receiver.

## When to use

- **You already collect OpenTelemetry** and want Omega's run spans beside your other services.
- **You need replica-level CPU, memory, worker and HTTP readings** pushed, not scraped.
- **You need a standard log stream** beside traces, with run, trace and session correlation.
- **Your backend is Datadog.** Send to a Datadog Agent or an OpenTelemetry Collector; Omega has no Datadog API client.

## When not to use

- **Prometheus already pulls `/metrics/runtime`** and you need no push. The paths are independent.
- **You need retained-run summaries.** Those come from `/metrics`, not this export.

## Before you start

- A built checkout for the example: [Installation](../../get-started/installation.md).
- An agent served by `startAgentServer` or `omega serve`, and a receiver reachable from both the front server and its project worker.
- An OTLP/HTTP receiver: JSON for metrics, and JSON or protobuf for traces. Keep collector authentication in your deployment's secret configuration, not in source control or printed command arguments.
- A non-sensitive service name, and a distinct non-sensitive instance id for each front-server replica.

## Steps

<!-- steps -->
### Choose the collector addresses

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to the receiver's base URL, such as `http://127.0.0.1:4318`; Omega appends `/v1/traces`, `/v1/logs` and `/v1/metrics`. A container's loopback address is its own, not the host's. For separate receivers, use the per-signal endpoint URLs in [Configuration](#configuration).

### Enable run traces

Keep the app's default trace sink and automatic tracing, as `createOmega()` does in the example; an in-memory-only sink does not export. The server passes its environment to the project worker, which records the run's events.

### Enable structured logs

Set `OTEL_LOGS_EXPORTER=otlp` to send one structured OTLP log record per trace event. Logs are independent of trace sampling and include a redacted message, `INFO`/`WARN`/`ERROR` severity, run and trace ids, and a session id when the run has one. Use `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` for a separate receiver; otherwise the common endpoint gets `/v1/logs`.

### Enable runtime metrics separately

Set `OTEL_METRICS_EXPORTER=otlp`, or include `otlp` in a comma-separated list; without it, metrics stay off even with a trace endpoint. With the API, pass the settings in `startAgentServer`'s `env`, which replaces `process.env` rather than adding to it.

### Run the loopback example

From the built checkout's root:

<!-- verified-by: examples/docs/how-to/deploy/export-traces-and-metrics.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/export-traces-and-metrics.ts
```

It starts a local receiver, serves a temporary tool-only workflow and submits one run through `/studio/v1/runs`, with a dummy collector credential and no model key.

It prints one JSON line, pretty-printed here; `runId`, `metrics.exports` and `omega_container_*` names vary per run and host:

```text
{
  "runId": "workflow_run_1bcbbb7d-45a8-4819-8102-5e0d53666663",
  "status": "succeeded",
  "traces": {
    "path": "/v1/traces",
    "exports": 1,
    "allJson": true,
    "headersValid": true,
    "serviceNames": [
      "docs-otel-agent"
    ],
    "spanNames": [
      "execute_tool telemetry_echo",
      "workflow.checkpointed"
    ],
    "runIds": [
      "workflow_run_1bcbbb7d-45a8-4819-8102-5e0d53666663"
    ],
    "completedToolSpans": 1,
    "modelSpans": 0
  },
  "metrics": {
    "path": "/v1/metrics",
    "exports": 3,
    "allJson": true,
    "headersValid": true,
    "shutdownExport": true,
    "serviceNames": [
      "docs-otel-agent"
    ],
    "instanceIds": [
      "docs-otel-instance"
    ],
    "names": [
      "omega_container_cpu_usage_seconds_total",
      "omega_container_memory_usage_bytes",
      "omega_http_response_duration_seconds",
      "omega_http_responses_aborted_total",
      "omega_http_responses_error_total",
      "omega_http_responses_other_total",
      "omega_http_responses_success_total",
      "omega_process_cpu_system_seconds_total",
      "omega_process_cpu_user_seconds_total",
      "omega_process_heap_total_bytes",
      "omega_process_heap_used_bytes",
      "omega_process_resident_memory_bytes",
      "omega_worker_runs_in_flight",
      "omega_worker_starts_total",
      "omega_worker_up"
    ],
    "successfulResponses": 1,
    "cumulative": true
  }
}
```

`exports` counts the receiver's POSTs; `modelSpans` is 0 because the workflow calls no model; `shutdownExport` is true when closing the server sent one more POST.

### Let exports finish before shutdown

Workflow completion does not trigger the agent-run flush, so the example waits for the idle flush before closing the server, which then sends one final metrics export. For a sink you own in-process, await `OtelEgressSink.flush()` before `close()`; `close()` alone drops buffered events.
<!-- /steps -->

<details><summary>Source</summary>

The runtime selects the default sink when no trace is supplied: `packages/core/src/runtime.ts:2426-2428`. Server environment wiring: `packages/agent-server/src/serve/agent-server.ts:116-120`, `packages/agent-server/src/serve/agent-server.ts:354-357`. Tool span name and run identity: `packages/core/src/otel-genai-spans.ts:487-505`. Workflow completion records `workflow.finished`: `packages/core/src/workflow.ts:1998-2004`; trace terminal kinds: `packages/core/src/otel-egress.ts:297-301`. Idle delivery: `packages/core/src/otel-egress.ts:729-759`. Explicit flush and close: `packages/core/src/otel-egress.ts:597-619`, `packages/core/src/otel-egress.ts:694-710`; default close helper: `packages/core/src/default-trace-sink.ts:317-337`. Worker shutdown does not call that helper: `packages/studio/src/worker/worker-runtime.ts:80-84`, `packages/studio/src/worker/worker-runtime.ts:304-320`. Final metrics delivery: `packages/agent-server/src/serve/front-server.ts:334-347`.

</details>

## Check that it works

The tool span's `omega.run.id` equals `runId`. On your own receiver, look for `@omega/core` spans and, after one interval, `@omega/agent-server` metrics under your `service.name`.

## Configuration

Trace settings, read by the default OTLP trace exporter in the project worker:

| Variable | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Nonempty complete trace URL; takes precedence over the common endpoint and is used without appending a path. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL when no trace-specific URL is set. Trailing slashes are removed and an existing `/v1/traces` suffix is not duplicated. No endpoint means no OTLP trace export. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Comma-separated `key=value` pairs, percent-decoded (`%20` is a space). Pairs without `=` or with an empty key are skipped; invalid percent encoding is kept literally. |
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` | `http/json` (default) or `http/protobuf`; when set, even to an empty value, it takes precedence over `OTEL_EXPORTER_OTLP_PROTOCOL`. Any other value uses JSON with a warning naming only the variable. |
| `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` | Exactly `true` adds message content to the OTLP exporter's chat and tool spans (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`), redacted and capped. Off by default. |
| `OTEL_SERVICE_NAME` | Trace resource `service.name`; defaults to `omega`. |
| `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` | Per-POST-attempt timeout in milliseconds; takes precedence over the common timeout. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Common timeout; traces default to **10000 ms**. |
| `OTEL_TRACES_SAMPLER` | `always_on`, `always_off`, `traceidratio`, or their `parentbased_` forms. Ratio samplers use `OTEL_TRACES_SAMPLER_ARG`; others ignore it. Parent-based forms follow the caller's sampled flag, otherwise their root sampler. Unset uses the legacy ratio (default **1**); unknown names do likewise with one warning naming only the variable. |
| `OTEL_TRACES_SAMPLER_ARG` | Head-sampling ratio from **0 to 1**, per trace; defaults to **1**. Zero keeps no traces. |
| `OMEGA_OTEL_MAX_QUEUE` | Maximum buffered events; defaults to **100000**. Overflow drops the oldest buffered trace whole. |
| `OMEGA_OTEL_BATCH_SIZE` | Maximum spans in one POST; defaults to **128**. It bounds request size, not when a flush happens. |
| `OMEGA_OTEL_FLUSH_MS` | Idle-flush interval in milliseconds; defaults to **5000**. A trace with an unfinished model or tool call is not idle. |
| `OMEGA_OTEL_MAX_TRACE_AGE_MS` | Maximum-age backstop in milliseconds; defaults to **300000**. An older trace is sent unfinished, and the batch with its run's end sends the root span again, finished. |
| `OMEGA_TRACE_EXPORT_MODE` | Only the exact value `off` disables automatic export. Both endpoint variables and `OMEGA_TRACE_FILE` must then be **unset**, not empty, or startup refuses the configuration. |

Logs settings, read by the default OTLP exporter in the project worker:

| Variable | Effect |
| --- | --- |
| `OTEL_LOGS_EXPORTER` | Set to `otlp`, alone or as one trimmed item in the list, to enable structured log records. |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Nonempty complete logs URL; takes precedence over the common endpoint. |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS` | Log-specific headers; an explicitly empty value suppresses common headers. |
| `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL` | Must be exactly `http/json`; unsupported values disable logs with a warning naming only the variable. |
| `OTEL_EXPORTER_OTLP_LOGS_TIMEOUT` | Per-POST timeout; takes precedence over the common timeout. |

Log messages are redacted and bounded. Event data uses the same closed attribute allowlist as spans; unsupported values are omitted and counted. Log records are best effort and share the trace sink's bounded queue and retry policy.

Queue, batch, timeout and interval values are positive integers; the sampler is a finite ratio in range. An invalid selected value uses its default, not a lower-priority variable. A completed agent run starts delivery; other traces leave on idle flush, the maximum-age backstop or an explicit flush. `OMEGA_TRACE_FILE` writes a local trace file independently of OTLP.

Metrics settings, read by the front server:

| Variable | Effect |
| --- | --- |
| `OTEL_METRICS_EXPORTER` | Opt in with `otlp`, alone or as one trimmed item of the list. |
| `OTEL_SDK_DISABLED` | A trimmed, case-insensitive `true` disables runtime metrics, including the final shutdown attempt. It is not the trace sink's off switch. |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Nonempty complete metrics URL; takes precedence over the common endpoint. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL when no metrics-specific URL is set. Without either, metrics are not exported. |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS` | Header pairs, parsed like trace headers; take precedence over common headers. An explicitly empty value suppresses them. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Common header pairs. Metrics send Content-Type `application/json`. |
| `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL` | Takes precedence over the common protocol; if supplied, must be exactly `http/json`. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | Unset means `http/json`. Any other selected value disables metrics with a warning naming the variable, not its value. For traces, it selects the encoding when `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` is unset. |
| `OTEL_EXPORTER_OTLP_METRICS_TIMEOUT` | Per-POST timeout in milliseconds; takes precedence over the common timeout. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Common timeout; metrics default to **10000 ms**. |
| `OTEL_METRIC_EXPORT_INTERVAL` | Export interval in milliseconds; defaults to **60000 ms**. The first send is after one interval. |
| `OTEL_SERVICE_NAME` | Metrics resource `service.name`; defaults to `omega`. |
| `OMEGA_INSTANCE_ID` | Metrics resource `service.instance.id`; a nonempty value, otherwise the hostname, capped at **128 characters**. |

Metrics timeout and interval values are positive integer milliseconds up to **2147483647**; an invalid selected value uses its default. One periodic POST is in flight at a time; ticks during it are skipped.

The project worker's GenAI client metrics read the same metrics variables: endpoint, headers, timeout and `OTEL_METRIC_EXPORT_INTERVAL`, and they need `OTEL_METRICS_EXPORTER=otlp`. They are sent over OTLP/HTTP JSON only; any other metrics protocol turns them off with one stderr line, and `OTEL_SDK_DISABLED=true` turns them off. A final export is attempted when the trace exporter flushes or closes.

<details><summary>Source</summary>

Default transport selection and the off policy: `packages/core/src/default-trace-sink.ts:270-302`, `packages/core/src/default-trace-sink.ts:418-437`. Trace environment resolution: `packages/core/src/otel-egress.ts:1095-1134`; header decoding: `packages/core/src/otel-egress.ts:1004-1015`. Metrics configuration and delivery: `packages/agent-server/src/serve/runtime-metrics-export.ts:31-84`. Instance identity: `packages/agent-server/src/serve/runtime-metrics.ts:59-60`.

</details>

## What arrives at the collector

Traces carry `service.name`, `service.version` and `telemetry.sdk.name`, and an `@omega/core` scope. Model calls, tool calls and supported runtime events become spans, and `omega.run.id` correlates them with the served run. Logs carry the same resource and an `@omega/core` scope; each record has a redacted event message, severity, `omega.run.id`, `omega.trace.id`, `omega.event.kind`, and `session.id` when available. Metrics carry `service.name` and `service.instance.id`, and an `@omega/agent-server` scope. Unavailable worker or cgroup readings are omitted.

| OTLP metric | Meaning |
| --- | --- |
| `omega_process_cpu_user_seconds_total` / `omega_process_cpu_system_seconds_total` | Front-process cumulative user and system CPU seconds. |
| `omega_process_resident_memory_bytes` | Current front-process RSS. |
| `omega_process_heap_used_bytes` / `omega_process_heap_total_bytes` | Current V8 heap usage and allocation. |
| `omega_http_response_duration_seconds` | Summary of completed responses: count and summed seconds, no quantiles. |
| `omega_http_responses_success_total` | Completed responses with status 200–399. |
| `omega_http_responses_error_total` | Completed responses with status 400–599. |
| `omega_http_responses_other_total` | Completed responses with other status codes. |
| `omega_http_responses_aborted_total` | Responses closed before completion; excluded from the duration summary. |
| `omega_worker_up` | 1 when this server's worker is ready, otherwise 0. |
| `omega_worker_starts_total` | Worker starts, including the first. |
| `omega_worker_runs_in_flight` | Current in-flight worker runs. |
| `omega_container_memory_limit_bytes` / `omega_container_memory_usage_bytes` | cgroup v2 memory limit and current usage. |
| `omega_container_cpu_quota_cores` | cgroup v2 CPU quota divided by its period. |
| `omega_container_cpu_usage_seconds_total` / `omega_container_cpu_throttled_seconds_total` | Cumulative cgroup v2 CPU and throttled seconds. |
| `omega_metrics_export_failures_total` | Failed metrics POSTs; absent before the first failure. |
| `omega_otel_logs_exported_total` | Structured OTLP log records acknowledged by this process. |
| `omega_otel_logs_dropped_total` | Structured OTLP log records dropped before or after failed delivery. |

With `OTEL_METRICS_EXPORTER=otlp`, the project worker also exports two GenAI client histograms, one observation per completed model call, counted before trace sampling:

| OTLP metric | Meaning |
| --- | --- |
| `gen_ai.client.token.usage` (`{token}`) | Tokens per call, split by `gen_ai.token.type` (`input` or `output`). A call whose provider reported no usage adds no token point. |
| `gen_ai.client.operation.duration` (`s`) | Seconds from request to response or failure. |
| Attributes on both | `gen_ai.operation.name` (`chat`), `gen_ai.provider.name`, `gen_ai.request.model` and `gen_ai.response.model` when known, and `error.type` for a failed call. No content, response ids, run ids or trace ids. Cumulative histograms with the semantic-convention explicit buckets, under the `@omega/core` scope. |

<details><summary>Source</summary>

Runtime metric names and meanings: `packages/agent-server/README.md:472-504`. OTLP metrics encoding: `packages/agent-server/src/serve/runtime-metrics-export.ts:11-28`. GenAI client metrics: `packages/core/src/otel-genai-metrics.ts:26-44`, `packages/core/src/otel-genai-metrics.ts:66-73`; recorded before sampling: `packages/core/src/otel-egress.ts:538`. Trace resource encoding: `packages/core/src/otel-egress.ts:974-986`.

</details>

## Join a caller's trace

A served run joins its caller's trace when the request carries a valid W3C `traceparent` header, and optionally `tracestate`: its spans use the caller's trace id, under the caller's span. This applies to `/studio/v1/runs`, thread runs, `/a2a/<entry>`, MCP `tools/call`, and `app.run` or `app.runWorkflow` with `traceParent`. Without a valid `traceparent`, the run starts its own trace.

Requests a tool sends through the A2A client, the HTTP MCP client or an imported OpenAPI tool carry the tool span's trace context, so the called service joins the trace; a redirect to another origin drops it.

<details><summary>Source</summary>

Header parsing: `packages/core/src/trace-context/carrier.ts`, `packages/core/src/trace-context/traceparent.ts`, `packages/core/src/trace-context/tracestate.ts`. Native run API: `packages/studio/src/threads/run-start.ts`. A2A and MCP mounts: `packages/agent-server/src/serve/mounts/studio.ts` (`forwardTraceContext`). Span parenting: `packages/core/src/otel-genai-spans.ts`. Outgoing context: `packages/core/src/trace-context/active-trace-headers.ts`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - **OTLP over HTTP only**, not gRPC. Traces use JSON or protobuf; metrics use JSON.
> - Meters are per front server: counters reset with it, process readings exclude its worker, cgroup readings are local.
> - HTTP outcomes and duration are not run success or model latency.
> - `OTEL_SPAN_ATTRIBUTE_ALLOWLIST` limits which attribute keys leave; it does not redact allowed values.
> - Best-effort delivery: bounded queues, sampling, one trace retry, no metrics retry. A forced exit can lose buffered traces.
> - The example checks wire requests, not ingestion or dashboards in any backend.

<details><summary>Source</summary>

The closed attribute list: `packages/core/src/otel-attribute-allowlist.ts:34-117`; filtering: `packages/core/src/otel-egress.ts:953-970`. Metrics scope and response accounting: `packages/agent-server/README.md:488`. Delivery limits: `packages/core/src/otel-egress.ts:202-215`, `packages/core/src/otel-egress.ts:274-279`, `packages/agent-server/README.md:546`.

</details>

## If something goes wrong

- **No metrics.** Check `OTEL_METRICS_EXPORTER`, `OTEL_SDK_DISABLED`, the metrics endpoint and protocol; wait one interval.
- **No traces.** Check that the worker gets the trace environment, the app uses the default sink, sampling is above zero, and the worker is still running when the flush happens.
- **Metrics lack headers.** An empty `OTEL_EXPORTER_OTLP_METRICS_HEADERS` overrides the common ones; unset it.
- **`omega_metrics_export_failures_total` rises.** Check reachability, authentication, JSON support and the receiver's status code.

## Related

<!-- cards -->
- [Runtime metrics](../../deploy/metrics.md): the separate `GET /metrics` retained-run counts.
- [Export traces to OTLP](../production/export-traces-to-otlp.md): trace export from an app you run yourself.
- [Python tracing relay](../../deploy/tracing-relay.md): export a Python bridge's traces through its TypeScript parent.
- [Environment variables](../../reference/env.md): every variable Omega reads.
<!-- /cards -->
