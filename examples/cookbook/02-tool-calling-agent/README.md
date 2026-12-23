# 02 · Tool-calling agent: a pricing calculator
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/02-tool-calling-agent/index.test.mjs -->

Demonstrates: [Tools](../../../docs/public-docs/components/tools.md) · [Agents](../../../docs/public-docs/components/agents.md) · [Define a validated tool](../../../docs/public-docs/how-to/tools/define-a-validated-tool.md) · [Limit turns and tool calls](../../../docs/public-docs/how-to/agents/limit-turns-and-tool-calls.md) · [Read token usage](../../../docs/public-docs/how-to/agents/read-token-usage.md)

You build a pricing agent with two tools, `get_price` and `quote_order`, whose input schemas do the validation. In one turn the model asks for both tools, and one call has a bad argument.

The runtime rejects that call before the tool runs and tells the model why. The model fixes the call, then answers from the tool results.

You get every tool result back, the rejected one included, and the token usage summed over the run.

## When to use

- **A tool's arguments must be checked before it runs.** The input schema rejects a bad call. See [1. Two tools whose schemas do the validation](#1-two-tools-whose-schemas-do-the-validation).
- **The model calls several tools in one turn.** See [2. The scripted model](#2-the-scripted-model).
- **You must bound how many turns a run takes.** See [3. The agent, and how many turns it gets](#3-the-agent-and-how-many-turns-it-gets).

## When not to use

- **The tool is a REST API with an OpenAPI document.** Import it instead: [15 · REST API agent from OpenAPI](../15-rest-api-agent-openapi/README.md).
- **You need the answer itself as typed JSON, not tool calls.** Use [07 · Structured extraction](../07-structured-extraction/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/02-tool-calling-agent/index.test.mjs -->
```bash
node examples/cookbook/02-tool-calling-agent/index.mjs
```

<!-- output-of: node examples/cookbook/02-tool-calling-agent/index.mjs -->
```text
answer: One widget is $12.50. Three widgets come to $37.50 plus $3.00 tax: $40.50 in total.
tool get_price ok=true -> {"sku":"widget","unitPriceUsd":12.5}
tool quote_order ok=false -> Invalid input for quote_order: input.quantity must be a integer. Fix the arguments and call the tool again.
tool quote_order ok=true -> {"sku":"widget","quantity":3,"unitPriceUsd":12.5,"subtotalUsd":37.5,"taxUsd":3,"totalUsd":40.5}
usage: {"inputTokens":887,"outputTokens":91,"totalTokens":978}
```

The usage figures are scripted in this run. A live model reports its own.
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/02-tool-calling-agent/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/02-tool-calling-agent/index.mjs
```

The live run passes `maxTurns: 1`: one turn to call tools, which may call both at once, and one turn to answer with tools switched off. That is usually two model calls, and the recipe refuses a fourth. A live model usually sends valid arguments, so the keyless run is where you see validation happen.
<!-- /tabs -->

## How it works

### 1. Two tools whose schemas do the validation

<!-- include: examples/cookbook/02-tool-calling-agent/index.mjs#L14-L44 -->
```js
import { runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const CATALOG_USD = { widget: 12.5, gadget: 7.25, gizmo: 40 };
const SKUS = Object.keys(CATALOG_USD);
const cents = (amount) => Math.round(amount * 100) / 100;

// 1. Two tools. The input schemas are the validation: the runtime checks every call against them
//    (types, enum, minimum, maximum) and rejects a bad call before the tool body runs.
export const getPrice = tool({
  name: "get_price",
  description: "Unit price in USD of one catalog item.",
  inputSchema: { sku: { type: "string", enum: SKUS } },
  execute: ({ sku }) => ({ sku, unitPriceUsd: CATALOG_USD[sku] })
});

export const quoteOrder = tool({
  name: "quote_order",
  description: "Price an order of one catalog item: unit price times quantity, plus sales tax, in USD.",
  inputSchema: {
    sku: { type: "string", enum: SKUS },
    quantity: { type: "integer", minimum: 1, maximum: 1000 },
    taxPercent: { type: "number", minimum: 0, maximum: 25 }
  },
  execute: ({ sku, quantity, taxPercent }) => {
    const subtotalUsd = cents(CATALOG_USD[sku] * quantity);
    const taxUsd = cents((subtotalUsd * taxPercent) / 100);
    return { sku, quantity, unitPriceUsd: CATALOG_USD[sku], subtotalUsd, taxUsd, totalUsd: cents(subtotalUsd + taxUsd) };
  }
});
```

Each property in the shorthand map can itself be a JSON Schema. `tool()` keeps those as written, marks every property required and sets `additionalProperties: false`.

Input validation is on by default. Before a tool body runs, the runtime checks arguments against its supported JSON Schema subset: types, properties, required fields, constants/enums, items and bounds, plus local references, composition, patterns and known formats. See [Limits](#limits) for supported keywords and unsupported cases, including unknown formats and remote references.

A call that fails the check never reaches `execute`. It becomes a tool result with `ok: false`, `content: null` and an `error` that lists every violation. The model receives that error as `{ "ok": false, "error": "…" }` and can retry.

The body also gets the call's id as an extra `callId` field in its input, which is why the test strips it before it compares arguments.

<details><summary>Source</summary>

The validator and the keywords it covers: `packages/core/src/tool-contract.ts:61-69`. The registry runs it before the body and returns `ok: false` with `Invalid input for <tool>: …` (`packages/core/src/tools.ts:631-665`), and the runtime calls that check before approval or execution (`packages/core/src/runtime.ts:7230-7248`). A failed result reaches the model as `{ ok: false, error }` (`packages/core/src/runtime.ts:7259-7268`). The body is called with `{ ...call.arguments, callId }` (`packages/core/src/runtime.ts:8285-8287`). Validation is on unless `validateToolInput` is `false` (`packages/core/src/runtime.ts:1633-1637`).

</details>

### 2. The scripted model

<!-- include: examples/cookbook/02-tool-calling-agent/index.mjs#L46-L78 -->
```js
// 2. The scripted model. Turn 1 calls both tools at once, passing quantity as the string "3" (a
//    real model mistake). Turn 2 retries with the integer 3. Turn 3 answers from the results.
//    The usage numbers are scripted too; a live model reports its own.
export const SCRIPTED_TURNS = [
  {
    content: "",
    toolCalls: [
      { id: "call_price", name: "get_price", arguments: { sku: "widget" } },
      { id: "call_quote", name: "quote_order", arguments: { sku: "widget", quantity: "3", taxPercent: 8 } }
    ],
    usage: { inputTokens: 210, outputTokens: 38, totalTokens: 248 }
  },
  {
    content: "",
    toolCalls: [{ id: "call_quote_retry", name: "quote_order", arguments: { sku: "widget", quantity: 3, taxPercent: 8 } }],
    usage: { inputTokens: 305, outputTokens: 22, totalTokens: 327 }
  },
  (request) => {
    const outputs = toolOutputs(request);
    const price = outputs.find((item) => item.name === "get_price").output;
    const quote = outputs.findLast((item) => item.name === "quote_order").output;
    return {
      content:
        `One widget is $${price.unitPriceUsd.toFixed(2)}. Three widgets come to $${quote.subtotalUsd.toFixed(2)} ` +
        `plus $${quote.taxUsd.toFixed(2)} tax: $${quote.totalUsd.toFixed(2)} in total.`,
      usage: { inputTokens: 372, outputTokens: 31, totalTokens: 403 }
    };
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-pricing", turns: SCRIPTED_TURNS }, maxCalls: 3 });
}
```

One model turn can ask for several tools. The runtime runs every call in the turn and sends all the results back, in call order, before it calls the model again. The final turn reads the results with [`toolOutputs(request)`](../../../docs/public-docs/reference/core/testing.md#tooloutputs) from `@omega/core/testing`, so the answer's numbers come from the tools, not from the script.

### 3. The agent, and how many turns it gets

<!-- include: examples/cookbook/02-tool-calling-agent/index.mjs#L80-L99 -->
```js
// 3. The agent. `maxTurns` bounds how many turns may call tools; after the last one the runtime asks
//    the model for an answer with tools switched off. Live runs pass maxTurns: 1: two calls, three at most.
export async function runPricingAgent({
  model = createModel(),
  question = "How much is one widget, and what do three widgets cost with 8% sales tax?",
  maxTurns
} = {}) {
  return runAgent(
    {
      name: "Pricing calculator",
      instructions:
        "You quote prices from the catalog. Never do arithmetic yourself: call get_price for unit prices and " +
        "quote_order for order totals. Call every tool you need in the same turn, then answer in one or two sentences.",
      model: model.id,
      tools: [getPrice, quoteOrder]
    },
    question,
    { providers: [model], ...(maxTurns !== undefined ? { maxTurns } : {}) }
  );
}
```

`maxTurns` bounds how many model turns may call tools, and defaults to 8. When the last allowed turn still calls tools, the runtime makes one more model call with `toolChoice: "none"` and asks for the answer. If the model calls a tool anyway, the runtime refuses the call, allows exactly one more turn without tools, and then fails the run with `OmegaFinalResponseRequiredError`.

`result.usage` adds up `inputTokens`, `outputTokens` and `totalTokens` over every model call in the run: 210 + 305 + 372 = 887 input tokens here. It is absent when the provider reports no usage.

<details><summary>Source</summary>

The option, its default and the final no-tools turn: `packages/core/src/runtime.ts:1693-1701`, `packages/core/src/runtime.ts:2383`, `packages/core/src/runtime.ts:4527-4529`. A tool call on the final turn is refused once, then the run fails (`packages/core/src/runtime.ts:6136-6149`). Usage is summed per field over the run's model calls (`packages/core/src/runtime.ts:4041-4052`).

</details>

## What the test checks

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- `toolResults` holds three entries in order: the price (`ok: true`), the rejected quote (`ok: false`, `content: null`, `Invalid input for quote_order: input.quantity …`) and the corrected quote with `totalUsd: 40.5`;
- the `quote_order` body runs once, for the valid retry only, and the model's second call is shown the rejection before it retries;
- `usage` is the sum of the three scripted turns;
- an unknown SKU, a zero quantity and an 80% tax come back together in one error, and the tool body never runs;
- `maxTurns: 1` gives two model calls, the second with `toolChoice: "none"`;
- `node examples/cookbook/02-tool-calling-agent/index.mjs` exits 0 and prints the answer and the rejected call.

## Limits

> [!WARNING]
> **Limits.**
> - Validation checks the keywords listed above, plus `pattern`, the common `format`s, `anyOf`, `oneOf`, `allOf`, `not` and a local `$ref`. An unknown `format`, a remote `$ref` and rarer keywords such as `multipleOf` reach the model in the schema but are not enforced. Check them in `execute` ([details](../../../docs/public-docs/help/known-issues.md#schema-validation-checks-a-subset-of-json-schema)).
> - `validateToolInput: false` in the `runAgent` options turns validation off for every tool of the run, and bad arguments then reach your code.

<details><summary>Source</summary>

The validator's supported keywords: `packages/core/src/tool-contract.ts:61-69`. The validation option applies to newly created registries (`packages/core/src/runtime.ts:2104-2115`). `createOmega` normalizes the app's tools and adds agent tools to that registry (`packages/core/src/framework.ts:1757`, `packages/core/src/framework.ts:1818-1820`); arrays and live tool sources validate unless `validateToolInput` is `false`, while an existing `ToolRegistry` keeps its own setting (`packages/core/src/framework.ts:5515-5527`).

</details>

## Try this

- Add a SKU to `CATALOG_USD`. The `enum` in both schemas follows it, because it is built from the catalog keys.
- Put a business rule in `quote_order`, such as a stock limit, and throw when it is broken. A thrown error also comes back as `ok: false`, but only after the body has run.
- Pass `validateToolInput: false` next to `providers` and run it keyless. The string `"3"` now reaches `execute`, and both `quote_order` calls come back `ok: true`.

## Next

<!-- cards -->
- [01 · Your first agent](../01-first-agent/README.md): the one-tool version of this recipe.
- [Tools](../../../docs/public-docs/components/tools.md): every option of a tool, and the order of checks on every call.
- [Handle a failing tool](../../../docs/public-docs/how-to/tools/handle-a-failing-tool.md): what the model sees when a tool fails, and how to shape it.
- [Agents: limit turns](../../../docs/public-docs/components/agents.md#limit-turns): `maxTurns`, `maxToolCalls` and the final answer turn.
<!-- /cards -->
