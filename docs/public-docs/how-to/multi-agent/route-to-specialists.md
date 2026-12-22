# Route tickets to specialist agents
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma2/route-to-specialists.ts applies-to=sdk -->

Send each support ticket to the specialist agents its fields call for, and everything else to a generalist, when your help desk already labels tickets with a priority and a category.

## When to use

- **Tickets carry a category or priority** that picks the specialist ([steps](#steps)).
- **Some tickets need two specialists,** such as an urgent billing fault ([Check that it works](#check-that-it-works)).
- **A model should classify tickets** that carry no category ([Variations](#variations)).

<details><summary>Source</summary>

The live test runs the page's router, unchanged, on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma2/route-to-specialists.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI every ticket took the route above and succeeded. The workflow's agents name `openai:gpt-4o-mini`, so the test registers the real model under that id and runs the page's definitions unchanged. The OpenAI command under [Variations](#variations) runs in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **The front desk is a model that talks to the user** ([Hand off between agents](hand-off-between-agents.md)).
- **Every ticket goes to every specialist** ([Fan out research](fan-out-research.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Workflows](../../orchestration/workflows.md), in particular [Edges and conditions](../../orchestration/workflows.md#edges-and-conditions).
- To run on OpenAI, an `OPENAI_API_KEY`. The check below replays recorded responses and needs no key.
- If a model should read the ticket and pick the specialist, see the classifier under Variations, or let a triage agent [hand off](hand-off-between-agents.md).

## Steps

<!-- steps -->
### Define the specialists

Each specialist is an agent with its own instructions. All three use the same model string.

<!-- include: examples/docs/how-to/multi-agent/hma2/route-to-specialists.ts#L4-L28 -->
```ts
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge
} from "@omega/core";

// Step 1: the specialists.
const specialist = (id: string, instructions: string) => ({
  id,
  name: id,
  instructions,
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});

export const specialists = {
  oncall: specialist("oncall", "You are the on-call engineer. Say what you check first."),
  billing: specialist("billing", "You are the billing specialist. Say how you fix the charge."),
  general: specialist("general", "You are a support generalist. Answer in one sentence.")
};
```

<!-- annotations -->
1. `tools: []` offers the agent no tools. In a run with more than one agent, an agent with no `tools` key is offered none too; `tools: "all"` offers every tool the app has.

### Build the router

A decision step copies the fields to route on into its output. Each branch edge tests one field of that output, and every branch that matches runs. The fallback edge runs only when no branch matched.

<!-- include: examples/docs/how-to/multi-agent/hma2/route-to-specialists.ts#L31-L67 -->
```ts
export const router = defineWorkflow({
  id: "ticket-router",
  name: "Ticket router",
  outputNodeId: "final",
  steps: [
    inputStep(),
    decisionStep("route", {
      input: { priority: "{{input.priority}}", category: "{{input.category}}" } // (1)
    }),
    agentStep("oncall", specialists.oncall, { inputFrom: "input.text" }),
    agentStep("billing", specialists.billing, { inputFrom: "input.text" }),
    agentStep("general", specialists.general, { inputFrom: "input.text" }),
    outputStep("final", {
      input: {
        ticket: "{{input.id}}",
        oncall: "{{nodes.oncall.content}}", // (2)
        billing: "{{nodes.billing.content}}",
        general: "{{nodes.general.content}}"
      }
    })
  ],
  edges: [
    workflowEdge("input", "route"),
    workflowEdge("route", "oncall", {
      kind: "branch",
      condition: { path: "output.priority", equals: "urgent" }
    }),
    workflowEdge("route", "billing", {
      kind: "branch",
      condition: { path: "output.category", equals: "billing" }
    }),
    workflowEdge("route", "general", { kind: "fallback" }), // (3)
    workflowEdge("oncall", "final"),
    workflowEdge("billing", "final"),
    workflowEdge("general", "final")
  ]
});
```

<!-- annotations -->
1. The decision step's output is exactly this object, so the edges test `output.priority` and `output.category`. A field the ticket lacks becomes `null`.
2. A specialist that did not run reads as `null`.
3. The router's "else".

### Route the tickets

One app runs every ticket. The app needs a provider whose id is the agents' `model`, here built from the same string.

<!-- include: examples/docs/how-to/multi-agent/hma2/route-to-specialists.ts#L70-L87 -->
```ts
export const TICKETS = [
  { id: "T-1001", priority: "normal", category: "billing", text: "I was charged twice in March." },
  { id: "T-1002", priority: "urgent", category: "outage", text: "The dashboard returns 502." },
  { id: "T-1003", priority: "urgent", category: "billing", text: "Checkout fails for EU cards." },
  { id: "T-1004", priority: "normal", category: "how-to", text: "How do I export to CSV?" }
];

export async function main(tickets = TICKETS) {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const runs = [];
  for (const ticket of tickets) {
    const run = await app.runWorkflow(router, ticket);
    const handledBy = run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
    console.log(`${ticket.id} -> ${handledBy.join(" + ")} (${run.status})`);
    runs.push(run);
  }
  return runs;
}
```
<!-- /steps -->

Each specialist is shown its own instructions as the system prompt and only the ticket's `text`, because `inputFrom: "input.text"` selects that one value.

<details><summary>Source</summary>

A decision step outputs its resolved input (`packages/core/src/workflow.ts:2551-2553`); `inputFrom` and `input` templates (`packages/core/src/workflow.ts:3652-3684`); every matching non-fallback edge is taken, and fallback edges only when none matched (`packages/core/src/workflow-scheduling.ts:90-112`); `tools: []` on an agent step (`packages/core/src/workflow.ts:2650-2658`); the provider id an agent's `model` must match (`packages/core/src/types.ts:1114-1119`).

</details>

## Check that it works

Run the router on four tickets against recorded OpenAI responses. It prints who handled each ticket, then the output of `T-1003`:

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/route-to-specialists.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/route-to-specialists-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/route-to-specialists-output.ts -->
```text
T-1001 -> billing (succeeded)
T-1002 -> oncall (succeeded)
T-1003 -> oncall + billing (succeeded)
T-1004 -> general (succeeded)
{
  "ticket": "T-1003",
  "oncall": "I check the load balancer health first, then page the incident channel.",
  "billing": "I refund the duplicate charge and confirm it by email.",
  "general": null
}
```

`T-1003` is urgent and about billing, so both branches matched and both specialists answered in the same superstep. Branch edges are not if/else. The test also checks what each model call was shown, and that a ticket marked `"Urgent"`, or one with neither field, goes to the generalist.

## Variations

<!-- tabs -->
<!-- tab: On OpenAI -->
> [!CAUTION]
> This calls the OpenAI API and bills your account: one call per specialist that runs, five for the four tickets.

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/route-to-specialists.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
OPENAI_API_KEY="<your key>" node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs examples/docs/how-to/multi-agent/hma2/route-to-specialists.ts
```
<!-- tab: Let a model pick -->
A classifier agent labels the ticket, and the decision step routes on its answer. A condition compares exactly, so an answer such as `Billing.` matches no branch and reaches the fallback.

<!-- include: examples/docs/how-to/multi-agent/hma2/route-to-specialists.ts#L89-L120 -->
```ts
// Variation: a model reads the ticket and names the category; the decision step routes on it.
export const classifier = specialist(
  "classifier",
  "Label the support ticket as billing, outage or other. Answer with the label only."
);
const when = (category: string) =>
  ({ kind: "branch", condition: { path: "output.category", equals: category } }) as const;

export const modelRouter = defineWorkflow({
  id: "ticket-model-router",
  name: "Ticket router (model)",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("classify", classifier, { inputFrom: "input.text" }),
    decisionStep("route", { input: { category: "{{nodes.classify.content}}" } }), // (1)
    agentStep("oncall", specialists.oncall, { inputFrom: "input.text" }),
    agentStep("billing", specialists.billing, { inputFrom: "input.text" }),
    agentStep("general", specialists.general, { inputFrom: "input.text" }),
    outputStep("final")
  ],
  edges: [
    workflowEdge("input", "classify"),
    workflowEdge("classify", "route"),
    workflowEdge("route", "oncall", when("outage")),
    workflowEdge("route", "billing", when("billing")),
    workflowEdge("route", "general", { kind: "fallback" }), // (2)
    workflowEdge("oncall", "final"),
    workflowEdge("billing", "final"),
    workflowEdge("general", "final")
  ]
});
```

<!-- annotations -->
1. The classifier's answer, a string, becomes the field the branches test.
2. Takes every answer that is not exactly `outage` or `billing`.
<!-- tab: From the terminal -->
Save the graph as a workflow file and each specialist as an agent spec file, then run one ticket with `omega workflow run router.workflow.json --spec <agent>.agent.json --input-json '<ticket>'`. [Cookbook 36](../../../../examples/cookbook/36-support-ticket-router/README.md) ships the files and the commands. Without `--spec`, the run fails at the first specialist.
<!-- /tabs -->

<details><summary>Source</summary>

A whole-value template keeps the value, and by default a condition compares JSON exactly (`packages/core/src/workflow.ts:4914-4922`, `packages/core/src/workflow-scheduling.ts:114-195`); the classifier run, with `Billing.` falling back, is `examples/docs/how-to/multi-agent/hma2/route-to-specialists.test.ts:112-130`. The CLI run of the same graph and the missing `--spec` failure: `examples/cookbook/36-support-ticket-router/index.test.mjs:93-120`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A condition has no substring or pattern test. To route on one, compute it in a tool step and branch on the tool's output. [AgentWorkflowCondition](../../orchestration/workflows-options.md#agentworkflowcondition)
> - A specialist runs to completion unless its step sets `config.timeoutMs` or the run's `signal` fires; a tool that ignores the abort signal keeps running in the background after its step fails.

<details><summary>Source</summary>

A condition's tests (`packages/core/src/workflow-scheduling.ts:114-195`), and `not` (`packages/core/src/workflow-scheduling.ts:90-104`).

</details>

## If something goes wrong

- **The run fails at the first specialist with `No provider is registered for model 'openai:gpt-4o-mini'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.`** The app has no provider with that id. Pass `createProviderFromModel("openai:gpt-4o-mini")` to `createOmega`, as in the last step.
- **A ticket reaches the generalist instead of a specialist.** Read the `route` step's output in `run.steps`: the value differs from the condition in case or type, or is `null` because the ticket lacks the field.
- **A specialist calls another specialist's tools.** Its `tools` list names them or is `"all"`. Give every agent an explicit `tools` list. [`tools`](../../components/agents.md#tools).

More errors are listed under [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).

<details><summary>Source</summary>

The contract check that names the missing provider: `packages/core/src/agent-contract.ts:1007-1014`. The failed step and its error: `examples/docs/how-to/multi-agent/hma2/route-to-specialists.test.ts:91-97`.

</details>

## Related

<!-- cards -->
- [Cookbook 36](../../../../examples/cookbook/36-support-ticket-router/README.md): the same router, with agent spec files and the CLI.
- [Workflows](../../orchestration/workflows.md): every step kind, edge and checkpoint.
- [OmegaWorkflowEdgeOptions](../../orchestration/workflows-options.md#omegaworkflowedgeoptions): an edge's `kind` and `condition`, and every condition test.
- [OmegaAgentWorkflowStepOptions](../../orchestration/workflows-options.md#omegaagentworkflowstepoptions): `inputFrom`, `input` and the other agent-step options.
- [Workflow patterns](../../concepts/workflow-patterns.md): routing next to the other ways of combining agents.
<!-- /cards -->
