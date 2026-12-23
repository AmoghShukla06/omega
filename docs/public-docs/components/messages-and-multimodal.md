# Messages and multimodal input
<!-- page: type=core-component status=ready evidence=ci-replay -->

A message is one turn of a conversation: a role, and content that is either a string or a list of content parts for text, images, audio, video and files. Read this after [Models and providers](models-and-providers.md).

<!-- glance -->
- **Import:** `import { runAgent, messageToText, type Message, type ContentPart } from "@omega/core"`
- **Package:** `@omega/core`
- **Evidence:** tested in CI against fixture responses
- **Run it:** `pnpm docs:snippets --only components/messages-and-multimodal`
- **Errors:** `Model provider <id> does not support required modalities` and the rest in [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **Send an image with the question.** Add an image part ([smallest example](#smallest-working-example)).
- **Carry a conversation yourself.** Pass earlier messages with their roles ([Roles](#roles)).
- **Show or store what was said.** Read the transcript ([Read the transcript](#read-the-transcript)).
- **A tool returns a picture or a file.** Put media in its result ([Media in tool results](#media-in-tool-results)).
- **Cost or detail of an image matters.** Set its detail ([Image detail](#image-detail)).

<details><summary>Source</summary>

Each linked example has a keyless test in CI that replays recorded vendor replies. An inline (base64) image part, drawn by the test, runs on a real model in `examples/docs/components/messages-and-multimodal/messages.live.test.ts`: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/components/messages-and-multimodal/messages.live.test.ts`. CI does not run it. A recorded run on Gemini 3.5 Flash through Vertex AI: "This image shows the colors red and blue, with red on the left."

</details>

## When not to use

- **A long document to search.** Ingest it into memory and recall the parts ([Ingestion](../memory/ingestion.md)).
- **Live audio both ways.** Use a realtime room ([Voice](../integrations/realtime/voice.md)).
- **Make an image or a video.** Use a media port ([Media generation](../integrations/models/media-generation.md)).

## Smallest working example

Give `runAgent` a list of content parts instead of a string to send an image with a question:

<!-- include: examples/docs/components/messages-and-multimodal/image-input.ts#L3-L17 -->
```ts
import { runAgent } from "@omega/core";

export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Receipt reader", instructions: "Answer from the image only.", model },
    [
      { type: "text", text: "What is the total on this receipt?" }, // (1)
      { type: "image", url: "https://example.com/receipt.png", imageDetail: "high" } // (2)
    ]
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
```

<!-- annotations -->
1. A text part.
2. An image by URL. `imageDetail` asks the model for a level of detail.

Run against a recorded OpenAI reply, the example prints the answer. The script below also prints the input the provider sent:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/image-input-output.ts -->
```text
answer: The total is 42.50 EUR.
input sent to https://api.openai.com/v1/responses:
[
  {
    "role": "user",
    "content": [
      {
        "type": "input_text",
        "text": "What is the total on this receipt?"
      },
      {
        "type": "input_image",
        "image_url": "https://example.com/receipt.png",
        "detail": "high"
      }
    ]
  }
]
```

The two parts became one user message with two content parts in OpenAI's Responses format. The agent's instructions went in `instructions`, not in the input list.

## Options

A message and its parts are plain objects. These are their fields. Full reference: [`@omega/core` exports](../reference/sdk-api.md).

### `Message`

<!-- fields: Message -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | No | — | An identifier for the message, when the caller or store assigns one. |
| `role` | `"system"` \| `"user"` \| `"assistant"` \| `"tool"` \| `"developer"` | Yes | — | Who wrote the message: `"system"`, `"developer"`, `"user"`, `"assistant"` or `"tool"`. |
| `content` | `string` \| `ContentPart[]` | Yes | — | The message body: a plain string, or a list of text, binary and event parts. |
| `name` | `string` | No | — | An optional author name. On a `tool` message without `toolCallId`, providers use it as the id of the tool call the message answers. |
| `toolCalls` | [`ToolCall[]`](#message) | No | — | Tool calls this (assistant) message issued, required to replay a tool turn back to providers. |
| `toolCallId` | `string` | No | — | On a `tool` message, the `id` of the tool call this message returns the result of. |
| `createdAt` | `string` | No | — | When the message was written, as an ISO 8601 timestamp. |
| `metadata` | `JsonObject` | No | — | Free-form JSON kept with the message. The built-in providers do not send it to the model, except the `omegaProviderTurn` entry a tool-search turn keeps, which only the provider that made it replays, and `omegaStableCacheBreakpoint: true`, which makes AnthropicMessagesProvider put a second `cache_control` on the message while prompt caching is on. |

<!-- /fields -->

- **`role`** is who speaks: `system`, `developer`, `user`, `assistant` or `tool`. [Roles](#roles) says how each vendor route sends each one.
- **`content`** is a string, or a list of content parts ([Content parts](#content-parts)).
- **`toolCalls`** lists the tool calls an assistant message made. **`toolCallId`** is set on a `tool` message and names the call it answers. **`name`** is the tool's name on a `tool` message. Each vendor route pairs a call with its result by these ids, so a history that replays a tool turn must keep them.
- **`id`**, **`createdAt`** and **`metadata`** are for your own records. No vendor route sends them.

A history that replays a finished tool call:

<!-- include: examples/docs/components/messages-and-multimodal/options/Message/tool-turn.ts#L5-L33 -->
```ts
import { runAgent, type Message } from "@omega/core";

export async function main(model = "openai:gpt-4o-mini") {
  const history: Message[] = [
    { role: "user", content: "Where is order A-1001?", id: "m1", createdAt: "2026-09-24T09:00Z" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "call_7", // (1)
        name: "look_up_order",
        arguments: { orderId: "A-1001" },
        providerMetadata: { google: { thought_signature: "c2lnLTc=" } } // (2)
      }]
    },
    {
      role: "tool",
      name: "look_up_order", // (3)
      toolCallId: "call_7", // (4)
      content: JSON.stringify({ status: "shipped", eta: "2026-09-26" }),
      metadata: { source: "orders-db" } // (5)
    },
    { role: "assistant", content: "It has shipped and should arrive on 26 September." }
  ];
  return runAgent(
    { name: "Support", instructions: "Answer from the conversation.", model },
    { input: "And when did I ask?", history }
  );
}
```

<!-- annotations -->
1. The call the assistant made. On the Responses API it becomes a `function_call` item.
2. What the vendor sent with the call, here a Gemini thought signature. It goes back only to a route that uses it ([`ToolCall`](#message)).
3. The tool that answered.
4. Pairs this result with `call_7`: a `function_call_output` item, a Chat Completions `tool` message, or an Anthropic `tool_result` block.
5. Kept in your transcript, not sent. The test checks that `metadata` and `createdAt` do not reach the wire.

A tool call has these fields:

<!-- fields: ToolCall -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | The call's id, taken from the provider; the tool's result message refers back to it. |
| `name` | `string` | Yes | — | The name of the tool to run. |
| `arguments` | `JsonObject` | Yes | — | The arguments the model passed, parsed from JSON. |
| `argumentsError` | `string` | No | — | Set when the provider sent argument text that is not a JSON object; `arguments` is then `{}`. The runtime does not run such a call: it returns a tool error naming the problem, so the model can retry. |
| `providerMetadata` | `string` \| `number` \| `boolean` \| `null` \| `JsonValue[]` \| `{ [key: string]: JsonValue }` | No | — | Opaque provider data returned with the call and sent back unchanged on the next turn. |

<!-- /fields -->

**`id`** pairs the call with its result, **`name`** is the tool, and **`arguments`** is the JSON object the model passed. **`providerMetadata`** carries what a vendor needs back on the next request, such as Gemini's thought signature or Claude's thinking blocks. The providers fill it in from the vendor's reply, so keep it when you store a transcript. Each route sends back only what it uses:

- A Chat Completions route sends it as the call's `extra_content` in its stored form, leaving out Anthropic's and Bedrock's thinking blocks and the Responses reasoning items.
- `createVertexGeminiStreamingProvider` sends a Google thought signature back as the part's `thoughtSignature`.
- Anthropic's route sends only its own thinking blocks.
- The Bedrock route sends only its own thinking blocks.
- The Responses route sends only its own items: its reasoning items, and the whole turn as the API returned it when tool search or a built-in tool such as web search ran in that turn.

The example's test replays the call above on the Chat Completions, Anthropic and Responses routes and checks each.

**`argumentsError`** is set by the provider when the model's argument text is not one JSON object, for example a long write call with an unescaped quote in it. `arguments` is then `{}`. It is absent on every well-formed call, and you do not set it yourself.

The runtime does not run such a call. The model gets a tool error that names the parse problem and asks it to re-send the call with its arguments as one JSON object, so it can repair the call instead of the tool running with empty arguments.

<details><summary>Source</summary>

The types: `packages/core/src/types.ts:164-207`. How each route sends a tool turn: `packages/core/src/models.ts:8072-8141` (Chat Completions), `packages/core/src/models.ts:8250-8313` (Responses), `packages/core/src/models.ts:5714-5740`, `packages/core/src/models.ts:5762-5787` (Anthropic). What `providerMetadata` each route fills in and sends back: `packages/core/src/models.ts:1325-1327`, `packages/core/src/models.ts:8173-8187` (Chat Completions), `packages/core/src/models.ts:6009-6016`, `packages/core/src/models.ts:6156-6166` (Anthropic), `packages/core/src/models.ts:8592-8603`, `packages/core/src/models.ts:8712-8722`, `packages/core/src/models.ts:8619-8629`, `packages/core/src/models.ts:8679-8706` (Responses), `packages/core/src/vertex-gemini-stream.ts:554-564`, `packages/core/src/vertex-gemini-stream.ts:719-728`, `packages/core/src/bedrock-converse-answer.ts:140-147`, `packages/core/src/bedrock-converse.ts:363-367`. The Bedrock thinking blocks are kept out of `extra_content` by `packages/core/src/models.test.ts:1173-1188`.

</details>

### Content parts

A content part is a `TextPart`, a `BinaryPart`, an `EventPart` or a `SearchResultPart`. Each has a `type`, and may have a `mimeType` and `metadata`.

<!-- fields: TextPart -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `type` | `"text"` | Yes | — | Always `"text"`. |
| `text` | `string` | Yes | — | The text itself. |
| `mimeType` | `string` | No | — | The media type of the content, such as `image/png` or `audio/wav`. Set it whenever you set `data`: providers send it with the bytes, and not every provider can guess a missing one. |
| `metadata` | `JsonObject` | No | — | Free-form JSON kept with the part. The built-in providers do not send it to the model. |

<!-- /fields -->

<!-- fields: BinaryPart -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `type` | `"image"` \| `"audio"` \| `"video"` \| `"file"` | Yes | — | The modality of the content: `"image"`, `"audio"`, `"video"` or `"file"`. |
| `data` | `string` | No | — | The content as a base64 string (no `data:` prefix). Set this or `url`. |
| `url` | `string` | No | — | A URL the provider fetches the content from. Set this or `data`; when both are set, which one is sent depends on the provider. |
| `imageDetail` | `"auto"` \| `"low"` \| `"high"` \| `"original"` | No | — | Requested analysis fidelity for image parts. Ignored for non-image modalities. |
| `filename` | `string` | No | — | The file's name, for `file` parts. Sent as OpenAI's `filename` and Anthropic's document `title`; when absent, providers that need a name derive one from `mimeType` (for example `file.pdf`). |
| `providerFileId` | `string` | No | — | The id of a file already uploaded to the model provider's own Files API, for `image` and `file` parts. Set it instead of `data` and `url`. Only `AnthropicMessagesProvider` accepts it (as a `file` source, see `AnthropicFiles`); any other provider refuses a part that carries it with a `ProviderFileReferenceError`. Treat the id as a server-side reference: an uploaded file is readable by every key in its workspace. Only server code sets it: serve and Studio refuse a request whose content parts carry `providerFileId` with a 400 `provider_file_id_not_allowed`, and `findProviderFileReference` finds one in any value. |
| `citations` | `{ enabled: boolean }` | No | — | For `file` parts sent as an Anthropic document: `{ enabled: true }` lets the model cite the document and `{ enabled: false }` turns citations off for it. Unset, the provider's `citations` option decides. |
| `context` | `string` | No | — | For `file` parts sent as an Anthropic document: context the model sees but cannot cite. |
| `mimeType` | `string` | No | — | The media type of the content, such as `image/png` or `audio/wav`. Set it whenever you set `data`: providers send it with the bytes, and not every provider can guess a missing one. |
| `metadata` | `JsonObject` | No | — | Free-form JSON kept with the part. The built-in providers do not send it to the model. |

<!-- /fields -->

<!-- fields: EventPart -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `type` | `"event"` | Yes | — | Always `"event"`. |
| `name` | `string` | Yes | — | The event name. The runtime treats a part with a blank name as empty content. |
| `payload` | `JsonObject` | Yes | — | The event's data as a JSON object. |
| `mimeType` | `string` | No | — | The media type of the content, such as `image/png` or `audio/wav`. Set it whenever you set `data`: providers send it with the bytes, and not every provider can guess a missing one. |
| `metadata` | `JsonObject` | No | — | Free-form JSON kept with the part. The built-in providers do not send it to the model. |

<!-- /fields -->

<!-- fields: SearchResultPart -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `type` | `"search_result"` | Yes | — | The part type, `"search_result"`. |
| `source` | `string` | Yes | — | Where the result came from, such as a URL or document id. |
| `title` | `string` | Yes | — | The result's title. |
| `content` | `{ type: "text"; text: string }[]` | Yes | — | The result's text blocks. |
| `citations` | `{ enabled: boolean }` | No | — | `{ enabled: true }` lets the model cite this result. Unset, the provider's `citations` option decides. |
| `mimeType` | `string` | No | — | The media type of the content, such as `image/png` or `audio/wav`. Set it whenever you set `data`: providers send it with the bytes, and not every provider can guess a missing one. |
| `metadata` | `JsonObject` | No | — | Free-form JSON kept with the part. The built-in providers do not send it to the model. |

<!-- /fields -->

- **`type`** says what the part is: `text`, `image`, `audio`, `video`, `file`, `event` or `search_result`.
- **`text`** is a text part's text.
- **`url`** or **`data`** carries a binary part: a URL the vendor fetches, or the bytes as base64. With `data`, set **`mimeType`**, such as `image/png`: an image sent as data goes out as a `data:` URL built from it.
- **`imageDetail`** asks for a level of detail on an image: `auto`, `low`, `high` or `original`. [Image detail](#image-detail) says which routes send it.
- **`name`** and **`payload`** describe an event part, a structured signal such as a button press.
- **`metadata`** is for your own records, and no route sends it.
- **Audio parts and a runtime `speechProvider`**: the runtime transcribes consecutive inline audio parts of one media type as one recording, so two voice notes side by side become one transcript. Set the runtime's `audioPartTranscription: "part"` to keep them apart ([Runtime options](runtime-and-context-options.md#model-routes-and-voice-input-routepolicystore-and-speechprovider)).

`messageToText(message)` renders any message as plain text. It shows how a part reads where a route cannot send it as a part:

<!-- include: examples/docs/components/messages-and-multimodal/options/ContentPart/to-text.ts#L4-L15 -->
```ts
import { messageToText, type ContentPart } from "@omega/core";

export async function main(): Promise<string> {
  const parts: ContentPart[] = [
    { type: "text", text: "Here is what happened:" }, // (1)
    { type: "event", name: "button_clicked", payload: { id: "export" } }, // (2)
    { type: "image", url: "https://example.com/screen.png" }, // (3)
    { type: "file", mimeType: "application/pdf", data: "JVBERi0xLjQ=" }, // (4)
    { type: "audio", mimeType: "audio/wav", data: "UklGRg==", metadata: { seconds: 3 } } // (5)
  ];
  return messageToText({ role: "user", content: parts });
}
```

<!-- annotations -->
1. `Here is what happened:`
2. `button_clicked: {"id":"export"}`
3. The URL.
4. `[file:application/pdf]`: data does not appear in the text.
5. `[audio:audio/wav]`. `metadata` is not rendered.

<details><summary>Source</summary>

`packages/core/src/types.ts:62-159`, `packages/core/src/models.ts:7591-7601`, `packages/core/src/models.ts:7753-7763`.

</details>

## Roles

Each vendor route sends the roles in its own shape. Pass earlier turns in `history`, and the new turn in `input`:

<!-- include: examples/docs/components/messages-and-multimodal/history.ts#L3-L17 -->
```ts
import { runAgent, type Message } from "@omega/core";

export async function main(model = "openai:gpt-4o-mini") {
  const history: Message[] = [
    { role: "developer", content: "The customer is on the Pro plan." }, // (1)
    { role: "user", content: "My export failed." },
    { role: "assistant", content: "Which format were you exporting to?" } // (2)
  ];
  const result = await runAgent(
    { name: "Support", instructions: "Help with account problems.", model },
    { input: "CSV, about 2 GB.", history } // (3)
  );
  console.log(result.content);
  return result;
}
```

<!-- annotations -->
1. Guidance that is not the user's words. Every route sends it with the system prompt.
2. An earlier answer, sent as the assistant's.
3. `history` goes between the system prompt and the new turn.

Against recorded replies, it prints the answer. The rest shows the messages each wire carried, in order:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/history-output.ts -->
```text
Pro exports over 1 GB run in the background; check your email for the file.
openai instructions: "Help with account problems.\n\nThe customer is on the Pro plan."
openai input:        user: My export failed.
openai input:        assistant: Which format were you exporting to?
openai input:        user: CSV, about 2 GB.
Pro exports over 1 GB run in the background; check your email for the file.
gemini messages:     system: Help with account problems.
gemini messages:     system: The customer is on the Pro plan.
gemini messages:     user: My export failed.
gemini messages:     assistant: Which format were you exporting to?
gemini messages:     user: CSV, about 2 GB.
```

- **`system`** and **`developer`** go into the Responses API's `instructions`, Anthropic's top-level `system`, or Chat Completions `system` messages. The agent's `instructions` come first. On Anthropic's API, default prompt caching marks the `system` block with `cache_control: { type: "ephemeral", ttl: "1h" }`, or with no `ttl` under a hard spend budget.
- **`user`** and **`assistant`** keep their roles on every route.
- **`tool`** carries a tool's result, paired with its call ([`Message`](#message)).

<details><summary>Source</summary>

`packages/core/src/models.ts:8234-8249`, `packages/core/src/models.ts:5710-5713`, `packages/core/src/models.ts:5793`, `packages/core/src/models.ts:8087`, `packages/core/src/models.ts:8142-8150`. The cache marker and its default `ttl`: `packages/core/src/models.ts:5267-5271`, `packages/core/src/models.ts:4669-4672`.

</details>

## Read the transcript

A run's `messages` is its transcript as `Message` objects: the system message, the user's turn, each tool turn and the answer. Pass it back as `history` to carry the conversation into the next run:

<!-- include: examples/docs/components/messages-and-multimodal/transcript.ts#L3-L24 -->
```ts
import { runAgent, tool, type Message } from "@omega/core";

const lookUpOrder = tool({
  name: "look_up_order",
  description: "The status of an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const support = {
  name: "Support",
  instructions: "Look up orders and answer briefly.",
  model: "openai:gpt-4o-mini",
  tools: [lookUpOrder]
};

export async function main() {
  const first = await runAgent(support, "Where is order A-1001?");
  const history: Message[] = first.messages.filter((message) => message.role !== "system"); // (1)
  const second = await runAgent(support, { input: "Has it left the warehouse?", history }); // (2)
  return { first, second };
}
```

<!-- annotations -->
1. Drop the system message. Every run rebuilds it from the agent's `instructions`, so a history that keeps it sends them twice.
2. The earlier turns, tool turns included, go between the new system message and the new input.

The first run's transcript, from recorded OpenAI replies:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/transcript-output.ts -->
```text
system     Look up orders and answer briefly.
user       Where is order A-1001?
assistant  toolCalls: look_up_order {"orderId":"A-1001"} (id call_01)
tool       look_up_order, toolCallId call_01: {"orderId":"A-1001","status":"shipped"}
assistant  Order A-1001 has shipped.
```

The test checks that the second run sends the tool turn back to OpenAI as a `function_call` item and its `function_call_output`. To keep long conversations within the model's context, see [Short-term memory](short-term-memory.md#long-conversations). `estimateContextTokens(messages)` and `estimateMessageTokens(message)` give a rough token count for that: by default 4 characters per token plus 4 tokens per message, not the vendor's tokenizer.

<details><summary>Source</summary>

The transcript starts with one system message built from the instructions, then `history`, then the input: `packages/core/src/runtime.ts:11159-11163`. It is returned as `messages`: `packages/core/src/runtime.ts:10228`. The Responses API route joins every system message into `instructions`: `packages/core/src/models.ts:8241-8249`, `packages/core/src/models.ts:8326`. The token estimate: `packages/core/src/context-budget.ts:37-52`.

</details>

## How each vendor receives your parts

The same parts reach each vendor route in that vendor's format, or are refused before the call. The table below comes from sending each of these parts, after a text question, to each route's recorded reply:

<!-- include: examples/docs/components/messages-and-multimodal/wire-parts.ts#L12-L17 -->
```ts
export const PARTS: readonly (readonly [string, ContentPart])[] = [
  ["image url, detail high", { type: "image", url: "https://example.com/c.png", imageDetail: "high" }],
  ["image data", { type: "image", mimeType: "image/png", data: PNG }],
  ["file data", { type: "file", mimeType: "application/pdf", data: "JVBERi0xLjQ=" }],
  ["audio data", { type: "audio", mimeType: "audio/wav", data: "UklGRg==" }]
];
```

<!-- verified-by: examples/docs/components/messages-and-multimodal/wire-parts.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/wire-parts.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/wire-parts.ts -->
```text
openai:gpt-4o-mini
  image url, detail high  input_image image_url=https://example.com/c.png detail=high
  image data              input_image image_url=data:image/png;base6...
  file data               input_file filename=file.pdf file_data=data:application/pdf...
  audio data              refused before the call: the provider does not support audio
anthropic:claude-sonnet-4-6
  image url, detail high  image type=url url=https://example.com/c.png
  image data              image type=base64 media_type=image/png data=iVBORw0KGgoAAAANSUhE...
  file data               document type=base64 media_type=application/pdf data=JVBERi0xLjQ= enabled=true
  audio data              refused before the call: the provider does not support audio
google:gemini-3.5-flash
  image url, detail high  image_url url=https://example.com/c.png
  image data              image_url url=data:image/png;base6...
  file data               image_url url=data:application/pdf...
  audio data              refused before the call: the provider does not support audio
```

- A provider declares the modalities it takes in `supports`. The OpenAI Responses and Anthropic providers take `text`, `image` and `file`. The Chat Completions provider takes `text` and `image`, and also a PDF `file` on Gemini's routes (`google:`, `gemini:`, Vertex AI), which it sends as an `image_url` data URL, and on OpenRouter (`openrouter:`), which it sends as a `file` part. Of the built-in providers only Vertex AI's native one takes `audio`; none takes `video` or `event`.
- A request with a part the provider does not take is refused before it is sent: `Model provider <id> does not support required modalities: <list>.`
- Anthropic's provider sends a file part as a `document` block: a PDF as base64 or by URL, a `text/*` file as its text, with `citations: { enabled: true }` unless citations are off ([Citations and search results](#citations-and-search-results)). It refuses any other file type before the call.
- The OpenAI Responses provider sends a file part's `data` as a `data:` URL with a `filename`: the part's own, or `file.<ext>` from its MIME type.

An agent's `modalities` list (`["text"]` by default) only declares what it handles, and the agent contract warns when the provider lacks one. The parts decide what is sent or refused, and a [`modelRouter`](models-and-providers.md#modelrouter) skips a route that cannot take one.

<details><summary>Source</summary>

What each provider supports: `packages/core/src/models.ts:1119-1122`, `packages/core/src/models.ts:2346-2347`, `packages/core/src/models.ts:4465-4466`. The refusal: `packages/core/src/runtime.ts:10494-10497`, `packages/core/src/models.ts:7603-7623`. Anthropic's file parts: `packages/core/src/models.ts:5856-5889`. OpenAI's: `packages/core/src/models.ts:8391-8404`. The agent's modalities: `packages/core/src/types.ts:1137-1143`, `packages/core/src/runtime.ts:5419`, `packages/core/src/agent-contract.ts:980-1005`.

</details>

## Files

Upload a file to Anthropic's Files API once (see [Anthropic](../integrations/models/anthropic.md)), then refer to it by id in as many messages as you like. `createAnthropicFiles(provider)` returns a client that uses the provider's base URL, credential, headers, deadlines and one rotate-and-retry on a `401`. Put the returned id in a part's `providerFileId`, with no `data` or `url`:

<!-- include: examples/docs/integrations/models/im1/anthropic-files.ts#L1-L21 -->
```ts
import { AnthropicMessagesProvider, createAnthropicFiles, runAgent } from "@omega/core";
import { readFile } from "node:fs/promises";

export async function main(path: string, fetchImpl?: typeof fetch) {
  const claude = new AnthropicMessagesProvider({
    id: "claude-files",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? "",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
  });
  const file = await createAnthropicFiles(claude).upload({ data: await readFile(path), filename: "report.pdf", mimeType: "application/pdf" }); // (1)
  return runAgent(
    { name: "Reader", instructions: "Answer from the document.", model: claude.id },
    [
      { type: "text", text: "Summarize the report." },
      { type: "file", mimeType: "application/pdf", filename: "Report", providerFileId: file.id } // (2)
    ],
    { providers: [claude] }
  );
}
```

<!-- annotations -->
1. `upload` sends a multipart `POST /v1/files` and returns the file with its `id`. It takes `data` (bytes or a `Blob`) or a `stream`, which is read fully before it is sent so a retry can resend it.
2. An image part with `providerFileId` is sent as an `image` block with a `file` source. A `file` part with it is sent as a `document` block with a `file` source and a `title` from `filename`, for a PDF or a `text/plain` file.

The client also has `list({ limit, page, ids })`, `get(id)`, `delete(id)` and `download(id)`. The Files API takes no beta header, and a list pages with `page` and `nextPage`, not `before_id` and `after_id`. `download` works only for a file the API marks `downloadable`, which means one a skill or the code execution tool created; an uploaded file is refused before the request. A failed call throws an `AnthropicFilesError` with the `status` and the API's `errorType` and no request or response text.

Uploaded files belong to the workspace, not to an end user: every key in the workspace can read them. Keep the mapping from your users to file ids on your server, and do not take a file id from a user. Serve and Studio refuse a request whose content parts carry `providerFileId`.

Any other provider refuses a part that has `providerFileId` and no `data` or `url` with a `ProviderFileReferenceError` that names it. Claude on Vertex AI has no Files API and refuses it too. A hard spend budget counts an image by file id at 4,784 tokens; for a document by file id Omega cannot read the size, so only the id counts, and the call's actual usage is charged after it. See [Files API](https://platform.claude.com/docs/en/build-with-claude/files).

## Citations and search results

Anthropic can cite the documents and search results it answers from. On Anthropic's API the provider's `citations` option is on by default: each `file` part sent as a document, and each `search_result` part, goes out with `citations: { enabled: true }`. Set `citations: false` on the provider to send none, or set `citations` on a single part to override the option for it. A `file` part can also carry `context` that the model reads but cannot cite.

A `search_result` part is a retrieval hit: a `source`, a `title` and text blocks. Pass it in a user message, or return it from a tool with `context.emitMedia`. The tool lists `"search_result"` in its `resultMedia` annotation, and a route that cannot carry the block does not offer the tool. A provider other than Anthropic's receives the result's text.

<!-- include: examples/docs/components/messages-and-multimodal/citations.ts#L3-L34 -->
```ts
import { runAgent, tool } from "@omega/core";

const hit = {
  type: "search_result" as const,
  source: "https://example.com/refunds",
  title: "Refund policy",
  content: [{ type: "text" as const, text: "Refunds are paid within 14 days." }]
};

export const lookup = tool({
  name: "lookup",
  description: "Search the help center.",
  annotations: { readOnly: true, resultMedia: ["search_result"] }, // (1)
  execute: (_input, context) => {
    context.emitMedia?.([hit]); // (2)
    return { found: 1 };
  }
});

export async function main(model = "anthropic:claude-sonnet-4-6") {
  const result = await runAgent(
    { name: "Support", instructions: "Answer from the search results.", model, tools: [lookup] },
    [
      { type: "text", text: "How long do refunds take?" },
      hit // (3)
    ]
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
```

<!-- annotations -->
1. The tool declares that its result carries a `search_result`.
2. The block joins the tool's result.
3. The same part in a user message.

Against two recorded Anthropic replies, the script prints the answer and the block as sent in each place:

<!-- verified-by: examples/docs/components/messages-and-multimodal/citations.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/citations-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/citations-output.ts -->
```text
answer: About 14 days.
search_result in the user message:
{
  "type": "search_result",
  "source": "https://example.com/refunds",
  "title": "Refund policy",
  "content": [
    {
      "type": "text",
      "text": "Refunds are paid within 14 days."
    }
  ],
  "citations": {
    "enabled": true
  }
}
search_result in the tool result:
{
  "type": "search_result",
  "source": "https://example.com/refunds",
  "title": "Refund policy",
  "content": [
    {
      "type": "text",
      "text": "Refunds are paid within 14 days."
    }
  ],
  "citations": {
    "enabled": true
  }
}
```

The reply reports each located citation in `response.metadata.citations`, next to the `{ url, title }` entries that web search adds. A located citation has a `type` (`char_location`, `page_location`, `content_block_location` or `search_result_location`), `citedText`, and `start` and `end` (the character, page or block range), with `documentIndex`, `documentTitle`, `source`, `title` and `searchResultIndex` when the reply gives them. Streaming reports the same list. A turn that holds a cited text block goes back on the next request as the API returned it, with its citations.

A request cannot mix citations on and off: parts that set both values, such as a document with `citations: { enabled: true }` beside one with `{ enabled: false }`, throw a `TypeError`.

## Image detail

`imageDetail` on an image part asks for a level of detail: `auto`, `low`, `high` or `original`. Each route decides whether to send it. This table comes from sending one image with each setting through each route:

<!-- include: examples/docs/components/messages-and-multimodal/image-detail.ts#L15-L38 -->
```ts
const vision = (imageDetailPolicy?: "standard" | "original") =>
  chatCompletionsModel({
    id: "vision",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-vl-7b-instruct",
    ...(imageDetailPolicy !== undefined ? { imageDetailPolicy } : {})
  });

export const ROUTES: readonly (readonly [string, () => ModelProvider | string])[] = [
  ["openai:gpt-4o-mini", () => "openai:gpt-4o-mini"],
  [
    "structuredResponsesModel, supportsOriginalImageDetail: true",
    () => structuredResponsesModel({
      id: "responses",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      supportsOriginalImageDetail: true
    })
  ],
  ["chatCompletionsModel", () => vision()],
  ['chatCompletionsModel, imageDetailPolicy: "standard"', () => vision("standard")],
  ['chatCompletionsModel, imageDetailPolicy: "original"', () => vision("original")],
  ["anthropic:claude-sonnet-4-6", () => "anthropic:claude-sonnet-4-6"]
];
```

<!-- verified-by: examples/docs/components/messages-and-multimodal/image-detail.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/image-detail.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/image-detail.ts -->
```text
imageDetail:                                                  (unset)   high      original
openai:gpt-4o-mini                                            none      high      auto
structuredResponsesModel, supportsOriginalImageDetail: true   none      high      original
chatCompletionsModel                                          none      none      none
chatCompletionsModel, imageDetailPolicy: "standard"           none      high      auto
chatCompletionsModel, imageDetailPolicy: "original"           none      high      original
anthropic:claude-sonnet-4-6                                   none      none      none
```

- The Responses API sends the level you set as `detail`, and nothing when you set none. `original` goes out as `auto` unless the route supports it: the `openai:` prefix decides from the model name, and `structuredResponsesModel` from `supportsOriginalImageDetail`. An image a tool returns is sent with a level, `auto` when the part sets none.
- A Chat Completions route sends nothing unless its provider sets `imageDetailPolicy` ([Model provider options](models-and-providers-options.md#images)).
- Anthropic's route does not send it.

<details><summary>Source</summary>

`packages/core/src/models.ts:8331-8355`, `packages/core/src/models.ts:8381-8390`, `packages/core/src/models.ts:8357-8364`, `packages/core/src/models.ts:7902-7909`, `packages/core/src/models.ts:7206`, `packages/core/src/model-registry/transport-flags.ts:82-88`.

</details>

## Media in tool results

A tool can hand the model an image, such as a screenshot or a chart. Call `context.emitMedia(parts)` in `execute`, and the runtime sends the parts back with the tool's result:

<!-- include: examples/docs/components/messages-and-multimodal/tool-media.ts#L3-L26 -->
```ts
import { runAgent, tool } from "@omega/core";

export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

export const viewChart = tool({
  name: "view_chart",
  description: "Show today's sales chart.",
  annotations: { resultMedia: ["image"] }, // (1)
  execute: (_input, context) => {
    const chart = { type: "image" as const, mimeType: "image/png", data: PNG };
    const delivery = context.emitMedia?.([chart]); // (2)
    return { shown: delivery?.accepted === true }; // (3)
  }
});

export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Analyst", instructions: "Look at the chart, then answer.", model, tools: [viewChart] },
    "Did sales go up today?"
  );
  console.log(result.content);
  return result;
}
```

<!-- annotations -->
1. The tool is useful only if the model can see its image. On a route that cannot carry one, the tool is not offered.
2. Returns `{ accepted: true }`, or `{ accepted: false, reason, message }` when the image cannot be delivered.
3. Say in the result whether the image went through; the model reads this.

Against two recorded OpenAI replies, it prints the answer, then what the tool result carried:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/messages-and-multimodal/tool-media-output.ts -->
```text
Yes, up 12%.
tool returned: {"shown":true}, media: 1 image
sent to the model: input_text {"shown":true}
sent to the model: input_image data:image/png;base64,iVBORw0KGg...
```

The model receives the tool's JSON result, followed by the image:

- The Responses and Anthropic providers carry an image inside the tool result.
- A Chat Completions route carries it only with `toolResultImageBridge: "user-message"`, which sends it in a user message after the tool results. `createProviderFromModel` turns the bridge on for the cloud routes whose models read images: `google:` and `gemini:` Gemini models, xAI's Grok 4 and vision models, and OpenRouter's multimodal OpenAI, Claude, Gemini and Grok models. Gemini on Vertex AI has it too.
- Any other route gets a text placeholder instead, such as `[image:image/png omitted: unsupported transport]`.

A run keeps at most 16 media parts from its tools in the model's view, and 16 MiB of them; the runtime's `toolMediaBudget` option changes both. Past that, `emitMedia` returns `accepted: false`, unless older media from a tool annotated `resultMediaRetention: "recent"`, such as the [computer tools](../integrations/tools/computer-use.md#long-tasks-the-screenshots-in-the-models-view), can make room: the oldest of it leaves the model's view, replaced by a text placeholder, and the new media is admitted.

<details><summary>Source</summary>

`emitMedia` and the per-run budget: `packages/core/src/types.ts:1763-1772`, `packages/core/src/tools.ts:59-73`, `packages/core/src/tools.ts:343-453`, `packages/core/src/runtime.ts:1730-1739`, `packages/core/src/runtime.ts:3875-3876`. Eviction of `"recent"` media: `packages/core/src/types.ts:2013-2022`, `packages/core/src/tool-media-window.ts:57-89`, `packages/core/src/tool-media-window.ts:152-171`; media an `afterTool` middleware returns takes its call's place: `packages/core/src/runtime.ts:8494`, `packages/core/src/tool-media-window.ts:92-151`. The media joins the tool message: `packages/core/src/runtime.ts:8645-8653`. Which providers carry it, and the placeholder: `packages/core/src/model-provider-media.ts:10-109`. The cloud routes that get the image bridge: `packages/core/src/model-registry/transport-flags.ts:146-168`. Tools hidden from a route that cannot carry their media: `packages/core/src/runtime.ts:4814-4818`.

</details>

## How it behaves under failure

| What happened | What you get |
| --- | --- |
| A part the provider does not take (audio, video or an event on any built-in provider, or a file on a Chat Completions route other than Gemini's and OpenRouter's) | `Model provider <id> does not support required modalities: <list>.`, before the call |
| A tool emits an image the route cannot carry | `emitMedia` returns `accepted: false` with reason `provider_unsupported`, and the tool result's `metadata.mediaAdmissionOmissionReason` says so |
| A tool annotated `resultMedia: ["image"]` delivers no image | A failed tool result: `Tool required result media was not delivered: image.` The model sees the failure |
| Tools emit more than the run's `toolMediaBudget` (16 parts or 16 MiB by default), and no `resultMediaRetention: "recent"` media can make room | `emitMedia` returns `accepted: false` with reason `budget_exceeded` |
| A file part of a type Anthropic cannot take (not a PDF or `text/*`) | `AnthropicMessagesProvider cannot send a file part of type <mime>`, before the call |

<details><summary>Source</summary>

`packages/core/src/runtime.ts:10494-10497`, `packages/core/src/models.ts:1119-1122`, `packages/core/src/tools.ts:738-772`, `packages/core/src/tools.ts:879-889`, `packages/core/src/tools.ts:343-453`, `packages/core/src/models.ts:5856-5889`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - No built-in provider takes audio, video or event parts: a request with one is refused.
> - Anthropic's provider takes only PDF and `text/*` file parts.
> - A Chat Completions route takes a file part only as a PDF, and only on Gemini's routes and OpenRouter; it sends a tool's image only with `toolResultImageBridge`.
> - Anthropic's route does not send `imageDetail`.
> - Under a spend budget in its default `block` mode, the Responses API provider counts each image as an upper bound on its tokens, up to 73,800 when it cannot read the image's size. Anthropic's provider refuses a PDF given by URL, counts an inline PDF as 10,784 tokens per page, and counts an image given by URL as 4,784 tokens.

## Related

<!-- cards cols=2 -->
- [Send images and files](../how-to/models/send-images-and-files.md): the task, step by step.
- [Tools](tools.md): define the tools that return media.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Streaming](streaming.md): live text and publication after runtime checks.
- [Model provider options](models-and-providers-options.md): image options of each provider.
- [Short-term memory](short-term-memory.md): carry a conversation across runs.
<!-- /cards -->
