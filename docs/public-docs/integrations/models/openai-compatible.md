# OpenAI-compatible endpoints
<!-- page: type=integration status=ready evidence=ci vendor=openai-compatible package=@omega/core import=@omega/core applies-to=sdk live=live-pass live-checked=2026-10-06 -->

Run agents on any server that speaks OpenAI's Chat Completions API, such as a local model server, a proxy, or a cloud provider with no prefix of its own. Build the provider with `chatCompletionsModel` from the server's URL and a model name.

## When to use

- **A local server other than Ollama's native API:** LM Studio, vLLM, the llama.cpp server, or Ollama's `/v1`. [Run it on your machine](#run-it-on-your-machine).
- **A gateway or proxy in front of your models,** such as LiteLLM. [Through a LiteLLM proxy](#through-a-litellm-proxy).
- **A cloud provider with no prefix of its own** but an OpenAI-compatible API. [Minimal example](#minimal-example).
- **A different server per deployment, set by variables.** [Point a deployment at an endpoint](#point-a-deployment-at-an-endpoint).

## When not to use

- **You need Ollama's own settings,** such as the context window: use [Ollama (native API)](ollama.md).
- **The vendor has its own route,** such as OpenAI or Anthropic: pick it from [Model providers](index.md).
- **Azure OpenAI or AWS Bedrock:** use [Azure OpenAI](azure-openai.md) or [AWS Bedrock](aws-bedrock.md).
- **Long tool loops on a very small model:** use a larger model, or test the flow with the [scripted model](scripted-and-echo.md).

## At a glance

Each cell below is backed by a wire-format test ([how the matrix is built](index.md#how-this-matrix-is-built)):

<!-- provider-matrix: glance chatCompletionsModel structuredResponsesModel -->

<!-- table: matrix -->
| Capability | `chatCompletionsModel()` | `structuredResponsesModel()` |
| --- | --- | --- |
| Text | yes | yes |
| Image input | yes | yes |
| File input | no — refused before the call | yes |
| Tool calls | yes | yes |
| Images from tools | no — opt in with `toolResultImageBridge` | yes |
| Streaming | yes | yes |
| Usage | yes | yes |
| Output cap | yes | yes |
| Temperature | yes | yes |
| Billing | paid | paid |

<!-- /provider-matrix -->

- **Provider:** `chatCompletionsModel(options)` returns a `ChatCompletionsCompatibleProvider`, the same class the `google:`, `groq:` and other prefixes build. `gatewayModel()` builds one from `OMEGA_MODEL_*` variables. For a server that speaks the Responses API instead, `structuredResponsesModel` builds a `StructuredResponsesProvider`.
- **Endpoint:** `<baseUrl>/chat/completions`, where `baseUrl` is the server's OpenAI-style root, usually ending in `/v1`.
- **Key:** none by default. `apiKey` is sent as `Authorization: Bearer <apiKey>`, and `token` supplies one per request.
- **Reference:** [provider matrix](index.md), [`chatCompletionsModel` options](../../components/models-and-providers-options.md#chatcompletionsmodel).

| Server | Base URL the CLI's catalog knows | Key |
| --- | --- | --- |
| Ollama | `http://localhost:11434/v1` | Omega's catalog allows a keyless route; supply credentials if your server requires them. |
| LM Studio | `http://localhost:1234/v1` | Omega's catalog allows a keyless route; supply credentials if your server requires them. |
| vLLM, the llama.cpp server, a LiteLLM proxy | the URL the server prints; pass it as `baseUrl` | the one you configured, if any |

<details><summary>Source</summary>

The local servers in the CLI's catalog: `packages/core/src/model-registry/builtin-providers.ts:399-417`. `chatCompletionsModel` and `gatewayModel`: `packages/core/src/framework.ts:4354-4383`. The provider class: `packages/core/src/models.ts:1065-1117`.

</details>

## Set up

<!-- steps -->
### Start the server

Start your model server and load a model. For Ollama, pull the model first: the example below uses `qwen2.5:0.5b` (about 400 MB), so run `ollama pull qwen2.5:0.5b`. For LM Studio, start its local server, and pass its model name as the command's second argument.

### Find the base URL and model name

Use the server's OpenAI-compatible root, which ends in `/v1` on the servers above, and the model name the server lists. The provider posts to `<baseUrl>/chat/completions`.

### Pass a key only if the server wants one

A local server usually needs no key. Leave `apiKey` out and no `Authorization` header is sent.
<!-- /steps -->

## Minimal example

<!-- include: examples/docs/integrations/models/im1/openai-compatible.ts#L1-L19 -->
```ts
import { chatCompletionsModel, runAgent } from "@omega/core";

export async function main(baseUrl = "http://localhost:11434/v1", model = "qwen2.5:0.5b") {
  const local = chatCompletionsModel({
    id: "local", // (1)
    baseUrl, // (2)
    model // (3)
  });

  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: local.id },
    "What is the capital of Portugal?",
    { providers: [local] } // (4)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
```

<!-- annotations -->
1. The name agents use in `model`. It is not sent to the server.
2. The server's OpenAI-style root. Ollama's is the default here; pass another on the command line.
3. The model name the server knows, sent as `model`. The command line's second argument replaces it.
4. Passing `providers` stops `runAgent` from building a provider from the model string, so the ids must match.

> [!NOTE]
> Tested in CI against a Chat Completions server the test starts on `127.0.0.1`: the provider makes real HTTP requests to it.

<!-- verified-by: examples/docs/integrations/models/local/openai-compatible-minimal.live.test.ts -->
```text title="Not run by CI: needs your model server"
node --import tsx examples/docs/integrations/models/im1/openai-compatible.ts http://localhost:11434/v1 qwen2.5:0.5b
```

```text title="Recorded 2026-10-06, Ollama 0.32.0; not run by CI"
Portugal's capital city is Lisbon.
```

A small model can still get facts wrong; [Run it on your machine](#run-it-on-your-machine) shows when.

`examples/docs/integrations/models/local/openai-compatible-minimal.live.test.ts` runs the command above on a real Ollama. The script sets no temperature or seed, so the words change from run to run. Run it with `OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/models/local/openai-compatible-minimal.live.test.ts`.

## What the server receives

The script below starts a Chat Completions server on `127.0.0.1`, runs the example against it, and prints the request the server got:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/models/im1/openai-compatible-output.ts -->
```text
POST /v1/chat/completions
  authorization: (none)
  body: model qwen2.5:0.5b, stream true, stream_options {"include_usage":true}
  system: Answer in one sentence.
  user: What is the capital of Portugal?
answer: Lisbon is the capital of Portugal.
usage: 50 input and 10 output tokens
```

- **No key, no header.** With no `apiKey` or `token`, no `Authorization` header is sent.
- **Streaming** is on, with `stream_options: { include_usage: true }`, so the last chunk reports the call's token usage. A server that rejects fields it does not know needs `streamOptions: null`.
- **The system prompt** comes first. Each `function` tool includes its JSON schema. [Wire names](../../components/tools-options.md#provider-wire-names-and-collisions) permit letters, digits, `_` and `-`; Omega maps other characters to `_` and maps calls back.

When the server is not running, the run fails with `fetch failed`. When it answers with an HTTP error, the run fails with `Model provider <id> failed: <status> <body>`.

<details><summary>Source</summary>

The request, its headers and errors: `packages/core/src/models.ts:1242-1288`. The body and `stream_options`: `packages/core/src/models.ts:1589-1695`. Tool names: `packages/core/src/models.ts:8190-8210`.

</details>

## Run it on your machine

This script runs four steps on the OpenAI-compatible route and prints what each returned: a plain answer, a tool call, a streamed answer, and a JSON-schema answer. It defaults to Ollama's `/v1`:

<!-- include: examples/docs/integrations/models/local/openai-compatible-local.ts#L6-L83 -->
```ts
import { agent, chatCompletionsModel, createOmega, jsonObjectOutput, runAgent, tool } from "@omega/core";

export async function main(baseUrl = "http://localhost:11434/v1", model = "qwen2.5:0.5b", apiKey?: string) {
  const local = chatCompletionsModel({
    id: "local", // (1)
    baseUrl, // (2)
    model, // (3)
    ...(apiKey !== undefined ? { apiKey } : {}), // (4)
    nativeStructuredOutput: true // (5)
  });
  const lines: string[] = [];

  // 1. A plain answer.
  const plain = await runAgent(
    { name: "Helper", instructions: "Answer in one short sentence.", model: local.id, temperature: 0 },
    "What is the capital of Portugal?",
    { providers: [local] }
  );
  lines.push(`chat: ${String(plain.content).trim()}`);

  // 2. A tool call.
  const calls: string[] = [];
  const getOrderStatus = tool({
    name: "get_order_status",
    description: "Status of one order, by its id such as A-1001.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      calls.push(JSON.stringify({ orderId }));
      return { orderId, status: "shipped" };
    }
  });
  const withTool = await runAgent(
    { name: "Orders", instructions: "Use get_order_status to look orders up.", model: local.id, temperature: 0, tools: [getOrderStatus] },
    "What is the status of order A-1001?",
    { providers: [local] }
  );
  lines.push(`tool calls: ${calls.length === 0 ? "none" : calls.map((args) => `get_order_status ${args}`).join(", ")}`);
  lines.push(`tool answer: ${String(withTool.content).trim()}`);

  // 3. A streamed answer.
  let deltas = 0;
  let streamed = "";
  await runAgent(
    { name: "Helper", instructions: "Answer in one short sentence.", model: local.id, temperature: 0 },
    "Name one primary colour.",
    {
      providers: [local],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            deltas += 1;
            streamed += event.content;
          }
        }
      }
    }
  );
  lines.push(`stream: ${deltas} text deltas: ${streamed.trim()}`);

  // 4. An answer that must match a JSON Schema, sent as response_format.
  const app = createOmega({
    providers: [local],
    agents: [
      agent({
        name: "Extractor",
        instructions: "Return the city and its country.",
        model: local.id,
        temperature: 0,
        output: jsonObjectOutput({ city: { type: "string" }, country: { type: "string" } }) // (6)
      })
    ]
  });
  const structured = await app.runJson("Lisbon is lovely in May.");
  lines.push(`structured: ${JSON.stringify(structured.value)}`);

  for (const line of lines) console.log(line);
  return { lines, calls, deltas, value: structured.value };
}
```

<!-- annotations -->
1. The name agents use in `model`; it is not sent.
2. The server's `/v1` root, or the first argument.
3. The model name the server lists, or a proxy's alias.
4. Only for a server that wants a key; the script reads `LOCAL_API_KEY`.
5. Send the output schema as `response_format`. Without it, `runJson` still shows the model the schema and checks the reply.
6. The schema `runJson` checks the answer against.

Every agent sets `temperature: 0`, so the answers repeat.

<!-- verified-by: examples/docs/integrations/models/local/openai-compatible-local.live.test.ts -->
```text title="Not run by CI: needs Ollama"
ollama pull qwen2.5:0.5b
node --import tsx examples/docs/integrations/models/local/openai-compatible-local.ts
```

```text title="Recorded 2026-10-06, Ollama 0.32.0 /v1, qwen2.5:0.5b; not run by CI"
chat: Portugal's capital is Lisbon.
tool calls: get_order_status {"orderId":"A-1001"}
tool answer: The order A-1001 is currently shipped.
stream: 6 text deltas: Red is a primary color.
structured: {"city":"Lisbon","country":"Portugal"}
```

| Line | What to look at |
| --- | --- |
| `tool calls` | One call with the right argument. `none` means the model or server does not do tool calls |
| `stream` | More than one delta: streaming works end to end |
| `structured` | The value `runJson` parsed and checked |

Without `temperature: 0`, the same model answered "Porto is the capital of Portugal." in one run and "Bruges, Belgium" in another: a small model needs greedy sampling.

In CI, `openai-compatible-local.test.ts` in the same folder runs the script against the local server and checks each request: the path, `temperature: 0`, no key unless given, and `response_format` on the last one only.

### Run the live test

`packages/core/src/openai-compatible-local.live.test.ts` checks the four steps against Ollama's real `/v1`, and the [embedder](../../memory/embeddings.md#the-openai-compatible-embedder) against `/v1/embeddings`. It skips, and prints the command, when Ollama or a model is missing:

<!-- verified-by: packages/core/src/openai-compatible-local.live.test.ts -->
```text title="Not run by CI: needs Ollama"
ollama pull qwen2.5:0.5b && ollama pull all-minilm && ollama pull nomic-embed-text
pnpm --filter ./packages/core exec vitest run src/openai-compatible-local.live.test.ts --reporter=verbose
```

```text title="Recorded 2026-10-06, Ollama 0.32.0; not run by CI"
 ✓ src/openai-compatible-local.live.test.ts > chatCompletionsModel against Ollama's /v1 (qwen2.5:0.5b) > answers, streams by default and reads usage from the last chunk 176ms
 ✓ src/openai-compatible-local.live.test.ts > chatCompletionsModel against Ollama's /v1 (qwen2.5:0.5b) > calls a function tool and answers from its result 480ms
 ✓ src/openai-compatible-local.live.test.ts > chatCompletionsModel against Ollama's /v1 (qwen2.5:0.5b) > streams the answer as several text deltas 189ms
 ✓ src/openai-compatible-local.live.test.ts > chatCompletionsModel against Ollama's /v1 (qwen2.5:0.5b) > sends the output schema as response_format and gets a valid value back 371ms
 ✓ src/openai-compatible-local.live.test.ts > createOpenAIEmbedder against Ollama's /v1/embeddings > all-minilm: real 384-number vectors that rank by meaning 231ms
 ✓ src/openai-compatible-local.live.test.ts > createOpenAIEmbedder against Ollama's /v1/embeddings > nomic-embed-text: real 768-number vectors that rank by meaning 117ms
 ✓ src/openai-compatible-local.live.test.ts > createOpenAIEmbedder against Ollama's /v1/embeddings > an unknown embedding model fails soft: degraded lexical vectors and an onFallback reason 4ms

 Test Files  1 passed (1)
      Tests  7 passed (7)
```

## Through a LiteLLM proxy

Omega can call a LiteLLM proxy through its configured OpenAI-compatible base URL, using the model aliases and credentials you configure there. Consult LiteLLM's documentation and your proxy settings for authentication and key-rejection behavior; Omega's client does not establish that a rejected key prevents a backend model call.

<!-- include: examples/docs/integrations/models/local/litellm.yaml#L11-L22 -->
```yaml
model_list:
  - model_name: local-chat
    litellm_params:
      model: ollama_chat/qwen2.5:0.5b
      api_base: http://host.docker.internal:11434
  - model_name: local-embed
    litellm_params:
      model: ollama/nomic-embed-text
      api_base: http://host.docker.internal:11434

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

Start the proxy in Docker, then run the same script through it, with the proxy's key and the alias as the model:

<!-- verified-by: examples/docs/integrations/models/local/openai-compatible-local.live.test.ts -->
```text title="Not run by CI: needs Ollama and Docker; run from the repository root"
docker run -d --name omega-litellm -p 54000:4000 -m 1g -e LITELLM_MASTER_KEY=sk-local-test \
  -v "$PWD/examples/docs/integrations/models/local/litellm.yaml:/app/config.yaml:ro" \
  ghcr.io/berriai/litellm:v1.103.3 --config /app/config.yaml --port 4000
until curl -sf -o /dev/null -H 'authorization: Bearer sk-local-test' http://127.0.0.1:54000/v1/models; do sleep 2; done
LOCAL_API_KEY=sk-local-test node --import tsx examples/docs/integrations/models/local/openai-compatible-local.ts http://127.0.0.1:54000/v1 local-chat
```

```text title="Recorded 2026-10-06, LiteLLM v1.103.3 in front of Ollama 0.32.0; not run by CI"
chat: Portugal's capital is Lisbon.
tool calls: get_order_status {"orderId":"A-1001"}
tool answer: The order A-1001 is currently shipped.
stream: 6 text deltas: Red is a primary color.
structured: {"city":"Lisbon","country":"Portugal"}
```

The answers match the direct run: the proxy passes tools, streaming and `response_format` through.

| Through the proxy | What to know |
| --- | --- |
| `model` | The alias from `model_name`, here `local-chat`, not Ollama's name |
| `apiKey` | Omega can call a LiteLLM proxy through its configured OpenAI-compatible base URL, using the model aliases and credentials you configure there. Consult LiteLLM's documentation and your proxy settings for authentication and key-rejection behavior; Omega's client does not establish that a rejected key prevents a backend model call. |
| Embeddings | `createOpenAIEmbedder` with `model: "local-embed"` needs `dimensions: 768`, because the alias's length is not known |

`packages/core/src/openai-compatible-litellm.live.test.ts` checks all of it against the running proxy. It skips, and prints the command, when the proxy is not reachable:

<!-- verified-by: packages/core/src/openai-compatible-litellm.live.test.ts -->
```text title="Not run by CI: needs the proxy above"
pnpm --filter ./packages/core exec vitest run src/openai-compatible-litellm.live.test.ts --reporter=verbose
docker rm -f omega-litellm
```

```text title="Recorded 2026-10-06; not run by CI"
 ✓ src/openai-compatible-litellm.live.test.ts > chatCompletionsModel through a LiteLLM proxy in front of Ollama > answers with the key as a bearer token, streaming, with usage 510ms
 ✓ src/openai-compatible-litellm.live.test.ts > chatCompletionsModel through a LiteLLM proxy in front of Ollama > calls a function tool through the proxy and answers from its result 2742ms
 ✓ src/openai-compatible-litellm.live.test.ts > chatCompletionsModel through a LiteLLM proxy in front of Ollama > streams the answer as several text deltas 607ms
 ✓ src/openai-compatible-litellm.live.test.ts > chatCompletionsModel through a LiteLLM proxy in front of Ollama > passes response_format through and gets a value that matches the schema 2726ms
 ✓ src/openai-compatible-litellm.live.test.ts > chatCompletionsModel through a LiteLLM proxy in front of Ollama > a key other than the proxy's is refused before any model call 5ms
 ✓ src/openai-compatible-litellm.live.test.ts > chatCompletionsModel through a LiteLLM proxy in front of Ollama > embeds through the proxy's /v1/embeddings under its alias 123ms

 Test Files  1 passed (1)
      Tests  6 passed (6)
```

`examples/docs/integrations/models/local/openai-compatible-local.live.test.ts` runs the script itself, on Ollama's `/v1` and through this proxy, and checks the shape of each line. Both halves passed on 2026-10-06. Run it with `OMEGA_TEST_LITELLM_URL=http://127.0.0.1:54000/v1 OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/models/local/openai-compatible-local.live.test.ts`; without that variable the proxy half skips.

## Point a deployment at an endpoint

`gatewayModel()` reads the endpoint from variables, so the same code runs against a different server in each deployment:

| Variable | Sets | When unset |
| --- | --- | --- |
| `OMEGA_MODEL_BASE_URL` | `baseUrl` | the placeholder `https://models.example/v1` |
| `OMEGA_MODEL` | `model` | `omega-default` |
| `OMEGA_MODEL_API_KEY` | `apiKey` | no key |
| `OMEGA_MODEL_PROVIDER_ID` | `id` | `gateway` |

An option you pass wins over its variable. [gatewayModel](../../components/models-and-providers-options.md#gatewaymodel) shows it with a tested example.

<details><summary>Source</summary>

`packages/core/src/framework.ts:4366-4383`.

</details>

## Options

`chatCompletionsModel` and `structuredResponsesModel` take many options, and every field of each is explained, with a tested example, on [Model provider options](../../components/models-and-providers-options.md#chatcompletionsmodel). These are the ones a self-hosted or proxied server most often needs:

| Your server | Option | Details |
| --- | --- | --- |
| Any server | `baseUrl`, `model` | `baseUrl` defaults to a placeholder that does not answer: set it explicitly |
| Rejects `stream_options` with a `400` | `streamOptions: null` | [Request fields](../../components/models-and-providers-options.md#request-fields) |
| Needs a key or a rotating token | `apiKey`, `token` | [Endpoint and credentials](../../components/models-and-providers-options.md#endpoint-and-credentials) |
| Needs extra headers, such as a team or routing header | `defaultHeaders` | [Endpoint and credentials](../../components/models-and-providers-options.md#endpoint-and-credentials) |
| Takes vendor fields, or a reasoning effort | `extraBody`, `reasoningEffort`, `requestThinkingDisableExtraBody` | [Request fields](../../components/models-and-providers-options.md#request-fields) |
| Can take more than five minutes before it sends anything (a long think, or a long answer without streaming) | `timeoutMs` (the idle limit, five minutes by default) | [Deadline and transport](../../components/models-and-providers-options.md#deadline-and-transport) |
| Sits behind a proxy or custom TLS | `fetch` | [Deadline and transport](../../components/models-and-providers-options.md#deadline-and-transport) |
| Serves a vision model, and tools return images | `toolResultImageBridge`, `imageDetailPolicy` | [Images](../../components/models-and-providers-options.md#images) |
| Serves Gemini | `thoughtSignatureFallback` | [Gemini thought signatures](../../components/models-and-providers-options.md#gemini-thought-signatures) |
| Speaks the Responses API and rejects some fields | `structuredResponsesModel` with `supportsTemperature`, `honorsMaxOutputTokens`, `supportsToolChoiceNone`, `requireStream` | [Endpoints that accept less](../../components/models-and-providers-options.md#endpoints-that-accept-less) |

The tests on this page check three of them against the local server: no `apiKey` sends no `Authorization` header, an `apiKey` sends `Bearer <apiKey>`, and `streamOptions: null` leaves `stream_options` out.

## Limits

> [!WARNING]
> **Limits.**
> - `chatCompletionsModel`'s only output-length option is `defaultMaxOutputTokens`. Without it, a call is capped only when a spend budget or a run's `modelSettings.maxOutputTokens` or `pidBudgetController` sets a cap. See [Models and providers](../../components/models-and-providers.md#limits).
> - A file part is refused before the call: this provider takes text and images only.
> - An image a tool returns reaches the model only with `toolResultImageBridge: "user-message"`.
> - Whether a server honours a field, such as `tools`, `stream_options` or `reasoning_effort`, is up to the server. Omega sends the fields and reads the answer; it does not check the server first.
> - Azure OpenAI's deployment API is not a plain Chat Completions server: it has its own route, [Azure OpenAI](azure-openai.md). AWS Bedrock is not one either: it has its own route, [AWS Bedrock](aws-bedrock.md).

<details><summary>Source</summary>

The Chat Completions provider's only output-token cap option is `defaultMaxOutputTokens` (`packages/core/src/models.ts:949-954`; none in `packages/core/src/chat-completions-vendor-options.ts:15-30`), and a spend budget's default allowance comes from `limits` (`packages/core/src/models.ts:937-948`); `max_tokens` comes from the request's `maxOutputTokens`, else `defaultMaxOutputTokens`, at `packages/core/src/models.ts:1685-1688`, and the runtime sets that from its spend plan, `modelSettings.maxOutputTokens` or `pidBudgetController` at `packages/core/src/runtime.ts:5436-5443`. The provider defaults to text and images and additionally declares file support when `pdfAsImageUrl` or `pdfAsFilePart` is enabled (`packages/core/src/models.ts:1121-1122`, `packages/core/src/models.ts:1160`).

</details>

## Related

<!-- cards -->
- [Use a local model](../../how-to/models/use-a-local-model.md): Ollama, LM Studio and vLLM step by step.
- [Models and providers](../../components/models-and-providers.md#openai-compatible-endpoints-local-or-hosted): endpoints next to the other providers.
- [Provider matrix](index.md): every route side by side, and the providers the CLI's catalog knows.
- [Cookbook 04](../../../../examples/cookbook/04-openai-compatible-endpoint/README.md): an agent against a local fake endpoint, with retries.
<!-- /cards -->
