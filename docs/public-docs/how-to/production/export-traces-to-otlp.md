# Export traces to OTLP
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp1/export-traces-to-otlp/check.test.ts applies-to=sdk,cli -->

Export agent traces to an OTLP/HTTP receiver using JSON by default or protobuf with `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`; match its endpoint and authentication requirements.

## When to use

- **Your team already runs an OTLP backend,** such as Jaeger, Grafana Tempo or Langfuse ([steps](#steps)).
- **Traces must leave the process with no code change,** set from the environment ([Point the exporter at your collector](#point-the-exporter-at-your-collector)).
- **A server must flush traces before it stops** ([Flush before a server stops](#flush-before-a-server-stops)).

<details><summary>Source</summary>

The Docker test points the three variables at a real Jaeger 2.11.0 and runs the order desk on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/production/hp1/export-traces-to-otlp/jaeger.docker.test.ts` (the container command is in the file). CI does not run it. Recorded: Jaeger's query API returned one trace under the service name with `invoke_agent order-desk`, two `chat vertex:gemini-3.5-flash` spans (that recording predates the wire-model naming above, so a new run can name them differently; CI has not re-recorded it), `execute_tool lookup_order`, `agent.contract.evaluated` and `run.checkpointed`.

</details>

## When not to use

- **The backend needs a different transport.** Use an [OpenTelemetry Collector](../../integrations/observability/otel-collector.md) to translate from OTLP/HTTP JSON or protobuf.
- **You only debug locally.** Read the run's events in code ([Inspect a workflow run](../workflows/inspect-a-workflow-run.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md#check-your-setup)).
- An OTLP/HTTP receiver accepting JSON or protobuf, and its authentication details; configure the trace encoding to match.
- Read [Observability](../../production/observability.md) for what a trace holds and which attributes leave the process.

## Steps

<!-- steps -->
### Point the exporter at your collector

Set three variables where your app or CI job gets its environment. The endpoint is the collector's base URL: `/v1/traces` is appended. To give the full traces URL instead, set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, which is used as given. Headers are `key=value` pairs, separated by commas, and are sent on every request.

For automatic tracing, see [Automatic trace export policy](../../production/observability.md#automatic-trace-export-policy).

<!-- verified-by: examples/docs/how-to/production/hp1/export-traces-to-otlp/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp1/export-traces-to-otlp/otel.env.sh -->
```bash
# Step 1: point the exporter at your collector. Put these where your app or CI job gets its
# environment; COLLECTOR_TOKEN comes from your secret store.
export OTEL_EXPORTER_OTLP_ENDPOINT=https://otel-collector.example.com:4318
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer ${COLLECTOR_TOKEN}"
export OTEL_SERVICE_NAME=order-desk
```

### Run your agent as usual

Pass no `trace` option. A runtime built without one reads the variables: it keeps an in-memory copy of each run's events, which evals read back, and adds the exporter beside it. When a run ends, its trace goes to the collector in requests of at most 128 spans each by default (`OMEGA_OTEL_BATCH_SIZE`).

<!-- include: examples/docs/how-to/production/hp1/export-traces-to-otlp/export-traces.ts#L3-L26 -->
```ts
import { closeDefaultTraceEgress, runAgent, teeWithDefaultTraceEgress, tool } from "@omega/core";
import type { TraceSink } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export const orderDesk = {
  id: "order-desk",
  name: "Order desk",
  instructions: "Call lookup_order, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [lookupOrder]
};

// Step 2: run the agent as usual. With no `trace` option, the environment decides where traces go.
export async function main(question = "Where is order A-1042?") {
  const result = await runAgent(orderDesk, question);
  console.log(`answer: ${result.content}`);
  return result;
}
```

`createOmega` with `app.run` exports the same way.

### Flush before a server stops

A script needs nothing more: the exporter sends what is queued before the process exits. That hook is Node's `beforeExit`, which a signal or `process.exit()` skips, so call `closeDefaultTraceEgress()` from a server's shutdown handler:

<!-- include: examples/docs/how-to/production/hp1/export-traces-to-otlp/export-traces.ts#L28-L31 -->
```ts
// Step 3: in a server, send what is still queued before the process stops.
export async function shutdown() {
  await closeDefaultTraceEgress();
}
```
<!-- /steps -->

<details><summary>Source</summary>

The variables are read by `resolveOtelEgressFromEnv`: `packages/core/src/otel-egress.ts:1095-1138`. A runtime with no `trace` resolves its sink from the environment: `packages/core/src/runtime.ts:2374-2376`, `packages/core/src/default-trace-sink.ts:271-309`. The per-trace POST: `packages/core/src/otel-egress.ts:581-587`. The `beforeExit` hook: `packages/core/src/otel-egress.ts:510-519`. `closeDefaultTraceEgress` flushes and closes every exporter the environment built: `packages/core/src/default-trace-sink.ts:317-337`.

</details>

## Check that it works

CI points the variables at a stand-in collector, runs the agent against recorded OpenAI responses, calls `shutdown()` and prints what the collector received:

<!-- verified-by: examples/docs/how-to/production/hp1/export-traces-to-otlp/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/export-traces-to-otlp/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/export-traces-to-otlp/check.ts -->
```text
answer: Order A-1042 has shipped.
POST /v1/traces  authorization: Bearer test-token  service.name: order-desk
spans: invoke_agent order-desk, agent.contract.evaluated, run.checkpointed, chat gpt-4o-mini, execute_tool lookup_order, chat gpt-4o-mini
the question on the wire: no
```

One run became one trace: a root span for the run, a span for each model call and for the tool call, and point spans for two runtime events. The question, the order id and the tool's result stayed in the process. In your collector, look for the service `order-desk`. For model latency and prompt-cache token counts on the `chat` spans, see [Timing and cache](../../production/observability.md#timing-and-cache).

## Variations

<!-- tabs -->
<!-- tab: The CLI -->
`omega run` reads the same variables, so a spec-file agent exports with no code:

<!-- verified-by: examples/docs/how-to/production/hp1/export-traces-to-otlp/check.test.ts -->
```bash
omega run --spec omega.agent.json --input "Where is order A-1042?"
```

`omega eval`, `omega simulate`, `omega optimize` and the `omega workflow` commands export the same way.
<!-- tab: Your own sink -->
A sink you pass as `trace` replaces the one the environment would build. To keep yours and still export, wrap it:

<!-- include: examples/docs/how-to/production/hp1/export-traces-to-otlp/export-traces.ts#L33-L36 -->
```ts
// Variation: keep a sink of your own, and add the exporter beside it.
export async function runWithMySink(mine: TraceSink, question = "Where is order A-1042?") {
  return runAgent(orderDesk, question, { trace: teeWithDefaultTraceEgress(mine) });
}
```

With no variables set, `teeWithDefaultTraceEgress` returns your sink as it is, without wrapping it.
<!-- tab: Sampling and queues -->
Ratio sampling uses `OTEL_TRACES_SAMPLER_ARG` from 0 to 1; `OTEL_TRACES_SAMPLER` also selects on, off and parent-based policies. `OMEGA_OTEL_MAX_QUEUE` and `OMEGA_OTEL_FLUSH_MS` bound what waits in memory. [Environment variables](../../production/observability.md#environment-variables) lists each one with its default.
<!-- /tabs -->

<details><summary>Source</summary>

The CLI commands that add the exporter beside their own sink: `omega run` (`packages/cli/src/cli-main.ts:1526`), `omega workflow run`, `eval` and `optimize` (`packages/cli/src/cli-main.ts:5206`, `packages/cli/src/cli-main.ts:2217`, `packages/cli/src/cli-main.ts:2405`), `omega eval` (`packages/cli/src/cli-main.ts:6163`), `omega simulate` (`packages/cli/src/cli-main.ts:6163`) and `omega optimize` (`packages/cli/src/cli-main.ts:6259`). `teeWithDefaultTraceEgress`: `packages/core/src/default-trace-sink.ts:407-422`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Traces support OTLP/HTTP JSON and protobuf; `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` takes precedence over `OTEL_EXPORTER_OTLP_PROTOCOL`, and `OTEL_TRACES_SAMPLER` selects head sampling.
> - A model span is named `chat ` plus the model sent on the wire: the provider's declared route model, else the `requestModel` the built-in providers declare (`chat gpt-4o-mini` for `openai:gpt-4o-mini`), else the agent's `model` string. The vendor's own model is in `gen_ai.response.model`, and the token usage in `gen_ai.usage.*`, only when the provider reports them ([Spans](../../production/observability.md#spans)).
> - A failed POST is retried once; then its spans are dropped and counted. Export does not fail or slow a run, and it is not a system of record.
> - A `SIGKILL` loses whatever is still queued.
> - Each POST attempt uses `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`, then `OTEL_EXPORTER_OTLP_TIMEOUT`, then 10 seconds by default; one retry can add a second attempt timeout per batch during shutdown.

<details><summary>Source</summary>

The retry: `packages/core/src/otel-egress-delivery.ts:66-67`. The variables the exporter reads: `packages/core/src/otel-egress.ts:1095-1138`. The `chat` span name: `packages/core/src/otel-genai-spans.ts:436`.

</details>

## If something goes wrong

- The collector gets nothing at `/v1/traces`: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is used as given, so it must be the whole traces URL; only `OTEL_EXPORTER_OTLP_ENDPOINT` gets `/v1/traces` appended ([OTLP](../../integrations/observability/otlp.md#otel_exporter_otlp_endpoint-and-otel_exporter_otlp_traces_endpoint)).
- A long session arrives in pieces: a trace idle for `OMEGA_OTEL_FLUSH_MS` with no model or tool call open, or older than `OMEGA_OTEL_MAX_TRACE_AGE_MS` (five minutes by default), is sent without its end; the batch with the run's end sends the root span again, finished ([Observability](../../production/observability.md#flushintervalms-maxtraceagems-and-now)).
- [Observability: how it behaves under failure](../../production/observability.md#how-it-behaves-under-failure): an unreachable collector, and the counters that show it.

## Related

<!-- cards -->
- [Observability](../../production/observability.md): every exporter option, the spans, and what leaves the process.
- [OTLP](../../integrations/observability/otlp.md): run a collector, and what it receives.
- [OpenTelemetry Collector](../../integrations/observability/otel-collector.md): LangSmith, Arize Phoenix and APM backends through a Collector that re-encodes the spans as protobuf.
- [Catch regressions](catch-regressions.md): the trace judges that read the in-memory copy.
- [Cookbook 57 · OTLP trace export](../../../../examples/cookbook/57-otlp-trace-export/README.md): the SDK, the CLI and a collector outage.
<!-- /cards -->
