# 05 · Run on Vertex AI: Gemini with a service account
<!-- page: type=recipe status=ready evidence=ci-replay backed-by=examples/cookbook/05-vertex-house-model/index.test.mjs -->

Demonstrates: [Vertex AI](../../../docs/public-docs/integrations/models/vertex-ai.md) · [Use Vertex AI](../../../docs/public-docs/how-to/models/use-vertex-ai.md) · [Models and providers](../../../docs/public-docs/components/models-and-providers.md#run-gemini-on-vertex-ai) · [Cap spend](../../../docs/public-docs/how-to/models/cap-spend.md)

You run an agent on Gemini (`gemini-3.5-flash`) through Google Vertex AI, authenticated with a service-account key. `createVertexGeminiProvider` from `@omega/core` turns the key into a model provider.

The provider mints and caches Google access tokens, calls Gemini through Vertex AI's OpenAI-compatible endpoint, and replays Gemini's thought signatures on tool turns.

By default a key generated on the spot stands in for yours, and a fake `fetch` plays Google's token and chat endpoints, so the recipe runs with no key and nothing leaves your machine.

## When to use

- **Your organisation buys models through Google Cloud, with a service-account key.** See [3. Loading your key](#3-loading-your-key).
- **An agent on Gemini calls tools over several turns.** See [4. Thought signatures on tool turns](#4-thought-signatures-on-tool-turns).
- **You need a dollar cap with no price table to write.** Vertex AI has built-in prices: [09 · Budget-capped agent](../09-budget-capped-agent/README.md).

## When not to use

- **You have a Gemini API key, not a Google Cloud project.** Use the `google:` model string: [Google Gemini](../../../docs/public-docs/integrations/models/google-gemini.md).
- **Your model is on a local or other OpenAI-compatible server.** Use [04 · Any OpenAI-compatible endpoint](../04-openai-compatible-endpoint/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/05-vertex-house-model/index.test.mjs -->
```bash
node examples/cookbook/05-vertex-house-model/index.mjs
```

<!-- output-of: node examples/cookbook/05-vertex-house-model/index.mjs -->
```text
provider: vertex:gemini-3.5-flash
answer: 250 USD is 230.00 EUR at 0.92 EUR per USD.
tool convert_to_eur ok=true -> {"amount":250,"currency":"USD","rate":0.92,"eur":230}
usage: {"inputTokens":291,"outputTokens":43,"totalTokens":334}
wire: POST https://oauth2.googleapis.com/token (token exchange)
wire: POST https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/endpoints/openapi/chat/completions model=google/gemini-3.5-flash reasoning_effort=high
wire: POST https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/endpoints/openapi/chat/completions model=google/gemini-3.5-flash reasoning_effort=high replayed_signature=sig-convert-1
```

The `wire:` lines are the requests the fake Google received: one token exchange, then two chat requests. The second chat request carries back the thought signature Gemini attached to its tool call.
<!-- tab: Vertex AI -->
> [!CAUTION]
> This calls Gemini through Vertex AI and bills the key's Google Cloud project, or `OMEGA_VERTEX_PROJECT` when you set it.

This recipe is about Vertex AI, so name a `vertex:` model; `OMEGA_LIVE_VERTEX=1` does the same. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) covers the other vendors.

Not run by CI:

```text
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/05-vertex-house-model/index.mjs
```

The live run turns thinking off and passes `maxTurns: 1`, so it usually makes two model calls, and it refuses a fourth. It prints no `wire:` lines, and Gemini words its own answer. The service account needs permission to call Vertex AI in that project.
<!-- /tabs -->

## How it works

### 1. A tool

<!-- include: examples/cookbook/05-vertex-house-model/index.mjs#L15-L34 -->
```js
import { readFileSync } from "node:fs";
import { createVertexGeminiProvider, requireVertexCredentialsPath, runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { createLiveModel, liveModelSpec, withCallBudget } from "@omega/core/testing";
import { demoServiceAccount, fakeVertexFetch } from "./fake-vertex.mjs";

// 1. A tool: currency conversion at fixed rates.
const EUR_PER_UNIT = { USD: 0.92, GBP: 1.17, JPY: 0.0062 };

export const convertToEur = tool({
  name: "convert_to_eur",
  description: "Convert an amount of money to euros at today's rate.",
  inputSchema: { amount: { type: "number", minimum: 0 }, currency: { type: "string", enum: Object.keys(EUR_PER_UNIT) } },
  execute: ({ amount, currency }) => ({
    amount,
    currency,
    rate: EUR_PER_UNIT[currency],
    eur: Math.round(amount * EUR_PER_UNIT[currency] * 100) / 100
  })
});
```

Nothing in the tool depends on the model. The rest of the recipe is about the provider.

### 2. The provider

<!-- include: examples/cookbook/05-vertex-house-model/index.mjs#L39-L48 -->
```js
export function houseModel({ serviceAccount, project, location = "global", model = "gemini-3.5-flash", reasoningEffort, fetch }) {
  return createVertexGeminiProvider({
    serviceAccount,
    project,
    location,
    model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(fetch ? { fetch } : {})
  });
}
```

`createVertexGeminiProvider` returns the Chat Completions provider from [04 · Any OpenAI-compatible endpoint](../04-openai-compatible-endpoint/README.md), pointed at `https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/endpoints/openapi`. It sends the model as `google/gemini-3.5-flash`. Its options:

| Option | What it does |
| --- | --- |
| `serviceAccount` | The parsed key file: `client_email`, `private_key` and usually `project_id`. The provider mints tokens from it |
| `tokenSource` | Instead of a key, an `async () => token` function you own. With neither, the provider refuses to build |
| `project` | The Google Cloud project to call and bill |
| `location` | `global` is where Gemini 3.x is served. A region such as `europe-west4` moves the host to `europe-west4-aiplatform.googleapis.com` and the provider id to `vertex:gemini-3.5-flash@europe-west4` |
| `model` | The Gemini model name, such as `gemini-3.5-flash`. It is sent as `google/<model>`, and the provider id is `vertex:<model>`, with `@<location>` outside `global` |
| `apiVersion` | The API version in the URL. Defaults to `"v1"`, which Gemini 3.x needs |
| `reasoningEffort` | Defaults to `"high"`, sent as `reasoning_effort: "high"`. `""` turns thinking off |
| `fetch` | For tests and proxies |

On the first request, the provider signs a JWT with the private key (RS256, issuer `client_email`, scope `cloud-platform`, one-hour lifetime). It exchanges the JWT at `https://oauth2.googleapis.com/token` and caches the access token until 60 seconds before it expires. It asks for the token before every request, so a long run never sends an expired one.

Thinking tokens count against the output limit and the bill. On this endpoint no `reasoning_effort` value turns thinking off, so `reasoningEffort: ""` sends `extra_body: { google: { thinking_config: { thinking_budget: 0 } } }` instead.

<details><summary>Source</summary>

`createVertexGeminiProvider`: the credential check, host, base URL, model name and thinking options (`packages/core/src/vertex-auth.ts:249-272`). The provider id adds `@<location>` outside `global` (`packages/core/src/vertex-auth.ts:30-44`). The token source: the JWT claims, the one-hour lifetime, the token URL and the 60-second refresh margin (`packages/core/src/vertex-auth.ts:89-167`).

</details>

### 3. Loading your key

<!-- include: examples/cookbook/05-vertex-house-model/index.mjs#L50-L58 -->
```js
// 3. Loading your key: requireVertexCredentialsPath checks OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA and
//    GOOGLE_APPLICATION_CREDENTIALS, in that order, and fails when none names a readable file.
export function loadServiceAccount(env = process.env) {
  const key = JSON.parse(readFileSync(requireVertexCredentialsPath(env), "utf8"));
  if (typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new Error("That file is not a service-account key: client_email or private_key is missing.");
  }
  return key;
}
```

`requireVertexCredentialsPath` takes the first of `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS` that is set, and checks that it names a readable file without opening it. The first one set wins, even when its file is not a key, which is why `loadServiceAccount` checks the two fields itself.

The recipe's live mode goes through [`createLiveModel`](../../../docs/public-docs/reference/core/testing.md#createlivemodel) from `@omega/core/testing` instead. It reads the same three variables in the same order and makes the same `createVertexGeminiProvider` call with `reasoningEffort: ""`, and [`withCallBudget`](../../../docs/public-docs/reference/core/testing.md#withcallbudget) caps the number of calls.

<details><summary>Source</summary>

The variable order and the readability check: `packages/core/src/vertex-credentials.ts:3-36`. The live helper: `packages/core/src/testing/live-model.ts:217-256`, and the call cap: `packages/core/src/testing/call-budget.ts:59-142`.

</details>

### 4. Thought signatures on tool turns

<!-- include: examples/cookbook/05-vertex-house-model/index.mjs#L60-L74 -->
```js
// 4. Keyless: Gemini's replies, scripted. Turn 1 calls the tool and carries a thought signature, the
//    way Gemini 3.x marks its function calls. Turn 2 answers from the tool result it was sent.
export const VERTEX_TURNS = [
  {
    toolCalls: [{ id: "call_1", name: "convert_to_eur", arguments: { amount: 250, currency: "USD" }, thoughtSignature: "sig-convert-1" }],
    usage: { inputTokens: 120, outputTokens: 24 }
  },
  (body) => {
    const converted = JSON.parse(body.messages.at(-1).content);
    return {
      content: `${converted.amount} ${converted.currency} is ${converted.eur.toFixed(2)} EUR at ${converted.rate} EUR per ${converted.currency}.`,
      usage: { inputTokens: 171, outputTokens: 19 }
    };
  }
];
```

When Gemini 3.x thinks and then calls a tool, it marks the call with a thought signature in `extra_content.google.thought_signature`. Every replayed function call must carry one, or Gemini rejects the next request. The provider keeps the signature on the tool call and sends it back unchanged on the next turn.

Gemini signs only the first call of a parallel set. The provider fills each unsigned call with Google's documented skip value, `skip_thought_signature_validator`. The test checks both cases.

<details><summary>Source</summary>

The signature is captured from `extra_content` onto the tool call (`packages/core/src/models.ts:1316-1318`) and replayed, or replaced by the skip value when missing (`packages/core/src/models.ts:8101-8110`, `packages/core/src/models.ts:8133-8144`). The Vertex provider turns the fallback on (`packages/core/src/vertex-auth.ts:285`).

</details>

### 5. Choosing the model, and the agent

<!-- include: examples/cookbook/05-vertex-house-model/index.mjs#L76-L98 -->
```js
// 5. The model for this run: the real Gemini when live (createLiveModel from @omega/core/testing builds the
//    same provider from the same key-file variables, thinking off, three calls at most), else the fake Google.
export function createModel() {
  const live = liveModelSpec();
  if (live !== undefined) return { model: withCallBudget(createLiveModel(live), { maxCalls: 3 }), runOptions: { maxTurns: 1 } };
  const { key, publicKey } = demoServiceAccount();
  const fetch = fakeVertexFetch({ turns: VERTEX_TURNS });
  return { model: houseModel({ serviceAccount: key, project: key.project_id, fetch }), fetch, key, publicKey, runOptions: {} };
}

// 6. The agent. Its `model` is the provider's id, "vertex:gemini-3.5-flash".
export async function runConverter({ model, question = "What is 250 USD in euros?", ...runOptions }) {
  return runAgent(
    {
      name: "Currency converter",
      instructions: "Convert money with convert_to_eur, never by yourself, then answer in one sentence.",
      model: model.id,
      tools: [convertToEur]
    },
    question,
    { providers: [model], ...runOptions }
  );
}
```

`providers: [model]` preserves this recipe's explicit settings and fake transport. Alternatively, `runAgent` can infer a credential-backed provider from `vertex:gemini-3.5-flash`; that does not reproduce every option of the explicitly constructed provider.

The fake Google lives in [`fake-vertex.mjs`](fake-vertex.mjs). It answers the token exchange, and it answers chat requests as JSON or as server-sent events. The runtime streams whenever a provider can, so the keyless run takes the event-stream path. The live run sends plain JSON requests, because the call-cap wrapper hides `stream()` so that it counts each call once.

## What the test checks

[`index.test.mjs`](index.test.mjs) runs keyless and asserts that:

- the run makes one token exchange and two chat requests to the global `openapi` URL, each with the minted bearer token, `model: google/gemini-3.5-flash`, `reasoning_effort: "high"` and `stream: true`;
- the token request is a JWT-bearer grant for the key's `client_email`, Google's token URL and the `cloud-platform` scope, lives one hour, and verifies against the key's public half;
- turn 2 replays `sig-convert-1`, and an unsigned parallel call is replayed with the skip value;
- `reasoningEffort: ""` sends a zero thinking budget, and `europe-west4` changes the host and the id;
- a `tokenSource` replaces the key and is called once per request, a provider with neither throws, and a refused token exchange fails the run before any chat request;
- the built-in price prices the run under a USD spend budget with no `priceTable`;
- `loadServiceAccount` honours the variable order and fails clearly on a missing file, a file that is not a key, or no variable at all.

## Limits

> [!WARNING]
> **Limits.**
> - The keyless run proves what Omega sends and how it reads replies shaped like Vertex AI's, not that Vertex AI accepts them today. The live run is the check against the real service.
> - Thinking is on by default, at `high`. Under a spend budget each request carries a `max_tokens` cap, and a thinking turn can use up that cap before it writes any answer.
> - `runAgent` with `model: "vertex:gemini-3.5-flash"` and no provider builds the Vertex provider from the key file; with no credential variable set it throws `Vertex credentials are required`.
> - Of the Gemini models on Vertex AI, the built-in price covers `gemini-3.5-flash` only: $1.50 and $9 per million input and output tokens on `global`, $1.65 and $9.90 in a region. Give any other model a `priceTable` entry under its provider id before you put it under a budget.

<details><summary>Source</summary>

The buffering of the OpenAI-compatible endpoint is described in the streaming provider's header (`packages/core/src/vertex-gemini-stream.ts:1-8`). The zero-config vendors: `packages/core/src/models.ts:6917-6932`. The built-in prices: `packages/core/src/model-list-prices.ts:119-126`.

</details>

## Try this

- Build the provider with `location: "europe-west4"` and print `model.id`: it becomes `vertex:gemini-3.5-flash@europe-west4`, and the test shows the regional host.
- In `createModel`, pass `reasoningEffort: ""` to the provider factory. The chat requests then carry no `reasoning_effort` (the `wire:` lines print `undefined`) and a zero thinking budget instead.
- Build the provider with `tokenSource: async () => "my-token"` in place of `serviceAccount`. Each chat request asks your function for its bearer token, and no token exchange happens.

## Next

<!-- cards -->
- [06 · Streaming agent](../06-streaming-agent/README.md): tokens and thinking summaries from Vertex AI's native streaming endpoint.
- [04 · Any OpenAI-compatible endpoint](../04-openai-compatible-endpoint/README.md): the same provider class against any server.
- [Vertex AI](../../../docs/public-docs/integrations/models/vertex-ai.md): service-account setup, both providers and every option.
- [09 · Budget-capped agent](../09-budget-capped-agent/README.md): a hard dollar cap on a run.
<!-- /cards -->
