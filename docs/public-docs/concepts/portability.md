# Provider portability
<!-- page: type=concept status=ready -->

Provider portability means one agent definition runs on any vendor Omega can reach: the model string picks the provider, and the agent's instructions, tools, memory and records stay the same.

```mermaid title="One agent, many providers"
flowchart LR
  A["Agent: instructions, tools, model string"] --> F["`createProviderFromModel`"]
  F -->|"openai:"| R["OpenAI Responses API"]
  F -->|"anthropic: or claude:"| M["Anthropic Messages API"]
  F -->|"google:, groq:, openrouter:, xai:, deepseek:, mistral:"| C["OpenAI-compatible Chat Completions"]
  F -->|"ollama:"| O["Native Ollama API"]
  F -->|"vertex:"| V["Native Gemini on Vertex AI"]
  A -.->|"a provider object you pass"| X["Custom endpoints and adapters"]
  A -.->|unchanged| T["Tools, memory and ledgers"]
  class T muted
```

## When to use

- **A model is deprecated, repriced or rate-limited:** change the model string, then evaluate again. See [How it works](#how-it-works) and [Switch providers](../how-to/models/switch-providers.md).
- **The same agent must run on a remote model and a local one:** see [Use a local model](../how-to/models/use-a-local-model.md).
- **Your provider is not built in:** see [Bring your own provider](../integrations/models/bring-your-own-provider.md).

## When not to use

- **You expect the same answers from a new vendor:** a switch changes behaviour, and nothing compares two providers for you. Run your own [evals](../production/evals.md).
- **You want to move the memory, not the model:** see [Move memory between backends](../how-to/memory/move-memory-between-backends.md).

## Why it exists

Models are deprecated, repriced and rate-limited on someone else's schedule. The work a team builds around a model should not have to be rewritten when the model changes: the agent definitions, the tools, the memory and the evidence of what the agent did.

So the model is one string on the agent, and nothing else in the agent names a vendor. Tools run in your process, memory lives in your store, and receipts and ledgers are files you own. A change of model is a change of that string, then a new round of evaluation.

## How it works

An agent's `model` is a `vendor:model` string. When you call `runAgent` without `providers`, it builds the provider from that string with `createProviderFromModel`. The provider reads its key from the vendor's environment variable and sends the part after the colon to the vendor as the model name. A prefix the table does not know throws an error; it does not fall back to another vendor.

Routes include OpenAI Responses, Anthropic Messages, Chat Completions, native Ollama (`ollama:`) and native Gemini on Vertex AI (`vertex:`). [Native route configuration](../get-started/first-real-model.md#1-choose-a-vendor-and-set-its-key) covers Ollama's host and optional authentication, plus Vertex's service-account file, project and required regional suffix. Pass a provider object in `providers` when you need custom configuration or an endpoint without a suitable route. [Models and providers](../components/models-and-providers.md) lists the prefixes and options.

What a change of provider changes, and what it leaves alone:

| Stays the same | Changes with the provider |
| --- | --- |
| The agent code: instructions, tools, the run call | The endpoint, the wire format and the key variable |
| Tool execution, in your process, with the same validation | What the model does with the same prompt, and how often it succeeds |
| Memory records, the memory event log, receipts and ledgers | The price: a USD spend budget prices calls by provider id |
| The shape of `RunOutput` and the trace events | Vendor-only features, such as Gemini thought signatures on replayed tool calls |

### Run it

The same agent on three vendors, one string apiece:

<!-- include: examples/docs/concepts/b/portability.ts#L3-L30 -->
```ts
import { runAgent, tool } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's shipping status by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", carrier: "DHL" })
});

export async function main(
  models = ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6", "groq:openai/gpt-oss-120b"]
) {
  const results = [];
  for (const model of models) {
    const result = await runAgent(
      {
        name: "Order desk",
        instructions: "Call lookup_order, then answer in one sentence.",
        model, // (1)
        tools: [lookupOrder]
      },
      "Where is order A-17?"
    );
    console.log(`${model}: ${result.content}`);
    results.push(result);
  }
  return results;
}
```

<!-- annotations -->
1. The only line that differs between the three runs. Each vendor's key comes from its own variable, such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`.

What each vendor received, from a run against recorded replies:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/b/portability-wire.ts -->
```text
api.openai.com  responses  model=gpt-4o-mini  tools=lookup_order
api.anthropic.com  anthropic-messages  model=claude-sonnet-4-6  tools=lookup_order,web_search,web_fetch
api.groq.com  chat-completions  model=openai/gpt-oss-120b  tools=lookup_order
```

<details><summary>Source</summary>

The routes, key variables and the error for an unknown prefix: `packages/core/src/models.ts:6945-6955`, `packages/core/src/models.ts:7155-7238`, `packages/core/src/models.ts:10075-10079`. `runAgent` builds the provider when no `providers` are passed: `packages/core/src/framework.ts:2989-2995`. The three transports: `packages/core/src/models.ts:1117`, `packages/core/src/models.ts:2339`, `packages/core/src/models.ts:4463`. Explicit providers: `packages/core/src/framework.ts:4358`, `packages/core/src/vertex-auth.ts:249`. Thought signatures on replayed calls: `packages/core/src/models.ts:874-883`. Prices keyed by provider id: `packages/core/src/spend-budget.ts:124-138`.

</details>

### Check a provider before you depend on it

`omega model conformance` runs the provider conformance kit against an endpoint and writes a report. Pass `--provider chat-completions-compatible` or `--provider responses-compatible`, with `--base-url`, `--model` and `--api-key-env`. The report is `ready` only when every gate passed:

| Gate | Passes when |
| --- | --- |
| `model_provider_required_modalities` | The provider declares every modality you required (`--required-modality`, text by default) |
| `model_provider_live_readiness` | The provider is marked live. With `--require-live`, a provider that is not fails instead of being skipped |
| `model_provider_smoke_receipt` | One small generate call answered |
| `model_provider_challenge_binding` | The reply repeated a one-time phrase made for this run, so a reply recorded earlier does not pass |
| `no_secret_values` | The configured-string check finds no matches in its serialized input |

<details><summary>Source</summary>

The kit and its gates: `packages/core/src/models.ts:6836-6938`, `packages/core/src/models.ts:7397-7500`. The CLI's provider kinds: `packages/cli/src/model-command.ts:254`, `packages/cli/src/model-command.ts:959`, `packages/cli/src/model-command.ts:990-1001`. `ready` only when every gate passed: `packages/core/src/models.ts:6879-6884`, `packages/core/src/models.ts:7546-7556`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A change of provider changes behaviour. Omega makes the switch mechanical. Nothing in it, the conformance kit included, compares two providers on your tasks; run your own evaluation.
> - `omega model conformance` marks every `chat-completions-compatible` and `responses-compatible` provider as live. A pass shows that an endpoint answered the challenge, not that a model is behind it.
> - Built-in prices cover only Gemini 3.5 Flash on Vertex AI and, on its global route, GLM-5 on Vertex AI model-as-a-service (`vertex-maas:zai-org/glm-5-maas`). A USD budget on any other provider needs a `priceTable` entry for its id; without one, `block` mode refuses the call.
> - `lmstudio:` reaches LM Studio only at its default address, `http://127.0.0.1:1234/v1`. A server anywhere else needs a provider object.

<details><summary>Source</summary>

`packages/cli/src/model-command.ts:1000`, `packages/cli/src/model-command.ts:1028`, `packages/core/src/spend-budget.ts:109-127`, `packages/core/src/spend-budget.ts:155-159`, `packages/core/src/models.ts:7183-7198`, `packages/core/src/models.ts:10080-10084`, `packages/core/src/model-registry/models-dev-providers.ts:121`.

</details>

## Where you meet it

- [Models and providers](../components/models-and-providers.md): every prefix, key variable and provider option.
- [Switch providers](../how-to/models/switch-providers.md): move an agent between vendors.
- [Use a local model](../how-to/models/use-a-local-model.md) and [Use Vertex AI](../how-to/models/use-vertex-ai.md): model strings and explicit provider configuration.
- [Bring your own provider](../integrations/models/bring-your-own-provider.md): write an adapter and certify it.
- [Move memory between backends](../how-to/memory/move-memory-between-backends.md): portability of the records, not the model.

## Terms

- [Provider](../reference/glossary.md#provider)
- [Model](../reference/glossary.md#model)
- [Wire replay](../reference/glossary.md#wire-replay)

## Next steps

<!-- cards -->
- [Run your first agent on a real model](../get-started/first-real-model.md): set a key and cap the spend.
- [Models and providers](../components/models-and-providers.md): the full provider reference.
- [Evals](../production/evals.md): measure a new model on your own tasks before you switch.
<!-- /cards -->
