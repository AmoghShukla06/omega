# OTLP
<!-- page: type=integration status=ready evidence=daemon vendor=opentelemetry package=@omega/core import=@omega/core applies-to=sdk,cli live=live-pass live-checked=2026-11-25 -->

Send traces to an OpenTelemetry collector over OTLP/HTTP with a JSON body by default or protobuf. Set `OTEL_EXPORTER_OTLP_ENDPOINT` and the CLI exports with no code; in code, `resolveOtelEgressFromEnv` or `new OtelEgressSink(options)` builds the exporter.

## When to use

- **Jaeger, or any backend that takes OTLP/HTTP with a JSON body,** with no Collector: [Send straight to Jaeger](#send-straight-to-jaeger).
- **An OpenTelemetry Collector you already run:** point the endpoint at its receiver ([Set up](#set-up)).
- **Langfuse,** with its endpoint and credentials ([Langfuse](langfuse.md)).
- **CLI runs with no code:** `omega run` reads the variables ([Run an agent](#run-an-agent)).
- **A busy service that keeps a share of traces** ([sampling](#otel_service_name-and-otel_traces_sampler_arg)).

## When not to use

- **A backend that needs protobuf or gRPC,** such as Arize Phoenix or LangSmith: set `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf` for protobuf, or put a [Collector](otel-collector.md) in front for gRPC.
- **Future AGI:** set its two keys instead ([Future AGI tracing](futureagi.md)).
- **Prompts and answers in the backend:** by default the allowlist keeps them in the process ([What leaves the process](../../production/observability.md#what-leaves-the-process)); `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` exports them after masking recognised secret patterns, and Future AGI tracing sends them.
- **Reading the trace in your own code or evals:** use an `InMemoryTraceSink` ([Observability and tracing](../../production/observability.md#smallest-working-example)).
- **Logs:** not exported. For GenAI metrics, see [Export traces and metrics](../../how-to/deploy/export-traces-and-metrics.md).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| OTLP over HTTP, JSON body | yes | `POST <endpoint>/v1/traces` (or the traces URL as given), `content-type: application/json` |
| OTLP over HTTP, protobuf body | yes | `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`, else `OTEL_EXPORTER_OTLP_PROTOCOL`; `content-type: application/x-protobuf` |
| OTLP over gRPC | no | Put an OpenTelemetry Collector in front of a backend that needs it |
| Traces | yes | Delivery runs asynchronously, with at most `OMEGA_OTEL_BATCH_SIZE` spans per request |
| GenAI metrics and logs | partial | With `otlp` in `OTEL_METRICS_EXPORTER`, JSON metrics post to `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, else to `/v1/metrics` on the base URL; logs are not exported |
| Authentication headers | yes | `OTEL_EXPORTER_OTLP_HEADERS`, or `headers` in code |
| Head sampling | yes | Keyed by trace id |
| Attribute allowlist | yes | Only listed span attributes leave the process |
| Configuration with no code | yes | `omega run`, `omega a2a`, and SDK runtimes using the default trace sink read the variables |
| Retry | partial | One retry per request, then the spans are dropped and counted |
| Request timeout | yes | 10 seconds per attempt by default; `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` takes precedence over `OTEL_EXPORTER_OTLP_TIMEOUT` |

- **Import:** `import { resolveOtelEgressFromEnv, OtelEgressSink } from "@omega/core"`
- **Environment variables:** `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_SERVICE_NAME`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`, `OTEL_EXPORTER_OTLP_TIMEOUT`, `OMEGA_OTEL_MAX_QUEUE`, `OMEGA_OTEL_FLUSH_MS`, `OMEGA_OTEL_MAX_TRACE_AGE_MS`, `OMEGA_OTEL_BATCH_SIZE` ([Options](#options)).
- **Reference:** [Observability and tracing](../../production/observability.md) covers every `OtelEgressOptions` field, delivery, spans and the allowlist.

<details><summary>Source</summary>

Trace delivery: the traces URL (`packages/core/src/otel-egress.ts:532-540`), request headers (`packages/core/src/otel-egress.ts:1006-1015`), and the default retry and per-attempt timeout (`packages/core/src/otel-egress-delivery.ts:66-67`, `packages/core/src/otel-egress-delivery.ts:96-127`, `packages/core/src/otel-egress.ts:1328-1331`). The metrics emitter resolves its own URL and posts JSON (`packages/core/src/otel-genai-metrics.ts:40-48`, `packages/core/src/otel-genai-metrics.ts:255-260`). Per-trace sampling (`packages/core/src/otel-egress.ts:444-453`, `packages/core/src/otel-egress.ts:675-703`). `omega run` and `omega a2a` tee the configured exporter beside their own sink (`packages/cli/src/cli-main.ts:1525-1529`, `packages/cli/src/a2a-command.ts:478-490`); automatic runtime tracing uses the default sink when no `trace` is supplied (`packages/core/src/runtime.ts:2372-2377`, `packages/core/src/default-trace-sink.ts:279-287`).

</details>

## Set up

<!-- steps -->
### Start a collector

Any collector or backend that accepts OTLP over HTTP with a JSON body works. The OpenTelemetry Collector's own quick start runs one that listens for OTLP/HTTP on port 4318 and writes what it receives to its log:

```text title="Not run by CI"
docker run -p 127.0.0.1:4317:4317 -p 127.0.0.1:4318:4318 otel/opentelemetry-collector:0.161.0
```

Spans are listed in the log when the `debug` exporter sets `verbosity: detailed`, as the [live-test config](otel-collector.md) does.

### Point Omega at it

Give the collector's base URL. Omega appends `/v1/traces`.

For automatic tracing, see [Automatic trace export policy](../../production/observability.md#automatic-trace-export-policy).

```text title="Not run by CI"
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export OTEL_SERVICE_NAME=order-desk
```

If the collector needs credentials, add them as headers, percent-encoding spaces: `export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20<token>"`.

### Run an agent

With the variables set, the CLI exports with no code. Cookbook 57's test runs this command against a local collector:

<!-- verified-by: examples/cookbook/57-otlp-trace-export/index.test.mjs -->
```bash
node packages/cli/dist/index.js run --spec examples/cookbook/57-otlp-trace-export/omega.agent.json --input "Where is order A-1001?"
```
<!-- /steps -->

<details><summary>Source</summary>

The Collector command is from the OpenTelemetry Collector quick start (opentelemetry.io/docs/collector/quick-start), and its OTLP receiver takes HTTP with a JSON body at `/v1/traces` (the `otlpreceiver` README in the opentelemetry-collector repository). Neither is run by Omega's CI.

</details>

## Minimal example

Build the exporter from the same variables, and keep an in-memory copy of the run beside it:

<!-- include: examples/docs/integrations/ix2/otlp/connect-a-collector.ts#L4-L42 -->
```ts
import {
  CompositeTraceSink,
  InMemoryTraceSink,
  resolveOtelEgressFromEnv,
  runAgent,
  tool
} from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main(env: Record<string, string | undefined> = process.env) {
  const egress = resolveOtelEgressFromEnv(env); // (1)
  if (egress === undefined) throw new Error("Set OTEL_EXPORTER_OTLP_ENDPOINT to export traces.");
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]); // (2)

  const result = await runAgent(
    {
      id: "order-desk",
      name: "Order desk",
      instructions: "Call lookup_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?",
    { trace }
  );
  await egress.flush(); // (3)
  egress.close();

  const stats = egress.stats();
  console.log(`answer: ${result.content}`);
  console.log(`spans exported: ${stats.exported}, failed posts: ${stats.failedPosts}`);
  return { result, stats };
}
```

<!-- annotations -->
1. No trace or enabled metrics destination: `undefined`. Otherwise, a new exporter.
2. Every event goes to both. The in-memory copy is the one you and your evals can read back.
3. Trace delivery starts asynchronously when the run ends. `flush()` waits for buffered and in-flight deliveries to settle. `close()` removes the exporter's exit hook.

> [!NOTE]
> Tested in CI against fixture responses; CI calls no model vendor and no collector service. A stand-in collector on 127.0.0.1 records the request.

<!-- verified-by: examples/docs/integrations/ix2/otlp/connect-a-collector.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/connect-a-collector-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/connect-a-collector-output.ts -->
```text
answer: Order A-1042 has shipped.
spans exported: 6, failed posts: 0
collector: 1 POST /v1/traces
content-type: application/json
authorization: Bearer collector-token
resource: service.name=order-desk, service.version=1.8.2, telemetry.sdk.name=omega
spans: 6, 5 of them children of invoke_agent order-desk
ids: 32-hex-digit trace ids, 16-hex-digit span ids
kinds: 2 client (model calls), 4 internal
times: nanoseconds as decimal strings
```

The output script sets `OTEL_EXPORTER_OTLP_ENDPOINT` to the stand-in, `OTEL_EXPORTER_OTLP_HEADERS` to `authorization=Bearer%20collector-token` and `OTEL_SERVICE_NAME` to `order-desk`, then prints what the collector received.

## What a collector receives

- **Up to `OMEGA_OTEL_BATCH_SIZE` spans per POST.** Idle or old traces can be sent unfinished.
- **The OTLP trace export request, in its JSON encoding (`OtlpTraceExportRequest`):** one `resourceSpans` entry with `service.name`, `service.version` and `telemetry.sdk.name`, and one `@omega/core` scope.
- **OTLP ids:** nonzero lowercase hex ids of the required length (32 digits for traces, 16 for spans) pass through; other ids are mapped with SHA-256 so parent links hold.
- **OTLP values in JSON:** numeric span kinds (3 for client spans, 1 for internal spans) and status codes, times as decimal strings of nanoseconds, and attributes as typed key-value pairs.
- **Only allowlisted attributes.** The test beside the example checks that every attribute key is on `OTEL_SPAN_ATTRIBUTE_ALLOWLIST` and that the question does not appear in the body.

Any 2xx answer counts as delivered. The span names and attributes are listed under [Spans](../../production/observability.md#spans).

<details><summary>Source</summary>

The envelope (`packages/core/src/otel-egress.ts:1134-1148`); batching and idle or age delivery (`packages/core/src/otel-egress.ts:911-926`, `packages/core/src/otel-egress.ts:969-976`, `packages/core/src/otel-egress.ts:995-1001`); id normalization and allowlist filtering (`packages/core/src/otel-egress.ts:404-413`, `packages/core/src/otel-egress.ts:1113-1130`); kinds, times and attribute values (`packages/core/src/otel-export.ts:30-45`, `packages/core/src/otel-export.ts:134-222`); and a 2xx counted as exported (`packages/core/src/otel-egress-delivery.ts:118-124`, `packages/core/src/otel-egress.ts:1020-1022`). The `chat` span name: `packages/core/src/otel-genai-spans.ts:432-437`.

</details>

## Send straight to Jaeger

Jaeger takes OTLP/HTTP JSON on port 4318, so no Collector is needed. The live test runs the [Minimal example](#minimal-example) against a real Jaeger, with recorded model replies, and reads the run back through Jaeger's query API. Start Jaeger 2 (`jaegertracing/jaeger`; Jaeger 1's `all-in-one` image is unmaintained):

<!-- verified-by: examples/docs/integrations/ix2/otlp/live/jaeger.docker.test.ts -->
```text title="Not run by CI: Jaeger for the live test"
docker run -d --name omega-jaeger -m 512m -p 127.0.0.1:62318:4318 -p 127.0.0.1:62686:16686 jaegertracing/jaeger:2.11.0
```

Port 62318 is the OTLP receiver, 62686 the UI and query API. Run the test; `OMEGA_TEST_JAEGER_REQUIRED=1` makes it fail, not skip, when Jaeger is down:

<!-- verified-by: examples/docs/integrations/ix2/otlp/live/jaeger.docker.test.ts -->
```bash
OMEGA_TEST_JAEGER_REQUIRED=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/ix2/otlp/live/jaeger.docker.test.ts
```

What the test read back on 2026-11-25, ids left out (the live check is opt-in and compares a new run with this capture):

<!-- output-of: cat examples/docs/integrations/ix2/otlp/live/captured/jaeger.txt -->
```text
jaeger: GET /api/traces?service=order-desk found the run
service: order-desk (service.version=0.0.1, telemetry.sdk.name=omega)
trace: 6 spans, one 32-hex-digit trace id
invoke_agent order-desk  (span.kind=internal)
  └─ agent.contract.evaluated  (span.kind=internal)
  └─ run.checkpointed  (span.kind=internal)
  └─ chat gpt-4o-mini  (span.kind=client, gen_ai.response.model=gpt-4o-mini, gen_ai.usage.input_tokens=50, gen_ai.usage.output_tokens=10)
  └─ execute_tool lookup_order  (span.kind=internal, gen_ai.tool.name=lookup_order)
  └─ chat gpt-4o-mini  (span.kind=client, gen_ai.response.model=gpt-4o-mini, gen_ai.usage.input_tokens=50, gen_ai.usage.output_tokens=10)
```

What to look at:

- **The service** is `OTEL_SERVICE_NAME`; its tags are Omega's resource attributes.
- **One trace, six spans:** the `invoke_agent` root and its five children. Jaeger kept the parent links.
- **Model calls are `client` spans** with model and token counts.

With no Jaeger, the same file checks that a run still answers and counts two failed posts. Remove the container afterwards: `docker rm -f omega-jaeger`.

## Send to a backend that needs protobuf or gRPC

Omega sends OTLP over HTTP, JSON by default or protobuf; not gRPC. For a backend that accepts only gRPC, run an OpenTelemetry Collector between the two: Omega sends to the Collector's OTLP/HTTP receiver, and the Collector's own exporters forward to the backend. The Collector can also add tail sampling. [OpenTelemetry Collector](otel-collector.md) has a config for LangSmith and Phoenix. Langfuse accepts the JSON as it is: see [Langfuse](langfuse.md).

## Options

The exporter has two sets of settings:

| You set | Where | Documented |
| --- | --- | --- |
| Every field, in code | `new OtelEgressSink(options)` | [OtelEgressOptions](../../production/observability.md#otelegressoptions) |
| The common fields, with no code | The variables below, read by `resolveOtelEgressFromEnv(env)` and by the default SDK and CLI export paths | This section |
| Fields no variable covers, next to the variables | `resolveOtelEgressFromEnv(env, overrides)`: `overrides` is a partial `OtelEgressOptions` applied last | [Service name and sampling](#otel_service_name-and-otel_traces_sampler_arg) |

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | URL | unset | The full traces URL, with surrounding whitespace trimmed. Takes precedence over `OTEL_EXPORTER_OTLP_ENDPOINT`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | URL | unset | The collector's base URL; `/v1/traces` is appended unless it ends with it. With neither trace endpoint set, no traces are sent over OTLP. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `key=value,...` | none | Headers on every request; keys and values percent-decoded. |
| `OTEL_SERVICE_NAME` | string | `omega` | The `service.name` resource attribute. |
| `OTEL_TRACES_SAMPLER_ARG` | number, 0 to 1 | `1` | The share of traces kept in ratio mode. |
| `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` | positive integer, milliseconds | `OTEL_EXPORTER_OTLP_TIMEOUT`, else `10000` | How long each POST attempt may take before it is aborted and counted as failed. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | positive integer, milliseconds | `10000` | The same, when the traces variable is unset. |
| `OMEGA_OTEL_MAX_QUEUE` | positive integer | `100000` | The most events buffered before the oldest trace is dropped whole. |
| `OMEGA_OTEL_FLUSH_MS` | positive integer | `5000` | How long a trace with no model or tool call open may sit idle before it is sent unfinished. |
| `OMEGA_OTEL_MAX_TRACE_AGE_MS` | positive integer, milliseconds | `300000` | How old a trace may get before it is sent unfinished, however busy. |
| `OMEGA_OTEL_BATCH_SIZE` | positive integer | `128` | The most spans in one request; a bigger trace is split. |

Numeric settings that do not parse or are out of range use their defaults. Each exporter `resolveOtelEgressFromEnv` returns has its own queue.

<details><summary>Source</summary>

`resolveOtelEgressFromEnv` and its fallbacks (`packages/core/src/otel-egress.ts:1226-1252`, `packages/core/src/otel-egress.ts:1296-1368`); base URL normalization and the trace-specific URL (`packages/core/src/otel-egress.ts:422-425`, `packages/core/src/otel-egress.ts:532-534`).

</details>

### OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_TRACES_ENDPOINT

`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` takes precedence: supply the full traces URL. Both variables have surrounding whitespace trimmed; only `OTEL_EXPORTER_OTLP_ENDPOINT` has trailing slashes removed and gets `/v1/traces` appended unless it already ends with that path. A blank trace-specific URL is treated as unset. With neither trace endpoint set, `resolveOtelEgressFromEnv` returns `undefined` unless GenAI metrics are enabled with a destination.

<!-- include: examples/docs/integrations/ix2/otlp/options/environment/endpoint.ts#L5-L28 -->
```ts
export async function exportOneRun(env: Record<string, string | undefined>) {
  const egress = resolveOtelEgressFromEnv(env);
  if (egress === undefined) return "no exporter"; // (1)
  egress.record(traceEvent("trace_demo", "run_demo", "run.started", { agentId: "order-desk" }));
  egress.record(traceEvent("trace_demo", "run_demo", "run.finished", {})); // (2)
  await egress.flush();
  egress.close();
  return `${egress.stats().exported} span exported`;
}

export async function main(collector: string) {
  const settings: Record<string, Record<string, string>> = {
    "nothing set": {},
    "base URL": { OTEL_EXPORTER_OTLP_ENDPOINT: collector },
    "URL ending in /v1/traces": { OTEL_EXPORTER_OTLP_ENDPOINT: `${collector}/v1/traces` },
    "both variables": {
      OTEL_EXPORTER_OTLP_ENDPOINT: `${collector}/shared`,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${collector}/custom/traces` // (3)
    }
  };
  const results: Record<string, string> = {};
  for (const [label, env] of Object.entries(settings)) results[label] = await exportOneRun(env);
  return results;
}
```

<!-- annotations -->
1. No endpoint: no exporter at all.
2. A finished run: `run.finished` triggers asynchronous trace delivery.
3. The traces variable supplies the full URL, including any trailing slash.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/options/environment/endpoint-output.ts -->
```text
nothing set              no exporter
base URL                 1 span exported, POST /v1/traces
URL ending in /v1/traces 1 span exported, POST /v1/traces
both variables           1 span exported, POST /custom/traces
```

### OTEL_EXPORTER_OTLP_HEADERS

`OTEL_EXPORTER_OTLP_HEADERS` is a comma-separated list of `key=value` pairs, and `parseOtlpHeaders` is the parser that reads it. Keys and values are percent-decoded, as the OpenTelemetry environment specification requires, so write a space as `%20` and a comma inside a value as `%2C`. A part that is not valid percent-encoding is kept as written, and a pair with no `=` or an empty key is skipped.

The sink supplies these headers to its HTTP transport. For JSON requests, a lowercase `content-type` header replaces the default. Protobuf requests use `application/x-protobuf` regardless of custom headers. Review span attributes separately for sensitive values.

<!-- include: examples/docs/integrations/ix2/otlp/options/environment/headers.ts#L5-L24 -->
```ts
export const EXAMPLES = [
  "authorization=Bearer%20collector-token,x-scope-orgid=acme", // (1)
  "x-note=100%", // (2)
  "authorization,=orphan,x-tenant=acme", // (3)
  ""
];

export async function main(collector: string) {
  for (const raw of EXAMPLES) {
    console.log(`${JSON.stringify(raw)} -> ${JSON.stringify(parseOtlpHeaders(raw))}`);
  }

  const egress = resolveOtelEgressFromEnv({
    OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    OTEL_EXPORTER_OTLP_HEADERS: EXAMPLES[0]
  });
  egress?.record(traceEvent("trace_demo", "run_demo", "run.started", { agentId: "order-desk" }));
  egress?.record(traceEvent("trace_demo", "run_demo", "run.finished", {}));
  await egress?.flush();
  egress?.close();
```

<!-- annotations -->
1. Two headers; `%20` decodes to a space.
2. A lone `%` is not valid percent-encoding, so the value is kept as written.
3. A pair without `=` and a pair with an empty key are both skipped.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/options/environment/headers-output.ts -->
```text
"authorization=Bearer%20collector-token,x-scope-orgid=acme" -> {"authorization":"Bearer collector-token","x-scope-orgid":"acme"}
"x-note=100%" -> {"x-note":"100%"}
"authorization,=orphan,x-tenant=acme" -> {"x-tenant":"acme"}
"" -> {}
collector got authorization: Bearer collector-token
collector got x-scope-orgid: acme
```

<details><summary>Source</summary>

`parseOtlpHeaders` (`packages/core/src/otel-egress.ts:1205-1224`); JSON header merging and the protobuf content type (`packages/core/src/otel-egress.ts:1006-1015`).

</details>

### OTEL_SERVICE_NAME and OTEL_TRACES_SAMPLER_ARG

`OTEL_SERVICE_NAME` sets `service.name` (default `omega`). `OTEL_TRACES_SAMPLER_ARG` sets the trace-id sampling ratio (0 to 1, default 1). `OTEL_TRACES_SAMPLER=always_on` keeps all traces; `always_off` drops all traces. Both ignore the ratio. The `parentbased_` modes use the sampled flag on the trace's start event if present, otherwise their named mode. Events the sampler rejects count as `sampled_out`.

No variable sets the service version, the excluded event kinds, the allowlist or `flushOnExit`. Pass them as the second argument, `overrides`, which is applied after the variables:

<!-- include: examples/docs/integrations/ix2/otlp/options/environment/service-and-sampling.ts#L5-L30 -->
```ts
async function exportTenRuns(env: Record<string, string>, overrides = {}) {
  const egress = resolveOtelEgressFromEnv(env, overrides)!;
  for (let run = 0; run < 10; run += 1) {
    for (const kind of ["run.started", "run.finished"] as const) {
      egress.record(traceEvent(`trace_${run}`, `run_${run}`, kind, { agentId: "order-desk" }));
    }
  }
  await egress.flush();
  egress.close();
  return egress.stats();
}

export async function main(collector: string) {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: collector, OTEL_SERVICE_NAME: "order-desk" }; // (1)
  const cases: [string, Record<string, string>][] = [
    ["every trace", env],
    ["ratio 0.5", { ...env, OTEL_TRACES_SAMPLER_ARG: "0.5" }], // (2)
    ["ratio 0", { ...env, OTEL_TRACES_SAMPLER_ARG: "0" }],
    ["ratio 1.5 (invalid)", { ...env, OTEL_TRACES_SAMPLER_ARG: "1.5" }] // (3)
  ];
  for (const [label, settings] of cases) {
    const stats = await exportTenRuns(settings, { serviceVersion: "2.3.0" }); // (4)
    const kept = `${stats.exported} of 10 runs exported`;
    console.log(`${label.padEnd(20)} ${kept}, ${stats.dropped.sampled_out} events dropped`);
  }
}
```

<!-- annotations -->
1. The service name every request carries.
2. Half the traces, chosen by trace id: the same five every time.
3. Out of range, so the default of 1 applies.
4. The service version has no variable; `overrides` sets it.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/options/environment/service-and-sampling-output.ts -->
```text
every trace          10 of 10 runs exported, 0 events dropped
ratio 0.5            5 of 10 runs exported, 10 events dropped
ratio 0              0 of 10 runs exported, 20 events dropped
ratio 1.5 (invalid)  10 of 10 runs exported, 0 events dropped
resource: service.name=order-desk, service.version=2.3.0, telemetry.sdk.name=omega
```

### OMEGA_OTEL_MAX_QUEUE, OMEGA_OTEL_FLUSH_MS and OMEGA_OTEL_BATCH_SIZE

- `OMEGA_OTEL_MAX_QUEUE` caps the events held in memory while runs are going. Past it, the trace seen first is dropped whole and its events count as `queue_full`. Raise it when many long runs overlap; lower it to bound memory.
- `OMEGA_OTEL_FLUSH_MS` sets the idle threshold for flushing buffered spans. An unfinished run's root span has status unset. By default, an open model or tool call or an unfinished run with a remote parent keeps the trace from counting as idle. A failed model stream or a finished tool (including an error or denial) releases its matching call. A retraction reopens the model request while its stream recovers; its span ends at the later response or unretracted failure. A run that finishes, fails or is cancelled releases all its calls. The age cap, `OMEGA_OTEL_MAX_TRACE_AGE_MS` (five minutes by default), applies even to busy traces. If the exporter still has the run's start, the batch with its end sends the root span again, finished, with `omega.trace.continuation: true`.
- `OMEGA_OTEL_BATCH_SIZE` is the most spans one request carries. A trace's spans are paired first, then split, so a split trace keeps its durations; each request is retried once on its own.

<!-- include: examples/docs/integrations/ix2/otlp/options/environment/queue-and-flush.ts#L11-L37 -->
```ts
export async function main(collector: string) {
  const env = (extra: Record<string, string>) => ({
    OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    ...extra
  });

  const small = resolveOtelEgressFromEnv(env({ OMEGA_OTEL_MAX_QUEUE: "2" }))!;
  for (const run of ["a", "b", "c"]) small.record(started(run)); // (1)
  await small.flush();
  small.close();
  const { exported, dropped } = small.stats();
  console.log(`max queue 2: ${exported} unfinished runs exported, ${dropped.queue_full} dropped`);

  const quick = resolveOtelEgressFromEnv(env({ OMEGA_OTEL_FLUSH_MS: "100" }))!;
  quick.record(started("d")); // (2)
  await sleep(300);
  await quick.flush();
  quick.close();
  console.log(`flush after 100 ms idle: ${quick.stats().exported} span sent unfinished`);

  const batch = resolveOtelEgressFromEnv(env({ OMEGA_OTEL_BATCH_SIZE: "1" }))!;
  const recalled = traceEvent("trace_e", "run_e", "memory.recalled", { count: 1 });
  for (const recorded of [started("e"), recalled, finished("e")]) batch.record(recorded); // (3)
  await batch.flush();
  batch.close();
  console.log(`batch size 1: ${batch.stats().exported} spans, one POST each`);
}
```

<!-- annotations -->
1. Three runs that have started and not finished: the third event goes over the cap, so run `a` is dropped.
2. Run `d` does not finish; after 100 ms without an event it is sent anyway.
3. A batch size of 1: the finished run's two spans go in two requests.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/options/environment/queue-and-flush-output.ts -->
```text
max queue 2: 2 unfinished runs exported, 1 dropped
flush after 100 ms idle: 1 span sent unfinished
batch size 1: 2 spans, one POST each
collector: 5 POSTs: invoke_agent b, invoke_agent c, invoke_agent d, invoke_agent e, memory.recalled
invoke_agent d status code: 0 (unset: the run had not finished)
```

<details><summary>Source</summary>

The queue cap and eviction by first-seen time (`packages/core/src/otel-egress.ts:720-736`, `packages/core/src/otel-egress.ts:756-765`); the idle and age sweep and its five-minute default (`packages/core/src/otel-egress.ts:360-364`, `packages/core/src/otel-egress.ts:911-926`); retained starts and continuation spans (`packages/core/src/otel-egress-continuation.ts:112-136`, `packages/core/src/otel-egress-continuation.ts:139-172`); and the spans of a delivery posted in chunks of `batchSize` (`packages/core/src/otel-egress.ts:969-976`, `packages/core/src/otel-egress.ts:995-1001`).

</details>

### Variables Omega does not read

`OTEL_EXPORTER_OTLP_TRACES_HEADERS` and `OTEL_RESOURCE_ATTRIBUTES` have no effect: trace requests take custom headers from `OTEL_EXPORTER_OTLP_HEADERS`, and the trace resource holds only the three attributes above.

## How it behaves under failure

- **The collector is down or answers with an error.** Transient failures (network errors, timeouts, 408, 429, and 5xx) are retried with exponential backoff (honouring `Retry-After`, up to 5 attempts total under environment defaults). Then its spans are dropped and counted as `post_failed`, and `stats().failedPosts` counts each failed attempt. The run does not fail or wait because of it.
- **The collector does not answer.** Each trace POST attempt is aborted after `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` or, if unset, `OTEL_EXPORTER_OTLP_TIMEOUT` (10 seconds by default).
- **The process exits.** An exit hook flushes what is buffered when the event loop drains. A process killed with `SIGKILL` loses it.
- **Unparseable or out-of-range numbers.** The exporter uses the setting's default.

[Observability and tracing](../../production/observability.md#how-it-behaves-under-failure) shows an outage and its counters.

<details><summary>Source</summary>

`record` catches errors (`packages/core/src/otel-egress.ts:584-595`, `packages/core/src/otel-egress.ts:634-648`); the default retry and counters (`packages/core/src/otel-egress-delivery.ts:66-67`, `packages/core/src/otel-egress-delivery.ts:96-127`, `packages/core/src/otel-egress.ts:1020-1022`); timeout selection (`packages/core/src/otel-egress.ts:1328-1331`); and the `beforeExit` flush (`packages/core/src/otel-egress.ts:562-571`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - OTLP over HTTP only, JSON by default or protobuf; no gRPC. GenAI metrics are JSON only.
> - A `chat` span uses the vendor from the response in `gen_ai.provider.name` when available, or `omega` otherwise. Token counts come from recorded usage. Tool and root spans name the provider `omega`. See [Spans](../../production/observability.md#spans).
> - Under the default allowlist, unfinished root spans carry `omega.trace.partial: true`. If the exporter retains the start, it resends the root when the run ends. Backends that do not merge spans by id show both copies. See [Known issues](../../help/known-issues.md#a-trace-sent-before-its-run-ends-repeats-its-root-span).
> - Buffered traces are lost when the process is killed.
> - CI tests against a stand-in collector; no collector product or tracing backend is part of CI. Live tests you run by hand cover Jaeger 2.11.0 and, through the Collector, Arize Phoenix 20.19.0 (last run 2026-10-06).

## Related

<!-- cards -->
- [Observability and tracing](../../production/observability.md): every exporter option, delivery, spans and the allowlist.
- [Export traces to OTLP](../../how-to/production/export-traces-to-otlp.md): the task, step by step.
- [Future AGI tracing](futureagi.md): every run traced to Future AGI when its two keys are set, beside or instead of a collector.
- [Langfuse](langfuse.md): the same variables, pointed at Langfuse.
- [OpenTelemetry Collector](otel-collector.md): LangSmith, Arize Phoenix and APM backends through a Collector.
- [Cookbook 57](../../../../examples/cookbook/57-otlp-trace-export/README.md): export from the SDK and from `omega run`, with an outage and sampling.
<!-- /cards -->
