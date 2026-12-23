# 04 · Any OpenAI-compatible endpoint: local or hosted models
<!-- page: type=recipe status=ready evidence=ci-replay backed-by=examples/cookbook/04-openai-compatible-endpoint/index.test.mjs -->

Demonstrates: [OpenAI-compatible endpoints](../../../docs/public-docs/integrations/models/openai-compatible.md) · [Models and providers](../../../docs/public-docs/components/models-and-providers.md) · [Use a local model](../../../docs/public-docs/how-to/models/use-a-local-model.md) · [Streaming](../../../docs/public-docs/components/streaming.md)

You point an agent at a server that speaks OpenAI's Chat Completions API: a local Ollama, LM Studio, vLLM or llama.cpp server, an internal gateway such as LiteLLM, or a hosted vendor. One provider covers all of them: `chatCompletionsModel({ baseUrl, model, apiKey? })` from `@future-agi/omega-core`.

The agent looks up an order with a tool and answers in one sentence. By default the recipe starts a scripted Chat Completions server on `127.0.0.1`, so the provider makes real HTTP requests with no key and no network. Two variables point it at your own server instead.

## When to use

- **Your model runs on a local server such as Ollama, LM Studio, vLLM or llama.cpp.** See [2. Which endpoint](#2-which-endpoint).
- **You reach models through a gateway such as LiteLLM.** See [1. The provider is a base URL and a model name](#1-the-provider-is-a-base-url-and-a-model-name).
- **You want `omega eval` to run against that endpoint.** See [5. From the CLI: `omega eval` against the endpoint](#5-from-the-cli-omega-eval-against-the-endpoint).

## When not to use

- **The service has its own wire format, not Chat Completions.** Write an adapter: [11 · Bring your own model provider](../11-byo-provider-adapter/README.md).
- **You run Gemini on Google Cloud with a service account.** Use [05 · Run on Vertex AI](../05-vertex-house-model/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/04-openai-compatible-endpoint/index.test.mjs -->
```bash
node examples/cookbook/04-openai-compatible-endpoint/index.mjs
```

<!-- output-of: node examples/cookbook/04-openai-compatible-endpoint/index.mjs | sed -E 's/127[.]0[.]0[.]1:[0-9]+/127.0.0.1:PORT/' -->
```text
endpoint: http://127.0.0.1:PORT/v1 (scripted server)
answer: Order A-1001 has shipped and should arrive by 2026-09-26.
tool get_order_status ok=true -> {"orderId":"A-1001","status":"shipped","eta":"2026-09-26"}
usage: {"inputTokens":237,"outputTokens":39,"totalTokens":276}
wire: POST /v1/chat/completions model=llama3.2 stream=true auth=none
wire: POST /v1/chat/completions model=llama3.2 stream=true auth=none
```

The server listens on a random port, shown here as `PORT`. The usage figures are the ones the scripted server reports, and the `wire:` lines are the two requests it received.
<!-- tab: Your server -->
Give the server's base URL and a model it serves. For Ollama, which serves the API under `/v1`:

<!-- verified-by: examples/cookbook/04-openai-compatible-endpoint/index.test.mjs -->
```bash
OMEGA_MODEL_BASE_URL=http://127.0.0.1:11434/v1 OMEGA_MODEL=qwen2.5:7b-instruct node examples/cookbook/04-openai-compatible-endpoint/index.mjs
```

Add `OMEGA_MODEL_API_KEY` if the server wants a key; the provider sends it as `Authorization: Bearer …`. The test runs this command against a stand-in server. A real model decides for itself whether to call the tool, so its sentence varies, and nothing caps the calls below the runtime's default of 8 tool turns.
<!-- tab: Your provider -->
> [!CAUTION]
> A vendor's model bills that vendor's account. A model server on your own machine bills nothing.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL`. The first line runs on a Chat Completions server on your machine, the code path this recipe is about. The second line uses the same provider class on Groq with its key variable, as do `google:`, `openrouter:`, `xai:`, `deepseek:` and `mistral:`. The third line uses it on Vertex AI (Gemini), with a service-account key file. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OMEGA_LIVE_MODEL=openai-compatible:qwen2.5:7b-instruct OMEGA_LIVE_BASE_URL=http://127.0.0.1:11434/v1 node examples/cookbook/04-openai-compatible-endpoint/index.mjs
GROQ_API_KEY=... OMEGA_LIVE_MODEL=groq:openai/gpt-oss-120b node examples/cookbook/04-openai-compatible-endpoint/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/04-openai-compatible-endpoint/index.mjs
```

The live run passes `maxTurns: 1`, so it usually makes two model calls, and it refuses a fourth. The Your server tab runs the same server without that cap. With `openai:` or `anthropic:` the recipe runs too, through OpenAI's Responses API or Anthropic's Messages API instead of Chat Completions.

<details><summary>Source</summary>

`openai-compatible:` in the live helper: `packages/core/src/testing/live-model.ts:144-151`. The provider class each vendor prefix builds: `packages/core/src/models.ts:6945-6955` and `packages/core/src/models.ts:7201-7237`. `vertex:` builds a `ChatCompletionsCompatibleProvider` too: `packages/core/src/vertex-auth.ts:249-270`.

</details>
<!-- /tabs -->

## How it works

### 1. The provider is a base URL and a model name

<!-- include: examples/cookbook/04-openai-compatible-endpoint/index.mjs#L16-L37 -->
```js
import { chatCompletionsModel, runAgent, tool } from "@future-agi/omega-core";
import { createOmegaChatModelProvider } from "@future-agi/omega-model-chat-provider";
import { isMain } from "../_shared/fixtures.mjs";
import { createLiveModel, liveModelName, liveModelSpec, startFakeOpenAIServer, withCallBudget } from "@future-agi/omega-core/testing";

// 1. The tool the agent calls. Nothing here depends on which server answers.
const ORDERS = { "A-1001": { status: "shipped", eta: "2026-09-26" }, "A-1002": { status: "processing", eta: "2026-09-30" } };

export const getOrderStatus = tool({
  name: "get_order_status",
  description: "Status and expected delivery date of one order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }) => ({ orderId, ...(ORDERS[orderId] ?? { status: "unknown", eta: null }) })
});

// 2. The provider. `baseUrl` is the server's OpenAI-style root (it usually ends in /v1); the provider
//    POSTs to `${baseUrl}/chat/completions`. `model` is sent as the request's `model` field. `apiKey`
//    becomes `Authorization: Bearer …`; leave it out for a local server and no auth header is sent.
//    `id` is the name agents use in `model`.
export function endpointModel({ baseUrl, model, apiKey, id = "my-endpoint" }) {
  return chatCompletionsModel({ id, baseUrl, model, ...(apiKey ? { apiKey } : {}) });
}
```

`chatCompletionsModel` returns a `ChatCompletionsCompatibleProvider`. It posts to `${baseUrl}/chat/completions`, sends `model` as given, and adds `Authorization: Bearer <apiKey>` only when there is a key. The agent's `model` must equal the provider's `id`, so the id is a name you choose, not the server's model name.

The runtime streams whenever a provider can, so each request carries `stream: true` and `stream_options: { include_usage: true }`, and the answer arrives as server-sent events. Pass `streaming: "off"` in the `runAgent` options to send plain JSON requests. Either way the provider reads tool calls, text and token usage.

<details><summary>Source</summary>

`chatCompletionsModel` and its placeholder default: `packages/core/src/framework.ts:4354-4364`. The request URL: `packages/core/src/models.ts:1061-1063`. The bearer header, from `token()` or `apiKey`: `packages/core/src/models.ts:1242-1247`. The streaming body fields: `packages/core/src/models.ts:1674-1684`. The runtime streams unless `streaming` is `"off"`: `packages/core/src/runtime.ts:10512`.

</details>

### 2. Which endpoint

<!-- include: examples/cookbook/04-openai-compatible-endpoint/index.mjs#L55-L70 -->
```js
// 4. Pick the endpoint: your live model when live, your server when OMEGA_MODEL_BASE_URL is set,
//    otherwise the scripted server. Live runs pass maxTurns: 1: two model calls, three at most.
export async function openEndpoint(env = process.env) {
  const live = liveModelSpec();
  if (live !== undefined) {
    return { model: withCallBudget(createLiveModel(live), { maxCalls: 3 }), where: `${liveModelName()} (live)`, runOptions: { maxTurns: 1 }, close: async () => {} };
  }
  if (env.OMEGA_MODEL_BASE_URL) {
    if (!env.OMEGA_MODEL) throw new Error("Set OMEGA_MODEL to a model your server serves, for example llama3.2.");
    const model = endpointModel({ baseUrl: env.OMEGA_MODEL_BASE_URL, model: env.OMEGA_MODEL, apiKey: env.OMEGA_MODEL_API_KEY });
    return { model, where: env.OMEGA_MODEL_BASE_URL, runOptions: {}, close: async () => {} };
  }
  const server = await startFakeOpenAIServer({ turns: SERVER_TURNS });
  const model = endpointModel({ baseUrl: server.baseUrl, model: "llama3.2" });
  return { model, where: `${server.baseUrl} (scripted server)`, server, runOptions: {}, close: server.close };
}
```

The same agent code runs against three endpoints, chosen in this order:

- **Live:** `OMEGA_LIVE_MODEL` names the model, as in the Your provider tab. `openai-compatible:`, `vertex:`, `groq:`, `google:`, `openrouter:`, `xai:`, `deepseek:` and `mistral:` build a `ChatCompletionsCompatibleProvider`. Their live run exercises this code path against a real server. `openai:` uses OpenAI's Responses API and `anthropic:` the Messages API.
- **Your server:** `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL`, with `OMEGA_MODEL_API_KEY` if needed. `omega chat --backend gateway` and `createOmegaChatModelProviderFromEnv` read the same variables, so one setting covers the SDK and the CLI.
- **Keyless:** [`startFakeOpenAIServer`](../../../docs/public-docs/reference/core/testing.md#startfakeopenaiserver) from `@future-agi/omega-core/testing`, a scripted server on a random local port.

Omega's provider catalog records Ollama at `http://localhost:11434/v1` and LM Studio at `http://localhost:1234/v1`. For any other server, use the address its documentation gives.

<details><summary>Source</summary>

`createVertexGeminiProvider` builds a `ChatCompletionsCompatibleProvider` on Vertex AI's `openapi` endpoint with a token source (`packages/core/src/vertex-auth.ts:249-270`). The environment variables: `packages/model-chat-provider/src/index.ts:117-128` and `packages/cli/src/chat/backend-resolution.ts:376-387`. The catalog entries: `packages/core/src/model-registry/builtin-providers.ts:399-411`. The provider class each live prefix builds: `packages/core/src/models.ts:6945-6955`, `packages/core/src/models.ts:7201-7237` and `packages/core/src/testing/live-model.ts:144-151`.

</details>

### 3. The scripted server

<!-- include: examples/cookbook/04-openai-compatible-endpoint/index.mjs#L39-L53 -->
```js
// 3. The keyless stand-in: an OpenAI-compatible server on 127.0.0.1 that answers in script order.
//    Turn 1 asks for the tool; turn 2 answers from the tool result the provider sent back.
export const SERVER_TURNS = [
  {
    toolCalls: [{ id: "call_1", name: "get_order_status", arguments: { orderId: "A-1001" } }],
    usage: { inputTokens: 96, outputTokens: 18 }
  },
  (body) => {
    const order = JSON.parse(body.messages.at(-1).content);
    return {
      content: `Order ${order.orderId} has ${order.status} and should arrive by ${order.eta}.`,
      usage: { inputTokens: 141, outputTokens: 21 }
    };
  }
];
```

Each entry answers one `POST /chat/completions`, in order, as JSON or as server-sent events. Turn 2 is a function of the request body, so it reads the tool result the provider sent back in `body.messages.at(-1)`. The server records every request, and the test reads the wire from that record: the tool schema in the first request, then the replayed assistant tool call and the `tool` message with `tool_call_id: "call_1"` in the second.

### 4. The same endpoint as a package

<!-- include: examples/cookbook/04-openai-compatible-endpoint/index.mjs#L90-L99 -->
```js
export function packagedEndpointModel({ baseUrl, model, token }) {
  return createOmegaChatModelProvider({
    id: "my-endpoint",
    baseUrl,
    model,
    token,
    credentialRef: "MY_ENDPOINT_TOKEN",
    streamOptions: null
  });
}
```

`createOmegaChatModelProvider` from `@future-agi/omega-model-chat-provider` wraps the same core provider and adds a `descriptor`: the provider kind, the model and a credential reference, which the conformance kit and the `omega model` commands read. Every `chatCompletionsModel` option reaches the core provider. Two are shown here:

- `token` is a function called before each request, for credentials that rotate.
- `streamOptions: null` leaves `stream_options` out of streaming requests, for strict servers that reject unknown fields, such as some llama.cpp and LocalAI builds.

The recipe imports `@future-agi/omega-model-chat-provider` directly by its published package name.

<details><summary>Source</summary>

The package passes every option but its own descriptor fields to the core provider (`packages/model-chat-provider/src/index.ts:68-85`). `streamOptions`: `packages/core/src/models.ts:831-838`.

</details>

### 5. From the CLI: `omega eval` against the endpoint

`omega eval` can run a suite on a Chat Completions endpoint instead of `echo`. The CLI registers the endpoint under `--provider-id`, default `omega-gateway`, so pass the model name your spec uses. This recipe ships [`agent/omega.agent.json`](agent/omega.agent.json) (with `"model": "local-llm"` and the order table) and [`omega.eval.json`](omega.eval.json). From the repository root (or with `omega` installed on `PATH`):

<!-- verified-by: examples/cookbook/04-openai-compatible-endpoint/index.test.mjs -->
```bash
node packages/cli/dist/index.js eval \
  --spec examples/cookbook/04-openai-compatible-endpoint/agent/omega.agent.json \
  --suite examples/cookbook/04-openai-compatible-endpoint/omega.eval.json \
  --provider chat-completions --base-url http://127.0.0.1:11434/v1 --model qwen2.5:7b-instruct --provider-id local-llm
```

The report's `Provider:` line names the endpoint kind, the model and the id: `Provider: chat-completions (model qwen2.5:7b-instruct, provider id local-llm)`. Without `--provider-id local-llm`, the eval exits 1 with `No provider is registered for model 'local-llm'.` before it sends any request. `--api-key-env <NAME>` names the variable that holds a key, default `OMEGA_MODEL_API_KEY`. `omega run` has no `--provider` flag; its `--backend gateway` reads `OMEGA_MODEL_BASE_URL` and refuses to start without it.

<details><summary>Source</summary>

The provider id default and the `Provider:` line: `packages/cli/src/cli-main.ts:7740-7753`. The gateway backend refuses without an endpoint: `packages/cli/src/chat/backend-resolution.ts:116-119`, `packages/cli/src/chat/backend-resolution.ts:376-387`.

</details>

## What the test checks

[`index.test.mjs`](index.test.mjs) sends every request over real HTTP to scripted servers on `127.0.0.1` and asserts that:

- the tool call reaches the tool, and the answer and the summed usage come from the server's replies;
- each request is `POST /v1/chat/completions` with the configured model, `stream: true`, `stream_options: { include_usage: true }`, the tool's JSON Schema and no `Authorization` header, and the second one replays the tool call and its result;
- an `apiKey` becomes `Authorization: Bearer …`, `streaming: "off"` sends plain JSON, and the packaged provider calls `token()` once per request and omits `stream_options`;
- a 429 fails the run after exactly one request, and a spend budget refuses the unpriced endpoint before any request;
- `omega eval --provider chat-completions` fails without a matching `--provider-id` and passes with one;
- the three `OMEGA_MODEL*` variables send the recipe to another server, and a missing `OMEGA_MODEL` stops it with a clear message.

## Limits

> [!WARNING]
> **Limits.**
> - `ollama:<model>` reaches Ollama's native `/api/chat` on `OLLAMA_HOST` (default `http://localhost:11434`), not the `/v1` route this recipe uses, and `lmstudio:` reaches LM Studio only at its default address, `http://127.0.0.1:1234/v1`. `runAgent` resolves some `vendor:model` strings on its own: openai, anthropic, azure, google/gemini, groq, openrouter, xai/grok, deepseek, mistral, cohere, ollama, sap-ai-core, vertex and watsonx. It also resolves the providers of the [models.dev catalog](../../../docs/public-docs/integrations/models/models-dev.md). For any other server, or another address, pass a provider built with `baseUrl`.
> - Without `baseUrl`, `chatCompletionsModel` calls the placeholder host `https://models.example/v1`.
> - A 429 or 5xx fails the run on the first error, with the status and body in the message. [08 · Router and retry](../08-router-and-retry/README.md) adds retries.
> - Under a spend budget the endpoint counts as paid, a local model included, and is refused before any request until it has a positive `priceTable` entry under its id. [09 · Budget-capped agent](../09-budget-capped-agent/README.md) covers budgets.
> - A request times out when the server has sent nothing for 300 seconds, unless you pass `timeoutMs`; a value of 0 or less turns that off. An answer that keeps arriving is not cut; `totalTimeoutMs` sets a wall clock.
> - Whether a local model calls tools well depends on the model and the server. The recipe proves the wire format, not a given model's tool use.

<details><summary>Source</summary>

The zero-config vendors: `packages/core/src/models.ts:10063`, with the native-protocol ones from `packages/core/src/native-protocol-routes.ts:32-43`. The provider declares `billing: "paid"` (`packages/core/src/models.ts:1125-1126`), and the budget refuses an unpriced paid provider (`packages/core/src/spend-budget.ts:1017-1024`). The default deadline: `packages/core/src/models.ts:295-303`.

</details>

## Try this

- Run the recipe against a server you already have, with the command in the Your server tab. If the server mishandles streamed tool calls, add `streaming: "off"` to the `runOrderAgent` call.
- Wrap `endpointModel(...)` in `createRetryingModelProvider` as in [08 · Router and retry](../08-router-and-retry/README.md), then script a 429 as the first `SERVER_TURNS` entry.
- Give the provider a price with `spendBudget: { maxRunUsd: 0.01, priceTable: { "my-endpoint": { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.1 } } }` and read `result.usage.costUsd`.

## Next

<!-- cards -->
- [05 · Run on Vertex AI](../05-vertex-house-model/README.md): the service-account route when you name a `vertex:` model.
- [06 · Streaming agent](../06-streaming-agent/README.md): the stream events this provider produces.
- [OpenAI-compatible endpoints](../../../docs/public-docs/integrations/models/openai-compatible.md): every option, and the servers it has been pointed at.
- [11 · Bring your own model provider](../11-byo-provider-adapter/README.md): a server that does not speak Chat Completions.
<!-- /cards -->
