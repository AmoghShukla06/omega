# Cancel a run
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/agents/ha/cancel-a-run.ts evidence=ci-replay applies-to=sdk -->

Cancel a run with an `AbortSignal` when a user presses stop or a deadline passes, and tell the two apart.

## When to use

- **A user presses stop** in a chat or web UI ([steps](#steps)).
- **A request has a deadline,** such as an HTTP timeout ([Give the run one signal](#give-the-run-one-signal-for-a-stop-and-a-deadline)).
- **A slow tool must stop with the run.** Pass the signal on ([Pass the signal on in slow tools](#pass-the-signal-on-in-slow-tools)).

<details><summary>Source</summary>

The live test runs this on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/agents/ha/cancel-a-run.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the model called the 5-second `build_report`; a 4-second deadline ended the run as `the deadline passed` after 4002 ms, and a stop after 3 seconds as `stopped by the user` after 3000 ms.

</details>

## When not to use

- **The run loops on tools.** Cap turns or calls instead ([Limit turns and tool calls](limit-turns-and-tool-calls.md)).
- **You want a cost limit, not a time limit** ([Cap spend](../models/cap-spend.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)). The check below needs no API key.
- Read [Cancel a run](../../components/runtime-and-context.md#cancel-a-run) on the runtime page for what the signal reaches.

## Steps

<!-- steps -->
### Pass the signal on in slow tools

The runtime hands the run's signal to every tool as `context.signal`. A tool that does slow work should pass it to that work, so the work stops with the run.

<!-- include: examples/docs/how-to/agents/ha/cancel-a-run.ts#L4-L22 -->
```ts
import { setTimeout as sleep } from "node:timers/promises";
import { agent, createOmega, createProviderFromModel, runAgent, tool } from "@omega/core";

export const buildReport = tool({
  name: "build_report",
  description: "Build the sales report for one quarter.",
  inputSchema: { quarter: "string" },
  execute: async ({ quarter }: { quarter: string }, context) => {
    await sleep(5_000, undefined, { signal: context.signal }); // (1)
    return { quarter, rows: 1_200 };
  }
});

export const reportWriter = agent({
  name: "Report writer",
  instructions: "Build the report, then summarise it in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [buildReport]
});
```

<!-- annotations -->
1. A stand-in for your slow call. Pass the signal the same way to `fetch(url, { signal })`, a database driver or a child process.

### Give the run one signal for a stop and a deadline

`AbortSignal.any` combines a stop button and a timeout into one signal. Pass it as the run option `signal`.

<!-- include: examples/docs/how-to/agents/ha/cancel-a-run.ts#L25-L37 -->
```ts
export async function main(stop = new AbortController(), deadlineMs = 30_000) {
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(deadlineMs)]); // (1)
  try {
    const result = await runAgent(reportWriter, "Summarise the Q3 sales report.", {
      run: { signal } // (2)
    });
    console.log(`answer: ${result.content}`);
    return "answered";
  } catch (error) {
    console.log(`cancelled: ${whyCancelled(error)}`);
    return "cancelled";
  }
}
```

<!-- annotations -->
1. Fires on whichever comes first: `stop.abort()`, or 30 seconds.
2. `runAgent` takes it under `run`; `app.run` and `session.run` take it as a call option.

### Tell a deadline from a stop

A cancelled run rejects with the signal's reason: a `TimeoutError` from `AbortSignal.timeout`, and an `AbortError` from `abort()` with no argument.

<!-- include: examples/docs/how-to/agents/ha/cancel-a-run.ts#L40-L45 -->
```ts
export function whyCancelled(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return "the deadline passed"; // (1)
  if (name === "AbortError") return "stopped by the user";
  throw error; // (2)
}
```

<!-- annotations -->
1. The deadline passed before the run ended.
2. Anything else is a real failure, such as a vendor error: rethrow it.
<!-- /steps -->

<details><summary>Source</summary>

The signal on the run input and on the tool context (`packages/core/src/types.ts:1538-1542`, `packages/core/src/types.ts:1799-1807`); the runtime putting it on the tool context (`packages/core/src/runtime.ts:8553`); the run rejecting with the signal's reason when it is an `Error`, and otherwise with `Runtime run aborted.` (`packages/core/src/runtime.ts:11611-11619`).

</details>

## Check that it works

The check runs `main()` three times against a recorded OpenAI reply that asks for `build_report`, and cancels each run a different way:

<!-- verified-by: examples/docs/how-to/agents/ha/cancel-a-run.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/ha/cancel-a-run-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/ha/cancel-a-run-check.ts -->
```text
A deadline of 100 ms, while the report builds:
cancelled: the deadline passed
model requests sent: 1
Stop pressed 100 ms in:
cancelled: stopped by the user
model requests sent: 1
Stop pressed before the run starts:
cancelled: stopped by the user
model requests sent: 0
```

The first two runs end while `build_report` works: the tool stops long before its five seconds are up, and no second model request is sent. A signal that is already aborted rejects the run before its first model request.

<details><summary>Source</summary>

The abort checks before the first request (`packages/core/src/runtime.ts:4013-4016`) and at the start of every turn (`packages/core/src/runtime.ts:4829`).

</details>

## Variations

<!-- tabs -->
<!-- tab: An app's session -->
A session takes the signal per call, like `app.run`. `app.session()` does not keep a signal for its runs, so pass it on every call:

<!-- include: examples/docs/how-to/agents/ha/cancel-a-run.ts#L48-L55 -->
```ts
export async function inASession(signal: AbortSignal) {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [reportWriter]
  });
  const chat = app.session({ id: "reports-q3" });
  return chat.run("Summarise the Q3 sales report.", { signal }); // (1)
}
```

<!-- annotations -->
1. The call's signal.
<!-- tab: Your own reason -->
`stop.abort(reason)` with an `Error` rejects the run with that same error, so you can carry why the run stopped, for example `new Error("user closed the tab")`. A reason that is not an `Error`, such as a string, gives a plain `Error` that says what was cut short, such as `Runtime run aborted.`
<!-- /tabs -->

<details><summary>Source</summary>

A session keeps its identity and metadata, not a signal (`packages/core/src/framework.ts:2748-2761`). The messages for a reason that is not an `Error` (`packages/core/src/runtime.ts:11611-11619`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The runtime waits for the tools that are running. A tool that ignores `context.signal` holds the rejection back for as long as it runs, and the runtime cannot stop work that the tool started.
> - A cancelled run returns no result, so its tool results and token usage are not reported. [Read token usage](read-token-usage.md) shows how a ledger still counts its calls.
> - A workflow takes `signal` in its run input (`app.runWorkflow(flow, input, { signal })`): the step in flight is aborted, nothing is retried and the run ends `failed`.
> - Cancelling a durable run that a worker in another process has claimed takes effect at that worker's next heartbeat (`heartbeatIntervalMs`). See [Durable runs](../../orchestration/durable-runs.md#options).

<details><summary>Source</summary>

The tool calls of a turn are awaited without the signal (`packages/core/src/runtime.ts:8772-8809`), and the signal is checked again only when the next turn starts (`packages/core/src/runtime.ts:4829`). A tool body the runtime does not own keeps working unless it stops on `context.signal` (`packages/core/src/types.ts:1799-1807`).

</details>

## If something goes wrong

- [Running agents](../../help/troubleshooting/running-agents.md): errors a run throws, including an aborted run.
- [Model provider errors](../../help/troubleshooting/model-provider-errors.md): the vendor errors `whyCancelled` rethrows.

## Related

<!-- cards -->
- [Runtime and context](../../components/runtime-and-context.md#cancel-a-run): what the signal reaches, and the tool context.
- [Runtime options](../../components/runtime-and-context-options.md#signal-and-journal): `signal` as a runtime run option.
- [Limit turns and tool calls](limit-turns-and-tool-calls.md): end a run by counting instead of by time.
- [Stream tokens](../models/stream-tokens.md): live text and publication after runtime checks.
<!-- /cards -->
