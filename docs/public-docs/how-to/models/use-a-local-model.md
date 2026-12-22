# Use a local model
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm2/use-a-local-model.ts -->

Run an agent on a model server on your own machine, such as Ollama, LM Studio or vLLM.

## When to use

- **Prompts must not leave your machine.** Customer data or code that may not go to a provider's API ([steps](#steps)).
- **No API key and no bill.** Try the cookbook on a laptop ([Run the cookbook on your provider](run-the-cookbook-on-your-provider.md)).
- **You serve your own model** with vLLM or LM Studio ([Variations](#variations)).

<details><summary>Source</summary>

The live test runs the commands below against a real Ollama server: `ollama pull`, `curl /v1/models`, then the example file. `OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/models/hm2/use-a-local-model.live.test.ts`. CI does not run it. On Ollama 0.32.0 with `qwen2.5:3b` it passed 6 runs out of 6; a 1B model printed the tool call as text in 4 runs out of 6.

</details>

## When not to use

- **Hard reasoning or many tools.** Small local models miss tool calls: use a model run by a provider ([Switch providers](switch-providers.md), [Vertex AI](use-vertex-ai.md)).
- **The server does not speak Chat Completions.** [Write a custom provider](write-a-custom-provider.md).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A model server that speaks OpenAI's Chat Completions API. The steps use Ollama; the other servers are under [Variations](#variations).
- A model that can call tools.

## Steps

<!-- steps -->
### Start the server and find the model name

Start Ollama (the app, or `ollama serve`). Pull a model and list the server's models. The listed name is the `model` you pass.

<!-- verified-by: examples/docs/how-to/models/hm2/use-a-local-model.live.test.ts -->
```text title="Run by the live test, not by CI: needs Ollama"
ollama pull qwen2.5:3b
curl -s http://localhost:11434/v1/models
```

```text title="Recorded run (trimmed to one model)"
{"object":"list","data":[{"id":"qwen2.5:3b","object":"model","created":1791328391,"owned_by":"library"}]}
```

`qwen2.5:3b` (1.9 GB) calls tools reliably. A 1B model often writes the call as plain text instead.

### Build a provider for the server

`chatCompletionsModel` reaches any Chat Completions server. `ollama:<model>` reaches Ollama's native API on `OLLAMA_HOST` (default `http://localhost:11434`), but not its `/v1` endpoint, and `lmstudio:` reaches LM Studio only at its default address, `http://127.0.0.1:1234/v1` ([models.dev providers](../../integrations/models/models-dev.md)), so you build the provider yourself.

<!-- include: examples/docs/how-to/models/hm2/use-a-local-model.ts#L3-L11 -->
```ts
import { chatCompletionsModel, runAgent, tool } from "@omega/core";

export function localModel(baseUrl: string, model: string) {
  return chatCompletionsModel({
    id: "local", // (1)
    baseUrl, // (2)
    model // (3)
  });
}
```

<!-- annotations -->
1. The name agents use in `model`. It is not sent to the server.
2. The server's OpenAI-style root, ending in `/v1`. The provider posts to `<baseUrl>/chat/completions`.
3. The model name the server lists, sent as the request's `model`.

### Run an agent on it

The agent's `model` is the provider's id, and `providers` registers the provider under that id. No key is set, so no `Authorization` header is sent.

<!-- include: examples/docs/how-to/models/hm2/use-a-local-model.ts#L13-L40 -->
```ts
const ORDERS: Record<string, { status: string; eta: string }> = {
  "A-1001": { status: "shipped", eta: "2026-09-26" }
};

const getOrderStatus = tool({
  name: "get_order_status",
  description: "Status and expected delivery date of one order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, ...(ORDERS[orderId] ?? {}) })
});

export async function main(baseUrl = "http://localhost:11434/v1", model = "qwen2.5:3b") {
  const local = localModel(baseUrl, model);
  const result = await runAgent(
    {
      name: "Order status",
      instructions: "Call get_order_status, then answer in one sentence.",
      model: local.id, // (1)
      tools: [getOrderStatus]
    },
    "Where is order A-1001?",
    { providers: [local] } // (2)
  );
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
```

<!-- annotations -->
1. `local`, the id from the previous step.
2. With `providers` given, `runAgent` builds no provider from the model string, so the ids must match.
<!-- /steps -->

<details><summary>Source</summary>

The Chat Completions provider and its URL: `packages/core/src/framework.ts:4358-4364`, `packages/core/src/models.ts:1061-1063`. The bearer header only when there is a key: `packages/core/src/models.ts:1242-1247`. The prefixes a model string can use: `packages/core/src/models.ts:6952-6962`, `packages/core/src/models.ts:7176-7189`, `packages/core/src/models.ts:7190-7204`. `providers` turns off building one from the string: `packages/core/src/framework.ts:2991-2995`.

</details>

## Check that it works

With Ollama running, run the file:

<!-- verified-by: examples/docs/how-to/models/hm2/use-a-local-model.live.test.ts -->
```text title="Run by the live test, not by CI: needs Ollama"
node --import tsx examples/docs/how-to/models/hm2/use-a-local-model.ts
```

```text title="Recorded run on Ollama 0.32.0, qwen2.5:3b (the wording changes each run)"
answer: Order A-1001 is shipped and expected to arrive by 2026-09-26.
```

The status and date come from the tool: the model called it and answered from its result.

In CI, the same file runs against a Chat Completions server on `127.0.0.1` that stands in for Ollama, over real HTTP. The check prints what the server received:

<!-- verified-by: examples/docs/how-to/models/hm2/use-a-local-model.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/use-a-local-model-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/use-a-local-model-check.ts -->
```text
answer: Order A-1001 has shipped and should arrive on 2026-09-26.
request 1: POST /v1/chat/completions
  model qwen2.5:3b, stream true, authorization none, tools get_order_status
  messages: system, user
request 2: POST /v1/chat/completions
  model qwen2.5:3b, stream true, authorization none, tools get_order_status
  messages: system, user, assistant, tool
```

- **Both requests stream,** with `stream_options: { include_usage: true }`, so the server reports each call's token usage.
- **The second request** replays the model's tool call and carries the tool's result in a `tool` message.
- **No key, no header.** Add `apiKey` to the provider when your server wants one; it is sent as `Authorization: Bearer <apiKey>`.

<details><summary>Source</summary>

The stream request and `stream_options`: `packages/core/src/models.ts:1680-1690`. The tool message: `packages/core/src/models.ts:8079-8093`. The bearer header only when there is a key: `packages/core/src/models.ts:1242-1247`.

</details>

## Variations

The agent code is the same for every server; pass the base URL and model name as the file's two arguments. LM Studio takes `http://localhost:1234/v1` and the model name it shows; vLLM takes the address `vllm serve` prints, plus `/v1`. Neither was run for this guide.

To choose the server per deployment without a code change, build the provider with `gatewayModel()`, which reads `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL`: see [Point a deployment at an endpoint](../../integrations/models/openai-compatible.md#point-a-deployment-at-an-endpoint). A server that rejects `stream_options` needs `streamOptions: null`, and a slow one a larger `timeoutMs` than the default five minutes: see [`chatCompletionsModel` options](../../components/models-and-providers-options.md#chatcompletionsmodel).

<details><summary>Source</summary>

The local servers in the CLI's catalog: `packages/core/src/model-registry/builtin-providers.ts:399-418`. The default idle limit: `packages/core/src/models.ts:295-303`.

</details>

> [!WARNING]
> **Limits.**
> - `chatCompletionsModel`'s only output-length option is `defaultMaxOutputTokens`. Without it, a call's output is capped only under a spend budget or a run's `modelSettings.maxOutputTokens` or `pidBudgetController`.
> - Under a spend budget the provider counts as paid, a local one included, so it needs a positive price.
> - Whether the server honours `tools`, `stream_options` or `reasoning_effort` is up to the server and the model. Omega sends the fields and reads the answer; it does not check the server first.

<details><summary>Source</summary>

The provider's only output-length option is `defaultMaxOutputTokens` (`packages/core/src/models.ts:949-954`), and their `limits` cap a call's output only under a hard spend budget: `packages/core/src/models.ts:937-948`; `max_tokens` is sent from the request, else `defaultMaxOutputTokens`: `packages/core/src/models.ts:1685-1688`, and the runtime sets the request's limit from a spend budget, `modelSettings.maxOutputTokens` or `pidBudgetController`: `packages/core/src/runtime.ts:5413-5420`. `billing: "paid"`: `packages/core/src/models.ts:1126`.

</details>

## If something goes wrong

- `fetch failed`: nothing is listening at `baseUrl`. Start the server, and check the port and the `/v1` suffix. See [TypeError: fetch failed](../../help/troubleshooting/model-provider-errors.md#typeerror-fetch-failed).
- `Model provider local failed: <status> <body>`: the server answered with an error, such as a model it does not have ([failed: 404](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-404)). The run fails on the first error and nothing is retried; see [Retry failed model calls](retry-failed-model-calls.md).
- `Paid model provider local has no valid positive price-table entry`: a spend budget treats every built-in provider as paid, a local one included. Give it a small positive `priceTable` entry under its id. See [No valid positive price-table entry](../../help/troubleshooting/running-agents.md#omegaspendbudgetexceedederror-paid-model-provider-openaigpt-4o-mini-has-no-valid-positive-price-table-entry).

<details><summary>Source</summary>

The provider's HTTP error: `packages/core/src/models.ts:1409-1411`. `billing: "paid"` on the provider: `packages/core/src/models.ts:1126`. The refusal: `packages/core/src/spend-budget.ts:1017-1021`.

</details>

## Related

<!-- cards -->
- [OpenAI-compatible endpoints](../../integrations/models/openai-compatible.md): what the server receives, and the options a self-hosted server needs.
- [Cookbook 04](../../../../examples/cookbook/04-openai-compatible-endpoint/README.md): an agent on any OpenAI-compatible endpoint, from code and from `omega eval`.
- [Models and providers](../../components/models-and-providers.md#openai-compatible-endpoints-local-or-hosted): endpoints next to the other providers.
- [Write a custom provider](write-a-custom-provider.md): for a server that does not speak Chat Completions.
- [Run the cookbook on your provider](run-the-cookbook-on-your-provider.md): run most cookbook recipes on your local server with `openai-compatible:`.
<!-- /cards -->
