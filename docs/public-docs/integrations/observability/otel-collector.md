# OpenTelemetry Collector
<!-- page: type=integration status=ready evidence=daemon vendor=opentelemetry package=@omega/core import=@omega/core applies-to=sdk,cli live=live-pass live-checked=2026-10-06 -->

Send Omega's traces to LangSmith, Arize Phoenix and APM backends through an OpenTelemetry Collector. Omega exports OTLP over HTTP as JSON, or protobuf when `protocol` is `http/protobuf`; this page tests JSON through a Collector, whose `otlp_http` exporters send the spans on as protobuf, which every OTLP backend accepts.

## When to use

- **Arize Phoenix.** Phoenix accepts only protobuf, so Omega's default JSON goes through the Collector. [Run it against a real Collector and Phoenix](#test-it-against-a-real-collector-and-phoenix) shows the trace Phoenix stores.
- **LangSmith.** Its OpenTelemetry guide shows only protobuf exporters; the [Minimal example](#minimal-example) has its endpoint and headers.
- **Several backends from one run.** One Omega export, and the Collector sends every span to [each exporter](#other-backends) in its pipeline.
- **Datadog, Honeycomb, New Relic or Grafana Tempo,** through their own Collector exporters: see [Other backends](#other-backends).
- **More delivery than Omega's one retry,** such as a persistent queue, longer retries or tail sampling, which the Collector does and Omega does not ([OTLP failure behavior](otlp.md#how-it-behaves-under-failure)).

## When not to use

- **The backend takes Omega's default JSON,** such as Jaeger or Langfuse: point Omega at it directly ([Jaeger](otlp.md#send-straight-to-jaeger), [Langfuse](langfuse.md)). The Collector is one more process to run.
- **You only want Future AGI.** Set its two keys ([Future AGI tracing](futureagi.md)); no collector is involved.
- **You want to read the trace in your own code or evals.** Keep an `InMemoryTraceSink` ([Observability and tracing](../../production/observability.md#smallest-working-example)); a Collector only forwards.
- **You need prompts and answers in the backend.** The attribute allowlist keeps content in the process, so Phoenix and LangSmith get structure, models and token counts. Future AGI tracing sends content when `OMEGA_FI_CAPTURE_CONTENT=true` ([Content and redaction](futureagi.md#content-and-redaction)).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Omega into the Collector | yes | OTLP/HTTP JSON (Omega's default) to the `otlp` receiver on port 4318, at `/v1/traces` |
| Protobuf out of the Collector | yes | One `otlp_http` exporter per backend, `encoding: proto` |
| LangSmith | yes | `https://api.smith.langchain.com/otel`, with the `x-api-key` and `Langsmith-Project` headers |
| Arize Phoenix | yes | `http://<phoenix>:6006`; the `x-project-name` header picks the Phoenix project |
| Arize Phoenix straight from Omega | not tested | Phoenix answers `415 Unsupported Media Type` to a JSON body; `http/protobuf` sends the type it needs, not run here |
| Several backends from one run | yes | The pipeline lists every exporter; each gets every span |
| Keys outside the file | yes | `${env:LANGSMITH_API_KEY}` is read from the Collector's environment |

- **The file:** `examples/docs/integrations/ix2/otlp/collector/otel-collector-config.yaml`, the [Minimal example](#minimal-example).
- **The Collector:** the core distribution, `otel/opentelemetry-collector`. This page's file was checked with version 0.161.0. Collectors before 0.144.0 call the exporter `otlphttp`; later ones still accept that name as a deprecated alias, which is the name LangSmith's guide uses.
- **Langfuse** accepts Omega's JSON as it is, so it needs no Collector: see [Langfuse](langfuse.md).

<details><summary>Source</summary>

Omega's exporter posts `content-type: application/json` by default, and `content-type: application/x-protobuf` only when its `protocol` option is `http/protobuf`, which, when Omega builds the exporter from the environment, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` or `OTEL_EXPORTER_OTLP_PROTOCOL` set to `http/protobuf` also selects; a custom `encodeTrace` stays JSON, and the file has no gRPC path (`packages/core/src/otel-egress.ts:160-164`, `packages/core/src/otel-egress.ts:540`, `packages/core/src/otel-egress.ts:998-1012`, `packages/core/src/otel-egress.ts:1263-1264`, `packages/core/src/otel-egress.ts:1323-1337`). Phoenix's `POST /v1/traces` answers 415 unless the content type is `application/x-protobuf`, and files spans under the `x-project-name` header's project (`src/phoenix/server/api/routers/v1/traces.py` in the Arize-ai/phoenix repository, release 20.19.0). LangSmith's endpoint and headers are from [Trace with OpenTelemetry](https://docs.langchain.com/langsmith/trace-with-opentelemetry), whose examples use only protobuf exporters (Python's `opentelemetry.exporter.otlp.proto.http` and the Collector's `otlphttp`) and which does not say whether the endpoint accepts a JSON body. The `otlp_http` exporter's `endpoint`, `traces_endpoint` and `encoding` settings, and the rename from `otlphttp` in Collector 0.144.0, are from the opentelemetry-collector repository (`exporter/otlphttpexporter/README.md` and `CHANGELOG.md`).

</details>

## Set up

<!-- steps -->
### Save the config

Save the [Minimal example](#minimal-example) as `otel-collector-config.yaml`. Keep the exporters for the backends you use, and remove the others from `exporters` and from the pipeline's list.

### Run the Collector

Pass the LangSmith key through the environment, and publish the receiver's port:

```text title="Not run by CI: the Collector with this page's config"
docker run --rm -p 127.0.0.1:4318:4318 -e LANGSMITH_API_KEY \
  -v "$PWD/otel-collector-config.yaml:/etc/otelcol/config.yaml:ro" \
  otel/opentelemetry-collector:0.161.0
```

The image reads `/etc/otelcol/config.yaml`. With the `otelcol` binary instead of Docker, run `otelcol --config otel-collector-config.yaml`. To check the file without starting anything, add `validate --config=/etc/otelcol/config.yaml` to the end of the Docker command.

### Point Omega at the Collector

```text title="Not run by CI"
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export OTEL_SERVICE_NAME=order-desk
```

Omega appends `/v1/traces`, the receiver's path. Run your agents as usual: a run with no `trace` option exports each finished run, and `omega run` does the same ([OTLP](otlp.md#set-up)).

Inspect [first-chunk timing and cache counts](../../production/observability.md#timing-and-cache).

For automatic tracing, see [Automatic trace export policy](../../production/observability.md#automatic-trace-export-policy).
<!-- /steps -->

## Ship Studio runs' traces

`omega trace ship` sends finished Studio runs' traces to an OTLP/HTTP collector, as a cron or CI step: see [omega trace ship](../../reference/cli/trace.md#omega-trace-ship).

<!-- verified-by: packages/cli/src/trace-ship.test.ts -->
```text
omega trace ship --otlp-endpoint http://127.0.0.1:4318 --since 2026-03-10T09:00:00Z --until 2026-03-10T10:00:00Z
```

## Minimal example

<!-- include: examples/docs/integrations/ix2/otlp/collector/otel-collector-config.yaml -->
```yaml
# An OpenTelemetry Collector between Omega and backends that need OTLP/HTTP with a protobuf body.
# Omega posts OTLP/HTTP JSON to the otlp receiver; each otlp_http exporter sends the same spans on,
# encoded as protobuf. Keys come from the Collector's own environment, never from this file.
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318 # (1)

processors:
  batch:

exporters:
  otlp_http/langsmith:
    endpoint: https://api.smith.langchain.com/otel
    encoding: proto # (2)
    headers:
      x-api-key: ${env:LANGSMITH_API_KEY} # (3)
      Langsmith-Project: order-desk
  otlp_http/phoenix:
    endpoint: http://phoenix:6006 # (4)
    encoding: proto
    headers:
      x-project-name: order-desk # (5)

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp_http/langsmith, otlp_http/phoenix]
```

<!-- annotations -->
1. Listen on every interface, so Omega can reach a Collector that runs in a container. Omega's `OTEL_EXPORTER_OTLP_ENDPOINT` points at this port.
2. Protobuf, the Collector exporter's default, written out because Phoenix and LangSmith need it.
3. The Collector reads the key from its own environment when it starts.
4. Your Phoenix server's address. In Docker Compose, the service name works as the host. The exporter appends `/v1/traces`.
5. The Phoenix project the spans go to. Without it, they go to Phoenix's `default` project.

> [!NOTE]
> CI reads this file and checks the receiver and each exporter's endpoint, headers and encoding; CI starts no Collector and calls no backend. A live test runs the Phoenix exporter, as written here, against a real Collector and a real Phoenix: see [the next section](#test-it-against-a-real-collector-and-phoenix). On 2026-10-06, `otelcol validate` also accepted this file with Collector 0.161.0.

## Test it against a real Collector and Phoenix

The live test runs the [OTLP](otlp.md#minimal-example) page's example, an agent that calls one tool, and exports its run to a real Collector. The model replies are recorded, so no model key is needed; the Collector and Phoenix are real. The Collector config is this page's Phoenix exporter, as written, plus a `debug` exporter that prints every span it forwards to the Collector's log:

<!-- include: examples/docs/integrations/ix2/otlp/live/otel-collector-live.yaml -->
```yaml
# The Collector the live test runs: the page's Phoenix exporter, unchanged, plus a debug exporter
# that prints every span it forwards to the Collector's log, where the test reads it back.
# LangSmith is left out: it needs a key, and the live test sends to services on this machine only.
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318

processors:
  batch:

exporters:
  debug:
    verbosity: detailed
  otlp_http/phoenix:
    endpoint: http://phoenix:6006
    encoding: proto
    headers:
      x-project-name: order-desk

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [debug, otlp_http/phoenix]
```

Start Phoenix and the Collector on one Docker network, so the Collector reaches Phoenix by the name `phoenix`. The Collector is ready in a second. Phoenix took 30 to 75 seconds here, so the last line waits for its health check to answer:

<!-- verified-by: examples/docs/integrations/ix2/otlp/live/otel-collector.docker.test.ts -->
```text title="Not run by CI: Phoenix and the Collector for the live test"
docker network create omega-otel
docker run -d --name omega-phoenix --network omega-otel --network-alias phoenix -m 1g \
  -p 127.0.0.1:62606:6006 arizephoenix/phoenix:version-20.19.0
docker run -d --name omega-otelcol --network omega-otel -m 256m -p 127.0.0.1:62418:4318 \
  -v "$PWD/examples/docs/integrations/ix2/otlp/live/otel-collector-live.yaml:/etc/otelcol/config.yaml:ro" \
  otel/opentelemetry-collector:0.161.0
until curl -sf http://127.0.0.1:62606/healthz >/dev/null; do sleep 2; done
```

Then run the test. `OMEGA_TEST_OTELCOL_REQUIRED=1` makes it fail, not skip, when the Collector or Phoenix does not answer:

<!-- verified-by: examples/docs/integrations/ix2/otlp/live/otel-collector.docker.test.ts -->
```bash
OMEGA_TEST_OTELCOL_REQUIRED=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/ix2/otlp/live/otel-collector.docker.test.ts
```

The test reads the run back twice: from the Collector's log, and from Phoenix's REST API (`GET /v1/projects/order-desk/spans`). Below is what it read on 2026-10-06, with ids left out (the live check is opt-in and compares a new run with this capture):

Captured from a real backend before chat spans were named by the wire model: today this span is named chat gpt-4o-mini, so the opt-in live check needs a new capture.

<!-- output-of: cat examples/docs/integrations/ix2/otlp/live/captured/otel-collector.txt -->
```text
collector (debug exporter):
trace: 6 spans, one 32-hex-digit trace id
invoke_agent order-desk  (kind=Internal)
  └─ agent.contract.evaluated  (kind=Internal)
  └─ run.checkpointed  (kind=Internal)
  └─ chat openai:gpt-4o-mini  (kind=Client)
  └─ execute_tool lookup_order  (kind=Internal)
  └─ chat openai:gpt-4o-mini  (kind=Client)
phoenix: GET /v1/projects/order-desk/spans found the run
trace: 6 spans, one 32-hex-digit trace id
invoke_agent order-desk  (span_kind=AGENT)
  └─ agent.contract.evaluated  (span_kind=UNKNOWN)
  └─ run.checkpointed  (span_kind=UNKNOWN)
  └─ chat openai:gpt-4o-mini  (span_kind=LLM, llm.model_name=openai:gpt-4o-mini, llm.token_count.total=60)
  └─ execute_tool lookup_order  (span_kind=TOOL, tool.name=lookup_order)
  └─ chat openai:gpt-4o-mini  (span_kind=LLM, llm.model_name=openai:gpt-4o-mini, llm.token_count.total=60)
```

What to look at:

- **The same six spans at both ends,** under one trace id: the run, two bookkeeping steps, two model calls and the tool call between them. The test also checks that the trace id Phoenix stores is the one the Collector logged.
- **Phoenix's span kinds.** Phoenix reads the GenAI attributes Omega sends and files the run as `AGENT`, each model call as `LLM` with its model and token count, and the tool call as `TOOL`. The two bookkeeping steps have no GenAI kind, so they show as `UNKNOWN`.
- **The project.** The spans are in `order-desk`, the project the `x-project-name` header names.

The same test posts Omega's JSON straight to Phoenix and checks that Phoenix answers `415 Unsupported Media Type`, which is why the Collector is there. Remove the containers when you are done: `docker rm -f omega-otelcol omega-phoenix && docker network rm omega-otel`.

## Options

Each backend is one exporter under `exporters`, named `otlp_http/<any name>`, and listed in the pipeline's `exporters`.

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `endpoint` | URL | required | The backend's base URL. The exporter appends `/v1/traces`. |
| `traces_endpoint` | URL | unset | The full traces URL, used as given, instead of `endpoint`. |
| `encoding` | `proto` or `json` | `proto` | The body encoding. `proto` is what Phoenix requires. |
| `headers` | map | none | Headers on every request. `${env:NAME}` reads the Collector's environment. |

The values for each backend:

| Backend | `endpoint` | `headers` |
| --- | --- | --- |
| LangSmith, US | `https://api.smith.langchain.com/otel` | `x-api-key`; `Langsmith-Project` to choose the project |
| LangSmith, EU | `https://eu.api.smith.langchain.com/otel` | The same |
| LangSmith, self-hosted | `https://<your LangSmith host>/api/v1/otel` | The same |
| Arize Phoenix | `http://<phoenix host>:6006` | `x-project-name` to choose the project |

## Other backends

The same receiver and pipeline serve any OTLP backend; add an exporter for it:

- **Grafana Tempo:** the distributor's `otlp` receiver takes OTLP over HTTP on port 4318 and gRPC on 4317 ([Tempo configuration](https://grafana.com/docs/tempo/latest/configuration/#distributor)).
- **Datadog:** Datadog's guide sends from a Collector with an `otlp_http` exporter and your `DD_API_KEY` ([Datadog](https://docs.datadoghq.com/opentelemetry/setup/collector_exporter/)).
- **Honeycomb:** an `otlp_http` exporter to `https://api.honeycomb.io:443` with the `x-honeycomb-team` header ([Honeycomb](https://docs.honeycomb.io/send-data/opentelemetry/collector/)).
- **New Relic:** `https://otlp.nr-data.net`, or `https://otlp.eu01.nr-data.net` in the EU, with the `api-key` header ([New Relic](https://docs.newrelic.com/docs/opentelemetry/best-practices/opentelemetry-otlp/)).
- **Jaeger:** takes OTLP over HTTP with a JSON body on port 4318, so Omega can send to it directly ([OTLP](otlp.md#send-straight-to-jaeger)); add it to the Collector to fan one export out ([Jaeger APIs](https://www.jaegertracing.io/docs/latest/architecture/apis/)).

## Limits

> [!WARNING]
> **Limits.**
> - CI checks this file as text and starts no Collector. The Phoenix route is covered by a live test you run by hand (`otel-collector.docker.test.ts`, last run 2026-10-06 with Collector 0.161.0 and Phoenix 20.19.0). LangSmith and the other backends were not run.
> - Omega has no gRPC exporter, so a backend that requires gRPC needs the Collector; direct protobuf export is not tested here.
> - Omega counts a trace as exported when the Collector accepts it. A backend that rejects it afterwards shows only in the Collector's logs.

## Related

<!-- cards -->
- [OTLP](otlp.md): the exporter's variables, what a collector receives, and how delivery fails.
- [Langfuse](langfuse.md): traces straight to Langfuse, with no Collector.
- [Export traces to OTLP](../../how-to/production/export-traces-to-otlp.md): the variables step by step, with the CLI.
- [Observability and tracing](../../production/observability.md): the spans and the attribute allowlist.
<!-- /cards -->
