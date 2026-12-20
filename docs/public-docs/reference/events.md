# Events and callbacks
<!-- page: type=reference status=stub -->

Omega reports what an agent is doing through several separate lanes. They carry different things at different granularity, and only some of them run without a server. This page is a map: which lane to use, where you hook in, and where the details are.

## The lanes you can use locally

| Lane | Hook | What arrives | Details |
| --- | --- | --- | --- |
| Model stream | `runAgent(spec, input, { run: { onModelStreamEvent } })`, or `onModelStreamEvent` in `app.run` options (`packages/core/src/framework.ts:656`) | With streaming enabled and no output-stage check or active final-answer verifier, each call's stream events arrive (`ModelStreamEventKind`, `packages/core/src/types.ts:729`). With either check, tool presentation precedes dispatch, terminal text follows checks, and discarded turns may emit content-free retractions. `context.turn` identifies the model turn. | [Streaming](../components/streaming.md#publication-after-checks) · [cookbook 06](../../../examples/cookbook/06-streaming-agent/README.md) |
| Workflow events | `onEvent` on `new AgentWorkflowRunner({ ... })` or `app.runWorkflow(..., { onEvent })` (`packages/core/src/framework.ts:765`) | `workflow.*` events: started, supersteps, steps, checkpoints, and a final `waiting`, `finished` or `failed` (`packages/core/src/workflow.ts:503-517`) | [Workflows](../orchestration/workflows.md) · [cookbook 39](../../../examples/cookbook/39-crash-safe-workflow/README.md) |
| Trace | a `TraceSink` (`record(event)`, `packages/core/src/types.ts:2695-2697`) passed to the runtime as `trace`. Without a supplied sink, `autoTracing: false` selects an in-memory sink; otherwise the runtime resolves its default sink from the tracing configuration (`packages/core/src/runtime.ts:2374-2377`). That default keeps a readable copy in memory or in `OMEGA_TRACE_FILE` and can add OTLP export configured by `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (`packages/core/src/default-trace-sink.ts:271-300`, `packages/core/src/otel-egress.ts:1095-1103`). | `TraceEvent` records emitted by the runtime (`packages/core/src/types.ts:2686-2693`) | [Observability and tracing](../production/observability.md) · [cookbooks 55](../../../examples/cookbook/55-regression-and-trajectory-evals/README.md) and [57](../../../examples/cookbook/57-otlp-trace-export/README.md) |
| Gateway | `onEvent` on `createGatewayRunner` in `@omega/gateway` | `received`, `denied`, `duplicate`, `replied` and `error` for each inbound message (`packages/gateway/src/runner.ts:140`) | [Messaging gateway](../integrations/channels/gateway.md) · [cookbook 62](../../../examples/cookbook/62-signed-webhook-agent/README.md) |

Two behaviours to plan for:

- **A provider without `stream()` uses `generate()`** in `auto` mode. Without an output-stage check or active final-answer verifier, the callback receives synthetic lifecycle events and an optional nonempty whole-answer delta. With either check, only the publication projection is published, without synthetic flags ([Publication after checks](../components/streaming.md#publication-after-checks)). `streaming: "off"` emits nothing.
- **Workflow handlers are awaited.** A slow handler slows the run. A handler that throws, on `workflow.started`, `workflow.step.finished`, `workflow.step.waiting` or any other workflow event, makes the run return `failed` once with the handler's error, and a node that already ran is not run again (`packages/core/src/workflow.ts:1440-1443`, `packages/core/src/workflow.ts:2164-2168`, tested at `packages/core/src/workflow.test.ts:1743`). Two cases differ: a throw from inside a node, including a `workflow.model.stream` handler during an agent node, is a failed attempt that `retry` repeats, and a throw on `workflow.failed` makes `run()` reject.

From [cookbook 06](../../../examples/cookbook/06-streaming-agent/README.md), which its test runs keyless: a handler that prints deltas as they arrive and gives tool calls a line of their own.

<!-- include: examples/cookbook/06-streaming-agent/index.mjs#L48-L68 -->
```js
// 2. What to do with each event. Deltas are printed as they arrive; a tool call and a thinking summary
//    get a line of their own. `context.turn` counts model calls in the run, from 0.
export function streamPrinter(write = (text) => process.stdout.write(text)) {
  const kinds = [];
  let midLine = false;
  const onEvent = (event, context) => {
    kinds.push(event.kind);
    if (event.kind === "model.stream.delta" && typeof event.content === "string") {
      write(event.content);
      midLine = true;
    } else if (event.kind === "model.stream.reasoning") {
      write(`[thinking] ${event.content}\n`);
    } else if (event.kind === "model.stream.tool_call") {
      write(`[turn ${context.turn}] ${event.toolCall.name} ${JSON.stringify(event.toolCall.arguments)}\n`);
    } else if (event.kind === "model.stream.completed" && midLine) {
      write("\n");
      midLine = false;
    }
  };
  return { onEvent, kinds };
}
```

## Tool availability trace events

These are `TraceSink` events about a tool's availability to the model, not about a particular call. They can also occur when an approval checkpoint resumes.

| Kind | `data` fields | When it is recorded |
| --- | --- | --- |
| `tool.withdrawn` | `{ turn, name, tool, reason }` | A tool offered earlier is withheld. `reason` is `unavailable` or `removed`. |
| `tool.restored` | `{ turn, name, tool }` | A withdrawn tool is eligible to be offered again. |

`turn` is zero-based. The two transition events use `data.name` for the registered tool name and repeat it as `data.tool` for compatibility. A refused direct or nested call records a separate `tool.finished` with `data.name`, `data.callId`, `data.ok: false` and `data.toolWithdrawn: true`. The call record has neither `data.tool` nor `data.durationMs` for this refusal.

See the [trace-file format](file-formats/trace-file.md#event-kinds) and [how to filter a withdrawal trace](../help/troubleshooting/tools-and-mcp.md#filter-a-tool-withdrawal-trace).

## Lanes that need a server

**Deployment-specific.** Check your managed Omega server's API documentation for supported run-event streams, managed-run and managed-task channels, authentication, and retention. The public package's local callbacks and trace sinks do not guarantee those server interfaces.

`omega serve` stores two event kinds of its own for chat's orchestration script runs: `script.approval` (who approved or denied the script, with its digest and size) and `script.receipt` (the sandbox, probe, end status, reason and lane counts). Read them with `GET /studio/v1/script-runs/{runId}/events`; see [See script runs in Studio](../chat/orchestration-script-runs.md#see-script-runs-in-studio) and [the operations](../deploy/run-api.md#orchestration-script-runs).

## Hooks, sinks and managed observations

The run hooks (`onToolResult` and the others), trace sinks, the model-stream and workflow event kinds, and the observations a managed agent loop records are explained, with tested examples, in [Events and hooks](../components/events-and-hooks.md). This page stays a map of the lanes.

## Related

- [Events and hooks](../components/events-and-hooks.md): every hook and event kind, with examples.
- [SDK and core exports](sdk-api.md) and [environment variables: tracing](env.md#tracing).
- [Evals and release gates](../production/evals.md), which read traces.
