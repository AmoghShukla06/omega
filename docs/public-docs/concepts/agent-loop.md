# The agent loop
<!-- page: type=concept status=ready -->

The agent loop is how one run of an agent proceeds: the runtime calls the model, runs the tools the model asks for, and repeats those steps if the model has not answered. Every run started with `runAgent`, `app.run` or `omega run` goes through it ([Ways to run an agent](../get-started/ways-to-run.md)).

```mermaid title="The agent loop"
flowchart TD
  start(runAgent, app.run or omega run) --> contract[Check the agent contract]
  contract --> context[Build the first messages: instructions, skills, recalled memory, history, input]
  context --> call[Call the model with the conversation and the agent's tools]
  call --> asks{Does the reply ask for tools?}
  asks -->|no| done(Return the RunOutput)
  asks -->|yes| checks[Check and run each tool call]
  checks --> append[Add the call and its result to the conversation]
  append --> left{Turns left under maxTurns?}
  left -->|yes| call
  left -->|no| final[One more call with tools switched off]
  final --> done
  class checks accent
  class final warn
```

## When to use

- **The model should choose which tools to call, and in what order:** one agent with tools. See [How it works](#how-it-works) and the [Tool-calling agent](../../../examples/cookbook/02-tool-calling-agent/README.md) recipe.
- **You need to know why a run ended the way it did:** read its transcript, `result.messages`, as [the example](#how-it-works) does.
- **A run must end:** `maxTurns` bounds the turns that may call tools. See [Limit turns and tool calls](../how-to/agents/limit-turns-and-tool-calls.md).

## When not to use

- **You know the steps before the run:** a [workflow](../orchestration/workflows.md) runs each one once, and tool steps call no model.
- **The task splits into parts for different agents:** see [Multi-agent patterns](multi-agent-patterns.md).
- **A run needs a stored record or waits for a worker:** wrap it in a [durable run](../orchestration/durable-runs.md); see [Durability](durability.md).

## Why it exists

A model cannot run code, read your database or call an API. It can only reply with text, or with a request to call a tool. The loop is what turns those requests into actions: it runs the tool, shows the model the result, and asks again, so the final answer can rest on what the tools returned.

The loop also keeps control on your side. The model proposes; the runtime decides. It checks each call before it runs, it bounds how many turns may call tools, and it records every step, so every run ends and can be inspected afterwards.

## How it works

The example gives an agent one tool and lets one turn call tools (`maxTurns: 1`). The loop is visible in the run's own transcript, `result.messages`:

<!-- include: examples/docs/concepts/a/agent-loop.ts#L4-L34 -->
```ts
import { runAgent, tool, type Message } from "@omega/core";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Shipping status of an order, by order id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", eta: "Friday" })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look up the order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order 42?",
    { maxTurns: 1 } // (1)
  );
  for (const message of result.messages) console.log(line(message)); // (2)
  return result;
}

function line(message: Message): string {
  const said = typeof message.content === "string" ? message.content : "[content parts]";
  const calls = (message.toolCalls ?? []).map((c) => `${c.name} ${JSON.stringify(c.arguments)}`);
  const text = calls.length > 0 ? `asks for ${calls.join(", ")}` : said;
  return `${message.role.padEnd(9)} ${text}`;
}
```

<!-- annotations -->
1. At most one model turn may call tools. After it, the runtime makes one more call with tools switched off, so the model has to answer.
2. `messages` is the whole conversation the model saw, in order, including every tool call and result.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/agent-loop-output.ts -->
```text
system    Look up the order, then answer in one sentence.
user      Where is order 42?
assistant asks for lookup_order {"orderId":"42"}
tool      {"orderId":"42","status":"shipped","eta":"Friday"}
system    [FINAL RESPONSE REQUIRED] Tool execution has ended. Answer the user now from the evidence already in the conversation, and explicitly report any requested action whose tool did not run as not done. Do not call tools or leave the response empty.
assistant Order 42 has shipped and should arrive on Friday.
```

With `maxTurns: 1`, the second model call is the final one: the runtime sends it with `tool_choice: "none"` and a note telling the model to give its final answer in this call. The note is a system message after the tool result. The `openai:` route keeps it in the conversation, as the `system` line before the answer shows; a route that does not keep turn hints sends it on that one call only.

**Before the first call.** The runtime checks the agent contract: the model, every tool and every skill the agent names must be registered, or the run throws `Agent contract blocked` before any model call. It then builds the first messages: one system message (the instructions, then each skill's instructions, then recalled memory), any `history` you passed, and your input.

**Each turn.** The runtime sends the conversation and the schemas of the agent's tools. A reply with no tool calls is the answer. A reply with tool calls is added to the conversation, each call goes through the checks in [Tool calls and approvals](tool-calls-and-approvals.md), and each result is added as a tool message.

By default, a call that fails or is refused becomes a failed result the model reads; it does not end the run. Read-only calls of one turn that need no approval may run together, up to `toolConcurrency` (4 by default, 1 for a runtime with an `approvalRequired` callback); every other call runs alone, in order.

**The end of the loop.** `maxTurns` (8 by default) is how many turns may call tools. What happens at the boundary:

| Situation | What the runtime does |
| --- | --- |
| The last two turns that may call tools (when `maxTurns` is above 1) | Adds a note to that request saying how many turns remain |
| The last turn that may call tools still asked for tools | Runs them, then makes one more call with `tool_choice: "none"` and a note to give the final answer in that call |
| The model calls a tool in that final call | Refuses the call without running it, and gives the model one more final call |
| It calls a tool again | Throws `OmegaFinalResponseRequiredError` |
| A reply has no visible content | Makes the final call immediately, with tools switched off; an empty final call throws `OmegaFinalResponseRequiredError` |

`unboundedTurns: true` removes the limit. The notes travel only with the request they belong to; they are not added to `messages`.

**What you get back.** `runAgent` and `app.run` return a `RunOutput`:

| Field | Holds |
| --- | --- |
| `id`, `agentId`, `sessionId` | The run's id, the agent that ran, and the session the run belongs to |
| `content` | The final answer |
| `messages` | The transcript above: system, user, assistant, tool |
| `toolResults` | Every tool call's result, failed and refused calls included |
| `usage` | Tokens summed over every model call, when the provider reports them |
| `memoriesRecalled`, `memoriesWritten` | What memory added to the context, and what the run stored |
| `traceId` | The id of the run's trace events |
| `handoff` | The agent's request to hand the conversation to another agent, when it made one |

Every step is also a trace event: `run.started`, `model.requested`, `model.responded`, `tool.started`, `tool.finished` and `run.finished`, among others. [See your run](../get-started/see-your-run.md) reads them.

<details><summary>Source</summary>

The test beside the example runs it against two recorded OpenAI replies, with no key and no network, and checks `tool_choice` and the final-response note on the second request. The contract check runs before the first model call and throws when blocked (`packages/core/src/runtime.ts:3125`, `packages/core/src/agent-contract.ts:478-484`). The first messages are one system message built from the instructions, skill instructions and the rendered context pack, then `history`, then the input (`packages/core/src/runtime.ts:11206-11214`). The loop condition and the `maxTurns` default of 8 are at `packages/core/src/runtime.ts:4755-4759` and `packages/core/src/runtime.ts:2389`. The remaining-turns note is added when `turn >= maxTurns - 2` (`packages/core/src/runtime.ts:4979-4993`); the final-response note and `toolChoice: "none"` are at `packages/core/src/runtime.ts:5181-5192` and `packages/core/src/runtime.ts:5323-5327`, with its text at `packages/core/src/runtime.ts:899-900`. A tool call in the final turn is refused and retried once, then throws (`packages/core/src/runtime.ts:6180-6244`); an empty reply moves the run to the final call, and an empty final call throws (`packages/core/src/runtime.ts:6365-6440`). The final turn is scheduled after the last tool-calling turn at `packages/core/src/runtime.ts:9549-9551`. Read-only calls fan out only up to `toolConcurrency` (`packages/core/src/runtime.ts:8762-8809`). `RunOutput` is declared at `packages/core/src/types.ts:1593-1699`. The trace events are recorded at `packages/core/src/runtime.ts:3079` (`run.started`), `packages/core/src/runtime.ts:5437` (`model.requested`), `packages/core/src/runtime.ts:6044` (`model.responded`), `packages/core/src/runtime.ts:8157` (`tool.started`) and `packages/core/src/runtime.ts:9999` (`run.finished`).

</details>

<details><summary>Source</summary>

The example above replays recorded replies. `examples/docs/concepts/a/concepts.live.test.ts` runs the same agent on a real model. Run it with `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/concepts/a/concepts.live.test.ts`, or set `OMEGA_DOCS_LIVE_OLLAMA=<model>` to use a local Ollama model. On 6 October 2026 it passed on Gemini 3.5 Flash: the transcript went `system -> user -> assistant+tool_call -> tool -> assistant`, and the answer was "Order 42 has been shipped and is expected to arrive this Friday."

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `maxTurns` counts turns, not tool calls: one turn can ask for several calls, and all of them run.
> - `maxToolCalls`, the cap on tool calls per run, counts each agent run separately: in a routed handoff chain every hop gets its own count. Share one `toolCallBudget` to cap the chain. [Details](../components/runtime-and-context.md#limits-on-a-run)
> - Recall runs once, before the first model call. The next run is the first that can recall memory written during a run.

<details><summary>Source</summary>

Every call in a tool-bearing reply is dispatched (`packages/core/src/runtime.ts:8772-8809`). `maxToolCalls` is an option of `OmegaRuntimeRunOptions` (`packages/core/src/runtime.ts:1485-1490`). Memory is recalled only while the first messages are built (`packages/core/src/runtime.ts:11097-11118`).

</details>

## Where you meet it

- [Agents](../components/agents.md): `maxTurns`, `toolConcurrency`, `unboundedTurns` and every other option that shapes the loop.
- [Tools](../components/tools.md): what the model is offered on each turn, and what it reads back.
- [Streaming](../components/streaming.md): watch the loop token by token.
- [Limit turns and tool calls](../how-to/agents/limit-turns-and-tool-calls.md): stop a run early and read why it stopped.
- [See your run](../get-started/see-your-run.md): the trace of each step.
- [Cookbook 02](../../../examples/cookbook/02-tool-calling-agent/README.md): a tool-calling agent, run keyless.

## Terms

- [Run](../reference/glossary.md#run)
- [Tool](../reference/glossary.md#tool)
- [Model](../reference/glossary.md#model) and [provider](../reference/glossary.md#provider)
- [Trace](../reference/glossary.md#trace)

## Next steps

<!-- cards cols=3 -->
- [Tool calls and approvals](tool-calls-and-approvals.md): the checks every tool call passes before it runs.
- [The memory model](memory-model.md): what recall adds to the first messages.
- [Workflow execution](workflow-execution.md): when the steps are fixed, a graph instead of a loop.
<!-- /cards -->
