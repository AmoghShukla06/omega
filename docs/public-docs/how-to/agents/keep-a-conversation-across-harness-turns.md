# Keep a conversation across harness turns
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/agents/keep-a-conversation-across-harness-turns/keep-a-conversation.test.ts evidence=ci-replay applies-to=sdk -->

Run one harness task per user turn and pass the transcript so far as `history`, so turn 2 can answer from turn 1.

## When to use

- **A chat on top of the benchmark agent.** You call `runTask` once for each user message ([steps](#steps)).
- **Turn 2 acts as if turn 1 did not happen.** See [The symptom without history](#the-symptom-without-history).

## When not to use

- **An app built with `createOmega`.** Pass `history` to `session.run` instead ([Continue a conversation](continue-a-conversation.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)). The check below needs no API key.
- Read what a task takes: [`AgentTaskInput`](../../production/benchmarking-options.md#agenttaskinput).

## The symptom without history

Each `runTask` call starts a run. A run keeps what it was given and nothing from an earlier call, so a caller that sends only the new message gets a model that has seen only that message. Turn 1 says "My name is Ada." Turn 2 asks "What is my name?" and the model has no way to know, so it can only say it does not know.

Before `history` existed on the task, passing it was not possible, and a multi-turn caller had this symptom on every turn after the first. If your turn 2 behaves this way, send the earlier turns as `history`.

## Steps

<!-- steps -->
### Create the agent once

<!-- include: examples/docs/how-to/agents/keep-a-conversation-across-harness-turns/keep-a-conversation.ts#L3-L8 -->
```ts
import { createHarnessAgent, leanProfile, type AgentTaskResult, type HarnessAgentHandle } from "@omega/agent-harness";
import { createProviderFromModel, type Message, type ModelProvider } from "@omega/core";

export function createChatAgent(model: ModelProvider): HarnessAgentHandle {
  return createHarnessAgent({ provider: model, profile: leanProfile({ webSearch: false }), sandboxKind: "local" });
}
```

### Pass the transcript, then add the turn to it

The transcript is yours to keep. The task does not store it. Send a copy of it as `history`, and after the run, append the user's message and the agent's answer.

<!-- include: examples/docs/how-to/agents/keep-a-conversation-across-harness-turns/keep-a-conversation.ts#L10-L19 -->
```ts
export async function takeTurn(agent: HarnessAgentHandle, transcript: Message[], taskId: string, goal: string): Promise<AgentTaskResult> {
  const result = await agent.runTask({
    taskId,
    sessionId: "chat-1",
    goal,
    history: [...transcript] // (1)
  });
  transcript.push({ role: "user", content: goal }, { role: "assistant", content: result.output }); // (2)
  return result;
}
```

<!-- annotations -->
1. The conversation so far, oldest first. The run puts it between the system message and this turn's `goal`. On turn 1 it is empty, which is the same as leaving `history` out.
2. `output` is the agent's final answer. Append both sides of the turn, in that order, so the next turn sees them.

### Run two turns

<!-- include: examples/docs/how-to/agents/keep-a-conversation-across-harness-turns/keep-a-conversation.ts#L21-L27 -->
```ts
export async function main(model: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")) {
  const agent = createChatAgent(model);
  const transcript: Message[] = []; // (1)
  const first = await takeTurn(agent, transcript, "turn-1", "My name is Ada.");
  const second = await takeTurn(agent, transcript, "turn-2", "What is my name?"); // (2)
  return { first, second, transcript };
}
```

<!-- annotations -->
1. One transcript for the whole conversation. A real service loads it from its own store for each request.
2. Turn 2 carries turn 1's two messages, so the model can answer "Ada".
<!-- /steps -->

<details><summary>Source</summary>

`AgentTaskInput.history` is `readonly Message[]`, the conversation so far, oldest first, passed to the run as core's `RunInput.history` between the system message and `goal` (`packages/agent-harness/src/agent/contract.ts:91-101`). The run input takes a copy of it when the task has one (`packages/agent-harness/src/agent/create-harness-agent.ts:631-634`).

</details>

## Check that it works

The test replays the model, so it needs no key. It runs `main()` against two recorded OpenAI replies, then runs a task with no history:

<!-- verified-by: examples/docs/how-to/agents/keep-a-conversation-across-harness-turns/keep-a-conversation.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/how-to/agents/keep-a-conversation-across-harness-turns/keep-a-conversation.test.ts
```

It asserts three things:

- Turn 2's model request holds turn 1's user message and assistant message, in that order, before turn 2's goal.
- The answer of turn 2 is the replayed "Ada".
- A task with no `history` sends the model only its goal: one user message, and nothing that names Ada.

The packages must be built first, because the example type-checks and resolves against their `dist` output.

## Limits

> [!WARNING]
> **Limits.**
> - A society or verified-society profile passes `history` to each local member run, and its planner reads the user and assistant turns, without tool calls or results, before the goal it plans. A remote A2A member gets its goal only.
> - A repair run, the one retry after a failed completion check, carries its own history: the first run's transcript, which already includes yours. Do not add it again.
> - `history` enters the run's messages as given, ahead of this turn's `goal`, and counts toward the model's context window like any message. Keep long conversations short, or summarise older turns before passing them.
> - `sessionId` groups a conversation's runs and its memory scope. It does not carry the turns; `history` does.

<details><summary>Source</summary>

Which runs get `history` under a society or verified-society profile, and what the planner reads of it, is in the doc comment of the field (`packages/agent-harness/src/agent/contract.ts:96-99`). The repair run starts from the first run's transcript instead of the task's history (`packages/agent-harness/src/agent/create-harness-agent.ts:1356-1367`). The `sessionId` doc comment says it groups multi-turn interaction and memory scope (`packages/agent-harness/src/agent/contract.ts:89-90`).

</details>

## If something goes wrong

- [Model provider errors](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-400-context_length_exceeded): a conversation that has outgrown the model's context window.
- [Running agents](../../help/troubleshooting/running-agents.md): errors a run throws.
- [Societies and subagents](../../help/troubleshooting/societies-and-subagents.md): team runs, which pass `history` to each local member run and give the planner its user and assistant turns.

## Related

<!-- cards -->
- [AgentTaskInput](../../production/benchmarking-options.md#agenttaskinput): every field of one task.
- [@omega/agent-harness](../../reference/packages/agent-harness.md): the package reference.
- [Continue a conversation](continue-a-conversation.md): the same idea for an `OmegaApp` session.
<!-- /cards -->
