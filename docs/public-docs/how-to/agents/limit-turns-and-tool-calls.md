# Limit turns and tool calls
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.ts evidence=ci-replay applies-to=sdk -->

Stop a run after a set number of tool turns or tool calls, and read which limit ended it, so a model that loops on its tools cannot run and spend without end.

## When to use

- **A model may loop on its tools.** Stop it after a set number of turns ([Cap the tool turns](#cap-the-tool-turns)).
- **Each tool call costs money or rate limit.** Cap the calls ([Cap the tool calls](#cap-the-tool-calls)).
- **You must report why a run stopped** ([Read which limit ended the run](#read-which-limit-ended-the-run)).

<details><summary>Source</summary>

The live test runs this on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the model searched once and answered inside both caps: `tool turns: 1, calls run: 1, skipped: 0`, `answer forced: no`. The keyless test drives a model that loops until a cap ends it.

</details>

## When not to use

- **The limit is money, not count** ([Cap spend](../models/cap-spend.md)).
- **The limit is time** ([Cancel a run](cancel-a-run.md)).
- **The model repeats the same failing call.** Warn it first ([Stop a stuck loop](stop-a-stuck-loop.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)). The check below needs no API key.
- Read [Limits on a run](../../components/runtime-and-context.md#limits-on-a-run) for every limit a run has; this page uses two of them.

## Steps

<!-- steps -->
### Define a tool the model may repeat

A search tool is the kind of tool a model calls again and again.

<!-- include: examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.ts#L4-L22 -->
```ts
import {
  InMemoryTraceSink,
  OmegaFinalResponseRequiredError,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  runAgent,
  tool,
  type RunOutput,
  type TraceEvent
} from "@omega/core";

export const searchDocs = tool({
  name: "search_docs",
  description: "Search the product docs for a phrase.",
  inputSchema: { query: "string" },
  execute: ({ query }: { query: string }) => ({ query, hits: ["Settings > API keys > Rotate"] })
});
```

### Cap the tool turns

`maxTurns` is a runtime option: how many model turns may call tools. It is 8 when you leave it out. Any value but a positive whole number (0, a negative number, `NaN`, a fraction, `Infinity` or a string) throws a `RangeError` when the runtime is built; for no limit, leave it out and set `unboundedTurns: true`. After the last of them, the runtime makes one more request with tools turned off and asks for the answer.

<!-- include: examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.ts#L25-L32 -->
```ts
export function createDocsRuntime(trace: InMemoryTraceSink) {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")),
    tools: new ToolRegistry({ validateInput: true }).register(searchDocs),
    trace, // (1)
    maxTurns: 3 // (2)
  });
}
```

<!-- annotations -->
1. An `InMemoryTraceSink` keeps every event of the run, so you can read the run back afterwards.
2. Three turns may call tools. Then one request with tools off, and one retry if the model still asks for a tool.

### Cap the tool calls

`maxToolCalls` counts tool calls across all turns. It is an option of `runtime.run`, and `app.run(input, { maxToolCalls })` and `runAgent(agent, input, { run: { maxToolCalls } })` pass it through. This page builds an `OmegaRuntime` so it can read the run's trace.

<!-- include: examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.ts#L35-L59 -->
```ts
export async function main(question = "How do I rotate an API key?") {
  const trace = new InMemoryTraceSink();
  const runtime = createDocsRuntime(trace);
  try {
    const result = await runtime.run(
      {
        id: "docs-helper",
        name: "Docs helper",
        instructions: "Search the docs, then answer in one sentence.",
        model: "openai:gpt-4o-mini",
        tools: ["search_docs"]
      },
      { input: question },
      { maxToolCalls: 4 } // (1)
    );
    const stop = howItStopped(result, await trace.list(result.traceId));
    console.log(`tool turns: ${stop.toolTurns}, calls run: ${stop.ran}, skipped: ${stop.skipped}`);
    console.log(`answer forced: ${stop.forced ? "yes" : "no"}; answer: ${result.content}`);
    return { result, stop };
  } catch (error) {
    if (!(error instanceof OmegaFinalResponseRequiredError)) throw error;
    console.log(`no answer: ${error.code} (${error.reason})`); // (2)
    return { error };
  }
}
```

<!-- annotations -->
1. At most four calls. Calls past the cap get a failed result without running, and the runtime then asks for the answer. A value that is not a positive integer throws a `RangeError` before any request.
2. The model asked for a tool even on the request that turned tools off, and again on its one retry.

### Read which limit ended the run

<!-- include: examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.ts#L62-L73 -->
```ts
export function howItStopped(result: RunOutput, events: readonly TraceEvent[]) {
  const toolTurns = result.messages.filter(
    (message) => message.role === "assistant" && (message.toolCalls?.length ?? 0) > 0
  ).length;
  const skipped = result.toolResults.filter(
    (call) => call.metadata?.runtimeToolCallBudgetDenied === true // (1)
  ).length;
  const forced = events.some(
    (event) => event.kind === "model.requested" && event.data.finalization === true // (2)
  );
  return { toolTurns, ran: result.toolResults.length - skipped, skipped, forced };
}
```

<!-- annotations -->
1. A call the cap skipped has `ok: false`, the error `Tool call skipped: this run reached its maximum of 4 planned tool calls.`, and `runtimeToolCallBudgetDenied: true` in its metadata.
2. A request that asks for the answer with tools off is recorded as a `model.requested` event with `finalization: true`.
<!-- /steps -->

<details><summary>Source</summary>

The default of 8 turns (`packages/core/src/runtime.ts:1693-1701`); the `maxToolCalls` check before any request (`packages/core/src/runtime.ts:2766-2769`); the tool-call cap ending the tool turns (`packages/core/src/runtime.ts:6806-6826`); the skipped call's result and what the model receives (`packages/core/src/runtime.ts:6894-6942`); the `finalization` flag on `model.requested` (`packages/core/src/runtime.ts:5419`); the one retry, then `OmegaFinalResponseRequiredError` (`packages/core/src/runtime.ts:5676-5687`).

</details>

## Check that it works

The check runs `main()` against four recorded conversations, each a different model behaviour:

<!-- verified-by: examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/ha/limit-turns-and-tool-calls-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/ha/limit-turns-and-tool-calls-check.ts -->
```text
The model searches once, then answers:
tool turns: 1, calls run: 1, skipped: 0
answer forced: no; answer: Open Settings > API keys and choose Rotate.
The model searches once per turn and never stops:
tool turns: 3, calls run: 3, skipped: 0
answer forced: yes; answer: Open Settings > API keys and choose Rotate.
The model asks for three searches per turn:
tool turns: 2, calls run: 4, skipped: 2
answer forced: yes; answer: Open Settings > API keys and choose Rotate.
The model calls a tool even when told to answer:
no answer: OMEGA_FINAL_RESPONSE_REQUIRED (tool_call_during_finalization)
```

- A model that answers on its own does not meet either limit.
- A model that searches once per turn gets three tool turns, then one request with tools off.
- A model that asks for three searches per turn gets four of them. The model receives `{"ok":false,"error":"runtime tool call budget exhausted","maxToolCalls":4}` for each skipped call.
- A model that asks for a tool even when tools are off gets no answer: the run throws after `maxTurns + 2` requests.

## Variations

<!-- tabs -->
<!-- tab: runAgent, turn cap only -->
`runAgent` and `createOmega` take `maxTurns` with their other options. `maxToolCalls` is a per-run option instead: `run: { maxToolCalls }` for `runAgent`, the second argument of `app.run`. With the turn cap only:

<!-- include: examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.ts#L76-L84 -->
```ts
export async function turnCapOnly(question = "How do I rotate an API key?") {
  const agent = {
    name: "Docs helper",
    instructions: "Search the docs, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [searchDocs]
  };
  return runAgent(agent, question, { maxTurns: 3 });
}
```

A model that keeps searching gets three tool turns; the fourth request turns tools off and carries a `[FINAL RESPONSE REQUIRED]` notice.
<!-- tab: One cap for several runs -->
`toolCallBudget` is the tool-call cap held by your code and shared by every run you give it, such as a parent run and the runs it starts. [maxToolCalls and toolCallBudget](../../components/runtime-and-context-options.md#maxtoolcalls-and-toolcallbudget) shows one.
<!-- /tabs -->

## Limits

> [!WARNING]
> **Limits.**
> - In a routed handoff chain, `app.run` gives every hop its own `maxToolCalls` count. Share one `toolCallBudget` to cap the whole chain.
> - On the last two tool turns every request carries a fixed `[BUDGET]` notice in its system prompt, worded for file deliverables as well as answers. `maxTurns: 1` and `unboundedTurns: true` leave it out.
> - A run that throws `OmegaFinalResponseRequiredError` returns no result, so its tool results and token usage are not reported.

<details><summary>Source</summary>

The `[BUDGET]` notice and when it is added (`packages/core/src/runtime.ts:4942-4956`, `packages/core/src/runtime.ts:5214-5222`).

</details>

## If something goes wrong

- [Running agents](../../help/troubleshooting/running-agents.md): `OmegaFinalResponseRequiredError` and the other errors a run throws.
- [Error reference](../../reference/errors/index.md): every error class and its `code`.

## Related

<!-- cards -->
- [Runtime and context](../../components/runtime-and-context.md#limits-on-a-run): every limit on a run.
- [Runtime options](../../components/runtime-and-context-options.md#maxtoolcalls-and-toolcallbudget): `maxToolCalls` and `toolCallBudget`, option by option.
- [Agent options](../../components/agents-options.md#turn-limits-maxturns-and-unboundedturns): the turn limit, request by request.
- [Cap spend](../models/cap-spend.md): stop a run by tokens or US dollars instead.
<!-- /cards -->
