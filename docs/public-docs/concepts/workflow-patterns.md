# Workflow patterns
<!-- page: type=concept status=ready -->

Most agent systems are built from a few patterns: prompt chaining, parallelization, routing, orchestrator and workers, evaluator and optimizer, and the plain agent loop. This page maps each pattern to the Omega primitive that implements it and to a recipe that runs it with no API key.

```mermaid title="Choosing a pattern"
flowchart TD
  check{Must a check<br/>accept the answer<br/>before it counts?}
  check -->|yes| evalopt[Evaluator and<br/>optimizer]
  check -->|no| known{Do you know<br/>the steps before<br/>the run?}
  known -->|yes| shape{How do the<br/>steps connect?}
  shape -->|in turn| chain[Prompt<br/>chaining]
  shape -->|at once| par[Parallelization]
  shape -->|by input| route[Routing]
  known -->|no| split{Does the work<br/>split into parts?}
  split -->|yes| ow[Orchestrator<br/>and workers]
  split -->|no| loop[Agent<br/>loop]
```

## When to use

Pick the pattern that leaves the model the fewest decisions and still does the job:

| Your task | Pattern | Who decides the steps | Tested example |
| --- | --- | --- | --- |
| Steps in a known order, each on the last one's output | Prompt chaining | You | [Planner, solver, verifier team](../../../examples/cookbook/46-planner-solver-verifier-team/README.md) |
| Independent steps, then one step that combines them | Parallelization | You | [Parallel research fan-out](../../../examples/cookbook/37-parallel-research-fanout/README.md) |
| Different inputs need different handlers | Routing | A decision step, or the model with a handoff | [Support-ticket router](../../../examples/cookbook/36-support-ticket-router/README.md) |
| The split is only known at run time | Orchestrator and workers | The lead model | [Delegate to a society from an agent](../../../examples/cookbook/48-delegate-to-society-tool/README.md) |
| An answer counts only once a check accepts it | Evaluator and optimizer | Your check | [Verified task tree with a reviewer](../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) |
| The model must choose every step | The agent loop | The model | [Tool-calling agent](../../../examples/cookbook/02-tool-calling-agent/README.md) |

- **You are designing a new agent system:** start at the top of the table and move down only when the task needs it. The tutorial [Plan, execute and check](../tutorials/plan-and-execute.md) moves down it step by step.
- **You come from another framework:** find its pattern name in [How it works](#how-it-works).
- **You want to see routing run:** the [Routing](#routing) example runs one graph on four tickets, and one goes two ways.

## When not to use

- **You already know which primitive you need:** go to [Workflows](../orchestration/workflows.md), [Handoffs and teams](../orchestration/handoffs-and-teams.md) or [Societies](../orchestration/society.md).
- **You want how a graph runs, not which shape to pick:** see [Workflow execution](workflow-execution.md).

## Why it exists

The less a model decides, the cheaper, faster and more testable a system is. A fixed chain of steps can be tested step by step; an agent that plans its own steps cannot be tested the same way. So start with the pattern that leaves the model the fewest decisions and still does the job, and move down the diagram only when the task needs it.

The patterns are not exclusive. A workflow step can be an agent running its own loop, and an orchestrator's workers can be chains. Each pattern names the shape of one layer.

## How it works

| Pattern | What it is | In Omega | Recipe |
| --- | --- | --- | --- |
| Prompt chaining | Each step's output is the next step's input | `defineTeam`, or `defineWorkflow` with agent steps | [Planner, solver, verifier team](../../../examples/cookbook/46-planner-solver-verifier-team/README.md) |
| Parallelization | Independent steps run at once, then one step combines them | Fan-out edges and a join node in `defineWorkflow`; `toolConcurrency` for read-only tool calls within one turn | [Parallel research fan-out](../../../examples/cookbook/37-parallel-research-fanout/README.md), [Parallel read-only research agent](../../../examples/cookbook/21-parallel-readonly-research/README.md) |
| Routing | A decision sends the input to the right handler | `decisionStep` with `branch` and `fallback` edges; or a handoff chosen by the model | [Support-ticket router](../../../examples/cookbook/36-support-ticket-router/README.md), [Triage desk with handoffs](../../../examples/cookbook/45-triage-handoff-desk/README.md) |
| Orchestrator and workers | A lead model splits the task at run time and hands the parts to workers | `createDelegateSocietyTool` gives a lead agent the `delegate_to_society` tool; `runSociety` runs a society directly | [Delegate to a society from an agent](../../../examples/cookbook/48-delegate-to-society-tool/README.md), [Society tree and elastic workers](../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) |
| Evaluator and optimizer | An answer counts only once a check accepts it; otherwise it is revised | `runVerifiedTaskTree`; `omega optimize` for instructions | [Verified task tree with a reviewer](../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md), [Simulation and optimization](../../../examples/cookbook/61-simulation-and-optimization/README.md) |
| The agent loop | One model decides every step, calling tools and stopping when it answers | `runAgent` with tools, bounded by `maxTurns` | [Tool-calling agent](../../../examples/cookbook/02-tool-calling-agent/README.md) |

## Prompt chaining

Other frameworks also call this a chain or a pipeline. By default, a `defineTeam` graph passes each agent the original question and the previous agent's answer. Set `handoff: "previous"` to pass only the previous answer, or `handoff: "transcript"` to include the question and all earlier answers. For other values, build the graph with `defineWorkflow` and pick them with `input` or `inputFrom` templates.

Run it: the [Planner, solver, verifier team](../../../examples/cookbook/46-planner-solver-verifier-team/README.md) recipe, and the how-to [Plan, solve and verify](../how-to/multi-agent/plan-solve-verify.md).

<details><summary>Source</summary>

By default a team passes each agent the original input and the previous agent's content; `handoff: "previous"` passes only the previous content (`packages/core/src/framework.ts:3803-3878`).

</details>

## Parallelization

Other frameworks also call this fan-out and join. Nodes that share a parent run in the same superstep, and a join waits for the scheduled branches that can reach it. Several matched edges produce `{ inputs: [...] }`; one matched edge gives its bare output unless you set `joinInput: "array"` ([Workflow execution](workflow-execution.md)). Within one agent turn, `toolConcurrency` runs explicitly read-only calls at the same time when they need no approval and carry no serial or reuse-until-mutation marker.

Run it: the [Parallel research fan-out](../../../examples/cookbook/37-parallel-research-fanout/README.md) and [Parallel read-only research agent](../../../examples/cookbook/21-parallel-readonly-research/README.md) recipes, and the how-tos [Fan out research](../how-to/multi-agent/fan-out-research.md) and [Run read-only tools in parallel](../how-to/tools/run-read-only-tools-in-parallel.md).

<details><summary>Source</summary>

Fan-out and joins: `packages/core/src/workflow.ts:1485-1489`, `packages/core/src/workflow-scheduling.ts:42-88`. Read-only calls fan out up to `toolConcurrency` (`packages/core/src/runtime.ts:8739-8809`).

</details>

## Routing

A decision node passes its input on, and conditioned edges test it. Every `branch` edge whose condition matches is taken, and the `fallback` edge only when none did. In the example, one ticket is both urgent and about billing, and it goes both ways:

<!-- include: examples/docs/concepts/a/workflow-routing.ts#L4-L63 -->
```ts
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  decisionStep,
  defineWorkflow,
  inputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

export async function main() {
  const queue = (team: string) =>
    tool({
      name: `queue_for_${team}`,
      description: `Put a ticket in the ${team} queue.`,
      inputSchema: { text: "string" },
      execute: ({ text }: { text: string }) => ({ team, text })
    });
  const router = defineWorkflow({
    name: "Ticket router",
    steps: [
      inputStep("ticket"),
      decisionStep("route"),
      toolStep("oncall", queue("oncall"), { arguments: { text: "{{input.text}}" } }),
      toolStep("billing", queue("billing"), { arguments: { text: "{{input.text}}" } }),
      toolStep("general", queue("general"), { arguments: { text: "{{input.text}}" } })
    ],
    edges: [
      workflowEdge("ticket", "route"),
      workflowEdge("route", "oncall", {
        kind: "branch",
        condition: { path: "output.urgent", equals: true }
      }),
      workflowEdge("route", "billing", {
        kind: "branch",
        condition: { path: "output.category", equals: "billing" }
      }),
      workflowEdge("route", "general", { kind: "fallback" }) // (1)
    ]
  });
  const runtime = new OmegaRuntime();
  for (const definition of router.tools) runtime.tools.register(definition);
  const runner = new AgentWorkflowRunner({ runtime });

  const tickets = [
    { text: "Checkout is down", category: "outage", urgent: true },
    { text: "Refund my order", category: "billing", urgent: false },
    { text: "Charged twice today", category: "billing", urgent: true }, // (2)
    { text: "How do I export data?", category: "question", urgent: false }
  ];
  const routes: string[][] = [];
  for (const ticket of tickets) {
    const run = await runner.run(router.workflow, { input: ticket });
    const handled = run.steps.filter((step) => step.kind === "tool").map((step) => step.nodeId);
    routes.push(handled);
    console.log(`${ticket.text.padEnd(22)} -> ${handled.join(", ")}`);
  }
  return routes;
}
```

<!-- annotations -->
1. The fallback edge: taken only when no other edge out of `route` matched.
2. This ticket matches both branches, so both queues get it. To route to exactly one, make the conditions exclusive, for example by branching on one computed field.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/workflow-routing.ts -->
```text
Checkout is down       -> oncall
Refund my order        -> billing
Charged twice today    -> oncall, billing
How do I export data?  -> general
```

When the model should choose the route, use a handoff instead: an agent with a `handoffs` list gets the reserved `omega_handoff` tool, and `app.run` follows the handoff unless the run sets `maxHandoffs: 0`.

Run it: the [Support-ticket router](../../../examples/cookbook/36-support-ticket-router/README.md) and [Triage desk with handoffs](../../../examples/cookbook/45-triage-handoff-desk/README.md) recipes, and the how-tos [Route tickets to specialist agents](../how-to/multi-agent/route-to-specialists.md) and [Hand off between agents](../how-to/multi-agent/hand-off-between-agents.md).

<details><summary>Source</summary>

Edge matching: `packages/core/src/workflow-scheduling.ts:90-112`, `packages/core/src/workflow.ts:2551-2553`. The handoff tool is offered to agents with a `handoffs` list (`packages/core/src/runtime.ts:4868-4877`, `packages/core/src/runtime.ts:10869-10910`) and routed by `app.run` unless `maxHandoffs` is 0 (`packages/core/src/framework.ts:1940-1958`, `packages/core/src/framework.ts:1985-2005`).

</details>

## Orchestrator and workers

The lead agent's model decides whether to call `delegate_to_society`. The tool splits the task, runs a member on each part, and returns the merged result with `executionSucceeded`. When that is false, an `answerConstraint` says what the lead may claim. The default member worker only writes text; a `workerExecutor` decides which tools a member holds.

Other frameworks call this a supervisor with subagents. [Supervisor and subagents](multi-agent-patterns.md#supervisor-and-subagents) maps those names to Omega.

Run it: the [Delegate to a society from an agent](../../../examples/cookbook/48-delegate-to-society-tool/README.md) and [Society tree and elastic workers](../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) recipes, the how-to [Let a model delegate](../how-to/multi-agent/let-a-model-delegate.md), and the tutorial [Build a supervisor with specialist agents](../tutorials/supervisor-team.md).

<details><summary>Source</summary>

The delegate tool's name and behaviour: `packages/core/src/delegate-society-tool.ts:113`, `packages/core/src/delegate-society-tool.ts:439-483`.

</details>

## Reflection and self-critique (evaluator-optimizer)

Reflection, self-critique and evaluator-optimizer name one loop: produce an answer, check it, and revise it as long as the check rejects it.

`runVerifiedTaskTree` accepts a node only when an executed check on its output passes. You write the check as the `certify` function, and a node without a `pass` from it is not accepted. A failed check is retried with the check's evidence as feedback, or the node is split into children, each with its own check. The parent is accepted only after its children pass and a check over their combination passes too.

When no check can be executed, a model can play the critic: the `adversarialVerify` option sends each final answer to a skeptic, and a flaw it names sends the agent back for a repair turn, at most `maxRetries` times (default 2). With a verifier you pass in that delivers refuted answers, a run whose repairs are spent also goes back to work up to `maxContinuations` more times (default 2), counted apart from `maxRetries`. See [Check a final answer with a model skeptic](../components/verification.md#check-a-final-answer-with-a-model-skeptic).

For instructions, `omega optimize` does the evaluating: it runs each candidate spec through eval suites and simulations under your constraints, and selects one.

A verifier agent at the end of a `defineTeam` is not this pattern. It checks once, and a rejection neither revises the answer nor fails the run.

Run it: the [Verified task tree with a reviewer](../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) and [Simulation and optimization](../../../examples/cookbook/61-simulation-and-optimization/README.md) recipes, the how-tos [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md) and [Verify before you answer](../how-to/agents/verify-before-you-answer.md), and the tutorial [Plan, execute and check](../tutorials/plan-and-execute.md).

<details><summary>Source</summary>

Verified decomposition: `packages/core/src/verified-task-tree.ts:1-20`, `packages/core/src/verified-task-tree.ts:284-305`, `packages/core/src/verified-task-tree.ts:350-362`. A refuted final answer goes back for a repair turn at most `maxRetries` times, which defaults to 2; continuations after the repairs are counted apart, by `maxContinuations` (`packages/core/src/runtime.ts:3280-3288`, `packages/core/src/runtime.ts:3393-3409`). The skeptic's prompt, reply parser and factory: `packages/core/src/adversarial-verify.ts:414-574`. The Planner, solver, verifier team recipe's test shows that a team's rejected quote does not fail the run (`examples/cookbook/46-planner-solver-verifier-team/index.test.mjs:135-144`). `omega optimize` runs `AgentOptimizer` over the plan's candidates, eval suites, simulations and constraints (`packages/cli/src/cli-main.ts:6273-6292`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - An edge condition has no substring or pattern test; compute that decision in a tool step and branch on its output. [Details](../orchestration/workflows-options.md#agentworkflowcondition)
> - By default, agents in a team see the original input and the previous agent's answer; the `handoff` option narrows it to the previous answer or widens it to every earlier answer, but does not include tool results. [Details](../orchestration/handoffs-and-teams-options.md#defineteamoptions)
> - Of the handoff route policies, `app.run` enforces `requireApproval`, a `review_required` `trustLevel`, `contextMode`, `budget` and `contextLease`; expected evidence, escalation and the lease's write permissions are recorded only. [Details](../help/known-issues.md#handoff-expected-evidence-escalation-and-lease-write-permissions-are-recorded-not-enforced)
> - The model skeptic fails open by default: a `generate` that throws accepts the answer unless `onError: "block"` with `exhaustion: "fail_closed"`. [Details](../components/verification.md#how-it-behaves-under-failure)

## Where you meet it

- [Orchestration](../orchestration/index.md): choose between workflows, handoffs, teams and societies.
- [Workflows](../orchestration/workflows.md), [Handoffs and teams](../orchestration/handoffs-and-teams.md) and [Society](../orchestration/society.md).
- [Multi-agent patterns](multi-agent-patterns.md): when to use each way of combining agents.
- [Route to specialists](../how-to/multi-agent/route-to-specialists.md), [Fan out research](../how-to/multi-agent/fan-out-research.md) and [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md).

## Terms

- [Workflow](../reference/glossary.md#workflow), [superstep](../reference/glossary.md#superstep) and [team](../reference/glossary.md#team)
- [Handoff](../reference/glossary.md#handoff) and [society](../reference/glossary.md#society)
- [Evaluator and optimizer](../reference/glossary.md#evaluator-and-optimizer) and [supervisor](../reference/glossary.md#supervisor)

## Next steps

<!-- cards cols=3 -->
- [Workflow execution](workflow-execution.md): how a graph runs, pauses and resumes.
- [Multi-agent patterns](multi-agent-patterns.md): handoffs, teams, societies and subagents compared.
- [The agent loop](agent-loop.md): the pattern every agent step runs inside.
<!-- /cards -->
