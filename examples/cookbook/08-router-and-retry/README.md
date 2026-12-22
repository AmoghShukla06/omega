# 08 · Router and retry: survive a failing model endpoint
<!-- page: type=recipe status=ready evidence=ci-replay backed-by=examples/cookbook/08-router-and-retry/index.test.mjs -->

Demonstrates: [Retry failed model calls](../../../docs/public-docs/how-to/models/retry-failed-model-calls.md) · [Fall back between models](../../../docs/public-docs/how-to/models/fall-back-between-models.md) · [Models and providers](../../../docs/public-docs/components/models-and-providers.md) · [OpenAI-compatible endpoints](../../../docs/public-docs/integrations/models/openai-compatible.md)

You build a support agent that keeps answering when its main model endpoint fails. The primary route is an OpenAI-compatible endpoint wrapped in `createRetryingModelProvider`, so a `429 Too Many Requests` is retried with backoff. `modelRouter` puts a backup model behind it, for failures that must not be sent again.

The recipe plays two outages against a local endpoint: rate limiting that clears after two retries, and a `503` that sends the request straight to the backup. The run's trace records which route answered and why the others failed.

## When to use

- **Your model endpoint rate-limits you.** Retry what is safe to send again. See [1. A primary that retries only what is safe to send again](#1-a-primary-that-retries-only-what-is-safe-to-send-again).
- **An outage must not stop the agent.** A backup route answers. See [2. A backup behind a router](#2-a-backup-behind-a-router).
- **You must know which route answered, and why the others failed.** See [3. Which route answered](#3-which-route-answered).

## When not to use

- **You call one model and a failed run is fine to retry by hand.** Skip the router: [01 · Your first agent](../01-first-agent/README.md).
- **The worry is cost, not outages.** Cap the spend: [09 · Budget-capped agent](../09-budget-capped-agent/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/08-router-and-retry/index.test.mjs -->
```bash
node examples/cookbook/08-router-and-retry/index.mjs
```

<!-- output-of: node examples/cookbook/08-router-and-retry/index.mjs -->
```text
[rate limited, then recovers] Primary here: reset it from Settings > Security > Reset password.
  primary HTTP requests: 3, retries: 2 (waited 200 ms, 400 ms)
  answered by: primary (route 1 of 2)
[primary is down] Backup here: reset it from Settings > Security > Reset password.
  primary HTTP requests: 1, retries: 0
  answered by: backup (route 2 of 2)
  failed over from: primary: Model provider primary failed: 503 {"error":{"message":"service unavailable"}}
```

The primary is Omega's real Chat Completions provider, sending real HTTP requests to a scripted endpoint on `127.0.0.1`. The backup is a scripted model.
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/08-router-and-retry/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/08-router-and-retry/index.mjs
```

Only the backup becomes the live model: the primary stays the local scripted endpoint. Only the second outage reaches the backup, so the live run makes one model call, and the recipe refuses a second. That scenario then prints the live model's own answer and an `answered by:` line with its id, route 2 of 2.
<!-- /tabs -->

## How it works

### 1. A primary that retries only what is safe to send again

<!-- include: examples/cookbook/08-router-and-retry/index.mjs#L15-L33 -->
```js
import { InMemoryTraceSink, chatCompletionsModel, createRetryingModelProvider, modelErrorHttpStatus, modelRouter, runAgent } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted, startFakeOpenAIServer } from "@omega/core/testing";

// 1. The primary route: any OpenAI-compatible endpoint, retried on 429 only. Built-in HTTP providers
//    never mark a failure as safe to resend, so the retry wrapper resends nothing until you name the
//    failures that are. A 429 is refused before the server does any work, so resending it is safe.
export const isRateLimited = (error) => modelErrorHttpStatus(error) === 429;

export function createPrimary(baseUrl, { baseDelayMs = 200, onRetry } = {}) {
  const endpoint = chatCompletionsModel({ id: "primary", model: "primary-model", baseUrl, apiKey: "local-key" });
  return createRetryingModelProvider(endpoint, {
    maxRetries: 2,
    baseDelayMs,
    maxDelayMs: 2_000,
    isAdditionalReplaySafe: isRateLimited,
    ...(onRetry !== undefined ? { onRetry } : {})
  });
}
```

`createRetryingModelProvider` sends a failed call again only when the error is both of these:

- **Transient.** `isTransientModelError` accepts HTTP 408, 409, 429 and 5xx, network error codes such as `ECONNRESET`, and messages such as "rate limit" or "service unavailable".
- **Replay permission.** The error, or one in its `cause` chain, carries `replaySafe: true`, or your `isAdditionalReplaySafe` returns `true` for it. An explicit `replaySafe: false` anywhere in the chain always wins. One-key gateway evidence also blocks retries when dispatch occurred, dispatch is unknown, or the error belongs to the gateway's internal resend.

A model call is not idempotent: if the server received the request before it failed, sending it again can bill you twice. The built-in HTTP providers throw a `ModelProviderHttpError`: its message is `Model provider <id> failed: <status> <body>`, its `status` field holds the HTTP status, and on a direct vendor route it carries no `replaySafe` marker, so a bare wrapper sends none of those failures again. The test checks this: without `isAdditionalReplaySafe`, a 429 surfaces after one HTTP request.

`isAdditionalReplaySafe: isRateLimited` opts in for 429 only. A `503` stays out here so the recipe can show fail-over to the backup; a `vendor:model` provider's default retry does resend a `503`.

`modelErrorHttpStatus` reads the status from the error's fields, never its message. A call's `TimeoutError` names its limit in its message ("received nothing for 429 ms") and has no status.

The other options set the schedule:

- `maxRetries: 2` allows three attempts in all. The default is 3.
- The wait before retry *n* is `baseDelayMs × 2^(n−1)`, capped at `maxDelayMs`: 200 ms, then 400 ms here. The defaults are 500 ms and 8,000 ms.
- `onRetry` runs before each wait with `{ attempt, delayMs, error, request }`; the recipe records each call to print it.

The wrapper keeps the inner provider's `id`, so the router and the agent still find it as `primary`. A streamed call is retried only when it fails before any model output has been passed on.

<details><summary>Source</summary>

The defaults: `packages/core/src/model-retry.ts:41-46`. The transient classifier and its message pattern: `packages/core/src/model-retry.ts:109`, `packages/core/src/model-retry.ts:334-356`, `packages/core/src/model-retry.ts:707-709`. The backoff: `packages/core/src/model-retry.ts:378-383`. A retry needs replay-safety and a transient error, and `replaySafe: false` wins: `packages/core/src/model-retry.ts:376-382`, `packages/core/src/model-retry.ts:445`, `packages/core/src/model-retry.ts:530-536`. The stream rule: `packages/core/src/model-retry.ts:586-596`, `packages/core/src/model-retry.ts:560-583`. The wrapper keeps `id`: `packages/core/src/model-retry.ts:471-472`. The built-in error, its message and its `status` field: `packages/core/src/model-provider-http-error.ts:30-70`, `packages/core/src/model-provider-http-error.ts:120-137`. The status reader: `packages/core/src/model-retry.ts:358-375`.

</details>

### 2. A backup behind a router

<!-- include: examples/cookbook/08-router-and-retry/index.mjs#L35-L46 -->
```js
// 2. The backup route and the router. The default policy ("ordered") tries routes in the order
//    given and, with fallbackOnError (default true), moves to the next route when one throws.
export function createBackup() {
  return liveOrScripted({
    scripted: { id: "backup", turns: ["Backup here: reset it from Settings > Security > Reset password."] },
    maxCalls: 1
  });
}

export function createRouter({ primary, backup }) {
  return modelRouter({ id: "support-router", providers: [primary, backup] });
}
```

`modelRouter` returns one model provider whose `id` is the router's id, and the agent names that id. On each model call, the router tries its routes in the policy's order:

- A route that throws is recorded as `<provider id>: <error message>`, and the next route gets the same request. The request's `metadata.modelRouter` tells that route its `attempt` number.
- With `fallbackOnError: false`, the first failure ends the call with `Model router <id> failed through <failure>.`
- When every route fails with an ordinary, fallback-eligible error and fallback is enabled, the call throws the router's `exhausted` error with the route count and every recorded failure.

`policy` sets the order. The default, `"ordered"`, keeps your list order. The presets `"balanced"`, `"prefer-low-cost"`, `"prefer-low-latency"`, `"prefer-high-quality"` and `"prefer-capable"` rank routes by a weighted score. The score is built from hints you attach when you pass a route as `{ provider, priority, cost, latencyMs, quality, modalities }`, and ties keep your order.

A bare provider, as here, carries no hints, so only the number of modalities it supports can move it under a preset. Before ranking, the router drops routes that lack a modality the request needs, such as images.

<details><summary>Source</summary>

The options and route hints: `packages/core/src/framework.ts:1534-1551`, `packages/core/src/framework.ts:1607-1658`. The call loop, the failure record and both error messages: `packages/core/src/framework.ts:4513-4540`, `packages/core/src/framework.ts:4968-4970`. The preset weights: `packages/core/src/framework.ts:4732-4765`. Modality filtering, ranking and the score: `packages/core/src/framework.ts:4812-4862`. The routed request's metadata: `packages/core/src/framework.ts:4864-4885`.

</details>

### 3. Which route answered

<!-- include: examples/cookbook/08-router-and-retry/index.mjs#L48-L59 -->
```js
// 3. Ask once. The agent's model is the router's id. The router stamps each answer with its route,
//    and the runtime copies that onto the run's `model.responded` trace event.
export async function askSupport(router, question = "How do I reset my password?") {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    { name: "Support", instructions: "Answer the customer's question in one sentence.", model: router.id },
    question,
    { providers: [router], trace }
  );
  const route = trace.events.find((event) => event.kind === "model.responded")?.data.modelRouter;
  return { answer: result.content, route };
}
```

The router stamps each response with its routing decision, and the runtime copies it onto the run's `model.responded` trace event as `data.modelRouter`:

| Field | What it holds |
| --- | --- |
| `routerId` | The router's id |
| `providerId` | The route that answered |
| `attempt` | That route's place in this call: `2` means the first route failed |
| `policyId` | The policy that ranked the routes |
| `candidateProviderIds` | The routes that could serve the request |
| `rankedProviderIds` | The same routes, in the order tried |
| `fallbackFailures` | One `<provider id>: <message>` per failed route; left out when none failed |

<details><summary>Source</summary>

The router's evidence on the response: `packages/core/src/framework.ts:4887-4910`. The runtime copies it onto `model.responded`, dropping empty lists: `packages/core/src/runtime.ts:6007-6017`, `packages/core/src/runtime.ts:11870-11914`.

</details>

### 4. Two outages on a local endpoint

<!-- include: examples/cookbook/08-router-and-retry/index.mjs#L61-L85 -->
```js
// 4. Two outages, played by a local fake endpoint: each entry answers one HTTP request, in order.
export const SCENARIOS = {
  "rate limited, then recovers": [
    { status: 429, error: "rate limit exceeded" },
    { status: 429, error: "rate limit exceeded" },
    { content: "Primary here: reset it from Settings > Security > Reset password." }
  ],
  "primary is down": [{ status: 503, error: "service unavailable" }]
};

export async function runScenario(name, { turns = SCENARIOS[name], baseDelayMs } = {}) {
  const endpoint = await startFakeOpenAIServer({ turns });
  const retries = [];
  try {
    const primary = createPrimary(endpoint.baseUrl, {
      ...(baseDelayMs !== undefined ? { baseDelayMs } : {}),
      onRetry: ({ attempt, delayMs }) => retries.push({ attempt, delayMs })
    });
    const backup = createBackup();
    const { answer, route } = await askSupport(createRouter({ primary, backup }));
    return { name, answer, route, retries, primaryRequests: endpoint.requests.length, backup };
  } finally {
    await endpoint.close();
  }
}
```

[`startFakeOpenAIServer`](../../../docs/public-docs/reference/core/testing.md#startfakeopenaiserver) from `@omega/core/testing` is a real HTTP server on `127.0.0.1` that speaks the Chat Completions protocol. It answers each request with the next entry of its script, and returns a `500` once the script runs out. The primary is therefore Omega's real provider, receiving real 429 and 503 responses. Point `createPrimary` at any OpenAI-compatible `baseUrl`, such as a hosted API, vLLM or Ollama's `/v1`, and the same code applies.

<details><summary>Source</summary>

The scripted server: `packages/core/src/testing/fake-openai-server.ts:69-166`.

</details>

## What the test checks

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- two 429s give exactly three HTTP requests, two retries at the expected waits and an answer from the primary (`attempt: 1`), and the backup is never called;
- a 503 gives one HTTP request and no retry, then the backup answers (`attempt: 2`), `fallbackFailures` names the 503, and the backup receives the same question with `metadata.modelRouter.attempt: 2`;
- when every attempt is a 429, the wrapper stops after three requests and the router fails over;
- a bare `createRetryingModelProvider` sends one request on a 429, although `isTransientModelError` calls that error transient;
- `fallbackOnError: false` stops at the first failing route, and a run whose every route fails rejects with each failure named;
- under a hard `spendBudget`, an unpriced primary is refused under its own id with no HTTP request, and the backup is never tried;
- with the primary priced, the 503 releases `primary`'s reservation (the vendor refused the request before doing any work, so nothing is charged), and the backup reserves and settles under its own id;
- `node examples/cookbook/08-router-and-retry/index.mjs` exits 0 and prints the output shown above.

## Limits

> [!WARNING]
> **Limits.**
> - No failure of a built-in HTTP provider is retried until you name it safe with `isAdditionalReplaySafe`. Name only failures you know the server did not act on.
> - `modelErrorHttpStatus` reads only an error's fields. A provider of your own whose errors hold the status only in their message gets `undefined`, so `isRateLimited` resends none of its failures.
> - A router collects each route's whole stream before it passes any of it on, so a failed route never leaks half an answer, and you get no token-by-token output through a router.
> - Fallback is per model call, not per run: each call of a multi-turn run starts again at the first route, so one run can mix answers from both routes.
> - Under a hard `spendBudget`, each route is priced and capped under its own id, so every paid route needs its own `priceTable` entry. A budget refusal is never fallen back past: an unpriced primary stops the run. A route that fails after it was sent, such as a `500`, is charged its whole reservation; one the vendor refused before doing any work, like the 503, is not charged.

<details><summary>Source</summary>

The status is read from typed fields first: `packages/core/src/model-retry.ts:866-876`. The buffered stream: `packages/core/src/framework.ts:4594-4615`. The budget moves inside the router and wraps each route: `packages/core/src/framework.ts:4500-4506`, `packages/core/src/spend-budget.ts:1074-1078`. A budget refusal propagates: `packages/core/src/framework.ts:4945-4966`. A call that fails after dispatch settles as `failed` and is charged its reservation, and a refused one as `not_dispatched`: `packages/core/src/spend-budget.ts:1271-1275`, `packages/core/src/spend-budget.ts:1337-1349`, `packages/core/src/spend-budget.ts:937-949`.

</details>

## Try this

- Add a third `{ status: 429 }` entry to the first scenario. The wrapper gives up after three requests, and the router fails over to the backup.
- Pass `fallbackOnError: false` to `modelRouter`. The second scenario now rejects with `Model router support-router failed through primary: …`, and the backup is never called.
- Pass `policy: "prefer-low-cost"` and give the routes as `{ provider: primary, cost: 5 }` and `{ provider: backup, cost: 1 }`. The backup now ranks first, as `rankedProviderIds` shows, and the primary is tried only when it fails.

## Next

<!-- cards -->
- [09 · Budget-capped agent](../09-budget-capped-agent/README.md): a hard dollar cap on a run, and how a router is budgeted.
- [Retry failed model calls](../../../docs/public-docs/how-to/models/retry-failed-model-calls.md): the retry wrapper step by step, with every option.
- [Fall back between models](../../../docs/public-docs/how-to/models/fall-back-between-models.md): routes on two vendors, and reading which one answered.
- [Models and providers: `modelRouter`](../../../docs/public-docs/components/models-and-providers.md#modelrouter): every router option and preset.
<!-- /cards -->
