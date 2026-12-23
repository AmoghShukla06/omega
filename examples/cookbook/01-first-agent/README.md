# 01 · Your first agent
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/01-first-agent/index.test.mjs -->

Demonstrates: [Agents](../../../docs/public-docs/components/agents.md) · [Tools](../../../docs/public-docs/components/tools.md) · [Models and providers](../../../docs/public-docs/components/models-and-providers.md) · [The agent loop](../../../docs/public-docs/concepts/agent-loop.md)

You build a weather helper: one agent, one tool and one `runAgent` call. The model asks for the tool, the runtime runs it, and the model answers from the result.

A scripted model plays the LLM, so the recipe runs with no API key and no network. One environment variable moves the same agent onto a real model from any supported vendor, Vertex AI or a local server.

## When to use

- **You are new to Omega and want the smallest agent that calls a tool.** See [3. Run the agent](#3-run-the-agent).
- **You want to see what the model asks for and what the runtime runs.** See [1. A tool](#1-a-tool).
- **You want the same agent on a real model later, with no code change.** See [2. A model](#2-a-model).

## When not to use

- **Your tool takes arguments that need validation.** Start from [02 · Tool-calling agent](../02-tool-calling-agent/README.md).
- **You want a step-by-step lesson instead of a recipe.** Follow the [Quickstart](../../../docs/public-docs/get-started/quickstart.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/01-first-agent/index.test.mjs -->
```bash
node examples/cookbook/01-first-agent/index.mjs
```

<!-- output-of: node examples/cookbook/01-first-agent/index.mjs -->
```text
answer: In Lisbon today: sunny, 24 degrees.
tool get_weather ok=true -> {"city":"Lisbon","forecast":"sunny, 24 degrees"}
```
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/01-first-agent/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/01-first-agent/index.mjs
```

The live run refuses to make more than two model calls. A live model writes its own sentence, so the answer varies, and the run also prints the token usage the model reported. [Keyless and live](../README.md#keyless-and-live) lists every live setting.
<!-- /tabs -->

## How it works

### 1. A tool

<!-- include: examples/cookbook/01-first-agent/index.mjs#L10-L23 -->
```js
import { runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";

// 1. A tool: a name and a description the model reads, an input schema, and the code that runs.
//    `{ city: "string" }` is shorthand for a JSON Schema object with one required string property.
const FORECASTS = { lisbon: "sunny, 24 degrees", oslo: "light rain, 9 degrees" };

export const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }) => ({ city, forecast: FORECASTS[city.toLowerCase()] ?? "no forecast available" })
});
```

`tool()` expands the shorthand `{ city: "string" }` into `{ type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false }`. The model sees the tool's name, its description and that schema.

Before `execute` runs, the runtime checks the model's arguments against the schema. A call that fails the check never reaches your code: it comes back as a tool result with `ok: false` and an error the model can read. A body that throws is reported the same way. [02 · Tool-calling agent](../02-tool-calling-agent/README.md) shows a rejected call and the model's fix.

<details><summary>Source</summary>

`tool()` passes `inputSchema` through `jsonSchema()`, which expands the shorthand into an object schema with every key required and no other keys (`packages/core/src/framework.ts:3416-3422`, `packages/core/src/framework.ts:3476-3482`, `packages/core/src/framework.ts:5308-5337`). The registry validates the arguments before the body and returns `Invalid input for <tool>: …` with `ok: false` (`packages/core/src/tools.ts:631-665`). An error thrown by the body becomes `ok: false` with the error's message (`packages/core/src/tools.ts:941-971`).

</details>

### 2. A model

<!-- include: examples/cookbook/01-first-agent/index.mjs#L25-L40 -->
```js
// 2. A model. The scripted one asks for get_weather on its first call and answers on its second,
//    reading the tool result the runtime sent back. A live model decides both steps itself.
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-weather",
      turns: [
        { content: "", toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] },
        (request) => {
          const [weather] = lastToolOutputs(request);
          return { content: `In ${weather.output.city} today: ${weather.output.forecast}.` };
        }
      ]
    }
  });
}
```

A model provider is any object with an `id`, a `supports` list of modalities and a `generate(request)` method that resolves to `{ content, toolCalls?, usage? }`. The scripted model, [`scriptedModel`](../../../docs/public-docs/reference/core/testing.md#scriptedmodel) from `@omega/core/testing`, returns one scripted turn per call:

- Turn 1 asks for `get_weather` with `{ city: "Lisbon" }`.
- Turn 2 is a function of the request, so it reads the tool result the runtime appended to the conversation and answers from it.

`liveOrScripted` returns the scripted model unless `OMEGA_LIVE_MODEL` names a real one, such as `openai:gpt-4o-mini` or `vertex:gemini-3.5-flash`, and then it returns that model behind a call cap. The script is fixed: ask it about Oslo and it still asks for Lisbon. A live model reads the question.

<details><summary>Source</summary>

The provider interface: `id` and `supports` (`packages/core/src/types.ts:881-888`), `generate` and the optional `stream` (`packages/core/src/types.ts:954-960`). The scripted model and `liveOrScripted`, from `@omega/core/testing`: `packages/core/src/testing/scripted-model.ts:81-168`, `packages/core/src/testing/live-model.ts:185-190`. The live model it builds for each prefix: `packages/core/src/testing/live-model.ts:126-166`.

</details>

### 3. Run the agent

<!-- include: examples/cookbook/01-first-agent/index.mjs#L42-L55 -->
```js
// 3. The agent, run once. Its `model` must equal the provider's `id`: that is how the runtime
//    finds the provider. runAgent returns the answer plus every tool result and the token usage.
export async function runFirstAgent({ model = createModel(), question = "What's the weather in Lisbon today?" } = {}) {
  return runAgent(
    {
      name: "Weather helper",
      instructions: "Answer weather questions. Call get_weather before you answer, then reply in one sentence.",
      model: model.id,
      tools: [getWeather]
    },
    question,
    { providers: [model] }
  );
}
```

`runAgent` builds a one-agent app and runs it once. The runtime picks the provider whose `id` equals the agent's `model`. When none matches, the run fails before any model call with an `Agent contract blocked` error that names `$.model: No provider is registered for model '…'`.

The result is a `RunOutput`:

| Field | What it holds |
| --- | --- |
| `content` | The final answer |
| `toolResults` | One entry per tool call, with `name`, `ok`, `content` and, on failure, `error` |
| `messages` | The whole transcript, tool calls and tool results included |
| `usage` | Token counts summed over every model call, when the provider reports them |
| `traceId` | The id of the run's trace |

<details><summary>Source</summary>

`runAgent` wraps the agent in `createOmega` with it as the default agent and calls `app.run` (`packages/core/src/framework.ts:2982-3007`). A model with no registered provider is a contract error on `$.model` (`packages/core/src/agent-contract.ts:1007-1013`), and the contract throws `Agent contract blocked:` with each error's path and message (`packages/core/src/agent-contract.ts:482-483`). The result type: `packages/core/src/types.ts:1601-1707`, and `ToolResult`: `packages/core/src/types.ts:209-216`.

</details>

## What the test checks

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- the model is called twice, and its first request offers exactly the `get_weather` tool;
- the model's tool call carries `{ city: "Lisbon" }`, the tool runs, and its result is `{ city: "Lisbon", forecast: "sunny, 24 degrees" }`;
- the second model call is shown that result, and the final answer is built from it;
- the shorthand schema expands to the strict object schema shown above;
- `node examples/cookbook/01-first-agent/index.mjs` exits 0 and prints the answer and the tool result.

## Limits

> [!WARNING]
> **Limits.**
> - The scripted model plays a fixed script and reports no token usage, so the keyless run prints no `usage:` line. Only the live run shows what a real model decides.
> - Live mode builds only the models `OMEGA_LIVE_MODEL` can name: any built-in `vendor:model` prefix `createProviderFromModel` routes, plus `vertex:` and `openai-compatible:`. For any other provider, pass it in `providers` yourself. In your own code you can also give the agent a `vendor:model` string such as `openai:gpt-4o-mini` and no `providers` ([First real model](../../../docs/public-docs/get-started/first-real-model.md)).

<details><summary>Source</summary>

With no `providers` and a model string that contains `:`, `runAgent` builds the provider from the string (`packages/core/src/framework.ts:2989-2995`). The live helper builds a provider for each prefix it accepts and refuses any other (`packages/core/src/testing/live-model.ts:126-166`).

</details>

## Try this

- Add a city to `FORECASTS`, change the default `question` to ask about it, and run it on your provider.
- Make `execute` throw. The run still returns: `toolResults` records the call with `ok: false` and the error message, and the next model call sees `{ "ok": false, "error": "…" }` where the result would be. The scripted turn 2 does not handle that case, so try it live.
- Remove `providers: [model]` and set `model` to `"openai:gpt-4o-mini"`. With `OPENAI_API_KEY` set, `runAgent` builds the OpenAI provider from the string, and the run bills your OpenAI account.

## Next

<!-- cards -->
- [02 · Tool-calling agent](../02-tool-calling-agent/README.md): two tools, input validation and summed token usage.
- [Agents](../../../docs/public-docs/components/agents.md): every agent option and run option.
- [Tools](../../../docs/public-docs/components/tools.md): schemas, validation, annotations and tool results.
- [First real model](../../../docs/public-docs/get-started/first-real-model.md): the same kind of agent on ten vendors.
<!-- /cards -->
