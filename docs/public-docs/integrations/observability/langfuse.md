# Langfuse
<!-- page: type=integration status=ready evidence=daemon vendor=langfuse package=@omega/core import=@omega/core applies-to=sdk,cli live=live-pass live-checked=2026-10-06 -->

Send every Omega run to Langfuse as a trace by setting two environment variables. Langfuse's OpenTelemetry endpoint accepts OTLP over HTTP with a JSON body, which is what Omega's OTLP exporter sends, so no collector and no Langfuse SDK sit in between.

## When to use

- **Your team already reads traces in Langfuse,** Cloud or self-hosted: two variables and no code change ([Set up](#set-up)).
- **Model cost and token usage per run.** Langfuse files each model call as a generation with its model and usage, and prices it ([Test it against a self-hosted Langfuse](#test-it-against-a-self-hosted-langfuse)). See [Timing and cache](../../production/observability.md#timing-and-cache) for the first-chunk latency and prompt-cache token attributes Omega can send on model spans.
- **Keeping trace data on your own servers.** [Self-hosted Langfuse](#test-it-against-a-self-hosted-langfuse) takes the same variables; the live test runs against one.
- **CLI runs and services with no tracing code.** `omega run`, `createOmega` and a plain `runAgent` read the variables ([Minimal example](#minimal-example)).

## When not to use

- **You want prompts and answers exported without opting in.** By default, the OTLP attribute allowlist keeps prompts, answers and tool payloads in the process; set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` to opt in ([OTLP](otlp.md#when-not-to-use)), or use [Future AGI tracing](futureagi.md#content-and-redaction) with `OMEGA_FI_CAPTURE_CONTENT=true`.
- **You want an open-source trace viewer and nothing else.** Jaeger is one container ([Send straight to Jaeger](otlp.md#send-straight-to-jaeger)); self-hosted Langfuse is six.
- **Arize Phoenix or LangSmith.** They need protobuf: use a [Collector](otel-collector.md).
- **Reading the trace in your own code or evals.** Use an `InMemoryTraceSink` ([Observability and tracing](../../production/observability.md#smallest-working-example)).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Traces with no tracing code | yes | `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` around a plain `runAgent` call; `createOmega` and `omega run` read them too ([Export traces to OTLP](../../how-to/production/export-traces-to-otlp.md)) |
| Langfuse's OpenTelemetry endpoint | yes | `POST <endpoint>/v1/traces`, so `/api/public/otel/v1/traces` |
| HTTP Basic authentication | yes | `Authorization=Basic%20<base64 of public key:secret key>`; a literal space works too |
| Real-time ingestion header | yes | `x-langfuse-ingestion-version=4`, in the same variable |
| OTLP/HTTP with a JSON body | yes | `content-type: application/json`; Langfuse accepts JSON and protobuf |
| Model, provider and token usage | yes | `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.*` on each model span |
| Prompts, answers and tool input and output | opt-in | Omitted by default by the attribute allowlist; set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` to export message content on OTLP spans after masking recognized secret patterns |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | no | Omega reads headers only from `OTEL_EXPORTER_OTLP_HEADERS` |

- **Environment variables:** `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` ([Options](#options)).
- **Import:** `import { closeDefaultTraceEgress } from "@omega/core"`, to send what is queued before the process stops.
- **Langfuse's guide:** [OpenTelemetry (OTEL) for LLM Observability](https://langfuse.com/integrations/native/opentelemetry) lists the endpoints and the headers.

<details><summary>Source</summary>

A runtime with no `trace` builds its sink from the environment (`packages/core/src/runtime.ts:2382-2384`, `packages/core/src/default-trace-sink.ts:271-309`); the base URL gets `/v1/traces` (`packages/core/src/otel-egress.ts:385-388`); the header parser (`packages/core/src/otel-egress.ts:1004-1023`); the content type each request carries (`packages/core/src/otel-egress.ts:807`); the attribute allowlist (`packages/core/src/otel-attribute-allowlist.ts:34-44`); opt-in content capture (`packages/core/src/otel-egress.ts:1074-1075`, `packages/core/src/otel-egress.ts:1119`). Langfuse states that its endpoint takes HTTP/JSON and HTTP/protobuf, and not gRPC, on the guide linked above.

</details>

## Set up

<!-- steps -->
### Get your keys

In Langfuse, open your project's settings and create an API key pair: a public key (`pk-lf-...`) and a secret key (`sk-lf-...`).

### Set the two variables

Langfuse authenticates with HTTP Basic: the public key is the user name and the secret key the password. Build the header value from both keys, where your app or job gets its environment:

<!-- verified-by: examples/docs/integrations/ix2/otlp/langfuse.test.ts -->
<!-- include: examples/docs/integrations/ix2/otlp/langfuse.env.sh -->
```bash
# Send every run's trace to Langfuse Cloud (EU region). LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY
# are your Langfuse project's API keys; read them from your secret store.
export OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20$(printf '%s:%s' "$LANGFUSE_PUBLIC_KEY" "$LANGFUSE_SECRET_KEY" | base64 | tr -d '\n'),x-langfuse-ingestion-version=4"
```

`tr -d '\n'` removes the line breaks GNU `base64` puts in a long value. Pick the endpoint for where your Langfuse runs:

| Langfuse | `OTEL_EXPORTER_OTLP_ENDPOINT` |
| --- | --- |
| Cloud, EU region | `https://cloud.langfuse.com/api/public/otel` |
| Cloud, US region | `https://us.cloud.langfuse.com/api/public/otel` |
| Self-hosted, version 3.22.0 or later (tested with 4.53.0) | `https://<your Langfuse host>/api/public/otel` |

Langfuse's guide lists its other regions.

For automatic tracing, see [Automatic trace export policy](../../production/observability.md#automatic-trace-export-policy).

### Run your agent

Pass no `trace` option. The run keeps its in-memory trace, and the exporter beside it posts each finished run to Langfuse as one trace. Langfuse shows it as an agent observation for the run, a generation per model call, and a tool observation per tool call, named after the tool.
<!-- /steps -->

Install `@future-agi/omega-core` from npm, or build it from the repository and use its workspace imports inside the checkout ([Installation](../../get-started/installation.md)).

## Minimal example

The variables are in the environment, so the code is an ordinary `runAgent` call:

<!-- include: examples/docs/integrations/ix2/otlp/langfuse.ts#L14-L29 -->
```ts
export async function main() {
  const result = await runAgent( // (1)
    {
      id: "order-desk",
      name: "Order desk",
      instructions: "Call lookup_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?"
  );
  console.log(`answer: ${result.content}`);

  await closeDefaultTraceEgress(); // (2)
  return result;
}
```

<!-- annotations -->
1. No `trace` option: the runtime reads `OTEL_EXPORTER_OTLP_ENDPOINT` and adds the exporter beside its in-memory trace.
2. The trace is posted when the run ends; this waits for that request. A long-running server calls it once, at shutdown. A script can leave it to the flush that runs when the process exits.

> [!NOTE]
> Tested in CI against fixture responses and a stand-in for Langfuse on 127.0.0.1. CI does not call OpenAI or Langfuse.

The output script sets the two variables with the placeholder keys `pk-lf-public` and `sk-lf-secret`, points the endpoint at the stand-in, runs the example, and prints what the stand-in received:

<!-- verified-by: examples/docs/integrations/ix2/otlp/langfuse.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/langfuse-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/otlp/langfuse-output.ts -->
```text
answer: Order A-1042 has shipped.
langfuse: 1 POST /api/public/otel/v1/traces
content-type: application/json
authorization: Basic cGstbGYtcHVibGljOnNrLWxmLXNlY3JldA== (decodes to pk-lf-public:sk-lf-secret)
x-langfuse-ingestion-version: 4
spans: invoke_agent order-desk, agent.contract.evaluated, run.checkpointed, chat gpt-4o-mini, execute_tool lookup_order, chat gpt-4o-mini
chat gpt-4o-mini model: gen_ai.provider.name=openai, gen_ai.request.model=gpt-4o-mini, gen_ai.response.model=gpt-4o-mini, gen_ai.response.id=resp_01, gen_ai.response.finish_reasons=completed
chat gpt-4o-mini tokens: gen_ai.usage.input_tokens=50, gen_ai.usage.output_tokens=10, gen_ai.usage.total_tokens=60
the question on the wire: no
```

## Test it against a self-hosted Langfuse

The live test sends the [Minimal example](#minimal-example)'s run to a real self-hosted Langfuse, with the two variables set as [Set up](#set-up) shows, and reads the run back through Langfuse's public API. The model replies are recorded, so no model key is needed; Langfuse is real. The compose file is Langfuse's own `docker-compose.yml`, cut down to what the test needs, with throwaway passwords and a project whose keys are created at start (`pk-lf-omega-live` and `sk-lf-omega-live`):

<!-- verified-by: examples/docs/integrations/ix2/otlp/live/langfuse.docker.test.ts -->
```text title="Not run by CI: self-hosted Langfuse for the live test"
docker compose -p omega-langfuse -f examples/docs/integrations/ix2/otlp/live/langfuse-compose.yaml up -d --wait
```

Langfuse runs its database migrations before it serves anything. The web app and the worker have health checks, so `--wait` returns only when both answer: about two minutes on the first start here. The six containers used about 2 GB of memory, the web app about 1 GB of it. Then run the test. `OMEGA_TEST_LANGFUSE_REQUIRED=1` makes it fail, not skip, when Langfuse is down:

<!-- verified-by: examples/docs/integrations/ix2/otlp/live/langfuse.docker.test.ts -->
```bash
OMEGA_TEST_LANGFUSE_REQUIRED=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/ix2/otlp/live/langfuse.docker.test.ts
```

Langfuse 4 stores traces as observations: `GET /api/public/traces` answers that it is not available, and `GET /api/public/v2/observations` serves them. What the test read back on 2026-10-06, ids left out (the live check is opt-in and compares a new run with this capture):

Captured from a real backend before chat spans were named by the wire model: today this span is named chat gpt-4o-mini, so the opt-in live check needs a new capture.

<!-- output-of: cat examples/docs/integrations/ix2/otlp/live/captured/langfuse.txt -->
```text
langfuse: GET /api/public/v2/observations found the run
service: omega
trace: 6 spans, one 32-hex-digit trace id
invoke_agent order-desk  (type=AGENT)
  └─ agent.contract.evaluated  (type=SPAN)
  └─ run.checkpointed  (type=SPAN)
  └─ chat openai:gpt-4o-mini  (type=GENERATION, model=gpt-4o-mini, usage=50 in, 10 out)
  └─ lookup_order  (type=TOOL)
  └─ chat openai:gpt-4o-mini  (type=GENERATION, model=gpt-4o-mini, usage=50 in, 10 out)
```

What to look at:

- **Observation types.** Langfuse reads the GenAI attributes: the run is `AGENT`, each model call a `GENERATION` and the tool call a `TOOL`, which Langfuse names after the tool (`lookup_order`, not Omega's span name `execute_tool lookup_order`).
- **Model and usage** on each generation, from `gen_ai.response.model` and `gen_ai.usage.*`. Langfuse prices them from its model table.
- **The service** is `omega`, because the example sets no `OTEL_SERVICE_NAME`.

The web app is on `http://127.0.0.1:62300`. To use another port, set `LANGFUSE_PORT` for `up`; the compose file passes it to `NEXTAUTH_URL` too, so UI sign-in stays on that port. (The API keys above work on any port.)

Stop it and delete its data afterwards: `docker compose -p omega-langfuse -f examples/docs/integrations/ix2/otlp/live/langfuse-compose.yaml down -v`.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | URL | unset | Langfuse's OpenTelemetry base URL, ending in `/api/public/otel`. Omega appends `/v1/traces`; surrounding spaces and trailing slashes are removed first. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | URL | unset | Instead of the base URL: the full traces URL, ending in `/api/public/otel/v1/traces`, used as given. It wins when both are set. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `key=value,...` | none | `Authorization=Basic%20<credentials>` and `x-langfuse-ingestion-version=4`, separated by a comma. |
| `OTEL_SERVICE_NAME` | string | `omega` | The `service.name` resource attribute on every request. |

How Omega reads `OTEL_EXPORTER_OTLP_HEADERS`:

- **Pairs split on commas, keys from values at the first `=`.** The `=` or `==` padding at the end of a base64 value stays in the value.
- **Keys and values are percent-decoded,** so `Basic%20<credentials>` becomes `Basic <credentials>`, as the OpenTelemetry specification writes it. Langfuse's guide writes a literal space instead; Omega keeps a space inside a value, so both forms send the same header. Surrounding spaces are trimmed.
- **`x-langfuse-ingestion-version=4`** makes new traces show up in real time. Langfuse's guide says that without it, traces sent straight over OpenTelemetry can take up to 10 minutes to appear.

The other exporter variables, such as sampling, the queue and the timeout, are on [OTLP](otlp.md#options).

<details><summary>Source</summary>

`parseOtlpHeaders` and its percent-decoding (`packages/core/src/otel-egress.ts:1004-1023`); the two endpoint variables and the order they are read in (`packages/core/src/otel-egress.ts:1095-1120`).

</details>

## When traces do not appear

- **Nothing arrives:** check the credentials. Decode the value after `Basic` with `base64 -d`; it must read `pk-lf-...:sk-lf-...`, both keys from the same project, in the same region as the endpoint.
- **Traces arrive minutes late:** add `x-langfuse-ingestion-version=4` to `OTEL_EXPORTER_OTLP_HEADERS`.
- **No request at all:** neither endpoint variable is set where the process starts, or the run passes its own `trace` sink; wrap it with `teeWithDefaultTraceEgress` ([Export traces to OTLP](../../how-to/production/export-traces-to-otlp.md#variations)).

## Limits

> [!WARNING]
> **Limits.**
> - Prompt, answer and tool payloads are omitted by default by the attribute allowlist. Set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` to export message content to Langfuse after recognized secret patterns are masked.
> - Headers come only from `OTEL_EXPORTER_OTLP_HEADERS`. Langfuse's signal-specific example sets `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, which Omega does not read, so its credentials do not reach Langfuse.
> - CI tests against a stand-in for Langfuse's endpoint; no CI job sends to Langfuse. A live test you run by hand covers self-hosted Langfuse 4.53.0 (last run 2026-10-06); Langfuse Cloud was not run.

## Related

<!-- cards -->
- [OTLP](otlp.md): every exporter variable, what a collector receives, and how delivery fails.
- [OpenTelemetry Collector](otel-collector.md): LangSmith, Arize Phoenix and APM backends, through a Collector that re-encodes the spans as protobuf.
- [Observability and tracing](../../production/observability.md): the spans and the attribute allowlist.
- [Export traces to OTLP](../../how-to/production/export-traces-to-otlp.md): the same variables, step by step, with the CLI.
<!-- /cards -->
