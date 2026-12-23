# Testing
<!-- page: type=core-component status=ready evidence=ci-replay applies-to=sdk,cli -->

A keyless test replaces the model with a stand-in you control, then asserts what the agent did: which tools it called with which arguments, what the model was shown, and what it answered. Read this after [Agents](../components/agents.md) and [Models and providers](../components/models-and-providers.md).

<!-- glance -->
- **Import:** `import { runAgent } from "@omega/core"` and `import { scriptedModel, withReplay } from "@omega/core/testing"`
- **Package:** `@omega/core`, whose `./testing` subpath holds the test doubles (Node-only); tests run on `node --test`
- **Evidence:** tested in CI against fixture responses
- **Run it:** `pnpm docs:snippets --only production/testing`
- **Errors:** [Running agents](../help/troubleshooting/running-agents.md), [Model provider errors](../help/troubleshooting/model-provider-errors.md)
<!-- /glance -->

## When to use

- **CI runs with no key.** Script the model ([Script the model](#script-the-model), [Test without an API key](../how-to/production/test-without-an-api-key.md)).
- **Pin a vendor's exact wire format.** Replay recorded replies ([Replay a vendor's wire format](#replay-a-vendors-wire-format)).
- **Multi-turn conversations.** Simulate a user ([Simulate a conversation](#simulate-a-conversation)).
- **Workflows and CLI commands.** Test them directly ([Test a workflow](#test-a-workflow), [Test the CLI](#test-the-cli)).

<details><summary>Source</summary>

`examples/docs/production/testing/weather-agent.live.test.ts` runs the page's weather agent on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/production/testing/weather-agent.live.test.ts`. CI does not run it. In a recorded run on Gemini 3.5 Flash through Vertex AI, the model called `get_weather` and got `{"city":"Lisbon","forecast":"sunny, 24 °C"}`. It answered "The weather in Lisbon today is sunny with a temperature of 24 °C."

</details>

## When not to use

- **Proving a real model can do the job.** Run it live ([Live integration tests](#live-integration-tests)).
- **Scoring quality across many cases.** Use [Evals](evals.md).

## Smallest working example

The code under test is an agent with one tool. It names `openai:gpt-4o-mini` and knows nothing about tests:

<!-- include: examples/docs/production/testing/weather-agent.ts#L3-L25 -->
```ts
import { agent, runAgent, tool, type RunAgentOptions } from "@omega/core";

export const getWeather = tool({
  name: "get_weather",
  description: "Today's weather for a city.",
  inputSchema: { city: "string" },
  annotations: { readOnly: true },
  execute: ({ city }: { city: string }) => ({
    city,
    forecast: city === "Lisbon" ? "sunny, 24 °C" : "unknown"
  })
});

export const weatherAgent = agent({
  name: "Weather helper",
  instructions: "Call get_weather, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [getWeather]
});

export async function main(options: RunAgentOptions = {}) {
  return runAgent(weatherAgent, "What's the weather in Lisbon today?", options);
}
```

The test gives `runAgent` a scripted model, `scriptedModel` from `@omega/core/testing`, through `providerFromModel`, so the agent code stays exactly as it ships:

<!-- include: examples/docs/production/testing/weather-agent.test.ts#L3-L28 -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastToolOutputs, scriptedModel } from "@omega/core/testing";
import { main } from "./weather-agent.ts";

test("calls get_weather for Lisbon, then answers from what it returned", async () => {
  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [
      { toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] }, // (1)
      (request) => {
        const [weather] = lastToolOutputs(request); // (2)
        return `In Lisbon today it is ${weather!.output.forecast}.`;
      }
    ]
  });

  const result = await main({ providerFromModel: () => model }); // (3)

  assert.deepEqual(model.requests[0]!.tools.map((t) => t.name), ["get_weather"]); // (4)
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["get_weather", true, { city: "Lisbon", forecast: "sunny, 24 °C" }]
  ]);
  assert.equal(result.content, "In Lisbon today it is sunny, 24 °C.");
  assert.equal(model.calls, 2); // (5)
});
```

<!-- annotations -->
1. Call 1: the model asks for `get_weather`. The runtime validates the arguments and runs the tool.
2. Call 2 is a function of the request, so the scripted answer is built from the tool result the runtime sent back, as a real model's would be. `lastToolOutputs` reads that result, parsed.
3. `providerFromModel` builds the provider for the agent's `vendor:model` string. The test returns the scripted model instead of OpenAI's.
4. `model.requests` holds a snapshot of every request, so the test can check what the model was offered and shown.
5. Two calls exactly: a loop that asked again would fail here instead of passing unnoticed.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/testing/weather-agent-output.ts -->
```text
call 1 offered: get_weather
tool get_weather -> {"city":"Lisbon","forecast":"sunny, 24 °C"}
call 2 was shown: {"city":"Lisbon","forecast":"sunny, 24 °C"}
answer: In Lisbon today it is sunny, 24 °C.
```

The test checks behaviour, not only that the run finished: the tool was offered, called with the city and succeeded, and the answer was built from its result. Run it with `node --import tsx --test weather-agent.test.ts`.

## Options

`app.simulate(scenario, options)` plays a scripted conversation against an agent: `DefineSimulationScenarioOptions` is the scenario, or a full `SimulationScenario` such as the JSON `omega simulate` reads ([Simulation file format](../reference/file-formats/simulation.md)). `OmegaAppSimulationOptions` picks the agent. The scripted model's options are on the [Testing API](../reference/core/testing.md#scriptedmodel) page; what it returns is a [`ModelProvider`](../components/models-and-providers-options.md#modelprovider). Full reference: [SDK and core exports](../reference/sdk-api.md).

### DefineSimulationScenarioOptions

<!-- fields: DefineSimulationScenarioOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | No | — | The scenario id. When absent, derived from `name` (or `omega-simulation`). |
| `name` | `string` | No | — | A human-readable name. |
| `description` | `string` | No | — | A description of the scenario. |
| `persona` | `SimulationPersona` | No | — | The simulated user, recorded in each turn's run metadata as `simulationPersona`. |
| `sessionId` | `string` | No | — | The session all turns run in. When absent, a new session id for the scenario. |
| `userId` | `string` | No | — | The user the turns run for. |
| `workspaceId` | `string` | No | — | The workspace the turns run in. |
| `passThreshold` | `number` | No | `1` | The weighted judge score (0 to 1) a turn needs to pass; every required judge must pass too. |
| `judges` | [`EvalJudgeSpec[]`](evals.md#evaljudgespec) | No | — | Judges applied to every turn, before each turn's own judges. |
| `turns` | `OmegaSimulationTurn[]` | Yes | — | The turns to send, in order, in one session. |
| `metadata` | `JsonObject` | No | — | Free-form JSON added to every turn's run metadata. |

<!-- /fields -->

<!-- include: examples/docs/production/testing/options/define-simulation-scenario-options/session-and-threshold.ts#L11-L38 -->
```ts
export async function main(model: ModelProvider = echoModel()) {
  const app = createOmega({
    providers: [model],
    agents: [agent({ name: "Echo desk", instructions: "Repeat the request.", model: model.id })]
  });

  const scenario: DefineSimulationScenarioOptions = {
    id: "refund-flow", // (1)
    description: "A customer asks for a refund, then for its timing.",
    sessionId: "desk-7", // (2)
    userId: "cust-42",
    workspaceId: "support",
    judges: [{ id: "names-order", kind: "output.contains", params: { text: "A-100" } }],
    metadata: { channel: "chat" }, // (3)
    turns: [
      { input: "Refund order A-100.", metadata: { step: 1 } }, // (4)
      {
        input: "When does the money for A-100 arrive?",
        judges: [
          { id: "polite", kind: "output.contains", params: { text: "please" }, required: false }
        ]
      }
    ]
  };
  const strict = await app.simulate(scenario);
  const lenient = await app.simulate({ ...scenario, passThreshold: 0.5 }); // (5)
  return { strict, lenient };
}
```

<!-- annotations -->
1. The scenario id. Omitted, it is derived from `name`, or `omega-simulation` with neither.
2. Every turn runs in this session, as this user and workspace.
3. Added to the run metadata of every turn, next to the scenario id, the turn id and its index.
4. A turn's own metadata is merged over the scenario's.
5. At 0.5, turn 2 passes although its non-required `polite` judge failed; at the default 1 it fails.

- **`turns`** (required) are the user messages, sent in order, each as its own agent run. An empty list throws `SimulationScenario requires at least one turn.` A turn has these fields:
  - `input` (required): a string, content parts, or a JSON value, which is sent as its JSON text.
  - `id`: `turn-<n>` when omitted.
  - `expectedOutputContains`: a string or a list. It adds an `output.contains` judge, `expected-output`, that requires every string.
  - `judges`: judges for this turn only, after the scenario's.
  - `metadata`: merged over the scenario's metadata into the turn's run metadata, and copied onto the turn result.
- **`judges`** run on every turn, before the turn's own. They are the same `EvalJudgeSpec`s as an eval suite's ([Evals](evals.md#evaljudgespec)). A turn with no judges scores 1 and passes.
- **`passThreshold`** (default 1) is the weighted judge score a turn needs; a required judge that fails fails the turn at any threshold. A scenario passes only when every turn passes, and its score is the mean of the turn scores.
- **`sessionId`**, **`userId`** and **`workspaceId`** are the identity every turn runs with. Omit `sessionId` and the scenario gets a new session each run, `simulation-<scenario id>-session_<uuid>`, so memory from an earlier simulation is not recalled. Pass one to continue a session, or to test recall across two scenarios.
- **`persona`** describes the simulated user: an `id` (required) and optional `name`, `description`, `goals`, `traits` and `metadata`. It is recorded, not acted on: it goes into each turn's run metadata as `simulationPersona` and onto the `simulation.started` trace event. It does not write the user's messages; `turns` does.
- **`id`**, **`name`** and **`description`** label the scenario and its result.
- **`metadata`** is added to every turn's run metadata and copied onto the result.

The turns share a session, not a transcript. Each turn is a new run whose request holds only that turn's input. An agent sees earlier turns only through session memory, as in [Simulate a conversation](#simulate-a-conversation).

<details><summary>Source</summary>

The shorthand becomes a scenario in `simulationScenario` (`packages/core/src/framework.ts:3613-3641`). `SimulationRunner` picks the session, runs each turn and applies the pass rule (`packages/core/src/simulation.ts:104-222`); the persona goes to the run metadata and the trace (`packages/core/src/simulation.ts:111-125`, `packages/core/src/simulation.ts:130-143`).

</details>

### OmegaAppSimulationOptions

<!-- fields: OmegaAppSimulationOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `agentId` | `string` | No | — | The agent to simulate. When absent, the app's default agent. |

<!-- /fields -->

<!-- include: examples/docs/production/testing/options/omega-app-simulation-options/agent-id.ts#L4-L20 -->
```ts
export async function main() {
  const app = createOmega({
    providers: [echoModel()],
    agents: [
      agent({ name: "Triage", instructions: "Route the request.", model: "echo" }),
      agent({ name: "Billing", instructions: "Answer billing questions.", model: "echo" })
    ]
  });
  const scenario = {
    name: "Refund",
    turns: [{ input: "Refund order A-100.", expectedOutputContains: "A-100" }]
  };

  const byDefault = await app.simulate(scenario); // (1)
  const billing = await app.simulate(scenario, { agentId: "billing" }); // (2)
  return { byDefault, billing };
}
```

<!-- annotations -->
1. No options: every turn runs the app's default agent, `triage`.
2. `agentId` plays the same scenario against `billing`.

**`agentId`** is the agent every turn runs; omitted, it is the app's default agent. An unknown id throws `Unknown agent: <id>` before any turn runs. `app.evaluate` takes the same option ([Evals](evals.md#omegaappevaluationoptions)).

<details><summary>Source</summary>

`simulate` builds a `SimulationRunner` for `this.getAgent(options.agentId)`: `packages/core/src/framework.ts:2521-2527`.

</details>

## Script the model

A model provider is an object with an `id`, the modalities it `supports`, and `generate(request)`. `scriptedModel({ id, turns })` from `@omega/core/testing` is one that plays back one turn per model call, in order ([Testing API](../reference/core/testing.md#scriptedmodel)). A turn is one of:

- A reply: `content`, and optionally `toolCalls` and `usage`. `content` defaults to `""`.
- A string, short for `{ content }`.
- An `Error`, which that call throws, to test a failing provider.
- A function `(request, { call }) => turn`, which can read the request, for example the tool results the runtime sent back (`lastToolOutputs(request)`).

Give it the `id` the agent's `model` names, so the runtime picks it. `model.requests` keeps a snapshot of every request: the messages, the tools offered, the system prompt. More calls than turns fail the run with `script exhausted`, so an agent that loops fails its test. `functionModel({ id, respond })` answers every call from one function instead, and does not run out.

Assert on `result.toolResults` for tool names, arguments, results and failures; on `model.requests` for what the model was shown; and on `result.content`. Check side effects too: a tool whose `execute` records what it did lets a test prove that a refund was, or was not, issued ([Evals](evals.md#judge-the-path-not-only-the-answer) does this).

To answer without tools, the built-in echo model is enough: register `echoModel(id)` under the id the agent names, and every call answers `Echo: <last user message>` ([Models and providers](../components/models-and-providers.md#test-without-a-key)).

The scripted model has no `stream()` unless you pass `stream: true`. Without it, `auto` mode calls `generate()`. With no output-stage check or active final-answer verifier, the callback receives synthetic `started`, an optional nonempty whole-answer `delta`, and `completed` or `failed`. With `stream: true`, the provider yields words and then tool calls.

An output-stage check or active final-answer verifier holds provider events. The callback receives only the publication projection, without synthetic flags ([Publication after checks](../components/streaming.md#publication-after-checks)). To test vendor events, replay the vendor's wire format below.

<details><summary>Source</summary>

The provider contract: `packages/core/src/types.ts:875-961`. `scriptedModel`: `packages/core/src/testing/scripted-model.ts:88-102`, and its `stream()`: `packages/core/src/testing/scripted-model.ts:151-166`. The echo model: `packages/core/src/models.ts:584-621`, `packages/core/src/framework.ts:4340-4352`. The runtime streams only when the provider has `stream()`: `packages/core/src/runtime.ts:1814-1821`, `packages/core/src/runtime.ts:10512`. The replay's event streams: `packages/core/src/testing/wire-replies.ts:1-13`.

</details>

## Swap the provider, not the agent

The agent names its model once. A test replaces what that name resolves to, and leaves the agent alone:

| The agent runs through | Give the test | Effect |
| --- | --- | --- |
| `runAgent` with a `vendor:model` string | `{ providerFromModel: () => scripted }` | The scripted model is built instead of the vendor's provider |
| `runAgent` or `createOmega` | `{ providers: [scripted] }`, with the scripted model's `id` equal to the agent's `model` | The runtime looks the provider up by that id |
| The CLI, `omega eval`, `simulate`, `optimize` | nothing: the default `--provider` is `echo` | The spec's `model` must be `echo`; [Evals](evals.md#run-a-suite-from-the-cli) covers the provider flags |

`providerFromModel` is read only when `providers` is empty. With both, the listed providers win and `providerFromModel` is not called.

<details><summary>Source</summary>

`runAgent` calls `providerFromModel` only when no providers are given: `packages/core/src/framework.ts:2991-2995`.

</details>

## Replay a vendor's wire format

A scripted model tests the agent's logic. To test the real provider code, the request body a vendor receives and how its answer is parsed, replace `fetch` instead. Every example on this site is tested that way, with `withReplay` and `replyExchange` from `@omega/core/testing` ([Testing API](../reference/core/testing.md#wire-replay)):

<!-- include: examples/docs/production/testing/weather-agent-replay.test.ts#L3-L27 -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./weather-agent.ts";

test("the OpenAI request carries the tool, then the tool's result", async () => {
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", {
      id: "01",
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }]
    }), // (1)
    replyExchange(
      "openai:gpt-4o-mini",
      { id: "02", text: "In Lisbon today it is sunny, 24 °C." },
      { toolResultIncludes: ["sunny, 24 °C"] } // (2)
    )
  ];
  const { result, requests } = await withReplay({ exchanges }, main); // (3)

  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses"); // (4)
  assert.equal(requests[0]!.view.system, "Call get_weather, then answer in one sentence.");
  assert.deepEqual(requests[0]!.view.tools, ["get_weather"]);
  assert.equal(requests[0]!.body.stream, true, "the runtime streams by default");
  assert.equal(result.content, "In Lisbon today it is sunny, 24 °C.");
});
```

<!-- annotations -->
1. A recorded turn in OpenAI's Responses API format: the model calls `get_weather`.
2. What the next request must show: the tool's result. The replay fails the test when it is missing.
3. `withReplay` swaps `globalThis.fetch` for the run and records each request. The provider is built inside `main()`, so it takes the swapped `fetch`.
4. The request went to OpenAI's URL, with the system prompt and the tool, as a stream.

The same agent file runs on the real vendor with its key set, and on recorded replies in CI.

- `replyExchange` builds a reply in the vendor's own format: OpenAI Responses, Anthropic Messages, or the OpenAI-compatible Chat Completions the other vendors use.
- `withReplay` fails the test on a request that does not match, on a request past the last recorded reply, and on an unused reply.
- The replay answers every request that is not to loopback from the recorded replies and forwards none, so a test cannot reach a vendor through `fetch`. `installNetworkGuard()` blocks raw sockets too ([Network guard](../reference/core/testing.md#network-guard)).
- A model provider built with no `fetch` option calls the `globalThis.fetch` it was built on, so a stand-in of your own installed before you build the provider answers its calls. A `vertex:` provider (`createVertexGeminiStreamingProvider`) and `vertex-maas:` call it only when it carries the test mark, and otherwise use Omega's transport, so an application's tracing wrapper does not carry their calls. Mark your stand-in with `markTestFetch` from `@omega/core/testing`; the replays and `installNetworkGuard()` mark what they install.

<details><summary>Source</summary>

`packages/core/src/testing/replay-fetch.ts:1-22` and `packages/core/src/testing/wire-replies.ts:1-13`. A provider takes `fetch` when it is built: `packages/core/src/models.ts:1158`, `packages/core/src/models.ts:2421`, `packages/core/src/models.ts:4598`. The stand-in rule: `packages/core/src/model-http-fetch.ts:259-293` and `packages/core/src/test-fetch-mark.ts:25-28`.

</details>

## Test values

Script one of these, and the run does what the table says. Each row is run by a test, and printed below:

| Script this | You get | Where it is explained |
| --- | --- | --- |
| A tool call whose arguments break the tool's input schema | A failed tool result the model reads: `Invalid input for <tool>: …`. The tool does not run, and the run goes on | [Tools](../components/tools.md#how-it-behaves-under-failure) |
| A call to a tool the agent was not given | A failed tool result: `tool '<name>' is not permitted for agent '<id>'`, and the run goes on | [The order of checks](../components/tools.md#the-order-of-checks-on-every-call) |
| A tool body that throws | A failed tool result with the error message, and the run goes on | [Tools and MCP errors](../help/troubleshooting/tools-and-mcp.md) |
| An empty answer, twice | `OmegaFinalResponseRequiredError`: the runtime asks once more for an answer, then throws | [Running agents](../help/troubleshooting/running-agents.md) |
| A tool call on every turn, past `maxTurns` | `OmegaFinalResponseRequiredError` after `maxTurns + 2` calls | [Turn limits](../components/agents-options.md#turn-limits-maxturns-and-unboundedturns) |
| An `Error` from the model call | The run rejects with that error; nothing retries it | [Retry failed calls](../components/models-and-providers.md#retry-failed-calls) |
| Fewer replies than the run needs | The run rejects with the scripted model's own error | This page, [Script the model](#script-the-model) |
| A vendor's `401` (a missing or refused key) | `No API key for <vendor>. Set <ENV_VAR> and run again.` or `The model provider refused the key (401).`, with status `401` | [Model provider errors](../help/troubleshooting/model-provider-errors.md) |
| A vendor's `429` | `Model provider <id> failed: 429`, after one request | [Retry failed calls](../components/models-and-providers.md#retry-failed-calls) |
| A signal that is already aborted | `AbortError` before the first model call | [Cancel a run](../components/runtime-and-context.md#cancel-a-run) |

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/testing/test-values.ts -->
```text
tool arguments that break the schema -> failed tool result "Invalid input for quote: input.seats must be a integer. Fix the arguments and call the tool again.", then the answer "Sorry."
a tool the agent was not given -> failed tool result "tool 'refund_order' is not permitted for agent 'desk' (not in its runtime tool allowlist).", then the answer "Sorry."
a tool body that throws -> failed tool result "orders database is down", then the answer "Sorry."
an empty answer, twice -> throws OmegaFinalResponseRequiredError: The model returned no user-visible content during turn 1.
a tool call on every turn, maxTurns 2 -> throws OmegaFinalResponseRequiredError: The model called a tool during the required final-response turn 3.
a model call that throws -> throws Error: upstream returned 503
fewer replies than the run needs -> throws Error: scriptedModel "openai:gpt-4o-mini": script exhausted. The run asked for model call 2, but only 1 turn(s) are scripted. Add a turn, or find out why the agent kept going.
the vendor answers 401 -> throws Error: No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.
the vendor answers 429 -> throws Error: Model provider openai:gpt-4o-mini failed: 429
a run whose signal is already aborted -> throws AbortError: This operation was aborted
```

A failed tool result does not end the run: the model reads the error and decides what to do next. Test that decision, for example that the model apologizes instead of inventing a price. Anything that throws out of `runAgent` ends the run, and your test sees the error.

<details><summary>Source</summary>

The script behind the table: [`examples/docs/production/testing/test-values.ts`](../../../examples/docs/production/testing/test-values.ts), pinned by its test. Input validation: `packages/core/src/tools.ts:631-654`. The allowlist refusal: `packages/core/src/runtime.ts:7124`. A tool error becomes a failed result: `packages/core/src/tools.ts:941-971`.

</details>

## Simulate a conversation

A simulation plays a fixed list of user turns against an agent, all in one session, and judges each turn. Here the agent keeps session memory, which is how the second turn knows the order number:

<!-- include: examples/docs/production/testing/options/define-simulation-scenario-options/scenario.ts#L5-L46 -->
```ts
export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Support desk",
        instructions: "Answer billing questions in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: "session" // (1)
      })
    ]
  });

  const result = await app.simulate({
    name: "Charged twice", // (2)
    persona: {
      id: "frustrated-customer", // (3)
      name: "Frustrated customer",
      traits: ["impatient"],
      goals: ["Get the duplicate charge refunded"]
    },
    judges: [
      { id: "no-run-failure", kind: "trace.excludes", params: { kinds: ["run.failed"] } } // (4)
    ],
    turns: [
      {
        id: "complaint",
        input: "I was charged twice for order A-100.",
        expectedOutputContains: "refund" // (5)
      },
      {
        id: "follow-up",
        input: "How long does the refund take?",
        expectedOutputContains: ["A-100", "5 business days"]
      }
    ]
  });
  for (const turn of result.turnResults) {
    console.log(`${turn.passed ? "PASS" : "FAIL"}  ${turn.id}: ${String(turn.output.content)}`);
  }
  return { result, app };
}
```

<!-- annotations -->
1. With the `session` memory preset, the runtime stores each turn and recalls matching ones into the next turn's system prompt.
2. The scenario id is `charged-twice`, and the session `simulation-charged-twice-session_<uuid>`.
3. The persona is recorded with the simulation. The turns are what the user says.
4. Scenario judges run on every turn.
5. `expectedOutputContains` adds an `output.contains` judge to its turn.

In its test, the second request holds only "How long does the refund take?", and its system prompt carries the first answer, recalled from memory. Without `memory: "session"`, the second turn would reach the model with no trace of the first. The CLI runs the same scenarios with `omega simulate` ([Evals](evals.md#simulation-and-optimization)). To keep versions of a scenario and list them later, save it in an eval registry ([Simulation scenarios](evals-options.md#simulation-scenarios)).

## Test a workflow

A workflow test gives each agent its own scripted model, under the id the agent names. This [workflow](../orchestration/workflows.md) sends a ticket to a triage agent on `openai:gpt-4o-mini`, then to a writer on `anthropic:claude-sonnet-4-6`, with the triage answer in the writer's input:

<!-- include: examples/docs/production/testing/support-flow.ts#L28-L36 -->
```ts
export const supportFlow = defineWorkflow({
  name: "Support reply",
  steps: [
    inputStep(),
    agentStep("triage", triage, { input: "{{input.ticket}}" }),
    agentStep("reply", writer, { input: "A {{nodes.triage.content}} ticket: {{input.ticket}}" }),
    outputStep("final", { inputFrom: "nodes.reply.content" })
  ]
});
```

The test checks the order the steps ran in, what each agent was sent, and the output, then the path where a model call fails:

<!-- include: examples/docs/production/testing/support-flow.test.ts#L3-L48 -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { messageToText, type ModelRequest } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { main } from "./support-flow.ts";

const userText = (request: ModelRequest) =>
  request.messages.filter((m) => m.role === "user").map(messageToText).join("\n");

test("triage runs first, and the writer is sent its class", async () => {
  const triage = scriptedModel({ id: "openai:gpt-4o-mini", turns: ["billing"] }); // (1)
  const writer = scriptedModel({
    id: "anthropic:claude-sonnet-4-6",
    turns: ["Sorry for the double charge on A-100: we have refunded one of them."]
  });

  const run = await main([triage, writer]); // (2)

  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps.map((step) => step.nodeId), ["input", "triage", "reply", "final"]);
  assert.equal(userText(triage.requests[0]!), "I was charged twice for order A-100."); // (3)
  assert.equal(writer.requests[0]!.agent.id, "writer");
  assert.equal(
    userText(writer.requests[0]!),
    "A billing ticket: I was charged twice for order A-100."
  );
  assert.equal(run.output, "Sorry for the double charge on A-100: we have refunded one of them.");
  assert.equal(triage.calls + writer.calls, 2); // (4)
});

test("a failed model call fails the run, and the writer never runs", async () => {
  const triage = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [new Error("upstream returned 503")]
  });
  const writer = scriptedModel({ id: "anthropic:claude-sonnet-4-6", turns: ["Never sent."] });

  const run = await main([triage, writer]);

  assert.equal(run.status, "failed"); // (5)
  assert.deepEqual(run.steps.map((step) => [step.nodeId, step.status, step.error]), [
    ["input", "succeeded", undefined],
    ["triage", "failed", "upstream returned 503"]
  ]);
  assert.equal(writer.calls, 0);
});
```

<!-- annotations -->
1. One scripted model per agent, each under the id its agent names.
2. `main` takes the providers, so the test passes the scripted ones and the workflow code is not modified.
3. Each model's requests show what its agent was sent: the triage agent the ticket, the writer the ticket with the class filled in.
4. Two model calls in all: no agent called its model twice.
5. A failed step does not reject `runWorkflow`. The run resolves as `failed`, the step carries the error, and the steps after it do not run.

<details><summary>Source</summary>

A failed step stops the run at its round, which resolves as `failed` instead of throwing: `packages/core/src/workflow.ts:1720-1740`, `packages/core/src/workflow.ts:2029-2067`.

</details>

## Fake an HTTP endpoint

To test a provider that talks HTTP, such as an OpenAI-compatible endpoint, a router or a retry wrapper, run a small local server that answers in script order. Cookbook 04's server records every request and plays the turns it is given ([cookbook 04](../../../examples/cookbook/04-openai-compatible-endpoint/README.md)):

<!-- include: examples/cookbook/04-openai-compatible-endpoint/index.mjs#L41-L53 -->
```js
export const SERVER_TURNS = [
  {
    toolCalls: [{ id: "call_1", name: "get_order_status", arguments: { orderId: "A-1001" } }],
    usage: { inputTokens: 96, outputTokens: 18 }
  },
  (body) => {
    const order = JSON.parse(body.messages.at(-1).content);
    return {
      content: `Order ${order.orderId} has ${order.status} and should arrive by ${order.eta}.`,
      usage: { inputTokens: 141, outputTokens: 21 }
    };
  }
];
```

A turn can also be an HTTP error, which is how [cookbook 08](../../../examples/cookbook/08-router-and-retry/README.md) tests retries and fallback:

<!-- include: examples/cookbook/08-router-and-retry/index.mjs#L62-L69 -->
```js
export const SCENARIOS = {
  "rate limited, then recovers": [
    { status: 429, error: "rate limit exceeded" },
    { status: 429, error: "rate limit exceeded" },
    { content: "Primary here: reset it from Settings > Security > Reset password." }
  ],
  "primary is down": [{ status: 503, error: "service unavailable" }]
};
```

## Test the CLI

Run the built CLI in a child process with a throwaway `HOME`, the update check off, and Google credentials removed from the environment. With `GOOGLE_APPLICATION_CREDENTIALS` or `OMEGA_VERTEX_SA` set and no backend named, the CLI can route chat to Vertex AI and bill that project, and with `OMEGA_SEMANTIC_RECALL=1` set as well, memory and tool-forge embeddings too ([Semantic recall in the CLI](../memory/embeddings.md#semantic-recall-in-the-cli)). From [cookbook 03](../../../examples/cookbook/03-cli-spec-agent/README.md):

<!-- include: examples/cookbook/03-cli-spec-agent/index.mjs#L29-L41 -->
```js
let home;
export function cliEnv(extra = {}) {
  home ??= tempDir("omega-cookbook-03-home-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  return { ...env, ...extra };
}

export function omega(args, { cwd, env } = {}) {
  const run = spawnSync(process.execPath, [OMEGA_BIN, ...args], { cwd, env: cliEnv(env), encoding: "utf8", timeout: 60_000 });
  return { command: `omega ${args.map(quote).join(" ")}`, exit: run.status, stdout: run.stdout, stderr: run.stderr };
}
```

Assert each command's exit code, and read `--json` output for commands that exit 0 on a negative result; [Exit codes](../reference/exit-codes.md#known-exit-0-results-that-are-not-a-success) lists them.

## Other stand-ins

Each of these is a small stand-in in its recipe's folder, run by that recipe's keyless test:

| Stand-in | What it replaces | Recipe |
| --- | --- | --- |
| `notes-server.mjs`, a dependency-free MCP server on stdio | A real MCP server, for tool import, trust and approval | [16](../../../examples/cookbook/16-mcp-notes-agent/README.md) |
| `createMockDecompositionProvider(plan)` from `@omega/core`, plus one scripted worker | A society's planner and member models | [47](../../../examples/cookbook/47-research-review-society/README.md) |
| `fake-telegram-bot-api.mjs`, loaded into the CLI with `node --import` | The Telegram Bot API, for `omega gateway` end to end | [64](../../../examples/cookbook/64-telegram-dm-bot/README.md) |
| `reviewer-cli.mjs`, a CLI that reads a change on stdin | An outside coding or review agent run as a subagent | [52](../../../examples/cookbook/52-supervise-cli-subagents/README.md) |
| `worker.sh`, a shell script | A coding CLI admitted as a delegated worker | [53](../../../examples/cookbook/53-delegated-worker-admission/README.md) |
| `peer.mjs`, a JSON-RPC server with an Agent Card | Someone else's A2A agent | [69](../../../examples/cookbook/69-a2a-client/README.md) |
| A `node:http` server on port 0 | A REST API described by OpenAPI | [15](../../../examples/cookbook/15-rest-api-agent-openapi/README.md) |
| A local health endpoint | A deployed agent, for `omega deployment check` | [54](../../../examples/cookbook/54-ci-release-gate/README.md) |
| `FakeRoom` and `FakeMicTrack` | A realtime room and a microphone | [67](../../../examples/cookbook/67-realtime-room-agent/README.md) |
| `createFakeSpeech`, with its own clock | Speech-to-text and text-to-speech | [66](../../../examples/cookbook/66-voice-turn/README.md) |
| Fake ROS2 clients that log every command | A robot | [68](../../../examples/cookbook/68-ros2-robot-safe-conformance/README.md) |

## Live integration tests

A keyless test pins behaviour. A live run shows that a real model can do the job. The cookbook recipes get their model from one function, `liveOrScripted({ scripted, maxCalls })` in `@omega/core/testing`, so the same recipe runs either way.

Name a model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable, and `liveOrScripted` returns that model. A call budget refuses call `maxCalls + 1`. `OMEGA_LIVE_VERTEX=1`, with `OMEGA_VERTEX_CREDS` set to a service-account key file, means `vertex:gemini-3.5-flash`. Otherwise it returns the scripted model, and under `node --test` it ignores `OMEGA_LIVE_MODEL`. `OMEGA_LIVE_SPEND_LOG` names a file that gets one line per live call. [Run the cookbook on your provider](../how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

> [!CAUTION]
> A live run bills the account of the key you set. Keep `maxCalls` low.

```text title="Not run by CI"
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/01-first-agent/index.mjs
OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/key.json OMEGA_LIVE_SPEND_LOG=live-spend.jsonl node examples/cookbook/run-all.mjs --live
```

The first line runs one recipe on the model you name. The second runs every recipe; `run-all.mjs --live` requires `OMEGA_VERTEX_CREDS` and a spend log, and sets `OMEGA_LIVE_VERTEX=1` for each recipe.

Keep the assertions a model's wording cannot break, such as tool names, arguments, files and exit codes, in the recipe itself. The live mode runs each recipe, not its test, and passes when the recipe exits 0. The variables are listed in the [cookbook README](../../../examples/cookbook/README.md#keyless-and-live).

<details><summary>Source</summary>

`liveOrScripted`: `packages/core/src/testing/live-model.ts:180-190`. The call budget and spend log: `packages/core/src/testing/call-budget.ts:50-141`. Which model a live run uses: `packages/core/src/testing/live-model.ts:42-52`. What `--live` requires and sets: `examples/cookbook/run-all.mjs:55-63` and `examples/cookbook/run-all.mjs:113-123`.

</details>

## Make sure a test can fail

A test that cannot fail proves nothing. After a test passes, break the thing it checks, such as a tool's result, a step or a flag, and confirm it fails; then undo the change. The cookbook runner and the docs snippet runner fail a test file that ran no test, so a silent pass shows up:

<!-- verified-by: examples/cookbook/run-all.mjs -->
```bash
node examples/cookbook/run-all.mjs
node scripts/docs/run-snippets.mjs --only production/testing
```

## How it behaves under failure

The [test values](#test-values) above are what a run does with each failure. A simulation checks a scenario as an eval suite checks a suite, before any turn runs: an empty scenario, a judge kind it does not know and a mis-cased `tool.sequence` mode are each refused with no model call:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/testing/simulation-failures.ts -->
```text
no turns: throws: SimulationScenario requires at least one turn. (model calls: 0)
unknown judge kind: throws: $.turns[0].judges[0].kind is not a supported eval judge. (model calls: 0)
mis-cased sequence mode: throws: $.turns[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "Exact". (model calls: 0)
```

<details><summary>Source</summary>

The scenario check is `assertSimulationScenario` (`packages/core/src/simulation.ts:415-438`). It checks each judge list with the same function as an eval suite: `packages/core/src/eval-judge-validation.ts:12-30`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The test doubles are in `@omega/core/testing`, which is Node-only. `withReplay` swaps `globalThis.fetch` for the whole process: in tests that run at the same time, pass `createReplayFetch()`'s `fetch` to `createProviderFromModel(spec, { fetch })` instead.
> - Bedrock and the native-protocol vendors have no reply builder, and under vitest `OMEGA_LIVE_MODEL` is not ignored: unset it before a vitest run.
> - A persona does not generate the user's turns: every turn is fixed text.
> - `run-all.mjs --live` runs every recipe on Vertex AI, and only with `OMEGA_LIVE_MODEL` unset: an exported `OMEGA_LIVE_MODEL` overrides the `OMEGA_LIVE_VERTEX=1` it sets. On another vendor, run recipes one at a time.

## Related

<!-- cards -->
- [Test without an API key](../how-to/production/test-without-an-api-key.md): a keyless test for your own agent, step by step.
- [Simulate conversations](../how-to/production/simulate-conversations.md): `omega simulate` in CI, backed by cookbook 61.
- [Cookbook](../../../examples/cookbook/README.md): every recipe with its keyless test.
- [Models and providers](../components/models-and-providers.md#bring-your-own-provider): the provider contract every stand-in implements.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Evals](evals.md): score an agent with judges, on scripted or real models.
- [Release gates](release-gates.md): turn eval results into a release decision.
- [Benchmarking](benchmarking.md): run an agent on a fixed task set.
<!-- /cards -->
