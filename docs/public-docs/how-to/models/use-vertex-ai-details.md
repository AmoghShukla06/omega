# Vertex AI variations and authentication troubleshooting
<!-- page: type=reference status=ready backed-by=examples/docs/how-to/models/hm2/use-vertex-ai.ts -->

This page holds custom token sources, regional endpoints, disabling thinking and authentication error details for [Use Vertex AI](use-vertex-ai.md).

## Variations

<!-- tabs -->
<!-- tab: Your own token (ADC or a user login) -->
Pass `tokenSource` instead of `serviceAccount` to use a token you get yourself, such as one from Application Default Credentials. No key file is read.

<!-- include: examples/docs/how-to/models/hm2/use-vertex-ai-token-source.ts#L3-L36 -->
```ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createVertexGeminiProvider, runAgent } from "@omega/core";

const run = promisify(execFile);

export async function gcloudAccessToken(): Promise<string> {
  try {
    const { stdout } = await run("gcloud", ["auth", "application-default", "print-access-token"]); // (1)
    return stdout.trim();
  } catch (error) {
    throw gcloudFailure(error); // (2)
  }
}

function gcloudFailure(error: unknown): Error {
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") {
    return new Error("gcloud is not on PATH, so no access token was printed. Install the Google Cloud CLI, then run this again.");
  }
  return new Error(
    `gcloud auth application-default print-access-token failed (${typeof code === "number" ? `exit code ${code}` : "it was stopped"}), so no access token was printed. ` +
      "Run `gcloud auth application-default login`, then run this again."
  );
}

export function geminiWithYourToken(project = process.env.GOOGLE_CLOUD_PROJECT ?? "my-project") {
  return createVertexGeminiProvider({
    tokenSource: gcloudAccessToken, // (3)
    project,
    location: "global",
    model: "gemini-3.5-flash"
  });
}
```

<!-- annotations -->
1. For the account of `gcloud auth login`, run `gcloud auth print-access-token` instead.
2. A failed `gcloud` call becomes an error that names the one fix. It leaves out the error from `execFile`, whose `stdout` field can hold the token.
3. Called before every model request, with nothing cached. Any function that returns a promise of an access token works. Spaces and line breaks around the token are taken off, and a value with one inside it is refused before any request.
<!-- tab: Another region -->
Pass a region as the `location`. The host becomes `<region>-aiplatform.googleapis.com` and the id gains `@<region>`. A regional Gemini 3.5 Flash is priced at $1.65 and $9.90.

<!-- include: examples/docs/how-to/models/hm2/use-vertex-ai-variations.ts#L10-L17 -->
```ts
export function regionalGemini(serviceAccount: ServiceAccount, project: string) {
  return createVertexGeminiProvider({
    serviceAccount,
    project,
    location: "europe-west4", // (1)
    model: "gemini-3.5-flash"
  });
}
```

<!-- annotations -->
1. The id is `vertex:gemini-3.5-flash@europe-west4`.
<!-- tab: Thinking off -->
`reasoningEffort: ""` turns thinking off for every call of this provider: it sends a zero thinking budget and no `reasoning_effort`. Use it for short, cheap answers.

<!-- include: examples/docs/how-to/models/hm2/use-vertex-ai-variations.ts#L19-L27 -->
```ts
export function geminiWithoutThinking(serviceAccount: ServiceAccount, project: string) {
  return createVertexGeminiProvider({
    serviceAccount,
    project,
    location: "global",
    model: "gemini-3.5-flash",
    reasoningEffort: "" // (1)
  });
}
```

<!-- annotations -->
1. Sent as `extra_body: { google: { thinking_config: { thinking_budget: 0 } } }`.
<!-- tab: Text as it is written -->
For text as the model writes it, build `createVertexGeminiStreamingProvider` with the same options: see [Stream text as it is written](../../integrations/models/vertex-ai.md#stream-text-as-it-is-written) and [Stream tokens](stream-tokens.md).
<!-- /tabs -->

> [!WARNING]
> **Limits.**
> - Built-in prices cover only Gemini 3.5 Flash and, on its global route, GLM-5 (`vertex-maas:zai-org/glm-5-maas`). A spend budget on any other Vertex AI model needs a `priceTable` entry under its provider id.
> - The providers do not read Application Default Credentials themselves. Pass a `tokenSource`, as in the first variation.

<details><summary>Source</summary>

The regional host and id: `packages/core/src/vertex-auth.ts:30-44`, `packages/core/src/vertex-auth.ts:257-259`. The regional price: `packages/core/src/model-list-prices.ts:122-124`, `packages/core/src/spend-budget.ts:128-138`. Thinking off: `packages/core/src/vertex-auth.ts:264-272`. The only built-in prices: `packages/core/src/model-list-prices.ts:119-126`, `packages/core/src/spend-budget.ts:107-127`. The two ways to authenticate, and `tokenSource` used when set: `packages/core/src/vertex-auth.ts:225-255`. The token is asked for on every request: `packages/core/src/models.ts:1184-1189`. An empty `reasoningEffort` turns thinking off on the streaming provider too: `packages/core/src/vertex-gemini-stream.ts:108-117`, `packages/core/src/vertex-gemini-stream.ts:395-396`.

</details>

## Authentication error details

- `gcloud auth application-default print-access-token failed (exit code 1)` comes from the token variation when `gcloud` has no signed-in account. Run `gcloud auth application-default login`, then run the file again. If it fails again, run `gcloud auth application-default print-access-token` on its own to see gcloud's own error.
- `The tokenSource passed to createVertexGeminiProvider returned a value with a line break in it` means your function returned more than the token. Run `gcloud auth application-default print-access-token | cat -A` to see every line the command prints, and return only the first line. If that line is not a token, run `gcloud auth application-default login`.
- `Vertex AI refused the access token from the service-account key (401: <reason>).` and a `Next:` line come from `omega run --backend vertex` when Vertex AI answers a model call with 401, or with 400 about the token. The refusal can be the call's status or a chunk in the middle of the stream, and the token in Google's reason shows as `[redacted]`. Run the two `gcloud` commands of the `Next:` line. If the key is listed, create a new one with `gcloud iam service-accounts keys create`.
  - The same refusal exits 1 and prints no stack. Under `--json`, stdout carries `{ code, cause, next }` with the code `VERTEX_AUTH_REFUSED`.

<details><summary>Source</summary>

The credential errors: `packages/core/src/vertex-credentials.ts:24-35`. The token error, raised while the model request's headers are built: `packages/core/src/vertex-auth.ts:125-156`, `packages/core/src/models.ts:1210-1214`. The provider error: `packages/core/src/models.ts:1224-1226`. The 400 or 401 about the token, and its code, cause, next step and exit code: `packages/cli/src/vertex-auth-refusal.ts:5-65`, printed by `packages/cli/src/cli-main.ts:10644-10646`. The stream provider raises the same error for the call's status and for a chunk: `packages/core/src/vertex-gemini-stream.ts:297-299`, `packages/core/src/vertex-gemini-stream.ts:310-314`. The fix each token error ends with: `packages/core/src/vertex-auth.ts:319-326`. The `gcloud` error: `examples/docs/how-to/models/hm2/use-vertex-ai-token-source.ts:18-27`. The refused token value: `packages/core/src/vertex-token-guard.ts:81-95`.

</details>
