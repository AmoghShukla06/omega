# 07 · Structured extraction: invoice to JSON
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/07-structured-extraction/index.test.mjs -->

Demonstrates: [Structured output](../../../docs/public-docs/components/structured-output.md) · [Get typed JSON](../../../docs/public-docs/how-to/models/get-typed-json.md) · [Agents: `output`](../../../docs/public-docs/components/agents.md#output)

You build an invoice extractor. It takes pasted invoice text and returns a validated JavaScript object: vendor, invoice number, date, currency, line items and total. The agent declares a JSON Schema, and `app.runJson` shows the model that schema, parses its reply, checks the reply against the schema and hands you the value, or throws.

`runJson` has a repair turn of its own ([Repair turns](../../../docs/public-docs/components/structured-output.md#repair-turns)). This recipe turns it off with `maxRepairs: 0` and writes the repair by hand, so every attempt is a fresh run that it can log: it sends the validation errors back once. The scripted model's first reply breaks the schema on purpose, so you can see the repair happen.

## When to use

- **You need an object your code can use, not prose.** See [1. The output contract](#1-the-output-contract).
- **A reply that breaks the schema should be repaired once, then fail loudly.** See [3. Extract, and repair once](#3-extract-and-repair-once).
- **One call needs a different shape from the agent's default.** See [4. A different schema for one call](#4-a-different-schema-for-one-call).

## When not to use

- **A whole folder of documents must be extracted and scored against labels.** Follow [Extract structured data from a pile of documents](../../../docs/public-docs/tutorials/extract-documents.md).
- **The model must act, not only answer.** Give it tools: [02 · Tool-calling agent](../02-tool-calling-agent/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/07-structured-extraction/index.test.mjs -->
```bash
node examples/cookbook/07-structured-extraction/index.mjs
```

<!-- output-of: node examples/cookbook/07-structured-extraction/index.mjs -->
```text
attempt 1: rejected: Structured output failed validation: $.currency must be one of ["USD","EUR","GBP"]; $.lineItems[0].quantity must be integer, received string
attempt 2: valid
invoice: {"vendor":"ACME Parts Ltd","invoiceNumber":"INV-2041","issueDate":"2026-03-12","currency":"USD","lineItems":[{"description":"Widget","quantity":3,"unitPrice":12.5},{"description":"Gadget","quantity":2,"unitPrice":7.25}],"total":52,"lineItemsTotal":52,"totalMatches":true}
```
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/07-structured-extraction/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/07-structured-extraction/index.mjs
```

The live run is capped at two model calls: one extraction and at most one repair. A live model usually gets the JSON right the first time, so expect a single `attempt 1: valid` line.
<!-- /tabs -->

## How it works

### 1. The output contract

<!-- include: examples/cookbook/07-structured-extraction/index.mjs#L14-L47 -->
```js
import { agent, createOmega, jsonObjectOutput, jsonObjectSchema } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

const cents = (amount) => Math.round(amount * 100) / 100;

// 1. The output contract. jsonObjectOutput builds a strict JSON Schema object (every property
//    required, no extra keys). Property values may be shorthand ("string") or full JSON Schema.
//    `parse` runs only after validation passes; what it returns becomes `result.value`.
export const invoiceOutput = jsonObjectOutput(
  {
    vendor: { type: "string", minLength: 1 },
    invoiceNumber: "string",
    issueDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "ISO date, YYYY-MM-DD" },
    currency: { type: "string", enum: ["USD", "EUR", "GBP"] },
    lineItems: {
      type: "array",
      minItems: 1,
      items: jsonObjectSchema({
        description: "string",
        quantity: { type: "integer", minimum: 1 },
        unitPrice: { type: "number", minimum: 0 }
      })
    },
    total: { type: "number", minimum: 0 }
  },
  {
    description: "One invoice, as printed. Amounts are numbers in the invoice currency.",
    parse: (invoice) => {
      const lineItemsTotal = cents(invoice.lineItems.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));
      return { ...invoice, lineItemsTotal, totalMatches: lineItemsTotal === cents(invoice.total) };
    }
  }
);
```

`jsonObjectOutput` turns the property map into `{ type: "object", properties, required: [every key], additionalProperties: false }`. A property can be a bare type name such as `"string"` or a full JSON Schema, which is kept as written; that is how `lineItems` gets `minItems` and an `items` schema.

`parse` is optional. It runs only after the reply has passed validation, and whatever it returns becomes `result.value`. Here it adds up the line items and compares the sum with the printed total. A mismatch is a business signal, not a schema error, so the invoice still comes back, with `totalMatches: false`.

<details><summary>Source</summary>

`jsonObjectOutput` builds its schema with `jsonObjectSchema` (`packages/core/src/framework.ts:3536-3549`), which marks every key required and sets `additionalProperties: false` (`packages/core/src/framework.ts:3480-3507`). `parse` runs after validation and its result is `value` (`packages/core/src/framework.ts:5272-5293`).

</details>

### 2. The agent and the app

<!-- include: examples/cookbook/07-structured-extraction/index.mjs#L78-L93 -->
```js
// 3. The app. agent({ output }) appends the contract (schema included) to the instructions, and
//    runJson validates against that same schema.
export function createInvoiceApp(model = createModel()) {
  return createOmega({
    providers: [model],
    agents: [
      agent({
        id: "invoice-extractor",
        name: "Invoice extractor",
        instructions: "Extract the invoice the user pastes. Copy names and numbers exactly; do not guess missing values.",
        model: model.id,
        output: invoiceOutput
      })
    ]
  });
}
```

`agent({ output })` appends a contract block to the instructions. The model's system prompt ends with the heading `Structured output contract:`, the description, the line `Return only valid JSON matching this JSON Schema. Do not wrap it in Markdown.` and the schema as JSON.

That is the whole mechanism: the contract is text in the prompt. Omega sends the provider no native response-format or JSON-mode field, and the test checks that no such key reaches the model request.

<details><summary>Source</summary>

`agent()` passes the instructions through `appendOutputContract` (`packages/core/src/framework.ts:3294`), which writes the heading, the description, the instruction line and the schema (`packages/core/src/framework.ts:5435-5466`).

</details>

### 3. Extract, and repair once

<!-- include: examples/cookbook/07-structured-extraction/index.mjs#L95-L112 -->
```js
// 4. Extraction with one repair, by hand. With maxRepairs: 0, runJson throws "Structured output failed
//    validation: ..." (or "... expected JSON ...") after one run. We send the errors back once.
export async function extractInvoice(app, text = INVOICE_TEXT, { maxRepairs = 1 } = {}) {
  const attempts = [];
  let input = text;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await app.runJson(input, { maxRepairs: 0 });
      attempts.push({ attempt, ok: true });
      return { invoice: result.value, json: result.json, attempts };
    } catch (error) {
      const retryable = /^Structured output (failed validation|expected JSON)/.test(error.message);
      attempts.push({ attempt, ok: false, error: error.message });
      if (!retryable || attempt > maxRepairs) throw Object.assign(error, { attempts });
      input = `${text}\n\nYour previous reply was rejected: ${error.message}\nReply again with corrected JSON only.`;
    }
  }
}
```

`app.runJson(input, { maxRepairs: 0 })` makes one agent run, then does three things with the reply:

1. It parses the reply as JSON. A reply that is exactly one ```` ```json ```` fence is unwrapped first. Empty content, or anything that is not JSON, throws `Structured output expected JSON, …`.
2. It validates the parsed value against the schema and collects every violation, each with a JSON path. Any violation throws `Structured output failed validation: …`, with the violations joined by `; `.
3. It runs `parse`, if you gave one, and returns `{ value, json, run, validation }`: `json` is the model's object as parsed, `value` is what `parse` returned, and `run` is the full `RunOutput`.

With `maxRepairs: 0` there is no repair turn inside `runJson`: a bad reply costs one model call, then it throws. Leave `maxRepairs` out and `runJson` repairs once by itself, in the same conversation.

`extractInvoice` is ordinary application code. It catches those two errors, sends the original text plus the error message back as a fresh run, and gives up after `maxRepairs`. Each `runJson` call is a new run, so the model never sees its own earlier reply, only the errors. Any other error, such as a provider failure, is rethrown at once.

<details><summary>Source</summary>

`runJson` and what it returns: `packages/core/src/framework.ts:2210-2215`, `packages/core/src/framework.ts:2325-2340`. Parsing and the extraction order: `packages/core/src/framework.ts:5295-5306`, `packages/core/src/json-reply.ts:33-70`. The validation error: `packages/core/src/framework.ts:5285-5290`, `packages/core/src/framework.ts:7925-7937`. `maxRepairs`: `packages/core/src/framework.ts:7799-7808`.

</details>

### 4. A different schema for one call

<!-- include: examples/cookbook/07-structured-extraction/index.mjs#L114-L124 -->
```js
// 5. One agent, another schema for one call. A call-level `output` replaces the agent's contract,
//    in the prompt and in validation.
export const documentKindOutput = jsonObjectOutput({
  kind: { type: "string", enum: ["invoice", "receipt", "quote", "other"] },
  confidence: { type: "number", minimum: 0, maximum: 1 }
});

export async function classifyDocument(app, text) {
  const result = await app.runJson(text, { output: documentKindOutput });
  return result.value;
}
```

`runJson(input, { output })` swaps in another contract for one call. The agent's own contract block is replaced, so the model sees only the schema its reply is checked against. The recipe's main script does not call this, to stay within the two-call live budget; the test does.

<details><summary>Source</summary>

A contract block written earlier is replaced, not appended to (`packages/core/src/framework.ts:5448-5461`), and the call-level contract is applied to the agent for that run (`packages/core/src/framework.ts:5472`).

</details>

## What the test checks

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- the first reply is rejected with exactly the two violations shown above, and the second call's input carries the original invoice plus that error;
- the system prompt ends with the contract block and the exact schema that validation uses, the provider is handed the same schema as `responseFormat`, and no tools are offered;
- the fenced reply is unwrapped, `json` equals the model's object, and `value` adds `lineItemsTotal: 52` and `totalMatches: true`;
- with `maxRepairs: 0`, a bad reply ends after one model call, and prose instead of JSON fails with `Structured output expected JSON, but parsing failed`;
- `minLength`, `minimum`, `minItems` and `pattern` are enforced: `"12/03/2026"` fails the `issueDate` pattern;
- a call-level `output` replaces the agent's contract in the prompt and in validation;
- `runAgent` with an `output` schema returns the raw reply, unparsed and unchecked.

## Limits

> [!WARNING]
> **Limits.**
> - Validation covers a subset of JSON Schema: `type` (including `integer`), `properties`, `required`, `additionalProperties: false`, `const`, `enum`, `items` and the min/max bounds. It also covers `pattern`, the common `format`s, `anyOf`/`oneOf`/`allOf`/`not` and a local `$ref`. An unknown `format`, a remote `$ref`, `multipleOf` and the rest reach the model but are not checked. Check them in `parse`, where a throw makes `runJson` throw ([details](../../../docs/public-docs/help/known-issues.md#schema-validation-checks-a-subset-of-json-schema)).
> - Only `runJson` validates. `runAgent` and `app.run` with an `output` schema put the contract in the prompt and return the raw text ([details](../../../docs/public-docs/help/known-issues.md#only-runjson-validates-structured-output)).
> - The Responses, Chat Completions and Anthropic routes `createProviderFromModel` builds send the schema as the vendor's native format by default; on `vertex:`, `azure:`, `ollama:`, a model the one-key gateway routes and a few others, the model sees the contract in its instructions only ([details](../../../docs/public-docs/help/known-issues.md#native-structured-output-only-on-the-openai-and-anthropic-prefixes)).
> - The parser tries the whole reply (or a reply that is exactly one fence) first, then the first fenced block that parses, then the first balanced `{...}` or `[...]` in the prose. An example object written before the answer can be picked instead of it; schema validation still runs on whatever is picked.
> - `runJson` routes a handoff as `app.run` does and checks the reply of the agent that answers last against its contract. It does forward `onModelStreamEvent`, so you can stream the JSON as it is written.

<details><summary>Source</summary>

The bounds, `pattern`, `format` and the combinators are checked by the tool-input validator, and other keywords are not (`packages/core/src/framework.ts:4511-4521`, `packages/core/src/framework.ts:4563-4565`). `runJson` routes through the loop `app.run` uses (`packages/core/src/framework.ts:2297`) and forwards the run options, such as the stream callback and `maxToolCalls` (`packages/core/src/framework.ts:4765-4772`).

</details>

## Try this

- Add `dueDate: { type: "string", description: "ISO date, YYYY-MM-DD" }` to the contract. The scripted replies lack it, so both attempts fail with `$.dueDate is required`, and the error carries the repair's history in `attempts`.
- Raise `maxRepairs` to 2 and make the second scripted reply wrong too. The third call gets the second call's error, never the first reply.
- Check the date format in `parse` and throw on a mismatch. `runJson` then throws your error, and `extractInvoice` rethrows it without a repair, because it is not a schema error.

## Next

<!-- cards -->
- [Structured output](../../../docs/public-docs/components/structured-output.md): the builders, the shorthand, and every enforced keyword.
- [Get typed JSON](../../../docs/public-docs/how-to/models/get-typed-json.md): the same pattern step by step, with the repair.
- [02 · Tool-calling agent](../02-tool-calling-agent/README.md): tool inputs checked with the same keyword subset.
- [08 · Router and retry](../08-router-and-retry/README.md): keep the extractor answering when a provider fails.
<!-- /cards -->
