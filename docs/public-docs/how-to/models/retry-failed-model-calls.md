# Retry failed model calls
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts evidence=ci-replay applies-to=sdk -->

Retry model calls after `429 Too Many Requests` so rate limits delay, rather than fail, a run.

## When to use

- **A vendor rate-limits you with `429`.** Busy hours or a low tier.
- **Batch jobs that must finish** despite a 429 ([Run background jobs](../workflows/run-background-jobs.md)).
- **Retry, then fall back.** Put the wrapped provider first in a `modelRouter`. When its retries run out, the router tries the next model ([Fall back between models](fall-back-between-models.md)).

## When not to use

- **A spent quota or a wrong key.** Waiting does not help ([failed: 401](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-401)).
- **The vendor is down.** Send the call to another vendor instead ([Fall back between models](fall-back-between-models.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- [Models and providers](../../components/models-and-providers.md): the [provider](../../reference/glossary.md#provider) this wraps.
- For a real run, a vendor key. The check below needs none.

## Steps

<!-- steps -->
### Name the failures that are safe to send again

A failed vendor call may have run and been billed. The wrapper requires a transient failure and replay permission. For direct vendors, retry only refusals before work began. A one-key gateway error is not retried when its transport records dispatch as true or unknown, or marks the attempt final, even if your classifier accepts it.

<!-- include: examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts#L4-L17 -->
```ts
import {
  agent,
  createOmega,
  createProviderFromModel,
  createRetryingModelProvider,
  modelErrorHttpStatus,
  runAgent
} from "@omega/core";

// Step 1: name the failures that are safe to send again.
export const isRateLimited = (error: unknown) => {
  const message = String((error as Error)?.message);
  return modelErrorHttpStatus(error) === 429 && !message.includes("insufficient_quota"); // (1)
};
```

<!-- annotations -->
1. `modelErrorHttpStatus` reads the `status` field of the provider's `ModelProviderHttpError`, not its message. A spent OpenAI quota also answers `429`, with `insufficient_quota`, and waiting does not fix it.

### Wrap the provider

`createRetryingModelProvider` returns a provider with the same id that sends a failed call again:

<!-- include: examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts#L19-L26 -->
```ts
// Step 2: wrap the provider for a model string.
export function withRetry(model: string) {
  return createRetryingModelProvider(createProviderFromModel(model), {
    maxRetries: 3, // (1)
    isAdditionalReplaySafe: isRateLimited, // (2)
    onRetry: ({ attempt, delayMs }) => console.log(`retry ${attempt} in ${delayMs} ms`) // (3)
  });
}
```

<!-- annotations -->
1. At most three more attempts after the first. The first wait is 500 ms and each one doubles: 500, 1,000, then 2,000 ms.
2. Replaces the default rule of a `vendor:model` provider, which already retries a `429`, `408`, `409`, `502`, `503` and `504`. Leave it out to keep that rule.
3. Runs before each wait. Log it, or show it in your UI.

### Run the agent with the wrapper

<!-- include: examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts#L28-L37 -->
```ts
// Step 3: run the agent as it is, with the wrapper.
export async function main() {
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    { providerFromModel: withRetry } // (1)
  );
  console.log(result.content);
  return result;
}
```

<!-- annotations -->
1. `runAgent` builds the agent's `model` provider with this function.
<!-- /steps -->

<details><summary>Source</summary>

The wrapper keeps the inner provider's id, and sends a call again only while attempts remain, the run is not aborted, and the failure is both transient and replay-safe (`packages/core/src/model-retry.ts:371-476`). A failure is replay-safe when its request is not recorded as dispatched (true or unknown), no error in its cause chain carries `replaySafe: false`, and one of four conditions holds: Omega’s direct transport proves that the single model POST did not leave the client (see below), the call's only request failed because its socket was closed or reset (`UND_ERR_SOCKET` "other side closed", `ECONNRESET`, `EPIPE`) before any response arrived, as on a kept-alive connection the server closed while idle (`packages/core/src/model-no-send.ts`, `packages/core/src/model-call-deadline.ts`), an error carries `replaySafe: true`, or `isAdditionalReplaySafe` accepts it (`packages/core/src/model-retry.ts:388-394`, `packages/core/src/model-retry.ts:551-557`). The built-in providers throw a `ModelProviderHttpError`, with the status in its `status` field and the status and body in its message (`packages/core/src/model-provider-http-error.ts:39-83`, `packages/core/src/model-provider-http-error.ts:133-153`), and `modelErrorHttpStatus` reads that field (`packages/core/src/model-retry.ts:349-356`). The defaults and the wait are at `packages/core/src/model-retry.ts:41-46`, `packages/core/src/model-retry.ts:358-364` and `packages/core/src/model-retry.ts:418-426`. `runAgent` calls `providerFromModel` only when no `providers` are given and the model is a `vendor:model` string (`packages/core/src/framework.ts:2991-2995`).

</details>

## Check that it works

This script runs the task on recorded OpenAI replies, with no key: two `429`s, then the answer.

<!-- verified-by: examples/docs/how-to/models/hm1/retry-failed-model-calls/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/retry-failed-model-calls/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/retry-failed-model-calls/check.ts -->
```text
retry 1 in 500 ms
retry 2 in 1000 ms
Lisbon is the capital of Portugal.
requests sent: 3
```

The third request answered after 1.5 seconds. Four consecutive `429`s fail with the last error; spent quota fails immediately.

On OpenAI itself it prints a `retry` line only if OpenAI answers `429`:

> [!CAUTION]
> This calls OpenAI with your key, and OpenAI bills your account for it.

<!-- verified-by: examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
export OPENAI_API_KEY="<your OpenAI API key>"
node --import tsx examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts
```

## Variations

**In an app.** Register the wrapped provider with `createOmega`. It keeps the id `openai:gpt-4o-mini`, so the agents that name that model use it:

<!-- include: examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts#L39-L47 -->
```ts
// Variation: an app registers the wrapped provider under the id its agents already name.
export function retryingApp() {
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini" // (1)
  });
  return createOmega({ providers: [withRetry("openai:gpt-4o-mini")], agents: [helper] });
}
```

<!-- annotations -->
1. The id of the wrapped provider.

**Change the schedule.** `baseDelayMs` and `maxDelayMs` set the waits, and `onRetryResume` pairs with `onRetry`:

<!-- include: examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts#L49-L58 -->
```ts
// Variation: a slower schedule, with waits of 1, 2, then 3 seconds.
export function withSlowerRetry(model: string) {
  return createRetryingModelProvider(createProviderFromModel(model), {
    isAdditionalReplaySafe: isRateLimited,
    baseDelayMs: 1_000, // (1)
    maxDelayMs: 3_000, // (2)
    onRetry: ({ attempt, delayMs }) => console.log(`retry ${attempt} in ${delayMs} ms`),
    onRetryResume: ({ attempt }) => console.log(`retry ${attempt} sent`) // (3)
  });
}
```

<!-- annotations -->
1. The first wait, 500 ms when unset. Each wait after it doubles.
2. The longest wait, 8,000 ms when unset. Here the third wait is 3 seconds, not 4.
3. Runs when a wait ends, right before the next attempt, unless the run was aborted during the wait.

The `sleep` option replaces the wait itself, for tests.

For a time budget, jitter, connection-failure rules and the live-test record, see [Retry options](retry-failed-model-calls-options.md).

**Retry other failures.** Add a status to `isRateLimited` only when the vendor did no work before failing. The `isTransient` option replaces `isTransientModelError`, the built-in test of which failures are worth another attempt. See [`createRetryingModelProvider`](../../components/models-and-providers.md#createretryingmodelprovider).

<details><summary>Source</summary>

The schedule options and their defaults, `jitter`, `random`, `sleep`, `onRetry` and `onRetryResume`: `packages/core/src/model-retry.ts:116-167`. Jitter validation and the default random source: `packages/core/src/model-retry.ts:371-374`. `onRetryResume` runs after the wait, which rejects when the request is aborted (`packages/core/src/model-retry.ts:418-426`, `packages/core/src/model-retry.ts:735-752`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The wrapper waits at least what the vendor's `Retry-After` header asks, up to `maxRetryAfterMs` (60 s by default); a longer ask is thrown at once.
> - The default `jitter: "full"` spreads the backoff and lengthens each vendor `Retry-After` wait by up to half; with `jitter: "none"`, runs rate-limited together retry together.
> - If only reasoning has arrived, the wrapper can replay an interrupted stream once. Any earlier text or tool call makes the error final. See [Retry options](retry-failed-model-calls-options.md#replay-a-stream-after-reasoning).
> - Each model call is retried on its own. A failed run is not restarted.

<details><summary>Source</summary>

Stream output barriers and the one-shot replacement decision: `packages/core/src/model-retry.ts:534-587`. `modelRetryDelayMs` supplies the exponential cap; the wrapper optionally applies full jitter, then takes the larger of that delay and the vendor's ask. An ask longer than `maxRetryAfterMs` is thrown without waiting (`packages/core/src/model-retry.ts:358-364`, `packages/core/src/model-retry.ts:400-426`, `packages/core/src/model-retry.ts:470`). What counts as transient: `packages/core/src/model-retry.ts:296-333`, `packages/core/src/model-retry.ts:526-528`.

</details>

## If something goes wrong

- **`Model provider openai:gpt-4o-mini failed: 429 …` with no `retry` line.** Either the wrapper is not in the run, or the body says `insufficient_quota`. `runAgent` ignores `providerFromModel` when you also pass `providers`: wrap the provider you pass instead, as in the app variation. A spent quota needs credit, not a retry ([the quota entry](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-429-insufficient_quota)).
- **The run fails after four `429`s.** The retries are used up. Raise `maxRetries`, or add a backup model with [Fall back between models](fall-back-between-models.md). See [the rate-limit entry](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-429-rate_limit_exceeded).
- **A `401`, `400` or `404` is not retried.** These are not transient: the key, the request or the model name is wrong. See [Which failures are worth another attempt](../../help/troubleshooting/model-provider-errors.md#which-failures-are-worth-another-attempt).

## Related

<!-- cards -->
- [Models and providers](../../components/models-and-providers.md#retry-failed-calls): every retry option, and what happens under each policy.
- [Fall back between models](fall-back-between-models.md): send the call to another model when this one keeps failing.
- [Cookbook 08](../../../../examples/cookbook/08-router-and-retry/README.md): retry and fallback against a local endpoint.
- [Agent options](../../components/agents-options.md#run-and-providerfrommodel): `providerFromModel` and the other `runAgent` options.
<!-- /cards -->
