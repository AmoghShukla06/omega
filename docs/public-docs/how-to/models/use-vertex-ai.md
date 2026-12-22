# Use Vertex AI
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm2/use-vertex-ai.ts -->

Run an agent on Gemini in your own Google Cloud project through Vertex AI, authenticated with a service-account key.

## When to use

- **Your organisation buys models through Google Cloud.** Billing, quotas and audit stay in your project ([steps](#steps)).
- **No long-lived API key.** A service account mints short-lived tokens ([Build the provider](#build-the-provider)).
- **Gemini with a cost cap.** Vertex AI has built-in prices, so a spend budget works with no price table ([Cap spend](cap-spend.md)).

<details><summary>Source</summary>

The live test runs the command under [Check that it works](#check-that-it-works) against Vertex AI with a real key: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/hm2/use-vertex-ai.live.test.ts`. CI does not run it.

</details>

## When not to use

- **You only have a Gemini API key.** Use the `google:` prefix with `GEMINI_API_KEY` ([Switch providers](switch-providers.md)).
- **Prompts must not leave your machine.** Run a model locally ([Use a local model](use-a-local-model.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A Google Cloud project with billing on, and `gcloud` signed in.

## Steps

<!-- steps -->
### Create a service account and a key

The provider sends a token minted from a service account. Create one that may call Vertex AI, and download a JSON key for it; keep the key out of your repository. These are Google's commands (no Omega test runs them), with `my-project` as your project id:

| Step | Command |
|---|---|
| Turn on Vertex AI | `gcloud services enable aiplatform.googleapis.com` |
| Create the account | `gcloud iam service-accounts create omega-agent` |
| Let it call models | `gcloud projects add-iam-policy-binding my-project --member="serviceAccount:omega-agent@my-project.iam.gserviceaccount.com" --role="roles/aiplatform.user"` |
| Download a key | `gcloud iam service-accounts keys create /path/to/key.json --iam-account=omega-agent@my-project.iam.gserviceaccount.com` |

### Point Omega at the key

Set the key's path and your project. `requireVertexCredentialsPath()` reads the first set one of `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS`, as `--backend vertex` does. The example reads the project from `GOOGLE_CLOUD_PROJECT`.

<!-- verified-by: examples/docs/how-to/models/hm2/use-vertex-ai.live.test.ts -->
```text title="Run by the live test, not by CI"
export OMEGA_VERTEX_CREDS=/path/to/key.json
export GOOGLE_CLOUD_PROJECT=my-project
```

### Build the provider

`createVertexGeminiProvider` turns the key into a provider. It signs a token request with the key, caches the access token, and sends every call to Vertex AI's OpenAI-compatible endpoint.

<!-- include: examples/docs/how-to/models/hm2/use-vertex-ai.ts#L3-L18 -->
```ts
import { readFileSync } from "node:fs";
import {
  createVertexGeminiProvider,
  requireVertexCredentialsPath,
  runAgent,
  tool
} from "@omega/core";

export function vertexGemini(project = process.env.GOOGLE_CLOUD_PROJECT ?? "my-project") {
  return createVertexGeminiProvider({
    serviceAccount: JSON.parse(readFileSync(requireVertexCredentialsPath(), "utf8")), // (1)
    project, // (2)
    location: "global", // (3)
    model: "gemini-3.5-flash"
  });
}
```

<!-- annotations -->
1. The parsed key file. The provider mints its first token on the first model call, not here.
2. The project the calls are billed to.
3. `global` is served from `aiplatform.googleapis.com`. A region is a [variation](use-vertex-ai-details.md#variations).

### Run an agent on it under a cap

A `vertex:<model>` string builds it too; code sets `reasoningEffort`. Gemini 3.5 Flash has a built-in price, so a dollar cap needs no price table.

<!-- include: examples/docs/how-to/models/hm2/use-vertex-ai.ts#L20-L44 -->
```ts
const convertToEur = tool({
  name: "convert_to_eur",
  description: "Convert an amount of US dollars to euros at today's rate.",
  inputSchema: { amount: "number" },
  execute: ({ amount }: { amount: number }) => ({ amount, rate: 0.92, eur: amount * 0.92 })
});

export async function main(project?: string) {
  const gemini = vertexGemini(project);
  const result = await runAgent(
    {
      name: "Currency converter",
      instructions: "Convert with convert_to_eur, then answer in one sentence.",
      model: gemini.id, // (1)
      tools: [convertToEur]
    },
    "What is 250 USD in euros?",
    { providers: [gemini], spendBudget: { maxRunUsd: 0.1, reserveOutputTokens: 4096 } } // (2)
  );
  console.log(`answer: ${result.content}`);
  console.log(`cost: $${result.usage?.costUsd?.toFixed(6)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. The provider's id, `vertex:gemini-3.5-flash`. Read it from the provider instead of typing it.
2. At most 10 US cents per run. Each call is sent with at most `reserveOutputTokens` as its output cap, and Gemini thinks inside that cap, so leave it room.
<!-- /steps -->

<details><summary>Source</summary>

`vertex:` is a model-string prefix registered in `packages/core/src/native-protocol-routes.ts`, built by `packages/core/src/model-spec-routes.ts`. Only Vertex AI has built-in prices: `packages/core/src/spend-budget.ts:109-127`. The budget's output cap on each request: `packages/core/src/runtime.ts:5408-5410`. Thinking spends the output cap: `packages/core/src/vertex-auth.ts:182-194`. The token is fetched per request, not when the provider is built: `packages/core/src/vertex-auth.ts:146-158`, `packages/core/src/models.ts:1244-1247`.

</details>

## Check that it works

> [!CAUTION]
> When you run the file with your key, it calls Vertex AI and Google bills your project. The cap refuses any call that would take the run past 10 US cents.

<!-- verified-by: examples/docs/how-to/models/hm2/use-vertex-ai.live.test.ts -->
```text title="Run by the live test, not by CI: calls Vertex AI"
node --import tsx examples/docs/how-to/models/hm2/use-vertex-ai.ts
```

```text title="Recorded run (the wording changes each run)"
answer: 250 USD is equivalent to 230 euros at today's exchange rate of 0.92.
cost: $0.002688
```

In CI, the check runs the same file with a throwaway key, a stand-in token endpoint and recorded Gemini replies, and prints what reached Google:

<!-- verified-by: examples/docs/how-to/models/hm2/use-vertex-ai.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/use-vertex-ai-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/use-vertex-ai-check.ts -->
```text
answer: 250 USD is 230 EUR at today's rate of 0.92.
cost: $0.000660
token request: POST https://oauth2.googleapis.com/token (jwt-bearer grant, signed JWT: true)
model request 1: POST https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions
  model google/gemini-3.5-flash, reasoning_effort high, max_tokens 4096, bearer: the minted token
model request 2: POST https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions
  model google/gemini-3.5-flash, reasoning_effort high, max_tokens 4096, bearer: the minted token
```

- **One token request for two model calls.** The provider reuses the token while more than 60 seconds remain.
- **Thinking is on at `high`** unless you set `reasoningEffort`.
- **The cost** is priced at the built-in $1.50 and $9 per million input and output tokens.

<details><summary>Source</summary>

The token request, its JWT-bearer grant and the cache: `packages/core/src/vertex-auth.ts:89-167`. The endpoint, the `google/` model name, the id and the `high` default: `packages/core/src/vertex-auth.ts:257-271`. The key-file lookup: `packages/core/src/vertex-credentials.ts:3-36`. The built-in prices: `packages/core/src/spend-budget.ts:109-127`.

</details>

For ADC token sources, regional endpoints, turning thinking off and detailed auth errors, see [Vertex AI variations and authentication troubleshooting](use-vertex-ai-details.md).

## If something goes wrong

- `Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS.` — set one variable to a readable service-account JSON file.
- `vertex token exchange failed: <status> <body> <fix>` — Google's token endpoint rejected the service-account key; verify the key with `gcloud iam service-accounts keys list` and confirm the service account is enabled.
- `Model provider vertex:gemini-3.5-flash failed: 403 <body>` — Vertex AI refused the request (such as missing project permissions); see [failed: 403](../../help/troubleshooting/model-provider-errors.md#model-provider-anthropicclaude-sonnet-4-6-failed-403).

For `gcloud` ADC token-source errors and `omega run --backend vertex` 401/`VERTEX_AUTH_REFUSED` handling, see [Vertex AI variations and authentication troubleshooting](use-vertex-ai-details.md#authentication-error-details).

## Related

<!-- cards -->
- [Vertex AI](../../integrations/models/vertex-ai.md): both Vertex AI providers side by side, with the credential helpers.
- [Use an open model on Vertex AI](use-open-models-on-vertex-ai.md): GLM and other open models.
- [Cookbook 05](../../../../examples/cookbook/05-vertex-house-model/README.md): Gemini on Vertex AI with thought signatures on tool turns.
- [Cost and budgets](../../production/cost-and-budgets.md): what a spend cap counts and refuses.
- [`createVertexGeminiProvider` options](../../components/models-and-providers-options.md#createvertexgeminiprovider): every option, with an example each.
<!-- /cards -->
