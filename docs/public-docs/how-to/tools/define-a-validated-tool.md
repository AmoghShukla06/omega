# Define a validated tool
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht1/define-a-validated-tool.ts applies-to=sdk -->

Give a tool a schema so the runtime refuses bad arguments before your code runs, and the model reads why and calls again.

## When to use

- **A tool takes values from a fixed set** or a range ([steps](#steps)).
- **Bad arguments must not reach your code,** such as a negative quantity ([Describe the arguments](#describe-the-arguments)).
- **The model should fix its own mistake** from the error it reads ([Run it and read what was refused](#run-it-and-read-what-was-refused)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/tools/ht1/define-a-validated-tool.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the call passed the schema: `quote_order ok=true -> {"sku":"widget","quantity":3,"totalUsd":37.5}`, answer "Three widgets cost $37.50."

</details>

## When not to use

- **The check needs data,** such as "the order exists". Check inside `execute` and throw ([Handle a failing tool](handle-a-failing-tool.md)).
- **The tool comes from an API document.** Its schema comes with it ([Call a REST API](call-a-rest-api.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- No API key: the check below replays recorded model turns.
- Read [Tools](../../components/tools.md) first. Every option of `tool()` is in its [Options](../../components/tools.md#options) section.

## Steps

<!-- steps -->
### Describe the arguments

In the map form, each key of `inputSchema` is a required argument, and no other key is accepted. A value is a type name, or a JSON Schema for an `enum`, a range or a length:

<!-- include: examples/docs/how-to/tools/ht1/define-a-validated-tool.ts#L4-L21 -->
```ts
import { ToolRegistry, agent, runAgent, tool, type ToolExecutionContext } from "@omega/core";

const UNIT_PRICE_USD: Record<string, number> = { widget: 12.5, gadget: 7.25 };

// Step 1: describe the arguments.
export const quoteOrder = tool({
  name: "quote_order",
  description: "Price an order of one catalog item, in USD.",
  inputSchema: {
    sku: { type: "string", enum: ["widget", "gadget"] }, // (1)
    quantity: { type: "integer", minimum: 1, maximum: 100 } // (2)
  },
  execute: ({ sku, quantity }: { sku: string; quantity: number }) => ({ // (3)
    sku,
    quantity,
    totalUsd: UNIT_PRICE_USD[sku]! * quantity
  })
});
```

<!-- annotations -->
1. Only these two values pass, not `"Widget"`.
2. A whole number from 1 to 100: `"3"`, `2.5` and `0` all fail.
3. `execute` gets arguments that already match, so it checks nothing itself.

### Give the tool to an agent

The model is sent the tool's name, its description and the whole schema, so it can see the allowed values before it calls:

<!-- include: examples/docs/how-to/tools/ht1/define-a-validated-tool.ts#L24-L29 -->
```ts
export const quoteDesk = agent({
  name: "Quote desk",
  instructions: "Price orders with quote_order, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [quoteOrder]
});
```

### Run it and read what was refused

`runAgent` checks every call against the schema. A call that fails comes back in `result.toolResults` with `ok: false` and the reason in `error`, and the run goes on:

<!-- include: examples/docs/how-to/tools/ht1/define-a-validated-tool.ts#L32-L40 -->
```ts
export async function main() {
  const result = await runAgent(quoteDesk, "What do 3 Widgets cost?");
  for (const call of result.toolResults) {
    const shown = call.ok ? JSON.stringify(call.content) : call.error;
    console.log(`${call.name} ok=${call.ok} -> ${shown}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}
```
<!-- /steps -->

## Check that it works

The check runs the agent against three recorded model turns: a call with `"Widget"`, a call with `"widget"`, and the answer.

<!-- verified-by: examples/docs/how-to/tools/ht1/define-a-validated-tool.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/define-a-validated-tool-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/define-a-validated-tool-check.ts -->
```text
quote_order ok=false -> Invalid input for quote_order: input.sku must be one of "widget", "gadget". Fix the arguments and call the tool again.
quote_order ok=true -> {"sku":"widget","quantity":3,"totalUsd":37.5}
answer: Three widgets cost $37.50.
```

The first call did not reach `execute`. The model was sent `{"ok":false,"error":"Invalid input for quote_order: …"}` as that call's result, called again with a valid value, and answered from the second result. The test also checks that the first request carried the schema, and that `execute` ran once.

Validation runs before any approval gate, so a person is not asked about a call with bad arguments.

<details><summary>Source</summary>

`tool()` expands the map form into an object schema with every key required and `additionalProperties: false` (`packages/core/src/framework.ts:3336-3341`, `packages/core/src/framework.ts:3419-3421`, `packages/core/src/framework.ts:5308-5337`). The runtime validates each call and sends a refusal to the model as `{ ok: false, error }` (`packages/core/src/runtime.ts:7284-7327`), before it asks for approval (`packages/core/src/runtime.ts:7746-7750`); the message is built in `packages/core/src/tools.ts:645-653`.

</details>

## Variations

<!-- tabs -->
<!-- tab: createOmega -->
An app from `createOmega` validates the tools you list in the same way. `validateToolInput: false` in its `OmegaAppOptions` turns validation off for the registry it builds. Keep it on unless a tool must accept input its own schema rejects.
<!-- tab: Your own registry -->
A `ToolRegistry` you build does not validate unless you pass `validateInput: true`, and `createOmega({ tools: registry })` keeps your registry's setting:

<!-- include: examples/docs/how-to/tools/ht1/define-a-validated-tool.ts#L43-L46 -->
```ts
export async function registryCall(context: ToolExecutionContext) {
  const registry = new ToolRegistry({ validateInput: true }).register(quoteOrder);
  return registry.execute("quote_order", { sku: "widget", quantity: 0 }, context);
}
```

The call returns `ok: false` with `Invalid input for quote_order: input.quantity must be >= 1. …`, and `execute` does not run.
<!-- /tabs -->

<details><summary>Source</summary>

`validateToolInput` defaults to `true` and applies to the registry the runtime creates (`packages/core/src/runtime.ts:2110-2121`, `packages/core/src/runtime.ts:2367`); a list of tools goes into a validating registry and a registry is used as given (`packages/core/src/framework.ts:5515-5527`). A registry you construct validates only with `validateInput` (`packages/core/src/tools.ts:515-519`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Validation checks `type`, `enum`, `const`, `required`, `properties`, `items`, `additionalProperties` (false or a schema), `patternProperties`, and the minimum, maximum and exclusive bounds on numbers, plus lengths and item counts. It also checks `if`/`then`/`else`, `pattern`, the common `format`s (`date-time`, `date`, `email`, `uri`, `uuid` and more), `anyOf`, `oneOf`, `allOf` and `not`, and a local `$ref` such as `#/$defs/Cat`, plus `multipleOf`, `uniqueItems`, `minProperties`/`maxProperties`, `propertyNames`, `dependentRequired`/`dependentSchemas`, `contains` and `prefixItems`. An unknown `format`, a remote `$ref`, `unevaluatedProperties`/`unevaluatedItems` and `$dynamicRef` reach the model but are not checked, and do not make a `oneOf` or `not` reject. In the schema of a tool from an MCP server, `pattern` and `patternProperties` are not checked either: the server checks them. See [Known issues](../../help/known-issues.md#schema-validation-checks-a-subset-of-json-schema).
> - A map with a key named after a JSON Schema keyword, such as `type` or `items`, is read as a finished schema. Wrap it as `{ $params: { ... } }` to name those arguments. See [Tool options](../../components/tools-options.md#inputschema).

<details><summary>Source</summary>

The keywords the validator checks (`packages/core/src/tool-contract.ts:61-68`, `packages/core/src/tool-contract.ts:104-438`); a map with a key named `type`, `properties`, `items`, `enum`, `const`, `anyOf`, `oneOf` or `allOf` is kept as a schema (`packages/core/src/framework.ts:5326-5346`, `packages/core/src/framework.ts:3340-3341`).

</details>

## If something goes wrong

- **`Invalid input for <tool>: …` on every call.** The model keeps sending values the schema refuses. Say the allowed values in the tool's `description` too, and check that the schema accepts what your users ask for.
- **`tool '<name>' is not permitted for agent '<id>' (not in its runtime tool allowlist).`** The model called a tool that is registered on the app but not in this agent's `tools` list. See [The order of checks on every call](../../components/tools.md#the-order-of-checks-on-every-call).
- [Tools and MCP troubleshooting](../../help/troubleshooting/tools-and-mcp.md) lists the other tool errors.

<details><summary>Source</summary>

The allowlist refusal, made before validation (`packages/core/src/runtime.ts:7016-7049`).

</details>

## Related

<!-- cards -->
- [Tools](../../components/tools-options.md#inputschema): the schema forms and every option of a tool.
- [Handle a failing tool](handle-a-failing-tool.md): when the body throws after validation passes.
- [Cookbook 02 · Tool-calling agent](../../../../examples/cookbook/02-tool-calling-agent/README.md): two validated tools called in one turn.
<!-- /cards -->
