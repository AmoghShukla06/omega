# Send images and files
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts evidence=ci-replay applies-to=sdk -->

Send an image or a file from disk to a model with your question.

## When to use

- **The answer is in a picture.** A receipt, a screenshot or a photo ([steps](#steps)).
- **A PDF the model should read.** Send it as a file part ([Variations](#variations)).
- **An image already online.** Pass its URL and the vendor fetches it ([Variations](#variations)).

<details><summary>Source</summary>

The live test draws a red PNG, reads it with `imagePart()` and sends it to a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/hm1/send-images-and-files/image-input.live.test.ts`. CI does not run it. Gemini 3.5 Flash through Vertex AI answered "Red". The OpenAI command below runs in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **The model takes text only.** Route images to one that takes them ([Fall back between models](fall-back-between-models.md)).
- **Many long documents to search.** Index them and recall the parts you need ([Answer questions over documents](../memory/answer-questions-over-documents.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- A model that takes images. The `openai:`, `anthropic:` and `google:` routes all do. For a file, `openai:`, `anthropic:` (a PDF or a `text/*` file, as a `document` block) and `createVertexGeminiStreamingProvider` send its contents, and `google:` and `createVertexGeminiProvider` send a PDF's.
- For a real run, a vendor key. The check below needs none.

## Steps

<!-- steps -->
### Read the image and encode it

An image travels as a content part: its bytes as base64 in `data`, and its media type in `mimeType`.

<!-- include: examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts#L4-L11 -->
```ts
import { readFile } from "node:fs/promises";
import { createVertexGeminiStreamingProvider, runAgent, type ContentPart } from "@omega/core";

// Step 1: read the image and encode it as base64.
export async function imagePart(path: string, mimeType = "image/png"): Promise<ContentPart> {
  const bytes = await readFile(path);
  return { type: "image", mimeType, data: bytes.toString("base64") }; // (1)
}
```

<!-- annotations -->
1. No `data:` prefix: the provider builds it. Set `mimeType` to the file's real type, such as `image/jpeg`, because it is sent with the bytes.

### Put the question and the image in one message

<!-- include: examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts#L13-L19 -->
```ts
// Step 2: put the question and the image in one message.
export async function receiptQuestion(imagePath: string): Promise<ContentPart[]> {
  return [
    { type: "text", text: "What is the total on this receipt?" }, // (1)
    await imagePart(imagePath)
  ];
}
```

<!-- annotations -->
1. The parts go in this order, as one user message.

### Run the agent on a model that takes images

A list of parts is a run input, the same as a string:

<!-- include: examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts#L21-L29 -->
```ts
// Step 3: run the agent on a model that takes images.
export async function main(imagePath = "receipt.png", model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Receipt reader", instructions: "Answer from the image only.", model }, // (1)
    await receiptQuestion(imagePath) // (2)
  );
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. Change `model` to `anthropic:claude-sonnet-4-6` or `google:gemini-3.5-flash` and the same parts go out in that vendor's format. Gemini on Vertex AI takes a provider instead: see the Gemini on Vertex AI tab.
2. Before the call, the runtime checks that the provider takes every kind of part in the input, and refuses the run if not.
<!-- /steps -->

<details><summary>Source</summary>

A request whose parts need a modality the provider does not declare is refused before it is sent (`packages/core/src/runtime.ts:10492-10495`). What each provider declares: `packages/core/src/models.ts:1121-1122` (Chat Completions: text, image, and file when `pdfAsImageUrl` or `pdfAsFilePart` is set), `packages/core/src/models.ts:2347` (Responses: text, image, file), `packages/core/src/models.ts:4466` (Anthropic: text, image, file), `packages/core/src/vertex-gemini-stream.ts:209-210` (Gemini on Vertex AI: text, image, file, audio).

</details>

## Check that it works

This script writes a small PNG, runs the task on a recorded OpenAI reply with no key, and prints the input OpenAI received:

<!-- verified-by: examples/docs/how-to/models/hm1/send-images-and-files/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/send-images-and-files/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/send-images-and-files/check.ts -->
```text
answer: The total is 42.50 EUR.
input sent to api.openai.com:
  input_text   What is the total on this receipt?
  input_image  data:image/png;base64,iVBORw0KGgoAAAANSU... (118 characters)
```

The image went out as a `data:` URL in the same user message as the question. The test also runs the task on Anthropic (a `base64` image block) and on Gemini (an `image_url`).

For a real image, set the key and pass a PNG's path:

> [!CAUTION]
> This calls OpenAI with your key, and OpenAI bills your account for it.

<!-- verified-by: examples/docs/how-to/models/hm1/send-images-and-files/image-input.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
export OPENAI_API_KEY="<your OpenAI API key>"
node --import tsx examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts /path/to/receipt.png
```

## Variations

<!-- tabs -->
<!-- tab: An image URL -->
The vendor fetches the image itself, so nothing is read from disk. `imageDetail` asks for a level of detail; not every route sends it ([Image detail](../../components/messages-and-multimodal.md#image-detail)).

<!-- include: examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts#L31-L35 -->
```ts
// Variation: an image the vendor fetches from a URL.
export const imageByUrl: ContentPart[] = [
  { type: "text", text: "What is the total on this receipt?" },
  { type: "image", url: "https://example.com/receipt.png", imageDetail: "high" }
];
```
<!-- tab: A PDF -->
A file part carries a document. What arrives depends on the route:

<!-- include: examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts#L37-L44 -->
```ts
// Variation: a PDF, sent as a file part.
export async function invoiceQuestion(pdfPath: string): Promise<ContentPart[]> {
  const bytes = await readFile(pdfPath);
  return [
    { type: "text", text: "What is the invoice number?" },
    { type: "file", mimeType: "application/pdf", data: bytes.toString("base64") }
  ];
}
```

| Route | What it receives |
| --- | --- |
| `openai:` | An `input_file` item with a `filename` and `file_data` as a `data:application/pdf;base64,…` URL |
| Gemini on Vertex AI, `createVertexGeminiStreamingProvider` | An `inlineData` part with `mimeType` and `data` (see the next tab) |
| `anthropic:` | A `document` block with the PDF (a `text/*` file is sent as text), with `citations: { enabled: true }` toward Anthropic's own API; other file types are refused |
| `google:` and Vertex AI's `createVertexGeminiProvider` | The PDF as an `image_url` part with a `data:application/pdf;base64,…` URL |
| `openrouter:` | The PDF as a `file` part, `{ filename, file_data }`, with a `data:application/pdf;base64,…` URL or the PDF's URL; other file types are a label |
| Other Chat Completions routes (xAI, Groq, Fireworks and the rest) | Refused: `does not support required modalities: file` |
<!-- tab: Gemini on Vertex AI -->
`createVertexGeminiStreamingProvider` calls Gemini's own API on Vertex AI. It sends an image or a file as an `inlineData` part with its `mimeType` and `data`, or as a `fileData` part when the part has only a URL.

<!-- include: examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts#L46-L60 -->
```ts
// Variation: Gemini on Vertex AI, through Google's own API, which takes files as well as images.
export async function askVertexGemini(parts: ContentPart[], tokenSource: () => Promise<string>) {
  const gemini = createVertexGeminiStreamingProvider({
    project: "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource // (1)
  });
  const result = await runAgent(
    { name: "Reader", instructions: "Answer from the attachment only.", model: gemini.id }, // (2)
    parts,
    { providers: [gemini] }
  );
  return result.content;
}
```

<!-- annotations -->
1. Returns an access token for each request. To mint tokens from a service-account key instead, pass `serviceAccount`, as in [Use Vertex AI](use-vertex-ai.md).
2. The agent names the provider's id, `vertex:gemini-3.5-flash`, which is also what the `vertex:` model string builds.
<!-- /tabs -->

<details><summary>Source</summary>

The Responses provider's parts: `packages/core/src/models.ts:8366-8413`. Anthropic's parts, documents and citations default: `packages/core/src/models.ts:5816-5854`, `packages/core/src/models.ts:5860-5889`, `packages/core/src/models.ts:4569-4573`. Chat Completions' image part and file label: `packages/core/src/models.ts:7781-7790`, `packages/core/src/models.ts:7792-7796`. `createVertexGeminiProvider` is a Chat Completions provider (`packages/core/src/vertex-auth.ts:249-291`). The Vertex AI streaming provider's declared modalities and parts: `packages/core/src/vertex-gemini-stream.ts:209-210`, `packages/core/src/vertex-gemini-stream.ts:757-776`; its id: `packages/core/src/vertex-auth.ts:30-44`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `createVertexGeminiStreamingProvider` and core's `createProviderFromModel("vertex:...")` support native audio (`data` or `url`). Mock-wire evidence is not live-vendor format verification. Native Vertex declares no video/event support; check other routes' modalities.
> - Alternatively, `speechProvider` transcribes supported base64 audio into text; native Vertex needs none. See [Voice](../../integrations/realtime/voice.md).
> - No test sends a file part to a live vendor; the PDF tab shows what each route sends. On Anthropic's own API, documents carry citations unless the provider sets `citations: false` or the part sets `citations: { enabled: false }`.
> - Under a spend budget in its default `block` mode, the OpenAI provider counts each image as an upper bound on its tokens, up to 73,800 when it cannot read the image's size. If both `url` and `data` are set, Responses sends and estimates `url`; a remote URL uses the unknown-size bound even if `data` holds a small inline image. See [Cap spend](cap-spend.md), which also gives Anthropic's bounds.

<details><summary>Source</summary>

The OpenAI provider's image bound (`packages/core/src/models.ts:2490-2512`). The file shapes: `packages/core/src/models.ts:8391-8404`, `packages/core/src/models.ts:5860-5889`. Only a `block`-mode budget asks for that bound (`packages/core/src/runtime.ts:3251`, `packages/core/src/runtime.ts:3986-3997`); `warn` mode estimates on its own (`packages/core/src/spend-budget.ts:454-461`). With a `speechProvider`, base64 audio parts become text before the model call (`packages/core/src/runtime.ts:10409-10441`).

</details>

## If something goes wrong

- **`Model provider <id> does not support required modalities: <list>.`** The route cannot take a part in the input, such as a file on `google:`. Use a route that takes it, or put a [`modelRouter`](fall-back-between-models.md) in front: it skips routes that cannot take the request.
- **`AnthropicMessagesProvider cannot send a file part of type <mime>`** Anthropic takes a PDF or a `text/*` file. Send other files' text in a text part.
- **The model says it sees no image.** Check `mimeType` against the file, and that `data` is plain base64 with no `data:` prefix. See [Model provider errors](../../help/troubleshooting/model-provider-errors.md) for errors the vendor returns.

<details><summary>Source</summary>

A router drops the routes that cannot take the request's modalities before it ranks the rest (`packages/core/src/framework.ts:4812-4846`). The providers build the `data:` URL from `mimeType` and `data` (`packages/core/src/models.ts:7786`, `packages/core/src/models.ts:8349`).

</details>

## Related

<!-- cards -->
- [Messages and multimodal input](../../components/messages-and-multimodal.md): every part, how each vendor receives it, and images from tools.
- [Model provider options](../../components/models-and-providers-options.md#images): image options on an OpenAI-compatible route.
- [Fall back between models](fall-back-between-models.md): route image requests to a model that takes them.
<!-- /cards -->
