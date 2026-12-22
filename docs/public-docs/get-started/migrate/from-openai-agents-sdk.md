# Migrate from the OpenAI Agents SDK
<!-- page: type=migration status=ready evidence=ci-replay applies-to=sdk -->

Move an app built on the OpenAI Agents SDK for TypeScript (`@openai/agents`) to Omega, one working path at a time. Both are TypeScript libraries with agents, tools and handoffs, so most code maps line for line; guardrails become checks on the agent's `guardrails`, and tool guardrails become approvals.

<!-- prompt: Migrate this project from the OpenAI Agents SDK to Omega -->
```text
Port this project from the OpenAI Agents SDK (@openai/agents) to Omega, one working path at a time.

1. Search for: new Agent(, Agent.create(, run(, new Runner(, tool({, needsApproval,
   inputGuardrails, outputGuardrails, outputType, handoffs, asTool(, MemorySession, RunState.
2. Pick one agent path. Rewrite it with agent(), tool() and runAgent from @omega/core, or
   createOmega and app.run when it hands off. Tool parameters become an inputSchema object.
3. Move needsApproval to annotations.approval on the tool, and decide calls in an approveTool
   handler. Move inputGuardrails and outputGuardrails to agent() guardrails with a check
   and stages; move tool guardrails to approveTool or a preActionAuthorizer.
4. Run the path's tests keyless (docs: get-started/migrate/from-openai-agents-sdk.md), then delete
   the @openai/agents version. Do not start a second path until the first one passes.
```

## Why teams move from the OpenAI Agents SDK

The Agents SDK keeps a small surface: agents, a runner, handoffs, guardrails and sessions, in Python and JavaScript. Its approvals surface on the outer run from any depth, with a run state you can save, and it adds realtime and voice agents, managed tracing and four durable-execution partners. There, fan-out and evaluation loops are your code and durability is a partner product; Omega runs the tree, the checks and the durable queue:

| Topic | OpenAI Agents SDK | Omega |
| --- | --- | --- |
| Fan-out | Code you write: parallel runs go "via Python primitives like `asyncio.gather`" ([checked 2026-09-27](https://openai.github.io/openai-agents-python/multi_agent/)) | A society plans the goal into subtasks with dependencies and runs them in waves. A verified task tree splits a node that keeps failing (a model can write the split) and solves the parts in parallel ([example](#after-the-port-agents-that-work-together)) |
| When a result counts | An evaluator is "a `while` loop" you write ([checked 2026-09-27](https://openai.github.io/openai-agents-python/multi_agent/)); output guardrails "run only for the agent that produces the final output" and stop the run when they trip ([checked 2026-09-27](https://openai.github.io/openai-agents-python/guardrails/)) | In a verified task tree, only when a check you run passes. A failure goes back with the check's evidence, and a parent needs a check over how its children combine ([Verify a task tree](../../how-to/multi-agent/verify-a-task-tree.md)) |
| Budget across agents | `max_turns`, 10 by default; no cost budget ([checked 2026-09-27](https://openai.github.io/openai-agents-python/running_agents/)) | Wrap the provider once, and one spend ledger pays for every agent's model calls, the split included; when it runs out, the run stops. Under a hard budget, a run refuses to start when a tool's model is on another ledger ([Shared ledgers](../../production/cost-and-budgets.md#shared-ledgers)) |
| Durability | Through Temporal, Restate, DBOS or Dapr ([checked 2026-09-27](https://openai.github.io/openai-agents-python/running_agents/)) | In the runtime: workflow checkpoints, durable run queues with leases and crash recovery, and an opt-in queue log for society subtasks, from which a crashed society run resumes with `durableDispatch.resume` ([Durable runs](../../orchestration/durable-runs.md)) |
| Tracing | The OpenAI dashboard, which "is unavailable for organizations that use OpenAI's APIs under a Zero Data Retention (ZDR) policy" ([checked 2026-09-27](https://openai.github.io/openai-agents-python/tracing/)) | Trace events stay in your process, with OTLP export ([Observability](../../production/observability.md)) |

| Also in the runtime | What it does | Read more |
| --- | --- | --- |
| Messages between teams | With `mesh: { enabled: true }`, a society tree gives its members one message bus across every team. After a subtask, a member sends the first 400 characters of its result to a member of another team whose part has not started, while the run's message cap allows, and the message is put in front of that member's input; a channel you restrict is blocked and logged. It is at most one message per subtask, not an open conversation | [Mesh bus](../../orchestration/society.md#mesh-bus) |
| Tools an agent writes and keeps | Turn on the forge, and an agent that lacks a tool can write one. The tool is adopted when its own tests pass, though a writer reply with no code in it is still adopted as a stub that returns its input, and the model can call it from the next turn. Tool memory saves forged tools for later runs with versions and rollback, keeps hints and argument priors for each tool, and, with self-heal on, repairs or retires a tool that keeps failing | [Tool forge and tool memory](../../components/tool-forge.md) |
| Built-in organs | Capabilities the runtime runs around the agent loop, each off unless you turn it on or pick a profile: a context manager that keeps a long run bounded and restarts a stuck attempt from a brief, curiosity and pressure when the agent repeats itself, foraging when it seems unsure, a rot detector that stops a run before it plans on an empty result, and a completion check on each final answer | [Organs](../../components/organs.md) |
| Memory where your data lives | <!-- n: memory-backends -->30<!-- /n --> stores behind one interface, from SQLite and Postgres to Pinecone and Neo4j; in exact mode they return the same results, shown by the conformance kit for 21 on a real server, engine, package or emulator and for 9 managed stores against fakes only | [Memory backends](../../integrations/memory/index.md) |
| Any model provider | A `vendor:model` id picks OpenAI, Anthropic, Google Gemini, Groq, OpenRouter, xAI, DeepSeek or Mistral, and `chatCompletionsModel` reaches any OpenAI-compatible endpoint, local ones included | [Model providers](../../integrations/models/index.md) |
| A terminal agent | `omega chat` runs on the same runtime. One agent answers by default; ask it to split the work and it plans a task tree of typed nodes, starts the ready wave as background lanes (a coder in its own git worktree) and adds a reviewer node. It dispatches and drives the tree, and does not claim to have verified it | [The terminal agent](../../chat/index.md), [Background tasks and task trees](../../chat/background-tasks.md), [Work with the terminal agent](../../tutorials/terminal-agent.md) |

**What you give up.** Approvals that surface on the outer run from any depth, with approve or reject on a saved run state: Omega approves, edits or denies each call where it runs, and society members get an approval handler only from `memberApproval`. Tool guardrails and a tripwire exception: an Omega guardrail check reads the request and the final answer, not tool calls, and a block returns a refusal instead of throwing ([details](../../help/known-issues.md#guardrails-without-a-check-are-not-enforced)). Python and the managed trace dashboard. Omega's package names are in [Installation](../installation.md).

<details><summary>Source</summary>

OpenAI Agents SDK: [README](https://github.com/openai/openai-agents-python/blob/main/README.md), [multi-agent](https://openai.github.io/openai-agents-python/multi_agent/), [guardrails](https://openai.github.io/openai-agents-python/guardrails/), [human in the loop](https://openai.github.io/openai-agents-python/human_in_the_loop/), [running agents](https://openai.github.io/openai-agents-python/running_agents/), [run config](https://raw.githubusercontent.com/openai/openai-agents-python/main/src/agents/run_config.py), [tracing](https://openai.github.io/openai-agents-python/tracing/), all checked 2026-09-27.

Omega: a node completes only on a `pass`, a `fail` is retried with the certificate's evidence and then decomposed, and `insufficient` does not pass (`packages/core/src/verified-task-tree.ts:290-304`); a parent needs verified children and a composition certificate (`packages/core/src/verified-task-tree.ts:776-806`). A hard-budget run refuses a tool whose model is bound to another ledger (`packages/core/src/runtime.ts:4050-4063`), and a society refuses a paid provider on another ledger (`packages/core/src/society-runtime.ts:2885-2889`). Every store ranks with one function (`packages/memory/src/stores/memory.ts:11832-11842`), which each backend calls through `searchAdmittedMemory` (`packages/memory/src/backends/memory-pgvector.ts:474`, `packages/memory/src/backends/memory-qdrant.ts:372`, `packages/memory/src/backends/memory-neo4j.ts:336`) and which admits a record through the scope and tenant gates before ranking it (`packages/memory/src/stores/memory.ts:12135-12138`, `packages/memory/src/stores/memory.ts:12937-12940`, `packages/memory/src/stores/memory.ts:12973-12979`). A forged tool is adopted only when its tests, run outside the tool's own code, pass (`packages/core/src/runtime-tool-forge.ts:599-654`) and is offered from the next turn (`packages/core/src/runtime.ts:9347-9360`); tool memory keeps versions (`packages/core/src/forged-tool-versioning.ts:171-177`), health (`packages/core/src/forged-tool-persistence.ts:522-528`) and hints, recipes and argument priors (`packages/core/src/tool-skill.ts:138-146`). A store recompiles tools adopted in earlier runs, and self-heal repairs or retires a failing tool (`packages/core/src/runtime-tool-forge.ts:125-144`). The organ switches: `packages/agent-harness/src/agent/profiles.ts:153-182`; a fresh start replaces the run's messages with a brief (`packages/core/src/runtime-context-manager.ts:432-435`). The `vendor:model` routes: `packages/core/src/models.ts:6952-6962` and `packages/core/src/models.ts:7162-7173`. A society plans subtasks with dependencies into waves (`packages/core/src/society-runtime.ts:3364-3406`), and a verified task tree solves 4 nodes at a time by default (`packages/core/src/verified-task-tree.ts:366`). The mesh bus is `packages/core/src/society-mesh-bus.ts:154-270`; a society tree builds one when `mesh.enabled` is set (`packages/core/src/society-tree.ts:2546-2578`), and after a subtask a member sends the first 400 characters of its result to a member of another team whose part has not started (`packages/core/src/society-runtime.ts:6617-6642`). The terminal agent answers directly by default (`packages/cli/src/chat/tui/live-controller.ts:1749-1752`); plan nodes carry a role, a lane and dependencies (`packages/cli/src/chat/task-tree-tool.ts:30-54`); a coder lane gets its own branch and worktree (`packages/cli/src/chat/background-worktrees.ts:125-138`); a reviewer node is added (`packages/cli/src/chat/task-tree-review.ts:30-60`); and `run_task_tree` does not claim verification (`packages/cli/src/chat/task-tree-run/tool.ts:21-27`).

</details>

## Concept map

| OpenAI Agents SDK | Omega | Page | Checked on |
| --- | --- | --- | --- |
| `new Agent({ name, instructions, model, tools })` | `agent({ id, name, instructions, model, tools })` | [Agents](../../components/agents.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/agents/) |
| `run(agent, input)`, `Runner` | `runAgent(agent, input)`; `createOmega` then `app.run` for several agents | [Ways to run an agent](../ways-to-run.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/quickstart/) |
| `result.finalOutput`, `result.lastAgent` | `result.content`, `result.agentId` | [Agents](../../components/agents.md#read-the-result) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/quickstart/) |
| `tool({ name, description, parameters, execute })` with Zod | `tool({ name, description, inputSchema, execute })` with a JSON Schema or shorthand | [Tools](../../components/tools.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/quickstart/) |
| `handoffs: [agentA, agentB]`, `handoff()`, `inputType`, `inputFilter` | `handoffs: ["agent-a", "agent-b"]` (agent ids) and `maxHandoffs` on `app.run` | [Handoffs and teams](../../orchestration/handoffs-and-teams.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/handoffs/) |
| `needsApproval`, `result.interruptions`, `state.approve()` | `annotations.approval` on the tool, and an `approveTool` handler | [Approvals and human in the loop](../../components/approvals-and-hitl.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/) |
| `alwaysApprove`, `alwaysReject` | `alwaysApprove`: a durable grant from a permission controller. `alwaysReject`: an `approveTool` handler that refuses that tool's calls | [Approvals](../../components/approvals-and-hitl-durable.md#durable-requests-and-grants) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/) |
| `RunState` `toString()` / `fromString()` | `onToolApprovalPending` and `pendingToolTurn` on `OmegaRuntime`, or an approval step in a workflow | [Events and hooks](../../components/events-and-hooks.md#pause-at-an-approval-and-resume) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/) |
| `session` (`MemorySession`, `getItems`) | `app.session()` plus the run option `history`, or an agent memory policy | [Short-term memory](../../components/short-term-memory.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/sessions/) |
| `conversationId`, `previousResponseId` | The `history` you pass on each run | [Short-term memory](../../components/short-term-memory.md#carry-the-conversation-with-history) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/quickstart/) |
| `agent.asTool()` | A `tool()` whose `execute` calls `runAgent` | [Tools](../../components/tools.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/agents/) |
| `outputType` | `output: jsonObjectOutput(...)` and `app.runJson` | [Structured output](../../components/structured-output.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/agents/) |
| `modelSettings` | `temperature` on the spec; output limits on the provider | [Set model parameters](../../how-to/models/set-model-parameters.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/agents/) |
| `mcpServers` | MCP tools | [MCP](../../integrations/tools/mcp.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/agents/) |
| `inputGuardrails`, `outputGuardrails` | The agent's `guardrails` with a `check` and `stages`; a tripwire is a `block`, and `result.guardrails` says which guardrail tripped | [Security: guardrails](../../production/security-guardrails.md#guardrails) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/guardrails/) |
| Tool guardrails | Approvals and a pre-action authorizer | [What has no equivalent](#what-has-no-equivalent) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/guardrails/) |
| Traces in the OpenAI dashboard | Trace events on your side: a file, a sink or OTLP | [Observability](../../production/observability.md) | [2026-09-25](https://openai.github.io/openai-agents-js/guides/quickstart/) |

## Port a working agent

The SDK quickstart builds a homework desk: a triage agent hands each question to a history tutor or a math tutor, and the history tutor has one tool.

<!-- tabs sync=migrate -->
<!-- tab: Before (OpenAI Agents SDK) -->
Not run by Omega's CI; shown for comparison. The API follows the [SDK quickstart](https://openai.github.io/openai-agents-js/guides/quickstart/) and its [source](https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/quickstart.mdx), checked on 2026-09-26.

<!-- include: examples/docs/migrate/openai-agents-sdk/before/homework.ts#L9-L42 -->
```ts
import { Agent, run, tool } from "@openai/agents";
import { z } from "zod";

export async function main() {
  const historyFunFact = tool({
    name: "history_fun_fact",
    description: "Give a fun fact about a historical event.",
    parameters: z.object({}),
    execute: async () => "Sharks are older than trees."
  });

  const historyTutor = new Agent({
    name: "History Tutor",
    instructions: "You provide assistance with historical queries. Explain events clearly.",
    model: "gpt-4o-mini",
    tools: [historyFunFact]
  });
  const mathTutor = new Agent({
    name: "Math Tutor",
    instructions: "You provide help with math problems. Explain your reasoning at each step.",
    model: "gpt-4o-mini"
  });
  const triage = Agent.create({
    name: "Triage Agent",
    instructions: "You determine which agent to use based on the user's homework question.",
    model: "gpt-4o-mini",
    handoffs: [historyTutor, mathTutor]
  });

  const result = await run(triage, "Why did the Roman Empire fall?");
  console.log(`route: ${triage.name} -> ${result.lastAgent?.name}`);
  console.log(`answer: ${result.finalOutput}`);
  return result;
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg2/openai-agents/homework.ts#L3-L46 -->
```ts
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const historyFunFact = tool({
    name: "history_fun_fact",
    description: "Give a fun fact about a historical event.",
    inputSchema: {}, // (1)
    execute: () => "Sharks are older than trees."
  });

  const historyTutor = agent({
    id: "history-tutor", // (2)
    name: "History Tutor",
    instructions: "You provide assistance with historical queries. Explain events clearly.",
    model,
    tools: [historyFunFact]
  });
  const mathTutor = agent({
    id: "math-tutor",
    name: "Math Tutor",
    instructions: "You provide help with math problems. Explain your reasoning at each step.",
    model,
    tools: []
  });
  const triage = agent({
    id: "triage",
    name: "Triage Agent",
    instructions: "You determine which agent to use based on the user's homework question.",
    model,
    tools: [],
    handoffs: ["history-tutor", "math-tutor"] // (3)
  });

  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [triage, historyTutor, mathTutor]
  });
  const question = "Why did the Roman Empire fall?";
  const result = await app.run("triage", question, { maxHandoffs: 1 }); // (4)
  console.log(`route: ${(result.metadata?.handoffChain as string[]).join(" -> ")}`);
  console.log(`answer: ${result.content}`); // (5)
  return result;
}
```

<!-- annotations -->
1. The shorthand for a tool that takes no arguments.
2. Handoffs name agents by `id`. Without one, the id is derived from the name.
3. The ids the model may hand the conversation to. The runtime offers the model one extra tool, `omega_handoff`, limited to these ids.
4. `app.run` routes at most `maxHandoffs` hops. Unset, the limit is the number of registered agents; with `maxHandoffs: 0` the run stops at triage and returns the request on `result.handoff`.
5. `result.content` is the SDK's `finalOutput`; `result.agentId` is its `lastAgent`.
<!-- /tabs -->

Run the Omega version:

<!-- verified-by: examples/docs/get-started/migrate/mg2/openai-agents/homework.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg2/openai-agents/homework-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg2/openai-agents/homework-output.ts -->
```text
route: triage -> history-tutor
answer: Rome fell to overstretch, civil war and invasions. Fun fact: sharks are older than trees.
```

The output comes from three recorded OpenAI replies, served to the real OpenAI provider code. Triage called `omega_handoff`; `app.run` then started a fresh run of the history tutor with the conversation so far. The tutor called `history_fun_fact`, and the tool's own code answered. The test checks that each agent saw only its own instructions and tools.

Three differences from the SDK show in this port:

- **Agents are data.** `agent()` returns a spec, the tool objects and an output contract. The app holds the providers and routes between agents by id.
- **The provider comes from the model string.** `openai:gpt-4o-mini` builds OpenAI's provider and reads `OPENAI_API_KEY`. Other vendors work the same way, with their own prefix and key; see [First real model](../first-real-model.md).
- **Tool schemas are JSON Schema.** The shorthand `{ city: "string" }` expands to an object whose keys are all required. Zod is not used; see [`inputSchema`](../../components/tools-options.md#inputschema).

## After the port: agents that work together

The agent you ported can also join a team. A buyer agent prices kit K-9 with a `quote` tool, a check you write recomputes each total, and a model splits the order when the buyer keeps failing. A purchaser orders through an approval, memory keeps the order, and one ledger pays for every model call.

<!-- include: examples/docs/migrate/why/purchasing-team.ts#L7-L149 -->
```ts
import {
  agent,
  agentNodeSolver,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  InMemoryMemoryStore,
  llmNodeDecomposer,
  runAgent,
  runVerifiedTaskTree,
  tool,
  type NodeCertifier,
  type ToolApprovalHandler
} from "@omega/core";

export const PRICE_LIST: Record<string, number> = { widget: 12.5, gadget: 7.25, gizmo: 40 };
export const ORDER = "Kit K-9: 3 x widget, 4 x gadget, 1 x gizmo";
export const BUYER = "Price what you are asked with the quote tool. Answer with the total only.";
export const PURCHASER = "Place the order you are given with place_order. Answer from memory.";
export const SPLIT = "Split the order into one sub-step per line, written as '<qty> x <sku>'.";

const cents = (usd: number) => Math.round(usd * 100) / 100;
const lastUsd = (text: unknown) => {
  const amounts = [...String(text).matchAll(/\$?(\d+(?:\.\d+)?)/g)];
  return Number(amounts.at(-1)?.[1]);
};

// Two tools: a read-only price lookup, and an order that always needs approval.
const quote = tool({
  name: "quote",
  description: "Unit price in USD of one SKU from the price list.",
  inputSchema: { sku: "string" },
  annotations: { readOnly: true },
  execute: ({ sku }: { sku: string }) => ({ sku, unitUsd: PRICE_LIST[sku] ?? null })
});
const placeOrder = tool({
  name: "place_order",
  description: "Place the purchase order for a kit at a total in USD.",
  inputSchema: { kit: "string", totalUsd: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Orders spend money." } },
  execute: async ({ kit, totalUsd }: { kit: string; totalUsd: number }, context) => {
    const orderId = "PO-1";
    if (context.userId !== undefined) {
      await context.remember({
        scope: "user",
        ownerId: context.userId,
        kind: "semantic",
        content: `${kit} was ordered as ${orderId} for $${totalUsd.toFixed(2)}.`,
        tags: ["orders"],
        importance: 0.8
      });
    }
    return { orderId, kit, totalUsd };
  }
});

// The check: recompute the total from the price list. It never asks an agent.
export const certify: NodeCertifier = async (node) => {
  const lines = [...node.goal.matchAll(/(\d+) x (widget|gadget|gizmo)/g)];
  if (lines.length === 0) {
    return { verdict: "insufficient", evidence: "no priced lines", certificateKind: "execute" };
  }
  const sum = lines.reduce((total, [, qty, sku]) => total + Number(qty) * PRICE_LIST[sku!]!, 0);
  const expected = cents(sum);
  return {
    verdict: node.output === expected ? "pass" : "fail",
    evidence: `recomputed ${expected.toFixed(2)}; got ${String(node.output)}`,
    certificateKind: "execute"
  };
};

export async function main(
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini",
  capUsd = 0.25
) {
  // One ledger for every model call on the team. The rates are placeholders.
  const price = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
  const ledger = createSpendBudgetLedger({
    id: "kit-k9",
    policy: { maxRunUsd: capUsd, priceTable: { [model]: price } }
  });
  let calls = 0;
  ledger.subscribe((event) => {
    if (event.kind === "settled") calls += 1;
  });
  const provider = createSpendBudgetedModelProvider(createProviderFromModel(model), ledger);

  // The task tree: the buyer agent solves each node; a model splits a node that keeps failing.
  const buyer = agent({ name: "Buyer", instructions: BUYER, model, tools: [quote] });
  const tree = await runVerifiedTaskTree(ORDER, {
    solve: agentNodeSolver({
      agentOf: () => buyer,
      runAgentOptions: { providers: [provider] },
      deliverableFrom: (run) => lastUsd(run.content)
    }),
    certify,
    decompose: llmNodeDecomposer({ model: provider, instructions: SPLIT }),
    compose: (_parent, children) => cents(children.reduce((sum, c) => sum + Number(c.output), 0)),
    maxAttemptsPerNode: 2,
    maxDepth: 1
  });
  for (const node of tree.nodes) {
    const rejected = `${node.attempts} answers rejected, then split`;
    const split = node.childIds.length > 0 ? ` (${rejected})` : "";
    const usd = Number(node.output).toFixed(2);
    console.log(`${"  ".repeat(node.depth)}${node.goal}: ${node.status} $${usd}${split}`);
  }

  // The purchaser orders; finance approves only the total the tree verified.
  const finance: ToolApprovalHandler = (request) =>
    tree.verified && request.arguments.totalUsd === tree.root.output
      ? { approved: true, reviewerId: "finance" }
      : { approved: false, reason: "Only a verified total can be ordered.", reviewerId: "finance" };
  const purchaser = agent({
    name: "Purchaser",
    instructions: PURCHASER,
    model,
    tools: [placeOrder],
    memory: { enabled: true, scopes: ["user"] }
  });
  const memory = new InMemoryMemoryStore();
  const total = Number(tree.root.output).toFixed(2);
  const placed = await runAgent(purchaser, `Order ${ORDER} at the verified total of $${total}.`, {
    providers: [provider],
    approveTool: finance,
    memory,
    run: { userId: "ops-team", sessionId: "k9-order" }
  });
  const order = placed.toolResults.find((result) => result.name === "place_order");
  console.log(`place_order: ${order?.ok === true ? "approved by finance" : "refused by finance"}`);

  // A later session: the order comes back from memory.
  const later = await runAgent(purchaser, "What did we pay for kit K-9?", {
    providers: [provider],
    memory,
    run: { userId: "ops-team", sessionId: "k9-review" }
  });
  console.log(`later: ${String(later.content)}`);
  const spend = ledger.snapshot();
  const cap = capUsd.toFixed(2);
  console.log(`one ledger: ${calls} model calls, $${spend.usd.toFixed(5)} of $${cap}`);
  return { tree, placed, later, calls, spend, memory: await memory.list() };
}
```

Keyless, a scripted model plays the agents; the task tree, the check, the approval, the store and the ledger are the real runtime:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/migrate/why/purchasing-team-output.ts -->
```text
Kit K-9: 3 x widget, 4 x gadget, 1 x gizmo: verified $106.50 (2 answers rejected, then split)
  3 x widget: verified $37.50
  4 x gadget: verified $29.00
  1 x gizmo: verified $40.00
place_order: approved by finance
later: We paid $106.50 for kit K-9, order PO-1.
one ledger: 13 model calls, $0.00585 of $0.25
```

| Part | What it does here | Read more |
| --- | --- | --- |
| `runVerifiedTaskTree` | Accepts a node only when `certify` returns `pass`. A failure goes back to the buyer with its evidence; after two, the node is split, and the parent must pass the same check over its children's sum | [Verify a task tree](../../how-to/multi-agent/verify-a-task-tree.md) |
| `agentNodeSolver` | Runs your agent on each node of the tree | [Node solvers](../../components/verification-options.md#node-solvers) |
| `llmNodeDecomposer` | A model writes the split, from the goal and your instruction | [Model decomposer](../../components/verification-options.md#gate-certifier-and-model-decomposer) |
| `annotations.approval`, `approveTool` | Every `place_order` call waits for the finance rule, and a refused call does not run at all | [Approvals](../../components/approvals-and-hitl.md) |
| `memory`, `context.remember` | The tool writes the order, and a later session's prompt recalls it | [Memory in agents](../../memory/in-agents.md) |
| `createSpendBudgetedModelProvider` | Charges every model call on the team, the split included, to one ledger; when the cap cannot cover the next call, that call is refused and the run stops | [Shared ledgers](../../production/cost-and-budgets.md#shared-ledgers) |

CI runs this file on the OpenAI, Anthropic and Chat Completions wire formats ([test](../../../../examples/docs/migrate/why/purchasing-team.test.ts)). For a real model, set the vendor's key and `OMEGA_LIVE_MODEL` to any `vendor:model` id from [Model providers](../../integrations/models/index.md).

> [!CAUTION]
> A live run makes several vendor calls (13 above) and bills your account. The ledger uses placeholder rates, so its line is not your bill.

Not run by CI:

```text
ANTHROPIC_API_KEY=... OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 node --import tsx \
  --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/migrate/why/purchasing-team.ts

GROQ_API_KEY=... OMEGA_LIVE_MODEL=groq:openai/gpt-oss-120b node --import tsx \
  --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/migrate/why/purchasing-team.ts
```

## Handoffs

A handoff ends the source agent's run and records the request. `app.run`, `app.runJson` and their session forms then run the target; `runAgent` does not route. As with `output_type` on a specialist, `app.runJson` checks the reply of the agent that answers last against that agent's own `output`. The target starts with the earlier messages as history and its own instructions and tools, not the source's.

A handoff route can require approval with `handoffPolicies`. `app.run` asks the run's `approveHandoff` handler, waits for it in memory, and routes the handoff on a yes; without a handler it refuses that route and returns the source agent's run, and your code decides what happens next. [When routing stops](../../orchestration/handoffs-and-teams.md#when-routing-stops) runs every case.

<details><summary>Source</summary>

The routing loop is `OmegaApp.run` (`packages/core/src/framework.ts:1904-2063`), which routes a handoff whose policy requires approval only when `approveHandoff` approves it (`packages/core/src/framework.ts:2007-2008`, `packages/core/src/framework.ts:8279-8335`).

</details>

## Human in the loop

In the SDK, `needsApproval` pauses the run, and you resolve `result.interruptions` with `state.approve()` or `state.reject()`. Here the tool declares that it asks, and a handler you pass to the run decides each call before the tool's body runs:

<!-- tabs sync=migrate -->
<!-- tab: Before (OpenAI Agents SDK) -->
Not run by Omega's CI; shown for comparison. The API follows [Human-in-the-loop](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/) and its [source](https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/human-in-the-loop.mdx), checked on 2026-09-26.

<!-- include: examples/docs/migrate/openai-agents-sdk/before/approval.ts#L9-L39 -->
```ts
import { Agent, run, tool } from "@openai/agents";
import { z } from "zod";

const cancelOrder = tool({
  name: "cancel_order",
  description: "Cancel an order by its id.",
  parameters: z.object({ orderId: z.string(), amountUsd: z.number() }),
  needsApproval: true,
  execute: async ({ orderId }) => ({ orderId, cancelled: true })
});

export async function main() {
  const agent = new Agent({
    name: "Order desk",
    instructions: "Cancel the orders you are asked to, then report what happened.",
    model: "gpt-4o-mini",
    tools: [cancelOrder]
  });

  let result = await run(agent, "Cancel order A-1 (20 USD) and order B-2 (400 USD).");
  while (result.interruptions.length > 0) {
    for (const interruption of result.interruptions) {
      const { amountUsd } = JSON.parse(interruption.arguments ?? "{}");
      if (amountUsd <= 50) result.state.approve(interruption);
      else result.state.reject(interruption, { message: "Orders over 50 USD need a manager." });
    }
    result = await run(agent, result.state);
  }
  console.log(result.finalOutput);
  return result;
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg2/openai-agents/approval.ts#L3-L36 -->
```ts
import { runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const cancelOrder = tool({
  name: "cancel_order",
  description: "Cancel an order by its id.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: {
    approval: { mode: "always", reason: "Cancelling refunds the customer." } // (1)
  },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, cancelled: true })
});

export const decide: ToolApprovalHandler = async (request) => { // (2)
  if (Number(request.arguments.amountUsd) <= 50) return { approved: true, reviewerId: "policy" };
  const reason = "Orders over 50 USD need a manager.";
  return { approved: false, reason, reviewerId: "policy" }; // (3)
};

export async function main() {
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Cancel the orders you are asked to, then report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [cancelOrder]
    },
    "Cancel order A-1 (20 USD) and order B-2 (400 USD).",
    { approveTool: decide } // (4)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name} ${JSON.stringify(call.content)}`);
  }
  return result;
}
```

<!-- annotations -->
1. Ask about every call. `"on-risk"` asks only when the tool's `risk` reaches the run's threshold.
2. The handler sees the tool, its arguments and the reason. It can return a promise and wait for a person.
3. A refusal and its reason go back to the model as the tool result, like `state.reject(item, { message })`.
4. Without `approveTool`, a call that needs a decision is refused and does not run unasked.
<!-- /tabs -->

The test checks that the refused call's body did not run, and that the model read `{"approval":"rejected","reason":"Orders over 50 USD need a manager."}`.

The run waits while the handler's promise is pending; it does not end with pending interruptions. For a person who answers hours later, pick one of these:

- Queue the request with a permission controller, let the run finish, and approve it later; the next run is covered by the grant, as `alwaysApprove` would be ([Durable requests and grants](../../components/approvals-and-hitl-durable.md#durable-requests-and-grants)).
- Stop at the approval and continue the same turn later, on `OmegaRuntime` ([Pause at an approval and resume](../../components/events-and-hooks.md#pause-at-an-approval-and-resume)).
- Put an approval step in a workflow, which stops with status `waiting` and resumes from its checkpoint ([Workflows](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait)).

## Sessions and conversation history

An SDK session replays the stored conversation into every run. `app.session()` fixes the run identity (session id, user and metadata) but keeps no transcript, so you carry the earlier turns with the run option `history`:

<!-- tabs sync=migrate -->
<!-- tab: Before (OpenAI Agents SDK) -->
Not run by Omega's CI; shown for comparison. The API follows [Sessions](https://openai.github.io/openai-agents-js/guides/sessions/) and its [source](https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/sessions.mdx), checked on 2026-09-26.

<!-- include: examples/docs/migrate/openai-agents-sdk/before/conversation.ts#L9-L24 -->
```ts
import { Agent, MemorySession, run } from "@openai/agents";

export async function main() {
  const agent = new Agent({
    name: "Assistant",
    instructions: "Reply very concisely.",
    model: "gpt-4o-mini"
  });
  const session = new MemorySession();

  for (const input of ["What city is the Golden Gate Bridge in?", "What state is it in?"]) {
    const result = await run(agent, input, { session });
    console.log(`${input} -> ${result.finalOutput}`);
  }
  return session;
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg2/openai-agents/conversation.ts#L3-L26 -->
```ts
import { agent, createOmega, createProviderFromModel, type Message } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Assistant",
        instructions: "Reply very concisely.",
        model: "openai:gpt-4o-mini",
        tools: []
      })
    ]
  });
  const session = app.session({ id: "conversation-123", userId: "user-1" }); // (1)
  let history: Message[] = []; // (2)

  for (const input of ["What city is the Golden Gate Bridge in?", "What state is it in?"]) {
    const result = await session.run(input, { history });
    history = result.messages.filter((message) => message.role !== "system"); // (3)
    console.log(`${input} -> ${result.content}`);
  }
  return history;
}
```

<!-- annotations -->
1. Every run of the session carries this session id and user.
2. The conversation so far, kept by your code. Store it wherever you stored SDK session items.
3. `result.messages` is the whole transcript, starting with the system message; keep the rest.
<!-- /tabs -->

The second request shows the model the first question, the first answer and the new question. Without `history`, it would show only "What state is it in?"; the test checks both. To have the runtime store and recall turns instead, give the agent a memory policy ([Memory in agents](../../memory/in-agents.md)).

## Agents as tools

`agent.asTool()` lets a manager call a specialist and keep control. Write it as an ordinary tool whose body runs the specialist:

<!-- tabs sync=migrate -->
<!-- tab: Before (OpenAI Agents SDK) -->
Not run by Omega's CI; shown for comparison. The API follows [Agents](https://openai.github.io/openai-agents-js/guides/agents/) and its [source](https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/agents.mdx), checked on 2026-09-26.

<!-- include: examples/docs/migrate/openai-agents-sdk/before/manager.ts#L8-L31 -->
```ts
import { Agent, run } from "@openai/agents";

export async function main() {
  const spanishAgent = new Agent({
    name: "Spanish agent",
    instructions: "You translate the user's message to Spanish.",
    model: "gpt-4o-mini"
  });
  const orchestrator = new Agent({
    name: "Orchestrator",
    instructions: "You are a translation agent. Use the tools given to you to translate.",
    model: "gpt-4o-mini",
    tools: [
      spanishAgent.asTool({
        toolName: "translate_to_spanish",
        toolDescription: "Translate the user's message to Spanish."
      })
    ]
  });

  const result = await run(orchestrator, "Say 'Hello, how are you?' in Spanish.");
  console.log(result.finalOutput);
  return result;
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg2/openai-agents/manager.ts#L3-L32 -->
```ts
import { agent, runAgent, tool } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const spanishAgent = agent({
    name: "Spanish agent",
    instructions: "You translate the user's message to Spanish.",
    model,
    tools: []
  });
  const translateToSpanish = tool({
    name: "translate_to_spanish",
    description: "Translate the user's message to Spanish.",
    inputSchema: { text: "string" },
    execute: async ({ text }: { text: string }) => {
      const run = await runAgent(spanishAgent, text); // (1)
      return { spanish: String(run.content) };
    }
  });

  const orchestrator = agent({
    name: "Orchestrator",
    instructions: "You are a translation agent. Use the tools given to you to translate.",
    model,
    tools: [translateToSpanish]
  });
  const result = await runAgent(orchestrator, "Say 'Hello, how are you?' in Spanish.");
  console.log(result.content); // (2)
  return result;
}
```

<!-- annotations -->
1. The specialist's run is a separate run with its own instructions and no tools; its answer becomes the tool result.
2. The manager answers from the tool result.
<!-- /tabs -->

To let a model split a task across several workers and check their results, use `createDelegateSocietyTool` ([A society as a tool](../../orchestration/society.md#a-society-as-a-tool)).

## Structured output, streaming and tracing

- **`outputType`.** Give the agent `output: jsonObjectOutput({...})` and call `app.runJson`, which parses and validates the reply ([Structured output](../../components/structured-output.md)). A reply that breaks the schema gets one [repair turn](../../components/structured-output.md#repair-turns), then throws.
- **Streaming.** Pass `onModelStreamEvent` to the run for live deltas without an output-stage check or active final-answer verifier. With either check, terminal text can be released only after checks finish ([Publication after checks](../../components/streaming.md#publication-after-checks)).
- **Tracing.** Every run records trace events in your process. With nothing configured they stay in memory; `OMEGA_TRACE_FILE` writes them to a file, and an OTLP endpoint receives spans ([Observability](../../production/observability.md#where-traces-go-by-default)).

## What has no equivalent

> [!WARNING]
> **Limits.**
>
> - **Checkout-based examples.**
>
>   Omega's packages are version <!-- n: version:@omega/cli -->1.8.2<!-- /n --> ([Installation](../installation.md)); the examples on this page use a source checkout.
>
>   Build Omega from source and import its packages from the checkout ([Installation](../installation.md)).
>
> - **Tool guardrails and a tripwire exception.**
>
>   A guardrail check reads the request before the model call and the final answer, not tool calls or tool results, and a block returns a refusal on `result.guardrails` instead of throwing (only `app.runJson` throws).
>
>   Check tool calls with `approveTool` or a [pre-action authorizer](../../components/approvals-and-hitl-durable.md#pre-action-authorizers), and retry an answer with a [proof gate](../../production/evals.md#check-a-result-before-you-return-it).
>
>   See [Known issues](../../help/known-issues.md#guardrails-without-a-check-are-not-enforced).
>
> - **A run that ends with pending approvals and resumes from serialized state.**
>
>   `runAgent` and `createOmega` wait for the handler; only `OmegaRuntime` continues a pending tool turn.
>
> - **Answering in a tool's place during approval.**
>
>   A decision approves the call, approves it with edited arguments, or refuses it; it cannot return a result instead.
>
>   See [Known issues](../../help/known-issues.md#an-approval-cannot-answer-in-the-tools-place).
>
> - **A handoff with its own input schema or history filter** (`inputType`, `inputFilter`).
>
>   `omega_handoff` takes an agent id and a reason, and the target receives the whole conversation.
>
> - **Server-managed conversation state** (`conversationId`, `previousResponseId`).
>
>   Omega sends the conversation you pass with each request.
>
> - **Realtime voice agents on a speech-to-speech model.**
>
>   A [voice turn](../../integrations/realtime/voice.md) chains speech-to-text, an ordinary agent run and text-to-speech instead.
>
> - **A managed trace viewer.**
>
>   Traces stay on your side; the [local web console](../../deploy/web-gui.md) and OTLP export are the ways to read them.
>
> - **A frontend SDK or generative-UI components.**
>
>   Omega ships no browser hooks or UI kit; send run events to your own UI.
>
> - **Inside a society.**
>
>   `workerProvider` members have the tools you pass in `memberTools`, enabled `askMember` tools and adopted capability tools. `memberApproval` governs their calls.
>
>   A society runs one subtask at a time unless you raise `maxConcurrentSubtasks`; without a `workerCriterionVerifier` it checks only success criteria that quote exact text, against the member's own artifact ([Society](../../orchestration/society.md#limits)).
>
> - **Dollar caps on other models.**
>
>   Any model but Vertex AI's Gemini 3.5 Flash needs your own `priceTable` ([Cost and budgets](../../production/cost-and-budgets.md#limits)).
>
<details><summary>Source</summary>

The handoff tool's schema, an agent id and a reason: `packages/core/src/runtime.ts:11229-11270`. A voice turn runs speech-to-text, the agent and text-to-speech: `packages/core/src/speech.ts:778-785`. A society member built from a `workerProvider` receives enabled `askMember` tools and adopted capability tools (`packages/core/src/society-runtime.ts:4285-4315`, `packages/core/src/society-runtime.ts:4287-4315`), run with the approval settings of `memberApproval` and no others (`packages/core/src/society-runtime.ts:4429-4443`, `packages/core/src/society-runtime.ts:7652-7660`); `maxConcurrentSubtasks` defaults to 1 (`packages/core/src/society-runtime.ts:3078`); success criteria are checked against tool evidence only when `workerCriterionVerifier` is set (`packages/core/src/society-runtime.ts:2043-2052`, `packages/core/src/society-runtime.ts:4561-4586`), and otherwise only when they quote exact text, against the member's artifact (`packages/core/src/society-runtime.ts:4587-4613`). The built-in prices: `packages/core/src/spend-budget.ts:124-127`; an unpriced model under a USD cap is refused in block mode (`packages/core/src/spend-budget.ts:155-159`).

</details>

## Checklist

- Each ported agent has an `id`, and every agent in an app lists its `tools`, even when the list is empty.
- Tools that change something declare `annotations.approval` or `destructive: true`, and the run passes an `approveTool` handler.
- Every guardrail the SDK enforced has become a guardrail with a `check`, an approval, a pre-action authorizer or a proof gate.
- Conversations carry `history`, or the agent has a memory policy.
- Tests run keyless against recorded replies ([Test without an API key](../../how-to/production/test-without-an-api-key.md)).
- No `@openai/agents` import is left in the ported path.

## Next steps

<!-- cards -->
- [Agents](../../components/agents.md): every option of `agent()`, `runAgent` and `createOmega`.
- [Approvals and human in the loop](../../components/approvals-and-hitl.md): policies, handlers and durable grants.
- [Handoffs and teams](../../orchestration/handoffs-and-teams.md): routing, policies and teams.
- [Why Omega](../why-omega.md): what differs and what Omega does not provide.
<!-- /cards -->
