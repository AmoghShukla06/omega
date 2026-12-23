# Mistral
<!-- page: type=integration status=ready evidence=ci-replay vendor=mistral package=@omega/core import=@omega/core live=experimental-unverified live-checked=2026-12-14 -->

Run agents on Mistral's models by writing `mistral:<model>` as the agent's model. On the direct route, Omega reaches Mistral through its OpenAI-compatible Chat Completions endpoint, with the built-in `ChatCompletionsCompatibleProvider`. A selected one-key gateway route supplies its own endpoint and model.

## When to use

- **Mistral's models from Mistral's own API.** See the [Minimal example](#minimal-example).
- **Start on Mistral's service and later run the same open weights on your machine.** Start here, then use [Ollama](ollama.md).
- **Typed JSON that `runJson` checks and repairs.** See [Get typed JSON](../../how-to/models/get-typed-json.md).
- **A vendor based in the EU.** Mistral is a French company; check its terms for where your plan stores data. See the [Minimal example](#minimal-example).

## When not to use

- **Typed JSON the vendor enforces.** This route puts the schema in the prompt; use [OpenAI](openai.md) or [Anthropic](anthropic.md) ([native structured output](../../components/structured-output.md#native-structured-output)).
- **One key for many vendors.** Use [OpenRouter](openrouter.md).
- **Tests and CI with no key.** Use [Scripted and echo models](scripted-and-echo.md).
- **A spend cap without your own prices.** Omega has no built-in price for Mistral models, and does not know the model's context window: set a [price](../../how-to/models/cap-spend.md#price-the-model) and [`windowMax`](../../components/context-engineering.md), or use [`vertex:gemini-3.5-flash`](vertex-ai.md), which has a built-in price.

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Tool calls | yes | A tool name is sent with each character other than letters, digits, `_` and `-` replaced by `_`, and mapped back |
| Streaming | yes | The runtime streams by default and asks for usage in the last chunk |
| Token usage | yes | `result.usage` adds up every call of the run |
| Image input | yes | Sent as `image_url` parts; the model you name must accept images |
| File, audio and video input | no | Refused before the request is sent |
| Temperature | yes | From a run's `modelSettings.temperature`, else the agent's spec |
| Output cap (`max_tokens`) | yes | The run's cap (a spend budget's per-call cap, `modelSettings.maxOutputTokens` or `pidBudgetController`, the lowest when several are set), else `defaultMaxOutputTokens` on `chatCompletionsModel`, else none |
| Reasoning effort, extra headers | partial | Through `chatCompletionsModel`, not the prefix |
| Content-filter stops | yes | Reported as `result.decline` |
| Structured output | partial | The schema goes into the instructions and `runJson` checks the reply; the request carries `response_format` by default for this prefix ([Structured output](../../components/structured-output.md#what-the-model-sees)) |
| Built-in price | no | A spend budget needs your price for the model |

- **Model id:** `mistral:<model>`, for example `mistral:mistral-large-latest`. Everything after the first colon is sent to Mistral as the model name.
- **Key:** `MISTRAL_API_KEY`, sent as `Authorization: Bearer <key>`.
- **Endpoint:** `POST https://api.mistral.ai/v1/chat/completions`.
- **Provider:** `createProviderFromModel` builds a `ChatCompletionsCompatibleProvider` for the string; `runAgent` calls it for you.
- **Reference:** every field of the provider behind the prefix is on [Model provider options](../../components/models-and-providers-options.md#chatcompletionsmodel).

<details><summary>Source</summary>

The route and its key variable: `packages/core/src/models.ts:6961`. Temperature and the output cap: `packages/core/src/runtime.ts:5460-5462`, `packages/core/src/runtime.ts:5436-5443`, `packages/core/src/models.ts:1685-1688`. The provider the prefix builds: `packages/core/src/models.ts:7225-7244`. What the provider supports and how it bills: `packages/core/src/models.ts:1121-1126`. Tool names: `packages/core/src/models.ts:8196-8216`. Images: `packages/core/src/models.ts:7787-7796`. Declines: `packages/core/src/models.ts:1309-1315`, `packages/core/src/models.ts:9085-9094`. Usage: `packages/core/src/models.ts:8745-8813`. Structured output: the contract is appended to the instructions, `packages/core/src/framework.ts:5438-5466`; `runJson` checks the reply, `packages/core/src/framework.ts:7832-7867`; the request body has a `response_format` from a provider built with `nativeStructuredOutput`, which the prefix turns on by default, `packages/core/src/models.ts:1629-1691`. The matrix is asserted by `examples/docs/integrations/models/im2/capabilities.test.ts:1-130`.

</details>

## Set up

<!-- steps -->
### Get a key

Create an API key in your Mistral account. Mistral bills the calls your agents make with it.

### Set the key

Not run by CI:

```text
export MISTRAL_API_KEY="<your Mistral API key>"
```

The provider reads the variable when it is built, and `runAgent` builds it when the run starts. A missing key is not caught before the call: the request goes out with no `Authorization` header, and Mistral refuses it.

### Choose a model

Put the Mistral model name after the prefix. Omega keeps no list of Mistral models for this route and checks none: the name is sent as you write it.

### Check the key and the endpoint

> [!CAUTION]
> This command calls Mistral once with your key, and Mistral bills the call.

Not run by CI:

```text
omega model smoke chat-completions-compatible \
  --base-url https://api.mistral.ai/v1 \
  --model mistral-large-latest --api-key-env MISTRAL_API_KEY
```

It asks the model to repeat a one-time phrase, and exits 0 only when the reply matches. The output below is not from Mistral: it is this command run against a local stand-in server that answers with the phrase. The one-time id and the duration change on every run, so they are placeholders. `live: yes` means the CLI made a real HTTP call, here to the stand-in. The last line is the stand-in's.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/models/im2/model-smoke-standin.ts mistral -->
```text
model provider smoke: passed
provider: gateway
kind: chat-completions-compatible
model: mistral-large-latest
live: yes
challenge: mpsc_<one-time id> passed
duration: <ms>
response chars: 41
stand-in saw: POST /v1/chat/completions, model mistral-large-latest, the key as a bearer token
```
<!-- /steps -->

<details><summary>Source</summary>

The key is read when the provider is built, and no header is sent without one: `packages/core/src/models.ts:7206-7207`, `packages/core/src/models.ts:1242-1247`. `runAgent` builds the provider: `packages/core/src/framework.ts:2991-2995`. The smoke command's Chat Completions provider and exit code: `packages/cli/src/model-command.ts:977-1003`, `packages/cli/src/model-smoke-exit-code.ts:18-40`.

</details>

## Minimal example

The weather agent from the quickstart, on a Mistral model:

<!-- include: examples/docs/integrations/models/im2/mistral.ts#L3-L26 -->
```ts
import { runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "mistral:mistral-large-latest", // (1)
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. `mistral:` picks Mistral's endpoint and `MISTRAL_API_KEY`. Mistral receives `mistral-large-latest` as the model name.

> [!NOTE]
> Tested in CI against fixture responses; CI does not call Mistral.

Run against fixture replies in Mistral's wire format, not captured from a live call, the example sends these two requests. The key header shows the variable its value comes from:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/models/im2/mistral-output.ts -->
```text
request 1: POST https://api.mistral.ai/v1/chat/completions
  accept: text/event-stream
  authorization: Bearer <MISTRAL_API_KEY>
  content-type: application/json
  body: model "mistral-large-latest", tools [get_weather], stream true
        stream_options {"include_usage":true}
request 2: POST https://api.mistral.ai/v1/chat/completions
  body: model "mistral-large-latest", tool result {"city":"Lisbon","forecast":"sunny, 24 degrees"}
answer: In Lisbon today it is sunny and 24 degrees.
```

The first request offers `get_weather`. Mistral's reply asks for it, the runtime runs the tool in your process, and the second request carries its result. The test also checks that the answer's usage adds up both calls, and that a tool named `weather.today` is offered as `weather_today` and its call comes back to `weather.today`.

> [!CAUTION]
> This command calls Mistral with your key, and Mistral bills the calls.

Not run by CI:

```text
node --import tsx examples/docs/integrations/models/im2/mistral.ts
```

## Live smoke test

`examples/docs/integrations/models/live/mistral.live.test.ts` runs an agent that must call an `add` tool, then answer in a `{ sum, sentence }` schema. It needs `MISTRAL_API_KEY`, and is skipped as `KEY-PENDING` without it. Its keyless half runs in CI: it checks that the route calls `api.mistral.ai` and carries the schema in the system prompt, with no native format field.

**Status:** Experimental: not yet verified against the live service (status as of 2026-12-14). The output on this page comes from fixture replies, not a live call.

> [!CAUTION]
> This command calls Mistral, and Mistral bills the calls.

Not run by CI:

<!-- verified-by: examples/docs/integrations/models/live/mistral.live.test.ts -->
```text
MISTRAL_API_KEY=<your key> node --import tsx --test examples/docs/integrations/models/live/mistral.live.test.ts
```

## Options

### Where the key comes from

`runAgent` calls `createProviderFromModel("mistral:…")` with no options. Call it yourself to take the key from somewhere else, or to send the requests through your own `fetch`:

<!-- fields: CreateProviderFromModelOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `providerDefaults` | `ProviderDefaultsOptOut` \| `false` | No | — | Opts out of the defaults a provider built from a model string turns on: `{ serverTools: false, serviceTier: false, promptCacheTtl: false, contextManagement: false, reasoningSummary: false }`. Each field is the provider option of the same name. Only `false` is accepted. `providerDefaults: false` turns every one of them off. `OMEGA_ANTHROPIC_SERVER_TOOLS=off` in the `env` (or the process environment) has the effect of `serverTools: false` for Anthropic models. |
| `reasoningEffort` | `string` | No | — | The reasoning effort of every request this provider sends (for example `"low"`, `"medium"` or `"high"`), passed to the provider this builds: `reasoning: { effort }` for `openai:` models, `reasoning_effort` for `google:`, `gemini:`, `groq:`, `openrouter:`, `xai:`, `grok:`, `deepseek:` and `mistral:`. Every other prefix ignores it, as does a model the one-key gateway routes. An agent's `reasoningEffort` and a run's `modelSettings.reasoningEffort` win over it. On OpenAI's own API the reasoning summary (`reasoning.summary: "auto"`) follows it; `providerDefaults: { reasoningSummary: false }` leaves the summary out. A value that is not a non-empty string throws `TypeError`. |
| `reasoningModel` | `boolean` | No | — | `true` when the `openai:` model reasons with no effort set: the request then asks for the reasoning summary on OpenAI's own API, and, with `store: false`, for the encrypted reasoning. See `StructuredResponsesOptions.reasoningModel`. Other prefixes ignore it. A value that is not `true` or `false` throws `TypeError`. |
| `openRouter` | `ChatCompletionsCompatibleOptions["openRouter"]` | No | — | Native openrouter: controls require the direct route; gateway selection throws. Other vendors ignore them. |
| `apiKey` | `string` | No | — | API key (else read from the vendor's env var, e.g. OPENAI_API_KEY). |
| `env` | `Record<string, string \| undefined>` | No | — | Env source for the API key (defaults to process.env). |
| `fetch` | `typeof fetch` | No | — | `fetch` implementation the provider uses for every request, captured when the provider is built. When absent, `globalModelFetch()`: the global `fetch` as it is then, through the undici global dispatcher with no 300 s limit on a silent response; for `vertex:` model calls, `defaultModelFetch()` (Omega's transport, or a test-marked global `fetch`). Tests pass one to replay recorded responses. You can pass `trackModelFetch(myFetch)`; each request is tracked once. |
| `timeoutMs` | `number` | No | `300000` | The idle limit of each model call, in milliseconds, passed to the provider this builds: the call fails when the vendor has sent nothing (no response headers, no new part of the answer) for this long, and an answer that keeps arriving is never cut. A value of 0 or less turns it off. |
| `totalTimeoutMs` | `number` | No | — | The wall-clock limit of each model call, in milliseconds, its answer included, passed to the provider this builds. When absent, or 0 or less, there is none. |
| `firstByteTimeoutMs` | `number` | No | — | The first streamed answer byte limit, in milliseconds; local routes default to 300 seconds. |
| `streamIdleTimeoutMs` | `number` | No | — | The silence limit between streamed answer bytes, in milliseconds; local routes default to 300 seconds. |
| `nativeStructuredOutput` | `boolean` | No | — | Whether to send the agent's output schema as the vendor's own structured-output field, passed to the provider this builds (see `OmegaNativeStructuredOutputOptions`). When absent, it is on for every route built on the Responses, Chat Completions or Anthropic Messages protocol (`openai:`, `anthropic:`/`claude:` (API key), `google:`, `groq:`, `mistral:` and the other prefixes, the models.dev catalog and `vertex-anthropic:`), except a JSON-mode-only OpenAI model, a Claude model before 4.5 and a model the one-key gateway routes; when the vendor answers a 400 or 422 that names the format, the request is sent once more without it. `false` turns it off everywhere (the schema then reaches the model in its instructions only); `true` forces it. Set either way, a vendor's 400 or 422 is returned as it came: the provider keeps a format you set. `azure:` (`response_format`), `ollama:` (`format`) and `cohere:` (`response_format` with a `json_schema`) send nothing for the schema when this is absent or `false`, and `true` turns it on there; a schema whose root is not an object is not sent on them and keeps the prompt contract, and `cohere:` sends no `response_format` on a turn that carries tools. `vertex:` sends the agent's schema as `responseJsonSchema` whatever this option says, so there is nothing to switch and `true` throws `TypeError`; `bedrock:`, `sap-ai-core:` and `watsonx:` send no native format, and `true` there throws `TypeError` too. |
| `retry` | `boolean` \| [`ModelRetryOptions`](../../components/models-and-providers.md#createretryingmodelprovider) | No | — | Retry policy for requests the vendor refused: a 429 that is not a spent quota, 408, 409, 502, 503, 504 or 529. `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH` and `ENETDOWN` qualify only when Omega's private transport in `createModelHttpFetch()` proves that this attempt's single Chat Completions or native Vertex Gemini POST never left the client. An injected fetch, reset, timeout or cut stream cannot supply this proof; the exception is a socket closed or reset (`UND_ERR_SOCKET` "other side closed", `ECONNRESET`, `EPIPE`) before any response to the call's only request, as on a kept-alive connection the server closed while idle, which is sent again within the same budget (the vendor may have received it). Default: on, with `DEFAULT_MODEL_TRANSPORT_RETRY_POLICY` (3 retries; 0.5 s doubling to 8 s; a vendor's `Retry-After` is honoured up to a minute). `false` turns it off, `true` keeps it on whatever `OMEGA_MODEL_RETRY` says, and options change it. A stream is retried only before its first chunk. |
| `mcpServers` | `StructuredResponsesOptions["mcpServers"]` | No | — | Remote MCP servers the OpenAI Responses API calls on its own, passed to the `StructuredResponsesProvider` this builds (see `StructuredResponsesOptions.mcpServers`). Needs the OpenAI Responses route (an `openai:` model with its own key); every other route throws `TypeError`. Server tokens and headers travel only in the request body, and the API lists and calls the servers' tools without Omega, so a hard spend budget refuses the provider. |
| `mcpApproval` | `StructuredResponsesOptions["mcpApproval"]` | No | — | Decides each approval request of a remote MCP server; see `StructuredResponsesOptions.mcpApproval`. Needs the OpenAI Responses route. |
| `mcpApprovalBridge` | `StructuredResponsesOptions["mcpApprovalBridge"]` | No | `true` | Whether the run's `approveTool` decides remote MCP approvals without `mcpApproval`. The default is `true`; `false` keeps `mcpApproval` as the only decider. See `StructuredResponsesOptions.mcpApprovalBridge`. Needs the OpenAI Responses route. |
| `background` | `StructuredResponsesOptions["background"]` | No | — | Run each call in the Responses API's background mode and poll for the result; see `StructuredResponsesOptions.background`. Needs the OpenAI Responses route. OpenAI stores the response, and a paid background call is not sent again after it was accepted. |
| `backgroundPoll` | `StructuredResponsesOptions["backgroundPoll"]` | No | — | The polling interval and timeout of `background`; see `StructuredResponsesOptions.backgroundPoll`. Needs the OpenAI Responses route. |
| `oneKey` | `boolean` | No | — | The one-key gateway route: a Future AGI Gateway API key (`sk-agentcc-...`) in `AGENTCC_API_KEY`, read from `env`. When absent: a call with no `apiKey`, whose vendor has no key of its own set, goes through the gateway's OpenAI-compatible endpoint when that key is set, and only when the gateway catalogue (`GET /v1/models`) lists the model as `<vendor>/<model>` exactly (`claude:` -> `anthropic/`, `gemini:` -> `google/`, `grok:` -> `xai/`); a vendor's own key always wins, `azure:` never goes through the gateway, `bedrock:` only with `true` (its AWS keys can sit in shared profile files no variable names), and with no key nothing changes. `false` never goes through the gateway. `true` always does for a vendor the gateway serves (`bedrock:` included, its own key set or not; never `azure:`), and throws when the key is not set, when `apiKey` is passed, or for a vendor the gateway does not serve (a local endpoint such as `ollama:`). A `futureagi:<catalogue-id>` spec always goes through the gateway with that id as written. |

<!-- /fields -->

`firstByteTimeoutMs` limits the wait for the first streamed answer byte and `streamIdleTimeoutMs` the silence between streamed answer bytes, both in milliseconds. A hosted endpoint gets 60 seconds to the first byte and 180 seconds of silence, and a local endpoint defaults each to 300 seconds; `0` turns a limit off. A run sends a stalled call once more before it fails. Set the limits higher for a slow model, or lower to give up sooner.

`CreateProviderFromModelOptions.reasoningEffort` is unset by default. Set it (for example to `"low"`) to send `reasoning_effort` on every request of this provider, for a model that reasons; an agent's `reasoningEffort` and a run's `modelSettings.reasoningEffort` win over it. `CreateProviderFromModelOptions.reasoningModel` applies to `openai:` only, and this prefix ignores it. A `reasoningEffort` that is not a non-empty string, or a `reasoningModel` that is not `true` or `false`, throws a `TypeError`.

`providerDefaults` is unset by default, so a provider built from a model string keeps the defaults its route turns on. Set `serverTools`, `serviceTier`, `promptCacheTtl`, `contextManagement` or `reasoningSummary` to `false` to turn one off; a field this provider does not use is ignored, and any other value throws a `TypeError`.

`CreateProviderFromModelOptions.openRouter` is unset by default and configures provider selection and native model fallbacks only for direct `openrouter:` calls; leave it unset here, because this vendor ignores it rather than validating or applying it.

<details><summary>Source</summary>

`packages/core/src/models.ts:7253-7276`, `packages/core/src/models.ts:7007-7008`, `packages/core/src/models.ts:7278-7292`.

</details>

- **`apiKey`** is the key to send, whatever `MISTRAL_API_KEY` holds. Omitted, the provider reads `MISTRAL_API_KEY`. Use it for a key from a secret store. An empty string sends no key.
- **`env`** replaces `process.env` as the place `MISTRAL_API_KEY` is read from. A map without it sends no key at all, and Mistral refuses the request. `apiKey` wins over `env`. Use it when each tenant has its own Mistral key.
- **`fetch`** sends every request of this provider, for a proxy, custom TLS or a test. The provider keeps the `fetch` it was built with, so replacing `globalThis.fetch` later does not change it.
- **`oneKey`** selects the Future AGI Gateway instead of Mistral's endpoint. Unset by default, it uses `AGENTCC_API_KEY` from `env` (otherwise `process.env`) only when neither `apiKey` nor `MISTRAL_API_KEY` is set. Set `false` to keep calls direct; set `true` to choose the gateway even with a Mistral key. `true` without a gateway key, or combined with `apiKey`, throws. A malformed gateway key also fails. Gateway calls require an exact `mistral/<model>` catalogue match; an unlisted model fails before chat is sent, without falling back to Mistral.
- **`mcpServers`**, **`mcpApproval`**, **`mcpApprovalBridge`**, **`background`** and **`backgroundPoll`** need the OpenAI Responses route, so on `mistral:` they throw a `TypeError` that names the option when the provider is built, and send no request. Leave them out.

`createOmega` does not build providers from model strings, so an app registers the provider itself:

<!-- include: examples/docs/integrations/models/im2/options/CreateProviderFromModelOptions/mistral.ts#L3-L23 -->
```ts
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const mistral = createProviderFromModel("mistral:mistral-large-latest", {
    apiKey: keyFromYourVault, // (1)
    fetch: fetchThroughProxy // (2)
  });
  const app = createOmega({
    providers: [mistral], // (3)
    agents: [
      agent({ name: "Helper", instructions: "Answer in one sentence.", model: mistral.id })
    ]
  });
  return app.run("What is the capital of Portugal?");
}

export function mistralForTenant(settings: Record<string, string | undefined>) {
  return createProviderFromModel("mistral:mistral-large-latest", { env: settings }); // (4)
}

if (process.argv[1] === import.meta.filename) await main(process.env.MISTRAL_API_KEY ?? "", fetch);
```

<!-- annotations -->
1. This key, whatever `MISTRAL_API_KEY` holds.
2. Every request of this provider goes through this function.
3. Without it, `app.run` fails before any call: `No provider is registered for model 'mistral:mistral-large-latest'`. The agent names the provider by its id, the whole string.
4. Reads `MISTRAL_API_KEY` from `settings` instead of `process.env`.

The test checks the `Authorization` header of each request: the vault key over the environment's, the tenant's key from its map, and no header from an empty map or an empty `apiKey`. It also checks that the app's request reaches only the `fetch` it was given.

<details><summary>Source</summary>

The options and where the key is read: `packages/core/src/models.ts:6982-7078`, `packages/core/src/models.ts:6947-6962`, `packages/core/src/models.ts:7206-7207`. Only `runAgent` builds a provider from the model string: `packages/core/src/framework.ts:2991-2995`. The provider keeps the `fetch` it was built with: `packages/core/src/models.ts:1141-1158`. `oneKey` and the gateway provider: `packages/core/src/models.ts:10189-10235`. Gateway selection and validation: `packages/core/src/one-key-gateway.ts:518-560`. Catalogue ids and the missing-model error: `packages/core/src/one-key-gateway.ts:390-398`, `packages/core/src/one-key-gateway.ts:1006-1022`.

</details>

### Model parameters

The `mistral:` prefix builds its provider with the endpoint and the key only. The other request fields come from the agent's spec, from a spend budget, or from a provider you build with `chatCompletionsModel` and Mistral's base URL:

| Parameter | Where you set it | What Mistral receives |
| --- | --- | --- |
| Temperature | A run's `modelSettings.temperature`, else `temperature` on the agent's spec | `temperature` |
| Output length | A spend budget (each call's cap is its `reserveOutputTokens`, 1,024 by default), a run's `modelSettings.maxOutputTokens` or `pidBudgetController`, the lowest when several are set; else `defaultMaxOutputTokens` on `chatCompletionsModel` | `max_tokens`, lowered when the budget has less left |
| Reasoning effort | `reasoningEffort` on `chatCompletionsModel` | `reasoning_effort` |
| Request deadline | `timeoutMs` (nothing received for that long; 300,000 ms by default) and `totalTimeoutMs` (the whole call; none by default), on the prefix or on `chatCompletionsModel` | The request is aborted |
| Extra headers | `defaultHeaders` on `chatCompletionsModel` | Those headers |
| Fields Omega has no option for | `extraBody` on `chatCompletionsModel` | One `extra_body` field |

<!-- include: examples/docs/integrations/models/im2/options/OmegaChatCompletionsModelOptions/mistral.ts#L3-L32 -->
```ts
import { agent, chatCompletionsModel, runAgent } from "@omega/core";

export async function main(timeoutMs = 60_000) {
  const mistral = chatCompletionsModel({
    id: "mistral", // (1)
    baseUrl: "https://api.mistral.ai/v1", // (2)
    model: "mistral-large-latest",
    apiKey: process.env.MISTRAL_API_KEY ?? "", // (3)
    timeoutMs // (4)
  });
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: mistral.id
  });
  return runAgent(
    { ...helper, spec: { ...helper.spec, temperature: 0.2 } }, // (5)
    "What is the capital of Portugal?",
    {
      providers: [mistral],
      spendBudget: {
        maxRunUsd: 0.05,
        reserveOutputTokens: 512, // (6)
        priceTable: { [mistral.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } // (7)
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. The id agents name. It is also the key of the budget's price table.
2. Mistral's OpenAI-compatible root; requests go to `<baseUrl>/chat/completions`.
3. `chatCompletionsModel` reads no variable itself, so pass the key.
4. Each request is aborted after this many milliseconds, and the run rejects with a `TimeoutError`.
5. The spec's `temperature` (here set on the spec; `agent({ temperature })` does the same) is sent on every call of this agent.
6. Each call is sent with `max_tokens: 512`, or less when the budget cannot pay for 512.
7. Your price for this model, per million tokens. These numbers are placeholders, not Mistral's rates. Omega has no built-in price for Mistral models, and a budget without an entry refuses the first call.

The test checks that `temperature: 0.2` and `max_tokens: 512` are in the request body and that no `reasoning_effort` is sent, and that a server that does not answer fails the run after `timeoutMs`. Every field of `chatCompletionsModel`, with an example each, is on [Model provider options](../../components/models-and-providers-options.md#chatcompletionsmodel). How a budget caps a run is on [Run your first agent on a real model](../../get-started/first-real-model.md#3-see-what-the-cap-does).

<details><summary>Source</summary>

`chatCompletionsModel` passes its options to the same provider and reads no variable: `packages/core/src/framework.ts:4358-4364`. The request body: `packages/core/src/models.ts:1629-1691`. Temperature comes from the run's `modelSettings`, then the spec; the output cap comes from a spend budget, `modelSettings.maxOutputTokens` or `pidBudgetController`, the lowest when several are set: `packages/core/src/runtime.ts:5433-5481`, else from `defaultMaxOutputTokens`: `packages/core/src/models.ts:1685-1688`. The idle limit and the wall clock: `packages/core/src/models.ts:303`, `packages/core/src/model-call-deadline.ts:78-325`. A provider with no price refuses the call: `packages/core/src/spend-budget.ts:1017-1025`.

</details>

## When a call fails

| What happened | What you get |
| --- | --- |
| Mistral refuses the request: a `429` that is not a spent quota, `408`, `409`, `502`, `503`, `504` or `529` | With the default retry policy and before streamed model output, it is sent again up to 3 times, after a backoff or the wait Mistral's `Retry-After` asks for. Once the retries are used up, or `Retry-After` asks for more than 60 s, the run rejects with `Model provider mistral:mistral-large-latest failed: <status> <body>` |
| Mistral answers with another HTTP error, such as `401`, `400` or `500` | The run rejects with `Model provider mistral:mistral-large-latest failed: <status> <body>`, where the body is Mistral's |
| Mistral does not answer in time | The call is aborted once nothing has arrived for 300,000 ms, or `timeoutMs`, and the run rejects with a `TimeoutError` |
| Mistral's filter withheld the answer | `result.decline` is `{ kind: "content_blocked", providerReason: "content_filter" }`, and `result.content` is empty |
| A spend budget has no price for the model | `OmegaSpendBudgetExceededError` before the request is sent |
| The input holds a file, audio or video | `Model provider mistral:mistral-large-latest does not support required modalities: file.` before the request is sent |

HTTP errors are `ModelProviderHttpError`s carrying `status`, `retryAfterMs` and `refused`; `isTransientModelError(error)` classifies transient failures. The retry wrapper also checks whether the request can be repeated, the retry budget and the requested wait.

<details><summary>Source</summary>

The HTTP error: `packages/core/src/models.ts:1286-1288`, `packages/core/src/models.ts:1409-1411`. The retry: `packages/core/src/models.ts:7126`, `packages/core/src/model-provider-http-error.ts:18-20`, `packages/core/src/model-provider-http-error.ts:68`. The idle limit and the wall clock: `packages/core/src/models.ts:303`, `packages/core/src/model-call-deadline.ts:78-325`. The decline: `packages/core/src/models.ts:1309-1315`, `packages/core/src/models.ts:9085-9094`. The budget: `packages/core/src/spend-budget.ts:1017-1025`. The modality check: `packages/core/src/runtime.ts:10533-10536`. What `isTransientModelError` counts as worth another attempt: `packages/core/src/model-retry.ts:109-110`, `packages/core/src/model-retry.ts:334-356`. Every row but the first is asserted by `examples/docs/integrations/models/im2/capabilities.test.ts:1-130` or `examples/docs/integrations/models/im2/options/OmegaChatCompletionsModelOptions/model-parameters.test.ts:1-86`; no test asserts the retry in the first row.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - CI replays fixture Mistral responses and does not call Mistral, so a change in Mistral's API is not caught by these tests.
> - The `mistral:` prefix sets no request fields. Reasoning effort and headers need `chatCompletionsModel`.
> - Without a spend budget, a run's `modelSettings.maxOutputTokens` or `pidBudgetController`, or `defaultMaxOutputTokens` on `chatCompletionsModel`, no `max_tokens` is sent, so the length of an answer is Mistral's default for the model.
> - Omega has no price for Mistral models: a spend budget needs your price for each model id.
> - Reasoning text is not returned. `usage` carries input, output and total tokens, and `cacheReadInputTokens` for `prompt_tokens_details.cached_tokens`.
> - The runtime sends `top_p` only from a run's `modelSettings.topP`, and sets no stop sequences, seeds or log probabilities; server-side tools are not sent. [Structured output](../../components/structured-output.md) checks a reply after the call.
> - No option adds a top-level body field of your choice: `extraBody` is sent as one field named `extra_body`.
> - Omega has no client-side rate limiter. With the default retry policy, a request the vendor refused (a `429` that is not a spent quota, `408`, `409`, `502`, `503`, `504` or `529`) is sent again up to three times; `retry: false` turns that off ([Retry failed calls](../../components/models-and-providers.md#retry-failed-calls)).

<details><summary>Source</summary>

The body fields the provider can send: `packages/core/src/models.ts:1629-1691`. The run's output cap and `top_p`: `packages/core/src/runtime.ts:5436-5443`, `packages/core/src/runtime.ts:5463`, else `defaultMaxOutputTokens`: `packages/core/src/models.ts:1685-1688`. What it reads from a reply: `packages/core/src/models.ts:1298-1356`, `packages/core/src/models.ts:8745-8813`. The error: `packages/core/src/models.ts:1286-1288`, `packages/core/src/models.ts:1409-1411`.

</details>

## Related

<!-- cards cols=2 -->
- [Models and providers](../../components/models-and-providers.md): how a model string picks a provider, retries and routing.
- [Model provider options](../../components/models-and-providers-options.md#chatcompletionsmodel): every field of the Chat Completions provider.
- [Run your first agent on a real model](../../get-started/first-real-model.md): keys, billing and a spend cap on every vendor.
- [OpenAI-compatible endpoints](openai-compatible.md): the same provider for any other Chat Completions server.
- [Streaming](../../components/streaming.md#publication-after-checks): live text or publication after checks.
- [Structured output](../../components/structured-output.md): a JSON Schema contract, checked after the call.
<!-- /cards -->
