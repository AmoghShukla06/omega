# Handle a failing tool
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht1/handle-a-failing-tool.ts applies-to=sdk -->

Let the model recover when a tool throws, and find every failed call in the run's result so your code can log or alert on it.

## When to use

- **A lookup can miss,** and the model can try again with better input ([steps](#steps)).
- **You alert on failed calls** after a run ([Run the agent and read the failed calls](#run-the-agent-and-read-the-failed-calls)).
- **An outside service can fail** mid-run and the agent should say so ([Throw an error the model can act on](#throw-an-error-the-model-can-act-on)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/tools/ht1/handle-a-failing-tool.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the first call failed with `No order 1001. Order ids look like A-1001.`, the model called again with `A-1001`, and answered "Order A-1001 has been shipped." The failed call stayed in `result.toolResults`.

</details>

## When not to use

- **The arguments are invalid.** A schema refuses them before your code runs ([Define a validated tool](define-a-validated-tool.md)).
- **The model keeps repeating the same failing call** ([Stop a stuck loop](../agents/stop-a-stuck-loop.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- No API key: the check below replays recorded model turns.
- Read [Tools](../../components/tools.md) first, and [Define a validated tool](define-a-validated-tool.md) for failures the schema catches before a tool runs.

## Steps

<!-- steps -->
### Throw an error the model can act on

When a tool cannot do what it was asked, throw an `Error`. Its message is all the model receives about the failure, so write it for the model: what went wrong, and what a valid call looks like.

<!-- include: examples/docs/how-to/tools/ht1/handle-a-failing-tool.ts#L4-L21 -->
```ts
import { runAgent, tool } from "@omega/core";

const ORDERS: Record<string, { status: string }> = { "A-1001": { status: "shipped" } };

// Step 1: throw an error the model can act on.
export const getOrder = tool({
  name: "get_order",
  description: "The shipping status of one order.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    if (order === undefined) {
      throw new Error(`No order ${orderId}. Order ids look like A-1001.`); // (1)
    }
    return { orderId, status: order.status };
  }
});
```

<!-- annotations -->
1. Only the message is sent, not the stack. A thrown value that is not an `Error` is sent as its string form.

### Run the agent and read the failed calls

The runtime catches the throw, fails that one call, and gives the model another turn. The run resolves as usual, and `result.toolResults` holds every call, failed ones included:

<!-- include: examples/docs/how-to/tools/ht1/handle-a-failing-tool.ts#L24-L40 -->
```ts
export async function main() {
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look orders up with get_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getOrder]
    },
    "Where is order 1001?"
  );
  // Then find the failed calls in the result.
  for (const call of result.toolResults.filter((c) => !c.ok)) {
    console.log(`failed: ${call.name} (${call.id}) -> ${call.error}`); // (1)
  }
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. A failed call has `ok: false`, `content: null` and the message in `error`. `call.id` is the id the model gave the call.
<!-- /steps -->

## Check that it works

The check replays three model turns: a call with `1001`, a call with `A-1001`, and the answer. It then prints what the model was sent for the failed call:

<!-- verified-by: examples/docs/how-to/tools/ht1/handle-a-failing-tool.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/handle-a-failing-tool-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/handle-a-failing-tool-check.ts -->
```text
failed: get_order (call_1) -> No order 1001. Order ids look like A-1001.
answer: Order A-1001 has shipped.
sent to the model for call_1: {"ok":false,"error":"No order 1001. Order ids look like A-1001."}
```

The model read the hint in the message, called `get_order` again with `A-1001`, and answered from that result. The test also checks that the run made its third model request after the throw, rather than rejecting.

<details><summary>Source</summary>

`ToolRegistry.execute` turns a thrown error into a result with `ok: false`, `content: null` and the error's message (`packages/core/src/tools.ts:941-971`). The runtime sends a failed call to the model as `{ ok: false, error }` and a successful one as its content (`packages/core/src/runtime.ts:8562-8569`).

</details>

## Variations

<!-- tabs -->
<!-- tab: Return the outcome -->
When "not found" is an answer the model should work with, return it instead of throwing. The call then has `ok: true`, and the model is sent your object as it is:

<!-- include: examples/docs/how-to/tools/ht1/handle-a-failing-tool.ts#L43-L52 -->
```ts
export const findOrder = tool({
  name: "find_order",
  description: "The shipping status of one order, or found: false.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    return order === undefined ? { orderId, found: false } : { orderId, found: true, ...order };
  }
});
```

Throw for failures you want counted as failures, and return for outcomes. Code that alerts on `ok: false` then sees only real failures.
<!-- tab: Bad arguments -->
Arguments that break the tool's schema fail before the body runs, with `Invalid input for <tool>: …`, and reach the model the same way. See [Define a validated tool](define-a-validated-tool.md).
<!-- /tabs -->

## Limits

> [!WARNING]
> **Limits.**
> - The trace keeps a failed call's message with secret-shaped values redacted and cut to 2,000 characters. `result.toolResults` has it in full.
> - By default the runtime sets no time limit on a tool body: a call that does not settle holds the run. Set `toolTimeoutMs` on the app or `annotations.timeoutMs` on the tool to race asynchronous tool results against a timer. If the timer wins, the call fails with a timeout error and its `context.signal` is aborted. The timer cannot interrupt synchronous execution. An asynchronous body that ignores the signal can keep running in the background.
> - The message is screened by `redactToolResultSecrets` (on unless set to `false`), which catches only secret-named fields and secret-shaped strings. Keep credentials and internal detail out of it. See [Screen tool output for secrets](../../components/tools-runtime-controls.md#screen-tool-output-for-secrets).

<details><summary>Source</summary>

The `tool.finished` trace event carries the call's name, id, `ok` and metadata, and for a failed call its error, redacted and bounded (`packages/core/src/runtime.ts:8551-8561`). The registry races the tool body against a timer only when a limit is set (`packages/core/src/tools.ts:785`, `packages/core/src/tools.ts:828-839`), and the timer aborts the call's signal (`packages/core/src/tool-guards.ts:78-107`). A failed call's message goes in `{ ok: false, error }`, injection-screened by default (`packages/core/src/runtime-tool-result-screen.ts:403-413`).

</details>

## If something goes wrong

- **The model calls the failing tool again with the same arguments.** Make the message say what to change. A run stops calling tools after `maxTurns` model turns, 8 by default; see [Limit turns and tool calls](../agents/limit-turns-and-tool-calls.md).
- **`tool '<name>' is not permitted for agent '<id>' (not in its runtime tool allowlist).`** This failure is not a throw: the model called a tool that is not in the agent's `tools` list, so no body ran. See [How it behaves under failure](../../components/tools.md#how-it-behaves-under-failure).
- [Tools and MCP troubleshooting](../../help/troubleshooting/tools-and-mcp.md) lists the other tool errors.

<details><summary>Source</summary>

`maxTurns` bounds the turns that may call tools, 8 by default (`packages/core/src/runtime.ts:1693-1701`, `packages/core/src/runtime.ts:2383`); the allowlist check refuses a call before any body runs (`packages/core/src/runtime.ts:7138-7168`).

</details>

## Related

<!-- cards -->
- [Tools: how it behaves under failure](../../components/tools.md#how-it-behaves-under-failure): every kind of failed call, and what throws instead.
- [Define a validated tool](define-a-validated-tool.md): refuse bad arguments before the body runs.
- [Cookbook 02 · Tool-calling agent](../../../../examples/cookbook/02-tool-calling-agent/README.md): a rejected call and its retry in one run.
<!-- /cards -->
