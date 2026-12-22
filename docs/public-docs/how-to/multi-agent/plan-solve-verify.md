# Plan, solve and verify
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma1/plan-solve-verify.ts applies-to=sdk -->

Run a planner, a solver and a verifier in a fixed order with `defineTeam`, when every answer should be checked by a second agent with its own tool before you use it.

## When to use

- **An answer must be checked before it is used,** such as a price quote ([steps](#steps)).
- **Planning, doing and checking need different instructions** or tools ([Write the three agents](#write-the-three-agents)).
- **You accept only a `VERIFIED` verdict** ([Check that it works](#check-that-it-works)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma1/plan-solve-verify.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI: `status: succeeded`, `verdict: VERIFIED. The calculated total is $64.80.`, `accepted: true`. The workflow's agents name `openai:gpt-4o-mini`, so the test registers the real model under that id and runs the page's definitions unchanged. The OpenAI command below has a key-gated live test, `examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts`; it has not been run: no OpenAI key was available.

</details>

## When not to use

- **A program can check the answer.** Run the check instead of a verifier agent ([Verify a task tree](verify-a-task-tree.md)).
- **One agent with a tool is enough** ([Define a validated tool](../tools/define-a-validated-tool.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Teams](../../orchestration/handoffs-and-teams.md#teams) for how a [team](../../reference/glossary.md#team) passes work along.
- The check below needs no API key. To run the team on OpenAI, you need `OPENAI_API_KEY`.

## Steps

<!-- steps -->
### Give the solver and the verifier their tools

The solver prices an order. The verifier gets its own tool, which recomputes the total from the catalog:

<!-- include: examples/docs/how-to/multi-agent/hma1/plan-solve-verify.ts#L4-L43 -->
```ts
import { agent, createOmega, createProviderFromModel, defineTeam, tool } from "@omega/core";

type Line = { item: "widget" | "gadget"; quantity: number };
const CATALOG_USD = { widget: 10, gadget: 25 };
const lines = {
  type: "array",
  minItems: 1,
  items: {
    type: "object",
    properties: {
      item: { type: "string", enum: ["widget", "gadget"] },
      quantity: { type: "integer", minimum: 1 }
    },
    required: ["item", "quantity"],
    additionalProperties: false
  }
};
function totalUsd(order: Line[], taxPercent: number): number {
  const subtotal = order.reduce((sum, { item, quantity }) => sum + CATALOG_USD[item] * quantity, 0);
  return Math.round(subtotal * (100 + taxPercent)) / 100;
}

export const priceOrder = tool({
  name: "price_order",
  description: "Price order lines from the catalog, add sales tax, and return the total in USD.",
  inputSchema: { lines, taxPercent: "number" },
  execute: (input: { lines: Line[]; taxPercent: number }) => ({
    totalUsd: totalUsd(input.lines, input.taxPercent)
  })
});
export const checkQuote = tool({
  name: "check_quote",
  description: "Recompute an order's total from the catalog and compare it with a claimed total.",
  inputSchema: { lines, taxPercent: "number", claimedUsd: "number" },
  execute: (input: { lines: Line[]; taxPercent: number; claimedUsd: number }) => {
    const expectedUsd = totalUsd(input.lines, input.taxPercent); // (1)
    const ok = Math.abs(expectedUsd - input.claimedUsd) < 0.005;
    return { ok, expectedUsd, claimedUsd: input.claimedUsd };
  }
});
```

<!-- annotations -->
1. The check does not reuse the solver's numbers, so a wrong quote cannot pass by repeating them.

### Write the three agents

<!-- include: examples/docs/how-to/multi-agent/hma1/plan-solve-verify.ts#L46-L66 -->
```ts
export const planner = agent({
  id: "planner",
  name: "Planner",
  instructions: "Turn the question into a plan. Restate every item, its quantity and the tax rate.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});
export const solver = agent({
  id: "solver",
  name: "Solver",
  instructions: "Price the plan with price_order. End with: QUOTE: <lines> | tax <n>% | total $<n>",
  model: "openai:gpt-4o-mini",
  tools: [priceOrder]
});
export const verifier = agent({
  id: "verifier",
  name: "Verifier",
  instructions: "Check the quote with check_quote. Reply VERIFIED or REJECTED, with the totals.",
  model: "openai:gpt-4o-mini",
  tools: [checkQuote]
});
```

<!-- annotations -->
1. `tools: []` offers none. In a team, which runs more than one agent, an agent with no `tools` key is offered none too; `tools: "all"` offers every tool of the app, here both tools.

With `handoff: "previous"`, each agent after the first is shown only the previous agent's answer, as its one user message. The planner restates every item and the tax rate because the solver does not see the question.

### Define the team and run it

<!-- include: examples/docs/how-to/multi-agent/hma1/plan-solve-verify.ts#L69-L75 -->
```ts
export async function main(question = "What do a widget and two gadgets cost with 8% sales tax?") {
  const team = defineTeam({ name: "Purchasing team", agents: [planner, solver, verifier], handoff: "previous" }); // (1)
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [planner, solver, verifier] // (2)
  });
  const run = await app.runWorkflow(team, question);
```

<!-- annotations -->
1. A plain workflow graph: `input`, one agent step per agent in order, and `final`, which holds the last agent's answer.
2. The graph names each agent's tools but does not carry their code. `defineTeam` keeps the agents beside the graph, so `app.runWorkflow(team)` runs with their tools even without this line. Registering them on the app also lets you run each agent on its own with `app.run`.

### Accept only a verified answer

<!-- include: examples/docs/how-to/multi-agent/hma1/plan-solve-verify.ts#L78-L83 -->
```ts
  const verdict = typeof run.output === "string" ? run.output : "";
  const accepted = run.status === "succeeded" && verdict.startsWith("VERIFIED"); // (1)
  console.log(`status: ${run.status}`);
  console.log(`verdict: ${verdict}`);
  console.log(`accepted: ${accepted}`);
  return { run, accepted };
```

<!-- annotations -->
1. The verifier's verdict is only its answer: a team has no gate, and the run succeeds when the verifier rejects the quote. Your code decides.
<!-- /steps -->

<details><summary>Source</summary>

`defineTeam` builds the nodes, with `handoff: "previous"` each agent's `inputFrom` of the previous agent's content, and the edges, and keeps its agents beside the returned graph (`packages/core/src/framework.ts:3803-3861`). `app.runWorkflow` reads those agents back (`packages/core/src/framework.ts:5611-5616`) and registers their tools and the tools of `options.agents` (`packages/core/src/framework.ts:2423-2425`). `tools: []` on an agent step (`packages/core/src/workflow.ts:2650-2658`). A failed step ends the run once its superstep settles (`packages/core/src/workflow.ts:1720-1739`).

</details>

## Check that it works

The check runs the team twice against recorded OpenAI replies. In the second run the solver reports the subtotal as the total:

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/plan-solve-verify.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/plan-solve-verify-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/plan-solve-verify-check.ts -->
```text
a correct quote
status: succeeded
verdict: VERIFIED: total $64.80 matches the catalog.
accepted: true
a wrong quote
status: succeeded
verdict: REJECTED: claimed $60.00, expected $64.80.
accepted: false
```

Both runs report `succeeded`; only the verdict tells them apart. The test also checks that the agents ran one per superstep, that the solver and the verifier did not see the question, and that each agent was offered only its own tools.

## Variations

- **Give a later agent the question too.** By default a team passes the question and the previous answer; this example sets `handoff: "previous"` to pass only the previous answer. `"transcript"` passes every earlier answer; see [every option of `defineTeam`](../../orchestration/handoffs-and-teams-options.md#defineteamoptions). For any other input, build the graph with `defineWorkflow` and give that step an input template such as `Question: {{input}} Quote: {{nodes.solver.content}}`; see [Workflows](../../orchestration/workflows.md).
- **Run a copy of the graph.** A copy (`{ ...team }`, or a graph read back from JSON) carries no agents. Pass them to the run: `app.runWorkflow(copy, question, { agents: [planner, solver, verifier] })` registers their tools the same way as `createOmega({ agents })`.
- **Score how the agents cooperated.** A team stores a protocol in its metadata that an eval suite can check; see [Team protocols](../../orchestration/handoffs-and-teams-protocols.md#team-protocols).

To run the team on OpenAI, set `OPENAI_API_KEY` and run the example file.

> [!CAUTION]
> This calls the OpenAI API with your key, and OpenAI bills your account: usually five model calls, one for the planner and two each for the solver and the verifier.

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
node --import tsx examples/docs/how-to/multi-agent/hma1/plan-solve-verify.ts
```

<details><summary>Source</summary>

A step's `input` template is filled from the workflow state (`packages/core/src/workflow.ts:3682-3684`). `defineTeam` stores its protocol with the graph (`packages/core/src/framework.ts:3813-3816`, `packages/core/src/framework.ts:3855`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - By default later agents see the question and the previous answer; this example sets `handoff: "previous"`, which hides the question. `"transcript"` adds earlier answers. No mode passes on earlier tool results.
> - A team is strictly sequential, and one failed agent stops it: later agents do not run.
> - A live model can skip its tool and answer anyway. Treat an answer without a tool result as unverified.

## If something goes wrong

- **The solver's step fails with `Agent contract blocked: $.tools[0]: No tool is registered for 'price_order'.`** You ran a copy of the team graph, which carries no tool code. Register the agents on the app, or pass them in `options.agents`.
- [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md): a step fails or a run stops.

## Related

<!-- cards -->
- [Handoffs and teams](../../orchestration/handoffs-and-teams.md): teams and their protocols; [every option of `defineTeam`](../../orchestration/handoffs-and-teams-options.md#defineteamoptions).
- [Cookbook 46](../../../../examples/cookbook/46-planner-solver-verifier-team/README.md): the same team with two solver tools and a failed model call.
- [Hand off between agents](hand-off-between-agents.md): a model chooses the next agent instead.
- [Review research with a society](review-research-with-a-society.md): a reviewer that works from a plan of subtasks.
<!-- /cards -->
