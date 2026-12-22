# Scripted and echo models
<!-- page: type=integration status=ready evidence=ci vendor=omega package=@omega/core import=@omega/core applies-to=sdk live=no-service -->

Run an agent with no key and no network: the built-in echo provider answers every call, and `scriptedModel` from `@omega/core/testing` plays back the replies a test needs. Use them for tests, examples and first runs, where the model's words do not matter or must be exact.

## When to use

- **Unit tests and CI with no key and no network.** A scripted provider replies exactly as you script it, so a test can assert on the result and on every request. [Script the model](#script-the-model).
- **Testing a tool flow.** Script a tool call, then the answer, and check that the agent ran the tool with the right arguments. [Script the model](#script-the-model).
- **A first run, or an example that must work anywhere.** An agent with no `model` runs on echo. [Minimal example](#minimal-example).
- **Checking spend budgets and output caps.** Echo is free and honours `maxOutputTokens`. [What echo does](#what-echo-does).

## When not to use

- **Judging how good an answer is.** Echo and a script do not think. Run a real model: [Ollama](ollama.md#run-it-on-your-machine) runs one on your machine for free.
- **Checking a vendor's wire format.** A scripted provider skips HTTP entirely. Each provider's page tests its route against a stand-in server, such as [OpenAI-compatible endpoints](openai-compatible.md#what-the-server-receives).
- **Streaming, with echo.** Echo has no `stream()`. In `auto` mode without an output-stage check or active final-answer verifier, callbacks receive its reply as one synthetic delta. Either check replaces provider events with the publication projection ([Publication after checks](../../components/streaming.md#publication-after-checks)). To test stream callbacks, use [`scriptedModel` with `stream: true`](../../reference/core/testing.md#scriptedmodel). To see how a real model chunks its answer, run one: [Ollama](ollama.md#run-it-on-your-machine).

## At a glance

Each echo cell below is backed by a test ([how the matrix is built](index.md#how-this-matrix-is-built)). A scripted model supports the modalities you pass in `supports`, and the replies you script.

The matrix's callback behavior assumes `auto` mode without an output-stage check or active final-answer verifier. Either check publishes the publication projection without synthetic flags; `streaming: "off"` emits nothing ([Publication after checks](../../components/streaming.md#publication-after-checks)).

<!-- provider-matrix: glance echo -->

<!-- table: matrix -->
| Capability | `echoModel()` |
| --- | --- |
| Text | yes |
| Image input | no — text only: refused before the call |
| File input | no — text only: refused before the call |
| Tool calls | no — echo never calls a tool |
| Images from tools | no |
| Streaming | no — no `stream()`: stream callbacks get the whole answer as one synthetic delta after the call ([streaming](../../components/streaming.md#which-providers-stream)) |
| Usage | no — reports no usage |
| Output cap | yes — cuts the reply to the cap |
| Temperature | — |
| Billing | free |

<!-- /provider-matrix -->

- **Echo:** `EchoModelProvider`, id `echo`, registered in every app unless you pass your own `ProviderRegistry`. `echoModel(id)` returns it under another id.
- **Scripted:** `scriptedModel({ id, turns })` from `@omega/core/testing`, a `ModelProvider` whose `generate` returns the next scripted turn and records the request.
- **Key:** none. Neither sends a request.
- **Reference:** [provider matrix](index.md), [`ModelProvider` fields](../../components/models-and-providers-options.md#modelprovider).

| You want | Use |
| --- | --- |
| An agent that runs with no setup, words unimportant | echo |
| A test of the tool loop, handoffs or what the model was shown | `scriptedModel` |
| A test of a vendor's provider code, headers and wire format | wire replay: see [Testing](../../production/testing.md) |
| A test of your own HTTP model endpoint | a local server: see [Testing](../../production/testing.md) |

## Set up

<!-- steps -->
### Nothing to install

Both come with `@omega/core`. Echo is registered in every app; `scriptedModel` is in the Node-only subpath `@omega/core/testing`.

### Pick the model id

An agent with no `model` runs on echo. To run an agent that names a vendor model on a stand-in instead, register the stand-in under that id: `echoModel("openai:gpt-4o-mini")`, or `scriptedModel({ id: "openai:gpt-4o-mini", turns })`.
<!-- /steps -->

## Minimal example

<!-- include: examples/docs/integrations/models/im1/echo.ts#L1-L12 -->
```ts
import { runAgent } from "@omega/core";

export async function main() {
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence." }, // (1)
    "What is the capital of Portugal?"
  );
  console.log(result.content); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. No `model`: the agent runs on `echo`, which every app registers.
2. Echo answers with `Echo: ` and the last user message.

<!-- verified-by: examples/docs/integrations/models/im1/scripted-and-echo.test.ts -->
```bash
node --import tsx examples/docs/integrations/models/im1/echo.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/models/im1/echo.ts -->
```text
Echo: What is the capital of Portugal?
```

> [!NOTE]
> Tested in CI: the test runs this file as it is, with no stand-in behind it.

## What echo does

- **It answers** `Echo: <the text of the last user message>`, and does not call a tool, so a run on echo ends after one call.
- **It takes text only.** A request with an image or a file is refused before the call: `Model provider echo does not support required modalities: image.`
- **It honours an output cap.** Under a spend budget, or any request with `maxOutputTokens`, the reply is cut to that many tokens, counting four characters (code points) to a token, the ratio Omega's own token estimates use. A cap of 3 keeps `Echo: What i`.
- **It is free.** Its `billing` is `free`, so a spend budget prices its calls at zero and needs no price table.
- **It has no `stream()`**. In `auto` mode without an output-stage check or active final-answer verifier, callbacks receive `started`, a whole-reply synthetic `delta`, then `completed`. Either check publishes only the publication projection, without synthetic flags ([Publication after checks](../../components/streaming.md#publication-after-checks)).
- **It reports no usage** of its own.

<details><summary>Source</summary>

`EchoModelProvider`: `packages/core/src/models.ts:580-621`. The cut: `packages/core/src/models.ts:979-989`. `echoModel`: `packages/core/src/framework.ts:4335-4352`. An agent's model defaults to `echo`: `packages/core/src/framework.ts:3295`. Every app registers echo first: `packages/core/src/framework.ts:5501-5513`. The modality refusal: `packages/core/src/runtime.ts:10492-10495`.

</details>

## Script the model

`scriptedModel` returns the turns you give it, in order, and records a snapshot of every request the runtime sends it. This one drives a tool call:

<!-- include: examples/docs/integrations/models/im1/scripted.ts#L1-L32 -->
```ts
import { messageToText, runAgent, tool } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

const add = tool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { a: "number", b: "number" },
  execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
});

export async function main() {
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "call_1", name: "add", arguments: { a: 27, b: 15 } }] }, // (1)
      "27 + 15 = 42." // (2)
    ]
  });
  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: model.id, tools: [add] }, // (3)
    "What is 27 + 15?",
    { providers: [model] }
  );
  const seen = model.requests.map((request, n) => {
    return `call ${n + 1} saw: ${messageToText(request.messages.at(-1))}`; // (4)
  });
  return { answer: result.content, seen }; // (5)
}

if (process.argv[1] === import.meta.filename) {
  const { answer, seen } = await main();
  console.log([...seen, `answer: ${answer}`].join("\n"));
}
```

<!-- annotations -->
1. One turn per model call. The first asks for the `add` tool; the runtime runs it and sends the result back on the second call.
2. A string is short for `{ content }`. A run that asks for more calls than you scripted fails with the call number, so a looping agent fails the test instead of hanging it.
3. The id agents name in `model`: `scripted` unless you pass `id`.
4. `model.requests` holds a snapshot of each request: what the model saw on that call. Each call gets its own copy of the message list.
5. What the model saw on each call, and the answer.

<!-- verified-by: examples/docs/integrations/models/im1/scripted-and-echo.test.ts -->
```bash
node --import tsx examples/docs/integrations/models/im1/scripted.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/models/im1/scripted.ts -->
```text
call 1 saw: What is 27 + 15?
call 2 saw: {"sum":42}
answer: 27 + 15 = 42.
```

Turns can also be functions of the request or errors to throw, and `stream: true` adds a `stream()` (Options below, and the [Testing API](../../reference/core/testing.md#scriptedmodel)). [Testing](../../production/testing.md) shows it in tests.

## Options

### `echoModel`

`echoModel(id)` takes one argument:

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | `"echo"` | The id agents name in `model`. |

- **`id`** is the id the provider registers under. Omitted, it is `echo`, and the result is the `EchoModelProvider` itself. Any other id returns a provider with the same `supports`, `billing`, output-cap behaviour and budget estimate, so a spend budget treats it like echo.
- Registering it under a vendor's model string, such as `echoModel("openai:gpt-4o-mini")` in `providers`, replaces the provider `runAgent` would build from that string, so an agent's code runs as written with no key. [Test without a key](../../components/models-and-providers.md#test-without-a-key) shows it.

The test checks the id, the declarations a custom id keeps, and that echo has no `stream()`.

### `scriptedModel` from `@omega/core/testing`

`scriptedModel(options)`, imported from `@omega/core/testing`, takes:

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | `"scripted"` | The id agents name in `model`. |
| `turns` | array | required | One entry per model call: a reply object, a string, an `Error` to throw, or a function of the request. |
| `stream` | `boolean` | `false` | Adds a `stream()` that yields the reply as word deltas, tool calls and a completed event. |
| `streamDelayMs` | `number` | `0` | With `stream: true`, waits this many milliseconds before each word delta. |
| `supports` | modalities | `["text"]` | The modalities the provider accepts. |
| any other field | | | Copied onto the provider, for example `billing`. |

- **`turns`** answers call `n` with entry `n`. A string is shorthand for `{ content }`. An `Error` is thrown, to test a failing provider. A function `(request, { call }) => reply` can read the tool results the runtime has sent back. An empty list is refused when the provider is built.
- **`stream: true`** matters because the runtime prefers `stream()` whenever a provider has one: turn it on to test stream callbacks.
- **`streamDelayMs`** paces the word deltas so a demo shows the reply arriving. Tool calls and the completed event are not delayed, an aborted request stops the wait at once, and a negative or non-finite value is refused when the provider is built.
- **`supports`** decides what the runtime refuses before the call; add `"image"` to test image input.
- Other fields such as `billing: "free"` let a test run under a USD spend budget without a price table.

The returned provider records each request on `.requests` and counts calls on `.calls`.

<details><summary>Source</summary>

`echoModel` and the declarations it keeps: `packages/core/src/framework.ts:4335-4352`. `scriptedModel`: `packages/core/src/testing/scripted-model.ts:81-168`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Echo does not call a tool and takes text only, so it cannot test the tool loop or multimodal input. Use `scriptedModel`.
> - Echo cannot test incremental rendering. In `auto` mode without an output-stage check or active final-answer verifier, its whole reply arrives as one synthetic delta. Either check instead publishes the publication projection without synthetic flags ([Publication after checks](../../components/streaming.md#publication-after-checks)).
> - `scriptedModel` is exported from `@omega/core/testing`, not from the package root. The subpath is Node-only.
> - Neither stand-in tests a vendor's wire format, headers or errors. Use wire replay for those.

## Related

<!-- cards -->
- [Testing agents without a key](../../production/testing.md): every stand-in, and how to assert what the model was shown.
- [Models and providers](../../components/models-and-providers.md#test-without-a-key): echo as a stand-in for a vendor model.
- [Bring your own provider](bring-your-own-provider.md): the `ModelProvider` fields a scripted model implements.
- [Provider matrix](index.md): every route side by side.
<!-- /cards -->
