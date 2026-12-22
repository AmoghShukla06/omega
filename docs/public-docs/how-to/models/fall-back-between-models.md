# Fall back between models
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts evidence=ci-replay applies-to=sdk -->

Send a model call to a backup model when the primary one fails.

## When to use

- **One vendor's outage must not stop your agent** ([steps](#steps)).
- **A cheap model first, a stronger one if it fails** ([Variations](#variations)).
- **Some requests need a capability one model lacks,** such as images: the router skips routes that cannot take them ([Send images and files](send-images-and-files.md)).

<details><summary>Source</summary>

The live test puts a route that fails for real (nothing listens at its address) in front of a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/hm1/fall-back-between-models/fallback.live.test.ts`. CI does not run it. Recorded `report()` output: `answered by: vertex:gemini-3.5-flash (route 2 of 2)` and `fell back from: primary-down: fetch failed`.

</details>

## When not to use

- **The failure is a rate limit that clears in seconds.** Retry the same model first ([Retry failed model calls](retry-failed-model-calls.md)).
- **You want to move for good.** Change the model string ([Switch providers](switch-providers.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Models and providers](../../components/models-and-providers.md) first. A [model router](../../reference/glossary.md#model-router) is a provider made of other providers.
- For a real run, a key for each vendor you route to, such as `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`. The steps and the check below run without them.

## Steps

<!-- steps -->
### Build the routes

List the providers in the order you prefer them. Here OpenAI goes first, and Anthropic is the backup:

<!-- include: examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts#L4-L26 -->
```ts
import {
  InMemoryTraceSink,
  chatCompletionsModel,
  createProviderFromModel,
  createRetryingModelProvider,
  modelErrorHttpStatus,
  modelRouter,
  runAgent
} from "@omega/core";

const isRateLimited = (error: unknown) => {
  const message = String((error as Error)?.message);
  return modelErrorHttpStatus(error) === 429 && !message.includes("insufficient_quota");
};

// Step 1: build the routes, the one you prefer first.
export function supportRoutes() {
  const primary = createRetryingModelProvider(createProviderFromModel("openai:gpt-4o-mini"), {
    isAdditionalReplaySafe: isRateLimited // (1)
  });
  const backup = createProviderFromModel("anthropic:claude-sonnet-4-6"); // (2)
  return [primary, backup];
}
```

<!-- annotations -->
1. A rate-limit `429` on the primary is sent again, up to three times, before the router gives up on it. A spent quota is not, so the router falls back at once. [Retry failed model calls](retry-failed-model-calls.md) explains why.
2. The backup reads `ANTHROPIC_API_KEY`, as the primary reads `OPENAI_API_KEY`.

### Put the routes behind one id

`modelRouter` returns one provider. Each model call goes to the first route; when that route throws, the same request goes to the next:

<!-- include: examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts#L28-L31 -->
```ts
// Step 2: put the routes behind one provider id.
export function supportModel() {
  return modelRouter({ id: "support-model", providers: supportRoutes() });
}
```

### Run the agent on the router

<!-- include: examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts#L33-L45 -->
```ts
// Step 3: run the agent on the router's id, with a trace.
export async function main() {
  const router = supportModel();
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    { name: "Support", instructions: "Answer in one sentence.", model: router.id }, // (1)
    "How do I reset my password?",
    { providers: [router], trace } // (2)
  );
  console.log(`answer: ${result.content}`);
  report(trace);
  return { result, trace };
}
```

<!-- annotations -->
1. The agent names the router, `support-model`, not a vendor.
2. The run records its events in the trace, including which route answered each call.

### Read which route answered

Each `model.responded` trace event carries the router's record for that call:

<!-- include: examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts#L47-L63 -->
```ts
// Step 4: read which route answered, and what failed before it.
interface RouteRecord {
  providerId: string;
  attempt: number;
  rankedProviderIds: string[];
  fallbackFailures?: string[];
}

export function report(trace: InMemoryTraceSink) {
  for (const event of trace.events) {
    if (event.kind !== "model.responded") continue; // (1)
    const route = event.data.modelRouter as unknown as RouteRecord;
    const of = route.rankedProviderIds.length;
    console.log(`answered by: ${route.providerId} (route ${route.attempt} of ${of})`);
    for (const failure of route.fallbackFailures ?? []) console.log(`fell back from: ${failure}`);
  }
}
```

<!-- annotations -->
1. One event per model call. A run with tool calls makes several, and each starts again at the first route.
<!-- /steps -->

<details><summary>Source</summary>

Each `vendor:model` provider reads its vendor's key variable (`packages/core/src/models.ts:7206-7207`), and the retry wrapper makes at most three retries by default (`packages/core/src/model-retry.ts:41-46`). The router tries the routes in the policy's order, `"ordered"` by default, and records each failure as `<provider id>: <message>` before trying the next (`packages/core/src/framework.ts:4513-4540`, `packages/core/src/framework.ts:4968-4970`). Each route gets the caller's request with `metadata.modelRouter` added (`packages/core/src/framework.ts:4864-4885`). The answer carries the routing record (`packages/core/src/framework.ts:4887-4910`), and the runtime copies it onto `model.responded` (`packages/core/src/runtime.ts:6201`, `packages/core/src/runtime.ts:11870-11914`).

</details>

## Check that it works

This script runs the task against recorded replies in each vendor's own wire format, with no key and no network. OpenAI answers `503 Service Unavailable`, and Anthropic answers the same question:

<!-- verified-by: examples/docs/how-to/models/hm1/fall-back-between-models/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/fall-back-between-models/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/fall-back-between-models/check.ts -->
```text
answer: Open Settings, choose Security, then Reset password.
answered by: anthropic:claude-sonnet-4-6 (route 2 of 2)
fell back from: openai:gpt-4o-mini: Model provider openai:gpt-4o-mini failed: 503 {"error":{"message":"Service unavailable."}}
requests: api.openai.com, api.anthropic.com
```

The `503` was not sent again, because the retry wrapper resends only a `429`, so the router moved on at once. The test beside the example also checks the other cases:

A `vendor:model` provider retries a `429`, `408`, `409`, `502`, `503`, `504` or `529` before it fails, so a real run falls back after those retries are used up. The examples on this page run with `OMEGA_MODEL_RETRY=off`, so each failure falls back at once; the table says what a default provider does.

| OpenAI answers | What happens |
| --- | --- |
| `200` | OpenAI answers as route 1 of 2; Anthropic is not called |
| `503` | Anthropic answers as route 2 of 2, with the same instructions and messages |
| `429` four times | Three retries on OpenAI, then Anthropic answers |
| `429` with `insufficient_quota` | No retry: Anthropic answers after one OpenAI request |
| `503`, and Anthropic `529` | The run throws `Model router support-model exhausted 2 route(s): …`, naming both failures |

## Variations

**A backup on your own server.** Any provider can be a route, such as an OpenAI-compatible server you run with vLLM:

<!-- include: examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts#L65-L76 -->
```ts
// Variation: a backup on your own OpenAI-compatible server, such as vLLM.
export function selfHostedBackup() {
  const backup = chatCompletionsModel({
    id: "self-hosted",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-7b-instruct"
  });
  return modelRouter({
    id: "support-model",
    providers: [createProviderFromModel("openai:gpt-4o-mini"), backup]
  });
}
```

**Stop at the first failure.** With `fallbackOnError: false`, the first route that throws ends the call with `Model router support-model failed through <failure>.`, and the backup is not called:

<!-- include: examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts#L78-L81 -->
```ts
// Variation: stop at the first failure instead of falling back.
export function primaryOnly() {
  return modelRouter({ id: "support-model", providers: supportRoutes(), fallbackOnError: false });
}
```

**Order routes by cost, latency or quality.** Pass each route as an object with weights, and a `policy` that ranks by them:

<!-- include: examples/docs/how-to/models/hm1/fall-back-between-models/fallback.ts#L83-L93 -->
```ts
// Variation: try the cheapest route first.
export function cheapestFirst() {
  return modelRouter({
    id: "support-model",
    providers: [
      { provider: createProviderFromModel("openai:gpt-4o-mini"), cost: 3 }, // (1)
      { provider: createProviderFromModel("anthropic:claude-sonnet-4-6"), cost: 1 }
    ],
    policy: "prefer-low-cost" // (2)
  });
}
```

<!-- annotations -->
1. A relative cost: only how the routes compare matters. A route also takes `latencyMs`, `quality` and `priority`.
2. Tries the lowest cost first, so Anthropic answers as route 1 of 2. [`modelRouter`](../../components/models-and-providers.md#modelrouter) shows the order each policy gives, and how routes that cannot take an image are skipped.

<details><summary>Source</summary>

The route fields: `packages/core/src/framework.ts:1535-1551`. A policy scores each route and tries the highest score first, with ties in list order (`packages/core/src/framework.ts:1563-1567`); `"prefer-low-cost"` weighs cost fully and priority by a quarter (`packages/core/src/framework.ts:4745-4747`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - By default a router collects each route's whole stream before passing any of it on, so no tokens arrive one by one through a router. With `streamLive: true` it passes each event on as it arrives, and sends `model.stream.retracted` when a route fails part-way.
> - Fallback is per model call. In a run with tool calls, one call can be answered by the primary and the next by the backup.
> - Under a hard `spendBudget`, each paid route needs its own price, and a route the budget refuses ends the call: the router does not fall back past a budget refusal.

<details><summary>Source</summary>

By default the stream is collected into a list before any event is yielded (`packages/core/src/framework.ts:4594-4615`); `streamLive: true` yields each event as it arrives (`packages/core/src/framework.ts:4553-4593`). The routing decision is made again for every call (`packages/core/src/framework.ts:4513-4516`, `packages/core/src/framework.ts:4541-4544`), and `fallbackOnError: false` throws at the first failure (`packages/core/src/framework.ts:4533-4535`). A budget refusal is rethrown instead of recorded as a route failure (`packages/core/src/framework.ts:4954-4966`), and the budget wraps each route (`packages/core/src/framework.ts:4500-4506`).

</details>

## If something goes wrong

- **`Model router support-model exhausted 2 route(s): …`** Every route failed. The message lists each failure as `<provider id>: <error>`; fix the first, or add a route.
- **`Model provider openai:gpt-4o-mini failed: 401 …` or `429 … insufficient_quota` in `fallbackFailures`, on every run.** The router hides a bad key or a spent quota by falling back each time. Read the failures in the trace, and see [the 401 entry](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-401) or [the quota entry](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-429-insufficient_quota).
- **`Paid model provider <id> has no valid positive price-table entry …`** Under a spend budget, add a `priceTable` entry for each route's id. See [Cap spend](cap-spend.md).

## Related

<!-- cards -->
- [Models and providers](../../components/models-and-providers.md#fall-back-between-providers): the router's options, policies and failure messages.
- [Retry failed model calls](retry-failed-model-calls.md): send a call again before falling back.
- [Cookbook 08](../../../../examples/cookbook/08-router-and-retry/README.md): retry and fallback against a local endpoint.
- [Cost and budgets](../../production/cost-and-budgets.md#routers-under-a-budget): how a budget prices each route.
<!-- /cards -->
