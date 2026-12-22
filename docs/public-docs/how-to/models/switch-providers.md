# Switch providers
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm2/switch-providers.ts -->

Move an agent from one model vendor to another by changing its environment, not its code.

## When to use

- **A model is deprecated, repriced or rate-limited.** Move by changing the environment ([steps](#steps)).
- **Each deployment runs on another vendor.** Staging on one, production on another, same code ([Switch with the environment](#switch-with-the-environment)).
- **Comparing vendors on one task** ([Run the cookbook on your provider](run-the-cookbook-on-your-provider.md)).

<details><summary>Source</summary>

The live test runs the two commands under [Switch with the environment](#switch-with-the-environment), each with its vendor's key: `OMEGA_DOCS_LIVE=1 ANTHROPIC_API_KEY=... GEMINI_API_KEY=... node --import tsx --test examples/docs/how-to/models/hm2/switch-providers.live.test.ts`. CI does not run it, and it has not been run: no Anthropic or Gemini API key was available. The keyless check below runs the same file on each vendor's real provider code.

</details>

## When not to use

- **You want the switch to happen by itself when a vendor fails.** Use a router ([Fall back between models](fall-back-between-models.md)).
- **Your endpoint/options lack a model-string route.** Pass a provider object. Native Ollama and Vertex AI do have prefixes; see [Variations](#variations) and [Native route configuration](../../get-started/first-real-model.md#1-choose-a-vendor-and-set-its-key) for `OLLAMA_HOST`, credentials, project and explicit `@region` settings.

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A key for each vendor you will run on. The check below needs none.
- Read [Provider portability](../../concepts/portability.md) for what a switch changes and what it leaves alone.

## Steps

<!-- steps -->
### Price every model you may switch to

A spend budget refuses a model it has no price for, so list each candidate before you switch. The price table is keyed by the whole `vendor:model` string.

<!-- include: examples/docs/how-to/models/hm2/switch-providers.ts#L3-L10 -->
```ts
import { runAgent, tool } from "@omega/core";

const PLACEHOLDER = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // (1)
const PRICES = {
  "openai:gpt-4o-mini": PLACEHOLDER,
  "anthropic:claude-sonnet-4-6": PLACEHOLDER,
  "google:gemini-3.5-flash": PLACEHOLDER // (2)
};
```

<!-- annotations -->
1. Placeholders, not any vendor's rates. Put each vendor's current price per million input and output tokens here.
2. Built-in prices exist only for Vertex AI, so every other vendor needs an entry.

### Read the model from configuration

The agent's `model` is the only line that names a vendor. Take it from your own configuration, here the `AGENT_MODEL` environment variable, and nothing else changes when it does.

<!-- include: examples/docs/how-to/models/hm2/switch-providers.ts#L12-L35 -->
```ts
const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(model = process.env.AGENT_MODEL ?? "openai:gpt-4o-mini") { // (1)
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model,
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { spendBudget: { maxRunUsd: 0.05, priceTable: PRICES } } // (2)
  );
  console.log(`${model}: ${result.content}`);
  console.log(`  cost: $${result.usage?.costUsd?.toFixed(6)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. `AGENT_MODEL` is a name this example chose; Omega does not read it. `runAgent` builds the vendor's provider from the string when the run starts.
2. At most 5 US cents per run, priced from your table.

### Switch with the environment

Set the new vendor's key variable and the model string. Each prefix reads its own variable, so the old vendor's key is not sent to the new one.

> [!CAUTION]
> These commands call the vendors with your keys, and each vendor bills your account.

<!-- verified-by: examples/docs/how-to/models/hm2/switch-providers.live.test.ts -->
```text title="Needs ANTHROPIC_API_KEY and GEMINI_API_KEY: run by the key-gated live test, not by CI"
export ANTHROPIC_API_KEY="<your Anthropic API key>"
AGENT_MODEL=anthropic:claude-sonnet-4-6 node --import tsx examples/docs/how-to/models/hm2/switch-providers.ts
export GEMINI_API_KEY="<your Gemini API key>"
AGENT_MODEL=google:gemini-3.5-flash node --import tsx examples/docs/how-to/models/hm2/switch-providers.ts
```
<!-- /steps -->

<details><summary>Source</summary>

`runAgent` builds the provider from a model string with a colon when no `providers` are given: `packages/core/src/framework.ts:2989-2995`. The prefixes and their key variables: `packages/core/src/models.ts:6945-6955`, `packages/core/src/models.ts:7169-7170`. A missing price refuses the call: `packages/core/src/spend-budget.ts:1017-1025`. Built-in prices: `packages/core/src/spend-budget.ts:109-127`.

</details>

## Check that it works

The check runs the file three times, with `AGENT_MODEL` set to each vendor and a placeholder key in that vendor's variable only. Each run is served recorded replies in the vendor's own wire format. A fourth run names a model the table does not list:

<!-- verified-by: examples/docs/how-to/models/hm2/switch-providers.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/switch-providers-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/switch-providers-check.ts -->
```text
openai:gpt-4o-mini: In Lisbon today it is sunny and 24 degrees.
  cost: $0.000900
  2 requests to https://api.openai.com/v1/responses
  key from OPENAI_API_KEY, sent in the authorization header
anthropic:claude-sonnet-4-6: In Lisbon today it is sunny and 24 degrees.
  cost: $0.000900
  2 requests to https://api.anthropic.com/v1/messages
  key from ANTHROPIC_API_KEY, sent in the x-api-key header
google:gemini-3.5-flash: In Lisbon today it is sunny and 24 degrees.
  cost: $0.000900
  2 requests to https://generativelanguage.googleapis.com/v1beta/openai/chat/completions
  key from GEMINI_API_KEY, sent in the authorization header
mistral:mistral-large-latest: refused before any request (no price for mistral:mistral-large-latest)
```

- **The code did not change** between the runs. The endpoint, the wire format and the key header followed the prefix.
- **The test also checks** that each vendor was shown the same instructions and tool, and that, with all three keys set at once, each request carried only its own vendor's key.
- **A model with no price** is refused before any request is sent, with `OmegaSpendBudgetExceededError`.

## Variations

<!-- tabs -->
<!-- tab: A local server or Vertex AI -->
`ollama:<model>` reaches Ollama on `OLLAMA_HOST`, `lmstudio:` reaches LM Studio's default address, and `vertex:<model>` builds Gemini on Vertex AI from a service-account file. Any other local server needs a provider object in `providers`, and the agent's `model` is that provider's id. For a Chat Completions server, `gatewayModel()` builds the provider from `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL`, so the choice stays in configuration. Add the provider's id to your price table too: once you pass a `priceTable`, it is the only source of prices, Vertex AI included. See [Use a local model](use-a-local-model.md) and [Use Vertex AI](use-vertex-ai.md).
<!-- tab: Keys from a secret store -->
Pass `providerFromModel` to `runAgent` to build each provider with a key you read yourself, for example `createProviderFromModel(model, { apiKey })`. The model string still chooses the vendor. See [Choose a vendor with a model string](../../components/models-and-providers.md#choose-a-vendor-with-a-model-string).
<!-- tab: A fallback, not a switch -->
To run on a second vendor only when the first fails, route between them in one run instead. See [Fall back between models](fall-back-between-models.md).
<!-- /tabs -->

<details><summary>Source</summary>

`gatewayModel()` and its variables: `packages/core/src/framework.ts:4366-4383`. A supplied `priceTable` replaces the built-in prices: `packages/core/src/spend-budget.ts:667-673`.

</details>

> [!WARNING]
> **Limits.**
> - A switch changes the model, not only the endpoint. Instructions that suit one model can fail on another, so run your evaluations before you switch in production.
> - Some features belong to one vendor, such as Gemini's thought signatures or Anthropic's prompt caching. [Model provider options](../../components/models-and-providers-options.md) lists them per provider.

## If something goes wrong

- `Unknown model vendor '<prefix>' in '<model>'`: the prefix is not one `runAgent` knows. Check the spelling, or pass a provider object. See [Unknown model vendor](../../help/troubleshooting/models-and-keys.md#unknown-model-vendor-olama).
- `No API key for <vendor>. Set <ENV_VAR> and run again.` or `The model provider refused the key (401).`: the vendor's key variable is empty or wrong. The request goes out and the vendor refuses it. See [Models and keys](../../help/troubleshooting/models-and-keys.md).
- `Paid model provider <model> has no valid positive price-table entry`: add the model to your price table. See [No valid positive price-table entry](../../help/troubleshooting/running-agents.md#omegaspendbudgetexceedederror-paid-model-provider-openaigpt-4o-mini-has-no-valid-positive-price-table-entry).

<details><summary>Source</summary>

The unknown-prefix error: `packages/core/src/models.ts:7195-7197`, `packages/core/src/models.ts:10075-10079`. The key is read when the provider is built, with no check that it is set: `packages/core/src/models.ts:7169-7170`, `packages/core/src/models.ts:7199-7200`. With no key, the Responses and Chat Completions providers send no `authorization` header: `packages/core/src/models.ts:3040-3044`, `packages/core/src/models.ts:1244-1246`. The providers' HTTP error, on the Chat Completions, Responses and Anthropic streams: `packages/core/src/models.ts:1409-1410`, `packages/core/src/models.ts:2648-2670`, `packages/core/src/models.ts:4963`.

</details>

## Related

<!-- cards -->
- [Models and providers](../../components/models-and-providers.md#choose-a-vendor-with-a-model-string): every prefix, its endpoint and its key variable.
- [Run your first agent on a real model](../../get-started/first-real-model.md): the same agent with a spend cap, on each vendor.
- [Cost and budgets](../../production/cost-and-budgets.md): price tables and what a cap refuses.
- [Provider portability](../../concepts/portability.md): what moves with the model and what stays.
<!-- /cards -->
