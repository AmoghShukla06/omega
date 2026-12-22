# Simulate conversations
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp2/simulate-conversations/check.test.ts applies-to=cli -->

Play a scripted multi-turn conversation against your agent with `omega simulate` and judge every turn, so a change that breaks a follow-up question fails before a customer finds it.

## When to use

- **A follow-up question must still work** after a change ([steps](#steps)).
- **The agent should remember earlier turns** ([Let the agent remember earlier turns](#let-the-agent-remember-earlier-turns)).
- **CI should judge every turn** of a scripted conversation ([Run the simulation on your model](#run-the-simulation-on-your-model)).

<details><summary>Source</summary>

The live test runs `simulate.sh` as written, with the `OMEGA_MODEL_*` variables pointed at a real model and its own two-line `omega` script first on `PATH`, of the same shape as [An `omega` command for scripts and CI](../../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci): `OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/production/hp2/simulate-conversations/simulate.live.test.ts` (Ollama; `OMEGA_DOCS_LIVE_GATEWAY=vertex` for Vertex AI). CI does not run it. Gemini 3.5 Flash passed both turns. `qwen2.5:3b` passed in no recorded run, and failed in two ways. Some runs failed the follow-up turn on `offers-refund` (score 0.667 or 0.833). In others its first reply was empty, so the run stopped at turn 1 with no result ([If something goes wrong](#if-something-goes-wrong)). Both exit 1, which fails a CI step, and the test accepts either.

</details>

## When not to use

- **One question and one answer.** An eval suite is simpler ([Write an eval suite](write-an-eval-suite.md)).
- **Users write the conversation, not a script.** Judge real runs ([Run online evals](run-online-evals.md)).

## Before you start

- A built checkout, with `omega` on your `PATH`, not a shell function ([CLI](../../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci)).
- An agent spec. The example project is `examples/docs/how-to/production/hp2/simulate-conversations/project/`.
- An OpenAI-compatible endpoint for your model, and its key. Every turn makes at least one model call.
- Read [Simulate a conversation](../../production/testing.md#simulate-a-conversation) for the scenario format in code.

## Steps

<!-- steps -->
### Script the conversation

Each turn is what the user says next, with judges for the agent's answer. The scenario's `judges` run on every turn, before the turn's own:

<!-- include: examples/docs/how-to/production/hp2/simulate-conversations/project/omega.simulation.json -->
```json
{
  "id": "late-order",
  "name": "A late order, then a follow-up",
  "persona": {
    "id": "busy-customer",
    "name": "Busy customer",
    "traits": ["terse", "does not repeat details"],
    "goals": ["Find out where order A-100 is", "Know what happens if it never arrives"]
  },
  "judges": [
    { "id": "no-run-failure", "kind": "trace.excludes", "params": { "kinds": ["run.failed"] } }
  ],
  "turns": [
    {
      "id": "where-is-it",
      "input": "Where is my order A-100? It was due on Monday.",
      "judges": [
        { "id": "names-order", "kind": "output.contains", "params": { "text": "A-100" } }
      ]
    },
    {
      "id": "follow-up",
      "input": "And if it still hasn't arrived by Friday?",
      "judges": [
        { "id": "remembers-order", "kind": "output.contains", "params": { "text": "A-100" } },
        { "id": "offers-refund", "kind": "output.contains", "params": { "text": "refund" } }
      ]
    }
  ]
}
```

The follow-up does not name the order, so it tests whether the agent kept track. The `persona` is recorded in each turn's run metadata; the model does not see it, and the turns do not change with the answers.

### Let the agent remember earlier turns

Every turn is a separate run of the agent, in one session, and the model receives only that turn's input as the user message. Earlier turns reach it through session memory:

<!-- include: examples/docs/how-to/production/hp2/simulate-conversations/project/omega.agent.json -->
```json
{
  "id": "order-desk",
  "name": "Order desk",
  "instructions": "Answer questions about orders in one sentence. Name the order you are talking about.",
  "model": "openai:gpt-4o-mini",
  "memory": {
    "enabled": true,
    "scopes": ["session"],
    "writeUserMessages": true,
    "writeAssistantMessages": true
  }
}
```

After each turn the runtime stores the input and the answer. Before the next model call, it recalls the matching records into the system prompt. [Memory in agents](../../memory/in-agents.md) explains every field.

### Run the simulation on your model

Set `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL` and `OMEGA_MODEL_API_KEY`, then play the scenario from the project directory:

<!-- verified-by: examples/docs/how-to/production/hp2/simulate-conversations/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp2/simulate-conversations/project/simulate.sh#L6-L7 -->
```bash
omega simulate --spec omega.agent.json --scenario omega.simulation.json \
  --provider chat-completions --provider-id openai:gpt-4o-mini
```

The command exits 1 when any turn fails, so a CI job that runs `bash simulate.sh` fails with it. `--provider-id` must equal the spec's `model`.

### Read why a turn failed

`--json` prints each turn's answer, and each judge's `passed`, `score` and `reason`, under `turns[]`, with the `sessionId` the turns shared:

<!-- verified-by: examples/docs/how-to/production/hp2/simulate-conversations/check.test.ts -->
```bash
omega simulate --spec omega.agent.json --scenario omega.simulation.json \
  --provider chat-completions --provider-id openai:gpt-4o-mini --json > simulation.json
```
<!-- /steps -->

<details><summary>Source</summary>

One session for the whole scenario, unless it sets `sessionId`: `packages/core/src/simulation.ts:120`. Each turn is a run with that turn's input only, and the persona goes into the run's metadata: `packages/core/src/simulation.ts:262-298`, which also merges the judges and decides the turn. The command and its exit code: `packages/cli/src/cli-main.ts:6204-6241`. The JSON fields: `packages/core/src/simulation.ts:440-470`.

</details>

## Check that it works

CI plays the scenario against a stand-in OpenAI-compatible endpoint that names the order in a follow-up only when its system prompt holds the order number. It runs `simulate.sh` without the spec's `memory` block, then as committed:

<!-- verified-by: examples/docs/how-to/production/hp2/simulate-conversations/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/simulate-conversations/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/simulate-conversations/check.ts -->
```text
$ bash simulate.sh   # with the memory block removed from the spec
Simulation: late-order
Provider: openai:gpt-4o-mini
Spec: omega.agent.json
Scenario: omega.simulation.json
Result: failed (1/2 turns, score 0.833)

- where-is-it: passed score=1.000 trace=<trace id>
- follow-up: failed score=0.667 trace=<trace id>; failed: remembers-order
(exit 1)
$ bash simulate.sh
Simulation: late-order
Provider: openai:gpt-4o-mini
Spec: omega.agent.json
Scenario: omega.simulation.json
Result: passed (2/2 turns, score 1.000)

- where-is-it: passed score=1.000 trace=<trace id>
- follow-up: passed score=1.000 trace=<trace id>
(exit 0)
```

Without memory, the follow-up reached the model as "And if it still hasn't arrived by Friday?" and nothing else, so the answer promised a refund for "your order". With memory, the first turn's question was in the second call's system prompt, and the answer named order A-100.

## Variations

<!-- tabs -->
<!-- tab: In code -->
`app.simulate(scenario)` plays the same scenario, as JSON or in the shorthand form with `expectedOutputContains` on each turn. [Simulate a conversation](../../production/testing.md#simulate-a-conversation) shows it, and [its options](../../production/testing.md#definesimulationscenariooptions) list every field.
<!-- tab: Pick instructions -->
Add `"simulationScenarios": ["omega.simulation.json"]` to an `omega optimize` plan, and every candidate plays the scenario too. [Optimize a prompt or workflow](optimize-a-prompt-or-workflow.md#variations) shows the plan.
<!-- tab: No API key -->
With no provider flags, `omega simulate` runs on the built-in `echo` model, and the spec's `model` must be `echo`. Echo repeats each input, which checks that the spec and the scenario load, not what the agent answers.
<!-- /tabs -->

<details><summary>Source</summary>

`app.simulate` takes a `SimulationScenario` or the shorthand form: `packages/core/src/framework.ts:1152`, `packages/core/src/framework.ts:2518-2522`. A plan's `simulationScenarios` are files, read relative to the plan: `packages/cli/src/cli-main.ts:6329-6331`, and every candidate plays them: `packages/core/src/optimization.ts:196-199`. The CLI's default provider is `echo`: `packages/cli/src/cli-main.ts:7733-7737`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The user's turns are fixed. No model plays the user, so the conversation cannot follow what the agent says.
> - Turns share a session, not a message history. An agent without session memory answers every turn as if it were the first.
> - Each turn runs once, and a model error stops the simulation without printing the turns that ran.

<details><summary>Source</summary>

The turns run in order from the scenario, and a run that throws is not caught: `packages/core/src/simulation.ts:139-141`, `packages/core/src/simulation.ts:270-286`.

</details>

## If something goes wrong

- **`SimulationScenario requires at least one turn.`** The scenario's `turns` is empty or missing. The command stops before any model call.
- **`No provider is registered for model '…'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.`** `--provider-id` is missing or differs from the spec's `model`.
- **`The model returned no user-visible content during turn 1.`** The model's reply was empty, so the simulation stopped there, printed no result, and exited 1. Small local models such as `qwen2.5:3b` do this on some runs; run it again, or use a larger model.
- [Evals and releases](../../help/troubleshooting/evals-and-releases.md): a scenario or judge that does not load.

## Related

<!-- cards -->
- [Testing: simulate a conversation](../../production/testing.md#simulate-a-conversation): scenarios in code, and every field.
- [Evals: simulation and optimization](../../production/evals.md#simulation-and-optimization): simulations next to the optimizer.
- [Memory in agents](../../memory/in-agents.md): what the runtime stores and recalls between turns.
- [Cookbook 61 · Simulation and optimization](../../../../examples/cookbook/61-simulation-and-optimization/README.md): simulate, optimize and re-simulate a support agent.
<!-- /cards -->
