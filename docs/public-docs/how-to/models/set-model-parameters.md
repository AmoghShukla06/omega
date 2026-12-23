# Set model parameters
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts evidence=ci-replay applies-to=sdk -->

Set the temperature, an output-token limit, the reasoning effort and a request deadline for an agent's model calls.

## When to use

- **Answers must be steadier or more varied.** Set the temperature ([steps](#steps)).
- **Long answers cost too much.** Cap the output tokens ([Set the output limit on the provider](#set-the-output-limit-on-the-provider)).
- **A thinking model is slow or costly.** Lower its reasoning effort ([Variations](#variations)).

<details><summary>Source</summary>

The live test runs the page's `main()` on a real provider, so a real vendor takes `temperature: 0.2`: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/hm1/set-model-parameters/parameters.live.test.ts`. CI does not run it. Gemini 3.5 Flash through Vertex AI answered "A Brasileira".

</details>

## When not to use

- **You need a dollar limit on the whole run.** Use a spend cap ([Cap spend](cap-spend.md)).
- **You need the answer in a fixed shape.** Use a contract, not a low temperature ([Get typed JSON](get-typed-json.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Models and providers](../../components/models-and-providers.md) first. The temperature belongs to the agent; the output limit, the reasoning effort and the deadline belong to the [provider](../../reference/glossary.md#provider).
- For a real run, the vendor's key, such as `OPENAI_API_KEY`. The steps and the check below run without one.

## Steps

<!-- steps -->
### Set the temperature on the agent's spec

`temperature` is a field of the agent's spec, sent on every model call of the agent. Pass it to `agent()` (or `runAgent`'s agent options), or, as here, copy an existing spec with one added:

<!-- include: examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts#L4-L17 -->
```ts
import {
  AnthropicMessagesProvider,
  agent,
  chatCompletionsModel,
  createVertexGeminiProvider,
  runAgent,
  structuredResponsesModel
} from "@omega/core";

// Step 1: set the temperature on the agent's spec.
export function namer(model: string) {
  const base = agent({ name: "Namer", instructions: "Suggest one name, and nothing else.", model });
  return { ...base, spec: { ...base.spec, temperature: 0.2 } }; // (1)
}
```

<!-- annotations -->
1. With no `temperature`, none is sent and the vendor's default applies.

### Set the output limit on the provider

A `vendor:model` string builds a provider with the vendor's defaults. To set an output limit or a reasoning effort, build the provider yourself, with the options of that vendor's provider:

<!-- include: examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts#L19-L28 -->
```ts
// Step 2: set the output limit on the provider.
export function openai() {
  return structuredResponsesModel({
    id: "openai:gpt-4o-mini", // (1)
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKey: process.env.OPENAI_API_KEY ?? "",
    maxOutputTokens: 300 // (2)
  });
}
```

<!-- annotations -->
1. The id the `openai:gpt-4o-mini` string would give it, so an agent that names that model still does.
2. Sent as `max_output_tokens`. For an OpenAI reasoning model, `reasoningEffort: "low"` is sent as `reasoning: { effort: "low" }`.

### Run the agent on that provider

<!-- include: examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts#L30-L37 -->
```ts
// Step 3: run the agent on that provider.
export async function main(provider = openai()) {
  const result = await runAgent(namer(provider.id), "Name a bakery in Lisbon.", {
    providers: [provider]
  });
  console.log(`answer: ${result.content}`);
  return result;
}
```
<!-- /steps -->

<details><summary>Source</summary>

`agent()` copies its `temperature` option into the spec (`packages/core/src/framework.ts`); the runtime sends a run's `modelSettings.temperature`, else the spec's `temperature`, on each request, and nothing when neither is set (`packages/core/src/runtime.ts:5428-5430`). `createProviderFromModel` takes a key, an environment, a `fetch`, the two deadlines, `nativeStructuredOutput` and `retry`, and no temperature, output limit or reasoning effort (`packages/core/src/models.ts:6975-7071`). The Responses provider sends `temperature`, `reasoning` and `max_output_tokens` (`packages/core/src/models.ts:3266-3273`).

</details>

## Check that it works

This script runs the task against a recorded OpenAI reply, with no key and no network, and prints the parameter fields of the request body:

<!-- verified-by: examples/docs/how-to/models/hm1/set-model-parameters/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/set-model-parameters/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/set-model-parameters/check.ts -->
```text
answer: Forno da Graça
sent to api.openai.com: temperature 0.2, max_output_tokens 300
```

## Variations

Each vendor's provider names these parameters its own way:

<!-- tabs -->
<!-- tab: Anthropic -->
<!-- include: examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts#L39-L49 -->
```ts
// Variation: Anthropic. `maxTokens` limits the output; `thinkingEffort` turns on thinking.
export function anthropic(thinkingEffort?: "low" | "medium" | "high") {
  return new AnthropicMessagesProvider({
    id: "anthropic:claude-sonnet-4-6",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? "",
    maxTokens: 300, // (1)
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}) // (2)
  });
}
```

<!-- annotations -->
1. Sent as `max_tokens`, which Anthropic requires on every request: 4,096 when you set none.
2. Turns on thinking. The temperature is then not sent, and `max_tokens` is raised to at least 32,000 so the answer has room.
<!-- tab: Gemini and other Chat Completions routes -->
<!-- include: examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts#L51-L60 -->
```ts
// Variation: Gemini, and the other Chat Completions routes, take a reasoning effort.
export function gemini() {
  return chatCompletionsModel({
    id: "google:gemini-3.5-flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.5-flash",
    apiKey: process.env.GEMINI_API_KEY ?? "",
    reasoningEffort: "low" // (1)
  });
}
```

<!-- annotations -->
1. Sent as `reasoning_effort`. `max_tokens` is the call's own limit (from a spend budget, a run's `modelSettings.maxOutputTokens` or `pidBudgetController`), else the provider's `defaultMaxOutputTokens`, else not sent.
<!-- tab: Gemini on Vertex AI -->
<!-- include: examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts#L62-L71 -->
```ts
// Variation: Gemini on Vertex AI thinks at "high" unless you set another level.
export function vertexGemini(tokenSource: () => Promise<string>, reasoningEffort?: string) {
  return createVertexGeminiProvider({
    project: "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource, // (1)
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) // (2)
  });
}
```

<!-- annotations -->
1. Returns an access token for each request. To mint tokens from a service-account key, pass `serviceAccount` instead, as in [Use Vertex AI](use-vertex-ai.md).
2. Sent as `reasoning_effort`, which is `"high"` when you set none. `""` turns thinking off: it sends a zero thinking budget in `extra_body`, and no `reasoning_effort`.
<!-- tab: A deadline -->
<!-- include: examples/docs/how-to/models/hm1/set-model-parameters/parameters.ts#L73-L82 -->
```ts
// Variation: an idle limit on each call to the vendor.
export function openaiWithDeadline(timeoutMs = 30_000) {
  return structuredResponsesModel({
    id: "openai:gpt-4o-mini",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKey: process.env.OPENAI_API_KEY ?? "",
    timeoutMs // (1)
  });
}
```

<!-- annotations -->
1. A call is aborted when the vendor has sent nothing for this many milliseconds, and the run fails with `TimeoutError: The operation was aborted due to timeout: …`. Unset, it is 300,000 (five minutes); 0 or less sets none. `totalTimeoutMs` bounds the whole call. The Anthropic and Chat Completions providers and `createProviderFromModel` take both.
<!-- /tabs -->

Retries are not a provider option: wrap the provider, as in [Retry failed model calls](retry-failed-model-calls.md).

The same agent on each provider, against recorded replies in each vendor's own wire format. The fifth row runs Gemini under a spend budget whose `reserveOutputTokens` is 300:

<!-- verified-by: examples/docs/how-to/models/hm1/set-model-parameters/vendors.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/set-model-parameters/vendors.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/set-model-parameters/vendors.ts -->
```text
openai()                                             temperature 0.2, max_output_tokens 300
anthropic()                                          temperature 0.2, max_tokens 300
anthropic("low")                                     max_tokens 32000, thinking {"type":"adaptive"}, output_config {"effort":"low"}
gemini()                                             temperature 0.2, reasoning_effort low
gemini(), spendBudget with reserveOutputTokens: 300  temperature 0.2, max_tokens 300, reasoning_effort low
vertexGemini(token)                                  temperature 0.2, reasoning_effort high
vertexGemini(token, "")                              temperature 0.2, extra_body {"google":{"thinking_config":{"thinking_budget":0}}}
```

A spend budget sets a limit on every call, on every route. When the provider has a limit of its own, the smaller of the two is sent. See [Cap spend](cap-spend.md).

<details><summary>Source</summary>

Anthropic's request: `max_tokens` defaults to 4,096, adaptive thinking raises it to 32,000 or `OMEGA_ANTHROPIC_ADAPTIVE_MAX_TOKENS`, and no temperature is sent while thinking is on (`packages/core/src/models.ts:5428-5442`, `packages/core/src/models.ts:5530-5531`). The Chat Completions request sends `reasoning_effort`, and `max_tokens` from the request's own limit, else the provider's `defaultMaxOutputTokens` (`packages/core/src/models.ts:949-954`, `packages/core/src/models.ts:1675-1682`). The runtime sets that limit under a spend budget or from a run's `modelSettings.maxOutputTokens` or `pidBudgetController` (`packages/core/src/runtime.ts:5402-5409`, `packages/core/src/runtime.ts:5441-5449`), and when more than one is set, the smallest limit is sent (`packages/core/src/runtime.ts:5405-5410`). Vertex AI's provider defaults `reasoningEffort` to `"high"`, and turns `""` into the zero thinking budget (`packages/core/src/vertex-auth.ts:182-194`, `packages/core/src/vertex-auth.ts:264-272`). The idle limit: its default (`packages/core/src/models.ts:295-303`), how each call applies it (`packages/core/src/model-call-deadline.ts:78-329`), and the `timeoutMs` option of the three providers (`packages/core/src/models.ts:794-801`, `packages/core/src/models.ts:1704-1711`, `packages/core/src/models.ts:3348-3355`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The OpenAI-compatible Chat Completions provider's only output-limit option is `defaultMaxOutputTokens`. Without it, only a spend budget or a run's `modelSettings.maxOutputTokens` or `pidBudgetController` sends `max_tokens` on those routes.
> - Anthropic sends no temperature while thinking is on.
> - No option of the built-in providers sends `top_p`, stop sequences or a seed. On a Chat Completions route, `extraBody` is sent nested under `extra_body`, not as top-level request fields.

<details><summary>Source</summary>

The spec schema allows no properties beyond its list, and `temperature` is not in it (`schemas/agent-spec.schema.json:7`); the runtime reads a run's `modelSettings.temperature`, else the spec's `temperature` (`packages/core/src/runtime.ts:5428-5430`). Chat Completions sends `max_tokens` from the request's limit or `defaultMaxOutputTokens` (`packages/core/src/models.ts:1679-1682`), and the runtime sets that limit from a spend budget, `modelSettings.maxOutputTokens` or `pidBudgetController` (`packages/core/src/runtime.ts:5402-5409`, `packages/core/src/runtime.ts:5447-5449`). The fields each request body can carry: Chat Completions (`packages/core/src/models.ts:1629-1685`), Responses (`packages/core/src/models.ts:3228-3283`), Anthropic (`packages/core/src/models.ts:5432-5458`). `extraBody` is documented at `packages/core/src/models.ts:853-861`.

</details>

## If something goes wrong

- **The vendor answers `400` about `temperature`.** Some Responses-compatible endpoints reject the field. Build the provider with `supportsTemperature: false`, and the temperature is left out.
- **`Model provider <id> cannot send max_tokens <n> with Anthropic thinking.budget_tokens <b>: …`** The output limit is at or below `thinkingBudget`. Raise the limit, or lower the budget.
- **`TimeoutError: The operation was aborted due to timeout: …`.** The vendor sent nothing for `timeoutMs`, or the call ran past `totalTimeoutMs`. Raise it for a model that thinks for minutes: see [the timeout entry](../../help/troubleshooting/model-provider-errors.md#timeouterror-the-operation-was-aborted-due-to-timeout).
- **Other `Model provider <id> failed: 400 …` errors.** The text after the status is the vendor's own reply, which names the field it refused. Remove that parameter from the provider for this model. See [Model provider errors](../../help/troubleshooting/model-provider-errors.md).

<details><summary>Source</summary>

`supportsTemperature` (`packages/core/src/models.ts:1763-1769`, `packages/core/src/models.ts:3264-3268`). The thinking-budget refusal (`packages/core/src/models.ts:5446-5455`). An HTTP failure's message ends with the vendor's response body (`packages/core/src/model-provider-http-error.ts:126-130`).

</details>

## Related

<!-- cards -->
- [Models and providers](../../components/models-and-providers.md#set-model-parameters): parameters among the other provider options.
- [Model provider options](../../components/models-and-providers-options.md): every option of each vendor's provider.
- [Cap spend](cap-spend.md): a limit on what a run spends, which also limits each call's output.
- [Retry failed model calls](retry-failed-model-calls.md): the retry count and the waits between attempts.
<!-- /cards -->
