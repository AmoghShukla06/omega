# Write a custom provider
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm2/write-a-custom-provider.ts -->

> **Experimental package surface:** `@omega/model-provider-adapter`. These entry points may change in a minor release without a deprecation period; pin the version and review the changelog.

Wrap a model service that speaks its API as an Omega provider and certify it with the conformance kit.

## When to use

- **Your model service has its own API,** not Chat Completions ([steps](#steps)).
- **Other teams will depend on it.** Certify it first ([Run an agent on it, then certify it](#run-an-agent-on-it-then-certify-it)).
- **A gateway with its own auth or request shape** ([Map the request to your API](#map-the-request-to-your-api)).

<details><summary>Source</summary>

The live test runs the page's command against a real HTTP service with this in-house API, answered by `qwen2.5:3b` on a local Ollama server: `OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/models/hm2/write-a-custom-provider.live.test.ts`. CI does not run it. Recorded: the model called `get_order` and answered from it, and the kit reported `passed, ready: true` with every live gate passed.

</details>

## When not to use

- **The server speaks Chat Completions** (Ollama, vLLM, most gateways). Use `chatCompletionsModel` ([Use a local model](use-a-local-model.md)).
- **A vendor Omega already has.** Use its model string ([Switch providers](switch-providers.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build`. This checkout-backed example uses the local `@omega/model-provider-adapter`; external projects can install `@future-agi/omega-model-provider-adapter`.
- The service's request and reply format.
- Read [Bring your own provider](../../integrations/models/bring-your-own-provider.md) for every option of the adapter and the kit.

## Steps

<!-- steps -->
### Map the request to your API

Your provider receives a `ModelRequest` containing transcript `messages` and `tools`. Convert both to your service's format.

<!-- include: examples/docs/how-to/models/hm2/write-a-custom-provider.ts#L3-L41 -->
```ts
import {
  messageToText,
  runAgent,
  tool,
  type JsonObject,
  type Message,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";
import {
  createOmegaModelProviderAdapter,
  runOmegaModelProviderConformanceKit
} from "@omega/model-provider-adapter";

function toTurn(message: Message) {
  const text = messageToText(message);
  if (message.role === "tool") {
    return { speaker: "function", call_id: message.toolCallId, text }; // (1)
  }
  const calls = (message.toolCalls ?? []).map((call) => ({
    call_id: call.id,
    fn: call.name,
    args: call.arguments
  }));
  return { speaker: message.role, text, calls }; // (2)
}

function toServiceRequest(request: ModelRequest) {
  return {
    model: "support-7b",
    turns: request.messages.map(toTurn),
    functions: request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema // (3)
    })),
    ...(request.maxOutputTokens !== undefined ? { max_new_tokens: request.maxOutputTokens } : {})
  };
}
```

<!-- annotations -->
1. A tool's result comes back as a `tool` message. `toolCallId` names the call it answers, and the content is the result as JSON text.
2. An assistant message replays the tool calls.
3. Each tool's JSON Schema, in the service's own shape.

### Map the reply back

Return the text, the tool calls and the token counts. The runtime runs the tools and calls your provider again.

<!-- include: examples/docs/how-to/models/hm2/write-a-custom-provider.ts#L43-L58 -->
```ts
interface ServiceReply {
  output: { text: string; calls?: { call_id: string; fn: string; args: JsonObject }[] };
  tokens: { prompt: number; generated: number };
}

function fromServiceReply(reply: ServiceReply): ModelResponse {
  return {
    content: reply.output.text,
    toolCalls: (reply.output.calls ?? []).map((call) => ({
      id: call.call_id, // (1)
      name: call.fn,
      arguments: call.args
    })),
    usage: { inputTokens: reply.tokens.prompt, outputTokens: reply.tokens.generated } // (2)
  };
}
```

<!-- annotations -->
1. The id the service gave the call. The runtime sends it back on the tool's result.
2. Optional. When you report usage, the run adds it up.

### Wrap it as a provider

`createOmegaModelProviderAdapter` turns `generate` into a provider, and records a descriptor that the kit's evidence reads.

<!-- include: examples/docs/how-to/models/hm2/write-a-custom-provider.ts#L60-L77 -->
```ts
export function inHouseModel(baseUrl: string, apiKey: string) {
  return createOmegaModelProviderAdapter({
    id: "in-house:support-7b", // (1)
    providerKind: "in-house-generate", // (2)
    providerModel: "support-7b",
    credentialRef: "IN_HOUSE_API_KEY",
    async generate({ request }) { // (3)
      const response = await fetch(`${baseUrl}/generate`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(toServiceRequest(request)),
        ...(request.signal ? { signal: request.signal } : {}) // (4)
      });
      if (!response.ok) throw new Error(`in-house model failed: ${response.status}`); // (5)
      return fromServiceReply((await response.json()) as ServiceReply);
    }
  });
}
```

<!-- annotations -->
1. The id agents put in `model`.
2. The descriptor: Set `credentialRef` to the name of the key's variable, not to the key.
3. Called once per model call. `supports` defaults to text only, so a request with an image is refused before this runs.
4. Pass the run's signal on, so a cancelled run stops the request.
5. A thrown error fails the model call.

### Run an agent on it, then certify it

<!-- include: examples/docs/how-to/models/hm2/write-a-custom-provider.ts#L79-L110 -->
```ts
const getOrder = tool({
  name: "get_order",
  description: "Look up one order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", carrier: "DHL" })
});

export async function main(baseUrl = "https://llm.internal.example/v1", live = false) {
  const apiKey = process.env.IN_HOUSE_API_KEY ?? "";
  const model = inHouseModel(baseUrl, apiKey);
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Call get_order, then answer.",
      model: model.id,
      tools: [getOrder]
    },
    "Where is order A-1042?",
    { providers: [model] } // (1)
  );
  const kit = await runOmegaModelProviderConformanceKit({
    provider: model,
    live, // (2)
    redactionSecrets: [apiKey] // (3)
  });
  console.log(`answer: ${result.content}`);
  console.log(`kit: ${kit.status}, ready: ${kit.ready}`);
  for (const gate of kit.report.gates) console.log(`  ${gate.id}: ${gate.status}`);
  return { result, kit };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], true);
```

<!-- annotations -->
1. `providers` registers the adapter under its id.
2. Your statement that a real model answered. The kit records it; run directly, the file passes `true`.
3. Values that must not appear in the kit's evidence.
<!-- /steps -->

<details><summary>Source</summary>

The request's tools: `packages/core/src/types.ts:337-343`, `packages/core/src/types.ts:373-375`. The replayed assistant message and the tool result: `packages/core/src/runtime.ts:6740-6742`, `packages/core/src/runtime.ts:8645-8653`. The adapter, its descriptor and its default `supports`: `packages/model-provider-adapter/src/index.ts:91-136`. A request with a modality the provider lacks is refused: `packages/core/src/runtime.ts:10494-10497`.

</details>

## Check that it works

> [!CAUTION]
> When you run the file against your service, it makes three model calls there, and the service may bill them.

<!-- verified-by: examples/docs/how-to/models/hm2/write-a-custom-provider.live.test.ts -->
```text title="Run by the live test against a real model, not by CI"
IN_HOUSE_API_KEY="<your key>" node --import tsx \
  --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/how-to/models/hm2/write-a-custom-provider.ts https://llm.internal.example/v1
```

In CI, the file runs against a stand-in service on `127.0.0.1` with `live: false`:

<!-- verified-by: examples/docs/how-to/models/hm2/write-a-custom-provider.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/write-a-custom-provider-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/write-a-custom-provider-check.ts -->
```text
answer: Order A-1042 has shipped with DHL.
kit: warning, ready: false
  model_provider_required_modalities: passed
  model_provider_live_readiness: skipped
  model_provider_smoke_receipt: passed
  model_provider_challenge_binding: passed
  no_secret_values: passed
service request 1: turns system, user; functions get_order
service request 2: turns system, user, assistant, function; functions get_order
service request 3: turns system, user; functions none
```

- **Two requests for the agent:** the first offers `get_order`; the second replays the call and carries its result.
- **One request for the kit:** it asks the model to repeat a phrase made for this run, so a recorded reply cannot pass.
- **`warning`, not `ready`,** because `live` is `false`. Declared live, it ends `passed` and `ready`.

<details><summary>Source</summary>

The smoke request and its one-time phrase: `packages/core/src/models.ts:6564-6613`, `packages/core/src/models.ts:9820-9850`. The gates, the verdict and `ready`: `packages/core/src/models.ts:6861-6887`. The live gate: `packages/core/src/models.ts:7418-7439`. `redactionSecrets` join the kit's forbidden strings: `packages/model-provider-adapter/src/index.ts:197`.

</details>

## Variations

<!-- tabs -->
<!-- tab: Certify from the CLI -->
Export a kit module that returns the kit's options, then run `omega model kit` on its built file. The command writes the report and proof files you ask for. See [Certify from the CLI](../../integrations/models/bring-your-own-provider.md#certify-from-the-cli).
<!-- tab: Run under a spend budget -->
A spend budget in its default `block` mode refuses a provider that does not declare what it enforces. Pass `honorsMaxOutputTokens`, a `hardBudget` input estimator and `billing` to the adapter, and send `maxOutputTokens` to your service. See [Declarations for spend budgets and routing](../../integrations/models/bring-your-own-provider.md#declarations-for-spend-budgets-and-routing).
<!-- tab: Stream -->
Add a `stream` function that yields text deltas, tool calls and a completed event. See [Write a streaming provider](../../components/streaming.md#write-a-streaming-provider).
<!-- /tabs -->

> [!WARNING]
> **Limits.**
> - The kit takes `live` on trust: it proves that something answered the one-time phrase, not that a model is behind it.
> - The kit makes one text call. It does not test tool calls, streaming or images; test those against your service yourself.

<details><summary>Source</summary>

The budget's refusal of a provider without the declarations: `packages/core/src/spend-budget.ts:884-900`. The kit's single call, with no tools and text only: `packages/core/src/models.ts:6582-6605`.

</details>

## If something goes wrong

- The error your `generate` throws, such as `in-house model failed: 401`, fails the run, and nothing retries it unless you wrap the provider. See [Retry failed model calls](retry-failed-model-calls.md).
- `kit: failed`: at least one gate failed, and `kit.report.gates` names it. A call that throws fails `model_provider_smoke_receipt`.
- `Agent contract blocked:`, then `$.model: No provider is registered for model '<model>'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.`: the agent's `model` is not the adapter's id. See [No provider is registered for model](../../help/troubleshooting/models-and-keys.md#agent-contract-blocked-model-no-provider-is-registered-for-model-gpt-4o-mini).

<details><summary>Source</summary>

A call that throws fails the smoke: `packages/core/src/models.ts:6717-6802`. Any failed gate fails the kit: `packages/core/src/models.ts:7546-7556`. The contract error and its two lines: `packages/core/src/agent-contract.ts:1006-1012`, `packages/core/src/agent-contract.ts:482`.

</details>

## Related

<!-- cards -->
- [Bring your own provider](../../integrations/models/bring-your-own-provider.md): every option of the adapter and the kit, and the ready-made adapters.
- [Cookbook 11](../../../../examples/cookbook/11-byo-provider-adapter/README.md): an adapter for an in-house service, under a hard spend budget.
- [ModelRequest and ModelResponse](../../components/models-and-providers-options.md#modelrequest): every field your provider receives and returns.
<!-- /cards -->
