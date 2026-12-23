# Multi-agent patterns
<!-- page: type=concept status=ready applies-to=sdk,cli -->

One tool loop can hand off to another agent, join a team, take a society subtask, or solve a verified task-tree node. Compare those patterns here, then follow a team combining them.

```mermaid title="A verified task tree: a node counts only when a check you run passes"
flowchart TD
  G[Goal] --> S["Solve: your agent, through `runAgent`"]
  S --> C{"Your check"}
  C -->|pass| V[Verified]
  C -->|"fail"| R["Retry with the check's evidence"]
  R --> S
  C -->|"insufficient, or fails again"| D[Split into parts]
  D --> P1["Part 1: solve, then check"]
  D --> P2["Part 2: solve, then check"]
  P1 --> K{"Check how the parts combine"}
  P2 --> K
  K -->|pass| V
  class V ok
  class D accent
```

## When to use

- **One agent's prompt and tool list keep growing:** the [How it works](#how-it-works) table says how to split it.
- **A conversation moves to a specialist:** a [handoff](../orchestration/handoffs-and-teams.md), as in the [Triage desk](../../../examples/cookbook/45-triage-handoff-desk/README.md) recipe.
- **A lead splits the goal and merges the parts:** a [society](../orchestration/society.md), or the tutorial [Build a supervisor with specialist agents](../tutorials/supervisor-team.md).
- **Each part must pass a check you run:** a verified task tree; see the tutorial [Plan, execute and check](../tutorials/plan-and-execute.md).

## When not to use

- **One agent with a few tools does the job:** use [the agent loop](agent-loop.md). More agents mean more model calls.
- **You know every step in advance:** a [workflow](../orchestration/workflows.md) is cheaper and easier to test. See [Workflow patterns](workflow-patterns.md).

## Why it exists

One agent with many tools gets harder to steer as the work grows. The moment the work splits, a tool loop leaves five questions open:

- Who decides the split?
- How do the parts run in parallel?
- How do the parts talk to each other?
- How do you know each part, and the whole, is right?
- How do one budget and one audit trail cover all of it?

A society plans subtasks with dependencies. A verified task tree requires your check to pass, retries with its evidence, and splits repeated failures. Teams start only through your code or a tool you give the model.

## From one loop to a task tree

Write the agent once, then:

- run it alone with `runAgent`;
- register it with `createOmega` for handoffs, or put it on a team with `defineTeam`;
- hand it a task-tree node with `agentNodeSolver`;
- make it a society member by awaiting `runAgent(agent, objective)` in `workerExecutor` and returning its content as text;
- or give it `delegate_to_society`, and let its model decide when to fan out.

Every orchestrator runs its members through the same `runAgent` executor.

| Rung | What you add | API | Tested example |
| --- | --- | --- | --- |
| 1 | One tool loop | `agent()`, `tool()`, `runAgent(agent, input)` | [Your first agent](../../../examples/cookbook/01-first-agent/README.md) |
| 2 | Agents that hand off | `createOmega({ agents })`, `app.run(id, input, { maxHandoffs })` | [Triage desk with handoffs](../../../examples/cookbook/45-triage-handoff-desk/README.md) |
| 3 | A fixed-order team | `defineTeam({ name, agents })`, `app.runWorkflow(team, input)` | [Planner, solver, verifier team](../../../examples/cookbook/46-planner-solver-verifier-team/README.md) |
| 4 | A society that plans the goal | `runSociety(goal, candidates, policy, options)` | [Research and review society](../../../examples/cookbook/47-research-review-society/README.md) |
| 5 | A lead that decides to fan out | `createDelegateSocietyTool(options)` in the lead's `tools` | [Delegate to a society from an agent](../../../examples/cookbook/48-delegate-to-society-tool/README.md) |
| 6 | Teams of teams, crews sized to the work | `runSocietyTree(charter, …)`, `runElasticSociety(options)` | [Society tree and elastic workers](../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) |
| 7 | A verified task tree | `runVerifiedTaskTree(goal, { solve, certify, decompose, compose })` | [Verified task tree with a reviewer](../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) |
| 8 | The same parts in your terminal | `omega chat`, which plans its own task tree | [Tested session](../../../examples/docs/chat/ch1/team-session.test.ts) |

Three take your `agent({...})` directly: `runAgent`, `createOmega` and `defineTeam`; `agentNodeSolver` takes it from `agentOf`, a function it calls for each task-tree node. Society engines take candidates or a model provider; your agent joins through a callback: await `runAgent(agent, objective)` inside `workerExecutor` and return its content as artifact text (normalize content parts to a string when necessary).

<details><summary>Source</summary>

`runAgent` builds a one-agent app and runs it: `packages/core/src/framework.ts:2982-3007`. `agentNodeSolver` calls `runAgent` for each node: `packages/core/src/verified-tree-society-adapter.ts:110-128`. The built-in society member is a synthesized agent run through `runAgent`: `packages/core/src/society-runtime.ts:4266-4284`, and your agent joins through `workerExecutor`: `packages/core/src/society-runtime.ts:2032`.

</details>

## How it works

The patterns differ in who decides which agent works next, and whether the split is planned for you.

| Pattern | Who decides the split | Runs in parallel | Use it when |
| --- | --- | --- | --- |
| Handoff | The model, with the reserved `omega_handoff` tool | No: one agent at a time | A conversation should move to a specialist |
| Team | You, when you define it | No: a fixed order | The steps are known, such as draft, then review |
| Society | A planner model: subtasks with `dependsOn`, run in waves | When you raise `maxConcurrentSubtasks` | The goal splits into parts a model can name |
| Delegation tool | The lead model, at run time | When you set `maxConcurrentSubtasks` or admit a fan-out | The model should decide whether to fan out |
| Society tree | A society at every node; a rejected node with two or more levels of depth left grows a helper team | Yes: child teams run at once | Teams of teams, with a check per node |
| Elastic crew | Your `decomposeParallel`, each round | Yes: one member per unit | Many similar units; return only the failed ones to rerun them, and keep earlier results in `collaborate` |
| Verified task tree | Your `decompose`, when a node cannot be verified | Yes: 4 siblings at once by default | Each part must pass a check you run |
| Agent tool (`createAgentTool`) | The parent model, when it calls the tool | Follows [runtime tool controls](../components/tools-runtime-controls.md) | A specialist takes a task and returns a result to the parent |
| Outside worker, A2A client | Your code | Your choice | The worker is a CLI program or another team's agent |

```mermaid title="The society engine's five steps"
flowchart TD
  F["1. Form: candidates bid for roles"] --> D["2. Decompose and assign: subtasks in dependency waves"]
  D --> U["3. Stand up: one room and a shared memory plane"]
  U --> E["4. Execute: each wave's subtasks run on their owners"]
  E --> M["5. Merge: one artifact, plus receipts"]
  class M ok
```

Omega has three task trees, and they do different jobs:

| Task tree | What it does | What it claims |
| --- | --- | --- |
| The verified task tree, `runVerifiedTaskTree` | A `pass` completes a node; a `fail` is retried with the evidence, then split; `insufficient` does not pass. A reviewer whose lineage overlaps the solver's is refused | A parent is verified only when its children are, and a check over how they combine passes |
| The society tree, `runSocietyTree` | Runs a society at every node. Child teams run at the same time under one wall-clock deadline, and `verifyNode` grows a helper team when it rejects a node with two or more levels of depth left | What `verifyNode` accepts and, under the default `childPolicy: "all"`, that every child team succeeded or was covered |
| The terminal agent's task tree, in `omega chat` | Plans typed nodes, starts ready waves as background lanes, and adds a reviewer node | It records receipts, and does not claim verification |

Members ask each other with `ask_member`, get a peer's review before a subtask settles, and post results to another team's waiting members over a [mesh bus](../orchestration/society.md#mesh-bus); your code can pass work between agents through the [agent mailbox](../orchestration/subagents.md) with leases.

In an [agent room](../orchestration/agent-rooms.md), agents and people address any member or broadcast to all. When the work splits, the controls come along: under a hard spend budget one ledger covers the lead and every member, and a run refuses to start when a paid model sits outside it. Depth goes down by one at every level, and one cancel signal reaches every member.

<details><summary>Source</summary>

`runSociety` runs one subtask at a time unless `maxConcurrentSubtasks` is raised: `packages/core/src/society-runtime.ts:3078`. The verified tree's decisions: `packages/core/src/verified-task-tree.ts:284-305`; its defaults, `concurrency` 4: `packages/core/src/verified-task-tree.ts:363-366`. Lineage refusal: `packages/core/src/task-tree-lifecycle.ts:352-361`. One deadline for a society tree: `packages/core/src/society-tree.ts:2529`. The fan-out default and ceiling: `packages/core/src/fan-out-limits.ts:46-48`. The mesh bus: `packages/core/src/society-mesh-bus.ts:154`. One ledger for every paid society provider: `packages/core/src/society-runtime.ts:2897-2913`. The delegation tool is sequential unless you set `maxConcurrentSubtasks`: `packages/core/src/delegate-society-tool.ts:354-359`. Child teams of a society tree run at once: `packages/core/src/society-tree.ts:1785-1789`.

</details>

## See it work: a refund team

A customer says she was charged twice. One investigator agent, written once, works the ticket alone first. Its answer names no charges, so the check cannot verify it, and the tree splits the ticket into two parts. The same agent solves both at once. A refunds agent then reads the verified finding from memory and pays it through a tool that needs approval.

<details><summary>Imports</summary>

<!-- include: examples/docs/positioning/multi-agent/refund-team.ts#L7-L24 -->
```ts
import {
  InMemoryMemoryStore,
  agent,
  agentNodeSolver,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent,
  runVerifiedTaskTree,
  tool,
  type ChildComposer,
  type JsonValue,
  type NodeCertifier,
  type NodeDecomposer,
  type RunOutput,
  type TaskNode,
  type ToolApprovalHandler
} from "@omega/core";
```

</details>

<!-- include: examples/docs/positioning/multi-agent/refund-team.ts#L134-L216 -->
```ts
const PLACEHOLDER_PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
type Finding = { charges: string[]; refund_usd: number; refund_charge: string };

export async function main(model = "openai:gpt-4o-mini", maxRunUsd = 0.5) {
  const ledger = createSpendBudgetLedger({ // (1)
    id: "ticket-T-42",
    policy: { maxRunUsd, priceTable: { [model]: PLACEHOLDER_PRICE } }
  });
  const provider = createSpendBudgetedModelProvider(createProviderFromModel(model), ledger);
  let calls = 0;
  ledger.subscribe((event) => void (event.kind === "settled" && (calls += 1)));

  const investigator = agent({ // (2)
    id: "investigator",
    name: "Billing investigator",
    instructions: "Answer from the billing tools only. Reply with one line of JSON.",
    model,
    tools: [listCharges, getOrder]
  });

  const rejected: { node: string; why: string }[] = [];
  const events: string[] = [];
  const tree = await runVerifiedTaskTree(TICKET, { // (3)
    solve: agentNodeSolver({
      agentOf: () => investigator,
      runAgentOptions: { providers: [provider] }
    }),
    certify: async (node) => {
      const certificate = await checkAgainstLedger(node); // (4)
      const { verdict, evidence } = certificate;
      if (verdict !== "pass") rejected.push({ node: node.id, why: `${verdict}: ${evidence}` });
      return certificate;
    },
    decompose: splitTicket,
    compose: refundFrom,
    maxDepth: 1,
    onEvent: (event) => events.push(`${event.kind}: ${event.detail ?? ""}`)
  });
  if (!tree.verified) throw new Error(`ticket not verified: ${tree.root.evidence}`);
  const finding = tree.root.output as Finding;

  const memory = new InMemoryMemoryStore(); // (5)
  await memory.put({
    scope: "user",
    ownerId: "ada",
    kind: "semantic",
    content: `Verified for ticket T-42: order A-1001 has charges ${finding.charges.join(", ")}. ` +
      `Refund ${finding.refund_usd} USD on ${finding.refund_charge}.`,
    tags: ["billing", "T-42"],
    importance: 0.9
  });

  const refunds: { charge: string; usd: number }[] = [];
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an amount of a captured charge to the customer's card.",
    inputSchema: { charge: "string", usd: "number" },
    annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } },
    execute: ({ charge, usd }: { charge: string; usd: number }) => {
      refunds.push({ charge, usd });
      return { refunded: true, charge, usd };
    }
  });
  const refundPolicy: ToolApprovalHandler = ({ arguments: args }) => { // (6)
    const verified = args.charge === finding.refund_charge && args.usd === finding.refund_usd;
    const reason = verified ? "the verified refund" : "Only the verified refund may be paid.";
    return { approved: verified, reason, reviewerId: "refund-policy" };
  };
  const refunder = agent({
    id: "refunds",
    name: "Refunds",
    instructions: "Pay what the verified finding in memory says with issue_refund. " +
      "Then tell the customer in one sentence.",
    model,
    tools: [issueRefund],
    memory: { enabled: true, scopes: ["user"] }
  });
  const reply = await runAgent(refunder, "Resolve ticket T-42 for Ada.", {
    providers: [provider],
    memory,
    approveTool: refundPolicy,
    run: { userId: "ada" }
  });
```

<!-- annotations -->
1. One ledger limits the team's spend. Before each call it subtracts spent and reserved money, caps output tokens to what is left, and refuses only a call whose input and one output token won't fit. The prices are placeholders, not provider quotes.
2. The agent, written once, with two read-only billing tools.
3. The tree solves two parts at a time; `onEvent` sees every step.
4. The check recomputes each answer from the billing records. When it rejects one, it says what is wrong but does not give the answer; the next attempt gets that evidence.
5. The verified finding goes into Ada's memory. `InMemoryMemoryStore` can be any store that implements `MemoryStore`, such as Postgres or Redis.
6. The policy pays only the refund the tree verified. A refused call does not run, and the model reads why.

The helpers sit above `main` in [the file](../../../examples/docs/positioning/multi-agent/refund-team.ts). With no key, a scripted model plays both agents against recorded replies; the tree, the tools, the check, memory, the approval and the ledger are the real runtime:

<!-- verified-by: examples/docs/positioning/multi-agent/refund-team.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/positioning/multi-agent/refund-team-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/positioning/multi-agent/refund-team-output.ts -->
```text
ticket alone:  insufficient: the answer names no charges, so the ledger cannot check it
split:         2 parts, run 2 at a time by the same investigator
part charges:  fail: the ledger has 2 captured charges for A-1001; the answer lists 1
part charges:  verified on attempt 2
part order:    verified on attempt 1
ticket:        verified by composition: refund 42 USD on ch_2
memory:        the refunds agent recalled 1 verified finding
approval:      issue_refund paid {"refunded":true,"charge":"ch_2","usd":42}
answer:        Ada, we refunded the duplicate 42 USD charge on order A-1001.
budget:        11 model calls on one ledger, 660 tokens, $0.004950 of $0.5
```

On a real model, only the model string changes. The test also runs the same team against recorded Anthropic, Gemini and Mistral replies, each in that vendor's wire format.

> [!CAUTION]
> This command calls your provider with your key, and the provider bills your account. The team makes about a dozen model calls.

```text title="Not run by CI: calls your provider"
export ANTHROPIC_API_KEY="<your Anthropic API key>"
OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 node --import tsx examples/docs/positioning/multi-agent/refund-team.ts
```

## Supervisor and subagents

| The pattern | In Omega | Run it |
| --- | --- | --- |
| A supervisor passes the conversation to one specialist, and the specialist hands it back | A lead agent whose `handoffs` list names each specialist, specialists whose lists name the lead, and a `maxHandoffs` that covers the round trip | [Hand off between agents](../how-to/multi-agent/hand-off-between-agents.md); the [Triage desk with handoffs](../../../examples/cookbook/45-triage-handoff-desk/README.md) recipe; LangGraph's supervisor side by side in [Supervisors and swarms](../get-started/migrate/from-langgraph.md#supervisors-and-swarms) |
| A supervisor calls a specialist subagent as a tool | A lead agent calls a specialist wrapped with `createAgentTool` and reads its selected output | [Choose a model for subagents](../components/subagent-model.md) |
| A supervisor delegates to a team and uses the merged result | A lead agent with the `delegate_to_society` tool from `createDelegateSocietyTool`: the lead's model decides when to split the task, members solve the parts, and the tool returns the merged result | [Let a model delegate](../how-to/multi-agent/let-a-model-delegate.md); the [Delegate to a society from an agent](../../../examples/cookbook/48-delegate-to-society-tool/README.md) recipe; the tutorial [Build a supervisor with specialist agents](../tutorials/supervisor-team.md) |
| Subagents with their own tools | Your agent runs each part through the tool's `workerExecutor` option; the default member only writes text | [A society as a tool](../orchestration/society.md#a-society-as-a-tool) |
| A subagent outside the Omega runtime | An outside program, such as a coding-agent CLI, that Omega runs as a worker | [Subagents and delegated workers](../orchestration/subagents.md) |

<details><summary>Source</summary>

The handoff tool is offered to agents with a `handoffs` list (`packages/core/src/runtime.ts:4868-4877`) and routed by `app.run` unless `maxHandoffs` is 0 (`packages/core/src/framework.ts:1940-1958`, `packages/core/src/framework.ts:1985-2005`). The delegation tool's name and behaviour: `packages/core/src/delegate-society-tool.ts:113`, `packages/core/src/delegate-society-tool.ts:439-483`. Its `workerExecutor` replaces the text-only member: `packages/core/src/delegate-society-tool.ts:311-319`.

</details>

## Plan-and-execute

| The pattern | In Omega | Run it |
| --- | --- | --- |
| A planner writes the steps, and executors run them in order | `runSociety`: its `decompositionProvider` plans subtasks, and they run in waves ordered by `dependsOn` | [The engine](../orchestration/society.md#the-engine); the [Research and review society](../../../examples/cookbook/47-research-review-society/README.md) recipe |
| A fixed plan: plan, then solve, then check | `defineTeam` with a planner, a solver and a verifier, in that order | [Plan, solve and verify](../how-to/multi-agent/plan-solve-verify.md); the [Planner, solver, verifier team](../../../examples/cookbook/46-planner-solver-verifier-team/README.md) recipe |
| Re-plan a step that fails | `runVerifiedTaskTree`: a node that keeps failing its check is split into parts, each with its own check | [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md); the [Verified task tree with a reviewer](../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) recipe; the tutorial [Plan, execute and check](../tutorials/plan-and-execute.md) |
| Plan and execute in the terminal | `/task-tree` in `omega chat`: a planner writes at most 8 nodes, and ready nodes run as background lanes | [Plan a task tree](../chat/background-tasks.md#plan-a-task-tree) |

<details><summary>Source</summary>

`runSociety` asks `decompositionProvider`, else `workerProvider`, for subtasks and orders them by `dependsOn`: the option (`packages/core/src/society-runtime.ts:1740-1746`), its default and the run passing it to the decomposition step (`packages/core/src/society-runtime.ts:3134-3138`, `packages/core/src/society-runtime.ts:3353-3381`), a subtask's `dependsOn` (`packages/core/src/society-runtime.ts:876`), and the waves built from it (`packages/core/src/society-runtime.ts:3402-3405`, `packages/core/src/tb-task-decomposition.ts:791-820`). A team runs its agents in order: `packages/core/src/framework.ts:3832-3844`. The verified tree retries or splits a failing node: `packages/core/src/verified-task-tree.ts:284-305`. The terminal planner's node limit: `packages/cli/src/chat/task-tree-tool.ts:91`, `packages/cli/src/chat/task-tree-tool.ts:428`.

</details>

## Hierarchical teams (teams of teams)

| The pattern | In Omega | Run it |
| --- | --- | --- |
| A top supervisor over team leads, each with its own workers | `runSocietyTree(charter, …)`: a society at every node; child teams run at the same time under one wall-clock deadline | [Trees and elastic crews](../orchestration/society.md#trees-and-elastic-crews); the [Society tree and elastic workers](../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) recipe |
| A check on each team's answer | `verifyNode`: when it rejects a node with two or more levels of depth left, the tree grows a helper team whose goal carries the reason | The same recipe |
| A team sized to the work | `runElasticSociety`: one member per unit of work, up to `maxMembers`, round after round, stopping when `verify` passes or a limit is reached | [Scale workers elastically](../how-to/multi-agent/scale-workers-elastically.md) |
| All of it in one project | A planner, parallel engineers and an elastic docs crew in one tree | [An engineering team of agents](../showcases/engineering-team.md) |

<details><summary>Source</summary>

Child teams run at once: `packages/core/src/society-tree.ts:1785-1789`. One deadline for the tree: `packages/core/src/society-tree.ts:2529`. A failed `verifyNode` grows the tree: `packages/core/src/society-tree.ts:909-920`, `packages/core/src/society-tree.ts:2061-2089`; the helper's charter has one level less, and none is made at 0: `packages/core/src/society-tree.ts:2155`, `packages/core/src/society-tree.ts:1040`. The elastic crew's rounds, its `maxMembers` cap and the limits that stop it: `packages/core/src/elastic-society.ts:207-220`.

</details>

## Limits

> [!WARNING]
> **Limits.**
>
> - `runSociety` runs one subtask at a time unless you raise `maxConcurrentSubtasks`, and without a `workerCriterionVerifier` checks only criteria quoting exact text, against the member's text.
>
>   A society with neither `workerProvider` nor `workerExecutor` throws unless you pass `placeholderWorkers: true`, which runs no model and can still report `completed`.
>
> - `delegate_to_society` asks the lead's `approveTool` at the default risk threshold.
>
>   The built-in member has no tools; `memberApproval` hands the lead's approval settings to a `workerExecutor`, which must apply them to the tools its members run.
>
> - Society members talk in bounded patterns: `ask_member` questions, peer review (`maxPeerRounds`) and debate (`assignmentPolicy: "debate"`).
>
>   There is no free-form group chat.
>
> - A charter's `steps` caps its node's subtask runs, and `tokens` caps the node and every node below it (a helper gets half of each, its token cap at most the parent's remainder).
>
>   A charter token budget with `workerExecutor` is refused because its calls cannot be counted; bound them with a shared ledger.
>
>   Handoff hops and team nodes each get their own ledger unless you share one.
>
> - The terminal agent's task tree dispatches and drives its nodes, and does not claim verification.
>
> - Omega is an A2A client and, through `omega serve`, an A2A server.
>
>   Each served entry answers at `/a2a/<entryId>` behind the server's bearer token ([A2A](../integrations/protocols/a2a.md#serve-your-agent-over-a2a)).
>
<details><summary>Source</summary>

`packages/core/src/society-runtime.ts:2043-2052`, `packages/core/src/society-runtime.ts:1861-1877`, `packages/core/src/society-runtime.ts:531-538`, `packages/core/src/society-runtime.ts:4511-4518`, `packages/core/src/society-peer-review.ts:62-119`, `packages/core/src/society-member-ask.ts:273-290`, `packages/core/src/society-runtime.ts:4443-4461`, `packages/core/src/delegate-society-tool.ts:597-598`, `packages/core/src/runtime.ts:2407-2408`, `packages/core/src/society-tree.ts:2147-2155`, `packages/core/src/society-tree.ts:2472-2478`. The A2A client: `packages/core/src/a2a-client.ts:982`; the A2A server mount of `omega serve`: `packages/agent-server/src/serve/mounts/a2a.ts:306-309`.

</details>

## Where you meet it

- [Handoffs and teams](../orchestration/handoffs-and-teams.md): `handoffs`, `maxHandoffs`, handoff policies and `defineTeam`.
- [Society](../orchestration/society.md): every option of the engine, trees, elastic crews and verified task trees.
- How-tos: [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md), [Let a model delegate](../how-to/multi-agent/let-a-model-delegate.md), [Scale workers elastically](../how-to/multi-agent/scale-workers-elastically.md), [Hand off between agents](../how-to/multi-agent/hand-off-between-agents.md).
- [Agent rooms](../orchestration/agent-rooms.md): a channel where agents and people talk, with a speaking floor and a delivery log.
- [Choose a model for subagents](../components/subagent-model.md): specialist agents called as tools.
- [Subagents](../orchestration/subagents.md) and [A2A](../integrations/protocols/a2a.md): outside programs and other teams' agents.
- [Cost and budgets](../production/cost-and-budgets.md): one ledger shared by many runs.
- [The terminal agent](../chat/index.md): the same engines in `omega chat`.

## Terms

- [Handoff](../reference/glossary.md#handoff)
- [Team](../reference/glossary.md#team)
- [Society](../reference/glossary.md#society)
- [Task tree](../reference/glossary.md#task-tree)
- [Subagent](../reference/glossary.md#subagent) and [supervisor](../reference/glossary.md#supervisor)
- [Receipt](../reference/glossary.md#receipt)
- [Workflow](../reference/glossary.md#workflow)

## Next steps

<!-- cards -->
- [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md): a node that advances only on a check you run.
- [Society](../orchestration/society.md): plan a goal and run a member per part.
- [Showcases](../showcases/index.md): larger projects where these patterns work with tools, memory and approvals.
<!-- /cards -->
