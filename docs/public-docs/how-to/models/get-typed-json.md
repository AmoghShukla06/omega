# Get typed JSON
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts evidence=ci-replay applies-to=sdk -->

Get a run's answer back as a TypeScript object that has passed a JSON Schema check.

## When to use

- **Your code reads the answer, not a person.** A ticket triaged into fields a router or database takes ([steps](#steps)).
- **Pulling fields out of documents.** Invoices or forms into typed records ([Cookbook 07](../../../../examples/cookbook/07-structured-extraction/README.md)).
- **One call needs a different shape.** Pass a contract per call ([Variations](#variations)).

<details><summary>Source</summary>

The live test runs the contract and `triage()` on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/hm1/get-typed-json/typed-json.live.test.ts`. CI does not run it. A recorded run on Gemini 3.5 Flash through Vertex AI printed `billing, priority 1: Double charge on order A-1042`. The same file runs the OpenAI command below when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **A person reads the answer.** Read `result.content` as text ([Agents](../../components/agents.md)).
- **You stream the answer as it arrives.** JSON is checked only once complete ([Stream tokens](stream-tokens.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- [Structured output](../../components/structured-output.md): what the check covers.
- For a real run, a vendor key such as `OPENAI_API_KEY`. The check below needs none.

## Steps

<!-- steps -->
### Write the type, and the contract that checks it

`jsonObjectOutput` builds a JSON Schema from a map of properties: every property required, and no others allowed.

<!-- include: examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts#L4-L26 -->
```ts
import {
  agent,
  createOmega,
  createProviderFromModel,
  jsonObjectOutput,
  type OmegaApp
} from "@omega/core";

// Step 1: write the type, and the contract that checks it.
export interface Ticket {
  category: "billing" | "bug" | "other";
  priority: 1 | 2 | 3;
  summary: string;
}

export const ticketOutput = jsonObjectOutput<Ticket>(
  {
    category: { type: "string", enum: ["billing", "bug", "other"] },
    priority: { type: "integer", minimum: 1, maximum: 3 },
    summary: { type: "string", maxLength: 80 }
  },
  { parse: (json) => json as unknown as Ticket } // (1)
);
```

<!-- annotations -->
1. `parse` runs after schema validation and returns the value. Omega checks each keyword here, so the cast holds. Use `parse` for conversions such as a date string to a `Date`.

### Give the contract to the agent

<!-- include: examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts#L28-L41 -->
```ts
// Step 2: give the contract to the agent.
export function triageApp(): OmegaApp {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Ticket triage",
        instructions: "Classify the support ticket. Priority 1 is the most urgent.",
        model: "openai:gpt-4o-mini",
        output: ticketOutput // (1)
      })
    ]
  });
}
```

<!-- annotations -->
1. The schema is appended to the agent's instructions, so the model sees it on every call. On `openai:` it is also sent as OpenAI's [native format](../../components/structured-output.md#native-structured-output).

### Ask for the JSON

`app.runJson` returns `{ value, json, run, validation, repairs }`. With the default `strategy: "native"`, it skips the `outputTruncation` byte cap but not provider limits ([Byte cap on the native path](../../components/structured-output.md#byte-cap-on-the-native-path)). Invalid JSON or a schema mismatch gets one repair by default:

<!-- include: examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts#L43-L48 -->
```ts
// Step 3: ask for the JSON. A bad reply goes back to the model once, with its errors.
export async function triage(app: OmegaApp, ticket: string): Promise<Ticket> {
  const result = await app.runJson<Ticket>(ticket); // (1)
  if (result.repairs > 0) console.log(`repair turns: ${result.repairs}`); // (2)
  return result.value;
}
```

<!-- annotations -->
1. `<Ticket>` types the value `parse` returns. When the repaired reply fails too, `runJson` throws an `OmegaStructuredOutputError`.
2. `repairs` counts the repair turns. `{ maxRepairs: 0 }` makes none.

### Use the value

<!-- include: examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts#L50-L55 -->
```ts
// Step 4: use the value as a Ticket.
export async function main() {
  const ticket = await triage(triageApp(), "I was charged twice for order A-1042. Refund one.");
  console.log(`${ticket.category}, priority ${ticket.priority}: ${ticket.summary}`); // (1)
  return ticket;
}
```

<!-- annotations -->
1. Typed fields: `ticket.category` is `"billing" | "bug" | "other"`.
<!-- /steps -->

<details><summary>Source</summary>

`jsonObjectOutput` requires every property and sets `additionalProperties: false` unless told otherwise (`packages/core/src/framework.ts:3480-3507`, `packages/core/src/framework.ts:3536-3549`). `agent({ output })` appends the contract to the instructions (`packages/core/src/framework.ts:5438-5475`). `runJson` uses the call's `output`, else the agent's, then parses, validates, runs `parse` and makes the repair turns (`packages/core/src/framework.ts:2216-2282`, `packages/core/src/framework.ts:2311-2340`, `packages/core/src/framework.ts:7836-7867`, `packages/core/src/framework.ts:5272-5306`).

</details>

## Check that it works

This script runs the task on recorded OpenAI replies, with no key. The first reply files the ticket under `refund`, which the schema forbids; the repair turn's reply is valid:

<!-- verified-by: examples/docs/how-to/models/hm1/get-typed-json/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/get-typed-json/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/get-typed-json/check.ts -->
```text
repair turns: 1
billing, priority 2: Charged twice for order A-1042.
```

The test also checks that the repair turn carries the error, that a second bad reply throws, and that a `401` gets no repair.

To classify the ticket with OpenAI itself, set the key and run the task file:

> [!CAUTION]
> This calls OpenAI with your key, and OpenAI bills your account for it.

<!-- verified-by: examples/docs/how-to/models/hm1/get-typed-json/typed-json.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
export OPENAI_API_KEY="<your OpenAI API key>"
node --import tsx examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts
```

## Variations

**A contract for one call.** Pass `output` to `runJson` to replace the agent's contract for that call, in what the model is shown and in the check. The value's type comes from the contract:

<!-- include: examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts#L57-L66 -->
```ts
// Variation: a contract for one call. The value's type comes from the contract you pass.
export const urgencyOutput = jsonObjectOutput<{ urgent: boolean }>(
  { urgent: "boolean" },
  { parse: (json) => json as unknown as { urgent: boolean } }
);

export async function isUrgent(app: OmegaApp, ticket: string): Promise<boolean> {
  const { value } = await app.runJson(ticket, { output: urgencyOutput }); // (1)
  return value.urgent;
}
```

<!-- annotations -->
1. `value` is `{ urgent: boolean }`, with no type argument.

**An optional field, and a list of objects.** `required` names the keys that must be present; the others may be left out:

<!-- include: examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts#L68-L80 -->
```ts
// Variation: an optional field, and a list of objects.
export interface Refund {
  orders: { id: string; amount: number }[];
  reason?: string;
}

export const refundOutput = jsonObjectOutput<Refund>(
  {
    orders: [{ id: "string", amount: "number" }], // (1)
    reason: { type: "string", description: "Why the customer wants a refund." } // (2)
  },
  { required: ["orders"], parse: (json) => json as unknown as Refund } // (3)
);
```

<!-- annotations -->
1. A one-item array is a list of that item, and a map is a nested object with every key required and no others.
2. A full JSON Schema works as a property too. Its `description` is shown to the model with the rest of the schema.
3. Only `orders` must be present. A key the contract does not list, such as `urgent`, still fails with `$.urgent is not allowed`.

**A list.** `jsonArrayOutput(items)` builds a contract for a JSON array whose items match one shorthand. See [Builder options](../../components/structured-output.md#builder-options).

**A Zod schema.** `structuredOutput(zodSchema, { jsonSchema: z.toJSONSchema(zodSchema) })`: see [Zod and Standard Schema](../../components/structured-output.md#zod-and-standard-schema).

**Tools before the answer.** An agent with tools keeps them under `runJson`, and only the reply that ends the run is parsed: see [Call tools before the answer](../../components/structured-output.md#call-tools-before-the-answer).

## Limits

> [!WARNING]
> **Limits.**
> - The check covers a subset of JSON Schema: an unknown `format`, a remote `$ref`, `unevaluatedProperties`/`unevaluatedItems` and `$dynamicRef` are shown to the model but not checked. Check them in `parse`. See [Known issues](../../help/known-issues.md#schema-validation-checks-a-subset-of-json-schema).
> - Prose extraction checks fenced blocks, then balanced JSON spans, preferring the first schema-matching candidate; a matching example can still be selected.
> - In a map of properties, a nested object with a key named `type`, `properties`, `items`, `enum`, `const`, `anyOf`, `oneOf` or `allOf` is read as a JSON Schema. Write that object as a full schema instead.
> - Only `runJson` checks. `runAgent`, `app.run` and sessions show the model the contract but return the reply as text. See [Known issues](../../help/known-issues.md#only-runjson-validates-structured-output).

<details><summary>Source</summary>

The keywords the check enforces are listed on the option's TSDoc (`OmegaAppStructuredRunOptions.output`) and implemented in `validateJsonSchema` (`packages/core/src/framework.ts`). How JSON is pulled out of a reply: `extractJsonFromReply` (`packages/core/src/json-reply.ts`). How a map of properties is read, and which keys make it a schema: `packages/core/src/framework.ts:5308-5358`.

</details>

## If something goes wrong

- **`Structured output failed validation: $.<field> …`** The repaired reply still breaks the schema; the message lists its problems. Loosen a field the model cannot fill, or raise `maxRepairs`.
- **`Structured output expected JSON, but parsing failed: …`** The repaired reply is still not bare JSON. Say "Reply with JSON only" in the instructions.
- **`The model returned no user-visible content during turn 1.`** The model answered with nothing, twice. See [What happens with each reply](../../components/structured-output.md#what-happens-with-each-reply).

<details><summary>Source</summary>

The two structured-output errors: `packages/core/src/framework.ts:7925-7938`. The empty-reply error: `packages/core/src/runtime.ts:908-943`.

</details>

## Related

<!-- cards -->
- [Structured output](../../components/structured-output.md): every contract option, what the model sees, and each failure.
- [Cookbook 07](../../../../examples/cookbook/07-structured-extraction/README.md): invoice extraction with a repair attempt of its own.
- [Known issues](../../help/known-issues.md#native-structured-output-only-on-the-openai-and-anthropic-prefixes): where native structured output is not sent.
<!-- /cards -->
