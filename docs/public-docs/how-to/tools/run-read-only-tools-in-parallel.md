# Run read-only tools in parallel
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel.ts applies-to=sdk -->

Let the read-only tool calls of one model turn run at the same time, so a turn that fetches several things takes about as long as the slowest fetch.

## When to use

- **A turn fetches several things** that do not depend on each other ([steps](#steps)).
- **Slow lookups dominate a run's time,** such as web pages or APIs ([Set `toolConcurrency` on the run](#set-toolconcurrency-on-the-run)).
- **Writes must still run one at a time** ([Leave the write unannotated](#leave-the-write-unannotated)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the model asked for three pages in one turn, and the timeline shows all three `start fetch_page` lines before the first `end`.

</details>

## When not to use

- **Each call depends on the one before.** Parallel runs gain nothing; leave `toolConcurrency` unset ([Set `toolConcurrency` on the run](#set-toolconcurrency-on-the-run)).
- **Many independent tasks, not tool calls.** Fan out to workers ([Fan out research](../multi-agent/fan-out-research.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Tools](../../components/tools.md), in particular [parallel calls](../../components/tools-options.md#parallel-calls-readonly-and-metadata).

## Steps

<!-- steps -->
### Mark the lookup read-only

A call may run in parallel only when its tool says it changes nothing:

<!-- include: examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel.ts#L4-L21 -->
```ts
import { runAgent, tool } from "@omega/core";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createTools(timeline: string[]) {
  // Step 1: mark the lookup read-only.
  const fetchPage = tool({
    name: "fetch_page",
    description: "Fetch one page of the product docs by path.",
    inputSchema: { path: "string" },
    annotations: { readOnly: true }, // (1)
    execute: async ({ path }: { path: string }) => {
      timeline.push(`start fetch_page ${path}`);
      await wait(50); // (2)
      timeline.push(`end   fetch_page ${path}`);
      return { path, title: path.slice(1).replace(/-/g, " ") };
    }
  });
```

<!-- annotations -->
1. `readOnly: true` is your promise that a call changes nothing. The runtime does not check it.
2. Stands in for a slow network call.

### Leave the write unannotated

A tool without `readOnly` runs alone. The calls before it finish first, and later calls start only after it ends:

<!-- include: examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel.ts#L23-L37 -->
```ts
  // Step 2: leave the write unannotated.
  const saveSummary = tool({
    name: "save_summary",
    description: "Save a summary of the pages you read.",
    inputSchema: { text: "string" }, // (1)
    execute: async ({ text }: { text: string }) => {
      timeline.push("start save_summary");
      await wait(5);
      timeline.push("end   save_summary");
      return { saved: text.length };
    }
  });

  return [fetchPage, saveSummary];
}
```

<!-- annotations -->
1. No annotations: the runtime treats every call as a write.

### Set `toolConcurrency` on the run

`toolConcurrency` is how many read-only calls of one turn may run at once. It is an option of `runAgent` and of `createOmega`, and it defaults to 1:

<!-- include: examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel.ts#L39-L55 -->
```ts
// Step 3: set toolConcurrency on the run.
export async function main(toolConcurrency = 4) {
  const timeline: string[] = [];
  const result = await runAgent(
    {
      name: "Docs researcher",
      instructions: "Fetch every page you need in one turn, save a summary, then answer briefly.",
      model: "openai:gpt-4o-mini",
      tools: createTools(timeline)
    },
    "Summarise the install, quickstart and tools pages.",
    { toolConcurrency } // (1)
  );
  for (const line of timeline) console.log(line);
  console.log(`results: ${result.toolResults.map((call) => call.id).join(", ")}`); // (2)
  return { result, timeline };
}
```

<!-- annotations -->
1. Up to four read-only calls at once.
2. Results come back in the order the model asked for them, whichever call finished first.
<!-- /steps -->

<details><summary>Source</summary>

A call runs alone unless its tool is `readOnly`, needs no approval, has no `repeatPolicy` and is not marked serial (`packages/core/src/runtime.ts:9127-9144`). Serial calls are barriers, and runs of the others fan out up to the limit, with results kept in input order (`packages/core/src/tool-dispatch.ts:34-57`). The default is 1 (`packages/core/src/runtime.ts:2471`).

</details>

## Check that it works

The check runs the example against two recorded model replies. The model asks for three fetches and a save in one turn:

<!-- verified-by: examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel-output.ts -->
```text
start fetch_page /install
start fetch_page /quickstart
start fetch_page /tools
end   fetch_page /install
end   fetch_page /quickstart
end   fetch_page /tools
start save_summary
end   save_summary
results: fetch_1, fetch_2, fetch_3, save_1
```

All three fetches start before the first one ends. The save starts only after the last fetch ends. With the default of 1, each fetch ends before the next starts.

## Variations

- **Per agent.** Pass `toolConcurrency` to `agent()` (or set it on an `AgentSpec`) to override the app's value for that agent.
- **A read that must still run alone.** Add `metadata: { executionOrder: "serial" }` to a read-only tool whose result depends on the calls before it, such as a read of a shared browser page ([parallel calls](../../components/tools-options.md#parallel-calls-readonly-and-metadata)).
- **From the CLI.** `omega run` runs up to four read-only calls of one turn at once, and so does the app `omega init` writes. Set `toolConcurrency: 1` in the agent spec, or on the runtime in the generated `src/index.ts`, to run every call in turn.
- **Cap the calls a run may make.** `maxToolCalls` refuses calls past a limit ([limits on a run](../../components/runtime-and-context.md#limits-on-a-run)).
- **Keep big results small.** Show the model a summary with `projectResultForModel` ([cookbook 21](../../../../examples/cookbook/21-parallel-readonly-research/README.md)).

<details><summary>Source</summary>

An agent's `toolConcurrency` takes precedence over the runtime's (`packages/core/src/runtime.ts:9146-9152`); `agent()` copies its `toolConcurrency` option onto the spec (`packages/core/src/framework.ts`). `omega run` builds its runtime with `toolConcurrency: 4` (`packages/cli/src/cli-main.ts:1701`), and so does the `src/index.ts` that `omega init` writes (`packages/cli/src/init-command.ts:600`).

</details>

> [!WARNING]
> **Limits.**
> - `readOnly: true` is also your word that a call is safe to run beside the other read-only calls of its turn; nothing else checks it. A read-only tool that keeps state between calls, such as a cursor, a page token or one shared page or process, needs `metadata: { executionOrder: "serial" }` so it runs alone.
> - A call that needs approval, a tool with a `repeatPolicy`, and a tool without `readOnly` run alone, whatever `toolConcurrency` says.
> - With `approvalRequired` and a `toolConcurrency` above 1, the runtime reads the callback when it places a call. A reason it gives is kept for the approval check. After no reason, the check reads the callback again when the call is about to run, so a call placed before the host switched to a stricter posture is still asked about, though the reads beside it may be running. A callback whose answer depends on what earlier calls of the same turn returned needs `toolConcurrency: 1`.
> - A runtime that sets both `approvalRequired` and a `beforeTool` [middleware](../../components/middleware-and-wrappers.md#run-middleware) runs every call alone, because an edit can change whether a call needs approval, unless the middleware declares with `editsArguments` that it leaves the call alone.
> - `maxToolCalls` passed to `app.run` or `runAgent({ run })` caps each agent run, so every hop of a routed handoff gets the full cap; pass one `toolCallBudget` to cap the whole chain.

<details><summary>Source</summary>

The scheduler reads `approvalRequired` last, only for a call that could otherwise run beside others, and keeps the answer (`packages/core/src/runtime.ts:9142`, `packages/core/src/runtime.ts:14220-14236`). The approval check of that call takes a reason from that answer instead of reading the callback again, unless the call's arguments changed since; after no reason it reads the callback again (`packages/core/src/runtime.ts:10918`, `packages/core/src/runtime.ts:14243-14254`).

</details>

## If something goes wrong

- The calls still run one at a time: check that each tool has `readOnly: true`, needs no approval at your threshold, and that the run sets `toolConcurrency` above 1. See [Tools and MCP](../../help/troubleshooting/tools-and-mcp.md).
- The turn is no faster: the model asked for the lookups in separate turns. Only the calls of one turn fan out, so tell the model to request every lookup it needs at once, as this agent's instructions do.

<details><summary>Source</summary>

The runtime dispatches the tool calls of one model response together (`packages/core/src/runtime.ts:9171-9208`).

</details>

## Related

<!-- cards -->
- [Cookbook 21 · Parallel read-only research](../../../../examples/cookbook/21-parallel-readonly-research/README.md): concurrency, call caps, projection and repeat policy together.
- [Tools](../../components/tools-options.md#parallel-calls-readonly-and-metadata): `readOnly`, `metadata` and the order of checks on a call.
- [Require approval](require-approval.md): gated calls, which run one at a time.
<!-- /cards -->
